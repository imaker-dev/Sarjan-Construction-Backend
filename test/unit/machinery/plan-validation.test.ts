// B2-1 pure validation + calendar computation tests. No database — the
// schedule shape, max-gap math, occurrence enumeration, and DST-resolved
// instants are pinned here independently of the service.

import { describe, expect, it } from 'vitest';
import {
  deadlineIsNextDay,
  maxGapDays,
  occurrenceDates,
  resolveOccurrenceInstants,
  validateScheduleShape,
} from '../../../src/modules/machinery/inspection/plan-validation.js';
import type { ScheduleInput } from '../../../src/modules/machinery/inspection/plan-types.js';

const base: ScheduleInput = {
  kind: 'DAILY',
  startDate: '2027-03-01',
  dueTimeMinutes: 540, // 09:00
  completionDeadlineMinutes: 1020, // 17:00
};

describe('validateScheduleShape', () => {
  it('accepts the mandated Monday-09:00 weekly example', () => {
    const s: ScheduleInput = {
      ...base,
      kind: 'WEEKLY',
      weekdays: ['MON'],
    };
    expect(validateScheduleShape(s)).toBeNull();
  });

  it('accepts a next-day deadline (22:00 → 06:00)', () => {
    const s: ScheduleInput = { ...base, dueTimeMinutes: 1320, completionDeadlineMinutes: 360 };
    expect(validateScheduleShape(s)).toBeNull();
    expect(deadlineIsNextDay(s)).toBe(true);
  });

  it('rejects deadline equal to due time', () => {
    const s: ScheduleInput = { ...base, completionDeadlineMinutes: base.dueTimeMinutes };
    const issue = validateScheduleShape(s);
    expect(issue?.field).toBe('completionDeadlineMinutes');
  });

  it('rejects endDate before startDate', () => {
    const issue = validateScheduleShape({ ...base, endDate: '2027-02-01' });
    expect(issue?.field).toBe('endDate');
  });

  it('rejects impossible calendar dates (Feb 30)', () => {
    const issue = validateScheduleShape({ ...base, startDate: '2027-02-30' });
    expect(issue?.field).toBe('startDate');
  });

  it('WEEKLY requires weekdays and rejects duplicates/unknown keys', () => {
    expect(validateScheduleShape({ ...base, kind: 'WEEKLY' })?.field).toBe('weekdays');
    expect(
      validateScheduleShape({ ...base, kind: 'WEEKLY', weekdays: ['MON', 'MON'] })?.field,
    ).toBe('weekdays');
    expect(
      validateScheduleShape({
        ...base,
        kind: 'WEEKLY',
        weekdays: ['XX' as never],
      })?.field,
    ).toBe('weekdays');
  });

  it('WEEKLY rejects interval fields; CUSTOM_INTERVAL rejects weekdays', () => {
    expect(
      validateScheduleShape({
        ...base,
        kind: 'WEEKLY',
        weekdays: ['MON'],
        intervalValue: 2,
      })?.field,
    ).toBe('intervalValue');
    expect(
      validateScheduleShape({
        ...base,
        kind: 'CUSTOM_INTERVAL',
        intervalValue: 3,
        intervalUnit: 'DAYS',
        weekdays: ['MON'],
      })?.field,
    ).toBe('weekdays');
  });

  it('CUSTOM_INTERVAL requires value+unit within bounds', () => {
    expect(validateScheduleShape({ ...base, kind: 'CUSTOM_INTERVAL' })?.field).toBe(
      'intervalValue',
    );
    expect(
      validateScheduleShape({
        ...base,
        kind: 'CUSTOM_INTERVAL',
        intervalValue: 0,
        intervalUnit: 'DAYS',
      })?.field,
    ).toBe('intervalValue');
    expect(
      validateScheduleShape({
        ...base,
        kind: 'CUSTOM_INTERVAL',
        intervalValue: 53,
        intervalUnit: 'WEEKS',
      })?.field,
    ).toBe('intervalValue');
    expect(
      validateScheduleShape({
        ...base,
        kind: 'CUSTOM_INTERVAL',
        intervalValue: 2,
        intervalUnit: 'MONTHS' as never,
      })?.field,
    ).toBe('intervalUnit');
    expect(
      validateScheduleShape({
        ...base,
        kind: 'CUSTOM_INTERVAL',
        intervalValue: 2,
        intervalUnit: 'WEEKS',
      }),
    ).toBeNull();
  });

  it('ONCE forbids endDate, recurrence fields, and weekdays', () => {
    expect(validateScheduleShape({ ...base, kind: 'ONCE' })).toBeNull();
    expect(validateScheduleShape({ ...base, kind: 'ONCE', endDate: '2027-04-01' })?.field).toBe(
      'endDate',
    );
    expect(
      validateScheduleShape({ ...base, kind: 'ONCE', intervalValue: 1, intervalUnit: 'DAYS' })
        ?.field,
    ).toBe('intervalValue');
    expect(validateScheduleShape({ ...base, kind: 'ONCE', weekdays: ['MON'] })?.field).toBe(
      'weekdays',
    );
  });

  it('rejects out-of-range minute fields', () => {
    expect(validateScheduleShape({ ...base, dueTimeMinutes: 1440 })?.field).toBe('dueTimeMinutes');
    expect(validateScheduleShape({ ...base, dueTimeMinutes: -1 })?.field).toBe('dueTimeMinutes');
    expect(validateScheduleShape({ ...base, dueTimeMinutes: 90.5 })?.field).toBe('dueTimeMinutes');
  });
});

describe('maxGapDays', () => {
  it('DAILY is 1; ONCE has no recurring gap', () => {
    expect(maxGapDays(base)).toBe(1);
    expect(maxGapDays({ ...base, kind: 'ONCE' })).toBeNull();
  });

  it('single weekday is 7; multi-weekday computes the true maximum gap', () => {
    expect(maxGapDays({ ...base, kind: 'WEEKLY', weekdays: ['MON'] })).toBe(7);
    // MON→WED = 2, WED→MON(next week) = 5 → max 5
    expect(maxGapDays({ ...base, kind: 'WEEKLY', weekdays: ['MON', 'WED'] })).toBe(5);
    // MON,TUE,WED,THU,FRI → weekend gap FRI→MON = 3
    expect(
      maxGapDays({ ...base, kind: 'WEEKLY', weekdays: ['MON', 'TUE', 'WED', 'THU', 'FRI'] }),
    ).toBe(3);
    // SAT,SUN only: SUN→SAT = 6
    expect(maxGapDays({ ...base, kind: 'WEEKLY', weekdays: ['SAT', 'SUN'] })).toBe(6);
    // Every day → 1
    expect(
      maxGapDays({
        ...base,
        kind: 'WEEKLY',
        weekdays: ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'],
      }),
    ).toBe(1);
  });

  it('CUSTOM_INTERVAL multiplies weeks by 7', () => {
    expect(
      maxGapDays({ ...base, kind: 'CUSTOM_INTERVAL', intervalValue: 3, intervalUnit: 'DAYS' }),
    ).toBe(3);
    expect(
      maxGapDays({ ...base, kind: 'CUSTOM_INTERVAL', intervalValue: 2, intervalUnit: 'WEEKS' }),
    ).toBe(14);
  });
});

describe('occurrenceDates', () => {
  it('DAILY enumerates consecutive civil dates from max(startDate, fromDate)', () => {
    const out = occurrenceDates(base, '2027-03-01', 3);
    expect(out.map((o) => o.localDate)).toEqual(['2027-03-01', '2027-03-02', '2027-03-03']);
    const later = occurrenceDates(base, '2027-03-05', 2);
    expect(later.map((o) => o.localDate)).toEqual(['2027-03-05', '2027-03-06']);
  });

  it('respects endDate inclusively', () => {
    const out = occurrenceDates({ ...base, endDate: '2027-03-03' }, '2027-03-01', 10);
    expect(out.map((o) => o.localDate)).toEqual(['2027-03-01', '2027-03-02', '2027-03-03']);
    expect(occurrenceDates({ ...base, endDate: '2027-03-03' }, '2027-03-04', 5)).toEqual([]);
  });

  it('WEEKLY lands exactly on selected weekdays', () => {
    // 2027-03-01 is a Monday.
    const out = occurrenceDates(
      { ...base, kind: 'WEEKLY', weekdays: ['MON', 'WED'] },
      '2027-03-01',
      5,
    );
    expect(out.map((o) => o.localDate)).toEqual([
      '2027-03-01',
      '2027-03-03',
      '2027-03-08',
      '2027-03-10',
      '2027-03-15',
    ]);
    expect(out.every((o) => ['MON', 'WED'].includes(o.weekday))).toBe(true);
  });

  it('leap-year February enumerates correctly', () => {
    // 2028 is a leap year.
    const out = occurrenceDates({ ...base, startDate: '2028-02-27' }, '2028-02-27', 4);
    expect(out.map((o) => o.localDate)).toEqual([
      '2028-02-27',
      '2028-02-28',
      '2028-02-29',
      '2028-03-01',
    ]);
    // 2027 is not — Feb 29 must never appear.
    const nonLeap = occurrenceDates({ ...base, startDate: '2027-02-27' }, '2027-02-27', 4);
    expect(nonLeap.map((o) => o.localDate)).toEqual([
      '2027-02-27',
      '2027-02-28',
      '2027-03-01',
      '2027-03-02',
    ]);
  });

  it('CUSTOM_INTERVAL steps by the interval from the anchor date', () => {
    const out = occurrenceDates(
      { ...base, kind: 'CUSTOM_INTERVAL', intervalValue: 10, intervalUnit: 'DAYS' },
      '2027-03-01',
      3,
    );
    expect(out.map((o) => o.localDate)).toEqual(['2027-03-01', '2027-03-11', '2027-03-21']);
  });

  it('CUSTOM_INTERVAL aligns forward correctly when fromDate is mid-cycle', () => {
    // Anchor 2027-03-01, step 10 → occurrences 03-01, 03-11, 03-21.
    // fromDate 03-15 → next is 03-21.
    const out = occurrenceDates(
      { ...base, kind: 'CUSTOM_INTERVAL', intervalValue: 10, intervalUnit: 'DAYS' },
      '2027-03-15',
      2,
    );
    expect(out.map((o) => o.localDate)).toEqual(['2027-03-21', '2027-03-31']);
  });

  it('ONCE yields exactly one occurrence at startDate when in range', () => {
    const once: ScheduleInput = { ...base, kind: 'ONCE', startDate: '2027-06-15' };
    expect(occurrenceDates(once, '2027-01-01', 10).map((o) => o.localDate)).toEqual(['2027-06-15']);
    expect(occurrenceDates(once, '2027-06-16', 10)).toEqual([]);
  });

  it('civil arithmetic never drifts across DST — weekly Monday stays Monday', () => {
    // America/New_York spring forward is 2027-03-14; the recurrence in local
    // civil time must still land on Mondays regardless.
    const out = occurrenceDates(
      { ...base, kind: 'WEEKLY', weekdays: ['MON'], startDate: '2027-03-01' },
      '2027-03-01',
      4,
    );
    expect(out.map((o) => o.localDate)).toEqual([
      '2027-03-01',
      '2027-03-08',
      '2027-03-15',
      '2027-03-22',
    ]);
  });
});

describe('resolveOccurrenceInstants', () => {
  it('resolves exact local times to correct UTC instants (Asia/Kolkata, no DST)', () => {
    const inst = resolveOccurrenceInstants('2027-03-01', base, 'Asia/Kolkata');
    // 09:00 IST = 03:30 UTC; 17:00 IST = 11:30 UTC.
    expect(inst.dueAtUtc.toISOString()).toBe('2027-03-01T03:30:00.000Z');
    expect(inst.deadlineAtUtc.toISOString()).toBe('2027-03-01T11:30:00.000Z');
    expect(inst.dstAdjustment).toBeNull();
    expect(inst.deadlineNextDay).toBe(false);
  });

  it('next-day deadline resolves on the following civil date', () => {
    const s: ScheduleInput = { ...base, dueTimeMinutes: 1320, completionDeadlineMinutes: 360 };
    const inst = resolveOccurrenceInstants('2027-03-01', s, 'Asia/Kolkata');
    expect(inst.deadlineNextDay).toBe(true);
    // 06:00 IST next day = 00:30 UTC on Mar 2.
    expect(inst.deadlineAtUtc.toISOString()).toBe('2027-03-02T00:30:00.000Z');
  });

  it('spring-forward gap shifts forward and records GAP_SHIFTED', () => {
    // America/New_York 2027-03-14: 02:00-02:59 never occurs.
    const s: ScheduleInput = { ...base, dueTimeMinutes: 150, completionDeadlineMinutes: 600 };
    const inst = resolveOccurrenceInstants('2027-03-14', s, 'America/New_York');
    expect(inst.dstAdjustment).toBe('GAP_SHIFTED');
    expect(inst.shiftMinutes).toBeGreaterThan(0);
    // First valid instant after the gap is 03:00 EDT = 07:00 UTC.
    expect(inst.dueAtUtc.toISOString()).toBe('2027-03-14T07:00:00.000Z');
  });

  it('fall-back fold takes the first instant and records FOLD_FIRST', () => {
    // America/New_York 2027-11-07: 01:00-01:59 occurs twice.
    const s: ScheduleInput = { ...base, dueTimeMinutes: 90, completionDeadlineMinutes: 600 };
    const inst = resolveOccurrenceInstants('2027-11-07', s, 'America/New_York');
    expect(inst.dstAdjustment).toBe('FOLD_FIRST');
    // First occurrence of 01:30 is EDT (UTC-4) = 05:30 UTC.
    expect(inst.dueAtUtc.toISOString()).toBe('2027-11-07T05:30:00.000Z');
  });

  it('ordinary days in DST zones carry no adjustment', () => {
    const s: ScheduleInput = { ...base, dueTimeMinutes: 540, completionDeadlineMinutes: 1020 };
    const inst = resolveOccurrenceInstants('2027-03-15', s, 'America/New_York');
    expect(inst.dstAdjustment).toBeNull();
    // 09:00 EDT = 13:00 UTC.
    expect(inst.dueAtUtc.toISOString()).toBe('2027-03-15T13:00:00.000Z');
  });
});
