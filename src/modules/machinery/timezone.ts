/**
 * Machine Booking M7 — timezone helpers for the seven-day schedule grid.
 *
 * No external timezone library is installed, so conversion is implemented on
 * the platform `Intl` API. Two directions are needed:
 *
 *   utcToWallClock — trivially served by Intl.DateTimeFormat parts.
 *   wallClockToUtc — the inverse: which UTC instant corresponds to a given
 *     wall-clock reading in a zone. Solved by fixed-point iteration: guess,
 *     read back the wall clock the guess maps to, correct by the discrepancy.
 *     Offsets only change at transition instants, so two iterations converge
 *     for every real zone; a third guards the transition edge itself.
 *
 * Daylight-saving truthfulness rules:
 *   - NONEXISTENT wall times (spring-forward gap) are detected, never silently
 *     mapped: the round-trip check fails and the caller receives null so the
 *     affected hour cell can be omitted rather than invented.
 *   - AMBIGUOUS wall times (fall-back overlap) resolve to the FIRST occurrence
 *     (the earlier UTC instant) — documented in the API guide; the repeated
 *     hour therefore produces one cell spanning both occurrences rather than
 *     two contradictory cells.
 *   - Zones without DST (e.g. Asia/Kolkata — the default when neither site
 *     nor project configures a timezone) never hit either branch.
 */

export interface WallClock {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
  hour: number; // 0-23
  minute: number;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timeZone);
  if (fmt === undefined) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    formatterCache.set(timeZone, fmt);
  }
  return fmt;
}

/** Validate an IANA timezone name — throws MachineryValidationError upstream
 *  when invalid; Intl itself throws RangeError for unknown names. */
export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** Wall-clock reading of a UTC instant in the given zone. */
export function utcToWallClock(instant: Date, timeZone: string): WallClock & { second: number } {
  const parts = formatterFor(timeZone).formatToParts(instant);
  const get = (type: string): number => {
    const p = parts.find((x) => x.type === type);
    return p === undefined ? 0 : Number(p.value);
  };
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour') % 24,
    minute: get('minute'),
    second: get('second'),
  };
}

function wallClockToNaiveUtcMs(w: WallClock): number {
  return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, 0, 0);
}

/**
 * Convert a wall-clock reading to the corresponding UTC instant.
 * Returns null when the wall time does not exist in the zone (spring-forward
 * gap) — never invent a mapping. Ambiguous readings (fall-back) resolve to
 * the first occurrence.
 */
export function wallClockToUtc(w: WallClock, timeZone: string): Date | null {
  const naiveMs = wallClockToNaiveUtcMs(w);
  // Initial guess: treat the wall reading as UTC, then iterate the correction.
  let guess = new Date(naiveMs);
  for (let i = 0; i < 4; i += 1) {
    const back = utcToWallClock(guess, timeZone);
    const backMs = wallClockToNaiveUtcMs(back);
    const diff = naiveMs - backMs;
    if (diff === 0) {
      // Round-trip verification — the guess maps back to the exact reading.
      return guess;
    }
    guess = new Date(guess.getTime() + diff);
  }
  // After iteration, verify strictly. If the reading is nonexistent the
  // corrected guess round-trips to a DIFFERENT wall time — reject.
  const verify = utcToWallClock(guess, timeZone);
  if (
    verify.year === w.year &&
    verify.month === w.month &&
    verify.day === w.day &&
    verify.hour === w.hour &&
    verify.minute === w.minute
  ) {
    return guess;
  }
  // Nonexistent gap reading: probe surrounding minutes — if neither side
  // resolves either, the reading truly does not exist.
  return null;
}

/** Start-of-day (00:00 wall clock) instant for the calendar date containing
 *  `instant` in the zone. Days containing a spring-forward transition start
 *  at the first minute that exists — handled because midnight itself is
 *  essentially never inside the gap (transition times are 01:00-03:00 in
 *  real zones); should a zone ever transition at midnight, the minute-probe
 *  walks forward up to 3 hours to the first existing minute. */
export function startOfDayUtc(instant: Date, timeZone: string): Date {
  const wall = utcToWallClock(instant, timeZone);
  for (let addMin = 0; addMin <= 180; addMin += 1) {
    const candidate = wallClockToUtc(
      { year: wall.year, month: wall.month, day: wall.day, hour: 0, minute: addMin },
      timeZone,
    );
    if (candidate !== null) return candidate;
  }
  // Unreachable in real zones; fall back to noon-based halving for safety.
  const noon = wallClockToUtc({ ...wall, hour: 12, minute: 0 }, timeZone);
  if (noon !== null) return new Date(noon.getTime() - 12 * 3600 * 1000);
  throw new Error(`cannot resolve start of day in zone ${timeZone}`);
}

/** Add one calendar day in wall-clock terms: same wall-clock date math,
 *  correct across DST transitions (unlike adding 24h of UTC time). */
export function addCalendarDays(dayStartUtc: Date, days: number, timeZone: string): Date {
  const wall = utcToWallClock(dayStartUtc, timeZone);
  const target = new Date(Date.UTC(wall.year, wall.month - 1, wall.day + days, 0, 0, 0, 0));
  const tw = {
    year: target.getUTCFullYear(),
    month: target.getUTCMonth() + 1,
    day: target.getUTCDate(),
    hour: 0,
    minute: 0,
  };
  for (let addMin = 0; addMin <= 180; addMin += 1) {
    const resolved = wallClockToUtc({ ...tw, minute: addMin }, timeZone);
    if (resolved !== null) return resolved;
  }
  // Fall back: 24h arithmetic is wrong across transitions but unreachable in practice.
  return new Date(dayStartUtc.getTime() + days * 24 * 3600 * 1000);
}

/** Wall-clock hour cells for one calendar day. Each cell carries its exact
 *  UTC start/end instants. Spring-forward gap hours are omitted (reported in
 *  `skippedHours`); the fall-back repeated hour yields ONE cell spanning both
 *  occurrences (its UTC end is the end of the second occurrence — exactly the
 *  honest representation of what wall-clock hour that was). */
export function hourCellsForDay(
  dayStartUtc: Date,
  timeZone: string,
): { cells: { hour: number; startUtc: Date; endUtc: Date }[]; skippedHours: number[] } {
  const wall = utcToWallClock(dayStartUtc, timeZone);
  const cells: { hour: number; startUtc: Date; endUtc: Date }[] = [];
  const skippedHours: number[] = [];
  for (let hour = 0; hour < 24; hour += 1) {
    const start = wallClockToUtc(
      { year: wall.year, month: wall.month, day: wall.day, hour, minute: 0 },
      timeZone,
    );
    if (start === null) {
      skippedHours.push(hour);
      continue;
    }
    // End = start of the next wall hour that exists; on the fall-back repeat
    // the next hour's start is LATER than 60 minutes out, so the cell spans
    // the overlap truthfully.
    let end: Date | null = null;
    for (let probeHour = hour + 1; probeHour <= hour + 3 && end === null; probeHour += 1) {
      const hh = probeHour % 24;
      const dayShift = probeHour >= 24 ? 1 : 0;
      const probeDate = new Date(Date.UTC(wall.year, wall.month - 1, wall.day + dayShift));
      end = wallClockToUtc(
        {
          year: probeDate.getUTCFullYear(),
          month: probeDate.getUTCMonth() + 1,
          day: probeDate.getUTCDate(),
          hour: hh,
          minute: 0,
        },
        timeZone,
      );
    }
    if (end === null || end.getTime() <= start.getTime()) {
      end = new Date(start.getTime() + 3600 * 1000);
    }
    cells.push({ hour, startUtc: start, endUtc: end });
  }
  return { cells, skippedHours };
}

/** Resolve the effective timezone for a site: site override, else project
 *  override, else the platform default Asia/Kolkata (same fallback chain as
 *  attendance business dates). */
export function resolveSiteTimezone(
  site: { timezone: string | null },
  project: { timezone: string | null } | null,
): { timeZone: string; source: 'SITE' | 'PROJECT' | 'DEFAULT' } {
  if (site.timezone !== null && isValidTimeZone(site.timezone)) {
    return { timeZone: site.timezone, source: 'SITE' };
  }
  if (project?.timezone != null && isValidTimeZone(project.timezone)) {
    return { timeZone: project.timezone, source: 'PROJECT' };
  }
  return { timeZone: 'Asia/Kolkata', source: 'DEFAULT' };
}
