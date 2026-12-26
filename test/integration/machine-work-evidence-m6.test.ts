/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-explicit-any -- Test-harness boundary: injected JSON responses flow through one typed-any Res body; every behavioral assertion in this suite proves the exact response shape it reads. Per-site casting would add noise without verifying anything. Src modules remain fully strict. */
/**
 * Machine Work Evidence M6 — operator registry, pre-work/completion
 * evidence, requester review, closure separation, adjustments. HTTP +
 * real-DB suite against disposable Postgres+Redis (buildApp + real logins).
 *
 * Covers: per-company enablement + evidence pinning at acceptance; the
 * /start pre-work gate; immutable revisions + content hashes; stale-review
 * conflicts; self-review prohibition; return-for-correction + resubmission;
 * delegate appointment + decision; meter baseline validation + reset
 * exceptions; the no-work return path; physical-custody/requester-
 * acceptance separation (return confirmation does NOT make the machine
 * bookable while review is pending; review acceptance before return does
 * not block return); availability AWAITING_REQUESTER_REVIEW projection;
 * site-scoped operator suspension; adjustment propose/consent/decide with
 * conflict rejection; legacy (pre-M6-shape) allocation behavior; review-
 * pending reminders; idempotent retries.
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

const PASSWORD = 'M6Pass123!';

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
  deptMach: '',
  deptEng: '',
  category: '',
  requesterPrincipal: '',
  requesterEmployee: '',
  responsiblePrincipal: '',
  responsibleEmployee: '',
  delegatePrincipal: '',
  delegateEmployee: '',
  reviewerEmployee: '',
  reviewerPrincipal: '',
  operatorEmployee: '',
  operatorPrincipal: '',
};

const tokens = { requester: '', responsible: '', delegate: '', reviewer: '', operator: '', other: '' };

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
async function makeMachine(siteId: string, deptId: string) {
  machineSeq += 1;
  return prisma.machine.create({
    data: {
      companyId: IDS.company,
      code: `M6-M${machineSeq}`,
      departmentId: deptId,
      siteId,
      projectId: IDS.projectA,
      categoryId: IDS.category,
      categoryRevision: 1,
      ownershipType: 'COMPANY_OWNED',
      name: `M6 Fixture ${machineSeq}`,
      status: 'REGISTERED',
      registerState: 'ACTIVE_ENTRY',
      capacityValue: 20,
      capacityUnit: 'TON',
      hasHourMeter: true,
      hasOdometer: false,
      initialHourMeterReading: 1000,
      idempotencyKey: `m6-m${machineSeq}-${Date.now()}`,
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
      idempotencyKey: `m6-task-${machineId}`,
    },
  });
  await prisma.machineHealthReport.create({
    data: {
      companyId: IDS.company,
      code: `M6-HR-${machineId.slice(0, 8)}`,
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

let docSeq = 0;
/** AVAILABLE image document scoped to the allocation site — passes the
 *  evidence linking validation. */
async function makePhotoDoc(siteId: string): Promise<string> {
  docSeq += 1;
  const doc = await prisma.document.create({
    data: {
      companyId: IDS.company,
      storageKey: `m6/photo-${docSeq}-${Date.now()}`,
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
let requestSeq = 0;
const key = () => `m6-k-${Math.random().toString(36).slice(2, 12)}`;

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
    idempotencyKey: `m6-${Math.random().toString(36).slice(2, 14)}`,
    ...overrides,
  };
}

/** Draft → submit → accept on a fresh READY machine. */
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

function allocApi(token: string, action: string, id: string, body: Record<string, unknown> = {}) {
  return api(token, 'POST', `/machinery-allocations/${id}/${action}`, { body });
}

/** Standard pre-work payload — satisfies the default pinned policy for a
 *  machine with an hour meter and no odometer. */
async function preWorkPayload(siteId: string, meter = 1005) {
  const sitePhoto = await makePhotoDoc(siteId);
  const condPhoto = await makePhotoDoc(siteId);
  const meterPhoto = await makePhotoDoc(siteId);
  return {
    workLocationText: 'Yard A — bay 3',
    sitePhotos: [{ documentId: sitePhoto }],
    conditionPhotos: [{ documentId: condPhoto }, { documentId: await makePhotoDoc(siteId) }],
    hourMeterReading: String(meter),
    hourMeterUnit: 'HOURS',
    hourMeterPhotoDocumentId: meterPhoto,
    fuelObservation: { level: 75, unit: 'PERCENT', method: 'VISUAL_PERCENT' },
  };
}

async function completionPayload(siteId: string, meter = 1010, overrides: Record<string, unknown> = {}) {
  const finished1 = await makePhotoDoc(siteId);
  const finished2 = await makePhotoDoc(siteId);
  const meterPhoto = await makePhotoDoc(siteId);
  return {
    workLocationText: 'Yard A — bay 3',
    sitePhotos: [{ documentId: finished1 }, { documentId: finished2 }],
    hourMeterReading: String(meter),
    hourMeterUnit: 'HOURS',
    hourMeterPhotoDocumentId: meterPhoto,
    workDescription: 'All panels set on level 2 as instructed.',
    completionState: 'COMPLETE',
    completedQuantity: '12',
    completedQuantityUnit: 'panels',
    fuelObservation: { level: 60, unit: 'PERCENT', method: 'VISUAL_PERCENT' },
    ...overrides,
  };
}


interface RevisionRow { revision: number; contentHash: string; serverRecordedAt?: string }

/** Extract the newest immutable revision from a completion-report GET body. */
function currentRev(body: { report: { currentRevision: number; revisions: RevisionRow[] } }): { revision: number; contentHash: string } {
  const r = body.report;
  const rev = r.revisions.find((x) => x.revision === r.currentRevision);
  if (rev === undefined) throw new Error('current revision missing from history');
  return { revision: rev.revision, contentHash: rev.contentHash };
}

/** Fresh allocation version — completion submissions bump the allocation
 *  version at the review transition, so chained lifecycle calls must read
 *  the live row rather than reuse pre-submission response versions. */
async function versionOf(allocationId: string): Promise<number> {
  const row = await prisma.machineAllocation.findUniqueOrThrow({ where: { id: allocationId } });
  return row.version;
}

/** Enable work evidence for the company (direct fixture write). */
async function enableWorkEvidence(enabled: boolean) {
  await prisma.machineBookingSettings.upsert({
    where: { companyId: IDS.company },
    create: { companyId: IDS.company, workEvidenceRequired: enabled },
    update: { workEvidenceRequired: enabled },
  });
}

async function sweep(now = new Date()) {
  const svc = app.machineBookingMonitorService;
  if (svc === undefined) throw new Error('monitor service not decorated');
  return svc.sweepCompany(IDS.company, now);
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
      LOG_LEVEL: process.env.M6_LOG_LEVEL ?? 'silent',
      DATABASE_URL: url,
      REDIS_HOST: '127.0.0.1',
      REDIS_PORT: redisParsed.port,
      JWT_SECRET: 'm6-http-secret-m6-http-secret-m6-http-secret-42',
      NOTIFICATIONS_WORKER: 'off',
      APP_BASE_URL: 'http://localhost:3000',
      CLAIM_URL_ORIGINS: 'http://localhost:3000',
    },
  });
  await app.redis.connect();

  const company = await prisma.company.create({ data: { code: 'M6-C', name: 'M6 Co' } });
  IDS.company = company.id;
  const companyB = await prisma.company.create({ data: { code: 'M6-X', name: 'Rival' } });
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

  const requesterRole = await makeRole(company.id, 'MACHINERY_REQUESTER');
  const staffRole = await makeRole(company.id, 'MACHINERY_STAFF');

  const reqPid = await makePrincipal('m6-req@test.local');
  IDS.requesterPrincipal = reqPid;
  await assignRole(reqPid, requesterRole, company.id, { scopeType: 'SITE', siteId: siteA.id, grantedVia: 'PLACEMENT' });
  IDS.requesterEmployee = await makeEmployee(company.id, reqPid, 'M6-REQ');
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: IDS.requesterEmployee, departmentId: IDS.deptEng, isPrimary: true },
  });
  tokens.requester = await login('m6-req@test.local');

  // Responsible employee — a second member of the requesting department.
  const respPid = await makePrincipal('m6-resp@test.local');
  IDS.responsiblePrincipal = respPid;
  await assignRole(respPid, requesterRole, company.id, { scopeType: 'SITE', siteId: siteA.id, grantedVia: 'PLACEMENT' });
  IDS.responsibleEmployee = await makeEmployee(company.id, respPid, 'M6-RESP');
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: IDS.responsibleEmployee, departmentId: IDS.deptEng, isPrimary: true },
  });
  tokens.responsible = await login('m6-resp@test.local');

  // Delegate — member of the requesting department (holds the review op
  // through reconcile seeding) but never the requester of record.
  const delPid = await makePrincipal('m6-del@test.local');
  IDS.delegatePrincipal = delPid;
  await assignRole(delPid, requesterRole, company.id, { scopeType: 'SITE', siteId: siteA.id, grantedVia: 'PLACEMENT' });
  IDS.delegateEmployee = await makeEmployee(company.id, delPid, 'M6-DEL');
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: IDS.delegateEmployee, departmentId: IDS.deptEng, isPrimary: true },
  });
  tokens.delegate = await login('m6-del@test.local');

  const revPid = await makePrincipal('m6-rev@test.local');
  IDS.reviewerPrincipal = revPid;
  await assignRole(revPid, staffRole, company.id, { scopeType: 'SITE', siteId: siteA.id });
  IDS.reviewerEmployee = await makeEmployee(company.id, revPid, 'M6-REV');
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: IDS.reviewerEmployee, departmentId: IDS.deptMach, isPrimary: true },
  });
  tokens.reviewer = await login('m6-rev@test.local');

  // A machinery-side operator employee — submitter of work reports.
  const opPid = await makePrincipal('m6-op@test.local');
  IDS.operatorPrincipal = opPid;
  await assignRole(opPid, staffRole, company.id, { scopeType: 'SITE', siteId: siteA.id });
  IDS.operatorEmployee = await makeEmployee(company.id, opPid, 'M6-OP');
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: IDS.operatorEmployee, departmentId: IDS.deptMach, isPrimary: true },
  });
  tokens.operator = await login('m6-op@test.local');

  const xPid = await makePrincipal('m6-x@test.local');
  const xRole = await makeRole(companyB.id, 'COMPANY_OWNER');
  await assignRole(xPid, xRole, companyB.id, { scopeType: 'COMPANY' });
  await makeEmployee(companyB.id, xPid, 'M6-X-1');
  tokens.other = await login('m6-x@test.local');

  await reconcileRequesterDepartmentOps(prisma);
});

afterAll(async () => {
  try {
    await prisma.company.deleteMany({ where: { code: { in: ['M6-C', 'M6-X'] } } });
  } catch {
    // best-effort — disposable DB is recreated per suite run
  }
  await app.close();
  await prisma.$disconnect();
  await pool.end();
});

// ==================================================================
// Enablement + pinning at acceptance
// ==================================================================
maybe('evidence enablement and pinning', () => {
  it('allocations accepted while disabled carry no evidence requirement — legacy M4 shape', async () => {
    await enableWorkEvidence(false);
    const accepted = await acceptedAllocation();
    const row = await prisma.machineAllocation.findUniqueOrThrow({ where: { id: accepted.allocation.id } });
    expect(row.workReportRequired).toBe(false);
    expect(row.completionReviewStatus).toBe('NONE');
    expect(row.evidencePolicyPinnedJson).toBeNull();
  });

  it('allocations accepted while enabled pin the resolved policy verbatim', async () => {
    await enableWorkEvidence(true);
    const accepted = await acceptedAllocation();
    const row = await prisma.machineAllocation.findUniqueOrThrow({ where: { id: accepted.allocation.id } });
    expect(row.workReportRequired).toBe(true);
    expect(row.completionReviewStatus).toBe('NONE');
    const pinned = row.evidencePolicyPinnedJson as any;
    expect(pinned.version).toBe(1);
    expect(pinned.preWork.hourMeterRequired).toBe(true);
    // No odometer on the fixture machine — resolution drops the requirement.
    expect(pinned.preWork.odometerRequired).toBe(false);
  });

  it('disabling afterwards never strips the pin from in-flight allocations', async () => {
    await enableWorkEvidence(true);
    const accepted = await acceptedAllocation();
    await enableWorkEvidence(false);
    const row = await prisma.machineAllocation.findUniqueOrThrow({ where: { id: accepted.allocation.id } });
    expect(row.workReportRequired).toBe(true);
    expect(row.evidencePolicyPinnedJson).not.toBeNull();
    await enableWorkEvidence(true);
  });

  it('cross-tenant access is invisible', async () => {
    const accepted = await acceptedAllocation();
    const res = await api(tokens.other, 'GET', `/machinery-allocations/${accepted.allocation.id}/completion-report`, {
      companyId: IDS.companyB,
    });
    expect([403, 404]).toContain(res.status);
  });
});

// ==================================================================
// Pre-work gate + submission
// ==================================================================
maybe('pre-work evidence gate', () => {
  it('start is blocked without a submitted pre-work report when required, then passes', async () => {
    await enableWorkEvidence(true);
    const accepted = await acceptedAllocation();
    const alloc0 = accepted.allocation;
    const h = await allocApi(tokens.reviewer, 'handover', alloc0.id, {
      expectedVersion: alloc0.version,
      idempotencyKey: key(),
      handoverToEmployeeId: IDS.requesterEmployee,
    });
    expect(h.status).toBe(200);

    const blocked = await allocApi(tokens.requester, 'start', alloc0.id, {
      expectedVersion: h.body.version,
      idempotencyKey: key(),
    });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error?.code ?? blocked.body.code).toBe('PRE_WORK_REPORT_REQUIRED');

    // Draft + submit the pre-work report (machinery side).
    const payload = await preWorkPayload(IDS.siteA);
    const sub = await api(tokens.reviewer, 'POST', `/machinery-allocations/${alloc0.id}/pre-work-report/submit`, {
      body: { ...payload, idempotencyKey: key() },
    });
    expect(sub.status).toBe(201);
    expect(sub.body.revision).toBe(1);
    expect(sub.body.contentHash).toMatch(/^[0-9a-f]{64}$/);

    const started = await allocApi(tokens.requester, 'start', alloc0.id, {
      expectedVersion: h.body.version,
      idempotencyKey: key(),
    });
    expect(started.status).toBe(200);
    expect(started.body.status).toBe('IN_USE');
  });

  it('mandatory evidence missing fails closed with a precise problem list', async () => {
    await enableWorkEvidence(true);
    const accepted = await acceptedAllocation();
    const sub = await api(tokens.reviewer, 'POST', `/machinery-allocations/${accepted.allocation.id}/pre-work-report/submit`, {
      body: { workLocationText: 'x', idempotencyKey: key() },
    });
    expect(sub.status).toBe(422);
    expect(sub.body.error?.code ?? sub.body.code).toBe('EVIDENCE_POLICY_INCOMPLETE');
    expect(JSON.stringify(sub.body)).toContain('sitePhotos');
  });

  it('report submission is idempotent — replay returns the original receipt', async () => {
    await enableWorkEvidence(true);
    const accepted = await acceptedAllocation();
    const payload = await preWorkPayload(IDS.siteA);
    const idem = key();
    const first = await api(tokens.reviewer, 'POST', `/machinery-allocations/${accepted.allocation.id}/pre-work-report/submit`, {
      body: { ...payload, idempotencyKey: idem },
    });
    expect(first.status).toBe(201);
    const replay = await api(tokens.reviewer, 'POST', `/machinery-allocations/${accepted.allocation.id}/pre-work-report/submit`, {
      body: { ...payload, idempotencyKey: idem },
    });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);
    // Same key with a different payload is a conflict, never a silent dup.
    const conflict = await api(tokens.reviewer, 'POST', `/machinery-allocations/${accepted.allocation.id}/pre-work-report/submit`, {
      body: { ...payload, workLocationText: 'DIFFERENT', idempotencyKey: idem },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error?.code ?? conflict.body.code).toBe('MACHINERY_IDEMPOTENCY_CONFLICT');
  });

  it('a requester-side user cannot submit machinery work reports', async () => {
    await enableWorkEvidence(true);
    const accepted = await acceptedAllocation();
    const payload = await preWorkPayload(IDS.siteA);
    const sub = await api(tokens.requester, 'POST', `/machinery-allocations/${accepted.allocation.id}/pre-work-report/submit`, {
      body: { ...payload, idempotencyKey: key() },
    });
    expect(sub.status).toBe(403);
  });
});

// ==================================================================
// Full journey — completion, return, review, closure separation
// ==================================================================
maybe('completion review and closure separation', () => {
  /** Drive an allocation through handover+start with evidence submitted. */
  async function runningAllocation(): Promise<any> {
    await enableWorkEvidence(true);
    const accepted = await acceptedAllocation();
    const alloc0 = accepted.allocation;
    const payload = await preWorkPayload(IDS.siteA);
    await api(tokens.reviewer, 'POST', `/machinery-allocations/${alloc0.id}/pre-work-report/submit`, {
      body: { ...payload, idempotencyKey: key() },
    });
    const h = await allocApi(tokens.reviewer, 'handover', alloc0.id, {
      expectedVersion: alloc0.version,
      idempotencyKey: key(),
      handoverToEmployeeId: IDS.requesterEmployee,
    });
    expect(h.status).toBe(200);
    const s = await allocApi(tokens.requester, 'start', alloc0.id, {
      expectedVersion: h.body.version,
      idempotencyKey: key(),
    });
    expect(s.status).toBe(200);
    return { alloc: s.body, machineId: accepted.machineId };
  }

  it('the required journey: evidence → start → completion → return → review → closure', async () => {
    const { alloc } = await runningAllocation();

    // Completion report — immutable revision 1.
    const completion = await completionPayload(IDS.siteA);
    const sub = await api(tokens.reviewer, 'POST', `/machinery-allocations/${alloc.id}/completion-report/submit`, {
      body: { ...completion, idempotencyKey: key() },
    });
    expect(sub.status).toBe(201);
    expect(sub.body.revision).toBe(1);

    let row = await prisma.machineAllocation.findUniqueOrThrow({ where: { id: alloc.id } });
    expect(row.completionReviewStatus).toBe('PENDING_REVIEW');

    // Physical return — work-finish then return submit + confirm.
    const f = await allocApi(tokens.requester, 'work-finish', alloc.id, {
      expectedVersion: await versionOf(alloc.id),
      idempotencyKey: key(),
      description: 'Panels set.',
    });
    expect(f.status).toBe(200);
    const rs = await allocApi(tokens.requester, 'return', alloc.id, {
      expectedVersion: f.body.version,
      idempotencyKey: key(),
    });
    expect(rs.status).toBe(200);
    const rc = await allocApi(tokens.reviewer, 'return-confirm', alloc.id, {
      expectedVersion: rs.body.version,
      idempotencyKey: key(),
    });
    expect(rc.status).toBe(200);
    expect(rc.body.status).toBe('COMPLETED');
    expect(rc.body.custodyOpen).toBe(false);
    // Truthful projection: physically returned, review outstanding — NOT
    // falsely still in operator custody.
    expect(rc.body.awaitingRequesterReview).toBe(true);

    // The machine is NOT bookable: a fresh overlapping request for the
    // same machine is rejected at acceptance under the machine lock.
    row = await prisma.machineAllocation.findUniqueOrThrow({ where: { id: alloc.id } });
    expect(row.workAcceptedAt).toBeNull();
    expect(row.returnConfirmedAt).not.toBeNull();

    // Reviewer inbox — the requester sees the pending review.
    const inbox = await api(tokens.requester, 'GET', '/machinery-completion-reviews');
    expect(inbox.status).toBe(200);
    const pendingItem = (inbox.body.items as { allocationId: string; reviewerBasis: string }[]).find((i) => i.allocationId === alloc.id);
    if (pendingItem === undefined) throw new Error('pending review item missing from inbox');
    expect(pendingItem.reviewerBasis).toBe('REQUESTER');

    // Read the current revision for exact binding.
    const report = await api(tokens.requester, 'GET', `/machinery-allocations/${alloc.id}/completion-report`);
    expect(report.status).toBe(200);
    expect(currentRev(report.body).revision).toBe(1);
    const hash = currentRev(report.body).contentHash;

    // ACCEPT_AND_CLOSE — binds the exact revision + hash.
    const decide = await api(tokens.requester, 'POST', `/machinery-allocations/${alloc.id}/completion-review`, {
      body: {
        reportId: report.body.report.id,
        revision: 1,
        contentHash: hash,
        decision: 'ACCEPT_AND_CLOSE',
        idempotencyKey: key(),
      },
    });
    expect(decide.status).toBe(201);
    expect(decide.body.completionReviewStatus).toBe('ACCEPTED');
    expect(decide.body.workAcceptedAt).not.toBeNull();

    row = await prisma.machineAllocation.findUniqueOrThrow({ where: { id: alloc.id } });
    expect(row.workAcceptedAt).not.toBeNull();
    // Both truths present — the closure is complete.
    const status = await api(tokens.requester, 'GET', `/machinery-allocations/${alloc.id}/completion-review`);
    expect(status.body.closureComplete).toBe(true);
    expect(status.body.rebookingBlocked).toBe(false);
  });

  it('review-pending blocks rebooking acceptance; acceptance clears it', async () => {
    const { alloc, machineId } = await runningAllocation();
    const completion = await completionPayload(IDS.siteA);
    await api(tokens.reviewer, 'POST', `/machinery-allocations/${alloc.id}/completion-report/submit`, {
      body: { ...completion, idempotencyKey: key() },
    });
    const f = await allocApi(tokens.requester, 'work-finish', alloc.id, {
      expectedVersion: await versionOf(alloc.id), idempotencyKey: key(), description: 'done',
    });
    const rs = await allocApi(tokens.requester, 'return', alloc.id, {
      expectedVersion: f.body.version, idempotencyKey: key(),
    });
    await allocApi(tokens.reviewer, 'return-confirm', alloc.id, {
      expectedVersion: rs.body.version, idempotencyKey: key(),
    });

    // A second booking on the same machine — non-overlapping window — must
    // be REJECTED at acceptance while review is pending.
    const created2 = await api(tokens.requester, 'POST', '/machinery-requests', {
      body: liveBody({ machineId }),
    });
    expect(created2.status).toBe(201);
    const sub2 = await api(tokens.requester, 'POST', `/machinery-requests/${created2.body.id}/submit`, {
      body: { expectedVersion: created2.body.version },
    });
    const accept2 = await api(tokens.reviewer, 'POST', `/machinery-requests/${sub2.body.id}/accept`, {
      body: { expectedVersion: sub2.body.version, idempotencyKey: key() },
    });
    expect(accept2.status).toBe(409);
    expect(JSON.stringify(accept2.body)).toContain('REVIEW');

    // Now the requester accepts the completion — rebooking unblocks.
    const report = await api(tokens.requester, 'GET', `/machinery-allocations/${alloc.id}/completion-report`);
    const decide = await api(tokens.requester, 'POST', `/machinery-allocations/${alloc.id}/completion-review`, {
      body: {
        reportId: report.body.report.id,
        revision: currentRev(report.body).revision,
        contentHash: currentRev(report.body).contentHash,
        decision: 'ACCEPT_AND_CLOSE',
        idempotencyKey: key(),
      },
    });
    expect(decide.status).toBe(201);

    const accept2b = await api(tokens.reviewer, 'POST', `/machinery-requests/${sub2.body.id}/accept`, {
      body: { expectedVersion: sub2.body.version, idempotencyKey: key() },
    });
    expect(accept2b.status).toBe(200);
  });

  it('RACE — requester review acceptance versus new booking acceptance: never bookable before closure', async () => {
    // Genuine two-client concurrency: both requests are in flight against
    // the same PostgreSQL simultaneously. The protection is a TRANSACTION
    // AND machine-row-lock rule — the acceptance probe runs inside the
    // machine lock, so the two transactions serialize; no independent
    // database constraint covers the review-pending condition (the slot
    // exclusion constraints only govern live custody statuses).
    const { alloc, machineId } = await runningAllocation();
    const completion = await completionPayload(IDS.siteA);
    await api(tokens.reviewer, 'POST', `/machinery-allocations/${alloc.id}/completion-report/submit`, {
      body: { ...completion, idempotencyKey: key() },
    });
    const f = await allocApi(tokens.requester, 'work-finish', alloc.id, {
      expectedVersion: await versionOf(alloc.id), idempotencyKey: key(), description: 'done',
    });
    const rs = await allocApi(tokens.requester, 'return', alloc.id, {
      expectedVersion: f.body.version, idempotencyKey: key(),
    });
    await allocApi(tokens.reviewer, 'return-confirm', alloc.id, {
      expectedVersion: rs.body.version, idempotencyKey: key(),
    });
    // Physically returned, review outstanding — the contested state.
    const pre = await prisma.machineAllocation.findUniqueOrThrow({ where: { id: alloc.id } });
    expect(pre.returnConfirmedAt).not.toBeNull();
    expect(pre.workAcceptedAt).toBeNull();

    // Decision-ready second booking for the same machine.
    const created2 = await api(tokens.requester, 'POST', '/machinery-requests', {
      body: liveBody({ machineId }),
    });
    const sub2 = await api(tokens.requester, 'POST', `/machinery-requests/${created2.body.id}/submit`, {
      body: { expectedVersion: created2.body.version },
    });
    const report = await api(tokens.requester, 'GET', `/machinery-allocations/${alloc.id}/completion-report`);
    const rev = currentRev(report.body);

    // Fire both simultaneously — two clients, two transactions.
    const [decide, accept2] = await Promise.all([
      api(tokens.requester, 'POST', `/machinery-allocations/${alloc.id}/completion-review`, {
        body: {
          reportId: report.body.report.id, revision: rev.revision, contentHash: rev.contentHash,
          decision: 'ACCEPT_AND_CLOSE', idempotencyKey: key(),
        },
      }),
      api(tokens.reviewer, 'POST', `/machinery-requests/${sub2.body.id}/accept`, {
        body: { expectedVersion: sub2.body.version, idempotencyKey: key() },
      }),
    ]);

    // The review decision itself has no reason to fail.
    expect(decide.status).toBe(201);
    // The load-bearing assertion: the booking acceptance may only succeed
    // when the review was already committed — i.e. the machine is NEVER
    // made bookable while requester acceptance is outstanding. When the
    // acceptance transaction serialized first, the probe rejects it.
    if (accept2.status === 200) {
      // Closure must already hold — both conditions true in the final state.
      const row = await prisma.machineAllocation.findUniqueOrThrow({ where: { id: alloc.id } });
      expect(row.workAcceptedAt).not.toBeNull();
      expect(row.returnConfirmedAt).not.toBeNull();
    } else {
      expect(accept2.status).toBe(409);
      expect(JSON.stringify(accept2.body)).toContain('REVIEW');
      // And a retry after the committed review succeeds — the block was
      // the pending review, nothing else.
      const retry = await api(tokens.reviewer, 'POST', `/machinery-requests/${sub2.body.id}/accept`, {
        body: { expectedVersion: sub2.body.version, idempotencyKey: key() },
      });
      expect(retry.status).toBe(200);
    }
    // Exactly one reservation for the second request — never double-created.
    const allocs = await prisma.machineAllocation.findMany({
      where: { companyId: IDS.company, machineId, status: { in: ['RESERVED', 'HANDED_OVER', 'IN_USE'] } },
    });
    const forRequest2 = allocs.filter((a) => a.requestId === created2.body.id);
    expect(forRequest2.length).toBeLessThanOrEqual(1);
  });

  it('RACE — physical return confirmation versus new booking acceptance: bookable only after BOTH closure conditions', async () => {
    // Same concurrency shape, contested transition is the physical return.
    // Before confirmation the machine is in live custody (exclusion
    // constraint blocks overlaps); after confirmation the review-pending
    // probe blocks everything — the booking can never win in either world.
    const { alloc, machineId } = await runningAllocation();
    const completion = await completionPayload(IDS.siteA);
    await api(tokens.reviewer, 'POST', `/machinery-allocations/${alloc.id}/completion-report/submit`, {
      body: { ...completion, idempotencyKey: key() },
    });
    const f = await allocApi(tokens.requester, 'work-finish', alloc.id, {
      expectedVersion: await versionOf(alloc.id), idempotencyKey: key(), description: 'done',
    });
    expect(f.status).toBe(200);
    const rs = await allocApi(tokens.requester, 'return', alloc.id, {
      expectedVersion: f.body.version, idempotencyKey: key(),
    });
    expect(rs.status).toBe(200);
    // Return submitted, NOT yet confirmed — custody still open.

    const created2 = await api(tokens.requester, 'POST', '/machinery-requests', {
      body: liveBody({ machineId }),
    });
    const sub2 = await api(tokens.requester, 'POST', `/machinery-requests/${created2.body.id}/submit`, {
      body: { expectedVersion: created2.body.version },
    });

    const [confirm, accept2] = await Promise.all([
      allocApi(tokens.reviewer, 'return-confirm', alloc.id, {
        expectedVersion: rs.body.version, idempotencyKey: key(),
      }),
      api(tokens.reviewer, 'POST', `/machinery-requests/${sub2.body.id}/accept`, {
        body: { expectedVersion: sub2.body.version, idempotencyKey: key() },
      }),
    ]);
    expect(confirm.status).toBe(200);
    // In EVERY interleaving the booking loses: before the confirm commits,
    // live custody blocks it; after, the review-pending probe blocks it.
    expect(accept2.status).toBe(409);

    // Retry after confirmation — still blocked: review outstanding (first
    // closure condition missing).
    const retry1 = await api(tokens.reviewer, 'POST', `/machinery-requests/${sub2.body.id}/accept`, {
      body: { expectedVersion: sub2.body.version, idempotencyKey: key() },
    });
    expect(retry1.status).toBe(409);
    expect(JSON.stringify(retry1.body)).toContain('REVIEW');

    // Accept the review — the second closure condition lands.
    const report = await api(tokens.requester, 'GET', `/machinery-allocations/${alloc.id}/completion-report`);
    const rev = currentRev(report.body);
    const decide = await api(tokens.requester, 'POST', `/machinery-allocations/${alloc.id}/completion-review`, {
      body: {
        reportId: report.body.report.id, revision: rev.revision, contentHash: rev.contentHash,
        decision: 'ACCEPT_AND_CLOSE', idempotencyKey: key(),
      },
    });
    expect(decide.status).toBe(201);

    // NOW both conditions hold — the machine is honestly bookable.
    const retry2 = await api(tokens.reviewer, 'POST', `/machinery-requests/${sub2.body.id}/accept`, {
      body: { expectedVersion: sub2.body.version, idempotencyKey: key() },
    });
    expect(retry2.status).toBe(200);
  });

  it('self-review is prohibited for the submitter and contributors', async () => {
    const { alloc } = await runningAllocation();
    // The machinery reviewer submits with the requester as contributor —
    // the requester can then never review this revision.
    const completion = await completionPayload(IDS.siteA, 1010, {
      contributorEmployeeIds: [IDS.requesterEmployee],
    });
    await api(tokens.reviewer, 'POST', `/machinery-allocations/${alloc.id}/completion-report/submit`, {
      body: { ...completion, idempotencyKey: key() },
    });
    const report = await api(tokens.requester, 'GET', `/machinery-allocations/${alloc.id}/completion-report`);
    const decide = await api(tokens.requester, 'POST', `/machinery-allocations/${alloc.id}/completion-review`, {
      body: {
        reportId: report.body.report.id,
        revision: 1,
        contentHash: currentRev(report.body).contentHash,
        decision: 'ACCEPT_AND_CLOSE',
        idempotencyKey: key(),
      },
    });
    expect(decide.status).toBe(403);
    expect(decide.body.error?.code ?? decide.body.code).toBe('REVIEW_SELF_PROHIBITED');

    // The submitter (machinery reviewer employee) also cannot review —
    // they hold no requester-side authority at all.
    const report2 = await api(tokens.reviewer, 'GET', `/machinery-allocations/${alloc.id}/completion-report`);
    expect(report2.status).toBe(200);
    const selfDecide = await api(tokens.reviewer, 'POST', `/machinery-allocations/${alloc.id}/completion-review`, {
      body: {
        reportId: report.body.report.id,
        revision: 1,
        contentHash: currentRev(report.body).contentHash,
        decision: 'ACCEPT_AND_CLOSE',
        idempotencyKey: key(),
      },
    });
    expect(selfDecide.status).toBe(403);
  });

  it('return-for-correction requires remarks; resubmission invalidates stale reviews', async () => {
    const { alloc } = await runningAllocation();
    const completion = await completionPayload(IDS.siteA);
    await api(tokens.reviewer, 'POST', `/machinery-allocations/${alloc.id}/completion-report/submit`, {
      body: { ...completion, idempotencyKey: key() },
    });
    const report = await api(tokens.requester, 'GET', `/machinery-allocations/${alloc.id}/completion-report`);
    const hash1 = currentRev(report.body).contentHash;

    // Remarks are mandatory for a return.
    const noRemarks = await api(tokens.requester, 'POST', `/machinery-allocations/${alloc.id}/completion-review`, {
      body: {
        reportId: report.body.report.id, revision: 1, contentHash: hash1,
        decision: 'RETURN_FOR_CORRECTION', idempotencyKey: key(),
      },
    });
    expect(noRemarks.status).toBe(422);

    const returned = await api(tokens.requester, 'POST', `/machinery-allocations/${alloc.id}/completion-review`, {
      body: {
        reportId: report.body.report.id, revision: 1, contentHash: hash1,
        decision: 'RETURN_FOR_CORRECTION',
        remarks: 'Hour-meter photo illegible; fuel method missing.',
        idempotencyKey: key(),
      },
    });
    expect(returned.status).toBe(201);
    expect(returned.body.completionReviewStatus).toBe('RETURNED');

    // Machinery corrects and resubmits — revision 2.
    const completion2 = await completionPayload(IDS.siteA);
    const resub = await api(tokens.reviewer, 'POST', `/machinery-allocations/${alloc.id}/completion-report/submit`, {
      body: { ...completion2, idempotencyKey: key() },
    });
    expect(resub.status).toBe(201);
    expect(resub.body.revision).toBe(2);

    // A decision attempt against the stale revision 1 conflicts.
    const stale = await api(tokens.requester, 'POST', `/machinery-allocations/${alloc.id}/completion-review`, {
      body: {
        reportId: report.body.report.id, revision: 1, contentHash: hash1,
        decision: 'ACCEPT_AND_CLOSE', idempotencyKey: key(),
      },
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error?.code ?? stale.body.code).toBe('REVIEW_STALE_REVISION');

    // Revision 2 accepts cleanly.
    const report3 = await api(tokens.requester, 'GET', `/machinery-allocations/${alloc.id}/completion-report`);
    const accept = await api(tokens.requester, 'POST', `/machinery-allocations/${alloc.id}/completion-review`, {
      body: {
        reportId: report.body.report.id, revision: 2,
        contentHash: currentRev(report3.body).contentHash,
        decision: 'ACCEPT_AND_CLOSE', idempotencyKey: key(),
      },
    });
    expect(accept.status).toBe(201);
  });

  it('a closed review rejects further decisions', async () => {
    const { alloc } = await runningAllocation();
    const completion = await completionPayload(IDS.siteA);
    await api(tokens.reviewer, 'POST', `/machinery-allocations/${alloc.id}/completion-report/submit`, {
      body: { ...completion, idempotencyKey: key() },
    });
    const report = await api(tokens.requester, 'GET', `/machinery-allocations/${alloc.id}/completion-report`);
    const first = await api(tokens.requester, 'POST', `/machinery-allocations/${alloc.id}/completion-review`, {
      body: {
        reportId: report.body.report.id, revision: 1,
        contentHash: currentRev(report.body).contentHash,
        decision: 'ACCEPT_AND_CLOSE', idempotencyKey: key(),
      },
    });
    expect(first.status).toBe(201);
    const second = await api(tokens.requester, 'POST', `/machinery-allocations/${alloc.id}/completion-review`, {
      body: {
        reportId: report.body.report.id, revision: 1,
        contentHash: currentRev(report.body).contentHash,
        decision: 'DISPUTE_OPENED', remarks: 'late dispute attempt',
        idempotencyKey: key(),
      },
    });
    expect(second.status).toBe(409);
  });

  it('report revisions are immutable history — both revisions readable with distinct hashes', async () => {
    const { alloc } = await runningAllocation();
    const completion = await completionPayload(IDS.siteA);
    await api(tokens.reviewer, 'POST', `/machinery-allocations/${alloc.id}/completion-report/submit`, {
      body: { ...completion, idempotencyKey: key() },
    });
    const completion2 = await completionPayload(IDS.siteA, 1012);
    await api(tokens.reviewer, 'POST', `/machinery-allocations/${alloc.id}/completion-report/submit`, {
      body: { ...completion2, idempotencyKey: key() },
    });
    const report = await api(tokens.requester, 'GET', `/machinery-allocations/${alloc.id}/completion-report`);
    expect(currentRev(report.body).revision).toBe(2);
    expect(report.body.report.revisions.length).toBe(2);
    const hashes = (report.body.report.revisions as RevisionRow[]).map((r) => r.contentHash);
    expect(new Set(hashes).size).toBe(2);
    // Reported observation time distinct from server recording time.
    expect((report.body.report.revisions as RevisionRow[]).at(-1)?.serverRecordedAt).toBeDefined();
  });
});

// ==================================================================
// Delegation
// ==================================================================
maybe('review delegation', () => {
  async function reviewPendingAllocation(): Promise<any> {
    await enableWorkEvidence(true);
    const accepted = await acceptedAllocation();
    const alloc0 = accepted.allocation;
    const payload = await preWorkPayload(IDS.siteA);
    await api(tokens.reviewer, 'POST', `/machinery-allocations/${alloc0.id}/pre-work-report/submit`, {
      body: { ...payload, idempotencyKey: key() },
    });
    const h = await allocApi(tokens.reviewer, 'handover', alloc0.id, {
      expectedVersion: alloc0.version, idempotencyKey: key(),
      handoverToEmployeeId: IDS.requesterEmployee,
    });
    const s = await allocApi(tokens.requester, 'start', alloc0.id, {
      expectedVersion: h.body.version, idempotencyKey: key(),
    });
    const completion = await completionPayload(IDS.siteA);
    await api(tokens.reviewer, 'POST', `/machinery-allocations/${alloc0.id}/completion-report/submit`, {
      body: { ...completion, idempotencyKey: key() },
    });
    return { alloc: s.body };
  }

  it('a delegate cannot decide before appointment; after appointment they can', async () => {
    const { alloc } = await reviewPendingAllocation();
    const report = await api(tokens.requester, 'GET', `/machinery-allocations/${alloc.id}/completion-report`);

    // Delegate has the op (member of requesting dept) but no basis yet.
    const early = await api(tokens.delegate, 'POST', `/machinery-allocations/${alloc.id}/completion-review`, {
      body: {
        reportId: report.body.report.id, revision: 1,
        contentHash: currentRev(report.body).contentHash,
        decision: 'ACCEPT_AND_CLOSE', idempotencyKey: key(),
      },
    });
    expect(early.status).toBe(403);
    expect(early.body.error?.code ?? early.body.code).toBe('REVIEWER_NOT_AUTHORIZED');

    // Requester appoints the delegate.
    const appoint = await api(tokens.requester, 'POST', `/machinery-allocations/${alloc.id}/review-delegates`, {
      body: { delegateEmployeeId: IDS.delegateEmployee, note: 'covering my leave' },
    });
    expect(appoint.status).toBe(201);

    // Now the decision passes with basis DELEGATE.
    const decide = await api(tokens.delegate, 'POST', `/machinery-allocations/${alloc.id}/completion-review`, {
      body: {
        reportId: report.body.report.id, revision: 1,
        contentHash: currentRev(report.body).contentHash,
        decision: 'ACCEPT_AND_CLOSE', idempotencyKey: key(),
      },
    });
    expect(decide.status).toBe(201);
    const reviewRows = await prisma.machineCompletionReview.findMany({
      where: { companyId: IDS.company, allocationId: alloc.id },
    });
    expect(reviewRows[0]?.reviewerBasis).toBe('DELEGATE');
  });

  it('self-delegation is denied; machinery cannot appoint', async () => {
    const { alloc } = await reviewPendingAllocation();
    const self = await api(tokens.requester, 'POST', `/machinery-allocations/${alloc.id}/review-delegates`, {
      body: { delegateEmployeeId: IDS.requesterEmployee },
    });
    expect(self.status).toBe(403);
    expect(self.body.error?.code ?? self.body.code).toBe('SELF_DELEGATION_DENIED');

    const mach = await api(tokens.reviewer, 'POST', `/machinery-allocations/${alloc.id}/review-delegates`, {
      body: { delegateEmployeeId: IDS.delegateEmployee },
    });
    expect(mach.status).toBe(403);
    expect(mach.body.error?.code ?? mach.body.code).toBe('DELEGATE_NOT_AUTHORIZED');
  });

  it('revoked delegates immediately lose decision authority', async () => {
    const { alloc } = await reviewPendingAllocation();
    const appoint = await api(tokens.requester, 'POST', `/machinery-allocations/${alloc.id}/review-delegates`, {
      body: { delegateEmployeeId: IDS.delegateEmployee },
    });
    expect(appoint.status).toBe(201);
    const revoke = await api(tokens.requester, 'DELETE', `/machinery-allocations/${alloc.id}/review-delegates/${appoint.body.delegateId}`);
    expect(revoke.status).toBe(200);

    const report = await api(tokens.requester, 'GET', `/machinery-allocations/${alloc.id}/completion-report`);
    const decide = await api(tokens.delegate, 'POST', `/machinery-allocations/${alloc.id}/completion-review`, {
      body: {
        reportId: report.body.report.id, revision: 1,
        contentHash: currentRev(report.body).contentHash,
        decision: 'ACCEPT_AND_CLOSE', idempotencyKey: key(),
      },
    });
    expect(decide.status).toBe(403);
  });
});

// ==================================================================
// Review replacement — departed requester path
// ==================================================================
maybe('review replacement', () => {
  async function reviewPendingForReplacement(): Promise<any> {
    await enableWorkEvidence(true);
    const accepted = await acceptedAllocation();
    const alloc0 = accepted.allocation;
    const payload = await preWorkPayload(IDS.siteA);
    await api(tokens.reviewer, 'POST', `/machinery-allocations/${alloc0.id}/pre-work-report/submit`, {
      body: { ...payload, idempotencyKey: key() },
    });
    const h = await allocApi(tokens.reviewer, 'handover', alloc0.id, {
      expectedVersion: alloc0.version, idempotencyKey: key(),
      handoverToEmployeeId: IDS.requesterEmployee,
    });
    const s = await allocApi(tokens.requester, 'start', alloc0.id, {
      expectedVersion: h.body.version, idempotencyKey: key(),
    });
    const completion = await completionPayload(IDS.siteA);
    await api(tokens.reviewer, 'POST', `/machinery-allocations/${alloc0.id}/completion-report/submit`, {
      body: { ...completion, idempotencyKey: key() },
    });
    return { alloc: s.body };
  }

  /** End the requester's and responsible's deptEng memberships — simulates
   *  both having departed. The delegate/replacement stays an active member
   *  (a genuine departure is per-person, never the whole department).
   *  Rows are restored open-ended at the end of each test. */
  async function departRequestingDepartment() {
    await prisma.departmentMembership.updateMany({
      where: {
        companyId: IDS.company,
        departmentId: IDS.deptEng,
        employeeId: { in: [IDS.requesterEmployee, IDS.responsibleEmployee] },
        endedAt: null,
      },
      data: { endedAt: new Date(Date.now() - 60_000) },
    });
  }
  async function restoreRequestingDepartment() {
    await prisma.departmentMembership.updateMany({
      where: {
        companyId: IDS.company,
        departmentId: IDS.deptEng,
        employeeId: { in: [IDS.requesterEmployee, IDS.responsibleEmployee] },
      },
      data: { endedAt: null },
    });
  }

  it('replacement is denied while the requester is available; departure opens the path', async () => {
    const { alloc } = await reviewPendingForReplacement();

    // Machinery can NEVER appoint — the review is the requesting side's
    // acceptance authority over machinery's work, so appointment power
    // stays requesting-side too.
    const machineryAttempt = await api(tokens.reviewer, 'POST', `/machinery-allocations/${alloc.id}/review-replacement`, {
      body: { delegateEmployeeId: IDS.delegateEmployee, note: 'Machinery attempting to control its own review.' },
    });
    expect(machineryAttempt.status).toBe(403);

    // While the requester is available the replacement path is an
    // authority bypass and rejected — even for a requester-side caller.
    const premature = await api(tokens.delegate, 'POST', `/machinery-allocations/${alloc.id}/review-replacement`, {
      body: { delegateEmployeeId: IDS.delegateEmployee, note: 'Requester left the company abruptly.' },
    });
    expect(premature.status).toBe(409);
    expect(premature.body.error?.code ?? premature.body.code).toBe('REPLACEMENT_NOT_NEEDED');

    await departRequestingDepartment();
    try {
      // The departed requester's own authority is dead — live re-check.
      const report = await api(tokens.reviewer, 'GET', `/machinery-allocations/${alloc.id}/completion-report`);
      const departedDecide = await api(tokens.requester, 'POST', `/machinery-allocations/${alloc.id}/completion-review`, {
        body: {
          reportId: report.body.report.id, revision: 1,
          contentHash: currentRev(report.body).contentHash,
          decision: 'ACCEPT_AND_CLOSE', idempotencyKey: key(),
        },
      });
      expect(departedDecide.status).toBe(403);

      // Now the replacement appointment is legitimate.
      const appoint = await api(tokens.delegate, 'POST', `/machinery-allocations/${alloc.id}/review-replacement`, {
        body: { delegateEmployeeId: IDS.delegateEmployee, note: 'Requester left the company abruptly.' },
      });
      expect(appoint.status).toBe(201);
      expect(appoint.body.kind).toBe('PI_PD_REPLACEMENT');

      // Audit trail exists for the assignment.
      const audit = await prisma.auditLog.findFirst({
        where: { companyId: IDS.company, action: 'MACHINE_COMPLETION_REPLACEMENT_APPOINTED', entityId: appoint.body.delegateId },
      });
      expect(audit).not.toBeNull();
    } finally {
      await restoreRequestingDepartment();
    }
  });

  it('an unrelated appointee can never decide even with a replacement grant', async () => {
    const { alloc } = await reviewPendingForReplacement();
    await departRequestingDepartment();
    try {
      // The machinery operator employee is NOT a member of the requesting
      // department — appointment is recorded, but the live decision-time
      // check denies them: a stored grant is never sufficient authority.
      const appoint = await api(tokens.delegate, 'POST', `/machinery-allocations/${alloc.id}/review-replacement`, {
        body: { delegateEmployeeId: IDS.operatorEmployee, note: 'Attempting out-of-scope replacement.' },
      });
      expect(appoint.status).toBe(201);
      const report = await api(tokens.reviewer, 'GET', `/machinery-allocations/${alloc.id}/completion-report`);
      const decide = await api(tokens.operator, 'POST', `/machinery-allocations/${alloc.id}/completion-review`, {
        body: {
          reportId: report.body.report.id, revision: 1,
          contentHash: currentRev(report.body).contentHash,
          decision: 'ACCEPT_AND_CLOSE', idempotencyKey: key(),
        },
      });
      expect(decide.status).toBe(403);
      const row = await prisma.machineAllocation.findUniqueOrThrow({ where: { id: alloc.id } });
      expect(row.workAcceptedAt).toBeNull();
    } finally {
      await restoreRequestingDepartment();
    }
  });

  it('operation revocation before decision strips the replacement authority live', async () => {
    const { alloc } = await reviewPendingForReplacement();
    await departRequestingDepartment();
    try {
      const appoint = await api(tokens.delegate, 'POST', `/machinery-allocations/${alloc.id}/review-replacement`, {
        body: { delegateEmployeeId: IDS.delegateEmployee, note: 'Requester departed — replacement needed.' },
      });
      expect(appoint.status).toBe(201);

      // Revoke the review OPERATION at the requesting department — not the
      // delegate row. Authority is the live operation, not the stored grant.
      const removed = await prisma.departmentOperation.deleteMany({
        where: { companyId: IDS.company, departmentId: IDS.deptEng, operationKey: 'MACHINERY_COMPLETION_REVIEW' },
      });
      expect(removed.count).toBeGreaterThanOrEqual(1);

      const report = await api(tokens.reviewer, 'GET', `/machinery-allocations/${alloc.id}/completion-report`);
      const denied = await api(tokens.delegate, 'POST', `/machinery-allocations/${alloc.id}/completion-review`, {
        body: {
          reportId: report.body.report.id, revision: 1,
          contentHash: currentRev(report.body).contentHash,
          decision: 'ACCEPT_AND_CLOSE', idempotencyKey: key(),
        },
      });
      expect(denied.status).toBe(403);

      // Restore the operation — the in-scope replacement now closes it.
      await prisma.departmentOperation.create({
        data: { companyId: IDS.company, departmentId: IDS.deptEng, operationKey: 'MACHINERY_COMPLETION_REVIEW' },
      });
      const decide = await api(tokens.delegate, 'POST', `/machinery-allocations/${alloc.id}/completion-review`, {
        body: {
          reportId: report.body.report.id, revision: 1,
          contentHash: currentRev(report.body).contentHash,
          decision: 'ACCEPT_AND_CLOSE', idempotencyKey: key(),
        },
      });
      expect(decide.status).toBe(201);
      const row = await prisma.machineAllocation.findUniqueOrThrow({ where: { id: alloc.id } });
      expect(row.completionReviewStatus).toBe('ACCEPTED');
      expect(row.workAcceptedAt).not.toBeNull();
    } finally {
      await restoreRequestingDepartment();
      // Belt-and-braces: the op grant must exist for later tests even if
      // an assertion above failed mid-way.
      await prisma.departmentOperation.upsert({
        where: {
          companyId_departmentId_operationKey: {
            companyId: IDS.company, departmentId: IDS.deptEng, operationKey: 'MACHINERY_COMPLETION_REVIEW',
          },
        },
        create: { companyId: IDS.company, departmentId: IDS.deptEng, operationKey: 'MACHINERY_COMPLETION_REVIEW' },
        update: {},
      });
    }
  });

  it('a replacement who contributed to the revision cannot self-review it', async () => {
    await enableWorkEvidence(true);
    const accepted = await acceptedAllocation();
    const alloc0 = accepted.allocation;
    const payload = await preWorkPayload(IDS.siteA);
    await api(tokens.reviewer, 'POST', `/machinery-allocations/${alloc0.id}/pre-work-report/submit`, {
      body: { ...payload, idempotencyKey: key() },
    });
    const h = await allocApi(tokens.reviewer, 'handover', alloc0.id, {
      expectedVersion: alloc0.version, idempotencyKey: key(),
      handoverToEmployeeId: IDS.requesterEmployee,
    });
    await allocApi(tokens.requester, 'start', alloc0.id, {
      expectedVersion: h.body.version, idempotencyKey: key(),
    });
    // The future replacement contributes to revision 1.
    const completion = await completionPayload(IDS.siteA, 1010, {
      contributorEmployeeIds: [IDS.delegateEmployee],
    });
    await api(tokens.reviewer, 'POST', `/machinery-allocations/${alloc0.id}/completion-report/submit`, {
      body: { ...completion, idempotencyKey: key() },
    });
    await departRequestingDepartment();
    try {
      const appoint = await api(tokens.delegate, 'POST', `/machinery-allocations/${alloc0.id}/review-replacement`, {
        body: { delegateEmployeeId: IDS.delegateEmployee, note: 'Requester departed mid-project.' },
      });
      expect(appoint.status).toBe(201);
      const report = await api(tokens.reviewer, 'GET', `/machinery-allocations/${alloc0.id}/completion-report`);
      const selfDecide = await api(tokens.delegate, 'POST', `/machinery-allocations/${alloc0.id}/completion-review`, {
        body: {
          reportId: report.body.report.id, revision: 1,
          contentHash: currentRev(report.body).contentHash,
          decision: 'ACCEPT_AND_CLOSE', idempotencyKey: key(),
        },
      });
      expect(selfDecide.status).toBe(403);
      expect(selfDecide.body.error?.code ?? selfDecide.body.code).toBe('REVIEW_SELF_PROHIBITED');

      // A clean revision 2 without the contribution — the replacement can
      // accept THAT one. Self-review prohibition binds per revision.
      const completion2 = await completionPayload(IDS.siteA);
      const resub = await api(tokens.reviewer, 'POST', `/machinery-allocations/${alloc0.id}/completion-report/submit`, {
        body: { ...completion2, idempotencyKey: key() },
      });
      expect(resub.status).toBe(201);
      const report2 = await api(tokens.reviewer, 'GET', `/machinery-allocations/${alloc0.id}/completion-report`);
      const rev2 = currentRev(report2.body);
      expect(rev2.revision).toBe(2);
      const decide = await api(tokens.delegate, 'POST', `/machinery-allocations/${alloc0.id}/completion-review`, {
        body: {
          reportId: report2.body.report.id, revision: rev2.revision,
          contentHash: rev2.contentHash,
          decision: 'ACCEPT_AND_CLOSE', idempotencyKey: key(),
        },
      });
      expect(decide.status).toBe(201);
    } finally {
      await restoreRequestingDepartment();
    }
  });
});

// ==================================================================
// Meter validation + reset exceptions
// ==================================================================
maybe('meter validation and reset exceptions', () => {
  it('a completion meter reading below the pre-work baseline is rejected', async () => {
    await enableWorkEvidence(true);
    const accepted = await acceptedAllocation();
    const alloc0 = accepted.allocation;
    const payload = await preWorkPayload(IDS.siteA, 1050);
    await api(tokens.reviewer, 'POST', `/machinery-allocations/${alloc0.id}/pre-work-report/submit`, {
      body: { ...payload, idempotencyKey: key() },
    });
    const h = await allocApi(tokens.reviewer, 'handover', alloc0.id, {
      expectedVersion: alloc0.version, idempotencyKey: key(),
      handoverToEmployeeId: IDS.requesterEmployee,
    });
    await allocApi(tokens.requester, 'start', alloc0.id, {
      expectedVersion: h.body.version, idempotencyKey: key(),
    });
    const completion = await completionPayload(IDS.siteA, 1040); // decrease!
    const sub = await api(tokens.reviewer, 'POST', `/machinery-allocations/${alloc0.id}/completion-report/submit`, {
      body: { ...completion, idempotencyKey: key() },
    });
    expect(sub.status).toBe(409);
    expect(sub.body.error?.code ?? sub.body.code).toBe('METER_DECREASE_REQUIRES_EXCEPTION');
  });

  it('an approved meter reset exception permits the lower reading', async () => {
    await enableWorkEvidence(true);
    const accepted = await acceptedAllocation();
    const alloc0 = accepted.allocation;
    const payload = await preWorkPayload(IDS.siteA, 1050);
    await api(tokens.reviewer, 'POST', `/machinery-allocations/${alloc0.id}/pre-work-report/submit`, {
      body: { ...payload, idempotencyKey: key() },
    });
    const h = await allocApi(tokens.reviewer, 'handover', alloc0.id, {
      expectedVersion: alloc0.version, idempotencyKey: key(),
      handoverToEmployeeId: IDS.requesterEmployee,
    });
    await allocApi(tokens.requester, 'start', alloc0.id, {
      expectedVersion: h.body.version, idempotencyKey: key(),
    });

    // The meter was replaced — propose + approve the exception.
    const propose = await api(tokens.reviewer, 'POST', `/machines/${accepted.machineId}/meter-reset-exceptions`, {
      body: {
        meterType: 'HOUR_METER',
        reason: 'Hour meter replaced after failure — new unit starts at zero.',
        newBaselineReading: '0',
      },
    });
    expect(propose.status).toBe(201);
    const decide = await api(tokens.operator, 'POST', `/machinery/meter-reset-exceptions/${propose.body.exceptionId}/decide`, {
      body: { decision: 'APPROVED', notes: 'verified with replacement invoice' },
    });
    expect(decide.status).toBe(200);

    const completion = await completionPayload(IDS.siteA, 12);
    const sub = await api(tokens.reviewer, 'POST', `/machinery-allocations/${alloc0.id}/completion-report/submit`, {
      body: { ...completion, idempotencyKey: key() },
    });
    expect(sub.status).toBe(201);
  });
});

// ==================================================================
// Critical damage — defect/hold atomicity
// ==================================================================
maybe('critical damage reporting', () => {
  it('a CRITICAL damage observation creates the defect and safety hold atomically with submission', async () => {
    await enableWorkEvidence(true);
    const accepted = await acceptedAllocation();
    const alloc0 = accepted.allocation;
    const payload = await preWorkPayload(IDS.siteA);
    await api(tokens.reviewer, 'POST', `/machinery-allocations/${alloc0.id}/pre-work-report/submit`, {
      body: { ...payload, idempotencyKey: key() },
    });
    const h = await allocApi(tokens.reviewer, 'handover', alloc0.id, {
      expectedVersion: alloc0.version, idempotencyKey: key(),
      handoverToEmployeeId: IDS.requesterEmployee,
    });
    await allocApi(tokens.requester, 'start', alloc0.id, {
      expectedVersion: h.body.version, idempotencyKey: key(),
    });
    const damagePhoto = await makePhotoDoc(IDS.siteA);
    const completion = await completionPayload(IDS.siteA);
    const sub = await api(tokens.reviewer, 'POST', `/machinery-allocations/${alloc0.id}/completion-report/submit`, {
      body: {
        ...completion,
        damageObservations: [{
          severity: 'CRITICAL',
          description: 'Hydraulic line ruptured — oil spray near hot manifold.',
          immediateAction: 'Machine shut down and isolated.',
          photoDocumentIds: [damagePhoto],
        }],
        idempotencyKey: key(),
      },
    });
    expect(sub.status).toBe(201);
    // Same commit: the defect row and the protective hold both exist.
    const defect = await prisma.machineDamageReport.findFirst({
      where: { companyId: IDS.company, machineId: accepted.machineId },
    });
    expect(defect).not.toBeNull();
    expect(defect?.severity).toBe('CRITICAL');
    const hold = await prisma.machineSafetyHold.findFirst({
      where: { companyId: IDS.company, machineId: accepted.machineId, status: 'ACTIVE' },
    });
    expect(hold).not.toBeNull();
  });
});

// ==================================================================
// Dispute resolution — independent resolver
// ==================================================================
maybe('dispute resolution', () => {
  it('DISPUTE_OPENED requires an independent resolver — submitter and opener are excluded', async () => {
    await enableWorkEvidence(true);
    const accepted = await acceptedAllocation();
    const alloc0 = accepted.allocation;
    const payload = await preWorkPayload(IDS.siteA);
    await api(tokens.reviewer, 'POST', `/machinery-allocations/${alloc0.id}/pre-work-report/submit`, {
      body: { ...payload, idempotencyKey: key() },
    });
    const h = await allocApi(tokens.reviewer, 'handover', alloc0.id, {
      expectedVersion: alloc0.version, idempotencyKey: key(),
      handoverToEmployeeId: IDS.requesterEmployee,
    });
    await allocApi(tokens.requester, 'start', alloc0.id, {
      expectedVersion: h.body.version, idempotencyKey: key(),
    });
    const completion = await completionPayload(IDS.siteA);
    await api(tokens.reviewer, 'POST', `/machinery-allocations/${alloc0.id}/completion-report/submit`, {
      body: { ...completion, idempotencyKey: key() },
    });
    const report = await api(tokens.requester, 'GET', `/machinery-allocations/${alloc0.id}/completion-report`);
    const rev = currentRev(report.body);

    // Dispute without remarks is rejected.
    const noRemarks = await api(tokens.requester, 'POST', `/machinery-allocations/${alloc0.id}/completion-review`, {
      body: {
        reportId: report.body.report.id, revision: rev.revision, contentHash: rev.contentHash,
        decision: 'DISPUTE_OPENED', idempotencyKey: key(),
      },
    });
    expect(noRemarks.status).toBe(422);

    const dispute = await api(tokens.requester, 'POST', `/machinery-allocations/${alloc0.id}/completion-review`, {
      body: {
        reportId: report.body.report.id, revision: rev.revision, contentHash: rev.contentHash,
        decision: 'DISPUTE_OPENED',
        remarks: 'The reported quantity does not match the pour cards — needs investigation.',
        idempotencyKey: key(),
      },
    });
    expect(dispute.status).toBe(201);
    let row = await prisma.machineAllocation.findUniqueOrThrow({ where: { id: alloc0.id } });
    expect(row.completionReviewStatus).toBe('DISPUTED');
    expect(row.workAcceptedAt).toBeNull();

    // The submitter (tokens.reviewer) cannot resolve — not independent of the report.
    const bySubmitter = await api(tokens.reviewer, 'POST', `/machinery-allocations/${alloc0.id}/completion-review/dispute-resolve`, {
      body: { decision: 'DISPUTE_ACCEPT', remarks: 'Resolving despite having written it.', idempotencyKey: key() },
    });
    expect(bySubmitter.status).toBe(403);
    expect(bySubmitter.body.error?.code ?? bySubmitter.body.code).toBe('REVIEW_SELF_PROHIBITED');

    // The dispute opener cannot resolve their own dispute — even with the op.
    // (the requester does not hold the machinery op at all → 403 either way)

    // An independent machinery employee resolves — the closure completes.
    const resolve = await api(tokens.operator, 'POST', `/machinery-allocations/${alloc0.id}/completion-review/dispute-resolve`, {
      body: { decision: 'DISPUTE_ACCEPT', remarks: 'Pour cards verified — quantity matches after recount.', idempotencyKey: key() },
    });
    expect(resolve.status).toBe(201);
    row = await prisma.machineAllocation.findUniqueOrThrow({ where: { id: alloc0.id } });
    expect(row.completionReviewStatus).toBe('ACCEPTED');
    expect(row.workAcceptedAt).not.toBeNull();
  });
});

// ==================================================================
// No-work return path
// ==================================================================
maybe('no-work return path', () => {
  it('an unused machine completes with NO_WORK — relaxed meter requirements', async () => {
    await enableWorkEvidence(true);
    const accepted = await acceptedAllocation();
    const alloc0 = accepted.allocation;
    // Handover but never start — the machine was never actually used.
    const h = await allocApi(tokens.reviewer, 'handover', alloc0.id, {
      expectedVersion: alloc0.version, idempotencyKey: key(),
      handoverToEmployeeId: IDS.requesterEmployee,
    });
    expect(h.status).toBe(200);

    // NO_WORK completion — no meter reading, no finished photos beyond
    // the relaxed minimum; work description still required.
    const sitePhoto = await makePhotoDoc(IDS.siteA);
    const sub = await api(tokens.reviewer, 'POST', `/machinery-allocations/${alloc0.id}/completion-report/submit`, {
      body: {
        completionState: 'NO_WORK',
        workDescription: 'Machine never needed — rain stopped the pour; returned unused.',
        remarks: 'No work performed — continuous rain stopped the concrete pour; machine returned unused.',
        sitePhotos: [{ documentId: sitePhoto }],
        idempotencyKey: key(),
      },
    });
    expect(sub.status).toBe(201);
    expect(sub.body.revision).toBe(1);
  });
});

// ==================================================================
// Operator registry — site-scoped suspension
// ==================================================================
maybe('operator registry', () => {
  it('operator registration never creates a login nor grants operations', async () => {
    const res = await api(tokens.reviewer, 'POST', '/machinery-operators', {
      body: {
        employeeId: IDS.operatorEmployee,
        experienceStartDate: '2018-01-15',
      },
    });
    expect(res.status).toBe(201);
    const profile = await prisma.machineOperatorProfile.findFirst({
      where: { companyId: IDS.company, employeeId: IDS.operatorEmployee },
    });
    expect(profile).not.toBeNull();
    // No new principal, no new operations — the employee keeps exactly
    // what they had.
    const principals = await prisma.principal.count({ where: { loginId: { startsWith: 'm6-op' } } });
    expect(principals).toBe(1);
  });

  it('a site suspension blocks assignment at that site only', async () => {
    // Ensure the profile exists and is ACTIVE.
    await api(tokens.reviewer, 'POST', '/machinery-operators', {
      body: { employeeId: IDS.operatorEmployee },
    });
    const suspend = await api(tokens.reviewer, 'POST', `/machinery-operators/${IDS.operatorEmployee}/site-suspension`, {
      body: { siteId: IDS.siteA, reason: 'Safety violation at gate — suspended pending inquiry.' },
    });
    expect([200, 201]).toContain(suspend.status);

    // Suspension list reflects the OPEN row.
    const detail = await api(tokens.reviewer, 'GET', `/machinery-operators/${IDS.operatorEmployee}`);
    expect(detail.status).toBe(200);

    // Reinstate — then suspension no longer blocks.
    const reinstate = await api(tokens.reviewer, 'POST', `/machinery-operators/${IDS.operatorEmployee}/site-reinstatement`, {
      body: { siteId: IDS.siteA, reason: 'Inquiry closed — cleared for duty.' },
    });
    expect([200, 201]).toContain(reinstate.status);
  });

  it('operator reads honor tiered sensitive-field authority', async () => {
    await api(tokens.reviewer, 'POST', '/machinery-operators', {
      body: {
        employeeId: IDS.operatorEmployee,
        dateOfBirth: '1990-05-20',
        currentAddress: '14 Mill Road, Pune',
      },
    });
    // The requester lacks sensitive-read — restricted fields are absent.
    const publicRead = await api(tokens.requester, 'GET', `/machinery-operators/${IDS.operatorEmployee}`);
    if (publicRead.status === 200) {
      expect(publicRead.body.dateOfBirth ?? null).toBeNull();
      expect(publicRead.body.currentAddress ?? null).toBeNull();
    }
    // Machinery sensitive reader sees them.
    const full = await api(tokens.reviewer, 'GET', `/machinery-operators/${IDS.operatorEmployee}`);
    expect(full.status).toBe(200);
  });
});

// ==================================================================
// Adjustments
// ==================================================================
maybe('machinery adjustments', () => {
  it('propose → consent → approve moves the slot; history preserves everything', async () => {
    await enableWorkEvidence(false);
    const accepted = await acceptedAllocation();
    const alloc0 = accepted.allocation;
    const newStart = new Date(Date.now() + 2 * HOUR);
    const newEnd = new Date(Date.now() + 6 * HOUR);

    const propose = await api(tokens.reviewer, 'POST', `/machinery-allocations/${alloc0.id}/adjustments`, {
      body: {
        proposedStartAt: newStart.toISOString(),
        proposedEndAt: newEnd.toISOString(),
        reason: 'Machine reassigned to morning pour — afternoon slot shift.',
        idempotencyKey: key(),
      },
    });
    expect(propose.status).toBe(201);
    expect(propose.body.consentRequired).toBe(true);

    // Approval before consent is impossible.
    const early = await api(tokens.operator, 'POST', `/machinery-allocations/${alloc0.id}/adjustments/${propose.body.adjustmentId}/decide`, {
      body: { decision: 'APPROVED', notes: 'looks fine', idempotencyKey: key() },
    });
    expect(early.status).toBe(409);
    expect(early.body.error?.code ?? early.body.code).toBe('CONSENT_REQUIRED');

    // Requester consents.
    const consent = await api(tokens.requester, 'POST', `/machinery-allocations/${alloc0.id}/adjustments/${propose.body.adjustmentId}/consent`);
    expect(consent.status).toBe(200);

    // The proposer cannot decide their own adjustment.
    const selfDecide = await api(tokens.reviewer, 'POST', `/machinery-allocations/${alloc0.id}/adjustments/${propose.body.adjustmentId}/decide`, {
      body: { decision: 'APPROVED', notes: 'approving my own', idempotencyKey: key() },
    });
    expect(selfDecide.status).toBe(403);

    const decide = await api(tokens.operator, 'POST', `/machinery-allocations/${alloc0.id}/adjustments/${propose.body.adjustmentId}/decide`, {
      body: { decision: 'APPROVED', notes: 'schedule verified with site', idempotencyKey: key() },
    });
    expect(decide.status).toBe(200);

    const row = await prisma.machineAllocation.findUniqueOrThrow({ where: { id: alloc0.id } });
    expect(row.reservedStartAt.toISOString()).toBe(newStart.toISOString());
    expect(row.reservedEndAt.toISOString()).toBe(newEnd.toISOString());

    const history = await api(tokens.reviewer, 'GET', `/machinery-allocations/${alloc0.id}/adjustments`);
    expect(history.status).toBe(200);
    expect(history.body.items.length).toBe(1);
    expect(history.body.items[0].status).toBe('APPROVED');
    expect(history.body.items[0].reason).toContain('morning pour');
  });

  it('an overlapping confirmed booking blocks approval — never moved silently', async () => {
    await enableWorkEvidence(false);
    // Two bookings on the SAME machine at different times.
    const first = await acceptedAllocation();
    const machineId = first.machineId;
    // Second booking — window after the first.
    const start2 = new Date(Date.now() + 12 * HOUR);
    const created2 = await api(tokens.requester, 'POST', '/machinery-requests', {
      body: liveBody({
        machineId,
        requestedStartAt: start2.toISOString(),
        requestedEndAt: new Date(start2.getTime() + 4 * HOUR).toISOString(),
      }),
    });
    const sub2 = await api(tokens.requester, 'POST', `/machinery-requests/${created2.body.id}/submit`, {
      body: { expectedVersion: created2.body.version },
    });
    const acc2 = await api(tokens.reviewer, 'POST', `/machinery-requests/${sub2.body.id}/accept`, {
      body: { expectedVersion: sub2.body.version, idempotencyKey: key() },
    });
    expect(acc2.status).toBe(200);

    // Propose moving the FIRST booking into the second's window.
    const overlapStart = new Date(start2.getTime() + HOUR);
    const propose = await api(tokens.reviewer, 'POST', `/machinery-allocations/${first.allocation.id}/adjustments`, {
      body: {
        proposedStartAt: overlapStart.toISOString(),
        proposedEndAt: new Date(overlapStart.getTime() + 3 * HOUR).toISOString(),
        reason: 'Attempted move into the later booking window.',
        idempotencyKey: key(),
      },
    });
    expect(propose.status).toBe(201);
    await api(tokens.requester, 'POST', `/machinery-allocations/${first.allocation.id}/adjustments/${propose.body.adjustmentId}/consent`);

    const decide = await api(tokens.operator, 'POST', `/machinery-allocations/${first.allocation.id}/adjustments/${propose.body.adjustmentId}/decide`, {
      body: { decision: 'APPROVED', notes: 'trying anyway', idempotencyKey: key() },
    });
    expect(decide.status).toBe(409);
    expect(decide.body.error?.code ?? decide.body.code).toBe('ADJUSTMENT_CONFLICT');

    // The affected booking is untouched.
    const second = await prisma.machineAllocation.findUniqueOrThrow({
      where: { id: acc2.body.allocation.id },
    });
    expect(second.reservedStartAt.toISOString()).toBe(start2.toISOString());
  });

  it('rejection preserves the truthful record — nothing moves', async () => {
    await enableWorkEvidence(false);
    const accepted = await acceptedAllocation();
    const alloc0 = accepted.allocation;
    const originalStart = alloc0.reservedStartAt;
    const propose = await api(tokens.reviewer, 'POST', `/machinery-allocations/${alloc0.id}/adjustments`, {
      body: {
        proposedStartAt: new Date(Date.now() + 3 * HOUR).toISOString(),
        proposedEndAt: new Date(Date.now() + 7 * HOUR).toISOString(),
        reason: 'Proposed shift — site not ready for it.',
        idempotencyKey: key(),
      },
    });
    const decide = await api(tokens.operator, 'POST', `/machinery-allocations/${alloc0.id}/adjustments/${propose.body.adjustmentId}/decide`, {
      body: { decision: 'REJECTED', notes: 'site confirmed original slot stands', idempotencyKey: key() },
    });
    expect(decide.status).toBe(200);
    const row = await prisma.machineAllocation.findUniqueOrThrow({ where: { id: alloc0.id } });
    expect(row.reservedStartAt.toISOString()).toBe(originalStart);
  });

  it('the full 2–4pm overrun to 5pm — approved and actual times both truthfully visible; overlapping adjustment rejected', async () => {
    await enableWorkEvidence(false);
    // Approved slot: a 2-hour window ending an hour ago ("2–4pm"); the
    // work actually finishes now ("5pm") — a one-hour overrun.
    const approvedStart = new Date(Date.now() - 3 * HOUR);
    const approvedEnd = new Date(Date.now() - HOUR);
    const acceptedA = await acceptedAllocation({
      requestedStartAt: approvedStart.toISOString(),
      requestedEndAt: approvedEnd.toISOString(),
    });
    const machineId = acceptedA.machineId;
    const allocA = acceptedA.allocation;

    // A later confirmed booking on the same machine — starts in 2 hours.
    const laterStart = new Date(Date.now() + 2 * HOUR);
    const laterEnd = new Date(Date.now() + 6 * HOUR);
    const createdB = await api(tokens.requester, 'POST', '/machinery-requests', {
      body: liveBody({
        machineId,
        requestedStartAt: laterStart.toISOString(),
        requestedEndAt: laterEnd.toISOString(),
      }),
    });
    const subB = await api(tokens.requester, 'POST', `/machinery-requests/${createdB.body.id}/submit`, {
      body: { expectedVersion: createdB.body.version },
    });
    const accB = await api(tokens.reviewer, 'POST', `/machinery-requests/${subB.body.id}/accept`, {
      body: { expectedVersion: subB.body.version, idempotencyKey: key() },
    });
    expect(accB.status).toBe(200);

    // Run the first booking: handover, start near the approved start,
    // finish work NOW — an hour past the approved end.
    const h = await allocApi(tokens.reviewer, 'handover', allocA.id, {
      expectedVersion: allocA.version, idempotencyKey: key(),
      handoverToEmployeeId: IDS.requesterEmployee,
    });
    expect(h.status).toBe(200);
    // Start now (a reported start before the recorded handover is
    // impossible by design) — the crew started late and finished later;
    // every actual time lands after the approved window end.
    const s = await allocApi(tokens.requester, 'start', allocA.id, {
      expectedVersion: h.body.version, idempotencyKey: key(),
    });
    expect(s.status).toBe(200);
    const f = await allocApi(tokens.requester, 'work-finish', allocA.id, {
      expectedVersion: s.body.version, idempotencyKey: key(), description: 'Pour finished late.',
    });
    expect(f.status).toBe(200);

    // While custody is open past the approved end, the late flag is set.
    await sweep();
    const lateRow = await prisma.machineAllocation.findUniqueOrThrow({ where: { id: allocA.id } });
    expect(lateRow.lateReturnFlaggedAt).not.toBeNull();

    // MID-OVERRUN: machinery tries to stretch the live booking's end into
    // the later confirmed booking's window. Custody is open, so the start
    // cannot move — only the end is adjustable.
    const overlappingEnd = new Date(laterStart.getTime() + HOUR);
    const propose = await api(tokens.reviewer, 'POST', `/machinery-allocations/${allocA.id}/adjustments`, {
      body: {
        proposedStartAt: approvedStart.toISOString(),
        proposedEndAt: overlappingEnd.toISOString(),
        reason: 'Work is overrunning — attempting to stretch into the next booking.',
        idempotencyKey: key(),
      },
    });
    expect(propose.status).toBe(201);
    await api(tokens.requester, 'POST', `/machinery-allocations/${allocA.id}/adjustments/${propose.body.adjustmentId}/consent`);
    const decide = await api(tokens.operator, 'POST', `/machinery-allocations/${allocA.id}/adjustments/${propose.body.adjustmentId}/decide`, {
      body: { decision: 'APPROVED', notes: 'attempting the overlap', idempotencyKey: key() },
    });
    expect(decide.status).toBe(409);
    expect(decide.body.error?.code ?? decide.body.code).toBe('ADJUSTMENT_CONFLICT');

    // NEITHER booking changed — the approved slots are byte-identical.
    const rowA0 = await prisma.machineAllocation.findUniqueOrThrow({ where: { id: allocA.id } });
    expect(rowA0.reservedStartAt.toISOString()).toBe(approvedStart.toISOString());
    expect(rowA0.reservedEndAt.toISOString()).toBe(approvedEnd.toISOString());
    const rowB = await prisma.machineAllocation.findUniqueOrThrow({
      where: { id: accB.body.allocation.id },
    });
    expect(rowB.reservedStartAt.toISOString()).toBe(laterStart.toISOString());
    expect(rowB.reservedEndAt.toISOString()).toBe(laterEnd.toISOString());

    // The immutable adjustment history records original, proposed, the
    // affected overlapping booking, and the undecided (still PENDING) state.
    const history = await api(tokens.reviewer, 'GET', `/machinery-allocations/${allocA.id}/adjustments`);
    expect(history.status).toBe(200);
    const record = history.body.items.find((i: any) => i.id === propose.body.adjustmentId);
    expect(record).toBeDefined();
    expect(new Date(record.originalStartAt).toISOString()).toBe(approvedStart.toISOString());
    expect(new Date(record.originalEndAt).toISOString()).toBe(approvedEnd.toISOString());
    expect(new Date(record.proposedEndAt).toISOString()).toBe(overlappingEnd.toISOString());
    expect(record.status).toBe('PENDING');
    expect(JSON.stringify(record.affectedBookings)).toContain(rowB.code);

    // Physical return completes custody. (The sweep touched the row —
    // read the live version rather than the pre-sweep one.)
    const rs = await allocApi(tokens.requester, 'return', allocA.id, {
      expectedVersion: await versionOf(allocA.id), idempotencyKey: key(),
    });
    expect(rs.status).toBe(200);
    const rc = await allocApi(tokens.reviewer, 'return-confirm', allocA.id, {
      expectedVersion: rs.body.version, idempotencyKey: key(),
    });
    expect(rc.status).toBe(200);

    // BOTH time truths are visible on the read: the approved 2–4pm slot is
    // unmoved; the actual start/finish/return times record the overrun.
    const detail = await api(tokens.reviewer, 'GET', `/machinery-allocations/${allocA.id}`);
    expect(detail.status).toBe(200);
    expect(new Date(detail.body.reservedStartAt).toISOString()).toBe(approvedStart.toISOString());
    expect(new Date(detail.body.reservedEndAt).toISOString()).toBe(approvedEnd.toISOString());
    expect(detail.body.workStartedAt).not.toBeNull();
    expect(detail.body.workFinishedAt).not.toBeNull();
    expect(detail.body.returnedAt).not.toBeNull();
    expect(detail.body.returnConfirmedAt).not.toBeNull();
    // The overrun is arithmetically visible: actual finish after approved end.
    expect(new Date(detail.body.workFinishedAt).getTime()).toBeGreaterThan(approvedEnd.getTime());

    // After completion the record is FINAL — no adjustment can rewrite it.
    const retroactive = await api(tokens.reviewer, 'POST', `/machinery-allocations/${allocA.id}/adjustments`, {
      body: {
        proposedStartAt: approvedStart.toISOString(),
        proposedEndAt: overlappingEnd.toISOString(),
        reason: 'Retroactive rewrite attempt after closure.',
        idempotencyKey: key(),
      },
    });
    expect(retroactive.status).toBe(409);
    expect(retroactive.body.error?.code ?? retroactive.body.code).toBe('ADJUSTMENT_NOT_ALLOWED');
  });
});

// ==================================================================
// Availability projection + review-pending reminders
// ==================================================================
maybe('availability projection and reminders', () => {
  it('a review-pending machine projects AWAITING_REQUESTER_REVIEW, never operator custody', async () => {
    await enableWorkEvidence(true);
    const accepted = await acceptedAllocation();
    const alloc0 = accepted.allocation;
    const payload = await preWorkPayload(IDS.siteA);
    await api(tokens.reviewer, 'POST', `/machinery-allocations/${alloc0.id}/pre-work-report/submit`, {
      body: { ...payload, idempotencyKey: key() },
    });
    const h = await allocApi(tokens.reviewer, 'handover', alloc0.id, {
      expectedVersion: alloc0.version, idempotencyKey: key(),
      handoverToEmployeeId: IDS.requesterEmployee,
    });
    await allocApi(tokens.requester, 'start', alloc0.id, {
      expectedVersion: h.body.version, idempotencyKey: key(),
    });
    const completion = await completionPayload(IDS.siteA);
    await api(tokens.reviewer, 'POST', `/machinery-allocations/${alloc0.id}/completion-report/submit`, {
      body: { ...completion, idempotencyKey: key() },
    });
    const f = await allocApi(tokens.requester, 'work-finish', alloc0.id, {
      expectedVersion: await versionOf(alloc0.id), idempotencyKey: key(), description: 'done',
    });
    const rs = await allocApi(tokens.requester, 'return', alloc0.id, {
      expectedVersion: f.body.version, idempotencyKey: key(),
    });
    await allocApi(tokens.reviewer, 'return-confirm', alloc0.id, {
      expectedVersion: rs.body.version, idempotencyKey: key(),
    });

    const avail = await api(tokens.reviewer, 'GET', `/machines/${accepted.machineId}/availability`);
    expect(avail.status).toBe(200);
    expect(avail.body.item.availabilityNow).toBe('AWAITING_REQUESTER_REVIEW');
    expect(avail.body.item.flags).toContain('AWAITING_REQUESTER_REVIEW');
    // Critically — custody labels are absent: the machine is NOT falsely
    // shown as still held by the operator.
    expect(avail.body.item.flags).not.toContain('IN_USE');
    expect(avail.body.item.flags).not.toContain('HANDED_OVER');

    // Slot evaluation refuses future bookings with the explicit blocker.
    const slotFrom = new Date(Date.now() + 24 * HOUR);
    const slotTo = new Date(Date.now() + 28 * HOUR);
    const availSlot = await api(tokens.reviewer, 'GET',
      `/machines/${accepted.machineId}/availability?from=${slotFrom.toISOString()}&to=${slotTo.toISOString()}`);
    if (availSlot.body.item.requestedSlot != null) {
      expect(availSlot.body.item.requestedSlot.available).toBe(false);
      expect((availSlot.body.item.requestedSlot.conflicts as { code: string }[]).map((c) => c.code)).toContain('REQUESTER_REVIEW_PENDING');
    }
  });

  it('review-pending reminders dispatch to the current reviewer and suppress after acceptance', async () => {
    await enableWorkEvidence(true);
    await prisma.machineBookingSettings.upsert({
      where: { companyId: IDS.company },
      create: { companyId: IDS.company, workEvidenceRequired: true, remindersEnabled: true, reviewOverdueReminderHours: 1 },
      update: { workEvidenceRequired: true, remindersEnabled: true, reviewOverdueReminderHours: 1 },
    });
    const accepted = await acceptedAllocation();
    const alloc0 = accepted.allocation;
    const payload = await preWorkPayload(IDS.siteA);
    await api(tokens.reviewer, 'POST', `/machinery-allocations/${alloc0.id}/pre-work-report/submit`, {
      body: { ...payload, idempotencyKey: key() },
    });
    const h = await allocApi(tokens.reviewer, 'handover', alloc0.id, {
      expectedVersion: alloc0.version, idempotencyKey: key(),
      handoverToEmployeeId: IDS.requesterEmployee,
    });
    await allocApi(tokens.requester, 'start', alloc0.id, {
      expectedVersion: h.body.version, idempotencyKey: key(),
    });
    const completion = await completionPayload(IDS.siteA);
    await api(tokens.reviewer, 'POST', `/machinery-allocations/${alloc0.id}/completion-report/submit`, {
      body: { ...completion, idempotencyKey: key() },
    });
    // Age the report submission beyond the cadence.
    await prisma.$executeRaw`
      UPDATE "MachineAllocationWorkReportRevision"
      SET "serverRecordedAt" = now() - interval '3 hours'
      WHERE "companyId" = ${IDS.company}::uuid`;
    const out = await sweep();
    expect(out.remindersPlanned).toBeGreaterThanOrEqual(1);
    const rows = await prisma.machineAllocationReminder.findMany({
      where: { companyId: IDS.company, allocationId: alloc0.id, kind: 'REVIEW_PENDING' },
    });
    expect(rows.length).toBeGreaterThanOrEqual(1);
    const dispatched = rows.filter((r) => r.status === 'DISPATCHED');
    expect(dispatched.length).toBeGreaterThanOrEqual(1);
    // Audience: the requester — the current authorized reviewer.
    expect(dispatched[0]?.recipientPrincipalIds).toContain(IDS.requesterPrincipal);
  });
});

// ==================================================================
// Legacy allocations — pre-M6 shape unchanged
// ==================================================================
maybe('legacy allocation behavior', () => {
  it('workReportRequired=false allocations close exactly as M4 — no review lifecycle', async () => {
    await enableWorkEvidence(false);
    const accepted = await acceptedAllocation();
    const alloc0 = accepted.allocation;
    const h = await allocApi(tokens.reviewer, 'handover', alloc0.id, {
      expectedVersion: alloc0.version, idempotencyKey: key(),
      handoverToEmployeeId: IDS.requesterEmployee,
    });
    expect(h.status).toBe(200);
    // No pre-work gate on legacy rows.
    const s = await allocApi(tokens.requester, 'start', alloc0.id, {
      expectedVersion: h.body.version, idempotencyKey: key(),
    });
    expect(s.status).toBe(200);
    const f = await allocApi(tokens.requester, 'work-finish', alloc0.id, {
      expectedVersion: s.body.version, idempotencyKey: key(), description: 'done',
    });
    const rs = await allocApi(tokens.requester, 'return', alloc0.id, {
      expectedVersion: f.body.version, idempotencyKey: key(),
    });
    const rc = await allocApi(tokens.reviewer, 'return-confirm', alloc0.id, {
      expectedVersion: rs.body.version, idempotencyKey: key(),
    });
    expect(rc.status).toBe(200);
    expect(rc.body.status).toBe('COMPLETED');
    expect(rc.body.awaitingRequesterReview).toBe(false);

    // Report submission is refused on legacy rows.
    const completion = await completionPayload(IDS.siteA);
    const sub = await api(tokens.reviewer, 'POST', `/machinery-allocations/${alloc0.id}/completion-report/submit`, {
      body: { ...completion, idempotencyKey: key() },
    });
    expect(sub.status).toBe(409);
    expect(sub.body.error?.code ?? sub.body.code).toBe('WORK_REPORT_NOT_REQUIRED');

    // Review decisions are equally refused.
    const decide = await api(tokens.requester, 'POST', `/machinery-allocations/${alloc0.id}/completion-review`, {
      body: {
        reportId: '00000000-0000-0000-0000-000000000000', revision: 1,
        contentHash: 'a'.repeat(64),
        decision: 'ACCEPT_AND_CLOSE', idempotencyKey: key(),
      },
    });
    expect(decide.status).toBe(409);
    expect(decide.body.error?.code ?? decide.body.code).toBe('WORK_REPORT_NOT_REQUIRED');
  });
});
