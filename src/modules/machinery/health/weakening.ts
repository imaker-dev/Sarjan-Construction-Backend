import type { ChecklistItem } from './types.js';

/**
 * Checklist-weakening analysis. A change is weakening when it reduces the
 * protective strength of critical or verified-mandatory content through ANY
 * configuration path — revision edits, REMOVE/MODIFY overrides, overlay
 * replacement at a more specific scope, or recurrence/binding changes.
 *
 * Weakening dimensions:
 *   - severity lowered (CRITICAL > MAJOR > MINOR > ADVISORY)
 *   - hold effect removed or softened (ON_FAIL/ON_ATTENTION → NONE)
 *   - required item made optional
 *   - NOT_APPLICABLE newly permitted where prohibited
 *   - failure evidence requirements reduced (remarks/photos)
 *   - inspector competency lowered
 *   - verified requirement status dropped
 *   - item removed outright
 *   - mandatory recurrence interval extended
 *
 * Internal review NEVER waives an applicable legal requirement — the review
 * record is an auditable company decision, nothing more.
 */

const SEVERITY_RANK: Record<string, number> = {
  INFO: 0,
  ADVISORY: 0,
  LOW: 1,
  MINOR: 1,
  MEDIUM: 2,
  MAJOR: 2,
  HIGH: 3,
  CRITICAL: 3,
};
const HOLD_RANK: Record<string, number> = {
  NONE: 0,
  ON_ATTENTION: 1,
  ON_FAIL: 2,
  SAFETY_HOLD: 3,
};
const COMPETENCY_RANK: Record<string, number> = {
  OPERATOR: 0,
  TRAINED_INSPECTOR: 1,
  MACHINE_SUPERVISOR: 1,
  COMPETENT_PERSON: 2,
  COMPETENT_PERSON_EXTERNAL: 2,
  MANUFACTURER_TECHNICIAN: 3,
};

export interface WeakeningFinding {
  itemKey: string;
  kind:
    | 'ITEM_REMOVED'
    | 'SEVERITY_LOWERED'
    | 'HOLD_EFFECT_WEAKENED'
    | 'REQUIRED_MADE_OPTIONAL'
    | 'NA_NEWLY_PERMITTED'
    | 'EVIDENCE_REQUIREMENT_REDUCED'
    | 'COMPETENCY_LOWERED'
    | 'VERIFIED_STATUS_DROPPED'
    | 'INTERVAL_EXTENDED'
    | 'INTERVAL_REMOVED'
    | 'RECURRENCE_CLEARED'
    | 'TRIGGER_REMOVED'
    | 'AGE_BAND_WEAKENED'
    | 'APPLICABILITY_NARROWED'
    | 'EFFECTIVE_WINDOW_NARROWED'
    | 'BINDING_PRIORITY_CHANGED';
  detail: string;
  statutoryImpact: boolean;
}

function isStatutory(item: ChecklistItem): boolean {
  return item.legalStanding === 'statutory' || item.status === 'REVIEWED_REQUIREMENT';
}

/** Compare two versions of one item; null `after` means removal. */
export function compareItems(
  before: ChecklistItem,
  after: ChecklistItem | null,
): WeakeningFinding[] {
  const findings: WeakeningFinding[] = [];
  const statutory = isStatutory(before);
  if (after === null) {
    if (before.severity === 'CRITICAL' || before.required || statutory) {
      findings.push({
        itemKey: before.key,
        kind: 'ITEM_REMOVED',
        detail: `critical/required item '${before.key}' removed`,
        statutoryImpact: statutory,
      });
    }
    return findings;
  }
  if ((SEVERITY_RANK[after.severity] ?? 0) < (SEVERITY_RANK[before.severity] ?? 0)) {
    findings.push({
      itemKey: before.key,
      kind: 'SEVERITY_LOWERED',
      detail: `severity ${before.severity} → ${after.severity}`,
      statutoryImpact: statutory,
    });
  }
  if ((HOLD_RANK[after.holdEffect] ?? 0) < (HOLD_RANK[before.holdEffect] ?? 0)) {
    findings.push({
      itemKey: before.key,
      kind: 'HOLD_EFFECT_WEAKENED',
      detail: `hold effect ${before.holdEffect} → ${after.holdEffect}`,
      statutoryImpact: statutory,
    });
  }
  if (before.required && !after.required) {
    findings.push({
      itemKey: before.key,
      kind: 'REQUIRED_MADE_OPTIONAL',
      detail: 'required item made optional',
      statutoryImpact: statutory,
    });
  }
  if (!before.naAllowed && after.naAllowed) {
    findings.push({
      itemKey: before.key,
      kind: 'NA_NEWLY_PERMITTED',
      detail: 'NOT_APPLICABLE newly permitted',
      statutoryImpact: statutory,
    });
  }
  const beforePhotos = before.failRequires?.photos ?? 0;
  const afterPhotos = after.failRequires?.photos ?? 0;
  const beforeRemarks = before.failRequires?.remarks === true;
  const afterRemarks = after.failRequires?.remarks === true;
  if (afterPhotos < beforePhotos || (beforeRemarks && !afterRemarks)) {
    findings.push({
      itemKey: before.key,
      kind: 'EVIDENCE_REQUIREMENT_REDUCED',
      detail: `failure evidence requirement reduced (photos ${beforePhotos}→${afterPhotos}, remarks ${beforeRemarks}→${afterRemarks})`,
      statutoryImpact: statutory,
    });
  }
  if ((COMPETENCY_RANK[after.competency] ?? 0) < (COMPETENCY_RANK[before.competency] ?? 0)) {
    findings.push({
      itemKey: before.key,
      kind: 'COMPETENCY_LOWERED',
      detail: `competency ${before.competency} → ${after.competency}`,
      statutoryImpact: statutory,
    });
  }
  // Applicability narrowing: the item newly excludes machines it used to
  //  cover. Conservative detection — added constraint dimensions or a
  //  narrowed machine-type list are weakening; broadening never is.
  if (applicabilityNarrowed(before.applicability, after.applicability)) {
    findings.push({
      itemKey: before.key,
      kind: 'APPLICABILITY_NARROWED',
      detail: 'item applicability narrowed — machines previously covered are no longer checked',
      statutoryImpact: statutory,
    });
  }
  if (before.status === 'REVIEWED_REQUIREMENT' && after.status !== 'REVIEWED_REQUIREMENT') {
    findings.push({
      itemKey: before.key,
      kind: 'VERIFIED_STATUS_DROPPED',
      detail: 'verified-requirement status dropped',
      statutoryImpact: true,
    });
  }
  return findings;
}

/** Whole-revision comparison keyed by stable item key. */
export function analyzeRevisionWeakening(
  beforeItems: ChecklistItem[],
  afterItems: ChecklistItem[],
): WeakeningFinding[] {
  const afterByKey = new Map(afterItems.map((i) => [i.key, i]));
  const findings: WeakeningFinding[] = [];
  for (const before of beforeItems) {
    findings.push(...compareItems(before, afterByKey.get(before.key) ?? null));
  }
  return findings;
}

/** Recurrence weakening: longer intervals = weaker protection. Compares
 *  intervalDays/intervalHours whichever the recurrence uses; age bands are
 *  compared band-wise. Returns null when no extension detected. */
export function analyzeRecurrenceWeakening(
  before: unknown,
  after: unknown,
): WeakeningFinding | null {
  if (before == null || after == null) return null;
  const b = before as {
    intervalDays?: number;
    intervalHours?: number;
    ageBands?: { intervalDays?: number; intervalHours?: number }[];
  };
  const a = after as {
    intervalDays?: number;
    intervalHours?: number;
    ageBands?: { intervalDays?: number; intervalHours?: number }[];
  };
  const extended = (x?: number, y?: number) => x !== undefined && y !== undefined && y > x;
  if (extended(b.intervalDays, a.intervalDays) || extended(b.intervalHours, a.intervalHours)) {
    return {
      itemKey: '(recurrence)',
      kind: 'INTERVAL_EXTENDED',
      detail: `mandatory interval extended (days ${b.intervalDays ?? '-'}→${a.intervalDays ?? '-'}, hours ${b.intervalHours ?? '-'}→${a.intervalHours ?? '-'})`,
      statutoryImpact: false,
    };
  }
  if (Array.isArray(b.ageBands) && Array.isArray(a.ageBands)) {
    for (let i = 0; i < Math.min(b.ageBands.length, a.ageBands.length); i++) {
      const bb = b.ageBands[i];
      const aa = a.ageBands[i];
      if (
        bb &&
        aa &&
        (extended(bb.intervalDays, aa.intervalDays) || extended(bb.intervalHours, aa.intervalHours))
      ) {
        return {
          itemKey: '(recurrence)',
          kind: 'INTERVAL_EXTENDED',
          detail: `age-band ${i} interval extended`,
          statutoryImpact: false,
        };
      }
    }
  }
  return null;
}

/** Conservative applicability-narrowing detection. Returns true when the
 *  'after' constraint excludes machines the 'before' constraint covered:
 *  new constraint dimensions added, or the machine-type list intersected
 *  down. Missing/undefined before-constraints mean universal coverage —
 *  any constraint appearing afterwards is narrowing. */
export function applicabilityNarrowed(
  before: ChecklistItem['applicability'],
  after: ChecklistItem['applicability'],
): boolean {
  if (after == null) return false;
  if (before == null) return true; // universal → constrained
  if (before.machineTypes == null && after.machineTypes != null && after.machineTypes.length > 0)
    return true;
  if (
    before.machineTypes != null &&
    after.machineTypes != null &&
    after.machineTypes.length < before.machineTypes.length
  ) {
    return true;
  }
  if (before.engineRequired !== true && after.engineRequired === true) return true;
  if (before.meterRequired !== true && after.meterRequired === true) return true;
  return false;
}

export interface RecurrenceShape {
  intervalDays?: number | undefined;
  intervalHours?: number | undefined;
  triggers?: string[] | undefined;
  ageBands?:
    | {
        upToHours?: number | undefined;
        upToDays?: number | undefined;
        intervalDays?: number | undefined;
        intervalHours?: number | undefined;
      }[]
    | undefined;
}

const SUPPORTED_TRIGGERS = [
  'ENGINE_HOURS',
  'CALENDAR',
  'KILOMETERS',
  'COMMISSIONING',
  'REPAIR_COMPLETED',
  'RELOCATION',
] as const;

/** Bounded recurrence validation — replaces free-form/unknown input.
 *  Units restricted, intervals positive integers, triggers from the
 *  supported set, age bands ordered and non-overlapping, contradictory
 *  combinations rejected. Returns an error string or null when valid. */
export function validateRecurrence(input: unknown): string | null {
  if (input == null) return null;
  if (typeof input !== 'object' || Array.isArray(input)) return 'recurrence must be an object';
  const r = input as Record<string, unknown>;
  const allowed = new Set(['intervalDays', 'intervalHours', 'triggers', 'ageBands']);
  for (const k of Object.keys(r)) {
    if (!allowed.has(k)) return `unsupported recurrence field '${k}'`;
  }
  const positiveInt = (v: unknown): v is number =>
    typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 100000;
  if (r.intervalDays !== undefined && !positiveInt(r.intervalDays))
    return 'intervalDays must be a positive integer ≤ 100000';
  if (r.intervalHours !== undefined && !positiveInt(r.intervalHours))
    return 'intervalHours must be a positive integer ≤ 100000';
  if (r.intervalDays !== undefined && r.intervalHours !== undefined) {
    return 'intervalDays and intervalHours are contradictory — use one primary interval';
  }
  if (r.triggers !== undefined) {
    if (!Array.isArray(r.triggers) || r.triggers.length === 0 || r.triggers.length > 6)
      return 'triggers must be a non-empty array of at most 6';
    for (const t of r.triggers) {
      if (typeof t !== 'string' || !(SUPPORTED_TRIGGERS as readonly string[]).includes(t)) {
        return `unsupported trigger '${String(t)}'`;
      }
    }
    if (new Set(r.triggers).size !== r.triggers.length) return 'duplicate triggers';
  }
  if (r.ageBands !== undefined) {
    if (!Array.isArray(r.ageBands) || r.ageBands.length === 0 || r.ageBands.length > 8)
      return 'ageBands must be 1–8 bands';
    let prevBound = -1;
    let bandUnit: 'hours' | 'days' | null = null;
    for (const [i, raw] of r.ageBands.entries()) {
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
        return `ageBands[${i}] must be an object`;
      const band = raw as Record<string, unknown>;
      const bandAllowed = new Set(['upToHours', 'upToDays', 'intervalDays', 'intervalHours']);
      for (const k of Object.keys(band)) {
        if (!bandAllowed.has(k)) return `unsupported ageBands[${i}] field '${k}'`;
      }
      const hasHours = band.upToHours !== undefined;
      const hasDays = band.upToDays !== undefined;
      if (hasHours && hasDays) return `ageBands[${i}] mixes hour and day bounds`;
      if (!hasHours && !hasDays)
        return `ageBands[${i}] needs an upper bound (upToHours or upToDays)`;
      const bound: unknown = band.upToHours ?? band.upToDays;
      if (!positiveInt(bound)) return `ageBands[${i}] bound must be a positive integer`;
      const unit = hasHours ? 'hours' : 'days';
      bandUnit ??= unit;
      if (unit !== bandUnit) return 'age bands must use one consistent bound unit';
      if (bound <= prevBound)
        return `ageBands must be strictly ordered — band ${i} overlaps or regresses`;
      prevBound = bound;
      if (band.intervalDays === undefined && band.intervalHours === undefined) {
        return `ageBands[${i}] needs an interval`;
      }
      if (band.intervalDays !== undefined && !positiveInt(band.intervalDays))
        return `ageBands[${i}].intervalDays must be a positive integer`;
      if (band.intervalHours !== undefined && !positiveInt(band.intervalHours))
        return `ageBands[${i}].intervalHours must be a positive integer`;
      if (band.intervalDays !== undefined && band.intervalHours !== undefined) {
        return `ageBands[${i}] mixes day and hour intervals`;
      }
    }
  }
  if (r.intervalDays === undefined && r.intervalHours === undefined && r.ageBands === undefined) {
    return 'recurrence needs an interval or age bands — an empty recurrence is meaningless';
  }
  return null;
}

/** Full recurrence weakening analysis — baseline vs proposed. Detects:
 *  interval increases, interval removal, recurrence cleared to null,
 *  trigger removal, age-band weakening (extensions, dropped bands, coverage
 *  gaps). The baseline is the actual published configuration; `after` is
 *  the proposed draft. Never a self-comparison. */
export function analyzeRecurrenceWeakeningFull(
  before: unknown,
  after: unknown,
): WeakeningFinding[] {
  const findings: WeakeningFinding[] = [];
  if (before == null) return findings; // no baseline recurrence — nothing to weaken
  if (after == null) {
    findings.push({
      itemKey: '(recurrence)',
      kind: 'RECURRENCE_CLEARED',
      detail: 'mandatory recurrence cleared entirely — the check stops recurring',
      statutoryImpact: false,
    });
    return findings;
  }
  const b = before as RecurrenceShape;
  const a = after as RecurrenceShape;
  const extended = (x?: number, y?: number) => x !== undefined && y !== undefined && y > x;
  // interval removal: present in baseline, absent in proposal
  if (b.intervalDays !== undefined && a.intervalDays === undefined && a.ageBands === undefined) {
    findings.push({
      itemKey: '(recurrence)',
      kind: 'INTERVAL_REMOVED',
      detail: `day-based interval ${b.intervalDays} removed without replacement`,
      statutoryImpact: false,
    });
  }
  if (b.intervalHours !== undefined && a.intervalHours === undefined && a.ageBands === undefined) {
    findings.push({
      itemKey: '(recurrence)',
      kind: 'INTERVAL_REMOVED',
      detail: `hour-based interval ${b.intervalHours} removed without replacement`,
      statutoryImpact: false,
    });
  }
  if (extended(b.intervalDays, a.intervalDays) || extended(b.intervalHours, a.intervalHours)) {
    findings.push({
      itemKey: '(recurrence)',
      kind: 'INTERVAL_EXTENDED',
      detail: `mandatory interval extended (days ${b.intervalDays ?? '-'}→${a.intervalDays ?? '-'}, hours ${b.intervalHours ?? '-'}→${a.intervalHours ?? '-'})`,
      statutoryImpact: false,
    });
  }
  // trigger removal
  if (Array.isArray(b.triggers) && b.triggers.length > 0) {
    const afterTriggers = new Set(Array.isArray(a.triggers) ? a.triggers : []);
    const removed = b.triggers.filter((t) => !afterTriggers.has(t));
    if (removed.length > 0) {
      findings.push({
        itemKey: '(recurrence)',
        kind: 'TRIGGER_REMOVED',
        detail: `recurrence triggers removed: ${removed.join(', ')}`,
        statutoryImpact: false,
      });
    }
  }
  // age bands: count reduction creates a coverage gap; band-wise extension
  // is weakening. Bands are positionally ordered by design.
  if (Array.isArray(b.ageBands) && b.ageBands.length > 0) {
    const aBands = Array.isArray(a.ageBands) ? a.ageBands : [];
    if (aBands.length < b.ageBands.length) {
      findings.push({
        itemKey: '(recurrence)',
        kind: 'AGE_BAND_WEAKENED',
        detail: `age-band coverage reduced: ${b.ageBands.length} bands → ${aBands.length} — older equipment loses its mandatory interval`,
        statutoryImpact: false,
      });
    }
    for (let i = 0; i < Math.min(b.ageBands.length, aBands.length); i++) {
      const bb = b.ageBands[i];
      const aa = aBands[i];
      if (!bb || !aa) continue;
      if (
        extended(bb.intervalDays, aa.intervalDays) ||
        extended(bb.intervalHours, aa.intervalHours)
      ) {
        findings.push({
          itemKey: '(recurrence)',
          kind: 'AGE_BAND_WEAKENED',
          detail: `age-band ${i} interval extended (days ${bb.intervalDays ?? '-'}→${aa.intervalDays ?? '-'}, hours ${bb.intervalHours ?? '-'}→${aa.intervalHours ?? '-'})`,
          statutoryImpact: false,
        });
      }
    }
  }
  return findings;
}

/** Effective-window weakening: narrowing the published coverage window.
 *  `before`/`after` are [from, to] ISO-or-null pairs. */
export function analyzeEffectiveWindowWeakening(
  before: { from: string | null; to: string | null },
  after: { from: string | null; to: string | null },
): WeakeningFinding[] {
  const findings: WeakeningFinding[] = [];
  const fromNarrowed = after.from !== null && (before.from === null || after.from > before.from);
  const toNarrowed =
    before.to === null && after.to !== null
      ? true
      : before.to !== null && after.to !== null && after.to < before.to;
  if (fromNarrowed || toNarrowed) {
    findings.push({
      itemKey: '(effective-window)',
      kind: 'EFFECTIVE_WINDOW_NARROWED',
      detail: `effective window narrowed (from ${before.from ?? '-∞'}→${after.from ?? '-∞'}, to ${before.to ?? '+∞'}→${after.to ?? '+∞'}) — coverage is reduced for machines outside the new window`,
      statutoryImpact: false,
    });
  }
  return findings;
}

/** Does an override action weaken the targeted item? REMOVE of a critical or
 *  required item and any MODIFY producing weakening findings are critical-review
 *  class. ADD is never weakening. */
export function classifyOverride(
  action: 'ADD' | 'REMOVE' | 'MODIFY',
  targetItem: ChecklistItem | null,
  modification: ChecklistItem | null,
): { criticalityClass: 'STANDARD' | 'CRITICAL_REVIEW'; findings: WeakeningFinding[] } {
  // ADD against a key that already exists in the applicable configuration is
  // a REPLACEMENT in disguise — resolution lets the override content win, so
  // it must be compared against the baseline item exactly like a MODIFY.
  if (action === 'ADD' && targetItem === null)
    return { criticalityClass: 'STANDARD', findings: [] };
  if (targetItem === null) return { criticalityClass: 'STANDARD', findings: [] };
  const findings =
    action === 'REMOVE' ? compareItems(targetItem, null) : compareItems(targetItem, modification);
  return {
    criticalityClass: findings.length > 0 ? 'CRITICAL_REVIEW' : 'STANDARD',
    findings,
  };
}
