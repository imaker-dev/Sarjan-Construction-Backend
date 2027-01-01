// GET response cache — generation-stamped Redis entries.
//
// Generations are random tokens, not counters: a bump SETs a fresh token,
// so a lost/evicted/reset generation key can never resurface an old value —
// a regenerated token differs from every historical one, which makes entry
// resurrection mathematically impossible. Missing keys are recreated lazily
// under SET NX, then re-read once.
//
// An entry is only reachable while every generation token it was written
// against still holds its value. Bumps happen POST-COMMIT only (see
// prisma-extension.ts / installTransactionBoundary) — so a GET that starts
// after a mutation response always computes a key the old entry cannot
// satisfy, and a fill racing the write can only ever store data that is at
// least as fresh as the commit (never older).
//
// Failure posture: every Redis interaction fails open to the authorized DB
// read. When a bump fails OR intents remain undelivered at startup the
// service flips `unsafe` — reads bypass entirely until the delivery worker
// drains the queue; stale entries are never served while invalidation is
// known-unhealthy.
//
// No KEYS/SCAN/FLUSH ever; generation keys carry no TTL; cardinality is
// bounded by design (a handful of tags per company, one per principal).

import { createHash, randomInt, randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { GenerationUnavailableError } from './types.js';

export const SCHEMA_VERSION = 'v2';
const GEN_PREFIX = `cache:gen:${SCHEMA_VERSION}:`;
const ENT_PREFIX = `cache:ent:${SCHEMA_VERSION}:`;

export interface CachePolicy {
  /** Cache namespace — also the config key for TTL overrides. */
  ns: string;
  ttlSec: number;
  /** Domain tags feeding `dom:<tag>` generations (see invalidation.ts). */
  domains: string[];
}

export interface CacheKeyContext {
  companyId: string;
  principalId: string;
  /** Registered route pattern, e.g. /api/v1/machinery/fuel/storages/:storageId */
  routePath: string;
  params: Record<string, unknown>;
  query: Record<string, unknown>;
}

function sha(input: string): string {
  return createHash('sha256').update(input).digest('hex').slice(0, 40);
}

/** Deterministic stringify — object keys sorted recursively so
 *  semantically identical params/queries produce the same hash. */
function canonicalize(value: unknown): string {
  if (value === null || typeof value === 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).filter((k) => rec[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(rec[k])}`).join(',')}}`;
}

export function genKey(companyId: string, tag: string): string {
  return `${GEN_PREFIX}${companyId}:${tag}`;
}

/** Pseudo-company for generations that are not tenant-scoped (`g:all`). */
export const GLOBAL_SCOPE = '__global__';

export interface CacheStats {
  hits: number;
  misses: number;
  bypasses: number;
  unsafeBypasses: number;
  expiredEntries: number;
  stores: number;
  storeSkippedTooBig: number;
  storeSkippedStaleGens: number;
  getErrors: number;
  setErrors: number;
  genBumps: number;
  genBumpErrors: number;
}

interface EntryEnvelope {
  /** Stored response body. */
  d: unknown;
  /** Epoch-ms authz/clock boundary — the entry self-expires at this instant
   *  even inside its Redis TTL (scheduled role/membership/op expiry). */
  e: number | null;
}

export class ResponseCacheService {
  private readonly stats: CacheStats = {
    hits: 0,
    misses: 0,
    bypasses: 0,
    unsafeBypasses: 0,
    expiredEntries: 0,
    stores: 0,
    storeSkippedTooBig: 0,
    storeSkippedStaleGens: 0,
    getErrors: 0,
    setErrors: 0,
    genBumps: 0,
    genBumpErrors: 0,
  };
  // In-process single-flight for concurrent fills of the same entry.
  private readonly fills = new Map<string, Promise<unknown>>();
  /** True while invalidation delivery is known-unhealthy (bump failure or
   *  undelivered intents) — all reads bypass to the DB until cleared. */
  private unsafe = false;

  constructor(
    private readonly redis: Redis,
    private readonly opts: {
      enabled: boolean;
      maxBytes: number;
      ttlJitterPct: number;
      ttlOverrides: Record<string, number>;
    },
  ) {}

  get enabled(): boolean {
    return this.opts.enabled;
  }

  /** Fail-closed for reads: while unsafe every readGens throws → callers
   *  take the BYPASS path and serve fresh DB data, never cached bodies. */
  markUnsafe(): void {
    this.unsafe = true;
  }

  clearUnsafe(): void {
    this.unsafe = false;
  }

  get isUnsafe(): boolean {
    return this.unsafe;
  }

  snapshotStats(): CacheStats {
    return { ...this.stats };
  }

  /** Generation tags every entry embeds: caller visibility, company authz
   *  structure, plus the policy's domain dependencies — all company-scoped —
   *  and `g:all` under the global scope for cross-tenant escape hatches. */
  tagsFor(ctx: CacheKeyContext, policy: CachePolicy): { scoped: string[]; global: string[] } {
    return {
      scoped: [
        `vis:${ctx.principalId}`,
        `authz:${ctx.companyId}`,
        ...policy.domains.map((d) => `dom:${d}`),
      ],
      global: ['g:all'],
    };
  }

  /** MGET the generation token values for a tag set, lazily creating any
   *  that are missing (SET NX + one re-read). Throws
   *  GenerationUnavailableError when unsafe or Redis misbehaves — callers
   *  treat that as BYPASS (authorized DB read), never an error page. */
  async readGens(
    companyId: string,
    tags: { scoped: string[]; global: string[] },
  ): Promise<Map<string, string>> {
    if (this.unsafe) {
      this.stats.unsafeBypasses += 1;
      throw new GenerationUnavailableError(new Error('cache unsafe — invalidation pending'));
    }
    const keys = [
      ...tags.scoped.map((t) => genKey(companyId, t)),
      ...tags.global.map((t) => genKey(GLOBAL_SCOPE, t)),
    ];
    const allTags = [...tags.scoped, ...tags.global];
    try {
      let vals = await this.redis.mget(keys);
      if (vals.some((v) => v === null)) {
        // Lazily materialize missing generation keys with unique tokens —
        // never a fixed seed, so a regenerated value cannot equal any
        // historical one (eviction/reset can never resurrect old entries).
        const pipe = this.redis.pipeline();
        for (let i = 0; i < keys.length; i += 1) {
          const k = keys[i];
          if (vals[i] === null && k !== undefined) pipe.set(k, randomUUID(), 'NX');
        }
        const res = await pipe.exec();
        if (res === null || res.some(([err]) => err !== null)) {
          this.stats.getErrors += 1;
          throw new GenerationUnavailableError(new Error('generation seed failed'));
        }
        vals = await this.redis.mget(keys);
        if (vals.some((v) => v === null)) {
          this.stats.getErrors += 1;
          throw new GenerationUnavailableError(new Error('generation seed unreadable'));
        }
      }
      const out = new Map<string, string>();
      for (let i = 0; i < allTags.length; i += 1) {
        const tag = allTags[i];
        const v = vals[i];
        if (tag === undefined || v === null || v === undefined) continue;
        out.set(tag, v);
      }
      return out;
    } catch (err) {
      if (err instanceof GenerationUnavailableError) throw err;
      this.stats.getErrors += 1;
      throw new GenerationUnavailableError(err);
    }
  }

  /** Entry key = namespace + tenant + caller + canonical request +
   *  generation token watermark. Two calls with different filters/cursors
   *  never collide; two callers never share an entry (actor-specific). */
  entryKey(
    policy: CachePolicy,
    ctx: CacheKeyContext,
    gens: Map<string, string>,
  ): string {
    const reqHash = sha(
      `${ctx.routePath}|${canonicalize(ctx.params)}|${canonicalize(ctx.query)}`,
    );
    const genHash = sha(
      [...gens.entries()]
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([k, v]) => `${k}=${v}`)
        .join(';'),
    );
    return `${ENT_PREFIX}${policy.ns}:${ctx.companyId}:${ctx.principalId}:${reqHash}:${genHash}`;
  }

  /** Read a stored envelope; entries past their authz boundary `e` count as
   *  misses (scheduled expiry works without any mutation). */
  async get(key: string): Promise<unknown> {
    try {
      const raw = await this.redis.get(key);
      if (raw === null) {
        this.stats.misses += 1;
        return undefined;
      }
      const env = JSON.parse(raw) as EntryEnvelope;
      if (env.e !== null && env.e <= Date.now()) {
        this.stats.expiredEntries += 1;
        this.stats.misses += 1;
        return undefined;
      }
      this.stats.hits += 1;
      return env.d;
    } catch {
      this.stats.getErrors += 1;
      return undefined;
    }
  }

  /** Store a serializable response body. `notAfterMs` caps the effective
   *  lifetime at the caller's next authorization boundary (earliest
   *  role/membership/op expiry) so scheduled revocation never waits for TTL.
   *  Oversized payloads are skipped; jitter desynchronizes expiry. */
  async set(
    key: string,
    body: unknown,
    policy: CachePolicy,
    notAfterMs: number | null = null,
  ): Promise<void> {
    try {
      const env: EntryEnvelope = { d: body, e: notAfterMs };
      const raw = JSON.stringify(env);
      if (raw.length > this.opts.maxBytes) {
        this.stats.storeSkippedTooBig += 1;
        return;
      }
      const base = this.opts.ttlOverrides[policy.ns] ?? policy.ttlSec;
      const jitter =
        1 + (randomInt(0, this.opts.ttlJitterPct * 2) - this.opts.ttlJitterPct) / 100;
      let ttl = Math.max(1, Math.round(base * jitter));
      if (notAfterMs !== null) {
        const remain = Math.floor((notAfterMs - Date.now()) / 1000);
        if (remain <= 0) return; // boundary already passed — don't store
        ttl = Math.min(ttl, remain);
      }
      await this.redis.set(key, raw, 'EX', ttl);
      this.stats.stores += 1;
    } catch {
      this.stats.setErrors += 1;
    }
  }

  /** Advance generation tokens — entries written under the old tokens
   *  become unreachable (tokens are unique values, never reused; a lost key
   *  regenerates a DIFFERENT token, never reactivating old entries).
   *  Every pipeline result is inspected: returns false on any per-command
   *  error, null result, or transport failure — callers must treat false
   *  as "delivery pending", never as success. */
  async bump(companyId: string, tags: readonly string[]): Promise<boolean> {
    if (tags.length === 0) return true;
    try {
      const pipe = this.redis.pipeline();
      for (const tag of tags) {
        pipe.set(genKey(companyId, tag), randomUUID());
      }
      const res = await pipe.exec();
      if (res === null) {
        this.stats.genBumpErrors += 1;
        this.markUnsafe();
        return false;
      }
      for (const [err, val] of res) {
        if (err !== null || val !== 'OK') {
          this.stats.genBumpErrors += 1;
          this.markUnsafe();
          return false;
        }
      }
      this.stats.genBumps += tags.length;
      return true;
    } catch {
      this.stats.genBumpErrors += 1;
      this.markUnsafe();
      return false;
    }
  }

  /** Single-flight join: a pending fill promise for this entry, if any. */
  inflight(key: string): Promise<unknown> | undefined {
    return this.fills.get(key);
  }

  /** Track a fill so concurrent misses can join it; self-cleans. The stored
   *  promise never rejects (joiners re-read the cache instead); the caller's
   *  own `fill` reference keeps its real outcome. */
  trackFill(key: string, fill: Promise<unknown>): void {
    const safe = fill.catch(() => undefined);
    this.fills.set(key, safe);
    void safe.finally(() => {
      if (this.fills.get(key) === safe) this.fills.delete(key);
    });
  }
}
