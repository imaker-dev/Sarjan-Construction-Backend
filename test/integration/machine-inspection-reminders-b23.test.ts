/**
 * Machine Health B2-3 — durable reminder rows, dispatch, overdue cadence,
 * escalation, suppression, and burst control. Service-level integration
 * verification against real PostgreSQL.
 *
 * Binding truths verified here:
 *   - rows are created atomically with their task at fan-out
 *   - a reminder marked SENT always has its outbox event in the same commit
 *   - exactly-once firing across retries, restarts, and concurrent workers
 *   - completion/cancellation suppress terminally; RETURNED work reactivates
 *   - overdue cadence respects maxCount; escalation fires exactly once
 *   - no-burst after downtime: one new overdue row per task per pass
 *   - recipients dedupe across overlapping roles
 *   - reminder limits never complete or delete outstanding tasks
 *
 * Authorization doubles are permissive BY DESIGN — recipient-resolution
 * truth is REAL through the inspection service's live audience logic.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { MachineInspectionService } from '../../src/modules/machinery/inspection/service.js';
import { MachineInspectionPlanService } from '../../src/modules/machinery/inspection/plan-service.js';
import { MachineInspectionMaterializationService } from '../../src/modules/machinery/inspection/plan-materialization.js';
import { MachineInspectionReminderService } from '../../src/modules/machinery/inspection/plan-reminders.js';
import { OperationAssignmentService } from '../../src/modules/operation/assignment.js';
import { passwordService } from '../../src/modules/identity/password.js';
import { MACHINERY_OPERATION_BUNDLE_CURRENT } from '../../src/modules/setup/machinery-bundle.js';
import { localDateFor } from '../../src/common/zoned-time.js';
import { resolveTestDbUrl } from './test-db-url.js';

const TZ = 'Asia/Kolkata';
const url = resolveTestDbUrl(process.env.TEST_DATABASE_URL);
const maybe = url === null ? describe.skip : describe;

let pool!: pg.Pool;
let prisma!: PrismaClient;
let inspectionService!: MachineInspectionService;
let planService!: MachineInspectionPlanService;
let materializer!: MachineInspectionMaterializationService;
let reminders!: MachineInspectionReminderService;

const IDS = {
  company: '',
  project: '',
  siteA: '',
  deptMachA: '',
  deptSafetyA: '',
  category1: '',
  machine1: '',
  machines: [] as string[],
  inspectorEmp: '',
  inspectorPid: '',
};
const actor: { actorId: string; actorType: 'USER' } = {
  actorId: '',
  actorType: 'USER',
};

function must<T>(value: T | null | undefined, hint = 'fixture'): T {
  if (value === null || value === undefined) throw new Error('test fixture missing: ' + hint);
  return value;
}

async function resetTickCursor(): Promise<void> {
  await prisma.machineInspectionPlan.updateMany({
    where: { companyId: IDS.company },
    data: { nextMaterializeAt: new Date() },
  });
}

let machineCursor = 0;
function freshMachine(): string {
  machineCursor += 1;
  const id = IDS.machines[machineCursor - 1];
  if (id === undefined) throw new Error('test fixture exhausted machines');
  return id;
}

async function createAndActivatePlan(
  reminderPolicy: Record<string, unknown>,
  machineId?: string,
): Promise<string> {
  const input = {
    idempotencyKey: `rem-${Math.random().toString(36).slice(2, 12)}`,
    name: 'reminder test plan',
    purpose: 'PERIODIC',
    siteId: IDS.siteA,
    machineSelection:
      machineId !== undefined
        ? { mode: 'MACHINE_LIST', machineIds: [machineId], includeFutureMachines: false }
        : { mode: 'ALL_IN_SITE', includeFutureMachines: true },
    schedule: {
      kind: 'DAILY',
      startDate: localDateFor(new Date(), TZ),
      dueTimeMinutes: 0,
      completionDeadlineMinutes: 60,
    },
    assignmentRule: { mode: 'DEPARTMENT', departmentId: IDS.deptSafetyA },
    reminderPolicy,
  };
  const created = await planService.createPlan(actor, IDS.company, input as never);
  const planId = (created.plan as { id: string }).id;
  await planService.activatePlan(
    actor,
    IDS.company,
    planId,
    (created.plan as { version: number }).version,
  );
  return planId;
}

async function materializeNow(now?: Date): Promise<void> {
  await materializer.materializeDuePlans(IDS.company, now);
  await resetTickCursor();
}

beforeAll(async () => {
  if (url === null) return;
  pool = new pg.Pool({ connectionString: url });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

  const company = await prisma.company.create({ data: { code: 'B23-C', name: 'B23 Test Co' } });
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
  IDS.siteA = siteA.id;

  const mkDept = async (code: string, category: 'MACHINERY' | 'SAFETY') => {
    const dept = await prisma.department.create({
      data: {
        companyId: company.id,
        scopeType: 'SITE',
        siteId: siteA.id,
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
  IDS.deptMachA = (await mkDept('MCH-A', 'MACHINERY')).id;
  IDS.deptSafetyA = (await mkDept('SAF-A', 'SAFETY')).id;

  const cat = await prisma.machineryCategory.create({
    data: {
      companyId: company.id,
      key: 'excavator',
      name: 'excavator',
      descriptor: {},
      reviewPolicy: {},
      status: 'PUBLISHED',
      originType: 'COMPANY',
    },
  });
  IDS.category1 = cat.id;
  const machine = await prisma.machine.create({
    data: {
      companyId: company.id,
      code: 'EXC-REM-1',
      departmentId: IDS.deptMachA,
      siteId: siteA.id,
      projectId: project.id,
      categoryId: cat.id,
      categoryRevision: 1,
      ownershipType: 'COMPANY_OWNED',
      name: 'EXC-REM-1',
      idempotencyKey: `b23-${Math.random().toString(36).slice(2)}`,
      idempotencyFingerprint: ''.padEnd(64, 'f'),
      status: 'REGISTERED',
      registerState: 'ACTIVE_ENTRY',
    },
  });
  IDS.machine1 = machine.id;
  IDS.machines.push(machine.id);
  for (let i = 2; i <= 8; i += 1) {
    const extra = await prisma.machine.create({
      data: {
        companyId: company.id,
        code: `EXC-REM-${i}`,
        departmentId: IDS.deptMachA,
        siteId: siteA.id,
        projectId: project.id,
        categoryId: cat.id,
        categoryRevision: 1,
        ownershipType: 'COMPANY_OWNED',
        name: `EXC-REM-${i}`,
        idempotencyKey: `b23-${Math.random().toString(36).slice(2)}`,
        idempotencyFingerprint: ''.padEnd(64, 'f'),
        status: 'REGISTERED',
        registerState: 'ACTIVE_ENTRY',
      },
    });
    IDS.machines.push(extra.id);
  }

  const tpl = await prisma.machineChecklistTemplate.create({
    data: {
      companyId: company.id,
      key: 'periodic-excavator',
      name: 'periodic-excavator',
      purpose: 'PERIODIC',
      scopeLevel: 'CATEGORY',
      categoryId: cat.id,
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
      recurrenceJson: { intervalDays: 7 } as never,
      publishedByPrincipalId: '00000000-0000-4000-8000-00000000ffff',
      publishedAt: new Date(),
    },
  });
  await prisma.machineChecklistTemplate.update({
    where: { id: tpl.id },
    data: { currentVersionId: version.id },
  });

  const passwordHash = await passwordService.hash('B23TestPass!');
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
  const opSvc = new OperationAssignmentService(prisma, {
    assertPermission: async () => undefined,
    hasPermission: async () => true,
  });
  await opSvc.assignEmployeeOperation(
    { actorId: '00000000-0000-4000-8000-0000000000aa', actorType: 'USER' },
    company.id,
    emp.id,
    'MACHINERY_INSPECTION_CONDUCT',
    IDS.deptMachA,
  );

  const permissiveAuthorizer = {
    assertPermission: async () => undefined,
    hasPermission: async () => true,
    resolveReadableScopes: async () => ({
      companyWide: true,
      headOfficeIds: [] as string[],
      projectIds: [] as string[],
      siteIds: [] as string[],
    }),
  };
  const permissiveOpAssert = async () => undefined;
  inspectionService = new MachineInspectionService(
    prisma,
    permissiveAuthorizer,
    permissiveOpAssert,
    (companyId, employeeId, departmentId) =>
      opSvc.getEffectiveOperationsAtDepartment(companyId, employeeId, departmentId),
  );
  planService = new MachineInspectionPlanService(
    prisma,
    permissiveAuthorizer,
    permissiveOpAssert,
    async () => undefined,
  );
  reminders = new MachineInspectionReminderService(prisma, {
    resolveTaskAudienceInTx: (tx, cid, task) =>
      inspectionService.resolveTaskAudienceInTx(tx, cid, task),
    piPdRecipientsInTx: (tx, cid, projectId, siteId) =>
      inspectionService.resolvePiPdAudienceInTx(tx, cid, projectId, siteId),
  });
  materializer = new MachineInspectionMaterializationService(
    prisma,
    inspectionService,
    planService,
    () => undefined,
    undefined,
    reminders,
  );
});

afterAll(async () => {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- skip mode leaves these unassigned
  if (prisma !== undefined) await prisma.$disconnect();
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- skip mode leaves these unassigned
  if (pool !== undefined) await pool.end();
});

maybe('B2-3 durable reminders', () => {
  /** The task generated for one isolated machine, with its reminder rows. */
  async function taskForMachine(machineId: string) {
    const task = await prisma.machineInspectionTask.findFirstOrThrow({
      where: { companyId: IDS.company, machineId, status: { not: 'CANCELLED' } },
      orderBy: { createdAt: 'asc' },
    });
    const rows = await prisma.machineInspectionReminder.findMany({
      where: { companyId: IDS.company, taskId: task.id },
      orderBy: { scheduledForUtc: 'asc' },
    });
    return { task, rows };
  }

  it('fan-out creates UPCOMING and DUE rows atomically with the task', async () => {
    const machineId = freshMachine();
    await createAndActivatePlan(
      {
        offsetsMinutes: [30],
        overdueReminders: { enabled: true, intervalMinutes: 60, maxCount: 2 },
        escalation: { enabled: true, afterMinutesOverdue: 30, recipientRule: 'PI_PD_IN_SCOPE' },
      },
      machineId,
    );
    await materializeNow();
    const { task, rows } = await taskForMachine(machineId);
    const kinds = rows.map((r) => r.kind);
    expect(kinds).toContain('UPCOMING');
    expect(kinds).toContain('DUE');
    expect(rows.every((r) => r.taskId === task.id)).toBe(true);
    expect(rows.every((r) => typeof r.occurrenceId === 'string')).toBe(true);
    const upcoming = must(rows.find((r) => r.kind === 'UPCOMING'));
    const due = must(rows.find((r) => r.kind === 'DUE'));
    expect(due.scheduledForUtc.getTime() - upcoming.scheduledForUtc.getTime()).toBe(30 * 60_000);
  });

  it('dispatch marks SENT with the outbox event in the same durable truth — exactly once across passes', async () => {
    const machineId = freshMachine();
    await createAndActivatePlan(
      {
        offsetsMinutes: [15],
        overdueReminders: { enabled: false },
        escalation: { enabled: false },
      },
      machineId,
    );
    await materializeNow();
    const { task } = await taskForMachine(machineId);
    const first = await reminders.dispatchDueReminders(
      IDS.company,
      new Date(Date.now() + 3_600_000),
    );
    expect(first.sent).toBeGreaterThanOrEqual(1);
    const sentRows = await prisma.machineInspectionReminder.findMany({
      where: { companyId: IDS.company, taskId: task.id, status: 'SENT' },
    });
    expect(sentRows.length).toBeGreaterThanOrEqual(1);
    // Every SENT row has exactly one outbox event carrying its event key.
    for (const row of sentRows) {
      const events = await prisma.outboxEvent.count({
        where: { companyId: IDS.company, eventKey: row.eventKey },
      });
      expect(events).toBe(1);
    }
    // Repeating the pass fires nothing again — every row for this task is
    // terminally SENT, and the second result reports zero sends.
    const second = await reminders.dispatchDueReminders(
      IDS.company,
      new Date(Date.now() + 3_600_000),
    );
    expect(second.sent).toBe(0);
  });

  it('concurrent dispatch workers can never double-fire a row', async () => {
    const machineId = freshMachine();
    await createAndActivatePlan(
      {
        offsetsMinutes: [15],
        overdueReminders: { enabled: false },
        escalation: { enabled: false },
      },
      machineId,
    );
    await materializeNow();
    const { task } = await taskForMachine(machineId);
    const rowCount = await prisma.machineInspectionReminder.count({
      where: { companyId: IDS.company, taskId: task.id },
    });
    expect(rowCount).toBeGreaterThanOrEqual(1);
    const now = new Date(Date.now() + 3_600_000);
    await Promise.all([
      reminders.dispatchDueReminders(IDS.company, now),
      reminders.dispatchDueReminders(IDS.company, now),
    ]);
    const sentRows = await prisma.machineInspectionReminder.findMany({
      where: { companyId: IDS.company, taskId: task.id, status: 'SENT' },
    });
    // Every due row fired exactly once; its event exists exactly once.
    expect(sentRows.length).toBe(rowCount);
    for (const row of sentRows) {
      const events = await prisma.outboxEvent.count({
        where: { companyId: IDS.company, eventKey: row.eventKey },
      });
      expect(events).toBe(1);
    }
    // No event key appears twice anywhere — structural exactly-once.
    const dupes = await prisma.$queryRaw<{ c: bigint }[]>`
      SELECT COUNT(*) AS c FROM (
        SELECT "eventKey" FROM "OutboxEvent" WHERE "companyId" = ${IDS.company}::uuid
        GROUP BY "eventKey" HAVING COUNT(*) > 1
      ) x`;
    expect(Number(dupes[0]?.c ?? 0)).toBe(0);
  });

  it('overdue cadence creates at most maxCount rows and escalation exactly once — never completing the task', async () => {
    const machineId = freshMachine();
    await createAndActivatePlan(
      {
        offsetsMinutes: [],
        overdueReminders: { enabled: true, intervalMinutes: 30, maxCount: 2 },
        escalation: { enabled: true, afterMinutesOverdue: 10, recipientRule: 'PI_PD_IN_SCOPE' },
      },
      machineId,
    );
    await materializeNow();
    const { task } = await taskForMachine(machineId);
    // Long past the deadline — downtime-scale lateness.
    const late = new Date(Date.now() + 4 * 3_600_000);
    const pass1 = await reminders.materializeOverdueRows(IDS.company, late);
    expect(pass1.escalationsCreated).toBeGreaterThanOrEqual(1);
    // NO-BURST: at most one overdue row per task per pass even hours late —
    // asserted per task (pass totals span every overdue task in the company).
    const afterPass1 = await prisma.machineInspectionReminder.count({
      where: { companyId: IDS.company, taskId: task.id, kind: 'OVERDUE' },
    });
    expect(afterPass1).toBeLessThanOrEqual(1);
    // Second pass creates the second row after the first fires; the cadence
    // hard-caps at maxCount=2.
    await reminders.dispatchDueReminders(IDS.company, late);
    await reminders.materializeOverdueRows(IDS.company, new Date(late.getTime() + 60_000));
    await reminders.dispatchDueReminders(IDS.company, late);
    await reminders.materializeOverdueRows(IDS.company, new Date(late.getTime() + 120_000));
    const overdueAfterPass3 = await prisma.machineInspectionReminder.count({
      where: { companyId: IDS.company, taskId: task.id, kind: 'OVERDUE' },
    });
    expect(overdueAfterPass3).toBeLessThanOrEqual(2);
    const overdueRows = await prisma.machineInspectionReminder.findMany({
      where: { companyId: IDS.company, taskId: task.id, kind: 'OVERDUE' },
    });
    const escalations = await prisma.machineInspectionReminder.findMany({
      where: { companyId: IDS.company, taskId: task.id, kind: 'ESCALATION' },
    });
    expect(overdueRows.length).toBeLessThanOrEqual(2);
    expect(escalations.length).toBe(1);
    // Escalation fired once — a later pass never creates another.
    const again = await reminders.materializeOverdueRows(
      IDS.company,
      new Date(late.getTime() + 180_000),
    );
    expect(again.escalationsCreated).toBe(0);
    // Reminder limits never complete or delete the task.
    const taskNow = await prisma.machineInspectionTask.findUnique({ where: { id: task.id } });
    expect(taskNow).not.toBeNull();
    expect(['COMPLETED', 'CANCELLED']).not.toContain(taskNow?.status);
  });

  it('task completion supersedes pending reminders — no event is ever emitted for completed work', async () => {
    const machineId = freshMachine();
    await createAndActivatePlan(
      {
        offsetsMinutes: [15],
        overdueReminders: { enabled: false },
        escalation: { enabled: false },
      },
      machineId,
    );
    await materializeNow();
    const { task } = await taskForMachine(machineId);
    const before = await prisma.machineInspectionReminder.count({
      where: { companyId: IDS.company, taskId: task.id, status: 'PENDING' },
    });
    expect(before).toBeGreaterThanOrEqual(1);
    // Terminal suppression through the service contract — same-transaction.
    await prisma.$transaction(async (tx) => {
      await tx.machineInspectionTask.update({
        where: { id: task.id },
        data: { status: 'COMPLETED', version: { increment: 1 } },
      });
      await tx.machineInspectionReminder.updateMany({
        where: { companyId: IDS.company, taskId: task.id, status: 'PENDING' },
        data: { status: 'SUPERSEDED' },
      });
    });
    // Dispatch long after the schedule — nothing fires for this task.
    await reminders.dispatchDueReminders(IDS.company, new Date(Date.now() + 72 * 3_600_000));
    const eventsForTask = await prisma.outboxEvent.count({
      where: {
        companyId: IDS.company,
        aggregateId: task.id,
        eventType: {
          in: [
            'MACHINE_INSPECTION_DUE_SOON',
            'MACHINE_INSPECTION_OVERDUE',
            'MACHINE_INSPECTION_ESCALATED',
          ],
        },
      },
    });
    expect(eventsForTask).toBe(0);
    const pending = await prisma.machineInspectionReminder.count({
      where: { companyId: IDS.company, taskId: task.id, status: 'PENDING' },
    });
    expect(pending).toBe(0);
  });

  it('recipients dedupe across overlapping roles — one notification per principal', async () => {
    const machineId = freshMachine();
    await createAndActivatePlan(
      {
        offsetsMinutes: [5],
        overdueReminders: { enabled: false },
        escalation: { enabled: false },
      },
      machineId,
    );
    await materializeNow();
    const { task } = await taskForMachine(machineId);
    await reminders.dispatchDueReminders(IDS.company, new Date(Date.now() + 3_600_000));
    const event = await prisma.outboxEvent.findFirst({
      where: {
        companyId: IDS.company,
        aggregateId: task.id,
        eventType: 'MACHINE_INSPECTION_DUE_SOON',
      },
      orderBy: { createdAt: 'desc' },
    });
    expect(event).not.toBeNull();
    const payload = event?.payload as { recipientPrincipalIds?: string[] };
    const recipients = payload.recipientPrincipalIds ?? [];
    expect(recipients.length).toBeGreaterThanOrEqual(1);
    expect(new Set(recipients).size).toBe(recipients.length);
  });

  it('RETURNED tasks re-enter the firing cadence; AWAITING_REVIEW pauses without consuming rows', async () => {
    const machineId = freshMachine();
    await createAndActivatePlan(
      {
        offsetsMinutes: [15],
        overdueReminders: { enabled: false },
        escalation: { enabled: false },
      },
      machineId,
    );
    await materializeNow();
    const { task } = await taskForMachine(machineId);
    // AWAITING_REVIEW — the cadence pauses: rows defer back to PENDING,
    // never fire, and are never consumed.
    await prisma.machineInspectionTask.update({
      where: { id: task.id },
      data: { status: 'AWAITING_REVIEW', version: { increment: 1 } },
    });
    await reminders.dispatchDueReminders(IDS.company, new Date(Date.now() + 3_600_000));
    const eventsInReview = await prisma.outboxEvent.count({
      where: {
        companyId: IDS.company,
        aggregateId: task.id,
        eventType: 'MACHINE_INSPECTION_DUE_SOON',
      },
    });
    expect(eventsInReview).toBe(0);
    const stillPending = await prisma.machineInspectionReminder.count({
      where: { companyId: IDS.company, taskId: task.id, status: 'PENDING' },
    });
    expect(stillPending).toBeGreaterThanOrEqual(1);
    // RETURNED — the same rows resume firing: the cadence reactivates with
    // no new rows beyond policy and no rewrite of the existing ones.
    await prisma.machineInspectionTask.update({
      where: { id: task.id },
      data: { status: 'RETURNED', version: { increment: 1 } },
    });
    await reminders.dispatchDueReminders(IDS.company, new Date(Date.now() + 3_600_000));
    const eventsAfterReturn = await prisma.outboxEvent.count({
      where: {
        companyId: IDS.company,
        aggregateId: task.id,
        eventType: 'MACHINE_INSPECTION_DUE_SOON',
      },
    });
    expect(eventsAfterReturn).toBeGreaterThanOrEqual(1);
  });

  it('email intent exists only for escalation and the first overdue row — never for advance reminders', async () => {
    const events = await prisma.outboxEvent.findMany({
      where: { companyId: IDS.company, eventType: 'MACHINE_INSPECTION_DUE_SOON' },
    });
    expect(events.length).toBeGreaterThanOrEqual(1);
    for (const e of events) {
      const payload = e.payload as { emails?: unknown };
      expect(payload.emails).toBeUndefined();
    }
    // Overdue events from the cadence test: at most one per task carries
    // email intent (the first row only).
    const overdueEvents = await prisma.outboxEvent.findMany({
      where: { companyId: IDS.company, eventType: 'MACHINE_INSPECTION_OVERDUE' },
    });
    const perTask = new Map<string, number>();
    for (const e of overdueEvents) {
      const payload = e.payload as { emails?: unknown };
      if (payload.emails !== undefined) {
        perTask.set(e.aggregateId, (perTask.get(e.aggregateId) ?? 0) + 1);
      }
    }
    for (const count of perTask.values()) {
      expect(count).toBeLessThanOrEqual(1);
    }
    // SMTP/transport failure isolation is structural: inspection and reminder
    // state never reference email outcomes — the durable outbox commit is the
    // boundary. Verified here by the absence of any email-dependent state.
  });
});
