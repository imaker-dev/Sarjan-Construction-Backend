import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  MACHINERY_OPERATION_BUNDLE_V1,
  MACHINERY_OPERATION_BUNDLE_V2,
  MACHINERY_OPERATION_BUNDLE_CURRENT,
  MACHINERY_BUNDLE_V2_ADDITIONS,
  MACHINERY_BUNDLE_V3_ADDITIONS,
  MACHINERY_OPERATION_BUNDLE_V3,
  MACHINERY_BUNDLE_V4_ADDITIONS,
  MACHINERY_OPERATION_BUNDLE_V4,
  MACHINERY_OPERATION_BUNDLE_V5,
  MACHINERY_BUNDLE_V5_ADDITIONS,
  MACHINERY_OPERATION_BUNDLE_V6,
  MACHINERY_BUNDLE_V6_ADDITIONS,
  MACHINERY_OPERATION_BUNDLE_V7,
  MACHINERY_BUNDLE_V7_ADDITIONS,
  MACHINERY_OPERATION_BUNDLE_V8,
  MACHINERY_BUNDLE_V8_ADDITIONS,
  MACHINERY_REQUESTER_SEEDED_KEYS,
  MACHINERY_BUNDLE_CURRENT_KEY_SET,
  MACHINERY_BUNDLE_VERSION,
  MACHINERY_BUNDLE_CURRENT_VERSION,
} from '../../../src/modules/setup/machinery-bundle.js';

// Drift guard: the versioned bundle constant, the planning manifest, and the
// catalogue migration must describe exactly the same 280 keys — the three
// artifacts can never silently diverge.
const manifest = JSON.parse(
  readFileSync('docs/machinery/PHASE1-OPERATION-MANIFEST.json', 'utf8'),
) as { operations: { key: string }[] };
const migrationSql = readFileSync(
  'prisma/migrations/20270207000000_machinery_phase1_catalogue/migration.sql',
  'utf8',
);

const LEGACY_KEYS = [
  'MACHINERY_ALLOCATION_REVIEW',
  'MACHINERY_BOOKING_REQUEST',
  'MACHINERY_CHECK_IN_OUT_RECORD',
  'MACHINERY_DAILY_LOG_SUBMIT',
  'MACHINERY_FUEL_RECORD',
  'MACHINERY_MAINTENANCE_REQUEST',
  'PROJECT_MACHINERY_REPORT_VIEW',
];

describe('Machinery bundle integrity', () => {
  it('the bundle holds exactly 280 distinct keys, matching the supplied manifest exactly', () => {
    expect(MACHINERY_BUNDLE_VERSION).toBe(1);
    expect(MACHINERY_OPERATION_BUNDLE_V1).toHaveLength(280);
    expect(new Set(MACHINERY_OPERATION_BUNDLE_V1).size).toBe(280);
    const manifestKeys = manifest.operations.map((o) => o.key).sort();
    expect([...MACHINERY_OPERATION_BUNDLE_V1].sort()).toEqual(manifestKeys);
  });

  it('every bundle key is seeded by the catalogue migration', () => {
    for (const key of MACHINERY_OPERATION_BUNDLE_V1) {
      expect(migrationSql).toContain(`'${key}'`);
    }
  });

  it('the migration inserts exactly 280 machinery rows and never relabels sensitivity for inheritance', () => {
    const rowCount = (migrationSql.match(/'MACHINERY_[A-Z_]+'/g) ?? []).length;
    expect(rowCount).toBe(280);
    // No key is both sensitive and leadership-inheritable (the platform
    // rejects the combination at catalogue level).
    const matches = migrationSql.match(/'\s*,\s*true\s*,\s*true\s*,/g) ?? [];
    expect(matches).toHaveLength(0);
  });

  it('the seven legacy speculative keys are NOT in the bundle', () => {
    for (const key of LEGACY_KEYS) {
      expect(MACHINERY_OPERATION_BUNDLE_V1).not.toContain(key);
    }
  });

  it('bundle V2 adds exactly the three registration-review keys, preserving V1 immutably', () => {
    expect(MACHINERY_OPERATION_BUNDLE_V2).toHaveLength(283);
    expect(new Set(MACHINERY_OPERATION_BUNDLE_V2).size).toBe(283);
    // V1 is never mutated — the first 280 keys are exactly the V1 bundle in order.
    expect([...MACHINERY_OPERATION_BUNDLE_V2].slice(0, 280)).toEqual([
      ...MACHINERY_OPERATION_BUNDLE_V1,
    ]);
    expect(MACHINERY_BUNDLE_V2_ADDITIONS).toEqual([
      'MACHINERY_REGISTRATION_REVIEW',
      'MACHINERY_REGISTRATION_RETURN',
      'MACHINERY_REGISTRATION_ACCEPT',
    ]);
    for (const key of MACHINERY_BUNDLE_V2_ADDITIONS) {
      expect(MACHINERY_BUNDLE_CURRENT_KEY_SET.has(key)).toBe(true);
    }
  });

  it('bundle V3 adds exactly the three machine-health collaboration keys, preserving V2 immutably', () => {
    expect(MACHINERY_OPERATION_BUNDLE_V3).toHaveLength(286);
    expect(new Set(MACHINERY_OPERATION_BUNDLE_V3).size).toBe(286);
    // V2 is never mutated — the first 283 keys are exactly the V2 bundle in order.
    expect([...MACHINERY_OPERATION_BUNDLE_V3].slice(0, 283)).toEqual([
      ...MACHINERY_OPERATION_BUNDLE_V2,
    ]);
    expect(MACHINERY_BUNDLE_V3_ADDITIONS).toEqual([
      'MACHINERY_LIBRARY_VIEW',
      'MACHINERY_CHECKLIST_OVERRIDE_PROPOSE',
      'MACHINERY_CHECKLIST_CRITICAL_OVERRIDE_REVIEW',
    ]);
    for (const key of MACHINERY_BUNDLE_V3_ADDITIONS) {
      expect(MACHINERY_BUNDLE_CURRENT_KEY_SET.has(key)).toBe(true);
    }
    // catalogue rows exist in the Phase-A migration
    const sql = readFileSync(
      'prisma/migrations/20270211000000_machine_health_phase_a/migration.sql',
      'utf8',
    );
    for (const key of MACHINERY_BUNDLE_V3_ADDITIONS) {
      expect(sql).toContain(key);
    }
  });

  it('bundle V4 adds exactly the one machine-health B1 placement key, preserving V3 immutably', () => {
    expect(MACHINERY_OPERATION_BUNDLE_V4).toHaveLength(287);
    expect(new Set(MACHINERY_OPERATION_BUNDLE_V4).size).toBe(287);
    // V3 is never mutated — the first 286 keys are exactly the V3 bundle in order.
    expect([...MACHINERY_OPERATION_BUNDLE_V4].slice(0, 286)).toEqual([
      ...MACHINERY_OPERATION_BUNDLE_V3,
    ]);
    expect(MACHINERY_BUNDLE_V4_ADDITIONS).toEqual(['MACHINERY_PLACEMENT_RECORD']);
    // CURRENT advanced to V5 with B3 — the V4 bundle itself is immutable.
    for (const key of MACHINERY_BUNDLE_V4_ADDITIONS) {
      expect(MACHINERY_BUNDLE_CURRENT_KEY_SET.has(key)).toBe(true);
    }
    // catalogue row exists in the B1 migration
    const sql = readFileSync(
      'prisma/migrations/20270213000000_machine_health_b1/migration.sql',
      'utf8',
    );
    for (const key of MACHINERY_BUNDLE_V4_ADDITIONS) {
      expect(sql).toContain(key);
    }
  });

  it('bundle V5 adds exactly the two machine-health B3 examination keys, preserving V4 immutably', () => {
    expect(MACHINERY_OPERATION_BUNDLE_V5).toHaveLength(289);
    expect(new Set(MACHINERY_OPERATION_BUNDLE_V5).size).toBe(289);
    // V4 is never mutated — the first 287 keys are exactly the V4 bundle in order.
    expect([...MACHINERY_OPERATION_BUNDLE_V5].slice(0, 287)).toEqual([
      ...MACHINERY_OPERATION_BUNDLE_V4,
    ]);
    expect(MACHINERY_BUNDLE_V5_ADDITIONS).toEqual([
      'MACHINERY_EXTERNAL_EXAM_RECORD',
      'MACHINERY_EXTERNAL_EXAM_VERIFY',
    ]);
    // CURRENT advanced to V6 with booking M1 — the V5 bundle itself is immutable.
    for (const key of MACHINERY_BUNDLE_V5_ADDITIONS) {
      expect(MACHINERY_BUNDLE_CURRENT_KEY_SET.has(key)).toBe(true);
    }
    // catalogue rows exist in the B3 migration
    const sql = readFileSync(
      'prisma/migrations/20270221000000_machine_health_b3_and_suspension/migration.sql',
      'utf8',
    );
    for (const key of MACHINERY_BUNDLE_V5_ADDITIONS) {
      expect(sql).toContain(key);
    }
    // RETURN_TO_SERVICE_AUTHORIZE and SAFETY_HOLD_RELEASE predate B3 (V1 base
    // catalogue) — V5 deliberately does not duplicate them.
    expect(MACHINERY_BUNDLE_V5_ADDITIONS).not.toContain('MACHINERY_RETURN_TO_SERVICE_AUTHORIZE');
    expect(MACHINERY_BUNDLE_CURRENT_KEY_SET.has('MACHINERY_RETURN_TO_SERVICE_AUTHORIZE')).toBe(true);
    expect(MACHINERY_BUNDLE_CURRENT_KEY_SET.has('MACHINERY_SAFETY_HOLD_RELEASE')).toBe(true);
  });

  it('bundle V6 adds exactly the two booking request hold/resume keys, preserving V5 immutably', () => {
    expect(MACHINERY_OPERATION_BUNDLE_V6).toHaveLength(291);
    expect(new Set(MACHINERY_OPERATION_BUNDLE_V6).size).toBe(291);
    // V5 is never mutated — the first 289 keys are exactly the V5 bundle in order.
    expect([...MACHINERY_OPERATION_BUNDLE_V6].slice(0, 289)).toEqual([
      ...MACHINERY_OPERATION_BUNDLE_V5,
    ]);
    expect(MACHINERY_BUNDLE_V6_ADDITIONS).toEqual([
      'MACHINERY_REQUEST_HOLD',
      'MACHINERY_REQUEST_RESUME',
    ]);
    for (const key of MACHINERY_BUNDLE_V6_ADDITIONS) {
      expect(MACHINERY_BUNDLE_CURRENT_KEY_SET.has(key)).toBe(true);
    }
    // catalogue rows exist in the booking M1 migration; both are blocking
    // decisions and stay non-leadership-inheritable (REJECT precedent).
    const sql = readFileSync(
      'prisma/migrations/20270225000000_machine_booking_m1/migration.sql',
      'utf8',
    );
    for (const key of MACHINERY_BUNDLE_V6_ADDITIONS) {
      expect(sql).toContain(key);
      const row = sql.split(/\r?\n/).find((l) => l.includes(`'${key}'`)) ?? '';
      expect(row.trimEnd().endsWith('FALSE)')).toBe(true);
    }
  });

  it('bundle V7 adds exactly the eight work-evidence M6 keys, preserving V6 immutably', () => {
    expect(MACHINERY_OPERATION_BUNDLE_V7).toHaveLength(299);
    expect(new Set(MACHINERY_OPERATION_BUNDLE_V7).size).toBe(299);
    expect([...MACHINERY_OPERATION_BUNDLE_V7].slice(0, 291)).toEqual([
      ...MACHINERY_OPERATION_BUNDLE_V6,
    ]);
    expect(MACHINERY_BUNDLE_V7_ADDITIONS).toEqual([
      'MACHINERY_WORK_REPORT_VIEW',
      'MACHINERY_WORK_REPORT_DRAFT',
      'MACHINERY_WORK_REPORT_SUBMIT',
      'MACHINERY_COMPLETION_DISPUTE_RESOLVE',
      'MACHINERY_OPERATOR_SITE_SUSPEND',
      'MACHINERY_OPERATOR_SITE_REINSTATE',
      'MACHINERY_BOOKING_ADJUSTMENT_PROPOSE',
      'MACHINERY_BOOKING_ADJUSTMENT_DECIDE',
    ]);
    // CURRENT advanced to V8 with fuel F1 — the V7 bundle itself is immutable.
    for (const key of MACHINERY_BUNDLE_V7_ADDITIONS) {
      expect(MACHINERY_BUNDLE_CURRENT_KEY_SET.has(key)).toBe(true);
    }
    const sql = readFileSync(
      'prisma/migrations/20270228000000_machine_work_evidence_m6/migration.sql',
      'utf8',
    );
    for (const key of MACHINERY_BUNDLE_V7_ADDITIONS) {
      expect(sql).toContain(key);
    }
    // Decision keys are non-leadership-inheritable; PROPOSE may inherit.
    const decideRow = sql.split(/\r?\n/).find((l) => l.includes('MACHINERY_BOOKING_ADJUSTMENT_DECIDE')) ?? '';
    expect(decideRow.trimEnd().endsWith('FALSE)')).toBe(true);
    const disputeRow = sql.split(/\r?\n/).find((l) => l.includes('MACHINERY_COMPLETION_DISPUTE_RESOLVE')) ?? '';
    expect(disputeRow.trimEnd().endsWith('FALSE)')).toBe(true);
    // Requester-side review keys are in the catalogue migration and seeded
    // at requesting departments — but NEVER in the machinery bundle.
    for (const key of ['MACHINERY_COMPLETION_REVIEW', 'MACHINERY_COMPLETION_REVIEW_DELEGATE']) {
      expect(sql).toContain(key);
      expect(MACHINERY_REQUESTER_SEEDED_KEYS).toContain(key);
      expect(MACHINERY_BUNDLE_CURRENT_KEY_SET.has(key)).toBe(false);
    }
  });

  it('bundle V8 adds exactly the four fuel F1 keys, preserving V7 immutably', () => {
    expect(MACHINERY_BUNDLE_CURRENT_VERSION).toBe(8);
    expect(MACHINERY_OPERATION_BUNDLE_CURRENT).toBe(MACHINERY_OPERATION_BUNDLE_V8);
    expect(MACHINERY_OPERATION_BUNDLE_V8).toHaveLength(303);
    expect(new Set(MACHINERY_OPERATION_BUNDLE_V8).size).toBe(303);
    // V7 is never mutated — the first 299 keys are exactly the V7 bundle in order.
    expect([...MACHINERY_OPERATION_BUNDLE_V8].slice(0, 299)).toEqual([
      ...MACHINERY_OPERATION_BUNDLE_V7,
    ]);
    expect(MACHINERY_BUNDLE_V8_ADDITIONS).toEqual([
      'MACHINERY_FUEL_STORAGE_MANAGE',
      'MACHINERY_FUEL_STOCK_RECEIVE',
      'MACHINERY_FUEL_STOCK_ADJUST',
      'MACHINERY_FUEL_TRANSFER_RECORD',
    ]);
    for (const key of MACHINERY_BUNDLE_V8_ADDITIONS) {
      expect(MACHINERY_BUNDLE_CURRENT_KEY_SET.has(key)).toBe(true);
    }
    // Catalogue rows exist in the fuel F1 migration; all four are recording
    // class — leadership-inheritable (TRUE). Decision power stays on the
    // pre-existing VARIANCE_REVIEW / REVERSAL_APPROVE keys, never in V8.
    const sql = readFileSync(
      'prisma/migrations/20270302000000_machine_fuel_f1/migration.sql',
      'utf8',
    );
    for (const key of MACHINERY_BUNDLE_V8_ADDITIONS) {
      expect(sql).toContain(key);
      const row = sql.split(/\r?\n/).find((l) => l.includes(`'${key}'`)) ?? '';
      expect(/TRUE\),?$/.test(row.trimEnd())).toBe(true);
    }
    for (const decisionKey of [
      'MACHINERY_FUEL_VARIANCE_REVIEW',
      'MACHINERY_FUEL_TRANSACTION_REVERSAL_APPROVE',
    ]) {
      expect(MACHINERY_BUNDLE_V8_ADDITIONS).not.toContain(decisionKey);
    }
    // The migration backfills existing machinery departments additively —
    // ON CONFLICT DO NOTHING so deliberate disables are never re-activated.
    expect(sql).toContain('ON CONFLICT ("companyId", "departmentId", "operationKey") DO NOTHING');
  });

  it('the machine-onboarding migration seeds the three V2 keys with reviewed inheritance', () => {
    const onboardingSql = readFileSync(
      'prisma/migrations/20270209000000_machine_onboarding/migration.sql',
      'utf8',
    );
    for (const key of MACHINERY_BUNDLE_V2_ADDITIONS) {
      expect(onboardingSql).toContain(key);
    }
    // REVIEW/RETURN are leadership-inheritable (PI/PD boundary review);
    // ACCEPT is a high-impact final decision and stays non-inheritable.
    const acceptRow =
      onboardingSql.split(/\r?\n/).find((l) => l.includes('MACHINERY_REGISTRATION_ACCEPT')) ?? '';
    expect(acceptRow.trimEnd().endsWith('FALSE)')).toBe(true);
  });

  it('the eight reviewed sensitive keys are present and exactly these', () => {
    const sensitive = [
      'MACHINERY_OPERATOR_SENSITIVE_DOCUMENT_VIEW',
      'MACHINERY_OPERATOR_ELIGIBILITY_VIEW',
      'MACHINERY_PURCHASE_DETAILS_VIEW',
      'MACHINERY_RENTAL_COST_VIEW',
      'MACHINERY_PAYMENT_STATUS_VIEW',
      'MACHINERY_MAINTENANCE_COST_REPORT_VIEW',
      'MACHINERY_RENTAL_COST_REPORT_VIEW',
      'MACHINERY_AUDIT_VIEW',
    ];
    for (const key of sensitive) {
      expect(MACHINERY_OPERATION_BUNDLE_V1).toContain(key);
    }
    // Cross-check against the migration metadata: sensitive rows carry true
    // in the sensitive column — count them directly.
    const sensitiveRows = migrationSql
      .split('\n')
      .filter((line) => /^\s*\('MACHINERY_/.test(line) && line.includes(',TRUE,'));
    expect(sensitiveRows).toHaveLength(8);
  });
});
