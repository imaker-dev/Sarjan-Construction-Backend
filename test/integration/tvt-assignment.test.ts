/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-explicit-any -- Test-harness boundary: injected JSON responses flow through one typed-any Res body; every behavioral assertion in this suite proves the exact response shape it reads. Src modules remain fully strict. */
/**
 * TVT responsibility-assignment suite (HTTP + real DB on disposable
 * Postgres+Redis).
 *
 * Covers: PI/PD assignment at creation and via PUT, the full eligibility
 * rejection matrix (wrong site/company, non-Safety dept, inactive, no login,
 * suspended membership, missing operations), My TVT Tasks self-identity,
 * non-assignee operational denial, manual start + manual/QR marking inside
 * the window, server-time deadline rejection, reassignment preserving marks
 * and revoking the old assignee immediately, post-assignment eligibility
 * loss with PI attention notification, recurring-schedule default assignee
 * (copy, prospective edits, ineligible default → unassigned + attention),
 * stale-version concurrency, idempotent retries, oversight filters, and
 * the unchanged legacy unassigned gate.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import { passwordService } from '../../src/modules/identity/password.js';
import { TENANT_ROLE_TEMPLATES } from '../../src/modules/setup/role-templates.js';
import { localDateFor } from '../../src/common/zoned-time.js';
import { TvtService } from '../../src/modules/tvt/service.js';
import { PrismaTvtUnitOfWork } from '../../src/modules/tvt/repository.js';
import { OperationAssignmentService } from '../../src/modules/operation/assignment.js';
import { resolveTestDbUrl } from './test-db-url.js';
import { resolveTestRedisUrl } from './test-redis-url.js';

const PASSWORD = 'TAPass123!';
const DAY = 24 * 3600 * 1000;

const url = resolveTestDbUrl(process.env.TEST_DATABASE_URL);
const redisUrl = resolveTestRedisUrl(process.env.TEST_REDIS_URL);
const maybe = url === null || redisUrl === null ? describe.skip : describe;

let pool: pg.Pool;
let prisma: PrismaClient;
let app: FastifyInstance;
let tvtService: TvtService;

const IDS = {
  company: '',
  companyB: '',
  projectA: '',
  siteA: '',
  siteB: '',
  deptSafetyA: '',
  deptSafetyB: '',
  deptLimitedA: '',
  deptMachA: '',
  contractor: '',
  safetyA: '', // eligible assignee (SAFE-A member)
  safetyB: '', // site B safety member — wrong site for site-A sessions
  safetyAll: '', // second eligible assignee at site A
  noOps: '', // SAFE-C member: safety dept but no conduct/attend ops
  machA: '', // machinery dept member — non-Safety category
  inactiveEmp: '', // SAFE-A member, employee INACTIVE
  noLogin: '', // SAFE-A member, no principal
  suspended: '', // SAFE-A member with future suspendUntil
  xEmp: '', // employee in the rival company
  lab1: '',
  lab2: '',
  piPrincipal: '',
  safetyAPrincipal: '',
  safetyAllPrincipal: '',
};

const tokens = { pi: '', safetyA: '', safetyAll: '', machA: '', plain: '' };

const TVT_OPS = [
  'SAFETY_TVT_SESSION_VIEW',
  'SAFETY_TVT_SESSION_MANAGE',
  'SAFETY_TVT_SESSION_CONDUCT',
  'SAFETY_TVT_ATTENDANCE_RECORD',
];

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
  const role = await prisma.role.create({ data: { companyId, key, name: key, isSystem: true } });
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

function requireRow<T>(row: T | null, label: string): T {
  if (row === null) throw new Error(`expected ${label} row`);
  return row;
}

async function makeEmployee(
  companyId: string,
  principalId: string | null,
  code: string,
  status: 'ACTIVE' | 'INACTIVE' = 'ACTIVE',
): Promise<string> {
  const emp = await prisma.employee.create({
    data: { companyId, principalId, employeeCode: code, displayName: code, status },
  });
  return emp.id;
}

async function addMember(employeeId: string, departmentId: string, suspendUntil?: Date) {
  await prisma.departmentMembership.create({
    data: {
      companyId: IDS.company,
      employeeId,
      departmentId,
      isPrimary: true,
      suspendUntil: suspendUntil ?? null,
      ...(suspendUntil !== undefined ? { endReason: 'SUSPENDED' as const } : {}),
    },
  });
}

let seq = 0;
/** Create a session via HTTP as PI. Window defaults to all of today (site tz). */
async function makeSession(over: {
  siteId?: string;
  responsibleEmployeeId?: string;
  startMode?: 'AUTOMATIC' | 'MANUAL';
  attendanceMethod?: 'QR' | 'MANUAL' | 'BOTH';
  employeeIds?: string[];
}): Promise<Res> {
  seq += 1;
  const today = localDateFor(new Date(), 'Asia/Kolkata');
  return api(tokens.pi, 'POST', '/tvt/sessions', {
    body: {
      siteId: over.siteId ?? IDS.siteA,
      title: `TA Session ${seq}`,
      localDate: today,
      startTime: '00:00',
      endTime: '23:59',
      startMode: over.startMode ?? 'MANUAL',
      attendanceMethod: over.attendanceMethod ?? 'BOTH',
      reminderOffsetsMin: [15],
      audience: { employeeIds: over.employeeIds ?? [IDS.lab1, IDS.lab2] },
      ...(over.responsibleEmployeeId !== undefined
        ? { responsibleEmployeeId: over.responsibleEmployeeId }
        : {}),
      idempotencyKey: `ta-sess-${seq}`,
    },
  });
}

function today(): string {
  return localDateFor(new Date(), 'Asia/Kolkata');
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
      LOG_LEVEL: process.env.TA_LOG_LEVEL ?? 'silent',
      DATABASE_URL: url,
      REDIS_HOST: '127.0.0.1',
      REDIS_PORT: redisParsed.port,
      JWT_SECRET: 'ta-http-secret-ta-http-secret-ta-http-secret-42',
      NOTIFICATIONS_WORKER: 'off',
      APP_BASE_URL: 'http://localhost:3000',
      CLAIM_URL_ORIGINS: 'http://localhost:3000',
    },
  });
  await app.redis.connect();

  const opAssignment = new OperationAssignmentService(prisma, {
    assertPermission: async () => undefined,
  });
  tvtService = new TvtService(new PrismaTvtUnitOfWork(prisma), (companyId, employeeId) =>
    opAssignment.getEffectiveOperations(companyId, employeeId),
  );

  const company = await prisma.company.create({ data: { code: 'TA-C', name: 'TA Co' } });
  IDS.company = company.id;
  const companyB = await prisma.company.create({ data: { code: 'TA-X', name: 'Rival' } });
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

  const mkDept = async (
    code: string,
    siteId: string,
    category: 'SAFETY' | 'MACHINERY',
    ops: string[],
  ) => {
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
    await prisma.departmentOperation.createMany({
      data: ops.map((operationKey) => ({
        companyId: company.id,
        departmentId: dept.id,
        operationKey,
      })),
    });
    return dept;
  };
  IDS.deptSafetyA = (await mkDept('TASAFE-A', siteA.id, 'SAFETY', TVT_OPS)).id;
  IDS.deptSafetyB = (await mkDept('TASAFE-B', siteB.id, 'SAFETY', TVT_OPS)).id;
  IDS.deptLimitedA = (await mkDept('TASAFE-C', siteA.id, 'SAFETY', [
    'SAFETY_TVT_SESSION_VIEW',
  ])).id;
  IDS.deptMachA = (await mkDept('TAMCH-A', siteA.id, 'MACHINERY', TVT_OPS)).id;

  IDS.contractor = (
    await prisma.contractor.create({
      data: { companyId: company.id, code: 'CTR1', name: 'Contractor One', type: 'CONTRACTOR' },
    })
  ).id;

  const staffPerms = ['TVT_SESSION_READ', 'TVT_SESSION_CONDUCT', 'TVT_ATTENDANCE_RECORD'];
  const staffRoleA = await makeRoleWith(company.id, 'TA-STAFF-A', staffPerms);
  const staffRoleB = await makeRoleWith(company.id, 'TA-STAFF-B', staffPerms);

  const pidA = await makePrincipal('ta-safetya@test.local');
  IDS.safetyAPrincipal = pidA;
  await assignRole(pidA, staffRoleA, company.id, { scopeType: 'SITE', siteId: siteA.id });
  IDS.safetyA = await makeEmployee(company.id, pidA, 'TA-SAFE-A');
  await addMember(IDS.safetyA, IDS.deptSafetyA);
  tokens.safetyA = await login('ta-safetya@test.local');

  const pidAll = await makePrincipal('ta-safetyall@test.local');
  IDS.safetyAllPrincipal = pidAll;
  await assignRole(pidAll, staffRoleA, company.id, { scopeType: 'SITE', siteId: siteA.id });
  IDS.safetyAll = await makeEmployee(company.id, pidAll, 'TA-SAFE-ALL');
  await addMember(IDS.safetyAll, IDS.deptSafetyA);
  tokens.safetyAll = await login('ta-safetyall@test.local');

  const pidB = await makePrincipal('ta-safetyb@test.local');
  await assignRole(pidB, staffRoleB, company.id, { scopeType: 'SITE', siteId: siteB.id });
  IDS.safetyB = await makeEmployee(company.id, pidB, 'TA-SAFE-B');
  await addMember(IDS.safetyB, IDS.deptSafetyB);

  const pidNoOps = await makePrincipal('ta-noops@test.local');
  IDS.noOps = await makeEmployee(company.id, pidNoOps, 'TA-NOOPS');
  await addMember(IDS.noOps, IDS.deptLimitedA);

  const pidMach = await makePrincipal('ta-mach@test.local');
  await assignRole(pidMach, staffRoleA, company.id, { scopeType: 'SITE', siteId: siteA.id });
  IDS.machA = await makeEmployee(company.id, pidMach, 'TA-MACH-A');
  await addMember(IDS.machA, IDS.deptMachA);
  tokens.machA = await login('ta-mach@test.local');

  const pidInactive = await makePrincipal('ta-inactive@test.local');
  IDS.inactiveEmp = await makeEmployee(company.id, pidInactive, 'TA-INACTIVE', 'INACTIVE');
  await addMember(IDS.inactiveEmp, IDS.deptSafetyA);

  IDS.noLogin = await makeEmployee(company.id, null, 'TA-NOLOGIN');
  await addMember(IDS.noLogin, IDS.deptSafetyA);

  const pidSusp = await makePrincipal('ta-susp@test.local');
  IDS.suspended = await makeEmployee(company.id, pidSusp, 'TA-SUSP');
  await addMember(IDS.suspended, IDS.deptSafetyA, new Date(Date.now() + DAY));

  const hoXB = await prisma.headOffice.create({
    data: { companyId: companyB.id, code: 'HO', name: 'X HO', isPrimary: true },
  });
  const projXB = await prisma.project.create({
    data: {
      companyId: companyB.id,
      headOfficeId: hoXB.id,
      code: 'PX',
      name: 'X Project',
      timezone: 'Asia/Kolkata',
    },
  });
  const siteXB = await prisma.site.create({
    data: { companyId: companyB.id, projectId: projXB.id, code: 'SX', name: 'X Site' },
  });
  const deptXB = await prisma.department.create({
    data: {
      companyId: companyB.id,
      scopeType: 'SITE',
      siteId: siteXB.id,
      code: 'XSAFE',
      name: 'X Safety',
      status: 'ACTIVE',
      category: 'SAFETY',
    },
  });
  const pidX = await makePrincipal('ta-x@test.local');
  IDS.xEmp = await makeEmployee(companyB.id, pidX, 'TA-X-1');
  await prisma.departmentMembership.create({
    data: {
      companyId: companyB.id,
      employeeId: IDS.xEmp,
      departmentId: deptXB.id,
      isPrimary: true,
    },
  });

  const piRole = await makeRole(company.id, 'PROJECT_INCHARGE');
  const piPid = await makePrincipal('ta-pi@test.local');
  IDS.piPrincipal = piPid;
  await assignRole(piPid, piRole, company.id, { scopeType: 'PROJECT', projectId: projectA.id });
  await makeEmployee(company.id, piPid, 'TA-PI');
  tokens.pi = await login('ta-pi@test.local');

  const plainPid = await makePrincipal('ta-plain@test.local');
  const plainRole = await makeRoleWith(company.id, 'TA-PLAIN', ['EMPLOYEE_READ']);
  await assignRole(plainPid, plainRole, company.id, { scopeType: 'COMPANY' });
  await makeEmployee(company.id, plainPid, 'TA-PLAIN');
  tokens.plain = await login('ta-plain@test.local');

  IDS.lab1 = await makeEmployee(company.id, null, 'TA-LAB-1');
  IDS.lab2 = await makeEmployee(company.id, null, 'TA-LAB-2');
  for (const empId of [IDS.lab1, IDS.lab2]) {
    await prisma.labourEngagement.create({
      data: {
        companyId: company.id,
        employeeId: empId,
        projectId: projectA.id,
        siteId: siteA.id,
        source: 'CONTRACTOR',
        contractorId: IDS.contractor,
        skillCategory: 'SKILLED',
        joiningDate: new Date(Date.now() - 30 * DAY),
        status: 'ACTIVE',
      },
    });
  }
  await prisma.labourCard.create({
    data: {
      companyId: company.id,
      employeeId: IDS.lab1,
      cardSerialNo: 'TLC-0001',
      qrValue: 'ta-qr-lab1',
      status: 'ACTIVE',
    },
  });
}, 120_000);

afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
  await pool.end();
});

// Tests mutate memberships (end, suspend) to simulate eligibility loss —
// always restore so a failing assertion can't poison later tests.
afterEach(async () => {
  await prisma.departmentMembership.updateMany({
    where: {
      companyId: IDS.company,
      departmentId: IDS.deptSafetyA,
      employeeId: { in: [IDS.safetyA, IDS.safetyAll] },
    },
    data: { endedAt: null, suspendUntil: null, endReason: null },
  });
});

maybe('TVT responsibility assignment', () => {
  it('PI assigns an eligible Safety employee at session creation', async () => {
    const res = await makeSession({ responsibleEmployeeId: IDS.safetyA });
    expect(res.status).toBe(201);
    const s = res.body;
    expect(s.assignedToEmployeeId).toBe(IDS.safetyA);
    expect(s.assignedAt).not.toBeNull();
    expect(s.status).toBe('SCHEDULED');

    const history = await api(tokens.pi, 'GET', `/tvt/sessions/${s.id}/assignments`);
    expect(history.status).toBe(200);
    expect(history.body).toHaveLength(1);
    expect(history.body[0].action).toBe('ASSIGNED');
    expect(history.body[0].toEmployeeId).toBe(IDS.safetyA);
    expect(history.body[0].actorPrincipalId).toBe(IDS.piPrincipal);

    const notice = await prisma.outboxEvent.findFirst({
      where: {
        eventType: 'TVT_RESPONSIBILITY_ASSIGNED',
        aggregateId: s.id,
      },
    });
    expect(notice).not.toBeNull();
    expect((requireRow(notice, 'notice').payload as any).recipientPrincipalIds).toContain(
      IDS.safetyAPrincipal,
    );
  });

  it('rejects every ineligible assignee class with actionable reasons', async () => {
    const cases: { name: string; employeeId: string; reason: string }[] = [
      { name: 'wrong site', employeeId: IDS.safetyB, reason: 'NOT_SAFETY_DEPARTMENT_MEMBER_FOR_SITE' },
      { name: 'non-Safety dept', employeeId: IDS.machA, reason: 'NOT_SAFETY_DEPARTMENT_MEMBER_FOR_SITE' },
      { name: 'missing ops', employeeId: IDS.noOps, reason: 'MISSING_OPERATION:SAFETY_TVT_SESSION_CONDUCT' },
      { name: 'inactive employee', employeeId: IDS.inactiveEmp, reason: 'EMPLOYEE_INACTIVE' },
      { name: 'no login identity', employeeId: IDS.noLogin, reason: 'NO_ACTIVE_LOGIN_IDENTITY' },
      { name: 'suspended membership', employeeId: IDS.suspended, reason: 'NOT_SAFETY_DEPARTMENT_MEMBER_FOR_SITE' },
      { name: 'cross-company', employeeId: IDS.xEmp, reason: 'EMPLOYEE_NOT_FOUND_OR_WRONG_COMPANY' },
    ];
    for (const c of cases) {
      const res = await makeSession({ responsibleEmployeeId: c.employeeId });
      expect(res.status, `${c.name}: ${JSON.stringify(res.body)}`).toBe(422);
      expect(res.body.error.code).toBe('TVT_ASSIGNEE_INELIGIBLE');
      expect(res.body.error.details.reasons, c.name).toContain(c.reason);
    }
  });

  it('rejects assign/reassign attempts by users without manage authority', async () => {
    const created = await makeSession({});
    expect(created.status).toBe(201);
    const res = await api(tokens.plain, 'POST', `/tvt/sessions/${created.body.id}/assignment`, {
      body: { employeeId: IDS.safetyA, expectedVersion: created.body.version },
    });
    expect(res.status).toBe(403);
    const create = await api(tokens.plain, 'POST', '/tvt/sessions', {
      body: {
        siteId: IDS.siteA,
        title: 'Denied',
        localDate: today(),
        startTime: '00:00',
        endTime: '23:59',
        startMode: 'MANUAL',
        attendanceMethod: 'BOTH',
        reminderOffsetsMin: [],
        audience: { employeeIds: [IDS.lab1] },
        idempotencyKey: 'ta-denied-1',
      },
    });
    expect(create.status).toBe(403);
  });

  it('assigns an existing session and requires reason + version on reassignment', async () => {
    const created = await makeSession({});
    const s = created.body;

    // Assign after creation — no reason needed for a fresh assignment.
    const assign = await api(tokens.pi, 'POST', `/tvt/sessions/${s.id}/assignment`, {
      body: { employeeId: IDS.safetyA, expectedVersion: s.version },
    });
    expect(assign.status).toBe(200);
    expect(assign.body.assignedToEmployeeId).toBe(IDS.safetyA);

    // Replacing without a reason fails validation.
    const noReason = await api(tokens.pi, 'POST', `/tvt/sessions/${s.id}/assignment`, {
      body: { employeeId: IDS.safetyAll, expectedVersion: assign.body.version },
    });
    expect(noReason.status).toBe(422);
    expect(noReason.body.error.code).toBe('TVT_VALIDATION_ERROR');

    // Stale version rejected.
    const stale = await api(tokens.pi, 'POST', `/tvt/sessions/${s.id}/assignment`, {
      body: { employeeId: IDS.safetyAll, reason: 'r', expectedVersion: s.version },
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('TVT_CONFLICT');

    // Proper reassign.
    const re = await api(tokens.pi, 'POST', `/tvt/sessions/${s.id}/assignment`, {
      body: { employeeId: IDS.safetyAll, reason: 'Ramesh on leave', expectedVersion: assign.body.version },
    });
    expect(re.status).toBe(200);
    expect(re.body.assignedToEmployeeId).toBe(IDS.safetyAll);

    const history = await api(tokens.pi, 'GET', `/tvt/sessions/${s.id}/assignments`);
    expect(history.body.map((h: any) => h.action)).toEqual(['ASSIGNED', 'REASSIGNED']);
    expect(history.body[1].reason).toBe('Ramesh on leave');
    expect(history.body[1].fromEmployeeId).toBe(IDS.safetyA);

    // Reassignment notifies both the new and previous assignee.
    const notice = await prisma.outboxEvent.findFirst({
      where: { eventType: 'TVT_RESPONSIBILITY_REASSIGNED', aggregateId: s.id },
    });
    expect(notice).not.toBeNull();
    expect((requireRow(notice, 'notice').payload as any).recipientPrincipalIds).toEqual(
      expect.arrayContaining([IDS.safetyAllPrincipal, IDS.safetyAPrincipal]),
    );
  });

  it('treats a repeated identical assignment as a safe no-op', async () => {
    const created = await makeSession({ responsibleEmployeeId: IDS.safetyA });
    const s = created.body;
    const again = await api(tokens.pi, 'POST', `/tvt/sessions/${s.id}/assignment`, {
      body: { employeeId: IDS.safetyA, expectedVersion: s.version },
    });
    expect(again.status).toBe(200);
    const history = await api(tokens.pi, 'GET', `/tvt/sessions/${s.id}/assignments`);
    expect(history.body).toHaveLength(1);
    const notices = await prisma.outboxEvent.count({
      where: { aggregateId: s.id, eventType: 'TVT_RESPONSIBILITY_ASSIGNED' },
    });
    expect(notices).toBe(1);
  });

  it('My TVT Tasks shows only the caller\'s own assignments with safe hints', async () => {
    const created = await makeSession({ responsibleEmployeeId: IDS.safetyA });
    const s = created.body;

    const mine = await api(tokens.safetyA, 'GET', '/tvt/my-tasks');
    expect(mine.status).toBe(200);
    const task = mine.body.items.find((t: any) => t.sessionId === s.id);
    expect(task).toBeDefined();
    expect(task.assignedToEmployeeId).toBe(IDS.safetyA);
    expect(task.assignmentState).toBe('ASSIGNED');
    expect(task.siteId).toBe(IDS.siteA);
    expect(task.businessDate).toBe(today());
    expect(task.status).toBe('SCHEDULED');
    expect(task.counts).toEqual({ total: 2, pending: 2, present: 0, absent: 0 });
    expect(task.actions).toEqual({ canStart: true, canMarkAttendance: false, canClose: false });
    expect(typeof task.version).toBe('number');

    // Other staff see neither the session nor anyone else's tasks.
    const others = await api(tokens.safetyAll, 'GET', '/tvt/my-tasks');
    expect(others.body.items.find((t: any) => t.sessionId === s.id)).toBeUndefined();

    // Status filter works.
    const filtered = await api(tokens.safetyA, 'GET', '/tvt/my-tasks?status=CLOSED');
    expect(filtered.body.items.find((t: any) => t.sessionId === s.id)).toBeUndefined();
  });

  it('requires authentication for my-tasks', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/tvt/my-tasks' });
    expect(res.statusCode).toBe(401);
  });

  it('blocks a non-assignee Safety employee from operating an assigned session', async () => {
    const created = await makeSession({ responsibleEmployeeId: IDS.safetyA });
    const s = created.body;

    // safetyAll holds the same role + ops at the same site — the only thing
    // missing is the assignment itself.
    const start = await api(tokens.safetyAll, 'POST', `/tvt/sessions/${s.id}/start`, {
      body: { expectedVersion: s.version },
    });
    expect(start.status).toBe(403);
    expect(start.body.error.code).toBe('TVT_NOT_ASSIGNEE');

    const mark = await api(tokens.safetyAll, 'POST', `/tvt/sessions/${s.id}/attendance/manual`, {
      body: { employeeIds: [IDS.lab1], idempotencyKey: 'ta-m1' },
    });
    expect(mark.status).toBe(403);
    expect(mark.body.error.code).toBe('TVT_NOT_ASSIGNEE');

    // An unassigned session keeps the legacy rule: any authorized operator works.
    const legacy = await makeSession({});
    const legacyStart = await api(tokens.safetyAll, 'POST', `/tvt/sessions/${legacy.body.id}/start`, {
      body: { expectedVersion: legacy.body.version },
    });
    expect(legacyStart.status).toBe(200);
    expect(legacyStart.body.status).toBe('OPEN');
  });

  it('lets the assignee start, mark manually and by QR, then close', async () => {
    const created = await makeSession({ responsibleEmployeeId: IDS.safetyA });
    const s = created.body;

    const start = await api(tokens.safetyA, 'POST', `/tvt/sessions/${s.id}/start`, {
      body: { expectedVersion: s.version },
    });
    expect(start.status).toBe(200);
    expect(start.body.status).toBe('OPEN');

    const mark = await api(tokens.safetyA, 'POST', `/tvt/sessions/${s.id}/attendance/manual`, {
      body: { employeeIds: [IDS.lab2], idempotencyKey: 'ta-mm-1' },
    });
    expect(mark.status).toBe(200);
    expect(mark.body.marked).toBe(1);

    const qr = await api(tokens.safetyA, 'POST', `/tvt/sessions/${s.id}/attendance/qr`, {
      body: { qrValue: 'ta-qr-lab1', idempotencyKey: 'ta-qr-1' },
    });
    expect(qr.status).toBe(200);
    expect(qr.body.outcome).toBe('MARKED');
    expect(qr.body.employeeId).toBe(IDS.lab1);

    const again = await api(tokens.safetyA, 'POST', `/tvt/sessions/${s.id}/attendance/qr`, {
      body: { qrValue: 'ta-qr-lab1', idempotencyKey: 'ta-qr-2' },
    });
    expect(again.body.outcome).toBe('ALREADY_MARKED');

    const unknown = await api(tokens.safetyA, 'POST', `/tvt/sessions/${s.id}/attendance/qr`, {
      body: { qrValue: 'no-such-card', idempotencyKey: 'ta-qr-3' },
    });
    expect(unknown.status).toBe(404);

    const close = await api(tokens.safetyA, 'POST', `/tvt/sessions/${s.id}/close`, {
      body: { expectedVersion: start.body.version },
    });
    expect(close.status).toBe(200);
    expect(close.body.status).toBe('CLOSED');

    // Post-close reassignment is historical — rejected.
    const late = await api(tokens.pi, 'POST', `/tvt/sessions/${s.id}/assignment`, {
      body: { employeeId: IDS.safetyAll, reason: 'too late', expectedVersion: close.body.version },
    });
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('TVT_INVALID_TRANSITION');
  });

  it('rejects attendance after the configured end even while still OPEN', async () => {
    const created = await makeSession({ responsibleEmployeeId: IDS.safetyA });
    const s = created.body;
    await api(tokens.safetyA, 'POST', `/tvt/sessions/${s.id}/start`, {
      body: { expectedVersion: s.version },
    });
    // Simulate a delayed auto-close worker: end already passed on the server.
    await prisma.safetyTvtSession.update({
      where: { id: s.id },
      data: { scheduledEndAt: new Date(Date.now() - 60_000) },
    });
    const mark = await api(tokens.safetyA, 'POST', `/tvt/sessions/${s.id}/attendance/manual`, {
      body: { employeeIds: [IDS.lab1], idempotencyKey: 'ta-dl-1' },
    });
    expect(mark.status).toBe(409);
    expect(mark.body.error.code).toBe('TVT_ATTENDANCE_DEADLINE_PASSED');
  });

  it('reassignment on an OPEN session preserves marks and cuts the old assignee', async () => {
    const created = await makeSession({ responsibleEmployeeId: IDS.safetyA });
    const s = created.body;
    const start = await api(tokens.safetyA, 'POST', `/tvt/sessions/${s.id}/start`, {
      body: { expectedVersion: s.version },
    });
    await api(tokens.safetyA, 'POST', `/tvt/sessions/${s.id}/attendance/manual`, {
      body: { employeeIds: [IDS.lab1], idempotencyKey: 'ta-om-1' },
    });

    const re = await api(tokens.pi, 'POST', `/tvt/sessions/${s.id}/assignment`, {
      body: {
        employeeId: IDS.safetyAll,
        reason: 'shift handover',
        expectedVersion: start.body.version,
      },
    });
    expect(re.status).toBe(200);

    // Old assignee is locked out immediately.
    const oldMark = await api(tokens.safetyA, 'POST', `/tvt/sessions/${s.id}/attendance/manual`, {
      body: { employeeIds: [IDS.lab2], idempotencyKey: 'ta-om-2' },
    });
    expect(oldMark.status).toBe(403);
    expect(oldMark.body.error.code).toBe('TVT_NOT_ASSIGNEE');

    // New assignee continues within the same window; earlier marks stand.
    const newMark = await api(tokens.safetyAll, 'POST', `/tvt/sessions/${s.id}/attendance/manual`, {
      body: { employeeIds: [IDS.lab2], idempotencyKey: 'ta-om-3' },
    });
    expect(newMark.status).toBe(200);
    expect(newMark.body.marked).toBe(1);

    const roster = await api(tokens.pi, 'GET', `/tvt/sessions/${s.id}/roster`);
    const statuses = Object.fromEntries(
      roster.body.items.map((r: any) => [r.employeeId, r.status]),
    );
    expect(statuses[IDS.lab1]).toBe('PRESENT');
    expect(statuses[IDS.lab2]).toBe('PRESENT');
  });

  it('surfaces a stale assignment instead of letting it authorize actions', async () => {
    const created = await makeSession({ responsibleEmployeeId: IDS.safetyA });
    const s = created.body;
    await api(tokens.safetyA, 'POST', `/tvt/sessions/${s.id}/start`, {
      body: { expectedVersion: s.version },
    });
    // Assignee loses Safety membership after being assigned.
    await prisma.departmentMembership.updateMany({
      where: { companyId: IDS.company, employeeId: IDS.safetyA, departmentId: IDS.deptSafetyA },
      data: { endedAt: new Date() },
    });

    const mark = await api(tokens.safetyA, 'POST', `/tvt/sessions/${s.id}/attendance/manual`, {
      body: { employeeIds: [IDS.lab1], idempotencyKey: 'ta-stale-1' },
    });
    expect(mark.status).toBe(403);
    expect(mark.body.error.code).toBe('TVT_ASSIGNEE_INELIGIBLE');

    const attention = await prisma.outboxEvent.findFirst({
      where: { eventType: 'TVT_ASSIGNMENT_ATTENTION', aggregateId: s.id },
    });
    expect(attention).not.toBeNull();
    expect((requireRow(attention, 'attention').payload as any).recipientPrincipalIds).toContain(
      IDS.piPrincipal,
    );

    // My Tasks reports the task as needing attention, not actionable.
    const mine = await api(tokens.safetyA, 'GET', '/tvt/my-tasks');
    const task = mine.body.items.find((t: any) => t.sessionId === s.id);
    expect(task.assignmentState).toBe('NEEDS_ATTENTION');
    expect(task.actions.canMarkAttendance).toBe(false);
  });

  it('oversight filters expose unassigned and attention sessions to PI', async () => {
    const unassigned = (await makeSession({})).body;
    const assigned = (await makeSession({ responsibleEmployeeId: IDS.safetyA })).body;
    const stale = (await makeSession({ responsibleEmployeeId: IDS.safetyAll })).body;
    // Make the third session's assignee stale without touching shared fixtures:
    await prisma.departmentMembership.updateMany({
      where: { companyId: IDS.company, employeeId: IDS.safetyAll, departmentId: IDS.deptSafetyA },
      data: { suspendUntil: new Date(Date.now() + DAY), endReason: 'SUSPENDED' },
    });

    const un = await api(tokens.pi, 'GET', `/tvt/sessions?siteId=${IDS.siteA}&assignment=UNASSIGNED`);
    const unIds = un.body.items.map((i: any) => i.id);
    expect(unIds).toContain(unassigned.id);
    expect(unIds).not.toContain(assigned.id);

    const att = await api(tokens.pi, 'GET', `/tvt/sessions?siteId=${IDS.siteA}&assignment=NEEDS_ATTENTION`);
    const attIds = att.body.items.map((i: any) => i.id);
    expect(attIds).toContain(stale.id);
    expect(attIds).not.toContain(assigned.id);

    const mine = await api(tokens.pi, 'GET', `/tvt/sessions?assignedTo=${IDS.safetyA}`);
    const mineIds = mine.body.items.map((i: any) => i.id);
    expect(mineIds).toContain(assigned.id);
    expect(mineIds).not.toContain(unassigned.id);

    await prisma.departmentMembership.updateMany({
      where: { companyId: IDS.company, employeeId: IDS.safetyAll, departmentId: IDS.deptSafetyA },
      data: { suspendUntil: null, endReason: null },
    });
  });

  it('materializes recurring sessions with the default assignee', async () => {
    const sched = await api(tokens.pi, 'POST', '/tvt/schedules', {
      body: {
        siteId: IDS.siteA,
        title: 'TA Recurring',
        startTime: '00:00',
        endTime: '23:59',
        attendanceMethod: 'BOTH',
        reminderOffsetsMin: [15],
        audience: { employeeIds: [IDS.lab1] },
        defaultAssigneeId: IDS.safetyA,
        idempotencyKey: 'ta-sched-1',
      },
    });
    expect(sched.status, JSON.stringify(sched.body)).toBe(201);
    expect(sched.body.defaultAssigneeId).toBe(IDS.safetyA);

    const { materialized } = await tvtService.materializeDueSessions();
    expect(materialized).toBeGreaterThanOrEqual(1);

    const generated = await prisma.safetyTvtSession.findFirst({
      where: { scheduleId: sched.body.id },
      orderBy: { businessDate: 'asc' },
    });
    expect(generated).not.toBeNull();
    const gen = requireRow(generated, 'generated session');
    expect(gen.assignedToEmployeeId).toBe(IDS.safetyA);
    expect(gen.startMode).toBe('AUTOMATIC');

    const ledger = await prisma.safetyTvtSessionAssignment.findFirst({
      where: { sessionId: gen.id, action: 'ASSIGNED' },
    });
    expect(ledger).not.toBeNull();
    expect(requireRow(ledger, 'ledger').toEmployeeId).toBe(IDS.safetyA);

    // Re-running the sweep must not duplicate today's or tomorrow's session.
    const second = await tvtService.materializeDueSessions();
    expect(second.materialized).toBe(0);
  });

  it('keeps generated sessions stable when the schedule default changes', async () => {
    const sched = await api(tokens.pi, 'POST', '/tvt/schedules', {
      body: {
        siteId: IDS.siteA,
        title: 'TA Recurring B',
        startTime: '00:00',
        endTime: '23:59',
        attendanceMethod: 'BOTH',
        reminderOffsetsMin: [],
        audience: { employeeIds: [IDS.lab1] },
        defaultAssigneeId: IDS.safetyA,
        idempotencyKey: 'ta-sched-2',
      },
    });
    expect(sched.status).toBe(201);
    await tvtService.materializeDueSessions();
    const before = await prisma.safetyTvtSession.findMany({
      where: { scheduleId: sched.body.id },
    });
    expect(before.length).toBeGreaterThanOrEqual(1);
    for (const s of before) expect(s.assignedToEmployeeId).toBe(IDS.safetyA);

    // Prospective edit: new default applies only to sessions generated later.
    const patch = await api(tokens.pi, 'PATCH', `/tvt/schedules/${sched.body.id}`, {
      body: { defaultAssigneeId: IDS.safetyAll, expectedVersion: sched.body.version },
    });
    expect(patch.status).toBe(200);
    expect(patch.body.defaultAssigneeId).toBe(IDS.safetyAll);

    await tvtService.materializeDueSessions();
    const after = await prisma.safetyTvtSession.findMany({
      where: { scheduleId: sched.body.id },
    });
    // No new sessions (today+tomorrow already exist) and existing rows keep
    // their original assignee — template edits never rewrite history.
    expect(after.length).toBe(before.length);
    for (const s of after) expect(s.assignedToEmployeeId).toBe(IDS.safetyA);
  });

  it('generates ineligible-default sessions unassigned and alerts leadership', async () => {
    const sched = await api(tokens.pi, 'POST', '/tvt/schedules', {
      body: {
        siteId: IDS.siteA,
        title: 'TA Recurring C',
        startTime: '00:00',
        endTime: '23:59',
        attendanceMethod: 'BOTH',
        reminderOffsetsMin: [],
        audience: { employeeIds: [IDS.lab1] },
        idempotencyKey: 'ta-sched-3',
      },
    });
    expect(sched.status).toBe(201);
    // Set an ineligible default directly on the row — create validates, so
    // simulate the "was fine, went stale" path by suspending afterwards.
    await prisma.safetyTvtRecurringSchedule.update({
      where: { id: sched.body.id },
      data: { defaultAssigneeId: IDS.noOps },
    });

    await tvtService.materializeDueSessions();
    const generated = await prisma.safetyTvtSession.findFirst({
      where: { scheduleId: sched.body.id },
    });
    expect(generated).not.toBeNull();
    const gen = requireRow(generated, 'generated session');
    expect(gen.assignedToEmployeeId).toBeNull();

    const attention = await prisma.outboxEvent.findFirst({
      where: { eventType: 'TVT_ASSIGNMENT_ATTENTION', aggregateId: gen.id },
    });
    expect(attention).not.toBeNull();
    expect((requireRow(attention, 'attention').payload as any).recipientPrincipalIds).toContain(
      IDS.piPrincipal,
    );

    // Visible to PI through the unassigned oversight filter.
    const un = await api(tokens.pi, 'GET', `/tvt/sessions?siteId=${IDS.siteA}&assignment=UNASSIGNED`);
    expect(un.body.items.map((i: any) => i.id)).toContain(gen.id);
  });

  it('rejects an ineligible defaultAssigneeId at schedule create', async () => {
    const sched = await api(tokens.pi, 'POST', '/tvt/schedules', {
      body: {
        siteId: IDS.siteA,
        title: 'TA Recurring Bad',
        startTime: '08:00',
        endTime: '08:30',
        attendanceMethod: 'BOTH',
        reminderOffsetsMin: [],
        audience: { employeeIds: [IDS.lab1] },
        defaultAssigneeId: IDS.machA,
        idempotencyKey: 'ta-sched-bad',
      },
    });
    expect(sched.status).toBe(422);
    expect(sched.body.error.code).toBe('TVT_ASSIGNEE_INELIGIBLE');
  });

  it('invalidates the cached session detail after reassignment', async () => {
    const created = await makeSession({});
    const s = created.body;
    await api(tokens.pi, 'GET', `/tvt/sessions/${s.id}`); // warm the cache
    const second = await api(tokens.pi, 'GET', `/tvt/sessions/${s.id}`);
    expect(second.body.assignedToEmployeeId).toBeNull();

    const assign = await api(tokens.pi, 'POST', `/tvt/sessions/${s.id}/assignment`, {
      body: { employeeId: IDS.safetyA, expectedVersion: s.version },
    });
    expect(assign.status, JSON.stringify(assign.body)).toBe(200);
    const after = await api(tokens.pi, 'GET', `/tvt/sessions/${s.id}`);
    expect(after.status).toBe(200);
    expect(after.body.assignedToEmployeeId).toBe(IDS.safetyA);
  });
});
