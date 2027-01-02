import { describe, expect, it, vi } from 'vitest';
import { MachineFuelService } from '../../../src/modules/machinery/fuel/service.js';
import { ForbiddenError } from '../../../src/common/errors/app-error.js';

function makeService({
  scopes,
  isOwner = false,
  depts = [{ id: 'dept-m1', siteId: 'site-1', projectId: 'proj-1' }],
  effectiveDepts = new Set(['dept-m1']),
  existingVersion = 0,
}: {
  scopes: {
    companyWide: boolean;
    siteIds: string[];
    projectIds: string[];
    headOfficeIds: string[];
    departmentIds: string[];
  } | null;
  isOwner?: boolean;
  depts?: Array<{ id: string; siteId?: string | null; projectId?: string | null }>;
  effectiveDepts?: Set<string>;
  existingVersion?: number;
}) {
  const create = vi.fn().mockResolvedValue({
    id: 'cfg-1',
    companyId: 'comp-1',
    directIssueEnabled: true,
    version: existingVersion + 1,
  });
  const updateMany = vi.fn().mockResolvedValue({ count: 1 });
  const findUniqueOrThrow = vi.fn().mockResolvedValue({
    id: 'cfg-1',
    companyId: 'comp-1',
    directIssueEnabled: true,
    version: existingVersion + 1,
  });
  const auditCreate = vi.fn().mockResolvedValue({ id: 'aud-1' });
  const tx = {
    companyFuelSettings: {
      findUnique: vi.fn().mockResolvedValue(
        existingVersion > 0 ? { id: 'cfg-1', companyId: 'comp-1', version: existingVersion } : null,
      ),
      create,
      updateMany,
      findUniqueOrThrow,
    },
    auditLog: { create: auditCreate },
  };
  const prisma = {
    roleAssignment: {
      findFirst: vi.fn().mockResolvedValue(isOwner ? { id: 'ra-owner' } : null),
    },
    employee: {
      findFirst: vi.fn().mockResolvedValue({ id: 'emp-1', principalId: 'actor-1' }),
    },
    department: {
      findMany: vi.fn().mockResolvedValue(depts),
    },
    $transaction: vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
  };
  const ops = {
    resolveReadableScopes: vi.fn().mockResolvedValue(scopes),
    departmentsWhereOperationEffective: vi.fn().mockResolvedValue(effectiveDepts),
  };

  const service = new MachineFuelService(prisma as never, ops as never);
  return { service, prisma, ops, create, updateMany, auditCreate };
}

describe('MachineFuelService.updateCompanySettings (company-wide Admin/Owner only)', () => {
  it('rejects caller with no PERM_FUEL_MANAGE scope at all', async () => {
    const { service } = makeService({ scopes: null });
    await expect(
      service.updateCompanySettings(
        { actorId: 'actor-1', actorType: 'USER' },
        'comp-1',
        { expectedVersion: 0, directIssueEnabled: true },
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('rejects caller with empty scope arrays (no companyWide)', async () => {
    const { service } = makeService({
      scopes: {
        companyWide: false,
        siteIds: [],
        projectIds: [],
        headOfficeIds: [],
        departmentIds: [],
      },
    });
    await expect(
      service.updateCompanySettings(
        { actorId: 'actor-1', actorType: 'USER' },
        'comp-1',
        { expectedVersion: 0, directIssueEnabled: true },
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('rejects site/project-scoped PI/PD even when MACHINERY_FUEL_RULES_CONFIGURE is effective', async () => {
    const { service } = makeService({
      scopes: {
        companyWide: false,
        siteIds: ['site-1'],
        projectIds: ['proj-1'],
        headOfficeIds: [],
        departmentIds: [],
      },
      effectiveDepts: new Set(['dept-m1']),
    });

    await expect(
      service.updateCompanySettings(
        { actorId: 'actor-1', actorType: 'USER' },
        'comp-1',
        { expectedVersion: 0, directIssueEnabled: true },
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('denies company-wide non-owner caller when MACHINERY_FUEL_RULES_CONFIGURE is not effective', async () => {
    const { service } = makeService({
      scopes: {
        companyWide: true,
        siteIds: [],
        projectIds: [],
        headOfficeIds: [],
        departmentIds: [],
      },
      isOwner: false,
      effectiveDepts: new Set(),
    });

    await expect(
      service.updateCompanySettings(
        { actorId: 'actor-1', actorType: 'USER' },
        'comp-1',
        { expectedVersion: 0, directIssueEnabled: true },
      ),
    ).rejects.toThrow(/MACHINERY_FUEL_RULES_CONFIGURE/);
  });

  it('allows COMPANY_OWNER even without MACHINERY_FUEL_RULES_CONFIGURE', async () => {
    const { service, create } = makeService({
      scopes: {
        companyWide: true,
        siteIds: [],
        projectIds: [],
        headOfficeIds: [],
        departmentIds: [],
      },
      isOwner: true,
      effectiveDepts: new Set(),
    });

    const result = await service.updateCompanySettings(
      { actorId: 'actor-1', actorType: 'USER' },
      'comp-1',
      { expectedVersion: 0, directIssueEnabled: true },
    );

    expect(result.directIssueEnabled).toBe(true);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('uses guarded updateMany on existing settings rows', async () => {
    const { service, updateMany } = makeService({
      scopes: {
        companyWide: true,
        siteIds: [],
        projectIds: [],
        headOfficeIds: [],
        departmentIds: [],
      },
      isOwner: true,
      existingVersion: 2,
    });

    await service.updateCompanySettings(
      { actorId: 'actor-1', actorType: 'USER' },
      'comp-1',
      { expectedVersion: 2, directIssueEnabled: true },
    );

    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { companyId: 'comp-1', version: 2 },
      }),
    );
  });
});
