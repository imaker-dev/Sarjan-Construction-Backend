// Unit coverage for the daily-record descriptor machinery: WHEN_OPS
// visibility evaluation and the shared persistence-free descriptor validator
// reuse contract.
import { describe, it, expect } from 'vitest';
import { fieldVisible } from '../../../src/modules/safety/records/service.js';
import { assertValidFormSchema } from '../../../src/modules/form/schema-validation.js';

describe('fieldVisible — WHEN_OPS evaluation over draft values', () => {
  const spec = (when: unknown) => ({
    key: 'dependent',
    type: 'NUMBER',
    label: 'Dependent',
    when: when as { field: string; op: string; value?: unknown },
  });

  it('EQ/NE compare strictly', () => {
    const eq = spec({ field: 'flag', op: 'EQ', value: false });
    expect(fieldVisible(eq, { flag: false })).toBe(true);
    expect(fieldVisible(eq, { flag: true })).toBe(false);
    const ne = spec({ field: 'flag', op: 'NE', value: false });
    expect(fieldVisible(ne, { flag: true })).toBe(true);
  });

  it('EMPTY/NOT_EMPTY treat undefined, null, empty string and empty array as empty', () => {
    const empty = spec({ field: 'x', op: 'EMPTY' });
    expect(fieldVisible(empty, {})).toBe(true);
    expect(fieldVisible(empty, { x: null })).toBe(true);
    expect(fieldVisible(empty, { x: '' })).toBe(true);
    expect(fieldVisible(empty, { x: [] })).toBe(true);
    expect(fieldVisible(empty, { x: 0 })).toBe(false);
    const notEmpty = spec({ field: 'x', op: 'NOT_EMPTY' });
    expect(fieldVisible(notEmpty, { x: 'v' })).toBe(true);
    expect(fieldVisible(notEmpty, {})).toBe(false);
  });

  it('IN/NOT_IN require array operands', () => {
    const inS = spec({ field: 'sev', op: 'IN', value: ['HIGH', 'CRITICAL'] });
    expect(fieldVisible(inS, { sev: 'HIGH' })).toBe(true);
    expect(fieldVisible(inS, { sev: 'LOW' })).toBe(false);
  });

  it('numeric comparisons only apply to numbers', () => {
    const gt = spec({ field: 'n', op: 'GT', value: 5 });
    expect(fieldVisible(gt, { n: 6 })).toBe(true);
    expect(fieldVisible(gt, { n: 5 })).toBe(false);
    expect(fieldVisible(gt, { n: '6' })).toBe(false);
  });

  it('no when clause means always visible', () => {
    expect(fieldVisible({ key: 'a', type: 'TEXT', label: 'A' }, {})).toBe(true);
  });
});

describe('assertValidFormSchema — the shared descriptor validator', () => {
  it('is persistence-free and rejects malformed descriptors', () => {
    // The reuse contract: the validator must be callable with zero database
    // or workflow context — it only throws OrgValidationError.
    const valid = () => {
      assertValidFormSchema({ fields: [{ key: 'ok_field', type: 'BOOLEAN', label: 'Ok' }] });
    };
    expect(valid).not.toThrow();
    const badKey = () => {
      assertValidFormSchema({ fields: [{ key: 'Bad Key', type: 'BOOLEAN', label: 'x' }] });
    };
    expect(badKey).toThrow();
    const badType = () => {
      assertValidFormSchema({ fields: [{ key: 'a', type: 'NOT_A_TYPE', label: 'x' }] });
    };
    expect(badType).toThrow();
    const unknownTopLevel = () => {
      assertValidFormSchema({ fields: [], evil: true });
    };
    expect(unknownTopLevel).toThrow();
    // Cyclic when dependencies are rejected.
    const cyclic = () => {
      assertValidFormSchema({
        fields: [
          { key: 'a', type: 'BOOLEAN', label: 'a', when: { field: 'b', op: 'EQ', value: true } },
          { key: 'b', type: 'BOOLEAN', label: 'b', when: { field: 'a', op: 'EQ', value: true } },
        ],
      });
    };
    expect(cyclic).toThrow();
  });
});
