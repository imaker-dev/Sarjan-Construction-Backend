import { Queue, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import type { PrismaClient } from '@prisma/client';
import type { MachineInspectionService } from './service.js';
import type { MachineInspectionMaterializationService } from './plan-materialization.js';

export const INSPECTION_QUEUE = 'machine-inspection-sweep';
export const INSPECTION_RECONCILE_JOB = 'reconcile-inspection-assignments';
export const INSPECTION_MATERIALIZE_JOB = 'materialize-inspection-plans';
export const INSPECTION_MATERIALIZE_INTERVAL_MS = 60_000; // 1 minute
export const INSPECTION_SWEEP_INTERVAL_MS = 120_000; // 2 minutes

/**
 * BullMQ reconciliation worker for inspection assignments. Retry-safe and
 * batch-bounded by design (the service reconciles each task/machine in its
 * own transaction — a poisoned row never stalls the sweep, and a crashed
 * worker simply re-runs the same candidates next tick):
 *
 *   1. Assignee-ineligibility reconciliation — leads who lost membership,
 *      status, or operation eligibility return their task to the department
 *      pool or surface ESCALATED_UNASSIGNED. Nothing is silently completed.
 *   2. Deadline-passed unclaimed tasks surface ESCALATED_UNASSIGNED.
 *   3. Initial-receipt repair scan — NOT a fleet backfill. Only machines
 *      created at/after the durable rollout boundary
 *      (MachineInspectionSettings.initialReceiptScanSince) missing their
 *      initial-receipt task are recovered, exactly once. A null boundary
 *      disables the scan entirely: pre-existing fleet machines remain
 *      explicitly unassessed until an authorized rollout sets the boundary.
 *
 * Business logic resides entirely in MachineInspectionService; this class
 * owns scheduling only.
 */
export class MachineInspectionWorker {
  private queue: Queue | null = null;
  private worker: Worker | null = null;
  private started = false;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly service: MachineInspectionService,
    private readonly connection: Redis,
    private readonly log: (msg: string, meta?: Record<string, unknown>) => void = () => undefined,
    // B2-2 scheduled occurrence generation — optional so existing tests and
    // deployments wire it explicitly; when absent the worker only reconciles.
    private readonly materialization?: MachineInspectionMaterializationService,
    // B2-3 reminder dispatch — same enablement rule: the materialize tick
    // drives overdue-row creation and the bounded fire pass.
    private readonly reminders?: {
      materializeOverdueRows: (
        companyId: string,
        now?: Date,
      ) => Promise<{ scanned: number; overdueCreated: number; escalationsCreated: number }>;
      dispatchDueReminders: (
        companyId: string,
        now?: Date,
      ) => Promise<{
        claimed: number;
        sent: number;
        superseded: number;
        deferred: number;
        errors: { reminderId: string; message: string }[];
      }>;
    },
    // B3 expiry monitor — a bounded pass per company per tick. Expiry never
    // rewrites decisions or releases holds; readiness degrades because it is
    // derived live, and the pass emits deduplicated notification truth.
    private readonly expiryMonitor?: {
      runExpiryMonitorPass: (
        companyId: string,
        now?: Date,
        opts?: { batchSize?: number; expiringLeadDays?: number },
      ) => Promise<{
        examsScanned: number;
        expired: number;
        expiring: number;
        documentsExpired: number;
        errors: number;
      }>;
    },
  ) {}

  async start(): Promise<void> {
    if (this.started) return;
    this.queue = new Queue(INSPECTION_QUEUE, { connection: this.connection });
    this.worker = new Worker(
      INSPECTION_QUEUE,
      async (job) => {
        if (job.name === INSPECTION_MATERIALIZE_JOB) {
          if (this.materialization === undefined) return;
          const companies = await this.prisma.company.findMany({
            where: { isPlatform: false, status: 'ACTIVE' },
            select: { id: true },
          });
          for (const company of companies) {
            try {
              const result = await this.materialization.materializeDuePlans(company.id);
              if (
                result.tasksCreated + result.occurrencesCompleted + result.missedRecorded > 0 ||
                result.errors.length > 0
              ) {
                this.log('machine inspection plan materialization tick', {
                  companyId: company.id,
                  ...result,
                });
              }
            } catch (err) {
              this.log('machine inspection plan materialization company failure', {
                companyId: company.id,
                error: err instanceof Error ? err.message : String(err),
              });
            }
            // B2-3 reminder passes — failure-isolated per company exactly
            // like materialization. Overdue rows are created first, then the
            // bounded fire pass dispatches what is due.
            if (this.reminders !== undefined) {
              try {
                const overdue = await this.reminders.materializeOverdueRows(company.id);
                const dispatch = await this.reminders.dispatchDueReminders(company.id);
                if (
                  overdue.overdueCreated + overdue.escalationsCreated + dispatch.sent > 0 ||
                  dispatch.errors.length > 0
                ) {
                  this.log('machine inspection reminder tick', {
                    companyId: company.id,
                    ...overdue,
                    dispatch,
                  });
                }
              } catch (err) {
                this.log('machine inspection reminder company failure', {
                  companyId: company.id,
                  error: err instanceof Error ? err.message : String(err),
                });
              }
            }
            // B3 expiry monitor — same failure isolation. NEVER mutates
            // holds, decisions, or readiness rows (none exist to mutate).
            if (this.expiryMonitor !== undefined) {
              try {
                const expiry = await this.expiryMonitor.runExpiryMonitorPass(company.id);
                if (
                  expiry.expired + expiry.expiring + expiry.documentsExpired > 0 ||
                  expiry.errors > 0
                ) {
                  this.log('machine expiry monitor tick', { companyId: company.id, ...expiry });
                }
              } catch (err) {
                this.log('machine expiry monitor company failure', {
                  companyId: company.id,
                  error: err instanceof Error ? err.message : String(err),
                });
              }
            }
          }
          return;
        }
        if (job.name !== INSPECTION_RECONCILE_JOB) return;
        const companies = await this.prisma.company.findMany({
          where: { isPlatform: false, status: 'ACTIVE' },
          select: { id: true },
        });
        for (const company of companies) {
          try {
            const sweep = await this.service.reconcileSweep(company.id);
            const backstop = await this.service.reconcileInitialReceipts(company.id);
            if (
              sweep.requeued + sweep.escalated + backstop.created > 0 ||
              sweep.errors + backstop.errors > 0
            ) {
              this.log('machine inspection reconciliation tick', {
                companyId: company.id,
                ...sweep,
                backstop,
              });
            }
          } catch (err) {
            this.log('machine inspection reconciliation company failure', {
              companyId: company.id,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      },
      { connection: this.connection, concurrency: 1 },
    );
    await this.queue.add(
      INSPECTION_RECONCILE_JOB,
      {},
      { repeat: { every: INSPECTION_SWEEP_INTERVAL_MS }, jobId: INSPECTION_RECONCILE_JOB },
    );
    if (this.materialization !== undefined) {
      // Deterministic jobId — BullMQ dedupes the repeatable registration, so
      // restarts and overlapping deployments never double-schedule.
      await this.queue.add(
        INSPECTION_MATERIALIZE_JOB,
        {},
        {
          repeat: { every: INSPECTION_MATERIALIZE_INTERVAL_MS },
          jobId: INSPECTION_MATERIALIZE_JOB,
        },
      );
    }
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
