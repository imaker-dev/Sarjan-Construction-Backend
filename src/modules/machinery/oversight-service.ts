/**
 * Machine Booking M7 — scoped machine oversight for PI/PD and Machinery.
 *
 * Authorization: the route gate requires the MACHINERY_REQUEST_PORTAL API
 * permission; coverage then resolves through the SHARED M1 rule
 * (MachineAvailabilityService.coverageFor) anchored on MACHINERY_SCHEDULE_VIEW
 * — machinery employees see machines covered by their effective department
 * operations; PI/PD and tenant administration see machines inside their
 * approved system-role project/site scopes. Machines outside coverage are
 * never fetched: the covered-site set is pushed into the paged query, so a
 * sibling-site or cross-project machine is indistinguishable from absent.
 *
 * Privacy contract for this surface:
 *   - No storage paths, contact details, financial fields, report free-text,
 *     or protected document content. Operators and requester-side people
 *     appear as employeeCode + displayName ONLY — the established safe
 *     person summary. Documents are referenced by id + type and opened only
 *     through the typed, individually guarded endpoints.
 *   - lastRecordedLocation is a RECORDED fact with its source and timestamp
 *     (work-report observation or registration storage location). It is
 *     never live GPS and is never labelled as such — this system has no
 *     live machine tracking.
 */

import type { Prisma, PrismaClient } from '@prisma/client';
import type { ActorContext } from '../organization/types.js';
import { MachineryEntityNotFoundError, MachineryValidationError } from './errors.js';
import {
  deriveMachineFacts,
  BUSY_STATUSES,
  type DeriveReadinessInput,
  type DerivedFacts,
} from './availability-derive.js';
import type { AvailabilityReadinessEvaluator } from './availability-service.js';

export interface OversightCoverageResolver {
  coverageFor(
    actor: ActorContext,
    companyId: string,
    opKey: string,
  ): Promise<{ allSites: boolean; siteIds: Set<string> }>;
}

const OP_SCHEDULE_VIEW = 'MACHINERY_SCHEDULE_VIEW';

const MACHINE_SELECT = {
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
  workArea: true,
  zone: true,
  storageLocation: true,
  updatedAt: true,
  version: true,
} satisfies Prisma.MachineSelect;

type MachineRow = Prisma.MachineGetPayload<{ select: typeof MACHINE_SELECT }>;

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
  handoverAt: true,
  handoverToEmployeeId: true,
  workStartedAt: true,
  workFinishedAt: true,
  returnedAt: true,
  returnConfirmedAt: true,
  actualReleaseAt: true,
  lateReturnFlaggedAt: true,
  workReportRequired: true,
  completionReviewStatus: true,
  workAcceptedAt: true,
  operatorState: true,
  requestId: true,
} satisfies Prisma.MachineAllocationSelect;

type AllocationRow = Prisma.MachineAllocationGetPayload<{ select: typeof ALLOCATION_COLS }>;

function encodeCursor(updatedAt: Date, id: string): string {
  return Buffer.from(JSON.stringify({ u: updatedAt.toISOString(), id }), 'utf8').toString(
    'base64url',
  );
}
function decodeCursor(cursor: string): { updatedAt: Date; id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      u?: unknown;
      id?: unknown;
    };
    if (typeof parsed.u !== 'string' || typeof parsed.id !== 'string') throw new Error('bad');
    const updatedAt = new Date(parsed.u);
    if (Number.isNaN(updatedAt.getTime())) throw new Error('bad');
    return { updatedAt, id: parsed.id };
  } catch {
    throw new MachineryValidationError('cursor', 'is not a valid keyset cursor');
  }
}

export interface OversightListFilter {
  siteId?: string | undefined;
  projectId?: string | undefined;
  categoryId?: string | undefined;
  q?: string | undefined;
  cursor?: string | undefined;
  limit: number;
}

interface PersonRef {
  id: string;
  employeeCode: string;
  displayName: string;
}

export class MachineOversightService {
  constructor(
    public readonly prisma: PrismaClient,
    private readonly coverage: OversightCoverageResolver,
    private readonly readiness: AvailabilityReadinessEvaluator,
  ) {}

  // ------------------------------------------------------------------
  // Reference + facet loads — constant query count per page.
  // ------------------------------------------------------------------
  private async loadFacets(companyId: string, machineIds: string[]) {
    const [allocations, placements, episodes, holds, latestLocations] = await Promise.all([
      this.prisma.machineAllocation.findMany({
        where: {
          companyId,
          machineId: { in: machineIds },
          OR: [
            { status: { in: [...BUSY_STATUSES] } },
            {
              workReportRequired: true,
              returnConfirmedAt: { not: null },
              workAcceptedAt: null,
            },
          ],
        },
        select: ALLOCATION_COLS,
      }),
      this.prisma.machinePlacement.findMany({
        where: { companyId, machineId: { in: machineIds }, status: 'OPEN' },
        select: { id: true, machineId: true, kind: true, placedAt: true, expectedReturnAt: true },
      }),
      this.prisma.machineMaintenanceEpisode.findMany({
        where: { companyId, machineId: { in: machineIds }, status: { not: 'CLOSED' } },
        select: { id: true, machineId: true, status: true },
      }),
      this.prisma.machineSafetyHold.findMany({
        where: { companyId, machineId: { in: machineIds }, status: 'ACTIVE' },
        select: { id: true, machineId: true, source: true, provisional: true, appliedAt: true },
      }),
      // Last recorded work location — the most recent submitted report
      // revision carrying a location, per machine. One indexed query over
      // the page's machines; never a query per machine.
      this.prisma.machineAllocationWorkReportRevision.findMany({
        where: {
          companyId,
          report: { allocation: { machineId: { in: machineIds } } },
          OR: [{ workLocationText: { not: null } }, { gpsLat: { not: null } }],
        },
        select: {
          id: true,
          revision: true,
          workLocationText: true,
          gpsLat: true,
          gpsLng: true,
          observedAt: true,
          serverRecordedAt: true,
          report: {
            select: {
              id: true,
              kind: true,
              allocationId: true,
              allocation: { select: { machineId: true, code: true } },
            },
          },
        },
        orderBy: { serverRecordedAt: 'desc' },
        take: machineIds.length * 4,
      }),
    ]);
    const groupBy = <T extends { machineId: string }>(rows: T[]) => {
      const m = new Map<string, T[]>();
      for (const r of rows) {
        const list = m.get(r.machineId) ?? [];
        list.push(r);
        m.set(r.machineId, list);
      }
      return m;
    };
    const locationBy = new Map<string, (typeof latestLocations)[number]>();
    for (const row of latestLocations) {
      const mid = row.report.allocation.machineId;
      if (!locationBy.has(mid)) locationBy.set(mid, row);
    }
    return {
      allocationsBy: groupBy(allocations),
      placementsBy: groupBy(placements),
      episodesBy: groupBy(episodes),
      holdsBy: groupBy(holds),
      locationBy,
    };
  }

  private allocationView(
    a: AllocationRow,
    refs: {
      departments: Map<string, { id: string; code: string; name: string }>;
      employees: Map<string, PersonRef>;
    },
    now: Date,
  ) {
    return {
      allocationId: a.id,
      code: a.code,
      status: a.status,
      // Approved booking times — the reservation as accepted.
      approvedStartAt: a.reservedStartAt.toISOString(),
      approvedEndAt: a.reservedEndAt.toISOString(),
      effectiveStartAt: a.effectiveStartAt.toISOString(),
      effectiveEndAt: a.effectiveEndAt.toISOString(),
      bufferBeforeMinutes: a.bufferBeforeMinutes,
      bufferAfterMinutes: a.bufferAfterMinutes,
      // Actual work times — physical truth, always separate from approved.
      handoverAt: a.handoverAt?.toISOString() ?? null,
      workStartedAt: a.workStartedAt?.toISOString() ?? null,
      workFinishedAt: a.workFinishedAt?.toISOString() ?? null,
      returnedAt: a.returnedAt?.toISOString() ?? null,
      returnConfirmedAt: a.returnConfirmedAt?.toISOString() ?? null,
      late: a.effectiveEndAt < now && a.returnConfirmedAt === null && (a.status === 'HANDED_OVER' || a.status === 'IN_USE'),
      requestingDepartment: refs.departments.get(a.requestingDepartmentId) ?? null,
      operator:
        a.operatorEmployeeId !== null
          ? (refs.employees.get(a.operatorEmployeeId) ?? null)
          : null,
      operatorState: a.operatorState,
      workReportRequired: a.workReportRequired,
      completionReviewStatus: a.completionReviewStatus,
      workAcceptedAt: a.workAcceptedAt?.toISOString() ?? null,
    };
  }

  private toOversightItem(
    machine: MachineRow,
    ctx: {
      site: { id: string; code: string; name: string } | null;
      category: { id: string; key: string; name: string } | null;
      responsibleDepartment: { id: string; code: string; name: string } | null;
      photoDocumentId: string | null;
      refs: {
        departments: Map<string, { id: string; code: string; name: string }>;
        employees: Map<string, PersonRef>;
      };
    },
    derived: DerivedFacts<AllocationRow>,
    readiness: DeriveReadinessInput | null,
    placement: { id: string; kind: string; placedAt: Date; expectedReturnAt: Date | null } | null,
    openEpisodeCount: number,
    activeHoldCount: number,
    lastLocation:
      | {
          workLocationText: string | null;
          gpsLat: unknown;
          gpsLng: unknown;
          observedAt: Date | null;
          serverRecordedAt: Date;
          revision: number;
          report: { id: string; kind: string; allocationId: string; allocation: { code: string } };
        }
      | undefined,
    now: Date,
  ) {
    const current = derived.custody ?? derived.coveringReservation ?? null;
    const reviewPending = derived.reviewPendingAllocation;
    return {
      machine: {
        id: machine.id,
        code: machine.code,
        name: machine.name,
        subcategory: machine.subcategory,
        category: ctx.category,
        photoDocumentId: ctx.photoDocumentId,
        ownershipType: machine.ownershipType,
        registerState: machine.registerState,
        registrationStatus: machine.status,
        condition: machine.initialCondition,
        version: machine.version,
      },
      site: ctx.site,
      projectId: machine.projectId,
      responsibleDepartment: ctx.responsibleDepartment,
      readiness:
        readiness === null
          ? null
          : {
              state: readiness.state,
              blockerCodes: readiness.blockers.map((b) => b.code),
              advisoryCodes: readiness.advisories.map((a) => a.code),
              activeHoldCount: readiness.activeHoldCount,
              openCriticalDefects: readiness.openCriticalDefects,
            },
      placement:
        placement === null
          ? null
          : {
              kind: placement.kind,
              placedAt: placement.placedAt.toISOString(),
              expectedReturnAt: placement.expectedReturnAt?.toISOString() ?? null,
            },
      openMaintenanceEpisodes: openEpisodeCount,
      activeSafetyHolds: activeHoldCount,
      currentAllocation: current !== null ? this.allocationView(current, ctx.refs, now) : null,
      reviewPendingAllocation:
        reviewPending !== null && reviewPending !== current
          ? this.allocationView(reviewPending, ctx.refs, now)
          : null,
      nextReservation:
        derived.futureReservation !== null
          ? this.allocationView(derived.futureReservation, ctx.refs, now)
          : null,
      // RECORDED location truth — never live. Source and capture time are
      // part of the fact so a client can never mistake it for tracking.
      lastRecordedLocation:
        lastLocation !== undefined
          ? {
              text: lastLocation.workLocationText,
              gpsLat: lastLocation.gpsLat === null ? null : Number(lastLocation.gpsLat),
              gpsLng: lastLocation.gpsLng === null ? null : Number(lastLocation.gpsLng),
              observedAt: lastLocation.observedAt?.toISOString() ?? null,
              serverRecordedAt: lastLocation.serverRecordedAt.toISOString(),
              source: 'WORK_REPORT' as const,
              isLive: false as const,
              reportId: lastLocation.report.id,
              reportKind: lastLocation.report.kind,
              revision: lastLocation.revision,
              allocationId: lastLocation.report.allocationId,
              allocationCode: lastLocation.report.allocation.code,
            }
          : machine.storageLocation !== null || machine.workArea !== null
            ? {
                text: [machine.storageLocation, machine.workArea].filter(Boolean).join(' — '),
                gpsLat: null,
                gpsLng: null,
                observedAt: null,
                serverRecordedAt: null,
                source: 'REGISTRATION' as const,
                isLive: false as const,
                reportId: null,
                reportKind: null,
                revision: null,
                allocationId: null,
                allocationCode: null,
              }
            : null,
      availabilityNow: derived.availabilityNow,
      flags: derived.flags,
      estimatedNextAvailableAt: derived.estimatedNextAvailableAt,
      evaluatedAt: now.toISOString(),
    };
  }

  private async enrichPage(companyId: string, machines: MachineRow[], now: Date) {
    const ids = machines.map((m) => m.id);
    const [facets, readinessMap, sites, categories, departments, photos] = await Promise.all([
      this.loadFacets(companyId, ids),
      this.readiness.evaluateReadinessBatch(companyId, ids, now),
      this.prisma.site.findMany({
        where: { companyId, id: { in: [...new Set(machines.map((m) => m.siteId))] } },
        select: { id: true, code: true, name: true },
      }),
      this.prisma.machineryCategory.findMany({
        where: { companyId, id: { in: [...new Set(machines.map((m) => m.categoryId))] } },
        select: { id: true, key: true, name: true },
      }),
      this.prisma.department.findMany({
        where: { companyId, id: { in: [...new Set(machines.map((m) => m.departmentId))] } },
        select: { id: true, code: true, name: true },
      }),
      this.prisma.machinePhoto.findMany({
        where: { companyId, machineId: { in: ids }, isPrimary: true },
        select: { machineId: true, documentId: true },
      }),
    ]);
    const allAllocs = machines.flatMap((m) => facets.allocationsBy.get(m.id) ?? []);
    const empIds = [
      ...new Set(
        allAllocs.flatMap((a) => (a.operatorEmployeeId === null ? [] : [a.operatorEmployeeId])),
      ),
    ];
    const reqDeptIds = [...new Set(allAllocs.map((a) => a.requestingDepartmentId))];
    const [employees, reqDepartments] = await Promise.all([
      empIds.length === 0
        ? Promise.resolve([])
        : this.prisma.employee.findMany({
            where: { companyId, id: { in: empIds } },
            select: { id: true, employeeCode: true, displayName: true },
          }),
      reqDeptIds.length === 0
        ? Promise.resolve([])
        : this.prisma.department.findMany({
            where: { companyId, id: { in: reqDeptIds } },
            select: { id: true, code: true, name: true },
          }),
    ]);
    const refs = {
      departments: new Map([...departments, ...reqDepartments].map((d) => [d.id, d] as const)),
      employees: new Map(employees.map((e) => [e.id, e])),
    };
    const siteBy = new Map(sites.map((s) => [s.id, s]));
    const categoryBy = new Map(categories.map((c) => [c.id, c]));
    const photoBy = new Map(photos.map((p) => [p.machineId, p.documentId]));
    return machines.map((m) => {
      const readiness = (readinessMap.get(m.id) ?? null);
      const allocations = facets.allocationsBy.get(m.id) ?? [];
      const placement = facets.placementsBy.get(m.id)?.[0] ?? null;
      const openEpisodeCount = (facets.episodesBy.get(m.id) ?? []).length;
      const activeHoldCount = (facets.holdsBy.get(m.id) ?? []).length;
      const derived = deriveMachineFacts(
        m,
        allocations,
        placement,
        openEpisodeCount,
        readiness,
        now,
      );
      return this.toOversightItem(
        m,
        {
          site: siteBy.get(m.siteId) ?? null,
          category: categoryBy.get(m.categoryId) ?? null,
          responsibleDepartment: refs.departments.get(m.departmentId) ?? null,
          photoDocumentId: photoBy.get(m.id) ?? null,
          refs,
        },
        derived,
        readiness,
        placement,
        openEpisodeCount,
        activeHoldCount,
        facets.locationBy.get(m.id),
        now,
      );
    });
  }

  // ------------------------------------------------------------------
  // Scoped list — machines inside the caller's coverage only.
  // ------------------------------------------------------------------
  async list(actor: ActorContext, companyId: string, filter: OversightListFilter) {
    const now = new Date();
    const coverage = await this.coverage.coverageFor(actor, companyId, OP_SCHEDULE_VIEW);
    if (!coverage.allSites && coverage.siteIds.size === 0) {
      return { items: [], nextCursor: null, evaluatedAt: now.toISOString() };
    }
    if (filter.siteId !== undefined && !coverage.allSites && !coverage.siteIds.has(filter.siteId)) {
      // Explicitly requested a site outside coverage — empty, never a leak.
      return { items: [], nextCursor: null, evaluatedAt: now.toISOString() };
    }
    const where: Prisma.MachineWhereInput = {
      companyId,
      ...(coverage.allSites ? {} : { siteId: { in: [...coverage.siteIds] } }),
      ...(filter.siteId !== undefined ? { siteId: filter.siteId } : {}),
      ...(filter.projectId !== undefined ? { projectId: filter.projectId } : {}),
      ...(filter.categoryId !== undefined ? { categoryId: filter.categoryId } : {}),
      ...(filter.q !== undefined && filter.q.trim() !== ''
        ? {
            OR: [
              { code: { contains: filter.q.trim(), mode: 'insensitive' as const } },
              { name: { contains: filter.q.trim(), mode: 'insensitive' as const } },
            ],
          }
        : {}),
    };
    const cursor = filter.cursor !== undefined ? decodeCursor(filter.cursor) : undefined;
    const rows = await this.prisma.machine.findMany({
      where: {
        ...where,
        ...(cursor !== undefined
          ? {
              OR: [
                { updatedAt: { lt: cursor.updatedAt } },
                { updatedAt: cursor.updatedAt, id: { lt: cursor.id } },
              ],
            }
          : {}),
      },
      select: MACHINE_SELECT,
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      take: filter.limit + 1,
    });
    const page = rows.slice(0, filter.limit);
    const items = await this.enrichPage(companyId, page, now);
    const last = page[page.length - 1];
    return {
      items,
      nextCursor:
        rows.length > filter.limit && last !== undefined
          ? encodeCursor(last.updatedAt, last.id)
          : null,
      evaluatedAt: now.toISOString(),
    };
  }

  // ------------------------------------------------------------------
  // Detail — one machine, same coverage rule (404-shaped denial).
  // ------------------------------------------------------------------
  async detail(actor: ActorContext, companyId: string, machineId: string) {
    const now = new Date();
    const machine = await this.prisma.machine.findFirst({
      where: { id: machineId, companyId },
      select: MACHINE_SELECT,
    });
    if (machine === null) throw new MachineryEntityNotFoundError('MACHINE');
    const coverage = await this.coverage.coverageFor(actor, companyId, OP_SCHEDULE_VIEW);
    if (!coverage.allSites && !coverage.siteIds.has(machine.siteId)) {
      throw new MachineryEntityNotFoundError('MACHINE');
    }
    const [item] = await this.enrichPage(companyId, [machine], now);
    return { item, evaluatedAt: now.toISOString() };
  }

  /** Coverage check shared with the activity read — exported for the
   *  work-report authority extension. */
  async canOversee(actor: ActorContext, companyId: string, siteId: string): Promise<boolean> {
    const coverage = await this.coverage.coverageFor(actor, companyId, OP_SCHEDULE_VIEW);
    return coverage.allSites || coverage.siteIds.has(siteId);
  }
}

