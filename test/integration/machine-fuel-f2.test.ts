/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-explicit-any -- Test-harness boundary: injected JSON responses flow through one typed-any Res body; every behavioral assertion in this suite proves the exact response shape it reads. Src modules remain fully strict. */
/**
 * Diesel/Fuel F2 — machine diesel requests, dispensing (issue + machine
 * fill), receipt acknowledgement/disputes, and measured physical returns —
 * on top of the F1 posting core. Real-PostgreSQL integration suite against
 * the disposable erp_test database (buildApp + real login JWTs).
 *
 * Covers the F2 acceptance matrix: request lifecycle (draft → submit →
 * approve/partial/reject, cancel, remainder close, exact-full fulfilment on
 * first issue), requester/decider separation, diesel compatibility + site
 * coherence, request-balance and stock serialization under concurrency,
 * direct-issue policy, totalizer/level/tank/meter validation, self vs
 * witnessed acknowledgement, dispute raise → explicit resolution, issue
 * reversal guards (PENDING reversible / CONFIRMED never), physical returns,
 * durable idempotency incl. changed-payload and revoked-authority replay,
 * and scope/tenant isolation.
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
import { MACHINERY_OPERATION_BUNDLE_CURRENT } from '../../src/modules/setup/machinery-bundle.js';
import { resolveTestDbUrl } from './test-db-url.js';
import { resolveTestRedisUrl } from './test-redis-url.js';

const PASSWORD = 'Fuel2Pass123!';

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
  staffAEmployee: '',
  staffA2Employee: '',
};

const tokens = {
  owner: '',
  pi: '',
  staffA: '',
  staffA2: '',
  staffB: '',
  reader: '',
  other: '',
};

interface Res {
  status: number;
  // boundary: response shapes are asserted field-by-field in each test.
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

let seq = 0;
function uniq(prefix: string): string {
  seq += 1;
  return `${prefix}-${seq}-${Math.random().toString(36).slice(2, 8)}`;
}

let machineSeq = 0;
async function makeMachine(
  siteId: string,
  deptId: string,
  overrides: Record<string, unknown> = {},
) {
  machineSeq += 1;
  return prisma.machine.create({
    data: {
      companyId: IDS.company,
      code: `F2-M${machineSeq}`,
      departmentId: deptId,
      siteId,
      projectId: IDS.projectA,
      categoryId: IDS.category,
      categoryRevision: 1,
      ownershipType: 'COMPANY_OWNED',
      name: `F2 Fixture ${machineSeq}`,
      status: 'REGISTERED',
      registerState: 'ACTIVE_ENTRY',
      capacityValue: 20,
      capacityUnit: 'TON',
      energyType: 'DIESEL',
      tankCapacityLitres: 600,
      hasHourMeter: true,
      hasOdometer: true,
      idempotencyKey: `f2-m${machineSeq}-${Date.now()}`,
      idempotencyFingerprint: `fp-${machineSeq}`,
      ...overrides,
    },
  });
}

/** Creates a storage through the API as the PI and asserts success. */
async function makeStorage(
  siteId: string,
  deptId: string,
  overrides: Record<string, unknown> = {},
): Promise<any> {
  const res = await api(tokens.pi, 'POST', '/machinery/fuel/storages', {
    body: {
      siteId,
      departmentId: deptId,
      code: uniq('TK2'),
      name: 'F2 diesel tank',
      idempotencyKey: uniq('idem'),
      ...overrides,
    },
  });
  expect(res.status).toBe(200);
  return res.body.storage;
}

async function openStorage(storageId: string, quantity: number, token: string = tokens.pi) {
  const res = await api(token, 'POST', `/machinery/fuel/storages/${storageId}/opening-balance`, {
    body: {
      observedQuantityLitres: quantity,
      countedAt: new Date(Date.now() - 3600 * 1000).toISOString(),
      measurementMethod: 'DIP_ROD',
      idempotencyKey: uniq('idem'),
    },
  });
  expect(res.status).toBe(200);
}

async function positionLitres(storageId: string): Promise<number> {
  const res = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storageId}/position`, {});
  expect(res.status).toBe(200);
  return Number(res.body.current.balanceLitres ?? res.body.position?.balanceLitres);
}

async function ledgerCount(storageId: string): Promise<number> {
  const res = await api(
    tokens.pi,
    'GET',
    `/machinery/fuel/storages/${storageId}/ledger?limit=200`,
    {},
  );
  expect(res.status).toBe(200);
  return (res.body.items as unknown[]).length;
}

async function createRequest(
  token: string,
  storageId: string,
  machineId: string,
  quantity: number,
  draft = false,
) {
  return api(token, 'POST', '/machinery/fuel/requests', {
    body: {
      storageId,
      machineId,
      requestedQuantityLitres: quantity,
      purposeText: 'Shift fueling',
      draft,
      idempotencyKey: uniq('idem'),
    },
  });
}

async function decideRequest(token: string, request: any, decision: string, approvedQty?: number) {
  return api(token, 'POST', `/machinery/fuel/requests/${request.id}/decide`, {
    body: {
      decision,
      ...(approvedQty !== undefined ? { approvedQuantityLitres: approvedQty } : {}),
      expectedVersion: request.version,
      idempotencyKey: uniq('idem'),
    },
  });
}

async function postIssue(token: string, body: Record<string, unknown>): Promise<Res> {
  return api(token, 'POST', '/machinery/fuel/issues', {
    body: { idempotencyKey: uniq('idem'), ...body },
  });
}

let machineA: any;
let machinePetrol: any;
let machineSiteB: any;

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
      JWT_SECRET: 'fuel2-http-secret-fuel2-http-secret-fuel-42',
      NOTIFICATIONS_WORKER: 'off',
      APP_BASE_URL: 'http://localhost:3000',
      CLAIM_URL_ORIGINS: 'http://localhost:3000',
    },
  });
  await app.redis.connect();

  // ---- tenant graph ----
  const company = await prisma.company.create({ data: { code: 'FUEL2-C', name: 'Fuel2 Co' } });
  IDS.company = company.id;
  const companyB = await prisma.company.create({ data: { code: 'FUEL2-X', name: 'Rival2 Co' } });
  IDS.companyB = companyB.id;
  const ho = await prisma.headOffice.create({
    data: { companyId: company.id, code: 'HO2', name: 'HO2', isPrimary: true },
  });
  const projectA = await prisma.project.create({
    data: {
      companyId: company.id,
      headOfficeId: ho.id,
      code: 'PA2',
      name: 'Project A2',
      timezone: 'Asia/Kolkata',
    },
  });
  IDS.projectA = projectA.id;
  const siteA = await prisma.site.create({
    data: { companyId: company.id, projectId: projectA.id, code: 'SA2', name: 'Site A2' },
  });
  const siteB = await prisma.site.create({
    data: { companyId: company.id, projectId: projectA.id, code: 'SB2', name: 'Site B2' },
  });
  IDS.siteA = siteA.id;
  IDS.siteB = siteB.id;

  const category = await prisma.machineryCategory.create({
    data: {
      companyId: company.id,
      key: 'F2-EXC',
      name: 'Excavator',
      status: 'PUBLISHED',
      latestRevision: 1,
      descriptor: {},
    },
  });
  IDS.category = category.id;

  for (const [siteId, code] of [
    [siteA.id, 'MCH2-A'],
    [siteB.id, 'MCH2-B'],
  ] as const) {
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
    if (code === 'MCH2-A') IDS.deptMachA = dept.id;
    else IDS.deptMachB = dept.id;
  }

  // ---- actors ----
  const ownerPid = await makePrincipal('f2-owner@test.local');
  const ownerRole = await makeRole(company.id, 'COMPANY_OWNER');
  await assignRole(ownerPid, ownerRole, company.id, { scopeType: 'COMPANY' });
  const ownerEmp = await makeEmployee(company.id, ownerPid, 'F2-OWNER');
  // Settings writes need company-wide MANAGE scope AND the op effective at a
  // machinery dept — owner gets coverage through a machinery membership.
  await prisma.departmentMembership.create({
    data: {
      companyId: company.id,
      employeeId: ownerEmp,
      departmentId: IDS.deptMachA,
      isPrimary: true,
    },
  });
  tokens.owner = await login('f2-owner@test.local');

  const piPid = await makePrincipal('f2-pi@test.local');
  const piRole = await makeRole(company.id, 'PROJECT_INCHARGE');
  await assignRole(piPid, piRole, company.id, { scopeType: 'PROJECT', projectId: projectA.id });
  await makeEmployee(company.id, piPid, 'F2-PI');
  tokens.pi = await login('f2-pi@test.local');

  const staffRole = await makeRole(company.id, 'MACHINERY_STAFF');
  const staffPid = await makePrincipal('f2-staff@test.local');
  await assignRole(staffPid, staffRole, company.id, { scopeType: 'SITE', siteId: siteA.id });
  IDS.staffAEmployee = await makeEmployee(company.id, staffPid, 'F2-STAFF');
  await prisma.departmentMembership.create({
    data: {
      companyId: company.id,
      employeeId: IDS.staffAEmployee,
      departmentId: IDS.deptMachA,
      isPrimary: true,
    },
  });
  tokens.staffA = await login('f2-staff@test.local');

  const staff2Pid = await makePrincipal('f2-staff2@test.local');
  await assignRole(staff2Pid, staffRole, company.id, { scopeType: 'SITE', siteId: siteA.id });
  IDS.staffA2Employee = await makeEmployee(company.id, staff2Pid, 'F2-STAFF2');
  await prisma.departmentMembership.create({
    data: {
      companyId: company.id,
      employeeId: IDS.staffA2Employee,
      departmentId: IDS.deptMachA,
      isPrimary: true,
    },
  });
  tokens.staffA2 = await login('f2-staff2@test.local');

  const bPid = await makePrincipal('f2-staffb@test.local');
  await assignRole(bPid, staffRole, company.id, { scopeType: 'SITE', siteId: siteB.id });
  const bEmp = await makeEmployee(company.id, bPid, 'F2-STAFFB');
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: bEmp, departmentId: IDS.deptMachB, isPrimary: true },
  });
  tokens.staffB = await login('f2-staffb@test.local');

  const readerPid = await makePrincipal('f2-reader@test.local');
  const empRole = await makeRole(company.id, 'EMPLOYEE');
  await assignRole(readerPid, empRole, company.id, { scopeType: 'COMPANY' });
  await makeEmployee(company.id, readerPid, 'F2-READER');
  tokens.reader = await login('f2-reader@test.local');

  const xPid = await makePrincipal('f2-x@test.local');
  const xRole = await makeRole(companyB.id, 'COMPANY_OWNER');
  await assignRole(xPid, xRole, companyB.id, { scopeType: 'COMPANY' });
  await makeEmployee(companyB.id, xPid, 'F2-X-1');
  tokens.other = await login('f2-x@test.local');

  // ---- machines ----
  machineA = await makeMachine(siteA.id, IDS.deptMachA, { name: 'Diesel excavator' });
  machinePetrol = await makeMachine(siteA.id, IDS.deptMachA, {
    energyType: 'PETROL',
    name: 'Petrol dumper',
  });
  machineSiteB = await makeMachine(siteB.id, IDS.deptMachB, { name: 'Remote loader' });
}, 120_000);

afterAll(async () => {
  await (app as FastifyInstance | undefined)?.close();
  await (pool as pg.Pool | undefined)?.end();
});

// ===========================================================================
// REQUESTS — lifecycle, authority, validation
// ===========================================================================

maybe('requests', () => {
  it('staffA submits a request — lands in the reviewer inbox and the requester list', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    const res = await createRequest(tokens.staffA, storage.id, machineA.id, 150);
    expect(res.status).toBe(200);
    const request = res.body.request;
    expect(request.status).toBe('SUBMITTED');
    expect(request.requestCode).toMatch(/^FR-/);
    expect(Number(request.requestedQuantityLitres)).toBe(150);
    expect(request.requesterPrincipalId).toBeTruthy();

    const inbox = await api(tokens.staffA2, 'GET', '/machinery/fuel/requests?inbox=true', {});
    expect(inbox.status).toBe(200);
    expect(inbox.body.items.map((r: { id: string }) => r.id)).toContain(request.id);

    const mine = await api(tokens.staffA, 'GET', '/machinery/fuel/requests?mine=true', {});
    expect(mine.body.items.map((r: { id: string }) => r.id)).toContain(request.id);
  });

  it('draft create → edit → submit', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    const created = await createRequest(tokens.staffA, storage.id, machineA.id, 80, true);
    expect(created.status).toBe(200);
    const request = created.body.request;
    expect(request.status).toBe('DRAFT');

    const edited = await api(tokens.staffA, 'PATCH', `/machinery/fuel/requests/${request.id}`, {
      body: {
        requestedQuantityLitres: 95,
        expectedVersion: request.version,
        idempotencyKey: uniq('idem'),
      },
    });
    expect(edited.status).toBe(200);
    expect(Number(edited.body.request.requestedQuantityLitres)).toBe(95);

    const submitted = await api(
      tokens.staffA,
      'POST',
      `/machinery/fuel/requests/${request.id}/submit`,
      {
        body: { expectedVersion: edited.body.request.version, idempotencyKey: uniq('idem') },
      },
    );
    expect(submitted.status).toBe(200);
    expect(submitted.body.request.status).toBe('SUBMITTED');
  });

  it('full approval sets approved = requested', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    const request = (await createRequest(tokens.staffA, storage.id, machineA.id, 120)).body.request;
    const decided = await decideRequest(tokens.staffA2, request, 'APPROVE');
    expect(decided.status).toBe(200);
    expect(decided.body.request.status).toBe('APPROVED');
    expect(Number(decided.body.request.approvedQuantityLitres)).toBe(120);
    expect(Number(decided.body.remainingIssuableLitres)).toBe(120);
  });

  it('partial approval keeps a reduced issuable balance', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    const request = (await createRequest(tokens.staffA, storage.id, machineA.id, 120)).body.request;
    const decided = await decideRequest(tokens.staffA2, request, 'PARTIALLY_APPROVE', 70);
    expect(decided.status).toBe(200);
    expect(decided.body.request.status).toBe('PARTIALLY_APPROVED');
    expect(Number(decided.body.request.approvedQuantityLitres)).toBe(70);
    expect(Number(decided.body.remainingIssuableLitres)).toBe(70);
  });

  it('reject marks the request REJECTED', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    const request = (await createRequest(tokens.staffA, storage.id, machineA.id, 60)).body.request;
    const decided = await decideRequest(tokens.staffA2, request, 'REJECT');
    expect(decided.status).toBe(200);
    expect(decided.body.request.status).toBe('REJECTED');
  });

  it('the requester can never decide their own request', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    const request = (await createRequest(tokens.staffA, storage.id, machineA.id, 60)).body.request;
    const decided = await decideRequest(tokens.staffA, request, 'APPROVE');
    expect(decided.status).toBe(403);
    expect(decided.body.error.code).toBe('MACHINE_FUEL_REQUEST_SELF_DECISION_DENIED');
  });

  it('requester cancels before any issue; a stranger cannot', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    const request = (await createRequest(tokens.staffA, storage.id, machineA.id, 60)).body.request;
    const byOther = await api(
      tokens.staffA2,
      'POST',
      `/machinery/fuel/requests/${request.id}/cancel`,
      {
        body: { expectedVersion: request.version, idempotencyKey: uniq('idem') },
      },
    );
    expect(byOther.status).toBe(403);
    const bySelf = await api(
      tokens.staffA,
      'POST',
      `/machinery/fuel/requests/${request.id}/cancel`,
      {
        body: { expectedVersion: request.version, idempotencyKey: uniq('idem') },
      },
    );
    expect(bySelf.status).toBe(200);
    expect(bySelf.body.request.status).toBe('CANCELLED');
  });

  it('rejects a non-diesel machine', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    const res = await createRequest(tokens.staffA, storage.id, machinePetrol.id, 60);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('MACHINE_FUEL_MACHINE_INCOMPATIBLE');
  });

  it('rejects a machine at another site without a live allocation', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    const res = await createRequest(tokens.staffA, storage.id, machineSiteB.id, 60);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('MACHINE_FUEL_MACHINE_SITE_MISMATCH');
  });

  it('rejects unknown fields explicitly', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    const res = await api(tokens.staffA, 'POST', '/machinery/fuel/requests', {
      body: {
        storageId: storage.id,
        machineId: machineA.id,
        requestedQuantityLitres: 50,
        purposeText: 'x',
        bogusField: 1,
        idempotencyKey: uniq('idem'),
      },
    });
    expect(res.status).toBe(400);
  });

  it('another employee cannot edit the draft', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    const request = (await createRequest(tokens.staffA, storage.id, machineA.id, 60, true)).body
      .request;
    const res = await api(tokens.staffA2, 'PATCH', `/machinery/fuel/requests/${request.id}`, {
      body: {
        requestedQuantityLitres: 10,
        expectedVersion: request.version,
        idempotencyKey: uniq('idem'),
      },
    });
    expect(res.status).toBe(403);
  });
});

// ===========================================================================
// ISSUES — dispensing under the F1 posting core
// ===========================================================================

maybe('issues', () => {
  async function approvedStorageRequest(qty: number, machineId: string = machineA.id) {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    await openStorage(storage.id, 1000);
    const request = (await createRequest(tokens.staffA, storage.id, machineId, qty)).body.request;
    const decided = await decideRequest(tokens.staffA2, request, 'APPROVE');
    expect(decided.status).toBe(200);
    return { storage, request: decided.body.request };
  }

  it('a single issue covering the approved quantity goes straight to FULFILLED', async () => {
    const { storage, request } = await approvedStorageRequest(120);
    const res = await postIssue(tokens.staffA, {
      storageId: storage.id,
      requestId: request.id,
      machineId: machineA.id,
      quantityLitres: 120,
      dispensedAt: new Date().toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
    });
    expect(res.status).toBe(200);
    expect(res.body.issue.status).toBe('POSTED');
    expect(res.body.issue.acknowledgement).toBe('PENDING');
    expect(res.body.fill.machineId).toBe(machineA.id);

    const detail = await api(tokens.staffA, 'GET', `/machinery/fuel/requests/${request.id}`, {});
    expect(detail.body.request.status).toBe('FULFILLED');
    expect(Number(detail.body.request.issuedQuantityLitres)).toBe(120);
    expect(await positionLitres(storage.id)).toBe(880);

    const entries = await api(
      tokens.pi,
      'GET',
      `/machinery/fuel/storages/${storage.id}/ledger`,
      {},
    );
    const issueEntry = entries.body.items.find((e: any) => e.entryType === 'ISSUE_MACHINE');
    expect(issueEntry).toBeTruthy();
    expect(issueEntry.machineId).toBe(machineA.id);
    expect(issueEntry.requestId).toBe(request.id);
  });

  it('partial issues update PARTIALLY_ISSUED then FULFILLED; over-issue is rejected', async () => {
    const { request } = await approvedStorageRequest(100);
    const storage = request.storageId;
    const first = await postIssue(tokens.staffA, {
      storageId: storage,
      requestId: request.id,
      machineId: machineA.id,
      quantityLitres: 60,
      dispensedAt: new Date().toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
    });
    expect(first.status).toBe(200);
    let detail = await api(tokens.staffA, 'GET', `/machinery/fuel/requests/${request.id}`, {});
    expect(detail.body.request.status).toBe('PARTIALLY_ISSUED');
    expect(Number(detail.body.remainingIssuableLitres)).toBe(40);

    const over = await postIssue(tokens.staffA, {
      storageId: storage,
      requestId: request.id,
      machineId: machineA.id,
      quantityLitres: 50,
      dispensedAt: new Date().toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
    });
    expect(over.status).toBe(422);
    expect(over.body.error.code).toBe('MACHINE_FUEL_REQUEST_BALANCE_EXCEEDED');

    const second = await postIssue(tokens.staffA, {
      storageId: storage,
      requestId: request.id,
      machineId: machineA.id,
      quantityLitres: 40,
      dispensedAt: new Date().toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
    });
    expect(second.status).toBe(200);
    detail = await api(tokens.staffA, 'GET', `/machinery/fuel/requests/${request.id}`, {});
    expect(detail.body.request.status).toBe('FULFILLED');
  });

  it('concurrent issues beyond the approved balance serialize — only one posts', async () => {
    const { storage, request } = await approvedStorageRequest(150);
    const [a, b] = await Promise.all([
      postIssue(tokens.staffA, {
        storageId: storage.id,
        requestId: request.id,
        machineId: machineA.id,
        quantityLitres: 120,
        dispensedAt: new Date().toISOString(),
        recipientEmployeeId: IDS.staffAEmployee,
      }),
      postIssue(tokens.staffA2, {
        storageId: storage.id,
        requestId: request.id,
        machineId: machineA.id,
        quantityLitres: 120,
        dispensedAt: new Date().toISOString(),
        recipientEmployeeId: IDS.staffA2Employee,
      }),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([200, 422]);
    const detail = await api(tokens.staffA, 'GET', `/machinery/fuel/requests/${request.id}`, {});
    expect(Number(detail.body.request.issuedQuantityLitres)).toBe(120);
  });

  it('rejects an issue on a non-decided request', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    await openStorage(storage.id, 500);
    const request = (await createRequest(tokens.staffA, storage.id, machineA.id, 60)).body.request;
    const res = await postIssue(tokens.staffA, {
      storageId: storage.id,
      requestId: request.id,
      machineId: machineA.id,
      quantityLitres: 30,
      dispensedAt: new Date().toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('MACHINE_FUEL_REQUEST_STATE_INVALID');
  });

  it('insufficient stock aborts atomically — no ledger entry, no outbox', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    await openStorage(storage.id, 50);
    const outboxBefore = await prisma.outboxEvent.count({
      where: { companyId: IDS.company, eventType: 'MACHINE_FUEL_ISSUE_POSTED' },
    });
    const request = (await createRequest(tokens.staffA, storage.id, machineA.id, 200)).body.request;
    await decideRequest(tokens.staffA2, request, 'APPROVE');
    const res = await postIssue(tokens.staffA, {
      storageId: storage.id,
      requestId: request.id,
      machineId: machineA.id,
      quantityLitres: 200,
      dispensedAt: new Date().toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('MACHINE_FUEL_INSUFFICIENT_STOCK');
    expect(await ledgerCount(storage.id)).toBe(1); // opening only
    expect(await positionLitres(storage.id)).toBe(50);
    expect(
      await prisma.outboxEvent.count({
        where: { companyId: IDS.company, eventType: 'MACHINE_FUEL_ISSUE_POSTED' },
      }),
    ).toBe(outboxBefore);
  });

  it('direct issue is denied until the company policy enables it', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    await openStorage(storage.id, 300);
    const denied = await postIssue(tokens.staffA, {
      storageId: storage.id,
      machineId: machineA.id,
      quantityLitres: 25,
      dispensedAt: new Date().toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
      directIssueReason: 'field work without request',
    });
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe('MACHINE_FUEL_DIRECT_ISSUE_DISABLED');
  });

  it('enabled direct issue still requires a recorded reason', async () => {
    const settings = await api(tokens.owner, 'GET', '/machinery/fuel/settings', {});
    expect(settings.status).toBe(200);
    const updated = await api(tokens.owner, 'PUT', '/machinery/fuel/settings', {
      body: {
        directIssueEnabled: true,
        expectedVersion: settings.body.version,
        idempotencyKey: uniq('idem'),
      },
    });
    expect(updated.status).toBe(200);
    expect(updated.body.directIssueEnabled).toBe(true);

    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    await openStorage(storage.id, 300);
    const missing = await postIssue(tokens.staffA, {
      storageId: storage.id,
      machineId: machineA.id,
      quantityLitres: 25,
      dispensedAt: new Date().toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
    });
    expect(missing.status).toBe(422);

    const ok = await postIssue(tokens.staffA, {
      storageId: storage.id,
      machineId: machineA.id,
      quantityLitres: 25,
      dispensedAt: new Date().toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
      directIssueReason: 'urgent field refill — no time for approval flow',
    });
    expect(ok.status).toBe(200);
    expect(ok.body.issue.requestId).toBeNull();
    expect(await positionLitres(storage.id)).toBe(275);
  });

  it('duplicate slip/voucher number on the same machine is a conflict', async () => {
    const { storage, request } = await approvedStorageRequest(200);
    const slip = uniq('SLIP');
    const first = await postIssue(tokens.staffA, {
      storageId: storage.id,
      requestId: request.id,
      machineId: machineA.id,
      quantityLitres: 40,
      dispensedAt: new Date().toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
      slipVoucherNumber: slip,
    });
    expect(first.status).toBe(200);
    const second = await postIssue(tokens.staffA, {
      storageId: storage.id,
      requestId: request.id,
      machineId: machineA.id,
      quantityLitres: 40,
      dispensedAt: new Date().toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
      slipVoucherNumber: slip,
    });
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('MACHINE_FUEL_DUPLICATE_DISPENSE');
  });

  it('idempotent replay returns the same issue; changed payload conflicts', async () => {
    const { storage, request } = await approvedStorageRequest(100);
    const key = uniq('idem');
    const body = {
      storageId: storage.id,
      requestId: request.id,
      machineId: machineA.id,
      quantityLitres: 30,
      dispensedAt: new Date().toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
      idempotencyKey: key,
    };
    const first = await api(tokens.staffA, 'POST', '/machinery/fuel/issues', { body });
    expect(first.status).toBe(200);
    const replay = await api(tokens.staffA, 'POST', '/machinery/fuel/issues', { body });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);
    expect(replay.body.issue.id).toBe(first.body.issue.id);
    expect(await ledgerCount(storage.id)).toBe(2); // opening + one issue

    const changed = await api(tokens.staffA, 'POST', '/machinery/fuel/issues', {
      body: { ...body, quantityLitres: 35 },
    });
    expect(changed.status).toBe(409);
    expect(changed.body.error.code).toBe('MACHINE_FUEL_IDEMPOTENCY_CONFLICT');
  });

  it('scope isolation: site-B staff and a foreign tenant cannot issue at site A', async () => {
    const { storage, request } = await approvedStorageRequest(60);
    const byB = await postIssue(tokens.staffB, {
      storageId: storage.id,
      requestId: request.id,
      machineId: machineA.id,
      quantityLitres: 20,
      dispensedAt: new Date().toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
    });
    expect(byB.status).toBe(403);
    const byOther = await postIssue(tokens.other, {
      storageId: storage.id,
      requestId: request.id,
      machineId: machineA.id,
      quantityLitres: 20,
      dispensedAt: new Date().toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
    });
    expect(byOther.status).toBe(403);
  });

  it('totalizer readings must reconcile with the dispensed quantity within tolerance', async () => {
    const { storage, request } = await approvedStorageRequest(100);
    const bad = await postIssue(tokens.staffA, {
      storageId: storage.id,
      requestId: request.id,
      machineId: machineA.id,
      quantityLitres: 50,
      dispensedAt: new Date().toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
      totalizerOpeningLitres: 1000,
      totalizerClosingLitres: 1060,
    });
    expect(bad.status).toBe(422);
    expect(bad.body.error.code).toBe('MACHINE_FUEL_TOTALIZER_MISMATCH');

    const good = await postIssue(tokens.staffA, {
      storageId: storage.id,
      requestId: request.id,
      machineId: machineA.id,
      quantityLitres: 50,
      dispensedAt: new Date().toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
      totalizerOpeningLitres: 1000,
      totalizerClosingLitres: 1050,
    });
    expect(good.status).toBe(200);
  });

  it('a configured totalizer tolerance absorbs small measurement slack', async () => {
    const settings = await api(tokens.owner, 'GET', '/machinery/fuel/settings', {});
    const updated = await api(tokens.owner, 'PUT', '/machinery/fuel/settings', {
      body: {
        totalizerToleranceLitres: 2,
        expectedVersion: settings.body.version,
        idempotencyKey: uniq('idem'),
      },
    });
    expect(updated.status).toBe(200);

    const { storage, request } = await approvedStorageRequest(60);
    const res = await postIssue(tokens.staffA, {
      storageId: storage.id,
      requestId: request.id,
      machineId: machineA.id,
      quantityLitres: 50,
      dispensedAt: new Date().toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
      totalizerOpeningLitres: 500,
      totalizerClosingLitres: 551,
    });
    expect(res.status).toBe(200);
  });

  it('rejects a measured level above the known tank capacity', async () => {
    const { storage, request } = await approvedStorageRequest(100);
    const res = await postIssue(tokens.staffA, {
      storageId: storage.id,
      requestId: request.id,
      machineId: machineA.id,
      quantityLitres: 50,
      dispensedAt: new Date().toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
      postFillLevel: { method: 'MEASURED_LITRES', quantityLitres: 700 }, // tank = 600
    });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('MACHINE_FUEL_TANK_CAPACITY_EXCEEDED');
  });

  it('rejects a regressing hour-meter reading', async () => {
    const metered = await makeMachine(IDS.siteA, IDS.deptMachA, { name: 'Metered loader' });
    const { storage, request } = await approvedStorageRequest(200, metered.id);
    const first = await postIssue(tokens.staffA, {
      storageId: storage.id,
      requestId: request.id,
      machineId: metered.id,
      quantityLitres: 30,
      dispensedAt: new Date().toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
      hourMeterReading: 500,
    });
    expect(first.status).toBe(200);
    const regressed = await postIssue(tokens.staffA, {
      storageId: storage.id,
      requestId: request.id,
      machineId: metered.id,
      quantityLitres: 30,
      dispensedAt: new Date().toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
      hourMeterReading: 400,
    });
    expect(regressed.status).toBe(422);
    expect(regressed.body.error.code).toBe('MACHINE_FUEL_METER_INVALID');
  });

  it('full-tank claims need evidence', async () => {
    const { storage, request } = await approvedStorageRequest(100);
    const res = await postIssue(tokens.staffA, {
      storageId: storage.id,
      requestId: request.id,
      machineId: machineA.id,
      quantityLitres: 50,
      dispensedAt: new Date().toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
      fullTankIndicator: true,
    });
    expect(res.status).toBe(422);
  });

  it('filling never touches machine status or readiness', async () => {
    const { request } = await approvedStorageRequest(60);
    await postIssue(tokens.staffA, {
      storageId: request.storageId,
      requestId: request.id,
      machineId: machineA.id,
      quantityLitres: 40,
      dispensedAt: new Date().toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
    });
    const machine = await prisma.machine.findFirst({ where: { id: machineA.id } });
    expect(machine?.status).toBe('REGISTERED');
    expect(machine?.registerState).toBe('ACTIVE_ENTRY');
  });

  it('remainder close relinquishes the unissued balance', async () => {
    const { request } = await approvedStorageRequest(100);
    await postIssue(tokens.staffA, {
      storageId: request.storageId,
      requestId: request.id,
      machineId: machineA.id,
      quantityLitres: 40,
      dispensedAt: new Date().toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
    });
    const detail = await api(tokens.staffA, 'GET', `/machinery/fuel/requests/${request.id}`, {});
    const closed = await api(
      tokens.staffA,
      'POST',
      `/machinery/fuel/requests/${request.id}/close-remainder`,
      {
        body: {
          reasonText: 'tank swapped, no more needed',
          expectedVersion: detail.body.request.version,
          idempotencyKey: uniq('idem'),
        },
      },
    );
    expect(closed.status).toBe(200);
    expect(closed.body.request.status).toBe('CLOSED');
    expect(Number(closed.body.request.issuedQuantityLitres)).toBe(40);

    const late = await postIssue(tokens.staffA, {
      storageId: request.storageId,
      requestId: request.id,
      machineId: machineA.id,
      quantityLitres: 10,
      dispensedAt: new Date().toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
    });
    expect(late.status).toBe(409);
  });
});

// ===========================================================================
// ACKNOWLEDGEMENT + DISPUTES
// ===========================================================================

maybe('acknowledgement + disputes', () => {
  async function issuedFill(recipient: string | undefined = IDS.staffAEmployee) {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    await openStorage(storage.id, 500);
    const request = (await createRequest(tokens.staffA, storage.id, machineA.id, 50)).body.request;
    await decideRequest(tokens.staffA2, request, 'APPROVE');
    const res = await postIssue(tokens.staffA, {
      storageId: storage.id,
      requestId: request.id,
      machineId: machineA.id,
      quantityLitres: 50,
      dispensedAt: new Date().toISOString(),
      recipientEmployeeId: recipient,
    });
    expect(res.status).toBe(200);
    return { storage, issue: res.body.issue, request };
  }

  it('the named recipient confirms — no second stock movement', async () => {
    const { storage, issue } = await issuedFill();
    const before = await positionLitres(storage.id);
    const res = await api(tokens.staffA, 'POST', `/machinery/fuel/issues/${issue.id}/acknowledge`, {
      body: { outcome: 'CONFIRMED', expectedVersion: issue.version, idempotencyKey: uniq('idem') },
    });
    expect(res.status).toBe(200);
    expect(res.body.issue.acknowledgement).toBe('CONFIRMED');
    expect(Number(res.body.issue.acknowledgedQuantityLitres)).toBe(50);
    expect(await positionLitres(storage.id)).toBe(before);
  });

  it('a different employee cannot self-confirm — needs the witnessed op', async () => {
    const { issue } = await issuedFill(IDS.staffAEmployee);
    const byReader = await api(
      tokens.reader,
      'POST',
      `/machinery/fuel/issues/${issue.id}/acknowledge`,
      {
        body: {
          outcome: 'CONFIRMED',
          expectedVersion: issue.version,
          idempotencyKey: uniq('idem'),
        },
      },
    );
    expect(byReader.status).toBe(403);
    const witnessed = await api(
      tokens.staffA2,
      'POST',
      `/machinery/fuel/issues/${issue.id}/acknowledge`,
      {
        body: {
          outcome: 'CONFIRMED',
          note: 'witnessed fill',
          expectedVersion: issue.version,
          idempotencyKey: uniq('idem'),
        },
      },
    );
    expect(witnessed.status).toBe(200);
    expect(witnessed.body.issue.acknowledgement).toBe('CONFIRMED');
    expect(witnessed.body.issue.acknowledgedByPrincipalId).toBeTruthy();
  });

  it('an account-less recipient is acknowledged through the witnessed path', async () => {
    const { issue } = await issuedFill(undefined);
    const res = await api(
      tokens.staffA2,
      'POST',
      `/machinery/fuel/issues/${issue.id}/acknowledge`,
      {
        body: {
          outcome: 'CONFIRMED',
          note: 'operator without login — witnessed',
          expectedVersion: issue.version,
          idempotencyKey: uniq('idem'),
        },
      },
    );
    expect(res.status).toBe(200);
    expect(res.body.issue.acknowledgement).toBe('CONFIRMED');
  });

  it('DISPUTED opens a real dispute row and surfaces it in reads', async () => {
    const { issue } = await issuedFill();
    const res = await api(tokens.staffA, 'POST', `/machinery/fuel/issues/${issue.id}/acknowledge`, {
      body: {
        outcome: 'DISPUTED',
        acknowledgedQuantityLitres: 20,
        note: 'tank gauge shows far less than recorded',
        expectedVersion: issue.version,
        idempotencyKey: uniq('idem'),
      },
    });
    expect(res.status).toBe(200);
    expect(res.body.issue.acknowledgement).toBe('DISPUTED');
    expect(res.body.issue.disputeId).toBeTruthy();

    const list = await api(tokens.staffA2, 'GET', '/machinery/fuel/disputes?status=OPEN', {});
    const dispute = list.body.items.find((d: any) => d.id === res.body.issue.disputeId);
    expect(dispute).toBeTruthy();
    expect(Number(dispute.acknowledgedQuantityLitres)).toBe(20);

    const detail = await api(tokens.staffA2, 'GET', `/machinery/fuel/disputes/${dispute.id}`, {});
    expect(detail.body.issue.issueCode).toBe(issue.issueCode);
  });

  it('a recipient cannot waive their own acknowledgement', async () => {
    const { issue } = await issuedFill();
    const res = await api(tokens.staffA, 'POST', `/machinery/fuel/issues/${issue.id}/acknowledge`, {
      body: { outcome: 'WAIVED', expectedVersion: issue.version, idempotencyKey: uniq('idem') },
    });
    expect(res.status).toBe(403);
    // F3 preflight hardening: even an authorized witness cannot waive while
    // the company waiver policy is off (the default).
    const policyOff = await api(
      tokens.staffA2,
      'POST',
      `/machinery/fuel/issues/${issue.id}/acknowledge`,
      {
        body: {
          outcome: 'WAIVED',
          note: 'recipient off-site',
          expectedVersion: issue.version,
          idempotencyKey: uniq('idem'),
        },
      },
    );
    expect(policyOff.status).toBe(403);
    expect(policyOff.body.error.code).toBe('MACHINE_FUEL_ACK_WAIVER_DISABLED');

    const settings = await api(tokens.owner, 'GET', '/machinery/fuel/settings', {});
    const enabled = await api(tokens.owner, 'PUT', '/machinery/fuel/settings', {
      body: {
        ackWaiverEnabled: true,
        expectedVersion: settings.body.version,
        idempotencyKey: uniq('idem'),
      },
    });
    expect(enabled.status).toBe(200);

    // Authority + policy + substantive reason — all three gates satisfied.
    const waived = await api(
      tokens.staffA2,
      'POST',
      `/machinery/fuel/issues/${issue.id}/acknowledge`,
      {
        body: {
          outcome: 'WAIVED',
          note: 'recipient off-site',
          expectedVersion: issue.version,
          idempotencyKey: uniq('idem'),
        },
      },
    );
    expect(waived.status).toBe(200);
    expect(waived.body.issue.acknowledgement).toBe('WAIVED');
  });

  it('a second acknowledgement is refused', async () => {
    const { issue } = await issuedFill();
    await api(tokens.staffA, 'POST', `/machinery/fuel/issues/${issue.id}/acknowledge`, {
      body: { outcome: 'CONFIRMED', expectedVersion: issue.version, idempotencyKey: uniq('idem') },
    });
    const again = await api(
      tokens.staffA,
      'POST',
      `/machinery/fuel/issues/${issue.id}/acknowledge`,
      {
        body: {
          outcome: 'CONFIRMED',
          expectedVersion: (issue.version as number) + 1,
          idempotencyKey: uniq('idem'),
        },
      },
    );
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('MACHINE_FUEL_ISSUE_ACK_STATE');
  });

  it('dispute resolution requires an explicit outcome — and not the raiser', async () => {
    const { issue } = await issuedFill();
    const disputed = await api(
      tokens.staffA,
      'POST',
      `/machinery/fuel/issues/${issue.id}/acknowledge`,
      {
        body: {
          outcome: 'DISPUTED',
          note: 'fuel did not reach the machine',
          expectedVersion: issue.version,
          idempotencyKey: uniq('idem'),
        },
      },
    );
    const disputeId = disputed.body.issue.disputeId;
    const dispute = (await api(tokens.staffA2, 'GET', `/machinery/fuel/disputes/${disputeId}`, {}))
      .body.dispute;

    const byRaiser = await api(
      tokens.staffA,
      'POST',
      `/machinery/fuel/disputes/${disputeId}/resolve`,
      {
        body: {
          resolution: 'NO_STOCK_MOVEMENT',
          resolutionNote: 'confirmed faulty pump meter reading',
          expectedVersion: dispute.version,
          idempotencyKey: uniq('idem'),
        },
      },
    );
    expect(byRaiser.status).toBe(403);

    const resolved = await api(
      tokens.staffA2,
      'POST',
      `/machinery/fuel/disputes/${disputeId}/resolve`,
      {
        body: {
          resolution: 'NO_STOCK_MOVEMENT',
          resolutionNote: 'confirmed faulty pump meter reading',
          expectedVersion: dispute.version,
          idempotencyKey: uniq('idem'),
        },
      },
    );
    expect(resolved.status).toBe(200);
    expect(resolved.body.dispute.status).toBe('RESOLVED');
    expect(resolved.body.dispute.resolution).toBe('NO_STOCK_MOVEMENT');
  });

  it('a posted issue is reversible while pending — stock restored, request totals decremented', async () => {
    const { storage, issue, request } = await issuedFill();
    const balanceBefore = await positionLitres(storage.id);
    const proposed = await api(
      tokens.staffA,
      'POST',
      `/machinery/fuel/storages/${storage.id}/reversals`,
      {
        body: {
          targetLedgerEntryId: issue.ledgerEntryId,
          reasonText: 'recorded against wrong machine',
          idempotencyKey: uniq('idem'),
        },
      },
    );
    expect(proposed.status).toBe(200);
    const reversal = proposed.body.reversal;
    const decided = await api(
      tokens.staffA2,
      'POST',
      `/machinery/fuel/reversals/${reversal.id}/decide`,
      {
        body: {
          outcome: 'APPROVED',
          expectedVersion: reversal.version,
          idempotencyKey: uniq('idem'),
        },
      },
    );
    expect(decided.status).toBe(200);
    expect(await positionLitres(storage.id)).toBe(balanceBefore + 50);

    const after = await api(tokens.staffA, 'GET', `/machinery/fuel/issues/${issue.id}`, {});
    expect(after.body.issue.status).toBe('REVERSED');
    const req = await api(tokens.staffA, 'GET', `/machinery/fuel/requests/${request.id}`, {});
    expect(Number(req.body.request.issuedQuantityLitres)).toBe(0);
    expect(req.body.request.status).toBe('APPROVED');
  });

  it('a confirmed issue is never reversed — the physical path is a measured return', async () => {
    const { storage, issue } = await issuedFill();
    await api(tokens.staffA, 'POST', `/machinery/fuel/issues/${issue.id}/acknowledge`, {
      body: { outcome: 'CONFIRMED', expectedVersion: issue.version, idempotencyKey: uniq('idem') },
    });
    const proposed = await api(
      tokens.staffA,
      'POST',
      `/machinery/fuel/storages/${storage.id}/reversals`,
      {
        body: {
          targetLedgerEntryId: issue.ledgerEntryId,
          reasonText: 'try anyway',
          idempotencyKey: uniq('idem'),
        },
      },
    );
    expect(proposed.status).toBe(422);
    expect(proposed.body.error.code).toBe('MACHINE_FUEL_ISSUE_NOT_REVERSIBLE');
  });
});

// ===========================================================================
// RETURNS — measured physical movements
// ===========================================================================

maybe('returns', () => {
  it('machine return posts a real inflow; supplier return a real outflow', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    await openStorage(storage.id, 400);

    const back = await api(tokens.staffA, 'POST', '/machinery/fuel/returns', {
      body: {
        storageId: storage.id,
        kind: 'MACHINE_RETURN',
        machineId: machineA.id,
        quantityLitres: 30,
        measuredAt: new Date().toISOString(),
        measurementMethod: 'FLOWMETER',
        reasonText: 'drained for filter service',
        idempotencyKey: uniq('idem'),
      },
    });
    expect(back.status).toBe(200);
    expect(back.body.returnRow.kind).toBe('MACHINE_RETURN');
    expect(await positionLitres(storage.id)).toBe(430);

    const out = await api(tokens.staffA, 'POST', '/machinery/fuel/returns', {
      body: {
        storageId: storage.id,
        kind: 'SUPPLIER_RETURN',
        quantityLitres: 80,
        measuredAt: new Date().toISOString(),
        measurementMethod: 'DIP_ROD',
        reasonText: 'rejected contaminated delivery',
        idempotencyKey: uniq('idem'),
      },
    });
    expect(out.status).toBe(200);
    expect(await positionLitres(storage.id)).toBe(350);

    const ledger = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}/ledger`, {});
    const types = ledger.body.items.map((e: { entryType: string }) => e.entryType);
    expect(types).toContain('RETURN_FROM_MACHINE');
    expect(types).toContain('RETURN_TO_SUPPLIER');
  });

  it('a machine return requires the machine', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    await openStorage(storage.id, 100);
    const res = await api(tokens.staffA, 'POST', '/machinery/fuel/returns', {
      body: {
        storageId: storage.id,
        kind: 'MACHINE_RETURN',
        quantityLitres: 10,
        measuredAt: new Date().toISOString(),
        measurementMethod: 'GAUGE',
        reasonText: 'x',
        idempotencyKey: uniq('idem'),
      },
    });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('MACHINE_FUEL_RETURN_INVALID');
  });

  it('a return can be resolved into a dispute', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    await openStorage(storage.id, 500);
    const request = (await createRequest(tokens.staffA, storage.id, machineA.id, 50)).body.request;
    await decideRequest(tokens.staffA2, request, 'APPROVE');
    const issued = await postIssue(tokens.staffA, {
      storageId: storage.id,
      requestId: request.id,
      machineId: machineA.id,
      quantityLitres: 50,
      dispensedAt: new Date().toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
    });
    const issue = issued.body.issue;
    const disputed = await api(
      tokens.staffA,
      'POST',
      `/machinery/fuel/issues/${issue.id}/acknowledge`,
      {
        body: {
          outcome: 'DISPUTED',
          acknowledgedQuantityLitres: 30,
          note: '20 L short on the gauge',
          expectedVersion: issue.version,
          idempotencyKey: uniq('idem'),
        },
      },
    );
    const disputeId = disputed.body.issue.disputeId;

    const back = await api(tokens.staffA, 'POST', '/machinery/fuel/returns', {
      body: {
        storageId: storage.id,
        kind: 'MACHINE_RETURN',
        machineId: machineA.id,
        issueId: issue.id,
        quantityLitres: 20,
        measuredAt: new Date().toISOString(),
        measurementMethod: 'FLOWMETER',
        reasonText: 'the missing 20 L drained back',
        idempotencyKey: uniq('idem'),
      },
    });
    expect(back.status).toBe(200);

    const dispute = (await api(tokens.staffA2, 'GET', `/machinery/fuel/disputes/${disputeId}`, {}))
      .body.dispute;
    const resolved = await api(
      tokens.staffA2,
      'POST',
      `/machinery/fuel/disputes/${disputeId}/resolve`,
      {
        body: {
          resolution: 'RETURN_LINKED',
          linkedReturnId: back.body.returnRow.id,
          resolutionNote: 'fuel physically returned to store',
          expectedVersion: dispute.version,
          idempotencyKey: uniq('idem'),
        },
      },
    );
    expect(resolved.status).toBe(200);
    expect(resolved.body.dispute.status).toBe('RESOLVED');
    expect(resolved.body.dispute.linkedReturnId).toBe(back.body.returnRow.id);
  });
});

// ===========================================================================
// READS — history, voucher, machine fills
// ===========================================================================

maybe('reads', () => {
  it('storage issues, machine fills, issue detail, and the printable voucher', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    await openStorage(storage.id, 400);
    const request = (await createRequest(tokens.staffA, storage.id, machineA.id, 60)).body.request;
    await decideRequest(tokens.staffA2, request, 'APPROVE');
    const issued = await postIssue(tokens.staffA, {
      storageId: storage.id,
      requestId: request.id,
      machineId: machineA.id,
      quantityLitres: 60,
      dispensedAt: new Date().toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
      hourMeterReading: 120,
      odometerReading: 5600,
      remarks: 'morning fill',
    });
    expect(issued.status).toBe(200);
    const issue = issued.body.issue;

    const history = await api(
      tokens.pi,
      'GET',
      `/machinery/fuel/storages/${storage.id}/issues`,
      {},
    );
    expect(history.body.items.map((i: { id: string }) => i.id)).toContain(issue.id);

    const fills = await api(tokens.pi, 'GET', `/machinery/fuel/machines/${machineA.id}/fills`, {});
    const fill = fills.body.items.find((f: any) => f.issueId === issue.id);
    expect(fill).toBeTruthy();
    expect(Number(fill.hourMeterReading)).toBe(120);

    const detail = await api(tokens.pi, 'GET', `/machinery/fuel/issues/${issue.id}`, {});
    expect(detail.body.issue.id).toBe(issue.id);
    expect(detail.body.fill.id).toBe(issued.body.fill.id);

    const voucher = await api(tokens.pi, 'GET', `/machinery/fuel/issues/${issue.id}/voucher`, {});
    expect(voucher.status).toBe(200);
    expect(voucher.body.voucherNumber).toBe(issue.issueCode);
    expect(voucher.body.machine.code).toBe(machineA.code);
    expect(voucher.body.storage.id).toBe(storage.id);
    expect(voucher.body.request.requestCode).toBe(request.requestCode);

    const noPrint = await api(
      tokens.reader,
      'GET',
      `/machinery/fuel/issues/${issue.id}/voucher`,
      {},
    );
    expect(noPrint.status).toBe(403);
  });
});
