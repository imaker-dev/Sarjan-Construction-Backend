import { Queue, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import type { PrismaClient } from '@prisma/client';
import type { MachineBookingMonitoringService } from './monitoring-service.js';

export const BOOKING_MONITOR_QUEUE = 'machine-booking-monitor-sweep';
export const BOOKING_MONITOR_JOB = 'booking-monitor-sweep';
export const BOOKING_MONITOR_INTERVAL_MS = 60_000; // 1 minute

/**
 * BullMQ sweep for machine-booking monitoring (M5). Scheduling only — every
 * decision lives in MachineBookingMonitoringService. Each tick iterates all
 * active tenants sequentially (fair progress), each company's sweep is
 * bounded and failure-isolated (a poisoned tenant never stalls the rest),
 * and every dispatch/no-show/expiry revalidates live state inside its own
 * transaction — a crashed worker just re-runs the same candidates next
 * tick, and duplicate workers contend safely on the QUEUED→DISPATCHING
 * claim and the reminder/outbox unique keys.
 */
export class MachineBookingMonitorWorker {
  private queue: Queue | null = null;
  private worker: Worker | null = null;
  private started = false;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly service: MachineBookingMonitoringService,
    private readonly connection: Redis,
    private readonly log: (msg: string, meta?: Record<string, unknown>) => void = () => undefined,
  ) {}

  async start(): Promise<void> {
    if (this.started) return;
    this.queue = new Queue(BOOKING_MONITOR_QUEUE, { connection: this.connection });
    this.worker = new Worker(
      BOOKING_MONITOR_QUEUE,
      async (job) => {
        if (job.name !== BOOKING_MONITOR_JOB) return;
        const companies = await this.prisma.company.findMany({
          where: { isPlatform: false, status: 'ACTIVE' },
          select: { id: true },
        });
        for (const company of companies) {
          try {
            const result = await this.service.sweepCompany(company.id);
            const activity =
              result.remindersPlanned + result.remindersDispatched + result.remindersSuppressed +
              result.remindersNoRecipients + result.lateFlagged + result.autoNoShows +
              result.autoExpired + result.disruptionsNotified;
            if (activity > 0) {
              this.log('machine booking monitor tick', { companyId: company.id, ...result });
            }
          } catch (err) {
            this.log('machine booking monitor company failure', {
              companyId: company.id,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      },
      { connection: this.connection, concurrency: 1 },
    );
    await this.queue.add(
      BOOKING_MONITOR_JOB,
      {},
      { repeat: { every: BOOKING_MONITOR_INTERVAL_MS }, jobId: BOOKING_MONITOR_JOB },
    );
    this.started = true;
  }

  isReady(): boolean {
    return this.started;
  }

  async close(): Promise<void> {
    await this.worker?.close();
    await this.queue?.close();
    this.connection.disconnect();
    this.started = false;
  }
}
