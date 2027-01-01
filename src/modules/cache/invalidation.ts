// Dependency-based invalidation — durable delivery edition.
//
// Every tag-producing write persists a CacheInvalidationIntent row inside the
// SAME transaction as the business change (prisma-extension.ts). After the
// transaction commits, the collected tags are bumped immediately (post-commit,
// never pre-commit — the generation must not advance while the commit could
// still roll back or remain invisible to readers).
//
// Delivery is durable per event, not watermark-ordered: a late-committing
// transaction's intent row is simply "not yet delivered" and is picked up on
// the next pass — createdAt ordering can never skip it. Delivery state lives
// in the row itself (deliveredAt/attempts/nextAttemptAt), claimed under
// FOR UPDATE SKIP LOCKED so concurrent workers never double-hold a row.
//
// Delivery ordering inside a pass: bump first, mark delivered second. A crash
// between them causes a duplicate bump on retry — harmless: a generation bump
// is a token rotation, extra rotations only cost refills, never correctness.
// A row is marked delivered ONLY after its bump is confirmed; failed bumps
// reschedule with backoff and flip the service to `unsafe` so reads bypass
// until the queue drains.

import type { PrismaClient } from '@prisma/client';
import type { ResponseCacheService } from './service.js';
import { GLOBAL_SCOPE } from './service.js';

// Order matters: prefixes are evaluated top-down, first match wins.
const EVENT_PREFIX_TAGS: [string, string][] = [
  ['MACHINE_FUEL_', 'dom:fuel'],
  ['MACHINE_', 'dom:machinery'],
  ['SAFETY_', 'dom:safety'],
  ['TVT_', 'dom:tvt'],
  ['ATTENDANCE_', 'dom:attendance'],
  ['LEAVE_', 'dom:leave'],
  ['LABOUR_', 'dom:labour'],
  ['CONTRACTOR_', 'dom:labour'],
  ['ONBOARDING_', 'dom:labour'],
  ['SITE_WALLET_', 'dom:wallet'],
  ['WALLET_', 'dom:wallet'],
  ['FINANCE_', 'dom:finance'],
  ['APPROVAL_', 'dom:approval'],
  ['WORKFLOW_', 'dom:approval'],
  ['DOCUMENT_', 'dom:document'],
  ['EMPLOYEE_', 'dom:org'],
  ['DEPARTMENT_', 'dom:org'],
  ['ORG_', 'dom:org'],
  ['ROLE_', 'dom:org'],
  ['SEQUENCE_', 'dom:org'],
];

/** Domain tags a committed outbox event invalidates. Unknown event types
 *  map to nothing — a silent no-op is safer than an over-broad guess;
 *  non-emitting writes are covered by the Prisma write-hook table. */
export function tagsForEventType(eventType: string, payload: unknown): string[] {
  if (eventType === 'CACHE_INVALIDATION') {
    const tags = (payload as { cacheTags?: unknown } | null)?.cacheTags;
    if (Array.isArray(tags)) {
      return tags.filter((t): t is string => typeof t === 'string' && t.length <= 200);
    }
    return [];
  }
  const hit = EVENT_PREFIX_TAGS.find(([prefix]) => eventType.startsWith(prefix));
  return hit === undefined ? [] : [hit[1]];
}

// ---------------------------------------------------------------------------
// Runtime binding — the cache service exists after the prisma plugin builds
// the client, so the extension talks to it through these lazily-bound fns.
// ---------------------------------------------------------------------------
export interface InvalidationRuntime {
  /** Post-commit generation bump. Resolves false when Redis could not be
   *  reached — the durable intent row is the retry path. */
  bump: (companyId: string, tags: readonly string[]) => Promise<boolean>;
  /** Flip reads to bypass until delivery is healthy again. */
  markUnsafe: () => void;
  /** Mark durable intents delivered after a confirmed bump (batch ids). */
  markDelivered: (intentIds: readonly string[]) => Promise<void>;
}

let runtime: InvalidationRuntime = {
  bump: () => Promise.resolve(false),
  markUnsafe: () => {
    /* default runtime — rebound by app.ts after the cache service exists */
  },
  markDelivered: () => Promise.resolve(),
};

export function bindInvalidationRuntime(rt: InvalidationRuntime): void {
  runtime = rt;
}

/** Back-compat alias kept for existing call sites/tests. */
export function bindImmediateBump(
  fn: (companyId: string, tags: readonly string[]) => Promise<boolean>,
): void {
  runtime = { ...runtime, bump: fn };
}

/** Best-effort generation bump — never throws. Only safe to call POST-commit
 *  (or fire-and-forget where a lost bump is covered by a durable intent). */
export function bumpNow(companyId: string, tags: readonly string[]): void {
  try {
    void runtime.bump(companyId, tags).then((ok) => {
      if (!ok) runtime.markUnsafe();
    });
  } catch {
    // fail-open
  }
}

/** Awaited variant — resolves false on Redis failure. */
export async function bumpNowAwaited(
  companyId: string,
  tags: readonly string[],
): Promise<boolean> {
  try {
    const ok = await runtime.bump(companyId, tags);
    if (!ok) runtime.markUnsafe();
    return ok;
  } catch {
    runtime.markUnsafe();
    return false;
  }
}

/** Mark delivered after a confirmed bump — never throws. */
export async function markDelivered(intentIds: readonly string[]): Promise<void> {
  try {
    if (intentIds.length > 0) await runtime.markDelivered(intentIds);
  } catch {
    // leave pending — the worker retries
  }
}

export function markUnsafeDelivery(): void {
  try {
    runtime.markUnsafe();
  } catch {
    // fail-open
  }
}

// ---------------------------------------------------------------------------
// Delivery worker — claims undelivered intent rows under FOR UPDATE
// SKIP LOCKED, bumps their tags, marks delivered only on confirmed success.
// ---------------------------------------------------------------------------
const BATCH_SIZE = 100;

// The worker is a backstop, never the primary path: normal delivery runs
// through the commit-path flush (post-commit bump + markDelivered inside
// the mutation's response window).
//
// The claim delay is a SCHEDULING OPTIMIZATION ONLY, never a correctness
// mechanism: intent rows committed inside a transaction are invisible to
// the claim query until commit (it only sees committed rows), so the worker
// cannot observe an in-tx intent early at any delay — including 0. The
// delay merely lets the owning flush win delivery and avoid a duplicate
// token rotation for standalone/batch intents (whose rows commit before
// the business write by design — durable-first; the authoritative bump is
// always the post-commit flush, so early delivery is self-correcting).

/** Committed-state freshness probe — shared by every API instance.
 *  Returns true when any durable invalidation intent overlapping this
 *  entry's (scope, tags) is committed but not yet delivered. Callers must
 *  bypass the cache on true: a committed mutation whose invalidation has
 *  not completed may have left reachable pre-commit entries. Indexed
 *  LIMIT-1 — this is the per-request committed-version check. */
export async function hasPendingInvalidations(
  prisma: PrismaClient,
  companyId: string,
  tags: readonly string[],
): Promise<boolean> {
  const rows = await prisma.$queryRaw<{ x: number }[]>`
    SELECT 1 AS x
    FROM "CacheInvalidationIntent"
    WHERE "deliveredAt" IS NULL
      AND ("scope" = ${companyId} OR "scope" = ${GLOBAL_SCOPE})
      AND "tags" && ${[...tags]}::text[]
    LIMIT 1`;
  return rows.length > 0;
}

interface IntentRow {
  id: string;
  /** Generation scope — company uuid, or GLOBAL_SCOPE for g:all bumps. */
  scope: string;
  tags: string[];
  attempts: number;
}

export class CacheInvalidationWorker {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  public processed = 0;
  public delivered = 0;
  public failedDeliveries = 0;
  public failedScans = 0;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly cache: ResponseCacheService,
    private readonly pollMs: number,
    private readonly log: (msg: string, meta?: Record<string, unknown>) => void,
    /** Optional scheduling delay (seconds) — lets the owning post-commit
     *  flush win delivery. NOT a correctness mechanism: see the comment
     *  above the class. 0 is always safe. */
    private readonly claimDelaySec = 3,
  ) {}

  start(): void {
    if (this.timer !== null) return;
    // Recovery gate: until the first clean pass drains any pending intents,
    // reads must not trust cached entries (a crash may have lost bumps).
    this.cache.markUnsafe();
    this.timer = setInterval(() => {
      void this.tickOnce();
    }, this.pollMs);
    this.timer.unref();
    void this.tickOnce();
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** One claim→bump→mark pass — exposed so tests drive it deterministically.
   *  Returns the number of intent rows attempted this pass. */
  async tickOnce(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      let cleanPass = true;
      for (;;) {
        const rows = await this.claimBatch();
        if (rows.length === 0) break;
        const failed = await this.processBatch(rows);
        if (failed > 0) cleanPass = false;
        // keep draining while the queue is full; bounded per pass by batches
        if (rows.length < BATCH_SIZE) break;
      }
      if (cleanPass) this.cache.clearUnsafe();
      return this.processed;
    } catch (err) {
      this.failedScans += 1;
      this.cache.markUnsafe();
      this.log('cache invalidation scan failed', { err: String(err) });
      return this.processed;
    } finally {
      this.running = false;
    }
  }

  /** Claim up to BATCH_SIZE due intents; locks release when the tx ends —
   *  we process bumps OUTSIDE the claim tx (no locks held over Redis calls)
   *  and re-mark delivered conditionally, so a crash between claim and bump
   *  just leaves the row undelivered for the next pass. */
  private async claimBatch(): Promise<IntentRow[]> {
    const delaySec = this.claimDelaySec;
    return await this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<IntentRow[]>`
        SELECT id, "scope", tags, attempts
        FROM "CacheInvalidationIntent"
        WHERE "deliveredAt" IS NULL
          AND "createdAt" <= now() - make_interval(secs => ${delaySec})
          AND ("lastAttemptAt" IS NULL
               OR "lastAttemptAt" <= now() - (LEAST(attempts, 30) * interval '2 seconds'))
        ORDER BY "createdAt", id
        LIMIT ${BATCH_SIZE}
        FOR UPDATE SKIP LOCKED`;
      return rows;
    });
  }

  private async processBatch(rows: IntentRow[]): Promise<number> {
    const deliveredIds: string[] = [];
    const failedRows: { row: IntentRow; err: string }[] = [];
    for (const row of rows) {
      const ok = await bumpNowAwaited(row.scope, row.tags);
      if (ok) {
        deliveredIds.push(row.id);
      } else {
        failedRows.push({ row, err: 'redis bump failed' });
      }
    }
    this.processed += rows.length;
    this.delivered += deliveredIds.length;
    this.failedDeliveries += failedRows.length;
    // Conditional marks: rows claimed by another worker meanwhile are not
    // clobbered (deliveredAt IS NULL guard).
    if (deliveredIds.length > 0) {
      try {
        await this.prisma.cacheInvalidationIntent.updateMany({
          where: { id: { in: deliveredIds }, deliveredAt: null },
          data: { deliveredAt: new Date() },
        });
      } catch (err) {
        this.cache.markUnsafe();
        this.log('cache invalidation mark-delivered failed', { err: String(err) });
        return failedRows.length + deliveredIds.length;
      }
    }
    for (const { row, err } of failedRows) {
      try {
        await this.prisma.cacheInvalidationIntent.update({
          where: { id: row.id },
          data: {
            attempts: row.attempts + 1,
            lastAttemptAt: new Date(),
            lastError: err.slice(0, 480),
          },
        });
      } catch (uErr) {
        this.log('cache invalidation failure-mark failed', { err: String(uErr) });
      }
    }
    if (failedRows.length > 0) this.cache.markUnsafe();
    return failedRows.length;
  }
}
