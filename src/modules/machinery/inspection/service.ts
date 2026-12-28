// Machine Health Phase B1 — inspection execution service.
// Transaction discipline: every multi-write business action runs in one
// prisma.$transaction; audit + outbox rows are written inside the same
// transaction. Access-control failures thrown AFTER the intended state
// mutation never silently roll it back — mutations that must survive are
// committed in their own transaction first (see reconcileSweep).

import { randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';
import type { ActorContext } from '../../organization/types.js';
import { auditEntry } from '../../organization/service.js';
import type { ScopeTarget } from '../../access-control/service.js';
import { AppError, ForbiddenError } from '../../../common/errors/app-error.js';
import {
  MachineryConflictError,
  MachineryEntityNotFoundError,
  MachineryValidationError,
  MachineryVersionConflictError,
} from '../errors.js';
import { MachineHealthResolution } from '../health/resolution.js';
import { MachineCompetencyService } from '../competency-service.js';
import { DESC_ORDER_BY, descCursorWhere, encodeDescCursor } from './cursor.js';
import type { ChecklistItem } from '../health/types.js';
import { canonicalJson } from '../health/content-binding.js';
import { createHash } from 'node:crypto';
import {
  CLAIMABLE_STATUSES,
  OP_DEFECT_REPORT,
  OP_HOLD_APPLY,
  OP_INSPECTION_APPROVE,
  OP_INSPECTION_ASSIGN,
  OP_INSPECTION_CONDUCT,
  OP_INSPECTION_REVIEW,
  OP_INSPECTION_SUBMIT,
  OP_INSPECTION_VIEW,
  OP_PLACEMENT_RECORD,
  type AssignmentMode,
  type CreateTaskInput,
  type DamageObservationInput,
  type DamageSeverity,
  type DraftAnswer,
  type DraftState,
  type PlacementKind,
  type ReviewDecision,
  type TaskFilter,
  type TaskStatus,
} from './types.js';
import {
  assertDistinctObservationKeys,
  computeOverallResult,
  criticalFindings,
  emptyDraft,
  findingKeyForDamage,
  findingKeyForReportItem,
  mergeContributorRegistry,
  mergeDraftAnswers,
  observationDefectKey,
  unansweredRequiredItems,
  unevaluatedMeasurements,
  validateAnswer,
  validateDamageObservation,
  validateFuelObservation,
} from './validation.js';

/** Revision content binding: a review is valid ONLY for the exact submitted
 *  content it decided on. Covers every answer, reading, observation, finding,
 *  declaration, and the computed result — any resubmission recomputes it, so
 *  stale reviews can never accept edited content. */
function computeReportContentHash(content: unknown): string {
  return createHash('sha256').update(canonicalJson(content), 'utf8').digest('hex');
}

type Tx = Prisma.TransactionClient;

const PERM_MACHINE_READ = 'MACHINERY_MACHINE_READ';
const PERM_MACHINE_MANAGE = 'MACHINERY_MACHINE_MANAGE';
const PERM_MACHINE_REVIEW = 'MACHINERY_MACHINE_REVIEW';
const DOCUMENT_READ_KEY = 'DOCUMENT_READ';
const OP_PURCHASE_VIEW = 'MACHINERY_PURCHASE_DETAILS_VIEW';

const PI_PD_ROLE_KEYS = ['PROJECT_INCHARGE', 'PROJECT_DIRECTOR'];

export class InspectionConflictError extends AppError {
  constructor(code: string, message: string) {
    super(409, code, message);
    this.name = 'InspectionConflictError';
  }
}

function fail(field: string, message: string): never {
  throw new MachineryValidationError(field, message);
}

/** Internal sentinel: a reconciliation candidate whose guarded transition
 *  was lost to a concurrent legitimate action — a clean no-op, never an
 *  error and never an undo of the winner's work. */
class StaleReconciliationCandidate extends Error {
  constructor() {
    super('stale reconciliation candidate');
    this.name = 'StaleReconciliationCandidate';
  }
}

const companyTarget = (companyId: string): ScopeTarget => ({
  companyId,
  scopeType: 'COMPANY',
  scopeId: companyId,
});
const siteTarget = (companyId: string, siteId: string): ScopeTarget => ({
  companyId,
  scopeType: 'SITE',
  scopeId: siteId,
});

export interface InspectionAuthorizer {
  assertPermission: (principalId: string, key: string, target: ScopeTarget) => Promise<void>;
  hasPermission: (principalId: string, key: string, target: ScopeTarget) => Promise<boolean>;
  resolveReadableScopes: (
    principalId: string,
    key: string,
    companyId: string,
  ) => Promise<{
    companyWide: boolean;
    headOfficeIds: string[];
    projectIds: string[];
    siteIds: string[];
  } | null>;
}

export type InspectionOpAssert = (
  actor: ActorContext,
  companyId: string,
  departmentId: string,
  operationKey: string,
) => Promise<void>;

export type EffectiveOpsResolver = (
  companyId: string,
  employeeId: string,
  departmentId: string,
) => Promise<string[]>;

interface MachineShape {
  id: string;
  code: string;
  name: string;
  departmentId: string;
  siteId: string;
  projectId: string;
  status: string;
  registerState: string | null;
  ownershipType: string;
  categoryId: string;
}

export interface InspectorEligibility {
  eligible: boolean;
  reasons: string[];
  employeeId: string | null;
}

export class MachineInspectionService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly authorizer: InspectionAuthorizer,
    private readonly assertOperation: InspectionOpAssert,
    private readonly effectiveOps: EffectiveOpsResolver,
    /** Company self-approval policy — absent means self-review is always
     *  denied (fail-closed, identical to an all-off policy). */
    private readonly selfApproval?: import('../../policy/self-approval-service.js').SelfApprovalPolicyService,
    private readonly signDocumentUrl?: (companyId: string, documentId: string) => string,
  ) {}

  private sapMeta(
    grant: import('../../policy/self-approval-service.js').SelfApprovalGrant | null,
    creatorPrincipalId: string | null,
  ): Record<string, Prisma.InputJsonValue> {
    if (grant === null || this.selfApproval === undefined) return {};
    return this.selfApproval.auditEnrichment(grant, creatorPrincipalId);
  }

  private signUrl(companyId: string, documentId: string): string | null {
    return this.signDocumentUrl ? this.signDocumentUrl(companyId, documentId) : null;
  }

  // ------------------------------------------------------------------
  // Authorization helpers — the independent layers: API permission at the
  // site target + operation at the machine's BACKING MACHINERY department.
  // Company-wide machine-permission holders pass the administration path.
  // ------------------------------------------------------------------
  private async enforceOperation(
    actor: ActorContext,
    companyId: string,
    machine: { departmentId: string },
    operationKey: string,
    apiPermission: string,
  ): Promise<void> {
    const companyWide = await this.authorizer.hasPermission(
      actor.actorId,
      apiPermission,
      companyTarget(companyId),
    );
    if (companyWide) return;
    await this.assertOperation(actor, companyId, machine.departmentId, operationKey);
  }

  private async assertWrite(
    actor: ActorContext,
    companyId: string,
    machine: { departmentId: string; siteId: string },
    apiPermission: string,
    operationKey: string,
  ): Promise<void> {
    await this.authorizer.assertPermission(
      actor.actorId,
      apiPermission,
      siteTarget(companyId, machine.siteId),
    );
    await this.enforceOperation(actor, companyId, machine, operationKey, apiPermission);
  }

  private async machineOr404(companyId: string, machineId: string): Promise<MachineShape> {
    const machine = await this.prisma.machine.findFirst({
      where: { id: machineId, companyId },
      select: {
        id: true,
        code: true,
        name: true,
        departmentId: true,
        siteId: true,
        projectId: true,
        status: true,
        registerState: true,
        ownershipType: true,
        categoryId: true,
      },
    });
    if (machine === null) throw new MachineryEntityNotFoundError('MACHINE');
    return machine;
  }

  private async employeeOfPrincipal(companyId: string, principalId: string) {
    return this.prisma.employee.findFirst({
      where: { companyId, principalId },
      select: { id: true, status: true, principalId: true, displayName: true },
    });
  }

  // ------------------------------------------------------------------
  // Inspector eligibility — revalidated on EVERY work action (claim, start,
  // draft, submit). Never a write-time-only check. Components:
  //   1. employee exists, ACTIVE, linked principal ACTIVE
  //   2. active membership at the ASSIGNED (performing) department — for
  //      Safety crews this is their genuine Safety membership; fake machinery
  //      membership is never required
  //   3. MACHINERY_INSPECTION_CONDUCT effective at the machine's backing
  //      machinery department — cross-department scoped grants included,
  //      attribution-strict, expiry-aware (the Phase A evaluator)
  // ------------------------------------------------------------------
  async inspectorEligibility(
    companyId: string,
    employeeId: string,
    assignedDepartmentId: string,
    machineDepartmentId: string,
    operationKey: string = OP_INSPECTION_CONDUCT,
  ): Promise<InspectorEligibility> {
    const reasons: string[] = [];
    const employee = await this.prisma.employee.findFirst({
      where: { id: employeeId, companyId },
      select: {
        id: true,
        status: true,
        principalId: true,
        principal: { select: { status: true } },
      },
    });
    if (employee === null) {
      return { eligible: false, reasons: ['employee not found'], employeeId };
    }
    if (employee.status !== 'ACTIVE') reasons.push(`employee status is ${employee.status}`);
    if (employee.principalId === null) reasons.push('employee has no linked principal');
    else if (employee.principal?.status !== 'ACTIVE') reasons.push('principal is not ACTIVE');

    // Canonical effective-membership window (mirrors operation/assignment.ts
    // membershipWindow): startedAt <= now AND (endedAt IS NULL OR endedAt >
    // now). A future-started row confers nothing; an ended row is history.
    const now = new Date();
    const membership = await this.prisma.departmentMembership.findFirst({
      where: {
        companyId,
        employeeId,
        departmentId: assignedDepartmentId,
        startedAt: { lte: now },
        OR: [{ endedAt: null }, { endedAt: { gt: now } }],
      },
      select: { id: true, suspendUntil: true },
    });
    if (membership === null) {
      reasons.push('no active membership at the assigned department');
    } else if (membership.suspendUntil !== null && membership.suspendUntil > now) {
      // Canonical suspension semantics: suspended strictly until suspendUntil;
      // at/after that instant the suspension has lapsed.
      reasons.push('membership is suspended');
    }

    // The assigned department itself must be ACTIVE — assignment never
    // outlives the department's operational status.
    const assignedDept = await this.prisma.department.findFirst({
      where: { id: assignedDepartmentId, companyId },
      select: { status: true, category: true },
    });
    if (assignedDept?.status !== 'ACTIVE') {
      reasons.push('the assigned department is not ACTIVE');
    }

    const hasOp = await this.hasInspectionOpEffective(
      companyId,
      employeeId,
      assignedDepartmentId,
      machineDepartmentId,
      operationKey,
      assignedDept,
    );
    if (!hasOp) {
      reasons.push(
        `operation ${operationKey} is not effective at the machine's backing department`,
      );
    }
    return { eligible: reasons.length === 0, reasons, employeeId };
  }

  /**
   * True when `operationKey` is effective for `employeeId` at
   * `machineDepartmentId`, or when `assignedDepartmentId` is an ACTIVE
   * SAFETY department where `operationKey` is effective for `employeeId`.
   */
  private async hasInspectionOpEffective(
    companyId: string,
    employeeId: string,
    assignedDepartmentId: string,
    machineDepartmentId: string,
    operationKey: string = OP_INSPECTION_CONDUCT,
    assignedDeptInfo?: { status: string; category: string } | null,
  ): Promise<boolean> {
    const machineOps = await this.effectiveOps(companyId, employeeId, machineDepartmentId);
    if (machineOps.includes(operationKey)) return true;
    if (assignedDepartmentId === machineDepartmentId) return false;
    const dept =
      assignedDeptInfo !== undefined
        ? assignedDeptInfo
        : await this.prisma.department.findFirst({
            where: { id: assignedDepartmentId, companyId },
            select: { status: true, category: true },
          });
    if (dept?.status === 'ACTIVE' && dept.category === 'SAFETY') {
      const assignedOps = await this.effectiveOps(companyId, employeeId, assignedDepartmentId);
      return assignedOps.includes(operationKey);
    }
    return false;
  }

  private async assertInspectorEligible(
    companyId: string,
    employeeId: string,
    assignedDepartmentId: string,
    machineDepartmentId: string,
    operationKey: string = OP_INSPECTION_CONDUCT,
  ): Promise<void> {
    const result = await this.inspectorEligibility(
      companyId,
      employeeId,
      assignedDepartmentId,
      machineDepartmentId,
      operationKey,
    );
    if (!result.eligible) {
      throw new ForbiddenError(
        'ASSIGNEE_INELIGIBLE',
        `inspector is not eligible: ${result.reasons.join('; ')}`,
      );
    }
  }

  // ------------------------------------------------------------------
  // Evidence authorization — the canonical document rules applied to every
  // evidence surface, batched (never one query per answer):
  //   * existence in-company + AVAILABLE status (quarantined/uploading/
  //     rejected/archived evidence never satisfies)
  //   * machine/site compatibility: the document's captured scope must cover
  //     the machine's location — wrong-site evidence is invalid even inside
  //     the same company
  //   * caller access: the referencing principal must be the uploader or
  //     hold DOCUMENT_READ at the document's captured scope
  //   * sensitive machine evidence: documents linked as sensitive machine
  //     documents require the type's sensitiveOperationKey effective at the
  //     linked machine's backing department (mirrors download-guard.ts)
  // ------------------------------------------------------------------
  private async assertDocumentsUsable(
    actor: ActorContext,
    companyId: string,
    documentIds: string[],
    field: string,
    machineContext?: { siteId: string; projectId: string; departmentId: string },
  ): Promise<void> {
    if (documentIds.length === 0) return;
    const unique = [...new Set(documentIds)];
    const rows = await this.prisma.document.findMany({
      where: { id: { in: unique }, companyId },
      select: {
        id: true,
        status: true,
        scopeType: true,
        headOfficeId: true,
        projectId: true,
        siteId: true,
        uploadedByPrincipalId: true,
      },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const id of unique) {
      const doc = byId.get(id);
      if (doc === undefined) fail(field, `document ${id} does not exist in this company`);
      if (doc.status !== 'AVAILABLE') {
        fail(field, `document ${id} is ${doc.status} — only AVAILABLE documents may be referenced`);
      }
    }

    // Machine/site compatibility — batched head-office resolution.
    if (machineContext !== undefined) {
      const machineProject = await this.prisma.project.findFirst({
        where: { id: machineContext.projectId, companyId },
        select: { headOfficeId: true },
      });
      for (const id of unique) {
        const doc = byId.get(id);
        if (doc === undefined) continue;
        const covers =
          doc.scopeType === 'COMPANY'
            ? true
            : doc.scopeType === 'HEAD_OFFICE'
              ? doc.headOfficeId !== null && doc.headOfficeId === machineProject?.headOfficeId
              : doc.scopeType === 'PROJECT'
                ? doc.projectId === machineContext.projectId
                : doc.siteId === machineContext.siteId;
        if (!covers) {
          fail(
            field,
            `document ${id} is scoped outside this machine's site/project — evidence never crosses the site boundary inside a company`,
          );
        }
      }
    }

    // Caller access — uploader or DOCUMENT_READ at the captured scope,
    // evaluated per document in one batched pass over the already-fetched rows.
    const callerEmployee = await this.employeeOfPrincipal(companyId, actor.actorId);
    for (const id of unique) {
      const doc = byId.get(id);
      if (doc === undefined) continue;
      if (doc.uploadedByPrincipalId === actor.actorId) continue;
      const scopeId =
        doc.scopeType === 'HEAD_OFFICE'
          ? doc.headOfficeId
          : doc.scopeType === 'PROJECT'
            ? doc.projectId
            : doc.scopeType === 'SITE'
              ? doc.siteId
              : companyId;
      if (scopeId === null) continue;
      const canRead = await this.authorizer.hasPermission(actor.actorId, DOCUMENT_READ_KEY, {
        companyId,
        scopeType: doc.scopeType,
        scopeId,
      });
      if (!canRead) {
        throw new ForbiddenError(
          'EVIDENCE_ACCESS_DENIED',
          `document ${id}: the caller neither uploaded this evidence nor holds DOCUMENT_READ at its captured scope — inaccessible evidence is never referenced`,
        );
      }
    }

    // Sensitive machine evidence — most-restrictive-wins across all sensitive
    // links, mirroring the canonical download guard.
    const sensitiveLinks = await this.prisma.machineDocument.findMany({
      where: { companyId, documentId: { in: unique } },
      select: {
        documentId: true,
        machineId: true,
        documentType: { select: { sensitive: true, sensitiveOperationKey: true } },
        machine: { select: { departmentId: true } },
      },
      take: 200,
    });
    const restricted = sensitiveLinks.filter((l) => l.documentType.sensitive);
    if (restricted.length > 0 && callerEmployee !== null) {
      for (const link of restricted) {
        const opKey = link.documentType.sensitiveOperationKey ?? OP_PURCHASE_VIEW;
        const ops = await this.effectiveOps(
          companyId,
          callerEmployee.id,
          link.machine.departmentId,
        );
        if (!ops.includes(opKey)) {
          throw new ForbiddenError(
            'EVIDENCE_ACCESS_DENIED',
            `document ${link.documentId} is sensitive machine evidence — operation ${opKey} at the linked machine's backing department is required to reference it`,
          );
        }
      }
    } else if (restricted.length > 0 && callerEmployee === null) {
      throw new ForbiddenError(
        'EVIDENCE_ACCESS_DENIED',
        'sensitive machine evidence requires an employee-linked caller with the sensitive operation grant',
      );
    }
  }

  private async taskOr404(companyId: string, taskId: string, tx?: Tx) {
    const client = tx ?? this.prisma;
    const task = await client.machineInspectionTask.findFirst({
      where: { id: taskId, companyId },
      include: { members: true },
    });
    if (task === null) throw new MachineryEntityNotFoundError('MACHINE_INSPECTION_TASK');
    return task;
  }

  private async recordEvent(
    tx: Tx,
    companyId: string,
    taskId: string,
    type: string,
    actorPrincipalId: string | null,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await tx.machineInspectionTaskEvent.create({
      data: {
        companyId,
        taskId,
        type,
        actorPrincipalId,
        payload: payload as Prisma.InputJsonValue,
      },
    });
  }

  private async piPdRecipients(
    companyId: string,
    projectId: string,
    siteId: string,
  ): Promise<string[]> {
    const rows = await this.prisma.roleAssignment.findMany({
      where: {
        companyId,
        revokedAt: null,
        role: { key: { in: PI_PD_ROLE_KEYS } },
        OR: [
          { scopeType: 'SITE', siteId },
          { scopeType: 'PROJECT', projectId },
          { scopeType: 'SITE', site: { projectId } },
        ],
      },
      select: { principalId: true },
      distinct: ['principalId'],
    });
    return rows.map((r) => r.principalId);
  }

  private async memberPrincipals(companyId: string, employeeIds: string[]): Promise<string[]> {
    if (employeeIds.length === 0) return [];
    const rows = await this.prisma.employee.findMany({
      where: { companyId, id: { in: employeeIds }, principalId: { not: null } },
      select: { principalId: true },
    });
    return rows.flatMap((r) => (r.principalId === null ? [] : [r.principalId]));
  }

  private async emitTask(
    tx: Tx,
    params: {
      companyId: string;
      eventType: string;
      taskId: string;
      eventKey: string;
      recipientPrincipalIds: string[];
      summary: Record<string, string>;
    },
  ): Promise<void> {
    if (params.recipientPrincipalIds.length === 0) return;
    await tx.outboxEvent.create({
      data: {
        companyId: params.companyId,
        eventType: params.eventType,
        aggregateType: 'MACHINE_INSPECTION_TASK',
        aggregateId: params.taskId,
        eventKey: params.eventKey,
        payload: {
          recipientPrincipalIds: params.recipientPrincipalIds,
          summary: params.summary,
        },
      },
    });
  }

  private async emitMachine(
    tx: Tx,
    params: {
      companyId: string;
      eventType: string;
      aggregateType: string;
      aggregateId: string;
      eventKey: string;
      recipientPrincipalIds: string[];
      summary: Record<string, string>;
    },
  ): Promise<void> {
    if (params.recipientPrincipalIds.length === 0) return;
    await tx.outboxEvent.create({
      data: {
        companyId: params.companyId,
        eventType: params.eventType,
        aggregateType: params.aggregateType,
        aggregateId: params.aggregateId,
        eventKey: params.eventKey,
        payload: {
          recipientPrincipalIds: params.recipientPrincipalIds,
          summary: params.summary,
        },
      },
    });
  }

  // ------------------------------------------------------------------
  // Task creation — manual/one-off tasks. Validates machine, mode, targets,
  // due window, reviewer routing, evidence. Assignment is NEVER an
  // authorization grant: target employees need no operations at write time;
  // use-time revalidation governs every work action.
  // ------------------------------------------------------------------
  async createTask(
    actor: ActorContext,
    companyId: string,
    input: CreateTaskInput,
  ): Promise<{ task: unknown; idempotent: boolean }> {
    if (input.idempotencyKey.length < 8 || input.idempotencyKey.length > 80) {
      fail('idempotencyKey', 'must be 8-80 characters');
    }
    // Manual creation never mints INITIAL_RECEIPT tasks — those exist exactly
    // once per machine, created by the registration-acceptance trigger.
    const manualPurposes = ['PRE_USE', 'PERIODIC', 'POST_REPAIR', 'RELOCATION_REASSEMBLY'];
    if (!manualPurposes.includes(input.purpose)) {
      fail(
        'purpose',
        `manual tasks must be one of ${manualPurposes.join('/')} — INITIAL_RECEIPT is system-created`,
      );
    }
    const machine = await this.machineOr404(companyId, input.machineId);
    await this.assertWrite(actor, companyId, machine, PERM_MACHINE_MANAGE, OP_INSPECTION_ASSIGN);
    if (machine.status !== 'REGISTERED') {
      fail('machineId', `only REGISTERED machines can be inspected (currently ${machine.status})`);
    }
    if (input.dueAt && input.deadlineAt && new Date(input.deadlineAt) < new Date(input.dueAt)) {
      fail('deadlineAt', 'must not be before dueAt');
    }
    await this.assertDocumentsUsable(
      actor,
      companyId,
      input.supportingDocumentIds ?? [],
      'supportingDocumentIds',
      { siteId: machine.siteId, projectId: machine.projectId, departmentId: machine.departmentId },
    );

    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.machineInspectionTask.findFirst({
        where: { companyId, idempotencyKey: input.idempotencyKey },
      });
      if (existing !== null) {
        if (existing.machineId !== input.machineId || existing.purpose !== input.purpose) {
          throw new MachineryConflictError(
            'idempotency key was already used with a different payload',
          );
        }
        return { task: existing, idempotent: true };
      }

      // Scope boundary: the performing department must cover the machine's
      // location — a machine at one site is never assigned into another
      // site's department. COMPANY scope covers all; narrower scopes must
      // contain the machine.
      if (input.assignedDepartmentId) {
        const performing = await tx.department.findFirst({
          where: { id: input.assignedDepartmentId, companyId },
          select: {
            id: true,
            status: true,
            scopeType: true,
            baseHeadOfficeId: true,
            projectId: true,
            siteId: true,
          },
        });
        if (performing?.status !== 'ACTIVE') {
          fail('assignedDepartmentId', 'must be an ACTIVE department in this company');
        } else {
          const machineProject = await tx.project.findFirst({
            where: { id: machine.projectId, companyId },
            select: { headOfficeId: true },
          });
          const covers =
            performing.scopeType === 'COMPANY'
              ? true
              : performing.scopeType === 'HEAD_OFFICE'
                ? performing.baseHeadOfficeId !== null &&
                  performing.baseHeadOfficeId === machineProject?.headOfficeId
                : performing.scopeType === 'PROJECT'
                  ? performing.projectId === machine.projectId
                  : performing.siteId === machine.siteId;
          if (!covers) {
            fail(
              'assignedDepartmentId',
              'the performing department scope does not cover this machine’s site/project — a machine is never assigned across the site boundary',
            );
          }
        }
      }

      // Validate assignment targets.
      let initialStatus: TaskStatus;
      const memberRows: { employeeId: string; role: 'LEAD' | 'CONTRIBUTOR' }[] = [];
      // Scope boundary: the performing department must cover the machine's
      // location — a machine at one site is never assigned into another
      // site's department. COMPANY scope covers all; narrower scopes must
      // contain the machine.
      if (input.assignedDepartmentId) {
        const performing = await tx.department.findFirst({
          where: { id: input.assignedDepartmentId, companyId },
          select: {
            id: true,
            status: true,
            scopeType: true,
            baseHeadOfficeId: true,
            projectId: true,
            siteId: true,
          },
        });
        if (performing?.status !== 'ACTIVE') {
          fail('assignedDepartmentId', 'must be an ACTIVE department in this company');
        } else {
          const machineProject = await tx.project.findFirst({
            where: { id: machine.projectId, companyId },
            select: { headOfficeId: true },
          });
          const covers =
            performing.scopeType === 'COMPANY'
              ? true
              : performing.scopeType === 'HEAD_OFFICE'
                ? performing.baseHeadOfficeId !== null &&
                  performing.baseHeadOfficeId === machineProject?.headOfficeId
                : performing.scopeType === 'PROJECT'
                  ? performing.projectId === machine.projectId
                  : performing.siteId === machine.siteId;
          if (!covers) {
            fail(
              'assignedDepartmentId',
              'the performing department scope does not cover this machine’s site/project — a machine is never assigned across the site boundary',
            );
          }
        }
      }
      if (input.assignmentMode === 'DEPARTMENT') {
        if (!input.assignedDepartmentId)
          fail('assignedDepartmentId', 'required for DEPARTMENT mode');
        const deptId = input.assignedDepartmentId;
        const dept = await tx.department.findFirst({
          where: { id: deptId, companyId, status: 'ACTIVE' },
          select: { id: true },
        });
        if (dept === null)
          fail('assignedDepartmentId', 'must be an ACTIVE department in this company');
        initialStatus = 'OPEN';
      } else if (input.assignmentMode === 'EMPLOYEE') {
        if (!input.leadEmployeeId) fail('leadEmployeeId', 'required for EMPLOYEE mode');
        if ((input.contributorEmployeeIds ?? []).length > 0) {
          fail(
            'contributorEmployeeIds',
            'EMPLOYEE mode is a single inspector — use EMPLOYEE_SET for a crew',
          );
        }
        if (!input.assignedDepartmentId)
          fail(
            'assignedDepartmentId',
            'required — the performing department the assignee must genuinely belong to',
          );
        memberRows.push({ employeeId: input.leadEmployeeId, role: 'LEAD' });
        initialStatus = 'ASSIGNED';
      } else {
        // EMPLOYEE_SET — explicit lead + contributors, never ambiguous.
        if (!input.leadEmployeeId) fail('leadEmployeeId', 'EMPLOYEE_SET requires an explicit lead');
        if (!input.assignedDepartmentId)
          fail(
            'assignedDepartmentId',
            'required — the performing department the crew must genuinely belong to',
          );
        const contributors = input.contributorEmployeeIds ?? [];
        if (contributors.length === 0)
          fail(
            'contributorEmployeeIds',
            'EMPLOYEE_SET requires at least one contributor — use EMPLOYEE for a single inspector',
          );
        if (contributors.includes(input.leadEmployeeId))
          fail('contributorEmployeeIds', 'the lead cannot also be a contributor');
        if (new Set(contributors).size !== contributors.length)
          fail('contributorEmployeeIds', 'duplicates are not allowed');
        memberRows.push({ employeeId: input.leadEmployeeId, role: 'LEAD' });
        for (const id of contributors) memberRows.push({ employeeId: id, role: 'CONTRIBUTOR' });
        initialStatus = 'ASSIGNED';
      }

      // Employees must exist, be ACTIVE, and hold genuine membership at the
      // performing department — input validation at write time. OPERATION
      // eligibility is deliberately NOT required here: assignment never
      // grants authority, and use-time revalidation is authoritative.
      for (const m of memberRows) {
        const emp = await tx.employee.findFirst({
          where: { id: m.employeeId, companyId },
          select: { id: true, status: true, principalId: true },
        });
        if (emp === null)
          fail('leadEmployeeId', `employee ${m.employeeId} does not exist in this company`);
        if (emp.status !== 'ACTIVE')
          fail(
            'leadEmployeeId',
            `employee ${m.employeeId} is ${emp.status} — only ACTIVE employees can be assigned`,
          );
        if (emp.principalId === null)
          fail(
            'leadEmployeeId',
            `employee ${m.employeeId} has no linked principal — they cannot receive work`,
          );
        const membership = await tx.departmentMembership.findFirst({
          where: {
            companyId,
            employeeId: m.employeeId,
            departmentId: input.assignedDepartmentId,
            startedAt: { lte: new Date() },
            OR: [{ endedAt: null }, { endedAt: { gt: new Date() } }],
          },
          select: { id: true },
        });
        if (membership === null) {
          fail(
            'assignedDepartmentId',
            `employee ${m.employeeId} has no active membership at the performing department — never use cross-department fake membership; assign their genuine department`,
          );
        }
      }

      if (input.reviewerPrincipalId) {
        const reviewer = await tx.principal.findFirst({
          where: { id: input.reviewerPrincipalId, status: 'ACTIVE' },
          select: { id: true },
        });
        if (reviewer === null) fail('reviewerPrincipalId', 'must reference an ACTIVE principal');
        // Same-company identity: an ACTIVE principal alone is insufficient —
        // the reviewer must belong to this company as an ACTIVE employee.
        const reviewerEmployee = await tx.employee.findFirst({
          where: { companyId, principalId: input.reviewerPrincipalId, status: 'ACTIVE' },
          select: { id: true },
        });
        if (reviewerEmployee === null) {
          fail(
            'reviewerPrincipalId',
            'the routed reviewer must be an ACTIVE employee of this company — review authority is always evaluated in-company at decision time',
          );
        }
        // Separation of duties at routing time: the reviewer is never the
        // lead inspector of the same task. (Use-time contributor prohibition
        // remains authoritative for every other contributor path.)
        if (input.leadEmployeeId !== undefined && reviewerEmployee.id === input.leadEmployeeId) {
          fail(
            'reviewerPrincipalId',
            'the routed reviewer cannot be the lead inspector of the same task — separation of duties',
          );
        }
      }

      const task = await tx.machineInspectionTask.create({
        data: {
          companyId,
          machineId: machine.id,
          departmentId: machine.departmentId,
          siteId: machine.siteId,
          projectId: machine.projectId,
          purpose: input.purpose,
          origin: 'MANUAL',
          assignmentMode: input.assignmentMode,
          assignedDepartmentId: input.assignedDepartmentId ?? null,
          status: initialStatus,
          dueAt: input.dueAt ? new Date(input.dueAt) : null,
          deadlineAt: input.deadlineAt ? new Date(input.deadlineAt) : null,
          instructions: input.instructions ?? null,
          supportingDocumentIds: input.supportingDocumentIds ?? [],
          reviewerPrincipalId: input.reviewerPrincipalId ?? null,
          idempotencyKey: input.idempotencyKey,
          createdByPrincipalId: actor.actorId,
        },
      });
      for (const m of memberRows) {
        await tx.machineInspectionTaskMember.create({
          data: {
            companyId,
            taskId: task.id,
            employeeId: m.employeeId,
            role: m.role,
            assignedByPrincipalId: actor.actorId,
          },
        });
      }
      await this.recordEvent(tx, companyId, task.id, 'CREATED', actor.actorId, {
        assignmentMode: input.assignmentMode,
        assignedDepartmentId: input.assignedDepartmentId ?? null,
        members: memberRows,
      });
      await tx.auditLog.create({
        data: auditEntry(actor, {
          action: 'MACHINE_INSPECTION_TASK_CREATED',
          entityType: 'MACHINE_INSPECTION_TASK',
          entityId: task.id,
          companyId,
          statusAfter: initialStatus,
          metadata: { machineId: machine.id, machineCode: machine.code, purpose: input.purpose },
        }) as never,
      });

      const machineSummary = {
        machineCode: machine.code,
        machineId: machine.id,
        taskId: task.id,
        purpose: input.purpose,
      };
      if (memberRows.length > 0) {
        const recipients = await this.memberPrincipals(
          companyId,
          memberRows.map((m) => m.employeeId),
        );
        await this.emitTask(tx, {
          companyId,
          eventType: 'MACHINE_INSPECTION_TASK_ASSIGNED',
          taskId: task.id,
          eventKey: `itask:${task.id}:assigned:0`,
          recipientPrincipalIds: recipients.filter((p) => p !== actor.actorId),
          summary: machineSummary,
        });
      } else {
        const [members, assignedDeptInfo] = await Promise.all([
          tx.departmentMembership.findMany({
            where: { companyId, departmentId: input.assignedDepartmentId, endedAt: null },
            select: { employeeId: true },
          }),
          tx.department.findFirst({
            where: { id: input.assignedDepartmentId, companyId },
            select: { status: true, category: true },
          }),
        ]);
        const eligible: string[] = [];
        for (const m of members) {
          if (
            await this.hasInspectionOpEffective(
              companyId,
              m.employeeId,
              input.assignedDepartmentId,
              machine.departmentId,
              OP_INSPECTION_CONDUCT,
              assignedDeptInfo,
            )
          ) {
            eligible.push(m.employeeId);
          }
        }
        const recipients = await this.memberPrincipals(companyId, eligible);
        await this.emitTask(tx, {
          companyId,
          eventType: 'MACHINE_INSPECTION_TASK_PUBLISHED',
          taskId: task.id,
          eventKey: `itask:${task.id}:published:0`,
          recipientPrincipalIds: recipients.filter((p) => p !== actor.actorId),
          summary: machineSummary,
        });
      }
      return { task, idempotent: false };
    });
  }

  // ------------------------------------------------------------------
  // Claim — exactly one winner. The conditional update is the serialization
  // point: concurrent claims race on the row predicate, losers get 409.
  // ------------------------------------------------------------------
  async claimTask(
    actor: ActorContext,
    companyId: string,
    taskId: string,
    input: { expectedVersion: number },
  ) {
    const employee = await this.employeeOfPrincipal(companyId, actor.actorId);
    if (employee === null)
      throw new ForbiddenError('NOT_AN_EMPLOYEE', 'only employees can claim inspection work');
    const task = await this.taskOr404(companyId, taskId);
    await this.authorizer.assertPermission(
      actor.actorId,
      PERM_MACHINE_READ,
      siteTarget(companyId, task.siteId),
    );
    if (task.assignedDepartmentId === null) {
      throw new InspectionConflictError(
        'TASK_UNASSIGNED_POOL',
        'this task is in the unassigned pool — it must be assigned before it can be claimed',
      );
    }
    await this.assertInspectorEligible(
      companyId,
      employee.id,
      task.assignedDepartmentId,
      task.departmentId,
    );

    return this.prisma.$transaction(async (tx) => {
      const won = await tx.machineInspectionTask.updateMany({
        where: {
          id: taskId,
          companyId,
          status: { in: [...CLAIMABLE_STATUSES] },
          version: input.expectedVersion,
        },
        data: { status: 'ASSIGNED', version: { increment: 1 } },
      });
      if (won.count === 0) {
        throw new InspectionConflictError(
          'TASK_ALREADY_CLAIMED',
          'this task was already claimed or is no longer claimable',
        );
      }
      await tx.machineInspectionTaskMember.create({
        data: {
          companyId,
          taskId,
          employeeId: employee.id,
          role: 'LEAD',
          assignedByPrincipalId: actor.actorId,
        },
      });
      await this.recordEvent(tx, companyId, taskId, 'CLAIMED', actor.actorId, {
        employeeId: employee.id,
      });
      await tx.auditLog.create({
        data: auditEntry(actor, {
          action: 'MACHINE_INSPECTION_TASK_CLAIMED',
          entityType: 'MACHINE_INSPECTION_TASK',
          entityId: taskId,
          companyId,
          statusAfter: 'ASSIGNED',
        }) as never,
      });
      const machine = await tx.machine.findFirst({
        where: { id: task.machineId, companyId },
        select: { code: true },
      });
      const oversight = await this.piPdRecipients(companyId, task.projectId, task.siteId);
      await this.emitTask(tx, {
        companyId,
        eventType: 'MACHINE_INSPECTION_TASK_ASSIGNED',
        taskId,
        eventKey: `itask:${taskId}:claimed:${input.expectedVersion + 1}`,
        recipientPrincipalIds: oversight.filter((p) => p !== actor.actorId),
        summary: {
          machineCode: machine?.code ?? '',
          machineId: task.machineId,
          taskId,
          purpose: task.purpose,
        },
      });
      return tx.machineInspectionTask.findFirst({
        where: { id: taskId, companyId },
        include: { members: true },
      });
    });
  }

  // ------------------------------------------------------------------
  // Start — pins the Phase A resolution output EXACTLY ONCE at this defined
  // point. Configuration gaps block the start with a clear response; the
  // task stays open and visible.
  // ------------------------------------------------------------------
  async startTask(
    actor: ActorContext,
    companyId: string,
    taskId: string,
    input: { expectedVersion: number },
  ) {
    const employee = await this.employeeOfPrincipal(companyId, actor.actorId);
    if (employee === null)
      throw new ForbiddenError('NOT_AN_EMPLOYEE', 'only employees can perform inspection work');
    const task = await this.taskOr404(companyId, taskId);
    await this.authorizer.assertPermission(
      actor.actorId,
      PERM_MACHINE_READ,
      siteTarget(companyId, task.siteId),
    );
    if (task.assignedDepartmentId === null) {
      throw new InspectionConflictError(
        'TASK_UNASSIGNED_POOL',
        'task has no performing department',
      );
    }
    const lead = task.members.find(
      (m) => m.active && m.role === 'LEAD' && m.employeeId === employee.id,
    );
    if (lead === undefined) {
      throw new ForbiddenError(
        'NOT_THE_ASSIGNEE',
        'only the active lead inspector can start this task',
      );
    }
    await this.assertInspectorEligible(
      companyId,
      employee.id,
      task.assignedDepartmentId,
      task.departmentId,
    );

    if (task.reportId !== null) {
      const existing = await this.prisma.machineHealthReport.findFirst({
        where: { id: task.reportId, companyId },
      });
      if (
        existing !== null &&
        (existing.status === 'IN_PROGRESS' || existing.status === 'RETURNED')
      ) {
        // Idempotent resume — covers retry-after-start AND post-reassignment
        // continuation: the pinned resolution and prior attributed work are
        // preserved; the task flips (back) to IN_PROGRESS.
        if (task.status === 'IN_PROGRESS') {
          const [item] = await this.taskItems(companyId, [task], employee);
          return { task, report: existing, alreadyStarted: true, machine: item?.machine ?? null };
        }
        const resumed = await this.prisma.machineInspectionTask.updateMany({
          where: {
            id: taskId,
            companyId,
            version: input.expectedVersion,
            status: { in: ['ASSIGNED', 'RETURNED'] },
          },
          data: { status: 'IN_PROGRESS', version: { increment: 1 } },
        });
        if (resumed.count === 0) throw new MachineryVersionConflictError();
        const fresh = await this.prisma.machineInspectionTask.findFirst({
          where: { id: taskId, companyId },
          include: { members: true },
        });
        const [item] = fresh ? await this.taskItems(companyId, [fresh], employee) : [undefined];
        return { task: fresh, report: existing, alreadyStarted: true, machine: item?.machine ?? null };
      }
    }
    if (task.status !== 'ASSIGNED' && task.status !== 'RETURNED') {
      throw new InspectionConflictError(
        'TASK_NOT_STARTABLE',
        `a ${task.status} task cannot be started`,
      );
    }

    const resolution = await new MachineHealthResolution(this.prisma, {
      assertPermission: this.authorizer.assertPermission,
      hasPermission: this.authorizer.hasPermission,
      resolveReadableScopes: this.authorizer.resolveReadableScopes,
    }).resolveChecklist(companyId, task.machineId, task.purpose as never);
    if (resolution.status !== 'RESOLVED') {
      throw new InspectionConflictError(
        'CHECKLIST_CONFIGURATION_GAP',
        `no publishable checklist resolves for this machine and purpose: ${resolution.gapReason ?? resolution.status} — configure and publish the required template before starting`,
      );
    }

    return this.prisma.$transaction(async (tx) => {
      const machine = await tx.machine.findFirst({
        where: { id: task.machineId, companyId },
        select: { code: true },
      });
      const { resolveSequenceCode } = await import('../../sequence/service.js');
      const seq = await resolveSequenceCode(tx, companyId, 'MACHINE_HEALTH_REPORT', undefined);
      const report = await tx.machineHealthReport.create({
        data: {
          companyId,
          code: seq.code,
          machineId: task.machineId,
          taskId,
          departmentId: task.departmentId,
          siteId: task.siteId,
          projectId: task.projectId,
          purpose: task.purpose,
          status: 'IN_PROGRESS',
          resolutionJson: {
            items: resolution.items,
            compositionExplanation: resolution.compositionExplanation,
          } as unknown as Prisma.InputJsonValue,
          templatePinsJson: resolution.items.map((i) => ({
            templateId: i.originTemplateId,
            templateKey: i.originTemplateKey,
            revision: i.originRevision,
            scopeLevel: i.originScopeLevel,
          })),
          resolutionAuditJson: {
            machineCode: machine?.code,
            resolvedItemCount: resolution.items.length,
          },
          resolvedAt: new Date(),
          draftJson: emptyDraft() as unknown as Prisma.InputJsonValue,
        },
      });
      const updated = await tx.machineInspectionTask.updateMany({
        where: {
          id: taskId,
          companyId,
          version: input.expectedVersion,
          status: { in: ['ASSIGNED', 'RETURNED'] },
        },
        data: { status: 'IN_PROGRESS', reportId: report.id, version: { increment: 1 } },
      });
      if (updated.count === 0) throw new MachineryVersionConflictError();
      await this.recordEvent(tx, companyId, taskId, 'STARTED', actor.actorId, {
        employeeId: employee.id,
        reportId: report.id,
        resolvedItemCount: resolution.items.length,
      });
      await tx.auditLog.create({
        data: auditEntry(actor, {
          action: 'MACHINE_INSPECTION_STARTED',
          entityType: 'MACHINE_HEALTH_REPORT',
          entityId: report.id,
          companyId,
          statusAfter: 'IN_PROGRESS',
          metadata: { taskId, machineId: task.machineId },
        }) as never,
      });
      const fresh = await tx.machineInspectionTask.findFirst({
        where: { id: taskId, companyId },
        include: { members: true },
      });
      return { task: fresh, report, alreadyStarted: false };
    }).then(async (result) => {
      const [item] = result.task
        ? await this.taskItems(companyId, [result.task], employee)
        : [undefined];
      return { ...result, machine: item?.machine ?? null };
    });
  }

  // ------------------------------------------------------------------
  // Draft saving — server-persisted scratch with per-item authorship.
  // CRITICAL PROTECTION AT THE FIRST DURABLE SERVER RECORD: when a merged
  // draft contains a critical finding, the finding + defect + provisional
  // protective hold + audit + outbox event persist atomically IN THIS
  // TRANSACTION. No HOLD_APPLY authority is required for this automatic
  // protective consequence. Holds are never removed by later edits.
  // ------------------------------------------------------------------
  async saveDraft(
    actor: ActorContext,
    companyId: string,
    reportId: string,
    input: {
      expectedVersion: number;
      answers?: DraftAnswer[];
      meterReadingHours?: string | null;
      meterReadingKm?: string | null;
      meterEvidenceDocumentId?: string | null;
      fuelObservation?: DraftState['fuelObservation'];
      generalCondition?: DraftState['generalCondition'];
      damageObservations?: DamageObservationInput[];
      documentFindings?: DraftState['documentFindings'];
      initialReceipt?: DraftState['initialReceipt'];
      // Conscious adoption/correction of another inspector's answers — the
      // replacement inspector explicitly lists the item keys they take
      // responsibility for. Original authorship is never erased.
      adoptItemKeys?: string[];
    },
  ) {
    const employee = await this.employeeOfPrincipal(companyId, actor.actorId);
    if (employee === null)
      throw new ForbiddenError('NOT_AN_EMPLOYEE', 'only employees can record inspection work');
    const report = await this.prisma.machineHealthReport.findFirst({
      where: { id: reportId, companyId },
    });
    if (report === null) throw new MachineryEntityNotFoundError('MACHINE_HEALTH_REPORT');
    const task = await this.taskOr404(companyId, report.taskId);
    await this.authorizer.assertPermission(
      actor.actorId,
      PERM_MACHINE_READ,
      siteTarget(companyId, report.siteId),
    );
    if (task.assignedDepartmentId === null)
      throw new InspectionConflictError(
        'TASK_UNASSIGNED_POOL',
        'task has no performing department',
      );
    const membership = task.members.find((m) => m.active && m.employeeId === employee.id);
    if (membership === undefined) {
      throw new ForbiddenError(
        'NOT_A_TASK_MEMBER',
        'only active task members (lead or contributor) can record answers',
      );
    }
    await this.assertInspectorEligible(
      companyId,
      employee.id,
      task.assignedDepartmentId,
      task.departmentId,
    );
    if (report.status !== 'IN_PROGRESS' && report.status !== 'RETURNED') {
      throw new InspectionConflictError(
        'REPORT_NOT_EDITABLE',
        `a ${report.status} report cannot be edited`,
      );
    }

    // Validate everything BEFORE opening the transaction.
    const pinnedItems = (report.resolutionJson as unknown as { items: { item: ChecklistItem }[] })
      .items;
    const itemByKey = new Map(pinnedItems.map((ri) => [ri.item.key, ri.item]));
    const reportMachineCtx = {
      siteId: report.siteId,
      projectId: report.projectId,
      departmentId: report.departmentId,
    };
    const answerPhotoIds: string[] = [];
    for (const a of input.answers ?? []) {
      const item = itemByKey.get(a.itemKey);
      if (item === undefined)
        fail(
          'answers',
          `item key '${a.itemKey}' is not part of the pinned checklist — unknown keys are rejected`,
        );
      validateAnswer(item, a);
      answerPhotoIds.push(...(a.photoDocumentIds ?? []));
    }
    // Batched evidence authorization — one pass for every answer photo.
    await this.assertDocumentsUsable(
      actor,
      companyId,
      answerPhotoIds,
      'answers.photoDocumentIds',
      reportMachineCtx,
    );
    if (input.fuelObservation) validateFuelObservation(input.fuelObservation);
    // Stable observation identity: the client supplies one when synchronizing
    // offline captures; the server assigns one at first save otherwise. The
    // identity is NEVER an array position or a revision number, so editing,
    // reordering, retries, return, and resubmission all dedupe correctly.
    if (input.damageObservations !== undefined) {
      input.damageObservations = input.damageObservations.map((obs) => ({
        ...obs,
        observationKey:
          obs.observationKey ?? `srv-${randomUUID().replaceAll('-', '').slice(0, 24)}`,
      }));
      assertDistinctObservationKeys(input.damageObservations);
    }
    (input.damageObservations ?? []).forEach((d, i) => {
      validateDamageObservation(d, i);
    });
    if (input.meterEvidenceDocumentId) {
      await this.assertDocumentsUsable(
        actor,
        companyId,
        [input.meterEvidenceDocumentId],
        'meterEvidenceDocumentId',
        reportMachineCtx,
      );
    }
    const receiptDocIds = [
      ...(input.initialReceipt?.arrivalPhotoDocumentIds ?? []),
      ...(input.initialReceipt?.identityPlatePhotoDocumentIds ?? []),
      ...(input.initialReceipt?.existingDamagePhotoDocumentIds ?? []),
      ...(input.initialReceipt?.acknowledgementDocumentIds ?? []),
    ];
    const observationPhotoIds = (input.damageObservations ?? []).flatMap(
      (o) => o.photoDocumentIds ?? [],
    );
    await this.assertDocumentsUsable(
      actor,
      companyId,
      [...receiptDocIds, ...observationPhotoIds],
      'initialReceipt',
      reportMachineCtx,
    );

    return this.prisma.$transaction(async (tx) => {
      const nowIso = new Date().toISOString();
      const draft = (report.draftJson as DraftState | null) ?? emptyDraft();
      const merge = mergeDraftAnswers(
        draft.answers,
        input.answers ?? [],
        employee.id,
        nowIso,
        input.adoptItemKeys ?? [],
      );
      if (merge.conflicts.length > 0) {
        throw new InspectionConflictError(
          'DRAFT_CONFLICT',
          `answers for item(s) ${merge.conflicts.join(', ')} were recorded by another inspector — a stale conflicting edit is never silently overwritten; adopt the item(s) consciously through adoptItemKeys or re-answer after reviewing their work`,
        );
      }
      const nextDraft: DraftState = {
        ...draft,
        answers: merge.merged,
        contributorEmployeeIds: mergeContributorRegistry(
          draft.contributorEmployeeIds,
          merge.merged,
        ),
        ...(input.meterReadingHours !== undefined
          ? { meterReadingHours: input.meterReadingHours }
          : {}),
        ...(input.meterReadingKm !== undefined ? { meterReadingKm: input.meterReadingKm } : {}),
        ...(input.meterEvidenceDocumentId !== undefined
          ? { meterEvidenceDocumentId: input.meterEvidenceDocumentId }
          : {}),
        ...(input.fuelObservation !== undefined ? { fuelObservation: input.fuelObservation } : {}),
        ...(input.generalCondition !== undefined
          ? { generalCondition: input.generalCondition }
          : {}),
        ...(input.damageObservations !== undefined
          ? { damageObservations: input.damageObservations }
          : {}),
        ...(input.documentFindings !== undefined
          ? { documentFindings: input.documentFindings }
          : {}),
        ...(input.initialReceipt !== undefined ? { initialReceipt: input.initialReceipt } : {}),
      };

      const updated = await tx.machineHealthReport.updateMany({
        where: {
          id: reportId,
          companyId,
          version: input.expectedVersion,
          status: { in: ['IN_PROGRESS', 'RETURNED'] },
        },
        data: {
          draftJson: nextDraft as unknown as Prisma.InputJsonValue,
          status: 'IN_PROGRESS', // first save after a return resumes correction
          version: { increment: 1 },
        },
      });
      if (updated.count === 0) throw new MachineryVersionConflictError();
      if (task.status === 'RETURNED') {
        await tx.machineInspectionTask.updateMany({
          where: { id: task.id, companyId, status: 'RETURNED' },
          data: { status: 'IN_PROGRESS', version: { increment: 1 } },
        });
      }

      // Critical protection at first durable record — deduped by stable
      // finding identity: retries and later submissions never duplicate.
      const findings = criticalFindings(pinnedItems, merge.merged);
      const machine = await tx.machine.findFirst({
        where: { id: report.machineId, companyId },
        select: { code: true, name: true },
      });
      const oversight = await this.piPdRecipients(companyId, report.projectId, report.siteId);
      const newProtections: string[] = [];
      for (const f of findings) {
        const findingKey = findingKeyForReportItem(reportId, f.itemKey);
        const existingHold = await tx.machineSafetyHold.findFirst({
          where: { companyId, machineId: report.machineId, findingKey, status: 'ACTIVE' },
          select: { id: true },
        });
        if (existingHold !== null) continue;
        const defect = await tx.machineDamageReport.create({
          data: {
            companyId,
            machineId: report.machineId,
            departmentId: report.departmentId,
            siteId: report.siteId,
            projectId: report.projectId,
            healthReportId: reportId,
            itemKey: f.itemKey,
            severity: 'CRITICAL',
            description: `critical inspection finding on item '${f.itemKey}' (${f.answer})`,
            serverRecordedAt: new Date(),
            reportedByEmployeeId: employee.id,
            reportedByPrincipalId: actor.actorId,
            idempotencyKey: `auto-${findingKey}`.slice(0, 80),
          },
        });
        let holdId: string;
        try {
          const created = await tx.machineSafetyHold.create({
            data: {
              companyId,
              machineId: report.machineId,
              siteId: report.siteId,
              projectId: report.projectId,
              source: 'AUTOMATIC_CRITICAL_FINDING',
              findingKey,
              damageReportId: defect.id,
              healthReportId: reportId,
              itemKey: f.itemKey,
              provisional: true,
              reason: `automatic protective hold — critical finding '${f.itemKey}' recorded ${f.answer} in inspection draft`,
              appliedByPrincipalId: null,
              appliedAt: new Date(),
            },
          });
          holdId = created.id;
        } catch (e) {
          // Concurrent first-save race on the same finding: the partial unique
          // index makes exactly one winner — the loser is already protected.
          if ((e as { code?: string }).code !== 'P2002') throw e;
          const existing = await tx.machineSafetyHold.findFirstOrThrow({
            where: { machineId: report.machineId, findingKey },
            select: { id: true },
          });
          holdId = existing.id;
        }
        newProtections.push(f.itemKey);
        await tx.auditLog.create({
          data: auditEntry(actor, {
            action: 'MACHINE_SAFETY_HOLD_APPLIED',
            entityType: 'MACHINE_SAFETY_HOLD',
            entityId: holdId,
            companyId,
            statusAfter: 'ACTIVE',
            metadata: {
              machineId: report.machineId,
              findingKey,
              source: 'AUTOMATIC_CRITICAL_FINDING',
              provisional: true,
            },
          }) as never,
        });
        await this.emitMachine(tx, {
          companyId,
          eventType: 'MACHINE_DAMAGE_CRITICAL',
          aggregateType: 'MACHINE_DAMAGE_REPORT',
          aggregateId: defect.id,
          eventKey: `dmg:${defect.id}:critical`,
          recipientPrincipalIds: oversight,
          summary: {
            machineCode: machine?.code ?? '',
            machineId: report.machineId,
            severity: 'CRITICAL',
          },
        });
        await this.emitMachine(tx, {
          companyId,
          eventType: 'MACHINE_SAFETY_HOLD_APPLIED',
          aggregateType: 'MACHINE_SAFETY_HOLD',
          aggregateId: holdId,
          eventKey: `hold:${findingKey}:applied`,
          recipientPrincipalIds: oversight,
          summary: {
            machineCode: machine?.code ?? '',
            machineId: report.machineId,
            source: 'AUTOMATIC_CRITICAL_FINDING',
          },
        });
      }
      // Every durable observation materializes its stable defect record at
      // first server persistence — criticals additionally protect with a
      // provisional hold, audit, and outbox events. Dedupe is keyed by the
      // stable observation identity, so retries/reordering/resubmission
      // never duplicate; editing the observation away never releases.
      if (input.damageObservations !== undefined) {
        for (const obs of input.damageObservations) {
          await this.materializeObservation(tx, {
            companyId,
            report,
            observation: obs,
            reporterEmployeeId: employee.id,
            reporterPrincipalId: actor.actorId,
            machineCode: machine?.code ?? '',
            oversight,
            actor,
          });
        }
      }
      if (newProtections.length > 0) {
        await this.recordEvent(
          tx,
          companyId,
          task.id,
          'CRITICAL_PROTECTION_APPLIED',
          actor.actorId,
          {
            itemKeys: newProtections,
            reportId,
          },
        );
      }
      const fresh = await tx.machineHealthReport.findFirst({ where: { id: reportId, companyId } });
      return { report: fresh, protectionsApplied: newProtections };
    });
  }

  // ------------------------------------------------------------------
  // Competency evidence — evaluated exclusively through the reviewed
  // applicability registry (MachineCompetencyApplicability). A verified
  // qualification document on its own NEVER proves a competency: the
  // applicability record is what binds the document to the competency and
  // machine scope, and only after independent review. No equivalences are
  // invented — unsupported mappings remain UNVERIFIED and block
  // competency-dependent acceptance, while defect reporting and protective
  // holds remain available regardless of qualification state.
  // ------------------------------------------------------------------

  /** Per-item verification matrix for the submission snapshot — built from
   *  the pinned checklist items and the ACTUAL answer authors, never from
   *  template intent alone. Statuses: VERIFIED, UNVERIFIED, EXPIRED, REVOKED
   *  — never fabricated success, never silent gaps. */
  private buildCompetencySnapshot(
    pinnedItems: { item: ChecklistItem }[],
    answers: DraftState['answers'],
    evaluations: Map<
      string,
      Map<
        string,
        {
          status: 'VERIFIED' | 'UNVERIFIED' | 'EXPIRED' | 'REVOKED';
          reason: string;
          applicabilityId: string | null;
          sourceDocumentType: string | null;
          verifiedByPrincipalId: string | null;
          validUntil: string | null;
        }
      >
    >,
  ): Record<string, unknown> {
    const items = pinnedItems.map(({ item }) => {
      const answer = answers[item.key];
      const author = answer?.answeredByEmployeeId ?? null;
      const evaluation =
        author !== null ? (evaluations.get(author)?.get(item.competency) ?? null) : null;
      return {
        itemKey: item.key,
        requiredCompetency: item.competency,
        answeredByEmployeeId: author,
        verificationStatus:
          author === null ? 'UNVERIFIED' : evaluation !== null ? evaluation.status : 'UNVERIFIED',
        applicabilityId: evaluation?.applicabilityId ?? null,
        sourceDocumentType: evaluation?.sourceDocumentType ?? null,
        verifiedByPrincipalId: evaluation?.verifiedByPrincipalId ?? null,
        validUntil: evaluation?.validUntil ?? null,
        reason:
          evaluation?.reason ??
          'no reviewed applicability record exists for this competency on this machine — applicability is never inferred from document type, membership, or assignment',
      };
    });
    return {
      mechanism:
        'MachineCompetencyApplicability registry — explicit reviewed applicability records binding employee, competency, machine scope, and backing qualification document; competency is never inferred from document type, membership, assignment, or operation grants',
      items,
      evaluatedAt: new Date().toISOString(),
    };
  }

  // ------------------------------------------------------------------
  // Stable observation materialization — the heart of critical protection.
  // Creates the defect exactly once per (report, observationKey); critical
  // observations atomically receive their provisional protective hold,
  // audit row, and durable outbox events at the FIRST durable server record
  // — never deferred to submission. Returns the defect row (existing or new).
  // ------------------------------------------------------------------
  private async materializeObservation(
    tx: Tx,
    args: {
      companyId: string;
      report: {
        id: string;
        machineId: string;
        departmentId: string;
        siteId: string;
        projectId: string;
      };
      observation: DamageObservationInput;
      reporterEmployeeId: string;
      reporterPrincipalId: string;
      machineCode: string;
      oversight: string[];
      actor: ActorContext;
    },
  ): Promise<{ id: string; holdId: string | null; created: boolean }> {
    const { companyId, report, observation: obs } = args;
    const key = obs.observationKey;
    if (key === undefined || key === null) {
      throw new Error('invariant: observation materialization requires a stable observationKey');
    }
    const defectKey = observationDefectKey(report.id, key);
    const existing = await tx.machineDamageReport.findFirst({
      where: { companyId, idempotencyKey: defectKey },
      select: { id: true },
    });
    let defectId: string;
    let created = false;
    if (existing !== null) {
      defectId = existing.id;
    } else {
      try {
        const defect = await tx.machineDamageReport.create({
          data: {
            companyId,
            machineId: report.machineId,
            departmentId: report.departmentId,
            siteId: report.siteId,
            projectId: report.projectId,
            healthReportId: report.id,
            itemKey: obs.itemKey ?? null,
            severity: obs.severity,
            description: obs.description,
            immediateAction: obs.immediateAction ?? null,
            photoDocumentIds: obs.photoDocumentIds ?? [],
            serverRecordedAt: new Date(),
            reportedByEmployeeId: args.reporterEmployeeId,
            reportedByPrincipalId: args.reporterPrincipalId,
            idempotencyKey: defectKey,
          },
        });
        defectId = defect.id;
        created = true;
      } catch (e) {
        // Concurrent materialization of the same observation identity — the
        // unique constraint makes exactly one winner; the loser re-reads.
        if ((e as { code?: string }).code !== 'P2002') throw e;
        const winner = await tx.machineDamageReport.findFirstOrThrow({
          where: { companyId, idempotencyKey: defectKey },
          select: { id: true },
        });
        defectId = winner.id;
      }
    }
    if (obs.severity !== 'CRITICAL') {
      return { id: defectId, holdId: null, created };
    }
    // Protective hold — deduped by stable finding identity. Severity downgrade,
    // observation removal, task cancellation, and answer correction NEVER
    // release this hold; release is the B3-gated authorized process.
    const findingKey = findingKeyForDamage(defectId);
    let holdId: string;
    const existingHold = await tx.machineSafetyHold.findFirst({
      where: { companyId, machineId: report.machineId, findingKey },
      select: { id: true, status: true },
    });
    if (existingHold !== null) {
      holdId = existingHold.id;
    } else {
      try {
        const hold = await tx.machineSafetyHold.create({
          data: {
            companyId,
            machineId: report.machineId,
            siteId: report.siteId,
            projectId: report.projectId,
            source: 'AUTOMATIC_CRITICAL_FINDING',
            findingKey,
            damageReportId: defectId,
            healthReportId: report.id,
            itemKey: obs.itemKey ?? null,
            provisional: true,
            reason: `automatic protective hold — critical damage observation '${key}' recorded in inspection draft`,
            appliedByPrincipalId: null,
            appliedAt: new Date(),
          },
        });
        holdId = hold.id;
      } catch (e) {
        if ((e as { code?: string }).code !== 'P2002') throw e;
        const winner = await tx.machineSafetyHold.findFirstOrThrow({
          where: { machineId: report.machineId, findingKey },
          select: { id: true },
        });
        holdId = winner.id;
      }
    }
    if (created) {
      await tx.auditLog.create({
        data: auditEntry(args.actor, {
          action: 'MACHINE_SAFETY_HOLD_APPLIED',
          entityType: 'MACHINE_SAFETY_HOLD',
          entityId: holdId,
          companyId,
          statusAfter: 'ACTIVE',
          metadata: {
            machineId: report.machineId,
            findingKey,
            observationKey: key,
            source: 'AUTOMATIC_CRITICAL_FINDING',
            provisional: true,
          },
        }) as never,
      });
      await this.emitMachine(tx, {
        companyId,
        eventType: 'MACHINE_DAMAGE_CRITICAL',
        aggregateType: 'MACHINE_DAMAGE_REPORT',
        aggregateId: defectId,
        eventKey: `dmg:${defectId}:critical`,
        recipientPrincipalIds: args.oversight,
        summary: {
          machineCode: args.machineCode,
          machineId: report.machineId,
          severity: 'CRITICAL',
        },
      });
      await this.emitMachine(tx, {
        companyId,
        eventType: 'MACHINE_SAFETY_HOLD_APPLIED',
        aggregateType: 'MACHINE_SAFETY_HOLD',
        aggregateId: holdId,
        eventKey: `hold:${findingKey}:applied`,
        recipientPrincipalIds: args.oversight,
        summary: {
          machineCode: args.machineCode,
          machineId: report.machineId,
          source: 'AUTOMATIC_CRITICAL_FINDING',
        },
      });
    }
    return { id: defectId, holdId, created };
  }

  // ------------------------------------------------------------------
  // Submission — freezes an immutable revision. Required items must be
  // answered; result computed server-side; critical protections dedupe
  // against draft-time holds; damage observations materialize as defect
  // records with their own protective holds when critical.
  // ------------------------------------------------------------------
  async submitReport(
    actor: ActorContext,
    companyId: string,
    reportId: string,
    input: { expectedVersion: number; declarationText: string; observedAt?: string | null },
  ) {
    const employee = await this.employeeOfPrincipal(companyId, actor.actorId);
    if (employee === null)
      throw new ForbiddenError('NOT_AN_EMPLOYEE', 'only employees can submit inspection reports');
    const report = await this.prisma.machineHealthReport.findFirst({
      where: { id: reportId, companyId },
    });
    if (report === null) throw new MachineryEntityNotFoundError('MACHINE_HEALTH_REPORT');
    const task = await this.taskOr404(companyId, report.taskId);
    await this.authorizer.assertPermission(
      actor.actorId,
      PERM_MACHINE_READ,
      siteTarget(companyId, report.siteId),
    );
    if (task.assignedDepartmentId === null)
      throw new InspectionConflictError(
        'TASK_UNASSIGNED_POOL',
        'task has no performing department',
      );
    const lead = task.members.find(
      (m) => m.active && m.role === 'LEAD' && m.employeeId === employee.id,
    );
    if (lead === undefined) {
      throw new ForbiddenError(
        'NOT_THE_LEAD',
        'only the active lead inspector submits the report — contributors record, the lead answers for the whole',
      );
    }
    await this.assertInspectorEligible(
      companyId,
      employee.id,
      task.assignedDepartmentId,
      task.departmentId,
      OP_INSPECTION_SUBMIT,
    );
    if (report.status !== 'IN_PROGRESS' && report.status !== 'RETURNED') {
      throw new InspectionConflictError(
        'REPORT_NOT_SUBMITTABLE',
        `a ${report.status} report cannot be submitted`,
      );
    }
    if (!input.declarationText || input.declarationText.trim().length < 10) {
      fail('declarationText', 'a signed declaration of at least 10 characters is required');
    }

    const draft = (report.draftJson as DraftState | null) ?? emptyDraft();
    const pinnedItems = (report.resolutionJson as unknown as { items: { item: ChecklistItem }[] })
      .items;
    const missing = unansweredRequiredItems(pinnedItems, draft.answers);
    if (missing.length > 0) {
      throw new InspectionConflictError(
        'REQUIRED_ITEMS_UNANSWERED',
        `required items unanswered: ${missing.join(', ')} — PENDING never passes`,
      );
    }
    // Re-validate every answer at the boundary — draft state is server truth
    // but validation is cheap and unconditional.
    const itemByKey = new Map(pinnedItems.map((ri) => [ri.item.key, ri.item]));
    for (const a of Object.values(draft.answers)) {
      const item = itemByKey.get(a.itemKey);
      if (item !== undefined) validateAnswer(item, a);
    }
    if (draft.fuelObservation) validateFuelObservation(draft.fuelObservation);

    // Evidence revalidation at the submission boundary — access revoked,
    // quarantined, or scope-incompatible evidence since the draft save never
    // silently passes into an immutable revision. One batched pass.
    const submissionEvidence = [
      ...Object.values(draft.answers).flatMap((a) => a.photoDocumentIds ?? []),
      ...(draft.meterEvidenceDocumentId !== undefined && draft.meterEvidenceDocumentId !== null
        ? [draft.meterEvidenceDocumentId]
        : []),
      ...(draft.damageObservations ?? []).flatMap((o) => o.photoDocumentIds ?? []),
      ...(draft.initialReceipt?.arrivalPhotoDocumentIds ?? []),
      ...(draft.initialReceipt?.identityPlatePhotoDocumentIds ?? []),
      ...(draft.initialReceipt?.existingDamagePhotoDocumentIds ?? []),
      ...(draft.initialReceipt?.acknowledgementDocumentIds ?? []),
    ];
    await this.assertDocumentsUsable(actor, companyId, submissionEvidence, 'evidence', {
      siteId: report.siteId,
      projectId: report.projectId,
      departmentId: report.departmentId,
    });

    return this.prisma.$transaction(async (tx) => {
      // Guarded first: PostgreSQL row-locking serializes concurrent submits —
      // the loser reads count 0 and gets a clean conflict, exactly one winner,
      // and no orphan revision rows are ever written.
      const revisionNo = report.currentRevision + 1;
      const updated = await tx.machineHealthReport.updateMany({
        where: {
          id: reportId,
          companyId,
          version: input.expectedVersion,
          status: { in: ['IN_PROGRESS', 'RETURNED'] },
        },
        data: { status: 'SUBMITTED', currentRevision: revisionNo, version: { increment: 1 } },
      });
      if (updated.count === 0) {
        throw new InspectionConflictError(
          'REPORT_ALREADY_SUBMITTED',
          'this report was already submitted — duplicate submissions never create parallel revisions',
        );
      }
      const answersArray = Object.values(draft.answers);
      // Competency applicability — machine-context-aware evaluation through
      // the explicit reviewed applicability registry. A generic verified
      // certificate alone NEVER satisfies any competency level.
      const machineRow = await tx.machine.findFirst({
        where: { id: report.machineId, companyId },
        select: {
          categoryId: true,
          subcategory: true,
          manufacturer: true,
          model: true,
        },
      });
      if (machineRow === null) throw new MachineryEntityNotFoundError('MACHINE');
      const competencyService = new MachineCompetencyService(this.prisma, this.authorizer);
      const evaluations = await competencyService.evaluateMany(
        companyId,
        [...new Set(answersArray.map((a) => a.answeredByEmployeeId))],
        {
          categoryId: machineRow.categoryId,
          machineTypeKey: machineRow.subcategory,
          manufacturer: machineRow.manufacturer,
          model: machineRow.model,
        },
        tx,
      );
      const competencySnapshot = this.buildCompetencySnapshot(
        pinnedItems,
        draft.answers,
        evaluations,
      );
      // Contributors = the never-shrinking registry accumulated across draft
      // saves — everyone who ever supplied an answer, including original
      // authors whose answers were adopted/corrected by a replacement
      // inspector. The self-review prohibition is deliberately over-inclusive.
      const contributors = [
        ...new Set([
          ...(draft.contributorEmployeeIds ?? []),
          ...answersArray.map((a) => a.answeredByEmployeeId),
          ...answersArray
            .map((a) => a.adoptedFromEmployeeId)
            .filter((x): x is string => x !== undefined && x !== null),
        ]),
      ];
      const overallResult = computeOverallResult(pinnedItems, draft.answers);
      const unevaluated = unevaluatedMeasurements(pinnedItems, draft.answers);
      const now = new Date();
      const contentCore = {
        reportId,
        revision: revisionNo,
        answers: answersArray,
        meterReadingHours: draft.meterReadingHours ?? null,
        meterReadingKm: draft.meterReadingKm ?? null,
        fuelObservation: draft.fuelObservation ?? null,
        generalCondition: draft.generalCondition ?? null,
        damageObservations: draft.damageObservations ?? [],
        documentFindings: draft.documentFindings ?? [],
        initialReceipt: draft.initialReceipt ?? null,
        declarationText: input.declarationText,
        overallResult,
      };
      const contentHash = computeReportContentHash(contentCore);

      const revision = await tx.machineHealthReportRevision.create({
        data: {
          companyId,
          reportId,
          revision: revisionNo,
          observedAt: input.observedAt ? new Date(input.observedAt) : null,
          serverRecordedAt: now,
          inspectorEmployeeId: employee.id,
          submittedByPrincipalId: actor.actorId,
          contributorEmployeeIds: contributors,
          inspectorCompetencySnapshot: competencySnapshot as unknown as Prisma.InputJsonValue,
          answersJson: {
            items: answersArray,
            unevaluatedMeasurements: unevaluated,
          } as unknown as Prisma.InputJsonValue,
          meterReadingHours: draft.meterReadingHours ?? null,
          meterReadingKm: draft.meterReadingKm ?? null,
          meterEvidenceDocumentId: draft.meterEvidenceDocumentId ?? null,
          fuelObservationJson: (draft.fuelObservation ?? null) as unknown as Prisma.InputJsonValue,
          generalConditionJson: (draft.generalCondition ??
            null) as unknown as Prisma.InputJsonValue,
          damageObservationsJson: (draft.damageObservations ??
            null) as unknown as Prisma.InputJsonValue,
          documentFindingsJson: (draft.documentFindings ??
            null) as unknown as Prisma.InputJsonValue,
          declarationText: input.declarationText,
          overallResult,
          contentHash,
        },
      });

      // Damage observations already materialized at draft-save with stable
      // identities — this pass is defense-in-depth dedupe only: it never
      // duplicates a defect or hold, and observations added before the
      // hardening (or through any future path) still protect here.
      const machine = await tx.machine.findFirst({
        where: { id: report.machineId, companyId },
        select: { code: true },
      });
      const oversight = await this.piPdRecipients(companyId, report.projectId, report.siteId);
      for (const obs of draft.damageObservations ?? []) {
        if (obs.observationKey === undefined || obs.observationKey === null) continue;
        await this.materializeObservation(tx, {
          companyId,
          report,
          observation: obs,
          reporterEmployeeId: employee.id,
          reporterPrincipalId: actor.actorId,
          machineCode: machine?.code ?? '',
          oversight,
          actor,
        });
      }

      // Guarded loudly — a zero-row transition here means report/task state
      // divergence (for example a submission attempted without the task being
      // IN_PROGRESS), which must surface NOW as a clean conflict instead of
      // corrupting the later review transition.
      const taskAdvanced = await tx.machineInspectionTask.updateMany({
        where: { id: task.id, companyId, status: 'IN_PROGRESS' },
        data: { status: 'AWAITING_REVIEW', version: { increment: 1 } },
      });
      if (taskAdvanced.count === 0) {
        throw new InspectionConflictError(
          'SUBMIT_TRANSITION_LOST',
          'the task is not IN_PROGRESS — after reassignment the replacement inspector must resume (start) the task before submitting; the report was not submitted',
        );
      }
      await this.recordEvent(tx, companyId, task.id, 'SUBMITTED', actor.actorId, {
        reportId,
        revision: revisionNo,
        overallResult,
        contentHash,
      });
      await tx.auditLog.create({
        data: auditEntry(actor, {
          action: 'MACHINE_HEALTH_REPORT_SUBMITTED',
          entityType: 'MACHINE_HEALTH_REPORT',
          entityId: reportId,
          companyId,
          statusAfter: 'SUBMITTED',
          metadata: { revision: revisionNo, overallResult, taskId: task.id },
        }) as never,
      });
      const reviewerAudience = await this.piPdRecipients(
        companyId,
        report.projectId,
        report.siteId,
      );
      const routed = task.reviewerPrincipalId !== null ? [task.reviewerPrincipalId] : [];
      const recipients = [...new Set([...reviewerAudience, ...routed])].filter(
        (p) => p !== actor.actorId,
      );
      await this.emitMachine(tx, {
        companyId,
        eventType: 'MACHINE_INSPECTION_REPORT_SUBMITTED',
        aggregateType: 'MACHINE_HEALTH_REPORT',
        aggregateId: reportId,
        eventKey: `report:${reportId}:submitted:r${revisionNo}`,
        recipientPrincipalIds: recipients,
        summary: {
          machineCode: machine?.code ?? '',
          machineId: report.machineId,
          reportCode: report.code,
          revision: String(revisionNo),
          overallResult,
        },
      });
      return {
        report: await tx.machineHealthReport.findFirst({ where: { id: reportId, companyId } }),
        revision,
      };
    });
  }

  // ------------------------------------------------------------------
  // Review — binds the exact submitted revision + content hash. The
  // prohibition covers EVERYONE who supplied answers, contributed to the
  // findings, or submitted the revision — never only the final lead.
  // ACCEPTED requires APPROVE authority; RETURNED/REINSPECTION_REQUIRED
  // require REVIEW authority. Report acceptance never means the machine is
  // safe to operate — clearance is a separate, B3-gated concern.
  // ------------------------------------------------------------------
  async reviewReport(
    actor: ActorContext,
    companyId: string,
    reportId: string,
    input: { revision: number; decision: ReviewDecision; notes: string },
  ) {
    const report = await this.prisma.machineHealthReport.findFirst({
      where: { id: reportId, companyId },
    });
    if (report === null) throw new MachineryEntityNotFoundError('MACHINE_HEALTH_REPORT');
    const task = await this.taskOr404(companyId, report.taskId);
    if (!input.notes || input.notes.trim().length < 10)
      fail('notes', 'review notes of at least 10 characters are required');
    // Independent layers: API permission at site + operation at backing dept.
    await this.authorizer.assertPermission(
      actor.actorId,
      PERM_MACHINE_REVIEW,
      siteTarget(companyId, report.siteId),
    );
    const requiredOp = input.decision === 'ACCEPTED' ? OP_INSPECTION_APPROVE : OP_INSPECTION_REVIEW;
    await this.enforceOperation(
      actor,
      companyId,
      { departmentId: report.departmentId },
      requiredOp,
      PERM_MACHINE_REVIEW,
    );
    // Configured routing: when the task pins a reviewer, only that principal
    // may decide — and they must independently hold authority (checked above).
    if (task.reviewerPrincipalId !== null && task.reviewerPrincipalId !== actor.actorId) {
      throw new ForbiddenError(
        'REVIEWER_NOT_ROUTED',
        'this task is routed to a configured reviewer — routing never grants authority, but it does restrict who may decide',
      );
    }

    // Concurrency-safe decision: lifecycle/revision validation happens INSIDE
    // the transaction; the review row is the exactly-one-winner claim anchored
    // by the (reportId, revision) unique constraint. A conflicting concurrent
    // decision loses with a clean conflict — never two review rows, never
    // contradictory events, never a raw 500.
    try {
      return await this.prisma.$transaction(async (tx) => {
        // Re-read inside the transaction — the pre-tx read is stale by now.
        const reportTx = await tx.machineHealthReport.findFirst({
          where: { id: reportId, companyId },
        });
        if (reportTx === null) throw new MachineryEntityNotFoundError('MACHINE_HEALTH_REPORT');

        const priorReview = await tx.machineHealthReportReview.findFirst({
          where: { reportId, revision: input.revision },
        });
        if (priorReview !== null) {
          // Retry-safe replay: the SAME reviewer repeating the SAME decision on
          // the SAME revision receives the persisted outcome — no duplicate row.
          if (
            priorReview.decision === input.decision &&
            priorReview.reviewerPrincipalId === actor.actorId
          ) {
            return {
              report: reportTx,
              replayed: true,
              reviewId: priorReview.id,
            };
          }
          throw new InspectionConflictError(
            'REPORT_ALREADY_REVIEWED',
            `revision ${input.revision} already has a final ${priorReview.decision} outcome — one final review outcome per submission revision`,
          );
        }
        if (input.revision !== reportTx.currentRevision) {
          throw new InspectionConflictError(
            'REVIEW_STALE_REVISION',
            `the report is at revision ${reportTx.currentRevision} — a review binds the exact submitted revision; re-read and decide on the current content`,
          );
        }
        if (reportTx.status !== 'SUBMITTED') {
          throw new InspectionConflictError(
            'REPORT_NOT_REVIEWABLE',
            `only a SUBMITTED report can be reviewed (currently ${reportTx.status})`,
          );
        }

        const revision = await tx.machineHealthReportRevision.findFirst({
          where: { companyId, reportId, revision: input.revision },
        });
        if (revision === null)
          throw new MachineryEntityNotFoundError('MACHINE_HEALTH_REPORT_REVISION');

        // Self/contribution prohibition — reviewer must be none of: submitter,
        // lead inspector of record, any contributing answer author — unless
        // the company self-approval policy authorizes this actor, live.
        const reviewerEmployee = await this.employeeOfPrincipal(companyId, actor.actorId);
        const prohibited = new Set<string>(revision.contributorEmployeeIds);
        prohibited.add(revision.inspectorEmployeeId);
        let selfGrant: import('../../policy/self-approval-service.js').SelfApprovalGrant | null = null;
        const isContributor = reviewerEmployee !== null && prohibited.has(reviewerEmployee.id);
        if (revision.submittedByPrincipalId === actor.actorId || isContributor) {
          const err = new ForbiddenError(
            'SELF_REVIEW_PROHIBITED',
            revision.submittedByPrincipalId === actor.actorId
              ? 'the submitter of a revision can never review it'
              : 'everyone who supplied inspection answers or contributed to the submitted findings is prohibited from reviewing that revision — not only the final lead',
          );
          if (this.selfApproval === undefined) throw err;
          selfGrant = await this.selfApproval.enforceSelfApproval(
            tx,
            actor,
            companyId,
            'MACHINERY_INSPECTION',
            { projectId: reportTx.projectId, siteId: reportTx.siteId },
            err,
          );
        }

        // Competency-dependent acceptance gate — driven by the PINNED
        // checklist and the ACTUAL answer authors, never by the snapshot's
        // own enumeration. PASS/ATTENTION/NOT_APPLICABLE verdicts require a
        // VERIFIED applicability evaluation for the exact answer author at
        // the item's required competency. FAIL verdicts are exempt — missing
        // qualifications never block reporting danger. A missing, empty,
        // malformed, or author-mismatched snapshot entry is itself a gap:
        // acceptance can never pass because the evidence matrix is absent.
        if (input.decision === 'ACCEPTED') {
          const pinnedResolution = reportTx.resolutionJson as {
            items?: { item: { key: string; competency: string } }[];
          } | null;
          const pinnedForGate = pinnedResolution?.items ?? [];
          const snapshotRaw = revision.inspectorCompetencySnapshot as {
            items?: unknown;
          } | null;
          const snapshotItems = Array.isArray(snapshotRaw?.items)
            ? (snapshotRaw.items as {
                itemKey?: unknown;
                answeredByEmployeeId?: unknown;
                verificationStatus?: unknown;
              }[])
            : [];
          const snapshotByKey = new Map<
            string,
            { answeredByEmployeeId: unknown; verificationStatus: unknown }
          >();
          for (const entry of snapshotItems) {
            if (typeof entry.itemKey === 'string') {
              snapshotByKey.set(entry.itemKey, {
                answeredByEmployeeId: entry.answeredByEmployeeId,
                verificationStatus: entry.verificationStatus,
              });
            }
          }
          const answersJson = revision.answersJson as { items?: DraftAnswer[] } | null;
          const answerByKey = new Map((answersJson?.items ?? []).map((a) => [a.itemKey, a]));
          const gaps: string[] = [];
          for (const { item } of pinnedForGate) {
            const answer = answerByKey.get(item.key);
            const verdict = answer?.answer;
            if (verdict === undefined || verdict === 'PENDING') continue;
            if (verdict === 'FAIL') continue; // danger reporting is never gated
            const entry = snapshotByKey.get(item.key);
            const malformedOrMismatched =
              entry === undefined ||
              typeof entry.verificationStatus !== 'string' ||
              entry.answeredByEmployeeId !== (answer?.answeredByEmployeeId ?? null);
            if (malformedOrMismatched || entry.verificationStatus !== 'VERIFIED') {
              gaps.push(item.key);
            }
          }
          if (gaps.length > 0) {
            throw new InspectionConflictError(
              'COMPETENCY_EVIDENCE_MISSING',
              `acceptance is blocked by a configuration gap: item(s) ${gaps.join(
                ', ',
              )} lack a VERIFIED reviewed applicability record for their answer authors at the required competency — create and independently approve a machine-competency applicability binding the inspector's qualification document to this machine scope, or return the report for correction. Applicability is never inferred from document type alone.`,
            );
          }
        }

        // The claim: exactly one review row per submission revision, enforced
        // by the unique constraint — concurrent losers surface as P2002 and are
        // converted to a clean conflict below.
        const reviewRow = await tx.machineHealthReportReview.create({
          data: {
            companyId,
            reportId,
            revision: input.revision,
            contentHash: revision.contentHash,
            decision: input.decision,
            notes: input.notes,
            reviewerPrincipalId: actor.actorId,
          },
        });

        const reportStatus =
          input.decision === 'ACCEPTED'
            ? 'ACCEPTED'
            : input.decision === 'RETURNED'
              ? 'RETURNED'
              : 'REINSPECTION_REQUIRED';
        // Atomic transition guards — a zero-row update means a concurrent
        // transition won; roll everything back with a clean conflict.
        const reportUpdated = await tx.machineHealthReport.updateMany({
          where: { id: reportId, companyId, status: 'SUBMITTED', currentRevision: input.revision },
          data: { status: reportStatus, version: { increment: 1 } },
        });
        if (reportUpdated.count === 0) {
          throw new InspectionConflictError(
            'REVIEW_TRANSITION_LOST',
            'the report transitioned concurrently — the decision was not applied; re-read the current state',
          );
        }
        const taskStatus = input.decision === 'RETURNED' ? 'RETURNED' : 'COMPLETED';
        const taskUpdated = await tx.machineInspectionTask.updateMany({
          where: { id: task.id, companyId, status: 'AWAITING_REVIEW' },
          data: { status: taskStatus, version: { increment: 1 } },
        });
        if (taskUpdated.count === 0) {
          throw new InspectionConflictError(
            'REVIEW_TRANSITION_LOST',
            'the task transitioned concurrently — the decision was not applied; re-read the current state',
          );
        }
        // B2-3 suppression (W-contract): completion terminates the reminder
        // cadence in the SAME transaction — no PENDING row of a completed
        // task may ever fire. RETURNED is not terminal: the cadence resumes
        // for correction (W-4) and these rows keep firing.
        if (taskStatus === 'COMPLETED') {
          await tx.machineInspectionReminder.updateMany({
            where: { companyId, taskId: task.id, status: 'PENDING' },
            data: { status: 'SUPERSEDED' },
          });
        }
        await this.recordEvent(tx, companyId, task.id, `REVIEW_${input.decision}`, actor.actorId, {
          reportId,
          revision: input.revision,
          ...this.sapMeta(selfGrant, revision.submittedByPrincipalId),
        });
        await tx.auditLog.create({
          data: auditEntry(actor, {
            action: `MACHINE_HEALTH_REPORT_${input.decision}`,
            entityType: 'MACHINE_HEALTH_REPORT',
            entityId: reportId,
            companyId,
            statusBefore: 'SUBMITTED',
            statusAfter: reportStatus,
            metadata: {
              revision: input.revision,
              contentHash: revision.contentHash,
              ...this.sapMeta(selfGrant, revision.submittedByPrincipalId),
            },
          }) as never,
        });

        // Reinspection is new work, never an edit: a fresh linked task is
        // created mirroring the original assignment configuration.
        if (input.decision === 'REINSPECTION_REQUIRED') {
          const members = await tx.machineInspectionTaskMember.findMany({
            where: { companyId, taskId: task.id, active: true },
          });
          const newTask = await tx.machineInspectionTask.create({
            data: {
              companyId,
              machineId: task.machineId,
              departmentId: task.departmentId,
              siteId: task.siteId,
              projectId: task.projectId,
              purpose: task.purpose,
              origin: 'MANUAL',
              assignmentMode: task.assignmentMode,
              assignedDepartmentId: task.assignedDepartmentId,
              status: task.assignmentMode === 'DEPARTMENT' ? 'OPEN' : 'ASSIGNED',
              dueAt: task.dueAt,
              deadlineAt: task.deadlineAt,
              instructions: `reinspection required per review of report ${report.code} (revision ${input.revision})`,
              supportingDocumentIds: task.supportingDocumentIds,
              reviewerPrincipalId: task.reviewerPrincipalId,
              idempotencyKey: `reinspect-${reportId}-r${input.revision}`.slice(0, 80),
              createdByPrincipalId: actor.actorId,
            },
          });
          for (const m of members) {
            await tx.machineInspectionTaskMember.create({
              data: {
                companyId,
                taskId: newTask.id,
                employeeId: m.employeeId,
                role: m.role as 'LEAD' | 'CONTRIBUTOR',
                assignedByPrincipalId: actor.actorId,
              },
            });
          }
          await this.recordEvent(tx, companyId, newTask.id, 'CREATED', actor.actorId, {
            reassignedFrom: task.id,
            reason: 'REINSPECTION_REQUIRED',
            reportId,
          });
        }

        const machine = await tx.machine.findFirst({
          where: { id: report.machineId, companyId },
          select: { code: true },
        });
        const inspectorPrincipals = await this.memberPrincipals(companyId, [
          revision.inspectorEmployeeId,
        ]);
        const evtType =
          input.decision === 'ACCEPTED'
            ? 'MACHINE_INSPECTION_REPORT_ACCEPTED'
            : input.decision === 'RETURNED'
              ? 'MACHINE_INSPECTION_REPORT_RETURNED'
              : 'MACHINE_INSPECTION_REPORT_REINSPECTION_REQUIRED';
        await this.emitMachine(tx, {
          companyId,
          eventType: evtType,
          aggregateType: 'MACHINE_HEALTH_REPORT',
          aggregateId: reportId,
          eventKey: `report:${reportId}:${input.decision.toLowerCase()}:r${input.revision}`,
          recipientPrincipalIds: inspectorPrincipals.filter((p) => p !== actor.actorId),
          summary: {
            machineCode: machine?.code ?? '',
            machineId: report.machineId,
            reportCode: report.code,
            revision: String(input.revision),
            decision: input.decision,
          },
        });
        return {
          report: await tx.machineHealthReport.findFirst({ where: { id: reportId, companyId } }),
          replayed: false,
          reviewId: reviewRow.id,
        };
      });
    } catch (e) {
      // Concurrent first-time decisions: the unique (reportId, revision)
      // constraint makes exactly one winner. The loser lands here — convert
      // the raw unique violation into a clean replay-or-conflict outcome.
      if ((e as { code?: string }).code === 'P2002') {
        const winner = await this.prisma.machineHealthReportReview.findFirst({
          where: { reportId, revision: input.revision },
        });
        if (
          winner !== null &&
          winner.decision === input.decision &&
          winner.reviewerPrincipalId === actor.actorId
        ) {
          return {
            report: await this.prisma.machineHealthReport.findFirst({
              where: { id: reportId, companyId },
            }),
            replayed: true,
            reviewId: winner.id,
          };
        }
        throw new InspectionConflictError(
          'REPORT_ALREADY_REVIEWED',
          `revision ${input.revision} was decided concurrently — exactly one final outcome exists per submission revision; re-read the current state`,
        );
      }
      throw e;
    }
  }

  // ------------------------------------------------------------------
  // Reassignment — append-only history; draft authorship is never
  // transferred. The new inspector sees prior answers attributed to their
  // original authors and cannot overwrite them silently (draft conflicts).
  // ------------------------------------------------------------------
  async reassignTask(
    actor: ActorContext,
    companyId: string,
    taskId: string,
    input: {
      expectedVersion: number;
      reason: string;
      assignmentMode: AssignmentMode;
      assignedDepartmentId?: string | null;
      leadEmployeeId?: string | null;
      contributorEmployeeIds?: string[];
    },
  ) {
    if (!input.reason || input.reason.trim().length < 10)
      fail('reason', 'a reassignment reason of at least 10 characters is required');
    const task = await this.taskOr404(companyId, taskId);
    const machine = await this.machineOr404(companyId, task.machineId);
    await this.assertWrite(actor, companyId, machine, PERM_MACHINE_MANAGE, OP_INSPECTION_ASSIGN);
    if (['COMPLETED', 'CANCELLED', 'AWAITING_REVIEW'].includes(task.status)) {
      throw new InspectionConflictError(
        'TASK_NOT_REASSIGNABLE',
        `a ${task.status} task cannot be reassigned`,
      );
    }

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.machineInspectionTask.updateMany({
        where: {
          id: taskId,
          companyId,
          version: input.expectedVersion,
          status: { notIn: ['COMPLETED', 'CANCELLED', 'AWAITING_REVIEW'] },
        },
        data: {
          assignmentMode: input.assignmentMode,
          assignedDepartmentId: input.assignedDepartmentId ?? null,
          // DEPARTMENT reassignment always returns the task to the claimable
          // pool; any in-progress report is preserved on the task and resumed
          // idempotently by whoever claims and starts it next.
          status: input.assignmentMode === 'DEPARTMENT' ? 'OPEN' : 'ASSIGNED',
          version: { increment: 1 },
        },
      });
      if (updated.count === 0) throw new MachineryVersionConflictError();

      // Validate new members (same rules as creation).
      const memberRows: { employeeId: string; role: 'LEAD' | 'CONTRIBUTOR' }[] = [];
      if (input.assignmentMode !== 'DEPARTMENT') {
        if (!input.leadEmployeeId) fail('leadEmployeeId', 'required for employee assignment');
        memberRows.push({ employeeId: input.leadEmployeeId, role: 'LEAD' });
        for (const id of input.assignmentMode === 'EMPLOYEE_SET'
          ? (input.contributorEmployeeIds ?? [])
          : []) {
          memberRows.push({ employeeId: id, role: 'CONTRIBUTOR' });
        }
        if (!input.assignedDepartmentId)
          fail('assignedDepartmentId', 'required — the performing department');
        for (const m of memberRows) {
          const emp = await tx.employee.findFirst({
            where: { id: m.employeeId, companyId },
            select: { id: true, status: true, principalId: true },
          });
          if (emp === null) fail('leadEmployeeId', `employee ${m.employeeId} does not exist`);
          if (emp.status !== 'ACTIVE')
            fail('leadEmployeeId', `employee ${m.employeeId} is not ACTIVE`);
          const membership = await tx.departmentMembership.findFirst({
            where: {
              companyId,
              employeeId: m.employeeId,
              departmentId: input.assignedDepartmentId,
              endedAt: null,
            },
            select: { id: true },
          });
          if (membership === null)
            fail(
              'assignedDepartmentId',
              `employee ${m.employeeId} has no active membership at the performing department`,
            );
        }
      } else {
        if (!input.assignedDepartmentId)
          fail('assignedDepartmentId', 'required for DEPARTMENT mode');
        const dept = await tx.department.findFirst({
          where: { id: input.assignedDepartmentId, companyId, status: 'ACTIVE' },
          select: { id: true },
        });
        if (dept === null) fail('assignedDepartmentId', 'must be an ACTIVE department');
      }

      const now = new Date();
      const outgoing = await tx.machineInspectionTaskMember.findMany({
        where: { companyId, taskId, active: true },
      });
      await tx.machineInspectionTaskMember.updateMany({
        where: { companyId, taskId, active: true },
        data: { active: false, unassignedAt: now },
      });
      for (const m of memberRows) {
        await tx.machineInspectionTaskMember.create({
          data: {
            companyId,
            taskId,
            employeeId: m.employeeId,
            role: m.role,
            assignedByPrincipalId: actor.actorId,
          },
        });
      }
      await this.recordEvent(tx, companyId, taskId, 'REASSIGNED', actor.actorId, {
        reason: input.reason,
        outgoingEmployeeIds: outgoing.map((m) => m.employeeId),
        incoming: memberRows,
        assignmentMode: input.assignmentMode,
      });
      await tx.auditLog.create({
        data: auditEntry(actor, {
          action: 'MACHINE_INSPECTION_TASK_REASSIGNED',
          entityType: 'MACHINE_INSPECTION_TASK',
          entityId: taskId,
          companyId,
          metadata: { reason: input.reason },
        }) as never,
      });
      const machine2 = await tx.machine.findFirst({
        where: { id: task.machineId, companyId },
        select: { code: true },
      });
      const outPrincipals = await this.memberPrincipals(
        companyId,
        outgoing.map((m) => m.employeeId),
      );
      const inPrincipals = await this.memberPrincipals(
        companyId,
        memberRows.map((m) => m.employeeId),
      );
      await this.emitTask(tx, {
        companyId,
        eventType: 'MACHINE_INSPECTION_TASK_ASSIGNED',
        taskId,
        eventKey: `itask:${taskId}:reassigned-in:${input.expectedVersion + 1}`,
        recipientPrincipalIds: inPrincipals.filter((p) => p !== actor.actorId),
        summary: {
          machineCode: machine2?.code ?? '',
          machineId: task.machineId,
          taskId,
          purpose: task.purpose,
        },
      });
      await this.emitTask(tx, {
        companyId,
        eventType: 'MACHINE_INSPECTION_TASK_UNASSIGNED_NOTIFY',
        taskId,
        eventKey: `itask:${taskId}:reassigned-out:${input.expectedVersion + 1}`,
        recipientPrincipalIds: outPrincipals.filter((p) => p !== actor.actorId),
        summary: {
          machineCode: machine2?.code ?? '',
          machineId: task.machineId,
          taskId,
          purpose: task.purpose,
        },
      });
      return tx.machineInspectionTask.findFirst({
        where: { id: taskId, companyId },
        include: { members: true },
      });
    });
  }

  // ------------------------------------------------------------------
  // Cancel — pre-submission only, reason mandatory. A never-submitted report
  // shell is voided with the task; submitted content is never touched.
  // ------------------------------------------------------------------
  async cancelTask(
    actor: ActorContext,
    companyId: string,
    taskId: string,
    input: { expectedVersion: number; reason: string },
  ) {
    if (!input.reason || input.reason.trim().length < 10)
      fail('reason', 'a cancellation reason of at least 10 characters is required');
    const task = await this.taskOr404(companyId, taskId);
    const machine = await this.machineOr404(companyId, task.machineId);
    await this.assertWrite(actor, companyId, machine, PERM_MACHINE_MANAGE, OP_INSPECTION_ASSIGN);
    if (
      !['OPEN', 'ASSIGNED', 'IN_PROGRESS', 'RETURNED', 'ESCALATED_UNASSIGNED'].includes(task.status)
    ) {
      throw new InspectionConflictError(
        'TASK_NOT_CANCELLABLE',
        `a ${task.status} task cannot be cancelled`,
      );
    }
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.machineInspectionTask.updateMany({
        where: {
          id: taskId,
          companyId,
          version: input.expectedVersion,
          status: { in: ['OPEN', 'ASSIGNED', 'IN_PROGRESS', 'RETURNED', 'ESCALATED_UNASSIGNED'] },
        },
        data: { status: 'CANCELLED', version: { increment: 1 } },
      });
      if (updated.count === 0) throw new MachineryVersionConflictError();
      // B2-3 suppression: cancellation terminates the cadence atomically
      // with the terminal state.
      await tx.machineInspectionReminder.updateMany({
        where: { companyId, taskId, status: 'PENDING' },
        data: { status: 'SUPERSEDED' },
      });
      if (task.reportId !== null) {
        await tx.machineHealthReport.updateMany({
          where: { id: task.reportId, companyId, status: { in: ['IN_PROGRESS', 'RETURNED'] } },
          data: { status: 'VOID', version: { increment: 1 } },
        });
      }
      await this.recordEvent(tx, companyId, taskId, 'CANCELLED', actor.actorId, {
        reason: input.reason,
      });
      await tx.auditLog.create({
        data: auditEntry(actor, {
          action: 'MACHINE_INSPECTION_TASK_CANCELLED',
          entityType: 'MACHINE_INSPECTION_TASK',
          entityId: taskId,
          companyId,
          statusAfter: 'CANCELLED',
          metadata: { reason: input.reason },
        }) as never,
      });
      const memberPrincipals = await this.memberPrincipals(
        companyId,
        task.members.filter((m) => m.active).map((m) => m.employeeId),
      );
      const machine2 = await tx.machine.findFirst({
        where: { id: task.machineId, companyId },
        select: { code: true },
      });
      await this.emitTask(tx, {
        companyId,
        eventType: 'MACHINE_INSPECTION_TASK_CANCELLED',
        taskId,
        eventKey: `itask:${taskId}:cancelled:${input.expectedVersion + 1}`,
        recipientPrincipalIds: memberPrincipals.filter((p) => p !== actor.actorId),
        summary: {
          machineCode: machine2?.code ?? '',
          machineId: task.machineId,
          taskId,
          purpose: task.purpose,
        },
      });
      return tx.machineInspectionTask.findFirst({
        where: { id: taskId, companyId },
        include: { members: true },
      });
    });
  }

  // ------------------------------------------------------------------
  // Standalone damage reports — the defect record IS the durable finding.
  // CRITICAL severity atomically persists the defect + provisional
  // protective hold + audit + outbox in one transaction, WITHOUT requiring
  // the reporter to hold manual HOLD_APPLY authority: automatic protection
  // derives from the validated finding and configured policy, never from
  // client-supplied machine status (which does not exist anywhere in B1).
  // ------------------------------------------------------------------
  async createDamageReport(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    input: {
      severity: DamageSeverity;
      description: string;
      itemKey?: string | null;
      immediateAction?: string | null;
      photoDocumentIds?: string[];
      observedAt?: string | null;
      idempotencyKey: string;
    },
  ) {
    if (input.idempotencyKey.length < 8 || input.idempotencyKey.length > 80)
      fail('idempotencyKey', 'must be 8-80 characters');
    if (!input.description || input.description.trim().length < 5)
      fail('description', 'required (≥5 chars)');
    const machine = await this.machineOr404(companyId, machineId);
    const employee = await this.employeeOfPrincipal(companyId, actor.actorId);
    if (employee === null)
      throw new ForbiddenError('NOT_AN_EMPLOYEE', 'only employees can report damage');
    await this.authorizer.assertPermission(
      actor.actorId,
      PERM_MACHINE_READ,
      siteTarget(companyId, machine.siteId),
    );
    await this.enforceOperation(actor, companyId, machine, OP_DEFECT_REPORT, PERM_MACHINE_MANAGE);
    await this.assertDocumentsUsable(
      actor,
      companyId,
      input.photoDocumentIds ?? [],
      'photoDocumentIds',
      {
        siteId: machine.siteId,
        projectId: machine.projectId,
        departmentId: machine.departmentId,
      },
    );

    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.machineDamageReport.findFirst({
        where: { companyId, idempotencyKey: input.idempotencyKey },
      });
      if (existing !== null) {
        if (existing.machineId !== machineId)
          throw new MachineryConflictError(
            'idempotency key was already used with a different payload',
          );
        return { damageReport: existing, holdCreated: false, idempotent: true };
      }
      const now = new Date();
      const defect = await tx.machineDamageReport.create({
        data: {
          companyId,
          machineId,
          departmentId: machine.departmentId,
          siteId: machine.siteId,
          projectId: machine.projectId,
          itemKey: input.itemKey ?? null,
          severity: input.severity,
          description: input.description,
          immediateAction: input.immediateAction ?? null,
          photoDocumentIds: input.photoDocumentIds ?? [],
          observedAt: input.observedAt ? new Date(input.observedAt) : null,
          serverRecordedAt: now,
          reportedByEmployeeId: employee.id,
          reportedByPrincipalId: actor.actorId,
          idempotencyKey: input.idempotencyKey,
        },
      });
      await tx.auditLog.create({
        data: auditEntry(actor, {
          action: 'MACHINE_DAMAGE_REPORTED',
          entityType: 'MACHINE_DAMAGE_REPORT',
          entityId: defect.id,
          companyId,
          statusAfter: 'OPEN',
          metadata: { machineId, severity: input.severity },
        }) as never,
      });

      let holdCreated = false;
      const oversight = await this.piPdRecipients(companyId, machine.projectId, machine.siteId);
      if (input.severity === 'CRITICAL') {
        const findingKey = findingKeyForDamage(defect.id);
        let holdId: string;
        try {
          const created = await tx.machineSafetyHold.create({
            data: {
              companyId,
              machineId,
              siteId: machine.siteId,
              projectId: machine.projectId,
              source: 'AUTOMATIC_CRITICAL_FINDING',
              findingKey,
              damageReportId: defect.id,
              provisional: true,
              reason: `automatic protective hold — critical damage reported: ${input.description.slice(0, 200)}`,
              appliedByPrincipalId: null,
              appliedAt: now,
            },
          });
          holdCreated = true;
          holdId = created.id;
        } catch (e) {
          if ((e as { code?: string }).code !== 'P2002') throw e;
          holdCreated = true; // concurrent retry — already protected
          const existing = await tx.machineSafetyHold.findFirstOrThrow({
            where: { machineId, findingKey },
            select: { id: true },
          });
          holdId = existing.id;
        }
        await tx.auditLog.create({
          data: auditEntry(actor, {
            action: 'MACHINE_SAFETY_HOLD_APPLIED',
            entityType: 'MACHINE_SAFETY_HOLD',
            entityId: holdId,
            companyId,
            statusAfter: 'ACTIVE',
            metadata: {
              machineId,
              findingKey,
              source: 'AUTOMATIC_CRITICAL_FINDING',
              provisional: true,
            },
          }) as never,
        });
        await this.emitMachine(tx, {
          companyId,
          eventType: 'MACHINE_DAMAGE_CRITICAL',
          aggregateType: 'MACHINE_DAMAGE_REPORT',
          aggregateId: defect.id,
          eventKey: `dmg:${defect.id}:critical`,
          recipientPrincipalIds: oversight,
          summary: { machineCode: machine.code, machineId, severity: 'CRITICAL' },
        });
        await this.emitMachine(tx, {
          companyId,
          eventType: 'MACHINE_SAFETY_HOLD_APPLIED',
          aggregateType: 'MACHINE_SAFETY_HOLD',
          aggregateId: holdId,
          eventKey: `hold:${findingKey}:applied`,
          recipientPrincipalIds: oversight,
          summary: { machineCode: machine.code, machineId, source: 'AUTOMATIC_CRITICAL_FINDING' },
        });
      } else {
        await this.emitMachine(tx, {
          companyId,
          eventType: 'MACHINE_DAMAGE_REPORTED',
          aggregateType: 'MACHINE_DAMAGE_REPORT',
          aggregateId: defect.id,
          eventKey: `dmg:${defect.id}:reported`,
          recipientPrincipalIds: oversight,
          summary: { machineCode: machine.code, machineId, severity: input.severity },
        });
      }
      return { damageReport: defect, holdCreated, idempotent: false };
    });
  }

  // ------------------------------------------------------------------
  // Manual protective hold — always authority-gated, never provisional.
  // Distinct from automatic critical protection: this is a judgment call by
  // an authorized holder, with mandatory reason.
  // ------------------------------------------------------------------
  async createManualHold(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    input: { reason: string; idempotencyKey: string },
  ) {
    if (!input.reason || input.reason.trim().length < 10)
      fail('reason', 'a hold reason of at least 10 characters is required');
    if (input.idempotencyKey.length < 8 || input.idempotencyKey.length > 80)
      fail('idempotencyKey', 'must be 8-80 characters');
    const machine = await this.machineOr404(companyId, machineId);
    await this.assertWrite(actor, companyId, machine, PERM_MACHINE_MANAGE, OP_HOLD_APPLY);
    return this.prisma.$transaction(async (tx) => {
      // Lock ordering contract: the machine row is locked before any hold
      // write — identical ordering to the B3 gate-evaluation paths — so a
      // concurrent return-to-service or release decision serializes
      // deterministically against this hold becoming active.
      await tx.$executeRaw`SELECT "id" FROM "Machine" WHERE "id" = ${machineId}::uuid AND "companyId" = ${companyId}::uuid FOR UPDATE`;
      // Manual holds dedupe on the idempotency key carried in the finding key.
      const findingKey = `manual:${input.idempotencyKey}`;
      const existing = await tx.machineSafetyHold.findFirst({
        where: { companyId, machineId, findingKey, status: 'ACTIVE' },
      });
      if (existing !== null) return { hold: existing, idempotent: true };
      const now = new Date();
      let hold;
      try {
        hold = await tx.machineSafetyHold.create({
          data: {
            companyId,
            machineId,
            siteId: machine.siteId,
            projectId: machine.projectId,
            source: 'MANUAL',
            findingKey,
            provisional: false,
            reason: input.reason,
            appliedByPrincipalId: actor.actorId,
            appliedAt: now,
          },
        });
      } catch (e) {
        if ((e as { code?: string }).code === 'P2002') {
          const dup = await tx.machineSafetyHold.findFirst({
            where: { companyId, machineId, findingKey },
          });
          if (dup !== null) return { hold: dup, idempotent: true };
        }
        throw e;
      }
      await tx.auditLog.create({
        data: auditEntry(actor, {
          action: 'MACHINE_SAFETY_HOLD_APPLIED',
          entityType: 'MACHINE_SAFETY_HOLD',
          entityId: hold.id,
          companyId,
          statusAfter: 'ACTIVE',
          metadata: { machineId, source: 'MANUAL' },
        }) as never,
      });
      const oversight = await this.piPdRecipients(companyId, machine.projectId, machine.siteId);
      await this.emitMachine(tx, {
        companyId,
        eventType: 'MACHINE_SAFETY_HOLD_APPLIED',
        aggregateType: 'MACHINE_SAFETY_HOLD',
        aggregateId: hold.id,
        eventKey: `hold:${hold.id}:applied`,
        recipientPrincipalIds: oversight.filter((p) => p !== actor.actorId),
        summary: { machineCode: machine.code, machineId, source: 'MANUAL' },
      });
      return { hold, idempotent: false };
    });
  }

  // ------------------------------------------------------------------
  // Placement — fully independent facet. Opening/closing a placement NEVER
  // clears a hold and NEVER marks the machine operational.
  // ------------------------------------------------------------------
  async createPlacement(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    input: {
      kind: PlacementKind;
      reason: string;
      locationDescription?: string | null;
      workshopReference?: string | null;
      damageReportId?: string | null;
      safetyHoldId?: string | null;
      healthReportId?: string | null;
      responsibleEmployeeId?: string | null;
      photoDocumentIds?: string[];
      expectedReturnAt?: string | null;
      idempotencyKey: string;
    },
  ) {
    if (!input.reason || input.reason.trim().length < 5)
      fail('reason', 'a placement reason is required (≥5 chars)');
    if (!input.locationDescription && !input.workshopReference) {
      fail(
        'locationDescription',
        'a location description or workshop reference is required — placement location is never ambiguous',
      );
    }
    if (input.idempotencyKey.length < 8 || input.idempotencyKey.length > 80)
      fail('idempotencyKey', 'must be 8-80 characters');
    const machine = await this.machineOr404(companyId, machineId);
    await this.assertWrite(actor, companyId, machine, PERM_MACHINE_MANAGE, OP_PLACEMENT_RECORD);
    await this.assertDocumentsUsable(
      actor,
      companyId,
      input.photoDocumentIds ?? [],
      'photoDocumentIds',
      {
        siteId: machine.siteId,
        projectId: machine.projectId,
        departmentId: machine.departmentId,
      },
    );
    if (input.responsibleEmployeeId) {
      const emp = await this.prisma.employee.findFirst({
        where: { id: input.responsibleEmployeeId, companyId },
        select: { id: true },
      });
      if (emp === null) fail('responsibleEmployeeId', 'must reference an employee in this company');
    }
    if (input.damageReportId) {
      const dr = await this.prisma.machineDamageReport.findFirst({
        where: { id: input.damageReportId, companyId, machineId },
        select: { id: true },
      });
      if (dr === null) fail('damageReportId', 'must reference a damage report on this machine');
    }
    if (input.safetyHoldId) {
      const h = await this.prisma.machineSafetyHold.findFirst({
        where: { id: input.safetyHoldId, companyId, machineId },
        select: { id: true },
      });
      if (h === null) fail('safetyHoldId', 'must reference a hold on this machine');
    }

    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.machinePlacement.findFirst({
        where: { companyId, idempotencyKey: input.idempotencyKey },
      });
      if (existing !== null) {
        if (existing.machineId !== machineId)
          throw new MachineryConflictError(
            'idempotency key was already used with a different payload',
          );
        return { placement: existing, idempotent: true };
      }
      const open = await tx.machinePlacement.findFirst({
        where: { companyId, machineId, status: 'OPEN' },
      });
      if (open !== null) {
        throw new InspectionConflictError(
          'PLACEMENT_ALREADY_OPEN',
          'the machine already has an open placement — close it before recording another; a machine is in one place at a time',
        );
      }
      let placement;
      try {
        placement = await tx.machinePlacement.create({
          data: {
            companyId,
            machineId,
            siteId: machine.siteId,
            projectId: machine.projectId,
            kind: input.kind,
            locationDescription: input.locationDescription ?? null,
            workshopReference: input.workshopReference ?? null,
            reason: input.reason,
            damageReportId: input.damageReportId ?? null,
            safetyHoldId: input.safetyHoldId ?? null,
            healthReportId: input.healthReportId ?? null,
            responsibleEmployeeId: input.responsibleEmployeeId ?? null,
            photoDocumentIds: input.photoDocumentIds ?? [],
            expectedReturnAt: input.expectedReturnAt ? new Date(input.expectedReturnAt) : null,
            placedByPrincipalId: actor.actorId,
            placedAt: new Date(),
            idempotencyKey: input.idempotencyKey,
          },
        });
      } catch (e) {
        if ((e as { code?: string }).code === 'P2002') {
          throw new InspectionConflictError(
            'PLACEMENT_ALREADY_OPEN',
            'the machine already has an open placement',
          );
        }
        throw e;
      }
      await tx.auditLog.create({
        data: auditEntry(actor, {
          action: 'MACHINE_PLACEMENT_OPENED',
          entityType: 'MACHINE_PLACEMENT',
          entityId: placement.id,
          companyId,
          statusAfter: 'OPEN',
          metadata: { machineId, kind: input.kind },
        }) as never,
      });
      const oversight = await this.piPdRecipients(companyId, machine.projectId, machine.siteId);
      await this.emitMachine(tx, {
        companyId,
        eventType: 'MACHINE_GARAGE_PLACED',
        aggregateType: 'MACHINE_PLACEMENT',
        aggregateId: placement.id,
        eventKey: `placement:${placement.id}:opened`,
        recipientPrincipalIds: oversight.filter((p) => p !== actor.actorId),
        summary: { machineCode: machine.code, machineId, kind: input.kind },
      });
      return { placement, idempotent: false };
    });
  }

  async closePlacement(
    actor: ActorContext,
    companyId: string,
    placementId: string,
    input: { expectedVersion: number; actualReturnAt?: string | null; closeNotes?: string | null },
  ) {
    const placement = await this.prisma.machinePlacement.findFirst({
      where: { id: placementId, companyId },
    });
    if (placement === null) throw new MachineryEntityNotFoundError('MACHINE_PLACEMENT');
    const machine = await this.machineOr404(companyId, placement.machineId);
    await this.assertWrite(actor, companyId, machine, PERM_MACHINE_MANAGE, OP_PLACEMENT_RECORD);
    if (placement.status !== 'OPEN') {
      throw new InspectionConflictError(
        'PLACEMENT_NOT_OPEN',
        'only an OPEN placement can be closed',
      );
    }
    return this.prisma.$transaction(async (tx) => {
      // Closing is deliberately administrative: no hold is touched, no
      // readiness is implied, no follow-up inspection is waived. The close
      // record carries actual-return detail for audit only.
      const updated = await tx.machinePlacement.updateMany({
        where: { id: placementId, companyId, version: input.expectedVersion, status: 'OPEN' },
        data: {
          status: 'CLOSED',
          closedByPrincipalId: actor.actorId,
          closedAt: new Date(),
          actualReturnAt: input.actualReturnAt ? new Date(input.actualReturnAt) : new Date(),
          closeNotes: input.closeNotes ?? null,
          version: { increment: 1 },
        },
      });
      if (updated.count === 0) throw new MachineryVersionConflictError();
      await tx.auditLog.create({
        data: auditEntry(actor, {
          action: 'MACHINE_PLACEMENT_CLOSED',
          entityType: 'MACHINE_PLACEMENT',
          entityId: placementId,
          companyId,
          statusBefore: 'OPEN',
          statusAfter: 'CLOSED',
          metadata: {
            machineId: placement.machineId,
            note: 'administrative close — holds and clearance unaffected',
          },
        }) as never,
      });
      const machine2 = await tx.machine.findFirst({
        where: { id: placement.machineId, companyId },
        select: { code: true },
      });
      const oversight = await this.piPdRecipients(companyId, placement.projectId, placement.siteId);
      await this.emitMachine(tx, {
        companyId,
        eventType: 'MACHINE_GARAGE_RELEASED',
        aggregateType: 'MACHINE_PLACEMENT',
        aggregateId: placementId,
        eventKey: `placement:${placementId}:closed`,
        recipientPrincipalIds: oversight.filter((p) => p !== actor.actorId),
        summary: {
          machineCode: machine2?.code ?? '',
          machineId: placement.machineId,
          kind: placement.kind,
        },
      });
      return tx.machinePlacement.findFirst({ where: { id: placementId, companyId } });
    });
  }

  /** Delivery-time revocation support: resolve the machine behind any B1
   *  notification aggregate so the notification pipeline can re-validate the
   *  recipient's CURRENT read authority — a recipient whose access was
   *  revoked after emit never receives the row. */
  async machineIdForAggregate(
    companyId: string,
    aggregateType: string,
    aggregateId: string,
  ): Promise<string | null> {
    switch (aggregateType) {
      case 'MACHINE_INSPECTION_TASK': {
        const row = await this.prisma.machineInspectionTask.findFirst({
          where: { id: aggregateId, companyId },
          select: { machineId: true },
        });
        return row?.machineId ?? null;
      }
      case 'MACHINE_HEALTH_REPORT': {
        const row = await this.prisma.machineHealthReport.findFirst({
          where: { id: aggregateId, companyId },
          select: { machineId: true },
        });
        return row?.machineId ?? null;
      }
      case 'MACHINE_DAMAGE_REPORT': {
        const row = await this.prisma.machineDamageReport.findFirst({
          where: { id: aggregateId, companyId },
          select: { machineId: true },
        });
        return row?.machineId ?? null;
      }
      case 'MACHINE_SAFETY_HOLD': {
        const row = await this.prisma.machineSafetyHold.findFirst({
          where: { id: aggregateId, companyId },
          select: { machineId: true },
        });
        return row?.machineId ?? null;
      }
      case 'MACHINE_PLACEMENT': {
        const row = await this.prisma.machinePlacement.findFirst({
          where: { id: aggregateId, companyId },
          select: { machineId: true },
        });
        return row?.machineId ?? null;
      }
      default:
        return null;
    }
  }

  // ------------------------------------------------------------------
  // Readiness preview — explicitly incomplete. NEVER infers readiness from
  // zero holds: the response always separates observed blockers from
  // unassessed domains. Document validity, external examinations, and the
  // full clearance gate are B3 concerns — they appear as UNASSESSED, never
  // as silent passes.
  // ------------------------------------------------------------------
  async readinessPreview(actor: ActorContext, companyId: string, machineId: string) {
    const machine = await this.machineOr404(companyId, machineId);
    await this.authorizer.assertPermission(
      actor.actorId,
      PERM_MACHINE_READ,
      siteTarget(companyId, machine.siteId),
    );
    await this.enforceOperation(actor, companyId, machine, OP_INSPECTION_VIEW, PERM_MACHINE_READ);

    const [activeHolds, openPlacement, initialTask, openCriticalDefects] = await Promise.all([
      this.prisma.machineSafetyHold.findMany({
        where: { companyId, machineId, status: 'ACTIVE' },
        select: { id: true, source: true, reason: true, provisional: true, appliedAt: true },
      }),
      this.prisma.machinePlacement.findFirst({
        where: { companyId, machineId, status: 'OPEN' },
        select: {
          id: true,
          kind: true,
          placedAt: true,
          locationDescription: true,
          workshopReference: true,
        },
      }),
      this.prisma.machineInspectionTask.findFirst({
        where: { companyId, machineId, origin: 'INITIAL_RECEIPT' },
        select: { id: true, status: true, reportId: true },
      }),
      this.prisma.machineDamageReport.count({
        where: { companyId, machineId, severity: 'CRITICAL', status: 'OPEN' },
      }),
    ]);

    const blockers: { code: string; detail: string }[] = [];
    if (machine.registerState === 'RETIRED')
      blockers.push({ code: 'REGISTER_RETIRED', detail: 'machine is retired from the register' });
    if (machine.registerState === 'DEACTIVATED_ENTRY')
      blockers.push({ code: 'REGISTER_DEACTIVATED', detail: 'register entry is deactivated' });
    if (machine.status === 'CANCELLED')
      blockers.push({ code: 'REGISTER_CANCELLED', detail: 'registration was cancelled' });
    for (const h of activeHolds) {
      blockers.push({
        code: 'SAFETY_HOLD_ACTIVE',
        detail: `${h.provisional ? 'provisional protective' : 'manual'} hold: ${h.reason.slice(0, 120)}`,
      });
    }
    if (openPlacement !== null) {
      blockers.push({
        code: 'IN_GARAGE_OR_WORKSHOP',
        detail: `${openPlacement.kind} placement open since ${openPlacement.placedAt.toISOString()}`,
      });
    }
    if (initialTask === null) {
      blockers.push({
        code: 'INITIAL_INSPECTION_MISSING',
        detail: 'no initial-receipt inspection task exists for this machine',
      });
    } else {
      // Task completion is never acceptance: a task COMPLETED because the
      // review required REINSPECTION must not count — only an ACCEPTED report
      // on the initial-receipt lineage (following reinspection tasks, which
      // are keyed reinspect-<reportId>-r<revision>) satisfies this facet.
      let lineageAccepted = false;
      let lineageNote = `initial-receipt inspection is ${initialTask.status} — not yet accepted`;
      let currentReportId: string | null = initialTask.reportId;
      for (let depth = 0; depth < 10 && currentReportId !== null; depth++) {
        const lineageReport: { id: string; status: string; currentRevision: number } | null =
          await this.prisma.machineHealthReport.findFirst({
            where: { id: currentReportId, companyId },
            select: { id: true, status: true, currentRevision: true },
          });
        if (lineageReport === null) break;
        if (lineageReport.status === 'ACCEPTED') {
          lineageAccepted = true;
          break;
        }
        lineageNote = `initial-receipt report is ${lineageReport.status} — acceptance means reviewed-and-accepted, never merely task-completed`;
        if (lineageReport.status !== 'REINSPECTION_REQUIRED') break;
        const followUp = await this.prisma.machineInspectionTask.findFirst({
          where: {
            companyId,
            idempotencyKey: `reinspect-${lineageReport.id}-r${lineageReport.currentRevision}`.slice(
              0,
              80,
            ),
          },
          select: { reportId: true },
        });
        currentReportId = followUp?.reportId ?? null;
      }
      if (!lineageAccepted) {
        blockers.push({ code: 'INITIAL_INSPECTION_MISSING', detail: lineageNote });
      }
    }

    const unassessed: { code: string; detail: string }[] = [
      {
        code: 'DOCUMENTS_UNASSESSED',
        detail:
          'document validity/verification is not evaluated in B1 — the document-compliance gate arrives with the B3 clearance path',
      },
      {
        code: 'EXTERNAL_EXAMINATIONS_UNASSESSED',
        detail:
          'third-party examination evidence has no verification path until B3 — no uploaded attachment counts as verified clearance',
      },
      {
        code: 'INSPECTION_CURRENCY_UNASSESSED',
        detail: 'periodic-inspection currency requires B2 scheduling data',
      },
      {
        code: 'CLEARANCE_PREREQUISITES_UNASSESSED',
        detail:
          'the operational-clearance decision itself is a B3 gated authority — this preview is informational only',
      },
    ];

    return {
      machineId,
      // Deliberately no READY state: the best B1 can say is that no KNOWN
      // blocker exists — with unassessed domains always listed alongside.
      state: blockers.length > 0 ? 'BLOCKED' : 'NO_KNOWN_BLOCKERS',
      blockers,
      unassessed,
      openCriticalDefects,
      evaluatedAt: new Date().toISOString(),
      caveat:
        'B1 readiness preview — informational, incomplete, and never an operational clearance. Zero holds does not mean ready.',
    };
  }

  // ------------------------------------------------------------------
  // Reads — resource-specific scope enforcement, keyset pagination.
  // ------------------------------------------------------------------
  private async readableSiteIds(
    actor: ActorContext,
    companyId: string,
  ): Promise<{ companyWide: boolean; siteIds: string[] }> {
    const scopes = await this.authorizer.resolveReadableScopes(
      actor.actorId,
      PERM_MACHINE_READ,
      companyId,
    );
    if (scopes === null) return { companyWide: false, siteIds: [] };
    if (scopes.companyWide) return { companyWide: true, siteIds: [] };
    const direct = new Set(scopes.siteIds);
    // Project/head-office authority covers child sites — same descent rule
    // as the Phase A health read boundary.
    if (scopes.projectIds.length > 0 || scopes.headOfficeIds.length > 0) {
      const sites = await this.prisma.site.findMany({
        where: {
          companyId,
          OR: [
            { projectId: { in: scopes.projectIds } },
            { project: { headOfficeId: { in: scopes.headOfficeIds } } },
          ],
        },
        select: { id: true },
      });
      for (const s of sites) direct.add(s.id);
    }
    return { companyWide: false, siteIds: [...direct] };
  }

  // ------------------------------------------------------------------
  // Safe task-list projection — explicit fields only (no raw storage
  // paths, sensitive fields, or internal exception text). All lookups are
  // batched: one query per entity kind for the whole page.
  // ------------------------------------------------------------------
  private async taskItems(
    companyId: string,
    rows: {
      id: string;
      version: number;
      status: string;
      purpose: string;
      origin: string;
      assignmentMode: string;
      machineId: string;
      siteId: string;
      departmentId: string;
      assignedDepartmentId: string | null;
      reportId: string | null;
      dueAt: Date | null;
      deadlineAt: Date | null;
      configurationGap: string | null;
    }[],
    employee: { id: string } | null,
    claimEligibleDeptIds?: Set<string>,
  ) {
    if (rows.length === 0) return [];
    const now = new Date();
    const machineIds = [...new Set(rows.map((r) => r.machineId))];
    const siteIds = [...new Set(rows.map((r) => r.siteId))];
    const deptIds = [
      ...new Set([
        ...rows.map((r) => r.departmentId),
        ...rows.flatMap((r) => r.assignedDepartmentId ?? []),
      ]),
    ];
    const taskIds = rows.map((r) => r.id);
    const machines = new Map(
      (
        await this.prisma.machine.findMany({
          where: { id: { in: machineIds }, companyId },
          select: {
            id: true,
            code: true,
            name: true,
            categoryId: true,
            categoryRevision: true,
            departmentId: true,
            siteId: true,
            projectId: true,
            ownershipType: true,
            subcategory: true,
            description: true,
            manufacturer: true,
            model: true,
            manufacturingYear: true,
            serialNumber: true,
            registrationNumber: true,
            engineNumber: true,
            chassisNumber: true,
            specifications: true,
            capacityValue: true,
            capacityUnit: true,
            ratedPowerValue: true,
            ratedPowerUnit: true,
            energyType: true,
            tankCapacityLitres: true,
            hasHourMeter: true,
            hasOdometer: true,
            initialHourMeterReading: true,
            initialOdometerReading: true,
            readingAt: true,
            workArea: true,
            zone: true,
            storageLocation: true,
            plannedArrivalAt: true,
            receivedAt: true,
            receiptSource: true,
            receiptReference: true,
            initialCondition: true,
            observedDamage: true,
            conditionRemarks: true,
            status: true,
            registerState: true,
          },
        })
      ).map((m) => [m.id, m]),
    );
    const categories = new Map(
      (
        await this.prisma.machineryCategory.findMany({
          where: { companyId },
          select: { id: true, key: true, name: true },
        })
      ).map((c) => [c.id, c]),
    );
    const photos = await this.prisma.machinePhoto.findMany({
      where: { companyId, machineId: { in: machineIds } },
      orderBy: [{ isPrimary: 'desc' }, { sortOrder: 'asc' }, { attachedAt: 'asc' }],
      select: { machineId: true, documentId: true, isPrimary: true },
    });
    const photosByMachine = new Map<string, { documentId: string; isPrimary: boolean }[]>();
    for (const p of photos) {
      const list = photosByMachine.get(p.machineId) ?? [];
      list.push(p);
      photosByMachine.set(p.machineId, list);
    }
    const sites = new Map(
      (
        await this.prisma.site.findMany({
          where: { id: { in: siteIds }, companyId },
          select: { id: true, name: true },
        })
      ).map((s) => [s.id, s.name]),
    );
    const departments = new Map(
      (
        await this.prisma.department.findMany({
          where: { id: { in: deptIds }, companyId },
          select: { id: true, name: true },
        })
      ).map((d) => [d.id, d.name]),
    );
    const reportIds = rows.flatMap((r) => r.reportId ?? []);
    const reports = new Map(
      (
        await this.prisma.machineHealthReport.findMany({
          where: { id: { in: reportIds }, companyId },
          select: { id: true, code: true, status: true },
        })
      ).map((r) => [r.id, r]),
    );
    const holds = await this.prisma.machineSafetyHold.findMany({
      where: { companyId, machineId: { in: machineIds }, status: 'ACTIVE' },
      select: { machineId: true },
    });
    const holdCounts = new Map<string, number>();
    for (const h of holds) {
      holdCounts.set(h.machineId, (holdCounts.get(h.machineId) ?? 0) + 1);
    }
    const members = await this.prisma.machineInspectionTaskMember.findMany({
      where: { companyId, taskId: { in: taskIds }, active: true },
    });
    const empIds = [...new Set(members.map((m) => m.employeeId))];
    const memberEmps = new Map(
      (
        await this.prisma.employee.findMany({
          where: { id: { in: empIds }, companyId },
          select: { id: true, displayName: true },
        })
      ).map((e) => [e.id, e.displayName]),
    );
    const membersByTask = new Map<string, typeof members>();
    for (const m of members) {
      const list = membersByTask.get(m.taskId) ?? [];
      list.push(m);
      membersByTask.set(m.taskId, list);
    }

    return rows.map((t) => {
      const m = machines.get(t.machineId);
      const mems = membersByTask.get(t.id) ?? [];
      const lead = mems.find((x) => x.role === 'LEAD');
      const contributors = mems.filter((x) => x.role !== 'LEAD');
      const myRole =
        employee === null ? null : (mems.find((x) => x.employeeId === employee.id)?.role ?? null);
      const report = t.reportId ? reports.get(t.reportId) : undefined;
      const workStatuses = ['OPEN', 'ASSIGNED', 'IN_PROGRESS', 'RETURNED', 'ESCALATED_UNASSIGNED'];
      const overdue =
        t.deadlineAt !== null && t.deadlineAt < now && workStatuses.includes(t.status);
      // allowedActions are guidance only — every mutation revalidates
      // authority, membership, and eligibility live at use time.
      const actions: string[] = [];
      if (
        ['OPEN', 'ESCALATED_UNASSIGNED'].includes(t.status) &&
        t.assignmentMode === 'DEPARTMENT' &&
        claimEligibleDeptIds !== undefined &&
        t.assignedDepartmentId !== null &&
        claimEligibleDeptIds.has(t.assignedDepartmentId)
      ) {
        actions.push('CLAIM');
      }
      if (myRole === 'LEAD' && ['ASSIGNED', 'RETURNED'].includes(t.status)) {
        actions.push('START');
      }
      if (report !== undefined && ['IN_PROGRESS', 'RETURNED'].includes(report.status)) {
        if (myRole === 'LEAD' || myRole === 'CONTRIBUTOR') actions.push('SAVE_DRAFT');
        if (myRole === 'LEAD') actions.push('SUBMIT');
      }
      const dec = (v: { toString: () => string } | null | undefined): string | null =>
        v === null || v === undefined ? null : v.toString();
      const cat = m ? (categories.get(m.categoryId) ?? null) : null;
      const mPhotos = photosByMachine.get(t.machineId) ?? [];
      const primaryPhoto = mPhotos.find((p) => p.isPrimary) ?? mPhotos[0] ?? null;
      const photoDocumentIds = mPhotos.map((p) => p.documentId);
      const photoUrls = mPhotos
        .map((p) => this.signUrl(companyId, p.documentId))
        .filter((u): u is string => u !== null);
      const primaryPhotoUrl = primaryPhoto ? this.signUrl(companyId, primaryPhoto.documentId) : null;
      return {
        id: t.id,
        version: t.version,
        status: t.status,
        purpose: t.purpose,
        origin: t.origin,
        assignmentMode: t.assignmentMode,
        machine: {
          id: t.machineId,
          code: m?.code ?? null,
          name: m?.name ?? null,
          categoryId: m?.categoryId ?? null,
          categoryName: cat?.name ?? null,
          category: cat,
          categoryRevision: m?.categoryRevision ?? null,
          departmentId: m?.departmentId ?? t.departmentId,
          siteId: m?.siteId ?? t.siteId,
          projectId: m?.projectId ?? null,
          ownershipType: m?.ownershipType ?? null,
          subcategory: m?.subcategory ?? null,
          description: m?.description ?? null,
          manufacturer: m?.manufacturer ?? null,
          model: m?.model ?? null,
          manufacturingYear: m?.manufacturingYear ?? null,
          serialNumber: m?.serialNumber ?? null,
          registrationNumber: m?.registrationNumber ?? null,
          engineNumber: m?.engineNumber ?? null,
          chassisNumber: m?.chassisNumber ?? null,
          specifications: m?.specifications ?? null,
          capacityValue: dec(m?.capacityValue),
          capacityUnit: m?.capacityUnit ?? null,
          ratedPowerValue: dec(m?.ratedPowerValue),
          ratedPowerUnit: m?.ratedPowerUnit ?? null,
          energyType: m?.energyType ?? null,
          tankCapacityLitres: dec(m?.tankCapacityLitres),
          hasHourMeter: m?.hasHourMeter ?? null,
          hasOdometer: m?.hasOdometer ?? null,
          initialHourMeterReading: dec(m?.initialHourMeterReading),
          initialOdometerReading: dec(m?.initialOdometerReading),
          readingAt: m?.readingAt ?? null,
          workArea: m?.workArea ?? null,
          zone: m?.zone ?? null,
          storageLocation: m?.storageLocation ?? null,
          plannedArrivalAt: m?.plannedArrivalAt ?? null,
          receivedAt: m?.receivedAt ?? null,
          receiptSource: m?.receiptSource ?? null,
          receiptReference: m?.receiptReference ?? null,
          initialCondition: m?.initialCondition ?? null,
          observedDamage: m?.observedDamage ?? null,
          conditionRemarks: m?.conditionRemarks ?? null,
          status: m?.status ?? null,
          registerState: m?.registerState ?? null,
          primaryPhotoDocumentId: primaryPhoto?.documentId ?? null,
          primaryPhotoUrl,
          photoDocumentIds,
          photoUrls,
        },
        site: { id: t.siteId, name: sites.get(t.siteId) ?? null },
        storageLocation: m?.storageLocation ?? null,
        backingDepartment: {
          id: t.departmentId,
          name: departments.get(t.departmentId) ?? null,
        },
        assignedDepartment: t.assignedDepartmentId
          ? {
              id: t.assignedDepartmentId,
              name: departments.get(t.assignedDepartmentId) ?? null,
            }
          : null,
        lead: lead
          ? {
              employeeId: lead.employeeId,
              displayName: memberEmps.get(lead.employeeId) ?? null,
            }
          : null,
        contributors: contributors.map((x) => ({
          employeeId: x.employeeId,
          displayName: memberEmps.get(x.employeeId) ?? null,
        })),
        callerRole: myRole,
        dueAt: t.dueAt,
        deadlineAt: t.deadlineAt,
        overdue,
        report: report ? { id: report.id, code: report.code, status: report.status } : null,
        configurationGap: t.configurationGap,
        activeHoldCount: holdCounts.get(t.machineId) ?? 0,
        allowedActions: actions,
      };
    });
  }

  /** Current effective department memberships of an employee — the same
   *  canonical window as inspectorEligibility: startedAt <= now AND
   *  (endedAt IS NULL OR endedAt > now), no suspension, ACTIVE departments
   *  only. A future-started or ended row confers no operational access. */
  private async currentMembershipDeptIds(companyId: string, employeeId: string) {
    const now = new Date();
    const rows = await this.prisma.departmentMembership.findMany({
      where: {
        companyId,
        employeeId,
        startedAt: { lte: now },
        OR: [{ endedAt: null }, { endedAt: { gt: now } }],
      },
      select: { departmentId: true, suspendUntil: true },
    });
    const active = rows.filter((r) => r.suspendUntil === null || r.suspendUntil <= now);
    if (active.length === 0) return [] as string[];
    const depts = await this.prisma.department.findMany({
      where: {
        id: { in: active.map((r) => r.departmentId) },
        companyId,
        status: 'ACTIVE',
      },
      select: { id: true },
    });
    return depts.map((d) => d.id);
  }

  /** Performing departments where the caller could CLAIM right now for a
   *  given backing department: current membership at the performing
   *  department AND effective CONDUCT at the machine's backing machinery
   *  department. Returns "performing:backing" pair strings. */
  private async claimablePairs(companyId: string, employeeId: string, backingDeptIds: string[]) {
    const memberDepts = await this.currentMembershipDeptIds(companyId, employeeId);
    const pairs = new Set<string>();
    if (memberDepts.length === 0 || backingDeptIds.length === 0) return pairs;
    const uniqueBacking = [...new Set(backingDeptIds)];
    const safetyConductDepts = await this.safetyDeptsWithConduct(companyId, employeeId, memberDepts);
    for (const performing of safetyConductDepts) {
      for (const backing of uniqueBacking) {
        pairs.add(performing + ':' + backing);
      }
    }
    for (const backing of uniqueBacking) {
      const ops = await this.effectiveOps(companyId, employeeId, backing);
      if (ops.includes(OP_INSPECTION_CONDUCT)) {
        for (const performing of memberDepts) {
          pairs.add(performing + ':' + backing);
        }
      }
    }
    return pairs;
  }

  private async safetyDeptsWithConduct(
    companyId: string,
    employeeId: string,
    memberDeptIds: string[],
  ): Promise<Set<string>> {
    const safetyDepts = await this.prisma.department.findMany({
      where: { id: { in: memberDeptIds }, companyId, status: 'ACTIVE', category: 'SAFETY' },
      select: { id: true },
    });
    const eligible = new Set<string>();
    for (const d of safetyDepts) {
      const ops = await this.effectiveOps(companyId, employeeId, d.id);
      if (ops.includes(OP_INSPECTION_CONDUCT)) eligible.add(d.id);
    }
    return eligible;
  }

  async listTasks(actor: ActorContext, companyId: string, filter: TaskFilter) {
    const scope = await this.readableSiteIds(actor, companyId);
    if (!scope.companyWide && scope.siteIds.length === 0) {
      return { tasks: [], nextCursor: null };
    }
    // An explicitly requested site the caller cannot read fails CLOSED —
    // never silently dropped (which would widen the result beyond intent).
    if (
      filter.siteId !== undefined &&
      !scope.companyWide &&
      !scope.siteIds.includes(filter.siteId)
    ) {
      return { tasks: [], nextCursor: null };
    }
    const limit = Math.min(filter.limit ?? 25, 100);
    // status and overdueOnly compose instead of overwriting each other:
    // overdueOnly always adds deadlineAt < now; the status predicate is the
    // explicit filter when given, else the active-work set.
    const statusPredicate =
      filter.status !== undefined
        ? { status: filter.status as never }
        : filter.overdueOnly === true
          ? {
              status: {
                in: [
                  'OPEN',
                  'ASSIGNED',
                  'IN_PROGRESS',
                  'RETURNED',
                  'ESCALATED_UNASSIGNED',
                ] as never[],
              },
            }
          : {};
    const rows = await this.prisma.machineInspectionTask.findMany({
      where: {
        companyId,
        ...(scope.companyWide ? {} : { siteId: { in: scope.siteIds } }),
        ...statusPredicate,
        ...(filter.machineId !== undefined ? { machineId: filter.machineId } : {}),
        ...(filter.siteId !== undefined ? { siteId: filter.siteId } : {}),
        ...(filter.purpose !== undefined ? { purpose: filter.purpose } : {}),
        ...(filter.assignedDepartmentId !== undefined
          ? { assignedDepartmentId: filter.assignedDepartmentId }
          : {}),
        ...(filter.overdueOnly === true ? { deadlineAt: { lt: new Date() } } : {}),
        ...descCursorWhere(filter.cursor),
      },
      orderBy: DESC_ORDER_BY,
      take: limit + 1,
    });
    const page = rows.slice(0, limit);
    const lastOfPage = page[page.length - 1];
    const employee = await this.employeeOfPrincipal(companyId, actor.actorId);
    const claimPairs =
      employee === null
        ? new Set<string>()
        : await this.claimablePairs(
            companyId,
            employee.id,
            page.map((r) => r.departmentId),
          );
    const claimEligibleDeptIds = new Set(
      page
        .filter(
          (r) =>
            r.assignedDepartmentId !== null &&
            claimPairs.has(r.assignedDepartmentId + ':' + r.departmentId),
        )
        .flatMap((r) => r.assignedDepartmentId ?? []),
    );
    return {
      tasks: await this.taskItems(companyId, page, employee, claimEligibleDeptIds),
      nextCursor:
        rows.length > limit && lastOfPage !== undefined
          ? encodeDescCursor(lastOfPage.createdAt, lastOfPage.id)
          : null,
    };
  }

  /** Personal work inbox — tasks where the caller is an active member.
   *  view=active (default): ASSIGNED/IN_PROGRESS/RETURNED work to do now.
   *  view=history: submitted-and-completed record (AWAITING_REVIEW /
   *  COMPLETED) — historical read access follows the member-row policy. */
  async myTasks(
    actor: ActorContext,
    companyId: string,
    filter: {
      status?: string | undefined;
      view?: string | undefined;
      cursor?: string | undefined;
      limit?: number | undefined;
    },
  ) {
    const employee = await this.employeeOfPrincipal(companyId, actor.actorId);
    // An inactive employee has no current operational access at all.
    if (employee?.status !== 'ACTIVE') {
      return { tasks: [], nextCursor: null };
    }
    const limit = Math.min(filter.limit ?? 25, 100);
    const memberships = await this.prisma.machineInspectionTaskMember.findMany({
      where: { companyId, employeeId: employee.id, active: true },
      select: { taskId: true },
    });
    const taskIds = memberships.map((m) => m.taskId);
    if (taskIds.length === 0) return { tasks: [], nextCursor: null };
    const historyView = filter.view === 'history';
    const rows = await this.prisma.machineInspectionTask.findMany({
      where: {
        companyId,
        id: { in: taskIds },
        status: {
          in: (historyView
            ? ['AWAITING_REVIEW', 'COMPLETED']
            : ['ASSIGNED', 'IN_PROGRESS', 'RETURNED']) as never[],
        },
        ...(filter.status !== undefined ? { status: filter.status as never } : {}),
        ...descCursorWhere(filter.cursor),
      },
      orderBy: DESC_ORDER_BY,
      take: limit + 1,
    });
    const page = rows.slice(0, limit);
    const lastOfPage = page[page.length - 1];
    return {
      tasks: await this.taskItems(companyId, page, employee),
      nextCursor:
        rows.length > limit && lastOfPage !== undefined
          ? encodeDescCursor(lastOfPage.createdAt, lastOfPage.id)
          : null,
    };
  }

  /** Department inbox — claimable tasks at departments where the caller has
   *  CURRENT effective membership (canonical window: startedAt <= now AND
   *  (endedAt IS NULL OR endedAt > now), not suspended, ACTIVE department,
   *  ACTIVE employee+principal) AND effective CONDUCT at the task's
   *  backing machinery department.
   *
   *  Eligibility filtering happens BEFORE the page is cut: candidates are
   *  scanned in bounded batches and the cursor marks the last EXAMINED
   *  row, so an ineligible leading run can never hide later tasks. */
  async departmentInbox(
    actor: ActorContext,
    companyId: string,
    filter: { cursor?: string | undefined; limit?: number | undefined },
  ) {
    const employee = await this.employeeOfPrincipal(companyId, actor.actorId);
    if (employee?.status !== 'ACTIVE') {
      return { tasks: [], nextCursor: null };
    }
    const memberDeptIds = await this.currentMembershipDeptIds(companyId, employee.id);
    if (memberDeptIds.length === 0) return { tasks: [], nextCursor: null };
    const safetyConductDepts = await this.safetyDeptsWithConduct(
      companyId,
      employee.id,
      memberDeptIds,
    );
    const limit = Math.min(filter.limit ?? 25, 100);
    const SCAN_BATCH = 200;
    const SCAN_BUDGET = 2000;
    const visible: Prisma.MachineInspectionTaskGetPayload<object>[] = [];
    let cursor = filter.cursor;
    let lastExamined: string | null = null;
    let scanned = 0;
    while (visible.length < limit && scanned < SCAN_BUDGET) {
      const batch = await this.prisma.machineInspectionTask.findMany({
        where: {
          companyId,
          assignedDepartmentId: { in: memberDeptIds },
          assignmentMode: 'DEPARTMENT',
          status: { in: [...CLAIMABLE_STATUSES] },
          ...descCursorWhere(cursor),
        },
        orderBy: DESC_ORDER_BY,
        take: SCAN_BATCH,
      });
      if (batch.length === 0) break;
      scanned += batch.length;
      // effective CONDUCT evaluated once per distinct backing department —
      // no per-task authorization query.
      const backingIds = [...new Set(batch.map((r) => r.departmentId))];
      const conductBacking = new Set<string>();
      for (const backing of backingIds) {
        const ops = await this.effectiveOps(companyId, employee.id, backing);
        if (ops.includes(OP_INSPECTION_CONDUCT)) conductBacking.add(backing);
      }
      let batchComplete = true;
      for (const row of batch) {
        if (visible.length >= limit) {
          batchComplete = false;
          break;
        }
        if (
          conductBacking.has(row.departmentId) ||
          (row.assignedDepartmentId !== null && safetyConductDepts.has(row.assignedDepartmentId))
        ) {
          visible.push(row);
        }
        lastExamined = encodeDescCursor(row.createdAt, row.id);
      }
      // Mid-batch break: lastExamined is the last EXAMINED row — resume
      // after it so unexamined rows in this batch are not skipped.
      if (!batchComplete) break;
      if (batch.length < SCAN_BATCH) {
        lastExamined = null; // exhausted — no continuation cursor
        break;
      }
      cursor = lastExamined ?? undefined;
    }
    return {
      tasks: await this.taskItems(companyId, visible, employee),
      nextCursor: visible.length >= limit ? lastExamined : null,
    };
  }

  async getTask(actor: ActorContext, companyId: string, taskId: string) {
    const task = await this.taskOr404(companyId, taskId);
    await this.assertTaskRead(actor, companyId, task);
    // Detail read = raw task row + the same safe projected item used by the
    // list endpoints (machine/site/report/member/claim truth in one place).
    const employee = await this.employeeOfPrincipal(companyId, actor.actorId);
    const claimPairs =
      employee?.status !== 'ACTIVE'
        ? new Set<string>()
        : await this.claimablePairs(companyId, employee.id, [task.departmentId]);
    const claimEligibleDeptIds = new Set<string>(
      task.assignedDepartmentId !== null &&
        claimPairs.has(task.assignedDepartmentId + ':' + task.departmentId)
        ? [task.assignedDepartmentId]
        : [],
    );
    const [item] = await this.taskItems(companyId, [task], employee, claimEligibleDeptIds);
    return { ...task, item };
  }

  private async assertTaskRead(
    actor: ActorContext,
    companyId: string,
    task: {
      siteId: string;
      departmentId: string;
      members?: { employeeId: string; active: boolean }[];
    },
  ): Promise<void> {
    // Members can always read their own work; everyone else needs the scoped
    // read boundary + view operation.
    const employee = await this.employeeOfPrincipal(companyId, actor.actorId);
    if (employee !== null && task.members?.some((m) => m.active && m.employeeId === employee.id))
      return;
    await this.authorizer.assertPermission(
      actor.actorId,
      PERM_MACHINE_READ,
      siteTarget(companyId, task.siteId),
    );
    await this.enforceOperation(
      actor,
      companyId,
      { departmentId: task.departmentId },
      OP_INSPECTION_VIEW,
      PERM_MACHINE_READ,
    );
  }

  async taskHistory(actor: ActorContext, companyId: string, taskId: string) {
    const task = await this.taskOr404(companyId, taskId);
    await this.assertTaskRead(actor, companyId, task);
    return this.prisma.machineInspectionTaskEvent.findMany({
      where: { companyId, taskId },
      orderBy: { createdAt: 'desc' },
    });
  }

  async getReport(actor: ActorContext, companyId: string, reportId: string) {
    const report = await this.prisma.machineHealthReport.findFirst({
      where: { id: reportId, companyId },
    });
    if (report === null) throw new MachineryEntityNotFoundError('MACHINE_HEALTH_REPORT');
    const task = await this.taskOr404(companyId, report.taskId);
    await this.assertTaskRead(actor, companyId, {
      siteId: report.siteId,
      departmentId: report.departmentId,
      members: task.members,
    });
    const revisions = await this.prisma.machineHealthReportRevision.findMany({
      where: { companyId, reportId },
      orderBy: { revision: 'asc' },
    });
    const reviews = await this.prisma.machineHealthReportReview.findMany({
      where: { companyId, reportId },
      orderBy: { createdAt: 'desc' },
    });
    return { report, revisions, reviews };
  }

  async listMachineReports(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    filter: {
      purpose?: string | undefined;
      status?: string | undefined;
      cursor?: string | undefined;
      limit?: number | undefined;
    },
  ) {
    const machine = await this.machineOr404(companyId, machineId);
    await this.authorizer.assertPermission(
      actor.actorId,
      PERM_MACHINE_READ,
      siteTarget(companyId, machine.siteId),
    );
    await this.enforceOperation(actor, companyId, machine, OP_INSPECTION_VIEW, PERM_MACHINE_READ);
    const limit = Math.min(filter.limit ?? 25, 100);
    const rows = await this.prisma.machineHealthReport.findMany({
      where: {
        companyId,
        machineId,
        ...(filter.purpose !== undefined ? { purpose: filter.purpose } : {}),
        ...(filter.status !== undefined ? { status: filter.status as never } : {}),
        ...descCursorWhere(filter.cursor),
      },
      orderBy: DESC_ORDER_BY,
      take: limit + 1,
    });
    const page = rows.slice(0, limit);
    const lastOfPage = page[page.length - 1];
    return {
      reports: page,
      nextCursor:
        rows.length > limit && lastOfPage !== undefined
          ? encodeDescCursor(lastOfPage.createdAt, lastOfPage.id)
          : null,
    };
  }

  async listDamageReports(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    filter: {
      status?: string | undefined;
      cursor?: string | undefined;
      limit?: number | undefined;
    },
  ) {
    const machine = await this.machineOr404(companyId, machineId);
    await this.authorizer.assertPermission(
      actor.actorId,
      PERM_MACHINE_READ,
      siteTarget(companyId, machine.siteId),
    );
    await this.enforceOperation(actor, companyId, machine, OP_INSPECTION_VIEW, PERM_MACHINE_READ);
    const limit = Math.min(filter.limit ?? 25, 100);
    const rows = await this.prisma.machineDamageReport.findMany({
      where: {
        companyId,
        machineId,
        ...(filter.status !== undefined ? { status: filter.status } : {}),
        ...descCursorWhere(filter.cursor),
      },
      orderBy: DESC_ORDER_BY,
      take: limit + 1,
    });
    const page = rows.slice(0, limit);
    const lastOfPage = page[page.length - 1];
    return {
      damageReports: page,
      nextCursor:
        rows.length > limit && lastOfPage !== undefined
          ? encodeDescCursor(lastOfPage.createdAt, lastOfPage.id)
          : null,
    };
  }

  async listHolds(actor: ActorContext, companyId: string, machineId: string) {
    const machine = await this.machineOr404(companyId, machineId);
    await this.authorizer.assertPermission(
      actor.actorId,
      PERM_MACHINE_READ,
      siteTarget(companyId, machine.siteId),
    );
    await this.enforceOperation(actor, companyId, machine, OP_INSPECTION_VIEW, PERM_MACHINE_READ);
    return this.prisma.machineSafetyHold.findMany({
      where: { companyId, machineId },
      orderBy: { appliedAt: 'desc' },
    });
  }

  async listPlacements(actor: ActorContext, companyId: string, machineId: string) {
    const machine = await this.machineOr404(companyId, machineId);
    await this.authorizer.assertPermission(
      actor.actorId,
      PERM_MACHINE_READ,
      siteTarget(companyId, machine.siteId),
    );
    await this.enforceOperation(actor, companyId, machine, OP_INSPECTION_VIEW, PERM_MACHINE_READ);
    return this.prisma.machinePlacement.findMany({
      where: { companyId, machineId },
      orderBy: { placedAt: 'desc' },
    });
  }

  /** Consolidated machine health history — reports, damage, holds,
   *  placements in one timeline. */
  async healthHistory(actor: ActorContext, companyId: string, machineId: string) {
    const machine = await this.machineOr404(companyId, machineId);
    await this.authorizer.assertPermission(
      actor.actorId,
      PERM_MACHINE_READ,
      siteTarget(companyId, machine.siteId),
    );
    await this.enforceOperation(actor, companyId, machine, OP_INSPECTION_VIEW, PERM_MACHINE_READ);
    const [reports, damage, holds, placements, tasks] = await Promise.all([
      this.prisma.machineHealthReport.findMany({
        where: { companyId, machineId },
        select: {
          id: true,
          code: true,
          purpose: true,
          status: true,
          currentRevision: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'desc' },
        take: 100,
      }),
      this.prisma.machineDamageReport.findMany({
        where: { companyId, machineId },
        select: {
          id: true,
          severity: true,
          status: true,
          description: true,
          serverRecordedAt: true,
        },
        orderBy: { serverRecordedAt: 'desc' },
        take: 100,
      }),
      this.prisma.machineSafetyHold.findMany({
        where: { companyId, machineId },
        orderBy: { appliedAt: 'desc' },
        take: 100,
      }),
      this.prisma.machinePlacement.findMany({
        where: { companyId, machineId },
        orderBy: { placedAt: 'desc' },
        take: 100,
      }),
      this.prisma.machineInspectionTask.findMany({
        where: { companyId, machineId },
        select: {
          id: true,
          purpose: true,
          status: true,
          origin: true,
          createdAt: true,
          dueAt: true,
          deadlineAt: true,
        },
        orderBy: { createdAt: 'desc' },
        take: 100,
      }),
    ]);
    return {
      machine: { id: machine.id, code: machine.code, name: machine.name },
      reports,
      damageReports: damage,
      holds,
      placements,
      tasks,
    };
  }

  // ------------------------------------------------------------------
  // Initial-receipt trigger — durable, exactly-once per machine, inside the
  // registration-acceptance transaction. NEVER silently omits the
  // inspection: a missing/invalid configured department produces a task in
  // the unassigned pool with an actionable configuration-gap marker.
  // ------------------------------------------------------------------
  async triggerInitialReceiptInTx(
    tx: Tx,
    params: {
      companyId: string;
      machine: {
        id: string;
        code: string;
        departmentId: string;
        siteId: string;
        projectId: string;
      };
      actorPrincipalId: string | null;
    },
  ): Promise<{ created: boolean; taskId: string | null }> {
    const { companyId, machine } = params;
    // Exactly-once is structural: the partial unique index on
    // (companyId, machineId) WHERE origin = 'INITIAL_RECEIPT' makes retries,
    // races, and replayed acceptance events harmless.
    const existing = await tx.machineInspectionTask.findFirst({
      where: { companyId, machineId: machine.id, origin: 'INITIAL_RECEIPT' },
      select: { id: true },
    });
    if (existing !== null) return { created: false, taskId: existing.id };

    const settings = await tx.machineInspectionSettings.findUnique({
      where: { companyId },
    });
    // Routing resolution — explicit policy or configuration gap, never a
    // silent machinery-department fallback and never a cross-site misroute:
    //   MACHINE_DEPARTMENT     — conscious choice: the machine's backing dept
    //   CONFIGURED_DEPARTMENT  — the configured dept, validated ACTIVE and
    //                            scope-compatible with the machine's location
    //   unconfigured           — NULL department + actionable gap surface
    const routingMode =
      settings?.initialReceiptRoutingMode ??
      (settings?.initialReceiptDepartmentId ? 'CONFIGURED_DEPARTMENT' : null);
    let assignedDepartmentId: string | null = null;
    let configurationGap: string | null = null;
    if (routingMode === 'MACHINE_DEPARTMENT') {
      assignedDepartmentId = machine.departmentId;
    } else if (routingMode === 'CONFIGURED_DEPARTMENT' && settings?.initialReceiptDepartmentId) {
      const dept = await tx.department.findFirst({
        where: { id: settings.initialReceiptDepartmentId, companyId },
        select: {
          id: true,
          status: true,
          scopeType: true,
          baseHeadOfficeId: true,
          projectId: true,
          siteId: true,
        },
      });
      if (dept?.status !== 'ACTIVE') {
        configurationGap =
          'the configured initial-receipt department is missing or inactive — assign a valid inspection department in inspection settings, then assign this task';
      } else {
        // Scope compatibility: a machine at Site B must never be routed into
        // Site A's department. COMPANY scope covers all; narrower scopes must
        // contain the machine's location.
        const machineProject = await tx.project.findFirst({
          where: { id: machine.projectId, companyId },
          select: { headOfficeId: true },
        });
        const compatible =
          dept.scopeType === 'COMPANY'
            ? true
            : dept.scopeType === 'HEAD_OFFICE'
              ? dept.baseHeadOfficeId !== null &&
                dept.baseHeadOfficeId === machineProject?.headOfficeId
              : dept.scopeType === 'PROJECT'
                ? dept.projectId === machine.projectId
                : dept.siteId === machine.siteId;
        if (compatible) {
          assignedDepartmentId = dept.id;
        } else {
          configurationGap =
            'the configured initial-receipt department scope does not cover this machine’s site/project — configure a scoped routing policy instead of a company-wide reference, then assign this task';
        }
      }
    } else {
      configurationGap =
        'INITIAL_RECEIPT_ROUTING_UNCONFIGURED: no initial-inspection routing policy is configured — set initialReceiptRoutingMode (MACHINE_DEPARTMENT or CONFIGURED_DEPARTMENT) in inspection settings; the machinery department is never silently chosen';
    }

    let task;
    try {
      task = await tx.machineInspectionTask.create({
        data: {
          companyId,
          machineId: machine.id,
          departmentId: machine.departmentId,
          siteId: machine.siteId,
          projectId: machine.projectId,
          purpose: 'INITIAL_RECEIPT',
          origin: 'INITIAL_RECEIPT',
          assignmentMode: 'DEPARTMENT',
          assignedDepartmentId,
          status: 'OPEN',
          configurationGap,
          instructions:
            'initial-receipt inspection — verify identity, arrival condition, documents, starting readings, and ownership-appropriate receipt evidence before operational use',
          idempotencyKey: `initial-receipt-${machine.id}`.slice(0, 80),
          createdByPrincipalId: params.actorPrincipalId,
        },
      });
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002') {
        return { created: false, taskId: null }; // concurrent trigger — exactly once holds
      }
      throw e;
    }
    await this.recordEvent(tx, companyId, task.id, 'CREATED', params.actorPrincipalId, {
      origin: 'INITIAL_RECEIPT',
      trigger: 'REGISTRATION_ACCEPTED',
      configurationGap,
    });
    await tx.auditLog.create({
      data: {
        eventKey: randomUUID(),
        companyId,
        actorId: params.actorPrincipalId ?? 'SYSTEM',
        actorType: params.actorPrincipalId !== null ? 'USER' : 'SYSTEM',
        action: 'MACHINE_INSPECTION_TASK_CREATED',
        entityType: 'MACHINE_INSPECTION_TASK',
        entityId: task.id,
        statusAfter: 'OPEN',
        metadata: { machineId: machine.id, machineCode: machine.code, origin: 'INITIAL_RECEIPT' },
      },
    });
    // Oversight notification — the task exists and needs performing.
    const oversight = await this.piPdRecipientsInTx(
      tx,
      companyId,
      machine.projectId,
      machine.siteId,
    );
    await this.emitTask(tx, {
      companyId,
      eventType: 'MACHINE_INSPECTION_TASK_PUBLISHED',
      taskId: task.id,
      eventKey: `itask:${task.id}:initial-published`,
      recipientPrincipalIds: oversight,
      summary: {
        machineCode: machine.code,
        machineId: machine.id,
        taskId: task.id,
        purpose: 'INITIAL_RECEIPT',
        ...(configurationGap !== null ? { configurationGap: 'true' } : {}),
      },
    });
    return { created: true, taskId: task.id };
  }

  private async piPdRecipientsInTx(
    tx: Tx,
    companyId: string,
    projectId: string,
    siteId: string,
  ): Promise<string[]> {
    const rows = await tx.roleAssignment.findMany({
      where: {
        companyId,
        revokedAt: null,
        role: { key: { in: PI_PD_ROLE_KEYS } },
        OR: [
          { scopeType: 'SITE', siteId },
          { scopeType: 'PROJECT', projectId },
          { scopeType: 'SITE', site: { projectId } },
        ],
      },
      select: { principalId: true },
      distinct: ['principalId'],
    });
    return rows.map((r) => r.principalId);
  }

  // ------------------------------------------------------------------
  // B2-3 reminder recipient resolution — PUBLIC surface used by the
  // reminder dispatcher. Recipients are resolved live at fire time inside
  // the dispatch transaction: active assignee members first; for an
  // unclaimed department-pool task, the currently eligible department
  // members (genuine active membership + CONDUCT operation effective at
  // the machine's backing department). Never stored stale on rows.
  // ------------------------------------------------------------------
  async resolveTaskAudienceInTx(
    tx: Tx,
    companyId: string,
    task: {
      id: string;
      assignedDepartmentId: string | null;
      departmentId: string;
      siteId: string;
      projectId: string;
    },
  ): Promise<string[]> {
    const activeMembers = await tx.machineInspectionTaskMember.findMany({
      where: { companyId, taskId: task.id, active: true },
      select: { employeeId: true },
    });
    if (activeMembers.length > 0) {
      return this.memberPrincipals(
        companyId,
        activeMembers.map((m) => m.employeeId),
      );
    }
    if (task.assignedDepartmentId === null) return [];
    const [members, assignedDeptInfo] = await Promise.all([
      tx.departmentMembership.findMany({
        where: { companyId, departmentId: task.assignedDepartmentId, endedAt: null },
        select: { employeeId: true },
      }),
      tx.department.findFirst({
        where: { id: task.assignedDepartmentId, companyId },
        select: { status: true, category: true },
      }),
    ]);
    const eligible: string[] = [];
    for (const m of members) {
      if (
        await this.hasInspectionOpEffective(
          companyId,
          m.employeeId,
          task.assignedDepartmentId,
          task.departmentId,
          OP_INSPECTION_CONDUCT,
          assignedDeptInfo,
        )
      ) {
        eligible.push(m.employeeId);
      }
    }
    return this.memberPrincipals(companyId, eligible);
  }

  /** Live PI/PD oversight resolution exposed for the reminder dispatcher —
   *  identical semantics to the private in-transaction variant. */
  async resolvePiPdAudienceInTx(
    tx: Tx,
    companyId: string,
    projectId: string,
    siteId: string,
  ): Promise<string[]> {
    return this.piPdRecipientsInTx(tx, companyId, projectId, siteId);
  }

  // ------------------------------------------------------------------
  // Scheduled task creation (B2-2) — the ONLY entry point the plan
  // materializer uses. Runs inside the caller's transaction with NO actor
  // authorization: the authority boundary was the plan write/activation, and
  // the scheduler acts as a system principal. Validation mirrors createTask
  // but degrades honestly at fan-out time — an assignment configuration that
  // is no longer valid produces a born-unassigned task carrying an
  // actionable configurationGap (surfaced work, never silently lost), never
  // a failure and never a falsified authority grant. Exactly-once is
  // structural: the unique (occurrenceId, machineId) index plus the
  // deterministic idempotency key absorb retries, concurrent workers, and
  // supersession replay.
  // ------------------------------------------------------------------
  async createScheduledTaskInTx(
    tx: Tx,
    params: {
      companyId: string;
      machine: {
        id: string;
        code: string;
        departmentId: string;
        siteId: string;
        projectId: string;
      };
      purpose: string;
      occurrenceId: string;
      assignmentRule: {
        mode: 'DEPARTMENT' | 'EMPLOYEE' | 'EMPLOYEE_SET';
        departmentId?: string | undefined;
        employeeId?: string | undefined;
        leadEmployeeId?: string | undefined;
        contributorEmployeeIds?: string[] | undefined;
      };
      dueAt: Date;
      deadlineAt: Date;
    },
  ): Promise<{ taskId: string; created: boolean; configurationGap: string | null }> {
    const { companyId, machine } = params;
    const existing = await tx.machineInspectionTask.findFirst({
      where: { companyId, occurrenceId: params.occurrenceId, machineId: machine.id },
      select: { id: true, configurationGap: true },
    });
    if (existing !== null) {
      return { taskId: existing.id, created: false, configurationGap: existing.configurationGap };
    }

    const rule = params.assignmentRule;
    const gaps: string[] = [];

    // Performing-department validation — identical rule to createTask
    // (ACTIVE + scope covers the machine's location), degrading to the
    // unassigned pool instead of failing.
    let assignedDepartmentId: string | null = null;
    if (rule.departmentId !== undefined) {
      const dept = await tx.department.findFirst({
        where: { id: rule.departmentId, companyId },
        select: {
          id: true,
          status: true,
          scopeType: true,
          baseHeadOfficeId: true,
          projectId: true,
          siteId: true,
        },
      });
      if (dept?.status !== 'ACTIVE') {
        gaps.push(
          'ASSIGNED_DEPARTMENT_INACTIVE: the plan’s performing department is missing or no longer ACTIVE — update the plan assignment, then assign this task',
        );
      } else {
        const machineProject = await tx.project.findFirst({
          where: { id: machine.projectId, companyId },
          select: { headOfficeId: true },
        });
        const compatible =
          dept.scopeType === 'COMPANY'
            ? true
            : dept.scopeType === 'HEAD_OFFICE'
              ? dept.baseHeadOfficeId !== null &&
                dept.baseHeadOfficeId === machineProject?.headOfficeId
              : dept.scopeType === 'PROJECT'
                ? dept.projectId === machine.projectId
                : dept.siteId === machine.siteId;
        if (compatible) {
          assignedDepartmentId = dept.id;
        } else {
          gaps.push(
            'ASSIGNED_DEPARTMENT_OUT_OF_SCOPE: the plan’s performing department scope no longer covers this machine’s site/project — update the plan assignment, then assign this task',
          );
        }
      }
    } else {
      gaps.push(
        'ASSIGNMENT_RULE_INCOMPLETE: the plan’s assignment rule carries no performing department — update the plan assignment, then assign this task',
      );
    }

    // Member validation — B1 write-time rules (ACTIVE, principal-linked,
    // genuine active membership at the performing department), degrading per
    // member instead of failing. Operation/competency eligibility is NOT
    // evaluated here: assignment never grants authority, and use-time
    // revalidation stays authoritative.
    const memberRows: { employeeId: string; role: 'LEAD' | 'CONTRIBUTOR' }[] = [];
    if (assignedDepartmentId !== null && rule.mode !== 'DEPARTMENT') {
      const wanted: { employeeId: string; role: 'LEAD' | 'CONTRIBUTOR'; label: string }[] = [];
      if (rule.mode === 'EMPLOYEE') {
        if (rule.employeeId !== undefined) {
          wanted.push({
            employeeId: rule.employeeId,
            role: 'LEAD',
            label: 'the assigned inspector',
          });
        }
      } else {
        if (rule.leadEmployeeId !== undefined) {
          wanted.push({
            employeeId: rule.leadEmployeeId,
            role: 'LEAD',
            label: 'the assigned lead',
          });
        }
        for (const id of rule.contributorEmployeeIds ?? []) {
          wanted.push({ employeeId: id, role: 'CONTRIBUTOR', label: 'a contributor' });
        }
      }
      const now = new Date();
      const dropped: string[] = [];
      for (const w of wanted) {
        const emp = await tx.employee.findFirst({
          where: { id: w.employeeId, companyId },
          select: { id: true, status: true, principalId: true },
        });
        const membership =
          emp === null
            ? null
            : await tx.departmentMembership.findFirst({
                where: {
                  companyId,
                  employeeId: w.employeeId,
                  departmentId: assignedDepartmentId,
                  startedAt: { lte: now },
                  OR: [{ endedAt: null }, { endedAt: { gt: now } }],
                },
                select: { id: true },
              });
        const usable =
          emp !== null &&
          emp.status === 'ACTIVE' &&
          emp.principalId !== null &&
          membership !== null;
        if (usable) {
          memberRows.push({ employeeId: w.employeeId, role: w.role });
        } else {
          dropped.push(w.employeeId);
          const why =
            emp === null
              ? 'no longer exists in this company'
              : emp.status !== 'ACTIVE'
                ? `is ${emp.status}`
                : emp.principalId === null
                  ? 'has no linked principal'
                  : 'no longer holds active membership at the performing department';
          gaps.push(
            `${w.role === 'LEAD' ? 'LEAD_INELIGIBLE' : 'CONTRIBUTOR_INELIGIBLE'}: ${w.label} ${why} — reassign through the inspection inbox; the obligation is never silently lost`,
          );
        }
      }
      // A crew whose lead dropped never silently degrades to a leadless
      // EMPLOYEE_SET — the task is born in the unassigned pool instead.
      if (wanted.some((w) => w.role === 'LEAD') && !memberRows.some((m) => m.role === 'LEAD')) {
        memberRows.length = 0;
      }
    }

    const configurationGap = gaps.length > 0 ? gaps.join(' | ').slice(0, 500) : null;
    const initialStatus = memberRows.length > 0 ? 'ASSIGNED' : 'OPEN';
    const idempotencyKey = `sched:${params.occurrenceId}:${machine.id}`.slice(0, 80);

    // No catch-and-continue on constraint errors: in PostgreSQL a constraint
    // violation aborts the enclosing transaction, so a concurrent-worker
    // collision must propagate — the caller's batch rolls back cleanly and
    // the next pass rediffs against the winner's durable rows. The findFirst
    // above already makes every non-racing retry a clean no-op.
    const task = await tx.machineInspectionTask.create({
      data: {
        companyId,
        machineId: machine.id,
        departmentId: machine.departmentId,
        siteId: machine.siteId,
        projectId: machine.projectId,
        purpose: params.purpose,
        origin: 'SCHEDULED',
        assignmentMode: rule.mode,
        assignedDepartmentId,
        status: initialStatus,
        dueAt: params.dueAt,
        deadlineAt: params.deadlineAt,
        configurationGap,
        occurrenceId: params.occurrenceId,
        instructions: null,
        supportingDocumentIds: [],
        idempotencyKey,
        createdByPrincipalId: null,
      },
    });

    for (const m of memberRows) {
      await tx.machineInspectionTaskMember.create({
        data: {
          companyId,
          taskId: task.id,
          employeeId: m.employeeId,
          role: m.role,
          assignedByPrincipalId: null,
        },
      });
    }
    await this.recordEvent(tx, companyId, task.id, 'CREATED', null, {
      origin: 'SCHEDULED',
      occurrenceId: params.occurrenceId,
      assignmentMode: rule.mode,
      assignedDepartmentId,
      members: memberRows,
      configurationGap,
    });
    await tx.auditLog.create({
      data: {
        eventKey: randomUUID(),
        companyId,
        actorId: 'SYSTEM',
        actorType: 'SYSTEM',
        action: 'MACHINE_INSPECTION_TASK_CREATED',
        entityType: 'MACHINE_INSPECTION_TASK',
        entityId: task.id,
        statusAfter: initialStatus,
        metadata: {
          machineId: machine.id,
          machineCode: machine.code,
          purpose: params.purpose,
          origin: 'SCHEDULED',
          occurrenceId: params.occurrenceId,
        },
      },
    });

    // Established B1 notification behavior through the same outbox path —
    // event keys carry the task id, so a retry after rollback can never
    // duplicate a committed event, and a committed task is never re-created.
    const machineSummary = {
      machineCode: machine.code,
      machineId: machine.id,
      taskId: task.id,
      purpose: params.purpose,
    };
    if (memberRows.length > 0) {
      const recipients = await this.memberPrincipals(
        companyId,
        memberRows.map((m) => m.employeeId),
      );
      await this.emitTask(tx, {
        companyId,
        eventType: 'MACHINE_INSPECTION_TASK_ASSIGNED',
        taskId: task.id,
        eventKey: `itask:${task.id}:assigned:0`,
        recipientPrincipalIds: recipients,
        summary: machineSummary,
      });
    } else {
      const oversight = await this.piPdRecipientsInTx(
        tx,
        companyId,
        machine.projectId,
        machine.siteId,
      );
      let recipients = oversight;
      if (assignedDepartmentId !== null) {
        const [members, assignedDeptInfo] = await Promise.all([
          tx.departmentMembership.findMany({
            where: { companyId, departmentId: assignedDepartmentId, endedAt: null },
            select: { employeeId: true },
          }),
          tx.department.findFirst({
            where: { id: assignedDepartmentId, companyId },
            select: { status: true, category: true },
          }),
        ]);
        const eligible: string[] = [];
        for (const m of members) {
          if (
            await this.hasInspectionOpEffective(
              companyId,
              m.employeeId,
              assignedDepartmentId,
              machine.departmentId,
              OP_INSPECTION_CONDUCT,
              assignedDeptInfo,
            )
          ) {
            eligible.push(m.employeeId);
          }
        }
        recipients = [
          ...new Set([...oversight, ...(await this.memberPrincipals(companyId, eligible))]),
        ];
      }
      await this.emitTask(tx, {
        companyId,
        eventType: 'MACHINE_INSPECTION_TASK_PUBLISHED',
        taskId: task.id,
        eventKey: `itask:${task.id}:published:0`,
        recipientPrincipalIds: recipients,
        summary: {
          ...machineSummary,
          ...(configurationGap !== null ? { configurationGap: 'true' } : {}),
        },
      });
    }
    return { taskId: task.id, created: true, configurationGap };
  }

  // ------------------------------------------------------------------
  // Reconciliation sweep — retry-safe, batch-bounded. Two jobs:
  //   1. Assignee-ineligibility: active members of pre-submission tasks are
  //      revalidated; an ineligible lead returns the task to the department
  //      pool (DEPARTMENT) or surfaces ESCALATED_UNASSIGNED (employee modes).
  //   2. Deadline-passed OPEN tasks surface ESCALATED_UNASSIGNED.
  // Transaction discipline: each task is reconciled in its OWN transaction —
  // one poisoned row never rolls back the sweep, and the state mutation is
  // never dependent on a later access check inside the same transaction.
  // ------------------------------------------------------------------
  // Bounded, fair traversal: a durable cursor in the settings row walks the
  // keyspace across sweeps instead of re-scanning the same first batch
  // forever. When the tail is reached the cursor wraps to the beginning, so
  // every eligible task is eventually examined regardless of batch size.
  async reconcileSweep(
    companyId: string,
    batchSize = 100,
  ): Promise<{ requeued: number; escalated: number; errors: number }> {
    const scanStatuses = ['OPEN', 'ASSIGNED', 'IN_PROGRESS', 'RETURNED', 'ESCALATED_UNASSIGNED'];
    const settingsRow = await this.prisma.machineInspectionSettings.findUnique({
      where: { companyId },
      select: { reconcileCursor: true },
    });
    const cursor = settingsRow?.reconcileCursor ?? null;
    const baseWhere = {
      companyId,
      status: { in: scanStatuses } as never,
    };
    let candidates = await this.prisma.machineInspectionTask.findMany({
      where: {
        ...baseWhere,
        ...(cursor !== null ? { id: { gt: cursor } } : {}),
      },
      include: { members: { where: { active: true } } },
      orderBy: { id: 'asc' },
      take: batchSize,
    });
    // wrap-fill below keeps the walk fair; exhaustion is derived from batch size
    if (candidates.length < batchSize && cursor !== null) {
      // Tail of the keyspace — wrap to the beginning and fill the batch so a
      // sweep never stalls behind a full batch of unaffected tasks.
      const head = await this.prisma.machineInspectionTask.findMany({
        where: { ...baseWhere, id: { lte: cursor } },
        include: { members: { where: { active: true } } },
        orderBy: { id: 'asc' },
        take: batchSize - candidates.length,
      });
      candidates = [...candidates, ...head];
    }
    let requeued = 0;
    let escalated = 0;
    let errors = 0;
    const now = new Date();
    for (const task of candidates) {
      try {
        const lead = task.members.find((m) => m.role === 'LEAD');
        let action: 'NONE' | 'REQUEUE' | 'ESCALATE' = 'NONE';
        let ineligibilityReasons: string[] = [];

        if (lead !== undefined && task.assignedDepartmentId !== null) {
          const elig = await this.inspectorEligibility(
            companyId,
            lead.employeeId,
            task.assignedDepartmentId,
            task.departmentId,
          );
          if (!elig.eligible) {
            ineligibilityReasons = elig.reasons;
            action = task.assignmentMode === 'DEPARTMENT' ? 'REQUEUE' : 'ESCALATE';
          }
        }
        if (
          action === 'NONE' &&
          task.status === 'OPEN' &&
          task.deadlineAt !== null &&
          task.deadlineAt < now
        ) {
          action = 'ESCALATE';
          ineligibilityReasons = ['deadline passed with no claimant'];
        }
        if (action === 'NONE') continue;

        await this.prisma.$transaction(async (tx) => {
          // Confirm the state transition BEFORE changing membership rows or
          // appending history: the guarded update is the exactly-one-winner
          // claim. A zero-row update means a concurrent claim, reassignment,
          // submission, or completed review won — the stale candidate is a
          // no-op, never an undo of legitimate work.
          if (action === 'REQUEUE') {
            const confirmed = await tx.machineInspectionTask.updateMany({
              where: {
                id: task.id,
                companyId,
                version: task.version,
                status: { in: ['ASSIGNED', 'IN_PROGRESS', 'RETURNED', 'ESCALATED_UNASSIGNED'] },
              },
              data: { status: 'OPEN', version: { increment: 1 } },
            });
            if (confirmed.count === 0) throw new StaleReconciliationCandidate();
            // Member rows are deactivated only after the transition is
            // confirmed — answers already recorded stay attributed to their
            // original authors forever.
            await tx.machineInspectionTaskMember.updateMany({
              where: { companyId, taskId: task.id, active: true },
              data: { active: false, unassignedAt: now },
            });
          } else {
            const confirmed = await tx.machineInspectionTask.updateMany({
              where: {
                id: task.id,
                companyId,
                version: task.version,
                status: { in: ['OPEN', 'ASSIGNED', 'IN_PROGRESS', 'RETURNED'] },
              },
              data: { status: 'ESCALATED_UNASSIGNED', version: { increment: 1 } },
            });
            if (confirmed.count === 0) throw new StaleReconciliationCandidate();
          }
          await this.recordEvent(
            tx,
            companyId,
            task.id,
            action === 'REQUEUE' ? 'RETURNED_TO_POOL' : 'ESCALATED_UNASSIGNED',
            null,
            {
              reasons: ineligibilityReasons,
              leadEmployeeId: lead?.employeeId ?? null,
            },
          );
          await tx.auditLog.create({
            data: {
              eventKey: randomUUID(),
              companyId,
              actorId: 'SYSTEM',
              actorType: 'SYSTEM',
              action:
                action === 'REQUEUE'
                  ? 'MACHINE_INSPECTION_TASK_RETURNED_TO_POOL'
                  : 'MACHINE_INSPECTION_TASK_ESCALATED',
              entityType: 'MACHINE_INSPECTION_TASK',
              entityId: task.id,
              statusAfter: action === 'REQUEUE' ? 'OPEN' : 'ESCALATED_UNASSIGNED',
              metadata: { reasons: ineligibilityReasons },
            },
          });
          const oversight = await this.piPdRecipientsInTx(
            tx,
            companyId,
            task.projectId,
            task.siteId,
          );
          await this.emitTask(tx, {
            companyId,
            eventType: 'MACHINE_INSPECTION_ESCALATED',
            taskId: task.id,
            eventKey: `itask:${task.id}:escalated:${task.version + 1}`,
            recipientPrincipalIds: oversight,
            summary: {
              machineId: task.machineId,
              machineCode: '',
              taskId: task.id,
              purpose: task.purpose,
            },
          });
        });
        if (action === 'REQUEUE') requeued += 1;
        else escalated += 1;
      } catch (e) {
        if (e instanceof StaleReconciliationCandidate) continue; // lost race — clean no-op
        errors += 1; // one poisoned row never kills the sweep
      }
    }
    // Persist the walk position: the last examined id becomes the cursor;
    // a wrapped/short batch means the whole keyspace was examined — restart.
    const tail = candidates[candidates.length - 1];
    if (candidates.length > 0 && tail !== undefined) {
      const lastId = tail.id;
      const exhausted = candidates.length < batchSize;
      await this.prisma.machineInspectionSettings.upsert({
        where: { companyId },
        create: { companyId, reconcileCursor: exhausted ? null : lastId },
        update: { reconcileCursor: exhausted ? null : lastId },
      });
    }
    return { requeued, escalated, errors };
  }

  // ------------------------------------------------------------------
  // Initial-receipt backstop — self-healing scan for REGISTERED machines that
  // lack an initial-receipt task (registered before the hook existed, or a
  // hookless registration path). Exactly-once remains structural: the partial
  // unique index makes concurrent workers and retries harmless. Each machine
  // is processed in its OWN transaction — one failure never stalls the scan.
  // Backstop repair scan — NOT a fleet backfill. The scan only recovers
  // demonstrably missed post-rollout triggers: machines created at/after the
  // durable rollout boundary (initialReceiptScanSince). NULL boundary disables
  // the scan entirely — pre-existing fleet machines remain explicitly
  // unassessed until an authorized rollout consciously sets the boundary.
  async reconcileInitialReceipts(
    companyId: string,
    batchSize = 50,
  ): Promise<{ created: number; existing: number; errors: number; scanDisabled: boolean }> {
    const settings = await this.prisma.machineInspectionSettings.findUnique({
      where: { companyId },
      select: { initialReceiptScanSince: true },
    });
    if (settings?.initialReceiptScanSince == null) {
      return { created: 0, existing: 0, errors: 0, scanDisabled: true };
    }
    const machines = await this.prisma.machine.findMany({
      where: {
        companyId,
        status: 'REGISTERED',
        createdAt: { gte: settings.initialReceiptScanSince },
        inspectionTasks: { none: { origin: 'INITIAL_RECEIPT' } },
      },
      select: { id: true, code: true, departmentId: true, siteId: true, projectId: true },
      orderBy: { id: 'asc' },
      take: batchSize,
    });
    let created = 0;
    let existing = 0;
    let errors = 0;
    for (const machine of machines) {
      try {
        const result = await this.prisma.$transaction((tx) =>
          this.triggerInitialReceiptInTx(tx, {
            companyId,
            machine,
            actorPrincipalId: null,
          }),
        );
        if (result.created) created += 1;
        else existing += 1;
      } catch {
        errors += 1;
      }
    }
    return { created, existing, errors, scanDisabled: false };
  }

  // ------------------------------------------------------------------
  // Settings — per-company inspection configuration.
  // ------------------------------------------------------------------
  async getSettings(actor: ActorContext, companyId: string) {
    await this.authorizer.assertPermission(
      actor.actorId,
      PERM_MACHINE_READ,
      companyTarget(companyId),
    );
    return this.prisma.machineInspectionSettings.findUnique({ where: { companyId } });
  }

  async putSettings(
    actor: ActorContext,
    companyId: string,
    input: {
      initialReceiptDepartmentId: string | null;
      initialReceiptRoutingMode?: 'MACHINE_DEPARTMENT' | 'CONFIGURED_DEPARTMENT' | null;
      initialReceiptScanSince?: string | null;
      expectedVersion?: number;
    },
  ) {
    await this.authorizer.assertPermission(
      actor.actorId,
      PERM_MACHINE_MANAGE,
      companyTarget(companyId),
    );
    if (input.initialReceiptDepartmentId !== null) {
      const dept = await this.prisma.department.findFirst({
        where: { id: input.initialReceiptDepartmentId, companyId, status: 'ACTIVE' },
        select: { id: true },
      });
      if (dept === null)
        fail('initialReceiptDepartmentId', 'must reference an ACTIVE department in this company');
    }
    if (
      input.initialReceiptRoutingMode === 'CONFIGURED_DEPARTMENT' &&
      input.initialReceiptDepartmentId === null
    ) {
      fail(
        'initialReceiptRoutingMode',
        'CONFIGURED_DEPARTMENT requires initialReceiptDepartmentId — an explicit policy never references nothing',
      );
    }
    const scanSinceDate =
      input.initialReceiptScanSince !== undefined && input.initialReceiptScanSince !== null
        ? new Date(input.initialReceiptScanSince)
        : null;
    if (
      input.initialReceiptScanSince !== undefined &&
      input.initialReceiptScanSince !== null &&
      Number.isNaN(scanSinceDate?.getTime())
    ) {
      fail('initialReceiptScanSince', 'must be an ISO timestamp — the durable rollout boundary');
    }
    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.machineInspectionSettings.findUnique({ where: { companyId } });
      if (existing === null) {
        const created = await tx.machineInspectionSettings.create({
          data: {
            companyId,
            initialReceiptDepartmentId: input.initialReceiptDepartmentId,
            initialReceiptRoutingMode: input.initialReceiptRoutingMode ?? null,
            initialReceiptScanSince: scanSinceDate,
          },
        });
        await tx.auditLog.create({
          data: auditEntry(actor, {
            action: 'MACHINE_INSPECTION_SETTINGS_CONFIGURED',
            entityType: 'MACHINE_INSPECTION_SETTINGS',
            entityId: created.id,
            companyId,
            metadata: { initialReceiptDepartmentId: input.initialReceiptDepartmentId },
          }) as never,
        });
        return created;
      }
      if (input.expectedVersion !== undefined && input.expectedVersion !== existing.version) {
        throw new MachineryVersionConflictError();
      }
      const updated = await tx.machineInspectionSettings.updateMany({
        where: { companyId, version: existing.version },
        data: {
          initialReceiptDepartmentId: input.initialReceiptDepartmentId,
          initialReceiptRoutingMode: input.initialReceiptRoutingMode ?? null,
          initialReceiptScanSince: scanSinceDate,
          version: { increment: 1 },
        },
      });
      if (updated.count === 0) throw new MachineryVersionConflictError();
      await tx.auditLog.create({
        data: auditEntry(actor, {
          action: 'MACHINE_INSPECTION_SETTINGS_CONFIGURED',
          entityType: 'MACHINE_INSPECTION_SETTINGS',
          entityId: existing.id,
          companyId,
          metadata: { initialReceiptDepartmentId: input.initialReceiptDepartmentId },
        }) as never,
      });
      return tx.machineInspectionSettings.findUnique({ where: { companyId } });
    });
  }
}
