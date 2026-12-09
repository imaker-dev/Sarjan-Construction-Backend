import { describe, it, expect } from 'vitest';
import { localDateTimeToUtc } from '../../../src/modules/tvt/zoned-time.js';

describe('localDateTimeToUtc', () => {
  it('resolves a fixed-offset zone (Asia/Kolkata has no DST)', () => {
    // 2026-12-10 08:00 IST = 02:30 UTC
    const utc = localDateTimeToUtc('2026-12-10', '08:00', 'Asia/Kolkata');
    expect(utc.toISOString()).toBe('2026-12-10T02:30:00.000Z');
  });

  it('resolves across a negative-offset zone', () => {
    // 2026-06-10 08:00 in New York = 12:00 UTC (EDT, UTC-4)
    const utc = localDateTimeToUtc('2026-06-10', '08:00', 'America/New_York');
    expect(utc.toISOString()).toBe('2026-06-10T12:00:00.000Z');
  });

  it('rejects a nonexistent local time in the spring-forward gap', () => {
    // US spring forward 2026-03-08: 02:00→03:00, so 02:30 never occurs.
    expect(() => localDateTimeToUtc('2026-03-08', '02:30', 'America/New_York')).toThrow(
      /does not exist/,
    );
  });

  it('rejects an ambiguous local time in the fall-back overlap', () => {
    // US fall back 2026-11-01: 01:00–02:00 occurs twice.
    expect(() => localDateTimeToUtc('2026-11-01', '01:30', 'America/New_York')).toThrow(
      /ambiguous/,
    );
  });

  it('rejects impossible calendar dates', () => {
    expect(() => localDateTimeToUtc('2026-02-30', '08:00', 'Asia/Kolkata')).toThrow(/localDate/);
  });

  it('rejects bad time formats', () => {
    expect(() => localDateTimeToUtc('2026-12-10', '25:00', 'Asia/Kolkata')).toThrow();
    expect(() => localDateTimeToUtc('2026-12-10', '8:00', 'Asia/Kolkata')).toThrow();
  });

  it('rejects an invalid IANA zone', () => {
    expect(() => localDateTimeToUtc('2026-12-10', '08:00', 'Not/AZone')).toThrow();
  });
});
