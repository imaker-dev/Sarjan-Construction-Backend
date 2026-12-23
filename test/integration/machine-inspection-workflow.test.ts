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

// Machine Health operational-task workflow + machine-specific checklist
// verification — real PostgreSQL, disposable target only.
//
// Coverage: canonical membership windows in the department inbox
// (future-start/ended/suspended/ends-in-future, inactive department,
// revoked operations), eligibility-before-pagination scanning, unauthorized
// site filter fail-closed, composed status+overdue filters, personal active
// vs history views, safe projected list items, category-checklist
// inheritance, machine-scope overrides, CHECKLIST_CONFIGURATION_GAP,
// item damage photographs, submission validation, pinned-snapshot
// preservation, return/correct/resubmit, notification navigation payloads,
// and cross-company isolation.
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
const req = <T>(v: T | null | undefined): T => {
  if (v === null || v === undefined) throw new Error('test fixture missing');
  return v;
};
/** Shape of the projected task item returned by list/inbox endpoints. */
interface TaskItemShape {
  id: string;
  version: number;
  status: string;
  overdue: boolean;
  callerRole: string | null;
  allowedActions: string[];
  machine: { code: string; name: string; categoryName: string };
  site: { name: string };
  assignedDepartment: { name: string } | null;
  backingDepartment: { id: string };
}
const ACTOR = (n: number): ActorContext => ({ actorId: pid(n), actorType: 'USER' });

// principals
//  1 — company admin (all API perms, company-wide)
//  3 — safety inspector (member SAFETY dept, CONDUCT+SUBMIT at deptMachA only)
//  4 — PI leadership over project A (oversight, no memberships)
//  5 — company B user
//  7 — machinery reviewer (REVIEW+APPROVE at deptMachA)
//  8 — second safety inspector (same grants as 3)
//  9 — safety member whose membership starts in the FUTURE
// 10 — safety member whose membership ENDED
// 11 — safety member suspended until a future date
// 12 — safety member whose membership ends in the FUTURE (still effective)
// 13 — INACTIVE employee (principal-linked)
// 14 — safety member eligible but tasks backed by deptMachNoOps only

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
  siteA2: '',
  siteB: '',
  deptMachA: '',
  deptMachNoOps: '',
  deptSafetyA: '',
  deptSafetyX: '',
  categoryId: '',
  categoryGapId: '',
  machineA: '',
  machineNoOps: '',
  machineGap: '',
  machineOvr: '',
  tplPeriodic: '',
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
    data: { code: 'MIW-A', name: 'Workflow Test A' },
  });
  IDS.companyA = companyA.id;
  const companyB = await prisma.company.create({
    data: { code: 'MIW-B', name: 'Workflow Test B' },
  });
  IDS.companyB = companyB.id;

  const hoA = await prisma.headOffice.create({
    data: { companyId: companyA.id, code: 'HOW', name: 'HO W', isPrimary: true },
  });
  const projA = await prisma.project.create({
    data: {
      companyId: companyA.id,
      headOfficeId: hoA.id,
      code: 'PW',
      name: 'Project W',
      timezone: 'Asia/Kolkata',
    },
  });
  IDS.projectA = projA.id;
  IDS.siteA = (
    await prisma.site.create({
      data: { companyId: companyA.id, projectId: projA.id, code: 'SW1', name: 'Site W1' },
    })
  ).id;
  // Sibling site in the same company — distinct read scope.
  IDS.siteA2 = (
    await prisma.site.create({
      data: { companyId: companyA.id, projectId: projA.id, code: 'SW2', name: 'Site W2' },
    })
  ).id;
  const hoB = await prisma.headOffice.create({
    data: { companyId: companyB.id, code: 'HWB', name: 'HO WB', isPrimary: true },
  });
  const projB = await prisma.project.create({
    data: {
      companyId: companyB.id,
      headOfficeId: hoB.id,
      code: 'PWB',
      name: 'Project B',
      timezone: 'Asia/Kolkata',
    },
  });
  IDS.siteB = (
    await prisma.site.create({
      data: { companyId: companyB.id, projectId: projB.id, code: 'SWB', name: 'Site WB' },
    })
  ).id;

  const { MACHINERY_OPERATION_BUNDLE_CURRENT } =
    await import('../../src/modules/setup/machinery-bundle.js');
  const mkMachDept = async (cid: string, siteId: string, code: string) => {
    const dept = await prisma.department.create({
      data: {
        companyId: cid,
        scopeType: 'SITE',
        siteId,
        code,
        name: code,
        status: 'ACTIVE',
        category: 'MACHINERY',
      },
    });
    await prisma.departmentOperation.createMany({
      data: MACHINERY_OPERATION_BUNDLE_CURRENT.map((operationKey) => ({
        companyId: cid,
        departmentId: dept.id,
        operationKey,
      })),
    });
    return dept;
  };
  IDS.deptMachA = (await mkMachDept(companyA.id, IDS.siteA, 'MIW-MCH-A')).id;
  // A second ACTIVE machinery department where fixture inspectors hold NO
  // operation grants — drives ineligible-leading-run pagination coverage.
  IDS.deptMachNoOps = (await mkMachDept(companyA.id, IDS.siteA, 'MIW-MCH-NO')).id;
  IDS.deptSafetyA = (
    await prisma.department.create({
      data: {
        companyId: companyA.id,
        scopeType: 'SITE',
        siteId: IDS.siteA,
        code: 'MIW-SAF-A',
        name: 'Safety W',
        status: 'ACTIVE',
        category: 'SAFETY',
      },
    })
  ).id;
  IDS.deptSafetyX = (
    await prisma.department.create({
      data: {
        companyId: companyA.id,
        scopeType: 'SITE',
        siteId: IDS.siteA,
        code: 'MIW-SAF-X',
        name: 'Safety X',
        status: 'ACTIVE',
        category: 'SAFETY',
      },
    })
  ).id;

  for (const n of [1, 3, 4, 5, 7, 8, 9, 10, 11, 12, 13, 14, 15]) {
    await prisma.principal.create({
      data: {
        id: pid(n),
        type: 'USER',
        status: 'ACTIVE',
        loginId: `miw-user-${n}@test.local`,
        loginIdType: 'EMAIL',
        passwordHash: 'x-test-hash',
      },
    });
  }
  const mkEmp = async (n: number, cid: string, status?: 'ACTIVE' | 'INACTIVE') => {
    const e = await prisma.employee.create({
      data: {
        companyId: cid,
        principalId: pid(n),
        employeeCode: `EMP-MIW-${n}`,
        displayName: `MIW User ${n}`,
        ...(status !== undefined ? { status } : {}),
      },
    });
    empIds.set(n, e.id);
    return e;
  };
  const e1 = await mkEmp(1, companyA.id);
  await mkEmp(3, companyA.id);
  await mkEmp(4, companyA.id);
  await mkEmp(5, companyB.id);
  const e7 = await mkEmp(7, companyA.id);
  const e8 = await mkEmp(8, companyA.id);
  const e9 = await mkEmp(9, companyA.id);
  const e10 = await mkEmp(10, companyA.id);
  const e11 = await mkEmp(11, companyA.id);
  const e12 = await mkEmp(12, companyA.id);
  await mkEmp(13, companyA.id, 'INACTIVE');
  const e14 = await mkEmp(14, companyA.id);
  const e15 = await mkEmp(15, companyA.id);

  const now = Date.now();
  const member = (
    empId: string,
    deptId: string,
    over: { startedAt?: Date; endedAt?: Date | null; suspendUntil?: Date | null } = {},
  ) =>
    prisma.departmentMembership.create({
      data: {
        companyId: companyA.id,
        employeeId: empId,
        departmentId: deptId,
        isPrimary: true,
        ...(over.startedAt !== undefined ? { startedAt: over.startedAt } : {}),
        ...(over.endedAt !== undefined ? { endedAt: over.endedAt } : {}),
        ...(over.suspendUntil !== undefined ? { suspendUntil: over.suspendUntil } : {}),
      },
    });
  await member(e1.id, IDS.deptMachA);
  await member(emp(3), IDS.deptSafetyA);
  await member(e7.id, IDS.deptMachA);
  await member(e8.id, IDS.deptSafetyA);
  // Membership-window variants:
  await member(e9.id, IDS.deptSafetyA, {
    startedAt: new Date(now + 30 * 24 * 3600 * 1000), // starts in the future
  });
  await member(e10.id, IDS.deptSafetyA, {
    startedAt: new Date(now - 60 * 24 * 3600 * 1000),
    endedAt: new Date(now - 24 * 3600 * 1000), // already ended
  });
  // SUSPENDED is an ENDED row in the canonical model: endedAt set +
  // endReason SUSPENDED (+ optional expected-return date). Reinstatement
  // is a NEW membership row, never an in-place flip.
  await prisma.departmentMembership.create({
    data: {
      companyId: companyA.id,
      employeeId: e11.id,
      departmentId: IDS.deptSafetyA,
      isPrimary: true,
      endedAt: new Date(now - 3600 * 1000),
      endReason: 'SUSPENDED',
      suspendUntil: new Date(now + 30 * 24 * 3600 * 1000),
    },
  });
  await member(e12.id, IDS.deptSafetyA, {
    endedAt: new Date(now + 30 * 24 * 3600 * 1000), // ends later — STILL effective
  });
  await member(e14.id, IDS.deptSafetyA);
  await member(e15.id, IDS.deptSafetyX);

  // PI leadership over project A — no department memberships.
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
  grant(3, [`MACHINERY_MACHINE_READ@${IDS.siteA}`]);
  grant(4, ['MACHINERY_MACHINE_READ', 'MACHINERY_MACHINE_MANAGE', 'MACHINERY_MACHINE_REVIEW']);
  grant(5, ['MACHINERY_MACHINE_READ', 'MACHINERY_MACHINE_MANAGE']);
  grant(7, [
    'MACHINERY_MACHINE_READ',
    'MACHINERY_MACHINE_MANAGE',
    'MACHINERY_MACHINE_REVIEW',
    'MACHINERY_CATEGORY_CONFIGURE',
  ]);
  grant(8, [`MACHINERY_MACHINE_READ@${IDS.siteA}`]);
  grant(12, [`MACHINERY_MACHINE_READ@${IDS.siteA}`]);
  grant(14, [`MACHINERY_MACHINE_READ@${IDS.siteA}`]);
  grant(15, [`MACHINERY_MACHINE_READ@${IDS.siteA}`]);

  IDS.categoryId = (
    await prisma.machineryCategory.create({
      data: {
        companyId: companyA.id,
        key: 'EARTHMOVING',
        name: 'Earthmoving',
        descriptor: {},
        reviewPolicy: {},
        status: 'PUBLISHED',
      },
    })
  ).id;
  IDS.categoryGapId = (
    await prisma.machineryCategory.create({
      data: {
        companyId: companyA.id,
        key: 'UNCONFIGURED',
        name: 'No checklist configured',
        descriptor: {},
        reviewPolicy: {},
        status: 'PUBLISHED',
      },
    })
  ).id;
  const mkMachine = async (
    code: string,
    deptId: string,
    categoryId: string,
    siteId: string,
    projectId: string,
  ) =>
    prisma.machine.create({
      data: {
        companyId: companyA.id,
        code,
        departmentId: deptId,
        siteId,
        projectId,
        categoryId,
        categoryRevision: 1,
        ownershipType: 'COMPANY_OWNED',
        name: code,
        idempotencyKey: `miw-mach-${code}`,
        idempotencyFingerprint: ''.padEnd(64, 'f'),
        status: 'REGISTERED',
        registerState: 'ACTIVE_ENTRY',
      },
    });
  IDS.machineA = (
    await mkMachine('EXC-W01', IDS.deptMachA, IDS.categoryId, IDS.siteA, IDS.projectA)
  ).id;
  IDS.machineNoOps = (
    await mkMachine('EXC-W02', IDS.deptMachNoOps, IDS.categoryId, IDS.siteA, IDS.projectA)
  ).id;
  IDS.machineGap = (
    await mkMachine('EXC-W03', IDS.deptMachA, IDS.categoryGapId, IDS.siteA, IDS.projectA)
  ).id;
  // Dedicated machine for the machine-scope override test — the approved
  // override is durable machine configuration, so it must not leak into
  // tests sharing machineA.
  IDS.machineOvr = (
    await mkMachine('EXC-W04', IDS.deptMachA, IDS.categoryId, IDS.siteA, IDS.projectA)
  ).id;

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

  // COMMON-level + CATEGORY-level templates — composition must yield both.
  const common = await health.createTemplate(ACTOR(1), IDS.companyA, {
    key: 'common_site_safety',
    name: 'Common site safety (workflow test)',
    purpose: 'PERIODIC',
    scopeLevel: 'COMMON',
    items: [citem('site_ppe_worn')],
  });
  await health.publishTemplate(ACTOR(1), IDS.companyA, common.id, { expectedVersion: 1 });
  const tpl = await health.createTemplate(ACTOR(1), IDS.companyA, {
    key: 'earthmoving_periodic_miw',
    name: 'Earthmoving periodic (workflow test)',
    purpose: 'PERIODIC',
    scopeLevel: 'CATEGORY',
    categoryId: IDS.categoryId,
    items: [
      citem('engine_oil_level'),
      citem('safety_travel_alarm', {
        severity: 'CRITICAL',
        holdEffect: 'ON_FAIL',
        failRequires: { remarks: true, photos: 1 },
      }),
      citem('hydraulic_pressure', {
        responseType: 'MEASUREMENT',
        unit: 'bar',
      }),
      citem('paint_condition', { required: false, severity: 'MINOR', naAllowed: true }),
    ],
  });
  IDS.tplPeriodic = tpl.id;
  await health.publishTemplate(ACTOR(1), IDS.companyA, tpl.id, { expectedVersion: 1 });

  // Cross-department CONDUCT/SUBMIT grants at deptMachA only — emp 3, 8, 12,
  // 14 can inspect machines backed by deptMachA; deptMachNoOps is not granted.
  for (const n of [3, 8, 12, 14, 15]) {
    for (const op of ['MACHINERY_INSPECTION_CONDUCT', 'MACHINERY_INSPECTION_SUBMIT']) {
      await opSvc.assignEmployeeOperation(ACTOR(1), IDS.companyA, emp(n), op, IDS.deptMachA);
    }
  }
  for (const op of ['MACHINERY_INSPECTION_REVIEW', 'MACHINERY_INSPECTION_APPROVE']) {
    await opSvc.assignEmployeeOperation(ACTOR(1), IDS.companyA, emp(7), op, IDS.deptMachA);
  }

  // Verified qualification evidence for fixture inspectors (B1 F7 gate).
  for (const n of [3, 8, 12, 14]) {
    const certDoc = await prisma.document.create({
      data: {
        companyId: IDS.companyA,
        storageKey: `miw-cert-${n}`,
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
        documentType: 'TRADE_CERTIFICATE',
        title: 'fixture certificate',
        verificationStatus: 'VERIFIED',
        verifiedByPrincipalId: pid(1),
        verifiedAt: new Date(),
        expiryDate: new Date(Date.now() + 365 * 24 * 3600 * 1000),
      },
    });
    await approveApplicability(prisma, {
      companyId: IDS.companyA,
      employeeId: emp(n),
      competency: 'TRAINED_INSPECTOR',
      employeeDocumentId: empDoc.id,
      submittedByPrincipalId: pid(1),
      reviewedByPrincipalId: pid(2),
    });
  }
});

afterAll(async () => {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- skip mode leaves these unassigned
  if (prisma) await prisma.$disconnect();
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- skip mode leaves these unassigned
  if (pool) await pool.end();
});

// helpers ------------------------------------------------------------------

let seq = 0;
const uniq = () => `miw-${++seq}-${Date.now() % 100000}`;

async function createDeptTask(machineId: string, over: Record<string, unknown> = {}) {
  const res = await svc.createTask(ACTOR(1), IDS.companyA, {
    machineId,
    purpose: 'PERIODIC',
    assignmentMode: 'DEPARTMENT',
    assignedDepartmentId: IDS.deptSafetyA,
    instructions: 'workflow check',
    idempotencyKey: uniq(),
    ...over,
  });
  return res.task as { id: string; version: number; status: string };
}

async function claimedStartedTask(machineId: string, actorN = 3) {
  const task = await createDeptTask(machineId);
  await svc.claimTask(ACTOR(actorN), IDS.companyA, task.id, {
    expectedVersion: task.version,
  });
  const fresh = await prisma.machineInspectionTask.findFirstOrThrow({
    where: { id: task.id, companyId: IDS.companyA },
  });
  const started = await svc.startTask(ACTOR(actorN), IDS.companyA, task.id, {
    expectedVersion: fresh.version,
  });
  return { task: fresh, started };
}

async function mkPhotoDoc(uploaderPid: string, tag: string) {
  return prisma.document.create({
    data: {
      companyId: IDS.companyA,
      storageKey: `miw-photo-${tag}-${Math.random().toString(36).slice(2, 10)}`,
      originalFileName: `${tag}.jpg`,
      status: 'AVAILABLE',
      scopeType: 'COMPANY',
      uploadedByPrincipalId: uploaderPid,
    },
  });
}

const answersAll = (photoIds: string[] = []) => [
  { itemKey: 'site_ppe_worn', answer: 'PASS' },
  { itemKey: 'engine_oil_level', answer: 'PASS' },
  {
    itemKey: 'safety_travel_alarm',
    answer: 'PASS',
    photoDocumentIds: photoIds,
  },
  {
    itemKey: 'hydraulic_pressure',
    answer: 'PASS',
    measurementValue: '110',
    measurementUnit: 'bar',
  },
  { itemKey: 'paint_condition', answer: 'PASS' },
];

// ===========================================================================
describe('department inbox — canonical membership and scoped eligibility', () => {
  run(
    'effective members see claimable work; future-start, ended, and suspended members do not',
    async () => {
      const machineId = IDS.machineA;
      const tasks = [
        await createDeptTask(machineId),
        await createDeptTask(machineId),
        await createDeptTask(machineId),
      ];
      const for3 = await svc.departmentInbox(ACTOR(3), IDS.companyA, { limit: 50 });
      const ids3 = (for3.tasks as { id: string }[]).map((t) => t.id);
      for (const t of tasks) expect(ids3).toContain(t.id);

      // Future-start membership (9), ended membership (10), suspended (11):
      for (const n of [9, 10, 11]) {
        const inbox = await svc.departmentInbox(ACTOR(n), IDS.companyA, { limit: 50 });
        const ids = (inbox.tasks as { id: string }[]).map((t) => t.id);
        for (const t of tasks) expect(ids).not.toContain(t.id);
      }
      // Membership ending in the future (12) is STILL effective — visible now.
      const for12 = await svc.departmentInbox(ACTOR(12), IDS.companyA, { limit: 50 });
      const ids12 = (for12.tasks as { id: string }[]).map((t) => t.id);
      for (const t of tasks) expect(ids12).toContain(t.id);
    },
  );

  run('a performing department deactivated after assignment surfaces no inbox work', async () => {
    // emp15 is a genuine member of deptSafetyX with CONDUCT at deptMachA;
    // the task is assigned while the department is ACTIVE, then the
    // department is deactivated — the realistic lifecycle ordering.
    const res = await svc.createTask(ACTOR(1), IDS.companyA, {
      machineId: IDS.machineA,
      purpose: 'PERIODIC',
      assignmentMode: 'DEPARTMENT',
      assignedDepartmentId: IDS.deptSafetyX,
      instructions: 'task for soon-inactive dept',
      idempotencyKey: uniq(),
    });
    const task = res.task as { id: string };
    const before = await svc.departmentInbox(ACTOR(15), IDS.companyA, { limit: 100 });
    expect((before.tasks as { id: string }[]).map((t) => t.id)).toContain(task.id);
    await prisma.department.update({
      where: { id: IDS.deptSafetyX },
      data: { status: 'INACTIVE' },
    });
    const after = await svc.departmentInbox(ACTOR(15), IDS.companyA, { limit: 100 });
    expect((after.tasks as { id: string }[]).map((t) => t.id)).not.toContain(task.id);
  });

  run('revoked CONDUCT removes tasks from the inbox without touching assignment', async () => {
    const task = await createDeptTask(IDS.machineA);
    const before = await svc.departmentInbox(ACTOR(14), IDS.companyA, { limit: 100 });
    expect((before.tasks as { id: string }[]).map((t) => t.id)).toContain(task.id);
    // Revoke emp14's CONDUCT at deptMachA through the real service path.
    await opSvc.revokeEmployeeOperation(
      ACTOR(1),
      IDS.companyA,
      emp(14),
      'MACHINERY_INSPECTION_CONDUCT',
      IDS.deptMachA,
    );
    const after = await svc.departmentInbox(ACTOR(14), IDS.companyA, { limit: 100 });
    expect((after.tasks as { id: string }[]).map((t) => t.id)).not.toContain(task.id);
  });

  run(
    'eligibility filtering happens before pagination — ineligible rows never hide later tasks',
    async () => {
      // Backing-department discrimination: emp3 can CONDUCT only at deptMachA.
      // 6 ineligible (deptMachNoOps-backed) + 3 eligible (deptMachA-backed)
      // tasks interleaved by UUID ordering — wherever the ineligible rows land
      // in id order, the scan must fill the page to the limit with eligible
      // rows; post-pagination filtering could never guarantee that.
      const noops: string[] = [];
      for (let i = 0; i < 6; i++) {
        const t = await createDeptTask(IDS.machineNoOps);
        noops.push(t.id);
      }
      for (let i = 0; i < 3; i++) {
        await createDeptTask(IDS.machineA);
      }
      // DB truth for comparison: every claimable task emp3 can conduct —
      // earlier tests leave deptMachA-backed tasks open as well, so compare
      // the complete pagination walk against the real eligible set.
      const eligibleRows = await prisma.machineInspectionTask.findMany({
        where: {
          companyId: IDS.companyA,
          assignedDepartmentId: IDS.deptSafetyA,
          assignmentMode: 'DEPARTMENT',
          status: { in: ['OPEN', 'ESCALATED_UNASSIGNED'] },
          departmentId: IDS.deptMachA,
        },
        select: { id: true },
      });
      const eligibleIds = new Set(eligibleRows.map((r) => r.id));
      expect(eligibleIds.size).toBeGreaterThan(3); // more than one page exists
      const seen = new Set<string>();
      let cursor: string | undefined;
      let pages = 0;
      for (;;) {
        const page = await svc.departmentInbox(ACTOR(3), IDS.companyA, {
          limit: 3,
          ...(cursor !== undefined ? { cursor } : {}),
        });
        pages += 1;
        for (const t of page.tasks as { id: string; backingDepartment: { id: string } }[]) {
          expect(eligibleIds.has(t.id)).toBe(true); // every row is eligible
          expect(t.backingDepartment.id).toBe(IDS.deptMachA);
          expect(seen.has(t.id)).toBe(false); // no repeats across pages
          seen.add(t.id);
        }
        if (page.nextCursor === null) break;
        cursor = page.nextCursor;
        expect(pages).toBeLessThan(20);
      }
      // The whole eligible set was returned — ineligible leading runs hid
      // nothing — and no ineligible task ever appeared.
      expect(seen.size).toBe(eligibleIds.size);
      for (const id of noops) expect(seen.has(id)).toBe(false);
    },
  );

  run('an INACTIVE employee has no operational inbox at all', async () => {
    const inbox = await svc.departmentInbox(ACTOR(13), IDS.companyA, { limit: 50 });
    expect(inbox.tasks).toEqual([]);
    const mine = await svc.myTasks(ACTOR(13), IDS.companyA, {});
    expect(mine.tasks).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
describe('task list — filters, fail-closed scope, safe projections', () => {
  run('an unauthorized site filter fails closed — never widened silently', async () => {
    await createDeptTask(IDS.machineA);
    // emp3 reads only siteA; siteA2 is out of scope → empty, not broader.
    const res = await svc.listTasks(ACTOR(3), IDS.companyA, { siteId: IDS.siteA2 });
    expect(res.tasks).toEqual([]);
  });

  run('status and overdueOnly compose instead of overwriting each other', async () => {
    const past = new Date(Date.now() - 24 * 3600 * 1000);
    const openOverdue = await createDeptTask(IDS.machineA, {
      deadlineAt: past,
    });
    const openNotDue = await createDeptTask(IDS.machineA, {
      deadlineAt: new Date(Date.now() + 24 * 3600 * 1000),
    });
    const res = await svc.listTasks(ACTOR(1), IDS.companyA, {
      status: 'OPEN',
      overdueOnly: true,
      limit: 100,
    });
    const ids = (res.tasks as { id: string }[]).map((t) => t.id);
    expect(ids).toContain(openOverdue.id);
    expect(ids).not.toContain(openNotDue.id);
    // A terminal status + overdueOnly filters on BOTH predicates — completed
    // tasks are never mixed into an overdue-active listing.
    const completed = await svc.listTasks(ACTOR(1), IDS.companyA, {
      status: 'COMPLETED',
      overdueOnly: true,
      limit: 100,
    });
    for (const t of completed.tasks as { status: string }[]) {
      expect(t.status).toBe('COMPLETED');
    }
  });

  run('projected items expose work context and caller relationship — nothing unsafe', async () => {
    const task = await createDeptTask(IDS.machineA, {
      deadlineAt: new Date(Date.now() - 3600 * 1000),
    });
    const res = await svc.listTasks(ACTOR(1), IDS.companyA, { limit: 100 });
    const i = req((res.tasks as TaskItemShape[]).find((t) => t.id === task.id));
    expect(i.machine.code).toBe('EXC-W01');
    expect(i.machine.name).toBe('EXC-W01');
    expect(i.machine.categoryName).toBe('Earthmoving');
    expect(i.site.name).toBe('Site W1');
    expect(i.assignedDepartment?.name).toBe('Safety W');
    expect(i.backingDepartment.id).toBe(IDS.deptMachA);
    expect(i.overdue).toBe(true);
    expect(i.version).toBeTypeOf('number');
    // No raw storage paths or sensitive payloads — document references are
    // ids only (the download endpoint governs access).
    const json = JSON.stringify(i);
    expect(json).not.toContain('storageKey');
    // Caller relationship: admin holds no member row → callerRole null.
    expect(i.callerRole).toBeNull();
    // allowedActions guidance: emp3 sees CLAIM on a DEPARTMENT task.
    const for3 = await svc.listTasks(ACTOR(3), IDS.companyA, { limit: 100 });
    const item3 = (for3.tasks as TaskItemShape[]).find((t) => t.id === task.id);
    expect(item3?.allowedActions).toContain('CLAIM');
  });

  run('PI oversight: scoped task list shows work without granting operations', async () => {
    const task = await createDeptTask(IDS.machineA);
    const res = await svc.listTasks(ACTOR(4), IDS.companyA, { limit: 100 });
    expect((res.tasks as { id: string }[]).map((t) => t.id)).toContain(task.id);
    // Assignment grants no authority — the PI cannot claim inspection work.
    await expect(
      svc.claimTask(ACTOR(4), IDS.companyA, task.id, { expectedVersion: task.version }),
    ).rejects.toThrow();
  });

  run('personal active vs submitted/completed history', async () => {
    const { started } = await claimedStartedTask(IDS.machineA, 8);
    const report = started.report as { id: string; version: number };
    const photos = await mkPhotoDoc(pid(8), 'before');
    await svc.saveDraft(ACTOR(8), IDS.companyA, report.id, {
      expectedVersion: report.version,
      answers: answersAll([photos.id]) as never,
    });
    const fresh = await prisma.machineHealthReport.findFirstOrThrow({
      where: { id: report.id, companyId: IDS.companyA },
    });
    await svc.submitReport(ACTOR(8), IDS.companyA, report.id, {
      expectedVersion: fresh.version,
      declarationText: 'I inspected this machine thoroughly and truthfully',
    });
    const active = await svc.myTasks(ACTOR(8), IDS.companyA, { view: 'active' });
    const history = await svc.myTasks(ACTOR(8), IDS.companyA, { view: 'history' });
    const activeIds = (active.tasks as { id: string }[]).map((t) => t.id);
    const historyIds = (history.tasks as { id: string }[]).map((t) => t.id);
    const taskId = (
      await prisma.machineHealthReport.findFirstOrThrow({
        where: { id: report.id },
        select: { taskId: true },
      })
    ).taskId;
    expect(activeIds).not.toContain(taskId); // submitted — no longer active work
    expect(historyIds).toContain(taskId); // submitted history remains visible
  });
});

// ---------------------------------------------------------------------------
describe('checklist — resolution, pinning, and configuration gaps', () => {
  run(
    'a machine without overrides inherits COMMON + applicable CATEGORY templates automatically',
    async () => {
      const { started } = await claimedStartedTask(IDS.machineA);
      const resolutionJson = started.report.resolutionJson as {
        items: { item: { key: string } }[];
      };
      const templatePinsJson = started.report.templatePinsJson as {
        templateId: string;
        scopeLevel: string;
        revision: number;
      }[];
      const keys = resolutionJson.items.map((i) => i.item.key).sort();
      // COMMON 'site_ppe_worn' + all four category items — composed, not
      // replaced; no per-machine checklist was ever created.
      expect(keys).toEqual(
        [
          'site_ppe_worn',
          'engine_oil_level',
          'safety_travel_alarm',
          'hydraulic_pressure',
          'paint_condition',
        ].sort(),
      );
      // Pins are per-ITEM: every resolved item names its origin template,
      // revision, and scope level — the full provenance of the snapshot.
      const levels = [...new Set(templatePinsJson.map((p) => p.scopeLevel))].sort();
      expect(levels).toEqual(['CATEGORY', 'COMMON']);
      const catPins = templatePinsJson.filter((p) => p.scopeLevel === 'CATEGORY');
      expect(catPins).toHaveLength(4);
      for (const p of catPins) {
        expect(p.templateId).toBe(IDS.tplPeriodic);
        expect(p.revision).toBe(1);
      }
    },
  );

  run(
    'no applicable published checklist → CHECKLIST_CONFIGURATION_GAP blocks the start',
    async () => {
      // A COMMON-scope PERIODIC template legitimately covers machineGap too —
      // the gap case is a PURPOSE with no published template anywhere.
      const task = await svc.createTask(ACTOR(1), IDS.companyA, {
        machineId: IDS.machineGap,
        purpose: 'PRE_USE',
        assignmentMode: 'DEPARTMENT',
        assignedDepartmentId: IDS.deptSafetyA,
        instructions: 'pre-use check',
        idempotencyKey: uniq(),
      });
      const t = task.task as { id: string; version: number };
      await svc.claimTask(ACTOR(3), IDS.companyA, t.id, { expectedVersion: t.version });
      const fresh = await prisma.machineInspectionTask.findFirstOrThrow({
        where: { id: t.id },
      });
      await expect(
        svc.startTask(ACTOR(3), IDS.companyA, t.id, { expectedVersion: fresh.version }),
      ).rejects.toThrow(/CHECKLIST_CONFIGURATION_GAP|no publishable checklist/);
    },
  );

  run(
    'approved machine-scope override customizes resolution; mandatory/critical weakening requires critical review',
    async () => {
      // Approved REMOVE of the OPTIONAL item only — applied at resolution.
      await prisma.machineChecklistOverride.create({
        data: {
          companyId: IDS.companyA,
          machineId: IDS.machineOvr,
          action: 'REMOVE',
          itemKey: 'paint_condition',
          reason: 'machine has no painted panels — workshop-fitted bare steel',
          criticalityClass: 'STANDARD',
          status: 'APPROVED',
          proposedByPrincipalId: pid(7),
          reviewedByPrincipalId: pid(1),
          reviewedAt: new Date(),
        },
      });
      const { started } = await claimedStartedTask(IDS.machineOvr);
      const resolutionJson = started.report.resolutionJson as {
        items: { item: { key: string } }[];
      };
      const keys = resolutionJson.items.map((i) => i.item.key);
      expect(keys).not.toContain('paint_condition');
      expect(keys).toContain('safety_travel_alarm'); // critical item preserved
      // Proposing REMOVE of the CRITICAL item is classified CRITICAL_REVIEW —
      // mandatory/critical weakening is never a standard change.
      const proposed = await health.proposeOverride(ACTOR(7), IDS.companyA, {
        machineId: IDS.machineOvr,
        action: 'REMOVE',
        itemKey: 'safety_travel_alarm',
        reason: 'attempt to drop the critical alarm check for this unit',
      });
      expect((proposed as { criticalityClass: string }).criticalityClass).toBe('CRITICAL_REVIEW');
    },
  );

  run(
    'the pinned resolution is immutable — later template edits never rewrite a started report',
    async () => {
      const { started } = await claimedStartedTask(IDS.machineA, 12);
      const report = started.report as { id: string };
      const before = await prisma.machineHealthReport.findFirstOrThrow({
        where: { id: report.id },
      });
      const beforeItems = (before.resolutionJson as { items: unknown[] }).items.length;
      const beforePins = before.templatePinsJson;
      // Publish a new revision — the historical report keeps its rev-1 pin.
      const tpl = await prisma.machineChecklistTemplate.findFirstOrThrow({
        where: { id: IDS.tplPeriodic, companyId: IDS.companyA },
      });
      await health.createRevision(ACTOR(1), IDS.companyA, IDS.tplPeriodic, {
        expectedVersion: tpl.version,
      });
      const tpl2 = await prisma.machineChecklistTemplate.findFirstOrThrow({
        where: { id: IDS.tplPeriodic, companyId: IDS.companyA },
      });
      await health.publishTemplate(ACTOR(1), IDS.companyA, IDS.tplPeriodic, {
        expectedVersion: tpl2.version,
      });
      const after = await prisma.machineHealthReport.findFirstOrThrow({
        where: { id: report.id },
      });
      expect((after.resolutionJson as { items: unknown[] }).items.length).toBe(beforeItems);
      expect(after.templatePinsJson).toEqual(beforePins);
      // The pin still names revision 1 — the v2 publish never reached history.
      const pin = (after.templatePinsJson as { revision: number }[]).find((p) => p.revision === 1);
      expect(pin?.revision).toBe(1);
    },
  );
});

// ---------------------------------------------------------------------------
describe('report lifecycle — damage evidence, validation, return/resubmit', () => {
  run('damage observations persist item-linked photographs and defect severity', async () => {
    const { started } = await claimedStartedTask(IDS.machineA);
    const report = started.report as { id: string; version: number };
    const photo1 = await mkPhotoDoc(pid(3), 'crack-1');
    const photo2 = await mkPhotoDoc(pid(3), 'crack-2');
    await svc.saveDraft(ACTOR(3), IDS.companyA, report.id, {
      expectedVersion: report.version,
      answers: answersAll() as never,
      damageObservations: [
        {
          itemKey: 'safety_travel_alarm',
          severity: 'HIGH',
          description: 'Crack observed on the alarm housing — two photos attached',
          photoDocumentIds: [photo1.id, photo2.id],
        },
      ],
    });
    const defects = await prisma.machineDamageReport.findMany({
      where: { companyId: IDS.companyA, healthReportId: report.id },
    });
    expect(defects).toHaveLength(1);
    expect(defects[0]?.severity).toBe('HIGH');
    expect(defects[0]?.itemKey).toBe('safety_travel_alarm');
    expect(defects[0]?.photoDocumentIds.sort()).toEqual([photo1.id, photo2.id].sort());
  });

  run('submission rejects required unanswered items', async () => {
    const { started } = await claimedStartedTask(IDS.machineA);
    const report = started.report as { id: string; version: number };
    // Save only a partial draft — required items left PENDING.
    await svc.saveDraft(ACTOR(3), IDS.companyA, report.id, {
      expectedVersion: report.version,
      answers: [
        { itemKey: 'site_ppe_worn', answer: 'PASS' },
        { itemKey: 'paint_condition', answer: 'PASS' },
      ] as never,
    });
    const fresh = await prisma.machineHealthReport.findFirstOrThrow({
      where: { id: report.id },
    });
    await expect(
      svc.submitReport(ACTOR(3), IDS.companyA, report.id, {
        expectedVersion: fresh.version,
        declarationText: 'I inspected this machine thoroughly and truthfully',
      }),
    ).rejects.toThrow(/required items unanswered/i);
  });

  run('NOT_APPLICABLE requires the configured allowance plus explanation', async () => {
    const { started } = await claimedStartedTask(IDS.machineA);
    const report = started.report as { id: string; version: number };
    // engine_oil_level forbids N/A — rejected outright.
    await expect(
      svc.saveDraft(ACTOR(3), IDS.companyA, report.id, {
        expectedVersion: report.version,
        answers: [
          {
            itemKey: 'engine_oil_level',
            answer: 'NOT_APPLICABLE',
            naExplanation: 'not fitted on this unit at all',
          },
        ] as never,
      }),
    ).rejects.toThrow(/N\/A is not permitted/);
    // paint_condition allows N/A but a short/missing explanation is rejected.
    await expect(
      svc.saveDraft(ACTOR(3), IDS.companyA, report.id, {
        expectedVersion: report.version,
        answers: [{ itemKey: 'paint_condition', answer: 'NOT_APPLICABLE' }] as never,
      }),
    ).rejects.toThrow(/explanation/);
  });

  run(
    'a critical FAIL without required remarks/photos is rejected at the draft boundary',
    async () => {
      const { started } = await claimedStartedTask(IDS.machineA);
      const report = started.report as { id: string; version: number };
      await expect(
        svc.saveDraft(ACTOR(3), IDS.companyA, report.id, {
          expectedVersion: report.version,
          answers: [{ itemKey: 'safety_travel_alarm', answer: 'FAIL' }] as never,
        }),
      ).rejects.toThrow(/requires remarks|requires at least/);
    },
  );

  run(
    'submit → returned → corrected resubmit → accepted; history preserved throughout',
    async () => {
      const { started } = await claimedStartedTask(IDS.machineA);
      const report = started.report as { id: string; version: number };
      const photo = await mkPhotoDoc(pid(3), 'full-set');
      await svc.saveDraft(ACTOR(3), IDS.companyA, report.id, {
        expectedVersion: report.version,
        answers: answersAll([photo.id]) as never,
      });
      let fresh = await prisma.machineHealthReport.findFirstOrThrow({ where: { id: report.id } });
      await svc.submitReport(ACTOR(3), IDS.companyA, report.id, {
        expectedVersion: fresh.version,
        declarationText: 'I inspected this machine thoroughly and truthfully',
      });
      // Reviewer returns revision 1.
      fresh = await prisma.machineHealthReport.findFirstOrThrow({ where: { id: report.id } });
      const returned = await svc.reviewReport(ACTOR(7), IDS.companyA, report.id, {
        revision: 1,
        decision: 'RETURNED',
        notes: 'pressure reading looks stale — re-measure the hydraulic circuit',
      });
      expect((returned.report as { status: string }).status).toBe('RETURNED');
      // Correction via draft save on the RETURNED report, then resubmit.
      fresh = await prisma.machineHealthReport.findFirstOrThrow({ where: { id: report.id } });
      await svc.saveDraft(ACTOR(3), IDS.companyA, report.id, {
        expectedVersion: fresh.version,
        answers: [
          {
            itemKey: 'hydraulic_pressure',
            answer: 'PASS',
            measurementValue: '108',
            measurementUnit: 'bar',
          },
        ] as never,
      });
      fresh = await prisma.machineHealthReport.findFirstOrThrow({ where: { id: report.id } });
      await svc.submitReport(ACTOR(3), IDS.companyA, report.id, {
        expectedVersion: fresh.version,
        declarationText: 're-measured hydraulic circuit — declaration renewed',
      });
      fresh = await prisma.machineHealthReport.findFirstOrThrow({ where: { id: report.id } });
      const accepted = await svc.reviewReport(ACTOR(7), IDS.companyA, report.id, {
        revision: 2,
        decision: 'ACCEPTED',
        notes: 'corrected measurement verified against gauge reading',
      });
      expect((accepted.report as { status: string }).status).toBe('ACCEPTED');
      // Both revisions preserved — append-only history, never rewritten.
      const revisions = await prisma.machineHealthReportRevision.count({
        where: { companyId: IDS.companyA, reportId: report.id },
      });
      expect(revisions).toBe(2);
    },
  );

  run(
    'critical FAIL persists the automatic protective hold — never releasable by inspection actions',
    async () => {
      const { started } = await claimedStartedTask(IDS.machineA);
      const report = started.report as { id: string; version: number };
      const photo = await mkPhotoDoc(pid(3), 'alarm-dead');
      await svc.saveDraft(ACTOR(3), IDS.companyA, report.id, {
        expectedVersion: report.version,
        answers: [
          {
            itemKey: 'safety_travel_alarm',
            answer: 'FAIL',
            remarks: 'alarm completely dead — machine unsafe to move',
            photoDocumentIds: [photo.id],
          },
        ] as never,
      });
      const holds = await prisma.machineSafetyHold.findMany({
        where: { companyId: IDS.companyA, machineId: IDS.machineA, status: 'ACTIVE' },
      });
      expect(holds.length).toBeGreaterThanOrEqual(1);
      expect(holds.some((h) => h.healthReportId === report.id)).toBe(true);
    },
  );
});

// ---------------------------------------------------------------------------
describe('notifications and tenant isolation', () => {
  run('task events carry safe navigation identifiers for the notification inbox', async () => {
    const task = await createDeptTask(IDS.machineA);
    const events = await prisma.outboxEvent.findMany({
      where: {
        companyId: IDS.companyA,
        aggregateType: 'MACHINE_INSPECTION_TASK',
        aggregateId: task.id,
      },
    });
    expect(events.length).toBeGreaterThanOrEqual(1);
    const payload = events[0]?.payload as {
      recipientPrincipalIds: string[];
      summary: Record<string, string>;
    };
    // Recipients are principals; payload references taskId+machineId for
    // navigation — access is rechecked when the linked resource is opened.
    expect(payload.summary.taskId).toBe(task.id);
    expect(payload.summary.machineId).toBe(IDS.machineA);
    expect(payload.recipientPrincipalIds.length).toBeGreaterThanOrEqual(1);
    // A recipient who opens the task passes the task-read authority check;
    // a cross-company principal is denied.
    await expect(svc.getTask(ACTOR(5), IDS.companyB, task.id)).rejects.toThrow();
  });

  run('cross-company tasks are invisible to foreign principals in every list', async () => {
    const task = await createDeptTask(IDS.machineA);
    const mine = await svc.myTasks(ACTOR(5), IDS.companyB, {});
    expect((mine.tasks as { id: string }[]).map((t) => t.id)).not.toContain(task.id);
    const inbox = await svc.departmentInbox(ACTOR(5), IDS.companyB, {});
    expect((inbox.tasks as { id: string }[]).map((t) => t.id)).not.toContain(task.id);
    const list = await svc.listTasks(ACTOR(5), IDS.companyB, { limit: 100 });
    expect((list.tasks as { id: string }[]).map((t) => t.id)).not.toContain(task.id);
  });
});
