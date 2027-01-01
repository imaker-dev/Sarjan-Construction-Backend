import { describe, it, expect } from 'vitest';
import { DEFAULT_SAFETY_RECORD_TYPES } from '../../../src/modules/setup/safety-record-defaults.js';
import {
  reconcileDefaultSafetyRecordTypes,
  type SafetyRecordTypeReconcileTx,
} from '../../../src/modules/setup/reconcile.js';
import { assertValidFormSchema } from '../../../src/modules/form/schema-validation.js';

const KEY_RE = /^[a-z][a-z0-9-]{1,79}$/;

interface Row extends Record<string, unknown> {
  id: string;
}

function makeFakeTx(companies: { id: string; isPlatform: boolean }[]) {
  const recordTypes: Row[] = [];
  const versions: Row[] = [];
  const ops: string[] = [];
  let seq = 0;

  const tx: SafetyRecordTypeReconcileTx = {
    company: {
      findMany: async ({ where }) =>
        companies.filter((c) => c.isPlatform === where.isPlatform).map((c) => ({ id: c.id })),
    },
    safetyRecordType: {
      findMany: async ({ where }) =>
        recordTypes
          .filter((r) => r.companyId === where.companyId)
          .map((r) => ({ key: r.key as string })),
      create: async ({ data }) => {
        // Must start with null currentVersionId before version row exists (triple FK).
        ops.push(`createType:${data.key}:${data.currentVersionId ?? 'null'}`);
        const row: Row = { id: `srt-${++seq}`, ...data };
        recordTypes.push(row);
        return { id: row.id };
      },
      update: async ({ where, data }) => {
        const row = recordTypes.find((r) => r.id === where.id);
        if (!row) throw new Error('SafetyRecordType not found');
        ops.push(`updateType:${row.key}:${data.currentVersionId}`);
        Object.assign(row, data);
        return { id: row.id };
      },
    },
    safetyRecordTypeVersion: {
      create: async ({ data }) => {
        ops.push(`createVersion:${data.recordTypeId}:v${data.revision}`);
        const row: Row = { id: `srtv-${++seq}`, ...data };
        versions.push(row);
        return { id: row.id };
      },
    },
  };

  return { tx, recordTypes, versions, ops };
}

describe('DEFAULT_SAFETY_RECORD_TYPES', () => {
  it('contains unique, valid keys and descriptors passing assertValidFormSchema', () => {
    expect(DEFAULT_SAFETY_RECORD_TYPES.length).toBeGreaterThan(0);
    const seen = new Set<string>();
    for (const tpl of DEFAULT_SAFETY_RECORD_TYPES) {
      expect(KEY_RE.test(tpl.key)).toBe(true);
      expect(seen.has(tpl.key)).toBe(false);
      seen.add(tpl.key);
      expect(tpl.name.trim().length).toBeGreaterThan(0);
      expect(tpl.name.length).toBeLessThanOrEqual(200);
      expect(tpl.description.length).toBeLessThanOrEqual(1000);
      expect(() => assertValidFormSchema(tpl.descriptor)).not.toThrow();
    }
  });

  it('includes daily-safety-checklist directly acceptable by PI/PD', () => {
    const daily = DEFAULT_SAFETY_RECORD_TYPES.find((t) => t.key === 'daily-safety-checklist');
    expect(daily).toBeDefined();
    expect(daily?.requireSafetyVerification).toBe(false);
  });
});

describe('reconcileDefaultSafetyRecordTypes', () => {
  it('provisions ACTIVE types with pinned revision 1 versions respecting the triple FK order', async () => {
    const { tx, recordTypes, versions, ops } = makeFakeTx([
      { id: 'c-platform', isPlatform: true },
      { id: 'c-1', isPlatform: false },
    ]);

    const added = await reconcileDefaultSafetyRecordTypes(tx);
    expect(added).toBe(DEFAULT_SAFETY_RECORD_TYPES.length);
    expect(recordTypes.every((r) => r.companyId === 'c-1')).toBe(true);
    expect(recordTypes.every((r) => r.status === 'ACTIVE' && r.latestRevision === 1)).toBe(true);
    expect(versions).toHaveLength(DEFAULT_SAFETY_RECORD_TYPES.length);

    for (const rt of recordTypes) {
      const v = versions.find((row) => row.recordTypeId === rt.id && row.companyId === 'c-1');
      expect(v).toBeDefined();
      expect(v?.revision).toBe(1);
      expect(rt.currentVersionId).toBe(v?.id);
    }

    // First type must be created with null currentVersionId before its version row and update.
    const firstKey = DEFAULT_SAFETY_RECORD_TYPES[0]!.key;
    expect(ops[0]).toBe(`createType:${firstKey}:null`);
    expect(ops[1]).toMatch(/^createVersion:srt-1:v1$/);
    expect(ops[2]).toMatch(new RegExp(`^updateType:${firstKey}:srtv-2$`));
  });

  it('is idempotent and preserves existing keys without overwriting them', async () => {
    const { tx, recordTypes, versions } = makeFakeTx([{ id: 'c-1', isPlatform: false }]);
    recordTypes.push({
      id: 'existing-1',
      companyId: 'c-1',
      key: 'daily-safety-checklist',
      name: 'Custom Daily Checklist',
      status: 'RETIRED',
      latestRevision: 3,
      currentVersionId: 'existing-v3',
    });

    const firstRun = await reconcileDefaultSafetyRecordTypes(tx);
    expect(firstRun).toBe(DEFAULT_SAFETY_RECORD_TYPES.length - 1);

    const existing = recordTypes.find((r) => r.id === 'existing-1');
    expect(existing?.name).toBe('Custom Daily Checklist');
    expect(existing?.status).toBe('RETIRED');
    expect(versions.some((v) => v.recordTypeId === 'existing-1')).toBe(false);

    const secondRun = await reconcileDefaultSafetyRecordTypes(tx);
    expect(secondRun).toBe(0);
  });
});
