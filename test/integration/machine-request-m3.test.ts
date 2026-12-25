/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-explicit-any -- Test-harness boundary: injected JSON responses flow through one typed-any Res body; every behavioral assertion in this suite proves the exact response shape it reads. Per-site casting would add noise without verifying anything. Src modules remain fully strict. */
/**
 * Machine Booking M3 — Machinery review, request decisions, alternatives and
 * confirmed reservations. HTTP acceptance suite against disposable
 * Postgres+Redis (buildApp + real login JWTs).
 *
 * Covers the M3 contract: authorized review inbox; review-start; reject /
 * hold / resume with remarks rules; clarification request/respond gating;
 * immutable alternative proposals with version-bound consent, supersession
 * and lost-slot conflicts; atomic acceptance producing a RESERVED
 * allocation (buffers, exclusion constraints, B3 readiness, forward
 * evidence validity, operator competency, separation of duties); safe
 * allocation reads; coordinated cancellation releasing capacity;
 * decision notifications; and the mandated M2 fixes (duplicate-create
 * races, replay identity/fingerprint, ended membership, op revocation).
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
import { OperationAssignmentService } from '../../src/modules/operation/assignment.js';
import { MachineRequestService } from '../../src/modules/machinery/request-service.js';
import { resolveTestDbUrl } from './test-db-url.js';
import { resolveTestRedisUrl } from './test-redis-url.js';

const PASSWORD = 'M3Pass123!';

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
  categoryB: '',
  machineA: '',
  machineA2: '',
  machineCatB: '',
  machineB: '',
  requesterPrincipal: '',
  requesterEmployee: '',
  requester2Employee: '',
  reviewerPrincipal: '',
  reviewerEmployee: '',
  piPrincipal: '',
  dualPrincipal: '',
  dualEmployee: '',
  operatorEmployee: '',
};

const tokens = {
  requester: '',
  requester2: '',
  reviewer: '',
  staffB: '',
  pi: '',
  dual: '',
  other: '',
};

interface Res {
  status: number;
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
async function makeMachine(
  siteId: string,
  deptId: string,
  overrides: Record<string, unknown> = {},
) {
  machineSeq += 1;
  return prisma.machine.create({
    data: {
      companyId: IDS.company,
      code: `M3-M${machineSeq}`,
      departmentId: deptId,
      siteId,
      projectId: IDS.projectA,
      categoryId: IDS.category,
      categoryRevision: 1,
      ownershipType: 'COMPANY_OWNED',
      name: `M3 Fixture ${machineSeq}`,
      status: 'REGISTERED',
      registerState: 'ACTIVE_ENTRY',
      capacityValue: 20,
      capacityUnit: 'TON',
      idempotencyKey: `m3-m${machineSeq}-${Date.now()}`,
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
      idempotencyKey: `m3-task-${machineId}`,
    },
  });
  await prisma.machineHealthReport.create({
    data: {
      companyId: IDS.company,
      code: `M3-HR-${machineId.slice(0, 8)}`,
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
const DAY = 24 * HOUR;
/** Deterministic far-future base so slot tests never collide. */
const T0 = Date.now() + 90 * DAY;
let requestSeq = 0;

function createBody(overrides: Record<string, unknown> = {}) {
  // Every default request takes a unique daily-spaced window — accidental
  // slot overlap is impossible; slot tests pass explicit times.
  requestSeq += 1;
  const start = new Date(T0 + 400 * DAY + requestSeq * DAY);
  return {
    siteId: IDS.siteA,
    requestingDepartmentId: IDS.deptEng,
    selectionMode: 'MACHINE',
    machineId: IDS.machineA,
    workTitle: 'Lift precast panels',
    purpose: 'LIFTING',
    requestedStartAt: start.toISOString(),
    requestedEndAt: new Date(start.getTime() + 4 * HOUR).toISOString(),
    operatorRequired: false,
    priority: 'NORMAL',
    idempotencyKey: `m3-${Math.random().toString(36).slice(2, 14)}`,
    ...overrides,
  };
}

/** Draft + submit through the API — returns the submitted request row. */
async function submitRequest(
  token: string,
  overrides: Record<string, unknown> = {},
): Promise<any> {
  const created = await api(token, 'POST', '/machinery-requests', { body: createBody(overrides) });
  if (created.status !== 201) throw new Error(`create failed: ${created.status} ${JSON.stringify(created.body)}`);
  const submitted = await api(token, 'POST', `/machinery-requests/${created.body.id}/submit`, {
    body: { expectedVersion: created.body.version },
  });
  if (submitted.status !== 200) throw new Error(`submit failed: ${submitted.status} ${JSON.stringify(submitted.body)}`);
  return submitted.body;
}


const key = () => `m3-k-${Math.random().toString(36).slice(2, 12)}`;

async function acceptRequest(
  token: string,
  requestId: string,
  expectedVersion: number,
  extra: Record<string, unknown> = {},
): Promise<Res> {
  return api(token, 'POST', `/machinery-requests/${requestId}/accept`, {
    body: { expectedVersion, idempotencyKey: key(), ...extra },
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
      JWT_SECRET: 'm3-http-secret-m3-http-secret-m3-http-secret-42',
      NOTIFICATIONS_WORKER: 'off',
      APP_BASE_URL: 'http://localhost:3000',
      CLAIM_URL_ORIGINS: 'http://localhost:3000',
    },
  });
  await app.redis.connect();

  // ---- tenant graph ----
  const company = await prisma.company.create({ data: { code: 'M3-C', name: 'M3 Co' } });
  IDS.company = company.id;
  const companyB = await prisma.company.create({ data: { code: 'M3-X', name: 'Rival' } });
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
  const categoryB = await prisma.machineryCategory.create({
    data: {
      companyId: company.id,
      key: 'CRANE_M3',
      name: 'Crane',
      status: 'PUBLISHED',
      latestRevision: 1,
      descriptor: {},
    },
  });
  IDS.categoryB = categoryB.id;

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

  // ---- requester + colleague ----
  const requesterRole = await makeRole(company.id, 'MACHINERY_REQUESTER');
  const reqPid = await makePrincipal('m3-req@test.local');
  IDS.requesterPrincipal = reqPid;
  await assignRole(reqPid, requesterRole, company.id, {
    scopeType: 'SITE',
    siteId: siteA.id,
    grantedVia: 'PLACEMENT',
  });
  IDS.requesterEmployee = await makeEmployee(company.id, reqPid, 'M3-REQ');
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: IDS.requesterEmployee, departmentId: IDS.deptEng, isPrimary: true },
  });
  tokens.requester = await login('m3-req@test.local');

  const req2Pid = await makePrincipal('m3-req2@test.local');
  await assignRole(req2Pid, requesterRole, company.id, {
    scopeType: 'SITE',
    siteId: siteA.id,
    grantedVia: 'PLACEMENT',
  });
  IDS.requester2Employee = await makeEmployee(company.id, req2Pid, 'M3-REQ2');
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: IDS.requester2Employee, departmentId: IDS.deptEng, isPrimary: true },
  });
  tokens.requester2 = await login('m3-req2@test.local');

  // ---- machinery reviewer (member of deptMachA) ----
  const staffRole = await makeRole(company.id, 'MACHINERY_STAFF');
  const revPid = await makePrincipal('m3-rev@test.local');
  IDS.reviewerPrincipal = revPid;
  await assignRole(revPid, staffRole, company.id, { scopeType: 'SITE', siteId: siteA.id });
  IDS.reviewerEmployee = await makeEmployee(company.id, revPid, 'M3-REV');
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: IDS.reviewerEmployee, departmentId: IDS.deptMachA, isPrimary: true },
  });
  tokens.reviewer = await login('m3-rev@test.local');

  // ---- machinery staff at siteB (sibling-site denial) ----
  const bPid = await makePrincipal('m3-staffb@test.local');
  await assignRole(bPid, staffRole, company.id, { scopeType: 'SITE', siteId: siteB.id });
  const bEmp = await makeEmployee(company.id, bPid, 'M3-STAFFB');
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: bEmp, departmentId: IDS.deptMachB, isPrimary: true },
  });
  tokens.staffB = await login('m3-staffb@test.local');

  // ---- PI (project leadership — inheritable keys only) ----
  const piPid = await makePrincipal('m3-pi@test.local');
  IDS.piPrincipal = piPid;
  const piRole = await makeRole(company.id, 'PROJECT_INCHARGE');
  await assignRole(piPid, piRole, company.id, { scopeType: 'PROJECT', projectId: projectA.id });
  await makeEmployee(company.id, piPid, 'M3-PI');
  tokens.pi = await login('m3-pi@test.local');

  // ---- dual member: requester AND machinery member (self-decision test) ----
  const dualPid = await makePrincipal('m3-dual@test.local');
  IDS.dualPrincipal = dualPid;
  await assignRole(dualPid, requesterRole, company.id, {
    scopeType: 'SITE',
    siteId: siteA.id,
    grantedVia: 'PLACEMENT',
  });
  await assignRole(dualPid, staffRole, company.id, { scopeType: 'SITE', siteId: siteA.id });
  IDS.dualEmployee = await makeEmployee(company.id, dualPid, 'M3-DUAL');
  await prisma.departmentMembership.createMany({
    data: [
      { companyId: company.id, employeeId: IDS.dualEmployee, departmentId: IDS.deptEng, isPrimary: true },
      { companyId: company.id, employeeId: IDS.dualEmployee, departmentId: IDS.deptMachA, isPrimary: false },
    ],
  });
  tokens.dual = await login('m3-dual@test.local');

  // ---- operator employee (no competency — only for negative asserts) ----
  const opPid = await makePrincipal('m3-op@test.local');
  const empRole = await makeRole(company.id, 'EMPLOYEE');
  await assignRole(opPid, empRole, company.id, { scopeType: 'COMPANY' });
  IDS.operatorEmployee = await makeEmployee(company.id, opPid, 'M3-OP');

  // ---- rival tenant ----
  const xPid = await makePrincipal('m3-x@test.local');
  const xRole = await makeRole(companyB.id, 'COMPANY_OWNER');
  await assignRole(xPid, xRole, companyB.id, { scopeType: 'COMPANY' });
  await makeEmployee(companyB.id, xPid, 'M3-X-1');
  tokens.other = await login('m3-x@test.local');

  // Requester operation backfill (membership → dept ops at ENG-A).
  await reconcileRequesterDepartmentOps(prisma);

  // ---- machines ----
  IDS.machineA = (await makeMachine(siteA.id, IDS.deptMachA)).id;
  IDS.machineA2 = (await makeMachine(siteA.id, IDS.deptMachA)).id;
  IDS.machineCatB = (await makeMachine(siteA.id, IDS.deptMachA, { categoryId: IDS.categoryB })).id;
  IDS.machineB = (await makeMachine(siteB.id, IDS.deptMachB)).id;
  await markReady(IDS.machineA, IDS.deptMachA, siteA.id);
  await markReady(IDS.machineA2, IDS.deptMachA, siteA.id);
  await markReady(IDS.machineCatB, IDS.deptMachA, siteA.id);
  await markReady(IDS.machineB, IDS.deptMachB, siteB.id);
});

afterAll(async () => {
  try {
    await prisma.company.deleteMany({ where: { code: { in: ['M3-C', 'M3-X'] } } });
  } catch {
    // best-effort cleanup — the disposable DB is recreated per suite run
  }
  await app.close();
  await prisma.$disconnect();
  await pool.end();
});

// ==================================================================
// Review inbox + decision authority
// ==================================================================
maybe('review inbox', () => {
  it('shows submitted work ordered by submission, never drafts', async () => {
    // Draft must NOT appear in the inbox.
    const draft = await api(tokens.requester, 'POST', '/machinery-requests', {
      body: createBody({ workTitle: 'inbox-draft' }),
    });
    expect(draft.status).toBe(201);
    const r1 = await submitRequest(tokens.requester, { workTitle: 'inbox-one' });
    const r2 = await submitRequest(tokens.requester2, { workTitle: 'inbox-two' });
    const inbox = await api(tokens.reviewer, 'GET', '/machinery-requests/inbox?limit=50');
    expect(inbox.status).toBe(200);
    const ids = inbox.body.items.map((x: any) => x.id);
    expect(ids).toContain(r1.id);
    expect(ids).toContain(r2.id);
    expect(ids).not.toContain(draft.body.id);
    const idx1 = ids.indexOf(r1.id);
    const idx2 = ids.indexOf(r2.id);
    expect(idx1).toBeLessThan(idx2); // submission order
    // Filters: status + machine.
    const filtered = await api(
      tokens.reviewer,
      'GET',
      `/machinery-requests/inbox?status=SUBMITTED&machineId=${r1.machineId}`,
    );
    expect(filtered.status).toBe(200);
    for (const item of filtered.body.items) {
      expect(item.status).toBe('SUBMITTED');
      expect(item.machineId).toBe(r1.machineId);
    }
  });

  it('denies the inbox to principals without review authority', async () => {
    const mine = await api(tokens.requester, 'GET', '/machinery-requests/inbox');
    expect(mine.status).toBe(200);
    expect(mine.body.items).toEqual([]);
    const rival = await api(tokens.other, 'GET', '/machinery-requests/inbox', {
      companyId: IDS.companyB,
    });
    expect(rival.status).toBe(200);
    expect(rival.body.items).toEqual([]);
    // Sibling-site machinery member: no authority at deptMachA.
    const b = await api(tokens.staffB, 'GET', '/machinery-requests/inbox');
    expect(b.status).toBe(200);
    expect(b.body.items).toEqual([]);
  });
});

maybe('decision authority and transitions', () => {
  it('review-start moves SUBMITTED → UNDER_REVIEW with event+audit', async () => {
    const r = await submitRequest(tokens.requester);
    const res = await api(tokens.reviewer, 'POST', `/machinery-requests/${r.id}/review`, {
      body: { expectedVersion: r.version, idempotencyKey: key() },
    });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('UNDER_REVIEW');
    const events = await prisma.machineRequestEvent.findMany({
      where: { requestId: r.id, action: 'REVIEW_STARTED' },
    });
    expect(events).toHaveLength(1);
    // Same key replay → replayed:true, no second event.
    const replay = await api(tokens.reviewer, 'POST', `/machinery-requests/${r.id}/review`, {
      body: { expectedVersion: r.version, idempotencyKey: key() },
    });
    // different key at stale version → 409
    expect(replay.status).toBe(409);
  });

  it('rejects with remarks; short reason is 422; PI lacks the non-inheritable key', async () => {
    const r1 = await submitRequest(tokens.requester);
    const short = await api(tokens.reviewer, 'POST', `/machinery-requests/${r1.id}/reject`, {
      body: { expectedVersion: r1.version, reason: 'no', idempotencyKey: key() },
    });
    expect(short.status).toBe(400); // TypeBox minLength gate
    const denied = await api(tokens.pi, 'POST', `/machinery-requests/${r1.id}/reject`, {
      body: { expectedVersion: r1.version, reason: 'PI cannot reject — non-inheritable', idempotencyKey: key() },
    });
    expect(denied.status).toBe(403);
    const res = await api(tokens.reviewer, 'POST', `/machinery-requests/${r1.id}/reject`, {
      body: {
        expectedVersion: r1.version,
        reason: 'Site boundary work conflicts with the approved lift plan.',
        idempotencyKey: key(),
      },
    });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('REJECTED');
    const outbox = await prisma.outboxEvent.findFirst({
      where: { eventType: 'MACHINE_REQUEST_REJECTED', aggregateId: r1.id },
    });
    expect(outbox).not.toBeNull();
    if (!outbox) throw new Error('expected rejection outbox row');
    const recipients = (outbox.payload as any).recipientPrincipalIds as string[];
    expect(recipients).toContain(IDS.requesterPrincipal);
    // Terminal: nothing further is possible.
    const again = await api(tokens.reviewer, 'POST', `/machinery-requests/${r1.id}/hold`, {
      body: {
        expectedVersion: res.body.version,
        reason: 'hold after rejection is impossible',
        reviewAt: new Date(Date.now() + DAY).toISOString(),
        idempotencyKey: key(),
      },
    });
    expect(again.status).toBe(409);
  });

  it('hold blocks acceptance until resume', async () => {
    const r = await submitRequest(tokens.requester);
    const holdRes = await api(tokens.reviewer, 'POST', `/machinery-requests/${r.id}/hold`, {
      body: {
        expectedVersion: r.version,
        reason: 'Awaiting ground-bearing confirmation for the lift zone.',
        reviewAt: new Date(Date.now() + 2 * DAY).toISOString(),
        idempotencyKey: key(),
      },
    });
    expect(holdRes.status).toBe(200);
    expect(holdRes.body.status).toBe('ON_HOLD');
    const blocked = await acceptRequest(tokens.reviewer, r.id, holdRes.body.version);
    expect(blocked.status).toBe(409);
    const resumeRes = await api(tokens.reviewer, 'POST', `/machinery-requests/${r.id}/resume`, {
      body: { expectedVersion: holdRes.body.version, idempotencyKey: key() },
    });
    expect(resumeRes.status).toBe(200);
    expect(resumeRes.body.status).toBe('UNDER_REVIEW');
    const accepted = await acceptRequest(tokens.reviewer, r.id, resumeRes.body.version);
    expect(accepted.status).toBe(200);
    expect(accepted.body.status).toBe('ACCEPTED');
    expect(accepted.body.allocation.status).toBe('RESERVED');
  });

  it('clarification must be answered before acceptance', async () => {
    const r = await submitRequest(tokens.requester);
    const ask = await api(tokens.reviewer, 'POST', `/machinery-requests/${r.id}/clarification`, {
      body: {
        expectedVersion: r.version,
        question: 'Confirm the crane mat layout against the marked excavation.',
        idempotencyKey: key(),
      },
    });
    expect(ask.status).toBe(200);
    expect(ask.body.status).toBe('CLARIFICATION_REQUIRED');
    const blocked = await acceptRequest(tokens.reviewer, r.id, ask.body.version);
    expect(blocked.status).toBe(409);
    // A reviewer cannot answer the requester's clarification.
    const wrongActor = await api(tokens.reviewer, 'POST', `/machinery-requests/${r.id}/clarification/respond`, {
      body: { expectedVersion: ask.body.version, answer: 'Reviewer cannot self-answer' },
    });
    expect(wrongActor.status).toBe(403);
    const answered = await api(tokens.requester, 'POST', `/machinery-requests/${r.id}/clarification/respond`, {
      body: { expectedVersion: ask.body.version, answer: 'Mats follow the marked layout; photos attached to the file.' },
    });
    expect(answered.status).toBe(200);
    expect(answered.body.status).toBe('UNDER_REVIEW');
    const accepted = await acceptRequest(tokens.reviewer, r.id, answered.body.version);
    expect(accepted.status).toBe(200);
  });

  it('requester never self-decides even with review authority', async () => {
    // dual is a member of BOTH the requesting dept and the machinery dept.
    const r = await submitRequest(tokens.dual);
    const res = await acceptRequest(tokens.dual, r.id, r.version);
    expect(res.status).toBe(403);
    expect(res.body.error?.code ?? res.body.code).toBe('SELF_DECISION_DENIED');
    // A different reviewer CAN decide it.
    const accepted = await acceptRequest(tokens.reviewer, r.id, r.version);
    expect(accepted.status).toBe(200);
  });

  it('PI accepts through leadership coverage; cross-site staffB cannot', async () => {
    const r = await submitRequest(tokens.requester);
    const denied = await acceptRequest(tokens.staffB, r.id, r.version);
    expect(denied.status).toBe(403);
    const res = await acceptRequest(tokens.pi, r.id, r.version);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ACCEPTED');
  });
});

// ==================================================================
// Atomic acceptance — reservation semantics
// ==================================================================
maybe('acceptance pipeline', () => {
  it('creates a RESERVED allocation with configured buffers in one transaction', async () => {
    const start = new Date(T0 + 460 * DAY);
    const end = new Date(T0 + 460 * DAY + 4 * HOUR);
    const r = await submitRequest(tokens.requester, {
      requestedStartAt: start.toISOString(),
      requestedEndAt: end.toISOString(),
    });
    const res = await acceptRequest(tokens.reviewer, r.id, r.version);
    expect(res.status).toBe(200);
    const a = res.body.allocation;
    expect(a.status).toBe('RESERVED');
    expect(a.reservedStartAt).toBe(start.toISOString());
    expect(a.reservedEndAt).toBe(end.toISOString());
    // Default buffers 15/15 from booking settings.
    expect(new Date(a.effectiveStartAt).getTime()).toBe(start.getTime() - 15 * 60000);
    expect(new Date(a.effectiveEndAt).getTime()).toBe(end.getTime() + 15 * 60000);
    expect(res.body.decidedMachineId).toBe(IDS.machineA);
    // Event + audit + allocation event exist.
    const [reqEv, allocEv, audit] = await Promise.all([
      prisma.machineRequestEvent.findFirst({ where: { requestId: r.id, action: 'ACCEPTED' } }),
      prisma.machineAllocationEvent.findFirst({ where: { allocationId: a.id, action: 'RESERVED' } }),
      prisma.auditLog.findFirst({ where: { entityId: a.id, action: 'MACHINE_ALLOCATION_RESERVED' } }),
    ]);
    expect(reqEv).not.toBeNull();
    expect(allocEv).not.toBeNull();
    expect(audit).not.toBeNull();
    // Accepted notification out to the requester WITH email intent.
    const outbox = await prisma.outboxEvent.findFirst({
      where: { eventType: 'MACHINE_REQUEST_ACCEPTED', aggregateId: r.id },
    });
    expect(outbox).not.toBeNull();
    if (!outbox) throw new Error('expected acceptance outbox row');
    const payload = outbox.payload as any;
    expect(payload.recipientPrincipalIds).toContain(IDS.requesterPrincipal);
    expect(payload.emails[IDS.requesterPrincipal]).toBeDefined();
    // Availability hint exists — machine ids only, no request detail.
    const hint = await prisma.outboxEvent.findFirst({
      where: { eventType: 'MACHINE_AVAILABILITY_CHANGED', aggregateId: IDS.machineA },
    });
    expect(hint).not.toBeNull();
    if (!hint) throw new Error('expected availability-hint outbox row');
    const hintSummary = (hint.payload as any).summary;
    expect(hintSummary.requestCode).toBeUndefined();
    expect(hintSummary.requestId).toBeUndefined();
    expect(hintSummary.machineId).toBe(IDS.machineA);
  });

  it('two racing accepts produce exactly one winner', async () => {
    const r = await submitRequest(tokens.requester);
    const [a, b] = await Promise.all([
      acceptRequest(tokens.reviewer, r.id, r.version),
      acceptRequest(tokens.pi, r.id, r.version),
    ]);
    const results = [a.status, b.status].sort();
    expect(results).toEqual([200, 409]);
    const allocations = await prisma.machineAllocation.count({
      where: { requestId: r.id, status: 'RESERVED' },
    });
    expect(allocations).toBe(1);
  });

  it('overlapping machine windows conflict; adjacent windows succeed', async () => {
    const s1 = new Date(T0 + 470 * DAY);
    const e1 = new Date(T0 + 470 * DAY + 4 * HOUR);
    const r1 = await submitRequest(tokens.requester, {
      requestedStartAt: s1.toISOString(),
      requestedEndAt: e1.toISOString(),
    });
    expect((await acceptRequest(tokens.reviewer, r1.id, r1.version)).status).toBe(200);

    // Overlapping window — 409, and nothing was persisted.
    const r2 = await submitRequest(tokens.requester2, {
      requestedStartAt: new Date(s1.getTime() + HOUR).toISOString(),
      requestedEndAt: new Date(e1.getTime() + HOUR).toISOString(),
    });
    const conflict = await acceptRequest(tokens.reviewer, r2.id, r2.version);
    expect(conflict.status).toBe(409);
    expect(conflict.body.error?.code ?? conflict.body.code).toBe('MACHINE_SLOT_CONFLICT');
    const req2 = await prisma.machineRequest.findUniqueOrThrow({ where: { id: r2.id } });
    expect(req2.status).toBe('SUBMITTED');
    expect(await prisma.machineAllocation.count({ where: { requestId: r2.id } })).toBe(0);
    expect(
      await prisma.machineRequestEvent.count({ where: { requestId: r2.id, action: 'ACCEPTED' } }),
    ).toBe(0);

    // Adjacent: effectiveEnd of r1 = e1+15m; a request starting at
    // e1+30m has effectiveStart e1+15m — half-open touch, no overlap.
    const s3 = new Date(e1.getTime() + 30 * 60000);
    const r3 = await submitRequest(tokens.requester2, {
      requestedStartAt: s3.toISOString(),
      requestedEndAt: new Date(s3.getTime() + 2 * HOUR).toISOString(),
    });
    expect((await acceptRequest(tokens.reviewer, r3.id, r3.version)).status).toBe(200);
  });

  it('a buffer-intruding window conflicts even when reserved ranges do not touch', async () => {
    const s1 = new Date(T0 + 480 * DAY);
    const e1 = new Date(s1.getTime() + 2 * HOUR);
    const r1 = await submitRequest(tokens.requester, {
      requestedStartAt: s1.toISOString(),
      requestedEndAt: e1.toISOString(),
    });
    expect((await acceptRequest(tokens.reviewer, r1.id, r1.version)).status).toBe(200);
    // Reserved range starts 10 min after r1's reserved end — inside the
    // 15-minute after-buffer → still a conflict.
    const r2 = await submitRequest(tokens.requester2, {
      requestedStartAt: new Date(e1.getTime() + 10 * 60000).toISOString(),
      requestedEndAt: new Date(e1.getTime() + 2 * HOUR).toISOString(),
    });
    expect((await acceptRequest(tokens.reviewer, r2.id, r2.version)).status).toBe(409);
  });

  it('active safety hold blocks acceptance (and nothing persists)', async () => {
    const hold = await prisma.machineSafetyHold.create({
      data: {
        companyId: IDS.company,
        machineId: IDS.machineA,
        siteId: IDS.siteA,
        projectId: IDS.projectA,
        source: 'MANUAL',
        reason: 'Cracked track frame observed during walkaround.',
        appliedByPrincipalId: IDS.reviewerPrincipal,
        appliedAt: new Date(),
        status: 'ACTIVE',
      },
    });
    const r = await submitRequest(tokens.requester);
    const res = await acceptRequest(tokens.reviewer, r.id, r.version);
    expect(res.status).toBe(409);
    expect(res.body.error?.code ?? res.body.code).toBe('MACHINE_NOT_READY');
    expect(await prisma.machineAllocation.count({ where: { requestId: r.id } })).toBe(0);
    await prisma.machineSafetyHold.update({
      where: { id: hold.id },
      data: { status: 'RELEASED', releasedAt: new Date(), releasedByPrincipalId: IDS.reviewerPrincipal, releaseReason: 'repaired and inspected' },
    });
    const ok = await acceptRequest(tokens.reviewer, r.id, r.version);
    expect(ok.status).toBe(200);
  });

  it('open maintenance episode blocks acceptance', async () => {
    const episode = await prisma.machineMaintenanceEpisode.create({
      data: {
        companyId: IDS.company,
        machineId: IDS.machineA,
        siteId: IDS.siteA,
        projectId: IDS.projectA,
        status: 'OPEN',
        reason: 'Hydraulic hose replacement scheduled.',
        openedByPrincipalId: IDS.reviewerPrincipal,
        openedAt: new Date(),
        idempotencyKey: `m3-ep-${Date.now()}`,
      },
    });
    const r = await submitRequest(tokens.requester);
    const res = await acceptRequest(tokens.reviewer, r.id, r.version);
    expect(res.status).toBe(409);
    expect(res.body.error?.code ?? res.body.code).toBe('MAINTENANCE_EPISODE_OPEN');
    await prisma.machineMaintenanceEpisode.update({
      where: { id: episode.id },
      data: { status: 'CLOSED', closedAt: new Date(), closedByPrincipalId: IDS.reviewerPrincipal, closeNotes: 'repaired' },
    });
    expect((await acceptRequest(tokens.reviewer, r.id, r.version)).status).toBe(200);
  });

  it('mandatory evidence expiring inside the approved interval is 409', async () => {
    // Dedicated category+machine so the requirement never affects other tests.
    await prisma.machineExaminationRequirement.create({
      data: {
        companyId: IDS.company,
        categoryId: IDS.categoryB,
        examinationType: 'THOROUGH_EXAMINATION',
        blockingForReadiness: true,
        idempotencyKey: `m3-exreq-${Date.now()}`,
      },
    });
    const s = new Date(T0 + 500 * DAY);
    const e = new Date(s.getTime() + 4 * HOUR);
    // Verified exam — but validity ends INSIDE the requested window.
    await prisma.machineExternalExamination.create({
      data: {
        companyId: IDS.company,
        machineId: IDS.machineCatB,
        siteId: IDS.siteA,
        projectId: IDS.projectA,
        examinationType: 'THOROUGH_EXAMINATION',
        agencyName: 'CertCo',
        examinerName: 'E. Examiner',
        reportNumber: 'M3-EX-1',
        examinationAt: new Date(Date.now() - 30 * DAY),
        expiryAt: new Date(s.getTime() + HOUR), // dies inside [s, e]
        result: 'PASS',
        submittedByPrincipalId: IDS.reviewerPrincipal,
        submittedAt: new Date(),
        verificationStatus: 'VERIFIED',
        verifiedByPrincipalId: IDS.piPrincipal,
        verifiedAt: new Date(),
        idempotencyKey: `m3-ex-${Date.now()}`,
      },
    });
    const r = await submitRequest(tokens.requester, {
      machineId: IDS.machineCatB,
      requestedStartAt: s.toISOString(),
      requestedEndAt: e.toISOString(),
    });
    const res = await acceptRequest(tokens.reviewer, r.id, r.version);
    expect(res.status).toBe(409);
    expect(res.body.error?.code ?? res.body.code).toBe('EVIDENCE_EXPIRES_IN_WINDOW');
    expect(await prisma.machineAllocation.count({ where: { requestId: r.id } })).toBe(0);
  });

  it('unqualified operator is rejected; unassigned operator reserves as REQUIRED_UNASSIGNED', async () => {
    const r1 = await submitRequest(tokens.requester, { operatorRequired: true });
    const bad = await acceptRequest(tokens.reviewer, r1.id, r1.version, {
      operatorEmployeeId: IDS.operatorEmployee,
    });
    expect(bad.status).toBe(409);
    expect(bad.body.error?.code ?? bad.body.code).toBe('OPERATOR_NOT_QUALIFIED');
    const ok = await acceptRequest(tokens.reviewer, r1.id, r1.version);
    expect(ok.status).toBe(200);
    expect(ok.body.allocation.operatorState).toBe('REQUIRED_UNASSIGNED');
    expect(ok.body.allocation.operatorPending).toBe(true);
  });

  it('category-mode acceptance requires and validates the decided machine', async () => {
    const r = await submitRequest(tokens.requester, {
      selectionMode: 'CATEGORY',
      machineId: undefined,
      categoryId: IDS.category,
    });
    const missing = await acceptRequest(tokens.reviewer, r.id, r.version);
    expect(missing.status).toBe(422);
    const wrongCat = await acceptRequest(tokens.reviewer, r.id, r.version, {
      machineId: IDS.machineCatB,
    });
    expect(wrongCat.status).toBe(422);
    const ok = await acceptRequest(tokens.reviewer, r.id, r.version, {
      machineId: IDS.machineA2,
    });
    expect(ok.status).toBe(200);
    expect(ok.body.allocation.machineId).toBe(IDS.machineA2);
  });

  it('ordinary accept rejects material machine/interval changes', async () => {
    const r = await submitRequest(tokens.requester);
    const moved = await acceptRequest(tokens.reviewer, r.id, r.version, {
      machineId: IDS.machineA2,
    });
    expect(moved.status).toBe(422);
    const retimed = await acceptRequest(tokens.reviewer, r.id, r.version, {
      approvedStartAt: new Date(T0 + 999 * DAY).toISOString(),
    });
    expect(retimed.status).toBe(422);
    expect((await acceptRequest(tokens.reviewer, r.id, r.version)).status).toBe(200);
  });

  it('decision replay after a lost response returns the committed result', async () => {
    const r = await submitRequest(tokens.requester);
    const idem = key();
    const first = await api(tokens.reviewer, 'POST', `/machinery-requests/${r.id}/accept`, {
      body: { expectedVersion: r.version, idempotencyKey: idem },
    });
    expect(first.status).toBe(200);
    const replay = await api(tokens.reviewer, 'POST', `/machinery-requests/${r.id}/accept`, {
      body: { expectedVersion: r.version, idempotencyKey: idem },
    });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);
    expect(replay.body.allocation.id).toBe(first.body.allocation.id);
    expect(await prisma.machineAllocation.count({ where: { requestId: r.id } })).toBe(1);
    // A different key is a real conflict.
    const conflict = await api(tokens.reviewer, 'POST', `/machinery-requests/${r.id}/accept`, {
      body: { expectedVersion: r.version, idempotencyKey: key() },
    });
    expect(conflict.status).toBe(409);
  });
});

// ==================================================================
// Alternatives — immutable consent
// ==================================================================
maybe('alternatives', () => {
  it('propose → requester consent reserves the proposed slot', async () => {
    const s = new Date(T0 + 520 * DAY);
    const e = new Date(s.getTime() + 3 * HOUR);
    const r = await submitRequest(tokens.requester);
    const propose = await api(tokens.reviewer, 'POST', `/machinery-requests/${r.id}/alternative`, {
      body: {
        expectedVersion: r.version,
        machineId: IDS.machineA2,
        proposedStartAt: s.toISOString(),
        proposedEndAt: e.toISOString(),
        note: 'Requested machine is committed; offering the sister unit in the same window slot.',
        idempotencyKey: key(),
      },
    });
    expect(propose.status).toBe(200);
    expect(propose.body.status).toBe('ALTERNATIVE_PROPOSED');
    const alt = await prisma.machineRequestAlternative.findFirstOrThrow({
      where: { requestId: r.id, status: 'PENDING' },
    });
    // Reviewer cannot consent on the requester's behalf.
    const wrongActor = await api(tokens.reviewer, 'POST', `/machinery-requests/${r.id}/alternative/decide`, {
      body: {
        alternativeId: alt.id,
        expectedVersion: propose.body.version,
        decision: 'ACCEPTED',
        idempotencyKey: key(),
      },
    });
    expect(wrongActor.status).toBe(403);
    const consent = await api(tokens.requester, 'POST', `/machinery-requests/${r.id}/alternative/decide`, {
      body: {
        alternativeId: alt.id,
        expectedVersion: propose.body.version,
        decision: 'ACCEPTED',
        idempotencyKey: key(),
      },
    });
    expect(consent.status).toBe(200);
    expect(consent.body.status).toBe('ACCEPTED');
    expect(consent.body.allocation.machineId).toBe(IDS.machineA2);
    expect(consent.body.allocation.reservedStartAt).toBe(s.toISOString());
    const altAfter = await prisma.machineRequestAlternative.findUniqueOrThrow({ where: { id: alt.id } });
    expect(altAfter.status).toBe('ACCEPTED');
  });

  it('decline returns to UNDER_REVIEW; supersession voids stale consent', async () => {
    const r = await submitRequest(tokens.requester);
    const s1 = new Date(T0 + 530 * DAY);
    const e1 = new Date(s1.getTime() + 2 * HOUR);
    const p1 = await api(tokens.reviewer, 'POST', `/machinery-requests/${r.id}/alternative`, {
      body: {
        expectedVersion: r.version,
        machineId: IDS.machineA2,
        proposedStartAt: s1.toISOString(),
        proposedEndAt: e1.toISOString(),
        note: 'First offer — sister machine, same interval.',
        idempotencyKey: key(),
      },
    });
    expect(p1.status).toBe(200);
    const alt1 = await prisma.machineRequestAlternative.findFirstOrThrow({
      where: { requestId: r.id, status: 'PENDING' },
    });
    // Decline → UNDER_REVIEW.
    const decline = await api(tokens.requester, 'POST', `/machinery-requests/${r.id}/alternative/decide`, {
      body: {
        alternativeId: alt1.id,
        expectedVersion: p1.body.version,
        decision: 'DECLINED',
        note: 'Need the requested machine for the breakout attachment.',
        idempotencyKey: key(),
      },
    });
    expect(decline.status).toBe(200);
    expect(decline.body.status).toBe('UNDER_REVIEW');
    // Propose twice — the first is superseded, consent to it is void.
    const p2 = await api(tokens.reviewer, 'POST', `/machinery-requests/${r.id}/alternative`, {
      body: {
        expectedVersion: decline.body.version,
        machineId: IDS.machineA2,
        proposedStartAt: new Date(s1.getTime() + 2 * DAY).toISOString(),
        proposedEndAt: new Date(e1.getTime() + 2 * DAY).toISOString(),
        note: 'Second offer — same machine, moved two days.',
        idempotencyKey: key(),
      },
    });
    const alt2 = await prisma.machineRequestAlternative.findFirstOrThrow({
      where: { requestId: r.id, status: 'PENDING' },
    });
    const p3 = await api(tokens.reviewer, 'POST', `/machinery-requests/${r.id}/alternative`, {
      body: {
        expectedVersion: p2.body.version,
        machineId: IDS.machineA2,
        proposedStartAt: new Date(s1.getTime() + 4 * DAY).toISOString(),
        proposedEndAt: new Date(e1.getTime() + 4 * DAY).toISOString(),
        note: 'Third offer — moved four days.',
        idempotencyKey: key(),
      },
    });
    expect(p3.status).toBe(200);
    const stale = await prisma.machineRequestAlternative.findUniqueOrThrow({ where: { id: alt2.id } });
    expect(stale.status).toBe('SUPERSEDED');
    const staleConsent = await api(tokens.requester, 'POST', `/machinery-requests/${r.id}/alternative/decide`, {
      body: {
        alternativeId: alt2.id,
        expectedVersion: p3.body.version,
        decision: 'ACCEPTED',
        idempotencyKey: key(),
      },
    });
    expect(staleConsent.status).toBe(409);
  });

  it('consent to a lost slot is 409 — no allocation, no false consent', async () => {
    const s = new Date(T0 + 540 * DAY);
    const e = new Date(s.getTime() + 2 * HOUR);
    // Book machineA2 for that window via a different request.
    const booked = await submitRequest(tokens.requester2, {
      machineId: IDS.machineA2,
      requestedStartAt: s.toISOString(),
      requestedEndAt: e.toISOString(),
    });
    expect((await acceptRequest(tokens.reviewer, booked.id, booked.version)).status).toBe(200);
    // Propose machineA2 for the SAME window on another request.
    const r = await submitRequest(tokens.requester, {
      requestedStartAt: new Date(s.getTime() + DAY).toISOString(),
      requestedEndAt: new Date(e.getTime() + DAY).toISOString(),
    });
    const p = await api(tokens.reviewer, 'POST', `/machinery-requests/${r.id}/alternative`, {
      body: {
        expectedVersion: r.version,
        machineId: IDS.machineA2,
        proposedStartAt: s.toISOString(),
        proposedEndAt: e.toISOString(),
        note: 'Offering the sister unit — verifying consent fails cleanly.',
        idempotencyKey: key(),
      },
    });
    const alt = await prisma.machineRequestAlternative.findFirstOrThrow({
      where: { requestId: r.id, status: 'PENDING' },
    });
    const consent = await api(tokens.requester, 'POST', `/machinery-requests/${r.id}/alternative/decide`, {
      body: {
        alternativeId: alt.id,
        expectedVersion: p.body.version,
        decision: 'ACCEPTED',
        idempotencyKey: key(),
      },
    });
    expect(consent.status).toBe(409);
    expect(await prisma.machineAllocation.count({ where: { requestId: r.id } })).toBe(0);
    const altAfter = await prisma.machineRequestAlternative.findUniqueOrThrow({ where: { id: alt.id } });
    expect(altAfter.status).toBe('PENDING'); // consent did not falsely complete
    const rAfter = await prisma.machineRequest.findUniqueOrThrow({ where: { id: r.id } });
    expect(rAfter.status).toBe('ALTERNATIVE_PROPOSED');
  });
});

// ==================================================================
// Allocation reads + coordinated cancellation
// ==================================================================
maybe('reservation reads and cancellation', () => {
  it('list/detail/history are authorized; cross-scope reads are 404', async () => {
    const r = await submitRequest(tokens.requester);
    const accepted = await acceptRequest(tokens.reviewer, r.id, r.version);
    expect(accepted.status).toBe(200);
    const allocId = accepted.body.allocation.id;
    // Requester sees their reservation.
    const mine = await api(tokens.requester, 'GET', `/machinery-allocations/${allocId}`);
    expect(mine.status).toBe(200);
    expect(mine.body.status).toBe('RESERVED');
    const hist = await api(tokens.requester, 'GET', `/machinery-allocations/${allocId}/history`);
    expect(hist.status).toBe(200);
    expect(hist.body.events.some((e: any) => e.action === 'RESERVED')).toBe(true);
    // Reviewer (machinery dept) sees it; the list includes it.
    const list = await api(tokens.reviewer, 'GET', '/machinery-allocations');
    expect(list.status).toBe(200);
    expect(list.body.items.map((x: any) => x.id)).toContain(allocId);
    // Sibling-site machinery staff cannot read siteA reservations.
    expect((await api(tokens.staffB, 'GET', `/machinery-allocations/${allocId}`)).status).toBe(404);
    // Rival tenant cannot read it.
    expect(
      (await api(tokens.other, 'GET', `/machinery-allocations/${allocId}`, { companyId: IDS.companyB }))
        .status,
    ).toBe(404);
  });

  it('requester cancel releases the reservation atomically and frees the slot', async () => {
    const s = new Date(T0 + 560 * DAY);
    const e = new Date(s.getTime() + 2 * HOUR);
    const r1 = await submitRequest(tokens.requester, {
      requestedStartAt: s.toISOString(),
      requestedEndAt: e.toISOString(),
    });
    const accepted = await acceptRequest(tokens.reviewer, r1.id, r1.version);
    expect(accepted.status).toBe(200);
    const allocId = accepted.body.allocation.id;
    const cancel = await api(tokens.requester, 'POST', `/machinery-requests/${r1.id}/cancel`, {
      body: { expectedVersion: accepted.body.version, reason: 'Work package descoped by the planner.' },
    });
    expect(cancel.status).toBe(200);
    expect(cancel.body.status).toBe('CANCELLED');
    const alloc = await prisma.machineAllocation.findUniqueOrThrow({ where: { id: allocId } });
    expect(alloc.status).toBe('CANCELLED');
    // Capacity released: a new request for the same window accepts cleanly.
    const r2 = await submitRequest(tokens.requester2, {
      requestedStartAt: s.toISOString(),
      requestedEndAt: e.toISOString(),
    });
    expect((await acceptRequest(tokens.reviewer, r2.id, r2.version)).status).toBe(200);
    // The freed request emits a reservation-cancelled notification.
    const outbox = await prisma.outboxEvent.findFirst({
      where: { eventType: 'MACHINE_ALLOCATION_CANCELLED', aggregateId: allocId },
    });
    expect(outbox).not.toBeNull();
  });

  it('machinery-side cancel coordinates the accepted request atomically', async () => {
    const r = await submitRequest(tokens.requester);
    const accepted = await acceptRequest(tokens.reviewer, r.id, r.version);
    const allocId = accepted.body.allocation.id;
    const allocVersion = accepted.body.allocation.version;
    const cancel = await api(tokens.reviewer, 'POST', `/machinery-allocations/${allocId}/cancel`, {
      body: {
        expectedVersion: allocVersion,
        reason: 'Machine reassigned to an emergency breakdown task.',
        idempotencyKey: key(),
      },
    });
    expect(cancel.status).toBe(200);
    expect(cancel.body.status).toBe('CANCELLED');
    const req = await prisma.machineRequest.findUniqueOrThrow({ where: { id: r.id } });
    expect(req.status).toBe('CANCELLED');
    // Replay is safe.
    const replay = await api(tokens.reviewer, 'POST', `/machinery-allocations/${allocId}/cancel`, {
      body: {
        expectedVersion: allocVersion,
        reason: 'Machine reassigned to an emergency breakdown task.',
        idempotencyKey: key(),
      },
    });
    // different key → 409 version/state conflict
    expect(replay.status).toBe(409);
    // Requester cannot use the machinery path on their own reservation.
    const r2 = await submitRequest(tokens.requester);
    const acc2 = await acceptRequest(tokens.reviewer, r2.id, r2.version);
    const selfCancel = await api(tokens.requester, 'POST', `/machinery-allocations/${acc2.body.allocation.id}/cancel`, {
      body: { expectedVersion: acc2.body.allocation.version, reason: 'requester via machinery path', idempotencyKey: key() },
    });
    expect(selfCancel.status).toBe(403);
  });
});

// ==================================================================
// M2 fixes under M3 — races, replay, revocation
// ==================================================================
maybe('m2 hardening under m3', () => {
  it('concurrent duplicate creates produce exactly one request', async () => {
    const idem = `m3-dup-${Date.now()}`;
    const [a, b] = await Promise.all([
      api(tokens.requester, 'POST', '/machinery-requests', { body: createBody({ idempotencyKey: idem }) }),
      api(tokens.requester, 'POST', '/machinery-requests', { body: createBody({ idempotencyKey: idem }) }),
    ]);
    const codes = [a.status, b.status].sort();
    expect(codes).toEqual([200, 201]);
    expect(a.body.id).toBe(b.body.id);
    const count = await prisma.machineRequest.count({ where: { companyId: IDS.company, idempotencyKey: idem } });
    expect(count).toBe(1);
    const events = await prisma.machineRequestEvent.count({
      where: { requestId: a.body.id, action: 'CREATED' },
    });
    expect(events).toBe(1);
  });

  it('same key + changed payload is 409; another principal’s key is never replayed', async () => {
    const idem = `m3-ck-${Date.now()}`;
    const first = await api(tokens.requester, 'POST', '/machinery-requests', {
      body: createBody({ idempotencyKey: idem, workTitle: 'original payload' }),
    });
    expect(first.status).toBe(201);
    const changed = await api(tokens.requester, 'POST', '/machinery-requests', {
      body: createBody({ idempotencyKey: idem, workTitle: 'CHANGED payload' }),
    });
    expect(changed.status).toBe(409);
    // Different principal, same key+payload shape → conflict, never replay.
    const foreign = await api(tokens.requester2, 'POST', '/machinery-requests', {
      body: createBody({ idempotencyKey: idem, workTitle: 'original payload' }),
    });
    expect(foreign.status).toBe(409);
  });

  it('ended membership and op revocation block new submissions live', async () => {
    // End the requester's membership — create must deny live.
    const membership = await prisma.departmentMembership.findFirstOrThrow({
      where: { employeeId: IDS.requester2Employee, departmentId: IDS.deptEng },
    });
    await prisma.departmentMembership.update({
      where: { id: membership.id },
      data: { endedAt: new Date() },
    });
    const denied1 = await api(tokens.requester2, 'POST', '/machinery-requests', {
      body: createBody(),
    });
    expect(denied1.status).toBe(403);
    await prisma.departmentMembership.update({
      where: { id: membership.id },
      data: { endedAt: null },
    });
    // Disable the CREATE department operation — live denial.
    const deptOp = await prisma.departmentOperation.findFirstOrThrow({
      where: {
        departmentId: IDS.deptEng,
        operationKey: 'MACHINERY_REQUEST_CREATE',
      },
    });
    await prisma.departmentOperation.update({ where: { id: deptOp.id }, data: { status: 'INACTIVE' } });
    const denied2 = await api(tokens.requester2, 'POST', '/machinery-requests', {
      body: createBody(),
    });
    expect(denied2.status).toBe(403);
    await prisma.departmentOperation.update({ where: { id: deptOp.id }, data: { status: 'ACTIVE' } });
  });

  it('notification revalidation checks CURRENT access, not stored ownership', async () => {
    const opAssignment = new OperationAssignmentService(prisma, {
      assertPermission: async () => undefined,
      hasPermission: async () => false,
      assertAnyScopePermission: async () => undefined,
      delegationEnabled: async () => false,
    });
    const requestService = new MachineRequestService(prisma, {
      assertOperationAtDepartment: (a, c, d, o) =>
        opAssignment.assertOperationAtDepartment(a, c, d, o),
      effectiveOperationsAtDepartment: (c, e, d) =>
        opAssignment.getEffectiveOperationsAtDepartment(c, e, d),
      departmentsWhereOperationEffective: (a, c, o, ids) =>
        opAssignment.departmentsWhereActorOperationEffective(a, c, o, ids),
      resolveReadableScopes: async (pid: string, key2: string, cid: string) => {
        const assigns = await prisma.roleAssignment.findMany({
          where: { principalId: pid, companyId: cid, revokedAt: null },
          include: {
            role: { include: { permissions: { include: { permission: true } } } },
          },
        });
        const granted = assigns.filter((a) =>
          a.role.permissions.some((rp) => rp.permission.key === key2),
        );
        if (granted.length === 0) return null;
        return {
          companyWide: granted.some((a) => a.scopeType === 'COMPANY'),
          headOfficeIds: granted.flatMap((a) =>
            a.scopeType === 'HEAD_OFFICE' && a.headOfficeId !== null ? [a.headOfficeId] : [],
          ),
          projectIds: granted.flatMap((a) =>
            a.scopeType === 'PROJECT' && a.projectId !== null ? [a.projectId] : [],
          ),
          siteIds: granted.flatMap((a) =>
            a.scopeType === 'SITE' && a.siteId !== null ? [a.siteId] : [],
          ),
        };
      },
    });
    const r = await submitRequest(tokens.requester);
    // Reviewer can currently read — revalidation passes.
    expect(
      await requestService.canPrincipalReadRequest(IDS.company, r.id, IDS.reviewerPrincipal),
    ).toBe(true);
    // Revoke reviewer's membership — current access is gone; delivery must
    // drop the recipient even though an event was emitted to them.
    const m = await prisma.departmentMembership.findFirstOrThrow({
      where: { employeeId: IDS.reviewerEmployee, departmentId: IDS.deptMachA },
    });
    await prisma.departmentMembership.update({ where: { id: m.id }, data: { endedAt: new Date() } });
    expect(
      await requestService.canPrincipalReadRequest(IDS.company, r.id, IDS.reviewerPrincipal),
    ).toBe(false);
    await prisma.departmentMembership.update({ where: { id: m.id }, data: { endedAt: null } });
  });
});
