// Pure validation + calendar computation for inspection plans. No I/O —
// every function here is unit-testable in isolation.

import {
  addLocalDays,
  diffLocalDays,
  nextLocalDate,
  parseLocalDate,
  resolveLocalRecurring,
  weekdayOfLocalDate,
  type WeekdayKey,
} from '../../../common/zoned-time.js';
import type { ScheduleInput } from './plan-types.js';

const WEEKDAY_SET = new Set(['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN']);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface ValidationIssue {
  field: string;
  message: string;
}

/** Validate a schedule shape — returns the first issue or null. Pure shape
 *  validation only; mandatory-interval compliance is evaluated separately
 *  against live template data. */
export function validateScheduleShape(s: ScheduleInput): ValidationIssue | null {
  const err = (field: string, message: string): ValidationIssue => ({ field, message });
  if (!['ONCE', 'DAILY', 'WEEKLY', 'CUSTOM_INTERVAL'].includes(s.kind)) {
    return err('kind', 'must be ONCE, DAILY, WEEKLY, or CUSTOM_INTERVAL');
  }
  if (typeof s.startDate !== 'string' || !DATE_RE.test(s.startDate)) {
    return err('startDate', 'must be YYYY-MM-DD');
  }
  try {
    parseLocalDate(s.startDate);
  } catch {
    return err('startDate', 'not a valid calendar date');
  }
  if (s.endDate !== undefined && s.endDate !== null) {
    if (!DATE_RE.test(s.endDate)) return err('endDate', 'must be YYYY-MM-DD');
    try {
      parseLocalDate(s.endDate);
    } catch {
      return err('endDate', 'not a valid calendar date');
    }
    if (s.endDate < s.startDate) return err('endDate', 'must not be before startDate');
  }
  const intIn = (v: unknown, lo: number, hi: number): v is number =>
    typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;

  if (!intIn(s.dueTimeMinutes, 0, 1439)) {
    return err('dueTimeMinutes', 'must be an integer in 0..1439 (local minutes since midnight)');
  }
  if (!intIn(s.completionDeadlineMinutes, 0, 1439)) {
    return err(
      'completionDeadlineMinutes',
      'must be an integer in 0..1439 (local minutes since midnight)',
    );
  }
  if (s.completionDeadlineMinutes === s.dueTimeMinutes) {
    return err(
      'completionDeadlineMinutes',
      'must differ from dueTimeMinutes — when earlier in the day the deadline falls on the next local day',
    );
  }
  // Total span bounded to ≤ 24h after the due instant.
  const span =
    s.completionDeadlineMinutes > s.dueTimeMinutes
      ? s.completionDeadlineMinutes - s.dueTimeMinutes
      : 1440 - s.dueTimeMinutes + s.completionDeadlineMinutes;
  if (span > 1440) {
    return err('completionDeadlineMinutes', 'deadline must be within 24h of the due time');
  }

  const hasInterval = s.intervalValue !== undefined || s.intervalUnit !== undefined;
  const hasWeekdays = s.weekdays !== undefined && s.weekdays.length > 0;

  if (s.kind === 'ONCE') {
    if (s.endDate !== undefined && s.endDate !== null) {
      return err('endDate', 'ONCE plans have a single occurrence — endDate is forbidden');
    }
    if (hasInterval) return err('intervalValue', 'ONCE plans cannot carry recurrence fields');
    if (hasWeekdays) return err('weekdays', 'ONCE plans cannot carry weekdays');
  } else if (s.kind === 'DAILY') {
    if (hasInterval) return err('intervalValue', 'DAILY plans cannot carry interval fields');
    if (hasWeekdays) return err('weekdays', 'DAILY plans cannot carry weekdays');
  } else if (s.kind === 'WEEKLY') {
    if (hasInterval) return err('intervalValue', 'WEEKLY plans use weekdays, not intervals');
    if (!hasWeekdays) return err('weekdays', 'WEEKLY requires a non-empty weekdays array');
    for (const w of s.weekdays ?? []) {
      if (!WEEKDAY_SET.has(w)) return err('weekdays', `unsupported weekday '${w}'`);
    }
    if (new Set(s.weekdays).size !== (s.weekdays ?? []).length) {
      return err('weekdays', 'duplicates are not allowed');
    }
  } else {
    // CUSTOM_INTERVAL
    if (hasWeekdays) return err('weekdays', 'CUSTOM_INTERVAL cannot carry weekdays');
    if (!intIn(s.intervalValue, 1, 52)) {
      return err('intervalValue', 'CUSTOM_INTERVAL requires intervalValue 1..52');
    }
    if (s.intervalUnit !== 'DAYS' && s.intervalUnit !== 'WEEKS') {
      return err('intervalUnit', "CUSTOM_INTERVAL requires intervalUnit 'DAYS' or 'WEEKS'");
    }
  }
  return null;
}

/** True when the deadline of an occurrence falls on the next local day. */
export function deadlineIsNextDay(s: ScheduleInput): boolean {
  return s.completionDeadlineMinutes < s.dueTimeMinutes;
}

/** Maximum gap in civil days between consecutive occurrences of the schedule
 *  pattern — the number compared against mandatory calendar intervals.
 *  ONCE plans have no recurring gap (null). */
export function maxGapDays(s: ScheduleInput): number | null {
  if (s.kind === 'ONCE') return null;
  if (s.kind === 'DAILY') return 1;
  if (s.kind === 'CUSTOM_INTERVAL') {
    return (s.intervalValue ?? 1) * (s.intervalUnit === 'WEEKS' ? 7 : 1);
  }
  // WEEKLY — maximum civil-day gap between consecutive selected weekdays
  // across the week boundary. e.g. [MON] → 7; [MON,WED] → max(3,4) = 4.
  const order: WeekdayKey[] = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'];
  const idx = (s.weekdays ?? [])
    .map((w) => order.indexOf(w))
    .filter((i) => i >= 0)
    .sort((a, b) => a - b);
  if (idx.length === 0) return 7;
  if (idx.length === 1) return 7;
  let max = 0;
  for (let i = 0; i < idx.length; i += 1) {
    const cur = idx[i] ?? 0;
    const nxt = i + 1 < idx.length ? (idx[i + 1] ?? 0) : (idx[0] ?? 0) + 7;
    max = Math.max(max, nxt - cur);
  }
  return max;
}

/**
 * Enumerate the occurrence civil dates of a schedule, starting at the first
 * date ≥ `fromDate` (inclusive), bounded by endDate and `count`. Pure civil
 * calendar iteration — no fixed 24h arithmetic against instants.
 */
export function occurrenceDates(
  s: ScheduleInput,
  fromDate: string,
  count: number,
): { localDate: string; weekday: WeekdayKey }[] {
  const out: { localDate: string; weekday: WeekdayKey }[] = [];
  if (count <= 0) return out;
  if (s.endDate !== undefined && s.endDate !== null && fromDate > s.endDate) return out;

  const push = (d: string) => {
    if (out.length < count) out.push({ localDate: d, weekday: weekdayOfLocalDate(d) });
  };
  const withinEnd = (d: string) => s.endDate === undefined || s.endDate === null || d <= s.endDate;

  if (s.kind === 'ONCE') {
    if (s.startDate >= fromDate && withinEnd(s.startDate)) push(s.startDate);
    return out;
  }

  // The first candidate date — never before startDate.
  let cur = s.startDate > fromDate ? s.startDate : fromDate;
  // Hard iteration bound: the densest schedule is daily; sparse schedules
  // scan at most one full interval cycle per hit. 5 years of days is the
  // absolute cap protecting against pathological configurations.
  const scanCap = 366 * 5;
  let scanned = 0;

  if (s.kind === 'DAILY') {
    while (out.length < count && withinEnd(cur) && scanned < scanCap) {
      push(cur);
      cur = nextLocalDate(cur);
      scanned += 1;
    }
    return out;
  }
  if (s.kind === 'WEEKLY') {
    const wanted = new Set(s.weekdays ?? []);
    while (out.length < count && withinEnd(cur) && scanned < scanCap) {
      if (wanted.has(weekdayOfLocalDate(cur))) push(cur);
      cur = nextLocalDate(cur);
      scanned += 1;
    }
    return out;
  }
  // CUSTOM_INTERVAL — every intervalValue units from startDate forward.
  const stepDays = (s.intervalValue ?? 1) * (s.intervalUnit === 'WEEKS' ? 7 : 1);
  // Align the first occurrence ≥ cur: occurrences are startDate + k*step.
  let first = s.startDate;
  if (first < cur) {
    const elapsed = diffLocalDays(s.startDate, cur);
    const steps = Math.ceil(elapsed / stepDays);
    first = addLocalDays(s.startDate, steps * stepDays);
  }
  let d = first;
  while (out.length < count && withinEnd(d) && scanned < scanCap) {
    push(d);
    d = addLocalDays(d, stepDays);
    scanned += 1;
  }
  return out;
}

export interface ResolvedOccurrenceInstants {
  dueAtUtc: Date;
  deadlineAtUtc: Date;
  deadlineNextDay: boolean;
  dstAdjustment: 'GAP_SHIFTED' | 'FOLD_FIRST' | null;
  shiftMinutes: number;
}

/** Resolve an occurrence civil date into UTC instants under the recurring
 *  DST policy — gaps shift forward (recorded), folds take the first instant. */
export function resolveOccurrenceInstants(
  localDate: string,
  schedule: ScheduleInput,
  timeZone: string,
): ResolvedOccurrenceInstants {
  const due = resolveLocalRecurring(localDate, schedule.dueTimeMinutes, timeZone);
  const nextDay = deadlineIsNextDay(schedule);
  const deadlineDate = nextDay ? nextLocalDate(localDate) : localDate;
  const deadline = resolveLocalRecurring(
    deadlineDate,
    schedule.completionDeadlineMinutes,
    timeZone,
  );
  return {
    dueAtUtc: due.instant,
    deadlineAtUtc: deadline.instant,
    deadlineNextDay: nextDay,
    dstAdjustment: due.adjustment,
    shiftMinutes: due.shiftMinutes,
  };
}

/** Cycle membership test — is `date` (YYYY-MM-DD civil date in the plan's own
 *  timezone) an occurrence date of the schedule? Pure civil arithmetic.
 *  Used by edit supersession to decide whether an already-materialized
 *  future occurrence remains a valid cycle under a revised schedule. */
export function isCycleDate(s: ScheduleInput, date: string): boolean {
  if (date < s.startDate) return false;
  if (s.endDate !== undefined && s.endDate !== null && date > s.endDate) return false;
  if (s.kind === 'ONCE') return date === s.startDate;
  if (s.kind === 'DAILY') return true;
  if (s.kind === 'WEEKLY') return (s.weekdays ?? []).includes(weekdayOfLocalDate(date));
  // CUSTOM_INTERVAL — every intervalValue units from startDate forward.
  const stepDays = (s.intervalValue ?? 1) * (s.intervalUnit === 'WEEKS' ? 7 : 1);
  if (stepDays <= 0) return false;
  return diffLocalDays(s.startDate, date) % stepDays === 0;
}
