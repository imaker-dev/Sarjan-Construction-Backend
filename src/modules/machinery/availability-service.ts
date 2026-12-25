// Machine Booking M1 — availability browse. READ-ONLY: request submission,
// decisions, handover, and custody mutations are later milestones and have
// no HTTP surface here.
//
// Authorization (anchor rule): the caller needs MACHINERY_REQUEST_PORTAL at
// some scope (route gate). Coverage is then derived from departments where
// the caller effectively holds MACHINERY_AVAILABILITY_VIEW — membership,
// leadership inheritance, and scoped/direct grants all resolve through the
// standard operation evaluator, so operation disables, department
// deactivation, ended/future memberships, and employee suspension take
// effect at evaluation time. Company-wide MACHINERY_MACHINE_READ holders
// (tenant administration) bypass the department coverage — same bypass as
// the machine-asset list. The covered set is pushed INTO the paged query:
// unauthorized machines are never fetched, so pagination never counts them.
//
// Status derivation: every displayed fact is derived live — availabilityNow
// vs requestedSlot are separate fields; an overdue machine can also carry a
// safety hold (concurrent facts stay visible in `flags`/`facets`). Planned
// intervals never prove physical custody; scheduled end never proves
// return.

import type { Prisma, PrismaClient } from '@prisma/client';
import type { ActorContext } from '../organization/types.js';
import type { BatchMachineOperationEvaluator } from './types.js';
import { MachineryEntityNotFoundError, MachineryValidationError } from './errors.js';
import type { ReadableScopes } from '../access-control/service.js';
import {
  MACHINERY_REQUESTER_ROLE_KEY,
  PLACEMENT_ROLE_CATEGORY,
  TENANT_ROLE_TEMPLATES,
} from '../setup/role-templates.js';

const PERM_PORTAL = 'MACHINERY_REQUEST_PORTAL';
const PERM_MACHINE_READ = 'MACHINERY_MACHINE_READ';
const OP_AVAILABILITY_VIEW = 'MACHINERY_AVAILABILITY_VIEW';
const OP_SCHEDULE_VIEW = 'MACHINERY_SCHEDULE_VIEW';

/**
 * System roles approved for scope-only fleet reads (no department-operation
 * anchor required): tenant administration plus project leadership. Derived
 * from the seeded templates — a custom role can NEVER enter this set, so a
 * permission grant alone cannot mint an operation-bypass role.
 * Placement-gated roles (FINANCE/SAFETY/MACHINERY staff) and
 * MACHINERY_REQUESTER are deliberately excluded: their coverage resolves
 * only through the department-operation path so a dept-operation disable
 * always takes effect at evaluation time.
 */
const APPROVED_READ_ROLE_KEYS: ReadonlySet<string> = new Set<string>([
  'COMPANY_OWNER',
  'HO_ADMIN',
  ...TENANT_ROLE_TEMPLATES.filter(
    (t) =>
      PLACEMENT_ROLE_CATEGORY[t.key] === undefined &&
      t.key !== MACHINERY_REQUESTER_ROLE_KEY &&
      (t.permissions.includes(PERM_PORTAL) || t.permissions.includes(PERM_MACHINE_READ)),
  ).map((t) => t.key),
]);

function fail(field: string, message: string): never {
  throw new MachineryValidationError(field, message);
}

export interface AvailabilityAuthorizer {
  resolveReadableScopes: (
    principalId: string,
    key: string,
    companyId: string,
  ) => Promise<ReadableScopes | null>;
}

interface Readiness {
  machineId: string;
  state: 'READY' | 'READY_WITH_ADVISORY' | 'NOT_READY' | 'UNKNOWN_CONFIGURATION_GAP';
  blockers: { code: string; detail: string }[];
  advisories: { code: string; detail: string }[];
  configurationGaps: { code: string; detail: string }[];
  activeHoldCount: number;
  openCriticalDefects: number;
  evaluatedAt: string;
}

export interface AvailabilityReadinessEvaluator {
  evaluateReadinessBatch(
    companyId: string,
    machineIds: string[],
    now: Date,
  ): Promise<Map<string, Readiness>>;
}

export interface AvailabilityListFilter {
  siteId?: string | undefined;
  projectId?: string | undefined;
  categoryId?: string | undefined;
  ownershipType?: string | undefined;
  condition?: string | undefined;
  q?: string | undefined;
  from?: Date | undefined;
  to?: Date | undefined;
  availableOnly?: boolean | undefined;
  cursor?: string | undefined;
  limit: number;
}

const MACHINE_SELECT = {
  id: true,
  code: true,
  name: true,
  subcategory: true,
  registerState: true,
  status: true,
  initialCondition: true,
  conditionRemarks: true,
  categoryId: true,
  siteId: true,
  projectId: true,
  departmentId: true,
  ownershipType: true,
  updatedAt: true,
  version: true,
} satisfies Prisma.MachineSelect;

type MachineRow = Prisma.MachineGetPayload<{ select: typeof MACHINE_SELECT }>;

const ALLOCATION_SELECT = {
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
  workStartedAt: true,
  workFinishedAt: true,
  returnedAt: true,
  returnConfirmedAt: true,
  actualReleaseAt: true,
  lateReturnFlaggedAt: true,
} satisfies Prisma.MachineAllocationSelect;

type AllocationRow = Prisma.MachineAllocationGetPayload<{ select: typeof ALLOCATION_SELECT }>;

/** Allocation states that occupy the machine (planned or physical). */
const BUSY_STATUSES = ['RESERVED', 'HANDED_OVER', 'IN_USE'] as const;
/** Open physical custody — independent of planned interval bounds. */
const CUSTODY_STATUSES = ['HANDED_OVER', 'IN_USE'] as const;

export type AvailabilityNow =
  | 'AVAILABLE'
  | 'RESERVED_NOW'
  | 'HANDED_OVER'
  | 'IN_USE'
  | 'LATE_RETURN'
  | 'AWAITING_RETURN_CONFIRM'
  | 'IN_GARAGE'
  | 'UNDER_MAINTENANCE'
  | 'SAFETY_HOLD'
  | 'NOT_READY'
  | 'UNKNOWN_CONFIGURATION'
  | 'UNAVAILABLE';

const OWNERSHIP_TYPES = new Set([
  'COMPANY_OWNED',
  'RENTED',
  'CLIENT_PROVIDED',
  'SUBCONTRACTOR_PROVIDED',
]);
const CONDITIONS = new Set(['NEW', 'GOOD', 'FAIR', 'POOR', 'DAMAGED']);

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

const overlaps = (aStart: Date, aEnd: Date, bStart: Date, bEnd: Date) =>
  aStart < bEnd && bStart < aEnd;

/** Keyset cursor for the schedule timeline (effectiveStartAt asc, id asc). */
function encodeScheduleCursor(effectiveStartAt: Date, id: string): string {
  return Buffer.from(
    JSON.stringify({ s: effectiveStartAt.toISOString(), id }),
    'utf8',
  ).toString('base64url');
}
function decodeScheduleCursor(cursor: string): { effectiveStartAt: Date; id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      s?: unknown;
      id?: unknown;
    };
    if (typeof parsed.s !== 'string' || typeof parsed.id !== 'string') throw new Error('bad');
    const effectiveStartAt = new Date(parsed.s);
    if (Number.isNaN(effectiveStartAt.getTime())) throw new Error('bad');
    return { effectiveStartAt, id: parsed.id };
  } catch {
    throw new MachineryValidationError('cursor', 'is not a valid schedule cursor');
  }
}

export class MachineAvailabilityService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly authorizer: AvailabilityAuthorizer,
    private readonly batchEvaluator: BatchMachineOperationEvaluator,
    private readonly readiness: AvailabilityReadinessEvaluator,
  ) {}

  // ------------------------------------------------------------------
  // Coverage: sites the caller may browse for the required operation.
  //   coverage = approvedSystemRoleScopes ∪ (opCoverage ∩ apiScopes)
  // `opKey` is MACHINERY_AVAILABILITY_VIEW for availability reads and
  // MACHINERY_SCHEDULE_VIEW for schedule reads.
  //
  // Intersection rule: an API-permission scope and an effective operation
  // must agree — an API grant at Site A plus an operation anchored at
  // Site B authorizes neither, so a custom role can never smuggle coverage
  // past the operation check. Approved system roles (tenant admin, project
  // leadership) keep their scope-read path without a fake membership.
  // ------------------------------------------------------------------
  private async resolveCoverage(
    actor: ActorContext,
    companyId: string,
    opKey: string,
  ): Promise<{ allSites: boolean; siteIds: Set<string> }> {
    const now = new Date();

    // (a) Approved system-role scopes — explicit allowlist, isSystem roles,
    // temporal + revocation validation. Unrestricted tenant roles
    // (COMPANY_OWNER / HO_ADMIN) carry COMPANY scope here.
    const roleGrants = await this.prisma.roleAssignment.findMany({
      where: {
        companyId,
        principalId: actor.actorId,
        revokedAt: null,
        OR: [{ effectiveFrom: null }, { effectiveFrom: { lte: now } }],
        AND: [{ OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }] }],
        role: { isSystem: true, key: { in: [...APPROVED_READ_ROLE_KEYS] } },
      },
      select: { scopeType: true, siteId: true, projectId: true, headOfficeId: true },
    });

    // (b) API-permission readable scopes — both machinery read keys merged.
    const [portalScopes, readScopes] = await Promise.all([
      this.authorizer.resolveReadableScopes(actor.actorId, PERM_PORTAL, companyId),
      this.authorizer.resolveReadableScopes(actor.actorId, PERM_MACHINE_READ, companyId),
    ]);

    // (c) Operation-anchored coverage — membership, leadership-inherited
    // departments, and scoped/direct operation grants resolve through the
    // batch evaluator; disables, deactivation, ended/future memberships,
    // and suspension take effect at evaluation time.
    const departments = await this.prisma.department.findMany({
      where: { companyId, status: 'ACTIVE' },
      select: {
        id: true,
        scopeType: true,
        siteId: true,
        projectId: true,
        baseHeadOfficeId: true,
      },
    });
    const eligible =
      departments.length === 0
        ? new Map<string, true>()
        : await this.batchEvaluator(
            actor,
            companyId,
            opKey,
            departments.map((d) => d.id),
          );

    // Expand every scope set to concrete site ids against the same site
    // projection, then apply the intersection rule.
    const siteRows = await this.prisma.site.findMany({
      where: { companyId },
      select: { id: true, projectId: true, project: { select: { headOfficeId: true } } },
    });
    const expandScopes = (scope: {
      companyWide: boolean;
      siteIds: Set<string>;
      projectIds: Set<string>;
      headOfficeIds: Set<string>;
    }): Set<string> => {
      if (scope.companyWide) return new Set(siteRows.map((s) => s.id));
      const out = new Set<string>();
      for (const s of siteRows) {
        if (
          scope.siteIds.has(s.id) ||
          scope.projectIds.has(s.projectId) ||
          scope.headOfficeIds.has(s.project.headOfficeId)
        ) {
          out.add(s.id);
        }
      }
      return out;
    };

    const approvedScopes = {
      companyWide: false,
      siteIds: new Set<string>(),
      projectIds: new Set<string>(),
      headOfficeIds: new Set<string>(),
    };
    const opScopes = {
      companyWide: false,
      siteIds: new Set<string>(),
      projectIds: new Set<string>(),
      headOfficeIds: new Set<string>(),
    };
    const absorbScope = (
      into: typeof opScopes,
      s: {
        scopeType: string;
        siteId: string | null;
        projectId: string | null;
        baseHeadOfficeId?: string | null;
        headOfficeId?: string | null;
      },
    ) => {
      if (s.scopeType === 'COMPANY') into.companyWide = true;
      else if (s.scopeType === 'SITE' && s.siteId !== null) into.siteIds.add(s.siteId);
      else if (s.scopeType === 'PROJECT' && s.projectId !== null)
        into.projectIds.add(s.projectId);
      else if (s.scopeType === 'HEAD_OFFICE') {
        const hoId = s.baseHeadOfficeId ?? s.headOfficeId ?? null;
        if (hoId !== null) into.headOfficeIds.add(hoId);
      }
    };
    for (const g of roleGrants) absorbScope(approvedScopes, g);
    for (const d of departments) {
      if (eligible.has(d.id)) absorbScope(opScopes, d);
    }

    const apiScopes = {
      companyWide: (portalScopes?.companyWide ?? false) || (readScopes?.companyWide ?? false),
      siteIds: new Set<string>([
        ...(portalScopes?.siteIds ?? []),
        ...(readScopes?.siteIds ?? []),
      ]),
      projectIds: new Set<string>([
        ...(portalScopes?.projectIds ?? []),
        ...(readScopes?.projectIds ?? []),
      ]),
      headOfficeIds: new Set<string>([
        ...(portalScopes?.headOfficeIds ?? []),
        ...(readScopes?.headOfficeIds ?? []),
      ]),
    };

    if (approvedScopes.companyWide) return { allSites: true, siteIds: new Set() };
    const approvedSites = expandScopes(approvedScopes);
    const opSites = expandScopes(opScopes);
    const apiSites = expandScopes(apiScopes);
    const siteIds = new Set(approvedSites);
    for (const id of opSites) {
      if (apiSites.has(id)) siteIds.add(id);
    }
    return { allSites: false, siteIds };
  }

  // ------------------------------------------------------------------
  // Reference + facet loads (batched — constant query count per page).
  // ------------------------------------------------------------------
  private async loadContext(companyId: string, machineIds: string[]) {
    const [allocations, placements, episodes, holds] = await Promise.all([
      this.prisma.machineAllocation.findMany({
        where: { companyId, machineId: { in: machineIds }, status: { in: [...BUSY_STATUSES] } },
        select: ALLOCATION_SELECT,
      }),
      this.prisma.machinePlacement.findMany({
        where: { companyId, machineId: { in: machineIds }, status: 'OPEN' },
        select: { id: true, machineId: true, kind: true, placedAt: true },
      }),
      this.prisma.machineMaintenanceEpisode.findMany({
        where: { companyId, machineId: { in: machineIds }, status: { not: 'CLOSED' } },
        select: { id: true, machineId: true, status: true },
      }),
      this.prisma.machineSafetyHold.findMany({
        where: { companyId, machineId: { in: machineIds }, status: 'ACTIVE' },
        select: { id: true, machineId: true, source: true, provisional: true, appliedAt: true },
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
    return {
      allocationsBy: groupBy(allocations),
      placementsBy: groupBy(placements),
      episodesBy: groupBy(episodes),
      holdsBy: groupBy(holds),
    };
  }

  // ------------------------------------------------------------------
  // Derivation — concurrent facts never collapse into one label.
  // ------------------------------------------------------------------
  private derive(
    machine: MachineRow,
    allocations: AllocationRow[],
    placement: { id: string; kind: string; placedAt: Date } | null,
    openEpisodeCount: number,
    readiness: Readiness | null,
    now: Date,
    slot?: { from: Date; to: Date },
  ) {
    const flags: string[] = [];
    // Custody = status only. `returnedAt` records a return SUBMISSION — the
    // machine remains in custody until an authorized confirmation flips the
    // status to COMPLETED (the DB custody indexes agree).
    const inCustody = allocations.find((a) =>
      CUSTODY_STATUSES.includes(a.status as never),
    );
    const awaitingConfirm = inCustody !== undefined && inCustody.returnedAt !== null;
    const late =
      inCustody !== undefined && inCustody.effectiveEndAt < now && !awaitingConfirm;
    const workFinishedPendingReturn =
      inCustody?.status === 'IN_USE' &&
      inCustody.workFinishedAt !== null &&
      inCustody.returnedAt === null;
    const coveringReservation = allocations.find(
      (a) =>
        a.status === 'RESERVED' &&
        a.handoverAt === null &&
        a.effectiveStartAt <= now &&
        now < a.effectiveEndAt,
    );
    const futureReservations = allocations
      .filter((a) => a.status === 'RESERVED' && a.effectiveStartAt > now)
      .sort((a, b) => a.effectiveStartAt.getTime() - b.effectiveStartAt.getTime());

    if (late) flags.push('LATE_RETURN');
    if (awaitingConfirm) flags.push('AWAITING_RETURN_CONFIRMATION');
    if (workFinishedPendingReturn) flags.push('WORK_FINISHED_PENDING_RETURN');
    if (inCustody !== undefined && !late) {
      flags.push(inCustody.status === 'HANDED_OVER' ? 'HANDED_OVER' : 'IN_USE');
    }
    if (coveringReservation !== undefined) flags.push('RESERVED_NOW');
    if (futureReservations.length > 0) flags.push('RESERVED_FUTURE');
    if (placement !== null) flags.push('IN_GARAGE_OR_WORKSHOP');
    if (openEpisodeCount > 0) flags.push('MAINTENANCE_OPEN');
    if (readiness !== null && readiness.activeHoldCount > 0) flags.push('SAFETY_HOLD');
    if (readiness !== null && readiness.openCriticalDefects > 0) flags.push('CRITICAL_DEFECT');
    if (machine.registerState !== 'ACTIVE_ENTRY') {
      flags.push(`REGISTER_${machine.registerState ?? 'NONE'}`);
    }

    // Primary label — precedence keeps the most actionable state first;
    // the full fact set stays in `flags` so nothing is hidden.
    const availabilityNow: AvailabilityNow =
      machine.registerState !== 'ACTIVE_ENTRY' || machine.status !== 'REGISTERED'
        ? 'UNAVAILABLE'
        : readiness === null
          ? 'UNKNOWN_CONFIGURATION'
          : readiness.state === 'NOT_READY'
            ? readiness.activeHoldCount > 0
              ? 'SAFETY_HOLD'
              : placement !== null
                ? 'IN_GARAGE'
                : 'NOT_READY'
            : readiness.state === 'UNKNOWN_CONFIGURATION_GAP'
              ? 'UNKNOWN_CONFIGURATION'
              : late
                ? 'LATE_RETURN'
                : awaitingConfirm
                  ? 'AWAITING_RETURN_CONFIRM'
                  : inCustody !== undefined
                    ? inCustody.status === 'HANDED_OVER'
                      ? 'HANDED_OVER'
                      : 'IN_USE'
                  : coveringReservation !== undefined
                    ? 'RESERVED_NOW'
                    : placement !== null
                      ? 'IN_GARAGE'
                      : openEpisodeCount > 0
                        ? 'UNDER_MAINTENANCE'
                        : 'AVAILABLE';

    // Busy interval estimate — effective range only; scheduled end never
    // proves return, and overdue open custody reports `null` (unknown
    // expected release is genuinely unknown — never advertise availability
    // merely because the planned interval ended).
    const busyAllocation = inCustody ?? coveringReservation;
    const estimatedNextAvailableAt =
      availabilityNow === 'UNAVAILABLE'
        ? null
        : busyAllocation === undefined
          ? null
          : inCustody !== undefined && inCustody.effectiveEndAt < now
            ? null
            : busyAllocation.effectiveEndAt.toISOString();

    // Requested-slot evaluation — planned overlaps plus live custody and
    // readiness are independent blockers.
    let requestedSlot: {
      from: string;
      to: string;
      available: boolean;
      conflicts: { code: string; from: string; to: string }[];
    } | null = null;
    if (slot !== undefined) {
      const conflicts: { code: string; from: string; to: string }[] = [];
      for (const a of allocations) {
        if (overlaps(a.effectiveStartAt, a.effectiveEndAt, slot.from, slot.to)) {
          conflicts.push({
            code:
              a.status === 'RESERVED'
                ? 'RESERVATION_OVERLAP'
                : 'ALLOCATION_ACTIVE_IN_WINDOW',
            from: a.effectiveStartAt.toISOString(),
            to: a.effectiveEndAt.toISOString(),
          });
        }
      }
      if (readiness !== null && readiness.state === 'NOT_READY') {
        conflicts.push({ code: 'READINESS_NOT_READY', from: '', to: '' });
      } else if (readiness !== null && readiness.state === 'UNKNOWN_CONFIGURATION_GAP') {
        conflicts.push({ code: 'READINESS_CONFIGURATION_GAP', from: '', to: '' });
      }
      if (
        machine.registerState !== 'ACTIVE_ENTRY' ||
        machine.status !== 'REGISTERED'
      ) {
        conflicts.push({ code: 'REGISTER_NOT_ACTIVE', from: '', to: '' });
      }
      requestedSlot = {
        from: slot.from.toISOString(),
        to: slot.to.toISOString(),
        available: conflicts.length === 0,
        conflicts,
      };
    }

    return {
      availabilityNow,
      flags,
      late,
      custody: inCustody ?? null,
      coveringReservation: coveringReservation ?? null,
      futureReservation: futureReservations[0] ?? null,
      estimatedNextAvailableAt,
      requestedSlot,
    };
  }

  // ------------------------------------------------------------------
  // DTO — safe shared summary. No storage paths, private report text,
  // financial fields, or contact details.
  // ------------------------------------------------------------------
  private toItem(
    machine: MachineRow,
    ctx: {
      site: { id: string; code: string; name: string } | null;
      category: { id: string; key: string; name: string } | null;
      photoDocumentId: string | null;
      allocationRefs: {
        departments: Map<string, { id: string; code: string; name: string }>;
        employees: Map<string, { id: string; employeeCode: string; displayName: string }>;
      };
    },
    derived: ReturnType<MachineAvailabilityService['derive']>,
    readiness: Readiness | null,
    placement: { id: string; kind: string; placedAt: Date } | null,
    openEpisodeCount: number,
    now: Date,
  ) {
    const allocSummary = (a: AllocationRow | null) =>
      a === null
        ? null
        : {
            allocationId: a.id,
            code: a.code,
            status: a.status,
            reservedStartAt: a.reservedStartAt.toISOString(),
            reservedEndAt: a.reservedEndAt.toISOString(),
            effectiveStartAt: a.effectiveStartAt.toISOString(),
            effectiveEndAt: a.effectiveEndAt.toISOString(),
            requestingDepartment: ctx.allocationRefs.departments.get(a.requestingDepartmentId) ?? null,
            operator:
              a.operatorEmployeeId !== null
                ? (ctx.allocationRefs.employees.get(a.operatorEmployeeId) ?? null)
                : null,
            handoverAt: a.handoverAt?.toISOString() ?? null,
            workStartedAt: a.workStartedAt?.toISOString() ?? null,
            workFinishedAt: a.workFinishedAt?.toISOString() ?? null,
            returnedAt: a.returnedAt?.toISOString() ?? null,
            late: a.effectiveEndAt < now && a.returnedAt === null,
          };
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
      readiness:
        readiness === null
          ? null
          : {
              state: readiness.state,
              blockerCodes: readiness.blockers.map((b) => b.code),
              advisoryCodes: readiness.advisories.map((a) => a.code),
              configurationGapCodes: readiness.configurationGaps.map((g) => g.code),
              activeHoldCount: readiness.activeHoldCount,
              openCriticalDefects: readiness.openCriticalDefects,
            },
      placement:
        placement === null
          ? null
          : { kind: placement.kind, placedAt: placement.placedAt.toISOString() },
      openMaintenanceEpisodes: openEpisodeCount,
      currentAllocation: allocSummary(derived.custody ?? derived.coveringReservation),
      nextReservation: allocSummary(derived.futureReservation),
      availabilityNow: derived.availabilityNow,
      flags: derived.flags,
      requestedSlot: derived.requestedSlot,
      estimatedNextAvailableAt: derived.estimatedNextAvailableAt,
      evaluatedAt: now.toISOString(),
    };
  }

  /** Shared post-fetch enrichment for a page of machine rows. */
  private async enrich(
    companyId: string,
    machines: MachineRow[],
    now: Date,
    slot?: { from: Date; to: Date },
  ) {
    const ids = machines.map((m) => m.id);
    const [context, readinessMap, sites, categories, photos] = await Promise.all([
      this.loadContext(companyId, ids),
      this.readiness.evaluateReadinessBatch(companyId, ids, now),
      this.prisma.site.findMany({
        where: { companyId, id: { in: [...new Set(machines.map((m) => m.siteId))] } },
        select: { id: true, code: true, name: true },
      }),
      this.prisma.machineryCategory.findMany({
        where: { companyId, id: { in: [...new Set(machines.map((m) => m.categoryId))] } },
        select: { id: true, key: true, name: true },
      }),
      this.prisma.machinePhoto.findMany({
        where: { companyId, machineId: { in: ids }, isPrimary: true },
        select: { machineId: true, documentId: true },
      }),
    ]);
    // Reference rows for allocation DTOs — bounded by the page's allocations.
    const allAllocs = machines.flatMap((m) => context.allocationsBy.get(m.id) ?? []);
    const deptIds = [...new Set(allAllocs.map((a) => a.requestingDepartmentId))];
    const empIds = [
      ...new Set(allAllocs.flatMap((a) => (a.operatorEmployeeId === null ? [] : [a.operatorEmployeeId]))),
    ];
    const [departments, employees] = await Promise.all([
      deptIds.length === 0
        ? Promise.resolve([])
        : this.prisma.department.findMany({
            where: { companyId, id: { in: deptIds } },
            select: { id: true, code: true, name: true },
          }),
      empIds.length === 0
        ? Promise.resolve([])
        : this.prisma.employee.findMany({
            where: { companyId, id: { in: empIds } },
            select: { id: true, employeeCode: true, displayName: true },
          }),
    ]);
    const siteBy = new Map(sites.map((s) => [s.id, s]));
    const categoryBy = new Map(categories.map((c) => [c.id, c]));
    const photoBy = new Map(photos.map((p) => [p.machineId, p.documentId]));
    const refs = {
      departments: new Map(departments.map((d) => [d.id, d])),
      employees: new Map(employees.map((e) => [e.id, e])),
    };
    return machines.map((m) => {
      const readiness = readinessMap.get(m.id) ?? null;
      const allocations = context.allocationsBy.get(m.id) ?? [];
      const placement = context.placementsBy.get(m.id)?.[0] ?? null;
      const openEpisodeCount = (context.episodesBy.get(m.id) ?? []).length;
      const derived = this.derive(m, allocations, placement, openEpisodeCount, readiness, now, slot);
      return this.toItem(
        m,
        {
          site: siteBy.get(m.siteId) ?? null,
          category: categoryBy.get(m.categoryId) ?? null,
          photoDocumentId: photoBy.get(m.id) ?? null,
          allocationRefs: refs,
        },
        derived,
        readiness,
        placement,
        openEpisodeCount,
        now,
      );
    });
  }

  // ------------------------------------------------------------------
  // Reads
  // ------------------------------------------------------------------
  async list(actor: ActorContext, companyId: string, filter: AvailabilityListFilter) {
    if (filter.ownershipType !== undefined && !OWNERSHIP_TYPES.has(filter.ownershipType)) {
      fail('ownershipType', 'unknown ownership type');
    }
    if (filter.condition !== undefined && !CONDITIONS.has(filter.condition)) {
      fail('condition', 'unknown condition');
    }
    const slot =
      filter.from !== undefined || filter.to !== undefined
        ? (() => {
            if (filter.from === undefined || filter.to === undefined) {
              fail('from/to', 'both from and to are required for a requested slot');
            }
            if (filter.to <= filter.from) fail('to', 'must be after from');
            return { from: filter.from, to: filter.to };
          })()
        : undefined;
    const now = new Date();
    const coverage = await this.resolveCoverage(actor, companyId, OP_AVAILABILITY_VIEW);
    if (!coverage.allSites && coverage.siteIds.size === 0) {
      // No effective availability operation anywhere — empty, never a leak.
      return { items: [], nextCursor: null, evaluatedAt: now.toISOString() };
    }

    const where: Prisma.MachineWhereInput = {
      companyId,
      ...(coverage.allSites ? {} : { siteId: { in: [...coverage.siteIds] } }),
      ...(filter.siteId !== undefined
        ? coverage.allSites || coverage.siteIds.has(filter.siteId)
          ? { siteId: filter.siteId }
          : { siteId: { in: [] } } // unauthorized site filter → zero rows, never widened
        : {}),
      ...(filter.projectId !== undefined ? { projectId: filter.projectId } : {}),
      ...(filter.categoryId !== undefined ? { categoryId: filter.categoryId } : {}),
      ...(filter.ownershipType !== undefined
        ? { ownershipType: filter.ownershipType as never }
        : {}),
      ...(filter.condition !== undefined
        ? { initialCondition: filter.condition as never }
        : {}),
      ...(filter.q !== undefined
        ? {
            OR: [
              { code: { contains: filter.q, mode: 'insensitive' } },
              { name: { contains: filter.q, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    // The siteId coverage constraint already bounds every result — projectId
    // / siteId filters can only narrow, never widen.
    const cursor = filter.cursor !== undefined ? decodeCursor(filter.cursor) : undefined;
    const limit = filter.limit;
    const items: ReturnType<MachineAvailabilityService['toItem']>[] = [];
    let scanCursor = cursor;
    let exhausted = false;

    // availableOnly is derivation-dependent (readiness is computed), so it
    // cannot be expressed in SQL. Over-fetch in bounded batches: every page
    // of machines is evaluated and filtered, and the scan continues until
    // `limit` visible rows are collected or the fleet is exhausted —
    // post-filtering a single page would hide eligible machines on later
    // pages.
    while (items.length < limit && !exhausted) {
      const rows = await this.prisma.machine.findMany({
        where: {
          ...where,
          ...(scanCursor !== undefined
            ? {
                OR: [
                  { updatedAt: { lt: scanCursor.updatedAt } },
                  { updatedAt: scanCursor.updatedAt, id: { lt: scanCursor.id } },
                ],
              }
            : {}),
        },
        select: MACHINE_SELECT,
        orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
        take: limit,
      });
      if (rows.length === 0) {
        exhausted = true;
        break;
      }
      const page = await this.enrich(companyId, rows, now, slot);
      for (const item of page) {
        if (items.length >= limit) break;
        if (filter.availableOnly === true) {
          const ok =
            slot !== undefined
              ? item.requestedSlot?.available === true
              : item.availabilityNow === 'AVAILABLE';
          if (!ok) continue;
        }
        items.push(item);
      }
      if (rows.length < limit) {
        exhausted = true;
      } else {
        const last = rows[rows.length - 1];
        if (last !== undefined) {
          scanCursor = { updatedAt: last.updatedAt, id: last.id };
        }
      }
    }
    const nextCursor =
      !exhausted && scanCursor !== undefined
        ? encodeCursor(scanCursor.updatedAt, scanCursor.id)
        : null;
    return { items, nextCursor, evaluatedAt: now.toISOString() };
  }

  async get(actor: ActorContext, companyId: string, machineId: string, slot?: { from: Date; to: Date }) {
    const now = new Date();
    const machine = await this.prisma.machine.findFirst({
      where: { id: machineId, companyId },
      select: MACHINE_SELECT,
    });
    if (machine === null) throw new MachineryEntityNotFoundError('MACHINE');
    const coverage = await this.resolveCoverage(actor, companyId, OP_AVAILABILITY_VIEW);
    if (!coverage.allSites && !coverage.siteIds.has(machine.siteId)) {
      throw new MachineryEntityNotFoundError('MACHINE');
    }
    const [item] = await this.enrich(companyId, [machine], now, slot);
    return { item, evaluatedAt: now.toISOString() };
  }

  /** Maximum schedule window span — keeps the range lookup index-bounded. */
  private static readonly SCHEDULE_MAX_SPAN_MS = 731 * 24 * 60 * 60 * 1000;

  async schedule(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    window: {
      from?: Date | undefined;
      to?: Date | undefined;
      cursor?: string | undefined;
      limit: number;
    },
  ) {
    // Window semantics: both bounds → closed-overlapping lookup (to > from
    // and span <= ~2 years); `from` alone → upcoming open-ended; `to` alone
    // → history before that bound; neither → full timeline (still paged).
    if (window.from !== undefined && window.to !== undefined) {
      if (window.to <= window.from) fail('to', 'must be after from');
      if (window.to.getTime() - window.from.getTime() > MachineAvailabilityService.SCHEDULE_MAX_SPAN_MS) {
        fail('to', 'window span exceeds the maximum of 731 days');
      }
    }
    const now = new Date();
    const machine = await this.prisma.machine.findFirst({
      where: { id: machineId, companyId },
      select: MACHINE_SELECT,
    });
    if (machine === null) throw new MachineryEntityNotFoundError('MACHINE');
    const coverage = await this.resolveCoverage(actor, companyId, OP_SCHEDULE_VIEW);
    if (!coverage.allSites && !coverage.siteIds.has(machine.siteId)) {
      throw new MachineryEntityNotFoundError('MACHINE');
    }
    const cursor = window.cursor !== undefined ? decodeScheduleCursor(window.cursor) : undefined;
    const take = window.limit + 1;
    const [allocations, placements, episodes, holds] = await Promise.all([
      this.prisma.machineAllocation.findMany({
        where: {
          companyId,
          machineId,
          status: { in: [...BUSY_STATUSES] },
          ...(window.from !== undefined && window.to !== undefined
            ? { effectiveStartAt: { lt: window.to }, effectiveEndAt: { gt: window.from } }
            : window.from !== undefined
              ? { effectiveEndAt: { gt: window.from } }
              : window.to !== undefined
                ? { effectiveStartAt: { lt: window.to } }
                : {}),
          ...(cursor !== undefined
            ? {
                OR: [
                  { effectiveStartAt: { gt: cursor.effectiveStartAt } },
                  { effectiveStartAt: cursor.effectiveStartAt, id: { gt: cursor.id } },
                ],
              }
            : {}),
        },
        select: ALLOCATION_SELECT,
        orderBy: [{ effectiveStartAt: 'asc' }, { id: 'asc' }],
        take,
      }),
      this.prisma.machinePlacement.findMany({
        where: { companyId, machineId, status: 'OPEN' },
        select: { id: true, kind: true, placedAt: true },
      }),
      this.prisma.machineMaintenanceEpisode.findMany({
        where: { companyId, machineId, status: { not: 'CLOSED' } },
        select: { id: true, status: true },
      }),
      this.prisma.machineSafetyHold.findMany({
        where: { companyId, machineId, status: 'ACTIVE' },
        select: { id: true, source: true, provisional: true, appliedAt: true },
      }),
    ]);
    const [item] = await this.enrich(companyId, [machine], now);
    const refIds = {
      dept: [...new Set(allocations.map((a) => a.requestingDepartmentId))],
      emp: [
        ...new Set(
          allocations.flatMap((a) => (a.operatorEmployeeId === null ? [] : [a.operatorEmployeeId])),
        ),
      ],
    };
    const [departments, employees] = await Promise.all([
      refIds.dept.length === 0
        ? Promise.resolve([])
        : this.prisma.department.findMany({
            where: { companyId, id: { in: refIds.dept } },
            select: { id: true, code: true, name: true },
          }),
      refIds.emp.length === 0
        ? Promise.resolve([])
        : this.prisma.employee.findMany({
            where: { companyId, id: { in: refIds.emp } },
            select: { id: true, employeeCode: true, displayName: true },
          }),
    ]);
    const deptBy = new Map(departments.map((d) => [d.id, d]));
    const empBy = new Map(employees.map((e) => [e.id, e]));
    const page = allocations.slice(0, window.limit);
    const lastOfPage = page[page.length - 1];
    return {
      machine: item?.machine,
      site: item?.site,
      availabilityNow: item?.availabilityNow,
      flags: item?.flags,
      readiness: item?.readiness,
      timeline: page.map((a) => ({
        allocationId: a.id,
        code: a.code,
        status: a.status,
        reservedStartAt: a.reservedStartAt.toISOString(),
        reservedEndAt: a.reservedEndAt.toISOString(),
        effectiveStartAt: a.effectiveStartAt.toISOString(),
        effectiveEndAt: a.effectiveEndAt.toISOString(),
        requestingDepartment: deptBy.get(a.requestingDepartmentId) ?? null,
        operator:
          a.operatorEmployeeId !== null ? (empBy.get(a.operatorEmployeeId) ?? null) : null,
        handoverAt: a.handoverAt?.toISOString() ?? null,
        workStartedAt: a.workStartedAt?.toISOString() ?? null,
        workFinishedAt: a.workFinishedAt?.toISOString() ?? null,
        returnedAt: a.returnedAt?.toISOString() ?? null,
        returnConfirmedAt: a.returnConfirmedAt?.toISOString() ?? null,
        late: a.effectiveEndAt < now && a.returnedAt === null,
      })),
      openPlacements: placements,
      openMaintenanceEpisodes: episodes,
      activeHolds: holds.map((h) => ({
        id: h.id,
        source: h.source,
        provisional: h.provisional,
        appliedAt: h.appliedAt.toISOString(),
      })),
      // Resume AFTER the last returned row — a cursor that points at the
      // tail row itself would silently drop it.
      nextCursor:
        allocations.length > window.limit && lastOfPage !== undefined
          ? encodeScheduleCursor(lastOfPage.effectiveStartAt, lastOfPage.id)
          : null,
      evaluatedAt: now.toISOString(),
    };
  }
}
