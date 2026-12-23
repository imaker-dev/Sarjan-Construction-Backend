/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-explicit-any -- Test-harness boundary: injected JSON responses flow through typed-any bodies; every behavioral assertion proves the exact response shape it reads. Src modules remain fully strict. */
/**
 * Machine inspection B1 HTTP suite — REAL buildApp wiring with REAL login,
 * REAL role-based authorization (no mocked authorizer) and REAL ajv/strictBody
 * validation. Complements machine-inspection-b1.test.ts (service-level, 42
 * tests) by proving end-to-end:
 *
 *  - auth gates: unauthenticated requests rejected; cross-tenant isolation.
 *  - strictBody: unknown/server-owned fields rejected top-level AND nested.
 *  - transport validation: enums, UUIDs, idempotency-key length, revision ints.
 *  - the complete workflow through HTTP: create → claim → start → draft →
 *    submit → review → placement/damage/hold/readiness surfaces.
 */
import { approveApplicability } from './helpers/competency-applicability.js';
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
import { OperationAssignmentService } from '../../src/modules/operation/assignment.js';
import { resolveTestDbUrl } from './test-db-url.js';
import { resolveTestRedisUrl } from './test-redis-url.js';

const PASSWORD = 'InspHttp123!';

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
  deptMachA: '',
  deptSafetyA: '',
  category: '',
  machineA: '',
};
const tokens = { owner: '', inspector: '', inspector2: '', reviewer: '', pi: '', other: '' };
const employees = { owner: '', inspector: '', inspector2: '', reviewer: '' };

interface Res {
  status: number;
  body: any;
}

async function api(
  token: string | null,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE' | 'PUT',
  path: string,
  opts: { body?: unknown; companyId?: string } = {},
): Promise<Res> {
  const headers: Record<string, string> = {};
  if (token !== null) headers.authorization = `Bearer ${token}`;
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
    },
  });
}

async function makeCustomRole(companyId: string, key: string, perms: string[]): Promise<string> {
  const role = await prisma.role.create({
    data: { companyId, key, name: key, isSystem: false },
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

async function makeEmployee(companyId: string, principalId: string, code: string): Promise<string> {
  const emp = await prisma.employee.create({
    data: { companyId, principalId, employeeCode: code, displayName: code, status: 'ACTIVE' },
  });
  return emp.id;
}

const passAnswers = (itemKeys: string[]) =>
  itemKeys.map((itemKey) => ({ itemKey, answer: 'PASS' }));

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
      JWT_SECRET: 'mib-http-secret-mib-http-secret-mib-http-42',
      NOTIFICATIONS_WORKER: 'off',
      APP_BASE_URL: 'http://localhost:3000',
      CLAIM_URL_ORIGINS: 'http://localhost:3000',
    },
  });
  await app.redis.connect();

  const company = await prisma.company.create({
    data: { code: 'MIB-H', name: 'Inspection HTTP Co' },
  });
  IDS.company = company.id;
  const companyB = await prisma.company.create({ data: { code: 'MIB-HX', name: 'Other Co' } });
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

  // Machinery + genuine Safety departments at siteA.
  const deptMach = await prisma.department.create({
    data: {
      companyId: company.id,
      scopeType: 'SITE',
      siteId: siteA.id,
      code: 'MCH-A',
      name: 'Machinery A',
      status: 'ACTIVE',
      category: 'MACHINERY',
    },
  });
  IDS.deptMachA = deptMach.id;
  await prisma.departmentOperation.createMany({
    data: MACHINERY_OPERATION_BUNDLE_CURRENT.map((operationKey) => ({
      companyId: company.id,
      departmentId: deptMach.id,
      operationKey,
    })),
  });
  const deptSafety = await prisma.department.create({
    data: {
      companyId: company.id,
      scopeType: 'SITE',
      siteId: siteA.id,
      code: 'SAF-A',
      name: 'Safety A',
      status: 'ACTIVE',
      category: 'SAFETY',
    },
  });
  IDS.deptSafetyA = deptSafety.id;

  const cat = await prisma.machineryCategory.create({
    data: {
      companyId: company.id,
      key: 'excavator',
      name: 'Excavator',
      descriptor: {},
      reviewPolicy: {},
      status: 'PUBLISHED',
    },
  });
  IDS.category = cat.id;
  const machine = await prisma.machine.create({
    data: {
      companyId: company.id,
      code: 'EXC-H-1',
      departmentId: deptMach.id,
      siteId: siteA.id,
      projectId: projectA.id,
      categoryId: cat.id,
      categoryRevision: 1,
      ownershipType: 'COMPANY_OWNED',
      name: 'Excavator H1',
      manufacturer: 'Caterpillar',
      model: '320D',
      idempotencyKey: `mibh-${Math.random().toString(36).slice(2)}`,
      idempotencyFingerprint: ''.padEnd(64, 'f'),
      status: 'REGISTERED',
      registerState: 'ACTIVE_ENTRY',
    },
  });
  IDS.machineA = machine.id;

  // --- actors ---
  const ownerPid = await makePrincipal('mib-owner@test.local');
  const ownerRole = await makeRole(company.id, 'COMPANY_OWNER');
  await assignRole(ownerPid, ownerRole, company.id, { scopeType: 'COMPANY' });
  employees.owner = await makeEmployee(company.id, ownerPid, 'MIB-OWNER');
  await prisma.departmentMembership.create({
    data: {
      companyId: company.id,
      employeeId: employees.owner,
      departmentId: deptMach.id,
      isPrimary: false,
    },
  });
  tokens.owner = await login('mib-owner@test.local');

  // Inspector: genuine SAFETY member — never a machinery member — holding
  // cross-department inspection operation grants at the machinery department.
  const inspPid = await makePrincipal('mib-insp@test.local');
  const inspRole = await makeCustomRole(company.id, 'SAFETY_INSPECTOR', ['MACHINERY_MACHINE_READ']);
  await assignRole(inspPid, inspRole, company.id, { scopeType: 'SITE', siteId: siteA.id });
  employees.inspector = await makeEmployee(company.id, inspPid, 'MIB-INSP');
  await prisma.departmentMembership.create({
    data: {
      companyId: company.id,
      employeeId: employees.inspector,
      departmentId: deptSafety.id,
      isPrimary: true,
    },
  });
  // Verified, unexpired qualification evidence: acceptance of competency-pinned
  // verdicts is evidence-gated (B1 hardening F7) — never inferred from grants.
  for (const docType of ['TRADE_CERTIFICATE', 'OPERATOR_LICENSE'] as const) {
    const certDoc = await prisma.document.create({
      data: {
        companyId: company.id,
        storageKey: `mibh-cert-${docType.toLowerCase()}`,
        originalFileName: 'cert.pdf',
        status: 'AVAILABLE',
        scopeType: 'COMPANY',
        uploadedByPrincipalId: inspPid,
      },
    });
    const empDoc = await prisma.employeeDocument.create({
      data: {
        companyId: company.id,
        employeeId: employees.inspector,
        documentId: certDoc.id,
        documentType: docType,
        title: `${docType} fixture certificate`,
        verificationStatus: 'VERIFIED',
        verifiedByPrincipalId: inspPid,
        verifiedAt: new Date(),
        expiryDate: new Date(Date.now() + 365 * 24 * 3600 * 1000),
      },
    });
    // Reviewed applicability — verified evidence alone never suffices.
    await approveApplicability(prisma, {
      companyId: company.id,
      employeeId: employees.inspector,
      competency: 'TRAINED_INSPECTOR',
      employeeDocumentId: empDoc.id,
      submittedByPrincipalId: inspPid,
      reviewedByPrincipalId: ownerPid,
    });
  }
  tokens.inspector = await login('mib-insp@test.local');

  // Reviewer: machinery staff member — review/approve operations arrive
  // through the genuine machinery department bundle.
  const revPid = await makePrincipal('mib-rev@test.local');
  const revRole = await makeCustomRole(company.id, 'MACHINERY_REVIEWER', [
    'MACHINERY_MACHINE_READ',
    'MACHINERY_MACHINE_MANAGE',
    'MACHINERY_MACHINE_REVIEW',
  ]);
  await assignRole(revPid, revRole, company.id, { scopeType: 'SITE', siteId: siteA.id });
  employees.reviewer = await makeEmployee(company.id, revPid, 'MIB-REV');
  await prisma.departmentMembership.create({
    data: {
      companyId: company.id,
      employeeId: employees.reviewer,
      departmentId: deptMach.id,
      isPrimary: true,
    },
  });
  tokens.reviewer = await login('mib-rev@test.local');

  // PI at projectA — project-scoped oversight reads.
  const piPid = await makePrincipal('mib-pi@test.local');
  const piRole = await makeRole(company.id, 'PROJECT_INCHARGE');
  await assignRole(piPid, piRole, company.id, { scopeType: 'PROJECT', projectId: projectA.id });
  await makeEmployee(company.id, piPid, 'MIB-PI');
  tokens.pi = await login('mib-pi@test.local');

  // Other tenant.
  const xPid = await makePrincipal('mib-x@test.local');
  const xRole = await makeRole(companyB.id, 'COMPANY_OWNER');
  await assignRole(xPid, xRole, companyB.id, { scopeType: 'COMPANY' });
  await makeEmployee(companyB.id, xPid, 'MIB-X-1');
  tokens.other = await login('mib-x@test.local');

  // Cross-department operation grants for the safety inspector — written
  // through the real assignment service so eligibility basis/attribution
  // rows are exactly what production writes.
  const opSvc = new OperationAssignmentService(prisma, {
    assertPermission: async () => undefined,
    hasPermission: async () => true,
  });
  const ownerActor = { actorId: ownerPid, actorType: 'USER' as const };
  // Second safety inspector — the replacement in the adoption journey.
  const insp2Pid = await makePrincipal('mib-insp2@test.local');
  await assignRole(insp2Pid, await makeCustomRole(company.id, 'SAFETY_INSPECTOR_2', ['MACHINERY_MACHINE_READ']), company.id, {
    scopeType: 'SITE',
    siteId: siteA.id,
  });
  employees.inspector2 = await makeEmployee(company.id, insp2Pid, 'MIB-INSP2');
  await prisma.departmentMembership.create({
    data: {
      companyId: company.id,
      employeeId: employees.inspector2,
      departmentId: deptSafety.id,
      isPrimary: true,
    },
  });
  for (const op of [
    'MACHINERY_INSPECTION_CONDUCT',
    'MACHINERY_INSPECTION_SUBMIT',
    'MACHINERY_DEFECT_REPORT',
  ]) {
    await opSvc.assignEmployeeOperation(
      ownerActor,
      company.id,
      employees.inspector2,
      op,
      deptMach.id,
    );
  }
  {
    const certDoc = await prisma.document.create({
      data: {
        companyId: company.id,
        storageKey: 'mibh-cert-insp2-trade',
        originalFileName: 'cert2.pdf',
        status: 'AVAILABLE',
        scopeType: 'COMPANY',
        uploadedByPrincipalId: insp2Pid,
      },
    });
    const empDoc = await prisma.employeeDocument.create({
      data: {
        companyId: company.id,
        employeeId: employees.inspector2,
        documentId: certDoc.id,
        documentType: 'TRADE_CERTIFICATE',
        title: 'replacement inspector certificate',
        verificationStatus: 'VERIFIED',
        verifiedByPrincipalId: insp2Pid,
        verifiedAt: new Date(),
        expiryDate: new Date(Date.now() + 365 * 24 * 3600 * 1000),
      },
    });
    await approveApplicability(prisma, {
      companyId: company.id,
      employeeId: employees.inspector2,
      competency: 'TRAINED_INSPECTOR',
      employeeDocumentId: empDoc.id,
      submittedByPrincipalId: insp2Pid,
      reviewedByPrincipalId: ownerPid,
    });
  }
  tokens.inspector2 = await login('mib-insp2@test.local');

  for (const op of [
    'MACHINERY_INSPECTION_CONDUCT',
    'MACHINERY_INSPECTION_SUBMIT',
    'MACHINERY_DEFECT_REPORT',
  ]) {
    await opSvc.assignEmployeeOperation(
      ownerActor,
      company.id,
      employees.inspector,
      op,
      deptMach.id,
    );
  }

  // Published periodic template through the real HTTP surface.
  const tplKey = `tplh-${Math.random().toString(36).slice(2, 10)}`;
  const created = await api(tokens.owner, 'POST', '/machinery/health/checklist-templates', {
    body: {
      key: tplKey,
      name: 'HTTP periodic',
      purpose: 'PERIODIC',
      scopeLevel: 'CATEGORY',
      categoryId: cat.id,
      items: [
        {
          key: 'engine_oil',
          section: 'Engine',
          check: 'Engine oil level',
          responseType: 'PASS_FAIL',
          required: true,
          naAllowed: false,
          severity: 'MAJOR',
          holdEffect: 'NONE',
          competency: 'TRAINED_INSPECTOR',
        },
        {
          key: 'travel_alarm',
          section: 'Safety',
          check: 'Travel alarm works',
          responseType: 'PASS_FAIL',
          required: true,
          naAllowed: false,
          severity: 'CRITICAL',
          holdEffect: 'ON_FAIL',
          competency: 'TRAINED_INSPECTOR',
        },
      ],
    },
  });
  if (created.status !== 201)
    throw new Error(`template create: ${created.status} ${JSON.stringify(created.body)}`);
  const pub = await api(
    tokens.owner,
    'POST',
    `/machinery/health/checklist-templates/${created.body.id}/publish`,
    {
      body: { expectedVersion: created.body.version },
    },
  );
  if (pub.status !== 200)
    throw new Error(`template publish: ${pub.status} ${JSON.stringify(created.body)}`);
}, 180_000);

afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
  await pool.end();
});

// ---------------------------------------------------------------------------
// Shared workflow helpers
// ---------------------------------------------------------------------------
async function createDeptTask(token: string, key: string): Promise<any> {
  const res = await api(token, 'POST', '/machinery/inspection/tasks', {
    body: {
      machineId: IDS.machineA,
      purpose: 'PERIODIC',
      assignmentMode: 'DEPARTMENT',
      assignedDepartmentId: IDS.deptSafetyA,
      instructions: 'HTTP integration inspection',
      idempotencyKey: key,
    },
  });
  if (res.status !== 200 && res.status !== 201) {
    throw new Error(`createTask failed: ${res.status} ${JSON.stringify(res.body)}`);
  }
  return res.body.task ?? res.body;
}

async function claimedStartedReport(key: string): Promise<{ task: any; report: any }> {
  const created = await createDeptTask(tokens.owner, key);
  const task = created.task ?? created;
  const claim = await api(
    tokens.inspector,
    'POST',
    `/machinery/inspection/tasks/${task.id}/claim`,
    {
      body: { expectedVersion: task.version },
    },
  );
  if (claim.status !== 200) throw new Error(`claim: ${claim.status} ${JSON.stringify(claim.body)}`);
  const claimedTask = claim.body.task ?? claim.body;
  const start = await api(
    tokens.inspector,
    'POST',
    `/machinery/inspection/tasks/${task.id}/start`,
    {
      body: { expectedVersion: claimedTask.version },
    },
  );
  if (start.status !== 200 && start.status !== 201)
    throw new Error(`start: ${start.status} ${JSON.stringify(start.body)}`);
  return { task: start.body.task ?? task, report: start.body.report };
}

maybe('machine inspection B1 HTTP', () => {
  // ---------------------------------------------------------------------
  describe('auth gates and tenant isolation', () => {
    it('unauthenticated requests are rejected at the gate', async () => {
      const res = await api(null, 'GET', '/machinery/inspection/my-tasks');
      expect(res.status).toBe(401);
    });

    it('other-tenant tokens cannot read company A tasks', async () => {
      const task = await createDeptTask(
        tokens.owner,
        `mibh-iso-${Math.random().toString(36).slice(2, 10)}`,
      );
      const res = await api(tokens.other, 'GET', `/machinery/inspection/tasks/${task.id}`, {
        companyId: IDS.company,
      });
      expect([403, 404]).toContain(res.status);
    });

    it('other-tenant tokens cannot create tasks against company A machines', async () => {
      const res = await api(tokens.other, 'POST', '/machinery/inspection/tasks', {
        companyId: IDS.company,
        body: {
          machineId: IDS.machineA,
          purpose: 'PERIODIC',
          assignmentMode: 'DEPARTMENT',
          assignedDepartmentId: IDS.deptSafetyA,
          idempotencyKey: 'mibh-xcreate-1',
        },
      });
      expect([403, 404]).toContain(res.status);
    });
  });

  // ---------------------------------------------------------------------
  describe('strictBody + transport validation through real ajv', () => {
    it('unknown top-level field on task creation is rejected, not stripped', async () => {
      const res = await api(tokens.owner, 'POST', '/machinery/inspection/tasks', {
        body: {
          machineId: IDS.machineA,
          purpose: 'PERIODIC',
          assignmentMode: 'DEPARTMENT',
          assignedDepartmentId: IDS.deptSafetyA,
          idempotencyKey: 'mibh-strict-1',
          unexpectedField: true,
        },
      });
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).toContain('unexpectedField');
    });

    it('server-owned fields are never client-writable', async () => {
      for (const field of ['status', 'companyId', 'version', 'reportId']) {
        const res = await api(tokens.owner, 'POST', '/machinery/inspection/tasks', {
          body: {
            machineId: IDS.machineA,
            purpose: 'PERIODIC',
            assignmentMode: 'DEPARTMENT',
            assignedDepartmentId: IDS.deptSafetyA,
            idempotencyKey: `mibh-srv-${field}`,
            [field]: field === 'version' ? 3 : 'x',
          },
        });
        expect(res.status).toBe(400);
      }
    });

    it('invalid purpose enum is rejected', async () => {
      const res = await api(tokens.owner, 'POST', '/machinery/inspection/tasks', {
        body: {
          machineId: IDS.machineA,
          purpose: 'WHENEVER',
          assignmentMode: 'DEPARTMENT',
          assignedDepartmentId: IDS.deptSafetyA,
          idempotencyKey: 'mibh-enum-1',
        },
      });
      expect(res.status).toBe(400);
    });

    it('malformed UUID path parameter is rejected with 400 not 500', async () => {
      const res = await api(tokens.owner, 'GET', '/machinery/inspection/tasks/not-a-uuid');
      expect(res.status).toBe(400);
    });

    it('nested unknown answer fields are rejected on draft save', async () => {
      const { report } = await claimedStartedReport('mibh-nest-1');
      const res = await api(
        tokens.inspector,
        'PUT',
        `/machinery/inspection/reports/${report.id}/draft`,
        {
          body: {
            expectedVersion: report.version,
            answers: [{ itemKey: 'engine_oil', answer: 'PASS', smuggled: 'x' }],
          },
        },
      );
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).toContain('smuggled');
    });

    it('machine status is never client-writable anywhere in the draft body', async () => {
      const { report } = await claimedStartedReport('mibh-nostatus-1');
      const res = await api(
        tokens.inspector,
        'PUT',
        `/machinery/inspection/reports/${report.id}/draft`,
        {
          body: { expectedVersion: report.version, machineStatus: 'OPERATIONAL' },
        },
      );
      expect(res.status).toBe(400);
    });
  });

  // ---------------------------------------------------------------------
  describe('complete workflow through authenticated HTTP', () => {
    it('manual task creation derives tenant/scope server-side', async () => {
      const res = await api(tokens.owner, 'POST', '/machinery/inspection/tasks', {
        body: {
          machineId: IDS.machineA,
          purpose: 'PERIODIC',
          assignmentMode: 'DEPARTMENT',
          assignedDepartmentId: IDS.deptSafetyA,
          instructions: 'derive everything',
          idempotencyKey: `mibh-wf-create-${Math.random().toString(36).slice(2, 10)}`,
        },
      });
      expect(res.status).toBe(200);
      const task = res.body.task ?? res.body;
      expect(task.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(task.companyId).toBe(IDS.company);
      expect(task.siteId).toBe(IDS.siteA);
      expect(task.status).toBe('OPEN');
      expect(task.assignedDepartmentId).toBe(IDS.deptSafetyA);
    });

    it('idempotent replay returns the same task, not a duplicate', async () => {
      const key = `mibh-wf-idem-${Math.random().toString(36).slice(2, 10)}`;
      const body = {
        machineId: IDS.machineA,
        purpose: 'PERIODIC',
        assignmentMode: 'DEPARTMENT',
        assignedDepartmentId: IDS.deptSafetyA,
        idempotencyKey: key,
      };
      const first = await api(tokens.owner, 'POST', '/machinery/inspection/tasks', { body });
      const second = await api(tokens.owner, 'POST', '/machinery/inspection/tasks', { body });
      const t1 = first.body.task ?? first.body;
      const t2 = second.body.task ?? second.body;
      expect(t1.id).toBe(t2.id);
    });

    it('safety inspector sees the department task and claims it through HTTP', async () => {
      const created = await createDeptTask(
        tokens.owner,
        `mibh-wf-claim-${Math.random().toString(36).slice(2, 10)}`,
      );
      const task = created.task ?? created;
      const inbox = await api(tokens.inspector, 'GET', '/machinery/inspection/department-inbox');
      expect(inbox.status).toBe(200);
      const rows = inbox.body.items ?? inbox.body.tasks ?? inbox.body;
      expect(JSON.stringify(rows)).toContain(task.id);

      const claim = await api(
        tokens.inspector,
        'POST',
        `/machinery/inspection/tasks/${task.id}/claim`,
        {
          body: { expectedVersion: task.version },
        },
      );
      expect(claim.status).toBe(200);
      const claimed = claim.body.task ?? claim.body;
      expect(claimed.status).toBe('ASSIGNED');
    });

    it('full lifecycle: claim → start → draft → submit → independent review accept', async () => {
      const { report } = await claimedStartedReport(
        `mibh-wf-full-${Math.random().toString(36).slice(2, 10)}`,
      );
      expect(report.id).toMatch(/^[0-9a-f-]{36}$/);

      const draft = await api(
        tokens.inspector,
        'PUT',
        `/machinery/inspection/reports/${report.id}/draft`,
        {
          body: {
            expectedVersion: report.version,
            answers: passAnswers(['engine_oil', 'travel_alarm']),
            meterReadingHours: '1234.5',
            fuelObservation: { method: 'PERCENTAGE', percentage: '75' },
          },
        },
      );
      expect(draft.status).toBe(200);
      const saved = draft.body.report ?? draft.body;

      const submit = await api(
        tokens.inspector,
        'POST',
        `/machinery/inspection/reports/${report.id}/submit`,
        {
          body: {
            expectedVersion: saved.version,
            declarationText: 'I certify this inspection was performed truthfully',
          },
        },
      );
      expect(submit.status).toBe(200);
      const submitted = submit.body.report ?? submit.body;
      expect(submitted.status).toBe('SUBMITTED');

      const review = await api(
        tokens.reviewer,
        'POST',
        `/machinery/inspection/reports/${report.id}/review`,
        {
          body: {
            revision: submitted.currentRevision,
            decision: 'ACCEPTED',
            notes: 'independent review — all findings verified acceptable',
          },
        },
      );
      expect(review.status).toBe(200);
      const accepted = review.body.report ?? review.body;
      expect(accepted.status).toBe('ACCEPTED');
    });

    it('inspector self-review is rejected even through real HTTP authorization', async () => {
      const { report } = await claimedStartedReport(
        `mibh-wf-self-${Math.random().toString(36).slice(2, 10)}`,
      );
      const draft = await api(
        tokens.inspector,
        'PUT',
        `/machinery/inspection/reports/${report.id}/draft`,
        {
          body: {
            expectedVersion: report.version,
            answers: passAnswers(['engine_oil', 'travel_alarm']),
          },
        },
      );
      const saved = draft.body.report ?? draft.body;
      const submit = await api(
        tokens.inspector,
        'POST',
        `/machinery/inspection/reports/${report.id}/submit`,
        {
          body: {
            expectedVersion: saved.version,
            declarationText: 'truthful inspection declaration',
          },
        },
      );
      const submitted = submit.body.report ?? submit.body;
      const review = await api(
        tokens.inspector,
        'POST',
        `/machinery/inspection/reports/${report.id}/review`,
        {
          body: {
            revision: submitted.currentRevision,
            decision: 'ACCEPTED',
            notes: 'reviewing my own work',
          },
        },
      );
      expect(review.status).toBe(403);
    });

    it('stale expectedVersion on draft save is a conflict, never a silent overwrite', async () => {
      const { report } = await claimedStartedReport(
        `mibh-wf-conf-${Math.random().toString(36).slice(2, 10)}`,
      );
      const first = await api(
        tokens.inspector,
        'PUT',
        `/machinery/inspection/reports/${report.id}/draft`,
        {
          body: { expectedVersion: report.version, answers: passAnswers(['engine_oil']) },
        },
      );
      expect(first.status).toBe(200);
      // replay with the now-stale original version
      const stale = await api(
        tokens.inspector,
        'PUT',
        `/machinery/inspection/reports/${report.id}/draft`,
        {
          body: {
            expectedVersion: report.version,
            answers: passAnswers(['engine_oil', 'travel_alarm']),
          },
        },
      );
      expect(stale.status).toBe(409);
    });

    it('full adoption journey over HTTP: reassign → conscious adoption → authorship preserved → both contributors barred from review', async () => {
      const { task, report } = await claimedStartedReport(
        `mibh-wf-adopt-${Math.random().toString(36).slice(2, 10)}`,
      );
      // original inspector records answers
      const draft = await api(
        tokens.inspector,
        'PUT',
        `/machinery/inspection/reports/${report.id}/draft`,
        {
          body: {
            expectedVersion: report.version,
            answers: passAnswers(['engine_oil', 'travel_alarm']),
          },
        },
      );
      expect(draft.status).toBe(200);

      // owner reassigns the task back to the department pool
      const taskRow = await prisma.machineInspectionTask.findFirst({
        where: { companyId: IDS.company, reportId: report.id },
      });
      const reassigned = await api(
        tokens.owner,
        'POST',
        `/machinery/inspection/tasks/${taskRow?.id ?? task.id}/reassign`,
        {
          body: {
            expectedVersion: taskRow?.version ?? task.version,
            reason: 'original inspector transferred mid-inspection',
            assignmentMode: 'DEPARTMENT',
            assignedDepartmentId: IDS.deptSafetyA,
          },
        },
      );
      expect(reassigned.status).toBe(200);
      const reassignedTask = reassigned.body.task ?? reassigned.body;

      // replacement inspector claims from the pool
      const claim2 = await api(
        tokens.inspector2,
        'POST',
        `/machinery/inspection/tasks/${taskRow?.id ?? task.id}/claim`,
        { body: { expectedVersion: reassignedTask.version } },
      );
      expect(claim2.status).toBe(200);
      const claimed2 = claim2.body.task ?? claim2.body;
      const start2 = await api(
        tokens.inspector2,
        'POST',
        `/machinery/inspection/tasks/${taskRow?.id ?? task.id}/start`,
        { body: { expectedVersion: claimed2.version } },
      );
      expect(start2.status).toBe(200);

      // plain overwrite of the original author's answer must conflict
      const current = await prisma.machineHealthReport.findFirst({ where: { id: report.id } });
      const overwrite = await api(
        tokens.inspector2,
        'PUT',
        `/machinery/inspection/reports/${report.id}/draft`,
        {
          body: {
            expectedVersion: current?.version ?? 0,
            answers: [{ itemKey: 'engine_oil', answer: 'FAIL', remarks: 'oil milky below minimum' }],
          },
        },
      );
      expect(overwrite.status).toBe(409);

      // the conscious adoption path succeeds
      const adopted = await api(
        tokens.inspector2,
        'PUT',
        `/machinery/inspection/reports/${report.id}/draft`,
        {
          body: {
            expectedVersion: current?.version ?? 0,
            answers: [{ itemKey: 'engine_oil', answer: 'FAIL', remarks: 'oil milky below minimum' }],
            adoptItemKeys: ['engine_oil'],
          },
        },
      );
      expect(adopted.status).toBe(200);

      // original authorship is preserved in the durable draft
      const afterAdopt = await prisma.machineHealthReport.findFirst({ where: { id: report.id } });
      const draftJson = afterAdopt?.draftJson as {
        answers: Record<string, { answeredByEmployeeId: string; adoptedFromEmployeeId?: string }>;
      };
      expect(draftJson.answers.engine_oil?.answeredByEmployeeId).toBe(employees.inspector2);
      expect(draftJson.answers.engine_oil?.adoptedFromEmployeeId).toBe(employees.inspector);

      // replacement submits; the revision names BOTH contributors
      const submit = await api(
        tokens.inspector2,
        'POST',
        `/machinery/inspection/reports/${report.id}/submit`,
        {
          body: {
            expectedVersion: afterAdopt?.version ?? 0,
            declarationText: 'truthful declaration by the replacement inspector',
          },
        },
      );
      expect(submit.status).toBe(200);
      const submitted = submit.body.report ?? submit.body;
      const revision = await prisma.machineHealthReportRevision.findFirst({
        where: { reportId: report.id, revision: submitted.currentRevision },
      });
      expect(revision?.contributorEmployeeIds).toContain(employees.inspector);
      expect(revision?.contributorEmployeeIds).toContain(employees.inspector2);

      // BOTH contributors are permanently barred from reviewing this revision
      for (const token of [tokens.inspector, tokens.inspector2]) {
        const barred = await api(
          token,
          'POST',
          `/machinery/inspection/reports/${report.id}/review`,
          {
            body: {
              revision: submitted.currentRevision,
              decision: 'ACCEPTED',
              notes: 'contributor attempting self-review',
            },
          },
        );
        expect(barred.status).toBe(403);
      }

      // the independent reviewer can still review — FAIL verdicts never gated
      const review = await api(
        tokens.reviewer,
        'POST',
        `/machinery/inspection/reports/${report.id}/review`,
        {
          body: {
            revision: submitted.currentRevision,
            decision: 'ACCEPTED',
            notes: 'independent review of the adopted inspection',
          },
        },
      );
      expect(review.status).toBe(200);
    });
  });

  // ---------------------------------------------------------------------
  describe('damage, holds, placement, readiness — protective surfaces', () => {
    it('critical damage report through HTTP creates a visible protective hold', async () => {
      const res = await api(
        tokens.inspector,
        'POST',
        `/machinery/inspection/machines/${IDS.machineA}/damage-reports`,
        {
          body: {
            severity: 'CRITICAL',
            description: 'boom crack observed at the base weld',
            immediateAction: 'machine parked and keys withdrawn',
            idempotencyKey: `mibh-dmg-${Math.random().toString(36).slice(2, 10)}`,
          },
        },
      );
      expect(res.status).toBe(200);
      const holds = await api(
        tokens.owner,
        'GET',
        `/machinery/inspection/machines/${IDS.machineA}/holds`,
      );
      expect(holds.status).toBe(200);
      expect(JSON.stringify(holds.body)).toContain('AUTOMATIC_CRITICAL_FINDING');
    });

    it('damage-report idempotency replay creates no parallel defect', async () => {
      const key = `mibh-dmgidem-${Math.random().toString(36).slice(2, 10)}`;
      const body = {
        severity: 'HIGH',
        description: 'hydraulic hose chafing badly',
        idempotencyKey: key,
      };
      const first = await api(
        tokens.inspector,
        'POST',
        `/machinery/inspection/machines/${IDS.machineA}/damage-reports`,
        { body },
      );
      const second = await api(
        tokens.inspector,
        'POST',
        `/machinery/inspection/machines/${IDS.machineA}/damage-reports`,
        { body },
      );
      const d1 = first.body.damageReport ?? first.body;
      const d2 = second.body.damageReport ?? second.body;
      expect(d1.id).toBe(d2.id);
    });

    it('manual hold creation is separately authority-gated', async () => {
      // the inspector holds no HOLD_APPLY operation — manual holds must fail
      const denied = await api(
        tokens.inspector,
        'POST',
        `/machinery/inspection/machines/${IDS.machineA}/holds`,
        {
          body: {
            reason: 'attempted manual hold without authority',
            idempotencyKey: `mibh-holddeny-${Math.random().toString(36).slice(2, 10)}`,
          },
        },
      );
      expect(denied.status).toBe(403);
    });

    it('placement open/close through HTTP never implies readiness', async () => {
      const open = await api(
        tokens.owner,
        'POST',
        `/machinery/inspection/machines/${IDS.machineA}/placements`,
        {
          body: {
            kind: 'WORKSHOP',
            reason: 'boom weld repair at site workshop',
            locationDescription: 'Site A workshop bay 1',
            idempotencyKey: `mibh-place-${Math.random().toString(36).slice(2, 10)}`,
          },
        },
      );
      expect(open.status).toBe(200);
      const placement = open.body.placement ?? open.body;

      const before = await api(
        tokens.owner,
        'GET',
        `/machinery/inspection/machines/${IDS.machineA}/readiness-preview`,
      );
      expect(before.status).toBe(200);

      const close = await api(
        tokens.owner,
        'POST',
        `/machinery/inspection/placements/${placement.id}/close`,
        {
          body: {
            expectedVersion: placement.version,
            closeNotes: 'repair completed and machine returned to yard',
          },
        },
      );
      expect(close.status).toBe(200);

      const after = await api(
        tokens.owner,
        'GET',
        `/machinery/inspection/machines/${IDS.machineA}/readiness-preview`,
      );
      expect(after.status).toBe(200);
      // closing the placement never upgrades the machine to READY — the
      // preview is explicitly incomplete and critical holds persist.
      expect(after.body.status ?? after.body.readiness ?? '').not.toBe('READY');
    });

    it('readiness preview is honestly incomplete — blockers and unassessed domains explicit', async () => {
      const res = await api(
        tokens.owner,
        'GET',
        `/machinery/inspection/machines/${IDS.machineA}/readiness-preview`,
      );
      expect(res.status).toBe(200);
      const text = JSON.stringify(res.body);
      // active critical holds from the damage tests must surface as blockers
      expect(text).toContain('HOLD');
      // the clearance decision itself is a B3 prerequisite, never inferred
      expect(text).toMatch(/UNASSESSED|INCOMPLETE|PREREQUISITE/i);
    });
  });

  // ---------------------------------------------------------------------
  describe('oversight reads and pagination', () => {
    it('PI reads the scoped task list through project authority', async () => {
      const res = await api(tokens.pi, 'GET', '/machinery/inspection/tasks?limit=10');
      expect(res.status).toBe(200);
    });

    it('task list paginates with a cursor contract', async () => {
      const page1 = await api(tokens.owner, 'GET', '/machinery/inspection/tasks?limit=2');
      expect(page1.status).toBe(200);
      const items1 = page1.body.items ?? page1.body.tasks ?? [];
      expect(items1.length).toBeLessThanOrEqual(2);
      const cursor = page1.body.nextCursor;
      if (cursor) {
        const page2 = await api(
          tokens.owner,
          'GET',
          `/machinery/inspection/tasks?limit=2&cursor=${encodeURIComponent(String(cursor))}`,
        );
        expect(page2.status).toBe(200);
      }
    });

    it('machine health-history endpoint answers for authorized readers', async () => {
      const res = await api(
        tokens.owner,
        'GET',
        `/machinery/inspection/machines/${IDS.machineA}/health-history`,
      );
      expect(res.status).toBe(200);
    });

    it('settings round-trips through PUT/GET', async () => {
      const get1 = await api(tokens.owner, 'GET', '/machinery/inspection/settings');
      expect(get1.status).toBe(200);
      const put = await api(tokens.owner, 'PUT', '/machinery/inspection/settings', {
        body: { initialReceiptDepartmentId: IDS.deptSafetyA },
      });
      expect([200, 201]).toContain(put.status);
      const get2 = await api(tokens.owner, 'GET', '/machinery/inspection/settings');
      expect(JSON.stringify(get2.body)).toContain(IDS.deptSafetyA);
    });
  });
});
