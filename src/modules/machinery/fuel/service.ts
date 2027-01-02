// Diesel/Fuel F1 — storage, stock accounting, receipts, counts, adjustments,
// reversals, transfers, low-stock alerts.
//
// POSTING CORE CONTRACT
// ---------------------
// Every posted movement runs inside ONE prisma transaction that atomically:
//   1. locks the storage row (SELECT ... FOR UPDATE — multi-storage movements
//      lock in ascending uuid order, the documented deterministic order);
//   2. validates + transitions the domain row with an optimistic version guard;
//   3. appends the immutable ledger entry (postingSeq = new ledgerVersion,
//      per-storage monotonic; balanceAfter computed in exact Decimal arithmetic);
//   4. updates the cached balance with a guarded updateMany on the PRE-LOCK
//      ledgerVersion — the row lock makes a race impossible, the guard is
//      defense-in-depth;
//   5. evaluates the low-stock episode state machine;
//   6. writes audit rows and outbox events;
//   7. writes the durable idempotency receipt LAST — a same-key concurrent
//      race loses with P2002, rolling its whole transaction back, so a replay
//      can never double-post.
//
// Cached-balance ↔ ledger agreement is NOT asserted by the CHECK constraint
// alone: the row lock serializes ALL writers, balanceAfter is computed from
// the locked row's own cached balance inside the same transaction, and
// verifyConsistency() (exposed for tests/ops) recomputes the ledger sum and
// walks the balance-after chain. Integration tests prove all three agree.
//
// IDEMPOTENCY + AUTHORITY
// -----------------------
// Authority (API permission scope + effective operation) is ALWAYS validated
// before the idempotency lookup — a replayed key in the hands of a since-
// revoked actor fails closed at the authority gate, never at the receipt.
//
// BACKDATING
// ----------
// effectiveAt is the actor-declared physical observation time; postedAt and
// postingSeq are server truth. The ledger NEVER reorders — reads offer
// asPosted (posting order truth) and asObserved (physical-time reconstruction)
// as separate explicit projections.

import { PrismaClient, Prisma } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import { AppError } from '../../../common/errors/app-error.js';
import { ForbiddenError } from '../../../common/errors/app-error.js';
import { auditEntry } from '../../organization/service.js';
import type { ActorContext } from '../../organization/types.js';
import { enqueueFuelRecompute } from './recompute-worker.js';
import {
  ERR,
  ERR2,
  REVERSIBLE_ENTRY_TYPES,
  LITRE_SCALE,
  OP_FUEL_ISSUE_RECORD,
  OP_FUEL_LEDGER_VIEW,
  OP_FUEL_RECEIPT_CONFIRM,
  OP_FUEL_REQUEST_CANCEL,
  OP_FUEL_REQUEST_CREATE,
  OP_FUEL_REQUEST_REVIEW,
  OP_FUEL_REQUEST_SUBMIT,
  OP_FUEL_REQUEST_UPDATE,
  OP_FUEL_REQUEST_VIEW,
  OP_FUEL_RETURN_RECORD,
  OP_FUEL_REVERSAL_APPROVE,
  OP_FUEL_REVERSAL_REQUEST,
  OP_FUEL_STOCK_ADJUST,
  OP_FUEL_STOCK_RECEIVE,
  OP_FUEL_STORAGE_MANAGE,
  OP_FUEL_TRANSFER_RECORD,
  OP_FUEL_VARIANCE_REVIEW,
  OP_FUEL_VOUCHER_PRINT,
  OP_FUEL_RULES_CONFIGURE,
  PERM_FUEL_MANAGE,
  PERM_FUEL_READ,
  REQUEST_DECISION_OPS,
  REQUEST_ISSUABLE_STATUSES,
  DIESEL_COMPATIBLE_ENERGY_TYPES,
  EVT_FUEL_ADJUSTMENT_APPROVED,
  EVT_FUEL_ADJUSTMENT_PROPOSED,
  EVT_FUEL_ADJUSTMENT_REJECTED,
  EVT_FUEL_COUNT_VARIANCE,
  EVT_FUEL_DISPUTE_RESOLVED,
  EVT_FUEL_ISSUE_ACK_WAIVED,
  EVT_FUEL_ISSUE_CONFIRMED,
  EVT_FUEL_ISSUE_DISPUTED,
  EVT_FUEL_ISSUE_POSTED,
  EVT_FUEL_LOW_STOCK_OPENED,
  EVT_FUEL_LOW_STOCK_RESOLVED,
  EVT_FUEL_RECEIPT_POSTED,
  EVT_FUEL_REQUEST_CANCELLED,
  EVT_FUEL_REQUEST_DECIDED,
  EVT_FUEL_REQUEST_FULFILLED,
  EVT_FUEL_REQUEST_SUBMITTED,
  EVT_FUEL_RETURN_RECORDED,
  EVT_FUEL_REVERSAL_APPROVED,
  EVT_FUEL_REVERSAL_PROPOSED,
  EVT_FUEL_REVERSAL_REJECTED,
  EVT_FUEL_TRANSFER_CANCELLED,
  EVT_FUEL_TRANSFER_CLOSED,
  EVT_FUEL_TRANSFER_DISPATCHED,
  EVT_FUEL_TRANSFER_DISPUTED,
  EVT_FUEL_TRANSFER_RECEIVED,
  EVT_FUEL_TRANSFER_RETURNED,
  type RequestDecision,
} from './types.js';
import { resolveSequenceCode } from '../../sequence/service.js';

type Tx = Prisma.TransactionClient;
type Decimal = Prisma.Decimal;
const Decimal = Prisma.Decimal;

function dec(v: number | string | Decimal): Decimal {
  return v instanceof Decimal ? v : new Decimal(v);
}

// The lock map is built from exactly the ids being looked up — a miss means
// the locking helper itself is broken, which is an invariant violation, not
// a domain error.
function mustGetLocked<V>(map: Map<string, V>, id: string): V {
  const v = map.get(id);
  if (v === undefined) throw new Error('storage lock invariant violated');
  return v;
}

/** Exact-litre validation: at most 3 fractional digits, positive bounded.
 *  More precision is REJECTED — never silently rounded. */
function litre(value: unknown, field: string, opts: { allowZero?: boolean } = {}): Decimal {
  if (typeof value !== 'number' && typeof value !== 'string') {
    throw new AppError(422, ERR.QUANTITY_INVALID, `${field}: a numeric litre quantity is required`);
  }
  let d: Decimal;
  try {
    d = new Decimal(value);
  } catch {
    throw new AppError(422, ERR.QUANTITY_INVALID, `${field}: not a valid decimal`);
  }
  if (!d.isFinite()) {
    throw new AppError(422, ERR.QUANTITY_INVALID, `${field}: not a finite number`);
  }
  if (d.decimalPlaces() > LITRE_SCALE) {
    throw new AppError(
      422,
      ERR.PRECISION_UNSUPPORTED,
      `${field}: litre quantities support at most ${LITRE_SCALE} decimal places — submitted precision is rejected, never rounded`,
    );
  }
  if (d.isNegative() || (!opts.allowZero && d.isZero())) {
    throw new AppError(
      422,
      ERR.QUANTITY_INVALID,
      `${field}: quantity must be ${opts.allowZero ? 'zero or positive' : 'positive'}`,
    );
  }
  if (d.gt('99999999999.999')) {
    throw new AppError(422, ERR.QUANTITY_INVALID, `${field}: exceeds the DECIMAL(14,3) bound`);
  }
  return d;
}

function stableStringify(v: unknown): string {
  // v is null or a JSON primitive here — parsed JSON never contains
  // undefined/function/symbol values, so stringify always yields a string.
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`)
    .join(',')}}`;
}

export interface FuelOperationAccess {
  assertOperationAtDepartment: (
    actor: ActorContext,
    companyId: string,
    departmentId: string,
    operationKey: string,
  ) => Promise<void>;
  effectiveOperationsAtDepartment: (
    companyId: string,
    employeeId: string,
    departmentId: string,
  ) => Promise<string[]>;
  departmentsWhereOperationEffective: (
    actor: ActorContext,
    companyId: string,
    operationKey: string,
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

interface SiteChain {
  id: string;
  projectId: string;
  headOfficeId: string | null;
}

interface StorageRow {
  id: string;
  companyId: string;
  projectId: string;
  siteId: string;
  code: string;
  name: string;
  fuelType: string;
  departmentId: string;
  active: boolean;
  initializedAt: Date | null;
  postedBalanceLitres: Decimal;
  ledgerVersion: number;
  measuredCapacityLitres: Decimal | null;
  lowStockThresholdLitres: Decimal;
  lowStockRecoveryLitres: Decimal | null;
  lowStockAlertsEnabled: boolean;
  reminderCadenceMinutes: number | null;
  reminderMaxCount: number;
  version: number;
}

const TX_OPTS = { maxWait: 10_000, timeout: 20_000 };

export interface SignedMediaDocument {
  documentId: string;
  url: string | null;
  originalFileName: string | null;
  contentType: string | null;
}

export class MachineFuelService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly ops: FuelOperationAccess,
    private readonly signMediaUrl?: (companyId: string, documentId: string) => string,
  ) {}

  private async enrichReceiptsWithDocuments<
    T extends {
      receiptSlipDocumentIds?: string[] | null;
      photoDocumentIds?: string[] | null;
    },
  >(
    db: Pick<PrismaClient, 'document'> | Tx,
    companyId: string,
    receipts: T[],
  ): Promise<
    Array<
      T & {
        receiptSlipDocuments: SignedMediaDocument[];
        photoDocuments: SignedMediaDocument[];
      }
    >
  > {
    if (receipts.length === 0) return [];
    const allIds = new Set<string>();
    for (const r of receipts) {
      for (const id of r.receiptSlipDocumentIds ?? []) allIds.add(id);
      for (const id of r.photoDocumentIds ?? []) allIds.add(id);
    }
    const metaById = new Map<
      string,
      { originalFileName: string | null; contentType: string | null }
    >();
    if (allIds.size > 0) {
      const docs = await db.document.findMany({
        where: { companyId, id: { in: [...allIds] } },
        select: { id: true, originalFileName: true, contentType: true },
      });
      for (const doc of docs) {
        metaById.set(doc.id, {
          originalFileName: doc.originalFileName ?? null,
          contentType: doc.contentType ?? null,
        });
      }
    }
    const toSigned = (docIds: string[] | null | undefined): SignedMediaDocument[] =>
      (docIds ?? []).map((documentId) => {
        const meta = metaById.get(documentId);
        return {
          documentId,
          url: this.signMediaUrl ? this.signMediaUrl(companyId, documentId) : null,
          originalFileName: meta?.originalFileName ?? null,
          contentType: meta?.contentType ?? null,
        };
      });
    return receipts.map((r) => ({
      ...r,
      receiptSlipDocuments: toSigned(r.receiptSlipDocumentIds),
      photoDocuments: toSigned(r.photoDocumentIds),
    }));
  }

  private async enrichFillsWithDocuments<
    T extends {
      hourMeterPhotoDocumentId?: string | null;
      odometerPhotoDocumentId?: string | null;
      fullTankEvidenceDocumentId?: string | null;
      photoDocumentIds?: string[] | null;
      dispenserPhotoDocumentIds?: string[] | null;
      preFillLevelJson?: unknown;
      postFillLevelJson?: unknown;
    },
  >(
    db: Pick<PrismaClient, 'document'> | Tx,
    companyId: string,
    fills: T[],
  ): Promise<
    Array<
      T & {
        hourMeterPhotoDocument: SignedMediaDocument | null;
        odometerPhotoDocument: SignedMediaDocument | null;
        fullTankEvidenceDocument: SignedMediaDocument | null;
        photoDocuments: SignedMediaDocument[];
        dispenserPhotoDocuments: SignedMediaDocument[];
        preFillLevelPhotoDocument: SignedMediaDocument | null;
        postFillLevelPhotoDocument: SignedMediaDocument | null;
      }
    >
  > {
    if (fills.length === 0) return [];
    const levelPhotoId = (json: unknown): string | null => {
      if (json && typeof json === 'object' && 'photoDocumentId' in json) {
        const val = (json as { photoDocumentId?: unknown }).photoDocumentId;
        return typeof val === 'string' && val.length > 0 ? val : null;
      }
      return null;
    };
    const allIds = new Set<string>();
    for (const f of fills) {
      if (f.hourMeterPhotoDocumentId) allIds.add(f.hourMeterPhotoDocumentId);
      if (f.odometerPhotoDocumentId) allIds.add(f.odometerPhotoDocumentId);
      if (f.fullTankEvidenceDocumentId) allIds.add(f.fullTankEvidenceDocumentId);
      for (const id of f.photoDocumentIds ?? []) allIds.add(id);
      for (const id of f.dispenserPhotoDocumentIds ?? []) allIds.add(id);
      const preId = levelPhotoId(f.preFillLevelJson);
      const postId = levelPhotoId(f.postFillLevelJson);
      if (preId) allIds.add(preId);
      if (postId) allIds.add(postId);
    }
    const metaById = new Map<
      string,
      { originalFileName: string | null; contentType: string | null }
    >();
    if (allIds.size > 0) {
      const docs = await db.document.findMany({
        where: { companyId, id: { in: [...allIds] } },
        select: { id: true, originalFileName: true, contentType: true },
      });
      for (const doc of docs) {
        metaById.set(doc.id, {
          originalFileName: doc.originalFileName ?? null,
          contentType: doc.contentType ?? null,
        });
      }
    }
    const toOne = (documentId: string | null | undefined): SignedMediaDocument | null => {
      if (!documentId) return null;
      const meta = metaById.get(documentId);
      return {
        documentId,
        url: this.signMediaUrl ? this.signMediaUrl(companyId, documentId) : null,
        originalFileName: meta?.originalFileName ?? null,
        contentType: meta?.contentType ?? null,
      };
    };
    const toMany = (docIds: string[] | null | undefined): SignedMediaDocument[] =>
      (docIds ?? []).map((id) => toOne(id)!);
    return fills.map((f) => ({
      ...f,
      hourMeterPhotoDocument: toOne(f.hourMeterPhotoDocumentId),
      odometerPhotoDocument: toOne(f.odometerPhotoDocumentId),
      fullTankEvidenceDocument: toOne(f.fullTankEvidenceDocumentId),
      photoDocuments: toMany(f.photoDocumentIds),
      dispenserPhotoDocuments: toMany(f.dispenserPhotoDocumentIds),
      preFillLevelPhotoDocument: toOne(levelPhotoId(f.preFillLevelJson)),
      postFillLevelPhotoDocument: toOne(levelPhotoId(f.postFillLevelJson)),
    }));
  }

  // ------------------------------------------------------------------
  // Authority
  // ------------------------------------------------------------------

  private async expandProjectIds(
    companyId: string,
    scopes: { projectIds: string[]; headOfficeIds: string[] },
  ): Promise<string[]> {
    if (scopes.headOfficeIds.length === 0) return scopes.projectIds;
    const hoProjects = await this.prisma.project.findMany({
      where: { companyId, headOfficeId: { in: scopes.headOfficeIds } },
      select: { id: true },
    });
    return [...new Set([...scopes.projectIds, ...hoProjects.map((p) => p.id)])];
  }

  private async hasCompanyOwnerRole(companyId: string, principalId: string): Promise<boolean> {
    const now = new Date();
    const row = await this.prisma.roleAssignment.findFirst({
      where: {
        companyId,
        principalId,
        revokedAt: null,
        role: { key: 'COMPANY_OWNER' },
        OR: [{ effectiveFrom: null }, { effectiveFrom: { lte: now } }],
        AND: [{ OR: [{ effectiveTo: null }, { effectiveTo: { gte: now } }] }],
      },
      select: { id: true },
    });
    return row !== null;
  }

  private async requireEmployee(actor: ActorContext, companyId: string) {
    const emp = await this.prisma.employee.findFirst({
      where: { companyId, principalId: actor.actorId, status: 'ACTIVE' },
      select: { id: true, employeeCode: true, displayName: true },
    });
    if (emp === null) {
      throw new ForbiddenError(
        'FUEL_ACTOR_NOT_ACTIVE_EMPLOYEE',
        'an active employee record is required for fuel operations',
      );
    }
    return emp;
  }

  /** API-permission scope coverage of the storage's site — mirrors the
   *  request-service pattern: a FUEL_MANAGE/FUEL_READ grant at one site
   *  never authorizes work at another. */
  private async assertApiSiteScope(
    actor: ActorContext,
    companyId: string,
    chain: SiteChain,
    permissionKey: string,
  ): Promise<void> {
    const scopes = await this.ops.resolveReadableScopes(actor.actorId, permissionKey, companyId);
    const covers =
      scopes !== null &&
      (scopes.companyWide ||
        scopes.siteIds.includes(chain.id) ||
        scopes.projectIds.includes(chain.projectId) ||
        (chain.headOfficeId !== null && scopes.headOfficeIds.includes(chain.headOfficeId)));
    if (!covers) {
      throw new ForbiddenError(
        ERR.SCOPE_DENIED,
        'the caller’s fuel permission scope does not cover this site',
      );
    }
  }

  private async siteChain(companyId: string, siteId: string): Promise<SiteChain> {
    const site = await this.prisma.site.findFirst({
      where: { id: siteId, companyId },
      select: { id: true, projectId: true, project: { select: { headOfficeId: true } } },
    });
    if (site === null) {
      throw new AppError(404, ERR.SCOPE_DENIED, 'site not found in this company');
    }
    return { id: site.id, projectId: site.projectId, headOfficeId: site.project.headOfficeId };
  }

  /** Composite write/read authority for a storage-scoped action. */
  private async assertStorageAuthority(
    actor: ActorContext,
    companyId: string,
    storage: StorageRow,
    opKey: string,
    permissionKey: string,
  ): Promise<void> {
    await this.requireEmployee(actor, companyId);
    await this.assertApiSiteScope(
      actor,
      companyId,
      {
        id: storage.siteId,
        projectId: storage.projectId,
        headOfficeId: await this.headOfficeOf(companyId, storage.projectId),
      },
      permissionKey,
    );
    await this.ops.assertOperationAtDepartment(actor, companyId, storage.departmentId, opKey);
  }

  private async headOfficeOf(companyId: string, projectId: string): Promise<string | null> {
    const p = await this.prisma.project.findFirst({
      where: { id: projectId, companyId },
      select: { headOfficeId: true },
    });
    return p?.headOfficeId ?? null;
  }

  // ------------------------------------------------------------------
  // Loaders + locking
  // ------------------------------------------------------------------

  private async loadStorage(companyId: string, storageId: string): Promise<StorageRow> {
    const s = await this.prisma.machineFuelStorage.findFirst({
      where: { id: storageId, companyId },
    });
    if (s === null) throw new AppError(404, ERR.STORAGE_NOT_FOUND, 'fuel storage not found');
    return s;
  }

  /** Row lock — THE serialization point for all stock movements on one
   *  storage. Multi-storage movements call lockStoragesOrdered. */
  private async lockStorage(tx: Tx, companyId: string, storageId: string): Promise<StorageRow> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "MachineFuelStorage"
      WHERE "id" = ${storageId}::uuid AND "companyId" = ${companyId}::uuid
      FOR UPDATE`;
    if (rows.length === 0) {
      throw new AppError(404, ERR.STORAGE_NOT_FOUND, 'fuel storage not found');
    }
    const s = await tx.machineFuelStorage.findFirst({ where: { id: storageId, companyId } });
    return s as unknown as StorageRow;
  }

  /** Deterministic lock order — ascending uuid — for multi-storage movements
   *  (transfers). Every code path that locks two storages uses this ordering,
   *  so deadlock cycles are impossible by construction. */
  private async lockStoragesOrdered(
    tx: Tx,
    companyId: string,
    ids: string[],
  ): Promise<Map<string, StorageRow>> {
    const ordered = [...new Set(ids)].sort();
    const out = new Map<string, StorageRow>();
    for (const id of ordered) {
      out.set(id, await this.lockStorage(tx, companyId, id));
    }
    return out;
  }

  // ------------------------------------------------------------------
  // Posting core
  // ------------------------------------------------------------------

  /** Append one immutable ledger entry and move the cached balance. The
   *  storage row MUST already be row-locked inside this transaction. */
  private async postEntry(
    tx: Tx,
    args: {
      storage: StorageRow;
      entryType:
        | 'OPENING_BALANCE'
        | 'RECEIPT'
        | 'ISSUE_MACHINE'
        | 'RETURN_FROM_MACHINE'
        | 'RETURN_TO_SUPPLIER'
        | 'TRANSFER_OUT'
        | 'TRANSFER_IN'
        | 'ADJUSTMENT_GAIN'
        | 'ADJUSTMENT_LOSS'
        | 'REVERSAL';
      quantityIn: Decimal;
      quantityOut: Decimal;
      effectiveAt: Date;
      actorPrincipalId: string;
      machineId?: string | undefined;
      requestId?: string | undefined;
      issueId?: string | undefined;
      returnId?: string | undefined;
      receiptId?: string | undefined;
      transferId?: string | undefined;
      adjustmentId?: string | undefined;
      countId?: string | undefined;
      reversalId?: string | undefined;
      reversalOfEntryId?: string | undefined;
      reasonText?: string | null | undefined;
      evidenceDocumentIds?: string[] | undefined;
      metaJson?: Record<string, unknown> | undefined;
    },
  ) {
    const s = args.storage;
    const newBalance = dec(s.postedBalanceLitres).plus(args.quantityIn).minus(args.quantityOut);
    if (newBalance.isNegative()) {
      throw new AppError(
        409,
        ERR.INSUFFICIENT_STOCK,
        `posting would drive storage ${s.code} negative (balance ${dec(s.postedBalanceLitres).toFixed(3)} L, outflow ${args.quantityOut.toFixed(3)} L)`,
      );
    }
    if (
      args.quantityIn.gt(0) &&
      s.measuredCapacityLitres !== null &&
      newBalance.gt(dec(s.measuredCapacityLitres))
    ) {
      throw new AppError(
        409,
        ERR.CAPACITY_EXCEEDED,
        `posting would exceed the measured capacity of storage ${s.code} (${dec(s.measuredCapacityLitres).toFixed(3)} L)`,
      );
    }
    const newVersion = s.ledgerVersion + 1;
    const entry = await tx.machineFuelLedgerEntry.create({
      data: {
        companyId: s.companyId,
        storageId: s.id,
        projectId: s.projectId,
        siteId: s.siteId,
        entryCode: `${s.code}-L${String(newVersion).padStart(8, '0')}`,
        entryType: args.entryType,
        quantityInLitres: args.quantityIn as never,
        quantityOutLitres: args.quantityOut as never,
        balanceAfterLitres: newBalance as never,
        ledgerVersionAfter: newVersion,
        postingSeq: newVersion,
        effectiveAt: args.effectiveAt,
        machineId: args.machineId ?? null,
        requestId: args.requestId ?? null,
        issueId: args.issueId ?? null,
        returnId: args.returnId ?? null,
        receiptId: args.receiptId ?? null,
        transferId: args.transferId ?? null,
        adjustmentId: args.adjustmentId ?? null,
        countId: args.countId ?? null,
        reversalId: args.reversalId ?? null,
        reversalOfEntryId: args.reversalOfEntryId ?? null,
        actorPrincipalId: args.actorPrincipalId,
        reasonText: args.reasonText ?? null,
        evidenceDocumentIds: args.evidenceDocumentIds ?? [],
        metaJson: (args.metaJson ?? null) as never,
      },
    });
    // Guarded increment — the row lock already serializes writers; the
    // version predicate is the defense-in-depth proof that no writer moved
    // the balance underneath us inside this transaction.
    const moved = await tx.machineFuelStorage.updateMany({
      where: { id: s.id, companyId: s.companyId, ledgerVersion: s.ledgerVersion },
      data: {
        postedBalanceLitres: newBalance as never,
        ledgerVersion: newVersion,
        ...(args.entryType === 'OPENING_BALANCE' && s.initializedAt === null
          ? { initializedAt: new Date() }
          : {}),
      },
    });
    if (moved.count !== 1) {
      throw new AppError(
        409,
        ERR.VERSION_CONFLICT,
        'storage ledger advanced concurrently — retry the command',
      );
    }
    return { entry, newBalance, newVersion };
  }

  // ------------------------------------------------------------------
  // Low-stock alert evaluation — runs INSIDE the posting transaction so an
  // episode and its first notification commit-or-rollback with the movement.
  // A notification delivery failure later (worker side) can never roll the
  // stock transaction back.
  // ------------------------------------------------------------------

  private async evaluateLowStock(
    tx: Tx,
    storage: StorageRow,
    newBalance: Decimal,
    actor: ActorContext,
  ): Promise<void> {
    const s = await tx.machineFuelStorage.findFirst({ where: { id: storage.id } });
    if (!s?.lowStockAlertsEnabled) return;
    const threshold = dec(s.lowStockThresholdLitres);
    const recovery = s.lowStockRecoveryLitres !== null ? dec(s.lowStockRecoveryLitres) : threshold;
    const open = await tx.machineFuelAlertEpisode.findFirst({
      where: { storageId: storage.id, status: 'OPEN' },
    });
    if (newBalance.lte(threshold) && open === null) {
      const episode = await tx.machineFuelAlertEpisode.create({
        data: {
          companyId: storage.companyId,
          storageId: storage.id,
          projectId: storage.projectId,
          siteId: storage.siteId,
          status: 'OPEN',
          openedAtBalanceLitres: newBalance as never,
          thresholdLitres: threshold as never,
          notificationsSent: 1,
          lastNotifiedAt: new Date(),
          nextReminderAt:
            s.reminderCadenceMinutes !== null && s.reminderMaxCount > 0
              ? new Date(Date.now() + s.reminderCadenceMinutes * 60_000)
              : null,
        },
      });
      const recipients = await this.fuelRecipients(tx, storage.companyId, storage.id);
      await this.emitOutbox(tx, {
        companyId: storage.companyId,
        eventType: EVT_FUEL_LOW_STOCK_OPENED,
        aggregateType: 'MACHINE_FUEL_ALERT',
        aggregateId: episode.id,
        eventKey: `fuel-alert:${episode.id}:opened`,
        payload: {
          recipientPrincipalIds: recipients.filter((p) => p !== actor.actorId),
          summary: {
            storageCode: storage.code,
            storageName: storage.name,
            balance: newBalance.toFixed(3),
            threshold: threshold.toFixed(3),
          },
        },
      });
    } else if (open !== null && newBalance.gte(recovery)) {
      await tx.machineFuelAlertEpisode.update({
        where: { id: open.id },
        data: {
          status: 'RESOLVED',
          resolvedAt: new Date(),
          resolvedAtBalanceLitres: newBalance as never,
          resolutionReason: 'REPLENISHED',
        },
      });
      const recipients = await this.fuelRecipients(tx, storage.companyId, storage.id);
      await this.emitOutbox(tx, {
        companyId: storage.companyId,
        eventType: EVT_FUEL_LOW_STOCK_RESOLVED,
        aggregateType: 'MACHINE_FUEL_ALERT',
        aggregateId: open.id,
        eventKey: `fuel-alert:${open.id}:resolved`,
        payload: {
          recipientPrincipalIds: recipients.filter((p) => p !== actor.actorId),
          summary: {
            storageCode: storage.code,
            storageName: storage.name,
            balance: newBalance.toFixed(3),
          },
        },
      });
    }
  }

  /** Recipients: current ACTIVE members of the responsible Machinery
   *  department holding any fuel-relevant effective operation, plus PI/PD/PM
   *  leadership covering the department scope — same resolution contract as
   *  the machinery request reviewers. Delivery-time revalidation still
   *  applies before inbox rows materialize. */
  private async fuelRecipients(tx: Tx, companyId: string, storageId: string): Promise<string[]> {
    const storage = await tx.machineFuelStorage.findFirst({
      where: { id: storageId, companyId },
      select: { departmentId: true },
    });
    if (storage === null) return [];
    const dept = await tx.department.findFirst({
      where: { id: storage.departmentId, companyId },
      select: { scopeType: true, siteId: true, projectId: true, baseHeadOfficeId: true },
    });
    if (dept === null) return [];
    const now = new Date();
    const members = await tx.departmentMembership.findMany({
      where: {
        companyId,
        departmentId: storage.departmentId,
        startedAt: { lte: now },
        OR: [{ endedAt: null }, { endedAt: { gt: now } }],
      },
      select: { employee: { select: { id: true, principalId: true, status: true } } },
    });
    const scopeOr: Prisma.RoleAssignmentWhereInput[] = [{ scopeType: 'COMPANY' }];
    if (dept.siteId !== null) scopeOr.push({ scopeType: 'SITE', siteId: dept.siteId });
    if (dept.projectId !== null) {
      scopeOr.push({ scopeType: 'PROJECT', projectId: dept.projectId });
      scopeOr.push({ scopeType: 'SITE', site: { projectId: dept.projectId } });
    }
    if (dept.baseHeadOfficeId !== null) {
      scopeOr.push({ scopeType: 'HEAD_OFFICE', headOfficeId: dept.baseHeadOfficeId });
    }
    const leadership = await tx.roleAssignment.findMany({
      where: {
        companyId,
        revokedAt: null,
        AND: [
          { OR: [{ effectiveFrom: null }, { effectiveFrom: { lte: now } }] },
          { OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }] },
          { OR: scopeOr },
        ],
        role: { key: { in: ['PROJECT_INCHARGE', 'PROJECT_DIRECTOR'] } },
      },
      select: { principalId: true },
      distinct: ['principalId'],
    });
    const pids = new Set<string>();
    for (const m of members) {
      if (m.employee.status === 'ACTIVE' && m.employee.principalId !== null) {
        pids.add(m.employee.principalId);
      }
    }
    for (const l of leadership) pids.add(l.principalId);
    return [...pids];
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
    // skipDuplicates → INSERT … ON CONFLICT DO NOTHING: a retry-deduplicated
    // event key must neither error nor abort the surrounding stock transaction
    // (a caught unique violation would still poison the Postgres transaction —
    // the catch-and-continue pattern cannot work inside one).
    await tx.outboxEvent.createMany({
      data: [
        {
          companyId: data.companyId,
          eventType: data.eventType,
          aggregateType: data.aggregateType,
          aggregateId: data.aggregateId,
          eventKey: data.eventKey,
          payload: data.payload as never,
        },
      ],
      skipDuplicates: true,
    });
  }

  // ------------------------------------------------------------------
  // Idempotency — durable receipts with payload fingerprints.
  // ------------------------------------------------------------------

  fingerprintPayload(action: string, input: unknown): string {
    const business =
      input !== null && typeof input === 'object' ? ({ ...input } as Record<string, unknown>) : {};
    delete business.expectedVersion;
    delete business.idempotencyKey;
    return createHash('sha256')
      .update(stableStringify({ action, input: business }))
      .digest('hex');
  }

  /** Returns the prior receipt when this exact key was used. A matching key
   *  with a different payload fingerprint is a 409 conflict — the caller
   *  must never mistake a changed payload for a replay. */
  private async checkReplay(
    tx: Tx,
    companyId: string,
    action: string,
    idempotencyKey: string | undefined,
    fingerprint: string,
  ): Promise<{ entityType: string; entityId: string } | null> {
    if (idempotencyKey === undefined) return null;
    const prior = await tx.machineFuelIdempotencyRecord.findUnique({
      where: { companyId_action_idempotencyKey: { companyId, action, idempotencyKey } },
    });
    if (prior === null) return null;
    if (prior.fingerprint !== fingerprint) {
      throw new AppError(
        409,
        ERR.IDEMPOTENCY_CONFLICT,
        'this idempotency key was already used with a different payload',
      );
    }
    return { entityType: prior.entityType, entityId: prior.entityId };
  }

  private async recordReceipt(
    tx: Tx,
    companyId: string,
    action: string,
    idempotencyKey: string | undefined,
    fingerprint: string,
    entityType: string,
    entityId: string,
    actorPrincipalId: string,
  ): Promise<void> {
    if (idempotencyKey === undefined) return;
    await tx.machineFuelIdempotencyRecord.create({
      data: {
        companyId,
        action,
        idempotencyKey,
        fingerprint,
        entityType,
        entityId,
        actorPrincipalId,
      },
    });
  }

  // ------------------------------------------------------------------
  // Evidence documents — same scope-cover validation as machinery requests.
  // ------------------------------------------------------------------

  private async validateDocuments(
    tx: Tx,
    companyId: string,
    chain: SiteChain,
    documentIds: string[],
  ): Promise<void> {
    if (documentIds.length === 0) return;
    const unique = [...new Set(documentIds)];
    const docs = await tx.document.findMany({
      where: { companyId, id: { in: unique } },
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
    for (const id of unique) {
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
        (d.scopeType === 'SITE' && d.siteId === chain.id) ||
        (d.scopeType === 'PROJECT' && d.projectId === chain.projectId) ||
        (d.scopeType === 'HEAD_OFFICE' && d.headOfficeId === chain.headOfficeId);
      if (!covers) problems.push(`${id}: document scope does not cover the storage site`);
    }
    if (problems.length > 0) {
      throw new AppError(422, 'MACHINE_FUEL_DOCUMENT_INVALID', problems.join('; '));
    }
  }

  // ==================================================================
  // STORAGE — create / configure / activate / deactivate
  // ==================================================================

  async createStorage(
    actor: ActorContext,
    companyId: string,
    input: {
      siteId: string;
      departmentId: string;
      code: string;
      name: string;
      locationText?: string;
      measuredCapacityLitres?: number;
      measurementMethod?: string;
      calibrationJson?: Record<string, unknown>;
      lowStockThresholdLitres?: number;
      lowStockRecoveryLitres?: number;
      lowStockAlertsEnabled?: boolean;
      reminderCadenceMinutes?: number;
      reminderMaxCount?: number;
      idempotencyKey?: string;
    },
  ) {
    await this.requireEmployee(actor, companyId);
    const chain = await this.siteChain(companyId, input.siteId);
    await this.assertApiSiteScope(actor, companyId, chain, PERM_FUEL_MANAGE);
    const fp = this.fingerprintPayload('storage.create', input);
    return this.prisma.$transaction(async (tx) => {
      const replay = await this.checkReplay(
        tx,
        companyId,
        'storage.create',
        input.idempotencyKey,
        fp,
      );
      if (replay !== null) {
        const existing = await tx.machineFuelStorage.findFirst({
          where: { id: replay.entityId, companyId },
        });
        return { storage: existing, replayed: true };
      }
      // Department must be an ACTIVE MACHINERY department scoped to cover
      // the storage site — operations will assert AT this department.
      const dept = await tx.department.findFirst({
        where: { id: input.departmentId, companyId },
        select: {
          id: true,
          category: true,
          status: true,
          scopeType: true,
          projectId: true,
          siteId: true,
        },
      });
      const covers =
        dept !== null &&
        (dept.scopeType === 'COMPANY' ||
          (dept.scopeType === 'PROJECT' && dept.projectId === chain.projectId) ||
          (dept.scopeType === 'SITE' && dept.siteId === chain.id));
      if (dept?.category !== 'MACHINERY' || dept.status !== 'ACTIVE' || !covers) {
        throw new AppError(
          422,
          ERR.DEPARTMENT_INVALID,
          'the responsible department must be an ACTIVE MACHINERY department scoped to the storage project or site',
        );
      }
      await this.ops.assertOperationAtDepartment(actor, companyId, dept.id, OP_FUEL_STORAGE_MANAGE);

      const capacity =
        input.measuredCapacityLitres !== undefined
          ? litre(input.measuredCapacityLitres, 'measuredCapacityLitres')
          : null;
      const threshold =
        input.lowStockThresholdLitres !== undefined
          ? litre(input.lowStockThresholdLitres, 'lowStockThresholdLitres', { allowZero: true })
          : new Decimal(500);
      const recovery =
        input.lowStockRecoveryLitres !== undefined
          ? litre(input.lowStockRecoveryLitres, 'lowStockRecoveryLitres', { allowZero: true })
          : null;
      if (recovery?.lt(threshold) === true) {
        throw new AppError(
          422,
          ERR.RECOVERY_BELOW_THRESHOLD,
          'lowStockRecoveryLitres must be at or above the threshold — hysteresis never inverts',
        );
      }
      const code = input.code.trim().toUpperCase();
      let storage;
      try {
        storage = await tx.machineFuelStorage.create({
          data: {
            companyId,
            projectId: chain.projectId,
            siteId: chain.id,
            code,
            name: input.name.trim(),
            locationText: input.locationText ?? null,
            measuredCapacityLitres: capacity as never,
            measurementMethod: (input.measurementMethod ?? 'MANUAL_ESTIMATE') as never,
            calibrationJson: (input.calibrationJson ?? null) as never,
            departmentId: dept.id,
            lowStockThresholdLitres: threshold as never,
            lowStockRecoveryLitres: recovery as never,
            lowStockAlertsEnabled: input.lowStockAlertsEnabled ?? true,
            reminderCadenceMinutes: input.reminderCadenceMinutes ?? null,
            reminderMaxCount: input.reminderMaxCount ?? 0,
            createdByPrincipalId: actor.actorId,
          },
        });
      } catch (e) {
        if ((e as { code?: string }).code === 'P2002') {
          throw new AppError(
            409,
            ERR.STORAGE_CODE_CONFLICT,
            `storage code ${code} already exists in this company`,
          );
        }
        throw e;
      }
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_FUEL_STORAGE_CREATED',
          entityType: 'MACHINE_FUEL_STORAGE',
          entityId: storage.id,
          statusAfter: 'ACTIVE',
          metadata: { code, siteId: chain.id, departmentId: dept.id },
        }) as never,
      });
      await this.recordReceipt(
        tx,
        companyId,
        'storage.create',
        input.idempotencyKey,
        fp,
        'STORAGE',
        storage.id,
        actor.actorId,
      );
      return { storage, replayed: false };
    }, TX_OPTS);
  }

  /** Settings update — name/location/capacity/measurement/thresholds/alerts.
   *  Threshold edits RE-EVALUATE the low-stock condition against the current
   *  balance inside the same transaction: raising the threshold above the
   *  current balance opens an episode immediately. Disabling alerts freezes
   *  evaluation — it never falsifies the physical low-stock condition: an
   *  open episode stays factually open (no new notifications) until re-enable
   *  or replenishment re-evaluates it. */
  async updateStorage(
    actor: ActorContext,
    companyId: string,
    storageId: string,
    patch: {
      name?: string | null;
      locationText?: string | null;
      measuredCapacityLitres?: number | null;
      measurementMethod?: string | null;
      calibrationJson?: Record<string, unknown> | null;
      lowStockThresholdLitres?: number;
      lowStockRecoveryLitres?: number | null;
      lowStockAlertsEnabled?: boolean;
      reminderCadenceMinutes?: number | null;
      reminderMaxCount?: number;
      expectedVersion: number;
      idempotencyKey?: string;
    },
  ) {
    const before = await this.loadStorage(companyId, storageId);
    await this.assertStorageAuthority(
      actor,
      companyId,
      before,
      OP_FUEL_STORAGE_MANAGE,
      PERM_FUEL_MANAGE,
    );
    const fp = this.fingerprintPayload('storage.update', { storageId, ...patch });
    return this.prisma.$transaction(async (tx) => {
      const replay = await this.checkReplay(
        tx,
        companyId,
        'storage.update',
        patch.idempotencyKey,
        fp,
      );
      if (replay !== null) {
        return {
          storage: await tx.machineFuelStorage.findFirst({ where: { id: storageId, companyId } }),
          replayed: true,
        };
      }
      const locked = await this.lockStorage(tx, companyId, storageId);
      const threshold =
        patch.lowStockThresholdLitres !== undefined
          ? litre(patch.lowStockThresholdLitres, 'lowStockThresholdLitres', { allowZero: true })
          : dec(locked.lowStockThresholdLitres);
      const recovery =
        patch.lowStockRecoveryLitres === null
          ? null
          : patch.lowStockRecoveryLitres !== undefined
            ? litre(patch.lowStockRecoveryLitres, 'lowStockRecoveryLitres', { allowZero: true })
            : locked.lowStockRecoveryLitres !== null
              ? dec(locked.lowStockRecoveryLitres)
              : null;
      if (recovery?.lt(threshold) === true) {
        throw new AppError(
          422,
          ERR.RECOVERY_BELOW_THRESHOLD,
          'recovery boundary must be at or above the threshold',
        );
      }
      const capacity =
        patch.measuredCapacityLitres === null
          ? null
          : patch.measuredCapacityLitres !== undefined
            ? litre(patch.measuredCapacityLitres, 'measuredCapacityLitres')
            : undefined;
      if (capacity instanceof Decimal && dec(locked.postedBalanceLitres).gt(capacity)) {
        throw new AppError(
          409,
          ERR.CAPACITY_EXCEEDED,
          'measured capacity cannot be set below the current posted balance',
        );
      }
      const data: Record<string, unknown> = { version: { increment: 1 } };
      if (patch.name !== undefined && patch.name !== null) data.name = patch.name.trim();
      if (patch.locationText !== undefined) data.locationText = patch.locationText;
      if (capacity !== undefined) data.measuredCapacityLitres = capacity;
      if (patch.measurementMethod !== undefined && patch.measurementMethod !== null)
        data.measurementMethod = patch.measurementMethod;
      if (patch.calibrationJson !== undefined) data.calibrationJson = patch.calibrationJson;
      data.lowStockThresholdLitres = threshold;
      data.lowStockRecoveryLitres = recovery;
      if (patch.lowStockAlertsEnabled !== undefined)
        data.lowStockAlertsEnabled = patch.lowStockAlertsEnabled;
      if (patch.reminderCadenceMinutes !== undefined)
        data.reminderCadenceMinutes = patch.reminderCadenceMinutes;
      if (patch.reminderMaxCount !== undefined) data.reminderMaxCount = patch.reminderMaxCount;
      const updated = await tx.machineFuelStorage.updateMany({
        where: { id: storageId, companyId, version: patch.expectedVersion },
        data: data as never,
      });
      if (updated.count !== 1) {
        throw new AppError(409, ERR.VERSION_CONFLICT, 'the storage changed — reload and retry');
      }
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_FUEL_STORAGE_UPDATED',
          entityType: 'MACHINE_FUEL_STORAGE',
          entityId: storageId,
          metadata: {
            code: locked.code,
            patchKeys: Object.keys(patch).filter((k) => k !== 'idempotencyKey'),
          },
        }) as never,
      });
      // Threshold/settings edits re-evaluate the condition against the
      // current posted balance — but only when alerts are enabled.
      const after = (await tx.machineFuelStorage.findFirst({
        where: { id: storageId },
      })) as unknown as StorageRow;
      await this.evaluateLowStock(tx, after, dec(after.postedBalanceLitres), actor);
      await this.recordReceipt(
        tx,
        companyId,
        'storage.update',
        patch.idempotencyKey,
        fp,
        'STORAGE',
        storageId,
        actor.actorId,
      );
      return {
        storage: await tx.machineFuelStorage.findFirst({ where: { id: storageId, companyId } }),
        replayed: false,
      };
    }, TX_OPTS);
  }

  /** Deactivation rules (all enforced inside the row lock):
   *   - nonzero posted balance → 409 STORAGE_HAS_BALANCE;
   *   - PENDING adjustment or reversal proposals → 409 STORAGE_PENDING_WORK;
   *   - outstanding transfers (DRAFT/IN_TRANSIT/DISPUTED at either end) → 409;
   *   - an open low-stock episode resolves with reason DEACTIVATED. */
  async deactivateStorage(
    actor: ActorContext,
    companyId: string,
    storageId: string,
    input: { reason: string; expectedVersion: number; idempotencyKey?: string },
  ) {
    const before = await this.loadStorage(companyId, storageId);
    await this.assertStorageAuthority(
      actor,
      companyId,
      before,
      OP_FUEL_STORAGE_MANAGE,
      PERM_FUEL_MANAGE,
    );
    const fp = this.fingerprintPayload('storage.deactivate', { storageId, ...input });
    return this.prisma.$transaction(async (tx) => {
      const replay = await this.checkReplay(
        tx,
        companyId,
        'storage.deactivate',
        input.idempotencyKey,
        fp,
      );
      if (replay !== null) {
        return {
          storage: await tx.machineFuelStorage.findFirst({ where: { id: storageId, companyId } }),
          replayed: true,
        };
      }
      const locked = await this.lockStorage(tx, companyId, storageId);
      if (!locked.active) {
        throw new AppError(409, ERR.STORAGE_INACTIVE, 'storage is already inactive');
      }
      if (!dec(locked.postedBalanceLitres).isZero()) {
        throw new AppError(
          409,
          ERR.STORAGE_HAS_BALANCE,
          `storage holds ${dec(locked.postedBalanceLitres).toFixed(3)} L — deactivation requires a zero posted balance`,
        );
      }
      const pendingAdjustments = await tx.machineFuelAdjustment.count({
        where: { companyId, storageId, status: 'PENDING_APPROVAL' },
      });
      const pendingReversals = await tx.machineFuelReversal.count({
        where: { companyId, storageId, status: 'PENDING_APPROVAL' },
      });
      const outstandingTransfers = await tx.machineFuelTransfer.count({
        where: {
          companyId,
          status: { in: ['DRAFT', 'IN_TRANSIT', 'DISPUTED', 'RECEIVED'] },
          OR: [{ sourceStorageId: storageId }, { destinationStorageId: storageId }],
        },
      });
      if (pendingAdjustments + pendingReversals + outstandingTransfers > 0) {
        throw new AppError(
          409,
          ERR.STORAGE_PENDING_WORK,
          `deactivation blocked by pending work: ${pendingAdjustments} adjustments, ${pendingReversals} reversals, ${outstandingTransfers} open transfers`,
        );
      }
      const updated = await tx.machineFuelStorage.updateMany({
        where: { id: storageId, companyId, version: input.expectedVersion },
        data: {
          active: false,
          deactivatedAt: new Date(),
          deactivationReason: input.reason.slice(0, 500),
          version: { increment: 1 },
        },
      });
      if (updated.count !== 1) {
        throw new AppError(409, ERR.VERSION_CONFLICT, 'the storage changed — reload and retry');
      }
      const open = await tx.machineFuelAlertEpisode.findFirst({
        where: { storageId, status: 'OPEN' },
      });
      if (open !== null) {
        await tx.machineFuelAlertEpisode.update({
          where: { id: open.id },
          data: { status: 'RESOLVED', resolvedAt: new Date(), resolutionReason: 'DEACTIVATED' },
        });
      }
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_FUEL_STORAGE_DEACTIVATED',
          entityType: 'MACHINE_FUEL_STORAGE',
          entityId: storageId,
          statusBefore: 'ACTIVE',
          statusAfter: 'INACTIVE',
          metadata: { code: locked.code },
        }) as never,
      });
      await this.recordReceipt(
        tx,
        companyId,
        'storage.deactivate',
        input.idempotencyKey,
        fp,
        'STORAGE',
        storageId,
        actor.actorId,
      );
      return {
        storage: await tx.machineFuelStorage.findFirst({ where: { id: storageId, companyId } }),
        replayed: false,
      };
    }, TX_OPTS);
  }

  async reactivateStorage(
    actor: ActorContext,
    companyId: string,
    storageId: string,
    input: { expectedVersion: number; idempotencyKey?: string },
  ) {
    const before = await this.loadStorage(companyId, storageId);
    await this.assertStorageAuthority(
      actor,
      companyId,
      before,
      OP_FUEL_STORAGE_MANAGE,
      PERM_FUEL_MANAGE,
    );
    return this.prisma.$transaction(async (tx) => {
      const locked = await this.lockStorage(tx, companyId, storageId);
      if (locked.active) {
        return {
          storage: await tx.machineFuelStorage.findFirst({ where: { id: storageId, companyId } }),
          replayed: false,
        };
      }
      const updated = await tx.machineFuelStorage.updateMany({
        where: { id: storageId, companyId, version: input.expectedVersion },
        data: {
          active: true,
          deactivatedAt: null,
          deactivationReason: null,
          version: { increment: 1 },
        },
      });
      if (updated.count !== 1) {
        throw new AppError(409, ERR.VERSION_CONFLICT, 'the storage changed — reload and retry');
      }
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_FUEL_STORAGE_REACTIVATED',
          entityType: 'MACHINE_FUEL_STORAGE',
          entityId: storageId,
          statusBefore: 'INACTIVE',
          statusAfter: 'ACTIVE',
          metadata: { code: locked.code },
        }) as never,
      });
      const after = (await tx.machineFuelStorage.findFirst({
        where: { id: storageId },
      })) as unknown as StorageRow;
      await this.evaluateLowStock(tx, after, dec(after.postedBalanceLitres), actor);
      return {
        storage: await tx.machineFuelStorage.findFirst({ where: { id: storageId, companyId } }),
        replayed: false,
      };
    }, TX_OPTS);
  }

  // ==================================================================
  // OPENING BALANCE — count-backed, one-shot, zero-openings explicit.
  //   initializedAt NULL means missing initialization; a posted zero-quantity
  //   OPENING_BALANCE entry means genuine zero opening. The two are never
  //   conflated: posting any stock-affecting command before initialization
  //   is rejected with MACHINE_FUEL_NOT_INITIALIZED.
  // ==================================================================

  async initializeOpening(
    actor: ActorContext,
    companyId: string,
    storageId: string,
    input: {
      observedQuantityLitres: number;
      countedAt: string;
      measurementMethod: string;
      evidenceDocumentIds?: string[];
      note?: string;
      idempotencyKey?: string;
    },
  ) {
    const before = await this.loadStorage(companyId, storageId);
    await this.assertStorageAuthority(
      actor,
      companyId,
      before,
      OP_FUEL_STOCK_RECEIVE,
      PERM_FUEL_MANAGE,
    );
    const qty = litre(input.observedQuantityLitres, 'observedQuantityLitres', { allowZero: true });
    const fp = this.fingerprintPayload('storage.initializeOpening', { storageId, ...input });
    return this.prisma.$transaction(async (tx) => {
      const replay = await this.checkReplay(
        tx,
        companyId,
        'storage.initializeOpening',
        input.idempotencyKey,
        fp,
      );
      if (replay !== null) {
        return {
          storage: await tx.machineFuelStorage.findFirst({ where: { id: storageId, companyId } }),
          replayed: true,
        };
      }
      const locked = await this.lockStorage(tx, companyId, storageId);
      if (!locked.active) throw new AppError(409, ERR.STORAGE_INACTIVE, 'storage is inactive');
      if (locked.initializedAt !== null || locked.ledgerVersion !== 0) {
        throw new AppError(
          409,
          ERR.ALREADY_INITIALIZED,
          'opening balance already initialized — corrections go through reversal or adjustment, never a second opening',
        );
      }
      const chain = {
        id: locked.siteId,
        projectId: locked.projectId,
        headOfficeId: await this.headOfficeOf(companyId, locked.projectId),
      };
      await this.validateDocuments(tx, companyId, chain, input.evidenceDocumentIds ?? []);
      // The opening IS a physical count observation — recorded as a stock
      // count row pinned at ledger version 0 so later reconciliation math is
      // uniform, then posted as the OPENING_BALANCE ledger movement.
      const countedAt = new Date(input.countedAt);
      const count = await tx.machineFuelStockCount.create({
        data: {
          companyId,
          storageId,
          projectId: locked.projectId,
          siteId: locked.siteId,
          countedAt,
          pinnedLedgerVersion: 0,
          expectedQuantityLitres: new Decimal(0) as never,
          observedQuantityLitres: qty as never,
          varianceLitres: qty as never,
          measurementMethod: input.measurementMethod as never,
          evidenceDocumentIds: input.evidenceDocumentIds ?? [],
          note: input.note ?? 'opening initialization count',
          status: 'ACCEPTED',
          countedByPrincipalId: actor.actorId,
        },
      });
      const { entry, newBalance } = await this.postEntry(tx, {
        storage: locked,
        entryType: 'OPENING_BALANCE',
        quantityIn: qty,
        quantityOut: new Decimal(0),
        effectiveAt: countedAt,
        actorPrincipalId: actor.actorId,
        countId: count.id,
        reasonText: input.note ?? 'opening initialization',
        evidenceDocumentIds: input.evidenceDocumentIds ?? [],
        metaJson: { openingCount: true },
      });
      await tx.machineFuelStockCount.update({
        where: { id: count.id },
        data: { note: `opening initialization count — ledger entry ${entry.entryCode}` },
      });
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_FUEL_OPENING_INITIALIZED',
          entityType: 'MACHINE_FUEL_STORAGE',
          entityId: storageId,
          statusBefore: 'UNINITIALIZED',
          statusAfter: 'INITIALIZED',
          metadata: { code: locked.code, quantityLitres: qty.toFixed(3), ledgerEntryId: entry.id },
        }) as never,
      });
      const after = (await tx.machineFuelStorage.findFirst({
        where: { id: storageId },
      })) as unknown as StorageRow;
      await this.evaluateLowStock(tx, after, newBalance, actor);
      await this.recordReceipt(
        tx,
        companyId,
        'storage.initializeOpening',
        input.idempotencyKey,
        fp,
        'STORAGE',
        storageId,
        actor.actorId,
      );
      return {
        storage: await tx.machineFuelStorage.findFirst({ where: { id: storageId, companyId } }),
        ledgerEntry: entry,
        replayed: false,
      };
    }, TX_OPTS);
  }

  private requireInitialized(storage: StorageRow): void {
    if (storage.initializedAt === null) {
      throw new AppError(
        409,
        ERR.NOT_INITIALIZED,
        'storage has no opening initialization — post the count-backed opening first (genuine zero opening is a valid explicit opening)',
      );
    }
  }

  private requireActive(storage: StorageRow): void {
    if (!storage.active) throw new AppError(409, ERR.STORAGE_INACTIVE, 'storage is inactive');
  }

  // ==================================================================
  // RECEIPTS — DRAFT → POSTED | DISCARDED. Only POSTED moves stock, and
  // only by actualQuantityLitres — never the supplier-stated quantity.
  // ==================================================================

  async createReceipt(
    actor: ActorContext,
    companyId: string,
    storageId: string,
    input: {
      deliveredAt: string;
      actualQuantityLitres: number;
      supplierName?: string;
      supplierReference?: string;
      challanNumber?: string;
      invoiceNumber?: string;
      referenceNumber?: string;
      statedQuantityLitres?: number;
      discrepancyNote?: string;
      unitPriceInr?: number;
      totalPriceInr?: number;
      vehicleRegistration?: string;
      receivedFromText?: string;
      receiptSlipDocumentIds?: string[];
      photoDocumentIds?: string[];
      remarks?: string;
      idempotencyKey?: string;
    },
  ) {
    const before = await this.loadStorage(companyId, storageId);
    await this.assertStorageAuthority(
      actor,
      companyId,
      before,
      OP_FUEL_STOCK_RECEIVE,
      PERM_FUEL_MANAGE,
    );
    const fp = this.fingerprintPayload('receipt.create', { storageId, ...input });
    return this.prisma.$transaction(async (tx) => {
      const replay = await this.checkReplay(
        tx,
        companyId,
        'receipt.create',
        input.idempotencyKey,
        fp,
      );
      if (replay !== null) {
        const replayed = await tx.machineFuelReceipt.findFirst({
          where: { id: replay.entityId, companyId },
        });
        const [enriched] = replayed
          ? await this.enrichReceiptsWithDocuments(tx, companyId, [replayed])
          : [null];
        return {
          receipt: enriched,
          replayed: true,
        };
      }
      const locked = await this.lockStorage(tx, companyId, storageId);
      this.requireActive(locked);
      const validated = this.validateReceiptPayload(locked, input);
      const chain = {
        id: locked.siteId,
        projectId: locked.projectId,
        headOfficeId: await this.headOfficeOf(companyId, locked.projectId),
      };
      await this.validateDocuments(tx, companyId, chain, [
        ...(input.receiptSlipDocumentIds ?? []),
        ...(input.photoDocumentIds ?? []),
      ]);
      const receipt = await tx.machineFuelReceipt.create({
        data: {
          companyId,
          storageId,
          projectId: locked.projectId,
          siteId: locked.siteId,
          status: 'DRAFT',
          ...validated,
          createdByPrincipalId: actor.actorId,
        } as never,
      });
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_FUEL_RECEIPT_DRAFTED',
          entityType: 'MACHINE_FUEL_RECEIPT',
          entityId: receipt.id,
          statusAfter: 'DRAFT',
          metadata: {
            storageCode: locked.code,
            actualQuantityLitres: String(input.actualQuantityLitres),
          },
        }) as never,
      });
      await this.recordReceipt(
        tx,
        companyId,
        'receipt.create',
        input.idempotencyKey,
        fp,
        'RECEIPT',
        receipt.id,
        actor.actorId,
      );
      const [enriched] = await this.enrichReceiptsWithDocuments(tx, companyId, [receipt]);
      return { receipt: enriched, replayed: false };
    }, TX_OPTS);
  }

  /** Payload validation shared by create/edit. Prices: when both unit and
   *  total are present they must agree within ±1.00 INR of unit×actual —
   *  supplier invoices round per-line; wider gaps are rejected, never
   *  silently re-derived. When only unit is present the server computes the
   *  total. Currency is INR only. */
  private validateReceiptPayload(
    storage: StorageRow,
    input: {
      deliveredAt: string;
      actualQuantityLitres: number;
      statedQuantityLitres?: number;
      unitPriceInr?: number;
      totalPriceInr?: number;
      supplierName?: string;
      supplierReference?: string;
      challanNumber?: string;
      invoiceNumber?: string;
      referenceNumber?: string;
      discrepancyNote?: string;
      vehicleRegistration?: string;
      receivedFromText?: string;
      receiptSlipDocumentIds?: string[];
      photoDocumentIds?: string[];
      remarks?: string;
    },
  ): Record<string, unknown> {
    const actual = litre(input.actualQuantityLitres, 'actualQuantityLitres');
    const stated =
      input.statedQuantityLitres !== undefined
        ? litre(input.statedQuantityLitres, 'statedQuantityLitres', { allowZero: true })
        : null;
    if (storage.measuredCapacityLitres !== null && actual.gt(dec(storage.measuredCapacityLitres))) {
      throw new AppError(
        409,
        ERR.CAPACITY_EXCEEDED,
        'actual quantity exceeds the measured tank capacity',
      );
    }
    const money = (v: number, field: string): Decimal => {
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
        throw new AppError(
          422,
          ERR.QUANTITY_INVALID,
          `${field}: a non-negative INR amount is required`,
        );
      }
      const d = new Decimal(v);
      if (d.decimalPlaces() > 2) {
        throw new AppError(
          422,
          ERR.PRECISION_UNSUPPORTED,
          `${field}: INR amounts support at most 2 decimal places`,
        );
      }
      return d;
    };
    const unit =
      input.unitPriceInr !== undefined ? money(input.unitPriceInr, 'unitPriceInr') : null;
    let total =
      input.totalPriceInr !== undefined ? money(input.totalPriceInr, 'totalPriceInr') : null;
    if (unit !== null && total !== null) {
      const expected = unit.mul(actual);
      if (total.minus(expected).abs().gt(new Decimal('1.00'))) {
        throw new AppError(
          422,
          ERR.PRICE_MISMATCH,
          `totalPriceInr ${total.toFixed(2)} disagrees with unitPrice × quantity ${expected.toFixed(2)} beyond the ±1.00 INR rounding tolerance`,
        );
      }
    } else if (unit !== null && total === null) {
      total = unit.mul(actual).toDecimalPlaces(2);
    }
    const discrepancy = stated !== null ? stated.minus(actual) : null;
    return {
      deliveredAt: new Date(input.deliveredAt),
      actualQuantityLitres: actual,
      statedQuantityLitres: stated,
      discrepancyLitres: discrepancy,
      discrepancyNote: input.discrepancyNote ?? null,
      supplierName: input.supplierName ?? null,
      supplierReference: input.supplierReference ?? null,
      challanNumber: input.challanNumber ?? null,
      invoiceNumber: input.invoiceNumber ?? null,
      referenceNumber: input.referenceNumber ?? null,
      unitPriceInr: unit,
      totalPriceInr: total,
      vehicleRegistration: input.vehicleRegistration ?? null,
      receivedFromText: input.receivedFromText ?? null,
      receiptSlipDocumentIds: input.receiptSlipDocumentIds ?? [],
      photoDocumentIds: input.photoDocumentIds ?? [],
      remarks: input.remarks ?? null,
    };
  }

  /** Draft edit — full replacement of editable fields. POSTED receipts are
   *  immutable; corrections go through reversal. */
  async updateReceipt(
    actor: ActorContext,
    companyId: string,
    receiptId: string,
    input: {
      deliveredAt: string;
      actualQuantityLitres: number;
      statedQuantityLitres?: number;
      unitPriceInr?: number;
      totalPriceInr?: number;
      supplierName?: string;
      supplierReference?: string;
      challanNumber?: string;
      invoiceNumber?: string;
      referenceNumber?: string;
      discrepancyNote?: string;
      vehicleRegistration?: string;
      receivedFromText?: string;
      receiptSlipDocumentIds?: string[];
      photoDocumentIds?: string[];
      remarks?: string;
      expectedVersion: number;
      idempotencyKey?: string;
    },
  ) {
    const existing = await this.prisma.machineFuelReceipt.findFirst({
      where: { id: receiptId, companyId },
    });
    if (existing === null) throw new AppError(404, ERR.RECEIPT_NOT_FOUND, 'receipt not found');
    const storage = await this.loadStorage(companyId, existing.storageId);
    await this.assertStorageAuthority(
      actor,
      companyId,
      storage,
      OP_FUEL_STOCK_RECEIVE,
      PERM_FUEL_MANAGE,
    );
    const fp = this.fingerprintPayload('receipt.update', { receiptId, ...input });
    return this.prisma.$transaction(async (tx) => {
      const replay = await this.checkReplay(
        tx,
        companyId,
        'receipt.update',
        input.idempotencyKey,
        fp,
      );
      if (replay !== null) {
        const replayed = await tx.machineFuelReceipt.findFirst({
          where: { id: receiptId, companyId },
        });
        const [enriched] = replayed
          ? await this.enrichReceiptsWithDocuments(tx, companyId, [replayed])
          : [null];
        return {
          receipt: enriched,
          replayed: true,
        };
      }
      const locked = await this.lockStorage(tx, companyId, existing.storageId);
      const current = await tx.machineFuelReceipt.findFirst({
        where: { id: receiptId, companyId },
      });
      if (current === null) throw new AppError(404, ERR.RECEIPT_NOT_FOUND, 'receipt not found');
      if (current.status !== 'DRAFT') {
        throw new AppError(
          409,
          ERR.RECEIPT_NOT_DRAFT,
          `receipt is ${current.status} — only DRAFT receipts are editable`,
        );
      }
      const validated = this.validateReceiptPayload(locked, input);
      const updated = await tx.machineFuelReceipt.updateMany({
        where: { id: receiptId, companyId, version: input.expectedVersion },
        data: { ...validated, version: { increment: 1 } } as never,
      });
      if (updated.count !== 1) {
        throw new AppError(409, ERR.VERSION_CONFLICT, 'the receipt changed — reload and retry');
      }
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_FUEL_RECEIPT_EDITED',
          entityType: 'MACHINE_FUEL_RECEIPT',
          entityId: receiptId,
          statusBefore: 'DRAFT',
          statusAfter: 'DRAFT',
          metadata: { storageCode: locked.code },
        }) as never,
      });
      await this.recordReceipt(
        tx,
        companyId,
        'receipt.update',
        input.idempotencyKey,
        fp,
        'RECEIPT',
        receiptId,
        actor.actorId,
      );
      const refreshed = await tx.machineFuelReceipt.findFirst({
        where: { id: receiptId, companyId },
      });
      const [enriched] = refreshed
        ? await this.enrichReceiptsWithDocuments(tx, companyId, [refreshed])
        : [null];
      return {
        receipt: enriched,
        replayed: false,
      };
    }, TX_OPTS);
  }

  /** Posting a receipt: adds ONLY actualQuantityLitres. Authority is
   *  re-validated at posting time inside this method — a draft created by
   *  someone since-revoked cannot be posted by replaying the command. */
  async postReceipt(
    actor: ActorContext,
    companyId: string,
    receiptId: string,
    input: { expectedVersion: number; idempotencyKey?: string },
  ) {
    const existing = await this.prisma.machineFuelReceipt.findFirst({
      where: { id: receiptId, companyId },
    });
    if (existing === null) throw new AppError(404, ERR.RECEIPT_NOT_FOUND, 'receipt not found');
    const storage = await this.loadStorage(companyId, existing.storageId);
    await this.assertStorageAuthority(
      actor,
      companyId,
      storage,
      OP_FUEL_STOCK_RECEIVE,
      PERM_FUEL_MANAGE,
    );
    const fp = this.fingerprintPayload('receipt.post', { receiptId, ...input });
    return this.prisma.$transaction(async (tx) => {
      const replay = await this.checkReplay(
        tx,
        companyId,
        'receipt.post',
        input.idempotencyKey,
        fp,
      );
      if (replay !== null) {
        const replayed = await tx.machineFuelReceipt.findFirst({
          where: { id: receiptId, companyId },
        });
        const [enriched] = replayed
          ? await this.enrichReceiptsWithDocuments(tx, companyId, [replayed])
          : [null];
        return {
          receipt: enriched,
          replayed: true,
        };
      }
      const locked = await this.lockStorage(tx, companyId, existing.storageId);
      this.requireActive(locked);
      this.requireInitialized(locked);
      const current = await tx.machineFuelReceipt.findFirst({
        where: { id: receiptId, companyId },
      });
      if (current === null) throw new AppError(404, ERR.RECEIPT_NOT_FOUND, 'receipt not found');
      if (current.status === 'POSTED') {
        throw new AppError(409, ERR.RECEIPT_ALREADY_POSTED, 'receipt is already posted');
      }
      if (current.status !== 'DRAFT') {
        throw new AppError(
          409,
          ERR.RECEIPT_NOT_DRAFT,
          `receipt is ${current.status} — only DRAFT receipts can post`,
        );
      }
      const qty = dec(current.actualQuantityLitres);
      const { entry, newBalance } = await this.postEntry(tx, {
        storage: locked,
        entryType: 'RECEIPT',
        quantityIn: qty,
        quantityOut: new Decimal(0),
        effectiveAt: current.deliveredAt,
        actorPrincipalId: actor.actorId,
        receiptId,
        reasonText: current.remarks,
        evidenceDocumentIds: [...current.receiptSlipDocumentIds, ...current.photoDocumentIds],
        metaJson: {
          challanNumber: current.challanNumber,
          invoiceNumber: current.invoiceNumber,
          supplierName: current.supplierName,
        },
      });
      const transitioned = await tx.machineFuelReceipt.updateMany({
        where: { id: receiptId, companyId, version: input.expectedVersion },
        data: {
          status: 'POSTED',
          postedByPrincipalId: actor.actorId,
          serverReceivedAt: new Date(),
          ledgerEntryId: entry.id,
          version: { increment: 1 },
        },
      });
      if (transitioned.count !== 1) {
        throw new AppError(409, ERR.VERSION_CONFLICT, 'the receipt changed — reload and retry');
      }
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_FUEL_RECEIPT_POSTED',
          entityType: 'MACHINE_FUEL_RECEIPT',
          entityId: receiptId,
          statusBefore: 'DRAFT',
          statusAfter: 'POSTED',
          metadata: {
            storageCode: locked.code,
            quantityLitres: qty.toFixed(3),
            ledgerEntryId: entry.id,
          },
        }) as never,
      });
      const recipients = await this.fuelRecipients(tx, companyId, existing.storageId);
      await this.emitOutbox(tx, {
        companyId,
        eventType: EVT_FUEL_RECEIPT_POSTED,
        aggregateType: 'MACHINE_FUEL_RECEIPT',
        aggregateId: receiptId,
        eventKey: `fuel-receipt:${receiptId}:posted`,
        payload: {
          recipientPrincipalIds: recipients.filter((p) => p !== actor.actorId),
          summary: {
            storageCode: locked.code,
            quantity: qty.toFixed(3),
            balance: newBalance.toFixed(3),
          },
        },
      });
      const after = (await tx.machineFuelStorage.findFirst({
        where: { id: existing.storageId },
      })) as unknown as StorageRow;
      await this.evaluateLowStock(tx, after, newBalance, actor);
      await this.recordReceipt(
        tx,
        companyId,
        'receipt.post',
        input.idempotencyKey,
        fp,
        'RECEIPT',
        receiptId,
        actor.actorId,
      );
      const posted = await tx.machineFuelReceipt.findFirst({
        where: { id: receiptId, companyId },
      });
      const [enriched] = posted
        ? await this.enrichReceiptsWithDocuments(tx, companyId, [posted])
        : [null];
      return {
        receipt: enriched,
        replayed: false,
      };
    }, TX_OPTS);
  }

  async discardReceipt(
    actor: ActorContext,
    companyId: string,
    receiptId: string,
    input: { expectedVersion: number; reason?: string; idempotencyKey?: string },
  ) {
    const existing = await this.prisma.machineFuelReceipt.findFirst({
      where: { id: receiptId, companyId },
    });
    if (existing === null) throw new AppError(404, ERR.RECEIPT_NOT_FOUND, 'receipt not found');
    const storage = await this.loadStorage(companyId, existing.storageId);
    await this.assertStorageAuthority(
      actor,
      companyId,
      storage,
      OP_FUEL_STOCK_RECEIVE,
      PERM_FUEL_MANAGE,
    );
    const fp = this.fingerprintPayload('receipt.discard', { receiptId, ...input });
    return this.prisma.$transaction(async (tx) => {
      const replay = await this.checkReplay(
        tx,
        companyId,
        'receipt.discard',
        input.idempotencyKey,
        fp,
      );
      if (replay !== null) {
        const replayed = await tx.machineFuelReceipt.findFirst({
          where: { id: receiptId, companyId },
        });
        const [enriched] = replayed
          ? await this.enrichReceiptsWithDocuments(tx, companyId, [replayed])
          : [null];
        return {
          receipt: enriched,
          replayed: true,
        };
      }
      await this.lockStorage(tx, companyId, existing.storageId);
      const current = await tx.machineFuelReceipt.findFirst({
        where: { id: receiptId, companyId },
      });
      if (current === null) throw new AppError(404, ERR.RECEIPT_NOT_FOUND, 'receipt not found');
      if (current.status !== 'DRAFT') {
        throw new AppError(
          409,
          ERR.RECEIPT_NOT_DRAFT,
          `receipt is ${current.status} — only DRAFT receipts can be discarded`,
        );
      }
      const updated = await tx.machineFuelReceipt.updateMany({
        where: { id: receiptId, companyId, version: input.expectedVersion },
        data: {
          status: 'DISCARDED',
          remarks: input.reason ?? current.remarks,
          version: { increment: 1 },
        },
      });
      if (updated.count !== 1) {
        throw new AppError(409, ERR.VERSION_CONFLICT, 'the receipt changed — reload and retry');
      }
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_FUEL_RECEIPT_DISCARDED',
          entityType: 'MACHINE_FUEL_RECEIPT',
          entityId: receiptId,
          statusBefore: 'DRAFT',
          statusAfter: 'DISCARDED',
          metadata: {},
        }) as never,
      });
      await this.recordReceipt(
        tx,
        companyId,
        'receipt.discard',
        input.idempotencyKey,
        fp,
        'RECEIPT',
        receiptId,
        actor.actorId,
      );
      return {
        receipt: await tx.machineFuelReceipt.findFirst({ where: { id: receiptId, companyId } }),
        replayed: false,
      };
    }, TX_OPTS);
  }

  // ==================================================================
  // PHYSICAL COUNTS — observations, never movements. A count pins the
  // ledger version at creation; movements posting afterwards are exposed
  // on the count row. A count never posts variance by itself — only the
  // adjustment decision path may move stock, and only after exact
  // reconciliation against the traceable baseline.
  // ==================================================================

  /** Movements posted after the count's pinned version, classified by
   *  whether their PHYSICAL time (effectiveAt) precedes the observation —
   *  the exact input to decision-time reconciliation. */
  private async countWithMovements(tx: Tx, companyId: string, countId: string) {
    const count = await tx.machineFuelStockCount.findFirst({ where: { id: countId, companyId } });
    if (count === null) return null;
    const after = await tx.machineFuelLedgerEntry.findMany({
      where: {
        companyId,
        storageId: count.storageId,
        postingSeq: { gt: count.pinnedLedgerVersion },
      },
      orderBy: { postingSeq: 'asc' },
      select: {
        id: true,
        entryType: true,
        quantityInLitres: true,
        quantityOutLitres: true,
        effectiveAt: true,
        postingSeq: true,
        postedAt: true,
      },
    });
    return {
      ...count,
      movementsAfterPin: after.map((e) => ({
        ledgerEntryId: e.id,
        entryType: e.entryType,
        quantityInLitres: e.quantityInLitres,
        quantityOutLitres: e.quantityOutLitres,
        effectiveAt: e.effectiveAt,
        postedAt: e.postedAt,
        postingSeq: e.postingSeq,
        physicallyBeforeCount: e.effectiveAt <= count.countedAt,
      })),
    };
  }

  /** Keep the stored staleness flag current — it is a projection, never
   *  the protection (the decision-time reconciliation is). */
  private async refreshCountStaleness(companyId: string, countId: string): Promise<void> {
    const count = await this.prisma.machineFuelStockCount.findFirst({
      where: { id: countId, companyId },
    });
    if (count === null) return;
    const after = await this.prisma.machineFuelLedgerEntry.count({
      where: {
        companyId,
        storageId: count.storageId,
        postingSeq: { gt: count.pinnedLedgerVersion },
      },
    });
    if (after > 0 !== count.staleMovementWarning) {
      await this.prisma.machineFuelStockCount.update({
        where: { id: countId },
        data: { staleMovementWarning: after > 0 },
      });
    }
  }

  async recordCount(
    actor: ActorContext,
    companyId: string,
    storageId: string,
    input: {
      countedAt: string;
      observedQuantityLitres: number;
      measurementMethod: string;
      evidenceDocumentIds?: string[];
      note?: string;
      idempotencyKey?: string;
    },
  ) {
    const before = await this.loadStorage(companyId, storageId);
    await this.assertStorageAuthority(
      actor,
      companyId,
      before,
      OP_FUEL_STOCK_ADJUST,
      PERM_FUEL_MANAGE,
    );
    const observed = litre(input.observedQuantityLitres, 'observedQuantityLitres', {
      allowZero: true,
    });
    const fp = this.fingerprintPayload('count.record', { storageId, ...input });
    return this.prisma.$transaction(async (tx) => {
      const replay = await this.checkReplay(
        tx,
        companyId,
        'count.record',
        input.idempotencyKey,
        fp,
      );
      if (replay !== null) {
        return {
          count: await tx.machineFuelStockCount.findFirst({
            where: { id: replay.entityId, companyId },
          }),
          replayed: true,
        };
      }
      const locked = await this.lockStorage(tx, companyId, storageId);
      this.requireActive(locked);
      this.requireInitialized(locked);
      const chain = {
        id: locked.siteId,
        projectId: locked.projectId,
        headOfficeId: await this.headOfficeOf(companyId, locked.projectId),
      };
      await this.validateDocuments(tx, companyId, chain, input.evidenceDocumentIds ?? []);
      const expected = dec(locked.postedBalanceLitres);
      const countedAt = new Date(input.countedAt);
      const count = await tx.machineFuelStockCount.create({
        data: {
          companyId,
          storageId,
          projectId: locked.projectId,
          siteId: locked.siteId,
          countedAt,
          pinnedLedgerVersion: locked.ledgerVersion,
          expectedQuantityLitres: expected as never,
          observedQuantityLitres: observed as never,
          varianceLitres: observed.minus(expected) as never,
          measurementMethod: input.measurementMethod as never,
          evidenceDocumentIds: input.evidenceDocumentIds ?? [],
          note: input.note ?? null,
          status: 'RECORDED',
          countedByPrincipalId: actor.actorId,
        },
      });
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_FUEL_COUNT_RECORDED',
          entityType: 'MACHINE_FUEL_COUNT',
          entityId: count.id,
          statusAfter: 'RECORDED',
          metadata: {
            storageCode: locked.code,
            pinnedLedgerVersion: locked.ledgerVersion,
            varianceLitres: observed.minus(expected).toFixed(3),
          },
        }) as never,
      });
      // Nonzero variance → notify responsible staff and PI/PD. This is an
      // observation notice, never a stock movement.
      if (!observed.minus(expected).isZero()) {
        const recipients = await this.fuelRecipients(tx, companyId, storageId);
        await this.emitOutbox(tx, {
          companyId,
          eventType: EVT_FUEL_COUNT_VARIANCE,
          aggregateType: 'MACHINE_FUEL_COUNT',
          aggregateId: count.id,
          eventKey: `fuel-count:${count.id}:variance`,
          payload: {
            recipientPrincipalIds: recipients.filter((p) => p !== actor.actorId),
            summary: {
              storageCode: locked.code,
              observed: observed.toFixed(3),
              expected: expected.toFixed(3),
              variance: observed.minus(expected).toFixed(3),
            },
          },
        });
      }
      await this.recordReceipt(
        tx,
        companyId,
        'count.record',
        input.idempotencyKey,
        fp,
        'COUNT',
        count.id,
        actor.actorId,
      );
      return { count, replayed: false };
    }, TX_OPTS);
  }

  /** Review a count — ACCEPTED (observation stands; no implication of stock
   *  correction) or REJECTED (bad measurement, excluded from adjustment
   *  linkage). Review requires the VARIANCE_REVIEW operation and is denied
   *  to the counter themselves. */
  async reviewCount(
    actor: ActorContext,
    companyId: string,
    countId: string,
    input: { outcome: 'ACCEPTED' | 'REJECTED'; note?: string; idempotencyKey?: string },
  ) {
    const existing = await this.prisma.machineFuelStockCount.findFirst({
      where: { id: countId, companyId },
    });
    if (existing === null) throw new AppError(404, ERR.COUNT_NOT_FOUND, 'stock count not found');
    const storage = await this.loadStorage(companyId, existing.storageId);
    await this.assertStorageAuthority(
      actor,
      companyId,
      storage,
      OP_FUEL_VARIANCE_REVIEW,
      PERM_FUEL_MANAGE,
    );
    if (existing.countedByPrincipalId === actor.actorId) {
      throw new ForbiddenError(
        ERR.SELF_DECISION_DENIED,
        'the counter cannot review their own count',
      );
    }
    const fp = this.fingerprintPayload('count.review', { countId, ...input });
    return this.prisma.$transaction(async (tx) => {
      const replay = await this.checkReplay(
        tx,
        companyId,
        'count.review',
        input.idempotencyKey,
        fp,
      );
      if (replay !== null) {
        return {
          count: await tx.machineFuelStockCount.findFirst({ where: { id: countId, companyId } }),
          replayed: true,
        };
      }
      const current = await tx.machineFuelStockCount.findFirst({
        where: { id: countId, companyId },
      });
      if (current === null) throw new AppError(404, ERR.COUNT_NOT_FOUND, 'stock count not found');
      if (current.status !== 'RECORDED') {
        throw new AppError(409, ERR.COUNT_STALE, `count is already ${current.status}`);
      }
      const updated = await tx.machineFuelStockCount.updateMany({
        where: { id: countId, companyId, status: 'RECORDED' },
        data: {
          status: input.outcome,
          reviewedByPrincipalId: actor.actorId,
          reviewedAt: new Date(),
          note:
            input.note !== undefined
              ? `${current.note ?? ''} [review: ${input.note}]`
              : current.note,
        },
      });
      if (updated.count !== 1) {
        throw new AppError(409, ERR.COUNT_STALE, 'count was reviewed concurrently — reload and retry');
      }
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action:
            input.outcome === 'ACCEPTED'
              ? 'MACHINE_FUEL_COUNT_ACCEPTED'
              : 'MACHINE_FUEL_COUNT_REJECTED',
          entityType: 'MACHINE_FUEL_COUNT',
          entityId: countId,
          statusBefore: 'RECORDED',
          statusAfter: input.outcome,
          metadata: {},
        }) as never,
      });
      await this.recordReceipt(
        tx,
        companyId,
        'count.review',
        input.idempotencyKey,
        fp,
        'COUNT',
        countId,
        actor.actorId,
      );
      return {
        count: await tx.machineFuelStockCount.findFirst({ where: { id: countId, companyId } }),
        replayed: false,
      };
    }, TX_OPTS);
  }

  // ==================================================================
  // ADJUSTMENTS — proposal / independent decision. The proposal never
  // moves stock. Approval is the ONLY movement path, and it is atomic
  // with the decision row transition: two concurrent approvals race on
  // the same row version — exactly one can transition PENDING → APPROVED.
  //
  // Count-linked reconciliation rule (decision time):
  //   reconciledExpected = count.pinnedExpected
  //     + Σ(in − out) of ledger entries with postingSeq > pin AND
  //       effectiveAt ≤ countedAt (backdated physical movements the count
  //       observation already reflects);
  //   variance = observed − reconciledExpected;
  //   GAIN requires variance > 0 and quantity == variance exactly;
  //   LOSS requires variance < 0 and quantity == −variance exactly.
  //   Any mismatch → COUNT_RECONCILIATION_MISMATCH, forcing a fresh count
  //   or a corrected proposal. A warning alone never suffices.
  // ==================================================================

  async proposeAdjustment(
    actor: ActorContext,
    companyId: string,
    storageId: string,
    input: {
      kind: 'GAIN' | 'LOSS';
      quantityLitres: number;
      reasonText: string;
      evidenceDocumentIds?: string[];
      countId?: string;
      idempotencyKey?: string;
    },
  ) {
    const before = await this.loadStorage(companyId, storageId);
    await this.assertStorageAuthority(
      actor,
      companyId,
      before,
      OP_FUEL_STOCK_ADJUST,
      PERM_FUEL_MANAGE,
    );
    const qty = litre(input.quantityLitres, 'quantityLitres');
    const fp = this.fingerprintPayload('adjustment.propose', { storageId, ...input });
    return this.prisma.$transaction(async (tx) => {
      const replay = await this.checkReplay(
        tx,
        companyId,
        'adjustment.propose',
        input.idempotencyKey,
        fp,
      );
      if (replay !== null) {
        return {
          adjustment: await tx.machineFuelAdjustment.findFirst({
            where: { id: replay.entityId, companyId },
          }),
          replayed: true,
        };
      }
      const locked = await this.lockStorage(tx, companyId, storageId);
      this.requireActive(locked);
      this.requireInitialized(locked);
      const chain = {
        id: locked.siteId,
        projectId: locked.projectId,
        headOfficeId: await this.headOfficeOf(companyId, locked.projectId),
      };
      await this.validateDocuments(tx, companyId, chain, input.evidenceDocumentIds ?? []);
      if (input.countId !== undefined) {
        const count = await tx.machineFuelStockCount.findFirst({
          where: { id: input.countId, companyId, storageId },
        });
        if (count === null)
          throw new AppError(404, ERR.COUNT_NOT_FOUND, 'linked count not found at this storage');
        if (count.status === 'REJECTED') {
          throw new AppError(409, ERR.COUNT_STALE, 'a rejected count cannot anchor an adjustment');
        }
      }
      // Optional small-adjustment auto-approval: explicit, bounded by
      // company settings, audited (autoApproved flag + audit metadata), and
      // NEVER bypassing the operation/scope gates already enforced above.
      // Default settings row absent → feature OFF.
      const settings = await tx.companyFuelSettings.findUnique({ where: { companyId } });
      const autoThreshold = settings?.adjustmentAutoApproveBelowLitres;
      const autoApprove =
        autoThreshold !== null && autoThreshold !== undefined && qty.lte(dec(autoThreshold));
      const adjustment = await tx.machineFuelAdjustment.create({
        data: {
          companyId,
          storageId,
          projectId: locked.projectId,
          siteId: locked.siteId,
          kind: input.kind,
          quantityLitres: qty as never,
          reasonText: input.reasonText,
          evidenceDocumentIds: input.evidenceDocumentIds ?? [],
          countId: input.countId ?? null,
          status: autoApprove ? 'APPROVED' : 'PENDING_APPROVAL',
          proposedByPrincipalId: actor.actorId,
          decidedByPrincipalId: autoApprove ? actor.actorId : null,
          decidedAt: autoApprove ? new Date() : null,
          autoApproved: autoApprove,
        },
      });
      let ledgerEntryId: string | null = null;
      let newBalance: Decimal | null = null;
      if (autoApprove) {
        if (input.countId !== undefined) {
          await this.reconcileCountBaseline(tx, companyId, input.countId, input.kind, qty);
        }
        const posted = await this.postEntry(tx, {
          storage: locked,
          entryType: input.kind === 'GAIN' ? 'ADJUSTMENT_GAIN' : 'ADJUSTMENT_LOSS',
          quantityIn: input.kind === 'GAIN' ? qty : new Decimal(0),
          quantityOut: input.kind === 'LOSS' ? qty : new Decimal(0),
          effectiveAt: new Date(),
          actorPrincipalId: actor.actorId,
          adjustmentId: adjustment.id,
          countId: input.countId ?? undefined,
          reasonText: input.reasonText,
          evidenceDocumentIds: input.evidenceDocumentIds ?? [],
          metaJson: { autoApproved: true },
        });
        ledgerEntryId = posted.entry.id;
        newBalance = posted.newBalance;
        await tx.machineFuelAdjustment.update({
          where: { id: adjustment.id },
          data: { ledgerEntryId },
        });
        if (input.countId !== undefined) {
          await tx.machineFuelStockCount.updateMany({
            where: { id: input.countId, companyId },
            data: { status: 'ADJUSTMENT_POSTED', adjustmentId: adjustment.id },
          });
        }
      }
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: autoApprove
            ? 'MACHINE_FUEL_ADJUSTMENT_AUTO_APPROVED'
            : 'MACHINE_FUEL_ADJUSTMENT_PROPOSED',
          entityType: 'MACHINE_FUEL_ADJUSTMENT',
          entityId: adjustment.id,
          statusAfter: autoApprove ? 'APPROVED' : 'PENDING_APPROVAL',
          metadata: {
            storageCode: locked.code,
            kind: input.kind,
            quantityLitres: qty.toFixed(3),
            autoApproved: autoApprove,
          },
        }) as never,
      });
      if (!autoApprove) {
        const recipients = await this.fuelRecipients(tx, companyId, storageId);
        await this.emitOutbox(tx, {
          companyId,
          eventType: EVT_FUEL_ADJUSTMENT_PROPOSED,
          aggregateType: 'MACHINE_FUEL_ADJUSTMENT',
          aggregateId: adjustment.id,
          eventKey: `fuel-adjustment:${adjustment.id}:proposed`,
          payload: {
            recipientPrincipalIds: recipients.filter((p) => p !== actor.actorId),
            summary: { storageCode: locked.code, kind: input.kind, quantity: qty.toFixed(3) },
          },
        });
      } else if (newBalance !== null) {
        const after = (await tx.machineFuelStorage.findFirst({
          where: { id: storageId },
        })) as unknown as StorageRow;
        await this.evaluateLowStock(tx, after, newBalance, actor);
      }
      await this.recordReceipt(
        tx,
        companyId,
        'adjustment.propose',
        input.idempotencyKey,
        fp,
        'ADJUSTMENT',
        adjustment.id,
        actor.actorId,
      );
      return {
        adjustment: await tx.machineFuelAdjustment.findFirst({
          where: { id: adjustment.id, companyId },
        }),
        replayed: false,
      };
    }, TX_OPTS);
  }

  /** Exact reconciliation of a count-linked adjustment — throws
   *  COUNT_RECONCILIATION_MISMATCH unless the quantity matches the
   *  reconciled variance EXACTLY. Returns nothing; pure guard. */
  private async reconcileCountBaseline(
    tx: Tx,
    companyId: string,
    countId: string,
    kind: 'GAIN' | 'LOSS',
    qty: Decimal,
  ): Promise<void> {
    const count = await tx.machineFuelStockCount.findFirst({ where: { id: countId, companyId } });
    if (count === null) throw new AppError(404, ERR.COUNT_NOT_FOUND, 'linked count not found');
    if (count.status === 'REJECTED') {
      throw new AppError(409, ERR.COUNT_STALE, 'a rejected count cannot anchor an adjustment');
    }
    // Movements posted after the pin whose PHYSICAL time is at or before the
    // count observation — the count already reflects them, so they belong in
    // the reconciled baseline. Later physical movements do not.
    const entries = await tx.machineFuelLedgerEntry.findMany({
      where: {
        companyId,
        storageId: count.storageId,
        postingSeq: { gt: count.pinnedLedgerVersion },
        effectiveAt: { lte: count.countedAt },
      },
      select: { quantityInLitres: true, quantityOutLitres: true },
    });
    let reconciled = dec(count.expectedQuantityLitres);
    for (const e of entries) {
      reconciled = reconciled.plus(dec(e.quantityInLitres)).minus(dec(e.quantityOutLitres));
    }
    const variance = dec(count.observedQuantityLitres).minus(reconciled);
    const matches =
      (kind === 'GAIN' && variance.gt(0) && qty.eq(variance)) ||
      (kind === 'LOSS' && variance.lt(0) && qty.eq(variance.abs()));
    if (!matches) {
      throw new AppError(
        409,
        ERR.COUNT_RECONCILIATION_MISMATCH,
        `count-linked adjustment ${kind} ${qty.toFixed(3)} L does not match the reconciled variance ${variance.toFixed(3)} L ` +
          `(pinned baseline ${dec(count.expectedQuantityLitres).toFixed(3)} L + ${entries.length} backdated movement(s), observed ${dec(count.observedQuantityLitres).toFixed(3)} L) — record a fresh count or correct the proposal`,
      );
    }
  }

  async decideAdjustment(
    actor: ActorContext,
    companyId: string,
    adjustmentId: string,
    input: {
      outcome: 'APPROVED' | 'REJECTED';
      note?: string;
      expectedVersion: number;
      idempotencyKey?: string;
    },
  ) {
    const existing = await this.prisma.machineFuelAdjustment.findFirst({
      where: { id: adjustmentId, companyId },
    });
    if (existing === null)
      throw new AppError(404, ERR.ADJUSTMENT_NOT_FOUND, 'adjustment not found');
    const storage = await this.loadStorage(companyId, existing.storageId);
    await this.assertStorageAuthority(
      actor,
      companyId,
      storage,
      OP_FUEL_VARIANCE_REVIEW,
      PERM_FUEL_MANAGE,
    );
    // Separation of duties — absolute for fuel: the fuel actions are NOT in
    // the self-approval policy catalogue, so no configuration can ever
    // bypass this. Proposer ≠ decider, always.
    if (existing.proposedByPrincipalId === actor.actorId) {
      throw new ForbiddenError(
        ERR.SELF_DECISION_DENIED,
        'the adjustment proposer cannot decide their own proposal — an independent reviewer is required',
      );
    }
    const fp = this.fingerprintPayload('adjustment.decide', { adjustmentId, ...input });
    return this.prisma.$transaction(async (tx) => {
      const replay = await this.checkReplay(
        tx,
        companyId,
        'adjustment.decide',
        input.idempotencyKey,
        fp,
      );
      if (replay !== null) {
        return {
          adjustment: await tx.machineFuelAdjustment.findFirst({
            where: { id: adjustmentId, companyId },
          }),
          replayed: true,
        };
      }
      const locked = await this.lockStorage(tx, companyId, existing.storageId);
      const current = await tx.machineFuelAdjustment.findFirst({
        where: { id: adjustmentId, companyId },
      });
      if (current === null)
        throw new AppError(404, ERR.ADJUSTMENT_NOT_FOUND, 'adjustment not found');
      if (current.status !== 'PENDING_APPROVAL') {
        throw new AppError(
          409,
          ERR.ADJUSTMENT_NOT_PENDING,
          `adjustment is already ${current.status}`,
        );
      }
      let newBalance: Decimal | null = null;
      if (input.outcome === 'APPROVED') {
        this.requireInitialized(locked);
        const qty = dec(current.quantityLitres);
        if (current.countId !== null) {
          await this.reconcileCountBaseline(
            tx,
            companyId,
            current.countId,
            current.kind as 'GAIN' | 'LOSS',
            qty,
          );
        }
        const posted = await this.postEntry(tx, {
          storage: locked,
          entryType: current.kind === 'GAIN' ? 'ADJUSTMENT_GAIN' : 'ADJUSTMENT_LOSS',
          quantityIn: current.kind === 'GAIN' ? qty : new Decimal(0),
          quantityOut: current.kind === 'LOSS' ? qty : new Decimal(0),
          effectiveAt: new Date(),
          actorPrincipalId: actor.actorId,
          adjustmentId,
          countId: current.countId ?? undefined,
          reasonText: current.reasonText,
          evidenceDocumentIds: current.evidenceDocumentIds,
        });
        newBalance = posted.newBalance;
        // Exactly-one-movement proof: the decision transition and the ledger
        // append are in this one transaction; a concurrent approval either
        // fails the version guard below (after this tx commits) or blocks on
        // the row lock and then sees status != PENDING.
        await tx.machineFuelAdjustment.updateMany({
          where: { id: adjustmentId, companyId },
          data: { ledgerEntryId: posted.entry.id },
        });
        if (current.countId !== null) {
          await tx.machineFuelStockCount.updateMany({
            where: { id: current.countId, companyId },
            data: { status: 'ADJUSTMENT_POSTED', adjustmentId },
          });
        }
      }
      const transitioned = await tx.machineFuelAdjustment.updateMany({
        where: {
          id: adjustmentId,
          companyId,
          version: input.expectedVersion,
          status: 'PENDING_APPROVAL',
        },
        data: {
          status: input.outcome,
          decidedByPrincipalId: actor.actorId,
          decidedAt: new Date(),
          decisionNote: input.note ?? null,
          version: { increment: 1 },
        },
      });
      if (transitioned.count !== 1) {
        throw new AppError(409, ERR.VERSION_CONFLICT, 'the adjustment changed — reload and retry');
      }
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action:
            input.outcome === 'APPROVED'
              ? 'MACHINE_FUEL_ADJUSTMENT_APPROVED'
              : 'MACHINE_FUEL_ADJUSTMENT_REJECTED',
          entityType: 'MACHINE_FUEL_ADJUSTMENT',
          entityId: adjustmentId,
          statusBefore: 'PENDING_APPROVAL',
          statusAfter: input.outcome,
          metadata: { storageCode: locked.code },
        }) as never,
      });
      const recipients = await this.fuelRecipients(tx, companyId, existing.storageId);
      const audience = [...new Set([current.proposedByPrincipalId, ...recipients])].filter(
        (p) => p !== actor.actorId,
      );
      await this.emitOutbox(tx, {
        companyId,
        eventType:
          input.outcome === 'APPROVED'
            ? EVT_FUEL_ADJUSTMENT_APPROVED
            : EVT_FUEL_ADJUSTMENT_REJECTED,
        aggregateType: 'MACHINE_FUEL_ADJUSTMENT',
        aggregateId: adjustmentId,
        eventKey: `fuel-adjustment:${adjustmentId}:${input.outcome.toLowerCase()}`,
        payload: {
          recipientPrincipalIds: audience,
          summary: {
            storageCode: locked.code,
            kind: current.kind,
            quantity: dec(current.quantityLitres).toFixed(3),
            outcome: input.outcome,
          },
        },
      });
      if (newBalance !== null) {
        const after = (await tx.machineFuelStorage.findFirst({
          where: { id: existing.storageId },
        })) as unknown as StorageRow;
        await this.evaluateLowStock(tx, after, newBalance, actor);
      }
      await this.recordReceipt(
        tx,
        companyId,
        'adjustment.decide',
        input.idempotencyKey,
        fp,
        'ADJUSTMENT',
        adjustmentId,
        actor.actorId,
      );
      return {
        adjustment: await tx.machineFuelAdjustment.findFirst({
          where: { id: adjustmentId, companyId },
        }),
        replayed: false,
      };
    }, TX_OPTS);
  }

  // ==================================================================
  // REVERSALS — correction of erroneous ACCOUNTING entries, never a
  // physical return. A reversal appends the exact compensating entry; the
  // original row is never modified (its reversedByEntryId pointer is the
  // derived state). Reversible in F1: OPENING_BALANCE, RECEIPT,
  // ADJUSTMENT_GAIN, ADJUSTMENT_LOSS. Never reversible: REVERSAL entries
  // themselves (no chains), TRANSFER_*, machine movements (F2 semantics).
  // ==================================================================

  async proposeReversal(
    actor: ActorContext,
    companyId: string,
    storageId: string,
    input: {
      targetLedgerEntryId: string;
      reasonText: string;
      evidenceDocumentIds?: string[];
      idempotencyKey?: string;
    },
  ) {
    const before = await this.loadStorage(companyId, storageId);
    await this.assertStorageAuthority(
      actor,
      companyId,
      before,
      OP_FUEL_REVERSAL_REQUEST,
      PERM_FUEL_MANAGE,
    );
    const fp = this.fingerprintPayload('reversal.propose', { storageId, ...input });
    return this.prisma.$transaction(async (tx) => {
      const replay = await this.checkReplay(
        tx,
        companyId,
        'reversal.propose',
        input.idempotencyKey,
        fp,
      );
      if (replay !== null) {
        return {
          reversal: await tx.machineFuelReversal.findFirst({
            where: { id: replay.entityId, companyId },
          }),
          replayed: true,
        };
      }
      await this.lockStorage(tx, companyId, storageId);
      const target = await tx.machineFuelLedgerEntry.findFirst({
        where: { id: input.targetLedgerEntryId, companyId, storageId },
      });
      if (target === null)
        throw new AppError(
          404,
          'MACHINE_FUEL_ENTRY_NOT_FOUND',
          'target ledger entry not found at this storage',
        );
      if (!(REVERSIBLE_ENTRY_TYPES as readonly string[]).includes(target.entryType)) {
        throw new AppError(
          422,
          ERR.REVERSAL_UNSUPPORTED_TYPE,
          `entry type ${target.entryType} is not reversible — transfers correct through return-to-source/closure`,
        );
      }
      if (target.reversedByEntryId !== null) {
        throw new AppError(409, ERR.ENTRY_ALREADY_REVERSED, 'this entry is already reversed');
      }
      await this.assertReversalPhysicalGuard(tx, companyId, target);
      const chain = {
        id: before.siteId,
        projectId: before.projectId,
        headOfficeId: await this.headOfficeOf(companyId, before.projectId),
      };
      await this.validateDocuments(tx, companyId, chain, input.evidenceDocumentIds ?? []);
      let reversal;
      try {
        reversal = await tx.machineFuelReversal.create({
          data: {
            companyId,
            storageId,
            projectId: before.projectId,
            siteId: before.siteId,
            targetLedgerEntryId: target.id,
            reasonText: input.reasonText,
            evidenceDocumentIds: input.evidenceDocumentIds ?? [],
            status: 'PENDING_APPROVAL',
            proposedByPrincipalId: actor.actorId,
          },
        });
      } catch (e) {
        if ((e as { code?: string }).code === 'P2002') {
          throw new AppError(
            409,
            ERR.REVERSAL_ALREADY_EXISTS,
            'a pending reversal already exists for this entry',
          );
        }
        throw e;
      }
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_FUEL_REVERSAL_PROPOSED',
          entityType: 'MACHINE_FUEL_REVERSAL',
          entityId: reversal.id,
          statusAfter: 'PENDING_APPROVAL',
          metadata: { storageCode: before.code, targetEntryCode: target.entryCode },
        }) as never,
      });
      const recipients = await this.fuelRecipients(tx, companyId, storageId);
      await this.emitOutbox(tx, {
        companyId,
        eventType: EVT_FUEL_REVERSAL_PROPOSED,
        aggregateType: 'MACHINE_FUEL_REVERSAL',
        aggregateId: reversal.id,
        eventKey: `fuel-reversal:${reversal.id}:proposed`,
        payload: {
          recipientPrincipalIds: recipients.filter((p) => p !== actor.actorId),
          summary: { storageCode: before.code, targetEntry: target.entryCode },
        },
      });
      await this.recordReceipt(
        tx,
        companyId,
        'reversal.propose',
        input.idempotencyKey,
        fp,
        'REVERSAL',
        reversal.id,
        actor.actorId,
      );
      return { reversal, replayed: false };
    }, TX_OPTS);
  }

  async decideReversal(
    actor: ActorContext,
    companyId: string,
    reversalId: string,
    input: {
      outcome: 'APPROVED' | 'REJECTED';
      note?: string;
      expectedVersion: number;
      idempotencyKey?: string;
    },
  ) {
    const existing = await this.prisma.machineFuelReversal.findFirst({
      where: { id: reversalId, companyId },
    });
    if (existing === null) throw new AppError(404, ERR.REVERSAL_NOT_FOUND, 'reversal not found');
    const storage = await this.loadStorage(companyId, existing.storageId);
    await this.assertStorageAuthority(
      actor,
      companyId,
      storage,
      OP_FUEL_REVERSAL_APPROVE,
      PERM_FUEL_MANAGE,
    );
    if (existing.proposedByPrincipalId === actor.actorId) {
      throw new ForbiddenError(
        ERR.SELF_DECISION_DENIED,
        'the reversal proposer cannot decide their own proposal — an independent reviewer is required',
      );
    }
    const fp = this.fingerprintPayload('reversal.decide', { reversalId, ...input });
    return this.prisma.$transaction(async (tx) => {
      const replay = await this.checkReplay(
        tx,
        companyId,
        'reversal.decide',
        input.idempotencyKey,
        fp,
      );
      if (replay !== null) {
        return {
          reversal: await tx.machineFuelReversal.findFirst({
            where: { id: reversalId, companyId },
          }),
          replayed: true,
        };
      }
      const locked = await this.lockStorage(tx, companyId, existing.storageId);
      const current = await tx.machineFuelReversal.findFirst({
        where: { id: reversalId, companyId },
      });
      if (current === null) throw new AppError(404, ERR.REVERSAL_NOT_FOUND, 'reversal not found');
      if (current.status !== 'PENDING_APPROVAL') {
        throw new AppError(409, ERR.REVERSAL_NOT_PENDING, `reversal is already ${current.status}`);
      }
      const target = await tx.machineFuelLedgerEntry.findFirst({
        where: { id: current.targetLedgerEntryId, companyId },
      });
      if (target === null)
        throw new AppError(404, 'MACHINE_FUEL_ENTRY_NOT_FOUND', 'target ledger entry not found');
      let newBalance: Decimal | null = null;
      if (input.outcome === 'APPROVED') {
        if (target.reversedByEntryId !== null) {
          throw new AppError(409, ERR.ENTRY_ALREADY_REVERSED, 'this entry is already reversed');
        }
        // Re-validate the physical guard inside the lock — an issue can be
        // acknowledged between proposal and decision, and then reversal is
        // forbidden (the fuel physically entered the machine).
        await this.assertReversalPhysicalGuard(tx, companyId, target);
        // Exact compensating quantities — a reversal never fabricates
        // diesel beyond what the erroneous entry moved, and the standard
        // insufficient-stock guard applies to the compensating outflow.
        const inQty = dec(target.quantityInLitres);
        const outQty = dec(target.quantityOutLitres);
        const posted = await this.postEntry(tx, {
          storage: locked,
          entryType: 'REVERSAL',
          quantityIn: outQty,
          quantityOut: inQty,
          effectiveAt: new Date(),
          actorPrincipalId: actor.actorId,
          reversalId,
          reversalOfEntryId: target.id,
          reasonText: current.reasonText,
          evidenceDocumentIds: current.evidenceDocumentIds,
          metaJson: { reversedEntryCode: target.entryCode, reversedEntryType: target.entryType },
        });
        newBalance = posted.newBalance;
        await tx.machineFuelLedgerEntry.updateMany({
          where: { id: target.id, companyId },
          data: { reversedByEntryId: posted.entry.id },
        });
        await tx.machineFuelReversal.updateMany({
          where: { id: reversalId, companyId },
          data: { reversalLedgerEntryId: posted.entry.id },
        });
        // F2 cascade — the compensating entry's downstream effects:
        //   issue reversal → issue marked REVERSED and the serving request's
        //     issued totals decremented + status recomputed in the same tx;
        //   return reversal → return marked REVERSED.
        if (target.issueId !== null) {
          const issue = await tx.machineFuelIssue.findFirst({
            where: { id: target.issueId, companyId },
          });
          if (issue !== null) {
            await tx.machineFuelIssue.updateMany({
              where: { id: issue.id, companyId },
              data: { status: 'REVERSED', version: { increment: 1 } },
            });
            if (issue.requestId !== null) {
              await this.decrementRequestIssued(
                tx,
                companyId,
                issue.requestId,
                dec(issue.quantityLitres),
              );
            }
          }
        }
        if (target.returnId !== null) {
          await tx.machineFuelReturn.updateMany({
            where: { id: target.returnId, companyId },
            data: { status: 'REVERSED', version: { increment: 1 } },
          });
        }
      }
      const transitioned = await tx.machineFuelReversal.updateMany({
        where: {
          id: reversalId,
          companyId,
          version: input.expectedVersion,
          status: 'PENDING_APPROVAL',
        },
        data: {
          status: input.outcome,
          decidedByPrincipalId: actor.actorId,
          decidedAt: new Date(),
          decisionNote: input.note ?? null,
          version: { increment: 1 },
        },
      });
      if (transitioned.count !== 1) {
        throw new AppError(409, ERR.VERSION_CONFLICT, 'the reversal changed — reload and retry');
      }
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action:
            input.outcome === 'APPROVED'
              ? 'MACHINE_FUEL_REVERSAL_APPROVED'
              : 'MACHINE_FUEL_REVERSAL_REJECTED',
          entityType: 'MACHINE_FUEL_REVERSAL',
          entityId: reversalId,
          statusBefore: 'PENDING_APPROVAL',
          statusAfter: input.outcome,
          metadata: { storageCode: locked.code, targetEntryCode: target.entryCode },
        }) as never,
      });
      const recipients = await this.fuelRecipients(tx, companyId, existing.storageId);
      const audience = [...new Set([current.proposedByPrincipalId, ...recipients])].filter(
        (p) => p !== actor.actorId,
      );
      await this.emitOutbox(tx, {
        companyId,
        eventType:
          input.outcome === 'APPROVED' ? EVT_FUEL_REVERSAL_APPROVED : EVT_FUEL_REVERSAL_REJECTED,
        aggregateType: 'MACHINE_FUEL_REVERSAL',
        aggregateId: reversalId,
        eventKey: `fuel-reversal:${reversalId}:${input.outcome.toLowerCase()}`,
        payload: {
          recipientPrincipalIds: audience,
          summary: {
            storageCode: locked.code,
            targetEntry: target.entryCode,
            outcome: input.outcome,
          },
        },
      });
      if (newBalance !== null) {
        const after = (await tx.machineFuelStorage.findFirst({
          where: { id: existing.storageId },
        })) as unknown as StorageRow;
        await this.evaluateLowStock(tx, after, newBalance, actor);
      }
      await this.recordReceipt(
        tx,
        companyId,
        'reversal.decide',
        input.idempotencyKey,
        fp,
        'REVERSAL',
        reversalId,
        actor.actorId,
      );
      // An approved reversal of a machine-fuel entry invalidates the fill —
      // durable recalculation intent in the same transaction as the decision.
      if (input.outcome === 'APPROVED') {
        const target = await tx.machineFuelLedgerEntry.findFirst({
          where: { id: existing.targetLedgerEntryId, companyId },
          select: { machineId: true, effectiveAt: true },
        });
        if (target?.machineId != null) {
          await enqueueFuelRecompute(tx, companyId, target.machineId, target.effectiveAt);
        }
      }
      return {
        reversal: await tx.machineFuelReversal.findFirst({
          where: { id: reversalId, companyId },
        }),
        replayed: false,
      };
    }, TX_OPTS);
  }

  // ==================================================================
  // TRANSFERS — explicit in-transit accounting.
  //
  //   DRAFT → (dispatch) IN_TRANSIT → RECEIVED | DISPUTED → CLOSED
  //     ↘ CANCELLED (before dispatch only)   ↘ RETURNED_TO_SOURCE
  //
  // Source stock decreases AT DISPATCH (TRANSFER_OUT). Destination stock
  // increases ONLY by actual received quantities (TRANSFER_IN per receipt).
  // Conservation invariant (proven in tests):
  //   dispatched == totalReceived + totalReturned + lossAccepted + outstanding
  // where outstanding never silently disappears: closure requires it to be
  // zero after explicit loss acceptance; excess physical receipt beyond the
  // outstanding quantity is rejected — it resolves as a documented gain
  // adjustment at the destination, never by inflating the transfer.
  //
  // Authority split: create/dispatch/cancel/close/return need TRANSFER_RECORD
  // at the SOURCE department; receive needs STOCK_RECEIVE at the DESTINATION
  // department — an ordinary destination receiver never needs source-side
  // authority.
  // ==================================================================

  private async loadTransfer(companyId: string, transferId: string) {
    const t = await this.prisma.machineFuelTransfer.findFirst({
      where: { id: transferId, companyId },
    });
    if (t === null) throw new AppError(404, ERR.TRANSFER_NOT_FOUND, 'transfer not found');
    return t;
  }

  private transferOutstanding(t: {
    dispatchedQuantityLitres: Decimal;
    totalReceivedLitres: Decimal;
    totalReturnedLitres: Decimal;
    lossAcceptedLitres: Decimal;
  }): Decimal {
    return dec(t.dispatchedQuantityLitres)
      .minus(dec(t.totalReceivedLitres))
      .minus(dec(t.totalReturnedLitres))
      .minus(dec(t.lossAcceptedLitres));
  }

  async createTransfer(
    actor: ActorContext,
    companyId: string,
    input: {
      sourceStorageId: string;
      destinationStorageId: string;
      quantityLitres: number;
      reasonText: string;
      evidenceDocumentIds?: string[];
      idempotencyKey?: string;
    },
  ) {
    if (input.sourceStorageId === input.destinationStorageId) {
      throw new AppError(
        422,
        ERR.TRANSFER_SAME_STORAGE,
        'source and destination storages must differ',
      );
    }
    const source = await this.loadStorage(companyId, input.sourceStorageId);
    await this.assertStorageAuthority(
      actor,
      companyId,
      source,
      OP_FUEL_TRANSFER_RECORD,
      PERM_FUEL_MANAGE,
    );
    const qty = litre(input.quantityLitres, 'quantityLitres');
    const fp = this.fingerprintPayload('transfer.create', input);
    return this.prisma.$transaction(async (tx) => {
      const replay = await this.checkReplay(
        tx,
        companyId,
        'transfer.create',
        input.idempotencyKey,
        fp,
      );
      if (replay !== null) {
        return {
          transfer: await tx.machineFuelTransfer.findFirst({
            where: { id: replay.entityId, companyId },
          }),
          replayed: true,
        };
      }
      const dest = await tx.machineFuelStorage.findFirst({
        where: { id: input.destinationStorageId, companyId },
      });
      if (dest === null)
        throw new AppError(
          404,
          ERR.STORAGE_NOT_FOUND,
          'destination storage not found in this company',
        );
      if (!dest.active)
        throw new AppError(409, ERR.STORAGE_INACTIVE, 'destination storage is inactive');
      if (!source.active)
        throw new AppError(409, ERR.STORAGE_INACTIVE, 'source storage is inactive');
      if (source.fuelType !== dest.fuelType) {
        throw new AppError(
          422,
          'MACHINE_FUEL_TYPE_MISMATCH',
          `source (${source.fuelType}) and destination (${dest.fuelType}) fuel types must match`,
        );
      }
      const chain = {
        id: source.siteId,
        projectId: source.projectId,
        headOfficeId: await this.headOfficeOf(companyId, source.projectId),
      };
      await this.validateDocuments(tx, companyId, chain, input.evidenceDocumentIds ?? []);
      const transfer = await tx.machineFuelTransfer.create({
        data: {
          companyId,
          sourceStorageId: input.sourceStorageId,
          destinationStorageId: input.destinationStorageId,
          projectId: source.projectId,
          siteId: source.siteId,
          destinationProjectId: dest.projectId,
          destinationSiteId: dest.siteId,
          status: 'DRAFT',
          dispatchedQuantityLitres: qty as never,
          reasonText: input.reasonText,
          evidenceDocumentIds: input.evidenceDocumentIds ?? [],
          createdByPrincipalId: actor.actorId,
        },
      });
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_FUEL_TRANSFER_CREATED',
          entityType: 'MACHINE_FUEL_TRANSFER',
          entityId: transfer.id,
          statusAfter: 'DRAFT',
          metadata: { quantityLitres: qty.toFixed(3) },
        }) as never,
      });
      await this.recordReceipt(
        tx,
        companyId,
        'transfer.create',
        input.idempotencyKey,
        fp,
        'TRANSFER',
        transfer.id,
        actor.actorId,
      );
      return { transfer, replayed: false };
    }, TX_OPTS);
  }

  /** Dispatch — source stock decreases NOW. Locks both storages in
   *  deterministic ascending-uuid order (the documented lock order) even
   *  though only the source moves: the destination row participates in the
   *  invariant checks and concurrent destination postings must serialize
   *  against the same lock graph. */
  async dispatchTransfer(
    actor: ActorContext,
    companyId: string,
    transferId: string,
    input: { expectedVersion: number; evidenceDocumentIds?: string[]; idempotencyKey?: string },
  ) {
    const existing = await this.loadTransfer(companyId, transferId);
    const source0 = await this.loadStorage(companyId, existing.sourceStorageId);
    await this.assertStorageAuthority(
      actor,
      companyId,
      source0,
      OP_FUEL_TRANSFER_RECORD,
      PERM_FUEL_MANAGE,
    );
    const fp = this.fingerprintPayload('transfer.dispatch', { transferId, ...input });
    return this.prisma.$transaction(async (tx) => {
      const replay = await this.checkReplay(
        tx,
        companyId,
        'transfer.dispatch',
        input.idempotencyKey,
        fp,
      );
      if (replay !== null) {
        return {
          transfer: await tx.machineFuelTransfer.findFirst({
            where: { id: transferId, companyId },
          }),
          replayed: true,
        };
      }
      const storages = await this.lockStoragesOrdered(tx, companyId, [
        existing.sourceStorageId,
        existing.destinationStorageId,
      ]);
      const source = mustGetLocked(storages, existing.sourceStorageId);
      const dest = mustGetLocked(storages, existing.destinationStorageId);
      this.requireActive(source);
      this.requireInitialized(source);
      this.requireActive(dest);
      this.requireInitialized(dest);
      const current = await tx.machineFuelTransfer.findFirst({
        where: { id: transferId, companyId },
      });
      if (current === null) throw new AppError(404, ERR.TRANSFER_NOT_FOUND, 'transfer not found');
      if (current.status !== 'DRAFT') {
        throw new AppError(
          409,
          ERR.TRANSFER_STATE,
          `transfer is ${current.status} — only DRAFT transfers can dispatch`,
        );
      }
      const qty = dec(current.dispatchedQuantityLitres);
      const { entry, newBalance } = await this.postEntry(tx, {
        storage: source,
        entryType: 'TRANSFER_OUT',
        quantityIn: new Decimal(0),
        quantityOut: qty,
        effectiveAt: new Date(),
        actorPrincipalId: actor.actorId,
        transferId,
        reasonText: current.reasonText,
        evidenceDocumentIds: [...current.evidenceDocumentIds, ...(input.evidenceDocumentIds ?? [])],
      });
      const transitioned = await tx.machineFuelTransfer.updateMany({
        where: { id: transferId, companyId, version: input.expectedVersion, status: 'DRAFT' },
        data: {
          status: 'IN_TRANSIT',
          dispatchedByPrincipalId: actor.actorId,
          dispatchedAt: new Date(),
          sourceLedgerEntryId: entry.id,
          version: { increment: 1 },
        },
      });
      if (transitioned.count !== 1) {
        throw new AppError(409, ERR.VERSION_CONFLICT, 'the transfer changed — reload and retry');
      }
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_FUEL_TRANSFER_DISPATCHED',
          entityType: 'MACHINE_FUEL_TRANSFER',
          entityId: transferId,
          statusBefore: 'DRAFT',
          statusAfter: 'IN_TRANSIT',
          metadata: { quantityLitres: qty.toFixed(3), ledgerEntryId: entry.id },
        }) as never,
      });
      const recipients = await this.fuelRecipients(tx, companyId, existing.destinationStorageId);
      await this.emitOutbox(tx, {
        companyId,
        eventType: EVT_FUEL_TRANSFER_DISPATCHED,
        aggregateType: 'MACHINE_FUEL_TRANSFER',
        aggregateId: transferId,
        eventKey: `fuel-transfer:${transferId}:dispatched`,
        payload: {
          recipientPrincipalIds: recipients.filter((p) => p !== actor.actorId),
          summary: {
            quantity: qty.toFixed(3),
            sourceCode: source.code,
            destinationCode: dest.code,
          },
        },
      });
      const after = (await tx.machineFuelStorage.findFirst({
        where: { id: source.id },
      })) as unknown as StorageRow;
      await this.evaluateLowStock(tx, after, newBalance, actor);
      await this.recordReceipt(
        tx,
        companyId,
        'transfer.dispatch',
        input.idempotencyKey,
        fp,
        'TRANSFER',
        transferId,
        actor.actorId,
      );
      return {
        transfer: await tx.machineFuelTransfer.findFirst({ where: { id: transferId, companyId } }),
        replayed: false,
      };
    }, TX_OPTS);
  }

  /** Destination receipt — actual received quantity only, bounded by the
   *  outstanding in-transit quantity. `discrepancyNote` or a short receipt
   *  marks the transfer DISPUTED (a state, not a silent adjustment): the
   *  shortage stays explicitly outstanding until closure or return. */
  async receiveTransfer(
    actor: ActorContext,
    companyId: string,
    transferId: string,
    input: {
      receivedQuantityLitres: number;
      receivedAt: string;
      evidenceDocumentIds?: string[];
      note?: string;
      dispute?: boolean;
      idempotencyKey?: string;
    },
  ) {
    const existing = await this.loadTransfer(companyId, transferId);
    const dest0 = await this.loadStorage(companyId, existing.destinationStorageId);
    // Destination-side authority ONLY — STOCK_RECEIVE at the destination
    // department. No source-management authority is required of the receiver.
    await this.assertStorageAuthority(
      actor,
      companyId,
      dest0,
      OP_FUEL_STOCK_RECEIVE,
      PERM_FUEL_MANAGE,
    );
    const qty = litre(input.receivedQuantityLitres, 'receivedQuantityLitres');
    const fp = this.fingerprintPayload('transfer.receive', { transferId, ...input });
    return this.prisma.$transaction(async (tx) => {
      const replay = await this.checkReplay(
        tx,
        companyId,
        'transfer.receive',
        input.idempotencyKey,
        fp,
      );
      if (replay !== null) {
        return {
          transfer: await tx.machineFuelTransfer.findFirst({
            where: { id: transferId, companyId },
          }),
          replayed: true,
        };
      }
      const storages = await this.lockStoragesOrdered(tx, companyId, [
        existing.sourceStorageId,
        existing.destinationStorageId,
      ]);
      const source = mustGetLocked(storages, existing.sourceStorageId);
      const dest = mustGetLocked(storages, existing.destinationStorageId);
      this.requireActive(dest);
      const current = await tx.machineFuelTransfer.findFirst({
        where: { id: transferId, companyId },
      });
      if (current === null) throw new AppError(404, ERR.TRANSFER_NOT_FOUND, 'transfer not found');
      if (
        current.status !== 'IN_TRANSIT' &&
        current.status !== 'DISPUTED' &&
        current.status !== 'RECEIVED'
      ) {
        throw new AppError(
          409,
          ERR.TRANSFER_STATE,
          `transfer is ${current.status} — cannot receive`,
        );
      }
      const outstanding = this.transferOutstanding(current);
      if (qty.gt(outstanding)) {
        throw new AppError(
          409,
          ERR.TRANSFER_OVER_RECEIVE,
          `received ${qty.toFixed(3)} L exceeds the outstanding in-transit quantity ${outstanding.toFixed(3)} L — genuine excess resolves as a documented gain adjustment at the destination, never by inflating this transfer`,
        );
      }
      const chain = {
        id: dest.siteId,
        projectId: dest.projectId,
        headOfficeId: await this.headOfficeOf(companyId, dest.projectId),
      };
      await this.validateDocuments(tx, companyId, chain, input.evidenceDocumentIds ?? []);
      const { newBalance } = await this.postEntry(tx, {
        storage: dest,
        entryType: 'TRANSFER_IN',
        quantityIn: qty,
        quantityOut: new Decimal(0),
        effectiveAt: new Date(input.receivedAt),
        actorPrincipalId: actor.actorId,
        transferId,
        reasonText: input.note ?? current.reasonText,
        evidenceDocumentIds: input.evidenceDocumentIds ?? [],
      });
      const newReceived = dec(current.totalReceivedLitres).plus(qty);
      const newOutstanding = this.transferOutstanding({
        dispatchedQuantityLitres: dec(current.dispatchedQuantityLitres),
        totalReceivedLitres: newReceived,
        totalReturnedLitres: dec(current.totalReturnedLitres),
        lossAcceptedLitres: dec(current.lossAcceptedLitres),
      });
      const disputed = input.dispute === true || (input.note !== undefined && qty.lt(outstanding));
      const nextStatus = newOutstanding.isZero()
        ? 'RECEIVED'
        : disputed
          ? 'DISPUTED'
          : current.status === 'DISPUTED'
            ? 'DISPUTED'
            : 'IN_TRANSIT';
      const transitioned = await tx.machineFuelTransfer.updateMany({
        where: {
          id: transferId,
          companyId,
          status: { in: ['IN_TRANSIT', 'DISPUTED', 'RECEIVED'] },
        },
        data: {
          totalReceivedLitres: newReceived as never,
          status: nextStatus,
          version: { increment: 1 },
        },
      });
      if (transitioned.count !== 1) {
        throw new AppError(
          409,
          ERR.TRANSFER_STATE,
          'the transfer changed underneath the receipt — retry',
        );
      }
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_FUEL_TRANSFER_RECEIPT_RECORDED',
          entityType: 'MACHINE_FUEL_TRANSFER',
          entityId: transferId,
          statusBefore: current.status,
          statusAfter: nextStatus,
          metadata: {
            receivedLitres: qty.toFixed(3),
            outstandingLitres: newOutstanding.toFixed(3),
          },
        }) as never,
      });
      const sourceRecipients = await this.fuelRecipients(tx, companyId, existing.sourceStorageId);
      await this.emitOutbox(tx, {
        companyId,
        // A disputed (short/with-note) receipt is exactly what source-side
        // staff must act on — it gets the distinct event; clean receipts get
        // the ordinary one. Both carry the same factual summary.
        eventType:
          nextStatus === 'DISPUTED' ? EVT_FUEL_TRANSFER_DISPUTED : EVT_FUEL_TRANSFER_RECEIVED,
        aggregateType: 'MACHINE_FUEL_TRANSFER',
        aggregateId: transferId,
        eventKey: `fuel-transfer:${transferId}:received:${newReceived.toFixed(3)}:${randomUUID()}`,
        payload: {
          recipientPrincipalIds: sourceRecipients.filter((p) => p !== actor.actorId),
          summary: {
            quantity: qty.toFixed(3),
            outstanding: newOutstanding.toFixed(3),
            sourceCode: source.code,
            destinationCode: dest.code,
          },
        },
      });
      const after = (await tx.machineFuelStorage.findFirst({
        where: { id: dest.id },
      })) as unknown as StorageRow;
      await this.evaluateLowStock(tx, after, newBalance, actor);
      await this.recordReceipt(
        tx,
        companyId,
        'transfer.receive',
        input.idempotencyKey,
        fp,
        'TRANSFER',
        transferId,
        actor.actorId,
      );
      return {
        transfer: await tx.machineFuelTransfer.findFirst({ where: { id: transferId, companyId } }),
        replayed: false,
      };
    }, TX_OPTS);
  }

  /** Return to source — dispatched fuel physically coming back. Posts
   *  TRANSFER_IN at the SOURCE (never a reversal of the dispatch — the
   *  dispatch was real). Bounded by outstanding. */
  async returnTransferToSource(
    actor: ActorContext,
    companyId: string,
    transferId: string,
    input: {
      returnedQuantityLitres: number;
      returnedAt: string;
      evidenceDocumentIds?: string[];
      note?: string;
      idempotencyKey?: string;
    },
  ) {
    const existing = await this.loadTransfer(companyId, transferId);
    const source0 = await this.loadStorage(companyId, existing.sourceStorageId);
    await this.assertStorageAuthority(
      actor,
      companyId,
      source0,
      OP_FUEL_TRANSFER_RECORD,
      PERM_FUEL_MANAGE,
    );
    const qty = litre(input.returnedQuantityLitres, 'returnedQuantityLitres');
    const fp = this.fingerprintPayload('transfer.return', { transferId, ...input });
    return this.prisma.$transaction(async (tx) => {
      const replay = await this.checkReplay(
        tx,
        companyId,
        'transfer.return',
        input.idempotencyKey,
        fp,
      );
      if (replay !== null) {
        return {
          transfer: await tx.machineFuelTransfer.findFirst({
            where: { id: transferId, companyId },
          }),
          replayed: true,
        };
      }
      const storages = await this.lockStoragesOrdered(tx, companyId, [
        existing.sourceStorageId,
        existing.destinationStorageId,
      ]);
      const source = mustGetLocked(storages, existing.sourceStorageId);
      this.requireActive(source);
      const current = await tx.machineFuelTransfer.findFirst({
        where: { id: transferId, companyId },
      });
      if (current === null) throw new AppError(404, ERR.TRANSFER_NOT_FOUND, 'transfer not found');
      if (
        current.status !== 'IN_TRANSIT' &&
        current.status !== 'DISPUTED' &&
        current.status !== 'RECEIVED'
      ) {
        throw new AppError(
          409,
          ERR.TRANSFER_STATE,
          `transfer is ${current.status} — cannot return to source`,
        );
      }
      const outstanding = this.transferOutstanding(current);
      if (qty.gt(outstanding)) {
        throw new AppError(
          409,
          ERR.TRANSFER_OVER_RECEIVE,
          `returned quantity exceeds the outstanding in-transit quantity ${outstanding.toFixed(3)} L`,
        );
      }
      const { newBalance } = await this.postEntry(tx, {
        storage: source,
        entryType: 'TRANSFER_IN',
        quantityIn: qty,
        quantityOut: new Decimal(0),
        effectiveAt: new Date(input.returnedAt),
        actorPrincipalId: actor.actorId,
        transferId,
        reasonText: input.note ?? 'returned to source',
        evidenceDocumentIds: input.evidenceDocumentIds ?? [],
        metaJson: { returnToSource: true },
      });
      const newReturned = dec(current.totalReturnedLitres).plus(qty);
      const newOutstanding = this.transferOutstanding({
        dispatchedQuantityLitres: dec(current.dispatchedQuantityLitres),
        totalReceivedLitres: dec(current.totalReceivedLitres),
        totalReturnedLitres: newReturned,
        lossAcceptedLitres: dec(current.lossAcceptedLitres),
      });
      const nextStatus = newOutstanding.isZero() ? 'RETURNED_TO_SOURCE' : current.status;
      const transitioned = await tx.machineFuelTransfer.updateMany({
        where: {
          id: transferId,
          companyId,
          status: { in: ['IN_TRANSIT', 'DISPUTED', 'RECEIVED'] },
        },
        data: {
          totalReturnedLitres: newReturned as never,
          status: nextStatus,
          version: { increment: 1 },
        },
      });
      if (transitioned.count !== 1) {
        throw new AppError(
          409,
          ERR.TRANSFER_STATE,
          'the transfer changed underneath the return — retry',
        );
      }
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_FUEL_TRANSFER_RETURNED_TO_SOURCE',
          entityType: 'MACHINE_FUEL_TRANSFER',
          entityId: transferId,
          statusBefore: current.status,
          statusAfter: nextStatus,
          metadata: {
            returnedLitres: qty.toFixed(3),
            outstandingLitres: newOutstanding.toFixed(3),
          },
        }) as never,
      });
      const destRecipients = await this.fuelRecipients(
        tx,
        companyId,
        existing.destinationStorageId,
      );
      await this.emitOutbox(tx, {
        companyId,
        eventType: EVT_FUEL_TRANSFER_RETURNED,
        aggregateType: 'MACHINE_FUEL_TRANSFER',
        aggregateId: transferId,
        eventKey: `fuel-transfer:${transferId}:returned:${randomUUID()}`,
        payload: {
          recipientPrincipalIds: destRecipients.filter((p) => p !== actor.actorId),
          summary: { quantity: qty.toFixed(3), outstanding: newOutstanding.toFixed(3) },
        },
      });
      const after = (await tx.machineFuelStorage.findFirst({
        where: { id: source.id },
      })) as unknown as StorageRow;
      await this.evaluateLowStock(tx, after, newBalance, actor);
      await this.recordReceipt(
        tx,
        companyId,
        'transfer.return',
        input.idempotencyKey,
        fp,
        'TRANSFER',
        transferId,
        actor.actorId,
      );
      return {
        transfer: await tx.machineFuelTransfer.findFirst({ where: { id: transferId, companyId } }),
        replayed: false,
      };
    }, TX_OPTS);
  }

  /** Closure — the ONLY way outstanding in-transit quantity resolves other
   *  than receipt/return: explicit loss acceptance with reason. Closure is
   *  impossible while any unexplained outstanding remains. Loss is NOT
   *  re-posted to stock (the dispatch already deducted it at source — the
   *  physical fuel is simply gone); the closure row is the authoritative
   *  variance record, and the ledger conservation proof accounts for it:
   *  dispatched = received + returned + lossAccepted. */
  async closeTransfer(
    actor: ActorContext,
    companyId: string,
    transferId: string,
    input: {
      lossAcceptedLitres?: number;
      lossReasonText?: string;
      evidenceDocumentIds?: string[];
      closureNote?: string;
      expectedVersion: number;
      idempotencyKey?: string;
    },
  ) {
    const existing = await this.loadTransfer(companyId, transferId);
    const source0 = await this.loadStorage(companyId, existing.sourceStorageId);
    await this.assertStorageAuthority(
      actor,
      companyId,
      source0,
      OP_FUEL_TRANSFER_RECORD,
      PERM_FUEL_MANAGE,
    );
    const fp = this.fingerprintPayload('transfer.close', { transferId, ...input });
    return this.prisma.$transaction(async (tx) => {
      const replay = await this.checkReplay(
        tx,
        companyId,
        'transfer.close',
        input.idempotencyKey,
        fp,
      );
      if (replay !== null) {
        return {
          transfer: await tx.machineFuelTransfer.findFirst({
            where: { id: transferId, companyId },
          }),
          replayed: true,
        };
      }
      await this.lockStoragesOrdered(tx, companyId, [
        existing.sourceStorageId,
        existing.destinationStorageId,
      ]);
      const current = await tx.machineFuelTransfer.findFirst({
        where: { id: transferId, companyId },
      });
      if (current === null) throw new AppError(404, ERR.TRANSFER_NOT_FOUND, 'transfer not found');
      if (!['IN_TRANSIT', 'DISPUTED', 'RECEIVED'].includes(current.status)) {
        throw new AppError(409, ERR.TRANSFER_STATE, `transfer is ${current.status} — cannot close`);
      }
      const declaredLoss =
        input.lossAcceptedLitres !== undefined
          ? litre(input.lossAcceptedLitres, 'lossAcceptedLitres', { allowZero: true })
          : new Decimal(0);
      const totalLoss = dec(current.lossAcceptedLitres).plus(declaredLoss);
      const outstandingAfter = this.transferOutstanding({
        dispatchedQuantityLitres: dec(current.dispatchedQuantityLitres),
        totalReceivedLitres: dec(current.totalReceivedLitres),
        totalReturnedLitres: dec(current.totalReturnedLitres),
        lossAcceptedLitres: totalLoss,
      });
      if (!outstandingAfter.isZero()) {
        throw new AppError(
          409,
          ERR.TRANSFER_OUTSTANDING,
          `closure blocked: ${outstandingAfter.toFixed(3)} L remains unexplained — receive it, return it, or accept it as documented loss`,
        );
      }
      if (
        declaredLoss.gt(0) &&
        (input.lossReasonText === undefined || input.lossReasonText.trim().length === 0)
      ) {
        throw new AppError(
          422,
          ERR.QUANTITY_INVALID,
          'lossReasonText is required when accepting a transit loss',
        );
      }
      const transitioned = await tx.machineFuelTransfer.updateMany({
        where: { id: transferId, companyId, version: input.expectedVersion },
        data: {
          status: 'CLOSED',
          lossAcceptedLitres: totalLoss as never,
          closedByPrincipalId: actor.actorId,
          closedAt: new Date(),
          closureNote: input.closureNote ?? input.lossReasonText ?? null,
          version: { increment: 1 },
        },
      });
      if (transitioned.count !== 1) {
        throw new AppError(409, ERR.VERSION_CONFLICT, 'the transfer changed — reload and retry');
      }
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_FUEL_TRANSFER_CLOSED',
          entityType: 'MACHINE_FUEL_TRANSFER',
          entityId: transferId,
          statusBefore: current.status,
          statusAfter: 'CLOSED',
          metadata: {
            lossAcceptedLitres: totalLoss.toFixed(3),
            receivedLitres: dec(current.totalReceivedLitres).toFixed(3),
            returnedLitres: dec(current.totalReturnedLitres).toFixed(3),
          },
        }) as never,
      });
      const recipients = [
        ...(await this.fuelRecipients(tx, companyId, existing.sourceStorageId)),
        ...(await this.fuelRecipients(tx, companyId, existing.destinationStorageId)),
      ];
      await this.emitOutbox(tx, {
        companyId,
        eventType: EVT_FUEL_TRANSFER_CLOSED,
        aggregateType: 'MACHINE_FUEL_TRANSFER',
        aggregateId: transferId,
        eventKey: `fuel-transfer:${transferId}:closed`,
        payload: {
          recipientPrincipalIds: [...new Set(recipients)].filter((p) => p !== actor.actorId),
          summary: { lossAccepted: totalLoss.toFixed(3) },
        },
      });
      await this.recordReceipt(
        tx,
        companyId,
        'transfer.close',
        input.idempotencyKey,
        fp,
        'TRANSFER',
        transferId,
        actor.actorId,
      );
      return {
        transfer: await tx.machineFuelTransfer.findFirst({ where: { id: transferId, companyId } }),
        replayed: false,
      };
    }, TX_OPTS);
  }

  /** Cancellation — DRAFT only, before any stock moved. */
  async cancelTransfer(
    actor: ActorContext,
    companyId: string,
    transferId: string,
    input: { reason?: string; expectedVersion: number; idempotencyKey?: string },
  ) {
    const existing = await this.loadTransfer(companyId, transferId);
    const source0 = await this.loadStorage(companyId, existing.sourceStorageId);
    await this.assertStorageAuthority(
      actor,
      companyId,
      source0,
      OP_FUEL_TRANSFER_RECORD,
      PERM_FUEL_MANAGE,
    );
    const fp = this.fingerprintPayload('transfer.cancel', { transferId, ...input });
    return this.prisma.$transaction(async (tx) => {
      const replay = await this.checkReplay(
        tx,
        companyId,
        'transfer.cancel',
        input.idempotencyKey,
        fp,
      );
      if (replay !== null) {
        return {
          transfer: await tx.machineFuelTransfer.findFirst({
            where: { id: transferId, companyId },
          }),
          replayed: true,
        };
      }
      const current = await tx.machineFuelTransfer.findFirst({
        where: { id: transferId, companyId },
      });
      if (current === null) throw new AppError(404, ERR.TRANSFER_NOT_FOUND, 'transfer not found');
      if (current.status !== 'DRAFT') {
        throw new AppError(
          409,
          ERR.TRANSFER_STATE,
          `transfer is ${current.status} — cancellation is possible only before dispatch; use return-to-source or closure afterwards`,
        );
      }
      const transitioned = await tx.machineFuelTransfer.updateMany({
        where: { id: transferId, companyId, version: input.expectedVersion, status: 'DRAFT' },
        data: { status: 'CANCELLED', closureNote: input.reason ?? null, version: { increment: 1 } },
      });
      if (transitioned.count !== 1) {
        throw new AppError(409, ERR.VERSION_CONFLICT, 'the transfer changed — reload and retry');
      }
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_FUEL_TRANSFER_CANCELLED',
          entityType: 'MACHINE_FUEL_TRANSFER',
          entityId: transferId,
          statusBefore: 'DRAFT',
          statusAfter: 'CANCELLED',
          metadata: {},
        }) as never,
      });
      await this.emitOutbox(tx, {
        companyId,
        eventType: EVT_FUEL_TRANSFER_CANCELLED,
        aggregateType: 'MACHINE_FUEL_TRANSFER',
        aggregateId: transferId,
        eventKey: `fuel-transfer:${transferId}:cancelled`,
        payload: { recipientPrincipalIds: [], summary: {} },
      });
      await this.recordReceipt(
        tx,
        companyId,
        'transfer.cancel',
        input.idempotencyKey,
        fp,
        'TRANSFER',
        transferId,
        actor.actorId,
      );
      return {
        transfer: await tx.machineFuelTransfer.findFirst({ where: { id: transferId, companyId } }),
        replayed: false,
      };
    }, TX_OPTS);
  }

  // ==================================================================
  // READS — positions, ledger, summaries, alerts. All reads enforce the
  // LEDGER_VIEW operation + API read scope; lists paginate by cursor and
  // authorize ONCE per storage (never per row).
  // ==================================================================

  private async assertReadAuthority(
    actor: ActorContext,
    companyId: string,
    storage: StorageRow,
  ): Promise<void> {
    await this.assertStorageAuthority(
      actor,
      companyId,
      storage,
      OP_FUEL_LEDGER_VIEW,
      PERM_FUEL_READ,
    );
  }

  /** Live read check for the notification relay — recipients whose access
   *  was revoked after emit never receive the row. */
  async canPrincipalReadFuelAggregate(
    companyId: string,
    aggregateType: string,
    aggregateId: string,
    principalId: string,
  ): Promise<boolean> {
    try {
      let storageId: string | null = null;
      if (aggregateType === 'MACHINE_FUEL_STORAGE') storageId = aggregateId;
      else if (aggregateType === 'MACHINE_FUEL_ALERT') {
        const row = await this.prisma.machineFuelAlertEpisode.findFirst({
          where: { id: aggregateId, companyId },
          select: { storageId: true },
        });
        storageId = row?.storageId ?? null;
      } else if (aggregateType === 'MACHINE_FUEL_RECEIPT') {
        const row = await this.prisma.machineFuelReceipt.findFirst({
          where: { id: aggregateId, companyId },
          select: { storageId: true },
        });
        storageId = row?.storageId ?? null;
      } else if (aggregateType === 'MACHINE_FUEL_COUNT') {
        const row = await this.prisma.machineFuelStockCount.findFirst({
          where: { id: aggregateId, companyId },
          select: { storageId: true },
        });
        storageId = row?.storageId ?? null;
      } else if (aggregateType === 'MACHINE_FUEL_ADJUSTMENT') {
        const row = await this.prisma.machineFuelAdjustment.findFirst({
          where: { id: aggregateId, companyId },
          select: { storageId: true },
        });
        storageId = row?.storageId ?? null;
      } else if (aggregateType === 'MACHINE_FUEL_REVERSAL') {
        const row = await this.prisma.machineFuelReversal.findFirst({
          where: { id: aggregateId, companyId },
          select: { storageId: true },
        });
        storageId = row?.storageId ?? null;
      } else if (aggregateType === 'MACHINE_FUEL_TRANSFER') {
        const row = await this.prisma.machineFuelTransfer.findFirst({
          where: { id: aggregateId, companyId },
          select: { sourceStorageId: true },
        });
        storageId = row?.sourceStorageId ?? null;
      } else if (aggregateType === 'MACHINE_FUEL_REQUEST') {
        const row = await this.prisma.machineFuelRequest.findFirst({
          where: { id: aggregateId, companyId },
          select: { storageId: true },
        });
        storageId = row?.storageId ?? null;
      } else if (aggregateType === 'MACHINE_FUEL_ISSUE') {
        const row = await this.prisma.machineFuelIssue.findFirst({
          where: { id: aggregateId, companyId },
          select: { storageId: true },
        });
        storageId = row?.storageId ?? null;
      } else if (aggregateType === 'MACHINE_FUEL_RETURN') {
        const row = await this.prisma.machineFuelReturn.findFirst({
          where: { id: aggregateId, companyId },
          select: { storageId: true },
        });
        storageId = row?.storageId ?? null;
      } else if (aggregateType === 'MACHINE_FUEL_DISPUTE') {
        const row = await this.prisma.machineFuelDispute.findFirst({
          where: { id: aggregateId, companyId },
          select: { storageId: true },
        });
        storageId = row?.storageId ?? null;
      } else if (aggregateType === 'MACHINE_FUEL_FILL') {
        const row = await this.prisma.machineFuelFill.findFirst({
          where: { id: aggregateId, companyId },
          select: { storageId: true, machineId: true },
        });
        storageId = row?.storageId ?? null;
        if (storageId === null && row !== null) {
          // External fills and machine-scoped F3 aggregates revalidate against
          // the machine's department instead of an issuing storage.
          return await this.canPrincipalReadMachineFuelAggregate(
            companyId,
            row.machineId,
            principalId,
          );
        }
      } else if (aggregateType === 'MACHINE_FUEL_CONSUMPTION_CYCLE') {
        const row = await this.prisma.machineFuelConsumptionCycle.findFirst({
          where: { id: aggregateId, companyId },
          select: { machineId: true },
        });
        if (row === null) return false;
        return await this.canPrincipalReadMachineFuelAggregate(
          companyId,
          row.machineId,
          principalId,
        );
      } else if (aggregateType === 'MACHINE_FUEL_LEVEL_OBSERVATION') {
        const row = await this.prisma.machineFuelLevelObservation.findFirst({
          where: { id: aggregateId, companyId },
          select: { machineId: true },
        });
        if (row === null) return false;
        return await this.canPrincipalReadMachineFuelAggregate(
          companyId,
          row.machineId,
          principalId,
        );
      } else if (aggregateType === 'MACHINE_FUEL_RECONCILIATION_CASE') {
        const row = await this.prisma.machineFuelReconciliationCase.findFirst({
          where: { id: aggregateId, companyId },
          select: { storageId: true },
        });
        storageId = row?.storageId ?? null;
      }
      if (storageId === null) return false;
      const storage = await this.prisma.machineFuelStorage.findFirst({
        where: { id: storageId, companyId },
      });
      if (storage === null) return false;
      const emp = await this.prisma.employee.findFirst({
        where: { companyId, principalId, status: 'ACTIVE' },
        select: { id: true },
      });
      if (emp === null) return false;
      const ops = await this.ops.effectiveOperationsAtDepartment(
        companyId,
        emp.id,
        storage.departmentId,
      );
      if (!ops.includes(OP_FUEL_LEDGER_VIEW)) return false;
      const scopes = await this.ops.resolveReadableScopes(principalId, PERM_FUEL_READ, companyId);
      if (scopes === null) return false;
      const ho = await this.headOfficeOf(companyId, storage.projectId);
      return (
        scopes.companyWide ||
        scopes.siteIds.includes(storage.siteId) ||
        scopes.projectIds.includes(storage.projectId) ||
        (ho !== null && scopes.headOfficeIds.includes(ho))
      );
    } catch {
      return false;
    }
  }

  /** Machine-scoped revalidation: effective LEDGER_VIEW at the machine's
   *  responsible department plus API-scope coverage of the machine's site. */
  private async canPrincipalReadMachineFuelAggregate(
    companyId: string,
    machineId: string,
    principalId: string,
  ): Promise<boolean> {
    try {
      const machine = await this.prisma.machine.findFirst({
        where: { id: machineId, companyId },
        select: { departmentId: true, siteId: true, projectId: true },
      });
      if (machine === null) return false;
      const emp = await this.prisma.employee.findFirst({
        where: { companyId, principalId, status: 'ACTIVE' },
        select: { id: true },
      });
      if (emp === null) return false;
      const ops = await this.ops.effectiveOperationsAtDepartment(
        companyId,
        emp.id,
        machine.departmentId,
      );
      if (!ops.includes(OP_FUEL_LEDGER_VIEW)) return false;
      const scopes = await this.ops.resolveReadableScopes(principalId, PERM_FUEL_READ, companyId);
      if (scopes === null) return false;
      const ho = await this.headOfficeOf(companyId, machine.projectId);
      return (
        scopes.companyWide ||
        scopes.siteIds.includes(machine.siteId) ||
        scopes.projectIds.includes(machine.projectId) ||
        (ho !== null && scopes.headOfficeIds.includes(ho))
      );
    } catch {
      return false;
    }
  }

  async getStorage(actor: ActorContext, companyId: string, storageId: string) {
    const storage = await this.loadStorage(companyId, storageId);
    await this.assertReadAuthority(actor, companyId, storage);
    return storage;
  }

  /** Storages visible to the caller: the API read scope must cover the site
   *  AND the caller must effectively hold LEDGER_VIEW at the responsible
   *  department — batch-evaluated, never per-row operation queries. */
  async listStorages(
    actor: ActorContext,
    companyId: string,
    filter: {
      siteId?: string | undefined;
      projectId?: string | undefined;
      active?: boolean | undefined;
      cursor?: string | undefined;
      limit?: number | undefined;
    },
  ) {
    await this.requireEmployee(actor, companyId);
    const scopes = await this.ops.resolveReadableScopes(actor.actorId, PERM_FUEL_READ, companyId);
    if (scopes === null) {
      throw new ForbiddenError(ERR.SCOPE_DENIED, 'no fuel read permission in this company');
    }
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    const where: Record<string, unknown> = { companyId };
    if (filter.siteId !== undefined) where.siteId = filter.siteId;
    if (filter.projectId !== undefined) where.projectId = filter.projectId;
    if (filter.active !== undefined) where.active = filter.active;
    if (!scopes.companyWide) {
      const projectIds = await this.expandProjectIds(companyId, scopes);
      where.OR = [{ siteId: { in: scopes.siteIds } }, { projectId: { in: projectIds } }];
    }
    const rows = await this.prisma.machineFuelStorage.findMany({
      where: where as never,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(filter.cursor !== undefined ? { cursor: { id: filter.cursor }, skip: 1 } : {}),
    });
    // Intersect with operation visibility — one batch evaluation.
    let visible = rows;
    if (rows.length > 0) {
      const deptIds = [...new Set(rows.map((r) => r.departmentId))];
      const effective = await this.ops.departmentsWhereOperationEffective(
        actor,
        companyId,
        OP_FUEL_LEDGER_VIEW,
        deptIds,
      );
      visible = rows.filter((r) => effective.has(r.departmentId));
    }
    const page = visible.slice(0, limit);
    return {
      items: page,
      nextCursor: rows.length > limit ? (rows[limit - 1]?.id ?? null) : null,
    };
  }

  /** Ledger read — postingSeq order IS the ledger truth order. Cursor =
   *  postingSeq; pagination desc from newest. Filters: type, time range. */
  async listLedger(
    actor: ActorContext,
    companyId: string,
    storageId: string,
    filter: {
      entryType?: string | undefined;
      effectiveFrom?: string | undefined;
      effectiveTo?: string | undefined;
      cursor?: string | undefined;
      limit?: number | undefined;
    },
  ) {
    const storage = await this.loadStorage(companyId, storageId);
    await this.assertReadAuthority(actor, companyId, storage);
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    const where: Record<string, unknown> = { companyId, storageId };
    if (filter.entryType !== undefined) where.entryType = filter.entryType;
    if (filter.effectiveFrom !== undefined || filter.effectiveTo !== undefined) {
      where.effectiveAt = {
        ...(filter.effectiveFrom !== undefined ? { gte: new Date(filter.effectiveFrom) } : {}),
        ...(filter.effectiveTo !== undefined ? { lte: new Date(filter.effectiveTo) } : {}),
      };
    }
    if (filter.cursor !== undefined) {
      where.postingSeq = { lt: Number(filter.cursor) };
    }
    const rows = await this.prisma.machineFuelLedgerEntry.findMany({
      where: where as never,
      orderBy: { postingSeq: 'desc' },
      take: limit + 1,
    });
    const page = rows.slice(0, limit);
    return {
      items: page,
      nextCursor:
        rows.length > limit ? String(page[page.length - 1]?.postingSeq ?? '') || null : null,
    };
  }

  async getLedgerEntry(actor: ActorContext, companyId: string, entryId: string) {
    const entry = await this.prisma.machineFuelLedgerEntry.findFirst({
      where: { id: entryId, companyId },
    });
    if (entry === null)
      throw new AppError(404, 'MACHINE_FUEL_ENTRY_NOT_FOUND', 'ledger entry not found');
    const storage = await this.loadStorage(companyId, entry.storageId);
    await this.assertReadAuthority(actor, companyId, storage);
    const reversalOf =
      entry.reversedByEntryId !== null
        ? await this.prisma.machineFuelLedgerEntry.findFirst({
            where: { id: entry.reversedByEntryId, companyId },
            select: { id: true, entryCode: true, postingSeq: true },
          })
        : null;
    return { ...entry, reversedBy: reversalOf };
  }

  /** Position — three explicit flavours:
   *   current: the cached balance (a pure ledger projection).
   *   asPosted(seq|time): what the ledger said in POSTING order — includes
   *     backdated entries posted before that point regardless of their
   *     physical effective time.
   *   asObserved(time): reconstruction by physical observation time —
   *     Σ in − Σ out of entries with effectiveAt ≤ T. Late-posted entries
   *     change the as-observed past: that is honest reconstruction, and
   *     the two flavours being separate is exactly what makes backdating
   *     visible instead of silent. */
  async getPosition(
    actor: ActorContext,
    companyId: string,
    storageId: string,
    query: {
      asOfSeq?: number | undefined;
      asOfPostedAt?: string | undefined;
      asOfObservedAt?: string | undefined;
    },
  ) {
    const storage = await this.loadStorage(companyId, storageId);
    await this.assertReadAuthority(actor, companyId, storage);
    const result: Record<string, unknown> = {
      storageId,
      current: {
        balanceLitres: storage.postedBalanceLitres,
        ledgerVersion: storage.ledgerVersion,
        initialized: storage.initializedAt !== null,
      },
    };
    if (query.asOfSeq !== undefined || query.asOfPostedAt !== undefined) {
      const where: Record<string, unknown> = { companyId, storageId };
      if (query.asOfSeq !== undefined) where.postingSeq = { lte: query.asOfSeq };
      if (query.asOfPostedAt !== undefined) where.postedAt = { lte: new Date(query.asOfPostedAt) };
      const last = await this.prisma.machineFuelLedgerEntry.findFirst({
        where: where as never,
        orderBy: { postingSeq: 'desc' },
        select: { balanceAfterLitres: true, postingSeq: true },
      });
      result.asPosted = {
        balanceLitres: last?.balanceAfterLitres ?? new Decimal(0),
        postingSeq: last?.postingSeq ?? 0,
      };
    }
    if (query.asOfObservedAt !== undefined) {
      const entries = await this.prisma.machineFuelLedgerEntry.findMany({
        where: { companyId, storageId, effectiveAt: { lte: new Date(query.asOfObservedAt) } },
        select: { quantityInLitres: true, quantityOutLitres: true },
      });
      let bal = new Decimal(0);
      for (const e of entries) {
        bal = bal.plus(dec(e.quantityInLitres)).minus(dec(e.quantityOutLitres));
      }
      result.asObserved = { balanceLitres: bal, entriesConsidered: entries.length };
    }
    return result;
  }

  /** Bounded period summary — opening/closing plus per-type totals, one
   *  grouped query, never per-row work. */
  async getSummary(
    actor: ActorContext,
    companyId: string,
    storageId: string,
    query: { from?: string | undefined; to?: string | undefined },
  ) {
    const storage = await this.loadStorage(companyId, storageId);
    await this.assertReadAuthority(actor, companyId, storage);
    const from = query.from !== undefined ? new Date(query.from) : new Date(0);
    const to = query.to !== undefined ? new Date(query.to) : new Date('2999-01-01');
    const grouped = await this.prisma.machineFuelLedgerEntry.groupBy({
      by: ['entryType'],
      where: { companyId, storageId, postedAt: { gte: from, lte: to } },
      _sum: { quantityInLitres: true, quantityOutLitres: true },
      _count: { _all: true },
    });
    const openingEntry = await this.prisma.machineFuelLedgerEntry.findFirst({
      where: { companyId, storageId, postedAt: { lt: from } },
      orderBy: { postingSeq: 'desc' },
      select: { balanceAfterLitres: true },
    });
    const closingEntry = await this.prisma.machineFuelLedgerEntry.findFirst({
      where: { companyId, storageId, postedAt: { lte: to } },
      orderBy: { postingSeq: 'desc' },
      select: { balanceAfterLitres: true },
    });
    return {
      storageId,
      period: { from: from.toISOString(), to: to.toISOString() },
      openingBalanceLitres: openingEntry?.balanceAfterLitres ?? new Decimal(0),
      closingBalanceLitres: closingEntry?.balanceAfterLitres ?? new Decimal(0),
      byType: grouped.map((g) => ({
        entryType: g.entryType,
        count: g._count._all,
        totalInLitres: g._sum.quantityInLitres ?? new Decimal(0),
        totalOutLitres: g._sum.quantityOutLitres ?? new Decimal(0),
      })),
    };
  }

  // ---- entity reads -------------------------------------------------

  async getReceipt(actor: ActorContext, companyId: string, receiptId: string) {
    const receipt = await this.prisma.machineFuelReceipt.findFirst({
      where: { id: receiptId, companyId },
    });
    if (receipt === null) throw new AppError(404, ERR.RECEIPT_NOT_FOUND, 'receipt not found');
    const storage = await this.loadStorage(companyId, receipt.storageId);
    await this.assertReadAuthority(actor, companyId, storage);
    const [enriched] = await this.enrichReceiptsWithDocuments(this.prisma, companyId, [receipt]);
    return enriched!;
  }

  async listReceipts(
    actor: ActorContext,
    companyId: string,
    storageId: string,
    filter: {
      status?: string | undefined;
      cursor?: string | undefined;
      limit?: number | undefined;
    },
  ) {
    const storage = await this.loadStorage(companyId, storageId);
    await this.assertReadAuthority(actor, companyId, storage);
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    const rows = await this.prisma.machineFuelReceipt.findMany({
      where: {
        companyId,
        storageId,
        ...(filter.status !== undefined ? { status: filter.status as never } : {}),
      },
      orderBy: [{ deliveredAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(filter.cursor !== undefined ? { cursor: { id: filter.cursor }, skip: 1 } : {}),
    });
    const page = rows.slice(0, limit);
    const enriched = await this.enrichReceiptsWithDocuments(this.prisma, companyId, page);
    return {
      items: enriched,
      nextCursor: rows.length > limit ? (page[page.length - 1]?.id ?? null) : null,
    };
  }

  async getCount(actor: ActorContext, companyId: string, countId: string) {
    const count = await this.prisma.machineFuelStockCount.findFirst({
      where: { id: countId, companyId },
    });
    if (count === null) throw new AppError(404, ERR.COUNT_NOT_FOUND, 'stock count not found');
    const storage = await this.loadStorage(companyId, count.storageId);
    await this.assertReadAuthority(actor, companyId, storage);
    await this.refreshCountStaleness(companyId, countId);
    return this.prisma.$transaction(async (tx) => this.countWithMovements(tx, companyId, countId));
  }

  async listCounts(
    actor: ActorContext,
    companyId: string,
    storageId: string,
    filter: {
      status?: string | undefined;
      cursor?: string | undefined;
      limit?: number | undefined;
    },
  ) {
    const storage = await this.loadStorage(companyId, storageId);
    await this.assertReadAuthority(actor, companyId, storage);
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    const rows = await this.prisma.machineFuelStockCount.findMany({
      where: {
        companyId,
        storageId,
        ...(filter.status !== undefined ? { status: filter.status as never } : {}),
      },
      orderBy: [{ countedAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(filter.cursor !== undefined ? { cursor: { id: filter.cursor }, skip: 1 } : {}),
    });
    const page = rows.slice(0, limit);
    return {
      items: page,
      nextCursor: rows.length > limit ? (page[page.length - 1]?.id ?? null) : null,
    };
  }

  async getAdjustment(actor: ActorContext, companyId: string, adjustmentId: string) {
    const row = await this.prisma.machineFuelAdjustment.findFirst({
      where: { id: adjustmentId, companyId },
    });
    if (row === null) throw new AppError(404, ERR.ADJUSTMENT_NOT_FOUND, 'adjustment not found');
    const storage = await this.loadStorage(companyId, row.storageId);
    await this.assertReadAuthority(actor, companyId, storage);
    return row;
  }

  async listAdjustments(
    actor: ActorContext,
    companyId: string,
    storageId: string,
    filter: {
      status?: string | undefined;
      cursor?: string | undefined;
      limit?: number | undefined;
    },
  ) {
    const storage = await this.loadStorage(companyId, storageId);
    await this.assertReadAuthority(actor, companyId, storage);
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    const rows = await this.prisma.machineFuelAdjustment.findMany({
      where: {
        companyId,
        storageId,
        ...(filter.status !== undefined ? { status: filter.status as never } : {}),
      },
      orderBy: [{ proposedAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(filter.cursor !== undefined ? { cursor: { id: filter.cursor }, skip: 1 } : {}),
    });
    const page = rows.slice(0, limit);
    return {
      items: page,
      nextCursor: rows.length > limit ? (page[page.length - 1]?.id ?? null) : null,
    };
  }

  async getReversal(actor: ActorContext, companyId: string, reversalId: string) {
    const row = await this.prisma.machineFuelReversal.findFirst({
      where: { id: reversalId, companyId },
    });
    if (row === null) throw new AppError(404, ERR.REVERSAL_NOT_FOUND, 'reversal not found');
    const storage = await this.loadStorage(companyId, row.storageId);
    await this.assertReadAuthority(actor, companyId, storage);
    return row;
  }

  async listReversals(
    actor: ActorContext,
    companyId: string,
    storageId: string,
    filter: {
      status?: string | undefined;
      cursor?: string | undefined;
      limit?: number | undefined;
    },
  ) {
    const storage = await this.loadStorage(companyId, storageId);
    await this.assertReadAuthority(actor, companyId, storage);
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    const rows = await this.prisma.machineFuelReversal.findMany({
      where: {
        companyId,
        storageId,
        ...(filter.status !== undefined ? { status: filter.status as never } : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(filter.cursor !== undefined ? { cursor: { id: filter.cursor }, skip: 1 } : {}),
    });
    const page = rows.slice(0, limit);
    return {
      items: page,
      nextCursor: rows.length > limit ? (page[page.length - 1]?.id ?? null) : null,
    };
  }

  async getTransfer(actor: ActorContext, companyId: string, transferId: string) {
    const transfer = await this.loadTransfer(companyId, transferId);
    // Either end's read authority suffices — receiver-side staff must see
    // inbound transfers without source-side membership.
    const source = await this.loadStorage(companyId, transfer.sourceStorageId);
    try {
      await this.assertReadAuthority(actor, companyId, source);
      return transfer;
    } catch (e) {
      if (!(e instanceof ForbiddenError)) throw e;
    }
    const dest = await this.loadStorage(companyId, transfer.destinationStorageId);
    await this.assertReadAuthority(actor, companyId, dest);
    return transfer;
  }

  async listTransfers(
    actor: ActorContext,
    companyId: string,
    filter: {
      storageId: string;
      direction?: 'IN' | 'OUT' | undefined;
      status?: string | undefined;
      cursor?: string | undefined;
      limit?: number | undefined;
    },
  ) {
    const storage = await this.loadStorage(companyId, filter.storageId);
    await this.assertReadAuthority(actor, companyId, storage);
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    const dirFilter =
      filter.direction === 'IN'
        ? { destinationStorageId: filter.storageId }
        : filter.direction === 'OUT'
          ? { sourceStorageId: filter.storageId }
          : {
              OR: [
                { sourceStorageId: filter.storageId },
                { destinationStorageId: filter.storageId },
              ],
            };
    const rows = await this.prisma.machineFuelTransfer.findMany({
      where: {
        companyId,
        ...(dirFilter as Record<string, unknown>),
        ...(filter.status !== undefined ? { status: filter.status as never } : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(filter.cursor !== undefined ? { cursor: { id: filter.cursor }, skip: 1 } : {}),
    });
    const page = rows.slice(0, limit);
    return {
      items: page,
      nextCursor: rows.length > limit ? (page[page.length - 1]?.id ?? null) : null,
    };
  }

  async listAlertEpisodes(
    actor: ActorContext,
    companyId: string,
    filter: {
      storageId?: string | undefined;
      status?: string | undefined;
      cursor?: string | undefined;
      limit?: number | undefined;
    },
  ) {
    await this.requireEmployee(actor, companyId);
    const scopes = await this.ops.resolveReadableScopes(actor.actorId, PERM_FUEL_READ, companyId);
    if (scopes === null) {
      throw new ForbiddenError(ERR.SCOPE_DENIED, 'no fuel read permission in this company');
    }
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    const rows = await this.prisma.machineFuelAlertEpisode.findMany({
      where: {
        companyId,
        ...(filter.storageId !== undefined ? { storageId: filter.storageId } : {}),
        ...(filter.status !== undefined ? { status: filter.status as never } : {}),
      },
      orderBy: [{ openedAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(filter.cursor !== undefined ? { cursor: { id: filter.cursor }, skip: 1 } : {}),
    });
    // Batch authorization: resolve API scope + visible storage set once,
    // filter in memory — never per-row operation queries.
    const storageIds = [...new Set(rows.map((r) => r.storageId))];
    const storages = await this.prisma.machineFuelStorage.findMany({
      where: { companyId, id: { in: storageIds } },
      select: { id: true, departmentId: true, siteId: true, projectId: true },
    });
    const projectIds = scopes.companyWide ? [] : await this.expandProjectIds(companyId, scopes);
    const inScopeStorages = storages.filter(
      (s) =>
        scopes.companyWide ||
        scopes.siteIds.includes(s.siteId) ||
        projectIds.includes(s.projectId),
    );
    const deptIds = [...new Set(inScopeStorages.map((s) => s.departmentId))];
    const effective = await this.ops.departmentsWhereOperationEffective(
      actor,
      companyId,
      OP_FUEL_LEDGER_VIEW,
      deptIds,
    );
    const visibleStorageIds = new Set(
      inScopeStorages.filter((s) => effective.has(s.departmentId)).map((s) => s.id),
    );
    const visible = rows.filter((r) => visibleStorageIds.has(r.storageId));
    const page = visible.slice(0, limit);
    return {
      items: page,
      nextCursor: rows.length > limit ? (rows[limit - 1]?.id ?? null) : null,
    };
  }

  // Acknowledgement is inherently idempotent — the principal is set-added,
  // so no idempotency-key machinery is needed or accepted.
  async acknowledgeAlert(actor: ActorContext, companyId: string, episodeId: string) {
    const episode = await this.prisma.machineFuelAlertEpisode.findFirst({
      where: { id: episodeId, companyId },
    });
    if (episode === null)
      throw new AppError(404, 'MACHINE_FUEL_ALERT_NOT_FOUND', 'alert episode not found');
    const storage = await this.loadStorage(companyId, episode.storageId);
    await this.assertReadAuthority(actor, companyId, storage);
    await this.prisma.machineFuelAlertEpisode.updateMany({
      where: {
        id: episodeId,
        companyId,
        NOT: { acknowledgedByPrincipalIds: { has: actor.actorId } },
      },
      data: { acknowledgedByPrincipalIds: { push: actor.actorId } },
    });
    return this.prisma.machineFuelAlertEpisode.findFirst({ where: { id: episodeId, companyId } });
  }

  // ==================================================================
  // COMPANY SETTINGS — singleton, RULES_CONFIGURE at any machinery dept
  // is NOT sufficient: company-level rule changes require the operation
  // at a company/HO-scoped machinery department OR company-wide API
  // scope. Kept conservative: company-wide scope required.
  // ==================================================================

  async getCompanySettings(actor: ActorContext, companyId: string) {
    const isOwner = await this.hasCompanyOwnerRole(companyId, actor.actorId);
    if (!isOwner) await this.requireEmployee(actor, companyId);
    const scopes = await this.ops.resolveReadableScopes(actor.actorId, PERM_FUEL_READ, companyId);
    if (scopes === null)
      throw new ForbiddenError(ERR.SCOPE_DENIED, 'no fuel read permission in this company');
    return (
      (await this.prisma.companyFuelSettings.findUnique({ where: { companyId } })) ?? {
        companyId,
        directIssueEnabled: false,
        totalizerToleranceLitres: null,
        adjustmentAutoApproveBelowLitres: null,
        consumptionHourFallbackEnabled: false,
        lowStockEmailEnabled: false,
        ackWaiverEnabled: false,
        version: 0,
      }
    );
  }

  /**
   * Lists only ACTIVE sites covered by the caller's PERM_FUEL_READ scope
   * (companyWide, siteIds, projectIds, or headOfficeIds). Prevents fuel
   * pickers on mobile/web from displaying sites where fuel endpoints would 403.
   */
  async listSites(
    actor: ActorContext,
    companyId: string,
    query: { q?: string },
  ) {
    await this.requireEmployee(actor, companyId);
    const scopes = await this.ops.resolveReadableScopes(actor.actorId, PERM_FUEL_READ, companyId);
    if (scopes === null) {
      throw new ForbiddenError(ERR.SCOPE_DENIED, 'no fuel read permission in this company');
    }

    const andFilters: Array<Record<string, unknown>> = [];
    if (!scopes.companyWide) {
      const scopeOr: Array<Record<string, unknown>> = [];
      if (scopes.siteIds.length > 0) scopeOr.push({ id: { in: scopes.siteIds } });
      if (scopes.projectIds.length > 0) scopeOr.push({ projectId: { in: scopes.projectIds } });
      if (scopes.headOfficeIds.length > 0) {
        scopeOr.push({ project: { headOfficeId: { in: scopes.headOfficeIds } } });
      }
      if (scopeOr.length === 0) return { items: [] };
      andFilters.push({ OR: scopeOr });
    }

    const search = query.q?.trim();
    if (search) {
      andFilters.push({
        OR: [
          { name: { contains: search, mode: 'insensitive' } },
          { code: { contains: search, mode: 'insensitive' } },
        ],
      });
    }

    const rows = await this.prisma.site.findMany({
      where: {
        companyId,
        status: 'ACTIVE',
        ...(andFilters.length > 0 ? { AND: andFilters } : {}),
      } as never,
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        code: true,
        name: true,
        status: true,
        projectId: true,
        project: {
          select: { id: true, code: true, name: true, headOfficeId: true },
        },
      },
    });

    return {
      items: rows.map((s) => ({
        id: s.id,
        code: s.code,
        name: s.name,
        status: s.status,
        projectId: s.projectId,
        projectCode: s.project.code,
        projectName: s.project.name,
      })),
    };
  }

  /**
   * Lightweight recipient/operator picker for fuel dispensing & requests.
   * Requires PERM_FUEL_READ (never EMPLOYEE_READ) and returns only minimal
   * non-sensitive picker fields scoped to the caller's readable fuel scope.
   */
  async listRecipients(
    actor: ActorContext,
    companyId: string,
    query: {
      siteId?: string;
      q?: string;
      limit?: number;
      cursor?: string;
    },
  ) {
    await this.requireEmployee(actor, companyId);
    const scopes = await this.ops.resolveReadableScopes(actor.actorId, PERM_FUEL_READ, companyId);
    if (scopes === null) {
      throw new ForbiddenError(ERR.SCOPE_DENIED, 'no fuel read permission in this company');
    }

    const limit = Math.min(Math.max(query.limit ?? 50, 1), 100);
    const siteId = query.siteId;
    let membershipFilter: Record<string, unknown> | undefined;

    if (siteId !== undefined) {
      const site = await this.prisma.site.findFirst({
        where: { id: siteId, companyId },
        select: { id: true, projectId: true, project: { select: { headOfficeId: true } } },
      });
      if (site === null) {
        throw new AppError(404, ERR.SCOPE_DENIED, 'site not found');
      }
      const headOfficeId = site.project?.headOfficeId ?? null;
      const covered =
        scopes.companyWide ||
        scopes.siteIds.includes(site.id) ||
        (site.projectId !== null && scopes.projectIds.includes(site.projectId)) ||
        (headOfficeId !== null && scopes.headOfficeIds.includes(headOfficeId));
      if (!covered) {
        throw new ForbiddenError(
          ERR.SCOPE_DENIED,
          'fuel recipient list for this site is outside your readable scope',
        );
      }
      membershipFilter = {
        some: { endedAt: null, department: { siteId: site.id } },
      };
    } else if (!scopes.companyWide) {
      const scopeOr: Array<Record<string, unknown>> = [];
      if (scopes.siteIds.length > 0) scopeOr.push({ siteId: { in: scopes.siteIds } });
      if (scopes.projectIds.length > 0) {
        scopeOr.push({ projectId: { in: scopes.projectIds } });
        scopeOr.push({ site: { projectId: { in: scopes.projectIds } } });
      }
      if (scopes.headOfficeIds.length > 0) {
        scopeOr.push({ baseHeadOfficeId: { in: scopes.headOfficeIds } });
      }
      if (scopeOr.length === 0) {
        throw new ForbiddenError(
          ERR.SCOPE_DENIED,
          'no site, project, or head-office fuel read scope assigned',
        );
      }
      membershipFilter = {
        some: { endedAt: null, department: { OR: scopeOr } },
      };
    }

    const search = query.q?.trim();
    const where: Record<string, unknown> = {
      companyId,
      status: 'ACTIVE',
      ...(membershipFilter !== undefined ? { memberships: membershipFilter } : {}),
      ...(search
        ? {
            OR: [
              { displayName: { contains: search, mode: 'insensitive' } },
              { employeeCode: { contains: search, mode: 'insensitive' } },
              { designation: { contains: search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const rows = await this.prisma.employee.findMany({
      where: where as never,
      orderBy: [{ displayName: 'asc' }, { id: 'asc' }],
      take: limit + 1,
      ...(query.cursor !== undefined ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      select: {
        id: true,
        employeeCode: true,
        displayName: true,
        designation: true,
        machineOperatorProfile: {
          select: { eligibility: true },
        },
        memberships: {
          where: { endedAt: null },
          orderBy: [{ isPrimary: 'desc' }, { startedAt: 'desc' }],
          take: 1,
          select: {
            department: {
              select: { id: true, name: true },
            },
          },
        },
      },
    });

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const suspendedIds = new Set<string>();
    if (siteId !== undefined && page.length > 0) {
      const suspensions = await this.prisma.machineOperatorSiteSuspension.findMany({
        where: {
          companyId,
          siteId,
          status: 'OPEN',
          employeeId: { in: page.map((e) => e.id) },
        },
        select: { employeeId: true },
      });
      for (const s of suspensions) suspendedIds.add(s.employeeId);
    }

    return {
      items: page.map((e) => {
        const primaryDept = e.memberships[0]?.department ?? null;
        return {
          id: e.id,
          employeeCode: e.employeeCode,
          displayName: e.displayName,
          designation: e.designation,
          departmentId: primaryDept?.id ?? null,
          departmentName: primaryDept?.name ?? null,
          isActiveOperator: e.machineOperatorProfile?.eligibility === 'ACTIVE',
          isSiteSuspended: suspendedIds.has(e.id),
        };
      }),
      nextCursor: hasMore ? (page[page.length - 1]?.id ?? null) : null,
    };
  }

  async updateCompanySettings(
    actor: ActorContext,
    companyId: string,
    patch: {
      directIssueEnabled?: boolean;
      consumptionHourFallbackEnabled?: boolean;
      ackWaiverEnabled?: boolean;
      totalizerToleranceLitres?: number | null;
      adjustmentAutoApproveBelowLitres?: number | null;
      lowStockEmailEnabled?: boolean;
      expectedVersion: number;
      idempotencyKey?: string;
    },
  ) {
    const isOwner = await this.hasCompanyOwnerRole(companyId, actor.actorId);
    if (!isOwner) await this.requireEmployee(actor, companyId);
    const scopes = await this.ops.resolveReadableScopes(actor.actorId, PERM_FUEL_MANAGE, companyId);
    if (!scopes?.companyWide && !isOwner) {
      throw new ForbiddenError(
        ERR.SCOPE_DENIED,
        'fuel settings are company-wide and require company-wide Admin or Owner authority',
      );
    }
    // Non-owners with company-wide manage scope must also hold RULES_CONFIGURE
    // at an active machinery department.
    if (!isOwner) {
      const depts = await this.prisma.department.findMany({
        where: { companyId, category: 'MACHINERY', status: 'ACTIVE' },
        select: { id: true },
      });
      const effective = await this.ops.departmentsWhereOperationEffective(
        actor,
        companyId,
        OP_FUEL_RULES_CONFIGURE,
        depts.map((d) => d.id),
      );
      if (effective.size === 0) {
        throw new ForbiddenError(
          'OPERATION_NOT_ASSIGNED',
          `operation ${OP_FUEL_RULES_CONFIGURE} is not assigned at any machinery department`,
        );
      }
    }
    const autoBelow =
      patch.adjustmentAutoApproveBelowLitres === null
        ? null
        : patch.adjustmentAutoApproveBelowLitres !== undefined
          ? litre(patch.adjustmentAutoApproveBelowLitres, 'adjustmentAutoApproveBelowLitres', {
              allowZero: true,
            })
          : undefined;
    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.companyFuelSettings.findUnique({ where: { companyId } });
      if ((existing?.version ?? 0) !== patch.expectedVersion) {
        throw new AppError(409, ERR.VERSION_CONFLICT, 'the settings changed — reload and retry');
      }
      const data: Record<string, unknown> = {
        version: { increment: 1 },
        updatedByPrincipalId: actor.actorId,
      };
      const totalizerTolerance =
        patch.totalizerToleranceLitres === null
          ? null
          : patch.totalizerToleranceLitres !== undefined
            ? litre(patch.totalizerToleranceLitres, 'totalizerToleranceLitres', { allowZero: true })
            : undefined;
      if (autoBelow !== undefined) data.adjustmentAutoApproveBelowLitres = autoBelow;
      if (patch.directIssueEnabled !== undefined)
        data.directIssueEnabled = patch.directIssueEnabled;
      if (totalizerTolerance !== undefined) data.totalizerToleranceLitres = totalizerTolerance;
      if (patch.lowStockEmailEnabled !== undefined)
        data.lowStockEmailEnabled = patch.lowStockEmailEnabled;
      if (patch.consumptionHourFallbackEnabled !== undefined)
        data.consumptionHourFallbackEnabled = patch.consumptionHourFallbackEnabled;
      if (patch.ackWaiverEnabled !== undefined) data.ackWaiverEnabled = patch.ackWaiverEnabled;
      let row;
      if (existing === null) {
        try {
          row = await tx.companyFuelSettings.create({
            data: {
              company: { connect: { id: companyId } },
              directIssueEnabled: patch.directIssueEnabled ?? false,
              totalizerToleranceLitres: (totalizerTolerance ?? null) as never,
              adjustmentAutoApproveBelowLitres: (autoBelow ?? null) as never,
              lowStockEmailEnabled: patch.lowStockEmailEnabled ?? false,
              consumptionHourFallbackEnabled: patch.consumptionHourFallbackEnabled ?? false,
              ackWaiverEnabled: patch.ackWaiverEnabled ?? false,
              version: 1,
              updatedByPrincipalId: actor.actorId,
            },
          });
        } catch (err) {
          if ((err as { code?: string })?.code === 'P2002') {
            throw new AppError(409, ERR.VERSION_CONFLICT, 'the settings changed — reload and retry');
          }
          throw err;
        }
      } else {
        const res = await tx.companyFuelSettings.updateMany({
          where: { companyId, version: patch.expectedVersion },
          data: data as never,
        });
        if (res.count !== 1) {
          throw new AppError(409, ERR.VERSION_CONFLICT, 'the settings changed — reload and retry');
        }
        row = await tx.companyFuelSettings.findUniqueOrThrow({ where: { companyId } });
      }
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_FUEL_SETTINGS_UPDATED',
          entityType: 'COMPANY_FUEL_SETTINGS',
          entityId: row.id,
          metadata: {
            adjustmentAutoApproveBelowLitres:
              autoBelow === undefined
                ? 'unchanged'
                : autoBelow === null
                  ? null
                  : autoBelow.toFixed(3),
            directIssueEnabled: patch.directIssueEnabled ?? 'unchanged',
            totalizerToleranceLitres:
              totalizerTolerance === undefined
                ? 'unchanged'
                : totalizerTolerance === null
                  ? null
                  : totalizerTolerance.toFixed(3),
            lowStockEmailEnabled: patch.lowStockEmailEnabled ?? 'unchanged',
            consumptionHourFallbackEnabled: patch.consumptionHourFallbackEnabled ?? 'unchanged',
            ackWaiverEnabled: patch.ackWaiverEnabled ?? 'unchanged',
          },
        }) as never,
      });
      return row;
    }, TX_OPTS);
  }

  // ==================================================================
  // CONSISTENCY VERIFICATION — the actual cached-balance protection beyond
  //  the CHECK constraint. Recomputes the ledger projection independently
  //  and walks the balance-after chain; exposed for tests and operations.
  // ==================================================================

  async verifyConsistency(
    companyId: string,
    storageId: string,
  ): Promise<{
    consistent: boolean;
    cachedBalanceLitres: string;
    ledgerSumLitres: string;
    lastBalanceAfterLitres: string | null;
    chainBrokenAt: number | null;
    entries: number;
  }> {
    const storage = await this.prisma.machineFuelStorage.findFirst({
      where: { id: storageId, companyId },
    });
    if (storage === null) throw new AppError(404, ERR.STORAGE_NOT_FOUND, 'fuel storage not found');
    const entries = await this.prisma.machineFuelLedgerEntry.findMany({
      where: { companyId, storageId },
      orderBy: { postingSeq: 'asc' },
      select: {
        postingSeq: true,
        quantityInLitres: true,
        quantityOutLitres: true,
        balanceAfterLitres: true,
      },
    });
    let sum = new Decimal(0);
    let chainBrokenAt: number | null = null;
    for (const e of entries) {
      sum = sum.plus(dec(e.quantityInLitres)).minus(dec(e.quantityOutLitres));
      if (!dec(e.balanceAfterLitres).eq(sum) && chainBrokenAt === null) {
        chainBrokenAt = e.postingSeq;
      }
    }
    const lastEntry = entries.length > 0 ? entries[entries.length - 1] : undefined;
    const last = lastEntry !== undefined ? dec(lastEntry.balanceAfterLitres) : null;
    const cached = dec(storage.postedBalanceLitres);
    const consistent =
      chainBrokenAt === null &&
      sum.eq(cached) &&
      (last === null ? cached.isZero() && entries.length === 0 : last.eq(cached));
    return {
      consistent,
      cachedBalanceLitres: cached.toFixed(3),
      ledgerSumLitres: sum.toFixed(3),
      lastBalanceAfterLitres: last?.toFixed(3) ?? null,
      chainBrokenAt,
      entries: entries.length,
    };
  }

  // ==================================================================
  // F2 — shared helpers
  // ==================================================================

  /** Physical guard for reversal of machine-side movements (F2): a reversal
   *  asserts "the recorded physical event never happened". An issue becomes
   *  irreversible the moment a recipient CONFIRMS the fill physically
   *  entered the machine (reversing would fabricate stock), is DISPUTED
   *  (resolve the dispute first — its resolution may itself be a reversal),
   *  or was WAIVED (a recorder attested the dispense). Returns are
   *  reversible while POSTED — "the return was recorded erroneously". */
  private async assertReversalPhysicalGuard(
    tx: Tx,
    companyId: string,
    target: { entryType: string; issueId: string | null; returnId: string | null },
  ): Promise<void> {
    if (target.entryType === 'ISSUE_MACHINE') {
      const issue =
        target.issueId === null
          ? null
          : await tx.machineFuelIssue.findFirst({ where: { id: target.issueId, companyId } });
      if (issue?.status !== 'POSTED' || issue.acknowledgement !== 'PENDING') {
        throw new AppError(
          422,
          ERR2.ISSUE_NOT_REVERSIBLE,
          issue?.acknowledgement === 'CONFIRMED'
            ? 'this fill was confirmed received into the machine — stock is not restored through reversal; the physical path is a measured machine return'
            : issue?.acknowledgement === 'DISPUTED'
              ? 'this fill is under dispute — resolve the dispute first'
              : issue?.acknowledgement === 'WAIVED'
                ? 'this fill was witnessed and waived — reversal would fabricate stock'
                : 'issue is not in a reversible state',
        );
      }
    } else if (
      target.entryType === 'RETURN_FROM_MACHINE' ||
      target.entryType === 'RETURN_TO_SUPPLIER'
    ) {
      const ret =
        target.returnId === null
          ? null
          : await tx.machineFuelReturn.findFirst({ where: { id: target.returnId, companyId } });
      if (ret?.status !== 'POSTED') {
        throw new AppError(
          422,
          ERR2.ISSUE_NOT_REVERSIBLE,
          'the return is not in a reversible state',
        );
      }
    }
  }

  /** Decrement a request's posted-issue total after an issue reversal and
   *  recompute its lifecycle status from the remaining totals — all inside
   *  the caller's transaction/locks. */
  private async decrementRequestIssued(
    tx: Tx,
    companyId: string,
    requestId: string,
    quantity: Decimal,
  ): Promise<void> {
    const request = await this.lockRequest(tx, companyId, requestId);
    const newIssued = dec(request.issuedQuantityLitres).minus(quantity);
    if (newIssued.isNegative()) {
      throw new Error('request issued-total invariant violated on reversal');
    }
    let status = request.status;
    if (
      status === 'FULFILLED' ||
      status === 'PARTIALLY_ISSUED' ||
      status === 'APPROVED' ||
      status === 'PARTIALLY_APPROVED'
    ) {
      const approved = dec(request.approvedQuantityLitres ?? 0);
      status = newIssued.isZero()
        ? approved.lt(dec(request.requestedQuantityLitres))
          ? 'PARTIALLY_APPROVED'
          : 'APPROVED'
        : newIssued.lt(approved)
          ? 'PARTIALLY_ISSUED'
          : 'FULFILLED';
    }
    await tx.machineFuelRequest.updateMany({
      where: { id: requestId, companyId },
      data: {
        issuedQuantityLitres: newIssued as never,
        status,
        version: { increment: 1 },
      },
    });
  }

  private async lockRequest(tx: Tx, companyId: string, requestId: string) {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "MachineFuelRequest"
      WHERE "id" = ${requestId}::uuid AND "companyId" = ${companyId}::uuid
      FOR UPDATE`;
    if (rows.length === 0) {
      throw new AppError(404, ERR2.REQUEST_NOT_FOUND, 'fuel request not found');
    }
    const r = await tx.machineFuelRequest.findFirst({ where: { id: requestId, companyId } });
    if (r === null) throw new AppError(404, ERR2.REQUEST_NOT_FOUND, 'fuel request not found');
    return r;
  }

  private async lockIssue(tx: Tx, companyId: string, issueId: string) {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "MachineFuelIssue"
      WHERE "id" = ${issueId}::uuid AND "companyId" = ${companyId}::uuid
      FOR UPDATE`;
    if (rows.length === 0) {
      throw new AppError(404, ERR2.ISSUE_NOT_FOUND, 'fuel issue not found');
    }
    const i = await tx.machineFuelIssue.findFirst({ where: { id: issueId, companyId } });
    if (i === null) throw new AppError(404, ERR2.ISSUE_NOT_FOUND, 'fuel issue not found');
    return i;
  }

  /** Load + validate a diesel-compatible machine and its site coherence with
   *  the storage. A machine serves a site either by registration
   *  (machine.siteId) or by a live allocation placing it at the site —
   *  validated against actual allocation rows, never client claims. */
  private async loadDieselMachineAtStorage(
    tx: Tx,
    companyId: string,
    machineId: string,
    storage: StorageRow,
    dispensedAt?: Date,
  ) {
    const machine = await tx.machine.findFirst({
      where: { id: machineId, companyId },
      select: {
        id: true,
        code: true,
        name: true,
        siteId: true,
        projectId: true,
        departmentId: true,
        energyType: true,
        tankCapacityLitres: true,
        hasHourMeter: true,
        hasOdometer: true,
      },
    });
    if (machine === null) {
      throw new AppError(404, ERR2.MACHINE_NOT_FOUND, 'machine not found in this company');
    }
    const energy = machine.energyType ?? 'NONE';
    if (!(DIESEL_COMPATIBLE_ENERGY_TYPES as readonly string[]).includes(energy)) {
      throw new AppError(
        422,
        ERR2.MACHINE_INCOMPATIBLE,
        `machine ${machine.code} is not diesel-compatible (energyType ${energy}) — correct the machine record before filling`,
      );
    }
    if (machine.siteId !== storage.siteId) {
      const at = dispensedAt ?? new Date();
      const allocation = await tx.machineAllocation.findFirst({
        where: {
          companyId,
          machineId,
          siteId: storage.siteId,
          status: { in: ['RESERVED', 'HANDED_OVER', 'IN_USE'] },
          reservedStartAt: { lte: at },
          effectiveEndAt: { gte: at },
        },
        select: { id: true },
      });
      if (allocation === null) {
        throw new AppError(
          422,
          ERR2.MACHINE_SITE_MISMATCH,
          `machine ${machine.code} is registered at a different site and has no live allocation placing it at this storage's site`,
        );
      }
    }
    return machine;
  }

  private async loadSettings(companyId: string) {
    return this.prisma.companyFuelSettings.findUnique({ where: { companyId } });
  }

  /** Validate a fill level observation object. Methods: MEASURED_LITRES and
   *  GAUGE_LITRES require exact quantityLitres; VISUAL_PERCENT requires
   *  percentVisual (never stored as litres); UNKNOWN records "not observed". */
  private validateLevel(
    level:
      | {
          method?: string;
          quantityLitres?: unknown;
          percentVisual?: unknown;
          photoDocumentId?: unknown;
          measuredAt?: unknown;
        }
      | undefined,
    field: string,
  ): {
    method: string;
    quantityLitres?: string;
    percentVisual?: number;
    photoDocumentId?: string;
    measuredAt?: string;
  } | null {
    if (level === undefined) return null;
    const method = level.method;
    if (method === 'MEASURED_LITRES' || method === 'GAUGE_LITRES') {
      const q = litre(level.quantityLitres, `${field}.quantityLitres`, { allowZero: true });
      const out: Record<string, unknown> = { method, quantityLitres: q.toFixed(3) };
      if (level.photoDocumentId !== undefined) out.photoDocumentId = level.photoDocumentId;
      if (level.measuredAt !== undefined) out.measuredAt = level.measuredAt;
      return out as never;
    }
    if (method === 'VISUAL_PERCENT') {
      const p = level.percentVisual;
      if (typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 100) {
        throw new AppError(
          422,
          ERR2.LEVEL_INVALID,
          `${field}.percentVisual: 0–100 required for VISUAL_PERCENT`,
        );
      }
      const out: Record<string, unknown> = { method, percentVisual: p };
      if (level.photoDocumentId !== undefined) out.photoDocumentId = level.photoDocumentId;
      if (level.measuredAt !== undefined) out.measuredAt = level.measuredAt;
      return out as never;
    }
    if (method === 'UNKNOWN') {
      return { method };
    }
    throw new AppError(
      422,
      ERR2.LEVEL_INVALID,
      `${field}.method: one of MEASURED_LITRES|GAUGE_LITRES|VISUAL_PERCENT|UNKNOWN required`,
    );
  }

  /** Tank-capacity ceiling: a measured post/pre level exceeding the known
   *  tank capacity is rejected — unsupported capacity claims are data errors,
   *  not advisory warnings. Unknown capacity → no check (documented). */
  private assertTankCapacity(
    machine: { tankCapacityLitres: Prisma.Decimal | null; code: string },
    level: { method: string; quantityLitres?: string } | null,
    field: string,
  ): void {
    if (level === null || machine.tankCapacityLitres === null) return;
    if (level.quantityLitres === undefined) return;
    const cap = dec(machine.tankCapacityLitres);
    if (dec(level.quantityLitres).gt(cap)) {
      throw new AppError(
        422,
        ERR2.TANK_CAPACITY_EXCEEDED,
        `${field}.quantityLitres ${level.quantityLitres} L exceeds machine ${machine.code} tank capacity ${cap.toFixed(2)} L`,
      );
    }
  }

  // ==================================================================
  // F2 — MACHINE DIESEL REQUESTS
  // ==================================================================

  async createRequest(
    actor: ActorContext,
    companyId: string,
    input: {
      storageId: string;
      machineId: string;
      requestedQuantityLitres: number;
      purposeText: string;
      neededByAt?: string;
      allocationId?: string;
      draft?: boolean;
      idempotencyKey?: string;
    },
  ) {
    const storage = await this.loadStorage(companyId, input.storageId);
    await this.assertStorageAuthority(
      actor,
      companyId,
      storage,
      OP_FUEL_REQUEST_CREATE,
      PERM_FUEL_MANAGE,
    );
    const requester = await this.requireEmployee(actor, companyId);
    const qty = litre(input.requestedQuantityLitres, 'requestedQuantityLitres');
    const fp = this.fingerprintPayload('request.create', input);
    return this.prisma.$transaction(async (tx) => {
      const replay = await this.checkReplay(
        tx,
        companyId,
        'request.create',
        input.idempotencyKey,
        fp,
      );
      if (replay !== null) {
        return {
          request: await tx.machineFuelRequest.findFirst({
            where: { id: replay.entityId, companyId },
          }),
          replayed: true,
        };
      }
      const machine = await this.loadDieselMachineAtStorage(
        tx,
        companyId,
        input.machineId,
        storage,
      );
      if (input.allocationId !== undefined) {
        const alloc = await tx.machineAllocation.findFirst({
          where: {
            id: input.allocationId,
            companyId,
            machineId: input.machineId,
            siteId: storage.siteId,
          },
          select: { id: true },
        });
        if (alloc === null) {
          throw new AppError(
            422,
            ERR2.ALLOCATION_INVALID,
            'allocationId does not match this machine at the storage site',
          );
        }
      }
      const { code } = await resolveSequenceCode(tx, companyId, 'MACHINE_FUEL_REQUEST', undefined);
      const submitted = input.draft !== true;
      const request = await tx.machineFuelRequest.create({
        data: {
          companyId,
          siteId: storage.siteId,
          projectId: storage.projectId,
          storageId: storage.id,
          machineId: input.machineId,
          requestCode: code,
          purposeText: input.purposeText,
          neededByAt: input.neededByAt !== undefined ? new Date(input.neededByAt) : null,
          requestedQuantityLitres: qty as never,
          status: submitted ? 'SUBMITTED' : 'DRAFT',
          allocationId: input.allocationId ?? null,
          requesterEmployeeId: requester.id,
          requesterPrincipalId: actor.actorId,
        },
      });
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: submitted ? 'MACHINE_FUEL_REQUEST_SUBMITTED' : 'MACHINE_FUEL_REQUEST_CREATED',
          entityType: 'MACHINE_FUEL_REQUEST',
          entityId: request.id,
          statusAfter: request.status,
          metadata: {
            requestCode: code,
            machineCode: machine.code,
            storageCode: storage.code,
            quantity: qty.toFixed(3),
          },
        }) as never,
      });
      if (submitted) {
        const recipients = await this.fuelRecipients(tx, companyId, storage.id);
        await this.emitOutbox(tx, {
          companyId,
          eventType: EVT_FUEL_REQUEST_SUBMITTED,
          aggregateType: 'MACHINE_FUEL_REQUEST',
          aggregateId: request.id,
          eventKey: `fuel-request:${request.id}:submitted`,
          payload: {
            recipientPrincipalIds: recipients.filter((p) => p !== actor.actorId),
            summary: {
              requestCode: code,
              machineCode: machine.code,
              storageCode: storage.code,
              quantity: qty.toFixed(3),
            },
          },
        });
      }
      await this.recordReceipt(
        tx,
        companyId,
        'request.create',
        input.idempotencyKey,
        fp,
        'REQUEST',
        request.id,
        actor.actorId,
      );
      return { request, replayed: false };
    }, TX_OPTS);
  }

  async updateRequest(
    actor: ActorContext,
    companyId: string,
    requestId: string,
    input: {
      machineId?: string;
      storageId?: string;
      allocationId?: string | null;
      requestedQuantityLitres?: number;
      purposeText?: string;
      neededByAt?: string | null;
      expectedVersion: number;
      idempotencyKey?: string;
    },
  ) {
    const existing = await this.prisma.machineFuelRequest.findFirst({
      where: { id: requestId, companyId },
    });
    if (existing === null)
      throw new AppError(404, ERR2.REQUEST_NOT_FOUND, 'fuel request not found');
    const storage = await this.loadStorage(companyId, existing.storageId);
    await this.assertStorageAuthority(
      actor,
      companyId,
      storage,
      OP_FUEL_REQUEST_UPDATE,
      PERM_FUEL_MANAGE,
    );
    if (existing.requesterPrincipalId !== actor.actorId) {
      throw new ForbiddenError(
        ERR2.REQUESTER_MISMATCH,
        'only the requester may edit a draft request',
      );
    }
    const fp = this.fingerprintPayload('request.update', { requestId, ...input });
    return this.prisma.$transaction(async (tx) => {
      const replay = await this.checkReplay(
        tx,
        companyId,
        'request.update',
        input.idempotencyKey,
        fp,
      );
      if (replay !== null) {
        return {
          request: await tx.machineFuelRequest.findFirst({ where: { id: requestId, companyId } }),
          replayed: true,
        };
      }
      const current = await this.lockRequest(tx, companyId, requestId);
      if (current.status !== 'DRAFT') {
        throw new AppError(
          409,
          ERR2.REQUEST_STATE,
          `only DRAFT requests can be edited (current ${current.status})`,
        );
      }
      const targetStorageId = input.storageId ?? current.storageId;
      const targetStorage =
        targetStorageId === current.storageId
          ? storage
          : await this.loadStorage(companyId, targetStorageId);
      if (targetStorage.siteId !== current.siteId) {
        throw new AppError(
          422,
          ERR.SCOPE_DENIED,
          'the source storage must belong to the request site',
        );
      }
      const targetMachineId = input.machineId ?? current.machineId;
      await this.loadDieselMachineAtStorage(tx, companyId, targetMachineId, targetStorage);
      if (input.allocationId != null) {
        const alloc = await tx.machineAllocation.findFirst({
          where: {
            id: input.allocationId,
            companyId,
            machineId: targetMachineId,
            siteId: targetStorage.siteId,
          },
          select: { id: true },
        });
        if (alloc === null)
          throw new AppError(
            422,
            ERR2.ALLOCATION_INVALID,
            'allocationId does not match this machine at the storage site',
          );
      }
      const moved = await tx.machineFuelRequest.updateMany({
        where: { id: requestId, companyId, version: input.expectedVersion, status: 'DRAFT' },
        data: {
          storageId: targetStorageId,
          machineId: targetMachineId,
          ...(input.allocationId !== undefined ? { allocationId: input.allocationId } : {}),
          ...(input.requestedQuantityLitres !== undefined
            ? {
                requestedQuantityLitres: litre(
                  input.requestedQuantityLitres,
                  'requestedQuantityLitres',
                ) as never,
              }
            : {}),
          ...(input.purposeText !== undefined ? { purposeText: input.purposeText } : {}),
          ...(input.neededByAt !== undefined
            ? { neededByAt: input.neededByAt === null ? null : new Date(input.neededByAt) }
            : {}),
          version: { increment: 1 },
        },
      });
      if (moved.count !== 1) {
        throw new AppError(409, ERR.VERSION_CONFLICT, 'the request changed — reload and retry');
      }
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_FUEL_REQUEST_UPDATED',
          entityType: 'MACHINE_FUEL_REQUEST',
          entityId: requestId,
          metadata: { requestCode: current.requestCode },
        }) as never,
      });
      await this.recordReceipt(
        tx,
        companyId,
        'request.update',
        input.idempotencyKey,
        fp,
        'REQUEST',
        requestId,
        actor.actorId,
      );
      return {
        request: await tx.machineFuelRequest.findFirst({ where: { id: requestId, companyId } }),
        replayed: false,
      };
    }, TX_OPTS);
  }

  async submitRequest(
    actor: ActorContext,
    companyId: string,
    requestId: string,
    input: { expectedVersion: number; idempotencyKey?: string },
  ) {
    const existing = await this.prisma.machineFuelRequest.findFirst({
      where: { id: requestId, companyId },
    });
    if (existing === null)
      throw new AppError(404, ERR2.REQUEST_NOT_FOUND, 'fuel request not found');
    const storage = await this.loadStorage(companyId, existing.storageId);
    await this.assertStorageAuthority(
      actor,
      companyId,
      storage,
      OP_FUEL_REQUEST_SUBMIT,
      PERM_FUEL_MANAGE,
    );
    if (existing.requesterPrincipalId !== actor.actorId) {
      throw new ForbiddenError(
        ERR2.REQUESTER_MISMATCH,
        'only the requester may submit their request',
      );
    }
    const fp = this.fingerprintPayload('request.submit', { requestId, ...input });
    return this.prisma.$transaction(async (tx) => {
      const replay = await this.checkReplay(
        tx,
        companyId,
        'request.submit',
        input.idempotencyKey,
        fp,
      );
      if (replay !== null) {
        return {
          request: await tx.machineFuelRequest.findFirst({ where: { id: requestId, companyId } }),
          replayed: true,
        };
      }
      await this.lockRequest(tx, companyId, requestId);
      const moved = await tx.machineFuelRequest.updateMany({
        where: { id: requestId, companyId, version: input.expectedVersion, status: 'DRAFT' },
        data: { status: 'SUBMITTED', version: { increment: 1 } },
      });
      if (moved.count !== 1) {
        throw new AppError(
          409,
          ERR2.REQUEST_STATE,
          `request is not in DRAFT state (current ${existing.status})`,
        );
      }
      const machine = await tx.machine.findFirst({
        where: { id: existing.machineId, companyId },
        select: { code: true },
      });
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_FUEL_REQUEST_SUBMITTED',
          entityType: 'MACHINE_FUEL_REQUEST',
          entityId: requestId,
          statusBefore: 'DRAFT',
          statusAfter: 'SUBMITTED',
          metadata: { requestCode: existing.requestCode },
        }) as never,
      });
      const recipients = await this.fuelRecipients(tx, companyId, storage.id);
      await this.emitOutbox(tx, {
        companyId,
        eventType: EVT_FUEL_REQUEST_SUBMITTED,
        aggregateType: 'MACHINE_FUEL_REQUEST',
        aggregateId: requestId,
        eventKey: `fuel-request:${requestId}:submitted`,
        payload: {
          recipientPrincipalIds: recipients.filter((p) => p !== actor.actorId),
          summary: {
            requestCode: existing.requestCode,
            machineCode: machine?.code ?? '?',
            storageCode: storage.code,
            quantity: dec(existing.requestedQuantityLitres).toFixed(3),
          },
        },
      });
      await this.recordReceipt(
        tx,
        companyId,
        'request.submit',
        input.idempotencyKey,
        fp,
        'REQUEST',
        requestId,
        actor.actorId,
      );
      return {
        request: await tx.machineFuelRequest.findFirst({ where: { id: requestId, companyId } }),
        replayed: false,
      };
    }, TX_OPTS);
  }

  async decideRequest(
    actor: ActorContext,
    companyId: string,
    requestId: string,
    input: {
      decision: RequestDecision;
      approvedQuantityLitres?: number;
      decisionNote?: string;
      expectedVersion: number;
      idempotencyKey?: string;
    },
  ) {
    const existing = await this.prisma.machineFuelRequest.findFirst({
      where: { id: requestId, companyId },
    });
    if (existing === null)
      throw new AppError(404, ERR2.REQUEST_NOT_FOUND, 'fuel request not found');
    const storage = await this.loadStorage(companyId, existing.storageId);
    // The gate is the SPECIFIC decision operation — approve/partial/reject
    // are separately revocable, and none is leadership-inheritable.
    await this.assertStorageAuthority(
      actor,
      companyId,
      storage,
      REQUEST_DECISION_OPS[input.decision],
      PERM_FUEL_MANAGE,
    );
    if (existing.requesterPrincipalId === actor.actorId) {
      throw new ForbiddenError(
        ERR2.SELF_DECISION_DENIED,
        'the requester cannot decide their own fuel request — an independent decider is required',
      );
    }
    let approved: Decimal | null = null;
    if (input.decision === 'APPROVE') {
      approved = dec(existing.requestedQuantityLitres);
      if (input.approvedQuantityLitres !== undefined) {
        const q = litre(input.approvedQuantityLitres, 'approvedQuantityLitres');
        if (q.gt(approved)) {
          throw new AppError(
            422,
            ERR2.APPROVED_EXCEEDS_REQUESTED,
            'approved quantity cannot exceed the requested quantity',
          );
        }
        if (q.lt(approved)) {
          throw new AppError(
            422,
            ERR2.APPROVED_EXCEEDS_REQUESTED,
            'use PARTIALLY_APPROVE when approving less than the requested quantity',
          );
        }
        approved = q;
      }
    } else if (input.decision === 'PARTIALLY_APPROVE') {
      if (input.approvedQuantityLitres === undefined) {
        throw new AppError(
          422,
          ERR2.APPROVED_EXCEEDS_REQUESTED,
          'PARTIALLY_APPROVE requires approvedQuantityLitres',
        );
      }
      const q = litre(input.approvedQuantityLitres, 'approvedQuantityLitres');
      if (q.gte(dec(existing.requestedQuantityLitres))) {
        throw new AppError(
          422,
          ERR2.APPROVED_EXCEEDS_REQUESTED,
          'a partial approval must be less than the requested quantity — use APPROVE for the full amount',
        );
      }
      approved = q;
    }
    const nextStatus =
      input.decision === 'APPROVE'
        ? 'APPROVED'
        : input.decision === 'PARTIALLY_APPROVE'
          ? 'PARTIALLY_APPROVED'
          : 'REJECTED';
    const fp = this.fingerprintPayload('request.decide', { requestId, ...input });
    return this.prisma.$transaction(async (tx) => {
      const replay = await this.checkReplay(
        tx,
        companyId,
        'request.decide',
        input.idempotencyKey,
        fp,
      );
      if (replay !== null) {
        return {
          request: await tx.machineFuelRequest.findFirst({ where: { id: requestId, companyId } }),
          replayed: true,
        };
      }
      await this.lockRequest(tx, companyId, requestId);
      const machine = await tx.machine.findFirst({
        where: { id: existing.machineId, companyId },
        select: { code: true },
      });
      const moved = await tx.machineFuelRequest.updateMany({
        where: { id: requestId, companyId, version: input.expectedVersion, status: 'SUBMITTED' },
        data: {
          status: nextStatus,
          approvedQuantityLitres: approved as never,
          decidedByPrincipalId: actor.actorId,
          decidedAt: new Date(),
          decisionNote: input.decisionNote ?? null,
          version: { increment: 1 },
        },
      });
      if (moved.count !== 1) {
        throw new AppError(
          409,
          ERR2.REQUEST_STATE,
          `request is not awaiting decision or the version changed (current ${existing.status})`,
        );
      }
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_FUEL_REQUEST_DECIDED',
          entityType: 'MACHINE_FUEL_REQUEST',
          entityId: requestId,
          statusBefore: 'SUBMITTED',
          statusAfter: nextStatus,
          metadata: {
            requestCode: existing.requestCode,
            decision: input.decision,
            approvedQuantityLitres: approved?.toFixed(3) ?? null,
          },
        }) as never,
      });
      await this.emitOutbox(tx, {
        companyId,
        eventType: EVT_FUEL_REQUEST_DECIDED,
        aggregateType: 'MACHINE_FUEL_REQUEST',
        aggregateId: requestId,
        eventKey: `fuel-request:${requestId}:decided:${nextStatus}`,
        payload: {
          recipientPrincipalIds: [existing.requesterPrincipalId].filter((p) => p !== actor.actorId),
          summary: {
            requestCode: existing.requestCode,
            machineCode: machine?.code ?? '?',
            storageCode: storage.code,
            outcome: nextStatus,
            approvedQuantityLitres: approved?.toFixed(3) ?? '',
          },
        },
      });
      await this.recordReceipt(
        tx,
        companyId,
        'request.decide',
        input.idempotencyKey,
        fp,
        'REQUEST',
        requestId,
        actor.actorId,
      );
      const request = await tx.machineFuelRequest.findFirst({
        where: { id: requestId, companyId },
      });
      return {
        request,
        remainingIssuableLitres:
          request !== null && request.approvedQuantityLitres !== null
            ? dec(request.approvedQuantityLitres)
                .minus(dec(request.issuedQuantityLitres))
                .toFixed(3)
            : null,
        replayed: false,
      };
    }, TX_OPTS);
  }

  /** Cancel a request — only before any issue exists. Once issues have been
   *  posted the request can never be "cancelled" (physical movements are
   *  immutable); the remainder path is closeRemainder. */
  async cancelRequest(
    actor: ActorContext,
    companyId: string,
    requestId: string,
    input: { expectedVersion: number; idempotencyKey?: string },
  ) {
    const existing = await this.prisma.machineFuelRequest.findFirst({
      where: { id: requestId, companyId },
    });
    if (existing === null)
      throw new AppError(404, ERR2.REQUEST_NOT_FOUND, 'fuel request not found');
    const storage = await this.loadStorage(companyId, existing.storageId);
    await this.assertStorageAuthority(
      actor,
      companyId,
      storage,
      OP_FUEL_REQUEST_CANCEL,
      PERM_FUEL_MANAGE,
    );
    if (existing.requesterPrincipalId !== actor.actorId) {
      throw new ForbiddenError(
        ERR2.REQUESTER_MISMATCH,
        'only the requester may cancel their request',
      );
    }
    const fp = this.fingerprintPayload('request.cancel', { requestId, ...input });
    return this.prisma.$transaction(async (tx) => {
      const replay = await this.checkReplay(
        tx,
        companyId,
        'request.cancel',
        input.idempotencyKey,
        fp,
      );
      if (replay !== null) {
        return {
          request: await tx.machineFuelRequest.findFirst({ where: { id: requestId, companyId } }),
          replayed: true,
        };
      }
      await this.lockRequest(tx, companyId, requestId);
      const moved = await tx.machineFuelRequest.updateMany({
        where: {
          id: requestId,
          companyId,
          version: input.expectedVersion,
          status: { in: ['DRAFT', 'SUBMITTED', 'APPROVED', 'PARTIALLY_APPROVED'] },
          issuedQuantityLitres: 0,
        },
        data: { status: 'CANCELLED', version: { increment: 1 } },
      });
      if (moved.count !== 1) {
        throw new AppError(
          409,
          ERR2.REQUEST_STATE,
          'a request can be cancelled only while no issue has been posted — use close-remainder for a partially issued request',
        );
      }
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_FUEL_REQUEST_CANCELLED',
          entityType: 'MACHINE_FUEL_REQUEST',
          entityId: requestId,
          statusBefore: existing.status,
          statusAfter: 'CANCELLED',
          metadata: { requestCode: existing.requestCode },
        }) as never,
      });
      const recipients = await this.fuelRecipients(tx, companyId, storage.id);
      await this.emitOutbox(tx, {
        companyId,
        eventType: EVT_FUEL_REQUEST_CANCELLED,
        aggregateType: 'MACHINE_FUEL_REQUEST',
        aggregateId: requestId,
        eventKey: `fuel-request:${requestId}:cancelled`,
        payload: {
          recipientPrincipalIds: recipients.filter((p) => p !== actor.actorId),
          summary: { requestCode: existing.requestCode, storageCode: storage.code },
        },
      });
      await this.recordReceipt(
        tx,
        companyId,
        'request.cancel',
        input.idempotencyKey,
        fp,
        'REQUEST',
        requestId,
        actor.actorId,
      );
      return {
        request: await tx.machineFuelRequest.findFirst({ where: { id: requestId, companyId } }),
        replayed: false,
      };
    }, TX_OPTS);
  }

  /** Explicit remainder closure: the unissued approved balance is
   *  relinquished; posted issues stay posted (physical movements are never
   *  cancelled). Distinct from CANCELLED — the request went through real
   *  fulfilment work. */
  async closeRemainder(
    actor: ActorContext,
    companyId: string,
    requestId: string,
    input: { reasonText?: string; expectedVersion: number; idempotencyKey?: string },
  ) {
    const existing = await this.prisma.machineFuelRequest.findFirst({
      where: { id: requestId, companyId },
    });
    if (existing === null)
      throw new AppError(404, ERR2.REQUEST_NOT_FOUND, 'fuel request not found');
    const storage = await this.loadStorage(companyId, existing.storageId);
    await this.assertStorageAuthority(
      actor,
      companyId,
      storage,
      OP_FUEL_REQUEST_CANCEL,
      PERM_FUEL_MANAGE,
    );
    if (existing.requesterPrincipalId !== actor.actorId) {
      throw new ForbiddenError(
        ERR2.REQUESTER_MISMATCH,
        'only the requester may close the request remainder',
      );
    }
    const fp = this.fingerprintPayload('request.closeRemainder', { requestId, ...input });
    return this.prisma.$transaction(async (tx) => {
      const replay = await this.checkReplay(
        tx,
        companyId,
        'request.closeRemainder',
        input.idempotencyKey,
        fp,
      );
      if (replay !== null) {
        return {
          request: await tx.machineFuelRequest.findFirst({ where: { id: requestId, companyId } }),
          replayed: true,
        };
      }
      await this.lockRequest(tx, companyId, requestId);
      const moved = await tx.machineFuelRequest.updateMany({
        where: {
          id: requestId,
          companyId,
          version: input.expectedVersion,
          status: { in: [...REQUEST_ISSUABLE_STATUSES] },
        },
        data: {
          status: 'CLOSED',
          remainderClosedAt: new Date(),
          remainderClosedById: actor.actorId,
          remainderCloseReason: input.reasonText ?? null,
          version: { increment: 1 },
        },
      });
      if (moved.count !== 1) {
        throw new AppError(
          409,
          ERR2.REQUEST_STATE,
          `remainder closure requires an issuable state (current ${existing.status})`,
        );
      }
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_FUEL_REQUEST_REMAINDER_CLOSED',
          entityType: 'MACHINE_FUEL_REQUEST',
          entityId: requestId,
          statusBefore: existing.status,
          statusAfter: 'CLOSED',
          metadata: {
            requestCode: existing.requestCode,
            issuedQuantityLitres: dec(existing.issuedQuantityLitres).toFixed(3),
            approvedQuantityLitres:
              existing.approvedQuantityLitres === null
                ? null
                : dec(existing.approvedQuantityLitres).toFixed(3),
          },
        }) as never,
      });
      await this.recordReceipt(
        tx,
        companyId,
        'request.closeRemainder',
        input.idempotencyKey,
        fp,
        'REQUEST',
        requestId,
        actor.actorId,
      );
      return {
        request: await tx.machineFuelRequest.findFirst({ where: { id: requestId, companyId } }),
        replayed: false,
      };
    }, TX_OPTS);
  }

  // ==================================================================
  // F2 — DISPENSING (issue + machine fill, one transaction)
  // ==================================================================

  /** Post a fuel issue: stock debit + issue + machine fill + request total
   *  update + audit + outbox + low-stock evaluation, all in ONE transaction.
   *  Approved-request dispensing revalidates the locked request row (status,
   *  machine, site, remaining approved balance). Direct dispensing is gated
   *  on the company policy flag and a mandatory recorded reason. */
  async postIssue(
    actor: ActorContext,
    companyId: string,
    input: {
      storageId: string;
      requestId?: string;
      machineId: string;
      quantityLitres: number;
      dispensedAt: string;
      allocationId?: string;
      recipientEmployeeId?: string;
      recipientNameText?: string;
      operatorEmployeeId?: string;
      hourMeterReading?: number;
      hourMeterPhotoDocumentId?: string;
      odometerReading?: number;
      odometerPhotoDocumentId?: string;
      preFillLevel?: {
        method?: string;
        quantityLitres?: number;
        percentVisual?: number;
        photoDocumentId?: string;
        measuredAt?: string;
      };
      postFillLevel?: {
        method?: string;
        quantityLitres?: number;
        percentVisual?: number;
        photoDocumentId?: string;
        measuredAt?: string;
      };
      fullTankIndicator?: boolean;
      fullTankEvidenceDocumentId?: string;
      pumpReference?: string;
      totalizerOpeningLitres?: number;
      totalizerClosingLitres?: number;
      slipVoucherNumber?: string;
      photoDocumentIds?: string[];
      dispenserPhotoDocumentIds?: string[];
      workLocationText?: string;
      geoLatitude?: number;
      geoLongitude?: number;
      remarks?: string;
      directIssueReason?: string;
      offlineCaptured?: boolean;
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
    const qty = litre(input.quantityLitres, 'quantityLitres');
    const dispensedAt = new Date(input.dispensedAt);
    const fp = this.fingerprintPayload('issue.post', input);
    try {
      const posted = await this.prisma.$transaction(async (tx) => {
        const replay = await this.checkReplay(
          tx,
          companyId,
          'issue.post',
          input.idempotencyKey,
          fp,
        );
        if (replay !== null) {
          return {
            issue: await tx.machineFuelIssue.findFirst({
              where: { id: replay.entityId, companyId },
            }),
            fill: await tx.machineFuelFill.findFirst({
              where: { issueId: replay.entityId, companyId },
            }),
            replayed: true,
          };
        }
        const locked = await this.lockStorage(tx, companyId, input.storageId);
        this.requireActive(locked);
        this.requireInitialized(locked);
        const machine = await this.loadDieselMachineAtStorage(
          tx,
          companyId,
          input.machineId,
          locked,
          dispensedAt,
        );

        // Request linkage — lock + revalidate inside the same transaction so
        // a concurrent issue cannot over-serve the approved balance.
        let request: Awaited<ReturnType<typeof this.lockRequest>> | null = null;
        if (input.requestId !== undefined) {
          request = await this.lockRequest(tx, companyId, input.requestId);
          if (!(REQUEST_ISSUABLE_STATUSES as readonly string[]).includes(request.status)) {
            throw new AppError(
              409,
              ERR2.REQUEST_STATE,
              `request is not issuable (current ${request.status})`,
            );
          }
          if (request.machineId !== input.machineId) {
            throw new AppError(
              422,
              ERR2.REQUEST_STATE,
              'the issue machine does not match the request machine',
            );
          }
          if (request.siteId !== locked.siteId) {
            throw new AppError(
              422,
              ERR.SCOPE_DENIED,
              'the request site does not match the storage site',
            );
          }
          const remaining = dec(request.approvedQuantityLitres ?? 0).minus(
            dec(request.issuedQuantityLitres),
          );
          if (qty.gt(remaining)) {
            throw new AppError(
              422,
              ERR2.REQUEST_BALANCE_EXCEEDED,
              `issue of ${qty.toFixed(3)} L exceeds the request's remaining approved balance ${remaining.toFixed(3)} L`,
            );
          }
        } else {
          const settings = await tx.companyFuelSettings.findUnique({ where: { companyId } });
          if (settings?.directIssueEnabled !== true) {
            throw new ForbiddenError(
              ERR2.DIRECT_ISSUE_DISABLED,
              'direct dispensing without an approved request is disabled for this company',
            );
          }
          if (input.directIssueReason === undefined || input.directIssueReason.trim().length < 10) {
            throw new AppError(
              422,
              ERR2.DIRECT_ISSUE_DISABLED,
              'a direct issue requires a recorded reason (min 10 chars)',
            );
          }
        }

        // Optional allocation binding — must be a real allocation of this
        // machine at this site; never trusted from the client alone.
        if (input.allocationId !== undefined) {
          const alloc = await tx.machineAllocation.findFirst({
            where: {
              id: input.allocationId,
              companyId,
              machineId: input.machineId,
              siteId: locked.siteId,
            },
            select: { id: true },
          });
          if (alloc === null) {
            throw new AppError(
              422,
              ERR2.ALLOCATION_INVALID,
              'allocationId does not match this machine at the storage site',
            );
          }
        }

        // Totalizer cross-check — tolerance comes from company settings
        // (default 0 = exact). Readings claiming more/less than the measured
        // dispense beyond tolerance are rejected, never silently absorbed.
        if (
          input.totalizerOpeningLitres !== undefined ||
          input.totalizerClosingLitres !== undefined
        ) {
          if (
            input.totalizerOpeningLitres === undefined ||
            input.totalizerClosingLitres === undefined
          ) {
            throw new AppError(
              422,
              ERR2.TOTALIZER_MISMATCH,
              'totalizer opening and closing must be provided together',
            );
          }
          const opening = litre(input.totalizerOpeningLitres, 'totalizerOpeningLitres', {
            allowZero: true,
          });
          const closing = litre(input.totalizerClosingLitres, 'totalizerClosingLitres', {
            allowZero: true,
          });
          if (closing.lt(opening)) {
            throw new AppError(422, ERR2.TOTALIZER_MISMATCH, 'totalizer closing is below opening');
          }
          const settings = await tx.companyFuelSettings.findUnique({ where: { companyId } });
          const tolerance = dec(settings?.totalizerToleranceLitres ?? 0);
          const delta = closing.minus(opening).minus(qty).abs();
          if (delta.gt(tolerance)) {
            throw new AppError(
              422,
              ERR2.TOTALIZER_MISMATCH,
              `totalizer delta ${closing.minus(opening).toFixed(3)} L differs from the dispensed ${qty.toFixed(3)} L by ${delta.toFixed(3)} L (tolerance ${tolerance.toFixed(3)} L)`,
            );
          }
        }

        // Level observations — measured/gauge litres vs visual percent vs
        // unknown are stored distinctly; a visual estimate is never coerced
        // into a litre figure.
        const preFill = this.validateLevel(input.preFillLevel, 'preFillLevel');
        const postFill = this.validateLevel(input.postFillLevel, 'postFillLevel');
        this.assertTankCapacity(machine, preFill, 'preFillLevel');
        this.assertTankCapacity(machine, postFill, 'postFillLevel');
        if (input.fullTankIndicator === true && input.fullTankEvidenceDocumentId === undefined) {
          throw new AppError(
            422,
            ERR2.LEVEL_INVALID,
            'a full-tank claim requires evidence (fullTankEvidenceDocumentId)',
          );
        }

        // Meter readings — only when the machine actually has the meter, and
        // monotonic against the machine's own fill history (a regression is
        // a data error, not a resettable fact).
        if (input.hourMeterReading !== undefined) {
          if (machine.hasHourMeter === false) {
            throw new AppError(
              422,
              'MACHINE_FUEL_METER_INVALID',
              `machine ${machine.code} has no hour meter`,
            );
          }
          const last = await tx.machineFuelFill.findFirst({
            where: { companyId, machineId: input.machineId, hourMeterReading: { not: null } },
            orderBy: { dispensedAt: 'desc' },
            select: { hourMeterReading: true },
          });
          if (
            last?.hourMeterReading != null &&
            dec(input.hourMeterReading).lt(dec(last.hourMeterReading))
          ) {
            throw new AppError(
              422,
              'MACHINE_FUEL_METER_INVALID',
              `hour-meter reading regresses below the last recorded ${dec(last.hourMeterReading).toFixed(2)}`,
            );
          }
        }
        if (input.odometerReading !== undefined) {
          if (machine.hasOdometer === false) {
            throw new AppError(
              422,
              'MACHINE_FUEL_METER_INVALID',
              `machine ${machine.code} has no odometer`,
            );
          }
          const last = await tx.machineFuelFill.findFirst({
            where: { companyId, machineId: input.machineId, odometerReading: { not: null } },
            orderBy: { dispensedAt: 'desc' },
            select: { odometerReading: true },
          });
          if (
            last?.odometerReading != null &&
            dec(input.odometerReading).lt(dec(last.odometerReading))
          ) {
            throw new AppError(
              422,
              'MACHINE_FUEL_METER_INVALID',
              `odometer reading regresses below the last recorded ${dec(last.odometerReading).toFixed(2)}`,
            );
          }
        }

        // Recipient/operator — an employee reference must be a live employee;
        // an operator reference additionally must hold an ACTIVE operator
        // profile and no open site suspension at the fill site. An account-
        // less recipient is recorded by NAME — never impersonated.
        if (input.recipientEmployeeId !== undefined) {
          await this.assertActiveEmployee(
            tx,
            companyId,
            input.recipientEmployeeId,
            'recipientEmployeeId',
          );
        }
        if (input.operatorEmployeeId !== undefined) {
          await this.assertActiveEmployee(
            tx,
            companyId,
            input.operatorEmployeeId,
            'operatorEmployeeId',
          );
          const profile = await tx.machineOperatorProfile.findFirst({
            where: { companyId, employeeId: input.operatorEmployeeId },
            select: { eligibility: true },
          });
          if (profile !== null && profile.eligibility !== 'ACTIVE') {
            throw new AppError(
              422,
              ERR2.EMPLOYEE_INVALID,
              'the referenced operator is not currently machinery-eligible',
            );
          }
          const suspension = await tx.machineOperatorSiteSuspension.findFirst({
            where: {
              companyId,
              employeeId: input.operatorEmployeeId,
              siteId: locked.siteId,
              status: 'OPEN',
            },
            select: { id: true },
          });
          if (suspension !== null) {
            throw new AppError(
              422,
              ERR2.EMPLOYEE_INVALID,
              'the referenced operator is suspended at this site',
            );
          }
        }
        if (input.recipientEmployeeId === undefined && input.recipientNameText === undefined) {
          throw new AppError(
            422,
            ERR2.EMPLOYEE_INVALID,
            'a recipient is required — recipientEmployeeId or recipientNameText',
          );
        }

        // Evidence documents — same scope-cover validation as F1.
        const chain = {
          id: locked.siteId,
          projectId: locked.projectId,
          headOfficeId: await this.headOfficeOf(companyId, locked.projectId),
        };
        const docIds = [
          ...(input.hourMeterPhotoDocumentId !== undefined ? [input.hourMeterPhotoDocumentId] : []),
          ...(input.odometerPhotoDocumentId !== undefined ? [input.odometerPhotoDocumentId] : []),
          ...(preFill?.photoDocumentId !== undefined ? [preFill.photoDocumentId] : []),
          ...(postFill?.photoDocumentId !== undefined ? [postFill.photoDocumentId] : []),
          ...(input.fullTankEvidenceDocumentId !== undefined
            ? [input.fullTankEvidenceDocumentId]
            : []),
          ...(input.photoDocumentIds ?? []),
          ...(input.dispenserPhotoDocumentIds ?? []),
        ];
        await this.validateDocuments(tx, companyId, chain, docIds);

        // Create the issue row FIRST — the ledger FKs to it, so the entry
        // can only reference an existing issue inside the same transaction;
        // the issue's ledgerEntryId is back-linked right after posting.
        const { code: issueCode } = await resolveSequenceCode(
          tx,
          companyId,
          'MACHINE_FUEL_ISSUE',
          undefined,
        );
        const issue = await tx.machineFuelIssue.create({
          data: {
            companyId,
            storageId: locked.id,
            projectId: locked.projectId,
            siteId: locked.siteId,
            requestId: input.requestId ?? null,
            machineId: input.machineId,
            issueCode,
            voucherNumber: issueCode,
            quantityLitres: qty as never,
            dispensedAt,
            pumpReference: input.pumpReference ?? null,
            totalizerOpeningLitres:
              input.totalizerOpeningLitres !== undefined
                ? (litre(input.totalizerOpeningLitres, 'totalizerOpeningLitres', {
                    allowZero: true,
                  }) as never)
                : null,
            totalizerClosingLitres:
              input.totalizerClosingLitres !== undefined
                ? (litre(input.totalizerClosingLitres, 'totalizerClosingLitres', {
                    allowZero: true,
                  }) as never)
                : null,
            directIssueReason:
              input.requestId !== undefined ? null : (input.directIssueReason ?? null),
            slipVoucherNumber: input.slipVoucherNumber ?? null,
            actorPrincipalId: actor.actorId,
          },
        });
        const { entry, newBalance } = await this.postEntry(tx, {
          storage: locked,
          entryType: 'ISSUE_MACHINE',
          quantityIn: new Decimal(0),
          quantityOut: qty,
          effectiveAt: dispensedAt,
          actorPrincipalId: actor.actorId,
          machineId: input.machineId,
          requestId: input.requestId,
          issueId: issue.id,
          reasonText: input.requestId !== undefined ? null : (input.directIssueReason ?? null),
          evidenceDocumentIds: docIds,
          metaJson: {
            pumpReference: input.pumpReference ?? null,
            slipVoucherNumber: input.slipVoucherNumber ?? null,
          },
        });
        await tx.machineFuelIssue.updateMany({
          where: { id: issue.id, companyId },
          data: { ledgerEntryId: entry.id },
        });
        issue.ledgerEntryId = entry.id;
        const fill = await tx.machineFuelFill.create({
          data: {
            companyId,
            machineId: input.machineId,
            issueId: issue.id,
            storageId: locked.id,
            projectId: locked.projectId,
            siteId: locked.siteId,
            requestId: input.requestId ?? null,
            allocationId: input.allocationId ?? request?.allocationId ?? null,
            quantityLitres: qty as never,
            dispensedAt,
            recipientEmployeeId: input.recipientEmployeeId ?? null,
            recipientNameText: input.recipientNameText ?? null,
            operatorEmployeeId: input.operatorEmployeeId ?? null,
            hourMeterReading:
              input.hourMeterReading !== undefined ? (dec(input.hourMeterReading) as never) : null,
            hourMeterPhotoDocumentId: input.hourMeterPhotoDocumentId ?? null,
            odometerReading:
              input.odometerReading !== undefined ? (dec(input.odometerReading) as never) : null,
            odometerPhotoDocumentId: input.odometerPhotoDocumentId ?? null,
            preFillLevelJson: (preFill ?? null) as never,
            postFillLevelJson: (postFill ?? null) as never,
            fullTankIndicator: input.fullTankIndicator ?? false,
            fullTankEvidenceDocumentId: input.fullTankEvidenceDocumentId ?? null,
            photoDocumentIds: input.photoDocumentIds ?? [],
            dispenserPhotoDocumentIds: input.dispenserPhotoDocumentIds ?? [],
            workLocationText: input.workLocationText ?? null,
            geoLatitude: input.geoLatitude !== undefined ? (dec(input.geoLatitude) as never) : null,
            geoLongitude:
              input.geoLongitude !== undefined ? (dec(input.geoLongitude) as never) : null,
            remarks: input.remarks ?? null,
            contentHash: createHash('sha256')
              .update(
                stableStringify({
                  issueId: issue.id,
                  machineId: input.machineId,
                  qty: qty.toFixed(3),
                  dispensedAt: dispensedAt.toISOString(),
                  requestId: input.requestId ?? null,
                }),
              )
              .digest('hex'),
          },
        });

        // Measured pre/post levels become queryable observation endpoints
        // (F3) — visual estimates and unknowns are stored on the fill only,
        // never coerced into litre observations.
        for (const [kind, lvl] of [
          ['FILL_PRE', preFill],
          ['FILL_POST', postFill],
        ] as const) {
          if (
            lvl !== null &&
            (lvl.method === 'MEASURED_LITRES' || lvl.method === 'GAUGE_LITRES') &&
            lvl.quantityLitres !== undefined
          ) {
            await tx.machineFuelLevelObservation.create({
              data: {
                companyId,
                machineId: input.machineId,
                projectId: locked.projectId,
                siteId: locked.siteId,
                observedAt: lvl.measuredAt !== undefined ? new Date(lvl.measuredAt) : dispensedAt,
                method: lvl.method,
                quantityLitres: lvl.quantityLitres as never,
                photoDocumentId: lvl.photoDocumentId ?? null,
                sourceKind: kind,
                fillId: fill.id,
                hourMeterReading:
                  input.hourMeterReading !== undefined
                    ? (dec(input.hourMeterReading) as never)
                    : null,
                recordedByPrincipalId: actor.actorId,
              },
            });
          }
        }

        // Request total + status — guarded increment inside the request row
        // lock: issued can never exceed approved even under concurrent issues.
        let fulfilled = false;
        if (request !== null) {
          const approved = dec(request.approvedQuantityLitres ?? 0);
          const newIssued = dec(request.issuedQuantityLitres).plus(qty);
          const nextStatus = newIssued.gte(approved) ? 'FULFILLED' : 'PARTIALLY_ISSUED';
          const moved = await tx.machineFuelRequest.updateMany({
            where: { id: request.id, companyId, status: { in: [...REQUEST_ISSUABLE_STATUSES] } },
            data: {
              issuedQuantityLitres: newIssued as never,
              status: nextStatus,
              version: { increment: 1 },
            },
          });
          if (moved.count !== 1) {
            throw new AppError(
              409,
              ERR2.REQUEST_STATE,
              'the request transitioned concurrently — retry the issue',
            );
          }
          fulfilled = nextStatus === 'FULFILLED';
        }

        await tx.auditLog.create({
          data: auditEntry(actor, {
            companyId,
            action: 'MACHINE_FUEL_ISSUE_POSTED',
            entityType: 'MACHINE_FUEL_ISSUE',
            entityId: issue.id,
            metadata: {
              issueCode,
              machineCode: machine.code,
              storageCode: locked.code,
              quantityLitres: qty.toFixed(3),
              requestId: input.requestId ?? null,
              direct: input.requestId === undefined,
            },
          }) as never,
        });

        const recipients = await this.fuelRecipients(tx, companyId, locked.id);
        const recipientSet = new Set(recipients);
        if (request !== null) recipientSet.add(request.requesterPrincipalId);
        recipientSet.delete(actor.actorId);
        await this.emitOutbox(tx, {
          companyId,
          eventType: EVT_FUEL_ISSUE_POSTED,
          aggregateType: 'MACHINE_FUEL_ISSUE',
          aggregateId: issue.id,
          eventKey: `fuel-issue:${issue.id}:posted`,
          payload: {
            recipientPrincipalIds: [...recipientSet],
            summary: {
              issueCode,
              machineCode: machine.code,
              storageCode: locked.code,
              quantity: qty.toFixed(3),
              requestCode: request?.requestCode ?? '',
            },
          },
        });
        if (fulfilled && request !== null) {
          await this.emitOutbox(tx, {
            companyId,
            eventType: EVT_FUEL_REQUEST_FULFILLED,
            aggregateType: 'MACHINE_FUEL_REQUEST',
            aggregateId: request.id,
            eventKey: `fuel-request:${request.id}:fulfilled`,
            payload: {
              recipientPrincipalIds: [request.requesterPrincipalId, ...recipients].filter(
                (p) => p !== actor.actorId,
              ),
              summary: {
                requestCode: request.requestCode,
                machineCode: machine.code,
                issuedQuantityLitres: dec(request.issuedQuantityLitres).plus(qty).toFixed(3),
              },
            },
          });
        }
        const after = (await tx.machineFuelStorage.findFirst({
          where: { id: locked.id },
        })) as unknown as StorageRow;
        await this.evaluateLowStock(tx, after, newBalance, actor);
        await this.recordReceipt(
          tx,
          companyId,
          'issue.post',
          input.idempotencyKey,
          fp,
          'ISSUE',
          issue.id,
          actor.actorId,
        );
        // Durable recalculation intent — same transaction as the evidence.
        await enqueueFuelRecompute(tx, companyId, input.machineId, dispensedAt);
        return { issue, fill, replayed: false };
      }, TX_OPTS);
      return posted;
    } catch (e) {
      // Offline-captured physical dispensing that cannot post because stock
      // is short: the rejection is permanent for this attempt, the error
      // names the durable reconciliation path. Stock is never invented.
      if (
        e instanceof AppError &&
        e.code === ERR.INSUFFICIENT_STOCK &&
        input.offlineCaptured === true
      ) {
        throw new AppError(
          409,
          ERR2.OFFLINE_SYNC_STOCK_SHORT,
          'physically dispensed fuel cannot be posted — current stock is insufficient. Open a reconciliation case (POST /machinery/fuel/reconciliation-cases) with the exact payload and evidence; resolution is a retry after honest replenishment or a count+adjustment — stock is never invented to permit the sync.',
        );
      }
      // Slip/voucher dedupe — the partial unique index is the race-proof
      // backstop; a concurrent identical slip rolls back cleanly and reports
      // as a domain conflict, never a 500.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        const meta = e.meta;
        const target = Array.isArray(meta?.target)
          ? meta.target.join(',')
          : typeof meta?.target === 'string'
            ? meta.target
            : '';
        // The partial index is hand-authored SQL; the pg driver adapter reports
        // the index name under driverAdapterError.cause.constraint.index, while
        // the classic engine uses meta.target — match every shape.
        const cause = (
          meta?.driverAdapterError as { cause?: { constraint?: { index?: string } } } | undefined
        )?.cause;
        const index = cause?.constraint?.index ?? '';
        if (
          target.includes('slipVoucherNumber') ||
          index.includes('slip_uniq') ||
          e.message.includes('slip_uniq')
        ) {
          throw new AppError(
            409,
            ERR2.DUPLICATE_DISPENSE,
            'a dispense with this slip/voucher number already exists for this machine',
          );
        }
      }
      throw e;
    }
  }

  private async assertActiveEmployee(
    tx: Tx,
    companyId: string,
    employeeId: string,
    field: string,
  ): Promise<void> {
    const emp = await tx.employee.findFirst({
      where: { id: employeeId, companyId, status: 'ACTIVE' },
      select: { id: true },
    });
    if (emp === null) {
      throw new AppError(
        422,
        ERR2.EMPLOYEE_INVALID,
        `${field}: not an active employee of this company`,
      );
    }
  }

  // ==================================================================
  // F2 — RECEIPT ACKNOWLEDGEMENT + DISPUTES
  // ==================================================================

  /** Confirm/dispute physical receipt of a posted fill. This is NOT a stock
   *  approval — it records what the recipient attests entered the machine.
   *  Two authorized paths:
   *   - self: the fill's recipientEmployeeId/operatorEmployeeId resolves to
   *     the caller's own ACTIVE employee record;
   *   - witnessed: an authorized recorder holds RECEIPT_CONFIRM at the
   *     storage's department — for account-less recipients. The recorder is
   *     always the acting principal; impersonation is structurally
   *     impossible (acknowledgedByPrincipalId is server-derived). */
  async acknowledgeIssue(
    actor: ActorContext,
    companyId: string,
    issueId: string,
    input: {
      outcome: 'CONFIRMED' | 'DISPUTED' | 'WAIVED';
      acknowledgedQuantityLitres?: number;
      note?: string;
      evidenceDocumentIds?: string[];
      expectedVersion: number;
      idempotencyKey?: string;
    },
  ) {
    const issue = await this.prisma.machineFuelIssue.findFirst({
      where: { id: issueId, companyId },
    });
    if (issue === null) throw new AppError(404, ERR2.ISSUE_NOT_FOUND, 'fuel issue not found');
    const storage = await this.loadStorage(companyId, issue.storageId);
    const actorEmp = await this.prisma.employee.findFirst({
      where: { companyId, principalId: actor.actorId, status: 'ACTIVE' },
      select: { id: true },
    });
    const fill = await this.prisma.machineFuelFill.findFirst({ where: { issueId, companyId } });
    const isSelf =
      actorEmp !== null &&
      (fill?.recipientEmployeeId === actorEmp.id || fill?.operatorEmployeeId === actorEmp.id);
    if (!isSelf) {
      // Witnessed path — an authorized recorder attesting on behalf of a
      // recipient who cannot sign in themselves.
      await this.assertStorageAuthority(
        actor,
        companyId,
        storage,
        OP_FUEL_RECEIPT_CONFIRM,
        PERM_FUEL_MANAGE,
      );
    } else if (input.outcome === 'WAIVED') {
      throw new ForbiddenError(
        ERR2.ACK_NOT_SELF,
        'a recipient cannot waive their own acknowledgement — only an authorized recorder may',
      );
    }
    if (input.outcome === 'WAIVED') {
      // WAIVED is not recipient confirmation — it is a company-policy-gated
      // witnessed record that the recipient could not sign. All three gates:
      // explicit authority (above), the company waiver policy, and a
      // substantive recorded reason.
      const waiverSettings = await this.prisma.companyFuelSettings.findUnique({
        where: { companyId },
      });
      if (waiverSettings?.ackWaiverEnabled !== true) {
        throw new ForbiddenError(
          ERR2.ACK_WAIVER_DISABLED,
          'acknowledgement waivers are disabled for this company — the recipient or an authorized witness must confirm or dispute instead',
        );
      }
      if (input.note === undefined || input.note.trim().length < 10) {
        throw new AppError(
          422,
          ERR2.ISSUE_ACK_STATE,
          'a waived acknowledgement requires a recorded reason (min 10 chars)',
        );
      }
    }
    const ackQty =
      input.outcome === 'CONFIRMED'
        ? input.acknowledgedQuantityLitres !== undefined
          ? litre(input.acknowledgedQuantityLitres, 'acknowledgedQuantityLitres', {
              allowZero: true,
            })
          : dec(issue.quantityLitres)
        : input.outcome === 'DISPUTED'
          ? input.acknowledgedQuantityLitres !== undefined
            ? litre(input.acknowledgedQuantityLitres, 'acknowledgedQuantityLitres', {
                allowZero: true,
              })
            : null
          : null;
    if (
      input.outcome === 'DISPUTED' &&
      (input.note === undefined || input.note.trim().length < 10)
    ) {
      throw new AppError(
        422,
        ERR2.ISSUE_ACK_STATE,
        'a dispute requires a note explaining the discrepancy (min 10 chars)',
      );
    }
    const fp = this.fingerprintPayload('issue.acknowledge', { issueId, ...input });
    return this.prisma.$transaction(async (tx) => {
      const replay = await this.checkReplay(
        tx,
        companyId,
        'issue.acknowledge',
        input.idempotencyKey,
        fp,
      );
      if (replay !== null) {
        return {
          issue: await tx.machineFuelIssue.findFirst({ where: { id: issueId, companyId } }),
          replayed: true,
        };
      }
      await this.lockIssue(tx, companyId, issueId);
      if (input.evidenceDocumentIds !== undefined && input.evidenceDocumentIds.length > 0) {
        const chain = {
          id: storage.siteId,
          projectId: storage.projectId,
          headOfficeId: await this.headOfficeOf(companyId, storage.projectId),
        };
        await this.validateDocuments(tx, companyId, chain, input.evidenceDocumentIds);
      }
      let disputeId: string | null = null;
      if (input.outcome === 'DISPUTED') {
        disputeId = randomUUID();
        await tx.machineFuelDispute.create({
          data: {
            id: disputeId,
            companyId,
            issueId,
            storageId: issue.storageId,
            machineId: issue.machineId,
            projectId: issue.projectId,
            siteId: issue.siteId,
            issuedQuantityLitres: issue.quantityLitres,
            acknowledgedQuantityLitres: ackQty as never,
            disputeNote: input.note ?? '',
            raisedByPrincipalId: actor.actorId,
            raisedAt: new Date(),
            evidenceDocumentIds: input.evidenceDocumentIds ?? [],
          },
        });
      }
      const moved = await tx.machineFuelIssue.updateMany({
        where: {
          id: issueId,
          companyId,
          version: input.expectedVersion,
          status: 'POSTED',
          acknowledgement: 'PENDING',
        },
        data: {
          acknowledgement: input.outcome,
          acknowledgedQuantityLitres: ackQty as never,
          acknowledgedAt: new Date(),
          acknowledgedByPrincipalId: actor.actorId,
          ackNote: input.note ?? null,
          disputeId,
          version: { increment: 1 },
        },
      });
      if (moved.count !== 1) {
        throw new AppError(
          409,
          ERR2.ISSUE_ACK_STATE,
          `issue is not awaiting acknowledgement (status ${issue.status}, ack ${issue.acknowledgement}) or the version changed`,
        );
      }
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action:
            input.outcome === 'CONFIRMED'
              ? 'MACHINE_FUEL_ISSUE_CONFIRMED'
              : input.outcome === 'DISPUTED'
                ? 'MACHINE_FUEL_ISSUE_DISPUTED'
                : 'MACHINE_FUEL_ISSUE_ACK_WAIVED',
          entityType: 'MACHINE_FUEL_ISSUE',
          entityId: issueId,
          metadata: {
            issueCode: issue.issueCode,
            outcome: input.outcome,
            acknowledgedQuantityLitres: ackQty?.toFixed(3) ?? null,
            self: isSelf,
          },
        }) as never,
      });
      const recipients = await this.fuelRecipients(tx, companyId, issue.storageId);
      const request =
        issue.requestId !== null
          ? await tx.machineFuelRequest.findFirst({
              where: { id: issue.requestId, companyId },
              select: { requesterPrincipalId: true },
            })
          : null;
      const recipientSet = new Set(recipients);
      if (request !== null) recipientSet.add(request.requesterPrincipalId);
      recipientSet.delete(actor.actorId);
      await this.emitOutbox(tx, {
        companyId,
        eventType:
          input.outcome === 'DISPUTED'
            ? EVT_FUEL_ISSUE_DISPUTED
            : input.outcome === 'WAIVED'
              ? EVT_FUEL_ISSUE_ACK_WAIVED
              : EVT_FUEL_ISSUE_CONFIRMED,
        aggregateType: 'MACHINE_FUEL_ISSUE',
        aggregateId: issueId,
        eventKey: `fuel-issue:${issueId}:${input.outcome.toLowerCase()}`,
        payload: {
          recipientPrincipalIds: [...recipientSet],
          summary: {
            issueCode: issue.issueCode,
            outcome: input.outcome,
            issuedQuantityLitres: dec(issue.quantityLitres).toFixed(3),
            acknowledgedQuantityLitres: ackQty?.toFixed(3) ?? '',
          },
        },
      });
      await this.recordReceipt(
        tx,
        companyId,
        'issue.acknowledge',
        input.idempotencyKey,
        fp,
        'ISSUE',
        issueId,
        actor.actorId,
      );
      return {
        issue: await tx.machineFuelIssue.findFirst({ where: { id: issueId, companyId } }),
        replayed: false,
      };
    }, TX_OPTS);
  }

  // ==================================================================
  // F2 — PHYSICAL RETURNS
  // ==================================================================

  /** A measured physical return — machine→store diesel that physically came
   *  back, or storage→supplier return out. Distinct from a reversal (the
   *  recorded event never happened) and from an adjustment (measurement
   *  variance): a return asserts fuel PHYSICALLY MOVED, so it posts a real
   *  in/out movement. */
  async createReturn(
    actor: ActorContext,
    companyId: string,
    input: {
      storageId: string;
      kind: 'MACHINE_RETURN' | 'SUPPLIER_RETURN';
      machineId?: string;
      issueId?: string;
      quantityLitres: number;
      measuredAt: string;
      measurementMethod: string;
      reasonText: string;
      evidenceDocumentIds?: string[];
      maintenanceEpisodeId?: string;
      idempotencyKey?: string;
    },
  ) {
    const storage = await this.loadStorage(companyId, input.storageId);
    await this.assertStorageAuthority(
      actor,
      companyId,
      storage,
      OP_FUEL_RETURN_RECORD,
      PERM_FUEL_MANAGE,
    );
    const qty = litre(input.quantityLitres, 'quantityLitres');
    const measuredAt = new Date(input.measuredAt);
    const fp = this.fingerprintPayload('return.create', input);
    return this.prisma.$transaction(async (tx) => {
      const replay = await this.checkReplay(
        tx,
        companyId,
        'return.create',
        input.idempotencyKey,
        fp,
      );
      if (replay !== null) {
        return {
          returnRow: await tx.machineFuelReturn.findFirst({
            where: { id: replay.entityId, companyId },
          }),
          replayed: true,
        };
      }
      const locked = await this.lockStorage(tx, companyId, input.storageId);
      this.requireActive(locked);
      this.requireInitialized(locked);
      if (input.kind === 'MACHINE_RETURN') {
        if (input.machineId === undefined) {
          throw new AppError(422, ERR2.RETURN_INVALID, 'a machine return requires machineId');
        }
        await this.loadDieselMachineAtStorage(tx, companyId, input.machineId, locked, measuredAt);
      }
      if (input.issueId !== undefined) {
        const issue = await tx.machineFuelIssue.findFirst({
          where: { id: input.issueId, companyId },
        });
        if (
          issue?.status !== 'POSTED' ||
          issue.storageId !== locked.id ||
          (input.machineId !== undefined && issue.machineId !== input.machineId)
        ) {
          throw new AppError(
            422,
            ERR2.RETURN_INVALID,
            'issueId does not match a posted issue from this storage/machine',
          );
        }
      }
      const chain = {
        id: locked.siteId,
        projectId: locked.projectId,
        headOfficeId: await this.headOfficeOf(companyId, locked.projectId),
      };
      await this.validateDocuments(tx, companyId, chain, input.evidenceDocumentIds ?? []);
      // Same ordering as postIssue — the ledger FKs to the return row, so
      // create it first and back-link the entry after posting.
      const isIn = input.kind === 'MACHINE_RETURN';
      const returnRow = await tx.machineFuelReturn.create({
        data: {
          companyId,
          storageId: locked.id,
          projectId: locked.projectId,
          siteId: locked.siteId,
          kind: input.kind,
          machineId: input.machineId ?? null,
          issueId: input.issueId ?? null,
          quantityLitres: qty as never,
          measuredAt,
          measurementMethod: input.measurementMethod,
          reasonText: input.reasonText,
          evidenceDocumentIds: input.evidenceDocumentIds ?? [],
          maintenanceEpisodeId: input.maintenanceEpisodeId ?? null,
          recordedByPrincipalId: actor.actorId,
        },
      });
      const { entry, newBalance } = await this.postEntry(tx, {
        storage: locked,
        entryType: isIn ? 'RETURN_FROM_MACHINE' : 'RETURN_TO_SUPPLIER',
        quantityIn: isIn ? qty : new Decimal(0),
        quantityOut: isIn ? new Decimal(0) : qty,
        effectiveAt: measuredAt,
        actorPrincipalId: actor.actorId,
        machineId: input.machineId,
        returnId: returnRow.id,
        reasonText: input.reasonText,
        evidenceDocumentIds: input.evidenceDocumentIds ?? [],
        metaJson: { measurementMethod: input.measurementMethod, issueId: input.issueId ?? null },
      });
      await tx.machineFuelReturn.updateMany({
        where: { id: returnRow.id, companyId },
        data: { ledgerEntryId: entry.id },
      });
      returnRow.ledgerEntryId = entry.id;
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_FUEL_RETURN_RECORDED',
          entityType: 'MACHINE_FUEL_RETURN',
          entityId: returnRow.id,
          metadata: {
            kind: input.kind,
            storageCode: locked.code,
            quantityLitres: qty.toFixed(3),
            machineId: input.machineId ?? null,
            issueId: input.issueId ?? null,
          },
        }) as never,
      });
      const recipients = await this.fuelRecipients(tx, companyId, locked.id);
      await this.emitOutbox(tx, {
        companyId,
        eventType: EVT_FUEL_RETURN_RECORDED,
        aggregateType: 'MACHINE_FUEL_RETURN',
        aggregateId: returnRow.id,
        eventKey: `fuel-return:${returnRow.id}:recorded`,
        payload: {
          recipientPrincipalIds: recipients.filter((p) => p !== actor.actorId),
          summary: { storageCode: locked.code, kind: input.kind, quantity: qty.toFixed(3) },
        },
      });
      const after = (await tx.machineFuelStorage.findFirst({
        where: { id: locked.id },
      })) as unknown as StorageRow;
      await this.evaluateLowStock(tx, after, newBalance, actor);
      await this.recordReceipt(
        tx,
        companyId,
        'return.create',
        input.idempotencyKey,
        fp,
        'RETURN',
        returnRow.id,
        actor.actorId,
      );
      // Machine returns are measured non-engine removals — durable
      // recalculation intent in the same transaction as the evidence.
      if (input.machineId !== undefined) {
        await enqueueFuelRecompute(tx, companyId, input.machineId, measuredAt);
      }
      return { returnRow, replayed: false };
    }, TX_OPTS);
  }

  // ==================================================================
  // F2 — DISPUTE RESOLUTION
  // ==================================================================

  /** Resolve an OPEN dispute by binding it to a completed control — an
   *  APPROVED adjustment, an APPROVED reversal of the issue's ledger entry,
   *  a POSTED physical return, or an explicit no-stock-movement acceptance.
   *  Resolution is recorded with an explicit outcome; a dispute is never a
   *  dangling flag. */
  async resolveDispute(
    actor: ActorContext,
    companyId: string,
    disputeId: string,
    input: {
      resolution: 'ADJUSTMENT_LINKED' | 'REVERSAL_LINKED' | 'RETURN_LINKED' | 'NO_STOCK_MOVEMENT';
      linkedAdjustmentId?: string;
      linkedReversalId?: string;
      linkedReturnId?: string;
      resolutionNote?: string;
      expectedVersion: number;
      idempotencyKey?: string;
    },
  ) {
    const dispute = await this.prisma.machineFuelDispute.findFirst({
      where: { id: disputeId, companyId },
    });
    if (dispute === null) throw new AppError(404, ERR2.DISPUTE_NOT_FOUND, 'fuel dispute not found');
    const storage = await this.loadStorage(companyId, dispute.storageId);
    await this.assertStorageAuthority(
      actor,
      companyId,
      storage,
      OP_FUEL_VARIANCE_REVIEW,
      PERM_FUEL_MANAGE,
    );
    if (dispute.raisedByPrincipalId === actor.actorId) {
      throw new ForbiddenError(
        ERR2.SELF_DECISION_DENIED,
        'the disputer cannot resolve their own dispute',
      );
    }
    const fp = this.fingerprintPayload('dispute.resolve', { disputeId, ...input });
    return this.prisma.$transaction(async (tx) => {
      const replay = await this.checkReplay(
        tx,
        companyId,
        'dispute.resolve',
        input.idempotencyKey,
        fp,
      );
      if (replay !== null) {
        return {
          dispute: await tx.machineFuelDispute.findFirst({ where: { id: disputeId, companyId } }),
          replayed: true,
        };
      }
      const link: Record<string, string | null> = {
        linkedAdjustmentId: null,
        linkedReversalId: null,
        linkedReturnId: null,
      };
      // Quantity reconciliation — a linked transaction must actually account
      // for the disputed quantities, not merely exist. discrepancy > 0 means
      // the recipient attests LESS arrived than the issue recorded.
      const acknowledged =
        dispute.acknowledgedQuantityLitres === null
          ? null
          : dec(dispute.acknowledgedQuantityLitres);
      const discrepancy =
        acknowledged === null ? null : dec(dispute.issuedQuantityLitres).minus(acknowledged);
      if (input.resolution === 'ADJUSTMENT_LINKED') {
        if (input.linkedAdjustmentId === undefined)
          throw new AppError(422, ERR2.DISPUTE_LINK_INVALID, 'linkedAdjustmentId is required');
        const adj = await tx.machineFuelAdjustment.findFirst({
          where: { id: input.linkedAdjustmentId, companyId },
        });
        if (adj?.storageId !== dispute.storageId || adj.status !== 'APPROVED') {
          throw new AppError(
            422,
            ERR2.DISPUTE_LINK_INVALID,
            'the linked adjustment must be APPROVED and at the dispute storage',
          );
        }
        if (discrepancy !== null && !discrepancy.isZero()) {
          // Short receipt (discrepancy > 0): the stock was over-debited for
          // diesel that never left — the correction is a GAIN of exactly the
          // shortage. Over-receipt is the mirror LOSS. Anything else is an
          // arbitrary adjustment, not a resolution of THIS dispute.
          const wantKind = discrepancy.gt(0) ? 'GAIN' : 'LOSS';
          if (adj.kind !== wantKind || !dec(adj.quantityLitres).eq(discrepancy.abs())) {
            throw new AppError(
              422,
              ERR2.DISPUTE_LINK_INVALID,
              `the linked adjustment must be a ${wantKind} of exactly ${discrepancy.abs().toFixed(3)} L — the disputed discrepancy`,
            );
          }
        }
        link.linkedAdjustmentId = adj.id;
      } else if (input.resolution === 'REVERSAL_LINKED') {
        if (input.linkedReversalId === undefined)
          throw new AppError(422, ERR2.DISPUTE_LINK_INVALID, 'linkedReversalId is required');
        const rev = await tx.machineFuelReversal.findFirst({
          where: { id: input.linkedReversalId, companyId },
        });
        const issue = await tx.machineFuelIssue.findFirst({
          where: { id: dispute.issueId, companyId },
          select: { ledgerEntryId: true },
        });
        if (rev?.status !== 'APPROVED' || rev.targetLedgerEntryId !== issue?.ledgerEntryId) {
          throw new AppError(
            422,
            ERR2.DISPUTE_LINK_INVALID,
            'the linked reversal must be an APPROVED reversal of this issue’s ledger entry',
          );
        }
        link.linkedReversalId = rev.id;
      } else if (input.resolution === 'RETURN_LINKED') {
        if (input.linkedReturnId === undefined)
          throw new AppError(422, ERR2.DISPUTE_LINK_INVALID, 'linkedReturnId is required');
        const ret = await tx.machineFuelReturn.findFirst({
          where: { id: input.linkedReturnId, companyId },
        });
        if (
          ret?.storageId !== dispute.storageId ||
          ret.machineId !== dispute.machineId ||
          ret.status !== 'POSTED'
        ) {
          throw new AppError(
            422,
            ERR2.DISPUTE_LINK_INVALID,
            'the linked return must be a POSTED return at the dispute storage for the disputed machine',
          );
        }
        if (ret.kind !== 'MACHINE_RETURN') {
          throw new AppError(
            422,
            ERR2.DISPUTE_LINK_INVALID,
            'only a MACHINE_RETURN reconciles a receipt dispute — a supplier return never puts diesel back into this machine',
          );
        }
        if (
          discrepancy !== null &&
          (discrepancy.lte(0) || dec(ret.quantityLitres).gt(discrepancy))
        ) {
          throw new AppError(
            422,
            ERR2.DISPUTE_LINK_INVALID,
            `the linked return (${dec(ret.quantityLitres).toFixed(3)} L) must not exceed the disputed shortage (${discrepancy.toFixed(3)} L)`,
          );
        }
        link.linkedReturnId = ret.id;
      } else if (input.resolutionNote === undefined || input.resolutionNote.trim().length < 10) {
        throw new AppError(
          422,
          ERR2.DISPUTE_LINK_INVALID,
          'accepting the discrepancy without a stock movement requires a recorded rationale (min 10 chars)',
        );
      }
      const moved = await tx.machineFuelDispute.updateMany({
        where: { id: disputeId, companyId, version: input.expectedVersion, status: 'OPEN' },
        data: {
          status: 'RESOLVED',
          resolution: input.resolution,
          resolvedByPrincipalId: actor.actorId,
          resolvedAt: new Date(),
          resolutionNote: input.resolutionNote ?? null,
          ...link,
          version: { increment: 1 },
        },
      });
      if (moved.count !== 1) {
        throw new AppError(
          409,
          ERR2.DISPUTE_NOT_OPEN,
          'the dispute is not OPEN or the version changed',
        );
      }
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_FUEL_DISPUTE_RESOLVED',
          entityType: 'MACHINE_FUEL_DISPUTE',
          entityId: disputeId,
          statusBefore: 'OPEN',
          statusAfter: 'RESOLVED',
          metadata: { issueId: dispute.issueId, resolution: input.resolution, ...link },
        }) as never,
      });
      const recipients = await this.fuelRecipients(tx, companyId, dispute.storageId);
      const recipientSet = new Set(recipients);
      recipientSet.add(dispute.raisedByPrincipalId);
      recipientSet.delete(actor.actorId);
      await this.emitOutbox(tx, {
        companyId,
        eventType: EVT_FUEL_DISPUTE_RESOLVED,
        aggregateType: 'MACHINE_FUEL_DISPUTE',
        aggregateId: disputeId,
        eventKey: `fuel-dispute:${disputeId}:resolved`,
        payload: {
          recipientPrincipalIds: [...recipientSet],
          summary: { issueId: dispute.issueId, resolution: input.resolution },
        },
      });
      await this.recordReceipt(
        tx,
        companyId,
        'dispute.resolve',
        input.idempotencyKey,
        fp,
        'DISPUTE',
        disputeId,
        actor.actorId,
      );
      return {
        dispute: await tx.machineFuelDispute.findFirst({ where: { id: disputeId, companyId } }),
        replayed: false,
      };
    }, TX_OPTS);
  }

  // ==================================================================
  // F2 — READS
  // ==================================================================

  /** Request list — `mine` restricts to the caller's own requests; `inbox`
   *  restricts to requests awaiting decision at storages whose departments
   *  the caller can review at (batch-evaluated, never per-row). */
  async listRequests(
    actor: ActorContext,
    companyId: string,
    filter: {
      siteId?: string | undefined;
      storageId?: string | undefined;
      machineId?: string | undefined;
      status?: string | undefined;
      mine?: boolean | undefined;
      inbox?: boolean | undefined;
      cursor?: string | undefined;
      limit?: number | undefined;
    },
  ) {
    await this.requireEmployee(actor, companyId);
    const scopes = await this.ops.resolveReadableScopes(actor.actorId, PERM_FUEL_READ, companyId);
    if (scopes === null)
      throw new ForbiddenError(ERR.SCOPE_DENIED, 'no fuel read permission in this company');
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    const where: Record<string, unknown> = { companyId };
    if (filter.siteId !== undefined) where.siteId = filter.siteId;
    if (filter.storageId !== undefined) where.storageId = filter.storageId;
    if (filter.machineId !== undefined) where.machineId = filter.machineId;
    if (filter.status !== undefined) where.status = filter.status;
    if (filter.inbox === true) {
      where.status = 'SUBMITTED';
      // Self-decision is forbidden, so exclude the caller's own submissions from the review inbox.
      where.requesterPrincipalId = { not: actor.actorId };
    } else if (filter.mine === true) {
      where.requesterPrincipalId = actor.actorId;
    }
    if (!scopes.companyWide && filter.mine !== true) {
      // Scope-covered requests plus the caller's own — a requester always
      // sees what they asked for even outside their current site scope.
      const projectIds = await this.expandProjectIds(companyId, scopes);
      where.AND = [
        {
          OR: [
            { siteId: { in: scopes.siteIds } },
            { projectId: { in: projectIds } },
            ...(filter.inbox === true ? [] : [{ requesterPrincipalId: actor.actorId }]),
          ],
        },
      ];
    }
    const rows = await this.prisma.machineFuelRequest.findMany({
      where: where as never,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(filter.cursor !== undefined ? { cursor: { id: filter.cursor }, skip: 1 } : {}),
    });
    // Intersect with REQUEST_VIEW (or REVIEW for the inbox) — batch-evaluated
    // over the involved departments; own requests always visible outside inbox.
    let visible = rows;
    if (rows.length > 0) {
      const storageIds = [...new Set(rows.map((r) => r.storageId))];
      const storages = await this.prisma.machineFuelStorage.findMany({
        where: { companyId, id: { in: storageIds } },
        select: { id: true, departmentId: true },
      });
      const deptByStorage = new Map(storages.map((s) => [s.id, s.departmentId]));
      const deptIds = [...new Set(storages.map((s) => s.departmentId))];
      const opKey = filter.inbox === true ? OP_FUEL_REQUEST_REVIEW : OP_FUEL_REQUEST_VIEW;
      const effective = await this.ops.departmentsWhereOperationEffective(
        actor,
        companyId,
        opKey,
        deptIds,
      );
      visible = rows.filter(
        (r) =>
          (filter.inbox !== true && r.requesterPrincipalId === actor.actorId) ||
          effective.has(deptByStorage.get(r.storageId) ?? ''),
      );
    }
    const page = visible.slice(0, limit);
    return {
      items: page,
      nextCursor: rows.length > limit ? (rows[limit - 1]?.id ?? null) : null,
    };
  }

  async getRequest(actor: ActorContext, companyId: string, requestId: string) {
    const request = await this.prisma.machineFuelRequest.findFirst({
      where: { id: requestId, companyId },
    });
    if (request === null) throw new AppError(404, ERR2.REQUEST_NOT_FOUND, 'fuel request not found');
    if (request.requesterPrincipalId !== actor.actorId) {
      const storage = await this.loadStorage(companyId, request.storageId);
      await this.assertStorageAuthority(
        actor,
        companyId,
        storage,
        OP_FUEL_REQUEST_VIEW,
        PERM_FUEL_READ,
      );
    } else {
      await this.requireEmployee(actor, companyId);
    }
    const issues = await this.prisma.machineFuelIssue.findMany({
      where: { companyId, requestId },
      orderBy: { dispensedAt: 'asc' },
      select: {
        id: true,
        issueCode: true,
        quantityLitres: true,
        dispensedAt: true,
        status: true,
        acknowledgement: true,
        slipVoucherNumber: true,
      },
    });
    const remaining =
      request.approvedQuantityLitres !== null
        ? dec(request.approvedQuantityLitres).minus(dec(request.issuedQuantityLitres))
        : null;
    return { request, issues, remainingIssuableLitres: remaining?.toFixed(3) ?? null };
  }

  async getIssue(actor: ActorContext, companyId: string, issueId: string) {
    const issue = await this.prisma.machineFuelIssue.findFirst({
      where: { id: issueId, companyId },
    });
    if (issue === null) throw new AppError(404, ERR2.ISSUE_NOT_FOUND, 'fuel issue not found');
    const storage = await this.loadStorage(companyId, issue.storageId);
    await this.assertReadAuthority(actor, companyId, storage);
    const fill = await this.prisma.machineFuelFill.findFirst({ where: { issueId, companyId } });
    const dispute =
      issue.disputeId !== null
        ? await this.prisma.machineFuelDispute.findFirst({
            where: { id: issue.disputeId, companyId },
          })
        : null;
    return { issue, fill, dispute };
  }

  /** Storage dispensing history — the storage-side view of issues. */
  async listStorageIssues(
    actor: ActorContext,
    companyId: string,
    storageId: string,
    filter: {
      machineId?: string | undefined;
      from?: string | undefined;
      to?: string | undefined;
      cursor?: string | undefined;
      limit?: number | undefined;
    },
  ) {
    const storage = await this.loadStorage(companyId, storageId);
    await this.assertReadAuthority(actor, companyId, storage);
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    const where: Record<string, unknown> = { companyId, storageId };
    if (filter.machineId !== undefined) where.machineId = filter.machineId;
    if (filter.from !== undefined || filter.to !== undefined) {
      where.dispensedAt = {
        ...(filter.from !== undefined ? { gte: new Date(filter.from) } : {}),
        ...(filter.to !== undefined ? { lte: new Date(filter.to) } : {}),
      };
    }
    const rows = await this.prisma.machineFuelIssue.findMany({
      where: where as never,
      orderBy: [{ dispensedAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(filter.cursor !== undefined ? { cursor: { id: filter.cursor }, skip: 1 } : {}),
    });
    const page = rows.slice(0, limit);
    return {
      items: page,
      nextCursor: rows.length > limit ? (page[page.length - 1]?.id ?? null) : null,
    };
  }

  async getReturn(actor: ActorContext, companyId: string, returnId: string) {
    const returnRow = await this.prisma.machineFuelReturn.findFirst({
      where: { id: returnId, companyId },
    });
    if (returnRow === null) throw new AppError(404, ERR2.RETURN_NOT_FOUND, 'fuel return not found');
    const storage = await this.loadStorage(companyId, returnRow.storageId);
    await this.assertReadAuthority(actor, companyId, storage);
    const entry =
      returnRow.ledgerEntryId !== null
        ? await this.prisma.machineFuelLedgerEntry.findFirst({
            where: { id: returnRow.ledgerEntryId, companyId },
            select: { id: true, entryCode: true, postingSeq: true },
          })
        : null;
    return { returnRow, ledgerEntry: entry };
  }

  async listStorageReturns(
    actor: ActorContext,
    companyId: string,
    storageId: string,
    filter: {
      kind?: string | undefined;
      machineId?: string | undefined;
      cursor?: string | undefined;
      limit?: number | undefined;
    },
  ) {
    const storage = await this.loadStorage(companyId, storageId);
    await this.assertReadAuthority(actor, companyId, storage);
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    const where: Record<string, unknown> = { companyId, storageId };
    if (filter.kind !== undefined) where.kind = filter.kind;
    if (filter.machineId !== undefined) where.machineId = filter.machineId;
    const rows = await this.prisma.machineFuelReturn.findMany({
      where: where as never,
      orderBy: [{ measuredAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(filter.cursor !== undefined ? { cursor: { id: filter.cursor }, skip: 1 } : {}),
    });
    const page = rows.slice(0, limit);
    return {
      items: page,
      nextCursor: rows.length > limit ? (page[page.length - 1]?.id ?? null) : null,
    };
  }

  /** Machine fill + level history — stock-linked facts about the machine,
   *  gated on ledger-view authority at the issuing storages. */
  async listMachineFills(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    filter: {
      from?: string | undefined;
      to?: string | undefined;
      cursor?: string | undefined;
      limit?: number | undefined;
    },
  ) {
    await this.requireEmployee(actor, companyId);
    const scopes = await this.ops.resolveReadableScopes(actor.actorId, PERM_FUEL_READ, companyId);
    if (scopes === null)
      throw new ForbiddenError(ERR.SCOPE_DENIED, 'no fuel read permission in this company');
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    const where: Record<string, unknown> = { companyId, machineId };
    if (filter.from !== undefined || filter.to !== undefined) {
      where.dispensedAt = {
        ...(filter.from !== undefined ? { gte: new Date(filter.from) } : {}),
        ...(filter.to !== undefined ? { lte: new Date(filter.to) } : {}),
      };
    }
    if (!scopes.companyWide) {
      const projectIds = await this.expandProjectIds(companyId, scopes);
      where.OR = [{ siteId: { in: scopes.siteIds } }, { projectId: { in: projectIds } }];
    }
    const rows = await this.prisma.machineFuelFill.findMany({
      where: where as never,
      orderBy: [{ dispensedAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(filter.cursor !== undefined ? { cursor: { id: filter.cursor }, skip: 1 } : {}),
    });
    let visible = rows;
    if (rows.length > 0) {
      const storageIds = [
        ...new Set(rows.map((r) => r.storageId).filter((x): x is string => x !== null)),
      ];
      const [storages, machine] = await Promise.all([
        storageIds.length === 0
          ? Promise.resolve([])
          : this.prisma.machineFuelStorage.findMany({
              where: { companyId, id: { in: storageIds } },
              select: { id: true, departmentId: true },
            }),
        rows.some((r) => r.storageId === null)
          ? this.prisma.machine.findFirst({
              where: { id: machineId, companyId },
              select: { departmentId: true },
            })
          : Promise.resolve(null),
      ]);
      const deptByStorage = new Map(storages.map((s) => [s.id, s.departmentId]));
      const deptIds = [
        ...new Set([
          ...storages.map((s) => s.departmentId),
          ...(machine?.departmentId ? [machine.departmentId] : []),
        ]),
      ];
      const effective = await this.ops.departmentsWhereOperationEffective(
        actor,
        companyId,
        OP_FUEL_LEDGER_VIEW,
        deptIds,
      );
      visible = rows.filter((r) => {
        const deptId =
          r.storageId !== null ? deptByStorage.get(r.storageId) : machine?.departmentId;
        return deptId !== undefined && effective.has(deptId);
      });
    }
    const page = visible.slice(0, limit);
    const enriched = await this.enrichFillsWithDocuments(this.prisma, companyId, page);
    return {
      items: enriched,
      nextCursor: rows.length > limit ? (rows[limit - 1]?.id ?? null) : null,
    };
  }

  /** Printable voucher payload — the issue + fill + request + parties,
   *  assembled server-side; gated on VOUCHER_PRINT at the storage dept. */
  async getIssueVoucher(actor: ActorContext, companyId: string, issueId: string) {
    const issue = await this.prisma.machineFuelIssue.findFirst({
      where: { id: issueId, companyId },
    });
    if (issue === null) throw new AppError(404, ERR2.ISSUE_NOT_FOUND, 'fuel issue not found');
    const storage = await this.loadStorage(companyId, issue.storageId);
    await this.assertStorageAuthority(
      actor,
      companyId,
      storage,
      OP_FUEL_VOUCHER_PRINT,
      PERM_FUEL_READ,
    );
    const fill = await this.prisma.machineFuelFill.findFirst({ where: { issueId, companyId } });
    const machine = await this.prisma.machine.findFirst({
      where: { id: issue.machineId, companyId },
      select: { id: true, code: true, name: true },
    });
    const request =
      issue.requestId !== null
        ? await this.prisma.machineFuelRequest.findFirst({
            where: { id: issue.requestId, companyId },
          })
        : null;
    const recipient =
      fill?.recipientEmployeeId != null
        ? await this.prisma.employee.findFirst({
            where: { id: fill.recipientEmployeeId, companyId },
            select: { id: true, employeeCode: true, displayName: true },
          })
        : null;
    const dispenser = await this.prisma.employee.findFirst({
      where: { companyId, principalId: issue.actorPrincipalId },
      select: { id: true, employeeCode: true, displayName: true },
    });
    const site = await this.prisma.site.findFirst({
      where: { id: issue.siteId, companyId },
      select: { id: true, code: true, name: true },
    });
    return {
      voucherNumber: issue.voucherNumber,
      issueCode: issue.issueCode,
      dispensedAt: issue.dispensedAt,
      serverRecordedAt: issue.serverRecordedAt,
      quantityLitres: issue.quantityLitres,
      acknowledgement: issue.acknowledgement,
      acknowledgedQuantityLitres: issue.acknowledgedQuantityLitres,
      storage: { id: storage.id, code: storage.code, name: storage.name },
      machine,
      site,
      request:
        request === null
          ? null
          : {
              id: request.id,
              requestCode: request.requestCode,
              approvedQuantityLitres: request.approvedQuantityLitres,
            },
      recipient:
        recipient ??
        (fill?.recipientNameText != null ? { displayName: fill.recipientNameText } : null),
      dispenser,
      hourMeterReading: fill?.hourMeterReading ?? null,
      odometerReading: fill?.odometerReading ?? null,
      fullTankIndicator: fill?.fullTankIndicator ?? false,
      remarks: fill?.remarks ?? null,
    };
  }

  async listDisputes(
    actor: ActorContext,
    companyId: string,
    filter: {
      storageId?: string | undefined;
      status?: string | undefined;
      cursor?: string | undefined;
      limit?: number | undefined;
    },
  ) {
    await this.requireEmployee(actor, companyId);
    const scopes = await this.ops.resolveReadableScopes(actor.actorId, PERM_FUEL_READ, companyId);
    if (scopes === null)
      throw new ForbiddenError(ERR.SCOPE_DENIED, 'no fuel read permission in this company');
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    const where: Record<string, unknown> = { companyId };
    if (filter.storageId !== undefined) where.storageId = filter.storageId;
    if (filter.status !== undefined) where.status = filter.status;
    const rows = await this.prisma.machineFuelDispute.findMany({
      where: where as never,
      orderBy: [{ raisedAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(filter.cursor !== undefined ? { cursor: { id: filter.cursor }, skip: 1 } : {}),
    });
    let visible = rows;
    if (rows.length > 0) {
      const storageIds = [...new Set(rows.map((r) => r.storageId))];
      const storages = await this.prisma.machineFuelStorage.findMany({
        where: { companyId, id: { in: storageIds } },
        select: { id: true, departmentId: true, siteId: true, projectId: true },
      });
      const byStorage = new Map(storages.map((s) => [s.id, s]));
      const deptIds = [...new Set(storages.map((s) => s.departmentId))];
      const effective = await this.ops.departmentsWhereOperationEffective(
        actor,
        companyId,
        OP_FUEL_LEDGER_VIEW,
        deptIds,
      );
      const projectIds = scopes.companyWide ? [] : await this.expandProjectIds(companyId, scopes);
      visible = rows.filter((r) => {
        const s = byStorage.get(r.storageId);
        if (s === undefined) return false;
        if (r.raisedByPrincipalId === actor.actorId) return true;
        if (!effective.has(s.departmentId)) return false;
        return (
          scopes.companyWide ||
          scopes.siteIds.includes(s.siteId) ||
          projectIds.includes(s.projectId)
        );
      });
    }
    const page = visible.slice(0, limit);
    return {
      items: page,
      nextCursor: rows.length > limit ? (rows[limit - 1]?.id ?? null) : null,
    };
  }

  async getDispute(actor: ActorContext, companyId: string, disputeId: string) {
    const dispute = await this.prisma.machineFuelDispute.findFirst({
      where: { id: disputeId, companyId },
    });
    if (dispute === null) throw new AppError(404, ERR2.DISPUTE_NOT_FOUND, 'fuel dispute not found');
    if (dispute.raisedByPrincipalId !== actor.actorId) {
      const storage = await this.loadStorage(companyId, dispute.storageId);
      await this.assertReadAuthority(actor, companyId, storage);
    } else {
      await this.requireEmployee(actor, companyId);
    }
    const issue = await this.prisma.machineFuelIssue.findFirst({
      where: { id: dispute.issueId, companyId },
      select: {
        id: true,
        issueCode: true,
        quantityLitres: true,
        dispensedAt: true,
        acknowledgement: true,
      },
    });
    return { dispute, issue };
  }
}
