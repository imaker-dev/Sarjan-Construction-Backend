// Safety — department dashboard read model.
//
// One scoped read surface for Safety department staff, PI/PD leadership and
// tenant administrators. Section authority always delegates to the same
// rules the operational reads enforce — the hazard/record audience clause,
// labour DIRECTORY_OPS, TVT_SESSION_VIEW, incident/inspection/CAPA operation
// sets, machinery task claim eligibility — never a looser re-implementation.
// Coverage follows the M8 contract: approved system-role scopes ∪
// (SAFETY_DASHBOARD_VIEW effective departments ∩ SAFETY_HAZARD_READ API
// scopes); explicit out-of-coverage filters fail closed.
//
// Time semantics:
//   - Live snapshot: queues, statuses, holds, rosters.
//   - businessDate: per-site local date (site.timezone ?? project.timezone
//     ?? 'Asia/Kolkata'); an explicit businessDate filter wins for all sites.
//   - Period events ([from, to), ≤93d): created/closed/decision counts.
//   - No historical-as-of reconstruction is claimed anywhere.
//
// Performance: constant query count per section (groupBy/count facets and
// batched lookups), no per-row queries, keyset/offset cursors on row lists.
// Reads never mutate records, finalize attendance, or emit notifications.

import { Prisma, PrismaClient } from '@prisma/client';
import type { ActorContext } from '../../organization/types.js';
import type { ReadableScopes } from '../../access-control/service.js';
import { localDateFor } from '../../../common/zoned-time.js';
import { evaluateLabourOnboarding } from '../../labour/onboarding-checklist.js';
import type { SafetyService } from '../service.js';
import {
  CAPA_READ_OPS,
  HAZARD_PRIVILEGED_OPS,
  INCIDENT_READ_OPS,
  LABOUR_DIRECTORY_OPS,
  MAX_ACTION_ITEMS,
  OP_DASHBOARD_VIEW,
  OP_MACHINE_INSPECTION_CONDUCT,
  OP_MACHINE_INSPECTION_VIEW,
  OP_TVT_SESSION_VIEW,
  PERM_SAFETY_READ,
  RECORD_PRIVILEGED_OPS,
  SAFETY_INSPECTION_READ_OPS,
  approvedReadRoleKeys,
  assertPeriod,
  boundedLimit,
  decodeIdCursor,
  decodeTimeCursor,
  encodeIdCursor,
  encodeTimeCursor,
  hazardAudienceWhere,
  recordAudienceWhere,
  siteBusinessDates,
  type DashboardContext,
  type DashboardFilter,
} from './context.js';

const PERM_MACHINE_READ = 'MACHINERY_MACHINE_READ';
const PERM_LEAVE_APPROVE = 'LEAVE_APPROVE';

const OPEN_HAZARD_STATUSES = [
  'OPEN',
  'UNDER_REVIEW',
  'ACCEPTED',
  'IN_PROGRESS',
  'RESOLUTION_SUBMITTED',
  'RETURNED',
] as const;
const OPEN_CAPA_STATUSES = [
  'OPEN',
  'ASSIGNED',
  'IN_PROGRESS',
  'PENDING_VERIFICATION',
  'ESCALATED',
] as const;
const OPEN_TASK_STATUSES = [
  'OPEN',
  'ASSIGNED',
  'IN_PROGRESS',
  'RETURNED',
  'ESCALATED_UNASSIGNED',
] as const;

export interface SafetyDashboardDeps {
  resolveReadableScopes: (
    principalId: string,
    permissionKey: string,
    companyId: string,
  ) => Promise<ReadableScopes | null>;
  departmentsWhereOperationEffective: (
    actor: ActorContext,
    companyId: string,
    operationKey: string,
    candidateDeptIds: string[],
  ) => Promise<Set<string>>;
  safetyService: Pick<SafetyService, 'dashboardReadContext'>;
}

interface SiteRow {
  id: string;
  projectId: string;
  timezone: string;
  name: string;
  code: string;
}

interface SectionMeta {
  generatedAt: string;
  businessDate?: string | undefined;
  period?: { from: string; to: string } | undefined;
}

interface RestrictedSection {
  available: false;
  reason: string;
}

const restricted = (reason: string): RestrictedSection => ({ available: false, reason });

export class SafetyDashboardService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly deps: SafetyDashboardDeps,
  ) {}

  // ------------------------------------------------------------------
  // Coverage: sites the caller may browse under SAFETY_DASHBOARD_VIEW.
  //   coverage = approvedSystemRoleScopes ∪ (opCoverage ∩ apiScopes)
  // Same contract as the machinery dashboard — an API-permission scope and
  // an effective operation must agree on the site.
  // ------------------------------------------------------------------
  private async coverageFor(
    actor: ActorContext,
    companyId: string,
  ): Promise<{ allSites: boolean; siteIds: Set<string>; projectIds: Set<string> }> {
    const now = new Date();
    const siteRows = await this.prisma.site.findMany({
      where: { companyId },
      select: { id: true, projectId: true, project: { select: { headOfficeId: true } } },
    });
    const sitesOfProject = new Map<string, string[]>();
    const sitesOfHeadOffice = new Map<string, string[]>();
    for (const s of siteRows) {
      const pl = sitesOfProject.get(s.projectId) ?? [];
      pl.push(s.id);
      sitesOfProject.set(s.projectId, pl);
      {
        const hl = sitesOfHeadOffice.get(s.project.headOfficeId) ?? [];
        hl.push(s.id);
        sitesOfHeadOffice.set(s.project.headOfficeId, hl);
      }
    }

    // (a) approved system-role scopes (tenant admin + project leadership).
    const roleGrants = await this.prisma.roleAssignment.findMany({
      where: {
        companyId,
        principalId: actor.actorId,
        revokedAt: null,
        OR: [{ effectiveFrom: null }, { effectiveFrom: { lte: now } }],
        AND: [{ OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }] }],
        role: { isSystem: true, key: { in: [...approvedReadRoleKeys()] } },
      },
      select: { scopeType: true, siteId: true, projectId: true, headOfficeId: true },
    });
    const roleSites = new Set<string>();
    const roleProjects = new Set<string>();
    let roleCompanyWide = false;
    for (const g of roleGrants) {
      if (g.scopeType === 'COMPANY') roleCompanyWide = true;
      else if (g.scopeType === 'SITE' && g.siteId !== null) roleSites.add(g.siteId);
      else if (g.scopeType === 'PROJECT' && g.projectId !== null) {
        roleProjects.add(g.projectId);
        for (const s of sitesOfProject.get(g.projectId) ?? []) roleSites.add(s);
      } else if (g.scopeType === 'HEAD_OFFICE' && g.headOfficeId !== null) {
        for (const s of sitesOfHeadOffice.get(g.headOfficeId) ?? []) roleSites.add(s);
      }
    }

    // (b) API-permission readable scopes for SAFETY_HAZARD_READ.
    const apiScopes = await this.deps.resolveReadableScopes(
      actor.actorId,
      PERM_SAFETY_READ,
      companyId,
    );
    const apiSites = new Set<string>();
    const apiProjects = new Set<string>();
    let apiCompanyWide = false;
    if (apiScopes !== null) {
      apiCompanyWide = apiScopes.companyWide;
      for (const s of apiScopes.siteIds) apiSites.add(s);
      for (const p of apiScopes.projectIds) {
        apiProjects.add(p);
        for (const s of sitesOfProject.get(p) ?? []) apiSites.add(s);
      }
      for (const h of apiScopes.headOfficeIds) {
        for (const s of sitesOfHeadOffice.get(h) ?? []) apiSites.add(s);
      }
    }

    // (c) Operation-anchored coverage — departments where
    // SAFETY_DASHBOARD_VIEW is effective for this actor right now.
    const departments = await this.prisma.department.findMany({
      where: { companyId, status: 'ACTIVE' },
      select: { id: true, scopeType: true, siteId: true, projectId: true, baseHeadOfficeId: true },
    });
    const opDeptIds = await this.deps.departmentsWhereOperationEffective(
      actor,
      companyId,
      OP_DASHBOARD_VIEW,
      departments.map((d) => d.id),
    );
    const opSites = new Set<string>();
    const opProjects = new Set<string>();
    for (const d of departments) {
      if (!opDeptIds.has(d.id)) continue;
      if (d.scopeType === 'COMPANY') {
        for (const s of siteRows) opSites.add(s.id);
        for (const p of sitesOfProject.keys()) opProjects.add(p);
      } else if (d.scopeType === 'SITE' && d.siteId !== null) {
        opSites.add(d.siteId);
      } else if (d.scopeType === 'PROJECT' && d.projectId !== null) {
        opProjects.add(d.projectId);
        for (const s of sitesOfProject.get(d.projectId) ?? []) opSites.add(s);
      } else if (d.scopeType === 'HEAD_OFFICE' && d.baseHeadOfficeId !== null) {
        for (const s of sitesOfHeadOffice.get(d.baseHeadOfficeId) ?? []) opSites.add(s);
      }
    }

    const siteIds = new Set<string>(roleSites);
    const projectIds = new Set<string>(roleProjects);
    const intersect = apiCompanyWide
      ? opSites
      : new Set([...opSites].filter((s) => apiSites.has(s)));
    const intersectProjects = apiCompanyWide
      ? opProjects
      : new Set([...opProjects].filter((p) => apiProjects.has(p)));
    for (const s of intersect) siteIds.add(s);
    for (const p of intersectProjects) projectIds.add(p);
    return { allSites: roleCompanyWide, siteIds, projectIds };
  }

  // ------------------------------------------------------------------
  // Shared read context: coverage + domain read visibility + validated
  // filters. Fail-closed on any out-of-coverage explicit filter.
  // ------------------------------------------------------------------
  private async context(
    actor: ActorContext,
    companyId: string,
    filter: DashboardFilter,
  ): Promise<DashboardContext> {
    assertPeriod(filter);
    const now = new Date();
    const [ctx0, coverage] = await Promise.all([
      this.deps.safetyService.dashboardReadContext(actor, companyId),
      this.coverageFor(actor, companyId),
    ]);

    let closedOut = false;
    const covered = (siteId: string) => coverage.allSites || coverage.siteIds.has(siteId);
    if (filter.siteId !== undefined && !covered(filter.siteId)) closedOut = true;
    if (filter.projectId !== undefined && !coverage.allSites) {
      const site = coverage.projectIds.has(filter.projectId);
      const viaSites = await this.prisma.site.count({
        where: { companyId, projectId: filter.projectId, id: { in: [...coverage.siteIds] } },
      });
      if (!site && viaSites === 0) closedOut = true;
    }

    const hazardPrivileged =
      ctx0.hazardVisibility.privileged ||
      ctx0.isLeadership ||
      ctx0.ops.some((k) => (HAZARD_PRIVILEGED_OPS as readonly string[]).includes(k));

    return {
      companyId,
      actor,
      employeeId: ctx0.employeeId,
      isOwner: ctx0.isOwner,
      isLeadership: ctx0.isLeadership,
      ops: new Set(ctx0.ops),
      audienceDeptIds: ctx0.hazardVisibility.audienceDeptIds,
      hazardPrivileged,
      boundary: ctx0.boundary,
      coverage,
      closedOut,
      siteFilter: coverage.allSites ? null : [...coverage.siteIds],
      now,
      dueWithinDays: filter.dueWithinDays ?? 30,
    };
  }

  private hasAnyOp(ctx: DashboardContext, keys: readonly string[]): boolean {
    return keys.some((k) => ctx.ops.has(k));
  }

  /** No coverage at all → every section returns empty honest shape. */
  private noCoverage(ctx: DashboardContext): boolean {
    return (
      ctx.closedOut ||
      (!ctx.coverage.allSites &&
        ctx.coverage.siteIds.size === 0 &&
        ctx.coverage.projectIds.size === 0)
    );
  }

  /** Covered sites with resolved timezone (site.timezone ?? project tz ?? default). */
  private async coveredSites(ctx: DashboardContext): Promise<SiteRow[]> {
    if (this.noCoverage(ctx)) return [];
    return this.prisma.site
      .findMany({
        where: {
          companyId: ctx.companyId,
          ...(ctx.coverage.allSites ? {} : { id: { in: [...ctx.coverage.siteIds] } }),
        },
        select: {
          id: true,
          projectId: true,
          name: true,
          code: true,
          timezone: true,
          project: { select: { timezone: true } },
        },
      })
      .then((rows) =>
        rows.map((r) => ({
          id: r.id,
          projectId: r.projectId,
          name: r.name,
          code: r.code,
          timezone: r.timezone ?? r.project.timezone,
        })),
      );
  }

  /** Covered SAFETY departments + their covered member employee ids. */
  private async safetyMembership(ctx: DashboardContext): Promise<{
    departmentIds: string[];
    memberIds: string[];
  }> {
    if (this.noCoverage(ctx)) return { departmentIds: [], memberIds: [] };
    const depts = await this.prisma.department.findMany({
      where: { companyId: ctx.companyId, category: 'SAFETY', status: 'ACTIVE' },
      select: { id: true, scopeType: true, siteId: true, projectId: true, baseHeadOfficeId: true },
    });
    const coveredDepts = depts.filter((d) => {
      if (ctx.coverage.allSites) return true;
      if (d.scopeType === 'SITE') return d.siteId !== null && ctx.coverage.siteIds.has(d.siteId);
      if (d.scopeType === 'PROJECT')
        return d.projectId !== null && ctx.coverage.projectIds.has(d.projectId);
      return ctx.coverage.siteIds.size > 0; // COMPANY/HO depts read along covered sites
    });
    const departmentIds = coveredDepts.map((d) => d.id);
    if (departmentIds.length === 0) return { departmentIds, memberIds: [] };
    const members = await this.prisma.departmentMembership.findMany({
      where: {
        companyId: ctx.companyId,
        departmentId: { in: departmentIds },
        startedAt: { lte: ctx.now },
        OR: [{ endedAt: null }, { endedAt: { gt: ctx.now } }],
        employee: { status: 'ACTIVE' },
      },
      select: { employeeId: true },
      distinct: ['employeeId'],
    });
    return { departmentIds, memberIds: members.map((m) => m.employeeId) };
  }

  private meta(ctx: DashboardContext, filter: DashboardFilter, businessDate?: string): SectionMeta {
    return {
      generatedAt: ctx.now.toISOString(),
      ...(businessDate !== undefined ? { businessDate } : {}),
      ...(filter.from !== undefined && filter.to !== undefined
        ? { period: { from: filter.from.toISOString(), to: filter.to.toISOString() } }
        : {}),
    };
  }

  // ==================================================================
  // OVERVIEW — one card per authorized section. Counts never mix
  // overlapping populations; each card carries its drilldown target.
  // ==================================================================
  async overview(actor: ActorContext, companyId: string, filter: DashboardFilter) {
    const ctx = await this.context(actor, companyId, filter);
    const sites = await this.coveredSites(ctx);
    const dateMap = siteBusinessDates(ctx.now, sites, filter.businessDate);
    const { memberIds } = await this.safetyMembership(ctx);

    const siteIn =
      ctx.coverage.allSites || filter.siteId !== undefined
        ? {}
        : { siteId: { in: [...ctx.coverage.siteIds] } };
    const explicitSite = filter.siteId !== undefined ? { siteId: filter.siteId } : siteIn;

    const [
      labourEmployees,
      activeEngagements,
      tvtToday,
      hazardsOpen,
      hazardsCritical,
      capaOverdue,
      recordsPending,
      docsPending,
      machinePool,
      safetyInspectionsOpen,
    ] = await Promise.all([
      this.noCoverage(ctx)
        ? Promise.resolve(0)
        : this.prisma.labourEngagement
            .findMany({
              where: {
                companyId,
                status: 'ACTIVE',
                startedAt: { lte: ctx.now },
                ...explicitSite,
              },
              select: { employeeId: true },
              distinct: ['employeeId'],
            })
            .then((r) => r.length),
      this.noCoverage(ctx)
        ? Promise.resolve(0)
        : this.prisma.labourEngagement.count({
            where: { companyId, status: 'ACTIVE', startedAt: { lte: ctx.now }, ...explicitSite },
          }),
      this.tvtTodayCounts(ctx, sites, dateMap),
      this.noCoverage(ctx)
        ? Promise.resolve(0)
        : this.prisma.safetyHazard.count({
            where: {
              companyId,
              status: { in: [...OPEN_HAZARD_STATUSES] },
              ...(ctx.coverage.allSites
                ? {}
                : {
                    OR: [
                      { siteId: { in: [...ctx.coverage.siteIds] } },
                      { projectId: { in: [...ctx.coverage.projectIds] } },
                    ],
                  }),
              ...hazardAudienceWhere(ctx),
            },
          }),
      this.noCoverage(ctx)
        ? Promise.resolve(0)
        : this.prisma.safetyHazard.count({
            where: {
              companyId,
              status: { in: [...OPEN_HAZARD_STATUSES] },
              severity: { in: ['HIGH', 'CRITICAL'] },
              ...(ctx.coverage.allSites
                ? {}
                : {
                    OR: [
                      { siteId: { in: [...ctx.coverage.siteIds] } },
                      { projectId: { in: [...ctx.coverage.projectIds] } },
                    ],
                  }),
              ...hazardAudienceWhere(ctx),
            },
          }),
      this.capaOverdueCount(ctx, sites, dateMap),
      this.recordsPendingCount(ctx),
      this.docsPendingCount(ctx),
      this.machineTaskPoolCount(ctx),
      this.noCoverage(ctx)
        ? Promise.resolve(0)
        : this.prisma.safetyInspection.count({
            where: {
              companyId,
              status: { in: ['DRAFT', 'IN_PROGRESS', 'SUBMITTED'] },
              ...explicitSite,
            },
          }),
    ]);

    return {
      ...this.meta(ctx, filter, filter.businessDate),
      siteDates: Object.fromEntries(dateMap),
      cards: {
        safetyEmployees: {
          value: memberIds.length,
          definition:
            'Distinct active employees with an in-window membership in a covered SAFETY department',
          timeBasis: 'live',
          drilldown: { path: '/api/v1/safety/dashboard/workforce' },
        },
        labourAtSites: {
          value: labourEmployees,
          definition: 'Distinct labour employees holding an ACTIVE engagement at a covered site',
          timeBasis: 'live',
          drilldown: { path: '/api/v1/safety/dashboard/labour' },
        },
        activeEngagements: {
          value: activeEngagements,
          definition:
            'ACTIVE labour engagements (startedAt <= now) at covered sites — engagement count, not persons',
          timeBasis: 'live',
          drilldown: { path: '/api/v1/labours' },
        },
        tvtToday: {
          ...tvtToday,
          definition:
            'TVT sessions whose site-local businessDate is today; roster expected/present counts',
          timeBasis: 'site-local business date',
          drilldown: { path: '/api/v1/safety/dashboard/tvt' },
        },
        hazardsOpen: {
          value: hazardsOpen,
          definition:
            'Hazards visible to the caller in any non-CLOSED/non-MITIGATED lifecycle status',
          timeBasis: 'live',
          drilldown: { path: '/api/v1/safety/dashboard/hazards' },
        },
        hazardsCriticalOpen: {
          value: hazardsCritical,
          definition: 'Open hazards at HIGH or CRITICAL severity (audience-filtered)',
          timeBasis: 'live',
          drilldown: {
            path: '/api/v1/safety/dashboard/hazards',
            filters: { severity: 'CRITICAL' },
          },
        },
        capaOverdue: {
          ...capaOverdue,
          definition:
            'Corrective actions in open status whose dueDate is before the site-local date',
          timeBasis: 'site-local business date',
          drilldown: { path: '/api/v1/safety/dashboard/hazards', filters: { overdueOnly: 'true' } },
        },
        recordsPendingReview: {
          ...recordsPending,
          definition: 'Daily safety records in SUBMITTED or UNDER_REVIEW (audience-filtered)',
          timeBasis: 'live',
          drilldown: { path: '/api/v1/safety/dashboard/records' },
        },
        documentsPendingVerification: {
          ...docsPending,
          definition: 'Employee documents at covered-site labour in PENDING verification',
          timeBasis: 'live',
          drilldown: { path: '/api/v1/safety/dashboard/documents' },
        },
        machineInspectionsForSafety: {
          ...machinePool,
          definition:
            'Machinery inspection tasks pooled to the caller’s eligible SAFETY departments or personally assigned',
          timeBasis: 'live',
          drilldown: { path: '/api/v1/safety/dashboard/inspections' },
        },
        safetyInspectionsOpen: {
          value: safetyInspectionsOpen,
          definition: 'Safety inspections in DRAFT/IN_PROGRESS/SUBMITTED at covered sites',
          timeBasis: 'live',
          drilldown: { path: '/api/v1/safety/dashboard/inspections' },
        },
      },
    };
  }

  // ==================================================================
  // WORKFORCE — Safety dept membership + attendance + leave (counts only;
  // no per-person attendance/leave rows are ever returned here).
  // ==================================================================
  async workforce(actor: ActorContext, companyId: string, filter: DashboardFilter) {
    const ctx = await this.context(actor, companyId, filter);
    const sites = await this.coveredSites(ctx);
    const dateMap = siteBusinessDates(ctx.now, sites, filter.businessDate);
    const { departmentIds, memberIds } = await this.safetyMembership(ctx);

    if (memberIds.length === 0) {
      return {
        ...this.meta(ctx, filter, filter.businessDate),
        departments: departmentIds.length,
        members: { total: 0 },
        attendance: { available: true, ...this.emptyAttendance() },
        leave: { approvedToday: 0, pendingRequests: restricted('NO_MEMBERS') },
      };
    }

    // Sessions are site-punched: count a session only when its businessDate
    // equals that site's local date (or the explicit businessDate filter).
    const sessions = await this.prisma.attendanceSession.findMany({
      where: {
        companyId,
        employeeId: { in: memberIds },
        status: { not: 'REJECTED' },
        OR: [{ siteId: { in: sites.map((s) => s.id) } }, { headOfficeId: { not: null } }],
        businessDate: { in: [...new Set(dateMap.values())] },
      },
      select: {
        id: true,
        employeeId: true,
        siteId: true,
        status: true,
        businessDate: true,
        isFlagged: true,
      },
    });
    const sessionsToday = sessions.filter(
      (s) => s.siteId === null || dateMap.get(s.siteId) === s.businessDate,
    );
    const attendance = {
      available: true,
      clockedIn: sessionsToday.filter((s) => s.status === 'IN_PROGRESS').length,
      clockedOut: sessionsToday.filter((s) => s.status === 'COMPLETED').length,
      autoClosed: sessionsToday.filter((s) => s.status === 'AUTO_CLOSED').length,
      flagged: sessionsToday.filter((s) => s.isFlagged).length,
      missingCheckout: await this.missingCheckoutCount(ctx, memberIds, sites, dateMap),
      noPunch: memberIds.length - new Set(sessionsToday.map((s) => s.employeeId)).size,
      note: 'noPunch is informational only — a missing punch is NOT a confirmed absence',
    };

    // Approved leave covering the business date. A member counts when their
    // approved leave covers ANY in-scope site-local business date.
    const distinctDates = [...new Set(dateMap.values())].map((d) => new Date(d + 'T00:00:00.000Z'));
    const approvedLeave = await this.prisma.leaveRequest.count({
      where: {
        companyId,
        employeeId: { in: memberIds },
        status: 'APPROVED',
        OR: distinctDates.map((d) => ({ startDate: { lte: d }, endDate: { gte: d } })),
      },
    });

    // Pending leave — caller must hold LEAVE_APPROVE over the covered sites
    // (same rule the approval queue enforces). Counts stay aggregate only.
    const approveScopes = await this.deps.resolveReadableScopes(
      actor.actorId,
      PERM_LEAVE_APPROVE,
      companyId,
    );
    const leaveApproved = await this.prisma.leaveRequest.count({
      where: { companyId, employeeId: { in: memberIds }, status: 'APPROVED' },
    });
    let pendingLeave: { available: boolean; count?: number; reason?: string };
    if (ctx.isOwner || approveScopes?.companyWide === true) {
      pendingLeave = {
        available: true,
        count: await this.prisma.leaveRequest.count({
          where: { companyId, employeeId: { in: memberIds }, status: 'PENDING' },
        }),
      };
    } else if (approveScopes !== null) {
      const approveSites = await this.expandScopes(companyId, approveScopes);
      const coveredSet = new Set(sites.map((s) => s.id));
      const fullyCovered = [...coveredSet].every((s) => approveSites.has(s));
      if (!fullyCovered) {
        pendingLeave = restricted(
          'LEAVE_APPROVE_SCOPE_PARTIAL: approval scope does not cover all selected sites',
        );
      } else {
        pendingLeave = {
          available: true,
          count: await this.prisma.leaveRequest.count({
            where: { companyId, employeeId: { in: memberIds }, status: 'PENDING' },
          }),
        };
      }
    } else {
      pendingLeave = restricted('LEAVE_APPROVE_REQUIRED: caller holds no leave-approval scope');
    }

    return {
      ...this.meta(ctx, filter, filter.businessDate),
      departments: departmentIds.length,
      members: { total: memberIds.length },
      attendance,
      leave: {
        approvedToday: approvedLeave,
        approvedTotal: leaveApproved,
        pendingRequests: pendingLeave,
      },
      notes: [
        'Attendance counts are dept-member aggregates only; per-person rows stay behind the attendance APIs.',
        'Employee attendance and labour TVT attendance are separate populations — never summed.',
      ],
    };
  }

  private emptyAttendance() {
    return {
      clockedIn: 0,
      clockedOut: 0,
      autoClosed: 0,
      flagged: 0,
      missingCheckout: 0,
      noPunch: 0,
      note: 'noPunch is informational only — a missing punch is NOT a confirmed absence',
    };
  }

  /** IN_PROGRESS sessions older than the site's local businessDate — a stale
   *  open session means checkout never happened. */
  private async missingCheckoutCount(
    ctx: DashboardContext,
    memberIds: string[],
    sites: SiteRow[],
    dateMap: Map<string, string>,
  ): Promise<number> {
    const sessions = await this.prisma.attendanceSession.findMany({
      where: {
        companyId: ctx.companyId,
        employeeId: { in: memberIds },
        status: 'IN_PROGRESS',
        siteId: { in: sites.map((s) => s.id) },
      },
      select: { siteId: true, businessDate: true },
    });
    return sessions.filter(
      (s) => s.siteId !== null && s.businessDate < (dateMap.get(s.siteId) ?? ''),
    ).length;
  }

  // ==================================================================
  // LABOUR — registration/engagement/card aggregates. Sensitive fields
  // (Aadhaar/PAN/bank/medical/contact) are never selected; counts only.
  // ==================================================================
  async labour(actor: ActorContext, companyId: string, filter: DashboardFilter) {
    const ctx = await this.context(actor, companyId, filter);
    if (!ctx.isOwner && !this.hasAnyOp(ctx, LABOUR_DIRECTORY_OPS)) {
      return { ...this.meta(ctx, filter), ...restricted('LABOUR_DIRECTORY_OPS_REQUIRED') };
    }
    if (this.noCoverage(ctx)) {
      return { ...this.meta(ctx, filter), available: true, totals: this.emptyLabour() };
    }

    const engagementWhere: Prisma.LabourEngagementWhereInput = {
      companyId,
      ...(ctx.coverage.allSites ? {} : { siteId: { in: [...ctx.coverage.siteIds] } }),
      ...(filter.siteId !== undefined ? { siteId: filter.siteId } : {}),
      ...(filter.projectId !== undefined ? { projectId: filter.projectId } : {}),
      ...(filter.contractorId !== undefined ? { contractorId: filter.contractorId } : {}),
      ...(filter.skillCategory !== undefined
        ? { skillCategory: filter.skillCategory as never }
        : {}),
      ...(filter.employeeId !== undefined ? { employeeId: filter.employeeId } : {}),
    };
    const activeWhere: Prisma.LabourEngagementWhereInput = {
      ...engagementWhere,
      status: 'ACTIVE',
      startedAt: { lte: ctx.now },
    };

    const [
      registeredRows,
      activeRows,
      byStatus,
      bySkill,
      byContractor,
      newInPeriod,
      periodEngagements,
      cards,
      labourRows,
    ] = await Promise.all([
      this.prisma.labourEngagement.findMany({
        where: engagementWhere,
        select: { employeeId: true },
        distinct: ['employeeId'],
      }),
      this.prisma.labourEngagement.findMany({
        where: activeWhere,
        select: { employeeId: true },
        distinct: ['employeeId'],
      }),
      this.prisma.labourEngagement.groupBy({
        by: ['status'],
        where: engagementWhere,
        _count: { _all: true },
      }),
      this.prisma.labourEngagement.groupBy({
        by: ['skillCategory'],
        where: activeWhere,
        _count: { _all: true },
      }),
      this.prisma.labourEngagement.groupBy({
        by: ['contractorId'],
        where: activeWhere,
        _count: { _all: true },
      }),
      filter.from !== undefined && filter.to !== undefined
        ? this.prisma.labourEngagement.count({
            where: { ...engagementWhere, createdAt: { gte: filter.from, lt: filter.to } },
          })
        : Promise.resolve(null),
      filter.from !== undefined && filter.to !== undefined
        ? this.prisma.labourEngagement.findMany({
            where: { ...engagementWhere, createdAt: { gte: filter.from, lt: filter.to } },
            select: { employeeId: true },
          })
        : Promise.resolve([]),
      this.prisma.labourCard.groupBy({
        by: ['status'],
        where: {
          companyId,
          employee: { labourEngagements: { some: engagementWhere } },
        },
        _count: { _all: true },
      }),
      this.prisma.labourEngagement.findMany({
        where: activeWhere,
        select: {
          employeeId: true,
          fitnessStatus: true,
          fitnessUntil: true,
          employee: { select: { id: true, contactPhone: true } },
        },
      }),
    ]);

    const labourIds = [...new Set(labourRows.map((r) => r.employeeId))];
    const docTypes =
      labourIds.length === 0
        ? []
        : await this.prisma.employeeDocument.findMany({
            where: { companyId, employeeId: { in: labourIds } },
            select: { employeeId: true, documentType: true },
          });
    const docTypeMap = new Map<string, Set<string>>();
    for (const d of docTypes) {
      const set = docTypeMap.get(d.employeeId) ?? new Set<string>();
      set.add(d.documentType);
      docTypeMap.set(d.employeeId, set);
    }

    const seen = new Set<string>();
    const missingTotals = new Map<string, number>();
    let onboardingPending = 0;
    let fitnessExpired = 0;
    let fitnessExpiring = 0;
    const horizon = new Date(ctx.now.getTime() + ctx.dueWithinDays * 86_400_000);
    for (const row of labourRows) {
      if (seen.has(row.employeeId)) continue;
      seen.add(row.employeeId);
      const evaln = evaluateLabourOnboarding({
        contactPhone: row.employee.contactPhone,
        fitnessStatus: row.fitnessStatus,
        documentTypes: docTypeMap.get(row.employeeId) ?? new Set(),
      });
      if (evaln.onboardingPendingCount > 0) onboardingPending += 1;
      for (const item of evaln.onboardingMissing) {
        missingTotals.set(item.key, (missingTotals.get(item.key) ?? 0) + 1);
      }
      if (row.fitnessStatus === 'FIT' && row.fitnessUntil !== null) {
        if (row.fitnessUntil < ctx.now) fitnessExpired += 1;
        else if (row.fitnessUntil <= horizon) fitnessExpiring += 1;
      }
    }

    let returningInPeriod: number | null = null;
    if (filter.from !== undefined && filter.to !== undefined) {
      const periodEmpIds = [...new Set(periodEngagements.map((e) => e.employeeId))];
      if (periodEmpIds.length === 0) {
        returningInPeriod = 0;
      } else {
        const earlier = await this.prisma.labourEngagement.findMany({
          where: {
            companyId,
            employeeId: { in: periodEmpIds },
            createdAt: { lt: filter.from },
          },
          select: { employeeId: true },
          distinct: ['employeeId'],
        });
        returningInPeriod = new Set(earlier.map((e) => e.employeeId)).size;
      }
    }

    const contractorIds = byContractor
      .map((b) => b.contractorId)
      .filter((c): c is string => c !== null);
    const contractors =
      contractorIds.length === 0
        ? []
        : await this.prisma.contractor.findMany({
            where: { id: { in: contractorIds }, companyId },
            select: { id: true, name: true },
          });
    const contractorName = new Map(contractors.map((c) => [c.id, c.name]));

    return {
      ...this.meta(ctx, filter),
      available: true,
      totals: {
        registeredLabour: registeredRows.length,
        activeLabourIdentities: activeRows.length,
        engagementsByStatus: Object.fromEntries(byStatus.map((g) => [g.status, g._count._all])),
        newRegistrationsInPeriod: newInPeriod,
        returningWorkersInPeriod: returningInPeriod,
        onboardingPending,
        missingRequirements: Object.fromEntries(missingTotals),
        fitnessExpired,
        fitnessExpiringWithinDays: fitnessExpiring,
      },
      bySkillCategory: Object.fromEntries(bySkill.map((g) => [g.skillCategory, g._count._all])),
      byContractor: byContractor.map((g) => ({
        contractorId: g.contractorId,
        contractorName:
          g.contractorId !== null ? (contractorName.get(g.contractorId) ?? null) : null,
        activeEngagements: g._count._all,
      })),
      cards: Object.fromEntries(cards.map((g) => [g.status, g._count._all])),
      notes: [
        'registeredLabour counts distinct employees with any engagement at covered sites; engagements are counted separately - do not add the two.',
        'No Aadhaar/PAN/bank/medical/document-image or unrestricted contact fields are returned.',
        'Induction/medical readiness: only the reviewer-set fitnessStatus/fitnessUntil indicator is authoritative - full medical records are out of scope.',
      ],
    };
  }

  private emptyLabour() {
    return {
      registeredLabour: 0,
      activeLabourIdentities: 0,
      engagementsByStatus: {},
      newRegistrationsInPeriod: null,
      returningWorkersInPeriod: null,
      onboardingPending: 0,
      missingRequirements: {},
      fitnessExpired: 0,
      fitnessExpiringWithinDays: 0,
    };
  }

  // ==================================================================
  // TVT — session lifecycle + roster aggregates. Expectation.status is
  // already the effective value (corrections write back to the roster
  // row); unique-person metrics use DISTINCT employeeId so multi-session
  // days never double-count.
  // ==================================================================
  async tvt(actor: ActorContext, companyId: string, filter: DashboardFilter) {
    const ctx = await this.context(actor, companyId, filter);
    if (!ctx.isOwner && !ctx.ops.has(OP_TVT_SESSION_VIEW)) {
      return { ...this.meta(ctx, filter), ...restricted('TVT_SESSION_VIEW_REQUIRED') };
    }
    const sites = await this.coveredSites(ctx);
    const dateMap = siteBusinessDates(ctx.now, sites, filter.businessDate);
    const dates = new Set(dateMap.values());

    const sessionWhere: Prisma.SafetyTvtSessionWhereInput = {
      companyId,
      ...(ctx.coverage.allSites ? {} : { siteId: { in: [...ctx.coverage.siteIds] } }),
      ...(filter.siteId !== undefined ? { siteId: filter.siteId } : {}),
      ...(filter.from !== undefined && filter.to !== undefined
        ? { createdAt: { gte: filter.from, lt: filter.to } }
        : { businessDate: { in: [...dates] } }),
    };
    // Without an explicit period, match each session to ITS OWN site's
    // local date — not just "any covered date".
    const sessionRows = await this.prisma.safetyTvtSession.findMany({
      where: sessionWhere,
      select: {
        id: true,
        siteId: true,
        status: true,
        businessDate: true,
        scheduledStartAt: true,
        scheduledEndAt: true,
        expectedCount: true,
      },
    });
    const sessions =
      filter.from !== undefined && filter.to !== undefined
        ? sessionRows
        : sessionRows.filter((s) => dateMap.get(s.siteId) === s.businessDate);
    const sessionIds = sessions.map((s) => s.id);

    const byStatus: Record<string, number> = {};
    for (const s of sessions) byStatus[s.status] = (byStatus[s.status] ?? 0) + 1;
    const nextSession = sessions
      .filter(
        (s): s is typeof s & { scheduledStartAt: Date } =>
          s.status === 'SCHEDULED' && s.scheduledStartAt !== null && s.scheduledStartAt > ctx.now,
      )
      .sort((a, b) => a.scheduledStartAt.getTime() - b.scheduledStartAt.getTime())[0];

    const roster = await (sessionIds.length === 0
      ? Promise.resolve(
          [] as { status: string; expected: boolean; employeeId: string; sessionId: string }[],
        )
      : this.prisma.safetyTvtExpectation.findMany({
          where: { companyId, sessionId: { in: sessionIds } },
          select: { status: true, expected: true, employeeId: true, sessionId: true },
        }));

    const rosterByStatus: Record<string, number> = {};
    const uniqueExpected = new Set<string>();
    const uniquePresent = new Set<string>();
    const uniqueWalkIns = new Set<string>();
    for (const r of roster) {
      rosterByStatus[r.status] = (rosterByStatus[r.status] ?? 0) + 1;
      if (r.expected) uniqueExpected.add(r.employeeId);
      else uniqueWalkIns.add(r.employeeId);
      if (r.status === 'PRESENT') uniquePresent.add(r.employeeId);
    }
    // Walk-ins never enter the expected denominator.
    const closedSessionIds = new Set(
      sessions.filter((s) => s.status === 'CLOSED').map((s) => s.id),
    );
    const closedRoster = roster.filter((r) => closedSessionIds.has(r.sessionId) && r.expected);
    const closedExpected = closedRoster.length;
    const closedPresent = closedRoster.filter((r) => r.status === 'PRESENT').length;

    const reminders = await (sessionIds.length === 0
      ? Promise.resolve([] as { status: string }[])
      : this.prisma.safetyTvtReminderDispatch.findMany({
          where: { companyId, sessionId: { in: sessionIds } },
          select: { status: true },
        }));
    const reminderByStatus: Record<string, number> = {};
    for (const r of reminders) reminderByStatus[r.status] = (reminderByStatus[r.status] ?? 0) + 1;

    return {
      ...this.meta(ctx, filter, filter.businessDate),
      available: true,
      sessions: {
        total: sessions.length,
        byStatus,
        next: nextSession
          ? {
              id: nextSession.id,
              siteId: nextSession.siteId,
              scheduledStartAt: nextSession.scheduledStartAt.toISOString(),
              scheduledEndAt: nextSession.scheduledEndAt?.toISOString() ?? null,
              expectedCount: nextSession.expectedCount,
            }
          : null,
      },
      roster: {
        byStatus: rosterByStatus,
        expectedRows: roster.filter((r) => r.expected).length,
        walkIns: roster.filter((r) => !r.expected).length,
        uniqueExpectedPersons: uniqueExpected.size,
        uniquePresentPersons: uniquePresent.size,
        uniqueWalkInPersons: uniqueWalkIns.size,
      },
      attendanceRate:
        closedExpected === 0
          ? null
          : {
              value: Math.round((closedPresent / closedExpected) * 1000) / 1000,
              numerator: 'PRESENT roster rows (expected=true) on CLOSED sessions',
              denominator: 'expected roster rows on CLOSED sessions',
              note: 'PENDING rows finalize ABSENT on close; walk-ins are excluded from the denominator',
            },
      reminderDispatches: reminderByStatus,
      notes: [
        'TVT presence is not employee clock-in and not payroll attendance.',
        'Multiple sessions on one day do not double-count unique-person metrics (DISTINCT employeeId).',
        'Session status reflects current corrections (corrections write back to the roster row).',
      ],
    };
  }

  /** Small count used by the overview card. */
  private async tvtTodayCounts(
    ctx: DashboardContext,
    sites: SiteRow[],
    dateMap: Map<string, string>,
  ) {
    if (sites.length === 0 || (!ctx.isOwner && !ctx.ops.has(OP_TVT_SESSION_VIEW))) {
      return { available: false, reason: 'TVT_SESSION_VIEW_REQUIRED', sessions: 0 };
    }
    const dates = [...new Set(dateMap.values())];
    const rows = await this.prisma.safetyTvtSession.findMany({
      where: {
        companyId: ctx.companyId,
        siteId: { in: sites.map((s) => s.id) },
        businessDate: { in: dates },
      },
      select: { id: true, siteId: true, businessDate: true, status: true },
    });
    const today = rows.filter((s) => dateMap.get(s.siteId) === s.businessDate);
    const sessionIds = today.map((s) => s.id);
    const roster =
      sessionIds.length === 0
        ? []
        : await this.prisma.safetyTvtExpectation.groupBy({
            by: ['status'],
            where: { companyId: ctx.companyId, sessionId: { in: sessionIds }, expected: true },
            _count: { _all: true },
          });
    return {
      available: true,
      sessions: today.length,
      open: today.filter((s) => s.status === 'OPEN').length,
      expected: roster.reduce((a, g) => a + g._count._all, 0),
      present: roster.find((g) => g.status === 'PRESENT')?._count._all ?? 0,
    };
  }

  // ==================================================================
  // HAZARDS + CAPA + INCIDENTS — hazard aggregates always carry the
  // audience clause; restricted hazards never leak through counts.
  // ==================================================================
  async hazards(actor: ActorContext, companyId: string, filter: DashboardFilter) {
    const ctx = await this.context(actor, companyId, filter);
    const sites = await this.coveredSites(ctx);
    const dateMap = siteBusinessDates(ctx.now, sites, filter.businessDate);
    if (this.noCoverage(ctx)) {
      return { ...this.meta(ctx, filter), available: true, hazards: { total: 0, byStatus: {} } };
    }

    const scope: Prisma.SafetyHazardWhereInput[] = [];
    if (!ctx.coverage.allSites) {
      scope.push({
        OR: [
          { siteId: { in: [...ctx.coverage.siteIds] } },
          { projectId: { in: [...ctx.coverage.projectIds] } },
        ],
      });
    }
    if (filter.siteId !== undefined) scope.push({ siteId: filter.siteId });
    if (filter.projectId !== undefined) scope.push({ projectId: filter.projectId });
    const hazardWhere: Prisma.SafetyHazardWhereInput = {
      companyId,
      AND: [...scope, hazardAudienceWhere(ctx)],
      ...(filter.severity !== undefined ? { severity: filter.severity as never } : {}),
      ...(filter.status !== undefined ? { status: filter.status as never } : {}),
      ...(filter.employeeId !== undefined ? { assignedToEmployeeId: filter.employeeId } : {}),
      ...(filter.assignedToMe === true && ctx.employeeId !== null
        ? { assignedToEmployeeId: ctx.employeeId }
        : {}),
    };
    const period =
      filter.from !== undefined && filter.to !== undefined
        ? { gte: filter.from, lt: filter.to }
        : null;

    const distinctDates = [...new Set(dateMap.values())];
    const capaWhere = this.capaWhere(ctx, filter);

    const [
      total,
      byStatus,
      bySeverity,
      createdInPeriod,
      closedInPeriod,
      reopenedInPeriod,
      unaccepted,
      unassigned,
      assignedToMe,
      resolutionSubmitted,
      returned,
      closureTurnaround,
      capaByStatus,
      capaOverdue,
      capaEscalated,
      capaAssignedToMe,
      incidentsByStatus,
      incidentsInPeriod,
    ] = await Promise.all([
      this.prisma.safetyHazard.count({ where: hazardWhere }),
      this.prisma.safetyHazard.groupBy({
        by: ['status'],
        where: hazardWhere,
        _count: { _all: true },
      }),
      this.prisma.safetyHazard.groupBy({
        by: ['severity'],
        where: { ...hazardWhere, status: { in: [...OPEN_HAZARD_STATUSES] } },
        _count: { _all: true },
      }),
      period === null
        ? Promise.resolve(null)
        : this.prisma.safetyHazard.count({ where: { ...hazardWhere, createdAt: period } }),
      period === null
        ? Promise.resolve(null)
        : this.prisma.safetyHazard.count({ where: { ...hazardWhere, closedAt: period } }),
      period === null
        ? Promise.resolve(null)
        : this.prisma.safetyHazardEvent.count({
            where: { companyId, type: 'REOPENED', createdAt: period, hazard: hazardWhere },
          }),
      this.prisma.safetyHazard.count({
        where: { ...hazardWhere, status: { in: ['OPEN', 'UNDER_REVIEW'] } },
      }),
      this.prisma.safetyHazard.count({
        where: {
          ...hazardWhere,
          status: { in: [...OPEN_HAZARD_STATUSES] },
          assignedToEmployeeId: null,
        },
      }),
      ctx.employeeId === null
        ? Promise.resolve(0)
        : this.prisma.safetyHazard.count({
            where: {
              ...hazardWhere,
              assignedToEmployeeId: ctx.employeeId,
              status: { in: [...OPEN_HAZARD_STATUSES] },
            },
          }),
      this.prisma.safetyHazard.count({
        where: { ...hazardWhere, status: 'RESOLUTION_SUBMITTED' },
      }),
      this.prisma.safetyHazard.count({ where: { ...hazardWhere, status: 'RETURNED' } }),
      this.closureTurnaroundHours(ctx, hazardWhere, filter),
      // ---- CAPA ----
      capaWhere === null
        ? Promise.resolve([])
        : this.prisma.safetyCorrectiveAction.groupBy({
            by: ['status'],
            where: capaWhere,
            _count: { _all: true },
          }),
      this.capaOverdueCount(ctx, sites, dateMap),
      capaWhere === null
        ? Promise.resolve(0)
        : this.prisma.safetyCorrectiveAction.count({
            where: { ...capaWhere, status: 'ESCALATED' },
          }),
      ctx.employeeId === null || capaWhere === null
        ? Promise.resolve(0)
        : this.prisma.safetyCorrectiveAction.count({
            where: {
              ...capaWhere,
              assignedToEmployeeId: ctx.employeeId,
              status: { in: [...OPEN_CAPA_STATUSES] },
            },
          }),
      // ---- Incidents ----
      this.incidentReadable(ctx)
        ? this.prisma.safetyIncident.groupBy({
            by: ['status'],
            where: this.entityScopeWhere(ctx, filter) as Prisma.SafetyIncidentWhereInput,
            _count: { _all: true },
          })
        : Promise.resolve([]),
      this.incidentReadable(ctx) && period !== null
        ? this.prisma.safetyIncident.count({
            where: {
              ...(this.entityScopeWhere(ctx, filter) as Prisma.SafetyIncidentWhereInput),
              createdAt: period,
            },
          })
        : Promise.resolve(null),
    ]);

    const incidentAvailable = this.incidentReadable(ctx);
    const capaAvailable = capaWhere !== null;

    return {
      ...this.meta(ctx, filter, filter.businessDate),
      available: true,
      hazards: {
        total,
        byStatus: Object.fromEntries(byStatus.map((g) => [g.status, g._count._all])),
        openBySeverity: Object.fromEntries(bySeverity.map((g) => [g.severity, g._count._all])),
        createdInPeriod,
        closedInPeriod,
        reopenedInPeriod,
        unaccepted,
        unassigned,
        assignedToMe,
        resolutionSubmittedAwaitingVerification: resolutionSubmitted,
        returnedForCorrection: returned,
        assignedToMyDepartment: {
          supported: false,
          reason: 'hazards carry no department-assignment field — assignment is per-employee only',
        },
        overdue: {
          supported: false,
          reason:
            'hazards have no due-date field — overdue is defined on corrective actions instead',
        },
        closureTurnaroundHours: closureTurnaround,
        lifecycleNote:
          'OPEN/UNDER_REVIEW/MITIGATED are legacy lifecycle states; ACCEPTED/IN_PROGRESS/RESOLUTION_SUBMITTED/RETURNED are the newer claim flow. Mapped open set = every status except CLOSED and MITIGATED.',
      },
      correctiveActions: capaAvailable
        ? {
            available: true,
            byStatus: Object.fromEntries(
              (capaByStatus as { status: string; _count: { _all: number } }[]).map((g) => [
                g.status,
                g._count._all,
              ]),
            ),
            overdue: capaOverdue,
            escalated: capaEscalated,
            assignedToMe: capaAssignedToMe,
            overdueNote:
              'overdue = open status AND dueDate before the site-local business date (per-site dates)',
          }
        : restricted('CAPA_OPS_REQUIRED: no corrective-action operation is effective'),
      incidents: incidentAvailable
        ? {
            available: true,
            byStatus: Object.fromEntries(
              (incidentsByStatus as { status: string; _count: { _all: number } }[]).map((g) => [
                g.status,
                g._count._all,
              ]),
            ),
            reportedInPeriod: incidentsInPeriod,
            note: 'incident frequency rates are not computed — no reliable exposure-hour denominator exists',
          }
        : restricted('INCIDENT_OPS_REQUIRED: no incident operation is effective'),
      distinctDates,
    };
  }

  private incidentReadable(ctx: DashboardContext): boolean {
    return ctx.isOwner || this.hasAnyOp(ctx, INCIDENT_READ_OPS);
  }

  private capaReadable(ctx: DashboardContext): boolean {
    return ctx.isOwner || this.hasAnyOp(ctx, CAPA_READ_OPS);
  }

  private capaWhere(ctx: DashboardContext, filter: DashboardFilter) {
    if (!this.capaReadable(ctx) || this.noCoverage(ctx)) return null;
    const w: Prisma.SafetyCorrectiveActionWhereInput = {
      companyId: ctx.companyId,
      ...(ctx.coverage.allSites
        ? {}
        : {
            OR: [
              { siteId: { in: [...ctx.coverage.siteIds] } },
              { projectId: { in: [...ctx.coverage.projectIds] } },
            ],
          }),
      ...(filter.siteId !== undefined ? { siteId: filter.siteId } : {}),
      ...(filter.projectId !== undefined ? { projectId: filter.projectId } : {}),
      ...(filter.severity !== undefined ? { priority: filter.severity as never } : {}),
      ...(filter.status !== undefined ? { status: filter.status as never } : {}),
      ...(filter.employeeId !== undefined ? { assignedToEmployeeId: filter.employeeId } : {}),
      ...(filter.assignedToMe === true && ctx.employeeId !== null
        ? { assignedToEmployeeId: ctx.employeeId }
        : {}),
    };
    return w;
  }

  private entityScopeWhere(ctx: DashboardContext, filter: DashboardFilter) {
    return {
      companyId: ctx.companyId,
      ...(ctx.coverage.allSites
        ? {}
        : {
            OR: [
              { siteId: { in: [...ctx.coverage.siteIds] } },
              { projectId: { in: [...ctx.coverage.projectIds] } },
            ],
          }),
      ...(filter.siteId !== undefined ? { siteId: filter.siteId } : {}),
      ...(filter.projectId !== undefined ? { projectId: filter.projectId } : {}),
      ...(filter.status !== undefined ? { status: filter.status } : {}),
    };
  }

  /** Mean hours from report to close for hazards closed inside the period —
   *  null without a period or with zero closures (never an invented figure). */
  private async closureTurnaroundHours(
    ctx: DashboardContext,
    hazardWhere: Prisma.SafetyHazardWhereInput,
    filter: DashboardFilter,
  ) {
    if (filter.from === undefined || filter.to === undefined) return null;
    const rows = await this.prisma.safetyHazard.findMany({
      where: { ...hazardWhere, closedAt: { gte: filter.from, lt: filter.to } },
      select: { createdAt: true, closedAt: true },
    });
    if (rows.length === 0) return null;
    const total = rows.reduce(
      (a, r) => a + ((r.closedAt?.getTime() ?? 0) - r.createdAt.getTime()) / 3_600_000,
      0,
    );
    return {
      meanHours: Math.round((total / rows.length) * 10) / 10,
      closures: rows.length,
      basis: 'mean(closedAt - createdAt) over hazards closed in the period',
    };
  }

  /** CAPA overdue = open status AND dueDate before the site-local date.
   *  Counted per-site so multi-site scopes respect each site's local day. */
  private async capaOverdueCount(
    ctx: DashboardContext,
    sites: SiteRow[],
    dateMap: Map<string, string>,
  ) {
    if (!this.capaReadable(ctx) || sites.length === 0) {
      return { available: false, reason: 'CAPA_OPS_REQUIRED', count: 0 };
    }
    const rows = await this.prisma.safetyCorrectiveAction.findMany({
      where: {
        companyId: ctx.companyId,
        status: { in: [...OPEN_CAPA_STATUSES] },
        dueDate: { not: null },
        siteId: { in: sites.map((s) => s.id) },
      },
      select: { siteId: true, dueDate: true },
    });
    const overdue = rows.filter(
      (r) => r.dueDate !== null && r.dueDate < (dateMap.get(r.siteId) ?? ''),
    ).length;
    return { available: true, count: overdue };
  }

  // ==================================================================
  // RECORDS — daily safety records. Expected obligations come only from
  // SafetyRecordRequirement windows (an ACTIVE type alone never implies
  // a daily record); missing is derived, never "no row exists".
  // ==================================================================
  async records(actor: ActorContext, companyId: string, filter: DashboardFilter) {
    const ctx = await this.context(actor, companyId, filter);
    const sites = await this.coveredSites(ctx);
    const dateMap = siteBusinessDates(ctx.now, sites, filter.businessDate);
    const recordPrivileged = ctx.isLeadership || this.hasAnyOp(ctx, RECORD_PRIVILEGED_OPS);
    const audience = recordAudienceWhere(ctx, recordPrivileged);

    const scopeSites =
      filter.siteId !== undefined ? sites.filter((s) => s.id === filter.siteId) : sites;
    const dates = new Set(dateMap.values());

    const recordWhere: Prisma.SafetyRecordWhereInput = {
      companyId,
      siteId: { in: scopeSites.map((s) => s.id) },
      ...audience,
    };
    // Records matching each row's own site-local date.
    const records = await this.prisma.safetyRecord.findMany({
      where: {
        ...recordWhere,
        workDate: {
          in: [...dates].map((d) => new Date(d + 'T00:00:00.000Z')),
        },
      },
      select: {
        id: true,
        siteId: true,
        recordTypeId: true,
        status: true,
        workDate: true,
        submittedAt: true,
        acceptedAt: true,
        actionAssigneeEmployeeId: true,
      },
    });
    const toDateStr = (d: Date) => d.toISOString().slice(0, 10);
    const todayRecords = records.filter((r) => dateMap.get(r.siteId) === toDateStr(r.workDate));

    const byStatus: Record<string, number> = {};
    for (const r of todayRecords) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;

    // Expected obligations: requirement windows covering the site's OWN
    // local businessDate — verified per window in memory after the fetch.
    const windows =
      scopeSites.length === 0
        ? []
        : await this.prisma.safetyRecordRequirement.findMany({
            where: {
              companyId,
              siteId: { in: scopeSites.map((s) => s.id) },
              OR: [...dates].flatMap((d) => {
                const day = new Date(d + 'T00:00:00.000Z');
                return [
                  {
                    effectiveFrom: { lte: day },
                    AND: [{ OR: [{ effectiveTo: null }, { effectiveTo: { gte: day } }] }],
                  },
                ];
              }),
            },
            select: { siteId: true, recordTypeId: true, effectiveFrom: true, effectiveTo: true },
          });
    const expected = windows.filter((w) => {
      const siteDate = dateMap.get(w.siteId);
      if (siteDate === undefined) return false;
      const day = new Date(siteDate + 'T00:00:00.000Z');
      return w.effectiveFrom <= day && (w.effectiveTo === null || w.effectiveTo >= day);
    });
    const expectedKeys = new Set(expected.map((e) => `${e.siteId}:${e.recordTypeId}`));
    const coveredKeys = new Set(
      todayRecords.filter((r) => r.status !== 'DRAFT').map((r) => `${r.siteId}:${r.recordTypeId}`),
    );
    const missingKeys = new Set([...expectedKeys].filter((k) => !coveredKeys.has(k)));

    const pendingMyAction =
      ctx.employeeId === null
        ? 0
        : todayRecords.filter(
            (r) => r.actionAssigneeEmployeeId === ctx.employeeId && r.status !== 'ACCEPTED',
          ).length;

    const submittedInPeriod =
      filter.from !== undefined && filter.to !== undefined
        ? await this.prisma.safetyRecord.count({
            where: {
              ...recordWhere,
              submittedAt: { gte: filter.from, lt: filter.to },
            },
          })
        : null;

    return {
      ...this.meta(ctx, filter, filter.businessDate),
      available: true,
      privilegedReader: ctx.isOwner || recordPrivileged,
      dateBasis: 'site-local businessDate (workDate); per-site matching',
      businessDates: Object.fromEntries(dateMap),
      expected: {
        configured: expectedKeys.size > 0,
        obligations: expectedKeys.size,
        note: 'obligations derive ONLY from SafetyRecordRequirement windows covering the businessDate — an ACTIVE type alone never implies a daily record',
      },
      records: {
        total: todayRecords.length,
        byStatus,
        missing: missingKeys.size,
        submittedInPeriod,
      },
      pendingReview: (byStatus.SUBMITTED ?? 0) + (byStatus.UNDER_REVIEW ?? 0),
      accepted: byStatus.ACCEPTED ?? 0,
      returned: byStatus.RETURNED ?? 0,
      pendingMyAction,
      notes: [
        'DRAFT records never satisfy an expected obligation.',
        'Obsolete submission revisions are never counted as separate reports — counts key on the record row.',
      ],
    };
  }

  /** Overview helper: records in SUBMITTED/UNDER_REVIEW (audience-filtered). */
  private async recordsPendingCount(ctx: DashboardContext) {
    if (this.noCoverage(ctx)) {
      return { available: false, reason: 'NO_COVERAGE', count: 0 };
    }
    const recordPrivileged = ctx.isLeadership || this.hasAnyOp(ctx, RECORD_PRIVILEGED_OPS);
    const count = await this.prisma.safetyRecord.count({
      where: {
        companyId: ctx.companyId,
        status: { in: ['SUBMITTED', 'UNDER_REVIEW'] },
        ...(ctx.coverage.allSites ? {} : { siteId: { in: [...ctx.coverage.siteIds] } }),
        ...recordAudienceWhere(ctx, recordPrivileged),
      },
    });
    return { available: true, count };
  }

  // ==================================================================
  // DOCUMENTS — verification + expiry over labour-scope employee docs and
  // contractor docs. Ids and statuses only — never storage keys or URLs.
  // ==================================================================
  async documents(actor: ActorContext, companyId: string, filter: DashboardFilter) {
    const ctx = await this.context(actor, companyId, filter);
    if (!ctx.isOwner && !this.hasAnyOp(ctx, LABOUR_DIRECTORY_OPS)) {
      return { ...this.meta(ctx, filter), ...restricted('LABOUR_DIRECTORY_OPS_REQUIRED') };
    }
    const sites = await this.coveredSites(ctx);
    const dateMap = siteBusinessDates(ctx.now, sites, filter.businessDate);
    if (sites.length === 0) {
      return {
        ...this.meta(ctx, filter),
        available: true,
        employeeDocuments: {},
        contractorDocuments: {},
      };
    }

    // Labour identities in scope → their employee documents.
    const engagementWhere: Prisma.LabourEngagementWhereInput = {
      companyId,
      status: 'ACTIVE',
      startedAt: { lte: ctx.now },
      siteId: { in: sites.map((s) => s.id) },
      ...(filter.siteId !== undefined ? { siteId: filter.siteId } : {}),
      ...(filter.employeeId !== undefined ? { employeeId: filter.employeeId } : {}),
      ...(filter.contractorId !== undefined ? { contractorId: filter.contractorId } : {}),
      ...(filter.skillCategory !== undefined
        ? { skillCategory: filter.skillCategory as never }
        : {}),
    };
    const labourRows = await this.prisma.labourEngagement.findMany({
      where: engagementWhere,
      select: { employeeId: true, contractorId: true, siteId: true },
    });
    const employeeIds = [...new Set(labourRows.map((r) => r.employeeId))];
    const contractorIds = [
      ...new Set(labourRows.map((r) => r.contractorId).filter((c): c is string => c !== null)),
    ];

    const [empDocs, contractorDocs] = await Promise.all([
      employeeIds.length === 0
        ? Promise.resolve([])
        : this.prisma.employeeDocument.findMany({
            where: { companyId, employeeId: { in: employeeIds } },
            select: {
              id: true,
              employeeId: true,
              documentType: true,
              verificationStatus: true,
              expiryDate: true,
            },
          }),
      contractorIds.length === 0
        ? Promise.resolve([])
        : this.prisma.contractorDocument.findMany({
            where: { companyId, contractorId: { in: contractorIds } },
            select: { id: true, contractorId: true, documentType: true, expiryDate: true },
          }),
    ]);

    // Expiry uses the site's local date where the worker is engaged; when an
    // employee is engaged at multiple sites the EARLIEST local date decides
    // (conservative — a doc expiring at any site counts once).
    const siteDate = new Map<string, string | undefined>(
      sites.map((s) => [s.id, dateMap.get(s.id)]),
    );
    const empSiteDate = new Map<string, string>();
    for (const r of labourRows) {
      const d = siteDate.get(r.siteId);
      if (d === undefined) continue;
      const cur = empSiteDate.get(r.employeeId);
      if (cur === undefined || d < cur) empSiteDate.set(r.employeeId, d);
    }
    const cSiteDate = new Map<string, string>();
    for (const r of labourRows) {
      if (r.contractorId === null) continue;
      const d = siteDate.get(r.siteId);
      if (d === undefined) continue;
      const cur = cSiteDate.get(r.contractorId);
      if (cur === undefined || d < cur) cSiteDate.set(r.contractorId, d);
    }
    const expiringHorizon = (d: string) => {
      const t = new Date(d + 'T00:00:00.000Z');
      t.setUTCDate(t.getUTCDate() + ctx.dueWithinDays);
      return t.toISOString().slice(0, 10);
    };
    const dateStr = (d: Date) => d.toISOString().slice(0, 10);

    const empStatus: Record<string, number> = {};
    let empExpired = 0;
    let empExpiring = 0;
    const expiringByType: Record<string, number> = {};
    for (const d of empDocs) {
      empStatus[d.verificationStatus] = (empStatus[d.verificationStatus] ?? 0) + 1;
      if (d.expiryDate === null) continue;
      const local = empSiteDate.get(d.employeeId);
      if (local === undefined) continue;
      const exp = dateStr(d.expiryDate);
      if (exp < local) empExpired += 1;
      else if (exp <= expiringHorizon(local)) {
        empExpiring += 1;
        expiringByType[d.documentType] = (expiringByType[d.documentType] ?? 0) + 1;
      }
    }

    let cExpired = 0;
    let cExpiring = 0;
    for (const d of contractorDocs) {
      if (d.expiryDate === null) continue;
      const local = cSiteDate.get(d.contractorId);
      if (local === undefined) continue;
      const exp = dateStr(d.expiryDate);
      if (exp < local) cExpired += 1;
      else if (exp <= expiringHorizon(local)) cExpiring += 1;
    }

    return {
      ...this.meta(ctx, filter, filter.businessDate),
      available: true,
      expiryBasis: `expiryDate (@db.Date) vs site-local businessDate; expiring = within ${ctx.dueWithinDays} days`,
      employeeDocuments: {
        total: empDocs.length,
        byVerificationStatus: empStatus,
        expired: empExpired,
        expiring: empExpiring,
        expiringByType,
      },
      contractorDocuments: {
        total: contractorDocs.length,
        expired: cExpired,
        expiring: cExpiring,
        note: 'ContractorDocument carries no verification-status field — expiry only',
      },
      notes: [
        'Counts are logical documents (rows), not uploaded versions.',
        'No storage keys, URLs, document images, or medical document contents are returned.',
        'Missing-mandatory derivation lives in the labour section via the onboarding checklist (the authoritative applicability rule).',
      ],
    };
  }

  /** Overview helper: employee docs PENDING among covered-site labour. */
  private async docsPendingCount(ctx: DashboardContext) {
    if (this.noCoverage(ctx)) {
      return { available: false, reason: 'NO_COVERAGE', count: 0 };
    }
    const count = await this.prisma.employeeDocument.count({
      where: {
        companyId: ctx.companyId,
        verificationStatus: 'PENDING',
        employee: {
          labourEngagements: {
            some: {
              status: 'ACTIVE',
              startedAt: { lte: ctx.now },
              ...(ctx.coverage.allSites ? {} : { siteId: { in: [...ctx.coverage.siteIds] } }),
            },
          },
        },
      },
    });
    return { available: true, count };
  }

  // ==================================================================
  // INSPECTIONS — Safety's own inspection registers + machinery tasks
  // pooled/assigned to the caller's eligible SAFETY departments.
  // Eligibility mirrors the operational task inbox: active membership in
  // the performing SAFETY dept + effective MACHINERY_INSPECTION_* op there.
  // ==================================================================
  async inspections(actor: ActorContext, companyId: string, filter: DashboardFilter) {
    const ctx = await this.context(actor, companyId, filter);
    const sites = await this.coveredSites(ctx);
    const dateMap = siteBusinessDates(ctx.now, sites, filter.businessDate);

    // ---- machinery inspection eligibility (same rule as the task inbox) --
    const machineEligible = await this.machineTaskEligibility(ctx);
    const allTasks =
      machineEligible.departmentIds.size === 0 && ctx.employeeId === null
        ? []
        : await this.machineTasks(ctx, machineEligible, filter);
    const myTasks = allTasks.filter((t) => t.kind === 'MINE');

    const taskByStatus: Record<string, number> = {};
    let dueToday = 0;
    let upcoming = 0;
    let overdue = 0;
    for (const t of myTasks) {
      taskByStatus[t.status] = (taskByStatus[t.status] ?? 0) + 1;
      const local = dateMap.get(t.siteId);
      if (t.dueAt !== null && local !== undefined) {
        const dueDate = localDateFor(
          t.dueAt,
          sites.find((s) => s.id === t.siteId)?.timezone ?? 'Asia/Kolkata',
        );
        if (dueDate === local) dueToday += 1;
        else if (dueDate > local) upcoming += 1;
      }
      if (
        t.deadlineAt !== null &&
        t.deadlineAt < ctx.now &&
        (OPEN_TASK_STATUSES as readonly string[]).includes(t.status)
      ) {
        overdue += 1;
      }
    }

    // ---- safety inspections (own register, scoped to requesting user) ----
    const safetyInspectionReadable = ctx.isOwner || this.hasAnyOp(ctx, SAFETY_INSPECTION_READ_OPS);
    const siWhere: Prisma.SafetyInspectionWhereInput | null = safetyInspectionReadable
      ? {
          ...(this.entityScopeWhere(ctx, filter) as Prisma.SafetyInspectionWhereInput),
          AND: [
            {
              OR: [
                { conductedByPrincipalId: actor.actorId },
                { createdByPrincipalId: actor.actorId },
              ],
            },
          ],
        }
      : null;
    const [siByStatus, siToday, siOverdue, failedItems] = await Promise.all([
      siWhere === null
        ? Promise.resolve([])
        : this.prisma.safetyInspection.groupBy({
            by: ['status'],
            where: siWhere,
            _count: { _all: true },
          }),
      siWhere === null
        ? Promise.resolve(0)
        : this.prisma.safetyInspection.count({
            where: { ...siWhere, scheduledDate: { in: [...new Set(dateMap.values())] } },
          }),
      siWhere === null
        ? Promise.resolve(0)
        : this.safetyInspectionOverdue(ctx, siWhere, sites, dateMap),
      siWhere === null
        ? Promise.resolve(0)
        : this.prisma.safetyInspectionItem.count({
            where: {
              companyId,
              result: 'FAIL',
              inspection: { ...siWhere, status: { in: ['DRAFT', 'IN_PROGRESS', 'SUBMITTED'] } },
            },
          }),
    ]);

    // ---- active machine safety holds at covered sites (machine-read gated)
    const machineScopes = await this.deps.resolveReadableScopes(
      actor.actorId,
      PERM_MACHINE_READ,
      companyId,
    );
    let holds: { available: boolean; count?: number; reason?: string };
    if (machineScopes === null) {
      holds = restricted('MACHINERY_MACHINE_READ_REQUIRED');
    } else {
      const siteProject = new Map(sites.map((s) => [s.id, s.projectId]));
      const holdSites = machineScopes.companyWide
        ? sites.map((s) => s.id)
        : sites
            .map((s) => s.id)
            .filter(
              (id) =>
                machineScopes.siteIds.includes(id) ||
                machineScopes.projectIds.includes(siteProject.get(id) ?? ''),
            );
      holds = {
        available: true,
        count:
          holdSites.length === 0
            ? 0
            : await this.prisma.machineSafetyHold.count({
                where: { companyId, status: 'ACTIVE', siteId: { in: holdSites } },
              }),
      };
    }

    return {
      ...this.meta(ctx, filter, filter.businessDate),
      machineryTasks: machineEligible.available
        ? {
            available: true,
            eligibleDepartments: machineEligible.departmentIds.size,
            poolOpen: 0,
            poolEscalated: 0,
            assignedToMe: myTasks.length,
            inProgress: myTasks.filter((t) => t.status === 'IN_PROGRESS').length,
            awaitingReview: myTasks.filter((t) => t.status === 'AWAITING_REVIEW').length,
            returned: myTasks.filter((t) => t.status === 'RETURNED').length,
            dueToday,
            upcoming,
            overdue,
            byStatus: taskByStatus,
            note: 'task assignment, report acceptance, defect repair, hold release and return-to-service are separate authorities — a passed inspection never implies hold release',
          }
        : restricted(machineEligible.reason ?? 'NO_ELIGIBLE_SAFETY_DEPARTMENT'),
      safetyInspections:
        siWhere === null
          ? restricted('SAFETY_INSPECTION_OPS_REQUIRED')
          : {
              available: true,
              byStatus: Object.fromEntries(
                (siByStatus as { status: string; _count: { _all: number } }[]).map((g) => [
                  g.status,
                  g._count._all,
                ]),
              ),
              scheduledToday: siToday,
              overdueScheduled: siOverdue,
              failedItemsOpen: failedItems,
            },
      machineSafetyHolds: holds,
    };
  }

  /** Overdue scheduled safety inspections per site-local date. */
  private async safetyInspectionOverdue(
    ctx: DashboardContext,
    siWhere: Prisma.SafetyInspectionWhereInput,
    sites: SiteRow[],
    dateMap: Map<string, string>,
  ): Promise<number> {
    const rows = await this.prisma.safetyInspection.findMany({
      where: {
        ...siWhere,
        scheduledDate: { not: null },
        status: { in: ['DRAFT', 'IN_PROGRESS', 'SUBMITTED'] },
      },
      select: { siteId: true, scheduledDate: true },
    });
    return rows.filter(
      (r) => r.scheduledDate !== null && r.scheduledDate < (dateMap.get(r.siteId) ?? ''),
    ).length;
  }

  /** The caller's SAFETY departments where MACHINERY_INSPECTION_VIEW is
   *  effective — the dept pool an inspector may claim from. Mirrors
   *  safetyDeptsWithConduct in the machinery inspection service. */
  private async machineTaskEligibility(ctx: DashboardContext): Promise<{
    available: boolean;
    departmentIds: Set<string>;
    conductDeptIds: Set<string>;
    reason?: string;
  }> {
    if (ctx.employeeId === null) {
      return ctx.isOwner
        ? { available: true, departmentIds: new Set(), conductDeptIds: new Set() }
        : {
            available: false,
            departmentIds: new Set(),
            conductDeptIds: new Set(),
            reason: 'NO_EMPLOYEE_RECORD',
          };
    }
    const memberDepts =
      ctx.audienceDeptIds.length === 0
        ? []
        : await this.prisma.department.findMany({
            where: {
              id: { in: ctx.audienceDeptIds },
              companyId: ctx.companyId,
              status: 'ACTIVE',
              category: 'SAFETY',
            },
            select: { id: true },
          });
    const memberDeptIds = memberDepts.map((d) => d.id);
    if (memberDeptIds.length === 0) {
      return {
        available: false,
        departmentIds: new Set(),
        conductDeptIds: new Set(),
        reason: 'NO_SAFETY_DEPARTMENT_MEMBERSHIP',
      };
    }
    const [viewDepts, conductDepts] = await Promise.all([
      this.deps.departmentsWhereOperationEffective(
        ctx.actor,
        ctx.companyId,
        OP_MACHINE_INSPECTION_VIEW,
        memberDeptIds,
      ),
      this.deps.departmentsWhereOperationEffective(
        ctx.actor,
        ctx.companyId,
        OP_MACHINE_INSPECTION_CONDUCT,
        memberDeptIds,
      ),
    ]);
    return {
      available: viewDepts.size > 0 || conductDepts.size > 0,
      departmentIds: viewDepts,
      conductDeptIds: conductDepts,
      ...(viewDepts.size === 0 && conductDepts.size === 0
        ? {
            reason:
              'MACHINERY_INSPECTION_VIEW/CONDUCT not effective on any member SAFETY department',
          }
        : {}),
    };
  }

  private async machineTasks(
    ctx: DashboardContext,
    eligible: { departmentIds: Set<string>; conductDeptIds: Set<string> },
    filter: DashboardFilter,
  ) {
    const or: Prisma.MachineInspectionTaskWhereInput[] = [];
    if (eligible.departmentIds.size > 0 || eligible.conductDeptIds.size > 0) {
      const pooled = new Set([...eligible.departmentIds, ...eligible.conductDeptIds]);
      or.push({
        assignmentMode: 'DEPARTMENT',
        assignedDepartmentId: { in: [...pooled] },
        members: { none: { active: true } },
      });
    }
    if (ctx.employeeId !== null) {
      or.push({ members: { some: { employeeId: ctx.employeeId, active: true } } });
    }
    if (or.length === 0) return [];
    const rows = await this.prisma.machineInspectionTask.findMany({
      where: {
        companyId: ctx.companyId,
        ...(ctx.coverage.allSites ? {} : { siteId: { in: [...ctx.coverage.siteIds] } }),
        ...(filter.siteId !== undefined ? { siteId: filter.siteId } : {}),
        status: { in: [...OPEN_TASK_STATUSES, 'AWAITING_REVIEW'] as never[] },
        AND: [{ OR: or }],
      },
      select: {
        id: true,
        status: true,
        siteId: true,
        projectId: true,
        machineId: true,
        purpose: true,
        dueAt: true,
        deadlineAt: true,
        assignmentMode: true,
        assignedDepartmentId: true,
        members: { where: { active: true }, select: { employeeId: true, role: true } },
        reportId: true,
      },
      take: 1000,
    });
    return rows.map((t) => ({
      ...t,
      kind:
        ctx.employeeId !== null && t.members.some((m) => m.employeeId === ctx.employeeId)
          ? ('MINE' as const)
          : ('POOL' as const),
    }));
  }

  /** Overview helper: claimable + personally-assigned task count. */
  private async machineTaskPoolCount(ctx: DashboardContext) {
    const eligible = await this.machineTaskEligibility(ctx);
    if (!eligible.available && ctx.employeeId === null) {
      return { available: false, reason: eligible.reason ?? 'NONE', count: 0 };
    }
    const tasks = await this.machineTasks(ctx, eligible, {});
    const open = tasks.filter(
      (t) =>
        t.kind === 'MINE' &&
        ['OPEN', 'ESCALATED_UNASSIGNED', 'ASSIGNED', 'IN_PROGRESS', 'RETURNED'].includes(t.status),
    ).length;
    return { available: eligible.available, count: open };
  }

  private async expandScopes(companyId: string, scopes: ReadableScopes): Promise<Set<string>> {
    if (scopes.companyWide) {
      const all = await this.prisma.site.findMany({ where: { companyId }, select: { id: true } });
      return new Set(all.map((s) => s.id));
    }
    const direct = new Set(scopes.siteIds);
    if (scopes.projectIds.length > 0 || scopes.headOfficeIds.length > 0) {
      const rows = await this.prisma.site.findMany({
        where: {
          companyId,
          OR: [
            { projectId: { in: scopes.projectIds } },
            { project: { headOfficeId: { in: scopes.headOfficeIds } } },
          ],
        },
        select: { id: true },
      });
      for (const s of rows) direct.add(s.id);
    }
    return direct;
  }

  // ==================================================================
  // MY ACTIONS — safe navigation queue. Items carry ids/status/due hints
  // only; every mutation revalidates authority live at use time.
  // ==================================================================
  async actions(actor: ActorContext, companyId: string, filter: DashboardFilter) {
    const ctx = await this.context(actor, companyId, filter);
    const sites = await this.coveredSites(ctx);
    const dateMap = siteBusinessDates(ctx.now, sites, filter.businessDate);

    interface ActionItem {
      type: string;
      id: string;
      title: string | null;
      siteId: string;
      status: string;
      priority: string | null;
      dueAt: string | null;
      overdue: boolean;
      path: string;
      hints: string[];
    }
    const items: ActionItem[] = [];

    if (ctx.employeeId !== null && !this.noCoverage(ctx)) {
      const eligible = await this.machineTaskEligibility(ctx);
      const tasks = await this.machineTasks(ctx, eligible, {});
      for (const t of tasks) {
        const overdueFlag = t.deadlineAt !== null && t.deadlineAt < ctx.now;
        if (t.kind === 'MINE') {
          items.push({
            type: 'MACHINE_INSPECTION_TASK',
            id: t.id,
            title: null,
            siteId: t.siteId,
            status: t.status,
            priority: null,
            dueAt: (t.dueAt ?? t.deadlineAt)?.toISOString() ?? null,
            overdue: overdueFlag,
            path: '/api/v1/machinery/inspection/tasks/' + t.id,
            hints: t.status === 'ASSIGNED' ? ['START'] : ['OPEN'],
          });
        } else if (
          ['OPEN', 'ESCALATED_UNASSIGNED'].includes(t.status) &&
          t.assignedDepartmentId !== null &&
          eligible.conductDeptIds.has(t.assignedDepartmentId)
        ) {
          items.push({
            type: 'MACHINE_INSPECTION_CLAIMABLE',
            id: t.id,
            title: null,
            siteId: t.siteId,
            status: t.status,
            priority: null,
            dueAt: (t.dueAt ?? t.deadlineAt)?.toISOString() ?? null,
            overdue: overdueFlag,
            path: '/api/v1/machinery/inspection/tasks/' + t.id,
            hints: ['CLAIM'],
          });
        }
      }

      const [myHazards, reviewHazards, myCapas, myRecords, returnedRecords] = await Promise.all([
        this.prisma.safetyHazard.findMany({
          where: {
            companyId,
            assignedToEmployeeId: ctx.employeeId,
            status: { in: ['ACCEPTED', 'IN_PROGRESS', 'RETURNED'] },
            ...(ctx.coverage.allSites ? {} : { siteId: { in: [...ctx.coverage.siteIds] } }),
            ...hazardAudienceWhere(ctx),
          },
          select: { id: true, title: true, siteId: true, status: true, severity: true },
          take: 200,
        }),
        ctx.isOwner ||
        ctx.isLeadership ||
        ctx.ops.has('SAFETY_HAZARD_REVIEW') ||
        ctx.ops.has('SAFETY_HAZARD_VIEW')
          ? this.prisma.safetyHazard.findMany({
              where: {
                companyId,
                status: 'RESOLUTION_SUBMITTED',
                ...(ctx.coverage.allSites ? {} : { siteId: { in: [...ctx.coverage.siteIds] } }),
                ...hazardAudienceWhere(ctx),
              },
              select: { id: true, title: true, siteId: true, status: true, severity: true },
              take: 200,
            })
          : Promise.resolve([]),
        this.capaReadable(ctx)
          ? this.prisma.safetyCorrectiveAction.findMany({
              where: {
                companyId,
                assignedToEmployeeId: ctx.employeeId,
                status: { in: [...OPEN_CAPA_STATUSES] },
                ...(ctx.coverage.allSites ? {} : { siteId: { in: [...ctx.coverage.siteIds] } }),
              },
              select: {
                id: true,
                title: true,
                siteId: true,
                status: true,
                priority: true,
                dueDate: true,
              },
              take: 200,
            })
          : Promise.resolve([]),
        this.prisma.safetyRecord.findMany({
          where: {
            companyId,
            actionAssigneeEmployeeId: ctx.employeeId,
            status: { notIn: ['ACCEPTED'] },
            ...(ctx.coverage.allSites ? {} : { siteId: { in: [...ctx.coverage.siteIds] } }),
          },
          select: { id: true, siteId: true, status: true, workDate: true },
          take: 200,
        }),
        this.prisma.safetyRecord.findMany({
          where: {
            companyId,
            submittedByEmployeeId: ctx.employeeId,
            status: 'RETURNED',
            ...(ctx.coverage.allSites ? {} : { siteId: { in: [...ctx.coverage.siteIds] } }),
          },
          select: { id: true, siteId: true, status: true, workDate: true },
          take: 200,
        }),
      ]);

      for (const h of myHazards) {
        items.push({
          type: 'HAZARD_ASSIGNED',
          id: h.id,
          title: h.title,
          siteId: h.siteId,
          status: h.status,
          priority: h.severity,
          dueAt: null,
          overdue: false,
          path: '/api/v1/safety/hazards/' + h.id,
          hints: h.status === 'RETURNED' ? ['RESUBMIT_RESOLUTION'] : ['PROGRESS', 'RESOLUTION'],
        });
      }
      for (const h of reviewHazards) {
        items.push({
          type: 'HAZARD_RESOLUTION_REVIEW',
          id: h.id,
          title: h.title,
          siteId: h.siteId,
          status: h.status,
          priority: h.severity,
          dueAt: null,
          overdue: false,
          path: '/api/v1/safety/hazards/' + h.id,
          hints:
            ctx.ops.has('SAFETY_HAZARD_REVIEW') || ctx.isOwner || ctx.isLeadership
              ? ['VERIFY', 'RETURN']
              : ['VIEW'],
        });
      }
      for (const c of myCapas) {
        const local = dateMap.get(c.siteId);
        const overdueFlag = c.dueDate !== null && local !== undefined && c.dueDate < local;
        items.push({
          type: 'CORRECTIVE_ACTION',
          id: c.id,
          title: c.title,
          siteId: c.siteId,
          status: c.status,
          priority: c.priority,
          dueAt: c.dueDate,
          overdue: overdueFlag,
          path: '/api/v1/safety/actions/' + c.id,
          hints: ['UPDATE', 'CLOSE'],
        });
      }
      for (const r of myRecords) {
        items.push({
          type: 'RECORD_ACTION',
          id: r.id,
          title: null,
          siteId: r.siteId,
          status: r.status,
          priority: null,
          dueAt: r.workDate.toISOString().slice(0, 10),
          overdue: false,
          path: '/api/v1/safety/records/' + r.id,
          hints: ['OPEN'],
        });
      }
      for (const r of returnedRecords) {
        items.push({
          type: 'RECORD_RESUBMIT',
          id: r.id,
          title: null,
          siteId: r.siteId,
          status: r.status,
          priority: null,
          dueAt: r.workDate.toISOString().slice(0, 10),
          overdue: false,
          path: '/api/v1/safety/records/' + r.id,
          hints: ['RESUBMIT'],
        });
      }

      if (ctx.ops.has(OP_TVT_SESSION_VIEW) || ctx.isOwner) {
        const mySessions = await this.prisma.safetyTvtSession.findMany({
          where: {
            companyId,
            assignedToEmployeeId: ctx.employeeId,
            status: { in: ['SCHEDULED', 'OPEN'] },
            ...(ctx.coverage.allSites ? {} : { siteId: { in: [...ctx.coverage.siteIds] } }),
          },
          select: { id: true, title: true, siteId: true, status: true, scheduledStartAt: true },
          take: 100,
        });
        for (const s of mySessions) {
          items.push({
            type: 'TVT_SESSION',
            id: s.id,
            title: s.title,
            siteId: s.siteId,
            status: s.status,
            priority: null,
            dueAt: s.scheduledStartAt?.toISOString() ?? null,
            overdue:
              s.scheduledStartAt !== null &&
              s.scheduledStartAt < ctx.now &&
              s.status === 'SCHEDULED',
            path: '/api/v1/tvt/sessions/' + s.id,
            hints: s.status === 'SCHEDULED' ? ['START'] : ['MARK_ATTENDANCE', 'CLOSE'],
          });
        }
      }
      // PI/PD oversight — sessions in scope still awaiting a responsible
      // Safety employee surface as assign-actions for session managers.
      if (ctx.ops.has('SAFETY_TVT_SESSION_MANAGE') || ctx.isOwner || ctx.isLeadership) {
        const unassigned = await this.prisma.safetyTvtSession.findMany({
          where: {
            companyId,
            assignedToEmployeeId: null,
            status: { in: ['SCHEDULED', 'OPEN'] },
            ...(ctx.coverage.allSites ? {} : { siteId: { in: [...ctx.coverage.siteIds] } }),
          },
          select: { id: true, title: true, siteId: true, status: true, scheduledStartAt: true },
          take: 100,
        });
        for (const s of unassigned) {
          items.push({
            type: 'TVT_NEEDS_ASSIGNMENT',
            id: s.id,
            title: s.title,
            siteId: s.siteId,
            status: s.status,
            priority: null,
            dueAt: s.scheduledStartAt?.toISOString() ?? null,
            overdue:
              s.scheduledStartAt !== null &&
              s.scheduledStartAt < ctx.now &&
              s.status === 'SCHEDULED',
            path: '/api/v1/tvt/sessions/' + s.id,
            hints: ['ASSIGN'],
          });
        }
      }
    }

    // Sort: overdue first, then dueAt asc, then id — stable merge.
    items.sort((a, b) => {
      if (a.overdue !== b.overdue) return a.overdue ? -1 : 1;
      if (a.dueAt !== b.dueAt) {
        if (a.dueAt === null) return 1;
        if (b.dueAt === null) return -1;
        return a.dueAt < b.dueAt ? -1 : 1;
      }
      return a.id < b.id ? -1 : 1;
    });

    const limit = Math.min(filter.limit ?? 50, 200);
    const offset = filter.cursor !== undefined ? Number(decodeIdCursor(filter.cursor)) : 0;
    const page = items.slice(0, MAX_ACTION_ITEMS).slice(offset, offset + limit);
    const nextOffset = offset + page.length;
    return {
      ...this.meta(ctx, filter),
      items: page,
      nextCursor:
        nextOffset < Math.min(items.length, MAX_ACTION_ITEMS)
          ? encodeIdCursor(String(nextOffset))
          : null,
      hints: 'action hints are guidance only — every mutation revalidates authority live',
    };
  }

  // ==================================================================
  // ACTIVITY — recent hazard/record domain events + milestone timestamps
  // from incidents/CAPA/inspections/TVT. Every row passes the SAME
  // visibility rule its source record enforces.
  // ==================================================================
  async activity(actor: ActorContext, companyId: string, filter: DashboardFilter) {
    const ctx = await this.context(actor, companyId, filter);
    if (this.noCoverage(ctx)) {
      return { ...this.meta(ctx, filter), items: [], nextCursor: null };
    }
    const limit = boundedLimit(filter.limit);
    const after = filter.cursor !== undefined ? decodeTimeCursor(filter.cursor) : null;
    const timeClause =
      after === null
        ? {}
        : {
            OR: [
              { createdAt: { lt: after.createdAt } },
              { createdAt: after.createdAt, id: { lt: after.id } },
            ],
          };

    const hazardScope: Prisma.SafetyHazardWhereInput = {
      companyId,
      ...(ctx.coverage.allSites
        ? {}
        : {
            OR: [
              { siteId: { in: [...ctx.coverage.siteIds] } },
              { projectId: { in: [...ctx.coverage.projectIds] } },
            ],
          }),
      ...hazardAudienceWhere(ctx),
    };
    const recordPrivileged = ctx.isLeadership || this.hasAnyOp(ctx, RECORD_PRIVILEGED_OPS);
    const recordScope: Prisma.SafetyRecordWhereInput = {
      companyId,
      ...(ctx.coverage.allSites ? {} : { siteId: { in: [...ctx.coverage.siteIds] } }),
      ...recordAudienceWhere(ctx, recordPrivileged),
    };

    const [hazardEvents, recordEvents, recentHazards, recentCapas] = await Promise.all([
      this.prisma.safetyHazardEvent.findMany({
        where: { companyId, ...timeClause, hazard: hazardScope },
        select: { id: true, type: true, hazardId: true, createdAt: true },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
      }),
      this.prisma.safetyRecordEvent.findMany({
        where: { companyId, ...timeClause, record: recordScope },
        select: { id: true, type: true, recordId: true, createdAt: true },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
      }),
      this.prisma.safetyHazard.findMany({
        where: { ...hazardScope, ...timeClause },
        select: { id: true, title: true, siteId: true, createdAt: true },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit,
      }),
      this.capaReadable(ctx)
        ? this.prisma.safetyCorrectiveAction.findMany({
            where: {
              companyId,
              ...(ctx.coverage.allSites ? {} : { siteId: { in: [...ctx.coverage.siteIds] } }),
              ...timeClause,
            },
            select: { id: true, title: true, siteId: true, createdAt: true },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: limit,
          })
        : Promise.resolve([]),
    ]);

    interface FeedRow {
      at: Date;
      id: string;
      type: string;
      refId: string;
      siteId?: string;
    }
    const feed: FeedRow[] = [
      ...hazardEvents.map((e) => ({
        at: e.createdAt,
        id: e.id,
        type: `HAZARD_${e.type}`,
        refId: e.hazardId,
      })),
      ...recordEvents.map((e) => ({
        at: e.createdAt,
        id: e.id,
        type: `RECORD_${e.type}`,
        refId: e.recordId,
      })),
      ...recentHazards.map((h) => ({
        at: h.createdAt,
        id: `haz-${h.id}`,
        type: 'HAZARD_REPORTED',
        refId: h.id,
        siteId: h.siteId,
      })),
      ...recentCapas.map((c) => ({
        at: c.createdAt,
        id: `capa-${c.id}`,
        type: 'CAPA_CREATED',
        refId: c.id,
        siteId: c.siteId,
      })),
    ]
      .sort((a, b) => (a.at === b.at ? (a.id < b.id ? 1 : -1) : b.at.getTime() - a.at.getTime()))
      .slice(0, limit);

    const last = feed[feed.length - 1];
    return {
      ...this.meta(ctx, filter),
      items: feed.map((f) => ({
        type: f.type,
        refId: f.refId,
        siteId: f.siteId ?? null,
        at: f.at.toISOString(),
      })),
      nextCursor: last !== undefined ? encodeTimeCursor(last.at, last.id) : null,
      note: 'feed rows pass the same audience/scope visibility their source record enforces',
    };
  }

  // ==================================================================
  // UPCOMING — one chronological feed of dated future/past-due work across
  // every domain the caller can see. Each source domain keeps its own
  // authorization: TVT_SESSION_VIEW, machinery-inspection eligibility,
  // CAPA ops, record audience, labour DIRECTORY_OPS. Domains without real
  // schedule semantics (hazards, safety inspections) are honestly absent —
  // they surface through /actions, never invented here.
  // ==================================================================
  async upcoming(actor: ActorContext, companyId: string, filter: DashboardFilter) {
    const ctx = await this.context(actor, companyId, filter);
    const sites = await this.coveredSites(ctx);
    const days = Math.min(filter.dueWithinDays ?? 7, 31);
    const endInstant = new Date(ctx.now.getTime() + days * 86_400_000);
    const dateMap = siteBusinessDates(ctx.now, sites, filter.businessDate);
    const endDateMap = new Map<string, string>(
      sites.map((s) => [
        s.id,
        filter.businessDate !== undefined
          ? (() => {
              const d = new Date(filter.businessDate + 'T00:00:00.000Z');
              d.setUTCDate(d.getUTCDate() + days);
              return d.toISOString().slice(0, 10);
            })()
          : localDateFor(endInstant, s.timezone),
      ]),
    );

    interface Item {
      type: string;
      id: string;
      title: string;
      siteId: string | null;
      projectId: string | null;
      at: string | null;
      businessDate: string | null;
      status: string;
      severity: string | null;
      overdue: boolean;
      section: string;
    };
    const items: Item[] = [];
    const sections: Record<string, { available: boolean; reason?: string }> = {};

    // ---- TVT sessions (scheduled + currently open) --------------------
    const tvtOpen = ctx.isOwner || ctx.ops.has(OP_TVT_SESSION_VIEW);
    sections.tvt = tvtOpen
      ? { available: true }
      : { available: false, reason: 'TVT_SESSION_VIEW_REQUIRED' };
    if (tvtOpen && sites.length > 0 && ctx.employeeId !== null) {
      const rows = await this.prisma.safetyTvtSession.findMany({
        where: {
          companyId,
          status: { in: ['SCHEDULED', 'OPEN'] },
          siteId: { in: sites.map((s) => s.id) },
          conductedBy: ctx.employeeId,
          scheduledStartAt: { not: null, lte: endInstant },
        },
        select: {
          id: true,
          siteId: true,
          projectId: true,
          title: true,
          topic: true,
          status: true,
          businessDate: true,
          scheduledStartAt: true,
          scheduledEndAt: true,
          expectedCount: true,
        },
        orderBy: { scheduledStartAt: 'asc' },
        take: 500,
      });
      for (const s of rows) {
        const at = s.scheduledStartAt;
        if (at === null) continue;
        const overdue = s.status === 'SCHEDULED' && at.getTime() <= ctx.now.getTime();
        if (filter.overdueOnly === true && !overdue) continue;
        items.push({
          type: 'TVT_SESSION',
          id: s.id,
          title: s.title ?? s.topic,
          siteId: s.siteId,
          projectId: s.projectId,
          at: at.toISOString(),
          businessDate: s.businessDate,
          status: s.status,
          severity: null,
          overdue,
          section: 'tvt',
        });
      }
    }

    // ---- Machinery inspection tasks pooled/assigned to Safety ----------
    const eligible = await this.machineTaskEligibility(ctx);
    const tasksAvailable = eligible.available || ctx.employeeId !== null;
    sections.machineInspections = tasksAvailable
      ? { available: true }
      : {
          available: false,
          reason: eligible.reason ?? 'NO_EMPLOYEE_RECORD',
        };
    if (tasksAvailable && ctx.employeeId !== null) {
      const tasks = await this.machineTasks(ctx, eligible, filter);
      const due = tasks.filter((t) => {
        const d = t.dueAt ?? t.deadlineAt;
        return (
          t.kind === 'MINE' &&
          (OPEN_TASK_STATUSES as readonly string[]).includes(t.status) &&
          d !== null &&
          d.getTime() <= endInstant.getTime()
        );
      });
      const machineIds = [...new Set(due.map((t) => t.machineId))];
      const machines =
        machineIds.length === 0
          ? []
          : await this.prisma.machine.findMany({
              where: { companyId, id: { in: machineIds } },
              select: { id: true, code: true, name: true },
            });
      const machineLabel = new Map(machines.map((m) => [m.id, `${m.code} — ${m.name}`]));
      for (const t of due) {
        const d = t.dueAt ?? t.deadlineAt;
        if (d === null) continue;
        const overdue = d.getTime() <= ctx.now.getTime();
        if (filter.overdueOnly === true && !overdue) continue;
        items.push({
          type: 'MACHINE_INSPECTION_TASK',
          id: t.id,
          title: `${t.purpose}${machineLabel.has(t.machineId) ? ' · ' + (machineLabel.get(t.machineId) ?? '') : ''}`,
          siteId: t.siteId,
          projectId: t.projectId,
          at: d.toISOString(),
          businessDate: null,
          status: `${t.status}/${t.kind}`,
          severity: null,
          overdue,
          section: 'inspections',
        });
      }
    }

    // ---- CAPA actions with a real due date ----------------------------
    const cWhere = this.capaWhere(ctx, filter);
    sections.capa =
      cWhere === null
        ? { available: false, reason: 'CAPA_OPS_REQUIRED: no corrective-action operation is effective' }
        : { available: true };
    if (cWhere !== null && ctx.employeeId !== null) {
      const maxEnd = [...endDateMap.values()].sort().at(-1);
      const rows = await this.prisma.safetyCorrectiveAction.findMany({
        where: {
          ...cWhere,
          assignedToEmployeeId: ctx.employeeId,
          status: { notIn: ['VERIFIED', 'CLOSED'] },
          dueDate: { not: null, ...(maxEnd !== undefined ? { lte: maxEnd } : {}) },
        },
        select: {
          id: true,
          title: true,
          siteId: true,
          projectId: true,
          priority: true,
          status: true,
          dueDate: true,
          assignedToEmployeeId: true,
          hazardId: true,
        },
        take: 1000,
      });
      for (const c of rows) {
        const due = c.dueDate;
        if (due === null) continue;
        const siteEnd = endDateMap.get(c.siteId) ?? maxEnd;
        if (siteEnd !== undefined && due > siteEnd) continue;
        const siteToday = dateMap.get(c.siteId);
        const overdue =
          siteToday !== undefined ? due < siteToday : due < ctx.now.toISOString().slice(0, 10);
        if (filter.overdueOnly === true && !overdue) continue;
        items.push({
          type: 'CAPA_ACTION',
          id: c.id,
          title: c.title,
          siteId: c.siteId,
          projectId: c.projectId,
          at: null,
          businessDate: due,
          status: c.status,
          severity: c.priority,
          overdue,
          section: 'hazards',
        });
      }
    }

    // ---- Daily safety record obligations in the window -----------------
    const recordPrivileged = ctx.isLeadership || this.hasAnyOp(ctx, RECORD_PRIVILEGED_OPS);
    const audience = recordAudienceWhere(ctx, recordPrivileged);
    sections.records = { available: true };
    if (sites.length > 0) {
      const scopeSites =
        filter.siteId !== undefined ? sites.filter((s) => s.id === filter.siteId) : sites;
      const minDate = [...dateMap.values()].sort()[0];
      const maxDate = [...endDateMap.values()].sort().at(-1);
      const windows =
        minDate === undefined || maxDate === undefined || scopeSites.length === 0
          ? []
          : await this.prisma.safetyRecordRequirement.findMany({
              where: {
                companyId,
                siteId: { in: scopeSites.map((s) => s.id) },
                effectiveFrom: { lte: new Date(maxDate + 'T00:00:00.000Z') },
                AND: [
                  {
                    OR: [
                      { effectiveTo: null },
                      { effectiveTo: { gte: new Date(minDate + 'T00:00:00.000Z') } },
                    ],
                  },
                ],
              },
              select: {
                siteId: true,
                recordTypeId: true,
                effectiveFrom: true,
                effectiveTo: true,
              },
            });
      if (windows.length > 0 && minDate !== undefined && maxDate !== undefined) {
        // Expand each window to per-site-date obligations inside the window.
        const obligations: { siteId: string; recordTypeId: string; date: string }[] = [];
        for (const w of windows) {
          const start = dateMap.get(w.siteId);
          const end = endDateMap.get(w.siteId);
          if (start === undefined || end === undefined) continue;
          const first = w.effectiveFrom.toISOString().slice(0, 10) > start
            ? w.effectiveFrom.toISOString().slice(0, 10)
            : start;
          const last =
            w.effectiveTo !== null && w.effectiveTo.toISOString().slice(0, 10) < end
              ? w.effectiveTo.toISOString().slice(0, 10)
              : end;
          const day = new Date(first + 'T00:00:00.000Z');
          const lastDay = new Date(last + 'T00:00:00.000Z');
          while (day <= lastDay) {
            obligations.push({
              siteId: w.siteId,
              recordTypeId: w.recordTypeId,
              date: day.toISOString().slice(0, 10),
            });
            day.setUTCDate(day.getUTCDate() + 1);
          }
        }
        const tzBySite = new Map(scopeSites.map((s) => [s.id, s.timezone]));
        const minQueryDate = new Date(minDate + 'T00:00:00.000Z');
        minQueryDate.setUTCDate(minQueryDate.getUTCDate() - 1);
        const submitted =
          obligations.length === 0 || ctx.employeeId === null
            ? []
            : await this.prisma.safetyRecord.findMany({
                where: {
                  companyId,
                  siteId: { in: scopeSites.map((s) => s.id) },
                  ...audience,
                  submittedByEmployeeId: ctx.employeeId,
                  status: { in: ['SUBMITTED', 'UNDER_REVIEW', 'ACCEPTED'] },
                  workDate: {
                    gte: minQueryDate,
                    lte: new Date(maxDate + 'T23:59:59.999Z'),
                  },
                },
                select: { siteId: true, recordTypeId: true, workDate: true },
              });
        const satisfied = new Set(
          submitted.map(
            (r) =>
              `${r.siteId}:${r.recordTypeId}:${localDateFor(r.workDate, tzBySite.get(r.siteId) ?? 'Asia/Kolkata')}`,
          ),
        );
        const typeIds = [...new Set(obligations.map((o) => o.recordTypeId))];
        const types = await this.prisma.safetyRecordType.findMany({
          where: { companyId, id: { in: typeIds } },
          select: { id: true, key: true, name: true },
        });
        const typeName = new Map(types.map((t) => [t.id, t.name]));
        const seen = new Set<string>();
        for (const o of obligations) {
          const key = `${o.siteId}:${o.recordTypeId}:${o.date}`;
          if (seen.has(key) || satisfied.has(key)) continue;
          seen.add(key);
          const siteToday = dateMap.get(o.siteId);
          const overdue = siteToday !== undefined && o.date < siteToday;
          if (filter.overdueOnly === true && !overdue) continue;
          items.push({
            type: 'SAFETY_RECORD',
            id: key,
            title: typeName.get(o.recordTypeId) ?? o.recordTypeId,
            siteId: o.siteId,
            projectId: null,
            at: null,
            businessDate: o.date,
            status: 'DUE',
            severity: null,
            overdue,
            section: 'records',
          });
        }
      }
    }

    // ---- Labour/contractor document expiry in the window ---------------
    const docsOpen = ctx.isOwner || this.hasAnyOp(ctx, LABOUR_DIRECTORY_OPS);
    sections.documents = docsOpen
      ? { available: true }
      : { available: false, reason: 'LABOUR_DIRECTORY_OPS_REQUIRED' };
    if (docsOpen && sites.length > 0) {
      const engagements = await this.prisma.labourEngagement.findMany({
        where: {
          companyId,
          status: 'ACTIVE',
          startedAt: { lte: ctx.now },
          siteId: { in: sites.map((s) => s.id) },
          ...(filter.siteId !== undefined ? { siteId: filter.siteId } : {}),
          ...(filter.employeeId !== undefined ? { employeeId: filter.employeeId } : {}),
          ...(filter.contractorId !== undefined ? { contractorId: filter.contractorId } : {}),
          ...(filter.skillCategory !== undefined
            ? { skillCategory: filter.skillCategory as never }
            : {}),
        },
        select: { employeeId: true, contractorId: true, siteId: true },
      });
      const empIds = [...new Set(engagements.map((r) => r.employeeId))];
      const conIds = [
        ...new Set(engagements.map((r) => r.contractorId).filter((c): c is string => c !== null)),
      ];
      const [empDocs, conDocs] = await Promise.all([
        empIds.length === 0
          ? Promise.resolve([])
          : this.prisma.employeeDocument.findMany({
              where: { companyId, employeeId: { in: empIds }, expiryDate: { not: null } },
              select: {
                id: true,
                employeeId: true,
                documentType: true,
                verificationStatus: true,
                expiryDate: true,
                createdAt: true,
              },
              orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            }),
        conIds.length === 0
          ? Promise.resolve([])
          : this.prisma.contractorDocument.findMany({
              where: { companyId, contractorId: { in: conIds }, expiryDate: { not: null } },
              select: {
                id: true,
                contractorId: true,
                documentType: true,
                verificationStatus: true,
                expiryDate: true,
                createdAt: true,
              },
              orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            }),
      ]);
      // Earliest engaged-site local date decides expiry (same conservative
      // rule as the documents section).
      const empDate = new Map<string, string>();
      const conDate = new Map<string, string>();
      for (const e of engagements) {
        const d = dateMap.get(e.siteId);
        if (d === undefined) continue;
        const cur = empDate.get(e.employeeId);
        if (cur === undefined || d < cur) empDate.set(e.employeeId, d);
        if (e.contractorId !== null) {
          const cc = conDate.get(e.contractorId);
          if (cc === undefined || d < cc) conDate.set(e.contractorId, d);
        }
      }
      const pushDoc = (
        id: string,
        ownerRef: string,
        docType: string,
        expiry: Date,
        today: string,
        status: string,
      ) => {
        const exp = expiry.toISOString().slice(0, 10);
        const horizon = new Date(today + 'T00:00:00.000Z');
        horizon.setUTCDate(horizon.getUTCDate() + days);
        if (exp > horizon.toISOString().slice(0, 10)) return;
        const overdue = exp < today;
        if (filter.overdueOnly === true && !overdue) return;
        items.push({
          type: 'DOCUMENT_EXPIRY',
          id,
          title: `${docType} · ${ownerRef}`,
          siteId: null,
          projectId: null,
          at: null,
          businessDate: exp,
          status,
          severity: null,
          overdue,
          section: 'documents',
        });
      };
      const seenEmpDoc = new Set<string>();
      for (const d of empDocs) {
        const key = `${d.employeeId}:${d.documentType}`;
        if (seenEmpDoc.has(key)) continue;
        seenEmpDoc.add(key);
        const today = empDate.get(d.employeeId);
        if (today === undefined || d.expiryDate === null) continue;
        pushDoc(d.id, `employee:${d.employeeId}`, d.documentType, d.expiryDate, today, d.verificationStatus);
      }
      const seenConDoc = new Set<string>();
      for (const d of conDocs) {
        const key = `${d.contractorId}:${d.documentType}`;
        if (seenConDoc.has(key)) continue;
        seenConDoc.add(key);
        const today = conDate.get(d.contractorId);
        if (today === undefined || d.expiryDate === null) continue;
        pushDoc(d.id, `contractor:${d.contractorId}`, d.documentType, d.expiryDate, today, d.verificationStatus);
      }
    }

    const keyOf = (i: Item) => i.at ?? `${i.businessDate}T23:59:59.000Z`;
    items.sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : keyOf(a) > keyOf(b) ? 1 : 0));
    const truncated = items.length > 500;
    const page = items.slice(0, 500);
    const byType: Record<string, number> = {};
    let overdueCount = 0;
    for (const i of page) {
      byType[i.type] = (byType[i.type] ?? 0) + 1;
      if (i.overdue) overdueCount += 1;
    }
    return {
      ...this.meta(ctx, filter),
      window: {
        days,
        start: ctx.now.toISOString(),
        end: endInstant.toISOString(),
        businessDateBasis:
          'TVT/machine-task items compare UTC instants; CAPA/record/document items compare each row against ITS OWN site-local business date',
      },
      sections,
      totals: {
        items: page.length,
        overdue: overdueCount,
        byType,
        truncated,
      },
      items: page,
      notes: [
        'SafetyHazard and SafetyInspection carry no schedule/due field — pending hazard and inspection work surfaces through /actions, never as invented upcoming events.',
        'SAFETY_RECORD items are configured obligations (SafetyRecordRequirement windows) with no submitted record for that date — not inferred missing records.',
        'MACHINE_INSPECTION_TASK status suffix marks MINE (personally assigned) vs POOL (claimable department task).',
      ],
    };
  }

  // ==================================================================
  // FILTER OPTIONS — authorized values only.
  // ==================================================================
  async filterOptions(actor: ActorContext, companyId: string, filter: DashboardFilter) {
    const ctx = await this.context(actor, companyId, filter);
    const sites = await this.coveredSites(ctx);
    const { departmentIds } = await this.safetyMembership(ctx);

    const [projects, depts, contractorRows, recordTypes] = await Promise.all([
      this.prisma.project.findMany({
        where: {
          companyId,
          ...(ctx.coverage.allSites ? {} : { id: { in: [...ctx.coverage.projectIds] } }),
        },
        select: { id: true, name: true, code: true },
        orderBy: { name: 'asc' },
        take: 200,
      }),
      this.prisma.department.findMany({
        where: { id: { in: departmentIds }, companyId },
        select: { id: true, name: true, code: true, scopeType: true },
        orderBy: { name: 'asc' },
      }),
      this.prisma.labourEngagement.findMany({
        where: {
          companyId,
          contractorId: { not: null },
          ...(ctx.coverage.allSites ? {} : { siteId: { in: [...ctx.coverage.siteIds] } }),
        },
        select: { contractorId: true },
        distinct: ['contractorId'],
        take: 500,
      }),
      this.prisma.safetyRecordType.findMany({
        where: { companyId, status: 'ACTIVE' },
        select: { id: true, key: true, name: true },
        orderBy: { name: 'asc' },
        take: 200,
      }),
    ]);
    const contractorIds = contractorRows
      .map((r) => r.contractorId)
      .filter((c): c is string => c !== null);
    const contractors =
      contractorIds.length === 0
        ? []
        : await this.prisma.contractor.findMany({
            where: { id: { in: contractorIds }, companyId },
            select: { id: true, name: true },
            orderBy: { name: 'asc' },
          });

    return {
      ...this.meta(ctx, filter),
      sites: sites.map((s) => ({ id: s.id, name: s.name, code: s.code, timezone: s.timezone })),
      projects,
      safetyDepartments: depts,
      contractors,
      recordTypes,
      enums: {
        skillCategories: ['SKILLED', 'UNSKILLED', 'ALL_ROUNDER'],
        severities: ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'],
        hazardStatuses: [
          'OPEN',
          'UNDER_REVIEW',
          'MITIGATED',
          'CLOSED',
          'ACCEPTED',
          'IN_PROGRESS',
          'RESOLUTION_SUBMITTED',
          'RETURNED',
        ],
        capaStatuses: [
          'OPEN',
          'ASSIGNED',
          'IN_PROGRESS',
          'PENDING_VERIFICATION',
          'VERIFIED',
          'CLOSED',
          'ESCALATED',
        ],
        recordStatuses: ['DRAFT', 'SUBMITTED', 'UNDER_REVIEW', 'RETURNED', 'ACCEPTED'],
        tvtStatuses: ['SCHEDULED', 'OPEN', 'CLOSED', 'CANCELLED'],
      },
      applicability: {
        siteId: 'all sections',
        projectId: 'all sections',
        businessDate: 'workforce, tvt, records, inspections',
        fromTo: 'hazards (period events), labour (new/returning), records (submittedInPeriod)',
        severity: 'hazards, correctiveActions',
        status: 'hazards, correctiveActions, safetyInspections',
        employeeId: 'labour, documents',
        contractorId: 'labour, documents',
        skillCategory: 'labour, documents',
        assignedToMe: 'hazards, correctiveActions',
        overdueOnly: 'correctiveActions',
        dueWithinDays: 'labour (fitness), documents (expiring)',
      },
    };
  }
}
