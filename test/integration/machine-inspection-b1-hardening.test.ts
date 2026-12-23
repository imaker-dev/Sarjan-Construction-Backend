import { approveApplicability } from './helpers/competency-applicability.js';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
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
    data: { code: 'MIH-A', name: 'Inspection Test A' },
  });
  IDS.companyA = companyA.id;
  const companyB = await prisma.company.create({
    data: { code: 'MIH-B', name: 'Inspection Test B' },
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
  IDS.deptMachA = (await mkDept(companyA.id, IDS.siteA, 'MIH-MCH-A1', 'MACHINERY')).id;
  IDS.deptSafetyA = (await mkDept(companyA.id, IDS.siteA, 'MIH-SAF-A1', 'SAFETY')).id;

  for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) {
    await prisma.principal.create({
      data: {
        id: pid(n),
        type: 'USER',
        status: 'ACTIVE',
        loginId: `mih-user-${n}@test.local`,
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
        employeeCode: `EMP-MIH-${n}`,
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
  grant(3, [`MACHINERY_MACHINE_READ@${IDS.siteA}`, 'MACHINERY_MACHINE_REVIEW', 'DOCUMENT_READ']);
  grant(4, ['MACHINERY_MACHINE_READ', 'MACHINERY_MACHINE_MANAGE', 'MACHINERY_MACHINE_REVIEW']);
  grant(5, ['MACHINERY_MACHINE_READ', 'MACHINERY_MACHINE_MANAGE']);
  grant(7, [
    'MACHINERY_MACHINE_READ',
    'MACHINERY_MACHINE_MANAGE',
    'MACHINERY_MACHINE_REVIEW',
    'MACHINERY_CATEGORY_CONFIGURE',
  ]);
  grant(8, [`MACHINERY_MACHINE_READ@${IDS.siteA}`, 'DOCUMENT_READ']);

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
    key: 'earthmoving_periodic_h1',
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

  // Verified, unexpired qualification evidence for the default inspector (3):
  // acceptance of competency-pinned verdicts is evidence-gated (F7), so the
  // general fixture needs emp3 genuinely qualified. emp8 deliberately has NO
  // evidence — the competency tests use them for the missing/expired cases.
  for (const docType of ['TRADE_CERTIFICATE', 'OPERATOR_LICENSE'] as const) {
    const certDoc = await prisma.document.create({
      data: {
        companyId: IDS.companyA,
        storageKey: 'mih-cert-' + docType.toLowerCase(),
        originalFileName: 'cert.pdf',
        status: 'AVAILABLE',
        scopeType: 'COMPANY',
        uploadedByPrincipalId: pid(1),
      },
    });
    const empDoc = await prisma.employeeDocument.create({
      data: {
        companyId: IDS.companyA,
        employeeId: emp(3),
        documentId: certDoc.id,
        documentType: docType,
        title: docType + ' fixture certificate',
        verificationStatus: 'VERIFIED',
        verifiedByPrincipalId: pid(1),
        verifiedAt: new Date(),
        expiryDate: new Date(Date.now() + 365 * 24 * 3600 * 1000),
      },
    });
    // Reviewed applicability — verified evidence alone never suffices.
    await approveApplicability(prisma, {
      companyId: IDS.companyA,
      employeeId: emp(3),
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
// ===========================================================================
// B1 ACCEPTANCE-HARDENING reproduction tests — each test names the finding it
// reproduces. Written BEFORE the fixes; the fix is proven by them passing.
// ===========================================================================

const draftAnswersAll = (over: Record<string, Partial<{ answer: string }>> = {}) =>
  [
    { itemKey: 'engine_oil_level', answer: over.engine_oil_level?.answer ?? 'PASS' },
    { itemKey: 'safety_travel_alarm', answer: over.safety_travel_alarm?.answer ?? 'PASS' },
    {
      itemKey: 'hydraulic_pressure',
      answer: 'PASS',
      measurementValue: '110',
      measurementUnit: 'bar',
    },
    { itemKey: 'paint_condition', answer: 'PASS' },
  ] as never;

/** create + claim + start a periodic task for emp(3); returns { task, report }. */
async function startedReport3(key: string) {
  const created = (await svc.createTask(ACTOR(1), IDS.companyA, {
    machineId: IDS.machineId,
    purpose: 'PERIODIC',
    assignmentMode: 'DEPARTMENT',
    assignedDepartmentId: IDS.deptSafetyA,
    idempotencyKey: key,
  })) as { task: { id: string; version: number } };
  await svc.claimTask(ACTOR(3), IDS.companyA, created.task.id, {
    expectedVersion: created.task.version,
  });
  const started = (await svc.startTask(ACTOR(3), IDS.companyA, created.task.id, {
    expectedVersion: created.task.version + 1,
  })) as { report: { id: string; version: number } };
  return { taskId: created.task.id, report: started.report };
}

describe('F1 — every durable critical observation is protected with a stable identity', () => {
  run(
    'REPRO: critical damageObservation in a draft save creates defect+hold BEFORE submit',
    async () => {
      const { report } = await startedReport3('h1-f1-draft-1');
      await svc.saveDraft(ACTOR(3), IDS.companyA, report.id, {
        expectedVersion: report.version,
        damageObservations: [
          {
            observationKey: 'obs-boom-crack-1',
            severity: 'CRITICAL',
            description: 'boom crack spreading at base weld',
            immediateAction: 'parked',
          },
        ],
      } as never);
      const defects = await prisma.machineDamageReport.count({
        where: { companyId: IDS.companyA, healthReportId: report.id },
      });
      expect(defects).toBe(1); // FAILS today: materialization waits for submitReport
      const holds = await prisma.machineSafetyHold.count({
        where: { companyId: IDS.companyA, healthReportId: report.id, status: 'ACTIVE' },
      });
      expect(holds).toBe(1);
    },
  );

  run('REPRO: re-saving the same observation never duplicates defect or hold', async () => {
    const { report } = await startedReport3('h1-f1-dedup-1');
    for (let i = 0; i < 3; i++) {
      const fresh = await prisma.machineHealthReport.findFirst({ where: { id: report.id } });
      await svc.saveDraft(ACTOR(3), IDS.companyA, report.id, {
        expectedVersion: req(fresh).version,
        damageObservations: [
          {
            observationKey: 'obs-same-finding',
            severity: 'CRITICAL',
            description: 'same crack re-uploaded by offline retry',
          },
        ],
      } as never);
    }
    expect(
      await prisma.machineDamageReport.count({
        where: { companyId: IDS.companyA, healthReportId: report.id },
      }),
    ).toBe(1);
    expect(
      await prisma.machineSafetyHold.count({
        where: { companyId: IDS.companyA, healthReportId: report.id, status: 'ACTIVE' },
      }),
    ).toBe(1);
  });

  run('REPRO: submission and resubmission never re-materialize the same observation', async () => {
    const { report } = await startedReport3('h1-f1-submit-1');
    const draft0 = await prisma.machineHealthReport.findFirst({ where: { id: report.id } });
    await svc.saveDraft(ACTOR(3), IDS.companyA, report.id, {
      expectedVersion: req(draft0).version,
      answers: [
        { itemKey: 'engine_oil_level', answer: 'PASS' },
        {
          itemKey: 'hydraulic_pressure',
          answer: 'PASS',
          measurementValue: '180',
          measurementUnit: 'bar',
        },
        { itemKey: 'safety_travel_alarm', answer: 'PASS' },
        { itemKey: 'paint_condition', answer: 'PASS' },
      ] as never,
      damageObservations: [
        {
          observationKey: 'obs-submit-stable',
          severity: 'CRITICAL',
          description: 'cracked boom at the heel',
        },
      ],
    } as never);
    const draft1 = await prisma.machineHealthReport.findFirst({ where: { id: report.id } });
    await svc.submitReport(ACTOR(3), IDS.companyA, report.id, {
      expectedVersion: req(draft1).version,
      declarationText: 'truthful declaration of inspection',
    });
    const afterSubmit = await prisma.machineDamageReport.count({
      where: { companyId: IDS.companyA, healthReportId: report.id },
    });
    // reviewer returns it; inspector resubmits unchanged — the same observation
    // must NOT mint a second defect
    await svc.reviewReport(ACTOR(7), IDS.companyA, report.id, {
      revision: 1,
      decision: 'RETURNED',
      notes: 'please re-verify the measurement units carefully',
    });
    const ret = await prisma.machineHealthReport.findFirst({ where: { id: report.id } });
    await svc.saveDraft(ACTOR(3), IDS.companyA, report.id, {
      expectedVersion: req(ret).version,
    });
    const ret2 = await prisma.machineHealthReport.findFirst({ where: { id: report.id } });
    await svc.submitReport(ACTOR(3), IDS.companyA, report.id, {
      expectedVersion: req(ret2).version,
      declarationText: 'resubmitted truthful declaration',
    });
    const afterResubmit = await prisma.machineDamageReport.count({
      where: { companyId: IDS.companyA, healthReportId: report.id },
    });
    expect(afterSubmit).toBe(1);
    expect(afterResubmit).toBe(1); // FAILS today: revision-keyed idempotency mints a duplicate
  });

  run('REPRO: removing an observation from a later draft never releases the hold', async () => {
    const { report } = await startedReport3('h1-f1-remove-1');
    const d0 = await prisma.machineHealthReport.findFirst({ where: { id: report.id } });
    await svc.saveDraft(ACTOR(3), IDS.companyA, report.id, {
      expectedVersion: req(d0).version,
      damageObservations: [
        {
          observationKey: 'obs-removed-later',
          severity: 'CRITICAL',
          description: 'crack — later removed from draft',
        },
      ],
    } as never);
    const d1 = await prisma.machineHealthReport.findFirst({ where: { id: report.id } });
    await svc.saveDraft(ACTOR(3), IDS.companyA, report.id, {
      expectedVersion: req(d1).version,
      damageObservations: [], // inspector edits the observation away
    });
    expect(
      await prisma.machineSafetyHold.count({
        where: { companyId: IDS.companyA, healthReportId: report.id, status: 'ACTIVE' },
      }),
    ).toBe(1); // the hold is a server-side protection — edits never silently release it
  });
});

async function submittedReportFor(key: string) {
  const { taskId, report } = await startedReport3(key);
  const d0 = await prisma.machineHealthReport.findFirst({ where: { id: report.id } });
  await svc.saveDraft(ACTOR(3), IDS.companyA, report.id, {
    expectedVersion: req(d0).version,
    answers: [
      { itemKey: 'engine_oil_level', answer: 'PASS' },
      {
        itemKey: 'hydraulic_pressure',
        answer: 'PASS',
        measurementValue: '180',
        measurementUnit: 'bar',
      },
      { itemKey: 'safety_travel_alarm', answer: 'PASS' },
      { itemKey: 'paint_condition', answer: 'PASS' },
    ] as never,
  });
  const d1 = await prisma.machineHealthReport.findFirst({ where: { id: report.id } });
  await svc.submitReport(ACTOR(3), IDS.companyA, report.id, {
    expectedVersion: req(d1).version,
    declarationText: 'truthful declaration of inspection',
  });
  return { taskId, reportId: report.id };
}

describe('F2 — review decisions are concurrency-safe, exactly one winner per revision', () => {
  run(
    'REPRO: simultaneous ACCEPTED vs RETURNED — exactly one winner, clean conflict for loser',
    async () => {
      const { reportId } = await submittedReportFor('h1-f2-race-1');
      const [a, b] = await Promise.allSettled([
        svc.reviewReport(ACTOR(7), IDS.companyA, reportId, {
          revision: 1,
          decision: 'ACCEPTED',
          notes: 'independent acceptance review notes',
        }),
        svc.reviewReport(ACTOR(1), IDS.companyA, reportId, {
          revision: 1,
          decision: 'RETURNED',
          notes: 'independent return review notes here',
        }),
      ]);
      const outcomes = [a, b].map((r) => r.status);
      expect(outcomes.sort()).toEqual(['fulfilled', 'rejected']); // exactly one winner
      const loser = req([a, b].find((r) => r.status === 'rejected'));
      expect(String(loser.reason)).not.toMatch(/500|InternalError|prisma/i);
      const reviewRows = await prisma.machineHealthReportReview.count({
        where: { companyId: IDS.companyA, reportId, revision: 1 },
      });
      expect(reviewRows).toBe(1); // FAILS today: no unique constraint, both rows insert
      const report = await prisma.machineHealthReport.findFirst({ where: { id: reportId } });
      expect(['ACCEPTED', 'RETURNED']).toContain(req(report).status);
    },
  );

  run('REPRO: retry-safe replay of the same decision returns the existing outcome', async () => {
    const { reportId } = await submittedReportFor('h1-f2-replay-1');
    const first = await svc.reviewReport(ACTOR(7), IDS.companyA, reportId, {
      revision: 1,
      decision: 'ACCEPTED',
      notes: 'independent acceptance review notes',
    });
    const replay = await svc.reviewReport(ACTOR(7), IDS.companyA, reportId, {
      revision: 1,
      decision: 'ACCEPTED',
      notes: 'independent acceptance review notes',
    });
    expect(replay).toBeTruthy();
    expect(
      await prisma.machineHealthReportReview.count({
        where: { companyId: IDS.companyA, reportId, revision: 1 },
      }),
    ).toBe(1);
    expect(req(first.report).status).toBe('ACCEPTED');
    expect(replay.replayed).toBe(true);
    expect(replay.reviewId).toBe(first.reviewId);
  });

  run(
    'REPRO: stale decision after resubmission is rejected — decision binds current content',
    async () => {
      const { reportId } = await submittedReportFor('h1-f2-stale-1');
      await svc.reviewReport(ACTOR(7), IDS.companyA, reportId, {
        revision: 1,
        decision: 'RETURNED',
        notes: 'return for correction with enough chars',
      });
      const ret = await prisma.machineHealthReport.findFirst({ where: { id: reportId } });
      await svc.saveDraft(ACTOR(3), IDS.companyA, reportId, { expectedVersion: req(ret).version });
      const ret2 = await prisma.machineHealthReport.findFirst({ where: { id: reportId } });
      await svc.submitReport(ACTOR(3), IDS.companyA, reportId, {
        expectedVersion: req(ret2).version,
        declarationText: 'resubmitted declaration truthfully',
      });
      // a decision targeting the OLD revision must now be rejected cleanly
      await expect(
        svc.reviewReport(ACTOR(7), IDS.companyA, reportId, {
          revision: 1,
          decision: 'ACCEPTED',
          notes: 'stale decision targeting revision one',
        }),
      ).rejects.toThrow(/revision|stale|current/i);
      // and the NEW revision remains reviewable exactly once
      await svc.reviewReport(ACTOR(7), IDS.companyA, reportId, {
        revision: 2,
        decision: 'ACCEPTED',
        notes: 'fresh acceptance of current revision',
      });
      expect(
        await prisma.machineHealthReportReview.count({
          where: { companyId: IDS.companyA, reportId },
        }),
      ).toBe(2); // one per revision, never two for the same revision
    },
  );

  run('REPRO: readiness preview is not fooled by REINSPECTION_REQUIRED completion', async () => {
    // Self-contained lineage: a fresh machine gets its initial-receipt task,
    // the inspection is completed with a REINSPECTION_REQUIRED decision — the
    // task completes, but the initial-inspection facet must stay BLOCKED.
    const machine = await prisma.machine.create({
      data: {
        companyId: IDS.companyA,
        code: 'MIH-REINSP-' + Math.random().toString(36).slice(2, 8),
        departmentId: IDS.deptMachA,
        siteId: IDS.siteA,
        projectId: IDS.projectA,
        categoryId: IDS.categoryId,
        categoryRevision: 1,
        ownershipType: 'COMPANY_OWNED',
        name: 'reinspection readiness probe',
        idempotencyKey: 'h1-f2-reinsp-' + Math.random().toString(36).slice(2),
        idempotencyFingerprint: ''.padEnd(64, 'f'),
        status: 'REGISTERED',
        registerState: 'ACTIVE_ENTRY',
      },
    });
    await svc.triggerInitialReceiptInTx(prisma, {
      companyId: IDS.companyA,
      machine: {
        id: machine.id,
        code: machine.code,
        departmentId: machine.departmentId,
        siteId: machine.siteId,
        projectId: machine.projectId,
      },
      actorPrincipalId: null,
    });
    const initialTask = await prisma.machineInspectionTask.findFirst({
      where: { companyId: IDS.companyA, machineId: machine.id, origin: 'INITIAL_RECEIPT' },
    });
    // routing is unconfigured at this point in the suite — assign the safety
    // pool directly so the inspection can proceed (never the machinery dept).
    await prisma.machineInspectionTask.update({
      where: { id: req(initialTask).id },
      data: { assignedDepartmentId: IDS.deptSafetyA, configurationGap: null },
    });
    // an INITIAL_RECEIPT-purpose checklist must exist — publication is part of
    // the configuration, and startTask correctly gaps without one
    const irTpl = await health.createTemplate(ACTOR(1), IDS.companyA, {
      key: 'earthmoving_initial_h1',
      name: 'Earthmoving initial receipt (hardening test)',
      purpose: 'INITIAL_RECEIPT',
      scopeLevel: 'CATEGORY',
      categoryId: IDS.categoryId,
      items: [
        citem('engine_oil_level', { severity: 'MAJOR' }),
        citem('safety_travel_alarm', { severity: 'CRITICAL' }),
        citem('hydraulic_pressure', {
          responseType: 'MEASUREMENT',
          unit: 'bar',
          severity: 'MAJOR',
        }),
        citem('paint_condition', { required: false, severity: 'MINOR' }),
      ],
    } as never);
    await health.publishTemplate(ACTOR(1), IDS.companyA, irTpl.id, { expectedVersion: 1 });
    const t0 = await prisma.machineInspectionTask.findFirst({ where: { id: req(initialTask).id } });
    await svc.claimTask(ACTOR(3), IDS.companyA, req(initialTask).id, {
      expectedVersion: req(t0).version,
    });
    const t1 = await prisma.machineInspectionTask.findFirst({ where: { id: req(initialTask).id } });
    const started = (await svc.startTask(ACTOR(3), IDS.companyA, req(initialTask).id, {
      expectedVersion: req(t1).version,
    })) as { report: { id: string; version: number } };
    await svc.saveDraft(ACTOR(3), IDS.companyA, started.report.id, {
      expectedVersion: started.report.version,
      answers: draftAnswersAll(),
    });
    const d1 = await prisma.machineHealthReport.findFirst({ where: { id: started.report.id } });
    await svc.submitReport(ACTOR(3), IDS.companyA, started.report.id, {
      expectedVersion: req(d1).version,
      declarationText: 'truthful inspection declaration',
    });
    await svc.reviewReport(ACTOR(7), IDS.companyA, started.report.id, {
      revision: 1,
      decision: 'REINSPECTION_REQUIRED',
      notes: 'must be re-inspected with a witness',
    });
    const taskAfter = await prisma.machineInspectionTask.findFirst({
      where: { id: req(initialTask).id },
    });
    expect(req(taskAfter).status).toBe('COMPLETED'); // task lifecycle completed…
    const readiness = (await svc.readinessPreview(ACTOR(1), IDS.companyA, machine.id)) as {
      blockers: { code: string; detail: string }[];
    };
    // …but the machine was NOT accepted — reinspection completion is never
    // acceptance. The initial-inspection blocker must still be present.
    const initialBlocker = readiness.blockers.find((b) => b.code === 'INITIAL_INSPECTION_MISSING');
    expect(initialBlocker).toBeDefined();
    expect(req(initialBlocker).detail).toMatch(/REINSPECTION_REQUIRED|not yet accepted/i);
  });
});

describe('F3 — no automatic existing-fleet backfill', () => {
  run(
    'REPRO: a pre-existing REGISTERED machine is NOT swept into an initial task without rollout',
    async () => {
      const before = await prisma.machineInspectionTask.count({
        where: { companyId: IDS.companyA, machineId: IDS.machineId, origin: 'INITIAL_RECEIPT' },
      });
      // fixture machine was created directly as REGISTERED — a fleet machine with no trigger
      await svc.reconcileInitialReceipts(IDS.companyA, 50);
      const after = await prisma.machineInspectionTask.count({
        where: { companyId: IDS.companyA, machineId: IDS.machineId, origin: 'INITIAL_RECEIPT' },
      });
      expect(after).toBe(before); // FAILS today: the scan backfills every REGISTERED machine
    },
  );

  run(
    'positive: a post-rollout machine that missed its trigger IS recovered — pre-rollout fleet stays excluded',
    async () => {
      const boundary = new Date();
      const mkMachine = async (code: string, createdAt: Date | null) => {
        return prisma.machine.create({
          data: {
            companyId: IDS.companyA,
            code,
            departmentId: IDS.deptMachA,
            siteId: IDS.siteA,
            projectId: IDS.projectA,
            categoryId: IDS.categoryId,
            categoryRevision: 1,
            ownershipType: 'COMPANY_OWNED',
            name: `Rollout ${code}`,
            idempotencyKey: `h-f3-${code}`,
            idempotencyFingerprint: ''.padEnd(64, 'f'),
            status: 'REGISTERED',
            registerState: 'ACTIVE_ENTRY',
            // simulate fleet history: the pre-rollout machine existed before
            // the boundary; the post-rollout machine arrives after it
            ...(createdAt !== null ? { createdAt } : {}),
          },
        });
      };
      const preMachine = await mkMachine(
        `PRE-${randomUUID().slice(0, 6)}`,
        new Date(boundary.getTime() - 24 * 3600 * 1000),
      );
      // small delay so the post machine's creation is strictly after the boundary
      const postMachine = await mkMachine(`POST-${randomUUID().slice(0, 6)}`, null);

      // authorized rollout: conscious boundary + explicit routing policy
      await svc.putSettings(ACTOR(1), IDS.companyA, {
        initialReceiptDepartmentId: null,
        initialReceiptRoutingMode: 'MACHINE_DEPARTMENT',
        initialReceiptScanSince: boundary.toISOString(),
      });
      try {
        const outcome = await svc.reconcileInitialReceipts(IDS.companyA, 100);
        expect(outcome.scanDisabled).toBe(false);
        // the post-rollout machine is recovered — exactly one initial task
        const postTasks = await prisma.machineInspectionTask.count({
          where: { companyId: IDS.companyA, machineId: postMachine.id, origin: 'INITIAL_RECEIPT' },
        });
        expect(postTasks).toBe(1);
        // the pre-rollout machine is NEVER swept — fleet exclusion is the point
        const preTasks = await prisma.machineInspectionTask.count({
          where: { companyId: IDS.companyA, machineId: preMachine.id, origin: 'INITIAL_RECEIPT' },
        });
        expect(preTasks).toBe(0);
        // retry is idempotent — the unique partial index makes a second sweep a no-op
        const again = await svc.reconcileInitialReceipts(IDS.companyA, 100);
        expect(again.created).toBe(0);
        const postTasksAfter = await prisma.machineInspectionTask.count({
          where: { companyId: IDS.companyA, machineId: postMachine.id, origin: 'INITIAL_RECEIPT' },
        });
        expect(postTasksAfter).toBe(1);
      } finally {
        // restore the disabled-scan posture for the rest of the suite
        await svc.putSettings(ACTOR(1), IDS.companyA, {
          initialReceiptDepartmentId: null,
          initialReceiptRoutingMode: null,
          initialReceiptScanSince: null,
        });
      }
    },
  );
});

describe('F6 — reconciliation is bounded, fair, and race-safe', () => {
  run(
    'REPRO: a task needing reconciliation behind a full batch of unaffected tasks is reached',
    async () => {
      // batch size 2 with five unaffected OPEN tasks ahead — the sweep must
      // eventually reach the target, not re-scan the same first-N forever.
      for (let i = 0; i < 5; i++) {
        await svc.createTask(ACTOR(1), IDS.companyA, {
          machineId: IDS.machineId,
          purpose: 'PERIODIC',
          assignmentMode: 'DEPARTMENT',
          assignedDepartmentId: IDS.deptSafetyA,
          idempotencyKey: `h1-f6-filler-${i}`,
        });
      }
      const target = (await svc.createTask(ACTOR(1), IDS.companyA, {
        machineId: IDS.machineId,
        purpose: 'PERIODIC',
        assignmentMode: 'DEPARTMENT',
        assignedDepartmentId: IDS.deptSafetyA,
        idempotencyKey: 'h1-f6-target',
      })) as { task: { id: string; version: number } };
      await svc.claimTask(ACTOR(3), IDS.companyA, target.task.id, {
        expectedVersion: target.task.version,
      });
      // the lead loses eligibility — end the membership directly
      await prisma.departmentMembership.updateMany({
        where: { companyId: IDS.companyA, employeeId: emp(3), departmentId: IDS.deptSafetyA },
        data: { endedAt: new Date() },
      });
      try {
        // sweep repeatedly with a batch size SMALLER than the unaffected prefix
        for (let i = 0; i < 6; i++) await svc.reconcileSweep(IDS.companyA, 2);
        const targetAfter = await prisma.machineInspectionTask.findFirst({
          where: { id: target.task.id },
        });
        expect(req(targetAfter).status).toBe('OPEN'); // requeued — FAILS today: first-N scan never reaches it
      } finally {
        await prisma.departmentMembership.updateMany({
          where: { companyId: IDS.companyA, employeeId: emp(3), departmentId: IDS.deptSafetyA },
          data: { endedAt: null },
        });
      }
    },
  );

  run('REPRO: repeated sweeps never duplicate escalation history or events', async () => {
    const c = (await svc.createTask(ACTOR(1), IDS.companyA, {
      machineId: IDS.machineId,
      purpose: 'PERIODIC',
      assignmentMode: 'EMPLOYEE',
      assignedDepartmentId: IDS.deptMachA,
      leadEmployeeId: emp(2),
      idempotencyKey: 'h1-f6-nodup',
    })) as { task: { id: string } };
    await prisma.departmentMembership.updateMany({
      where: { companyId: IDS.companyA, employeeId: emp(2), departmentId: IDS.deptMachA },
      data: { endedAt: new Date() },
    });
    try {
      for (let i = 0; i < 3; i++) await svc.reconcileSweep(IDS.companyA, 100);
      const events = await prisma.machineInspectionTaskEvent.findMany({
        where: { companyId: IDS.companyA, taskId: c.task.id, type: 'ESCALATED_UNASSIGNED' },
      });
      expect(events.length).toBe(1); // FAILS today: zero-row guards still append history every sweep
    } finally {
      await prisma.departmentMembership.updateMany({
        where: { companyId: IDS.companyA, employeeId: emp(2), departmentId: IDS.deptMachA },
        data: { endedAt: null },
      });
    }
  });

  run('REPRO: a concurrent claim during reconciliation is never undone', async () => {
    const c = (await svc.createTask(ACTOR(1), IDS.companyA, {
      machineId: IDS.machineId,
      purpose: 'PERIODIC',
      assignmentMode: 'DEPARTMENT',
      assignedDepartmentId: IDS.deptSafetyA,
      idempotencyKey: 'h1-f6-claimrace',
    })) as { task: { id: string; version: number } };
    // emp8 claims while the sweep runs — the sweep must not clobber the claim
    const [claimRes] = await Promise.allSettled([
      svc.claimTask(ACTOR(8), IDS.companyA, c.task.id, { expectedVersion: c.task.version }),
      svc.reconcileSweep(IDS.companyA, 100),
    ]);
    expect(claimRes.status).toBe('fulfilled');
    const after = await prisma.machineInspectionTask.findFirst({ where: { id: c.task.id } });
    expect(req(after).status).toBe('ASSIGNED'); // the legitimate claim survives
  });
});

describe('F4 — canonical temporal membership and scoped routing', () => {
  run('REPRO: a future-started membership confers no claim eligibility', async () => {
    // emp8 gets a SECOND safety membership row starting tomorrow — while their
    // current row is ended, claim must fail despite the future row existing.
    await prisma.departmentMembership.updateMany({
      where: { companyId: IDS.companyA, employeeId: emp(8), departmentId: IDS.deptSafetyA },
      data: { endedAt: new Date() },
    });
    await prisma.departmentMembership.create({
      data: {
        companyId: IDS.companyA,
        employeeId: emp(8),
        departmentId: IDS.deptSafetyA,
        isPrimary: false,
        startedAt: new Date(Date.now() + 24 * 3600 * 1000), // starts tomorrow
      },
    });
    const c = (await svc.createTask(ACTOR(1), IDS.companyA, {
      machineId: IDS.machineId,
      purpose: 'PERIODIC',
      assignmentMode: 'DEPARTMENT',
      assignedDepartmentId: IDS.deptSafetyA,
      idempotencyKey: 'h1-f4-futuremember',
    })) as { task: { id: string; version: number } };
    await expect(
      svc.claimTask(ACTOR(8), IDS.companyA, c.task.id, { expectedVersion: c.task.version }),
    ).rejects.toThrow(/eligib|member|forbidden|ASSIGNEE/i);
    // restore
    await prisma.departmentMembership.deleteMany({
      where: { companyId: IDS.companyA, employeeId: emp(8), departmentId: IDS.deptSafetyA },
    });
    await prisma.departmentMembership.create({
      data: {
        companyId: IDS.companyA,
        employeeId: emp(8),
        departmentId: IDS.deptSafetyA,
        isPrimary: true,
      },
    });
  });

  run('REPRO: assignment to a department at the WRONG SITE is rejected at creation', async () => {
    // machinery dept at site B (other company tenant isolation aside — a same-company
    // wrong-site dept must never receive tasks for a site-A machine)
    const deptWrongSite = await prisma.department.create({
      data: {
        companyId: IDS.companyA,
        scopeType: 'SITE',
        siteId: await secondSiteA(),
        code: 'MIH-SAF-WRONGSITE',
        name: 'wrong site safety',
        status: 'ACTIVE',
        category: 'SAFETY',
      },
    });
    await expect(
      svc.createTask(ACTOR(1), IDS.companyA, {
        machineId: IDS.machineId,
        purpose: 'PERIODIC',
        assignmentMode: 'DEPARTMENT',
        assignedDepartmentId: deptWrongSite.id,
        idempotencyKey: 'h1-f4-wrongsite',
      }),
    ).rejects.toThrow(/site|scope|boundary|incompat/i);
  });

  run(
    'REPRO: initial-receipt trigger never silently falls back to the machinery department',
    async () => {
      // no settings row at all — the trigger must surface a configuration gap,
      // never quietly assign the machine's own machinery department, and never
      // silently omit the inspection either.
      const machine = await prisma.machine.findFirst({ where: { id: IDS.machineId } });
      const trigArgs = {
        companyId: IDS.companyA,
        machine: {
          id: req(machine).id,
          code: req(machine).code,
          departmentId: req(machine).departmentId,
          siteId: req(machine).siteId,
          projectId: req(machine).projectId,
        },
        actorPrincipalId: null,
      };
      const result = await svc.triggerInitialReceiptInTx(prisma, trigArgs);
      expect(result.created).toBe(true);
      const task = await prisma.machineInspectionTask.findFirst({
        where: { companyId: IDS.companyA, machineId: IDS.machineId, origin: 'INITIAL_RECEIPT' },
      });
      expect(task).not.toBeNull(); // never silently omitted
      expect(req(task).assignedDepartmentId).toBeNull(); // never the silent machinery fallback
      expect(req(task).configurationGap).toMatch(/ROUTING_UNCONFIGURED|configured/i);
      // exactly-once holds across trigger retries
      const again = await svc.triggerInitialReceiptInTx(prisma, trigArgs);
      expect(again.created).toBe(false);
      // an explicit MACHINE_DEPARTMENT policy IS a conscious valid routing
      await prisma.machineInspectionSettings.upsert({
        where: { companyId: IDS.companyA },
        create: { companyId: IDS.companyA, initialReceiptRoutingMode: 'MACHINE_DEPARTMENT' },
        update: { initialReceiptRoutingMode: 'MACHINE_DEPARTMENT' },
      });
      const freshMachine = await prisma.machine.create({
        data: {
          companyId: IDS.companyA,
          code: 'MIH-FRESH-' + Math.random().toString(36).slice(2, 8),
          departmentId: IDS.deptMachA,
          siteId: IDS.siteA,
          projectId: IDS.projectA,
          categoryId: IDS.categoryId,
          categoryRevision: 1,
          ownershipType: 'COMPANY_OWNED',
          name: 'fresh trigger test',
          idempotencyKey: 'h1-f4-trig-' + Math.random().toString(36).slice(2),
          idempotencyFingerprint: ''.padEnd(64, 'f'),
          status: 'REGISTERED',
          registerState: 'ACTIVE_ENTRY',
        },
      });
      const r2 = await svc.triggerInitialReceiptInTx(prisma, {
        companyId: IDS.companyA,
        machine: {
          id: freshMachine.id,
          code: freshMachine.code,
          departmentId: freshMachine.departmentId,
          siteId: freshMachine.siteId,
          projectId: freshMachine.projectId,
        },
        actorPrincipalId: null,
      });
      expect(r2.created).toBe(true);
      const task2 = await prisma.machineInspectionTask.findFirst({
        where: { companyId: IDS.companyA, machineId: freshMachine.id, origin: 'INITIAL_RECEIPT' },
      });
      expect(req(task2).assignedDepartmentId).toBe(IDS.deptMachA); // explicit, consciously chosen
      expect(req(task2).configurationGap).toBeNull();
    },
  );
});
describe('F8 — reassignment adoption journey', () => {
  run(
    'REPRO: replacement inspector can adopt-and-replace answers with attribution preserved',
    async () => {
      const { report } = await startedReport3('h1-f8-adopt-1');
      const d0 = await prisma.machineHealthReport.findFirst({ where: { id: report.id } });
      // original inspector emp3 records answers
      await svc.saveDraft(ACTOR(3), IDS.companyA, report.id, {
        expectedVersion: req(d0).version,
        answers: [
          { itemKey: 'engine_oil_level', answer: 'PASS' },
          { itemKey: 'safety_travel_alarm', answer: 'PASS' },
        ] as never,
      });
      // task is reassigned to emp8 (department mode rotation)
      const taskRow = await prisma.machineInspectionTask.findFirst({
        where: { companyId: IDS.companyA, reportId: report.id },
      });
      await svc.reassignTask(ACTOR(1), IDS.companyA, req(taskRow).id, {
        expectedVersion: req(taskRow).version,
        reason: 'emp3 transferred to another site mid-inspection',
        assignmentMode: 'DEPARTMENT',
        assignedDepartmentId: IDS.deptSafetyA,
      });
      const reassigned = await prisma.machineInspectionTask.findFirst({
        where: { id: req(taskRow).id },
      });
      await svc.claimTask(ACTOR(8), IDS.companyA, req(taskRow).id, {
        expectedVersion: req(reassigned).version,
      });
      // reassignment parks the task — the replacement must explicitly resume it
      const claimed = await prisma.machineInspectionTask.findFirst({
        where: { id: req(taskRow).id },
      });
      await svc.startTask(ACTOR(8), IDS.companyA, req(taskRow).id, {
        expectedVersion: req(claimed).version,
      });
      // emp8 reviews emp3's work and consciously replaces one answer through the
      // authorized adoption path — a plain re-save must STILL conflict…
      const d1 = await prisma.machineHealthReport.findFirst({ where: { id: report.id } });
      await expect(
        svc.saveDraft(ACTOR(8), IDS.companyA, report.id, {
          expectedVersion: req(d1).version,
          answers: [
            { itemKey: 'engine_oil_level', answer: 'FAIL', remarks: 'below minimum — milky' },
          ] as never,
        }),
      ).rejects.toThrow(/conflict|another inspector/i);
      // …but the explicit adoption flow must succeed, preserving original authorship
      await svc.saveDraft(ACTOR(8), IDS.companyA, report.id, {
        expectedVersion: req(d1).version,
        answers: [
          { itemKey: 'engine_oil_level', answer: 'FAIL', remarks: 'below minimum — milky' },
        ] as never,
        adoptItemKeys: ['engine_oil_level'],
      });
      const draft = req(await prisma.machineHealthReport.findFirst({ where: { id: report.id } }))
        .draftJson as {
        answers: Record<string, { answeredByEmployeeId: string; adoptedFromEmployeeId?: string }>;
      };
      const adopted = req(draft.answers.engine_oil_level);
      expect(adopted.answeredByEmployeeId).toBe(emp(8));
      expect(adopted.adoptedFromEmployeeId).toBe(emp(3)); // original authorship preserved forever
      // emp3 remains a contributor of any later submission — self-review bar follows them
      const d2 = await prisma.machineHealthReport.findFirst({ where: { id: report.id } });
      await svc.saveDraft(ACTOR(8), IDS.companyA, report.id, {
        expectedVersion: req(d2).version,
        answers: [
          {
            itemKey: 'hydraulic_pressure',
            answer: 'PASS',
            measurementValue: '180',
            measurementUnit: 'bar',
          },
          { itemKey: 'paint_condition', answer: 'PASS' },
        ] as never,
      });
      const d3 = await prisma.machineHealthReport.findFirst({ where: { id: report.id } });
      await svc.submitReport(ACTOR(8), IDS.companyA, report.id, {
        expectedVersion: req(d3).version,
        declarationText: 'truthful declaration by replacement inspector',
      });
      const revision = await prisma.machineHealthReportRevision.findFirst({
        where: { reportId: report.id, revision: 1 },
      });
      expect(req(revision).contributorEmployeeIds).toContain(emp(3)); // original author never erased
      expect(req(revision).contributorEmployeeIds).toContain(emp(8));
    },
  );
});

// ---------------------------------------------------------------------------
// F5 — document authorization & evidence history
// ---------------------------------------------------------------------------

async function makeDocument(input: {
  scopeType: 'COMPANY' | 'HEAD_OFFICE' | 'PROJECT' | 'SITE';
  status: 'UPLOADING' | 'QUARANTINED' | 'AVAILABLE' | 'REJECTED' | 'ARCHIVED';
  companyId?: string;
  siteId?: string | null;
  projectId?: string | null;
  uploadedBy?: string | null;
}): Promise<string> {
  const doc = await prisma.document.create({
    data: {
      companyId: input.companyId ?? IDS.companyA,
      storageKey: `mib-hard-${randomUUID()}`,
      originalFileName: 'evidence.jpg',
      declaredContentType: 'image/jpeg',
      status: input.status,
      scopeType: input.scopeType,
      siteId: input.siteId ?? null,
      projectId: input.projectId ?? null,
      uploadedByPrincipalId: input.uploadedBy ?? pid(1),
    },
  });
  return doc.id;
}

let cachedSiteA2 = '';
async function secondSiteA(): Promise<string> {
  if (cachedSiteA2) return cachedSiteA2;
  const s = await prisma.site.create({
    data: {
      companyId: IDS.companyA,
      projectId: IDS.projectA,
      code: 'SA2',
      name: 'Site A2 (other)',
    },
  });
  cachedSiteA2 = s.id;
  return s.id;
}

describe('F5 — document authorization on every evidence surface', () => {
  run('REPRO: evidence scoped to a different SITE of the same company is rejected', async () => {
    const wrongSiteDoc = await makeDocument({
      scopeType: 'SITE',
      siteId: await secondSiteA(),
      status: 'AVAILABLE',
    });
    const { report } = await startedReport3('h-f5-' + randomUUID().slice(0, 8));
    const d0 = await prisma.machineHealthReport.findFirst({ where: { id: report.id } });
    await expect(
      svc.saveDraft(ACTOR(3), IDS.companyA, report.id, {
        expectedVersion: req(d0).version,
        answers: [
          { itemKey: 'engine_oil_level', answer: 'PASS', photoDocumentIds: [wrongSiteDoc] },
        ] as never,
      }),
    ).rejects.toThrow(/scope|site|access|not available|incompatible/i);
  });

  run('REPRO: quarantined evidence is rejected', async () => {
    const quarantined = await makeDocument({ scopeType: 'COMPANY', status: 'QUARANTINED' });
    const { report } = await startedReport3('h-f5-' + randomUUID().slice(0, 8));
    const d0 = await prisma.machineHealthReport.findFirst({ where: { id: report.id } });
    await expect(
      svc.saveDraft(ACTOR(3), IDS.companyA, report.id, {
        expectedVersion: req(d0).version,
        answers: [
          { itemKey: 'engine_oil_level', answer: 'PASS', photoDocumentIds: [quarantined] },
        ] as never,
      }),
    ).rejects.toThrow(/quarantin|not available|status/i);
  });

  run(
    'REPRO: sensitive machine evidence requires the sensitive operation at the backing department',
    async () => {
      // a document linked as a sensitive machine document (e.g. invoice evidence)
      const sensitiveDoc = await makeDocument({ scopeType: 'COMPANY', status: 'AVAILABLE' });
      const sensitiveType = await prisma.machineryDocumentType.create({
        data: {
          companyId: IDS.companyA,
          key: `SENSITIVE-${randomUUID().slice(0, 8)}`,
          name: 'Purchase invoice',
          sensitive: true,
          status: 'ACTIVE',
        },
      });
      await prisma.machineDocument.create({
        data: {
          companyId: IDS.companyA,
          machineId: IDS.machineId,
          documentTypeId: sensitiveType.id,
          documentId: sensitiveDoc,
        },
      });
      const { report } = await startedReport3('h-f5-' + randomUUID().slice(0, 8));
      const d0 = await prisma.machineHealthReport.findFirst({ where: { id: report.id } });
      // emp3 holds inspection grants but NOT MACHINERY_PURCHASE_DETAILS_VIEW — using
      // sensitive purchase evidence as inspection evidence must be denied
      await expect(
        svc.saveDraft(ACTOR(3), IDS.companyA, report.id, {
          expectedVersion: req(d0).version,
          answers: [
            { itemKey: 'engine_oil_level', answer: 'PASS', photoDocumentIds: [sensitiveDoc] },
          ] as never,
        }),
      ).rejects.toThrow(/sensitive|access|denied/i);
    },
  );

  run('REPRO: report serialization never exposes storage keys or download links', async () => {
    const doc = await makeDocument({ scopeType: 'COMPANY', status: 'AVAILABLE' });
    const { report } = await startedReport3('h-f5-' + randomUUID().slice(0, 8));
    const d0 = await prisma.machineHealthReport.findFirst({ where: { id: report.id } });
    const fullAnswers = draftAnswersAll() as {
      itemKey: string;
      answer: string;
      photoDocumentIds?: string[];
    }[];
    req(fullAnswers[0]).photoDocumentIds = [doc];
    await svc.saveDraft(ACTOR(3), IDS.companyA, report.id, {
      expectedVersion: req(d0).version,
      answers: fullAnswers as never,
    });
    const d1 = await prisma.machineHealthReport.findFirst({ where: { id: report.id } });
    await svc.submitReport(ACTOR(3), IDS.companyA, report.id, {
      expectedVersion: req(d1).version,
      declarationText: 'truthful inspection declaration',
    });
    const read = (await svc.getReport(ACTOR(1), IDS.companyA, report.id)) as Record<
      string,
      unknown
    >;
    const serialized = JSON.stringify(read);
    expect(serialized).not.toContain('storageKey');
    expect(serialized).not.toContain('mib-hard-');
    expect(serialized).not.toMatch(/downloadUrl|download_url|signedUrl/i);
  });
});

// ---------------------------------------------------------------------------
// F7 — competency evidence is verified, never inferred
// ---------------------------------------------------------------------------

describe('F7 — competency backed by verified evidence or explicit gap', () => {
  async function seedCompetencyItem(): Promise<{ taskId: string }> {
    return startedReport3('h-f7-' + randomUUID().slice(0, 8));
  }

  async function seedCompetencyItem8(): Promise<{ taskId: string }> {
    const created = (await svc.createTask(ACTOR(1), IDS.companyA, {
      machineId: IDS.machineId,
      purpose: 'PERIODIC',
      assignmentMode: 'DEPARTMENT',
      assignedDepartmentId: IDS.deptSafetyA,
      idempotencyKey: 'h-f7e8-' + randomUUID().slice(0, 8),
    })) as { task: { id: string; version: number } };
    await svc.claimTask(ACTOR(8), IDS.companyA, created.task.id, {
      expectedVersion: created.task.version,
    });
    await svc.startTask(ACTOR(8), IDS.companyA, created.task.id, {
      expectedVersion: created.task.version + 1,
    });
    return { taskId: created.task.id };
  }

  run(
    'REPRO: PASS on a competency-required item without verified evidence cannot submit as verified',
    async () => {
      const { taskId } = await seedCompetencyItem8();
      const report = await prisma.machineHealthReport.findFirst({ where: { taskId } });
      // emp8 has NO verified TRADE_CERTIFICATE/OPERATOR_LICENSE — PASS verdicts on
      // competency-pinned items must not be accepted as verified assessments
      const d0 = await prisma.machineHealthReport.findFirst({ where: { id: req(report).id } });
      await svc.saveDraft(ACTOR(8), IDS.companyA, req(report).id, {
        expectedVersion: req(d0).version,
        answers: draftAnswersAll(),
      });
      const d1 = await prisma.machineHealthReport.findFirst({ where: { id: req(report).id } });
      const outcome = await svc
        .submitReport(ACTOR(8), IDS.companyA, req(report).id, {
          expectedVersion: req(d1).version,
          declarationText: 'truthful inspection declaration',
        })
        .then(
          (r) => ({ ok: true as const, result: r }),
          (e: unknown) => ({
            ok: false as const,
            error: e instanceof Error ? e.message : String(e),
          }),
        );
      if (outcome.ok) {
        // if submission is allowed, the snapshot must record UNVERIFIED/missing competency —
        // never fabricated success nor silence
        const revision = await prisma.machineHealthReportRevision.findFirst({
          where: { reportId: req(report).id, revision: 1 },
        });
        const snap = JSON.stringify(req(revision).inspectorCompetencySnapshot);
        expect(snap).toMatch(/UNVERIFIED|MISSING|GAP/);
        expect(snap).not.toMatch(/"verificationStatus":"VERIFIED"/);
      } else {
        // or it is an explicit configuration-gap style refusal — not a generic 500
        expect(outcome.error).toMatch(/competenc|qualification|evidence|gap/i);
      }
    },
  );

  run(
    'verified evidence plus a reviewed applicability satisfies the competency requirement',
    async () => {
      const certDoc = await makeDocument({ scopeType: 'COMPANY', status: 'AVAILABLE' });
      const empDoc = await prisma.employeeDocument.create({
        data: {
          companyId: IDS.companyA,
          employeeId: emp(3),
          documentId: certDoc,
          documentType: 'TRADE_CERTIFICATE',
          title: 'Inspector training certificate',
          verificationStatus: 'VERIFIED',
          verifiedByPrincipalId: pid(1),
          verifiedAt: new Date(),
          expiryDate: new Date(Date.now() + 365 * 24 * 3600 * 1000),
        },
      });
      await approveApplicability(prisma, {
        companyId: IDS.companyA,
        employeeId: emp(3),
        competency: 'TRAINED_INSPECTOR',
        employeeDocumentId: empDoc.id,
        submittedByPrincipalId: pid(1),
        reviewedByPrincipalId: pid(2),
      });
      const { taskId } = await seedCompetencyItem();
      const report = await prisma.machineHealthReport.findFirst({ where: { taskId } });
      const d0 = await prisma.machineHealthReport.findFirst({ where: { id: req(report).id } });
      await svc.saveDraft(ACTOR(3), IDS.companyA, req(report).id, {
        expectedVersion: req(d0).version,
        answers: draftAnswersAll(),
      });
      const d1 = await prisma.machineHealthReport.findFirst({ where: { id: req(report).id } });
      await svc.submitReport(ACTOR(3), IDS.companyA, req(report).id, {
        expectedVersion: req(d1).version,
        declarationText: 'truthful inspection declaration',
      });
      const revision = await prisma.machineHealthReportRevision.findFirst({
        where: { reportId: req(report).id, revision: 1 },
      });
      expect(JSON.stringify(req(revision).inspectorCompetencySnapshot)).toMatch(/VERIFIED/);
    },
  );

  run(
    'a verified certificate WITHOUT a reviewed applicability never satisfies competency',
    async () => {
      // emp8 receives a genuinely VERIFIED, unexpired trade certificate — but
      // no applicability record is ever created. The corrected model must
      // still evaluate UNVERIFIED: applicability is never inferred from the
      // document type alone.
      const certDoc = await makeDocument({ scopeType: 'COMPANY', status: 'AVAILABLE' });
      await prisma.employeeDocument.create({
        data: {
          companyId: IDS.companyA,
          employeeId: emp(8),
          documentId: certDoc,
          documentType: 'TRADE_CERTIFICATE',
          title: 'Unapplied certificate',
          verificationStatus: 'VERIFIED',
          verifiedByPrincipalId: pid(1),
          verifiedAt: new Date(),
          expiryDate: new Date(Date.now() + 365 * 24 * 3600 * 1000),
        },
      });
      const { taskId } = await seedCompetencyItem8();
      const report = await prisma.machineHealthReport.findFirst({ where: { taskId } });
      const d0 = await prisma.machineHealthReport.findFirst({ where: { id: req(report).id } });
      await svc.saveDraft(ACTOR(8), IDS.companyA, req(report).id, {
        expectedVersion: req(d0).version,
        answers: draftAnswersAll(),
      });
      const d1 = await prisma.machineHealthReport.findFirst({ where: { id: req(report).id } });
      await svc.submitReport(ACTOR(8), IDS.companyA, req(report).id, {
        expectedVersion: req(d1).version,
        declarationText: 'truthful inspection declaration',
      });
      const revision = await prisma.machineHealthReportRevision.findFirst({
        where: { reportId: req(report).id, revision: 1 },
      });
      const snap = JSON.stringify(req(revision).inspectorCompetencySnapshot);
      expect(snap).not.toMatch(/"verificationStatus":"VERIFIED"/);
      expect(snap).toMatch(/UNVERIFIED/);
    },
  );

  run('REPRO: expired evidence does not verify competency', async () => {
    const certDoc = await makeDocument({ scopeType: 'COMPANY', status: 'AVAILABLE' });
    await prisma.employeeDocument.create({
      data: {
        companyId: IDS.companyA,
        employeeId: emp(8),
        documentId: certDoc,
        documentType: 'TRADE_CERTIFICATE',
        title: 'Expired certificate',
        verificationStatus: 'VERIFIED',
        verifiedByPrincipalId: pid(1),
        verifiedAt: new Date(),
        expiryDate: new Date(Date.now() - 24 * 3600 * 1000),
      },
    });
    const { taskId } = await seedCompetencyItem8();
    const report = await prisma.machineHealthReport.findFirst({ where: { taskId } });
    const d0 = await prisma.machineHealthReport.findFirst({ where: { id: req(report).id } });
    await svc.saveDraft(ACTOR(8), IDS.companyA, req(report).id, {
      expectedVersion: req(d0).version,
      answers: draftAnswersAll(),
    });
    const d1 = await prisma.machineHealthReport.findFirst({ where: { id: req(report).id } });
    const outcome = await svc
      .submitReport(ACTOR(8), IDS.companyA, req(report).id, {
        expectedVersion: req(d1).version,
        declarationText: 'truthful inspection declaration',
      })
      .then(
        (r) => ({ ok: true as const, result: r }),
        (e: unknown) => ({ ok: false as const, error: e instanceof Error ? e.message : String(e) }),
      );
    if (outcome.ok) {
      const revision = await prisma.machineHealthReportRevision.findFirst({
        where: { reportId: req(report).id, revision: 1 },
      });
      const snap = JSON.stringify(req(revision).inspectorCompetencySnapshot);
      // expired evidence is EXPIRED/MISSING — never VERIFIED
      expect(snap).toMatch(/EXPIRED|MISSING|UNVERIFIED|GAP/);
    } else {
      expect(outcome.error).toMatch(/competenc|qualification|evidence|expired|gap/i);
    }
  });

  run('critical damage reporting is never blocked by missing competency evidence', async () => {
    const damage = await svc.createDamageReport(ACTOR(3), IDS.companyA, IDS.machineId, {
      severity: 'CRITICAL',
      description: 'Brake failure observed at pedal',
      idempotencyKey: 'h-f7-dmg-' + randomUUID().slice(0, 8),
    });
    expect(damage.damageReport.id).toBeTruthy();
    const hold = await prisma.machineSafetyHold.findFirst({
      where: { companyId: IDS.companyA, machineId: IDS.machineId, status: 'ACTIVE' },
    });
    expect(hold).toBeTruthy();
  });
});
