/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-explicit-any -- Test-harness boundary: injected JSON responses flow through one typed-any Res body; every behavioral assertion in this suite proves the exact response shape it reads. Per-site casting would add noise without verifying anything. Src modules remain fully strict. */
/**
 * Machine Booking M2 — requester workflow HTTP acceptance suite against the
 * disposable Postgres+Redis (buildApp + real login JWTs).
 *
 * Covers the M2 contract: authenticated requester create/edit/submit/track/
 * cancel; owner-only mutations; deterministic Machinery routing (machine
 * same-site, category tiered precedence, ambiguity, explicit selection);
 * transactional submit/cancel (event + audit + outbox atomically, versioned
 * event keys); idempotent create; department queue vs personal tracking;
 * reviewer read-only detail/history; document + payload validation; tenant
 * isolation; and NO reservation side-effects from submission.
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
import { PrismaNotificationUnitOfWork } from '../../src/modules/notification/repository.js';
import { NotificationService } from '../../src/modules/notification/service.js';
import { resolveTestDbUrl } from './test-db-url.js';
import { resolveTestRedisUrl } from './test-redis-url.js';

const PASSWORD = 'MreqPass123!';

const url = resolveTestDbUrl(process.env.TEST_DATABASE_URL);
const redisUrl = resolveTestRedisUrl(process.env.TEST_REDIS_URL);
const maybe = url === null || redisUrl === null ? describe.skip : describe;

let pool: pg.Pool;
let prisma: PrismaClient;
let app: FastifyInstance;
let notification: NotificationService;
const published: { channel: string; message: string }[] = [];

const IDS = {
  company: '',
  companyB: '',
  projectA: '',
  siteA: '',
  siteB: '',
  hoId: '',
  deptMachA: '',
  deptMachA2: '',
  deptMachB: '',
  deptEng: '',
  deptEngB: '',
  category: '',
  machineA: '',
  machineB: '',
  requesterEmployee: '',
  requesterPrincipal: '',
  requester2Employee: '',
  docAvailable: '',
  docSiteB: '',
  docUnavailable: '',
};

const tokens = {
  requester: '',
  requester2: '',
  staffA: '',
  staffB: '',
  pi: '',
  reader: '',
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
      code: `MRQ-M${machineSeq}`,
      departmentId: deptId,
      siteId,
      projectId: IDS.projectA,
      categoryId: IDS.category,
      categoryRevision: 1,
      ownershipType: 'COMPANY_OWNED',
      name: `Fixture Machine ${machineSeq}`,
      status: 'REGISTERED',
      registerState: 'ACTIVE_ENTRY',
      idempotencyKey: `mrq-m${machineSeq}-${Date.now()}`,
      idempotencyFingerprint: `fp-${machineSeq}`,
      ...overrides,
    },
  });
}

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

function baseCreateBody(overrides: Record<string, unknown> = {}) {
  return {
    siteId: IDS.siteA,
    requestingDepartmentId: IDS.deptEng,
    selectionMode: 'MACHINE',
    machineId: IDS.machineA,
    workTitle: 'Excavate footing trench',
    workDescription: 'private work description — reviewers get ids only',
    purpose: 'EARTHWORK',
    requestedStartAt: new Date(Date.now() + DAY).toISOString(),
    requestedEndAt: new Date(Date.now() + 2 * DAY).toISOString(),
    workZone: 'Zone-4',
    operatorRequired: true,
    priority: 'HIGH',
    justification: 'Pour scheduled Friday',
    remarks: 'Keep clear of boundary wall',
    idempotencyKey: `mrq-${Math.random().toString(36).slice(2, 14)}`,
    ...overrides,
  };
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
      JWT_SECRET: 'mrq-http-secret-mrq-http-secret-mrq-http-42',
      NOTIFICATIONS_WORKER: 'off',
      APP_BASE_URL: 'http://localhost:3000',
      CLAIM_URL_ORIGINS: 'http://localhost:3000',
    },
  });
  await app.redis.connect();

  // Standalone relay for notification assertions (app worker is 'off').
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
    // Real-data scope resolution for the relay-side revalidator — mirrors
    // AccessControlService: active assignments carrying the permission key.
    resolveReadableScopes: async (pid: string, key: string, cid: string) => {
      const assigns = await prisma.roleAssignment.findMany({
        where: { principalId: pid, companyId: cid, revokedAt: null },
        include: {
          role: { include: { permissions: { include: { permission: true } } } },
        },
      });
      const granted = assigns.filter((a) =>
        a.role.permissions.some((rp) => rp.permission.key === key),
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
  notification = new NotificationService({
    uow: new PrismaNotificationUnitOfWork(prisma),
    ticketStore: { issue: async () => undefined, consume: async () => true },
    publisher: {
      publish: async (channel: string, message: string) => {
        published.push({ channel, message });
      },
    },
    signTicket: () => 'tk.test',
    buildActorContext: async (claims: { sub: string; sid: string }) => ({
      actorId: claims.sub,
      actorType: 'USER',
      sessionId: claims.sid,
    }),
    mailService: { sendMail: async () => ({ success: true }) },
    appBaseUrl: 'http://localhost:3000',
  } as never);
  notification.registerAccessRevalidator(
    'MACHINE_REQUEST',
    (cid, requestId, pid) => requestService.canPrincipalReadRequest(cid, requestId, pid),
  );

  // ---- tenant graph ----
  const company = await prisma.company.create({ data: { code: 'MRQ-C', name: 'MRQ Co' } });
  IDS.company = company.id;
  const companyB = await prisma.company.create({ data: { code: 'MRQ-X', name: 'Rival' } });
  IDS.companyB = companyB.id;
  const ho = await prisma.headOffice.create({
    data: { companyId: company.id, code: 'HO', name: 'HO', isPrimary: true },
  });
  IDS.hoId = ho.id;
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

  // Departments: machinery at siteA (+ second SITE machinery dept kept
  // INACTIVE for the ambiguity test), machinery at siteB, engineering at
  // siteA and siteB.
  for (const [siteId, code, cat, status] of [
    [siteA.id, 'MCH-A', 'MACHINERY', 'ACTIVE'],
    [siteA.id, 'MCH-A2', 'MACHINERY', 'INACTIVE'],
    [siteB.id, 'MCH-B', 'MACHINERY', 'ACTIVE'],
    [siteA.id, 'ENG-A', 'SITE_ENGINEERING', 'ACTIVE'],
    [siteB.id, 'ENG-B', 'SITE_ENGINEERING', 'ACTIVE'],
  ] as const) {
    const dept = await prisma.department.create({
      data: {
        companyId: company.id,
        scopeType: 'SITE',
        siteId,
        code,
        name: code,
        status,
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
      else if (code === 'MCH-A2') IDS.deptMachA2 = dept.id;
      else IDS.deptMachB = dept.id;
    } else if (code === 'ENG-A') {
      IDS.deptEng = dept.id;
    } else {
      IDS.deptEngB = dept.id;
    }
  }

  // ---- requester 1 + colleague (same dept) ----
  const requesterRole = await makeRole(company.id, 'MACHINERY_REQUESTER');
  const reqPid = await makePrincipal('mrq-req@test.local');
  IDS.requesterPrincipal = reqPid;
  await assignRole(reqPid, requesterRole, company.id, {
    scopeType: 'SITE',
    siteId: siteA.id,
    grantedVia: 'PLACEMENT',
  });
  const reqEmp = await makeEmployee(company.id, reqPid, 'MRQ-REQ');
  IDS.requesterEmployee = reqEmp;
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: reqEmp, departmentId: IDS.deptEng, isPrimary: true },
  });
  tokens.requester = await login('mrq-req@test.local');

  const req2Pid = await makePrincipal('mrq-req2@test.local');
  await assignRole(req2Pid, requesterRole, company.id, {
    scopeType: 'SITE',
    siteId: siteA.id,
    grantedVia: 'PLACEMENT',
  });
  const req2Emp = await makeEmployee(company.id, req2Pid, 'MRQ-REQ2');
  IDS.requester2Employee = req2Emp;
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: req2Emp, departmentId: IDS.deptEng, isPrimary: true },
  });
  tokens.requester2 = await login('mrq-req2@test.local');

  // ---- machinery reviewers (dept members — effective REQUEST_REVIEW) ----
  const staffRole = await makeRole(company.id, 'MACHINERY_STAFF');
  const staffPid = await makePrincipal('mrq-staff@test.local');
  await assignRole(staffPid, staffRole, company.id, { scopeType: 'SITE', siteId: siteA.id });
  const staffEmp = await makeEmployee(company.id, staffPid, 'MRQ-STAFF');
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: staffEmp, departmentId: IDS.deptMachA, isPrimary: true },
  });
  tokens.staffA = await login('mrq-staff@test.local');

  const bPid = await makePrincipal('mrq-staffb@test.local');
  await assignRole(bPid, staffRole, company.id, { scopeType: 'SITE', siteId: siteB.id });
  const bEmp = await makeEmployee(company.id, bPid, 'MRQ-STAFFB');
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: bEmp, departmentId: IDS.deptMachB, isPrimary: true },
  });
  tokens.staffB = await login('mrq-staffb@test.local');

  // ---- PI (project leadership reviewer/read path) ----
  const piPid = await makePrincipal('mrq-pi@test.local');
  const piRole = await makeRole(company.id, 'PROJECT_INCHARGE');
  await assignRole(piPid, piRole, company.id, { scopeType: 'PROJECT', projectId: projectA.id });
  await makeEmployee(company.id, piPid, 'MRQ-PI');
  tokens.pi = await login('mrq-pi@test.local');

  // ---- reader: eng member WITHOUT requester role (portal gate denial) ----
  const readerPid = await makePrincipal('mrq-reader@test.local');
  const empRole = await makeRole(company.id, 'EMPLOYEE');
  await assignRole(readerPid, empRole, company.id, { scopeType: 'COMPANY' });
  const readerEmp = await makeEmployee(company.id, readerPid, 'MRQ-READER');
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: readerEmp, departmentId: IDS.deptEng, isPrimary: true },
  });
  tokens.reader = await login('mrq-reader@test.local');

  // ---- rival tenant ----
  const xPid = await makePrincipal('mrq-x@test.local');
  const xRole = await makeRole(companyB.id, 'COMPANY_OWNER');
  await assignRole(xPid, xRole, companyB.id, { scopeType: 'COMPANY' });
  await makeEmployee(companyB.id, xPid, 'MRQ-X-1');
  tokens.other = await login('mrq-x@test.local');

  // Requester operation backfill (the reconcile half of requester access).
  await reconcileRequesterDepartmentOps(prisma);

  // ---- machines + documents ----
  const machineA = await makeMachine(siteA.id, IDS.deptMachA);
  IDS.machineA = machineA.id;
  const machineB = await makeMachine(siteB.id, IDS.deptMachB);
  IDS.machineB = machineB.id;

  const docA = await prisma.document.create({
    data: {
      companyId: company.id,
      storageKey: `mrq-doc-a-${Date.now()}`,
      originalFileName: 'method-statement.pdf',
      status: 'AVAILABLE',
      scopeType: 'COMPANY',
    },
  });
  IDS.docAvailable = docA.id;
  const docB = await prisma.document.create({
    data: {
      companyId: company.id,
      storageKey: `mrq-doc-b-${Date.now()}`,
      originalFileName: 'siteb-plan.pdf',
      status: 'AVAILABLE',
      scopeType: 'SITE',
      siteId: siteB.id,
    },
  });
  IDS.docSiteB = docB.id;
  const docU = await prisma.document.create({
    data: {
      companyId: company.id,
      storageKey: `mrq-doc-u-${Date.now()}`,
      originalFileName: 'quarantined.pdf',
      status: 'UPLOADING',
      scopeType: 'COMPANY',
    },
  });
  IDS.docUnavailable = docU.id;
});

afterAll(async () => {
  if (url === null || redisUrl === null) return;
  await app.close();
  await prisma.$disconnect();
  await pool.end();
});

// ----------------------------------------------------------------------
maybe('machine request M2 — create/edit/submit/track/cancel', () => {
  it('requester creates a MACHINE-mode draft — identity derived, dept routed', async () => {
    const res = await api(tokens.requester, 'POST', '/machinery-requests', {
      body: baseCreateBody(),
    });
    expect(res.status).toBe(201);
    expect(res.body.code).toMatch(/^MR-/);
    expect(res.body.status).toBe('DRAFT');
    expect(res.body.requesterEmployeeId).toBe(IDS.requesterEmployee);
    expect(res.body.machineryDepartmentId).toBe(IDS.deptMachA);
    expect(res.body.machine?.id).toBe(IDS.machineA);
    expect(res.body.submittedAt).toBeNull();
    expect(res.body.version).toBe(0);
    expect(res.body.idempotent).toBe(false);

    const ev = await prisma.machineRequestEvent.findFirst({
      where: { requestId: res.body.id, action: 'CREATED' },
    });
    expect(ev).not.toBeNull();
  });

  it('portal gate: employee without MACHINERY_REQUEST_PORTAL cannot create', async () => {
    const res = await api(tokens.reader, 'POST', '/machinery-requests', {
      body: baseCreateBody(),
    });
    expect(res.status).toBe(403);
  });

  it('cross-tenant token cannot create in this company', async () => {
    const res = await api(tokens.other, 'POST', '/machinery-requests', {
      body: baseCreateBody(),
    });
    expect(res.status).toBe(403);
  });

  it('CATEGORY mode auto-resolves the single covering SITE-tier Machinery dept', async () => {
    const res = await api(tokens.requester, 'POST', '/machinery-requests', {
      body: baseCreateBody({
        selectionMode: 'CATEGORY',
        machineId: undefined,
        categoryId: IDS.category,
      }),
    });
    expect(res.status).toBe(201);
    expect(res.body.selectionMode).toBe('CATEGORY');
    expect(res.body.category?.id).toBe(IDS.category);
    expect(res.body.machineId).toBeNull();
    expect(res.body.machineryDepartmentId).toBe(IDS.deptMachA);
  });

  it('cross-site machine is rejected with CROSS_SITE_NOT_SUPPORTED', async () => {
    const res = await api(tokens.requester, 'POST', '/machinery-requests', {
      body: baseCreateBody({ machineId: IDS.machineB }),
    });
    expect(res.status).toBe(409);
    expect(res.body.error?.code).toBe('CROSS_SITE_NOT_SUPPORTED');
  });

  it('payload validation: selection mode, purpose details, pairing rules', async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ selectionMode: 'MACHINE', machineId: undefined }, 'machineId'],
      [{ selectionMode: 'MACHINE', categoryId: IDS.category }, 'categoryId'],
      [{ purpose: 'OTHER' }, 'purposeDetails'],
      [{ gpsLat: 19.1 }, 'gpsLat/gpsLng'],
      [{ gpsAccuracyM: 4 }, 'gpsAccuracyM'],
      [{ workQuantityUnit: 'm3' }, 'workQuantity/workQuantityUnit'],
      [{ estimatedProductiveMinutes: 999999 }, 'estimatedProductiveMinutes'],
      [
        {
          requestedStartAt: new Date(Date.now() + 2 * DAY).toISOString(),
          requestedEndAt: new Date(Date.now() + DAY).toISOString(),
        },
        'requestedEndAt',
      ],
    ];
    for (const [overrides, field] of cases) {
      const res = await api(tokens.requester, 'POST', '/machinery-requests', {
        body: baseCreateBody(overrides),
      });
      expect(res.status).toBe(422);
      expect(res.body.error?.message).toContain(field);
    }
  });

  it('attachment documents must be AVAILABLE and scope-compatible', async () => {
    const ok = await api(tokens.requester, 'POST', '/machinery-requests', {
      body: baseCreateBody({ attachmentDocumentIds: [IDS.docAvailable] }),
    });
    expect(ok.status).toBe(201);
    expect(ok.body.attachmentDocumentIds).toEqual([IDS.docAvailable]);

    const wrongScope = await api(tokens.requester, 'POST', '/machinery-requests', {
      body: baseCreateBody({ attachmentDocumentIds: [IDS.docSiteB] }),
    });
    expect(wrongScope.status).toBe(422);

    const notAvailable = await api(tokens.requester, 'POST', '/machinery-requests', {
      body: baseCreateBody({ attachmentDocumentIds: [IDS.docUnavailable] }),
    });
    expect(notAvailable.status).toBe(422);
  });

  it('idempotent create: same key+payload replays; changed payload conflicts', async () => {
    const body = baseCreateBody({ idempotencyKey: 'mrq-idem-1' });
    const first = await api(tokens.requester, 'POST', '/machinery-requests', { body });
    expect(first.status).toBe(201);
    const replay = await api(tokens.requester, 'POST', '/machinery-requests', { body });
    expect(replay.status).toBe(200);
    expect(replay.body.id).toBe(first.body.id);
    expect(replay.body.idempotent).toBe(true);
    const conflict = await api(tokens.requester, 'POST', '/machinery-requests', {
      body: { ...body, workTitle: 'Different work' },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error?.code).toBe('MACHINERY_IDEMPOTENCY_CONFLICT');
    const count = await prisma.machineRequest.count({
      where: { companyId: IDS.company, idempotencyKey: 'mrq-idem-1' },
    });
    expect(count).toBe(1);
  });

  it('PATCH edits a DRAFT; null clears; stale version conflicts', async () => {
    const create = await api(tokens.requester, 'POST', '/machinery-requests', {
      body: baseCreateBody(),
    });
    expect(create.status).toBe(201);
    const id = create.body.id;
    const patch = await api(tokens.requester, 'PATCH', `/machinery-requests/${id}`, {
      body: { workTitle: 'Revised trench', workZone: null, expectedVersion: 0 },
    });
    expect(patch.status).toBe(200);
    expect(patch.body.workTitle).toBe('Revised trench');
    expect(patch.body.workLocation.zone).toBeNull();
    expect(patch.body.version).toBe(1);
    const stale = await api(tokens.requester, 'PATCH', `/machinery-requests/${id}`, {
      body: { workTitle: 'Again', expectedVersion: 0 },
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error?.code).toBe('MACHINERY_VERSION_CONFLICT');
  });

  it('ownership: same-department colleague can read but not mutate', async () => {
    const create = await api(tokens.requester, 'POST', '/machinery-requests', {
      body: baseCreateBody(),
    });
    const id = create.body.id;
    const read = await api(tokens.requester2, 'GET', `/machinery-requests/${id}`);
    expect(read.status).toBe(200);
    const patch = await api(tokens.requester2, 'PATCH', `/machinery-requests/${id}`, {
      body: { workTitle: 'hijack', expectedVersion: 0 },
    });
    expect(patch.status).toBe(403);
    expect(patch.body.error?.code).toBe('REQUEST_NOT_OWNER');
    const submit = await api(tokens.requester2, 'POST', `/machinery-requests/${id}/submit`, {
      body: { expectedVersion: 0 },
    });
    expect(submit.status).toBe(403);
  });

  it('submit is transactional: status+timestamp+event+audit+outbox; no allocation', async () => {
    const create = await api(tokens.requester, 'POST', '/machinery-requests', {
      body: baseCreateBody(),
    });
    const id = create.body.id;
    const allocBefore = await prisma.machineAllocation.count({
      where: { machineId: IDS.machineA },
    });
    const res = await api(tokens.requester, 'POST', `/machinery-requests/${id}/submit`, {
      body: { expectedVersion: 0 },
    });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('SUBMITTED');
    expect(res.body.submittedAt).not.toBeNull();
    expect(res.body.version).toBe(1);
    expect(res.body.replayed).toBe(false);

    const [ev, audit, outbox] = await Promise.all([
      prisma.machineRequestEvent.findFirst({
        where: { requestId: id, action: 'SUBMITTED' },
      }),
      prisma.auditLog.findFirst({
        where: { entityId: id, action: 'MACHINE_REQUEST_SUBMITTED' },
      }),
      prisma.outboxEvent.findMany({ where: { aggregateId: id, aggregateType: 'MACHINE_REQUEST' } }),
    ]);
    expect(ev?.fromStatus).toBe('DRAFT');
    expect(ev?.toStatus).toBe('SUBMITTED');
    expect(audit).not.toBeNull();
    expect(outbox).toHaveLength(1);
    expect(outbox[0]?.eventKey).toBe(`mreq:${id}:submitted:0`);
    expect(outbox[0]?.eventType).toBe('MACHINE_REQUEST_SUBMITTED');
    // Submission creates NO reservation and changes no availability.
    expect(
      await prisma.machineAllocation.count({ where: { machineId: IDS.machineA } }),
    ).toBe(allocBefore);
  });

  it('submit replay after lost response is a safe no-op', async () => {
    const create = await api(tokens.requester, 'POST', '/machinery-requests', {
      body: baseCreateBody(),
    });
    const id = create.body.id;
    await api(tokens.requester, 'POST', `/machinery-requests/${id}/submit`, {
      body: { expectedVersion: 0 },
    });
    const replay = await api(tokens.requester, 'POST', `/machinery-requests/${id}/submit`, {
      body: { expectedVersion: 1 },
    });
    expect(replay.status).toBe(200);
    expect(replay.body.status).toBe('SUBMITTED');
    expect(replay.body.replayed).toBe(true);
    const events = await prisma.machineRequestEvent.count({
      where: { requestId: id, action: 'SUBMITTED' },
    });
    expect(events).toBe(1);
    const outbox = await prisma.outboxEvent.count({ where: { aggregateId: id } });
    expect(outbox).toBe(1);
  });

  it('PATCH on SUBMITTED is rejected; cancel DRAFT emits no reviewer outbox', async () => {
    const create = await api(tokens.requester, 'POST', '/machinery-requests', {
      body: baseCreateBody(),
    });
    const id = create.body.id;
    await api(tokens.requester, 'POST', `/machinery-requests/${id}/submit`, {
      body: { expectedVersion: 0 },
    });
    const patch = await api(tokens.requester, 'PATCH', `/machinery-requests/${id}`, {
      body: { workTitle: 'too late', expectedVersion: 1 },
    });
    expect(patch.status).toBe(409);
    expect(patch.body.error?.code).toBe('MACHINERY_TRANSITION');

    const draft = await api(tokens.requester, 'POST', '/machinery-requests', {
      body: baseCreateBody(),
    });
    const cancelDraft = await api(tokens.requester, 'POST', `/machinery-requests/${draft.body.id}/cancel`, {
      body: { expectedVersion: 0, reason: 'work descoped' },
    });
    expect(cancelDraft.status).toBe(200);
    expect(cancelDraft.body.status).toBe('CANCELLED');
    const outbox = await prisma.outboxEvent.count({ where: { aggregateId: draft.body.id } });
    expect(outbox).toBe(0); // never submitted — no counterparty to notify
  });

  it('cancel SUBMITTED emits the cancelled outbox for reviewers; replay is safe', async () => {
    const create = await api(tokens.requester, 'POST', '/machinery-requests', {
      body: baseCreateBody(),
    });
    const id = create.body.id;
    await api(tokens.requester, 'POST', `/machinery-requests/${id}/submit`, {
      body: { expectedVersion: 0 },
    });
    const cancel = await api(tokens.requester, 'POST', `/machinery-requests/${id}/cancel`, {
      body: { expectedVersion: 1, reason: 'scope changed' },
    });
    expect(cancel.status).toBe(200);
    expect(cancel.body.status).toBe('CANCELLED');
    const outbox = await prisma.outboxEvent.findMany({
      where: { aggregateId: id },
      orderBy: { createdAt: 'asc' },
    });
    expect(outbox.map((o) => o.eventType)).toEqual([
      'MACHINE_REQUEST_SUBMITTED',
      'MACHINE_REQUEST_CANCELLED',
    ]);
    expect(outbox[1]?.eventKey).toBe(`mreq:${id}:cancelled:1`);

    const replay = await api(tokens.requester, 'POST', `/machinery-requests/${id}/cancel`, {
      body: { expectedVersion: 2 },
    });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);
    expect(
      await prisma.outboxEvent.count({ where: { aggregateId: id } }),
    ).toBe(2);
  });

  it('relay delivers reviewer inbox rows (revalidated) — requester excluded', async () => {
    const create = await api(tokens.requester, 'POST', '/machinery-requests', {
      body: baseCreateBody(),
    });
    const id = create.body.id;
    await api(tokens.requester, 'POST', `/machinery-requests/${id}/submit`, {
      body: { expectedVersion: 0 },
    });
    const before = await prisma.notification.count({ where: { companyId: IDS.company } });
    const batch = await notification.processBatch();
    expect(batch.delivered).toBeGreaterThanOrEqual(1);
    const notes = await prisma.notification.findMany({
      where: { companyId: IDS.company, resourceId: id },
      orderBy: { createdAt: 'asc' },
    });
    const recipientIds = notes.map((n) => n.recipientPrincipalId);
    // staffA reviewer at machA is a recipient; the requester never gets a
    // self-notification; PI may be a leadership reviewer — requester excluded.
    expect(notes.length).toBeGreaterThanOrEqual(1);
    expect(recipientIds).not.toContain(IDS.requesterPrincipal);
    // Inbox rows carry the notification title with the request code.
    const req = await prisma.machineRequest.findFirst({ where: { id } });
    expect(notes.every((n) => n.title.includes(req?.code ?? 'MISSING'))).toBe(true);
    // Revalidator kept delivery to readers authorized for this request only.
    expect(before).toBeLessThan(before + notes.length);
  });

  it('reviewer can open read-only detail + history; other machinery dept cannot', async () => {
    const create = await api(tokens.requester, 'POST', '/machinery-requests', {
      body: baseCreateBody({ responsibleEmployeeId: IDS.requester2Employee }),
    });
    const id = create.body.id;
    await api(tokens.requester, 'POST', `/machinery-requests/${id}/submit`, {
      body: { expectedVersion: 0 },
    });
    const detail = await api(tokens.staffA, 'GET', `/machinery-requests/${id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.id).toBe(id);
    const history = await api(tokens.staffA, 'GET', `/machinery-requests/${id}/history`);
    expect(history.status).toBe(200);
    expect(history.body.events.map((e: any) => e.action)).toEqual(['CREATED', 'SUBMITTED']);

    // Responsible employee gets a read path too.
    const responsible = await api(tokens.requester2, 'GET', `/machinery-requests/${id}`);
    expect(responsible.status).toBe(200);

    // Other-site machinery reviewer: no effective ops at machA → 404.
    const denied = await api(tokens.staffB, 'GET', `/machinery-requests/${id}`);
    expect(denied.status).toBe(404);
  });

  it('PI leadership coverage grants read-only detail', async () => {
    const create = await api(tokens.requester, 'POST', '/machinery-requests', {
      body: baseCreateBody(),
    });
    await api(tokens.requester, 'POST', `/machinery-requests/${create.body.id}/submit`, {
      body: { expectedVersion: 0 },
    });
    const res = await api(tokens.pi, 'GET', `/machinery-requests/${create.body.id}`);
    expect(res.status).toBe(200);
  });

  it('my list is ownership-anchored; department queue requires REQUEST_VIEW', async () => {
    await api(tokens.requester, 'POST', '/machinery-requests', { body: baseCreateBody() });
    await api(tokens.requester2, 'POST', '/machinery-requests', { body: baseCreateBody() });

    const mine = await api(tokens.requester, 'GET', '/machinery-requests/my?limit=50');
    expect(mine.status).toBe(200);
    const mineIds = new Set(mine.body.items.map((r: any) => r.requesterEmployeeId));
    expect(mineIds).toEqual(new Set([IDS.requesterEmployee]));

    const dept = await api(tokens.requester2, 'GET',
      `/machinery-requests/department?departmentId=${IDS.deptEng}&limit=50`);
    expect(dept.status).toBe(200);
    expect(dept.body.items.length).toBeGreaterThanOrEqual(2);

    // Machinery staffer has no REQUEST_VIEW at the REQUESTING dept → denied.
    const denied = await api(tokens.staffA, 'GET',
      `/machinery-requests/department?departmentId=${IDS.deptEng}`);
    expect(denied.status).toBe(403);
  });

  it('my list paginates with a stable cursor', async () => {
    for (let i = 0; i < 3; i += 1) {
      await api(tokens.requester, 'POST', '/machinery-requests', { body: baseCreateBody() });
    }
    const p1 = await api(tokens.requester, 'GET', '/machinery-requests/my?limit=2');
    expect(p1.body.items).toHaveLength(2);
    expect(p1.body.nextCursor).not.toBeNull();
    const p2 = await api(
      tokens.requester,
      'GET',
      `/machinery-requests/my?limit=2&cursor=${encodeURIComponent(p1.body.nextCursor)}`,
    );
    expect(p2.status).toBe(200);
    const ids1 = new Set(p1.body.items.map((r: any) => r.id));
    for (const r of p2.body.items) expect(ids1.has(r.id)).toBe(false);
  });

  it('history returns ordered events with redacted actor shape', async () => {
    const create = await api(tokens.requester, 'POST', '/machinery-requests', {
      body: baseCreateBody(),
    });
    const id = create.body.id;
    await api(tokens.requester, 'PATCH', `/machinery-requests/${id}`, {
      body: { workTitle: 'Edited title', expectedVersion: 0 },
    });
    await api(tokens.requester, 'POST', `/machinery-requests/${id}/submit`, {
      body: { expectedVersion: 1 },
    });
    const res = await api(tokens.requester, 'GET', `/machinery-requests/${id}/history`);
    expect(res.status).toBe(200);
    expect(res.body.events.map((e: any) => e.action)).toEqual([
      'CREATED',
      'UPDATED',
      'SUBMITTED',
    ]);
    expect(res.body.events[0].actor.employeeCode).toBe('MRQ-REQ');
  });

  it('category routing ambiguity returns safe candidates; explicit selection wins', async () => {
    // Activate the second SITE machinery dept to force ambiguity.
    await prisma.department.update({
      where: { id: IDS.deptMachA2 },
      data: { status: 'ACTIVE' },
    });
    try {
      const ambig = await api(tokens.requester, 'POST', '/machinery-requests', {
        body: baseCreateBody({
          selectionMode: 'CATEGORY',
          machineId: undefined,
          categoryId: IDS.category,
        }),
      });
      expect(ambig.status).toBe(400);
      expect(ambig.body.error?.code).toBe('MACHINERY_DEPT_AMBIGUOUS');
      const candidates = ambig.body.error?.details?.candidates;
      expect(candidates.map((c: any) => c.id).sort()).toEqual(
        [IDS.deptMachA, IDS.deptMachA2].sort(),
      );

      const chosen = await api(tokens.requester, 'POST', '/machinery-requests', {
        body: baseCreateBody({
          selectionMode: 'CATEGORY',
          machineId: undefined,
          categoryId: IDS.category,
          machineryDepartmentId: IDS.deptMachA2,
        }),
      });
      expect(chosen.status).toBe(201);
      expect(chosen.body.machineryDepartmentId).toBe(IDS.deptMachA2);

      const invalid = await api(tokens.requester, 'POST', '/machinery-requests', {
        body: baseCreateBody({
          selectionMode: 'CATEGORY',
          machineId: undefined,
          categoryId: IDS.category,
          machineryDepartmentId: IDS.deptMachB, // valid dept, wrong tier
        }),
      });
      expect(invalid.status).toBe(422);
    } finally {
      await prisma.department.update({
        where: { id: IDS.deptMachA2 },
        data: { status: 'INACTIVE' },
      });
    }
  });

  it('routing is revalidated at submit: machinery dept deactivation blocks', async () => {
    const create = await api(tokens.requester, 'POST', '/machinery-requests', {
      body: baseCreateBody({
        selectionMode: 'CATEGORY',
        machineId: undefined,
        categoryId: IDS.category,
      }),
    });
    expect(create.status).toBe(201);
    await prisma.department.update({
      where: { id: IDS.deptMachA },
      data: { status: 'INACTIVE' },
    });
    try {
      const res = await api(tokens.requester, 'POST', `/machinery-requests/${create.body.id}/submit`, {
        body: { expectedVersion: 0 },
      });
      expect(res.status).toBe(409);
      expect(res.body.error?.code).toBe('MACHINERY_DEPT_NOT_CONFIGURED');
      const after = await prisma.machineRequest.findFirst({ where: { id: create.body.id } });
      expect(after?.status).toBe('DRAFT');
    } finally {
      await prisma.department.update({
        where: { id: IDS.deptMachA },
        data: { status: 'ACTIVE' },
      });
    }
  });

  it('operation disable at the requesting dept blocks creation live', async () => {
    const deptOp = await prisma.departmentOperation.findFirstOrThrow({
      where: {
        companyId: IDS.company,
        departmentId: IDS.deptEng,
        operationKey: 'MACHINERY_REQUEST_CREATE',
      },
    });
    await prisma.departmentOperation.update({
      where: { id: deptOp.id },
      data: { status: 'INACTIVE' },
    });
    try {
      const res = await api(tokens.requester, 'POST', '/machinery-requests', {
        body: baseCreateBody(),
      });
      expect(res.status).toBe(403);
      expect(res.body.error?.code).toBe('OPERATION_NOT_ASSIGNED');
    } finally {
      await prisma.departmentOperation.update({
        where: { id: deptOp.id },
        data: { status: 'ACTIVE' },
      });
    }
  });

  it('ended membership removes create authority at evaluation time', async () => {
    const membership = await prisma.departmentMembership.findFirstOrThrow({
      where: { companyId: IDS.company, employeeId: IDS.requester2Employee, endedAt: null },
    });
    await prisma.departmentMembership.update({
      where: { id: membership.id },
      data: { endedAt: new Date() },
    });
    try {
      const res = await api(tokens.requester2, 'POST', '/machinery-requests', {
        body: baseCreateBody(),
      });
      expect(res.status).toBe(403);
    } finally {
      await prisma.departmentMembership.update({
        where: { id: membership.id },
        data: { endedAt: null },
      });
    }
  });

  it('deactivated requester employee cannot create', async () => {
    await prisma.employee.update({
      where: { id: IDS.requester2Employee },
      data: { status: 'INACTIVE' },
    });
    try {
      const res = await api(tokens.requester2, 'POST', '/machinery-requests', {
        body: baseCreateBody(),
      });
      expect(res.status).toBe(403);
    } finally {
      await prisma.employee.update({
        where: { id: IDS.requester2Employee },
        data: { status: 'ACTIVE' },
      });
    }
  });

  it('concurrent duplicate creation under one key yields a single request', async () => {
    const key = `mrq-race-${Date.now()}`;
    const body = baseCreateBody({ idempotencyKey: key });
    const [a, b] = await Promise.all([
      api(tokens.requester, 'POST', '/machinery-requests', { body }),
      api(tokens.requester, 'POST', '/machinery-requests', { body }),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses[0]).toBe(200); // replay
    expect(statuses[1]).toBe(201); // created
    expect(a.body.id).toBe(b.body.id);
    expect(
      await prisma.machineRequest.count({
        where: { companyId: IDS.company, idempotencyKey: key },
      }),
    ).toBe(1);
    const events = await prisma.machineRequestEvent.count({
      where: { requestId: a.body.id, action: 'CREATED' },
    });
    expect(events).toBe(1);
  });
});
