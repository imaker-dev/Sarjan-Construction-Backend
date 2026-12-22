/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any -- Test-harness boundary: prisma JSON columns and error shapes flow through typed-any reads; every behavioral assertion reads the exact field it proves. Src modules remain fully strict. */
/**
 * Machine Health Phase A acceptance-HARDENING regression suite — real
 * PostgreSQL, disposable target only. Each test reproduces a confirmed
 * defect class and proves the fix:
 *
 *   F2  review binding: exact-content invalidation, lifecycle guards,
 *       separation of duties against editor/publisher
 *   F3  weakening paths: site-level classification, ADD-replacement,
 *       first-publication overlay weakening, fail-closed unknown baselines,
 *       baseline-change override staleness
 *   F4  recurrence versioning: baseline-vs-draft comparison, staged edits
 *       never mutating published recurrence, schema validation
 *   F5  deterministic resolution: machine-over-site precedence, supersession,
 *       repeated-resolution identity
 *   F1  read boundaries: sibling-site/other-project/company isolation,
 *       draft privacy, reference browsing, omitted-filter scoping
 *   F7  eligibility attribution: relationship-switching does not carry
 *       grants forward
 */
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

const url = resolveTestDbUrl(process.env.TEST_DATABASE_URL);
const run = url === null ? it.skip : it;

type GrantMap = Map<string, Set<string>>;
function makeAuthorizer(grants: GrantMap) {
  const holds = (pid: string, key: string, target?: ScopeTarget): boolean => {
    // production parity: a company-B user assignments never materialize in company A
    if (
      pid === '00000000-0000-4000-8000-000000000005' &&
      target?.companyId !== undefined &&
      IDS.companyA !== '' &&
      target.companyId === IDS.companyA
    )
      return false;
    const g = grants.get(pid);
    if (g === undefined) return false;
    if (g.has('*')) return true;
    if (g.has(key)) return true;
    if (target?.scopeType === 'SITE') return g.has(`${key}@${target.scopeId}`);
    return false;
  };
  return {
    assertPermission: async (pid: string, key: string, target: ScopeTarget) => {
      if (!holds(pid, key, target)) throw new Error(`PERMISSION_DENIED ${key}`);
    },
    hasPermission: async (pid: string, key: string, target: ScopeTarget) => holds(pid, key, target),
    assertAnyScopePermission: async () => undefined,
    resolveReadableScopes: async (pid: string, key: string, companyId?: string) => {
      if (
        pid === '00000000-0000-4000-8000-000000000005' &&
        companyId !== undefined &&
        IDS.companyA !== '' &&
        companyId === IDS.companyA
      )
        return null;
      const g = grants.get(pid);
      if (g === undefined) return null;
      if (g.has('*') || g.has(key))
        return { companyWide: true, headOfficeIds: [], projectIds: [], siteIds: [] };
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

/** test-fixture unwrapping: rows that must exist by construction — throws loudly otherwise */
const req = <T>(v: T | null | undefined): T => {
  if (v === null || v === undefined) throw new Error('test fixture row missing');
  return v;
};

// actors: 1 company admin, 2 site-A machinery staff, 3 safety staff site A,
// 4 PI project A, 5 company B, 6 site-A2 machinery staff, 7 second admin
let prisma!: PrismaClient;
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
const critical = (key: string) => item(key, { severity: 'CRITICAL', holdEffect: 'ON_FAIL' });

async function seedBase() {
  const companyA = await prisma.company.create({ data: { code: 'MHH-A', name: 'Hardening A' } });
  IDS.companyA = companyA.id;
  const companyB = await prisma.company.create({ data: { code: 'MHH-B', name: 'Hardening B' } });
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
  IDS.siteA = (
    await prisma.site.create({
      data: { companyId: companyA.id, projectId: proj.id, code: 'SA1', name: 'Site A1' },
    })
  ).id;
  IDS.siteA2 = (
    await prisma.site.create({
      data: { companyId: companyA.id, projectId: proj.id, code: 'SA2', name: 'Site A2' },
    })
  ).id;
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
  IDS.siteB = (
    await prisma.site.create({
      data: { companyId: companyB.id, projectId: projB.id, code: 'SB1', name: 'Site B1' },
    })
  ).id;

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
  IDS.deptMachA = (await mkDept(companyA.id, IDS.siteA, 'MHH-MCH-A1', 'MACHINERY')).id;
  IDS.deptMachA2 = (await mkDept(companyA.id, IDS.siteA2, 'MHH-MCH-A2', 'MACHINERY')).id;
  IDS.deptSafetyA = (await mkDept(companyA.id, IDS.siteA, 'MHH-SAF-A1', 'SAFETY')).id;
  IDS.deptMachB = (await mkDept(companyB.id, IDS.siteB, 'MHH-MCH-B1', 'MACHINERY')).id;

  for (const n of [1, 2, 3, 4, 5, 6, 7]) {
    await prisma.principal.create({
      data: {
        id: pid(n),
        type: 'USER',
        status: 'ACTIVE',
        loginId: `mhh-user-${n}@test.local`,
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
        employeeCode: `EMP-MHH-${n}`,
        displayName: `MHH User ${n}`,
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
  const e6 = await mkEmp(6, companyA.id);
  const e7 = await mkEmp(7, companyA.id);
  const member = (empId: string, deptId: string) =>
    prisma.departmentMembership.create({
      data: { companyId: companyA.id, employeeId: empId, departmentId: deptId, isPrimary: true },
    });
  await member(e1.id, IDS.deptMachA);
  await member(e2.id, IDS.deptMachA);
  await member(e3.id, IDS.deptSafetyA);
  await member(e6.id, IDS.deptMachA2);
  await member(e7.id, IDS.deptMachA);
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
    'MACHINERY_CATEGORY_CONFIGURE',
    'MACHINERY_MACHINE_CREATE',
  ]);
  grant(2, [`MACHINERY_MACHINE_READ@${IDS.siteA}`, `MACHINERY_CATEGORY_CONFIGURE@${IDS.siteA}`]);
  grant(3, [`MACHINERY_MACHINE_READ@${IDS.siteA}`]);
  grant(4, []);
  grant(5, ['MACHINERY_MACHINE_READ', 'MACHINERY_CATEGORY_CONFIGURE']);
  grant(6, [`MACHINERY_MACHINE_READ@${IDS.siteA2}`, `MACHINERY_CATEGORY_CONFIGURE@${IDS.siteA2}`]);
  grant(7, [
    'MACHINERY_MACHINE_READ',
    'MACHINERY_MACHINE_MANAGE',
    'MACHINERY_CATEGORY_CONFIGURE',
    'MACHINERY_MACHINE_CREATE',
  ]);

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
  IDS.machineId = (
    await prisma.machine.create({
      data: {
        companyId: companyA.id,
        code: 'EXC-0001',
        departmentId: IDS.deptMachA,
        siteId: IDS.siteA,
        projectId: IDS.projectA,
        categoryId: IDS.categoryId,
        categoryRevision: 1,
        ownershipType: 'COMPANY_OWNED',
        name: 'Excavator 1',
        idempotencyKey: 'seed-mhh-' + Math.random().toString(36).slice(2),
        idempotencyFingerprint: ''.padEnd(64, 'f'),
        status: 'REGISTERED',
        registerState: 'ACTIVE_ENTRY',
      },
    })
  ).id;
}

async function tplVersion(id: string) {
  const t = await prisma.machineChecklistTemplate.findFirst({ where: { id } });
  return t?.version ?? 0;
}

/** helper: create+publish a template in one go. */
async function publishTemplate(
  actor: ActorContext,
  input: Parameters<MachineHealthService['createTemplate']>[2],
): Promise<{ id: string; revision: number }> {
  const created = await health.createTemplate(actor, IDS.companyA, input);
  const v = await tplVersion(created.id);
  const pub = await health.publishTemplate(actor, IDS.companyA, created.id, { expectedVersion: v });
  return { id: created.id, revision: pub.revision };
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

// ---------------------------------------------------------------------------
// F2 — review binding to exact proposed content
// ---------------------------------------------------------------------------
describe('hardening F2 — review binding to exact content', () => {
  let tplId = '';
  run('setup: publish a template with a critical item', async () => {
    const r = await publishTemplate(ACTOR(1), {
      key: 'f2-base',
      name: 'F2 base',
      purpose: 'PRE_USE',
      scopeLevel: 'CATEGORY',
      categoryId: IDS.categoryId,
      items: [critical('brakes'), item('horn')],
    });
    tplId = r.id;
    expect(r.revision).toBe(1);
  });

  run('REGRESSION: review → edit → publish must require a fresh review', async () => {
    // open revision, weaken the critical item
    let v = await tplVersion(tplId);
    await health.createRevision(ACTOR(1), IDS.companyA, tplId, { expectedVersion: v });
    v = await tplVersion(tplId);
    await health.updateTemplate(ACTOR(1), IDS.companyA, tplId, {
      expectedVersion: v,
      items: [item('brakes', { severity: 'MINOR' }), item('horn')],
    });
    // independent reviewer (7) reviews the weakened draft
    await health.recordWeakeningReview(ACTOR(7), IDS.companyA, tplId, {
      revision: 2,
      notes: 'reviewed the weakening carefully',
    });
    // editor changes the draft AGAIN after the review — any relevant edit
    v = await tplVersion(tplId);
    await health.updateTemplate(ACTOR(1), IDS.companyA, tplId, {
      expectedVersion: v,
      items: [item('brakes', { severity: 'MINOR' }), item('horn', { severity: 'ADVISORY' })],
    });
    // publication must NOT honor the stale review
    v = await tplVersion(tplId);
    await expect(
      health.publishTemplate(ACTOR(1), IDS.companyA, tplId, { expectedVersion: v }),
    ).rejects.toThrow(/weakening/i);
  });

  run('fresh review of the exact current content publishes', async () => {
    await health.recordWeakeningReview(ACTOR(7), IDS.companyA, tplId, {
      revision: 2,
      notes: 're-reviewed after the final edit',
    });
    const v = await tplVersion(tplId);
    const pub = await health.publishTemplate(ACTOR(1), IDS.companyA, tplId, { expectedVersion: v });
    expect(pub.published).toBe(true);
    expect(pub.weakeningDetected).toBe(true);
  });

  run('review attempts on published revisions are rejected (lifecycle)', async () => {
    await expect(
      health.recordWeakeningReview(ACTOR(7), IDS.companyA, tplId, {
        revision: 2,
        notes: 'late review attempt',
      }),
    ).rejects.toThrow(/draft|immutable|unpublished/i);
  });

  run(
    'reviewer cannot publish their own reviewed weakening (separation vs publisher)',
    async () => {
      const r = await publishTemplate(ACTOR(1), {
        key: 'f2-sep',
        name: 'F2 sep',
        purpose: 'PRE_USE',
        scopeLevel: 'CATEGORY',
        categoryId: IDS.categoryId,
        items: [critical('steering')],
      });
      let v = await tplVersion(r.id);
      await health.createRevision(ACTOR(1), IDS.companyA, r.id, { expectedVersion: v });
      v = await tplVersion(r.id);
      await health.updateTemplate(ACTOR(1), IDS.companyA, r.id, {
        expectedVersion: v,
        items: [item('steering', { severity: 'ADVISORY' })],
      });
      await health.recordWeakeningReview(ACTOR(7), IDS.companyA, r.id, {
        revision: 2,
        notes: 'reviewed separation case',
      });
      // reviewer 7 holds full admin grants — but publishing their own review is prohibited
      v = await tplVersion(r.id);
      await expect(
        health.publishTemplate(ACTOR(7), IDS.companyA, r.id, { expectedVersion: v }),
      ).rejects.toThrow(/weakening|independent|review/i);
    },
  );

  run('the editor can never review their own weakening', async () => {
    const created = await health.createTemplate(ACTOR(1), IDS.companyA, {
      key: 'f2-self',
      name: 'F2 self',
      purpose: 'PRE_USE',
      scopeLevel: 'CATEGORY',
      categoryId: IDS.categoryId,
      items: [critical('rails')],
    });
    const v0 = await tplVersion(created.id);
    await health.publishTemplate(ACTOR(1), IDS.companyA, created.id, { expectedVersion: v0 });
    let v = await tplVersion(created.id);
    await health.createRevision(ACTOR(1), IDS.companyA, created.id, { expectedVersion: v });
    v = await tplVersion(created.id);
    await health.updateTemplate(ACTOR(1), IDS.companyA, created.id, {
      expectedVersion: v,
      items: [item('rails', { severity: 'MINOR' })],
    });
    await expect(
      health.recordWeakeningReview(ACTOR(1), IDS.companyA, created.id, {
        revision: 2,
        notes: 'self review attempt',
      }),
    ).rejects.toThrow(/SELF_REVIEW|independent/i);
  });
});

// ---------------------------------------------------------------------------
// F3 — weakening paths
// ---------------------------------------------------------------------------
describe('hardening F3 — weakening classification paths', () => {
  run('setup: category template with critical item published', async () => {
    await publishTemplate(ACTOR(1), {
      key: 'f3-cat',
      name: 'F3 category',
      purpose: 'PRE_USE',
      scopeLevel: 'CATEGORY',
      categoryId: IDS.categoryId,
      items: [critical('brakes_f3'), item('lights_f3')],
    });
  });

  run(
    'REGRESSION: site-level REMOVE of a critical item is CRITICAL_REVIEW, not STANDARD',
    async () => {
      const result = await health.proposeOverride(ACTOR(2), IDS.companyA, {
        siteId: IDS.siteA,
        action: 'REMOVE',
        itemKey: 'brakes_f3',
        reason: 'site claims the check is unnecessary',
      });
      expect(result.criticalityClass).toBe('CRITICAL_REVIEW');
    },
  );

  run('site-level MODIFY weakening a critical item is CRITICAL_REVIEW', async () => {
    const result = await health.proposeOverride(ACTOR(2), IDS.companyA, {
      siteId: IDS.siteA,
      action: 'MODIFY',
      itemKey: 'brakes_f3',
      item: item('brakes_f3', { severity: 'ADVISORY', holdEffect: 'NONE' }),
      reason: 'site wants advisory-only brakes',
    });
    expect(result.criticalityClass).toBe('CRITICAL_REVIEW');
  });

  run(
    'FAIL-CLOSED: REMOVE of a key absent from the applicable configuration is rejected',
    async () => {
      await expect(
        health.proposeOverride(ACTOR(2), IDS.companyA, {
          siteId: IDS.siteA,
          action: 'REMOVE',
          itemKey: 'nonexistent_key',
          reason: 'removing a key that does not exist',
        }),
      ).rejects.toThrow(/not present|fail-closed|applicable/i);
    },
  );

  run(
    'REGRESSION: ADD reusing an existing critical key with weaker content is CRITICAL_REVIEW',
    async () => {
      const result = await health.proposeOverride(ACTOR(2), IDS.companyA, {
        machineId: IDS.machineId,
        action: 'ADD',
        itemKey: 'brakes_f3',
        item: item('brakes_f3', { severity: 'MINOR', required: false }),
        reason: 'adds a machine-local weaker brakes check',
      });
      expect(result.criticalityClass).toBe('CRITICAL_REVIEW');
    },
  );

  run('ADD of a genuinely new key is STANDARD', async () => {
    const result = await health.proposeOverride(ACTOR(2), IDS.companyA, {
      machineId: IDS.machineId,
      action: 'ADD',
      itemKey: 'site_specific_new_check',
      item: item('site_specific_new_check'),
      reason: 'genuinely additional machine-specific check',
    });
    expect(result.criticalityClass).toBe('STANDARD');
  });

  run(
    'REGRESSION: first publication of a SITE template weakening inherited critical content is blocked',
    async () => {
      const created = await health.createTemplate(ACTOR(2), IDS.companyA, {
        key: 'f3-site-overlay',
        name: 'F3 site overlay',
        purpose: 'PRE_USE',
        scopeLevel: 'SITE',
        siteId: IDS.siteA,
        categoryId: IDS.categoryId,
        items: [item('brakes_f3', { severity: 'ADVISORY', holdEffect: 'NONE' }), item('lights_f3')],
      });
      const v = await tplVersion(created.id);
      await expect(
        health.publishTemplate(ACTOR(2), IDS.companyA, created.id, { expectedVersion: v }),
      ).rejects.toThrow(/weakening/i);
    },
  );

  run(
    'reviewed first-publication overlay weakening publishes with the finding recorded',
    async () => {
      const tpl = await prisma.machineChecklistTemplate.findFirst({
        where: { companyId: IDS.companyA, key: 'f3-site-overlay' },
      });
      await health.recordWeakeningReview(ACTOR(7), IDS.companyA, req(tpl).id, {
        revision: 0,
        notes: 'reviewed the site overlay weakening',
      });
      const v = await tplVersion(req(tpl).id);
      const pub = await health.publishTemplate(ACTOR(2), IDS.companyA, req(tpl).id, {
        expectedVersion: v,
      });
      expect(pub.published).toBe(true);
      expect(pub.weakeningDetected).toBe(true);
    },
  );

  run(
    'REGRESSION: approved override goes STALE when its baseline template republishes',
    async () => {
      // fresh template + non-critical item → STANDARD override approved
      await publishTemplate(ACTOR(1), {
        key: 'f3-stale-base',
        name: 'F3 stale base',
        purpose: 'PERIODIC',
        scopeLevel: 'CATEGORY',
        categoryId: IDS.categoryId,
        items: [item('grease_points', { required: false, severity: 'MINOR' })],
      });
      const ov = await health.proposeOverride(ACTOR(2), IDS.companyA, {
        machineId: IDS.machineId,
        action: 'MODIFY',
        itemKey: 'grease_points',
        item: item('grease_points', {
          note: 'machine-specific lubricant',
          required: false,
          severity: 'MINOR',
        }),
        reason: 'machine needs a special lubricant note',
      });
      expect(ov.criticalityClass).toBe('STANDARD');
      let v = req(
        await prisma.machineChecklistOverride.findFirst({ where: { id: ov.id } }),
      ).version;
      await health.submitOverride(ACTOR(2), IDS.companyA, ov.id, { expectedVersion: v });
      v = req(await prisma.machineChecklistOverride.findFirst({ where: { id: ov.id } })).version;
      await health.reviewOverride(ACTOR(1), IDS.companyA, ov.id, {
        decision: 'APPROVED',
        expectedVersion: v,
      });
      // resolution applies it
      const before = await resolution.resolveChecklist(IDS.companyA, IDS.machineId, 'PERIODIC');
      expect(before.items.some((i) => i.overriddenBy === ov.id)).toBe(true);
      // baseline republishes (harmless content addition) — override must go STALE
      const tpl = await prisma.machineChecklistTemplate.findFirst({
        where: { companyId: IDS.companyA, key: 'f3-stale-base' },
      });
      let tv = await tplVersion(req(tpl).id);
      await health.createRevision(ACTOR(1), IDS.companyA, req(tpl).id, { expectedVersion: tv });
      tv = await tplVersion(req(tpl).id);
      await health.updateTemplate(ACTOR(1), IDS.companyA, req(tpl).id, {
        expectedVersion: tv,
        items: [
          item('grease_points', { required: false, severity: 'MINOR' }),
          item('extra_check', { required: false, severity: 'MINOR' }),
        ],
      });
      tv = await tplVersion(req(tpl).id);
      await health.publishTemplate(ACTOR(1), IDS.companyA, req(tpl).id, { expectedVersion: tv });
      const after = await prisma.machineChecklistOverride.findFirst({ where: { id: ov.id } });
      expect(after?.status).toBe('STALE');
      // and resolution no longer applies it
      const resolved = await resolution.resolveChecklist(IDS.companyA, IDS.machineId, 'PERIODIC');
      expect(resolved.items.some((i) => i.overriddenBy === ov.id)).toBe(false);
    },
  );
});
// ---------------------------------------------------------------------------
// F4 — recurrence versioning
// ---------------------------------------------------------------------------
describe('hardening F4 — recurrence versioning', () => {
  let tplId = '';
  run('setup: publish template with a recurrence', async () => {
    const r = await publishTemplate(ACTOR(1), {
      key: 'f4-rec',
      name: 'F4 recurrence',
      purpose: 'PERIODIC',
      scopeLevel: 'CATEGORY',
      categoryId: IDS.categoryId,
      recurrenceJson: { intervalHours: 250, triggers: ['ENGINE_HOURS'] },
      items: [item('oil_level')],
    });
    tplId = r.id;
    const tpl = await prisma.machineChecklistTemplate.findFirst({ where: { id: tplId } });
    expect((tpl?.recurrenceJson as any)?.intervalHours).toBe(250);
  });

  run('draft recurrence edits never mutate the published recurrence', async () => {
    let v = await tplVersion(tplId);
    await health.createRevision(ACTOR(1), IDS.companyA, tplId, { expectedVersion: v });
    v = await tplVersion(tplId);
    await health.updateTemplate(ACTOR(1), IDS.companyA, tplId, {
      expectedVersion: v,
      recurrenceJson: { intervalHours: 500, triggers: ['ENGINE_HOURS'] },
    });
    const tpl = await prisma.machineChecklistTemplate.findFirst({ where: { id: tplId } });
    expect((tpl?.recurrenceJson as any)?.intervalHours).toBe(250); // published untouched
  });

  run(
    'REGRESSION: interval extension is detected baseline-vs-draft and blocked without review',
    async () => {
      const v = await tplVersion(tplId);
      await expect(
        health.publishTemplate(ACTOR(1), IDS.companyA, tplId, { expectedVersion: v }),
      ).rejects.toThrow(/weakening/i);
      const draft = await prisma.machineChecklistTemplateVersion.findFirst({
        where: { templateId: tplId, revision: 2 },
      });
      const summary = draft?.weakeningSummaryJson as any[];
      expect(summary.some((f) => f.kind === 'INTERVAL_EXTENDED')).toBe(true);
    },
  );

  run('reviewed interval extension publishes atomically with the new recurrence', async () => {
    await health.recordWeakeningReview(ACTOR(7), IDS.companyA, tplId, {
      revision: 2,
      notes: '500h justified by duty cycle analysis',
    });
    const v = await tplVersion(tplId);
    await health.publishTemplate(ACTOR(1), IDS.companyA, tplId, { expectedVersion: v });
    const tpl = await prisma.machineChecklistTemplate.findFirst({ where: { id: tplId } });
    expect((tpl?.recurrenceJson as any)?.intervalHours).toBe(500);
  });

  run('recurrence cleared to null is weakening', async () => {
    let v = await tplVersion(tplId);
    await health.createRevision(ACTOR(1), IDS.companyA, tplId, { expectedVersion: v });
    v = await tplVersion(tplId);
    await health.updateTemplate(ACTOR(1), IDS.companyA, tplId, {
      expectedVersion: v,
      recurrenceJson: null,
    });
    v = await tplVersion(tplId);
    await expect(
      health.publishTemplate(ACTOR(1), IDS.companyA, tplId, { expectedVersion: v }),
    ).rejects.toThrow(/weakening/i);
    const draft = await prisma.machineChecklistTemplateVersion.findFirst({
      where: { templateId: tplId, revision: 3 },
    });
    expect(
      (draft?.weakeningSummaryJson as any[]).some((f) => f.kind === 'RECURRENCE_CLEARED'),
    ).toBe(true);
  });

  run('trigger removal is weakening', async () => {
    let v = await tplVersion(tplId);
    await health.updateTemplate(ACTOR(1), IDS.companyA, tplId, {
      expectedVersion: v,
      recurrenceJson: { intervalHours: 500 },
    });
    v = await tplVersion(tplId);
    await expect(
      health.publishTemplate(ACTOR(1), IDS.companyA, tplId, { expectedVersion: v }),
    ).rejects.toThrow(/weakening/i);
    const draft = await prisma.machineChecklistTemplateVersion.findFirst({
      where: { templateId: tplId, revision: 3 },
    });
    expect((draft?.weakeningSummaryJson as any[]).some((f) => f.kind === 'TRIGGER_REMOVED')).toBe(
      true,
    );
  });

  run('invalid recurrence shapes are rejected at the edge', async () => {
    const v = await tplVersion(tplId);
    await expect(
      health.updateTemplate(ACTOR(1), IDS.companyA, tplId, {
        expectedVersion: v,
        recurrenceJson: { intervalDays: -5 },
      }),
    ).rejects.toThrow(/recurrence|interval/i);
    await expect(
      health.updateTemplate(ACTOR(1), IDS.companyA, tplId, {
        expectedVersion: v,
        recurrenceJson: { intervalDays: 30, intervalHours: 250 },
      }),
    ).rejects.toThrow(/contradictory|recurrence/i);
  });
});

// ---------------------------------------------------------------------------
// F5 — deterministic resolution
// ---------------------------------------------------------------------------
describe('hardening F5 — deterministic resolution', () => {
  run('setup: category template for resolution tests', async () => {
    await publishTemplate(ACTOR(1), {
      key: 'f5-det',
      name: 'F5 deterministic',
      purpose: 'INITIAL_RECEIPT',
      scopeLevel: 'CATEGORY',
      categoryId: IDS.categoryId,
      items: [item('serial_check')],
    });
  });

  run(
    'machine-scope override outranks site-scope for the same key, deterministically',
    async () => {
      const site = await health.proposeOverride(ACTOR(2), IDS.companyA, {
        siteId: IDS.siteA,
        action: 'MODIFY',
        itemKey: 'serial_check',
        item: item('serial_check', { note: 'site-variant' }),
        reason: 'site-level modification of the check',
      });
      let v = req(
        await prisma.machineChecklistOverride.findFirst({ where: { id: site.id } }),
      ).version;
      await health.submitOverride(ACTOR(2), IDS.companyA, site.id, { expectedVersion: v });
      v = req(await prisma.machineChecklistOverride.findFirst({ where: { id: site.id } })).version;
      await health.reviewOverride(ACTOR(1), IDS.companyA, site.id, {
        decision: 'APPROVED',
        expectedVersion: v,
      });
      const machine = await health.proposeOverride(ACTOR(2), IDS.companyA, {
        machineId: IDS.machineId,
        action: 'MODIFY',
        itemKey: 'serial_check',
        item: item('serial_check', { note: 'machine-variant' }),
        reason: 'machine-level modification of the check',
      });
      v = req(
        await prisma.machineChecklistOverride.findFirst({ where: { id: machine.id } }),
      ).version;
      await health.submitOverride(ACTOR(2), IDS.companyA, machine.id, { expectedVersion: v });
      v = req(
        await prisma.machineChecklistOverride.findFirst({ where: { id: machine.id } }),
      ).version;
      await health.reviewOverride(ACTOR(1), IDS.companyA, machine.id, {
        decision: 'APPROVED',
        expectedVersion: v,
      });

      const resolved = await resolution.resolveChecklist(
        IDS.companyA,
        IDS.machineId,
        'INITIAL_RECEIPT',
      );
      const serial = resolved.items.find((i) => i.item.key === 'serial_check');
      expect(serial?.item.note).toBe('machine-variant');
      expect(serial?.overriddenBy).toBe(machine.id);
    },
  );

  run('repeated resolution of identical inputs is byte-identical', async () => {
    const a = await resolution.resolveChecklist(IDS.companyA, IDS.machineId, 'INITIAL_RECEIPT');
    const b = await resolution.resolveChecklist(IDS.companyA, IDS.machineId, 'INITIAL_RECEIPT');
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  run('conflicting same-scope approvals are superseded — only the latest applies', async () => {
    const first = await health.proposeOverride(ACTOR(2), IDS.companyA, {
      machineId: IDS.machineId,
      action: 'ADD',
      itemKey: 'f5_extra',
      item: item('f5_extra', { note: 'first-version' }),
      reason: 'first conflicting addition',
    });
    let v = req(
      await prisma.machineChecklistOverride.findFirst({ where: { id: first.id } }),
    ).version;
    await health.submitOverride(ACTOR(2), IDS.companyA, first.id, { expectedVersion: v });
    v = req(await prisma.machineChecklistOverride.findFirst({ where: { id: first.id } })).version;
    await health.reviewOverride(ACTOR(1), IDS.companyA, first.id, {
      decision: 'APPROVED',
      expectedVersion: v,
    });

    const second = await health.proposeOverride(ACTOR(2), IDS.companyA, {
      machineId: IDS.machineId,
      action: 'ADD',
      itemKey: 'f5_extra',
      item: item('f5_extra', { note: 'second-version' }),
      reason: 'second conflicting addition',
    });
    v = req(await prisma.machineChecklistOverride.findFirst({ where: { id: second.id } })).version;
    await health.submitOverride(ACTOR(2), IDS.companyA, second.id, { expectedVersion: v });
    v = req(await prisma.machineChecklistOverride.findFirst({ where: { id: second.id } })).version;
    await health.reviewOverride(ACTOR(1), IDS.companyA, second.id, {
      decision: 'APPROVED',
      expectedVersion: v,
    });

    const firstRow = await prisma.machineChecklistOverride.findFirst({ where: { id: first.id } });
    expect(firstRow?.status).toBe('SUPERSEDED');
    expect(firstRow?.supersedesId).toBe(second.id);
    const resolved = await resolution.resolveChecklist(
      IDS.companyA,
      IDS.machineId,
      'INITIAL_RECEIPT',
    );
    const extra = resolved.items.find((i) => i.item.key === 'f5_extra');
    expect(extra?.item.note).toBe('second-version');
  });
});

// ---------------------------------------------------------------------------
// F1 — resource-specific read boundaries
// ---------------------------------------------------------------------------
describe('hardening F1 — resource-specific read boundaries', () => {
  let siteATemplateId = '';
  let companyDraftId = '';
  let publishedRefId = '';
  run(
    'setup: site-A draft template, company-scope draft, published category reference',
    async () => {
      const siteTpl = await health.createTemplate(ACTOR(2), IDS.companyA, {
        key: 'f1-site-draft',
        name: 'F1 site A draft',
        purpose: 'PRE_USE',
        scopeLevel: 'SITE',
        siteId: IDS.siteA,
        items: [item('site_a_private')],
      });
      siteATemplateId = siteTpl.id;
      const companyDraft = await health.createTemplate(ACTOR(1), IDS.companyA, {
        key: 'f1-company-draft',
        name: 'F1 company draft',
        purpose: 'PRE_USE',
        scopeLevel: 'CATEGORY',
        categoryId: IDS.categoryId,
        items: [item('company_secret_draft')],
      });
      companyDraftId = companyDraft.id;
      const ref = await publishTemplate(ACTOR(1), {
        key: 'f1-ref',
        name: 'F1 published reference',
        purpose: 'PRE_USE',
        scopeLevel: 'CATEGORY',
        categoryId: IDS.categoryId,
        items: [item('published_reference_item')],
      });
      publishedRefId = ref.id;
    },
  );

  run('sibling-site user cannot list or read site-A private configuration', async () => {
    const list = await health.listTemplates(ACTOR(6), IDS.companyA, {});
    const keys = list.items.map((t) => t.key);
    expect(keys).not.toContain('f1-site-draft');
    expect(keys).not.toContain('f1-company-draft');
    // published reference IS browsable
    expect(keys).toContain('f1-ref');
    // detail read of the sibling-site template: not disclosed
    await expect(health.getTemplate(ACTOR(6), IDS.companyA, siteATemplateId)).rejects.toThrow();
    await expect(health.getTemplate(ACTOR(6), IDS.companyA, companyDraftId)).rejects.toThrow();
  });

  run('version reads authorize the owning resource', async () => {
    await expect(
      health.getTemplateVersion(ACTOR(6), IDS.companyA, siteATemplateId, 0),
    ).rejects.toThrow();
    const version = await health.getTemplateVersion(ACTOR(6), IDS.companyA, publishedRefId, 1);
    expect(version.revision).toBe(1);
  });

  run(
    'client filters narrow but never grant: sibling-site filter returns empty, not rows',
    async () => {
      const filtered = await health.listTemplates(ACTOR(6), IDS.companyA, { siteId: IDS.siteA });
      expect(filtered.items.length).toBe(0);
      const own = await health.listTemplates(ACTOR(2), IDS.companyA, { siteId: IDS.siteA });
      expect(own.items.some((t) => t.key === 'f1-site-draft')).toBe(true);
    },
  );

  run('company-wide admin still sees everything', async () => {
    const list = await health.listTemplates(ACTOR(1), IDS.companyA, {});
    const keys = list.items.map((t) => t.key);
    expect(keys).toContain('f1-site-draft');
    expect(keys).toContain('f1-company-draft');
  });

  run('other company sees nothing across the tenant boundary', async () => {
    await expect(health.listTemplates(ACTOR(5), IDS.companyA, {})).rejects.toThrow();
  });

  run('override lists are scoped: sibling-site overrides invisible', async () => {
    const ov = await health.proposeOverride(ACTOR(2), IDS.companyA, {
      siteId: IDS.siteA,
      action: 'ADD',
      itemKey: 'boundary_test_item',
      item: item('boundary_test_item'),
      reason: 'read boundary probe addition',
    });
    const siblingList = await health.listOverrides(ACTOR(6), IDS.companyA, {});
    expect(siblingList.items.some((o) => o.id === ov.id)).toBe(false);
    await expect(health.getOverride(ACTOR(6), IDS.companyA, ov.id)).rejects.toThrow();
    const ownList = await health.listOverrides(ACTOR(2), IDS.companyA, {});
    expect(ownList.items.some((o) => o.id === ov.id)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// F7 — eligibility attribution
// ---------------------------------------------------------------------------
describe('hardening F7 — eligibility relationship attribution', () => {
  run('cross-department grant records the concrete source relationship', async () => {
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
    expect(row?.eligibilitySourceId).toBe(IDS.deptSafetyA);
  });

  run(
    'REGRESSION: switching to a different same-site membership does NOT carry the grant forward',
    async () => {
      await prisma.departmentMembership.updateMany({
        where: { companyId: IDS.companyA, employeeId: emp(3), departmentId: IDS.deptSafetyA },
        data: { endedAt: new Date(Date.now() - 1000) },
      });
      const otherDept = await prisma.department.create({
        data: {
          companyId: IDS.companyA,
          scopeType: 'SITE',
          siteId: IDS.siteA,
          code: 'MHH-OPS-A1',
          name: 'Ops A1',
          status: 'ACTIVE',
          category: 'SAFETY',
        },
      });
      await prisma.departmentMembership.create({
        data: {
          companyId: IDS.companyA,
          employeeId: emp(3),
          departmentId: otherDept.id,
          isPrimary: true,
        },
      });
      const effective = await opSvc.getEffectiveOperationsAtDepartment(
        IDS.companyA,
        emp(3),
        IDS.deptMachA,
      );
      expect(effective).not.toContain('MACHINERY_LIBRARY_VIEW');
    },
  );

  run('restoring the SAME relationship restores the grant', async () => {
    await prisma.departmentMembership.create({
      data: {
        companyId: IDS.companyA,
        employeeId: emp(3),
        departmentId: IDS.deptSafetyA,
        isPrimary: false,
      },
    });
    const effective = await opSvc.getEffectiveOperationsAtDepartment(
      IDS.companyA,
      emp(3),
      IDS.deptMachA,
    );
    expect(effective).toContain('MACHINERY_LIBRARY_VIEW');
  });

  run('source department deactivation kills the grant even with live membership rows', async () => {
    await prisma.department.update({
      where: { id: IDS.deptSafetyA },
      data: { status: 'INACTIVE' },
    });
    const effective = await opSvc.getEffectiveOperationsAtDepartment(
      IDS.companyA,
      emp(3),
      IDS.deptMachA,
    );
    expect(effective).not.toContain('MACHINERY_LIBRARY_VIEW');
    await prisma.department.update({ where: { id: IDS.deptSafetyA }, data: { status: 'ACTIVE' } });
  });

  run('PI leadership grant is attributed to the covering project and dies with it', async () => {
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
    expect(row?.eligibilitySourceId).toBe(IDS.projectA);
    await prisma.roleAssignment.updateMany({
      where: { companyId: IDS.companyA, principalId: pid(4), projectId: IDS.projectA },
      data: { revokedAt: new Date() },
    });
    const effective = await opSvc.getEffectiveOperationsAtDepartment(
      IDS.companyA,
      emp(4),
      IDS.deptMachA,
    );
    expect(effective).not.toContain('MACHINERY_LIBRARY_VIEW');
  });
});
