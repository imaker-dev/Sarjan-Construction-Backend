import { describe, expect, it, vi } from 'vitest';
import { MachineFuelService } from '../../../src/modules/machinery/fuel/service.js';
import { ForbiddenError } from '../../../src/common/errors/app-error.js';

function makeService({
  scopes,
  site = { id: 'site-1', projectId: 'proj-1' },
  employees = [],
  suspensions = [],
}: {
  scopes: {
    companyWide: boolean;
    siteIds: string[];
    projectIds: string[];
    headOfficeIds: string[];
    departmentIds: string[];
  } | null;
  site?: {
    id: string;
    projectId: string | null;
    project?: { headOfficeId: string | null } | null;
  } | null;
  employees?: Array<{
    id: string;
    employeeCode: string;
    displayName: string;
    designation: string | null;
    machineOperatorProfile: { eligibility: string } | null;
    memberships: Array<{ department: { id: string; name: string } }>;
  }>;
  suspensions?: Array<{ employeeId: string }>;
}) {
  const employeeFindMany = vi.fn().mockResolvedValue(employees);
  const suspensionFindMany = vi.fn().mockResolvedValue(suspensions);
  const siteFindFirst = vi.fn().mockResolvedValue(site);
  const prisma = {
    employee: {
      findFirst: vi.fn().mockResolvedValue({ id: 'emp-actor', principalId: 'actor-1' }),
      findMany: employeeFindMany,
    },
    site: {
      findFirst: siteFindFirst,
    },
    machineOperatorSiteSuspension: {
      findMany: suspensionFindMany,
    },
  };
  const ops = {
    resolveReadableScopes: vi.fn().mockResolvedValue(scopes),
  };
  const service = new MachineFuelService(prisma as never, ops as never);
  return { service, prisma, ops, employeeFindMany, suspensionFindMany, siteFindFirst };
}

describe('MachineFuelService.listRecipients', () => {
  it('rejects caller with no PERM_FUEL_READ scope', async () => {
    const { service } = makeService({ scopes: null });
    await expect(
      service.listRecipients(
        { actorId: 'actor-1', actorType: 'USER' },
        'comp-1',
        { siteId: 'site-1' },
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('rejects siteId outside caller site/project scope', async () => {
    const { service } = makeService({
      scopes: {
        companyWide: false,
        siteIds: ['site-other'],
        projectIds: ['proj-other'],
        headOfficeIds: [],
        departmentIds: [],
      },
      site: { id: 'site-1', projectId: 'proj-1' },
    });
    await expect(
      service.listRecipients(
        { actorId: 'actor-1', actorType: 'USER' },
        'comp-1',
        { siteId: 'site-1' },
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('returns only picker fields for active employees at requested site when covered by site scope', async () => {
    const { service, employeeFindMany, suspensionFindMany } = makeService({
      scopes: {
        companyWide: false,
        siteIds: ['site-1'],
        projectIds: [],
        headOfficeIds: [],
        departmentIds: [],
      },
      employees: [
        {
          id: 'emp-1',
          employeeCode: 'EMP-0001',
          displayName: 'Ramesh Yadav',
          designation: 'Operator',
          machineOperatorProfile: { eligibility: 'ACTIVE' },
          memberships: [{ department: { id: 'dept-1', name: 'Machinary' } }],
        },
        {
          id: 'emp-2',
          employeeCode: 'EMP-0002',
          displayName: 'Suresh Patel',
          designation: 'Helper',
          machineOperatorProfile: null,
          memberships: [],
        },
      ],
      suspensions: [{ employeeId: 'emp-1' }],
    });

    const result = await service.listRecipients(
      { actorId: 'actor-1', actorType: 'USER' },
      'comp-1',
      { siteId: 'site-1', q: 'ram', limit: 20 },
    );

    expect(result.nextCursor).toBeNull();
    expect(result.items).toEqual([
      {
        id: 'emp-1',
        employeeCode: 'EMP-0001',
        displayName: 'Ramesh Yadav',
        designation: 'Operator',
        departmentId: 'dept-1',
        departmentName: 'Machinary',
        isActiveOperator: true,
        isSiteSuspended: true,
      },
      {
        id: 'emp-2',
        employeeCode: 'EMP-0002',
        displayName: 'Suresh Patel',
        designation: 'Helper',
        departmentId: null,
        departmentName: null,
        isActiveOperator: false,
        isSiteSuspended: false,
      },
    ]);
    expect(employeeFindMany).toHaveBeenCalledTimes(1);
    const callArg = employeeFindMany.mock.calls[0]![0];
    expect(callArg.where.companyId).toBe('comp-1');
    expect(callArg.where.status).toBe('ACTIVE');
    expect(callArg.where.memberships).toEqual({
      some: { endedAt: null, department: { siteId: 'site-1' } },
    });
    expect(callArg.where.OR).toEqual([
      { displayName: { contains: 'ram', mode: 'insensitive' } },
      { employeeCode: { contains: 'ram', mode: 'insensitive' } },
      { designation: { contains: 'ram', mode: 'insensitive' } },
    ]);
    expect(suspensionFindMany).toHaveBeenCalledWith({
      where: {
        companyId: 'comp-1',
        siteId: 'site-1',
        status: 'OPEN',
        employeeId: { in: ['emp-1', 'emp-2'] },
      },
      select: { employeeId: true },
    });
  });

  it('allows project-scoped caller to read site inside that project', async () => {
    const { service } = makeService({
      scopes: {
        companyWide: false,
        siteIds: [],
        projectIds: ['proj-1'],
        headOfficeIds: [],
        departmentIds: [],
      },
      site: { id: 'site-1', projectId: 'proj-1' },
      employees: [
        {
          id: 'emp-1',
          employeeCode: 'EMP-0001',
          displayName: 'Amit Shah',
          designation: 'Driver',
          machineOperatorProfile: { eligibility: 'ACTIVE' },
          memberships: [{ department: { id: 'dept-1', name: 'Machinary' } }],
        },
      ],
    });

    const result = await service.listRecipients(
      { actorId: 'actor-1', actorType: 'USER' },
      'comp-1',
      { siteId: 'site-1' },
    );

    expect(result.items).toHaveLength(1);
    expect(result.items[0]!.isActiveOperator).toBe(true);
    expect(result.items[0]!.isSiteSuspended).toBe(false);
  });

  it('restricts unscoped query to caller scopes when siteId is omitted', async () => {
    const { service, employeeFindMany } = makeService({
      scopes: {
        companyWide: false,
        siteIds: ['site-1'],
        projectIds: ['proj-2'],
        headOfficeIds: ['ho-1'],
        departmentIds: [],
      },
      employees: [],
    });

    const result = await service.listRecipients(
      { actorId: 'actor-1', actorType: 'USER' },
      'comp-1',
      {},
    );

    expect(result).toEqual({ items: [], nextCursor: null });
    const callArg = employeeFindMany.mock.calls[0]![0];
    expect(callArg.where.memberships).toEqual({
      some: {
        endedAt: null,
        department: {
          OR: [
            { siteId: { in: ['site-1'] } },
            { projectId: { in: ['proj-2'] } },
            { site: { projectId: { in: ['proj-2'] } } },
            { baseHeadOfficeId: { in: ['ho-1'] } },
          ],
        },
      },
    });
  });

  it('allows head-office-scoped caller to read site under that head office', async () => {
    const { service } = makeService({
      scopes: {
        companyWide: false,
        siteIds: [],
        projectIds: [],
        headOfficeIds: ['ho-1'],
        departmentIds: [],
      },
      site: { id: 'site-1', projectId: 'proj-1', project: { headOfficeId: 'ho-1' } },
      employees: [
        {
          id: 'emp-1',
          employeeCode: 'EMP-0001',
          displayName: 'Vikram Thakor',
          designation: 'Operator',
          machineOperatorProfile: { eligibility: 'ACTIVE' },
          memberships: [{ department: { id: 'dept-1', name: 'Machinary' } }],
        },
      ],
    });

    const result = await service.listRecipients(
      { actorId: 'actor-1', actorType: 'USER' },
      'comp-1',
      { siteId: 'site-1' },
    );

    expect(result.items).toHaveLength(1);
    expect(result.items[0]!.displayName).toBe('Vikram Thakor');
  });

  it('rejects caller with empty scope arrays', async () => {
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
      service.listRecipients({ actorId: 'actor-1', actorType: 'USER' }, 'comp-1', {}),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });
});
