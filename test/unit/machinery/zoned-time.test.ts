import { describe, it, expect } from 'vitest';
import {
  resolveLocalStrict,
  resolveLocalRecurring,
  classifyLocalTime,
  weekdayOfLocalDate,
  addLocalDays,
  diffLocalDays,
  localDateFor,
  nextLocalDate,
  minutesToHhmm,
} from '../../../src/common/zoned-time.js';

// Recurring-schedule DST policy — the exact counterpart of TVT's strict
// rejection. Both behaviors are tested independently per the B2-1 mandate.

describe('resolveLocalStrict — shared strict primitive', () => {
  it('resolves an exact time', () => {
    expect(resolveLocalStrict('2026-12-10', 480, 'Asia/Kolkata').toISOString()).toBe(
      '2026-12-10T02:30:00.000Z',
    );
  });
  it('throws on the spring-forward gap', () => {
    expect(() => resolveLocalStrict('2026-03-08', 150, 'America/New_York')).toThrow(/gap/);
  });
  it('throws on the fall-back fold', () => {
    expect(() => resolveLocalStrict('2026-11-01', 90, 'America/New_York')).toThrow(/ambiguous/);
  });
});

describe('resolveLocalRecurring — deterministic recurring policy', () => {
  it('exact times carry no adjustment', () => {
    const r = resolveLocalRecurring('2026-12-10', 540, 'Asia/Kolkata');
    expect(r.instant.toISOString()).toBe('2026-12-10T03:30:00.000Z');
    expect(r.adjustment).toBeNull();
    expect(r.shiftMinutes).toBe(0);
  });

  it('spring-forward gap shifts to the first valid instant after the gap', () => {
    // US spring forward 2026-03-08: 02:00→03:00 — 02:30 never occurs; the
    // first valid instant is 03:00 EDT = 07:00 UTC.
    const r = resolveLocalRecurring('2026-03-08', 150, 'America/New_York');
    expect(r.adjustment).toBe('GAP_SHIFTED');
    expect(r.instant.toISOString()).toBe('2026-03-08T07:00:00.000Z');
    expect(localDateFor(r.instant, 'America/New_York')).toBe('2026-03-08');
    expect(r.shiftMinutes).toBe(30);
  });

  it('a gap-edge time just before the gap shifts only minutes forward', () => {
    // 02:00 exactly is the first nonexistent minute → resolves to 03:00.
    const r = resolveLocalRecurring('2026-03-08', 120, 'America/New_York');
    expect(r.adjustment).toBe('GAP_SHIFTED');
    expect(r.instant.toISOString()).toBe('2026-03-08T07:00:00.000Z');
  });

  it('fall-back fold resolves to the FIRST of the two instants', () => {
    // US fall back 2026-11-01: 01:30 occurs at 05:30 UTC (EDT) and 06:30 UTC (EST).
    const r = resolveLocalRecurring('2026-11-01', 90, 'America/New_York');
    expect(r.adjustment).toBe('FOLD_FIRST');
    expect(r.instant.toISOString()).toBe('2026-11-01T05:30:00.000Z');
  });

  it('strict and recurring diverge exactly where intended', () => {
    // Same input: strict rejects, recurring resolves — the two policies are
    // independent and neither leaks into the other.
    expect(() => resolveLocalStrict('2026-03-08', 150, 'America/New_York')).toThrow();
    expect(() => resolveLocalRecurring('2026-03-08', 150, 'America/New_York')).not.toThrow();
    expect(() => resolveLocalStrict('2026-11-01', 90, 'America/New_York')).toThrow();
    expect(() => resolveLocalRecurring('2026-11-01', 90, 'America/New_York')).not.toThrow();
  });

  it('classifyLocalTime exposes both fold instants earliest-first', () => {
    const m = classifyLocalTime('2026-11-01', 90, 'America/New_York');
    if (m.kind !== 'FOLD') throw new Error('expected FOLD');
    expect(m.instants[0].toISOString()).toBe('2026-11-01T05:30:00.000Z');
    expect(m.instants[1].toISOString()).toBe('2026-11-01T06:30:00.000Z');
  });
});

describe('civil calendar arithmetic — never fixed 24h addition', () => {
  it('weekdayOfLocalDate computes correct weekdays', () => {
    expect(weekdayOfLocalDate('2027-03-01')).toBe('MON'); // 2027-03-01 is a Monday
    expect(weekdayOfLocalDate('2027-03-07')).toBe('SUN');
    expect(weekdayOfLocalDate('2026-01-01')).toBe('THU');
  });
  it('addLocalDays handles month/year/leap boundaries', () => {
    expect(addLocalDays('2027-02-28', 1)).toBe('2027-03-01');
    expect(addLocalDays('2028-02-28', 1)).toBe('2028-02-29'); // leap year
    expect(addLocalDays('2028-02-29', 1)).toBe('2028-03-01');
    expect(addLocalDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addLocalDays('2027-03-01', 7)).toBe('2027-03-08');
  });
  it('nextLocalDate matches addLocalDays(+1)', () => {
    expect(nextLocalDate('2028-02-28')).toBe('2028-02-29');
  });
  it('diffLocalDays measures civil gaps', () => {
    expect(diffLocalDays('2027-03-01', '2027-03-08')).toBe(7);
    expect(diffLocalDays('2027-03-01', '2027-03-03')).toBe(2);
    expect(diffLocalDays('2028-02-28', '2028-03-01')).toBe(2); // across leap day
  });
  it('minutesToHhmm formats', () => {
    expect(minutesToHhmm(540)).toBe('09:00');
    expect(minutesToHhmm(0)).toBe('00:00');
    expect(minutesToHhmm(1439)).toBe('23:59');
  });
});
