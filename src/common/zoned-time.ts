/**
 * Shared timezone arithmetic — site-local civil calendar ↔ UTC instants.
 *
 * Probing core extracted from the TVT module (proven in production) and
 * generalized for two distinct callers with OPPOSITE policies:
 *
 *  - STRICT (one-off events, e.g. TVT sessions): nonexistent or ambiguous local
 *    times are validation errors — the user must pick a real time. The TVT
 *    module wraps this with its own error surface; behavior is unchanged.
 *  - RECURRING (inspection plans): a schedule like "every Monday 09:00" cannot
 *    be invalid — DST transitions are resolved deterministically instead:
 *      GAP  (spring-forward, local time never occurs) → the first valid instant
 *           after the gap, recorded as GAP_SHIFTED.
 *      FOLD (fall-back, local time occurs twice)     → the first of the two
 *           instants, recorded as FOLD_FIRST.
 *    Every adjustment is surfaced to callers — never silently shifted.
 *
 * No external dependency: arithmetic is IANA-database probing through Intl,
 * exactly as the TVT implementation has done.
 */

export type ZonedTimeErrorKind =
  | 'INVALID_ZONE'
  | 'INVALID_DATE_FORMAT'
  | 'INVALID_CALENDAR_DATE'
  | 'GAP'
  | 'FOLD'
  | 'GAP_UNRESOLVABLE';

export class ZonedTimeError extends Error {
  constructor(
    readonly kind: ZonedTimeErrorKind,
    message: string,
    readonly detail: { date?: string; minutes?: number; timeZone?: string } = {},
  ) {
    super(message);
    this.name = 'ZonedTimeError';
  }
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export interface ZonedParts {
  y: number;
  mo: number;
  d: number;
  h: number;
  mi: number;
}

function zonedParts(instant: Date, timeZone: string): ZonedParts {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = fmt.formatToParts(instant);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? '0');
  return {
    y: get('year'),
    mo: get('month'),
    d: get('day'),
    h: get('hour') % 24,
    mi: get('minute'),
  };
}

function tzOffsetMinutes(instant: Date, timeZone: string): number {
  const p = zonedParts(instant, timeZone);
  const asUtc = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi);
  return Math.round((asUtc - instant.getTime()) / 60000);
}

/** Validate an IANA timezone name — throws ZonedTimeError INVALID_ZONE. */
export function assertValidTimeZone(timeZone: string): string {
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone });
    return timeZone;
  } catch {
    throw new ZonedTimeError('INVALID_ZONE', `not a valid IANA time zone`, { timeZone });
  }
}

/** Validate a YYYY-MM-DD civil date — returns [y, mo, d]; throws on bad input. */
export function parseLocalDate(date: string): [number, number, number] {
  const dm = DATE_RE.exec(date);
  if (dm === null) {
    throw new ZonedTimeError('INVALID_DATE_FORMAT', 'localDate: must be YYYY-MM-DD', { date });
  }
  const y = Number(dm[1]);
  const mo = Number(dm[2]);
  const d = Number(dm[3]);
  // Reject impossible calendar dates (e.g. 2026-02-30).
  const probe = new Date(Date.UTC(y, mo - 1, d));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) {
    throw new ZonedTimeError('INVALID_CALENDAR_DATE', 'localDate: not a valid calendar date', {
      date,
    });
  }
  return [y, mo, d];
}

export type InstantMatch =
  { kind: 'EXACT'; instant: Date } | { kind: 'GAP' } | { kind: 'FOLD'; instants: [Date, Date] };

/**
 * Classify a site-local date + minutes-since-midnight against a timezone.
 * EXACT: resolves to one instant. GAP: the wall time never occurs. FOLD: the
 * wall time occurs twice (both instants returned, earliest first).
 */
export function classifyLocalTime(date: string, minutes: number, timeZone: string): InstantMatch {
  const tz = assertValidTimeZone(timeZone);
  const [y, mo, d] = parseLocalDate(date);
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > 1439) {
    throw new ZonedTimeError('INVALID_DATE_FORMAT', 'minutes: must be an integer in 0..1439', {
      minutes,
    });
  }
  const h = Math.floor(minutes / 60);
  const mi = minutes % 60;

  // The local wall time interpreted as if it were UTC — the true instant is
  // this guess minus the zone offset in effect. Offsets change at most a
  // couple of times around any given instant, so probing ±24h collects the
  // complete set of plausible offsets.
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const offsets = new Set<number>();
  for (const deltaH of [-24, -12, 0, 12, 24]) {
    offsets.add(tzOffsetMinutes(new Date(guess + deltaH * 3_600_000), tz));
  }

  const matches: number[] = [];
  for (const off of offsets) {
    const candidate = guess - off * 60_000;
    const p = zonedParts(new Date(candidate), tz);
    if (p.y === y && p.mo === mo && p.d === d && p.h === h && p.mi === mi) {
      matches.push(candidate);
    }
  }

  const unique = [...new Set(matches)].sort((a, b) => a - b);
  if (unique.length === 0) return { kind: 'GAP' };
  if (unique.length > 1) {
    const [first, second] = unique.map((t) => new Date(t));
    if (first === undefined || second === undefined) throw new Error('unreachable');
    return { kind: 'FOLD', instants: [first, second] };
  }
  const [only] = unique;
  if (only === undefined) throw new Error('unreachable');
  return { kind: 'EXACT', instant: new Date(only) };
}

/**
 * STRICT resolution — one-off events. Nonexistent (gap) and ambiguous (fold)
 * local times throw; callers decide, never silently shifted. This is the exact
 * semantic the TVT module has always enforced.
 */
export function resolveLocalStrict(date: string, minutes: number, timeZone: string): Date {
  const match = classifyLocalTime(date, minutes, timeZone);
  if (match.kind === 'EXACT') return match.instant;
  if (match.kind === 'GAP') {
    throw new ZonedTimeError('GAP', 'local time does not exist (timezone transition gap)', {
      date,
      minutes,
      timeZone,
    });
  }
  throw new ZonedTimeError('FOLD', 'local time is ambiguous (timezone transition overlap)', {
    date,
    minutes,
    timeZone,
  });
}

export interface RecurringResolution {
  instant: Date;
  /** null = exact; GAP_SHIFTED = nonexistent time moved to first valid instant
   *  after the gap; FOLD_FIRST = ambiguous time resolved to the first instant. */
  adjustment: 'GAP_SHIFTED' | 'FOLD_FIRST' | null;
  /** Minutes shifted forward when GAP_SHIFTED (0 otherwise) — audit truth. */
  shiftMinutes: number;
}

/**
 * RECURRING resolution — repeating schedules. A weekly 09:00 plan cannot be
 * invalid because of one DST transition: gaps resolve to the first valid
 * instant after the gap, folds to the first of the two instants. The shift is
 * bounded to 24h; beyond that (once-in-decades dateline jumps) the caller gets
 * GAP_UNRESOLVABLE rather than a wrong answer.
 */
export function resolveLocalRecurring(
  date: string,
  minutes: number,
  timeZone: string,
): RecurringResolution {
  const match = classifyLocalTime(date, minutes, timeZone);
  if (match.kind === 'EXACT') return { instant: match.instant, adjustment: null, shiftMinutes: 0 };
  if (match.kind === 'FOLD') {
    return { instant: match.instants[0], adjustment: 'FOLD_FIRST', shiftMinutes: 0 };
  }
  // GAP — step forward minute-by-minute to the first representable local time.
  for (let step = 1; step <= 1440; step += 1) {
    const shifted = minutes + step;
    if (shifted > 1439) break; // would leave the day — full-day skips are unresolvable here
    const probe = classifyLocalTime(date, shifted, timeZone);
    if (probe.kind !== 'GAP') {
      const instant = probe.kind === 'EXACT' ? probe.instant : probe.instants[0];
      return { instant, adjustment: 'GAP_SHIFTED', shiftMinutes: step };
    }
  }
  throw new ZonedTimeError(
    'GAP_UNRESOLVABLE',
    'local time cannot be resolved within 24h of the transition gap',
    { date, minutes, timeZone },
  );
}

/** The site-local calendar date (YYYY-MM-DD) containing `instant` in `timeZone`. */
export function localDateFor(instant: Date, timeZone: string): string {
  const p = zonedParts(instant, timeZone);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${p.y}-${pad(p.mo)}-${pad(p.d)}`;
}

/** Add one calendar day to a YYYY-MM-DD local date string (civil arithmetic). */
export function nextLocalDate(date: string): string {
  return addLocalDays(date, 1);
}

/** Add n calendar days to a YYYY-MM-DD local date string (civil arithmetic —
 *  never fixed 24h addition against instants). */
export function addLocalDays(date: string, n: number): string {
  const [y, m, d] = date.split('-').map(Number);
  const t = Date.UTC(y ?? 0, (m ?? 1) - 1, (d ?? 1) + n);
  return new Date(t).toISOString().slice(0, 10);
}

/** Days between two YYYY-MM-DD civil dates (b - a), pure calendar arithmetic. */
export function diffLocalDays(a: string, b: string): number {
  const [ay, am, ad] = a.split('-').map(Number);
  const [by, bm, bd] = b.split('-').map(Number);
  const ta = Date.UTC(ay ?? 0, (am ?? 1) - 1, ad ?? 1);
  const tb = Date.UTC(by ?? 0, (bm ?? 1) - 1, bd ?? 1);
  return Math.round((tb - ta) / 86_400_000);
}

export type WeekdayKey = 'MON' | 'TUE' | 'WED' | 'THU' | 'FRI' | 'SAT' | 'SUN';

const WEEKDAYS: readonly WeekdayKey[] = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

/** Weekday of a YYYY-MM-DD civil date — timezone-independent pure calendar math. */
export function weekdayOfLocalDate(date: string): WeekdayKey {
  const [y, m, d] = date.split('-').map(Number);
  const day = new Date(Date.UTC(y ?? 0, (m ?? 1) - 1, d ?? 1)).getUTCDay();
  const key = WEEKDAYS[day];
  if (key === undefined) throw new Error('unreachable');
  return key;
}

/** Format minutes-since-midnight as HH:mm. */
export function minutesToHhmm(minutes: number): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}
