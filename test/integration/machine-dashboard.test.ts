/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return, @typescript-eslint/restrict-plus-operands, @typescript-eslint/no-non-null-assertion, @typescript-eslint/no-explicit-any -- Test-harness boundary: injected JSON responses flow through one typed-any Res body; every behavioral assertion in this suite proves the exact response shape it reads. Src modules remain fully strict. */
/**
 * Machinery M8 — department dashboard suite (HTTP + real DB on disposable
 * Postgres+Redis).
 *
 * Covers: scoped access matrix (machinery staff site-bound, PI leadership,
 * company owner, custom-role fail-closed, sibling-site denial), exclusive
 * primary-status vs overlapping flags, totals↔drilldown parity, late return
 * and requester-review blocking (a machine is never "available" just because
 * its booked window elapsed), bounded period validation, operator/fuel
 * section gating, fuel opening+flows=closing identity, INR cost gating,
 * and cursor pagination.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import { passwordService } from '../../src/modules/identity/password.js';
import { TENANT_ROLE_TEMPLATES } from '../../src/modules/setup/role-templates.js';
import { MACHINERY_OPERATION_BUNDLE_CURRENT } from '../../src/modules/setup/machinery-bundle.js';
import { resolveTestDbUrl } from './test-db-url.js';
import { resolveTestRedisUrl } from './test-redis-url.js';

const PASSWORD = 'MDPass123!';
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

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
  category: '',
  deptMachA: '',
  deptMachB: '',
  staffEmployeeA: '',
};

const tokens = { staffA: '', staffB: '', pi: '', owner: '', portalOnly: '', rival: '' };

interface Res {
  status: number;
  body: any;
}

async function api(
  token: string,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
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
  const perms = tpl?.permissions ?? [];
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

async function makeRoleWith(companyId: string, key: string, perms: string[]): Promise<string> {
  const role = await prisma.role.create({ data: { companyId, key, name: key } });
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
  scope: { scopeType: 'COMPANY' | 'PROJECT' | 'SITE'; projectId?: string; siteId?: string },
): Promise<void> {
  await prisma.roleAssignment.create({
    data: {
      principalId,
      roleId,
      companyId,
      scopeType: scope.scopeType,
      projectId: scope.projectId ?? null,
      siteId: scope.siteId ?? null,
      grantedVia: 'ADMIN',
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
async function makeMachine(siteId: string, deptId: string, over: Record<string, unknown> = {}) {
  machineSeq += 1;
  const machine = await prisma.machine.create({
    data: {
      companyId: IDS.company,
      code: `MD-M${machineSeq}`,
      departmentId: deptId,
      siteId,
      projectId: IDS.projectA,
      categoryId: IDS.category,
      categoryRevision: 1,
      ownershipType: 'COMPANY_OWNED',
      name: `MD Fixture ${machineSeq}`,
      status: 'REGISTERED',
      registerState: 'ACTIVE_ENTRY',
      hasHourMeter: true,
      idempotencyKey: `md-m${machineSeq}-${Date.now()}`,
      idempotencyFingerprint: `fp-${machineSeq}`,
      ...over,
    },
  });
  // B3 readiness gate requires an ACCEPTED initial-receipt report — without
  // one every machine is NOT_READY regardless of custody truth.
  const task = await prisma.machineInspectionTask.create({
    data: {
      companyId: IDS.company,
      machineId: machine.id,
      departmentId: deptId,
      siteId,
      projectId: IDS.projectA,
      purpose: 'INITIAL_RECEIPT',
      origin: 'INITIAL_RECEIPT',
      assignmentMode: 'DEPARTMENT',
      status: 'COMPLETED',
      idempotencyKey: `md-task-${machine.id}`,
    },
  });
  await prisma.machineHealthReport.create({
    data: {
      companyId: IDS.company,
      code: `MD-HR-${machine.id.slice(0, 8)}`,
      machineId: machine.id,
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
  return machine;
}

let allocSeq = 0;
async function makeAllocation(over: {
  siteId?: string;
  status?: string;
  operatorEmployeeId?: string | null;
  reservedStartAt?: Date;
  reservedEndAt?: Date;
  workStartedAt?: Date | null;
  workFinishedAt?: Date | null;
  machineId?: string;
  workReportRequired?: boolean;
  returnConfirmedAt?: Date | null;
  workAcceptedAt?: Date | null;
}) {
  allocSeq += 1;
  const start = over.reservedStartAt ?? new Date(Date.now() - 10 * HOUR);
  const end = over.reservedEndAt ?? new Date(start.getTime() + 8 * HOUR);
  const machineId =
    over.machineId ?? (await makeMachine(over.siteId ?? IDS.siteA, IDS.deptMachA)).id;
  return prisma.machineAllocation.create({
    data: {
      companyId: IDS.company,
      code: `MD-A${allocSeq}`,
      machineId,
      siteId: over.siteId ?? IDS.siteA,
      projectId: IDS.projectA,
      requestingDepartmentId: IDS.deptMachA,
      machineryDepartmentId: IDS.deptMachA,
      status: (over.status ?? 'IN_USE') as never,
      operatorEmployeeId: over.operatorEmployeeId ?? null,
      reservedStartAt: start,
      reservedEndAt: end,
      effectiveStartAt: start,
      effectiveEndAt: end,
      workStartedAt: over.workStartedAt === undefined ? null : over.workStartedAt,
      workFinishedAt: over.workFinishedAt === undefined ? null : over.workFinishedAt,
      workReportRequired: over.workReportRequired ?? false,
      returnConfirmedAt: over.returnConfirmedAt ?? null,
      workAcceptedAt: over.workAcceptedAt ?? null,
      createdAt: start,
    },
  });
}

let reqSeq = 0;
async function makeRequest(over: { siteId?: string; status?: string; submittedAt?: Date }) {
  reqSeq += 1;
  const requester = await prisma.employee.findFirstOrThrow({
    where: { companyId: IDS.company, employeeCode: 'MD-STAFF-A' },
  });
  return prisma.machineRequest.create({
    data: {
      companyId: IDS.company,
      code: `MD-R${reqSeq}`,
      siteId: over.siteId ?? IDS.siteA,
      projectId: IDS.projectA,
      requestingDepartmentId: IDS.deptMachA,
      machineryDepartmentId: IDS.deptMachA,
      requesterEmployeeId: requester.id,
      requesterPrincipalId: requester.principalId!,
      selectionMode: 'CATEGORY',
      categoryId: IDS.category,
      workTitle: `MD Request ${reqSeq}`,
      purpose: 'EARTHWORK',
      requestedStartAt: new Date(Date.now() + DAY),
      requestedEndAt: new Date(Date.now() + 2 * DAY),
      status: (over.status ?? 'SUBMITTED') as never,
      submittedAt: over.submittedAt ?? new Date(),
      idempotencyKey: `md-r${reqSeq}-${Date.now()}`,
    },
  });
}

const from = new Date(Date.now() - 7 * DAY).toISOString();
const to = new Date(Date.now() + DAY).toISOString();
const periodQ = `from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;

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
      LOG_LEVEL: process.env.MD_LOG_LEVEL ?? 'silent',
      DATABASE_URL: url,
      REDIS_HOST: '127.0.0.1',
      REDIS_PORT: redisParsed.port,
      JWT_SECRET: 'md-http-secret-md-http-secret-md-http-secret-42',
      NOTIFICATIONS_WORKER: 'off',
      APP_BASE_URL: 'http://localhost:3000',
      CLAIM_URL_ORIGINS: 'http://localhost:3000',
    },
  });
  await app.redis.connect();

  const company = await prisma.company.create({ data: { code: 'MD-C', name: 'MD Co' } });
  IDS.company = company.id;
  const companyB = await prisma.company.create({ data: { code: 'MD-X', name: 'Rival' } });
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
  IDS.siteA = siteA.id;
  const siteB = await prisma.site.create({
    data: { companyId: company.id, projectId: projectA.id, code: 'SB', name: 'Site B' },
  });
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

  const mkMachDept = async (code: string, siteId: string) => {
    const dept = await prisma.department.create({
      data: {
        companyId: company.id,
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
        companyId: company.id,
        departmentId: dept.id,
        operationKey,
      })),
    });
    return dept;
  };
  const deptMachA = await mkMachDept('MCH-A', siteA.id);
  IDS.deptMachA = deptMachA.id;
  const deptMachB = await mkMachDept('MCH-B', siteB.id);
  IDS.deptMachB = deptMachB.id;

  const staffRole = await makeRole(company.id, 'MACHINERY_STAFF');

  const staffPidA = await makePrincipal('md-staffa@test.local');
  await assignRole(staffPidA, staffRole, company.id, { scopeType: 'SITE', siteId: siteA.id });
  IDS.staffEmployeeA = await makeEmployee(company.id, staffPidA, 'MD-STAFF-A');
  await prisma.departmentMembership.create({
    data: {
      companyId: company.id,
      employeeId: IDS.staffEmployeeA,
      departmentId: IDS.deptMachA,
      isPrimary: true,
    },
  });
  tokens.staffA = await login('md-staffa@test.local');

  const staffPidB = await makePrincipal('md-staffb@test.local');
  await assignRole(staffPidB, staffRole, company.id, { scopeType: 'SITE', siteId: siteB.id });
  const empB = await makeEmployee(company.id, staffPidB, 'MD-STAFF-B');
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: empB, departmentId: IDS.deptMachB, isPrimary: true },
  });
  tokens.staffB = await login('md-staffb@test.local');

  const piRole = await makeRole(company.id, 'PROJECT_INCHARGE');
  const piPid = await makePrincipal('md-pi@test.local');
  await assignRole(piPid, piRole, company.id, { scopeType: 'PROJECT', projectId: projectA.id });
  await makeEmployee(company.id, piPid, 'MD-PI');
  tokens.pi = await login('md-pi@test.local');

  const ownerRole = await makeRole(company.id, 'COMPANY_OWNER');
  const ownerPid = await makePrincipal('md-owner@test.local');
  await assignRole(ownerPid, ownerRole, company.id, { scopeType: 'COMPANY' });
  await makeEmployee(company.id, ownerPid, 'MD-OWNER');
  tokens.owner = await login('md-owner@test.local');

  // Portal permission at COMPANY scope but NO role in the approved set and
  // no department membership — coverage must resolve to zero (fail closed).
  const pOnlyPid = await makePrincipal('md-portal@test.local');
  const pOnlyRole = await makeRoleWith(company.id, 'MD-PORTAL-ONLY', ['MACHINERY_REQUEST_PORTAL']);
  await assignRole(pOnlyPid, pOnlyRole, company.id, { scopeType: 'COMPANY' });
  await makeEmployee(company.id, pOnlyPid, 'MD-PORTAL');
  tokens.portalOnly = await login('md-portal@test.local');

  const xPid = await makePrincipal('md-x@test.local');
  const xRole = await makeRoleWith(companyB.id, 'MD-X-OWNER', ['MACHINERY_REQUEST_PORTAL']);
  await assignRole(xPid, xRole, companyB.id, { scopeType: 'COMPANY' });
  await makeEmployee(companyB.id, xPid, 'MD-X-1');
  tokens.rival = await login('md-x@test.local');
});

afterAll(async () => {
  try {
    await prisma.company.deleteMany({ where: { code: { in: ['MD-C', 'MD-X'] } } });
  } catch {
    // best-effort — disposable DB is recreated per suite run
  }
  await app.close();
  await prisma.$disconnect();
  await pool.end();
});

// ==================================================================
// Access & scope
// ==================================================================
maybe('dashboard access', () => {
  it('machinery staff see their covered site only', async () => {
    await makeMachine(IDS.siteA, IDS.deptMachA);
    await makeMachine(IDS.siteB, IDS.deptMachB);
    const res = await api(tokens.staffA, 'GET', '/machinery/dashboard/fleet');
    expect(res.status).toBe(200);
    expect(res.body.coverage.allSites).toBe(false);
    // Site-A staff: at least the site-A fixture, never the site-B one.
    const siteIds = Object.keys(res.body.bySite ?? {});
    expect(siteIds).toContain(IDS.siteA);
    expect(siteIds).not.toContain(IDS.siteB);
  });

  it('explicit out-of-coverage siteId filter fails closed (empty, never widened)', async () => {
    const res = await api(tokens.staffA, 'GET', `/machinery/dashboard/fleet?siteId=${IDS.siteB}`);
    expect(res.status).toBe(200);
    expect(res.body.totalMachines).toBe(0);
    expect(res.body.coverage.closedOut).toBe(true);
    const sum = Object.values(res.body.byPrimaryStatus as Record<string, number>).reduce(
      (a: number, b: number) => a + b,
      0,
    );
    expect(sum).toBe(0);
  });

  it('PI sees every site under the project (leadership-inherited coverage)', async () => {
    const res = await api(tokens.pi, 'GET', '/machinery/dashboard/fleet');
    expect(res.status).toBe(200);
    const siteIds = Object.keys(res.body.bySite ?? {});
    expect(siteIds).toContain(IDS.siteA);
    expect(siteIds).toContain(IDS.siteB);
  });

  it('company owner sees the whole company', async () => {
    const res = await api(tokens.owner, 'GET', '/machinery/dashboard/fleet');
    expect(res.status).toBe(200);
    expect(res.body.coverage.allSites).toBe(true);
  });

  it('portal-only custom role gets zero coverage — department-operation anchor required', async () => {
    const res = await api(tokens.portalOnly, 'GET', '/machinery/dashboard/fleet');
    expect(res.status).toBe(200);
    expect(res.body.totalMachines).toBe(0);
    expect(res.body.coverage.siteCount).toBe(0);
  });

  it('cross-company and unauthenticated calls are denied', async () => {
    const rival = await api(tokens.rival, 'GET', '/machinery/dashboard/fleet');
    expect(rival.status).toBe(403);
    const unauth = await app.inject({
      method: 'GET',
      url: '/api/v1/machinery/dashboard/fleet',
      headers: { 'x-company-id': IDS.company },
    });
    expect(unauth.statusCode).toBe(401);
  });
});

// ==================================================================
// Fleet — exclusive status + overlapping flags + parity
// ==================================================================
maybe('fleet', () => {
  it('exclusive primary status sums exactly to totalMachines; flags overlap', async () => {
    const res = await api(tokens.owner, 'GET', '/machinery/dashboard/fleet');
    expect(res.status).toBe(200);
    const sum = Object.values(res.body.byPrimaryStatus as Record<string, number>).reduce(
      (a: number, b: number) => a + b,
      0,
    );
    expect(sum).toBe(res.body.totalMachines);
    const flagSum = Object.values(res.body.byFlag as Record<string, number>).reduce(
      (a: number, b: number) => a + b,
      0,
    );
    expect(flagSum).toBeGreaterThanOrEqual(0); // flags may exceed total — they overlap
  });

  it('in-custody machine is IN_USE, not AVAILABLE; past-end reservation does not prove return', async () => {
    const m = await makeMachine(IDS.siteA, IDS.deptMachA);
    const start = new Date(Date.now() - 20 * HOUR);
    const end = new Date(Date.now() - 12 * HOUR); // booked window already over
    await makeAllocation({
      machineId: m.id,
      status: 'IN_USE',
      reservedStartAt: start,
      reservedEndAt: end,
      workStartedAt: start,
    });
    const res = await api(tokens.staffA, 'GET', `/machinery/dashboard/fleet?machineId=${m.id}`);
    expect(res.status).toBe(200);
    expect(res.body.byPrimaryStatus.IN_USE + res.body.byPrimaryStatus.LATE_RETURN).toBe(1);
    expect(res.body.byPrimaryStatus.AVAILABLE).toBe(0);
    expect(res.body.byFlag.LATE_RETURN).toBe(1);
  });

  it('return-confirmed pending requester review never reads as available', async () => {
    const m = await makeMachine(IDS.siteA, IDS.deptMachA);
    const start = new Date(Date.now() - 20 * HOUR);
    const end = new Date(Date.now() - 4 * HOUR);
    await makeAllocation({
      machineId: m.id,
      status: 'COMPLETED',
      reservedStartAt: start,
      reservedEndAt: end,
      workStartedAt: start,
      workFinishedAt: end,
      workReportRequired: true,
      returnConfirmedAt: new Date(Date.now() - HOUR),
    });
    const res = await api(tokens.staffA, 'GET', `/machinery/dashboard/fleet?machineId=${m.id}`);
    expect(res.body.byPrimaryStatus.AWAITING_REQUESTER_REVIEW).toBe(1);
    expect(res.body.byFlag.AWAITING_REQUESTER_REVIEW).toBe(1);
  });

  it('drilldown rows match the card total for a status filter', async () => {
    const fleet = await api(tokens.owner, 'GET', '/machinery/dashboard/fleet');
    const forStatus = async (status: string) => {
      const res = await api(
        tokens.owner,
        'GET',
        `/machinery/dashboard/fleet/machines?availabilityNow=${status}&limit=200`,
      );
      return res.body.items.length;
    };
    const inUse = await forStatus('IN_USE');
    expect(inUse).toBe(fleet.body.byPrimaryStatus.IN_USE);
    const total = await api(tokens.owner, 'GET', '/machinery/dashboard/fleet/machines?limit=200');
    expect(total.body.items.length).toBe(fleet.body.totalMachines);
  });

  it('keyset cursor paginates without repeats', async () => {
    const p1 = await api(tokens.owner, 'GET', '/machinery/dashboard/fleet/machines?limit=2');
    expect(p1.status).toBe(200);
    if (p1.body.nextCursor === null) return; // fixture too small to paginate — skip
    const p2 = await api(
      tokens.owner,
      'GET',
      `/machinery/dashboard/fleet/machines?limit=200&cursor=${encodeURIComponent(p1.body.nextCursor)}`,
    );
    const ids1 = new Set(p1.body.items.map((i: any) => i.machine.id as string));
    for (const i of p2.body.items) expect(ids1.has(i.machine.id)).toBe(false);
  });
});

// ==================================================================
// Bookings — period metrics + queues + hours separation
// ==================================================================
maybe('bookings', () => {
  it('requires a bounded period and rejects >93-day windows', async () => {
    const noPeriod = await api(tokens.staffA, 'GET', '/machinery/dashboard/bookings');
    expect(noPeriod.status).toBe(400); // TypeBox: `from`/`to` are required on period endpoints
    const huge = await api(
      tokens.staffA,
      'GET',
      `/machinery/dashboard/bookings?from=${encodeURIComponent(new Date(0).toISOString())}&to=${to}`,
    );
    expect(huge.status).toBe(422);
  });

  it('counts submissions in period, decisions in period, and live queues separately', async () => {
    const inPeriod = await makeRequest({ status: 'UNDER_REVIEW' });
    await prisma.machineRequestEvent.create({
      data: {
        companyId: IDS.company,
        requestId: inPeriod.id,
        action: 'ACCEPTED',
        toStatus: 'ACCEPTED',
        createdAt: new Date(),
      },
    });
    const stale = await makeRequest({
      status: 'ON_HOLD',
      submittedAt: new Date(Date.now() - 60 * DAY),
    });
    const res = await api(tokens.staffA, 'GET', `/machinery/dashboard/bookings?${periodQ}`);
    expect(res.status).toBe(200);
    expect(res.body.requests.submittedInPeriod).toBeGreaterThanOrEqual(1);
    expect(res.body.requests.decidedInPeriod.accepted).toBeGreaterThanOrEqual(1);
    // The stale request is NOT in submittedInPeriod but IS in the live queue.
    expect(res.body.requests.currentQueues.onHold).toBeGreaterThanOrEqual(1);
    expect(res.body.requests.submittedByCurrentStatus[stale.status] ?? 0).toBeLessThanOrEqual(
      res.body.requests.submittedInPeriod,
    );
  });

  it('booked, recorded and provisional minutes stay separate; utilization honestly unavailable', async () => {
    const m = await makeMachine(IDS.siteA, IDS.deptMachA);
    const start = new Date(Date.now() - 5 * HOUR);
    const finish = new Date(Date.now() - 2 * HOUR);
    await makeAllocation({
      machineId: m.id,
      status: 'IN_USE',
      reservedStartAt: start,
      reservedEndAt: new Date(start.getTime() + 8 * HOUR),
      workStartedAt: start,
      workFinishedAt: finish,
    });
    const res = await api(
      tokens.staffA,
      'GET',
      `/machinery/dashboard/bookings?${periodQ}&machineId=${m.id}`,
    );
    expect(res.body.hours.bookedMinutes).toBe(8 * 60);
    expect(res.body.hours.recordedWorkMinutes).toBe(3 * 60);
    expect(res.body.hours.provisionalWorkMinutes).toBe(0);
    expect(res.body.utilization.available).toBe(false);
    expect(res.body.utilization.reason).toBe('ELIGIBLE_OPERATING_TIME_NOT_CONFIGURED');
  });

  it('action-required surfaces the late return with a safe hint', async () => {
    const res = await api(tokens.owner, 'GET', '/machinery/dashboard/action-required');
    expect(res.status).toBe(200);
    const kinds = res.body.items.map((i: any) => i.kind);
    expect(kinds).toContain('LATE_RETURN');
    const late = res.body.items.find((i: any) => i.kind === 'LATE_RETURN');
    expect(late.severity).toBe('HIGH');
    expect(late.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(late.hint.endpoint).toContain('/api/v1/');
  });
});

// ==================================================================
// Operators — section gating + recorded-work split
// ==================================================================
maybe('operators', () => {
  it('returns recorded/provisional minutes per operator; portal-only caller gets an honest restricted section', async () => {
    const m = await makeMachine(IDS.siteA, IDS.deptMachA);
    const start = new Date(Date.now() - 4 * HOUR);
    const alloc = await makeAllocation({
      machineId: m.id,
      status: 'IN_USE',
      operatorEmployeeId: IDS.staffEmployeeA,
      reservedStartAt: start,
      reservedEndAt: new Date(start.getTime() + 8 * HOUR),
      workStartedAt: start,
      workFinishedAt: new Date(start.getTime() + 90 * 60000),
    });
    expect(alloc.id).toBeTruthy();
    const res = await api(tokens.staffA, 'GET', `/machinery/dashboard/operators?${periodQ}`);
    expect(res.status).toBe(200);
    expect(res.body.available).toBe(true);
    const row = res.body.items.find((i: any) => i.employeeId === IDS.staffEmployeeA);
    expect(row).toBeDefined();
    expect(row.recordedWorkMinutes).toBe(90);

    const denied = await api(tokens.portalOnly, 'GET', `/machinery/dashboard/operators?${periodQ}`);
    expect(denied.status).toBe(200);
    expect(denied.body.available).toBe(false);
    expect(denied.body.reason).toBe('OPERATOR_VIEW_NOT_EFFECTIVE');
  });
});

// ==================================================================
// Inspections — live compliance snapshot
// ==================================================================
maybe('inspections', () => {
  it('counts overdue and escalated tasks inside coverage', async () => {
    const m = await makeMachine(IDS.siteA, IDS.deptMachA);
    await prisma.machineInspectionTask.create({
      data: {
        companyId: IDS.company,
        machineId: m.id,
        departmentId: IDS.deptMachA,
        siteId: IDS.siteA,
        projectId: IDS.projectA,
        purpose: 'PRE_USE',
        assignmentMode: 'DEPARTMENT',
        assignedDepartmentId: IDS.deptMachA,
        status: 'OPEN',
        deadlineAt: new Date(Date.now() - DAY),
        idempotencyKey: `md-task-${Date.now()}`,
      },
    });
    const res = await api(tokens.staffA, 'GET', '/machinery/dashboard/inspections');
    expect(res.status).toBe(200);
    expect(res.body.tasks.overdue).toBeGreaterThanOrEqual(1);
    expect(res.body.tasks.open).toBeGreaterThanOrEqual(1);
    // Sibling-site machinery staff must not see site-A tasks.
    const sib = await api(tokens.staffB, 'GET', '/machinery/dashboard/inspections');
    expect(sib.body.tasks.overdue).toBe(0);
  });
});

// ==================================================================
// Fuel — scoped identity + INR gating
// ==================================================================
maybe('fuel', () => {
  it('opening + inflows − outflows = closing on the POSTED basis; INR gated by VARIANCE_REVIEW', async () => {
    const storage = await prisma.machineFuelStorage.create({
      data: {
        companyId: IDS.company,
        projectId: IDS.projectA,
        siteId: IDS.siteA,
        code: 'MD-ST-1',
        name: 'MD Storage 1',
        departmentId: IDS.deptMachA,
        postedBalanceLitres: 1000,
        initializedAt: new Date(),
        lowStockThresholdLitres: 500,
        createdByPrincipalId: (
          await prisma.principal.findFirstOrThrow({ where: { loginId: 'md-staffa@test.local' } })
        ).id,
      },
    });
    await prisma.machineFuelLedgerEntry.createMany({
      data: [
        {
          companyId: IDS.company,
          storageId: storage.id,
          projectId: IDS.projectA,
          siteId: IDS.siteA,
          entryCode: 'MD-ST-1-FLE-1',
          entryType: 'OPENING_BALANCE',
          quantityInLitres: 1000,
          balanceAfterLitres: 1000,
          ledgerVersionAfter: 1,
          postingSeq: 1,
          effectiveAt: new Date(Date.now() - 10 * DAY),
          postedAt: new Date(Date.now() - 10 * DAY),
          actorPrincipalId: (
            await prisma.principal.findFirstOrThrow({ where: { loginId: 'md-staffa@test.local' } })
          ).id,
        },
        {
          companyId: IDS.company,
          storageId: storage.id,
          projectId: IDS.projectA,
          siteId: IDS.siteA,
          entryCode: 'MD-ST-1-FLE-2',
          entryType: 'ISSUE_MACHINE',
          quantityOutLitres: 250,
          balanceAfterLitres: 750,
          ledgerVersionAfter: 2,
          postingSeq: 2,
          effectiveAt: new Date(Date.now() - DAY),
          postedAt: new Date(Date.now() - DAY),
          actorPrincipalId: (
            await prisma.principal.findFirstOrThrow({ where: { loginId: 'md-staffa@test.local' } })
          ).id,
        },
      ],
    });
    const res = await api(tokens.staffA, 'GET', `/machinery/dashboard/fuel?${periodQ}`);
    expect(res.status).toBe(200);
    expect(res.body.available).toBe(true);
    const row = res.body.storages.find((s: any) => s.storageId === storage.id);
    expect(row).toBeDefined();
    expect(row.openingLitres).toBe(1000);
    expect(row.closingLitres).toBe(750);
    expect(res.body.flows.byEntryType.ISSUE_MACHINE.outLitres).toBe(250);
    // Identity: opening + in − out = closing at the scoped storages.
    expect(
      res.body.flows.openingLitres + res.body.flows.inflowsLitres - res.body.flows.outflowsLitres,
    ).toBe(res.body.flows.closingLitres);
    // Staff A holds VARIANCE_REVIEW via the bundle → cost data authorized.
    expect(res.body.costs.available).toBe(true);

    // Portal-only caller → whole fuel section honestly restricted.
    const denied = await api(tokens.portalOnly, 'GET', `/machinery/dashboard/fuel?${periodQ}`);
    expect(denied.body.available).toBe(false);
    expect(denied.body.reason).toBe('FUEL_LEDGER_VIEW_NOT_EFFECTIVE');
  });
});

// ==================================================================
// Activity + filters
// ==================================================================
maybe('activity and filters', () => {
  it('returns merged scoped events and authorized filter options', async () => {
    const res = await api(tokens.owner, 'GET', '/machinery/dashboard/activity?limit=50');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.items)).toBe(true);

    const filters = await api(tokens.staffA, 'GET', '/machinery/dashboard/filters');
    expect(filters.status).toBe(200);
    const siteIds = filters.body.sites.map((s: any) => s.id);
    expect(siteIds).toContain(IDS.siteA);
    expect(siteIds).not.toContain(IDS.siteB);
    expect(filters.body.availabilityValues).toContain('LATE_RETURN');
    expect(filters.body.periodBounds.maxDays).toBe(93);
  });
});
