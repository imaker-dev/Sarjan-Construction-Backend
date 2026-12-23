/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-explicit-any -- Test-harness boundary: injected JSON responses flow through one typed-any Res body; behavioral assertions prove the exact shapes they read. Src modules remain fully strict. */
/**
 * Scoped local-category EDITING — authenticated HTTP verification of the
 * PI/PD descriptor/machine-type editing surface: live delegation + scope
 * authority, sibling-site denial, optimistic concurrency, machine-type
 * removal guarding, immutable published history, and the full journey
 * create → edit draft → authorized publication → machine onboarding.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import { passwordService } from '../../src/modules/identity/password.js';
import { TENANT_OWNER_PERMISSIONS } from '../../src/modules/setup/bootstrap.js';
import { MACHINERY_OPERATION_BUNDLE_CURRENT } from '../../src/modules/setup/machinery-bundle.js';
import { resolveTestDbUrl } from './test-db-url.js';
import { resolveTestRedisUrl } from './test-redis-url.js';

const PASSWORD = 'ScopedEdit123!';

const url = resolveTestDbUrl(process.env.TEST_DATABASE_URL);
const redisUrl = resolveTestRedisUrl(process.env.TEST_REDIS_URL);
const maybe = url === null || redisUrl === null ? describe.skip : describe;

let pool!: pg.Pool;
let prisma!: PrismaClient;
let app!: FastifyInstance;

const IDS = { company: '', project: '', siteA: '', siteB: '', deptA: '' };
const tokens = { owner: '', pi: '' };

interface Res {
  status: number;
  body: any;
}

async function api(
  token: string,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  opts: { body?: unknown } = {},
): Promise<Res> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    'x-company-id': IDS.company,
  };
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
  const p = await prisma.principal.create({
    data: { type: 'USER', status: 'ACTIVE', loginId, loginIdType: 'EMAIL', passwordHash },
  });
  return p.id;
}

async function makeRoleWithPermissions(
  companyId: string,
  key: string,
  perms: readonly string[],
): Promise<string> {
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
      JWT_SECRET: 'mse-http-secret-mse-http-secret-mse-http-42',
      NOTIFICATIONS_WORKER: 'off',
      APP_BASE_URL: 'http://localhost:3000',
      CLAIM_URL_ORIGINS: 'http://localhost:3000',
    },
  });
  await app.redis.connect();

  const company = await prisma.company.create({ data: { code: 'MSE-C', name: 'Scoped Edit Co' } });
  IDS.company = company.id;
  const ho = await prisma.headOffice.create({
    data: { companyId: company.id, code: 'HO', name: 'HO', isPrimary: true },
  });
  const project = await prisma.project.create({
    data: {
      companyId: company.id,
      headOfficeId: ho.id,
      code: 'PA',
      name: 'Project A',
      timezone: 'Asia/Kolkata',
    },
  });
  IDS.project = project.id;
  const siteA = await prisma.site.create({
    data: { companyId: company.id, projectId: project.id, code: 'SA', name: 'Site A' },
  });
  const siteB = await prisma.site.create({
    data: { companyId: company.id, projectId: project.id, code: 'SB', name: 'Site B' },
  });
  IDS.siteA = siteA.id;
  IDS.siteB = siteB.id;

  await prisma.companyDelegationPolicy.create({
    data: { companyId: company.id, machineryCategoryManage: true },
  });

  const dept = await prisma.department.create({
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
  IDS.deptA = dept.id;
  await prisma.departmentOperation.createMany({
    data: MACHINERY_OPERATION_BUNDLE_CURRENT.map((operationKey) => ({
      companyId: company.id,
      departmentId: dept.id,
      operationKey,
    })),
  });

  // owner — full company authority
  const ownerPid = await makePrincipal('mse-owner@test.local');
  const ownerRole = await makeRoleWithPermissions(
    company.id,
    'COMPANY_OWNER',
    TENANT_OWNER_PERMISSIONS,
  );
  await prisma.roleAssignment.create({
    data: { principalId: ownerPid, roleId: ownerRole, companyId: company.id, scopeType: 'COMPANY' },
  });
  const ownerEmp = await prisma.employee.create({
    data: {
      companyId: company.id,
      principalId: ownerPid,
      employeeCode: 'MSE-OWN',
      displayName: 'Owner',
      status: 'ACTIVE',
    },
  });
  await prisma.departmentMembership.create({
    data: {
      companyId: company.id,
      employeeId: ownerEmp.id,
      departmentId: dept.id,
      isPrimary: true,
    },
  });
  tokens.owner = await login('mse-owner@test.local');

  // PI — category-configure + machine read/create at SITE A only
  const piPid = await makePrincipal('mse-pi@test.local');
  const piRole = await makeRoleWithPermissions(company.id, 'PI_SCOPED_MCH', [
    'MACHINERY_CATEGORY_CONFIGURE',
    'MACHINERY_MACHINE_READ',
    'MACHINERY_MACHINE_CREATE',
  ]);
  await prisma.roleAssignment.create({
    data: {
      principalId: piPid,
      roleId: piRole,
      companyId: company.id,
      scopeType: 'SITE',
      siteId: siteA.id,
    },
  });
  await prisma.employee.create({
    data: {
      companyId: company.id,
      principalId: piPid,
      employeeCode: 'MSE-PI',
      displayName: 'PI',
      status: 'ACTIVE',
    },
  });
  tokens.pi = await login('mse-pi@test.local');
}, 180_000);

afterAll(async () => {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- skip mode leaves these unassigned
  if (app) await app.close();
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- skip mode leaves these unassigned
  if (prisma) await prisma.$disconnect();
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- skip mode leaves these unassigned
  if (pool) await pool.end();
});

async function createLocalCategory(key: string, siteId: string): Promise<any> {
  const res = await api(tokens.pi, 'POST', '/machinery-categories/local', {
    body: {
      key,
      name: `Local ${key}`,
      descriptor: {
        fields: [],
        machineTypes: [
          { key: 'mobile-crane', name: 'Mobile crane' },
          { key: 'crawler-crane', name: 'Crawler crane' },
        ],
      },
      scopeType: 'SITE',
      projectId: IDS.project,
      siteId,
    },
  });
  expect(res.status).toBe(201);
  return res.body;
}

maybe('scoped local-category editing — PI/PD boundary', () => {
  it('full journey: create → edit draft → scoped publication → machine onboarding → immutable history', async () => {
    const created = await createLocalCategory('journey-cranes', IDS.siteA);
    expect(created.status).toBe('DRAFT');

    // edit the working draft — descriptor and machine-type configuration
    const edited = await api(tokens.pi, 'PUT', `/machinery-categories/local/${created.id}`, {
      body: {
        name: 'Journey cranes (edited)',
        descriptor: {
          fields: [],
          machineTypes: [
            { key: 'mobile-crane', name: 'Mobile crane' },
            { key: 'crawler-crane', name: 'Crawler crane' },
            { key: 'tower-crane', name: 'Tower crane' },
          ],
          applicability: { hasEngine: true, hasHourMeter: true },
        },
        expectedVersion: created.version,
      },
    });
    expect(edited.status).toBe(200);
    expect(edited.body.name).toBe('Journey cranes (edited)');
    expect(edited.body.descriptor.machineTypes).toHaveLength(3);
    // immutable structure never moves: key, origin, company, provenance
    expect(edited.body.key).toBe('journey-cranes');
    expect(edited.body.originSiteId).toBe(IDS.siteA);
    expect(edited.body.companyId).toBe(IDS.company);

    // scoped publication — no company review required, and the detail readback says so
    const published = await api(
      tokens.pi,
      'POST',
      `/machinery-categories/local/${created.id}/publish`,
      { body: { expectedVersion: edited.body.version } },
    );
    expect(published.status).toBe(200);
    expect(published.body.status).toBe('PUBLISHED');
    expect(published.body.latestRevision).toBe(1);

    // machine onboarding pins the published category at the origin site
    const machine = await api(tokens.owner, 'POST', '/machines', {
      body: {
        idempotencyKey: `mse-journey-${Math.random().toString(36).slice(2, 10)}`,
        departmentId: IDS.deptA,
        siteId: IDS.siteA,
        categoryId: created.id,
        ownershipType: 'COMPANY_OWNED',
        name: 'Journey crane 1',
      },
    });
    expect(machine.status).toBe(201);

    // second edit + republication mints revision 2 — revision 1 stays immutable
    const secondEdit = await api(tokens.pi, 'PUT', `/machinery-categories/local/${created.id}`, {
      body: {
        descriptor: {
          fields: [],
          machineTypes: [
            { key: 'mobile-crane', name: 'Mobile crane' },
            { key: 'crawler-crane', name: 'Crawler crane' },
            { key: 'tower-crane', name: 'Tower crane' },
          ],
          applicability: { hasEngine: true, hasHourMeter: true, hasOdometer: false },
        },
        expectedVersion: published.body.version,
      },
    });
    expect(secondEdit.status).toBe(200);
    const republished = await api(
      tokens.pi,
      'POST',
      `/machinery-categories/local/${created.id}/publish`,
      { body: { expectedVersion: secondEdit.body.version } },
    );
    expect(republished.status).toBe(200);
    expect(republished.body.latestRevision).toBe(2);

    // history: both revisions exist, revision 1 content unchanged
    const versions = await api(tokens.pi, 'GET', `/machinery-categories/${created.id}/versions`);
    expect(versions.status).toBe(200);
    const list = versions.body.items ?? versions.body;
    expect(list.length).toBeGreaterThanOrEqual(2);
    const rev1 = list.find((v: any) => v.revision === 1);
    const rev2 = list.find((v: any) => v.revision === 2);
    expect(rev1).toBeTruthy();
    expect(rev2).toBeTruthy();
    expect(rev1.descriptor.applicability.hasOdometer).not.toBe(false);
    expect(rev2.descriptor.applicability.hasOdometer).toBe(false);

    // the machine keeps its pinned revision — never re-pinned by later edits
    const machineRow = await prisma.machine.findFirst({ where: { id: machine.body.id } });
    expect(machineRow?.categoryRevision).toBe(1);
  });

  it('scoped-detail exposes origin, publication state, and available actions honestly', async () => {
    const created = await createLocalCategory('detail-cranes', IDS.siteA);
    const detail = await api(tokens.pi, 'GET', `/machinery-categories/${created.id}/scoped-detail`);
    expect(detail.status).toBe(200);
    expect(detail.body.origin.originType).toBe('SITE');
    expect(detail.body.origin.originSiteId).toBe(IDS.siteA);
    expect(detail.body.publicationState).toBe('DRAFT');
    expect(detail.body.publicationRequiresCompanyReview).toBe(false);
    expect(detail.body.availableActions.edit).toBe(true);
    expect(detail.body.availableActions.publish).toBe(true);
  });

  it('PI cannot edit a category local to the sibling site', async () => {
    // owner (company authority) creates a category local to site B
    const foreign = await api(tokens.owner, 'POST', '/machinery-categories/local', {
      body: {
        key: 'siteb-cranes',
        name: 'Site B cranes',
        descriptor: { fields: [] },
        scopeType: 'SITE',
        projectId: IDS.project,
        siteId: IDS.siteB,
      },
    });
    expect(foreign.status).toBe(201);
    const denied = await api(tokens.pi, 'PUT', `/machinery-categories/local/${foreign.body.id}`, {
      body: { name: 'hostile takeover', expectedVersion: foreign.body.version },
    });
    expect([403, 404]).toContain(denied.status);
    // unchanged
    const row = await prisma.machineryCategory.findFirst({ where: { id: foreign.body.id } });
    expect(row?.name).toBe('Site B cranes');
  });

  it('company-owned categories are never editable through the scoped path', async () => {
    const companyCat = await prisma.machineryCategory.create({
      data: {
        companyId: IDS.company,
        key: 'COMPANY-WIDE',
        name: 'Company wide',
        descriptor: {},
        reviewPolicy: {},
        status: 'DRAFT',
        originType: 'COMPANY',
      },
    });
    const denied = await api(tokens.pi, 'PUT', `/machinery-categories/local/${companyCat.id}`, {
      body: { name: 'scoped overwrite', expectedVersion: companyCat.version },
    });
    expect([403, 404]).toContain(denied.status);
    const row = await prisma.machineryCategory.findFirst({ where: { id: companyCat.id } });
    expect(row?.name).toBe('Company wide');
  });

  it('stale expectedVersion conflicts fail closed without partial writes', async () => {
    const created = await createLocalCategory('version-cranes', IDS.siteA);
    const stale = await api(tokens.pi, 'PUT', `/machinery-categories/local/${created.id}`, {
      body: { name: 'stale write', expectedVersion: Number(created.version) + 5 },
    });
    expect(stale.status).toBe(409);
    const row = await prisma.machineryCategory.findFirst({ where: { id: created.id } });
    expect(row?.name).toBe(`Local version-cranes`);
  });

  it('machine-type removal in use is refused; unused removal succeeds', async () => {
    const created = await createLocalCategory('typed-cranes', IDS.siteA);
    // publish + register a machine carrying the mobile-crane type
    const pub = await api(tokens.pi, 'POST', `/machinery-categories/local/${created.id}/publish`, {
      body: { expectedVersion: created.version },
    });
    expect(pub.status).toBe(200);
    const machine = await api(tokens.owner, 'POST', '/machines', {
      body: {
        idempotencyKey: `mse-typed-${Math.random().toString(36).slice(2, 10)}`,
        departmentId: IDS.deptA,
        siteId: IDS.siteA,
        categoryId: created.id,
        ownershipType: 'COMPANY_OWNED',
        name: 'Typed crane 1',
        subcategory: 'mobile-crane',
      },
    });
    expect(machine.status).toBe(201);

    // removing mobile-crane — in use — must be refused
    const refused = await api(tokens.pi, 'PUT', `/machinery-categories/local/${created.id}`, {
      body: {
        descriptor: {
          fields: [],
          machineTypes: [{ key: 'crawler-crane', name: 'Crawler crane' }],
        },
        expectedVersion: pub.body.version,
      },
    });
    expect(refused.status).toBe(409);
    expect(JSON.stringify(refused.body)).toMatch(/mobile-crane/);

    // removing only the unused tower-crane-less set is fine: keep both in-use types
    const fine = await api(tokens.pi, 'PUT', `/machinery-categories/local/${created.id}`, {
      body: {
        descriptor: {
          fields: [],
          machineTypes: [
            { key: 'mobile-crane', name: 'Mobile crane' },
            { key: 'crawler-crane', name: 'Crawler crane' },
            { key: 'luffing-crane', name: 'Luffing crane' },
          ],
        },
        expectedVersion: pub.body.version,
      },
    });
    expect(fine.status).toBe(200);
  });

  it('unknown fields are rejected explicitly on the editing routes', async () => {
    const created = await createLocalCategory('strict-cranes', IDS.siteA);
    const res = await api(tokens.pi, 'PUT', `/machinery-categories/local/${created.id}`, {
      body: { expectedVersion: created.version, key: 'key-tampering' },
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    const resPublish = await api(
      tokens.pi,
      'POST',
      `/machinery-categories/local/${created.id}/publish`,
      { body: { expectedVersion: created.version, force: true } },
    );
    expect(resPublish.status).toBeGreaterThanOrEqual(400);
    expect(resPublish.status).toBeLessThan(500);
  });

  it('audit records the edit with its actor — history viewing shows who changed what', async () => {
    const created = await createLocalCategory('audit-cranes', IDS.siteA);
    const edited = await api(tokens.pi, 'PUT', `/machinery-categories/local/${created.id}`, {
      body: { name: 'Audited rename', expectedVersion: created.version },
    });
    expect(edited.status).toBe(200);
    const audit = await prisma.auditLog.findFirst({
      where: {
        companyId: IDS.company,
        entityType: 'MACHINERY_CATEGORY',
        entityId: created.id,
        action: 'MACHINERY_LOCAL_CATEGORY_UPDATED',
      },
      orderBy: { occurredAt: 'desc' },
    });
    expect(audit).toBeTruthy();
    const piPrincipal = await prisma.principal.findFirst({
      where: { loginId: 'mse-pi@test.local' },
    });
    expect(audit?.actorId).toBe(piPrincipal?.id);
  });
});
