// Diesel/Fuel F4 — durable consumption-recalculation intents and worker.
//
// Every evidence mutation that can change a computed consumption cycle
// (issue, machine return, external fill, level observation, approved
// reversal, work-report hour-meter revision, approved meter reset) writes a
// MachineFuelRecomputeJob row inside the SAME transaction — posting success
// therefore never depends on synchronous calculation, and a crash between
// commit and any inline recompute cannot lose the intent.
//
// Worker semantics mirror the notification relay conventions: leased claims,
// bounded batches, per-job exponential backoff, dead-lettering after
// MAX_ATTEMPTS, lease-expiry reclaim for restart recovery, and exact
// deduplication per (machine, evidence timestamp). Fairness: claims order by
// the random UUID id — each batch is a uniform random sample of the due
// backlog, so a flooding tenant is picked only in proportion to its share;
// failing jobs rotate out of the due set via nextAttemptAt backoff and can
// never starve healthy rows behind them.
//
// Staleness safety is structural: processing always recomputes from current
// committed state in a serializable transaction and writes a NEW cycle
// revision — an older job can never overwrite a newer result because there
// is nothing to overwrite with: outputs are a pure function of current
// evidence. Two jobs racing the same chain collide on the unique
// (chainKey, revision); the loser retries with backoff and converges.

import { Prisma, type PrismaClient } from '@prisma/client';

const BASE_BACKOFF_MS = 5_000;
const MAX_ATTEMPTS = 5;

export interface RecomputeProcessor {
  recomputeForJob(companyId: string, machineId: string, evidenceAt: Date): Promise<void>;
}

/** Atomic intent write — call inside the triggering mutation's transaction.
 *  Dedupe key = machine + evidence timestamp: identical evidence collapsing
 *  to one row is correct because recomputation is a pure function of current
 *  committed state. A NEW mutation at an already-seen timestamp is a new
 *  generation of intent — the upsert resets the row to PENDING so a
 *  correction landing after completion (or mid-processing) is never
 *  deduplicated away. `attempts` is deliberately kept: it counts crash
 *  retries, not evidence generations. The worker's completion is conditional
 *  on the row still being PROCESSING, so this reset always wins the race. */
export async function enqueueFuelRecompute(
  tx: Prisma.TransactionClient,
  companyId: string,
  machineId: string,
  evidenceAt: Date,
): Promise<void> {
  const dedupeKey = `fuelrecompute:${machineId}:${evidenceAt.toISOString()}`;
  await tx.machineFuelRecomputeJob.upsert({
    where: { companyId_dedupeKey: { companyId, dedupeKey } },
    create: { companyId, machineId, evidenceAt, dedupeKey },
    update: {
      status: 'PENDING',
      leaseUntil: null,
      nextAttemptAt: new Date(),
      processedAt: null,
      lastError: null,
    },
  });
}

export class MachineFuelRecomputeWorker {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly processor: RecomputeProcessor,
    private readonly tickMs = 15_000,
    private readonly batchSize = 20,
    private readonly leaseMs = 5 * 60_000,
  ) {}

  start(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => {
      void this.tick().catch(() => {
        // A failed tick retries on the next interval; all state is durable.
      });
    }, this.tickMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** One bounded pass: reclaim expired leases → claim a leased batch →
   *  process each job in its own failure-isolated step. */
  async tick(): Promise<{ reclaimed: number; claimed: number; done: number; failed: number }> {
    if (this.running) return { reclaimed: 0, claimed: 0, done: 0, failed: 0 };
    this.running = true;
    try {
      const now = new Date();
      const reclaimed = await this.reclaim(now);
      const claimed = await this.claim(now, new Date(now.getTime() + this.leaseMs));
      let done = 0;
      let failed = 0;
      for (const job of claimed) {
        try {
          await this.processor.recomputeForJob(job.companyId, job.machineId, job.evidenceAt);
          // Conditional completion — a concurrent enqueue may have reset the
          // row to PENDING (new evidence generation or a self-continuation);
          // that newer intent must survive, so DONE only lands on a row that
          // is still PROCESSING.
          const finished = await this.prisma.machineFuelRecomputeJob.updateMany({
            where: { id: job.id, status: 'PROCESSING' },
            data: { status: 'DONE', processedAt: new Date(), leaseUntil: null, lastError: null },
          });
          done += finished.count;
        } catch (e) {
          await this.recordFailure(
            job.id,
            job.attempts,
            e instanceof Error ? e.message : 'recompute failed',
          );
          failed += 1;
        }
      }
      return { reclaimed, claimed: claimed.length, done, failed };
    } finally {
      this.running = false;
    }
  }

  /** Restart recovery — leases of a crashed worker expire and their jobs
   *  return to PENDING (attempts count up so repeated crashes dead-letter). */
  private async reclaim(now: Date): Promise<number> {
    const res = await this.prisma.machineFuelRecomputeJob.updateMany({
      where: { status: 'PROCESSING', leaseUntil: { lt: now } },
      data: { status: 'PENDING', leaseUntil: null, attempts: { increment: 1 } },
    });
    return res.count;
  }

  /** Lease-safe claim for a single worker: optimistic PENDING → PROCESSING
   *  transition; a second claimant sees count 0 and moves on. */
  private async claim(now: Date, leaseUntil: Date) {
    const candidates = await this.prisma.machineFuelRecomputeJob.findMany({
      where: { status: 'PENDING', nextAttemptAt: { lte: now } },
      orderBy: { id: 'asc' },
      take: this.batchSize,
      select: { id: true, companyId: true, machineId: true, evidenceAt: true, attempts: true },
    });
    if (candidates.length === 0) return [];
    const ids = candidates.map((c) => c.id);
    const leased = await this.prisma.machineFuelRecomputeJob.updateMany({
      where: { id: { in: ids }, status: 'PENDING' },
      data: { status: 'PROCESSING', leaseUntil },
    });
    if (leased.count === 0) return [];
    return this.prisma.machineFuelRecomputeJob.findMany({
      where: { id: { in: ids }, status: 'PROCESSING', leaseUntil },
      select: { id: true, companyId: true, machineId: true, evidenceAt: true, attempts: true },
    });
  }

  private async recordFailure(jobId: string, attempts: number, message: string): Promise<void> {
    const next = attempts + 1;
    const dead = next >= MAX_ATTEMPTS;
    // Conditional like completion — a concurrent re-enqueue reset the row to
    // PENDING; this stale failure bookkeeping must not clobber the new intent.
    await this.prisma.machineFuelRecomputeJob.updateMany({
      where: { id: jobId, status: 'PROCESSING' },
      data: {
        status: dead ? 'DEAD' : 'PENDING',
        attempts: next,
        leaseUntil: null,
        lastError: message.slice(0, 1000),
        nextAttemptAt: new Date(Date.now() + BASE_BACKOFF_MS * 2 ** attempts),
      },
    });
  }
}
