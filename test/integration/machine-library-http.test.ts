/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-explicit-any -- Test-harness boundary: injected JSON responses flow through one typed-any Res body; behavioral assertions prove the exact shapes they read. Src modules remain fully strict. */
/**
 * Machine-library provisioning + scoped category management — authenticated
 * HTTP acceptance through the real buildApp wiring with real login JWTs.
 * Complements machine-library-provisioning.test.ts (service level) by proving
 * the route surface: permissions, validation, rejection of unknown fields,
 * delegation gating, and the scoped PI/PD journey end-to-end.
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

const PASSWORD = 'LibraryHttp123!';

const url = resolveTestDbUrl(process.env.TEST_DATABASE_URL);
const redisUrl = resolveTestRedisUrl(process.env.TEST_REDIS_URL);
const maybe = url === null || redisUrl === null ? describe.skip : describe;

let pool!: pg.Pool;
let prisma!: PrismaClient;
let app!: FastifyInstance;

const IDS = {
  company: '',
  project: '',
  siteA: '',
  siteB: '',
  category: '',
};
const tokens = { owner: '', pi: '', reader: '' };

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
  const parsed: unknown = res.json();
  return (parsed as { accessToken: string }).accessToken;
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
      JWT_SECRET: 'mlh-http-secret-mlh-http-secret-mlh-http-42',
      NOTIFICATIONS_WORKER: 'off',
      APP_BASE_URL: 'http://localhost:3000',
      CLAIM_URL_ORIGINS: 'http://localhost:3000',
    },
  });
  await app.redis.connect();

  const company = await prisma.company.create({ data: { code: 'MLH-C', name: 'Library HTTP Co' } });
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

  // delegation policy — category management switched ON
  await prisma.companyDelegationPolicy.create({
    data: { companyId: company.id, machineryCategoryManage: true },
  });

  // machinery department at site A with the operation bundle (import authority)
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
  await prisma.departmentOperation.createMany({
    data: MACHINERY_OPERATION_BUNDLE_CURRENT.map((operationKey) => ({
      companyId: company.id,
      departmentId: dept.id,
      operationKey,
    })),
  });

  // --- owner: full company permissions, member of the machinery department ---
  const ownerPid = await makePrincipal('mlh-owner@test.local');
  const ownerRole = await makeRoleWithPermissions(
    company.id,
    'COMPANY_OWNER',
    TENANT_OWNER_PERMISSIONS,
  );
  await prisma.roleAssignment.create({
    data: {
      principalId: ownerPid,
      roleId: ownerRole,
      companyId: company.id,
      scopeType: 'COMPANY',
    },
  });
  const ownerEmp = await prisma.employee.create({
    data: {
      companyId: company.id,
      principalId: ownerPid,
      employeeCode: 'MLH-OWN',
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
  tokens.owner = await login('mlh-owner@test.local');

  // --- PI: machinery category configure + machine read at SITE A only ---
  const piPid = await makePrincipal('mlh-pi@test.local');
  const piRole = await makeRoleWithPermissions(company.id, 'PI_SCOPED_MCH', [
    'MACHINERY_CATEGORY_CONFIGURE',
    'MACHINERY_MACHINE_READ',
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
      employeeCode: 'MLH-PI',
      displayName: 'PI',
      status: 'ACTIVE',
    },
  });
  tokens.pi = await login('mlh-pi@test.local');

  // --- plain reader: no machinery keys at all ---
  const readerPid = await makePrincipal('mlh-reader@test.local');
  const empRole = await makeRoleWithPermissions(company.id, 'EMPLOYEE', []);
  await prisma.roleAssignment.create({
    data: {
      principalId: readerPid,
      roleId: empRole,
      companyId: company.id,
      scopeType: 'COMPANY',
    },
  });
  await prisma.employee.create({
    data: {
      companyId: company.id,
      principalId: readerPid,
      employeeCode: 'MLH-RD',
      displayName: 'Reader',
      status: 'ACTIVE',
    },
  });
  tokens.reader = await login('mlh-reader@test.local');
}, 180_000);

afterAll(async () => {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- skip mode leaves these unassigned
  if (app) await app.close();
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- skip mode leaves these unassigned
  if (prisma) await prisma.$disconnect();
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- skip mode leaves these unassigned
  if (pool) await pool.end();
});

maybe('machine library provisioning HTTP surface', () => {
  it('reconcile through HTTP provisions the library and reports real counts', async () => {
    const res = await api(tokens.owner, 'POST', '/machinery/health/library/reconcile', {
      body: {},
    });
    expect(res.status).toBe(200);
    expect(res.body.libraryVersion).toBeTruthy();
    expect(res.body.categoriesCreated).toBeGreaterThan(0);
    expect(res.body.templatesCreated).toBeGreaterThan(0);

    const status = await api(tokens.owner, 'GET', '/machinery/health/library/provisioning-status');
    expect(status.status).toBe(200);
    expect(status.body.status).toBe('COMPLETED');

    // second reconcile is idempotent — zero new rows
    const again = await api(tokens.owner, 'POST', '/machinery/health/library/reconcile', {
      body: {},
    });
    expect(again.status).toBe(200);
    expect(again.body.categoriesCreated).toBe(0);
    expect(again.body.templatesCreated).toBe(0);
  });

  it('provisioning-status is forbidden for a reader with no machinery keys', async () => {
    const res = await api(tokens.reader, 'GET', '/machinery/health/library/provisioning-status');
    expect([401, 403]).toContain(res.status);
  });

  it('reconcile rejects unknown fields explicitly', async () => {
    const res = await api(tokens.owner, 'POST', '/machinery/health/library/reconcile', {
      body: { categoryKeys: ['EARTHMOVING'], bogusField: true },
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
  });

  it('PI creates a local category inside their site — scoped archive journey completes', async () => {
    const create = await api(tokens.pi, 'POST', '/machinery-categories/local', {
      body: {
        key: 'site-hoists',
        name: 'Site hoists',
        descriptor: { fields: [] },
        scopeType: 'SITE',
        projectId: IDS.project,
        siteId: IDS.siteA,
      },
    });
    expect(create.status).toBe(201);
    expect(create.body.originType).toBe('SITE');
    expect(create.body.originSiteId).toBe(IDS.siteA);
    expect(create.body.status).toBe('DRAFT');

    const archived = await api(
      tokens.pi,
      'POST',
      `/machinery-categories/${create.body.id}/archive-scoped`,
      {
        body: {
          expectedVersion: create.body.version,
          reason: 'Hoist scope demobilized on this site',
        },
      },
    );
    expect(archived.status).toBe(200);
    expect(archived.body.status).toBe('ARCHIVED');
  });

  it('PI can disable availability at their site but not at the sibling site', async () => {
    // owner finds a provisioned shared category
    const cats = await prisma.machineryCategory.findFirst({
      where: { companyId: IDS.company, libraryCategoryKey: 'EARTHMOVING' },
    });
    expect(cats).not.toBeNull();
    if (cats === null) throw new Error('missing provisioned category');
    IDS.category = cats.id;

    const disable = await api(
      tokens.pi,
      'PUT',
      `/machinery-categories/${IDS.category}/availability`,
      {
        body: {
          scopeType: 'SITE',
          projectId: IDS.project,
          siteId: IDS.siteA,
          state: 'DISABLED',
          reason: 'Earthmoving subcontractor demobilized from site A',
        },
      },
    );
    expect(disable.status).toBe(200);
    expect(disable.body.state).toBe('DISABLED');

    // effective resolution at site A shows the disable; site B is unaffected
    const effA = await api(
      tokens.owner,
      'GET',
      `/machinery-categories/${IDS.category}/effective-availability?projectId=${IDS.project}&siteId=${IDS.siteA}`,
    );
    expect(effA.body.available).toBe(false);
    expect(effA.body.basis).toBe('SITE_DISABLE');
    const effB = await api(
      tokens.owner,
      'GET',
      `/machinery-categories/${IDS.category}/effective-availability?projectId=${IDS.project}&siteId=${IDS.siteB}`,
    );
    expect(effB.body.available).toBe(true);
    expect(effB.body.basis).toBe('INHERITED_DEFAULT');

    // PI holds no permission at site B — the disable there is forbidden
    const outOfScope = await api(
      tokens.pi,
      'PUT',
      `/machinery-categories/${IDS.category}/availability`,
      {
        body: {
          scopeType: 'SITE',
          projectId: IDS.project,
          siteId: IDS.siteB,
          state: 'DISABLED',
          reason: 'Attempting to reach outside the authorized boundary',
        },
      },
    );
    expect(outOfScope.status).toBe(403);
  });

  it('availability rejects short reasons and unknown fields', async () => {
    const short = await api(
      tokens.owner,
      'PUT',
      `/machinery-categories/${IDS.category}/availability`,
      {
        body: {
          scopeType: 'SITE',
          siteId: IDS.siteA,
          state: 'DISABLED',
          reason: 'short',
        },
      },
    );
    expect(short.status).toBeGreaterThanOrEqual(400);
    expect(short.status).toBeLessThan(500);
    const bogus = await api(
      tokens.owner,
      'PUT',
      `/machinery-categories/${IDS.category}/availability`,
      {
        body: {
          scopeType: 'SITE',
          siteId: IDS.siteA,
          state: 'DISABLED',
          reason: 'a perfectly long enough reason string',
          unexpected: 'field',
        },
      },
    );
    expect(bogus.status).toBeGreaterThanOrEqual(400);
    expect(bogus.status).toBeLessThan(500);
  });

  it('library browse shows provisioned drafts — never published, never clearance', async () => {
    const lib = await api(tokens.owner, 'GET', '/machinery/health/library');
    expect(lib.status).toBe(200);
    const templates = await prisma.machineChecklistTemplate.findMany({
      where: { companyId: IDS.company, libraryKey: 'sarjan-starter' },
      select: { status: true },
    });
    expect(templates.length).toBeGreaterThan(0);
    expect(templates.every((t) => t.status === 'DRAFT')).toBe(true);
  });
});
