import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { OperationAssignmentService } from '../../src/modules/operation/assignment.js';
import { MachineHealthService } from '../../src/modules/machinery/health/service.js';
import { MachineHealthResolution } from '../../src/modules/machinery/health/resolution.js';
import { resolveTestDbUrl } from './test-db-url.js';
import type { ActorContext } from '../../src/modules/organization/types.js';
import type { ScopeTarget } from '../../src/modules/access-control/service.js';
import type { ChecklistItem } from '../../src/modules/machinery/health/types.js';

// Machine Health Phase A real-PostgreSQL verification — disposable target
// only. Covers: cross-department Safety collaboration without fake Machinery
// membership, use-time eligibility re-verification, immutable publication,
// weakening protection, deterministic resolution, import idempotency, and
// sensitive-evidence-safe compliance previews.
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
    return false;
  };
  return {
    assertPermission: async (pid: string, key: string, target: ScopeTarget) => {
      if (!holds(pid, key, target)) {
        throw new Error(`PERMISSION_DENIED ${key}`);
      }
    },
    hasPermission: async (pid: string, key: string, target: ScopeTarget) => holds(pid, key, target),
    assertAnyScopePermission: async () => undefined,
    // mirrors the grant-map semantics for the read-boundary scope resolver:
    // '*' or the bare key = company-wide; key@siteId entries enumerate sites.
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
const ACTOR = (n: number): ActorContext => ({ actorId: pid(n), actorType: 'USER' });

// 1 — company admin (full API perms company-wide)
// 2 — machinery staff at site A (member of machinery dept A)
// 3 — safety staff at site A (member of SAFETY dept at site A — NO machinery membership)
// 4 — PI with leadership over project A (no memberships at all)
// 5 — company B user
// 6 — machinery staff at site A2

let prisma: PrismaClient;
let pool: pg.Pool;
let opSvc: OperationAssignmentService;
let health: MachineHealthService;
let resolution: MachineHealthResolution;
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
  deptMachA2: '',
  deptSafetyA: '',
  deptMachB: '',
  categoryId: '',
  machineId: '',
  docTypeId: '',
};

function item(key: string, over: Partial<ChecklistItem> = {}): ChecklistItem {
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
  const companyA = await prisma.company.create({ data: { code: 'MHA-A', name: 'Health Test A' } });
  IDS.companyA = companyA.id;
  const companyB = await prisma.company.create({ data: { code: 'MHA-B', name: 'Health Test B' } });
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
  const siteA2 = await prisma.site.create({
    data: { companyId: companyA.id, projectId: proj.id, code: 'SA2', name: 'Site A2' },
  });
  IDS.siteA2 = siteA2.id;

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
  IDS.deptMachA = (await mkDept(companyA.id, IDS.siteA, 'MHA-MCH-A1', 'MACHINERY')).id;
  IDS.deptMachA2 = (await mkDept(companyA.id, IDS.siteA2, 'MHA-MCH-A2', 'MACHINERY')).id;
  IDS.deptSafetyA = (await mkDept(companyA.id, IDS.siteA, 'MHA-SAF-A1', 'SAFETY')).id;
  IDS.deptMachB = (await mkDept(companyB.id, IDS.siteB, 'MHA-MCH-B1', 'MACHINERY')).id;

  for (const n of [1, 2, 3, 4, 5, 6, 7]) {
    await prisma.principal.create({
      data: {
        id: pid(n),
        type: 'USER',
        status: 'ACTIVE',
        loginId: `mha-user-${n}@test.local`,
        loginIdType: 'EMAIL',
        passwordHash: 'x-test-hash',
      },
    });
  }
  const mkEmp = async (n: number, cid: string) => {
    const emp = await prisma.employee.create({
      data: {
        companyId: cid,
        principalId: pid(n),
        employeeCode: `EMP-MHA-${n}`,
        displayName: `MHA User ${n}`,
      },
    });
    empIds.set(n, emp.id);
    return emp;
  };
  const e1 = await mkEmp(1, companyA.id);
  const e2 = await mkEmp(2, companyA.id);
  const e3 = await mkEmp(3, companyA.id);
  await mkEmp(4, companyA.id);
  await mkEmp(5, companyB.id);
  const e6 = await mkEmp(6, companyA.id);
  const e7 = await mkEmp(7, companyA.id);
  const member = (empId: string, deptId: string) =>
    prisma.departmentMembership.create({
      data: { companyId: companyA.id, employeeId: empId, departmentId: deptId, isPrimary: true },
    });
  await member(e1.id, IDS.deptMachA);
  await member(e2.id, IDS.deptMachA);
  await member(e3.id, IDS.deptSafetyA); // safety membership — NOT machinery
  await member(e6.id, IDS.deptMachA2);
  await member(e7.id, IDS.deptMachA); // second company admin — independent reviewer
  // PI leadership over project A — no memberships at all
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

  // API permission grants
  grants = new Map();
  const grant = (n: number, keys: string[]) => grants.set(pid(n), new Set(keys));
  grant(1, [
    'MACHINERY_MACHINE_READ',
    'MACHINERY_MACHINE_MANAGE',
    'MACHINERY_CATEGORY_CONFIGURE',
    'MACHINERY_MACHINE_CREATE',
  ]);
  grant(2, [`MACHINERY_MACHINE_READ@${IDS.siteA}`, `MACHINERY_CATEGORY_CONFIGURE@${IDS.siteA}`]);
  grant(3, [`MACHINERY_MACHINE_READ@${IDS.siteA}`]);
  grant(4, []);
  grant(5, ['MACHINERY_MACHINE_READ', 'MACHINERY_CATEGORY_CONFIGURE']);
  grant(6, [`MACHINERY_MACHINE_READ@${IDS.siteA2}`]);
  grant(7, [
    'MACHINERY_MACHINE_READ',
    'MACHINERY_MACHINE_MANAGE',
    'MACHINERY_CATEGORY_CONFIGURE',
    'MACHINERY_MACHINE_CREATE',
  ]);

  // category + machine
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
      idempotencyKey: 'seed-mach-' + Math.random().toString(36).slice(2),
      idempotencyFingerprint: ''.padEnd(64, 'f'),
      status: 'REGISTERED',
      registerState: 'ACTIVE_ENTRY',
    },
  });
  IDS.machineId = machine.id;
  const docType = await prisma.machineryDocumentType.create({
    data: {
      companyId: companyA.id,
      key: 'registration_certificate',
      name: 'Registration Certificate',
      requiresExpiry: true,
      requiresVerification: true,
      sensitive: false,
      status: 'ACTIVE',
    },
  });
  IDS.docTypeId = docType.id;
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
  resolution = new MachineHealthResolution(prisma, authorizer);
});

afterAll(async () => {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- skip mode leaves these unassigned
  if (prisma) await prisma.$disconnect();
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- skip mode leaves these unassigned
  if (pool) await pool.end();
});

describe('machine health phase A — scoped collaboration eligibility', () => {
  run(
    'safety collaborator receives cross-department grant without machinery membership',
    async () => {
      // admin grants safety staff the library-view operation scoped at machinery dept A
      await opSvc.assignEmployeeOperation(
        ACTOR(1),
        IDS.companyA,
        emp(3),
        'MACHINERY_LIBRARY_VIEW',
        IDS.deptMachA,
      );
      const row = await prisma.employeeOperation.findFirst({
        where: {
          companyId: IDS.companyA,
          employeeId: emp(3),
          operationKey: 'MACHINERY_LIBRARY_VIEW',
          departmentId: IDS.deptMachA,
        },
      });
      expect(row?.eligibilityBasis).toBe('CROSS_DEPT_SITE_MEMBERSHIP');
      // effective at use time
      const effective = await opSvc.getEffectiveOperationsAtDepartment(
        IDS.companyA,
        emp(3),
        IDS.deptMachA,
      );
      expect(effective).toContain('MACHINERY_LIBRARY_VIEW');
    },
  );

  run('grant without any basis is rejected', async () => {
    // user 5 (company B) — no memberships/leadership in company A: can't even exist there.
    // use PI emp but test a dept at site A2 where PI leadership doesn't cover? leadership covers whole project.
    // instead: create a fresh employee with no relationships at all
    const emp = await prisma.employee.create({
      data: { companyId: IDS.companyA, employeeCode: 'EMP-MHA-ORPHAN', displayName: 'Orphan' },
    });
    await expect(
      opSvc.assignEmployeeOperation(
        ACTOR(1),
        IDS.companyA,
        emp.id,
        'MACHINERY_LIBRARY_VIEW',
        IDS.deptMachA,
      ),
    ).rejects.toThrow(/eligibility basis|no eligibility|not a backing department/i);
  });

  run('PI grant records LEADERSHIP_COVERAGE and dies when leadership ends', async () => {
    await opSvc.assignEmployeeOperation(
      ACTOR(1),
      IDS.companyA,
      emp(4),
      'MACHINERY_LIBRARY_VIEW',
      IDS.deptMachA,
    );
    const row = await prisma.employeeOperation.findFirst({
      where: {
        companyId: IDS.companyA,
        employeeId: emp(4),
        operationKey: 'MACHINERY_LIBRARY_VIEW',
        departmentId: IDS.deptMachA,
      },
    });
    expect(row?.eligibilityBasis).toBe('LEADERSHIP_COVERAGE');
    let effective = await opSvc.getEffectiveOperationsAtDepartment(
      IDS.companyA,
      emp(4),
      IDS.deptMachA,
    );
    expect(effective).toContain('MACHINERY_LIBRARY_VIEW');
    // end the leadership — authority must die immediately at use time
    await prisma.roleAssignment.updateMany({
      where: { companyId: IDS.companyA, principalId: pid(4) },
      data: { revokedAt: new Date() },
    });
    effective = await opSvc.getEffectiveOperationsAtDepartment(IDS.companyA, emp(4), IDS.deptMachA);
    expect(effective).not.toContain('MACHINERY_LIBRARY_VIEW');
  });

  run('cross-department authority dies when the safety membership ends', async () => {
    // end the safety membership — the cross-dept grant must go dark
    await prisma.departmentMembership.updateMany({
      where: { companyId: IDS.companyA, employeeId: emp(3), departmentId: IDS.deptSafetyA },
      data: { endedAt: new Date() },
    });
    const effective = await opSvc.getEffectiveOperationsAtDepartment(
      IDS.companyA,
      emp(3),
      IDS.deptMachA,
    );
    expect(effective).not.toContain('MACHINERY_LIBRARY_VIEW');
    // restore for later tests
    await prisma.departmentMembership.updateMany({
      where: { companyId: IDS.companyA, employeeId: emp(3), departmentId: IDS.deptSafetyA },
      data: { endedAt: null },
    });
  });

  run('expiry tightens but never extends authority', async () => {
    await opSvc.assignEmployeeOperation(
      ACTOR(1),
      IDS.companyA,
      emp(3),
      'MACHINERY_CHECKLIST_OVERRIDE_PROPOSE',
      IDS.deptMachA,
      { expiresAt: new Date(Date.now() - 1000) }, // already expired
    );
    const effective = await opSvc.getEffectiveOperationsAtDepartment(
      IDS.companyA,
      emp(3),
      IDS.deptMachA,
    );
    expect(effective).not.toContain('MACHINERY_CHECKLIST_OVERRIDE_PROPOSE');
    // member grant path still works for covered operations through membership —
    // the scoped row simply contributes nothing.
  });

  run('explicit disable wins over everything', async () => {
    await opSvc.revokeEmployeeOperation(
      ACTOR(1),
      IDS.companyA,
      emp(3),
      'MACHINERY_LIBRARY_VIEW',
      IDS.deptMachA,
    );
    const effective = await opSvc.getEffectiveOperationsAtDepartment(
      IDS.companyA,
      emp(3),
      IDS.deptMachA,
    );
    expect(effective).not.toContain('MACHINERY_LIBRARY_VIEW');
    // clean up: hard-delete the disable so later tests are unaffected
    await prisma.employeeOperation.deleteMany({
      where: {
        companyId: IDS.companyA,
        employeeId: emp(3),
        operationKey: 'MACHINERY_LIBRARY_VIEW',
      },
    });
  });

  run('grant to a department where the key is not enabled is rejected', async () => {
    await prisma.departmentOperation.updateMany({
      where: {
        companyId: IDS.companyA,
        departmentId: IDS.deptMachA2,
        operationKey: 'MACHINERY_LIBRARY_VIEW',
      },
      data: { status: 'INACTIVE' },
    });
    await expect(
      opSvc.assignEmployeeOperation(
        ACTOR(1),
        IDS.companyA,
        emp(6),
        'MACHINERY_LIBRARY_VIEW',
        IDS.deptMachA2,
      ),
    ).rejects.toThrow(/enabled.*target department|not a backing department/i);
    await prisma.departmentOperation.updateMany({
      where: {
        companyId: IDS.companyA,
        departmentId: IDS.deptMachA2,
        operationKey: 'MACHINERY_LIBRARY_VIEW',
      },
      data: { status: 'ACTIVE' },
    });
  });
});

describe('machine health phase A — templates, immutability, weakening', () => {
  let templateId = '';
  run('create + publish a category template', async () => {
    const tpl = await health.createTemplate(ACTOR(1), IDS.companyA, {
      key: 'earthmoving_pre_use_test',
      name: 'Earthmoving pre-use (test)',
      purpose: 'PRE_USE',
      scopeLevel: 'CATEGORY',
      categoryId: IDS.categoryId,
      items: [
        item('engine_oil_level', { severity: 'MAJOR' }),
        item('safety_travel_alarm', { severity: 'CRITICAL', holdEffect: 'ON_FAIL' }),
      ],
    });
    templateId = tpl.id;
    expect(tpl.status).toBe('DRAFT');
    const pub = await health.publishTemplate(ACTOR(1), IDS.companyA, templateId, {
      expectedVersion: 1,
    });
    expect(pub.published).toBe(true);
    expect(pub.revision).toBe(1);
  });

  run(
    'published items are immutable — direct item edit on published template rejected',
    async () => {
      await expect(
        health.updateTemplate(ACTOR(1), IDS.companyA, templateId, {
          expectedVersion: 2,
          items: [item('engine_oil_level')],
        }),
      ).rejects.toThrow(/immutable|DRAFT/i);
    },
  );

  run('concurrent publication conflict — exactly one wins', async () => {
    const tpl = await health.createTemplate(ACTOR(1), IDS.companyA, {
      key: 'concurrency_probe',
      name: 'Concurrency probe',
      purpose: 'PRE_USE',
      scopeLevel: 'CATEGORY',
      categoryId: IDS.categoryId,
      items: [item('probe_item')],
    });
    const results = await Promise.allSettled([
      health.publishTemplate(ACTOR(1), IDS.companyA, tpl.id, { expectedVersion: 1 }),
      health.publishTemplate(ACTOR(1), IDS.companyA, tpl.id, { expectedVersion: 1 }),
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    expect(fulfilled.length).toBe(1);
    // retire immediately — a second published CATEGORY PRE_USE template would
    // (correctly) make resolution ambiguous for every later test
    const fresh = await prisma.machineChecklistTemplate.findFirst({ where: { id: tpl.id } });
    await health.retireTemplate(ACTOR(1), IDS.companyA, tpl.id, {
      expectedVersion: fresh?.version ?? 3,
      reason: 'test cleanup — concurrency probe',
    });
  });

  // Weakening flow runs on its own template so the shared template (used by
  // resolution and override tests) keeps its original CRITICAL content.
  let weakeningTplId = '';
  run('weakening detection blocks publication without independent review', async () => {
    const created = await health.createTemplate(ACTOR(1), IDS.companyA, {
      key: 'weakening_probe',
      name: 'Weakening probe',
      purpose: 'PERIODIC',
      scopeLevel: 'CATEGORY',
      categoryId: IDS.categoryId,
      items: [item('wp_critical_item', { severity: 'CRITICAL', holdEffect: 'ON_FAIL' })],
    });
    weakeningTplId = created.id;
    await health.publishTemplate(ACTOR(1), IDS.companyA, weakeningTplId, { expectedVersion: 1 });
    // open revision 2 and weaken the critical item: severity drop + hold removal
    const tpl = await health.getTemplate(ACTOR(1), IDS.companyA, weakeningTplId);
    await health.createRevision(ACTOR(1), IDS.companyA, weakeningTplId, {
      expectedVersion: tpl.version,
    });
    const tplAfterRev = await health.getTemplate(ACTOR(1), IDS.companyA, weakeningTplId);
    await health.updateTemplate(ACTOR(1), IDS.companyA, weakeningTplId, {
      expectedVersion: tplAfterRev.version,
      items: [item('wp_critical_item', { severity: 'MINOR', holdEffect: 'NONE' })], // weakened!
    });
    const tpl2 = await health.getTemplate(ACTOR(1), IDS.companyA, weakeningTplId);
    await expect(
      health.publishTemplate(ACTOR(1), IDS.companyA, weakeningTplId, {
        expectedVersion: tpl2.version,
      }),
    ).rejects.toThrow(/WEAKENING|weakening/);
  });

  run('independent review by non-editor enables publication; self-review prohibited', async () => {
    // editor is actor 1 — actor 1 cannot self-review
    await expect(
      health.recordWeakeningReview(ACTOR(1), IDS.companyA, weakeningTplId, {
        revision: 2,
        notes: 'self review attempt',
      }),
    ).rejects.toThrow(/independent|SELF/i);
    // actor 7 — second company administrator — reviews independently
    await health.recordWeakeningReview(ACTOR(7), IDS.companyA, weakeningTplId, {
      revision: 2,
      notes: 'independent review of severity reduction',
    });
    const tplNow = await health.getTemplate(ACTOR(1), IDS.companyA, weakeningTplId);
    const pub = await health.publishTemplate(ACTOR(1), IDS.companyA, weakeningTplId, {
      expectedVersion: tplNow.version,
    });
    expect(pub.published).toBe(true);
    expect(pub.weakeningDetected).toBe(true);
    // cleanup — retire so the PERIODIC ambiguity probe later stays controlled
    const freshTpl = await health.getTemplate(ACTOR(1), IDS.companyA, weakeningTplId);
    await health.retireTemplate(ACTOR(1), IDS.companyA, weakeningTplId, {
      expectedVersion: freshTpl.version,
      reason: 'test cleanup — weakening probe',
    });
  });

  run('duplicate template key rejected', async () => {
    await expect(
      health.createTemplate(ACTOR(1), IDS.companyA, {
        key: 'earthmoving_pre_use_test',
        name: 'dupe',
        purpose: 'PRE_USE',
        scopeLevel: 'CATEGORY',
        categoryId: IDS.categoryId,
        items: [item('x')],
      }),
    ).rejects.toThrow(/already exists/i);
  });

  run('cross-company isolation — company B sees nothing of company A', async () => {
    const list = await health.listTemplates(ACTOR(5), IDS.companyB, {});
    expect(list.items.length).toBe(0);
  });
});

describe('machine health phase A — resolution determinism', () => {
  run('resolves category template for the machine', async () => {
    const out = await resolution.resolveChecklist(IDS.companyA, IDS.machineId, 'PRE_USE');
    expect(out.status).toBe('RESOLVED');
    const keys = out.items.map((i) => i.item.key);
    expect(keys).toContain('safety_travel_alarm');
    expect(keys).toContain('engine_oil_level');
  });

  run('configuration gap when no published template applies', async () => {
    const out = await resolution.resolveChecklist(IDS.companyA, IDS.machineId, 'PERIODIC');
    expect(out.status).toBe('CONFIGURATION_GAP');
    expect(out.gapReason).toMatch(/no published/i);
  });

  run('ambiguous equal-priority bindings are refused deterministically', async () => {
    // two CATEGORY templates same purpose, same priority → ambiguity
    for (const key of ['ambig_one', 'ambig_two']) {
      const tpl = await health.createTemplate(ACTOR(1), IDS.companyA, {
        key,
        name: key,
        purpose: 'PERIODIC',
        scopeLevel: 'CATEGORY',
        categoryId: IDS.categoryId,
        items: [item(`item_${key}`)],
      });
      await health.publishTemplate(ACTOR(1), IDS.companyA, tpl.id, { expectedVersion: 1 });
    }
    const out = await resolution.resolveChecklist(IDS.companyA, IDS.machineId, 'PERIODIC');
    expect(out.status).toBe('AMBIGUOUS_CONFIGURATION');
    expect(out.ambiguity.length).toBeGreaterThan(0);
    // cleanup — retire both so later tests are unaffected
    for (const key of ['ambig_one', 'ambig_two']) {
      const tpl = await prisma.machineChecklistTemplate.findFirst({
        where: { companyId: IDS.companyA, key },
      });
      if (tpl) {
        const fresh = await prisma.machineChecklistTemplate.findFirst({ where: { id: tpl.id } });
        await health.retireTemplate(ACTOR(1), IDS.companyA, tpl.id, {
          expectedVersion: fresh?.version ?? 2,
          reason: 'test cleanup — ambiguity probe',
        });
      }
    }
  });

  run('missing applicability data produces UNRESOLVED, never silent omission', async () => {
    // machine has null energy type — engine-required item must surface unresolved
    const tpl = await health.createTemplate(ACTOR(1), IDS.companyA, {
      key: 'engine_applicability_probe',
      name: 'engine probe',
      purpose: 'INITIAL_RECEIPT',
      scopeLevel: 'CATEGORY',
      categoryId: IDS.categoryId,
      items: [item('engine_probe_item', { applicability: { engineRequired: true } })],
    });
    await health.publishTemplate(ACTOR(1), IDS.companyA, tpl.id, { expectedVersion: 1 });
    const out = await resolution.resolveChecklist(IDS.companyA, IDS.machineId, 'INITIAL_RECEIPT');
    expect(out.status).toBe('CONFIGURATION_GAP');
    const probe = out.items.find((i) => i.item.key === 'engine_probe_item');
    expect(probe?.applicabilityState).toBe('UNRESOLVED');
  });
});

describe('machine health phase A — library import and document requirements', () => {
  run('library import creates DRAFT templates only, idempotent on retry', async () => {
    const first = await health.importLibrary(ACTOR(1), IDS.companyA, {
      categoryKeys: ['EARTHMOVING'],
      idempotencyKey: 'imp-test-0001',
    });
    expect(first.importedCount).toBeGreaterThan(0);
    for (const r of first.results) {
      const tpl = await prisma.machineChecklistTemplate.findFirst({
        where: { companyId: IDS.companyA, key: r.templateKey.slice(0, 120) },
      });
      if (tpl) expect(tpl.status).toBe('DRAFT');
    }
    const retry = await health.importLibrary(ACTOR(1), IDS.companyA, {
      categoryKeys: ['EARTHMOVING'],
      idempotencyKey: 'imp-test-0001',
    });
    expect(retry.importedCount).toBe(0);
    expect(retry.results.every((r) => r.outcome !== 'IMPORTED')).toBe(true);
  });

  run('imported library content carries provenance and statutory posture', async () => {
    const lib = await health.libraryRead(ACTOR(1), IDS.companyA);
    expect(lib.sources['IN-OSHWC-2026']).toBeDefined();
    expect((lib.sources['IN-BOCW-56'] as { verificationStatus: string }).verificationStatus).toBe(
      'SUPERSEDED',
    );
    // coverage matrix honest: POST_REPAIR is missing everywhere
    const earth = lib.categories.find((c) => c.key === 'EARTHMOVING');
    expect(earth?.purposeCoverage.POST_REPAIR).toMatch(/^missing/);
  });

  run('document requirement create/activate + compliance preview states', async () => {
    const req = await health.createDocumentRequirement(ACTOR(1), IDS.companyA, {
      documentTypeId: IDS.docTypeId,
      categoryId: IDS.categoryId,
      requiredAtStage: 'REGISTRATION',
      verificationRequired: true,
      blocking: false,
    });
    expect(req.status).toBe('DRAFT');
    await health.updateDocumentRequirement(ACTOR(1), IDS.companyA, req.id, {
      expectedVersion: req.version,
      status: 'ACTIVE',
    });
    const preview = await resolution.documentCompliancePreview(
      ACTOR(1),
      IDS.companyA,
      IDS.machineId,
    );
    const entry = preview.requirements.find(
      (r) => r.documentTypeKey === 'registration_certificate',
    );
    expect(entry?.state).toBe('MISSING');
    expect(preview.summary.MISSING).toBeGreaterThanOrEqual(1);
  });

  run('sensitive document identifiers withheld for restricted readers', async () => {
    // make the doc type sensitive and add a machine document link
    await prisma.machineryDocumentType.update({
      where: { id: IDS.docTypeId },
      data: { sensitive: true, sensitiveOperationKey: 'MACHINERY_PURCHASE_DETAILS_VIEW' },
    });
    const doc = await prisma.document.create({
      data: {
        companyId: IDS.companyA,
        originalFileName: 'rc.pdf',
        sizeBytes: 100,
        storageKey: 'test/rc-' + Math.random().toString(36).slice(2),
        sha256: ''.padEnd(64, 'a'),
        status: 'AVAILABLE',
      },
    });
    await prisma.machineDocument.create({
      data: {
        companyId: IDS.companyA,
        machineId: IDS.machineId,
        documentId: doc.id,
        documentTypeId: IDS.docTypeId,
        verificationStatus: 'VERIFIED',
      },
    });
    // actor 2: site-scoped reader without company-wide read — identifiers withheld
    const preview = await resolution.documentCompliancePreview(
      ACTOR(2),
      IDS.companyA,
      IDS.machineId,
    );
    const entry = preview.requirements.find(
      (r) => r.documentTypeKey === 'registration_certificate',
    );
    expect(entry?.state).toBe('VALID');
    expect(entry?.accessRestricted).toBe(true);
    expect(entry?.machineDocumentId).toBeNull();
    // actor 1: company-wide — identifiers visible
    const previewAdmin = await resolution.documentCompliancePreview(
      ACTOR(1),
      IDS.companyA,
      IDS.machineId,
    );
    const entryAdmin = previewAdmin.requirements.find(
      (r) => r.documentTypeKey === 'registration_certificate',
    );
    expect(entryAdmin?.machineDocumentId).not.toBeNull();
  });
});

describe('machine health phase A — overrides', () => {
  run('propose/submit/review lifecycle with critical classification', async () => {
    // safety-travel-alarm is CRITICAL in the published template — removing it is CRITICAL_REVIEW class.
    // actor 2 (machinery member) needs OVERRIDE_PROPOSE — members hold it through the bundle.
    const override = await health.proposeOverride(ACTOR(2), IDS.companyA, {
      machineId: IDS.machineId,
      action: 'REMOVE',
      itemKey: 'safety_travel_alarm',
      reason: 'machine-specific removal for test verification',
    });
    expect(override.criticalityClass).toBe('CRITICAL_REVIEW');
    await health.submitOverride(ACTOR(2), IDS.companyA, override.id, {
      expectedVersion: override.version,
    });
    // self-review prohibited
    await expect(
      health.reviewOverride(ACTOR(2), IDS.companyA, override.id, {
        decision: 'APPROVED',
        expectedVersion: override.version + 1,
      }),
    ).rejects.toThrow(/SELF|own/i);
    // actor 1 (admin member of dept A) reviews — needs CRITICAL_REVIEW op effective at backing dept
    const decided = await health.reviewOverride(ACTOR(1), IDS.companyA, override.id, {
      decision: 'APPROVED',
      notes: 'reviewed for test',
      expectedVersion: override.version + 1,
    });
    expect(decided.decided).toBe(true);
    // approved REMOVE override now applies in resolution
    const out = await resolution.resolveChecklist(IDS.companyA, IDS.machineId, 'PRE_USE');
    const keys = out.items.map((i) => i.item.key);
    expect(keys).not.toContain('safety_travel_alarm');
    expect(out.compositionExplanation.some((e) => e.includes('removed item'))).toBe(true);
    // cleanup: reverse the override effect for other tests by rejecting is impossible now — withdraw manually
    await prisma.machineChecklistOverride.update({
      where: { id: override.id },
      data: { status: 'WITHDRAWN' },
    });
  });
});
