import { describe, expect, it, vi } from 'vitest';
import { MachineFuelService } from '../../../src/modules/machinery/fuel/service.js';
import { ForbiddenError } from '../../../src/common/errors/app-error.js';

function makeService({
  scopes,
  sites = [],
}: {
  scopes: {
    companyWide: boolean;
    siteIds: string[];
    projectIds: string[];
    headOfficeIds: string[];
    departmentIds: string[];
  } | null;
  sites?: Array<{
    id: string;
    code: string;
    name: string;
    status: string;
    projectId: string;
    project: { id: string; code: string; name: string; headOfficeId: string | null };
  }>;
}) {
  const siteFindMany = vi.fn().mockResolvedValue(sites);
  const prisma = {
    employee: {
      findFirst: vi.fn().mockResolvedValue({ id: 'emp-actor', principalId: 'actor-1' }),
    },
    site: {
      findMany: siteFindMany,
    },
  };
  const ops = {
    resolveReadableScopes: vi.fn().mockResolvedValue(scopes),
  };
  const service = new MachineFuelService(prisma as never, ops as never);
  return { service, prisma, ops, siteFindMany };
}

describe('MachineFuelService.listSites', () => {
  it('rejects caller with no PERM_FUEL_READ scope', async () => {
    const { service } = makeService({ scopes: null });
    await expect(
      service.listSites({ actorId: 'actor-1', actorType: 'USER' }, 'comp-1', {}),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('returns empty items when caller has empty scope arrays', async () => {
    const { service, siteFindMany } = makeService({
      scopes: {
        companyWide: false,
        siteIds: [],
        projectIds: [],
        headOfficeIds: [],
        departmentIds: [],
      },
    });
    const result = await service.listSites(
      { actorId: 'actor-1', actorType: 'USER' },
      'comp-1',
      {},
    );
    expect(result).toEqual({ items: [] });
    expect(siteFindMany).not.toHaveBeenCalled();
  });

  it('filters strictly to caller siteIds, projectIds, and headOfficeIds', async () => {
    const { service, siteFindMany } = makeService({
      scopes: {
        companyWide: false,
        siteIds: ['site-1'],
        projectIds: ['proj-2'],
        headOfficeIds: ['ho-3'],
        departmentIds: [],
      },
      sites: [
        {
          id: 'site-1',
          code: 'SAR-SITE-001',
          name: 'Mundra Warehouse – Main Construction Site',
          status: 'ACTIVE',
          projectId: 'proj-1',
          project: {
            id: 'proj-1',
            code: 'PRJ-001',
            name: 'Mundra Industrial Warehouse Development',
            headOfficeId: 'ho-1',
          },
        },
      ],
    });

    const result = await service.listSites(
      { actorId: 'actor-1', actorType: 'USER' },
      'comp-1',
      { q: 'mundra' },
    );

    expect(result.items).toEqual([
      {
        id: 'site-1',
        code: 'SAR-SITE-001',
        name: 'Mundra Warehouse – Main Construction Site',
        status: 'ACTIVE',
        projectId: 'proj-1',
        projectCode: 'PRJ-001',
        projectName: 'Mundra Industrial Warehouse Development',
      },
    ]);
    const callArg = siteFindMany.mock.calls[0]![0];
    expect(callArg.where.companyId).toBe('comp-1');
    expect(callArg.where.status).toBe('ACTIVE');
    expect(callArg.where.AND).toEqual([
      {
        OR: [
          { id: { in: ['site-1'] } },
          { projectId: { in: ['proj-2'] } },
          { project: { headOfficeId: { in: ['ho-3'] } } },
        ],
      },
      {
        OR: [
          { name: { contains: 'mundra', mode: 'insensitive' } },
          { code: { contains: 'mundra', mode: 'insensitive' } },
        ],
      },
    ]);
  });

  it('returns all active sites for company-wide caller', async () => {
    const { service, siteFindMany } = makeService({
      scopes: {
        companyWide: true,
        siteIds: [],
        projectIds: [],
        headOfficeIds: [],
        departmentIds: [],
      },
      sites: [],
    });

    const result = await service.listSites(
      { actorId: 'actor-1', actorType: 'USER' },
      'comp-1',
      {},
    );

    expect(result).toEqual({ items: [] });
    const callArg = siteFindMany.mock.calls[0]![0];
    expect(callArg.where).toEqual({ companyId: 'comp-1', status: 'ACTIVE' });
  });
});
