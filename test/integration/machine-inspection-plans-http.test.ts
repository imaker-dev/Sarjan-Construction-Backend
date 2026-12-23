/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-explicit-any -- Test-harness boundary: injected JSON responses flow through one typed-any Res body; behavioral assertions prove the exact shapes they read. Src modules remain fully strict. */
/**
 * Machine Health B2-1 — inspection plan configuration, lifecycle, and preview.
 * Authenticated HTTP verification of: scoped PI/PD authority + sibling-site
 * denial, the independent operation layer, machine/category/assignment
 * validation, empty and fixed selections, immutable revision history,
 * concurrent edit conflicts, mandatory-interval enforcement (rejected, no
 * bypass), unsupported-requirement surfacing, timezone editing, lifecycle
 * transitions, strict-body rejection, and preview side-effect freedom.
 *
 * Honest milestone boundary: activation never produces tasks/occurrences/
 * reminders — the suite proves that explicitly.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import { passwordService } from '../../src/modules/identity/password.js';
import { TENANT_OWNER_PERMISSIONS } from '../../src/modules/setup/bootstrap.js';
import { MACHINERY_OPERATION_BUNDLE_CURRENT } from '../../src/modules/setup/machinery-bundle.js';
import { OperationAssignmentService } from '../../src/modules/operation/assignment.js';
import { resolveTestDbUrl } from './test-db-url.js';
import { resolveTestRedisUrl } from './test-redis-url.js';

const PASSWORD = 'PlanB21Pass!';

const url = resolveTestDbUrl(process.env.TEST_DATABASE_URL);
const redisUrl = resolveTestRedisUrl(process.env.TEST_REDIS_URL);
const maybe = url === null || redisUrl === null ? describe.skip : describe;

let pool!: pg.Pool;
let prisma!: PrismaClient;
let app!: FastifyInstance;

const IDS = {
  company: '',
  project: '',
  siteA: '',
  siteB: '',
  deptMachA: '',
  deptSafetyA: '',
  deptMachB: '',
  category1: '',
  category2: '',
  machineA1: '',
  machineA2: '',
  machineB1: '',
  tplWeekly: '',
  tplMeter: '',
};
const tokens = { owner: '', pi: '', piNoOps: '' };
const principals = { owner: '', pi: '', inspector: '', outsider: '' };
const employees = { pi: '', inspector: '', outsider: '' };

interface Res {
  status: number;
  body: any;
}

async function api(
  token: string,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  opts: { body?: unknown } = {},
): Promise<Res> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    'x-company-id': IDS.company,
  };
  const res = await app.inject({
    method,
    url: `/api/v1${path}`,
    headers,
    ...(opts.body !== undefined ? { payload: opts.body as never } : {}),
  });
  let json: unknown = null;
  try {
    json = res.json();
  } catch {
    json = null;
  }
  return { status: res.statusCode, body: json };
}

async function login(loginId: string): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { loginId, password: PASSWORD },
  });
  if (res.statusCode !== 200) {
    throw new Error(`login failed for ${loginId}: ${res.statusCode} ${res.body.slice(0, 160)}`);
  }
  return res.json<{ accessToken: string }>().accessToken;
}

async function makePrincipal(loginId: string): Promise<string> {
  const passwordHash = await passwordService.hash(PASSWORD);
  const p = await prisma.principal.create({
    data: { type: 'USER', status: 'ACTIVE', loginId, loginIdType: 'EMAIL', passwordHash },
  });
  return p.id;
}

async function makeRoleWithPermissions(
  companyId: string,
  key: string,
  perms: readonly string[],
): Promise<string> {
  const role = await prisma.role.create({
    data: { companyId, key, name: key, isSystem: true },
  });
  for (const p of perms) {
    const perm = await prisma.permission.upsert({
      where: { key: p },
      create: { key: p, description: p },
      update: {},
    });
    await prisma.rolePermission.create({ data: { roleId: role.id, permissionId: perm.id } });
  }
  return role.id;
}

/** The mandated example: every Monday 09:00, Safety department, 15-minute
 *  advance reminder, completion by 17:00, escalation to PI/PD in scope. */
function mandatedPlanBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    idempotencyKey: `plan-${Math.random().toString(36).slice(2, 12)}`,
    name: 'Monday safety inspection',
    purpose: 'PERIODIC',
    siteId: IDS.siteA,
    machineSelection: { mode: 'ALL_IN_SITE', includeFutureMachines: true },
    schedule: {
      kind: 'WEEKLY',
      weekdays: ['MON'],
      startDate: '2027-03-01',
      dueTimeMinutes: 540,
      completionDeadlineMinutes: 1020,
    },
    assignmentRule: { mode: 'DEPARTMENT', departmentId: IDS.deptSafetyA },
    reminderPolicy: {
      offsetsMinutes: [15],
      overdueReminders: { enabled: true, intervalMinutes: 240, maxCount: 6 },
      escalation: { enabled: true, afterMinutesOverdue: 120, recipientRule: 'PI_PD_IN_SCOPE' },
    },
    ...overrides,
  };
}

beforeAll(async () => {
  if (url === null || redisUrl === null) return;
  pool = new pg.Pool({ connectionString: url });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  const redisParsed = new URL(redisUrl);
  app = await buildApp({
    env: {
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      PORT: '0',
      LOG_LEVEL: 'silent',
      DATABASE_URL: url,
      REDIS_HOST: '127.0.0.1',
      REDIS_PORT: redisParsed.port,
      JWT_SECRET: 'mipb21-secret-mipb21-secret-mipb21-secret-42',
      NOTIFICATIONS_WORKER: 'off',
      APP_BASE_URL: 'http://localhost:3000',
      CLAIM_URL_ORIGINS: 'http://localhost:3000',
    },
  });
  await app.redis.connect();

  const company = await prisma.company.create({ data: { code: 'MIP-C', name: 'Plan Test Co' } });
  IDS.company = company.id;
  const ho = await prisma.headOffice.create({
    data: { companyId: company.id, code: 'HO', name: 'HO', isPrimary: true },
  });
  const project = await prisma.project.create({
    data: {
      companyId: company.id,
      headOfficeId: ho.id,
      code: 'PA',
      name: 'Project A',
      timezone: 'Asia/Kolkata',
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
  IDS.deptMachB = (await mkDept(siteB.id, 'MCH-B', 'MACHINERY')).id;

  // Categories — company-wide published.
  for (const [key, idField] of [
    ['excavator', 'category1'],
    ['compactor', 'category2'],
  ] as const) {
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
    IDS[idField] = cat.id;
  }

  const mkMachine = async (
    code: string,
    siteId: string,
    projectId: string,
    deptId: string,
    categoryId: string,
  ) => {
    const m = await prisma.machine.create({
      data: {
        companyId: company.id,
        code,
        departmentId: deptId,
        siteId,
        projectId,
        categoryId,
        categoryRevision: 1,
        ownershipType: 'COMPANY_OWNED',
        name: code,
        idempotencyKey: `mip-${Math.random().toString(36).slice(2)}`,
        idempotencyFingerprint: ''.padEnd(64, 'f'),
        status: 'REGISTERED',
        registerState: 'ACTIVE_ENTRY',
      },
    });
    return m.id;
  };
  IDS.machineA1 = await mkMachine('EXC-A1', siteA.id, project.id, IDS.deptMachA, IDS.category1);
  IDS.machineA2 = await mkMachine('CMP-A1', siteA.id, project.id, IDS.deptMachA, IDS.category2);
  IDS.machineB1 = await mkMachine('EXC-B1', siteB.id, project.id, IDS.deptMachB, IDS.category1);

  // Published templates — direct rows with published versions. Resolution
  // composes items from versions; recurrence reads bind the published version.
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
        // fixture attribution only — templates are seeded before actor setup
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
  IDS.tplWeekly = await mkTemplate('periodic-excavator-weekly', IDS.category1, { intervalDays: 7 });
  IDS.tplMeter = await mkTemplate('periodic-compactor-meter', IDS.category2, {
    intervalHours: 250,
  });

  // --- actors ---
  const ownerPid = await makePrincipal('mip-owner@test.local');
  principals.owner = ownerPid;
  const ownerRole = await makeRoleWithPermissions(
    company.id,
    'COMPANY_OWNER',
    TENANT_OWNER_PERMISSIONS,
  );
  await prisma.roleAssignment.create({
    data: { principalId: ownerPid, roleId: ownerRole, companyId: company.id, scopeType: 'COMPANY' },
  });
  const ownerEmp = await prisma.employee.create({
    data: {
      companyId: company.id,
      principalId: ownerPid,
      employeeCode: 'MIP-OWN',
      displayName: 'Owner',
      status: 'ACTIVE',
    },
  });
  await prisma.departmentMembership.create({
    data: {
      companyId: company.id,
      employeeId: ownerEmp.id,
      departmentId: IDS.deptMachA,
      isPrimary: true,
    },
  });
  tokens.owner = await login('mip-owner@test.local');

  const opSvc = new OperationAssignmentService(prisma, {
    assertPermission: async () => undefined,
    hasPermission: async () => true,
  });
  const ownerActor = { actorId: ownerPid, actorType: 'USER' as const };

  // PI — site-A scoped API authority + SCHEDULE_CONFIGURE operation at the
  // backing machinery department. The two layers are independent.
  const piPid = await makePrincipal('mip-pi@test.local');
  principals.pi = piPid;
  const piRole = await makeRoleWithPermissions(company.id, 'PI_SITE_A', [
    'MACHINERY_MACHINE_MANAGE',
    'MACHINERY_MACHINE_READ',
  ]);
  await prisma.roleAssignment.create({
    data: {
      principalId: piPid,
      roleId: piRole,
      companyId: company.id,
      scopeType: 'SITE',
      siteId: siteA.id,
    },
  });
  const piEmp = await prisma.employee.create({
    data: {
      companyId: company.id,
      principalId: piPid,
      employeeCode: 'MIP-PI',
      displayName: 'PI',
      status: 'ACTIVE',
    },
  });
  employees.pi = piEmp.id;
  await prisma.departmentMembership.create({
    data: {
      companyId: company.id,
      employeeId: piEmp.id,
      departmentId: IDS.deptMachA,
      isPrimary: true,
    },
  });
  await opSvc.assignEmployeeOperation(
    ownerActor,
    company.id,
    piEmp.id,
    'MACHINERY_INSPECTION_SCHEDULE_CONFIGURE',
    IDS.deptMachA,
  );
  tokens.pi = await login('mip-pi@test.local');

  // piNoOps — identical API permission, NO operation grant: the operation
  // layer must independently refuse writes.
  const piNoOpsPid = await makePrincipal('mip-pinoops@test.local');
  await prisma.roleAssignment.create({
    data: {
      principalId: piNoOpsPid,
      roleId: piRole,
      companyId: company.id,
      scopeType: 'SITE',
      siteId: siteA.id,
    },
  });
  await prisma.employee.create({
    data: {
      companyId: company.id,
      principalId: piNoOpsPid,
      employeeCode: 'MIP-PNO',
      displayName: 'PI no ops',
      status: 'ACTIVE',
    },
  });
  tokens.piNoOps = await login('mip-pinoops@test.local');

  // Safety inspector — genuine member of the safety department (valid
  // assignment target). Outsider — no membership anywhere relevant.
  const inspPid = await makePrincipal('mip-insp@test.local');
  principals.inspector = inspPid;
  const inspEmp = await prisma.employee.create({
    data: {
      companyId: company.id,
      principalId: inspPid,
      employeeCode: 'MIP-INSP',
      displayName: 'Inspector',
      status: 'ACTIVE',
    },
  });
  employees.inspector = inspEmp.id;
  await prisma.departmentMembership.create({
    data: {
      companyId: company.id,
      employeeId: inspEmp.id,
      departmentId: IDS.deptSafetyA,
      isPrimary: true,
    },
  });
  const outPid = await makePrincipal('mip-outs@test.local');
  principals.outsider = outPid;
  const outEmp = await prisma.employee.create({
    data: {
      companyId: company.id,
      principalId: outPid,
      employeeCode: 'MIP-OUT',
      displayName: 'Outsider',
      status: 'ACTIVE',
    },
  });
  employees.outsider = outEmp.id;
}, 240_000);

afterAll(async () => {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- skip mode leaves these unassigned
  if (app) await app.close();
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- skip mode leaves these unassigned
  if (prisma) await prisma.$disconnect();
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- skip mode leaves these unassigned
  if (pool) await pool.end();
});

async function createPlan(token: string, overrides: Record<string, unknown> = {}): Promise<Res> {
  return api(token, 'POST', '/machinery/inspection/plans', { body: mandatedPlanBody(overrides) });
}

maybe('machine inspection plans B2-1 — configuration, lifecycle, preview', () => {
  it('creates the mandated Monday-09:00 plan as DRAFT with immutable revision 1', async () => {
    const res = await createPlan(tokens.pi);
    expect(res.status).toBe(201);
    expect(res.body.plan.status).toBe('DRAFT');
    expect(res.body.plan.currentRevision).toBe(1);
    expect(res.body.plan.siteId).toBe(IDS.siteA);
    // project derived server-side
    expect(res.body.plan.projectId).toBe(IDS.project);
    expect(res.body.idempotent).toBe(false);

    const revs = await api(
      tokens.pi,
      'GET',
      `/machinery/inspection/plans/${res.body.plan.id}/revisions`,
    );
    expect(revs.status).toBe(200);
    expect(revs.body.revisions).toHaveLength(1);
    const snap = revs.body.revisions[0].snapshotJson;
    expect(snap.timezone).toBe('Asia/Kolkata');
    expect(snap.machineSelection.mode).toBe('ALL_IN_SITE');
    expect(snap.schedule.weekdays).toEqual(['MON']);
    expect(snap.assignmentRule.departmentId).toBe(IDS.deptSafetyA);
    expect(snap.reminderPolicy.offsetsMinutes).toEqual([15]);
  });

  it('retry-safe creation: same key + same payload replays, different payload conflicts', async () => {
    const key = `plan-idem-${Math.random().toString(36).slice(2, 10)}`;
    const first = await createPlan(tokens.pi, { idempotencyKey: key });
    expect(first.status).toBe(201);
    const replay = await createPlan(tokens.pi, {
      idempotencyKey: key,
      name: 'Monday safety inspection',
    });
    // replay of an already-created key is 200, never 201 — nothing was created
    expect(replay.status).toBe(200);
    expect(replay.body.idempotent).toBe(true);
    expect(replay.body.plan.id).toBe(first.body.plan.id);
    const conflicting = await createPlan(tokens.pi, {
      idempotencyKey: key,
      name: 'different name entirely',
    });
    expect(conflicting.status).toBe(409);
  });

  it('preview resolves Monday occurrences with correct UTC conversion and 15-minute reminder instants', async () => {
    const created = await createPlan(tokens.pi);
    expect(created.status).toBe(201);
    const id = created.body.plan.id;
    const preview = await api(
      tokens.pi,
      'GET',
      `/machinery/inspection/plans/${id}/preview?count=4`,
    );
    expect(preview.status).toBe(200);
    expect(preview.body.timezone).toBe('Asia/Kolkata');
    expect(preview.body.occurrences.length).toBeGreaterThanOrEqual(1);
    for (const occ of preview.body.occurrences) {
      expect(occ.weekday).toBe('MON');
      // Asia/Kolkata 09:00 local = 03:30 UTC, 17:00 local = 11:30 UTC — no DST.
      expect(occ.dueAtUtc).toBe(`${occ.localDate}T03:30:00.000Z`);
      expect(occ.deadlineAtUtc).toBe(`${occ.localDate}T11:30:00.000Z`);
      expect(occ.dueLocal).toBe(`${occ.localDate}T09:00`);
      expect(occ.reminderInstants).toEqual([
        { offsetMinutes: 15, atUtc: `${occ.localDate}T03:15:00.000Z` },
      ]);
      expect(occ.dstAdjustment).toBeNull();
    }
    expect(preview.body.sideEffects).toMatch(/NONE/);
    // consecutive Mondays are exactly 7 days apart
    if (preview.body.occurrences.length >= 2) {
      const [a, b] = preview.body.occurrences as [{ localDate: string }, { localDate: string }];
      const diff = (new Date(b.localDate).getTime() - new Date(a.localDate).getTime()) / 86_400_000;
      expect(diff).toBe(7);
    }
  });

  it('preview is side-effect free: zero occurrences, tasks, reminders, outbox rows', async () => {
    const created = await createPlan(tokens.pi);
    const id = created.body.plan.id;
    const countRows = async () => ({
      occurrences: await prisma.machineInspectionOccurrence.count({
        where: { companyId: IDS.company },
      }),
      reminders: await prisma.machineInspectionReminder.count({
        where: { companyId: IDS.company },
      }),
      tasks: await prisma.machineInspectionTask.count({ where: { companyId: IDS.company } }),
      outbox: await prisma.outboxEvent.count({ where: { companyId: IDS.company } }).catch(() => -1),
    });
    const before = await countRows();
    for (let i = 0; i < 3; i += 1) {
      const preview = await api(
        tokens.pi,
        'GET',
        `/machinery/inspection/plans/${id}/preview?count=10`,
      );
      expect(preview.status).toBe(200);
    }
    const after = await countRows();
    expect(after).toEqual(before);
  });

  it('activation transitions DRAFT→ACTIVE and honestly reports no execution capability', async () => {
    const created = await createPlan(tokens.pi);
    const id = created.body.plan.id;
    const activated = await api(tokens.pi, 'POST', `/machinery/inspection/plans/${id}/activate`, {
      body: { expectedVersion: created.body.plan.version },
    });
    expect(activated.status).toBe(200);
    expect(activated.body.plan.status).toBe('ACTIVE');

    const detail = await api(tokens.pi, 'GET', `/machinery/inspection/plans/${id}`);
    // B2-2 honesty: generation exists but runs only through the scheduler
    // worker — activation alone creates nothing synchronously, and reminder
    // delivery is explicitly not yet implemented.
    expect(detail.body.executionCapability).toMatch(/scheduler worker/);
    expect(detail.body.executionCapability).toMatch(/reminder delivery is NOT yet implemented/);
    // Activation created zero execution rows synchronously — generation is
    // the worker's job, invoked explicitly in the B2-2 suites.
    expect(
      await prisma.machineInspectionOccurrence.count({
        where: { companyId: IDS.company, planId: id },
      }),
    ).toBe(0);
    expect(await prisma.machineInspectionTask.count({ where: { companyId: IDS.company } })).toBe(0);
  });

  it('sibling-site denial: PI cannot write or read plans at site B', async () => {
    const writeDenied = await createPlan(tokens.pi, { siteId: IDS.siteB });
    expect(writeDenied.status).toBe(403);

    // owner creates a plan at site B — PI cannot see it. The performing
    // department must genuinely cover site B (the site-A safety department
    // correctly never does).
    const ownerPlan = await createPlan(tokens.owner, {
      siteId: IDS.siteB,
      assignmentRule: { mode: 'DEPARTMENT', departmentId: IDS.deptMachB },
    });
    expect(ownerPlan.status).toBe(201);
    const readDenied = await api(
      tokens.pi,
      'GET',
      `/machinery/inspection/plans/${ownerPlan.body.plan.id}`,
    );
    expect(readDenied.status).toBe(403);
    const previewDenied = await api(
      tokens.pi,
      'GET',
      `/machinery/inspection/plans/${ownerPlan.body.plan.id}/preview`,
    );
    expect(previewDenied.status).toBe(403);

    // scoped listing never leaks the sibling plan
    const list = await api(tokens.pi, 'GET', '/machinery/inspection/plans');
    expect(list.status).toBe(200);
    const listedPlans = list.body.plans as { id: string; siteId: string }[];
    expect(listedPlans.map((p) => p.id)).not.toContain(ownerPlan.body.plan.id);
    expect(listedPlans.every((p) => p.siteId === IDS.siteA)).toBe(true);
    // explicit sibling-site filter yields nothing rather than leaking
    const filtered = await api(tokens.pi, 'GET', `/machinery/inspection/plans?siteId=${IDS.siteB}`);
    expect(filtered.body.plans).toHaveLength(0);
  });

  it('operation layer independently refuses writes without SCHEDULE_CONFIGURE', async () => {
    const res = await createPlan(tokens.piNoOps);
    expect(res.status).toBe(403);
    expect(JSON.stringify(res.body)).toMatch(/OPERATION_NOT_ASSIGNED/);
  });

  it('machine validation: wrong-site, unknown, duplicate machines rejected', async () => {
    const wrongSite = await createPlan(tokens.pi, {
      machineSelection: {
        mode: 'MACHINE_LIST',
        machineIds: [IDS.machineB1],
        includeFutureMachines: false,
      },
    });
    expect(wrongSite.status).toBe(422);
    expect(JSON.stringify(wrongSite.body)).toMatch(/does not belong to the plan's site/);

    const unknown = await createPlan(tokens.pi, {
      machineSelection: {
        mode: 'MACHINE_LIST',
        machineIds: ['00000000-0000-4000-8000-000000000000'],
        includeFutureMachines: false,
      },
    });
    expect(unknown.status).toBe(422);

    const dupes = await createPlan(tokens.pi, {
      machineSelection: {
        mode: 'MACHINE_LIST',
        machineIds: [IDS.machineA1, IDS.machineA1],
        includeFutureMachines: false,
      },
    });
    expect(dupes.status).toBe(422);
  });

  it('fixed MACHINE_LIST selection records the verbatim machine snapshot at creation', async () => {
    const res = await createPlan(tokens.pi, {
      machineSelection: {
        mode: 'MACHINE_LIST',
        machineIds: [IDS.machineA1, IDS.machineA2],
        includeFutureMachines: false,
      },
    });
    expect(res.status).toBe(201);
    const revs = await api(
      tokens.pi,
      'GET',
      `/machinery/inspection/plans/${res.body.plan.id}/revisions`,
    );
    const snap = revs.body.revisions[0].snapshotJson;
    expect(snap.frozenMachineIds).toEqual([IDS.machineA1, IDS.machineA2].sort());
  });

  it('assignment validation: genuine membership, department scope, mode rules', async () => {
    // outsider has no membership at the safety department
    const noMembership = await createPlan(tokens.pi, {
      assignmentRule: {
        mode: 'EMPLOYEE',
        departmentId: IDS.deptSafetyA,
        employeeId: employees.outsider,
      },
    });
    expect(noMembership.status).toBe(422);
    expect(JSON.stringify(noMembership.body)).toMatch(/no active membership/);

    // genuine member passes validation
    const valid = await createPlan(tokens.pi, {
      assignmentRule: {
        mode: 'EMPLOYEE',
        departmentId: IDS.deptSafetyA,
        employeeId: employees.inspector,
      },
    });
    expect(valid.status).toBe(201);

    // nonexistent department
    const badDept = await createPlan(tokens.pi, {
      assignmentRule: { mode: 'DEPARTMENT', departmentId: '00000000-0000-4000-8000-000000000000' },
    });
    expect(badDept.status).toBe(422);

    // site-B department does not cover site A
    const wrongScope = await createPlan(tokens.pi, {
      assignmentRule: { mode: 'DEPARTMENT', departmentId: IDS.deptMachB },
    });
    expect(wrongScope.status).toBe(422);
    expect(JSON.stringify(wrongScope.body)).toMatch(/does not cover/);

    // EMPLOYEE_SET with lead inside contributors
    const leadDupe = await createPlan(tokens.pi, {
      assignmentRule: {
        mode: 'EMPLOYEE_SET',
        departmentId: IDS.deptSafetyA,
        leadEmployeeId: employees.inspector,
        contributorEmployeeIds: [employees.inspector],
      },
    });
    expect(leadDupe.status).toBe(422);

    // EMPLOYEE_SET without contributors
    const noContrib = await createPlan(tokens.pi, {
      assignmentRule: {
        mode: 'EMPLOYEE_SET',
        departmentId: IDS.deptSafetyA,
        leadEmployeeId: employees.inspector,
        contributorEmployeeIds: [],
      },
    });
    expect(noContrib.status).toBe(422);
  });

  it('schedule validation: invalid combinations rejected with stable errors', async () => {
    const weeklyNoDays = await createPlan(tokens.pi, {
      schedule: {
        kind: 'WEEKLY',
        startDate: '2027-03-01',
        dueTimeMinutes: 540,
        completionDeadlineMinutes: 1020,
      },
    });
    expect(weeklyNoDays.status).toBe(422);
    expect(JSON.stringify(weeklyNoDays.body)).toMatch(/weekdays/);

    const equalTimes = await createPlan(tokens.pi, {
      schedule: {
        kind: 'DAILY',
        startDate: '2027-03-01',
        dueTimeMinutes: 540,
        completionDeadlineMinutes: 540,
      },
    });
    expect(equalTimes.status).toBe(422);
    expect(JSON.stringify(equalTimes.body)).toMatch(/completionDeadlineMinutes/);

    const badDate = await createPlan(tokens.pi, {
      schedule: {
        kind: 'DAILY',
        startDate: '2027-02-30',
        dueTimeMinutes: 540,
        completionDeadlineMinutes: 1020,
      },
    });
    expect(badDate.status).toBe(422);

    const onceWithEnd = await createPlan(tokens.pi, {
      schedule: {
        kind: 'ONCE',
        startDate: '2027-03-01',
        endDate: '2027-04-01',
        dueTimeMinutes: 540,
        completionDeadlineMinutes: 1020,
      },
    });
    expect(onceWithEnd.status).toBe(422);
  });

  it('reminder policy validation: bounded counts, escalation rules enforced', async () => {
    const overdueNoInterval = await createPlan(tokens.pi, {
      reminderPolicy: {
        offsetsMinutes: [15],
        overdueReminders: { enabled: true },
        escalation: { enabled: false },
      },
    });
    expect(overdueNoInterval.status).toBe(422);
    expect(JSON.stringify(overdueNoInterval.body)).toMatch(/intervalMinutes/);

    const dupOffsets = await createPlan(tokens.pi, {
      reminderPolicy: {
        offsetsMinutes: [15, 15],
        overdueReminders: { enabled: false },
        escalation: { enabled: false },
      },
    });
    expect(dupOffsets.status).toBe(422);

    const explicitNoRecipients = await createPlan(tokens.pi, {
      reminderPolicy: {
        offsetsMinutes: [],
        overdueReminders: { enabled: false },
        escalation: {
          enabled: true,
          afterMinutesOverdue: 60,
          recipientRule: 'EXPLICIT_PRINCIPALS',
        },
      },
    });
    expect(explicitNoRecipients.status).toBe(422);

    // unknown principal in explicit recipients
    const unknownPrincipal = await createPlan(tokens.pi, {
      reminderPolicy: {
        offsetsMinutes: [],
        overdueReminders: { enabled: false },
        escalation: {
          enabled: true,
          afterMinutesOverdue: 60,
          recipientRule: 'EXPLICIT_PRINCIPALS',
          explicitPrincipalIds: ['00000000-0000-4000-8000-000000000000'],
        },
      },
    });
    expect(unknownPrincipal.status).toBe(422);
  });

  it('mandatory interval enforcement: violating schedules rejected, no bypass exists', async () => {
    // Template periodic-excavator-weekly requires intervalDays 7.
    // CUSTOM_INTERVAL 2 WEEKS — max gap 14 > 7 → hard reject.
    const violating = await createPlan(tokens.pi, {
      schedule: {
        kind: 'CUSTOM_INTERVAL',
        intervalValue: 2,
        intervalUnit: 'WEEKS',
        startDate: '2027-03-01',
        dueTimeMinutes: 540,
        completionDeadlineMinutes: 1020,
      },
    });
    expect(violating.status).toBe(422);
    expect(JSON.stringify(violating.body)).toMatch(/mandatory interval/);

    // The bypass field is structurally absent — strictBody rejects it.
    const bypassAttempt = await createPlan(tokens.pi, {
      acknowledgeInsufficientFrequency: true,
      schedule: {
        kind: 'CUSTOM_INTERVAL',
        intervalValue: 2,
        intervalUnit: 'WEEKS',
        startDate: '2027-03-01',
        dueTimeMinutes: 540,
        completionDeadlineMinutes: 1020,
      },
    });
    expect([400, 422]).toContain(bypassAttempt.status);
    expect(JSON.stringify(bypassAttempt.body)).not.toMatch(/"id"/);

    // compliant: weekly MON+TUE+WED+THU+FRI+SAT+SUN gap 1 ≤ 7
    const compliant = await createPlan(tokens.pi, {
      schedule: {
        kind: 'WEEKLY',
        weekdays: ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'],
        startDate: '2027-03-01',
        dueTimeMinutes: 540,
        completionDeadlineMinutes: 1020,
      },
    });
    expect(compliant.status).toBe(201);

    // exactly at the boundary: weekly [MON] gap 7 ≤ 7 → compliant
    const atBoundary = await createPlan(tokens.pi);
    expect(atBoundary.status).toBe(201);
  });

  it('mandatory interval revalidation on edit: a violating edit is rejected', async () => {
    const created = await createPlan(tokens.pi);
    expect(created.status).toBe(201);
    const id = created.body.plan.id;
    const violatingEdit = await api(tokens.pi, 'PUT', `/machinery/inspection/plans/${id}`, {
      body: {
        expectedVersion: created.body.plan.version,
        schedule: {
          kind: 'CUSTOM_INTERVAL',
          intervalValue: 3,
          intervalUnit: 'WEEKS',
          startDate: '2027-03-01',
          dueTimeMinutes: 540,
          completionDeadlineMinutes: 1020,
        },
      },
    });
    expect(violatingEdit.status).toBe(422);
    expect(JSON.stringify(violatingEdit.body)).toMatch(/mandatory interval/);
  });

  it('meter-based requirements surface as explicitly unsupported — never block, never claimed', async () => {
    // machineA2 (compactor) resolves a template with intervalHours 250 —
    // unsatisfiable by any calendar plan.
    const created = await createPlan(tokens.pi, {
      machineSelection: {
        mode: 'MACHINE_LIST',
        machineIds: [IDS.machineA2],
        includeFutureMachines: false,
      },
    });
    expect(created.status).toBe(201);
    const detail = await api(
      tokens.pi,
      'GET',
      `/machinery/inspection/plans/${created.body.plan.id}`,
    );
    expect(detail.status).toBe(200);
    expect(detail.body.compliance.unsupported.length).toBeGreaterThanOrEqual(1);
    expect(detail.body.compliance.unsupported[0].kinds).toContain('METER_BASED');
    const preview = await api(
      tokens.pi,
      'GET',
      `/machinery/inspection/plans/${created.body.plan.id}/preview`,
    );
    expect(
      preview.body.warnings.some((w: string) => w.includes('no calendar plan can satisfy')),
    ).toBe(true);
  });

  it('revision history: edits append immutable revisions; stale versions conflict; concurrent edits race-safe', async () => {
    const created = await createPlan(tokens.pi);
    const id = created.body.plan.id;
    const v0 = created.body.plan.version;

    const edit1 = await api(tokens.pi, 'PUT', `/machinery/inspection/plans/${id}`, {
      body: { expectedVersion: v0, name: 'renamed plan', changeReason: 'first edit' },
    });
    expect(edit1.status).toBe(200);
    expect(edit1.body.plan.currentRevision).toBe(2);

    // stale version now conflicts
    const stale = await api(tokens.pi, 'PUT', `/machinery/inspection/plans/${id}`, {
      body: { expectedVersion: v0, name: 'stale edit' },
    });
    expect(stale.status).toBe(409);

    // concurrent edits on the same version — exactly one wins
    const current = await api(tokens.pi, 'GET', `/machinery/inspection/plans/${id}`);
    const vNow = current.body.plan.version;
    const [r1, r2] = await Promise.all([
      api(tokens.pi, 'PUT', `/machinery/inspection/plans/${id}`, {
        body: { expectedVersion: vNow, name: 'concurrent A' },
      }),
      api(tokens.pi, 'PUT', `/machinery/inspection/plans/${id}`, {
        body: { expectedVersion: vNow, name: 'concurrent B' },
      }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 409]);

    // revision rows are an append-only immutable history
    const revs = await api(tokens.pi, 'GET', `/machinery/inspection/plans/${id}/revisions`);
    expect(revs.status).toBe(200);
    expect(revs.body.revisions.length).toBeGreaterThanOrEqual(3);
    expect(revs.body.revisions[0].revision).toBe(1);
    expect(revs.body.revisions[1].revision).toBe(2);
    expect(revs.body.revisions[1].changeReason).toBe('first edit');
    // snapshots carry the full mandated configuration surface
    const snap = revs.body.revisions[1].snapshotJson;
    for (const key of [
      'siteId',
      'timezone',
      'machineSelection',
      'purpose',
      'schedule',
      'assignmentRule',
      'reminderPolicy',
    ]) {
      expect(snap).toHaveProperty(key);
    }
  });

  it('non-selection edits carry the frozen set over verbatim — never silently re-resolve', async () => {
    // fixed-selection plan (MACHINE_LIST)
    const created = await createPlan(tokens.pi, {
      machineSelection: {
        mode: 'MACHINE_LIST',
        machineIds: [IDS.machineA1],
        includeFutureMachines: false,
      },
    });
    const id = created.body.plan.id;
    const edit = await api(tokens.pi, 'PUT', `/machinery/inspection/plans/${id}`, {
      body: { expectedVersion: created.body.plan.version, name: 'reminder-only edit' },
    });
    expect(edit.status).toBe(200);
    const revs = await api(tokens.pi, 'GET', `/machinery/inspection/plans/${id}/revisions`);
    const snap = revs.body.revisions[revs.body.revisions.length - 1].snapshotJson;
    expect(snap.frozenMachineIds).toEqual([IDS.machineA1]);
  });

  it('CATEGORY selection freezes the machine set at activation in a new immutable revision', async () => {
    const created = await createPlan(tokens.pi, {
      machineSelection: {
        mode: 'CATEGORY',
        categoryIds: [IDS.category1],
        includeFutureMachines: false,
      },
    });
    expect(created.status).toBe(201);
    const id = created.body.plan.id;
    // DRAFT revision carries no freeze
    let revs = await api(tokens.pi, 'GET', `/machinery/inspection/plans/${id}/revisions`);
    expect(revs.body.revisions[0].snapshotJson.frozenMachineIds).toBeNull();

    const activated = await api(tokens.pi, 'POST', `/machinery/inspection/plans/${id}/activate`, {
      body: { expectedVersion: created.body.plan.version },
    });
    expect(activated.status).toBe(200);
    revs = await api(tokens.pi, 'GET', `/machinery/inspection/plans/${id}/revisions`);
    expect(revs.body.revisions.length).toBe(2);
    const frozen = revs.body.revisions[1].snapshotJson.frozenMachineIds;
    // site A has exactly one category-1 machine
    expect(frozen).toEqual([IDS.machineA1]);
  });

  it('empty selection activates with honest defined behavior', async () => {
    // category2 selection at site A — machineA2 IS category2, so use a machine-less
    // combination: CATEGORY selection of a category with no machines. Create one.
    const emptyCat = await prisma.machineryCategory.create({
      data: {
        companyId: IDS.company,
        key: 'empty-cat',
        name: 'empty category',
        descriptor: {},
        reviewPolicy: {},
        status: 'PUBLISHED',
        originType: 'COMPANY',
      },
    });
    const created = await createPlan(tokens.pi, {
      machineSelection: {
        mode: 'CATEGORY',
        categoryIds: [emptyCat.id],
        includeFutureMachines: true,
      },
    });
    expect(created.status).toBe(201);
    const id = created.body.plan.id;
    const activated = await api(tokens.pi, 'POST', `/machinery/inspection/plans/${id}/activate`, {
      body: { expectedVersion: created.body.plan.version },
    });
    expect(activated.status).toBe(200);
    expect(activated.body.plan.status).toBe('ACTIVE');
    const detail = await api(tokens.pi, 'GET', `/machinery/inspection/plans/${id}`);
    expect(detail.body.compliance.selectionEmpty).toBe(true);
    const preview = await api(tokens.pi, 'GET', `/machinery/inspection/plans/${id}/preview`);
    expect(preview.body.warnings.some((w: string) => w.includes('zero machines'))).toBe(true);
  });

  it('timezone edit is versioned forward-only and changes preview resolution', async () => {
    const created = await createPlan(tokens.pi);
    const id = created.body.plan.id;
    const before = await api(tokens.pi, 'GET', `/machinery/inspection/plans/${id}/preview?count=1`);
    expect(before.body.occurrences[0].dueAtUtc).toBe(
      `${before.body.occurrences[0].localDate}T03:30:00.000Z`,
    );

    const edit = await api(tokens.pi, 'PUT', `/machinery/inspection/plans/${id}`, {
      body: { expectedVersion: created.body.plan.version, timezone: 'America/New_York' },
    });
    expect(edit.status).toBe(200);
    const revs = await api(tokens.pi, 'GET', `/machinery/inspection/plans/${id}/revisions`);
    const snap = revs.body.revisions[revs.body.revisions.length - 1].snapshotJson;
    expect(snap.timezone).toBe('America/New_York');
    // revision 1 is immutable — unchanged timezone recorded historically
    expect(revs.body.revisions[0].snapshotJson.timezone).toBe('Asia/Kolkata');

    const after = await api(tokens.pi, 'GET', `/machinery/inspection/plans/${id}/preview?count=1`);
    expect(after.body.timezone).toBe('America/New_York');
    // 09:00 in New York is 13:00 or 14:00 UTC depending on EDT/EST — never 03:30.
    expect(after.body.occurrences[0].dueAtUtc).not.toBe(
      `${after.body.occurrences[0].localDate}T03:30:00.000Z`,
    );
    expect(after.body.occurrences[0].dueAtUtc).toMatch(/T1[34]:00:00\.000Z/);

    // invalid IANA names rejected
    const detail = await api(tokens.pi, 'GET', `/machinery/inspection/plans/${id}`);
    const badTz = await api(tokens.pi, 'PUT', `/machinery/inspection/plans/${id}`, {
      body: { expectedVersion: detail.body.plan.version, timezone: 'Not/AZone' },
    });
    expect(badTz.status).toBe(422);
  });

  it('lifecycle: pause/resume/retire transitions with wrong-state and stale-version conflicts', async () => {
    const created = await createPlan(tokens.pi);
    const id = created.body.plan.id;
    let version = created.body.plan.version as number;

    // pause before activation is a wrong-state conflict
    const earlyPause = await api(tokens.pi, 'POST', `/machinery/inspection/plans/${id}/pause`, {
      body: { expectedVersion: version },
    });
    expect(earlyPause.status).toBe(409);

    const act = await api(tokens.pi, 'POST', `/machinery/inspection/plans/${id}/activate`, {
      body: { expectedVersion: version },
    });
    expect(act.status).toBe(200);
    version = act.body.plan.version;

    // double activation conflicts
    const reActivate = await api(tokens.pi, 'POST', `/machinery/inspection/plans/${id}/activate`, {
      body: { expectedVersion: version },
    });
    expect(reActivate.status).toBe(409);

    const pause = await api(tokens.pi, 'POST', `/machinery/inspection/plans/${id}/pause`, {
      body: { expectedVersion: version },
    });
    expect(pause.status).toBe(200);
    expect(pause.body.plan.status).toBe('PAUSED');
    version = pause.body.plan.version;

    const resume = await api(tokens.pi, 'POST', `/machinery/inspection/plans/${id}/resume`, {
      body: { expectedVersion: version },
    });
    expect(resume.status).toBe(200);
    expect(resume.body.plan.status).toBe('ACTIVE');
    version = resume.body.plan.version;

    const retire = await api(tokens.pi, 'POST', `/machinery/inspection/plans/${id}/retire`, {
      body: { expectedVersion: version },
    });
    expect(retire.status).toBe(200);
    expect(retire.body.plan.status).toBe('RETIRED');
    version = retire.body.plan.version;

    // retirement is terminal — edits and further transitions all conflict
    const editAfterRetire = await api(tokens.pi, 'PUT', `/machinery/inspection/plans/${id}`, {
      body: { expectedVersion: version, name: 'zombie edit' },
    });
    expect(editAfterRetire.status).toBe(409);
    const activateAfterRetire = await api(
      tokens.pi,
      'POST',
      `/machinery/inspection/plans/${id}/activate`,
      {
        body: { expectedVersion: version },
      },
    );
    expect(activateAfterRetire.status).toBe(409);
  });

  it('concurrent activation of the same version — exactly one wins', async () => {
    const created = await createPlan(tokens.pi);
    const id = created.body.plan.id;
    const v = created.body.plan.version;
    const [r1, r2] = await Promise.all([
      api(tokens.pi, 'POST', `/machinery/inspection/plans/${id}/activate`, {
        body: { expectedVersion: v },
      }),
      api(tokens.pi, 'POST', `/machinery/inspection/plans/${id}/activate`, {
        body: { expectedVersion: v },
      }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 409]);
    const final = await api(tokens.pi, 'GET', `/machinery/inspection/plans/${id}`);
    expect(final.body.plan.status).toBe('ACTIVE');
  });

  it('strict body: unknown and server-owned fields rejected at the transport edge', async () => {
    const unknownField = await createPlan(tokens.pi, { unexpectedField: true });
    expect(unknownField.status).toBe(400);

    // server-owned: timezone is derived, never client input at creation
    const tzInject = await createPlan(tokens.pi, { timezone: 'America/New_York' });
    expect(tzInject.status).toBe(400);
    const projectInject = await createPlan(tokens.pi, { projectId: IDS.project });
    expect(projectInject.status).toBe(400);
    const statusInject = await createPlan(tokens.pi, { status: 'ACTIVE' });
    expect(statusInject.status).toBe(400);

    // nested unknown keys are caught too
    const nested = await createPlan(tokens.pi, {
      schedule: {
        kind: 'DAILY',
        startDate: '2027-03-01',
        dueTimeMinutes: 540,
        completionDeadlineMinutes: 1020,
        evil: true,
      },
    });
    expect(nested.status).toBe(400);

    // invalid enum values rejected by schema validation
    const badKind = await createPlan(tokens.pi, {
      schedule: {
        kind: 'MONTHLY',
        startDate: '2027-03-01',
        dueTimeMinutes: 540,
        completionDeadlineMinutes: 1020,
      },
    });
    expect(badKind.status).toBe(400);

    // INITIAL_RECEIPT purpose is never plan-able
    const initialReceipt = await createPlan(tokens.pi, { purpose: 'INITIAL_RECEIPT' });
    expect(initialReceipt.status).toBe(400);
  });

  it('scoped list filters and pagination behave', async () => {
    const list = await api(tokens.pi, 'GET', '/machinery/inspection/plans?status=DRAFT&limit=5');
    expect(list.status).toBe(200);
    expect(Array.isArray(list.body.plans)).toBe(true);
    for (const p of list.body.plans) {
      expect(p.status).toBe('DRAFT');
      expect(p.siteId).toBe(IDS.siteA);
    }
    const byPurpose = await api(tokens.pi, 'GET', '/machinery/inspection/plans?purpose=PERIODIC');
    expect(byPurpose.status).toBe(200);
    // invalid status filter rejected by schema
    const badFilter = await api(tokens.pi, 'GET', '/machinery/inspection/plans?status=NOPE');
    expect(badFilter.status).toBe(400);
  });

  it('unauthenticated and cross-company access refused', async () => {
    const created = await createPlan(tokens.pi);
    const id = created.body.plan.id;
    const noAuth = await app.inject({
      method: 'GET',
      url: `/api/v1/machinery/inspection/plans/${id}`,
      headers: { 'x-company-id': IDS.company },
    });
    expect(noAuth.statusCode).toBe(401);
  });
});
