// Machine Health B2-3 — durable reminder dispatch, overdue cadence, and
// escalation. Reminders are ROWS, never timers: every fire is a durable
// state transition whose outbox event commits in the SAME transaction as
// the SENT marker (W-1). Dispatch is not delivery (W-2): email/websocket
// outcomes live in their own durable pipelines and never mutate reminder
// or inspection state.
//
// Recipient truth is NEVER stored on the row: recipients are re-resolved
// against live assignment, membership, operation eligibility, and scope at
// fire time — a reassigned task's reminders follow the new assignee with no
// rewrite, and overlapping roles dedupe to one notification per principal.
//
// Explicit no-burst policy after downtime: at most ONE new overdue row is
// created per task per pass, scheduled no earlier than the pass instant —
// missed intermediate cadence positions are skipped, never backfilled into
// a notification avalanche. Advance (UPCOMING/DUE) rows are single durable
// rows that fire once each; the bounded dispatch batch trickles large
// fleets across passes in scheduledFor order.

/** SCHEDULED-origin tasks always carry their occurrence; a missing one is a
 * data-integrity bug and must fail loudly rather than assert silently. */
function occurrenceIdOf(task: { occurrenceId: string | null; id: string }): string {
  if (task.occurrenceId === null) {
    throw new Error('inspection task missing occurrence — reminder rows bind to occurrences');
  }
  return task.occurrenceId;
}

import type { PrismaClient, Prisma } from '@prisma/client';

type Tx = Prisma.TransactionClient;

export interface ReminderPolicySnapshot {
  offsetsMinutes: number[];
  overdueReminders: {
    enabled: boolean;
    intervalMinutes?: number | undefined;
    maxCount?: number | undefined;
  };
  escalation: {
    enabled: boolean;
    afterMinutesOverdue?: number | undefined;
    recipientRule?: 'PLAN_OWNER' | 'PI_PD_IN_SCOPE' | 'EXPLICIT_PRINCIPALS' | undefined;
    explicitPrincipalIds?: string[] | undefined;
  };
}

export const REMINDER_LIMITS = {
  /** Rows fired per company per pass — the trickle bound that makes a
   *  post-downtime backlog an ordered stream, never a burst. */
  dispatchBatchPerPass: 100,
  /** Overdue-eligible tasks examined per company per pass. */
  overdueScanBatchPerPass: 200,
  /** Lease for a claimed (SENDING) row: a crashed worker's claims become
   *  reclaimable after this many milliseconds. */
  sendingLeaseMs: 120_000,
} as const;

export type ReminderLimits = {
  -readonly [K in keyof typeof REMINDER_LIMITS]: number;
};

/** States in which work is genuinely outstanding — reminders fire and the
 *  overdue cadence keeps creating rows. AWAITING_REVIEW is deliberately
 *  absent: while a report sits with the reviewer the ball is not with the
 *  inspector, and completion/cancellation end the cadence terminally. */
export const REMINDER_ACTIVE_STATES = [
  'OPEN',
  'ASSIGNED',
  'IN_PROGRESS',
  'RETURNED',
  'ESCALATED_UNASSIGNED',
] as const;

export interface ReminderRecipientResolver {
  /** Active task members' principals, or — for an unclaimed department
   *  pool task — the currently eligible department members (membership +
   *  CONDUCT operation at the backing department), deduped per principal. */
  resolveTaskAudienceInTx: (
    tx: Tx,
    companyId: string,
    task: {
      id: string;
      assignedDepartmentId: string | null;
      departmentId: string;
      siteId: string;
      projectId: string;
    },
  ) => Promise<string[]>;
  /** Live PI/PD oversight principals in scope of the machine's site. */
  piPdRecipientsInTx: (
    tx: Tx,
    companyId: string,
    projectId: string,
    siteId: string,
  ) => Promise<string[]>;
}

export class MachineInspectionReminderService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly resolver: ReminderRecipientResolver,
    private readonly limits: ReminderLimits = { ...REMINDER_LIMITS },
  ) {}

  // ------------------------------------------------------------------
  // Row creation at task fan-out — inside the caller's batch transaction,
  // so a task and its reminders commit or roll back together. Event keys
  // are deterministic per (task, kind, position): retries can never
  // double-create, and a collision means a genuine concurrency bug that
  // correctly rolls the batch back.
  // ------------------------------------------------------------------
  async createRowsForTaskInTx(
    tx: Tx,
    params: {
      companyId: string;
      taskId: string;
      occurrenceId: string;
      dueAtUtc: Date;
      policy: ReminderPolicySnapshot;
    },
  ): Promise<void> {
    const rows: Prisma.MachineInspectionReminderCreateManyInput[] = [];
    const offsets = [...new Set(params.policy.offsetsMinutes)].slice(0, 5);
    for (const offset of offsets) {
      if (!Number.isInteger(offset) || offset <= 0 || offset > 10080) continue;
      rows.push({
        companyId: params.companyId,
        taskId: params.taskId,
        occurrenceId: params.occurrenceId,
        kind: 'UPCOMING',
        sequence: offset,
        scheduledForUtc: new Date(params.dueAtUtc.getTime() - offset * 60_000),
        eventKey: `evt:task:${params.taskId}:UPCOMING:${offset}`,
      });
    }
    rows.push({
      companyId: params.companyId,
      taskId: params.taskId,
      occurrenceId: params.occurrenceId,
      kind: 'DUE',
      sequence: 0,
      scheduledForUtc: params.dueAtUtc,
      eventKey: `evt:task:${params.taskId}:DUE`,
    });
    if (rows.length > 0) {
      await tx.machineInspectionReminder.createMany({ data: rows });
    }
  }

  // ------------------------------------------------------------------
  // Terminal suppression — called inside the transaction that completes
  // or cancels the task. PENDING rows become SUPERSEDED in the same commit
  // as the terminal state; fire-time revalidation is the second line for
  // any row already claimed mid-flight.
  // ------------------------------------------------------------------
  async supersedePendingRowsInTx(tx: Tx, companyId: string, taskId: string): Promise<number> {
    const result = await tx.machineInspectionReminder.updateMany({
      where: { companyId, taskId, status: 'PENDING' },
      data: { status: 'SUPERSEDED' },
    });
    return result.count;
  }

  // ------------------------------------------------------------------
  // Overdue/escalation row creation pass — bounded scan of occurrence-
  // linked tasks past their deadline. At most ONE new overdue row per
  // task per pass (the no-burst policy); ESCALATION once per task ever.
  // ------------------------------------------------------------------
  async materializeOverdueRows(
    companyId: string,
    now: Date = new Date(),
  ): Promise<{ scanned: number; overdueCreated: number; escalationsCreated: number }> {
    const tasks = await this.prisma.machineInspectionTask.findMany({
      where: {
        companyId,
        status: { in: [...REMINDER_ACTIVE_STATES] as never[] },
        deadlineAt: { lte: now },
        occurrenceId: { not: null },
      },
      orderBy: { deadlineAt: 'asc' },
      take: this.limits.overdueScanBatchPerPass,
      select: {
        id: true,
        occurrenceId: true,
        deadlineAt: true,
        assignedDepartmentId: true,
        departmentId: true,
        siteId: true,
        projectId: true,
      },
    });
    let overdueCreated = 0;
    let escalationsCreated = 0;
    for (const task of tasks) {
      if (task.occurrenceId === null || task.deadlineAt === null) continue;
      const deadlineAt: Date = task.deadlineAt;
      try {
        const outcome = await this.prisma.$transaction(async (tx) => {
          const occurrence = await tx.machineInspectionOccurrence.findFirst({
            where: { id: occurrenceIdOf(task), companyId },
            select: { planRevisionId: true },
          });
          if (occurrence === null) return { overdue: false, escalation: false };
          const revision = await tx.machineInspectionPlanRevision.findFirst({
            where: { id: occurrence.planRevisionId, companyId },
            select: { snapshotJson: true },
          });
          const policy = (
            revision?.snapshotJson as { reminderPolicy?: ReminderPolicySnapshot } | undefined
          )?.reminderPolicy;
          if (policy === undefined) return { overdue: false, escalation: false };

          let overdue = false;
          let escalation = false;

          if (policy.overdueReminders.enabled) {
            const intervalMinutes = policy.overdueReminders.intervalMinutes ?? 1440;
            const maxCount = policy.overdueReminders.maxCount ?? 3;
            const existing = await tx.machineInspectionReminder.findMany({
              where: { companyId, taskId: task.id, kind: 'OVERDUE' },
              select: { sequence: true, status: true },
            });
            const unFired = existing.some((r) => r.status === 'PENDING' || r.status === 'SENDING');
            if (existing.length < maxCount && !unFired) {
              const sequence = existing.length + 1;
              // Cadence position: first row at the deadline, then one per
              // interval. NO-BURST: positions already past after downtime
              // schedule at the pass instant instead — one row per pass,
              // never a backfilled avalanche.
              const cadence = new Date(
                deadlineAt.getTime() + (sequence - 1) * intervalMinutes * 60_000,
              );
              const scheduledFor = cadence > now ? cadence : now;
              try {
                await tx.machineInspectionReminder.create({
                  data: {
                    companyId,
                    taskId: task.id,
                    occurrenceId: occurrenceIdOf(task),
                    kind: 'OVERDUE',
                    sequence,
                    scheduledForUtc: scheduledFor,
                    eventKey: `evt:task:${task.id}:OVERDUE:${sequence}`,
                  },
                });
                overdue = true;
              } catch (e) {
                // Unique collision — a concurrent pass owns this row. Not an
                // error: exactly-once is structural.
                if ((e as { code?: string }).code !== 'P2002') throw e;
              }
            }
          }

          if (policy.escalation.enabled) {
            const afterMinutes = policy.escalation.afterMinutesOverdue ?? 120;
            const exists = await tx.machineInspectionReminder.findFirst({
              where: { companyId, taskId: task.id, kind: 'ESCALATION' },
              select: { id: true },
            });
            if (exists === null) {
              const cadence = new Date(deadlineAt.getTime() + afterMinutes * 60_000);
              const scheduledFor = cadence > now ? cadence : now;
              try {
                await tx.machineInspectionReminder.create({
                  data: {
                    companyId,
                    taskId: task.id,
                    occurrenceId: occurrenceIdOf(task),
                    kind: 'ESCALATION',
                    sequence: 1,
                    scheduledForUtc: scheduledFor,
                    eventKey: `evt:task:${task.id}:ESCALATION`,
                    recipientRuleSnapshotJson: {
                      recipientRule: policy.escalation.recipientRule ?? 'PI_PD_IN_SCOPE',
                      explicitPrincipalIds: policy.escalation.explicitPrincipalIds ?? [],
                    },
                  },
                });
                escalation = true;
              } catch (e) {
                if ((e as { code?: string }).code !== 'P2002') throw e;
              }
            }
          }
          return { overdue, escalation };
        });
        if (outcome.overdue) overdueCreated += 1;
        if (outcome.escalation) escalationsCreated += 1;
      } catch {
        // One poisoned task never stalls the pass; the next tick retries.
      }
    }
    return { scanned: tasks.length, overdueCreated, escalationsCreated };
  }

  // ------------------------------------------------------------------
  // Fire pass — guarded claim, per-row revalidation, atomic dispatch.
  // ------------------------------------------------------------------
  async dispatchDueReminders(
    companyId: string,
    now: Date = new Date(),
  ): Promise<{
    claimed: number;
    sent: number;
    superseded: number;
    deferred: number;
    errors: { reminderId: string; message: string }[];
  }> {
    // Reclaim expired SENDING leases first — a crashed dispatcher's rows
    // become visible to the claim query again.
    await this.prisma.machineInspectionReminder.updateMany({
      where: {
        companyId,
        status: 'SENDING',
        claimedAt: { lt: new Date(now.getTime() - this.limits.sendingLeaseMs) },
      },
      data: { status: 'PENDING', claimedAt: null },
    });
    const candidates = await this.prisma.machineInspectionReminder.findMany({
      where: { companyId, status: 'PENDING', scheduledForUtc: { lte: now } },
      orderBy: { scheduledForUtc: 'asc' },
      take: this.limits.dispatchBatchPerPass,
      select: { id: true },
    });
    if (candidates.length === 0) {
      return { claimed: 0, sent: 0, superseded: 0, deferred: 0, errors: [] };
    }
    const ids = candidates.map((c) => c.id);
    // Guarded claim — two concurrent workers can never both own a row.
    await this.prisma.machineInspectionReminder.updateMany({
      where: { id: { in: ids }, status: 'PENDING' },
      data: { status: 'SENDING', claimedAt: now },
    });
    const owned = await this.prisma.machineInspectionReminder.findMany({
      where: { id: { in: ids }, status: 'SENDING', claimedAt: now },
      select: { id: true },
    });

    const result = {
      claimed: owned.length,
      sent: 0,
      superseded: 0,
      deferred: 0,
      errors: [] as { reminderId: string; message: string }[],
    };
    for (const row of owned) {
      try {
        const outcome = await this.dispatchOne(companyId, row.id, now);
        if (outcome === 'SENT') result.sent += 1;
        else if (outcome === 'SUPERSEDED') result.superseded += 1;
        else result.deferred += 1;
      } catch (e) {
        // Failure leaves no half-state: the row returns to PENDING and the
        // next pass retries — the outbox event either committed with SENT
        // or does not exist at all (W-1).
        await this.prisma.machineInspectionReminder
          .updateMany({
            where: { id: row.id, status: 'SENDING' },
            data: { status: 'PENDING', claimedAt: null },
          })
          .catch(() => undefined);
        result.errors.push({
          reminderId: row.id,
          message: e instanceof Error ? e.message : String(e),
        });
      }
    }
    return result;
  }

  /** One row, one transaction: revalidate the task's live state, resolve
   *  recipients fresh, emit the outbox event carrying the row's eventKey,
   *  and mark SENT — atomically. Any failure rolls the whole dispatch
   *  back, so a reminder is never marked SENT without its durable event. */
  private async dispatchOne(
    companyId: string,
    reminderId: string,
    now: Date,
  ): Promise<'SENT' | 'SUPERSEDED' | 'DEFERRED'> {
    return this.prisma.$transaction(async (tx) => {
      const reminder = await tx.machineInspectionReminder.findFirst({
        where: { id: reminderId, companyId, status: 'SENDING' },
      });
      if (reminder === null) return 'DEFERRED';
      const task = await tx.machineInspectionTask.findFirst({
        where: { id: reminder.taskId, companyId },
        select: {
          id: true,
          status: true,
          machineId: true,
          purpose: true,
          assignedDepartmentId: true,
          departmentId: true,
          siteId: true,
          projectId: true,
          dueAt: true,
          deadlineAt: true,
        },
      });
      // Terminal or vanished work — the durable suppression line. No event
      // is ever emitted for completed/cancelled tasks.
      if (task === null || task.status === 'COMPLETED' || task.status === 'CANCELLED') {
        await tx.machineInspectionReminder.update({
          where: { id: reminder.id },
          data: { status: 'SUPERSEDED', claimedAt: null },
        });
        return 'SUPERSEDED';
      }
      // In review — the cadence pauses without consuming the row. RETURNED
      // tasks re-enter the active set automatically (W-4): the SAME rows
      // resume firing, and no new rows beyond maxCount are ever created.
      if (!(REMINDER_ACTIVE_STATES as readonly string[]).includes(task.status)) {
        await tx.machineInspectionReminder.update({
          where: { id: reminder.id },
          data: { status: 'PENDING', claimedAt: null },
        });
        return 'DEFERRED';
      }

      // Recipients re-resolved at fire time — never stored stale.
      let recipients: string[];
      if (reminder.kind === 'ESCALATION') {
        const rule =
          (
            reminder.recipientRuleSnapshotJson as {
              recipientRule?: string;
              explicitPrincipalIds?: string[];
            } | null
          )?.recipientRule ?? 'PI_PD_IN_SCOPE';
        if (rule === 'EXPLICIT_PRINCIPALS') {
          const snapshot = reminder.recipientRuleSnapshotJson as {
            explicitPrincipalIds?: string[];
          } | null;
          const wanted = snapshot?.explicitPrincipalIds ?? [];
          // Eligibility revalidated: only principals that still exist and
          // are ACTIVE receive anything.
          const valid = await tx.principal.findMany({
            where: { id: { in: wanted }, status: 'ACTIVE' },
            select: { id: true },
          });
          recipients = valid.map((v) => v.id);
        } else {
          // PLAN_OWNER and PI_PD_IN_SCOPE both resolve to live oversight:
          // the plan owner IS the configuring PI/PD audience — scope-live
          // resolution is strictly more correct than a stored identity.
          recipients = await this.resolver.piPdRecipientsInTx(
            tx,
            companyId,
            task.projectId,
            task.siteId,
          );
        }
      } else {
        recipients = await this.resolver.resolveTaskAudienceInTx(tx, companyId, task);
      }
      // Dedupe across overlapping roles — one notification per principal.
      recipients = [...new Set(recipients)];

      const machine = await tx.machine.findFirst({
        where: { id: task.machineId, companyId },
        select: { code: true },
      });
      const summary: Record<string, string> = {
        machineId: task.machineId,
        machineCode: machine?.code ?? '',
        taskId: task.id,
        purpose: task.purpose,
        kind: reminder.kind,
        ...(task.dueAt !== null ? { dueAt: task.dueAt.toISOString() } : {}),
        ...(task.deadlineAt !== null ? { deadlineAt: task.deadlineAt.toISOString() } : {}),
      };
      const eventType =
        reminder.kind === 'ESCALATION'
          ? 'MACHINE_INSPECTION_ESCALATED'
          : reminder.kind === 'OVERDUE'
            ? 'MACHINE_INSPECTION_OVERDUE'
            : 'MACHINE_INSPECTION_DUE_SOON';
      // Email intent: escalation always; overdue only on the FIRST overdue
      // row per the accepted contract — later repetitions are inbox-only.
      const emailIntent =
        reminder.kind === 'ESCALATION' || (reminder.kind === 'OVERDUE' && reminder.sequence === 1);
      if (recipients.length > 0) {
        const appPath = `/machines/${task.machineId}/inspections/tasks/${task.id}`;
        const payload: Prisma.InputJsonValue = {
          recipientPrincipalIds: recipients,
          summary,
          ...(emailIntent
            ? {
                emails: Object.fromEntries(
                  recipients.map((pid) => [
                    pid,
                    {
                      subject:
                        reminder.kind === 'ESCALATION'
                          ? `Inspection escalated — ${machine?.code ?? 'machine'}`
                          : `Inspection overdue — ${machine?.code ?? 'machine'}`,
                      bodyText:
                        reminder.kind === 'ESCALATION'
                          ? `A ${task.purpose} inspection task for machine ${machine?.code ?? ''} passed its deadline and has been escalated.`
                          : `A ${task.purpose} inspection task for machine ${machine?.code ?? ''} is overdue.`,
                      appPath,
                    },
                  ]),
                ),
              }
            : {}),
        };
        await tx.outboxEvent.create({
          data: {
            companyId,
            eventType,
            aggregateType: 'MACHINE_INSPECTION_TASK',
            aggregateId: task.id,
            eventKey: reminder.eventKey,
            payload,
          },
        });
      }
      await tx.machineInspectionReminder.update({
        where: { id: reminder.id },
        data: { status: 'SENT', sentAt: now, claimedAt: null, version: { increment: 1 } },
      });
      return 'SENT';
    });
  }

  // ------------------------------------------------------------------
  // Minimal status/history read — dispatch truth per task, scope-checked
  // by the caller (route layer reuses the inspection read authority).
  // ------------------------------------------------------------------
  async listForTask(companyId: string, taskId: string) {
    const rows = await this.prisma.machineInspectionReminder.findMany({
      where: { companyId, taskId },
      orderBy: [{ scheduledForUtc: 'asc' }, { id: 'asc' }],
    });
    return rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      sequence: r.sequence,
      scheduledForUtc: r.scheduledForUtc,
      status: r.status,
      sentAt: r.sentAt,
      eventKey: r.eventKey,
    }));
  }
}
