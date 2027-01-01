import { Queue, Worker } from 'bullmq';
import fp from 'fastify-plugin';
import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import type { Redis } from 'ioredis';
import {
  evaluateContractorOnboarding,
  evaluateLabourOnboarding,
} from './onboarding-checklist.js';

export const ONBOARDING_DIGEST_QUEUE = 'labour-onboarding-digest';
export const ONBOARDING_DIGEST_JOB = 'daily-onboarding-digest';

function istDateString(date: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

/**
 * Computes incomplete labour & contractor counts per active site and records
 * one idempotent ONBOARDING_DAILY_DIGEST outbox event per site per IST day
 * targeting that site's active SITE_ENGINEER principals.
 */
export async function processDailyOnboardingDigest(
  prisma: PrismaClient,
  now = new Date(),
): Promise<{ sitesNotified: number; skipped: number }> {
  const businessDate = istDateString(now);
  const sites = await prisma.site.findMany({
    where: { status: 'ACTIVE' },
    select: { id: true, companyId: true, name: true },
  });
  let sitesNotified = 0;
  let skipped = 0;

  for (const site of sites) {
    const eventKey = `onboarding-digest:${site.id}:${businessDate}`;
    const existing = await prisma.outboxEvent.findFirst({
      where: { companyId: site.companyId, eventKey },
      select: { id: true },
    });
    if (existing !== null) {
      skipped += 1;
      continue;
    }

    const [roleRows, deptRows] = await Promise.all([
      prisma.roleAssignment.findMany({
        where: {
          companyId: site.companyId,
          scopeType: 'SITE',
          siteId: site.id,
          revokedAt: null,
          AND: [
            { OR: [{ effectiveFrom: null }, { effectiveFrom: { lte: now } }] },
            { OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }] },
          ],
          role: { key: 'SITE_ENGINEER' },
        },
        select: { principalId: true },
      }),
      prisma.departmentMembership.findMany({
        where: {
          companyId: site.companyId,
          endedAt: null,
          OR: [{ suspendUntil: null }, { suspendUntil: { lte: now } }],
          department: {
            companyId: site.companyId,
            status: 'ACTIVE',
            category: { in: ['SITE_ENGINEERING', 'SAFETY'] },
            siteId: site.id,
          },
          employee: { principalId: { not: null }, status: 'ACTIVE' },
        },
        select: { employee: { select: { principalId: true } } },
      }),
    ]);

    const recipientSet = new Set<string>();
    for (const r of roleRows) recipientSet.add(r.principalId);
    for (const d of deptRows) {
      if (d.employee.principalId) recipientSet.add(d.employee.principalId);
    }
    if (recipientSet.size === 0) {
      skipped += 1;
      continue;
    }

    const [engagements, contractors] = await Promise.all([
      prisma.labourEngagement.findMany({
        where: { companyId: site.companyId, siteId: site.id, status: 'ACTIVE' },
        select: {
          employeeId: true,
          fitnessStatus: true,
          employee: {
            select: {
              contactPhone: true,
              emergencyContactName: true,
              emergencyContactPhone: true,
            },
          },
        },
      }),
      prisma.contractor.findMany({
        where: {
          companyId: site.companyId,
          status: 'ACTIVE',
          OR: [{ siteIds: { isEmpty: true } }, { siteIds: { has: site.id } }],
        },
      }),
    ]);

    const employeeIds = [...new Set(engagements.map((e) => e.employeeId))];
    const docTypesMap = new Map<string, Set<string>>();
    if (employeeIds.length > 0) {
      const docs = await prisma.employeeDocument.findMany({
        where: { companyId: site.companyId, employeeId: { in: employeeIds } },
        select: { employeeId: true, documentType: true },
      });
      for (const doc of docs) {
        let set = docTypesMap.get(doc.employeeId);
        if (set === undefined) {
          set = new Set<string>();
          docTypesMap.set(doc.employeeId, set);
        }
        set.add(doc.documentType);
      }
    }

    let incompleteWorkers = 0;
    for (const eng of engagements) {
      const res = evaluateLabourOnboarding({
        contactPhone: eng.employee.contactPhone,
        emergencyContactName: eng.employee.emergencyContactName,
        emergencyContactPhone: eng.employee.emergencyContactPhone,
        fitnessStatus: eng.fitnessStatus,
        documentTypes: docTypesMap.get(eng.employeeId) ?? new Set<string>(),
      });
      if (res.onboardingPendingCount > 0) incompleteWorkers += 1;
    }

    let incompleteContractors = 0;
    for (const c of contractors) {
      if (evaluateContractorOnboarding(c).onboardingPendingCount > 0) {
        incompleteContractors += 1;
      }
    }

    if (incompleteWorkers === 0 && incompleteContractors === 0) {
      skipped += 1;
      continue;
    }

    await prisma.outboxEvent.create({
      data: {
        companyId: site.companyId,
        eventType: 'ONBOARDING_DAILY_DIGEST',
        aggregateType: 'SITE',
        aggregateId: site.id,
        eventKey,
        payload: {
          recipientPrincipalIds: [...recipientSet],
          summary: {
            siteName: site.name,
            incompleteWorkers: String(incompleteWorkers),
            incompleteContractors: String(incompleteContractors),
            businessDate,
          },
        },
      },
    });
    sitesNotified += 1;
  }

  return { sitesNotified, skipped };
}

export class OnboardingReminderWorker {
  private queue: Queue | null = null;
  private worker: Worker | null = null;
  private started = false;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly connection: Redis,
    private readonly log: (msg: string, meta?: Record<string, unknown>) => void = () => undefined,
  ) {}

  async start(): Promise<void> {
    if (this.started) return;
    this.queue = new Queue(ONBOARDING_DIGEST_QUEUE, { connection: this.connection });
    this.worker = new Worker(
      ONBOARDING_DIGEST_QUEUE,
      async (job) => {
        if (job.name === ONBOARDING_DIGEST_JOB) {
          const res = await processDailyOnboardingDigest(this.prisma);
          this.log('onboarding daily digest tick', res);
        }
      },
      { connection: this.connection, concurrency: 1 },
    );
    await this.queue.add(
      ONBOARDING_DIGEST_JOB,
      {},
      { repeat: { pattern: '0 9 * * *', tz: 'Asia/Kolkata' }, jobId: ONBOARDING_DIGEST_JOB },
    );
    this.started = true;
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

export const onboardingReminderWorkerPlugin = fp(
  async (app: FastifyInstance, opts: { worker: OnboardingReminderWorker }) => {
    // Same lifecycle gate as the notification/attendance relay workers:
    // NOTIFICATIONS_WORKER 'on', or 'auto' in production. Before this the
    // worker started in every non-test boot, which made it impossible to
    // build a production-shaped app without live queue infrastructure.
    const mode = app.config.NOTIFICATIONS_WORKER;
    const enabled = mode === 'on' || (mode === 'auto' && app.config.NODE_ENV === 'production');
    if (!enabled) return;
    app.addHook('onReady', async () => {
      await opts.worker.start();
    });
    app.addHook('onClose', async () => {
      await opts.worker.close();
    });
  },
  { name: 'onboarding-reminder-worker' },
);
