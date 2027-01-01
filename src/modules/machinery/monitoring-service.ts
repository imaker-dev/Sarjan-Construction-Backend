// M5 — Machinery booking monitoring + reminder automation.
//
// A bounded per-company sweep that plans durable reminder rows, dispatches
// due ones through the outbox, flags late returns, and (only when explicitly
// enabled) auto-no-shows lapsed reservations / auto-expires unattended
// requests. It NEVER invents custody transitions: reminders are
// notifications, no-show/expiry reuse the same domain methods as the
// operator paths (systemMarkNoShow / systemExpire), and a reminder can
// never complete or release an allocation.
//
// Dedup identity: every dispatch carries an episode key derived from the
// schedule input that caused it (e.g. the current effectiveEndAt), so a
// reschedule/extension produces a NEW episode while the obsolete QUEUED
// row is suppressed — and retries never duplicate an outbox event.

import { Prisma, type PrismaClient } from '@prisma/client';
import { signalRawWrite } from '../cache/prisma-extension.js';
import type { ActorContext } from '../organization/types.js';
import type { MachineAllocationService } from './allocation-service.js';
import type { MachineRequestService } from './request-service.js';
import type { RequestOperationAccess } from './request-service.js';
import { MachineryTransitionError, MachineryVersionConflictError } from './errors.js';
import { ForbiddenError } from '../../common/errors/app-error.js';
import { auditEntry } from '../organization/service.js';
import { resolveEvidencePolicy } from './evidence-policy.js';

const OP_BOOKING_RULES = 'MACHINERY_BOOKING_RULES_CONFIGURE';
const OP_ALLOCATION_VIEW = 'MACHINERY_ALLOCATION_VIEW';

/** Reminder kinds — stored on MachineAllocationReminder.kind. */
export const REMINDER_KINDS = [
  'HANDOVER_UPCOMING',
  'RETURN_DUE',
  'WORK_FINISHED_PENDING',
  'RETURN_CONFIRM_PENDING',
  'LATE_RETURN',
  'REVIEW_PENDING',
] as const;
export type ReminderKind = (typeof REMINDER_KINDS)[number];

export interface BookingReminderSettings {
  remindersEnabled: boolean;
  handoverReminderOffsets: number[];
  returnReminderOffsets: number[];
  workFinishedReminderMinutes: number;
  returnConfirmReminderMinutes: number;
  lateReturnCadenceMinutes: number;
  lateReturnReminderMaxCount: number;
  lateAffectedLeadHours: number;
  lateEscalateToLeadership: boolean;
  reminderCatchupHours: number;
  safetyDisruptionNotificationsEnabled: boolean;
  autoNoShowEnabled: boolean;
  noShowGraceMinutes: number;
  autoNoShowEnabledAt: Date | null;
  autoExpireEnabled: boolean;
  requestExpireAfterHours: number;
  autoExpireEnabledAt: Date | null;
  reviewOverdueReminderHours: number;
}

const DEFAULT_SETTINGS: BookingReminderSettings = {
  remindersEnabled: true,
  handoverReminderOffsets: [],
  returnReminderOffsets: [],
  workFinishedReminderMinutes: 120,
  returnConfirmReminderMinutes: 60,
  lateReturnCadenceMinutes: 60,
  lateReturnReminderMaxCount: 3,
  lateAffectedLeadHours: 24,
  lateEscalateToLeadership: false,
  reminderCatchupHours: 24,
  safetyDisruptionNotificationsEnabled: true,
  autoNoShowEnabled: false,
  noShowGraceMinutes: 30,
  autoNoShowEnabledAt: null,
  autoExpireEnabled: false,
  requestExpireAfterHours: 48,
  autoExpireEnabledAt: null,
  reviewOverdueReminderHours: 24,
};

const CUSTODY = ['HANDED_OVER', 'IN_USE'] as const;
const EXPIRABLE = ['SUBMITTED', 'UNDER_REVIEW', 'ON_HOLD', 'CLARIFICATION_REQUIRED', 'ALTERNATIVE_PROPOSED'] as const;

const PLAN_ALLOCATION_BATCH = 100;
const DISPATCH_BATCH = 50;
const NOSHOW_BATCH = 25;
const EXPIRE_BATCH = 25;
const DISRUPTION_BATCH = 50;
const MAX_DISPATCH_ATTEMPTS = 3;
const RETRY_BACKOFF_MINUTES = 5;
const MINUTE = 60_000;
const HOUR = 3_600_000;

interface ReminderSpec {
  kind: ReminderKind;
  episodeKey: string;
  scheduledFor: Date;
  sequence: number;
}

export class MachineBookingMonitoringService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly allocationService: MachineAllocationService,
    private readonly requestService: MachineRequestService,
    private readonly ops: RequestOperationAccess,
  ) {}

  // ==================================================================
  // Settings + operational reads (§1, §8) — machinery-owned config,
  // version-guarded, and dispatch history for automation diagnosis.
  // ==================================================================

  /** Assert the actor effectively holds an op at ANY machinery-category
   *  department — booking settings are company-wide and machinery-owned. */
  private async assertMachineryOp(
    actor: ActorContext,
    companyId: string,
    opKey: string,
  ): Promise<void> {
    // Company-wide unrestricted admins / owners (COMPANY scope) always have authority.
    const scopes = await this.ops.resolveReadableScopes(
      actor.actorId,
      'MACHINERY_REQUEST_PORTAL',
      companyId,
    );
    if (scopes?.companyWide) {
      return;
    }
    const machineryDepts = await this.prisma.department.findMany({
      where: { companyId, category: 'MACHINERY' },
      select: { id: true },
    });
    const effective = await this.ops.departmentsWhereOperationEffective(
      actor,
      companyId,
      opKey,
      machineryDepts.map((d) => d.id),
    );
    if (effective.size === 0) {
      throw new ForbiddenError(
        'OPERATION_DENIED',
        `${opKey} is required at a machinery department`,
      );
    }
  }

  /** GET settings — returns the live row or the documented defaults when
   *  the company never saved one (version 0 → first PUT must pass 0). */
  async getBookingSettings(actor: ActorContext, companyId: string) {
    await this.assertMachineryOp(actor, companyId, OP_BOOKING_RULES);
    const row = await this.prisma.machineBookingSettings.findUnique({
      where: { companyId },
    });
    return row ?? { ...DEFAULT_SETTINGS, version: 0 };
  }

  /** PUT settings — full-replacement update guarded by expectedVersion.
   *  Rising edges stamp the enable markers: auto-no-show/auto-expire only
   *  apply to records whose trigger window starts AFTER enablement, so a
   *  flip never silently sweeps the pre-existing backlog. Disabling clears
   *  the marker — a later re-enable restarts the boundary cleanly. */
  async updateBookingSettings(
    actor: ActorContext,
    companyId: string,
    input: Partial<BookingReminderSettings> & {
      expectedVersion: number;
      bufferBeforeMinutes?: number;
      bufferAfterMinutes?: number;
      handoverGraceMinutes?: number;
      requestRoutingDepartmentId?: string | null;
      noShowGraceMinutes?: number;
      requestExpireAfterHours?: number;
      maxRequestHorizonDays?: number;
      workEvidenceRequired?: boolean;
      workEvidencePolicyJson?: unknown;
    },
  ) {
    await this.assertMachineryOp(actor, companyId, OP_BOOKING_RULES);
    const existing = await this.prisma.machineBookingSettings.findUnique({
      where: { companyId },
      select: { version: true, autoNoShowEnabled: true, autoExpireEnabled: true, workEvidenceRequired: true },
    });
    const now = new Date();
    const { expectedVersion, ...fields } = input;
    const data: Record<string, unknown> = { ...fields };
    // M6 — the evidence-policy template is validated at write time so a
    // malformed template is rejected here rather than failing every later
    // acceptance closed. Unknown/missing sections fall back to documented
    // defaults at resolution; malformed shapes never save.
    if (data.workEvidencePolicyJson !== undefined && data.workEvidencePolicyJson !== null) {
      resolveEvidencePolicy(data.workEvidencePolicyJson, { hasHourMeter: true, hasOdometer: true });
    }
    const prevNoShow = existing?.autoNoShowEnabled ?? false;
    const prevExpire = existing?.autoExpireEnabled ?? false;
    const nextNoShow = (data.autoNoShowEnabled as boolean | undefined) ?? prevNoShow;
    const nextExpire = (data.autoExpireEnabled as boolean | undefined) ?? prevExpire;
    // Marker stamps move only on transitions — re-saving identical config
    // never re-baselines the retrospective cutoff.
    if (nextNoShow !== prevNoShow) data.autoNoShowEnabledAt = nextNoShow ? now : null;
    if (nextExpire !== prevExpire) data.autoExpireEnabledAt = nextExpire ? now : null;
    // Same forward-only discipline for work evidence: acceptances after
    // the rising edge pin the policy; pre-existing allocations are never
    // swept into the evidence lifecycle retroactively.
    const prevEvidence = existing?.workEvidenceRequired ?? false;
    const nextEvidence = (data.workEvidenceRequired as boolean | undefined) ?? prevEvidence;
    if (nextEvidence !== prevEvidence) data.workEvidenceEnabledAt = nextEvidence ? now : null;
    if (existing === null) {
      if (expectedVersion !== 0) throw new MachineryVersionConflictError();
      return this.prisma.machineBookingSettings.create({
        data: {
          companyId,
          ...data,
          version: 1,
        },
      });
    }
    const updated = await this.prisma.machineBookingSettings.updateMany({
      where: { companyId, version: expectedVersion },
      data: {
        ...(data as Prisma.MachineBookingSettingsUncheckedUpdateManyInput),
        version: { increment: 1 },
      },
    });
    if (updated.count === 0) throw new MachineryVersionConflictError();
    return this.prisma.machineBookingSettings.findUniqueOrThrow({ where: { companyId } });
  }

  /** Operational read — dispatch ledger for one allocation. Authority =
   *  normal allocation read (requester side sees its own booking's
   *  automation trail; machinery sees all). */
  async allocationReminders(actor: ActorContext, companyId: string, allocationId: string) {
    // Reuses the M4 read authority — 404 hides existence identically.
    await this.allocationService.get(actor, companyId, allocationId);
    return this.prisma.machineAllocationReminder.findMany({
      where: { companyId, allocationId },
      orderBy: [{ scheduledFor: 'asc' }, { createdAt: 'asc' }],
      take: 200,
      select: {
        id: true, kind: true, episodeKey: true, sequence: true,
        scheduledFor: true, status: true, attempts: true, lastError: true,
        recipientPrincipalIds: true, dispatchedAt: true,
        suppressedAt: true, suppressReason: true, createdAt: true,
      },
    });
  }

  /** Operational read — recent dispatches for automation diagnosis.
   *  Machinery-side only (view authority at a machinery dept). */
  async listReminders(
    actor: ActorContext,
    companyId: string,
    q: {
      allocationId?: string | undefined;
      kind?: string | undefined;
      status?: string | undefined;
      cursor?: string | undefined;
      limit: number;
    },
  ) {
    await this.assertMachineryOp(actor, companyId, OP_ALLOCATION_VIEW);
    const rows = await this.prisma.machineAllocationReminder.findMany({
      where: {
        companyId,
        ...(q.allocationId !== undefined ? { allocationId: q.allocationId } : {}),
        ...(q.kind !== undefined ? { kind: q.kind } : {}),
        ...(q.status !== undefined ? { status: q.status } : {}),
      },
      orderBy: { id: 'desc' },
      ...(q.cursor !== undefined ? { cursor: { id: q.cursor }, skip: 1 } : {}),
      take: q.limit + 1,
      select: {
        id: true, allocationId: true, kind: true, episodeKey: true,
        sequence: true, scheduledFor: true, status: true, attempts: true,
        dispatchedAt: true, suppressedAt: true, suppressReason: true,
      },
    });
    const page = rows.slice(0, q.limit);
    return {
      items: page,
      nextCursor: rows.length > q.limit ? page.at(-1)?.id ?? null : null,
    };
  }

  /** Authorized manual retry — FAILED/NO_RECIPIENTS rows only. The row
   *  goes back to QUEUED; the next sweep re-evaluates current state,
   *  schedule anchor, settings, and audience inside the protected
   *  dispatch decision. An already-committed outbox event is never
   *  resent (P2002 → DISPATCHED without a second create). Audited. */
  async retryReminder(actor: ActorContext, companyId: string, reminderId: string) {
    await this.assertMachineryOp(actor, companyId, OP_BOOKING_RULES);
    return this.prisma.$transaction(async (tx) => {
      const claimed = await tx.machineAllocationReminder.updateMany({
        where: { id: reminderId, companyId, status: { in: ['FAILED', 'NO_RECIPIENTS'] } },
        data: {
          status: 'QUEUED',
          nextAttemptAt: null,
          lastError: null,
          suppressReason: null,
          suppressedAt: null,
          retriedByPrincipalId: actor.actorId,
          retriedAt: new Date(),
        },
      });
      if (claimed.count === 0) {
        throw new MachineryTransitionError(
          'only FAILED or NO_RECIPIENTS reminders can be retried',
        );
      }
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_ALLOCATION_REMINDER_RETRIED',
          entityType: 'MACHINE_ALLOCATION_REMINDER',
          entityId: reminderId,
          statusBefore: 'FAILED_OR_NO_RECIPIENTS',
          statusAfter: 'QUEUED',
          metadata: {},
        }) as never,
      });
      return tx.machineAllocationReminder.findUniqueOrThrow({
        where: { id: reminderId },
        select: { id: true, status: true, attempts: true, retriedAt: true },
      });
    });
  }

  private async settings(companyId: string): Promise<BookingReminderSettings> {
    const row = await this.prisma.machineBookingSettings.findUnique({
      where: { companyId },
      select: {
        remindersEnabled: true,
        handoverReminderOffsets: true,
        returnReminderOffsets: true,
        workFinishedReminderMinutes: true,
        returnConfirmReminderMinutes: true,
        lateReturnCadenceMinutes: true,
        lateReturnReminderMaxCount: true,
        lateAffectedLeadHours: true,
        lateEscalateToLeadership: true,
        reminderCatchupHours: true,
        safetyDisruptionNotificationsEnabled: true,
        autoNoShowEnabled: true,
        noShowGraceMinutes: true,
        autoNoShowEnabledAt: true,
        autoExpireEnabled: true,
        requestExpireAfterHours: true,
        autoExpireEnabledAt: true,
        reviewOverdueReminderHours: true,
      },
    });
    if (row === null) return DEFAULT_SETTINGS;
    return {
      ...row,
      noShowGraceMinutes: row.noShowGraceMinutes ?? DEFAULT_SETTINGS.noShowGraceMinutes,
      requestExpireAfterHours: row.requestExpireAfterHours ?? DEFAULT_SETTINGS.requestExpireAfterHours,
    };
  }

  /** One bounded sweep for a single company. Every phase is independently
   *  fail-safe — a phase failure is surfaced to the worker for logging but
   *  never poisons the others.
   *
   *  Late detection + flag reconciliation ALWAYS run — they are
   *  operational truth, not notification preference. remindersEnabled
   *  gates only the five reminder kinds; safety-disruption notification
   *  has its own switch. */
  async sweepCompany(companyId: string, now: Date = new Date()) {
    const s = await this.settings(companyId);
    const result = {
      remindersPlanned: 0,
      remindersDispatched: 0,
      remindersSuppressed: 0,
      remindersNoRecipients: 0,
      lateFlagged: 0,
      autoNoShows: 0,
      autoExpired: 0,
      disruptionsNotified: 0,
    };
    // Reconcile the late flag: a flag means "currently late" — past the
    // APPROVED end (reservedEndAt, buffers excluded). An approved
    // extension pushing the end back into the future, or custody closing,
    // clears it — history stays on the allocation events.
    await this.prisma.machineAllocation.updateMany({
      where: {
        companyId,
        lateReturnFlaggedAt: { not: null },
        OR: [{ status: { notIn: [...CUSTODY] } }, { reservedEndAt: { gt: now } }],
      },
      data: { lateReturnFlaggedAt: null },
    });
    // Late flagging is independent of remindersEnabled — the flag is
    // operational truth even when notification delivery is off.
    result.lateFlagged = await this.flagLateAllocations(companyId, now);
    if (s.remindersEnabled) {
      const p = await this.planReminders(companyId, s, now);
      result.remindersPlanned = p;
      const d = await this.dispatchDue(companyId, s, now);
      result.remindersDispatched = d.dispatched;
      result.remindersSuppressed = d.suppressed;
      result.remindersNoRecipients = d.noRecipients;
    } else {
      // Queued ordinary reminders respect the committed config change —
      // they are suppressed, never silently held or delivered muted.
      result.remindersSuppressed = await this.prisma.machineAllocationReminder
        .updateMany({
          where: { companyId, status: 'QUEUED' },
          data: { status: 'SUPPRESSED', suppressedAt: now, suppressReason: 'REMINDERS_DISABLED' },
        })
        .then((r) => r.count);
    }
    if (s.autoNoShowEnabled && s.autoNoShowEnabledAt !== null) {
      result.autoNoShows = await this.autoNoShow(companyId, s, now);
    }
    if (s.autoExpireEnabled && s.autoExpireEnabledAt !== null) {
      result.autoExpired = await this.autoExpireRequests(companyId, s, now);
    }
    if (s.safetyDisruptionNotificationsEnabled) {
      result.disruptionsNotified = await this.reconcileSafetyDisruptions(companyId, now);
    }
    return result;
  }

  /** Flag every allocation whose APPROVED end passed while custody is
   *  still open — reservedEndAt is the business deadline; the turnaround
   *  buffer (effectiveEndAt) never extends approved use. */
  private async flagLateAllocations(companyId: string, now: Date): Promise<number> {
    const candidates = await this.nextBatch<{ id: string }>(
      companyId,
      'PLAN_CUSTODY',
      (cursor) =>
        this.prisma.machineAllocation.findMany({
          where: {
            companyId,
            status: { in: [...CUSTODY] },
            reservedEndAt: { lte: now },
            ...(cursor !== null ? { id: { gt: cursor } } : {}),
          },
          orderBy: { id: 'asc' },
          take: PLAN_ALLOCATION_BATCH,
          select: { id: true },
        }),
    );
    let flagged = 0;
    for (const c of candidates) {
      const r = await this.allocationService.flagLateReturn(companyId, c.id, now);
      if (r.flagged) flagged++;
    }
    return flagged;
  }

  /** Durable fair-progress keyset: a per-(company, phase) cursor row is
   *  locked FOR UPDATE, candidates after the cursor are taken in id order,
   *  and the cursor advances to the last id seen — wrapping to the start
   *  once the tail is exhausted. Every eligible record is examined within
   *  ceil(count/batch) ticks; the row lock serializes duplicate workers;
   *  and the cursor survives restarts because it lives in the DB. */
  private async nextBatch<T extends { id: string }>(
    companyId: string,
    phase: string,
    fetch: (cursor: string | null) => Promise<T[]>,
  ): Promise<T[]> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`INSERT INTO "MachineBookingMonitorCursor" ("companyId","phase") VALUES (${companyId}::uuid, ${phase}) ON CONFLICT ("companyId","phase") DO NOTHING`;
      await signalRawWrite(tx, companyId, ['dom:machinery']);
      const cur = await tx.$queryRaw<{ cursor: string | null }[]>`
        SELECT "cursor" FROM "MachineBookingMonitorCursor"
        WHERE "companyId" = ${companyId}::uuid AND "phase" = ${phase}
        FOR UPDATE`;
      let cursor = cur[0]?.cursor ?? null;
      let rows = await fetch(cursor);
      if (rows.length === 0 && cursor !== null) {
        // Wrap-around: tail exhausted — restart the keyset from the
        // beginning so records left behind by earlier wraps are revisited.
        cursor = null;
        rows = await fetch(null);
      }
      const next = rows.length === 0 ? null : rows.at(-1)?.id ?? null;
      await tx.machineBookingMonitorCursor.update({
        where: { companyId_phase: { companyId, phase } },
        data: { cursor: next },
      });
      return rows;
    });
  }

  // ==================================================================
  // Planning — compute which reminder instances should exist by now and
  // create the missing QUEUED rows. Episode keys encode the schedule
  // anchor so a reschedule/extension produces a fresh episode while the
  // unique key dedupes re-planning of the current one.
  // ==================================================================

  private async planReminders(
    companyId: string,
    s: BookingReminderSettings,
    now: Date,
  ): Promise<number> {
    let planned = 0;
    // Upcoming-handover: RESERVED allocations whose first reminder window
    // already opened (largest offset) — bounded AND fair (keyset cursor).
    // The appointment anchor is the APPROVED start (reservedStartAt), not
    // the buffer-padded effectiveStartAt.
    const maxHandoverOffset = Math.max(0, ...s.handoverReminderOffsets);
    if (s.handoverReminderOffsets.length > 0) {
      const reservations = await this.nextBatch(
        companyId,
        'PLAN_RESERVATION',
        (cursor) =>
          this.prisma.machineAllocation.findMany({
            where: {
              companyId,
              status: 'RESERVED',
              reservedStartAt: { lte: new Date(now.getTime() + maxHandoverOffset * MINUTE) },
              ...(cursor !== null ? { id: { gt: cursor } } : {}),
            },
            orderBy: { id: 'asc' },
            take: PLAN_ALLOCATION_BATCH,
            select: { id: true, reservedStartAt: true },
          }),
      );
      for (const a of reservations) {
        for (const offset of s.handoverReminderOffsets) {
          const scheduledFor = new Date(a.reservedStartAt.getTime() - offset * MINUTE);
          if (scheduledFor > now) continue;
          planned += await this.ensureReminder(companyId, a.id, {
            kind: 'HANDOVER_UPCOMING',
            episodeKey: `hu:${a.reservedStartAt.toISOString()}:${offset}`,
            scheduledFor,
            sequence: 0,
          });
        }
      }
    }
    // Custody-side reminders — one bounded+fair scan covers return-due,
    // work-finished-pending, return-confirm-pending, and late episodes.
    const custody = await this.nextBatch(
      companyId,
      'PLAN_CUSTODY_REMINDER',
      (cursor) =>
        this.prisma.machineAllocation.findMany({
          where: {
            companyId,
            status: { in: [...CUSTODY] },
            ...(cursor !== null ? { id: { gt: cursor } } : {}),
          },
          orderBy: { id: 'asc' },
          take: PLAN_ALLOCATION_BATCH,
          select: {
            id: true, reservedEndAt: true, workFinishedAt: true,
            returnedAt: true, lateReturnFlaggedAt: true,
          },
        }),
    );
    for (const a of custody) {
      // Approaching the APPROVED return deadline — only before the
      // boundary and only while no return submission is outstanding.
      if (a.returnedAt === null && a.reservedEndAt > now) {
        for (const offset of s.returnReminderOffsets) {
          const scheduledFor = new Date(a.reservedEndAt.getTime() - offset * MINUTE);
          if (scheduledFor > now) continue;
          planned += await this.ensureReminder(companyId, a.id, {
            kind: 'RETURN_DUE',
            episodeKey: `rd:${a.reservedEndAt.toISOString()}:${offset}`,
            scheduledFor,
            sequence: 0,
          });
        }
      }
      // Work finished, return not submitted — recurring until capped.
      if (a.workFinishedAt !== null && a.returnedAt === null) {
        const cadenceMs = s.workFinishedReminderMinutes * MINUTE;
        const elapsed = now.getTime() - a.workFinishedAt.getTime();
        const expected = Math.min(
          Math.floor(elapsed / cadenceMs),
          s.lateReturnReminderMaxCount,
        );
        for (let seq = 1; seq <= expected; seq++) {
          planned += await this.ensureReminder(companyId, a.id, {
            kind: 'WORK_FINISHED_PENDING',
            episodeKey: `wf:${a.workFinishedAt.toISOString()}:${seq}`,
            scheduledFor: new Date(a.workFinishedAt.getTime() + seq * cadenceMs),
            sequence: seq,
          });
        }
      }
      // Return submitted, confirmation outstanding — Machinery's action.
      if (a.returnedAt !== null) {
        const cadenceMs = s.returnConfirmReminderMinutes * MINUTE;
        const elapsed = now.getTime() - a.returnedAt.getTime();
        const expected = Math.min(
          Math.floor(elapsed / cadenceMs),
          s.lateReturnReminderMaxCount,
        );
        for (let seq = 1; seq <= expected; seq++) {
          planned += await this.ensureReminder(companyId, a.id, {
            kind: 'RETURN_CONFIRM_PENDING',
            episodeKey: `rc:${a.returnedAt.toISOString()}:${seq}`,
            scheduledFor: new Date(a.returnedAt.getTime() + seq * cadenceMs),
            sequence: seq,
          });
        }
      }
      // Late — the flag is written by the unconditional phase; here only
      // the cadence reminders (anchored to the APPROVED end).
      if (a.reservedEndAt <= now) {
        const cadenceMs = s.lateReturnCadenceMinutes * MINUTE;
        const elapsed = now.getTime() - a.reservedEndAt.getTime();
        const expected = Math.min(
          Math.floor(elapsed / cadenceMs),
          s.lateReturnReminderMaxCount,
        );
        for (let seq = 0; seq < expected; seq++) {
          planned += await this.ensureReminder(companyId, a.id, {
            kind: 'LATE_RETURN',
            // The episode is the CURRENT approved end — an approved
            // extension moves reservedEndAt, so a re-late allocation is a
            // fresh episode and never replays old episode notifications.
            episodeKey: `lr:${a.reservedEndAt.toISOString()}:${seq}`,
            scheduledFor: new Date(a.reservedEndAt.getTime() + seq * cadenceMs),
            sequence: seq,
          });
        }
      }
    }
    // M6 — review-pending: completion evidence awaits the requester-side
    // decision. Custody scans never see these rows (custody may already
    // be closed — physical return is an independent truth). The episode
    // anchors to the CURRENT report revision: a resubmission is a fresh
    // episode, and obsolete queued reminders are suppressed at dispatch
    // revalidation rather than replayed. The audience resolves to the
    // current authorized reviewer at dispatch time.
    const reviewPending = await this.nextBatch(
      companyId,
      'PLAN_REVIEW_PENDING',
      (cursor) =>
        this.prisma.machineAllocation.findMany({
          where: {
            companyId,
            workReportRequired: true,
            completionReviewStatus: 'PENDING_REVIEW',
            ...(cursor !== null ? { id: { gt: cursor } } : {}),
          },
          orderBy: { id: 'asc' },
          take: PLAN_ALLOCATION_BATCH,
          select: { id: true },
        }),
    );
    if (reviewPending.length > 0) {
      const reports = await this.prisma.machineAllocationWorkReport.findMany({
        where: {
          companyId,
          allocationId: { in: reviewPending.map((r) => r.id) },
          kind: 'COMPLETION',
        },
        select: { id: true, allocationId: true, currentRevision: true },
      });
      const revisions = await this.prisma.machineAllocationWorkReportRevision.findMany({
        where: {
          companyId,
          reportId: { in: reports.map((r) => r.id) },
        },
        select: { reportId: true, revision: true, serverRecordedAt: true },
      });
      const revKey = new Map(revisions.map((r) => [`${r.reportId}:${r.revision}`, r.serverRecordedAt]));
      const reportByAllocation = new Map(reports.map((r) => [r.allocationId, r]));
      const cadenceMs = s.reviewOverdueReminderHours * HOUR;
      for (const a of reviewPending) {
        const report = reportByAllocation.get(a.id);
        if (report === undefined) continue;
        const anchor = revKey.get(`${report.id}:${report.currentRevision}`);
        if (anchor === undefined) continue;
        const elapsed = now.getTime() - anchor.getTime();
        const expected = Math.min(
          Math.floor(elapsed / cadenceMs),
          s.lateReturnReminderMaxCount,
        );
        for (let seq = 1; seq <= expected; seq++) {
          planned += await this.ensureReminder(companyId, a.id, {
            kind: 'REVIEW_PENDING',
            episodeKey: `rp:${report.id}:${report.currentRevision}:${seq}`,
            scheduledFor: new Date(anchor.getTime() + seq * cadenceMs),
            sequence: seq,
          });
        }
      }
    }
    return planned;
  }

  /** Create the QUEUED row if absent. Returns 1 when created. */
  private async ensureReminder(
    companyId: string,
    allocationId: string,
    spec: ReminderSpec,
  ): Promise<number> {
    try {
      await this.prisma.machineAllocationReminder.create({
        data: {
          companyId,
          allocationId,
          kind: spec.kind,
          episodeKey: spec.episodeKey,
          sequence: spec.sequence,
          scheduledFor: spec.scheduledFor,
        },
      });
      return 1;
    } catch (e) {
      // Unique (companyId, allocationId, kind, episodeKey) — already planned.
      if ((e as { code?: string }).code === 'P2002') return 0;
      throw e;
    }
  }

  // ==================================================================
  // Dispatch — claim due rows, revalidate live state inside the machine
  // lock (same lock the lifecycle mutations hold), resolve the audience
  // fresh, and commit row outcome + outbox event atomically.
  // ==================================================================

  private async dispatchDue(
    companyId: string,
    s: BookingReminderSettings,
    now: Date,
  ): Promise<{ dispatched: number; suppressed: number; noRecipients: number }> {
    const due = await this.prisma.machineAllocationReminder.findMany({
      where: {
        companyId,
        status: 'QUEUED',
        scheduledFor: { lte: now },
        OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }],
      },
      orderBy: { scheduledFor: 'asc' },
      take: DISPATCH_BATCH,
      select: { id: true, allocationId: true, kind: true, episodeKey: true, scheduledFor: true },
    });
    let dispatched = 0;
    let suppressed = 0;
    let noRecipients = 0;
    for (const row of due) {
      const outcome = await this.dispatchOne(companyId, row, s, now);
      if (outcome === 'DISPATCHED') dispatched++;
      else if (outcome === 'NO_RECIPIENTS') noRecipients++;
      else if (outcome === 'SUPPRESSED') suppressed++;
    }
    return { dispatched, suppressed, noRecipients };
  }

  private async dispatchOne(
    companyId: string,
    row: { id: string; allocationId: string; kind: string; episodeKey: string; scheduledFor: Date },
    s: BookingReminderSettings,
    now: Date,
  ): Promise<'DISPATCHED' | 'SUPPRESSED' | 'NO_RECIPIENTS' | 'SKIPPED'> {
    const kind = row.kind as ReminderKind;
    try {
      return await this.dispatchTx(companyId, row, kind, s, now);
    } catch (e) {
      // Observable failure — the row lands FAILED with the error; retries
      // happen through the next sweep only when the row is still QUEUED
      // (DISPATCHING is never left behind — claim+outcome commit in one tx).
      const message = e instanceof Error ? e.message.slice(0, 500) : String(e).slice(0, 500);
      // Bounded retry with linear backoff: the row stays QUEUED (retried
      // by later sweeps once nextAttemptAt passes) until three recorded
      // failures, then lands FAILED for operator diagnosis + manual retry.
      const claimed = await this.prisma.machineAllocationReminder.updateMany({
        where: { id: row.id, companyId, status: 'QUEUED' },
        data: { lastError: message, attempts: { increment: 1 } },
      });
      if (claimed.count > 0) {
        const cur = await this.prisma.machineAllocationReminder.findUnique({
          where: { id: row.id },
          select: { attempts: true },
        });
        const attempts = cur?.attempts ?? 0;
        if (attempts >= MAX_DISPATCH_ATTEMPTS) {
          await this.prisma.machineAllocationReminder.updateMany({
            where: { id: row.id, companyId, status: 'QUEUED' },
            data: { status: 'FAILED', nextAttemptAt: null },
          });
        } else {
          await this.prisma.machineAllocationReminder.updateMany({
            where: { id: row.id, companyId, status: 'QUEUED' },
            data: {
              nextAttemptAt: new Date(now.getTime() + attempts * RETRY_BACKOFF_MINUTES * MINUTE),
            },
          });
        }
      }
      return 'SKIPPED';
    }
  }

  private async dispatchTx(
    companyId: string,
    row: { id: string; allocationId: string; kind: string; episodeKey: string; scheduledFor: Date },
    kind: ReminderKind,
    s: BookingReminderSettings,
    now: Date,
  ): Promise<'DISPATCHED' | 'SUPPRESSED' | 'NO_RECIPIENTS' | 'SKIPPED'> {
    return this.prisma.$transaction(async (tx) => {
      // Atomic claim — exactly one concurrent worker wins.
      const claimed = await tx.machineAllocationReminder.updateMany({
        where: { id: row.id, companyId, status: 'QUEUED' },
        data: { status: 'DISPATCHING', attempts: { increment: 1 } },
      });
      if (claimed.count === 0) return 'SKIPPED';
      const a = await tx.machineAllocation.findFirst({
        where: { id: row.allocationId, companyId },
        select: {
          id: true, code: true, machineId: true, siteId: true, status: true,
          reservedStartAt: true, reservedEndAt: true, workFinishedAt: true,
          returnedAt: true, returnConfirmedAt: true, lateReturnFlaggedAt: true,
          request: { select: { id: true, code: true } },
        },
      });
      const suppress = async (reason: string) => {
        await tx.machineAllocationReminder.update({
          where: { id: row.id },
          data: { status: 'SUPPRESSED', suppressedAt: now, suppressReason: reason },
        });
        return 'SUPPRESSED' as const;
      };
      if (a === null) return suppress('ALLOCATION_GONE');
      // Serialize against the lifecycle writers — they lock the Machine
      // row for every custody mutation, so everything below (state
      // re-check AND audience resolution) sees the committed truth at the
      // protected decision point — not a pre-transition read.
      await tx.$executeRaw`SELECT "id" FROM "Machine" WHERE "id" = ${a.machineId}::uuid AND "companyId" = ${companyId}::uuid FOR UPDATE`;
      // Settings re-read INSIDE the protected tx — a committed config
      // change between sweep start and this decision is respected
      // (queued work never outlives a committed remindersEnabled=false).
      const live = await tx.machineBookingSettings.findUnique({
        where: { companyId },
        select: {
          remindersEnabled: true,
          reminderCatchupHours: true,
          lateEscalateToLeadership: true,
          lateAffectedLeadHours: true,
        },
      });
      if (live !== null && !live.remindersEnabled) return suppress('REMINDERS_DISABLED');
      const fresh = await tx.machineAllocation.findFirstOrThrow({
        where: { id: row.allocationId, companyId },
        select: {
          status: true, reservedStartAt: true, reservedEndAt: true,
          workFinishedAt: true, returnedAt: true, returnConfirmedAt: true,
          completionReviewStatus: true,
        },
      });
      // Per-kind live-state revalidation — the episode's anchor must still
      // be the current APPROVED schedule, and the triggering condition
      // must persist.
      const stillApplies = (() => {
        switch (kind) {
          case 'HANDOVER_UPCOMING':
            return fresh.status === 'RESERVED'
              && row.episodeKey.startsWith(`hu:${fresh.reservedStartAt.toISOString()}:`);
          case 'RETURN_DUE':
            return CUSTODY.includes(fresh.status as never)
              && fresh.returnedAt === null
              && row.episodeKey.startsWith(`rd:${fresh.reservedEndAt.toISOString()}:`);
          case 'WORK_FINISHED_PENDING':
            return CUSTODY.includes(fresh.status as never)
              && fresh.workFinishedAt !== null
              && fresh.returnedAt === null
              && row.episodeKey.startsWith(`wf:${fresh.workFinishedAt.toISOString()}:`);
          case 'RETURN_CONFIRM_PENDING':
            return CUSTODY.includes(fresh.status as never)
              && fresh.returnedAt !== null
              && fresh.returnConfirmedAt === null
              && row.episodeKey.startsWith(`rc:${fresh.returnedAt.toISOString()}:`);
          case 'LATE_RETURN':
            return CUSTODY.includes(fresh.status as never)
              && fresh.reservedEndAt <= now
              && row.episodeKey.startsWith(`lr:${fresh.reservedEndAt.toISOString()}:`);
          case 'REVIEW_PENDING':
            // The episode must still be the CURRENT revision — a corrected
            // resubmission voids reminders queued against the superseded
            // one — and the review must still be awaiting decision.
            if (fresh.completionReviewStatus !== 'PENDING_REVIEW') return false;
            return true;
          default:
            return false;
        }
      })();
      if (kind === 'REVIEW_PENDING') {
        // Revision-specific check needs the report row — the cheap status
        // gate above already dropped closed reviews.
        const report = await tx.machineAllocationWorkReport.findFirst({
          where: { companyId, allocationId: row.allocationId, kind: 'COMPLETION' },
          select: { id: true, currentRevision: true },
        });
        if (report === null || !row.episodeKey.startsWith(`rp:${report.id}:${report.currentRevision}:`)) {
          return suppress('STATE_CHANGED');
        }
      }
      if (!stillApplies) return suppress('STATE_CHANGED');
      // Bounded catch-up: a reminder missed beyond the configured window
      // is suppressed, never burst-sent after downtime.
      const catchupHours = live?.reminderCatchupHours ?? s.reminderCatchupHours;
      if (row.scheduledFor.getTime() < now.getTime() - catchupHours * HOUR) {
        return suppress('MISSED_WINDOW');
      }
      // Audience resolved INSIDE the protected region — recipients reflect
      // responsibility committed before this dispatch decision (operator
      // reassignment, responsible-employee change, return submission,
      // membership/op revocation, changed next bookings). Delivery-time
      // access revalidation remains the second safeguard downstream.
      const audience = await this.allocationService.reminderAudience(
        companyId,
        row.allocationId,
        kind,
        {
          escalateToLeadership: live?.lateEscalateToLeadership ?? s.lateEscalateToLeadership,
          lateAffectedLeadHours: live?.lateAffectedLeadHours ?? s.lateAffectedLeadHours,
          now,
        },
        tx,
      );
      if (audience.length === 0) {
        await tx.machineAllocationReminder.update({
          where: { id: row.id },
          data: { status: 'NO_RECIPIENTS', suppressedAt: now, suppressReason: 'NO_ELIGIBLE_RECIPIENTS' },
        });
        return 'NO_RECIPIENTS';
      }
      const eventKey = `mrem:${row.id}`;
      // Idempotent retry: if the outbox event already committed (a previous
      // attempt crashed after the event write but before the outcome
      // update), the row still lands DISPATCHED and the event is never
      // re-created. This is an existence pre-check, NOT a caught P2002 —
      // a failed INSERT would abort the whole Postgres transaction. The
      // check is race-safe because the QUEUED→DISPATCHING claim above
      // serializes dispatch of this row to exactly one worker.
      const alreadySent = await tx.outboxEvent.findFirst({
        where: { companyId, eventKey },
        select: { id: true },
      });
      if (alreadySent === null) {
        await tx.outboxEvent.create({
          data: {
            companyId,
            eventType: `MACHINE_ALLOCATION_REMINDER_${kind}`,
            aggregateType: 'MACHINE_ALLOCATION',
            aggregateId: row.allocationId,
            eventKey,
            payload: {
              recipientPrincipalIds: audience,
              summary: {
                allocationId: row.allocationId,
                allocationCode: a.code,
                machineId: a.machineId,
                siteId: a.siteId,
                reminderKind: kind,
                ...(a.request !== null ? { requestId: a.request.id, requestCode: a.request.code } : {}),
                appPath: `/machinery-allocations/${row.allocationId}`,
              },
            },
          },
        });
      }
      await tx.machineAllocationReminder.update({
        where: { id: row.id },
        data: {
          status: 'DISPATCHED',
          dispatchedAt: now,
          recipientPrincipalIds: audience,
          outboxEventKey: eventKey,
          nextAttemptAt: null,
        },
      });
      return 'DISPATCHED';
    });
  }

  // ==================================================================
  // Auto no-show — OFF unless enabled; enabling only applies going
  // forward (reservedStartAt >= enabledAt) so a flip never sweeps the
  // existing backlog. Reuses the exact M4 no-show domain transition.
  // ==================================================================

  private async autoNoShow(
    companyId: string,
    s: BookingReminderSettings,
    now: Date,
  ): Promise<number> {
    const enabledAt = s.autoNoShowEnabledAt;
    if (!s.autoNoShowEnabled || enabledAt === null) return 0;
    const deadline = new Date(now.getTime() - s.noShowGraceMinutes * MINUTE);
    const candidates = await this.nextBatch(companyId, 'AUTO_NOSHOW', (cursor) =>
      this.prisma.machineAllocation.findMany({
        where: {
          companyId,
          status: 'RESERVED',
          reservedStartAt: { lte: deadline, gte: enabledAt },
          ...(cursor !== null ? { id: { gt: cursor } } : {}),
        },
        orderBy: { id: 'asc' },
        take: NOSHOW_BATCH,
        select: { id: true },
      }),
    );
    let count = 0;
    for (const c of candidates) {
      try {
        const r = await this.allocationService.systemMarkNoShow(companyId, c.id, {
          reason: `Automatic no-show: reserved start passed the ${s.noShowGraceMinutes}-minute grace without handover`,
          idempotencyKey: `auto-noshow:${c.id}`,
        });
        if (r.allocation !== null && !r.skipped && r.allocation.status === 'NO_SHOW') count++;
      } catch {
        // A racing handover/cancel wins — the guarded transition throws and
        // the next sweep no longer sees the row. Observable, never fatal.
        continue;
      }
    }
    return count;
  }

  // ==================================================================
  // Auto request expiry — OFF unless enabled; only requests whose last
  // activity post-dates enablement are eligible (no retrospective sweep).
  // ==================================================================

  private async autoExpireRequests(
    companyId: string,
    s: BookingReminderSettings,
    now: Date,
  ): Promise<number> {
    const enabledAt = s.autoExpireEnabledAt;
    if (!s.autoExpireEnabled || enabledAt === null) return 0;
    const deadline = new Date(now.getTime() - s.requestExpireAfterHours * HOUR);
    const candidates = await this.nextBatch(companyId, 'AUTO_EXPIRE', (cursor) =>
      this.prisma.machineRequest.findMany({
        where: {
          companyId,
          status: { in: [...EXPIRABLE] },
          updatedAt: { lte: deadline, gte: enabledAt },
          ...(cursor !== null ? { id: { gt: cursor } } : {}),
        },
        orderBy: { id: 'asc' },
        take: EXPIRE_BATCH,
        select: { id: true },
      }),
    );
    let count = 0;
    for (const c of candidates) {
      const r = await this.requestService.systemExpire(companyId, c.id);
      if (r.expired) count++;
    }
    return count;
  }

  // ==================================================================
  // Safety-disruption reconciliation — when a machine carries an ACTIVE
  // safety hold, its upcoming/live bookings get one dedup'd notification
  // per hold per allocation. No state changes; live handover/start
  // validation remains authoritative even if this worker is late.
  // ==================================================================

  private async reconcileSafetyDisruptions(companyId: string, now: Date): Promise<number> {
    const holds = await this.nextBatch(companyId, 'DISRUPTION_HOLD', (cursor) =>
      this.prisma.machineSafetyHold.findMany({
        where: {
          companyId,
          status: 'ACTIVE',
          ...(cursor !== null ? { id: { gt: cursor } } : {}),
        },
        orderBy: { id: 'asc' },
        take: DISRUPTION_BATCH,
        select: { id: true, machineId: true },
      }),
    );
    if (holds.length === 0) return 0;
    let emitted = 0;
    for (const hold of holds) {
      // Nested fairness: the per-machine affected scan also keysets, so a
      // machine with > DISRUPTION_BATCH live bookings rotates through
      // them across ticks instead of re-reading the same head page.
      const affected = await this.nextBatch(
        companyId,
        `DISRUPTION_MACHINE:${hold.machineId}`,
        (cursor) =>
          this.prisma.machineAllocation.findMany({
            where: {
              companyId,
              machineId: hold.machineId,
              status: { in: ['RESERVED', 'HANDED_OVER', 'IN_USE'] },
              ...(cursor !== null ? { id: { gt: cursor } } : {}),
            },
            orderBy: { id: 'asc' },
            take: DISRUPTION_BATCH,
            select: { id: true, code: true, siteId: true },
          }),
      );
      for (const a of affected) {
        const audience = await this.allocationService.reminderAudience(
          companyId, a.id, 'SAFETY_DISRUPTION', { now },
        );
        if (audience.length === 0) continue;
        try {
          await this.prisma.outboxEvent.create({
            data: {
              companyId,
              eventType: 'MACHINE_ALLOCATION_SAFETY_DISRUPTION',
              aggregateType: 'MACHINE_ALLOCATION',
              aggregateId: a.id,
              // Dedup identity = the hold itself — replays reconcile, never
              // duplicate; hold release + re-apply is a new hold row.
              eventKey: `malloc:${a.id}:safety:${hold.id}`,
              payload: {
                recipientPrincipalIds: audience,
                summary: {
                  allocationId: a.id,
                  allocationCode: a.code,
                  machineId: hold.machineId,
                  siteId: a.siteId,
                  safetyHoldId: hold.id,
                  // No finding text / health detail — ids only.
                  appPath: `/machinery-allocations/${a.id}`,
                },
              },
            },
          });
          emitted++;
        } catch (e) {
          if ((e as { code?: string }).code !== 'P2002') throw e;
        }
      }
    }
    return emitted;
  }
}
