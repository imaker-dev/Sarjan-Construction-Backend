import { describe, expect, it, vi } from 'vitest';
import { MachineFuelService } from '../../../src/modules/machinery/fuel/service.js';
import { ForbiddenError } from '../../../src/common/errors/app-error.js';

function makeService({
  scopes,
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
  const update = vi.fn().mockResolvedValue({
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
      update,
    },
    auditLog: { create: auditCreate },
  };
  const prisma = {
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
  return { service, prisma, ops, create, update, auditCreate };
}

describe('MachineFuelService.updateCompanySettings (site/project scope)', () => {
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

  it('rejects caller with empty scope arrays (no companyWide, siteIds, or projectIds)', async () => {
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

  it('allows site/project-scoped PI/PD with effective MACHINERY_FUEL_RULES_CONFIGURE', async () => {
    const { service, create, prisma } = makeService({
      scopes: {
        companyWide: false,
        siteIds: ['site-1'],
        projectIds: ['proj-1'],
        headOfficeIds: [],
        departmentIds: [],
      },
      effectiveDepts: new Set(['dept-m1']),
    });

    const result = await service.updateCompanySettings(
      { actorId: 'actor-1', actorType: 'USER' },
      'comp-1',
      { expectedVersion: 0, directIssueEnabled: true },
    );

    expect(result.directIssueEnabled).toBe(true);
    expect(create).toHaveBeenCalledTimes(1);
    expect(prisma.department.findMany).toHaveBeenCalledWith({
      where: {
        companyId: 'comp-1',
        category: 'MACHINERY',
        status: 'ACTIVE',
        OR: [
          { siteId: { in: ['site-1'] } },
          { projectId: { in: ['proj-1'] } },
          { site: { projectId: { in: ['proj-1'] } } },
        ],
      },
      select: { id: true },
    });
  });

  it('denies site/project-scoped caller when MACHINERY_FUEL_RULES_CONFIGURE is not effective', async () => {
    const { service } = makeService({
      scopes: {
        companyWide: false,
        siteIds: ['site-1'],
        projectIds: [],
        headOfficeIds: [],
        departmentIds: [],
      },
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

  it('continues allowing company-wide admin', async () => {
    const { service, create } = makeService({
      scopes: {
        companyWide: true,
        siteIds: [],
        projectIds: [],
        headOfficeIds: [],
        departmentIds: [],
      },
      effectiveDepts: new Set(['dept-m1']),
    });

    const result = await service.updateCompanySettings(
      { actorId: 'actor-1', actorType: 'USER' },
      'comp-1',
      { expectedVersion: 0, directIssueEnabled: true },
    );

    expect(result.directIssueEnabled).toBe(true);
    expect(create).toHaveBeenCalledTimes(1);
  });
});
