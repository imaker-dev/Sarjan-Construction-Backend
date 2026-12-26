/**
 * Machine Booking — shared availability derivation, extracted verbatim from
 * the M1 availability service so the oversight (M7) and schedule-grid (M7)
 * projections derive identical facts from identical inputs. One source of
 * truth: custody is status-only, `returnedAt` is a submission not a release,
 * scheduled end never proves return, and the M6 review-pending fact is
 * time-independent. Do not fork this logic — extend it here.
 */

export type AvailabilityNow =
  | 'AVAILABLE'
  | 'RESERVED_NOW'
  | 'HANDED_OVER'
  | 'IN_USE'
  | 'LATE_RETURN'
  | 'AWAITING_RETURN_CONFIRM'
  | 'IN_GARAGE'
  | 'UNDER_MAINTENANCE'
  | 'SAFETY_HOLD'
  | 'NOT_READY'
  | 'UNKNOWN_CONFIGURATION'
  | 'AWAITING_REQUESTER_REVIEW'
  | 'UNAVAILABLE';

/** Allocation states that occupy the machine (planned or physical). */
export const BUSY_STATUSES = ['RESERVED', 'HANDED_OVER', 'IN_USE'] as const;
/** Open physical custody — independent of planned interval bounds. */
export const CUSTODY_STATUSES = ['HANDED_OVER', 'IN_USE'] as const;

export interface DeriveMachineInput {
  registerState: string | null;
  status: string;
}

export interface DeriveAllocationInput {
  id: string;
  code: string;
  machineId: string;
  status: string;
  reservedStartAt: Date;
  reservedEndAt: Date;
  effectiveStartAt: Date;
  effectiveEndAt: Date;
  bufferBeforeMinutes: number;
  bufferAfterMinutes: number;
  operatorEmployeeId: string | null;
  requestingDepartmentId: string;
  handoverAt: Date | null;
  workStartedAt: Date | null;
  workFinishedAt: Date | null;
  returnedAt: Date | null;
  returnConfirmedAt: Date | null;
  actualReleaseAt: Date | null;
  lateReturnFlaggedAt: Date | null;
  workReportRequired: boolean;
  workAcceptedAt: Date | null;
}

export interface DeriveReadinessInput {
  machineId: string;
  state: 'READY' | 'READY_WITH_ADVISORY' | 'NOT_READY' | 'UNKNOWN_CONFIGURATION_GAP';
  blockers: { code: string; detail: string }[];
  advisories: { code: string; detail: string }[];
  configurationGaps: { code: string; detail: string }[];
  activeHoldCount: number;
  openCriticalDefects: number;
  evaluatedAt: string;
}

export interface SlotConflict {
  code: string;
  from: string;
  to: string;
}

export interface DerivedFacts<TAllocation extends DeriveAllocationInput = DeriveAllocationInput> {
  availabilityNow: AvailabilityNow;
  flags: string[];
  late: boolean;
  custody: TAllocation | null;
  coveringReservation: TAllocation | null;
  futureReservation: TAllocation | null;
  reviewPendingAllocation: TAllocation | null;
  awaitingReturnConfirmation: boolean;
  workFinishedPendingReturn: boolean;
  estimatedNextAvailableAt: string | null;
  requestedSlot: {
    from: string;
    to: string;
    available: boolean;
    conflicts: SlotConflict[];
  } | null;
}

const overlaps = (aStart: Date, aEnd: Date, bStart: Date, bEnd: Date) =>
  aStart < bEnd && bStart < aEnd;

/**
 * Derive the concurrent availability facts of one machine. `allocations`
 * must include every BUSY-state row plus any review-pending (M6) rows;
 * callers batch-load them per page — never per machine.
 */
export function deriveMachineFacts<TAllocation extends DeriveAllocationInput>(
  machine: DeriveMachineInput,
  allocations: TAllocation[],
  placement: { id: string; kind: string; placedAt: Date } | null,
  openEpisodeCount: number,
  readiness: DeriveReadinessInput | null,
  now: Date,
  slot?: { from: Date; to: Date },
): DerivedFacts<TAllocation> {
  const flags: string[] = [];
  // Custody = status only. `returnedAt` records a return SUBMISSION — the
  // machine remains in custody until an authorized confirmation flips the
  // status to COMPLETED (the DB custody indexes agree).
  const inCustody = allocations.find((a) =>
    (CUSTODY_STATUSES as readonly string[]).includes(a.status),
  );
  const awaitingConfirm = inCustody !== undefined && inCustody.returnedAt !== null;
  const late =
    inCustody !== undefined && inCustody.effectiveEndAt < now && !awaitingConfirm;
  const workFinishedPendingReturn =
    inCustody?.status === 'IN_USE' &&
    inCustody.workFinishedAt !== null &&
    inCustody.returnedAt === null;
  // M6 — requester review outstanding after physical return. Custody is
  // truthfully closed; this is NOT operator custody. Rebooking release
  // requires acceptance — enforced at booking acceptance under the
  // machine row lock; the derivation surfaces the same fact read-side.
  const reviewPending = allocations.find(
    (a) =>
      a.workReportRequired &&
      a.returnConfirmedAt !== null &&
      a.workAcceptedAt === null,
  );
  const coveringReservation = allocations.find(
    (a) =>
      a.status === 'RESERVED' &&
      a.handoverAt === null &&
      a.effectiveStartAt <= now &&
      now < a.effectiveEndAt,
  );
  const futureReservations = allocations
    .filter((a) => a.status === 'RESERVED' && a.effectiveStartAt > now)
    .sort((a, b) => a.effectiveStartAt.getTime() - b.effectiveStartAt.getTime());

  if (late) flags.push('LATE_RETURN');
  if (awaitingConfirm) flags.push('AWAITING_RETURN_CONFIRMATION');
  if (workFinishedPendingReturn) flags.push('WORK_FINISHED_PENDING_RETURN');
  if (reviewPending !== undefined) flags.push('AWAITING_REQUESTER_REVIEW');
  if (inCustody !== undefined && !late) {
    flags.push(inCustody.status === 'HANDED_OVER' ? 'HANDED_OVER' : 'IN_USE');
  }
  if (coveringReservation !== undefined) flags.push('RESERVED_NOW');
  if (futureReservations.length > 0) flags.push('RESERVED_FUTURE');
  if (placement !== null) flags.push('IN_GARAGE_OR_WORKSHOP');
  if (openEpisodeCount > 0) flags.push('MAINTENANCE_OPEN');
  if (readiness !== null && readiness.activeHoldCount > 0) flags.push('SAFETY_HOLD');
  if (readiness !== null && readiness.openCriticalDefects > 0) flags.push('CRITICAL_DEFECT');
  if (machine.registerState !== 'ACTIVE_ENTRY') {
    flags.push(`REGISTER_${machine.registerState ?? 'NONE'}`);
  }

  // Primary label — precedence keeps the most actionable state first;
  // the full fact set stays in `flags` so nothing is hidden.
  const availabilityNow: AvailabilityNow =
    machine.registerState !== 'ACTIVE_ENTRY' || machine.status !== 'REGISTERED'
      ? 'UNAVAILABLE'
      : readiness === null
        ? 'UNKNOWN_CONFIGURATION'
        : readiness.state === 'NOT_READY'
          ? readiness.activeHoldCount > 0
            ? 'SAFETY_HOLD'
            : placement !== null
              ? 'IN_GARAGE'
              : 'NOT_READY'
          : readiness.state === 'UNKNOWN_CONFIGURATION_GAP'
            ? 'UNKNOWN_CONFIGURATION'
            : late
              ? 'LATE_RETURN'
              : awaitingConfirm
                ? 'AWAITING_RETURN_CONFIRM'
                : inCustody !== undefined
                  ? inCustody.status === 'HANDED_OVER'
                    ? 'HANDED_OVER'
                    : 'IN_USE'
                : reviewPending !== undefined
                  ? 'AWAITING_REQUESTER_REVIEW'
                  : coveringReservation !== undefined
                    ? 'RESERVED_NOW'
                    : placement !== null
                      ? 'IN_GARAGE'
                      : openEpisodeCount > 0
                        ? 'UNDER_MAINTENANCE'
                        : 'AVAILABLE';

  // Busy interval estimate — effective range only; scheduled end never
  // proves return, and overdue open custody reports `null` (unknown
  // expected release is genuinely unknown — never advertise availability
  // merely because the planned interval ended).
  const busyAllocation = inCustody ?? coveringReservation;
  const estimatedNextAvailableAt =
    availabilityNow === 'UNAVAILABLE'
      ? null
      : busyAllocation === undefined
        ? null
        : inCustody !== undefined && inCustody.effectiveEndAt < now
          ? null
          : busyAllocation.effectiveEndAt.toISOString();

  // Requested-slot evaluation — planned overlaps plus live custody and
  // readiness are independent blockers.
  let requestedSlot: DerivedFacts['requestedSlot'] = null;
  if (slot !== undefined) {
    const conflicts: SlotConflict[] = [];
    for (const a of allocations) {
      // Review-pending rows are custody-closed — they never count as
      // window overlaps; their block is the time-independent
      // REQUESTER_REVIEW_PENDING conflict below.
      if (!(BUSY_STATUSES as readonly string[]).includes(a.status)) continue;
      if (overlaps(a.effectiveStartAt, a.effectiveEndAt, slot.from, slot.to)) {
        conflicts.push({
          code:
            a.status === 'RESERVED'
              ? 'RESERVATION_OVERLAP'
              : 'ALLOCATION_ACTIVE_IN_WINDOW',
          from: a.effectiveStartAt.toISOString(),
          to: a.effectiveEndAt.toISOString(),
        });
      }
    }
    if (reviewPending !== undefined) {
      // Time-independent blocker: requester acceptance is outstanding —
      // no slot can be honoured until the review closes.
      conflicts.push({ code: 'REQUESTER_REVIEW_PENDING', from: '', to: '' });
    }
    if (readiness !== null && readiness.state === 'NOT_READY') {
      conflicts.push({ code: 'READINESS_NOT_READY', from: '', to: '' });
    } else if (readiness !== null && readiness.state === 'UNKNOWN_CONFIGURATION_GAP') {
      conflicts.push({ code: 'READINESS_CONFIGURATION_GAP', from: '', to: '' });
    }
    if (
      machine.registerState !== 'ACTIVE_ENTRY' ||
      machine.status !== 'REGISTERED'
    ) {
      conflicts.push({ code: 'REGISTER_NOT_ACTIVE', from: '', to: '' });
    }
    requestedSlot = {
      from: slot.from.toISOString(),
      to: slot.to.toISOString(),
      available: conflicts.length === 0,
      conflicts,
    };
  }

  return {
    availabilityNow,
    flags,
    late,
    custody: (inCustody ?? null),
    coveringReservation: (coveringReservation ?? null),
    futureReservation: (futureReservations[0] ?? null),
    reviewPendingAllocation: (reviewPending ?? null),
    awaitingReturnConfirmation: awaitingConfirm,
    workFinishedPendingReturn,
    estimatedNextAvailableAt,
    requestedSlot,
  };
}
