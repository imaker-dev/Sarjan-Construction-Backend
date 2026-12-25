// Machine Health B3 — external examination evidence, controlled hold
// release, return-to-service authorization, maintenance episodes, derived
// operational readiness, expiry monitoring, and consolidated machine
// health history.
//
// Binding rules implemented here (accepted Phase B plan §5/§7):
//   * Uploading is NEVER verification — only VERIFIED, non-expired,
//     machine-matching, non-superseded examinations count as clearance.
//   * Verifier is always distinct from submitter; verification binds the
//     exact submitted evidence version (content hash) and revalidates
//     document availability at decision time.
//   * No statutory intervals are invented: validity comes from what the
//     examiner stated, or from explicit company-policy configuration —
//     never hard-coded law.
//   * Repair completion and passing inspections are EVIDENCE INPUT ONLY —
//     nothing ever releases a hold automatically.
//   * Closing a garage placement never clears a hold or authorizes
//     operation; closing a maintenance episode likewise.
//   * Every decision snapshots its exact inputs; readiness is DERIVED
//     LIVE, never stored — later evidence expiry or new holds degrade it
//     honestly without any mutation of historical decisions.

import type { Prisma, PrismaClient } from '@prisma/client';
import { createHash } from 'node:crypto';
import type { ActorContext } from '../../organization/types.js';
import { auditEntry } from '../../organization/service.js';
import { ForbiddenError } from '../../../common/errors/app-error.js';
import type { ScopeTarget } from '../../access-control/service.js';
import {
  MachineryConflictError,
  MachineryEntityNotFoundError,
  MachineryValidationError,
} from '../errors.js';
import { canonicalJson } from '../health/content-binding.js';

type Tx = Prisma.TransactionClient;

const PERM_MACHINE_READ = 'MACHINERY_MACHINE_READ';
const PERM_MACHINE_MANAGE = 'MACHINERY_MACHINE_MANAGE';
const OP_EXAM_RECORD = 'MACHINERY_EXTERNAL_EXAM_RECORD';
const OP_EXAM_VERIFY = 'MACHINERY_EXTERNAL_EXAM_VERIFY';
const OP_HOLD_RELEASE = 'MACHINERY_SAFETY_HOLD_RELEASE';
const OP_RTS_AUTHORIZE = 'MACHINERY_RETURN_TO_SERVICE_AUTHORIZE';
const OP_INSPECTION_ASSIGN = 'MACHINERY_INSPECTION_ASSIGN';
const OP_RECTIFICATION_SUBMIT = 'MACHINERY_DEFECT_RECTIFICATION_SUBMIT';
const OP_INSPECTION_VIEW = 'MACHINERY_INSPECTION_VIEW';

export const EXAM_RESULTS = ['PASS', 'PASS_WITH_CONDITIONS', 'FAIL', 'LIMITED'] as const;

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

function fail(field: string, message: string): never {
  throw new MachineryValidationError(field, message);
}

export interface ClearanceAuthorizer {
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

export type ClearanceOpAssert = (
  actor: ActorContext,
  companyId: string,
  departmentId: string,
  operationKey: string,
) => Promise<void>;

/** Canonical evidence-binding hash — the exact submitted evidence version
 *  a verification decision binds. ANY later change to evidence content
 *  produces a different hash and stale decisions are detectable forever. */
export function examinationContentHash(exam: {
  examinationType: string;
  agencyName: string;
  examinerName: string;
  examinerQualification: string | null;
  examinerAccreditation: string | null;
  qualificationDocumentIds: string[];
  reportNumber: string;
  certificateNumber: string | null;
  examinationAt: Date;
  nextDueAt: Date | null;
  expiryAt: Date | null;
  examinationScope: string | null;
  referencedStandard: string | null;
  result: string;
  limitations: string | null;
  defectsSummary: string | null;
  requiredFollowUp: string | null;
  documentIds: string[];
  attachmentDescription: string | null;
}): string {
  const canonical = canonicalJson({
    examinationType: exam.examinationType,
    agencyName: exam.agencyName,
    examinerName: exam.examinerName,
    examinerQualification: exam.examinerQualification,
    examinerAccreditation: exam.examinerAccreditation,
    qualificationDocumentIds: [...exam.qualificationDocumentIds].sort(),
    reportNumber: exam.reportNumber,
    certificateNumber: exam.certificateNumber,
    examinationAt: exam.examinationAt.toISOString(),
    nextDueAt: exam.nextDueAt?.toISOString() ?? null,
    expiryAt: exam.expiryAt?.toISOString() ?? null,
    examinationScope: exam.examinationScope,
    referencedStandard: exam.referencedStandard,
    result: exam.result,
    limitations: exam.limitations,
    defectsSummary: exam.defectsSummary,
    requiredFollowUp: exam.requiredFollowUp,
    documentIds: [...exam.documentIds].sort(),
    attachmentDescription: exam.attachmentDescription,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export class MachineClearanceService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly authorizer: ClearanceAuthorizer,
    private readonly assertOperation: ClearanceOpAssert,
  ) {}

  // ------------------------------------------------------------------
  // Shared authorization — identical two-layer rule to the inspection
  // service: API permission at the machine's site plus the operation key
  // at the machine's BACKING MACHINERY department. PI/PD leadership scope
  // never bypasses the operation layer; an inspection assignment grants
  // no authority here.
  // ------------------------------------------------------------------
  private async machineOr404(companyId: string, machineId: string) {
    const machine = await this.prisma.machine.findFirst({
      where: { id: machineId, companyId },
      select: {
        id: true,
        code: true,
        departmentId: true,
        siteId: true,
        projectId: true,
        categoryId: true,
        status: true,
        registerState: true,
      },
    });
    if (machine === null) throw new MachineryEntityNotFoundError('MACHINE');
    return machine;
  }

  private async enforce(
    actor: ActorContext,
    companyId: string,
    machine: { departmentId: string; siteId: string },
    operationKey: string,
    apiPermission: string,
  ): Promise<void> {
    const companyWide = await this.authorizer.hasPermission(
      actor.actorId,
      apiPermission,
      companyTarget(companyId),
    );
    if (!companyWide) {
      await this.authorizer.assertPermission(
        actor.actorId,
        apiPermission,
        siteTarget(companyId, machine.siteId),
      );
      await this.assertOperation(actor, companyId, machine.departmentId, operationKey);
    }
  }

  private async enforceRead(
    actor: ActorContext,
    companyId: string,
    machine: { departmentId: string; siteId: string },
  ): Promise<void> {
    await this.enforce(actor, companyId, machine, OP_INSPECTION_VIEW, PERM_MACHINE_READ);
  }

  /** Documents referenced as evidence must exist in-company and be
   *  AVAILABLE — quarantined/uploading/rejected scans are never evidence. */
  private async assertDocumentsAvailable(
    companyId: string,
    documentIds: string[],
    field: string,
  ): Promise<void> {
    for (const id of documentIds) {
      const doc = await this.prisma.document.findFirst({
        where: { id, companyId },
        select: { status: true },
      });
      if (doc === null) fail(field, `document ${id} does not exist in this company`);
      if (doc.status !== 'AVAILABLE') {
        fail(field, `document ${id} is ${doc.status} — only AVAILABLE documents may be evidence`);
      }
    }
  }

  // ==================================================================
  // EXAMINATION REQUIREMENTS — company examination policy. Nothing here
  // invents statutory intervals: types are company-defined keys, blocking
  // is a company choice, and the optional default validity is an explicit
  // company-policy value applied ONLY when the examiner stated none.
  // ==================================================================

  async createExaminationRequirement(
    actor: ActorContext,
    companyId: string,
    input: {
      idempotencyKey: string;
      examinationType: string;
      categoryId?: string | undefined;
      blockingForReadiness: boolean;
      defaultValidityMonths?: number | undefined;
    },
  ) {
    await this.assertAnyScope(actor.actorId, PERM_MACHINE_MANAGE, companyId);
    if (input.examinationType.trim().length < 2) {
      fail('examinationType', 'examination type key is mandatory');
    }
    if (
      input.defaultValidityMonths !== undefined &&
      (!Number.isInteger(input.defaultValidityMonths) ||
        input.defaultValidityMonths < 1 ||
        input.defaultValidityMonths > 240)
    ) {
      fail('defaultValidityMonths', 'company-policy validity must be an integer of 1-240 months');
    }
    if (input.categoryId !== undefined) {
      const cat = await this.prisma.machineryCategory.findFirst({
        where: { id: input.categoryId, companyId },
        select: { id: true },
      });
      if (cat === null) throw new MachineryEntityNotFoundError('CATEGORY');
    }
    const existing = await this.prisma.machineExaminationRequirement.findFirst({
      where: { companyId, idempotencyKey: input.idempotencyKey },
    });
    if (existing !== null) return { requirement: existing, idempotent: true };
    const requirement = await this.prisma.machineExaminationRequirement.create({
      data: {
        companyId,
        examinationType: input.examinationType.trim(),
        categoryId: input.categoryId ?? null,
        blockingForReadiness: input.blockingForReadiness,
        defaultValidityMonths: input.defaultValidityMonths ?? null,
        idempotencyKey: input.idempotencyKey,
      },
    });
    await this.prisma.auditLog.create({
      data: auditEntry(actor, {
        companyId,
        action: 'MACHINE_EXAMINATION_REQUIREMENT_CREATED',
        entityType: 'MACHINE_EXAMINATION_REQUIREMENT',
        entityId: requirement.id,
        statusAfter: 'ACTIVE',
        metadata: {
          examinationType: requirement.examinationType,
          blockingForReadiness: requirement.blockingForReadiness,
        },
      }) as never,
    });
    return { requirement, idempotent: false };
  }

  private async assertAnyScope(principalId: string, key: string, companyId: string): Promise<void> {
    if (typeof this.authorizer.resolveReadableScopes === 'function') {
      const scopes = await this.authorizer.resolveReadableScopes(principalId, key, companyId);
      if (
        scopes !== null &&
        (scopes.companyWide ||
          scopes.headOfficeIds.length > 0 ||
          scopes.projectIds.length > 0 ||
          scopes.siteIds.length > 0)
      ) {
        return;
      }
      throw new ForbiddenError('ACCESS_DENIED', 'Insufficient permission for this scope');
    }
    await this.authorizer.assertPermission(principalId, key, companyTarget(companyId));
  }

  async listExaminationRequirements(actor: ActorContext, companyId: string) {
    await this.assertAnyScope(actor.actorId, PERM_MACHINE_READ, companyId);
    const requirements = await this.prisma.machineExaminationRequirement.findMany({
      where: { companyId },
      orderBy: [{ examinationType: 'asc' }, { id: 'asc' }],
    });
    return { requirements };
  }

  /** Deactivation is forward-looking truth: existing verified examinations
   *  are untouched; the requirement simply stops applying to readiness
   *  evaluation from the deactivation instant. History is never rewritten. */
  async deactivateExaminationRequirement(
    actor: ActorContext,
    companyId: string,
    requirementId: string,
  ) {
    await this.assertAnyScope(actor.actorId, PERM_MACHINE_MANAGE, companyId);
    const updated = await this.prisma.machineExaminationRequirement.updateMany({
      where: { id: requirementId, companyId, status: 'ACTIVE' },
      data: { status: 'RETIRED' },
    });
    if (updated.count === 0) {
      const row = await this.prisma.machineExaminationRequirement.findFirst({
        where: { id: requirementId, companyId },
        select: { id: true },
      });
      if (row === null) throw new MachineryEntityNotFoundError('EXAMINATION_REQUIREMENT');
      throw new MachineryConflictError('requirement is already RETIRED');
    }
    await this.prisma.auditLog.create({
      data: auditEntry(actor, {
        companyId,
        action: 'MACHINE_EXAMINATION_REQUIREMENT_DEACTIVATED',
        entityType: 'MACHINE_EXAMINATION_REQUIREMENT',
        entityId: requirementId,
        statusBefore: 'ACTIVE',
        statusAfter: 'RETIRED',
      }) as never,
    });
    return { requirementId, status: 'RETIRED' };
  }

  // ==================================================================
  // EXTERNAL EXAMINATIONS
  // ==================================================================

  async submitExamination(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    input: {
      idempotencyKey: string;
      examinationType: string;
      agencyName: string;
      examinerName: string;
      examinerQualification?: string | undefined;
      examinerAccreditation?: string | undefined;
      qualificationDocumentIds?: string[] | undefined;
      reportNumber: string;
      certificateNumber?: string | undefined;
      examinationAt: string;
      nextDueAt?: string | undefined;
      expiryAt?: string | undefined;
      examinationScope?: string | undefined;
      referencedStandard?: string | undefined;
      result: string;
      limitations?: string | undefined;
      defectsSummary?: string | undefined;
      requiredFollowUp?: string | undefined;
      documentIds?: string[] | undefined;
      attachmentDescription?: string | undefined;
      supersedesExaminationId?: string | undefined;
    },
  ) {
    const machine = await this.machineOr404(companyId, machineId);
    await this.enforce(actor, companyId, machine, OP_EXAM_RECORD, PERM_MACHINE_MANAGE);

    // Idempotent replay — same key, same machine: return the existing row.
    const existing = await this.prisma.machineExternalExamination.findFirst({
      where: { companyId, idempotencyKey: input.idempotencyKey },
    });
    if (existing !== null) {
      if (existing.machineId !== machineId) {
        throw new MachineryConflictError(
          'idempotency key was already used for a different machine — keys are unique per company',
        );
      }
      return { examination: existing, idempotent: true };
    }

    if (!EXAM_RESULTS.includes(input.result as never)) {
      fail('result', `result must be one of ${EXAM_RESULTS.join('|')}`);
    }
    if (input.agencyName.trim().length < 2)
      fail('agencyName', 'examining agency identity is mandatory');
    if (input.examinerName.trim().length < 2)
      fail(
        'examinerName',
        'examiner identity is mandatory — an internal signature is never an external examination',
      );
    if (input.reportNumber.trim().length < 2)
      fail('reportNumber', 'report/certificate number is mandatory');
    const examinationAt = new Date(input.examinationAt);
    if (Number.isNaN(examinationAt.getTime())) fail('examinationAt', 'invalid examination date');
    const nextDueAt = input.nextDueAt !== undefined ? new Date(input.nextDueAt) : null;
    const expiryAt = input.expiryAt !== undefined ? new Date(input.expiryAt) : null;
    if (nextDueAt !== null && Number.isNaN(nextDueAt.getTime())) fail('nextDueAt', 'invalid date');
    if (expiryAt !== null && Number.isNaN(expiryAt.getTime())) fail('expiryAt', 'invalid date');

    const documentIds = input.documentIds ?? [];
    const qualificationDocumentIds = input.qualificationDocumentIds ?? [];
    await this.assertDocumentsAvailable(companyId, documentIds, 'documentIds');
    await this.assertDocumentsAvailable(
      companyId,
      qualificationDocumentIds,
      'qualificationDocumentIds',
    );

    // Replacement chain — the superseded row must belong to the SAME
    // machine (enforced structurally by the composite FK as well).
    if (input.supersedesExaminationId !== undefined) {
      const superseded = await this.prisma.machineExternalExamination.findFirst({
        where: { id: input.supersedesExaminationId, companyId },
        select: { machineId: true },
      });
      if (superseded === null) throw new MachineryEntityNotFoundError('EXTERNAL_EXAMINATION');
      if (superseded.machineId !== machineId) {
        fail(
          'supersedesExaminationId',
          'a replacement can only supersede an examination of the same machine',
        );
      }
    }

    const now = new Date();
    const examination = await this.prisma.machineExternalExamination.create({
      data: {
        companyId,
        machineId,
        siteId: machine.siteId,
        projectId: machine.projectId,
        attachmentDescription: input.attachmentDescription ?? null,
        examinationType: input.examinationType,
        agencyName: input.agencyName.trim(),
        examinerName: input.examinerName.trim(),
        examinerQualification: input.examinerQualification ?? null,
        examinerAccreditation: input.examinerAccreditation ?? null,
        qualificationDocumentIds,
        reportNumber: input.reportNumber.trim(),
        certificateNumber: input.certificateNumber ?? null,
        examinationAt,
        nextDueAt,
        expiryAt,
        examinationScope: input.examinationScope ?? null,
        referencedStandard: input.referencedStandard ?? null,
        result: input.result,
        limitations: input.limitations ?? null,
        defectsSummary: input.defectsSummary ?? null,
        requiredFollowUp: input.requiredFollowUp ?? null,
        documentIds,
        submittedByPrincipalId: actor.actorId,
        submittedAt: now,
        supersedesExaminationId: input.supersedesExaminationId ?? null,
        idempotencyKey: input.idempotencyKey,
      },
    });
    await this.prisma.auditLog.create({
      data: auditEntry(actor, {
        companyId,
        action: 'MACHINE_EXTERNAL_EXAM_SUBMITTED',
        entityType: 'MACHINE_EXTERNAL_EXAMINATION',
        entityId: examination.id,
        statusAfter: 'UNVERIFIED',
        metadata: {
          machineId,
          examinationType: input.examinationType,
          reportNumber: input.reportNumber,
        },
      }) as never,
    });
    return { examination, idempotent: false };
  }

  /** Independent verification/rejection. Hard rules: verifier ≠ submitter;
   *  the decision binds the exact submitted evidence version by content
   *  hash; evidence availability is revalidated at decision time; only
   *  UNVERIFIED rows can be decided — a rejected examination is corrected
   *  by a REPLACEMENT (supersedes chain), never by editing history. */
  async verifyExamination(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    examinationId: string,
    input: { decision: 'VERIFIED' | 'REJECTED'; notes: string },
  ) {
    const machine = await this.machineOr404(companyId, machineId);
    await this.enforce(actor, companyId, machine, OP_EXAM_VERIFY, PERM_MACHINE_MANAGE);
    if (input.notes.trim().length < 10) {
      fail('notes', 'verification/rejection notes are mandatory (at least 10 characters)');
    }

    return this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<
        { id: string; verificationStatus: string; submittedByPrincipalId: string }[]
      >`
        SELECT "id", "verificationStatus", "submittedByPrincipalId"
        FROM "MachineExternalExamination"
        WHERE "id" = ${examinationId}::uuid AND "companyId" = ${companyId}::uuid
        FOR UPDATE`;
      if (locked[0] === undefined) throw new MachineryEntityNotFoundError('EXTERNAL_EXAMINATION');
      const exam = await tx.machineExternalExamination.findFirstOrThrow({
        where: { id: examinationId, companyId },
      });
      if (exam.machineId !== machineId)
        throw new MachineryEntityNotFoundError('EXTERNAL_EXAMINATION');
      if (exam.submittedByPrincipalId === actor.actorId) {
        throw new MachineryConflictError(
          'SELF_VERIFICATION_PROHIBITED — the verifier must be independent of the submitter',
        );
      }
      if (exam.verificationStatus !== 'UNVERIFIED') {
        throw new MachineryConflictError(
          `examination is already ${exam.verificationStatus} — decisions are final; corrections use the replacement chain`,
        );
      }
      // Revalidate evidence availability AT DECISION TIME — a document
      // quarantined or rejected since submission invalidates the evidence.
      for (const id of [...exam.documentIds, ...exam.qualificationDocumentIds]) {
        const doc = await tx.document.findFirst({
          where: { id, companyId },
          select: { status: true },
        });
        if (doc?.status !== 'AVAILABLE') {
          throw new MachineryConflictError(
            `EVIDENCE_UNAVAILABLE — document ${id} is no longer AVAILABLE; the examination cannot be verified against missing evidence`,
          );
        }
      }
      const contentHash = examinationContentHash(exam);
      const now = new Date();
      // Immutable review row + conditional examination transition — one
      // transaction, one truth.
      await tx.machineExternalExaminationReview.create({
        data: {
          companyId,
          examinationId,
          decision: input.decision,
          notes: input.notes.trim(),
          contentHash,
          reviewerPrincipalId: actor.actorId,
          reviewedAt: now,
        },
      });
      const updated = await tx.machineExternalExamination.updateMany({
        where: { id: examinationId, companyId, verificationStatus: 'UNVERIFIED' },
        data: {
          verificationStatus: input.decision,
          verifiedByPrincipalId: actor.actorId,
          verifiedAt: now,
          verificationNotes: input.notes.trim(),
          verificationContentHash: contentHash,
          version: { increment: 1 },
        },
      });
      if (updated.count === 0) {
        throw new MachineryConflictError('verification transitioned concurrently — re-read state');
      }
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: `MACHINE_EXTERNAL_EXAM_${input.decision}`,
          entityType: 'MACHINE_EXTERNAL_EXAMINATION',
          entityId: examinationId,
          statusBefore: 'UNVERIFIED',
          statusAfter: input.decision,
          metadata: { machineId, contentHash },
        }) as never,
      });
      return {
        examinationId,
        decision: input.decision,
        contentHash,
        reviewedAt: now.toISOString(),
      };
    });
  }

  async listExaminations(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    filter: { cursor?: string | undefined; limit?: number | undefined },
  ) {
    const machine = await this.machineOr404(companyId, machineId);
    await this.enforceRead(actor, companyId, machine);
    const limit = Math.min(Math.max(filter.limit ?? 25, 1), 100);
    const rows = await this.prisma.machineExternalExamination.findMany({
      where: {
        companyId,
        machineId,
        ...(filter.cursor !== undefined ? { id: { gt: filter.cursor } } : {}),
      },
      orderBy: { id: 'asc' },
      take: limit + 1,
      include: {
        reviews: {
          orderBy: { reviewedAt: 'asc' },
          select: {
            id: true,
            decision: true,
            notes: true,
            contentHash: true,
            reviewerPrincipalId: true,
            reviewedAt: true,
          },
        },
      },
    });
    const page = rows.slice(0, limit);
    return {
      examinations: page,
      nextCursor: rows.length > limit ? (page[page.length - 1]?.id ?? null) : null,
    };
  }

  // ==================================================================
  // READINESS — DERIVED LIVE, never stored. Evaluate every domain;
  // missing configuration surfaces as explicit configuration gaps, never
  // as silent passes. States: READY | READY_WITH_ADVISORY | NOT_READY |
  // UNKNOWN_CONFIGURATION_GAP.
  // ==================================================================

  /** The examination-requirement resolution for a machine: ACTIVE rows
   *  whose category/type scope covers the machine. Null category/type on a
   *  requirement means "all" — the most specific rows win per type. */
  private async applicableExamRequirements(companyId: string, machine: { categoryId: string }) {
    return this.prisma.machineExaminationRequirement.findMany({
      where: {
        companyId,
        status: 'ACTIVE',
        OR: [{ categoryId: null }, { categoryId: machine.categoryId }],
      },
    });
  }

  /** Examination currency evaluation for one machine — shared by readiness,
   *  hold-release gates, and the RTS gate so every decision evaluates the
   *  SAME truth. Returns blockers/advisories/gaps with explicit codes. */
  private async evaluateExaminationDomain(
    companyId: string,
    machine: { id: string; categoryId: string },
    now: Date,
    tx?: Tx,
  ) {
    const db = tx ?? this.prisma;
    const requirements = await db.machineExaminationRequirement.findMany({
      where: {
        companyId,
        status: 'ACTIVE',
        OR: [{ categoryId: null }, { categoryId: machine.categoryId }],
      },
    });
    const blockers: { code: string; detail: string }[] = [];
    const advisories: { code: string; detail: string }[] = [];
    const configurationGaps: { code: string; detail: string }[] = [];

    // Lifting-capable categories (company-configured descriptor flag) MUST
    // have examination policy — its absence is an explicit unresolved gap,
    // never a silent pass and never an invented interval.
    const category = await db.machineryCategory.findFirst({
      where: { id: machine.categoryId, companyId },
      select: { descriptor: true, key: true },
    });
    const lifting =
      (category?.descriptor as { liftingEquipment?: boolean } | undefined)?.liftingEquipment ===
      true;
    if (requirements.length === 0) {
      if (lifting) {
        configurationGaps.push({
          code: 'EXAMINATION_POLICY_MISSING',
          detail: `category '${category?.key ?? machine.categoryId}' is lifting-capable but no ACTIVE examination requirement covers it — company examination policy is unconfigured`,
        });
      }
      return {
        blockers,
        advisories,
        configurationGaps,
        requirements,
        satisfiedTypes: [] as string[],
      };
    }

    // Verified, machine-matching, non-superseded examinations — the ONLY
    // rows that can satisfy anything.
    const verified = await db.machineExternalExamination.findMany({
      where: { companyId, machineId: machine.id, verificationStatus: 'VERIFIED' },
    });
    const supersededIds = new Set(
      (
        await db.machineExternalExamination.findMany({
          where: { companyId, machineId: machine.id, supersedesExaminationId: { not: null } },
          select: { supersedesExaminationId: true },
        })
      ).flatMap((r) => (r.supersedesExaminationId === null ? [] : [r.supersedesExaminationId])),
    );
    const live = verified.filter((e) => !supersededIds.has(e.id));
    const satisfiedTypes: string[] = [];

    for (const req of requirements) {
      const matching = live.filter((e) => e.examinationType === req.examinationType);
      if (matching.length === 0) {
        if (req.blockingForReadiness) {
          blockers.push({
            code: 'EXTERNAL_EXAMINATION_MISSING',
            detail: `no VERIFIED examination of type '${req.examinationType}' exists for this machine`,
          });
        } else {
          advisories.push({
            code: 'EXTERNAL_EXAMINATION_MISSING_ADVISORY',
            detail: `no VERIFIED examination of type '${req.examinationType}' (non-blocking requirement)`,
          });
        }
        continue;
      }
      // Validity: what the examiner stated (expiryAt/nextDueAt), or the
      // explicit company-policy default validity — never invented law.
      let anyValid = false;
      let anyIndeterminate = false;
      for (const exam of matching) {
        let validUntil: Date | null = exam.expiryAt ?? exam.nextDueAt ?? null;
        if (validUntil === null && req.defaultValidityMonths != null) {
          validUntil = new Date(exam.examinationAt);
          validUntil.setUTCMonth(validUntil.getUTCMonth() + req.defaultValidityMonths);
        }
        if (validUntil === null) {
          // No stated validity and no company-policy default — the
          // requirement's temporal applicability cannot be evaluated.
          anyIndeterminate = true;
          continue;
        }
        if (validUntil > now) anyValid = true;
      }
      if (anyValid) {
        satisfiedTypes.push(req.examinationType);
        continue;
      }
      if (anyIndeterminate) {
        configurationGaps.push({
          code: 'EXAMINATION_VALIDITY_INDETERMINATE',
          detail: `verified '${req.examinationType}' examination states no expiry/next-due and requirement has no company-policy default validity — validity cannot be evaluated`,
        });
        continue;
      }
      if (req.blockingForReadiness) {
        blockers.push({
          code: 'EXTERNAL_EXAMINATION_EXPIRED',
          detail: `every VERIFIED '${req.examinationType}' examination is past its stated validity`,
        });
      } else {
        advisories.push({
          code: 'EXTERNAL_EXAMINATION_EXPIRED_ADVISORY',
          detail: `every VERIFIED '${req.examinationType}' examination is past its stated validity (non-blocking)`,
        });
      }
    }
    return { blockers, advisories, configurationGaps, requirements, satisfiedTypes };
  }

  /** Document domain: ACTIVE OPERATIONAL-stage requirements applicable to
   *  the machine must be satisfied by VERIFIED, non-expired machine
   *  documents. */
  private async evaluateDocumentDomain(
    companyId: string,
    machine: { id: string; categoryId: string; siteId: string },
    now: Date,
    tx?: Tx,
  ) {
    const db = tx ?? this.prisma;
    const requirements = await db.machineDocumentRequirement.findMany({
      where: {
        companyId,
        status: 'ACTIVE',
        requiredAtStage: 'OPERATIONAL',
        OR: [
          { categoryId: null, siteId: null },
          { categoryId: machine.categoryId },
          { siteId: machine.siteId },
        ],
      },
    });
    const blockers: { code: string; detail: string }[] = [];
    const documents = await db.machineDocument.findMany({
      where: { companyId, machineId: machine.id, verificationStatus: 'VERIFIED' },
      select: { id: true, documentTypeId: true, expiryDate: true, supersedesId: true },
    });
    const supersededDocIds = new Set(
      documents.map((d) => d.supersedesId).filter((x): x is string => x !== null),
    );
    // Supersession chains: documents superseded by others don't count —
    // reconstruction needs all rows, not just verified ones.
    const allSuperseders = await db.machineDocument.findMany({
      where: { companyId, machineId: machine.id, supersedesId: { not: null } },
      select: { supersedesId: true },
    });
    for (const s of allSuperseders) {
      if (s.supersedesId !== null) supersededDocIds.add(s.supersedesId);
    }

    for (const req of requirements) {
      if (req.categoryId !== null && req.categoryId !== machine.categoryId) continue;
      if (req.siteId !== null && req.siteId !== machine.siteId) continue;
      const matching = documents.filter(
        (d) =>
          d.documentTypeId === req.documentTypeId &&
          !supersededDocIds.has((d as never as { id?: string }).id ?? ''),
      );
      const valid = matching.some((d) => d.expiryDate === null || d.expiryDate >= now);
      if (!valid) {
        if (req.blocking) {
          blockers.push({
            code: matching.length === 0 ? 'REQUIRED_DOCUMENT_MISSING' : 'REQUIRED_DOCUMENT_EXPIRED',
            detail: `document requirement ${req.documentTypeId} (OPERATIONAL) is not satisfied by a verified in-date document`,
          });
        }
      }
    }
    return { blockers, requirements };
  }

  /** Full derived readiness — the consolidated evaluation used by the
   *  read endpoint AND as the gate input of RTS decisions. */
  async evaluateReadiness(companyId: string, machineId: string, now: Date = new Date(), tx?: Tx) {
    const db = tx ?? this.prisma;
    const machine = await db.machine.findFirst({
      where: { id: machineId, companyId },
      select: {
        id: true,
        code: true,
        departmentId: true,
        siteId: true,
        projectId: true,
        categoryId: true,
        status: true,
        registerState: true,
      },
    });
    if (machine === null) throw new MachineryEntityNotFoundError('MACHINE');

    const blockers: { code: string; detail: string }[] = [];
    const advisories: { code: string; detail: string }[] = [];
    const configurationGaps: { code: string; detail: string }[] = [];

    // --- register facet
    if (machine.registerState === 'RETIRED')
      blockers.push({ code: 'REGISTER_RETIRED', detail: 'machine is retired from the register' });
    if (machine.registerState === 'DEACTIVATED_ENTRY')
      blockers.push({ code: 'REGISTER_DEACTIVATED', detail: 'register entry is deactivated' });
    if (machine.status === 'CANCELLED')
      blockers.push({ code: 'REGISTER_CANCELLED', detail: 'registration was cancelled' });

    // --- holds facet — every active hold is an independent blocker.
    const activeHolds = await db.machineSafetyHold.findMany({
      where: { companyId, machineId, status: 'ACTIVE' },
      select: { id: true, source: true, reason: true, provisional: true, appliedAt: true },
    });
    for (const h of activeHolds) {
      blockers.push({
        code: 'SAFETY_HOLD_ACTIVE',
        detail: `${h.provisional ? 'provisional protective' : 'manual'} hold ${h.id}: ${h.reason.slice(0, 120)}`,
      });
    }

    // --- placement facet
    const openPlacement = await db.machinePlacement.findFirst({
      where: { companyId, machineId, status: 'OPEN' },
      select: { id: true, kind: true, placedAt: true },
    });
    if (openPlacement !== null) {
      blockers.push({
        code: 'IN_GARAGE_OR_WORKSHOP',
        detail: `${openPlacement.kind} placement open since ${openPlacement.placedAt.toISOString()} — closing a placement never itself authorizes operation`,
      });
    }

    // --- maintenance facet — open episodes are advisory truth, never
    // blockers in themselves: the HOLD is the blocking instrument.
    const openEpisodes = await db.machineMaintenanceEpisode.findMany({
      where: { companyId, machineId, status: { not: 'CLOSED' } },
      select: { id: true, status: true },
    });
    if (openEpisodes.length > 0) {
      advisories.push({
        code: 'MAINTENANCE_EPISODE_OPEN',
        detail: `${openEpisodes.length} maintenance episode(s) open — repair completion never itself releases holds or authorizes operation`,
      });
    }

    // --- inspection currency facet: initial inspection accepted plus no
    // overdue scheduled inspection work outstanding.
    const initialTask = await db.machineInspectionTask.findFirst({
      where: { companyId, machineId, origin: 'INITIAL_RECEIPT' },
      select: { id: true, reportId: true },
    });
    if (initialTask === null) {
      blockers.push({
        code: 'INITIAL_INSPECTION_MISSING',
        detail: 'no initial-receipt inspection exists for this machine',
      });
    } else {
      const accepted = await db.machineHealthReport.findFirst({
        where: { companyId, machineId, status: 'ACCEPTED', purpose: 'INITIAL_RECEIPT' },
        select: { id: true },
      });
      if (accepted === null) {
        blockers.push({
          code: 'INITIAL_INSPECTION_MISSING',
          detail: 'no ACCEPTED initial-receipt report exists — task completion is never acceptance',
        });
      }
    }
    const overdueTasks = await db.machineInspectionTask.count({
      where: {
        companyId,
        machineId,
        status: { in: ['OPEN', 'ASSIGNED', 'IN_PROGRESS', 'RETURNED', 'ESCALATED_UNASSIGNED'] },
        deadlineAt: { lt: now },
      },
    });
    if (overdueTasks > 0) {
      blockers.push({
        code: 'INSPECTION_OVERDUE',
        detail: `${overdueTasks} inspection task(s) past their completion deadline remain outstanding`,
      });
    }

    // --- damage facet — open critical defects are operational truth.
    const openCriticalDefects = await db.machineDamageReport.count({
      where: { companyId, machineId, severity: 'CRITICAL', status: 'OPEN' },
    });
    if (openCriticalDefects > 0) {
      blockers.push({
        code: 'CRITICAL_DEFECT_OPEN',
        detail: `${openCriticalDefects} critical damage report(s) remain open`,
      });
    }

    // --- examinations facet
    const examDomain = await this.evaluateExaminationDomain(companyId, machine, now, tx);
    blockers.push(...examDomain.blockers);
    advisories.push(...examDomain.advisories);
    configurationGaps.push(...examDomain.configurationGaps);

    // --- documents facet
    const docDomain = await this.evaluateDocumentDomain(companyId, machine, now, tx);
    blockers.push(...docDomain.blockers);

    const state =
      blockers.length > 0
        ? 'NOT_READY'
        : configurationGaps.length > 0
          ? 'UNKNOWN_CONFIGURATION_GAP'
          : advisories.length > 0
            ? 'READY_WITH_ADVISORY'
            : 'READY';
    return {
      machineId,
      state,
      blockers,
      advisories,
      configurationGaps,
      activeHoldCount: activeHolds.length,
      openCriticalDefects,
      evaluatedAt: now.toISOString(),
      caveat:
        'Derived-live evaluation, never a stored status: inputs changing after this instant (evidence expiry, new holds) degrade readiness honestly. No booking or machine-start enforcement exists — this is a contract for future operation APIs.',
    };
  }

  async readinessEndpoint(actor: ActorContext, companyId: string, machineId: string) {
    const machine = await this.machineOr404(companyId, machineId);
    await this.enforceRead(actor, companyId, machine);
    return this.evaluateReadiness(companyId, machineId);
  }

  // ==================================================================
  // MAINTENANCE EPISODES — repair lifecycle truth, independent of holds.
  // ==================================================================

  async openMaintenanceEpisode(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    input: {
      idempotencyKey: string;
      reason: string;
      damageReportId?: string | undefined;
      safetyHoldId?: string | undefined;
      placementId?: string | undefined;
    },
  ) {
    const machine = await this.machineOr404(companyId, machineId);
    await this.enforce(actor, companyId, machine, OP_INSPECTION_ASSIGN, PERM_MACHINE_MANAGE);
    if (input.reason.trim().length < 10)
      fail('reason', 'episode reason is mandatory (at least 10 characters)');
    const existing = await this.prisma.machineMaintenanceEpisode.findFirst({
      where: { companyId, idempotencyKey: input.idempotencyKey },
    });
    if (existing !== null) return { episode: existing, idempotent: true };
    const episode = await this.prisma.machineMaintenanceEpisode.create({
      data: {
        companyId,
        machineId,
        siteId: machine.siteId,
        projectId: machine.projectId,
        reason: input.reason.trim(),
        damageReportId: input.damageReportId ?? null,
        safetyHoldId: input.safetyHoldId ?? null,
        placementId: input.placementId ?? null,
        openedByPrincipalId: actor.actorId,
        openedAt: new Date(),
        idempotencyKey: input.idempotencyKey,
      },
    });
    await this.prisma.auditLog.create({
      data: auditEntry(actor, {
        companyId,
        action: 'MACHINE_MAINTENANCE_EPISODE_OPENED',
        entityType: 'MACHINE_MAINTENANCE_EPISODE',
        entityId: episode.id,
        statusAfter: 'OPEN',
        metadata: { machineId },
      }) as never,
    });
    return { episode, idempotent: false };
  }

  async submitRepairEvidence(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    episodeId: string,
    input: {
      expectedVersion: number;
      repairEvidenceDocumentIds: string[];
      repairNotes?: string | undefined;
    },
  ) {
    const machine = await this.machineOr404(companyId, machineId);
    await this.enforce(actor, companyId, machine, OP_RECTIFICATION_SUBMIT, PERM_MACHINE_MANAGE);
    if (input.repairEvidenceDocumentIds.length === 0) {
      fail('repairEvidenceDocumentIds', 'at least one evidence document is required');
    }
    await this.assertDocumentsAvailable(
      companyId,
      input.repairEvidenceDocumentIds,
      'repairEvidenceDocumentIds',
    );
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.machineMaintenanceEpisode.updateMany({
        where: {
          id: episodeId,
          companyId,
          machineId,
          version: input.expectedVersion,
          status: { in: ['OPEN', 'REPAIR_IN_PROGRESS', 'REPAIR_EVIDENCE_SUBMITTED'] },
        },
        data: {
          status: 'REPAIR_EVIDENCE_SUBMITTED',
          repairEvidenceDocumentIds: input.repairEvidenceDocumentIds,
          repairNotes: input.repairNotes ?? null,
          evidenceSubmittedByPrincipalId: actor.actorId,
          evidenceSubmittedAt: new Date(),
          version: { increment: 1 },
        },
      });
      if (updated.count === 0) {
        const ep = await tx.machineMaintenanceEpisode.findFirst({
          where: { id: episodeId, companyId },
        });
        if (ep?.machineId !== machineId)
          throw new MachineryEntityNotFoundError('MAINTENANCE_EPISODE');
        throw new MachineryConflictError(
          ep.status === 'CLOSED'
            ? 'episode is CLOSED — repair evidence never reopens it, and closure never implied clearance'
            : 'version conflict — re-read the episode',
        );
      }
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_REPAIR_EVIDENCE_SUBMITTED',
          entityType: 'MACHINE_MAINTENANCE_EPISODE',
          entityId: episodeId,
          statusAfter: 'REPAIR_EVIDENCE_SUBMITTED',
          metadata: { machineId, documentCount: input.repairEvidenceDocumentIds.length },
        }) as never,
      });
      return { episodeId, status: 'REPAIR_EVIDENCE_SUBMITTED' };
    });
  }

  /** Episode closure is administrative truth ONLY: it never clears holds,
   *  never closes placements, never authorizes operation. */
  async closeMaintenanceEpisode(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    episodeId: string,
    input: { expectedVersion: number; closeNotes: string },
  ) {
    const machine = await this.machineOr404(companyId, machineId);
    await this.enforce(actor, companyId, machine, OP_INSPECTION_ASSIGN, PERM_MACHINE_MANAGE);
    if (input.closeNotes.trim().length < 10)
      fail('closeNotes', 'close notes are mandatory (at least 10 characters)');
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.machineMaintenanceEpisode.updateMany({
        where: {
          id: episodeId,
          companyId,
          machineId,
          version: input.expectedVersion,
          status: { not: 'CLOSED' },
        },
        data: {
          status: 'CLOSED',
          closedByPrincipalId: actor.actorId,
          closedAt: new Date(),
          closeNotes: input.closeNotes.trim(),
          version: { increment: 1 },
        },
      });
      if (updated.count === 0) {
        const ep = await tx.machineMaintenanceEpisode.findFirst({
          where: { id: episodeId, companyId },
        });
        if (ep?.machineId !== machineId)
          throw new MachineryEntityNotFoundError('MAINTENANCE_EPISODE');
        throw new MachineryConflictError('episode already CLOSED or version conflict');
      }
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_MAINTENANCE_EPISODE_CLOSED',
          entityType: 'MACHINE_MAINTENANCE_EPISODE',
          entityId: episodeId,
          statusAfter: 'CLOSED',
          metadata: {
            machineId,
            nonEffect: 'closure never clears holds, closes placements, or authorizes operation',
          },
        }) as never,
      });
      return {
        episodeId,
        status: 'CLOSED',
        nonEffect: 'holds, placements, and readiness are unaffected',
      };
    });
  }

  // ==================================================================
  // HOLD RELEASE — request + independent countersigned decision, per-hold.
  // ==================================================================

  async requestHoldRelease(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    holdId: string,
    input: { idempotencyKey: string; reason: string; evidenceDocumentIds?: string[] | undefined },
  ) {
    const machine = await this.machineOr404(companyId, machineId);
    await this.enforce(actor, companyId, machine, OP_HOLD_RELEASE, PERM_MACHINE_MANAGE);
    if (input.reason.trim().length < 10)
      fail('reason', 'release reason is mandatory (at least 10 characters)');
    const evidenceDocumentIds = input.evidenceDocumentIds ?? [];
    await this.assertDocumentsAvailable(companyId, evidenceDocumentIds, 'evidenceDocumentIds');
    const hold = await this.prisma.machineSafetyHold.findFirst({
      where: { id: holdId, companyId },
      select: { id: true, machineId: true, status: true },
    });
    if (hold?.machineId !== machineId) throw new MachineryEntityNotFoundError('SAFETY_HOLD');
    if (hold.status !== 'ACTIVE') {
      throw new MachineryConflictError(
        `hold is ${hold.status} — release requests apply only to ACTIVE holds`,
      );
    }
    const existing = await this.prisma.machineHoldReleaseRequest.findFirst({
      where: { companyId, idempotencyKey: input.idempotencyKey },
    });
    if (existing !== null) return { request: existing, idempotent: true };
    const duplicate = await this.prisma.machineHoldReleaseRequest.findFirst({
      where: { companyId, holdId, status: 'PENDING' },
      select: { id: true },
    });
    if (duplicate !== null) {
      throw new MachineryConflictError(
        `a PENDING release request already exists for this hold (${duplicate.id}) — decide it first`,
      );
    }
    const request = await this.prisma.machineHoldReleaseRequest.create({
      data: {
        companyId,
        holdId,
        machineId,
        reason: input.reason.trim(),
        evidenceDocumentIds,
        requestedByPrincipalId: actor.actorId,
        requestedAt: new Date(),
        idempotencyKey: input.idempotencyKey,
      },
    });
    await this.prisma.auditLog.create({
      data: auditEntry(actor, {
        companyId,
        action: 'MACHINE_HOLD_RELEASE_REQUESTED',
        entityType: 'MACHINE_HOLD_RELEASE_REQUEST',
        entityId: request.id,
        statusAfter: 'PENDING',
        metadata: { machineId, holdId },
      }) as never,
    });
    return { request, idempotent: false };
  }

  /** Countersigned decision. Atomic gate revalidation inside the locked
   *  transaction: the machine row is locked FIRST (consistent ordering
   *  machine → hold), the hold is re-read live, the release requirements
   *  are evaluated against state at THIS instant, and every input is
   *  snapshotted onto the decision row. A concurrent new hold or evidence
   *  change either serializes behind this decision or is reflected in it. */
  async decideHoldRelease(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    holdId: string,
    requestId: string,
    input: { decision: 'ACCEPTED' | 'REJECTED'; notes: string },
  ) {
    const machine = await this.machineOr404(companyId, machineId);
    await this.enforce(actor, companyId, machine, OP_HOLD_RELEASE, PERM_MACHINE_MANAGE);
    if (input.notes.trim().length < 10)
      fail('notes', 'decision notes are mandatory (at least 10 characters)');

    return this.prisma.$transaction(async (tx) => {
      // Lock the machine row first — the same ordering hold-creation paths
      // use — so a concurrent hold application serializes deterministically
      // against this evaluation.
      await tx.$executeRaw`
        SELECT "id" FROM "Machine"
        WHERE "id" = ${machineId}::uuid AND "companyId" = ${companyId}::uuid
        FOR UPDATE`;
      const hold = await tx.machineSafetyHold.findFirst({
        where: { id: holdId, companyId },
      });
      if (hold?.machineId !== machineId) throw new MachineryEntityNotFoundError('SAFETY_HOLD');
      const request = await tx.machineHoldReleaseRequest.findFirst({
        where: { id: requestId, companyId },
      });
      if (request?.holdId !== holdId) {
        throw new MachineryEntityNotFoundError('HOLD_RELEASE_REQUEST');
      }
      if (request.requestedByPrincipalId === actor.actorId) {
        throw new MachineryConflictError(
          'SELF_COUNTERSIGN_PROHIBITED — the decider must be independent of the release requester',
        );
      }
      if (request.status !== 'PENDING') {
        throw new MachineryConflictError(
          `release request is already ${request.status} — decisions are final`,
        );
      }
      if (hold.status !== 'ACTIVE') {
        throw new MachineryConflictError(
          `hold is ${hold.status} — only ACTIVE holds can be released`,
        );
      }
      // Evidence revalidation at decision time — retracted/quarantined
      // evidence invalidates the request's basis.
      for (const id of request.evidenceDocumentIds) {
        const doc = await tx.document.findFirst({
          where: { id, companyId },
          select: { status: true },
        });
        if (doc?.status !== 'AVAILABLE') {
          throw new MachineryConflictError(
            `EVIDENCE_UNAVAILABLE — document ${id} is no longer AVAILABLE; the request basis is stale`,
          );
        }
      }

      // Gate evaluation per §5.3 — atomic at decision time:
      // (a) follow-up inspection for critical-fail holds: an ACCEPTED
      //     health report on this machine submitted after the hold was
      //     applied. Repair completion or a passing SUBMITTED report is
      //     evidence input only — never sufficient.
      const gateInputs: Record<string, unknown> = {
        holdId,
        holdSource: hold.source,
        holdAppliedAt: hold.appliedAt.toISOString(),
        requestId,
        requestEvidenceDocumentIds: request.evidenceDocumentIds,
      };
      const gateFailures: string[] = [];
      if (hold.source === 'AUTOMATIC_CRITICAL_FINDING') {
        const acceptedFollowUp = await tx.machineHealthReport.findFirst({
          where: {
            companyId,
            machineId,
            status: 'ACCEPTED',
            createdAt: { gte: hold.appliedAt },
          },
          select: { id: true },
        });
        gateInputs.followUpInspection = acceptedFollowUp?.id ?? null;
        if (acceptedFollowUp === null) {
          gateFailures.push(
            'FOLLOW_UP_INSPECTION_MISSING — critical-finding holds require an ACCEPTED follow-up inspection report after the hold was applied',
          );
        }
      }
      // (b) examination/document validity where applicable — the same
      // domain evaluation readiness uses, evaluated live inside this tx.
      const examDomain = await this.evaluateExaminationDomain(
        companyId,
        { id: machineId, categoryId: machine.categoryId },
        new Date(),
        tx,
      );
      const docDomain = await this.evaluateDocumentDomain(
        companyId,
        { id: machineId, categoryId: machine.categoryId, siteId: machine.siteId },
        new Date(),
        tx,
      );
      gateInputs.examinationBlockers = examDomain.blockers;
      gateInputs.documentBlockers = docDomain.blockers;
      if (examDomain.blockers.length > 0 || docDomain.blockers.length > 0) {
        gateFailures.push(
          'CLEARANCE_PREREQUISITES_UNSATISFIED — blocking examination/document requirements are unsatisfied',
        );
      }

      const now = new Date();
      const accepted = input.decision === 'ACCEPTED' && gateFailures.length === 0;
      const finalDecision =
        input.decision === 'REJECTED' ? 'REJECTED' : accepted ? 'ACCEPTED' : 'REJECTED';
      const decisionNotes =
        input.decision === 'ACCEPTED' && gateFailures.length > 0
          ? `${input.notes.trim()} — GATE REFUSAL: ${gateFailures.join('; ')}`
          : input.notes.trim();

      await tx.machineHoldReleaseRequest.update({
        where: { id: requestId },
        data: {
          status: finalDecision,
          decidedByPrincipalId: actor.actorId,
          decidedAt: now,
          decisionNotes,
          decisionSnapshotJson: {
            gateInputs,
            gateFailures,
            evaluatedAt: now.toISOString(),
            holdVersion: hold.version,
          } as never,
          version: { increment: 1 },
        },
      });
      if (finalDecision === 'ACCEPTED') {
        const released = await tx.machineSafetyHold.updateMany({
          where: { id: holdId, companyId, status: 'ACTIVE' },
          data: {
            status: 'RELEASED',
            releasedByPrincipalId: actor.actorId,
            releasedAt: now,
            releaseReason: request.reason,
            version: { increment: 1 },
          },
        });
        if (released.count === 0) {
          throw new MachineryConflictError(
            'hold transitioned concurrently — the decision was not applied',
          );
        }
      }
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: `MACHINE_HOLD_RELEASE_${finalDecision}`,
          entityType: 'MACHINE_SAFETY_HOLD',
          entityId: holdId,
          statusBefore: 'ACTIVE',
          statusAfter: finalDecision === 'ACCEPTED' ? 'RELEASED' : 'ACTIVE',
          metadata: { machineId, requestId, gateFailures },
        }) as never,
      });
      return {
        requestId,
        holdId,
        decision: finalDecision,
        gateFailures,
        decidedAt: now.toISOString(),
        effect:
          finalDecision === 'ACCEPTED'
            ? 'THIS hold released — other active holds are unaffected; each releases through its own decision'
            : 'hold remains ACTIVE',
      };
    });
  }

  // ==================================================================
  // RETURN TO SERVICE — request + authorized decision with the full gate.
  // ==================================================================

  async requestReturnToService(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    input: { idempotencyKey: string; reason: string; evidenceDocumentIds?: string[] | undefined },
  ) {
    const machine = await this.machineOr404(companyId, machineId);
    await this.enforce(actor, companyId, machine, OP_INSPECTION_ASSIGN, PERM_MACHINE_MANAGE);
    if (input.reason.trim().length < 10)
      fail('reason', 'return-to-service reason is mandatory (at least 10 characters)');
    const evidenceDocumentIds = input.evidenceDocumentIds ?? [];
    await this.assertDocumentsAvailable(companyId, evidenceDocumentIds, 'evidenceDocumentIds');
    const existing = await this.prisma.machineReturnToServiceRequest.findFirst({
      where: { companyId, idempotencyKey: input.idempotencyKey },
    });
    if (existing !== null) return { request: existing, idempotent: true };
    const duplicate = await this.prisma.machineReturnToServiceRequest.findFirst({
      where: { companyId, machineId, status: 'PENDING' },
      select: { id: true },
    });
    if (duplicate !== null) {
      throw new MachineryConflictError(
        `a PENDING return-to-service request already exists for this machine (${duplicate.id}) — decide it first`,
      );
    }
    const request = await this.prisma.machineReturnToServiceRequest.create({
      data: {
        companyId,
        machineId,
        siteId: machine.siteId,
        projectId: machine.projectId,
        reason: input.reason.trim(),
        evidenceDocumentIds,
        requestedByPrincipalId: actor.actorId,
        requestedAt: new Date(),
        idempotencyKey: input.idempotencyKey,
      },
    });
    await this.prisma.auditLog.create({
      data: auditEntry(actor, {
        companyId,
        action: 'MACHINE_RTS_REQUESTED',
        entityType: 'MACHINE_RETURN_TO_SERVICE_REQUEST',
        entityId: request.id,
        statusAfter: 'PENDING',
        metadata: { machineId },
      }) as never,
    });
    return { request, idempotent: false };
  }

  /** The full RTS gate — every input evaluated atomically inside the
   *  machine-locked transaction and snapshotted onto the decision row. */
  async decideReturnToService(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    requestId: string,
    input: { decision: 'ACCEPTED' | 'REJECTED'; notes: string },
  ) {
    const machine = await this.machineOr404(companyId, machineId);
    await this.enforce(actor, companyId, machine, OP_RTS_AUTHORIZE, PERM_MACHINE_MANAGE);
    if (input.notes.trim().length < 10)
      fail('notes', 'decision notes are mandatory (at least 10 characters)');

    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`
        SELECT "id" FROM "Machine"
        WHERE "id" = ${machineId}::uuid AND "companyId" = ${companyId}::uuid
        FOR UPDATE`;
      const request = await tx.machineReturnToServiceRequest.findFirst({
        where: { id: requestId, companyId },
      });
      if (request?.machineId !== machineId) {
        throw new MachineryEntityNotFoundError('RETURN_TO_SERVICE_REQUEST');
      }
      if (request.requestedByPrincipalId === actor.actorId) {
        throw new MachineryConflictError(
          'SELF_COUNTERSIGN_PROHIBITED — the return-to-service decider must be independent of the requester',
        );
      }
      if (request.status !== 'PENDING') {
        throw new MachineryConflictError(
          `request is already ${request.status} — decisions are final`,
        );
      }
      for (const id of request.evidenceDocumentIds) {
        const doc = await tx.document.findFirst({
          where: { id, companyId },
          select: { status: true },
        });
        if (doc?.status !== 'AVAILABLE') {
          throw new MachineryConflictError(
            `EVIDENCE_UNAVAILABLE — document ${id} is no longer AVAILABLE; the request basis is stale`,
          );
        }
      }

      // Full gate evaluation against locked-live state.
      const readiness = await this.evaluateReadiness(companyId, machineId, new Date(), tx);
      const gateFailures: string[] = [];
      if (readiness.state === 'NOT_READY') {
        gateFailures.push(...readiness.blockers.map((b) => `${b.code}: ${b.detail}`));
      }
      if (readiness.state === 'UNKNOWN_CONFIGURATION_GAP') {
        gateFailures.push(...readiness.configurationGaps.map((g) => `${g.code}: ${g.detail}`));
      }
      const now = new Date();
      const accepted = input.decision === 'ACCEPTED' && gateFailures.length === 0;
      const finalDecision =
        input.decision === 'REJECTED' ? 'REJECTED' : accepted ? 'ACCEPTED' : 'REJECTED';
      const decisionNotes =
        input.decision === 'ACCEPTED' && gateFailures.length > 0
          ? `${input.notes.trim()} — GATE REFUSAL: ${gateFailures.slice(0, 5).join('; ')}`
          : input.notes.trim();

      await tx.machineReturnToServiceRequest.update({
        where: { id: requestId },
        data: {
          status: finalDecision,
          decidedByPrincipalId: actor.actorId,
          decidedAt: now,
          decisionNotes,
          gateSnapshotJson: {
            readiness,
            gateFailures,
            evaluatedAt: now.toISOString(),
          } as never,
          version: { increment: 1 },
        },
      });
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: `MACHINE_RTS_${finalDecision}`,
          entityType: 'MACHINE_RETURN_TO_SERVICE_REQUEST',
          entityId: requestId,
          statusBefore: 'PENDING',
          statusAfter: finalDecision,
          metadata: { machineId, gateFailureCount: gateFailures.length },
        }) as never,
      });
      return {
        requestId,
        machineId,
        decision: finalDecision,
        gateFailures,
        decidedAt: now.toISOString(),
        effect:
          finalDecision === 'ACCEPTED'
            ? 'return to service authorized at the decision instant — readiness remains derived live; later evidence expiry or new holds degrade it honestly'
            : 'the machine is NOT authorized for service — every gate failure is listed',
      };
    });
  }

  // ------------------------------------------------------------------
  // Reads for the workflows — scope-checked, keyset-paginated.
  // ------------------------------------------------------------------
  async listHoldReleaseRequests(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    holdId: string,
  ) {
    const machine = await this.machineOr404(companyId, machineId);
    await this.enforceRead(actor, companyId, machine);
    const rows = await this.prisma.machineHoldReleaseRequest.findMany({
      where: { companyId, machineId, holdId },
      orderBy: { requestedAt: 'asc' },
    });
    return { requests: rows };
  }

  async listReturnToServiceRequests(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    filter: { cursor?: string | undefined; limit?: number | undefined },
  ) {
    const machine = await this.machineOr404(companyId, machineId);
    await this.enforceRead(actor, companyId, machine);
    const limit = Math.min(Math.max(filter.limit ?? 25, 1), 100);
    const rows = await this.prisma.machineReturnToServiceRequest.findMany({
      where: {
        companyId,
        machineId,
        ...(filter.cursor !== undefined ? { id: { gt: filter.cursor } } : {}),
      },
      orderBy: { id: 'asc' },
      take: limit + 1,
    });
    const page = rows.slice(0, limit);
    return {
      requests: page,
      nextCursor: rows.length > limit ? (page[page.length - 1]?.id ?? null) : null,
    };
  }

  async listMaintenanceEpisodes(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    filter: { cursor?: string | undefined; limit?: number | undefined },
  ) {
    const machine = await this.machineOr404(companyId, machineId);
    await this.enforceRead(actor, companyId, machine);
    const limit = Math.min(Math.max(filter.limit ?? 25, 1), 100);
    const rows = await this.prisma.machineMaintenanceEpisode.findMany({
      where: {
        companyId,
        machineId,
        ...(filter.cursor !== undefined ? { id: { gt: filter.cursor } } : {}),
      },
      orderBy: { id: 'asc' },
      take: limit + 1,
    });
    const page = rows.slice(0, limit);
    return {
      episodes: page,
      nextCursor: rows.length > limit ? (page[page.length - 1]?.id ?? null) : null,
    };
  }

  // ==================================================================
  // EXPIRY MONITOR — bounded pass detecting examination/document expiry.
  // Emits deduplicated notifications (structural eventKey uniqueness) and
  // audit rows. NEVER releases holds, NEVER mutates decisions — expiry
  // degrades readiness because readiness is derived live, not because any
  // row is rewritten.
  // ==================================================================
  async runExpiryMonitorPass(
    companyId: string,
    now: Date = new Date(),
    opts: { batchSize?: number; expiringLeadDays?: number } = {},
  ): Promise<{
    examsScanned: number;
    expired: number;
    expiring: number;
    documentsExpired: number;
    errors: number;
  }> {
    const batchSize = opts.batchSize ?? 200;
    const leadDays = opts.expiringLeadDays ?? 30;
    const leadHorizon = new Date(now.getTime() + leadDays * 86_400_000);
    // Verified examinations with any stated validity in scope — one scan,
    // two classifications. Superseded rows never notify: replacement truth.
    const superseded = await this.prisma.machineExternalExamination.findMany({
      where: { companyId, supersedesExaminationId: { not: null } },
      select: { supersedesExaminationId: true },
    });
    const supersededIds = new Set(
      superseded.flatMap((s) =>
        s.supersedesExaminationId === null ? [] : [s.supersedesExaminationId],
      ),
    );
    const exams = await this.prisma.machineExternalExamination.findMany({
      where: {
        companyId,
        verificationStatus: 'VERIFIED',
        OR: [{ expiryAt: { not: null } }, { nextDueAt: { not: null } }],
      },
      orderBy: { id: 'asc' },
      take: batchSize,
    });
    let expired = 0;
    let expiring = 0;
    let errors = 0;
    for (const exam of exams) {
      if (supersededIds.has(exam.id)) continue;
      const validity = exam.expiryAt ?? exam.nextDueAt;
      if (validity === null) continue;
      try {
        const isExpired = validity <= now;
        const isExpiring = !isExpired && validity <= leadHorizon;
        if (!isExpired && !isExpiring) continue;
        const dayKey = validity.toISOString().slice(0, 10);
        const eventType = isExpired
          ? 'MACHINE_EXTERNAL_EXAM_EXPIRED'
          : 'MACHINE_EXTERNAL_EXAM_EXPIRING';
        // Structural dedupe: one notification per examination per validity
        // date per class, across retries, restarts, and concurrent workers.
        const eventKey = `evt:exam:${exam.id}:${isExpired ? 'EXPIRED' : 'EXPIRING'}:${dayKey}`;
        await this.prisma.$transaction(async (tx) => {
          const machine = await tx.machine.findFirst({
            where: { id: exam.machineId, companyId },
            select: { code: true, siteId: true, projectId: true },
          });
          if (machine === null) return;
          const oversight = await tx.roleAssignment.findMany({
            where: {
              companyId,
              revokedAt: null,
              role: { key: { in: ['PROJECT_INCHARGE', 'PROJECT_DIRECTOR'] } },
              OR: [
                { scopeType: 'SITE', siteId: machine.siteId },
                { scopeType: 'PROJECT', projectId: machine.projectId },
                { scopeType: 'SITE', site: { projectId: machine.projectId } },
              ],
            },
            select: { principalId: true },
            distinct: ['principalId'],
          });
          const recipients = oversight.map((r) => r.principalId);
          if (recipients.length === 0) return;
          const appPath = `/machines/${exam.machineId}/external-examinations/${exam.id}`;
          try {
            await tx.outboxEvent.create({
              data: {
                companyId,
                eventType,
                aggregateType: 'MACHINE_EXTERNAL_EXAMINATION',
                aggregateId: exam.id,
                eventKey,
                payload: {
                  recipientPrincipalIds: recipients,
                  summary: {
                    machineId: exam.machineId,
                    machineCode: machine.code,
                    examinationId: exam.id,
                    examinationType: exam.examinationType,
                    validUntil: validity.toISOString(),
                  },
                  ...(isExpired
                    ? {
                        emails: Object.fromEntries(
                          recipients.map((pid) => [
                            pid,
                            {
                              subject: `External examination expired — ${machine.code}`,
                              bodyText: `The verified '${exam.examinationType}' examination for machine ${machine.code} passed its stated validity on ${dayKey}. Operational readiness is degraded until a replacement is verified.`,
                              appPath,
                            },
                          ]),
                        ),
                      }
                    : {}),
                },
              },
            });
          } catch (e) {
            // P2002 = already emitted — durable dedupe across workers.
            if ((e as { code?: string }).code !== 'P2002') throw e;
          }
          await tx.auditLog.create({
            data: {
              eventKey: `audit:${eventKey}`,
              actorId: 'SYSTEM',
              actorType: 'SYSTEM',
              companyId,
              action: eventType,
              entityType: 'MACHINE_EXTERNAL_EXAMINATION',
              entityId: exam.id,
              metadata: { machineId: exam.machineId, validUntil: validity.toISOString() },
            } as never,
          });
        });
        if (isExpired) expired += 1;
        else expiring += 1;
      } catch {
        errors += 1;
      }
    }

    // Machine document expiry — VERIFIED operational documents whose
    // issuer-stated expiry has passed. Same dedupe discipline; never a
    // silent clearance change.
    let documentsExpired = 0;
    const expiredDocs = await this.prisma.machineDocument.findMany({
      where: {
        companyId,
        verificationStatus: 'VERIFIED',
        expiryDate: { lte: now },
      },
      orderBy: { id: 'asc' },
      take: batchSize,
      select: { id: true, machineId: true, expiryDate: true, documentTypeId: true },
    });
    for (const doc of expiredDocs) {
      try {
        const expiryDate = doc.expiryDate;
        if (expiryDate === null) continue;
        const dayKey = expiryDate.toISOString().slice(0, 10);
        const eventKey = `evt:machine-document:${doc.id}:EXPIRED:${dayKey}`;
        await this.prisma.$transaction(async (tx) => {
          const machine = await tx.machine.findFirst({
            where: { id: doc.machineId, companyId },
            select: { code: true, siteId: true, projectId: true },
          });
          if (machine === null) return;
          const oversight = await tx.roleAssignment.findMany({
            where: {
              companyId,
              revokedAt: null,
              role: { key: { in: ['PROJECT_INCHARGE', 'PROJECT_DIRECTOR'] } },
              OR: [
                { scopeType: 'SITE', siteId: machine.siteId },
                { scopeType: 'PROJECT', projectId: machine.projectId },
                { scopeType: 'SITE', site: { projectId: machine.projectId } },
              ],
            },
            select: { principalId: true },
            distinct: ['principalId'],
          });
          const recipients = oversight.map((r) => r.principalId);
          if (recipients.length === 0) return;
          try {
            await tx.outboxEvent.create({
              data: {
                companyId,
                eventType: 'MACHINE_OPERATIONAL_DOCUMENT_EXPIRED',
                aggregateType: 'MACHINE',
                aggregateId: doc.machineId,
                eventKey,
                payload: {
                  recipientPrincipalIds: recipients,
                  summary: {
                    machineId: doc.machineId,
                    machineCode: machine.code,
                    machineDocumentId: doc.id,
                    documentTypeId: doc.documentTypeId,
                    expiredOn: dayKey,
                  },
                },
              },
            });
          } catch (e) {
            if ((e as { code?: string }).code !== 'P2002') throw e;
          }
          await tx.auditLog.create({
            data: {
              eventKey: `audit:${eventKey}`,
              actorId: 'SYSTEM',
              actorType: 'SYSTEM',
              companyId,
              action: 'MACHINE_OPERATIONAL_DOCUMENT_EXPIRED',
              entityType: 'MACHINE_DOCUMENT',
              entityId: doc.id,
              metadata: { machineId: doc.machineId, expiredOn: dayKey },
            } as never,
          });
        });
        documentsExpired += 1;
      } catch {
        errors += 1;
      }
    }
    return {
      examsScanned: exams.length,
      expired,
      expiring,
      documentsExpired,
      errors,
    };
  }

  // ==================================================================
  // MACHINE HEALTH HISTORY — consolidated operational timeline. NOT a
  // dashboard: paginated, scope-checked per-machine event truth covering
  // inspections, damage, examinations, holds, placements, episodes, and
  // return-to-service decisions.
  // ==================================================================
  async machineHealthHistory(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    filter: {
      cursor?: string | undefined;
      limit?: number | undefined;
      kinds?: string[] | undefined;
    },
  ) {
    const machine = await this.machineOr404(companyId, machineId);
    await this.enforceRead(actor, companyId, machine);
    const limit = Math.min(Math.max(filter.limit ?? 25, 1), 100);
    // Cursor: ISO timestamp — events strictly after it, ties broken by
    // insertion order within the merged read window. Per-machine volumes
    // are operationally small; each source query is independently bounded.
    const since = filter.cursor !== undefined ? new Date(filter.cursor) : null;
    const kinds = new Set(
      filter.kinds ?? [
        'INSPECTION',
        'DAMAGE',
        'EXAMINATION',
        'HOLD',
        'PLACEMENT',
        'EPISODE',
        'RETURN_TO_SERVICE',
      ],
    );
    const events: { at: Date; kind: string; summary: string; entityId: string }[] = [];
    const after = (d: Date) => since === null || d > since;

    if (kinds.has('INSPECTION')) {
      const reports = await this.prisma.machineHealthReport.findMany({
        where: { companyId, machineId },
        select: { id: true, status: true, purpose: true, updatedAt: true },
        orderBy: { updatedAt: 'desc' },
        take: 200,
      });
      for (const r of reports) {
        if (after(r.updatedAt)) {
          events.push({
            at: r.updatedAt,
            kind: 'INSPECTION',
            summary: `${r.purpose} inspection report — ${r.status}`,
            entityId: r.id,
          });
        }
      }
    }
    if (kinds.has('DAMAGE')) {
      const damage = await this.prisma.machineDamageReport.findMany({
        where: { companyId, machineId },
        select: { id: true, severity: true, status: true, serverRecordedAt: true },
        orderBy: { serverRecordedAt: 'desc' },
        take: 200,
      });
      for (const d of damage) {
        if (after(d.serverRecordedAt)) {
          events.push({
            at: d.serverRecordedAt,
            kind: 'DAMAGE',
            summary: `damage report — ${d.severity}, ${d.status}`,
            entityId: d.id,
          });
        }
      }
    }
    if (kinds.has('EXAMINATION')) {
      const exams = await this.prisma.machineExternalExamination.findMany({
        where: { companyId, machineId },
        select: { id: true, examinationType: true, verificationStatus: true, submittedAt: true },
        orderBy: { submittedAt: 'desc' },
        take: 200,
      });
      for (const e of exams) {
        if (after(e.submittedAt)) {
          events.push({
            at: e.submittedAt,
            kind: 'EXAMINATION',
            summary: `external examination '${e.examinationType}' — ${e.verificationStatus}`,
            entityId: e.id,
          });
        }
      }
    }
    if (kinds.has('HOLD')) {
      const holds = await this.prisma.machineSafetyHold.findMany({
        where: { companyId, machineId },
        select: { id: true, source: true, status: true, appliedAt: true, releasedAt: true },
        orderBy: { appliedAt: 'desc' },
        take: 200,
      });
      for (const h of holds) {
        if (after(h.appliedAt)) {
          events.push({
            at: h.appliedAt,
            kind: 'HOLD',
            summary: `safety hold applied (${h.source})`,
            entityId: h.id,
          });
        }
        if (h.releasedAt !== null && after(h.releasedAt)) {
          events.push({
            at: h.releasedAt,
            kind: 'HOLD',
            summary: 'safety hold released through countersigned decision',
            entityId: h.id,
          });
        }
      }
    }
    if (kinds.has('PLACEMENT')) {
      const placements = await this.prisma.machinePlacement.findMany({
        where: { companyId, machineId },
        select: { id: true, kind: true, status: true, placedAt: true, closedAt: true },
        orderBy: { placedAt: 'desc' },
        take: 200,
      });
      for (const p of placements) {
        if (after(p.placedAt)) {
          events.push({
            at: p.placedAt,
            kind: 'PLACEMENT',
            summary: `${p.kind} placement opened`,
            entityId: p.id,
          });
        }
        if (p.closedAt !== null && after(p.closedAt)) {
          events.push({
            at: p.closedAt,
            kind: 'PLACEMENT',
            summary: `${p.kind} placement closed — never itself an authorization`,
            entityId: p.id,
          });
        }
      }
    }
    if (kinds.has('EPISODE')) {
      const episodes = await this.prisma.machineMaintenanceEpisode.findMany({
        where: { companyId, machineId },
        select: { id: true, status: true, openedAt: true, closedAt: true },
        orderBy: { openedAt: 'desc' },
        take: 200,
      });
      for (const e of episodes) {
        if (after(e.openedAt)) {
          events.push({
            at: e.openedAt,
            kind: 'EPISODE',
            summary: 'maintenance episode opened',
            entityId: e.id,
          });
        }
        if (e.closedAt !== null && after(e.closedAt)) {
          events.push({
            at: e.closedAt,
            kind: 'EPISODE',
            summary: 'maintenance episode closed — holds and readiness unaffected',
            entityId: e.id,
          });
        }
      }
    }
    if (kinds.has('RETURN_TO_SERVICE')) {
      const rts = await this.prisma.machineReturnToServiceRequest.findMany({
        where: { companyId, machineId, status: { not: 'PENDING' } },
        select: { id: true, status: true, decidedAt: true },
        orderBy: { decidedAt: 'desc' },
        take: 200,
      });
      for (const r of rts) {
        if (r.decidedAt !== null && after(r.decidedAt)) {
          events.push({
            at: r.decidedAt,
            kind: 'RETURN_TO_SERVICE',
            summary: `return-to-service decision — ${r.status}`,
            entityId: r.id,
          });
        }
      }
    }

    events.sort((a, b) => b.at.getTime() - a.at.getTime());
    const page = events.slice(0, limit);
    return {
      machineId,
      events: page.map((e) => ({
        at: e.at.toISOString(),
        kind: e.kind,
        summary: e.summary,
        entityId: e.entityId,
      })),
      nextCursor:
        events.length > limit && page.length > 0
          ? (page[page.length - 1]?.at.toISOString() ?? null)
          : null,
    };
  }
}
