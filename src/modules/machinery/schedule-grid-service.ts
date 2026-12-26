/**
 * Machine Booking M7 — seven-day hourly schedule grid and category slot
 * search.
 *
 * Window rule: the grid covers the seven CALENDAR days (in the site's
 * timezone — site override, else project, else Asia/Kolkata) beginning with
 * the date containing the requested `from` instant. Hourly display cells are
 * wall-clock hours of those calendar days; every cell also carries its exact
 * UTC start/end instants, so a cell is a display grouping and never a claim
 * about whole-hour availability — exact occupancy is in `intervals`, and any
 * partially-occupied cell says so (`partial: true`) and can never carry the
 * `available` state. DST truthfulness: spring-forward gap hours are omitted
 * from the day (listed in `skippedHours`); the fall-back repeated hour is
 * one honest cell spanning both occurrences; booking instants are exact UTC
 * regardless.
 *
 * Privacy tiers: both tiers require MACHINERY availability coverage at the
 * site. The DETAIL tier (schedule-view coverage) adds allocation codes,
 * requesting departments, and responsible people; the BUSY tier receives
 * the same occupancy shape with those fields stripped — a safe busy label,
 * never a hint of who or why.
 *
 * Nothing in this response is a promise: occupancy is evaluated at response
 * time and any free interval can be taken by a concurrent acceptance the
 * moment after it is read. Booking correctness lives in the acceptance
 * transaction, never here.
 */

import type { Prisma, PrismaClient } from '@prisma/client';
import type { ActorContext } from '../organization/types.js';
import { MachineryEntityNotFoundError, MachineryValidationError } from './errors.js';
import {
  deriveMachineFacts,
  BUSY_STATUSES,
  type DeriveReadinessInput,
} from './availability-derive.js';
import type { AvailabilityReadinessEvaluator } from './availability-service.js';
import type { OversightCoverageResolver } from './oversight-service.js';
import {
  resolveSiteTimezone,
  startOfDayUtc,
  addCalendarDays,
  hourCellsForDay,
  isValidTimeZone,
} from './timezone.js';

function fail(field: string, message: string): never {
  throw new MachineryValidationError(field, message);
}

const OP_AVAILABILITY_VIEW = 'MACHINERY_AVAILABILITY_VIEW';
const OP_SCHEDULE_VIEW = 'MACHINERY_SCHEDULE_VIEW';

const MAX_MACHINES = 50;
const MAX_SEARCH_SPAN_MS = 7 * 24 * 3600 * 1000;

type CellState =
  | 'available'
  | 'reserved'
  | 'handed_over'
  | 'in_use'
  | 'overdue'
  | 'awaiting_return_confirmation'
  | 'awaiting_requester_review'
  | 'safety_hold'
  | 'garage'
  | 'maintenance'
  | 'not_ready'
  | 'unavailable';

const MACHINE_SELECT = {
  id: true,
  code: true,
  name: true,
  subcategory: true,
  registerState: true,
  status: true,
  categoryId: true,
  siteId: true,
  projectId: true,
  departmentId: true,
  ownershipType: true,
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
} satisfies Prisma.MachineAllocationSelect;

type AllocationRow = Prisma.MachineAllocationGetPayload<{ select: typeof ALLOCATION_COLS }>;

interface IntervalOut {
  kind: 'RESERVATION' | 'CUSTODY' | 'REVIEW_PENDING';
  state: CellState;
  startUtc: string;
  endUtc: string | null;
  openEnded: boolean;
  allocationId?: string;
  allocationCode?: string;
  approved?: { startUtc: string; endUtc: string };
  actual?: {
    handoverAt: string | null;
    workStartedAt: string | null;
    workFinishedAt: string | null;
    returnedAt: string | null;
    returnConfirmedAt: string | null;
  };
  requestingDepartment?: { id: string; code: string; name: string } | null;
  responsiblePerson?: { employeeCode: string; displayName: string } | null;
}

export class MachineScheduleGridService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly coverage: OversightCoverageResolver,
    private readonly readiness: AvailabilityReadinessEvaluator,
  ) {}

  // ------------------------------------------------------------------
  // Shared loader: machines + facets for a bounded machine set. Query
  // count is constant in the machine count — never per-machine-hour.
  // ------------------------------------------------------------------
  private async loadMachinesWithFacets(
    companyId: string,
    machines: MachineRow[],
    windowStart: Date,
    windowEnd: Date,
  ) {
    const ids = machines.map((m) => m.id);
    if (ids.length === 0) {
      return {
        allocationsBy: new Map<string, AllocationRow[]>(),
        placementsBy: new Map<string, { id: string; kind: string; placedAt: Date }[]>(),
        episodesBy: new Map<string, { id: string; status: string }[]>(),
        holdsBy: new Map<string, { id: string }[]>(),
        readinessMap: new Map<string, DeriveReadinessInput>(),
      };
    }
    const [allocations, placements, episodes, holds, readinessMap] = await Promise.all([
      // Any allocation whose effective (buffer-inclusive) interval touches
      // the window, plus open-custody rows regardless of interval (overdue
      // custody occupies until confirmed return), plus review-pending rows.
      this.prisma.machineAllocation.findMany({
        where: {
          companyId,
          machineId: { in: ids },
          OR: [
            {
              status: { in: [...BUSY_STATUSES] },
              effectiveStartAt: { lt: windowEnd },
              effectiveEndAt: { gt: windowStart },
            },
            // Open custody can outrun its planned interval — the machine is
            // occupied until return confirmation even when the planned end
            // precedes the window.
            { status: { in: ['HANDED_OVER', 'IN_USE'] } },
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
        where: { companyId, machineId: { in: ids }, status: 'OPEN' },
        select: { id: true, machineId: true, kind: true, placedAt: true },
      }),
      this.prisma.machineMaintenanceEpisode.findMany({
        where: { companyId, machineId: { in: ids }, status: { not: 'CLOSED' } },
        select: { id: true, machineId: true, status: true },
      }),
      this.prisma.machineSafetyHold.findMany({
        where: { companyId, machineId: { in: ids }, status: 'ACTIVE' },
        select: { id: true, machineId: true },
      }),
      this.readiness.evaluateReadinessBatch(companyId, ids, new Date()),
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
    return {
      allocationsBy: groupBy(allocations),
      placementsBy: groupBy(placements),
      episodesBy: groupBy(episodes),
      holdsBy: groupBy(holds),
      readinessMap: readinessMap as Map<string, DeriveReadinessInput>,
    };
  }

  // ------------------------------------------------------------------
  // Interval construction — precise occupancy truth per machine. Approved
  // times and actual times are ALWAYS separate fields; a reservation is
  // planned truth, custody is physical truth.
  // ------------------------------------------------------------------
  private buildIntervals(
    allocations: AllocationRow[],
    now: Date,
    detail: boolean,
    refs: {
      departments: Map<string, { id: string; code: string; name: string }>;
      employees: Map<string, { employeeCode: string; displayName: string }>;
    },
  ): IntervalOut[] {
    const out: IntervalOut[] = [];
    for (const a of allocations) {
      const detailFields = detail
        ? {
            allocationId: a.id,
            allocationCode: a.code,
            approved: {
              startUtc: a.reservedStartAt.toISOString(),
              endUtc: a.reservedEndAt.toISOString(),
            },
            actual: {
              handoverAt: a.handoverAt?.toISOString() ?? null,
              workStartedAt: a.workStartedAt?.toISOString() ?? null,
              workFinishedAt: a.workFinishedAt?.toISOString() ?? null,
              returnedAt: a.returnedAt?.toISOString() ?? null,
              returnConfirmedAt: a.returnConfirmedAt?.toISOString() ?? null,
            },
            requestingDepartment: refs.departments.get(a.requestingDepartmentId) ?? null,
            responsiblePerson:
              a.handoverToEmployeeId !== null
                ? (refs.employees.get(a.handoverToEmployeeId) ?? null)
                : a.operatorEmployeeId !== null
                  ? (refs.employees.get(a.operatorEmployeeId) ?? null)
                  : null,
          }
        : {};
      const returnConfirmedAt = a.returnConfirmedAt;
      const reviewPending =
        a.workReportRequired && returnConfirmedAt !== null && a.workAcceptedAt === null;
      if (a.status === 'RESERVED') {
        out.push({
          kind: 'RESERVATION',
          state: 'reserved',
          startUtc: a.effectiveStartAt.toISOString(),
          endUtc: a.effectiveEndAt.toISOString(),
          openEnded: false,
          ...detailFields,
        });
        continue;
      }
      if (reviewPending && a.status !== 'HANDED_OVER' && a.status !== 'IN_USE') {
        // Custody closed, requester acceptance outstanding — the machine is
        // not bookable; the interval is open-ended because acceptance time
        // is genuinely unknown.
        out.push({
          kind: 'REVIEW_PENDING',
          state: 'awaiting_requester_review',
          startUtc: returnConfirmedAt.toISOString(),
          endUtc: null,
          openEnded: true,
          ...detailFields,
        });
        continue;
      }
      if (a.status === 'HANDED_OVER' || a.status === 'IN_USE') {
        const awaitingConfirm = a.returnedAt !== null;
        const overdue = a.effectiveEndAt < now && !awaitingConfirm;
        // Physical custody occupies from handover until confirmation; when
        // custody outlives the planned end the occupation is open-ended —
        // never imply release at the scheduled end.
        const custodyStart = a.handoverAt ?? a.effectiveStartAt;
        const plannedEndInside = a.effectiveEndAt;
        const occupationEnd =
          awaitingConfirm || a.workFinishedAt !== null || overdue
            ? null
            : plannedEndInside > now
              ? plannedEndInside.toISOString()
              : null;
        out.push({
          kind: 'CUSTODY',
          state: awaitingConfirm
            ? 'awaiting_return_confirmation'
            : overdue
              ? 'overdue'
              : a.status === 'HANDED_OVER'
                ? 'handed_over'
                : 'in_use',
          startUtc: custodyStart.toISOString(),
          endUtc: occupationEnd,
          openEnded: occupationEnd === null,
          ...detailFields,
        });
        // A future-planned tail is never added: custody truth supersedes.
        continue;
      }
      if (reviewPending) {
        out.push({
          kind: 'REVIEW_PENDING',
          state: 'awaiting_requester_review',
          startUtc: returnConfirmedAt.toISOString(),
          endUtc: null,
          openEnded: true,
          ...detailFields,
        });
      }
    }
    out.sort((x, y) => (x.startUtc < y.startUtc ? -1 : 1));
    return out;
  }

  // ------------------------------------------------------------------
  // Cell derivation — a cell is a display grouping only. Union of machine
  // facts + overlapping interval states; any occupied overlap, however
  // small, removes 'available'; partial overlap says partial.
  // ------------------------------------------------------------------
  private deriveCell(
    cellStart: Date,
    cellEnd: Date,
    machineFacts: {
      readinessState: string | null;
      activeHold: boolean;
      placement: boolean;
      maintenance: boolean;
      registerActive: boolean;
    },
    intervals: IntervalOut[],
  ): { state: CellState; states: CellState[]; partial: boolean } {
    const states = new Set<CellState>();
    let partial = false;
    if (!machineFacts.registerActive) states.add('unavailable');
    if (machineFacts.activeHold) states.add('safety_hold');
    if (machineFacts.placement) states.add('garage');
    if (machineFacts.maintenance) states.add('maintenance');
    if (machineFacts.readinessState === 'NOT_READY') states.add('not_ready');
    for (const iv of intervals) {
      const ivStart = new Date(iv.startUtc);
      const ivEnd = iv.endUtc === null ? null : new Date(iv.endUtc);
      // Open-ended intervals occupy everything after their start.
      const overlapsCell =
        ivEnd === null
          ? ivStart < cellEnd
          : ivStart < cellEnd && ivEnd > cellStart;
      if (!overlapsCell) continue;
      states.add(iv.state);
      const coversFully = ivStart <= cellStart && (ivEnd === null || ivEnd >= cellEnd);
      if (!coversFully) partial = true;
    }
    // Past cells are historical truth — still reported, never labelled as
    // bookable. That interpretation is client-side; the states are facts.
    if (states.size === 0) return { state: 'available', states: [], partial: false };
    const ordered: CellState[] = [
      'unavailable',
      'safety_hold',
      'not_ready',
      'overdue',
      'in_use',
      'handed_over',
      'awaiting_return_confirmation',
      'awaiting_requester_review',
      'reserved',
      'garage',
      'maintenance',
    ];
    const present = ordered.filter((s) => states.has(s));
    const dominant = ordered.find((s) => states.has(s));
    if (dominant === undefined) return { state: 'available', states: [], partial: false };
    return { state: dominant, states: present, partial };
  }

  // ------------------------------------------------------------------
  // Seven-day grid.
  // ------------------------------------------------------------------
  async week(
    actor: ActorContext,
    companyId: string,
    query: {
      machineId?: string | undefined;
      categoryId?: string | undefined;
      siteId?: string | undefined;
      from: Date;
    },
  ) {
    if (query.machineId === undefined && (query.categoryId === undefined || query.siteId === undefined)) {
      fail('machineId', 'either machineId or categoryId+siteId is required');
    }
    if (query.machineId !== undefined && query.categoryId !== undefined) {
      fail('machineId', 'machineId and categoryId are mutually exclusive');
    }
    // ---- machine set (bounded) + the grid's single site. Both modes
    // resolve `siteId` inside their own branch so the type is honest
    // without assertions. Category mode is single-site by construction.
    let machines: MachineRow[];
    let siteId: string;
    if (query.machineId !== undefined) {
      const m = await this.prisma.machine.findFirst({
        where: { id: query.machineId, companyId },
        select: MACHINE_SELECT,
      });
      if (m === null) throw new MachineryEntityNotFoundError('MACHINE');
      machines = [m];
      siteId = m.siteId;
    } else {
      if (query.siteId === undefined) fail('siteId', 'is required with categoryId');
      siteId = query.siteId;
      machines = await this.prisma.machine.findMany({
        where: {
          companyId,
          siteId,
          ...(query.categoryId !== undefined ? { categoryId: query.categoryId } : {}),
          registerState: 'ACTIVE_ENTRY',
          status: 'REGISTERED',
        },
        select: MACHINE_SELECT,
        orderBy: [{ code: 'asc' }],
        take: MAX_MACHINES + 1,
      });
    }
    const truncated = machines.length > MAX_MACHINES;
    machines = machines.slice(0, MAX_MACHINES);

    // ---- coverage: availability tier for the shape, schedule tier for detail.
    const [availCoverage, detailCoverage] = await Promise.all([
      this.coverage.coverageFor(actor, companyId, OP_AVAILABILITY_VIEW),
      this.coverage.coverageFor(actor, companyId, OP_SCHEDULE_VIEW),
    ]);
    const visible = availCoverage.allSites || availCoverage.siteIds.has(siteId);
    // Machine mode: out-of-coverage is a 404-shaped denial. Category mode:
    // an out-of-coverage site answers an empty grid — same non-leak shape as
    // the search endpoint, never a site-existence confirmation either way.
    if (!visible && query.machineId !== undefined) throw new MachineryEntityNotFoundError('MACHINE');
    // Drop machines outside availability coverage (category mode).
    machines = machines.filter(
      (m) => availCoverage.allSites || availCoverage.siteIds.has(m.siteId),
    );
    const detailOf = (m: MachineRow) =>
      detailCoverage.allSites || detailCoverage.siteIds.has(m.siteId);

    // ---- timezone resolution + calendar structure ----------------------
    const site = await this.prisma.site.findFirst({
      where: { id: siteId, companyId },
      select: { id: true, code: true, name: true, timezone: true, project: { select: { timezone: true } } },
    });
    if (site === null) throw new MachineryEntityNotFoundError('SITE');
    const tz = resolveSiteTimezone({ timezone: site.timezone }, { timezone: site.project.timezone });
    if (!isValidTimeZone(tz.timeZone)) fail('timezone', 'configured timezone is not a valid IANA name');
    const dayZero = startOfDayUtc(query.from, tz.timeZone);
    const days: {
      date: string;
      skippedHours: number[];
      cells: { hour: number; startUtc: string; endUtc: string }[];
    }[] = [];
    const flatCells: { dayIndex: number; hour: number; startUtc: Date; endUtc: Date }[] = [];
    for (let d = 0; d < 7; d += 1) {
      const dayStart = addCalendarDays(dayZero, d, tz.timeZone);
      const { cells, skippedHours } = hourCellsForDay(dayStart, tz.timeZone);
      // Calendar date label from the day start in the zone.
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: tz.timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(dayStart);
      days.push({
        date: parts,
        skippedHours,
        cells: cells.map((c) => ({
          hour: c.hour,
          startUtc: c.startUtc.toISOString(),
          endUtc: c.endUtc.toISOString(),
        })),
      });
      for (const c of cells) flatCells.push({ dayIndex: d, hour: c.hour, startUtc: c.startUtc, endUtc: c.endUtc });
    }
    const windowStartUtc = dayZero;
    const windowEndUtc = addCalendarDays(dayZero, 7, tz.timeZone);

    // ---- facets + derivation -------------------------------------------
    const now = new Date();
    const facets = await this.loadMachinesWithFacets(companyId, machines, windowStartUtc, windowEndUtc);
    const allAllocs = machines.flatMap((m) => facets.allocationsBy.get(m.id) ?? []);
    const detailNeeded = machines.some((m) => detailOf(m));
    const [departments, employees] = detailNeeded
      ? await Promise.all([
          this.prisma.department.findMany({
            where: {
              companyId,
              id: { in: [...new Set(allAllocs.map((a) => a.requestingDepartmentId))] },
            },
            select: { id: true, code: true, name: true },
          }),
          this.prisma.employee.findMany({
            where: {
              companyId,
              id: {
                in: [
                  ...new Set(
                    allAllocs.flatMap((a) =>
                      [a.operatorEmployeeId, a.handoverToEmployeeId].filter(
                        (x): x is string => x !== null,
                      ),
                    ),
                  ),
                ],
              },
            },
            select: { id: true, employeeCode: true, displayName: true },
          }),
        ])
      : [[], []];
    const refs = {
      departments: new Map(departments.map((d) => [d.id, d])),
      employees: new Map(employees.map((e) => [e.id, e])),
    };

    const machineOut = machines.map((m) => {
      const allocations = facets.allocationsBy.get(m.id) ?? [];
      const placement = facets.placementsBy.get(m.id)?.[0] ?? null;
      const episodes = facets.episodesBy.get(m.id) ?? [];
      const holds = facets.holdsBy.get(m.id) ?? [];
      const readiness = facets.readinessMap.get(m.id) ?? null;
      const derived = deriveMachineFacts(m, allocations, placement, episodes.length, readiness, now);
      const detail = detailOf(m);
      const intervals = this.buildIntervals(allocations, now, detail, refs);
      const facts = {
        readinessState: readiness?.state ?? null,
        activeHold: holds.length > 0 || (readiness?.activeHoldCount ?? 0) > 0,
        placement: placement !== null,
        maintenance: episodes.length > 0,
        registerActive: m.registerState === 'ACTIVE_ENTRY' && m.status === 'REGISTERED',
      };
      const cells = flatCells.map((c) => {
        const d = this.deriveCell(c.startUtc, c.endUtc, facts, intervals);
        return {
          date: days[c.dayIndex]?.date ?? '',
          hour: c.hour,
          startUtc: c.startUtc.toISOString(),
          endUtc: c.endUtc.toISOString(),
          state: d.state,
          states: d.states,
          partial: d.partial,
        };
      });
      return {
        machine: {
          id: m.id,
          code: m.code,
          name: m.name,
          subcategory: m.subcategory,
          ownershipType: m.ownershipType,
        },
        tier: detail ? 'detail' : 'busy',
        availabilityNow: derived.availabilityNow,
        flags: derived.flags,
        readinessState: readiness?.state ?? null,
        cells,
        intervals,
      };
    });

    return {
      window: {
        timeZone: tz.timeZone,
        timeZoneSource: tz.source,
        requestedAt: query.from.toISOString(),
        startUtc: windowStartUtc.toISOString(),
        endUtc: windowEndUtc.toISOString(),
        semantics:
          'Seven calendar days in the site timezone beginning with the requested date. Cells are wall-clock display groupings with exact UTC bounds; occupancy truth lives in intervals. Nothing here promises future availability — acceptance revalidates everything.',
        days,
      },
      site: { id: site.id, code: site.code, name: site.name },
      machines: machineOut,
      machineCount: machineOut.length,
      truncated,
      evaluatedAt: now.toISOString(),
    };
  }

  // ------------------------------------------------------------------
  // Category slot search — "JCB at Site A tomorrow 17:00–20:00".
  // ------------------------------------------------------------------
  async search(
    actor: ActorContext,
    companyId: string,
    query: {
      siteId: string;
      categoryId?: string | undefined;
      q?: string | undefined;
      from: Date;
      to: Date;
      limit: number;
    },
  ) {
    if (query.to <= query.from) fail('to', 'must be after from');
    if (query.to.getTime() - query.from.getTime() > MAX_SEARCH_SPAN_MS) {
      fail('to', 'slot span exceeds the seven-day maximum');
    }
    const coverage = await this.coverage.coverageFor(actor, companyId, OP_AVAILABILITY_VIEW);
    if (!coverage.allSites && !coverage.siteIds.has(query.siteId)) {
      // Outside coverage — empty candidate set, never a site-existence leak.
      return { candidates: [], evaluatedAt: new Date().toISOString() };
    }
    const detailCoverage = await this.coverage.coverageFor(actor, companyId, OP_SCHEDULE_VIEW);
    const detail = detailCoverage.allSites || detailCoverage.siteIds.has(query.siteId);

    const machines = await this.prisma.machine.findMany({
      where: {
        companyId,
        siteId: query.siteId,
        ...(query.categoryId !== undefined ? { categoryId: query.categoryId } : {}),
        ...(query.q !== undefined && query.q.trim() !== ''
          ? {
              OR: [
                { code: { contains: query.q.trim(), mode: 'insensitive' as const } },
                { name: { contains: query.q.trim(), mode: 'insensitive' as const } },
              ],
            }
          : {}),
        registerState: 'ACTIVE_ENTRY',
        status: 'REGISTERED',
      },
      select: MACHINE_SELECT,
      orderBy: [{ code: 'asc' }],
      take: MAX_MACHINES + 1,
    });
    const truncated = machines.length > MAX_MACHINES;
    const page = machines.slice(0, MAX_MACHINES);
    const now = new Date();
    const facets = await this.loadMachinesWithFacets(companyId, page, query.from, query.to);
    const candidates = page.map((m) => {
      const allocations = facets.allocationsBy.get(m.id) ?? [];
      const placement = facets.placementsBy.get(m.id)?.[0] ?? null;
      const episodes = facets.episodesBy.get(m.id) ?? [];
      const readiness = facets.readinessMap.get(m.id) ?? null;
      const derived = deriveMachineFacts(
        m,
        allocations,
        placement,
        episodes.length,
        readiness,
        now,
        { from: query.from, to: query.to },
      );
      const slot = derived.requestedSlot;
      return {
        machine: { id: m.id, code: m.code, name: m.name, subcategory: m.subcategory },
        availabilityNow: derived.availabilityNow,
        flags: detail ? derived.flags : derived.flags.filter((f) => !f.startsWith('REGISTER_')),
        readinessState: readiness?.state ?? null,
        slot: slot ?? { from: query.from.toISOString(), to: query.to.toISOString(), available: false, conflicts: [] },
      };
    });
    // Bookable-first ordering, stable by code — exact slot result per candidate.
    candidates.sort((a, b) => {
      if (a.slot.available !== b.slot.available) return a.slot.available ? -1 : 1;
      return a.machine.code < b.machine.code ? -1 : 1;
    });
    return {
      siteId: query.siteId,
      slot: { from: query.from.toISOString(), to: query.to.toISOString() },
      candidates,
      candidateCount: candidates.length,
      truncated,
      semantics:
        'Point-in-time evaluation only — a candidate marked available can be taken by a concurrent acceptance at any moment; the acceptance transaction is the only authority.',
      evaluatedAt: now.toISOString(),
    };
  }
}
