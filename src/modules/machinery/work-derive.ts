// Machinery — shared operator-assignment/work derivation helpers.
//
// Generalized, allocation-level variant of the per-employee interval
// reconstruction inside MachineOperatorService (assignmentIntervals /
// workSegmentsForAllocation). The dashboard aggregates recorded work across
// EVERY operator of an allocation in one pass, so the same semantics live
// here once: assignment intervals are reconstructed from the append-only
// allocation event stream, actual recorded work never moves on changeover,
// and rows with missing provenance are flagged evidenceIncomplete instead
// of being silently attributed.

export interface OperatorTimelineEntry {
  employeeId: string;
  start: Date;
  /** null = the assignment is still open-ended. */
  end: Date | null;
  evidenceIncomplete: boolean;
}

export interface OperatorTimelineResult {
  /** Chronological intervals, oldest first. */
  timeline: OperatorTimelineEntry[];
  /** Data-quality anomalies worth surfacing, e.g. DUPLICATE_ASSIGNMENT. */
  conflicts: string[];
}

interface TimelineEvent {
  action: string;
  payloadJson: unknown;
  createdAt: Date;
}

function eventEffectiveAt(ev: TimelineEvent): Date {
  const p = (ev.payloadJson ?? {}) as { effectiveAt?: string | null };
  const parsed =
    p.effectiveAt !== null && p.effectiveAt !== undefined ? new Date(p.effectiveAt) : null;
  return parsed !== null && !Number.isNaN(parsed.getTime()) ? parsed : ev.createdAt;
}

/**
 * Rebuild the full operator-assignment timeline of one allocation.
 * Events must be ordered by createdAt ascending. The reconstruction mirrors
 * MachineOperatorService.assignmentIntervals exactly, generalized from one
 * employee to every employee the events mention.
 */
export function allocationOperatorTimeline(
  allocation: { operatorEmployeeId: string | null; createdAt: Date },
  events: TimelineEvent[],
): OperatorTimelineResult {
  const timeline: OperatorTimelineEntry[] = [];
  const conflicts: string[] = [];
  let open: { employeeId: string; start: Date; evidenceIncomplete: boolean } | null = null;
  const seenEmployees = new Set<string>();

  for (const ev of events) {
    const p = (ev.payloadJson ?? {}) as {
      previousOperatorEmployeeId?: string | null;
      newOperatorEmployeeId?: string | null;
      effectiveAt?: string | null;
    };
    const effectiveAt = eventEffectiveAt(ev);
    const previous = p.previousOperatorEmployeeId ?? null;
    const next = p.newOperatorEmployeeId ?? null;

    if (previous !== null) {
      seenEmployees.add(previous);
      if (open !== null && open.employeeId === previous) {
        timeline.push({
          employeeId: previous,
          start: open.start,
          end: effectiveAt,
          evidenceIncomplete: open.evidenceIncomplete,
        });
        open = null;
      } else {
        // An end with no matching open interval — the assignment predates
        // recorded events. Attributed from allocation creation, flagged.
        timeline.push({
          employeeId: previous,
          start: allocation.createdAt,
          end: effectiveAt,
          evidenceIncomplete: true,
        });
      }
    }
    if (next !== null) {
      seenEmployees.add(next);
      if (open !== null) {
        // Two assigns without an end — close the earlier at the new start.
        conflicts.push('DUPLICATE_ASSIGNMENT');
        timeline.push({
          employeeId: open.employeeId,
          start: open.start,
          end: effectiveAt,
          evidenceIncomplete: true,
        });
      }
      open = { employeeId: next, start: effectiveAt, evidenceIncomplete: false };
    }
  }

  if (open !== null) {
    if (allocation.operatorEmployeeId === open.employeeId) {
      timeline.push({
        employeeId: open.employeeId,
        start: open.start,
        end: null,
        evidenceIncomplete: open.evidenceIncomplete,
      });
    } else {
      conflicts.push('ORPHANED_ASSIGNMENT');
      timeline.push({
        employeeId: open.employeeId,
        start: open.start,
        end: null,
        evidenceIncomplete: true,
      });
    }
  }

  const current = allocation.operatorEmployeeId;
  if (open === null && current !== null && !timeline.some((t) => t.employeeId === current)) {
    // Current operator with no assignment event at all — legacy row created
    // before operator events existed. Attributed from creation, flagged.
    timeline.push({
      employeeId: current,
      start: allocation.createdAt,
      end: null,
      evidenceIncomplete: true,
    });
  }

  timeline.sort((a, b) => a.start.getTime() - b.start.getTime());
  return { timeline, conflicts };
}

export interface OperatorWorkSplit {
  employeeId: string;
  /** Finished recorded work inside the window, in minutes. */
  recordedMinutes: number;
  /** Still-running work inside the window — provisional until the report. */
  provisionalMinutes: number;
  evidenceIncomplete: boolean;
}

/**
 * Actual work ∩ every operator's assignment intervals, bounded to a period.
 * Never fabricates: only minutes inside [workStartedAt, workFinishedAt|now]
 * count. `provisional` marks work that is still running (no finish report)
 * or an assignment that has not closed yet.
 */
export function recordedWorkByOperator(
  allocation: {
    operatorEmployeeId: string | null;
    createdAt: Date;
    workStartedAt: Date | null;
    workFinishedAt: Date | null;
  },
  events: TimelineEvent[],
  period: { from: Date; to: Date },
  now: Date,
): { splits: OperatorWorkSplit[]; conflicts: string[] } {
  const { timeline, conflicts } = allocationOperatorTimeline(allocation, events);
  if (allocation.workStartedAt === null) {
    return {
      splits: timeline.map((t) => ({
        employeeId: t.employeeId,
        recordedMinutes: 0,
        provisionalMinutes: 0,
        evidenceIncomplete: t.evidenceIncomplete,
      })),
      conflicts,
    };
  }
  const workStart = allocation.workStartedAt;
  const workEnd = allocation.workFinishedAt ?? now;
  const byEmployee = new Map<string, OperatorWorkSplit>();
  for (const t of timeline) {
    const start = new Date(Math.max(t.start.getTime(), workStart.getTime(), period.from.getTime()));
    const endBound = Math.min((t.end ?? workEnd).getTime(), workEnd.getTime(), period.to.getTime());
    const minutes = Math.max(0, Math.round((endBound - start.getTime()) / 60000));
    if (minutes === 0 && t.end === null) {
      // Open assignment may produce minutes only when the window reaches it;
      // keep the employee visible even at zero when inside the period.
    }
    const split = byEmployee.get(t.employeeId) ?? {
      employeeId: t.employeeId,
      recordedMinutes: 0,
      provisionalMinutes: 0,
      evidenceIncomplete: false,
    };
    const provisional = allocation.workFinishedAt === null;
    if (provisional) split.provisionalMinutes += minutes;
    else split.recordedMinutes += minutes;
    if (t.evidenceIncomplete) split.evidenceIncomplete = true;
    byEmployee.set(t.employeeId, split);
  }
  return { splits: [...byEmployee.values()], conflicts };
}
