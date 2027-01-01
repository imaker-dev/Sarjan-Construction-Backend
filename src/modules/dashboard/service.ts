import type { PrismaClient } from '@prisma/client';
import { ForbiddenError } from '../../common/errors/app-error.js';

interface AccessControlLike {
  hasPermission(
    principalId: string,
    permissionKey: string,
    target: { scopeType: 'COMPANY'; companyId: string; scopeId: string },
  ): Promise<boolean>;
  resolveReadableScopes(
    principalId: string,
    permissionKey: string,
    companyId: string,
  ): Promise<{
    companyWide: boolean;
    siteIds: string[];
    projectIds: string[];
    headOfficeIds: string[];
  } | null>;
}

const OPEN_HAZARD_STATUSES = [
  'OPEN',
  'UNDER_REVIEW',
  'ACCEPTED',
  'IN_PROGRESS',
  'RESOLUTION_SUBMITTED',
  'RETURNED',
] as const;

const OPEN_MACHINE_REQUEST_STATUSES = [
  'SUBMITTED',
  'UNDER_REVIEW',
  'ON_HOLD',
  'CLARIFICATION_REQUIRED',
  'ALTERNATIVE_PROPOSED',
] as const;

function num(value: unknown): number {
  if (value === null || value === undefined) return 0;
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function lastNDays(days: number, now = new Date()): string[] {
  const out: string[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - i));
    out.push(isoDate(d));
  }
  return out;
}

function monthStartUtc(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

function shortDayLabel(dateStr: string): string {
  const d = new Date(`${dateStr}T00:00:00.000Z`);
  return d.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', timeZone: 'UTC' });
}

export class DashboardService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly accessControl: AccessControlLike,
  ) {}

  private async isCompanyAdmin(actorId: string, companyId: string): Promise<boolean> {
    const scopes = await this.accessControl.resolveReadableScopes(
      actorId,
      'ORG_STRUCTURE_READ',
      companyId,
    );
    if (scopes?.companyWide) return true;
    const alt = await this.accessControl.resolveReadableScopes(
      actorId,
      'FINANCE_DASHBOARD_READ',
      companyId,
    );
    return Boolean(alt?.companyWide);
  }

  private async buildSiteWalletChart(
    companyId: string,
    siteIds: string[] | null,
    monthStart: Date,
  ) {
    const wallets = await this.prisma.siteWallet.findMany({
      where: {
        companyId,
        ...(siteIds !== null ? { siteId: { in: siteIds } } : {}),
      },
      include: {
        site: { select: { id: true, code: true, name: true, projectId: true } },
      },
      orderBy: { balance: 'desc' },
      take: 10,
    });

    if (wallets.length === 0) return [];
    const walletIds = wallets.map((w) => w.id);
    const expenses = await this.prisma.walletExpense.findMany({
      where: {
        companyId,
        walletId: { in: walletIds },
        status: 'POSTED',
        expenseDate: { gte: monthStart },
      },
      select: { walletId: true, amount: true },
    });

    const spendByWallet = new Map<string, number>();
    for (const e of expenses) {
      spendByWallet.set(e.walletId, (spendByWallet.get(e.walletId) ?? 0) + num(e.amount));
    }

    return wallets.map((w) => ({
      siteId: w.siteId,
      siteCode: w.site?.code ?? '',
      siteName: w.site?.name ?? 'Site',
      balance: num(w.balance),
      monthlySpend: Number((spendByWallet.get(w.id) ?? 0).toFixed(2)),
    }));
  }

  private async buildAttendanceTrend(companyId: string, dates: string[], siteIds: string[] | null) {
    const sessions = await this.prisma.attendanceSession.findMany({
      where: {
        companyId,
        businessDate: { in: dates },
        ...(siteIds !== null ? { siteId: { in: siteIds } } : {}),
      },
      select: { businessDate: true, employeeId: true, status: true },
    });

    const sets = new Map<string, Set<string>>();
    for (const d of dates) sets.set(d, new Set());
    for (const s of sessions) {
      sets.get(s.businessDate)?.add(s.employeeId);
    }

    return dates.map((date) => ({
      date,
      label: shortDayLabel(date),
      present: sets.get(date)?.size ?? 0,
    }));
  }

  // ------------------------------------------------------------------- Admin
  async getAdminDashboard(actorId: string, companyId: string, period: '7d' | 'mtd' = '7d') {
    const allowed = await this.isCompanyAdmin(actorId, companyId);
    if (!allowed) {
      throw new ForbiddenError(
        'DASHBOARD_FORBIDDEN',
        'Company-wide admin scope is required to view the Executive Dashboard',
      );
    }

    const now = new Date();
    const today = isoDate(now);
    const monthStart = monthStartUtc(now);
    const dates =
      period === 'mtd' ? lastNDays(Math.min(now.getUTCDate(), 31), now) : lastNDays(7, now);

    const [
      activeProjects,
      activeSites,
      totalEmployees,
      todaySessions,
      walletAgg,
      activeMachines,
      openSafetyHazards,
      pendingFundingCount,
      pendingLeavesCount,
      pendingMachineRequestsCount,
      fundingQueue,
      leaveQueue,
      machineQueue,
      hazardQueue,
      attendanceTrend,
      siteWalletChart,
    ] = await Promise.all([
      this.prisma.project.count({ where: { companyId, status: 'ACTIVE' } }),
      this.prisma.site.count({ where: { companyId } }),
      this.prisma.employee.count({ where: { companyId, status: 'ACTIVE' } }),
      this.prisma.attendanceSession.findMany({
        where: { companyId, businessDate: today },
        select: { employeeId: true },
      }),
      this.prisma.siteWallet.aggregate({
        where: { companyId },
        _sum: { balance: true },
      }),
      this.prisma.machine.count({
        where: { companyId, status: 'REGISTERED', registerState: 'ACTIVE_ENTRY' },
      }),
      this.prisma.safetyHazard.count({
        where: { companyId, status: { in: [...OPEN_HAZARD_STATUSES] } },
      }),
      this.prisma.walletFundingRequest.count({
        where: { companyId, status: 'SUBMITTED' },
      }),
      this.prisma.leaveRequest.count({
        where: { companyId, status: 'PENDING' },
      }),
      this.prisma.machineRequest.count({
        where: { companyId, status: { in: [...OPEN_MACHINE_REQUEST_STATUSES] } },
      }),
      this.prisma.walletFundingRequest.findMany({
        where: { companyId, status: 'SUBMITTED' },
        orderBy: { createdAt: 'desc' },
        take: 5,
        include: { site: { select: { id: true, code: true, name: true } } },
      }),
      this.prisma.leaveRequest.findMany({
        where: { companyId, status: 'PENDING' },
        orderBy: { createdAt: 'desc' },
        take: 5,
        include: {
          employee: { select: { id: true, displayName: true, employeeCode: true } },
        },
      }),
      this.prisma.machineRequest.findMany({
        where: { companyId, status: { in: [...OPEN_MACHINE_REQUEST_STATUSES] } },
        orderBy: { createdAt: 'desc' },
        take: 5,
        include: { site: { select: { id: true, code: true, name: true } } },
      }),
      this.prisma.safetyHazard.findMany({
        where: { companyId, status: { in: [...OPEN_HAZARD_STATUSES] } },
        orderBy: { createdAt: 'desc' },
        take: 5,
        include: { site: { select: { id: true, code: true, name: true } } },
      }),
      this.buildAttendanceTrend(companyId, dates, null),
      this.buildSiteWalletChart(companyId, null, monthStart),
    ]);

    const presentToday = new Set(todaySessions.map((s) => s.employeeId)).size;

    return {
      period,
      asOf: now.toISOString(),
      kpis: {
        activeProjects,
        activeSites,
        totalEmployees,
        presentToday,
        totalWalletBalance: num(walletAgg._sum.balance),
        activeMachines,
        openSafetyHazards,
        pendingFundingCount,
        pendingLeavesCount,
        pendingMachineRequestsCount,
      },
      attendanceTrend,
      siteWalletChart,
      queues: {
        fundingRequests: fundingQueue.map((r) => ({
          id: r.id,
          siteId: r.siteId,
          siteName: r.site?.name ?? 'Site',
          amount: num(r.draftAmount),
          purpose: r.draftPurpose ?? '',
          status: r.status,
          createdAt: r.createdAt,
        })),
        leaveRequests: leaveQueue.map((l) => ({
          id: l.id,
          employeeId: l.employeeId,
          employeeName: l.employee?.displayName ?? 'Employee',
          employeeCode: l.employee?.employeeCode ?? '',
          leaveType: l.leaveType,
          totalDays: num(l.totalDays),
          startDate: l.startDate,
          status: l.status,
        })),
        machineRequests: machineQueue.map((m) => ({
          id: m.id,
          code: m.code,
          siteId: m.siteId,
          siteName: m.site?.name ?? 'Site',
          workTitle: m.workTitle,
          priority: m.priority,
          status: m.status,
          createdAt: m.createdAt,
        })),
        safetyHazards: hazardQueue.map((h) => ({
          id: h.id,
          code: h.code,
          siteId: h.siteId,
          siteName: h.site?.name ?? 'Site',
          title: h.title,
          severity: h.severity,
          status: h.status,
          createdAt: h.createdAt,
        })),
      },
    };
  }

  // ----------------------------------------------------------------- Finance
  async getFinanceDashboard(actorId: string, companyId: string, period: '7d' | 'mtd' = 'mtd') {
    const [canRead, canManage, companyAdmin] = await Promise.all([
      this.accessControl.hasPermission(actorId, 'FINANCE_WALLET_READ', {
        scopeType: 'COMPANY',
        companyId,
        scopeId: companyId,
      }),
      this.accessControl.hasPermission(actorId, 'FINANCE_WALLET_MANAGE', {
        scopeType: 'COMPANY',
        companyId,
        scopeId: companyId,
      }),
      this.isCompanyAdmin(actorId, companyId),
    ]);

    if (!canRead && !canManage && !companyAdmin) {
      throw new ForbiddenError(
        'DASHBOARD_FORBIDDEN',
        'Finance wallet permission is required to view the Finance Dashboard',
      );
    }

    const now = new Date();
    const monthStart = monthStartUtc(now);

    const [
      walletAgg,
      pendingFundingCount,
      pendingFundingAgg,
      approvedAgg,
      expensesMonthAgg,
      unsignedVouchers,
      pendingReversalsCount,
      transfersAwaitingCount,
      fundingQueue,
      reversals,
      transfersToConfirm,
      voucherLineGroups,
      siteWalletChart,
    ] = await Promise.all([
      this.prisma.siteWallet.aggregate({ where: { companyId }, _sum: { balance: true } }),
      this.prisma.walletFundingRequest.count({ where: { companyId, status: 'SUBMITTED' } }),
      this.prisma.walletFundingRequest.aggregate({
        where: { companyId, status: 'SUBMITTED' },
        _sum: { draftAmount: true },
      }),
      this.prisma.walletFundingRequest.aggregate({
        where: { companyId, status: { in: ['APPROVED', 'PARTIALLY_FUNDED'] } },
        _sum: { approvedAmount: true, confirmedAmount: true },
      }),
      this.prisma.walletExpense.aggregate({
        where: { companyId, status: 'POSTED', expenseDate: { gte: monthStart } },
        _sum: { amount: true },
      }),
      this.prisma.walletCashVoucher.count({
        where: { companyId, signedDocumentId: null },
      }),
      this.prisma.walletReversalRequest.count({
        where: { companyId, status: 'REQUESTED' },
      }),
      this.prisma.walletTransfer.count({
        where: { companyId, status: 'RECORDED' },
      }),
      this.prisma.walletFundingRequest.findMany({
        where: { companyId, status: { in: ['SUBMITTED', 'APPROVED', 'PARTIALLY_FUNDED'] } },
        orderBy: { createdAt: 'desc' },
        take: 6,
        include: { site: { select: { id: true, code: true, name: true } } },
      }),
      this.prisma.walletReversalRequest.findMany({
        where: { companyId, status: 'REQUESTED' },
        orderBy: { createdAt: 'desc' },
        take: 5,
        include: { site: { select: { id: true, code: true, name: true } } },
      }),
      this.prisma.walletTransfer.findMany({
        where: { companyId, status: 'RECORDED' },
        orderBy: { transferredAt: 'desc' },
        take: 5,
        include: { site: { select: { id: true, code: true, name: true } } },
      }),
      this.prisma.walletCashVoucherLine.groupBy({
        by: ['accountHeadId', 'accountCode', 'accountHeadName'],
        where: {
          companyId,
          voucher: { date: { gte: monthStart } },
        },
        _sum: { amount: true },
        orderBy: { _sum: { amount: 'desc' } },
        take: 8,
      }),
      this.buildSiteWalletChart(companyId, null, monthStart),
    ]);

    const approvedAwaitingTransfer = Math.max(
      0,
      num(approvedAgg._sum.approvedAmount) - num(approvedAgg._sum.confirmedAmount),
    );

    return {
      period,
      asOf: now.toISOString(),
      kpis: {
        totalFloat: num(walletAgg._sum.balance),
        pendingFundingCount,
        pendingFundingAmount: num(pendingFundingAgg._sum.draftAmount),
        approvedAwaitingTransfer: Number(approvedAwaitingTransfer.toFixed(2)),
        expensesThisMonth: num(expensesMonthAgg._sum.amount),
        unsignedVouchers,
        pendingReversalsCount,
        transfersAwaitingCount,
      },
      siteWalletChart,
      accountHeadBreakdown: voucherLineGroups.map((g) => ({
        accountHeadId: g.accountHeadId,
        code: g.accountCode,
        name: g.accountHeadName,
        amount: num(g._sum.amount),
      })),
      queues: {
        fundingRequests: fundingQueue.map((r) => ({
          id: r.id,
          siteId: r.siteId,
          siteName: r.site?.name ?? 'Site',
          amount:
            r.approvedAmount !== null && r.approvedAmount !== undefined
              ? num(r.approvedAmount)
              : num(r.draftAmount),
          confirmedAmount: num(r.confirmedAmount),
          purpose: r.draftPurpose ?? '',
          status: r.status,
          createdAt: r.createdAt,
        })),
        reversals: reversals.map((rev) => ({
          id: rev.id,
          siteId: rev.siteId,
          siteName: rev.site?.name ?? 'Site',
          reason: rev.reason,
          status: rev.status,
          createdAt: rev.createdAt,
        })),
        transfersToConfirm: transfersToConfirm.map((tr) => ({
          id: tr.id,
          requestId: tr.requestId,
          siteId: tr.siteId,
          siteName: tr.site?.name ?? 'Site',
          amount: num(tr.amount),
          reference: tr.reference,
          transferredAt: tr.transferredAt,
        })),
      },
    };
  }

  // ----------------------------------------------------------------- Site/PI-PD
  async getSiteDashboard(
    actorId: string,
    companyId: string,
    filter: {
      siteId?: string | undefined;
      projectId?: string | undefined;
      period?: '7d' | 'mtd' | undefined;
    } = {},
  ) {
    const period = filter.period ?? '7d';
    const [walletScopes, attendanceScopes, companyAdmin] = await Promise.all([
      this.accessControl.resolveReadableScopes(actorId, 'SITE_WALLET_VIEW', companyId),
      this.accessControl.resolveReadableScopes(actorId, 'ATTENDANCE_RECORD', companyId),
      this.isCompanyAdmin(actorId, companyId),
    ]);

    const companyWide =
      companyAdmin || Boolean(walletScopes?.companyWide) || Boolean(attendanceScopes?.companyWide);

    const allowedSiteIdSet = new Set([
      ...(walletScopes?.siteIds ?? []),
      ...(attendanceScopes?.siteIds ?? []),
    ]);
    const allowedProjectIdSet = new Set([
      ...(walletScopes?.projectIds ?? []),
      ...(attendanceScopes?.projectIds ?? []),
    ]);

    const accessibleSites = await this.prisma.site.findMany({
      where: {
        companyId,
        status: { not: 'ARCHIVED' },
        ...(companyWide
          ? {}
          : {
              OR: [
                ...(allowedSiteIdSet.size > 0 ? [{ id: { in: [...allowedSiteIdSet] } }] : []),
                ...(allowedProjectIdSet.size > 0
                  ? [{ projectId: { in: [...allowedProjectIdSet] } }]
                  : []),
              ],
            }),
      },
      select: { id: true, code: true, name: true, projectId: true },
      orderBy: { name: 'asc' },
    });

    const accessibleIds = new Set(accessibleSites.map((s) => s.id));
    if (filter.siteId && !accessibleIds.has(filter.siteId)) {
      throw new ForbiddenError(
        'DASHBOARD_SITE_FORBIDDEN',
        'You do not have access to this site dashboard',
      );
    }

    const activeSites = filter.siteId
      ? accessibleSites.filter((s) => s.id === filter.siteId)
      : filter.projectId
        ? accessibleSites.filter((s) => s.projectId === filter.projectId)
        : accessibleSites;

    const targetSiteIds = activeSites.map((s) => s.id);
    const now = new Date();
    const today = isoDate(now);
    const dates =
      period === 'mtd' ? lastNDays(Math.min(now.getUTCDate(), 31), now) : lastNDays(7, now);

    if (targetSiteIds.length === 0) {
      return {
        period,
        asOf: now.toISOString(),
        sites: [],
        kpis: {
          presentToday: 0,
          walletBalance: 0,
          openMachineryRequests: 0,
          pendingTransfersToConfirm: 0,
          pendingLeavesCount: 0,
          openSafetyHazards: 0,
        },
        attendanceTrend: dates.map((date) => ({ date, label: shortDayLabel(date), present: 0 })),
        expenseTrend: dates.map((date) => ({ date, label: shortDayLabel(date), amount: 0 })),
        queues: {
          transfersToConfirm: [],
          leaveRequests: [],
          machineRequests: [],
          safetyHazards: [],
        },
      };
    }

    const wallets = await this.prisma.siteWallet.findMany({
      where: { companyId, siteId: { in: targetSiteIds } },
      select: { id: true, siteId: true, balance: true },
    });
    const walletIds = wallets.map((w) => w.id);
    const walletBalance = wallets.reduce((s, w) => s + num(w.balance), 0);

    const startDate = new Date(`${dates[0]}T00:00:00.000Z`);

    const leaveWhere = companyWide
      ? { companyId, status: 'PENDING' as const }
      : {
          companyId,
          status: 'PENDING' as const,
          employee: {
            memberships: {
              some: {
                endedAt: null,
                department: {
                  siteId: { in: targetSiteIds },
                },
              },
            },
          },
        };

    const [
      todaySessions,
      openMachineryRequests,
      pendingTransfersToConfirm,
      pendingLeavesCount,
      openSafetyHazards,
      transfersQueue,
      leavesQueue,
      machineQueue,
      hazardQueue,
      attendanceTrend,
      recentExpenses,
    ] = await Promise.all([
      this.prisma.attendanceSession.findMany({
        where: { companyId, siteId: { in: targetSiteIds }, businessDate: today },
        select: { employeeId: true },
      }),
      this.prisma.machineRequest.count({
        where: {
          companyId,
          siteId: { in: targetSiteIds },
          status: { in: [...OPEN_MACHINE_REQUEST_STATUSES] },
        },
      }),
      this.prisma.walletTransfer.count({
        where: { companyId, siteId: { in: targetSiteIds }, status: 'RECORDED' },
      }),
      this.prisma.leaveRequest.count({
        where: leaveWhere,
      }),
      this.prisma.safetyHazard.count({
        where: {
          companyId,
          siteId: { in: targetSiteIds },
          status: { in: [...OPEN_HAZARD_STATUSES] },
        },
      }),
      this.prisma.walletTransfer.findMany({
        where: { companyId, siteId: { in: targetSiteIds }, status: 'RECORDED' },
        orderBy: { transferredAt: 'desc' },
        take: 5,
        include: { site: { select: { id: true, code: true, name: true } } },
      }),
      this.prisma.leaveRequest.findMany({
        where: leaveWhere,
        orderBy: { createdAt: 'desc' },
        take: 5,
        include: {
          employee: { select: { id: true, displayName: true, employeeCode: true } },
        },
      }),
      this.prisma.machineRequest.findMany({
        where: {
          companyId,
          siteId: { in: targetSiteIds },
          status: { in: [...OPEN_MACHINE_REQUEST_STATUSES] },
        },
        orderBy: { createdAt: 'desc' },
        take: 5,
        include: { site: { select: { id: true, code: true, name: true } } },
      }),
      this.prisma.safetyHazard.findMany({
        where: {
          companyId,
          siteId: { in: targetSiteIds },
          status: { in: [...OPEN_HAZARD_STATUSES] },
        },
        orderBy: { createdAt: 'desc' },
        take: 5,
        include: { site: { select: { id: true, code: true, name: true } } },
      }),
      this.buildAttendanceTrend(companyId, dates, targetSiteIds),
      walletIds.length > 0
        ? this.prisma.walletExpense.findMany({
            where: {
              companyId,
              walletId: { in: walletIds },
              status: 'POSTED',
              expenseDate: { gte: startDate },
            },
            select: { expenseDate: true, amount: true },
          })
        : Promise.resolve([]),
    ]);

    const expenseByDate = new Map<string, number>();
    for (const d of dates) expenseByDate.set(d, 0);
    for (const ex of recentExpenses) {
      const key = isoDate(new Date(ex.expenseDate));
      expenseByDate.set(key, (expenseByDate.get(key) ?? 0) + num(ex.amount));
    }

    return {
      period,
      asOf: now.toISOString(),
      sites: accessibleSites,
      kpis: {
        presentToday: new Set(todaySessions.map((s) => s.employeeId)).size,
        walletBalance: Number(walletBalance.toFixed(2)),
        openMachineryRequests,
        pendingTransfersToConfirm,
        pendingLeavesCount,
        openSafetyHazards,
      },
      attendanceTrend,
      expenseTrend: dates.map((date) => ({
        date,
        label: shortDayLabel(date),
        amount: Number((expenseByDate.get(date) ?? 0).toFixed(2)),
      })),
      queues: {
        transfersToConfirm: transfersQueue.map((tr) => ({
          id: tr.id,
          requestId: tr.requestId,
          siteId: tr.siteId,
          siteName: tr.site?.name ?? 'Site',
          amount: num(tr.amount),
          reference: tr.reference,
          transferredAt: tr.transferredAt,
        })),
        leaveRequests: leavesQueue.map((l) => ({
          id: l.id,
          employeeId: l.employeeId,
          employeeName: l.employee?.displayName ?? 'Employee',
          employeeCode: l.employee?.employeeCode ?? '',
          leaveType: l.leaveType,
          totalDays: num(l.totalDays),
          startDate: l.startDate,
          status: l.status,
        })),
        machineRequests: machineQueue.map((m) => ({
          id: m.id,
          code: m.code,
          siteId: m.siteId,
          siteName: m.site?.name ?? 'Site',
          workTitle: m.workTitle,
          priority: m.priority,
          status: m.status,
          createdAt: m.createdAt,
        })),
        safetyHazards: hazardQueue.map((h) => ({
          id: h.id,
          code: h.code,
          siteId: h.siteId,
          siteName: h.site?.name ?? 'Site',
          title: h.title,
          severity: h.severity,
          status: h.status,
          createdAt: h.createdAt,
        })),
      },
    };
  }
}
