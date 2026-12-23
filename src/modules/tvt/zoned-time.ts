import { DomainValidationError } from '../../common/errors/app-error.js';
import { parseTimeToMinutes } from '../attendance/tvt-reminder.js';
import {
  classifyLocalTime,
  localDateFor,
  nextLocalDate,
  parseLocalDate,
  ZonedTimeError,
} from '../../common/zoned-time.js';

export { localDateFor, nextLocalDate };

// TVT strict semantics — UNCHANGED behavior, now backed by the shared probing
// core in src/common/zoned-time.ts. Nonexistent local times (spring-forward
// gap) and ambiguous local times (fall-back overlap) are validation errors:
// the requested instant is never silently shifted. Error codes, messages, and
// validation ordering are identical to the pre-extraction implementation.

/**
 * Resolve a site-local date + HH:mm to the exact UTC instant in `timeZone`.
 * Throws TVT_VALIDATION_ERROR when the local time does not exist (DST gap)
 * or matches two instants (DST fold) — callers decide, we never guess.
 */
export function localDateTimeToUtc(date: string, hhmm: string, timeZone: string): Date {
  // Validation order preserved exactly: timezone first, then date shape, then
  // calendar validity, then time format — matching the original implementation.
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone });
  } catch {
    throw new DomainValidationError('TVT_VALIDATION_ERROR', `timezone: not a valid IANA time zone`);
  }
  try {
    parseLocalDate(date); // shape + calendar validity — same messages as before
  } catch (err) {
    if (err instanceof ZonedTimeError) {
      throw new DomainValidationError('TVT_VALIDATION_ERROR', err.message);
    }
    throw err;
  }
  const minutes = parseTimeToMinutes(hhmm); // throws its own TVT error verbatim
  const match = classifyLocalTime(date, minutes, timeZone);
  if (match.kind === 'EXACT') return match.instant;
  if (match.kind === 'GAP') {
    throw new DomainValidationError(
      'TVT_VALIDATION_ERROR',
      `time: ${date} ${hhmm} does not exist in ${timeZone} (timezone transition gap)`,
    );
  }
  throw new DomainValidationError(
    'TVT_VALIDATION_ERROR',
    `time: ${date} ${hhmm} is ambiguous in ${timeZone} (timezone transition overlap)`,
  );
}
