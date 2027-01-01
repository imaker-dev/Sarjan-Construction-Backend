// Machine Health B2-2 — durable occurrence generation and task fan-out.
// Hardened revision (acceptance pass):
//
//  - Logical cycle identity is (planId, occurrenceDate) — independent of
//    revision, retry count, and worker identity. The partial unique index
//    one_live_per_cycle plus unique (planId, occurrenceDate, lineageNo) are
//    the final structural duplicate safeguard.
//  - REVISION-AWARE scheduling: every historical cycle is resolved against
//    the immutable revision in force at that cycle's due instant — never the
//    latest configuration retrospectively. Revision effective boundaries
//    partition time; a cycle belongs to the revision whose window contains
//    its due instant. The activation boundary is explicit: cycles whose due
//    instant precedes the plan's first activation never become obligations.
//  - Fan-out is resumable: the occurrence row persists its stable machine
//    selection snapshot BEFORE machines are processed, and progress is the
//    durable truth of task+exclusion rows themselves — never a separate
//    cursor that could diverge. selectionInitializedAt distinguishes an
//    intentionally empty selection (final) from an unevaluated one.
//  - An occurrence is MATERIALIZED only when EVERY selected machine has a
//    durable task or a recorded exclusion outcome. The completion transition
//    is conditional — a zero-row transition reports failure accurately and
//    no progress is recorded. The watermark advances ONLY in the ordered
//    phase-2 scan past durably-finished dates, so a later completion can
//    never strand ungenerated intermediate cycles.
//  - Serialization: fan-out batches lock the occurrence row FOR UPDATE
//    inside their transaction; supersession (plan-service) locks the same
//    row before evaluating. Consistent lock ordering — occurrence before
//    task rows, never the reverse — makes edit-vs-fan-out races impossible
//    rather than merely unlikely. Correctness never depends on the claim
//    lease: the lease is a work-distribution hint only.
//  - Failure honesty: batch errors are classified (expected concurrency /
//    retryable infrastructure / persistent), surfaced in the tick result,
//    and counted per occurrence. Past the suspension threshold automatic
//    retry stops — obligations are never deleted and never falsely marked
//    complete; the stall is loud until an operator resolves the cause.
//  - Paused intervals come from durable pause-period rows, never inferred
//    from the plan's current status. Cycles whose due instant falls inside a
//    pause are deliberately skipped — no row, no catch-up manufacture.
//  - Beyond-window misses are recorded as MISSED rows with zero fan-out —
//    audit truth without uncontrolled backlog.
//  - Work is budgeted per tick: machine batches per occurrence, machine
//    units per plan, machine units per company — a large fleet can never
//    starve smaller plans, and every tick terminates in bounded time.

import type { Prisma, PrismaClient } from '@prisma/client';
import { signalRawWrite } from '../../cache/prisma-extension.js';
import { diffLocalDays, localDateFor, nextLocalDate } from '../../../common/zoned-time.js';
import { occurrenceDates, resolveOccurrenceInstants } from './plan-validation.js';
import type { PlanSnapshot } from './plan-types.js';
import type { MachineInspectionService } from './service.js';
import type { MachineInspectionPlanService } from './plan-service.js';

type Tx = Prisma.TransactionClient;

/** Bounded work per tick — every constant is a documented fairness/restart
 *  trade-off, never a hidden magic number. Constructor-overridable so tests
 *  can prove the budget mechanics with small fleets. */
export const MATERIALIZATION_LIMITS = {
  /** Plans examined per company per tick. */
  planBatchPerTick: 25,
  /** New live cycles attempted per plan per tick. */
  occurrenceBatchPerPlanTick: 5,
  /** Beyond-window MISSED rows recorded per plan per tick. */
  missedBatchPerPlanTick: 10,
  /** Machines fanned out per transaction — never a fleet-wide transaction. */
  machineBatchSize: 50,
  /** Machine batches committed per occurrence per tick — fan-out of a large
   *  occurrence is resumable across ticks, never one unbounded invocation. */
  machineBatchesPerOccurrenceTick: 2,
  /** Total machine fan-out units (tasks + exclusions) per plan per tick. */
  machineUnitsPerPlanTick: 200,
  /** Total machine fan-out units per company per tick — the hard ceiling
   *  bounding one tick's duration regardless of backlog size. */
  machineUnitsPerCompanyTick: 1000,
  /** Incomplete PENDING occurrences resumed per plan per tick. */
  pendingResumeBatch: 5,
  /** Consecutive batch failures before automatic fan-out retry suspends.
   *  The obligation is never deleted and never falsely completed — a
   *  suspended occurrence surfaces as a persistent error in every tick
   *  until an operator resolves the cause. */
  fanoutSuspensionThreshold: 25,
  /** Scheduler cursor advance while processing (ms) — the claim lease. A
   *  work-distribution hint ONLY: correctness derives from row locking and
   *  conditional writes, never from lease exclusivity. */
  claimAdvanceMs: 60_000,
} as const;

export type MaterializationLimits = {
  -readonly [K in keyof typeof MATERIALIZATION_LIMITS]: number;
};

const DEFAULT_LOOKAHEAD_HOURS = 24;
const DEFAULT_CATCHUP_WINDOW_DAYS = 7;

const PERIODIC_PURPOSES = new Set(['PRE_USE', 'PERIODIC']);
/** Non-terminal task statuses — an open same-purpose obligation suppresses
 *  duplicate fan-out (W-5) but never counts as completion of a later cycle. */
const OPEN_TASK_STATUSES = [
  'OPEN',
  'ASSIGNED',
  'IN_PROGRESS',
  'AWAITING_REVIEW',
  'RETURNED',
  'ESCALATED_UNASSIGNED',
] as const;

/** Failure classification — drives surfacing and retry policy. */
export type BatchFailureClass = 'CONCURRENCY' | 'RETRYABLE' | 'PERSISTENT';

/** Classify a fan-out batch failure. Expected uniqueness/serialization
 *  conflicts are normal concurrency — the next tick rediffs and converges.
 *  Infrastructure failures are retryable. Everything else is a persistent
 *  configuration or implementation failure that must surface loudly. */
export function classifyBatchFailure(err: unknown): BatchFailureClass {
  const e = err as { code?: string; message?: string };
  const code = e.code ?? '';
  const message = e.message ?? '';
  if (code === 'P2002' || code === 'P2034' || code === '40P01' || code === '55P03') {
    return 'CONCURRENCY';
  }
  if (
    code === 'P1001' ||
    code === 'P1002' ||
    code === 'P1008' ||
    code === 'P1017' ||
    code === '57P01' ||
    code === '53300' ||
    code === '53400' ||
    message.includes('ECONNRESET') ||
    message.includes('ETIMEDOUT') ||
    message.includes('Connection terminated')
  ) {
    return 'RETRYABLE';
  }
  return 'PERSISTENT';
}

export interface MaterializationError {
  planId: string;
  occurrenceId?: string;
  message: string;
  class: BatchFailureClass;
  suspended?: boolean;
}

export interface MaterializationSummary {
  plansExamined: number;
  occurrencesCreated: number;
  occurrencesCompleted: number;
  tasksCreated: number;
  exclusionsRecorded: number;
  missedRecorded: number;
  pausedCyclesSkipped: number;
  preActivationSkipped: number;
  errors: MaterializationError[];
}

interface PlanRow {
  id: string;
  companyId: string;
  status: string;
  currentRevision: number;
  materializedThroughDate: string | null;
  firstActivatedAt: Date | null;
  siteId: string;
}

/** One revision's effective window — cycles whose due instant falls inside
 *  belong to this revision's immutable configuration. */
interface RevisionWindow {
  revisionId: string;
  revisionNo: number;
  snap: PlanSnapshot;
  effectiveFrom: Date;
  effectiveTo: Date | null;
}

/** Mutable per-tick budget counters threaded through every fan-out. The
 *  per-occurrence batch count is tracked across BOTH the pending-resume
 *  phase and the creation-scan phase — an occurrence resumed in phase 1
 *  must not receive a second batch budget when the scan re-examines it in
 *  phase 2 of the same tick. */
interface TickBudget {
  planUnitsRemaining: number;
  companyUnitsRemaining: number;
  occurrenceBatches: Map<string, number>;
}

export class MachineInspectionMaterializationService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly inspectionService: MachineInspectionService,
    private readonly planService: MachineInspectionPlanService,
    private readonly log: (msg: string, meta?: Record<string, unknown>) => void = () => undefined,
    private readonly limits: MaterializationLimits = { ...MATERIALIZATION_LIMITS },
    // B2-3 reminder row creation — optional so pre-reminder tests and
    // deployments wire it explicitly. When present, every created task gets
    // its durable reminder rows in the same fan-out batch transaction.
    private readonly reminders?: {
      createRowsForTaskInTx: (
        tx: Prisma.TransactionClient,
        params: {
          companyId: string;
          taskId: string;
          occurrenceId: string;
          dueAtUtc: Date;
          policy: import('./plan-reminders.js').ReminderPolicySnapshot;
        },
      ) => Promise<void>;
    },
  ) {}

  /** One company tick — examines due ACTIVE plans in scheduler-cursor order,
   *  failure-isolated per plan so a poisoned plan never stalls the others.
   *  The company work budget is shared across plans: when it exhausts, the
   *  tick ends — remaining plans are re-examined next tick in cursor order
   *  (least-recently-processed first), which is the fairness mechanism. */
  async materializeDuePlans(companyId: string, now = new Date()): Promise<MaterializationSummary> {
    const summary: MaterializationSummary = {
      plansExamined: 0,
      occurrencesCreated: 0,
      occurrencesCompleted: 0,
      tasksCreated: 0,
      exclusionsRecorded: 0,
      missedRecorded: 0,
      pausedCyclesSkipped: 0,
      preActivationSkipped: 0,
      errors: [],
    };
    const settings = await this.prisma.machineInspectionSettings.findUnique({
      where: { companyId },
      select: { schedulerLookaheadHours: true, catchupWindowDays: true },
    });
    const lookaheadHours = settings?.schedulerLookaheadHours ?? DEFAULT_LOOKAHEAD_HOURS;
    const catchupWindowDays = settings?.catchupWindowDays ?? DEFAULT_CATCHUP_WINDOW_DAYS;

    const plans = await this.prisma.machineInspectionPlan.findMany({
      where: {
        companyId,
        status: 'ACTIVE',
        nextMaterializeAt: { lte: now },
      },
      orderBy: { nextMaterializeAt: 'asc' },
      take: this.limits.planBatchPerTick,
      select: {
        id: true,
        companyId: true,
        status: true,
        currentRevision: true,
        materializedThroughDate: true,
        firstActivatedAt: true,
        siteId: true,
      },
    });

    const budget: TickBudget = {
      planUnitsRemaining: 0, // set per plan below
      companyUnitsRemaining: this.limits.machineUnitsPerCompanyTick,
      occurrenceBatches: new Map<string, number>(),
    };
    for (const plan of plans) {
      if (budget.companyUnitsRemaining <= 0) break; // hard tick ceiling
      try {
        const part = await this.processPlan(plan, now, lookaheadHours, catchupWindowDays, budget);
        summary.plansExamined += 1;
        summary.occurrencesCreated += part.occurrencesCreated;
        summary.occurrencesCompleted += part.occurrencesCompleted;
        summary.tasksCreated += part.tasksCreated;
        summary.exclusionsRecorded += part.exclusionsRecorded;
        summary.missedRecorded += part.missedRecorded;
        summary.pausedCyclesSkipped += part.pausedCyclesSkipped;
        summary.preActivationSkipped += part.preActivationSkipped;
        summary.errors.push(...part.errors);
      } catch (err) {
        summary.errors.push({
          planId: plan.id,
          message: err instanceof Error ? err.message : String(err),
          class: classifyBatchFailure(err),
        });
        this.log('inspection plan materialization failure', {
          companyId,
          planId: plan.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return summary;
  }

  private async processPlan(
    plan: PlanRow,
    now: Date,
    lookaheadHours: number,
    catchupWindowDays: number,
    budget: TickBudget,
  ): Promise<
    Omit<MaterializationSummary, 'plansExamined' | 'errors'> & {
      errors: MaterializationError[];
    }
  > {
    const part = {
      occurrencesCreated: 0,
      occurrencesCompleted: 0,
      tasksCreated: 0,
      exclusionsRecorded: 0,
      missedRecorded: 0,
      pausedCyclesSkipped: 0,
      preActivationSkipped: 0,
      errors: [] as MaterializationError[],
    };

    // Concurrent-worker claim: the guarded cursor advance only succeeds for
    // one worker — the loser's predicate no longer matches once the winner's
    // write lands. NOTE: this is a work-distribution hint, never a
    // correctness mechanism — correctness derives from row locking and
    // conditional writes throughout.
    const claimed = await this.prisma.machineInspectionPlan.updateMany({
      where: {
        id: plan.id,
        companyId: plan.companyId,
        status: 'ACTIVE',
        nextMaterializeAt: { lte: now },
      },
      data: { nextMaterializeAt: new Date(now.getTime() + this.limits.claimAdvanceMs) },
    });
    if (claimed.count === 0) return { ...part, errors: part.errors };

    // ALL revisions — historical cycles resolve against the configuration in
    // force at their own due instant, never the latest revision
    // retrospectively.
    const revisions = await this.prisma.machineInspectionPlanRevision.findMany({
      where: { companyId: plan.companyId, planId: plan.id },
      orderBy: { revision: 'asc' },
    });
    if (revisions.length === 0) return { ...part, errors: part.errors };
    // Revision-aware windows — with the governing-revision collapse: no
    // obligation can predate first activation, so revisions superseded
    // BEFORE firstActivatedAt never govern any cycle. The revision in force
    // at first activation (including the activation freeze revision, whose
    // effective boundary is backdated to plan creation exactly so it is
    // this one) opens the effective chain with no lower bound. Without the
    // collapse, same-activation-date cycles due before the activation
    // instant could resolve against a pre-freeze draft snapshot and
    // evaluate a live selection — the frozen-selection violation the
    // freeze exists to prevent.
    let governingStart = 0;
    if (plan.firstActivatedAt !== null) {
      for (let i = 0; i < revisions.length; i += 1) {
        const r = revisions[i];
        if (r !== undefined && r.effectiveFrom <= plan.firstActivatedAt) governingStart = i;
      }
    }
    const governing = revisions.slice(governingStart);
    const windows: RevisionWindow[] = governing.map((r, i) => ({
      revisionId: r.id,
      revisionNo: r.revision,
      snap: r.snapshotJson as unknown as PlanSnapshot,
      effectiveFrom: r.effectiveFrom,
      effectiveTo: governing[i + 1]?.effectiveFrom ?? null,
    }));
    const currentWindow = windows[windows.length - 1];
    if (currentWindow === undefined) return { ...part, errors: part.errors };

    const pausePeriods = await this.prisma.machineInspectionPlanPausePeriod.findMany({
      where: { companyId: plan.companyId, planId: plan.id },
      orderBy: { startedAt: 'asc' },
    });
    const isPaused = (instant: Date): boolean =>
      pausePeriods.some(
        (p) => p.startedAt <= instant && (p.endedAt === null || instant < p.endedAt),
      );

    budget.planUnitsRemaining = this.limits.machineUnitsPerPlanTick;

    // --------------------------------------------------------------
    // Phase 1 — resume incomplete fan-out: ANY PENDING occurrence is
    // unfinished durable work regardless of how it arose (watermark
    // creation, edit replacement lineage, or a crashed earlier pass).
    // Suspended occurrences (persistent failure threshold) are skipped
    // automatic retry but surface loudly in every tick.
    // --------------------------------------------------------------
    const pending = await this.prisma.machineInspectionOccurrence.findMany({
      where: { companyId: plan.companyId, planId: plan.id, status: 'PENDING' },
      orderBy: { createdAt: 'asc' },
      take: this.limits.pendingResumeBatch,
      select: { id: true, fanoutAttempts: true, lastFanoutError: true, fanoutSuspendedAt: true },
    });
    for (const row of pending) {
      if (row.fanoutSuspendedAt !== null) {
        part.errors.push({
          planId: plan.id,
          occurrenceId: row.id,
          message: `fan-out suspended since ${row.fanoutSuspendedAt.toISOString()} after ${row.fanoutAttempts} consecutive batch failures — the obligation is preserved, never deleted or falsely completed; last error: ${row.lastFanoutError ?? 'unknown'}. Authorized recovery required.`,
          class: 'PERSISTENT',
          suspended: true,
        });
        continue;
      }
      if (budget.companyUnitsRemaining <= 0 || budget.planUnitsRemaining <= 0) break;
      const done = await this.fanOutOccurrence(plan.companyId, row.id, budget);
      part.tasksCreated += done.tasksCreated;
      part.exclusionsRecorded += done.exclusionsRecorded;
      if (done.completed) part.occurrencesCompleted += 1;
      if (done.failure !== undefined) {
        part.errors.push({
          planId: plan.id,
          occurrenceId: row.id,
          message: done.failure.message,
          class: done.failure.class,
        });
      }
    }

    // --------------------------------------------------------------
    // Phase 2 — watermark-driven creation of owed cycles, revision-aware.
    // The watermark advances ONLY here, in contiguous date order, past
    // durably-finished dates — a later completion can never strand
    // ungenerated intermediate cycles.
    // --------------------------------------------------------------
    // The scan horizon/timezone context uses the CURRENT revision — the
    // horizon is about wall-clock time, not historical configuration.
    const todayLocal = localDateFor(now, currentWindow.snap.timezone);
    const lookaheadHorizon = new Date(now.getTime() + lookaheadHours * 3_600_000);
    const candidates = this.revisionAwareCandidates(plan, windows, lookaheadHorizon);

    let attempted = 0;
    let missedThisTick = 0;
    // Watermark contiguity: the watermark may only advance past dates that
    // are durably finished IN ORDER. Once any date is left unfinished in
    // this scan (a capped-off missed record, a failed miss write, an
    // incomplete fan-out), no later date may advance the watermark this
    // tick — otherwise unrecorded obligations would be skipped forever.
    // Live work later in the scan still processes; its completion is
    // durable regardless of the watermark.
    let watermarkBlocked = false;
    const advanceIfContiguous = async (date: string): Promise<void> => {
      if (watermarkBlocked) return;
      await this.advanceWatermark(plan, date);
    };
    for (const cand of candidates) {
      if (attempted >= this.limits.occurrenceBatchPerPlanTick) break;

      // Pre-activation boundary — DATE-granular in the owning revision's
      // timezone: cycles dated before the activation local date are never
      // obligations (a backdated startDate cannot manufacture pseudo-
      // obligations); cycles ON the activation date are owed even when
      // their due time already passed — same-day lateness is overdue truth
      // for the deadline/escalation machinery, never an erased obligation.
      // Evidence-based initialization policy for legacy rows: plans whose
      // lifecycle predates the firstActivatedAt column have no recorded
      // activation instant. Rather than inventing one, the boundary derives
      // per-scan from the earliest durable evidence — the first revision's
      // effectiveFrom. That instant is when the configuration that would
      // govern the cycle first existed, so cycles before it could never
      // have been obligations. No timestamp is ever written back; the
      // derivation is deterministic and auditable from existing rows.
      const activationEvidence = plan.firstActivatedAt ?? governing[0]?.effectiveFrom ?? null;
      if (
        activationEvidence !== null &&
        cand.localDate < localDateFor(activationEvidence, cand.window.snap.timezone)
      ) {
        await advanceIfContiguous(cand.localDate);
        part.preActivationSkipped += 1;
        continue;
      }

      // Deliberate pause — distinguishable from downtime by the durable
      // pause rows. No occurrence row accrues; the watermark advances past
      // the cycle so resume never manufactures it (W-7).
      if (isPaused(cand.inst.dueAtUtc)) {
        await advanceIfContiguous(cand.localDate);
        part.pausedCyclesSkipped += 1;
        continue;
      }

      const ageInDays = diffLocalDays(cand.localDate, todayLocal);
      if (ageInDays > catchupWindowDays) {
        // Beyond-window miss — audit truth, zero fan-out (W-6). The per-tick
        // cap skips further miss RECORDING but never starves live work:
        // in-window cycles later in the scan still materialize this tick.
        // The watermark cannot advance past unrecorded missed dates, so the
        // backlog records bounded batches across subsequent ticks.
        if (missedThisTick >= this.limits.missedBatchPerPlanTick) {
          watermarkBlocked = true;
          continue;
        }
        const recorded = await this.recordMissedCycle(plan, cand, part);
        if (!recorded) watermarkBlocked = true;
        if (recorded) {
          part.missedRecorded += 1;
          missedThisTick += 1;
          await advanceIfContiguous(cand.localDate);
        }
        continue;
      }

      // Live cycle — resolve durable state for this date first.
      const existing = await this.cycleState(plan, cand.localDate);
      if (existing.kind === 'terminal') {
        // A durably finished date (MISSED/CANCELLED/SUPERSEDED-without-live-
        // replacement) — consumed, never regenerated. Advance past it.
        await advanceIfContiguous(cand.localDate);
        continue;
      }
      let occurrenceId: string;
      let alreadyMaterialized = false;
      if (existing.kind === 'live') {
        occurrenceId = existing.id;
        alreadyMaterialized = existing.status === 'MATERIALIZED';
      } else {
        const occ = await this.createOccurrenceIfAbsent(plan, cand);
        if (occ.id === '') {
          // Lineage collision resolved as a terminal/consumed date — advance
          // rather than stall, or stop if the state is indeterminate.
          const recheck = await this.cycleState(plan, cand.localDate);
          if (recheck.kind === 'terminal') {
            await advanceIfContiguous(cand.localDate);
            continue;
          }
          break;
        }
        occurrenceId = occ.id;
        if (occ.created) part.occurrencesCreated += 1;
      }
      if (alreadyMaterialized) {
        // Durably finished — advance past it without consuming budget.
        await advanceIfContiguous(cand.localDate);
        attempted += 1;
        continue;
      }

      if (budget.companyUnitsRemaining <= 0 || budget.planUnitsRemaining <= 0) break;
      const done = await this.fanOutOccurrence(plan.companyId, occurrenceId, budget);
      part.tasksCreated += done.tasksCreated;
      part.exclusionsRecorded += done.exclusionsRecorded;
      if (done.completed) part.occurrencesCompleted += 1;
      if (done.failure !== undefined) {
        part.errors.push({
          planId: plan.id,
          occurrenceId,
          message: done.failure.message,
          class: done.failure.class,
        });
      }
      attempted += 1;
      if (done.completed) {
        // Ordered contiguous advance — the date is durably finished.
        await advanceIfContiguous(cand.localDate);
      } else {
        // Incomplete — the watermark holds; the next tick resumes in phase 1
        // and re-examines this date here. Later cycles stay owed + bounded.
        break;
      }
    }
    return { ...part, errors: part.errors };
  }

  /** Revision-aware candidate generation: every historical cycle resolves
   *  against the immutable revision whose effective window contains its due
   *  instant. Windows partition time — the latest schedule is never applied
   *  retrospectively. Where two windows would yield the same civil cycle
   *  date (timezone/shape boundary), the EARLIER revision's claim wins —
   *  logical cycles never duplicate around revision boundaries. */
  private revisionAwareCandidates(
    plan: PlanRow,
    windows: RevisionWindow[],
    lookaheadHorizon: Date,
  ): {
    localDate: string;
    window: RevisionWindow;
    inst: ReturnType<typeof resolveOccurrenceInstants>;
  }[] {
    const watermark = plan.materializedThroughDate;
    const scanBudget =
      this.limits.occurrenceBatchPerPlanTick + this.limits.missedBatchPerPlanTick + 10;
    const byDate = new Map<
      string,
      {
        localDate: string;
        window: RevisionWindow;
        inst: ReturnType<typeof resolveOccurrenceInstants>;
      }
    >();
    for (const window of windows) {
      const sched = window.snap.schedule;
      const scanFrom = watermark !== null ? nextLocalDate(watermark) : sched.startDate;
      const from = scanFrom < sched.startDate ? sched.startDate : scanFrom;
      const dates = occurrenceDates(sched, from, scanBudget);
      let windowExhausted = false;
      const isFirstWindow = window.revisionNo === windows[0]?.revisionNo;
      for (const d of dates) {
        if (windowExhausted) break;
        const inst = resolveOccurrenceInstants(d.localDate, sched, window.snap.timezone);
        // Belongs-to-window test by due instant: later revisions own only
        // cycles due at/after their effective boundary — earlier cycles
        // belong to the predecessor revision, never to the new schedule
        // retrospectively. The FIRST revision has no lower bound: nothing
        // precedes it, and the activation boundary (not the revision
        // creation instant) decides which early cycles are obligations —
        // a same-activation-date cycle whose due time already passed is
        // still owed.
        if (!isFirstWindow && inst.dueAtUtc < window.effectiveFrom) continue;
        if (window.effectiveTo !== null && inst.dueAtUtc >= window.effectiveTo) {
          // Civil dates ascend monotonically within one timezone, so nothing
          // later in this window can belong to it either.
          windowExhausted = true;
          continue;
        }
        if (inst.dueAtUtc > lookaheadHorizon) {
          windowExhausted = true;
          continue;
        }
        // First claim wins — revision windows are processed oldest-first,
        // so a boundary date can never duplicate a logical cycle.
        if (!byDate.has(d.localDate)) {
          byDate.set(d.localDate, { localDate: d.localDate, window, inst });
        }
      }
    }
    return [...byDate.values()].sort((a, b) =>
      a.localDate === b.localDate ? 0 : a.localDate < b.localDate ? -1 : 1,
    );
  }

  /** Durable state of one logical cycle date. */
  private async cycleState(
    plan: PlanRow,
    localDate: string,
  ): Promise<
    { kind: 'empty' } | { kind: 'live'; id: string; status: string } | { kind: 'terminal' }
  > {
    const rows = await this.prisma.machineInspectionOccurrence.findMany({
      where: { companyId: plan.companyId, planId: plan.id, occurrenceDate: localDate },
      select: { id: true, status: true },
    });
    const live = rows.find((r) => r.status === 'PENDING' || r.status === 'MATERIALIZED');
    if (live !== undefined) return { kind: 'live', id: live.id, status: live.status };
    if (rows.length > 0) return { kind: 'terminal' };
    return { kind: 'empty' };
  }

  /** Forward-only watermark advance — never rewinds across edits, so a
   *  consumed cycle can never regenerate. Called ONLY from the ordered
   *  phase-2 scan past durably-finished dates. */
  private async advanceWatermark(plan: PlanRow, date: string): Promise<void> {
    await this.prisma.machineInspectionPlan.updateMany({
      where: {
        id: plan.id,
        companyId: plan.companyId,
        OR: [{ materializedThroughDate: null }, { materializedThroughDate: { lt: date } }],
      },
      data: { materializedThroughDate: date },
    });
    if (plan.materializedThroughDate === null || plan.materializedThroughDate < date) {
      plan.materializedThroughDate = date;
    }
  }

  /** Record a beyond-window missed cycle — attributed to the revision that
   *  owned the cycle. Idempotent: returns true whenever the durable row
   *  exists afterwards (whether written here or by a racing worker), so the
   *  watermark always advances and nothing ever loops. */
  private async recordMissedCycle(
    plan: PlanRow,
    cand: {
      localDate: string;
      window: RevisionWindow;
      inst: ReturnType<typeof resolveOccurrenceInstants>;
    },
    part: { errors: MaterializationError[] },
  ): Promise<boolean> {
    const existing = await this.prisma.machineInspectionOccurrence.findFirst({
      where: {
        companyId: plan.companyId,
        planId: plan.id,
        occurrenceDate: cand.localDate,
        lineageNo: 0,
      },
      select: { id: true, status: true },
    });
    if (existing !== null) return true;
    try {
      await this.prisma.machineInspectionOccurrence.create({
        data: {
          companyId: plan.companyId,
          planId: plan.id,
          planRevisionId: cand.window.revisionId,
          occurrenceDate: cand.localDate,
          lineageNo: 0,
          timezone: cand.window.snap.timezone,
          dueAtUtc: cand.inst.dueAtUtc,
          deadlineAtUtc: cand.inst.deadlineAtUtc,
          dstAdjustment: cand.inst.dstAdjustment,
          machineCount: 0,
          status: 'MISSED',
          skipSummaryJson: {
            reason: 'BEYOND_CATCHUP_WINDOW',
            detail:
              'the cycle passed unmaterialized beyond the bounded catch-up window — recorded as audit truth with zero fan-out, never silently advanced past',
          },
        },
      });
      return true;
    } catch (e) {
      // Auto-commit single insert: a racing worker's row now exists — the
      // miss is durably recorded either way, so the watermark may advance.
      if ((e as { code?: string }).code === 'P2002') return true;
      part.errors.push({
        planId: plan.id,
        message: `missed-cycle recording failed: ${e instanceof Error ? e.message : String(e)}`,
        class: classifyBatchFailure(e),
      });
      return false;
    }
  }

  private async createOccurrenceIfAbsent(
    plan: PlanRow,
    cand: {
      localDate: string;
      window: RevisionWindow;
      inst: ReturnType<typeof resolveOccurrenceInstants>;
    },
  ): Promise<{ id: string; created: boolean }> {
    const existing = await this.prisma.machineInspectionOccurrence.findFirst({
      where: {
        companyId: plan.companyId,
        planId: plan.id,
        occurrenceDate: cand.localDate,
        status: { in: ['PENDING', 'MATERIALIZED'] },
      },
      select: { id: true },
    });
    if (existing !== null) return { id: existing.id, created: false };
    try {
      const row = await this.prisma.machineInspectionOccurrence.create({
        data: {
          companyId: plan.companyId,
          planId: plan.id,
          planRevisionId: cand.window.revisionId,
          occurrenceDate: cand.localDate,
          lineageNo: 0,
          timezone: cand.window.snap.timezone,
          dueAtUtc: cand.inst.dueAtUtc,
          deadlineAtUtc: cand.inst.deadlineAtUtc,
          dstAdjustment: cand.inst.dstAdjustment,
          status: 'PENDING',
        },
      });
      return { id: row.id, created: true };
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002') {
        const winner = await this.prisma.machineInspectionOccurrence.findFirst({
          where: {
            companyId: plan.companyId,
            planId: plan.id,
            occurrenceDate: cand.localDate,
            status: { in: ['PENDING', 'MATERIALIZED'] },
          },
          select: { id: true },
        });
        if (winner !== null) return { id: winner.id, created: false };
        return { id: '', created: false };
      }
      throw e;
    }
  }

  /** Resumable fan-out of one occurrence in bounded per-batch transactions.
   *  Budget-governed: at most machineBatchesPerOccurrenceTick batches per
   *  invocation, and never beyond the plan/company unit budgets — a large
   *  occurrence spreads across ticks instead of starving others. */
  private async fanOutOccurrence(
    companyId: string,
    occurrenceId: string,
    budget: TickBudget,
  ): Promise<{
    completed: boolean;
    tasksCreated: number;
    exclusionsRecorded: number;
    failure?: { message: string; class: BatchFailureClass };
  }> {
    const result: {
      completed: boolean;
      tasksCreated: number;
      exclusionsRecorded: number;
      failure?: { message: string; class: BatchFailureClass };
    } = { completed: false, tasksCreated: 0, exclusionsRecorded: 0 };
    const occ = await this.prisma.machineInspectionOccurrence.findFirst({
      where: { id: occurrenceId, companyId },
    });
    if (occ === null) return result;
    if (occ.status === 'MATERIALIZED') {
      result.completed = true;
      return result;
    }
    if (occ.status !== 'PENDING') return result;
    // CENTRAL suspension enforcement: durable suspension state is checked
    // here — the single funnel every automatic processing path
    // (pending-resume, creation-scan, and any future caller) must pass
    // through — never only in one phase. A suspended occurrence receives
    // no automatic task or exclusion writes until an authorized recovery
    // clears the durable suspension after the underlying problem is fixed.
    if (occ.fanoutSuspendedAt !== null) {
      result.failure = {
        message: `fan-out suspended since ${occ.fanoutSuspendedAt.toISOString()} after ${occ.fanoutAttempts} consecutive batch failures — automatic processing requires authorized recovery`,
        class: 'PERSISTENT',
      };
      return result;
    }

    const revision = await this.prisma.machineInspectionPlanRevision.findFirst({
      where: { companyId, id: occ.planRevisionId },
    });
    if (revision === null) return result;
    const snap = revision.snapshotJson as unknown as PlanSnapshot;

    // ---- Stable selection snapshot — evaluated ONCE at the documented
    // occurrence selection cutoff. selectionInitializedAt is the explicit
    // initialization marker: null means never evaluated; non-null means the
    // array (even when intentionally empty) is FINAL. The write is
    // conditional on the occurrence still being PENDING and uninitialized —
    // a stale worker can never modify a superseded/materialized row, and
    // two overlapping workers converge on exactly one snapshot.
    let selected = occ.selectedMachineIds;
    if (occ.selectionInitializedAt === null) {
      const evaluated = await this.evaluateSelection(companyId, snap);
      const won = await this.prisma.$executeRaw`
        UPDATE "MachineInspectionOccurrence"
        SET "selectedMachineIds" = ${evaluated}::uuid[],
            "selectionInitializedAt" = now()
        WHERE "id" = ${occurrenceId}::uuid AND "companyId" = ${companyId}::uuid
          AND "status" = 'PENDING'
          AND "selectionInitializedAt" IS NULL`;
      await signalRawWrite(this.prisma, companyId, ['dom:machinery']);
      if (won === 0) {
        const reloaded = await this.prisma.machineInspectionOccurrence.findFirst({
          where: { id: occurrenceId, companyId },
          select: { selectedMachineIds: true, status: true, selectionInitializedAt: true },
        });
        if (reloaded?.status !== 'PENDING') return result;
        if (reloaded.selectionInitializedAt === null) return result; // retry next tick
        selected = reloaded.selectedMachineIds;
      } else {
        selected = evaluated;
      }
    }

    if (selected.length === 0) {
      // Honest empty selection — FINAL by the initialization marker, never
      // re-expanded by later fleet growth. Completes with zero tasks.
      const completed = await this.completeOccurrence(companyId, occ, 0, {}, snap);
      result.completed = completed;
      return result;
    }

    // ---- Diff snapshot against durable progress — tasks and exclusions
    // ARE the progress record; no separate cursor can diverge.
    const counts0 = await this.progressCounts(companyId, occurrenceId);
    const remaining = selected.filter(
      (id) => !counts0.taskMachines.has(id) && !counts0.exclusionMachines.has(id),
    );

    if (remaining.length > 0) {
      let batchesThisTick = budget.occurrenceBatches.get(occurrenceId) ?? 0;
      for (let i = 0; i < remaining.length; i += this.limits.machineBatchSize) {
        // Per-occurrence batch budget (shared across both processing phases
        // of this tick) + plan/company unit budgets — the invocation is
        // never unbounded regardless of fleet size.
        if (batchesThisTick >= this.limits.machineBatchesPerOccurrenceTick) return result;
        if (budget.companyUnitsRemaining <= 0 || budget.planUnitsRemaining <= 0) return result;
        const batch = remaining.slice(i, i + this.limits.machineBatchSize);
        let batchOutcome;
        try {
          batchOutcome = await this.prisma.$transaction(async (tx) => {
            // Serialization with supersession/edits: lock the occurrence row
            // FOR UPDATE inside the batch transaction. Consistent lock
            // ordering — occurrence before task rows — makes edit-vs-fanout
            // races impossible; a superseded occurrence can never gain tasks.
            const locked = await tx.$queryRaw<
              { id: string; status: string; fanoutSuspendedAt: Date | null }[]
            >`
              SELECT "id", "status", "fanoutSuspendedAt" FROM "MachineInspectionOccurrence"
              WHERE "id" = ${occurrenceId}::uuid AND "companyId" = ${companyId}::uuid
              FOR UPDATE`;
            const live = locked[0];
            // Protected-write-path revalidation: the occurrence row lock is
            // the serialization point — a suspension recorded since the
            // entry read, or a concurrent supersession, stops the batch
            // here with zero writes.
            if (live?.status !== 'PENDING' || live.fanoutSuspendedAt !== null) {
              return { stopped: true, tasks: 0, exclusions: 0 };
            }
            return this.fanOutBatch(tx, companyId, occurrenceId, batch, snap, {
              dueAtUtc: occ.dueAtUtc,
              deadlineAtUtc: occ.deadlineAtUtc,
            });
          });
        } catch (err) {
          // Failure honesty: classify, count, surface. The batch rolled back
          // atomically — prior batches stay durable, nothing partial exists.
          const failureClass = classifyBatchFailure(err);
          const message = err instanceof Error ? err.message : String(err);
          await this.recordFanoutFailure(companyId, occurrenceId, failureClass, message);
          // Expected concurrency is normal overlap — the next tick rediffs
          // against the winner's rows and converges; it is not an error.
          if (failureClass !== 'CONCURRENCY') {
            result.failure = { message, class: failureClass };
          }
          return result;
        }
        batchesThisTick += 1;
        budget.occurrenceBatches.set(occurrenceId, batchesThisTick);
        result.tasksCreated += batchOutcome.tasks;
        result.exclusionsRecorded += batchOutcome.exclusions;
        budget.planUnitsRemaining -= batchOutcome.tasks + batchOutcome.exclusions;
        budget.companyUnitsRemaining -= batchOutcome.tasks + batchOutcome.exclusions;
        if (batchOutcome.stopped) return result;
        if (batchOutcome.tasks + batchOutcome.exclusions > 0) {
          // Success resets the consecutive-failure counter.
          await this.resetFanoutFailures(companyId, occurrenceId);
        }
      }
    }

    // Verify completion against durable truth, then close the occurrence.
    const counts = await this.progressCounts(companyId, occurrenceId);
    const allAccounted = selected.every(
      (id) => counts.taskMachines.has(id) || counts.exclusionMachines.has(id),
    );
    if (!allAccounted) return result; // budget-exhausted or concurrent writer — next tick
    // `occ.selectedMachineIds` is the STALE pre-snapshot read when the
    // snapshot was written in this invocation — the compliance evaluation
    // must bind the selection actually fanned out.
    const completed = await this.completeOccurrence(
      companyId,
      { ...occ, selectedMachineIds: selected },
      counts.tasks,
      counts.exclusions,
      snap,
    );
    result.completed = completed;
    return result;
  }

  /** Best-effort failure accounting on the occurrence row — auto-commit,
   *  never inside the failed batch transaction. */
  private async recordFanoutFailure(
    companyId: string,
    occurrenceId: string,
    failureClass: BatchFailureClass,
    message: string,
  ): Promise<void> {
    try {
      // Expected concurrency noise is not a failure signal — overlapping
      // workers are normal and convergent.
      if (failureClass === 'CONCURRENCY') return;
      // Atomic increment + durable suspension marking in one statement:
      // once the consecutive count reaches the threshold the row itself
      // carries the suspension truth — every service instance agrees
      // regardless of its own limit configuration, and automatic
      // processing stops until authorized recovery.
      await this.prisma.$executeRaw`
        UPDATE "MachineInspectionOccurrence"
        SET "fanoutAttempts" = "fanoutAttempts" + 1,
            "lastFanoutError" = ${`${failureClass}: ${message.slice(0, 900)}`},
            "fanoutSuspendedAt" = CASE
              WHEN "fanoutAttempts" + 1 >= ${this.limits.fanoutSuspensionThreshold}
                THEN COALESCE("fanoutSuspendedAt", now())
              ELSE "fanoutSuspendedAt"
            END
        WHERE "id" = ${occurrenceId}::uuid
          AND "companyId" = ${companyId}::uuid
          AND "status" = 'PENDING'`;
      await signalRawWrite(this.prisma, companyId, ['dom:machinery']);
    } catch {
      // Accounting failure never masks the original error.
    }
  }

  private async resetFanoutFailures(companyId: string, occurrenceId: string): Promise<void> {
    try {
      // Success resets consecutive-failure accounting — but NEVER clears a
      // durable suspension: once suspended, only authorized recovery can.
      await this.prisma.machineInspectionOccurrence.updateMany({
        where: { id: occurrenceId, companyId, fanoutAttempts: { gt: 0 } },
        data: { fanoutAttempts: 0, lastFanoutError: null },
      });
    } catch {
      // Best-effort — never blocks progress.
    }
  }

  private async progressCounts(companyId: string, occurrenceId: string) {
    const [tasks, exclusions] = await Promise.all([
      this.prisma.machineInspectionTask.findMany({
        where: { companyId, occurrenceId },
        select: { machineId: true },
      }),
      this.prisma.machineInspectionOccurrenceExclusion.findMany({
        where: { companyId, occurrenceId },
        select: { machineId: true, reason: true },
      }),
    ]);
    const exclusionCounts: Record<string, number> = {};
    for (const e of exclusions) {
      exclusionCounts[e.reason] = (exclusionCounts[e.reason] ?? 0) + 1;
    }
    return {
      tasks: tasks.length,
      exclusions: exclusionCounts,
      taskMachines: new Set(tasks.map((t) => t.machineId)),
      exclusionMachines: new Set(exclusions.map((e) => e.machineId)),
    };
  }

  /** Conditional completion transition — returns true ONLY when the
   *  PENDING → MATERIALIZED update actually landed. A superseded, cancelled,
   *  or concurrently-completed occurrence yields a zero-row update: no
   *  progress is recorded and the caller receives an accurate negative.
   *  The watermark is NOT written here — it advances only in the ordered
   *  phase-2 scan, so this transition can never strand intermediate cycles. */
  private async completeOccurrence(
    companyId: string,
    occ: {
      id: string;
      planId: string;
      occurrenceDate: string;
      selectedMachineIds: string[];
    },
    machineCount: number,
    skipSummary: Record<string, number>,
    snap: PlanSnapshot,
  ): Promise<boolean> {
    // W-9 honesty: strengthened mandatory requirements surface at
    // materialization — computed live, recorded on the occurrence, never
    // silently claimed adequate. Evaluation failure is recorded, not hidden.
    let unsupported: unknown = null;
    try {
      const evaln = await this.planService.evaluateCompliance(
        companyId,
        occ.selectedMachineIds,
        snap.purpose,
        snap.schedule,
      );
      if (evaln.unsupported.length > 0 || evaln.mandatory.status === 'VIOLATION') {
        unsupported = {
          unsupported: evaln.unsupported,
          mandatoryStatus: evaln.mandatory.status,
          violations: evaln.mandatory.violations,
        };
      }
    } catch (err) {
      this.log('materialization compliance evaluation failure — recorded as unevaluated', {
        companyId,
        occurrenceId: occ.id,
        error: err instanceof Error ? err.message : String(err),
      });
      unsupported = { evaluationError: true };
    }
    const transitioned = await this.prisma.machineInspectionOccurrence.updateMany({
      where: { id: occ.id, companyId, status: 'PENDING' },
      data: {
        status: 'MATERIALIZED',
        machineCount,
        skipSummaryJson: skipSummary,
        ...(unsupported !== null
          ? { unsupportedRequirementSummaryJson: unsupported as Prisma.InputJsonValue }
          : {}),
      },
    });
    return transitioned.count > 0;
  }

  /** One bounded batch inside its caller's transaction — the caller holds
   *  the occurrence row lock, so supersession cannot interleave. Batched
   *  lookups — no per-machine avoidable queries. */
  private async fanOutBatch(
    tx: Tx,
    companyId: string,
    occurrenceId: string,
    machineIds: string[],
    snap: PlanSnapshot,
    instants: { dueAtUtc: Date; deadlineAtUtc: Date },
  ): Promise<{ stopped: boolean; tasks: number; exclusions: number }> {
    const machines = await tx.machine.findMany({
      where: { companyId, id: { in: machineIds } },
      select: {
        id: true,
        code: true,
        departmentId: true,
        siteId: true,
        projectId: true,
        status: true,
        registerState: true,
      },
    });
    const byId = new Map(machines.map((m) => [m.id, m]));

    const periodic = PERIODIC_PURPOSES.has(snap.purpose);
    const [openPlacements, activeHolds, openTasks] = await Promise.all([
      periodic
        ? tx.machinePlacement.findMany({
            where: { companyId, machineId: { in: machineIds }, status: 'OPEN' },
            select: { machineId: true },
          })
        : Promise.resolve([]),
      periodic
        ? tx.machineSafetyHold.findMany({
            where: { companyId, machineId: { in: machineIds }, status: 'ACTIVE' },
            select: { machineId: true },
          })
        : Promise.resolve([]),
      tx.machineInspectionTask.findMany({
        where: {
          companyId,
          machineId: { in: machineIds },
          purpose: snap.purpose,
          status: { in: [...OPEN_TASK_STATUSES] },
          NOT: { occurrenceId },
        },
        select: { machineId: true, id: true },
      }),
    ]);
    const placementMachines = new Set(openPlacements.map((p) => p.machineId));
    const holdMachines = new Set(activeHolds.map((h) => h.machineId));
    const openTaskByMachine = new Map(openTasks.map((t) => [t.machineId, t.id]));

    let tasks = 0;
    let exclusions = 0;
    for (const machineId of machineIds) {
      const machine = byId.get(machineId);
      const exclusion = evaluateExclusion(machine, snap, {
        placementMachines,
        holdMachines,
        openTaskByMachine,
      });
      if (exclusion !== null) {
        // No catch-and-continue: a unique-collision means a concurrent
        // worker owns this machine — the batch rolls back and the next tick
        // rediffs. Exactly-once is never in doubt.
        await tx.machineInspectionOccurrenceExclusion.create({
          data: {
            companyId,
            occurrenceId,
            machineId,
            reason: exclusion.reason,
            detail: exclusion.detail,
          },
        });
        exclusions += 1;
        continue;
      }
      if (machine === undefined) continue; // unreachable — exclusion covers it
      const created = await this.inspectionService.createScheduledTaskInTx(tx, {
        companyId,
        machine: {
          id: machine.id,
          code: machine.code,
          departmentId: machine.departmentId,
          siteId: machine.siteId,
          projectId: machine.projectId,
        },
        purpose: snap.purpose,
        occurrenceId,
        assignmentRule: snap.assignmentRule,
        dueAt: instants.dueAtUtc,
        deadlineAt: instants.deadlineAtUtc,
      });
      if (created.created) {
        tasks += 1;
        // B2-3: durable reminder rows commit in the SAME batch transaction
        // as the task — a task never exists without its reminder truth, and
        // deterministic event keys make replay structurally impossible.
        if (this.reminders !== undefined) {
          await this.reminders.createRowsForTaskInTx(tx, {
            companyId,
            taskId: created.taskId,
            occurrenceId,
            dueAtUtc: instants.dueAtUtc,
            policy: snap.reminderPolicy,
          });
        }
      }
    }
    return { stopped: false, tasks, exclusions };
  }

  /** The documented occurrence selection cutoff — evaluated exactly once at
   *  fan-out start: frozen selections use the recorded set verbatim (a frozen
   *  machine that left the site yields an explicit TRANSFERRED_OUT outcome,
   *  never a silent rewrite); dynamic selections evaluate live membership at
   *  this instant and freeze it onto the occurrence row. */
  private async evaluateSelection(companyId: string, snap: PlanSnapshot): Promise<string[]> {
    if (snap.frozenMachineIds !== null) return [...snap.frozenMachineIds].sort();
    const sel = snap.machineSelection;
    if (sel.mode === 'MACHINE_LIST') return [...(sel.machineIds ?? [])].sort();
    if (sel.mode === 'CATEGORY') {
      const rows = await this.prisma.machine.findMany({
        where: {
          companyId,
          siteId: snap.siteId,
          status: 'REGISTERED',
          categoryId: { in: sel.categoryIds ?? [] },
        },
        select: { id: true },
        orderBy: { id: 'asc' },
      });
      return rows.map((r) => r.id);
    }
    const rows = await this.prisma.machine.findMany({
      where: { companyId, siteId: snap.siteId, status: 'REGISTERED' },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    return rows.map((r) => r.id);
  }
}

/** Purpose-aware exclusion evaluation (pure). Garage placement and safety
 *  holds suppress ONLY calendar-periodic purposes — repair/clearance
 *  inspections (POST_REPAIR, RELOCATION_REASSEMBLY) are never suppressed by
 *  the very conditions requiring them. */
export function evaluateExclusion(
  machine:
    | {
        id: string;
        siteId: string;
        status: string;
        registerState: string | null;
      }
    | undefined,
  snap: PlanSnapshot,
  ctx: {
    placementMachines: Set<string>;
    holdMachines: Set<string>;
    openTaskByMachine: Map<string, string>;
  },
): { reason: string; detail: string } | null {
  if (machine === undefined) {
    return {
      reason: 'NOT_REGISTERED',
      detail:
        'the machine no longer exists in this company — the obligation is recorded, never silently dropped',
    };
  }
  if (machine.status !== 'REGISTERED' || machine.registerState === 'RETIRED') {
    return {
      reason: 'NOT_REGISTERED',
      detail: `machine is ${machine.status}${machine.registerState !== null ? `/${machine.registerState}` : ''} — only REGISTERED machines receive scheduled inspections`,
    };
  }
  if (machine.siteId !== snap.siteId) {
    return {
      reason: 'TRANSFERRED_OUT',
      detail:
        'the machine is no longer at the plan’s site — recorded explicitly; the frozen selection is never silently rewritten and started work is never erased',
    };
  }
  const periodic = PERIODIC_PURPOSES.has(snap.purpose);
  if (periodic && ctx.placementMachines.has(machine.id)) {
    return {
      reason: 'IN_GARAGE',
      detail:
        'machine is in garage/workshop/offsite placement — periodic inspections are deferred, never silently suppressed for repair or clearance purposes',
    };
  }
  if (periodic && ctx.holdMachines.has(machine.id)) {
    return {
      reason: 'SAFETY_HOLD',
      detail:
        'an active safety hold defers periodic inspections — follow-up inspections required for repair or clearance are never suppressed',
    };
  }
  const openTaskId = ctx.openTaskByMachine.get(machine.id);
  if (openTaskId !== undefined) {
    return {
      reason: 'OPEN_TASK_EXISTS',
      detail: `an unfinished same-purpose task ${openTaskId} already exists — it never counts as completion of this cycle, which is recorded as its own obligation`,
    };
  }
  return null;
}
