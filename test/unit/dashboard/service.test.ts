import { describe, expect, it, vi } from 'vitest';
import { DashboardService } from '../../../src/modules/dashboard/service.js';
import { ForbiddenError } from '../../../src/common/errors/app-error.js';

function makeMockPrisma() {
  return {
    project: {
      count: vi.fn().mockResolvedValue(4),
    },
    site: {
      count: vi.fn().mockResolvedValue(7),
      findMany: vi.fn().mockResolvedValue([
        { id: 'site-1', code: 'S-01', name: 'Mundra Site', projectId: 'proj-1' },
      ]),
    },
    employee: {
      count: vi.fn().mockResolvedValue(50),
    },
    attendanceSession: {
      count: vi.fn().mockResolvedValue(32),
      findMany: vi.fn().mockResolvedValue([
        { businessDate: '2026-12-30', employeeId: 'emp-1', status: 'IN_PROGRESS', siteId: 'site-1' },
        { businessDate: '2026-12-30', employeeId: 'emp-2', status: 'COMPLETED', siteId: 'site-1' },
      ]),
    },
    siteWallet: {
      aggregate: vi.fn().mockResolvedValue({ _sum: { balance: 150000 } }),
      findMany: vi.fn().mockResolvedValue([
        {
          id: 'w-1',
          siteId: 'site-1',
          balance: 150000,
          site: { id: 'site-1', code: 'S-01', name: 'Mundra Site', projectId: 'proj-1' },
        },
      ]),
    },
    walletFundingRequest: {
      count: vi.fn().mockResolvedValue(3),
      aggregate: vi.fn().mockResolvedValue({
        _sum: { draftAmount: 25000, approvedAmount: 40000, confirmedAmount: 10000 },
      }),
      findMany: vi.fn().mockResolvedValue([
        {
          id: 'fr-1',
          siteId: 'site-1',
          status: 'SUBMITTED',
          draftAmount: 15000,
          draftPurpose: 'Cement',
          approvedAmount: null,
          confirmedAmount: 0,
          createdAt: new Date('2026-12-30T05:00:00Z'),
          site: { id: 'site-1', code: 'S-01', name: 'Mundra Site' },
        },
      ]),
    },
    walletTransfer: {
      count: vi.fn().mockResolvedValue(2),
      findMany: vi.fn().mockResolvedValue([
        {
          id: 'tr-1',
          requestId: 'fr-1',
          siteId: 'site-1',
          amount: 10000,
          reference: 'UTR-123',
          status: 'RECORDED',
          transferredAt: new Date('2026-12-30T06:00:00Z'),
          site: { id: 'site-1', code: 'S-01', name: 'Mundra Site' },
        },
      ]),
    },
    walletExpense: {
      aggregate: vi.fn().mockResolvedValue({ _sum: { amount: 42000 } }),
      findMany: vi.fn().mockResolvedValue([
        {
          walletId: 'w-1',
          amount: 12000,
          expenseDate: new Date('2026-12-30T00:00:00Z'),
        },
      ]),
    },
    walletCashVoucher: {
      count: vi.fn().mockResolvedValue(5),
    },
    walletCashVoucherLine: {
      groupBy: vi.fn().mockResolvedValue([
        { accountHeadId: 'ah-1', accountCode: 'MAT', accountHeadName: 'Materials', _sum: { amount: 30000 } },
      ]),
    },
    walletReversalRequest: {
      count: vi.fn().mockResolvedValue(1),
      findMany: vi.fn().mockResolvedValue([
        {
          id: 'rev-1',
          siteId: 'site-1',
          reason: 'Duplicate entry',
          status: 'REQUESTED',
          createdAt: new Date('2026-12-30T04:00:00Z'),
          site: { id: 'site-1', code: 'S-01', name: 'Mundra Site' },
        },
      ]),
    },
    leaveRequest: {
      count: vi.fn().mockResolvedValue(4),
      findMany: vi.fn().mockResolvedValue([
        {
          id: 'lv-1',
          employeeId: 'emp-1',
          leaveType: 'CASUAL',
          startDate: new Date('2026-12-31T00:00:00Z'),
          totalDays: 1,
          status: 'PENDING',
          employee: { id: 'emp-1', displayName: 'Rahul', employeeCode: 'EMP-001' },
        },
      ]),
    },
    machine: {
      count: vi.fn().mockResolvedValue(12),
    },
    machineRequest: {
      count: vi.fn().mockResolvedValue(3),
      findMany: vi.fn().mockResolvedValue([
        {
          id: 'mr-1',
          code: 'MR-00001',
          siteId: 'site-1',
          workTitle: 'Crane Lift',
          priority: 'HIGH',
          status: 'SUBMITTED',
          createdAt: new Date('2026-12-30T03:00:00Z'),
          site: { id: 'site-1', code: 'S-01', name: 'Mundra Site' },
        },
      ]),
    },
    machineAllocation: {
      count: vi.fn().mockResolvedValue(2),
      findMany: vi.fn().mockResolvedValue([]),
    },
    safetyHazard: {
      count: vi.fn().mockResolvedValue(2),
      findMany: vi.fn().mockResolvedValue([
        {
          id: 'hz-1',
          code: 'HZ-001',
          siteId: 'site-1',
          title: 'Open trench',
          severity: 'HIGH',
          status: 'OPEN',
          createdAt: new Date('2026-12-30T02:00:00Z'),
          site: { id: 'site-1', code: 'S-01', name: 'Mundra Site' },
        },
      ]),
    },
    departmentMembership: {
      findMany: vi.fn().mockResolvedValue([]),
    },
  };
}

function makeAccessControl({
  companyWide = true,
  siteIds = ['site-1'],
  projectIds = ['proj-1'],
  permissions = ['*'],
}: {
  companyWide?: boolean;
  siteIds?: string[];
  projectIds?: string[];
  permissions?: string[];
} = {}) {
  return {
    hasPermission: vi.fn(async (_pid: string, key: string, target: { scopeType?: string }) => {
      if (permissions.includes('*')) return true;
      if (target?.scopeType === 'COMPANY' && !companyWide) return false;
      return permissions.includes(key);
    }),
    resolveReadableScopes: vi.fn(async () => ({
      companyWide,
      siteIds,
      projectIds,
      headOfficeIds: [],
      departmentIds: [],
    })),
  };
}

describe('DashboardService', () => {
  it('blocks non-company-scoped user from getAdminDashboard', async () => {
    const prisma = makeMockPrisma();
    const ac = makeAccessControl({ companyWide: false, permissions: [] });
    const service = new DashboardService(prisma as never, ac as never);

    await expect(service.getAdminDashboard('actor-1', 'comp-1')).rejects.toBeInstanceOf(
      ForbiddenError,
    );
  });

  it('returns aggregated KPIs, queues, and chart series for getAdminDashboard', async () => {
    const prisma = makeMockPrisma();
    const ac = makeAccessControl({ companyWide: true });
    const service = new DashboardService(prisma as never, ac as never);

    const res = await service.getAdminDashboard('actor-1', 'comp-1');
    expect(res.kpis.activeProjects).toBe(4);
    expect(res.kpis.activeSites).toBe(7);
    expect(res.kpis.totalWalletBalance).toBe(150000);
    expect(res.kpis.activeMachines).toBe(12);
    expect(res.kpis.openSafetyHazards).toBe(2);
    expect(res.attendanceTrend).toHaveLength(7);
    expect(res.siteWalletChart).toHaveLength(1);
    expect(res.queues.fundingRequests).toHaveLength(1);
    expect(res.queues.safetyHazards).toHaveLength(1);
  });

  it('blocks unauthorized user from getFinanceDashboard', async () => {
    const prisma = makeMockPrisma();
    const ac = makeAccessControl({ companyWide: false, permissions: ['ATTENDANCE_RECORD'] });
    const service = new DashboardService(prisma as never, ac as never);

    await expect(service.getFinanceDashboard('actor-1', 'comp-1')).rejects.toBeInstanceOf(
      ForbiddenError,
    );
  });

  it('returns float, funding queue, reversals, and account-head breakdown for getFinanceDashboard', async () => {
    const prisma = makeMockPrisma();
    const ac = makeAccessControl({ companyWide: true });
    const service = new DashboardService(prisma as never, ac as never);

    const res = await service.getFinanceDashboard('actor-1', 'comp-1');
    expect(res.kpis.totalFloat).toBe(150000);
    expect(res.kpis.pendingFundingCount).toBe(3);
    expect(res.kpis.unsignedVouchers).toBe(5);
    expect(res.kpis.expensesThisMonth).toBe(42000);
    expect(res.kpis.approvedAwaitingTransfer).toBe(30000);
    expect(res.accountHeadBreakdown).toHaveLength(1);
    expect(res.queues.reversals).toHaveLength(1);
    expect(res.queues.transfersToConfirm).toHaveLength(1);
  });

  it('denies cross-site access in getSiteDashboard when caller is not assigned to that site', async () => {
    const prisma = makeMockPrisma();
    const ac = makeAccessControl({
      companyWide: false,
      siteIds: ['site-1'],
      projectIds: [],
      permissions: ['SITE_WALLET_VIEW'],
    });
    const service = new DashboardService(prisma as never, ac as never);

    await expect(
      service.getSiteDashboard('actor-1', 'comp-1', { siteId: 'site-OTHER' }),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('returns scoped KPIs, queues, and trends for getSiteDashboard', async () => {
    const prisma = makeMockPrisma();
    const ac = makeAccessControl({
      companyWide: false,
      siteIds: ['site-1'],
      projectIds: ['proj-1'],
      permissions: ['SITE_WALLET_VIEW'],
    });
    const service = new DashboardService(prisma as never, ac as never);

    const res = await service.getSiteDashboard('actor-1', 'comp-1', { siteId: 'site-1' });
    expect(res.sites).toHaveLength(1);
    expect(res.kpis.presentToday).toBe(2);
    expect(res.kpis.walletBalance).toBe(150000);
    expect(res.kpis.openMachineryRequests).toBe(3);
    expect(res.kpis.openSafetyHazards).toBe(2);
    expect(res.queues.transfersToConfirm).toHaveLength(1);
    expect(res.attendanceTrend).toHaveLength(7);
    expect(res.expenseTrend).toHaveLength(7);
  });
});
