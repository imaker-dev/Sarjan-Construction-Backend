import { describe, expect, it } from 'vitest';
import {
  ConflictError,
  DomainValidationError,
  ForbiddenError,
} from '../../../src/common/errors/app-error.js';
import type {
  SequenceRepos,
  SequenceUnitOfWork,
} from '../../../src/modules/sequence/repository.js';
import { SequenceService } from '../../../src/modules/sequence/service.js';
import {
  PREDEFINED_SEQUENCES,
  currentResetPeriod,
  formatSequenceCode,
  type CodeSequenceRecord,
  type SequenceEntityKey,
} from '../../../src/modules/sequence/types.js';
import type { ActorContext } from '../../../src/modules/organization/types.js';

const COMPANY_ID = '00000000-0000-4000-8000-000000000001';
const actor: ActorContext = { actorId: 'principal-1', actorType: 'USER' };

function makeStubUow(opts: { isAdmin?: boolean; companyCode?: string } = {}) {
  const store = new Map<SequenceEntityKey, CodeSequenceRecord>();
  const isAdmin = opts.isAdmin ?? true;
  const companyCode = opts.companyCode ?? 'BBINFRA';

  const repos: SequenceRepos = {
    tx: {} as never,
    sequences: {
      listByCompany: async () => [...store.values()],
      findByKey: async (_c, key) => store.get(key) ?? null,
      seedMissing: async (companyId) => {
        const now = new Date('2026-12-12T00:00:00.000Z');
        for (const d of PREDEFINED_SEQUENCES) {
          if (!store.has(d.entityKey)) {
            store.set(d.entityKey, {
              id: `seq-${d.entityKey}`,
              companyId,
              entityKey: d.entityKey,
              prefix: d.prefix,
              separator: d.separator,
              tokenPattern: d.tokenPattern,
              padding: d.padding,
              nextNumber: 1n,
              resetPolicy: d.resetPolicy,
              lastResetPeriod: null,
              allowManualOverride: d.allowManualOverride,
              isActive: true,
              updatedByPrincipalId: null,
              version: 0,
              createdAt: now,
              updatedAt: now,
            });
          }
        }
      },
      updateIfVersion: async (_c, key, expectedVersion, data) => {
        const row = store.get(key);
        if (row?.version !== expectedVersion) return null;
        const updated: CodeSequenceRecord = {
          ...row,
          ...data,
          version: row.version + 1,
          updatedAt: new Date(),
        };
        store.set(key, updated);
        return updated;
      },
      allocateNext: async (companyId, key, now) => {
        if (!store.has(key)) {
          await repos.sequences.seedMissing(companyId);
        }
        const row = store.get(key);
        if (!row) throw new Error('sequence row missing after seed');
        const period = currentResetPeriod(row.resetPolicy, now);
        let allocated: bigint;
        if (row.resetPolicy !== 'NEVER' && (row.lastResetPeriod ?? '') !== (period ?? '')) {
          allocated = 1n;
          row.nextNumber = 2n;
          row.lastResetPeriod = period;
        } else {
          allocated = row.nextNumber;
          row.nextNumber += 1n;
        }
        return {
          serial: allocated,
          prefix: row.prefix,
          separator: row.separator,
          tokenPattern: row.tokenPattern,
          padding: row.padding,
          allowManualOverride: row.allowManualOverride,
          isActive: row.isActive,
        };
      },
    },
    access: {
      hasAdminRole: async () => isAdmin,
    },
    companies: {
      findCode: async () => companyCode,
    },
    audit: {
      record: async () => undefined,
    },
  };

  const uow: SequenceUnitOfWork = {
    run: (fn) => fn(repos),
    read: (fn) => fn(repos),
  };

  return { uow, store };
}

describe('Sequence formatting & tokens', () => {
  it('formats prefix, tokens ({COMP}, {PROJ}, {SITE}, {YYYY}, {YY}, {MM}), and zero-padding', () => {
    const now = new Date('2026-12-12T00:00:00.000Z');
    const code = formatSequenceCode(
      {
        prefix: 'site',
        separator: '-',
        tokenPattern: '{COMP}-{PROJ}-{YYYY}{MM}',
        padding: 4,
      },
      7,
      { companyCode: 'bbinfra', projectCode: 'sky', now },
    );
    expect(code).toBe('SITE-BBINFRA-SKY-202612-0007');
  });

  it('computes period strings for NEVER, YEARLY, and MONTHLY', () => {
    const d = new Date('2026-04-05T00:00:00.000Z');
    expect(currentResetPeriod('NEVER', d)).toBeNull();
    expect(currentResetPeriod('YEARLY', d)).toBe('2026');
    expect(currentResetPeriod('MONTHLY', d)).toBe('2026-04');
  });
});

describe('SequenceService', () => {
  const fixedNow = () => new Date('2026-12-12T00:00:00.000Z');

  it('seeds all 16 predefined sequences on list and returns live previews', async () => {
    const { uow } = makeStubUow();
    const svc = new SequenceService(uow, fixedNow);
    const res = await svc.listSequences(actor, COMPANY_ID);
    expect(res.items).toHaveLength(16);
    const labour = res.items.find((i) => i.entityKey === 'LABOUR');
    expect(labour).toMatchObject({
      prefix: 'LAB',
      padding: 5,
      nextNumber: '1',
      nextPreview: 'LAB-00001',
      allowManualOverride: false,
    });
    const hazard = res.items.find((i) => i.entityKey === 'SAFETY_HAZARD');
    expect(hazard?.nextPreview).toBe('HAZ-2026-00001');
  });

  it('denies non-admin callers (403 Forbidden)', async () => {
    const { uow } = makeStubUow({ isAdmin: false });
    const svc = new SequenceService(uow, fixedNow);
    await expect(svc.listSequences(actor, COMPANY_ID)).rejects.toThrow(ForbiddenError);
    await expect(
      svc.updateSequence(actor, COMPANY_ID, 'PROJECT', {
        prefix: 'P',
        expectedVersion: 0,
      }),
    ).rejects.toThrow(ForbiddenError);
  });

  it('updates sequence config with optimistic concurrency and previews custom tokens', async () => {
    const { uow } = makeStubUow();
    const svc = new SequenceService(uow, fixedNow);
    await svc.listSequences(actor, COMPANY_ID);

    const updated = await svc.updateSequence(actor, COMPANY_ID, 'CONTRACTOR', {
      prefix: 'VND',
      separator: '/',
      tokenPattern: '{COMP}-{YY}',
      padding: 3,
      nextNumber: 25,
      resetPolicy: 'YEARLY',
      allowManualOverride: false,
      expectedVersion: 0,
    });
    expect(updated.nextPreview).toBe('VND/BBINFRA-26/025');
    expect(updated.version).toBe(1);

    await expect(
      svc.updateSequence(actor, COMPANY_ID, 'CONTRACTOR', {
        prefix: 'CON',
        expectedVersion: 0,
      }),
    ).rejects.toThrow(ConflictError);

    const prev = await svc.previewSequence(actor, COMPANY_ID, 'CONTRACTOR', {
      projectCode: 'SKY',
      tokenPattern: '{PROJ}-{MM}',
      nextNumber: 9,
    });
    expect(prev.preview).toBe('VND/SKY-12/009');
  });

  it('rejects blank prefix on update', async () => {
    const { uow } = makeStubUow();
    const svc = new SequenceService(uow, fixedNow);
    await expect(
      svc.updateSequence(actor, COMPANY_ID, 'EMPLOYEE', {
        prefix: '   ',
        expectedVersion: 0,
      }),
    ).rejects.toThrow(DomainValidationError);
  });
});
