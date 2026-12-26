// Machine Booking M3+M4 — reservation surfaces and the allocation
// operational lifecycle (custody). An allocation starts as the confirmed
// reservation (RESERVED); M4 adds the custody chain:
//
//   RESERVED → handover (HANDED_OVER) → start (IN_USE)
//            → work-finish (stays IN_USE) → return-submission (custody open)
//            → return-confirmation (COMPLETED — custody released)
//
// plus return-without-start, operator assign/reassign/end, extension
// proposals/decisions, pre-handover reschedule, early release, and no-show.
//
// Custody truth: `status ∈ {HANDED_OVER,IN_USE}` is the ONLY open-custody
// state — the DB partial unique indexes (machine_one_open_custody,
// operator_one_open_custody) cover exactly those states, so return
// submission (returnedAt set, status unchanged) never frees custody; only
// the authorized confirmation flips status → COMPLETED. Scheduled end
// passing never proves return: overdue custody stays open and blocks the
// next handover. `actualReleaseAt` is the server time custody was released;
// workStartedAt/workFinishedAt/returnedAt are user-reported event times —
// server recording time lives on each MachineAllocationEvent.createdAt.
//
// Serialization: every custody mutation takes the same machine-row
// FOR UPDATE lock used by M3 acceptance and B1/B3 safety/clearance writes,
// then a guarded status+version update; PostgreSQL exclusion/unique
// constraints remain the final arbiter and are mapped post-rollback.
// Retry identity: every mutation command records `{action}:{idempotencyKey}`
// + a payload fingerprint on its MachineAllocationEvent — a retried earlier
// command is recognized even after later commands advanced the version.
//
// Authority: machinery-side ops anchor at the backing machinery department;
// requester-side recordings (start, work-finish, return submission,
// extension request) accept the op at the machinery OR the requesting
// department — the op is still required, role names alone grant nothing.
// All reads/mutations intersect the caller's API-permission scope with the
// allocation site.

import { createHash, randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import type { ActorContext } from '../organization/types.js';
import { auditEntry } from '../organization/service.js';
import {
  AppError,
  DetailedValidationError,
  ForbiddenError,
} from '../../common/errors/app-error.js';
import {
  MachineryEntityNotFoundError,
  MachineryValidationError,
  MachineryVersionConflictError,
} from './errors.js';
import type {
  RequestCompetencyEvaluator,
  RequestOperationAccess,
  RequestReadinessGate,
} from './request-service.js';
import { findingKeyForDamage } from './inspection/validation.js';

const OP_ALLOCATION_VIEW = 'MACHINERY_ALLOCATION_VIEW';
const OP_ALLOCATION_CANCEL = 'MACHINERY_ALLOCATION_CANCEL';
const OP_ARRIVAL_CONFIRM = 'MACHINERY_ARRIVAL_CONFIRM';
const OP_OPERATION_START = 'MACHINERY_OPERATION_START';
const OP_PROGRESS_RECORD = 'MACHINERY_OPERATION_PROGRESS_RECORD';
const OP_OPERATION_CLOSE = 'MACHINERY_OPERATION_CLOSE';
const OP_SCHEDULE_ADJUST = 'MACHINERY_SCHEDULE_ADJUST';
const OP_EXTENSION_REQUEST = 'MACHINERY_OPERATION_EXTENSION_REQUEST';
const OP_EXTENSION_APPROVE = 'MACHINERY_OPERATION_EXTENSION_APPROVE';
const OP_EXTENSION_REJECT = 'MACHINERY_OPERATION_EXTENSION_REJECT';
const OP_OPERATOR_ASSIGN = 'MACHINERY_OPERATOR_ASSIGN';
const OP_OPERATOR_REASSIGN = 'MACHINERY_OPERATOR_REASSIGN';
const OP_OPERATOR_END = 'MACHINERY_OPERATOR_ASSIGNMENT_END';
const OP_SCHEDULE_VIEW = 'MACHINERY_SCHEDULE_VIEW';

/** Open physical custody — the DB custody indexes cover exactly these. */
const CUSTODY_STATUSES = ['HANDED_OVER', 'IN_USE'] as const;

type Tx = Prisma.TransactionClient;

function blankToNull(s: string | undefined): string | null {
  const t = s?.trim();
  return t === undefined || t === '' ? null : t;
}

function fail(field: string, message: string): never {
  throw new MachineryValidationError(field, message);
}

/** Canonical JSON for command fingerprints (sorted keys, stable). */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

const ALLOCATION_SELECT = {
  id: true,
  code: true,
  requestId: true,
  alternativeId: true,
  machineId: true,
  siteId: true,
  projectId: true,
  requestingDepartmentId: true,
  machineryDepartmentId: true,
  reservedStartAt: true,
  reservedEndAt: true,
  bufferBeforeMinutes: true,
  bufferAfterMinutes: true,
  effectiveStartAt: true,
  effectiveEndAt: true,
  operatorEmployeeId: true,
  operatorState: true,
  handoverAt: true,
  handoverToEmployeeId: true,
  workStartedAt: true,
  workFinishedAt: true,
  returnedAt: true,
  returnConfirmedAt: true,
  actualReleaseAt: true,
  requestedEndAtExtension: true,
  status: true,
  version: true,
  decisionIdempotencyKey: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.MachineAllocationSelect;

type AllocationRow = Prisma.MachineAllocationGetPayload<{ select: typeof ALLOCATION_SELECT }>;

/** Safe location captured at custody points — zone/landmark text or a
 *  paired GPS fix; stored on the event payload, not the row. */
export interface CustodyLocation {
  zone?: string | undefined;
  landmark?: string | undefined;
  gpsLat?: number | undefined;
  gpsLng?: number | undefined;
  gpsAccuracyM?: number | undefined;
}

/** Damage recorded at return submission or confirmation. CRITICAL creates
 *  the provisional protective hold atomically (see recordDamage). */
export interface CustodyDamage {
  severity: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
  description: string;
  itemKey?: string | undefined;
  immediateAction?: string | undefined;
}

type MutationRow = Prisma.MachineAllocationGetPayload<{
  select: typeof ALLOCATION_SELECT & {
    headOfficeId: true;
    request: {
      select: {
        id: true;
        code: true;
        status: true;
        requesterPrincipalId: true;
        requesterEmployeeId: true;
        responsibleEmployeeId: true;
        supervisorEmployeeId: true;
        operatorRequired: true;
        headOfficeId: true;
        machineryDepartmentId: true;
        requestingDepartmentId: true;
        siteId: true;
      };
    };
  };
}>;

export class MachineAllocationService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly ops: RequestOperationAccess,
    private readonly gates?: {
      readiness: RequestReadinessGate;
      competency: RequestCompetencyEvaluator;
    },
  ) {}

  private async requireEmployee(actor: ActorContext, companyId: string) {
    const emp = await this.prisma.employee.findFirst({
      where: { companyId, principalId: actor.actorId, status: 'ACTIVE' },
      select: { id: true },
    });
    if (emp === null) {
      throw new ForbiddenError(
        'REQUESTER_NOT_ACTIVE_EMPLOYEE',
        'an active employee record is required',
      );
    }
    return emp;
  }

  /** API-permission scope covers a site (PORTAL or MACHINE_READ). */
  private async apiScopeCoversSite(
    principalId: string,
    companyId: string,
    site: { id: string; projectId: string; project: { headOfficeId: string } },
  ): Promise<boolean> {
    const [portal, machineRead] = await Promise.all([
      this.ops.resolveReadableScopes(principalId, 'MACHINERY_REQUEST_PORTAL', companyId),
      this.ops.resolveReadableScopes(principalId, 'MACHINERY_MACHINE_READ', companyId),
    ]);
    const covers = (s: NonNullable<typeof portal>): boolean =>
      s.companyWide ||
      s.siteIds.includes(site.id) ||
      s.projectIds.includes(site.projectId) ||
      s.headOfficeIds.includes(site.project.headOfficeId);
    return (portal !== null && covers(portal)) || (machineRead !== null && covers(machineRead));
  }

  /** Sites the caller's API permissions cover — null means no coverage. */
  private async coveredSiteIds(
    principalId: string,
    companyId: string,
  ): Promise<Set<string> | null> {
    const [portal, machineRead] = await Promise.all([
      this.ops.resolveReadableScopes(principalId, 'MACHINERY_REQUEST_PORTAL', companyId),
      this.ops.resolveReadableScopes(principalId, 'MACHINERY_MACHINE_READ', companyId),
    ]);
    const scopes = [portal, machineRead].filter((s) => s !== null);
    if (scopes.length === 0) return null;
    const siteRows = await this.prisma.site.findMany({
      where: { companyId },
      select: { id: true, projectId: true, project: { select: { headOfficeId: true } } },
    });
    if (scopes.some((s) => s.companyWide)) {
      return new Set(siteRows.map((s) => s.id));
    }
    const out = new Set<string>();
    for (const s of siteRows) {
      for (const scope of scopes) {
        if (
          scope.siteIds.includes(s.id) ||
          scope.projectIds.includes(s.projectId) ||
          scope.headOfficeIds.includes(s.project.headOfficeId)
        ) {
          out.add(s.id);
          break;
        }
      }
    }
    return out;
  }

  /** Per-row read authority: requester-of-record (historical, ACTIVE
   *  employee anchor), or effective ALLOCATION_VIEW at the machinery or
   *  requesting department. Site API-scope intersection applied on top. */
  private async canRead(
    actor: ActorContext,
    companyId: string,
    a: AllocationRow,
    requesterPrincipalId: string | null,
  ): Promise<boolean> {
    const emp = await this.prisma.employee.findFirst({
      where: { companyId, principalId: actor.actorId, status: 'ACTIVE' },
      select: { id: true },
    });
    let authorized = requesterPrincipalId === actor.actorId && emp !== null;
    if (!authorized && emp !== null) {
      const [machOps, reqOps] = await Promise.all([
        this.ops.effectiveOperationsAtDepartment(companyId, emp.id, a.machineryDepartmentId),
        this.ops.effectiveOperationsAtDepartment(companyId, emp.id, a.requestingDepartmentId),
      ]);
      authorized = machOps.includes(OP_ALLOCATION_VIEW) || reqOps.includes(OP_ALLOCATION_VIEW);
    }
    if (!authorized) return false;
    const site = await this.prisma.site.findFirst({
      where: { id: a.siteId, companyId },
      select: { id: true, projectId: true, project: { select: { headOfficeId: true } } },
    });
    return site !== null && (await this.apiScopeCoversSite(actor.actorId, companyId, site));
  }

  /** Notification-relay revalidator for MACHINE_ALLOCATION aggregates —
   *  delivery-time re-check of CURRENT access, not stored ownership. */
  async canPrincipalReadAllocation(
    companyId: string,
    allocationId: string,
    principalId: string,
  ): Promise<boolean> {
    const a = await this.prisma.machineAllocation.findFirst({
      where: { id: allocationId, companyId },
      select: {
        ...ALLOCATION_SELECT,
        request: { select: { requesterPrincipalId: true } },
      },
    });
    if (a === null) return false;
    return this.canRead(
      { actorId: principalId, actorType: 'USER' },
      companyId,
      a,
      a.request?.requesterPrincipalId ?? null,
    );
  }

  // ------------------------------------------------------------------
  // Reads — safe projected summaries (machine code/name, dept display,
  // operator display, interval, state). Work details are never exposed —
  // those live behind request read authority.
  // ------------------------------------------------------------------
  async list(
    actor: ActorContext,
    companyId: string,
    filter: {
      machineId?: string | undefined;
      siteId?: string | undefined;
      departmentId?: string | undefined;
      requestingDepartmentId?: string | undefined;
      status?: string | undefined;
      from?: Date | undefined;
      to?: Date | undefined;
      cursor?: string | undefined;
      limit: number;
    },
  ) {
    await this.requireEmployee(actor, companyId);
    // Authorization resolves BEFORE pagination — covered machinery and
    // requesting departments via the batch evaluator, plus the caller's
    // own requests and API-scope-covered sites.
    const deptRows = await this.prisma.department.findMany({
      where: { companyId, status: 'ACTIVE' },
      select: { id: true },
    });
    const covered = await this.ops.departmentsWhereOperationEffective(
      actor,
      companyId,
      OP_ALLOCATION_VIEW,
      deptRows.map((d) => d.id),
    );
    const sites = await this.coveredSiteIds(actor.actorId, companyId);
    const accessOr: Prisma.MachineAllocationWhereInput[] = [];
    if (covered.size > 0) {
      accessOr.push({ machineryDepartmentId: { in: [...covered] } });
      accessOr.push({ requestingDepartmentId: { in: [...covered] } });
    }
    accessOr.push({ request: { requesterPrincipalId: actor.actorId } });
    const where: Prisma.MachineAllocationWhereInput = {
      companyId,
      AND: [
        { OR: accessOr },
        ...(sites === null ? [{ id: { in: [] as string[] } }] : [{ siteId: { in: [...sites] } }]),
        ...(filter.machineId !== undefined ? [{ machineId: filter.machineId }] : []),
        ...(filter.siteId !== undefined ? [{ siteId: filter.siteId }] : []),
        ...(filter.departmentId !== undefined
          ? [{ machineryDepartmentId: filter.departmentId }]
          : []),
        ...(filter.requestingDepartmentId !== undefined
          ? [{ requestingDepartmentId: filter.requestingDepartmentId }]
          : []),
        ...(filter.status !== undefined ? [{ status: filter.status as never }] : []),
        ...(filter.from !== undefined ? [{ effectiveEndAt: { gt: filter.from } }] : []),
        ...(filter.to !== undefined ? [{ effectiveStartAt: { lt: filter.to } }] : []),
        ...(filter.cursor !== undefined
          ? (() => {
              const c = decodeAllocationCursor(filter.cursor ?? '');
              return [
                {
                  OR: [
                    { createdAt: { lt: c.createdAt } },
                    { createdAt: c.createdAt, id: { lt: c.id } },
                  ],
                },
              ];
            })()
          : []),
      ],
    };
    const rows = await this.prisma.machineAllocation.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: filter.limit + 1,
      select: ALLOCATION_SELECT,
    });
    const page = rows.slice(0, filter.limit);
    const lastOfPage = page[page.length - 1];
    return {
      items: await this.toSummaries(companyId, page),
      nextCursor:
        rows.length > filter.limit && lastOfPage !== undefined
          ? encodeAllocationCursor(lastOfPage.createdAt, lastOfPage.id)
          : null,
    };
  }

  async get(actor: ActorContext, companyId: string, allocationId: string) {
    const a = await this.prisma.machineAllocation.findFirst({
      where: { id: allocationId, companyId },
      select: { ...ALLOCATION_SELECT, request: { select: { requesterPrincipalId: true } } },
    });
    if (a === null) throw new MachineryEntityNotFoundError('MACHINE_ALLOCATION');
    if (!(await this.canRead(actor, companyId, a, a.request?.requesterPrincipalId ?? null))) {
      throw new MachineryEntityNotFoundError('MACHINE_ALLOCATION');
    }
    const [summary] = await this.toSummaries(companyId, [a]);
    return summary;
  }

  async history(actor: ActorContext, companyId: string, allocationId: string) {
    const a = await this.prisma.machineAllocation.findFirst({
      where: { id: allocationId, companyId },
      select: { ...ALLOCATION_SELECT, request: { select: { requesterPrincipalId: true } } },
    });
    if (a === null) throw new MachineryEntityNotFoundError('MACHINE_ALLOCATION');
    if (!(await this.canRead(actor, companyId, a, a.request?.requesterPrincipalId ?? null))) {
      throw new MachineryEntityNotFoundError('MACHINE_ALLOCATION');
    }
    const events = await this.prisma.machineAllocationEvent.findMany({
      where: { companyId, allocationId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        action: true,
        fromStatus: true,
        toStatus: true,
        payloadJson: true,
        actorPrincipalId: true,
        createdAt: true,
      },
    });
    const actorIds = [
      ...new Set(events.flatMap((e) => (e.actorPrincipalId === null ? [] : [e.actorPrincipalId]))),
    ];
    const actors =
      actorIds.length === 0
        ? []
        : await this.prisma.employee.findMany({
            where: { companyId, principalId: { in: actorIds } },
            select: { principalId: true, employeeCode: true, displayName: true },
          });
    const actorBy = new Map(actors.map((x) => [x.principalId, x]));
    return {
      allocationId: a.id,
      allocationCode: a.code,
      status: a.status,
      events: events.map((e) => ({
        id: e.id,
        action: e.action,
        fromStatus: e.fromStatus,
        toStatus: e.toStatus,
        payload: e.payloadJson,
        actor: e.actorPrincipalId !== null ? (actorBy.get(e.actorPrincipalId) ?? null) : null,
        createdAt: e.createdAt.toISOString(),
      })),
    };
  }

  // ------------------------------------------------------------------
  // Cancel — machinery side. RESERVED → CANCELLED, and the linked ACCEPTED
  // request → CANCELLED in the same transaction. A race with requester
  // cancellation converges on the same outcome (guarded updates).
  // ------------------------------------------------------------------
  async cancel(
    actor: ActorContext,
    companyId: string,
    allocationId: string,
    input: { expectedVersion: number; reason: string; idempotencyKey: string },
  ) {
    if (input.reason.trim().length < 10) {
      fail('reason', 'a cancellation reason of at least 10 characters is required');
    }
    await this.requireEmployee(actor, companyId);
    const a0 = await this.prisma.machineAllocation.findFirst({
      where: { id: allocationId, companyId },
      select: {
        ...ALLOCATION_SELECT,
        headOfficeId: true,
        request: {
          select: {
            id: true,
            code: true,
            status: true,
            requesterPrincipalId: true,
            requesterEmployeeId: true,
            responsibleEmployeeId: true,
            supervisorEmployeeId: true,
            machineryDepartmentId: true,
            requestingDepartmentId: true,
            siteId: true,
            headOfficeId: true,
            version: true,
          },
        },
      },
    });
    if (a0 === null) throw new MachineryEntityNotFoundError('MACHINE_ALLOCATION');
    // Replay before authority checks? No — authority revalidates on every
    // call including replays: a revoked reviewer never gets a free read.
    await this.ops.assertOperationAtDepartment(
      actor,
      companyId,
      a0.machineryDepartmentId,
      OP_ALLOCATION_CANCEL,
    );
    // Self-decision denial — a requester who is also machinery staff must
    // cancel through the requester path, not the review path.
    if (a0.request?.requesterPrincipalId === actor.actorId) {
      throw new ForbiddenError(
        'SELF_DECISION_DENIED',
        'the requester cannot cancel a reservation through the machinery path — cancel the request instead',
      );
    }
    const site = await this.prisma.site.findFirst({
      where: { id: a0.siteId, companyId },
      select: { id: true, projectId: true, project: { select: { headOfficeId: true } } },
    });
    if (site === null || !(await this.apiScopeCoversSite(actor.actorId, companyId, site))) {
      throw new ForbiddenError('REQUEST_SCOPE_DENIED', 'the caller’s machinery read scope does not cover the allocation site');
    }
    try {
      return await this.prisma.$transaction(async (tx) => {
        // Same FOR UPDATE machine-row lock ordering as accept and the
        // safety/clearance write paths.
        await tx.$executeRaw`SELECT "id" FROM "Machine" WHERE "id" = ${a0.machineId}::uuid AND "companyId" = ${companyId}::uuid FOR UPDATE`;
        const decisionKey = `alloc-cancel:${input.idempotencyKey}`;
        const updated = await tx.machineAllocation.updateMany({
          where: {
            id: allocationId,
            companyId,
            version: input.expectedVersion,
            status: 'RESERVED',
          },
          data: { status: 'CANCELLED', version: { increment: 1 }, decisionIdempotencyKey: decisionKey },
        });
        let replayed = false;
        if (updated.count === 0) {
          const latest = await tx.machineAllocation.findFirst({
            where: { id: allocationId, companyId },
            select: { status: true, decisionIdempotencyKey: true },
          });
          if (latest?.status === 'CANCELLED' && latest.decisionIdempotencyKey === decisionKey) {
            replayed = true;
          } else if (latest !== null && latest.status !== 'RESERVED') {
            throw new AppError(
              409,
              'ALLOCATION_IN_CUSTODY',
              'only a RESERVED allocation can be cancelled — later custody states need return/release paths',
            );
          } else {
            throw new MachineryVersionConflictError();
          }
        }
        if (!replayed) {
          // Coordinate the linked accepted request atomically — it must not
          // keep an unintended live reservation.
          if (a0.request !== null && a0.request.status === 'ACCEPTED') {
            await tx.machineRequest.updateMany({
              where: { id: a0.request.id, companyId, status: 'ACCEPTED' },
              data: { status: 'CANCELLED', version: { increment: 1 } },
            });
            await tx.machineRequestEvent.create({
              data: {
                companyId,
                requestId: a0.request.id,
                headOfficeId: a0.request.headOfficeId,
                actorPrincipalId: actor.actorId,
                action: 'CANCELLED',
                fromStatus: 'ACCEPTED',
                toStatus: 'CANCELLED',
                payloadJson: {
                  code: a0.request.code,
                  via: 'ALLOCATION_CANCEL',
                  allocationCode: a0.code,
                  reason: input.reason.trim(),
                },
              },
            });
            await tx.auditLog.create({
              data: auditEntry(actor, {
                companyId,
                action: 'MACHINE_REQUEST_CANCELLED',
                entityType: 'MACHINE_REQUEST',
                entityId: a0.request.id,
                statusBefore: 'ACCEPTED',
                statusAfter: 'CANCELLED',
                metadata: { code: a0.request.code, allocationCode: a0.code },
              }) as never,
            });
          }
          await tx.machineAllocationEvent.create({
            data: {
              companyId,
              allocationId,
              headOfficeId: a0.headOfficeId,
              actorPrincipalId: actor.actorId,
              action: 'CANCELLED',
              fromStatus: 'RESERVED',
              toStatus: 'CANCELLED',
              payloadJson: {
                code: a0.code,
                reason: input.reason.trim(),
                ...(a0.request !== null ? { requestCode: a0.request.code } : {}),
              },
            },
          });
          await tx.auditLog.create({
            data: auditEntry(actor, {
              companyId,
              action: 'MACHINE_ALLOCATION_CANCELLED',
              entityType: 'MACHINE_ALLOCATION',
              entityId: allocationId,
              statusBefore: 'RESERVED',
              statusAfter: 'CANCELLED',
              metadata: { code: a0.code, requestCode: a0.request?.code },
            }) as never,
          });
          // Counterparties: requester side + other reviewers.
          const recipients = await this.counterpartyPrincipals(tx, companyId, a0, actor.actorId);
          await this.emitOutbox(tx, {
            companyId,
            eventType: 'MACHINE_ALLOCATION_CANCELLED',
            aggregateType: 'MACHINE_ALLOCATION',
            aggregateId: allocationId,
            eventKey: `malloc:${allocationId}:cancelled:${input.expectedVersion}`,
            payload: {
              recipientPrincipalIds: recipients,
              summary: {
                allocationId,
                allocationCode: a0.code,
                machineId: a0.machineId,
                siteId: a0.siteId,
                ...(a0.request !== null
                  ? { requestId: a0.request.id, requestCode: a0.request.code }
                  : {}),
                appPath: `/machinery-allocations/${allocationId}`,
              },
            },
          });
        }
        const row = await tx.machineAllocation.findFirstOrThrow({
          where: { id: allocationId, companyId },
          select: ALLOCATION_SELECT,
        });
        return { allocation: this.toSummary(row), replayed };
      });
    } catch (e) {
      if (e instanceof AppError) throw e;
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.includes('exclusion constraint') || msg.includes('custody')) {
        throw new AppError(409, 'ALLOCATION_IN_CUSTODY', 'the reservation state changed — reload and retry');
      }
      throw e;
    }
  }

  // ------------------------------------------------------------------
  // M4 — custody lifecycle
  // ------------------------------------------------------------------

  /** RESERVED → HANDED_OVER — custody is established at server now.
   *  `handoverToEmployeeId` defaults to the request's responsible employee,
   *  then the requester; it must be an ACTIVE employee tied to the
   *  requesting or machinery side (membership or named on the request). */
  async handover(
    actor: ActorContext,
    companyId: string,
    allocationId: string,
    input: {
      expectedVersion: number;
      handoverToEmployeeId?: string | undefined;
      location?: CustodyLocation | undefined;
      conditionObservations?: string | undefined;
      notes?: string | undefined;
      photoDocumentIds?: string[] | undefined;
      idempotencyKey: string;
    },
  ) {
    this.requireGates();
    await this.requireEmployee(actor, companyId);
    const a0 = await this.loadForMutation(companyId, allocationId);
    if (a0 === null) throw new MachineryEntityNotFoundError('MACHINE_ALLOCATION');
    await this.ops.assertOperationAtDepartment(
      actor, companyId, a0.machineryDepartmentId, OP_ARRIVAL_CONFIRM,
    );
    await this.assertSiteScope(actor, companyId, a0.siteId);
    const recipientId =
      input.handoverToEmployeeId ??
      a0.request?.responsibleEmployeeId ??
      a0.request?.requesterEmployeeId ??
      null;
    if (recipientId === null) {
      fail('handoverToEmployeeId', 'a custody recipient is required for this allocation');
    }
    try {
      return await this.prisma.$transaction(async (tx) => {
        await this.lockMachine(tx, companyId, a0.machineId);
        if (
          await this.replayed(
            tx, companyId, allocationId, 'HANDOVER', 'handover', input.idempotencyKey,
            this.commandFingerprint('handover', input),
          )
        ) {
          return { allocation: this.toSummary(await this.reload(tx, companyId, allocationId)), replayed: true };
        }
        const now = new Date();
        const site = await this.loadSite(tx, companyId, a0.siteId);
        const machine = await this.loadMachine(tx, companyId, a0.machineId);
        // Timing policy — handover cannot precede the buffered window start
        // beyond the configured grace, and open custody blocks it outright.
        const settings = await tx.machineBookingSettings.findUnique({
          where: { companyId },
          select: { handoverGraceMinutes: true },
        });
        const graceMs = (settings?.handoverGraceMinutes ?? 0) * 60000;
        if (now.getTime() < a0.effectiveStartAt.getTime() - graceMs) {
          fail('handoverAt', 'handover is not yet due — the buffered reservation window has not begun');
        }
        const openCustody = await tx.machineAllocation.findFirst({
          where: { companyId, machineId: a0.machineId, status: { in: [...CUSTODY_STATUSES] } },
          select: { code: true },
        });
        if (openCustody !== null) {
          throw new AppError(
            409, 'PREVIOUS_ALLOCATION_IN_CUSTODY',
            `allocation ${openCustody.code} still holds open custody of this machine`,
          );
        }
        // Recipient — ACTIVE employee tied to the requesting/machinery side.
        const recipient = await tx.employee.findFirst({
          where: { id: recipientId, companyId, status: 'ACTIVE' },
          select: { id: true },
        });
        if (recipient === null) fail('handoverToEmployeeId', 'unknown or inactive employee');
        const recipientMember = await tx.departmentMembership.count({
          where: {
            companyId,
            employeeId: recipientId,
            departmentId: { in: [a0.requestingDepartmentId, a0.machineryDepartmentId] },
            startedAt: { lte: now },
            OR: [{ endedAt: null }, { endedAt: { gt: now } }],
          },
        });
        const namedOnRequest =
          a0.request !== null &&
          [
            a0.request.requesterEmployeeId,
            a0.request.responsibleEmployeeId,
            a0.request.supervisorEmployeeId,
          ].includes(recipientId);
        if (recipientMember === 0 && !namedOnRequest) {
          fail(
            'handoverToEmployeeId',
            'the recipient must be a current member of the requesting or machinery department, or named on the request',
          );
        }
        // Operator — REQUIRED_UNASSIGNED blocks handover outright; ASSIGNED
        // operators are re-evaluated live (competency + window validity).
        if (a0.operatorState === 'REQUIRED_UNASSIGNED') {
          throw new AppError(
            409, 'OPERATOR_REQUIRED_UNASSIGNED',
            'the request requires an operator but none is assigned — assign one before handover',
          );
        }
        if (a0.operatorEmployeeId !== null) {
          await this.assertOperatorEligible(tx, companyId, a0.operatorEmployeeId, machine, a0.reservedEndAt);
        }
        // Live readiness + open episodes + evidence validity through the
        // approved interval — re-evaluated, never extrapolated.
        await this.assertUsable(tx, companyId, machine, a0.reservedEndAt);
        await this.validateEvidenceDocs(tx, companyId, site, input.photoDocumentIds ?? []);

        await this.guardTransition(
          tx, companyId, allocationId, input.expectedVersion, ['RESERVED'],
          {
            status: 'HANDED_OVER',
            handoverAt: now,
            handoverByPrincipalId: actor.actorId,
            handoverToEmployeeId: recipientId,
            handoverNotes: blankToNull(input.notes),
            version: { increment: 1 },
            decisionIdempotencyKey: `handover:${input.idempotencyKey}`,
          },
          'ALLOCATION_NOT_RESERVED',
          'only a RESERVED allocation can be handed over — later states need return/release paths',
        );
        await this.writeEvent(tx, companyId, a0, actor.actorId, 'HANDOVER', 'RESERVED', 'HANDED_OVER', {
          commandKey: `handover:${input.idempotencyKey}`,
          commandFingerprint: this.commandFingerprint('handover', input),
          handoverToEmployeeId: recipientId,
          location: input.location ?? null,
          conditionObservations: input.conditionObservations ?? null,
          notes: blankToNull(input.notes),
          photoDocumentIds: input.photoDocumentIds ?? [],
        });
        await this.writeAudit(tx, actor, companyId, 'MACHINE_ALLOCATION_HANDOVER', allocationId, 'RESERVED', 'HANDED_OVER', {
          code: a0.code, handoverToEmployeeId: recipientId,
        });
        await this.notify(tx, companyId, a0, actor.actorId, 'MACHINE_ALLOCATION_HANDED_OVER', `malloc:${allocationId}:handover:${input.expectedVersion}`);
        const row = await this.reload(tx, companyId, allocationId);
        return { allocation: this.toSummary(row), replayed: false };
      });
    } catch (e) {
      throw this.mapConstraintError(e);
    }
  }

  /** HANDED_OVER → IN_USE — the first durable "running" truth. Explicit;
   *  never inferred from handover, approval, or the scheduled start. */
  async start(
    actor: ActorContext,
    companyId: string,
    allocationId: string,
    input: {
      expectedVersion: number;
      startedAt?: Date | undefined;
      remarks?: string | undefined;
      photoDocumentIds?: string[] | undefined;
      idempotencyKey: string;
    },
  ) {
    this.requireGates();
    await this.requireEmployee(actor, companyId);
    const a0 = await this.loadForMutation(companyId, allocationId);
    if (a0 === null) throw new MachineryEntityNotFoundError('MACHINE_ALLOCATION');
    await this.assertEitherDeptOp(actor, companyId, a0.machineryDepartmentId, a0.requestingDepartmentId, OP_OPERATION_START);
    await this.assertSiteScope(actor, companyId, a0.siteId);
    const reported = input.startedAt ?? new Date();
    try {
      return await this.prisma.$transaction(async (tx) => {
        await this.lockMachine(tx, companyId, a0.machineId);
        if (
          await this.replayed(
            tx, companyId, allocationId, 'WORK_STARTED', 'start', input.idempotencyKey,
            this.commandFingerprint('start', { ...input, startedAt: reported.toISOString() }),
          )
        ) {
          return { allocation: this.toSummary(await this.reload(tx, companyId, allocationId)), replayed: true };
        }
        const now = new Date();
        if (reported.getTime() > now.getTime() + 60_000) {
          fail('startedAt', 'reported start time cannot be in the future');
        }
        if (a0.handoverAt !== null && reported < a0.handoverAt) {
          fail('startedAt', 'reported start time precedes the recorded handover');
        }
        const site = await this.loadSite(tx, companyId, a0.siteId);
        const machine = await this.loadMachine(tx, companyId, a0.machineId);
        if (a0.operatorState === 'REQUIRED_UNASSIGNED') {
          throw new AppError(
            409, 'OPERATOR_REQUIRED_UNASSIGNED',
            'the request requires an operator but none is assigned — assign one before start',
          );
        }
        if (a0.operatorEmployeeId !== null) {
          await this.assertOperatorEligible(tx, companyId, a0.operatorEmployeeId, machine, a0.reservedEndAt);
        }
        // Readiness failure blocks NEW use — a machine that became unsafe
        // after handover cannot start work.
        await this.assertUsable(tx, companyId, machine, a0.reservedEndAt);
        await this.validateEvidenceDocs(tx, companyId, site, input.photoDocumentIds ?? []);

        await this.guardTransition(
          tx, companyId, allocationId, input.expectedVersion, ['HANDED_OVER'],
          {
            status: 'IN_USE',
            workStartedAt: reported,
            version: { increment: 1 },
            decisionIdempotencyKey: `start:${input.idempotencyKey}`,
          },
          'ALLOCATION_NOT_HANDED_OVER',
          'only a HANDED_OVER allocation can start work',
        );
        await this.writeEvent(tx, companyId, a0, actor.actorId, 'WORK_STARTED', 'HANDED_OVER', 'IN_USE', {
          commandKey: `start:${input.idempotencyKey}`,
          commandFingerprint: this.commandFingerprint('start', { ...input, startedAt: reported.toISOString() }),
          reportedAt: reported.toISOString(),
          remarks: blankToNull(input.remarks),
          photoDocumentIds: input.photoDocumentIds ?? [],
        });
        await this.writeAudit(tx, actor, companyId, 'MACHINE_ALLOCATION_WORK_STARTED', allocationId, 'HANDED_OVER', 'IN_USE', { code: a0.code });
        await this.notify(tx, companyId, a0, actor.actorId, 'MACHINE_ALLOCATION_WORK_STARTED', `malloc:${allocationId}:start:${input.expectedVersion}`);
        const row = await this.reload(tx, companyId, allocationId);
        return { allocation: this.toSummary(row), replayed: false };
      });
    } catch (e) {
      throw this.mapConstraintError(e);
    }
  }

  /** IN_USE → IN_USE — records work finish. Ends recorded work, NOT
   *  custody: the machine stays IN_USE until return submission +
   *  confirmation. Readiness is deliberately not re-evaluated — a failing
   *  machine must never be prevented from recording finish. */
  async workFinish(
    actor: ActorContext,
    companyId: string,
    allocationId: string,
    input: {
      expectedVersion: number;
      workFinishedAt?: Date | undefined;
      description?: string | undefined;
      workQuantity?: number | undefined;
      workQuantityUnit?: string | undefined;
      photoDocumentIds?: string[] | undefined;
      remarks?: string | undefined;
      idempotencyKey: string;
    },
  ) {
    await this.requireEmployee(actor, companyId);
    const a0 = await this.loadForMutation(companyId, allocationId);
    if (a0 === null) throw new MachineryEntityNotFoundError('MACHINE_ALLOCATION');
    await this.assertEitherDeptOp(actor, companyId, a0.machineryDepartmentId, a0.requestingDepartmentId, OP_PROGRESS_RECORD);
    await this.assertSiteScope(actor, companyId, a0.siteId);
    if (input.workQuantity !== undefined && input.workQuantityUnit === undefined) {
      fail('workQuantityUnit', 'a unit is required when a quantity is recorded');
    }
    if (input.workQuantity !== undefined && input.workQuantity <= 0) {
      fail('workQuantity', 'must be greater than zero');
    }
    const reported = input.workFinishedAt ?? new Date();
    try {
      return await this.prisma.$transaction(async (tx) => {
        await this.lockMachine(tx, companyId, a0.machineId);
        if (
          await this.replayed(
            tx, companyId, allocationId, 'WORK_FINISHED', 'work-finish', input.idempotencyKey,
            this.commandFingerprint('work-finish', { ...input, workFinishedAt: reported.toISOString() }),
          )
        ) {
          return { allocation: this.toSummary(await this.reload(tx, companyId, allocationId)), replayed: true };
        }
        const now = new Date();
        if (reported.getTime() > now.getTime() + 60_000) {
          fail('workFinishedAt', 'reported finish time cannot be in the future');
        }
        if (a0.workStartedAt !== null && reported < a0.workStartedAt) {
          fail('workFinishedAt', 'reported finish precedes the recorded work start');
        }
        const site = await this.loadSite(tx, companyId, a0.siteId);
        await this.validateEvidenceDocs(tx, companyId, site, input.photoDocumentIds ?? []);

        await this.guardTransition(
          tx, companyId, allocationId, input.expectedVersion, ['IN_USE'],
          {
            workFinishedAt: reported,
            version: { increment: 1 },
            decisionIdempotencyKey: `work-finish:${input.idempotencyKey}`,
          },
          'ALLOCATION_NOT_IN_USE',
          'work finish can only be recorded on an IN_USE allocation',
        );
        await this.writeEvent(tx, companyId, a0, actor.actorId, 'WORK_FINISHED', 'IN_USE', 'IN_USE', {
          commandKey: `work-finish:${input.idempotencyKey}`,
          commandFingerprint: this.commandFingerprint('work-finish', { ...input, workFinishedAt: reported.toISOString() }),
          reportedAt: reported.toISOString(),
          description: blankToNull(input.description),
          workQuantity: input.workQuantity ?? null,
          workQuantityUnit: blankToNull(input.workQuantityUnit),
          remarks: blankToNull(input.remarks),
          photoDocumentIds: input.photoDocumentIds ?? [],
        });
        await this.writeAudit(tx, actor, companyId, 'MACHINE_ALLOCATION_WORK_FINISHED', allocationId, 'IN_USE', 'IN_USE', { code: a0.code });
        await this.notify(tx, companyId, a0, actor.actorId, 'MACHINE_ALLOCATION_WORK_FINISHED', `malloc:${allocationId}:work-finished:${input.expectedVersion}`);
        const row = await this.reload(tx, companyId, allocationId);
        return { allocation: this.toSummary(row), replayed: false };
      });
    } catch (e) {
      throw this.mapConstraintError(e);
    }
  }

  /** HANDED_OVER|IN_USE → unchanged — return SUBMISSION requests
   *  acknowledgement. `returnedAt` records the reported return time but
   *  custody stays open (status keeps the custody-index coverage) until an
   *  authorized confirmation. Return without starting is first-class:
   *  HANDED_OVER can come straight here. Optional damage records create
   *  the defect atomically; CRITICAL adds the provisional protective hold. */
  async submitReturn(
    actor: ActorContext,
    companyId: string,
    allocationId: string,
    input: {
      expectedVersion: number;
      returnedAt?: Date | undefined;
      returnLocation?: CustodyLocation | undefined;
      conditionObservations?: string | undefined;
      damage?: CustodyDamage | undefined;
      photoDocumentIds?: string[] | undefined;
      remarks?: string | undefined;
      idempotencyKey: string;
    },
  ) {
    await this.requireEmployee(actor, companyId);
    const a0 = await this.loadForMutation(companyId, allocationId);
    if (a0 === null) throw new MachineryEntityNotFoundError('MACHINE_ALLOCATION');
    await this.assertEitherDeptOp(actor, companyId, a0.machineryDepartmentId, a0.requestingDepartmentId, OP_OPERATION_CLOSE);
    await this.assertSiteScope(actor, companyId, a0.siteId);
    const reported = input.returnedAt ?? new Date();
    try {
      return await this.prisma.$transaction(async (tx) => {
        await this.lockMachine(tx, companyId, a0.machineId);
        if (
          await this.replayed(
            tx, companyId, allocationId, 'RETURN_SUBMITTED', 'return', input.idempotencyKey,
            this.commandFingerprint('return', { ...input, returnedAt: reported.toISOString() }),
          )
        ) {
          return { allocation: this.toSummary(await this.reload(tx, companyId, allocationId)), replayed: true };
        }
        const now = new Date();
        if (a0.returnedAt !== null) {
          throw new AppError(
            409, 'RETURN_ALREADY_SUBMITTED',
            'a return is already submitted and awaiting confirmation',
          );
        }
        if (reported.getTime() > now.getTime() + 60_000) {
          fail('returnedAt', 'reported return time cannot be in the future');
        }
        if (a0.handoverAt !== null && reported < a0.handoverAt) {
          fail('returnedAt', 'reported return precedes the recorded handover');
        }
        const site = await this.loadSite(tx, companyId, a0.siteId);
        const machine = await this.loadMachine(tx, companyId, a0.machineId);
        await this.validateEvidenceDocs(tx, companyId, site, input.photoDocumentIds ?? []);

        await this.guardTransition(
          tx, companyId, allocationId, input.expectedVersion, CUSTODY_STATUSES,
          {
            returnedAt: reported,
            returnedByPrincipalId: actor.actorId,
            version: { increment: 1 },
            decisionIdempotencyKey: `return:${input.idempotencyKey}`,
          },
          'ALLOCATION_NOT_IN_CUSTODY',
          'a return can only be submitted while custody is open',
        );
        const damage = await this.recordDamage(
          tx, actor, companyId, machine, input.damage, input.photoDocumentIds ?? [],
        );
        await this.writeEvent(tx, companyId, a0, actor.actorId, 'RETURN_SUBMITTED', a0.status, a0.status, {
          commandKey: `return:${input.idempotencyKey}`,
          commandFingerprint: this.commandFingerprint('return', { ...input, returnedAt: reported.toISOString() }),
          reportedAt: reported.toISOString(),
          returnLocation: input.returnLocation ?? null,
          conditionObservations: input.conditionObservations ?? null,
          damageReportId: damage?.id ?? null,
          remarks: blankToNull(input.remarks),
          photoDocumentIds: input.photoDocumentIds ?? [],
        });
        await this.writeAudit(tx, actor, companyId, 'MACHINE_ALLOCATION_RETURN_SUBMITTED', allocationId, a0.status, a0.status, { code: a0.code });
        await this.notify(tx, companyId, a0, actor.actorId, 'MACHINE_ALLOCATION_RETURN_SUBMITTED', `malloc:${allocationId}:return:${input.expectedVersion}`);
        const row = await this.reload(tx, companyId, allocationId);
        return {
          allocation: this.toSummary(row),
          damageReportId: damage?.id ?? null,
          protectiveHoldCreated: damage?.holdCreated ?? false,
          replayed: false,
        };
      });
    } catch (e) {
      throw this.mapConstraintError(e);
    }
  }

  /** HANDED_OVER|IN_USE (with a submitted return) → COMPLETED — the
   *  authorized custody release. The confirmer must hold OPERATION_CLOSE at
   *  the machinery department and must be a different principal than both
   *  the return submitter and the requester. Releases custody —
   *  `returnConfirmedAt`/`actualReleaseAt` are server truth. Never touches
   *  holds, placements, or maintenance episodes. */
  async confirmReturn(
    actor: ActorContext,
    companyId: string,
    allocationId: string,
    input: {
      expectedVersion: number;
      conditionObservations?: string | undefined;
      damage?: CustodyDamage | undefined;
      photoDocumentIds?: string[] | undefined;
      remarks?: string | undefined;
      idempotencyKey: string;
    },
  ) {
    await this.requireEmployee(actor, companyId);
    const a0 = await this.loadForMutation(companyId, allocationId);
    if (a0 === null) throw new MachineryEntityNotFoundError('MACHINE_ALLOCATION');
    await this.ops.assertOperationAtDepartment(
      actor, companyId, a0.machineryDepartmentId, OP_OPERATION_CLOSE,
    );
    await this.assertSiteScope(actor, companyId, a0.siteId);
    if (a0.request?.requesterPrincipalId === actor.actorId) {
      throw new ForbiddenError(
        'SELF_DECISION_DENIED',
        'the requester cannot confirm the return of their own reservation through the machinery path',
      );
    }
    try {
      return await this.prisma.$transaction(async (tx) => {
        await this.lockMachine(tx, companyId, a0.machineId);
        if (
          await this.replayed(
            tx, companyId, allocationId, 'RETURN_CONFIRMED', 'return-confirm', input.idempotencyKey,
            this.commandFingerprint('return-confirm', input),
          )
        ) {
          return { allocation: this.toSummary(await this.reload(tx, companyId, allocationId)), damageReportId: null, protectiveHoldCreated: false, replayed: true };
        }
        const latest = await tx.machineAllocation.findFirst({
          where: { id: allocationId, companyId },
          select: { status: true, returnedAt: true, returnedByPrincipalId: true, version: true },
        });
        if (latest === null) throw new MachineryEntityNotFoundError('MACHINE_ALLOCATION');
        if (latest.returnedByPrincipalId === actor.actorId) {
          throw new ForbiddenError(
            'SELF_DECISION_DENIED',
            'the return submitter cannot confirm their own return',
          );
        }
        if (latest.returnedAt === null) {
          throw new AppError(
            409, 'RETURN_NOT_SUBMITTED',
            'no return has been submitted — submission must precede confirmation',
          );
        }
        const now = new Date();
        const site = await this.loadSite(tx, companyId, a0.siteId);
        const machine = await this.loadMachine(tx, companyId, a0.machineId);
        await this.validateEvidenceDocs(tx, companyId, site, input.photoDocumentIds ?? []);

        await this.guardTransition(
          tx, companyId, allocationId, input.expectedVersion, CUSTODY_STATUSES,
          {
            status: 'COMPLETED',
            returnConfirmedAt: now,
            actualReleaseAt: now,
            version: { increment: 1 },
            decisionIdempotencyKey: `return-confirm:${input.idempotencyKey}`,
          },
          'ALLOCATION_NOT_IN_CUSTODY',
          'only open custody can be confirmed returned',
        );
        const damage = await this.recordDamage(
          tx, actor, companyId, machine, input.damage, input.photoDocumentIds ?? [],
        );
        await this.writeEvent(tx, companyId, a0, actor.actorId, 'RETURN_CONFIRMED', latest.status, 'COMPLETED', {
          commandKey: `return-confirm:${input.idempotencyKey}`,
          commandFingerprint: this.commandFingerprint('return-confirm', input),
          returnConfirmedAt: now.toISOString(),
          actualReleaseAt: now.toISOString(),
          conditionObservations: input.conditionObservations ?? null,
          damageReportId: damage?.id ?? null,
          remarks: blankToNull(input.remarks),
          photoDocumentIds: input.photoDocumentIds ?? [],
        });
        await this.writeAudit(tx, actor, companyId, 'MACHINE_ALLOCATION_RETURN_CONFIRMED', allocationId, latest.status, 'COMPLETED', { code: a0.code });
        await this.notify(tx, companyId, a0, actor.actorId, 'MACHINE_ALLOCATION_RETURN_CONFIRMED', `malloc:${allocationId}:return-confirmed:${input.expectedVersion}`);
        const row = await this.reload(tx, companyId, allocationId);
        return {
          allocation: this.toSummary(row),
          damageReportId: damage?.id ?? null,
          protectiveHoldCreated: damage?.holdCreated ?? false,
          replayed: false,
        };
      });
    } catch (e) {
      throw this.mapConstraintError(e);
    }
  }

  /** RESERVED → RELEASED — authorized early release before custody. The
   *  linked accepted request is cancelled in the same transaction so it can
   *  never reference a released reservation. */
  async release(
    actor: ActorContext,
    companyId: string,
    allocationId: string,
    input: { expectedVersion: number; reason: string; idempotencyKey: string },
  ) {
    return this.terminalize(actor, companyId, allocationId, input, 'RELEASED');
  }

  /** RESERVED → NO_SHOW — manual marking (automation sweeps stay M5). */
  async markNoShow(
    actor: ActorContext,
    companyId: string,
    allocationId: string,
    input: { expectedVersion: number; reason: string; idempotencyKey: string },
  ) {
    return this.terminalize(actor, companyId, allocationId, input, 'NO_SHOW');
  }

  /** Terminalize a RESERVED allocation — shared by release and no-show. */
  private async terminalize(
    actor: ActorContext,
    companyId: string,
    allocationId: string,
    input: { expectedVersion: number; reason: string; idempotencyKey: string },
    toStatus: 'RELEASED' | 'NO_SHOW',
  ) {
    if (input.reason.trim().length < 10) {
      fail('reason', 'a reason of at least 10 characters is required');
    }
    await this.requireEmployee(actor, companyId);
    const a0 = await this.loadForMutation(companyId, allocationId);
    if (a0 === null) throw new MachineryEntityNotFoundError('MACHINE_ALLOCATION');
    await this.ops.assertOperationAtDepartment(
      actor, companyId, a0.machineryDepartmentId, OP_ALLOCATION_CANCEL,
    );
    if (a0.request?.requesterPrincipalId === actor.actorId) {
      throw new ForbiddenError(
        'SELF_DECISION_DENIED',
        'the requester cannot release a reservation through the machinery path — cancel the request instead',
      );
    }
    await this.assertSiteScope(actor, companyId, a0.siteId);
    const actionName = toStatus === 'RELEASED' ? 'RELEASED' : 'NO_SHOW';
    const commandName = toStatus === 'RELEASED' ? 'release' : 'no-show';
    try {
      return await this.prisma.$transaction(async (tx) => {
        await this.lockMachine(tx, companyId, a0.machineId);
        if (
          await this.replayed(
            tx, companyId, allocationId, actionName, commandName, input.idempotencyKey,
            this.commandFingerprint(commandName, input),
          )
        ) {
          return { allocation: this.toSummary(await this.reload(tx, companyId, allocationId)), replayed: true };
        }
        const now = new Date();
        await this.guardTransition(
          tx, companyId, allocationId, input.expectedVersion, ['RESERVED'],
          {
            status: toStatus,
            ...(toStatus === 'NO_SHOW' ? { noShowAt: now } : {}),
            actualReleaseAt: now,
            version: { increment: 1 },
            decisionIdempotencyKey: `${commandName}:${input.idempotencyKey}`,
          },
          'ALLOCATION_NOT_RESERVED',
          `only a RESERVED allocation can be ${toStatus === 'RELEASED' ? 'released' : 'marked no-show'} — custody states need return paths`,
        );
        // Coordinate the linked accepted request — no dangling ACCEPTED.
        if (a0.request !== null && a0.request.status === 'ACCEPTED') {
          await tx.machineRequest.updateMany({
            where: { id: a0.request.id, companyId, status: 'ACCEPTED' },
            data: { status: 'CANCELLED', version: { increment: 1 } },
          });
          await tx.machineRequestEvent.create({
            data: {
              companyId,
              requestId: a0.request.id,
              headOfficeId: a0.request.headOfficeId,
              actorPrincipalId: actor.actorId,
              action: 'CANCELLED',
              fromStatus: 'ACCEPTED',
              toStatus: 'CANCELLED',
              payloadJson: {
                code: a0.request.code,
                via: `ALLOCATION_${toStatus}`,
                allocationCode: a0.code,
                reason: input.reason.trim(),
              },
            },
          });
          await tx.auditLog.create({
            data: auditEntry(actor, {
              companyId,
              action: 'MACHINE_REQUEST_CANCELLED',
              entityType: 'MACHINE_REQUEST',
              entityId: a0.request.id,
              statusBefore: 'ACCEPTED',
              statusAfter: 'CANCELLED',
              metadata: { code: a0.request.code, allocationCode: a0.code, via: toStatus },
            }) as never,
          });
        }
        await this.writeEvent(tx, companyId, a0, actor.actorId, actionName, 'RESERVED', toStatus, {
          commandKey: `${commandName}:${input.idempotencyKey}`,
          commandFingerprint: this.commandFingerprint(commandName, input),
          reason: input.reason.trim(),
        });
        await this.writeAudit(tx, actor, companyId, `MACHINE_ALLOCATION_${toStatus}`, allocationId, 'RESERVED', toStatus, { code: a0.code });
        await this.notify(tx, companyId, a0, actor.actorId, `MACHINE_ALLOCATION_${toStatus}`, `malloc:${allocationId}:${commandName}:${input.expectedVersion}`);
        const row = await this.reload(tx, companyId, allocationId);
        return { allocation: this.toSummary(row), replayed: false };
      });
    } catch (e) {
      throw this.mapConstraintError(e);
    }
  }

  /** Extension proposal — requester/operator/machinery side submits a
   *  desired end. One pending proposal at a time; every proposal and
   *  decision is a durable event row (history never overwritten). */
  async requestExtension(
    actor: ActorContext,
    companyId: string,
    allocationId: string,
    input: {
      expectedVersion: number;
      requestedEndAt: Date;
      reason: string;
      idempotencyKey: string;
    },
  ) {
    if (input.reason.trim().length < 5) {
      fail('reason', 'an extension reason is required');
    }
    await this.requireEmployee(actor, companyId);
    const a0 = await this.loadForMutation(companyId, allocationId);
    if (a0 === null) throw new MachineryEntityNotFoundError('MACHINE_ALLOCATION');
    await this.assertEitherDeptOp(actor, companyId, a0.machineryDepartmentId, a0.requestingDepartmentId, OP_EXTENSION_REQUEST);
    await this.assertSiteScope(actor, companyId, a0.siteId);
    if (input.requestedEndAt <= a0.reservedEndAt) {
      fail('requestedEndAt', 'an extension must extend beyond the current reserved end');
    }
    try {
      return await this.prisma.$transaction(async (tx) => {
        await this.lockMachine(tx, companyId, a0.machineId);
        if (
          await this.replayed(
            tx, companyId, allocationId, 'EXTENSION_REQUESTED', 'extension-request', input.idempotencyKey,
            this.commandFingerprint('extension-request', { ...input, requestedEndAt: input.requestedEndAt.toISOString() }),
          )
        ) {
          return { allocation: this.toSummary(await this.reload(tx, companyId, allocationId)), replayed: true };
        }
        if (a0.requestedEndAtExtension !== null) {
          throw new AppError(
            409, 'EXTENSION_ALREADY_PENDING',
            'an extension proposal is already pending — it must be decided first',
          );
        }
        await this.guardTransition(
          tx, companyId, allocationId, input.expectedVersion,
          ['RESERVED', 'HANDED_OVER', 'IN_USE'],
          {
            requestedEndAtExtension: input.requestedEndAt,
            version: { increment: 1 },
            decisionIdempotencyKey: `extension-request:${input.idempotencyKey}`,
          },
          'ALLOCATION_NOT_EXTENDABLE',
          'extensions can only be proposed on an active allocation',
        );
        await this.writeEvent(tx, companyId, a0, actor.actorId, 'EXTENSION_REQUESTED', a0.status, a0.status, {
          commandKey: `extension-request:${input.idempotencyKey}`,
          commandFingerprint: this.commandFingerprint('extension-request', { ...input, requestedEndAt: input.requestedEndAt.toISOString() }),
          requestedEndAt: input.requestedEndAt.toISOString(),
          reason: input.reason.trim(),
          proposedByPrincipalId: actor.actorId,
        });
        await this.writeAudit(tx, actor, companyId, 'MACHINE_ALLOCATION_EXTENSION_REQUESTED', allocationId, a0.status, a0.status, { code: a0.code, requestedEndAt: input.requestedEndAt.toISOString() });
        await this.notify(tx, companyId, a0, actor.actorId, 'MACHINE_ALLOCATION_EXTENSION_REQUESTED', `malloc:${allocationId}:extension-request:${input.expectedVersion}`);
        const row = await this.reload(tx, companyId, allocationId);
        return { allocation: this.toSummary(row), replayed: false };
      });
    } catch (e) {
      throw this.mapConstraintError(e);
    }
  }

  /** Extension decision — a machinery reviewer (≠ requester, ≠ proposer)
   *  approves or rejects the pending proposal. Approval re-checks
   *  conflicts, buffers, and evidence validity for the extended interval;
   *  the exclusion constraint is the final arbiter. Rejection leaves the
   *  reservation untouched — an overdue allocation stays in custody. */
  async decideExtension(
    actor: ActorContext,
    companyId: string,
    allocationId: string,
    input: {
      expectedVersion: number;
      decision: 'APPROVED' | 'REJECTED';
      approvedEndAt?: Date | undefined;
      reason?: string | undefined;
      idempotencyKey: string;
    },
  ) {
    await this.requireEmployee(actor, companyId);
    const a0 = await this.loadForMutation(companyId, allocationId);
    if (a0 === null) throw new MachineryEntityNotFoundError('MACHINE_ALLOCATION');
    await this.ops.assertOperationAtDepartment(
      actor, companyId, a0.machineryDepartmentId,
      input.decision === 'APPROVED' ? OP_EXTENSION_APPROVE : OP_EXTENSION_REJECT,
    );
    if (a0.request?.requesterPrincipalId === actor.actorId) {
      throw new ForbiddenError(
        'SELF_DECISION_DENIED',
        'the requester cannot decide an extension on their own reservation',
      );
    }
    await this.assertSiteScope(actor, companyId, a0.siteId);
    const actionName = input.decision === 'APPROVED' ? 'EXTENSION_APPROVED' : 'EXTENSION_REJECTED';
    const commandName = 'extension-decide';
    try {
      return await this.prisma.$transaction(async (tx) => {
        await this.lockMachine(tx, companyId, a0.machineId);
        const fingerprint = this.commandFingerprint(commandName, { ...input, approvedEndAt: input.approvedEndAt?.toISOString() });
        if (
          await this.replayed(tx, companyId, allocationId, actionName, commandName, input.idempotencyKey, fingerprint)
        ) {
          return { allocation: this.toSummary(await this.reload(tx, companyId, allocationId)), replayed: true };
        }
        const latest = await tx.machineAllocation.findFirst({
          where: { id: allocationId, companyId },
          select: { requestedEndAtExtension: true },
        });
        if (latest === null) throw new MachineryEntityNotFoundError('MACHINE_ALLOCATION');
        const pendingEnd = latest.requestedEndAtExtension;
        if (pendingEnd === null) {
          throw new AppError(409, 'NO_EXTENSION_PENDING', 'no extension proposal is pending on this allocation');
        }
        // The proposer — from the pending proposal event — cannot decide.
        const proposal = await tx.machineAllocationEvent.findFirst({
          where: { companyId, allocationId, action: 'EXTENSION_REQUESTED' },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: { payloadJson: true },
        });
        const proposedBy = (proposal?.payloadJson as { proposedByPrincipalId?: string } | null)
          ?.proposedByPrincipalId ?? null;
        if (proposedBy === actor.actorId) {
          throw new ForbiddenError(
            'SELF_DECISION_DENIED',
            'the extension proposer cannot decide their own proposal',
          );
        }
        const machine = await this.loadMachine(tx, companyId, a0.machineId);
        const data: Prisma.MachineAllocationUncheckedUpdateManyInput = {
          requestedEndAtExtension: null,
          version: { increment: 1 },
          decisionIdempotencyKey: `${commandName}:${input.idempotencyKey}`,
        };
        let approvedEnd: Date | null = null;
        if (input.decision === 'APPROVED') {
          approvedEnd = input.approvedEndAt ?? pendingEnd;
          if (approvedEnd <= a0.reservedStartAt) {
            fail('approvedEndAt', 'the approved end must be after the reserved start');
          }
          // Evidence + operator validity must cover the EXTENDED interval.
          const forward = await this.requireGates().readiness.evaluateForwardValidity(companyId, machine, approvedEnd, tx);
          if (forward.expiring.length > 0) {
            throw new DetailedValidationError(
              'EVIDENCE_EXPIRES_IN_WINDOW',
              'mandatory evidence expires inside the extended interval',
              { codes: forward.expiring.map((e) => e.code), items: forward.expiring },
              409,
            );
          }
          if (a0.operatorEmployeeId !== null) {
            await this.assertOperatorEligible(tx, companyId, a0.operatorEmployeeId, machine, approvedEnd);
          }
          data.reservedEndAt = approvedEnd;
          data.effectiveEndAt = new Date(approvedEnd.getTime() + a0.bufferAfterMinutes * 60000);
        }
        await this.guardTransition(
          tx, companyId, allocationId, input.expectedVersion,
          ['RESERVED', 'HANDED_OVER', 'IN_USE'],
          data,
          'ALLOCATION_NOT_EXTENDABLE',
          'extensions can only be decided on an active allocation',
        );
        await this.writeEvent(tx, companyId, a0, actor.actorId, actionName, a0.status, a0.status, {
          commandKey: `${commandName}:${input.idempotencyKey}`,
          commandFingerprint: fingerprint,
          decision: input.decision,
          requestedEndAt: pendingEnd.toISOString(),
          approvedEndAt: approvedEnd?.toISOString() ?? null,
          reason: blankToNull(input.reason),
          decidedByPrincipalId: actor.actorId,
          proposedByPrincipalId: proposedBy,
        });
        await this.writeAudit(tx, actor, companyId, `MACHINE_ALLOCATION_${actionName}`, allocationId, a0.status, a0.status, { code: a0.code, decision: input.decision });
        await this.notify(tx, companyId, a0, actor.actorId, 'MACHINE_ALLOCATION_EXTENSION_DECIDED', `malloc:${allocationId}:extension-decided:${input.expectedVersion}`);
        const row = await this.reload(tx, companyId, allocationId);
        return { allocation: this.toSummary(row), replayed: false };
      });
    } catch (e) {
      throw this.mapConstraintError(e);
    }
  }

  /** RESERVED → RESERVED with a new interval — pre-handover schedule
   *  adjustment. Re-runs suitability context (readiness, episodes, evidence
   *  window, operator eligibility) under the machine lock; the exclusion
   *  constraint is the final conflict arbiter. Original times survive in
   *  the event history. */
  async reschedule(
    actor: ActorContext,
    companyId: string,
    allocationId: string,
    input: {
      expectedVersion: number;
      newStartAt: Date;
      newEndAt: Date;
      reason: string;
      idempotencyKey: string;
    },
  ) {
    this.requireGates();
    if (input.reason.trim().length < 10) {
      fail('reason', 'a reschedule reason of at least 10 characters is required');
    }
    if (input.newEndAt <= input.newStartAt) {
      fail('newEndAt', 'the new end must be after the new start');
    }
    await this.requireEmployee(actor, companyId);
    const a0 = await this.loadForMutation(companyId, allocationId);
    if (a0 === null) throw new MachineryEntityNotFoundError('MACHINE_ALLOCATION');
    await this.ops.assertOperationAtDepartment(
      actor, companyId, a0.machineryDepartmentId, OP_SCHEDULE_ADJUST,
    );
    if (a0.request?.requesterPrincipalId === actor.actorId) {
      throw new ForbiddenError(
        'SELF_DECISION_DENIED',
        'the requester cannot reschedule their own reservation through the machinery path',
      );
    }
    await this.assertSiteScope(actor, companyId, a0.siteId);
    try {
      return await this.prisma.$transaction(async (tx) => {
        await this.lockMachine(tx, companyId, a0.machineId);
        const fingerprint = this.commandFingerprint('reschedule', {
          ...input,
          newStartAt: input.newStartAt.toISOString(),
          newEndAt: input.newEndAt.toISOString(),
        });
        if (
          await this.replayed(tx, companyId, allocationId, 'RESCHEDULED', 'reschedule', input.idempotencyKey, fingerprint)
        ) {
          return { allocation: this.toSummary(await this.reload(tx, companyId, allocationId)), replayed: true };
        }
        const machine = await this.loadMachine(tx, companyId, a0.machineId);
        await this.assertUsable(tx, companyId, machine, input.newEndAt);
        if (a0.operatorEmployeeId !== null) {
          await this.assertOperatorEligible(tx, companyId, a0.operatorEmployeeId, machine, input.newEndAt);
        }
        await this.guardTransition(
          tx, companyId, allocationId, input.expectedVersion, ['RESERVED'],
          {
            reservedStartAt: input.newStartAt,
            reservedEndAt: input.newEndAt,
            effectiveStartAt: new Date(input.newStartAt.getTime() - a0.bufferBeforeMinutes * 60000),
            effectiveEndAt: new Date(input.newEndAt.getTime() + a0.bufferAfterMinutes * 60000),
            version: { increment: 1 },
            decisionIdempotencyKey: `reschedule:${input.idempotencyKey}`,
          },
          'ALLOCATION_NOT_RESERVED',
          'only a RESERVED allocation can be rescheduled — use returns after handover',
        );
        await this.writeEvent(tx, companyId, a0, actor.actorId, 'RESCHEDULED', 'RESERVED', 'RESERVED', {
          commandKey: `reschedule:${input.idempotencyKey}`,
          commandFingerprint: fingerprint,
          previousStartAt: a0.reservedStartAt.toISOString(),
          previousEndAt: a0.reservedEndAt.toISOString(),
          newStartAt: input.newStartAt.toISOString(),
          newEndAt: input.newEndAt.toISOString(),
          reason: input.reason.trim(),
        });
        await this.writeAudit(tx, actor, companyId, 'MACHINE_ALLOCATION_RESCHEDULED', allocationId, 'RESERVED', 'RESERVED', { code: a0.code });
        await this.notify(tx, companyId, a0, actor.actorId, 'MACHINE_ALLOCATION_RESCHEDULED', `malloc:${allocationId}:reschedule:${input.expectedVersion}`);
        const row = await this.reload(tx, companyId, allocationId);
        return { allocation: this.toSummary(row), replayed: false };
      });
    } catch (e) {
      throw this.mapConstraintError(e);
    }
  }

  /** Operator assign / reassign / end. Re-evaluates OPERATOR competency
   *  live against the machine; the operator planned-overlap exclusion and
   *  open-custody unique index are the final arbiters — reassignment races
   *  across machines serialize on the machine-row lock. Custody is NEVER
   *  implied: changing the operator field does not move physical custody
   *  (handoverToEmployeeId is untouched). In-use reassignment needs an
   *  explicit changeover effective time and reason. */
  async changeOperator(
    actor: ActorContext,
    companyId: string,
    allocationId: string,
    input: {
      expectedVersion: number;
      action: 'ASSIGN' | 'REASSIGN' | 'END';
      operatorEmployeeId?: string | undefined;
      effectiveAt?: Date | undefined;
      reason?: string | undefined;
      idempotencyKey: string;
    },
  ) {
    this.requireGates();
    await this.requireEmployee(actor, companyId);
    const a0 = await this.loadForMutation(companyId, allocationId);
    if (a0 === null) throw new MachineryEntityNotFoundError('MACHINE_ALLOCATION');
    const op =
      input.action === 'ASSIGN' ? OP_OPERATOR_ASSIGN
      : input.action === 'REASSIGN' ? OP_OPERATOR_REASSIGN
      : OP_OPERATOR_END;
    await this.ops.assertOperationAtDepartment(actor, companyId, a0.machineryDepartmentId, op);
    await this.assertSiteScope(actor, companyId, a0.siteId);
    if (input.action !== 'END' && input.operatorEmployeeId === undefined) {
      fail('operatorEmployeeId', 'the target operator is required');
    }
    const inCustody = (CUSTODY_STATUSES as readonly string[]).includes(a0.status);
    if (input.action === 'REASSIGN' && inCustody) {
      if (input.effectiveAt === undefined) {
        fail('effectiveAt', 'an explicit changeover time is required while custody is open');
      }
      if ((input.reason ?? '').trim().length < 5) {
        fail('reason', 'a changeover reason is required while custody is open');
      }
    }
    const actionName =
      input.action === 'ASSIGN' ? 'OPERATOR_ASSIGNED'
      : input.action === 'REASSIGN' ? 'OPERATOR_REASSIGNED'
      : 'OPERATOR_UNASSIGNED';
    const commandName = `operator-${input.action.toLowerCase()}`;
    try {
      return await this.prisma.$transaction(async (tx) => {
        await this.lockMachine(tx, companyId, a0.machineId);
        const fingerprint = this.commandFingerprint(commandName, { ...input, effectiveAt: input.effectiveAt?.toISOString() });
        if (
          await this.replayed(tx, companyId, allocationId, actionName, commandName, input.idempotencyKey, fingerprint)
        ) {
          return { allocation: this.toSummary(await this.reload(tx, companyId, allocationId)), replayed: true };
        }
        const machine = await this.loadMachine(tx, companyId, a0.machineId);
        const horizonEnd = a0.requestedEndAtExtension ?? a0.reservedEndAt;
        const data: Prisma.MachineAllocationUncheckedUpdateManyInput = {
          version: { increment: 1 },
          decisionIdempotencyKey: `${commandName}:${input.idempotencyKey}`,
        };
        if (input.action === 'END') {
          if (a0.operatorEmployeeId === null) {
            fail('operatorEmployeeId', 'no operator is assigned');
          }
          const required = a0.request?.operatorRequired ?? a0.operatorState !== 'NONE_REQUIRED';
          if (inCustody && required) {
            throw new AppError(
              409, 'OPERATOR_REQUIRED_IN_CUSTODY',
              'a required operator cannot be ended while custody is open — reassign or return first',
            );
          }
          data.operatorEmployeeId = null;
          data.operatorState = required ? 'REQUIRED_UNASSIGNED' : 'NONE_REQUIRED';
        } else {
          const targetId = input.operatorEmployeeId;
          if (targetId === undefined) fail('operatorEmployeeId', 'the target operator is required');
          const target = await tx.employee.findFirst({
            where: { id: targetId, companyId, status: 'ACTIVE' },
            select: { id: true },
          });
          if (target === null) fail('operatorEmployeeId', 'unknown or inactive employee');
          if (input.action === 'ASSIGN' && a0.operatorEmployeeId !== null) {
            fail('action', 'an operator is already assigned — use REASSIGN');
          }
          if (input.action === 'REASSIGN') {
            if (a0.operatorEmployeeId === null) {
              fail('action', 'no operator is assigned — use ASSIGN');
            }
            if (a0.operatorEmployeeId === targetId) {
              fail('operatorEmployeeId', 'the proposed operator is already assigned');
            }
          }
          // Active-custody conflict — an operator holding open custody on
          // another machine cannot be assigned here even if the planned
          // windows don't overlap (the unique index only catches the
          // custody-side transition, not this RESERVED-row update).
          const custodyElsewhere = await tx.machineAllocation.findFirst({
            where: {
              companyId,
              operatorEmployeeId: targetId,
              status: { in: [...CUSTODY_STATUSES] },
              id: { not: allocationId },
            },
            select: { code: true },
          });
          if (custodyElsewhere !== null) {
            throw new AppError(
              409, 'OPERATOR_IN_CUSTODY',
              `the operator already holds open custody on allocation ${custodyElsewhere.code}`,
            );
          }
          await this.assertOperatorEligible(tx, companyId, targetId, machine, horizonEnd);
          data.operatorEmployeeId = targetId;
          data.operatorState = 'ASSIGNED';
        }
        await this.guardTransition(
          tx, companyId, allocationId, input.expectedVersion,
          ['RESERVED', 'HANDED_OVER', 'IN_USE'],
          data,
          'ALLOCATION_NOT_ACTIVE',
          'operator changes apply only to active allocations',
        );
        await this.writeEvent(tx, companyId, a0, actor.actorId, actionName, a0.status, a0.status, {
          commandKey: `${commandName}:${input.idempotencyKey}`,
          commandFingerprint: fingerprint,
          previousOperatorEmployeeId: a0.operatorEmployeeId,
          newOperatorEmployeeId: input.action === 'END' ? null : input.operatorEmployeeId,
          effectiveAt: input.effectiveAt?.toISOString() ?? null,
          reason: blankToNull(input.reason),
        });
        await this.writeAudit(tx, actor, companyId, `MACHINE_ALLOCATION_${actionName}`, allocationId, a0.status, a0.status, {
          code: a0.code,
          previousOperatorEmployeeId: a0.operatorEmployeeId,
          newOperatorEmployeeId: input.action === 'END' ? null : input.operatorEmployeeId,
        });
        await this.notify(tx, companyId, a0, actor.actorId, `MACHINE_ALLOCATION_${actionName}`, `malloc:${allocationId}:${commandName}:${input.expectedVersion}`);
        const row = await this.reload(tx, companyId, allocationId);
        return { allocation: this.toSummary(row), replayed: false };
      });
    } catch (e) {
      throw this.mapConstraintError(e);
    }
  }

  // ------------------------------------------------------------------
  // Internals
  // ------------------------------------------------------------------
  private requireGates(): {
    readiness: RequestReadinessGate;
    competency: RequestCompetencyEvaluator;
  } {
    if (this.gates === undefined) {
      throw new AppError(500, 'MACHINERY_NOT_CONFIGURED', 'custody gates are not wired');
    }
    return this.gates;
  }

  /** The fingerprint identifies the command's business payload only —
   *  expectedVersion/idempotencyKey are transport metadata: a legitimate
   *  retry after later transitions carries the new version and must still
   *  match the original receipt. */
  private commandFingerprint(action: string, input: unknown): string {
    const business =
      input !== null && typeof input === 'object' ? ({ ...input } as Record<string, unknown>) : {};
    delete business.expectedVersion;
    delete business.idempotencyKey;
    return createHash('sha256').update(stableStringify({ action, input: business })).digest('hex');
  }

  /** Per-command durable receipt — a matching `{commandKey}` event means
   *  this exact command already committed (even if later commands advanced
   *  the version); a key reused with a different payload conflicts. */
  private async replayed(
    tx: Tx,
    companyId: string,
    allocationId: string,
    action: string,
    commandName: string,
    idempotencyKey: string,
    fingerprint: string,
  ): Promise<boolean> {
    const prior = await tx.machineAllocationEvent.findFirst({
      where: {
        companyId,
        allocationId,
        action,
        payloadJson: { path: ['commandKey'], equals: `${commandName}:${idempotencyKey}` },
      },
      select: { payloadJson: true },
    });
    if (prior === null) return false;
    const priorFingerprint = (prior.payloadJson as { commandFingerprint?: string } | null)
      ?.commandFingerprint;
    if (priorFingerprint !== fingerprint) {
      throw new AppError(
        409, 'MACHINERY_IDEMPOTENCY_CONFLICT',
        'this idempotency key was already used with a different payload',
      );
    }
    return true;
  }

  private async reload(tx: Tx, companyId: string, allocationId: string): Promise<AllocationRow> {
    return tx.machineAllocation.findFirstOrThrow({
      where: { id: allocationId, companyId },
      select: ALLOCATION_SELECT,
    });
  }

  /** Guarded status+version transition. count=0 → state error when the row
   *  left the allowed set, else version conflict. */
  private async guardTransition(
    tx: Tx,
    companyId: string,
    allocationId: string,
    expectedVersion: number,
    fromStatuses: readonly string[],
    data: Prisma.MachineAllocationUncheckedUpdateManyInput,
    staleCode: string,
    staleMessage: string,
  ): Promise<void> {
    const updated = await tx.machineAllocation.updateMany({
      where: {
        id: allocationId,
        companyId,
        version: expectedVersion,
        status: { in: [...fromStatuses] as never[] },
      },
      data,
    });
    if (updated.count === 1) return;
    const latest = await tx.machineAllocation.findFirst({
      where: { id: allocationId, companyId },
      select: { status: true, version: true },
    });
    if (latest === null) throw new MachineryEntityNotFoundError('MACHINE_ALLOCATION');
    if (!(fromStatuses).includes(latest.status)) {
      if ((CUSTODY_STATUSES as readonly string[]).includes(latest.status)) {
        throw new AppError(409, 'ALLOCATION_IN_CUSTODY', `${staleMessage} — the machine is in custody`);
      }
      throw new AppError(409, 'MACHINERY_TRANSITION', staleMessage);
    }
    throw new MachineryVersionConflictError();
  }

  private async lockMachine(tx: Tx, companyId: string, machineId: string): Promise<void> {
    // Identical ordering to accept + the B1/B3 hold/clearance write paths —
    // a handover racing a safety hold can never interleave.
    await tx.$executeRaw`SELECT "id" FROM "Machine" WHERE "id" = ${machineId}::uuid AND "companyId" = ${companyId}::uuid FOR UPDATE`;
  }

  private async loadForMutation(companyId: string, allocationId: string) {
    return this.prisma.machineAllocation.findFirst({
      where: { id: allocationId, companyId },
      select: {
        ...ALLOCATION_SELECT,
        headOfficeId: true,
        returnedByPrincipalId: true,
        request: {
          select: {
            id: true,
            code: true,
            status: true,
            requesterPrincipalId: true,
            requesterEmployeeId: true,
            responsibleEmployeeId: true,
            supervisorEmployeeId: true,
            operatorRequired: true,
            headOfficeId: true,
            machineryDepartmentId: true,
            requestingDepartmentId: true,
            siteId: true,
          },
        },
      },
    });
  }
  private machineSelect = {
    id: true,
    code: true,
    siteId: true,
    projectId: true,
    departmentId: true,
    categoryId: true,
    status: true,
    registerState: true,
    subcategory: true,
    manufacturer: true,
    model: true,
  } satisfies Prisma.MachineSelect;

  private async loadMachine(tx: Tx, companyId: string, machineId: string) {
    const machine = await tx.machine.findFirst({
      where: { id: machineId, companyId },
      select: this.machineSelect,
    });
    if (machine === null) throw new MachineryEntityNotFoundError('MACHINE');
    if (machine.status !== 'REGISTERED' || machine.registerState !== 'ACTIVE_ENTRY') {
      throw new AppError(409, 'MACHINE_NOT_ACTIVE', 'the machine is not an active register entry');
    }
    return machine;
  }

  private async loadSite(tx: Tx, companyId: string, siteId: string) {
    const site = await tx.site.findFirst({
      where: { id: siteId, companyId },
      select: { id: true, projectId: true, project: { select: { headOfficeId: true } } },
    });
    if (site === null) throw new MachineryEntityNotFoundError('SITE');
    return site;
  }

  private async assertSiteScope(actor: ActorContext, companyId: string, siteId: string) {
    const site = await this.prisma.site.findFirst({
      where: { id: siteId, companyId },
      select: { id: true, projectId: true, project: { select: { headOfficeId: true } } },
    });
    if (site === null || !(await this.apiScopeCoversSite(actor.actorId, companyId, site))) {
      throw new ForbiddenError('REQUEST_SCOPE_DENIED', 'the caller’s machinery scope does not cover the allocation site');
    }
  }

  /** Requester-side custody ops accept the operation at EITHER the
   *  machinery or the requesting department. */
  private async assertEitherDeptOp(
    actor: ActorContext,
    companyId: string,
    machineryDepartmentId: string,
    requestingDepartmentId: string,
    op: string,
  ) {
    const covered = await this.ops.departmentsWhereOperationEffective(
      actor,
      companyId,
      op,
      [machineryDepartmentId, requestingDepartmentId],
    );
    if (covered.size === 0) {
      throw new ForbiddenError(
        'OPERATION_NOT_ASSIGNED',
        `the operation ${op} is not effective at the machinery or requesting department`,
      );
    }
  }

  /** Live readiness + open episodes + forward evidence validity — the
   *  same gate M3 acceptance used, re-evaluated at use time. */
  private async assertUsable(
    tx: Tx,
    companyId: string,
    machine: { id: string; categoryId: string; siteId: string },
    horizonEnd: Date,
  ) {
    const readiness = await this.requireGates().readiness.evaluateReadiness(companyId, machine.id, new Date(), tx);
    if (readiness.state !== 'READY' && readiness.state !== 'READY_WITH_ADVISORY') {
      throw new DetailedValidationError(
        'MACHINE_NOT_READY',
        `machine readiness is ${readiness.state} — the machine is not usable`,
        {
          state: readiness.state,
          blockers: readiness.blockers.map((b) => b.code),
          configurationGaps: readiness.configurationGaps.map((g) => g.code),
        },
        409,
      );
    }
    const openEpisodes = await tx.machineMaintenanceEpisode.count({
      where: {
        companyId,
        machineId: machine.id,
        status: { in: ['OPEN', 'REPAIR_IN_PROGRESS', 'REPAIR_EVIDENCE_SUBMITTED'] },
      },
    });
    if (openEpisodes > 0) {
      throw new AppError(409, 'MAINTENANCE_EPISODE_OPEN', `${openEpisodes} maintenance episode(s) are open — the machine is not usable`);
    }
    const forward = await this.requireGates().readiness.evaluateForwardValidity(companyId, machine, horizonEnd, tx);
    if (forward.expiring.length > 0) {
      throw new DetailedValidationError(
        'EVIDENCE_EXPIRES_IN_WINDOW',
        'mandatory evidence expires inside the interval',
        { codes: forward.expiring.map((e) => e.code), items: forward.expiring },
        409,
      );
    }
  }

  /** Real OPERATOR competency evaluation — VERIFIED + qualification that
   *  survives the interval. Never inferred from designation. */
  private async assertOperatorEligible(
    tx: Tx,
    companyId: string,
    operatorEmployeeId: string,
    machine: { id: string; categoryId: string; subcategory: string | null; manufacturer: string | null; model: string | null },
    horizonEnd: Date,
  ) {
    const emp = await tx.employee.findFirst({
      where: { id: operatorEmployeeId, companyId, status: 'ACTIVE' },
      select: { id: true },
    });
    if (emp === null) {
      throw new AppError(409, 'OPERATOR_NOT_QUALIFIED', 'the operator is not an active employee');
    }
    const evalResult = await this.requireGates().competency.evaluate(companyId, operatorEmployeeId, 'OPERATOR', {
      categoryId: machine.categoryId,
      machineTypeKey: machine.subcategory,
      manufacturer: machine.manufacturer,
      model: machine.model,
    });
    if (evalResult.status !== 'VERIFIED') {
      throw new DetailedValidationError(
        'OPERATOR_NOT_QUALIFIED',
        'the operator is not qualified for this machine',
        { status: evalResult.status, reason: evalResult.reason },
        409,
      );
    }
    if (evalResult.validUntil !== null && new Date(evalResult.validUntil) < horizonEnd) {
      throw new DetailedValidationError(
        'EVIDENCE_EXPIRES_IN_WINDOW',
        'operator qualification expires inside the interval',
        { codes: ['OPERATOR_QUALIFICATION_EXPIRES_IN_WINDOW'], items: [{ code: 'OPERATOR_QUALIFICATION_EXPIRES_IN_WINDOW', detail: `applicability valid until ${evalResult.validUntil}`, validUntil: evalResult.validUntil }] },
        409,
      );
    }
    if (evalResult.applicabilityId !== null) {
      const applicability = await tx.machineCompetencyApplicability.findFirst({
        where: { id: evalResult.applicabilityId, companyId },
        select: { employeeDocument: { select: { expiryDate: true } } },
      });
      const docExpiry = applicability?.employeeDocument.expiryDate ?? null;
      if (docExpiry !== null && docExpiry < horizonEnd) {
        throw new DetailedValidationError(
          'EVIDENCE_EXPIRES_IN_WINDOW',
          'operator qualification document expires inside the interval',
          { codes: ['OPERATOR_DOCUMENT_EXPIRES_IN_WINDOW'], items: [{ code: 'OPERATOR_DOCUMENT_EXPIRES_IN_WINDOW', detail: `backing document expires ${docExpiry.toISOString()}`, validUntil: docExpiry.toISOString() }] },
          409,
        );
      }
    }
  }

  /** Photo/evidence documents: same rule as request attachments —
   *  AVAILABLE status and a scope covering the allocation site. */
  private async validateEvidenceDocs(
    tx: Tx,
    companyId: string,
    site: { id: string; projectId: string; project: { headOfficeId: string } },
    documentIds: string[],
  ): Promise<void> {
    if (documentIds.length === 0) return;
    const docs = await tx.document.findMany({
      where: { companyId, id: { in: documentIds } },
      select: { id: true, status: true, scopeType: true, headOfficeId: true, projectId: true, siteId: true },
    });
    const byId = new Map(docs.map((d) => [d.id, d]));
    const problems: string[] = [];
    for (const id of documentIds) {
      const d = byId.get(id);
      if (d === undefined) {
        problems.push(`${id}: unknown document`);
        continue;
      }
      if (d.status !== 'AVAILABLE') {
        problems.push(`${id}: not available for linking (${d.status})`);
        continue;
      }
      const covers =
        d.scopeType === 'COMPANY' ||
        (d.scopeType === 'SITE' && d.siteId === site.id) ||
        (d.scopeType === 'PROJECT' && d.projectId === site.projectId) ||
        (d.scopeType === 'HEAD_OFFICE' && d.headOfficeId === site.project.headOfficeId);
      if (!covers) problems.push(`${id}: document scope does not cover the allocation site`);
    }
    if (problems.length > 0) fail('photoDocumentIds', problems.join('; '));
  }

  /** Damage recorded at return — the defect IS the durable record;
   *  CRITICAL additionally persists the provisional protective hold
   *  (AUTOMATIC_CRITICAL_FINDING) inside this same transaction — identical
   *  to the B1 damage-report path, inlined here so custody + protection are
   *  one atomic unit. */
  private async recordDamage(
    tx: Tx,
    actor: ActorContext,
    companyId: string,
    machine: { id: string; code: string; siteId: string; projectId: string; departmentId: string },
    damage: CustodyDamage | undefined,
    photoDocumentIds: string[],
  ): Promise<{ id: string; holdCreated: boolean } | null> {
    if (damage === undefined) return null;
    const employee = await tx.employee.findFirst({
      where: { companyId, principalId: actor.actorId, status: 'ACTIVE' },
      select: { id: true },
    });
    if (employee === null) {
      throw new ForbiddenError('NOT_AN_EMPLOYEE', 'only employees can record damage');
    }
    const now = new Date();
    const defect = await tx.machineDamageReport.create({
      data: {
        companyId,
        machineId: machine.id,
        departmentId: machine.departmentId,
        siteId: machine.siteId,
        projectId: machine.projectId,
        itemKey: damage.itemKey ?? null,
        severity: damage.severity,
        description: damage.description.trim(),
        immediateAction: damage.immediateAction ?? null,
        photoDocumentIds,
        observedAt: null,
        serverRecordedAt: now,
        reportedByEmployeeId: employee.id,
        reportedByPrincipalId: actor.actorId,
        idempotencyKey: `return-damage:${randomUUID()}`,
      },
    });
    await tx.auditLog.create({
      data: auditEntry(actor, {
        companyId,
        action: 'MACHINE_DAMAGE_REPORTED',
        entityType: 'MACHINE_DAMAGE_REPORT',
        entityId: defect.id,
        statusAfter: 'OPEN',
        metadata: { machineId: machine.id, severity: damage.severity, source: 'ALLOCATION_RETURN' },
      }) as never,
    });
    let holdCreated = false;
    if (damage.severity === 'CRITICAL') {
      const findingKey = findingKeyForDamage(defect.id);
      try {
        const hold = await tx.machineSafetyHold.create({
          data: {
            companyId,
            machineId: machine.id,
            siteId: machine.siteId,
            projectId: machine.projectId,
            source: 'AUTOMATIC_CRITICAL_FINDING',
            findingKey,
            damageReportId: defect.id,
            provisional: true,
            reason: `automatic protective hold — critical damage recorded at return: ${damage.description.trim().slice(0, 200)}`,
            appliedByPrincipalId: null,
            appliedAt: now,
          },
        });
        holdCreated = true;
        await tx.auditLog.create({
          data: auditEntry(actor, {
            companyId,
            action: 'MACHINE_SAFETY_HOLD_APPLIED',
            entityType: 'MACHINE_SAFETY_HOLD',
            entityId: hold.id,
            statusAfter: 'ACTIVE',
            metadata: { machineId: machine.id, findingKey, source: 'AUTOMATIC_CRITICAL_FINDING', provisional: true },
          }) as never,
        });
      } catch (e) {
        if ((e as { code?: string }).code !== 'P2002') throw e;
        holdCreated = true; // already protected — never a second ledger
      }
    }
    return { id: defect.id, holdCreated };
  }

  /** Custody event + counterparty outbox + availability-refresh hint. */
  private async notify(
    tx: Tx,
    companyId: string,
    a: MutationRow,
    actorId: string,
    eventType: string,
    eventKey: string,
  ): Promise<void> {
    const recipients = await this.counterpartyPrincipals(tx, companyId, a, actorId);
    if (recipients.length > 0) {
      await this.emitOutbox(tx, {
        companyId,
        eventType,
        aggregateType: 'MACHINE_ALLOCATION',
        aggregateId: a.id,
        eventKey,
        payload: {
          recipientPrincipalIds: recipients,
          summary: {
            allocationId: a.id,
            allocationCode: a.code,
            machineId: a.machineId,
            siteId: a.siteId,
            ...(a.request !== null ? { requestId: a.request.id, requestCode: a.request.code } : {}),
            appPath: `/machinery-allocations/${a.id}`,
          },
        },
      });
    }
    const hintRecipients = await this.scheduleViewerPrincipals(tx, companyId, a);
    if (hintRecipients.length > 0) {
      await this.emitOutbox(tx, {
        companyId,
        eventType: 'MACHINE_AVAILABILITY_CHANGED',
        aggregateType: 'MACHINE_AVAILABILITY',
        aggregateId: a.machineId,
        eventKey: `mavail:${a.machineId}:changed:${randomUUID()}`,
        payload: {
          recipientPrincipalIds: hintRecipients,
          summary: { machineId: a.machineId, siteId: a.siteId, appPath: `/machines/${a.machineId}/schedule` },
        },
      });
    }
  }

  private async scheduleViewerPrincipals(
    tx: Tx,
    companyId: string,
    a: MutationRow,
  ): Promise<string[]> {
    const deptIds = [a.machineryDepartmentId, a.requestingDepartmentId];
    const now = new Date();
    const members = await tx.departmentMembership.findMany({
      where: {
        companyId,
        departmentId: { in: deptIds },
        startedAt: { lte: now },
        OR: [{ endedAt: null }, { endedAt: { gt: now } }],
      },
      select: { employee: { select: { id: true, principalId: true, status: true } } },
    });
    const out: string[] = [];
    for (const deptId of deptIds) {
      for (const m of members) {
        if (m.employee.status !== 'ACTIVE' || m.employee.principalId === null) continue;
        const ops = await this.ops.effectiveOperationsAtDepartment(companyId, m.employee.id, deptId);
        if (ops.includes(OP_SCHEDULE_VIEW)) out.push(m.employee.principalId);
      }
    }
    return [...new Set(out)];
  }

  private async writeEvent(
    tx: Tx,
    companyId: string,
    a: { id: string; headOfficeId: string | null },
    actorPrincipalId: string,
    action: string,
    fromStatus: string,
    toStatus: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await tx.machineAllocationEvent.create({
      data: {
        companyId,
        allocationId: a.id,
        headOfficeId: a.headOfficeId,
        actorPrincipalId,
        action,
        fromStatus,
        toStatus,
        payloadJson: payload as never,
      },
    });
  }

  private async writeAudit(
    tx: Tx,
    actor: ActorContext,
    companyId: string,
    action: string,
    entityId: string,
    statusBefore: string,
    statusAfter: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    await tx.auditLog.create({
      data: auditEntry(actor, {
        companyId,
        action,
        entityType: 'MACHINE_ALLOCATION',
        entityId,
        statusBefore,
        statusAfter,
        metadata,
      }) as never,
    });
  }

  /** Post-rollback mapping — constraint violations become safe 409s. */
  private mapConstraintError(e: unknown): Error {
    if (e instanceof AppError) return e;
    const raw = (typeof e === 'object' && e !== null ? e : {}) as {
      code?: string;
      message?: string;
    };
    const msg = raw.message ?? String(e);
    if (raw.code === 'P2010' || raw.code === 'P2002' || msg.includes('constraint')) {
      if (msg.includes('machine_alloc_operator_no_overlap')) {
        return new AppError(409, 'OPERATOR_SLOT_CONFLICT', 'the operator already has an overlapping allocation');
      }
      if (msg.includes('machine_alloc_no_overlap')) {
        return new AppError(409, 'MACHINE_SLOT_CONFLICT', 'the machine already has an overlapping allocation');
      }
      if (msg.includes('operator_one_open_custody')) {
        return new AppError(409, 'OPERATOR_IN_CUSTODY', 'the operator already holds an open custody');
      }
      if (msg.includes('machine_one_open_custody')) {
        return new AppError(409, 'MACHINE_IN_CUSTODY', 'the machine already has an open custody');
      }
      if (msg.includes('exclusion constraint') || msg.includes('custody')) {
        return new AppError(409, 'ALLOCATION_IN_CUSTODY', 'the reservation state changed — reload and retry');
      }
    }
    return e instanceof Error ? e : new AppError(500, 'MACHINERY_ERROR', msg);
  }

  private async counterpartyPrincipals(
    tx: Tx,
    companyId: string,
    a: AllocationRow & {
      request: {
        requesterPrincipalId: string;
        requesterEmployeeId: string;
        responsibleEmployeeId: string | null;
        supervisorEmployeeId: string | null;
      } | null;
    },
    excludePrincipalId: string,
  ): Promise<string[]> {
    const out = new Set<string>();
    if (a.request !== null) {
      const empIds = [
        a.request.requesterEmployeeId,
        a.request.responsibleEmployeeId,
        a.request.supervisorEmployeeId,
      ].filter((x): x is string => x !== null);
      const emps = await tx.employee.findMany({
        where: { companyId, id: { in: empIds }, status: 'ACTIVE' },
        select: { principalId: true },
      });
      for (const e of emps) if (e.principalId !== null) out.add(e.principalId);
    }
    if (a.operatorEmployeeId !== null) {
      const op = await tx.employee.findFirst({
        where: { id: a.operatorEmployeeId, companyId, status: 'ACTIVE' },
        select: { principalId: true },
      });
      if (op?.principalId !== null && op !== null) out.add(op.principalId);
    }
    // Current reviewers at the routed dept.
    const now = new Date();
    const members = await tx.departmentMembership.findMany({
      where: {
        companyId,
        departmentId: a.machineryDepartmentId,
        startedAt: { lte: now },
        OR: [{ endedAt: null }, { endedAt: { gt: now } }],
      },
      select: { employee: { select: { id: true, principalId: true, status: true } } },
    });
    for (const m of members) {
      if (m.employee.status !== 'ACTIVE' || m.employee.principalId === null) continue;
      const ops = await this.ops.effectiveOperationsAtDepartment(
        companyId,
        m.employee.id,
        a.machineryDepartmentId,
      );
      if (ops.includes('MACHINERY_REQUEST_REVIEW')) out.add(m.employee.principalId);
    }
    out.delete(excludePrincipalId);
    return [...out];
  }

  private async emitOutbox(
    tx: Tx,
    data: {
      companyId: string;
      eventType: string;
      aggregateType: string;
      aggregateId: string;
      eventKey: string;
      payload: Record<string, unknown>;
    },
  ): Promise<void> {
    try {
      await tx.outboxEvent.create({
        data: {
          companyId: data.companyId,
          eventType: data.eventType,
          aggregateType: data.aggregateType,
          aggregateId: data.aggregateId,
          eventKey: data.eventKey,
          payload: data.payload as never,
        },
      });
    } catch (e) {
      if ((e as { code?: string }).code !== 'P2002') throw e;
    }
  }

  /** Batched safe summaries — display refs resolved in constant queries. */
  private async toSummaries(companyId: string, rows: AllocationRow[]) {
    if (rows.length === 0) return [];
    const machineIds = [...new Set(rows.map((r) => r.machineId))];
    const deptIds = [
      ...new Set(rows.flatMap((r) => [r.machineryDepartmentId, r.requestingDepartmentId])),
    ];
    const empIds = [
      ...new Set(
        rows.flatMap((r) => [
          ...(r.operatorEmployeeId === null ? [] : [r.operatorEmployeeId]),
          ...(r.handoverToEmployeeId === null ? [] : [r.handoverToEmployeeId]),
        ]),
      ),
    ];
    const siteIds = [...new Set(rows.map((r) => r.siteId))];
    const requestIds = [
      ...new Set(rows.flatMap((r) => (r.requestId === null ? [] : [r.requestId]))),
    ];
    const [machines, sites, depts, emps, requests] = await Promise.all([
      this.prisma.machine.findMany({
        where: { companyId, id: { in: machineIds } },
        select: { id: true, code: true, name: true },
      }),
      this.prisma.site.findMany({
        where: { companyId, id: { in: siteIds } },
        select: { id: true, code: true, name: true },
      }),
      this.prisma.department.findMany({
        where: { companyId, id: { in: deptIds } },
        select: { id: true, code: true, name: true },
      }),
      empIds.length === 0
        ? Promise.resolve([])
        : this.prisma.employee.findMany({
            where: { companyId, id: { in: empIds } },
            select: { id: true, employeeCode: true, displayName: true },
          }),
      requestIds.length === 0
        ? Promise.resolve([])
        : this.prisma.machineRequest.findMany({
            where: { companyId, id: { in: requestIds } },
            select: {
              id: true,
              code: true,
              responsibleEmployeeId: true,
              status: true,
            },
          }),
    ]);
    const machineBy = new Map(machines.map((m) => [m.id, m]));
    const siteBy = new Map(sites.map((s) => [s.id, s]));
    const deptBy = new Map(depts.map((d) => [d.id, d]));
    const empBy = new Map(emps.map((e) => [e.id, e]));
    const reqBy = new Map(requests.map((r) => [r.id, r]));
    const respIds = [
      ...new Set(
        requests.flatMap((r) => (r.responsibleEmployeeId === null ? [] : [r.responsibleEmployeeId])),
      ),
    ];
    const resps =
      respIds.length === 0
        ? []
        : await this.prisma.employee.findMany({
            where: { companyId, id: { in: respIds } },
            select: { id: true, employeeCode: true, displayName: true },
          });
    const respBy = new Map(resps.map((e) => [e.id, e]));
    return rows.map((a) => {
      const req = a.requestId === null ? undefined : reqBy.get(a.requestId);
      const resp = req?.responsibleEmployeeId
        ? (respBy.get(req.responsibleEmployeeId) ?? null)
        : null;
      return {
        id: a.id,
        code: a.code,
        requestId: a.requestId,
        requestCode: req?.code ?? null,
        requestStatus: req?.status ?? null,
        machineId: a.machineId,
        machine: machineBy.get(a.machineId) ?? null,
        siteId: a.siteId,
        site: siteBy.get(a.siteId) ?? null,
        projectId: a.projectId,
        requestingDepartment: deptBy.get(a.requestingDepartmentId) ?? null,
        machineryDepartment: deptBy.get(a.machineryDepartmentId) ?? null,
        responsibleEmployee: resp,
        reservedStartAt: a.reservedStartAt.toISOString(),
        reservedEndAt: a.reservedEndAt.toISOString(),
        bufferBeforeMinutes: a.bufferBeforeMinutes,
        bufferAfterMinutes: a.bufferAfterMinutes,
        effectiveStartAt: a.effectiveStartAt.toISOString(),
        effectiveEndAt: a.effectiveEndAt.toISOString(),
        ...this.lifecycleSummary(a),
        handoverToEmployee:
          a.handoverToEmployeeId === null ? null : (empBy.get(a.handoverToEmployeeId) ?? null),
        operatorEmployeeId: a.operatorEmployeeId,
        operator:
          a.operatorEmployeeId === null ? null : (empBy.get(a.operatorEmployeeId) ?? null),
        operatorState: a.operatorState,
        operatorPending: a.operatorState === 'REQUIRED_UNASSIGNED',
        status: a.status,
        version: a.version,
        createdAt: a.createdAt.toISOString(),
        updatedAt: a.updatedAt.toISOString(),
      };
    });
  }

  /** Custody truth fields shared by both projections: the release time is
   *  server truth; expectedRelease is null when genuinely unknown (open
   *  custody past the planned end never advertises availability). */
  private lifecycleSummary(a: AllocationRow) {
    const custodyOpen = (CUSTODY_STATUSES as readonly string[]).includes(a.status);
    const overdue = custodyOpen && a.effectiveEndAt < new Date() && a.returnedAt === null;
    return {
      handoverAt: a.handoverAt?.toISOString() ?? null,
      handoverToEmployeeId: a.handoverToEmployeeId,
      workStartedAt: a.workStartedAt?.toISOString() ?? null,
      workFinishedAt: a.workFinishedAt?.toISOString() ?? null,
      returnedAt: a.returnedAt?.toISOString() ?? null,
      returnConfirmedAt: a.returnConfirmedAt?.toISOString() ?? null,
      actualReleaseAt: a.actualReleaseAt?.toISOString() ?? null,
      requestedEndAtExtension: a.requestedEndAtExtension?.toISOString() ?? null,
      custodyOpen,
      workFinishedPendingReturn: a.status === 'IN_USE' && a.workFinishedAt !== null,
      returnPendingConfirmation: custodyOpen && a.returnedAt !== null,
      overdue,
      expectedReleaseAt: a.actualReleaseAt?.toISOString() ?? (overdue ? null : a.effectiveEndAt.toISOString()),
    };
  }

  private toSummary(a: AllocationRow) {
    return {
      id: a.id,
      code: a.code,
      requestId: a.requestId,
      machineId: a.machineId,
      siteId: a.siteId,
      projectId: a.projectId,
      requestingDepartmentId: a.requestingDepartmentId,
      machineryDepartmentId: a.machineryDepartmentId,
      reservedStartAt: a.reservedStartAt.toISOString(),
      reservedEndAt: a.reservedEndAt.toISOString(),
      bufferBeforeMinutes: a.bufferBeforeMinutes,
      bufferAfterMinutes: a.bufferAfterMinutes,
      effectiveStartAt: a.effectiveStartAt.toISOString(),
      effectiveEndAt: a.effectiveEndAt.toISOString(),
      ...this.lifecycleSummary(a),
      operatorEmployeeId: a.operatorEmployeeId,
      operatorState: a.operatorState,
      operatorPending: a.operatorState === 'REQUIRED_UNASSIGNED',
      status: a.status,
      version: a.version,
      createdAt: a.createdAt.toISOString(),
      updatedAt: a.updatedAt.toISOString(),
    };
  }
}

function encodeAllocationCursor(createdAt: Date, id: string): string {
  return Buffer.from(JSON.stringify({ c: createdAt.toISOString(), id }), 'utf8').toString(
    'base64url',
  );
}
function decodeAllocationCursor(cursor: string): { createdAt: Date; id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      c?: unknown;
      id?: unknown;
    };
    if (typeof parsed.c !== 'string' || typeof parsed.id !== 'string') throw new Error('bad');
    const createdAt = new Date(parsed.c);
    if (Number.isNaN(createdAt.getTime())) throw new Error('bad');
    return { createdAt, id: parsed.id };
  } catch {
    throw new MachineryValidationError('cursor', 'is not a valid allocation cursor');
  }
}
