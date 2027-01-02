// Diesel/Fuel F4 — offline reconciliation cases.
//
// The durable capture path for physically dispensed fuel whose posting failed
// (typically stock-short late syncs). A case stores the EXACT payload the
// operator attempted plus evidence; resolution is one of:
//   POSTED_ISSUE          — a retry succeeded once stock was honestly
//                           replenished (receipt/adjustment). The case links
//                           the resulting issue. Stock is never invented to
//                           permit a retry: the retry runs the full posting
//                           validation, including insufficient-stock rejection.
//   ADJUSTMENT_RECONCILED — the physical truth was captured through the
//                           count+adjustment evidence path instead; the case
//                           links a POSTED adjustment at the same storage.
//   NO_LONGER_REQUIRED    — authorized closure with a substantive note (e.g.
//                           duplicate capture, fuel actually never dispensed).
//
// Separation of duties: the case creator cannot resolve their own case.
// Retry is not a decision — it is a re-execution of the same strict posting.

import { PrismaClient, Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { AppError, ForbiddenError } from '../../../common/errors/app-error.js';
import { auditEntry } from '../../organization/service.js';
import type { ActorContext } from '../../organization/types.js';
import {
  ERR2,
  EVT_FUEL_RECONCILIATION_OPENED,
  EVT_FUEL_RECONCILIATION_RESOLVED,
  OP_FUEL_ISSUE_RECORD,
  OP_FUEL_LEDGER_VIEW,
  OP_FUEL_VARIANCE_REVIEW,
  PERM_FUEL_MANAGE,
  PERM_FUEL_READ,
} from './types.js';
import { runFuelTx } from './tx-retry.js';

type Tx = Prisma.TransactionClient;
type Decimal = Prisma.Decimal;
const Decimal = Prisma.Decimal;
const TX_OPTS = {
  isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
  maxWait: 10_000,
  timeout: 20_000,
};

/** How long an in-flight retry holds the case. Bounded far above the posting
 *  transaction timeout so only a genuine crash/worker death trips reclaim. */
const RETRY_LEASE_MS = 5 * 60_000;

interface OpsService {
  assertOperationAtDepartment: (
    actor: ActorContext,
    companyId: string,
    departmentId: string,
    opKey: string,
  ) => Promise<void>;
  departmentsWhereOperationEffective: (
    actor: ActorContext,
    companyId: string,
    opKey: string,
    candidateDeptIds: string[],
  ) => Promise<Set<string>>;
  resolveReadableScopes: (
    principalId: string,
    permissionKey: string,
    companyId: string,
  ) => Promise<{
    companyWide: boolean;
    headOfficeIds: string[];
    projectIds: string[];
    siteIds: string[];
  } | null>;
}

/** The retry re-executes the genuine posting path — injected so this module
 *  never reimplements (and can never silently drift from) the posting core. */
type PostIssueFn = (
  actor: ActorContext,
  companyId: string,
  input: Record<string, unknown>,
) => Promise<{ issue: { id: string } | null; replayed?: boolean }>;

function stableStringify(v: unknown): string {
  if (v === undefined) return 'null';
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  const keys = Object.keys(v).sort();
  return (
    '{' +
    keys
      .map((k) => JSON.stringify(k) + ':' + stableStringify((v as Record<string, unknown>)[k]))
      .join(',') +
    '}'
  );
}

export class MachineFuelReconciliationService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly ops: OpsService,
    private readonly postIssue: PostIssueFn,
  ) {}

  private async requireEmployee(actor: ActorContext, companyId: string) {
    const emp = await this.prisma.employee.findFirst({
      where: { companyId, principalId: actor.actorId, status: 'ACTIVE' },
      select: { id: true },
    });
    if (emp === null) {
      throw new ForbiddenError(
        'MACHINE_FUEL_EMPLOYEE_INVALID',
        'an active employee record is required for fuel operations',
      );
    }
    return emp;
  }

  private async loadStorage(companyId: string, storageId: string) {
    const s = await this.prisma.machineFuelStorage.findFirst({
      where: { id: storageId, companyId },
      select: { id: true, code: true, departmentId: true, siteId: true, projectId: true },
    });
    if (s === null)
      throw new AppError(404, 'MACHINE_FUEL_STORAGE_NOT_FOUND', 'fuel storage not found');
    return s;
  }

  private async assertStorageAuthority(
    actor: ActorContext,
    companyId: string,
    storage: { departmentId: string; siteId: string; projectId: string },
    opKey: string,
    permKey: string,
  ) {
    await this.requireEmployee(actor, companyId);
    const scopes = await this.ops.resolveReadableScopes(actor.actorId, permKey, companyId);
    if (scopes === null)
      throw new ForbiddenError(ERR2.SCOPE_DENIED, 'no fuel permission in this company');
    if (!scopes.companyWide) {
      const covered =
        scopes.siteIds.includes(storage.siteId) || scopes.projectIds.includes(storage.projectId);
      if (!covered) {
        throw new ForbiddenError(ERR2.SCOPE_DENIED, 'your scope does not cover this storage site');
      }
    }
    await this.ops.assertOperationAtDepartment(actor, companyId, storage.departmentId, opKey);
  }

  private fingerprintPayload(op: string, input: Record<string, unknown>): string {
    const clone: Record<string, unknown> = { ...input };
    delete clone.expectedVersion;
    delete clone.idempotencyKey;
    return createHash('sha256')
      .update(`${op}:${stableStringify(clone)}`)
      .digest('hex');
  }

  private async checkReplay(
    tx: Tx,
    companyId: string,
    op: string,
    key: string | undefined,
    fingerprint: string,
  ): Promise<{ entityId: string } | null> {
    if (key === undefined) return null;
    const rec = await tx.machineFuelIdempotencyRecord.findUnique({
      where: { companyId_action_idempotencyKey: { companyId, action: op, idempotencyKey: key } },
    });
    if (rec === null) return null;
    if (rec.fingerprint !== fingerprint) {
      throw new AppError(
        409,
        'MACHINE_FUEL_IDEMPOTENCY_CONFLICT',
        'this idempotency key was already used with a different payload',
      );
    }
    return { entityId: rec.entityId };
  }

  private async recordReceipt(
    tx: Tx,
    companyId: string,
    op: string,
    key: string | undefined,
    fingerprint: string,
    entityType: string,
    entityId: string,
    actorId: string,
  ): Promise<void> {
    if (key === undefined) return;
    await tx.machineFuelIdempotencyRecord.createMany({
      data: [
        {
          companyId,
          action: op,
          idempotencyKey: key,
          fingerprint,
          entityType,
          entityId,
          actorPrincipalId: actorId,
        },
      ],
      skipDuplicates: true,
    });
  }

  private async emitOutbox(
    tx: Tx,
    args: {
      companyId: string;
      eventType: string;
      aggregateId: string;
      eventKey: string;
      payload: Record<string, unknown>;
    },
  ): Promise<void> {
    await tx.outboxEvent.createMany({
      data: [
        {
          companyId: args.companyId,
          eventType: args.eventType,
          aggregateType: 'MACHINE_FUEL_RECONCILIATION_CASE',
          aggregateId: args.aggregateId,
          eventKey: args.eventKey,
          payload: args.payload as never,
        },
      ],
      skipDuplicates: true,
    });
  }

  private async validateDocuments(
    tx: Tx,
    companyId: string,
    chain: { id: string; projectId: string; headOfficeId: string | null },
    documentIds: string[],
  ): Promise<void> {
    if (documentIds.length === 0) return;
    const docs = await tx.document.findMany({
      where: { id: { in: documentIds }, companyId },
      select: {
        id: true,
        status: true,
        scopeType: true,
        siteId: true,
        projectId: true,
        headOfficeId: true,
      },
    });
    const problems: string[] = [];
    for (const docId of documentIds) {
      const doc = docs.find((d) => d.id === docId);
      if (doc === undefined) {
        problems.push(`document ${docId} not found in this company`);
        continue;
      }
      if (doc.status !== 'AVAILABLE') {
        problems.push(`document ${docId} is not available for linking (${doc.status})`);
        continue;
      }
      const inChain =
        doc.siteId === chain.id ||
        doc.projectId === chain.projectId ||
        (chain.headOfficeId !== null && doc.headOfficeId === chain.headOfficeId);
      if (!inChain) problems.push(`document ${docId} is outside the storage site's scope chain`);
    }
    if (problems.length > 0) {
      throw new AppError(
        422,
        'MACHINE_FUEL_DOCUMENT_INVALID',
        `evidence validation failed: ${problems.join('; ')}`,
      );
    }
  }

  private async headOfficeOf(companyId: string, projectId: string): Promise<string | null> {
    const p = await this.prisma.project.findFirst({
      where: { id: projectId, companyId },
      select: { headOfficeId: true },
    });
    return p?.headOfficeId ?? null;
  }

  private async storageDeptRecipients(
    tx: Tx,
    companyId: string,
    departmentId: string,
    excludePrincipalId: string,
  ): Promise<string[]> {
    const now = new Date();
    const members = await tx.departmentMembership.findMany({
      where: {
        companyId,
        departmentId,
        startedAt: { lte: now },
        OR: [{ endedAt: null }, { endedAt: { gt: now } }],
        employee: { status: 'ACTIVE', principalId: { not: excludePrincipalId } },
      },
      select: { employee: { select: { principalId: true } } },
      take: 50,
    });
    return members.map((m) => m.employee.principalId).filter((x): x is string => x !== null);
  }

  // ==================================================================
  // CREATE — durable capture of unresolved physically dispensed fuel.
  // ==================================================================

  async createCase(
    actor: ActorContext,
    companyId: string,
    input: {
      storageId: string;
      machineId: string;
      quantityLitres: number;
      declaredDispensedAt: string;
      declaredPayload: Record<string, unknown>;
      reasonText: string;
      evidenceDocumentIds?: string[];
      idempotencyKey?: string;
    },
  ) {
    const storage = await this.loadStorage(companyId, input.storageId);
    await this.assertStorageAuthority(
      actor,
      companyId,
      storage,
      OP_FUEL_ISSUE_RECORD,
      PERM_FUEL_MANAGE,
    );
    if (input.reasonText.trim().length < 20) {
      throw new AppError(
        422,
        ERR2.RECONCILIATION_INVALID,
        'a reconciliation case requires a substantive account of the physical facts (min 20 chars)',
      );
    }
    const qty = new Decimal(input.quantityLitres);
    if (!qty.isFinite() || qty.decimalPlaces() > 3 || qty.lte(0)) {
      throw new AppError(
        422,
        'MACHINE_FUEL_QUANTITY_INVALID',
        'quantityLitres must be positive with at most 3 decimal places',
      );
    }
    // The declared payload must be a plausible issue payload for the same
    // machine/storage/quantity — the case is evidence of a real attempt,
    // not a free-text stash.
    const payload = input.declaredPayload;
    if (
      (payload as unknown) === null ||
      typeof payload !== 'object' ||
      payload.machineId !== input.machineId ||
      payload.storageId !== input.storageId ||
      Number(payload.quantityLitres) !== input.quantityLitres
    ) {
      throw new AppError(
        422,
        ERR2.RECONCILIATION_INVALID,
        'declaredPayload must be the exact issue payload attempted — machineId, storageId and quantityLitres must match the case',
      );
    }
    const fp = this.fingerprintPayload('reconciliation.create', input);
    return runFuelTx(
      this.prisma,
      async (tx) => {
        const replay = await this.checkReplay(
          tx,
          companyId,
          'reconciliation.create',
          input.idempotencyKey,
          fp,
        );
        if (replay !== null) {
          return {
            case: await tx.machineFuelReconciliationCase.findFirst({
              where: { id: replay.entityId, companyId },
            }),
            replayed: true,
          };
        }
        const chain = {
          id: storage.siteId,
          projectId: storage.projectId,
          headOfficeId: await this.headOfficeOf(companyId, storage.projectId),
        };
        await this.validateDocuments(tx, companyId, chain, input.evidenceDocumentIds ?? []);
        const row = await tx.machineFuelReconciliationCase.create({
          data: {
            companyId,
            storageId: storage.id,
            machineId: input.machineId,
            projectId: storage.projectId,
            siteId: storage.siteId,
            declaredPayloadJson: payload as never,
            declaredDispensedAt: new Date(input.declaredDispensedAt),
            quantityLitres: qty as never,
            reasonText: input.reasonText,
            evidenceDocumentIds: input.evidenceDocumentIds ?? [],
            createdByPrincipalId: actor.actorId,
          },
        });
        await tx.auditLog.create({
          data: auditEntry(actor, {
            companyId,
            action: 'MACHINE_FUEL_RECONCILIATION_OPENED',
            entityType: 'MACHINE_FUEL_RECONCILIATION_CASE',
            entityId: row.id,
            metadata: {
              storageCode: storage.code,
              machineId: input.machineId,
              quantityLitres: qty.toFixed(3),
            },
          }) as never,
        });
        const recipients = await this.storageDeptRecipients(
          tx,
          companyId,
          storage.departmentId,
          actor.actorId,
        );
        await this.emitOutbox(tx, {
          companyId,
          eventType: EVT_FUEL_RECONCILIATION_OPENED,
          aggregateId: row.id,
          eventKey: `fuel-reconciliation:${row.id}:opened`,
          payload: {
            recipientPrincipalIds: recipients,
            summary: {
              storageCode: storage.code,
              quantityLitres: qty.toFixed(3),
              declaredDispensedAt: input.declaredDispensedAt,
            },
          },
        });
        await this.recordReceipt(
          tx,
          companyId,
          'reconciliation.create',
          input.idempotencyKey,
          fp,
          'RECONCILIATION_CASE',
          row.id,
          actor.actorId,
        );
        return { case: row, replayed: false };
      },
      TX_OPTS,
    );
  }

  /** Crash recovery: an in-flight retry whose lease expired returns the
   *  case to OPEN. The per-case posting idempotency key makes the next
   *  attempt replay any posting the crashed attempt already committed. */
  private async reclaimExpiredRetryLeases(companyId: string): Promise<void> {
    await this.prisma.machineFuelReconciliationCase.updateMany({
      where: { companyId, status: 'RETRYING', retryLeaseUntil: { lt: new Date() } },
      data: { status: 'OPEN', retryInFlightOrdinal: null, retryLeaseUntil: null },
    });
  }

  // ==================================================================
  // RETRY — re-executes the genuine posting. Stock is never invented:
  // insufficient stock fails the retry exactly as it failed the original.
  // ==================================================================

  async retryCase(
    actor: ActorContext,
    companyId: string,
    caseId: string,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- reserved for future retry options
    input: { idempotencyKey?: string },
  ) {
    // A crashed earlier retry holds the case in RETRYING until its lease
    // expires — reclaim it before evaluating state.
    await this.reclaimExpiredRetryLeases(companyId);
    const row = await this.prisma.machineFuelReconciliationCase.findFirst({
      where: { id: caseId, companyId },
    });
    if (row === null)
      throw new AppError(404, ERR2.RECONCILIATION_NOT_FOUND, 'reconciliation case not found');
    if (row.status !== 'OPEN') {
      throw new AppError(
        409,
        ERR2.RECONCILIATION_STATE,
        row.status === 'RETRYING'
          ? 'a retry is already in flight for this case — it resolves or releases shortly'
          : `case is already ${row.status}`,
      );
    }
    const storage = await this.loadStorage(companyId, row.storageId);
    await this.assertStorageAuthority(
      actor,
      companyId,
      storage,
      OP_FUEL_ISSUE_RECORD,
      PERM_FUEL_MANAGE,
    );
    const retryOrdinal = row.retryCount + 1;
    // Claim the retry slot atomically — a concurrent resolve or second retry
    // sees RETRYING and cannot interleave a decision between the physical
    // posting and its case bookkeeping.
    const claimed = await this.prisma.machineFuelReconciliationCase.updateMany({
      where: { id: caseId, companyId, status: 'OPEN' },
      data: {
        status: 'RETRYING',
        retryInFlightOrdinal: retryOrdinal,
        retryLeaseUntil: new Date(Date.now() + RETRY_LEASE_MS),
        version: { increment: 1 },
      },
    });
    if (claimed.count === 0) {
      throw new AppError(
        409,
        ERR2.RECONCILIATION_STATE,
        'the case changed state concurrently — refresh and retry',
      );
    }
    // Per-case idempotency key: EVERY retry attempt replays the first
    // committed posting. A crash between the posting commit and the case
    // update can therefore never double-debit stock — the next attempt
    // replays the original issue instead of posting a second one.
    const payload = {
      ...(row.declaredPayloadJson as Record<string, unknown>),
      idempotencyKey: `recon-${caseId}`,
    };
    let outcome: { issueId: string | null; errorCode: string | null };
    try {
      const result = await this.postIssue(actor, companyId, payload);
      outcome = { issueId: result.issue?.id ?? null, errorCode: null };
    } catch (e) {
      if (e instanceof AppError) {
        outcome = { issueId: null, errorCode: e.code };
      } else {
        throw e;
      }
    }
    return runFuelTx(
      this.prisma,
      async (tx) => {
        // Lock the row — concurrent retries must not double-post.
        const locked = await tx.$queryRaw<{ id: string; status: string; version: number }[]>`
        SELECT "id", "status", "version", "retryInFlightOrdinal" FROM "MachineFuelReconciliationCase"
        WHERE "id" = ${caseId}::uuid AND "companyId" = ${companyId}::uuid FOR UPDATE`;
        const current = locked[0] as
          | { id: string; status: string; version: number; retryInFlightOrdinal: number | null }
          | undefined;
        if (current === undefined)
          throw new AppError(404, ERR2.RECONCILIATION_NOT_FOUND, 'reconciliation case not found');
        if (current.status !== 'RETRYING' || current.retryInFlightOrdinal !== retryOrdinal) {
          // Our slot was reclaimed or superseded — the posting (if it
          // committed) replays under the per-case key on the next attempt.
          throw new AppError(
            409,
            ERR2.RECONCILIATION_STATE,
            'the retry slot was superseded — refresh and retry',
          );
        }
        if (outcome.issueId !== null) {
          // Success — stock was honestly sufficient at retry time. The case is
          // resolved by the real posting, never by a stock invention.
          await tx.machineFuelReconciliationCase.updateMany({
            where: { id: caseId, companyId },
            data: {
              status: 'RESOLVED',
              retryInFlightOrdinal: null,
              retryLeaseUntil: null,
              resolution: 'POSTED_ISSUE',
              linkedIssueId: outcome.issueId,
              resolutionNote: `retry ${retryOrdinal} succeeded — posting accepted once stock was sufficient`,
              resolvedByPrincipalId: actor.actorId,
              resolvedAt: new Date(),
              retryCount: retryOrdinal,
              lastRetryAt: new Date(),
              lastRetryErrorCode: null,
              version: { increment: 1 },
            },
          });
          await tx.auditLog.create({
            data: auditEntry(actor, {
              companyId,
              action: 'MACHINE_FUEL_RECONCILIATION_RESOLVED',
              entityType: 'MACHINE_FUEL_RECONCILIATION_CASE',
              entityId: caseId,
              metadata: {
                resolution: 'POSTED_ISSUE',
                linkedIssueId: outcome.issueId,
                retryOrdinal,
              },
            }) as never,
          });
          const recipients = await this.storageDeptRecipients(
            tx,
            companyId,
            storage.departmentId,
            actor.actorId,
          );
          await this.emitOutbox(tx, {
            companyId,
            eventType: EVT_FUEL_RECONCILIATION_RESOLVED,
            aggregateId: caseId,
            eventKey: `fuel-reconciliation:${caseId}:resolved`,
            payload: {
              recipientPrincipalIds: recipients,
              summary: { storageCode: storage.code, resolution: 'POSTED_ISSUE', retryOrdinal },
            },
          });
          return {
            case: await tx.machineFuelReconciliationCase.findFirst({
              where: { id: caseId, companyId },
            }),
            outcome: 'POSTED',
            issueId: outcome.issueId,
          };
        }
        await tx.machineFuelReconciliationCase.updateMany({
          where: { id: caseId, companyId },
          data: {
            status: 'OPEN',
            retryInFlightOrdinal: null,
            retryLeaseUntil: null,
            retryCount: retryOrdinal,
            lastRetryAt: new Date(),
            lastRetryErrorCode: outcome.errorCode,
            version: { increment: 1 },
          },
        });
        await tx.auditLog.create({
          data: auditEntry(actor, {
            companyId,
            action: 'MACHINE_FUEL_RECONCILIATION_RETRY_FAILED',
            entityType: 'MACHINE_FUEL_RECONCILIATION_CASE',
            entityId: caseId,
            metadata: { retryOrdinal, errorCode: outcome.errorCode },
          }) as never,
        });
        return {
          case: await tx.machineFuelReconciliationCase.findFirst({
            where: { id: caseId, companyId },
          }),
          outcome: 'FAILED',
          errorCode: outcome.errorCode,
        };
      },
      TX_OPTS,
    );
  }

  // ==================================================================
  // RESOLVE — the decision paths. Creator cannot resolve their own case.
  // ==================================================================

  async resolveCase(
    actor: ActorContext,
    companyId: string,
    caseId: string,
    input: {
      resolution: 'ADJUSTMENT_RECONCILED' | 'NO_LONGER_REQUIRED';
      linkedAdjustmentId?: string;
      resolutionNote: string;
      expectedVersion: number;
      idempotencyKey?: string;
    },
  ) {
    await this.reclaimExpiredRetryLeases(companyId);
    const row = await this.prisma.machineFuelReconciliationCase.findFirst({
      where: { id: caseId, companyId },
    });
    if (row === null)
      throw new AppError(404, ERR2.RECONCILIATION_NOT_FOUND, 'reconciliation case not found');
    const storage = await this.loadStorage(companyId, row.storageId);
    await this.assertStorageAuthority(
      actor,
      companyId,
      storage,
      OP_FUEL_VARIANCE_REVIEW,
      PERM_FUEL_MANAGE,
    );
    if (row.createdByPrincipalId === actor.actorId) {
      throw new ForbiddenError(
        ERR2.SELF_DECISION_DENIED,
        'the case creator cannot resolve their own case',
      );
    }
    if (input.resolutionNote.trim().length < 10) {
      throw new AppError(
        422,
        ERR2.RECONCILIATION_INVALID,
        'resolution requires a substantive note (min 10 chars)',
      );
    }
    if (input.resolution === 'ADJUSTMENT_RECONCILED') {
      if (input.linkedAdjustmentId === undefined) {
        throw new AppError(
          422,
          ERR2.RECONCILIATION_INVALID,
          'ADJUSTMENT_RECONCILED requires linkedAdjustmentId',
        );
      }
    } else if (input.resolutionNote.trim().length < 20) {
      throw new AppError(
        422,
        ERR2.RECONCILIATION_INVALID,
        'closing a case as no-longer-required requires a substantive justification (min 20 chars)',
      );
    }
    const fp = this.fingerprintPayload('reconciliation.resolve', { caseId, ...input });
    return runFuelTx(
      this.prisma,
      async (tx) => {
        const replay = await this.checkReplay(
          tx,
          companyId,
          'reconciliation.resolve',
          input.idempotencyKey,
          fp,
        );
        if (replay !== null) {
          return {
            case: await tx.machineFuelReconciliationCase.findFirst({
              where: { id: caseId, companyId },
            }),
            replayed: true,
          };
        }
        if (input.linkedAdjustmentId !== undefined) {
          const adj = await tx.machineFuelAdjustment.findFirst({
            where: { id: input.linkedAdjustmentId, companyId, storageId: row.storageId },
            select: { id: true, status: true, kind: true, quantityLitres: true },
          });
          if (adj === null) {
            throw new AppError(
              422,
              ERR2.RECONCILIATION_INVALID,
              'the linked adjustment does not exist at this storage',
            );
          }
          if (adj.status !== 'APPROVED') {
            throw new AppError(
              422,
              ERR2.RECONCILIATION_INVALID,
              `the linked adjustment is not approved/posted (current ${adj.status}) — only an executed stock correction can reconcile physical truth`,
            );
          }
          // Direction + magnitude binding: the declared physical event was
          // unrecorded dispensing — physical stock is short by exactly the
          // case quantity. Only a LOSS correction of that exact amount
          // captures that truth; any other adjustment is not evidence of it.
          if (adj.kind !== 'LOSS') {
            throw new AppError(
              422,
              ERR2.RECONCILIATION_INVALID,
              'the linked adjustment must be a LOSS — unrecorded physical dispensing makes stock short, never long',
            );
          }
          if (!adj.quantityLitres.equals(row.quantityLitres)) {
            throw new AppError(
              422,
              ERR2.RECONCILIATION_INVALID,
              `the linked adjustment corrects ${adj.quantityLitres.toFixed(3)} L but the case records ${row.quantityLitres.toFixed(3)} L dispensed — the correction must cover the physical event exactly`,
            );
          }
          const reuse = await tx.machineFuelReconciliationCase.findFirst({
            where: { companyId, linkedAdjustmentId: adj.id, id: { not: caseId } },
            select: { id: true },
          });
          if (reuse !== null) {
            throw new AppError(
              409,
              ERR2.RECONCILIATION_STATE,
              'this adjustment already reconciles another case — one physical event per correction',
            );
          }
        }
        const updated = await tx.machineFuelReconciliationCase.updateMany({
          where: { id: caseId, companyId, status: 'OPEN', version: input.expectedVersion },
          data: {
            status: 'RESOLVED',
            resolution: input.resolution,
            linkedAdjustmentId: input.linkedAdjustmentId ?? null,
            resolutionNote: input.resolutionNote,
            resolvedByPrincipalId: actor.actorId,
            resolvedAt: new Date(),
            version: { increment: 1 },
          },
        });
        if (updated.count === 0) {
          throw new AppError(
            409,
            ERR2.RECONCILIATION_STATE,
            'case is not open at the expected version — refresh and retry',
          );
        }
        await tx.auditLog.create({
          data: auditEntry(actor, {
            companyId,
            action: 'MACHINE_FUEL_RECONCILIATION_RESOLVED',
            entityType: 'MACHINE_FUEL_RECONCILIATION_CASE',
            entityId: caseId,
            metadata: {
              resolution: input.resolution,
              linkedAdjustmentId: input.linkedAdjustmentId ?? null,
              // The adjustment reconciles stock truth — it is never evidence
              // that the machine actually received the fuel. The declared
              // dispensing fact stays on the case unresolved-in-detail.
              machineReceiptConfirmed: false,
            },
          }) as never,
        });
        const recipients = await this.storageDeptRecipients(
          tx,
          companyId,
          storage.departmentId,
          actor.actorId,
        );
        await this.emitOutbox(tx, {
          companyId,
          eventType: EVT_FUEL_RECONCILIATION_RESOLVED,
          aggregateId: caseId,
          eventKey: `fuel-reconciliation:${caseId}:resolved`,
          payload: {
            recipientPrincipalIds: recipients,
            summary: { storageCode: storage.code, resolution: input.resolution },
          },
        });
        await this.recordReceipt(
          tx,
          companyId,
          'reconciliation.resolve',
          input.idempotencyKey,
          fp,
          'RECONCILIATION_CASE',
          caseId,
          actor.actorId,
        );
        return {
          case: await tx.machineFuelReconciliationCase.findFirst({
            where: { id: caseId, companyId },
          }),
          replayed: false,
        };
      },
      TX_OPTS,
    );
  }

  // ==================================================================
  // READS
  // ==================================================================

  async getCase(actor: ActorContext, companyId: string, caseId: string) {
    await this.reclaimExpiredRetryLeases(companyId);
    const row = await this.prisma.machineFuelReconciliationCase.findFirst({
      where: { id: caseId, companyId },
    });
    if (row === null)
      throw new AppError(404, ERR2.RECONCILIATION_NOT_FOUND, 'reconciliation case not found');
    const storage = await this.loadStorage(companyId, row.storageId);
    await this.assertStorageAuthority(
      actor,
      companyId,
      storage,
      OP_FUEL_LEDGER_VIEW,
      PERM_FUEL_READ,
    );
    return { case: row };
  }

  async listCases(
    actor: ActorContext,
    companyId: string,
    filter: {
      status?: string | undefined;
      storageId?: string | undefined;
      machineId?: string | undefined;
      cursor?: string | undefined;
      limit?: number | undefined;
    },
  ) {
    await this.reclaimExpiredRetryLeases(companyId);
    await this.requireEmployee(actor, companyId);
    const scopes = await this.ops.resolveReadableScopes(actor.actorId, PERM_FUEL_READ, companyId);
    if (scopes === null)
      throw new ForbiddenError(ERR2.SCOPE_DENIED, 'no fuel read permission in this company');
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    const where: Record<string, unknown> = { companyId };
    if (filter.status !== undefined) where.status = filter.status;
    if (filter.storageId !== undefined) where.storageId = filter.storageId;
    if (filter.machineId !== undefined) where.machineId = filter.machineId;
    if (!scopes.companyWide) {
      const hoProjects =
        scopes.headOfficeIds.length === 0
          ? []
          : (
              await this.prisma.project.findMany({
                where: { companyId, headOfficeId: { in: scopes.headOfficeIds } },
                select: { id: true },
              })
            ).map((p) => p.id);
      const projectIds = [...new Set([...scopes.projectIds, ...hoProjects])];
      where.OR = [{ siteId: { in: scopes.siteIds } }, { projectId: { in: projectIds } }];
    }
    const rows = await this.prisma.machineFuelReconciliationCase.findMany({
      where: where as never,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(filter.cursor !== undefined ? { cursor: { id: filter.cursor }, skip: 1 } : {}),
    });
    let visible = rows;
    if (rows.length > 0) {
      const storageIds = [...new Set(rows.map((r) => r.storageId))];
      const storages = await this.prisma.machineFuelStorage.findMany({
        where: { companyId, id: { in: storageIds } },
        select: { id: true, departmentId: true },
      });
      const deptByStorage = new Map(storages.map((s) => [s.id, s.departmentId]));
      const effective = await this.ops.departmentsWhereOperationEffective(
        actor,
        companyId,
        OP_FUEL_LEDGER_VIEW,
        [...new Set(storages.map((s) => s.departmentId))],
      );
      visible = rows.filter((r) => effective.has(deptByStorage.get(r.storageId) ?? ''));
    }
    const page = visible.slice(0, limit);
    return {
      items: page,
      nextCursor: rows.length > limit ? (rows[limit - 1]?.id ?? null) : null,
    };
  }
}
