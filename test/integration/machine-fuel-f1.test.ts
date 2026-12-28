/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-explicit-any -- Test-harness boundary: injected JSON responses flow through one typed-any Res body; every behavioral assertion in this suite proves the exact response shape it reads. Src modules remain fully strict. */
/**
 * Diesel/Fuel F1 — storage, stock accounting, receipts, counts, adjustments,
 * reversals, transfers, low-stock alerts. Real-PostgreSQL integration suite
 * against the disposable erp_test database (buildApp + real login JWTs).
 *
 * Covers the F1 acceptance matrix: scoped authorization (PI leadership,
 * machinery membership, sibling-site + cross-tenant denial), opening
 * initialization races incl. genuine zero opening, receipt draft/edit/post/
 * discard, concurrent postings and insufficient stock, count staleness,
 * adjustment decision races and self-decision denial, reversal arithmetic,
 * transfer shortage/excess/partial/return-to-source, ledger immutability and
 * balance reconciliation, idempotency (replay, changed payload), low-stock
 * hysteresis, and the backdated asPosted/asObserved read semantics.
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

const PASSWORD = 'FuelPass123!';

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
  piPrincipal: '',
  piEmployee: '',
  staffAPrincipal: '',
  staffAEmployee: '',
  staffA2Principal: '',
  staffA2Employee: '',
  staffBPrincipal: '',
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

async function makeDocument(
  companyId: string,
  scope: { scopeType: 'COMPANY' | 'PROJECT' | 'SITE'; projectId?: string; siteId?: string },
): Promise<string> {
  const doc = await prisma.document.create({
    data: {
      companyId,
      storageKey: `fuel-test/${Math.random().toString(36).slice(2)}`,
      originalFileName: 'evidence.pdf',
      declaredContentType: 'application/pdf',
      status: 'AVAILABLE',
      scopeType: scope.scopeType,
      projectId: scope.projectId ?? null,
      siteId: scope.siteId ?? null,
    },
  });
  return doc.id;
}

let seq = 0;
function uniq(prefix: string): string {
  seq += 1;
  return `${prefix}-${seq}-${Math.random().toString(36).slice(2, 8)}`;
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
      code: uniq('TK'),
      name: 'Main diesel tank',
      lowStockThresholdLitres: 500,
      idempotencyKey: uniq('idem'),
      ...overrides,
    },
  });
  expect(res.status).toBe(200);
  return res.body.storage;
}

async function openStorage(
  storageId: string,
  quantity: number,
  token: string = tokens.pi,
): Promise<Res> {
  return api(token, 'POST', `/machinery/fuel/storages/${storageId}/opening-balance`, {
    body: {
      observedQuantityLitres: quantity,
      countedAt: new Date(Date.now() - 3600 * 1000).toISOString(),
      measurementMethod: 'DIP_ROD',
      idempotencyKey: uniq('idem'),
    },
  });
}

async function postReceiptDirect(
  storageId: string,
  quantity: number,
  token: string = tokens.pi,
): Promise<any> {
  const created = await api(token, 'POST', `/machinery/fuel/storages/${storageId}/receipts`, {
    body: {
      deliveredAt: new Date().toISOString(),
      actualQuantityLitres: quantity,
      idempotencyKey: uniq('idem'),
    },
  });
  expect(created.status).toBe(200);
  const receipt = created.body.receipt;
  const posted = await api(token, 'POST', `/machinery/fuel/receipts/${receipt.id}/post`, {
    body: { expectedVersion: receipt.version, idempotencyKey: uniq('idem') },
  });
  expect(posted.status).toBe(200);
  return posted.body;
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
      JWT_SECRET: 'fuel-http-secret-fuel-http-secret-fuel-42',
      NOTIFICATIONS_WORKER: 'off',
      APP_BASE_URL: 'http://localhost:3000',
      CLAIM_URL_ORIGINS: 'http://localhost:3000',
    },
  });
  await app.redis.connect();

  // ---- tenant graph ----
  const company = await prisma.company.create({ data: { code: 'FUEL-C', name: 'Fuel Co' } });
  IDS.company = company.id;
  const companyB = await prisma.company.create({ data: { code: 'FUEL-X', name: 'Rival Co' } });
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

  // Machinery departments at both sites — full V8 bundle including the four
  // fuel operations.
  for (const [siteId, code] of [
    [siteA.id, 'MCH-A'],
    [siteB.id, 'MCH-B'],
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
    if (code === 'MCH-A') IDS.deptMachA = dept.id;
    else IDS.deptMachB = dept.id;
  }

  // ---- actors ----
  const ownerPid = await makePrincipal('fuel-owner@test.local');
  const ownerRole = await makeRole(company.id, 'COMPANY_OWNER');
  await assignRole(ownerPid, ownerRole, company.id, { scopeType: 'COMPANY' });
  await makeEmployee(company.id, ownerPid, 'F-OWNER');
  tokens.owner = await login('fuel-owner@test.local');

  const piPid = await makePrincipal('fuel-pi@test.local');
  IDS.piPrincipal = piPid;
  const piRole = await makeRole(company.id, 'PROJECT_INCHARGE');
  await assignRole(piPid, piRole, company.id, { scopeType: 'PROJECT', projectId: projectA.id });
  IDS.piEmployee = await makeEmployee(company.id, piPid, 'F-PI');
  tokens.pi = await login('fuel-pi@test.local');

  const staffRole = await makeRole(company.id, 'MACHINERY_STAFF');
  const staffPid = await makePrincipal('fuel-staff@test.local');
  IDS.staffAPrincipal = staffPid;
  await assignRole(staffPid, staffRole, company.id, { scopeType: 'SITE', siteId: siteA.id });
  IDS.staffAEmployee = await makeEmployee(company.id, staffPid, 'F-STAFF');
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: IDS.staffAEmployee, departmentId: IDS.deptMachA, isPrimary: true },
  });
  tokens.staffA = await login('fuel-staff@test.local');

  const staff2Pid = await makePrincipal('fuel-staff2@test.local');
  IDS.staffA2Principal = staff2Pid;
  await assignRole(staff2Pid, staffRole, company.id, { scopeType: 'SITE', siteId: siteA.id });
  IDS.staffA2Employee = await makeEmployee(company.id, staff2Pid, 'F-STAFF2');
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: IDS.staffA2Employee, departmentId: IDS.deptMachA, isPrimary: true },
  });
  tokens.staffA2 = await login('fuel-staff2@test.local');

  const bPid = await makePrincipal('fuel-staffb@test.local');
  IDS.staffBPrincipal = bPid;
  await assignRole(bPid, staffRole, company.id, { scopeType: 'SITE', siteId: siteB.id });
  const bEmp = await makeEmployee(company.id, bPid, 'F-STAFFB');
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: bEmp, departmentId: IDS.deptMachB, isPrimary: true },
  });
  tokens.staffB = await login('fuel-staffb@test.local');

  const readerPid = await makePrincipal('fuel-reader@test.local');
  const empRole = await makeRole(company.id, 'EMPLOYEE');
  await assignRole(readerPid, empRole, company.id, { scopeType: 'COMPANY' });
  await makeEmployee(company.id, readerPid, 'F-READER');
  tokens.reader = await login('fuel-reader@test.local');

  const xPid = await makePrincipal('fuel-x@test.local');
  const xRole = await makeRole(companyB.id, 'COMPANY_OWNER');
  await assignRole(xPid, xRole, companyB.id, { scopeType: 'COMPANY' });
  await makeEmployee(companyB.id, xPid, 'F-X-1');
  tokens.other = await login('fuel-x@test.local');
}, 120_000);

afterAll(async () => {
  // The declarations are non-optional for ergonomic use inside tests, but
  // when the suite is skipped (no test DB) beforeAll never assigns them —
  // the widening cast reflects that runtime truth exactly where it matters.
  await (app as FastifyInstance | undefined)?.close();
  await (pool as pg.Pool | undefined)?.end();
});

// ===========================================================================
// STORAGE — creation authority, scope anchoring, validation, idempotency
// ===========================================================================

maybe('storage lifecycle', () => {
  it('PI creates storage inside the authorized project', async () => {
    const res = await api(tokens.pi, 'POST', '/machinery/fuel/storages', {
      body: {
        siteId: IDS.siteA,
        departmentId: IDS.deptMachA,
        code: uniq('TK'),
        name: 'PI tank',
        measuredCapacityLitres: 20000,
        measurementMethod: 'DIP_ROD',
        lowStockThresholdLitres: 500,
        lowStockRecoveryLitres: 750,
        idempotencyKey: uniq('idem'),
      },
    });
    expect(res.status).toBe(200);
    expect(res.body.storage.active).toBe(true);
    expect(Number(res.body.storage.postedBalanceLitres)).toBe(0);
    expect(res.body.storage.initializedAt).toBeNull();
    expect(Number(res.body.storage.lowStockThresholdLitres)).toBe(500);
    expect(Number(res.body.storage.lowStockRecoveryLitres)).toBe(750);
    expect(res.body.replayed).toBe(false);
  });

  it('defaults the low-stock threshold to 500 litres', async () => {
    const res = await api(tokens.pi, 'POST', '/machinery/fuel/storages', {
      body: {
        siteId: IDS.siteA,
        departmentId: IDS.deptMachA,
        code: uniq('TK'),
        name: 'Default threshold tank',
        idempotencyKey: uniq('idem'),
      },
    });
    expect(res.status).toBe(200);
    expect(Number(res.body.storage.lowStockThresholdLitres)).toBe(500);
  });

  it('denies a plain employee without fuel permissions at the route gate', async () => {
    const res = await api(tokens.reader, 'POST', '/machinery/fuel/storages', {
      body: {
        siteId: IDS.siteA,
        departmentId: IDS.deptMachA,
        code: uniq('TK'),
        name: 'Denied tank',
        idempotencyKey: uniq('idem'),
      },
    });
    expect(res.status).toBe(403);
  });

  it('rejects a non-machinery department as responsible department', async () => {
    const engDept = await prisma.department.create({
      data: {
        companyId: IDS.company,
        scopeType: 'SITE',
        siteId: IDS.siteA,
        code: uniq('ENG'),
        name: 'Engineering',
        status: 'ACTIVE',
        category: 'SITE_ENGINEERING',
      },
    });
    const res = await api(tokens.pi, 'POST', '/machinery/fuel/storages', {
      body: {
        siteId: IDS.siteA,
        departmentId: engDept.id,
        code: uniq('TK'),
        name: 'Wrong dept tank',
        idempotencyKey: uniq('idem'),
      },
    });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('MACHINE_FUEL_DEPARTMENT_INVALID');
  });

  it('rejects a machinery department scoped to a different site', async () => {
    const res = await api(tokens.pi, 'POST', '/machinery/fuel/storages', {
      body: {
        siteId: IDS.siteA,
        departmentId: IDS.deptMachB,
        code: uniq('TK'),
        name: 'Cross-site dept tank',
        idempotencyKey: uniq('idem'),
      },
    });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('MACHINE_FUEL_DEPARTMENT_INVALID');
  });

  it('rejects recovery threshold below the alert threshold (inverted hysteresis)', async () => {
    const res = await api(tokens.pi, 'POST', '/machinery/fuel/storages', {
      body: {
        siteId: IDS.siteA,
        departmentId: IDS.deptMachA,
        code: uniq('TK'),
        name: 'Bad hysteresis tank',
        lowStockThresholdLitres: 500,
        lowStockRecoveryLitres: 400,
        idempotencyKey: uniq('idem'),
      },
    });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('MACHINE_FUEL_RECOVERY_BELOW_THRESHOLD');
  });

  it('rejects quantities with more than 3 fractional digits — never rounds silently', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    const res = await api(tokens.pi, 'POST', `/machinery/fuel/storages/${storage.id}/opening-balance`, {
      body: {
        observedQuantityLitres: 100.1234,
        countedAt: new Date().toISOString(),
        measurementMethod: 'DIP_ROD',
        idempotencyKey: uniq('idem'),
      },
    });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('MACHINE_FUEL_PRECISION_UNSUPPORTED');
  });

  it('idempotent storage create replays the original result; changed payload conflicts', async () => {
    const key = uniq('idem');
    const body = {
      siteId: IDS.siteA,
      departmentId: IDS.deptMachA,
      code: uniq('TK'),
      name: 'Idem tank',
      idempotencyKey: key,
    };
    const first = await api(tokens.pi, 'POST', '/machinery/fuel/storages', { body });
    expect(first.status).toBe(200);
    const replay = await api(tokens.pi, 'POST', '/machinery/fuel/storages', { body });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);
    expect(replay.body.storage.id).toBe(first.body.storage.id);
    const changed = await api(tokens.pi, 'POST', '/machinery/fuel/storages', {
      body: { ...body, name: 'Different name' },
    });
    expect(changed.status).toBe(409);
    expect(changed.body.error.code).toBe('MACHINE_FUEL_IDEMPOTENCY_CONFLICT');
  });

  it('enforces unique storage code per company', async () => {
    const code = uniq('DUP');
    const first = await api(tokens.pi, 'POST', '/machinery/fuel/storages', {
      body: { siteId: IDS.siteA, departmentId: IDS.deptMachA, code, name: 'One', idempotencyKey: uniq('idem') },
    });
    expect(first.status).toBe(200);
    const second = await api(tokens.pi, 'POST', '/machinery/fuel/storages', {
      body: { siteId: IDS.siteA, departmentId: IDS.deptMachA, code, name: 'Two', idempotencyKey: uniq('idem') },
    });
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('MACHINE_FUEL_STORAGE_CODE_CONFLICT');
  });
});

// ===========================================================================
// OPENING BALANCE — count-backed initialization, zero vs missing, races
// ===========================================================================

maybe('opening balance initialization', () => {
  it('distinguishes missing initialization from genuine zero opening', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    // Posting before initialization must fail with NOT_INITIALIZED — a draft
    // is only a record, but no stock movement may exist before the opening.
    const draft = await api(tokens.pi, 'POST', `/machinery/fuel/storages/${storage.id}/receipts`, {
      body: {
        deliveredAt: new Date().toISOString(),
        actualQuantityLitres: 100,
        idempotencyKey: uniq('idem'),
      },
    });
    expect(draft.status).toBe(200);
    const earlyPost = await api(tokens.pi, 'POST', `/machinery/fuel/receipts/${draft.body.receipt.id}/post`, {
      body: { expectedVersion: draft.body.receipt.version, idempotencyKey: uniq('idem') },
    });
    expect(earlyPost.status).toBe(409);
    expect(earlyPost.body.error.code).toBe('MACHINE_FUEL_NOT_INITIALIZED');

    // Genuine zero opening: posts a zero OPENING_BALANCE entry and unlocks.
    const zero = await openStorage(storage.id, 0);
    expect(zero.status).toBe(200);
    expect(zero.body.ledgerEntry.entryType).toBe('OPENING_BALANCE');
    expect(Number(zero.body.ledgerEntry.quantityInLitres)).toBe(0);
    const after = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}`);
    expect(after.body.initializedAt).not.toBeNull();
    expect(Number(after.body.postedBalanceLitres)).toBe(0);

    // Receipts now accepted even though balance is zero — initialization, not
    // a positive opening, is the gate.
    const receipt = await api(tokens.pi, 'POST', `/machinery/fuel/storages/${storage.id}/receipts`, {
      body: {
        deliveredAt: new Date().toISOString(),
        actualQuantityLitres: 100,
        idempotencyKey: uniq('idem'),
      },
    });
    expect(receipt.status).toBe(200);
  });

  it('posts a positive opening as an auditable OPENING_BALANCE ledger entry', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    const res = await openStorage(storage.id, 1200.5);
    expect(res.status).toBe(200);
    expect(res.body.ledgerEntry.entryType).toBe('OPENING_BALANCE');
    expect(Number(res.body.ledgerEntry.quantityInLitres)).toBeCloseTo(1200.5, 3);
    expect(Number(res.body.ledgerEntry.balanceAfterLitres)).toBeCloseTo(1200.5, 3);
    expect(Number(res.body.storage.postedBalanceLitres)).toBeCloseTo(1200.5, 3);
    // The opening is backed by a pinned stock count at ledger version 0.
    const counts = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}/counts`);
    expect(counts.status).toBe(200);
    const openingCount = counts.body.items.find((c: any) => Number(c.pinnedLedgerVersion) === 0);
    expect(openingCount).toBeDefined();
    expect(Number(openingCount.observedQuantityLitres)).toBeCloseTo(1200.5, 3);
  });

  it('rejects a second opening initialization — corrections use reversal/adjustment', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 500)).status).toBe(200);
    const second = await openStorage(storage.id, 600);
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('MACHINE_FUEL_ALREADY_INITIALIZED');
  });

  it('two concurrent initializations produce exactly one opening', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    const [a, b] = await Promise.all([openStorage(storage.id, 100), openStorage(storage.id, 200)]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([200, 409]);
    const after = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}`);
    const bal = Number(after.body.postedBalanceLitres);
    expect([100, 200]).toContain(bal);
    const ledger = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}/ledger`);
    expect(ledger.body.items.filter((e: any) => e.entryType === 'OPENING_BALANCE')).toHaveLength(1);
  });

  it('denies opening initialization to a cross-tenant principal', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    const res = await api(tokens.other, 'POST', `/machinery/fuel/storages/${storage.id}/opening-balance`, {
      body: {
        observedQuantityLitres: 100,
        countedAt: new Date().toISOString(),
        measurementMethod: 'DIP_ROD',
        idempotencyKey: uniq('idem'),
      },
      companyId: IDS.companyB,
    });
    expect([403, 404]).toContain(res.status);
  });
});

// ===========================================================================
// RECEIPTS — draft/edit/post/discard lifecycle, posting arithmetic
// ===========================================================================

maybe('supplier receipts', () => {
  it('full lifecycle: draft → edit → post adds only the actual quantity', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 100)).status).toBe(200);

    const draft = await api(tokens.pi, 'POST', `/machinery/fuel/storages/${storage.id}/receipts`, {
      body: {
        deliveredAt: new Date(Date.now() - 7200 * 1000).toISOString(),
        actualQuantityLitres: 480.25,
        statedQuantityLitres: 500,
        supplierName: 'Bharat Petroleum',
        challanNumber: 'CH-1042',
        invoiceNumber: 'INV-88',
        unitPriceInr: 89.5,
        vehicleRegistration: 'MH12AB1234',
        remarks: 'morning delivery',
        idempotencyKey: uniq('idem'),
      },
    });
    expect(draft.status).toBe(200);
    expect(draft.body.receipt.status).toBe('DRAFT');
    // Server derives the total from unit × actual within tolerance.
    expect(Number(draft.body.receipt.totalPriceInr)).toBeCloseTo(480.25 * 89.5, 2);
    // Stated − actual discrepancy is derived, not client-supplied.
    expect(Number(draft.body.receipt.discrepancyLitres)).toBeCloseTo(19.75, 3);
    // Draft must not move stock.
    let position = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}/position`);
    expect(Number(position.body.current.balanceLitres)).toBe(100);

    // Edit the draft: correct the actual quantity. Edit is FULL replacement
    // of editable fields — omitted fields clear, so the challan is resent.
    const edited = await api(tokens.pi, 'PATCH', `/machinery/fuel/receipts/${draft.body.receipt.id}`, {
      body: {
        deliveredAt: new Date(Date.now() - 7200 * 1000).toISOString(),
        actualQuantityLitres: 490,
        challanNumber: 'CH-1042',
        expectedVersion: draft.body.receipt.version,
        idempotencyKey: uniq('idem'),
      },
    });
    expect(edited.status).toBe(200);
    expect(Number(edited.body.receipt.actualQuantityLitres)).toBe(490);

    // Post: stock increases by exactly the actual quantity.
    const posted = await api(tokens.pi, 'POST', `/machinery/fuel/receipts/${draft.body.receipt.id}/post`, {
      body: { expectedVersion: edited.body.receipt.version, idempotencyKey: uniq('idem') },
    });
    expect(posted.status).toBe(200);
    expect(posted.body.receipt.status).toBe('POSTED');
    position = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}/position`);
    expect(Number(position.body.current.balanceLitres)).toBeCloseTo(590, 3);

    // Ledger carries the receipt entry with correct provenance.
    const ledger = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}/ledger`);
    const receiptEntry = ledger.body.items.find((e: any) => e.entryType === 'RECEIPT');
    expect(receiptEntry).toBeDefined();
    expect(Number(receiptEntry.quantityInLitres)).toBe(490);
    expect(Number(receiptEntry.balanceAfterLitres)).toBeCloseTo(590, 3);
    expect(receiptEntry.metaJson.challanNumber).toBe('CH-1042');
  });

  it('draft discard never affects stock and a discarded receipt cannot post', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 50)).status).toBe(200);
    const draft = await api(tokens.pi, 'POST', `/machinery/fuel/storages/${storage.id}/receipts`, {
      body: { deliveredAt: new Date().toISOString(), actualQuantityLitres: 200, idempotencyKey: uniq('idem') },
    });
    const discarded = await api(tokens.pi, 'POST', `/machinery/fuel/receipts/${draft.body.receipt.id}/discard`, {
      body: { expectedVersion: draft.body.receipt.version, reason: 'duplicate entry', idempotencyKey: uniq('idem') },
    });
    expect(discarded.status).toBe(200);
    expect(discarded.body.receipt.status).toBe('DISCARDED');
    const post = await api(tokens.pi, 'POST', `/machinery/fuel/receipts/${draft.body.receipt.id}/post`, {
      body: { expectedVersion: discarded.body.receipt.version, idempotencyKey: uniq('idem') },
    });
    expect(post.status).toBe(409);
    const position = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}/position`);
    expect(Number(position.body.current.balanceLitres)).toBe(50);
  });

  it('double post is rejected — exactly one ledger movement per receipt', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 0)).status).toBe(200);
    await postReceiptDirect(storage.id, 100);
    const receipts = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}/receipts?status=POSTED`);
    const receipt = receipts.body.items[0];
    const again = await api(tokens.pi, 'POST', `/machinery/fuel/receipts/${receipt.id}/post`, {
      body: { expectedVersion: receipt.version, idempotencyKey: uniq('idem') },
    });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('MACHINE_FUEL_RECEIPT_ALREADY_POSTED');
    const position = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}/position`);
    expect(Number(position.body.current.balanceLitres)).toBe(100);
  });

  it('same idempotency key replays the original post; changed payload conflicts', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 0)).status).toBe(200);
    const draft = await api(tokens.pi, 'POST', `/machinery/fuel/storages/${storage.id}/receipts`, {
      body: { deliveredAt: new Date().toISOString(), actualQuantityLitres: 75, idempotencyKey: uniq('idem') },
    });
    const key = uniq('idem');
    const postBody = { expectedVersion: draft.body.receipt.version, idempotencyKey: key };
    const first = await api(tokens.pi, 'POST', `/machinery/fuel/receipts/${draft.body.receipt.id}/post`, { body: postBody });
    expect(first.status).toBe(200);
    const replay = await api(tokens.pi, 'POST', `/machinery/fuel/receipts/${draft.body.receipt.id}/post`, { body: postBody });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);
    // Balance unchanged by the replay.
    const position = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}/position`);
    expect(Number(position.body.current.balanceLitres)).toBe(75);
    // Note: expectedVersion is a protocol field excluded from the semantic
    // fingerprint by design — a retried post with a reloaded version must
    // replay, not conflict. Changed-payload conflict is asserted on the
    // payload-bearing create below.
  });

  it('changed payload under a reused create key is a durable conflict', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 0)).status).toBe(200);
    const key = uniq('idem');
    const deliveredAt = new Date().toISOString();
    const first = await api(tokens.pi, 'POST', `/machinery/fuel/storages/${storage.id}/receipts`, {
      body: { deliveredAt, actualQuantityLitres: 75, idempotencyKey: key },
    });
    expect(first.status).toBe(200);
    const changed = await api(tokens.pi, 'POST', `/machinery/fuel/storages/${storage.id}/receipts`, {
      body: { deliveredAt, actualQuantityLitres: 76, idempotencyKey: key },
    });
    expect(changed.status).toBe(409);
    expect(changed.body.error.code).toBe('MACHINE_FUEL_IDEMPOTENCY_CONFLICT');
    const identical = await api(tokens.pi, 'POST', `/machinery/fuel/storages/${storage.id}/receipts`, {
      body: { deliveredAt, actualQuantityLitres: 75, idempotencyKey: key },
    });
    expect(identical.status).toBe(200);
    expect(identical.body.replayed).toBe(true);
    expect(identical.body.receipt.id).toBe(first.body.receipt.id);
  });

  it('stale expectedVersion on post is a version conflict', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 0)).status).toBe(200);
    const draft = await api(tokens.pi, 'POST', `/machinery/fuel/storages/${storage.id}/receipts`, {
      body: { deliveredAt: new Date().toISOString(), actualQuantityLitres: 60, idempotencyKey: uniq('idem') },
    });
    const post = await api(tokens.pi, 'POST', `/machinery/fuel/receipts/${draft.body.receipt.id}/post`, {
      body: { expectedVersion: Number(draft.body.receipt.version) + 5, idempotencyKey: uniq('idem') },
    });
    expect(post.status).toBe(409);
    expect(post.body.error.code).toBe('MACHINE_FUEL_VERSION_CONFLICT');
  });

  it('rejects cross-company evidence documents at posting validation', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 0)).status).toBe(200);
    const foreignDoc = await makeDocument(IDS.companyB, { scopeType: 'COMPANY' });
    const res = await api(tokens.pi, 'POST', `/machinery/fuel/storages/${storage.id}/receipts`, {
      body: {
        deliveredAt: new Date().toISOString(),
        actualQuantityLitres: 100,
        photoDocumentIds: [foreignDoc],
        idempotencyKey: uniq('idem'),
      },
    });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('MACHINE_FUEL_DOCUMENT_INVALID');
  });

  it('rejects documents whose scope does not cover the storage site', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 0)).status).toBe(200);
    const otherSiteDoc = await makeDocument(IDS.company, { scopeType: 'SITE', siteId: IDS.siteB });
    const res = await api(tokens.pi, 'POST', `/machinery/fuel/storages/${storage.id}/receipts`, {
      body: {
        deliveredAt: new Date().toISOString(),
        actualQuantityLitres: 100,
        photoDocumentIds: [otherSiteDoc],
        idempotencyKey: uniq('idem'),
      },
    });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('MACHINE_FUEL_DOCUMENT_INVALID');
  });

  it('accepts site-scoped evidence covering the storage site', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 0)).status).toBe(200);
    const doc = await makeDocument(IDS.company, { scopeType: 'SITE', siteId: IDS.siteA });
    const res = await api(tokens.pi, 'POST', `/machinery/fuel/storages/${storage.id}/receipts`, {
      body: {
        deliveredAt: new Date().toISOString(),
        actualQuantityLitres: 100,
        photoDocumentIds: [doc],
        idempotencyKey: uniq('idem'),
      },
    });
    expect(res.status).toBe(200);
  });

  it('enforces measured capacity when configured', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA, { measuredCapacityLitres: 1000 });
    expect((await openStorage(storage.id, 900)).status).toBe(200);
    const res = await api(tokens.pi, 'POST', `/machinery/fuel/storages/${storage.id}/receipts`, {
      body: { deliveredAt: new Date().toISOString(), actualQuantityLitres: 1100, idempotencyKey: uniq('idem') },
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('MACHINE_FUEL_CAPACITY_EXCEEDED');
  });

  it('sibling-site machinery staff cannot post receipts at site A', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 0)).status).toBe(200);
    const res = await api(tokens.staffB, 'POST', `/machinery/fuel/storages/${storage.id}/receipts`, {
      body: { deliveredAt: new Date().toISOString(), actualQuantityLitres: 100, idempotencyKey: uniq('idem') },
    });
    expect(res.status).toBe(403);
  });

  it('machinery staff at site A can record receipts through membership ops', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 0)).status).toBe(200);
    const res = await api(tokens.staffA, 'POST', `/machinery/fuel/storages/${storage.id}/receipts`, {
      body: { deliveredAt: new Date().toISOString(), actualQuantityLitres: 320, idempotencyKey: uniq('idem') },
    });
    expect(res.status).toBe(200);
    expect(res.body.receipt.status).toBe('DRAFT');
  });
});

// ===========================================================================
// COUNTS — pinned observations, variance exposure, review separation
// ===========================================================================

maybe('physical stock counts', () => {
  it('records a count pinned at the current ledger version with derived variance', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 1000)).status).toBe(200);
    const res = await api(tokens.staffA, 'POST', `/machinery/fuel/storages/${storage.id}/counts`, {
      body: {
        countedAt: new Date().toISOString(),
        observedQuantityLitres: 975,
        measurementMethod: 'DIP_ROD',
        note: 'evening count',
        idempotencyKey: uniq('idem'),
      },
    });
    expect(res.status).toBe(200);
    expect(Number(res.body.count.expectedQuantityLitres)).toBe(1000);
    expect(Number(res.body.count.varianceLitres)).toBe(-25);
    expect(res.body.count.status).toBe('RECORDED');
  });

  it('exposes movements pinned after the count as staleness metadata', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 1000)).status).toBe(200);
    const count = await api(tokens.staffA, 'POST', `/machinery/fuel/storages/${storage.id}/counts`, {
      body: {
        countedAt: new Date().toISOString(),
        observedQuantityLitres: 1000,
        measurementMethod: 'DIP_ROD',
        idempotencyKey: uniq('idem'),
      },
    });
    // Movement after the pin.
    await postReceiptDirect(storage.id, 300);
    const detail = await api(tokens.pi, 'GET', `/machinery/fuel/counts/${count.body.count.id}`);
    expect(detail.status).toBe(200);
    expect(Array.isArray(detail.body.movementsAfterPin)).toBe(true);
    expect(detail.body.movementsAfterPin.length).toBeGreaterThanOrEqual(1);
    expect(detail.body.movementsAfterPin[0].entryType).toBe('RECEIPT');
  });

  it('the counter cannot review their own count', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 1000)).status).toBe(200);
    const count = await api(tokens.staffA, 'POST', `/machinery/fuel/storages/${storage.id}/counts`, {
      body: {
        countedAt: new Date().toISOString(),
        observedQuantityLitres: 990,
        measurementMethod: 'DIP_ROD',
        idempotencyKey: uniq('idem'),
      },
    });
    const selfReview = await api(tokens.staffA, 'POST', `/machinery/fuel/counts/${count.body.count.id}/review`, {
      body: { outcome: 'ACCEPTED', idempotencyKey: uniq('idem') },
    });
    expect(selfReview.status).toBe(403);
    expect(selfReview.body.error.code).toBe('MACHINE_FUEL_SELF_DECISION_DENIED');
    // Independent reviewer (PI with VARIANCE_REVIEW through leadership) can.
    const review = await api(tokens.pi, 'POST', `/machinery/fuel/counts/${count.body.count.id}/review`, {
      body: { outcome: 'ACCEPTED', idempotencyKey: uniq('idem') },
    });
    expect(review.status).toBe(200);
    expect(review.body.count.status).toBe('ACCEPTED');
  });
});

// ===========================================================================
// ADJUSTMENTS — proposal, independent decision, single-movement races
// ===========================================================================

maybe('manual adjustments', () => {
  async function proposeLoss(storageId: string, qty: number, token: string = tokens.staffA): Promise<Res> {
    return api(token, 'POST', `/machinery/fuel/storages/${storageId}/adjustments`, {
      body: {
        kind: 'LOSS',
        quantityLitres: qty,
        reasonText: 'evaporation and handling loss',
        idempotencyKey: uniq('idem'),
      },
    });
  }

  it('proposal does not move stock; approval posts exactly one movement', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 1000)).status).toBe(200);
    const proposal = await proposeLoss(storage.id, 25);
    expect(proposal.status).toBe(200);
    expect(proposal.body.adjustment.status).toBe('PENDING_APPROVAL');
    let position = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}/position`);
    expect(Number(position.body.current.balanceLitres)).toBe(1000);

    const decision = await api(tokens.pi, 'POST', `/machinery/fuel/adjustments/${proposal.body.adjustment.id}/decide`, {
      body: {
        outcome: 'APPROVED',
        expectedVersion: proposal.body.adjustment.version,
        idempotencyKey: uniq('idem'),
      },
    });
    expect(decision.status).toBe(200);
    expect(decision.body.adjustment.status).toBe('APPROVED');
    position = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}/position`);
    expect(Number(position.body.current.balanceLitres)).toBe(975);
    const ledger = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}/ledger`);
    const losses = ledger.body.items.filter((e: any) => e.entryType === 'ADJUSTMENT_LOSS');
    expect(losses).toHaveLength(1);
    expect(Number(losses[0].quantityOutLitres)).toBe(25);
  });

  it('the proposer cannot decide their own adjustment', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 500)).status).toBe(200);
    const proposal = await proposeLoss(storage.id, 10);
    const selfDecision = await api(tokens.staffA, 'POST', `/machinery/fuel/adjustments/${proposal.body.adjustment.id}/decide`, {
      body: {
        outcome: 'APPROVED',
        expectedVersion: proposal.body.adjustment.version,
        idempotencyKey: uniq('idem'),
      },
    });
    expect(selfDecision.status).toBe(403);
    expect(selfDecision.body.error.code).toBe('MACHINE_FUEL_SELF_DECISION_DENIED');
  });

  it('two concurrent approvals produce exactly one movement', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 500)).status).toBe(200);
    const proposal = await proposeLoss(storage.id, 40);
    const body = {
      outcome: 'APPROVED',
      expectedVersion: proposal.body.adjustment.version,
    };
    const [a, b] = await Promise.all([
      api(tokens.pi, 'POST', `/machinery/fuel/adjustments/${proposal.body.adjustment.id}/decide`, {
        body: { ...body, idempotencyKey: uniq('idem') },
      }),
      api(tokens.staffA2, 'POST', `/machinery/fuel/adjustments/${proposal.body.adjustment.id}/decide`, {
        body: { ...body, idempotencyKey: uniq('idem') },
      }),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([200, 409]);
    const ledger = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}/ledger`);
    expect(ledger.body.items.filter((e: any) => e.entryType === 'ADJUSTMENT_LOSS')).toHaveLength(1);
    const position = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}/position`);
    expect(Number(position.body.current.balanceLitres)).toBe(460);
  });

  it('a rejected adjustment moves no stock and its history is preserved', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 500)).status).toBe(200);
    const proposal = await proposeLoss(storage.id, 40);
    const decision = await api(tokens.pi, 'POST', `/machinery/fuel/adjustments/${proposal.body.adjustment.id}/decide`, {
      body: {
        outcome: 'REJECTED',
        note: 'insufficient evidence',
        expectedVersion: proposal.body.adjustment.version,
        idempotencyKey: uniq('idem'),
      },
    });
    expect(decision.status).toBe(200);
    expect(decision.body.adjustment.status).toBe('REJECTED');
    const position = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}/position`);
    expect(Number(position.body.current.balanceLitres)).toBe(500);
  });

  it('count-linked adjustment must match the reconciled variance exactly', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 1000)).status).toBe(200);
    // Count observes 960 — a 40-litre shortage against pin 1000.
    const count = await api(tokens.staffA, 'POST', `/machinery/fuel/storages/${storage.id}/counts`, {
      body: {
        countedAt: new Date().toISOString(),
        observedQuantityLitres: 960,
        measurementMethod: 'DIP_ROD',
        idempotencyKey: uniq('idem'),
      },
    });
    // PI accepts the count.
    await api(tokens.pi, 'POST', `/machinery/fuel/counts/${count.body.count.id}/review`, {
      body: { outcome: 'ACCEPTED', idempotencyKey: uniq('idem') },
    });
    // Wrong-quantity proposal must be rejected at decision time.
    const wrong = await api(tokens.staffA, 'POST', `/machinery/fuel/storages/${storage.id}/adjustments`, {
      body: {
        kind: 'LOSS',
        quantityLitres: 30,
        reasonText: 'count shortage',
        countId: count.body.count.id,
        idempotencyKey: uniq('idem'),
      },
    });
    expect(wrong.status).toBe(200);
    const wrongDecision = await api(tokens.pi, 'POST', `/machinery/fuel/adjustments/${wrong.body.adjustment.id}/decide`, {
      body: {
        outcome: 'APPROVED',
        expectedVersion: wrong.body.adjustment.version,
        idempotencyKey: uniq('idem'),
      },
    });
    expect(wrongDecision.status).toBe(409);
    expect(wrongDecision.body.error.code).toBe('MACHINE_FUEL_COUNT_RECONCILIATION_MISMATCH');
    // Exact-variance proposal succeeds.
    const exact = await api(tokens.staffA, 'POST', `/machinery/fuel/storages/${storage.id}/adjustments`, {
      body: {
        kind: 'LOSS',
        quantityLitres: 40,
        reasonText: 'count shortage',
        countId: count.body.count.id,
        idempotencyKey: uniq('idem'),
      },
    });
    const exactDecision = await api(tokens.pi, 'POST', `/machinery/fuel/adjustments/${exact.body.adjustment.id}/decide`, {
      body: {
        outcome: 'APPROVED',
        expectedVersion: exact.body.adjustment.version,
        idempotencyKey: uniq('idem'),
      },
    });
    expect(exactDecision.status).toBe(200);
    const position = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}/position`);
    expect(Number(position.body.current.balanceLitres)).toBe(960);
  });

  it('insufficient stock blocks a loss approval — never negative stock', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 30)).status).toBe(200);
    const proposal = await proposeLoss(storage.id, 50);
    const decision = await api(tokens.pi, 'POST', `/machinery/fuel/adjustments/${proposal.body.adjustment.id}/decide`, {
      body: {
        outcome: 'APPROVED',
        expectedVersion: proposal.body.adjustment.version,
        idempotencyKey: uniq('idem'),
      },
    });
    expect(decision.status).toBe(409);
    expect(decision.body.error.code).toBe('MACHINE_FUEL_INSUFFICIENT_STOCK');
    const position = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}/position`);
    expect(Number(position.body.current.balanceLitres)).toBe(30);
  });

  it('gain adjustment increases stock after independent approval', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 100)).status).toBe(200);
    const proposal = await api(tokens.staffA, 'POST', `/machinery/fuel/storages/${storage.id}/adjustments`, {
      body: {
        kind: 'GAIN',
        quantityLitres: 15.5,
        reasonText: 'tank calibration correction',
        idempotencyKey: uniq('idem'),
      },
    });
    expect(proposal.status).toBe(200);
    const decision = await api(tokens.pi, 'POST', `/machinery/fuel/adjustments/${proposal.body.adjustment.id}/decide`, {
      body: {
        outcome: 'APPROVED',
        expectedVersion: proposal.body.adjustment.version,
        idempotencyKey: uniq('idem'),
      },
    });
    expect(decision.status).toBe(200);
    const position = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}/position`);
    expect(Number(position.body.current.balanceLitres)).toBeCloseTo(115.5, 3);
  });
});

// ===========================================================================
// REVERSALS — compensating entries, arithmetic, dependency rules
// ===========================================================================

maybe('reversals', () => {
  async function proposeReversalFor(
    storageId: string,
    entryId: string,
    token: string = tokens.staffA,
  ): Promise<Res> {
    return api(token, 'POST', `/machinery/fuel/storages/${storageId}/reversals`, {
      body: {
        targetLedgerEntryId: entryId,
        reasonText: 'recorded against the wrong storage',
        idempotencyKey: uniq('idem'),
      },
    });
  }

  it('approving a reversal appends a compensating entry and never edits the original', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 500)).status).toBe(200);
    await postReceiptDirect(storage.id, 200);
    const ledger = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}/ledger`);
    const receiptEntry = ledger.body.items.find((e: any) => e.entryType === 'RECEIPT');
    const originalPostedAt = receiptEntry.postedAt;

    const proposal = await proposeReversalFor(storage.id, receiptEntry.id);
    expect(proposal.status).toBe(200);
    expect(proposal.body.reversal.status).toBe('PENDING_APPROVAL');
    // Proposal alone must not move stock.
    let position = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}/position`);
    expect(Number(position.body.current.balanceLitres)).toBe(700);

    const decision = await api(tokens.staffA2, 'POST', `/machinery/fuel/reversals/${proposal.body.reversal.id}/decide`, {
      body: {
        outcome: 'APPROVED',
        expectedVersion: proposal.body.reversal.version,
        idempotencyKey: uniq('idem'),
      },
    });
    expect(decision.status).toBe(200);
    expect(decision.body.reversal.status).toBe('APPROVED');
    position = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}/position`);
    expect(Number(position.body.current.balanceLitres)).toBe(500);

    const after = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}/ledger`);
    const reversal = after.body.items.find((e: any) => e.entryType === 'REVERSAL');
    expect(reversal).toBeDefined();
    expect(Number(reversal.quantityOutLitres)).toBe(200);
    expect(reversal.reversalOfEntryId).toBe(receiptEntry.id);
    // Original row immutable: postedAt and quantities unchanged, linkage exposed.
    const original = await api(tokens.pi, 'GET', `/machinery/fuel/ledger-entries/${receiptEntry.id}`);
    expect(original.body.postedAt).toBe(originalPostedAt);
    expect(Number(original.body.quantityInLitres)).toBe(200);
    expect(original.body.reversedByEntryId).toBe(reversal.id);
  });

  it('rejects reversal of an unsupported entry type', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 500)).status).toBe(200);
    // Reverse the opening's receipt first so a REVERSAL row exists.
    await postReceiptDirect(storage.id, 100);
    const ledger = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}/ledger`);
    const receiptEntry = ledger.body.items.find((e: any) => e.entryType === 'RECEIPT');
    const proposal = await proposeReversalFor(storage.id, receiptEntry.id);
    await api(tokens.staffA2, 'POST', `/machinery/fuel/reversals/${proposal.body.reversal.id}/decide`, {
      body: { outcome: 'APPROVED', expectedVersion: proposal.body.reversal.version, idempotencyKey: uniq('idem') },
    });
    // Reversal entries themselves are never reversible (no chains).
    const after = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}/ledger`);
    const reversalEntry = after.body.items.find((e: any) => e.entryType === 'REVERSAL');
    const chainAttempt = await proposeReversalFor(storage.id, reversalEntry.id);
    expect(chainAttempt.status).toBe(422);
    expect(chainAttempt.body.error.code).toBe('MACHINE_FUEL_REVERSAL_UNSUPPORTED_TYPE');
  });

  it('a second reversal proposal against the same entry is blocked', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 500)).status).toBe(200);
    const ledger = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}/ledger`);
    const opening = ledger.body.items.find((e: any) => e.entryType === 'OPENING_BALANCE');
    const first = await proposeReversalFor(storage.id, opening.id);
    expect(first.status).toBe(200);
    const dup = await proposeReversalFor(storage.id, opening.id, tokens.staffA2);
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('MACHINE_FUEL_REVERSAL_ALREADY_EXISTS');
  });

  it('reversal proposer cannot self-decide', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 500)).status).toBe(200);
    const ledger = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}/ledger`);
    const opening = ledger.body.items[0];
    const proposal = await proposeReversalFor(storage.id, opening.id);
    const selfDecision = await api(tokens.staffA, 'POST', `/machinery/fuel/reversals/${proposal.body.reversal.id}/decide`, {
      body: { outcome: 'APPROVED', expectedVersion: proposal.body.reversal.version, idempotencyKey: uniq('idem') },
    });
    expect(selfDecision.status).toBe(403);
    expect(selfDecision.body.error.code).toBe('MACHINE_FUEL_SELF_DECISION_DENIED');
  });

  it('reversal that would drive stock negative is rejected — never fabricates diesel', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 100)).status).toBe(200);
    await postReceiptDirect(storage.id, 900);
    // Transfer most of the stock away so reversing the receipt would go negative.
    const dest = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(dest.id, 0)).status).toBe(200);
    const transfer = await api(tokens.pi, 'POST', '/machinery/fuel/transfers', {
      body: {
        sourceStorageId: storage.id,
        destinationStorageId: dest.id,
        quantityLitres: 950,
        reasonText: 'rebalance',
        idempotencyKey: uniq('idem'),
      },
    });
    await api(tokens.pi, 'POST', `/machinery/fuel/transfers/${transfer.body.transfer.id}/dispatch`, {
      body: { expectedVersion: transfer.body.transfer.version, idempotencyKey: uniq('idem') },
    });
    // Balance is now 50. Reversing the 900-litre receipt must fail.
    const ledger = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}/ledger`);
    const receiptEntry = ledger.body.items.find((e: any) => e.entryType === 'RECEIPT');
    const proposal = await proposeReversalFor(storage.id, receiptEntry.id);
    expect(proposal.status).toBe(200);
    const decision = await api(tokens.staffA2, 'POST', `/machinery/fuel/reversals/${proposal.body.reversal.id}/decide`, {
      body: { outcome: 'APPROVED', expectedVersion: proposal.body.reversal.version, idempotencyKey: uniq('idem') },
    });
    expect(decision.status).toBe(409);
    expect(decision.body.error.code).toBe('MACHINE_FUEL_INSUFFICIENT_STOCK');
    const position = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}/position`);
    expect(Number(position.body.current.balanceLitres)).toBe(50);
  });

  it('rejected reversal preserves history and permits a corrected re-proposal', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 500)).status).toBe(200);
    const ledger = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}/ledger`);
    const opening = ledger.body.items.find((e: any) => e.entryType === 'OPENING_BALANCE');
    const first = await proposeReversalFor(storage.id, opening.id);
    const rejection = await api(tokens.staffA2, 'POST', `/machinery/fuel/reversals/${first.body.reversal.id}/decide`, {
      body: {
        outcome: 'REJECTED',
        note: 'opening was correct',
        expectedVersion: first.body.reversal.version,
        idempotencyKey: uniq('idem'),
      },
    });
    expect(rejection.status).toBe(200);
    // A corrected re-proposal against the same target must be possible —
    // the unique pending constraint does not count rejected proposals.
    const second = await proposeReversalFor(storage.id, opening.id);
    expect(second.status).toBe(200);
  });
});

// ===========================================================================
// TRANSFERS — dispatch/receive/dispute/close/return conservation
// ===========================================================================

maybe('storage transfers', () => {
  async function makePair(): Promise<{ src: any; dst: any }> {
    const src = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(src.id, 1000)).status).toBe(200);
    const dst = await makeStorage(IDS.siteB, IDS.deptMachB);
    expect((await openStorage(dst.id, 0)).status).toBe(200);
    return { src, dst };
  }

  async function createAndDispatch(srcId: string, dstId: string, qty: number): Promise<any> {
    const created = await api(tokens.pi, 'POST', '/machinery/fuel/transfers', {
      body: {
        sourceStorageId: srcId,
        destinationStorageId: dstId,
        quantityLitres: qty,
        reasonText: 'site B replenishment',
        idempotencyKey: uniq('idem'),
      },
    });
    expect(created.status).toBe(200);
    const dispatched = await api(tokens.pi, 'POST', `/machinery/fuel/transfers/${created.body.transfer.id}/dispatch`, {
      body: { expectedVersion: created.body.transfer.version, idempotencyKey: uniq('idem') },
    });
    expect(dispatched.status).toBe(200);
    return dispatched.body.transfer;
  }

  it('dispatch decreases source immediately; destination unchanged until receipt', async () => {
    const { src, dst } = await makePair();
    const transfer = await createAndDispatch(src.id, dst.id, 400);
    expect(transfer.status).toBe('IN_TRANSIT');
    const srcPos = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${src.id}/position`);
    const dstPos = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${dst.id}/position`);
    expect(Number(srcPos.body.current.balanceLitres)).toBe(600);
    expect(Number(dstPos.body.current.balanceLitres)).toBe(0);
    const ledger = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${src.id}/ledger`);
    const out = ledger.body.items.find((e: any) => e.entryType === 'TRANSFER_OUT');
    expect(out).toBeDefined();
    expect(Number(out.quantityOutLitres)).toBe(400);
  });

  it('full receipt: destination increases by actual received quantity, conservation holds', async () => {
    const { src, dst } = await makePair();
    const transfer = await createAndDispatch(src.id, dst.id, 400);
    // Destination receiver: site-B machinery staff with STOCK_RECEIVE at the
    // destination — no source-management authority needed.
    const received = await api(tokens.staffB, 'POST', `/machinery/fuel/transfers/${transfer.id}/receive`, {
      body: {
        receivedQuantityLitres: 400,
        receivedAt: new Date().toISOString(),
        idempotencyKey: uniq('idem'),
      },
    });
    expect(received.status).toBe(200);
    expect(received.body.transfer.status).toBe('RECEIVED');
    const dstPos = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${dst.id}/position`);
    expect(Number(dstPos.body.current.balanceLitres)).toBe(400);
    // Conservation: source 600 + dest 400 = opening 1000.
    const srcPos = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${src.id}/position`);
    expect(Number(srcPos.body.current.balanceLitres) + Number(dstPos.body.current.balanceLitres)).toBe(1000);
  });

  it('shortage: partial receipt then closure with documented loss resolves conservation', async () => {
    const { src, dst } = await makePair();
    const transfer = await createAndDispatch(src.id, dst.id, 400);
    const received = await api(tokens.staffB, 'POST', `/machinery/fuel/transfers/${transfer.id}/receive`, {
      body: {
        receivedQuantityLitres: 370,
        receivedAt: new Date().toISOString(),
        note: 'short by 30 on arrival dip',
        idempotencyKey: uniq('idem'),
      },
    });
    expect(received.status).toBe(200);
    expect(received.body.transfer.status).toBe('DISPUTED');
    // A disputed receive emits the DISPUTED notification event — never the
    // plain RECEIVED one for the same transfer.
    const transferOutbox = await prisma.outboxEvent.findMany({
      where: { companyId: IDS.company, aggregateId: transfer.id },
      select: { eventType: true },
    });
    const transferEvents = transferOutbox.map((r) => r.eventType);
    expect(transferEvents).toContain('MACHINE_FUEL_TRANSFER_DISPUTED');
    expect(transferEvents).not.toContain('MACHINE_FUEL_TRANSFER_RECEIVED');
    // Closure without explaining the remaining 30 must fail.
    const fresh = await api(tokens.pi, 'GET', `/machinery/fuel/transfers/${transfer.id}`);
    const prematureClose = await api(tokens.pi, 'POST', `/machinery/fuel/transfers/${transfer.id}/close`, {
      body: { expectedVersion: fresh.body.version, idempotencyKey: uniq('idem') },
    });
    expect(prematureClose.status).toBe(409);
    expect(prematureClose.body.error.code).toBe('MACHINE_FUEL_TRANSFER_OUTSTANDING');
    // Documented loss acceptance closes it.
    const closed = await api(tokens.pi, 'POST', `/machinery/fuel/transfers/${transfer.id}/close`, {
      body: {
        lossAcceptedLitres: 30,
        lossReasonText: 'tanker evaporation en route — joint dip verification',
        expectedVersion: fresh.body.version,
        idempotencyKey: uniq('idem'),
      },
    });
    expect(closed.status).toBe(200);
    expect(closed.body.transfer.status).toBe('CLOSED');
    // Conservation: 600 + 370 + 30 loss = 1000.
    const srcPos = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${src.id}/position`);
    const dstPos = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${dst.id}/position`);
    const total =
      Number(srcPos.body.current.balanceLitres) + Number(dstPos.body.current.balanceLitres) + 30;
    expect(total).toBe(1000);
  });

  it('excess receipt beyond dispatched quantity is rejected — never inflates the transfer', async () => {
    const { src, dst } = await makePair();
    const transfer = await createAndDispatch(src.id, dst.id, 300);
    const over = await api(tokens.staffB, 'POST', `/machinery/fuel/transfers/${transfer.id}/receive`, {
      body: {
        receivedQuantityLitres: 320,
        receivedAt: new Date().toISOString(),
        idempotencyKey: uniq('idem'),
      },
    });
    expect(over.status).toBe(409);
    expect(over.body.error.code).toBe('MACHINE_FUEL_TRANSFER_OVER_RECEIVE');
  });

  it('partial receipts accumulate; over-receiving the remainder is rejected', async () => {
    const { src, dst } = await makePair();
    const transfer = await createAndDispatch(src.id, dst.id, 300);
    const first = await api(tokens.staffB, 'POST', `/machinery/fuel/transfers/${transfer.id}/receive`, {
      body: { receivedQuantityLitres: 200, receivedAt: new Date().toISOString(), idempotencyKey: uniq('idem') },
    });
    expect(first.status).toBe(200);
    const second = await api(tokens.staffB, 'POST', `/machinery/fuel/transfers/${transfer.id}/receive`, {
      body: { receivedQuantityLitres: 150, receivedAt: new Date().toISOString(), idempotencyKey: uniq('idem') },
    });
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('MACHINE_FUEL_TRANSFER_OVER_RECEIVE');
    const exact = await api(tokens.staffB, 'POST', `/machinery/fuel/transfers/${transfer.id}/receive`, {
      body: { receivedQuantityLitres: 100, receivedAt: new Date().toISOString(), idempotencyKey: uniq('idem') },
    });
    expect(exact.status).toBe(200);
    expect(exact.body.transfer.status).toBe('RECEIVED');
  });

  it('return-to-source posts TRANSFER_IN at the source and restores conservation', async () => {
    const { src, dst } = await makePair();
    const transfer = await createAndDispatch(src.id, dst.id, 400);
    // 150 received at destination, 250 physically comes back.
    await api(tokens.staffB, 'POST', `/machinery/fuel/transfers/${transfer.id}/receive`, {
      body: { receivedQuantityLitres: 150, receivedAt: new Date().toISOString(), idempotencyKey: uniq('idem') },
    });
    const returned = await api(tokens.pi, 'POST', `/machinery/fuel/transfers/${transfer.id}/return-to-source`, {
      body: {
        returnedQuantityLitres: 250,
        returnedAt: new Date().toISOString(),
        note: 'truck turned back — destination tank full',
        idempotencyKey: uniq('idem'),
      },
    });
    expect(returned.status).toBe(200);
    expect(returned.body.transfer.status).toBe('RETURNED_TO_SOURCE');
    const srcPos = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${src.id}/position`);
    const dstPos = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${dst.id}/position`);
    expect(Number(srcPos.body.current.balanceLitres)).toBe(850);
    expect(Number(dstPos.body.current.balanceLitres)).toBe(150);
    expect(Number(srcPos.body.current.balanceLitres) + Number(dstPos.body.current.balanceLitres)).toBe(1000);
  });

  it('cancellation is only possible before dispatch and moves no stock', async () => {
    const { src, dst } = await makePair();
    const created = await api(tokens.pi, 'POST', '/machinery/fuel/transfers', {
      body: {
        sourceStorageId: src.id,
        destinationStorageId: dst.id,
        quantityLitres: 100,
        reasonText: 'plan change test',
        idempotencyKey: uniq('idem'),
      },
    });
    const cancelled = await api(tokens.pi, 'POST', `/machinery/fuel/transfers/${created.body.transfer.id}/cancel`, {
      body: { expectedVersion: created.body.transfer.version, reason: 'no longer needed', idempotencyKey: uniq('idem') },
    });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.transfer.status).toBe('CANCELLED');
    const srcPos = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${src.id}/position`);
    expect(Number(srcPos.body.current.balanceLitres)).toBe(1000);
    // After dispatch, cancellation is impossible.
    const dispatchedTransfer = await createAndDispatch(src.id, dst.id, 100);
    const lateCancel = await api(tokens.pi, 'POST', `/machinery/fuel/transfers/${dispatchedTransfer.id}/cancel`, {
      body: { expectedVersion: dispatchedTransfer.version, idempotencyKey: uniq('idem') },
    });
    expect(lateCancel.status).toBe(409);
    expect(lateCancel.body.error.code).toBe('MACHINE_FUEL_TRANSFER_STATE');
  });

  it('dispatch beyond available stock is rejected — concurrent issues cannot overspend', async () => {
    const { src, dst } = await makePair();
    const created = await api(tokens.pi, 'POST', '/machinery/fuel/transfers', {
      body: {
        sourceStorageId: src.id,
        destinationStorageId: dst.id,
        quantityLitres: 1200,
        reasonText: 'too much',
        idempotencyKey: uniq('idem'),
      },
    });
    const dispatch = await api(tokens.pi, 'POST', `/machinery/fuel/transfers/${created.body.transfer.id}/dispatch`, {
      body: { expectedVersion: created.body.transfer.version, idempotencyKey: uniq('idem') },
    });
    expect(dispatch.status).toBe(409);
    expect(dispatch.body.error.code).toBe('MACHINE_FUEL_INSUFFICIENT_STOCK');
    const srcPos = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${src.id}/position`);
    expect(Number(srcPos.body.current.balanceLitres)).toBe(1000);
  });

  it('concurrent dispatches serialize — combined outflow never exceeds balance', async () => {
    const { src, dst } = await makePair();
    const mk = async () =>
      api(tokens.pi, 'POST', '/machinery/fuel/transfers', {
        body: {
          sourceStorageId: src.id,
          destinationStorageId: dst.id,
          quantityLitres: 700,
          reasonText: 'race',
          idempotencyKey: uniq('idem'),
        },
      });
    const [t1, t2] = await Promise.all([mk(), mk()]);
    const [d1, d2] = await Promise.all([
      api(tokens.pi, 'POST', `/machinery/fuel/transfers/${t1.body.transfer.id}/dispatch`, {
        body: { expectedVersion: t1.body.transfer.version, idempotencyKey: uniq('idem') },
      }),
      api(tokens.pi, 'POST', `/machinery/fuel/transfers/${t2.body.transfer.id}/dispatch`, {
        body: { expectedVersion: t2.body.transfer.version, idempotencyKey: uniq('idem') },
      }),
    ]);
    const statuses = [d1.status, d2.status].sort();
    // Exactly one 700-litre dispatch fits inside the 1000-litre balance.
    expect(statuses).toEqual([200, 409]);
    const srcPos = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${src.id}/position`);
    expect(Number(srcPos.body.current.balanceLitres)).toBe(300);
  });
});

// ===========================================================================
// LEDGER READS — posting order, asPosted/asObserved, pagination, reconciliation
// ===========================================================================

maybe('ledger reads and reconciliation', () => {
  it('ledger is postingSeq-ordered with consistent running balances', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 100)).status).toBe(200);
    await postReceiptDirect(storage.id, 50);
    await postReceiptDirect(storage.id, 25);
    const ledger = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}/ledger`);
    expect(ledger.status).toBe(200);
    const seqs = ledger.body.items.map((e: any) => Number(e.postingSeq));
    // Descending newest-first presentation, strictly monotonic sequence.
    const sorted = [...seqs].sort((a, b) => a - b);
    expect(sorted).toEqual([1, 2, 3]);
    const oldestFirst = [...ledger.body.items].sort((a: any, b: any) => Number(a.postingSeq) - Number(b.postingSeq));
    expect(Number(oldestFirst[0].balanceAfterLitres)).toBe(100);
    expect(Number(oldestFirst[1].balanceAfterLitres)).toBe(150);
    expect(Number(oldestFirst[2].balanceAfterLitres)).toBe(175);
    // Cached balance IS the ledger projection — prove they agree, and that
    // Σ(in − out) over the ledger equals both.
    const rows = await prisma.machineFuelLedgerEntry.findMany({
      where: { storageId: storage.id },
      orderBy: { postingSeq: 'asc' },
    });
    let sum = 0;
    for (const r of rows) {
      sum += Number(r.quantityInLitres) - Number(r.quantityOutLitres);
      expect(Number(r.balanceAfterLitres)).toBeCloseTo(sum, 3);
    }
    const cached = await prisma.machineFuelStorage.findUnique({ where: { id: storage.id } });
    expect(Number(cached?.postedBalanceLitres)).toBeCloseTo(sum, 3);
  });

  it('cursor pagination walks the ledger without duplicates or gaps', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 0)).status).toBe(200);
    for (let i = 0; i < 5; i++) {
      await postReceiptDirect(storage.id, 10);
    }
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const res = await api(
        tokens.pi,
        'GET',
        `/machinery/fuel/storages/${storage.id}/ledger?limit=2${cursor !== undefined ? `&cursor=${cursor}` : ''}`,
      );
      expect(res.status).toBe(200);
      for (const item of res.body.items) seen.add(item.id);
      if (res.body.nextCursor === null) break;
      cursor = res.body.nextCursor;
    }
    expect(seen.size).toBe(6); // opening + 5 receipts
  });

  it('asPosted and asObserved answer backdated positions differently', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    const t0 = new Date(Date.now() - 3 * 3600 * 1000);
    expect((await openStorage(storage.id, 100)).status).toBe(200);
    // Receipt reported as delivered 3 hours ago, posted now.
    const draft = await api(tokens.pi, 'POST', `/machinery/fuel/storages/${storage.id}/receipts`, {
      body: {
        deliveredAt: t0.toISOString(),
        actualQuantityLitres: 80,
        idempotencyKey: uniq('idem'),
      },
    });
    await api(tokens.pi, 'POST', `/machinery/fuel/receipts/${draft.body.receipt.id}/post`, {
      body: { expectedVersion: draft.body.receipt.version, idempotencyKey: uniq('idem') },
    });
    const midpoint = new Date().toISOString();
    // asPosted at the midpoint (before the post) — only the opening counts.
    const asPosted = await api(
      tokens.pi,
      'GET',
      `/machinery/fuel/storages/${storage.id}/position?asOfPostedAt=${encodeURIComponent(midpoint)}`,
    );
    // Timing caveat: posting happened before `midpoint` was captured — assert
    // via asOfSeq instead: seq 1 = opening only.
    const asOfSeq1 = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}/position?asOfSeq=1`);
    expect(Number(asOfSeq1.body.asPosted.balanceLitres)).toBe(100);
    const asOfNow = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}/position?asOfSeq=2`);
    expect(Number(asOfNow.body.asPosted.balanceLitres)).toBe(180);
    // asObserved at t0+1s: the receipt's effective time (t0) is inside the
    // window but the opening count (1h ago) is not — honest reconstruction
    // shows 80, exactly what makes the backdating visible instead of silent.
    const asObserved = await api(
      tokens.pi,
      'GET',
      `/machinery/fuel/storages/${storage.id}/position?asOfObservedAt=${encodeURIComponent(new Date(t0.getTime() + 1000).toISOString())}`,
    );
    expect(Number(asObserved.body.asObserved.balanceLitres)).toBeCloseTo(80, 3);
    // asObserved at now: both entries inside the window — 180.
    const asObservedNow = await api(
      tokens.pi,
      'GET',
      `/machinery/fuel/storages/${storage.id}/position?asOfObservedAt=${encodeURIComponent(new Date().toISOString())}`,
    );
    expect(Number(asObservedNow.body.asObserved.balanceLitres)).toBeCloseTo(180, 3);
    expect(asPosted.status).toBe(200);
  });

  it('cross-tenant reads are denied even with a valid storage id', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 100)).status).toBe(200);
    const res = await api(tokens.other, 'GET', `/machinery/fuel/storages/${storage.id}/ledger`, {
      companyId: IDS.companyB,
    });
    expect([403, 404]).toContain(res.status);
  });

  it('sibling-site staff cannot read site A ledger (scope isolation)', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 100)).status).toBe(200);
    const res = await api(tokens.staffB, 'GET', `/machinery/fuel/storages/${storage.id}/ledger`);
    expect(res.status).toBe(403);
  });

  it('bounded summary aggregates by entry type', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 100)).status).toBe(200);
    await postReceiptDirect(storage.id, 50);
    await postReceiptDirect(storage.id, 30);
    const summary = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}/summary`);
    expect(summary.status).toBe(200);
    const receiptRow = summary.body.byType.find((r: any) => r.entryType === 'RECEIPT');
    expect(receiptRow.count).toBe(2);
    expect(Number(receiptRow.totalInLitres)).toBe(80);
    expect(Number(summary.body.closingBalanceLitres)).toBe(180);
  });
});

// ===========================================================================
// LOW-STOCK ALERTS — episode lifecycle, hysteresis, dedupe, threshold edits
// ===========================================================================

maybe('low-stock alert episodes', () => {
  async function alertsList(storageId?: string): Promise<Res> {
    const q = storageId !== undefined ? `?storageId=${storageId}` : '';
    return api(tokens.pi, 'GET', `/machinery/fuel/alerts${q}`);
  }

  it('crossing the threshold opens exactly one durable episode', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 600)).status).toBe(200);
    // Loss adjustment of 150 → 450 ≤ 500 threshold.
    const proposal = await api(tokens.staffA, 'POST', `/machinery/fuel/storages/${storage.id}/adjustments`, {
      body: { kind: 'LOSS', quantityLitres: 150, reasonText: 'leak at valve', idempotencyKey: uniq('idem') },
    });
    await api(tokens.pi, 'POST', `/machinery/fuel/adjustments/${proposal.body.adjustment.id}/decide`, {
      body: { outcome: 'APPROVED', expectedVersion: proposal.body.adjustment.version, idempotencyKey: uniq('idem') },
    });
    const alerts = await alertsList(storage.id);
    expect(alerts.status).toBe(200);
    const open = alerts.body.items.filter((a: any) => a.status === 'OPEN');
    expect(open).toHaveLength(1);
    expect(Number(open[0].openedAtBalanceLitres)).toBe(450);

    // A further posting below threshold must NOT open a second episode.
    const proposal2 = await api(tokens.staffA, 'POST', `/machinery/fuel/storages/${storage.id}/adjustments`, {
      body: { kind: 'LOSS', quantityLitres: 50, reasonText: 'further leak', idempotencyKey: uniq('idem') },
    });
    await api(tokens.pi, 'POST', `/machinery/fuel/adjustments/${proposal2.body.adjustment.id}/decide`, {
      body: { outcome: 'APPROVED', expectedVersion: proposal2.body.adjustment.version, idempotencyKey: uniq('idem') },
    });
    const after = await alertsList(storage.id);
    expect(after.body.items.filter((a: any) => a.status === 'OPEN')).toHaveLength(1);
  });

  it('hysteresis: replenishment below recovery does not resolve; reaching recovery does', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA, {
      lowStockThresholdLitres: 500,
      lowStockRecoveryLitres: 800,
    });
    expect((await openStorage(storage.id, 400)).status).toBe(200);
    // Opening at 400 ≤ 500 opens the episode immediately.
    let alerts = await alertsList(storage.id);
    expect(alerts.body.items.filter((a: any) => a.status === 'OPEN')).toHaveLength(1);

    // Replenish to 600 — above threshold but below recovery: stays open.
    await postReceiptDirect(storage.id, 200);
    alerts = await alertsList(storage.id);
    expect(alerts.body.items.filter((a: any) => a.status === 'OPEN')).toHaveLength(1);

    // Replenish to 850 — above the 800 recovery boundary: resolves.
    await postReceiptDirect(storage.id, 250);
    alerts = await alertsList(storage.id);
    const open = alerts.body.items.filter((a: any) => a.status === 'OPEN');
    expect(open).toHaveLength(0);
    const resolved = alerts.body.items.filter((a: any) => a.status === 'RESOLVED');
    expect(resolved).toHaveLength(1);
    expect(resolved[0].resolutionReason).toBe('REPLENISHED');
  });

  it('raising the threshold above current balance opens an episode on edit', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 700)).status).toBe(200);
    let alerts = await alertsList(storage.id);
    expect(alerts.body.items.filter((a: any) => a.status === 'OPEN')).toHaveLength(0);
    const detail = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}`);
    const edited = await api(tokens.pi, 'PATCH', `/machinery/fuel/storages/${storage.id}`, {
      body: {
        lowStockThresholdLitres: 750,
        expectedVersion: detail.body.version,
        idempotencyKey: uniq('idem'),
      },
    });
    expect(edited.status).toBe(200);
    alerts = await alertsList(storage.id);
    expect(alerts.body.items.filter((a: any) => a.status === 'OPEN')).toHaveLength(1);
  });

  it('disabling alerts freezes notifications but never falsifies the episode', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 400)).status).toBe(200);
    let alerts = await alertsList(storage.id);
    expect(alerts.body.items.filter((a: any) => a.status === 'OPEN')).toHaveLength(1);
    const detail = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}`);
    const disabled = await api(tokens.pi, 'PATCH', `/machinery/fuel/storages/${storage.id}`, {
      body: { lowStockAlertsEnabled: false, expectedVersion: detail.body.version, idempotencyKey: uniq('idem') },
    });
    expect(disabled.status).toBe(200);
    // The episode factually remains open — preferences never rewrite stock truth.
    alerts = await alertsList(storage.id);
    expect(alerts.body.items.filter((a: any) => a.status === 'OPEN')).toHaveLength(1);
  });

  it('acknowledgement is recorded on the episode', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 400)).status).toBe(200);
    const alerts = await alertsList(storage.id);
    const episode = alerts.body.items[0];
    const ack = await api(tokens.pi, 'POST', `/machinery/fuel/alerts/${episode.id}/acknowledge`, {
      body: { idempotencyKey: uniq('idem') },
    });
    expect(ack.status).toBe(200);
    expect(Array.isArray(ack.body.acknowledgedByPrincipalIds)).toBe(true);
    expect(ack.body.acknowledgedByPrincipalIds.length).toBeGreaterThanOrEqual(1);
  });
});

// ===========================================================================
// STORAGE DEACTIVATION — nonzero balance, pending work, reactivation
// ===========================================================================

maybe('storage deactivation rules', () => {
  it('nonzero balance blocks deactivation', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 100)).status).toBe(200);
    const detail = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}`);
    const res = await api(tokens.pi, 'POST', `/machinery/fuel/storages/${storage.id}/deactivate`, {
      body: { reason: 'tank decommissioned', expectedVersion: detail.body.version, idempotencyKey: uniq('idem') },
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('MACHINE_FUEL_STORAGE_HAS_BALANCE');
  });

  it('pending adjustment decisions block deactivation', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 0)).status).toBe(200);
    await api(tokens.staffA, 'POST', `/machinery/fuel/storages/${storage.id}/adjustments`, {
      body: { kind: 'GAIN', quantityLitres: 5, reasonText: 'found discrepancy', idempotencyKey: uniq('idem') },
    });
    const detail = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}`);
    const res = await api(tokens.pi, 'POST', `/machinery/fuel/storages/${storage.id}/deactivate`, {
      body: { reason: 'decommission', expectedVersion: detail.body.version, idempotencyKey: uniq('idem') },
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('MACHINE_FUEL_STORAGE_PENDING_WORK');
  });

  it('outstanding transfers block deactivation', async () => {
    const src = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(src.id, 500)).status).toBe(200);
    const dst = await makeStorage(IDS.siteB, IDS.deptMachB);
    expect((await openStorage(dst.id, 0)).status).toBe(200);
    const transfer = await api(tokens.pi, 'POST', '/machinery/fuel/transfers', {
      body: {
        sourceStorageId: src.id,
        destinationStorageId: dst.id,
        quantityLitres: 500,
        reasonText: 'emptying for decommission',
        idempotencyKey: uniq('idem'),
      },
    });
    await api(tokens.pi, 'POST', `/machinery/fuel/transfers/${transfer.body.transfer.id}/dispatch`, {
      body: { expectedVersion: transfer.body.transfer.version, idempotencyKey: uniq('idem') },
    });
    // Zero balance now, but the in-transit transfer is outstanding.
    const detail = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${src.id}`);
    const res = await api(tokens.pi, 'POST', `/machinery/fuel/storages/${src.id}/deactivate`, {
      body: { reason: 'decommission', expectedVersion: detail.body.version, idempotencyKey: uniq('idem') },
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('MACHINE_FUEL_STORAGE_PENDING_WORK');
  });

  it('clean empty storage deactivates and rejects further stock operations', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 0)).status).toBe(200);
    const detail = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}`);
    const res = await api(tokens.pi, 'POST', `/machinery/fuel/storages/${storage.id}/deactivate`, {
      body: { reason: 'decommission', expectedVersion: detail.body.version, idempotencyKey: uniq('idem') },
    });
    expect(res.status).toBe(200);
    const receipt = await api(tokens.pi, 'POST', `/machinery/fuel/storages/${storage.id}/receipts`, {
      body: { deliveredAt: new Date().toISOString(), actualQuantityLitres: 100, idempotencyKey: uniq('idem') },
    });
    expect(receipt.status).toBe(409);
    expect(receipt.body.error.code).toBe('MACHINE_FUEL_STORAGE_INACTIVE');
  });
});

// ===========================================================================
// OPERATION REVOCATION — disabled machinery ops block actions immediately
// ===========================================================================

maybe('operation revocation', () => {
  it('disabling STOCK_RECEIVE for a machinery employee blocks receipt recording', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 0)).status).toBe(200);
    // Baseline: staffA can draft a receipt.
    const ok = await api(tokens.staffA, 'POST', `/machinery/fuel/storages/${storage.id}/receipts`, {
      body: { deliveredAt: new Date().toISOString(), actualQuantityLitres: 10, idempotencyKey: uniq('idem') },
    });
    expect(ok.status).toBe(200);
    // Administrator disables the operation for this employee at the department.
    await prisma.employeeOperation.create({
      data: {
        companyId: IDS.company,
        employeeId: IDS.staffAEmployee,
        departmentId: IDS.deptMachA,
        operationKey: 'MACHINERY_FUEL_STOCK_RECEIVE',
        status: 'INACTIVE',
      },
    });
    const denied = await api(tokens.staffA, 'POST', `/machinery/fuel/storages/${storage.id}/receipts`, {
      body: { deliveredAt: new Date().toISOString(), actualQuantityLitres: 10, idempotencyKey: uniq('idem') },
    });
    expect(denied.status).toBe(403);
    // PI at project scope is unaffected — their authority is leadership-inherited.
    const piOk = await api(tokens.pi, 'POST', `/machinery/fuel/storages/${storage.id}/receipts`, {
      body: { deliveredAt: new Date().toISOString(), actualQuantityLitres: 10, idempotencyKey: uniq('idem') },
    });
    expect(piOk.status).toBe(200);
    // Cleanup so later tests are unaffected.
    await prisma.employeeOperation.deleteMany({
      where: { companyId: IDS.company, employeeId: IDS.staffAEmployee, operationKey: 'MACHINERY_FUEL_STOCK_RECEIVE' },
    });
  });
});

// ===========================================================================
// STRICT BODY — unknown fields rejected, no silent stripping
// ===========================================================================

maybe('input contract enforcement', () => {
  it('unknown fields in mutation bodies are rejected', async () => {
    const res = await api(tokens.pi, 'POST', '/machinery/fuel/storages', {
      body: {
        siteId: IDS.siteA,
        departmentId: IDS.deptMachA,
        code: uniq('TK'),
        name: 'Strictness probe',
        idempotencyKey: uniq('idem'),
        postedBalanceLitres: 99999,
      },
    });
    expect(res.status).toBe(400);
  });

  it('client cannot write actor identity or balance through any field', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    const res = await api(tokens.pi, 'POST', `/machinery/fuel/storages/${storage.id}/opening-balance`, {
      body: {
        observedQuantityLitres: 100,
        countedAt: new Date().toISOString(),
        measurementMethod: 'DIP_ROD',
        idempotencyKey: uniq('idem'),
        countedByPrincipalId: IDS.staffAPrincipal,
      },
    });
    expect(res.status).toBe(400);
  });
});

// ===========================================================================
// OUTBOX + NOTIFICATION WIRING — durable events, recipient isolation, dedupe
// ===========================================================================

maybe('outbox and notification wiring', () => {
  async function outboxOf(eventType: string, aggregateId?: string) {
    return prisma.outboxEvent.findMany({
      where: {
        companyId: IDS.company,
        eventType,
        ...(aggregateId !== undefined ? { aggregateId } : {}),
      },
      orderBy: { id: 'asc' },
    });
  }

  it('receipt posting commits a durable outbox event with scoped recipients', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 0)).status).toBe(200);
    const posted = await postReceiptDirect(storage.id, 100);
    const events = await outboxOf('MACHINE_FUEL_RECEIPT_POSTED', posted.receipt.id);
    expect(events).toHaveLength(1);
    const receiptEvent = events[0];
    if (receiptEvent === undefined) throw new Error('missing receipt outbox event');
    const recipients = (receiptEvent.payload as any).recipientPrincipalIds as string[];
    // Responsible machinery staff at the department are recipients.
    expect(recipients).toContain(IDS.staffAPrincipal);
    // The posting actor (PI) is excluded from their own notification.
    expect(recipients).not.toContain(IDS.piPrincipal);
    // Recipient isolation: site-B staff are never in the audience.
    expect(recipients).not.toContain(IDS.staffBPrincipal);
    expect(receiptEvent.status).toBe('PENDING');
  });

  it('low-stock opening emits exactly one OPENED event per episode', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 450)).status).toBe(200);
    // Scope assertions to this storage's episodes — earlier tests share the DB.
    const episodeIds = async (): Promise<string[]> =>
      (
        await prisma.machineFuelAlertEpisode.findMany({
          where: { storageId: storage.id },
          select: { id: true },
        })
      ).map((e) => e.id);
    const forEpisodes = async (eventType: string) =>
      prisma.outboxEvent.count({
        where: { companyId: IDS.company, eventType, aggregateId: { in: await episodeIds() } },
      });
    expect(await episodeIds()).toHaveLength(1);
    expect(await forEpisodes('MACHINE_FUEL_LOW_STOCK_OPENED')).toBe(1);
    // Further below-threshold postings emit no additional OPENED events.
    const proposal = await api(tokens.staffA, 'POST', `/machinery/fuel/storages/${storage.id}/adjustments`, {
      body: { kind: 'LOSS', quantityLitres: 50, reasonText: 'evaporation', idempotencyKey: uniq('idem') },
    });
    await api(tokens.pi, 'POST', `/machinery/fuel/adjustments/${proposal.body.adjustment.id}/decide`, {
      body: { outcome: 'APPROVED', expectedVersion: proposal.body.adjustment.version, idempotencyKey: uniq('idem') },
    });
    expect(await episodeIds()).toHaveLength(1);
    expect(await forEpisodes('MACHINE_FUEL_LOW_STOCK_OPENED')).toBe(1);
    // Replenishment past recovery emits RESOLVED exactly once.
    await postReceiptDirect(storage.id, 600);
    expect(await forEpisodes('MACHINE_FUEL_LOW_STOCK_RESOLVED')).toBe(1);
  });

  it('count variance notifies but never moves stock', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 1000)).status).toBe(200);
    const recorded = await api(tokens.staffA, 'POST', `/machinery/fuel/storages/${storage.id}/counts`, {
      body: {
        countedAt: new Date().toISOString(),
        observedQuantityLitres: 980,
        measurementMethod: 'DIP_ROD',
        idempotencyKey: uniq('idem'),
      },
    });
    expect(recorded.status).toBe(200);
    const variance = await outboxOf('MACHINE_FUEL_COUNT_VARIANCE', recorded.body.count.id);
    expect(variance).toHaveLength(1);
    const position = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storage.id}/position`);
    expect(Number(position.body.current.balanceLitres)).toBe(1000);
  });

  it('transfer dispatch and receipt emit events to the opposite side', async () => {
    const src = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(src.id, 500)).status).toBe(200);
    const dst = await makeStorage(IDS.siteB, IDS.deptMachB);
    expect((await openStorage(dst.id, 0)).status).toBe(200);
    const created = await api(tokens.pi, 'POST', '/machinery/fuel/transfers', {
      body: {
        sourceStorageId: src.id,
        destinationStorageId: dst.id,
        quantityLitres: 100,
        reasonText: 'replenishment',
        idempotencyKey: uniq('idem'),
      },
    });
    await api(tokens.pi, 'POST', `/machinery/fuel/transfers/${created.body.transfer.id}/dispatch`, {
      body: { expectedVersion: created.body.transfer.version, idempotencyKey: uniq('idem') },
    });
    const dispatched = await outboxOf('MACHINE_FUEL_TRANSFER_DISPATCHED', created.body.transfer.id);
    expect(dispatched).toHaveLength(1);
    const dispatchEvent = dispatched[0];
    if (dispatchEvent === undefined) throw new Error('missing dispatch outbox event');
    const destAudience = (dispatchEvent.payload as any).recipientPrincipalIds as string[];
    expect(destAudience).toContain(IDS.staffBPrincipal);
    expect(destAudience).not.toContain(IDS.staffAPrincipal);
  });
});

// ===========================================================================
// TRANSACTION ROLLBACK — a failed posting leaves no partial writes
// ===========================================================================

maybe('transaction atomicity', () => {
  it('insufficient-stock approval leaves no ledger, audit, or outbox residue', async () => {
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    expect((await openStorage(storage.id, 30)).status).toBe(200);
    const auditApproved = () =>
      prisma.auditLog.count({
        where: { companyId: IDS.company, entityType: 'MACHINE_FUEL_ADJUSTMENT', action: 'MACHINE_FUEL_ADJUSTMENT_APPROVED' },
      });
    const before = {
      ledger: await prisma.machineFuelLedgerEntry.count({ where: { storageId: storage.id } }),
      audit: await auditApproved(),
      outbox: await prisma.outboxEvent.count({ where: { companyId: IDS.company, eventType: 'MACHINE_FUEL_ADJUSTMENT_APPROVED' } }),
    };
    const proposal = await api(tokens.staffA, 'POST', `/machinery/fuel/storages/${storage.id}/adjustments`, {
      body: { kind: 'LOSS', quantityLitres: 50, reasonText: 'too much', idempotencyKey: uniq('idem') },
    });
    const decision = await api(tokens.pi, 'POST', `/machinery/fuel/adjustments/${proposal.body.adjustment.id}/decide`, {
      body: { outcome: 'APPROVED', expectedVersion: proposal.body.adjustment.version, idempotencyKey: uniq('idem') },
    });
    expect(decision.status).toBe(409);
    expect(
      await prisma.machineFuelLedgerEntry.count({ where: { storageId: storage.id } }),
    ).toBe(before.ledger);
    // Zero NEW approval audit rows anywhere in the company — the failed
    // transaction rolled back completely (earlier tests legitimately have some).
    expect(await auditApproved()).toBe(before.audit);
    expect(
      await prisma.outboxEvent.count({ where: { companyId: IDS.company, eventType: 'MACHINE_FUEL_ADJUSTMENT_APPROVED' } }),
    ).toBe(before.outbox);
    // The adjustment itself remains PENDING — a failed approval never
    // half-decides; it can be retried after stock is replenished.
    const adjustment = await api(tokens.pi, 'GET', `/machinery/fuel/adjustments/${proposal.body.adjustment.id}`);
    expect(adjustment.body.status).toBe('PENDING_APPROVAL');
  });
});
