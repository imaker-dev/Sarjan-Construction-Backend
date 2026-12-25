// Pure validation/evaluation logic for inspection reports — no I/O.
// Unit-tested in isolation (test/unit/machinery/inspection-validation.test.ts).

import { createHash } from 'node:crypto';
import type { ChecklistItem } from '../health/types.js';
import type {
  AnswerValue,
  DamageObservationInput,
  DraftAnswer,
  DraftState,
  FuelObservationInput,
} from './types.js';

export class InspectionValidationError extends Error {
  constructor(
    public readonly field: string,
    message: string,
  ) {
    super(message);
    this.name = 'InspectionValidationError';
  }
}

function fail(field: string, message: string): never {
  throw new InspectionValidationError(field, message);
}

const DECIMAL_RE = /^[+-]?\d+(\.\d+)?$/;

export function assertDecimalString(value: string, field: string): void {
  if (!DECIMAL_RE.test(value)) fail(field, 'must be a decimal string — never a float');
  if (Number.parseFloat(value) < 0) fail(field, 'must be non-negative');
}

// ---------------------------------------------------------------------------
// Fuel observations — honesty rules: unknown is never zero; percentage never
// converts to litres without a verified capacity AND an explicit method note.
// No conversion is EVER computed by the system — these rules only govern what
// may be recorded.
// ---------------------------------------------------------------------------
export function validateFuelObservation(fuel: FuelObservationInput): void {
  const present = (v: unknown): v is string => v !== undefined && v !== null && v !== '';
  switch (fuel.method) {
    case 'LITRES':
      if (!present(fuel.litres)) fail('fuelObservation.litres', 'required for method LITRES');
      assertDecimalString(fuel.litres, 'fuelObservation.litres');
      if (present(fuel.percentage) || present(fuel.gaugeText)) {
        fail(
          'fuelObservation',
          'method LITRES forbids percentage/gaugeText — one method, one value',
        );
      }
      break;
    case 'PERCENTAGE': {
      if (!present(fuel.percentage))
        fail('fuelObservation.percentage', 'required for method PERCENTAGE');
      assertDecimalString(fuel.percentage, 'fuelObservation.percentage');
      const pct = Number.parseFloat(fuel.percentage);
      if (pct > 100) fail('fuelObservation.percentage', 'must be within 0-100');
      if (present(fuel.litres) || present(fuel.gaugeText)) {
        fail(
          'fuelObservation',
          'method PERCENTAGE forbids litres/gaugeText — never convert or mix',
        );
      }
      break;
    }
    case 'GAUGE_OBSERVATION':
      if (!present(fuel.gaugeText)) {
        fail('fuelObservation.gaugeText', 'required for method GAUGE_OBSERVATION (≤200 chars)');
      }
      if (fuel.gaugeText.length > 200) {
        fail('fuelObservation.gaugeText', 'must be at most 200 characters');
      }
      if (present(fuel.litres) || present(fuel.percentage)) {
        fail('fuelObservation', 'method GAUGE_OBSERVATION forbids numeric values');
      }
      break;
    case 'UNKNOWN':
    case 'NOT_APPLICABLE':
      if (present(fuel.litres) || present(fuel.percentage) || present(fuel.gaugeText)) {
        fail(
          'fuelObservation',
          `method ${fuel.method} carries no values — unknown is never zero, never an invented reading`,
        );
      }
      break;
    default:
      fail('fuelObservation.method', 'unknown fuel measurement method');
  }
  // Tank capacity may only be recorded when explicitly verified, with a
  // method note justifying the source. Never assumed from the register.
  if (present(fuel.tankCapacityLitres)) {
    assertDecimalString(fuel.tankCapacityLitres, 'fuelObservation.tankCapacityLitres');
    if (fuel.capacityVerified !== true) {
      fail(
        'fuelObservation.tankCapacityLitres',
        'may only be recorded when capacityVerified is true',
      );
    }
    if (!present(fuel.methodNote) || fuel.methodNote.length < 10) {
      fail(
        'fuelObservation.methodNote',
        'a justification (≥10 chars) is required when tank capacity is recorded',
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Answer validation against the pinned resolution items.
// ---------------------------------------------------------------------------
export interface AnswerIssue {
  itemKey: string;
  field: string;
  message: string;
}

function answerValueAllowed(item: ChecklistItem, value: AnswerValue): boolean {
  switch (item.responseType) {
    case 'PASS_FAIL':
      return (
        value === 'PASS' || value === 'FAIL' || value === 'NOT_APPLICABLE' || value === 'PENDING'
      );
    case 'PASS_FAIL_ATTENTION':
      return true; // all values possible
    case 'MEASUREMENT':
    case 'TEXT':
    case 'CHOICE':
      // measurement/text/choice items use measurementValue/text/choice; the
      // answer flag itself is a completion marker (PASS = recorded) or N/A.
      return value !== 'ATTENTION';
    default:
      return false;
  }
}

/** Validate one answer against its pinned item. Throws on hard violations. */
export function validateAnswer(item: ChecklistItem, answer: DraftAnswer): void {
  if (!answerValueAllowed(item, answer.answer)) {
    fail(
      `answers.${answer.itemKey}.answer`,
      `value ${answer.answer} is not valid for response type ${item.responseType}`,
    );
  }
  if (answer.answer === 'NOT_APPLICABLE') {
    if (!item.naAllowed) {
      fail(
        `answers.${answer.itemKey}`,
        'N/A is not permitted for this item — applicability does not allow it',
      );
    }
    if (!answer.naExplanation || answer.naExplanation.trim().length < 10) {
      fail(
        `answers.${answer.itemKey}.naExplanation`,
        'N/A requires an explanation of at least 10 characters',
      );
    }
  }
  if (item.responseType === 'MEASUREMENT' && answer.answer === 'PASS') {
    if (!answer.measurementValue || !DECIMAL_RE.test(answer.measurementValue)) {
      fail(
        `answers.${answer.itemKey}.measurementValue`,
        'a decimal-string measurement is required',
      );
    }
    if (!answer.measurementUnit) {
      fail(`answers.${answer.itemKey}.measurementUnit`, 'an explicit unit is required');
    }
    if (item.unit !== undefined && answer.measurementUnit !== item.unit) {
      fail(
        `answers.${answer.itemKey}.measurementUnit`,
        `must be '${item.unit}' — the unit configured on the item; conversions are never invented`,
      );
    }
  }
  if (
    item.responseType === 'TEXT' &&
    answer.answer === 'PASS' &&
    (!answer.text || answer.text.trim().length === 0)
  ) {
    fail(`answers.${answer.itemKey}.text`, 'text is required for a TEXT item');
  }
  if (
    item.responseType === 'CHOICE' &&
    answer.answer === 'PASS' &&
    (!answer.choice || !(item.choices ?? []).includes(answer.choice))
  ) {
    fail(`answers.${answer.itemKey}.choice`, 'must be one of the configured choices');
  }
  if (answer.answer === 'FAIL') {
    if (
      item.failRequires?.remarks === true &&
      (!answer.remarks || answer.remarks.trim().length === 0)
    ) {
      fail(`answers.${answer.itemKey}.remarks`, 'a failed item requires remarks');
    }
    const needPhotos = item.failRequires?.photos ?? 0;
    if (needPhotos > 0 && (answer.photoDocumentIds ?? []).length < needPhotos) {
      fail(
        `answers.${answer.itemKey}.photoDocumentIds`,
        `a failed item requires at least ${needPhotos} photo(s)`,
      );
    }
  }
}

export interface CriticalFinding {
  itemKey: string;
  answer: AnswerValue;
  severity: 'CRITICAL';
  holdEffect: 'ON_FAIL' | 'ON_ATTENTION' | 'SAFETY_HOLD';
}

/** Critical protective triggers in a full answer set. A finding exists when
 *  the answer matches the item's configured hold effect at CRITICAL severity. */
export function criticalFindings(
  items: { item: ChecklistItem }[],
  answers: Record<string, DraftAnswer>,
): CriticalFinding[] {
  const out: CriticalFinding[] = [];
  for (const { item } of items) {
    if (item.severity !== 'CRITICAL') continue;
    const a = answers[item.key];
    if (a === undefined) continue;
    if ((item.holdEffect === 'ON_FAIL' || (item.holdEffect as string) === 'SAFETY_HOLD') && a.answer === 'FAIL') {
      out.push({
        itemKey: item.key,
        answer: a.answer,
        severity: 'CRITICAL',
        holdEffect: item.holdEffect as 'ON_FAIL' | 'SAFETY_HOLD',
      });
    }
    if (item.holdEffect === 'ON_ATTENTION' && a.answer === 'ATTENTION') {
      out.push({
        itemKey: item.key,
        answer: a.answer,
        severity: 'CRITICAL',
        holdEffect: 'ON_ATTENTION',
      });
    }
  }
  return out;
}

/** Submission gate: every required item must have a non-PENDING answer. */
export function unansweredRequiredItems(
  items: { item: ChecklistItem; applicabilityState?: string }[],
  answers: Record<string, DraftAnswer>,
): string[] {
  const missing: string[] = [];
  for (const { item } of items) {
    if (!item.required) continue;
    const a = answers[item.key];
    if (a === undefined || a.answer === 'PENDING') missing.push(item.key);
  }
  return missing;
}

/** Overall result — computed, never client-supplied. Unevaluated measurements
 *  NEVER fabricate a PASS: an unevaluated measurement item answered as
 *  recorded forces PASS_WITH_ATTENTION at best, because the system cannot
 *  verify the value against any threshold. */
export function computeOverallResult(
  items: { item: ChecklistItem }[],
  answers: Record<string, DraftAnswer>,
): 'PASS' | 'PASS_WITH_ATTENTION' | 'FAIL' {
  let attention = false;
  for (const { item } of items) {
    const a = answers[item.key];
    if (a === undefined) continue;
    if (a.answer === 'FAIL') return 'FAIL';
    if (a.answer === 'ATTENTION') attention = true;
    if (item.responseType === 'MEASUREMENT' && a.answer === 'PASS') {
      // Measurements are never auto-verified passes: the checklist model
      // configures no evaluation thresholds, and unsupported thresholds are
      // never invented. A recorded measurement is an observation — the
      // reviewer judges it, and the report can be PASS_WITH_ATTENTION at best.
      attention = true;
    }
  }
  return attention ? 'PASS_WITH_ATTENTION' : 'PASS';
}

/** Unevaluated-measurement markers surfaced to the reviewer. */
export function unevaluatedMeasurements(
  items: { item: ChecklistItem }[],
  answers: Record<string, DraftAnswer>,
): string[] {
  const out: string[] = [];
  for (const { item } of items) {
    const a = answers[item.key];
    if (a?.answer !== 'PASS') continue;
    if (item.responseType === 'MEASUREMENT') out.push(item.key);
  }
  return out;
}

const OBSERVATION_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,59}$/;

export function validateDamageObservation(obs: DamageObservationInput, index: number): void {
  if (obs.observationKey !== undefined && obs.observationKey !== null) {
    if (!OBSERVATION_KEY_RE.test(obs.observationKey)) {
      fail(
        `damageObservations[${index}].observationKey`,
        'must be 1-60 chars of letters/digits/dash/underscore — a stable client or server identity',
      );
    }
  }
  if (!obs.description || obs.description.trim().length < 5) {
    fail(`damageObservations[${index}].description`, 'required (≥5 chars)');
  }
  if (obs.description.length > 2000)
    fail(`damageObservations[${index}].description`, '≤2000 chars');
  if (
    obs.immediateAction !== undefined &&
    obs.immediateAction !== null &&
    obs.immediateAction.length > 1000
  ) {
    fail(`damageObservations[${index}].immediateAction`, '≤1000 chars');
  }
}

/** Reject duplicate observation identities inside one batch — two distinct
 *  observations sharing a key would be indistinguishable forever. */
export function assertDistinctObservationKeys(observations: DamageObservationInput[]): void {
  const seen = new Set<string>();
  for (const [i, obs] of observations.entries()) {
    if (obs.observationKey === undefined || obs.observationKey === null) continue;
    if (seen.has(obs.observationKey)) {
      fail(
        `damageObservations[${i}].observationKey`,
        `duplicate observation identity '${obs.observationKey}' in one batch — distinct observations need distinct keys`,
      );
    }
    seen.add(obs.observationKey);
  }
}

/** Merge incoming answer batches into draft state. Offline-conflict rule:
 *  an answer written by ANOTHER inspector is never silently overwritten —
 *  the stale conflicting edit is rejected and must be consciously redone. */
export function mergeDraftAnswers(
  existing: Record<string, DraftAnswer>,
  incoming: DraftAnswer[],
  employeeId: string,
  nowIso: string,
  adoptItemKeys: string[] = [],
): { merged: Record<string, DraftAnswer>; conflicts: string[]; adopted: string[] } {
  const merged = { ...existing };
  const conflicts: string[] = [];
  const adopted: string[] = [];
  const adoptSet = new Set(adoptItemKeys);
  for (const inc of incoming) {
    const prior = merged[inc.itemKey];
    if (prior !== undefined && prior.answeredByEmployeeId !== employeeId) {
      if (answersEqual(prior, inc)) continue; // identical re-save is harmless
      if (adoptSet.has(inc.itemKey)) {
        // Conscious adoption/correction: responsibility transfers to the
        // current inspector; the original author is preserved on the answer
        // and remains a contributor forever.
        merged[inc.itemKey] = {
          ...inc,
          answeredByEmployeeId: employeeId,
          adoptedFromEmployeeId: prior.answeredByEmployeeId,
          serverRecordedAt: nowIso,
        };
        adopted.push(inc.itemKey);
        continue;
      }
      conflicts.push(inc.itemKey);
      continue;
    }
    merged[inc.itemKey] = {
      ...inc,
      answeredByEmployeeId: employeeId,
      serverRecordedAt: nowIso,
    };
  }
  return { merged, conflicts, adopted };
}

/** Accumulate the never-shrinking contributor registry — anyone who ever
 *  supplied an answer stays in the self-review prohibition, including
 *  original authors whose answers were later adopted/corrected. */
export function mergeContributorRegistry(
  existing: string[] | undefined,
  answers: Record<string, DraftAnswer>,
): string[] {
  const set = new Set(existing ?? []);
  for (const a of Object.values(answers)) {
    set.add(a.answeredByEmployeeId);
    if (a.adoptedFromEmployeeId !== undefined && a.adoptedFromEmployeeId !== null) {
      set.add(a.adoptedFromEmployeeId);
    }
  }
  return [...set];
}

function answersEqual(a: DraftAnswer, b: DraftAnswer): boolean {
  return (
    a.answer === b.answer &&
    (a.measurementValue ?? null) === (b.measurementValue ?? null) &&
    (a.measurementUnit ?? null) === (b.measurementUnit ?? null) &&
    (a.text ?? null) === (b.text ?? null) &&
    (a.choice ?? null) === (b.choice ?? null) &&
    (a.remarks ?? null) === (b.remarks ?? null) &&
    (a.naExplanation ?? null) === (b.naExplanation ?? null) &&
    JSON.stringify([...(a.photoDocumentIds ?? [])].sort()) ===
      JSON.stringify([...(b.photoDocumentIds ?? [])].sort())
  );
}

/** Stable dedup identity for a critical finding — identical across draft
 *  saves, submission, and resubmission of the same report+item. */
export function findingKeyForReportItem(reportId: string, itemKey: string): string {
  return `report:${reportId}:item:${itemKey}`;
}

export function findingKeyForDamage(damageReportId: string): string {
  return `damage:${damageReportId}`;
}

/** Stable defect-materialization identity for a draft damage observation.
 *  Keyed by report + observation identity only — never array position,
 *  never revision — so editing, reordering, retries, return, and
 *  resubmission never duplicate the defect, while a genuinely new
 *  occurrence (new observationKey) remains distinguishable. */
export function observationDefectKey(reportId: string, observationKey: string): string {
  return `obs-${createHash('sha256')
    .update(`${reportId}:${observationKey}`)
    .digest('hex')
    .slice(0, 60)}`;
}

/** Empty draft state factory. */
export function emptyDraft(): DraftState {
  return { answers: {} };
}
