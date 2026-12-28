// Diesel/Fuel F1 — low-stock reminder sweep.
//
// Mirrors the machinery monitoring-worker pattern: a bounded tick iterating
// due reminder episodes, each processed in its own failure-isolated
// transaction. Reminders are retry-safe: the episode row carries
// notificationsSent/lastNotifiedAt/nextReminderAt and the outbox eventKey is
// deterministic per (episode, ordinal) — a crash between outbox write and
// episode update can never double-notify because the whole iteration is one
// transaction. Caps are hard: reminderMaxCount bounds REMINDERS (the initial
// opening notification never consumes the reminder budget).

import type { PrismaClient } from '@prisma/client';
import { EVT_FUEL_LOW_STOCK_REMINDER } from './types.js';

/** Frozen/missing-storage episodes are re-checked on this cadence — long
 *  enough to keep the due head clear, short enough that re-enabling alerts
 *  resumes reminders promptly. */
const FROZEN_RECHECK_MS = 30 * 60_000;

export class MachineFuelAlertWorker {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly tickMs = 60_000,
  ) {}

  start(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => {
      void this.tick().catch(() => {
        // Sweep failure is isolated — the next tick retries; episodes are
        // durable rows, never in-memory state.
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

  async tick(): Promise<{ reminded: number }> {
    if (this.running) return { reminded: 0 };
    this.running = true;
    try {
      const now = new Date();
      // Episodes due for a reminder: open, nextReminderAt reached, alerts
      // still enabled on the storage, reminder budget remaining.
      // Deterministic oldest-due-first scan — required for bounded progress:
      // an unordered take(100) repeatedly returns the same rows when failing
      // or frozen episodes occupy the head of the due set.
      const dueRows = await this.prisma.machineFuelAlertEpisode.findMany({
        where: {
          status: 'OPEN',
          nextReminderAt: { lte: now },
        },
        orderBy: [{ nextReminderAt: 'asc' }, { id: 'asc' }],
        select: { id: true, companyId: true, storageId: true, notificationsSent: true },
        take: 100,
      });
      const storageIds = [...new Set(dueRows.map((r) => r.storageId))];
      const storages = await this.prisma.machineFuelStorage.findMany({
        where: { id: { in: storageIds } },
        select: {
          id: true,
          code: true,
          name: true,
          postedBalanceLitres: true,
          lowStockThresholdLitres: true,
          lowStockAlertsEnabled: true,
          reminderCadenceMinutes: true,
          reminderMaxCount: true,
        },
      });
      const byId = new Map(storages.map((st) => [st.id, st]));
      const due = dueRows
        .map((r) => ({ ...r, storage: byId.get(r.storageId) }))
        .filter((r) => r.storage?.lowStockAlertsEnabled === true);
      // Frozen/dead-end episodes must not occupy the bounded scan head
      // forever — defer them so healthy episodes behind them progress.
      // A disabled storage's open episode stays factually OPEN and is
      // re-checked periodically; re-enable resumes reminders on that check.
      const deferred = dueRows.filter((r) => byId.get(r.storageId)?.lowStockAlertsEnabled !== true);
      if (deferred.length > 0) {
        await this.prisma.machineFuelAlertEpisode.updateMany({
          where: { id: { in: deferred.map((r) => r.id) } },
          data: { nextReminderAt: new Date(Date.now() + FROZEN_RECHECK_MS) },
        });
      }
      let reminded = 0;
      for (const episode of due) {
        const s = episode.storage;
        if (s === undefined) continue;
        // notificationsSent counts the opening notification (1) plus sent
        // reminders; the reminder budget is reminderMaxCount.
        const remindersSent = episode.notificationsSent - 1;
        const cadenceMinutes = s.reminderCadenceMinutes;
        if (cadenceMinutes === null || remindersSent >= s.reminderMaxCount) {
          // Budget exhausted — stop scheduling without falsifying the
          // episode: it stays factually OPEN until replenishment/settings.
          await this.prisma.machineFuelAlertEpisode.update({
            where: { id: episode.id },
            data: { nextReminderAt: null },
          });
          continue;
        }
        try {
          await this.prisma.$transaction(async (tx) => {
            const ordinal = remindersSent + 1;
            const recipients = await this.fuelRecipients(tx, episode.companyId, episode.storageId);
            // createMany + skipDuplicates = INSERT … ON CONFLICT DO NOTHING —
            // a duplicate reminder key neither errors nor aborts the sweep
            // transaction (a caught P2002 would still poison it).
            await tx.outboxEvent.createMany({
              data: [
                {
                  companyId: episode.companyId,
                  eventType: EVT_FUEL_LOW_STOCK_REMINDER,
                  aggregateType: 'MACHINE_FUEL_ALERT',
                  aggregateId: episode.id,
                  eventKey: `fuel-alert:${episode.id}:reminder:${ordinal}`,
                  payload: {
                    recipientPrincipalIds: recipients,
                    summary: {
                      storageCode: s.code,
                      storageName: s.name,
                      balance: String(s.postedBalanceLitres),
                      threshold: String(s.lowStockThresholdLitres),
                      reminderOrdinal: String(ordinal),
                    },
                  } as never,
                },
              ],
              skipDuplicates: true,
            });
            await tx.machineFuelAlertEpisode.update({
              where: { id: episode.id },
              data: {
                notificationsSent: { increment: 1 },
                lastNotifiedAt: new Date(),
                nextReminderAt: new Date(Date.now() + cadenceMinutes * 60_000),
              },
            });
          });
          reminded += 1;
        } catch {
          // Per-episode failure isolation — a failing episode is deferred to
          // its next cadence slot so it never starves the due set behind it.
          await this.prisma.machineFuelAlertEpisode
            .update({
              where: { id: episode.id },
              data: { nextReminderAt: new Date(Date.now() + cadenceMinutes * 60_000) },
            })
            .catch(() => undefined);
        }
      }
      return { reminded };
    } finally {
      this.running = false;
    }
  }

  /** Same resolution contract as the service — duplicated here in small
   *  form to keep the worker dependency-free of the service singleton. */
  private async fuelRecipients(
    tx: Parameters<Parameters<PrismaClient['$transaction']>[0]>[0],
    companyId: string,
    storageId: string,
  ): Promise<string[]> {
    const storage = await tx.machineFuelStorage.findFirst({
      where: { id: storageId, companyId },
      select: { departmentId: true },
    });
    if (storage === null) return [];
    const dept = await tx.department.findFirst({
      where: { id: storage.departmentId, companyId },
      select: { scopeType: true, siteId: true, projectId: true, baseHeadOfficeId: true },
    });
    if (dept === null) return [];
    const now = new Date();
    const members = await tx.departmentMembership.findMany({
      where: {
        companyId,
        departmentId: storage.departmentId,
        startedAt: { lte: now },
        OR: [{ endedAt: null }, { endedAt: { gt: now } }],
      },
      select: { employee: { select: { principalId: true, status: true } } },
    });
    const scopeOr: Record<string, unknown>[] = [{ scopeType: 'COMPANY' }];
    if (dept.siteId !== null) scopeOr.push({ scopeType: 'SITE', siteId: dept.siteId });
    if (dept.projectId !== null) {
      scopeOr.push({ scopeType: 'PROJECT', projectId: dept.projectId });
      scopeOr.push({ scopeType: 'SITE', site: { projectId: dept.projectId } });
    }
    if (dept.baseHeadOfficeId !== null) {
      scopeOr.push({ scopeType: 'HEAD_OFFICE', headOfficeId: dept.baseHeadOfficeId });
    }
    const leadership = await tx.roleAssignment.findMany({
      where: {
        companyId,
        revokedAt: null,
        AND: [
          { OR: [{ effectiveFrom: null }, { effectiveFrom: { lte: now } }] },
          { OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }] },
          { OR: scopeOr },
        ],
        role: { key: { in: ['PROJECT_INCHARGE', 'PROJECT_DIRECTOR', 'PROJECT_MANAGER'] } },
      } as never,
      select: { principalId: true },
      distinct: ['principalId'],
    });
    const pids = new Set<string>();
    for (const m of members) {
      if (m.employee.status === 'ACTIVE' && m.employee.principalId !== null) {
        pids.add(m.employee.principalId);
      }
    }
    for (const l of leadership) pids.add(l.principalId);
    return [...pids];
  }
}
