/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-explicit-any -- Test-harness boundary: injected JSON responses flow through one typed-any Res body; every behavioral assertion in this suite proves the exact response shape it reads. Per-site casting would add ~70 noise casts without verifying anything the assertions do not. Src modules remain fully strict. */
/**
 * Machine Booking M1 — availability-browse HTTP acceptance suite against the
 * disposable Postgres+Redis (buildApp + real login JWTs).
 *
 * Covers the M1 contract: least-privilege portal gate, department-operation
 * scoped coverage (requester without Machinery membership), derived
 * availability states, requested-slot conflicts, safe DTO projections,
 * pagination, tenant isolation — plus the requester reconcile backfills and
 * the planned-overlap / open-custody database constraints.
 *
 * Mutation APIs (request submit/decide/handover) are intentionally absent
 * in M1 — allocation rows are seeded straight through fixtures.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import { passwordService } from '../../src/modules/identity/password.js';
import { TENANT_OWNER_PERMISSIONS } from '../../src/modules/setup/bootstrap.js';
import { TENANT_ROLE_TEMPLATES } from '../../src/modules/setup/role-templates.js';
import {
  MACHINERY_OPERATION_BUNDLE_CURRENT,
  MACHINERY_REQUESTER_SEEDED_KEYS,
} from '../../src/modules/setup/machinery-bundle.js';
import {
  reconcileRequesterDepartmentOps,
  reconcileRequesterPlacements,
} from '../../src/modules/setup/reconcile.js';
import { resolveTestDbUrl } from './test-db-url.js';
import { resolveTestRedisUrl } from './test-redis-url.js';

const PASSWORD = 'AvailPass123!';

const url = resolveTestDbUrl(process.env.TEST_DATABASE_URL);
const redisUrl = resolveTestRedisUrl(process.env.TEST_REDIS_URL);
const maybe = url === null || redisUrl === null ? describe.skip : describe;

let pool: pg.Pool;
let prisma: PrismaClient;
let app: FastifyInstance;

const IDS = {
  company: '',
  companyB: '',
  projectA: '',
  siteA: '',
  siteB: '',
  deptMachA: '',
  deptMachB: '',
  deptEng: '',
  category: '',
  requesterPrincipal: '',
  requesterEmployee: '',
  requesterMembership: '',
  readyMachine: '',
  futureResMachine: '',
  coveringResMachine: '',
  handedOverMachine: '',
  inUseMachine: '',
  lateMachine: '',
  garageMachine: '',
  holdMachine: '',
  deactivatedMachine: '',
  unreadyMachine: '',
  siteBMachine: '',
};

const tokens = {
  owner: '',
  staff: '',
  staffB: '',
  requester: '',
  pi: '',
  reader: '',
  other: '',
};

interface Res {
  status: number;
  // boundary: response shapes are asserted field-by-field in each test; see
  // the file-header note.
  body: any;
}

async function api(
  token: string,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  opts: { body?: unknown; companyId?: string } = {},
): Promise<Res> {
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  headers['x-company-id'] = opts.companyId ?? IDS.company;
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
  const row = await prisma.principal.create({
    data: { type: 'USER', status: 'ACTIVE', loginId, loginIdType: 'EMAIL', passwordHash },
  });
  return row.id;
}

async function makeRole(companyId: string, key: string): Promise<string> {
  const tpl = TENANT_ROLE_TEMPLATES.find((t) => t.key === key);
  const perms = key === 'COMPANY_OWNER' ? TENANT_OWNER_PERMISSIONS : (tpl?.permissions ?? []);
  const role = await prisma.role.create({
    data: { companyId, key, name: tpl?.name ?? key, isSystem: true },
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

async function assignRole(
  principalId: string,
  roleId: string,
  companyId: string,
  scope: {
    scopeType: 'COMPANY' | 'PROJECT' | 'SITE';
    projectId?: string;
    siteId?: string;
    grantedVia?: 'ADMIN' | 'PLACEMENT' | 'LEGACY';
  },
): Promise<void> {
  await prisma.roleAssignment.create({
    data: {
      principalId,
      roleId,
      companyId,
      scopeType: scope.scopeType,
      projectId: scope.projectId ?? null,
      siteId: scope.siteId ?? null,
      grantedVia: scope.grantedVia ?? 'ADMIN',
    },
  });
}

async function makeEmployee(companyId: string, principalId: string, code: string): Promise<string> {
  const emp = await prisma.employee.create({
    data: { companyId, principalId, employeeCode: code, displayName: code, status: 'ACTIVE' },
  });
  return emp.id;
}

let machineSeq = 0;
async function makeMachine(siteId: string, deptId: string, overrides: Record<string, unknown> = {}) {
  machineSeq += 1;
  return prisma.machine.create({
    data: {
      companyId: IDS.company,
      code: `MAV-M${machineSeq}`,
      departmentId: deptId,
      siteId,
      projectId: IDS.projectA,
      categoryId: IDS.category,
      categoryRevision: 1,
      ownershipType: 'COMPANY_OWNED',
      name: `Fixture Machine ${machineSeq}`,
      status: 'REGISTERED',
      registerState: 'ACTIVE_ENTRY',
      idempotencyKey: `mav-m${machineSeq}-${Date.now()}`,
      idempotencyFingerprint: `fp-${machineSeq}`,
      ...overrides,
    },
  });
}

/** Marks a fixture machine operationally ready: initial-receipt inspection
 *  task + ACCEPTED initial health report (the B3 readiness gate's inspection
 *  currency facet). */
async function markReady(machineId: string, deptId: string, siteId: string): Promise<void> {
  const task = await prisma.machineInspectionTask.create({
    data: {
      companyId: IDS.company,
      machineId,
      departmentId: deptId,
      siteId,
      projectId: IDS.projectA,
      purpose: 'INITIAL_RECEIPT',
      origin: 'INITIAL_RECEIPT',
      assignmentMode: 'DEPARTMENT',
      status: 'COMPLETED',
      idempotencyKey: `mav-task-${machineId}`,
    },
  });
  await prisma.machineHealthReport.create({
    data: {
      companyId: IDS.company,
      code: `MAV-HR-${machineId.slice(0, 8)}`,
      machineId,
      taskId: task.id,
      departmentId: deptId,
      siteId,
      projectId: IDS.projectA,
      purpose: 'INITIAL_RECEIPT',
      status: 'ACCEPTED',
      resolutionJson: {},
      templatePinsJson: {},
      resolvedAt: new Date(),
    },
  });
}

async function makeAllocation(
  machineId: string,
  status: 'RESERVED' | 'HANDED_OVER' | 'IN_USE',
  startAt: Date,
  endAt: Date,
  extra: Record<string, unknown> = {},
) {
  return prisma.machineAllocation.create({
    data: {
      companyId: IDS.company,
      code: `AL-${Math.random().toString(36).slice(2, 10)}`,
      machineId,
      siteId: IDS.siteA,
      projectId: IDS.projectA,
      requestingDepartmentId: IDS.deptEng,
      machineryDepartmentId: IDS.deptMachA,
      reservedStartAt: startAt,
      reservedEndAt: endAt,
      effectiveStartAt: startAt,
      effectiveEndAt: endAt,
      status,
      ...(status === 'HANDED_OVER' || status === 'IN_USE'
        ? { handoverAt: startAt, handoverToEmployeeId: IDS.requesterEmployee }
        : {}),
      ...(status === 'IN_USE' ? { workStartedAt: startAt } : {}),
      ...extra,
    },
  });
}

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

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
      JWT_SECRET: 'mav-http-secret-mav-http-secret-mav-http-42',
      NOTIFICATIONS_WORKER: 'off',
      APP_BASE_URL: 'http://localhost:3000',
      CLAIM_URL_ORIGINS: 'http://localhost:3000',
    },
  });
  await app.redis.connect();

  // ---- tenant graph ----
  const company = await prisma.company.create({ data: { code: 'MAV-C', name: 'MAV Co' } });
  IDS.company = company.id;
  const companyB = await prisma.company.create({ data: { code: 'MAV-X', name: 'Rival Co' } });
  IDS.companyB = companyB.id;
  const ho = await prisma.headOffice.create({
    data: { companyId: company.id, code: 'HO', name: 'HO', isPrimary: true },
  });
  const projectA = await prisma.project.create({
    data: {
      companyId: company.id,
      headOfficeId: ho.id,
      code: 'PA',
      name: 'Project A',
      timezone: 'Asia/Kolkata',
    },
  });
  IDS.projectA = projectA.id;
  const siteA = await prisma.site.create({
    data: { companyId: company.id, projectId: projectA.id, code: 'SA', name: 'Site A' },
  });
  const siteB = await prisma.site.create({
    data: { companyId: company.id, projectId: projectA.id, code: 'SB', name: 'Site B' },
  });
  IDS.siteA = siteA.id;
  IDS.siteB = siteB.id;

  const category = await prisma.machineryCategory.create({
    data: {
      companyId: company.id,
      key: 'EXCAVATOR',
      name: 'Excavator',
      status: 'PUBLISHED',
      latestRevision: 1,
      descriptor: {},
    },
  });
  IDS.category = category.id;

  // Machinery departments (full bundle) + one SITE_ENGINEERING dept that must
  // receive requester ops only through the explicit backfill.
  for (const [siteId, code, cat] of [
    [siteA.id, 'MCH-A', 'MACHINERY'],
    [siteB.id, 'MCH-B', 'MACHINERY'],
    [siteA.id, 'ENG-A', 'SITE_ENGINEERING'],
  ] as const) {
    const dept = await prisma.department.create({
      data: {
        companyId: company.id,
        scopeType: 'SITE',
        siteId,
        code,
        name: code,
        status: 'ACTIVE',
        category: cat,
      },
    });
    if (cat === 'MACHINERY') {
      await prisma.departmentOperation.createMany({
        data: MACHINERY_OPERATION_BUNDLE_CURRENT.map((operationKey) => ({
          companyId: company.id,
          departmentId: dept.id,
          operationKey,
        })),
      });
      if (code === 'MCH-A') IDS.deptMachA = dept.id;
      else IDS.deptMachB = dept.id;
    } else {
      IDS.deptEng = dept.id;
    }
  }

  // ---- requester: engineering employee, NO machinery membership ----
  const reqPid = await makePrincipal('mav-requester@test.local');
  IDS.requesterPrincipal = reqPid;
  const requesterRole = await makeRole(company.id, 'MACHINERY_REQUESTER');
  // What the forward membership-create path grants: PLACEMENT-stamped
  // MACHINERY_REQUESTER at the department's SITE scope.
  await assignRole(reqPid, requesterRole, company.id, {
    scopeType: 'SITE',
    siteId: siteA.id,
    grantedVia: 'PLACEMENT',
  });
  const reqEmp = await makeEmployee(company.id, reqPid, 'MAV-REQ');
  IDS.requesterEmployee = reqEmp;
  const membership = await prisma.departmentMembership.create({
    data: {
      companyId: company.id,
      employeeId: reqEmp,
      departmentId: IDS.deptEng,
      isPrimary: true,
    },
  });
  IDS.requesterMembership = membership.id;
  tokens.requester = await login('mav-requester@test.local');

  // ---- owner, machinery staff A/B, PI, plain reader, rival tenant ----
  const ownerPid = await makePrincipal('mav-owner@test.local');
  const ownerRole = await makeRole(company.id, 'COMPANY_OWNER');
  await assignRole(ownerPid, ownerRole, company.id, { scopeType: 'COMPANY' });
  await makeEmployee(company.id, ownerPid, 'MAV-OWNER');
  tokens.owner = await login('mav-owner@test.local');

  const staffRole = await makeRole(company.id, 'MACHINERY_STAFF');
  const staffPid = await makePrincipal('mav-staff@test.local');
  await assignRole(staffPid, staffRole, company.id, { scopeType: 'SITE', siteId: siteA.id });
  const staffEmp = await makeEmployee(company.id, staffPid, 'MAV-STAFF');
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: staffEmp, departmentId: IDS.deptMachA, isPrimary: true },
  });
  tokens.staff = await login('mav-staff@test.local');

  const bPid = await makePrincipal('mav-staffb@test.local');
  await assignRole(bPid, staffRole, company.id, { scopeType: 'SITE', siteId: siteB.id });
  const bEmp = await makeEmployee(company.id, bPid, 'MAV-STAFFB');
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: bEmp, departmentId: IDS.deptMachB, isPrimary: true },
  });
  tokens.staffB = await login('mav-staffb@test.local');

  const piPid = await makePrincipal('mav-pi@test.local');
  const piRole = await makeRole(company.id, 'PROJECT_INCHARGE');
  await assignRole(piPid, piRole, company.id, { scopeType: 'PROJECT', projectId: projectA.id });
  await makeEmployee(company.id, piPid, 'MAV-PI');
  tokens.pi = await login('mav-pi@test.local');

  // Reader: member of ENG-A but WITHOUT the requester role — proves the
  // portal permission gate is independent of department operations.
  const readerPid = await makePrincipal('mav-reader@test.local');
  const empRole = await makeRole(company.id, 'EMPLOYEE');
  await assignRole(readerPid, empRole, company.id, { scopeType: 'COMPANY' });
  const readerEmp = await makeEmployee(company.id, readerPid, 'MAV-READER');
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: readerEmp, departmentId: IDS.deptEng, isPrimary: true },
  });
  tokens.reader = await login('mav-reader@test.local');

  const xPid = await makePrincipal('mav-x@test.local');
  const xRole = await makeRole(companyB.id, 'COMPANY_OWNER');
  await assignRole(xPid, xRole, companyB.id, { scopeType: 'COMPANY' });
  await makeEmployee(companyB.id, xPid, 'MAV-X-1');
  tokens.other = await login('mav-x@test.local');

  // ---- requester operation backfill (the reconcile half of M1 access) ----
  await reconcileRequesterDepartmentOps(prisma);

  // ---- machine fixtures across derived states ----
  const now = Date.now();
  const ready = await makeMachine(siteA.id, IDS.deptMachA);
  IDS.readyMachine = ready.id;
  await markReady(ready.id, IDS.deptMachA, siteA.id);

  const future = await makeMachine(siteA.id, IDS.deptMachA);
  IDS.futureResMachine = future.id;
  await markReady(future.id, IDS.deptMachA, siteA.id);
  await makeAllocation(future.id, 'RESERVED', new Date(now + DAY), new Date(now + 2 * DAY));

  const covering = await makeMachine(siteA.id, IDS.deptMachA);
  IDS.coveringResMachine = covering.id;
  await markReady(covering.id, IDS.deptMachA, siteA.id);
  await makeAllocation(covering.id, 'RESERVED', new Date(now - HOUR), new Date(now + DAY));

  const handed = await makeMachine(siteA.id, IDS.deptMachA);
  IDS.handedOverMachine = handed.id;
  await markReady(handed.id, IDS.deptMachA, siteA.id);
  await makeAllocation(handed.id, 'HANDED_OVER', new Date(now - HOUR), new Date(now + DAY));

  const inUse = await makeMachine(siteA.id, IDS.deptMachA);
  IDS.inUseMachine = inUse.id;
  await markReady(inUse.id, IDS.deptMachA, siteA.id);
  await makeAllocation(inUse.id, 'IN_USE', new Date(now - HOUR), new Date(now + DAY));

  const late = await makeMachine(siteA.id, IDS.deptMachA);
  IDS.lateMachine = late.id;
  await markReady(late.id, IDS.deptMachA, siteA.id);
  await makeAllocation(late.id, 'IN_USE', new Date(now - 2 * DAY), new Date(now - DAY));

  const garage = await makeMachine(siteA.id, IDS.deptMachA);
  IDS.garageMachine = garage.id;
  await markReady(garage.id, IDS.deptMachA, siteA.id);
  await prisma.machinePlacement.create({
    data: {
      companyId: company.id,
      machineId: garage.id,
      siteId: siteA.id,
      projectId: projectA.id,
      kind: 'GARAGE',
      reason: 'scheduled service bay',
      placedByPrincipalId: ownerPid,
      placedAt: new Date(now - HOUR),
      idempotencyKey: `mav-pl-${garage.id}`,
    },
  });

  const hold = await makeMachine(siteA.id, IDS.deptMachA);
  IDS.holdMachine = hold.id;
  await markReady(hold.id, IDS.deptMachA, siteA.id);
  await prisma.machineSafetyHold.create({
    data: {
      companyId: company.id,
      machineId: hold.id,
      siteId: siteA.id,
      projectId: projectA.id,
      source: 'MANUAL',
      reason: 'brake inspection failed — manual hold',
      appliedAt: new Date(now - HOUR),
    },
  });

  const deact = await makeMachine(siteA.id, IDS.deptMachA, { registerState: 'DEACTIVATED_ENTRY' });
  IDS.deactivatedMachine = deact.id;

  const unready = await makeMachine(siteA.id, IDS.deptMachA);
  IDS.unreadyMachine = unready.id; // registered but no accepted initial inspection

  const siteBM = await makeMachine(siteB.id, IDS.deptMachB);
  IDS.siteBMachine = siteBM.id;
  await markReady(siteBM.id, IDS.deptMachB, siteB.id);
}, 180_000);

afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
  await pool.end();
});

maybe('machine availability browse (M1)', () => {
  it('requester without Machinery membership browses site-A machines only', async () => {
    const res = await api(tokens.requester, 'GET', '/machines/availability');
    expect(res.status).toBe(200);
    const ids = res.body.items.map((i: any) => i.machine.id);
    expect(ids).toContain(IDS.readyMachine);
    expect(ids).not.toContain(IDS.siteBMachine);
    for (const item of res.body.items) {
      expect(item.site.id).toBe(IDS.siteA);
    }
  });

  it('reader without the portal permission is rejected at the route gate', async () => {
    const res = await api(tokens.reader, 'GET', '/machines/availability');
    expect(res.status).toBe(403);
  });

  it('machinery staff sees only their department site', async () => {
    const res = await api(tokens.staffB, 'GET', '/machines/availability');
    expect(res.status).toBe(200);
    const ids = res.body.items.map((i: any) => i.machine.id);
    expect(ids).toContain(IDS.siteBMachine);
    expect(ids).not.toContain(IDS.readyMachine);
  });

  it('owner sees the whole fleet', async () => {
    const res = await api(tokens.owner, 'GET', '/machines/availability');
    expect(res.status).toBe(200);
    const ids = res.body.items.map((i: any) => i.machine.id);
    expect(ids).toContain(IDS.readyMachine);
    expect(ids).toContain(IDS.siteBMachine);
  });

  it('PI project-scope oversight covers both project sites', async () => {
    const res = await api(tokens.pi, 'GET', '/machines/availability');
    expect(res.status).toBe(200);
    const ids = res.body.items.map((i: any) => i.machine.id);
    expect(ids).toContain(IDS.readyMachine);
    expect(ids).toContain(IDS.siteBMachine);
  });

  it('cross-tenant access is denied', async () => {
    const res = await api(tokens.other, 'GET', '/machines/availability', {
      companyId: IDS.company,
    });
    expect(res.status).toBe(403);
  });

  it('unauthorized site filter narrows to empty instead of widening', async () => {
    const res = await api(
      tokens.staffB,
      'GET',
      `/machines/availability?siteId=${IDS.siteA}`,
    );
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(0);
  });

  it('derives availability states without hiding concurrent facts', async () => {
    const res = await api(tokens.owner, 'GET', '/machines/availability?limit=100');
    expect(res.status).toBe(200);
    const byId = new Map<any, any>(res.body.items.map((i: any) => [i.machine.id, i]));

    expect(byId.get(IDS.readyMachine).availabilityNow).toBe('AVAILABLE');
    expect(byId.get(IDS.readyMachine).readiness.state).toBe('READY');

    const future = byId.get(IDS.futureResMachine);
    expect(future.availabilityNow).toBe('AVAILABLE');
    expect(future.flags).toContain('RESERVED_FUTURE');
    expect(future.nextReservation.status).toBe('RESERVED');

    expect(byId.get(IDS.coveringResMachine).availabilityNow).toBe('RESERVED_NOW');
    expect(byId.get(IDS.handedOverMachine).availabilityNow).toBe('HANDED_OVER');
    expect(byId.get(IDS.inUseMachine).availabilityNow).toBe('IN_USE');

    const late = byId.get(IDS.lateMachine);
    expect(late.availabilityNow).toBe('LATE_RETURN');
    expect(late.flags).toContain('LATE_RETURN');
    expect(late.currentAllocation.late).toBe(true);

    const garage = byId.get(IDS.garageMachine);
    expect(garage.availabilityNow).toBe('IN_GARAGE');
    expect(garage.flags).toContain('IN_GARAGE_OR_WORKSHOP');
    expect(garage.placement.kind).toBe('GARAGE');

    const hold = byId.get(IDS.holdMachine);
    expect(hold.availabilityNow).toBe('SAFETY_HOLD');
    expect(hold.flags).toContain('SAFETY_HOLD');
    expect(hold.readiness.blockerCodes).toContain('SAFETY_HOLD_ACTIVE');

    const deact = byId.get(IDS.deactivatedMachine);
    expect(deact.availabilityNow).toBe('UNAVAILABLE');
    expect(deact.flags).toContain('REGISTER_DEACTIVATED_ENTRY');

    const unready = byId.get(IDS.unreadyMachine);
    expect(unready.availabilityNow).toBe('NOT_READY');
    expect(unready.readiness.blockerCodes).toContain('INITIAL_INSPECTION_MISSING');
  });

  it('requested-slot reports planned overlap conflicts without leaking details', async () => {
    const now = Date.now();
    const from = new Date(now - 30 * 60000).toISOString();
    const to = new Date(now + 2 * HOUR).toISOString();
    const res = await api(
      tokens.requester,
      'GET',
      `/machines/${IDS.coveringResMachine}/availability?from=${from}&to=${to}`,
    );
    expect(res.status).toBe(200);
    expect(res.body.item.requestedSlot.available).toBe(false);
    const codes = res.body.item.requestedSlot.conflicts.map((c: any) => c.code);
    expect(codes).toContain('RESERVATION_OVERLAP');
  });

  it('requested-slot passes on a free window', async () => {
    const now = Date.now();
    const from = new Date(now + 3 * DAY).toISOString();
    const to = new Date(now + 4 * DAY).toISOString();
    const res = await api(
      tokens.requester,
      'GET',
      `/machines/${IDS.readyMachine}/availability?from=${from}&to=${to}`,
    );
    expect(res.status).toBe(200);
    expect(res.body.item.requestedSlot.available).toBe(true);
  });

  it('availableOnly honors the requested-slot semantics', async () => {
    const now = Date.now();
    const from = new Date(now - 30 * 60000).toISOString();
    const to = new Date(now + 2 * HOUR).toISOString();
    const res = await api(
      tokens.owner,
      'GET',
      `/machines/availability?availableOnly=true&from=${from}&to=${to}&limit=100`,
    );
    expect(res.status).toBe(200);
    const ids = res.body.items.map((i: any) => i.machine.id);
    expect(ids).toContain(IDS.readyMachine);
    expect(ids).not.toContain(IDS.coveringResMachine);
    expect(ids).not.toContain(IDS.inUseMachine);
  });

  it('paginates with a cursor and never hides later eligible rows', async () => {
    const p1 = await api(tokens.owner, 'GET', '/machines/availability?limit=3');
    expect(p1.status).toBe(200);
    expect(p1.body.items.length).toBe(3);
    expect(p1.body.nextCursor).not.toBeNull();
    const p2 = await api(
      tokens.owner,
      'GET',
      `/machines/availability?limit=3&cursor=${encodeURIComponent(p1.body.nextCursor)}`,
    );
    expect(p2.status).toBe(200);
    const l1: any[] = p1.body.items;
    const l2: any[] = p2.body.items;
    const seen = new Set([...l1.map((i: any) => i.machine.id), ...l2.map((i: any) => i.machine.id)]);
    expect(seen.size).toBe(l1.length + l2.length);
  });

  it('safe DTO: no storage paths, financial fields, or private text', async () => {
    const res = await api(
      tokens.requester,
      'GET',
      `/machines/${IDS.readyMachine}/availability`,
    );
    expect(res.status).toBe(200);
    const json = JSON.stringify(res.body.item);
    for (const banned of [
      'storagePath',
      'storageKey',
      'purchaseAmount',
      'invoiceNumber',
      'passwordHash',
      'resolutionJson',
      'templatePinsJson',
      'phoneNumber',
    ]) {
      expect(json).not.toContain(banned);
    }
    expect(res.body.item.machine.photoDocumentId).toBeNull(); // no photo attached
    expect(res.body.item.evaluatedAt).toBeTruthy();
    expect(res.body.item.machine.version).toBeTypeOf('number');
  });

  it('out-of-coverage machine detail returns 404, not a leak', async () => {
    const res = await api(
      tokens.requester,
      'GET',
      `/machines/${IDS.siteBMachine}/availability`,
    );
    expect(res.status).toBe(404);
  });

  it('schedule endpoint lists busy intervals ordered by start', async () => {
    const res = await api(
      tokens.requester,
      'GET',
      `/machines/${IDS.futureResMachine}/schedule`,
    );
    expect(res.status).toBe(200);
    expect(res.body.machine.id).toBe(IDS.futureResMachine);
    expect(res.body.timeline.length).toBe(1);
    expect(res.body.timeline[0].status).toBe('RESERVED');
  });

  it('static /machines/availability path is not captured by /machines/:id', async () => {
    const res = await api(tokens.owner, 'GET', '/machines/availability');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.items)).toBe(true);
  });

  // --- M1-gap fixes: operation ∩ API-scope intersection rules ---

  /** Custom (non-system) role carrying the portal permission — must never
   *  become an operation-bypass role. */
  async function makeCustomPortalRole(): Promise<string> {
    const perm = await prisma.permission.upsert({
      where: { key: 'MACHINERY_REQUEST_PORTAL' },
      create: { key: 'MACHINERY_REQUEST_PORTAL', description: 'p' },
      update: {},
    });
    const role = await prisma.role.create({
      data: {
        companyId: IDS.company,
        key: `CUSTOM_${Math.random().toString(36).slice(2, 8)}`,
        name: 'Custom Portal',
        isSystem: false,
      },
    });
    await prisma.rolePermission.create({
      data: { roleId: role.id, permissionId: perm.id },
    });
    return role.id;
  }

  it('a custom role with portal scope but no operations sees an empty set', async () => {
    const pid = await makePrincipal('mav-custom@test.local');
    const roleId = await makeCustomPortalRole();
    await assignRole(pid, roleId, IDS.company, { scopeType: 'SITE', siteId: IDS.siteA });
    const tok = await login('mav-custom@test.local');
    const res = await api(tok, 'GET', '/machines/availability');
    expect(res.status).toBe(200); // gate passes (portal at some scope)
    expect(res.body.items).toHaveLength(0); // but no operation coverage
  });

  it('mixed-site grants: API scope at Site B + operation at Site A authorize neither', async () => {
    // Member of deptEng (AVAILABILITY_VIEW effective at site A) whose only
    // portal scope is site B — the intersection yields zero sites.
    const pid = await makePrincipal('mav-mixed@test.local');
    const roleId = await makeCustomPortalRole();
    await assignRole(pid, roleId, IDS.company, { scopeType: 'SITE', siteId: IDS.siteB });
    const emp = await makeEmployee(IDS.company, pid, 'MAV-MIXED');
    await prisma.departmentMembership.create({
      data: {
        companyId: IDS.company,
        employeeId: emp,
        departmentId: IDS.deptEng,
        isPrimary: true,
      },
    });
    const tok = await login('mav-mixed@test.local');
    const res = await api(tok, 'GET', '/machines/availability');
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(0);
  });

  it('company-scoped machine-read alone confers no privileged coverage', async () => {
    const pid = await makePrincipal('mav-compscope@test.local');
    const perm = await prisma.permission.upsert({
      where: { key: 'MACHINERY_MACHINE_READ' },
      create: { key: 'MACHINERY_MACHINE_READ', description: 'm' },
      update: {},
    });
    const role = await prisma.role.create({
      data: {
        companyId: IDS.company,
        key: `CUSTOM_READ_${Math.random().toString(36).slice(2, 8)}`,
        name: 'Custom Read',
        isSystem: false,
      },
    });
    await prisma.rolePermission.create({
      data: { roleId: role.id, permissionId: perm.id },
    });
    await assignRole(pid, role.id, IDS.company, { scopeType: 'COMPANY' });
    const tok = await login('mav-compscope@test.local');
    // Route gate needs PORTAL — MACHINE_READ alone fails the gate at 403.
    const denied = await api(tok, 'GET', '/machines/availability');
    expect(denied.status).toBe(403);
    // Give the same principal a portal grant at company scope — still no
    // operation coverage anywhere → empty set, never the whole fleet.
    const portalRole = await makeCustomPortalRole();
    await assignRole(pid, portalRole, IDS.company, { scopeType: 'COMPANY' });
    const res = await api(tok, 'GET', '/machines/availability');
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(0);
  });

  it('a scoped department-operation disable removes coverage at evaluation time', async () => {
    const deptOp = await prisma.departmentOperation.findFirstOrThrow({
      where: {
        companyId: IDS.company,
        departmentId: IDS.deptEng,
        operationKey: 'MACHINERY_AVAILABILITY_VIEW',
      },
    });
    await prisma.departmentOperation.update({
      where: { id: deptOp.id },
      data: { status: 'INACTIVE' },
    });
    try {
      const res = await api(tokens.requester, 'GET', '/machines/availability');
      expect(res.status).toBe(200);
      expect(res.body.items).toHaveLength(0);
    } finally {
      await prisma.departmentOperation.update({
        where: { id: deptOp.id },
        data: { status: 'ACTIVE' },
      });
    }
  });

  it('schedule reads require SCHEDULE_VIEW — availability coverage alone is not enough', async () => {
    const deptOp = await prisma.departmentOperation.findFirstOrThrow({
      where: {
        companyId: IDS.company,
        departmentId: IDS.deptEng,
        operationKey: 'MACHINERY_SCHEDULE_VIEW',
      },
    });
    await prisma.departmentOperation.update({
      where: { id: deptOp.id },
      data: { status: 'INACTIVE' },
    });
    try {
      const list = await api(tokens.requester, 'GET', '/machines/availability');
      expect(list.status).toBe(200);
      expect(list.body.items.length).toBeGreaterThan(0);
      const res = await api(
        tokens.requester,
        'GET',
        `/machines/${IDS.readyMachine}/schedule`,
      );
      expect(res.status).toBe(404); // coverage check fails closed
    } finally {
      await prisma.departmentOperation.update({
        where: { id: deptOp.id },
        data: { status: 'ACTIVE' },
      });
    }
  });

  it('schedule paginates the timeline with a stable cursor', async () => {
    const now = Date.now();
    const machine = await makeMachine(IDS.siteA, IDS.deptMachA);
    await makeAllocation(machine.id, 'RESERVED', new Date(now + DAY), new Date(now + 2 * DAY));
    await makeAllocation(
      machine.id,
      'RESERVED',
      new Date(now + 3 * DAY),
      new Date(now + 4 * DAY),
    );
    const p1 = await api(
      tokens.requester,
      'GET',
      `/machines/${machine.id}/schedule?limit=1`,
    );
    expect(p1.status).toBe(200);
    expect(p1.body.timeline).toHaveLength(1);
    expect(p1.body.nextCursor).not.toBeNull();
    const p2 = await api(
      tokens.requester,
      'GET',
      `/machines/${machine.id}/schedule?limit=1&cursor=${encodeURIComponent(p1.body.nextCursor)}`,
    );
    expect(p2.status).toBe(200);
    expect(p2.body.timeline).toHaveLength(1);
    expect(p2.body.timeline[0].allocationId).not.toBe(p1.body.timeline[0].allocationId);
    expect(p2.body.nextCursor).toBeNull(); // exhausted after page 2
    const bad = await api(
      tokens.requester,
      'GET',
      `/machines/${machine.id}/schedule?limit=1&cursor=garbage`,
    );
    expect(bad.status).toBe(422);
  });

  it('schedule rejects an inverted window consistently', async () => {
    const now = Date.now();
    const res = await api(
      tokens.requester,
      'GET',
      `/machines/${IDS.readyMachine}/schedule?from=${new Date(now + DAY).toISOString()}&to=${new Date(now).toISOString()}`,
    );
    expect(res.status).toBe(422);
  });
});

maybe('requester reconcile backfills (M1)', () => {
  it('backfills requester ops on non-Machinery departments, idempotently', async () => {
    const before = await prisma.departmentOperation.findMany({
      where: { companyId: IDS.company, departmentId: IDS.deptEng },
      select: { operationKey: true },
    });
    expect(new Set(before.map((r) => r.operationKey))).toEqual(
      new Set(MACHINERY_REQUESTER_SEEDED_KEYS),
    );
    // Re-run: strictly additive, no error, no duplicates.
    await reconcileRequesterDepartmentOps(prisma);
    const after = await prisma.departmentOperation.findMany({
      where: { companyId: IDS.company, departmentId: IDS.deptEng },
      select: { operationKey: true },
    });
    expect(after).toHaveLength(before.length);
  });

  it('preserves a deliberate disable on re-run', async () => {
    await prisma.departmentOperation.update({
      where: {
        companyId_departmentId_operationKey: {
          companyId: IDS.company,
          departmentId: IDS.deptEng,
          operationKey: 'MACHINERY_REQUEST_SUBMIT',
        },
      },
      data: { status: 'INACTIVE' },
    });
    await reconcileRequesterDepartmentOps(prisma);
    const row = await prisma.departmentOperation.findFirst({
      where: {
        companyId: IDS.company,
        departmentId: IDS.deptEng,
        operationKey: 'MACHINERY_REQUEST_SUBMIT',
      },
    });
    expect(row?.status).toBe('INACTIVE');
    // restore for other tests
    await prisma.departmentOperation.update({
      where: {
        companyId_departmentId_operationKey: {
          companyId: IDS.company,
          departmentId: IDS.deptEng,
          operationKey: 'MACHINERY_REQUEST_SUBMIT',
        },
      },
      data: { status: 'ACTIVE' },
    });
  });

  it('backfills placement-stamped requester roles for eligible members', async () => {
    // Fresh principal + member WITHOUT the fixture's manual placement grant —
    // reconcile must create exactly one PLACEMENT row at the dept's scope.
    const pid = await makePrincipal('mav-backfill@test.local');
    const emp = await makeEmployee(IDS.company, pid, 'MAV-BF');
    await prisma.departmentMembership.create({
      data: { companyId: IDS.company, employeeId: emp, departmentId: IDS.deptEng, isPrimary: true },
    });
    const changed = await reconcileRequesterPlacements(prisma);
    expect(changed).toBeGreaterThanOrEqual(1);
    const rows = await prisma.roleAssignment.findMany({
      where: { companyId: IDS.company, principalId: pid },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      grantedVia: 'PLACEMENT',
      scopeType: 'SITE',
      siteId: IDS.siteA,
    });
    // Idempotent re-run.
    const again = await reconcileRequesterPlacements(prisma);
    expect(
      await prisma.roleAssignment.count({
        where: { companyId: IDS.company, principalId: pid },
      }),
    ).toBe(1);
    expect(again).toBe(0);
  });

  it('never backfills placement rows for ended memberships', async () => {
    const pid = await makePrincipal('mav-ended@test.local');
    const emp = await makeEmployee(IDS.company, pid, 'MAV-END');
    await prisma.departmentMembership.create({
      data: {
        companyId: IDS.company,
        employeeId: emp,
        departmentId: IDS.deptEng,
        isPrimary: true,
        startedAt: new Date(Date.now() - 10 * DAY),
        endedAt: new Date(Date.now() - DAY),
      },
    });
    await reconcileRequesterPlacements(prisma);
    expect(
      await prisma.roleAssignment.count({
        where: { companyId: IDS.company, principalId: pid },
      }),
    ).toBe(0);
  });

  it('does not touch machinery departments or foreign keys', async () => {
    const machOps = await prisma.departmentOperation.count({
      where: { companyId: IDS.company, departmentId: IDS.deptMachA },
    });
    await reconcileRequesterDepartmentOps(prisma);
    expect(
      await prisma.departmentOperation.count({
        where: { companyId: IDS.company, departmentId: IDS.deptMachA },
      }),
    ).toBe(machOps);
    // Rival tenant untouched.
    expect(
      await prisma.departmentOperation.count({ where: { companyId: IDS.companyB } }),
    ).toBe(0);
  });
});

maybe('booking database constraints (M1)', () => {
  it('rejects overlapping planned allocations on the same machine', async () => {
    const now = Date.now();
    await makeAllocation(
      IDS.readyMachine,
      'RESERVED',
      new Date(now + 10 * DAY),
      new Date(now + 11 * DAY),
    );
    await expect(
      makeAllocation(
        IDS.readyMachine,
        'RESERVED',
        new Date(now + 10 * DAY + HOUR),
        new Date(now + 12 * DAY),
      ),
    ).rejects.toThrow();
  });

  it('allows adjacent (touching) intervals', async () => {
    const now = Date.now();
    const start = new Date(now + 20 * DAY);
    const mid = new Date(now + 21 * DAY);
    await makeAllocation(IDS.readyMachine, 'RESERVED', start, mid);
    await expect(
      makeAllocation(IDS.readyMachine, 'RESERVED', mid, new Date(now + 22 * DAY)),
    ).resolves.toBeTruthy();
  });

  it('enforces one open custodian per machine outside planned bounds', async () => {
    const m = await makeMachine(IDS.siteA, IDS.deptMachA);
    const now = Date.now();
    await makeAllocation(m.id, 'IN_USE', new Date(now - 3 * DAY), new Date(now - DAY));
    // A second open custody on the same machine must fail even in a
    // non-overlapping planned window — the unique index, not the range.
    await expect(
      makeAllocation(m.id, 'IN_USE', new Date(now + 30 * DAY), new Date(now + 31 * DAY)),
    ).rejects.toThrow();
  });

  it('enforces one open operation per operator across machines', async () => {
    const m1 = await makeMachine(IDS.siteA, IDS.deptMachA);
    const m2 = await makeMachine(IDS.siteA, IDS.deptMachA);
    const now = Date.now();
    await makeAllocation(m1.id, 'IN_USE', new Date(now - 2 * DAY), new Date(now + DAY), {
      operatorEmployeeId: IDS.requesterEmployee,
    });
    await expect(
      makeAllocation(m2.id, 'HANDED_OVER', new Date(now + 5 * DAY), new Date(now + 6 * DAY), {
        operatorEmployeeId: IDS.requesterEmployee,
      }),
    ).rejects.toThrow();
  });
});
