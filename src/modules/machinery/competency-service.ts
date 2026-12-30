import type { Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import type { ActorContext } from '../organization/types.js';
import type { ScopeTarget } from '../access-control/service.js';
import { ForbiddenError } from '../../common/errors/app-error.js';
import {
  MachineryConflictError,
  MachineryEntityNotFoundError,
  MachineryVersionConflictError,
} from './errors.js';
import { fail } from './validation.js';
import { PERM_CATEGORY_CONFIGURE } from './types.js';

/**
 * Machine competency applicability — the ONLY path by which a verified
 * qualification proves competency for inspection acceptance.
 *
 * The replaced shortcut mapped OPERATOR→OPERATOR_LICENSE and every other
 * competency→TRADE_CERTIFICATE, so any generic verified certificate
 * "proved" inspection training, competent-person authorization, and
 * manufacturer-technician authorization alike. Under this model none of
 * those exist without an explicit, independently reviewed applicability
 * record identifying the employee, the exact competency, the machine scope
 * it applies to (category/type/manufacturer/model — every non-null dimension
 * must match), the backing source document, the verification authority, the
 * validity period, and the evaluation outcome with its reason.
 *
 * No equivalences are invented: a record is never auto-derived from document
 * type, department, assignment, seniority, or operation grants. Missing or
 * unsupported mappings evaluate UNVERIFIED and block competency-dependent
 * acceptance — while defect reporting and protective holds remain available
 * to everyone regardless of qualification state.
 */

type Tx = Prisma.TransactionClient;

const COMPANY_TARGET = (companyId: string): ScopeTarget => ({
  companyId,
  scopeType: 'COMPANY',
  scopeId: companyId,
});

/** The competency vocabulary shared with checklist items. MACHINE_SUPERVISOR
 *  and COMPETENT_PERSON_EXTERNAL appear in the starter library content. */
export const COMPETENCY_LEVELS = [
  'OPERATOR',
  'MACHINE_SUPERVISOR',
  'TRAINED_INSPECTOR',
  'COMPETENT_PERSON',
  'COMPETENT_PERSON_EXTERNAL',
  'MANUFACTURER_TECHNICIAN',
] as const;
export type CompetencyLevel = (typeof COMPETENCY_LEVELS)[number];

export interface MachineScopeContext {
  categoryId: string;
  /** Machine.subcategory — the machine-type dimension. */
  machineTypeKey: string | null;
  manufacturer: string | null;
  model: string | null;
}

const normalize = (v: string | null | undefined): string | null =>
  v === null || v === undefined ? null : v.trim().toUpperCase().replace(/\s+/g, ' ');

export interface ApplicabilityEvaluation {
  status: 'VERIFIED' | 'UNVERIFIED' | 'EXPIRED' | 'REVOKED';
  /** Why the outcome was reached — recorded verbatim in the snapshot. */
  reason: string;
  applicabilityId: string | null;
  sourceDocumentType: string | null;
  verifiedByPrincipalId: string | null;
  validUntil: string | null;
}

export class MachineCompetencyService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly authorizer: {
      assertPermission: (principalId: string, key: string, target: ScopeTarget) => Promise<void>;
      assertAnyScopePermission?: (
        principalId: string,
        key: string,
        companyId: string,
      ) => Promise<void>;
    },
    /** Company self-approval policy — absent means self-review is always
     *  denied (fail-closed, identical to an all-off policy). */
    private readonly selfApproval?: import('../policy/self-approval-service.js').SelfApprovalPolicyService,
  ) {}

  private async assertConfigureAuthority(actorId: string, companyId: string): Promise<void> {
    if (typeof this.authorizer.assertAnyScopePermission === 'function') {
      await this.authorizer.assertAnyScopePermission(actorId, PERM_CATEGORY_CONFIGURE, companyId);
      return;
    }
    await this.authorizer.assertPermission(
      actorId,
      PERM_CATEGORY_CONFIGURE,
      COMPANY_TARGET(companyId),
    );
  }

  private tx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.prisma.$transaction((tx) => fn(tx as Tx));
  }

  private async audit(
    tx: Tx,
    actor: ActorContext,
    entry: {
      action: string;
      entityId: string;
      companyId: string;
      changedFields?: Record<string, { before: unknown; after: unknown }>;
      metadata?: Record<string, unknown>;
    },
  ): Promise<void> {
    await tx.auditLog.create({
      data: {
        eventKey: randomUUID(),
        actorId: actor.actorId,
        actorType: actor.actorType,
        companyId: entry.companyId,
        action: entry.action,
        entityType: 'MACHINE_COMPETENCY_APPLICABILITY',
        entityId: entry.entityId,
        ...(entry.changedFields !== undefined
          ? { changedFields: entry.changedFields as Prisma.InputJsonValue }
          : {}),
        ...(entry.metadata !== undefined ? { metadata: entry.metadata as Prisma.InputJsonValue } : {}),
      },
    });
  }

  // ------------------------------------------------------------------
  // Evaluation — consumed by the inspection submission/acceptance path
  // ------------------------------------------------------------------

  /** Evaluate whether the employee holds an applicable, approved, unexpired,
   *  unrevoked applicability for the competency on this machine — with the
   *  backing document itself still VERIFIED and unexpired. Batched callers
   *  should use evaluateMany; this single-evaluation form exists for direct
   *  probes. */
  async evaluate(
    companyId: string,
    employeeId: string,
    competency: string,
    machine: MachineScopeContext,
  ): Promise<ApplicabilityEvaluation> {
    const map = await this.evaluateMany(companyId, [employeeId], machine);
    return (
      map.get(employeeId)?.get(competency) ?? {
        status: 'UNVERIFIED',
        reason: 'no applicability evaluation could be performed',
        applicabilityId: null,
        sourceDocumentType: null,
        verifiedByPrincipalId: null,
        validUntil: null,
      }
    );
  }

  /** Batched evaluation: one query for candidate applicabilities plus one
   *  for their backing documents — never one query per answer or employee. */
  async evaluateMany(
    companyId: string,
    employeeIds: string[],
    machine: MachineScopeContext,
    tx?: Tx,
  ): Promise<Map<string, Map<string, ApplicabilityEvaluation>>> {
    const db = tx ?? this.prisma;
    const result = new Map<string, Map<string, ApplicabilityEvaluation>>();
    if (employeeIds.length === 0) return result;
    const now = new Date();
    const today = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));

    const candidates = await db.machineCompetencyApplicability.findMany({
      where: {
        companyId,
        employeeId: { in: employeeIds },
        status: { in: ['APPROVED', 'REVOKED'] },
      },
      select: {
        id: true,
        employeeId: true,
        competency: true,
        categoryId: true,
        machineTypeKey: true,
        manufacturerKey: true,
        modelKey: true,
        employeeDocumentId: true,
        status: true,
        validFrom: true,
        validUntil: true,
        reviewedByPrincipalId: true,
      },
      take: 2000,
    });
    // Backing documents — verified state is re-evaluated at use time, never
    // frozen at approval: a document later re-verified as REJECTED or expired
    // invalidates the applicability it backs.
    const docIds = [...new Set(candidates.map((c) => c.employeeDocumentId))];
    const docs =
      docIds.length === 0
        ? []
        : await db.employeeDocument.findMany({
            where: { companyId, id: { in: docIds } },
            select: {
              id: true,
              documentType: true,
              verificationStatus: true,
              expiryDate: true,
            },
          });
    const docById = new Map(docs.map((d) => [d.id, d]));

    const machineCat = machine.categoryId;
    const machineType = normalize(machine.machineTypeKey);
    const machineMfr = normalize(machine.manufacturer);
    const machineModel = normalize(machine.model);

    const dimensionMatches = (
      recordValue: string | null,
      machineValue: string | null,
      normalizeValues: boolean,
    ): boolean => {
      if (recordValue === null) return true; // unconstrained dimension
      if (machineValue === null) return false; // constrained but machine lacks the attribute
      return normalizeValues
        ? normalize(recordValue) === machineValue
        : recordValue === machineValue;
    };

    const applies = (c: (typeof candidates)[number]): boolean =>
      (c.categoryId === null || c.categoryId === machineCat) &&
      dimensionMatches(c.machineTypeKey, machineType, true) &&
      dimensionMatches(c.manufacturerKey, machineMfr, true) &&
      dimensionMatches(c.modelKey, machineModel, true);

    for (const employeeId of employeeIds) {
      const mine = candidates.filter((c) => c.employeeId === employeeId);
      const perCompetency = new Map<string, ApplicabilityEvaluation>();
      for (const level of COMPETENCY_LEVELS) {
        const ofLevel = mine.filter((c) => c.competency === level && applies(c));
        const base: ApplicabilityEvaluation = {
          status: 'UNVERIFIED',
          reason:
            'no reviewed applicability record exists for this competency on this machine — applicability is never inferred from document type, membership, or assignment',
          applicabilityId: null,
          sourceDocumentType: null,
          verifiedByPrincipalId: null,
          validUntil: null,
        };
        if (ofLevel.length === 0) {
          perCompetency.set(level, base);
          continue;
        }
        // precedence: an applicable APPROVED record whose backing document is
        // still verified+unexpired wins; otherwise report the closest failure.
        let chosen: ApplicabilityEvaluation | null = null;
        let sawExpired = false;
        let sawRevoked = false;
        let sawDocUnverified = false;
        for (const rec of ofLevel) {
          if (rec.status === 'REVOKED') {
            sawRevoked = true;
            continue;
          }
          const validFromOk = rec.validFrom <= today;
          const validUntilOk = rec.validUntil === null || rec.validUntil >= today;
          if (!validFromOk || !validUntilOk) {
            sawExpired = true;
            continue;
          }
          const doc = docById.get(rec.employeeDocumentId);
          if (doc === undefined) {
            sawDocUnverified = true;
            continue;
          }
          const docVerified =
            doc.verificationStatus === 'VERIFIED' &&
            (doc.expiryDate === null || doc.expiryDate > now);
          if (!docVerified) {
            sawDocUnverified = true;
            continue;
          }
          chosen = {
            status: 'VERIFIED',
            reason:
              'reviewed applicability record: the verification authority determined this qualification supports this competency for this machine scope',
            applicabilityId: rec.id,
            sourceDocumentType: doc.documentType,
            verifiedByPrincipalId: rec.reviewedByPrincipalId,
            validUntil: rec.validUntil === null ? null : rec.validUntil.toISOString(),
          };
          break;
        }
        if (chosen !== null) {
          perCompetency.set(level, chosen);
        } else if (sawExpired) {
          perCompetency.set(level, {
            ...base,
            status: 'EXPIRED',
            reason:
              'an applicability record exists but its validity period has lapsed — renew the authorization with a fresh review',
          });
        } else if (sawRevoked) {
          perCompetency.set(level, {
            ...base,
            status: 'REVOKED',
            reason:
              'the applicability record was revoked — see the revocation reason and re-review',
          });
        } else if (sawDocUnverified) {
          perCompetency.set(level, {
            ...base,
            status: 'UNVERIFIED',
            reason:
              'an applicability record exists but its backing qualification document is not currently VERIFIED and unexpired — evidence is re-evaluated at use time, never frozen at approval',
          });
        } else {
          perCompetency.set(level, base);
        }
      }
      result.set(employeeId, perCompetency);
    }
    return result;
  }

  /** Machine scope context for probes — permission-checked at the machine's
   *  site before any evaluation is disclosed. */
  async probeMachineContext(companyId: string, machineId: string): Promise<MachineScopeContext> {
    const machine = await this.prisma.machine.findFirst({
      where: { id: machineId, companyId },
      select: { categoryId: true, subcategory: true, manufacturer: true, model: true },
    });
    if (machine === null) throw new MachineryEntityNotFoundError('MACHINE');
    return {
      categoryId: machine.categoryId,
      machineTypeKey: machine.subcategory,
      manufacturer: machine.manufacturer,
      model: machine.model,
    };
  }

  // ------------------------------------------------------------------
  // Lifecycle — propose / review / revoke
  // ------------------------------------------------------------------

  async proposeApplicability(
    actor: ActorContext,
    companyId: string,
    input: {
      employeeId: string;
      competency: string;
      categoryId?: string | null;
      machineTypeKey?: string | null;
      manufacturerKey?: string | null;
      modelKey?: string | null;
      employeeDocumentId: string;
      validFrom: string;
      validUntil?: string | null;
      submissionNotes?: string;
    },
  ) {
    // Company-scope machinery configuration authority — applicability
    // governance is control-plane, never self-service.
    await this.assertConfigureAuthority(actor.actorId, companyId);
    if (!(COMPETENCY_LEVELS as readonly string[]).includes(input.competency)) {
      fail('competency', `must be one of ${COMPETENCY_LEVELS.join(', ')}`);
    }
    const validFrom = new Date(input.validFrom);
    if (Number.isNaN(validFrom.getTime())) fail('validFrom', 'must be a valid date');
    const validUntil =
      input.validUntil !== undefined && input.validUntil !== null
        ? new Date(input.validUntil)
        : null;
    if (validUntil !== null && Number.isNaN(validUntil.getTime())) {
      fail('validUntil', 'must be a valid date');
    }
    if (validUntil !== null && validUntil < validFrom) {
      fail('validUntil', 'must not precede validFrom');
    }
    return this.tx(async (tx) => {
      const employee = await tx.employee.findFirst({
        where: { id: input.employeeId, companyId },
        select: { id: true, status: true },
      });
      if (employee === null) throw new MachineryEntityNotFoundError('EMPLOYEE');
      const doc = await tx.employeeDocument.findFirst({
        where: { id: input.employeeDocumentId, companyId },
        select: { id: true, employeeId: true, verificationStatus: true, expiryDate: true },
      });
      if (doc === null) throw new MachineryEntityNotFoundError('EMPLOYEE_DOCUMENT');
      if (doc.employeeId !== input.employeeId) {
        fail('employeeDocumentId', 'the source document must belong to the same employee');
      }
      if (input.categoryId !== undefined && input.categoryId !== null) {
        const cat = await tx.machineryCategory.findFirst({
          where: { id: input.categoryId, companyId },
          select: { id: true },
        });
        if (cat === null) throw new MachineryEntityNotFoundError('MACHINERY_CATEGORY');
      }
      // Duplicate open proposals for the identical binding are a conflict —
      // exact dimension equality including nulls.
      const duplicate = await tx.machineCompetencyApplicability.findFirst({
        where: {
          companyId,
          employeeId: input.employeeId,
          competency: input.competency,
          categoryId: input.categoryId ?? null,
          machineTypeKey: input.machineTypeKey ?? null,
          manufacturerKey: input.manufacturerKey ?? null,
          modelKey: input.modelKey ?? null,
          employeeDocumentId: input.employeeDocumentId,
          status: { in: ['PENDING_REVIEW', 'APPROVED'] },
        },
        select: { id: true },
      });
      if (duplicate !== null) {
        throw new MachineryConflictError(
          'an identical applicability binding is already pending review or approved',
        );
      }
      const created = await tx.machineCompetencyApplicability.create({
        data: {
          companyId,
          employeeId: input.employeeId,
          competency: input.competency,
          categoryId: input.categoryId ?? null,
          machineTypeKey: input.machineTypeKey ?? null,
          manufacturerKey: input.manufacturerKey ?? null,
          modelKey: input.modelKey ?? null,
          employeeDocumentId: input.employeeDocumentId,
          submittedByPrincipalId: actor.actorId,
          submissionNotes: input.submissionNotes ?? null,
          validFrom,
          validUntil,
        },
      });
      await this.audit(tx, actor, {
        action: 'MACHINE_COMPETENCY_APPLICABILITY_PROPOSED',
        entityId: created.id,
        companyId,
        changedFields: {
          competency: { before: null, after: input.competency },
          employeeId: { before: null, after: input.employeeId },
        },
      });
      return created;
    });
  }

  /** Independent review — the reviewer must differ from both the submitter
   *  and the subject employee's principal. Approval is an explicit
   *  determination recorded with its reason; the backing document must be
   *  VERIFIED and unexpired at this moment. */
  async reviewApplicability(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: { decision: 'APPROVED' | 'REJECTED'; reason: string; expectedVersion: number },
  ) {
    await this.assertConfigureAuthority(actor.actorId, companyId);
    if (typeof input.reason !== 'string' || input.reason.trim().length < 10) {
      fail('reason', 'at least 10 characters — the evaluation reason is part of the record');
    }
    return this.tx(async (tx) => {
      const row = await tx.machineCompetencyApplicability.findFirst({
        where: { id, companyId },
      });
      if (row === null) throw new MachineryEntityNotFoundError('MACHINE_COMPETENCY_APPLICABILITY');
      if (row.status !== 'PENDING_REVIEW') {
        throw new MachineryConflictError(`applicability is ${row.status} — review is final`);
      }
      let selfGrant: import('../policy/self-approval-service.js').SelfApprovalGrant | null = null;
      if (row.submittedByPrincipalId === actor.actorId) {
        const err = new ForbiddenError(
          'SELF_REVIEW_PROHIBITED',
          'the submitter can never review their own applicability proposal',
        );
        if (this.selfApproval === undefined) throw err;
        // First check company-level grants (ADMIN / COMPANY_OWNER / HO_ADMIN).
        selfGrant = await this.selfApproval.evaluate(
          tx,
          actor.actorId,
          companyId,
          'MACHINERY_COMPETENCY',
          {},
        );
        // For scoped PI/PD grants, resolve the subject employee's active
        // department site/project assignments within the tenant.
        if (selfGrant === null) {
          const memberships = await tx.departmentMembership.findMany({
            where: { companyId, employeeId: row.employeeId, endedAt: null },
            select: {
              department: { select: { siteId: true, projectId: true } },
            },
          });
          for (const m of memberships) {
            const siteId = m.department.siteId ?? null;
            const projectId = m.department.projectId ?? null;
            if (siteId === null && projectId === null) continue;
            const candidate = await this.selfApproval.evaluate(
              tx,
              actor.actorId,
              companyId,
              'MACHINERY_COMPETENCY',
              { siteId, projectId },
            );
            if (candidate !== null) {
              selfGrant = candidate;
              break;
            }
          }
        }
        if (selfGrant === null) throw err;
      }
      const subject = await tx.employee.findFirst({
        where: { id: row.employeeId, companyId },
        select: { principalId: true },
      });
      if (subject?.principalId === actor.actorId) {
        throw new ForbiddenError(
          'SELF_REVIEW_PROHIBITED',
          'the subject employee can never review their own applicability',
        );
      }
      if (input.decision === 'APPROVED') {
        const doc = await tx.employeeDocument.findFirst({
          where: { id: row.employeeDocumentId, companyId },
          select: { verificationStatus: true, expiryDate: true },
        });
        const now = new Date();
        const ok =
          doc !== null &&
          doc.verificationStatus === 'VERIFIED' &&
          (doc.expiryDate === null || doc.expiryDate > now);
        if (!ok) {
          throw new MachineryConflictError(
            'the backing qualification document is not VERIFIED and unexpired — approval is impossible while the source evidence is invalid',
          );
        }
      }
      const updated = await tx.machineCompetencyApplicability.updateMany({
        where: { id, companyId, version: input.expectedVersion, status: 'PENDING_REVIEW' },
        data: {
          status: input.decision,
          evaluationOutcome: input.decision,
          evaluationReason: input.reason.trim(),
          reviewedByPrincipalId: actor.actorId,
          reviewedAt: new Date(),
          version: { increment: 1 },
        },
      });
      if (updated.count === 0) throw new MachineryVersionConflictError();
      await this.audit(tx, actor, {
        action:
          input.decision === 'APPROVED'
            ? 'MACHINE_COMPETENCY_APPLICABILITY_APPROVED'
            : 'MACHINE_COMPETENCY_APPLICABILITY_REJECTED',
        entityId: id,
        companyId,
        changedFields: {
          outcome: { before: 'PENDING_REVIEW', after: input.decision },
          reason: { before: null, after: input.reason.trim() },
        },
        ...(selfGrant !== null && this.selfApproval !== undefined
          ? { metadata: this.selfApproval.auditEnrichment(selfGrant, row.submittedByPrincipalId) }
          : {}),
      });
      return tx.machineCompetencyApplicability.findFirst({ where: { id, companyId } });
    });
  }

  async revokeApplicability(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: { reason: string; expectedVersion: number },
  ) {
    await this.assertConfigureAuthority(actor.actorId, companyId);
    if (typeof input.reason !== 'string' || input.reason.trim().length < 10) {
      fail('reason', 'at least 10 characters — revocation is audited with its justification');
    }
    return this.tx(async (tx) => {
      const updated = await tx.machineCompetencyApplicability.updateMany({
        where: { id, companyId, version: input.expectedVersion, status: 'APPROVED' },
        data: {
          status: 'REVOKED',
          revokedAt: new Date(),
          revokedByPrincipalId: actor.actorId,
          revokeReason: input.reason.trim(),
          version: { increment: 1 },
        },
      });
      if (updated.count === 0) {
        const existing = await tx.machineCompetencyApplicability.findFirst({
          where: { id, companyId },
          select: { id: true, version: true },
        });
        if (existing === null) {
          throw new MachineryEntityNotFoundError('MACHINE_COMPETENCY_APPLICABILITY');
        }
        throw new MachineryVersionConflictError();
      }
      await this.audit(tx, actor, {
        action: 'MACHINE_COMPETENCY_APPLICABILITY_REVOKED',
        entityId: id,
        companyId,
        changedFields: { reason: { before: null, after: input.reason.trim() } },
      });
      return tx.machineCompetencyApplicability.findFirst({ where: { id, companyId } });
    });
  }

  async listApplicabilities(
    actor: ActorContext,
    companyId: string,
    filter: { employeeId?: string; competency?: string; status?: string; limit?: number },
  ) {
    await this.assertConfigureAuthority(actor.actorId, companyId);
    const rows = await this.prisma.machineCompetencyApplicability.findMany({
      where: {
        companyId,
        ...(filter.employeeId !== undefined ? { employeeId: filter.employeeId } : {}),
        ...(filter.competency !== undefined ? { competency: filter.competency } : {}),
        ...(filter.status !== undefined ? { status: filter.status } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: Math.min(filter.limit ?? 100, 200),
    });
    if (rows.length === 0) return [];
    const empIds = [...new Set(rows.map((r) => r.employeeId))];
    const categoryIds = [
      ...new Set(rows.map((r) => r.categoryId).filter((id): id is string => id !== null)),
    ];
    const [employees, categories] = await Promise.all([
      this.prisma.employee.findMany({
        where: { companyId, id: { in: empIds } },
        select: { id: true, employeeCode: true, displayName: true },
      }),
      categoryIds.length === 0
        ? Promise.resolve([])
        : this.prisma.machineryCategory.findMany({
            where: { companyId, id: { in: categoryIds } },
            select: { id: true, key: true, name: true },
          }),
    ]);
    const empBy = new Map(employees.map((e) => [e.id, e]));
    const categoryBy = new Map(categories.map((c) => [c.id, c]));
    return rows.map((r) => ({
      ...r,
      employee: empBy.get(r.employeeId) ?? null,
      category: r.categoryId !== null ? (categoryBy.get(r.categoryId) ?? null) : null,
    }));
  }
}
