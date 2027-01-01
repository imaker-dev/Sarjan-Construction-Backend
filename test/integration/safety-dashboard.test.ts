/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return, @typescript-eslint/restrict-plus-operands, @typescript-eslint/no-explicit-any -- Test-harness boundary: injected JSON responses flow through one typed-any Res body; every behavioral assertion in this suite proves the exact response shape it reads. Src modules remain fully strict. */
/**
 * Safety department dashboard suite (HTTP + real DB on disposable
 * Postgres+Redis).
 *
 * Covers: scoped access matrix (safety staff site-bound, PI leadership,
 * company owner, custom-role fail-closed, sibling-site + cross-company
 * denial), hazard audience isolation across aggregates, per-section
 * operation gating, expected-record obligations from requirement windows,
 * TVT roster + walk-in + unique-person semantics, labour distinct-identity
 * counting, machinery-inspection dept pools, action queue, activity feed
 * visibility, and filter validation.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import { passwordService } from '../../src/modules/identity/password.js';
import { TENANT_ROLE_TEMPLATES } from '../../src/modules/setup/role-templates.js';
import { localDateFor } from '../../src/common/zoned-time.js';
import { resolveTestDbUrl } from './test-db-url.js';
import { resolveTestRedisUrl } from './test-redis-url.js';

const PASSWORD = 'SDPass123!';
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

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
  deptSafetyA: '',
  deptSafetyB: '',
  deptSafetyC: '',
  deptMachA: '',
  category: '',
  recordTypeA: '',
  recordTypeB: '',
  contractor: '',
  staffA: '', // employee ids
  staffB: '',
  staffC: '',
  labour1: '',
  labour2: '',
  hazardDeptTargeted: '',
  hazardEmployeeTargeted: '',
};

const tokens = { staffA: '', staffB: '', staffC: '', pi: '', owner: '', plain: '', rival: '' };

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

async function makeEmployee(
  companyId: string,
  principalId: string | null,
  code: string,
): Promise<string> {
  const emp = await prisma.employee.create({
    data: { companyId, principalId, employeeCode: code, displayName: code, status: 'ACTIVE' },
  });
  return emp.id;
}

// Privileged safety dept op set (hazard/record review ops present).
const SAFETY_OPS = [
  'SAFETY_DASHBOARD_VIEW',
  'SAFETY_ALERT_VIEW',
  'SAFETY_HAZARD_VIEW',
  'SAFETY_HAZARD_REVIEW',
  'SAFETY_HAZARD_REPORT',
  'SAFETY_RECORD_VIEW',
  'SAFETY_RECORD_SUBMIT',
  'SAFETY_RECORD_REVIEW',
  'SAFETY_TVT_SESSION_VIEW',
  'EMPLOYEE_DIRECTORY_VIEW',
  'LABOUR_RECORD_CREATE',
  'LABOUR_PROJECT_ASSIGN',
  'LABOUR_QR_SCAN',
  'MACHINERY_INSPECTION_VIEW',
  'MACHINERY_INSPECTION_CONDUCT',
  'MACHINERY_INSPECTION_REVIEW',
  'SAFETY_ACTION_CREATE',
  'SAFETY_ACTION_UPDATE',
  'SAFETY_ACTION_VERIFY',
  'SAFETY_INCIDENT_REPORT',
  'SAFETY_INSPECTION_VIEW',
];

// Non-privileged safety dept op set — anchors SAFETY_DASHBOARD_VIEW coverage
// but carries NO hazard/record privileged-read ops, so the audience clause
// must filter aggregates for members of this department.
const SAFETY_OPS_LIMITED = [
  'SAFETY_DASHBOARD_VIEW',
  'SAFETY_TVT_SESSION_VIEW',
  'EMPLOYEE_DIRECTORY_VIEW',
  'LABOUR_RECORD_CREATE',
  'LABOUR_PROJECT_ASSIGN',
  'LABOUR_QR_SCAN',
  'SAFETY_ACTION_CREATE',
  'SAFETY_ACTION_UPDATE',
];

let hazardSeq = 0;
async function makeHazard(over: {
  siteId?: string;
  status?: string;
  severity?: string;
  audienceMode?: string;
  audienceDepartmentId?: string;
  audienceEmployeeIds?: string[];
  assignedToEmployeeId?: string;
  reportedByPrincipalId?: string;
  closedAt?: Date | null;
}) {
  hazardSeq += 1;
  const hazard = await prisma.safetyHazard.create({
    data: {
      companyId: IDS.company,
      projectId: IDS.projectA,
      siteId: over.siteId ?? IDS.siteA,
      title: `SD Hazard ${hazardSeq}`,
      description: 'fixture',
      severity: (over.severity ?? 'MEDIUM') as never,
      status: (over.status ?? 'OPEN') as never,
      reportedByPrincipalId: over.reportedByPrincipalId ?? '00000000-0000-4000-8000-000000000001',
      audienceMode: (over.audienceMode ?? 'SITE') as never,
      audienceDepartmentId: over.audienceDepartmentId ?? null,
      assignedToEmployeeId: over.assignedToEmployeeId ?? null,
      closedAt: over.closedAt ?? null,
      idempotencyKey: `sd-hz-${hazardSeq}-${Date.now()}`,
    },
  });
  if (over.audienceEmployeeIds !== undefined) {
    for (const empId of over.audienceEmployeeIds) {
      await prisma.safetyHazardAudienceTarget.create({
        data: { companyId: IDS.company, hazardId: hazard.id, employeeId: empId },
      });
    }
  }
  return hazard;
}

let capaSeq = 0;
async function makeCapa(over: {
  siteId?: string;
  status?: string;
  priority?: string;
  dueDate?: string | null;
  assignedToEmployeeId?: string;
}) {
  capaSeq += 1;
  return prisma.safetyCorrectiveAction.create({
    data: {
      companyId: IDS.company,
      projectId: IDS.projectA,
      siteId: over.siteId ?? IDS.siteA,
      title: `SD CAPA ${capaSeq}`,
      description: 'fixture',
      priority: (over.priority ?? 'MEDIUM') as never,
      status: (over.status ?? 'OPEN') as never,
      dueDate: over.dueDate ?? null,
      assignedToEmployeeId: over.assignedToEmployeeId ?? null,
      createdByPrincipalId: '00000000-0000-4000-8000-000000000001',
      idempotencyKey: `sd-capa-${capaSeq}-${Date.now()}`,
    },
  });
}

let recordSeq = 0;
async function makeRecord(over: { recordTypeId: string; workDate: string; status: string }) {
  recordSeq += 1;
  return prisma.safetyRecord.create({
    data: {
      companyId: IDS.company,
      projectId: IDS.projectA,
      siteId: IDS.siteA,
      recordTypeId: over.recordTypeId,
      recordTypeRevision: 1,
      workDate: new Date(over.workDate + 'T00:00:00.000Z'),
      timezone: 'Asia/Kolkata',
      status: over.status as never,
      submittedByPrincipalId: '00000000-0000-4000-8000-000000000001',
      relatedHazardIds: [],
      relatedInspectionIds: [],
      submittedAt: new Date(),
      idempotencyKey: `sd-rec-${recordSeq}-${Date.now()}`,
      idempotencyFingerprint: `fp-${recordSeq}`.padEnd(64, '0'),
    },
  });
}

const from = new Date(Date.now() - 7 * DAY).toISOString();
const to = new Date(Date.now() + DAY).toISOString();
const periodQ = `from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;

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
      LOG_LEVEL: process.env.SD_LOG_LEVEL ?? 'silent',
      DATABASE_URL: url,
      REDIS_HOST: '127.0.0.1',
      REDIS_PORT: redisParsed.port,
      JWT_SECRET: 'sd-http-secret-sd-http-secret-sd-http-secret-42',
      NOTIFICATIONS_WORKER: 'off',
      APP_BASE_URL: 'http://localhost:3000',
      CLAIM_URL_ORIGINS: 'http://localhost:3000',
    },
  });
  await app.redis.connect();

  const company = await prisma.company.create({ data: { code: 'SD-C', name: 'SD Co' } });
  IDS.company = company.id;
  const companyB = await prisma.company.create({ data: { code: 'SD-X', name: 'Rival' } });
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

  const mkSafetyDept = async (code: string, siteId: string, ops: string[] = SAFETY_OPS) => {
    const dept = await prisma.department.create({
      data: {
        companyId: company.id,
        scopeType: 'SITE',
        siteId,
        code,
        name: code,
        status: 'ACTIVE',
        category: 'SAFETY',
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
  IDS.deptSafetyA = (await mkSafetyDept('SAFE-A', siteA.id)).id;
  IDS.deptSafetyB = (await mkSafetyDept('SAFE-B', siteB.id)).id;
  // Third safety dept at site A with NON-privileged op set — for the
  // hazard-audience isolation actor.
  IDS.deptSafetyC = (await mkSafetyDept('SAFE-C', siteA.id, SAFETY_OPS_LIMITED)).id;
  const deptMachA = await prisma.department.create({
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
  IDS.deptMachA = deptMachA.id;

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

  // Record types + requirement windows.
  const rtA = await prisma.safetyRecordType.create({
    data: {
      companyId: company.id,
      key: 'DAILY_OBS',
      name: 'Daily Observation',
      descriptor: {},
      status: 'ACTIVE',
      latestRevision: 1,
    },
  });
  IDS.recordTypeA = rtA.id;
  const rtB = await prisma.safetyRecordType.create({
    data: {
      companyId: company.id,
      key: 'TOOLBOX_LOG',
      name: 'Toolbox Log',
      descriptor: {},
      status: 'ACTIVE',
      latestRevision: 1,
    },
  });
  IDS.recordTypeB = rtB.id;
  const today = localDateFor(new Date(), 'Asia/Kolkata');
  const yesterday = localDateFor(new Date(Date.now() - DAY), 'Asia/Kolkata');
  await prisma.safetyRecordRequirement.create({
    data: {
      companyId: company.id,
      siteId: siteA.id,
      recordTypeId: rtA.id,
      effectiveFrom: new Date(yesterday + 'T00:00:00.000Z'),
    },
  });
  await prisma.safetyRecordRequirement.create({
    data: {
      companyId: company.id,
      siteId: siteA.id,
      recordTypeId: rtB.id,
      effectiveFrom: new Date(yesterday + 'T00:00:00.000Z'),
    },
  });

  IDS.contractor = (
    await prisma.contractor.create({
      data: { companyId: company.id, code: 'CTR1', name: 'Contractor One', type: 'CONTRACTOR' },
    })
  ).id;

  // ---- principals / roles / employees ----
  const safetyRole = await makeRole(company.id, 'SAFETY_REVIEWER');

  const staffPidA = await makePrincipal('sd-staffa@test.local');
  await assignRole(staffPidA, safetyRole, company.id, { scopeType: 'SITE', siteId: siteA.id });
  IDS.staffA = await makeEmployee(company.id, staffPidA, 'SD-STAFF-A');
  await prisma.departmentMembership.create({
    data: {
      companyId: company.id,
      employeeId: IDS.staffA,
      departmentId: IDS.deptSafetyA,
      isPrimary: true,
    },
  });
  tokens.staffA = await login('sd-staffa@test.local');

  const staffPidB = await makePrincipal('sd-staffb@test.local');
  await assignRole(staffPidB, safetyRole, company.id, { scopeType: 'SITE', siteId: siteB.id });
  IDS.staffB = await makeEmployee(company.id, staffPidB, 'SD-STAFF-B');
  await prisma.departmentMembership.create({
    data: {
      companyId: company.id,
      employeeId: IDS.staffB,
      departmentId: IDS.deptSafetyB,
      isPrimary: true,
    },
  });
  tokens.staffB = await login('sd-staffb@test.local');

  // staffC: member of the LIMITED-op safety dept — passes the route gate via
  // SAFETY_HAZARD_READ and gets coverage through SAFETY_DASHBOARD_VIEW, but
  // holds NO privileged hazard/record ops → audience clause applies.
  const staffPidC = await makePrincipal('sd-staffc@test.local');
  const staffCRole = await makeRoleWith(company.id, 'SD-SAFE-READ', ['SAFETY_HAZARD_READ']);
  await assignRole(staffPidC, staffCRole, company.id, { scopeType: 'SITE', siteId: siteA.id });
  IDS.staffC = await makeEmployee(company.id, staffPidC, 'SD-STAFF-C');
  await prisma.departmentMembership.create({
    data: {
      companyId: company.id,
      employeeId: IDS.staffC,
      departmentId: IDS.deptSafetyC,
      isPrimary: true,
    },
  });
  tokens.staffC = await login('sd-staffc@test.local');

  const piRole = await makeRole(company.id, 'PROJECT_INCHARGE');
  const piPid = await makePrincipal('sd-pi@test.local');
  await assignRole(piPid, piRole, company.id, { scopeType: 'PROJECT', projectId: projectA.id });
  await makeEmployee(company.id, piPid, 'SD-PI');
  tokens.pi = await login('sd-pi@test.local');

  const ownerRole = await makeRole(company.id, 'COMPANY_OWNER');
  const ownerPid = await makePrincipal('sd-owner@test.local');
  await assignRole(ownerPid, ownerRole, company.id, { scopeType: 'COMPANY' });
  await makeEmployee(company.id, ownerPid, 'SD-OWNER');
  tokens.owner = await login('sd-owner@test.local');

  // SAFETY_HAZARD_READ permission at COMPANY scope, no role in the approved
  // set, no department op — coverage must resolve to zero (fail closed).
  const plainPid = await makePrincipal('sd-plain@test.local');
  const plainRole = await makeRoleWith(company.id, 'SD-PLAIN', ['SAFETY_HAZARD_READ']);
  await assignRole(plainPid, plainRole, company.id, { scopeType: 'COMPANY' });
  await makeEmployee(company.id, plainPid, 'SD-PLAIN');
  tokens.plain = await login('sd-plain@test.local');

  const xPid = await makePrincipal('sd-x@test.local');
  const xRole = await makeRoleWith(companyB.id, 'SD-X-OWNER', ['SAFETY_HAZARD_READ']);
  await assignRole(xPid, xRole, companyB.id, { scopeType: 'COMPANY' });
  await makeEmployee(companyB.id, xPid, 'SD-X-1');
  tokens.rival = await login('sd-x@test.local');

  // ---- labour + docs ----
  IDS.labour1 = await makeEmployee(company.id, null, 'SD-LAB-1');
  IDS.labour2 = await makeEmployee(company.id, null, 'SD-LAB-2');
  await prisma.labourEngagement.create({
    data: {
      companyId: company.id,
      employeeId: IDS.labour1,
      projectId: projectA.id,
      siteId: siteA.id,
      source: 'CONTRACTOR',
      contractorId: IDS.contractor,
      skillCategory: 'SKILLED',
      joiningDate: new Date(Date.now() - 30 * DAY),
      status: 'ACTIVE',
    },
  });
  await prisma.labourEngagement.create({
    data: {
      companyId: company.id,
      employeeId: IDS.labour2,
      projectId: projectA.id,
      siteId: siteB.id,
      source: 'INDIVIDUAL',
      skillCategory: 'UNSKILLED',
      joiningDate: new Date(Date.now() - 10 * DAY),
      status: 'ACTIVE',
    },
  });
  await prisma.labourCard.create({
    data: {
      companyId: company.id,
      employeeId: IDS.labour1,
      cardSerialNo: 'LC-0001',
      qrValue: `qr-${Date.now()}`,
      status: 'ACTIVE',
    },
  });
  const doc = await prisma.document.create({
    data: {
      companyId: company.id,
      storageKey: `sd-doc-${Date.now()}`,
      originalFileName: 'photo.jpg',
      status: 'AVAILABLE',
      scopeType: 'SITE',
      siteId: siteA.id,
    },
  });
  await prisma.employeeDocument.create({
    data: {
      companyId: company.id,
      employeeId: IDS.labour1,
      documentId: doc.id,
      documentType: 'PHOTO',
      title: 'Photo',
      verificationStatus: 'PENDING',
      expiryDate: new Date(Date.now() - DAY), // expired yesterday
    },
  });

  // ---- hazards / CAPA / incident / safety inspection ----
  await makeHazard({ severity: 'CRITICAL', status: 'OPEN' });
  await makeHazard({ status: 'IN_PROGRESS', assignedToEmployeeId: IDS.staffA });
  await makeHazard({ status: 'RESOLUTION_SUBMITTED' });
  await makeHazard({ status: 'CLOSED', closedAt: new Date() });
  IDS.hazardDeptTargeted = (
    await makeHazard({
      status: 'OPEN',
      severity: 'CRITICAL',
      audienceMode: 'DEPARTMENT',
      audienceDepartmentId: IDS.deptSafetyB, // targeted at the OTHER site's dept
    })
  ).id;
  IDS.hazardEmployeeTargeted = (
    await makeHazard({
      status: 'OPEN',
      audienceMode: 'EMPLOYEES',
      audienceEmployeeIds: [IDS.staffA],
    })
  ).id;
  await prisma.safetyHazardEvent.create({
    data: {
      companyId: company.id,
      hazardId: IDS.hazardDeptTargeted,
      type: 'REOPENED',
      payload: {},
      createdAt: new Date(),
    },
  });
  await makeCapa({ dueDate: yesterday, assignedToEmployeeId: IDS.staffA, priority: 'HIGH' });
  await makeCapa({ status: 'CLOSED', dueDate: null });
  await prisma.safetyIncident.create({
    data: {
      companyId: company.id,
      projectId: projectA.id,
      siteId: siteA.id,
      title: 'SD Incident',
      description: 'fixture',
      occurredAt: new Date(),
      reportedByPrincipalId: staffPidA,
      status: 'REPORTED',
      idempotencyKey: `sd-inc-${Date.now()}`,
    },
  });
  await prisma.safetyInspection.create({
    data: {
      companyId: company.id,
      projectId: projectA.id,
      siteId: siteA.id,
      title: 'SD Inspection',
      inspectionType: 'WEEKLY',
      scheduledDate: yesterday,
      status: 'DRAFT',
      createdByPrincipalId: staffPidA,
      idempotencyKey: `sd-insp-${Date.now()}`,
    },
  });

  // ---- TVT: two sessions today, shared roster person for dedup ----
  const sess1 = await prisma.safetyTvtSession.create({
    data: {
      companyId: company.id,
      siteId: siteA.id,
      businessDate: today,
      topic: 'Morning talk',
      conductedBy: IDS.staffA,
      status: 'CLOSED',
      scheduledStartAt: new Date(Date.now() - 3 * HOUR),
      scheduledEndAt: new Date(Date.now() - 2.5 * HOUR),
    },
  });
  const sess2 = await prisma.safetyTvtSession.create({
    data: {
      companyId: company.id,
      siteId: siteA.id,
      businessDate: today,
      topic: 'Evening talk',
      conductedBy: IDS.staffA,
      status: 'OPEN',
      scheduledStartAt: new Date(Date.now() + HOUR),
      scheduledEndAt: new Date(Date.now() + 2 * HOUR),
    },
  });
  // sess1 roster: staff A present (expected), labour1 absent (expected), labour2 walk-in present
  await prisma.safetyTvtExpectation.create({
    data: {
      companyId: company.id,
      sessionId: sess1.id,
      employeeId: IDS.staffA,
      expected: true,
      status: 'PRESENT',
      method: 'MANUAL',
      markedAt: new Date(),
    },
  });
  await prisma.safetyTvtExpectation.create({
    data: {
      companyId: company.id,
      sessionId: sess1.id,
      employeeId: IDS.labour1,
      expected: true,
      status: 'ABSENT',
      method: 'SYSTEM',
    },
  });
  await prisma.safetyTvtExpectation.create({
    data: {
      companyId: company.id,
      sessionId: sess1.id,
      employeeId: IDS.labour2,
      expected: false,
      status: 'PRESENT',
      method: 'QR',
      markedAt: new Date(),
    },
  });
  // sess2 roster: staffA pending again (same person in second session)
  await prisma.safetyTvtExpectation.create({
    data: {
      companyId: company.id,
      sessionId: sess2.id,
      employeeId: IDS.staffA,
      expected: true,
      status: 'PENDING',
    },
  });

  // ---- records ----
  await makeRecord({ recordTypeId: rtA.id, workDate: today, status: 'SUBMITTED' });
  await makeRecord({ recordTypeId: rtB.id, workDate: today, status: 'DRAFT' }); // draft never satisfies

  // ---- attendance + leave ----
  const policy = await prisma.attendancePolicy.create({
    data: { companyId: company.id, name: 'Default', scope: 'COMPANY' },
  });
  await prisma.attendanceSession.create({
    data: {
      companyId: company.id,
      employeeId: IDS.staffA,
      siteId: siteA.id,
      policyId: policy.id,
      businessDate: today,
      status: 'IN_PROGRESS',
      punchInAt: new Date(Date.now() - 4 * HOUR),
    },
  });
  await prisma.leaveRequest.create({
    data: {
      companyId: company.id,
      employeeId: IDS.staffB,
      leaveType: 'CASUAL',
      startDate: new Date(today + 'T00:00:00.000Z'),
      endDate: new Date(today + 'T00:00:00.000Z'),
      totalDays: 1,
      reason: 'fixture',
      status: 'APPROVED',
    },
  });
  await prisma.leaveRequest.create({
    data: {
      companyId: company.id,
      employeeId: IDS.staffA,
      leaveType: 'SICK',
      startDate: new Date(Date.now() + 2 * DAY),
      endDate: new Date(Date.now() + 3 * DAY),
      totalDays: 2,
      reason: 'fixture',
      status: 'PENDING',
    },
  });

  // ---- machinery inspection task assigned to the safety dept ----
  const machine = await prisma.machine.create({
    data: {
      companyId: company.id,
      code: 'SD-M1',
      departmentId: deptMachA.id,
      siteId: siteA.id,
      projectId: projectA.id,
      categoryId: category.id,
      categoryRevision: 1,
      ownershipType: 'COMPANY_OWNED',
      name: 'SD Machine',
      status: 'REGISTERED',
      registerState: 'ACTIVE_ENTRY',
      idempotencyKey: `sd-m-${Date.now()}`,
      idempotencyFingerprint: 'fp-1',
    },
  });
  await prisma.machineInspectionTask.create({
    data: {
      companyId: company.id,
      machineId: machine.id,
      departmentId: deptMachA.id,
      siteId: siteA.id,
      projectId: projectA.id,
      purpose: 'PERIODIC',
      origin: 'MANUAL',
      assignmentMode: 'DEPARTMENT',
      assignedDepartmentId: IDS.deptSafetyA,
      status: 'OPEN',
      dueAt: new Date(Date.now() + 4 * HOUR),
      idempotencyKey: `sd-task-${Date.now()}`,
    },
  });
  await prisma.machineSafetyHold.create({
    data: {
      companyId: company.id,
      machineId: machine.id,
      siteId: siteA.id,
      projectId: projectA.id,
      source: 'MANUAL',
      reason: 'fixture hold',
      appliedAt: new Date(),
      status: 'ACTIVE',
    },
  });
});

afterAll(async () => {
  try {
    await prisma.company.deleteMany({ where: { code: { in: ['SD-C', 'SD-X'] } } });
  } catch {
    // best-effort — disposable DB is recreated per suite run
  }
  await app.close();
  await prisma.$disconnect();
  await pool.end();
});

// ==================================================================
// Access & scope
// ==================================================================
maybe('dashboard access', () => {
  it('safety staff see covered sites only — sibling site excluded', async () => {
    const res = await api(tokens.staffA, 'GET', '/safety/dashboard/labour');
    expect(res.status).toBe(200);
    expect(res.body.available).toBe(true);
    // labour1 (site A) counted; labour2 (site B) never leaks in
    expect(res.body.totals.activeLabourIdentities).toBe(1);
    expect(res.body.totals.registeredLabour).toBe(1);
  });

  it('explicit out-of-coverage siteId fails closed — never widened', async () => {
    const res = await api(tokens.staffA, 'GET', `/safety/dashboard/labour?siteId=${IDS.siteB}`);
    expect(res.status).toBe(200);
    expect(res.body.totals.activeLabourIdentities).toBe(0);
    expect(res.body.totals.registeredLabour).toBe(0);
  });

  it('PI sees every site under the project', async () => {
    const res = await api(tokens.pi, 'GET', '/safety/dashboard/labour');
    expect(res.status).toBe(200);
    expect(res.body.totals.activeLabourIdentities).toBe(2);
  });

  it('company owner sees all sites', async () => {
    const res = await api(tokens.owner, 'GET', '/safety/dashboard/labour');
    expect(res.status).toBe(200);
    expect(res.body.totals.activeLabourIdentities).toBe(2);
  });

  it('permission without operation anchoring resolves zero coverage', async () => {
    const res = await api(tokens.plain, 'GET', '/safety/dashboard/labour');
    expect(res.status).toBe(200);
    // passes the labour-ops gate? plain has no ops at all → restricted section
    expect(res.body.available === false || res.body.totals.registeredLabour === 0).toBe(true);
    const hz = await api(tokens.plain, 'GET', '/safety/dashboard/hazards');
    expect(hz.body.hazards.total).toBe(0);
  });

  it('rival-company caller is denied at the route gate', async () => {
    const res = await api(tokens.rival, 'GET', '/safety/dashboard/overview');
    expect(res.status).toBe(403);
  });

  it('invalid period rejected; oversized window rejected', async () => {
    const bad = await api(
      tokens.staffA,
      'GET',
      `/safety/dashboard/hazards?from=${encodeURIComponent(to)}&to=${encodeURIComponent(from)}`,
    );
    expect(bad.status).toBe(422);
    const wide = await api(
      tokens.staffA,
      'GET',
      `/safety/dashboard/hazards?from=${encodeURIComponent(new Date(Date.now() - 100 * DAY).toISOString())}&to=${encodeURIComponent(to)}`,
    );
    expect(wide.status).toBe(422);
  });
});

// ==================================================================
// Hazards — audience isolation + lifecycle semantics
// ==================================================================
maybe('hazards', () => {
  it('non-privileged safety staff: audience clause filters dept/employee-targeted hazards', async () => {
    const res = await api(tokens.staffC, 'GET', `/safety/dashboard/hazards?${periodQ}`);
    expect(res.status).toBe(200);
    // staffC sees only SITE-audience rows at site A: OPEN crit, IN_PROGRESS,
    // RESOLUTION_SUBMITTED, CLOSED = 4. DEPARTMENT->SAFE-B and EMPLOYEES->staffA are hidden.
    expect(res.body.hazards.total).toBe(4);
    expect(res.body.hazards.byStatus.OPEN).toBe(1);
    expect(res.body.hazards.byStatus.IN_PROGRESS).toBe(1);
    expect(res.body.hazards.byStatus.CLOSED).toBe(1);
    expect(res.body.hazards.openBySeverity.CRITICAL).toBe(1);
    expect(res.body.hazards.assignedToMe).toBe(0);
    expect(res.body.hazards.resolutionSubmittedAwaitingVerification).toBe(1);
    expect(res.body.hazards.createdInPeriod).toBe(4);
    expect(res.body.hazards.closedInPeriod).toBe(1);
    expect(res.body.hazards.reopenedInPeriod).toBe(0); // REOPENED event sits on a hidden hazard
    expect(res.body.hazards.overdue.supported).toBe(false);
    expect(res.body.hazards.assignedToMyDepartment.supported).toBe(false);
  });

  it('privileged readers (hazard ops via dept) bypass the audience clause', async () => {
    // staffA holds SAFETY_HAZARD_VIEW/REVIEW via dept op → privileged
    const res = await api(tokens.staffA, 'GET', `/safety/dashboard/hazards?${periodQ}`);
    // dept-targeted + employees-targeted hazards ARE counted
    expect(res.body.hazards.total).toBe(6);
    expect(res.body.hazards.byStatus.OPEN).toBe(3);
    expect(res.body.hazards.openBySeverity.CRITICAL).toBe(2);
    expect(res.body.hazards.assignedToMe).toBe(1);
    expect(res.body.hazards.reopenedInPeriod).toBe(1);
  });

  it('CAPA + incidents aggregate per site-local rules', async () => {
    const res = await api(tokens.staffA, 'GET', `/safety/dashboard/hazards?${periodQ}`);
    const capa = res.body.correctiveActions;
    expect(capa.available).toBe(true);
    expect(capa.byStatus.OPEN).toBe(1);
    expect(capa.byStatus.CLOSED).toBe(1);
    expect(capa.overdue.count).toBe(1); // dueDate yesterday < site-local today
    expect(capa.assignedToMe).toBe(1);
    expect(res.body.incidents.available).toBe(true);
    expect(res.body.incidents.byStatus.REPORTED).toBe(1);
  });
});

// ==================================================================
// Workforce — membership + attendance + leave
// ==================================================================
maybe('workforce', () => {
  it('member counts + attendance coverage + leave rules', async () => {
    const res = await api(tokens.staffA, 'GET', '/safety/dashboard/workforce');
    expect(res.status).toBe(200);
    expect(res.body.members.total).toBe(2); // staffA + staffC (two site-A safety depts)
    expect(res.body.attendance.clockedIn).toBe(1);
    expect(res.body.attendance.noPunch).toBe(1); // staffC has no session — informational only
    expect(res.body.leave.approvedToday).toBe(0); // approved leave belongs to staffB — site B member
    // staffA holds no LEAVE_APPROVE scope → pending stays restricted, not a fake zero
    expect(res.body.leave.pendingRequests.available).toBe(false);
  });

  it('owner sees pending leave count', async () => {
    const res = await api(tokens.owner, 'GET', '/safety/dashboard/workforce');
    expect(res.status).toBe(200);
    expect(res.body.members.total).toBe(3); // staffA + staffB + staffC
    expect(res.body.leave.approvedToday).toBe(1); // staffB approved leave covers today
    expect(res.body.leave.pendingRequests.available).toBe(true);
    expect(res.body.leave.pendingRequests.count).toBe(1);
  });
});

// ==================================================================
// Labour — distinct identity vs engagement, onboarding evaluation
// ==================================================================
maybe('labour', () => {
  it('distinct labour identities, contractor split, onboarding pending', async () => {
    const res = await api(tokens.staffA, 'GET', `/safety/dashboard/labour?${periodQ}`);
    expect(res.status).toBe(200);
    expect(res.body.totals.registeredLabour).toBe(1);
    expect(res.body.totals.activeLabourIdentities).toBe(1);
    expect(res.body.bySkillCategory.SKILLED).toBe(1);
    expect(res.body.byContractor.length).toBe(1);
    expect(res.body.byContractor[0].contractorId).toBe(IDS.contractor);
    expect(res.body.totals.onboardingPending).toBe(1); // missing ID_PROOF + FITNESS_OR_BANK etc.
    expect(res.body.cards.ACTIVE).toBe(1);
    // no PII/document-content FIELD names in the DTO (notes may mention the
    // policy words; missingRequirements keys are enum labels — both allowed)
    expect(JSON.stringify(res.body)).not.toMatch(
      /"(contactPhone|aadhaarNumber|panNumber|bankAccountNo|bankIfsc|storageKey|dateOfBirth|documentId|emergencyContactPhone)"/i,
    );
  });
});

// ==================================================================
// TVT — roster semantics
// ==================================================================
maybe('tvt', () => {
  it('sessions/roster/walk-ins/unique persons and rate denominator', async () => {
    const res = await api(tokens.staffA, 'GET', '/safety/dashboard/tvt');
    expect(res.status).toBe(200);
    expect(res.body.available).toBe(true);
    expect(res.body.sessions.total).toBe(2);
    expect(res.body.sessions.byStatus.CLOSED).toBe(1);
    expect(res.body.sessions.byStatus.OPEN).toBe(1);
    expect(res.body.sessions.next).toBeNull(); // the SCHEDULED session is OPEN already
    expect(res.body.roster.expectedRows).toBe(3); // staffA×2 + labour1
    expect(res.body.roster.walkIns).toBe(1);
    expect(res.body.roster.uniqueExpectedPersons).toBe(2); // staffA, labour1
    expect(res.body.roster.uniquePresentPersons).toBe(2); // staffA + walk-in labour2
    // rate = PRESENT/(expected) over CLOSED sessions only: 1/2 = 0.5
    expect(res.body.attendanceRate.value).toBe(0.5);
    expect(res.body.attendanceRate.denominator).toContain('expected');
  });
});

// ==================================================================
// Records — expected obligations + missing derivation
// ==================================================================
maybe('records', () => {
  it('expected windows drive missing — drafts never satisfy', async () => {
    const res = await api(tokens.staffA, 'GET', '/safety/dashboard/records');
    expect(res.status).toBe(200);
    expect(res.body.expected.configured).toBe(true);
    expect(res.body.expected.obligations).toBe(2); // both types' windows cover today
    expect(res.body.records.byStatus.SUBMITTED).toBe(1);
    expect(res.body.records.byStatus.DRAFT).toBe(1);
    // DRAFT doesn't satisfy → recordTypeB is MISSING
    expect(res.body.records.missing).toBe(1);
    expect(res.body.pendingReview).toBe(1);
  });
});

// ==================================================================
// Documents — verification + expiry
// ==================================================================
maybe('documents', () => {
  it('verification status + expiry on labour docs', async () => {
    const res = await api(tokens.staffA, 'GET', '/safety/dashboard/documents');
    expect(res.status).toBe(200);
    expect(res.body.available).toBe(true);
    expect(res.body.employeeDocuments.byVerificationStatus.PENDING).toBe(1);
    expect(res.body.employeeDocuments.expired).toBe(1);
  });
});

// ==================================================================
// Inspections — machinery tasks for the safety dept + own register
// ==================================================================
maybe('inspections', () => {
  it('safety dept pool task + safety inspection register + hold', async () => {
    const res = await api(tokens.staffA, 'GET', '/safety/dashboard/inspections');
    expect(res.status).toBe(200);
    expect(res.body.machineryTasks.available).toBe(true);
    expect(res.body.machineryTasks.poolOpen).toBe(1);
    expect(res.body.machineryTasks.dueToday).toBe(1);
    expect(res.body.safetyInspections.byStatus.DRAFT).toBe(1);
    expect(res.body.safetyInspections.overdueScheduled).toBe(1);
    // SAFETY_REVIEWER template carries MACHINERY_MACHINE_READ → holds visible
    expect(res.body.machineSafetyHolds.available).toBe(true);
    expect(res.body.machineSafetyHolds.count).toBe(1);
  });
});

// ==================================================================
// Actions + activity
// ==================================================================
maybe('actions & activity', () => {
  it('action queue carries only safe navigation fields', async () => {
    const res = await api(tokens.staffA, 'GET', '/safety/dashboard/actions');
    expect(res.status).toBe(200);
    const types = (res.body.items as any[]).map((i) => i.type);
    expect(types).toContain('MACHINE_INSPECTION_CLAIMABLE');
    expect(types).toContain('HAZARD_ASSIGNED');
    expect(types).toContain('HAZARD_RESOLUTION_REVIEW');
    expect(types).toContain('CORRECTIVE_ACTION');
    // no narratives/PII in queue rows
    const blob = JSON.stringify(res.body.items);
    expect(blob).not.toMatch(/description|aadhaar|pan|bank|phone/i);
    // pagination stability
    const page2 = await api(tokens.staffA, 'GET', '/safety/dashboard/actions?limit=1');
    expect(page2.body.items.length).toBe(1);
    if (page2.body.nextCursor) {
      const rest = await api(
        tokens.staffA,
        'GET',
        `/safety/dashboard/actions?limit=50&cursor=${encodeURIComponent(page2.body.nextCursor)}`,
      );
      const firstIds = new Set(page2.body.items.map((i: any) => i.id + i.type));
      for (const i of rest.body.items as any[]) {
        expect(firstIds.has(i.id + i.type)).toBe(false);
      }
    }
  });

  it('activity feed applies source visibility', async () => {
    const res = await api(tokens.staffA, 'GET', '/safety/dashboard/activity');
    expect(res.status).toBe(200);
    // staffA is privileged (SAFETY_HAZARD_VIEW op) → sees dept-targeted hazard events
    const types = (res.body.items as any[]).map((i) => i.type);
    expect(types).toContain('HAZARD_REOPENED');
  });
});

// ==================================================================
// Upcoming feed
// ==================================================================
maybe('upcoming feed', () => {
  it('aggregates dated work across domains with honest overdue flags', async () => {
    const res = await api(tokens.staffA, 'GET', '/safety/dashboard/upcoming');
    expect(res.status).toBe(200);
    const items = res.body.items as any[];
    const types = items.map((i) => i.type);
    expect(types).toContain('TVT_SESSION'); // sess2 OPEN, starts +1h
    expect(types).toContain('MACHINE_INSPECTION_TASK'); // safety-pool task due +4h
    expect(types).toContain('CAPA_ACTION'); // due yesterday
    expect(types).toContain('SAFETY_RECORD'); // rtB unmet today + future obligations
    expect(types).toContain('DOCUMENT_EXPIRY'); // labour1 doc expired yesterday
    const capa = items.find((i) => i.type === 'CAPA_ACTION');
    expect(capa.overdue).toBe(true);
    const task = items.find((i) => i.type === 'MACHINE_INSPECTION_TASK');
    expect(task.overdue).toBe(false);
    expect(task.status).toMatch(/POOL/);
    // closed CAPA with null dueDate never appears
    expect(items.filter((i) => i.type === 'CAPA_ACTION')).toHaveLength(1);
    expect(res.body.sections.tvt.available).toBe(true);
    expect(res.body.sections.documents.available).toBe(true);
    expect(res.body.totals.overdue).toBeGreaterThanOrEqual(2);
    expect(res.body.totals.truncated).toBe(false);
    // chronological order — timestamped then date-only keys non-decreasing
    const keys = items.map((i) => i.at ?? `${i.businessDate}T23:59:59.000Z`);
    for (let idx = 1; idx < keys.length; idx += 1) {
      expect((keys[idx] as string) >= (keys[idx - 1] as string)).toBe(true);
    }
  });

  it('machine-inspection section serves only personally-assigned tasks for a dept without the ops', async () => {
    // staffC's limited dept lacks machinery-inspection ops — the safety-pool
    // channel is closed. The personally-assigned channel stays open for any
    // employee, so the section reports available but yields no items.
    const res = await api(tokens.staffC, 'GET', '/safety/dashboard/upcoming');
    expect(res.status).toBe(200);
    expect(res.body.sections.machineInspections.available).toBe(true);
    const types = (res.body.items as any[]).map((i) => i.type);
    expect(types).not.toContain('MACHINE_INSPECTION_TASK');
    expect(types).toContain('TVT_SESSION'); // limited dept still holds TVT_SESSION_VIEW
  });

  it('overdueOnly keeps only past-due items', async () => {
    const res = await api(tokens.staffA, 'GET', '/safety/dashboard/upcoming?overdueOnly=true');
    expect(res.status).toBe(200);
    for (const i of res.body.items as any[]) expect(i.overdue).toBe(true);
  });

  it('owner sees every section available', async () => {
    const res = await api(tokens.owner, 'GET', '/safety/dashboard/upcoming?dueWithinDays=7');
    expect(res.status).toBe(200);
    for (const s of Object.values(res.body.sections as Record<string, { available: boolean }>)) {
      expect(s.available).toBe(true);
    }
  });
});

// ==================================================================
// Filter options
// ==================================================================
maybe('filter options', () => {
  it('returns authorized options only', async () => {
    const res = await api(tokens.staffA, 'GET', '/safety/dashboard/filter-options');
    expect(res.status).toBe(200);
    const siteIds = (res.body.sites as any[]).map((s) => s.id);
    expect(siteIds).toContain(IDS.siteA);
    expect(siteIds).not.toContain(IDS.siteB);
    expect(res.body.recordTypes.length).toBe(2);
    expect(res.body.contractors.map((c: any) => c.id)).toContain(IDS.contractor);
    expect(res.body.applicability.businessDate).toContain('tvt');
  });
});

// ==================================================================
// Overview
// ==================================================================
maybe('overview', () => {
  it('cards carry definitions + drilldowns; restricted sections honest', async () => {
    const res = await api(tokens.staffA, 'GET', '/safety/dashboard/overview');
    expect(res.status).toBe(200);
    expect(res.body.cards.safetyEmployees.value).toBe(2); // staffA + staffC
    expect(res.body.cards.labourAtSites.value).toBe(1);
    expect(res.body.cards.hazardsOpen.value).toBe(5); // privileged → incl dept-targeted
    expect(res.body.cards.hazardsCriticalOpen.value).toBe(2);
    expect(res.body.cards.recordsPendingReview.available).toBe(true);
    expect(res.body.cards.documentsPendingVerification.count).toBe(1);
    expect(res.body.cards.machineInspectionsForSafety.available).toBe(true);
    expect(res.body.cards.tvtToday.available).toBe(true);
    expect(res.body.generatedAt).toBeDefined();
  });
});
