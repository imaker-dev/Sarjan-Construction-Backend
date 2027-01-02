// Machinery — M8 department dashboard read model.
//
// One scoped read surface for Machinery department staff, PI/PD leadership
// and tenant administrators. Everything is derived from the SAME contracts
// the operational surfaces use — availability from availability-derive.ts,
// coverage from MachineAvailabilityService.coverageFor, department-operation
// effectiveness from the shared batch evaluator — so the dashboard can never
// widen authority or reinterpret machine state.
//
// Authorization (anchor rule):
//   - REST gate: MACHINERY_REQUEST_PORTAL at any scope (routes.ts).
//   - Coverage: coverageFor(actor, companyId, MACHINERY_DASHBOARD_VIEW) —
//     approved-system-role scopes ∪ (effective department operations ∩ API
//     readable scopes). One site's operation can never combine with another
//     site's API permission; explicit out-of-coverage filters fail closed
//     (empty results), never widen.
//   - Sensitive sections gate EXTRA: operators need MACHINERY_OPERATOR_VIEW
//     effective at a machinery department; fuel needs MACHINERY_FUEL_LEDGER_VIEW;
//     INR cost data additionally needs MACHINERY_FUEL_VARIANCE_REVIEW. Sections
//     the caller can't read return { available:false, reason } — restricted
//     data is never presented as zero.
//   - No personal/medical/government-document or payroll fields are exposed
//     anywhere in this surface — operator identity is code+name refs only.
//
// Time semantics:
//   - Live snapshot: fleet, queues, inspections, holds, stock balances.
//   - Period events: request submissions/decisions, ledger flows, recorded
//     work minutes — bounded [from, to) required, max 93 days.
//   - No historical-state reconstruction exists anywhere: a machine's
//     availabilityNow is always evaluated at `now`.
//
// Performance: constant query count per section (bulk facet loads + groupBy
// aggregation), no per-row queries. Cursor pagination on row lists.
// Snapshot consistency: each call pins `now` once; concurrent writes between
// the facet queries may shift a total by one event — callers refresh rather
// than diff.

import { Prisma, PrismaClient } from '@prisma/client';
import type { ActorContext } from '../../organization/types.js';
import { MachineryValidationError } from '../errors.js';
import {
  BUSY_STATUSES,
  deriveMachineFacts,
  type DeriveReadinessInput,
} from '../availability-derive.js';
import type { AvailabilityReadinessEvaluator } from '../availability-service.js';
import { recordedWorkByOperator } from '../work-derive.js';
import { OP_OPERATOR_VIEW } from '../operator-service.js';
import { OP_FUEL_LEDGER_VIEW, OP_FUEL_VARIANCE_REVIEW } from '../fuel/types.js';

const OP_DASHBOARD_VIEW = 'MACHINERY_DASHBOARD_VIEW';

const MAX_PERIOD_DAYS = 93;
const MAX_ACTION_ITEMS = 200;

export interface DashboardCoverageResolver {
  coverageFor(
    actor: ActorContext,
    companyId: string,
    opKey: string,
  ): Promise<{ allSites: boolean; siteIds: Set<string> }>;
}

export interface DashboardOperationEvaluator {
  departmentsWhereOperationEffective(
    actor: ActorContext,
    companyId: string,
    operationKey: string,
    candidateDeptIds: string[],
  ): Promise<Set<string>>;
}

export interface DashboardFilter {
  siteId?: string | undefined;
  projectId?: string | undefined;
  machineryDepartmentId?: string | undefined;
  categoryId?: string | undefined;
  machineId?: string | undefined;
  ownershipType?: string | undefined;
  providerId?: string | undefined;
  operatorEmployeeId?: string | undefined;
  requestStatus?: string | undefined;
  availabilityNow?: string | undefined;
  flag?: string | undefined;
  cursor?: string | undefined;
  limit?: number | undefined;
  from?: Date | undefined;
  to?: Date | undefined;
  /** Days ahead for "due soon" buckets (documents, exams). Default 30. */
  dueWithinDays?: number | undefined;
}

interface Scope {
  /** null = all sites in the company pass. */
  siteIds: Set<string> | null;
  /** A requested scope filter fell outside coverage — everything is empty. */
  closedOut: boolean;
}

interface FleetRow {
  machine: MachineRow;
  readiness: DeriveReadinessInput | null;
  derived: ReturnType<typeof deriveMachineFacts>;
}

const MACHINE_COLS = {
  id: true,
  code: true,
  name: true,
  subcategory: true,
  registerState: true,
  status: true,
  initialCondition: true,
  categoryId: true,
  siteId: true,
  projectId: true,
  departmentId: true,
  ownershipType: true,
  rentalVendorId: true,
} satisfies Prisma.MachineSelect;

type MachineRow = Prisma.MachineGetPayload<{ select: typeof MACHINE_COLS }>;

const ALLOCATION_COLS = {
  id: true,
  code: true,
  machineId: true,
  status: true,
  reservedStartAt: true,
  reservedEndAt: true,
  effectiveStartAt: true,
  effectiveEndAt: true,
  bufferBeforeMinutes: true,
  bufferAfterMinutes: true,
  operatorEmployeeId: true,
  requestingDepartmentId: true,
  machineryDepartmentId: true,
  requestId: true,
  handoverAt: true,
  workStartedAt: true,
  workFinishedAt: true,
  returnedAt: true,
  returnConfirmedAt: true,
  actualReleaseAt: true,
  lateReturnFlaggedAt: true,
  workReportRequired: true,
  completionReviewStatus: true,
  workAcceptedAt: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.MachineAllocationSelect;

const AVAILABILITY_VALUES = [
  'AVAILABLE',
  'RESERVED_NOW',
  'HANDED_OVER',
  'IN_USE',
  'LATE_RETURN',
  'AWAITING_RETURN_CONFIRM',
  'AWAITING_REQUESTER_REVIEW',
  'IN_GARAGE',
  'UNDER_MAINTENANCE',
  'SAFETY_HOLD',
  'NOT_READY',
  'UNKNOWN_CONFIGURATION',
  'UNAVAILABLE',
] as const;

function encodeIdCursor(id: string): string {
  return Buffer.from(JSON.stringify({ id }), 'utf8').toString('base64url');
}
function decodeIdCursor(cursor: string): string {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      id?: unknown;
    };
    if (typeof parsed.id !== 'string') throw new Error('bad');
    return parsed.id;
  } catch {
    throw new MachineryValidationError('cursor', 'is not a valid keyset cursor');
  }
}
function encodeOffsetCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ o: offset }), 'utf8').toString('base64url');
}
function decodeOffsetCursor(cursor: string): number {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      o?: unknown;
    };
    if (typeof parsed.o !== 'number' || parsed.o < 0) throw new Error('bad');
    return parsed.o;
  } catch {
    throw new MachineryValidationError('cursor', 'is not a valid keyset cursor');
  }
}
function encodeTimeCursor(createdAt: Date, id: string): string {
  return Buffer.from(JSON.stringify({ t: createdAt.toISOString(), id }), 'utf8').toString(
    'base64url',
  );
}
function decodeTimeCursor(cursor: string): { createdAt: Date; id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      t?: unknown;
      id?: unknown;
    };
    if (typeof parsed.t !== 'string' || typeof parsed.id !== 'string') throw new Error('bad');
    const createdAt = new Date(parsed.t);
    if (Number.isNaN(createdAt.getTime())) throw new Error('bad');
    return { createdAt, id: parsed.id };
  } catch {
    throw new MachineryValidationError('cursor', 'is not a valid keyset cursor');
  }
}

function dec(v: Prisma.Decimal | number | null | undefined): number | null {
  if (v === null || v === undefined) return null;
  return typeof v === 'number' ? v : Number(v);
}
const round3 = (v: number) => Math.round(v * 1000) / 1000;

export class MachineDashboardService {
  constructor(
    public readonly prisma: PrismaClient,
    private readonly coverage: DashboardCoverageResolver,
    private readonly readiness: AvailabilityReadinessEvaluator,
    private readonly ops: DashboardOperationEvaluator,
  ) {}

  // ------------------------------------------------------------------
  // Coverage resolution — one call per request, fail-closed filters.
  // ------------------------------------------------------------------
  private async scopeFor(
    actor: ActorContext,
    companyId: string,
    filter: DashboardFilter,
  ): Promise<Scope> {
    const cov = await this.coverage.coverageFor(actor, companyId, OP_DASHBOARD_VIEW);
    let closedOut = false;

    let siteIds: Set<string> | null = cov.allSites ? null : new Set(cov.siteIds);
    if (filter.siteId !== undefined) {
      if (cov.allSites || cov.siteIds.has(filter.siteId)) {
        siteIds = new Set([filter.siteId]);
      } else {
        siteIds = new Set();
        closedOut = true;
      }
    }
    if (filter.projectId !== undefined) {
      const projectSites = await this.prisma.site.findMany({
        where: { companyId, projectId: filter.projectId },
        select: { id: true },
      });
      const allowed = new Set(projectSites.map((s) => s.id));
      siteIds = siteIds === null ? allowed : new Set([...siteIds].filter((id) => allowed.has(id)));
      if (siteIds.size === 0) closedOut = true;
    }
    return { siteIds, closedOut };
  }

  private machineSiteWhere(scope: Scope): Record<string, unknown> {
    return scope.siteIds === null ? {} : { siteId: { in: [...scope.siteIds] } };
  }

  private machineWhere(companyId: string, scope: Scope, filter: DashboardFilter) {
    return {
      companyId,
      ...this.machineSiteWhere(scope),
      ...(filter.projectId !== undefined ? { projectId: filter.projectId } : {}),
      ...(filter.categoryId !== undefined ? { categoryId: filter.categoryId } : {}),
      ...(filter.machineId !== undefined ? { id: filter.machineId } : {}),
      ...(filter.machineryDepartmentId !== undefined
        ? { departmentId: filter.machineryDepartmentId }
        : {}),
      ...(filter.ownershipType !== undefined ? { ownershipType: filter.ownershipType } : {}),
      ...(filter.providerId !== undefined ? { rentalVendorId: filter.providerId } : {}),
    } as Prisma.MachineWhereInput;
  }

  private requirePeriod(filter: DashboardFilter): { from: Date; to: Date } {
    if (filter.from === undefined || filter.to === undefined) {
      throw new MachineryValidationError(
        'from',
        'and `to` are required — period metrics need a bounded window',
      );
    }
    if (!(filter.from < filter.to)) {
      throw new MachineryValidationError('from', 'must be before `to`');
    }
    const days = (filter.to.getTime() - filter.from.getTime()) / 86400000;
    if (days > MAX_PERIOD_DAYS) {
      throw new MachineryValidationError(
        'from',
        `window exceeds ${MAX_PERIOD_DAYS} days — use multiple bounded periods`,
      );
    }
    return { from: filter.from, to: filter.to };
  }

  private coverageInfo(scope: Scope) {
    return {
      allSites: scope.siteIds === null,
      siteCount: scope.siteIds?.size ?? null,
      closedOut: scope.closedOut,
    };
  }

  private isEmpty(scope: Scope): boolean {
    return scope.closedOut || (scope.siteIds !== null && scope.siteIds.size === 0);
  }

  // ------------------------------------------------------------------
  // Bulk fleet derivation — shared by overview/fleet/fleetMachines so a
  // card and its drilldown always come from one evaluation.
  // ------------------------------------------------------------------
  private async loadDerivedFleet(
    companyId: string,
    scope: Scope,
    filter: DashboardFilter,
    now: Date,
  ): Promise<{ rows: FleetRow[] }> {
    if (this.isEmpty(scope)) {
      return { rows: [] };
    }
    const machines = await this.prisma.machine.findMany({
      where: this.machineWhere(companyId, scope, filter),
      select: MACHINE_COLS,
      orderBy: { id: 'asc' },
    });
    if (machines.length === 0) {
      return { rows: [] };
    }
    const ids = machines.map((m) => m.id);
    const [allocations, placements, episodes, readinessMap] = await Promise.all([
      this.prisma.machineAllocation.findMany({
        where: {
          companyId,
          machineId: { in: ids },
          OR: [
            { status: { in: [...BUSY_STATUSES] } },
            { workReportRequired: true, returnConfirmedAt: { not: null }, workAcceptedAt: null },
          ],
        },
        select: ALLOCATION_COLS,
      }),
      this.prisma.machinePlacement.findMany({
        where: { companyId, machineId: { in: ids }, status: 'OPEN' },
        select: { id: true, machineId: true, kind: true, placedAt: true },
      }),
      this.prisma.machineMaintenanceEpisode.findMany({
        where: { companyId, machineId: { in: ids }, status: { not: 'CLOSED' } },
        select: { id: true, machineId: true, status: true },
      }),
      this.readiness.evaluateReadinessBatch(companyId, ids, now),
    ]);
    const by = <T extends { machineId: string }>(rows: T[]) => {
      const m = new Map<string, T[]>();
      for (const r of rows) {
        const list = m.get(r.machineId) ?? [];
        list.push(r);
        m.set(r.machineId, list);
      }
      return m;
    };
    const allocationsBy = by(allocations);
    const placementsBy = by(placements);
    const episodesBy = by(episodes);
    const rows = machines.map((machine) => {
      const readiness = readinessMap.get(machine.id) ?? null;
      return {
        machine,
        readiness,
        derived: deriveMachineFacts(
          machine,
          allocationsBy.get(machine.id) ?? [],
          placementsBy.get(machine.id)?.[0] ?? null,
          (episodesBy.get(machine.id) ?? []).length,
          readiness,
          now,
        ),
      };
    });
    return { rows };
  }

  // ------------------------------------------------------------------
  // GET /overview — headline counts plus per-section availability.
  // ------------------------------------------------------------------
  async overview(actor: ActorContext, companyId: string, filter: DashboardFilter) {
    const now = new Date();
    const scope = await this.scopeFor(actor, companyId, filter);
    const machineW = this.machineSiteWhere(scope) as Prisma.MachineWhereInput;
    const siteW = scope.siteIds === null ? {} : { siteId: { in: [...scope.siteIds] } };

    const [fleet, queues, fuelAccess, operatorAccess] = await Promise.all([
      this.loadDerivedFleet(companyId, scope, filter, now),
      this.isEmpty(scope)
        ? Promise.resolve({ pendingReview: 0, activeJobs: 0, inspectionsOverdue: 0 })
        : (async () => {
            const [pendingReview, activeJobs, inspectionsOverdue] = await Promise.all([
              this.prisma.machineRequest.count({
                where: {
                  companyId,
                  ...siteW,
                  ...(filter.projectId !== undefined ? { projectId: filter.projectId } : {}),
                  status: { in: ['SUBMITTED', 'UNDER_REVIEW'] },
                },
              }),
              this.prisma.machineAllocation.count({
                where: { companyId, machine: machineW, status: { in: ['HANDED_OVER', 'IN_USE'] } },
              }),
              this.prisma.machineInspectionTask.count({
                where: {
                  companyId,
                  machine: machineW,
                  status: { in: ['OPEN', 'ASSIGNED', 'IN_PROGRESS'] },
                  deadlineAt: { lt: now },
                },
              }),
            ]);
            return { pendingReview, activeJobs, inspectionsOverdue };
          })(),
      this.fuelAccess(actor, companyId),
      this.operatorAccess(actor, companyId),
    ]);

    const statusCounts = new Map<string, number>();
    const flagCounts = new Map<string, number>();
    for (const { derived } of fleet.rows) {
      statusCounts.set(
        derived.availabilityNow,
        (statusCounts.get(derived.availabilityNow) ?? 0) + 1,
      );
      for (const f of derived.flags) flagCounts.set(f, (flagCounts.get(f) ?? 0) + 1);
    }

    return {
      generatedAt: now.toISOString(),
      snapshot: 'LIVE' as const,
      coverage: this.coverageInfo(scope),
      cards: {
        machinesTotal: fleet.rows.length,
        availableNow: statusCounts.get('AVAILABLE') ?? 0,
        reservedNow: statusCounts.get('RESERVED_NOW') ?? 0,
        upcomingReserved: flagCounts.get('RESERVED_FUTURE') ?? 0,
        inUseNow: statusCounts.get('IN_USE') ?? 0,
        handedOver: statusCounts.get('HANDED_OVER') ?? 0,
        awaitingReturnConfirm: statusCounts.get('AWAITING_RETURN_CONFIRM') ?? 0,
        awaitingRequesterReview: statusCounts.get('AWAITING_REQUESTER_REVIEW') ?? 0,
        lateReturns: flagCounts.get('LATE_RETURN') ?? 0,
        safetyHolds: statusCounts.get('SAFETY_HOLD') ?? 0,
        maintenanceOrGarage:
          (statusCounts.get('UNDER_MAINTENANCE') ?? 0) + (statusCounts.get('IN_GARAGE') ?? 0),
        pendingRequestReviews: queues.pendingReview,
        activeJobs: queues.activeJobs,
        inspectionsOverdue: queues.inspectionsOverdue,
      },
      sections: {
        fleet: { available: true },
        bookings: { available: true },
        inspections: { available: true },
        operators: {
          available: operatorAccess.available,
          ...(operatorAccess.available ? {} : { reason: operatorAccess.reason }),
        },
        fuel: {
          available: fuelAccess.available,
          ...(fuelAccess.available ? {} : { reason: fuelAccess.reason }),
        },
      },
    };
  }

  // ------------------------------------------------------------------
  // GET /fleet — exclusive primary status + overlapping flags.
  // ------------------------------------------------------------------
  async fleetSummary(actor: ActorContext, companyId: string, filter: DashboardFilter) {
    const now = new Date();
    const scope = await this.scopeFor(actor, companyId, filter);
    const fleet = await this.loadDerivedFleet(companyId, scope, filter, now);

    const byPrimaryStatus: Record<string, number> = {};
    for (const v of AVAILABILITY_VALUES) byPrimaryStatus[v] = 0;
    const byFlag: Record<string, number> = {};
    const byOwnership: Record<string, number> = {};
    const byReadiness: Record<string, number> = {};
    const blockerCounts: Record<string, number> = {};
    const bySite: Record<string, number> = {};

    for (const { machine, derived, readiness } of fleet.rows) {
      byPrimaryStatus[derived.availabilityNow] =
        (byPrimaryStatus[derived.availabilityNow] ?? 0) + 1;
      for (const f of derived.flags) byFlag[f] = (byFlag[f] ?? 0) + 1;
      byOwnership[machine.ownershipType] = (byOwnership[machine.ownershipType] ?? 0) + 1;
      bySite[machine.siteId] = (bySite[machine.siteId] ?? 0) + 1;
      const rState = readiness === null ? 'UNCHECKED' : readiness.state;
      byReadiness[rState] = (byReadiness[rState] ?? 0) + 1;
      if (readiness !== null) {
        for (const b of readiness.blockers)
          blockerCounts[b.code] = (blockerCounts[b.code] ?? 0) + 1;
      }
    }

    return {
      generatedAt: now.toISOString(),
      snapshot: 'LIVE' as const,
      coverage: this.coverageInfo(scope),
      totalMachines: fleet.rows.length,
      // Mutually exclusive — sums to totalMachines exactly.
      byPrimaryStatus,
      // Flags overlap by design — their sum is NOT the fleet size.
      byFlag,
      byOwnership,
      byReadiness,
      readinessBlockers: blockerCounts,
      bySite,
      drilldown: {
        endpoint: '/api/v1/machinery/dashboard/fleet/machines',
        filters: ['siteId', 'projectId', 'categoryId', 'ownershipType', 'availabilityNow', 'flag'],
      },
    };
  }

  /** Fleet drilldown — one row per distinct machine, keyset-paginated. */
  async fleetMachines(actor: ActorContext, companyId: string, filter: DashboardFilter) {
    const now = new Date();
    const scope = await this.scopeFor(actor, companyId, filter);
    const limit = Math.min(filter.limit ?? 50, 200);
    const afterId = filter.cursor !== undefined ? decodeIdCursor(filter.cursor) : null;
    let fleet = (await this.loadDerivedFleet(companyId, scope, filter, now)).rows;
    if (filter.availabilityNow !== undefined) {
      fleet = fleet.filter((f) => f.derived.availabilityNow === filter.availabilityNow);
    }
    if (filter.flag !== undefined) {
      const flag = filter.flag;
      fleet = fleet.filter((f) => f.derived.flags.includes(flag));
    }
    if (afterId !== null) fleet = fleet.filter((f) => f.machine.id > afterId);
    const page = fleet.slice(0, limit + 1);
    const items = page.slice(0, limit);
    const refIds = {
      siteIds: [...new Set(items.map((f) => f.machine.siteId))],
      categoryIds: [...new Set(items.map((f) => f.machine.categoryId))],
      employeeIds: [
        ...new Set(
          items
            .map((f) => f.derived.custody?.operatorEmployeeId ?? null)
            .filter((v): v is string => v !== null),
        ),
      ],
    };
    const [sites, categories, employees] = await Promise.all([
      refIds.siteIds.length === 0
        ? []
        : this.prisma.site.findMany({
            where: { companyId, id: { in: refIds.siteIds } },
            select: { id: true, code: true, name: true },
          }),
      refIds.categoryIds.length === 0
        ? []
        : this.prisma.machineryCategory.findMany({
            where: { companyId, id: { in: refIds.categoryIds } },
            select: { id: true, key: true, name: true },
          }),
      refIds.employeeIds.length === 0
        ? []
        : this.prisma.employee.findMany({
            where: { companyId, id: { in: refIds.employeeIds } },
            select: { id: true, employeeCode: true, displayName: true },
          }),
    ]);
    const siteBy = new Map(sites.map((s) => [s.id, s]));
    const categoryBy = new Map(categories.map((c) => [c.id, c]));
    const employeeBy = new Map(employees.map((e) => [e.id, e]));
    const last = items[items.length - 1];
    return {
      generatedAt: now.toISOString(),
      snapshot: 'LIVE' as const,
      coverage: this.coverageInfo(scope),
      items: items.map(({ machine, derived, readiness }) => ({
        machine: {
          id: machine.id,
          code: machine.code,
          name: machine.name,
          subcategory: machine.subcategory,
          category: categoryBy.get(machine.categoryId) ?? null,
          ownershipType: machine.ownershipType,
          registerState: machine.registerState,
        },
        site: siteBy.get(machine.siteId) ?? null,
        projectId: machine.projectId,
        availabilityNow: derived.availabilityNow,
        flags: derived.flags,
        readinessState: readiness?.state ?? null,
        currentAllocation:
          derived.custody !== null
            ? {
                id: derived.custody.id,
                code: derived.custody.code,
                status: derived.custody.status,
                effectiveEndAt: derived.custody.effectiveEndAt.toISOString(),
                operator:
                  derived.custody.operatorEmployeeId !== null
                    ? (employeeBy.get(derived.custody.operatorEmployeeId) ?? null)
                    : null,
              }
            : null,
        estimatedNextAvailableAt: derived.estimatedNextAvailableAt,
      })),
      nextCursor:
        page.length > limit && last !== undefined ? encodeIdCursor(last.machine.id) : null,
    };
  }

  // ------------------------------------------------------------------
  // GET /bookings — request + allocation queues and hours in a period.
  // ------------------------------------------------------------------
  async bookings(actor: ActorContext, companyId: string, filter: DashboardFilter) {
    const now = new Date();
    const period = this.requirePeriod(filter);
    const scope = await this.scopeFor(actor, companyId, filter);
    const siteW = scope.siteIds === null ? {} : { siteId: { in: [...scope.siteIds] } };
    const requestWhere: Prisma.MachineRequestWhereInput = {
      companyId,
      ...siteW,
      ...(filter.projectId !== undefined ? { projectId: filter.projectId } : {}),
      ...(filter.machineryDepartmentId !== undefined
        ? { machineryDepartmentId: filter.machineryDepartmentId }
        : {}),
      ...(filter.categoryId !== undefined ? { categoryId: filter.categoryId } : {}),
      ...(filter.machineId !== undefined ? { machineId: filter.machineId } : {}),
      ...(filter.requestStatus !== undefined ? { status: filter.requestStatus } : {}),
    } as Prisma.MachineRequestWhereInput;
    const machineScope = {
      ...siteW,
      ...(filter.categoryId !== undefined ? { categoryId: filter.categoryId } : {}),
      ...(filter.machineId !== undefined ? { id: filter.machineId } : {}),
      ...(filter.ownershipType !== undefined ? { ownershipType: filter.ownershipType } : {}),
    } as Prisma.MachineWhereInput;
    const allocWhere: Prisma.MachineAllocationWhereInput = {
      companyId,
      machine: machineScope,
      ...(filter.machineryDepartmentId !== undefined
        ? { machineryDepartmentId: filter.machineryDepartmentId }
        : {}),
      ...(filter.operatorEmployeeId !== undefined
        ? { operatorEmployeeId: filter.operatorEmployeeId }
        : {}),
    };
    if (this.isEmpty(scope)) {
      return {
        generatedAt: now.toISOString(),
        period: {
          from: period.from.toISOString(),
          to: period.to.toISOString(),
          basis: 'POSTED' as const,
        },
        coverage: this.coverageInfo(scope),
        requests: {
          submittedInPeriod: 0,
          submittedByCurrentStatus: {},
          decidedInPeriod: {},
          currentQueues: {
            pendingReview: 0,
            onHold: 0,
            clarificationRequired: 0,
            alternativeProposed: 0,
          },
        },
        allocations: {
          upcomingReserved: 0,
          activeJobs: 0,
          overdueCustody: 0,
          pendingExtensionDecisions: 0,
          missingPreWorkReports: 0,
          completionPendingSubmission: 0,
          awaitingRequesterReview: 0,
          completionReturnedOrDisputed: 0,
        },
        hours: {
          bookedMinutes: 0,
          recordedWorkMinutes: 0,
          provisionalWorkMinutes: 0,
          engineHours: 0,
          engineHoursAllocations: 0,
        },
        utilization: {
          available: false,
          reason: 'ELIGIBLE_OPERATING_TIME_NOT_CONFIGURED',
        },
        recentCompleted: [] as unknown[],
      };
    }

    const [
      submitted,
      decidedEvents,
      currentQueues,
      upcomingAllocations,
      activeJobs,
      overdueCustody,
      pendingAdjustments,
      reportQueueRows,
      recentCompleted,
      periodAllocations,
    ] = await Promise.all([
      // Requests SUBMITTED during the period — submittedAt basis.
      this.prisma.machineRequest.groupBy({
        by: ['status'],
        where: { ...requestWhere, submittedAt: { gte: period.from, lt: period.to } },
        _count: { _all: true },
      }),
      // Decisions during the period — append-only event-time basis (the
      // request row has no decision timestamp column).
      this.prisma.machineRequestEvent.groupBy({
        by: ['action'],
        where: {
          companyId,
          request: {
            ...siteW,
            ...(filter.projectId !== undefined ? { projectId: filter.projectId } : {}),
            ...(filter.machineryDepartmentId !== undefined
              ? { machineryDepartmentId: filter.machineryDepartmentId }
              : {}),
          },
          action: { in: ['ACCEPTED', 'REJECTED', 'CANCELLED', 'EXPIRED'] },
          createdAt: { gte: period.from, lt: period.to },
        },
        _count: { _all: true },
      }),
      // Current queues — live snapshot, period-independent.
      this.prisma.machineRequest.groupBy({
        by: ['status'],
        where: {
          ...requestWhere,
          status: {
            in: [
              'SUBMITTED',
              'UNDER_REVIEW',
              'ON_HOLD',
              'CLARIFICATION_REQUIRED',
              'ALTERNATIVE_PROPOSED',
            ],
          },
        },
        _count: { _all: true },
      }),
      this.prisma.machineAllocation.count({
        where: { ...allocWhere, status: 'RESERVED', effectiveStartAt: { gt: now } },
      }),
      this.prisma.machineAllocation.count({
        where: { ...allocWhere, status: { in: ['HANDED_OVER', 'IN_USE'] } },
      }),
      this.prisma.machineAllocation.count({
        where: {
          ...allocWhere,
          status: { in: ['HANDED_OVER', 'IN_USE'] },
          effectiveEndAt: { lt: now },
          returnConfirmedAt: null,
        },
      }),
      this.prisma.machineAllocationAdjustment.count({
        where: { companyId, status: 'PENDING', allocation: allocWhere },
      }),
      // Report/custody evidence queues, live.
      this.prisma.machineAllocation.findMany({
        where: {
          ...allocWhere,
          OR: [
            {
              workStartedAt: { not: null },
              workReportRequired: true,
              workReports: { none: { kind: 'PRE_WORK', status: 'SUBMITTED' } },
            },
            {
              workFinishedAt: { not: null },
              workReportRequired: true,
              workReports: { none: { kind: 'COMPLETION', status: 'SUBMITTED' } },
            },
            { completionReviewStatus: 'PENDING_REVIEW' },
            { completionReviewStatus: { in: ['RETURNED', 'DISPUTED'] } },
          ],
        },
        select: {
          id: true,
          workStartedAt: true,
          workFinishedAt: true,
          completionReviewStatus: true,
          workReportRequired: true,
        },
      }),
      this.prisma.machineAllocation.findMany({
        where: { ...allocWhere, status: 'COMPLETED' },
        orderBy: [{ actualReleaseAt: 'desc' }, { id: 'desc' }],
        take: 10,
        select: {
          id: true,
          code: true,
          machineId: true,
          actualReleaseAt: true,
          workReports: {
            where: { kind: 'COMPLETION' },
            orderBy: { updatedAt: 'desc' },
            take: 1,
            select: { id: true, status: true },
          },
        },
      }),
      // Every allocation whose reserved or worked window touches the period —
      // the basis for booked/recorded hour totals.
      this.prisma.machineAllocation.findMany({
        where: {
          ...allocWhere,
          OR: [
            { reservedStartAt: { lt: period.to }, reservedEndAt: { gt: period.from } },
            { workStartedAt: { not: null, lt: period.to } },
          ],
        },
        select: ALLOCATION_COLS,
      }),
    ]);

    const submittedByStatus: Record<string, number> = {};
    for (const r of submitted) submittedByStatus[r.status] = r._count._all;
    const decidedInPeriod: Record<string, number> = {};
    for (const r of decidedEvents) {
      const key = r.action.toLowerCase();
      decidedInPeriod[key] = (decidedInPeriod[key] ?? 0) + r._count._all;
    }
    const queueByStatus: Record<string, number> = {};
    for (const r of currentQueues) queueByStatus[r.status] = r._count._all;

    let missingPreWork = 0;
    let completionPendingSubmission = 0;
    let awaitingRequesterReview = 0;
    let completionReturnedOrDisputed = 0;
    for (const a of reportQueueRows) {
      if (a.completionReviewStatus === 'PENDING_REVIEW') awaitingRequesterReview += 1;
      else if (a.completionReviewStatus === 'RETURNED' || a.completionReviewStatus === 'DISPUTED')
        completionReturnedOrDisputed += 1;
      else if (a.workFinishedAt !== null) completionPendingSubmission += 1;
      else missingPreWork += 1;
    }

    // Hours — booked (reserved window ∩ period), recorded (work ∩ period,
    // finished), provisional (work ∩ period, still running). Overlapping
    // allocations on the same machine are impossible by exclusion constraint.
    let bookedMinutes = 0;
    let recordedMinutes = 0;
    let provisionalMinutes = 0;
    for (const a of periodAllocations) {
      bookedMinutes += Math.max(
        0,
        Math.round(
          (Math.min(a.reservedEndAt.getTime(), period.to.getTime()) -
            Math.max(a.reservedStartAt.getTime(), period.from.getTime())) /
            60000,
        ),
      );
      if (a.workStartedAt !== null) {
        const workEnd = (a.workFinishedAt ?? now).getTime();
        const minutes = Math.max(
          0,
          Math.round(
            (Math.min(workEnd, period.to.getTime()) -
              Math.max(a.workStartedAt.getTime(), period.from.getTime())) /
              60000,
          ),
        );
        if (a.workFinishedAt === null) provisionalMinutes += minutes;
        else recordedMinutes += minutes;
      }
    }

    // Engine-hour deltas over the period — earliest→latest submitted meter.
    const allocIds = periodAllocations.map((a) => a.id);
    const meterRevisions =
      allocIds.length === 0
        ? []
        : await this.prisma.machineAllocationWorkReportRevision.findMany({
            where: {
              companyId,
              report: { allocationId: { in: allocIds }, status: 'SUBMITTED' },
              hourMeterReading: { not: null },
            },
            select: {
              report: { select: { allocationId: true } },
              hourMeterReading: true,
              revision: true,
            },
          });
    const minMeter = new Map<string, number>();
    const maxMeter = new Map<string, number>();
    for (const r of meterRevisions) {
      const aid = r.report.allocationId;
      const v = Number(r.hourMeterReading);
      const lo = minMeter.get(aid);
      const hi = maxMeter.get(aid);
      if (lo === undefined || v < lo) minMeter.set(aid, v);
      if (hi === undefined || v > hi) maxMeter.set(aid, v);
    }
    let engineHours = 0;
    let engineHoursAllocations = 0;
    for (const aid of allocIds) {
      const lo = minMeter.get(aid);
      const hi = maxMeter.get(aid);
      if (lo !== undefined && hi !== undefined && hi > lo) {
        engineHours += hi - lo;
        engineHoursAllocations += 1;
      }
    }

    return {
      generatedAt: now.toISOString(),
      period: {
        from: period.from.toISOString(),
        to: period.to.toISOString(),
        basis: 'POSTED' as const,
      },
      coverage: this.coverageInfo(scope),
      requests: {
        submittedInPeriod: Object.values(submittedByStatus).reduce((a, b) => a + b, 0),
        submittedByCurrentStatus: submittedByStatus,
        decidedInPeriod,
        currentQueues: {
          pendingReview: (queueByStatus.SUBMITTED ?? 0) + (queueByStatus.UNDER_REVIEW ?? 0),
          onHold: queueByStatus.ON_HOLD ?? 0,
          clarificationRequired: queueByStatus.CLARIFICATION_REQUIRED ?? 0,
          alternativeProposed: queueByStatus.ALTERNATIVE_PROPOSED ?? 0,
        },
      },
      allocations: {
        upcomingReserved: upcomingAllocations,
        activeJobs,
        overdueCustody,
        pendingExtensionDecisions: pendingAdjustments,
        missingPreWorkReports: missingPreWork,
        completionPendingSubmission,
        awaitingRequesterReview,
        completionReturnedOrDisputed,
      },
      hours: {
        bookedMinutes,
        recordedWorkMinutes: recordedMinutes,
        provisionalWorkMinutes: provisionalMinutes,
        engineHours: Math.round(engineHours * 100) / 100,
        engineHoursAllocations,
      },
      utilization: {
        available: false,
        reason: 'ELIGIBLE_OPERATING_TIME_NOT_CONFIGURED',
        detail:
          'Booking settings carry no per-machine operating-hours configuration, so no honest denominator exists. Numerator would be recordedWorkMinutes; a denominator requires configured eligible operating time.',
      },
      recentCompleted: recentCompleted.map((a) => ({
        allocationId: a.id,
        code: a.code,
        machineId: a.machineId,
        releasedAt: a.actualReleaseAt?.toISOString() ?? null,
        completionReportId: a.workReports[0]?.id ?? null,
      })),
      drilldowns: {
        requests: '/api/v1/machinery-requests',
        allocations: '/api/v1/machinery-allocations',
      },
    };
  }

  // ------------------------------------------------------------------
  // GET /operators — scoped operator activity. Needs MACHINERY_OPERATOR_VIEW.
  // ------------------------------------------------------------------
  private async operatorAccess(actor: ActorContext, companyId: string) {
    const depts = await this.prisma.department.findMany({
      where: { companyId, status: 'ACTIVE' },
      select: { id: true },
    });
    const covered = await this.ops.departmentsWhereOperationEffective(
      actor,
      companyId,
      OP_OPERATOR_VIEW,
      depts.map((d) => d.id),
    );
    return covered.size > 0
      ? ({ available: true } as const)
      : ({
          available: false,
          reason: 'OPERATOR_VIEW_NOT_EFFECTIVE',
          detail:
            'No department grants MACHINERY_OPERATOR_VIEW effectively to this caller — operator activity is restricted, not zero.',
        } as const);
  }

  async operators(actor: ActorContext, companyId: string, filter: DashboardFilter) {
    const now = new Date();
    const period = this.requirePeriod(filter);
    const scope = await this.scopeFor(actor, companyId, filter);
    const access = await this.operatorAccess(actor, companyId);
    if (!access.available) {
      return {
        generatedAt: now.toISOString(),
        available: false,
        reason: access.reason,
        coverage: this.coverageInfo(scope),
      };
    }
    const empty = this.isEmpty(scope);
    const siteSet = scope.siteIds;
    const machineW = this.machineSiteWhere(scope) as Prisma.MachineWhereInput;

    // Scoped operator set: open engagements at covered sites UNION employees
    // appearing in covered-site allocation timelines inside the period.
    const [engagements, allocations] = empty
      ? [[], []]
      : await Promise.all([
          this.prisma.machineOperatorEngagement.findMany({
            where: {
              companyId,
              status: 'OPEN',
              ...(siteSet === null ? {} : { siteId: { in: [...siteSet] } }),
            },
            select: { employeeId: true, siteId: true, sourceKind: true, profileId: true },
          }),
          this.prisma.machineAllocation.findMany({
            where: {
              companyId,
              machine: machineW,
              OR: [
                { reservedStartAt: { lt: period.to }, reservedEndAt: { gt: period.from } },
                { workStartedAt: { not: null, lt: period.to } },
              ],
            },
            select: ALLOCATION_COLS,
          }),
        ]);
    const allocIds = allocations.map((a) => a.id);
    const events =
      allocIds.length === 0
        ? []
        : await this.prisma.machineAllocationEvent.findMany({
            where: {
              companyId,
              allocationId: { in: allocIds },
              action: {
                in: [
                  'OPERATOR_ASSIGNED',
                  'OPERATOR_REASSIGNED',
                  'OPERATOR_UNASSIGNED',
                  'OPERATOR_CHANGED',
                ],
              },
            },
            select: { allocationId: true, action: true, payloadJson: true, createdAt: true },
            orderBy: { createdAt: 'asc' },
          });
    const eventsBy = new Map<string, typeof events>();
    for (const e of events) {
      const list = eventsBy.get(e.allocationId) ?? [];
      list.push(e);
      eventsBy.set(e.allocationId, list);
    }

    const minutesByEmployee = new Map<
      string,
      { recorded: number; provisional: number; allocations: Set<string>; incomplete: boolean }
    >();
    const conflictSet = new Set<string>();
    for (const a of allocations) {
      const { splits, conflicts } = recordedWorkByOperator(
        a,
        eventsBy.get(a.id) ?? [],
        period,
        now,
      );
      for (const c of conflicts) conflictSet.add(c);
      for (const s of splits) {
        const acc = minutesByEmployee.get(s.employeeId) ?? {
          recorded: 0,
          provisional: 0,
          allocations: new Set<string>(),
          incomplete: false,
        };
        acc.recorded += s.recordedMinutes;
        acc.provisional += s.provisionalMinutes;
        if (
          s.recordedMinutes > 0 ||
          s.provisionalMinutes > 0 ||
          a.operatorEmployeeId === s.employeeId
        )
          acc.allocations.add(a.id);
        if (s.evidenceIncomplete) acc.incomplete = true;
        minutesByEmployee.set(s.employeeId, acc);
      }
    }
    const assignedEmployeeIds = new Set(minutesByEmployee.keys());
    const scopedEmployeeIds = new Set<string>([
      ...engagements.map((e) => e.employeeId),
      ...assignedEmployeeIds,
    ]);
    if (
      filter.operatorEmployeeId !== undefined &&
      !scopedEmployeeIds.has(filter.operatorEmployeeId)
    ) {
      return {
        generatedAt: now.toISOString(),
        available: true,
        coverage: this.coverageInfo(scope),
        period: { from: period.from.toISOString(), to: period.to.toISOString() },
        summary: {
          operatorsInScope: 0,
          eligible: 0,
          siteSuspended: 0,
          workingInPeriod: 0,
          assignedInPeriod: 0,
          competencyEvidenceGaps: { pendingReview: 0, expiringSoon: 0 },
        },
        items: [] as unknown[],
        nextCursor: null,
      };
    }
    const wantedIds =
      filter.operatorEmployeeId !== undefined
        ? [filter.operatorEmployeeId]
        : [...scopedEmployeeIds];

    const [employees, profiles, suspensions, competencyGaps, sites] =
      wantedIds.length === 0 && engagements.length === 0
        ? [[], [], [], [], []]
        : await Promise.all([
            wantedIds.length === 0
              ? []
              : this.prisma.employee.findMany({
                  where: { companyId, id: { in: wantedIds } },
                  select: { id: true, employeeCode: true, displayName: true, workerClass: true },
                }),
            wantedIds.length === 0
              ? []
              : this.prisma.machineOperatorProfile.findMany({
                  where: { companyId, employeeId: { in: wantedIds } },
                  select: { employeeId: true, eligibility: true },
                }),
            wantedIds.length === 0
              ? []
              : this.prisma.machineOperatorSiteSuspension.findMany({
                  where: {
                    companyId,
                    employeeId: { in: wantedIds },
                    status: 'ACTIVE',
                    ...(siteSet === null ? {} : { siteId: { in: [...siteSet] } }),
                  },
                  select: { employeeId: true, siteId: true },
                }),
            wantedIds.length === 0
              ? []
              : this.prisma.machineCompetencyApplicability.findMany({
                  where: {
                    companyId,
                    employeeId: { in: wantedIds },
                    OR: [
                      { status: 'PENDING_REVIEW' },
                      {
                        status: 'APPROVED',
                        validUntil: { lt: new Date(now.getTime() + 30 * 86400000) },
                      },
                    ],
                  },
                  select: { employeeId: true, status: true, validUntil: true },
                }),
            engagements.length === 0
              ? []
              : this.prisma.site.findMany({
                  where: {
                    companyId,
                    id: { in: [...new Set(engagements.map((e) => e.siteId))] },
                  },
                  select: { id: true, code: true, name: true },
                }),
          ]);
    const employeeBy = new Map(employees.map((e) => [e.id, e]));
    const profileBy = new Map(profiles.map((p) => [p.employeeId, p]));
    const suspendedIds = new Set(suspensions.map((s) => s.employeeId));
    const siteBy = new Map(sites.map((s) => [s.id, s]));
    const engagementBy = new Map(engagements.map((e) => [e.employeeId, e]));

    let eligible = 0;
    for (const id of wantedIds) {
      if ((profileBy.get(id)?.eligibility ?? null) === 'ACTIVE') eligible += 1;
    }
    const pendingReview = competencyGaps.filter((g) => g.status === 'PENDING_REVIEW').length;
    const expiringSoon = competencyGaps.filter(
      (g) => g.status === 'APPROVED' && g.validUntil !== null,
    ).length;

    const rows = wantedIds
      .filter((id) => employeeBy.has(id) || profileBy.has(id))
      .map((id) => {
        const m = minutesByEmployee.get(id);
        const eng = engagementBy.get(id);
        return {
          employeeId: id,
          employee: employeeBy.get(id) ?? null,
          eligibility: profileBy.get(id)?.eligibility ?? null,
          siteSuspended: suspendedIds.has(id),
          engagement:
            eng !== undefined
              ? { sourceKind: eng.sourceKind, site: siteBy.get(eng.siteId) ?? null }
              : null,
          recordedWorkMinutes: m?.recorded ?? 0,
          provisionalWorkMinutes: m?.provisional ?? 0,
          allocationCount: m?.allocations.size ?? 0,
          evidenceIncomplete: m?.incomplete ?? false,
        };
      })
      .sort((a, b) => a.employeeId.localeCompare(b.employeeId));

    const limit = Math.min(filter.limit ?? 50, 200);
    const afterId = filter.cursor !== undefined ? decodeIdCursor(filter.cursor) : null;
    const paged = afterId === null ? rows : rows.filter((r) => r.employeeId > afterId);
    const items = paged.slice(0, limit);
    const last = items[items.length - 1];

    return {
      generatedAt: now.toISOString(),
      available: true,
      coverage: this.coverageInfo(scope),
      period: {
        from: period.from.toISOString(),
        to: period.to.toISOString(),
        basis: 'RECORDED_WORK_WINDOW' as const,
      },
      summary: {
        operatorsInScope: wantedIds.length,
        eligible,
        siteSuspended: suspendedIds.size,
        workingInPeriod: rows.filter(
          (r) => r.recordedWorkMinutes > 0 || r.provisionalWorkMinutes > 0,
        ).length,
        assignedInPeriod: assignedEmployeeIds.size,
        competencyEvidenceGaps: { pendingReview, expiringSoon },
      },
      conflicts: [...conflictSet],
      items,
      nextCursor:
        paged.length > limit && last !== undefined ? encodeIdCursor(last.employeeId) : null,
      drilldowns: {
        workHistory: '/api/v1/machinery-operators/{employeeId}/work-history',
        workSummary: '/api/v1/machinery-operators/{employeeId}/work-summary',
        list: '/api/v1/machinery-operators',
      },
    };
  }

  // ------------------------------------------------------------------
  // GET /inspections — compliance snapshot.
  // ------------------------------------------------------------------
  async inspections(actor: ActorContext, companyId: string, filter: DashboardFilter) {
    const now = new Date();
    const scope = await this.scopeFor(actor, companyId, filter);
    const dueWithin = new Date(now.getTime() + (filter.dueWithinDays ?? 30) * 86400000);
    const machineW = {
      ...this.machineSiteWhere(scope),
      ...(filter.categoryId !== undefined ? { categoryId: filter.categoryId } : {}),
      ...(filter.machineId !== undefined ? { id: filter.machineId } : {}),
    } as Prisma.MachineWhereInput;
    const deptW =
      filter.machineryDepartmentId !== undefined
        ? { departmentId: filter.machineryDepartmentId }
        : {};
    const OPEN_TASK = ['OPEN', 'ASSIGNED', 'IN_PROGRESS'] as const;

    if (this.isEmpty(scope)) {
      return {
        generatedAt: now.toISOString(),
        coverage: this.coverageInfo(scope),
        dueWithinDays: filter.dueWithinDays ?? 30,
        tasks: {
          open: 0,
          byStatus: {},
          overdue: 0,
          departmentPool: 0,
          escalatedUnassigned: 0,
          configurationGaps: 0,
        },
        reports: { inProgress: 0, submittedAwaitingReview: 0, returnedForCorrection: 0 },
        defects: { open: 0, bySeverity: {} },
        safetyHolds: { active: 0, provisional: 0, pendingRelease: 0 },
        externalExaminations: { dueSoon: 0, expired: 0 },
        maintenance: { openEpisodes: 0, byStatus: {}, pendingReturnToService: 0 },
        documents: { expired: 0, expiringSoon: 0 },
      };
    }

    const [
      tasksByStatus,
      overdueTasks,
      deptPool,
      escalated,
      configGaps,
      reportsByStatus,
      defectsBySeverity,
      holds,
      pendingReleases,
      examsDue,
      examsExpired,
      episodes,
      rtsPending,
      docsExpired,
      docsExpiring,
    ] = await Promise.all([
      this.prisma.machineInspectionTask.groupBy({
        by: ['status'],
        where: {
          companyId,
          machine: machineW,
          ...deptW,
          status: { in: [...OPEN_TASK, 'AWAITING_REVIEW', 'ESCALATED_UNASSIGNED'] },
        },
        _count: { _all: true },
      }),
      this.prisma.machineInspectionTask.count({
        where: {
          companyId,
          machine: machineW,
          ...deptW,
          status: { in: [...OPEN_TASK] },
          deadlineAt: { lt: now },
        },
      }),
      // Department pool — no performing department AND no active members.
      this.prisma.machineInspectionTask.count({
        where: {
          companyId,
          machine: machineW,
          ...deptW,
          status: 'OPEN',
          assignedDepartmentId: null,
          members: { none: { active: true } },
        },
      }),
      this.prisma.machineInspectionTask.count({
        where: { companyId, machine: machineW, ...deptW, status: 'ESCALATED_UNASSIGNED' },
      }),
      this.prisma.machineInspectionTask.count({
        where: {
          companyId,
          machine: machineW,
          ...deptW,
          status: { in: [...OPEN_TASK] },
          configurationGap: { not: null },
        },
      }),
      this.prisma.machineHealthReport.groupBy({
        by: ['status'],
        where: {
          companyId,
          machine: machineW,
          status: { in: ['IN_PROGRESS', 'SUBMITTED', 'RETURNED'] },
        },
        _count: { _all: true },
      }),
      this.prisma.machineDamageReport.groupBy({
        by: ['severity'],
        where: { companyId, machine: machineW, status: 'OPEN' },
        _count: { _all: true },
      }),
      this.prisma.machineSafetyHold.groupBy({
        by: ['provisional'],
        where: { companyId, machine: machineW, status: 'ACTIVE' },
        _count: { _all: true },
      }),
      this.prisma.machineHoldReleaseRequest.count({
        where: { companyId, status: 'PENDING', hold: { machine: machineW } },
      }),
      this.prisma.machineExternalExamination.count({
        where: {
          companyId,
          machine: machineW,
          nextDueAt: { not: null, lte: dueWithin, gt: now },
        },
      }),
      this.prisma.machineExternalExamination.count({
        where: {
          companyId,
          machine: machineW,
          OR: [{ nextDueAt: { not: null, lte: now } }, { expiryAt: { not: null, lte: now } }],
        },
      }),
      this.prisma.machineMaintenanceEpisode.groupBy({
        by: ['status'],
        where: { companyId, machine: machineW, status: { not: 'CLOSED' } },
        _count: { _all: true },
      }),
      this.prisma.machineReturnToServiceRequest.count({
        where: { companyId, status: 'PENDING', machine: machineW },
      }),
      this.prisma.machineDocument.count({
        where: {
          companyId,
          machine: machineW,
          verificationStatus: 'VERIFIED',
          expiryDate: { not: null, lt: now },
        },
      }),
      this.prisma.machineDocument.count({
        where: {
          companyId,
          machine: machineW,
          verificationStatus: 'VERIFIED',
          expiryDate: { gte: now, lt: dueWithin },
        },
      }),
    ]);

    const taskBy: Record<string, number> = {};
    for (const t of tasksByStatus as { status: string; _count: { _all: number } }[])
      taskBy[t.status] = t._count._all;
    const reportBy: Record<string, number> = {};
    for (const r of reportsByStatus) reportBy[r.status] = r._count._all;
    const severityBy: Record<string, number> = {};
    for (const d of defectsBySeverity) severityBy[d.severity] = d._count._all;
    const episodeBy: Record<string, number> = {};
    for (const e of episodes) episodeBy[e.status] = e._count._all;
    let activeHolds = 0;
    let provisionalHolds = 0;
    for (const h of holds) {
      activeHolds += h._count._all;
      if (h.provisional) provisionalHolds += h._count._all;
    }

    return {
      generatedAt: now.toISOString(),
      snapshot: 'LIVE' as const,
      coverage: this.coverageInfo(scope),
      dueWithinDays: filter.dueWithinDays ?? 30,
      tasks: {
        open: (taskBy.OPEN ?? 0) + (taskBy.ASSIGNED ?? 0) + (taskBy.IN_PROGRESS ?? 0),
        byStatus: taskBy,
        overdue: overdueTasks,
        departmentPool: deptPool,
        escalatedUnassigned: escalated,
        configurationGaps: configGaps,
      },
      reports: {
        inProgress: reportBy.IN_PROGRESS ?? 0,
        submittedAwaitingReview: reportBy.SUBMITTED ?? 0,
        returnedForCorrection: reportBy.RETURNED ?? 0,
      },
      defects: {
        open: Object.values(severityBy).reduce((a, b) => a + b, 0),
        bySeverity: severityBy,
      },
      safetyHolds: {
        active: activeHolds,
        provisional: provisionalHolds,
        pendingRelease: pendingReleases,
      },
      externalExaminations: { dueSoon: examsDue, expired: examsExpired },
      maintenance: {
        openEpisodes: Object.values(episodeBy).reduce((a, b) => a + b, 0),
        byStatus: episodeBy,
        pendingReturnToService: rtsPending,
      },
      documents: { expired: docsExpired, expiringSoon: docsExpiring },
      drilldowns: {
        tasks: '/api/v1/machinery-inspections/tasks',
        reports: '/api/v1/machinery-inspections/reports',
      },
    };
  }

  // ------------------------------------------------------------------
  // GET /fuel — independently gated diesel/fuel summary.
  // ------------------------------------------------------------------
  private async fuelAccess(actor: ActorContext, companyId: string) {
    const depts = await this.prisma.department.findMany({
      where: { companyId, status: 'ACTIVE' },
      select: { id: true },
    });
    const deptIds = depts.map((d) => d.id);
    const [readDepts, costDepts] = await Promise.all([
      this.ops.departmentsWhereOperationEffective(actor, companyId, OP_FUEL_LEDGER_VIEW, deptIds),
      this.ops.departmentsWhereOperationEffective(
        actor,
        companyId,
        OP_FUEL_VARIANCE_REVIEW,
        deptIds,
      ),
    ]);
    return {
      available: readDepts.size > 0,
      reason: readDepts.size > 0 ? undefined : 'FUEL_LEDGER_VIEW_NOT_EFFECTIVE',
      readDepts,
      costDepts,
      costsAuthorized: costDepts.size > 0,
    };
  }

  async fuel(actor: ActorContext, companyId: string, filter: DashboardFilter) {
    const now = new Date();
    const period = this.requirePeriod(filter);
    const scope = await this.scopeFor(actor, companyId, filter);
    const access = await this.fuelAccess(actor, companyId);
    if (!access.available) {
      return {
        generatedAt: now.toISOString(),
        available: false,
        reason: access.reason,
        detail:
          'No department grants MACHINERY_FUEL_LEDGER_VIEW effectively — fuel data is restricted, not zero.',
        coverage: this.coverageInfo(scope),
      };
    }
    const siteSet = scope.siteIds;
    const siteW = siteSet === null ? {} : { siteId: { in: [...siteSet] } };

    const storages = this.isEmpty(scope)
      ? []
      : await this.prisma.machineFuelStorage.findMany({
          where: {
            companyId,
            active: true,
            departmentId: { in: [...(access.readDepts ?? [])] },
            ...siteW,
            ...(filter.machineryDepartmentId !== undefined
              ? { departmentId: filter.machineryDepartmentId }
              : {}),
          },
          select: {
            id: true,
            code: true,
            name: true,
            siteId: true,
            departmentId: true,
            postedBalanceLitres: true,
            initializedAt: true,
            lowStockThresholdLitres: true,
          },
        });
    const storageIds = storages.map((s) => s.id);
    const costStorageIds = storages
      .filter((s) => access.costDepts?.has(s.departmentId))
      .map((s) => s.id);
    const costsAuthorized = costStorageIds.length > 0;

    if (storages.length === 0) {
      return {
        generatedAt: now.toISOString(),
        available: true,
        coverage: this.coverageInfo(scope),
        period: {
          from: period.from.toISOString(),
          to: period.to.toISOString(),
          basis: 'POSTED' as const,
        },
        storages: [] as unknown[],
        stock: { storages: 0, postedLitres: 0, lowStock: 0, uninitialized: 0 },
        flows: {
          openingLitres: 0,
          inflowsLitres: 0,
          outflowsLitres: 0,
          closingLitres: 0,
          byEntryType: {},
        },
        inTransit: { transfers: 0, litres: 0, disputed: 0 },
        requests: { pendingApproval: 0, approvedUnissuedLitres: 0 },
        issues: { unacknowledged: 0, disputed: 0 },
        reconciliation: { open: 0, retrying: 0 },
        machineWiseIssuedLitres: [] as unknown[],
        consumption: { byMethod: {}, unknownCycles: 0 },
        recompute: { pending: 0, dead: 0 },
        costs: access.costsAuthorized
          ? { available: true, receiptsInr: 0, receiptsMissingPrice: 0 }
          : {
              available: false,
              reason: 'FUEL_VARIANCE_REVIEW_NOT_EFFECTIVE',
              detail:
                'Quantities are visible; INR cost data requires MACHINERY_FUEL_VARIANCE_REVIEW — hidden, not zero.',
            },
      };
    }

    const [
      openingMaxSeq,
      closingMaxSeq,
      flows,
      transfers,
      fuelRequests,
      unacked,
      disputedIssues,
      recon,
      machineIssues,
      cycles,
      recompute,
      receipts,
    ] = await Promise.all([
      // Opening balance per storage: max postingSeq POSTED before `from`.
      this.prisma.machineFuelLedgerEntry.groupBy({
        by: ['storageId'],
        where: {
          companyId,
          storageId: { in: storageIds },
          postedAt: { lt: period.from },
        },
        _max: { postingSeq: true },
      }),
      this.prisma.machineFuelLedgerEntry.groupBy({
        by: ['storageId'],
        where: {
          companyId,
          storageId: { in: storageIds },
          postedAt: { lte: period.to },
        },
        _max: { postingSeq: true },
      }),
      this.prisma.machineFuelLedgerEntry.groupBy({
        by: ['entryType'],
        where: {
          companyId,
          storageId: { in: storageIds },
          postedAt: { gte: period.from, lt: period.to },
        },
        _sum: { quantityInLitres: true, quantityOutLitres: true },
        _count: { _all: true },
      }),
      this.prisma.machineFuelTransfer.findMany({
        where: {
          companyId,
          status: { in: ['IN_TRANSIT', 'DISPUTED'] },
          // Transfers have no storage relation — both endpoint sites are
          // scalar columns; either side inside coverage counts.
          ...(siteSet === null
            ? {}
            : {
                OR: [{ siteId: { in: [...siteSet] } }, { destinationSiteId: { in: [...siteSet] } }],
              }),
        },
        select: {
          status: true,
          dispatchedQuantityLitres: true,
          totalReceivedLitres: true,
          totalReturnedLitres: true,
        },
      }),
      this.prisma.machineFuelRequest.findMany({
        where: {
          companyId,
          status: { in: ['SUBMITTED', 'APPROVED', 'PARTIALLY_APPROVED'] },
          ...siteW,
          ...(filter.machineId !== undefined ? { machineId: filter.machineId } : {}),
        },
        select: { status: true, approvedQuantityLitres: true, issuedQuantityLitres: true },
      }),
      this.prisma.machineFuelIssue.count({
        where: {
          companyId,
          status: 'POSTED',
          acknowledgement: 'PENDING',
          storageId: { in: storageIds },
        },
      }),
      this.prisma.machineFuelIssue.count({
        where: {
          companyId,
          acknowledgement: 'DISPUTED',
          storageId: { in: storageIds },
        },
      }),
      this.prisma.machineFuelReconciliationCase.groupBy({
        by: ['status'],
        where: { companyId, ...siteW, status: { in: ['OPEN', 'RETRYING'] } },
        _count: { _all: true },
      }),
      this.prisma.machineFuelLedgerEntry.groupBy({
        by: ['machineId'],
        where: {
          companyId,
          storageId: { in: storageIds },
          entryType: 'ISSUE_MACHINE',
          postedAt: { gte: period.from, lt: period.to },
          machineId: { not: null },
        },
        _sum: { quantityOutLitres: true },
      }),
      this.prisma.machineFuelConsumptionCycle.groupBy({
        by: ['method'],
        where: {
          companyId,
          supersededById: null,
          ...siteW,
          ...(filter.machineId !== undefined ? { machineId: filter.machineId } : {}),
          cycleStartAt: { lt: period.to },
          cycleEndAt: { gte: period.from },
        },
        _count: { _all: true },
        _sum: { consumptionLitres: true, engineHours: true },
      }),
      this.prisma.machineFuelRecomputeJob.groupBy({
        by: ['status'],
        where: { companyId, status: { in: ['PENDING', 'PROCESSING', 'DEAD'] } },
        _count: { _all: true },
      }),
      costsAuthorized
        ? this.prisma.machineFuelReceipt.findMany({
            where: {
              companyId,
              storageId: { in: costStorageIds },
              deliveredAt: { gte: period.from, lt: period.to },
            },
            select: { actualQuantityLitres: true, unitPriceInr: true, totalPriceInr: true },
          })
        : Promise.resolve([]),
    ]);

    // Resolve opening/closing balances at the postingSeq boundaries.
    const seqPairs = [...openingMaxSeq, ...closingMaxSeq].flatMap((g) =>
      g._max.postingSeq === null ? [] : [{ storageId: g.storageId, postingSeq: g._max.postingSeq }],
    );
    const boundaryEntries =
      seqPairs.length === 0
        ? []
        : await this.prisma.machineFuelLedgerEntry.findMany({
            where: {
              companyId,
              OR: seqPairs.map((p) => ({ storageId: p.storageId, postingSeq: p.postingSeq })),
            },
            select: { storageId: true, postingSeq: true, balanceAfterLitres: true },
          });
    const openingBy = new Map<string, Prisma.Decimal>();
    const closingBy = new Map<string, Prisma.Decimal>();
    for (const g of openingMaxSeq) {
      const e = boundaryEntries.find(
        (x) => x.storageId === g.storageId && x.postingSeq === g._max.postingSeq,
      );
      if (e !== undefined) openingBy.set(g.storageId, e.balanceAfterLitres);
    }
    for (const g of closingMaxSeq) {
      const e = boundaryEntries.find(
        (x) => x.storageId === g.storageId && x.postingSeq === g._max.postingSeq,
      );
      if (e !== undefined) closingBy.set(g.storageId, e.balanceAfterLitres);
    }

    let totalPosted = 0;
    const storageRows = storages.map((s) => {
      const bal = dec(s.postedBalanceLitres) ?? 0;
      totalPosted += bal;
      const threshold = dec(s.lowStockThresholdLitres) ?? 0;
      return {
        storageId: s.id,
        code: s.code,
        name: s.name,
        siteId: s.siteId,
        departmentId: s.departmentId,
        postedBalanceLitres: bal,
        initialized: s.initializedAt !== null,
        lowStockThresholdLitres: threshold,
        lowStock: s.initializedAt !== null && bal < threshold,
        openingLitres: openingBy.has(s.id) ? dec(openingBy.get(s.id)) : null,
        closingLitres: closingBy.has(s.id) ? dec(closingBy.get(s.id)) : null,
      };
    });

    const flowsByType: Record<string, { inLitres: number; outLitres: number; entries: number }> =
      {};
    let inflow = 0;
    let outflow = 0;
    for (const f of flows) {
      const qin = dec(f._sum.quantityInLitres) ?? 0;
      const qout = dec(f._sum.quantityOutLitres) ?? 0;
      flowsByType[f.entryType] = {
        inLitres: qin,
        outLitres: qout,
        entries: f._count._all,
      };
      inflow += qin;
      outflow += qout;
    }
    const openingTotal = storageRows.reduce((a, s) => a + (s.openingLitres ?? 0), 0);
    const closingTotal = storageRows.reduce((a, s) => a + (s.closingLitres ?? 0), 0);

    let inTransitCount = 0;
    let inTransitLitres = 0;
    let disputedTransfers = 0;
    for (const t of transfers) {
      if (t.status === 'DISPUTED') disputedTransfers += 1;
      else {
        inTransitCount += 1;
        inTransitLitres += Math.max(
          0,
          (dec(t.dispatchedQuantityLitres) ?? 0) -
            (dec(t.totalReceivedLitres) ?? 0) -
            (dec(t.totalReturnedLitres) ?? 0),
        );
      }
    }

    let pendingApproval = 0;
    let approvedUnissued = 0;
    for (const r of fuelRequests) {
      if (r.status === 'SUBMITTED') pendingApproval += 1;
      else
        approvedUnissued += Math.max(
          0,
          (dec(r.approvedQuantityLitres) ?? 0) - (dec(r.issuedQuantityLitres) ?? 0),
        );
    }

    const reconBy: Record<string, number> = {};
    for (const r of recon) reconBy[r.status] = r._count._all;
    const consumptionByMethod: Record<
      string,
      {
        cycles: number;
        litres: number | null;
        engineHours: number | null;
        litresPerHour: number | null;
      }
    > = {};
    let unknownCycles = 0;
    for (const c of cycles as {
      method: string;
      _count: { _all: number };
      _sum: { consumptionLitres: Prisma.Decimal | null; engineHours: Prisma.Decimal | null };
    }[]) {
      const litres = dec(c._sum.consumptionLitres);
      const hours = dec(c._sum.engineHours);
      if (litres === null) unknownCycles += c._count._all;
      consumptionByMethod[c.method] = {
        cycles: c._count._all,
        litres,
        engineHours: hours,
        litresPerHour:
          litres !== null && hours !== null && hours > 0
            ? Math.round((litres / hours) * 1000) / 1000
            : null,
      };
    }
    const recomputeBy: Record<string, number> = {};
    for (const r of recompute) recomputeBy[r.status] = r._count._all;

    let receiptsInr = 0;
    let missingPrice = 0;
    for (const r of receipts) {
      const total = dec(r.totalPriceInr);
      if (total !== null) receiptsInr += total;
      else if (r.unitPriceInr === null) missingPrice += 1;
      else receiptsInr += (dec(r.actualQuantityLitres) ?? 0) * Number(r.unitPriceInr);
    }

    const machineIds = machineIssues.map((m) => m.machineId).filter((v): v is string => v !== null);
    const machineNames =
      machineIds.length === 0
        ? new Map<string, string>()
        : new Map(
            (
              await this.prisma.machine.findMany({
                where: { companyId, id: { in: machineIds } },
                select: { id: true, code: true },
              })
            ).map((m) => [m.id, m.code] as const),
          );

    return {
      generatedAt: now.toISOString(),
      available: true,
      coverage: this.coverageInfo(scope),
      period: {
        from: period.from.toISOString(),
        to: period.to.toISOString(),
        // Posted time drives the opening/closing identity — backdated
        // effectiveAt entries classify INTO their posting period.
        basis: 'POSTED' as const,
      },
      storages: storageRows,
      stock: {
        storages: storages.length,
        postedLitres: round3(totalPosted),
        lowStock: storageRows.filter((s) => s.lowStock).length,
        uninitialized: storageRows.filter((s) => !s.initialized).length,
      },
      flows: {
        openingLitres: round3(openingTotal),
        inflowsLitres: round3(inflow),
        outflowsLitres: round3(outflow),
        closingLitres: round3(closingTotal),
        byEntryType: flowsByType,
      },
      inTransit: {
        transfers: inTransitCount,
        litres: round3(inTransitLitres),
        disputed: disputedTransfers,
      },
      requests: { pendingApproval, approvedUnissuedLitres: round3(approvedUnissued) },
      issues: { unacknowledged: unacked, disputed: disputedIssues },
      reconciliation: { open: reconBy.OPEN ?? 0, retrying: reconBy.RETRYING ?? 0 },
      machineWiseIssuedLitres: machineIssues
        .map((m) => ({
          machineId: m.machineId,
          machineCode: m.machineId === null ? null : (machineNames.get(m.machineId) ?? null),
          litres: round3(dec(m._sum.quantityOutLitres) ?? 0),
        }))
        .sort((a, b) => b.litres - a.litres)
        .slice(0, 50),
      consumption: { byMethod: consumptionByMethod, unknownCycles },
      recompute: {
        pending: (recomputeBy.PENDING ?? 0) + (recomputeBy.PROCESSING ?? 0),
        dead: recomputeBy.DEAD ?? 0,
      },
      costs: costsAuthorized
        ? {
            available: true,
            receiptsInr: Math.round(receiptsInr * 100) / 100,
            receiptsMissingPrice: missingPrice,
          }
        : {
            available: false,
            reason: 'FUEL_VARIANCE_REVIEW_NOT_EFFECTIVE',
            detail:
              'Quantities are visible; INR cost data requires MACHINERY_FUEL_VARIANCE_REVIEW — hidden, not zero.',
          },
      drilldowns: {
        storages: '/api/v1/machinery-fuel/storages',
        ledger: '/api/v1/machinery-fuel/storages/{storageId}/ledger',
      },
    };
  }

  // ------------------------------------------------------------------
  // GET /action-required — merged queue, severity then due time.
  // ------------------------------------------------------------------
  async actionRequired(actor: ActorContext, companyId: string, filter: DashboardFilter) {
    const now = new Date();
    const scope = await this.scopeFor(actor, companyId, filter);
    const limit = Math.min(filter.limit ?? 50, MAX_ACTION_ITEMS);
    const offset = filter.cursor !== undefined ? decodeOffsetCursor(filter.cursor) : 0;
    const machineW = this.machineSiteWhere(scope) as Prisma.MachineWhereInput;
    const siteW = scope.siteIds === null ? {} : { siteId: { in: [...scope.siteIds] } };
    const TAKE = 50;
    const dueSoon = new Date(now.getTime() + 30 * 86400000);

    interface Item {
      kind: string;
      id: string;
      severity: 'HIGH' | 'MEDIUM' | 'LOW';
      dueAt: string | null;
      label: string;
      siteId: string | null;
      hint: { endpoint: string };
    }
    const items: Item[] = [];
    if (!this.isEmpty(scope)) {
      const [
        pendingRequests,
        adjustments,
        lateAllocs,
        missingPreWork,
        reviewPending,
        overdueTasks,
        escalatedTasks,
        releases,
        rts,
        docs,
        exams,
        storages,
        unackedIssues,
        recon,
      ] = await Promise.all([
        this.prisma.machineRequest.findMany({
          where: { companyId, ...siteW, status: { in: ['SUBMITTED', 'UNDER_REVIEW'] } },
          select: { id: true, code: true, siteId: true, requestedStartAt: true },
          orderBy: { requestedStartAt: 'asc' },
          take: TAKE,
        }),
        this.prisma.machineAllocationAdjustment.findMany({
          where: { companyId, status: 'PENDING', allocation: { machine: machineW } },
          select: {
            id: true,
            createdAt: true,
            allocation: { select: { machine: { select: { siteId: true } } } },
          },
          orderBy: { createdAt: 'asc' },
          take: TAKE,
        }),
        this.prisma.machineAllocation.findMany({
          where: {
            companyId,
            machine: machineW,
            status: { in: ['HANDED_OVER', 'IN_USE'] },
            effectiveEndAt: { lt: now },
            returnConfirmedAt: null,
          },
          select: {
            id: true,
            code: true,
            effectiveEndAt: true,
            machine: { select: { siteId: true, code: true } },
          },
          orderBy: { effectiveEndAt: 'asc' },
          take: TAKE,
        }),
        this.prisma.machineAllocation.findMany({
          where: {
            companyId,
            machine: machineW,
            workStartedAt: { not: null },
            workReportRequired: true,
            workReports: { none: { kind: 'PRE_WORK', status: 'SUBMITTED' } },
          },
          select: {
            id: true,
            code: true,
            workStartedAt: true,
            machine: { select: { siteId: true, code: true } },
          },
          take: TAKE,
        }),
        this.prisma.machineAllocation.findMany({
          where: { companyId, machine: machineW, completionReviewStatus: 'PENDING_REVIEW' },
          select: {
            id: true,
            code: true,
            returnConfirmedAt: true,
            machine: { select: { siteId: true, code: true } },
          },
          take: TAKE,
        }),
        this.prisma.machineInspectionTask.findMany({
          where: {
            companyId,
            machine: machineW,
            status: { in: ['OPEN', 'ASSIGNED', 'IN_PROGRESS'] },
            deadlineAt: { lt: now },
          },
          select: {
            id: true,
            deadlineAt: true,
            machine: { select: { siteId: true, code: true } },
          },
          orderBy: { deadlineAt: 'asc' },
          take: TAKE,
        }),
        this.prisma.machineInspectionTask.findMany({
          where: { companyId, machine: machineW, status: 'ESCALATED_UNASSIGNED' },
          select: {
            id: true,
            deadlineAt: true,
            machine: { select: { siteId: true, code: true } },
          },
          take: TAKE,
        }),
        this.prisma.machineHoldReleaseRequest.findMany({
          where: { companyId, status: 'PENDING', hold: { machine: machineW } },
          select: {
            id: true,
            createdAt: true,
            hold: { select: { machine: { select: { siteId: true, code: true } } } },
          },
          take: TAKE,
        }),
        this.prisma.machineReturnToServiceRequest.findMany({
          where: { companyId, status: 'PENDING', machine: machineW },
          select: {
            id: true,
            createdAt: true,
            machine: { select: { siteId: true, code: true } },
          },
          take: TAKE,
        }),
        this.prisma.machineDocument.findMany({
          where: {
            companyId,
            machine: machineW,
            verificationStatus: 'VERIFIED',
            expiryDate: { not: null, lt: dueSoon },
          },
          select: {
            id: true,
            expiryDate: true,
            machine: { select: { id: true, siteId: true, code: true } },
          },
          take: TAKE,
        }),
        this.prisma.machineExternalExamination.findMany({
          where: {
            companyId,
            machine: machineW,
            OR: [
              { nextDueAt: { not: null, lte: dueSoon } },
              { expiryAt: { not: null, lte: dueSoon } },
            ],
          },
          select: {
            id: true,
            nextDueAt: true,
            expiryAt: true,
            machine: { select: { id: true, siteId: true, code: true } },
          },
          take: TAKE,
        }),
        this.prisma.machineFuelStorage.findMany({
          where: { companyId, active: true, ...siteW },
          select: {
            id: true,
            code: true,
            siteId: true,
            postedBalanceLitres: true,
            lowStockThresholdLitres: true,
            initializedAt: true,
          },
          take: TAKE,
        }),
        this.prisma.machineFuelIssue.findMany({
          where: {
            companyId,
            status: 'POSTED',
            acknowledgement: 'PENDING',
            dispensedAt: { lt: new Date(now.getTime() - 24 * 3600000) },
            ...siteW,
          },
          select: { id: true, dispensedAt: true, siteId: true, issueCode: true },
          take: TAKE,
        }),
        this.prisma.machineFuelReconciliationCase.findMany({
          where: { companyId, status: { in: ['OPEN', 'RETRYING'] }, ...siteW },
          select: { id: true, status: true, createdAt: true, siteId: true },
          take: TAKE,
        }),
      ]);

      for (const r of pendingRequests)
        items.push({
          kind: 'REQUEST_REVIEW_PENDING',
          id: r.id,
          severity: 'MEDIUM',
          dueAt: r.requestedStartAt.toISOString(),
          label: `Request ${r.code} awaiting review`,
          siteId: r.siteId,
          hint: { endpoint: `/api/v1/machinery-requests/${r.id}` },
        });
      for (const a of adjustments)
        items.push({
          kind: 'ADJUSTMENT_DECISION_PENDING',
          id: a.id,
          severity: 'MEDIUM',
          dueAt: a.createdAt.toISOString(),
          label: 'Allocation adjustment awaiting decision',
          siteId: a.allocation.machine.siteId,
          hint: { endpoint: `/api/v1/machinery-allocations` },
        });
      for (const a of lateAllocs)
        items.push({
          kind: 'LATE_RETURN',
          id: a.id,
          severity: 'HIGH',
          dueAt: a.effectiveEndAt.toISOString(),
          label: `${a.machine.code} return overdue (${a.code})`,
          siteId: a.machine.siteId,
          hint: { endpoint: `/api/v1/machinery-allocations/${a.id}` },
        });
      for (const a of missingPreWork)
        items.push({
          kind: 'MISSING_PRE_WORK_REPORT',
          id: a.id,
          severity: 'MEDIUM',
          dueAt: a.workStartedAt?.toISOString() ?? null,
          label: `${a.machine.code} started without submitted pre-work report`,
          siteId: a.machine.siteId,
          hint: { endpoint: `/api/v1/machinery-allocations/${a.id}` },
        });
      for (const a of reviewPending)
        items.push({
          kind: 'COMPLETION_REVIEW_PENDING',
          id: a.id,
          severity: 'MEDIUM',
          dueAt: a.returnConfirmedAt?.toISOString() ?? null,
          label: `${a.machine.code} awaiting requester acceptance`,
          siteId: a.machine.siteId,
          hint: { endpoint: `/api/v1/machinery-allocations/${a.id}` },
        });
      for (const t of overdueTasks)
        items.push({
          kind: 'INSPECTION_OVERDUE',
          id: t.id,
          severity: 'HIGH',
          dueAt: t.deadlineAt?.toISOString() ?? null,
          label: `Inspection overdue on ${t.machine.code}`,
          siteId: t.machine.siteId,
          hint: { endpoint: `/api/v1/machinery-inspections/tasks/${t.id}` },
        });
      for (const t of escalatedTasks)
        items.push({
          kind: 'INSPECTION_ESCALATED_UNASSIGNED',
          id: t.id,
          severity: 'HIGH',
          dueAt: t.deadlineAt?.toISOString() ?? null,
          label: `Escalated inspection unassigned on ${t.machine.code}`,
          siteId: t.machine.siteId,
          hint: { endpoint: `/api/v1/machinery-inspections/tasks/${t.id}` },
        });
      for (const r of releases)
        items.push({
          kind: 'HOLD_RELEASE_PENDING',
          id: r.id,
          severity: 'HIGH',
          dueAt: r.createdAt.toISOString(),
          label: `Safety hold release pending on ${r.hold.machine.code}`,
          siteId: r.hold.machine.siteId,
          hint: { endpoint: `/api/v1/machinery-allocations` },
        });
      for (const r of rts)
        items.push({
          kind: 'RETURN_TO_SERVICE_PENDING',
          id: r.id,
          severity: 'MEDIUM',
          dueAt: r.createdAt.toISOString(),
          label: `${r.machine.code} awaiting return-to-service decision`,
          siteId: r.machine.siteId,
          hint: { endpoint: `/api/v1/machinery-allocations` },
        });
      for (const d of docs) {
        const expired = (d.expiryDate ?? dueSoon) < now;
        items.push({
          kind: expired ? 'DOCUMENT_EXPIRED' : 'DOCUMENT_EXPIRING',
          id: d.id,
          severity: expired ? 'HIGH' : 'LOW',
          dueAt: d.expiryDate?.toISOString() ?? null,
          label: `Machine document ${expired ? 'expired' : 'expiring'} on ${d.machine.code}`,
          siteId: d.machine.siteId,
          hint: { endpoint: `/api/v1/machines/${d.machine.id}` },
        });
      }
      for (const e of exams)
        items.push({
          kind: 'EXTERNAL_EXAM_DUE',
          id: e.id,
          severity: 'MEDIUM',
          dueAt: (e.nextDueAt ?? e.expiryAt)?.toISOString() ?? null,
          label: `External examination due on ${e.machine.code}`,
          siteId: e.machine.siteId,
          hint: { endpoint: `/api/v1/machines/${e.machine.id}` },
        });
      for (const s of storages) {
        if (
          s.initializedAt === null ||
          Number(s.postedBalanceLitres) >= Number(s.lowStockThresholdLitres)
        )
          continue;
        items.push({
          kind: 'FUEL_LOW_STOCK',
          id: s.id,
          severity: 'MEDIUM',
          dueAt: null,
          label: `Fuel storage ${s.code} below threshold`,
          siteId: s.siteId,
          hint: { endpoint: `/api/v1/machinery-fuel/storages/${s.id}` },
        });
      }
      for (const i of unackedIssues)
        items.push({
          kind: 'FUEL_ISSUE_UNACKNOWLEDGED',
          id: i.id,
          severity: 'LOW',
          dueAt: i.dispensedAt.toISOString(),
          label: `Fuel issue ${i.issueCode} unacknowledged`,
          siteId: i.siteId,
          hint: { endpoint: `/api/v1/machinery-fuel/issues/${i.id}` },
        });
      for (const c of recon)
        items.push({
          kind: 'FUEL_RECONCILIATION_OPEN',
          id: c.id,
          severity: 'MEDIUM',
          dueAt: c.createdAt.toISOString(),
          label: `Fuel reconciliation case ${c.status.toLowerCase()}`,
          siteId: c.siteId,
          hint: { endpoint: `/api/v1/machinery-fuel/reconciliation` },
        });
    }

    const rank = { HIGH: 0, MEDIUM: 1, LOW: 2 } as const;
    items.sort((a, b) => {
      const d = rank[a.severity] - rank[b.severity];
      if (d !== 0) return d;
      return (a.dueAt ?? '9999').localeCompare(b.dueAt ?? '9999');
    });
    const page = items.slice(offset, offset + limit);
    return {
      generatedAt: now.toISOString(),
      snapshot: 'LIVE' as const,
      coverage: this.coverageInfo(scope),
      items: page,
      nextCursor: offset + limit < items.length ? encodeOffsetCursor(offset + limit) : null,
    };
  }

  // ------------------------------------------------------------------
  // GET /activity — recent machinery event streams, merged desc.
  // ------------------------------------------------------------------
  async activity(actor: ActorContext, companyId: string, filter: DashboardFilter) {
    const now = new Date();
    const scope = await this.scopeFor(actor, companyId, filter);
    const limit = Math.min(filter.limit ?? 50, 100);
    const cursor = filter.cursor !== undefined ? decodeTimeCursor(filter.cursor) : null;
    const machineW = this.machineSiteWhere(scope) as Prisma.MachineWhereInput;
    const cursorW = cursor === null ? {} : { createdAt: { lt: cursor.createdAt } };

    const [machineEvents, allocEvents, taskEvents] = this.isEmpty(scope)
      ? [[], [], []]
      : await Promise.all([
          this.prisma.machineEvent.findMany({
            where: { companyId, machine: machineW, ...cursorW },
            select: {
              id: true,
              machineId: true,
              type: true,
              actorPrincipalId: true,
              createdAt: true,
              machine: { select: { code: true, siteId: true } },
            },
            orderBy: { createdAt: 'desc' },
            take: limit + 1,
          }),
          this.prisma.machineAllocationEvent.findMany({
            where: { companyId, allocation: { machine: machineW }, ...cursorW },
            select: {
              id: true,
              allocationId: true,
              action: true,
              actorPrincipalId: true,
              createdAt: true,
              allocation: {
                select: { code: true, machine: { select: { code: true, siteId: true } } },
              },
            },
            orderBy: { createdAt: 'desc' },
            take: limit + 1,
          }),
          this.prisma.machineInspectionTaskEvent.findMany({
            where: { companyId, task: { machine: machineW }, ...cursorW },
            select: {
              id: true,
              taskId: true,
              type: true,
              actorPrincipalId: true,
              createdAt: true,
              task: { select: { machine: { select: { code: true, siteId: true } } } },
            },
            orderBy: { createdAt: 'desc' },
            take: limit + 1,
          }),
        ]);

    const merged = [
      ...machineEvents.map((e) => ({
        at: e.createdAt,
        id: e.id,
        kind: 'MACHINE' as const,
        action: e.type,
        actorPrincipalId: e.actorPrincipalId,
        label: `${e.machine.code}: ${e.type}`,
        siteId: e.machine.siteId,
        ref: { machineId: e.machineId },
      })),
      ...allocEvents.map((e) => ({
        at: e.createdAt,
        id: e.id,
        kind: 'ALLOCATION' as const,
        action: e.action,
        actorPrincipalId: e.actorPrincipalId,
        label: `${e.allocation.code} (${e.allocation.machine.code}): ${e.action}`,
        siteId: e.allocation.machine.siteId,
        ref: { allocationId: e.allocationId },
      })),
      ...taskEvents.map((e) => ({
        at: e.createdAt,
        id: e.id,
        kind: 'INSPECTION_TASK' as const,
        action: e.type,
        actorPrincipalId: e.actorPrincipalId,
        label: `${e.task.machine.code}: ${e.type}`,
        siteId: e.task.machine.siteId,
        ref: { taskId: e.taskId },
      })),
    ]
      .sort((a, b) => b.at.getTime() - a.at.getTime() || b.id.localeCompare(a.id))
      .slice(0, limit + 1);
    const page = merged.slice(0, limit);
    const last = page[page.length - 1];
    return {
      generatedAt: now.toISOString(),
      coverage: this.coverageInfo(scope),
      items: page.map((i) => ({
        kind: i.kind,
        action: i.action,
        label: i.label,
        siteId: i.siteId,
        ref: i.ref,
        actorPrincipalId: i.actorPrincipalId,
        occurredAt: i.at.toISOString(),
      })),
      nextCursor:
        merged.length > limit && last !== undefined ? encodeTimeCursor(last.at, last.id) : null,
    };
  }

  // ------------------------------------------------------------------
  // GET /filters — authorized filter options for this caller's scope.
  // ------------------------------------------------------------------
  async filterOptions(actor: ActorContext, companyId: string) {
    const cov = await this.coverage.coverageFor(actor, companyId, OP_DASHBOARD_VIEW);
    const closed = !cov.allSites && cov.siteIds.size === 0;
    const siteIds = cov.allSites ? null : [...cov.siteIds];
    const [sites, projects, departments, categories, ownershipRows] = closed
      ? [[], [], [], [], []]
      : await Promise.all([
          this.prisma.site.findMany({
            where: {
              companyId,
              status: 'ACTIVE',
              ...(siteIds === null ? {} : { id: { in: siteIds } }),
            },
            select: { id: true, code: true, name: true, projectId: true },
            orderBy: { code: 'asc' },
          }),
          this.prisma.project.findMany({
            where: {
              companyId,
              status: 'ACTIVE',
              sites: { some: siteIds === null ? {} : { id: { in: siteIds } } },
            },
            select: { id: true, code: true, name: true },
            orderBy: { code: 'asc' },
          }),
          this.prisma.department.findMany({
            where: {
              companyId,
              status: 'ACTIVE',
              category: 'MACHINERY',
            },
            select: { id: true, code: true, name: true, siteId: true, scopeType: true },
            orderBy: { name: 'asc' },
          }),
          this.prisma.machineryCategory.findMany({
            where: { companyId, status: 'PUBLISHED' },
            select: { id: true, key: true, name: true },
            orderBy: { name: 'asc' },
          }),
          this.prisma.machine.groupBy({
            by: ['ownershipType'],
            where: { companyId, ...(siteIds === null ? {} : { siteId: { in: siteIds } }) },
          }),
        ]);
    // Departments offered as a filter are still coverage-bound at query
    // time — a PI sees machinery depts but their rows are still intersected
    // with covered sites, so listing them cannot leak.
    return {
      generatedAt: new Date().toISOString(),
      coverage: {
        allSites: cov.allSites,
        siteCount: cov.allSites ? sites.length : cov.siteIds.size,
      },
      sites,
      projects,
      machineryDepartments: departments,
      categories,
      ownershipTypes: ownershipRows.map((o) => o.ownershipType),
      availabilityValues: [...AVAILABILITY_VALUES],
      flags: [
        'LATE_RETURN',
        'AWAITING_RETURN_CONFIRMATION',
        'WORK_FINISHED_PENDING_RETURN',
        'AWAITING_REQUESTER_REVIEW',
        'HANDED_OVER',
        'IN_USE',
        'RESERVED_NOW',
        'RESERVED_FUTURE',
        'IN_GARAGE_OR_WORKSHOP',
        'MAINTENANCE_OPEN',
        'SAFETY_HOLD',
        'CRITICAL_DEFECT',
      ],
      requestStatuses: [
        'DRAFT',
        'SUBMITTED',
        'UNDER_REVIEW',
        'ON_HOLD',
        'CLARIFICATION_REQUIRED',
        'ALTERNATIVE_PROPOSED',
        'ACCEPTED',
        'REJECTED',
        'CANCELLED',
        'EXPIRED',
      ],
      periodBounds: { maxDays: MAX_PERIOD_DAYS },
    };
  }
}
