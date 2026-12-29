/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-explicit-any -- Test-harness boundary: injected JSON responses flow through one typed-any Res body; every behavioral assertion in this suite proves the exact response shape it reads. Src modules remain fully strict. */
/**
 * Managed, account-less machinery operators — HTTP + real-DB suite against
 * disposable Postgres+Redis (buildApp + real logins).
 *
 * Covers: atomic registration (employee + membership + profile + sourcing
 * engagement + audit, zero Principal/claim/role artifacts); durable
 * idempotency; the no-login invariant enforced in BOTH application code
 * (invite/resend 409 EMPLOYEE_MANAGED_NO_LOGIN) and the DB CHECK;
 * sourcing-kind validation + machine-supplied derivation; append-only
 * engagement history with supersede/close; site-scoped authorization
 * (sibling-site machinery authority never unlocks another site's managed
 * operator); and the work-derivation read surface — actual work ∩
 * assignment intervals, changeovers, overnight splits, overlaps,
 * provisional ongoing jobs, cancelled bookings, incomplete legacy
 * evidence, and engine-hour vs recorded-minute separation.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import { passwordService } from '../../src/modules/identity/password.js';
import { TENANT_ROLE_TEMPLATES } from '../../src/modules/setup/role-templates.js';
import { MACHINERY_OPERATION_BUNDLE_CURRENT } from '../../src/modules/setup/machinery-bundle.js';
import { reconcileRequesterDepartmentOps } from '../../src/modules/setup/reconcile.js';
import { resolveTestDbUrl } from './test-db-url.js';
import { resolveTestRedisUrl } from './test-redis-url.js';

const PASSWORD = 'MOPass123!';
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
  staffEmployeeA: '',
  staffPrincipalA: '',
  staffEmployeeB: '',
  piEmployee: '',
};

const tokens = { staffA: '', staffB: '', pi: '', admin: '', rival: '' };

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
  const role = await prisma.role.create({
    data: { companyId, key, name: key, isSystem: true },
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

async function makeRoleWith(companyId: string, key: string, perms: string[]): Promise<string> {
  const role = await prisma.role.create({
    data: { companyId, key, name: key },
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

let machineSeq = 0;
async function makeMachine(siteId: string, deptId: string, over: Record<string, unknown> = {}) {
  machineSeq += 1;
  return prisma.machine.create({
    data: {
      companyId: IDS.company,
      code: `MO-M${machineSeq}`,
      departmentId: deptId,
      siteId,
      projectId: IDS.projectA,
      categoryId: IDS.category,
      categoryRevision: 1,
      ownershipType: 'COMPANY_OWNED',
      name: `MO Fixture ${machineSeq}`,
      status: 'REGISTERED',
      registerState: 'ACTIVE_ENTRY',
      hasHourMeter: true,
      idempotencyKey: `mo-m${machineSeq}-${Date.now()}`,
      idempotencyFingerprint: `fp-${machineSeq}`,
      ...over,
    },
  });
}

let allocSeq = 0;
/** Direct allocation fixture — the work-derivation surface reads
 *  allocations + operator events, so deterministic rows exercise exactly
 *  the read semantics under test. */
async function makeAllocation(over: {
  siteId?: string;
  status?: string;
  operatorEmployeeId?: string | null;
  reservedStartAt?: Date;
  reservedEndAt?: Date;
  workStartedAt?: Date | null;
  workFinishedAt?: Date | null;
  machineId?: string;
}) {
  allocSeq += 1;
  const start = over.reservedStartAt ?? new Date(Date.now() - 10 * HOUR);
  const end = over.reservedEndAt ?? new Date(start.getTime() + 8 * HOUR);
  const machineId =
    over.machineId ?? (await makeMachine(over.siteId ?? IDS.siteA, IDS.deptMachA)).id;
  return prisma.machineAllocation.create({
    data: {
      companyId: IDS.company,
      code: `MO-A${allocSeq}`,
      machineId,
      siteId: over.siteId ?? IDS.siteA,
      projectId: IDS.projectA,
      requestingDepartmentId: IDS.deptMachA,
      machineryDepartmentId: IDS.deptMachA,
      status: (over.status ?? 'IN_USE') as never,
      operatorEmployeeId: over.operatorEmployeeId ?? null,
      reservedStartAt: start,
      reservedEndAt: end,
      effectiveStartAt: start,
      effectiveEndAt: end,
      workStartedAt: over.workStartedAt === undefined ? null : over.workStartedAt,
      workFinishedAt: over.workFinishedAt === undefined ? null : over.workFinishedAt,
      // Production truth: the allocation row always predates its work —
      // legacy attribution bounds at createdAt, so fixtures keep it honest.
      createdAt: start,
    },
  });
}

async function operatorEvent(
  allocationId: string,
  action: string,
  payload: {
    previousOperatorEmployeeId?: string | null;
    newOperatorEmployeeId?: string | null;
    effectiveAt?: Date | null;
  },
  at: Date,
) {
  return prisma.machineAllocationEvent.create({
    data: {
      companyId: IDS.company,
      allocationId,
      action,
      payloadJson: {
        previousOperatorEmployeeId: payload.previousOperatorEmployeeId ?? null,
        newOperatorEmployeeId: payload.newOperatorEmployeeId ?? null,
        effectiveAt: payload.effectiveAt?.toISOString() ?? null,
      },
      createdAt: at,
    },
  });
}

const key = () => `mo-k-${Math.random().toString(36).slice(2, 14)}`;

function managedBody(over: Record<string, unknown> = {}) {
  return {
    displayName: 'Ramesh Operator',
    engagementType: 'DAILY_WAGE',
    contactPhone: '+91-9800000001',
    managingDepartmentId: IDS.deptMachA,
    siteId: IDS.siteA,
    sourceKind: 'COMPANY_EMPLOYED',
    engagementStartDate: '2026-01-05',
    idempotencyKey: key(),
    ...over,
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
      LOG_LEVEL: process.env.MO_LOG_LEVEL ?? 'silent',
      DATABASE_URL: url,
      REDIS_HOST: '127.0.0.1',
      REDIS_PORT: redisParsed.port,
      JWT_SECRET: 'mo-http-secret-mo-http-secret-mo-http-secret-42',
      NOTIFICATIONS_WORKER: 'off',
      APP_BASE_URL: 'http://localhost:3000',
      CLAIM_URL_ORIGINS: 'http://localhost:3000',
    },
  });
  await app.redis.connect();

  const company = await prisma.company.create({ data: { code: 'MO-C', name: 'MO Co' } });
  IDS.company = company.id;
  const companyB = await prisma.company.create({ data: { code: 'MO-X', name: 'Rival' } });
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

  const mkMachDept = async (code: string, siteId: string) => {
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
    return dept;
  };
  const deptMachA = await mkMachDept('MCH-A', siteA.id);
  IDS.deptMachA = deptMachA.id;
  const deptMachB = await mkMachDept('MCH-B', siteB.id);
  IDS.deptMachB = deptMachB.id;

  const staffRole = await makeRole(company.id, 'MACHINERY_STAFF');

  // Site-A machinery staff — the managing actor.
  const staffPidA = await makePrincipal('mo-staffa@test.local');
  IDS.staffPrincipalA = staffPidA;
  await assignRole(staffPidA, staffRole, company.id, { scopeType: 'SITE', siteId: siteA.id });
  IDS.staffEmployeeA = await makeEmployee(company.id, staffPidA, 'MO-STAFF-A');
  await prisma.departmentMembership.create({
    data: {
      companyId: company.id,
      employeeId: IDS.staffEmployeeA,
      departmentId: IDS.deptMachA,
      isPrimary: true,
    },
  });
  tokens.staffA = await login('mo-staffa@test.local');

  // Site-B machinery staff — sibling site, same op bundle, must NOT reach
  // site-A managed operators.
  const staffPidB = await makePrincipal('mo-staffb@test.local');
  await assignRole(staffPidB, staffRole, company.id, { scopeType: 'SITE', siteId: siteB.id });
  IDS.staffEmployeeB = await makeEmployee(company.id, staffPidB, 'MO-STAFF-B');
  await prisma.departmentMembership.create({
    data: {
      companyId: company.id,
      employeeId: IDS.staffEmployeeB,
      departmentId: IDS.deptMachB,
      isPrimary: true,
    },
  });
  tokens.staffB = await login('mo-staffb@test.local');

  // Project Incharge — leadership covers all of project A's sites.
  const piRole = await makeRole(company.id, 'PROJECT_INCHARGE');
  const piPid = await makePrincipal('mo-pi@test.local');
  await assignRole(piPid, piRole, company.id, { scopeType: 'PROJECT', projectId: projectA.id });
  IDS.piEmployee = await makeEmployee(company.id, piPid, 'MO-PI');
  tokens.pi = await login('mo-pi@test.local');

  // Company admin — invite-capable, for the no-login refusal proof.
  const adminPid = await makePrincipal('mo-admin@test.local');
  const adminRole = await makeRoleWith(company.id, 'MO-ADMIN', [
    'EMPLOYEE_INVITE',
    'MACHINERY_REQUEST_PORTAL',
    'EMPLOYEE_READ',
  ]);
  await assignRole(adminPid, adminRole, company.id, { scopeType: 'COMPANY' });
  await makeEmployee(company.id, adminPid, 'MO-ADMIN');
  tokens.admin = await login('mo-admin@test.local');

  // Rival-company principal.
  const xPid = await makePrincipal('mo-x@test.local');
  const xRole = await makeRoleWith(companyB.id, 'MO-X-OWNER', ['MACHINERY_REQUEST_PORTAL']);
  await assignRole(xPid, xRole, companyB.id, { scopeType: 'COMPANY' });
  await makeEmployee(companyB.id, xPid, 'MO-X-1');
  tokens.rival = await login('mo-x@test.local');

  await reconcileRequesterDepartmentOps(prisma);
});

afterAll(async () => {
  try {
    await prisma.company.deleteMany({ where: { code: { in: ['MO-C', 'MO-X'] } } });
  } catch {
    // best-effort — disposable DB is recreated per suite run
  }
  await app.close();
  await prisma.$disconnect();
  await pool.end();
});

// ==================================================================
// Registration — atomic identity, no account artifacts
// ==================================================================
maybe('managed registration', () => {
  it('creates employee + profile + engagement + membership atomically — no Principal, claim, or role', async () => {
    const res = await api(tokens.staffA, 'POST', '/machinery-operators/managed', {
      body: managedBody(),
    });
    expect(res.status).toBe(201);
    expect(res.body.created).toBe(true);
    expect(res.body.replayed).toBe(false);
    const empId = res.body.employee.id as string;
    expect(res.body.employee.principalId).toBeNull();
    expect(res.body.employee.workerClass).toBe('MANAGED_WORKER');
    expect(res.body.employee.loginCapable).toBe(false);
    expect(res.body.employee.employeeCode).toMatch(/\S+/);
    expect(res.body.profile.tier).toBe('RESTRICTED');
    expect(res.body.profile.managedWorker).toBe(true);
    expect(res.body.engagement.sourceKind).toBe('COMPANY_EMPLOYED');
    expect(res.body.engagement.status).toBe('OPEN');
    expect(res.body.engagement.siteId).toBe(IDS.siteA);
    expect(res.body.engagement.managingDepartmentId).toBe(IDS.deptMachA);

    const [claimTokens, membership] = await Promise.all([
      prisma.claimToken.count({ where: { companyId: IDS.company, employeeId: empId } }),
      prisma.departmentMembership.findFirst({
        where: { companyId: IDS.company, employeeId: empId, departmentId: IDS.deptMachA },
      }),
    ]);
    expect(claimTokens).toBe(0);
    expect(membership?.isPrimary).toBe(true);
    const emp = await prisma.employee.findUniqueOrThrow({ where: { id: empId } });
    expect(emp.principalId).toBeNull();
    expect(emp.workerClass).toBe('MANAGED_WORKER');
  });

  it('idempotent retry returns the same identity; a different payload with the same key conflicts', async () => {
    const idem = key();
    const first = await api(tokens.staffA, 'POST', '/machinery-operators/managed', {
      body: managedBody({ idempotencyKey: idem, displayName: 'Retry Operator' }),
    });
    expect(first.status).toBe(201);
    const replay = await api(tokens.staffA, 'POST', '/machinery-operators/managed', {
      body: managedBody({ idempotencyKey: idem, displayName: 'Retry Operator' }),
    });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);
    expect(replay.body.profile.employeeId).toBe(first.body.employee.id);

    const clash = await api(tokens.staffA, 'POST', '/machinery-operators/managed', {
      body: managedBody({ idempotencyKey: idem, displayName: 'Different Person' }),
    });
    expect(clash.status).toBe(409);
    expect(clash.body.code ?? clash.body.error?.code).toBe('MACHINERY_IDEMPOTENCY_CONFLICT');
    const count = await prisma.employee.count({
      where: { companyId: IDS.company, displayName: 'Retry Operator' },
    });
    expect(count).toBe(1);
  });

  it('invite and resend refuse managed workers with a machine-readable error', async () => {
    const reg = await api(tokens.staffA, 'POST', '/machinery-operators/managed', {
      body: managedBody({ displayName: 'No Login Operator' }),
    });
    const empId = reg.body.employee.id as string;
    const invite = await api(tokens.admin, 'POST', `/employees/${empId}/invite`, {
      body: { loginId: 'nologin@test.local', loginIdType: 'EMAIL' },
    });
    expect(invite.status).toBe(409);
    expect(invite.body.code ?? invite.body.error?.code).toBe('EMPLOYEE_MANAGED_NO_LOGIN');
    const resend = await api(tokens.admin, 'POST', `/employees/${empId}/invite/resend`);
    expect(resend.status).toBe(409);
    expect(resend.body.code ?? resend.body.error?.code).toBe('EMPLOYEE_MANAGED_NO_LOGIN');
    const emp = await prisma.employee.findUniqueOrThrow({ where: { id: empId } });
    expect(emp.principalId).toBeNull();
  });

  it('the DB CHECK rejects linking a principal to a managed worker — defense in depth', async () => {
    const reg = await api(tokens.staffA, 'POST', '/machinery-operators/managed', {
      body: managedBody({ displayName: 'Check Guarded' }),
    });
    const empId = reg.body.employee.id as string;
    const pid = await makePrincipal('mo-blocked@test.local');
    await expect(
      prisma.employee.update({ where: { id: empId }, data: { principalId: pid } }),
    ).rejects.toThrow();
    const emp = await prisma.employee.findUniqueOrThrow({ where: { id: empId } });
    expect(emp.principalId).toBeNull();
  });

  it('existing employeeId registration and standard-employee invite stay unchanged', async () => {
    const pid = await makePrincipal('mo-legacy@test.local');
    const empId = await makeEmployee(IDS.company, pid, 'MO-LEGACY');
    const reg = await api(tokens.staffA, 'POST', '/machinery-operators', {
      body: { employeeId: empId },
    });
    expect(reg.status).toBe(201);
    expect(reg.body.profile.managedWorker).toBe(false);
    expect(reg.body.profile.workerClass).toBe('STANDARD');
    const emp = await prisma.employee.findUniqueOrThrow({ where: { id: empId } });
    expect(emp.principalId).toBe(pid);
  });
});

// ==================================================================
// Sourcing — validation, derivation, append-only history
// ==================================================================
maybe('sourcing', () => {
  it('validates conditional references per source kind', async () => {
    const noContractor = await api(tokens.staffA, 'POST', '/machinery-operators/managed', {
      body: managedBody({ sourceKind: 'CONTRACTOR_SUPPLIED' }),
    });
    expect(noContractor.status).toBe(422);

    const strayRef = await api(tokens.staffA, 'POST', '/machinery-operators/managed', {
      body: managedBody({
        sourceKind: 'COMPANY_EMPLOYED',
        contractorId: '3fa85f64-5717-4562-b3fc-2c963f66afa6',
      }),
    });
    expect(strayRef.status).toBe(422);

    const noMachine = await api(tokens.staffA, 'POST', '/machinery-operators/managed', {
      body: managedBody({ sourceKind: 'MACHINE_SUPPLIED' }),
    });
    expect(noMachine.status).toBe(422);
  });

  it('machine-supplied derives the machine’s own provider/contractor chain', async () => {
    const contractor = await prisma.contractor.create({
      data: {
        companyId: IDS.company,
        code: `CTR-${Date.now() % 100000}`,
        name: 'Supply Contractor',
        type: 'CONTRACTOR',
        status: 'ACTIVE',
      },
    });
    const provider = await prisma.machineryProvider.create({
      data: {
        companyId: IDS.company,
        code: `PRV-${Date.now() % 100000}`,
        name: 'Rental Provider',
        status: 'ACTIVE',
      },
    });
    const machine = await makeMachine(IDS.siteA, IDS.deptMachA, {
      providingContractorId: contractor.id,
      providingVendorId: provider.id,
      ownershipType: 'SUBCONTRACTOR_PROVIDED',
    });
    const reg = await api(tokens.staffA, 'POST', '/machinery-operators/managed', {
      body: managedBody({ sourceKind: 'MACHINE_SUPPLIED', machineId: machine.id }),
    });
    expect(reg.status).toBe(201);
    expect(reg.body.engagement.machineId).toBe(machine.id);
    expect(reg.body.engagement.providerId).toBe(provider.id);
    expect(reg.body.engagement.contractorId).toBe(contractor.id);
    expect(reg.body.engagement.contractorCode).toBe(contractor.code);
  });

  it('contradictory machine-supplied refs are rejected', async () => {
    const contractor = await prisma.contractor.create({
      data: {
        companyId: IDS.company,
        code: `CTR2-${Date.now() % 100000}`,
        name: 'Other Contractor',
        type: 'CONTRACTOR',
        status: 'ACTIVE',
      },
    });
    const otherContractor = await prisma.contractor.create({
      data: {
        companyId: IDS.company,
        code: `CTR3-${Date.now() % 100000}`,
        name: 'Wrong Contractor',
        type: 'CONTRACTOR',
        status: 'ACTIVE',
      },
    });
    const machine = await makeMachine(IDS.siteA, IDS.deptMachA, {
      providingContractorId: contractor.id,
      ownershipType: 'SUBCONTRACTOR_PROVIDED',
    });
    const reg = await api(tokens.staffA, 'POST', '/machinery-operators/managed', {
      body: managedBody({
        sourceKind: 'MACHINE_SUPPLIED',
        machineId: machine.id,
        contractorId: otherContractor.id,
      }),
    });
    expect(reg.status).toBe(422);
  });

  it('supersede closes the open engagement and preserves history; close ends sourcing', async () => {
    const reg = await api(tokens.staffA, 'POST', '/machinery-operators/managed', {
      body: managedBody({ displayName: 'Moving Operator', sourceKind: 'INDEPENDENT_HIRE' }),
    });
    const empId = reg.body.employee.id as string;
    const contractor = await prisma.contractor.create({
      data: {
        companyId: IDS.company,
        code: `CTR4-${Date.now() % 100000}`,
        name: 'Next Contractor',
        type: 'CONTRACTOR',
        status: 'ACTIVE',
      },
    });
    const sup = await api(tokens.staffA, 'POST', `/machinery-operators/${empId}/engagements`, {
      body: {
        sourceKind: 'CONTRACTOR_SUPPLIED',
        contractorId: contractor.id,
        managingDepartmentId: IDS.deptMachA,
        siteId: IDS.siteA,
        engagementStartDate: '2026-02-01',
        supersedeReason: 'moved to contractor supply',
      },
    });
    expect(sup.status).toBe(201);
    expect(sup.body.engagement.status).toBe('OPEN');
    expect(sup.body.supersededEngagementId).toBe(reg.body.engagement.id);

    const list = await api(tokens.staffA, 'GET', `/machinery-operators/${empId}/engagements`);
    expect(list.status).toBe(200);
    expect(list.body.items.length).toBe(2);
    const closed = list.body.items.find((x: any) => x.id === reg.body.engagement.id);
    expect(closed.status).toBe('CLOSED');
    expect(closed.closeReason).toContain('moved to contractor supply');

    const close = await api(
      tokens.staffA,
      'POST',
      `/machinery-operators/${empId}/engagements/${sup.body.engagement.id}/close`,
      { body: { closeReason: 'engagement ended on schedule' } },
    );
    expect(close.status).toBe(200);
    expect(close.body.status).toBe('CLOSED');
    const again = await api(
      tokens.staffA,
      'POST',
      `/machinery-operators/${empId}/engagements/${sup.body.engagement.id}/close`,
      { body: { closeReason: 'second close attempt' } },
    );
    expect(again.status).toBe(409);
  });
});

// ==================================================================
// Scoped authorization — sibling-site machinery authority never leaks
// ==================================================================
maybe('scoped authorization', () => {
  it('sibling-site machinery staff cannot update another site’s managed operator', async () => {
    const reg = await api(tokens.staffA, 'POST', '/machinery-operators/managed', {
      body: managedBody({ displayName: 'Site A Operator' }),
    });
    const empId = reg.body.employee.id as string;
    const denied = await api(tokens.staffB, 'PATCH', `/machinery-operators/${empId}`, {
      body: { notes: 'sibling write attempt', expectedVersion: 0 },
    });
    expect(denied.status).toBe(403);
    expect(denied.body.code ?? denied.body.error?.code).toBe('OPERATION_NOT_ASSIGNED');

    const engDenied = await api(tokens.staffB, 'GET', `/machinery-operators/${empId}/engagements`);
    expect(engDenied.status).toBe(403);

    // The covering site’s own staff can update.
    const ok = await api(tokens.staffA, 'PATCH', `/machinery-operators/${empId}`, {
      body: { notes: 'covering-site update', expectedVersion: 0 },
    });
    expect(ok.status).toBe(200);
    expect(ok.body.profile.notes).toBe('covering-site update');
  });

  it('cross-company reads/writes are denied', async () => {
    const reg = await api(tokens.staffA, 'POST', '/machinery-operators/managed', {
      body: managedBody({ displayName: 'Tenant Bound' }),
    });
    const empId = reg.body.employee.id as string;
    const rival = await api(tokens.rival, 'GET', `/machinery-operators/${empId}`, {
      companyId: IDS.companyB,
    });
    expect(rival.status).toBeGreaterThanOrEqual(400);
  });

  it('sibling-site register against a site-A managing dept is refused', async () => {
    const res = await api(tokens.staffB, 'POST', '/machinery-operators/managed', {
      body: managedBody({ siteId: IDS.siteA, managingDepartmentId: IDS.deptMachA }),
    });
    expect(res.status).toBe(403);
  });
});

// ==================================================================
// Work-derived hours — actual work ∩ assignment intervals
// ==================================================================
maybe('work derivation', () => {
  const T = (h: number, min = 0, day = 6) => new Date(Date.UTC(2026, 0, day, h, min, 0));

  async function managedOperator(name: string): Promise<string> {
    const reg = await api(tokens.staffA, 'POST', '/machinery-operators/managed', {
      body: managedBody({ displayName: name }),
    });
    if (reg.status !== 201) throw new Error(`operator fixture failed: ${JSON.stringify(reg.body)}`);
    return reg.body.employee.id as string;
  }

  async function summaryOf(empId: string, from = '2026-01-05', to = '2026-01-08'): Promise<any> {
    const res = await api(
      tokens.staffA,
      'GET',
      `/machinery-operators/${empId}/work-summary?from=${from}&to=${to}`,
    );
    if (res.status !== 200) throw new Error(`summary failed: ${JSON.stringify(res.body)}`);
    return res.body;
  }

  it('a single operator’s recorded minutes equal the work interval — split shifts count once', async () => {
    const empId = await managedOperator('Hours Operator A');
    const alloc = await makeAllocation({
      status: 'COMPLETED',
      operatorEmployeeId: empId,
      reservedStartAt: T(13, 30),
      reservedEndAt: T(16, 30),
      workStartedAt: T(14),
      workFinishedAt: T(16),
    });
    await operatorEvent(
      alloc.id,
      'OPERATOR_ASSIGNED',
      { newOperatorEmployeeId: empId, effectiveAt: T(13, 50) },
      T(13, 50),
    );
    // Second allocation — a second shift the same day (non-overlapping
    // reserved window — the operator-exclusion constraint forbids overlap).
    const alloc2 = await makeAllocation({
      status: 'COMPLETED',
      operatorEmployeeId: empId,
      reservedStartAt: T(17, 30),
      reservedEndAt: T(20, 30),
      workStartedAt: T(18),
      workFinishedAt: T(20),
    });
    await operatorEvent(
      alloc2.id,
      'OPERATOR_ASSIGNED',
      { newOperatorEmployeeId: empId, effectiveAt: T(17, 55) },
      T(17, 55),
    );

    const s = await summaryOf(empId);
    // IST is UTC+5:30 — the 18:00–20:00 UTC shift spans local midnight:
    // 30 min land on the 6th, 90 on the 7th. Day rows stay site-local.
    const d6 = s.items.find((i: any) => i.date === '2026-01-06' && i.siteId === IDS.siteA);
    const d7 = s.items.find((i: any) => i.date === '2026-01-07' && i.siteId === IDS.siteA);
    expect(d6.recordedMinutes).toBe(150);
    expect(d7.recordedMinutes).toBe(90);
    expect(d6.status).toBe('WORKED');
    expect(d6.allocationIds).toHaveLength(2);
    expect(s.totals.recordedMinutes).toBe(240);
  });

  it('a mid-job changeover attributes work to each operator at the effective time', async () => {
    const a = await managedOperator('Changeover A');
    const b = await managedOperator('Changeover B');
    const alloc = await makeAllocation({
      status: 'IN_USE',
      operatorEmployeeId: b,
      workStartedAt: T(14),
      workFinishedAt: T(17),
    });
    await operatorEvent(
      alloc.id,
      'OPERATOR_ASSIGNED',
      { newOperatorEmployeeId: a, effectiveAt: T(14) },
      T(14),
    );
    await operatorEvent(
      alloc.id,
      'OPERATOR_REASSIGNED',
      { previousOperatorEmployeeId: a, newOperatorEmployeeId: b, effectiveAt: T(15) },
      T(15),
    );
    const sa = await summaryOf(a);
    const sb = await summaryOf(b);
    expect(sa.items.find((i: any) => i.date === '2026-01-06').recordedMinutes).toBe(60);
    expect(sb.items.find((i: any) => i.date === '2026-01-06').recordedMinutes).toBe(120);
    // Previous operator stays visible in work history.
    const h = await api(tokens.staffA, 'GET', `/machinery-operators/${a}/work-history`);
    expect(h.status).toBe(200);
    expect(h.body.items[0].allocationId).toBe(alloc.id);
    expect(h.body.items[0].recordedMinutes).toBe(60);
  });

  it('a cancelled booking with no work start records zero — never invented time', async () => {
    const empId = await managedOperator('NoShow Operator');
    const alloc = await makeAllocation({
      status: 'CANCELLED',
      operatorEmployeeId: empId,
      workStartedAt: null,
      workFinishedAt: null,
    });
    await operatorEvent(
      alloc.id,
      'OPERATOR_ASSIGNED',
      { newOperatorEmployeeId: empId, effectiveAt: T(13) },
      T(13),
    );
    const s = await summaryOf(empId);
    const day = s.items.find((i: any) => i.date === '2026-01-06' && i.siteId === IDS.siteA);
    expect(day.status).toBe('NO_RECORDED_WORK');
    expect(day.recordedMinutes).toBe(0);
    expect(s.totals.recordedMinutes).toBe(0);
  });

  it('an unfinished job reports provisional ongoing duration, labelled honestly', async () => {
    const empId = await managedOperator('Ongoing Operator');
    const start = new Date(Date.now() - 2 * HOUR);
    const alloc = await makeAllocation({
      status: 'IN_USE',
      operatorEmployeeId: empId,
      workStartedAt: start,
      workFinishedAt: null,
    });
    await operatorEvent(
      alloc.id,
      'OPERATOR_ASSIGNED',
      { newOperatorEmployeeId: empId, effectiveAt: start },
      start,
    );
    const today = new Date().toISOString().slice(0, 10);
    const s = await summaryOf(empId, today, today);
    const day = s.items.find((i: any) => i.date === today && i.siteId === IDS.siteA);
    expect(day.status).toBe('ONGOING');
    expect(day.provisionalMinutes).toBeGreaterThanOrEqual(115);
    expect(day.provisionalMinutes).toBeLessThanOrEqual(125);
    expect(day.recordedMinutes).toBe(0);
  });

  it('overnight work splits across local calendar days in the site timezone', async () => {
    const empId = await managedOperator('Night Shift Operator');
    // 22:00–02:00 UTC is 03:30–07:30 IST — entirely inside ONE Kolkata day.
    // Use 20:00–23:59+1 UTC? No: to cross an IST midnight, span 18:30–20:30
    // UTC (00:00–02:00 IST on the 7th) is wrong too — pick 17:00–20:00 UTC
    // (22:30 IST 6th → 01:30 IST 7th): 90 min each side of IST midnight.
    const alloc = await makeAllocation({
      status: 'IN_USE',
      operatorEmployeeId: empId,
      workStartedAt: T(17),
      workFinishedAt: T(20),
    });
    await operatorEvent(
      alloc.id,
      'OPERATOR_ASSIGNED',
      { newOperatorEmployeeId: empId, effectiveAt: T(16, 55) },
      T(16, 55),
    );
    const s = await summaryOf(empId, '2026-01-06', '2026-01-07');
    const d6 = s.items.find((i: any) => i.date === '2026-01-06' && i.siteId === IDS.siteA);
    const d7 = s.items.find((i: any) => i.date === '2026-01-07' && i.siteId === IDS.siteA);
    expect(d6.recordedMinutes).toBe(90);
    expect(d7.recordedMinutes).toBe(90);
    expect(s.totals.recordedMinutes).toBe(180);
  });

  it('overlapping assignments on two machines surface a conflict and never double-count', async () => {
    const empId = await managedOperator('Overlap Operator');
    const a1 = await makeAllocation({
      status: 'COMPLETED',
      operatorEmployeeId: null,
      workStartedAt: T(14),
      workFinishedAt: T(16),
    });
    const a2 = await makeAllocation({
      status: 'COMPLETED',
      operatorEmployeeId: null,
      workStartedAt: T(15),
      workFinishedAt: T(17),
    });
    await operatorEvent(
      a1.id,
      'OPERATOR_ASSIGNED',
      { newOperatorEmployeeId: empId, effectiveAt: T(14) },
      T(14),
    );
    await operatorEvent(
      a1.id,
      'OPERATOR_UNASSIGNED',
      { previousOperatorEmployeeId: empId, effectiveAt: T(16) },
      T(16),
    );
    await operatorEvent(
      a2.id,
      'OPERATOR_ASSIGNED',
      { newOperatorEmployeeId: empId, effectiveAt: T(15) },
      T(15),
    );
    await operatorEvent(
      a2.id,
      'OPERATOR_UNASSIGNED',
      { previousOperatorEmployeeId: empId, effectiveAt: T(17) },
      T(17),
    );
    const s = await summaryOf(empId);
    const day = s.items.find((i: any) => i.date === '2026-01-06' && i.siteId === IDS.siteA);
    // Per-allocation rows still show each allocation's own minutes.
    expect(day.recordedMinutes).toBe(240);
    // Totals merge the overlap: 14:00–17:00 wall-clock = 180, not 240.
    expect(s.totals.recordedMinutes).toBe(180);
    expect(s.conflicts.length).toBeGreaterThanOrEqual(1);
    expect(s.conflicts[0].type).toBe('OVERLAPPING_ASSIGNMENTS');
  });

  it('legacy rows without assignment events are flagged incomplete — never silently attributed', async () => {
    const empId = await managedOperator('Legacy Operator');
    await makeAllocation({
      status: 'COMPLETED',
      operatorEmployeeId: empId,
      reservedStartAt: T(13, 30),
      reservedEndAt: T(16, 30),
      workStartedAt: T(14),
      workFinishedAt: T(15),
    });
    const s = await summaryOf(empId);
    const day = s.items.find((i: any) => i.date === '2026-01-06' && i.siteId === IDS.siteA);
    expect(day.recordedMinutes).toBe(60);
    expect(day.evidenceIncomplete).toBe(true);
    expect(s.totals.evidenceIncompleteAllocations.length).toBeGreaterThanOrEqual(1);
  });

  it('work-history shows engine hours separately from recorded operator minutes', async () => {
    const empId = await managedOperator('Metered Operator');
    const alloc = await makeAllocation({
      status: 'COMPLETED',
      operatorEmployeeId: empId,
      workStartedAt: T(14),
      workFinishedAt: T(16),
    });
    await operatorEvent(
      alloc.id,
      'OPERATOR_ASSIGNED',
      { newOperatorEmployeeId: empId, effectiveAt: T(13, 55) },
      T(13, 55),
    );
    const mkReport = async (kind: string, reading: string) => {
      const report = await prisma.machineAllocationWorkReport.create({
        data: {
          companyId: IDS.company,
          allocationId: alloc.id,
          machineId: alloc.machineId,
          kind,
          status: 'SUBMITTED',
          currentRevision: 1,
          createdByPrincipalId: IDS.staffPrincipalA,
        },
      });
      await prisma.machineAllocationWorkReportRevision.create({
        data: {
          companyId: IDS.company,
          reportId: report.id,
          revision: 1,
          serverRecordedAt: new Date(),
          submittedByEmployeeId: IDS.staffEmployeeA,
          submittedByPrincipalId: IDS.staffPrincipalA,
          hourMeterReading: reading,
          contentHash: `h-${kind}`,
        },
      });
    };
    await mkReport('PRE_WORK', '1000');
    await mkReport('COMPLETION', '1004.5');
    const h = await api(tokens.staffA, 'GET', `/machinery-operators/${empId}/work-history`);
    expect(h.status).toBe(200);
    const item = h.body.items.find((x: any) => x.allocationId === alloc.id);
    expect(item.recordedMinutes).toBe(120);
    expect(item.engineHourMeter.engineHours).toBeCloseTo(4.5);
    expect(item.engineHourMeter.preWork).toBe('1000');
    expect(item.plannedMinutes).toBeGreaterThan(0);
    expect(h.body.basis).toContain('workStartedAt');
  });
});
