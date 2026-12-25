import { describe, expect, it } from 'vitest';
import { assertValidItems } from '../../../src/modules/machinery/health/service.js';
import type { ChecklistItem } from '../../../src/modules/machinery/health/types.js';

const baseItem = (overrides: Record<string, unknown> = {}): ChecklistItem =>
  ({
    key: 'check_item_1',
    section: 'general',
    check: 'Inspect hydraulic hose for leaks',
    responseType: 'PASS_FAIL',
    required: true,
    naAllowed: false,
    severity: 'CRITICAL',
    holdEffect: 'ON_FAIL',
    competency: 'OPERATOR',
    ...overrides,
  }) as ChecklistItem;

describe('assertValidItems (starter library & custom templates)', () => {
  it('accepts items with check text and canonical enums', () => {
    expect(() => assertValidItems([baseItem()])).not.toThrow();
  });

  it('accepts starter-library items using description instead of check', () => {
    const item = baseItem({ check: undefined, description: 'Mast sections undamaged' });
    expect(() => assertValidItems([item])).not.toThrow();
  });

  it('accepts starter-library SAFETY_HOLD, severities, and competencies', () => {
    expect(() =>
      assertValidItems([
        baseItem({
          key: 'lt_mast_winch_cable',
          severity: 'HIGH',
          holdEffect: 'SAFETY_HOLD',
          competency: 'MACHINE_SUPERVISOR',
        }),
        baseItem({
          key: 'ext_load_test',
          severity: 'MEDIUM',
          holdEffect: 'NONE',
          competency: 'COMPETENT_PERSON_EXTERNAL',
        }),
        baseItem({
          key: 'low_decal',
          severity: 'LOW',
          holdEffect: 'NONE',
          competency: 'TRAINED_INSPECTOR',
        }),
        baseItem({
          key: 'info_note',
          severity: 'INFO',
          holdEffect: 'NONE',
          competency: 'OPERATOR',
        }),
      ]),
    ).not.toThrow();
  });

  it('rejects items missing both check and description', () => {
    expect(() => assertValidItems([baseItem({ check: '', description: '' })])).toThrow(
      /check text required/,
    );
  });

  it('rejects unknown holdEffect', () => {
    expect(() => assertValidItems([baseItem({ holdEffect: 'BOGUS_HOLD' })])).toThrow(
      /unknown hold effect/,
    );
  });

  it('rejects unknown severity', () => {
    expect(() => assertValidItems([baseItem({ severity: 'EXTREME' })])).toThrow(
      /unknown severity/,
    );
  });

  it('rejects unknown competency', () => {
    expect(() => assertValidItems([baseItem({ competency: 'INTERN' })])).toThrow(
      /unknown competency/,
    );
  });

  it('rejects ON_ATTENTION when responseType is not PASS_FAIL_ATTENTION', () => {
    expect(() =>
      assertValidItems([baseItem({ holdEffect: 'ON_ATTENTION', responseType: 'PASS_FAIL' })]),
    ).toThrow(/ON_ATTENTION requires a PASS_FAIL_ATTENTION/);
  });

  it('rejects duplicate item keys', () => {
    expect(() => assertValidItems([baseItem(), baseItem()])).toThrow(/duplicate item key/);
  });
});
