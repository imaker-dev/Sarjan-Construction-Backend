// Machine Work Evidence M6 — requester-side completion review.
//
// Authority truths:
//   - Review authority is NEVER a stored principal id alone. Every decision
//     re-resolves the reviewer set live: the requester/responsible must be
//     an ACTIVE employee, a current member of the requesting department,
//     and hold MACHINERY_COMPLETION_REVIEW effectively at that department
//     RIGHT NOW (membership and disabled overrides included).
//   - Delegates are explicitly appointed per-allocation; the grant never
//     targets its own creator, and a machinery user cannot manufacture
//     requester approval — the delegate must independently hold the review
//     operation at the requesting department at decision time.
//   - When the original requester departs (inactive or membership ended),
//     review routes to the responsible employee, then to an appointed
//     PI/PD replacement — each with audited assignment.
//   - No reviewer may decide on a revision they submitted or contributed
//     to — the prohibition covers every contributor id on the revision.
//   - Machinery cannot bypass requester review: the only non-requester
//     close path is DISPUTE resolution by an independent resolver holding
//     MACHINERY_COMPLETION_DISPUTE_RESOLVE — never a generic correction op.
//
// Decision truths:
//   - A decision binds the exact (revision, contentHash) it reviewed.
//     Updated evidence invalidates stale review attempts — deciding on a
//     superseded revision is a 409 conflict.
//   - ACCEPT_AND_CLOSE sets workAcceptedAt under the machine row lock —
//     the same lock acceptance takes when probing the rebooking block, so
//     the two can never interleave.

import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import type { ActorContext } from '../organization/types.js';
import { auditEntry } from '../organization/service.js';
import { AppError, ForbiddenError } from '../../common/errors/app-error.js';
import {
  MachineryEntityNotFoundError,
} from './errors.js';
import { fail } from './validation.js';
import type { OperatorOperationAccess } from './operator-service.js';

export const OP_COMPLETION_REVIEW = 'MACHINERY_COMPLETION_REVIEW';
export const OP_COMPLETION_REVIEW_DELEGATE = 'MACHINERY_COMPLETION_REVIEW_DELEGATE';
export const OP_COMPLETION_DISPUTE_RESOLVE = 'MACHINERY_COMPLETION_DISPUTE_RESOLVE';

type Tx = Prisma.TransactionClient;

const ALLOCATION_SELECT = {
  id: true, code: true, machineId: true, siteId: true, projectId: true,
  machineryDepartmentId: true, requestingDepartmentId: true,
  workReportRequired: true, completionReviewStatus: true,
  workAcceptedAt: true, workAcceptedByPrincipalId: true,
  returnConfirmedAt: true, status: true, version: true, headOfficeId: true,
  requestId: true, operatorEmployeeId: true,
} satisfies Prisma.MachineAllocationSelect;

type AllocationRow = Prisma.MachineAllocationGetPayload<{ select: typeof ALLOCATION_SELECT }>;

export type ReviewerBasis = 'REQUESTER' | 'RESPONSIBLE' | 'DELEGATE' | 'PI_PD_REPLACEMENT';

interface ReviewerResolution {
  basis: ReviewerBasis;
  employeeId: string;
}

export class MachineCompletionReviewService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly ops: OperatorOperationAccess,
    private readonly oversightCoverage?: import('./work-report-service.js').SiteOversightCoverage,
    /** Company self-approval policy — absent means self-review is always
     *  denied (fail-closed, identical to an all-off policy). */
    private readonly selfApproval?: import('../policy/self-approval-service.js').SelfApprovalPolicyService,
  ) {}

  private sapMeta(
    grant: import('../policy/self-approval-service.js').SelfApprovalGrant | null,
    creatorPrincipalId: string | null,
  ): Record<string, Prisma.InputJsonValue> {
    if (grant === null || this.selfApproval === undefined) return {};
    return this.selfApproval.auditEnrichment(grant, creatorPrincipalId);
  }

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

  private async lockMachine(tx: Tx, companyId: string, machineId: string): Promise<void> {
    await tx.$executeRaw`SELECT "id" FROM "Machine" WHERE "id" = ${machineId}::uuid AND "companyId" = ${companyId}::uuid FOR UPDATE`;
  }

  private async loadAllocation(companyId: string, allocationId: string): Promise<AllocationRow> {
    const a = await this.prisma.machineAllocation.findFirst({
      where: { id: allocationId, companyId },
      select: ALLOCATION_SELECT,
    });
    if (a === null) throw new MachineryEntityNotFoundError('MACHINE_ALLOCATION');
    return a;
  }

  /** Live authority check: the employee must currently hold the review
   *  operation at the requesting department. Disabled overrides and
   *  membership departure are fully honoured by the shared resolution. */
  private async holdsReviewOp(
    companyId: string,
    employeeId: string,
    requestingDepartmentId: string,
  ): Promise<boolean> {
    const ops = await this.ops.effectiveOperationsAtDepartment(companyId, employeeId, requestingDepartmentId);
    return ops.includes(OP_COMPLETION_REVIEW);
  }

  /** Is the employee a current member of the requesting department? */
  private async isCurrentMember(
    tx: Tx,
    companyId: string,
    employeeId: string,
    departmentId: string,
  ): Promise<boolean> {
    const now = new Date();
    const count = await tx.departmentMembership.count({
      where: {
        companyId,
        employeeId,
        departmentId,
        startedAt: { lte: now },
        OR: [{ endedAt: null }, { endedAt: { gt: now } }],
      },
    });
    return count > 0;
  }

  /** Resolve the caller's review basis for this allocation — or null when
   *  they hold no review authority. Live resolution order:
   *    1. original requester (active member + live op)
   *    2. responsible employee of record (active member + live op)
   *    3. ACTIVE delegate grant (live op required on top)
   *    4. ACTIVE PI/PD replacement grant (live op required on top)
   *  A departed requester does not block the chain — authority falls
   *  through to the next basis. */
  private async resolveReviewerBasis(
    tx: Tx,
    companyId: string,
    actorPrincipalId: string,
    employeeId: string,
    allocation: AllocationRow,
  ): Promise<ReviewerResolution | null> {
    if (allocation.requestId === null) return null;
    const request = await tx.machineRequest.findFirst({
      where: { id: allocation.requestId, companyId },
      select: {
        requesterPrincipalId: true,
        requesterEmployeeId: true,
        responsibleEmployeeId: true,
      },
    });
    if (request === null) return null;

    const memberNow = await this.isCurrentMember(tx, companyId, employeeId, allocation.requestingDepartmentId);
    const opNow = memberNow && (await this.holdsReviewOp(companyId, employeeId, allocation.requestingDepartmentId));

    if (
      request.requesterPrincipalId === actorPrincipalId &&
      request.requesterEmployeeId === employeeId &&
      opNow
    ) {
      return { basis: 'REQUESTER', employeeId };
    }
    if (
      request.responsibleEmployeeId === employeeId &&
      opNow
    ) {
      return { basis: 'RESPONSIBLE', employeeId };
    }
    const grant = await tx.machineCompletionReviewDelegate.findFirst({
      where: {
        companyId,
        allocationId: allocation.id,
        delegateEmployeeId: employeeId,
        status: 'ACTIVE',
      },
      select: { kind: true },
    });
    if (grant !== null && opNow) {
      return { basis: grant.kind === 'PI_PD_REPLACEMENT' ? 'PI_PD_REPLACEMENT' : 'DELEGATE', employeeId };
    }
    return null;
  }

  // ------------------------------------------------------------------
  // Reviewer inbox — follows the CURRENT authorized reviewer
  // ------------------------------------------------------------------

  /** Allocations whose completion review is actionable by the caller right
   *  now. The inbox never keys on a stored principal id — each row is
   *  re-resolved live, so departure/delegation changes reflect immediately. */
  async inbox(
    actor: ActorContext,
    companyId: string,
    filter: { cursor?: string | undefined; limit: number },
  ) {
    const emp = await this.requireEmployee(actor, companyId);
    // Candidates: review-pending allocations in departments where the
    // caller currently holds the review op. Membership+op resolution is
    // constant-query via the batch evaluator.
    const memberships = await this.prisma.departmentMembership.findMany({
      where: {
        companyId,
        employeeId: emp.id,
        startedAt: { lte: new Date() },
        OR: [{ endedAt: null }, { endedAt: { gt: new Date() } }],
      },
      select: { departmentId: true },
    });
    const deptIds = memberships.map((m) => m.departmentId);
    if (deptIds.length === 0) return { items: [], nextCursor: null };
    const opDepts = await this.ops.departmentsWhereOperationEffective(
      actor, companyId, OP_COMPLETION_REVIEW, deptIds,
    );
    // Delegate-granted allocations are inbox candidates even when the
    // delegate is not a member of the requesting department — the grant
    // plus the live op is the authority.
    const delegated = await this.prisma.machineCompletionReviewDelegate.findMany({
      where: { companyId, delegateEmployeeId: emp.id, status: 'ACTIVE' },
      select: { allocationId: true },
    });
    const cursor = decodeInboxCursor(filter.cursor);
    const delegatedIds = delegated.map((d) => d.allocationId);
    const rows = await this.prisma.machineAllocation.findMany({
      where: {
        companyId,
        workReportRequired: true,
        completionReviewStatus: { in: ['PENDING_REVIEW', 'DISPUTED'] },
        AND: [
          {
            OR: [
              { requestingDepartmentId: { in: [...opDepts] } },
              ...(delegatedIds.length > 0 ? [{ id: { in: delegatedIds } }] : []),
            ],
          },
          ...(cursor !== null
            ? [
                {
                  OR: [
                    { createdAt: { lt: cursor.createdAt } },
                    { createdAt: cursor.createdAt, id: { lt: cursor.id } },
                  ],
                },
              ]
            : []),
        ],
      },
      select: {
        id: true, code: true, machineId: true, siteId: true,
        completionReviewStatus: true, reservedStartAt: true, reservedEndAt: true,
        workFinishedAt: true, returnConfirmedAt: true, createdAt: true,
        machine: { select: { code: true, name: true } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: filter.limit + 1,
    });
    const page = rows.slice(0, filter.limit);
    // Live re-resolution per row: drop rows where the caller's authority
    // does not actually resolve (e.g. op inherited at the dept but the
    // caller IS the submitter — the self-review prohibition is enforced at
    // decision time; the inbox still shows the row as actionable-by-someone
    // only when the caller can act).
    const items = [];
    for (const row of page) {
      const full = await this.prisma.machineAllocation.findFirst({
        where: { id: row.id, companyId },
        select: ALLOCATION_SELECT,
      });
      if (full === null) continue;
      const basis = await this.prisma.$transaction(async (tx) =>
        this.resolveReviewerBasis(tx as Tx, companyId, actor.actorId, emp.id, full),
      );
      if (basis === null) continue;
      // Self-review pre-filter: hide rows where the caller is the submitter
      // or a contributor of the current revision — they can never act.
      const report = await this.prisma.machineAllocationWorkReport.findFirst({
        where: { companyId, allocationId: row.id, kind: 'COMPLETION' },
        select: { id: true, currentRevision: true },
      });
      if (report !== null) {
        const revision = await this.prisma.machineAllocationWorkReportRevision.findFirst({
          where: { companyId, reportId: report.id, revision: report.currentRevision },
          select: { submittedByEmployeeId: true, contributorEmployeeIds: true },
        });
        if (
          revision !== null &&
          (revision.submittedByEmployeeId === emp.id || revision.contributorEmployeeIds.includes(emp.id))
        ) {
          continue;
        }
      }
      items.push({
        allocationId: row.id,
        allocationCode: row.code,
        machineId: row.machineId,
        machineCode: row.machine.code,
        machineName: row.machine.name,
        siteId: row.siteId,
        completionReviewStatus: row.completionReviewStatus,
        reviewerBasis: basis.basis,
        reservedStartAt: row.reservedStartAt.toISOString(),
        reservedEndAt: row.reservedEndAt.toISOString(),
        workFinishedAt: row.workFinishedAt?.toISOString() ?? null,
        returnConfirmedAt: row.returnConfirmedAt?.toISOString() ?? null,
      });
    }
    const lastRow = page.at(-1);
    const nextCursor = rows.length > filter.limit && lastRow !== undefined
      ? Buffer.from(JSON.stringify({ c: lastRow.createdAt.toISOString(), i: lastRow.id }), 'utf8').toString('base64url')
      : null;
    return { items, nextCursor };
  }

  // ------------------------------------------------------------------
  // Decision — binds the exact revision + content hash
  // ------------------------------------------------------------------

  async decide(
    actor: ActorContext,
    companyId: string,
    allocationId: string,
    input: {
      reportId: string;
      revision: number;
      contentHash: string;
      decision: 'ACCEPT_AND_CLOSE' | 'RETURN_FOR_CORRECTION' | 'DISPUTE_OPENED';
      remarks?: string | undefined;
      idempotencyKey: string;
    },
  ) {
    const emp = await this.requireEmployee(actor, companyId);
    const a0 = await this.loadAllocation(companyId, allocationId);
    if (!a0.workReportRequired) {
      throw new AppError(409, 'WORK_REPORT_NOT_REQUIRED', 'this allocation has no work-evidence review lifecycle');
    }
    if ((input.decision === 'RETURN_FOR_CORRECTION' || input.decision === 'DISPUTE_OPENED') &&
        (input.remarks === undefined || input.remarks.trim().length < 10)) {
      fail('remarks', 'remarks of at least 10 characters are required for return and dispute decisions');
    }
    try {
      return await this.tx(async (tx) => {
        await this.lockMachine(tx, companyId, a0.machineId);
        // Idempotent replay — the decision event IS the receipt.
        const priorEvents = await tx.machineAllocationEvent.findMany({
          where: { companyId, allocationId, action: 'COMPLETION_REVIEW_DECIDED' },
          select: { payloadJson: true },
          take: 50,
        });
        const commandKey = `review-decide:${input.idempotencyKey}`;
        for (const evt of priorEvents) {
          const p = evt.payloadJson as { commandKey?: string; decision?: string; reviewId?: string } | null;
          if (p?.commandKey === commandKey) {
            return { reviewId: p.reviewId, decision: p.decision, replayed: true };
          }
        }

        // --- authority: live resolution, never stored ids ---------------
        const basis = await this.resolveReviewerBasis(tx, companyId, actor.actorId, emp.id, a0);
        if (basis === null) {
          throw new ForbiddenError(
            'REVIEWER_NOT_AUTHORIZED',
            'you are not an authorized reviewer for this completion report — authority requires the requester, responsible, an active delegate, or an appointed replacement, each holding the review operation at the requesting department right now',
          );
        }

        // --- the report revision must be the CURRENT one ----------------
        const report = await tx.machineAllocationWorkReport.findFirst({
          where: { id: input.reportId, companyId, allocationId, kind: 'COMPLETION' },
          select: { id: true, currentRevision: true },
        });
        if (report === null) throw new MachineryEntityNotFoundError('MACHINE_WORK_REPORT');
        if (report.currentRevision !== input.revision) {
          throw new AppError(
            409,
            'REVIEW_STALE_REVISION',
            `the report is now at revision ${report.currentRevision} — updated evidence invalidates this review attempt; reload and review the current revision`,
          );
        }
        const revision = await tx.machineAllocationWorkReportRevision.findFirst({
          where: { companyId, reportId: report.id, revision: input.revision },
          select: {
            id: true, contentHash: true, submittedByEmployeeId: true,
            contributorEmployeeIds: true, completionState: true,
          },
        });
        if (revision === null) throw new MachineryEntityNotFoundError('MACHINE_WORK_REPORT_REVISION');
        if (revision.contentHash !== input.contentHash) {
          throw new AppError(409, 'REVIEW_STALE_REVISION', 'the content hash does not match the current revision — reload and retry');
        }

        // --- self-review prohibition: submitter + every contributor -----
        let selfGrant: import('../policy/self-approval-service.js').SelfApprovalGrant | null = null;
        if (
          revision.submittedByEmployeeId === emp.id ||
          revision.contributorEmployeeIds.includes(emp.id)
        ) {
          const err = new ForbiddenError(
            'REVIEW_SELF_PROHIBITED',
            'no reviewer may approve their own submitted report or any revision to which they contributed',
          );
          if (this.selfApproval === undefined) throw err;
          selfGrant = await this.selfApproval.enforceSelfApproval(
            tx,
            actor,
            companyId,
            'MACHINERY_WORK_REPORT',
            { projectId: a0.projectId, siteId: a0.siteId },
            err,
          );
        }

        // --- review-state machine ----------------------------------------
        const latest = await tx.machineAllocation.findFirstOrThrow({
          where: { id: allocationId, companyId },
          select: { completionReviewStatus: true, version: true, workAcceptedAt: true, returnConfirmedAt: true },
        });
        if (latest.completionReviewStatus !== 'PENDING_REVIEW') {
          throw new AppError(
            409,
            'REVIEW_NOT_PENDING',
            `the completion review is ${latest.completionReviewStatus} — decisions are accepted only while PENDING_REVIEW`,
          );
        }

        const now = new Date();
        const reviewId = randomUUID();
        const toStatus =
          input.decision === 'ACCEPT_AND_CLOSE' ? 'ACCEPTED'
          : input.decision === 'RETURN_FOR_CORRECTION' ? 'RETURNED'
          : 'DISPUTED';
        await tx.machineCompletionReview.create({
          data: {
            id: reviewId,
            companyId,
            allocationId,
            reportId: report.id,
            revision: input.revision,
            contentHash: input.contentHash,
            decision: input.decision,
            remarks: input.remarks?.trim() ?? '',
            reviewerPrincipalId: actor.actorId,
            reviewerEmployeeId: emp.id,
            reviewerBasis: basis.basis,
            createdAt: now,
          },
        });
        await tx.machineAllocation.updateMany({
          where: { id: allocationId, companyId, completionReviewStatus: 'PENDING_REVIEW' },
          data: {
            completionReviewStatus: toStatus,
            ...(input.decision === 'ACCEPT_AND_CLOSE'
              ? { workAcceptedAt: now, workAcceptedByPrincipalId: actor.actorId }
              : {}),
            version: { increment: 1 },
          },
        });
        await tx.machineAllocationEvent.create({
          data: {
            companyId,
            allocationId,
            headOfficeId: a0.headOfficeId,
            actorPrincipalId: actor.actorId,
            action: 'COMPLETION_REVIEW_DECIDED',
            fromStatus: a0.status,
            toStatus: a0.status,
            payloadJson: {
              commandKey,
              reviewId,
              decision: input.decision,
              revision: input.revision,
              contentHash: input.contentHash,
              reviewerBasis: basis.basis,
              remarks: input.remarks?.trim() ?? null,
              workAcceptedAt: input.decision === 'ACCEPT_AND_CLOSE' ? now.toISOString() : null,
              ...(selfGrant !== null
                ? {
                    ...this.sapMeta(selfGrant, null),
                    creatorEmployeeId: revision.submittedByEmployeeId,
                    deciderPrincipalId: actor.actorId,
                  }
                : {}),
            } as never,
          },
        });
        await tx.auditLog.create({
          data: auditEntry(actor, {
            companyId,
            action: `MACHINE_COMPLETION_REVIEW_${input.decision}`,
            entityType: 'MACHINE_ALLOCATION',
            entityId: allocationId,
            statusBefore: 'PENDING_REVIEW',
            statusAfter: toStatus,
            metadata: {
              allocationCode: a0.code, reviewId, revision: input.revision,
              reviewerBasis: basis.basis,
            },
          }) as never,
        });
        // Notify the machinery side + report submitter — the decision
        // audience is computed inside the transaction.
        const audience = await this.decisionAudience(tx, companyId, a0, actor.actorId);
        if (audience.length > 0) {
          await tx.outboxEvent.create({
            data: {
              companyId,
              eventType: `MACHINE_COMPLETION_REVIEW_${input.decision}`,
              aggregateType: 'MACHINE_ALLOCATION',
              aggregateId: allocationId,
              eventKey: `malloc:${allocationId}:review-${input.decision.toLowerCase()}:${input.revision}`,
              payload: {
                recipientPrincipalIds: audience,
                summary: {
                  allocationId,
                  allocationCode: a0.code,
                  machineId: a0.machineId,
                  siteId: a0.siteId,
                  decision: input.decision,
                  revision: String(input.revision),
                  appPath: `/machinery-allocations/${allocationId}`,
                },
              } as never,
            },
          });
        }
        return {
          reviewId,
          decision: input.decision,
          completionReviewStatus: toStatus,
          workAcceptedAt: input.decision === 'ACCEPT_AND_CLOSE' ? now.toISOString() : null,
          replayed: false,
        };
      });
    } catch (e) {
      if (e instanceof AppError) throw e;
      if ((e as { code?: string }).code === 'P2002') {
        throw new AppError(409, 'REVIEW_ALREADY_RECORDED', 'a decision for this revision was already recorded');
      }
      throw e instanceof Error ? e : new AppError(500, 'MACHINERY_ERROR', String(e));
    }
  }

  // ------------------------------------------------------------------
  // Dispute resolution — independent authorized resolver only
  // ------------------------------------------------------------------

  /** A disputed review resolves in exactly two ways: DISPUTE_ACCEPT (the
   *  work is accepted despite the dispute — the closure completes) or
   *  DISPUTE_REQUIRE_CORRECTION (back to RETURNED for correction). The
   *  resolver must hold the dispute-resolve operation at the machinery
   *  department, must not be the submitter/contributor, and must not be a
   *  reviewer who opened the dispute — independence is structural. */
  async resolveDispute(
    actor: ActorContext,
    companyId: string,
    allocationId: string,
    input: {
      decision: 'DISPUTE_ACCEPT' | 'DISPUTE_REQUIRE_CORRECTION';
      remarks: string;
      idempotencyKey: string;
    },
  ) {
    const emp = await this.requireEmployee(actor, companyId);
    const a0 = await this.loadAllocation(companyId, allocationId);
    if (input.remarks.trim().length < 10) {
      fail('remarks', 'resolution remarks of at least 10 characters are required');
    }
    await this.ops.assertOperationAtDepartment(actor, companyId, a0.machineryDepartmentId, OP_COMPLETION_DISPUTE_RESOLVE);
    return this.tx(async (tx) => {
      await this.lockMachine(tx, companyId, a0.machineId);
      const latest = await tx.machineAllocation.findFirstOrThrow({
        where: { id: allocationId, companyId },
        select: { completionReviewStatus: true },
      });
      if (latest.completionReviewStatus !== 'DISPUTED') {
        throw new AppError(409, 'NOT_DISPUTED', `the completion review is ${latest.completionReviewStatus} — only DISPUTED reviews can be resolved`);
      }
      const report = await tx.machineAllocationWorkReport.findFirst({
        where: { companyId, allocationId, kind: 'COMPLETION' },
        select: { id: true, currentRevision: true },
      });
      if (report === null) throw new MachineryEntityNotFoundError('MACHINE_WORK_REPORT');
      const revision = await tx.machineAllocationWorkReportRevision.findFirst({
        where: { companyId, reportId: report.id, revision: report.currentRevision },
        select: { contentHash: true, submittedByEmployeeId: true, contributorEmployeeIds: true },
      });
      if (revision === null) throw new MachineryEntityNotFoundError('MACHINE_WORK_REPORT_REVISION');
      if (revision.submittedByEmployeeId === emp.id || revision.contributorEmployeeIds.includes(emp.id)) {
        throw new ForbiddenError('REVIEW_SELF_PROHIBITED', 'the resolver must be independent of the report');
      }
      // Independence from the dispute opener.
      const disputeReview = await tx.machineCompletionReview.findFirst({
        where: { companyId, allocationId, decision: 'DISPUTE_OPENED' },
        orderBy: { createdAt: 'desc' },
        select: { reviewerPrincipalId: true },
      });
      if (disputeReview?.reviewerPrincipalId === actor.actorId) {
        throw new ForbiddenError('RESOLVER_NOT_INDEPENDENT', 'the dispute opener cannot resolve their own dispute');
      }
      const now = new Date();
      const reviewId = randomUUID();
      const toStatus = input.decision === 'DISPUTE_ACCEPT' ? 'ACCEPTED' : 'RETURNED';
      await tx.machineCompletionReview.create({
        data: {
          id: reviewId,
          companyId,
          allocationId,
          reportId: report.id,
          revision: report.currentRevision,
          contentHash: revision.contentHash,
          decision: input.decision,
          remarks: input.remarks.trim(),
          reviewerPrincipalId: actor.actorId,
          reviewerEmployeeId: emp.id,
          reviewerBasis: 'DISPUTE_RESOLVER',
          createdAt: now,
        },
      });
      await tx.machineAllocation.updateMany({
        where: { id: allocationId, companyId, completionReviewStatus: 'DISPUTED' },
        data: {
          completionReviewStatus: toStatus,
          ...(input.decision === 'DISPUTE_ACCEPT'
            ? { workAcceptedAt: now, workAcceptedByPrincipalId: actor.actorId }
            : {}),
          version: { increment: 1 },
        },
      });
      await tx.machineAllocationEvent.create({
        data: {
          companyId,
          allocationId,
          headOfficeId: a0.headOfficeId,
          actorPrincipalId: actor.actorId,
          action: 'COMPLETION_DISPUTE_RESOLVED',
          fromStatus: a0.status,
          toStatus: a0.status,
          payloadJson: {
            commandKey: `dispute-resolve:${input.idempotencyKey}`,
            reviewId,
            decision: input.decision,
            revision: report.currentRevision,
            remarks: input.remarks.trim(),
            workAcceptedAt: input.decision === 'DISPUTE_ACCEPT' ? now.toISOString() : null,
          } as never,
        },
      });
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: `MACHINE_COMPLETION_${input.decision}`,
          entityType: 'MACHINE_ALLOCATION',
          entityId: allocationId,
          statusBefore: 'DISPUTED',
          statusAfter: toStatus,
          metadata: { allocationCode: a0.code, reviewId },
        }) as never,
      });
      const audience = await this.decisionAudience(tx, companyId, a0, actor.actorId);
      // The disputing reviewer also learns the outcome.
      if (disputeReview !== null && !audience.includes(disputeReview.reviewerPrincipalId)) {
        audience.push(disputeReview.reviewerPrincipalId);
      }
      if (audience.length > 0) {
        await tx.outboxEvent.create({
          data: {
            companyId,
            eventType: `MACHINE_COMPLETION_${input.decision}`,
            aggregateType: 'MACHINE_ALLOCATION',
            aggregateId: allocationId,
            eventKey: `malloc:${allocationId}:${input.decision.toLowerCase()}:${report.currentRevision}`,
            payload: {
              recipientPrincipalIds: audience,
              summary: {
                allocationId,
                allocationCode: a0.code,
                machineId: a0.machineId,
                siteId: a0.siteId,
                decision: input.decision,
                appPath: `/machinery-allocations/${allocationId}`,
              },
            } as never,
          },
        });
      }
      return {
        reviewId,
        decision: input.decision,
        completionReviewStatus: toStatus,
        workAcceptedAt: input.decision === 'DISPUTE_ACCEPT' ? now.toISOString() : null,
      };
    });
  }

  // ------------------------------------------------------------------
  // Delegation
  // ------------------------------------------------------------------

  /** Appoint a review delegate for one allocation. The appointer must be
   *  the requester or responsible of record holding the delegate operation
   *  live. The grant never targets its own creator; the appointee must be
   *  an ACTIVE in-scope employee — and must independently hold the review
   *  operation at the requesting department at decision time (checked then,
   *  not assumed now). A machinery user who is neither requester nor
   *  responsible cannot appoint — requester approval cannot be manufactured. */
  async appointDelegate(
    actor: ActorContext,
    companyId: string,
    allocationId: string,
    input: { delegateEmployeeId: string; note?: string | undefined },
  ) {
    const emp = await this.requireEmployee(actor, companyId);
    const a0 = await this.loadAllocation(companyId, allocationId);
    if (input.delegateEmployeeId === emp.id) {
      throw new ForbiddenError('SELF_DELEGATION_DENIED', 'a delegate grant cannot target its own creator');
    }
    return this.tx(async (tx) => {
      if (a0.requestId === null) throw new MachineryEntityNotFoundError('MACHINE_REQUEST');
      const request = await tx.machineRequest.findFirst({
        where: { id: a0.requestId, companyId },
        select: { requesterEmployeeId: true, responsibleEmployeeId: true },
      });
      if (request === null) throw new MachineryEntityNotFoundError('MACHINE_REQUEST');
      const isRequesterOrResponsible =
        request.requesterEmployeeId === emp.id || request.responsibleEmployeeId === emp.id;
      if (!isRequesterOrResponsible) {
        throw new ForbiddenError(
          'DELEGATE_NOT_AUTHORIZED',
          'only the requester or responsible of record can appoint a review delegate',
        );
      }
      const memberNow = await this.isCurrentMember(tx, companyId, emp.id, a0.requestingDepartmentId);
      const opNow = memberNow && (await this.holdsDelegateOp(companyId, emp.id, a0.requestingDepartmentId));
      if (!opNow) {
        throw new ForbiddenError(
          'OPERATION_NOT_ASSIGNED',
          'the delegate operation is not effective for you at the requesting department',
        );
      }
      // The appointee must be an active in-scope employee — never a
      // machinery-side workaround. They need not be a member of the
      // requesting department (e.g. a peer manager covering leave), but
      // they must belong to the company and be active.
      const appointee = await tx.employee.findFirst({
        where: { id: input.delegateEmployeeId, companyId, status: 'ACTIVE' },
        select: { id: true },
      });
      if (appointee === null) {
        fail('delegateEmployeeId', 'the delegate must be an active employee of the company');
      }
      const existing = await tx.machineCompletionReviewDelegate.findFirst({
        where: {
          companyId, allocationId, delegateEmployeeId: input.delegateEmployeeId, status: 'ACTIVE',
        },
        select: { id: true },
      });
      if (existing !== null) {
        return { delegateId: existing.id, status: 'ACTIVE', replayed: true };
      }
      const id = randomUUID();
      const now = new Date();
      await tx.machineCompletionReviewDelegate.create({
        data: {
          id,
          companyId,
          allocationId,
          delegateEmployeeId: input.delegateEmployeeId,
          kind: 'DELEGATE',
          status: 'ACTIVE',
          appointedByPrincipalId: actor.actorId,
          appointedAt: now,
          note: input.note?.trim() ?? null,
        },
      });
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_COMPLETION_DELEGATE_APPOINTED',
          entityType: 'MACHINE_COMPLETION_REVIEW_DELEGATE',
          entityId: id,
          statusAfter: 'ACTIVE',
          metadata: { allocationId, allocationCode: a0.code, delegateEmployeeId: input.delegateEmployeeId },
        }) as never,
      });
      // The delegate learns of the assignment through the notification
      // pipeline — recipient-scoped, no sensitive content.
      const appointeePrincipal = await tx.employee.findFirst({
        where: { id: input.delegateEmployeeId, companyId },
        select: { principalId: true },
      });
      if (appointeePrincipal?.principalId != null) {
        await tx.outboxEvent.create({
          data: {
            companyId,
            eventType: 'MACHINE_COMPLETION_DELEGATE_APPOINTED',
            aggregateType: 'MACHINE_ALLOCATION',
            aggregateId: allocationId,
            eventKey: `malloc:${allocationId}:delegate:${id}`,
            payload: {
              recipientPrincipalIds: [appointeePrincipal.principalId],
              summary: {
                allocationId,
                allocationCode: a0.code,
                machineId: a0.machineId,
                siteId: a0.siteId,
                appPath: `/machinery-allocations/${allocationId}`,
              },
            } as never,
          },
        });
      }
      return { delegateId: id, status: 'ACTIVE', replayed: false };
    });
  }

  private async holdsDelegateOp(companyId: string, employeeId: string, departmentId: string): Promise<boolean> {
    const ops = await this.ops.effectiveOperationsAtDepartment(companyId, employeeId, departmentId);
    return ops.includes(OP_COMPLETION_REVIEW_DELEGATE);
  }

  /** Revoke an ACTIVE delegate grant — appointer, delegate themselves, or
   *  machinery administration. Revocation is audited and effective
   *  immediately: subsequent decisions by the delegate fail live resolution. */
  async revokeDelegate(
    actor: ActorContext,
    companyId: string,
    allocationId: string,
    delegateId: string,
  ) {
    const emp = await this.requireEmployee(actor, companyId);
    const a0 = await this.loadAllocation(companyId, allocationId);
    return this.tx(async (tx) => {
      const grant = await tx.machineCompletionReviewDelegate.findFirst({
        where: { id: delegateId, companyId, allocationId, status: 'ACTIVE' },
        select: { id: true, appointedByPrincipalId: true, delegateEmployeeId: true },
      });
      if (grant === null) throw new MachineryEntityNotFoundError('MACHINE_COMPLETION_REVIEW_DELEGATE');
      const isAppointer = grant.appointedByPrincipalId === actor.actorId;
      const isDelegate = grant.delegateEmployeeId === emp.id;
      let authorized = isAppointer || isDelegate;
      if (!authorized && a0.requestId !== null) {
        const request = await tx.machineRequest.findFirst({
          where: { id: a0.requestId, companyId },
          select: { requesterEmployeeId: true, responsibleEmployeeId: true },
        });
        authorized = request !== null &&
          (request.requesterEmployeeId === emp.id || request.responsibleEmployeeId === emp.id);
      }
      if (!authorized) {
        // Machinery administration path — the delegate operation at the
        // machinery department.
        try {
          await this.ops.assertOperationAtDepartment(actor, companyId, a0.machineryDepartmentId, OP_COMPLETION_REVIEW_DELEGATE);
          authorized = true;
        } catch {
          authorized = false;
        }
      }
      if (!authorized) {
        throw new ForbiddenError('DELEGATE_REVOKE_DENIED', 'only the appointer, the delegate, the requester/responsible, or machinery administration can revoke');
      }
      const now = new Date();
      await tx.machineCompletionReviewDelegate.updateMany({
        where: { id: delegateId, companyId, status: 'ACTIVE' },
        data: { status: 'REVOKED', revokedByPrincipalId: actor.actorId, revokedAt: now },
      });
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_COMPLETION_DELEGATE_REVOKED',
          entityType: 'MACHINE_COMPLETION_REVIEW_DELEGATE',
          entityId: delegateId,
          statusBefore: 'ACTIVE',
          statusAfter: 'REVOKED',
          metadata: { allocationId, allocationCode: a0.code },
        }) as never,
      });
      return { delegateId, status: 'REVOKED', revokedAt: now.toISOString() };
    });
  }

  /** PI/PD replacement appointment — a requesting-department authority
   *  (holder of the delegate operation AT THE REQUESTING DEPARTMENT)
   *  appoints an in-scope PI/PD reviewer when the original requester has
   *  departed. Machinery administration can never appoint: the review is
   *  the requesting side's acceptance authority over machinery's work,
   *  so the appointment power stays on the requesting side too — the
   *  delegate operation is deliberately requester-seeded only. Audited;
   *  the appointee must still independently hold the review operation at
   *  the requesting department at decision time. */
  async appointReplacement(
    actor: ActorContext,
    companyId: string,
    allocationId: string,
    input: { delegateEmployeeId: string; note: string },
  ) {
    await this.requireEmployee(actor, companyId);
    const a0 = await this.loadAllocation(companyId, allocationId);
    if (input.note.trim().length < 10) {
      fail('note', 'a replacement justification of at least 10 characters is required');
    }
    await this.ops.assertOperationAtDepartment(actor, companyId, a0.requestingDepartmentId, OP_COMPLETION_REVIEW_DELEGATE);
    return this.tx(async (tx) => {
      // The replacement path exists for genuine departure: the original
      // requester must actually be unavailable — inactive employee or
      // membership ended. Appointing over an available requester is an
      // authority bypass and rejected.
      if (a0.requestId !== null) {
        const request = await tx.machineRequest.findFirst({
          where: { id: a0.requestId, companyId },
          select: { requesterEmployeeId: true, responsibleEmployeeId: true },
        });
        if (request !== null) {
          const requesterEmp = await tx.employee.findFirst({
            where: { id: request.requesterEmployeeId, companyId },
            select: { status: true },
          });
          // "Available" means able to act RIGHT NOW: an active employee
          // who is a current member of the requesting department. An
          // inactive employee can never pass requireEmployee, so treating
          // them as available would trap the review with no possible actor.
          const requesterMember = requesterEmp?.status === 'ACTIVE' &&
            (await this.isCurrentMember(tx, companyId, request.requesterEmployeeId, a0.requestingDepartmentId));
          const responsibleEmp = request.responsibleEmployeeId !== null
            ? await tx.employee.findFirst({
                where: { id: request.responsibleEmployeeId, companyId },
                select: { status: true },
              })
            : null;
          const responsibleMember = responsibleEmp?.status === 'ACTIVE' &&
            request.responsibleEmployeeId !== null &&
            (await this.isCurrentMember(tx, companyId, request.responsibleEmployeeId, a0.requestingDepartmentId));
          if (requesterMember || responsibleMember) {
            throw new AppError(
              409,
              'REPLACEMENT_NOT_NEEDED',
              'the requester or responsible is still available — the replacement path exists only for genuine departure',
            );
          }
        }
      }
      const appointee = await tx.employee.findFirst({
        where: { id: input.delegateEmployeeId, companyId, status: 'ACTIVE' },
        select: { id: true },
      });
      if (appointee === null) {
        fail('delegateEmployeeId', 'the replacement must be an active employee of the company');
      }
      const id = randomUUID();
      const now = new Date();
      await tx.machineCompletionReviewDelegate.create({
        data: {
          id,
          companyId,
          allocationId,
          delegateEmployeeId: input.delegateEmployeeId,
          kind: 'PI_PD_REPLACEMENT',
          status: 'ACTIVE',
          appointedByPrincipalId: actor.actorId,
          appointedAt: now,
          note: input.note.trim(),
        },
      });
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_COMPLETION_REPLACEMENT_APPOINTED',
          entityType: 'MACHINE_COMPLETION_REVIEW_DELEGATE',
          entityId: id,
          statusAfter: 'ACTIVE',
          metadata: { allocationId, allocationCode: a0.code, delegateEmployeeId: input.delegateEmployeeId, kind: 'PI_PD_REPLACEMENT' },
        }) as never,
      });
      return { delegateId: id, status: 'ACTIVE', kind: 'PI_PD_REPLACEMENT' };
    });
  }

  // ------------------------------------------------------------------
  // Review status read — closure/return status for the allocation
  // ------------------------------------------------------------------

  async reviewStatus(actor: ActorContext, companyId: string, allocationId: string) {
    const emp = await this.requireEmployee(actor, companyId);
    const a0 = await this.loadAllocation(companyId, allocationId);
    // Read authority mirrors allocation read: participants only.
    const [machOps, reqOps] = await Promise.all([
      this.ops.effectiveOperationsAtDepartment(companyId, emp.id, a0.machineryDepartmentId),
      this.ops.effectiveOperationsAtDepartment(companyId, emp.id, a0.requestingDepartmentId),
    ]);
    const requester = a0.requestId !== null
      ? await this.prisma.machineRequest.findFirst({
          where: { id: a0.requestId, companyId },
          select: { requesterPrincipalId: true },
        })
      : null;
    const isRequester = requester?.requesterPrincipalId === actor.actorId;
    let readAuthorized = isRequester || machOps.includes('MACHINERY_ALLOCATION_VIEW') || reqOps.includes('MACHINERY_ALLOCATION_VIEW') || reqOps.includes(OP_COMPLETION_REVIEW);
    if (!readAuthorized && this.oversightCoverage !== undefined) {
      // M7 — scoped oversight read (same extension as work reports).
      const coverage = await this.oversightCoverage(actor, companyId);
      readAuthorized = coverage.allSites || coverage.siteIds.has(a0.siteId);
    }
    if (!readAuthorized) {
      throw new ForbiddenError('OPERATION_NOT_ASSIGNED', 'allocation read authority is required');
    }
    const reviews = await this.prisma.machineCompletionReview.findMany({
      where: { companyId, allocationId },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true, revision: true, decision: true, remarks: true,
        reviewerBasis: true, reviewerEmployeeId: true, createdAt: true,
      },
    });
    const delegates = await this.prisma.machineCompletionReviewDelegate.findMany({
      where: { companyId, allocationId },
      orderBy: { appointedAt: 'asc' },
      select: {
        id: true, delegateEmployeeId: true, kind: true, status: true,
        appointedAt: true, revokedAt: true, note: true,
      },
    });
    const closureComplete = a0.workAcceptedAt !== null && a0.returnConfirmedAt !== null;
    return {
      allocationId,
      workReportRequired: a0.workReportRequired,
      completionReviewStatus: a0.completionReviewStatus,
      workAcceptedAt: a0.workAcceptedAt?.toISOString() ?? null,
      returnConfirmedAt: a0.returnConfirmedAt?.toISOString() ?? null,
      closureComplete,
      // The truthful availability statement: physical custody return and
      // requester acceptance are independent truths; both must be present
      // before the machine is bookable again (plus live readiness).
      rebookingBlocked: a0.workReportRequired && a0.returnConfirmedAt !== null && a0.workAcceptedAt === null,
      reviews: reviews.map((r) => ({
        id: r.id,
        revision: r.revision,
        decision: r.decision,
        remarks: r.remarks,
        reviewerBasis: r.reviewerBasis,
        reviewerEmployeeId: r.reviewerEmployeeId,
        createdAt: r.createdAt.toISOString(),
      })),
      delegates: delegates.map((d) => ({
        id: d.id,
        delegateEmployeeId: d.delegateEmployeeId,
        kind: d.kind,
        status: d.status,
        appointedAt: d.appointedAt.toISOString(),
        revokedAt: d.revokedAt?.toISOString() ?? null,
        note: d.note,
      })),
    };
  }

  /** Decision audience: machinery members with the review-visible ops plus
   *  the report submitter — inside the transaction, so authority changes
   *  committed before the decision are respected. */
  private async decisionAudience(
    tx: Tx,
    companyId: string,
    a0: AllocationRow,
    actorId: string,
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
      const ops = await this.ops.effectiveOperationsAtDepartment(companyId, m.employee.id, a0.machineryDepartmentId);
      if (ops.includes('MACHINERY_WORK_REPORT_VIEW')) out.push(m.employee.principalId);
    }
    const report = await tx.machineAllocationWorkReport.findFirst({
      where: { companyId, allocationId: a0.id, kind: 'COMPLETION' },
      select: { submittedByEmployeeId: true },
    });
    if (report?.submittedByEmployeeId != null) {
      const submitter = await tx.employee.findFirst({
        where: { id: report.submittedByEmployeeId, companyId },
        select: { principalId: true },
      });
      if (submitter?.principalId != null && submitter.principalId !== actorId) {
        out.push(submitter.principalId);
      }
    }
    return [...new Set(out)];
  }
}

const INBOX_CURSOR_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function decodeInboxCursor(cursor: string | undefined): { createdAt: Date; id: string } | null {
  if (cursor === undefined || cursor.length === 0) return null;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      c?: unknown;
      i?: unknown;
    };
    if (typeof parsed.c !== 'string' || typeof parsed.i !== 'string') throw new Error('bad');
    if (!INBOX_CURSOR_UUID_RE.test(parsed.i)) throw new Error('bad');
    const createdAt = new Date(parsed.c);
    if (Number.isNaN(createdAt.getTime())) throw new Error('bad');
    return { createdAt, id: parsed.i };
  } catch {
    throw new AppError(422, 'MACHINERY_VALIDATION', 'cursor: malformed cursor');
  }
}
