import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { buildApp } from '../../src/app.js';
import { passwordService } from '../../src/modules/identity/password.js';
import { TENANT_ROLE_TEMPLATES } from '../../src/modules/setup/role-templates.js';
import { TENANT_OWNER_PERMISSIONS } from '../../src/modules/setup/bootstrap.js';
import { MACHINERY_OPERATION_BUNDLE_V1, MACHINERY_OPERATION_BUNDLE_CURRENT } from '../../src/modules/setup/machinery-bundle.js';
import { resolveTestDbUrl } from './test-db-url.js';
import { resolveTestRedisUrl } from './test-redis-url.js';

// Machinery Phase 1 ACCEPTANCE journeys — real application routing, real
// authentication, real authorization, real PostgreSQL + Redis. No faked
// services: buildApp wires the production composition root; fixtures are
// seeded through prisma, then every journey step executes through HTTP with
// real login-issued JWTs. Disposable targets only (loopback guards).
const url = resolveTestDbUrl(process.env.TEST_DATABASE_URL);
const redisUrl = resolveTestRedisUrl(process.env.TEST_REDIS_URL);
const run = url === null || redisUrl === null ? it.skip : it;

const PASSWORD = 'Journey-Passw0rd!1';

let prisma: PrismaClient;
let pool: pg.Pool;
let app: FastifyInstance;

// ---------------------------------------------------------------------------
// HTTP helpers — real routing + real JWT auth.
// ---------------------------------------------------------------------------
async function api(
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  opts: { token?: string | undefined; companyId?: string | undefined; body?: unknown } = {},
) {
  const headers: Record<string, string> = {};
  if (opts.token !== undefined) headers.authorization = `Bearer ${opts.token}`;
  if (opts.companyId !== undefined) headers['x-company-id'] = opts.companyId;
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
  return { status: res.statusCode, body: json as never };
}

async function login(loginId: string): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { loginId, password: PASSWORD },
  });
  if (res.statusCode !== 200) {
    throw new Error(`login failed for ${loginId}: ${res.statusCode} ${res.body.slice(0, 200)}`);
  }
  const body = res.json() as { accessToken: string };
  return body.accessToken;
}

// ---------------------------------------------------------------------------
// Fixture graph
// ---------------------------------------------------------------------------
const T = `MJ${Date.now() % 100000}`;
// Fixture stores use definite-assignment class fields rather than
// Record<string,string> so strict noUncheckedIndexedAccess does not poison
// every read with undefined — keys are written in beforeAll or earlier
// sequential run() steps before any use.
class FixtureIds {
  company!: string;
  deptA!: string;
  deptB!: string;
  deptC!: string;
  ho!: string;
  leaveReq1!: string;
  leaveReqPi!: string;
  multiWorker!: string;
  ownerPrincipal!: string;
  pdEmployee!: string;
  pdPrincipal!: string;
  piBEmployee!: string;
  piEmployee!: string;
  piPrincipal!: string;
  projectA!: string;
  projectB!: string;
  roleEmp!: string;
  roleOwner!: string;
  rolePD!: string;
  rolePI!: string;
  session1!: string;
  siteA!: string;
  siteB!: string;
  siteC!: string;
  worker1!: string;
  worker1Claim!: string;
  worker2!: string;
  worker3!: string;
}
class FixtureTokens {
  owner!: string;
  pi!: string;
  pd!: string;
  worker1!: string;
  piB!: string;
}
const IDS = new FixtureIds();
const tokens = new FixtureTokens();

async function seedPermissions(): Promise<Map<string, string>> {
  const keys = new Set<string>();
  for (const tpl of TENANT_ROLE_TEMPLATES) for (const p of tpl.permissions) keys.add(p);
  for (const p of TENANT_OWNER_PERMISSIONS) keys.add(p);
  const map = new Map<string, string>();
  for (const key of keys) {
    const row = await prisma.permission.upsert({
      where: { key },
      create: { key, description: key },
      update: {},
    });
    map.set(key, row.id);
  }
  return map;
}

async function makeRole(
  companyId: string,
  key: string,
  permMap: Map<string, string>,
  ownerPerms?: readonly string[],
): Promise<string> {
  const tpl = TENANT_ROLE_TEMPLATES.find((t) => t.key === key);
  const perms = ownerPerms ?? tpl?.permissions ?? [];
  const role = await prisma.role.create({
    data: { companyId, key, name: tpl?.name ?? key, isSystem: true },
  });
  for (const p of perms) {
    const pid = permMap.get(p);
    if (pid === undefined) continue;
    await prisma.rolePermission.create({ data: { roleId: role.id, permissionId: pid } });
  }
  return role.id;
}

async function makePrincipal(loginId: string): Promise<string> {
  const passwordHash = await passwordService.hash(PASSWORD);
  const row = await prisma.principal.create({
    data: {
      type: 'USER',
      status: 'ACTIVE',
      loginId,
      loginIdType: 'EMAIL',
      passwordHash,
    },
  });
  return row.id;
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
    },
  });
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
      JWT_SECRET: 'journey-secret-journey-secret-journey-42',
      NOTIFICATIONS_WORKER: 'off',
      APP_BASE_URL: 'http://localhost:3000',
      CLAIM_URL_ORIGINS: 'http://localhost:3000',
    },
  });

  // The redis plugin lazy-connects only outside NODE_ENV=test; the
  // journey harness runs real login/session flows, so connect explicitly.
  await app.redis.connect();

  const permMap = await seedPermissions();

  // Tenant graph: HO → projectA (sites A+B) and projectB (site C, sibling).
  const company = await prisma.company.create({ data: { code: `${T}-C`, name: 'Journey Co' } });
  IDS.company = company.id;
  const ho = await prisma.headOffice.create({
    data: { companyId: company.id, code: 'HO', name: 'HO', isPrimary: true },
  });
  IDS.ho = ho.id;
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
  const projectB = await prisma.project.create({
    data: {
      companyId: company.id,
      headOfficeId: ho.id,
      code: 'PB',
      name: 'Project B',
      timezone: 'Asia/Kolkata',
    },
  });
  IDS.projectB = projectB.id;
  const siteA = await prisma.site.create({
    data: { companyId: company.id, projectId: projectA.id, code: 'SA', name: 'Site A' },
  });
  const siteB = await prisma.site.create({
    data: { companyId: company.id, projectId: projectA.id, code: 'SB', name: 'Site B' },
  });
  const siteC = await prisma.site.create({
    data: { companyId: company.id, projectId: projectB.id, code: 'SC', name: 'Site C' },
  });
  IDS.siteA = siteA.id;
  IDS.siteB = siteB.id;
  IDS.siteC = siteC.id;

  // Delegation flags ON for the scoped paths under test.
  await prisma.companyDelegationPolicy.create({
    data: {
      companyId: company.id,
      deptManage: true,
      placement: true,
      employeeOnboard: true,
      employeeInvite: true,
      memberSuspend: true,
      memberExit: true,
      operationManage: true,
    },
  });

  // Roles.
  IDS.roleOwner = await makeRole(company.id, 'COMPANY_OWNER', permMap, TENANT_OWNER_PERMISSIONS);
  IDS.rolePI = await makeRole(company.id, 'PROJECT_INCHARGE', permMap);
  IDS.rolePD = await makeRole(company.id, 'PROJECT_DIRECTOR', permMap);
  IDS.roleEmp = await makeRole(company.id, 'EMPLOYEE', permMap);

  // Owner principal.
  const ownerPid = await makePrincipal(`${T.toLowerCase()}-owner@j.test`);
  IDS.ownerPrincipal = ownerPid;
  await assignRole(ownerPid, IDS.roleOwner, company.id, { scopeType: 'COMPANY' });

  // PI + PD principals with employee records (leadership operation coverage
  // resolves principal → employee), assigned at projectA only.
  const piPid = await makePrincipal(`${T.toLowerCase()}-pi@j.test`);
  IDS.piPrincipal = piPid;
  const piEmp = await prisma.employee.create({
    data: {
      companyId: company.id,
      employeeCode: 'PI-1',
      displayName: 'PI One',
      status: 'ACTIVE',
      principalId: piPid,
    },
  });
  IDS.piEmployee = piEmp.id;
  await assignRole(piPid, IDS.rolePI, company.id, {
    scopeType: 'PROJECT',
    projectId: projectA.id,
  });

  const pdPid = await makePrincipal(`${T.toLowerCase()}-pd@j.test`);
  IDS.pdPrincipal = pdPid;
  const pdEmp = await prisma.employee.create({
    data: {
      companyId: company.id,
      employeeCode: 'PD-1',
      displayName: 'PD One',
      status: 'ACTIVE',
      principalId: pdPid,
    },
  });
  IDS.pdEmployee = pdEmp.id;
  await assignRole(pdPid, IDS.rolePD, company.id, {
    scopeType: 'PROJECT',
    projectId: projectA.id,
  });

  tokens.owner = await login(`${T.toLowerCase()}-owner@j.test`);
  tokens.pi = await login(`${T.toLowerCase()}-pi@j.test`);
  tokens.pd = await login(`${T.toLowerCase()}-pd@j.test`);
}, 120_000);

afterAll(async () => {
  if (app !== undefined) await app.close();
  if (prisma !== undefined) await prisma.$disconnect();
  if (pool !== undefined) await pool.end();
});

// ---------------------------------------------------------------------------
// Journeys 1-2: PI and PD each create + activate a MACHINERY department
// through the shared department API.
// ---------------------------------------------------------------------------
describe('J1/J2 — PI and PD create+activate machinery departments via shared API', () => {
  run('PI creates and activates dept at site A', async () => {
    const created = await api('POST', '/departments', {
      token: tokens.pi,
      companyId: IDS.company,
      body: {
        scopeType: 'SITE',
        scopeId: IDS.siteA,
        code: 'MCH-A',
        name: 'Machinery A',
        category: 'MACHINERY',
      },
    });
    expect([200, 201]).toContain(created.status);
    IDS.deptA = (created.body as { id: string }).id;
    const dept = created.body as { status: string; version: number };
    const activated = await api('POST', `/departments/${IDS.deptA}/status`, {
      token: tokens.pi,
      companyId: IDS.company,
      body: { to: 'ACTIVE', expectedVersion: dept.version },
    });
    expect([200, 201]).toContain(activated.status);
  });

  run('PD creates and activates dept at site B', async () => {
    const created = await api('POST', '/departments', {
      token: tokens.pd,
      companyId: IDS.company,
      body: {
        scopeType: 'SITE',
        scopeId: IDS.siteB,
        code: 'MCH-B',
        name: 'Machinery B',
        category: 'MACHINERY',
      },
    });
    expect([200, 201]).toContain(created.status);
    IDS.deptB = (created.body as { id: string }).id;
    const dept = created.body as { status: string; version: number };
    const activated = await api('POST', `/departments/${IDS.deptB}/status`, {
      token: tokens.pd,
      companyId: IDS.company,
      body: { to: 'ACTIVE', expectedVersion: dept.version },
    });
    expect([200, 201]).toContain(activated.status);
  });

  run('PI cannot create a department at sibling-project site C', async () => {
    const created = await api('POST', '/departments', {
      token: tokens.pi,
      companyId: IDS.company,
      body: {
        scopeType: 'SITE',
        scopeId: IDS.siteC,
        code: 'MCH-C',
        name: 'Machinery C',
        category: 'MACHINERY',
      },
    });
    expect([401, 403]).toContain(created.status);
  });

  run('J4 — dept A carries the complete current-version bundle', async () => {
    const rows = await prisma.departmentOperation.findMany({
      where: { companyId: IDS.company, departmentId: IDS.deptA, status: 'ACTIVE' },
      select: { operationKey: true },
    });
    const keys = new Set(rows.map((r) => r.operationKey));
    expect(keys.size).toBe(MACHINERY_OPERATION_BUNDLE_CURRENT.length);
    for (const key of MACHINERY_OPERATION_BUNDLE_V1) expect(keys.has(key)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// J3: PI onboards a new employee into dept A through the shared onboard API.
// ---------------------------------------------------------------------------
describe('J3 — PI onboards a new employee into machinery dept A', () => {
  run('PI onboard succeeds and employee is an ACTIVE member', async () => {
    const res = await api('POST', `/departments/${IDS.deptA}/onboard`, {
      token: tokens.pi,
      companyId: IDS.company,
      body: {
        displayName: 'Worker One',
        engagementType: 'DIRECT_EMPLOYEE',
        designation: 'Operator',
      },
    });
    expect([200, 201]).toContain(res.status);
    const emp = res.body as { employee?: { id: string }; id?: string; employeeId?: string };
    IDS.worker1 = emp.employee?.id ?? emp.id ?? emp.employeeId ?? '';
    expect(IDS.worker1).not.toBe('');
    const membership = await prisma.departmentMembership.findFirst({
      where: { companyId: IDS.company, employeeId: IDS.worker1, departmentId: IDS.deptA },
    });
    expect(membership).not.toBeNull();
  });

  run('PI cannot onboard into sibling-project scope (no dept there at all)', async () => {
    // Owner creates a machinery dept at site C (projectB — outside PI/PD grants).
    const created = await api('POST', '/departments', {
      token: tokens.owner,
      companyId: IDS.company,
      body: {
        scopeType: 'SITE',
        scopeId: IDS.siteC,
        code: 'MCH-C',
        name: 'Machinery C',
        category: 'MACHINERY',
      },
    });
    expect([200, 201]).toContain(created.status);
    IDS.deptC = (created.body as { id: string }).id;
    const res = await api('POST', `/departments/${IDS.deptC}/onboard`, {
      token: tokens.pi,
      companyId: IDS.company,
      body: { displayName: 'Intruder', engagementType: 'DIRECT_EMPLOYEE' },
    });
    expect([401, 403]).toContain(res.status);
  });
});

// ---------------------------------------------------------------------------
// J5: invite → claim → login → own profile through the shared auth API.
// ---------------------------------------------------------------------------
describe('J5 — invite, claim, login, own profile', () => {
  run('PI invites the onboarded worker (delegated machinery path)', async () => {
    const res = await api('POST', `/employees/${IDS.worker1}/invite`, {
      token: tokens.pi,
      companyId: IDS.company,
      body: { loginId: `${T.toLowerCase()}-w1@j.test`, loginIdType: 'EMAIL' },
    });
    expect([200, 201]).toContain(res.status);
    const invite = res.body as { claimCode?: string };
    expect(typeof invite.claimCode).toBe('string');
    IDS.worker1Claim = invite.claimCode ?? '';
  });

  run('worker claims the account through /auth/claim', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/claim',
      payload: { token: IDS.worker1Claim, password: PASSWORD },
    });
    expect([200, 201]).toContain(res.statusCode);
  });

  run('worker logs in and reads own profile', async () => {
    tokens.worker1 = await login(`${T.toLowerCase()}-w1@j.test`);
    const res = await api('GET', '/auth/me', { token: tokens.worker1, companyId: IDS.company });
    expect(res.status).toBe(200);
    const me = res.body as { employeeId?: string; employeeCode?: string };
    expect(me.employeeId ?? '').not.toBe('');
  });
});

// ---------------------------------------------------------------------------
// Read enforcement: MACHINERY_DEPARTMENT_VIEW / MACHINERY_TEAM_VIEW on the
// shared read surfaces — allow through coverage, deny after scoped disable,
// cross-department isolation, company-admin exemption.
// ---------------------------------------------------------------------------
describe('Read enforcement — department detail/list/members/team surfaces', () => {
  run('PI (leadership coverage) reads machinery dept A detail — allowed', async () => {
    const res = await api('GET', `/departments/${IDS.deptA}`, {
      token: tokens.pi,
      companyId: IDS.company,
    });
    expect(res.status).toBe(200);
  });

  run('PI reads dept A member roster — allowed', async () => {
    const res = await api('GET', `/departments/${IDS.deptA}/members`, {
      token: tokens.pi,
      companyId: IDS.company,
    });
    expect(res.status).toBe(200);
  });

  run('worker1 (member) reads dept A detail — allowed through membership coverage', async () => {
    const res = await api('GET', `/departments/${IDS.deptA}`, {
      token: tokens.worker1,
      companyId: IDS.company,
    });
    expect(res.status).toBe(200);
  });

  run('worker1 cannot browse the site team directory — existing baseline, no expansion', async () => {
    // The EMPLOYEE role carries no EMPLOYEE_READ grant: machinery coverage
    // must never silently widen the shared workforce directory. This pins
    // the pre-existing platform behavior, not a machinery relaxation.
    const res = await api('GET', `/org/sites/${IDS.siteA}/team`, {
      token: tokens.worker1,
      companyId: IDS.company,
    });
    expect([401, 403]).toContain(res.status);
  });

  run('worker1 reads dept A roster — allowed', async () => {
    const res = await api('GET', `/departments/${IDS.deptA}/members`, {
      token: tokens.worker1,
      companyId: IDS.company,
    });
    expect(res.status).toBe(200);
  });

  run('owner (company-wide) reads dept C detail — admin path exempt', async () => {
    const res = await api('GET', `/departments/${IDS.deptC}`, {
      token: tokens.owner,
      companyId: IDS.company,
    });
    expect(res.status).toBe(200);
  });

  run('PI cannot read dept C detail — outside project boundary entirely', async () => {
    const res = await api('GET', `/departments/${IDS.deptC}`, {
      token: tokens.pi,
      companyId: IDS.company,
    });
    expect([401, 403]).toContain(res.status);
  });

  run('disable DEPARTMENT_VIEW at dept A → PI detail read denied, list row filtered', async () => {
    const res = await api('POST', `/employees/${IDS.piEmployee}/operations/bulk-status`, {
      token: tokens.owner,
      companyId: IDS.company,
      body: { operationKeys: ['MACHINERY_DEPARTMENT_VIEW'], status: 'INACTIVE', departmentId: IDS.deptA },
    });
    expect([200, 201]).toContain(res.status);
    const detail = await api('GET', `/departments/${IDS.deptA}`, {
      token: tokens.pi,
      companyId: IDS.company,
    });
    expect([401, 403]).toContain(detail.status);
    const list = await api('GET', `/departments?siteId=${IDS.siteA}`, {
      token: tokens.pi,
      companyId: IDS.company,
    });
    expect(list.status).toBe(200);
    const rows = Array.isArray(list.body)
      ? (list.body as { id: string }[])
      : ((list.body as { items?: { id: string }[] }).items ?? []);
    expect(rows.some((r) => r.id === IDS.deptA)).toBe(false);
  });

  run('dept B detail still readable — disable at A never crosses the boundary', async () => {
    const detail = await api('GET', `/departments/${IDS.deptB}`, {
      token: tokens.pi,
      companyId: IDS.company,
    });
    expect(detail.status).toBe(200);
  });

  run('re-enable DEPARTMENT_VIEW at dept A → detail read restored', async () => {
    const res = await api('POST', `/employees/${IDS.piEmployee}/operations/bulk-status`, {
      token: tokens.owner,
      companyId: IDS.company,
      body: { operationKeys: ['MACHINERY_DEPARTMENT_VIEW'], status: 'ACTIVE', departmentId: IDS.deptA },
    });
    expect([200, 201]).toContain(res.status);
    const detail = await api('GET', `/departments/${IDS.deptA}`, {
      token: tokens.pi,
      companyId: IDS.company,
    });
    expect(detail.status).toBe(200);
  });

  run('disable TEAM_VIEW at dept A → member roster denied and team rows filtered', async () => {
    const res = await api('POST', `/employees/${IDS.piEmployee}/operations/bulk-status`, {
      token: tokens.owner,
      companyId: IDS.company,
      body: { operationKeys: ['MACHINERY_TEAM_VIEW'], status: 'INACTIVE', departmentId: IDS.deptA },
    });
    expect([200, 201]).toContain(res.status);
    const roster = await api('GET', `/departments/${IDS.deptA}/members`, {
      token: tokens.pi,
      companyId: IDS.company,
    });
    expect([401, 403]).toContain(roster.status);
    const team = await api('GET', `/org/sites/${IDS.siteA}/team`, {
      token: tokens.pi,
      companyId: IDS.company,
    });
    expect(team.status).toBe(200);
    const items = (team.body as { items?: { id: string }[] }).items;
    // worker1's only membership is machinery dept A — hidden entirely.
    expect((items ?? []).some((e) => e.id === IDS.worker1)).toBe(false);
  });

  run('re-enable TEAM_VIEW at dept A — roster and team rows restored', async () => {
    await api('POST', `/employees/${IDS.piEmployee}/operations/bulk-status`, {
      token: tokens.owner,
      companyId: IDS.company,
      body: { operationKeys: ['MACHINERY_TEAM_VIEW'], status: 'ACTIVE', departmentId: IDS.deptA },
    });
    const roster = await api('GET', `/departments/${IDS.deptA}/members`, {
      token: tokens.pi,
      companyId: IDS.company,
    });
    expect(roster.status).toBe(200);
    const team = await api('GET', `/org/sites/${IDS.siteA}/team`, {
      token: tokens.pi,
      companyId: IDS.company,
    });
    const items = (team.body as { items?: { id: string }[] }).items ?? [];
    expect(items.some((e) => e.id === IDS.worker1)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// J10-J12: operation disable blocks the mapped write API; re-enable restores;
// other-site independence. Uses the ONBOARD operation on dept A vs dept B.
// ---------------------------------------------------------------------------
describe('J10-J12 — write-operation enforcement through shared APIs', () => {
  run('baseline: PI onboard into dept A works (proven in J3) — disable ONBOARD at dept A', async () => {
    const res = await api('POST', `/employees/${IDS.piEmployee}/operations/bulk-status`, {
      token: tokens.owner,
      companyId: IDS.company,
      body: {
        operationKeys: ['MACHINERY_EMPLOYEE_ONBOARD'],
        status: 'INACTIVE',
        departmentId: IDS.deptA,
      },
    });
    expect([200, 201]).toContain(res.status);
  });

  run('J10 — PI onboard at dept A is now denied by the shared endpoint', async () => {
    const res = await api('POST', `/departments/${IDS.deptA}/onboard`, {
      token: tokens.pi,
      companyId: IDS.company,
      body: { displayName: 'Blocked Worker', engagementType: 'DIRECT_EMPLOYEE' },
    });
    expect(res.status).toBe(403);
    const body = res.body as { error?: { code?: string; message?: string } };
    expect(body.error?.code).toBe('OPERATION_NOT_ASSIGNED');
  });

  run('J12 — PI onboard at dept B still works — disables never cross departments', async () => {
    const res = await api('POST', `/departments/${IDS.deptB}/onboard`, {
      token: tokens.pi,
      companyId: IDS.company,
      body: { displayName: 'Worker Two', engagementType: 'DIRECT_EMPLOYEE' },
    });
    expect([200, 201]).toContain(res.status);
    const emp = res.body as { employee?: { id: string } };
    IDS.worker2 = emp.employee?.id ?? '';
  });

  run('J11 — re-enable ONBOARD at dept A restores the shared endpoint', async () => {
    const enable = await api('POST', `/employees/${IDS.piEmployee}/operations/bulk-status`, {
      token: tokens.owner,
      companyId: IDS.company,
      body: {
        operationKeys: ['MACHINERY_EMPLOYEE_ONBOARD'],
        status: 'ACTIVE',
        departmentId: IDS.deptA,
      },
    });
    expect([200, 201]).toContain(enable.status);
    const res = await api('POST', `/departments/${IDS.deptA}/onboard`, {
      token: tokens.pi,
      companyId: IDS.company,
      body: { displayName: 'Worker Three', engagementType: 'DIRECT_EMPLOYEE' },
    });
    expect([200, 201]).toContain(res.status);
    const emp = res.body as { employee?: { id: string } };
    IDS.worker3 = emp.employee?.id ?? '';
  });

  run('self-restoration prohibition: PI cannot re-enable own disabled operation', async () => {
    await api('POST', `/employees/${IDS.piEmployee}/operations/bulk-status`, {
      token: tokens.owner,
      companyId: IDS.company,
      body: {
        operationKeys: ['MACHINERY_EMPLOYEE_ONBOARD'],
        status: 'INACTIVE',
        departmentId: IDS.deptA,
      },
    });
    const self = await api('POST', `/employees/${IDS.piEmployee}/operations/bulk-status`, {
      token: tokens.pi,
      companyId: IDS.company,
      body: {
        operationKeys: ['MACHINERY_EMPLOYEE_ONBOARD'],
        status: 'ACTIVE',
        departmentId: IDS.deptA,
      },
    });
    expect([401, 403, 422]).toContain(self.status);
    // restore for subsequent tests — owner re-enables
    await api('POST', `/employees/${IDS.piEmployee}/operations/bulk-status`, {
      token: tokens.owner,
      companyId: IDS.company,
      body: {
        operationKeys: ['MACHINERY_EMPLOYEE_ONBOARD'],
        status: 'ACTIVE',
        departmentId: IDS.deptA,
      },
    });
  });
});

// ---------------------------------------------------------------------------
// Invite boundary verification (acceptance item 4).
// ---------------------------------------------------------------------------
describe('Invite boundary — categories, dates, statuses, multi-site', () => {
  run('unsupported category never authorizes delegated invite', async () => {
    // OPERATIONS-category dept at site A + member — not SAFETY/MACHINERY.
    const dept = await prisma.department.create({
      data: {
        companyId: IDS.company,
        scopeType: 'SITE',
        code: 'OPS-A',
        name: 'Ops A',
        status: 'ACTIVE',
        category: 'OPERATIONS',
        siteId: IDS.siteA,
      },
    });
    const emp = await prisma.employee.create({
      data: {
        companyId: IDS.company,
        employeeCode: 'OPW-1',
        displayName: 'Ops Worker',
        status: 'ACTIVE',
      },
    });
    await prisma.departmentMembership.create({
      data: {
        companyId: IDS.company,
        employeeId: emp.id,
        departmentId: dept.id,
        startedAt: new Date(Date.now() - 86_400_000),
      },
    });
    const res = await api('POST', `/employees/${emp.id}/invite`, {
      token: tokens.pi,
      companyId: IDS.company,
      body: { loginId: `${T.toLowerCase()}-ops@j.test`, loginIdType: 'EMAIL' },
    });
    expect([401, 403]).toContain(res.status);
  });

  run('SAFETY positive: delegated invite into a safety department still works', async () => {
    // Regression proof that the generalized gate did not expand or break the
    // original supported category — a SAFETY dept at site A inside PI boundary.
    const dept = await prisma.department.create({
      data: {
        companyId: IDS.company,
        scopeType: 'SITE',
        code: 'SAFE-A',
        name: 'Safety A',
        status: 'ACTIVE',
        category: 'SAFETY',
        siteId: IDS.siteA,
      },
    });
    const emp = await prisma.employee.create({
      data: {
        companyId: IDS.company,
        employeeCode: 'SAFE-1',
        displayName: 'Safety Worker',
        status: 'ACTIVE',
      },
    });
    await prisma.departmentMembership.create({
      data: {
        companyId: IDS.company,
        employeeId: emp.id,
        departmentId: dept.id,
        startedAt: new Date(Date.now() - 86_400_000),
      },
    });
    const res = await api('POST', `/employees/${emp.id}/invite`, {
      token: tokens.pi,
      companyId: IDS.company,
      body: { loginId: `${T.toLowerCase()}-safe@j.test`, loginIdType: 'EMAIL' },
    });
    expect([200, 201]).toContain(res.status);
  });

  run('future-dated membership does not authorize invite (effective-date gate)', async () => {
    const emp = await prisma.employee.create({
      data: {
        companyId: IDS.company,
        employeeCode: 'FUT-1',
        displayName: 'Future Worker',
        status: 'ACTIVE',
      },
    });
    await prisma.departmentMembership.create({
      data: {
        companyId: IDS.company,
        employeeId: emp.id,
        departmentId: IDS.deptA,
        startedAt: new Date(Date.now() + 7 * 86_400_000), // starts next week
      },
    });
    const res = await api('POST', `/employees/${emp.id}/invite`, {
      token: tokens.pi,
      companyId: IDS.company,
      body: { loginId: `${T.toLowerCase()}-fut@j.test`, loginIdType: 'EMAIL' },
    });
    expect([401, 403]).toContain(res.status);
  });

  run('already-ended membership does not authorize invite', async () => {
    const emp = await prisma.employee.create({
      data: {
        companyId: IDS.company,
        employeeCode: 'END-1',
        displayName: 'Ended Worker',
        status: 'ACTIVE',
      },
    });
    await prisma.departmentMembership.create({
      data: {
        companyId: IDS.company,
        employeeId: emp.id,
        departmentId: IDS.deptA,
        startedAt: new Date(Date.now() - 30 * 86_400_000),
        endedAt: new Date(Date.now() - 86_400_000), // ended yesterday
      },
    });
    const res = await api('POST', `/employees/${emp.id}/invite`, {
      token: tokens.pi,
      companyId: IDS.company,
      body: { loginId: `${T.toLowerCase()}-end@j.test`, loginIdType: 'EMAIL' },
    });
    expect([401, 403]).toContain(res.status);
  });

  run('membership ending in the future DOES authorize invite (still effective)', async () => {
    const emp = await prisma.employee.create({
      data: {
        companyId: IDS.company,
        employeeCode: 'FTE-1',
        displayName: 'Future End Worker',
        status: 'ACTIVE',
      },
    });
    await prisma.departmentMembership.create({
      data: {
        companyId: IDS.company,
        employeeId: emp.id,
        departmentId: IDS.deptA,
        startedAt: new Date(Date.now() - 86_400_000),
        endedAt: new Date(Date.now() + 7 * 86_400_000), // ends next week — still effective
      },
    });
    const res = await api('POST', `/employees/${emp.id}/invite`, {
      token: tokens.pi,
      companyId: IDS.company,
      body: { loginId: `${T.toLowerCase()}-fte@j.test`, loginIdType: 'EMAIL' },
    });
    expect([200, 201]).toContain(res.status);
  });

  run('inactive department membership does not authorize invite', async () => {
    const dept = await prisma.department.create({
      data: {
        companyId: IDS.company,
        scopeType: 'SITE',
        code: 'MCH-INA',
        name: 'Machinery Inactive',
        status: 'INACTIVE',
        category: 'MACHINERY',
        siteId: IDS.siteA,
      },
    });
    const emp = await prisma.employee.create({
      data: {
        companyId: IDS.company,
        employeeCode: 'INA-1',
        displayName: 'Inactive Dept Worker',
        status: 'ACTIVE',
      },
    });
    await prisma.departmentMembership.create({
      data: {
        companyId: IDS.company,
        employeeId: emp.id,
        departmentId: dept.id,
        startedAt: new Date(Date.now() - 86_400_000),
      },
    });
    const res = await api('POST', `/employees/${emp.id}/invite`, {
      token: tokens.pi,
      companyId: IDS.company,
      body: { loginId: `${T.toLowerCase()}-ina@j.test`, loginIdType: 'EMAIL' },
    });
    expect([401, 403]).toContain(res.status);
  });

  run('sibling-project membership: PI cannot invite projectB machinery member', async () => {
    const emp = await prisma.employee.create({
      data: {
        companyId: IDS.company,
        employeeCode: 'SIB-1',
        displayName: 'Sibling Worker',
        status: 'ACTIVE',
      },
    });
    await prisma.departmentMembership.create({
      data: {
        companyId: IDS.company,
        employeeId: emp.id,
        departmentId: IDS.deptC, // projectB site C — outside PI grant
        startedAt: new Date(Date.now() - 86_400_000),
      },
    });
    const res = await api('POST', `/employees/${emp.id}/invite`, {
      token: tokens.pi,
      companyId: IDS.company,
      body: { loginId: `${T.toLowerCase()}-sib@j.test`, loginIdType: 'EMAIL' },
    });
    expect([401, 403]).toContain(res.status);
  });

  run('multi-site employee: membership at dept A authorizes even with sibling membership', async () => {
    const emp = await prisma.employee.create({
      data: {
        companyId: IDS.company,
        employeeCode: 'MULTI-1',
        displayName: 'Multi Site Worker',
        status: 'ACTIVE',
      },
    });
    IDS.multiWorker = emp.id;
    // Sibling membership (unauthorized for PI) — must not block or authorize.
    await prisma.departmentMembership.create({
      data: {
        companyId: IDS.company,
        employeeId: emp.id,
        departmentId: IDS.deptC,
        startedAt: new Date(Date.now() - 86_400_000),
      },
    });
    // Authorized machinery membership at dept A.
    await prisma.departmentMembership.create({
      data: {
        companyId: IDS.company,
        employeeId: emp.id,
        departmentId: IDS.deptA,
        startedAt: new Date(Date.now() - 86_400_000),
      },
    });
    const res = await api('POST', `/employees/${emp.id}/invite`, {
      token: tokens.pi,
      companyId: IDS.company,
      body: { loginId: `${T.toLowerCase()}-multi@j.test`, loginIdType: 'EMAIL' },
    });
    expect([200, 201]).toContain(res.status);
  });

  run('machinery operation disable blocks delegated invite at that department', async () => {
    // worker3 is a member of dept A only; disable PI's INVITE op at dept A.
    await api('POST', `/employees/${IDS.piEmployee}/operations/bulk-status`, {
      token: tokens.owner,
      companyId: IDS.company,
      body: {
        operationKeys: ['MACHINERY_EMPLOYEE_INVITE'],
        status: 'INACTIVE',
        departmentId: IDS.deptA,
      },
    });
    const emp = await prisma.employee.create({
      data: {
        companyId: IDS.company,
        employeeCode: 'NOINV-1',
        displayName: 'No Invite Worker',
        status: 'ACTIVE',
      },
    });
    await prisma.departmentMembership.create({
      data: {
        companyId: IDS.company,
        employeeId: emp.id,
        departmentId: IDS.deptA,
        startedAt: new Date(Date.now() - 86_400_000),
      },
    });
    const res = await api('POST', `/employees/${emp.id}/invite`, {
      token: tokens.pi,
      companyId: IDS.company,
      body: { loginId: `${T.toLowerCase()}-noinv@j.test`, loginIdType: 'EMAIL' },
    });
    expect([401, 403]).toContain(res.status);
    // restore
    await api('POST', `/employees/${IDS.piEmployee}/operations/bulk-status`, {
      token: tokens.owner,
      companyId: IDS.company,
      body: {
        operationKeys: ['MACHINERY_EMPLOYEE_INVITE'],
        status: 'ACTIVE',
        departmentId: IDS.deptA,
      },
    });
  });

  run('reinvitation preserves existing overrides (resend does not restore revokes)', async () => {
    // worker1 already invited+claimed. Disable one of worker1's ops, resend
    // the invite, verify the override row survives untouched.
    await api('POST', `/employees/${IDS.worker1}/operations/bulk-status`, {
      token: tokens.owner,
      companyId: IDS.company,
      body: {
        operationKeys: ['MACHINERY_TEAM_VIEW'],
        status: 'INACTIVE',
        departmentId: IDS.deptA,
      },
    });
    const resend = await api('POST', `/employees/${IDS.worker1}/invite/resend`, {
      token: tokens.pi,
      companyId: IDS.company,
    });
    expect([200, 201, 409]).toContain(resend.status);
    const row = await prisma.employeeOperation.findFirst({
      where: {
        companyId: IDS.company,
        employeeId: IDS.worker1,
        operationKey: 'MACHINERY_TEAM_VIEW',
        departmentId: IDS.deptA,
      },
    });
    expect(row?.status).toBe('INACTIVE');
    // restore
    await api('POST', `/employees/${IDS.worker1}/operations/bulk-status`, {
      token: tokens.owner,
      companyId: IDS.company,
      body: {
        operationKeys: ['MACHINERY_TEAM_VIEW'],
        status: 'ACTIVE',
        departmentId: IDS.deptA,
      },
    });
  });
});

// ---------------------------------------------------------------------------
// J13: logout/session invalidation per the existing authentication contract.
// ---------------------------------------------------------------------------
describe('J13 — logout invalidates the session', () => {
  run('worker logout → subsequent authenticated call rejected', async () => {
    const out = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: { authorization: `Bearer ${tokens.worker1}` },
    });
    expect([200, 204]).toContain(out.statusCode);
    const me = await api('GET', '/auth/me', { token: tokens.worker1, companyId: IDS.company });
    expect(me.status).toBe(401);
    // re-login for any later use
    tokens.worker1 = await login(`${T.toLowerCase()}-w1@j.test`);
  });
});

// ---------------------------------------------------------------------------
// J6: employee punches in/out through the existing attendance routes.
// Configured fixtures only — a site-scoped work schedule is created through
// the real work-schedule API by the owner first.
// ---------------------------------------------------------------------------
describe('J6 — worker punch-in/out through shared attendance routes', () => {
  run('configure a real work schedule for site A', async () => {
    const res = await api('POST', '/schedules', {
      token: tokens.owner,
      companyId: IDS.company,
      body: {
        scopeType: 'SITE',
        siteId: IDS.siteA,
        name: 'Site A Day Shift',
        effectiveFrom: '2020-01-01',
        revision: {
          effectiveFrom: '2020-01-01',
          timezone: 'Asia/Kolkata',
          workingWeekdays: [1, 2, 3, 4, 5, 6],
          intraday: {
            scheduledStartMins: 480,
            scheduledEndMins: 1020,
          },
        },
      },
    });
    expect([200, 201]).toContain(res.status);
  });

  run('worker punches in at site A', async () => {
    const res = await api('POST', '/attendance/punch-in', {
      token: tokens.worker1,
      companyId: IDS.company,
      body: { siteId: IDS.siteA, latitude: 23.0225, longitude: 72.5714 },
    });
    expect([200, 201]).toContain(res.status);
    IDS.session1 = (res.body as { id?: string }).id ?? '';
  });

  run('worker punches out', async () => {
    const res = await api('POST', '/attendance/punch-out', {
      token: tokens.worker1,
      companyId: IDS.company,
      body: { siteId: IDS.siteA, latitude: 23.0225, longitude: 72.5714 },
    });
    expect([200, 201]).toContain(res.status);
  });

  run('worker reads own attendance history', async () => {
    const res = await api('GET', '/attendance/sessions', {
      token: tokens.worker1,
      companyId: IDS.company,
    });
    expect(res.status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// J7/J8/J9: leave balance view + application through existing leave routes,
// PI review of a site employee, and company-reviewer routing for PI/PD
// personal requests with self-approval prohibition. Configured fixtures:
// real type definition, company policy with an ACTIVE version, and balances.
// ---------------------------------------------------------------------------
describe('J7-J9 — leave application, review routing, self-service restrictions', () => {
  run('configure real leave type, policy, version, and balances', async () => {
    const year = new Date().getUTCFullYear();
    const typeDef = await prisma.leaveTypeDef.create({
      data: {
        companyId: IDS.company,
        code: 'CL',
        name: 'Casual Leave',
        leaveType: 'CASUAL',
      },
    });
    const policy = await prisma.leavePolicy.create({
      data: {
        companyId: IDS.company,
        scopeType: 'COMPANY',
        typeDefId: typeDef.id,
        leaveType: 'CASUAL',
        name: 'Company CL',
      },
    });
    await prisma.leavePolicyVersion.create({
      data: {
        companyId: IDS.company,
        policyId: policy.id,
        version: 1,
        effectiveFrom: new Date('2020-01-01T00:00:00Z'),
        mode: 'NONE',
        status: 'ACTIVE',
        createdByPrincipalId: IDS.ownerPrincipal,
      },
    });
    for (const emp of [IDS.worker1, IDS.piEmployee, IDS.pdEmployee]) {
      for (const balYear of [year, year + 1]) {
        await prisma.leaveBalance.create({
          data: {
            companyId: IDS.company,
            employeeId: emp,
            leaveType: 'CASUAL',
            year: balYear,
            allocatedDays: 12,
          },
        });
      }
    }
  });

  run('J7 — worker views leave balances through the shared route', async () => {
    const res = await api('GET', '/leave/balances', {
      token: tokens.worker1,
      companyId: IDS.company,
    });
    expect(res.status).toBe(200);
  });

  run('J7 — worker applies for leave', async () => {
    const fmt = (d: Date) => d.toISOString().slice(0, 10);
    const start = new Date(Date.now() + 14 * 86_400_000);
    const res = await api('POST', '/leave/requests', {
      token: tokens.worker1,
      companyId: IDS.company,
      body: {
        leaveType: 'CASUAL',
        startDate: fmt(start),
        endDate: fmt(new Date(start.getTime() + 86_400_000)),
        reason: 'Family function',
      },
    });
    expect([200, 201]).toContain(res.status);
    IDS.leaveReq1 = (res.body as { id?: string }).id ?? '';
    expect(IDS.leaveReq1).not.toBe('');
  });

  run('J8 — PI reviews the site employee leave request', async () => {
    const current = await api('GET', `/leave/requests/${IDS.leaveReq1}`, {
      token: tokens.pi,
      companyId: IDS.company,
    });
    expect(current.status).toBe(200);
    const version = (current.body as { version?: number }).version ?? 0;
    const res = await api('POST', `/leave/requests/${IDS.leaveReq1}/review`, {
      token: tokens.pi,
      companyId: IDS.company,
      body: { action: 'APPROVE', expectedVersion: version },
    });
    expect([200, 201]).toContain(res.status);
  });

  run('J9 — PI personal leave request routes to company reviewers, not self', async () => {
    const fmt = (d: Date) => d.toISOString().slice(0, 10);
    const start = new Date(Date.now() + 21 * 86_400_000);
    const res = await api('POST', '/leave/requests', {
      token: tokens.pi,
      companyId: IDS.company,
      body: {
        leaveType: 'CASUAL',
        startDate: fmt(start),
        endDate: fmt(start),
        reason: 'Personal work',
      },
    });
    expect([200, 201]).toContain(res.status);
    IDS.leaveReqPi = (res.body as { id?: string }).id ?? '';
    // PI attempts to approve their own request — always rejected.
    const current = await api('GET', `/leave/requests/${IDS.leaveReqPi}`, {
      token: tokens.pi,
      companyId: IDS.company,
    });
    const version = (current.body as { version?: number }).version ?? 0;
    const selfReview = await api('POST', `/leave/requests/${IDS.leaveReqPi}/review`, {
      token: tokens.pi,
      companyId: IDS.company,
      body: { action: 'APPROVE', expectedVersion: version },
    });
    expect([401, 403, 409, 422]).toContain(selfReview.status);
  });
});

// ---------------------------------------------------------------------------
// Audit event scope filtering (acceptance item 6): per-event visibility on
// the shared audit route — events attributed to a department are visible only
// to readers whose boundary covers THAT department; company-wide readers see
// everything. Events are never mutated or deleted by filtering.
// ---------------------------------------------------------------------------
describe('Audit filtering — per-event scope visibility on the shared audit route', () => {
  run('setup: PI-B at projectB plus owner writes events at dept A and dept C', async () => {
    const piBPid = await makePrincipal(`${T.toLowerCase()}-pib@j.test`);
    const piBEmp = await prisma.employee.create({
      data: {
        companyId: IDS.company,
        employeeCode: 'PI-B',
        displayName: 'PI B',
        status: 'ACTIVE',
        principalId: piBPid,
      },
    });
    IDS.piBEmployee = piBEmp.id;
    await assignRole(piBPid, IDS.rolePI, IDS.company, {
      scopeType: 'PROJECT',
      projectId: IDS.projectB,
    });
    tokens.piB = await login(`${T.toLowerCase()}-pib@j.test`);

    // deptC was created for the sibling-project boundary tests and never
    // activated — backing requires an ACTIVE department, so activate it first.
    const deptCRow = await prisma.department.findFirstOrThrow({
      where: { id: IDS.deptC, companyId: IDS.company },
      select: { version: true, status: true },
    });
    if (deptCRow.status !== 'ACTIVE') {
      const act = await api('POST', `/departments/${IDS.deptC}/status`, {
        token: tokens.owner,
        companyId: IDS.company,
        body: { to: 'ACTIVE', expectedVersion: deptCRow.version },
      });
      expect([200, 201]).toContain(act.status);
    }

    for (const deptId of [IDS.deptA, IDS.deptC]) {
      const res = await api('POST', `/employees/${IDS.multiWorker}/operations/bulk-status`, {
        token: tokens.owner,
        companyId: IDS.company,
        body: {
          operationKeys: ['MACHINERY_EMPLOYEE_ONBOARD'],
          status: 'INACTIVE',
          departmentId: deptId,
        },
      });
      expect([200, 201]).toContain(res.status);
    }
  });

  run('PI (projectA) sees dept-A events but never dept-C events', async () => {
    const res = await api('GET', `/employees/${IDS.multiWorker}/operations/audit`, {
      token: tokens.pi,
      companyId: IDS.company,
    });
    expect(res.status).toBe(200);
    const items = (res.body as { items?: { departmentId: string | null }[] }).items ?? [];
    expect(items.length).toBeGreaterThan(0);
    expect(items.some((x) => x.departmentId === IDS.deptA)).toBe(true);
    expect(items.some((x) => x.departmentId === IDS.deptC)).toBe(false);
  });

  run('PI-B (projectB) sees dept-C events but never dept-A events', async () => {
    const res = await api('GET', `/employees/${IDS.multiWorker}/operations/audit`, {
      token: tokens.piB,
      companyId: IDS.company,
    });
    expect(res.status).toBe(200);
    const items = (res.body as { items?: { departmentId: string | null }[] }).items ?? [];
    expect(items.length).toBeGreaterThan(0);
    expect(items.some((x) => x.departmentId === IDS.deptC)).toBe(true);
    expect(items.some((x) => x.departmentId === IDS.deptA)).toBe(false);
  });

  run('owner (company-wide) sees events from both departments', async () => {
    const res = await api('GET', `/employees/${IDS.multiWorker}/operations/audit`, {
      token: tokens.owner,
      companyId: IDS.company,
    });
    expect(res.status).toBe(200);
    const items = (res.body as { items?: { departmentId: string | null }[] }).items ?? [];
    expect(items.some((x) => x.departmentId === IDS.deptA)).toBe(true);
    expect(items.some((x) => x.departmentId === IDS.deptC)).toBe(true);
  });
});
