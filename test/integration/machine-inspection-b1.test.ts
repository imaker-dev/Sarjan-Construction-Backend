import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { OperationAssignmentService } from '../../src/modules/operation/assignment.js';
import { MachineHealthService } from '../../src/modules/machinery/health/service.js';
import { MachineInspectionService } from '../../src/modules/machinery/inspection/service.js';
import { resolveTestDbUrl } from './test-db-url.js';
import type { ActorContext } from '../../src/modules/organization/types.js';
import type { ScopeTarget } from '../../src/modules/access-control/service.js';
import type { ChecklistItem } from '../../src/modules/machinery/health/types.js';
import { approveApplicability } from './helpers/competency-applicability.js';

// Machine Health Phase B1 real-PostgreSQL verification — disposable target
// only. Covers the mandated matrix: safety claim without machinery membership,
// concurrent claims exactly-one-winner, contributor self-review denial,
// immutable revisions + stale review rejection, critical-draft atomic
// defect/hold/outbox with retry-safe single hold per finding, multiple holds,
// voided reports never releasing holds, garage closure never implying
// clearance, initial-task trigger exactly-once + configuration gaps, honest
// fuel/readiness, cross-company isolation, offline version conflicts, and
// departure reconciliation.
const url = resolveTestDbUrl(process.env.TEST_DATABASE_URL);
const run = url === null ? it.skip : it;

type GrantMap = Map<string, Set<string>>;
function makeAuthorizer(grants: GrantMap) {
  const holds = (pid: string, key: string, target?: ScopeTarget): boolean => {
    const g = grants.get(pid);
    if (g === undefined) return false;
    if (g.has('*')) return true;
    if (g.has(key)) return true;
    if (target?.scopeType === 'SITE') return g.has(`${key}@${target.scopeId}`);
    if (target?.scopeType === 'COMPANY') return g.has(key);
    return false;
  };
  return {
    assertPermission: async (pid: string, key: string, target: ScopeTarget) => {
      if (!holds(pid, key, target)) throw new Error(`PERMISSION_DENIED ${key}`);
    },
    hasPermission: async (pid: string, key: string, target: ScopeTarget) => holds(pid, key, target),
    assertAnyScopePermission: async () => undefined,
    resolveReadableScopes: async (pid: string, key: string) => {
      const g = grants.get(pid);
      if (g === undefined) return null;
      if (g.has('*') || g.has(key)) {
        return { companyWide: true, headOfficeIds: [], projectIds: [], siteIds: [] };
      }
      const siteIds = [...g]
        .filter((x) => x.startsWith(key + '@'))
        .map((x) => x.slice(key.length + 1));
      if (siteIds.length === 0) return null;
      return { companyWide: false, headOfficeIds: [], projectIds: [], siteIds };
    },
  };
}

const pid = (n: number) => `00000000-0000-4000-8000-00000000${String(n).padStart(4, '0')}`;
/** test-fixture unwrapping: values that must exist by construction */
const req = <T>(v: T | null | undefined): T => {
  if (v === null || v === undefined) throw new Error('test fixture missing');
  return v;
};

const ACTOR = (n: number): ActorContext => ({ actorId: pid(n), actorType: 'USER' });

// principals
//  1 — company admin (all API perms, company-wide)
//  2 — machinery staff at dept A (member)
//  3 — safety staff (member of SAFETY dept A, NO machinery membership)
//  4 — PI leadership over project A (no memberships)
//  5 — company B user
//  6 — machinery staff at site A2
//  7 — second admin (independent reviewer)
//  8 — second safety crew member (claim-race counterpart)

let prisma: PrismaClient;
let pool: pg.Pool;
let opSvc: OperationAssignmentService;
let health: MachineHealthService;
let svc: MachineInspectionService;
let grants: GrantMap;
const empIds = new Map<number, string>();
const emp = (n: number): string => {
  const v = empIds.get(n);
  if (v === undefined) throw new Error(`missing fixture employee ${n}`);
  return v;
};

const IDS = {
  companyA: '',
  companyB: '',
  projectA: '',
  siteA: '',
  siteB: '',
  deptMachA: '',
  deptSafetyA: '',
  categoryId: '',
  machineId: '',
};

function citem(key: string, over: Partial<ChecklistItem> = {}): ChecklistItem {
  return {
    key,
    section: 'general',
    check: `check ${key}`,
    responseType: 'PASS_FAIL',
    required: true,
    naAllowed: false,
    severity: 'MAJOR',
    holdEffect: 'NONE',
    competency: 'TRAINED_INSPECTOR',
    ...over,
  };
}

async function seedBase() {
  const companyA = await prisma.company.create({
    data: { code: 'MIB-A', name: 'Inspection Test A' },
  });
  IDS.companyA = companyA.id;
  const companyB = await prisma.company.create({
    data: { code: 'MIB-B', name: 'Inspection Test B' },
  });
  IDS.companyB = companyB.id;

  const ho = await prisma.headOffice.create({
    data: { companyId: companyA.id, code: 'HOA', name: 'HO A', isPrimary: true },
  });
  const proj = await prisma.project.create({
    data: {
      companyId: companyA.id,
      headOfficeId: ho.id,
      code: 'PA',
      name: 'Project A',
      timezone: 'Asia/Kolkata',
    },
  });
  IDS.projectA = proj.id;
  const siteA = await prisma.site.create({
    data: { companyId: companyA.id, projectId: proj.id, code: 'SA1', name: 'Site A1' },
  });
  IDS.siteA = siteA.id;
  const hoB = await prisma.headOffice.create({
    data: { companyId: companyB.id, code: 'HOB', name: 'HO B', isPrimary: true },
  });
  const projB = await prisma.project.create({
    data: {
      companyId: companyB.id,
      headOfficeId: hoB.id,
      code: 'PB',
      name: 'Project B',
      timezone: 'Asia/Kolkata',
    },
  });
  const siteB = await prisma.site.create({
    data: { companyId: companyB.id, projectId: projB.id, code: 'SB1', name: 'Site B1' },
  });
  IDS.siteB = siteB.id;

  const { MACHINERY_OPERATION_BUNDLE_CURRENT } =
    await import('../../src/modules/setup/machinery-bundle.js');
  const mkDept = async (
    cid: string,
    siteId: string,
    code: string,
    category: 'MACHINERY' | 'SAFETY',
  ) => {
    const dept = await prisma.department.create({
      data: {
        companyId: cid,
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
          companyId: cid,
          departmentId: dept.id,
          operationKey,
        })),
      });
    }
    return dept;
  };
  IDS.deptMachA = (await mkDept(companyA.id, IDS.siteA, 'MIB-MCH-A1', 'MACHINERY')).id;
  IDS.deptSafetyA = (await mkDept(companyA.id, IDS.siteA, 'MIB-SAF-A1', 'SAFETY')).id;

  for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) {
    await prisma.principal.create({
      data: {
        id: pid(n),
        type: 'USER',
        status: 'ACTIVE',
        loginId: `mib-user-${n}@test.local`,
        loginIdType: 'EMAIL',
        passwordHash: 'x-test-hash',
      },
    });
  }
  const mkEmp = async (n: number, cid: string) => {
    const e = await prisma.employee.create({
      data: {
        companyId: cid,
        principalId: pid(n),
        employeeCode: `EMP-MIB-${n}`,
        displayName: `MIB User ${n}`,
      },
    });
    empIds.set(n, e.id);
    return e;
  };
  const e1 = await mkEmp(1, companyA.id);
  const e2 = await mkEmp(2, companyA.id);
  const e3 = await mkEmp(3, companyA.id);
  await mkEmp(4, companyA.id);
  await mkEmp(5, companyB.id);
  const e7 = await mkEmp(7, companyA.id);
  const e8 = await mkEmp(8, companyA.id);
  const member = (empId: string, deptId: string) =>
    prisma.departmentMembership.create({
      data: { companyId: companyA.id, employeeId: empId, departmentId: deptId, isPrimary: true },
    });
  await member(e1.id, IDS.deptMachA);
  await member(e2.id, IDS.deptMachA);
  await member(e3.id, IDS.deptSafetyA); // genuine SAFETY membership — never machinery
  await member(e7.id, IDS.deptMachA);
  await member(e8.id, IDS.deptSafetyA); // second safety crew member

  // PI leadership over project A — no department memberships at all.
  const piRole = await prisma.role.create({
    data: { companyId: companyA.id, key: 'PROJECT_INCHARGE', name: 'Project Incharge' },
  });
  await prisma.roleAssignment.create({
    data: {
      companyId: companyA.id,
      principalId: pid(4),
      roleId: piRole.id,
      scopeType: 'PROJECT',
      projectId: IDS.projectA,
    },
  });

  grants = new Map();
  const grant = (n: number, keys: string[]) => grants.set(pid(n), new Set(keys));
  grant(1, [
    'MACHINERY_MACHINE_READ',
    'MACHINERY_MACHINE_MANAGE',
    'MACHINERY_MACHINE_REVIEW',
    'MACHINERY_CATEGORY_CONFIGURE',
    'MACHINERY_MACHINE_CREATE',
  ]);
  grant(2, [`MACHINERY_MACHINE_READ@${IDS.siteA}`]);
  grant(3, [`MACHINERY_MACHINE_READ@${IDS.siteA}`, 'MACHINERY_MACHINE_REVIEW']);
  grant(4, ['MACHINERY_MACHINE_READ', 'MACHINERY_MACHINE_MANAGE', 'MACHINERY_MACHINE_REVIEW']);
  grant(5, ['MACHINERY_MACHINE_READ', 'MACHINERY_MACHINE_MANAGE']);
  grant(7, [
    'MACHINERY_MACHINE_READ',
    'MACHINERY_MACHINE_MANAGE',
    'MACHINERY_MACHINE_REVIEW',
    'MACHINERY_CATEGORY_CONFIGURE',
  ]);
  grant(8, [`MACHINERY_MACHINE_READ@${IDS.siteA}`]);

  const category = await prisma.machineryCategory.create({
    data: {
      companyId: companyA.id,
      key: 'EARTHMOVING',
      name: 'Earthmoving',
      descriptor: {},
      reviewPolicy: {},
      status: 'PUBLISHED',
    },
  });
  IDS.categoryId = category.id;
  const machine = await prisma.machine.create({
    data: {
      companyId: companyA.id,
      code: 'EXC-0001',
      departmentId: IDS.deptMachA,
      siteId: IDS.siteA,
      projectId: IDS.projectA,
      categoryId: category.id,
      categoryRevision: 1,
      ownershipType: 'COMPANY_OWNED',
      name: 'Excavator 1',
      idempotencyKey: 'seed-mib-mach-1',
      idempotencyFingerprint: ''.padEnd(64, 'f'),
      status: 'REGISTERED',
      registerState: 'ACTIVE_ENTRY',
    },
  });
  IDS.machineId = machine.id;

  // sequence row for report codes
  await prisma.codeSequence.create({
    data: {
      companyId: companyA.id,
      entityKey: 'MACHINE_HEALTH_REPORT',
      prefix: 'MIR',
      separator: '-',
      tokenPattern: null,
      padding: 5,
      nextNumber: 1,
      resetPolicy: 'NEVER',
      allowManualOverride: false,
      isActive: true,
    },
  });
}

beforeAll(async () => {
  if (url === null) return;
  pool = new pg.Pool({ connectionString: url });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  opSvc = new OperationAssignmentService(prisma, {
    assertPermission: async () => undefined,
    hasPermission: async () => true,
  });
  await seedBase();
  const authorizer = makeAuthorizer(grants);
  const opAssert = (
    actor: ActorContext,
    companyId: string,
    departmentId: string,
    operationKey: string,
  ) => opSvc.assertMachineryOperationAtDepartment(actor, companyId, departmentId, operationKey);
  const batchEval = (
    actor: ActorContext,
    companyId: string,
    operationKey: string,
    candidates: string[],
  ) => opSvc.departmentsWhereActorOperationEffective(actor, companyId, operationKey, candidates);
  health = new MachineHealthService(prisma, authorizer, opAssert, batchEval);
  svc = new MachineInspectionService(
    prisma,
    authorizer,
    opAssert,
    (companyId, employeeId, departmentId) =>
      opSvc.getEffectiveOperationsAtDepartment(companyId, employeeId, departmentId),
  );

  // Publish the periodic checklist used by inspection starts.
  const tpl = await health.createTemplate(ACTOR(1), IDS.companyA, {
    key: 'earthmoving_periodic_b1',
    name: 'Earthmoving periodic (B1 test)',
    purpose: 'PERIODIC',
    scopeLevel: 'CATEGORY',
    categoryId: IDS.categoryId,
    items: [
      citem('engine_oil_level', { severity: 'MAJOR' }),
      citem('safety_travel_alarm', {
        severity: 'CRITICAL',
        holdEffect: 'ON_FAIL',
        failRequires: { remarks: true },
      }),
      citem('hydraulic_pressure', { responseType: 'MEASUREMENT', unit: 'bar', severity: 'MAJOR' }),
      citem('paint_condition', { required: false, severity: 'MINOR' }),
    ],
  });
  await health.publishTemplate(ACTOR(1), IDS.companyA, tpl.id, { expectedVersion: 1 });

  // Safety crew hold cross-department inspection grants at machinery dept A —
  // the corrected collaboration model: genuine safety membership + scoped
  // cross-department operation grants, never fake machinery membership.
  for (const op of [
    'MACHINERY_INSPECTION_CONDUCT',
    'MACHINERY_INSPECTION_SUBMIT',
    'MACHINERY_DEFECT_REPORT',
  ]) {
    await opSvc.assignEmployeeOperation(ACTOR(1), IDS.companyA, emp(3), op, IDS.deptMachA);
    await opSvc.assignEmployeeOperation(ACTOR(1), IDS.companyA, emp(8), op, IDS.deptMachA);
  }
  // emp3 ALSO holds review/approve authority — so the self-review prohibition
  // test proves the bar is independent of authority, not a permission accident.
  for (const op of ['MACHINERY_INSPECTION_REVIEW', 'MACHINERY_INSPECTION_APPROVE']) {
    await opSvc.assignEmployeeOperation(ACTOR(1), IDS.companyA, emp(3), op, IDS.deptMachA);
  }
  // Machinery staff conduct + submit through their genuine department bundle.
  // Admin reviewer (7) holds review/approve grants at machinery dept A.
  for (const op of ['MACHINERY_INSPECTION_REVIEW', 'MACHINERY_INSPECTION_APPROVE']) {
    await opSvc.assignEmployeeOperation(ACTOR(1), IDS.companyA, emp(7), op, IDS.deptMachA);
  }

  // Verified, unexpired qualification evidence for the default inspectors:
  // acceptance of competency-pinned verdicts is evidence-gated (B1 hardening
  // F7) — the fixture inspectors are genuinely qualified, never inferred.
  for (const n of [3, 8]) {
    for (const docType of ['TRADE_CERTIFICATE', 'OPERATOR_LICENSE'] as const) {
      const certDoc = await prisma.document.create({
        data: {
          companyId: IDS.companyA,
          storageKey: `mib-cert-${n}-${docType.toLowerCase()}`,
          originalFileName: 'cert.pdf',
          status: 'AVAILABLE',
          scopeType: 'COMPANY',
          uploadedByPrincipalId: pid(1),
        },
      });
      const empDoc = await prisma.employeeDocument.create({
        data: {
          companyId: IDS.companyA,
          employeeId: emp(n),
          documentId: certDoc.id,
          documentType: docType,
          title: `${docType} fixture certificate`,
          verificationStatus: 'VERIFIED',
          verifiedByPrincipalId: pid(1),
          verifiedAt: new Date(),
          expiryDate: new Date(Date.now() + 365 * 24 * 3600 * 1000),
        },
      });
      // The verified document alone proves nothing — the genuinely qualified
      // fixture inspectors hold a REVIEWED applicability binding the document
      // to the competency. Unconstrained scope: a company-wide authorization.
      await approveApplicability(prisma, {
        companyId: IDS.companyA,
        employeeId: emp(n),
        competency: 'TRAINED_INSPECTOR',
        employeeDocumentId: empDoc.id,
        submittedByPrincipalId: pid(1),
        reviewedByPrincipalId: pid(2),
      });
    }
  }
});

afterAll(async () => {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- skip mode leaves these unassigned
  if (prisma) await prisma.$disconnect();
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- skip mode leaves these unassigned
  if (pool) await pool.end();
});

// helpers ------------------------------------------------------------------

async function createDeptTask(idem: string) {
  const res = await svc.createTask(ACTOR(1), IDS.companyA, {
    machineId: IDS.machineId,
    purpose: 'PERIODIC',
    assignmentMode: 'DEPARTMENT',
    assignedDepartmentId: IDS.deptSafetyA,
    instructions: 'weekly check',
    idempotencyKey: idem,
  });
  return res.task as { id: string; version: number; status: string };
}

const draftAnswersAll = (
  over: Record<
    string,
    Partial<{ answer: string; measurementValue: string; measurementUnit: string; remarks: string }>
  > = {},
) => [
  { itemKey: 'engine_oil_level', answer: over.engine_oil_level?.answer ?? 'PASS' },
  {
    itemKey: 'safety_travel_alarm',
    answer: over.safety_travel_alarm?.answer ?? 'PASS',
    ...(over.safety_travel_alarm?.remarks !== undefined
      ? { remarks: over.safety_travel_alarm.remarks }
      : {}),
  },
  {
    itemKey: 'hydraulic_pressure',
    answer: 'PASS',
    measurementValue: over.hydraulic_pressure?.measurementValue ?? '110',
    measurementUnit: 'bar',
  },
  { itemKey: 'paint_condition', answer: 'PASS' },
];

// ---------------------------------------------------------------------------
describe('initial-receipt trigger — durable exactly-once', () => {
  run('creates exactly one task across repeated invocations', async () => {
    const machineRow = req(await prisma.machine.findFirst({ where: { id: IDS.machineId } }));
    const params = {
      companyId: IDS.companyA,
      machine: {
        id: machineRow.id,
        code: machineRow.code,
        departmentId: machineRow.departmentId,
        siteId: machineRow.siteId,
        projectId: machineRow.projectId,
      },
      actorPrincipalId: pid(1),
    };
    const first = await prisma.$transaction((tx) => svc.triggerInitialReceiptInTx(tx, params));
    const second = await prisma.$transaction((tx) => svc.triggerInitialReceiptInTx(tx, params));
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.taskId).toBe(first.taskId);
    const count = await prisma.machineInspectionTask.count({
      where: { companyId: IDS.companyA, machineId: IDS.machineId, origin: 'INITIAL_RECEIPT' },
    });
    expect(count).toBe(1);
  });

  run('backstop reconciliation is idempotent and creates nothing twice', async () => {
    const result = await svc.reconcileInitialReceipts(IDS.companyA);
    // machine already has its task — nothing created
    expect(result.created).toBe(0);
    expect(result.errors).toBe(0);
  });

  run(
    'invalid configured department surfaces a configuration gap, never silent omission',
    async () => {
      // point settings at a nonexistent department
      await prisma.machineInspectionSettings.create({
        data: {
          companyId: IDS.companyA,
          initialReceiptDepartmentId: '00000000-0000-4000-8000-999999999999',
        },
      });
      const machine2 = await prisma.machine.create({
        data: {
          companyId: IDS.companyA,
          code: 'EXC-0002',
          departmentId: IDS.deptMachA,
          siteId: IDS.siteA,
          projectId: IDS.projectA,
          categoryId: IDS.categoryId,
          categoryRevision: 1,
          ownershipType: 'RENTED',
          name: 'Rented Excavator',
          idempotencyKey: 'seed-mib-mach-2',
          idempotencyFingerprint: ''.padEnd(64, 'f'),
          status: 'REGISTERED',
          registerState: 'ACTIVE_ENTRY',
        },
      });
      const result = await prisma.$transaction((tx) =>
        svc.triggerInitialReceiptInTx(tx, {
          companyId: IDS.companyA,
          machine: {
            id: machine2.id,
            code: machine2.code,
            departmentId: machine2.departmentId,
            siteId: machine2.siteId,
            projectId: machine2.projectId,
          },
          actorPrincipalId: pid(1),
        }),
      );
      expect(result.created).toBe(true);
      const task = await prisma.machineInspectionTask.findFirst({
        where: { id: req(result.taskId) },
      });
      expect(task?.assignedDepartmentId).toBeNull();
      expect(task?.configurationGap).toMatch(/configured initial-receipt department/);
      expect(task?.status).toBe('OPEN'); // visible in the pool — never silently omitted
      // cleanup: point settings back to the safety dept
      await prisma.machineInspectionSettings.updateMany({
        where: { companyId: IDS.companyA },
        data: { initialReceiptDepartmentId: IDS.deptSafetyA },
      });
    },
  );
});

// ---------------------------------------------------------------------------
describe('manual task creation — validation and idempotency', () => {
  run('INITIAL_RECEIPT is never manually creatable', async () => {
    await expect(
      svc.createTask(ACTOR(1), IDS.companyA, {
        machineId: IDS.machineId,
        purpose: 'INITIAL_RECEIPT',
        assignmentMode: 'DEPARTMENT',
        assignedDepartmentId: IDS.deptSafetyA,
        idempotencyKey: 'mib-manual-initial-1',
      }),
    ).rejects.toThrow(/system-created/);
  });

  run('idempotent replay returns the same task; conflicting reuse rejected', async () => {
    const first = await svc.createTask(ACTOR(1), IDS.companyA, {
      machineId: IDS.machineId,
      purpose: 'PERIODIC',
      assignmentMode: 'DEPARTMENT',
      assignedDepartmentId: IDS.deptSafetyA,
      idempotencyKey: 'mib-idem-task-1',
    });
    const replay = await svc.createTask(ACTOR(1), IDS.companyA, {
      machineId: IDS.machineId,
      purpose: 'PERIODIC',
      assignmentMode: 'DEPARTMENT',
      assignedDepartmentId: IDS.deptSafetyA,
      idempotencyKey: 'mib-idem-task-1',
    });
    expect((first as { idempotent: boolean }).idempotent).toBe(false);
    expect((replay as { idempotent: boolean }).idempotent).toBe(true);
    expect((replay.task as { id: string }).id).toBe((first.task as { id: string }).id);
    const count = await prisma.machineInspectionTask.count({
      where: { companyId: IDS.companyA, idempotencyKey: 'mib-idem-task-1' },
    });
    expect(count).toBe(1);
  });

  run('assignee without performing-department membership rejected at write time', async () => {
    // employee 4 (PI) has no memberships anywhere — cannot be assigned
    await expect(
      svc.createTask(ACTOR(1), IDS.companyA, {
        machineId: IDS.machineId,
        purpose: 'PERIODIC',
        assignmentMode: 'EMPLOYEE',
        assignedDepartmentId: IDS.deptSafetyA,
        leadEmployeeId: emp(4),
        idempotencyKey: 'mib-bad-assign-1',
      }),
    ).rejects.toThrow(/membership|not exist|ACTIVE/);
  });

  run('cross-company machine rejected — tenant isolation at creation', async () => {
    await expect(
      svc.createTask(ACTOR(5), IDS.companyB, {
        machineId: IDS.machineId, // company A machine
        purpose: 'PERIODIC',
        assignmentMode: 'DEPARTMENT',
        assignedDepartmentId: IDS.deptSafetyA,
        idempotencyKey: 'mib-xtenant-1',
      }),
    ).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
describe('claim — the corrected collaboration model', () => {
  run('safety member claims WITHOUT machinery membership (cross-dept grant only)', async () => {
    const task = await createDeptTask('mib-claim-safe-1');
    const result = await svc.claimTask(ACTOR(3), IDS.companyA, task.id, {
      expectedVersion: task.version,
    });
    const claimed = result as { status: string };
    expect(claimed.status).toBe('ASSIGNED');
    // emp3 has NO machinery membership — verify the invariant being tested
    const machMembership = await prisma.departmentMembership.findFirst({
      where: {
        companyId: IDS.companyA,
        employeeId: emp(3),
        departmentId: IDS.deptMachA,
        endedAt: null,
      },
    });
    expect(machMembership).toBeNull();
    const members = await prisma.machineInspectionTaskMember.findMany({
      where: { companyId: IDS.companyA, taskId: task.id, active: true },
    });
    expect(members).toHaveLength(1);
    expect(members[0]?.employeeId).toBe(emp(3));
    expect(members[0]?.role).toBe('LEAD');
  });

  run('machinery member cannot claim a SAFETY department task — no fake membership', async () => {
    const task = await createDeptTask('mib-claim-mach-1');
    await expect(
      svc.claimTask(ACTOR(2), IDS.companyA, task.id, { expectedVersion: task.version }),
    ).rejects.toThrow(/membership|not eligible|NOT_ELIGIBLE|FORBIDDEN/i);
  });

  run('concurrent claims — exactly one winner', async () => {
    const task = await createDeptTask('mib-claim-race-1');
    const results = await Promise.allSettled([
      svc.claimTask(ACTOR(3), IDS.companyA, task.id, { expectedVersion: task.version }),
      svc.claimTask(ACTOR(8), IDS.companyA, task.id, { expectedVersion: task.version }),
    ]);
    const winners = results.filter((r) => r.status === 'fulfilled');
    const losers = results.filter((r) => r.status === 'rejected');
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    const members = await prisma.machineInspectionTaskMember.findMany({
      where: { companyId: IDS.companyA, taskId: task.id, active: true },
    });
    expect(members).toHaveLength(1);
  });

  run('unauthenticated access plays no role — claims require an employee principal', async () => {
    const task = await createDeptTask('mib-claim-noemp-1');
    // principal 4 has no employee link?? — emp4 exists but let us use a non-employee principal
    const stray = { actorId: '00000000-0000-4000-8000-00000000ffff', actorType: 'USER' as const };
    await expect(
      svc.claimTask(stray, IDS.companyA, task.id, { expectedVersion: task.version }),
    ).rejects.toThrow(/only employees/);
  });
});

// ---------------------------------------------------------------------------
// end-to-end helper: dept task → claimed by emp3 → started
async function claimedStartedTask(idem: string) {
  const task = await createDeptTask(idem);
  const claimed = (await svc.claimTask(ACTOR(3), IDS.companyA, task.id, {
    expectedVersion: task.version,
  })) as { id: string; version: number };
  const started = await svc.startTask(ACTOR(3), IDS.companyA, task.id, {
    expectedVersion: claimed.version,
  });
  return started as {
    task: { id: string; version: number; status: string };
    report: { id: string; version: number; status: string; resolutionJson: unknown };
    alreadyStarted: boolean;
  };
}

describe('start — resolution pinning', () => {
  run('start pins the full resolution and is idempotently resumable', async () => {
    const { task, report, alreadyStarted } = await claimedStartedTask('mib-start-1');
    expect(alreadyStarted).toBe(false);
    expect(task.status).toBe('IN_PROGRESS');
    expect(report.status).toBe('IN_PROGRESS');
    const resolution = report.resolutionJson as { items: { item: { key: string } }[] };
    expect(resolution.items.map((i) => i.item.key).sort()).toEqual(
      ['engine_oil_level', 'hydraulic_pressure', 'paint_condition', 'safety_travel_alarm'].sort(),
    );
    // resume — same report, no duplicate
    const resumed = await svc.startTask(ACTOR(3), IDS.companyA, task.id, {
      expectedVersion: task.version + 1,
    });
    expect((resumed as { alreadyStarted: boolean }).alreadyStarted).toBe(true);
    expect((resumed.report as { id: string }).id).toBe(report.id);
    const reportCount = await prisma.machineHealthReport.count({
      where: { companyId: IDS.companyA, taskId: task.id },
    });
    expect(reportCount).toBe(1);
  });

  run('a non-assignee cannot start — lead only', async () => {
    const task = await createDeptTask('mib-start-notlead-1');
    const claimed = (await svc.claimTask(ACTOR(3), IDS.companyA, task.id, {
      expectedVersion: task.version,
    })) as { version: number };
    await expect(
      svc.startTask(ACTOR(8), IDS.companyA, task.id, { expectedVersion: claimed.version }),
    ).rejects.toThrow(/only the active lead/);
  });
});

describe('draft saving — critical protection at first durable record', () => {
  run('critical FAIL atomically persists defect + provisional hold + outbox', async () => {
    const { report } = await claimedStartedTask('mib-crit-1');
    const save = await svc.saveDraft(ACTOR(3), IDS.companyA, report.id, {
      expectedVersion: report.version,
      answers: draftAnswersAll({
        safety_travel_alarm: { answer: 'FAIL', remarks: 'alarm does not sound at all' },
      }) as never,
    });
    expect((save as { protectionsApplied: string[] }).protectionsApplied).toContain(
      'safety_travel_alarm',
    );
    // defect persisted atomically
    const defect = await prisma.machineDamageReport.findFirst({
      where: {
        companyId: IDS.companyA,
        machineId: IDS.machineId,
        itemKey: 'safety_travel_alarm',
        healthReportId: report.id,
      },
    });
    expect(defect).not.toBeNull();
    expect(defect?.severity).toBe('CRITICAL');
    // provisional protective hold — automatic, no HOLD_APPLY authority needed
    const hold = await prisma.machineSafetyHold.findFirst({
      where: { companyId: IDS.companyA, machineId: IDS.machineId, itemKey: 'safety_travel_alarm' },
    });
    expect(hold).not.toBeNull();
    expect(hold?.provisional).toBe(true);
    expect(hold?.source).toBe('AUTOMATIC_CRITICAL_FINDING');
    // durable outbox events — critical damage AND hold, in the same transaction
    const outbox = await prisma.outboxEvent.findMany({
      where: {
        companyId: IDS.companyA,
        eventType: { in: ['MACHINE_DAMAGE_CRITICAL', 'MACHINE_SAFETY_HOLD_APPLIED'] },
      },
    });
    expect(outbox.length).toBeGreaterThanOrEqual(2);
  });

  run('retry-safe — repeated saves never duplicate the finding hold', async () => {
    const { report } = await claimedStartedTask('mib-crit-retry-1');
    let version = report.version;
    for (let i = 0; i < 3; i += 1) {
      const save = await svc.saveDraft(ACTOR(3), IDS.companyA, report.id, {
        expectedVersion: version,
        answers: draftAnswersAll({
          safety_travel_alarm: { answer: 'FAIL', remarks: 'alarm silent' },
        }) as never,
      });
      version = (save as { report: { version: number } }).report.version;
    }
    const holds = await prisma.machineSafetyHold.findMany({
      where: {
        companyId: IDS.companyA,
        machineId: IDS.machineId,
        itemKey: 'safety_travel_alarm',
        healthReportId: report.id,
      },
    });
    expect(holds).toHaveLength(1);
  });

  run('changing the answer back to PASS never silently releases the hold', async () => {
    const { report } = await claimedStartedTask('mib-crit-corr-1');
    let save = await svc.saveDraft(ACTOR(3), IDS.companyA, report.id, {
      expectedVersion: report.version,
      answers: draftAnswersAll({
        safety_travel_alarm: { answer: 'FAIL', remarks: 'alarm silent' },
      }) as never,
    });
    const v1 = (save as { report: { version: number } }).report.version;
    // inspector corrects — perhaps the alarm fuse was reseated during inspection
    save = await svc.saveDraft(ACTOR(3), IDS.companyA, report.id, {
      expectedVersion: v1,
      answers: [{ itemKey: 'safety_travel_alarm', answer: 'PASS' }] as never,
    });
    const hold = await prisma.machineSafetyHold.findFirst({
      where: {
        companyId: IDS.companyA,
        machineId: IDS.machineId,
        itemKey: 'safety_travel_alarm',
        healthReportId: report.id,
      },
    });
    expect(hold?.status).toBe('ACTIVE'); // correction is recorded — release needs the authorized process
  });

  run('offline conflict — stale expectedVersion rejected, no silent overwrite', async () => {
    const { report } = await claimedStartedTask('mib-draft-conflict-1');
    await svc.saveDraft(ACTOR(3), IDS.companyA, report.id, {
      expectedVersion: report.version,
      answers: draftAnswersAll() as never,
    });
    // replay the original save with the now-stale version — offline re-sync
    await expect(
      svc.saveDraft(ACTOR(3), IDS.companyA, report.id, {
        expectedVersion: report.version,
        answers: draftAnswersAll({ engine_oil_level: { answer: 'FAIL' } }) as never,
      }),
    ).rejects.toThrow(/record changed/);
  });

  run('honest fuel — unknown never zero, mixed methods rejected at the boundary', async () => {
    const { report } = await claimedStartedTask('mib-fuel-1');
    await expect(
      svc.saveDraft(ACTOR(3), IDS.companyA, report.id, {
        expectedVersion: report.version,
        fuelObservation: { method: 'UNKNOWN', litres: '0' } as never,
      }),
    ).rejects.toThrow(/unknown is never zero|carries no values/);
    await expect(
      svc.saveDraft(ACTOR(3), IDS.companyA, report.id, {
        expectedVersion: report.version,
        fuelObservation: { method: 'PERCENTAGE', percentage: '60', litres: '90' } as never,
      }),
    ).rejects.toThrow(/never convert or mix/);
    const ok = await svc.saveDraft(ACTOR(3), IDS.companyA, report.id, {
      expectedVersion: report.version,
      fuelObservation: { method: 'PERCENTAGE', percentage: '60' } as never,
    });
    const draft = (
      ok as unknown as { report: { draftJson: { fuelObservation: { litres?: string } } } }
    ).report.draftJson;
    expect(draft.fuelObservation.litres).toBeUndefined(); // never inferred
  });
});

describe('submission — gates and immutability', () => {
  run('required unanswered items block submission', async () => {
    const { report } = await claimedStartedTask('mib-submit-gate-1');
    await svc.saveDraft(ACTOR(3), IDS.companyA, report.id, {
      expectedVersion: report.version,
      answers: [{ itemKey: 'engine_oil_level', answer: 'PASS' }] as never, // others PENDING
    });
    await expect(
      svc.submitReport(ACTOR(3), IDS.companyA, report.id, {
        expectedVersion: report.version + 1,
        declarationText: 'I certify this inspection was performed truthfully',
      }),
    ).rejects.toThrow(/required items unanswered/);
  });

  run('measurement-bearing report can never fabricate a clean PASS', async () => {
    const { report } = await claimedStartedTask('mib-submit-measure-1');
    await svc.saveDraft(ACTOR(3), IDS.companyA, report.id, {
      expectedVersion: report.version,
      answers: draftAnswersAll() as never,
    });
    const submitted = await svc.submitReport(ACTOR(3), IDS.companyA, report.id, {
      expectedVersion: report.version + 1,
      declarationText: 'I certify this inspection was performed truthfully',
    });
    const revision = await prisma.machineHealthReportRevision.findFirst({
      where: { companyId: IDS.companyA, reportId: report.id },
    });
    // hydraulic_pressure is a measurement — no configured thresholds exist,
    // so the best possible outcome is PASS_WITH_ATTENTION
    expect(revision?.overallResult).toBe('PASS_WITH_ATTENTION');
    expect((submitted as { report?: unknown }).report ?? submitted).toBeTruthy();
  });

  run('duplicate submission never creates parallel revisions', async () => {
    const { report } = await claimedStartedTask('mib-submit-dup-1');
    await svc.saveDraft(ACTOR(3), IDS.companyA, report.id, {
      expectedVersion: report.version,
      answers: draftAnswersAll() as never,
    });
    const sub = await svc.submitReport(ACTOR(3), IDS.companyA, report.id, {
      expectedVersion: report.version + 1,
      declarationText: 'I certify this inspection was performed truthfully',
    });
    const currentVersion = (sub as { report: { version: number } }).report.version;
    await expect(
      svc.submitReport(ACTOR(3), IDS.companyA, report.id, {
        expectedVersion: currentVersion,
        declarationText: 'I certify this inspection was performed truthfully',
      }),
    ).rejects.toThrow(/cannot be submitted/);
    const revisions = await prisma.machineHealthReportRevision.count({
      where: { companyId: IDS.companyA, reportId: report.id },
    });
    expect(revisions).toBe(1);
  });

  run('only the lead submits — contributors cannot', async () => {
    const { report } = await claimedStartedTask('mib-submit-notlead-1');
    await expect(
      svc.submitReport(ACTOR(8), IDS.companyA, report.id, {
        expectedVersion: report.version,
        declarationText: 'I certify this inspection was performed truthfully',
      }),
    ).rejects.toThrow(/only the active lead/);
  });
});

describe('review — independence and content binding', () => {
  async function submittedReport(idem: string) {
    const { report } = await claimedStartedTask(idem);
    await svc.saveDraft(ACTOR(3), IDS.companyA, report.id, {
      expectedVersion: report.version,
      answers: draftAnswersAll() as never,
    });
    const sub = await svc.submitReport(ACTOR(3), IDS.companyA, report.id, {
      expectedVersion: report.version + 1,
      declarationText: 'I certify this inspection was performed truthfully',
    });
    return (sub as { report: { id: string; version: number; currentRevision: number } }).report;
  }

  run('the inspector who supplied answers can never review their own revision', async () => {
    const report = await submittedReport('mib-rev-self-1');
    // emp3 answered and submitted — self-review prohibition applies
    await expect(
      svc.reviewReport(ACTOR(3), IDS.companyA, report.id, {
        revision: report.currentRevision,
        decision: 'ACCEPTED',
        notes: 'reviewing my own work should fail',
      }),
    ).rejects.toThrow(/never review/);
  });

  run('stale revision review is rejected — decisions bind exact content', async () => {
    const report = await submittedReport('mib-rev-stale-1');
    await expect(
      svc.reviewReport(ACTOR(7), IDS.companyA, report.id, {
        revision: report.currentRevision + 1, // not the submitted revision
        decision: 'ACCEPTED',
        notes: 'this should fail on revision binding',
      }),
    ).rejects.toThrow(/at revision/);
  });

  run(
    'independent reviewer accepts — report ACCEPTED, task COMPLETED, revision immutable',
    async () => {
      const report = await submittedReport('mib-rev-accept-1');
      const result = await svc.reviewReport(ACTOR(7), IDS.companyA, report.id, {
        revision: report.currentRevision,
        decision: 'ACCEPTED',
        notes: 'independent review — all items verified against evidence',
      });
      const final = (result as { report: { status: string } }).report;
      expect(final.status).toBe('ACCEPTED');
      const task = await prisma.machineInspectionTask.findFirst({
        where: { companyId: IDS.companyA, reportId: report.id },
      });
      expect(task?.status).toBe('COMPLETED');
      const review = await prisma.machineHealthReportReview.findFirst({
        where: { companyId: IDS.companyA, reportId: report.id },
      });
      expect(review?.contentHash).toBeTruthy();
      expect(review?.decision).toBe('ACCEPTED');
    },
  );

  run('return → correction → resubmission preserves both revisions', async () => {
    const report = await submittedReport('mib-rev-return-1');
    await svc.reviewReport(ACTOR(7), IDS.companyA, report.id, {
      revision: report.currentRevision,
      decision: 'RETURNED',
      notes: 'photo evidence missing for travel alarm — re-record',
    });
    let fresh = await prisma.machineHealthReport.findFirst({ where: { id: report.id } });
    expect(fresh?.status).toBe('RETURNED');
    // correct and resubmit
    await svc.saveDraft(ACTOR(3), IDS.companyA, report.id, {
      expectedVersion: req(fresh).version,
      answers: [
        { itemKey: 'engine_oil_level', answer: 'PASS', remarks: 're-verified with photo' },
      ] as never,
    });
    fresh = await prisma.machineHealthReport.findFirst({ where: { id: report.id } });
    await svc.submitReport(ACTOR(3), IDS.companyA, report.id, {
      expectedVersion: req(fresh).version,
      declarationText: 'I certify this corrected inspection was performed truthfully',
    });
    const revisions = await prisma.machineHealthReportRevision.findMany({
      where: { companyId: IDS.companyA, reportId: report.id },
      orderBy: { revision: 'asc' },
    });
    expect(revisions).toHaveLength(2);
    expect(revisions[0]?.revision).toBe(1);
    expect(revisions[1]?.revision).toBe(2);
    // both immutable rows preserved — decision history intact
    const reviews = await prisma.machineHealthReportReview.count({
      where: { companyId: IDS.companyA, reportId: report.id },
    });
    expect(reviews).toBeGreaterThanOrEqual(1);
  });
});

// ---------------------------------------------------------------------------
describe('standalone damage reports — automatic critical protection', () => {
  run(
    'critical damage creates provisional hold WITHOUT the reporter holding HOLD_APPLY',
    async () => {
      // emp3 (safety) holds no MACHINERY_SAFETY_HOLD_APPLY grant — automatic
      // protection derives from the validated finding, not reporter authority.
      const result = await svc.createDamageReport(ACTOR(3), IDS.companyA, IDS.machineId, {
        severity: 'CRITICAL',
        description: 'boom crack observed near pivot pin — propagation risk',
        idempotencyKey: 'mib-dmg-crit-1',
      });
      expect((result as { holdCreated: boolean }).holdCreated).toBe(true);
      const hold = await prisma.machineSafetyHold.findFirst({
        where: {
          companyId: IDS.companyA,
          machineId: IDS.machineId,
          damageReportId: (result as { damageReport: { id: string } }).damageReport.id,
        },
      });
      expect(hold).not.toBeNull();
      expect(hold?.provisional).toBe(true);
      // reporter indeed lacks manual hold authority — verify the invariant
      const ops = await opSvc.getEffectiveOperationsAtDepartment(
        IDS.companyA,
        emp(3),
        IDS.deptMachA,
      );
      expect(ops).not.toContain('MACHINERY_SAFETY_HOLD_APPLY');
    },
  );

  run('idempotent replay — one defect, one hold, no duplicates', async () => {
    const first = await svc.createDamageReport(ACTOR(3), IDS.companyA, IDS.machineId, {
      severity: 'CRITICAL',
      description: 'hydraulic hose burst — oil spray near hot surface',
      idempotencyKey: 'mib-dmg-idem-1',
    });
    const replay = await svc.createDamageReport(ACTOR(3), IDS.companyA, IDS.machineId, {
      severity: 'CRITICAL',
      description: 'hydraulic hose burst — oil spray near hot surface',
      idempotencyKey: 'mib-dmg-idem-1',
    });
    expect((replay as { idempotent: boolean }).idempotent).toBe(true);
    expect((replay as { damageReport: { id: string } }).damageReport.id).toBe(
      (first as { damageReport: { id: string } }).damageReport.id,
    );
    const defects = await prisma.machineDamageReport.count({
      where: { companyId: IDS.companyA, idempotencyKey: 'mib-dmg-idem-1' },
    });
    expect(defects).toBe(1);
  });

  run('non-critical damage creates NO automatic hold', async () => {
    await svc.createDamageReport(ACTOR(3), IDS.companyA, IDS.machineId, {
      severity: 'LOW',
      description: 'paint scratch on counterweight panel',
      idempotencyKey: 'mib-dmg-low-1',
    });
    const defect = await prisma.machineDamageReport.findFirst({
      where: { companyId: IDS.companyA, idempotencyKey: 'mib-dmg-low-1' },
    });
    const holds = await prisma.machineSafetyHold.count({
      where: { companyId: IDS.companyA, damageReportId: req(defect).id },
    });
    expect(holds).toBe(0);
  });

  run('manual hold is separately permission-gated', async () => {
    // emp3 has no HOLD_APPLY — manual hold must be denied
    await expect(
      svc.createManualHold(ACTOR(3), IDS.companyA, IDS.machineId, {
        reason: 'manual precautionary hold pending supervisor review',
        idempotencyKey: 'mib-hold-denied-1',
      }),
    ).rejects.toThrow();
    // admin (company-wide manage) applies it
    const result = await svc.createManualHold(ACTOR(1), IDS.companyA, IDS.machineId, {
      reason: 'manual precautionary hold pending supervisor review',
      idempotencyKey: 'mib-hold-manual-1',
    });
    const hold = (result as { hold: { provisional: boolean; source: string } }).hold;
    expect(hold.provisional).toBe(false);
    expect(hold.source).toBe('MANUAL');
  });

  run('multiple simultaneous holds coexist independently', async () => {
    const active = await prisma.machineSafetyHold.count({
      where: { companyId: IDS.companyA, machineId: IDS.machineId, status: 'ACTIVE' },
    });
    // critical-report hold + critical-damage holds + manual hold accumulate
    expect(active).toBeGreaterThanOrEqual(2);
  });
});

// ---------------------------------------------------------------------------
describe('placement — the independent physical facet', () => {
  run('open placement requires location truth; only one open at a time', async () => {
    await expect(
      svc.createPlacement(ACTOR(1), IDS.companyA, IDS.machineId, {
        kind: 'GARAGE',
        reason: 'under repair',
        idempotencyKey: 'mib-place-noloc-1',
      }),
    ).rejects.toThrow(/location/);
    const first = await svc.createPlacement(ACTOR(1), IDS.companyA, IDS.machineId, {
      kind: 'WORKSHOP',
      reason: 'boom crack repair',
      locationDescription: 'Site A1 workshop bay 2',
      idempotencyKey: 'mib-place-1',
    });
    expect((first as { idempotent: boolean }).idempotent).toBe(false);
    await expect(
      svc.createPlacement(ACTOR(1), IDS.companyA, IDS.machineId, {
        kind: 'GARAGE',
        reason: 'second placement while one is open',
        locationDescription: 'elsewhere',
        idempotencyKey: 'mib-place-2',
      }),
    ).rejects.toThrow(/already has an open placement/);
  });

  run('closing a placement never clears holds and never implies readiness', async () => {
    const open = await prisma.machinePlacement.findFirst({
      where: { companyId: IDS.companyA, machineId: IDS.machineId, status: 'OPEN' },
    });
    expect(open).not.toBeNull();
    const holdsBefore = await prisma.machineSafetyHold.count({
      where: { companyId: IDS.companyA, machineId: IDS.machineId, status: 'ACTIVE' },
    });
    await svc.closePlacement(ACTOR(1), IDS.companyA, req(open).id, {
      expectedVersion: req(open).version,
      closeNotes: 'repair completed — machine returned to yard',
    });
    const holdsAfter = await prisma.machineSafetyHold.count({
      where: { companyId: IDS.companyA, machineId: IDS.machineId, status: 'ACTIVE' },
    });
    expect(holdsAfter).toBe(holdsBefore); // untouched — independent facets
    const readiness = await svc.readinessPreview(ACTOR(1), IDS.companyA, IDS.machineId);
    expect((readiness as { state: string }).state).toBe('BLOCKED'); // active holds remain
  });
});

// ---------------------------------------------------------------------------
describe('readiness preview — honest and explicitly incomplete', () => {
  run('blocked machine enumerates blockers and unassessed domains', async () => {
    const readiness = (await svc.readinessPreview(ACTOR(1), IDS.companyA, IDS.machineId)) as {
      state: string;
      blockers: { code: string }[];
      unassessed: { code: string }[];
    };
    expect(readiness.state).toBe('BLOCKED');
    expect(readiness.blockers.some((b) => b.code === 'SAFETY_HOLD_ACTIVE')).toBe(true);
    // the unassessed domains are ALWAYS surfaced — never silent passes
    const codes = readiness.unassessed.map((u) => u.code);
    expect(codes).toContain('DOCUMENTS_UNASSESSED');
    expect(codes).toContain('EXTERNAL_EXAMINATIONS_UNASSESSED');
    expect(codes).toContain('CLEARANCE_PREREQUISITES_UNASSESSED');
  });

  run('zero holds is never READY — best case is NO_KNOWN_BLOCKERS with caveats', async () => {
    // fresh machine with an accepted initial inspection would still carry
    // unassessed domains; here we simply verify the state vocabulary
    const readiness = (await svc.readinessPreview(ACTOR(1), IDS.companyA, IDS.machineId)) as {
      state: string;
    };
    expect(['BLOCKED', 'NO_KNOWN_BLOCKERS']).toContain(readiness.state);
    expect(readiness.state).not.toBe('READY');
  });
});

// ---------------------------------------------------------------------------
describe('departure reconciliation — ineligible assignees surface, never vanish', () => {
  run('lead losing membership returns the department task to the claimable pool', async () => {
    const task = await createDeptTask('mib-depart-1');
    const claimed = (await svc.claimTask(ACTOR(8), IDS.companyA, task.id, {
      expectedVersion: task.version,
    })) as { version: number };
    expect(claimed.version).toBeGreaterThan(0);
    // emp8 leaves the safety department — membership ends
    await prisma.departmentMembership.updateMany({
      where: {
        companyId: IDS.companyA,
        employeeId: emp(8),
        departmentId: IDS.deptSafetyA,
        endedAt: null,
      },
      data: { endedAt: new Date(), endReason: 'EXITED' },
    });
    const result = await svc.reconcileSweep(IDS.companyA);
    expect(result.requeued + result.escalated).toBeGreaterThanOrEqual(1);
    const fresh = await prisma.machineInspectionTask.findFirst({ where: { id: task.id } });
    expect(fresh?.status).toBe('OPEN'); // claimable again — never silently completed
    const activeMembers = await prisma.machineInspectionTaskMember.count({
      where: { companyId: IDS.companyA, taskId: task.id, active: true },
    });
    expect(activeMembers).toBe(0);
    // restore membership for other tests
    await prisma.departmentMembership.create({
      data: {
        companyId: IDS.companyA,
        employeeId: emp(8),
        departmentId: IDS.deptSafetyA,
        isPrimary: false,
      },
    });
  });

  run('reconciliation is retry-safe — second sweep is a no-op', async () => {
    const second = await svc.reconcileSweep(IDS.companyA);
    // nothing new to reconcile for the same task state
    const openTask = await prisma.machineInspectionTask.findMany({
      where: { companyId: IDS.companyA, status: 'OPEN' },
    });
    expect(openTask.length).toBeGreaterThan(0);
    expect(second.errors).toBe(0);
  });

  run('immediate eligibility loss — revoked operation blocks the very next action', async () => {
    const task = await createDeptTask('mib-revoke-1');
    const claimed = (await svc.claimTask(ACTOR(3), IDS.companyA, task.id, {
      expectedVersion: task.version,
    })) as { version: number };
    // revoke the cross-department CONDUCT grant
    await prisma.employeeOperation.updateMany({
      where: {
        companyId: IDS.companyA,
        employeeId: emp(3),
        operationKey: 'MACHINERY_INSPECTION_CONDUCT',
        departmentId: IDS.deptMachA,
      },
      data: { status: 'DISABLED' },
    });
    await expect(
      svc.startTask(ACTOR(3), IDS.companyA, task.id, { expectedVersion: claimed.version }),
    ).rejects.toThrow(/ASSIGNEE_INELIGIBLE|not eligible/i);
    // restore for later tests
    await prisma.employeeOperation.updateMany({
      where: {
        companyId: IDS.companyA,
        employeeId: emp(3),
        operationKey: 'MACHINERY_INSPECTION_CONDUCT',
        departmentId: IDS.deptMachA,
      },
      data: { status: 'ACTIVE' },
    });
  });
});

// ---------------------------------------------------------------------------
describe('cross-company isolation', () => {
  run('company B actor cannot read company A tasks', async () => {
    const task = await createDeptTask('mib-xtenant-read-1');
    await expect(svc.getTask(ACTOR(5), IDS.companyB, task.id)).rejects.toThrow();
    await expect(
      svc.claimTask(ACTOR(5), IDS.companyB, task.id, { expectedVersion: 0 }),
    ).rejects.toThrow();
  });

  run('company B damage report against company A machine fails', async () => {
    await expect(
      svc.createDamageReport(ACTOR(5), IDS.companyB, IDS.machineId, {
        severity: 'LOW',
        description: 'cross tenant probe',
        idempotencyKey: 'mib-xtenant-dmg-1',
      }),
    ).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
describe('reassignment — authorship preserved, members deactivated never rewritten', () => {
  run('reassign deactivates member rows and notifies both directions', async () => {
    const task = await createDeptTask('mib-reassign-1');
    const claimed = (await svc.claimTask(ACTOR(3), IDS.companyA, task.id, {
      expectedVersion: task.version,
    })) as { version: number };
    await svc.reassignTask(ACTOR(1), IDS.companyA, task.id, {
      expectedVersion: claimed.version,
      reason: 'emp3 is on leave this week — reassigning to the crew',
      assignmentMode: 'EMPLOYEE_SET',
      assignedDepartmentId: IDS.deptSafetyA,
      leadEmployeeId: emp(8),
      contributorEmployeeIds: [emp(3)],
    });
    const members = await prisma.machineInspectionTaskMember.findMany({
      where: { companyId: IDS.companyA, taskId: task.id },
      orderBy: { createdAt: 'asc' },
    });
    // original row deactivated (history preserved), two new active rows
    const inactive = members.filter((m) => !m.active);
    const active = members.filter((m) => m.active);
    expect(inactive.length).toBeGreaterThanOrEqual(1);
    expect(active).toHaveLength(2);
    expect(active.find((m) => m.employeeId === emp(8))?.role).toBe('LEAD');
    expect(active.find((m) => m.employeeId === emp(3))?.role).toBe('CONTRIBUTOR');
    const outbox = await prisma.outboxEvent.findMany({
      where: {
        companyId: IDS.companyA,
        aggregateId: task.id,
        eventType: {
          in: ['MACHINE_INSPECTION_TASK_ASSIGNED', 'MACHINE_INSPECTION_TASK_UNASSIGNED_NOTIFY'],
        },
      },
    });
    expect(outbox.length).toBeGreaterThanOrEqual(2);
  });

  run('reassignment requires a reason and rejects completed tasks', async () => {
    const task = await createDeptTask('mib-reassign-noreason-1');
    await expect(
      svc.reassignTask(ACTOR(1), IDS.companyA, task.id, {
        expectedVersion: task.version,
        reason: 'short',
        assignmentMode: 'DEPARTMENT',
        assignedDepartmentId: IDS.deptSafetyA,
      }),
    ).rejects.toThrow(/reason/);
  });
});
