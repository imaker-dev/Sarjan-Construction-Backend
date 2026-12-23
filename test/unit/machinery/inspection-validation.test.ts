import { describe, it, expect } from 'vitest';
import {
  validateFuelObservation,
  validateAnswer,
  computeOverallResult,
  unevaluatedMeasurements,
  unansweredRequiredItems,
  criticalFindings,
  InspectionValidationError,
} from '../../../src/modules/machinery/inspection/validation.js';
import type { ChecklistItem } from '../../../src/modules/machinery/health/types.js';
import type {
  DraftAnswer,
  FuelObservationInput,
} from '../../../src/modules/machinery/inspection/types.js';

// Unit tests for the pure inspection-validation functions — fuel honesty,
// measurement evaluation integrity, submission gates, critical protective
// triggers. Complement — do not replace — the integration suites that
// exercise the same logic through authenticated HTTP against PostgreSQL.

const item = (over: Partial<ChecklistItem> = {}): ChecklistItem => ({
  key: 'brakes',
  section: 'Safety',
  check: 'Brake function test',
  responseType: 'PASS_FAIL',
  required: true,
  naAllowed: false,
  severity: 'CRITICAL',
  holdEffect: 'ON_FAIL',
  competency: 'COMPETENT_PERSON',
  ...over,
});

const answer = (over: Partial<DraftAnswer> = {}): DraftAnswer => ({
  itemKey: 'brakes',
  answer: 'PASS',
  answeredByEmployeeId: 'emp-1',
  serverRecordedAt: new Date().toISOString(),
  ...over,
});

const fuel = (over: Partial<FuelObservationInput> = {}): FuelObservationInput => ({
  method: 'UNKNOWN',
  ...over,
});

describe('validateFuelObservation — honesty rules', () => {
  it('accepts a pure litres observation', () => {
    expect(() => {
      validateFuelObservation(fuel({ method: 'LITRES', litres: '42.5' }));
    }).not.toThrow();
  });

  it('accepts UNKNOWN with no values — unknown is a first-class observation', () => {
    expect(() => {
      validateFuelObservation(fuel({ method: 'UNKNOWN' }));
    }).not.toThrow();
  });

  it('rejects UNKNOWN carrying a litres value — unknown is never zero', () => {
    expect(() => {
      validateFuelObservation(fuel({ method: 'UNKNOWN', litres: '0' }));
    }).toThrow(InspectionValidationError);
    expect(() => {
      validateFuelObservation(fuel({ method: 'NOT_APPLICABLE', percentage: '50' }));
    }).toThrow(InspectionValidationError);
  });

  it('rejects mixing methods — litres plus percentage is never one observation', () => {
    expect(() => {
      validateFuelObservation(fuel({ method: 'LITRES', litres: '10', percentage: '50' }));
    }).toThrow(InspectionValidationError);
    expect(() => {
      validateFuelObservation(fuel({ method: 'PERCENTAGE', percentage: '50', litres: '25' }));
    }).toThrow(InspectionValidationError);
  });

  it('rejects percentage above 100', () => {
    expect(() => {
      validateFuelObservation(fuel({ method: 'PERCENTAGE', percentage: '101' }));
    }).toThrow(InspectionValidationError);
  });

  it('rejects float-syntax violations — decimal strings only', () => {
    expect(() => {
      validateFuelObservation(fuel({ method: 'LITRES', litres: 'abc' }));
    }).toThrow(InspectionValidationError);
    expect(() => {
      validateFuelObservation(fuel({ method: 'LITRES', litres: '-5' }));
    }).toThrow(InspectionValidationError);
  });

  it('rejects tank capacity without verification and justification', () => {
    expect(() => {
      validateFuelObservation(fuel({ method: 'LITRES', litres: '10', tankCapacityLitres: '100' }));
    }).toThrow(InspectionValidationError);
    expect(() => {
      validateFuelObservation(
        fuel({
          method: 'LITRES',
          litres: '10',
          tankCapacityLitres: '100',
          capacityVerified: true,
          methodNote: 'short',
        }),
      );
    }).toThrow(InspectionValidationError);
  });

  it('accepts verified capacity with a justification note', () => {
    expect(() => {
      validateFuelObservation(
        fuel({
          method: 'LITRES',
          litres: '10',
          tankCapacityLitres: '100',
          capacityVerified: true,
          methodNote: 'verified against manufacturer plate on machine',
        }),
      );
    }).not.toThrow();
  });
});

describe('validateAnswer', () => {
  it('rejects N/A when the item forbids it', () => {
    expect(() => {
      validateAnswer(
        item({ naAllowed: false }),
        answer({ answer: 'NOT_APPLICABLE', naExplanation: 'not fitted on this model' }),
      );
    }).toThrow(/not permitted/);
  });

  it('rejects N/A without a real explanation even when permitted', () => {
    expect(() => {
      validateAnswer(
        item({ naAllowed: true }),
        answer({ answer: 'NOT_APPLICABLE', naExplanation: 'no' }),
      );
    }).toThrow(InspectionValidationError);
  });

  it('accepts N/A with an explanation when permitted', () => {
    expect(() => {
      validateAnswer(
        item({ naAllowed: true }),
        answer({ answer: 'NOT_APPLICABLE', naExplanation: 'machine has no enclosed cabin' }),
      );
    }).not.toThrow();
  });

  it('rejects ATTENTION for response types that cannot express it', () => {
    expect(() => {
      validateAnswer(item({ responseType: 'PASS_FAIL' }), answer({ answer: 'ATTENTION' }));
    }).toThrow(InspectionValidationError);
  });

  it('measurement requires value and explicit unit matching the item unit', () => {
    const mItem = item({ responseType: 'MEASUREMENT', unit: 'bar' });
    expect(() => {
      validateAnswer(mItem, answer({ answer: 'PASS', measurementUnit: 'bar' }));
    }).toThrow(InspectionValidationError);
    expect(() => {
      validateAnswer(mItem, answer({ answer: 'PASS', measurementValue: '110' }));
    }).toThrow(InspectionValidationError);
    expect(() => {
      validateAnswer(
        mItem,
        answer({ answer: 'PASS', measurementValue: '110', measurementUnit: 'psi' }),
      );
    }).toThrow(/must be 'bar'/);
    expect(() => {
      validateAnswer(
        mItem,
        answer({ answer: 'PASS', measurementValue: '110', measurementUnit: 'bar' }),
      );
    }).not.toThrow();
  });

  it('enforces configured fail evidence requirements', () => {
    const fItem = item({ failRequires: { remarks: true, photos: 2 } });
    expect(() => {
      validateAnswer(fItem, answer({ answer: 'FAIL' }));
    }).toThrow(InspectionValidationError);
    expect(() => {
      validateAnswer(fItem, answer({ answer: 'FAIL', remarks: 'brake pedal sinks' }));
    }).toThrow(/photo/);
    expect(() => {
      validateAnswer(
        fItem,
        answer({ answer: 'FAIL', remarks: 'brake pedal sinks', photoDocumentIds: ['a', 'b'] }),
      );
    }).not.toThrow();
  });
});

describe('computeOverallResult — measurement honesty', () => {
  it('a recorded measurement never produces a fabricated PASS', () => {
    const items = [
      { item: item({ key: 'general', responseType: 'PASS_FAIL' }) },
      { item: item({ key: 'pressure', responseType: 'MEASUREMENT', unit: 'bar' }) },
    ];
    const answers = {
      general: answer({ itemKey: 'general', answer: 'PASS' }),
      pressure: answer({
        itemKey: 'pressure',
        answer: 'PASS',
        measurementValue: '110',
        measurementUnit: 'bar',
      }),
    };
    expect(computeOverallResult(items, answers)).toBe('PASS_WITH_ATTENTION');
    expect(unevaluatedMeasurements(items, answers)).toEqual(['pressure']);
  });

  it('FAIL anywhere dominates the whole report', () => {
    const items = [
      { item: item({ key: 'a' }) },
      { item: item({ key: 'b', responseType: 'MEASUREMENT' }) },
    ];
    const answers = {
      a: answer({ itemKey: 'a', answer: 'FAIL' }),
      b: answer({ itemKey: 'b', answer: 'PASS', measurementValue: '1', measurementUnit: 'bar' }),
    };
    expect(computeOverallResult(items, answers)).toBe('FAIL');
  });

  it('clean pass/fail answers without measurements can PASS', () => {
    const items = [{ item: item({ key: 'a' }) }];
    expect(computeOverallResult(items, { a: answer({ itemKey: 'a', answer: 'PASS' }) })).toBe(
      'PASS',
    );
  });
});

describe('unansweredRequiredItems — submission gate', () => {
  it('PENDING never passes for required items', () => {
    const items = [{ item: item({ key: 'a' }) }, { item: item({ key: 'b', required: false }) }];
    expect(
      unansweredRequiredItems(items, { a: answer({ itemKey: 'a', answer: 'PENDING' }) }),
    ).toEqual(['a']);
    expect(unansweredRequiredItems(items, {})).toEqual(['a']);
    expect(unansweredRequiredItems(items, { a: answer({ itemKey: 'a' }) })).toEqual([]);
  });
});

describe('criticalFindings — protective triggers', () => {
  it('a CRITICAL item failed with ON_FAIL is a finding', () => {
    const items = [{ item: item({ key: 'brakes', severity: 'CRITICAL', holdEffect: 'ON_FAIL' }) }];
    const findings = criticalFindings(items, { brakes: answer({ answer: 'FAIL' }) });
    expect(findings).toHaveLength(1);
    expect(findings[0]?.itemKey).toBe('brakes');
  });

  it('non-critical items never produce protective findings', () => {
    const items = [{ item: item({ key: 'paint', severity: 'MINOR', holdEffect: 'ON_FAIL' }) }];
    expect(
      criticalFindings(items, { paint: answer({ itemKey: 'paint', answer: 'FAIL' }) }),
    ).toHaveLength(0);
  });

  it('PASS and PENDING produce no findings', () => {
    const items = [{ item: item({ severity: 'CRITICAL', holdEffect: 'ON_FAIL' }) }];
    expect(criticalFindings(items, { brakes: answer({ answer: 'PASS' }) })).toHaveLength(0);
    expect(criticalFindings(items, { brakes: answer({ answer: 'PENDING' }) })).toHaveLength(0);
  });

  it('ON_ATTENTION triggers on ATTENTION answers only', () => {
    const items = [
      {
        item: item({
          severity: 'CRITICAL',
          holdEffect: 'ON_ATTENTION',
          responseType: 'PASS_FAIL_ATTENTION',
        }),
      },
    ];
    expect(criticalFindings(items, { brakes: answer({ answer: 'ATTENTION' }) })).toHaveLength(1);
    expect(criticalFindings(items, { brakes: answer({ answer: 'FAIL' }) })).toHaveLength(0);
  });
});
