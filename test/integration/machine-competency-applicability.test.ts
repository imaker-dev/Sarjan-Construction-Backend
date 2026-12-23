import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PrismaClient, Prisma } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { OperationAssignmentService } from '../../src/modules/operation/assignment.js';
import { MachineHealthService } from '../../src/modules/machinery/health/service.js';
import { MachineInspectionService } from '../../src/modules/machinery/inspection/service.js';
import { MachineCompetencyService } from '../../src/modules/machinery/competency-service.js';
import { resolveTestDbUrl } from './test-db-url.js';
import type { ActorContext } from '../../src/modules/organization/types.js';
import type { ScopeTarget } from '../../src/modules/access-control/service.js';
import type { ChecklistItem } from '../../src/modules/machinery/health/types.js';
import { approveApplicability } from './helpers/competency-applicability.js';

// Machine-competency applicability — real-PostgreSQL verification of the
// corrected model: competency is proven ONLY through explicit reviewed
// applicability records binding employee + competency + machine scope +
// backing verified document. A generic verified certificate satisfies
// nothing on its own; unsupported mappings stay UNVERIFIED and block
// competency-dependent acceptance, while FAIL verdicts and critical-damage
// reporting remain open. Historical snapshots are never rewritten.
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
const ACTOR = (n: number): ActorContext => ({ actorId: pid(n), actorType: 'USER' });

// principals: 1 admin · 2 reviewer · 3 inspector · 4 second inspector ·
// 7 independent reviewer with category-configure authority
let prisma: PrismaClient;
let pool: pg.Pool;
let opSvc: OperationAssignmentService;
let health: MachineHealthService;
let svc: MachineInspectionService;
let compSvc: MachineCompetencyService;
let grants: GrantMap;
const empIds = new Map<number, string>();
const emp = (n: number): string => req(empIds.get(n));

const IDS = {
  companyA: '',
  projectA: '',
  siteA: '',
  deptMachA: '',
  deptSafetyA: '',
  categoryId: '',
  categoryOtherId: '',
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

async function makeVerifiedDocument(
  employeeId: string,
  docType: string,
  opts: { expired?: boolean; verificationStatus?: string } = {},
): Promise<string> {
  const doc = await prisma.document.create({
    data: {
      companyId: IDS.companyA,
      storageKey: `mca-${docType.toLowerCase()}-${Math.random().toString(36).slice(2, 10)}`,
      originalFileName: 'qualification.pdf',
      status: 'AVAILABLE',
      scopeType: 'COMPANY',
      uploadedByPrincipalId: pid(1),
    },
  });
  const empDoc = await prisma.employeeDocument.create({
    data: {
      companyId: IDS.companyA,
      employeeId,
      documentId: doc.id,
      documentType: docType as never,
      title: `${docType} qualification`,
      verificationStatus: (opts.verificationStatus ?? 'VERIFIED') as never,
      verifiedByPrincipalId: pid(1),
      verifiedAt: new Date(),
      expiryDate: opts.expired
        ? new Date(Date.now() - 24 * 3600 * 1000)
        : new Date(Date.now() + 365 * 24 * 3600 * 1000),
    },
  });
  return empDoc.id;
}

async function seedBase() {
  const companyA = await prisma.company.create({
    data: { code: 'MCA-A', name: 'Competency Test A' },
  });
  IDS.companyA = companyA.id;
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

  const { MACHINERY_OPERATION_BUNDLE_CURRENT } =
    await import('../../src/modules/setup/machinery-bundle.js');
  const mkDept = async (code: string, category: 'MACHINERY' | 'SAFETY') => {
    const dept = await prisma.department.create({
      data: {
        companyId: companyA.id,
        scopeType: 'SITE',
        siteId: IDS.siteA,
        code,
        name: code,
        status: 'ACTIVE',
        category,
      },
    });
    if (category === 'MACHINERY') {
      await prisma.departmentOperation.createMany({
        data: MACHINERY_OPERATION_BUNDLE_CURRENT.map((operationKey) => ({
          companyId: companyA.id,
          departmentId: dept.id,
          operationKey,
        })),
      });
    }
    return dept;
  };
  IDS.deptMachA = (await mkDept('MCA-MCH-A1', 'MACHINERY')).id;
  IDS.deptSafetyA = (await mkDept('MCA-SAF-A1', 'SAFETY')).id;

  for (const n of [1, 2, 3, 4, 5, 6, 7]) {
    await prisma.principal.create({
      data: {
        id: pid(n),
        type: 'USER',
        status: 'ACTIVE',
        loginId: `mca-user-${n}@test.local`,
        loginIdType: 'EMAIL',
        passwordHash: 'x-test-hash',
      },
    });
  }
  for (const n of [1, 2, 3, 4, 5, 6, 7]) {
    const e = await prisma.employee.create({
      data: {
        companyId: companyA.id,
        principalId: pid(n),
        employeeCode: `EMP-MCA-${n}`,
        displayName: `MCA User ${n}`,
      },
    });
    empIds.set(n, e.id);
  }
  const member = (empId: string, deptId: string) =>
    prisma.departmentMembership.create({
      data: { companyId: companyA.id, employeeId: empId, departmentId: deptId, isPrimary: true },
    });
  await member(emp(1), IDS.deptMachA);
  await member(emp(2), IDS.deptMachA);
  await member(emp(3), IDS.deptSafetyA);
  await member(emp(4), IDS.deptSafetyA);
  await member(emp(5), IDS.deptSafetyA); // reserved: NEVER receives any applicability
  await member(emp(6), IDS.deptSafetyA); // reserved: single-applicability history test only
  await member(emp(7), IDS.deptMachA);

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
  grant(3, [`MACHINERY_MACHINE_READ@${IDS.siteA}`]);
  grant(4, [`MACHINERY_MACHINE_READ@${IDS.siteA}`]);
  grant(5, [`MACHINERY_MACHINE_READ@${IDS.siteA}`]);
  grant(6, [`MACHINERY_MACHINE_READ@${IDS.siteA}`]);
  grant(7, [
    'MACHINERY_MACHINE_READ',
    'MACHINERY_MACHINE_MANAGE',
    'MACHINERY_MACHINE_REVIEW',
    'MACHINERY_CATEGORY_CONFIGURE',
  ]);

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
  const categoryOther = await prisma.machineryCategory.create({
    data: {
      companyId: companyA.id,
      key: 'LIFTING',
      name: 'Lifting',
      descriptor: {},
      reviewPolicy: {},
      status: 'PUBLISHED',
    },
  });
  IDS.categoryOtherId = categoryOther.id;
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
      manufacturer: 'Caterpillar',
      model: '320D',
      subcategory: 'excavator',
      idempotencyKey: 'seed-mca-mach-1',
      idempotencyFingerprint: ''.padEnd(64, 'f'),
      status: 'REGISTERED',
      registerState: 'ACTIVE_ENTRY',
    },
  });
  IDS.machineId = machine.id;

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
  compSvc = new MachineCompetencyService(prisma, authorizer);

  const tpl = await health.createTemplate(ACTOR(1), IDS.companyA, {
    key: 'earthmoving_periodic_mca',
    name: 'Earthmoving periodic (competency test)',
    purpose: 'PERIODIC',
    scopeLevel: 'CATEGORY',
    categoryId: IDS.categoryId,
    items: [
      citem('engine_oil_level', { severity: 'MAJOR' }),
      citem('brake_test', { severity: 'CRITICAL', holdEffect: 'ON_FAIL' }),
    ],
  });
  await health.publishTemplate(ACTOR(1), IDS.companyA, tpl.id, { expectedVersion: 1 });

  // Inspection operation grants for the two safety inspectors + machinery review.
  for (const op of [
    'MACHINERY_INSPECTION_CONDUCT',
    'MACHINERY_INSPECTION_SUBMIT',
    'MACHINERY_DEFECT_REPORT',
  ]) {
    await opSvc.assignEmployeeOperation(ACTOR(1), IDS.companyA, emp(3), op, IDS.deptMachA);
    await opSvc.assignEmployeeOperation(ACTOR(1), IDS.companyA, emp(4), op, IDS.deptMachA);
    await opSvc.assignEmployeeOperation(ACTOR(1), IDS.companyA, emp(5), op, IDS.deptMachA);
    await opSvc.assignEmployeeOperation(ACTOR(1), IDS.companyA, emp(6), op, IDS.deptMachA);
  }
  for (const op of ['MACHINERY_INSPECTION_REVIEW', 'MACHINERY_INSPECTION_APPROVE']) {
    await opSvc.assignEmployeeOperation(ACTOR(1), IDS.companyA, emp(7), op, IDS.deptMachA);
  }
});

afterAll(async () => {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- skip mode leaves these unassigned
  if (prisma) await prisma.$disconnect();
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- skip mode leaves these unassigned
  if (pool) await pool.end();
});

// ---------------------------------------------------------------------------
// helpers — drive an inspection to SUBMITTED with the given inspector/answers
// ---------------------------------------------------------------------------

async function startReportForInspector(
  inspectorN: 3 | 4 | 5 | 6,
  tag: string,
): Promise<{ reportId: string; version: number }> {
  const created = (await svc.createTask(ACTOR(1), IDS.companyA, {
    machineId: IDS.machineId,
    purpose: 'PERIODIC',
    assignmentMode: 'DEPARTMENT',
    assignedDepartmentId: IDS.deptSafetyA,
    idempotencyKey: `mca-${tag}-${Math.random().toString(36).slice(2, 10)}`,
  })) as { task: { id: string; version: number } };
  await svc.claimTask(ACTOR(inspectorN), IDS.companyA, created.task.id, {
    expectedVersion: created.task.version,
  });
  await svc.startTask(ACTOR(inspectorN), IDS.companyA, created.task.id, {
    expectedVersion: created.task.version + 1,
  });
  const report = await prisma.machineHealthReport.findFirst({
    where: { taskId: created.task.id },
  });
  return { reportId: req(report).id, version: req(report).version };
}

const PASS_ANSWERS: { itemKey: string; answer: 'PASS' | 'FAIL' }[] = [
  { itemKey: 'engine_oil_level', answer: 'PASS' as const },
  { itemKey: 'brake_test', answer: 'PASS' as const },
];

async function submitReport(
  inspectorN: 3 | 4 | 5 | 6,
  reportId: string,
  answers: { itemKey: string; answer: 'PASS' | 'FAIL' }[] = PASS_ANSWERS,
): Promise<void> {
  const d0 = await prisma.machineHealthReport.findFirst({ where: { id: reportId } });
  await svc.saveDraft(ACTOR(inspectorN), IDS.companyA, reportId, {
    expectedVersion: req(d0).version,
    answers: answers as never,
  });
  const d1 = await prisma.machineHealthReport.findFirst({ where: { id: reportId } });
  await svc.submitReport(ACTOR(inspectorN), IDS.companyA, reportId, {
    expectedVersion: req(d1).version,
    declarationText: 'truthful inspection declaration',
  });
}

async function acceptanceOutcome(reportId: string) {
  const fresh = await prisma.machineHealthReport.findFirst({ where: { id: reportId } });
  return svc
    .reviewReport(ACTOR(7), IDS.companyA, reportId, {
      revision: req(fresh).currentRevision,
      decision: 'ACCEPTED',
      notes: 'reviewed thoroughly',
    })
    .then(
      (r) => ({ ok: true as const, result: r }),
      (e: unknown) => ({
        ok: false as const,
        error: e instanceof Error ? e.message : String(e),
        code: (e as { code?: string }).code ?? '',
      }),
    );
}

const MACHINE_CTX = {
  categoryId: '',
  machineTypeKey: 'excavator',
  manufacturer: 'Caterpillar',
  model: '320D',
};

describe('applicability lifecycle — propose/review/revoke', () => {
  run('propose then independent approval yields VERIFIED evaluation', async () => {
    MACHINE_CTX.categoryId = IDS.categoryId;
    const empDocId = await makeVerifiedDocument(emp(3), 'TRADE_CERTIFICATE');
    const proposed = await compSvc.proposeApplicability(ACTOR(1), IDS.companyA, {
      employeeId: emp(3),
      competency: 'TRAINED_INSPECTOR',
      employeeDocumentId: empDocId,
      validFrom: new Date(Date.now() - 24 * 3600 * 1000).toISOString(),
    });
    expect(proposed.status).toBe('PENDING_REVIEW');
    // before review: nothing is verified
    const before = await compSvc.evaluate(IDS.companyA, emp(3), 'TRAINED_INSPECTOR', MACHINE_CTX);
    expect(before.status).toBe('UNVERIFIED');
    const reviewed = await compSvc.reviewApplicability(ACTOR(7), IDS.companyA, proposed.id, {
      decision: 'APPROVED',
      reason: 'training certificate verified against the issuing registry',
      expectedVersion: proposed.version,
    });
    expect(req(reviewed).status).toBe('APPROVED');
    const after = await compSvc.evaluate(IDS.companyA, emp(3), 'TRAINED_INSPECTOR', MACHINE_CTX);
    expect(after.status).toBe('VERIFIED');
    expect(after.applicabilityId).toBe(proposed.id);
  });

  run('the submitter can never review their own proposal', async () => {
    const empDocId = await makeVerifiedDocument(emp(4), 'TRADE_CERTIFICATE');
    const proposed = await compSvc.proposeApplicability(ACTOR(1), IDS.companyA, {
      employeeId: emp(4),
      competency: 'TRAINED_INSPECTOR',
      employeeDocumentId: empDocId,
      validFrom: new Date().toISOString(),
    });
    await expect(
      compSvc.reviewApplicability(ACTOR(1), IDS.companyA, proposed.id, {
        decision: 'APPROVED',
        reason: 'self-review attempt must fail closed always',
        expectedVersion: proposed.version,
      }),
    ).rejects.toThrow(/submitter can never review/);
  });

  run('the subject employee can never review their own applicability', async () => {
    const empDocId = await makeVerifiedDocument(emp(2), 'TRADE_CERTIFICATE');
    const proposed = await compSvc.proposeApplicability(ACTOR(1), IDS.companyA, {
      employeeId: emp(2),
      competency: 'TRAINED_INSPECTOR',
      employeeDocumentId: empDocId,
      validFrom: new Date().toISOString(),
    });
    // actor 2 IS the subject employee's principal — and holds no review perm
    // anyway; either way this must fail. Grant the permission to isolate the
    // separation-of-duties rule.
    req(grants.get(pid(2))).add('MACHINERY_CATEGORY_CONFIGURE');
    await expect(
      compSvc.reviewApplicability(ACTOR(2), IDS.companyA, proposed.id, {
        decision: 'APPROVED',
        reason: 'subject self-review attempt must fail closed',
        expectedVersion: proposed.version,
      }),
    ).rejects.toThrow(/subject employee can never review/);
  });

  run('approval is refused while the backing document is not VERIFIED', async () => {
    const empDocId = await makeVerifiedDocument(emp(4), 'TRADE_CERTIFICATE', {
      verificationStatus: 'PENDING',
    });
    const proposed = await compSvc.proposeApplicability(ACTOR(1), IDS.companyA, {
      employeeId: emp(4),
      competency: 'COMPETENT_PERSON',
      employeeDocumentId: empDocId,
      validFrom: new Date().toISOString(),
    });
    await expect(
      compSvc.reviewApplicability(ACTOR(7), IDS.companyA, proposed.id, {
        decision: 'APPROVED',
        reason: 'the backing document is still pending verification',
        expectedVersion: proposed.version,
      }),
    ).rejects.toThrow(/not VERIFIED/);
  });

  run('revocation ends verification; stale version conflicts fail closed', async () => {
    const empDocId = await makeVerifiedDocument(emp(3), 'TRADE_CERTIFICATE');
    const appId = await approveApplicability(prisma, {
      companyId: IDS.companyA,
      employeeId: emp(3),
      competency: 'MACHINE_SUPERVISOR',
      employeeDocumentId: empDocId,
      submittedByPrincipalId: pid(1),
      reviewedByPrincipalId: pid(7),
    });
    const row = await prisma.machineCompetencyApplicability.findFirst({ where: { id: appId } });
    await compSvc.revokeApplicability(ACTOR(1), IDS.companyA, appId, {
      reason: 'authorization withdrawn after retraining requirement identified',
      expectedVersion: req(row).version,
    });
    const post = await compSvc.evaluate(IDS.companyA, emp(3), 'MACHINE_SUPERVISOR', MACHINE_CTX);
    expect(post.status).toBe('REVOKED');
    await expect(
      compSvc.revokeApplicability(ACTOR(1), IDS.companyA, appId, {
        reason: 'stale-version double revocation attempt number',
        expectedVersion: req(row).version,
      }),
    ).rejects.toThrow();
  });

  run('an identical binding cannot be duplicated while open', async () => {
    const empDocId = await makeVerifiedDocument(emp(4), 'OPERATOR_LICENSE');
    await compSvc.proposeApplicability(ACTOR(1), IDS.companyA, {
      employeeId: emp(4),
      competency: 'OPERATOR',
      employeeDocumentId: empDocId,
      validFrom: new Date().toISOString(),
    });
    await expect(
      compSvc.proposeApplicability(ACTOR(1), IDS.companyA, {
        employeeId: emp(4),
        competency: 'OPERATOR',
        employeeDocumentId: empDocId,
        validFrom: new Date().toISOString(),
      }),
    ).rejects.toThrow(/identical applicability/);
  });
});

describe('evaluation semantics — no invented equivalences', () => {
  run('an unrelated verified certificate satisfies NOTHING without an applicability', async () => {
    // emp4 holds a verified certificate but no applicability for COMPETENT_PERSON
    await makeVerifiedDocument(emp(4), 'TRADE_CERTIFICATE');
    const evaluation = await compSvc.evaluate(
      IDS.companyA,
      emp(4),
      'COMPETENT_PERSON',
      MACHINE_CTX,
    );
    expect(evaluation.status).toBe('UNVERIFIED');
    expect(evaluation.reason).toMatch(/never inferred/);
  });

  run('a generic certificate approved for one level never satisfies higher levels', async () => {
    // emp4 IS applicability-approved for TRAINED_INSPECTOR — but the generic
    // certificate must never thereby satisfy COMPETENT_PERSON or
    // MANUFACTURER_TECHNICIAN: those need their own reviewed applicability.
    const empDocId = await makeVerifiedDocument(emp(4), 'TRADE_CERTIFICATE');
    await approveApplicability(prisma, {
      companyId: IDS.companyA,
      employeeId: emp(4),
      competency: 'TRAINED_INSPECTOR',
      employeeDocumentId: empDocId,
      submittedByPrincipalId: pid(1),
      reviewedByPrincipalId: pid(7),
    });
    for (const higher of ['COMPETENT_PERSON', 'MANUFACTURER_TECHNICIAN'] as const) {
      const evaluation = await compSvc.evaluate(IDS.companyA, emp(4), higher, MACHINE_CTX);
      expect(evaluation.status).toBe('UNVERIFIED');
    }
    const own = await compSvc.evaluate(IDS.companyA, emp(4), 'TRAINED_INSPECTOR', MACHINE_CTX);
    expect(own.status).toBe('VERIFIED');
  });

  run('category-scoped applicability never crosses to another category', async () => {
    const empDocId = await makeVerifiedDocument(emp(3), 'TRADE_CERTIFICATE');
    await approveApplicability(prisma, {
      companyId: IDS.companyA,
      employeeId: emp(3),
      competency: 'COMPETENT_PERSON',
      employeeDocumentId: empDocId,
      categoryId: IDS.categoryOtherId, // LIFTING only — not earthmoving
      submittedByPrincipalId: pid(1),
      reviewedByPrincipalId: pid(7),
    });
    const wrongCategory = await compSvc.evaluate(
      IDS.companyA,
      emp(3),
      'COMPETENT_PERSON',
      MACHINE_CTX, // earthmoving machine
    );
    expect(wrongCategory.status).toBe('UNVERIFIED');
    const rightCategory = await compSvc.evaluate(IDS.companyA, emp(3), 'COMPETENT_PERSON', {
      ...MACHINE_CTX,
      categoryId: IDS.categoryOtherId,
    });
    expect(rightCategory.status).toBe('VERIFIED');
  });

  run('manufacturer-scoped applicability never crosses manufacturers', async () => {
    const empDocId = await makeVerifiedDocument(emp(3), 'TRADE_CERTIFICATE');
    await approveApplicability(prisma, {
      companyId: IDS.companyA,
      employeeId: emp(3),
      competency: 'MANUFACTURER_TECHNICIAN',
      employeeDocumentId: empDocId,
      manufacturerKey: 'CATERPILLAR',
      submittedByPrincipalId: pid(1),
      reviewedByPrincipalId: pid(7),
    });
    const right = await compSvc.evaluate(
      IDS.companyA,
      emp(3),
      'MANUFACTURER_TECHNICIAN',
      MACHINE_CTX, // Caterpillar 320D
    );
    expect(right.status).toBe('VERIFIED');
    const wrong = await compSvc.evaluate(IDS.companyA, emp(3), 'MANUFACTURER_TECHNICIAN', {
      ...MACHINE_CTX,
      manufacturer: 'Komatsu',
    });
    expect(wrong.status).toBe('UNVERIFIED');
    // a machine lacking the constrained attribute can never match
    const missing = await compSvc.evaluate(IDS.companyA, emp(3), 'MANUFACTURER_TECHNICIAN', {
      ...MACHINE_CTX,
      manufacturer: null,
    });
    expect(missing.status).toBe('UNVERIFIED');
  });

  run('expired validity period evaluates EXPIRED, never VERIFIED', async () => {
    const empDocId = await makeVerifiedDocument(emp(4), 'TRADE_CERTIFICATE');
    await approveApplicability(prisma, {
      companyId: IDS.companyA,
      employeeId: emp(4),
      competency: 'MACHINE_SUPERVISOR',
      employeeDocumentId: empDocId,
      submittedByPrincipalId: pid(1),
      reviewedByPrincipalId: pid(7),
      validFrom: new Date(Date.now() - 400 * 24 * 3600 * 1000),
      validUntil: new Date(Date.now() - 24 * 3600 * 1000), // lapsed
    });
    const evaluation = await compSvc.evaluate(
      IDS.companyA,
      emp(4),
      'MACHINE_SUPERVISOR',
      MACHINE_CTX,
    );
    expect(evaluation.status).toBe('EXPIRED');
  });

  run(
    'an expired backing document invalidates even a valid applicability at use time',
    async () => {
      const empDocId = await makeVerifiedDocument(emp(3), 'TRADE_CERTIFICATE', { expired: true });
      // Direct insert bypassing the service approval gate — simulates a document
      // that expired AFTER approval. The evaluation re-checks the document.
      await prisma.machineCompetencyApplicability.create({
        data: {
          companyId: IDS.companyA,
          employeeId: emp(3),
          competency: 'COMPETENT_PERSON_EXTERNAL',
          employeeDocumentId: empDocId,
          status: 'APPROVED',
          submittedByPrincipalId: pid(1),
          reviewedByPrincipalId: pid(7),
          reviewedAt: new Date(),
          evaluationOutcome: 'APPROVED',
          evaluationReason: 'approved while the document was still valid',
          validFrom: new Date(Date.now() - 30 * 24 * 3600 * 1000),
          validUntil: new Date(Date.now() + 365 * 24 * 3600 * 1000),
        },
      });
      const evaluation = await compSvc.evaluate(
        IDS.companyA,
        emp(3),
        'COMPETENT_PERSON_EXTERNAL',
        MACHINE_CTX,
      );
      expect(evaluation.status).toBe('UNVERIFIED');
      expect(evaluation.reason).toMatch(/backing qualification document/);
    },
  );

  run('correct approved applicable evidence succeeds across every dimension', async () => {
    const empDocId = await makeVerifiedDocument(emp(3), 'TRADE_CERTIFICATE');
    await approveApplicability(prisma, {
      companyId: IDS.companyA,
      employeeId: emp(3),
      competency: 'MANUFACTURER_TECHNICIAN',
      employeeDocumentId: empDocId,
      categoryId: IDS.categoryId,
      machineTypeKey: 'excavator',
      manufacturerKey: 'CATERPILLAR',
      modelKey: '320D',
      submittedByPrincipalId: pid(1),
      reviewedByPrincipalId: pid(7),
    });
    const evaluation = await compSvc.evaluate(
      IDS.companyA,
      emp(3),
      'MANUFACTURER_TECHNICIAN',
      MACHINE_CTX,
    );
    expect(evaluation.status).toBe('VERIFIED');
    expect(evaluation.applicabilityId).toBeTruthy();
    expect(evaluation.verifiedByPrincipalId).toBe(pid(7));
  });
});

describe('acceptance gate — built from the pinned checklist and actual authors', () => {
  run('PASS verdicts without applicability block acceptance as a configuration gap', async () => {
    const { reportId } = await startReportForInspector(5, 'gate-missing');
    await submitReport(5, reportId);
    const outcome = await acceptanceOutcome(reportId);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toMatch(/COMPETENCY_EVIDENCE_MISSING|configuration gap/);
    }
    // the report never transitioned — it remains SUBMITTED, awaiting either
    // corrected evidence or a RETURN decision
    const report = await prisma.machineHealthReport.findFirst({ where: { id: reportId } });
    expect(req(report).status).toBe('SUBMITTED');
  });

  run('with a reviewed applicability the same acceptance succeeds', async () => {
    const empDocId = await makeVerifiedDocument(emp(3), 'TRADE_CERTIFICATE');
    await approveApplicability(prisma, {
      companyId: IDS.companyA,
      employeeId: emp(3),
      competency: 'TRAINED_INSPECTOR',
      employeeDocumentId: empDocId,
      submittedByPrincipalId: pid(1),
      reviewedByPrincipalId: pid(7),
    });
    const { reportId } = await startReportForInspector(3, 'gate-satisfied');
    await submitReport(3, reportId);
    const outcome = await acceptanceOutcome(reportId);
    expect(outcome.ok).toBe(true);
    const report = await prisma.machineHealthReport.findFirst({ where: { id: reportId } });
    expect(req(report).status).toBe('ACCEPTED');
  });

  run(
    'FAIL verdicts are never gated — danger reporting stays open regardless of qualifications',
    async () => {
      // emp4 has NO TRAINED_INSPECTOR applicability covering pass verdicts — but
      // FAIL verdicts must be acceptable: the gate exempts them deliberately.
      const { reportId } = await startReportForInspector(5, 'gate-fail-exempt');
      await submitReport(5, reportId, [
        { itemKey: 'engine_oil_level', answer: 'FAIL' },
        { itemKey: 'brake_test', answer: 'FAIL' },
      ]);
      const outcome = await acceptanceOutcome(reportId);
      expect(outcome.ok).toBe(true);
      const report = await prisma.machineHealthReport.findFirst({ where: { id: reportId } });
      expect(req(report).status).toBe('ACCEPTED');
      // the critical protective hold exists regardless — defect reporting and
      // automatic protection never depend on specialized qualifications
      const hold = await prisma.machineSafetyHold.findFirst({
        where: { companyId: IDS.companyA, machineId: IDS.machineId, status: 'ACTIVE' },
      });
      expect(hold).toBeTruthy();
    },
  );

  run('a missing or malformed snapshot never allows acceptance', async () => {
    const { reportId } = await startReportForInspector(3, 'gate-malformed');
    await submitReport(3, reportId);
    // Simulate legacy/corrupted data: blank out the snapshot directly in the
    // revision row — acceptance must fail closed, never wave through.
    await prisma.machineHealthReportRevision.updateMany({
      where: { reportId, revision: 1 },
      data: { inspectorCompetencySnapshot: Prisma.DbNull },
    });
    const outcome = await acceptanceOutcome(reportId);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toMatch(/COMPETENCY_EVIDENCE_MISSING|configuration gap/);
    }
  });

  run('historical accepted reports are never rewritten by later revocation', async () => {
    // approve, inspect, accept — then revoke. The ACCEPTED report and its
    // snapshot stay exactly as recorded; revocation governs the future only.
    const empDocId = await makeVerifiedDocument(emp(6), 'TRADE_CERTIFICATE');
    const appId = await approveApplicability(prisma, {
      companyId: IDS.companyA,
      employeeId: emp(6),
      competency: 'TRAINED_INSPECTOR',
      employeeDocumentId: empDocId,
      submittedByPrincipalId: pid(1),
      reviewedByPrincipalId: pid(7),
    });
    const { reportId } = await startReportForInspector(6, 'gate-history');
    await submitReport(6, reportId);
    const accepted = await acceptanceOutcome(reportId);
    expect(accepted.ok).toBe(true);
    const snapshotBefore = JSON.stringify(
      req(await prisma.machineHealthReportRevision.findFirst({ where: { reportId, revision: 1 } }))
        .inspectorCompetencySnapshot,
    );
    expect(snapshotBefore).toMatch(/VERIFIED/);

    const row = await prisma.machineCompetencyApplicability.findFirst({ where: { id: appId } });
    await compSvc.revokeApplicability(ACTOR(1), IDS.companyA, appId, {
      reason: 'post-acceptance authorization withdrawal for test purposes',
      expectedVersion: req(row).version,
    });
    // the accepted report is untouched — status, snapshot, revision intact
    const report = await prisma.machineHealthReport.findFirst({ where: { id: reportId } });
    expect(req(report).status).toBe('ACCEPTED');
    const snapshotAfter = JSON.stringify(
      req(await prisma.machineHealthReportRevision.findFirst({ where: { reportId, revision: 1 } }))
        .inspectorCompetencySnapshot,
    );
    expect(snapshotAfter).toBe(snapshotBefore);
    // but NEW evaluations honestly reflect the revocation
    const post = await compSvc.evaluate(IDS.companyA, emp(6), 'TRAINED_INSPECTOR', MACHINE_CTX);
    expect(post.status).not.toBe('VERIFIED');
  });
});
