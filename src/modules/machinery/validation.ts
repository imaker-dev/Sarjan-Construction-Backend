import { commandFingerprint } from '../workflow-instance/fingerprint.js';
import { assertValidFormSchema } from '../form/schema-validation.js';
import type {
  CategoryDescriptor,
  CategoryReviewPolicy,
  MachineDraftInput,
} from './types.js';
import { MachineryValidationError } from './errors.js';

export const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
export const DECIMAL_RE = /^[+-]?\d+(\.\d+)?$/;
export const MONEY_RE = /^\d+(\.\d{1,2})?$/;
export const CURRENCY_RE = /^[A-Z]{3}$/;
export const KEY_RE = /^[a-z][a-z0-9-]{1,79}$/;
const CODE_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,39}$/;
const YEAR_MIN_PLAUSIBLE = 1900;

/** Identity normalization — uppercase alphanumeric only. Serial uniqueness is
 *  only ever evaluated per (manufacturer, category); never globally. */
export function normalizeIdentity(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function fail(field: string, message: string): never {
  throw new MachineryValidationError(field, message);
}

export function assertDecimalString(field: string, value: string, opts?: { money?: boolean; positive?: boolean }): void {
  const re = opts?.money === true ? MONEY_RE : DECIMAL_RE;
  if (!re.test(value)) {
    fail(field, opts?.money === true
      ? 'must be a decimal string with at most 2 fractional digits — never a float'
      : 'must be a decimal string');
  }
  if (opts?.positive === true && Number(value) < 0) {
    fail(field, 'must not be negative');
  }
}

export function assertDateOnly(field: string, value: string): void {
  if (!DATE_ONLY_RE.test(value)) fail(field, 'must be a YYYY-MM-DD date string');
  const d = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime())) fail(field, 'is not a valid calendar date');
}

export function assertCurrency(field: string, value: string): void {
  if (!CURRENCY_RE.test(value)) {
    fail(field, 'must be a 3-letter uppercase ISO 4217 code');
  }
  // Milestone-1 policy: Sarjan operates in INR. Multi-currency is deliberately
  // not opened until a reviewed FX/conversion policy exists — amounts are
  // never silently reinterpreted across currencies. Deposit, mobilization and
  // demobilization charges share the rental rate currency (INR).
  if (value !== 'INR') {
    fail(field, 'must be INR in this milestone — multi-currency requires a reviewed conversion policy');
  }
}

const MACHINE_OWNERSHIP_TYPES = new Set(['COMPANY_OWNED', 'RENTED', 'CLIENT_PROVIDED', 'SUBCONTRACTOR_PROVIDED']);
const ENERGY_TYPES = new Set(['DIESEL', 'PETROL', 'ELECTRIC', 'HYBRID', 'CNG', 'MANUAL', 'OTHER', 'NONE']);
const CONDITIONS = new Set(['NEW', 'GOOD', 'FAIR', 'POOR', 'DAMAGED']);
const RECEIPT_SOURCES = new Set(['PURCHASE', 'RENTAL_START', 'CLIENT_HANDOVER', 'TRANSFER_IN', 'EXISTING_ASSET', 'OTHER']);
const BILLING_BASIS = new Set(['HOURLY', 'DAILY', 'WEEKLY', 'MONTHLY', 'PER_KM', 'PER_TRIP', 'LUMPSUM']);
const RESPONSIBILITIES = new Set(['OWNER', 'VENDOR', 'SHARED', 'NA']);

function trimLen(field: string, value: string | undefined, max: number): void {
  if (value !== undefined && value.length > max) fail(field, `exceeds ${max} characters`);
}

/**
 * Validates every supplied draft value immediately (shape, ranges, enum
 * membership, group contradiction) — but NOT requiredness. Requiredness is a
 * submission-time concern enforced by assertSubmissionComplete.
 */
export function assertValidDraftValues(input: Partial<MachineDraftInput>): void {
  if (input.ownershipType !== undefined && !MACHINE_OWNERSHIP_TYPES.has(input.ownershipType)) {
    fail('ownershipType', 'unknown ownership type');
  }
  if (input.name?.trim().length === 0) fail('name', 'must not be empty');
  trimLen('name', input.name, 200);
  trimLen('subcategory', input.subcategory, 120);
  trimLen('description', input.description, 1000);
  trimLen('manufacturer', input.manufacturer, 150);
  trimLen('model', input.model, 150);
  trimLen('serialNumber', input.serialNumber, 120);
  trimLen('registrationNumber', input.registrationNumber, 60);
  trimLen('engineNumber', input.engineNumber, 120);
  trimLen('chassisNumber', input.chassisNumber, 120);
  trimLen('vendorEquipmentRef', input.vendorEquipmentRef, 120);

  if (input.manufacturingYear !== undefined) {
    if (!Number.isInteger(input.manufacturingYear)) fail('manufacturingYear', 'must be an integer year');
    const maxPlausible = new Date().getUTCFullYear() + 1;
    // Plausibility floor only — stricter windows are category policy, not code.
    if (input.manufacturingYear < YEAR_MIN_PLAUSIBLE || input.manufacturingYear > maxPlausible) {
      fail('manufacturingYear', `must be a plausible calendar year (${YEAR_MIN_PLAUSIBLE}..${maxPlausible}); category policy may tighten this window`);
    }
  }

  if (input.specifications !== undefined) {
    const spec: unknown = input.specifications;
    if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) {
      fail('specifications', 'must be a JSON object keyed by descriptor field key');
    }
    if (JSON.stringify(input.specifications).length > 16_000) {
      fail('specifications', 'exceeds 16000 bytes');
    }
  }

  if (input.capacityValue !== undefined) assertDecimalString('capacityValue', input.capacityValue, { positive: true });
  if (input.ratedPowerValue !== undefined) assertDecimalString('ratedPowerValue', input.ratedPowerValue, { positive: true });
  if (input.capacityValue !== undefined && input.capacityUnit === undefined) {
    fail('capacityUnit', 'is required whenever capacityValue is supplied — units are never implicit');
  }
  if (input.ratedPowerValue !== undefined && input.ratedPowerUnit === undefined) {
    fail('ratedPowerUnit', 'is required whenever ratedPowerValue is supplied — units are never implicit');
  }
  trimLen('capacityUnit', input.capacityUnit, 20);
  trimLen('ratedPowerUnit', input.ratedPowerUnit, 20);

  if (input.energyType !== undefined && !ENERGY_TYPES.has(input.energyType)) fail('energyType', 'unknown energy type');
  if (input.tankCapacityLitres !== undefined) assertDecimalString('tankCapacityLitres', input.tankCapacityLitres, { positive: true });
  if (input.tankCapacityLitres !== undefined && (input.energyType === 'NONE' || input.energyType === 'MANUAL')) {
    fail('tankCapacityLitres', 'must not be supplied when the machine has no fuel energy type');
  }
  if (input.initialHourMeterReading !== undefined) assertDecimalString('initialHourMeterReading', input.initialHourMeterReading, { positive: true });
  if (input.initialOdometerReading !== undefined) assertDecimalString('initialOdometerReading', input.initialOdometerReading, { positive: true });
  if (input.readingAt !== undefined) {
    const t = new Date(input.readingAt);
    if (Number.isNaN(t.getTime())) fail('readingAt', 'must be an ISO timestamp');
  }
  if ((input.initialHourMeterReading !== undefined || input.initialOdometerReading !== undefined) && input.readingAt === undefined) {
    fail('readingAt', 'is required whenever an initial meter reading is supplied');
  }

  trimLen('workArea', input.workArea, 120);
  trimLen('zone', input.zone, 120);
  trimLen('storageLocation', input.storageLocation, 120);
  if (input.plannedArrivalAt !== undefined) assertDateOnly('plannedArrivalAt', input.plannedArrivalAt);
  if (input.receivedAt !== undefined) {
    assertDateOnly('receivedAt', input.receivedAt);
    // An actual receipt cannot be in the future — anything expected later is
    // plannedArrivalAt, which carries no such restriction.
    const today = new Date().toISOString().slice(0, 10);
    if (input.receivedAt > today) {
      fail('receivedAt', 'an actual receipt date cannot be in the future — use plannedArrivalAt for expected arrivals');
    }
  }
  if (input.receiptSource !== undefined && !RECEIPT_SOURCES.has(input.receiptSource)) fail('receiptSource', 'unknown receipt source');
  trimLen('receiptReference', input.receiptReference, 120);
  if (input.initialCondition !== undefined && !CONDITIONS.has(input.initialCondition)) fail('initialCondition', 'unknown condition');
  trimLen('observedDamage', input.observedDamage, 1000);
  trimLen('conditionRemarks', input.conditionRemarks, 1000);
  if ((input.initialCondition === 'POOR' || input.initialCondition === 'DAMAGED') && (input.observedDamage === undefined || input.observedDamage.trim() === '')) {
    fail('observedDamage', 'is required when the initial condition is POOR or DAMAGED');
  }
  trimLen('provenanceExplanation', input.provenanceExplanation, 1000);

  // Ownership groups — exactly one may be present, matching ownershipType.
  const groups = [input.owned !== undefined, input.rented !== undefined, input.provided !== undefined].filter(Boolean).length;
  if (groups > 1) fail('ownership', 'owned, rented, and provided groups are mutually exclusive');

  if (input.owned !== undefined) {
    if (input.ownershipType !== undefined && input.ownershipType !== 'COMPANY_OWNED') {
      fail('owned', 'purchase details contradict a non-COMPANY_OWNED ownership type');
    }
    const o = input.owned;
    if (o.purchaseDate !== undefined) assertDateOnly('owned.purchaseDate', o.purchaseDate);
    trimLen('owned.invoiceNumber', o.invoiceNumber, 80);
    if (o.purchaseAmount !== undefined) assertDecimalString('owned.purchaseAmount', o.purchaseAmount, { money: true });
    if (o.purchaseAmount !== undefined && o.purchaseCurrency === undefined) {
      fail('owned.purchaseCurrency', 'is required whenever purchaseAmount is supplied');
    }
    if (o.purchaseCurrency !== undefined) assertCurrency('owned.purchaseCurrency', o.purchaseCurrency);
    trimLen('owned.assetAccountingRef', o.assetAccountingRef, 120);
    if (o.warrantyStart !== undefined) assertDateOnly('owned.warrantyStart', o.warrantyStart);
    if (o.warrantyEnd !== undefined) assertDateOnly('owned.warrantyEnd', o.warrantyEnd);
    if (o.warrantyStart !== undefined && o.warrantyEnd !== undefined && o.warrantyEnd < o.warrantyStart) {
      fail('owned.warrantyEnd', 'must not precede warrantyStart');
    }
    trimLen('owned.serviceContact', o.serviceContact, 200);
  }

  if (input.rented !== undefined) {
    if (input.ownershipType !== undefined && input.ownershipType !== 'RENTED') {
      fail('rented', 'rental terms contradict a non-RENTED ownership type');
    }
    const r = input.rented;
    trimLen('rented.agreementReference', r.agreementReference, 120);
    if (r.agreementStart !== undefined) assertDateOnly('rented.agreementStart', r.agreementStart);
    if (r.agreementEnd !== undefined) assertDateOnly('rented.agreementEnd', r.agreementEnd);
    if (r.agreementStart !== undefined && r.agreementEnd !== undefined && r.agreementEnd <= r.agreementStart) {
      fail('rented.agreementEnd', 'must follow agreementStart');
    }
    if (r.rateAmount !== undefined) assertDecimalString('rented.rateAmount', r.rateAmount, { money: true });
    if (r.rateAmount !== undefined && r.rateCurrency === undefined) {
      fail('rented.rateCurrency', 'is required whenever rateAmount is supplied');
    }
    if (r.rateCurrency !== undefined) assertCurrency('rented.rateCurrency', r.rateCurrency);
    if (r.billingBasis !== undefined && !BILLING_BASIS.has(r.billingBasis)) fail('rented.billingBasis', 'unknown billing basis');
    if (r.minimumBillingQuantity !== undefined) assertDecimalString('rented.minimumBillingQuantity', r.minimumBillingQuantity, { positive: true });
    trimLen('rented.minimumBillingUnit', r.minimumBillingUnit, 40);
    if (r.minimumBillingQuantity !== undefined && r.minimumBillingUnit === undefined) {
      fail('rented.minimumBillingUnit', 'is required whenever minimumBillingQuantity is supplied');
    }
    trimLen('rented.overtimeTerms', r.overtimeTerms, 500);
    for (const [f, v] of [['mobilizationCharge', r.mobilizationCharge], ['demobilizationCharge', r.demobilizationCharge], ['depositAmount', r.depositAmount]] as const) {
      if (v !== undefined) assertDecimalString(`rented.${f}`, v, { money: true });
    }
    for (const [f, v] of [['fuelResponsibility', r.fuelResponsibility], ['operatorResponsibility', r.operatorResponsibility], ['maintenanceResponsibility', r.maintenanceResponsibility], ['transportResponsibility', r.transportResponsibility]] as const) {
      if (v !== undefined && !RESPONSIBILITIES.has(v)) fail(`rented.${f}`, 'must be OWNER, VENDOR, SHARED, or NA');
    }
    trimLen('rented.includedOperatingLimits', r.includedOperatingLimits, 1000);
  }

  if (input.provided !== undefined) {
    if (input.ownershipType !== undefined && input.ownershipType !== 'CLIENT_PROVIDED' && input.ownershipType !== 'SUBCONTRACTOR_PROVIDED') {
      fail('provided', 'providing-party details contradict the ownership type');
    }
    const p = input.provided;
    if (p.providingVendorId !== undefined && p.providingContractorId !== undefined) {
      fail('provided', 'a machine has exactly one providing party — vendor or contractor, never both');
    }
    trimLen('provided.authorizationReference', p.authorizationReference, 120);
    if (p.availabilityStart !== undefined) assertDateOnly('provided.availabilityStart', p.availabilityStart);
    if (p.availabilityEnd !== undefined) assertDateOnly('provided.availabilityEnd', p.availabilityEnd);
    if (p.availabilityStart !== undefined && p.availabilityEnd !== undefined && p.availabilityEnd < p.availabilityStart) {
      fail('provided.availabilityEnd', 'must not precede availabilityStart');
    }
    for (const [f, v] of [['fuelResponsibility', p.fuelResponsibility], ['operatorResponsibility', p.operatorResponsibility], ['maintenanceResponsibility', p.maintenanceResponsibility], ['transportResponsibility', p.transportResponsibility]] as const) {
      if (v !== undefined && !RESPONSIBILITIES.has(v)) fail(`provided.${f}`, 'must be OWNER, VENDOR, SHARED, or NA');
    }
  }
}

/**
 * Submission-time completeness check — validates requiredness against the
 * PINNED category descriptor + review policy plus the unconditional domain
 * minimums. Returns the list of problems (empty = submittable).
 */
export function submissionProblems(args: {
  machine: Record<string, unknown>;
  descriptor: CategoryDescriptor;
  reviewPolicy: CategoryReviewPolicy;
  photoCount: number;
  hasPrimaryPhoto: boolean;
  linkedDocumentTypeKeys: string[];
}): string[] {
  const { machine, descriptor, reviewPolicy, photoCount, hasPrimaryPhoto, linkedDocumentTypeKeys } = args;
  const problems: string[] = [];
  const m = machine;
  const missing = (field: string, label: string) => {
    const v = m[field];
    if (v === null || v === undefined || v === '') problems.push(`${label} (${field}) is required`);
  };

  // Unconditional domain minimums — identity + placement + receipt.
  missing('name', 'machine name');
  missing('manufacturer', 'manufacturer');
  missing('receivedAt', 'actual receipt date');
  missing('receiptSource', 'receipt source');
  missing('initialCondition', 'initial condition');

  const app = descriptor.applicability ?? {};
  if (app.hasRegistrationPlate === true) missing('registrationNumber', 'registration number (category applicability)');
  if (app.hasEngine === true) missing('engineNumber', 'engine number (category applicability)');
  if (app.hasChassis === true) missing('chassisNumber', 'chassis number (category applicability)');
  if (app.hasHourMeter === true) {
    missing('initialHourMeterReading', 'initial hour-meter reading (category applicability)');
  }
  if (app.hasOdometer === true) {
    missing('initialOdometerReading', 'initial odometer reading (category applicability)');
  }
  if (app.hasFuelTank === true && m.energyType !== 'NONE' && m.energyType !== 'MANUAL') {
    missing('tankCapacityLitres', 'tank capacity (category applicability)');
  }
  if ((m.initialHourMeterReading ?? null) !== null || (m.initialOdometerReading ?? null) !== null) {
    missing('readingAt', 'reading timestamp');
  }

  // Review-policy manufacturing window (configured, justified — not hard-coded).
  if (m.manufacturingYear !== null && m.manufacturingYear !== undefined) {
    const year = m.manufacturingYear as number;
    if (reviewPolicy.manufacturingYearMin !== undefined && year < reviewPolicy.manufacturingYearMin) {
      problems.push(`manufacturingYear ${year} precedes the category policy minimum ${reviewPolicy.manufacturingYearMin}`);
    }
    if (reviewPolicy.manufacturingYearMax !== undefined && year > reviewPolicy.manufacturingYearMax) {
      problems.push(`manufacturingYear ${year} exceeds the category policy maximum ${reviewPolicy.manufacturingYearMax}`);
    }
  }

  // Evidence requirements from descriptor.
  const evidence = descriptor.evidence ?? {};
  const minPhotos = evidence.minPhotos ?? 1;
  if (photoCount < minPhotos) problems.push(`at least ${minPhotos} photograph(s) required (have ${photoCount})`);
  if ((evidence.requirePrimaryPhoto ?? true) && photoCount > 0 && !hasPrimaryPhoto) {
    problems.push('a primary photograph must be designated');
  }
  for (const typeKey of evidence.requiredDocumentTypes ?? []) {
    if (!linkedDocumentTypeKeys.includes(typeKey)) {
      problems.push(`document of type '${typeKey}' is required by the category`);
    }
  }

  // Ownership-group completeness.
  const ownershipType = m.ownershipType as string;
  const allowExplanation = reviewPolicy.allowProvenanceExplanation ?? true;
  const hasExplanation = typeof m.provenanceExplanation === 'string' && (m.provenanceExplanation).trim().length >= 20;
  const explained = (field: string, label: string) => {
    const v = m[field];
    if (v !== null && v !== undefined && v !== '') return;
    if (allowExplanation && hasExplanation) return;
    problems.push(
      allowExplanation
        ? `${label} (${field}) is required — or supply a provenanceExplanation (≥20 chars) documenting why it is unavailable`
        : `${label} (${field}) is required`,
    );
  };

  if (ownershipType === 'COMPANY_OWNED') {
    explained('purchaseDate', 'purchase date');
    explained('supplierId', 'supplier');
    explained('purchaseAmount', 'purchase amount');
    if ((m.purchaseAmount ?? null) !== null) missing('purchaseCurrency', 'purchase currency');
  } else if (ownershipType === 'RENTED') {
    missing('rentalVendorId', 'rental vendor');
    missing('agreementReference', 'agreement reference');
    missing('agreementStart', 'agreement start');
    missing('agreementEnd', 'agreement end');
    missing('rateAmount', 'rate amount');
    if ((m.rateAmount ?? null) !== null) missing('rateCurrency', 'rate currency');
    missing('billingBasis', 'billing basis');
    missing('fuelResponsibility', 'fuel responsibility');
    missing('operatorResponsibility', 'operator responsibility');
    missing('maintenanceResponsibility', 'maintenance responsibility');
    missing('transportResponsibility', 'transport responsibility');
  } else if (ownershipType === 'CLIENT_PROVIDED' || ownershipType === 'SUBCONTRACTOR_PROVIDED') {
    if ((m.providingVendorId ?? null) === null && (m.providingContractorId ?? null) === null) {
      problems.push('a providing party (vendor or contractor) is required');
    }
    missing('authorizationReference', 'authorization reference');
    missing('fuelResponsibility', 'fuel responsibility');
    missing('operatorResponsibility', 'operator responsibility');
    missing('maintenanceResponsibility', 'maintenance responsibility');
  }

  // Category-specific specification fields (descriptor-driven requiredness).
  for (const field of descriptor.fields ?? []) {
    const f = field as { key?: string; required?: boolean; label?: string };
    if (f.required === true && typeof f.key === 'string') {
      const specs = (m.specifications ?? {}) as Record<string, unknown>;
      const v = specs[f.key];
      if (v === undefined || v === null || v === '') {
        problems.push(`specification '${f.label ?? f.key}' (${f.key}) is required by the category`);
      }
    }
  }

  return problems;
}

/** Semantic fingerprint for create-idempotency — everything except the key itself. */
export function machineFingerprint(input: MachineDraftInput): string {
  return commandFingerprint({ action: 'MACHINE_CREATE', input });
}

export function validProviderCode(code: string): boolean {
  return CODE_RE.test(code);
}

/** Descriptor validation — fields/sections reuse the shared form-schema
 *  validator; applicability/evidence/units are whitelisted shapes. */
export function assertValidCategoryDescriptor(descriptor: unknown): void {
  if (descriptor === null || typeof descriptor !== 'object' || Array.isArray(descriptor)) {
    fail('descriptor', 'must be a JSON object');
  }
  const d = descriptor as Record<string, unknown>;
  const allowed = new Set(['fields', 'sections', 'applicability', 'units', 'evidence', 'machineTypes']);
  for (const key of Object.keys(d)) {
    if (!allowed.has(key)) fail('descriptor', `unknown top-level key ${JSON.stringify(key)}`);
  }
  if (JSON.stringify(d).length > 24_000) fail('descriptor', 'exceeds 24000 bytes');
  if (d.machineTypes !== undefined) {
    const mt: unknown = d.machineTypes;
    if (!Array.isArray(mt) || mt.length > 100) {
      fail('descriptor.machineTypes', 'must be a list of at most 100 machine-type entries');
    }
    const seen = new Set<string>();
    for (const entry of mt as unknown[]) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        fail('descriptor.machineTypes', 'each entry must be an object { key, name }');
      }
      const e = entry as Record<string, unknown>;
      const entryKeys = Object.keys(e);
      if (!entryKeys.every((k) => k === 'key' || k === 'name')) {
        fail('descriptor.machineTypes', 'entries carry exactly key and name — nothing else');
      }
      if (typeof e.key !== 'string' || !KEY_RE.test(e.key)) {
        fail('descriptor.machineTypes.key', 'must be a lowercase-hyphen key (2-80 chars)');
      }
      if (typeof e.name !== 'string' || e.name.trim().length === 0 || e.name.length > 120) {
        fail('descriptor.machineTypes.name', 'must be a non-empty label of at most 120 chars');
      }
      if (seen.has(e.key)) {
        fail('descriptor.machineTypes', `duplicate machine-type key ${JSON.stringify(e.key)}`);
      }
      seen.add(e.key);
    }
  }

  if (d.fields !== undefined || d.sections !== undefined) {
    // Delegate the field-list shape to the shared validated form-schema checker.
    const subset: Record<string, unknown> = {};
    if (d.fields !== undefined) subset.fields = d.fields;
    if (d.sections !== undefined) subset.sections = d.sections;
    assertFormSchemaSubset(subset);
  }

  if (d.applicability !== undefined) {
    const a: unknown = d.applicability;
    if (a === null || typeof a !== 'object' || Array.isArray(a)) fail('descriptor.applicability', 'must be an object');
    const av = a as Record<string, unknown>;
    const keys = new Set(['hasEngine', 'hasChassis', 'hasRegistrationPlate', 'hasHourMeter', 'hasOdometer', 'hasFuelTank']);
    for (const [k, v] of Object.entries(av)) {
      if (!keys.has(k)) fail('descriptor.applicability', `unknown flag ${JSON.stringify(k)}`);
      if (typeof v !== 'boolean') fail('descriptor.applicability', `${k} must be boolean`);
    }
  }
  if (d.units !== undefined) {
    const u: unknown = d.units;
    if (u === null || typeof u !== 'object' || Array.isArray(u)) fail('descriptor.units', 'must be an object');
    const uv = u as Record<string, unknown>;
    const keys = new Set(['capacityUnits', 'powerUnits']);
    for (const [k, v] of Object.entries(uv)) {
      if (!keys.has(k)) fail('descriptor.units', `unknown key ${JSON.stringify(k)}`);
      if (!Array.isArray(v) || v.length > 40 || !v.every((x) => typeof x === 'string' && x.length >= 1 && x.length <= 20)) {
        fail('descriptor.units', `${k} must be a list of ≤40 short unit strings`);
      }
    }
  }
  if (d.evidence !== undefined) {
    const e: unknown = d.evidence;
    if (e === null || typeof e !== 'object' || Array.isArray(e)) fail('descriptor.evidence', 'must be an object');
    const ev = e as Record<string, unknown>;
    const keys = new Set(['minPhotos', 'requirePrimaryPhoto', 'requiredDocumentTypes']);
    for (const k of Object.keys(ev)) {
      if (!keys.has(k)) fail('descriptor.evidence', `unknown key ${JSON.stringify(k)}`);
    }
    if (ev.minPhotos !== undefined && (!Number.isInteger(ev.minPhotos) || (ev.minPhotos as number) < 0 || (ev.minPhotos as number) > 25)) {
      fail('descriptor.evidence.minPhotos', 'must be an integer 0..25');
    }
    if (ev.requirePrimaryPhoto !== undefined && typeof ev.requirePrimaryPhoto !== 'boolean') {
      fail('descriptor.evidence.requirePrimaryPhoto', 'must be boolean');
    }
    if (ev.requiredDocumentTypes !== undefined) {
      if (!Array.isArray(ev.requiredDocumentTypes) || ev.requiredDocumentTypes.length > 30 || !ev.requiredDocumentTypes.every((x) => typeof x === 'string' && KEY_RE.test(x))) {
        fail('descriptor.evidence.requiredDocumentTypes', 'must be ≤30 document-type keys');
      }
    }
  }
}

function assertFormSchemaSubset(schema: Record<string, unknown>): void {
  assertValidFormSchema(schema);
}

export function assertValidReviewPolicy(policy: unknown): void {
  if (policy === null || typeof policy !== 'object' || Array.isArray(policy)) {
    fail('reviewPolicy', 'must be a JSON object');
  }
  const p = policy as Record<string, unknown>;
  const keys = new Set(['requireReview', 'manufacturingYearMin', 'manufacturingYearMax', 'allowProvenanceExplanation', 'maxPhotos', 'maxDocuments']);
  for (const key of Object.keys(p)) {
    if (!keys.has(key)) fail('reviewPolicy', `unknown key ${JSON.stringify(key)}`);
  }
  if (p.requireReview !== undefined && typeof p.requireReview !== 'boolean') fail('reviewPolicy.requireReview', 'must be boolean');
  if (p.allowProvenanceExplanation !== undefined && typeof p.allowProvenanceExplanation !== 'boolean') fail('reviewPolicy.allowProvenanceExplanation', 'must be boolean');
  for (const k of ['manufacturingYearMin', 'manufacturingYearMax'] as const) {
    if (p[k] !== undefined && (!Number.isInteger(p[k]) || (p[k] as number) < 1900 || (p[k] as number) > 2200)) {
      fail(`reviewPolicy.${k}`, 'must be an integer year 1900..2200');
    }
  }
  if (p.manufacturingYearMin !== undefined && p.manufacturingYearMax !== undefined && (p.manufacturingYearMin as number) > (p.manufacturingYearMax as number)) {
    fail('reviewPolicy.manufacturingYearMax', 'must not precede manufacturingYearMin');
  }
  if (p.maxPhotos !== undefined && (!Number.isInteger(p.maxPhotos) || (p.maxPhotos as number) < 1 || (p.maxPhotos as number) > 100)) {
    fail('reviewPolicy.maxPhotos', 'must be an integer 1..100');
  }
  if (p.maxDocuments !== undefined && (!Number.isInteger(p.maxDocuments) || (p.maxDocuments as number) < 1 || (p.maxDocuments as number) > 200)) {
    fail('reviewPolicy.maxDocuments', 'must be an integer 1..200');
  }
}
