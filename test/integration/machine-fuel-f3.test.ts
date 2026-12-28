/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-explicit-any -- Test-harness boundary: injected JSON responses flow through one typed-any Res body; every behavioral assertion in this suite proves the exact response shape it reads. Src modules remain fully strict. */
/**
 * Diesel/Fuel F3+F4 — machine level observations, external fills, consumption
 * cycles with supersession provenance, reviews, aggregation, and offline
 * reconciliation cases. Real-PostgreSQL integration suite against the
 * disposable erp_test database (buildApp + real login JWTs).
 *
 * Binding examples verified exactly:
 *   1. issue 100 L without measured endpoints → consumption unavailable
 *   2. opening 100, closing 60, no additions/removals, 4 engine hours → 40 L @ 10 L/h
 *   3. comparable full-to-full cycle with 40 L added over 4 engine hours → 10 L/h
 *   4. opening 100, closing 50, measured drain 10 L, 4 engine hours → 40 L @ 10 L/h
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
import { MachineFuelConsumptionService } from '../../src/modules/machinery/fuel/consumption-service.js';
import { MachineFuelRecomputeWorker } from '../../src/modules/machinery/fuel/recompute-worker.js';
import { MachineFuelAlertWorker } from '../../src/modules/machinery/fuel/worker.js';
import { runFuelTx } from '../../src/modules/machinery/fuel/tx-retry.js';
import { AppError } from '../../src/common/errors/app-error.js';
import { ERR2 } from '../../src/modules/machinery/fuel/types.js';
import { resolveTestDbUrl } from './test-db-url.js';
import { resolveTestRedisUrl } from './test-redis-url.js';

const PASSWORD = 'Fuel3Pass123!';
const HOUR = 3600 * 1000;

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
      code: `F3-M${machineSeq}`,
      departmentId: deptId,
      siteId,
      projectId: IDS.projectA,
      categoryId: IDS.category,
      categoryRevision: 1,
      ownershipType: 'COMPANY_OWNED',
      name: `F3 Fixture ${machineSeq}`,
      status: 'REGISTERED',
      registerState: 'ACTIVE_ENTRY',
      capacityValue: 20,
      capacityUnit: 'TON',
      energyType: 'DIESEL',
      tankCapacityLitres: 600,
      hasHourMeter: true,
      hasOdometer: true,
      idempotencyKey: `f3-m${machineSeq}-${Date.now()}`,
      idempotencyFingerprint: `fp-${machineSeq}`,
      ...overrides,
    },
  });
}

async function makeDocument(suffix: string, siteId?: string): Promise<string> {
  const doc = await prisma.document.create({
    data: {
      companyId: IDS.company,
      storageKey: `test/${suffix}-${Math.random().toString(36).slice(2)}`,
      originalFileName: `${suffix}.pdf`,
      declaredContentType: 'application/pdf',
      status: 'AVAILABLE',
      scopeType: siteId !== undefined ? 'SITE' : 'COMPANY',
      siteId: siteId ?? null,
      projectId: siteId !== undefined ? IDS.projectA : null,
    },
  });
  return doc.id;
}

async function makeStorage(
  siteId: string,
  deptId: string,
  overrides: Record<string, unknown> = {},
): Promise<any> {
  const res = await api(tokens.pi, 'POST', '/machinery/fuel/storages', {
    body: {
      siteId,
      departmentId: deptId,
      code: uniq('TK3'),
      name: 'F3 diesel tank',
      idempotencyKey: uniq('idem'),
      ...overrides,
    },
  });
  expect(res.status).toBe(200);
  return res.body.storage;
}

async function openStorage(storageId: string, quantity: number) {
  const res = await api(
    tokens.pi,
    'POST',
    `/machinery/fuel/storages/${storageId}/opening-balance`,
    {
      body: {
        observedQuantityLitres: quantity,
        countedAt: new Date(Date.now() - HOUR).toISOString(),
        measurementMethod: 'DIP_ROD',
        idempotencyKey: uniq('idem'),
      },
    },
  );
  expect(res.status).toBe(200);
}

async function positionLitres(storageId: string): Promise<number> {
  const res = await api(tokens.pi, 'GET', `/machinery/fuel/storages/${storageId}/position`, {});
  expect(res.status).toBe(200);
  return Number(res.body.current.balanceLitres ?? res.body.position?.balanceLitres);
}

async function directIssue(token: string, body: Record<string, unknown>): Promise<Res> {
  return api(token, 'POST', '/machinery/fuel/issues', {
    body: {
      idempotencyKey: uniq('idem'),
      directIssueReason: 'test direct issue reason',
      ...body,
    },
  });
}

async function observe(
  token: string,
  machineId: string,
  body: Record<string, unknown>,
): Promise<Res> {
  return api(token, 'POST', `/machinery/fuel/machines/${machineId}/level-observations`, {
    body: { idempotencyKey: uniq('idem'), ...body },
  });
}

async function compute(
  token: string,
  machineId: string,
  body: Record<string, unknown>,
): Promise<Res> {
  return api(token, 'POST', `/machinery/fuel/machines/${machineId}/consumption-cycles`, {
    body: { idempotencyKey: uniq('idem'), ...body },
  });
}

async function putSettings(patch: Record<string, unknown>) {
  const current = await api(tokens.owner, 'GET', '/machinery/fuel/settings', {});
  expect(current.status).toBe(200);
  const res = await api(tokens.owner, 'PUT', '/machinery/fuel/settings', {
    body: { ...patch, expectedVersion: current.body.version, idempotencyKey: uniq('idem') },
  });
  expect(res.status).toBe(200);
}

async function enableDirectIssue() {
  await putSettings({ directIssueEnabled: true });
}

async function setHourFallback(enabled: boolean) {
  await putSettings({ consumptionHourFallbackEnabled: enabled });
}

const T0 = new Date('2027-01-10T08:00:00.000Z');

/** Drain the durable recompute queue until this machine's jobs all reach a
 *  terminal state. Each tick claims only batchSize rows and the shared suite
 *  leaves a backlog; jobs in retry backoff are waited out briefly. */
async function drainFuelRecompute(worker: MachineFuelRecomputeWorker, machineId: string) {
  for (let i = 0; i < 40; i += 1) {
    const unfinished = await prisma.machineFuelRecomputeJob.count({
      where: { machineId, status: { in: ['PENDING', 'PROCESSING'] } },
    });
    if (unfinished === 0) return;
    const due = await prisma.machineFuelRecomputeJob.count({
      where: {
        machineId,
        status: { in: ['PENDING', 'PROCESSING'] },
        OR: [{ nextAttemptAt: { lte: new Date() } }, { status: 'PROCESSING' }],
      },
    });
    if (due > 0) {
      await worker.tick();
    } else {
      await new Promise((r) => setTimeout(r, 400)); // retry-backoff window
    }
  }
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
      JWT_SECRET: 'fuel3-http-secret-fuel3-http-secret-fuel-42',
      NOTIFICATIONS_WORKER: 'off',
      APP_BASE_URL: 'http://localhost:3000',
      CLAIM_URL_ORIGINS: 'http://localhost:3000',
    },
  });
  await app.redis.connect();

  const company = await prisma.company.create({ data: { code: 'FUEL3-C', name: 'Fuel3 Co' } });
  IDS.company = company.id;
  const companyB = await prisma.company.create({ data: { code: 'FUEL3-X', name: 'Rival3 Co' } });
  IDS.companyB = companyB.id;
  const ho = await prisma.headOffice.create({
    data: { companyId: company.id, code: 'HO3', name: 'HO3', isPrimary: true },
  });
  const projectA = await prisma.project.create({
    data: {
      companyId: company.id,
      headOfficeId: ho.id,
      code: 'PA3',
      name: 'Project A3',
      timezone: 'Asia/Kolkata',
    },
  });
  IDS.projectA = projectA.id;
  const siteA = await prisma.site.create({
    data: { companyId: company.id, projectId: projectA.id, code: 'SA3', name: 'Site A3' },
  });
  const siteB = await prisma.site.create({
    data: { companyId: company.id, projectId: projectA.id, code: 'SB3', name: 'Site B3' },
  });
  IDS.siteA = siteA.id;
  IDS.siteB = siteB.id;

  const category = await prisma.machineryCategory.create({
    data: {
      companyId: company.id,
      key: 'F3-EXC',
      name: 'Excavator',
      status: 'PUBLISHED',
      latestRevision: 1,
      descriptor: {},
    },
  });
  IDS.category = category.id;

  for (const [siteId, code] of [
    [siteA.id, 'MCH3-A'],
    [siteB.id, 'MCH3-B'],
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
    if (code === 'MCH3-A') IDS.deptMachA = dept.id;
    else IDS.deptMachB = dept.id;
  }

  const ownerPid = await makePrincipal('f3-owner@test.local');
  const ownerRole = await makeRole(company.id, 'COMPANY_OWNER');
  await assignRole(ownerPid, ownerRole, company.id, { scopeType: 'COMPANY' });
  const ownerEmp = await makeEmployee(company.id, ownerPid, 'F3-OWNER');
  await prisma.departmentMembership.create({
    data: {
      companyId: company.id,
      employeeId: ownerEmp,
      departmentId: IDS.deptMachA,
      isPrimary: true,
    },
  });
  tokens.owner = await login('f3-owner@test.local');

  const piPid = await makePrincipal('f3-pi@test.local');
  const piRole = await makeRole(company.id, 'PROJECT_INCHARGE');
  await assignRole(piPid, piRole, company.id, { scopeType: 'PROJECT', projectId: projectA.id });
  await makeEmployee(company.id, piPid, 'F3-PI');
  tokens.pi = await login('f3-pi@test.local');

  const staffRole = await makeRole(company.id, 'MACHINERY_STAFF');
  const staffPid = await makePrincipal('f3-staff@test.local');
  await assignRole(staffPid, staffRole, company.id, { scopeType: 'SITE', siteId: siteA.id });
  IDS.staffAEmployee = await makeEmployee(company.id, staffPid, 'F3-STAFF');
  await prisma.departmentMembership.create({
    data: {
      companyId: company.id,
      employeeId: IDS.staffAEmployee,
      departmentId: IDS.deptMachA,
      isPrimary: true,
    },
  });
  tokens.staffA = await login('f3-staff@test.local');

  const staff2Pid = await makePrincipal('f3-staff2@test.local');
  await assignRole(staff2Pid, staffRole, company.id, { scopeType: 'SITE', siteId: siteA.id });
  IDS.staffA2Employee = await makeEmployee(company.id, staff2Pid, 'F3-STAFF2');
  await prisma.departmentMembership.create({
    data: {
      companyId: company.id,
      employeeId: IDS.staffA2Employee,
      departmentId: IDS.deptMachA,
      isPrimary: true,
    },
  });
  tokens.staffA2 = await login('f3-staff2@test.local');

  const bPid = await makePrincipal('f3-staffb@test.local');
  await assignRole(bPid, staffRole, company.id, { scopeType: 'SITE', siteId: siteB.id });
  const bEmp = await makeEmployee(company.id, bPid, 'F3-STAFFB');
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: bEmp, departmentId: IDS.deptMachB, isPrimary: true },
  });
  tokens.staffB = await login('f3-staffb@test.local');

  const readerPid = await makePrincipal('f3-reader@test.local');
  const empRole = await makeRole(company.id, 'EMPLOYEE');
  await assignRole(readerPid, empRole, company.id, { scopeType: 'COMPANY' });
  await makeEmployee(company.id, readerPid, 'F3-READER');
  tokens.reader = await login('f3-reader@test.local');

  const xPid = await makePrincipal('f3-x@test.local');
  const xRole = await makeRole(companyB.id, 'COMPANY_OWNER');
  await assignRole(xPid, xRole, companyB.id, { scopeType: 'COMPANY' });
  await makeEmployee(companyB.id, xPid, 'F3-X-1');
  tokens.other = await login('f3-x@test.local');

  await enableDirectIssue();
});

afterAll(async () => {
  await (app as FastifyInstance | undefined)?.close();
  await (prisma as PrismaClient | undefined)?.$disconnect();
  await (pool as pg.Pool | undefined)?.end();
});

maybe('machine fuel F3 — observations, external fills, consumption cycles', () => {
  it('records an independent measured observation with evidence', async () => {
    const machine = await makeMachine(IDS.siteA, IDS.deptMachA);
    const docId = await makeDocument('obs');
    const res = await observe(tokens.staffA, machine.id, {
      method: 'MEASURED_LITRES',
      quantityLitres: 120,
      observedAt: new Date().toISOString(),
      hourMeterReading: 50,
      photoDocumentId: docId,
      notes: 'morning dip',
    });
    expect(res.status).toBe(200);
    expect(res.body.observation.method).toBe('MEASURED_LITRES');
    expect(Number(res.body.observation.quantityLitres)).toBe(120);
    expect(res.body.replayed).toBe(false);
    const audit = await prisma.auditLog.count({
      where: {
        companyId: IDS.company,
        entityType: 'MACHINE_FUEL_LEVEL_OBSERVATION',
        entityId: res.body.observation.id,
      },
    });
    expect(audit).toBe(1);
  });

  it('rejects measured observations beyond tank capacity and litre methods without quantity', async () => {
    const machine = await makeMachine(IDS.siteA, IDS.deptMachA);
    const over = await observe(tokens.staffA, machine.id, {
      method: 'MEASURED_LITRES',
      quantityLitres: 700,
      observedAt: new Date().toISOString(),
    });
    expect(over.status).toBe(422);
    expect(over.body.error?.code ?? over.body.code).toBe('MACHINE_FUEL_TANK_CAPACITY_EXCEEDED');
    const missing = await observe(tokens.staffA, machine.id, {
      method: 'GAUGE_LITRES',
      observedAt: new Date().toISOString(),
    });
    expect(missing.status).toBe(422);
  });

  it('accepts visual/unknown observations without coercing litres', async () => {
    const machine = await makeMachine(IDS.siteA, IDS.deptMachA);
    const visual = await observe(tokens.staffA, machine.id, {
      method: 'VISUAL_PERCENT',
      percentVisual: 60,
      observedAt: new Date().toISOString(),
    });
    expect(visual.status).toBe(200);
    expect(visual.body.observation.quantityLitres).toBeNull();
    const unknown = await observe(tokens.staffA, machine.id, {
      method: 'UNKNOWN',
      observedAt: new Date().toISOString(),
    });
    expect(unknown.status).toBe(200);
  });

  it('denies observation recording to out-of-scope and read-only actors', async () => {
    const machine = await makeMachine(IDS.siteA, IDS.deptMachA);
    const b = await observe(tokens.staffB, machine.id, {
      method: 'UNKNOWN',
      observedAt: new Date().toISOString(),
    });
    expect(b.status).toBe(403);
    const reader = await observe(tokens.reader, machine.id, {
      method: 'UNKNOWN',
      observedAt: new Date().toISOString(),
    });
    expect(reader.status).toBe(403);
    const cross = await observe(tokens.other, machine.id, {
      method: 'UNKNOWN',
      observedAt: new Date().toISOString(),
    });
    expect([401, 403]).toContain(cross.status);
  });

  it('records an external vendor fill without any stock movement or ledger entry', async () => {
    const machine = await makeMachine(IDS.siteA, IDS.deptMachA);
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    await openStorage(storage.id, 500);
    const before = await positionLitres(storage.id);
    const res = await api(
      tokens.staffA,
      'POST',
      `/machinery/fuel/machines/${machine.id}/external-fills`,
      {
        body: {
          sourceType: 'EXTERNAL_VENDOR',
          quantityLitres: 80,
          dispensedAt: new Date().toISOString(),
          externalVendorText: 'Highway Fuel Services',
          externalReferenceText: 'INV-9912',
          recipientNameText: 'Contract operator',
          hourMeterReading: 77.5,
          idempotencyKey: uniq('idem'),
        },
      },
    );
    expect(res.status).toBe(200);
    expect(res.body.fill.sourceType).toBe('EXTERNAL_VENDOR');
    expect(res.body.fill.storageId).toBeNull();
    expect(res.body.fill.issueId).toBeNull();
    const after = await positionLitres(storage.id);
    expect(after).toBe(before);
    const ledger = await api(
      tokens.pi,
      'GET',
      `/machinery/fuel/storages/${storage.id}/ledger?limit=200`,
      {},
    );
    const entries = ledger.body.items.filter((e: any) => e.machineId === machine.id);
    expect(entries.length).toBe(0);
    const audit = await prisma.auditLog.count({
      where: {
        companyId: IDS.company,
        action: 'MACHINE_FUEL_EXTERNAL_FILL_RECORDED',
        entityId: res.body.fill.id,
      },
    });
    expect(audit).toBe(1);
    const outbox = await prisma.outboxEvent.count({
      where: {
        companyId: IDS.company,
        eventType: 'MACHINE_FUEL_EXTERNAL_FILL_RECORDED',
        aggregateId: res.body.fill.id,
      },
    });
    expect(outbox).toBe(1);
  });

  it('requires vendor identity for external fills and evidence for full-tank claims', async () => {
    const machine = await makeMachine(IDS.siteA, IDS.deptMachA);
    const noVendor = await api(
      tokens.staffA,
      'POST',
      `/machinery/fuel/machines/${machine.id}/external-fills`,
      {
        body: {
          sourceType: 'EXTERNAL_VENDOR',
          quantityLitres: 40,
          dispensedAt: new Date().toISOString(),
          idempotencyKey: uniq('idem'),
        },
      },
    );
    expect(noVendor.status).toBe(422);
    const noEvidence = await api(
      tokens.staffA,
      'POST',
      `/machinery/fuel/machines/${machine.id}/external-fills`,
      {
        body: {
          sourceType: 'SUPPLIER',
          quantityLitres: 40,
          dispensedAt: new Date().toISOString(),
          fullTankIndicator: true,
          idempotencyKey: uniq('idem'),
        },
      },
    );
    expect(noEvidence.status).toBe(422);
  });

  it('external fill litre levels become observation endpoints automatically', async () => {
    const machine = await makeMachine(IDS.siteA, IDS.deptMachA);
    const res = await api(
      tokens.staffA,
      'POST',
      `/machinery/fuel/machines/${machine.id}/external-fills`,
      {
        body: {
          sourceType: 'SUPPLIER',
          quantityLitres: 60,
          dispensedAt: new Date().toISOString(),
          preFillLevel: { method: 'MEASURED_LITRES', quantityLitres: 20 },
          postFillLevel: { method: 'MEASURED_LITRES', quantityLitres: 80 },
          idempotencyKey: uniq('idem'),
        },
      },
    );
    expect(res.status).toBe(200);
    const obs = await prisma.machineFuelLevelObservation.findMany({
      where: { companyId: IDS.company, fillId: res.body.fill.id },
    });
    expect(obs.length).toBe(2);
    expect(obs.map((o) => o.sourceKind).sort()).toEqual(['FILL_POST', 'FILL_PRE']);
  });

  // ------------------------------------------------------------------
  // BINDING EXAMPLE 1 — issued fuel without measured endpoints is not
  // consumable arithmetic. Never a guess.
  // ------------------------------------------------------------------
  it('binding 1: issued fuel without measured endpoints yields unavailable consumption', async () => {
    const machine = await makeMachine(IDS.siteA, IDS.deptMachA);
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    await openStorage(storage.id, 500);
    const issue = await directIssue(tokens.staffA, {
      storageId: storage.id,
      machineId: machine.id,
      quantityLitres: 100,
      dispensedAt: new Date(T0.getTime() + HOUR).toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
    });
    expect(issue.status).toBe(200);
    const open = await observe(tokens.staffA, machine.id, {
      method: 'UNKNOWN',
      observedAt: T0.toISOString(),
    });
    const close = await observe(tokens.staffA, machine.id, {
      method: 'UNKNOWN',
      observedAt: new Date(T0.getTime() + 5 * HOUR).toISOString(),
    });
    expect(open.status).toBe(200);
    expect(close.status).toBe(200);
    const res = await compute(tokens.staffA, machine.id, {
      method: 'MEASURED_BALANCE',
      openingObservationId: open.body.observation.id,
      closingObservationId: close.body.observation.id,
    });
    expect(res.status).toBe(200);
    expect(res.body.cycle.consumptionLitres).toBeNull();
    expect(res.body.cycle.litresPerHour).toBeNull();
    expect(res.body.cycle.unavailableReason).toBe('NO_MEASURED_ENDPOINTS');
  });

  // ------------------------------------------------------------------
  // BINDING EXAMPLE 2 — measured balance arithmetic exactly.
  // ------------------------------------------------------------------
  it('binding 2: opening 100, closing 60, no additions, 4 engine hours → 40 L @ 10 L/h', async () => {
    const machine = await makeMachine(IDS.siteA, IDS.deptMachA);
    const open = await observe(tokens.staffA, machine.id, {
      method: 'MEASURED_LITRES',
      quantityLitres: 100,
      observedAt: T0.toISOString(),
      hourMeterReading: 200,
    });
    const close = await observe(tokens.staffA, machine.id, {
      method: 'MEASURED_LITRES',
      quantityLitres: 60,
      observedAt: new Date(T0.getTime() + 5 * HOUR).toISOString(),
      hourMeterReading: 204,
    });
    const res = await compute(tokens.staffA, machine.id, {
      method: 'MEASURED_BALANCE',
      openingObservationId: open.body.observation.id,
      closingObservationId: close.body.observation.id,
    });
    expect(res.status).toBe(200);
    const c = res.body.cycle;
    expect(Number(c.openingLitres)).toBe(100);
    expect(Number(c.closingLitres)).toBe(60);
    expect(Number(c.fuelAddedLitres)).toBe(0);
    expect(Number(c.fuelRemovedMeasuredLitres)).toBe(0);
    expect(Number(c.consumptionLitres)).toBe(40);
    expect(Number(c.engineHours)).toBe(4);
    expect(c.engineHoursSource).toBe('HOUR_METER');
    expect(Number(c.litresPerHour)).toBe(10);
    expect(c.unavailableReason).toBeNull();
  });

  // ------------------------------------------------------------------
  // BINDING EXAMPLE 3 — full-to-full with comparable evidenced endpoints;
  // intervening partial fills count exactly once.
  // ------------------------------------------------------------------
  it('binding 3: full-to-full with 40 L added over 4 engine hours → 10 L/h, partials counted once', async () => {
    const machine = await makeMachine(IDS.siteA, IDS.deptMachA);
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    await openStorage(storage.id, 2000);
    const evDoc = await makeDocument('full-evidence');
    // opening full-tank fill at T0 (HM 200)
    const f1 = await directIssue(tokens.staffA, {
      storageId: storage.id,
      machineId: machine.id,
      quantityLitres: 150,
      dispensedAt: T0.toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
      hourMeterReading: 200,
      fullTankIndicator: true,
      fullTankEvidenceDocumentId: evDoc,
    });
    expect(f1.status).toBe(200);
    // intervening partial fill 10 L at T1 (HM 202) — counts inside the window
    const mid = await directIssue(tokens.staffA, {
      storageId: storage.id,
      machineId: machine.id,
      quantityLitres: 10,
      dispensedAt: new Date(T0.getTime() + 2 * HOUR).toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
      hourMeterReading: 202,
    });
    expect(mid.status).toBe(200);
    // closing full-tank fill 30 L at T2 (HM 204) — the closing endpoint
    const f2 = await directIssue(tokens.staffA, {
      storageId: storage.id,
      machineId: machine.id,
      quantityLitres: 30,
      dispensedAt: new Date(T0.getTime() + 4 * HOUR).toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
      hourMeterReading: 204,
      fullTankIndicator: true,
      fullTankEvidenceDocumentId: evDoc,
    });
    expect(f2.status).toBe(200);
    const res = await compute(tokens.staffA, machine.id, {
      method: 'FULL_TO_FULL',
      openingFillId: f1.body.fill.id,
      closingFillId: f2.body.fill.id,
    });
    expect(res.status).toBe(200);
    const c = res.body.cycle;
    // added in (f1, f2] = 10 (mid) + 30 (closing) = 40 exactly once
    expect(Number(c.fuelAddedLitres)).toBe(40);
    expect(Number(c.consumptionLitres)).toBe(40);
    expect(Number(c.engineHours)).toBe(4);
    expect(Number(c.litresPerHour)).toBe(10);
  });

  it('full-to-full rejects non-evidenced or partial endpoints', async () => {
    const machine = await makeMachine(IDS.siteA, IDS.deptMachA);
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    await openStorage(storage.id, 1000);
    const f1 = await directIssue(tokens.staffA, {
      storageId: storage.id,
      machineId: machine.id,
      quantityLitres: 100,
      dispensedAt: T0.toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
    });
    const f2 = await directIssue(tokens.staffA, {
      storageId: storage.id,
      machineId: machine.id,
      quantityLitres: 50,
      dispensedAt: new Date(T0.getTime() + 4 * HOUR).toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
    });
    const res = await compute(tokens.staffA, machine.id, {
      method: 'FULL_TO_FULL',
      openingFillId: f1.body.fill.id,
      closingFillId: f2.body.fill.id,
    });
    expect(res.status).toBe(422);
  });

  // ------------------------------------------------------------------
  // BINDING EXAMPLE 4 — measured non-engine removals are never engine
  // consumption.
  // ------------------------------------------------------------------
  it('binding 4: opening 100, closing 50, measured drain 10 L, 4 hours → 40 L @ 10 L/h', async () => {
    const machine = await makeMachine(IDS.siteA, IDS.deptMachA);
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    await openStorage(storage.id, 500);
    const open = await observe(tokens.staffA, machine.id, {
      method: 'MEASURED_LITRES',
      quantityLitres: 100,
      observedAt: T0.toISOString(),
      hourMeterReading: 300,
    });
    const close = await observe(tokens.staffA, machine.id, {
      method: 'MEASURED_LITRES',
      quantityLitres: 50,
      observedAt: new Date(T0.getTime() + 5 * HOUR).toISOString(),
      hourMeterReading: 304,
    });
    // measured drain mid-window: machine return of 10 L back to storage
    const ret = await api(tokens.staffA, 'POST', '/machinery/fuel/returns', {
      body: {
        storageId: storage.id,
        kind: 'MACHINE_RETURN',
        machineId: machine.id,
        quantityLitres: 10,
        measuredAt: new Date(T0.getTime() + 2 * HOUR).toISOString(),
        measurementMethod: 'DIP_ROD',
        reasonText: 'measured drain for filter maintenance',
        idempotencyKey: uniq('idem'),
      },
    });
    expect(ret.status).toBe(200);
    const res = await compute(tokens.staffA, machine.id, {
      method: 'MEASURED_BALANCE',
      openingObservationId: open.body.observation.id,
      closingObservationId: close.body.observation.id,
    });
    expect(res.status).toBe(200);
    const c = res.body.cycle;
    // naive balance would be 50; the 10 L drain is NOT engine consumption → 40
    expect(Number(c.fuelRemovedMeasuredLitres)).toBe(10);
    expect(Number(c.consumptionLitres)).toBe(40);
    expect(Number(c.litresPerHour)).toBe(10);
  });

  it('zero engine hours suppresses the rate but never the consumption litres', async () => {
    const machine = await makeMachine(IDS.siteA, IDS.deptMachA);
    const open = await observe(tokens.staffA, machine.id, {
      method: 'MEASURED_LITRES',
      quantityLitres: 100,
      observedAt: T0.toISOString(),
      hourMeterReading: 400,
    });
    const close = await observe(tokens.staffA, machine.id, {
      method: 'MEASURED_LITRES',
      quantityLitres: 70,
      observedAt: new Date(T0.getTime() + 5 * HOUR).toISOString(),
      hourMeterReading: 400,
    });
    const res = await compute(tokens.staffA, machine.id, {
      method: 'MEASURED_BALANCE',
      openingObservationId: open.body.observation.id,
      closingObservationId: close.body.observation.id,
    });
    expect(res.status).toBe(200);
    expect(Number(res.body.cycle.consumptionLitres)).toBe(30);
    expect(Number(res.body.cycle.engineHours)).toBe(0);
    expect(res.body.cycle.litresPerHour).toBeNull();
  });

  it('meter regression inside the window yields null hours with an explicit reason', async () => {
    const machine = await makeMachine(IDS.siteA, IDS.deptMachA);
    const open = await observe(tokens.staffA, machine.id, {
      method: 'MEASURED_LITRES',
      quantityLitres: 100,
      observedAt: T0.toISOString(),
      hourMeterReading: 500,
    });
    const mid = await observe(tokens.staffA, machine.id, {
      method: 'MEASURED_LITRES',
      quantityLitres: 90,
      observedAt: new Date(T0.getTime() + 2 * HOUR).toISOString(),
      hourMeterReading: 495,
    });
    expect(mid.status).toBe(200);
    const close = await observe(tokens.staffA, machine.id, {
      method: 'MEASURED_LITRES',
      quantityLitres: 80,
      observedAt: new Date(T0.getTime() + 5 * HOUR).toISOString(),
      hourMeterReading: 510,
    });
    const res = await compute(tokens.staffA, machine.id, {
      method: 'MEASURED_BALANCE',
      openingObservationId: open.body.observation.id,
      closingObservationId: close.body.observation.id,
    });
    expect(res.status).toBe(200);
    expect(res.body.cycle.engineHours).toBeNull();
    expect(res.body.cycle.litresPerHour).toBeNull();
    expect(res.body.cycle.unavailableReason).toBe('METER_REGRESSION_UNEXPLAINED');
    expect(Number(res.body.cycle.consumptionLitres)).toBe(20);
  });

  it('an approved meter reset inside the window splits the cycle — hours never computed across it', async () => {
    const machine = await makeMachine(IDS.siteA, IDS.deptMachA);
    const open = await observe(tokens.staffA, machine.id, {
      method: 'MEASURED_LITRES',
      quantityLitres: 100,
      observedAt: T0.toISOString(),
      hourMeterReading: 600,
    });
    const close = await observe(tokens.staffA, machine.id, {
      method: 'MEASURED_LITRES',
      quantityLitres: 60,
      observedAt: new Date(T0.getTime() + 5 * HOUR).toISOString(),
      hourMeterReading: 20,
    });
    // approved reset mid-window (meter replaced, baseline 0)
    const principal = await prisma.principal.findFirst({
      where: { loginId: 'f3-owner@test.local' },
    });
    await prisma.machineMeterResetException.create({
      data: {
        companyId: IDS.company,
        machineId: machine.id,
        meterType: 'HOUR_METER',
        reason: 'meter replaced after failure',
        newBaselineReading: 0,
        status: 'APPROVED',
        proposedByPrincipalId: principal?.id ?? 'missing',
        proposedAt: new Date(T0.getTime() + HOUR),
        decidedByPrincipalId: principal?.id ?? 'missing',
        decidedAt: new Date(T0.getTime() + 2 * HOUR),
      },
    });
    const res = await compute(tokens.staffA, machine.id, {
      method: 'MEASURED_BALANCE',
      openingObservationId: open.body.observation.id,
      closingObservationId: close.body.observation.id,
    });
    expect(res.status).toBe(200);
    expect(res.body.cycle.engineHours).toBeNull();
    expect(res.body.cycle.unavailableReason).toBe('METER_RESET_IN_WINDOW');
    expect(res.body.cycle.litresPerHour).toBeNull();
    expect(Number(res.body.cycle.consumptionLitres)).toBe(40);
  });

  it('estimated cycles carry the uncertainty label and never claim precision', async () => {
    const machine = await makeMachine(IDS.siteA, IDS.deptMachA);
    const open = await observe(tokens.staffA, machine.id, {
      method: 'VISUAL_PERCENT',
      percentVisual: 80,
      observedAt: T0.toISOString(),
    });
    const close = await observe(tokens.staffA, machine.id, {
      method: 'VISUAL_PERCENT',
      percentVisual: 40,
      observedAt: new Date(T0.getTime() + 5 * HOUR).toISOString(),
    });
    const noLabel = await compute(tokens.staffA, machine.id, {
      method: 'ESTIMATED_OBSERVATION',
      openingObservationId: open.body.observation.id,
      closingObservationId: close.body.observation.id,
    });
    expect(noLabel.status).toBe(422);
    const res = await compute(tokens.staffA, machine.id, {
      method: 'ESTIMATED_OBSERVATION',
      openingObservationId: open.body.observation.id,
      closingObservationId: close.body.observation.id,
      uncertaintyLabel: 'visual estimate ±15% tank geometry unverified',
    });
    expect(res.status).toBe(200);
    expect(res.body.cycle.uncertaintyLabel).toContain('visual estimate');
    expect(res.body.cycle.consumptionLitres).toBeNull();
    expect(res.body.cycle.unavailableReason).toBe('NO_MEASURED_ENDPOINTS');
  });

  it('work-time fallback is an estimate requiring explicit enablement, never proven engine hours', async () => {
    const machine = await makeMachine(IDS.siteA, IDS.deptMachA);
    const open = await observe(tokens.staffA, machine.id, {
      method: 'MEASURED_LITRES',
      quantityLitres: 100,
      observedAt: T0.toISOString(),
    });
    const close = await observe(tokens.staffA, machine.id, {
      method: 'MEASURED_LITRES',
      quantityLitres: 60,
      observedAt: new Date(T0.getTime() + 5 * HOUR).toISOString(),
    });
    // disabled (default) → no hours at all
    const off = await compute(tokens.staffA, machine.id, {
      method: 'MEASURED_BALANCE',
      openingObservationId: open.body.observation.id,
      closingObservationId: close.body.observation.id,
    });
    expect(off.body.cycle.engineHours).toBeNull();
    expect(off.body.cycle.unavailableReason).toBe('NO_HOUR_METER_ENDPOINTS');

    // overlapping allocations in the window: [T0+1h, T0+4h] and [T0+2h, T0+5h]
    // merge to exactly 4 elapsed hours — never double-counted.
    await prisma.machineAllocation.create({
      data: {
        companyId: IDS.company,
        code: uniq('F3-AL'),
        machineId: machine.id,
        siteId: IDS.siteA,
        projectId: IDS.projectA,
        requestingDepartmentId: IDS.deptMachA,
        machineryDepartmentId: IDS.deptMachA,
        status: 'COMPLETED',
        reservedStartAt: new Date(T0.getTime() + HOUR),
        reservedEndAt: new Date(T0.getTime() + 4 * HOUR),
        effectiveStartAt: new Date(T0.getTime() + HOUR),
        effectiveEndAt: new Date(T0.getTime() + 4 * HOUR),
        workStartedAt: new Date(T0.getTime() + HOUR),
        workFinishedAt: new Date(T0.getTime() + 4 * HOUR),
      },
    });
    await prisma.machineAllocation.create({
      data: {
        companyId: IDS.company,
        code: uniq('F3-AL'),
        machineId: machine.id,
        siteId: IDS.siteA,
        projectId: IDS.projectA,
        requestingDepartmentId: IDS.deptMachA,
        machineryDepartmentId: IDS.deptMachA,
        status: 'COMPLETED',
        reservedStartAt: new Date(T0.getTime() + 2 * HOUR),
        reservedEndAt: new Date(T0.getTime() + 5 * HOUR),
        effectiveStartAt: new Date(T0.getTime() + 2 * HOUR),
        effectiveEndAt: new Date(T0.getTime() + 5 * HOUR),
        workStartedAt: new Date(T0.getTime() + 2 * HOUR),
        workFinishedAt: new Date(T0.getTime() + 5 * HOUR),
      },
    });
    await setHourFallback(true);
    const on = await compute(tokens.staffA2, machine.id, {
      method: 'MEASURED_BALANCE',
      openingObservationId: open.body.observation.id,
      closingObservationId: close.body.observation.id,
    });
    expect(on.status).toBe(200);
    expect(Number(on.body.cycle.engineHours)).toBe(4);
    expect(on.body.cycle.engineHoursSource).toBe('WORK_TIME_FALLBACK');
    expect(Number(on.body.cycle.litresPerHour)).toBe(10);
    await setHourFallback(false);
  });
});

maybe('machine fuel F3 — supersession, review, aggregation', () => {
  async function measuredCycle(
    machineId: string,
    openLitres: number,
    closeLitres: number,
    hmOpen: number,
    hmClose: number,
    offsetHours = 0,
  ) {
    const open = await observe(tokens.staffA, machineId, {
      method: 'MEASURED_LITRES',
      quantityLitres: openLitres,
      observedAt: new Date(T0.getTime() + offsetHours * HOUR).toISOString(),
      hourMeterReading: hmOpen,
    });
    const close = await observe(tokens.staffA, machineId, {
      method: 'MEASURED_LITRES',
      quantityLitres: closeLitres,
      observedAt: new Date(T0.getTime() + (offsetHours + 5) * HOUR).toISOString(),
      hourMeterReading: hmClose,
    });
    const res = await compute(tokens.staffA, machineId, {
      method: 'MEASURED_BALANCE',
      openingObservationId: open.body.observation.id,
      closingObservationId: close.body.observation.id,
    });
    return res;
  }

  it('late evidence inside a window supersedes the revision — immutable inputs, honest provenance', async () => {
    const machine = await makeMachine(IDS.siteA, IDS.deptMachA);
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    await openStorage(storage.id, 1000);
    // endpoints at T0 and T0+5h
    const first = await measuredCycle(machine.id, 100, 60, 700, 704);
    expect(first.status).toBe(200);
    expect(first.body.cycle.revision).toBe(1);
    expect(Number(first.body.cycle.consumptionLitres)).toBe(40);
    // late fill inside the window (T0+2h): 25 L added — physically happened
    // before the closing observation but is recorded after the computation.
    const late = await directIssue(tokens.staffA, {
      storageId: storage.id,
      machineId: machine.id,
      quantityLitres: 25,
      dispensedAt: new Date(T0.getTime() + 2 * HOUR).toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
      hourMeterReading: 702,
    });
    expect(late.status).toBe(200);
    // recomputation is a durable job now — drain the bounded queue (each
    // tick claims only batchSize rows; the shared suite leaves a backlog)
    const worker = new MachineFuelRecomputeWorker(
      prisma,
      new MachineFuelConsumptionService(prisma, {} as never),
    );
    await drainFuelRecompute(worker, machine.id);
    const chainRows: any[] = await prisma.machineFuelConsumptionCycle.findMany({
      where: { companyId: IDS.company, chainKey: first.body.cycle.chainKey },
      orderBy: { revision: 'asc' },
    });
    expect(chainRows.length).toBe(2);
    const [rev1, rev2] = chainRows;
    expect(rev1.supersededById).toBe(rev2.id);
    // revision 1 inputs are immutable — still zero added
    expect(Number(rev1.fuelAddedLitres)).toBe(0);
    // revision 2 includes the late fill exactly once
    expect(Number(rev2.fuelAddedLitres)).toBe(25);
    expect(Number(rev2.consumptionLitres)).toBe(65);
    expect(rev2.inputsHash).not.toBe(rev1.inputsHash);
    expect(rev2.computedByPrincipalId).toBeNull(); // system recomputation
    // provenance names the exact fill ids counted
    expect(JSON.stringify(rev2.inputsJson)).toContain(late.body.fill.id);
  });

  it('compute replay with same idempotency key returns the original revision; changed payload conflicts', async () => {
    const machine = await makeMachine(IDS.siteA, IDS.deptMachA);
    const key = uniq('cycle-idem');
    const open = await observe(tokens.staffA, machine.id, {
      method: 'MEASURED_LITRES',
      quantityLitres: 100,
      observedAt: T0.toISOString(),
      hourMeterReading: 800,
    });
    const close = await observe(tokens.staffA, machine.id, {
      method: 'MEASURED_LITRES',
      quantityLitres: 60,
      observedAt: new Date(T0.getTime() + 5 * HOUR).toISOString(),
      hourMeterReading: 804,
    });
    const body = {
      method: 'MEASURED_BALANCE',
      openingObservationId: open.body.observation.id,
      closingObservationId: close.body.observation.id,
      idempotencyKey: key,
    };
    const first = await api(
      tokens.staffA,
      'POST',
      `/machinery/fuel/machines/${machine.id}/consumption-cycles`,
      { body },
    );
    expect(first.status).toBe(200);
    const replay = await api(
      tokens.staffA,
      'POST',
      `/machinery/fuel/machines/${machine.id}/consumption-cycles`,
      { body },
    );
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);
    expect(replay.body.cycle.id).toBe(first.body.cycle.id);
    const conflict = await api(
      tokens.staffA,
      'POST',
      `/machinery/fuel/machines/${machine.id}/consumption-cycles`,
      {
        body: { ...body, openingObservationId: close.body.observation.id },
      },
    );
    expect(conflict.status).toBe(409);
  });

  it('review requires an independent reviewer, rejects superseded revisions', async () => {
    const machine = await makeMachine(IDS.siteA, IDS.deptMachA);
    const res = await measuredCycle(machine.id, 100, 60, 900, 904);
    expect(res.status).toBe(200);
    // the computing principal cannot review their own computation
    const self = await api(
      tokens.staffA,
      'POST',
      `/machinery/fuel/consumption-cycles/${res.body.cycle.id}/review`,
      {
        body: {
          outcome: 'REVIEWED',
          reviewNote: 'self review attempt',
          idempotencyKey: uniq('idem'),
        },
      },
    );
    expect(self.status).toBe(403);
    // independent reviewer can
    const review = await api(
      tokens.staffA2,
      'POST',
      `/machinery/fuel/consumption-cycles/${res.body.cycle.id}/review`,
      {
        body: {
          outcome: 'REVIEWED',
          reviewNote: 'inputs verified against slips',
          idempotencyKey: uniq('idem'),
        },
      },
    );
    expect(review.status).toBe(200);
    expect(review.body.cycle.reviewStatus).toBe('REVIEWED');
    // superseded revisions refuse review — recomputing the SAME endpoints
    // writes the next revision in the same chain and supersedes the first
    const detail = await api(
      tokens.pi,
      'GET',
      `/machinery/fuel/consumption-cycles/${res.body.cycle.id}`,
      {},
    );
    const openingObsId = detail.body.cycle.openingObservationId;
    const closingObsId = detail.body.cycle.closingObservationId;
    const second = await compute(tokens.staffA, machine.id, {
      method: 'MEASURED_BALANCE',
      openingObservationId: openingObsId,
      closingObservationId: closingObsId,
    });
    expect(second.status).toBe(200);
    if (second.body.cycle.id !== res.body.cycle.id) {
      const stale = await api(
        tokens.staffA2,
        'POST',
        `/machinery/fuel/consumption-cycles/${res.body.cycle.id}/review`,
        {
          body: {
            outcome: 'REVIEWED',
            reviewNote: 'reviewing a superseded revision',
            idempotencyKey: uniq('idem'),
          },
        },
      );
      expect(stale.status).toBe(409);
    }
  });

  it('aggregate is total litres over total qualifying hours — never a mean of rates — skipping overlaps', async () => {
    const machine = await makeMachine(IDS.siteA, IDS.deptMachA);
    // cycle A: 40 L over 4 h (10 L/h) at T0..T0+5
    const a = await measuredCycle(machine.id, 100, 60, 1000, 1004, 0);
    expect(Number(a.body.cycle.litresPerHour)).toBe(10);
    // cycle B: 10 L over 2 h (5 L/h) at a non-overlapping later window
    const openB = await observe(tokens.staffA, machine.id, {
      method: 'MEASURED_LITRES',
      quantityLitres: 90,
      observedAt: new Date(T0.getTime() + 6 * HOUR).toISOString(),
      hourMeterReading: 1004,
    });
    const closeB = await observe(tokens.staffA, machine.id, {
      method: 'MEASURED_LITRES',
      quantityLitres: 80,
      observedAt: new Date(T0.getTime() + 9 * HOUR).toISOString(),
      hourMeterReading: 1006,
    });
    const b = await compute(tokens.staffA, machine.id, {
      method: 'MEASURED_BALANCE',
      openingObservationId: openB.body.observation.id,
      closingObservationId: closeB.body.observation.id,
    });
    expect(Number(b.body.cycle.litresPerHour)).toBe(5);
    const res = await api(
      tokens.pi,
      'GET',
      `/machinery/fuel/machines/${machine.id}/consumption-summary`,
      {},
    );
    expect(res.status).toBe(200);
    // correct aggregate: (40+10)/(4+2) = 8.333 — mean-of-rates would be 7.5
    expect(Number(res.body.totalConsumptionLitres)).toBe(50);
    expect(Number(res.body.totalEngineHours)).toBe(6);
    expect(Number(res.body.aggregateLitresPerHour)).toBeCloseTo(8.333, 2);
  });

  it('negative consumption is impossible evidence, never a negative burn rate', async () => {
    const machine = await makeMachine(IDS.siteA, IDS.deptMachA);
    // closing higher than opening with no additions — physically impossible
    const res = await measuredCycle(machine.id, 50, 90, 1100, 1104);
    expect(res.status).toBe(200);
    expect(res.body.cycle.consumptionLitres).toBeNull();
    expect(res.body.cycle.unavailableReason).toBe('IMPOSSIBLE_MEASUREMENT');
  });

  it('stalled meters across many segments raise the variance flag without implying misconduct', async () => {
    const machine = await makeMachine(IDS.siteA, IDS.deptMachA);
    // three identical readings inside the window
    await observe(tokens.staffA, machine.id, {
      method: 'MEASURED_LITRES',
      quantityLitres: 95,
      observedAt: new Date(T0.getTime() + HOUR).toISOString(),
      hourMeterReading: 1200,
    });
    await observe(tokens.staffA, machine.id, {
      method: 'MEASURED_LITRES',
      quantityLitres: 90,
      observedAt: new Date(T0.getTime() + 2 * HOUR).toISOString(),
      hourMeterReading: 1200,
    });
    await observe(tokens.staffA, machine.id, {
      method: 'MEASURED_LITRES',
      quantityLitres: 85,
      observedAt: new Date(T0.getTime() + 3 * HOUR).toISOString(),
      hourMeterReading: 1200,
    });
    const open = await observe(tokens.staffA, machine.id, {
      method: 'MEASURED_LITRES',
      quantityLitres: 100,
      observedAt: T0.toISOString(),
      hourMeterReading: 1200,
    });
    const close = await observe(tokens.staffA, machine.id, {
      method: 'MEASURED_LITRES',
      quantityLitres: 60,
      observedAt: new Date(T0.getTime() + 5 * HOUR).toISOString(),
      hourMeterReading: 1200,
    });
    const res = await compute(tokens.staffA, machine.id, {
      method: 'MEASURED_BALANCE',
      openingObservationId: open.body.observation.id,
      closingObservationId: close.body.observation.id,
    });
    expect(res.status).toBe(200);
    expect(res.body.cycle.meterStallCount).toBeGreaterThanOrEqual(3);
    expect(res.body.cycle.reviewStatus).toBe('VARIANCE_FLAGGED');
    const outbox = await prisma.outboxEvent.count({
      where: {
        companyId: IDS.company,
        eventType: 'MACHINE_FUEL_CONSUMPTION_VARIANCE_FLAGGED',
        aggregateId: res.body.cycle.id,
      },
    });
    expect(outbox).toBeGreaterThanOrEqual(1);
  });

  it('cycle reads enforce scope and tenant isolation', async () => {
    const machine = await makeMachine(IDS.siteA, IDS.deptMachA);
    const res = await measuredCycle(machine.id, 100, 60, 1300, 1304);
    const detail = await api(
      tokens.pi,
      'GET',
      `/machinery/fuel/consumption-cycles/${res.body.cycle.id}`,
      {},
    );
    expect(detail.status).toBe(200);
    expect(detail.body.revisionChain.length).toBeGreaterThanOrEqual(1);
    const cross = await api(
      tokens.other,
      'GET',
      `/machinery/fuel/consumption-cycles/${res.body.cycle.id}`,
      {},
    );
    expect([401, 403, 404]).toContain(cross.status);
    const reader = await api(
      tokens.reader,
      'GET',
      `/machinery/fuel/consumption-cycles/${res.body.cycle.id}`,
      {},
    );
    expect(reader.status).toBe(403);
  });
});

maybe('machine fuel F4 — offline reconciliation cases', () => {
  async function shortStockMachine() {
    const machine = await makeMachine(IDS.siteA, IDS.deptMachA);
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    await openStorage(storage.id, 30);
    return { machine, storage };
  }

  it('offline-captured dispensing against short stock is rejected with the reconciliation guidance', async () => {
    const { machine, storage } = await shortStockMachine();
    const res = await directIssue(tokens.staffA, {
      storageId: storage.id,
      machineId: machine.id,
      quantityLitres: 100,
      dispensedAt: new Date(Date.now() - 3 * HOUR).toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
      offlineCaptured: true,
    });
    expect(res.status).toBe(409);
    const code = res.body.error?.code ?? res.body.code;
    expect(code).toBe('MACHINE_FUEL_OFFLINE_SYNC_STOCK_SHORT');
    // no partial state: position unchanged, no issue row
    expect(await positionLitres(storage.id)).toBe(30);
    const issues = await prisma.machineFuelIssue.count({
      where: { companyId: IDS.company, machineId: machine.id },
    });
    expect(issues).toBe(0);
    // without offlineCaptured the plain insufficient-stock error stands
    const plain = await directIssue(tokens.staffA, {
      storageId: storage.id,
      machineId: machine.id,
      quantityLitres: 100,
      dispensedAt: new Date().toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
    });
    expect(plain.status).toBe(409);
    expect(plain.body.error?.code ?? plain.body.code).toBe('MACHINE_FUEL_INSUFFICIENT_STOCK');
  });

  it('creates a durable case with the exact declared payload — mismatched payloads rejected', async () => {
    const { machine, storage } = await shortStockMachine();
    const payload = {
      storageId: storage.id,
      machineId: machine.id,
      quantityLitres: 100,
      dispensedAt: new Date(Date.now() - 3 * HOUR).toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
      directIssueReason: 'offline dispensing during outage',
    };
    const mismatch = await api(tokens.staffA, 'POST', '/machinery/fuel/reconciliation-cases', {
      body: {
        storageId: storage.id,
        machineId: machine.id,
        quantityLitres: 100,
        declaredDispensedAt: payload.dispensedAt,
        declaredPayload: { ...payload, quantityLitres: 99 },
        reasonText: 'dispensed physically during the network outage at the weighbridge',
        idempotencyKey: uniq('idem'),
      },
    });
    expect(mismatch.status).toBe(422);
    const res = await api(tokens.staffA, 'POST', '/machinery/fuel/reconciliation-cases', {
      body: {
        storageId: storage.id,
        machineId: machine.id,
        quantityLitres: 100,
        declaredDispensedAt: payload.dispensedAt,
        declaredPayload: payload,
        reasonText: 'dispensed physically during the network outage at the weighbridge',
        idempotencyKey: uniq('idem'),
      },
    });
    expect(res.status).toBe(200);
    expect(res.body.case.status).toBe('OPEN');
    expect(res.body.case.retryCount).toBe(0);
    const audit = await prisma.auditLog.count({
      where: {
        companyId: IDS.company,
        action: 'MACHINE_FUEL_RECONCILIATION_OPENED',
        entityId: res.body.case.id,
      },
    });
    expect(audit).toBe(1);
    const outbox = await prisma.outboxEvent.count({
      where: {
        companyId: IDS.company,
        eventType: 'MACHINE_FUEL_RECONCILIATION_OPENED',
        aggregateId: res.body.case.id,
      },
    });
    expect(outbox).toBe(1);
  });

  it('retry fails while stock is short — recorded honestly, never invented', async () => {
    const { machine, storage } = await shortStockMachine();
    const payload = {
      storageId: storage.id,
      machineId: machine.id,
      quantityLitres: 100,
      dispensedAt: new Date(Date.now() - 3 * HOUR).toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
      directIssueReason: 'offline dispensing during outage',
    };
    const created = await api(tokens.staffA, 'POST', '/machinery/fuel/reconciliation-cases', {
      body: {
        storageId: storage.id,
        machineId: machine.id,
        quantityLitres: 100,
        declaredDispensedAt: payload.dispensedAt,
        declaredPayload: payload,
        reasonText: 'physically dispensed during outage — diesel is in the machine',
        idempotencyKey: uniq('idem'),
      },
    });
    const retry = await api(
      tokens.staffA,
      'POST',
      `/machinery/fuel/reconciliation-cases/${created.body.case.id}/retry`,
      {
        body: { idempotencyKey: uniq('idem') },
      },
    );
    expect(retry.status).toBe(200);
    expect(retry.body.outcome).toBe('FAILED');
    expect(retry.body.case.retryCount).toBe(1);
    expect(retry.body.case.lastRetryErrorCode).toBe('MACHINE_FUEL_INSUFFICIENT_STOCK');
    expect(retry.body.case.status).toBe('OPEN');
    // nothing posted
    expect(await positionLitres(storage.id)).toBe(30);
  });

  it('retry after honest replenishment posts exactly once and resolves the case', async () => {
    const { machine, storage } = await shortStockMachine();
    const payload = {
      storageId: storage.id,
      machineId: machine.id,
      quantityLitres: 100,
      dispensedAt: new Date(Date.now() - 3 * HOUR).toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
      directIssueReason: 'test direct issue reason',
    };
    const created = await api(tokens.staffA, 'POST', '/machinery/fuel/reconciliation-cases', {
      body: {
        storageId: storage.id,
        machineId: machine.id,
        quantityLitres: 100,
        declaredDispensedAt: payload.dispensedAt,
        declaredPayload: payload,
        reasonText: 'physically dispensed during outage — vendor slip attached',
        idempotencyKey: uniq('idem'),
      },
    });
    expect(created.status).toBe(200);
    // honest replenishment: a real receipt of 200 L
    const receipt = await api(
      tokens.pi,
      'POST',
      `/machinery/fuel/storages/${storage.id}/receipts`,
      {
        body: {
          deliveredAt: new Date().toISOString(),
          actualQuantityLitres: 200,
          supplierReference: uniq('po'),
          idempotencyKey: uniq('idem'),
        },
      },
    );
    expect(receipt.status).toBe(200);
    const post = await api(
      tokens.pi,
      'POST',
      `/machinery/fuel/receipts/${receipt.body.receipt.id}/post`,
      {
        body: { expectedVersion: receipt.body.receipt.version, idempotencyKey: uniq('idem') },
      },
    );
    expect(post.status).toBe(200);
    expect(await positionLitres(storage.id)).toBe(230);
    const retry = await api(
      tokens.staffA,
      'POST',
      `/machinery/fuel/reconciliation-cases/${created.body.case.id}/retry`,
      {
        body: { idempotencyKey: uniq('idem') },
      },
    );
    expect(retry.status).toBe(200);
    expect(retry.body.outcome).toBe('POSTED');
    expect(retry.body.case.status).toBe('RESOLVED');
    expect(retry.body.case.resolution).toBe('POSTED_ISSUE');
    expect(retry.body.case.linkedIssueId).toBe(retry.body.issueId);
    // stock debited exactly once: 230 − 100 = 130
    expect(await positionLitres(storage.id)).toBe(130);
    // a second retry refuses — the case is no longer open
    const again = await api(
      tokens.staffA,
      'POST',
      `/machinery/fuel/reconciliation-cases/${created.body.case.id}/retry`,
      {
        body: { idempotencyKey: uniq('idem') },
      },
    );
    expect(again.status).toBe(409);
    expect(await positionLitres(storage.id)).toBe(130);
    // exactly one issue for the machine
    const issues = await prisma.machineFuelIssue.count({
      where: { companyId: IDS.company, machineId: machine.id },
    });
    expect(issues).toBe(1);
  });

  it('the creator cannot resolve their own case; an independent reviewer can close it', async () => {
    const { machine, storage } = await shortStockMachine();
    const payload = {
      storageId: storage.id,
      machineId: machine.id,
      quantityLitres: 100,
      dispensedAt: new Date(Date.now() - 3 * HOUR).toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
      directIssueReason: 'offline dispensing during outage',
    };
    const created = await api(tokens.staffA, 'POST', '/machinery/fuel/reconciliation-cases', {
      body: {
        storageId: storage.id,
        machineId: machine.id,
        quantityLitres: 100,
        declaredDispensedAt: payload.dispensedAt,
        declaredPayload: payload,
        reasonText: 'physically dispensed — later discovered duplicate capture',
        idempotencyKey: uniq('idem'),
      },
    });
    const self = await api(
      tokens.staffA,
      'POST',
      `/machinery/fuel/reconciliation-cases/${created.body.case.id}/resolve`,
      {
        body: {
          resolution: 'NO_LONGER_REQUIRED',
          resolutionNote: 'turned out to be a duplicate capture of the same physical event',
          expectedVersion: created.body.case.version,
          idempotencyKey: uniq('idem'),
        },
      },
    );
    expect(self.status).toBe(403);
    const resolve = await api(
      tokens.staffA2,
      'POST',
      `/machinery/fuel/reconciliation-cases/${created.body.case.id}/resolve`,
      {
        body: {
          resolution: 'NO_LONGER_REQUIRED',
          resolutionNote: 'verified duplicate capture of the same physical dispensing event',
          expectedVersion: created.body.case.version,
          idempotencyKey: uniq('idem'),
        },
      },
    );
    expect(resolve.status).toBe(200);
    expect(resolve.body.case.status).toBe('RESOLVED');
    expect(resolve.body.case.resolution).toBe('NO_LONGER_REQUIRED');
  });

  it('ADJUSTMENT_RECONCILED rejects arbitrary or unapproved adjustments', async () => {
    const { machine, storage } = await shortStockMachine();
    const payload = {
      storageId: storage.id,
      machineId: machine.id,
      quantityLitres: 100,
      dispensedAt: new Date(Date.now() - 3 * HOUR).toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
      directIssueReason: 'offline dispensing during outage',
    };
    const created = await api(tokens.staffA, 'POST', '/machinery/fuel/reconciliation-cases', {
      body: {
        storageId: storage.id,
        machineId: machine.id,
        quantityLitres: 100,
        declaredDispensedAt: payload.dispensedAt,
        declaredPayload: payload,
        reasonText: 'physically dispensed during outage — reconciliation needed',
        idempotencyKey: uniq('idem'),
      },
    });
    const arbitrary = await api(
      tokens.staffA2,
      'POST',
      `/machinery/fuel/reconciliation-cases/${created.body.case.id}/resolve`,
      {
        body: {
          resolution: 'ADJUSTMENT_RECONCILED',
          linkedAdjustmentId: crypto.randomUUID(),
          resolutionNote: 'attempting to close with a nonexistent adjustment',
          expectedVersion: created.body.case.version,
          idempotencyKey: uniq('idem'),
        },
      },
    );
    expect(arbitrary.status).toBe(422);
    // a real but still-pending adjustment is not enough either
    const adj = await api(tokens.pi, 'POST', `/machinery/fuel/storages/${storage.id}/adjustments`, {
      body: {
        kind: 'GAIN',
        quantityLitres: 100,
        reasonText: 'count-verified physical truth capture for the outage dispensing',
        evidenceDocumentIds: [],
        idempotencyKey: uniq('idem'),
      },
    });
    if (adj.status === 200 && adj.body.adjustment?.status === 'PENDING_APPROVAL') {
      const pending = await api(
        tokens.staffA2,
        'POST',
        `/machinery/fuel/reconciliation-cases/${created.body.case.id}/resolve`,
        {
          body: {
            resolution: 'ADJUSTMENT_RECONCILED',
            linkedAdjustmentId: adj.body.adjustment.id,
            resolutionNote: 'attempting to close with a pending adjustment',
            expectedVersion: created.body.case.version,
            idempotencyKey: uniq('idem'),
          },
        },
      );
      expect(pending.status).toBe(422);
    }
  });

  it('list/get enforce scope isolation', async () => {
    const { machine, storage } = await shortStockMachine();
    const payload = {
      storageId: storage.id,
      machineId: machine.id,
      quantityLitres: 100,
      dispensedAt: new Date(Date.now() - 3 * HOUR).toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
      directIssueReason: 'offline dispensing during outage',
    };
    const created = await api(tokens.staffA, 'POST', '/machinery/fuel/reconciliation-cases', {
      body: {
        storageId: storage.id,
        machineId: machine.id,
        quantityLitres: 100,
        declaredDispensedAt: payload.dispensedAt,
        declaredPayload: payload,
        reasonText: 'physically dispensed during outage — isolation test case',
        idempotencyKey: uniq('idem'),
      },
    });
    const list = await api(
      tokens.pi,
      'GET',
      '/machinery/fuel/reconciliation-cases?status=OPEN',
      {},
    );
    expect(list.status).toBe(200);
    expect((list.body.items as any[]).some((c) => c.id === created.body.case.id)).toBe(true);
    const cross = await api(
      tokens.other,
      'GET',
      `/machinery/fuel/reconciliation-cases/${created.body.case.id}`,
      {},
    );
    expect([401, 403, 404]).toContain(cross.status);
    const reader = await api(
      tokens.reader,
      'GET',
      `/machinery/fuel/reconciliation-cases/${created.body.case.id}`,
      {},
    );
    expect(reader.status).toBe(403);
  });
});

maybe('machine fuel F4 — acceptance hardening', () => {
  let consumptionSvc: MachineFuelConsumptionService;
  let recomputeWorker: MachineFuelRecomputeWorker;
  beforeAll(() => {
    consumptionSvc = new MachineFuelConsumptionService(prisma, {} as never);
    recomputeWorker = new MachineFuelRecomputeWorker(prisma, consumptionSvc);
  });

  async function seedCycle(
    machineId: string,
    openLitres: number,
    closeLitres: number,
    hmOpen: number,
    hmClose: number,
  ) {
    const open = await observe(tokens.staffA, machineId, {
      method: 'MEASURED_LITRES',
      quantityLitres: openLitres,
      observedAt: T0.toISOString(),
      hourMeterReading: hmOpen,
    });
    const close = await observe(tokens.staffA, machineId, {
      method: 'MEASURED_LITRES',
      quantityLitres: closeLitres,
      observedAt: new Date(T0.getTime() + 5 * HOUR).toISOString(),
      hourMeterReading: hmClose,
    });
    return compute(tokens.staffA, machineId, {
      method: 'MEASURED_BALANCE',
      openingObservationId: open.body.observation.id,
      closingObservationId: close.body.observation.id,
    });
  }

  async function shortStockCase() {
    const machine = await makeMachine(IDS.siteA, IDS.deptMachA);
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    await openStorage(storage.id, 30); // short of the declared 100 L dispensing
    const payload = {
      storageId: storage.id,
      machineId: machine.id,
      quantityLitres: 100,
      dispensedAt: new Date(Date.now() - 3 * HOUR).toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
      directIssueReason: 'offline dispensing during outage',
    };
    const created = await api(tokens.staffA, 'POST', '/machinery/fuel/reconciliation-cases', {
      body: {
        storageId: storage.id,
        machineId: machine.id,
        quantityLitres: 100,
        declaredDispensedAt: payload.dispensedAt,
        declaredPayload: payload,
        reasonText: 'physically dispensed during the outage — hardening case',
        idempotencyKey: uniq('idem'),
      },
    });
    expect(created.status).toBe(200);
    return { machine, storage, payload, theCase: created.body.case };
  }

  it('late evidence writes a durable job atomically — the worker, not the posting, supersedes the cycle', async () => {
    const machine = await makeMachine(IDS.siteA, IDS.deptMachA);
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    await openStorage(storage.id, 1000);
    const first = await seedCycle(machine.id, 100, 60, 500, 504);
    expect(first.status).toBe(200);
    const late = await directIssue(tokens.staffA, {
      storageId: storage.id,
      machineId: machine.id,
      quantityLitres: 25,
      dispensedAt: new Date(T0.getTime() + 2 * HOUR).toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
      hourMeterReading: 502,
    });
    expect(late.status).toBe(200);
    // the intent is a durable row written in the posting transaction; the
    // posting itself did not synchronously recompute anything
    const jobs = await prisma.machineFuelRecomputeJob.findMany({
      where: { companyId: IDS.company, machineId: machine.id },
    });
    expect(jobs.length).toBeGreaterThanOrEqual(1);
    const issueJob = jobs.find(
      (j) => j.evidenceAt.getTime() === new Date(T0.getTime() + 2 * HOUR).getTime(),
    );
    expect(issueJob?.status).toBe('PENDING');
    let chain = await prisma.machineFuelConsumptionCycle.findMany({
      where: { chainKey: first.body.cycle.chainKey },
      orderBy: { revision: 'asc' },
    });
    expect(chain.length).toBe(1);
    // drain the queue — a bounded tick claims only batchSize jobs, and the
    // shared suite leaves a backlog ahead of this machine's rows
    await drainFuelRecompute(recomputeWorker, machine.id);
    chain = await prisma.machineFuelConsumptionCycle.findMany({
      where: { chainKey: first.body.cycle.chainKey },
      orderBy: { revision: 'asc' },
    });
    expect(chain.length).toBe(2);
    expect(chain[0]?.supersededById).toBe(chain[1]?.id);
    expect(Number(chain[1]?.fuelAddedLitres)).toBe(25);
    const settled = await prisma.machineFuelRecomputeJob.findMany({
      where: { companyId: IDS.company, machineId: machine.id, status: { not: 'DONE' } },
    });
    expect(settled.length).toBe(0);
  });

  it('a crashed worker lease is reclaimed and reprocessed — duplicate claims see nothing', async () => {
    const machine = await makeMachine(IDS.siteA, IDS.deptMachA);
    const job = await prisma.machineFuelRecomputeJob.create({
      data: {
        companyId: IDS.company,
        machineId: machine.id,
        evidenceAt: T0,
        dedupeKey: uniq('recon-job'),
      },
    });
    // a live lease makes the job invisible to claimants
    await prisma.machineFuelRecomputeJob.update({
      where: { id: job.id },
      data: { status: 'PROCESSING', leaseUntil: new Date(Date.now() + 60_000) },
    });
    await recomputeWorker.tick(); // other suites' jobs may claim — ours must not
    const stillHeld = await prisma.machineFuelRecomputeJob.findUnique({ where: { id: job.id } });
    expect(stillHeld?.status).toBe('PROCESSING');
    expect(stillHeld?.attempts).toBe(0);
    // simulate crash: lease expired mid-flight → reclaim to PENDING, attempts+1
    await prisma.machineFuelRecomputeJob.update({
      where: { id: job.id },
      data: { leaseUntil: new Date(Date.now() - 60_000) },
    });
    const recovered = await recomputeWorker.tick();
    expect(recovered.reclaimed).toBeGreaterThanOrEqual(1);
    const done = await prisma.machineFuelRecomputeJob.findUnique({ where: { id: job.id } });
    expect(done?.status).toBe('DONE');
    expect(done?.attempts).toBeGreaterThanOrEqual(1);
  });

  it('retry failures back off and dead-letter visibly — without subsequent evidence', async () => {
    const machine = await makeMachine(IDS.siteA, IDS.deptMachA);
    const failing = new MachineFuelRecomputeWorker(
      prisma,
      {
        recomputeForJob: () => Promise.reject(new Error('forced downstream failure')),
      },
      60_000,
      10,
      60_000,
    );
    const job = await prisma.machineFuelRecomputeJob.create({
      data: {
        companyId: IDS.company,
        machineId: machine.id,
        evidenceAt: T0,
        dedupeKey: uniq('recon-job'),
      },
    });
    await failing.tick(); // the shared suite leaves a backlog — other jobs may fail too
    let row = await prisma.machineFuelRecomputeJob.findUnique({ where: { id: job.id } });
    expect(row?.status).toBe('PENDING');
    expect(row?.attempts).toBe(1);
    expect(row?.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
    expect(row?.lastError).toContain('forced downstream failure');
    // the backoff window skips it — ticks must not advance this job
    await failing.tick();
    row = await prisma.machineFuelRecomputeJob.findUnique({ where: { id: job.id } });
    expect(row?.attempts).toBe(1);
    expect(row?.status).toBe('PENDING');
    // exhaust retries → DEAD is the honest terminal state
    // exhaust retries → DEAD is the honest terminal state (claim order is
    // random across the shared backlog — loop until our row is picked)
    for (let i = 0; i < 12 && row?.status !== 'DEAD'; i += 1) {
      await prisma.machineFuelRecomputeJob.update({
        where: { id: job.id },
        data: { nextAttemptAt: new Date(Date.now() - 1000) },
      });
      await failing.tick();
      row = await prisma.machineFuelRecomputeJob.findUnique({ where: { id: job.id } });
    }
    expect(row?.status).toBe('DEAD');
    expect(row?.attempts).toBe(5);
  });

  it('failing jobs rotate out of the due set — healthy jobs behind them progress', async () => {
    const good1 = await makeMachine(IDS.siteA, IDS.deptMachA);
    const good2 = await makeMachine(IDS.siteA, IDS.deptMachA);
    const poison = await makeMachine(IDS.siteA, IDS.deptMachA);
    const seed = (machineId: string) =>
      prisma.machineFuelRecomputeJob.create({
        data: {
          companyId: IDS.company,
          machineId,
          evidenceAt: T0,
          dedupeKey: uniq('recon-job'),
        },
      });
    await seed(good1.id);
    await seed(good2.id);
    await seed(poison.id);
    const mixed = new MachineFuelRecomputeWorker(
      prisma,
      {
        recomputeForJob: (_c, machineId) =>
          machineId === poison.id
            ? Promise.reject(new Error('permanently broken cycle'))
            : Promise.resolve(),
      },
      60_000,
      20,
      60_000,
    );
    // claim order is random across the shared suite backlog — tick until the
    // three seeded jobs settle into their expected states (bounded)
    let poisonRow: { status: string; nextAttemptAt: Date } | null = null;
    let doneCount = 0;
    for (let i = 0; i < 20; i += 1) {
      await mixed.tick();
      doneCount = await prisma.machineFuelRecomputeJob.count({
        where: {
          companyId: IDS.company,
          machineId: { in: [good1.id, good2.id] },
          status: 'DONE',
        },
      });
      const p = await prisma.machineFuelRecomputeJob.findFirst({
        where: { machineId: poison.id },
        select: { status: true, nextAttemptAt: true },
      });
      poisonRow = p === null ? null : { status: p.status, nextAttemptAt: p.nextAttemptAt };
      if (doneCount === 2 && poisonRow?.status === 'PENDING') break;
    }
    // the healthy jobs progressed regardless of the poison row in the due set
    expect(doneCount).toBe(2);
    // the poison job backed off out of the due head instead of squatting on it
    expect(poisonRow?.status).toBe('PENDING');
    expect(poisonRow?.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
  });

  it('an approved reversal inside a completed window enqueues durable recompute', async () => {
    const machine = await makeMachine(IDS.siteA, IDS.deptMachA);
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    await openStorage(storage.id, 1000);
    const filled = await directIssue(tokens.staffA, {
      storageId: storage.id,
      machineId: machine.id,
      quantityLitres: 25,
      dispensedAt: new Date(T0.getTime() + 2 * HOUR).toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
      hourMeterReading: 502,
    });
    expect(filled.status).toBe(200);
    const first = await seedCycle(machine.id, 100, 60, 500, 504);
    expect(first.status).toBe(200);
    expect(Number(first.body.cycle.fuelAddedLitres)).toBe(25);
    const proposed = await api(
      tokens.staffA,
      'POST',
      `/machinery/fuel/storages/${storage.id}/reversals`,
      {
        body: {
          targetLedgerEntryId: filled.body.issue.ledgerEntryId,
          reasonText: 'recorded against the wrong machine — correction',
          idempotencyKey: uniq('idem'),
        },
      },
    );
    expect(proposed.status).toBe(200);
    const decided = await api(
      tokens.staffA2,
      'POST',
      `/machinery/fuel/reversals/${proposed.body.reversal.id}/decide`,
      {
        body: {
          outcome: 'APPROVED',
          expectedVersion: proposed.body.reversal.version,
          idempotencyKey: uniq('idem'),
        },
      },
    );
    expect(decided.status).toBe(200);
    const job = await prisma.machineFuelRecomputeJob.findFirst({
      where: {
        companyId: IDS.company,
        machineId: machine.id,
        status: 'PENDING',
        evidenceAt: filled.body.issue.dispensedAt,
      },
    });
    expect(job).not.toBeNull();
    await drainFuelRecompute(recomputeWorker, machine.id);
    const chain = await prisma.machineFuelConsumptionCycle.findMany({
      where: { chainKey: first.body.cycle.chainKey },
      orderBy: { revision: 'asc' },
    });
    expect(chain.length).toBe(2);
    // the reversed fill no longer counts as added fuel
    expect(Number(chain[1]?.fuelAddedLitres)).toBe(0);
    expect(Number(chain[1]?.consumptionLitres)).toBe(40);
  });

  it('resolution cannot interleave an in-flight retry; a crashed retry reclaims to OPEN', async () => {
    const { theCase } = await shortStockCase();
    // simulate a retry currently holding the slot
    await prisma.machineFuelReconciliationCase.update({
      where: { id: theCase.id },
      data: {
        status: 'RETRYING',
        retryInFlightOrdinal: 1,
        retryLeaseUntil: new Date(Date.now() + 60_000),
      },
    });
    const resolve = await api(
      tokens.staffA2,
      'POST',
      `/machinery/fuel/reconciliation-cases/${theCase.id}/resolve`,
      {
        body: {
          resolution: 'NO_LONGER_REQUIRED',
          resolutionNote: 'turned out to be a duplicate capture of the same physical event',
          expectedVersion: (theCase.version as number) + 1,
          idempotencyKey: uniq('idem'),
        },
      },
    );
    expect(resolve.status).toBe(409);
    const retry = await api(
      tokens.staffA,
      'POST',
      `/machinery/fuel/reconciliation-cases/${theCase.id}/retry`,
      { body: { idempotencyKey: uniq('idem') } },
    );
    expect(retry.status).toBe(409);
    // the lease expires (worker crash) → the slot reclaims and a real retry proceeds
    await prisma.machineFuelReconciliationCase.update({
      where: { id: theCase.id },
      data: { retryLeaseUntil: new Date(Date.now() - 60_000) },
    });
    const recovered = await api(
      tokens.staffA,
      'POST',
      `/machinery/fuel/reconciliation-cases/${theCase.id}/retry`,
      { body: { idempotencyKey: uniq('idem') } },
    );
    expect(recovered.status).toBe(200);
    expect(recovered.body.outcome).toBe('FAILED'); // stock still short — honest
    expect(recovered.body.case.status).toBe('OPEN');
    expect(recovered.body.case.retryCount).toBe(1);
  });

  it('a posting committed by a crashed retry replays under the per-case key — stock debited once', async () => {
    const { machine, storage, payload, theCase } = await shortStockCase();
    // honest replenishment so the physical posting can land
    const receipt = await api(
      tokens.pi,
      'POST',
      `/machinery/fuel/storages/${storage.id}/receipts`,
      {
        body: {
          deliveredAt: new Date().toISOString(),
          actualQuantityLitres: 200,
          supplierReference: uniq('po'),
          idempotencyKey: uniq('idem'),
        },
      },
    );
    expect(receipt.status).toBe(200);
    const post = await api(
      tokens.pi,
      'POST',
      `/machinery/fuel/receipts/${receipt.body.receipt.id}/post`,
      {
        body: { expectedVersion: receipt.body.receipt.version, idempotencyKey: uniq('idem') },
      },
    );
    expect(post.status).toBe(200);
    // simulate the crashed attempt: its posting COMMITTED under the per-case
    // key, but the case bookkeeping never ran
    const crashedPost = await directIssue(tokens.staffA, {
      ...payload,
      idempotencyKey: `recon-${theCase.id}`,
    });
    expect(crashedPost.status).toBe(200);
    expect(await positionLitres(storage.id)).toBe(130);
    const retry = await api(
      tokens.staffA,
      'POST',
      `/machinery/fuel/reconciliation-cases/${theCase.id}/retry`,
      { body: { idempotencyKey: uniq('idem') } },
    );
    expect(retry.status).toBe(200);
    expect(retry.body.outcome).toBe('POSTED');
    // the retry replayed the crashed posting — same issue, never a second debit
    expect(retry.body.issueId).toBe(crashedPost.body.issue.id);
    expect(await positionLitres(storage.id)).toBe(130);
    expect(
      await prisma.machineFuelIssue.count({
        where: { companyId: IDS.company, machineId: machine.id },
      }),
    ).toBe(1);
  });

  it('ADJUSTMENT_RECONCILED binds the exact approved LOSS — direction, quantity, non-reuse', async () => {
    const { machine, storage, theCase } = await shortStockCase();
    // a physical LOSS of the declared quantity must be coverable — replenish
    // the tank so the correction can be booked honestly
    const topUp = await api(tokens.pi, 'POST', `/machinery/fuel/storages/${storage.id}/receipts`, {
      body: {
        deliveredAt: new Date().toISOString(),
        actualQuantityLitres: 300,
        supplierReference: uniq('po'),
        idempotencyKey: uniq('idem'),
      },
    });
    expect(topUp.status).toBe(200);
    const topUpPost = await api(
      tokens.pi,
      'POST',
      `/machinery/fuel/receipts/${topUp.body.receipt.id}/post`,
      { body: { expectedVersion: topUp.body.receipt.version, idempotencyKey: uniq('idem') } },
    );
    expect(topUpPost.status).toBe(200);
    const adjust = async (kind: string, qty: number, storageId: string) => {
      const proposal = await api(
        tokens.staffA,
        'POST',
        `/machinery/fuel/storages/${storageId}/adjustments`,
        {
          body: {
            kind,
            quantityLitres: qty,
            reasonText: 'physical count correction after outage',
            idempotencyKey: uniq('idem'),
          },
        },
      );
      expect(proposal.status).toBe(200);
      const decision = await api(
        tokens.pi,
        'POST',
        `/machinery/fuel/adjustments/${proposal.body.adjustment.id}/decide`,
        {
          body: {
            outcome: 'APPROVED',
            expectedVersion: proposal.body.adjustment.version,
            idempotencyKey: uniq('idem'),
          },
        },
      );
      expect(decision.status).toBe(200);
      return proposal.body.adjustment.id as string;
    };
    const resolveCase = async (caseId: string, version: number, adjustmentId: string) =>
      api(tokens.staffA2, 'POST', `/machinery/fuel/reconciliation-cases/${caseId}/resolve`, {
        body: {
          resolution: 'ADJUSTMENT_RECONCILED',
          linkedAdjustmentId: adjustmentId,
          resolutionNote: 'physical count confirms the unrecorded dispensing',
          expectedVersion: version,
          idempotencyKey: uniq('idem'),
        },
      });
    // wrong direction — fuel left the tank, stock can only be short
    const gain = await adjust('GAIN', 100, storage.id);
    expect((await resolveCase(theCase.id, theCase.version, gain)).status).toBe(422);
    // wrong magnitude — an arbitrary correction is not this physical event
    const small = await adjust('LOSS', 40, storage.id);
    expect((await resolveCase(theCase.id, theCase.version, small)).status).toBe(422);
    // wrong storage — binding is to this case's storage
    const otherStorage = await makeStorage(IDS.siteA, IDS.deptMachA);
    await openStorage(otherStorage.id, 500);
    const elsewhere = await adjust('LOSS', 100, otherStorage.id);
    expect((await resolveCase(theCase.id, theCase.version, elsewhere)).status).toBe(422);
    // the exact LOSS at the right storage resolves
    const exact = await adjust('LOSS', 100, storage.id);
    const resolved = await resolveCase(theCase.id, theCase.version, exact);
    expect(resolved.status).toBe(200);
    expect(resolved.body.case.status).toBe('RESOLVED');
    expect(resolved.body.case.resolution).toBe('ADJUSTMENT_RECONCILED');
    // non-reuse — a second physical event at the SAME storage cannot borrow
    // the first event's correction (storage binding passes, reuse check fires)
    const secondCase = await api(tokens.staffA, 'POST', '/machinery/fuel/reconciliation-cases', {
      body: {
        storageId: storage.id,
        machineId: machine.id,
        quantityLitres: 100,
        declaredDispensedAt: new Date(Date.now() - 2 * HOUR).toISOString(),
        declaredPayload: {
          storageId: storage.id,
          machineId: machine.id,
          quantityLitres: 100,
          dispensedAt: new Date(Date.now() - 2 * HOUR).toISOString(),
          recipientEmployeeId: IDS.staffAEmployee,
          directIssueReason: 'a second outage dispensing on the same tank',
        },
        reasonText: 'second physical dispensing during the same outage',
        idempotencyKey: uniq('idem'),
      },
    });
    expect(secondCase.status).toBe(200);
    const reused = await resolveCase(secondCase.body.case.id, secondCase.body.case.version, exact);
    expect(reused.status).toBe(409);
    // an adjustment never fabricates machine receipt — no issue, no fill
    expect(
      await prisma.machineFuelIssue.count({
        where: { companyId: IDS.company, machineId: machine.id },
      }),
    ).toBe(0);
    expect(
      await prisma.machineFuelFill.count({
        where: { companyId: IDS.company, machineId: machine.id },
      }),
    ).toBe(0);
    // the declared physical fact is preserved, not erased
    const kept = await prisma.machineFuelReconciliationCase.findUnique({
      where: { id: theCase.id },
    });
    expect(Number(kept?.quantityLitres)).toBe(100);
    expect(kept?.declaredPayloadJson).toBeTruthy();
    // a resolved case can never be retried into a second stock debit
    const retry = await api(
      tokens.staffA,
      'POST',
      `/machinery/fuel/reconciliation-cases/${theCase.id}/retry`,
      { body: { idempotencyKey: uniq('idem') } },
    );
    expect(retry.status).toBe(409);
  });

  it('an approved meter reset inside a window yields null hours — never implied engine time', async () => {
    const machine = await makeMachine(IDS.siteA, IDS.deptMachA);
    const first = await seedCycle(machine.id, 100, 60, 600, 604);
    expect(first.status).toBe(200);
    // an APPROVED hour-meter reset whose decision lands inside the window
    const piEmp = await prisma.employee.findFirst({
      where: { companyId: IDS.company },
      select: { principalId: true },
    });
    await prisma.machineMeterResetException.create({
      data: {
        companyId: IDS.company,
        machineId: machine.id,
        meterType: 'HOUR_METER',
        reason: 'meter unit replaced after failure',
        newBaselineReading: 0,
        status: 'APPROVED',
        proposedByPrincipalId: piEmp?.principalId ?? tokens.staffA,
        proposedAt: new Date(T0.getTime() + 60_000),
        decidedByPrincipalId: piEmp?.principalId ?? tokens.staffA,
        decidedAt: new Date(T0.getTime() + 3 * HOUR),
      },
    });
    // fresh evidence inside the window enqueues the durable job
    const obs = await observe(tokens.staffA, machine.id, {
      method: 'MEASURED_LITRES',
      quantityLitres: 55,
      observedAt: new Date(T0.getTime() + 2 * HOUR).toISOString(),
    });
    expect(obs.status).toBe(200);
    await drainFuelRecompute(recomputeWorker, machine.id);
    const chain = await prisma.machineFuelConsumptionCycle.findMany({
      where: { chainKey: first.body.cycle.chainKey },
      orderBy: { revision: 'asc' },
    });
    expect(chain.length).toBe(2);
    expect(chain[1]?.engineHours).toBeNull();
    expect(chain[1]?.engineHoursSource).toBeNull();
    expect(chain[1]?.unavailableReason).toBe('METER_RESET_IN_WINDOW');
    expect(chain[1]?.litresPerHour).toBeNull();
    // litres are still honest — consumption is not inflated by the gap
    expect(Number(chain[1]?.consumptionLitres)).toBe(40);
  });

  it('mixed-method windows are never blended — per-method aggregates only', async () => {
    const machine = await makeMachine(IDS.siteA, IDS.deptMachA);
    const measured = await seedCycle(machine.id, 100, 60, 700, 704);
    expect(measured.status).toBe(200);
    // a second, non-overlapping estimated cycle (gauge endpoints → litres known)
    const open = await observe(tokens.staffA, machine.id, {
      method: 'GAUGE_LITRES',
      quantityLitres: 80,
      observedAt: new Date(T0.getTime() + 6 * HOUR).toISOString(),
    });
    const close = await observe(tokens.staffA, machine.id, {
      method: 'GAUGE_LITRES',
      quantityLitres: 50,
      observedAt: new Date(T0.getTime() + 11 * HOUR).toISOString(),
    });
    const estimated = await compute(tokens.staffA, machine.id, {
      method: 'ESTIMATED_OBSERVATION',
      openingObservationId: open.body.observation.id,
      closingObservationId: close.body.observation.id,
      uncertaintyLabel: 'gauge estimate ±10%',
    });
    expect(estimated.status).toBe(200);
    const mixed = await api(
      tokens.staffA,
      'GET',
      `/machinery/fuel/machines/${machine.id}/consumption-summary`,
      {},
    );
    expect(mixed.status).toBe(200);
    expect(mixed.body.methodsUsed.length).toBe(2);
    expect(mixed.body.totalConsumptionLitres).toBeNull();
    expect(mixed.body.aggregateLitresPerHour).toBeNull();
    expect(mixed.body.mixedMethodNote).toBeTruthy();
    expect(Number(mixed.body.byMethod.MEASURED_BALANCE.totalConsumptionLitres)).toBe(40);
    expect(Number(mixed.body.byMethod.ESTIMATED_OBSERVATION.totalConsumptionLitres)).toBe(30);
    const filtered = await api(
      tokens.staffA,
      'GET',
      `/machinery/fuel/machines/${machine.id}/consumption-summary?method=MEASURED_BALANCE`,
      {},
    );
    expect(Number(filtered.body.totalConsumptionLitres)).toBe(40);
    expect(Number(filtered.body.aggregateLitresPerHour)).toBe(10);
    // freshness status is visible, not implied
    expect(filtered.body.recompute).toBeTruthy();
    expect(typeof filtered.body.recompute.pendingJobs).toBe('number');
  });

  it('frozen and budget-exhausted episodes never starve the bounded reminder scan', async () => {
    const healthy = await makeStorage(IDS.siteA, IDS.deptMachA);
    const frozen = await makeStorage(IDS.siteA, IDS.deptMachA);
    const exhausted = await makeStorage(IDS.siteA, IDS.deptMachA);
    await prisma.machineFuelStorage.update({
      where: { id: healthy.id },
      data: {
        lowStockAlertsEnabled: true,
        reminderCadenceMinutes: 60,
        reminderMaxCount: 5,
      },
    });
    await prisma.machineFuelStorage.update({
      where: { id: frozen.id },
      data: { lowStockAlertsEnabled: false, reminderCadenceMinutes: 60, reminderMaxCount: 5 },
    });
    await prisma.machineFuelStorage.update({
      where: { id: exhausted.id },
      data: { lowStockAlertsEnabled: true, reminderCadenceMinutes: 60, reminderMaxCount: 1 },
    });
    const stale = new Date(Date.now() - 60_000);
    const seedEpisode = (storageId: string, notificationsSent = 1) =>
      prisma.machineFuelAlertEpisode.create({
        data: {
          companyId: IDS.company,
          storageId,
          projectId: IDS.projectA,
          siteId: IDS.siteA,
          status: 'OPEN',
          openedAtBalanceLitres: 10,
          thresholdLitres: 20,
          notificationsSent,
          nextReminderAt: stale,
        },
      });
    const epFrozen = await seedEpisode(frozen.id);
    // opening notification + reminderMaxCount reminders already sent → budget spent
    const epExhausted = await seedEpisode(exhausted.id, 2);
    const epHealthy = await seedEpisode(healthy.id);
    const worker = new MachineFuelAlertWorker(prisma);
    const res = await worker.tick();
    expect(res.reminded).toBeGreaterThanOrEqual(1);
    // the healthy episode progressed regardless of the dead rows ahead of it
    const after = await prisma.machineFuelAlertEpisode.findUnique({ where: { id: epHealthy.id } });
    expect(after?.notificationsSent).toBe(2);
    // frozen/exhausted rows rotate out of the due head instead of squatting on it
    const fAfter = await prisma.machineFuelAlertEpisode.findUnique({ where: { id: epFrozen.id } });
    expect(fAfter?.nextReminderAt?.getTime()).toBeGreaterThan(Date.now());
    expect(fAfter?.notificationsSent).toBe(1); // honestly not sent
    const eAfter = await prisma.machineFuelAlertEpisode.findUnique({
      where: { id: epExhausted.id },
    });
    expect(eAfter?.notificationsSent).toBe(2); // budget honestly exhausted
    expect(eAfter?.nextReminderAt).toBeNull(); // unscheduled, stays OPEN
  });
});

const TX_LIKE_OPTS = { maxWait: 10_000, timeout: 20_000 };

maybe('machine fuel F4 — recompute completeness, dedupe, concurrency, tx retry', () => {
  let svc: MachineFuelConsumptionService;
  let worker: MachineFuelRecomputeWorker;
  beforeAll(() => {
    svc = new MachineFuelConsumptionService(prisma, {} as never);
    worker = new MachineFuelRecomputeWorker(prisma, svc);
  });

  async function seedWindow(
    machineId: string,
    openH: number,
    closeH: number,
    openL: number,
    closeL: number,
  ) {
    const open = await observe(tokens.staffA, machineId, {
      method: 'MEASURED_LITRES',
      quantityLitres: openL,
      observedAt: new Date(T0.getTime() + openH * HOUR).toISOString(),
      hourMeterReading: 500,
    });
    const close = await observe(tokens.staffA, machineId, {
      method: 'MEASURED_LITRES',
      quantityLitres: closeL,
      observedAt: new Date(T0.getTime() + closeH * HOUR).toISOString(),
      hourMeterReading: 504,
    });
    const res = await compute(tokens.staffA, machineId, {
      method: 'MEASURED_BALANCE',
      openingObservationId: open.body.observation.id,
      closingObservationId: close.body.observation.id,
    });
    expect(res.status).toBe(200);
    return res.body.cycle.chainKey as string;
  }

  it('six affected overlapping cycles all supersede via durable continuation — no new evidence needed', async () => {
    const machine = await makeMachine(IDS.siteA, IDS.deptMachA);
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    await openStorage(storage.id, 1000);
    // six overlapping windows, every one strictly containing T0+3h
    const windows: [number, number][] = [
      [0, 4],
      [1, 5],
      [2, 6],
      [0.5, 7],
      [1.5, 8],
      [2.5, 9],
    ];
    const chainKeys: string[] = [];
    for (const [o, c] of windows) {
      chainKeys.push(await seedWindow(machine.id, o, c, 100, 60));
    }
    expect(new Set(chainKeys).size).toBe(6);
    // one late fill strictly inside all six windows — more than the take:5 bound
    const issue = await directIssue(tokens.staffA, {
      storageId: storage.id,
      machineId: machine.id,
      quantityLitres: 25,
      dispensedAt: new Date(T0.getTime() + 3 * HOUR).toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
      hourMeterReading: 502,
    });
    expect(issue.status).toBe(200);
    await drainFuelRecompute(worker, machine.id);
    // every affected chain's current revision must count the fill — the
    // per-pass bound truncates, the continuation completes it
    for (const key of chainKeys) {
      const tip = await prisma.machineFuelConsumptionCycle.findFirst({
        where: { chainKey: key, supersededById: null },
      });
      expect(tip).not.toBeNull();
      expect(Number(tip?.fuelAddedLitres)).toBe(25);
      expect((tip?.revision ?? 0) >= 2).toBe(true);
    }
    // no job left unfinished for this machine
    const unfinished = await prisma.machineFuelRecomputeJob.count({
      where: { machineId: machine.id, status: { in: ['PENDING', 'PROCESSING'] } },
    });
    expect(unfinished).toBe(0);
  });

  it('a correction at an already-completed timestamp re-enqueues — dedupe never loses changes', async () => {
    const machine = await makeMachine(IDS.siteA, IDS.deptMachA);
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    await openStorage(storage.id, 1000);
    const open = await observe(tokens.staffA, machine.id, {
      method: 'MEASURED_LITRES',
      quantityLitres: 100,
      observedAt: T0.toISOString(),
      hourMeterReading: 500,
    });
    const close = await observe(tokens.staffA, machine.id, {
      method: 'MEASURED_LITRES',
      quantityLitres: 60,
      observedAt: new Date(T0.getTime() + 5 * HOUR).toISOString(),
      hourMeterReading: 504,
    });
    const first = await compute(tokens.staffA, machine.id, {
      method: 'MEASURED_BALANCE',
      openingObservationId: open.body.observation.id,
      closingObservationId: close.body.observation.id,
    });
    expect(first.status).toBe(200);
    const at = new Date(T0.getTime() + 2 * HOUR).toISOString();
    const issue1 = await directIssue(tokens.staffA, {
      storageId: storage.id,
      machineId: machine.id,
      quantityLitres: 20,
      dispensedAt: at,
      recipientEmployeeId: IDS.staffAEmployee,
      hourMeterReading: 502,
    });
    expect(issue1.status).toBe(200);
    await drainFuelRecompute(worker, machine.id);
    const key = `fuelrecompute:${machine.id}:${new Date(at).toISOString()}`;
    const settledJob = await prisma.machineFuelRecomputeJob.findFirst({
      where: { dedupeKey: key },
    });
    expect(settledJob?.status).toBe('DONE');
    // a SECOND distinct fill at the same physical timestamp — the evidence
    // changed; the old skipDuplicates dedupe would have silently lost it
    const issue2 = await directIssue(tokens.staffA, {
      storageId: storage.id,
      machineId: machine.id,
      quantityLitres: 5,
      dispensedAt: at,
      recipientEmployeeId: IDS.staffAEmployee,
    });
    expect(issue2.status).toBe(200);
    const resetJob = await prisma.machineFuelRecomputeJob.findFirst({
      where: { dedupeKey: key },
    });
    expect(resetJob?.id).toBe(settledJob?.id); // same durable row, new generation
    expect(resetJob?.status).toBe('PENDING');
    await drainFuelRecompute(worker, machine.id);
    const tip = await prisma.machineFuelConsumptionCycle.findFirst({
      where: { chainKey: first.body.cycle.chainKey, supersededById: null },
    });
    expect(Number(tip?.fuelAddedLitres)).toBe(25); // 20 + 5 — both counted
    expect((tip?.revision ?? 0) >= 3).toBe(true);
  });

  it('a mutation while the job is in flight resets the intent — the newer generation wins', async () => {
    const machine = await makeMachine(IDS.siteA, IDS.deptMachA);
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    await openStorage(storage.id, 1000);
    const at = new Date(T0.getTime() + 2 * HOUR).toISOString();
    const key = `fuelrecompute:${machine.id}:${new Date(at).toISOString()}`;
    // a worker holding the job mid-processing (live lease)
    await prisma.machineFuelRecomputeJob.create({
      data: {
        companyId: IDS.company,
        machineId: machine.id,
        evidenceAt: new Date(at),
        dedupeKey: key,
        status: 'PROCESSING',
        leaseUntil: new Date(Date.now() + 60_000),
      },
    });
    // new evidence commits at the same timestamp while the job is "running"
    const issue = await directIssue(tokens.staffA, {
      storageId: storage.id,
      machineId: machine.id,
      quantityLitres: 12,
      dispensedAt: at,
      recipientEmployeeId: IDS.staffAEmployee,
    });
    expect(issue.status).toBe(200);
    // the enqueue inside the posting transaction reset the in-flight row —
    // a stale completion can never mark it DONE over the newer intent
    const row = await prisma.machineFuelRecomputeJob.findFirst({ where: { dedupeKey: key } });
    expect(row?.status).toBe('PENDING');
    expect(row?.leaseUntil).toBeNull();
    // and the conditional completion path provably cannot overwrite it
    const clobber = await prisma.machineFuelRecomputeJob.updateMany({
      where: { id: row?.id ?? '', status: 'PROCESSING' },
      data: { status: 'DONE' },
    });
    expect(clobber.count).toBe(0);
    await drainFuelRecompute(worker, machine.id);
    const doneRow = await prisma.machineFuelRecomputeJob.findFirst({ where: { dedupeKey: key } });
    expect(doneRow?.status).toBe('DONE');
  });

  it('concurrent recomputation — the latest revision always carries all committed evidence', async () => {
    const machine = await makeMachine(IDS.siteA, IDS.deptMachA);
    const storage = await makeStorage(IDS.siteA, IDS.deptMachA);
    await openStorage(storage.id, 1000);
    const open = await observe(tokens.staffA, machine.id, {
      method: 'MEASURED_LITRES',
      quantityLitres: 100,
      observedAt: T0.toISOString(),
      hourMeterReading: 500,
    });
    const close = await observe(tokens.staffA, machine.id, {
      method: 'MEASURED_LITRES',
      quantityLitres: 60,
      observedAt: new Date(T0.getTime() + 5 * HOUR).toISOString(),
      hourMeterReading: 504,
    });
    const first = await compute(tokens.staffA, machine.id, {
      method: 'MEASURED_BALANCE',
      openingObservationId: open.body.observation.id,
      closingObservationId: close.body.observation.id,
    });
    expect(first.status).toBe(200);
    const t1 = new Date(T0.getTime() + 1 * HOUR);
    const t2 = new Date(T0.getTime() + 3 * HOUR);
    const i1 = await directIssue(tokens.staffA, {
      storageId: storage.id,
      machineId: machine.id,
      quantityLitres: 10,
      dispensedAt: t1.toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
      hourMeterReading: 501,
    });
    const i2 = await directIssue(tokens.staffA, {
      storageId: storage.id,
      machineId: machine.id,
      quantityLitres: 15,
      dispensedAt: t2.toISOString(),
      recipientEmployeeId: IDS.staffAEmployee,
      hourMeterReading: 503,
    });
    expect(i1.status).toBe(200);
    expect(i2.status).toBe(200);
    // two concurrent recomputes of the SAME chain — one must lose the
    // (chainKey, revision) race; the retry then converges. An older-snapshot
    // result can never become the latest revision.
    await Promise.allSettled([
      svc.recomputeForJob(IDS.company, machine.id, t1),
      svc.recomputeForJob(IDS.company, machine.id, t2),
    ]);
    await drainFuelRecompute(worker, machine.id);
    const chain = await prisma.machineFuelConsumptionCycle.findMany({
      where: { chainKey: first.body.cycle.chainKey },
      orderBy: { revision: 'asc' },
    });
    // the chain stays strictly linear — every revision supersedes exactly its predecessor
    for (let i = 0; i + 1 < chain.length; i += 1) {
      expect(chain[i]?.supersededById).toBe(chain[i + 1]?.id);
    }
    const tip = chain[chain.length - 1];
    expect(tip?.supersededById).toBeNull();
    // the tip contains BOTH fills — no evidence committed before the last
    // calculation is missing from it
    expect(Number(tip?.fuelAddedLitres)).toBe(25);
    expect(JSON.stringify(tip?.inputsJson)).toContain(i1.body.fill.id);
    expect(JSON.stringify(tip?.inputsJson)).toContain(i2.body.fill.id);
  });

  it('runFuelTx retries only conflicts, then surfaces the documented 409 — validation is never retried', async () => {
    let calls = 0;
    // conflict, conflict, success → returns on third attempt
    const ok = await runFuelTx(
      prisma,
      async () => {
        calls += 1;
        if (calls < 3) throw Object.assign(new Error('serialization'), { code: '40001' });
        return 'done';
      },
      TX_LIKE_OPTS,
    );
    expect(ok).toBe('done');
    expect(calls).toBe(3);
    // nested driver-adapter shape also matches
    let nested = 0;
    const nestedOk = await runFuelTx(
      prisma,
      async () => {
        nested += 1;
        if (nested < 2) {
          throw Object.assign(new Error('x'), {
            code: 'P1000',
            meta: { driverAdapterError: { cause: { code: '40P01' } } },
          });
        }
        return 'done';
      },
      TX_LIKE_OPTS,
    );
    expect(nestedOk).toBe('done');
    expect(nested).toBe(2);
    // validation/authz failures propagate on the FIRST attempt — never retried
    let appCalls = 0;
    await expect(
      runFuelTx(
        prisma,
        async () => {
          appCalls += 1;
          throw new AppError(422, ERR2.CYCLE_INPUT_INVALID, 'not a conflict');
        },
        TX_LIKE_OPTS,
      ),
    ).rejects.toMatchObject({ statusCode: 422 });
    expect(appCalls).toBe(1);
    // exhaustion → documented retryable error, not an unexplained 500
    let deadCalls = 0;
    await expect(
      runFuelTx(
        prisma,
        async () => {
          deadCalls += 1;
          throw Object.assign(new Error('deadlock'), { code: '40P01' });
        },
        TX_LIKE_OPTS,
      ),
    ).rejects.toMatchObject({ statusCode: 409, code: 'MACHINE_FUEL_TRANSIENT_TX_CONFLICT' });
    expect(deadCalls).toBe(3);
    // a real transaction still commits exactly once through the wrapper
    const machine = await makeMachine(IDS.siteA, IDS.deptMachA);
    const committed = await runFuelTx(
      prisma,
      async (tx) =>
        tx.machineFuelRecomputeJob.create({
          data: {
            companyId: IDS.company,
            machineId: machine.id,
            evidenceAt: T0,
            dedupeKey: uniq('txretry'),
          },
        }),
      TX_LIKE_OPTS,
    );
    expect(committed.id).toBeTruthy();
    expect(await prisma.machineFuelRecomputeJob.count({ where: { id: committed.id } })).toBe(1);
  });
});
