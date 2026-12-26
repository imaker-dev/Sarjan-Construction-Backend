// Machine Work Evidence M6 — evidence policy resolution, pinning, and
// submission validation. The policy template lives on
// MachineBookingSettings.workEvidencePolicyJson (company-configured
// strictness); at booking acceptance the effective policy is RESOLVED
// against the machine's meter/applicability facts and pinned verbatim on
// the allocation — later settings or machine edits never retroactively
// change what an in-flight job must produce.
//
// Fail-closed rules:
//   - A malformed configured template fails acceptance closed (never
//     silently ignored).
//   - Every mandatory evidence item missing at submission blocks the
//     submission with a precise problem list.
//   - Unknown is not zero: a fuel observation requires an explicit
//     measurement method; VISUAL_PERCENT is an estimate, never litres.

import { fail } from './validation.js';

export interface EvidencePolicySection {
  sitePhotosMin: number;
  conditionPhotosMin: number;
  hourMeterRequired: boolean;
  hourMeterPhotoRequired: boolean;
  odometerRequired: boolean;
  odometerPhotoRequired: boolean;
  engineOilRequired: boolean;
  hydraulicOilRequired: boolean;
  coolantRequired: boolean;
  fuelRequired: boolean;
}

export interface CompletionPolicySection extends EvidencePolicySection {
  finishedPhotosMin: number;
  workDescriptionRequired: boolean;
}

export interface PinnedEvidencePolicy {
  version: 1;
  preWork: EvidencePolicySection;
  completion: CompletionPolicySection;
}

export const FUEL_METHODS = ['VISUAL_PERCENT', 'GAUGE', 'MEASURED_LITRES'] as const;
export type FuelMethod = (typeof FUEL_METHODS)[number];

const DEFAULT_POLICY: PinnedEvidencePolicy = {
  version: 1,
  preWork: {
    sitePhotosMin: 1,
    conditionPhotosMin: 2,
    hourMeterRequired: true,
    hourMeterPhotoRequired: true,
    odometerRequired: true,
    odometerPhotoRequired: true,
    engineOilRequired: false,
    hydraulicOilRequired: false,
    coolantRequired: false,
    fuelRequired: false,
  },
  completion: {
    sitePhotosMin: 0,
    conditionPhotosMin: 0,
    finishedPhotosMin: 2,
    hourMeterRequired: true,
    hourMeterPhotoRequired: true,
    odometerRequired: true,
    odometerPhotoRequired: true,
    engineOilRequired: false,
    hydraulicOilRequired: false,
    coolantRequired: false,
    fuelRequired: false,
    workDescriptionRequired: true,
  },
};

interface MachineApplicability {
  hasHourMeter: boolean;
  hasOdometer: boolean;
}

function boolOverride(v: unknown): boolean | undefined {
  return typeof v === 'boolean' ? v : undefined;
}
function intOverride(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 50 ? v : undefined;
}

function mergeSection<T extends EvidencePolicySection>(
  base: T,
  override: Record<string, unknown> | undefined,
  applicability: MachineApplicability,
): T {
  const out = { ...base };
  if (override !== undefined) {
    for (const key of [
      'hourMeterRequired', 'hourMeterPhotoRequired', 'odometerRequired', 'odometerPhotoRequired',
      'engineOilRequired', 'hydraulicOilRequired', 'coolantRequired', 'fuelRequired',
    ] as const) {
      const v = boolOverride(override[key]);
      if (v !== undefined) (out as Record<string, unknown>)[key] = v;
    }
    for (const key of ['sitePhotosMin', 'conditionPhotosMin', 'finishedPhotosMin'] as const) {
      const v = intOverride(override[key]);
      if (v !== undefined) (out as Record<string, unknown>)[key] = v;
    }
  }
  // Machine applicability is a hard ceiling: a machine without an hour
  // meter can never require hour-meter evidence. The inverse is NOT true —
  // a machine WITH a meter can relax the requirement only through explicit
  // configuration (already applied above).
  if (!applicability.hasHourMeter) {
    out.hourMeterRequired = false;
    out.hourMeterPhotoRequired = false;
  }
  if (!applicability.hasOdometer) {
    out.odometerRequired = false;
    out.odometerPhotoRequired = false;
  }
  // A photo of the meter implies the reading itself.
  if (out.hourMeterPhotoRequired) out.hourMeterRequired = true;
  if (out.odometerPhotoRequired) out.odometerRequired = true;
  return out;
}

/** Resolve the effective policy for one machine at acceptance time. A
 *  malformed template fails closed — acceptance must not proceed with an
 *  unknowable evidence contract. */
export function resolveEvidencePolicy(
  templateJson: unknown,
  applicability: MachineApplicability,
): PinnedEvidencePolicy {
  let template: Record<string, unknown> = {};
  if (templateJson !== null && templateJson !== undefined) {
    if (typeof templateJson !== 'object' || Array.isArray(templateJson)) {
      fail('workEvidencePolicy', 'the configured evidence policy template is malformed — fix booking settings before accepting work-evidence bookings');
    }
    template = templateJson as Record<string, unknown>;
  }
  const pre = template.preWork !== undefined
    ? (typeof template.preWork === 'object' && template.preWork !== null && !Array.isArray(template.preWork)
        ? template.preWork as Record<string, unknown>
        : fail('workEvidencePolicy', 'preWork section is malformed'))
    : undefined;
  const comp = template.completion !== undefined
    ? (typeof template.completion === 'object' && template.completion !== null && !Array.isArray(template.completion)
        ? template.completion as Record<string, unknown>
        : fail('workEvidencePolicy', 'completion section is malformed'))
    : undefined;
  return {
    version: 1,
    preWork: mergeSection({ ...DEFAULT_POLICY.preWork }, pre, applicability),
    completion: mergeSection({ ...DEFAULT_POLICY.completion }, comp, applicability),
  };
}

// ---------------------------------------------------------------------------
// Submission validation — the pinned policy applied to one revision payload.
// ---------------------------------------------------------------------------

export interface RevisionEvidenceShape {
  sitePhotos: unknown[];
  conditionPhotos: unknown[];
  hourMeterReading: string | null;
  hourMeterPhotoDocumentId: string | null;
  odometerReading: string | null;
  odometerPhotoDocumentId: string | null;
  engineOilObservation: unknown;
  hydraulicOilObservation: unknown;
  coolantObservation: unknown;
  fuelObservation: { method?: string | undefined } | null;
  workDescription?: string | null;
  completionState?: string | null;
}

/** Validate one submission against the pinned section. Returns the problem
 *  list — empty means submittable. NO_WORK completions relax the meter and
 *  finished-photo requirements: an unused machine cannot produce usage
 *  evidence, and trapping it behind an impossible report is exactly the
 *  failure mode the no-work path exists to prevent. */
export function validateSubmissionAgainstPolicy(
  section: EvidencePolicySection | CompletionPolicySection,
  shape: RevisionEvidenceShape,
  opts: { kind: 'PRE_WORK' | 'COMPLETION'; noWork?: boolean },
): string[] {
  const problems: string[] = [];
  const relaxed = opts.kind === 'COMPLETION' && opts.noWork === true;
  const eff: EvidencePolicySection | CompletionPolicySection = relaxed
    ? {
        ...section,
        hourMeterRequired: false,
        hourMeterPhotoRequired: false,
        odometerRequired: false,
        odometerPhotoRequired: false,
        ...('finishedPhotosMin' in section ? { finishedPhotosMin: Math.min(section.finishedPhotosMin, 1) } : {}),
      }
    : section;

  if (shape.sitePhotos.length < eff.sitePhotosMin) {
    problems.push(`sitePhotos: at least ${eff.sitePhotosMin} site/work-area photo(s) required`);
  }
  // COMPLETION finished-site photographs share the sitePhotos field of the
  // revision — the pinned section's finishedPhotosMin applies to it there.
  const finishedMin = (eff as Partial<CompletionPolicySection>).finishedPhotosMin;
  if (opts.kind === 'COMPLETION' && typeof finishedMin === 'number' && shape.sitePhotos.length < finishedMin) {
    problems.push(`sitePhotos: at least ${finishedMin} finished-site photo(s) required`);
  }
  if (shape.conditionPhotos.length < eff.conditionPhotosMin) {
    problems.push(`conditionPhotos: at least ${eff.conditionPhotosMin} machine-condition photo(s) required`);
  }
  if (eff.hourMeterRequired && shape.hourMeterReading === null) {
    problems.push('hourMeterReading: required for this machine');
  }
  if (eff.hourMeterPhotoRequired && shape.hourMeterReading !== null && shape.hourMeterPhotoDocumentId === null) {
    problems.push('hourMeterPhotoDocumentId: a photograph of the hour-meter reading is required');
  }
  if (eff.odometerRequired && shape.odometerReading === null) {
    problems.push('odometerReading: required for this machine');
  }
  if (eff.odometerPhotoRequired && shape.odometerReading !== null && shape.odometerPhotoDocumentId === null) {
    problems.push('odometerPhotoDocumentId: a photograph of the odometer reading is required');
  }
  if (eff.engineOilRequired && shape.engineOilObservation === null) {
    problems.push('engineOilObservation: required by the pinned policy');
  }
  if (eff.hydraulicOilRequired && shape.hydraulicOilObservation === null) {
    problems.push('hydraulicOilObservation: required by the pinned policy');
  }
  if (eff.coolantRequired && shape.coolantObservation === null) {
    problems.push('coolantObservation: required by the pinned policy');
  }
  if (eff.fuelRequired) {
    if (shape.fuelObservation === null) {
      problems.push('fuelObservation: required by the pinned policy');
    } else if (
      typeof shape.fuelObservation.method !== 'string' ||
      !(FUEL_METHODS as readonly string[]).includes(shape.fuelObservation.method)
    ) {
      problems.push('fuelObservation.method: an explicit measurement method is required (VISUAL_PERCENT|GAUGE|MEASURED_LITRES)');
    }
  }
  if (
    opts.kind === 'COMPLETION' &&
    'workDescriptionRequired' in eff &&
    eff.workDescriptionRequired &&
    !relaxed &&
    (shape.workDescription === null || shape.workDescription === undefined || shape.workDescription.trim().length < 10)
  ) {
    problems.push('workDescription: at least 10 characters describing the work performed is required');
  }
  return problems;
}
