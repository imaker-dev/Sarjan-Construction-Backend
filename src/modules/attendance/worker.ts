import { Queue, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import type { AttendanceService } from './service.js';
import type { TvtReminderService } from './tvt-reminder.js';
import type { TvtService } from '../tvt/service.js';

export const ATTENDANCE_QUEUE = 'attendance-sweep';
export const SWEEP_JOB = 'sweep-stale-sessions';
export const SETTLEMENT_JOB = 'eod-daily-settlement';
export const AUTO_CLOSE_JOB = 'scheduled-end-auto-close';
export const TVT_REMINDER_JOB = 'tvt-reminder-dispatch';
export const TVT_SESSION_JOB = 'tvt-session-lifecycle';
export const SWEEP_INTERVAL_MS = 60_000;
export const SETTLEMENT_INTERVAL_MS = 300_000; // 5 minutes periodic settlement check
export const AUTO_CLOSE_INTERVAL_MS = 60_000;
export const TVT_REMINDER_INTERVAL_MS = 60_000;
export const TVT_SESSION_INTERVAL_MS = 60_000;

/**
 * BullMQ background worker for:
 * 1. Sweeping stale attendance sessions (>24h without punch out) — safety net.
 * 2. Scheduled-end auto clock-out — closes IN_PROGRESS sessions at their
 *    pinned scheduled end / +grace (idempotent, conditional status update).
 * 3. End-of-Day automated settlement & DailySiteReport auto-calculation —
 *    only closes sessions whose business day or scheduled end has ended.
 * Owns job scheduling only; business logic resides entirely in AttendanceService.
 */
export class AttendanceWorker {
  private queue: Queue | null = null;
  private worker: Worker | null = null;
  private started = false;

  constructor(
    private readonly service: AttendanceService,
    private readonly connection: Redis,
    private readonly log: (msg: string, meta?: Record<string, unknown>) => void = () => undefined,
    private readonly tvtReminderService?: TvtReminderService,
    private readonly tvtSessionService?: TvtService,
  ) {}

  async start(): Promise<void> {
    if (this.started) return;
    this.queue = new Queue(ATTENDANCE_QUEUE, { connection: this.connection });
    this.worker = new Worker(
      ATTENDANCE_QUEUE,
      async (job) => {
        if (job.name === SWEEP_JOB) {
          const autoClosedCount = await this.service.sweepStaleSessions();
          this.log('attendance stale sessions sweep tick', { autoClosedCount });
        } else if (job.name === AUTO_CLOSE_JOB) {
          const res = await this.service.closeSessionsAtScheduledEnd();
          this.log('attendance scheduled-end auto close tick', res);
        } else if (job.name === SETTLEMENT_JOB) {
          const res = await this.service.settleAllActiveSites();
          this.log('attendance eod daily settlement tick', res);
        } else if (job.name === TVT_REMINDER_JOB && this.tvtReminderService !== undefined) {
          const res = await this.tvtReminderService.processDueTvtReminders();
          this.log('tvt reminder dispatch tick', res);
        } else if (job.name === TVT_SESSION_JOB && this.tvtSessionService !== undefined) {
          const gen = await this.tvtSessionService.materializeDueSessions();
          this.log('tvt schedule materialization tick', gen);
          const res = await this.tvtSessionService.sweepLifecycle();
          this.log('tvt session lifecycle tick', res);
          const reminders = await this.tvtSessionService.processDueReminders();
          this.log('tvt session reminder dispatch tick', reminders);
        }
      },
      { connection: this.connection, concurrency: 1 },
    );
    await this.queue.add(SWEEP_JOB, {}, { repeat: { every: SWEEP_INTERVAL_MS }, jobId: SWEEP_JOB });
    await this.queue.add(
      AUTO_CLOSE_JOB,
      {},
      { repeat: { every: AUTO_CLOSE_INTERVAL_MS }, jobId: AUTO_CLOSE_JOB },
    );
    await this.queue.add(
      SETTLEMENT_JOB,
      {},
      { repeat: { every: SETTLEMENT_INTERVAL_MS }, jobId: SETTLEMENT_JOB },
    );
    if (this.tvtReminderService !== undefined) {
      await this.queue.add(
        TVT_REMINDER_JOB,
        {},
        { repeat: { every: TVT_REMINDER_INTERVAL_MS }, jobId: TVT_REMINDER_JOB },
      );
    }
    if (this.tvtSessionService !== undefined) {
      await this.queue.add(
        TVT_SESSION_JOB,
        {},
        { repeat: { every: TVT_SESSION_INTERVAL_MS }, jobId: TVT_SESSION_JOB },
      );
    }
    this.started = true;
  }

  isReady(): boolean {
    return this.started;
  }

  async close(): Promise<void> {
    if (this.worker !== null) await this.worker.close();
    if (this.queue !== null) await this.queue.close();
    this.connection.disconnect();
    this.worker = null;
    this.queue = null;
    this.started = false;
  }
}
