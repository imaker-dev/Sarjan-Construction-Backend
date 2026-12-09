import { DomainValidationError } from '../../common/errors/app-error.js';
import { parseTimeToMinutes } from '../attendance/tvt-reminder.js';

// Site-local wall-clock → UTC instant conversion with strict semantics:
// nonexistent local times (spring-forward gap) and ambiguous local times
// (fall-back overlap) are rejected with field-level validation errors —
// the requested instant is never silently shifted.
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function zonedParts(
  instant: Date,
  timeZone: string,
): { y: number; mo: number; d: number; h: number; mi: number } {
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

function validTimeZone(timeZone: string): string {
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone });
    return timeZone;
  } catch {
    throw new DomainValidationError('TVT_VALIDATION_ERROR', `timezone: not a valid IANA time zone`);
  }
}

/**
 * Resolve a site-local date + HH:mm to the exact UTC instant in `timeZone`.
 * Throws TVT_VALIDATION_ERROR when the local time does not exist (DST gap)
 * or matches two instants (DST fold) — callers decide, we never guess.
 */
export function localDateTimeToUtc(date: string, hhmm: string, timeZone: string): Date {
  const tz = validTimeZone(timeZone);
  const dm = DATE_RE.exec(date);
  if (dm === null) {
    throw new DomainValidationError('TVT_VALIDATION_ERROR', 'localDate: must be YYYY-MM-DD');
  }
  const y = Number(dm[1]);
  const mo = Number(dm[2]);
  const d = Number(dm[3]);
  // Reject impossible calendar dates (e.g. 2026-02-30).
  const probe = new Date(Date.UTC(y, mo - 1, d));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) {
    throw new DomainValidationError('TVT_VALIDATION_ERROR', 'localDate: not a valid calendar date');
  }
  const minutes = parseTimeToMinutes(hhmm);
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

  const unique = [...new Set(matches)];
  if (unique.length === 0) {
    throw new DomainValidationError(
      'TVT_VALIDATION_ERROR',
      `time: ${date} ${hhmm} does not exist in ${tz} (timezone transition gap)`,
    );
  }
  if (unique.length > 1) {
    throw new DomainValidationError(
      'TVT_VALIDATION_ERROR',
      `time: ${date} ${hhmm} is ambiguous in ${tz} (timezone transition overlap)`,
    );
  }
  const [instant] = unique;
  if (instant === undefined) throw new Error('unreachable');
  return new Date(instant);
}

/** The site-local calendar date (YYYY-MM-DD) containing `instant` in
 *  `timeZone` — used to decide which business date a recurring schedule
 *  should materialize. */
export function localDateFor(instant: Date, timeZone: string): string {
  const p = zonedParts(instant, timeZone);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${p.y}-${pad(p.mo)}-${pad(p.d)}`;
}

/** Add one calendar day to a YYYY-MM-DD local date string. */
export function nextLocalDate(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  const t = Date.UTC(y ?? 0, (m ?? 1) - 1, d ?? 1) + 86_400_000;
  return new Date(t).toISOString().slice(0, 10);
}
