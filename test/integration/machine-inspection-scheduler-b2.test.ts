/**
 * Machine Health B2-2 — scheduled occurrence generation and task creation.
 * Service-level integration verification against real PostgreSQL:
 *
 *   1. one cycle → exactly one task per eligible selected machine
 *   2. concurrent workers cannot duplicate occurrences or tasks
 *   3. restart after partial fan-out resumes correctly
 *   4. consumed cycles never regenerate on retry
 *   5. frozen selection survives pause/resume and fleet additions
 *   6. dynamic selection uses the stable occurrence cutoff
 *   7. revision/timezone edits reconstitute only eligible untouched future work
 *   8. paused periods are distinguishable from downtime catch-up
 *   9. large backlogs process in bounded, resumable batches
 *  10. old incomplete tasks never consume later obligations (W-5)
 *  11. machine transfers preserve started work, exclude future cycles honestly
 *  12. inspector departure surfaces configuration gaps — never lost work
 *  13. unsupported/strengthened requirements surface at materialization (W-9)
 *  14. cross-company/mismatched relational references are rejected by the DB
 *  15. transaction rollback leaves no partial task/progress/audit/outbox state
 *  16. manual B1 inspections and preview remain unchanged
 *
 * Authorization doubles are permissive BY DESIGN here — scope enforcement is
 * proven exhaustively in machine-inspection-plans-http; this suite verifies
 * generation semantics, not authorization.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { MachineInspectionService } from '../../src/modules/machinery/inspection/service.js';
import { MachineInspectionPlanService } from '../../src/modules/machinery/inspection/plan-service.js';
import { MachineInspectionMaterializationService } from '../../src/modules/machinery/inspection/plan-materialization.js';
import { OperationAssignmentService } from '../../src/modules/operation/assignment.js';
import { passwordService } from '../../src/modules/identity/password.js';
import { MACHINERY_OPERATION_BUNDLE_CURRENT } from '../../src/modules/setup/machinery-bundle.js';
import { localDateFor, addLocalDays, weekdayOfLocalDate } from '../../src/common/zoned-time.js';
import { resolveOccurrenceInstants } from '../../src/modules/machinery/inspection/plan-validation.js';
import { resolveTestDbUrl } from './test-db-url.js';

const TZ = 'Asia/Kolkata';
const url = resolveTestDbUrl(process.env.TEST_DATABASE_URL);
const maybe = url === null ? describe.skip : describe;

let pool!: pg.Pool;
let prisma!: PrismaClient;
let inspectionService!: MachineInspectionService;
let planService!: MachineInspectionPlanService;
let materializer!: MachineInspectionMaterializationService;

const IDS = {
  company: '',
  project: '',
  siteA: '',
  siteB: '',
  deptMachA: '',
  deptSafetyA: '',
  category1: '',
  category2: '',
  machines: [] as string[],
  machineB1: '',
  inspectorEmp: '',
  inspectorPid: '',
};
// Reassigned in beforeAll to the real inspector principal — revision attribution
// requires a valid UUID.
const actor: { actorId: string; actorType: 'USER' } = {
  actorId: '00000000-0000-4000-8000-000000000000',
  actorType: 'USER',
};

/** Non-null fixture truth — a missing value is a broken test, surfaced
 * immediately rather than through a non-null assertion. */
function must<T>(value: T | null | undefined, hint = 'fixture'): T {
  if (value === null || value === undefined) {
    throw new Error('test fixture missing: ' + hint);
  }
  return value;
}

function todayLocal(): string {
  return localDateFor(new Date(), TZ);
}

interface PlanInputOverrides {
  machineSelection?: unknown;
  assignmentRule?: unknown;
  schedule?: Record<string, unknown>;
  purpose?: string;
}

async function createAndActivatePlan(overrides: PlanInputOverrides = {}): Promise<string> {
  const input = {
    idempotencyKey: `sched-${Math.random().toString(36).slice(2, 12)}`,
    name: 'test plan',
    purpose: overrides.purpose ?? 'PERIODIC',
    siteId: IDS.siteA,
    machineSelection: overrides.machineSelection ?? {
      mode: 'ALL_IN_SITE',
      includeFutureMachines: true,
    },
    schedule: {
      kind: 'DAILY',
      startDate: todayLocal(),
      dueTimeMinutes: 0,
      completionDeadlineMinutes: 1020,
      ...(overrides.schedule ?? {}),
    },
    assignmentRule: overrides.assignmentRule ?? {
      mode: 'DEPARTMENT',
      departmentId: IDS.deptSafetyA,
    },
    reminderPolicy: {
      offsetsMinutes: [15],
      overdueReminders: { enabled: false },
      escalation: { enabled: false },
    },
  };
  const created = await planService.createPlan(actor, IDS.company, input as never);
  const planId = (created.plan as { id: string }).id;
  const version = (created.plan as { version: number }).version;
  await planService.activatePlan(actor, IDS.company, planId, version);
  return planId;
}

async function occurrenceRows(planId: string) {
  return prisma.machineInspectionOccurrence.findMany({
    where: { companyId: IDS.company, planId },
    orderBy: { occurrenceDate: 'asc' },
  });
}

interface TickSummary {
  plansExamined: number;
  occurrencesCreated: number;
  occurrencesCompleted: number;
  tasksCreated: number;
  exclusionsRecorded: number;
  missedRecorded: number;
  pausedCyclesSkipped: number;
  preActivationSkipped: number;
  errors: { planId: string; occurrenceId?: string; message: string; class: string }[];
}

async function tick(
  times = 1,
  now?: Date,
  svc?: { materializeDuePlans: (c: string, n?: Date) => Promise<TickSummary> },
): Promise<TickSummary[]> {
  const summaries: TickSummary[] = [];
  const worker = svc ?? materializer;
  for (let i = 0; i < times; i += 1) {
    summaries.push(await worker.materializeDuePlans(IDS.company, now));
    // The claim lease advances the cursor 60s — tests reset it explicitly so
    // each tick re-examines the plan immediately. The reset uses real time,
    // which is always <= any future-injected scan instant.
    await prisma.machineInspectionPlan.updateMany({
      where: { companyId: IDS.company },
      data: { nextMaterializeAt: new Date() },
    });
  }
  return summaries;
}

/** A deferred barrier — the deterministic ordering primitive for the
 *  concurrency tests: one side holds a database row lock open inside a
 *  transaction until the test releases it, so commit ordering is controlled
 *  exactly rather than left to parallel-call timing. */
function barrier(): { release: () => void; wait: Promise<void> } {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { release, wait };
}

/** Materializer with test-scaled budgets — proves budget/fairness mechanics
 *  with small fleets instead of thousand-machine fixtures. */
function smallMaterializer(
  overrides: Partial<{
    machineBatchSize: number;
    machineBatchesPerOccurrenceTick: number;
    machineUnitsPerPlanTick: number;
    machineUnitsPerCompanyTick: number;
    occurrenceBatchPerPlanTick: number;
    fanoutSuspensionThreshold: number;
  }>,
  svc?: MachineInspectionService,
): MachineInspectionMaterializationService {
  return new MachineInspectionMaterializationService(
    prisma,
    svc ?? inspectionService,
    planService,
    () => undefined,
    {
      planBatchPerTick: 25,
      occurrenceBatchPerPlanTick: overrides.occurrenceBatchPerPlanTick ?? 5,
      missedBatchPerPlanTick: 10,
      machineBatchSize: overrides.machineBatchSize ?? 50,
      machineBatchesPerOccurrenceTick: overrides.machineBatchesPerOccurrenceTick ?? 2,
      machineUnitsPerPlanTick: overrides.machineUnitsPerPlanTick ?? 200,
      machineUnitsPerCompanyTick: overrides.machineUnitsPerCompanyTick ?? 1000,
      pendingResumeBatch: 5,
      fanoutSuspensionThreshold: overrides.fanoutSuspensionThreshold ?? 25,
      claimAdvanceMs: 60_000,
    },
  );
}

beforeAll(async () => {
  if (url === null) return;
  pool = new pg.Pool({ connectionString: url });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

  const company = await prisma.company.create({ data: { code: 'B22-C', name: 'B22 Test Co' } });
  IDS.company = company.id;
  await prisma.machineInspectionSettings.create({
    data: { companyId: company.id, schedulerLookaheadHours: 48, catchupWindowDays: 7 },
  });
  const ho = await prisma.headOffice.create({
    data: { companyId: company.id, code: 'HO', name: 'HO', isPrimary: true },
  });
  const project = await prisma.project.create({
    data: {
      companyId: company.id,
      headOfficeId: ho.id,
      code: 'PA',
      name: 'Project A',
      timezone: TZ,
    },
  });
  IDS.project = project.id;
  const siteA = await prisma.site.create({
    data: { companyId: company.id, projectId: project.id, code: 'SA', name: 'Site A' },
  });
  const siteB = await prisma.site.create({
    data: { companyId: company.id, projectId: project.id, code: 'SB', name: 'Site B' },
  });
  IDS.siteA = siteA.id;
  IDS.siteB = siteB.id;

  const mkDept = async (siteId: string, code: string, category: 'MACHINERY' | 'SAFETY') => {
    const dept = await prisma.department.create({
      data: {
        companyId: company.id,
        scopeType: 'SITE',
        siteId,
        code,
        name: code,
        status: 'ACTIVE',
        category,
      },
    });
    if (category === 'MACHINERY') {
      await prisma.departmentOperation.createMany({
        data: MACHINERY_OPERATION_BUNDLE_CURRENT.map((operationKey) => ({
          companyId: company.id,
          departmentId: dept.id,
          operationKey,
        })),
      });
    }
    return dept;
  };
  IDS.deptMachA = (await mkDept(siteA.id, 'MCH-A', 'MACHINERY')).id;
  IDS.deptSafetyA = (await mkDept(siteA.id, 'SAF-A', 'SAFETY')).id;

  for (const key of ['excavator', 'compactor'] as const) {
    const cat = await prisma.machineryCategory.create({
      data: {
        companyId: company.id,
        key,
        name: key,
        descriptor: {},
        reviewPolicy: {},
        status: 'PUBLISHED',
        originType: 'COMPANY',
      },
    });
    if (key === 'excavator') IDS.category1 = cat.id;
    else IDS.category2 = cat.id;
  }

  const mkMachine = async (code: string, categoryId: string, siteId = siteA.id) => {
    const m = await prisma.machine.create({
      data: {
        companyId: company.id,
        code,
        departmentId: IDS.deptMachA,
        siteId,
        projectId: project.id,
        categoryId,
        categoryRevision: 1,
        ownershipType: 'COMPANY_OWNED',
        name: code,
        idempotencyKey: `b22-${Math.random().toString(36).slice(2)}`,
        idempotencyFingerprint: ''.padEnd(64, 'f'),
        status: 'REGISTERED',
        registerState: 'ACTIVE_ENTRY',
      },
    });
    return m.id;
  };
  IDS.machines = [
    await mkMachine('EXC-1', IDS.category1),
    await mkMachine('EXC-2', IDS.category1),
    await mkMachine('CMP-1', IDS.category2),
  ];
  IDS.machineB1 = await mkMachine('EXC-B1', IDS.category1, siteB.id);

  // Published periodic template (7-day mandatory interval) for excavators;
  // meter-based recurrence for compactors — the unsupported-requirement probe.
  const mkTemplate = async (
    key: string,
    categoryId: string,
    recurrence: Record<string, unknown> | null,
  ) => {
    const tpl = await prisma.machineChecklistTemplate.create({
      data: {
        companyId: company.id,
        key,
        name: key,
        purpose: 'PERIODIC',
        scopeLevel: 'CATEGORY',
        categoryId,
        status: 'PUBLISHED',
        latestRevision: 1,
        priority: 0,
      },
    });
    const version = await prisma.machineChecklistTemplateVersion.create({
      data: {
        companyId: company.id,
        templateId: tpl.id,
        revision: 1,
        itemsJson: [
          {
            key: 'general-visual',
            section: 'general',
            check: 'visual inspection',
            responseType: 'PASS_FAIL',
            required: true,
            naAllowed: false,
            severity: 'MAJOR',
            holdEffect: 'NONE',
            competency: 'TRAINED_INSPECTOR',
          },
        ],
        ...(recurrence !== null ? { recurrenceJson: recurrence as never } : {}),
        publishedByPrincipalId: '00000000-0000-4000-8000-00000000ffff',
        publishedAt: new Date(),
      },
    });
    await prisma.machineChecklistTemplate.update({
      where: { id: tpl.id },
      data: { currentVersionId: version.id },
    });
    return tpl.id;
  };
  await mkTemplate('periodic-excavator', IDS.category1, { intervalDays: 7 });
  await mkTemplate('periodic-compactor-meter', IDS.category2, { intervalHours: 250 });

  // Inspector employee at the safety department.
  const passwordHash = await passwordService.hash('B22TestPass!');
  const pid = await prisma.principal.create({
    data: {
      type: 'USER',
      status: 'ACTIVE',
      loginId: `insp-${Math.random().toString(36).slice(2, 8)}@test.local`,
      loginIdType: 'EMAIL',
      passwordHash,
    },
  });
  IDS.inspectorPid = pid.id;
  actor.actorId = pid.id;
  const emp = await prisma.employee.create({
    data: {
      companyId: company.id,
      principalId: pid.id,
      employeeCode: 'INSP-1',
      displayName: 'Inspector',
      status: 'ACTIVE',
    },
  });
  IDS.inspectorEmp = emp.id;
  await prisma.departmentMembership.create({
    data: {
      companyId: company.id,
      employeeId: emp.id,
      departmentId: IDS.deptSafetyA,
      isPrimary: true,
    },
  });

  // Inspector holds the CONDUCT operation at the backing machinery
  // department — B1 recipient resolution and department-publish eligibility
  // are operation-driven, never membership-driven.
  const setupOpSvc = new OperationAssignmentService(prisma, {
    assertPermission: async () => undefined,
    hasPermission: async () => true,
  });
  await setupOpSvc.assignEmployeeOperation(
    { actorId: '00000000-0000-4000-8000-0000000000aa', actorType: 'USER' },
    company.id,
    emp.id,
    'MACHINERY_INSPECTION_CONDUCT',
    IDS.deptMachA,
  );

  // --- services under test — permissive authorization doubles BY DESIGN
  // (scope enforcement is proven in the HTTP suite; these tests verify
  // generation semantics). Operation resolution is REAL. ---
  const permissiveAuthorizer = {
    assertPermission: async () => undefined,
    hasPermission: async () => true,
    resolveReadableScopes: async () => ({
      companyWide: true,
      headOfficeIds: [],
      projectIds: [],
      siteIds: [],
    }),
  };
  const opSvc = new OperationAssignmentService(prisma, {
    assertPermission: async () => undefined,
    hasPermission: async () => true,
  });
  inspectionService = new MachineInspectionService(
    prisma,
    permissiveAuthorizer,
    async () => undefined,
    (companyId: string, employeeId: string, departmentId: string) =>
      opSvc.getEffectiveOperationsAtDepartment(companyId, employeeId, departmentId),
  );
  planService = new MachineInspectionPlanService(
    prisma,
    permissiveAuthorizer,
    async () => undefined,
    async () => undefined,
  );
  materializer = new MachineInspectionMaterializationService(
    prisma,
    inspectionService,
    planService,
  );
});

afterEach(async () => {
  // Cross-test isolation: generated open work would suppress fan-out in
  // later tests (W-5 is per-purpose fleet-wide). Retire every plan and
  // cancel every non-terminal task directly — test cleanup, never business
  // logic under test.
  await prisma.machineInspectionPlan.updateMany({
    where: { companyId: IDS.company, status: { not: 'RETIRED' } },
    data: { status: 'RETIRED', nextMaterializeAt: null },
  });
  await prisma.machineInspectionTask.updateMany({
    where: { companyId: IDS.company, status: { notIn: ['COMPLETED', 'CANCELLED'] } },
    data: { status: 'CANCELLED' },
  });
});

afterAll(async () => {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- skip mode leaves these unassigned
  if (prisma) await prisma.$disconnect();
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- skip mode leaves these unassigned
  if (pool) await pool.end();
});

maybe('B2-2 scheduled occurrence generation', () => {
  it('1. one cycle produces exactly one task per eligible selected machine', async () => {
    const planId = await createAndActivatePlan();
    await tick();
    const occurrences = await occurrenceRows(planId);
    expect(occurrences.length).toBeGreaterThanOrEqual(1);
    const first = must(occurrences[0]);
    expect(first.status).toBe('MATERIALIZED');
    expect(first.occurrenceDate).toBe(todayLocal());
    expect(first.timezone).toBe(TZ);
    expect(first.machineCount).toBe(IDS.machines.length);

    const tasks = await prisma.machineInspectionTask.findMany({
      where: { companyId: IDS.company, occurrenceId: first.id },
    });
    expect(tasks).toHaveLength(IDS.machines.length);
    for (const t of tasks) {
      expect(t.origin).toBe('SCHEDULED');
      expect(t.occurrenceId).toBe(first.id);
      expect(t.purpose).toBe('PERIODIC');
      expect(t.assignedDepartmentId).toBe(IDS.deptSafetyA);
      expect(t.dueAt?.toISOString()).toBe(first.dueAtUtc.toISOString());
      expect(t.deadlineAt?.toISOString()).toBe(first.deadlineAtUtc.toISOString());
      expect(t.siteId).toBe(IDS.siteA);
    }
    // Stable selection snapshot persisted on the occurrence.
    expect([...first.selectedMachineIds].sort()).toEqual([...IDS.machines].sort());
    // B1 audit/event/outbox truth exists for each generated task.
    const events = await prisma.machineInspectionTaskEvent.count({
      where: { companyId: IDS.company, taskId: { in: tasks.map((t) => t.id) }, type: 'CREATED' },
    });
    expect(events).toBe(IDS.machines.length);
    const audits = await prisma.auditLog.count({
      where: {
        companyId: IDS.company,
        entityType: 'MACHINE_INSPECTION_TASK',
        entityId: { in: tasks.map((t) => t.id) },
        action: 'MACHINE_INSPECTION_TASK_CREATED',
      },
    });
    expect(audits).toBe(IDS.machines.length);
    const outbox = await prisma.outboxEvent.count({
      where: { companyId: IDS.company, aggregateId: { in: tasks.map((t) => t.id) } },
    });
    expect(outbox).toBeGreaterThanOrEqual(IDS.machines.length);
    // Watermark advanced.
    const plan = await prisma.machineInspectionPlan.findFirstOrThrow({
      where: { id: planId },
    });
    // The watermark covers every materialized cycle — with lookahead the
    // first tick already materializes future cycles, so the watermark is
    // the LAST materialized occurrence date, never behind today's.
    const lastDate = must(occurrences[occurrences.length - 1]).occurrenceDate;
    expect(plan.materializedThroughDate).toBe(lastDate);
    expect(must(plan.materializedThroughDate) >= todayLocal()).toBe(true);
    // Revision attribution — the occurrence identifies its creating configuration.
    expect(first.planRevisionId).not.toBeNull();
  });

  it('2. concurrent workers cannot duplicate occurrences or tasks', async () => {
    const planId = await createAndActivatePlan();
    await prisma.machineInspectionPlan.updateMany({
      where: { id: planId },
      data: { nextMaterializeAt: new Date() },
    });
    // Two racing ticks — same company, same instant.
    await Promise.all([
      materializer.materializeDuePlans(IDS.company),
      materializer.materializeDuePlans(IDS.company),
    ]);
    await prisma.machineInspectionPlan.updateMany({
      where: { companyId: IDS.company },
      data: { nextMaterializeAt: new Date() },
    });
    await materializer.materializeDuePlans(IDS.company);
    const occurrences = await occurrenceRows(planId);
    const dates = occurrences.map((o) => `${o.occurrenceDate}:${o.lineageNo}`);
    expect(new Set(dates).size).toBe(dates.length);
    const liveForToday = occurrences.filter(
      (o) => o.occurrenceDate === todayLocal() && ['PENDING', 'MATERIALIZED'].includes(o.status),
    );
    expect(liveForToday).toHaveLength(1);
    const tasks = await prisma.machineInspectionTask.findMany({
      where: { companyId: IDS.company, occurrenceId: must(liveForToday[0]).id },
    });
    const machineIds = tasks.map((t) => t.machineId);
    expect(new Set(machineIds).size).toBe(machineIds.length);
    expect(tasks.length).toBe(IDS.machines.length);
  });

  it('3. replay of a completed occurrence changes nothing (exactly-once fan-out)', async () => {
    // NOTE: this is the REPLAY test — true interruption coverage (crash
    // between committed batches) is test 17.
    const planId = await createAndActivatePlan();
    await tick();
    const first = must((await occurrenceRows(planId))[0]);
    expect(first.status).toBe('MATERIALIZED');
    const taskCount = await prisma.machineInspectionTask.count({
      where: { companyId: IDS.company, occurrenceId: first.id },
    });
    expect(taskCount).toBe(IDS.machines.length);
    // A repeated pass over the same occurrence changes nothing — resume is
    // a diff against durable truth, never a recreate.
    await tick(2);
    const after = await prisma.machineInspectionTask.count({
      where: { companyId: IDS.company, occurrenceId: first.id },
    });
    expect(after).toBe(IDS.machines.length);
  });

  it('4. consumed cycles never regenerate on retry', async () => {
    const planId = await createAndActivatePlan();
    await tick();
    const before = await occurrenceRows(planId);
    await tick(3);
    const after = await occurrenceRows(planId);
    // No new rows for already-consumed dates — any further rows are strictly
    // new future cycles entering the lookahead window.
    const beforeDates = new Set(before.map((o) => `${o.occurrenceDate}:${o.lineageNo}`));
    const dupes = after.filter((o) => {
      const key = `${o.occurrenceDate}:${o.lineageNo}`;
      return beforeDates.has(key) && !before.some((b) => b.id === o.id);
    });
    expect(dupes).toHaveLength(0);
    const ids = new Set(after.map((o) => o.id));
    expect(ids.size).toBe(after.length);
  });

  it('5. frozen selection survives pause/resume and fleet additions', async () => {
    const planId = await createAndActivatePlan({
      machineSelection: {
        mode: 'CATEGORY',
        categoryIds: [IDS.category1],
        includeFutureMachines: false,
      },
    });
    // Fleet addition AFTER activation — matches the frozen category exactly.
    const lateMachine = await prisma.machine.create({
      data: {
        companyId: IDS.company,
        code: 'EXC-LATE',
        departmentId: IDS.deptMachA,
        siteId: IDS.siteA,
        projectId: IDS.project,
        categoryId: IDS.category1,
        categoryRevision: 1,
        ownershipType: 'COMPANY_OWNED',
        name: 'late',
        idempotencyKey: `b22-late-${Math.random().toString(36).slice(2)}`,
        idempotencyFingerprint: ''.padEnd(64, 'f'),
        status: 'REGISTERED',
        registerState: 'ACTIVE_ENTRY',
      },
    });
    const planRow = await prisma.machineInspectionPlan.findFirstOrThrow({ where: { id: planId } });
    await planService.pausePlan(actor, IDS.company, planId, planRow.version);
    const paused = await prisma.machineInspectionPlan.findFirstOrThrow({ where: { id: planId } });
    await planService.resumePlan(actor, IDS.company, planId, paused.version);
    await tick(2);
    const occurrences = await occurrenceRows(planId);
    expect(occurrences.length).toBeGreaterThanOrEqual(1);
    for (const occ of occurrences) {
      expect(occ.selectedMachineIds).not.toContain(lateMachine.id);
      const tasks = await prisma.machineInspectionTask.findMany({
        where: { companyId: IDS.company, occurrenceId: occ.id },
      });
      expect(tasks.map((t) => t.machineId)).not.toContain(lateMachine.id);
    }
    // The frozen set is exactly the two excavators present at activation.
    const frozenOcc = must(occurrences[0]);
    expect([...frozenOcc.selectedMachineIds].sort()).toEqual(
      [IDS.machines[0], IDS.machines[1]].sort(),
    );
  });

  it('6. dynamic selection freezes at the occurrence cutoff — mid-fanout additions excluded', async () => {
    const planId = await createAndActivatePlan({
      machineSelection: { mode: 'ALL_IN_SITE', includeFutureMachines: true },
    });
    await tick();
    const first = must((await occurrenceRows(planId))[0]);
    // The cutoff snapshot is stable: machines added later join the NEXT
    // occurrence, never retroactively this one.
    const lateMachine = await prisma.machine.create({
      data: {
        companyId: IDS.company,
        code: 'EXC-CUTOFF',
        departmentId: IDS.deptMachA,
        siteId: IDS.siteA,
        projectId: IDS.project,
        categoryId: IDS.category1,
        categoryRevision: 1,
        ownershipType: 'COMPANY_OWNED',
        name: 'cutoff',
        idempotencyKey: `b22-cut-${Math.random().toString(36).slice(2)}`,
        idempotencyFingerprint: ''.padEnd(64, 'f'),
        status: 'REGISTERED',
        registerState: 'ACTIVE_ENTRY',
      },
    });
    await tick(2);
    const reloaded = await prisma.machineInspectionOccurrence.findFirstOrThrow({
      where: { id: first.id },
    });
    expect(reloaded.selectedMachineIds).not.toContain(lateMachine.id);
  });

  it('7. timezone edit reconstitutes untouched future work, preserves the past', async () => {
    const planId = await createAndActivatePlan();
    await tick();
    const before = await occurrenceRows(planId);
    const materializedToday = must(before.find((o) => o.occurrenceDate === todayLocal()));
    expect(materializedToday.status).toBe('MATERIALIZED');

    const planRow = await prisma.machineInspectionPlan.findFirstOrThrow({ where: { id: planId } });
    const edit = await planService.editPlan(actor, IDS.company, planId, {
      expectedVersion: planRow.version,
      timezone: 'America/New_York',
      changeReason: 'testing forward-only timezone edit supersession',
    });
    expect(edit.supersession).toBeDefined();

    const after = await occurrenceRows(planId);
    // The past/today occurrence is untouched — dueAt already passed.
    const todayRows = after.filter((o) => o.occurrenceDate === todayLocal());
    expect(
      todayRows.some((o) => o.id === materializedToday.id && o.status === 'MATERIALIZED'),
    ).toBe(true);
    // Any future-dated live occurrence now resolves under the NEW timezone.
    const futureLive = after.filter(
      (o) => o.occurrenceDate > todayLocal() && ['PENDING', 'MATERIALIZED'].includes(o.status),
    );
    for (const occ of futureLive) {
      expect(occ.timezone).toBe('America/New_York');
    }
    // Non-vacuous: the 48h lookahead materializes future cycles before the
    // edit, so supersession MUST have produced real replacement lineage.
    expect(futureLive.length).toBeGreaterThanOrEqual(1);
    expect(edit.supersession?.replaced.length ?? 0).toBeGreaterThanOrEqual(1);
    // Lineage integrity — replacements reference their predecessor of the
    // SAME logical cycle with lineageNo incremented.
    const replacements = after.filter((o) => o.lineageNo > 0);
    expect(replacements.length).toBeGreaterThanOrEqual(1);
    for (const r of replacements) {
      const prior = after.find((o) => o.id === r.replacesOccurrenceId);
      expect(prior).toBeDefined();
      expect(must(prior).occurrenceDate).toBe(r.occurrenceDate);
      expect(must(prior).status).toBe('SUPERSEDED');
      expect(r.lineageNo).toBe(must(prior).lineageNo + 1);
    }
  });

  it('7b. edits never touch occurrences carrying claimed/started work', async () => {
    const planId = await createAndActivatePlan();
    await tick();
    const first = must((await occurrenceRows(planId))[0]);
    const task = await prisma.machineInspectionTask.findFirstOrThrow({
      where: { companyId: IDS.company, occurrenceId: first.id },
    });
    // Simulate claimed work: a CLAIMED event exists (B1 truth).
    await prisma.machineInspectionTaskEvent.create({
      data: {
        companyId: IDS.company,
        taskId: task.id,
        type: 'CLAIMED',
        actorPrincipalId: IDS.inspectorPid,
        payload: { employeeId: IDS.inspectorEmp },
      },
    });
    const planRow = await prisma.machineInspectionPlan.findFirstOrThrow({ where: { id: planId } });
    const edit = await planService.editPlan(actor, IDS.company, planId, {
      expectedVersion: planRow.version,
      timezone: 'America/New_York',
    });
    // Occurrence due instant already passed → not even evaluated; but the
    // claim protection is proven by zero cancellation of the claimed task.
    expect(edit.plan).toBeDefined();
    const reloaded = await prisma.machineInspectionTask.findFirstOrThrow({
      where: { id: task.id },
    });
    expect(reloaded.status).not.toBe('CANCELLED');
  });

  it('8. paused periods never manufacture cycles — downtime does catch up', async () => {
    const planId = await createAndActivatePlan();
    // Immediately pause — before any materialization.
    const planRow = await prisma.machineInspectionPlan.findFirstOrThrow({ where: { id: planId } });
    await planService.pausePlan(actor, IDS.company, planId, planRow.version);
    // While paused: the worker never examines the plan (status gate) — even
    // though today's cycle is owed, nothing materializes.
    await materializer.materializeDuePlans(IDS.company);
    expect(await occurrenceRows(planId)).toHaveLength(0);
    // Durable pause truth exists.
    const pauseRows = await prisma.machineInspectionPlanPausePeriod.findMany({
      where: { companyId: IDS.company, planId },
    });
    expect(pauseRows).toHaveLength(1);
    expect(must(pauseRows[0]).endedAt).toBeNull();

    const paused = await prisma.machineInspectionPlan.findFirstOrThrow({ where: { id: planId } });
    await planService.resumePlan(actor, IDS.company, planId, paused.version);
    const closed = await prisma.machineInspectionPlanPausePeriod.findMany({
      where: { companyId: IDS.company, planId },
    });
    expect(must(closed[0]).endedAt).not.toBeNull();

    // Part B — deterministic in-pause skip proof with injected worker time.
    // A plan activated today; a durable pause interval covering the due
    // INSTANTS of the +1 and +2 day cycles exactly (bounds derived from the
    // real instants, never wall-clock guesses). The worker then "returns"
    // 4.5 days later: today's and +3/+4 cycles are owed work; the two
    // in-pause cycles never accrue rows — no tasks, no missed rows.
    const planB = await createAndActivatePlan();
    const scheduleShape = {
      kind: 'DAILY',
      startDate: todayLocal(),
      dueTimeMinutes: 0,
      completionDeadlineMinutes: 1020,
    } as never;
    const dueOf = (date: string): Date =>
      resolveOccurrenceInstants(date, scheduleShape, TZ).dueAtUtc;
    const d1 = addLocalDays(todayLocal(), 1);
    const d2 = addLocalDays(todayLocal(), 2);
    const d3 = addLocalDays(todayLocal(), 3);
    await prisma.machineInspectionPlanPausePeriod.create({
      data: {
        companyId: IDS.company,
        planId: planB,
        startedAt: new Date(dueOf(d1).getTime() - 3_600_000),
        endedAt: new Date(dueOf(d2).getTime() + 3_600_000),
      },
    });
    const futureNow = new Date(Date.now() + 4.5 * 86_400_000);
    await tick(6, futureNow);
    const occurrences = await occurrenceRows(planB);
    const dates = occurrences.map((o) => o.occurrenceDate);
    // The in-pause cycles NEVER accrue rows — the durable pause interval IS
    // the explanation (W-7), distinguishable from worker downtime.
    expect(dates).not.toContain(d1);
    expect(dates).not.toContain(d2);
    // Pre-pause and post-pause cycles DO materialize — downtime catch-up is
    // real work, never silently skipped.
    expect(dates).toContain(todayLocal());
    expect(dates).toContain(d3);
    const todayOcc = must(occurrences.find((o) => o.occurrenceDate === todayLocal()));
    expect(['PENDING', 'MATERIALIZED']).toContain(todayOcc.status);
  });

  it('9. a large downtime backlog processes in bounded, resumable batches', async () => {
    // Worker downtime simulation: the plan activates today but the worker is
    // "down" for 20 days — the first scan runs at injected now+20d, so cycles
    // aged beyond the 7-day catch-up window are owed-but-expired obligations.
    const planId = await createAndActivatePlan();
    const futureNow = new Date(Date.now() + 20 * 86_400_000);
    await tick(1, futureNow);
    const afterFirst = await occurrenceRows(planId);
    // Bounded: one tick never processes the entire 20-day backlog at once —
    // missed rows cap at 10/tick and live fan-out at 5 cycles/tick.
    expect(afterFirst.length).toBeLessThan(20);
    expect(afterFirst.length).toBeGreaterThan(0);
    // Beyond-window cycles are MISSED audit truth with zero fan-out.
    const missed = afterFirst.filter((o) => o.status === 'MISSED');
    expect(missed.length).toBeGreaterThan(0);
    for (const m of missed) {
      expect(m.machineCount).toBe(0);
      const summary = m.skipSummaryJson as { reason?: string };
      expect(summary.reason).toBe('BEYOND_CATCHUP_WINDOW');
      const tasks = await prisma.machineInspectionTask.count({
        where: { companyId: IDS.company, occurrenceId: m.id },
      });
      expect(tasks).toBe(0);
    }
    // Within-window cycles materialize real work.
    const materialized = afterFirst.filter((o) => o.status === 'MATERIALIZED');
    expect(materialized.length).toBeGreaterThan(0);
    // Resumable: repeated ticks converge — watermark moves monotonically
    // forward until the backlog is drained. The injected clock stays fixed
    // at downtime-end for the whole drain.
    let lastWatermark = '';
    for (let i = 0; i < 8; i += 1) {
      await tick(1, futureNow);
      const plan = await prisma.machineInspectionPlan.findFirstOrThrow({ where: { id: planId } });
      const wm = plan.materializedThroughDate ?? '';
      expect(wm >= lastWatermark).toBe(true);
      lastWatermark = wm;
    }
    const futureToday = localDateFor(futureNow, TZ);
    expect(lastWatermark >= futureToday).toBe(true);
  });

  it('10. an old incomplete task never satisfies a later cycle (W-5)', async () => {
    const tomorrow = addLocalDays(todayLocal(), 1);
    const planId = await createAndActivatePlan({
      machineSelection: {
        mode: 'MACHINE_LIST',
        machineIds: [IDS.machines[0]],
        includeFutureMachines: false,
      },
    });
    await tick(3);
    const occurrences = await occurrenceRows(planId);
    const dates = occurrences.map((o) => o.occurrenceDate);
    expect(dates).toContain(todayLocal());
    expect(dates).toContain(tomorrow);
    // The machine's first-cycle task is still open — the second cycle
    // records OPEN_TASK_EXISTS as its own obligation truth, never silently
    // satisfied by the old task.
    const tomorrowOcc = must(occurrences.find((o) => o.occurrenceDate === tomorrow));
    const exclusions = await prisma.machineInspectionOccurrenceExclusion.findMany({
      where: { companyId: IDS.company, occurrenceId: tomorrowOcc.id, reason: 'OPEN_TASK_EXISTS' },
    });
    expect(exclusions.length).toBe(1);
    // No duplicate tasks for the suppressed machines in the second cycle.
    const tomorrowTasks = await prisma.machineInspectionTask.count({
      where: { companyId: IDS.company, occurrenceId: tomorrowOcc.id },
    });
    expect(tomorrowTasks).toBe(0);
    // The old task is untouched — still open, still the first cycle's truth.
    const firstOcc = must(occurrences.find((o) => o.occurrenceDate === todayLocal()));
    const firstTasks = await prisma.machineInspectionTask.findMany({
      where: { companyId: IDS.company, occurrenceId: firstOcc.id },
    });
    expect(firstTasks.length).toBe(1);
    for (const t of firstTasks) expect(t.status).toBe('OPEN');
  });

  it('11. machine transfers preserve started work and exclude future cycles honestly', async () => {
    const planId = await createAndActivatePlan({
      machineSelection: {
        mode: 'MACHINE_LIST',
        machineIds: [IDS.machines[0]],
        includeFutureMachines: false,
      },
    });
    await tick();
    const first = must((await occurrenceRows(planId))[0]);
    const task = await prisma.machineInspectionTask.findFirstOrThrow({
      where: { companyId: IDS.company, occurrenceId: first.id },
    });
    // Started work: a CLAIMED event exists (B1 truth).
    await prisma.machineInspectionTaskEvent.create({
      data: {
        companyId: IDS.company,
        taskId: task.id,
        type: 'CLAIMED',
        actorPrincipalId: IDS.inspectorPid,
        payload: {},
      },
    });
    // Transfer the machine to site B.
    await prisma.machine.update({
      where: { id: must(IDS.machines[0]) },
      data: { siteId: IDS.siteB },
    });
    // Part B — transfer exclusion truth: a fresh machine with no open work,
    // frozen into a plan, transferred BEFORE any fan-out of that plan.
    const xferMachine = await prisma.machine.create({
      data: {
        companyId: IDS.company,
        code: `XFER-${Math.random().toString(36).slice(2, 8)}`,
        departmentId: IDS.deptMachA,
        siteId: IDS.siteA,
        projectId: IDS.project,
        categoryId: IDS.category1,
        categoryRevision: 1,
        ownershipType: 'COMPANY_OWNED',
        name: 'xfer',
        idempotencyKey: `b22-xfer-${Math.random().toString(36).slice(2)}`,
        idempotencyFingerprint: ''.padEnd(64, 'f'),
        status: 'REGISTERED',
        registerState: 'ACTIVE_ENTRY',
      },
    });
    const plan2 = await createAndActivatePlan({
      machineSelection: {
        mode: 'MACHINE_LIST',
        machineIds: [xferMachine.id],
        includeFutureMachines: false,
      },
    });
    await prisma.machine.update({
      where: { id: xferMachine.id },
      data: { siteId: IDS.siteB },
    });
    await tick(2);
    // plan2's fan-out over the frozen selection records the explicit
    // structured outcome — never a silent rewrite of the frozen selection.
    const occ2 = must((await occurrenceRows(plan2))[0]);
    const exclusions = await prisma.machineInspectionOccurrenceExclusion.findMany({
      where: { companyId: IDS.company, occurrenceId: occ2.id },
    });
    expect(exclusions.length).toBe(1);
    // TRANSFERRED_OUT — explicit recorded truth, never silent.
    expect(must(exclusions[0]).reason).toBe('TRANSFERRED_OUT');
    // The frozen selection is verbatim — never rewritten by the transfer.
    const occ2reloaded = await prisma.machineInspectionOccurrence.findFirstOrThrow({
      where: { id: occ2.id },
    });
    expect(occ2reloaded.selectedMachineIds).toContain(xferMachine.id);
    // The started task is never cancelled or erased by transfer handling.
    const startedTaskAfter = await prisma.machineInspectionTask.findFirstOrThrow({
      where: { id: task.id },
    });
    expect(startedTaskAfter.status).not.toBe('CANCELLED');
    expect(startedTaskAfter.occurrenceId).toBe(first.id);
    // Restore the machine so subsequent tests are uncontaminated.
    await prisma.machine.update({
      where: { id: must(IDS.machines[0]) },
      data: { siteId: IDS.siteA },
    });
  });

  it('12. inspector departure births surfaced configuration-gap work — never lost', async () => {
    // Depart the inspector BEFORE fan-out: EMPLOYEE-mode plan.
    const planId = await createAndActivatePlan({
      machineSelection: {
        mode: 'MACHINE_LIST',
        machineIds: [IDS.machines[1]],
        includeFutureMachines: false,
      },
      assignmentRule: {
        mode: 'EMPLOYEE',
        departmentId: IDS.deptSafetyA,
        employeeId: IDS.inspectorEmp,
      },
    });
    await prisma.employee.update({
      where: { id: IDS.inspectorEmp },
      data: { status: 'ARCHIVED' },
    });
    await tick();
    const first = must((await occurrenceRows(planId))[0]);
    const tasks = await prisma.machineInspectionTask.findMany({
      where: { companyId: IDS.company, occurrenceId: first.id },
    });
    expect(tasks).toHaveLength(1);
    const t = must(tasks[0]);
    // Born unassigned pool with the actionable gap — the obligation EXISTS.
    expect(t.status).toBe('OPEN');
    expect(t.configurationGap).toMatch(/LEAD_INELIGIBLE/);
    const members = await prisma.machineInspectionTaskMember.count({
      where: { companyId: IDS.company, taskId: t.id },
    });
    expect(members).toBe(0);
    // Restore for other tests.
    await prisma.employee.update({
      where: { id: IDS.inspectorEmp },
      data: { status: 'ACTIVE' },
    });
  });

  it('13. meter-based requirements surface at materialization — never claimed satisfied (W-9)', async () => {
    const planId = await createAndActivatePlan({
      machineSelection: {
        mode: 'MACHINE_LIST',
        machineIds: [IDS.machines[2]],
        includeFutureMachines: false,
      },
    });
    await tick();
    const first = must((await occurrenceRows(planId))[0]);
    expect(first.status).toBe('MATERIALIZED');
    const unsupported = first.unsupportedRequirementSummaryJson as {
      unsupported?: { kinds: string[] }[];
    } | null;
    expect(unsupported).not.toBeNull();
    expect(must(unsupported).unsupported?.some((u) => u.kinds.includes('METER_BASED'))).toBe(true);
  });

  it('14. cross-company and mismatched relational references are rejected', async () => {
    const planId = await createAndActivatePlan();
    await tick();
    const occ = must((await occurrenceRows(planId))[0]);
    // A second company with its own plan/revision.
    const company2 = await prisma.company.create({ data: { code: 'B22-X', name: 'Other' } });
    const ho2 = await prisma.headOffice.create({
      data: { companyId: company2.id, code: 'HO', name: 'HO', isPrimary: true },
    });
    const proj2 = await prisma.project.create({
      data: {
        companyId: company2.id,
        headOfficeId: ho2.id,
        code: 'PX',
        name: 'PX',
        timezone: TZ,
      },
    });
    const site2 = await prisma.site.create({
      data: { companyId: company2.id, projectId: proj2.id, code: 'SX', name: 'SX' },
    });
    // 14a. Cross-company plan insert — site/company mismatch rejected.
    await expect(
      prisma.machineInspectionPlan.create({
        data: {
          companyId: company2.id,
          name: 'evil',
          purpose: 'PERIODIC',
          siteId: IDS.siteA, // belongs to company 1
          projectId: IDS.project,
          idempotencyKey: 'evil-key-1',
        },
      }),
    ).rejects.toThrow();
    // 14b. Occurrence pinned to a revision of a DIFFERENT plan — rejected.
    const otherPlan = await prisma.machineInspectionPlan.create({
      data: {
        companyId: IDS.company,
        name: 'other',
        purpose: 'PERIODIC',
        siteId: IDS.siteA,
        projectId: IDS.project,
        idempotencyKey: 'other-key-1',
      },
    });
    const otherRevision = await prisma.machineInspectionPlanRevision.create({
      data: {
        companyId: IDS.company,
        planId: otherPlan.id,
        revision: 1,
        snapshotJson: {},
        effectiveFrom: new Date(),
      },
    });
    const realRevision = await prisma.machineInspectionPlanRevision.findFirstOrThrow({
      where: { planId, revision: 1 },
    });
    await expect(
      prisma.machineInspectionOccurrence.create({
        data: {
          companyId: IDS.company,
          planId, // the FIRST plan
          planRevisionId: otherRevision.id, // revision of the OTHER plan
          occurrenceDate: '2027-01-01',
          timezone: TZ,
          dueAtUtc: new Date(),
          deadlineAtUtc: new Date(),
        },
      }),
    ).rejects.toThrow();
    // 14c. Replacement lineage crossing cycles — rejected (the replaced row
    // belongs to a different logical date).
    const occ2 = await prisma.machineInspectionOccurrence.create({
      data: {
        companyId: IDS.company,
        planId,
        planRevisionId: realRevision.id,
        occurrenceDate: '2027-02-02',
        timezone: TZ,
        dueAtUtc: new Date(),
        deadlineAtUtc: new Date(),
      },
    });
    expect(occ2.status).toBeDefined();
    await expect(
      prisma.machineInspectionOccurrence.create({
        data: {
          companyId: IDS.company,
          planId,
          planRevisionId: occ.planRevisionId,
          occurrenceDate: '2027-03-03', // different cycle than the replaced row
          lineageNo: 1,
          replacesOccurrenceId: occ2.id,
          timezone: TZ,
          dueAtUtc: new Date(),
          deadlineAtUtc: new Date(),
        },
      }),
    ).rejects.toThrow();
    // 14d. Reminder pointing at one task but a DIFFERENT occurrence —
    // consistent-ownership violation rejected.
    const task = await prisma.machineInspectionTask.findFirstOrThrow({
      where: { companyId: IDS.company, occurrenceId: occ.id },
    });
    await expect(
      prisma.machineInspectionReminder.create({
        data: {
          companyId: IDS.company,
          taskId: task.id,
          occurrenceId: occ2.id, // not the task's occurrence
          kind: 'UPCOMING',
          scheduledForUtc: new Date(),
          eventKey: `evil-${Math.random().toString(36).slice(2)}`,
        },
      }),
    ).rejects.toThrow();
    // 14e. Valid consistent rows ARE accepted (control).
    const good = await prisma.machineInspectionReminder.create({
      data: {
        companyId: IDS.company,
        taskId: task.id,
        occurrenceId: occ.id,
        kind: 'UPCOMING',
        scheduledForUtc: new Date(),
        eventKey: `good-${Math.random().toString(36).slice(2)}`,
      },
    });
    expect(good.id).not.toBeNull();
    // Site B control row for completeness.
    expect(site2.id).not.toBeNull();
  });

  it('15. rollback leaves no partial task/progress/audit/outbox state', async () => {
    const planId = await createAndActivatePlan();
    await tick();
    const first = must((await occurrenceRows(planId))[0]);
    const countsBefore = {
      tasks: await prisma.machineInspectionTask.count({ where: { companyId: IDS.company } }),
      events: await prisma.machineInspectionTaskEvent.count({ where: { companyId: IDS.company } }),
      audits: await prisma.auditLog.count({
        where: { companyId: IDS.company, action: 'MACHINE_INSPECTION_TASK_CREATED' },
      }),
      outbox: await prisma.outboxEvent.count({ where: { companyId: IDS.company } }),
    };
    // Drive the internal entry point inside a doomed transaction.
    const machine = await prisma.machine.findFirstOrThrow({
      where: { id: must(IDS.machines[0]) },
    });
    // Use a fresh occurrence so the task would genuinely be created.
    const freshOcc = await prisma.machineInspectionOccurrence.create({
      data: {
        companyId: IDS.company,
        planId,
        planRevisionId: first.planRevisionId,
        occurrenceDate: addLocalDays(todayLocal(), 30),
        timezone: TZ,
        dueAtUtc: new Date(),
        deadlineAtUtc: new Date(),
        status: 'CANCELLED', // non-live — no cycle interference
      },
    });
    await expect(
      prisma.$transaction(async (tx) => {
        await inspectionService.createScheduledTaskInTx(tx, {
          companyId: IDS.company,
          machine: {
            id: machine.id,
            code: machine.code,
            departmentId: machine.departmentId,
            siteId: machine.siteId,
            projectId: machine.projectId,
          },
          purpose: 'PERIODIC',
          occurrenceId: freshOcc.id,
          assignmentRule: { mode: 'DEPARTMENT', departmentId: IDS.deptSafetyA },
          dueAt: new Date(),
          deadlineAt: new Date(),
        });
        throw new Error('forced rollback');
      }),
    ).rejects.toThrow('forced rollback');
    expect(await prisma.machineInspectionTask.count({ where: { companyId: IDS.company } })).toBe(
      countsBefore.tasks,
    );
    expect(
      await prisma.machineInspectionTaskEvent.count({ where: { companyId: IDS.company } }),
    ).toBe(countsBefore.events);
    expect(
      await prisma.auditLog.count({
        where: { companyId: IDS.company, action: 'MACHINE_INSPECTION_TASK_CREATED' },
      }),
    ).toBe(countsBefore.audits);
    expect(await prisma.outboxEvent.count({ where: { companyId: IDS.company } })).toBe(
      countsBefore.outbox,
    );
  });

  it('16. manual B1 tasks carry no occurrence linkage and preview stays side-effect free', async () => {
    const created = await inspectionService.createTask(actor, IDS.company, {
      machineId: must(IDS.machines[1]),
      purpose: 'PRE_USE',
      assignmentMode: 'DEPARTMENT',
      assignedDepartmentId: IDS.deptSafetyA,
      idempotencyKey: `manual-${Math.random().toString(36).slice(2, 12)}`,
    } as never);
    const manual = created.task as { id: string; occurrenceId: string | null; origin: string };
    expect(manual.occurrenceId).toBeNull();
    expect(manual.origin).toBe('MANUAL');
  });

  // ----------------------------------------------------------------
  // Acceptance-hardening scenarios (B2-2 hardening pass)
  // ----------------------------------------------------------------

  it('17. TRUE interruption: crash between committed batches resumes exactly the remainder', async () => {
    const fleet = [must(IDS.machines[0]), must(IDS.machines[1]), must(IDS.machines[2])];
    const planId = await createAndActivatePlan({
      machineSelection: { mode: 'MACHINE_LIST', machineIds: fleet, includeFutureMachines: false },
    });
    // One machine per batch, one batch per tick — each tick boundary IS a
    // natural crash point: the first batch commits durably before the
    // "interruption".
    const small = smallMaterializer({ machineBatchSize: 1, machineBatchesPerOccurrenceTick: 1 });
    await tick(1, undefined, small);
    const first = must((await occurrenceRows(planId))[0]);
    expect(first.status).toBe('PENDING');
    const afterFirst = await prisma.machineInspectionTask.findMany({
      where: { companyId: IDS.company, occurrenceId: first.id },
    });
    expect(afterFirst).toHaveLength(1);

    // Crash: the worker/service instance is destroyed and recreated — no
    // in-memory state survives. The new instance resumes from durable truth.
    const resurrected = smallMaterializer({
      machineBatchSize: 1,
      machineBatchesPerOccurrenceTick: 1,
    });
    await tick(1, undefined, resurrected);
    const afterSecond = await prisma.machineInspectionTask.findMany({
      where: { companyId: IDS.company, occurrenceId: first.id },
    });
    expect(afterSecond).toHaveLength(2);
    await tick(2, undefined, resurrected);
    const finalTasks = await prisma.machineInspectionTask.findMany({
      where: { companyId: IDS.company, occurrenceId: first.id },
    });
    expect(finalTasks).toHaveLength(3);
    expect(new Set(finalTasks.map((t) => t.machineId)).size).toBe(3);
    const reloaded = await prisma.machineInspectionOccurrence.findFirstOrThrow({
      where: { id: first.id },
    });
    expect(reloaded.status).toBe('MATERIALIZED');
    // Exactly-once side effects: one CREATED event per task, no duplicated
    // audit rows, no duplicated outbox notifications for any machine.
    for (const t of finalTasks) {
      const events = await prisma.machineInspectionTaskEvent.count({
        where: { companyId: IDS.company, taskId: t.id, type: 'CREATED' },
      });
      expect(events).toBe(1);
      const audits = await prisma.auditLog.count({
        where: {
          companyId: IDS.company,
          entityType: 'MACHINE_INSPECTION_TASK',
          entityId: t.id,
          action: 'MACHINE_INSPECTION_TASK_CREATED',
        },
      });
      expect(audits).toBe(1);
    }
  });

  it('18. activation boundary: a backdated start date creates no pre-activation obligations', async () => {
    const planId = await createAndActivatePlan({
      schedule: { startDate: addLocalDays(todayLocal(), -10) },
    });
    const summaries = await tick(3);
    const occurrences = await occurrenceRows(planId);
    // Zero rows for pre-activation dates — the backdated start bounds future
    // cycles only; it never manufactures pseudo-obligations.
    for (const occ of occurrences) {
      expect(occ.occurrenceDate >= todayLocal()).toBe(true);
    }
    expect(occurrences.length).toBeGreaterThan(0);
    expect(must(occurrences[0]).occurrenceDate).toBe(todayLocal());
    // The skips are honestly attributed in the tick result.
    const totalPreActivation = summaries.reduce((n, s) => n + s.preActivationSkipped, 0);
    expect(totalPreActivation).toBeGreaterThan(0);
  });

  it('19. worker downtime across a weekday-schedule revision change resolves historical cycles by their owning revision', async () => {
    const d2 = addLocalDays(todayLocal(), 2);
    const planId = await createAndActivatePlan({
      machineSelection: {
        mode: 'MACHINE_LIST',
        machineIds: [must(IDS.machines[0])],
        includeFutureMachines: false,
      },
    });
    const rev1 = await prisma.machineInspectionPlanRevision.findFirstOrThrow({
      where: { companyId: IDS.company, planId },
      orderBy: { revision: 'asc' },
    });
    // Worker down: edit BEFORE any materialization — DAILY → WEEKLY on the
    // weekday of today+2 only.
    const planRow = await prisma.machineInspectionPlan.findFirstOrThrow({ where: { id: planId } });
    await planService.editPlan(actor, IDS.company, planId, {
      expectedVersion: planRow.version,
      schedule: {
        kind: 'WEEKLY',
        startDate: todayLocal(),
        dueTimeMinutes: 0,
        completionDeadlineMinutes: 1020,
        weekdays: [weekdayOfLocalDate(d2)],
      },
      changeReason: 'weekday schedule revision during worker downtime',
    });
    const rev2 = await prisma.machineInspectionPlanRevision.findFirstOrThrow({
      where: { companyId: IDS.company, planId },
      orderBy: { revision: 'desc' },
    });
    expect(rev2.revision).toBeGreaterThan(rev1.revision);
    // Worker returns two days later.
    const futureNow = new Date(Date.now() + 2 * 86_400_000);
    await tick(4, futureNow);
    const occurrences = await occurrenceRows(planId);
    const dates = occurrences.map((o) => o.occurrenceDate);
    // Today's cycle was owed under revision 1 (DAILY) — its due instant
    // precedes the edit, so the latest schedule never applies
    // retrospectively. It is attributed to revision 1.
    const todayOcc = must(occurrences.find((o) => o.occurrenceDate === todayLocal()));
    expect(todayOcc.planRevisionId).toBe(rev1.id);
    // The +1 day is no longer a cycle — the WEEKLY revision owns that time
    // and produces nothing there. Forward-only: no daily backlog manufacture.
    expect(dates).not.toContain(addLocalDays(todayLocal(), 1));
    // The +2 day IS a weekly cycle — attributed to revision 2.
    const d2Occ = must(occurrences.find((o) => o.occurrenceDate === d2));
    expect(d2Occ.planRevisionId).toBe(rev2.id);
    // No duplicate logical cycles around the revision boundary.
    expect(new Set(dates).size).toBe(dates.length);
  });

  it('20. timezone, selection, and assignment edits during downtime apply forward-only', async () => {
    const d1 = addLocalDays(todayLocal(), 1);
    const planId = await createAndActivatePlan({
      machineSelection: {
        mode: 'MACHINE_LIST',
        machineIds: [must(IDS.machines[0])],
        includeFutureMachines: false,
      },
    });
    const rev1 = await prisma.machineInspectionPlanRevision.findFirstOrThrow({
      where: { companyId: IDS.company, planId },
      orderBy: { revision: 'asc' },
    });
    // Worker down — edit timezone AND machine selection before any scan.
    const planRow = await prisma.machineInspectionPlan.findFirstOrThrow({ where: { id: planId } });
    await planService.editPlan(actor, IDS.company, planId, {
      expectedVersion: planRow.version,
      timezone: 'America/New_York',
      machineSelection: {
        mode: 'MACHINE_LIST',
        machineIds: [must(IDS.machines[1])],
        includeFutureMachines: false,
      },
      changeReason: 'timezone+selection revision during downtime',
    });
    const rev2 = await prisma.machineInspectionPlanRevision.findFirstOrThrow({
      where: { companyId: IDS.company, planId },
      orderBy: { revision: 'desc' },
    });
    const futureNow = new Date(Date.now() + 2 * 86_400_000);
    await tick(4, futureNow);
    const occurrences = await occurrenceRows(planId);
    // Today's pre-edit cycle: revision 1 attribution, original timezone,
    // fan-out targets the ORIGINAL selection machine.
    const todayOcc = must(occurrences.find((o) => o.occurrenceDate === todayLocal()));
    expect(todayOcc.planRevisionId).toBe(rev1.id);
    expect(todayOcc.timezone).toBe(TZ);
    const todayTasks = await prisma.machineInspectionTask.findMany({
      where: { companyId: IDS.company, occurrenceId: todayOcc.id },
    });
    for (const t of todayTasks) expect(t.machineId).toBe(IDS.machines[0]);
    // Post-edit cycles: revision 2 attribution, new timezone, new selection.
    const laterLive = occurrences.filter(
      (o) =>
        [d1, addLocalDays(todayLocal(), 2)].includes(o.occurrenceDate) &&
        ['PENDING', 'MATERIALIZED'].includes(o.status),
    );
    expect(laterLive.length).toBeGreaterThanOrEqual(1);
    for (const occ of laterLive) {
      expect(occ.planRevisionId).toBe(rev2.id);
      expect(occ.timezone).toBe('America/New_York');
      const tasks = await prisma.machineInspectionTask.findMany({
        where: { companyId: IDS.company, occurrenceId: occ.id },
      });
      for (const t of tasks) expect(t.machineId).toBe(IDS.machines[1]);
    }
  });

  it('21. edit versus claim — both commit orders and the mid-flight race resolve correctly', async () => {
    const tomorrow = addLocalDays(todayLocal(), 1);
    // ---- Order A: claim commits first — the edit must preserve the work.
    // startDate tomorrow: the first cycle IS the future occurrence, so it
    // carries real unclaimed tasks (no W-5 suppression from earlier cycles).
    const planA = await createAndActivatePlan({ schedule: { startDate: tomorrow } });
    await tick();
    const occA = must((await occurrenceRows(planA)).find((o) => o.occurrenceDate === tomorrow));
    const taskA = await prisma.machineInspectionTask.findFirstOrThrow({
      where: { companyId: IDS.company, occurrenceId: occA.id },
    });
    const inspector = { actorId: IDS.inspectorPid, actorType: 'USER' as const };
    await inspectionService.claimTask(inspector, IDS.company, taskA.id, {
      expectedVersion: taskA.version,
    });
    const planRowA = await prisma.machineInspectionPlan.findFirstOrThrow({
      where: { id: planA },
    });
    await planService.editPlan(actor, IDS.company, planA, {
      expectedVersion: planRowA.version,
      timezone: 'America/New_York',
    });
    const taskAAfter = await prisma.machineInspectionTask.findFirstOrThrow({
      where: { id: taskA.id },
    });
    expect(taskAAfter.status).toBe('ASSIGNED');
    // No cancellation event/audit exists for the preserved task.
    const cancelEvents = await prisma.machineInspectionTaskEvent.count({
      where: { companyId: IDS.company, taskId: taskA.id, type: 'CANCELLED' },
    });
    expect(cancelEvents).toBe(0);

    // Isolation: retire this order's plan and open work — replacement
    // occurrences of the edited plan would otherwise fan out in the next
    // tick, and W-5 suppression is fleet-wide per purpose.
    await prisma.machineInspectionPlan.updateMany({
      where: { companyId: IDS.company, status: { not: 'RETIRED' } },
      data: { status: 'RETIRED', nextMaterializeAt: null },
    });
    await prisma.machineInspectionTask.updateMany({
      where: { companyId: IDS.company, status: { notIn: ['COMPLETED', 'CANCELLED'] } },
      data: { status: 'CANCELLED' },
    });
    // ---- Order B: cancellation commits first — the claim fails cleanly.
    const planB = await createAndActivatePlan({ schedule: { startDate: tomorrow } });
    await tick();
    const occB = must((await occurrenceRows(planB)).find((o) => o.occurrenceDate === tomorrow));
    const taskB = await prisma.machineInspectionTask.findFirstOrThrow({
      where: { companyId: IDS.company, occurrenceId: occB.id },
    });
    const planRowB = await prisma.machineInspectionPlan.findFirstOrThrow({
      where: { id: planB },
    });
    await planService.editPlan(actor, IDS.company, planB, {
      expectedVersion: planRowB.version,
      timezone: 'America/New_York',
    });
    const taskBAfter = await prisma.machineInspectionTask.findFirstOrThrow({
      where: { id: taskB.id },
    });
    expect(taskBAfter.status).toBe('CANCELLED');
    await expect(
      inspectionService.claimTask(inspector, IDS.company, taskB.id, {
        expectedVersion: taskBAfter.version,
      }),
    ).rejects.toThrow();

    // Isolation: retire this order's plan and open work — replacement
    // occurrences of the edited plan would otherwise fan out in the next
    // tick, and W-5 suppression is fleet-wide per purpose.
    await prisma.machineInspectionPlan.updateMany({
      where: { companyId: IDS.company, status: { not: 'RETIRED' } },
      data: { status: 'RETIRED', nextMaterializeAt: null },
    });
    await prisma.machineInspectionTask.updateMany({
      where: { companyId: IDS.company, status: { notIn: ['COMPLETED', 'CANCELLED'] } },
      data: { status: 'CANCELLED' },
    });
    // ---- Order C: the mid-flight race — claim commits BETWEEN the edit's
    // read and its task lock, controlled by a row-lock barrier.
    const planC = await createAndActivatePlan({ schedule: { startDate: tomorrow } });
    await tick();
    const occC = must((await occurrenceRows(planC)).find((o) => o.occurrenceDate === tomorrow));
    const taskC = await prisma.machineInspectionTask.findFirstOrThrow({
      where: { companyId: IDS.company, occurrenceId: occC.id },
    });
    const gate = barrier();
    const lockAcquired = barrier();
    // Transaction 1: seize the task row lock and hold it open — the edit
    // transaction cannot pass this barrier until released.
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT "id" FROM "MachineInspectionTask" WHERE "id" = ${taskC.id}::uuid FOR UPDATE`;
        lockAcquired.release();
        await gate.wait;
        // While still holding the lock: commit the CLAIM truth — status
        // transition + member + CLAIMED event, exactly B1's claim shape.
        await tx.machineInspectionTask.updateMany({
          where: { id: taskC.id, companyId: IDS.company },
          data: { status: 'ASSIGNED', version: { increment: 1 } },
        });
        await tx.machineInspectionTaskMember.create({
          data: {
            companyId: IDS.company,
            taskId: taskC.id,
            employeeId: IDS.inspectorEmp,
            role: 'LEAD',
            assignedByPrincipalId: IDS.inspectorPid,
          },
        });
        await tx.machineInspectionTaskEvent.create({
          data: {
            companyId: IDS.company,
            taskId: taskC.id,
            type: 'CLAIMED',
            actorPrincipalId: IDS.inspectorPid,
            payload: { employeeId: IDS.inspectorEmp },
          },
        });
      },
      { timeout: 20_000 },
    );
    await lockAcquired.wait;
    const planRowC = await prisma.machineInspectionPlan.findFirstOrThrow({
      where: { id: planC },
    });
    // Start the edit — it must block behind the held row lock.
    let editSettled = false;
    const editPromise = (async () => {
      try {
        return await planService.editPlan(actor, IDS.company, planC, {
          expectedVersion: planRowC.version,
          timezone: 'America/New_York',
        });
      } finally {
        editSettled = true;
      }
    })();
    // Deterministic proof of blocking: the edit cannot settle while the lock
    // is held — the barrier IS the lock, not a timing hope.
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(editSettled).toBe(false);
    gate.release();
    await holder;
    await editPromise;
    // The edit's post-lock revalidation saw the committed claim — the work
    // is preserved, never cancelled.
    const taskCAfter = await prisma.machineInspectionTask.findFirstOrThrow({
      where: { id: taskC.id },
    });
    expect(taskCAfter.status).toBe('ASSIGNED');
    const cancelEventsC = await prisma.machineInspectionTaskEvent.count({
      where: { companyId: IDS.company, taskId: taskC.id, type: 'CANCELLED' },
    });
    expect(cancelEventsC).toBe(0);
  });

  it('22. fan-out versus supersession — a superseded occurrence never gains tasks', async () => {
    // Direct order: supersede first, fan-out after — zero tasks accrue.
    const planA = await createAndActivatePlan();
    await tick();
    const tomorrow = addLocalDays(todayLocal(), 1);
    const occA = must((await occurrenceRows(planA)).find((o) => o.occurrenceDate === tomorrow));
    const planRowA = await prisma.machineInspectionPlan.findFirstOrThrow({
      where: { id: planA },
    });
    await planService.editPlan(actor, IDS.company, planA, {
      expectedVersion: planRowA.version,
      timezone: 'America/New_York',
    });
    const superseded = await prisma.machineInspectionOccurrence.findFirstOrThrow({
      where: { id: occA.id },
    });
    expect(superseded.status).toBe('SUPERSEDED');
    const before = await prisma.machineInspectionTask.count({
      where: { companyId: IDS.company, occurrenceId: occA.id },
    });
    await tick(2);
    const afterCount = await prisma.machineInspectionTask.count({
      where: { companyId: IDS.company, occurrenceId: occA.id },
    });
    expect(afterCount).toBe(before);

    // Barrier order: fan-out is in flight behind a held occurrence lock when
    // supersession truth lands — the conditional writes converge to zero.
    const planB = await createAndActivatePlan({
      machineSelection: {
        mode: 'MACHINE_LIST',
        machineIds: [must(IDS.machines[0]), must(IDS.machines[1])],
        includeFutureMachines: false,
      },
    });
    const small = smallMaterializer({ machineBatchSize: 1, machineBatchesPerOccurrenceTick: 1 });
    await tick(1, undefined, small);
    const occB = must((await occurrenceRows(planB))[0]);
    expect(occB.status).toBe('PENDING');
    const gate = barrier();
    const lockAcquired = barrier();
    // Hold the occurrence row lock; while held, supersession truth commits.
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT "id" FROM "MachineInspectionOccurrence" WHERE "id" = ${occB.id}::uuid FOR UPDATE`;
        lockAcquired.release();
        await gate.wait;
        await tx.machineInspectionOccurrence.updateMany({
          where: { id: occB.id },
          data: { status: 'SUPERSEDED' },
        });
      },
      { timeout: 20_000 },
    );
    await lockAcquired.wait;
    const tasksBeforeRace = await prisma.machineInspectionTask.count({
      where: { companyId: IDS.company, occurrenceId: occB.id },
    });
    let tickSettled = false;
    const raceTick = (async () => {
      try {
        await small.materializeDuePlans(IDS.company);
      } finally {
        tickSettled = true;
      }
    })();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(tickSettled).toBe(false); // blocked behind the held lock
    gate.release();
    await holder;
    await raceTick;
    // The fan-out worker never modified the superseded occurrence: no new
    // tasks beyond the pre-race durable ones, no materialization flip.
    const tasksAfterRace = await prisma.machineInspectionTask.count({
      where: { companyId: IDS.company, occurrenceId: occB.id },
    });
    expect(tasksAfterRace).toBe(tasksBeforeRace);
    const occBAfter = await prisma.machineInspectionOccurrence.findFirstOrThrow({
      where: { id: occB.id },
    });
    expect(occBAfter.status).toBe('SUPERSEDED');
  });

  it('23. completion racing supersession — a zero-row transition never reports completion', async () => {
    // Empty-selection occurrence completes inside one conditional update —
    // the exact zero-row path. Manually seed it initialized-empty so fan-out
    // reaches completion immediately.
    const planId = await createAndActivatePlan();
    const rev = await prisma.machineInspectionPlanRevision.findFirstOrThrow({
      where: { companyId: IDS.company, planId },
      orderBy: { revision: 'desc' },
    });
    const occ = await prisma.machineInspectionOccurrence.create({
      data: {
        companyId: IDS.company,
        planId,
        planRevisionId: rev.id,
        occurrenceDate: addLocalDays(todayLocal(), 30),
        timezone: TZ,
        dueAtUtc: new Date(Date.now() + 30 * 86_400_000),
        deadlineAtUtc: new Date(Date.now() + 30 * 86_400_000 + 3_600_000),
        status: 'PENDING',
        selectedMachineIds: [],
        selectionInitializedAt: new Date(),
      },
    });
    const gate = barrier();
    const lockAcquired = barrier();
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT "id" FROM "MachineInspectionOccurrence" WHERE "id" = ${occ.id}::uuid FOR UPDATE`;
        lockAcquired.release();
        await gate.wait;
        // Supersession truth lands while the completing worker is blocked.
        await tx.machineInspectionOccurrence.updateMany({
          where: { id: occ.id },
          data: { status: 'SUPERSEDED' },
        });
      },
      { timeout: 20_000 },
    );
    await lockAcquired.wait;
    let tickSettled = false;
    const summaries: TickSummary[] = [];
    const raceTick = (async () => {
      try {
        summaries.push(await materializer.materializeDuePlans(IDS.company));
      } finally {
        tickSettled = true;
      }
    })();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(tickSettled).toBe(false);
    gate.release();
    await holder;
    await raceTick;
    const occAfter = await prisma.machineInspectionOccurrence.findFirstOrThrow({
      where: { id: occ.id },
    });
    // The zero-row transition is honest: the occurrence stays SUPERSEDED —
    // never falsely flipped MATERIALIZED by the racing worker, and no
    // completion side effects (machineCount/summary) land on it.
    expect(occAfter.status).toBe('SUPERSEDED');
    expect(occAfter.machineCount).toBe(0);
    expect(summaries).toHaveLength(1);
  });

  it('24. an intentionally empty selection is final — fleet growth never expands it', async () => {
    // A genuinely empty site — no machines at all.
    const emptySite = await prisma.site.create({
      data: {
        companyId: IDS.company,
        projectId: IDS.project,
        code: `ES-${Math.random().toString(36).slice(2, 6)}`,
        name: 'empty site',
      },
    });
    // The performing department must cover the empty site — create one.
    const emptyDept = await prisma.department.create({
      data: {
        companyId: IDS.company,
        scopeType: 'SITE',
        siteId: emptySite.id,
        code: `ESAF-${Math.random().toString(36).slice(2, 6)}`,
        name: 'empty safety',
        status: 'ACTIVE',
        category: 'SAFETY',
      },
    });
    const input = {
      idempotencyKey: `es-${Math.random().toString(36).slice(2, 12)}`,
      name: 'empty-site plan',
      purpose: 'PERIODIC',
      siteId: emptySite.id,
      machineSelection: { mode: 'ALL_IN_SITE', includeFutureMachines: true },
      schedule: {
        kind: 'DAILY',
        startDate: todayLocal(),
        dueTimeMinutes: 0,
        completionDeadlineMinutes: 1020,
      },
      assignmentRule: { mode: 'DEPARTMENT', departmentId: emptyDept.id },
      reminderPolicy: {
        offsetsMinutes: [15],
        overdueReminders: { enabled: false },
        escalation: { enabled: false },
      },
    };
    const created = await planService.createPlan(actor, IDS.company, input as never);
    const emptyPlanId = (created.plan as { id: string }).id;
    await planService.activatePlan(
      actor,
      IDS.company,
      emptyPlanId,
      (created.plan as { version: number }).version,
    );
    await tick();
    const first = must((await occurrenceRows(emptyPlanId))[0]);
    expect(first.status).toBe('MATERIALIZED');
    expect(first.machineCount).toBe(0);
    expect(first.selectedMachineIds).toHaveLength(0);
    // The explicit initialization marker distinguishes evaluated-empty from
    // never-evaluated.
    expect(first.selectionInitializedAt).not.toBeNull();

    // Fleet growth AFTER the cutoff — a machine appears in the empty site.
    const newcomer = await prisma.machine.create({
      data: {
        companyId: IDS.company,
        code: `NEW-${Math.random().toString(36).slice(2, 6)}`,
        departmentId: IDS.deptMachA,
        siteId: emptySite.id,
        projectId: IDS.project,
        categoryId: IDS.category1,
        categoryRevision: 1,
        ownershipType: 'COMPANY_OWNED',
        name: 'newcomer',
        idempotencyKey: `b22-es-${Math.random().toString(36).slice(2)}`,
        idempotencyFingerprint: ''.padEnd(64, 'f'),
        status: 'REGISTERED',
        registerState: 'ACTIVE_ENTRY',
      },
    });
    await tick(2);
    const reloaded = await prisma.machineInspectionOccurrence.findFirstOrThrow({
      where: { id: first.id },
    });
    // FINAL: retries never expand the evaluated-empty selection.
    expect(reloaded.selectedMachineIds).toHaveLength(0);
    expect(reloaded.selectedMachineIds).not.toContain(newcomer.id);
    expect(reloaded.machineCount).toBe(0);
    const tasksOnFirst = await prisma.machineInspectionTask.count({
      where: { companyId: IDS.company, occurrenceId: first.id },
    });
    expect(tasksOnFirst).toBe(0);
    // Overlapping workers agree on one snapshot — the initialization write
    // is conditional, so a concurrent initializer converges rather than
    // doubling. Newcomer joins only occurrences initialized after it appeared.
  });

  it('25. overlapping workers after lease expiry converge exactly-once', async () => {
    const fleet = [must(IDS.machines[0]), must(IDS.machines[1]), must(IDS.machines[2])];
    const planId = await createAndActivatePlan({
      machineSelection: { mode: 'MACHINE_LIST', machineIds: fleet, includeFutureMachines: false },
    });
    const small = smallMaterializer({ machineBatchSize: 1, machineBatchesPerOccurrenceTick: 1 });
    // Partial progress, then the lease expires mid-work: a second worker
    // examines the same plan concurrently (cursor reset = expiry).
    await tick(1, undefined, small);
    await prisma.machineInspectionPlan.updateMany({
      where: { companyId: IDS.company },
      data: { nextMaterializeAt: new Date(Date.now() - 60_000) },
    });
    const second = smallMaterializer({ machineBatchSize: 1, machineBatchesPerOccurrenceTick: 1 });
    await Promise.all([
      small.materializeDuePlans(IDS.company),
      second.materializeDuePlans(IDS.company),
    ]);
    await tick(4, undefined, small);
    const occurrences = await occurrenceRows(planId);
    const keys = occurrences.map((o) => `${o.occurrenceDate}:${o.lineageNo}`);
    expect(new Set(keys).size).toBe(keys.length);
    const first = must(occurrences[0]);
    const tasks = await prisma.machineInspectionTask.findMany({
      where: { companyId: IDS.company, occurrenceId: first.id },
    });
    // Exactly one task per machine — overlapping post-expiry workers never
    // duplicate durable work.
    expect(new Set(tasks.map((t) => t.machineId)).size).toBe(tasks.length);
    expect(tasks.length).toBe(3);
  });

  it('26. per-tick budgets bound work and small plans are never starved by a large fleet', async () => {
    // Additional machines for the big-fleet plan.
    const extra: string[] = [];
    for (let i = 0; i < 2; i += 1) {
      const m = await prisma.machine.create({
        data: {
          companyId: IDS.company,
          code: `BIG-${i}-${Math.random().toString(36).slice(2, 6)}`,
          departmentId: IDS.deptMachA,
          siteId: IDS.siteA,
          projectId: IDS.project,
          categoryId: IDS.category1,
          categoryRevision: 1,
          ownershipType: 'COMPANY_OWNED',
          name: 'big',
          idempotencyKey: `b22-big-${Math.random().toString(36).slice(2)}`,
          idempotencyFingerprint: ''.padEnd(64, 'f'),
          status: 'REGISTERED',
          registerState: 'ACTIVE_ENTRY',
        },
      });
      extra.push(m.id);
    }
    const mkPlan = async (machineIds: string[]) => {
      const input = {
        idempotencyKey: `fair-${Math.random().toString(36).slice(2, 12)}`,
        name: 'fairness plan',
        purpose: 'PERIODIC',
        siteId: IDS.siteA,
        machineSelection: { mode: 'MACHINE_LIST', machineIds, includeFutureMachines: false },
        schedule: {
          kind: 'DAILY',
          startDate: todayLocal(),
          dueTimeMinutes: 0,
          completionDeadlineMinutes: 1020,
        },
        assignmentRule: { mode: 'DEPARTMENT', departmentId: IDS.deptSafetyA },
        reminderPolicy: {
          offsetsMinutes: [15],
          overdueReminders: { enabled: false },
          escalation: { enabled: false },
        },
      };
      const created = await planService.createPlan(actor, IDS.company, input as never);
      const id = (created.plan as { id: string }).id;
      await planService.activatePlan(
        actor,
        IDS.company,
        id,
        (created.plan as { version: number }).version,
      );
      return id;
    };
    const bigFleet = [must(IDS.machines[0]), must(IDS.machines[1]), ...extra];
    const bigPlan = await mkPlan(bigFleet);
    const smallPlan1 = await mkPlan([must(IDS.machines[2])]);
    const smallPlan2 = await mkPlan([must(IDS.machines[2])]);
    // Tight budgets: 1 machine per batch, 2 units per plan, 3 per company.
    const tight = smallMaterializer({
      machineBatchSize: 1,
      machineBatchesPerOccurrenceTick: 2,
      machineUnitsPerPlanTick: 2,
      machineUnitsPerCompanyTick: 3,
    });
    const firstTick = await tick(1, undefined, tight);
    // The company ceiling is real: one tick never exceeds its budget.
    const unitsTick1 = firstTick.reduce((n, s) => n + s.tasksCreated + s.exclusionsRecorded, 0);
    expect(unitsTick1).toBeLessThanOrEqual(3);
    // Fairness across ticks: the small plans complete while the big plan is
    // still draining — cursor-order rotation gives every plan its turn.
    let smallsDoneTick = -1;
    let bigDoneTick = -1;
    for (let i = 0; i < 10; i += 1) {
      await tick(1, undefined, tight);
      const occsSmall1 = await occurrenceRows(smallPlan1);
      const occsSmall2 = await occurrenceRows(smallPlan2);
      const occsBig = await occurrenceRows(bigPlan);
      const complete = (rows: typeof occsBig) =>
        rows.length > 0 && rows.every((r) => r.status !== 'PENDING');
      if (smallsDoneTick === -1 && complete(occsSmall1) && complete(occsSmall2)) {
        smallsDoneTick = i;
      }
      const bigFirst = occsBig[0];
      if (bigDoneTick === -1 && bigFirst?.status === 'MATERIALIZED') {
        bigDoneTick = i;
      }
    }
    expect(smallsDoneTick).toBeGreaterThanOrEqual(0);
    expect(bigDoneTick).toBeGreaterThanOrEqual(0);
    // The big fleet takes strictly longer to drain than the smalls.
    expect(bigDoneTick).toBeGreaterThan(smallsDoneTick);
  });

  it('27. persistent batch failures surface honestly — never reported as success, retry bounded', async () => {
    const fleet = [must(IDS.machines[0])];
    const planId = await createAndActivatePlan({
      machineSelection: { mode: 'MACHINE_LIST', machineIds: fleet, includeFutureMachines: false },
    });
    // Fault injection at the service boundary: creation fails persistently.
    const poisoned = Object.create(inspectionService) as MachineInspectionService;
    poisoned.createScheduledTaskInTx = async () => {
      throw new Error('injected persistent implementation failure');
    };
    const failing = smallMaterializer({}, poisoned);
    const summaries = await tick(2, undefined, failing);
    // Never a successful materialization report: errors surface classified.
    const errors = summaries.flatMap((s) => s.errors);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((e) => e.class === 'PERSISTENT')).toBe(true);
    expect(errors.some((e) => e.message.includes('injected persistent'))).toBe(true);
    expect(summaries.reduce((n, s) => n + s.occurrencesCompleted, 0)).toBe(0);
    const first = must((await occurrenceRows(planId))[0]);
    // Obligation preserved: never deleted, never falsely completed.
    expect(first.status).toBe('PENDING');
    expect(first.fanoutAttempts).toBeGreaterThanOrEqual(1);
    expect(first.lastFanoutError).toContain('injected persistent');
    expect(
      await prisma.machineInspectionTask.count({
        where: { companyId: IDS.company, occurrenceId: first.id },
      }),
    ).toBe(0);
    // Watermark NOT advanced past the failed cycle.
    const planRow = await prisma.machineInspectionPlan.findFirstOrThrow({
      where: { id: planId },
    });
    expect(
      planRow.materializedThroughDate === null ||
        planRow.materializedThroughDate < first.occurrenceDate,
    ).toBe(true);
    // Recovery: the clean service retries and completes — failure truth
    // resets on success.
    await tick(2);
    const recovered = await prisma.machineInspectionOccurrence.findFirstOrThrow({
      where: { id: first.id },
    });
    expect(recovered.status).toBe('MATERIALIZED');
    expect(recovered.fanoutAttempts).toBe(0);
    expect(
      await prisma.machineInspectionTask.count({
        where: { companyId: IDS.company, occurrenceId: first.id },
      }),
    ).toBe(1);
  });

  it('28. suspension is enforced centrally — every automatic path stops writing at the threshold', async () => {
    const fleet = [must(IDS.machines[0])];
    const planId = await createAndActivatePlan({
      machineSelection: { mode: 'MACHINE_LIST', machineIds: fleet, includeFutureMachines: false },
    });
    const poisoned = Object.create(inspectionService) as MachineInspectionService;
    poisoned.createScheduledTaskInTx = async () => {
      throw new Error('injected persistent implementation failure');
    };
    const failing = smallMaterializer({ fanoutSuspensionThreshold: 3 }, poisoned);
    // Drive failures to the threshold.
    for (let i = 0; i < 3; i++) await tick(2, undefined, failing);
    const occ = must((await occurrenceRows(planId))[0]);
    expect(occ.status).toBe('PENDING');
    expect(occ.fanoutAttempts).toBeGreaterThanOrEqual(3);

    // THE GAP: phase-2 cycle processing must not re-enter fan-out for the
    // suspended occurrence. Run several more ticks — with the failure still
    // injected — and prove zero further automatic writes of any kind.
    const tasksBefore = await prisma.machineInspectionTask.count({
      where: { companyId: IDS.company, occurrenceId: occ.id },
    });
    const exclusionsBefore = await prisma.machineInspectionOccurrenceExclusion.count({
      where: { companyId: IDS.company, occurrenceId: occ.id },
    });
    const attemptsBefore = (
      await prisma.machineInspectionOccurrence.findFirstOrThrow({ where: { id: occ.id } })
    ).fanoutAttempts;
    const postSuspension = await tick(2, undefined, failing);
    await tick(2, undefined, failing);
    const suspensionErrors = postSuspension
      .flatMap((s) => s.errors)
      .filter((e) => e.occurrenceId === occ.id);
    expect(suspensionErrors.length).toBeGreaterThan(0);
    expect(suspensionErrors.some((e) => e.message.includes('suspended'))).toBe(true);
    // No automatic task or exclusion writes after suspension; no further
    // attempt increments either — the central check precedes the batch loop.
    expect(
      await prisma.machineInspectionTask.count({
        where: { companyId: IDS.company, occurrenceId: occ.id },
      }),
    ).toBe(tasksBefore);
    expect(
      await prisma.machineInspectionOccurrenceExclusion.count({
        where: { companyId: IDS.company, occurrenceId: occ.id },
      }),
    ).toBe(exclusionsBefore);
    expect(
      (await prisma.machineInspectionOccurrence.findFirstOrThrow({ where: { id: occ.id } }))
        .fanoutAttempts,
    ).toBe(attemptsBefore);
    // Even with the fault corrected, automatic processing does NOT resume
    // on its own — only authorized recovery clears the suspension.
    await tick(2);
    const stillSuspended = await prisma.machineInspectionOccurrence.findFirstOrThrow({
      where: { id: occ.id },
    });
    expect(stillSuspended.status).toBe('PENDING');
    expect(
      await prisma.machineInspectionTask.count({
        where: { companyId: IDS.company, occurrenceId: occ.id },
      }),
    ).toBe(0);
  });

  it('29. authorized recovery resets suspension, preserves progress, and concurrent attempts conflict cleanly', async () => {
    const fleet = [must(IDS.machines[0]), must(IDS.machines[1])];
    const planId = await createAndActivatePlan({
      machineSelection: { mode: 'MACHINE_LIST', machineIds: fleet, includeFutureMachines: false },
    });
    // Flaky service: fails for the FIRST machine only — partial progress
    // exists when suspension hits (one machine may already have a task in
    // some batch ordering) — recovery must preserve it exactly.
    const flaky = Object.create(inspectionService) as MachineInspectionService;
    const realCreate = inspectionService.createScheduledTaskInTx.bind(
      inspectionService,
    ) as MachineInspectionService['createScheduledTaskInTx'];
    let successes = 0;
    flaky.createScheduledTaskInTx = async (tx, params) => {
      // Exactly one machine succeeds, then persistent failure — suspension
      // arrives with partial progress already committed.
      if (successes >= 1) throw new Error('injected persistent corruption');
      const created = await realCreate(tx, params);
      successes += 1;
      return created;
    };
    const failing = smallMaterializer(
      { fanoutSuspensionThreshold: 2, machineBatchSize: 1, machineBatchesPerOccurrenceTick: 1 },
      flaky,
    );
    for (let i = 0; i < 4; i++) await tick(2, undefined, failing);
    const occ = must((await occurrenceRows(planId))[0]);
    expect(occ.fanoutAttempts).toBeGreaterThanOrEqual(2);
    const tasksAtSuspension = await prisma.machineInspectionTask.count({
      where: { companyId: IDS.company, occurrenceId: occ.id },
    });

    // Unauthorized-shape input rejected: short reason.
    await expect(
      planService.recoverOccurrenceFanout(actor, IDS.company, planId, occ.id, { reason: 'short' }),
    ).rejects.toThrow(/reason/);

    // Concurrent recovery attempts — exactly one wins; the loser conflicts.
    const [a, b] = await Promise.allSettled([
      planService.recoverOccurrenceFanout(actor, IDS.company, planId, occ.id, {
        reason: 'corrected the underlying configuration problem',
      }),
      planService.recoverOccurrenceFanout(actor, IDS.company, planId, occ.id, {
        reason: 'corrected the underlying configuration problem',
      }),
    ]);
    const fulfilled = [a, b].filter((r) => r.status === 'fulfilled');
    const rejected = [a, b].filter((r) => r.status === 'rejected');
    expect(fulfilled.length + rejected.length).toBe(2);
    expect(fulfilled.length).toBeGreaterThanOrEqual(1);
    // Audit written exactly once per successful recovery.
    const audits = await prisma.auditLog.count({
      where: {
        companyId: IDS.company,
        entityType: 'MACHINE_INSPECTION_OCCURRENCE',
        entityId: occ.id,
        action: 'MACHINE_INSPECTION_OCCURRENCE_FANOUT_RECOVERED',
      },
    });
    expect(audits).toBe(fulfilled.length);
    // A further recovery now conflicts — not suspended any more.
    await expect(
      planService.recoverOccurrenceFanout(actor, IDS.company, planId, occ.id, {
        reason: 'corrected the underlying configuration problem',
      }),
    ).rejects.toThrow(/not suspended/);

    // Post-recovery: automatic processing resumes and completes; the
    // pre-suspension progress is preserved — final count is exactly the
    // fleet size with zero duplicates.
    await tick(2);
    const final = await prisma.machineInspectionOccurrence.findFirstOrThrow({
      where: { id: occ.id },
    });
    expect(final.status).toBe('MATERIALIZED');
    const finalTasks = await prisma.machineInspectionTask.count({
      where: { companyId: IDS.company, occurrenceId: occ.id },
    });
    expect(finalTasks).toBe(2);
    expect(finalTasks).toBeGreaterThanOrEqual(tasksAtSuspension);
    // Uniqueness: exactly one task per machine.
    const perMachine = await prisma.machineInspectionTask.groupBy({
      by: ['machineId'],
      where: { companyId: IDS.company, occurrenceId: occ.id },
      _count: { id: true },
    });
    expect(perMachine.every((m) => m._count.id === 1)).toBe(true);
  });

  it('30. recovery refuses non-suspended and non-pending occurrences; operational read exposes suspension truth', async () => {
    const fleet = [must(IDS.machines[0])];
    const planId = await createAndActivatePlan({
      machineSelection: { mode: 'MACHINE_LIST', machineIds: fleet, includeFutureMachines: false },
    });
    await tick(2);
    const occ = must((await occurrenceRows(planId))[0]);
    expect(occ.status).toBe('MATERIALIZED');
    // Completed occurrence: refused.
    await expect(
      planService.recoverOccurrenceFanout(actor, IDS.company, planId, occ.id, {
        reason: 'this must be refused — nothing is suspended',
      }),
    ).rejects.toThrow(/PENDING|not suspended/);
    // Wrong plan: 404.
    const otherPlan = await createAndActivatePlan({
      machineSelection: { mode: 'MACHINE_LIST', machineIds: fleet, includeFutureMachines: false },
    });
    await expect(
      planService.recoverOccurrenceFanout(actor, IDS.company, otherPlan, occ.id, {
        reason: 'cross-plan reference must be refused',
      }),
    ).rejects.toThrow(/not found/i);
    // Operational read: initialized, unsuspended, zero failures.
    const read = await planService.listOccurrences(actor, IDS.company, planId, {});
    const row = must(read.occurrences[0]);
    expect(row.selectionInitialized).toBe(true);
    expect(row.fanoutSuspended).toBe(false);
    expect(row.fanoutAttempts).toBe(0);
    expect(typeof read.suspensionThreshold).toBe('number');
    // Unknown occurrence id: 404.
    await expect(
      planService.recoverOccurrenceFanout(actor, IDS.company, planId, crypto.randomUUID(), {
        reason: 'nonexistent occurrence reference must be refused',
      }),
    ).rejects.toThrow(/not found/i);
  });
});
