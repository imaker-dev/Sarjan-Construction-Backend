// Prisma write-interception — durable intents + POST-COMMIT bumps.
//
// Correctness contract: a generation token must never advance while the
// write it corresponds to could still be rolled back or remain invisible to
// a concurrent reader. Two write shapes:
//
//   Interactive transaction ($transaction / uow.run):
//     installTransactionBoundary wraps client.$transaction in an
//     AsyncLocalStorage collector. Hooks inside the tx enqueue a durable
//     CacheInvalidationIntent row via the transaction-bound client (rolls
//     back with the tx — no false intents) and record their tags into the
//     collector. When $transaction resolves — i.e. AFTER commit — the
//     collector flushes: bump each company's tags, then mark the intents
//     delivered. A rollback discards everything; a crash between commit and
//     flush leaves durable intents the delivery worker replays.
//
//   Standalone write (implicit single-statement tx):
//     Intent rows are committed BEFORE the business write — if the write
//     then fails, the intents are spurious and merely cause extra
//     invalidation (always safe). After the write resolves, bump +
//     mark-delivered immediately. Crash between write-commit and bump →
//     intents pending → worker replays.
//
// The strict guarantee: because bumps are post-commit, a GET that begins
// after a successful mutation response computes a generation key no
// pre-mutation entry can satisfy — and a fill can never store data older
// than the generation it is keyed under (the token only exists because the
// commit already happened). If the post-commit bump itself fails, the
// service goes `unsafe` and all reads bypass until the worker drains the
// durable intents — stale data is never served while invalidation is
// known-broken.
//
// Raw-SQL writes cannot be intercepted: the identified raw write sites call
// signalRawWrite() explicitly (see invalidation.ts audit list).

import { AsyncLocalStorage } from 'node:async_hooks';
import { Prisma } from '@prisma/client';
import type { PrismaClient } from '@prisma/client';
import { tagsForEventType, bumpNowAwaited, markDelivered, markUnsafeDelivery } from './invalidation.js';
import { GLOBAL_SCOPE } from './service.js';

type AnyArgs = Record<string, unknown>;
type AnyClient = Prisma.TransactionClient | PrismaClient;

const WRITE_OPS = [
  'create',
  'createMany',
  'update',
  'updateMany',
  'upsert',
  'delete',
  'deleteMany',
] as const;
type WriteOp = (typeof WRITE_OPS)[number];

// ---------------------------------------------------------------------------
// Transaction-boundary collector
// ---------------------------------------------------------------------------
interface TxCollector {
  /** companyId → tags gathered during this transaction. */
  byCompany: Map<string, Set<string>>;
  /** Intent row ids enqueued inside this transaction. */
  intentIds: string[];
  /** The real tx-bound client (captured in the $transaction callback) —
   *  Prisma.getExtensionContext does not expose model delegates, so intent
   *  rows are written through this instead. */
  txClient?: AnyClient;
}

const txContext = new AsyncLocalStorage<TxCollector>();

/** True while code is executing inside a wrapped $transaction. */
export function insideCacheTransaction(): boolean {
  return txContext.getStore() !== undefined;
}

/**
 * Wrap `client.$transaction` so every interactive transaction runs inside a
 * tag collector and bumps only AFTER commit. Must be called once on the
 * extended client (plugins/prisma.ts). Both forms are handled:
 * callback (interactive) — the callback is wrapped to capture the real
 * tx-bound client into the collector; batch (array of PrismaPromises) —
 * ALS context spans the whole call, hooks fall back to the root client
 * for intents (a spurious intent on rollback is harmless over-invalidation).
 */
export function installTransactionBoundary(client: PrismaClient): void {
  const orig = client.$transaction.bind(client) as (
    arg: unknown,
    opts?: unknown,
  ) => Promise<unknown>;
  const wrapped = async (arg: unknown, opts?: unknown): Promise<unknown> => {
    const collector: TxCollector = { byCompany: new Map(), intentIds: [] };
    const res =
      typeof arg === 'function'
        ? await orig(
          (tx: unknown) => {
            collector.txClient = tx as AnyClient;
            return txContext.run(collector, () =>
              (arg as (t: unknown) => unknown)(tx),
            );
          },
          opts,
        )
        : await txContext.run(collector, () => orig(arg, opts));
    await flushCollector(collector);
    return res;
  };
  Object.defineProperty(client, '$transaction', {
    value: wrapped,
    writable: true,
    configurable: true,
  });
}

/** Post-commit: bump each company's tag set, then mark the transaction's
 *  intents delivered. A failed bump leaves rows pending — the worker's
 *  durable scan replays them; unsafe mode keeps reads honest meanwhile. */
async function flushCollector(collector: TxCollector): Promise<void> {
  let allOk = true;
  for (const [companyId, tags] of collector.byCompany) {
    const ok = await bumpNowAwaited(companyId, [...tags]);
    if (!ok) allOk = false;
  }
  if (allOk) {
    await markDelivered(collector.intentIds);
  }
}

/** Enqueue one durable intent per (company, tag-set) into the given client
 *  (tx-bound or root). Returns the created row ids. */
async function enqueueIntents(
  client: AnyClient,
  byCompany: Map<string, Set<string>>,
): Promise<string[]> {
  const ids: string[] = [];
  for (const [companyId, tags] of byCompany) {
    if (tags.size === 0) continue;
    const row = await client.cacheInvalidationIntent.create({
      data: { scope: companyId, tags: [...tags] },
      select: { id: true },
    });
    ids.push(row.id);
  }
  return ids;
}

/** Explicit signal for raw-SQL write sites the hooks cannot see. Inside a
 *  wrapped transaction it enqueues a durable intent in the same tx and
 *  registers the tags for the post-commit flush; outside one (direct client
 *  call) it enqueues then bumps immediately — the statement already
 *  committed by the time this runs. */
export async function signalRawWrite(
  tx: Prisma.TransactionClient | PrismaClient,
  companyId: string,
  tags: readonly string[],
): Promise<void> {
  const byCompany = new Map([[companyId, new Set(tags)]]);
  const ids = await enqueueIntents(tx, byCompany);
  const store = txContext.getStore();
  if (store !== undefined) {
    for (const t of tags) {
      const set = store.byCompany.get(companyId) ?? new Set<string>();
      set.add(t);
      store.byCompany.set(companyId, set);
    }
    store.intentIds.push(...ids);
    return;
  }
  const ok = await bumpNowAwaited(companyId, tags);
  if (ok) {
    await markDelivered(ids);
  } else {
    markUnsafeDelivery();
  }
}

// ---------------------------------------------------------------------------
// Write → tag mapping
// ---------------------------------------------------------------------------
const DOMAIN_MODELS: Record<string, string> = {
  // fuel
  machineFuelStorage: 'fuel',
  companyFuelSettings: 'fuel',
  machineFuelLedgerEntry: 'fuel',
  machineFuelReceipt: 'fuel',
  machineFuelStockCount: 'fuel',
  machineFuelAdjustment: 'fuel',
  machineFuelReversal: 'fuel',
  machineFuelTransfer: 'fuel',
  machineFuelRequest: 'fuel',
  machineFuelIssue: 'fuel',
  machineFuelFill: 'fuel',
  machineFuelReturn: 'fuel',
  machineFuelDispute: 'fuel',
  machineFuelAlertEpisode: 'fuel',
  machineFuelConsumptionCycle: 'fuel',
  machineFuelLevelObservation: 'fuel',
  machineFuelReconciliationCase: 'fuel',
  // machinery
  machine: 'machinery',
  machineAllocation: 'machinery',
  machineAllocationAdjustment: 'machinery',
  machineAllocationEvent: 'machinery',
  machineAllocationReminder: 'machinery',
  machineAllocationWorkReport: 'machinery',
  machineAllocationWorkReportRevision: 'machinery',
  machineBookingSettings: 'machinery',
  machineCategoryAvailability: 'machinery',
  machineChecklistOverride: 'machinery',
  machineChecklistTemplate: 'machinery',
  machineChecklistTemplateVersion: 'machinery',
  machineCompetencyApplicability: 'machinery',
  machineCompletionReview: 'machinery',
  machineCompletionReviewDelegate: 'machinery',
  machineDamageReport: 'machinery',
  machineDocument: 'machinery',
  machineDocumentRequirement: 'machinery',
  machineEvent: 'machinery',
  machineExaminationRequirement: 'machinery',
  machineExternalExamination: 'machinery',
  machineExternalExaminationReview: 'machinery',
  machineHealthReport: 'machinery',
  machineHealthReportReview: 'machinery',
  machineHealthReportRevision: 'machinery',
  machineHoldReleaseRequest: 'machinery',
  machineInspectionOccurrence: 'machinery',
  machineInspectionOccurrenceExclusion: 'machinery',
  machineInspectionPlan: 'machinery',
  machineInspectionPlanPausePeriod: 'machinery',
  machineInspectionPlanRevision: 'machinery',
  machineInspectionReminder: 'machinery',
  machineInspectionSettings: 'machinery',
  machineInspectionTask: 'machinery',
  machineInspectionTaskEvent: 'machinery',
  machineInspectionTaskMember: 'machinery',
  machineLibraryProvisioning: 'machinery',
  machineMaintenanceEpisode: 'machinery',
  machineMeterResetException: 'machinery',
  machineOperatorEngagement: 'machinery',
  machineOperatorProfile: 'machinery',
  machineOperatorSiteSuspension: 'machinery',
  machinePhoto: 'machinery',
  machinePlacement: 'machinery',
  machineQrCard: 'machinery',
  machineRequest: 'machinery',
  machineRequestAlternative: 'machinery',
  machineRequestEvent: 'machinery',
  machineReturnToServiceRequest: 'machinery',
  machineSafetyHold: 'machinery',
  machineSubmission: 'machinery',
  machineryCategory: 'machinery',
  machineryCategoryVersion: 'machinery',
  machineryDocumentType: 'machinery',
  machineryProvider: 'machinery',
  // safety
  safetyCorrectiveAction: 'safety',
  safetyHazard: 'safety',
  safetyHazardAudienceTarget: 'safety',
  safetyHazardEvent: 'safety',
  safetyIncident: 'safety',
  safetyInspection: 'safety',
  safetyInspectionItem: 'safety',
  safetyRecord: 'safety',
  safetyRecordDocument: 'safety',
  safetyRecordEvent: 'safety',
  safetyRecordRequirement: 'safety',
  safetyRecordSubmission: 'safety',
  safetyRecordTarget: 'safety',
  safetyRecordType: 'safety',
  safetyRecordTypeVersion: 'safety',
  // tvt
  safetyTvtAttendee: 'tvt',
  safetyTvtCorrection: 'tvt',
  safetyTvtExpectation: 'tvt',
  safetyTvtRecurringSchedule: 'tvt',
  safetyTvtReminderDispatch: 'tvt',
  safetyTvtSession: 'tvt',
  safetyTvtSessionAssignment: 'tvt',
  tvtReminder: 'tvt',
  tvtReminderDispatch: 'tvt',
  // attendance
  attendanceBreak: 'attendance',
  attendancePolicy: 'attendance',
  attendanceSession: 'attendance',
  dailyReportAuditLog: 'attendance',
  dailySiteReport: 'attendance',
  dailySiteReportLabour: 'attendance',
  // leave
  leaveBalance: 'leave',
  leavePolicy: 'leave',
  leavePolicyVersion: 'leave',
  leaveRequest: 'leave',
  leaveTypeDef: 'leave',
  // labour
  contractor: 'labour',
  contractorDocument: 'labour',
  labourCard: 'labour',
  labourCardCounter: 'labour',
  labourEngagement: 'labour',
  labourProfile: 'labour',
  // wallet + finance
  siteWallet: 'wallet',
  walletAccountHead: 'wallet',
  walletCashVoucher: 'wallet',
  walletCashVoucherLine: 'wallet',
  walletExpense: 'wallet',
  walletFundingAttempt: 'wallet',
  walletFundingRequest: 'wallet',
  walletLedgerEntry: 'wallet',
  walletReversalRequest: 'wallet',
  walletTransfer: 'wallet',
  walletVoucherCounter: 'wallet',
  budgetRevision: 'finance',
  budgetRevisionLine: 'finance',
  budgetReviewDecision: 'finance',
  cashFlowForecast: 'finance',
  cashFlowForecastLine: 'finance',
  projectBudget: 'finance',
  // approval / workflow
  approvalTask: 'approval',
  approvalDecision: 'approval',
  workflow: 'approval',
  workflowInstance: 'approval',
  workflowTransition: 'approval',
  workflowVersion: 'approval',
  // schedules
  workSchedule: 'schedule',
  workScheduleOverride: 'schedule',
  workScheduleRevision: 'schedule',
  // audit + compliance + documents
  auditLog: 'audit',
  complianceRecord: 'compliance',
  document: 'document',
  documentLink: 'document',
  employeeDocument: 'document',
  projectDocument: 'document',
  siteDocument: 'document',
};

// Org-structure + master writes → dom:org.
const ORG_MODELS = new Set([
  'company',
  'companyDelegationPolicy',
  'companySelfApprovalPolicyState',
  'companySelfApprovalPolicyVersion',
  'codeSequence',
  'department',
  'employee',
  'form',
  'formSubmission',
  'formVersion',
  'headOffice',
  'holiday',
  'holidayCalendar',
  'holidayCategory',
  'operation',
  'operationCatalogueEntry',
  'operationVersion',
  'project',
  'projectApproval',
  'projectLandParcel',
  'site',
  'siteWorkforceExit',
  'submissionRevision',
]);

// Authz-structure writes → authz:<company> (+ vis:<principal> when the
// affected principal is resolvable, e.g. roleAssignment.principalId).
const AUTHZ_MODELS = new Set([
  'roleAssignment',
  'departmentMembership',
  'departmentOperation',
  'employeeOperation',
  'role',
  'rolePermission',
  'permission',
]);

interface ResolvedWrite {
  companyIds: string[];
  principalIds: string[];
}

function stringsFrom(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (value !== null && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    if (typeof rec.equals === 'string') return [rec.equals];
    if (Array.isArray(rec.in)) return rec.in.filter((v): v is string => typeof v === 'string');
  }
  return [];
}

function extractCompanyIds(args: AnyArgs): string[] {
  const out = new Set<string>();
  // create/createMany/updateMany/deleteMany carry `data`/`where`;
  // upsert carries `create`/`update`/`where` — collect from all shapes.
  const sources: unknown[] = [args.data, args.where, args.create, args.update];
  for (const src of sources) {
    for (const row of Array.isArray(src) ? src : src !== undefined && src !== null ? [src] : []) {
      for (const c of stringsFrom((row as AnyArgs).companyId)) out.add(c);
    }
  }
  return [...out];
}

function extractPrincipalIds(args: AnyArgs): string[] {
  const out = new Set<string>();
  const sources: unknown[] = [args.data, args.where, args.create, args.update];
  for (const src of sources) {
    for (const row of Array.isArray(src) ? src : src !== undefined && src !== null ? [src] : []) {
      for (const p of stringsFrom((row as AnyArgs).principalId)) out.add(p);
    }
  }
  return [...out];
}

// ---------------------------------------------------------------------------
// Extension construction
// ---------------------------------------------------------------------------
export function withCacheInvalidation<TClient extends PrismaClient>(client: TClient) {
  const modelQuery: Record<string, Partial<Record<WriteOp, unknown>>> = {};

  // Business outbox rows: the event type determines the domain tags.
  modelQuery.outboxEvent = {
    create: emitWrite,
    createMany: emitWrite,
  };

  function emitWrite(
    this: unknown,
    {
      args,
      query,
    }: {
      args: AnyArgs;
      query: (a: AnyArgs) => Promise<unknown>;
    },
  ) {
    return handleWrite(this, client, args, query, (a) => {
      const out = new Map<string, Set<string>>();
      const rows = Array.isArray(a.data) ? a.data : [a.data];
      for (const row of rows as AnyArgs[]) {
        const companyId = row.companyId as string | undefined;
        if (companyId === undefined) continue;
        const tags = tagsForEventType(row.eventType as string, row.payload);
        if (tags.length === 0) continue;
        const set = out.get(companyId) ?? new Set<string>();
        for (const t of tags) set.add(t);
        out.set(companyId, set);
      }
      return out;
    });
  }

  const makeWriteHook = (model: string) =>
    function (this: unknown, { args, query }: { args: AnyArgs; query: (a: AnyArgs) => Promise<unknown> }) {
      return handleWrite(this, client, args, query, async (a, ctx) =>
        resolveWriteTags(model, a, ctx),
      );
    };

  for (const model of [
    ...Object.keys(DOMAIN_MODELS),
    ...ORG_MODELS,
    ...AUTHZ_MODELS,
  ]) {
    const hooks: Partial<Record<WriteOp, unknown>> = {};
    for (const op of WRITE_OPS) hooks[op] = makeWriteHook(model);
    modelQuery[model] = hooks;
  }

  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- tsc's DynamicQueryExtensionArgs does not accept the widened map; the assertion is load-bearing.
  return client.$extends({ query: modelQuery as never }) as TClient;
}

/** Resolve write → Map<companyId, tags>. Runs BEFORE the write so
 *  standalone writes can persist intents first; companyIds that cannot be
 *  resolved collapse to a g:all bump under the global scope. */
async function resolveWriteTags(
  model: string,
  args: AnyArgs,
  ctxClient?: AnyClient,
): Promise<Map<string, Set<string>>> {
  const resolved: ResolvedWrite = {
    companyIds: extractCompanyIds(args),
    principalIds: extractPrincipalIds(args),
  };
  const domain = DOMAIN_MODELS[model];
  const tags = new Set<string>();
  if (domain !== undefined) tags.add(`dom:${domain}`);
  if (ORG_MODELS.has(model)) tags.add('dom:org');
  if (AUTHZ_MODELS.has(model)) tags.add('authz:SELF');
  if (resolved.companyIds.length === 0 && ctxClient !== undefined) {
    resolved.companyIds = await lookupCompanyIds(ctxClient, model, args);
  }
  if (AUTHZ_MODELS.has(model) && resolved.principalIds.length === 0 && ctxClient !== undefined) {
    resolved.principalIds = await lookupPrincipalIds(ctxClient, model, args);
  }

  const out = new Map<string, Set<string>>();
  if (resolved.companyIds.length === 0) {
    // Cross-tenant / unresolvable write — bump the global generation every
    // entry reads under the fixed GLOBAL_SCOPE key. Bounded: one token.
    out.set(GLOBAL_SCOPE, new Set(['g:all']));
    return out;
  }
  for (const companyId of resolved.companyIds) {
    const scoped = new Set(tags);
    if (AUTHZ_MODELS.has(model)) {
      scoped.delete('authz:SELF');
      scoped.add(`authz:${companyId}`);
    }
    for (const pid of resolved.principalIds) scoped.add(`vis:${pid}`);
    out.set(companyId, scoped);
  }
  return out;
}

/** Shared write path for model hooks + outbox emission.
 *  `resolve` returns Map<companyId, tags> (pre-write resolution).
 *  `rootClient` is the client the extension was built on — used for lookups
 *  and standalone intent writes (the extension context object does not
 *  expose model delegates). */
async function handleWrite(
  thisCtx: unknown,
  rootClient: AnyClient,
  args: AnyArgs,
  query: (a: AnyArgs) => Promise<unknown>,
  resolve: (a: AnyArgs, ctx: AnyClient) => Map<string, Set<string>> | Promise<Map<string, Set<string>>>,
): Promise<unknown> {
  const store = txContext.getStore();
  if (store !== undefined) {
    // Inside a wrapped transaction: the tx-bound client was captured by the
    // boundary wrapper; fall back to root (batch form) where intents may
    // commit independently — a spurious intent is harmless.
    const txc = store.txClient ?? rootClient;
    // Resolve tags BEFORE the write so where:{id} lookups still find the
    // rows (a delete would leave nothing to resolve). The intent itself is
    // enqueued after the write — inside the tx, so it still rolls back
    // with it when a real tx client is in play.
    // In-tx failures propagate — silently committing a business write
    // without its durable intent is exactly the hole this layer exists to
    // close; failing the statement rolls the transaction back atomically.
    const byCompany = await resolve(args, txc);
    const res = await query(args);
    const ids = await enqueueIntents(txc, byCompany);
    for (const [companyId, tags] of byCompany) {
      const set = store.byCompany.get(companyId) ?? new Set<string>();
      for (const t of tags) set.add(t);
      store.byCompany.set(companyId, set);
    }
    store.intentIds.push(...ids);
    return res;
  }
  // Standalone write: intents first (durable before the business write —
  // a failed write leaves a harmless spurious intent), then the write,
  // then an immediate post-commit bump + delivery mark.
  let byCompany: Map<string, Set<string>>;
  let intentIds: string[] = [];
  let resolvedOk = true;
  try {
    byCompany = await resolve(args, rootClient);
    intentIds = await enqueueIntents(rootClient, byCompany);
  } catch {
    byCompany = new Map();
    resolvedOk = false;
  }
  const res = await query(args);
  if (!resolvedOk) {
    // Resolution or intent persistence failed — the write committed with no
    // durable intent; reads must bypass until an operator investigates.
    markUnsafeDelivery();
    return res;
  }
  // No-op batch write (updateMany/deleteMany affected 0 rows) — nothing
  // changed in Postgres, so mark intents delivered without bumping g:all/dom.
  if (
    typeof res === 'object' &&
    res !== null &&
    'count' in res &&
    (res as { count: unknown }).count === 0
  ) {
    await markDelivered(intentIds);
    return res;
  }
  try {
    let allOk = true;
    for (const [companyId, tags] of byCompany) {
      if (!(await bumpNowAwaited(companyId, [...tags]))) allOk = false;
    }
    if (allOk) {
      await markDelivered(intentIds);
    } else {
      markUnsafeDelivery();
    }
  } catch {
    markUnsafeDelivery();
  }
  return res;
}

async function lookupCompanyIds(
  tx: AnyClient,
  model: string,
  args: AnyArgs,
): Promise<string[]> {
  try {
    // eslint-disable-next-line @typescript-eslint/unbound-method -- index-accessed delegate is invoked on itself immediately below, never detached.
    const delegate = tx[model as keyof typeof tx] as {
      findMany?: (a: AnyArgs) => Promise<{ companyId?: string | null }[]>;
    };
    if (delegate.findMany === undefined) return [];
    const rows = await delegate.findMany({
      where: (args.where ?? {}),
      select: { companyId: true },
      take: 200,
      distinct: ['companyId'],
    });
    return rows
      .map((r) => r.companyId)
      .filter((c): c is string => typeof c === 'string');
  } catch {
    return [];
  }
}

async function lookupPrincipalIds(
  tx: AnyClient,
  model: string,
  args: AnyArgs,
): Promise<string[]> {
  try {
    if (model === 'roleAssignment') {
      const rows = await tx.roleAssignment.findMany({
        where: (args.where ?? {}),
        select: { principalId: true },
        take: 500,
        distinct: ['principalId'],
      });
      return rows.map((r) => r.principalId);
    }
    if (model === 'departmentMembership' || model === 'employeeOperation') {
      const rows = await (tx[model] as unknown as {
        findMany: (a: AnyArgs) => Promise<{ employee: { principalId: string | null } }[]>;
      }).findMany({
        where: (args.where ?? {}),
        select: { employee: { select: { principalId: true } } },
        take: 500,
      });
      return rows
        .map((r) => r.employee.principalId)
        .filter((p): p is string => typeof p === 'string');
    }
    return [];
  } catch {
    return [];
  }
}
