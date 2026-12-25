import { describe, expect, it } from 'vitest';
import { criticalFindings } from '../../../src/modules/machinery/inspection/validation.js';
import { analyzeRevisionWeakening } from '../../../src/modules/machinery/health/weakening.js';
import type { ChecklistItem } from '../../../src/modules/machinery/health/types.js';

const item = (overrides: Record<string, unknown> = {}): ChecklistItem =>
  ({
    key: 'lt_mast_winch_cable',
    section: 'mast',
    check: 'Mast winch cable undamaged',
    responseType: 'PASS_FAIL',
    required: true,
    naAllowed: false,
    severity: 'CRITICAL',
    holdEffect: 'SAFETY_HOLD',
    competency: 'OPERATOR',
    ...overrides,
  }) as unknown as ChecklistItem;

describe('SAFETY_HOLD & starter-library enum loophole guards', () => {
  it('triggers a critical finding when a SAFETY_HOLD item answers FAIL', () => {
    const findings = criticalFindings(
      [{ item: item() }],
      {
        lt_mast_winch_cable: {
          itemKey: 'lt_mast_winch_cable',
          answer: 'FAIL',
          answeredByEmployeeId: '00000000-0000-4000-8000-000000000001',
          serverRecordedAt: new Date().toISOString(),
        },
      },
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]?.itemKey).toBe('lt_mast_winch_cable');
    expect(findings[0]?.holdEffect).toBe('SAFETY_HOLD');
  });

  it('detects weakening when SAFETY_HOLD is softened to NONE', () => {
    const findings = analyzeRevisionWeakening(
      [item({ holdEffect: 'SAFETY_HOLD' })],
      [item({ holdEffect: 'NONE' })],
    );
    expect(findings.some((f) => f.kind === 'HOLD_EFFECT_WEAKENED')).toBe(true);
  });

  it('detects weakening when HIGH severity is lowered to MEDIUM', () => {
    const findings = analyzeRevisionWeakening(
      [item({ severity: 'HIGH' })],
      [item({ severity: 'MEDIUM' })],
    );
    expect(findings.some((f) => f.kind === 'SEVERITY_LOWERED')).toBe(true);
  });
});
