/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-explicit-any -- Test-harness boundary: injected JSON responses flow through one typed-any Res body; every behavioral assertion in this suite proves the exact response shape it reads. Per-site casting would add noise without verifying anything. Src modules remain fully strict. */
/**
 * Machine Booking M5 — monitoring + reminder automation. HTTP + real-DB
 * suite against disposable Postgres+Redis (buildApp + real login JWTs).
 *
 * The BullMQ worker plugin is OFF in tests (NOTIFICATIONS_WORKER=off) — the
 * same per-company sweep is driven directly through the decorated
 * `app.machineBookingMonitorService.sweepCompany`, which is exactly what
 * the worker tick invokes.
 *
 * Covers: default-disabled automation, authorized + version-guarded
 * settings, durable reminder planning/dispatch/dedup/suppression,
 * return-confirmation recipient routing, late-return flagging + episodes +
 * affected-next-booking selection, auto no-show and request expiry
 * (enablement cutoffs), safety-disruption dedup, catch-up bounds, tenant
 * isolation, and the operational reads.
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
import { reconcileRequesterDepartmentOps } from '../../src/modules/setup/reconcile.js';
import { resolveTestDbUrl } from './test-db-url.js';
import { resolveTestRedisUrl } from './test-redis-url.js';

const PASSWORD = 'M5Pass123!';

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
  deptMach: '',
  deptEng: '',
  category: '',
  requesterPrincipal: '',
  requesterEmployee: '',
  requester2Principal: '',
  requester2Employee: '',
  reviewerEmployee: '',
  storesEmployee: '',
};

const tokens = { requester: '', requester2: '', reviewer: '', stores: '', other: '' };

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
  scope: { scopeType: 'COMPANY' | 'PROJECT' | 'SITE'; projectId?: string; siteId?: string; grantedVia?: 'ADMIN' | 'PLACEMENT' | 'LEGACY' },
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
async function makeMachine(siteId: string, deptId: string, companyId = IDS.company) {
  machineSeq += 1;
  return prisma.machine.create({
    data: {
      companyId,
      code: `M5-M${machineSeq}`,
      departmentId: deptId,
      siteId,
      projectId: IDS.projectA,
      categoryId: IDS.category,
      categoryRevision: 1,
      ownershipType: 'COMPANY_OWNED',
      name: `M5 Fixture ${machineSeq}`,
      status: 'REGISTERED',
      registerState: 'ACTIVE_ENTRY',
      capacityValue: 20,
      capacityUnit: 'TON',
      idempotencyKey: `m5-m${machineSeq}-${Date.now()}`,
      idempotencyFingerprint: `fp-${machineSeq}`,
    },
  });
}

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
      idempotencyKey: `m5-task-${machineId}`,
    },
  });
  await prisma.machineHealthReport.create({
    data: {
      companyId: IDS.company,
      code: `M5-HR-${machineId.slice(0, 8)}`,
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

const HOUR = 3600 * 1000;
const MIN = 60 * 1000;
let requestSeq = 0;
const key = () => `m5-k-${Math.random().toString(36).slice(2, 12)}`;

function liveBody(overrides: Record<string, unknown> = {}) {
  requestSeq += 1;
  const start = new Date(Date.now() - HOUR + requestSeq * 60_000);
  return {
    siteId: IDS.siteA,
    requestingDepartmentId: IDS.deptEng,
    selectionMode: 'MACHINE',
    machineId: '',
    workTitle: 'Lift precast panels',
    purpose: 'LIFTING',
    requestedStartAt: start.toISOString(),
    requestedEndAt: new Date(start.getTime() + 8 * HOUR).toISOString(),
    operatorRequired: false,
    priority: 'NORMAL',
    idempotencyKey: `m5-${Math.random().toString(36).slice(2, 14)}`,
    ...overrides,
  };
}

/** Draft → submit → accept on a fresh READY machine; returns accept body. */
async function acceptedAllocation(
  overrides: Record<string, unknown> = {},
  requesterToken: string = tokens.requester,
): Promise<any> {
  const m = await makeMachine(IDS.siteA, IDS.deptMach);
  await markReady(m.id, IDS.deptMach, IDS.siteA);
  const { accept, ...rest } = overrides;
  const created = await api(requesterToken, 'POST', '/machinery-requests', {
    body: liveBody({ ...rest, machineId: m.id }),
  });
  if (created.status !== 201) throw new Error(`create failed: ${created.status} ${JSON.stringify(created.body)}`);
  const submitted = await api(requesterToken, 'POST', `/machinery-requests/${created.body.id}/submit`, {
    body: { expectedVersion: created.body.version },
  });
  if (submitted.status !== 200) throw new Error(`submit failed: ${submitted.status} ${JSON.stringify(submitted.body)}`);
  const accepted = await api(tokens.reviewer, 'POST', `/machinery-requests/${submitted.body.id}/accept`, {
    body: { expectedVersion: submitted.body.version, idempotencyKey: key(), ...(accept as object) },
  });
  if (accepted.status !== 200) throw new Error(`accept failed: ${accepted.status} ${JSON.stringify(accepted.body)}`);
  return { ...accepted.body, machineId: m.id };
}

/** Draft → submit only; returns the SUBMITTED request body. */
async function submittedRequest(): Promise<any> {
  const m = await makeMachine(IDS.siteA, IDS.deptMach);
  await markReady(m.id, IDS.deptMach, IDS.siteA);
  const created = await api(tokens.requester, 'POST', '/machinery-requests', {
    body: liveBody({ machineId: m.id }),
  });
  const submitted = await api(tokens.requester, 'POST', `/machinery-requests/${created.body.id}/submit`, {
    body: { expectedVersion: created.body.version },
  });
  if (submitted.status !== 200) throw new Error(`submit failed: ${JSON.stringify(submitted.body)}`);
  return submitted.body;
}

async function sweep(now = new Date()) {
  const svc = app.machineBookingMonitorService;
  if (svc === undefined) throw new Error('monitor service not decorated');
  return svc.sweepCompany(IDS.company, now);
}

async function remindersOf(allocationId: string) {
  return prisma.machineAllocationReminder.findMany({
    where: { companyId: IDS.company, allocationId },
    orderBy: { createdAt: 'asc' },
  });
}

async function outboxOf(eventType: string, aggregateId?: string) {
  return prisma.outboxEvent.findMany({
    where: {
      companyId: IDS.company,
      eventType,
      ...(aggregateId !== undefined ? { aggregateId } : {}),
    },
  });
}

/** Fixture settings row — direct upsert (the PUT path is covered by the
 *  settings tests; fixture setup doesn't need HTTP). */
async function putSettings(fields: Record<string, unknown>) {
  await prisma.machineBookingSettings.upsert({
    where: { companyId: IDS.company },
    create: { companyId: IDS.company, ...fields },
    update: fields,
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
      JWT_SECRET: 'm5-http-secret-m5-http-secret-m5-http-secret-42',
      NOTIFICATIONS_WORKER: 'off',
      APP_BASE_URL: 'http://localhost:3000',
      CLAIM_URL_ORIGINS: 'http://localhost:3000',
    },
  });
  await app.redis.connect();

  const company = await prisma.company.create({ data: { code: 'M5-C', name: 'M5 Co' } });
  IDS.company = company.id;
  const companyB = await prisma.company.create({ data: { code: 'M5-X', name: 'Rival' } });
  IDS.companyB = companyB.id;
  const ho = await prisma.headOffice.create({
    data: { companyId: company.id, code: 'HO', name: 'HO', isPrimary: true },
  });
  const projectA = await prisma.project.create({
    data: { companyId: company.id, headOfficeId: ho.id, code: 'PA', name: 'Project A', timezone: 'Asia/Kolkata' },
  });
  IDS.projectA = projectA.id;
  const siteA = await prisma.site.create({
    data: { companyId: company.id, projectId: projectA.id, code: 'SA', name: 'Site A' },
  });
  IDS.siteA = siteA.id;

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

  const deptMach = await prisma.department.create({
    data: { companyId: company.id, scopeType: 'SITE', siteId: siteA.id, code: 'MCH-A', name: 'MCH-A', status: 'ACTIVE', category: 'MACHINERY' },
  });
  IDS.deptMach = deptMach.id;
  await prisma.departmentOperation.createMany({
    data: MACHINERY_OPERATION_BUNDLE_CURRENT.map((operationKey) => ({
      companyId: company.id, departmentId: deptMach.id, operationKey,
    })),
  });
  const deptEng = await prisma.department.create({
    data: { companyId: company.id, scopeType: 'SITE', siteId: siteA.id, code: 'ENG-A', name: 'ENG-A', status: 'ACTIVE', category: 'SITE_ENGINEERING' },
  });
  IDS.deptEng = deptEng.id;
  // Requester-side custody ops (start/finish/return-submit) + view.
  await prisma.departmentOperation.createMany({
    data: [
      'MACHINERY_OPERATION_START',
      'MACHINERY_OPERATION_PROGRESS_RECORD',
      'MACHINERY_OPERATION_CLOSE',
      'MACHINERY_ALLOCATION_VIEW',
      'MACHINERY_SCHEDULE_VIEW',
    ].map((operationKey) => ({
      companyId: company.id, departmentId: deptEng.id, operationKey,
    })),
  });
  const deptStores = await prisma.department.create({
    data: { companyId: company.id, scopeType: 'SITE', siteId: siteA.id, code: 'STO-A', name: 'STO-A', status: 'ACTIVE', category: 'STORE' },
  });

  const requesterRole = await makeRole(company.id, 'MACHINERY_REQUESTER');
  const staffRole = await makeRole(company.id, 'MACHINERY_STAFF');

  const reqPid = await makePrincipal('m5-req@test.local');
  IDS.requesterPrincipal = reqPid;
  await assignRole(reqPid, requesterRole, company.id, { scopeType: 'SITE', siteId: siteA.id, grantedVia: 'PLACEMENT' });
  IDS.requesterEmployee = await makeEmployee(company.id, reqPid, 'M5-REQ');
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: IDS.requesterEmployee, departmentId: IDS.deptEng, isPrimary: true },
  });
  tokens.requester = await login('m5-req@test.local');

  const req2Pid = await makePrincipal('m5-req2@test.local');
  IDS.requester2Principal = req2Pid;
  await assignRole(req2Pid, requesterRole, company.id, { scopeType: 'SITE', siteId: siteA.id, grantedVia: 'PLACEMENT' });
  IDS.requester2Employee = await makeEmployee(company.id, req2Pid, 'M5-REQ2');
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: IDS.requester2Employee, departmentId: IDS.deptEng, isPrimary: true },
  });
  tokens.requester2 = await login('m5-req2@test.local');

  const revPid = await makePrincipal('m5-rev@test.local');
  await assignRole(revPid, staffRole, company.id, { scopeType: 'SITE', siteId: siteA.id });
  IDS.reviewerEmployee = await makeEmployee(company.id, revPid, 'M5-REV');
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: IDS.reviewerEmployee, departmentId: IDS.deptMach, isPrimary: true },
  });
  tokens.reviewer = await login('m5-rev@test.local');

  const stoPid = await makePrincipal('m5-sto@test.local');
  await assignRole(stoPid, requesterRole, company.id, { scopeType: 'SITE', siteId: siteA.id, grantedVia: 'PLACEMENT' });
  IDS.storesEmployee = await makeEmployee(company.id, stoPid, 'M5-STO');
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: IDS.storesEmployee, departmentId: deptStores.id, isPrimary: true },
  });
  tokens.stores = await login('m5-sto@test.local');

  const xPid = await makePrincipal('m5-x@test.local');
  const xRole = await makeRole(companyB.id, 'COMPANY_OWNER');
  await assignRole(xPid, xRole, companyB.id, { scopeType: 'COMPANY' });
  await makeEmployee(companyB.id, xPid, 'M5-X-1');
  tokens.other = await login('m5-x@test.local');

  await reconcileRequesterDepartmentOps(prisma);
});

afterAll(async () => {
  try {
    await prisma.company.deleteMany({ where: { code: { in: ['M5-C', 'M5-X'] } } });
  } catch {
    // best-effort — disposable DB is recreated per suite run
  }
  await app.close();
  await prisma.$disconnect();
  await pool.end();
});

// ==================================================================
// Settings API — authorized + version-guarded
// ==================================================================
maybe('booking settings API', () => {
  it('GET returns documented defaults with version 0 when unset', async () => {
    const res = await api(tokens.reviewer, 'GET', '/machinery/booking-settings');
    expect(res.status).toBe(200);
    expect(res.body.version).toBe(0);
    expect(res.body.autoNoShowEnabled).toBe(false);
    expect(res.body.autoExpireEnabled).toBe(false);
    expect(res.body.remindersEnabled).toBe(true);
  });

  it('requester without machinery RULES_CONFIGURE is denied', async () => {
    const get = await api(tokens.requester, 'GET', '/machinery/booking-settings');
    expect(get.status).toBe(403);
    const put = await api(tokens.requester, 'PUT', '/machinery/booking-settings', {
      body: { expectedVersion: 0, remindersEnabled: true },
    });
    expect(put.status).toBe(403);
  });

  it('PUT creates (v0→1), then rejects a stale version', async () => {
    const put = await api(tokens.reviewer, 'PUT', '/machinery/booking-settings', {
      body: {
        expectedVersion: 0,
        handoverReminderOffsets: [30],
        returnReminderOffsets: [60],
      },
    });
    expect(put.status).toBe(200);
    expect(put.body.version).toBe(1);
    expect(put.body.handoverReminderOffsets).toEqual([30]);
    const stale = await api(tokens.reviewer, 'PUT', '/machinery/booking-settings', {
      body: { expectedVersion: 0, remindersEnabled: false },
    });
    expect(stale.status).toBe(409);
    const ok = await api(tokens.reviewer, 'PUT', '/machinery/booking-settings', {
      body: { expectedVersion: 1, remindersEnabled: true },
    });
    expect(ok.status).toBe(200);
    expect(ok.body.version).toBe(2);
  });
});

// ==================================================================
// Default-off automation
// ==================================================================
maybe('default-disabled automation', () => {
  it('no auto transitions without enablement — stale reservation + old request survive the sweep', async () => {
    const accepted = await acceptedAllocation();
    // Push the reservation start into the past — a no-show candidate if
    // the feature were enabled.
    await prisma.machineAllocation.update({
      where: { id: accepted.allocation.id },
      data: {
        reservedStartAt: new Date(Date.now() - 4 * HOUR),
        reservedEndAt: new Date(Date.now() + 4 * HOUR),
        effectiveStartAt: new Date(Date.now() - 4 * HOUR),
        effectiveEndAt: new Date(Date.now() + 4 * HOUR),
      },
    });
    const req = await submittedRequest();
    await prisma.$executeRaw`UPDATE "MachineRequest" SET "updatedAt" = now() - interval '10 days' WHERE id = ${req.id}::uuid`;
    const out = await sweep();
    expect(out.autoNoShows).toBe(0);
    expect(out.autoExpired).toBe(0);
    const a = await prisma.machineAllocation.findUniqueOrThrow({ where: { id: accepted.allocation.id } });
    expect(a.status).toBe('RESERVED');
    const r = await prisma.machineRequest.findUniqueOrThrow({ where: { id: req.id } });
    expect(r.status).toBe('SUBMITTED');
  });
});

// ==================================================================
// Reminder planning + dispatch + dedup
// ==================================================================
maybe('reminder planning and dispatch', () => {
  it('upcoming-handover reminder dispatches once and dedupes across sweeps', async () => {
    await putSettings({ handoverReminderOffsets: [30] });
    const accepted = await acceptedAllocation();
    // Start 20 minutes out — inside the 30-minute window.
    await prisma.machineAllocation.update({
      where: { id: accepted.allocation.id },
      data: {
        effectiveStartAt: new Date(Date.now() + 20 * MIN),
        reservedStartAt: new Date(Date.now() + 20 * MIN),
      },
    });
    const first = await sweep();
    expect(first.remindersDispatched).toBeGreaterThanOrEqual(1);
    const rows = await remindersOf(accepted.allocation.id);
    const hu = rows.filter((r) => r.kind === 'HANDOVER_UPCOMING');
    expect(hu).toHaveLength(1);
    expect(hu[0]?.status).toBe('DISPATCHED');
    const outbox = await outboxOf('MACHINE_ALLOCATION_REMINDER_HANDOVER_UPCOMING', accepted.allocation.id);
    expect(outbox).toHaveLength(1);
    // Second sweep — nothing new planned or dispatched (unique episode key).
    const second = await sweep();
    const rows2 = await remindersOf(accepted.allocation.id);
    expect(rows2.filter((r) => r.kind === 'HANDOVER_UPCOMING')).toHaveLength(1);
    expect(second.remindersDispatched).toBe(0);
  });

  it('rescheduling suppresses the obsolete queued episode', async () => {
    await putSettings({ handoverReminderOffsets: [30], remindersEnabled: true });
    const accepted = await acceptedAllocation();
    // Plant a stale QUEUED row mimicking a pre-reschedule episode.
    await prisma.machineAllocationReminder.create({
      data: {
        companyId: IDS.company,
        allocationId: accepted.allocation.id,
        kind: 'HANDOVER_UPCOMING',
        episodeKey: `hu:${new Date(Date.now() - HOUR).toISOString()}:30`,
        scheduledFor: new Date(Date.now() - 5 * MIN),
      },
    });
    const out = await sweep();
    expect(out.remindersSuppressed).toBeGreaterThanOrEqual(1);
    const rows = await remindersOf(accepted.allocation.id);
    const stale = rows.find((r) => r.episodeKey.startsWith('hu:') && r.scheduledFor < new Date());
    expect(stale?.status).toBe('SUPPRESSED');
    expect(stale?.suppressReason).toBe('STATE_CHANGED');
  });

  it('missed reminders beyond the catch-up window suppress instead of bursting', async () => {
    const accepted = await acceptedAllocation();
    await prisma.machineAllocationReminder.create({
      data: {
        companyId: IDS.company,
        allocationId: accepted.allocation.id,
        kind: 'HANDOVER_UPCOMING',
        // Current schedule anchor → passes state revalidation…
        episodeKey: `hu:${(await prisma.machineAllocation.findUniqueOrThrow({ where: { id: accepted.allocation.id } })).reservedStartAt.toISOString()}:30`,
        // …but scheduled 30h ago — far beyond the 24h catch-up bound.
        scheduledFor: new Date(Date.now() - 30 * HOUR),
      },
    });
    await sweep();
    const rows = await remindersOf(accepted.allocation.id);
    const old = rows.find((r) => r.scheduledFor.getTime() < Date.now() - 25 * HOUR);
    expect(old?.status).toBe('SUPPRESSED');
    expect(old?.suppressReason).toBe('MISSED_WINDOW');
    expect(await outboxOf('MACHINE_ALLOCATION_REMINDER_HANDOVER_UPCOMING', accepted.allocation.id))
      .toHaveLength(0);
  });

  it('work-finished-pending reminders recur at the cadence and cap at max count', async () => {
    await putSettings({ workFinishedReminderMinutes: 60, lateReturnReminderMaxCount: 3 });
    const accepted = await acceptedAllocation();
    const id = accepted.allocation.id;
    // Into custody + finished 5h ago → expect min(5, 3)=3 rows.
    await prisma.machineAllocation.update({
      where: { id },
      data: {
        status: 'IN_USE',
        workStartedAt: new Date(Date.now() - 8 * HOUR),
        workFinishedAt: new Date(Date.now() - 5 * HOUR),
        effectiveEndAt: new Date(Date.now() + 10 * HOUR),
      },
    });
    await sweep();
    const wf = (await remindersOf(id)).filter((r) => r.kind === 'WORK_FINISHED_PENDING');
    expect(wf).toHaveLength(3);
    expect(wf.every((r) => r.status === 'DISPATCHED' || r.status === 'SUPPRESSED' || r.status === 'NO_RECIPIENTS')).toBe(true);
    // No more than the cap ever, even much later.
    await sweep(new Date(Date.now() + 5 * HOUR));
    const wf2 = (await remindersOf(id)).filter((r) => r.kind === 'WORK_FINISHED_PENDING');
    expect(wf2.length).toBeLessThanOrEqual(3);
  });

  it('return-confirmation reminders reach machinery closers — not the requester', async () => {
    await putSettings({ returnConfirmReminderMinutes: 30, lateReturnReminderMaxCount: 3 });
    const accepted = await acceptedAllocation();
    const id = accepted.allocation.id;
    await prisma.machineAllocation.update({
      where: { id },
      data: {
        status: 'IN_USE',
        workStartedAt: new Date(Date.now() - 6 * HOUR),
        workFinishedAt: new Date(Date.now() - 3 * HOUR),
        returnedAt: new Date(Date.now() - 2 * HOUR),
        effectiveEndAt: new Date(Date.now() + 10 * HOUR),
      },
    });
    await sweep();
    const rc = (await remindersOf(id)).filter((r) => r.kind === 'RETURN_CONFIRM_PENDING');
    expect(rc.length).toBeGreaterThanOrEqual(1);
    const dispatched = rc.find((r) => r.status === 'DISPATCHED');
    expect(dispatched).toBeDefined();
    // The remaining action is Machinery's — the requester must not be nagged.
    expect(dispatched?.recipientPrincipalIds).not.toContain(IDS.requesterPrincipal);
    // Requester-side WORK_FINISHED_PENDING rows must not exist once a
    // return submission is outstanding (dispatch revalidation suppresses).
    const wfDispatched = (await remindersOf(id)).filter(
      (r) => r.kind === 'WORK_FINISHED_PENDING' && r.status === 'DISPATCHED',
    );
    expect(wfDispatched).toHaveLength(0);
  });
});

// ==================================================================
// Late-return monitoring
// ==================================================================
maybe('late-return monitoring', () => {
  it('flags open custody past the approved end — idempotent, custody preserved', async () => {
    const accepted = await acceptedAllocation();
    const id = accepted.allocation.id;
    await prisma.machineAllocation.update({
      where: { id },
      data: {
        status: 'IN_USE',
        workStartedAt: new Date(Date.now() - 10 * HOUR),
        effectiveStartAt: new Date(Date.now() - 10 * HOUR),
        effectiveEndAt: new Date(Date.now() - 2 * HOUR),
        reservedStartAt: new Date(Date.now() - 10 * HOUR),
        reservedEndAt: new Date(Date.now() - 2 * HOUR),
      },
    });
    const out = await sweep();
    expect(out.lateFlagged).toBe(1);
    const a = await prisma.machineAllocation.findUniqueOrThrow({ where: { id } });
    expect(a.lateReturnFlaggedAt).not.toBeNull();
    expect(a.status).toBe('IN_USE'); // custody semantics untouched
    const out2 = await sweep();
    expect(out2.lateFlagged).toBe(0);
  });

  it('late reminder routes to the affected next booking — not every booking', async () => {
    await putSettings({ lateReturnCadenceMinutes: 30, lateReturnReminderMaxCount: 3, lateAffectedLeadHours: 24 });
    // Machine shared deliberately: booking A late, booking B next on same machine.
    const a = await acceptedAllocation();
    const machineId = a.machineId;
    const id = a.allocation.id;
    await prisma.machineAllocation.update({
      where: { id },
      data: {
        status: 'IN_USE',
        workStartedAt: new Date(Date.now() - 10 * HOUR),
        reservedStartAt: new Date(Date.now() - 10 * HOUR),
        reservedEndAt: new Date(Date.now() - HOUR),
        effectiveEndAt: new Date(Date.now() - HOUR),
      },
    });
    // Booking B on the same machine, RESERVED starting soon — requester2.
    const b = await api(tokens.requester2, 'POST', '/machinery-requests', {
      body: liveBody({
        machineId,
        requestedStartAt: new Date(Date.now() + 2 * HOUR).toISOString(),
        requestedEndAt: new Date(Date.now() + 6 * HOUR).toISOString(),
      }),
    });
    const bSub = await api(tokens.requester2, 'POST', `/machinery-requests/${b.body.id}/submit`, {
      body: { expectedVersion: b.body.version },
    });
    const bAcc = await api(tokens.reviewer, 'POST', `/machinery-requests/${b.body.id}/accept`, {
      body: {
        expectedVersion: bSub.body.version,
        idempotencyKey: key(),
        acceptedStartAt: new Date(Date.now() + 2 * HOUR).toISOString(),
        acceptedEndAt: new Date(Date.now() + 6 * HOUR).toISOString(),
      },
    });
    // Accept may legitimately refuse because custody A occupies the window —
    // in that case force-create the RESERVED row to model the affected next
    // booking that M3 would have produced for a later slot.
    let bAllocId: string | null = bAcc.status === 200 ? bAcc.body.allocation?.id ?? null : null;
    if (bAllocId === null) {
      const alloc = await prisma.machineAllocation.create({
        data: {
          companyId: IDS.company,
          code: `M5-AL-NEXT-${machineSeq}`,
          machineId,
          siteId: IDS.siteA,
          projectId: IDS.projectA,
          requestingDepartmentId: IDS.deptEng,
          machineryDepartmentId: IDS.deptMach,
          requestId: b.body.id,
          status: 'RESERVED',
          reservedStartAt: new Date(Date.now() + 2 * HOUR),
          reservedEndAt: new Date(Date.now() + 6 * HOUR),
          effectiveStartAt: new Date(Date.now() + 2 * HOUR),
          effectiveEndAt: new Date(Date.now() + 6 * HOUR),
        },
      });
      bAllocId = alloc.id;
      await prisma.machineRequest.update({
        where: { id: b.body.id },
        data: { status: 'ACCEPTED' },
      });
    }
    await sweep();
    const late = (await remindersOf(id)).filter(
      (r) => r.kind === 'LATE_RETURN' && r.status === 'DISPATCHED',
    );
    expect(late.length).toBeGreaterThanOrEqual(1);
    const recipients = late[0]?.recipientPrincipalIds ?? [];
    expect(recipients).toContain(IDS.requesterPrincipal);
    expect(recipients).toContain(IDS.requester2Principal); // affected next booking
  });

  it('a new late episode after an approved extension is distinguishable', async () => {
    await putSettings({ lateReturnCadenceMinutes: 30, lateReturnReminderMaxCount: 5 });
    const a = await acceptedAllocation();
    const id = a.allocation.id;
    const end1 = new Date(Date.now() - 3 * HOUR);
    await prisma.machineAllocation.update({
      where: { id },
      data: {
        status: 'IN_USE',
        workStartedAt: new Date(Date.now() - 10 * HOUR),
        reservedStartAt: new Date(Date.now() - 10 * HOUR),
        reservedEndAt: end1,
        effectiveStartAt: new Date(Date.now() - 10 * HOUR),
        effectiveEndAt: end1,
      },
    });
    await sweep();
    const ep1 = (await remindersOf(id)).filter((r) => r.kind === 'LATE_RETURN');
    expect(ep1.length).toBeGreaterThanOrEqual(1);
    // Approved extension moves the APPROVED end to the future — flag
    // reconciles clear (buffers move too, but they're not what counts).
    const end2 = new Date(Date.now() + 2 * HOUR);
    await prisma.machineAllocation.update({
      where: { id },
      data: { reservedEndAt: end2, effectiveEndAt: end2 },
    });
    await sweep();
    const mid = await prisma.machineAllocation.findUniqueOrThrow({ where: { id } });
    expect(mid.lateReturnFlaggedAt).toBeNull();
    // Allocation runs past the new end too — a SECOND late episode with a
    // distinct episode key, not a replay of the old rows.
    const end3 = new Date(Date.now() - HOUR);
    await prisma.machineAllocation.update({ where: { id }, data: { reservedEndAt: end3 } });
    await sweep();
    const all = (await remindersOf(id)).filter((r) => r.kind === 'LATE_RETURN');
    const episodes = new Set(all.map((r) => r.episodeKey.replace(/:\d+$/, '')));
    expect(episodes.size).toBeGreaterThanOrEqual(2);
  });
});

// ==================================================================
// Auto no-show + request expiry
// ==================================================================
maybe('auto no-show and request expiry', () => {
  it('auto no-show marks only eligible RESERVED rows and cancels the request', async () => {
    const now = new Date();
    await putSettings({
      autoNoShowEnabled: true,
      autoNoShowEnabledAt: new Date(now.getTime() - DAY_MS()),
      noShowGraceMinutes: 30,
    });
    const accepted = await acceptedAllocation();
    const id = accepted.allocation.id;
    await prisma.machineAllocation.update({
      where: { id },
      data: {
        reservedStartAt: new Date(now.getTime() - 2 * HOUR),
        effectiveStartAt: new Date(now.getTime() - 2 * HOUR),
        reservedEndAt: new Date(now.getTime() + 4 * HOUR),
        effectiveEndAt: new Date(now.getTime() + 4 * HOUR),
      },
    });
    const out = await sweep();
    // >= 1 — earlier tests leave other stale RESERVED rows that the enabled
    // sweep correctly sweeps too (their windows also post-date enablement).
    expect(out.autoNoShows).toBeGreaterThanOrEqual(1);
    const a = await prisma.machineAllocation.findUniqueOrThrow({ where: { id } });
    expect(a.status).toBe('NO_SHOW');
    expect(a.noShowAt).not.toBeNull();
    const r = await prisma.machineRequest.findUniqueOrThrow({ where: { id: accepted.id } });
    expect(r.status).toBe('CANCELLED');
  });

  it('a raced handover wins — no-show never fires on handed-over custody', async () => {
    const now = new Date();
    await putSettings({
      autoNoShowEnabled: true,
      autoNoShowEnabledAt: new Date(now.getTime() - DAY_MS()),
      noShowGraceMinutes: 30,
    });
    const accepted = await acceptedAllocation();
    const id = accepted.allocation.id;
    await prisma.machineAllocation.update({
      where: { id },
      data: { status: 'HANDED_OVER', handoverAt: new Date() },
    });
    await sweep();
    const a = await prisma.machineAllocation.findUniqueOrThrow({ where: { id } });
    expect(a.status).toBe('HANDED_OVER');
  });

  it('retrospective reservations are untouched — only post-enablement windows qualify', async () => {
    const enabledAt = new Date();
    await putSettings({ autoNoShowEnabled: true, autoNoShowEnabledAt: enabledAt, noShowGraceMinutes: 30 });
    const accepted = await acceptedAllocation();
    const id = accepted.allocation.id;
    // Window started BEFORE the enablement stamp → ineligible forever.
    await prisma.machineAllocation.update({
      where: { id },
      data: {
        reservedStartAt: new Date(enabledAt.getTime() - 2 * HOUR),
        effectiveStartAt: new Date(enabledAt.getTime() - 2 * HOUR),
      },
    });
    const out = await sweep();
    expect(out.autoNoShows).toBe(0);
    const a = await prisma.machineAllocation.findUniqueOrThrow({ where: { id } });
    expect(a.status).toBe('RESERVED');
  });

  it('auto expiry expires only unattended review-side states, never ACCEPTED/DRAFT', async () => {
    const now = new Date();
    await putSettings({
      autoExpireEnabled: true,
      autoExpireEnabledAt: new Date(now.getTime() - 10 * DAY_MS()),
      requestExpireAfterHours: 48,
    });
    const stale = await submittedRequest();
    await prisma.$executeRaw`UPDATE "MachineRequest" SET "updatedAt" = now() - interval '5 days' WHERE id = ${stale.id}::uuid`;
    const draft = await api(tokens.requester, 'POST', '/machinery-requests', {
      body: liveBody({ machineId: (await makeMachine(IDS.siteA, IDS.deptMach)).id }),
    });
    const accepted = await acceptedAllocation();
    const out = await sweep();
    expect(out.autoExpired).toBe(1);
    expect((await prisma.machineRequest.findUniqueOrThrow({ where: { id: stale.id } })).status).toBe('EXPIRED');
    expect((await prisma.machineRequest.findUniqueOrThrow({ where: { id: draft.body.id } })).status).toBe('DRAFT');
    expect((await prisma.machineRequest.findUniqueOrThrow({ where: { id: accepted.id } })).status).toBe('ACCEPTED');
    // The ACCEPTED allocation was never touched.
    expect(
      (await prisma.machineAllocation.findUniqueOrThrow({ where: { id: accepted.allocation.id } })).status,
    ).toBe('RESERVED');
  });

  it('acceptance racing expiry wins — expiry is a guarded no-op', async () => {
    const now = new Date();
    await putSettings({
      autoExpireEnabled: true,
      autoExpireEnabledAt: new Date(now.getTime() - 10 * DAY_MS()),
      requestExpireAfterHours: 48,
    });
    const accepted = await acceptedAllocation();
    await prisma.$executeRaw`UPDATE "MachineRequest" SET "updatedAt" = now() - interval '5 days' WHERE id = ${accepted.id}::uuid`;
    const out = await sweep();
    expect(out.autoExpired).toBe(0);
    expect((await prisma.machineRequest.findUniqueOrThrow({ where: { id: accepted.id } })).status).toBe('ACCEPTED');
  });
});

// ==================================================================
// Safety-disruption + isolation + reads
// ==================================================================
maybe('safety disruption and operational reads', () => {
  it('an active safety hold notifies affected bookings once — deduped', async () => {
    const accepted = await acceptedAllocation();
    const id = accepted.allocation.id;
    // Future window — the still-enabled auto no-show must not claim it.
    await prisma.machineAllocation.update({
      where: { id },
      data: {
        reservedStartAt: new Date(Date.now() + 2 * HOUR),
        effectiveStartAt: new Date(Date.now() + 2 * HOUR),
        reservedEndAt: new Date(Date.now() + 6 * HOUR),
        effectiveEndAt: new Date(Date.now() + 6 * HOUR),
      },
    });
    await prisma.machineSafetyHold.create({
      data: {
        companyId: IDS.company,
        machineId: accepted.machineId,
        siteId: IDS.siteA,
        projectId: IDS.projectA,
        source: 'MANUAL',
        reason: 'Hydraulic leak reported — do not operate.',
        appliedAt: new Date(),
        status: 'ACTIVE',
      },
    });
    const out1 = await sweep();
    expect(out1.disruptionsNotified).toBeGreaterThanOrEqual(1);
    const ev = await outboxOf('MACHINE_ALLOCATION_SAFETY_DISRUPTION', id);
    expect(ev).toHaveLength(1);
    const out2 = await sweep();
    expect(out2.disruptionsNotified).toBe(0);
    expect(await outboxOf('MACHINE_ALLOCATION_SAFETY_DISRUPTION', id)).toHaveLength(1);
  });

  it('reminder ledger is readable via the operational APIs with correct authority', async () => {
    const accepted = await acceptedAllocation();
    const id = accepted.allocation.id;
    await prisma.machineAllocationReminder.create({
      data: {
        companyId: IDS.company,
        allocationId: id,
        kind: 'HANDOVER_UPCOMING',
        episodeKey: 'hu:test:30',
        scheduledFor: new Date(),
        status: 'DISPATCHED',
        dispatchedAt: new Date(),
        recipientPrincipalIds: [IDS.requesterPrincipal],
      },
    });
    // Requester reads own allocation's trail.
    const own = await api(tokens.requester, 'GET', `/machinery-allocations/${id}/reminders`);
    expect(own.status).toBe(200);
    expect(own.body.length).toBeGreaterThanOrEqual(1);
    // Machinery-side list.
    const list = await api(tokens.reviewer, 'GET', `/machinery/monitoring/reminders?allocationId=${id}`);
    expect(list.status).toBe(200);
    expect(list.body.items.length).toBeGreaterThanOrEqual(1);
    // Non-machinery member can't read the operational list.
    const denied = await api(tokens.requester, 'GET', '/machinery/monitoring/reminders');
    expect(denied.status).toBe(403);
    // Cross-tenant is invisible.
    const other = await api(tokens.other, 'GET', `/machinery-allocations/${id}/reminders`, {
      companyId: IDS.companyB,
    });
    expect(other.status).toBe(404);
  });

  it('the kind filter lists every recorded kind — SAFETY_DISRUPTION included — with tenant isolation', async () => {
    const accepted = await acceptedAllocation();
    const id = accepted.allocation.id;
    // Two reminder rows of different kinds on the same allocation.
    await prisma.machineAllocationReminder.createMany({
      data: [
        {
          companyId: IDS.company,
          allocationId: id,
          kind: 'SAFETY_DISRUPTION',
          episodeKey: 'sd:test:1',
          scheduledFor: new Date(),
          status: 'DISPATCHED',
          dispatchedAt: new Date(),
          recipientPrincipalIds: [IDS.requesterPrincipal],
        },
        {
          companyId: IDS.company,
          allocationId: id,
          kind: 'HANDOVER_UPCOMING',
          episodeKey: 'hu:test:filter',
          scheduledFor: new Date(),
          status: 'DISPATCHED',
          dispatchedAt: new Date(),
          recipientPrincipalIds: [IDS.requesterPrincipal],
        },
      ],
    });
    // The safety-disruption filter validates (no 400) and returns only
    // matching rows.
    const filtered = await api(tokens.reviewer, 'GET', '/machinery/monitoring/reminders?kind=SAFETY_DISRUPTION');
    expect(filtered.status).toBe(200);
    expect(filtered.body.items.length).toBeGreaterThanOrEqual(1);
    for (const item of filtered.body.items) {
      expect(item.kind).toBe('SAFETY_DISRUPTION');
    }
    // An unknown kind is rejected by the strict query schema.
    const invalid = await api(tokens.reviewer, 'GET', '/machinery/monitoring/reminders?kind=NOT_A_KIND');
    expect(invalid.status).toBe(400);

    // Tenant isolation is structural: the composite FK on
    // (allocationId, companyId) makes a cross-tenant ledger row
    // physically impossible to write — the plant itself must fail.
    const rivalPlant = await prisma.machineAllocationReminder.create({
      data: {
        companyId: IDS.companyB,
        allocationId: id,
        kind: 'SAFETY_DISRUPTION',
        episodeKey: 'sd:rival:1',
        scheduledFor: new Date(),
        status: 'DISPATCHED',
        dispatchedAt: new Date(),
        recipientPrincipalIds: [],
      },
    }).then(() => 'written').catch(() => 'rejected');
    expect(rivalPlant).toBe('rejected');
    // And the rival company's principal reads nothing through the API.
    const rivalRead = await api(tokens.other, 'GET', '/machinery/monitoring/reminders?kind=SAFETY_DISRUPTION', {
      companyId: IDS.companyB,
    });
    if (rivalRead.status === 200) {
      expect(rivalRead.body.items).toHaveLength(0);
    } else {
      expect(rivalRead.status).toBe(403);
    }
  });

  it('reminder limits never release or complete custody', async () => {
    await putSettings({ lateReturnCadenceMinutes: 30, lateReturnReminderMaxCount: 2 });
    const accepted = await acceptedAllocation();
    const id = accepted.allocation.id;
    await prisma.machineAllocation.update({
      where: { id },
      data: {
        status: 'IN_USE',
        workStartedAt: new Date(Date.now() - 30 * HOUR),
        reservedStartAt: new Date(Date.now() - 30 * HOUR),
        reservedEndAt: new Date(Date.now() - 10 * HOUR),
        effectiveStartAt: new Date(Date.now() - 30 * HOUR),
        effectiveEndAt: new Date(Date.now() - 10 * HOUR),
      },
    });
    // Way past max-count reminders — cap holds, custody persists.
    await sweep();
    await sweep(new Date(Date.now() + 20 * HOUR));
    const rows = (await remindersOf(id)).filter((r) => r.kind === 'LATE_RETURN');
    expect(rows.length).toBeLessThanOrEqual(2);
    const a = await prisma.machineAllocation.findUniqueOrThrow({ where: { id } });
    expect(a.status).toBe('IN_USE');
    expect(a.returnConfirmedAt).toBeNull();
    expect(a.actualReleaseAt).toBeNull();
  });

  it('concurrent sweeps dedupe — exactly one dispatch per episode', async () => {
    await putSettings({ handoverReminderOffsets: [30] });
    const accepted = await acceptedAllocation();
    const id = accepted.allocation.id;
    await prisma.machineAllocation.update({
      where: { id },
      data: {
        effectiveStartAt: new Date(Date.now() + 10 * MIN),
        reservedStartAt: new Date(Date.now() + 10 * MIN),
      },
    });
    await Promise.all([sweep(), sweep()]);
    const rows = (await remindersOf(id)).filter((r) => r.kind === 'HANDOVER_UPCOMING');
    expect(rows).toHaveLength(1);
    expect(
      await outboxOf('MACHINE_ALLOCATION_REMINDER_HANDOVER_UPCOMING', id),
    ).toHaveLength(1);
  });
});

// ==================================================================
// Acceptance hardening — tenant FK, fairness, business deadlines,
// settings contract, retry/recovery
// ==================================================================
maybe('acceptance hardening', () => {
  it('composite tenant FK rejects pairing another company\'s allocation', async () => {
    const accepted = await acceptedAllocation();
    // Both ids exist independently — the (allocationId, companyId) pair
    // must still violate the composite FK.
    await expect(
      prisma.machineAllocationReminder.create({
        data: {
          companyId: IDS.companyB,
          allocationId: accepted.allocation.id,
          kind: 'HANDOVER_UPCOMING',
          episodeKey: 'hu:cross-tenant:30',
          scheduledFor: new Date(),
        },
      }),
    ).rejects.toThrow();
  });

  it('expiry fairness — rows beyond the batch are reached within bounded ticks', async () => {
    await putSettings({
      remindersEnabled: false,
      autoNoShowEnabled: false,
      safetyDisruptionNotificationsEnabled: false,
      autoExpireEnabled: true,
      autoExpireEnabledAt: new Date(Date.now() - 30 * DAY_MS()),
      requestExpireAfterHours: 1,
    });
    const ids: string[] = [];
    for (let i = 0; i < 27; i++) {
      const r = await submittedRequest();
      ids.push(r.id);
    }
    await prisma.$executeRaw`UPDATE "MachineRequest" SET "updatedAt" = now() - interval '2 days' WHERE id = ANY(${ids}::uuid[])`;
    // First tick is bounded — never the whole backlog at once.
    const out1 = await sweep();
    expect(out1.autoExpired).toBeLessThanOrEqual(25);
    // The durable keyset cursor advanced + persisted (restart-safe).
    const cursor = await prisma.machineBookingMonitorCursor.findUnique({
      where: { companyId_phase: { companyId: IDS.company, phase: 'AUTO_EXPIRE' } },
    });
    expect(cursor).not.toBeNull();
    // Later rows are reached — no starvation behind the first batch.
    await sweep();
    await sweep();
    const left = await prisma.machineRequest.count({
      where: { id: { in: ids }, status: { not: 'EXPIRED' } },
    });
    expect(left).toBe(0);
  });

  it('audience reflects a reassignment committed before the dispatch decision', async () => {
    await putSettings({
      remindersEnabled: true,
      handoverReminderOffsets: [30],
      autoNoShowEnabled: false,
      autoExpireEnabled: false,
      safetyDisruptionNotificationsEnabled: false,
    });
    const accepted = await acceptedAllocation();
    const id = accepted.allocation.id;
    await prisma.machineAllocation.update({
      where: { id },
      data: {
        reservedStartAt: new Date(Date.now() + 10 * MIN),
        effectiveStartAt: new Date(Date.now() + 10 * MIN),
      },
    });
    // Responsible employee changed BEFORE the protected dispatch decision —
    // the in-tx audience resolution must see the new responsibility.
    await prisma.machineRequest.update({
      where: { id: accepted.id },
      data: { responsibleEmployeeId: IDS.requester2Employee },
    });
    await sweep();
    const hu = (await remindersOf(id)).find(
      (r) => r.kind === 'HANDOVER_UPCOMING' && r.status === 'DISPATCHED',
    );
    expect(hu).toBeDefined();
    expect(hu?.recipientPrincipalIds).toContain(IDS.requester2Principal);
  });

  it('a return submitted before the dispatch decision suppresses the return-due reminder', async () => {
    await putSettings({
      remindersEnabled: true,
      returnReminderOffsets: [60],
      autoNoShowEnabled: false,
      autoExpireEnabled: false,
      safetyDisruptionNotificationsEnabled: false,
    });
    const accepted = await acceptedAllocation();
    const id = accepted.allocation.id;
    await prisma.machineAllocation.update({
      where: { id },
      data: {
        status: 'IN_USE',
        workStartedAt: new Date(Date.now() - 4 * HOUR),
        reservedEndAt: new Date(Date.now() + 30 * MIN),
        effectiveEndAt: new Date(Date.now() + 90 * MIN),
      },
    });
    const a = await prisma.machineAllocation.findUniqueOrThrow({ where: { id } });
    await prisma.machineAllocationReminder.create({
      data: {
        companyId: IDS.company,
        allocationId: id,
        kind: 'RETURN_DUE',
        episodeKey: `rd:${a.reservedEndAt.toISOString()}:60`,
        scheduledFor: new Date(Date.now() - MIN),
      },
    });
    // Return lands before the dispatch decision — the reminder is obsolete.
    await prisma.machineAllocation.update({ where: { id }, data: { returnedAt: new Date() } });
    await sweep();
    const rd = (await remindersOf(id)).find((r) => r.kind === 'RETURN_DUE');
    expect(rd?.status).toBe('SUPPRESSED');
    expect(rd?.suppressReason).toBe('STATE_CHANGED');
  });

  it('lateness keys on the approved end — a turnaround buffer never extends use', async () => {
    await putSettings({
      remindersEnabled: true,
      lateReturnCadenceMinutes: 60,
      lateReturnReminderMaxCount: 3,
      autoNoShowEnabled: false,
      autoExpireEnabled: false,
      safetyDisruptionNotificationsEnabled: false,
    });
    const accepted = await acceptedAllocation();
    const id = accepted.allocation.id;
    // Approved end passed 1h ago; the buffer-padded effectiveEndAt is still
    // an hour in the future — that must NOT defer lateness.
    await prisma.machineAllocation.update({
      where: { id },
      data: {
        status: 'IN_USE',
        workStartedAt: new Date(Date.now() - 5 * HOUR),
        reservedStartAt: new Date(Date.now() - 5 * HOUR),
        reservedEndAt: new Date(Date.now() - HOUR),
        effectiveStartAt: new Date(Date.now() - 5 * HOUR),
        effectiveEndAt: new Date(Date.now() + HOUR),
      },
    });
    const out = await sweep();
    expect(out.lateFlagged).toBe(1);
    const a = await prisma.machineAllocation.findUniqueOrThrow({ where: { id } });
    expect(a.lateReturnFlaggedAt).not.toBeNull();
    // The read projection agrees — overdue is the approved deadline.
    const detail = await api(tokens.reviewer, 'GET', `/machinery-allocations/${id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.overdue).toBe(true);
    const late = (await remindersOf(id)).filter(
      (r) => r.kind === 'LATE_RETURN' && r.status === 'DISPATCHED',
    );
    expect(late.length).toBeGreaterThanOrEqual(1);
    expect(late[0]?.episodeKey.startsWith(`lr:${a.reservedEndAt.toISOString()}:`)).toBe(true);
  });

  it('reminders off still flags lateness and suppresses queued rows', async () => {
    await putSettings({
      remindersEnabled: false,
      autoNoShowEnabled: false,
      autoExpireEnabled: false,
      safetyDisruptionNotificationsEnabled: false,
    });
    const accepted = await acceptedAllocation();
    const id = accepted.allocation.id;
    await prisma.machineAllocation.update({
      where: { id },
      data: {
        status: 'IN_USE',
        workStartedAt: new Date(Date.now() - 5 * HOUR),
        reservedStartAt: new Date(Date.now() - 5 * HOUR),
        reservedEndAt: new Date(Date.now() - HOUR),
        effectiveStartAt: new Date(Date.now() - 5 * HOUR),
        effectiveEndAt: new Date(Date.now() - HOUR),
      },
    });
    const a0 = await prisma.machineAllocation.findUniqueOrThrow({ where: { id } });
    await prisma.machineAllocationReminder.create({
      data: {
        companyId: IDS.company,
        allocationId: id,
        kind: 'LATE_RETURN',
        episodeKey: `lr:${a0.reservedEndAt.toISOString()}:0`,
        scheduledFor: new Date(Date.now() - MIN),
      },
    });
    const out = await sweep();
    // Operational truth still runs — custody flag set, nothing delivered.
    expect(out.lateFlagged).toBe(1);
    const a = await prisma.machineAllocation.findUniqueOrThrow({ where: { id } });
    expect(a.lateReturnFlaggedAt).not.toBeNull();
    expect(a.status).toBe('IN_USE');
    expect(out.remindersDispatched).toBe(0);
    const rows = await remindersOf(id);
    expect(rows.every((r) => r.status !== 'DISPATCHED')).toBe(true);
    expect(rows.some((r) => r.suppressReason === 'REMINDERS_DISABLED')).toBe(true);
  });

  it('safety notifications are an independent switch — off mutes holds, not reminders', async () => {
    await putSettings({
      remindersEnabled: true,
      handoverReminderOffsets: [30],
      safetyDisruptionNotificationsEnabled: false,
      autoNoShowEnabled: false,
      autoExpireEnabled: false,
    });
    const accepted = await acceptedAllocation();
    const id = accepted.allocation.id;
    await prisma.machineAllocation.update({
      where: { id },
      data: {
        reservedStartAt: new Date(Date.now() + 10 * MIN),
        effectiveStartAt: new Date(Date.now() + 10 * MIN),
      },
    });
    await prisma.machineSafetyHold.create({
      data: {
        companyId: IDS.company,
        machineId: accepted.machineId,
        siteId: IDS.siteA,
        projectId: IDS.projectA,
        source: 'MANUAL',
        reason: 'Track damage — hold for inspection.',
        appliedAt: new Date(),
        status: 'ACTIVE',
      },
    });
    const out = await sweep();
    expect(out.disruptionsNotified).toBe(0);
    expect(await outboxOf('MACHINE_ALLOCATION_SAFETY_DISRUPTION', id)).toHaveLength(0);
    // Ordinary reminders are NOT muted by the safety switch.
    expect(out.remindersDispatched).toBeGreaterThanOrEqual(1);
  });

  it('a committed remindersEnabled=false wins over rows already queued', async () => {
    await putSettings({
      remindersEnabled: true,
      autoNoShowEnabled: false,
      autoExpireEnabled: false,
      safetyDisruptionNotificationsEnabled: false,
    });
    const accepted = await acceptedAllocation();
    const id = accepted.allocation.id;
    const a = await prisma.machineAllocation.findUniqueOrThrow({ where: { id } });
    const row = await prisma.machineAllocationReminder.create({
      data: {
        companyId: IDS.company,
        allocationId: id,
        kind: 'HANDOVER_UPCOMING',
        episodeKey: `hu:${a.reservedStartAt.toISOString()}:30`,
        scheduledFor: new Date(Date.now() - MIN),
      },
    });
    // Config flips after the row queued — dispatch re-reads it in-tx.
    await putSettings({ remindersEnabled: false });
    await sweep();
    const after = await prisma.machineAllocationReminder.findUniqueOrThrow({ where: { id: row.id } });
    expect(after.status).toBe('SUPPRESSED');
    expect(after.suppressReason).toBe('REMINDERS_DISABLED');
  });

  it('a committed outbox event is never resent — the row lands DISPATCHED', async () => {
    await putSettings({
      remindersEnabled: true,
      autoNoShowEnabled: false,
      autoExpireEnabled: false,
      safetyDisruptionNotificationsEnabled: false,
    });
    const accepted = await acceptedAllocation();
    const id = accepted.allocation.id;
    const a = await prisma.machineAllocation.findUniqueOrThrow({ where: { id } });
    const row = await prisma.machineAllocationReminder.create({
      data: {
        companyId: IDS.company,
        allocationId: id,
        kind: 'HANDOVER_UPCOMING',
        episodeKey: `hu:${a.reservedStartAt.toISOString()}:30`,
        scheduledFor: new Date(Date.now() - MIN),
      },
    });
    // Simulate a crash AFTER the outbox commit: the event exists but the
    // row never recorded its outcome (rolled back elsewhere).
    await prisma.outboxEvent.create({
      data: {
        companyId: IDS.company,
        eventType: 'MACHINE_ALLOCATION_REMINDER_HANDOVER_UPCOMING',
        aggregateType: 'MACHINE_ALLOCATION',
        aggregateId: id,
        eventKey: `mrem:${row.id}`,
        payload: { recipientPrincipalIds: [IDS.requesterPrincipal], summary: {} },
      },
    });
    await sweep();
    const after = await prisma.machineAllocationReminder.findUniqueOrThrow({ where: { id: row.id } });
    expect(after.status).toBe('DISPATCHED');
    expect(
      await prisma.outboxEvent.count({ where: { eventKey: `mrem:${row.id}` } }),
    ).toBe(1);
  });

  it('failed rows are preserved, do not starve the queue, and audited retry recovers them', async () => {
    await putSettings({
      remindersEnabled: true,
      autoNoShowEnabled: false,
      autoExpireEnabled: false,
      safetyDisruptionNotificationsEnabled: false,
    });
    const accepted = await acceptedAllocation();
    const id = accepted.allocation.id;
    const a = await prisma.machineAllocation.findUniqueOrThrow({ where: { id } });
    const failed = await prisma.machineAllocationReminder.create({
      data: {
        companyId: IDS.company,
        allocationId: id,
        kind: 'HANDOVER_UPCOMING',
        episodeKey: `hu:${a.reservedStartAt.toISOString()}:30`,
        scheduledFor: new Date(Date.now() - MIN),
        status: 'FAILED',
        attempts: 3,
        lastError: 'simulated persistent failure',
      },
    });
    const healthy = await prisma.machineAllocationReminder.create({
      data: {
        companyId: IDS.company,
        allocationId: id,
        kind: 'RETURN_DUE',
        episodeKey: `rd:${a.reservedEndAt.toISOString()}:60`,
        scheduledFor: new Date(Date.now() - MIN),
      },
    });
    // A deferred QUEUED row (backoff) is skipped until nextAttemptAt.
    const deferred = await prisma.machineAllocationReminder.create({
      data: {
        companyId: IDS.company,
        allocationId: id,
        kind: 'WORK_FINISHED_PENDING',
        episodeKey: 'wf:deferred:1',
        scheduledFor: new Date(Date.now() - MIN),
        attempts: 1,
        lastError: 'simulated transient failure',
        nextAttemptAt: new Date(Date.now() + HOUR),
      },
    });
    const out = await sweep();
    // FAILED preserved for diagnosis — not retried, not dropped.
    const f = await prisma.machineAllocationReminder.findUniqueOrThrow({ where: { id: failed.id } });
    expect(f.status).toBe('FAILED');
    expect(f.lastError).toBe('simulated persistent failure');
    // Backoff-deferred row untouched this tick.
    expect(
      (await prisma.machineAllocationReminder.findUniqueOrThrow({ where: { id: deferred.id } })).status,
    ).toBe('QUEUED');
    // Unrelated rows progress regardless (RETURN_DUE suppresses — the
    // allocation is RESERVED, not in custody — but it leaves the queue).
    const h = await prisma.machineAllocationReminder.findUniqueOrThrow({ where: { id: healthy.id } });
    expect(['DISPATCHED', 'SUPPRESSED', 'NO_RECIPIENTS']).toContain(h.status);
    expect(out.remindersDispatched + out.remindersSuppressed + out.remindersNoRecipients)
      .toBeGreaterThanOrEqual(1);
    // Unauthorized retry denied; authorized retry re-queues + audits.
    const denied = await api(tokens.requester, 'POST', `/machinery/monitoring/reminders/${failed.id}/retry`);
    expect(denied.status).toBe(403);
    const retry = await api(tokens.reviewer, 'POST', `/machinery/monitoring/reminders/${failed.id}/retry`);
    expect(retry.status).toBe(200);
    expect(retry.body.status).toBe('QUEUED');
    // Retry re-evaluates state/schedule/audience — the episode still
    // applies (RESERVED, same anchor) so it dispatches for real now.
    await sweep();
    const retried = await prisma.machineAllocationReminder.findUniqueOrThrow({ where: { id: failed.id } });
    expect(retried.status).toBe('DISPATCHED');
    expect(retried.retriedAt).not.toBeNull();
    expect(
      await prisma.outboxEvent.count({ where: { eventKey: `mrem:${failed.id}` } }),
    ).toBe(1);
    const audit = await prisma.auditLog.findFirst({
      where: { entityId: failed.id, action: 'MACHINE_ALLOCATION_REMINDER_RETRIED' },
    });
    expect(audit).not.toBeNull();
  });
});

function DAY_MS() {
  return 24 * HOUR;
}
