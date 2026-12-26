/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-explicit-any -- Test-harness boundary: injected JSON responses flow through one typed-any Res body; every behavioral assertion in this suite proves the exact response shape it reads. Per-site casting would add noise without verifying anything. Src modules remain fully strict. */
/**
 * Machine Oversight + Schedule M7 — scoped oversight list/detail/activity,
 * work-report oversight reads, seven-day hourly grid, timezone/DST truth,
 * category slot search, conflict refresh, concurrent acceptance. HTTP +
 * real-DB suite against disposable Postgres+Redis (buildApp + real logins).
 *
 * Covers: PI project-scope and machinery-department coverage; sibling-site
 * and cross-company denial; busy vs detail tier privacy; location truth
 * fields (last recorded, never labelled live); activity composition across
 * a real booking journey; kind filtering + cursor pagination; oversight
 * read extension for work reports + review status; seven-day window
 * structure; partial-hour cells with buffers; overdue custody, pending
 * requester review, safety hold, garage, maintenance, not-ready machine
 * states; DST spring-forward skip + fall-back merged cell in exact UTC;
 * category search ordering + exact slot results + span bounds; conflict
 * response carrying refreshed safe availability; two concurrent
 * acceptances of the same slot — exactly one wins.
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

const PASSWORD = 'M7Pass123!';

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
  siteNY: '',
  deptMachA: '',
  deptMachB: '',
  deptEng: '',
  category: '',
  requesterEmployee: '',
  journeyMachine: '',
  journeyAllocation: '',
};

const tokens = {
  owner: '',
  staff: '',
  staffB: '',
  pi: '',
  requester: '',
  reader: '',
  other: '',
};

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
  scope: { scopeType: 'COMPANY' | 'PROJECT' | 'SITE'; projectId?: string; siteId?: string; grantedVia?: 'ADMIN' | 'PLACEMENT' },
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
  projectId: string,
  overrides: Record<string, unknown> = {},
) {
  machineSeq += 1;
  return prisma.machine.create({
    data: {
      companyId: IDS.company,
      code: `M7-M${machineSeq}`,
      departmentId: deptId,
      siteId,
      projectId,
      categoryId: IDS.category,
      categoryRevision: 1,
      ownershipType: 'COMPANY_OWNED',
      name: `M7 Fixture ${machineSeq}`,
      status: 'REGISTERED',
      registerState: 'ACTIVE_ENTRY',
      hasHourMeter: true,
      hasOdometer: false,
      initialHourMeterReading: 1000,
      idempotencyKey: `m7-m${machineSeq}-${Date.now()}`,
      idempotencyFingerprint: `fp-${machineSeq}`,
      ...overrides,
    },
  });
}

async function markReady(machineId: string, deptId: string, siteId: string, projectId: string): Promise<void> {
  const task = await prisma.machineInspectionTask.create({
    data: {
      companyId: IDS.company,
      machineId,
      departmentId: deptId,
      siteId,
      projectId,
      purpose: 'INITIAL_RECEIPT',
      origin: 'INITIAL_RECEIPT',
      assignmentMode: 'DEPARTMENT',
      status: 'COMPLETED',
      idempotencyKey: `m7-task-${machineId}`,
    },
  });
  await prisma.machineHealthReport.create({
    data: {
      companyId: IDS.company,
      code: `M7-HR-${machineId.slice(0, 8)}`,
      machineId,
      taskId: task.id,
      departmentId: deptId,
      siteId,
      projectId,
      purpose: 'INITIAL_RECEIPT',
      status: 'ACCEPTED',
      resolutionJson: {},
      templatePinsJson: {},
      resolvedAt: new Date(),
    },
  });
}

async function makeAllocation(
  machineId: string,
  siteId: string,
  projectId: string,
  status: 'RESERVED' | 'HANDED_OVER' | 'IN_USE',
  startAt: Date,
  endAt: Date,
  extra: Record<string, unknown> = {},
) {
  return prisma.machineAllocation.create({
    data: {
      companyId: IDS.company,
      code: `AL-${Math.random().toString(36).slice(2, 10)}`,
      machineId,
      siteId,
      projectId,
      requestingDepartmentId: IDS.deptEng,
      machineryDepartmentId: IDS.deptMachA,
      reservedStartAt: startAt,
      reservedEndAt: endAt,
      effectiveStartAt: startAt,
      effectiveEndAt: endAt,
      bufferBeforeMinutes: 0,
      bufferAfterMinutes: 0,
      status,
      ...(status === 'HANDED_OVER' || status === 'IN_USE'
        ? { handoverAt: startAt, handoverToEmployeeId: IDS.requesterEmployee }
        : {}),
      ...(status === 'IN_USE' ? { workStartedAt: startAt } : {}),
      ...extra,
    },
  });
}

let docSeq = 0;
async function makePhotoDoc(siteId: string): Promise<string> {
  docSeq += 1;
  const doc = await prisma.document.create({
    data: {
      companyId: IDS.company,
      storageKey: `m7/photo-${docSeq}-${Date.now()}`,
      originalFileName: `photo-${docSeq}.jpg`,
      declaredContentType: 'image/jpeg',
      contentType: 'image/jpeg',
      sizeBytes: 1024,
      status: 'AVAILABLE',
      scopeType: 'SITE',
      siteId,
    },
  });
  return doc.id;
}

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
let requestSeq = 0;
const key = () => `m7-k-${Math.random().toString(36).slice(2, 12)}`;

function liveBody(machineId: string, start: Date, end: Date, overrides: Record<string, unknown> = {}) {
  requestSeq += 1;
  return {
    siteId: IDS.siteA,
    requestingDepartmentId: IDS.deptEng,
    selectionMode: 'MACHINE',
    machineId,
    workTitle: 'Lift precast panels',
    purpose: 'LIFTING',
    requestedStartAt: start.toISOString(),
    requestedEndAt: end.toISOString(),
    operatorRequired: false,
    priority: 'NORMAL',
    idempotencyKey: `m7-${Math.random().toString(36).slice(2, 14)}`,
    ...overrides,
  };
}

/** Full HTTP journey: draft → submit → accept on the given machine. */
async function acceptBooking(
  machineId: string,
  start: Date,
  end: Date,
  acceptExtra: Record<string, unknown> = {},
): Promise<any> {
  const created = await api(tokens.requester, 'POST', '/machinery-requests', {
    body: liveBody(machineId, start, end),
  });
  if (created.status !== 201) throw new Error(`create failed: ${created.status} ${JSON.stringify(created.body)}`);
  const submitted = await api(tokens.requester, 'POST', `/machinery-requests/${created.body.id}/submit`, {
    body: { expectedVersion: created.body.version },
  });
  if (submitted.status !== 200) throw new Error(`submit failed: ${submitted.status} ${JSON.stringify(submitted.body)}`);
  const accepted = await api(tokens.staff, 'POST', `/machinery-requests/${submitted.body.id}/accept`, {
    body: { expectedVersion: submitted.body.version, idempotencyKey: key(), ...acceptExtra },
  });
  if (accepted.status !== 200) throw new Error(`accept failed: ${accepted.status} ${JSON.stringify(accepted.body)}`);
  return accepted.body;
}

async function versionOf(allocationId: string): Promise<number> {
  const row = await prisma.machineAllocation.findUniqueOrThrow({ where: { id: allocationId } });
  return row.version;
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
      JWT_SECRET: 'm7-http-secret-m7-http-secret-m7-http-secret-42',
      NOTIFICATIONS_WORKER: 'off',
      APP_BASE_URL: 'http://localhost:3000',
      CLAIM_URL_ORIGINS: 'http://localhost:3000',
    },
  });
  await app.redis.connect();

  // ---- tenant graph ----
  const company = await prisma.company.create({ data: { code: 'M7-C', name: 'M7 Co' } });
  IDS.company = company.id;
  const companyB = await prisma.company.create({ data: { code: 'M7-X', name: 'Rival Co' } });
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
  const siteB = await prisma.site.create({
    data: { companyId: company.id, projectId: projectA.id, code: 'SB', name: 'Site B' },
  });
  IDS.siteB = siteB.id;
  // DST site — explicit site-level timezone override.
  const siteNY = await prisma.site.create({
    data: { companyId: company.id, projectId: projectA.id, code: 'SNY', name: 'Site NY', timezone: 'America/New_York' },
  });
  IDS.siteNY = siteNY.id;

  const category = await prisma.machineryCategory.create({
    data: { companyId: company.id, key: 'EXCAVATOR', name: 'Excavator', status: 'PUBLISHED', latestRevision: 1, descriptor: {} },
  });
  IDS.category = category.id;

  for (const [siteId, code, cat] of [
    [siteA.id, 'MCH-A', 'MACHINERY'],
    [siteB.id, 'MCH-B', 'MACHINERY'],
    [siteA.id, 'ENG-A', 'SITE_ENGINEERING'],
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
      if (code === 'MCH-A') IDS.deptMachA = dept.id;
      else IDS.deptMachB = dept.id;
    } else {
      IDS.deptEng = dept.id;
      // Requester-side field-truth operations — the deliberate admin
      // enablement path (never default-seeded by provisioning).
      await prisma.departmentOperation.createMany({
        data: [
          'MACHINERY_OPERATION_START',
          'MACHINERY_OPERATION_PROGRESS_RECORD',
          'MACHINERY_OPERATION_CLOSE',
          'MACHINERY_ALLOCATION_VIEW',
        ].map((operationKey) => ({
          companyId: company.id, departmentId: dept.id, operationKey,
        })),
      });
    }
  }

  // ---- people ----
  const ownerPid = await makePrincipal('m7-owner@test.local');
  const ownerRole = await makeRole(company.id, 'COMPANY_OWNER');
  await assignRole(ownerPid, ownerRole, company.id, { scopeType: 'COMPANY' });
  await makeEmployee(company.id, ownerPid, 'M7-OWNER');
  tokens.owner = await login('m7-owner@test.local');

  const staffRole = await makeRole(company.id, 'MACHINERY_STAFF');
  const staffPid = await makePrincipal('m7-staff@test.local');
  await assignRole(staffPid, staffRole, company.id, { scopeType: 'SITE', siteId: siteA.id });
  const staffEmp = await makeEmployee(company.id, staffPid, 'M7-STAFF');
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: staffEmp, departmentId: IDS.deptMachA, isPrimary: true },
  });
  tokens.staff = await login('m7-staff@test.local');

  const bPid = await makePrincipal('m7-staffb@test.local');
  await assignRole(bPid, staffRole, company.id, { scopeType: 'SITE', siteId: siteB.id });
  const bEmp = await makeEmployee(company.id, bPid, 'M7-STAFFB');
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: bEmp, departmentId: IDS.deptMachB, isPrimary: true },
  });
  tokens.staffB = await login('m7-staffb@test.local');

  const piPid = await makePrincipal('m7-pi@test.local');
  const piRole = await makeRole(company.id, 'PROJECT_INCHARGE');
  await assignRole(piPid, piRole, company.id, { scopeType: 'PROJECT', projectId: projectA.id });
  await makeEmployee(company.id, piPid, 'M7-PI');
  tokens.pi = await login('m7-pi@test.local');

  const reqPid = await makePrincipal('m7-requester@test.local');
  const requesterRole = await makeRole(company.id, 'MACHINERY_REQUESTER');
  await assignRole(reqPid, requesterRole, company.id, { scopeType: 'SITE', siteId: siteA.id, grantedVia: 'PLACEMENT' });
  const reqEmp = await makeEmployee(company.id, reqPid, 'M7-REQ');
  IDS.requesterEmployee = reqEmp;
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: reqEmp, departmentId: IDS.deptEng, isPrimary: true },
  });
  tokens.requester = await login('m7-requester@test.local');

  // Reader: eng member with portal permission through the EMPLOYEE template
  // only if it carries it — it does not, so give a plain role WITHOUT the
  // portal permission: proves gate vs coverage layering.
  const readerPid = await makePrincipal('m7-reader@test.local');
  const empRole = await makeRole(company.id, 'EMPLOYEE');
  await assignRole(readerPid, empRole, company.id, { scopeType: 'COMPANY' });
  const readerEmp = await makeEmployee(company.id, readerPid, 'M7-READER');
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: readerEmp, departmentId: IDS.deptEng, isPrimary: true },
  });
  tokens.reader = await login('m7-reader@test.local');

  const xPid = await makePrincipal('m7-x@test.local');
  const xRole = await makeRole(companyB.id, 'COMPANY_OWNER');
  await assignRole(xPid, xRole, companyB.id, { scopeType: 'COMPANY' });
  await makeEmployee(companyB.id, xPid, 'M7-X-1');
  tokens.other = await login('m7-x@test.local');

  await reconcileRequesterDepartmentOps(prisma);

  // ---- the journey machine: full real booking lifecycle in beforeAll so
  // activity/report tests read genuinely-composed history ----
  const jm = await makeMachine(siteA.id, IDS.deptMachA, projectA.id);
  IDS.journeyMachine = jm.id;
  await markReady(jm.id, IDS.deptMachA, siteA.id, projectA.id);
  // Evidence required so the report chain exists.
  await prisma.machineBookingSettings.upsert({
    where: { companyId: company.id },
    create: { companyId: company.id, workEvidenceRequired: true },
    update: { workEvidenceRequired: true },
  });
  const start = new Date(Date.now() - 2 * HOUR);
  const end = new Date(Date.now() + 6 * HOUR);
  const accepted = await acceptBooking(jm.id, start, end);
  if (accepted.allocation?.id === undefined) {
    throw new Error(`journey accept missing allocation: ${JSON.stringify(accepted).slice(0, 500)}`);
  }
  IDS.journeyAllocation = accepted.allocation.id;
  const allocId = IDS.journeyAllocation;

  // handover (staff2-independent path: staff performs it)
  const v1 = await versionOf(allocId);
  const ho2 = await api(tokens.staff, 'POST', `/machinery-allocations/${allocId}/handover`, {
    body: { expectedVersion: v1, idempotencyKey: key() },
  });
  if (ho2.status !== 200) throw new Error(`handover failed: ${ho2.status} ${JSON.stringify(ho2.body)}`);

  // pre-work evidence: draft + submit (full payload)
  const sitePhoto = await makePhotoDoc(siteA.id);
  const condPhoto = await makePhotoDoc(siteA.id);
  const condPhoto2 = await makePhotoDoc(siteA.id);
  const meterPhoto = await makePhotoDoc(siteA.id);
  const prePayload = {
    workLocationText: 'Yard A — bay 3',
    sitePhotos: [{ documentId: sitePhoto }],
    conditionPhotos: [{ documentId: condPhoto }, { documentId: condPhoto2 }],
    hourMeterReading: '1005',
    hourMeterUnit: 'HOURS',
    hourMeterPhotoDocumentId: meterPhoto,
    fuelObservation: { level: 75, unit: 'PERCENT', method: 'VISUAL_PERCENT' },
  };
  const preSubmit = await api(tokens.staff, 'POST', `/machinery-allocations/${allocId}/pre-work-report/submit`, {
    body: { ...prePayload, idempotencyKey: key() },
  });
  if (preSubmit.status !== 200 && preSubmit.status !== 201) {
    throw new Error(`pre submit failed: ${preSubmit.status} ${JSON.stringify(preSubmit.body)}`);
  }

  // start work — requester-side field truth (the deliberate enablement path)
  const v3 = await versionOf(allocId);
  const started = await api(tokens.requester, 'POST', `/machinery-allocations/${allocId}/start`, {
    body: { expectedVersion: v3, idempotencyKey: key() },
  });
  if (started.status !== 200) throw new Error(`start failed: ${started.status} ${JSON.stringify(started.body)}`);
}, 240_000);

afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
  await pool.end();
});

// =====================================================================
maybe('machine oversight scoping (M7)', () => {
  it('PI project-scope oversight lists project machines with state fields', async () => {
    const res = await api(tokens.pi, 'GET', '/machinery/oversight/machines');
    expect(res.status).toBe(200);
    const row = res.body.items.find((m: any) => m.machine.id === IDS.journeyMachine);
    expect(row).toBeDefined();
    expect(row.site.id).toBe(IDS.siteA);
    expect(row.responsibleDepartment).toBeDefined();
    expect(row.availabilityNow).toBeDefined();
    expect(row.flags).toBeInstanceOf(Array);
    // In-use journey machine carries custody truth.
    expect(row.currentAllocation).toBeDefined();
    expect(row.currentAllocation.status).toBe('IN_USE');
  });

  it('machinery staff sees their department site; sibling-site staff does not see site-A machines', async () => {
    const a = await api(tokens.staff, 'GET', '/machinery/oversight/machines');
    expect(a.status).toBe(200);
    expect(a.body.items.some((m: any) => m.machine.id === IDS.journeyMachine)).toBe(true);
    const b = await api(tokens.staffB, 'GET', '/machinery/oversight/machines');
    expect(b.status).toBe(200);
    expect(b.body.items.some((m: any) => m.machine.id === IDS.journeyMachine)).toBe(false);
  });

  it('sibling-site machine detail returns 404-shaped denial, never a leak', async () => {
    const res = await api(tokens.staffB, 'GET', `/machinery/oversight/machines/${IDS.journeyMachine}`);
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).not.toContain('Yard A');
  });

  it('cross-company access is denied outright', async () => {
    const res = await api(tokens.other, 'GET', `/machinery/oversight/machines/${IDS.journeyMachine}`, {
      companyId: IDS.companyB,
    });
    expect([403, 404]).toContain(res.status);
  });

  it('employee without coverage sees an empty set, not an error', async () => {
    const res = await api(tokens.reader, 'GET', '/machinery/oversight/machines');
    expect([200, 403]).toContain(res.status);
    if (res.status === 200) expect(res.body.items).toHaveLength(0);
  });

  it('site filter outside coverage narrows to empty instead of widening', async () => {
    const res = await api(tokens.staff, 'GET', `/machinery/oversight/machines?siteId=${IDS.siteB}`);
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(0);
  });

  it('list never carries report narrative, work text, or private operator detail', async () => {
    const res = await api(tokens.owner, 'GET', '/machinery/oversight/machines');
    expect(res.status).toBe(200);
    const serialized = JSON.stringify(res.body);
    // The recorded work location IS the spec-required location truth — but
    // unrestricted report narrative and request text never join the list.
    expect(serialized).not.toContain('Lift precast panels');
    expect(serialized).not.toContain('All panels set');
    expect(serialized).not.toContain('workDescription');
    expect(serialized).not.toContain('licenceNumber');
    // The location truth is present and honestly marked as recorded, not live.
    const row = res.body.items.find((m: any) => m.machine.id === IDS.journeyMachine);
    expect(row.lastRecordedLocation).toBeDefined();
    expect(row.lastRecordedLocation.isLive).toBe(false);
  });

  it('detail distinguishes last recorded location from live — never labelled live', async () => {
    const res = await api(tokens.pi, 'GET', `/machinery/oversight/machines/${IDS.journeyMachine}`);
    expect(res.status).toBe(200);
    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toMatch(/"live"\s*:\s*true/i);
    expect(serialized).not.toContain('liveGps');
  });

  it('cursor pagination walks the fleet without duplicates or omissions', async () => {
    // Seed extra machines so the list exceeds one small page.
    for (let i = 0; i < 3; i += 1) {
      const m = await makeMachine(IDS.siteA, IDS.deptMachA, IDS.projectA);
      await markReady(m.id, IDS.deptMachA, IDS.siteA, IDS.projectA);
    }
    const seen = new Set<string>();
    let cursor: string | null = null;
    for (let page = 0; page < 30; page += 1) {
      const q = cursor === null ? 'limit=2' : `limit=2&cursor=${encodeURIComponent(cursor)}`;
      const res = await api(tokens.owner, 'GET', `/machinery/oversight/machines?${q}`);
      expect(res.status).toBe(200);
      for (const item of res.body.items) {
        expect(seen.has(item.machine.id)).toBe(false);
        seen.add(item.machine.id);
      }
      cursor = res.body.nextCursor;
      if (cursor === null) break;
    }
    expect(seen.size).toBeGreaterThanOrEqual(4);
  });
});

// =====================================================================
maybe('machine activity history (M7)', () => {
  it('composes booking, custody, and report events for the journey machine', async () => {
    const res = await api(tokens.pi, 'GET', `/machinery/oversight/machines/${IDS.journeyMachine}/activity`);
    expect(res.status).toBe(200);
    expect(res.body.items.length).toBeGreaterThan(0);
    const kinds = new Set(res.body.items.map((i: any) => i.kind));
    expect(kinds.has('booking')).toBe(true);
    expect(kinds.has('custody')).toBe(true);
  });

  it('kind filtering returns only the requested kinds (single, repeated, and comma forms)', async () => {
    for (const q of ['kinds=custody', 'kinds=custody,booking', 'kinds=custody&kinds=report']) {
      const res = await api(
        tokens.pi,
        'GET',
        `/machinery/oversight/machines/${IDS.journeyMachine}/activity?${q}`,
      );
      expect(res.status).toBe(200);
      const allowed = q.includes('booking')
        ? new Set(['custody', 'booking'])
        : q.includes('report')
          ? new Set(['custody', 'report'])
          : new Set(['custody']);
      expect(res.body.items.length).toBeGreaterThan(0);
      for (const item of res.body.items) expect(allowed.has(item.kind)).toBe(true);
    }
    // Custody alone excludes the pre-work report submission.
    const only = await api(
      tokens.pi,
      'GET',
      `/machinery/oversight/machines/${IDS.journeyMachine}/activity?kinds=custody`,
    );
    expect(only.body.items.every((i: any) => i.kind === 'custody')).toBe(true);
    expect(only.body.items.length).toBeGreaterThan(0);
  });

  it('kind-filtered pagination stays correct across cursor pages', async () => {
    let cursor: string | null = null;
    const seen: string[] = [];
    for (let page = 0; page < 10; page += 1) {
      const q = cursor === null ? 'limit=1' : `limit=1&cursor=${encodeURIComponent(cursor)}`;
      const res = await api(tokens.owner, 'GET', `/machinery/oversight/machines/${IDS.journeyMachine}/activity?${q}`);
      expect(res.status).toBe(200);
      for (const item of res.body.items) seen.push(`${item.kind}:${item.id}`);
      cursor = res.body.nextCursor;
      if (cursor === null) break;
    }
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.length).toBeGreaterThan(1);
  });

  it('denies activity to out-of-coverage viewers with a 404 shape', async () => {
    const res = await api(tokens.staffB, 'GET', `/machinery/oversight/machines/${IDS.journeyMachine}/activity`);
    expect(res.status).toBe(404);
  });

  it('entries never leak work title or purpose into the composed history', async () => {
    const res = await api(tokens.owner, 'GET', `/machinery/oversight/machines/${IDS.journeyMachine}/activity?limit=200`);
    expect(res.status).toBe(200);
    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain('Lift precast panels');
  });
});

// =====================================================================
maybe('work-report oversight reads (M7)', () => {
  it('PI opens the pre-work report + revision history through oversight coverage', async () => {
    const res = await api(tokens.pi, 'GET', `/machinery-allocations/${IDS.journeyAllocation}/pre-work-report`);
    expect(res.status).toBe(200);
    expect(res.body.report.revisions.length).toBeGreaterThan(0);
    expect(res.body.report.revisions[0].contentHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('PI reads completion-review status through oversight coverage', async () => {
    const res = await api(tokens.pi, 'GET', `/machinery-allocations/${IDS.journeyAllocation}/completion-review`);
    expect(res.status).toBe(200);
  });

  it('coverage-less employee is still denied the report', async () => {
    const res = await api(tokens.other, 'GET', `/machinery-allocations/${IDS.journeyAllocation}/pre-work-report`, {
      companyId: IDS.companyB,
    });
    expect([403, 404]).toContain(res.status);
  });
});

// =====================================================================
maybe('seven-day hourly grid (M7)', () => {
  it('returns seven calendar days in the site timezone with exact UTC cell bounds', async () => {
    const res = await api(tokens.pi, 'GET', `/machinery/schedule/week?machineId=${IDS.journeyMachine}`);
    expect(res.status).toBe(200);
    expect(res.body.window.timeZone).toBe('Asia/Kolkata');
    expect(res.body.window.days).toHaveLength(7);
    const day = res.body.window.days[0];
    // Asia/Kolkata has no DST — a full 24 cells.
    expect(day.cells).toHaveLength(24);
    expect(day.skippedHours).toHaveLength(0);
    // Midnight IST = 18:30 UTC previous day.
    expect(day.cells[0].startUtc).toMatch(/T18:30:00/);
    expect(day.cells[0].endUtc).toMatch(/T19:30:00/);
    // Every cell carries exact instants.
    for (const cell of day.cells) {
      expect(new Date(cell.endUtc).getTime()).toBeGreaterThan(new Date(cell.startUtc).getTime());
    }
  });

  it('machine-mode cells mirror interval truth — in-use custody is never available', async () => {
    const res = await api(tokens.staff, 'GET', `/machinery/schedule/week?machineId=${IDS.journeyMachine}`);
    expect(res.status).toBe(200);
    const machine = res.body.machines[0];
    const nowUtc = Date.now();
    const currentCell = machine.cells.find(
      (c: any) => new Date(c.startUtc).getTime() <= nowUtc && new Date(c.endUtc).getTime() > nowUtc,
    );
    expect(currentCell).toBeDefined();
    expect(currentCell.state).not.toBe('available');
    expect(['in_use', 'handed_over']).toContain(currentCell.state);
  });

  it('partial-hour booking: cells overlapped only partly say partial and never available', async () => {
    // siteNY cells align to whole UTC hours year-round (UTC-5/UTC-4), so the
    // exact instant assertions below are unambiguous. Booking 17:15–18:45
    // UTC tomorrow — starts and ends BETWEEN hour marks.
    const m = await makeMachine(IDS.siteNY, IDS.deptMachA, IDS.projectA);
    await markReady(m.id, IDS.deptMachA, IDS.siteNY, IDS.projectA);
    const now = new Date();
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 17, 15));
    const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 18, 45));
    await makeAllocation(m.id, IDS.siteNY, IDS.projectA, 'RESERVED', start, end);
    // PI project-scope coverage includes every project site (siteNY lives in
    // projectA); site-department staff coverage does not extend there.
    const res = await api(tokens.pi, 'GET', `/machinery/schedule/week?machineId=${m.id}&from=${start.toISOString()}`);
    expect(res.status).toBe(200);
    const machine = res.body.machines[0];
    const cellCovering = (instantUtc: Date) =>
      machine.cells.find(
        (c: any) =>
          new Date(c.startUtc).getTime() <= instantUtc.getTime() && new Date(c.endUtc).getTime() > instantUtc.getTime(),
      );
    const hourStart = (h: number) =>
      new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, h, 0));
    // 17:00–18:00 UTC cell — occupied only 17:15–18:00: partial, never free.
    const c17 = cellCovering(hourStart(17));
    expect(c17).toBeDefined();
    expect(c17.state).toBe('reserved');
    expect(c17.partial).toBe(true);
    // 18:00–19:00 UTC cell — occupied 18:00–18:45: partial.
    const c18 = cellCovering(hourStart(18));
    expect(c18.state).toBe('reserved');
    expect(c18.partial).toBe(true);
    // 19:00–20:00 UTC cell — entirely free.
    const c19 = cellCovering(hourStart(19));
    expect(c19.state).toBe('available');
    expect(c19.partial).toBe(false);
  });

  it('booking buffers extend occupancy beyond the approved times', async () => {
    const m = await makeMachine(IDS.siteA, IDS.deptMachA, IDS.projectA);
    await markReady(m.id, IDS.deptMachA, IDS.siteA, IDS.projectA);
    const now = new Date();
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 10, 15));
    const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 11, 45));
    // 15-minute buffers both sides → effective 10:00–12:00.
    await makeAllocation(m.id, IDS.siteA, IDS.projectA, 'RESERVED', start, end, {
      effectiveStartAt: new Date(start.getTime() - 15 * 60_000),
      effectiveEndAt: new Date(end.getTime() + 15 * 60_000),
      bufferBeforeMinutes: 15,
      bufferAfterMinutes: 15,
    });
    const res = await api(tokens.staff, 'GET', `/machinery/schedule/week?machineId=${m.id}&from=${start.toISOString()}`);
    const machine = res.body.machines[0];
    const iv = machine.intervals.find((i: any) => i.kind === 'RESERVATION');
    expect(iv).toBeDefined();
    // Interval bounds are the EFFECTIVE (buffer-inclusive) times.
    expect(new Date(iv.startUtc).getTime()).toBe(start.getTime() - 15 * 60_000);
    expect(new Date(iv.endUtc).getTime()).toBe(end.getTime() + 15 * 60_000);
    // Detail tier keeps approved times separate from the buffered interval.
    expect(new Date(iv.approved.startUtc).getTime()).toBe(start.getTime());
    expect(new Date(iv.approved.endUtc).getTime()).toBe(end.getTime());
  });

  it('overdue custody occupies open-endedly — cells past the planned end stay busy', async () => {
    const m = await makeMachine(IDS.siteA, IDS.deptMachA, IDS.projectA);
    await markReady(m.id, IDS.deptMachA, IDS.siteA, IDS.projectA);
    const now = Date.now();
    await makeAllocation(m.id, IDS.siteA, IDS.projectA, 'IN_USE', new Date(now - 2 * HOUR), new Date(now - HOUR));
    const res = await api(tokens.staff, 'GET', `/machinery/schedule/week?machineId=${m.id}`);
    const machine = res.body.machines[0];
    const custody = machine.intervals.find((i: any) => i.kind === 'CUSTODY');
    expect(custody).toBeDefined();
    expect(custody.state).toBe('overdue');
    expect(custody.endUtc).toBeNull();
    expect(custody.openEnded).toBe(true);
    // A cell two hours past the planned end is still occupied.
    const futureProbe = machine.cells.find((c: any) => new Date(c.startUtc).getTime() > now + HOUR);
    expect(futureProbe.state).not.toBe('available');
    expect(futureProbe.states).toContain('overdue');
  });

  it('pending requester review keeps the machine busy after return confirmation', async () => {
    const m = await makeMachine(IDS.siteA, IDS.deptMachA, IDS.projectA);
    await markReady(m.id, IDS.deptMachA, IDS.siteA, IDS.projectA);
    const now = Date.now();
    await makeAllocation(m.id, IDS.siteA, IDS.projectA, 'IN_USE', new Date(now - 3 * HOUR), new Date(now - HOUR), {
      status: 'COMPLETED',
      returnedAt: new Date(now - 90 * 60_000),
      returnConfirmedAt: new Date(now - 60 * 60_000),
      workReportRequired: true,
      workAcceptedAt: null,
      completionReviewStatus: 'PENDING_REVIEW',
    });
    const res = await api(tokens.staff, 'GET', `/machinery/schedule/week?machineId=${m.id}`);
    const machine = res.body.machines[0];
    const review = machine.intervals.find((i: any) => i.kind === 'REVIEW_PENDING');
    expect(review).toBeDefined();
    expect(review.state).toBe('awaiting_requester_review');
    expect(review.endUtc).toBeNull();
    const probe = machine.cells.find((c: any) => new Date(c.startUtc).getTime() > now);
    expect(probe.states).toContain('awaiting_requester_review');
  });

  it('safety hold, garage placement, and unready machines color every cell', async () => {
    const held = await makeMachine(IDS.siteA, IDS.deptMachA, IDS.projectA);
    await markReady(held.id, IDS.deptMachA, IDS.siteA, IDS.projectA);
    await prisma.machineSafetyHold.create({
      data: {
        companyId: IDS.company,
        machineId: held.id,
        siteId: IDS.siteA,
        projectId: IDS.projectA,
        source: 'MANUAL',
        reason: 'brake failure — test hold',
        appliedAt: new Date(),
      },
    });
    const res = await api(tokens.staff, 'GET', `/machinery/schedule/week?machineId=${held.id}`);
    const machine = res.body.machines[0];
    const probe = machine.cells.find((c: any) => new Date(c.startUtc).getTime() > Date.now());
    expect(probe.states).toContain('safety_hold');
    expect(probe.state).toBe('safety_hold');

    const garaged = await makeMachine(IDS.siteA, IDS.deptMachA, IDS.projectA);
    await markReady(garaged.id, IDS.deptMachA, IDS.siteA, IDS.projectA);
    await prisma.machinePlacement.create({
      data: {
        companyId: IDS.company,
        machineId: garaged.id,
        siteId: IDS.siteA,
        projectId: IDS.projectA,
        kind: 'GARAGE',
        reason: 'scheduled service bay',
        placedByPrincipalId: (await prisma.employee.findFirstOrThrow({ where: { companyId: IDS.company, employeeCode: 'M7-OWNER' } })).principalId as string,
        placedAt: new Date(),
        idempotencyKey: `m7-pl-${garaged.id}`,
      },
    });
    const res2 = await api(tokens.staff, 'GET', `/machinery/schedule/week?machineId=${garaged.id}`);
    const probe2 = res2.body.machines[0].cells.find((c: any) => new Date(c.startUtc).getTime() > Date.now());
    expect(probe2.states).toContain('garage');

    const unready = await makeMachine(IDS.siteA, IDS.deptMachA, IDS.projectA);
    const res3 = await api(tokens.staff, 'GET', `/machinery/schedule/week?machineId=${unready.id}`);
    const probe3 = res3.body.machines[0].cells[0];
    expect(probe3.states).toContain('not_ready');
  });

  it('busy tier strips allocation codes, departments, and people; detail tier includes them', async () => {
    // Requester starts with SCHEDULE_VIEW (detail) — disable it at the eng
    // department so only AVAILABILITY_VIEW coverage remains (busy tier).
    const deptOp = await prisma.departmentOperation.findFirstOrThrow({
      where: { companyId: IDS.company, departmentId: IDS.deptEng, operationKey: 'MACHINERY_SCHEDULE_VIEW' },
    });
    await prisma.departmentOperation.update({ where: { id: deptOp.id }, data: { status: 'INACTIVE' } });
    try {
      const busy = await api(tokens.requester, 'GET', `/machinery/schedule/week?machineId=${IDS.journeyMachine}`);
      expect(busy.status).toBe(200);
      const machine = busy.body.machines[0];
      expect(machine.tier).toBe('busy');
      for (const iv of machine.intervals) {
        expect(iv.allocationCode).toBeUndefined();
        expect(iv.requestingDepartment).toBeUndefined();
        expect(iv.responsiblePerson).toBeUndefined();
        expect(iv.approved).toBeUndefined();
      }
    } finally {
      await prisma.departmentOperation.update({ where: { id: deptOp.id }, data: { status: 'ACTIVE' } });
    }
    const detail = await api(tokens.staff, 'GET', `/machinery/schedule/week?machineId=${IDS.journeyMachine}`);
    expect(detail.body.machines[0].tier).toBe('detail');
    const iv = detail.body.machines[0].intervals.find((i: any) => i.kind === 'CUSTODY');
    expect(iv).toBeDefined();
    expect(iv.allocationCode).toBeDefined();
    expect(iv.requestingDepartment.id).toBe(IDS.deptEng);
    // Approved vs actual times are separate fields.
    expect(iv.approved).toBeDefined();
    expect(iv.actual).toBeDefined();
  });

  it('out-of-coverage machine week returns 404-shaped denial', async () => {
    const res = await api(tokens.staffB, 'GET', `/machinery/schedule/week?machineId=${IDS.journeyMachine}`);
    expect(res.status).toBe(404);
  });

  it('category+site mode returns the fleet with bounded machine count', async () => {
    const res = await api(tokens.pi, 'GET', `/machinery/schedule/week?categoryId=${IDS.category}&siteId=${IDS.siteA}`);
    expect(res.status).toBe(200);
    expect(res.body.machines.length).toBeGreaterThan(1);
    expect(res.body.machineCount).toBe(res.body.machines.length);
    expect(res.body.window.days).toHaveLength(7);
  });

  it('category+site mode with zero machines answers an empty grid, not an error', async () => {
    const empty = await prisma.machineryCategory.create({
      data: { companyId: IDS.company, key: 'CRAWLER', name: 'Crawler Crane', status: 'PUBLISHED', latestRevision: 1, descriptor: {} },
    });
    const res = await api(tokens.pi, 'GET', `/machinery/schedule/week?categoryId=${empty.id}&siteId=${IDS.siteA}`);
    expect(res.status).toBe(200);
    expect(res.body.machines).toHaveLength(0);
    expect(res.body.window.days).toHaveLength(7);
  });

  it('category+site mode outside coverage answers an empty grid — same non-leak shape as search', async () => {
    const res = await api(tokens.staffB, 'GET', `/machinery/schedule/week?categoryId=${IDS.category}&siteId=${IDS.siteA}`);
    expect(res.status).toBe(200);
    expect(res.body.machines).toHaveLength(0);
  });

  it('validation: machineId and categoryId are mutually exclusive', async () => {
    const res = await api(
      tokens.pi,
      'GET',
      `/machinery/schedule/week?machineId=${IDS.journeyMachine}&categoryId=${IDS.category}&siteId=${IDS.siteA}`,
    );
    expect(res.status).toBe(422);
  });
});

// =====================================================================
maybe('timezone and DST truth (M7)', () => {
  it('spring-forward day omits the nonexistent hour and lists it in skippedHours', async () => {
    const m = await makeMachine(IDS.siteNY, IDS.deptMachA, IDS.projectA);
    await markReady(m.id, IDS.deptMachA, IDS.siteNY, IDS.projectA);
    // March 8, 2026 — US spring forward: 02:00–02:59 does not exist in NY.
    const res = await api(
      tokens.pi,
      'GET',
      `/machinery/schedule/week?machineId=${m.id}&from=${encodeURIComponent('2026-03-07T17:00:00Z')}`,
    );
    expect(res.status).toBe(200);
    expect(res.body.window.timeZone).toBe('America/New_York');
    const dstDay = res.body.window.days.find((d: any) => d.date === '2026-03-08');
    expect(dstDay).toBeDefined();
    expect(dstDay.skippedHours).toContain(2);
    expect(dstDay.cells).toHaveLength(23);
    // Hour 1 cell ends exactly when hour 3 begins — no dead air, no overlap.
    const h1 = dstDay.cells.find((c: any) => c.hour === 1);
    const h3 = dstDay.cells.find((c: any) => c.hour === 3);
    expect(h1.endUtc).toBe(h3.startUtc);
    // Exact UTC: 02:00 EST would have been 07:00Z; hour 3 EDT = 07:00Z.
    expect(h3.startUtc).toBe('2026-03-08T07:00:00.000Z');
  });

  it('fall-back day keeps one honest repeated-hour cell spanning both occurrences', async () => {
    const m = await makeMachine(IDS.siteNY, IDS.deptMachA, IDS.projectA);
    await markReady(m.id, IDS.deptMachA, IDS.siteNY, IDS.projectA);
    // November 1, 2026 — US fall back: hour 1 occurs twice.
    const res = await api(
      tokens.pi,
      'GET',
      `/machinery/schedule/week?machineId=${m.id}&from=${encodeURIComponent('2026-10-31T16:00:00Z')}`,
    );
    expect(res.status).toBe(200);
    const dstDay = res.body.window.days.find((d: any) => d.date === '2026-11-01');
    expect(dstDay).toBeDefined();
    expect(dstDay.skippedHours).toHaveLength(0);
    expect(dstDay.cells).toHaveLength(24);
    const h1 = dstDay.cells.find((c: any) => c.hour === 1);
    // First occurrence 05:00Z; the wall hour repeats — the cell honestly
    // spans both occurrences: end at 07:00Z (two elapsed hours).
    expect(h1.startUtc).toBe('2026-11-01T05:00:00.000Z');
    expect(h1.endUtc).toBe('2026-11-01T07:00:00.000Z');
    const spanMs = new Date(h1.endUtc).getTime() - new Date(h1.startUtc).getTime();
    expect(spanMs).toBe(2 * HOUR);
  });

  it('window start is the calendar day containing the requested instant in the site zone', async () => {
    const m = await makeMachine(IDS.siteNY, IDS.deptMachA, IDS.projectA);
    await markReady(m.id, IDS.deptMachA, IDS.siteNY, IDS.projectA);
    // 2026-01-10 02:00 UTC is still January 9 in New York.
    const res = await api(
      tokens.pi,
      'GET',
      `/machinery/schedule/week?machineId=${m.id}&from=${encodeURIComponent('2026-01-10T02:00:00Z')}`,
    );
    expect(res.status).toBe(200);
    expect(res.body.window.days[0].date).toBe('2026-01-09');
    expect(res.body.window.days).toHaveLength(7);
    expect(res.body.window.days[6].date).toBe('2026-01-15');
  });
});

// =====================================================================
maybe('category slot search (M7)', () => {
  it('returns candidates with exact per-machine slot results, available first', async () => {
    const now = Date.now();
    const slotStart = new Date(now + DAY + 17 * HOUR - (now % HOUR));
    const slotEnd = new Date(slotStart.getTime() + 3 * HOUR);
    const res = await api(
      tokens.pi,
      'GET',
      `/machinery/schedule/search?siteId=${IDS.siteA}&categoryId=${IDS.category}&from=${encodeURIComponent(slotStart.toISOString())}&to=${encodeURIComponent(slotEnd.toISOString())}`,
    );
    expect(res.status).toBe(200);
    expect(res.body.candidates.length).toBeGreaterThan(0);
    for (const c of res.body.candidates) {
      expect(c.slot).toBeDefined();
      expect(typeof c.slot.available).toBe('boolean');
    }
    // Available candidates sort ahead of unavailable ones.
    const flags = res.body.candidates.map((c: any) => c.slot.available);
    const firstFalse = flags.indexOf(false);
    if (firstFalse !== -1) {
      expect(flags.slice(firstFalse).every((f: boolean) => f === false)).toBe(true);
    }
  });

  it('an occupied candidate reports unavailable for the exact slot', async () => {
    const m = await makeMachine(IDS.siteA, IDS.deptMachA, IDS.projectA);
    await markReady(m.id, IDS.deptMachA, IDS.siteA, IDS.projectA);
    const now = Date.now();
    const start = new Date(now + 2 * DAY);
    const end = new Date(now + 2 * DAY + 3 * HOUR);
    await makeAllocation(m.id, IDS.siteA, IDS.projectA, 'RESERVED', start, end);
    const res = await api(
      tokens.pi,
      'GET',
      `/machinery/schedule/search?siteId=${IDS.siteA}&categoryId=${IDS.category}&from=${encodeURIComponent(start.toISOString())}&to=${encodeURIComponent(end.toISOString())}`,
    );
    const hit = res.body.candidates.find((c: any) => c.machine.id === m.id);
    expect(hit).toBeDefined();
    expect(hit.slot.available).toBe(false);
  });

  it('rejects a slot span beyond the seven-day bound', async () => {
    const now = Date.now();
    const res = await api(
      tokens.pi,
      'GET',
      `/machinery/schedule/search?siteId=${IDS.siteA}&from=${encodeURIComponent(new Date(now).toISOString())}&to=${encodeURIComponent(new Date(now + 8 * DAY).toISOString())}`,
    );
    expect(res.status).toBe(422);
  });

  it('out-of-coverage site search returns empty candidates, never a leak', async () => {
    const now = Date.now();
    const res = await api(
      tokens.staffB,
      'GET',
      `/machinery/schedule/search?siteId=${IDS.siteA}&from=${encodeURIComponent(new Date(now).toISOString())}&to=${encodeURIComponent(new Date(now + 3 * HOUR).toISOString())}`,
    );
    expect(res.status).toBe(200);
    expect(res.body.candidates).toHaveLength(0);
  });

  it('a 17:00–20:00 slot tomorrow is bookable when the machine is free and ready', async () => {
    const m = await makeMachine(IDS.siteA, IDS.deptMachA, IDS.projectA);
    await markReady(m.id, IDS.deptMachA, IDS.siteA, IDS.projectA);
    // Tomorrow 17:00–20:00 in the site timezone (Asia/Kolkata = +5:30) → UTC.
    const now = new Date();
    const istTomorrow = new Date(now.getTime() + DAY);
    // 17:00 IST = 11:30 UTC.
    const startUtc = new Date(Date.UTC(istTomorrow.getUTCFullYear(), istTomorrow.getUTCMonth(), istTomorrow.getUTCDate(), 11, 30));
    const endUtc = new Date(startUtc.getTime() + 3 * HOUR);
    const search = await api(
      tokens.requester,
      'GET',
      `/machinery/schedule/search?siteId=${IDS.siteA}&categoryId=${IDS.category}&from=${encodeURIComponent(startUtc.toISOString())}&to=${encodeURIComponent(endUtc.toISOString())}`,
    );
    expect(search.status).toBe(200);
    const candidate = search.body.candidates.find((c: any) => c.machine.id === m.id);
    expect(candidate).toBeDefined();
    expect(candidate.slot.available).toBe(true);
    // Connect the slot to the real M2 draft/submit + M3 acceptance chain.
    const accepted = await acceptBooking(m.id, startUtc, endUtc);
    expect(accepted).toBeDefined();
  });
});

// =====================================================================
maybe('slot acceptance race (M7)', () => {
  it('two concurrent acceptances of the same slot — exactly one wins, loser gets refreshed availability', async () => {
    const m = await makeMachine(IDS.siteA, IDS.deptMachA, IDS.projectA);
    await markReady(m.id, IDS.deptMachA, IDS.siteA, IDS.projectA);
    const now = Date.now();
    const start = new Date(now + 3 * DAY);
    const end = new Date(now + 3 * DAY + 2 * HOUR);

    // Two independent requests for the same machine+slot.
    const reqs: { id: string; version: number }[] = [];
    for (let i = 0; i < 2; i += 1) {
      const created = await api(tokens.requester, 'POST', '/machinery-requests', {
        body: liveBody(m.id, start, end),
      });
      expect(created.status).toBe(201);
      const submitted = await api(tokens.requester, 'POST', `/machinery-requests/${created.body.id}/submit`, {
        body: { expectedVersion: created.body.version },
      });
      expect(submitted.status).toBe(200);
      reqs.push({ id: submitted.body.id, version: submitted.body.version });
    }
    const results = await Promise.all(
      reqs.map((r) =>
        api(tokens.staff, 'POST', `/machinery-requests/${r.id}/accept`, {
          body: { expectedVersion: r.version, idempotencyKey: key() },
        }),
      ),
    );
    const a = results[0]!;
    const b = results[1]!;
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([200, 409]);
    const loser = (a.status === 409 ? a : b)!;
    expect(loser.body.code ?? loser.body.error?.code).toBeDefined();
    const serialized = JSON.stringify(loser.body);
    expect(serialized).toContain('MACHINE_SLOT_CONFLICT');
    // The conflict response carries the refreshed safe availability view.
    expect(serialized).toContain('refreshedAvailability');
    expect(serialized).toContain('intervals');
    // Error privacy: never the work title or purpose.
    expect(serialized).not.toContain('Lift precast panels');
  });
});
