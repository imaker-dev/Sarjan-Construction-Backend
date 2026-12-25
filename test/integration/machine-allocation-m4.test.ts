/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-explicit-any -- Test-harness boundary: injected JSON responses flow through one typed-any Res body; every behavioral assertion in this suite proves the exact response shape it reads. Per-site casting would add noise without verifying anything. Src modules remain fully strict. */
/**
 * Machine Booking M4 — allocation operational lifecycle (custody). HTTP
 * acceptance suite against disposable Postgres+Redis (buildApp + real login
 * JWTs).
 *
 * Covers the M4 contract: RESERVED → handover → start → work-finish →
 * return submission → authorized return confirmation (custody stays open
 * until confirmation); return without starting; REQUIRED_UNASSIGNED and
 * competency gating; live readiness at handover/start; custody constraints
 * vs the next booking; operator assign/reassign/end with history;
 * extension proposals and decisions; pre-handover rescheduling; early
 * release and no-show; per-command replay and changed-payload conflicts;
 * cross-company/sibling-site denial; and M1 availability reflecting the
 * actual lifecycle truth (LATE_RETURN, AWAITING_RETURN_CONFIRM,
 * custody-flagging, unknown expected release).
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
import { approveApplicability } from './helpers/competency-applicability.js';
import { resolveTestDbUrl } from './test-db-url.js';
import { resolveTestRedisUrl } from './test-redis-url.js';

const PASSWORD = 'M4Pass123!';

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
  deptStores: '',
  category: '',
  machineA: '',
  machineA2: '',
  machineB: '',
  requesterPrincipal: '',
  requesterEmployee: '',
  requester2Employee: '',
  reviewerPrincipal: '',
  reviewerEmployee: '',
  reviewer2Employee: '',
  reviewer2Principal: '',
  dualPrincipal: '',
  dualEmployee: '',
  storesEmployee: '',
  operatorPrincipal: '',
  operatorEmployee: '',
  operator2Employee: '',
  unqualifiedEmployee: '',
};

const tokens = {
  requester: '',
  requester2: '',
  reviewer: '',
  reviewer2: '',
  staffB: '',
  dual: '',
  stores: '',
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
async function makeMachine(siteId: string, deptId: string, overrides: Record<string, unknown> = {}) {
  machineSeq += 1;
  return prisma.machine.create({
    data: {
      companyId: IDS.company,
      code: `M4-M${machineSeq}`,
      departmentId: deptId,
      siteId,
      projectId: IDS.projectA,
      categoryId: IDS.category,
      categoryRevision: 1,
      ownershipType: 'COMPANY_OWNED',
      name: `M4 Fixture ${machineSeq}`,
      status: 'REGISTERED',
      registerState: 'ACTIVE_ENTRY',
      capacityValue: 20,
      capacityUnit: 'TON',
      idempotencyKey: `m4-m${machineSeq}-${Date.now()}`,
      idempotencyFingerprint: `fp-${machineSeq}`,
      ...overrides,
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
      idempotencyKey: `m4-task-${machineId}`,
    },
  });
  await prisma.machineHealthReport.create({
    data: {
      companyId: IDS.company,
      code: `M4-HR-${machineId.slice(0, 8)}`,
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
let requestSeq = 0;
const key = () => `m4-k-${Math.random().toString(36).slice(2, 12)}`;

/** Custody tests need windows that include NOW — the handover timing policy
 *  blocks handover before the buffered start. Each request still takes a
 *  unique slot so no accidental overlap. */
function liveBody(overrides: Record<string, unknown> = {}) {
  requestSeq += 1;
  const start = new Date(Date.now() - HOUR + requestSeq * 60_000);
  return {
    siteId: IDS.siteA,
    requestingDepartmentId: IDS.deptEng,
    selectionMode: 'MACHINE',
    machineId: IDS.machineA,
    workTitle: 'Lift precast panels',
    purpose: 'LIFTING',
    requestedStartAt: start.toISOString(),
    requestedEndAt: new Date(start.getTime() + 8 * HOUR).toISOString(),
    operatorRequired: false,
    priority: 'NORMAL',
    idempotencyKey: `m4-${Math.random().toString(36).slice(2, 14)}`,
    ...overrides,
  };
}

/** Draft → submit → accept on an explicit machine. */
async function acceptedOn(
  machineId: string,
  overrides: Record<string, unknown> = {},
  requesterToken: string = tokens.requester,
): Promise<any> {
  const { accept, ...rest } = overrides;
  const created = await api(requesterToken, 'POST', '/machinery-requests', {
    body: liveBody({ ...rest, machineId }),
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
  return accepted.body;
}

/** Default: every booking gets its own READY machine — live windows always
 *  include NOW (handover needs it), so bookings can never share a machine
 *  unless a test sets that up deliberately via acceptedOn(). */
async function acceptedAllocation(
  overrides: Record<string, unknown> = {},
  requesterToken: string = tokens.requester,
): Promise<any> {
  let machineId = overrides.machineId as string | undefined;
  if (machineId === undefined) {
    const m = await makeMachine(IDS.siteA, IDS.deptMachA);
    await markReady(m.id, IDS.deptMachA, IDS.siteA);
    machineId = m.id;
  }
  return acceptedOn(machineId, overrides, requesterToken);
}

/** Push an allocation's planned window into the past — simulates the
 *  interval ending while custody may still be open. The end lands far
 *  enough back that a fresh live window never overlaps it. */
async function expireWindow(id: string): Promise<void> {
  await prisma.machineAllocation.update({
    where: { id },
    data: {
      reservedStartAt: new Date(Date.now() - 10 * HOUR),
      effectiveStartAt: new Date(Date.now() - 10 * HOUR),
      reservedEndAt: new Date(Date.now() - 2 * HOUR),
      effectiveEndAt: new Date(Date.now() - 2 * HOUR),
    },
  });
}

function alloc(token: string, method: 'POST', action: string, id: string, body: Record<string, unknown>) {
  return api(token, method, `/machinery-allocations/${id}/${action}`, { body });
}

async function handover(id: string, version: number, extra: Record<string, unknown> = {}) {
  return alloc(tokens.reviewer, 'POST', 'handover', id, {
    expectedVersion: version,
    idempotencyKey: key(),
    ...extra,
  });
}
async function start(id: string, version: number, extra: Record<string, unknown> = {}, token = tokens.requester) {
  return alloc(token, 'POST', 'start', id, {
    expectedVersion: version,
    idempotencyKey: key(),
    ...extra,
  });
}
async function finish(id: string, version: number, extra: Record<string, unknown> = {}, token = tokens.requester) {
  return alloc(token, 'POST', 'work-finish', id, {
    expectedVersion: version,
    idempotencyKey: key(),
    ...extra,
  });
}
async function submitReturn(id: string, version: number, extra: Record<string, unknown> = {}, token = tokens.requester) {
  return alloc(token, 'POST', 'return', id, {
    expectedVersion: version,
    idempotencyKey: key(),
    ...extra,
  });
}
async function confirmReturn(id: string, version: number, extra: Record<string, unknown> = {}, token = tokens.reviewer) {
  return alloc(token, 'POST', 'return-confirm', id, {
    expectedVersion: version,
    idempotencyKey: key(),
    ...extra,
  });
}

/** Availability list row for one machine. */
async function availabilityOf(machineId: string): Promise<any> {
  const res = await api(tokens.reviewer, 'GET', `/machines/availability?siteId=${IDS.siteA}&machineId=${machineId}&limit=10`);
  const items = res.body?.items ?? res.body;
  return (Array.isArray(items) ? items : []).find((i: any) => i.machine?.id === machineId) ?? null;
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
      JWT_SECRET: 'm4-http-secret-m4-http-secret-m4-http-secret-42',
      NOTIFICATIONS_WORKER: 'off',
      APP_BASE_URL: 'http://localhost:3000',
      CLAIM_URL_ORIGINS: 'http://localhost:3000',
    },
  });
  await app.redis.connect();

  // ---- tenant graph ----
  const company = await prisma.company.create({ data: { code: 'M4-C', name: 'M4 Co' } });
  IDS.company = company.id;
  const companyB = await prisma.company.create({ data: { code: 'M4-X', name: 'Rival' } });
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

  for (const [siteId, code, cat] of [
    [siteA.id, 'MCH-A', 'MACHINERY'],
    [siteB.id, 'MCH-B', 'MACHINERY'],
    [siteA.id, 'ENG-A', 'SITE_ENGINEERING'],
    [siteA.id, 'STO-A', 'STORE'],
  ] as const) {
    const dept = await prisma.department.create({
      data: { companyId: company.id, scopeType: 'SITE', siteId, code, name: code, status: 'ACTIVE', category: cat },
    });
    if (cat === 'MACHINERY') {
      await prisma.departmentOperation.createMany({
        data: MACHINERY_OPERATION_BUNDLE_CURRENT.map((operationKey) => ({
          companyId: company.id, departmentId: dept.id, operationKey,
        })),
      });
      if (code === 'MCH-A') IDS.deptMachA = dept.id; else IDS.deptMachB = dept.id;
    } else if (code === 'ENG-A') {
      IDS.deptEng = dept.id;
    } else {
      IDS.deptStores = dept.id;
    }
  }

  // Requester-side custody operations enabled at ENG-A — a responsible
  // engineer may record start/finish/return-submission/extension requests.
  // STO-A deliberately gets NONE of them (op-denial fixture).
  await prisma.departmentOperation.createMany({
    data: [
      'MACHINERY_OPERATION_START',
      'MACHINERY_OPERATION_PROGRESS_RECORD',
      'MACHINERY_OPERATION_CLOSE',
      'MACHINERY_OPERATION_EXTENSION_REQUEST',
      'MACHINERY_ALLOCATION_VIEW',
      'MACHINERY_SCHEDULE_VIEW',
    ].map((operationKey) => ({
      companyId: company.id, departmentId: IDS.deptEng, operationKey,
    })),
  });

  // ---- people ----
  const requesterRole = await makeRole(company.id, 'MACHINERY_REQUESTER');
  const staffRole = await makeRole(company.id, 'MACHINERY_STAFF');
  const empRole = await makeRole(company.id, 'EMPLOYEE');

  const reqPid = await makePrincipal('m4-req@test.local');
  IDS.requesterPrincipal = reqPid;
  await assignRole(reqPid, requesterRole, company.id, { scopeType: 'SITE', siteId: siteA.id, grantedVia: 'PLACEMENT' });
  IDS.requesterEmployee = await makeEmployee(company.id, reqPid, 'M4-REQ');
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: IDS.requesterEmployee, departmentId: IDS.deptEng, isPrimary: true },
  });
  tokens.requester = await login('m4-req@test.local');

  const req2Pid = await makePrincipal('m4-req2@test.local');
  await assignRole(req2Pid, requesterRole, company.id, { scopeType: 'SITE', siteId: siteA.id, grantedVia: 'PLACEMENT' });
  IDS.requester2Employee = await makeEmployee(company.id, req2Pid, 'M4-REQ2');
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: IDS.requester2Employee, departmentId: IDS.deptEng, isPrimary: true },
  });
  tokens.requester2 = await login('m4-req2@test.local');

  const revPid = await makePrincipal('m4-rev@test.local');
  IDS.reviewerPrincipal = revPid;
  await assignRole(revPid, staffRole, company.id, { scopeType: 'SITE', siteId: siteA.id });
  IDS.reviewerEmployee = await makeEmployee(company.id, revPid, 'M4-REV');
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: IDS.reviewerEmployee, departmentId: IDS.deptMachA, isPrimary: true },
  });
  tokens.reviewer = await login('m4-rev@test.local');

  const rev2Pid = await makePrincipal('m4-rev2@test.local');
  IDS.reviewer2Principal = rev2Pid;
  await assignRole(rev2Pid, staffRole, company.id, { scopeType: 'SITE', siteId: siteA.id });
  IDS.reviewer2Employee = await makeEmployee(company.id, rev2Pid, 'M4-REV2');
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: IDS.reviewer2Employee, departmentId: IDS.deptMachA, isPrimary: false },
  });
  tokens.reviewer2 = await login('m4-rev2@test.local');

  const bPid = await makePrincipal('m4-staffb@test.local');
  await assignRole(bPid, staffRole, company.id, { scopeType: 'SITE', siteId: siteB.id });
  const bEmp = await makeEmployee(company.id, bPid, 'M4-STAFFB');
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: bEmp, departmentId: IDS.deptMachB, isPrimary: true },
  });
  tokens.staffB = await login('m4-staffb@test.local');

  const dualPid = await makePrincipal('m4-dual@test.local');
  IDS.dualPrincipal = dualPid;
  await assignRole(dualPid, requesterRole, company.id, { scopeType: 'SITE', siteId: siteA.id, grantedVia: 'PLACEMENT' });
  await assignRole(dualPid, staffRole, company.id, { scopeType: 'SITE', siteId: siteA.id });
  IDS.dualEmployee = await makeEmployee(company.id, dualPid, 'M4-DUAL');
  await prisma.departmentMembership.createMany({
    data: [
      { companyId: company.id, employeeId: IDS.dualEmployee, departmentId: IDS.deptEng, isPrimary: true },
      { companyId: company.id, employeeId: IDS.dualEmployee, departmentId: IDS.deptMachA, isPrimary: false },
    ],
  });
  tokens.dual = await login('m4-dual@test.local');

  // Stores member — requester access but NO custody operations.
  const stoPid = await makePrincipal('m4-sto@test.local');
  await assignRole(stoPid, requesterRole, company.id, { scopeType: 'SITE', siteId: siteA.id, grantedVia: 'PLACEMENT' });
  IDS.storesEmployee = await makeEmployee(company.id, stoPid, 'M4-STO');
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: IDS.storesEmployee, departmentId: IDS.deptStores, isPrimary: true },
  });
  tokens.stores = await login('m4-sto@test.local');

  // Operators — qualified OPERATOR competency vs unqualified.
  const opPid = await makePrincipal('m4-op@test.local');
  IDS.operatorPrincipal = opPid;
  await assignRole(opPid, empRole, company.id, { scopeType: 'COMPANY' });
  IDS.operatorEmployee = await makeEmployee(company.id, opPid, 'M4-OP');
  const op2Pid = await makePrincipal('m4-op2@test.local');
  await assignRole(op2Pid, empRole, company.id, { scopeType: 'COMPANY' });
  IDS.operator2Employee = await makeEmployee(company.id, op2Pid, 'M4-OP2');
  const unqPid = await makePrincipal('m4-unq@test.local');
  await assignRole(unqPid, empRole, company.id, { scopeType: 'COMPANY' });
  IDS.unqualifiedEmployee = await makeEmployee(company.id, unqPid, 'M4-UNQ');

  // Verified backing documents + APPROVED OPERATOR applicability for op1/op2.
  for (const empId of [IDS.operatorEmployee, IDS.operator2Employee]) {
    const doc = await prisma.document.create({
      data: {
        companyId: company.id,
        storageKey: `m4-opdoc-${empId}`,
        originalFileName: 'qualification.pdf',
        status: 'AVAILABLE',
        scopeType: 'COMPANY',
        uploadedByPrincipalId: reqPid,
      },
    });
    const empDoc = await prisma.employeeDocument.create({
      data: {
        companyId: company.id,
        employeeId: empId,
        documentId: doc.id,
        documentType: 'TRADE_CERTIFICATE' as never,
        title: 'Operator qualification',
        verificationStatus: 'VERIFIED' as never,
        verifiedByPrincipalId: reqPid,
        verifiedAt: new Date(),
        expiryDate: new Date(Date.now() + 365 * DAY),
      },
    });
    await approveApplicability(prisma, {
      companyId: company.id,
      employeeId: empId,
      competency: 'OPERATOR',
      employeeDocumentId: empDoc.id,
      submittedByPrincipalId: opPid,
      reviewedByPrincipalId: revPid,
    });
  }

  // Rival tenant.
  const xPid = await makePrincipal('m4-x@test.local');
  const xRole = await makeRole(companyB.id, 'COMPANY_OWNER');
  await assignRole(xPid, xRole, companyB.id, { scopeType: 'COMPANY' });
  await makeEmployee(companyB.id, xPid, 'M4-X-1');
  tokens.other = await login('m4-x@test.local');

  await reconcileRequesterDepartmentOps(prisma);

  IDS.machineA = (await makeMachine(siteA.id, IDS.deptMachA)).id;
  IDS.machineA2 = (await makeMachine(siteA.id, IDS.deptMachA)).id;
  IDS.machineB = (await makeMachine(siteB.id, IDS.deptMachB)).id;
  await markReady(IDS.machineA, IDS.deptMachA, siteA.id);
  await markReady(IDS.machineA2, IDS.deptMachA, siteA.id);
  await markReady(IDS.machineB, IDS.deptMachB, siteB.id);
});

afterAll(async () => {
  try {
    await prisma.company.deleteMany({ where: { code: { in: ['M4-C', 'M4-X'] } } });
  } catch {
    // best-effort cleanup — the disposable DB is recreated per suite run
  }
  await app.close();
  await prisma.$disconnect();
  await pool.end();
});

// ==================================================================
// Custody lifecycle — the full journey
// ==================================================================
maybe('custody lifecycle', () => {
  it('reserve → handover → start → finish → return → confirm releases custody', async () => {
    const accepted = await acceptedAllocation();
    const alloc0 = accepted.allocation;
    expect(alloc0.status).toBe('RESERVED');

    // 1) Handover — custody established (server time).
    const h = await handover(alloc0.id, alloc0.version, {
      handoverToEmployeeId: IDS.requesterEmployee,
      notes: 'Keys handed over at gate 2.',
      conditionObservations: 'Clean, no visible damage.',
      location: { zone: 'Yard A', landmark: 'Gate 2' },
    });
    expect(h.status).toBe(200);
    expect(h.body.status).toBe('HANDED_OVER');
    expect(h.body.handoverAt).not.toBeNull();
    expect(h.body.handoverToEmployeeId).toBe(IDS.requesterEmployee);
    expect(h.body.custodyOpen).toBe(true);
    let v = h.body.version;

    // 2) Actual start — explicit, never inferred.
    const s = await start(alloc0.id, v);
    expect(s.status).toBe(200);
    expect(s.body.status).toBe('IN_USE');
    expect(s.body.workStartedAt).not.toBeNull();
    v = s.body.version;

    // 3) Work finish — ends recorded work, NOT custody.
    const f = await finish(alloc0.id, v, {
      description: 'Panels set on level 2.',
      workQuantity: 12,
      workQuantityUnit: 'panels',
    });
    expect(f.status).toBe(200);
    expect(f.body.status).toBe('IN_USE');
    expect(f.body.workFinishedAt).not.toBeNull();
    expect(f.body.custodyOpen).toBe(true);
    expect(f.body.workFinishedPendingReturn).toBe(true);
    v = f.body.version;

    // 4) Return submission — custody remains open.
    const rs = await submitReturn(alloc0.id, v, {
      conditionObservations: 'Returned clean, bucket intact.',
      returnLocation: { zone: 'Yard A' },
    });
    expect(rs.status).toBe(200);
    expect(rs.body.returnedAt).not.toBeNull();
    expect(rs.body.status).toBe('IN_USE'); // custody still open
    expect(rs.body.returnPendingConfirmation).toBe(true);
    v = rs.body.version;

    // 5) Authorized return confirmation — custody released.
    const rc = await confirmReturn(alloc0.id, v);
    expect(rc.status).toBe(200);
    expect(rc.body.status).toBe('COMPLETED');
    expect(rc.body.returnConfirmedAt).not.toBeNull();
    expect(rc.body.actualReleaseAt).not.toBeNull();
    expect(rc.body.custodyOpen).toBe(false);

    // The whole journey is on the event stream, in order.
    const hist = await api(tokens.reviewer, 'GET', `/machinery-allocations/${alloc0.id}/history`);
    expect(hist.status).toBe(200);
    const actions = hist.body.events.map((e: any) => e.action);
    expect(actions).toEqual(
      expect.arrayContaining(['RESERVED', 'HANDOVER', 'WORK_STARTED', 'WORK_FINISHED', 'RETURN_SUBMITTED', 'RETURN_CONFIRMED']),
    );
    // Server recording times on events; reported times on the row — distinct.
    const handoverEvent = hist.body.events.find((e: any) => e.action === 'HANDOVER');
    expect(handoverEvent.payload.handoverToEmployeeId).toBe(IDS.requesterEmployee);
    expect(handoverEvent.payload.location.zone).toBe('Yard A');

    // Outbox notifications emitted for each lifecycle step.
    for (const t of [
      'MACHINE_ALLOCATION_HANDED_OVER',
      'MACHINE_ALLOCATION_WORK_STARTED',
      'MACHINE_ALLOCATION_WORK_FINISHED',
      'MACHINE_ALLOCATION_RETURN_SUBMITTED',
      'MACHINE_ALLOCATION_RETURN_CONFIRMED',
    ]) {
      const row = await prisma.outboxEvent.findFirst({
        where: { eventType: t, aggregateId: alloc0.id },
      });
      expect(row, `missing outbox ${t}`).not.toBeNull();
    }
  });

  it('return without starting is first-class', async () => {
    const accepted = await acceptedAllocation();
    const a = accepted.allocation;
    const h = await handover(a.id, a.version);
    expect(h.status).toBe(200);
    const rs = await submitReturn(a.id, h.body.version);
    expect(rs.status).toBe(200);
    const rc = await confirmReturn(a.id, rs.body.version);
    expect(rc.status).toBe(200);
    expect(rc.body.status).toBe('COMPLETED');
    expect(rc.body.workStartedAt).toBeNull();
  });

  it('finish and return-submission do NOT release custody — next handover is blocked', async () => {
    const accepted = await acceptedAllocation();
    const a = accepted.allocation;
    const h = await handover(a.id, a.version);
    expect(h.status).toBe(200);
    const s = await start(a.id, h.body.version);
    expect(s.status).toBe(200);
    const f = await finish(a.id, s.body.version);
    expect(f.status).toBe(200);
    const rs = await submitReturn(a.id, f.body.version);
    expect(rs.status).toBe(200);
    expect(rs.body.status).toBe('IN_USE'); // custody still open

    // A second allocation on the same machine can't hand over while custody
    // is open — even though the planned window began and work is finished.
    // The first reservation's planned window is pushed into the past so the
    // new booking can coexist; custody is the blocker, not the schedule.
    await expireWindow(a.id);
    const accepted2 = await acceptedOn(a.machineId, {}, tokens.requester2);
    const h2 = await handover(accepted2.allocation.id, accepted2.allocation.version);
    expect(h2.status).toBe(409);
    expect(h2.body.error?.code ?? h2.body.code).toBe('PREVIOUS_ALLOCATION_IN_CUSTODY');

    // Only confirmation frees the machine.
    const rc = await confirmReturn(a.id, rs.body.version);
    expect(rc.status).toBe(200);
    const h2b = await handover(accepted2.allocation.id, accepted2.allocation.version);
    expect(h2b.status).toBe(200);
  });

  it('post-handover cancellation is impossible — custody must be returned', async () => {
    const accepted = await acceptedAllocation();
    const a = accepted.allocation;
    const h = await handover(a.id, a.version);
    expect(h.status).toBe(200);
    const c = await alloc(tokens.reviewer, 'POST', 'cancel', a.id, {
      expectedVersion: h.body.version,
      reason: 'trying to cancel while handed over',
      idempotencyKey: key(),
    });
    expect(c.status).toBe(409);
    expect(c.body.error?.code ?? c.body.code).toBe('ALLOCATION_IN_CUSTODY');
    // Requester-side cancel is also blocked while custody is open.
    const rc = await api(tokens.requester, 'POST', `/machinery-requests/${accepted.id}/cancel`, {
      body: { expectedVersion: accepted.version, reason: 'cancel while in custody' },
    });
    expect(rc.status).toBe(409);
  });

  it('overdue custody is LATE_RETURN on availability and still blocks the next handover', async () => {
    const accepted = await acceptedAllocation();
    const a = accepted.allocation;
    const h = await handover(a.id, a.version);
    expect(h.status).toBe(200);
    // Simulate the planned window closing while custody remains open.
    await expireWindow(a.id);
    const row = await availabilityOf(a.machineId);
    expect(row).not.toBeNull();
    expect(row.availabilityNow).toBe('LATE_RETURN');
    // Unknown expected release stays unknown — never advertised as free.
    const detail = await api(tokens.reviewer, 'GET', `/machinery-allocations/${a.id}`);
    expect(detail.body.expectedReleaseAt).toBeNull();
    expect(detail.body.overdue).toBe(true);

    const accepted2 = await acceptedOn(a.machineId, {}, tokens.requester2);
    const h2 = await handover(accepted2.allocation.id, accepted2.allocation.version);
    expect(h2.status).toBe(409);
    expect(h2.body.error?.code ?? h2.body.code).toBe('PREVIOUS_ALLOCATION_IN_CUSTODY');
  });

  it('awaiting-return-confirmation is visible on availability', async () => {
    const accepted = await acceptedAllocation();
    const a = accepted.allocation;
    const h = await handover(a.id, a.version);
    const s = await start(a.id, h.body.version);
    const rs = await submitReturn(a.id, s.body.version);
    expect(rs.status).toBe(200);
    const row = await availabilityOf(a.machineId);
    expect(row.availabilityNow).toBe('AWAITING_RETURN_CONFIRM');
    expect(row.flags ?? []).toContain('AWAITING_RETURN_CONFIRMATION');
  });
});

// ==================================================================
// Handover/start gates
// ==================================================================
maybe('handover & start gates', () => {
  it('handover before the buffered window start is rejected', async () => {
    const future = await acceptedAllocation({
      requestedStartAt: new Date(Date.now() + 7 * DAY).toISOString(),
      requestedEndAt: new Date(Date.now() + 7 * DAY + 4 * HOUR).toISOString(),
    });
    const h = await handover(future.allocation.id, future.allocation.version);
    expect(h.status).toBe(422);
  });

  it('handover requires ARRIVAL_CONFIRM at the machinery dept and site scope', async () => {
    const accepted = await acceptedAllocation();
    const a = accepted.allocation;
    // Requester has no machinery dept grant.
    const denied = await alloc(tokens.requester, 'POST', 'handover', a.id, {
      expectedVersion: a.version, idempotencyKey: key(),
    });
    expect(denied.status).toBe(403);
    // Sibling-site machinery staff — no coverage of siteA.
    const sibling = await alloc(tokens.staffB, 'POST', 'handover', a.id, {
      expectedVersion: a.version, idempotencyKey: key(),
    });
    expect(sibling.status).toBe(403);
    // Cross-company — the row doesn't exist for the rival tenant.
    const cross = await alloc(tokens.other, 'POST', 'handover', a.id, {
      expectedVersion: a.version, idempotencyKey: key(),
    });
    expect([403, 404]).toContain(cross.status);
    // Legitimate machinery member succeeds.
    const ok = await handover(a.id, a.version);
    expect(ok.status).toBe(200);
  });

  it('REQUIRED_UNASSIGNED blocks handover until a qualified operator is assigned', async () => {
    const accepted = await acceptedAllocation({ operatorRequired: true });
    const a = accepted.allocation;
    expect(a.operatorState).toBe('REQUIRED_UNASSIGNED');
    expect(a.operatorPending).toBe(true);

    const h = await handover(a.id, a.version);
    expect(h.status).toBe(409);
    expect(h.body.error?.code ?? h.body.code).toBe('OPERATOR_REQUIRED_UNASSIGNED');

    // An unqualified employee cannot be assigned.
    const badAssign = await alloc(tokens.reviewer, 'POST', 'operator', a.id, {
      expectedVersion: a.version,
      action: 'ASSIGN',
      operatorEmployeeId: IDS.unqualifiedEmployee,
      idempotencyKey: key(),
    });
    expect(badAssign.status).toBe(409);
    expect(badAssign.body.error?.code ?? badAssign.body.code).toBe('OPERATOR_NOT_QUALIFIED');

    // Qualified operator assigns, then handover succeeds.
    const assign = await alloc(tokens.reviewer, 'POST', 'operator', a.id, {
      expectedVersion: a.version,
      action: 'ASSIGN',
      operatorEmployeeId: IDS.operatorEmployee,
      idempotencyKey: key(),
    });
    expect(assign.status).toBe(200);
    expect(assign.body.operatorState).toBe('ASSIGNED');
    const h2 = await handover(a.id, assign.body.version);
    expect(h2.status).toBe(200);
    // Release custody — the operator must be free for later tests.
    const rs = await submitReturn(a.id, h2.body.version);
    const rc = await confirmReturn(a.id, rs.body.version);
    expect(rc.status).toBe(200);
  });

  it('start is explicit and re-gates readiness — a safety hold blocks it', async () => {
    const accepted = await acceptedAllocation();
    const a = accepted.allocation;
    const h = await handover(a.id, a.version);
    expect(h.status).toBe(200);
    // Hold lands after handover — start must re-evaluate live.
    const hold = await prisma.machineSafetyHold.create({
      data: {
        companyId: IDS.company,
        machineId: a.machineId,
        siteId: IDS.siteA,
        projectId: IDS.projectA,
        source: 'MANUAL',
        reason: 'Track frame crack found during custody.',
        appliedByPrincipalId: IDS.reviewerPrincipal,
        appliedAt: new Date(),
        status: 'ACTIVE',
      },
    });
    const s = await start(a.id, h.body.version);
    expect(s.status).toBe(409);
    expect(s.body.error?.code ?? s.body.code).toBe('MACHINE_NOT_READY');
    // No partial transition.
    const row = await prisma.machineAllocation.findFirstOrThrow({ where: { id: a.id } });
    expect(row.status).toBe('HANDED_OVER');
    expect(row.workStartedAt).toBeNull();
    await prisma.machineSafetyHold.update({
      where: { id: hold.id },
      data: { status: 'RELEASED', releasedAt: new Date(), releaseReason: 'repaired' },
    });
    const s2 = await start(a.id, h.body.version);
    expect(s2.status).toBe(200);
    expect(s2.body.workStartedAt).not.toBeNull();
  });

  it('requester-side actions need the op at an involved dept — stores member is denied', async () => {
    const accepted = await acceptedAllocation();
    const a = accepted.allocation;
    const h = await handover(a.id, a.version);
    expect(h.status).toBe(200);
    const denied = await start(a.id, h.body.version, {}, tokens.stores);
    expect(denied.status).toBe(403);
  });
});

// ==================================================================
// Return — submission vs confirmation
// ==================================================================
maybe('return custody rules', () => {
  it('confirmation requires a submitted return and a distinct confirmer', async () => {
    const accepted = await acceptedAllocation();
    const a = accepted.allocation;
    const h = await handover(a.id, a.version);
    expect(h.status).toBe(200);

    // Nothing submitted yet.
    const early = await confirmReturn(a.id, h.body.version);
    expect(early.status).toBe(409);
    expect(early.body.error?.code ?? early.body.code).toBe('RETURN_NOT_SUBMITTED');

    // Requester submits the return (op at ENG-A).
    const rs = await submitReturn(a.id, h.body.version);
    expect(rs.status).toBe(200);

    // The submitter cannot confirm their own return — even with machinery
    // authority (dual fixture is a machinery member too; but here the
    // requester is not — so simulate submitter=reviewer path instead).
    const a2 = (await acceptedAllocation()).allocation;
    const h2 = await handover(a2.id, a2.version);
    const rs2 = await submitReturn(a2.id, h2.body.version, {}, tokens.reviewer);
    expect(rs2.status).toBe(200);
    const self = await confirmReturn(a2.id, rs2.body.version, {}, tokens.reviewer);
    expect(self.status).toBe(403);
    expect(self.body.error?.code ?? self.body.code).toBe('SELF_DECISION_DENIED');
    const other = await confirmReturn(a2.id, rs2.body.version, {}, tokens.reviewer2);
    expect(other.status).toBe(200);

    // A machinery confirmer closes the first allocation too.
    const rc = await confirmReturn(a.id, rs.body.version, {}, tokens.reviewer);
    expect(rc.status).toBe(200);
  });

  it('the requester cannot confirm through the machinery path', async () => {
    // dual is a machinery member AND the requester — op authority exists,
    // but self-decision is still denied.
    const accepted = await acceptedAllocation({}, tokens.dual);
    const a = accepted.allocation;
    const h = await handover(a.id, a.version);
    expect(h.status).toBe(200);
    const rs = await submitReturn(a.id, h.body.version, {}, tokens.dual);
    expect(rs.status).toBe(200);
    const self = await confirmReturn(a.id, rs.body.version, {}, tokens.dual);
    expect(self.status).toBe(403);
    const other = await confirmReturn(a.id, rs.body.version, {}, tokens.reviewer);
    expect(other.status).toBe(200);
  });

  it('a second submission is rejected; confirm is idempotent by command key', async () => {
    const accepted = await acceptedAllocation();
    const a = accepted.allocation;
    const h = await handover(a.id, a.version);
    const rs = await submitReturn(a.id, h.body.version);
    expect(rs.status).toBe(200);
    const again = await submitReturn(a.id, rs.body.version);
    expect(again.status).toBe(409);
    expect(again.body.error?.code ?? again.body.code).toBe('RETURN_ALREADY_SUBMITTED');

    const confirmKey = key();
    const rc = await confirmReturn(a.id, rs.body.version, { idempotencyKey: confirmKey });
    expect(rc.status).toBe(200);
    expect(rc.body.replayed).toBe(false);
    // Old-command retry AFTER later actions — same key replays the receipt.
    const replay = await confirmReturn(a.id, rc.body.version, { idempotencyKey: confirmKey });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);
    // A different key on the completed allocation is a real conflict.
    const fresh = await confirmReturn(a.id, rc.body.version, { idempotencyKey: key() });
    expect(fresh.status).toBe(409);
    // Changed payload under the same key conflicts.
    const changed = await confirmReturn(a.id, rc.body.version, {
      idempotencyKey: confirmKey,
      conditionObservations: 'different payload',
    });
    expect(changed.status).toBe(409);
    expect(changed.body.error?.code ?? changed.body.code).toBe('MACHINERY_IDEMPOTENCY_CONFLICT');
  });

  it('critical damage at return creates the defect + protective hold atomically', async () => {
    const accepted = await acceptedAllocation();
    const a = accepted.allocation;
    const h = await handover(a.id, a.version);
    const s = await start(a.id, h.body.version);
    const rs = await submitReturn(a.id, s.body.version, {
      damage: {
        severity: 'CRITICAL',
        description: 'Boom arm cracked at the pin joint.',
        itemKey: 'boom-arm',
        immediateAction: 'Machine grounded pending inspection.',
      },
      conditionObservations: 'Returned damaged.',
    });
    expect(rs.status).toBe(200);
    expect(rs.body.damageReportId).not.toBeNull();
    expect(rs.body.protectiveHoldCreated).toBe(true);
    const defect = await prisma.machineDamageReport.findFirstOrThrow({
      where: { id: rs.body.damageReportId },
    });
    expect(defect.severity).toBe('CRITICAL');
    const hold = await prisma.machineSafetyHold.findFirst({
      where: {
        machineId: a.machineId,
        damageReportId: defect.id,
        source: 'AUTOMATIC_CRITICAL_FINDING',
        status: 'ACTIVE',
      },
    });
    expect(hold).not.toBeNull();
    // The confirmation still completes custody — holds are independent.
    const rc = await confirmReturn(a.id, rs.body.version);
    expect(rc.status).toBe(200);
    // Availability now reflects the hold, not the finished booking.
    const row = await availabilityOf(a.machineId);
    expect(row.availabilityNow).toBe('SAFETY_HOLD');
    await prisma.machineSafetyHold.update({
      where: { id: hold === null ? '' : hold.id },
      data: { status: 'RELEASED', releasedAt: new Date(), releaseReason: 'fixture cleanup' },
    });
  });
});

// ==================================================================
// Operator lifecycle
// ==================================================================
maybe('operator assignment', () => {
  it('assign → reassign (with changeover) → end preserves history', async () => {
    const accepted = await acceptedAllocation({ operatorRequired: true });
    const a = accepted.allocation;
    const assign = await alloc(tokens.reviewer, 'POST', 'operator', a.id, {
      expectedVersion: a.version,
      action: 'ASSIGN',
      operatorEmployeeId: IDS.operatorEmployee,
      idempotencyKey: key(),
    });
    expect(assign.status).toBe(200);

    const h = await handover(a.id, assign.body.version);
    const s = await start(a.id, h.body.version);
    expect(s.status).toBe(200);

    // In-custody reassignment needs an explicit changeover.
    const noChangeover = await alloc(tokens.reviewer, 'POST', 'operator', a.id, {
      expectedVersion: s.body.version,
      action: 'REASSIGN',
      operatorEmployeeId: IDS.operator2Employee,
      idempotencyKey: key(),
    });
    expect(noChangeover.status).toBe(422);

    const reassign = await alloc(tokens.reviewer, 'POST', 'operator', a.id, {
      expectedVersion: s.body.version,
      action: 'REASSIGN',
      operatorEmployeeId: IDS.operator2Employee,
      effectiveAt: new Date().toISOString(),
      reason: 'Shift change at 18:00.',
      idempotencyKey: key(),
    });
    expect(reassign.status).toBe(200);
    expect(reassign.body.operatorEmployeeId).toBe(IDS.operator2Employee);

    // History keeps the attribution.
    const hist = await api(tokens.reviewer, 'GET', `/machinery-allocations/${a.id}/history`);
    const events = hist.body.events.map((e: any) => e.action);
    expect(events).toEqual(
      expect.arrayContaining(['OPERATOR_ASSIGNED', 'OPERATOR_REASSIGNED']),
    );
    const re = hist.body.events.find((e: any) => e.action === 'OPERATOR_REASSIGNED');
    expect(re.payload.previousOperatorEmployeeId).toBe(IDS.operatorEmployee);
    expect(re.payload.newOperatorEmployeeId).toBe(IDS.operator2Employee);

    // END of a REQUIRED operator while in custody is refused.
    const end = await alloc(tokens.reviewer, 'POST', 'operator', a.id, {
      expectedVersion: reassign.body.version,
      action: 'END',
      reason: 'trying to end required operator in custody',
      idempotencyKey: key(),
    });
    expect(end.status).toBe(409);
    expect(end.body.error?.code ?? end.body.code).toBe('OPERATOR_REQUIRED_IN_CUSTODY');

    // Custody field untouched by operator changes.
    const row = await prisma.machineAllocation.findFirstOrThrow({ where: { id: a.id } });
    expect(row.handoverToEmployeeId).not.toBeNull();
  });

  it('an operator in open custody elsewhere cannot be assigned here', async () => {
    const first = await acceptedAllocation({ operatorRequired: true });
    const a1 = first.allocation;
    await alloc(tokens.reviewer, 'POST', 'operator', a1.id, {
      expectedVersion: a1.version,
      action: 'ASSIGN',
      operatorEmployeeId: IDS.operatorEmployee,
      idempotencyKey: key(),
    });
    const a1v = (await api(tokens.reviewer, 'GET', `/machinery-allocations/${a1.id}`)).body.version;
    const h = await handover(a1.id, a1v);
    expect(h.status).toBe(200);

    // A second live reservation on machineA2 — overlapping NOW.
    const second = await acceptedAllocation({ machineId: IDS.machineA2 }, tokens.requester2);
    const a2 = second.allocation;
    const assign = await alloc(tokens.reviewer, 'POST', 'operator', a2.id, {
      expectedVersion: a2.version,
      action: 'ASSIGN',
      operatorEmployeeId: IDS.operatorEmployee,
      idempotencyKey: key(),
    });
    expect(assign.status).toBe(409);
    expect(assign.body.error?.code ?? assign.body.code).toBe('OPERATOR_IN_CUSTODY');
  });
});

// ==================================================================
// Extensions & rescheduling
// ==================================================================
maybe('extensions & rescheduling', () => {
  it('extension request → approve extends the range; reject leaves it intact', async () => {
    const accepted = await acceptedAllocation();
    const a = accepted.allocation;
    const newEnd = new Date(new Date(a.reservedEndAt).getTime() + 4 * HOUR);
    const req = await alloc(tokens.requester, 'POST', 'extension-request', a.id, {
      expectedVersion: a.version,
      requestedEndAt: newEnd.toISOString(),
      reason: 'Rain delay pushed the pour.',
      idempotencyKey: key(),
    });
    expect(req.status).toBe(200);
    expect(req.body.requestedEndAtExtension).toBe(newEnd.toISOString());

    // A second proposal while pending is rejected.
    const dup = await alloc(tokens.requester, 'POST', 'extension-request', a.id, {
      expectedVersion: req.body.version,
      requestedEndAt: new Date(newEnd.getTime() + HOUR).toISOString(),
      reason: 'More delay.',
      idempotencyKey: key(),
    });
    expect(dup.status).toBe(409);

    // Requester can't decide their own extension.
    const selfDecide = await alloc(tokens.dual === tokens.requester ? tokens.reviewer : tokens.requester, 'POST', 'extension-decide', a.id, {
      expectedVersion: req.body.version,
      decision: 'APPROVED',
      idempotencyKey: key(),
    });
    // requester holds no EXTENSION_APPROVE at machinery dept → 403
    expect(selfDecide.status).toBe(403);

    const approve = await alloc(tokens.reviewer, 'POST', 'extension-decide', a.id, {
      expectedVersion: req.body.version,
      decision: 'APPROVED',
      idempotencyKey: key(),
    });
    expect(approve.status).toBe(200);
    expect(approve.body.reservedEndAt).toBe(newEnd.toISOString());
    expect(approve.body.requestedEndAtExtension).toBeNull();

    // History records proposal + decision.
    const hist = await api(tokens.reviewer, 'GET', `/machinery-allocations/${a.id}/history`);
    const actions = hist.body.events.map((e: any) => e.action);
    expect(actions).toEqual(
      expect.arrayContaining(['EXTENSION_REQUESTED', 'EXTENSION_APPROVED']),
    );
  });

  it('proposer cannot decide their own extension; rejection preserves the range', async () => {
    const accepted = await acceptedAllocation();
    const a = accepted.allocation;
    const newEnd = new Date(new Date(a.reservedEndAt).getTime() + 2 * HOUR);
    // Reviewer proposes on behalf.
    const req = await alloc(tokens.reviewer, 'POST', 'extension-request', a.id, {
      expectedVersion: a.version,
      requestedEndAt: newEnd.toISOString(),
      reason: 'Customer asked for more time.',
      idempotencyKey: key(),
    });
    expect(req.status).toBe(200);
    const self = await alloc(tokens.reviewer, 'POST', 'extension-decide', a.id, {
      expectedVersion: req.body.version,
      decision: 'APPROVED',
      idempotencyKey: key(),
    });
    expect(self.status).toBe(403);

    const reject = await alloc(tokens.reviewer2, 'POST', 'extension-decide', a.id, {
      expectedVersion: req.body.version,
      decision: 'REJECTED',
      reason: 'Next booking needs the machine.',
      idempotencyKey: key(),
    });
    expect(reject.status).toBe(200);
    expect(reject.body.reservedEndAt).toBe(a.reservedEndAt);
    expect(reject.body.requestedEndAtExtension).toBeNull();

    // Deciding again → nothing pending.
    const again = await alloc(tokens.reviewer2, 'POST', 'extension-decide', a.id, {
      expectedVersion: reject.body.version,
      decision: 'APPROVED',
      idempotencyKey: key(),
    });
    expect(again.status).toBe(409);
    expect(again.body.error?.code ?? again.body.code).toBe('NO_EXTENSION_PENDING');
  });

  it('extension approval conflicting with the next booking rolls back cleanly', async () => {
    const first = await acceptedAllocation();
    const a1 = first.allocation;
    // Next booking directly after the first's effective end, same machine.
    const nextStart = new Date(new Date(a1.reservedEndAt).getTime() + HOUR);
    const second = await acceptedOn(a1.machineId, {
      requestedStartAt: nextStart.toISOString(),
      requestedEndAt: new Date(nextStart.getTime() + 2 * HOUR).toISOString(),
    }, tokens.requester2);

    // Extend a1 deep into a2's window.
    const newEnd = new Date(new Date(second.allocation.reservedStartAt).getTime() + 2 * HOUR);
    const req = await alloc(tokens.requester, 'POST', 'extension-request', a1.id, {
      expectedVersion: a1.version,
      requestedEndAt: newEnd.toISOString(),
      reason: 'Need more time.',
      idempotencyKey: key(),
    });
    expect(req.status).toBe(200);
    const decide = await alloc(tokens.reviewer, 'POST', 'extension-decide', a1.id, {
      expectedVersion: req.body.version,
      decision: 'APPROVED',
      idempotencyKey: key(),
    });
    expect(decide.status).toBe(409);
    expect(decide.body.error?.code ?? decide.body.code).toBe('MACHINE_SLOT_CONFLICT');
    // Nothing persisted — pending flag cleared? No: the proposal is still
    // recorded as an event; the pending field retains the proposal so a
    // later shorter approval can succeed.
    const row = await prisma.machineAllocation.findFirstOrThrow({ where: { id: a1.id } });
    expect(row.reservedEndAt.toISOString()).toBe(new Date(a1.reservedEndAt).toISOString());
  });

  it('reschedule is RESERVED-only, revalidates, and conflicts map to 409', async () => {
    const accepted = await acceptedAllocation();
    const a = accepted.allocation;
    const newStart = new Date(new Date(a.reservedStartAt).getTime() + 2 * DAY);
    const newEnd = new Date(new Date(a.reservedEndAt).getTime() + 2 * DAY);
    const res = await alloc(tokens.reviewer, 'POST', 'reschedule', a.id, {
      expectedVersion: a.version,
      newStartAt: newStart.toISOString(),
      newEndAt: newEnd.toISOString(),
      reason: 'Pour rescheduled by a week.',
      idempotencyKey: key(),
    });
    expect(res.status).toBe(200);
    expect(res.body.reservedStartAt).toBe(newStart.toISOString());
    // Original range preserved in the event.
    const hist = await api(tokens.reviewer, 'GET', `/machinery-allocations/${a.id}/history`);
    const ev = hist.body.events.find((e: any) => e.action === 'RESCHEDULED');
    expect(ev.payload.previousStartAt).toBe(a.reservedStartAt);

    // Reschedule into another booking's window → 409, row untouched.
    // a2 and a3 share a machine with non-overlapping windows; dragging a3
    // onto a2's slot must hit the exclusion constraint.
    const accepted2 = await acceptedAllocation({}, tokens.requester2);
    const a2 = accepted2.allocation;
    const a2End = new Date(a2.reservedEndAt).getTime();
    const other = await acceptedOn(a2.machineId, {
      requestedStartAt: new Date(a2End + 4 * HOUR).toISOString(),
      requestedEndAt: new Date(a2End + 6 * HOUR).toISOString(),
    });
    const a3 = other.allocation;
    const clash = await alloc(tokens.reviewer, 'POST', 'reschedule', a3.id, {
      expectedVersion: a3.version,
      newStartAt: a2.reservedStartAt,
      newEndAt: a2.reservedEndAt,
      reason: 'clash test reschedule of ten chars',
      idempotencyKey: key(),
    });
    expect(clash.status).toBe(409);
    expect(clash.body.error?.code ?? clash.body.code).toBe('MACHINE_SLOT_CONFLICT');
    const a3row = await prisma.machineAllocation.findFirstOrThrow({ where: { id: a3.id } });
    expect(a3row.reservedStartAt.toISOString()).toBe(new Date(a3.reservedStartAt).toISOString());

    // After handover there is no reschedule — returns govern. (a itself was
    // pushed two days out, so use a fresh live booking for this check.)
    const live = await acceptedAllocation();
    const h = await handover(live.allocation.id, live.allocation.version);
    expect(h.status).toBe(200);
    const late = await alloc(tokens.reviewer, 'POST', 'reschedule', live.allocation.id, {
      expectedVersion: h.body.version,
      newStartAt: new Date(Date.now() + DAY).toISOString(),
      newEndAt: new Date(Date.now() + DAY + HOUR).toISOString(),
      reason: 'post-handover reschedule attempt',
      idempotencyKey: key(),
    });
    expect(late.status).toBe(409);
  });
});

// ==================================================================
// Terminal pre-custody states + concurrency
// ==================================================================
maybe('release, no-show & concurrency', () => {
  it('release and no-show free the reservation and cancel the request', async () => {
    const a1 = (await acceptedAllocation()).allocation;
    const rel = await alloc(tokens.reviewer, 'POST', 'release', a1.id, {
      expectedVersion: a1.version,
      reason: 'Reassigned to a higher-priority breakdown.',
      idempotencyKey: key(),
    });
    expect(rel.status).toBe(200);
    expect(rel.body.status).toBe('RELEASED');
    expect(rel.body.actualReleaseAt).not.toBeNull();
    const req1 = await prisma.machineRequest.findFirstOrThrow({
      where: { id: (await prisma.machineAllocation.findFirstOrThrow({ where: { id: a1.id } })).requestId ?? '' },
    });
    expect(req1.status).toBe('CANCELLED');

    const a2 = (await acceptedAllocation()).allocation;
    const ns = await alloc(tokens.reviewer, 'POST', 'no-show', a2.id, {
      expectedVersion: a2.version,
      reason: 'Nobody collected the keys within the window.',
      idempotencyKey: key(),
    });
    expect(ns.status).toBe(200);
    expect(ns.body.status).toBe('NO_SHOW');
    const row2 = await prisma.machineAllocation.findFirstOrThrow({ where: { id: a2.id } });
    expect(row2.noShowAt).not.toBeNull();
    const req2 = await prisma.machineRequest.findFirstOrThrow({ where: { id: row2.requestId ?? '' } });
    expect(req2.status).toBe('CANCELLED');
  });

  it('two racing handovers produce exactly one winner', async () => {
    const accepted = await acceptedAllocation();
    const a = accepted.allocation;
    const [r1, r2] = await Promise.all([
      handover(a.id, a.version),
      handover(a.id, a.version),
    ]);
    const codes = [r1.status, r2.status].sort();
    expect(codes).toEqual([200, 409]);
    const row = await prisma.machineAllocation.findFirstOrThrow({ where: { id: a.id } });
    expect(row.status).toBe('HANDED_OVER');
    const events = await prisma.machineAllocationEvent.findMany({
      where: { allocationId: a.id, action: 'HANDOVER' },
    });
    expect(events).toHaveLength(1);
  });

  it('start-versus-cancel race — the committed side wins, nothing partial survives', async () => {
    const accepted = await acceptedAllocation();
    const a = accepted.allocation;
    const h = await handover(a.id, a.version);
    expect(h.status).toBe(200);
    const [s, c] = await Promise.all([
      start(a.id, h.body.version),
      alloc(tokens.reviewer, 'POST', 'cancel', a.id, {
        expectedVersion: h.body.version,
        reason: 'racing cancel against the start',
        idempotencyKey: key(),
      }),
    ]);
    expect(s.status).toBe(200);
    expect(c.status).toBe(409);
    const row = await prisma.machineAllocation.findFirstOrThrow({ where: { id: a.id } });
    expect(row.status).toBe('IN_USE');
  });

  it('return-confirm versus second confirm — exactly one winner', async () => {
    const accepted = await acceptedAllocation();
    const a = accepted.allocation;
    const h = await handover(a.id, a.version);
    const rs = await submitReturn(a.id, h.body.version);
    const [c1, c2] = await Promise.all([
      confirmReturn(a.id, rs.body.version, {}, tokens.reviewer),
      confirmReturn(a.id, rs.body.version, {}, tokens.reviewer2),
    ]);
    const codes = [c1.status, c2.status].sort();
    expect(codes).toEqual([200, 409]);
  });

  it('handover replay after later commands returns the committed receipt', async () => {
    const accepted = await acceptedAllocation();
    const a = accepted.allocation;
    const hk = key();
    const h = await handover(a.id, a.version, { idempotencyKey: hk });
    expect(h.status).toBe(200);
    const s = await start(a.id, h.body.version);
    expect(s.status).toBe(200);
    // Retry the handover command — the allocation moved on, but the
    // command is recognized by its durable receipt.
    const replay = await handover(a.id, s.body.version, { idempotencyKey: hk });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);
  });

  it('notification recipients are counterparties, scoped, and exclude the actor', async () => {
    const accepted = await acceptedAllocation();
    const a = accepted.allocation;
    await handover(a.id, a.version);
    const outbox = await prisma.outboxEvent.findFirstOrThrow({
      where: { eventType: 'MACHINE_ALLOCATION_HANDED_OVER', aggregateId: a.id },
    });
    const recipients = (outbox.payload as any).recipientPrincipalIds as string[];
    expect(recipients).toContain(IDS.requesterPrincipal);
    expect(recipients).not.toContain(IDS.reviewerPrincipal); // actor excluded
    // Safe payload — identifiers and navigation only.
    const summary = (outbox.payload as any).summary;
    expect(summary.workTitle).toBeUndefined();
  });
});
