import { describe, it, expect } from 'vitest';
import {
  compareItems,
  analyzeRevisionWeakening,
  analyzeRecurrenceWeakeningFull,
  analyzeEffectiveWindowWeakening,
  applicabilityNarrowed,
  validateRecurrence,
  classifyOverride,
} from '../../../src/modules/machinery/health/weakening.js';
import type { ChecklistItem } from '../../../src/modules/machinery/health/types.js';

// Unit tests for the pure weakening-analysis functions. These complement —
// do not replace — the integration suites that exercise the same logic
// through the service against real PostgreSQL.

const base = (over: Partial<ChecklistItem> = {}): ChecklistItem => ({
  key: 'brakes',
  section: 'Safety',
  check: 'Brake function test',
  responseType: 'PASS_FAIL',
  required: true,
  naAllowed: false,
  severity: 'CRITICAL',
  holdEffect: 'ON_FAIL',
  competency: 'COMPETENT_PERSON',
  status: 'REVIEWED_REQUIREMENT',
  legalStanding: 'statutory',
  ...over,
});

describe('compareItems', () => {
  it('flags removal of a critical required item', () => {
    const findings = compareItems(base(), null);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.kind).toBe('ITEM_REMOVED');
    expect(findings[0]?.statutoryImpact).toBe(true);
  });

  it('does not flag removal of an optional advisory non-statutory item', () => {
    const findings = compareItems(
      base({
        required: false,
        severity: 'ADVISORY',
        status: 'SUGGESTED_DRAFT',
        legalStanding: 'guidance',
      }),
      null,
    );
    expect(findings).toHaveLength(0);
  });

  it('flags severity lowering CRITICAL → MINOR', () => {
    const findings = compareItems(base(), base({ severity: 'MINOR' }));
    expect(findings.some((f) => f.kind === 'SEVERITY_LOWERED')).toBe(true);
  });

  it('never flags severity raising as weakening', () => {
    const findings = compareItems(base({ severity: 'MINOR' }), base({ severity: 'CRITICAL' }));
    expect(findings.some((f) => f.kind === 'SEVERITY_LOWERED')).toBe(false);
  });

  it('flags hold-effect weakening ON_FAIL → NONE', () => {
    const findings = compareItems(base(), base({ holdEffect: 'NONE' }));
    expect(findings.some((f) => f.kind === 'HOLD_EFFECT_WEAKENED')).toBe(true);
  });

  it('flags required made optional', () => {
    const findings = compareItems(base(), base({ required: false }));
    expect(findings.some((f) => f.kind === 'REQUIRED_MADE_OPTIONAL')).toBe(true);
  });

  it('flags N/A newly permitted', () => {
    const findings = compareItems(base(), base({ naAllowed: true }));
    expect(findings.some((f) => f.kind === 'NA_NEWLY_PERMITTED')).toBe(true);
  });

  it('flags evidence requirement reduction (photos and remarks)', () => {
    const before = base({ failRequires: { remarks: true, photos: 2 } });
    const findings = compareItems(before, base({ failRequires: { remarks: false, photos: 1 } }));
    expect(findings.some((f) => f.kind === 'EVIDENCE_REQUIREMENT_REDUCED')).toBe(true);
  });

  it('flags competency lowering', () => {
    const findings = compareItems(base(), base({ competency: 'OPERATOR' }));
    expect(findings.some((f) => f.kind === 'COMPETENCY_LOWERED')).toBe(true);
  });

  it('flags verified-requirement status dropped, always statutory impact', () => {
    const findings = compareItems(base(), base({ status: 'SUGGESTED_DRAFT' }));
    const f = findings.find((x) => x.kind === 'VERIFIED_STATUS_DROPPED');
    expect(f).toBeDefined();
    expect(f?.statutoryImpact).toBe(true);
  });

  it('identical items produce zero findings', () => {
    expect(compareItems(base(), base())).toHaveLength(0);
  });
});

describe('analyzeRevisionWeakening', () => {
  it('keys comparison by stable item key across revision arrays', () => {
    const before = [base({ key: 'a' }), base({ key: 'b' })];
    const after = [base({ key: 'b', severity: 'MINOR' }), base({ key: 'a' })];
    const findings = analyzeRevisionWeakening(before, after);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.itemKey).toBe('b');
    expect(findings[0]?.kind).toBe('SEVERITY_LOWERED');
  });
});

describe('applicabilityNarrowed', () => {
  it('universal → constrained is narrowing', () => {
    expect(applicabilityNarrowed(undefined, { machineTypes: ['EXCAVATOR'] })).toBe(true);
  });
  it('constraint removed is never narrowing', () => {
    expect(applicabilityNarrowed({ machineTypes: ['EXCAVATOR'] }, undefined)).toBe(false);
  });
  it('shrinking machine-type list is narrowing', () => {
    expect(applicabilityNarrowed({ machineTypes: ['A', 'B'] }, { machineTypes: ['A'] })).toBe(true);
  });
  it('newly requiring an engine is narrowing', () => {
    expect(applicabilityNarrowed({}, { engineRequired: true })).toBe(true);
  });
  it('identical constraints are not narrowing', () => {
    expect(applicabilityNarrowed({ machineTypes: ['A'] }, { machineTypes: ['A'] })).toBe(false);
  });
});

describe('analyzeRecurrenceWeakeningFull', () => {
  it('baseline null means nothing to weaken', () => {
    expect(analyzeRecurrenceWeakeningFull(null, { intervalDays: 30 })).toHaveLength(0);
  });

  it('recurrence cleared to null is weakening', () => {
    const findings = analyzeRecurrenceWeakeningFull({ intervalDays: 30 }, null);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.kind).toBe('RECURRENCE_CLEARED');
  });

  it('interval increase is weakening', () => {
    const findings = analyzeRecurrenceWeakeningFull({ intervalDays: 30 }, { intervalDays: 90 });
    expect(findings.some((f) => f.kind === 'INTERVAL_EXTENDED')).toBe(true);
  });

  it('interval decrease is never weakening', () => {
    const findings = analyzeRecurrenceWeakeningFull({ intervalDays: 90 }, { intervalDays: 30 });
    expect(findings).toHaveLength(0);
  });

  it('interval removed without replacement is weakening', () => {
    const findings = analyzeRecurrenceWeakeningFull(
      { intervalDays: 30, triggers: ['CALENDAR'] },
      { triggers: ['CALENDAR'] },
    );
    expect(findings.some((f) => f.kind === 'INTERVAL_REMOVED')).toBe(true);
  });

  it('trigger removal is weakening', () => {
    const findings = analyzeRecurrenceWeakeningFull(
      { intervalDays: 30, triggers: ['CALENDAR', 'ENGINE_HOURS'] },
      { intervalDays: 30, triggers: ['CALENDAR'] },
    );
    expect(findings.some((f) => f.kind === 'TRIGGER_REMOVED')).toBe(true);
  });

  it('age-band count reduction is weakening (coverage gap)', () => {
    const findings = analyzeRecurrenceWeakeningFull(
      {
        ageBands: [
          { upToHours: 1000, intervalHours: 250 },
          { upToHours: 5000, intervalHours: 500 },
        ],
      },
      { ageBands: [{ upToHours: 1000, intervalHours: 250 }] },
    );
    expect(findings.some((f) => f.kind === 'AGE_BAND_WEAKENED')).toBe(true);
  });

  it('age-band interval extension is weakening', () => {
    const findings = analyzeRecurrenceWeakeningFull(
      { ageBands: [{ upToHours: 1000, intervalHours: 250 }] },
      { ageBands: [{ upToHours: 1000, intervalHours: 500 }] },
    );
    expect(findings.some((f) => f.kind === 'AGE_BAND_WEAKENED')).toBe(true);
  });

  it('identical recurrence produces zero findings', () => {
    const r = { intervalDays: 30, triggers: ['CALENDAR'] };
    expect(analyzeRecurrenceWeakeningFull(r, { ...r })).toHaveLength(0);
  });
});

describe('analyzeEffectiveWindowWeakening', () => {
  it('moving the start forward narrows the window', () => {
    const findings = analyzeEffectiveWindowWeakening(
      { from: null, to: null },
      { from: '2027-01-01', to: null },
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]?.kind).toBe('EFFECTIVE_WINDOW_NARROWED');
  });

  it('adding an end date where none existed narrows the window', () => {
    const findings = analyzeEffectiveWindowWeakening(
      { from: null, to: null },
      { from: null, to: '2027-12-31' },
    );
    expect(findings).toHaveLength(1);
  });

  it('widening the window is not weakening', () => {
    const findings = analyzeEffectiveWindowWeakening(
      { from: '2027-01-01', to: '2027-12-31' },
      { from: null, to: null },
    );
    expect(findings).toHaveLength(0);
  });
});

describe('validateRecurrence (bounded schema)', () => {
  it('accepts a minimal valid day-interval recurrence', () => {
    expect(validateRecurrence({ intervalDays: 30 })).toBeNull();
  });
  it('accepts null/undefined (no recurrence)', () => {
    expect(validateRecurrence(null)).toBeNull();
    expect(validateRecurrence(undefined)).toBeNull();
  });
  it('rejects unknown fields', () => {
    expect(validateRecurrence({ intervalDays: 30, foo: 1 })).toMatch(
      /unsupported recurrence field/,
    );
  });
  it('rejects zero/negative/fractional intervals', () => {
    expect(validateRecurrence({ intervalDays: 0 })).toMatch(/positive integer/);
    expect(validateRecurrence({ intervalDays: -5 })).toMatch(/positive integer/);
    expect(validateRecurrence({ intervalDays: 1.5 })).toMatch(/positive integer/);
  });
  it('rejects contradictory day+hour primary intervals', () => {
    expect(validateRecurrence({ intervalDays: 30, intervalHours: 100 })).toMatch(/contradictory/);
  });
  it('rejects unsupported triggers', () => {
    expect(validateRecurrence({ intervalDays: 30, triggers: ['TELEPATHY'] })).toMatch(
      /unsupported trigger/,
    );
  });
  it('rejects duplicate triggers', () => {
    expect(validateRecurrence({ intervalDays: 30, triggers: ['CALENDAR', 'CALENDAR'] })).toMatch(
      /duplicate/,
    );
  });
  it('rejects empty recurrence objects', () => {
    expect(validateRecurrence({})).toMatch(/meaningless/);
  });
  it('rejects unordered age bands', () => {
    expect(
      validateRecurrence({
        ageBands: [
          { upToHours: 5000, intervalHours: 500 },
          { upToHours: 1000, intervalHours: 250 },
        ],
      }),
    ).toMatch(/strictly ordered/);
  });
  it('rejects age bands mixing bound units', () => {
    expect(
      validateRecurrence({
        ageBands: [
          { upToHours: 1000, intervalHours: 250 },
          { upToDays: 365, intervalDays: 30 },
        ],
      }),
    ).toMatch(/consistent bound unit/);
  });
  it('accepts a valid ordered age-band recurrence', () => {
    expect(
      validateRecurrence({
        ageBands: [
          { upToHours: 1000, intervalHours: 250 },
          { upToHours: 5000, intervalHours: 500 },
        ],
      }),
    ).toBeNull();
  });
});

describe('classifyOverride', () => {
  it('REMOVE of a critical required item is CRITICAL_REVIEW', () => {
    const result = classifyOverride('REMOVE', base(), null);
    expect(result.criticalityClass).toBe('CRITICAL_REVIEW');
    expect(result.findings.some((f) => f.kind === 'ITEM_REMOVED')).toBe(true);
  });

  it('ADD with a key absent from the baseline is STANDARD', () => {
    const result = classifyOverride('ADD', null, base());
    expect(result.criticalityClass).toBe('STANDARD');
  });

  it('ADD replacing an existing critical item is compared like a MODIFY — key-replacement is closed', () => {
    // The replacement weakens: severity lowered and made optional.
    const result = classifyOverride('ADD', base(), base({ severity: 'MINOR', required: false }));
    expect(result.criticalityClass).toBe('CRITICAL_REVIEW');
  });

  it('MODIFY strengthening an item stays STANDARD', () => {
    const result = classifyOverride(
      'MODIFY',
      base({ severity: 'MINOR' }),
      base({ severity: 'CRITICAL' }),
    );
    expect(result.criticalityClass).toBe('STANDARD');
  });
});
