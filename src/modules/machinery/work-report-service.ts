// Machine Work Evidence M6 — pre-work and completion report lifecycle.
//
// Design truths:
//   - One report row per (allocation, kind); drafts mutate freely in
//     draftJson; every submission appends an IMMUTABLE revision with a
//     content hash. Corrections are new revisions — reviewed evidence is
//     never rewritten.
//   - The pinned evidence policy lives on the allocation (pinned at
//     acceptance). Reports copy it at creation; validation is always
//     against the pinned policy, never current settings.
//   - Reported observation time (observedAt) is user input; server truth
//     is serverRecordedAt. They are never conflated.
//   - Meter readings validate against the correct prior baseline: the
//     pre-work baseline when one exists, else the machine's initial
//     readings. A decrease is rejected unless an APPROVED meter reset
//     exception covers it — resets are reviewed exceptions, never silent.
//   - Damage observations with severity CRITICAL enter the existing
//     defect/protective-hold flow ATOMICALLY with the submission.
//   - Unknown is not zero: fuel observations require an explicit method;
//     a missing reading is null, never 0.

import { createHash, randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import type { ActorContext } from '../organization/types.js';
import { auditEntry } from '../organization/service.js';
import {
  AppError,
  DetailedValidationError,
  ForbiddenError,
} from '../../common/errors/app-error.js';
import { MachineryEntityNotFoundError } from './errors.js';
import { fail } from './validation.js';
import { enqueueFuelRecompute } from './fuel/recompute-worker.js';
import {
  validateSubmissionAgainstPolicy,
  FUEL_METHODS,
  type PinnedEvidencePolicy,
} from './evidence-policy.js';
import { findingKeyForDamage } from './inspection/validation.js';
import type { OperatorOperationAccess } from './operator-service.js';

export const OP_WORK_REPORT_VIEW = 'MACHINERY_WORK_REPORT_VIEW';
export const OP_WORK_REPORT_DRAFT = 'MACHINERY_WORK_REPORT_DRAFT';
export const OP_WORK_REPORT_SUBMIT = 'MACHINERY_WORK_REPORT_SUBMIT';

type Tx = Prisma.TransactionClient;

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

function contentHashOf(content: Record<string, unknown>): string {
  return createHash('sha256').update(stableStringify(content)).digest('hex');
}

const MAX_PHOTOS_PER_GROUP = 20;
const MAX_SUPPORTING_DOCS = 25;

// ---------------------------------------------------------------------------
// Payload shapes (validated in routes via TypeBox; re-validated here for
// semantics the schema cannot express).
// ---------------------------------------------------------------------------

export interface PhotoEntry {
  documentId: string;
  caption?: string | undefined;
}

export interface ObservationPayload {
  observedAt?: string | undefined;
  workLocationText?: string | undefined;
  gpsLat?: number | undefined;
  gpsLng?: number | undefined;
  sitePhotos?: PhotoEntry[] | undefined;
  conditionPhotos?: PhotoEntry[] | undefined;
  hourMeterReading?: string | null | undefined;
  hourMeterUnit?: string | undefined;
  hourMeterPhotoDocumentId?: string | null | undefined;
  odometerReading?: string | null | undefined;
  odometerUnit?: string | undefined;
  odometerPhotoDocumentId?: string | null | undefined;
  engineOilObservation?: Record<string, unknown> | null | undefined;
  hydraulicOilObservation?: Record<string, unknown> | null | undefined;
  coolantObservation?: Record<string, unknown> | null | undefined;
  fuelObservation?:
    | { level?: number | undefined; unit?: string | undefined; method?: string | undefined }
    | null
    | undefined;
  damageObservations?:
    | {
        itemKey?: string | undefined;
        severity: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
        description: string;
        immediateAction?: string | undefined;
        photoDocumentIds?: string[] | undefined;
      }[]
    | null
    | undefined;
  // COMPLETION-kind only
  workDescription?: string | undefined;
  completedQuantity?: string | null | undefined;
  completedQuantityUnit?: string | undefined;
  completionState?: 'COMPLETE' | 'PARTIAL' | 'NO_WORK' | undefined;
  issues?: { description: string; unresolved: boolean }[] | null | undefined;
  remarks?: string | undefined;
  supportingDocumentIds?: string[] | undefined;
  contributorEmployeeIds?: string[] | undefined;
}

interface AllocationRow {
  id: string;
  code: string;
  machineId: string;
  siteId: string;
  projectId: string;
  machineryDepartmentId: string;
  requestingDepartmentId: string;
  operatorEmployeeId: string | null;
  workReportRequired: boolean;
  completionReviewStatus: string;
  evidencePolicyPinnedJson: unknown;
  status: string;
  reservedStartAt: Date;
  reservedEndAt: Date;
  workStartedAt: Date | null;
  handoverAt: Date | null;
  version: number;
  headOfficeId: string | null;
  requestId: string | null;
}

const ALLOCATION_SELECT = {
  id: true,
  code: true,
  machineId: true,
  siteId: true,
  projectId: true,
  machineryDepartmentId: true,
  requestingDepartmentId: true,
  operatorEmployeeId: true,
  workReportRequired: true,
  completionReviewStatus: true,
  evidencePolicyPinnedJson: true,
  status: true,
  reservedStartAt: true,
  reservedEndAt: true,
  workStartedAt: true,
  handoverAt: true,
  version: true,
  headOfficeId: true,
  requestId: true,
} satisfies Prisma.MachineAllocationSelect;

/**
 * M7 — scoped-oversight read extension. When provided, a caller whose
 * schedule-view coverage (the shared M1 rule: approved system-role scopes
 * ∪ operation coverage ∩ API scopes) includes the allocation's site may
 * READ reports and revision history. Mutation authority is never touched
 * by this extension; sensitive documents keep their own download guards.
 */
export type SiteOversightCoverage = (
  actor: ActorContext,
  companyId: string,
) => Promise<{ allSites: boolean; siteIds: Set<string> }>;

export class MachineWorkReportService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly ops: OperatorOperationAccess,
    private readonly oversightCoverage?: SiteOversightCoverage,
    /** Company self-approval policy — absent means self-decision is always
     *  denied (fail-closed, identical to an all-off policy). */
    private readonly selfApproval?: import('../policy/self-approval-service.js').SelfApprovalPolicyService,
  ) {}

  private tx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.prisma.$transaction((tx) => fn(tx as Tx));
  }

  private async requireEmployee(actor: ActorContext, companyId: string) {
    const emp = await this.prisma.employee.findFirst({
      where: { companyId, principalId: actor.actorId, status: 'ACTIVE' },
      select: { id: true },
    });
    if (emp === null) {
      throw new ForbiddenError('NOT_AN_EMPLOYEE', 'an active employee record is required');
    }
    return emp;
  }

  private async loadAllocation(companyId: string, allocationId: string): Promise<AllocationRow> {
    const a = await this.prisma.machineAllocation.findFirst({
      where: { id: allocationId, companyId },
      select: ALLOCATION_SELECT,
    });
    if (a === null) throw new MachineryEntityNotFoundError('MACHINE_ALLOCATION');
    return a;
  }

  private async lockMachine(tx: Tx, companyId: string, machineId: string): Promise<void> {
    await tx.$executeRaw`SELECT "id" FROM "Machine" WHERE "id" = ${machineId}::uuid AND "companyId" = ${companyId}::uuid FOR UPDATE`;
  }

  /** Report mutations anchor at the backing machinery department. View
   *  additionally opens to the requesting side (they review the content). */
  private async assertMachineryDeptOp(
    actor: ActorContext,
    companyId: string,
    allocation: AllocationRow,
    opKey: string,
  ): Promise<void> {
    await this.ops.assertOperationAtDepartment(
      actor,
      companyId,
      allocation.machineryDepartmentId,
      opKey,
    );
  }

  private async assertCanView(
    actor: ActorContext,
    companyId: string,
    allocation: AllocationRow,
  ): Promise<void> {
    const emp = await this.prisma.employee.findFirst({
      where: { companyId, principalId: actor.actorId },
      select: { id: true },
    });
    if (emp === null) throw new ForbiddenError('NOT_AN_EMPLOYEE', 'an employee record is required');
    const [machOps, reqOps] = await Promise.all([
      this.ops.effectiveOperationsAtDepartment(companyId, emp.id, allocation.machineryDepartmentId),
      this.ops.effectiveOperationsAtDepartment(
        companyId,
        emp.id,
        allocation.requestingDepartmentId,
      ),
    ]);
    const requester =
      allocation.requestId !== null
        ? await this.prisma.machineRequest.findFirst({
            where: { id: allocation.requestId, companyId },
            select: { requesterPrincipalId: true },
          })
        : null;
    const isRequester = requester?.requesterPrincipalId === actor.actorId;
    let authorized =
      isRequester ||
      machOps.includes(OP_WORK_REPORT_VIEW) ||
      reqOps.includes(OP_WORK_REPORT_VIEW) ||
      reqOps.includes('MACHINERY_COMPLETION_REVIEW');
    if (!authorized) {
      // An ACTIVE review delegate/replacement on this allocation must be
      // able to read the evidence they are appointed to decide on — the
      // grant is the read authority; decision authority additionally
      // requires the live operation at decision time.
      const grant = await this.prisma.machineCompletionReviewDelegate.findFirst({
        where: {
          companyId,
          allocationId: allocation.id,
          delegateEmployeeId: emp.id,
          status: 'ACTIVE',
        },
        select: { id: true },
      });
      authorized = grant !== null;
    }
    if (!authorized && this.oversightCoverage !== undefined) {
      // M7 — scoped oversight read: PI/PD or machinery staff whose
      // schedule-view coverage includes the allocation's site may open
      // past work reports and revision history. Coverage is re-resolved
      // on every read — a revoked scope closes access immediately.
      const coverage = await this.oversightCoverage(actor, companyId);
      authorized = coverage.allSites || coverage.siteIds.has(allocation.siteId);
    }
    if (!authorized) {
      throw new ForbiddenError(
        'OPERATION_NOT_ASSIGNED',
        'work-report read requires the view operation at the machinery or requesting department',
      );
    }
  }

  // ------------------------------------------------------------------
  // Evidence document validation — same scope-cover rule as M4 custody
  // evidence, plus content-type must be image for photos.
  // ------------------------------------------------------------------

  private async validatePhotoDocs(
    tx: Tx,
    companyId: string,
    siteId: string,
    entries: PhotoEntry[],
    field: string,
  ): Promise<void> {
    if (entries.length > MAX_PHOTOS_PER_GROUP) {
      fail(field, `at most ${MAX_PHOTOS_PER_GROUP} photos per group`);
    }
    const ids = entries.map((e) => e.documentId);
    const site = await tx.site.findFirst({
      where: { id: siteId, companyId },
      select: { id: true, projectId: true, project: { select: { headOfficeId: true } } },
    });
    if (site === null) throw new MachineryEntityNotFoundError('SITE');
    const docs = await tx.document.findMany({
      where: { companyId, id: { in: ids } },
      select: {
        id: true,
        status: true,
        scopeType: true,
        headOfficeId: true,
        projectId: true,
        siteId: true,
        contentType: true,
      },
    });
    const byId = new Map(docs.map((d) => [d.id, d]));
    const problems: string[] = [];
    const seen = new Set<string>();
    for (const entry of entries) {
      if (seen.has(entry.documentId)) {
        problems.push(`${entry.documentId}: duplicate photo reference`);
        continue;
      }
      seen.add(entry.documentId);
      const d = byId.get(entry.documentId);
      if (d === undefined) {
        problems.push(`${entry.documentId}: unknown document`);
        continue;
      }
      if (d.status !== 'AVAILABLE') {
        problems.push(`${entry.documentId}: not available for linking (${d.status})`);
        continue;
      }
      if (d.contentType !== null && !d.contentType.startsWith('image/')) {
        problems.push(`${entry.documentId}: not an image (${d.contentType})`);
        continue;
      }
      const covers =
        d.scopeType === 'COMPANY' ||
        (d.scopeType === 'SITE' && d.siteId === site.id) ||
        (d.scopeType === 'PROJECT' && d.projectId === site.projectId) ||
        (d.scopeType === 'HEAD_OFFICE' && d.headOfficeId === site.project.headOfficeId);
      if (!covers)
        problems.push(`${entry.documentId}: document scope does not cover the allocation site`);
    }
    if (problems.length > 0) fail(field, problems.join('; '));
  }

  private async validateSupportingDocs(
    tx: Tx,
    companyId: string,
    siteId: string,
    documentIds: string[],
  ): Promise<void> {
    if (documentIds.length > MAX_SUPPORTING_DOCS) {
      fail('supportingDocumentIds', `at most ${MAX_SUPPORTING_DOCS} supporting documents`);
    }
    const site = await tx.site.findFirst({
      where: { id: siteId, companyId },
      select: { id: true, projectId: true, project: { select: { headOfficeId: true } } },
    });
    if (site === null) throw new MachineryEntityNotFoundError('SITE');
    const docs = await tx.document.findMany({
      where: { companyId, id: { in: documentIds } },
      select: {
        id: true,
        status: true,
        scopeType: true,
        headOfficeId: true,
        projectId: true,
        siteId: true,
      },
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
    if (problems.length > 0) fail('supportingDocumentIds', problems.join('; '));
  }

  // ------------------------------------------------------------------
  // Payload semantic validation — shared by draft and submit. Submit
  // additionally enforces the pinned policy minimums.
  // ------------------------------------------------------------------

  private validatePayloadSemantics(
    kind: 'PRE_WORK' | 'COMPLETION',
    payload: ObservationPayload,
  ): void {
    if (payload.gpsLat !== undefined && (payload.gpsLat < -90 || payload.gpsLat > 90)) {
      fail('gpsLat', 'must be between -90 and 90');
    }
    if (payload.gpsLng !== undefined && (payload.gpsLng < -180 || payload.gpsLng > 180)) {
      fail('gpsLng', 'must be between -180 and 180');
    }
    if ((payload.gpsLat === undefined) !== (payload.gpsLng === undefined)) {
      fail('gpsLat', 'gpsLat and gpsLng must be provided together');
    }
    if (payload.observedAt !== undefined) {
      const t = new Date(payload.observedAt);
      if (Number.isNaN(t.getTime())) fail('observedAt', 'must be a valid timestamp');
      if (t.getTime() > Date.now() + 60_000) fail('observedAt', 'cannot be in the future');
    }
    for (const [field, value] of [
      ['hourMeterReading', payload.hourMeterReading],
      ['odometerReading', payload.odometerReading],
    ] as const) {
      if (value !== undefined && value !== null) {
        if (!/^\d+(\.\d+)?$/.test(value)) fail(field, 'must be a non-negative decimal string');
      }
    }
    if (
      payload.hourMeterReading !== undefined &&
      payload.hourMeterReading !== null &&
      payload.hourMeterUnit === undefined
    ) {
      fail('hourMeterUnit', 'a unit is required with the reading');
    }
    if (
      payload.odometerReading !== undefined &&
      payload.odometerReading !== null &&
      payload.odometerUnit === undefined
    ) {
      fail('odometerUnit', 'a unit is required with the reading');
    }
    if (payload.fuelObservation !== undefined && payload.fuelObservation !== null) {
      const f = payload.fuelObservation;
      if (typeof f.method !== 'string' || !(FUEL_METHODS as readonly string[]).includes(f.method)) {
        fail(
          'fuelObservation.method',
          `must be one of ${FUEL_METHODS.join('|')} — unknown is not zero and a visual estimate is never litres`,
        );
      }
      if (f.level !== undefined && (typeof f.level !== 'number' || f.level < 0)) {
        fail('fuelObservation.level', 'must be a non-negative number in the declared unit');
      }
      if (f.method === 'VISUAL_PERCENT' && f.level !== undefined && f.level > 100) {
        fail('fuelObservation.level', 'a visual percentage cannot exceed 100');
      }
    }
    if (kind === 'PRE_WORK') {
      if (payload.completionState !== undefined)
        fail('completionState', 'belongs to completion reports only');
      if (payload.workDescription !== undefined)
        fail('workDescription', 'belongs to completion reports only');
    }
    if (
      kind === 'COMPLETION' &&
      payload.completionState !== undefined &&
      payload.completionState === 'NO_WORK'
    ) {
      if (payload.remarks === undefined || payload.remarks.trim().length < 10) {
        fail(
          'remarks',
          'a no-work return requires documented remarks of at least 10 characters explaining why no work was performed',
        );
      }
    }
    if (payload.completedQuantity !== undefined && payload.completedQuantity !== null) {
      if (!/^\d+(\.\d+)?$/.test(payload.completedQuantity)) {
        fail('completedQuantity', 'must be a non-negative decimal string');
      }
      if (
        payload.completedQuantityUnit === undefined ||
        payload.completedQuantityUnit.trim().length === 0
      ) {
        fail('completedQuantityUnit', 'a unit is required with the quantity');
      }
    }
    if (payload.damageObservations !== undefined && payload.damageObservations !== null) {
      for (const d of payload.damageObservations) {
        if (d.description.trim().length < 10) {
          fail(
            'damageObservations',
            'each damage observation requires a description of at least 10 characters',
          );
        }
      }
    }
  }

  // ------------------------------------------------------------------
  // Draft create/update
  // ------------------------------------------------------------------

  /** Create the report row or update its draft. The report row is created
   *  on first draft with the pinned policy copied from the allocation.
   *  PRE_WORK reports may be drafted from acceptance onward; COMPLETION
   *  reports may be drafted once work has started (or for a NO_WORK return
   *  after handover). Server-derived fields (company/machine/allocation/
   *  operator) come from the allocation row, never the client. */
  async upsertDraft(
    actor: ActorContext,
    companyId: string,
    allocationId: string,
    kind: 'PRE_WORK' | 'COMPLETION',
    payload: ObservationPayload,
  ) {
    await this.requireEmployee(actor, companyId);
    const a0 = await this.loadAllocation(companyId, allocationId);
    await this.assertMachineryDeptOp(actor, companyId, a0, OP_WORK_REPORT_DRAFT);
    if (!a0.workReportRequired) {
      throw new AppError(
        409,
        'WORK_REPORT_NOT_REQUIRED',
        'this allocation has no pinned work-evidence policy — reports are not enabled for it',
      );
    }
    this.validatePayloadSemantics(kind, payload);
    if (kind === 'PRE_WORK' && a0.status !== 'RESERVED' && a0.status !== 'HANDED_OVER') {
      throw new AppError(
        409,
        'PRE_WORK_DRAFT_TOO_LATE',
        'pre-work evidence must be drafted before work starts',
      );
    }
    // Same handover-truth rule as submission — drafting completion
    // evidence stays possible after physical return confirmation (either
    // ordering is legitimate).
    if (kind === 'COMPLETION' && a0.handoverAt === null) {
      throw new AppError(
        409,
        'COMPLETION_DRAFT_TOO_EARLY',
        'completion evidence requires the machine to have been handed over',
      );
    }
    return this.tx(async (tx) => {
      await this.lockMachine(tx, companyId, a0.machineId);
      const existing = await tx.machineAllocationWorkReport.findFirst({
        where: { companyId, allocationId, kind },
        select: { id: true, status: true, version: true, draftJson: true },
      });
      if (existing !== null && existing.status !== 'DRAFT') {
        // A submitted report can still receive a NEW draft when the review
        // returned it for correction — the draft becomes the next revision.
        if (existing.status === 'SUBMITTED') {
          const reviewState = await tx.machineAllocation.findFirst({
            where: { id: allocationId, companyId },
            select: { completionReviewStatus: true },
          });
          if (reviewState?.completionReviewStatus !== 'RETURNED') {
            throw new AppError(
              409,
              'REPORT_ALREADY_SUBMITTED',
              'the report is submitted — corrections require a review return first',
            );
          }
        }
      }
      // Validate referenced documents even for drafts — linking a document
      // the actor cannot use must fail early, not at submission.
      const sitePhotos = payload.sitePhotos ?? [];
      const conditionPhotos = payload.conditionPhotos ?? [];
      if (sitePhotos.length > 0)
        await this.validatePhotoDocs(tx, companyId, a0.siteId, sitePhotos, 'sitePhotos');
      if (conditionPhotos.length > 0)
        await this.validatePhotoDocs(tx, companyId, a0.siteId, conditionPhotos, 'conditionPhotos');
      if (payload.supportingDocumentIds !== undefined && payload.supportingDocumentIds.length > 0) {
        await this.validateSupportingDocs(tx, companyId, a0.siteId, payload.supportingDocumentIds);
      }
      const now = new Date();
      if (existing === null) {
        const id = randomUUID();
        await tx.machineAllocationWorkReport.create({
          data: {
            id,
            companyId,
            allocationId,
            machineId: a0.machineId,
            kind,
            status: 'DRAFT',
            draftJson: payload as never,
            pinnedPolicyJson: a0.evidencePolicyPinnedJson as never,
            createdByPrincipalId: actor.actorId,
          },
        });
        await tx.auditLog.create({
          data: auditEntry(actor, {
            companyId,
            action: 'MACHINE_WORK_REPORT_DRAFT_CREATED',
            entityType: 'MACHINE_WORK_REPORT',
            entityId: id,
            statusAfter: 'DRAFT',
            metadata: { allocationId, allocationCode: a0.code, kind },
          }) as never,
        });
        return { reportId: id, kind, status: 'DRAFT', updatedAt: now.toISOString() };
      }
      await tx.machineAllocationWorkReport.updateMany({
        where: { id: existing.id, companyId },
        data: { draftJson: payload as never, version: { increment: 1 } },
      });
      return { reportId: existing.id, kind, status: 'DRAFT', updatedAt: now.toISOString() };
    });
  }

  // ------------------------------------------------------------------
  // Submission — the immutable revision append
  // ------------------------------------------------------------------

  async submit(
    actor: ActorContext,
    companyId: string,
    allocationId: string,
    kind: 'PRE_WORK' | 'COMPLETION',
    input: ObservationPayload & { idempotencyKey: string },
  ) {
    const emp = await this.requireEmployee(actor, companyId);
    const a0 = await this.loadAllocation(companyId, allocationId);
    await this.assertMachineryDeptOp(actor, companyId, a0, OP_WORK_REPORT_SUBMIT);
    if (!a0.workReportRequired) {
      throw new AppError(
        409,
        'WORK_REPORT_NOT_REQUIRED',
        'this allocation has no pinned work-evidence policy — reports are not enabled for it',
      );
    }
    this.validatePayloadSemantics(kind, input);
    if (kind === 'PRE_WORK' && a0.status !== 'RESERVED' && a0.status !== 'HANDED_OVER') {
      throw new AppError(
        409,
        'PRE_WORK_TOO_LATE',
        'pre-work evidence must be submitted before work starts',
      );
    }
    // Completion evidence keys on the physical handover truth, not the
    // allocation status — reports and return confirmation may legitimately
    // happen in EITHER order, so a machine already back in machinery
    // custody (status COMPLETED) must still accept its completion report.
    // The review-lifecycle guard inside the transaction is the final word
    // on whether further submissions are accepted at all.
    if (kind === 'COMPLETION' && a0.handoverAt === null) {
      throw new AppError(
        409,
        'COMPLETION_TOO_EARLY',
        'completion evidence requires the machine to have been handed over',
      );
    }
    try {
      return await this.tx(async (tx) => {
        await this.lockMachine(tx, companyId, a0.machineId);
        // Idempotent replay: the durable receipt is the submission event
        // carrying this exact command key — recognized even after later
        // submissions appended newer revisions (M4 receipt semantics).
        const priorKey = `wreport-submit:${kind}:${input.idempotencyKey}`;
        const fingerprint = contentHashOf({
          action: priorKey,
          input: stripTransport(input as unknown as Record<string, unknown>),
        });
        const priorEvents = await tx.machineAllocationEvent.findMany({
          where: {
            companyId,
            allocationId,
            action:
              kind === 'PRE_WORK' ? 'PRE_WORK_REPORT_SUBMITTED' : 'COMPLETION_REPORT_SUBMITTED',
          },
          select: { payloadJson: true },
          take: 50,
        });
        for (const evt of priorEvents) {
          const p = evt.payloadJson as {
            commandKey?: string;
            commandFingerprint?: string;
            revision?: number;
            reportId?: string;
          } | null;
          if (p?.commandKey !== priorKey) continue;
          if (p.commandFingerprint !== fingerprint) {
            throw new AppError(
              409,
              'MACHINERY_IDEMPOTENCY_CONFLICT',
              'idempotency key was already used with a different payload',
            );
          }
          return { reportId: p.reportId, revision: p.revision, contentHash: null, replayed: true };
        }

        // --- document validation ---------------------------------------
        const sitePhotos = input.sitePhotos ?? [];
        const conditionPhotos = input.conditionPhotos ?? [];
        await this.validatePhotoDocs(tx, companyId, a0.siteId, sitePhotos, 'sitePhotos');
        await this.validatePhotoDocs(tx, companyId, a0.siteId, conditionPhotos, 'conditionPhotos');
        if (
          input.hourMeterPhotoDocumentId !== undefined &&
          input.hourMeterPhotoDocumentId !== null
        ) {
          await this.validatePhotoDocs(
            tx,
            companyId,
            a0.siteId,
            [{ documentId: input.hourMeterPhotoDocumentId }],
            'hourMeterPhotoDocumentId',
          );
        }
        if (input.odometerPhotoDocumentId !== undefined && input.odometerPhotoDocumentId !== null) {
          await this.validatePhotoDocs(
            tx,
            companyId,
            a0.siteId,
            [{ documentId: input.odometerPhotoDocumentId }],
            'odometerPhotoDocumentId',
          );
        }
        if (input.supportingDocumentIds !== undefined && input.supportingDocumentIds.length > 0) {
          await this.validateSupportingDocs(tx, companyId, a0.siteId, input.supportingDocumentIds);
        }

        // --- pinned-policy minimums ------------------------------------
        const policy = a0.evidencePolicyPinnedJson as PinnedEvidencePolicy | null;
        if (policy === null) {
          throw new AppError(
            409,
            'EVIDENCE_POLICY_MISSING',
            'the allocation has no pinned evidence policy — fail closed',
          );
        }
        const section = kind === 'PRE_WORK' ? policy.preWork : policy.completion;
        const problems = validateSubmissionAgainstPolicy(
          section,
          {
            sitePhotos: sitePhotos,
            conditionPhotos: conditionPhotos,
            hourMeterReading: input.hourMeterReading ?? null,
            hourMeterPhotoDocumentId: input.hourMeterPhotoDocumentId ?? null,
            odometerReading: input.odometerReading ?? null,
            odometerPhotoDocumentId: input.odometerPhotoDocumentId ?? null,
            engineOilObservation: input.engineOilObservation ?? null,
            hydraulicOilObservation: input.hydraulicOilObservation ?? null,
            coolantObservation: input.coolantObservation ?? null,
            fuelObservation: input.fuelObservation ?? null,
            workDescription: input.workDescription ?? null,
          },
          { kind, noWork: input.completionState === 'NO_WORK' },
        );
        if (problems.length > 0) {
          throw new DetailedValidationError(
            'EVIDENCE_POLICY_INCOMPLETE',
            `mandatory evidence is missing: ${problems.join('; ')}`,
            { problems },
            422,
          );
        }

        // --- meter validation against the correct baseline --------------
        if (kind === 'COMPLETION') {
          await this.validateMetersAgainstBaseline(tx, companyId, a0, input);
        }

        // --- contributors: self + explicit list, validated as active -----
        const contributorIds = new Set<string>([emp.id]);
        for (const c of input.contributorEmployeeIds ?? []) contributorIds.add(c);
        if (contributorIds.size > 1) {
          const active = await tx.employee.count({
            where: { companyId, id: { in: [...contributorIds] }, status: 'ACTIVE' },
          });
          if (active !== contributorIds.size) {
            fail(
              'contributorEmployeeIds',
              'every contributor must be an active employee of the company',
            );
          }
        }

        // --- the immutable revision -------------------------------------
        const report = await tx.machineAllocationWorkReport.findFirst({
          where: { companyId, allocationId, kind },
          select: { id: true, currentRevision: true, status: true },
        });
        const reportId = report?.id ?? randomUUID();
        const nextRevision = (report?.currentRevision ?? 0) + 1;
        const now = new Date();
        const revisionContent = {
          observedAt: input.observedAt ?? null,
          workLocationText: input.workLocationText ?? null,
          gpsLat: input.gpsLat ?? null,
          gpsLng: input.gpsLng ?? null,
          sitePhotos: sitePhotos,
          conditionPhotos: conditionPhotos,
          hourMeterReading: input.hourMeterReading ?? null,
          hourMeterUnit: input.hourMeterUnit ?? null,
          hourMeterPhotoDocumentId: input.hourMeterPhotoDocumentId ?? null,
          odometerReading: input.odometerReading ?? null,
          odometerUnit: input.odometerUnit ?? null,
          odometerPhotoDocumentId: input.odometerPhotoDocumentId ?? null,
          engineOilObservation: input.engineOilObservation ?? null,
          hydraulicOilObservation: input.hydraulicOilObservation ?? null,
          coolantObservation: input.coolantObservation ?? null,
          fuelObservation: input.fuelObservation ?? null,
          damageObservations: input.damageObservations ?? null,
          workDescription: input.workDescription ?? null,
          completedQuantity: input.completedQuantity ?? null,
          completedQuantityUnit: input.completedQuantityUnit ?? null,
          completionState: input.completionState ?? null,
          issues: input.issues ?? null,
          remarks: input.remarks ?? null,
          supportingDocumentIds: input.supportingDocumentIds ?? [],
          contributorEmployeeIds: [...contributorIds].sort(),
        };
        const hash = contentHashOf({
          kind,
          allocationId,
          revision: nextRevision,
          ...revisionContent,
        });
        if (report === null) {
          await tx.machineAllocationWorkReport.create({
            data: {
              id: reportId,
              companyId,
              allocationId,
              machineId: a0.machineId,
              kind,
              status: 'SUBMITTED',
              currentRevision: 1,
              pinnedPolicyJson: a0.evidencePolicyPinnedJson as never,
              submittedByEmployeeId: emp.id,
              createdByPrincipalId: actor.actorId,
              draftJson: Prisma.DbNull,
            },
          });
        } else {
          await tx.machineAllocationWorkReport.updateMany({
            where: { id: reportId, companyId },
            data: {
              status: 'SUBMITTED',
              currentRevision: nextRevision,
              submittedByEmployeeId: emp.id,
              draftJson: Prisma.DbNull,
              version: { increment: 1 },
            },
          });
        }
        const revisionId = randomUUID();
        await tx.machineAllocationWorkReportRevision.create({
          data: {
            id: revisionId,
            companyId,
            reportId,
            revision: nextRevision,
            observedAt: input.observedAt !== undefined ? new Date(input.observedAt) : null,
            serverRecordedAt: now,
            submittedByEmployeeId: emp.id,
            submittedByPrincipalId: actor.actorId,
            contributorEmployeeIds: [...contributorIds],
            workLocationText: input.workLocationText ?? null,
            gpsLat: input.gpsLat ?? null,
            gpsLng: input.gpsLng ?? null,
            sitePhotosJson: sitePhotos as never,
            conditionPhotosJson: conditionPhotos as never,
            hourMeterReading: input.hourMeterReading ?? null,
            hourMeterUnit: input.hourMeterUnit ?? null,
            hourMeterPhotoDocumentId: input.hourMeterPhotoDocumentId ?? null,
            odometerReading: input.odometerReading ?? null,
            odometerUnit: input.odometerUnit ?? null,
            odometerPhotoDocumentId: input.odometerPhotoDocumentId ?? null,
            engineOilObservationJson: (input.engineOilObservation ?? Prisma.DbNull) as never,
            hydraulicOilObservationJson: (input.hydraulicOilObservation ?? Prisma.DbNull) as never,
            coolantObservationJson: (input.coolantObservation ?? Prisma.DbNull) as never,
            fuelObservationJson: (input.fuelObservation ?? Prisma.DbNull) as never,
            damageObservationsJson: (input.damageObservations ?? Prisma.DbNull) as never,
            workDescription: input.workDescription ?? null,
            completedQuantity: input.completedQuantity ?? null,
            completedQuantityUnit: input.completedQuantityUnit ?? null,
            completionState: input.completionState ?? null,
            issuesJson: (input.issues ?? Prisma.DbNull) as never,
            remarks: input.remarks ?? null,
            supportingDocumentIds: input.supportingDocumentIds ?? [],
            contentHash: hash,
            createdAt: now,
          },
        });

        // Hour-meter evidence inside a computed fuel-consumption window
        // changes the hours input — durable recompute intent, same tx.
        if (input.hourMeterReading !== undefined && input.hourMeterReading !== null) {
          await enqueueFuelRecompute(
            tx,
            companyId,
            a0.machineId,
            input.observedAt !== undefined ? new Date(input.observedAt) : now,
          );
        }

        // --- damage → defect/hold atomically -----------------------------
        const damageIds: string[] = [];
        let protectiveHoldCreated = false;
        if (input.damageObservations !== undefined && input.damageObservations !== null) {
          const machine = await tx.machine.findFirstOrThrow({
            where: { id: a0.machineId, companyId },
            select: { id: true, code: true, siteId: true, projectId: true, departmentId: true },
          });
          for (const damage of input.damageObservations) {
            const result = await this.recordReportDamage(
              tx,
              actor,
              companyId,
              machine,
              damage,
              emp.id,
            );
            damageIds.push(result.id);
            protectiveHoldCreated = protectiveHoldCreated || result.holdCreated;
          }
        }

        // --- allocation review-state transition (COMPLETION only) --------
        if (kind === 'COMPLETION') {
          const updated = await tx.machineAllocation.updateMany({
            where: {
              id: allocationId,
              companyId,
              completionReviewStatus: { in: ['NONE', 'PENDING_REVIEW', 'RETURNED', 'DISPUTED'] },
            },
            data: { completionReviewStatus: 'PENDING_REVIEW', version: { increment: 1 } },
          });
          if (updated.count === 0) {
            throw new AppError(
              409,
              'REVIEW_ALREADY_CLOSED',
              'the completion review is already closed — further submissions are not accepted',
            );
          }
        }

        // --- event + audit + notification --------------------------------
        const action =
          kind === 'PRE_WORK' ? 'PRE_WORK_REPORT_SUBMITTED' : 'COMPLETION_REPORT_SUBMITTED';
        await tx.machineAllocationEvent.create({
          data: {
            companyId,
            allocationId,
            headOfficeId: a0.headOfficeId,
            actorPrincipalId: actor.actorId,
            action,
            fromStatus: a0.status,
            toStatus: a0.status,
            payloadJson: {
              commandKey: priorKey,
              commandFingerprint: fingerprint,
              reportId,
              revision: nextRevision,
              contentHash: hash,
              kind,
              damageReportIds: damageIds,
              protectiveHoldCreated,
            } as never,
          },
        });
        await tx.auditLog.create({
          data: auditEntry(actor, {
            companyId,
            action: `MACHINE_${kind}_REPORT_SUBMITTED`,
            entityType: 'MACHINE_WORK_REPORT',
            entityId: reportId,
            statusAfter: 'SUBMITTED',
            metadata: {
              allocationId,
              allocationCode: a0.code,
              revision: nextRevision,
              contentHash: hash,
            },
          }) as never,
        });
        await this.emitOutbox(tx, {
          companyId,
          eventType:
            kind === 'PRE_WORK'
              ? 'MACHINE_PRE_WORK_REPORT_SUBMITTED'
              : 'MACHINE_COMPLETION_REPORT_SUBMITTED',
          aggregateType: 'MACHINE_ALLOCATION',
          aggregateId: allocationId,
          eventKey: `malloc:${allocationId}:${kind.toLowerCase()}-submit:${nextRevision}`,
          recipientPrincipalIds: await this.reportAudience(tx, companyId, a0, actor.actorId, kind),
          summary: {
            allocationId,
            allocationCode: a0.code,
            machineId: a0.machineId,
            siteId: a0.siteId,
            revision: String(nextRevision),
            appPath: `/machinery-allocations/${allocationId}`,
          },
        });
        return {
          reportId,
          revision: nextRevision,
          contentHash: hash,
          protectiveHoldCreated,
          replayed: false,
        };
      });
    } catch (e) {
      if (e instanceof AppError) throw e;
      throw e instanceof Error ? e : new AppError(500, 'MACHINERY_ERROR', String(e));
    }
  }

  // ------------------------------------------------------------------
  // Meter validation — completion ending readings against baselines
  // ------------------------------------------------------------------

  /** The correct prior baseline: the pre-work submitted revision when one
   *  exists, else the machine's initial readings. A decrease requires an
   *  APPROVED reset exception whose new baseline is ≤ the ending reading —
   *  otherwise the reading is physically impossible and rejected. */
  private async validateMetersAgainstBaseline(
    tx: Tx,
    companyId: string,
    a0: AllocationRow,
    input: ObservationPayload,
  ): Promise<void> {
    const preWorkReport = await tx.machineAllocationWorkReport.findFirst({
      where: { companyId, allocationId: a0.id, kind: 'PRE_WORK' },
      select: { id: true, currentRevision: true },
    });
    let hourBaseline: number | null = null;
    let odoBaseline: number | null = null;
    if (preWorkReport !== null) {
      const preRevision = await tx.machineAllocationWorkReportRevision.findFirst({
        where: { companyId, reportId: preWorkReport.id, revision: preWorkReport.currentRevision },
        select: { hourMeterReading: true, odometerReading: true },
      });
      hourBaseline =
        preRevision?.hourMeterReading === null || preRevision?.hourMeterReading === undefined
          ? null
          : Number(preRevision.hourMeterReading);
      odoBaseline =
        preRevision?.odometerReading === null || preRevision?.odometerReading === undefined
          ? null
          : Number(preRevision.odometerReading);
    }
    if (hourBaseline === null || odoBaseline === null) {
      const machine = await tx.machine.findFirstOrThrow({
        where: { id: a0.machineId, companyId },
        select: { initialHourMeterReading: true, initialOdometerReading: true },
      });
      if (hourBaseline === null && machine.initialHourMeterReading !== null) {
        hourBaseline = Number(machine.initialHourMeterReading);
      }
      if (odoBaseline === null && machine.initialOdometerReading !== null) {
        odoBaseline = Number(machine.initialOdometerReading);
      }
    }
    const problems: string[] = [];
    for (const spec of [
      {
        label: 'hourMeterReading' as const,
        meterType: 'HOUR_METER' as const,
        baseline: hourBaseline,
        reading:
          input.hourMeterReading !== undefined && input.hourMeterReading !== null
            ? Number(input.hourMeterReading)
            : null,
      },
      {
        label: 'odometerReading' as const,
        meterType: 'ODOMETER' as const,
        baseline: odoBaseline,
        reading:
          input.odometerReading !== undefined && input.odometerReading !== null
            ? Number(input.odometerReading)
            : null,
      },
    ]) {
      if (spec.reading === null || spec.baseline === null) continue;
      if (spec.reading >= spec.baseline) continue;
      // Decrease — legitimate only through an APPROVED reset exception
      // whose new baseline does not exceed the ending reading.
      const exception = await tx.machineMeterResetException.findFirst({
        where: {
          companyId,
          machineId: a0.machineId,
          meterType: spec.meterType,
          status: 'APPROVED',
          newBaselineReading: { lte: spec.reading },
        },
        orderBy: { decidedAt: 'desc' },
        select: { id: true, newBaselineReading: true },
      });
      if (exception === null) {
        problems.push(
          `${spec.label}: ${spec.reading} is below the prior baseline ${spec.baseline} — a decreasing reading requires a separately reviewed meter reset/replacement exception`,
        );
      }
    }
    if (problems.length > 0) {
      throw new DetailedValidationError(
        'METER_DECREASE_REQUIRES_EXCEPTION',
        problems.join('; '),
        { problems },
        409,
      );
    }
  }

  /** Damage recorded with a report submission — mirrors the M4 return
   *  path: the defect IS the durable record; CRITICAL persists the
   *  provisional protective hold inside the same transaction. */
  private async recordReportDamage(
    tx: Tx,
    actor: ActorContext,
    companyId: string,
    machine: { id: string; code: string; siteId: string; projectId: string; departmentId: string },
    damage: {
      itemKey?: string | undefined;
      severity: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
      description: string;
      immediateAction?: string | undefined;
      photoDocumentIds?: string[] | undefined;
    },
    employeeId: string,
  ): Promise<{ id: string; holdCreated: boolean }> {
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
        photoDocumentIds: damage.photoDocumentIds ?? [],
        observedAt: null,
        serverRecordedAt: now,
        reportedByEmployeeId: employeeId,
        reportedByPrincipalId: actor.actorId,
        idempotencyKey: `workreport-damage:${randomUUID()}`,
      },
    });
    await tx.auditLog.create({
      data: auditEntry(actor, {
        companyId,
        action: 'MACHINE_DAMAGE_REPORTED',
        entityType: 'MACHINE_DAMAGE_REPORT',
        entityId: defect.id,
        statusAfter: 'OPEN',
        metadata: { machineId: machine.id, severity: damage.severity, source: 'WORK_REPORT' },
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
            reason: `automatic protective hold — critical damage in work report: ${damage.description.trim().slice(0, 200)}`,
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
            metadata: {
              machineId: machine.id,
              findingKey,
              source: 'AUTOMATIC_CRITICAL_FINDING',
              provisional: true,
            },
          }) as never,
        });
      } catch (e) {
        if ((e as { code?: string }).code !== 'P2002') throw e;
        holdCreated = true;
      }
    }
    return { id: defect.id, holdCreated };
  }

  // ------------------------------------------------------------------
  // Reads
  // ------------------------------------------------------------------

  /** Report detail with revision history. Safe projection: document
   *  references only — never storage paths. */
  async get(
    actor: ActorContext,
    companyId: string,
    allocationId: string,
    kind: 'PRE_WORK' | 'COMPLETION',
  ) {
    await this.requireEmployee(actor, companyId);
    const a0 = await this.loadAllocation(companyId, allocationId);
    await this.assertCanView(actor, companyId, a0);
    const report = await this.prisma.machineAllocationWorkReport.findFirst({
      where: { companyId, allocationId, kind },
      select: {
        id: true,
        status: true,
        currentRevision: true,
        draftJson: true,
        pinnedPolicyJson: true,
        submittedByEmployeeId: true,
        createdAt: true,
        updatedAt: true,
      },
    });
    if (report === null) return { report: null };
    const revisions = await this.prisma.machineAllocationWorkReportRevision.findMany({
      where: { companyId, reportId: report.id },
      orderBy: { revision: 'asc' },
      select: {
        revision: true,
        contentHash: true,
        observedAt: true,
        serverRecordedAt: true,
        submittedByEmployeeId: true,
        contributorEmployeeIds: true,
        workLocationText: true,
        gpsLat: true,
        gpsLng: true,
        sitePhotosJson: true,
        conditionPhotosJson: true,
        hourMeterReading: true,
        hourMeterUnit: true,
        hourMeterPhotoDocumentId: true,
        odometerReading: true,
        odometerUnit: true,
        odometerPhotoDocumentId: true,
        engineOilObservationJson: true,
        hydraulicOilObservationJson: true,
        coolantObservationJson: true,
        fuelObservationJson: true,
        damageObservationsJson: true,
        workDescription: true,
        completedQuantity: true,
        completedQuantityUnit: true,
        completionState: true,
        issuesJson: true,
        remarks: true,
        supportingDocumentIds: true,
        createdAt: true,
      },
    });
    return {
      report: {
        id: report.id,
        allocationId,
        machineId: a0.machineId,
        kind,
        status: report.status,
        currentRevision: report.currentRevision,
        pinnedPolicy: report.pinnedPolicyJson,
        draft: report.draftJson,
        submittedByEmployeeId: report.submittedByEmployeeId,
        createdAt: report.createdAt.toISOString(),
        updatedAt: report.updatedAt.toISOString(),
        revisions: revisions.map((r) => this.revisionSummary(r)),
      },
    };
  }

  private revisionSummary(r: {
    revision: number;
    contentHash: string;
    observedAt: Date | null;
    serverRecordedAt: Date;
    submittedByEmployeeId: string;
    contributorEmployeeIds: string[];
    workLocationText: string | null;
    gpsLat: unknown;
    gpsLng: unknown;
    sitePhotosJson: unknown;
    conditionPhotosJson: unknown;
    hourMeterReading: unknown;
    hourMeterUnit: string | null;
    hourMeterPhotoDocumentId: string | null;
    odometerReading: unknown;
    odometerUnit: string | null;
    odometerPhotoDocumentId: string | null;
    engineOilObservationJson: unknown;
    hydraulicOilObservationJson: unknown;
    coolantObservationJson: unknown;
    fuelObservationJson: unknown;
    damageObservationsJson: unknown;
    workDescription: string | null;
    completedQuantity: unknown;
    completedQuantityUnit: string | null;
    completionState: string | null;
    issuesJson: unknown;
    remarks: string | null;
    supportingDocumentIds: string[];
    createdAt: Date;
  }) {
    return {
      revision: r.revision,
      contentHash: r.contentHash,
      observedAt: r.observedAt?.toISOString() ?? null,
      serverRecordedAt: r.serverRecordedAt.toISOString(),
      submittedByEmployeeId: r.submittedByEmployeeId,
      contributorEmployeeIds: r.contributorEmployeeIds,
      workLocationText: r.workLocationText,
      gpsLat: r.gpsLat === null ? null : Number(r.gpsLat),
      gpsLng: r.gpsLng === null ? null : Number(r.gpsLng),
      sitePhotos: r.sitePhotosJson,
      conditionPhotos: r.conditionPhotosJson,
      hourMeterReading:
        r.hourMeterReading === null
          ? null
          : (r.hourMeterReading as { toString(): string }).toString(),
      hourMeterUnit: r.hourMeterUnit,
      hourMeterPhotoDocumentId: r.hourMeterPhotoDocumentId,
      odometerReading:
        r.odometerReading === null
          ? null
          : (r.odometerReading as { toString(): string }).toString(),
      odometerUnit: r.odometerUnit,
      odometerPhotoDocumentId: r.odometerPhotoDocumentId,
      engineOilObservation: r.engineOilObservationJson,
      hydraulicOilObservation: r.hydraulicOilObservationJson,
      coolantObservation: r.coolantObservationJson,
      fuelObservation: r.fuelObservationJson,
      damageObservations: r.damageObservationsJson,
      workDescription: r.workDescription,
      completedQuantity:
        r.completedQuantity === null
          ? null
          : (r.completedQuantity as { toString(): string }).toString(),
      completedQuantityUnit: r.completedQuantityUnit,
      completionState: r.completionState,
      issues: r.issuesJson,
      remarks: r.remarks,
      supportingDocumentIds: r.supportingDocumentIds,
      createdAt: r.createdAt.toISOString(),
    };
  }

  // ------------------------------------------------------------------
  // /start gate support + review helpers consumed by other services
  // ------------------------------------------------------------------

  /** True when a SUBMITTED pre-work report exists for the allocation.
   *  Called inside the /start transaction under the machine lock. */
  async hasSubmittedPreWorkReport(
    tx: Tx,
    companyId: string,
    allocationId: string,
  ): Promise<boolean> {
    const row = await tx.machineAllocationWorkReport.findFirst({
      where: { companyId, allocationId, kind: 'PRE_WORK', status: 'SUBMITTED' },
      select: { id: true },
    });
    return row !== null;
  }

  /** Notification audience: machinery dept members with the view op plus
   *  — for COMPLETION submissions — the current authorized reviewer set.
   *  Computed inside the dispatch transaction so committed authority
   *  changes are respected. */
  private async reportAudience(
    tx: Tx,
    companyId: string,
    a0: AllocationRow,
    actorId: string,
    kind: 'PRE_WORK' | 'COMPLETION',
  ): Promise<string[]> {
    const now = new Date();
    const members = await tx.departmentMembership.findMany({
      where: {
        companyId,
        departmentId: a0.machineryDepartmentId,
        startedAt: { lte: now },
        OR: [{ endedAt: null }, { endedAt: { gt: now } }],
      },
      select: { employee: { select: { id: true, principalId: true, status: true } } },
    });
    const out: string[] = [];
    for (const m of members) {
      if (m.employee.status !== 'ACTIVE' || m.employee.principalId === null) continue;
      if (m.employee.principalId === actorId) continue;
      const ops = await this.ops.effectiveOperationsAtDepartment(
        companyId,
        m.employee.id,
        a0.machineryDepartmentId,
      );
      if (ops.includes(OP_WORK_REPORT_VIEW)) out.push(m.employee.principalId);
    }
    if (kind === 'COMPLETION' && a0.requestId !== null) {
      const req = await tx.machineRequest.findFirst({
        where: { id: a0.requestId, companyId },
        select: { requesterPrincipalId: true, responsibleEmployeeId: true },
      });
      if (req !== null && req.requesterPrincipalId !== actorId) {
        out.push(req.requesterPrincipalId);
      }
      // The review audience follows everyone who can currently act:
      // the responsible employee and ACTIVE delegates/replacements —
      // a submitted report must reach its deciders, not just the
      // original requester (who may have departed).
      const reviewerEmpIds = new Set<string>();
      if (req?.responsibleEmployeeId != null) reviewerEmpIds.add(req.responsibleEmployeeId);
      const grants = await tx.machineCompletionReviewDelegate.findMany({
        where: { companyId, allocationId: a0.id, status: 'ACTIVE' },
        select: { delegateEmployeeId: true },
      });
      for (const g of grants) reviewerEmpIds.add(g.delegateEmployeeId);
      if (reviewerEmpIds.size > 0) {
        const reviewerEmps = await tx.employee.findMany({
          where: { companyId, id: { in: [...reviewerEmpIds] }, status: 'ACTIVE' },
          select: { principalId: true },
        });
        for (const e of reviewerEmps) {
          if (e.principalId !== null && e.principalId !== actorId) out.push(e.principalId);
        }
      }
    }
    return [...new Set(out)];
  }

  private async emitOutbox(
    tx: Tx,
    data: {
      companyId: string;
      eventType: string;
      aggregateType: string;
      aggregateId: string;
      eventKey: string;
      recipientPrincipalIds: string[];
      summary: Record<string, string>;
    },
  ): Promise<void> {
    if (data.recipientPrincipalIds.length === 0) return;
    try {
      await tx.outboxEvent.create({
        data: {
          companyId: data.companyId,
          eventType: data.eventType,
          aggregateType: data.aggregateType,
          aggregateId: data.aggregateId,
          eventKey: data.eventKey,
          payload: {
            recipientPrincipalIds: data.recipientPrincipalIds,
            summary: data.summary,
          } as never,
        },
      });
    } catch (e) {
      if ((e as { code?: string }).code !== 'P2002') throw e;
    }
  }

  // ------------------------------------------------------------------
  // Meter reset exceptions — propose/decide with separate authorities
  // ------------------------------------------------------------------

  async proposeMeterReset(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    input: {
      meterType: 'HOUR_METER' | 'ODOMETER';
      reason: string;
      newBaselineReading: string;
      evidenceDocumentIds?: string[] | undefined;
    },
  ) {
    await this.requireEmployee(actor, companyId);
    if (input.reason.trim().length < 10) fail('reason', 'at least 10 characters are required');
    if (!/^\d+(\.\d+)?$/.test(input.newBaselineReading)) {
      fail('newBaselineReading', 'must be a non-negative decimal string');
    }
    const machine = await this.prisma.machine.findFirst({
      where: { id: machineId, companyId },
      select: { id: true, departmentId: true },
    });
    if (machine === null) throw new MachineryEntityNotFoundError('MACHINE');
    await this.ops.assertOperationAtDepartment(
      actor,
      companyId,
      machine.departmentId,
      'MACHINERY_METER_CORRECTION_REQUEST',
    );
    return this.tx(async (tx) => {
      if (input.evidenceDocumentIds !== undefined && input.evidenceDocumentIds.length > 0) {
        const machineRow = await tx.machine.findFirstOrThrow({
          where: { id: machineId, companyId },
          select: { siteId: true },
        });
        await this.validateSupportingDocs(
          tx,
          companyId,
          machineRow.siteId,
          input.evidenceDocumentIds,
        );
      }
      const id = randomUUID();
      const now = new Date();
      await tx.machineMeterResetException.create({
        data: {
          id,
          companyId,
          machineId,
          meterType: input.meterType,
          reason: input.reason.trim(),
          newBaselineReading: input.newBaselineReading,
          evidenceDocumentIds: input.evidenceDocumentIds ?? [],
          status: 'PENDING',
          proposedByPrincipalId: actor.actorId,
          proposedAt: now,
        },
      });
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_METER_RESET_PROPOSED',
          entityType: 'MACHINE_METER_RESET_EXCEPTION',
          entityId: id,
          statusAfter: 'PENDING',
          metadata: {
            machineId,
            meterType: input.meterType,
            newBaselineReading: input.newBaselineReading,
          },
        }) as never,
      });
      return { exceptionId: id, status: 'PENDING' };
    });
  }

  async decideMeterReset(
    actor: ActorContext,
    companyId: string,
    exceptionId: string,
    input: { decision: 'APPROVED' | 'REJECTED'; notes: string },
  ) {
    await this.requireEmployee(actor, companyId);
    if (input.notes.trim().length < 5)
      fail('notes', 'decision notes of at least 5 characters are required');
    return this.tx(async (tx) => {
      const existing = await tx.machineMeterResetException.findFirst({
        where: { id: exceptionId, companyId },
        select: { id: true, machineId: true, status: true, proposedByPrincipalId: true },
      });
      if (existing === null)
        throw new MachineryEntityNotFoundError('MACHINE_METER_RESET_EXCEPTION');
      const machine = await tx.machine.findFirstOrThrow({
        where: { id: existing.machineId, companyId },
        select: { departmentId: true, siteId: true, projectId: true },
      });
      await this.ops.assertOperationAtDepartment(
        actor,
        companyId,
        machine.departmentId,
        'MACHINERY_METER_CORRECTION_APPROVE',
      );
      let meterSelfGrant: import('../policy/self-approval-service.js').SelfApprovalGrant | null =
        null;
      if (existing.proposedByPrincipalId === actor.actorId) {
        const err = new ForbiddenError(
          'SELF_DECISION_DENIED',
          'the proposer cannot decide their own meter reset exception',
        );
        if (this.selfApproval === undefined) throw err;
        meterSelfGrant = await this.selfApproval.enforceSelfApproval(
          tx,
          actor,
          companyId,
          'MACHINERY_BOOKING',
          { projectId: machine.projectId, siteId: machine.siteId },
          err,
        );
      }
      if (existing.status !== 'PENDING') {
        throw new AppError(
          409,
          'METER_RESET_ALREADY_DECIDED',
          `the exception is already ${existing.status}`,
        );
      }
      const now = new Date();
      const updated = await tx.machineMeterResetException.updateMany({
        where: { id: exceptionId, companyId, status: 'PENDING' },
        data: {
          status: input.decision,
          decidedByPrincipalId: actor.actorId,
          decidedAt: now,
          decisionNotes: input.notes.trim(),
        },
      });
      if (updated.count === 0) {
        throw new AppError(
          409,
          'METER_RESET_ALREADY_DECIDED',
          'the exception was decided concurrently',
        );
      }
      if (input.decision === 'APPROVED') {
        // An approved reset splits every consumption window containing the
        // decision time — durable recompute intent, same tx as the decision.
        await enqueueFuelRecompute(tx, companyId, existing.machineId, now);
      }
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: `MACHINE_METER_RESET_${input.decision}`,
          entityType: 'MACHINE_METER_RESET_EXCEPTION',
          entityId: exceptionId,
          statusBefore: 'PENDING',
          statusAfter: input.decision,
          metadata: {
            machineId: existing.machineId,
            notes: input.notes.trim(),
            ...(meterSelfGrant !== null && this.selfApproval !== undefined
              ? this.selfApproval.auditEnrichment(meterSelfGrant, existing.proposedByPrincipalId)
              : {}),
          },
        }) as never,
      });
      return { exceptionId, status: input.decision, decidedAt: now.toISOString() };
    });
  }
}

/** Strip transport metadata — fingerprints cover the business payload only. */
function stripTransport(input: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...input };
  delete copy.idempotencyKey;
  delete copy.expectedVersion;
  return copy;
}
