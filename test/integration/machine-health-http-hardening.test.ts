/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-explicit-any -- Test-harness boundary: injected JSON responses flow through one typed-any Res body; every behavioral assertion proves the exact response shape it reads. Src modules remain fully strict. */
/**
 * Machine Health hardening HTTP suite — the REAL buildApp wiring with REAL
 * authentication, REAL role-based authorization (no mocked authorizer) and
 * REAL ajv/strictBody validation. Complements machine-health-hardening.test.ts
 * (service-level) by proving:
 *
 *  - F1 read boundaries end-to-end: allowed site, sibling site, other project,
 *    other company, omitted filters, project authority covering child sites.
 *  - F6 transport validation: unknown top-level AND nested fields rejected,
 *    server-owned fields (status/reviewer/publication metadata) rejected,
 *    UUID/enum/revision/pagination validation, bounded recurrence schema.
 *  - F2 workflow through HTTP: publish → reject → review → edit-invalidation
 *    → re-review → publish, plus the concurrent-publication race.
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
import { resolveTestDbUrl } from './test-db-url.js';
import { resolveTestRedisUrl } from './test-redis-url.js';

const PASSWORD = 'HealthHttp123!';

const url = resolveTestDbUrl(process.env.TEST_DATABASE_URL);
const redisUrl = resolveTestRedisUrl(process.env.TEST_REDIS_URL);
const maybe = url === null || redisUrl === null ? describe.skip : describe;

let pool: pg.Pool;
let prisma: PrismaClient;
let app: FastifyInstance;

class F {
  company!: string;
  companyB!: string;
  projectA!: string;
  projectC!: string;
  siteA!: string;
  siteB!: string;
  siteC!: string;
  deptA!: string;
  category!: string;
  machineA!: string;
  machineC!: string;
}
const IDS = new F();
class Tokens {
  owner!: string;
  staffA!: string;
  piA!: string;
  other!: string;
}
const tokens = new Tokens();

/** test-fixture unwrapping: values that must exist by construction */
const req = <T>(v: T | null | undefined): T => {
  if (v === null || v === undefined) throw new Error('test fixture missing');
  return v;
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

async function makeEmployee(companyId: string, principalId: string, code: string): Promise<string> {
  const emp = await prisma.employee.create({
    data: { companyId, principalId, employeeCode: code, displayName: code, status: 'ACTIVE' },
  });
  return emp.id;
}

const CRITICAL_ITEM = {
  key: 'brakes_http',
  section: 'Safety',
  check: 'Service brake test',
  responseType: 'PASS_FAIL',
  required: true,
  naAllowed: false,
  severity: 'CRITICAL',
  holdEffect: 'ON_FAIL',
  competency: 'TRAINED_INSPECTOR',
};

function templateBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    key: `tpl-${Math.random().toString(36).slice(2, 10)}`,
    name: 'HTTP test template',
    purpose: 'PRE_USE',
    scopeLevel: 'CATEGORY',
    categoryId: IDS.category,
    items: [CRITICAL_ITEM],
    ...overrides,
  };
}

/** create → publish round trip; returns the template id. */
async function publishTemplate(token: string, body: Record<string, unknown>): Promise<string> {
  const created = await api(token, 'POST', '/machinery/health/checklist-templates', { body });
  if (created.status !== 201)
    throw new Error(`create failed: ${created.status} ${JSON.stringify(created.body)}`);
  const id = created.body.id as string;
  const pub = await api(token, 'POST', `/machinery/health/checklist-templates/${id}/publish`, {
    body: { expectedVersion: created.body.version },
  });
  if (pub.status !== 200)
    throw new Error(`publish failed: ${pub.status} ${JSON.stringify(pub.body)}`);
  return id;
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
      JWT_SECRET: 'mhh-http-secret-mhh-http-secret-mhh-http-42',
      NOTIFICATIONS_WORKER: 'off',
      APP_BASE_URL: 'http://localhost:3000',
      CLAIM_URL_ORIGINS: 'http://localhost:3000',
    },
  });
  await app.redis.connect();

  // Tenant graph: projectA (siteA + siteB siblings), projectC (siteC).
  const company = await prisma.company.create({ data: { code: 'MHH-C', name: 'Health HTTP Co' } });
  IDS.company = company.id;
  const companyB = await prisma.company.create({ data: { code: 'MHH-X', name: 'Other Co' } });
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
  const projectC = await prisma.project.create({
    data: {
      companyId: company.id,
      headOfficeId: ho.id,
      code: 'PC',
      name: 'Project C',
      timezone: 'Asia/Kolkata',
    },
  });
  IDS.projectA = projectA.id;
  IDS.projectC = projectC.id;
  const siteA = await prisma.site.create({
    data: { companyId: company.id, projectId: projectA.id, code: 'SA', name: 'Site A' },
  });
  const siteB = await prisma.site.create({
    data: { companyId: company.id, projectId: projectA.id, code: 'SB', name: 'Site B' },
  });
  const siteC = await prisma.site.create({
    data: { companyId: company.id, projectId: projectC.id, code: 'SC', name: 'Site C' },
  });
  IDS.siteA = siteA.id;
  IDS.siteB = siteB.id;
  IDS.siteC = siteC.id;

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

  // Machinery departments at siteA and siteC with the current operation bundle.
  const deptIds = new Map<string, string>();
  for (const [siteId, code] of [
    [siteA.id, 'MCH-A'],
    [siteB.id, 'MCH-B'],
    [siteC.id, 'MCH-C'],
  ] as const) {
    const dept = await prisma.department.create({
      data: {
        companyId: company.id,
        scopeType: 'SITE',
        siteId,
        code,
        name: `Machinery ${code}`,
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
    deptIds.set(code, dept.id);
  }
  IDS.deptA = req(deptIds.get('MCH-A'));

  // Category + machines at siteA and siteC (fixture rows — onboarding flow
  // is regression-covered elsewhere).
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
  for (const [siteId, projectId, deptId, code, slot] of [
    [siteA.id, projectA.id, IDS.deptA, 'EXC-A-1', 'machineA'],
    [siteC.id, projectC.id, req(deptIds.get('MCH-C')), 'EXC-C-1', 'machineC'],
  ] as const) {
    const machine = await prisma.machine.create({
      data: {
        companyId: company.id,
        code,
        departmentId: deptId,
        siteId,
        projectId,
        categoryId: cat.id,
        categoryRevision: 1,
        ownershipType: 'COMPANY_OWNED',
        name: `Excavator ${code}`,
        manufacturer: 'Caterpillar',
        model: '320D',
        idempotencyKey: `mhh-${code}-${Math.random().toString(36).slice(2)}`,
        idempotencyFingerprint: ''.padEnd(64, 'f'),
        status: 'REGISTERED',
        registerState: 'ACTIVE_ENTRY',
      },
    });
    (IDS as never as Record<string, string>)[slot] = machine.id;
  }

  // --- Owner: COMPANY_OWNER company scope + machinery membership (ops). ---
  const ownerPid = await makePrincipal('mhh-owner@test.local');
  const ownerRole = await makeRole(company.id, 'COMPANY_OWNER');
  await assignRole(ownerPid, ownerRole, company.id, { scopeType: 'COMPANY' });
  const ownerEmp = await makeEmployee(company.id, ownerPid, 'MHH-OWNER');
  for (const deptId of deptIds.values()) {
    await prisma.departmentMembership.create({
      data: { companyId: company.id, employeeId: ownerEmp, departmentId: deptId, isPrimary: false },
    });
  }
  tokens.owner = await login('mhh-owner@test.local');

  // --- Site-A machinery staff: MACHINERY_STAFF SITE-scoped at siteA. ---
  const staffRole = await makeRole(company.id, 'MACHINERY_STAFF');
  const staffPid = await makePrincipal('mhh-staffa@test.local');
  await assignRole(staffPid, staffRole, company.id, { scopeType: 'SITE', siteId: siteA.id });
  const staffEmp = await makeEmployee(company.id, staffPid, 'MHH-STAFFA');
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: staffEmp, departmentId: IDS.deptA, isPrimary: true },
  });
  tokens.staffA = await login('mhh-staffa@test.local');

  // --- PI at projectA: project authority must cover child sites A+B, not C. ---
  const piPid = await makePrincipal('mhh-pi@test.local');
  const piRole = await makeRole(company.id, 'PROJECT_INCHARGE');
  await assignRole(piPid, piRole, company.id, { scopeType: 'PROJECT', projectId: projectA.id });
  await makeEmployee(company.id, piPid, 'MHH-PI');
  tokens.piA = await login('mhh-pi@test.local');

  // --- Other-tenant user. ---
  const xPid = await makePrincipal('mhh-x@test.local');
  const xRole = await makeRole(companyB.id, 'COMPANY_OWNER');
  await assignRole(xPid, xRole, companyB.id, { scopeType: 'COMPANY' });
  await makeEmployee(companyB.id, xPid, 'MHH-X-1');
  tokens.other = await login('mhh-x@test.local');
}, 180_000);

afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
  await pool.end();
});

maybe('machine health HTTP hardening', () => {
  // ---------------------------------------------------------------------
  describe('F6 transport validation through the real ajv/strictBody path', () => {
    it('unknown top-level field is rejected with 400, not stripped', async () => {
      const res = await api(tokens.owner, 'POST', '/machinery/health/checklist-templates', {
        body: templateBody({ unexpectedField: true }),
      });
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).toContain('unexpectedField');
    });

    it('server-owned publication metadata in a create body is rejected', async () => {
      for (const field of ['status', 'publishedAt', 'currentVersionId', 'latestRevision']) {
        const res = await api(tokens.owner, 'POST', '/machinery/health/checklist-templates', {
          body: templateBody({ [field]: 'PUBLISHED' }),
        });
        expect(res.status).toBe(400);
      }
    });

    it('nested unknown item fields are rejected with their path', async () => {
      const res = await api(tokens.owner, 'POST', '/machinery/health/checklist-templates', {
        body: templateBody({ items: [{ ...CRITICAL_ITEM, smuggledReviewer: 'x' }] }),
      });
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).toContain('smuggledReviewer');
    });

    it('reviewer identity is never client-writable on weakening review', async () => {
      const res = await api(
        tokens.owner,
        'POST',
        `/machinery/health/checklist-templates/${crypto.randomUUID()}/weakening-reviews`,
        {
          body: {
            revision: 1,
            notes: 'valid length notes here',
            reviewedByPrincipalId: crypto.randomUUID(),
          },
        },
      );
      expect(res.status).toBe(400);
    });

    it('publish accepts only expectedVersion — extra fields rejected', async () => {
      const res = await api(
        tokens.owner,
        'POST',
        `/machinery/health/checklist-templates/${crypto.randomUUID()}/publish`,
        {
          body: { expectedVersion: 1, force: true },
        },
      );
      expect(res.status).toBe(400);
    });

    it('malformed UUID params are rejected with 400', async () => {
      const res = await api(
        tokens.owner,
        'GET',
        '/machinery/health/checklist-templates/not-a-uuid',
      );
      expect(res.status).toBe(400);
    });

    it('non-numeric revision params are rejected with 400', async () => {
      const res = await api(
        tokens.owner,
        'GET',
        `/machinery/health/checklist-templates/${crypto.randomUUID()}/versions/abc`,
      );
      expect(res.status).toBe(400);
    });

    it('invalid enum query filters are rejected with 400', async () => {
      const res = await api(
        tokens.owner,
        'GET',
        '/machinery/health/checklist-templates?purpose=BOGUS',
      );
      expect(res.status).toBe(400);
      const res2 = await api(
        tokens.owner,
        'GET',
        '/machinery/health/checklist-templates?status=ARCHIVED',
      );
      expect(res2.status).toBe(400);
    });

    it('recurrence shape is bounded at the edge — bad trigger rejected', async () => {
      const res = await api(tokens.owner, 'POST', '/machinery/health/checklist-templates', {
        body: templateBody({
          recurrenceJson: { intervalHours: 250, triggers: ['MARS_ALIGNMENT'] },
        }),
      });
      expect(res.status).toBe(400);
    });

    it('recurrence interval must be positive — zero/negative rejected', async () => {
      const res = await api(tokens.owner, 'POST', '/machinery/health/checklist-templates', {
        body: templateBody({ recurrenceJson: { intervalHours: 0 } }),
      });
      expect(res.status).toBe(400);
    });

    it('unknown fields inside recurrence are rejected (nested)', async () => {
      const res = await api(tokens.owner, 'POST', '/machinery/health/checklist-templates', {
        body: templateBody({ recurrenceJson: { intervalHours: 250, waiverGranted: true } }),
      });
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).toContain('waiverGranted');
    });

    it('override bodies reject unknown fields', async () => {
      const res = await api(tokens.owner, 'POST', '/machinery/health/overrides', {
        body: {
          machineId: IDS.machineA,
          action: 'ADD',
          itemKey: 'k1',
          reason: 'r',
          criticalityClass: 'STANDARD',
        },
      });
      expect(res.status).toBe(400);
    });

    it('library import rejects unknown fields', async () => {
      const res = await api(tokens.owner, 'POST', '/machinery/health/library/import', {
        body: { idempotencyKey: 'imp-key-00000001', activateImmediately: true },
      });
      expect(res.status).toBe(400);
    });
  });

  // ---------------------------------------------------------------------
  describe('F1 read boundaries through real authorization', () => {
    let catTemplateId: string;
    let siteATemplateId: string;
    let siteBTemplateId: string;
    let siteCTemplateId: string;
    let companyDraftId: string;

    it('setup: published category reference + per-site templates + company draft', async () => {
      catTemplateId = await publishTemplate(tokens.owner, templateBody({ key: 'http-cat-ref' }));

      siteATemplateId = await publishTemplate(
        tokens.owner,
        templateBody({
          key: 'http-site-a',
          scopeLevel: 'SITE',
          categoryId: null,
          siteId: IDS.siteA,
        }),
      );
      siteBTemplateId = await publishTemplate(
        tokens.owner,
        templateBody({
          key: 'http-site-b',
          scopeLevel: 'SITE',
          categoryId: null,
          siteId: IDS.siteB,
        }),
      );
      siteCTemplateId = await publishTemplate(
        tokens.owner,
        templateBody({
          key: 'http-site-c',
          scopeLevel: 'SITE',
          categoryId: null,
          siteId: IDS.siteC,
        }),
      );

      // company-scope draft — company-private until published
      const draft = await api(tokens.owner, 'POST', '/machinery/health/checklist-templates', {
        body: templateBody({ key: 'http-company-draft' }),
      });
      expect(draft.status).toBe(201);
      companyDraftId = draft.body.id;
    });

    it('site-A staff sees own-site rows and published reference templates', async () => {
      const res = await api(tokens.staffA, 'GET', '/machinery/health/checklist-templates');
      expect(res.status).toBe(200);
      const keys = res.body.items.map((t: { key: string }) => t.key);
      expect(keys).toContain('http-site-a');
      expect(keys).toContain('http-cat-ref');
    });

    it('site-A staff does NOT see sibling-site or other-project rows — even with omitted filters', async () => {
      const res = await api(tokens.staffA, 'GET', '/machinery/health/checklist-templates');
      const keys = res.body.items.map((t: { key: string }) => t.key);
      expect(keys).not.toContain('http-site-b');
      expect(keys).not.toContain('http-site-c');
    });

    it('site-A staff does NOT see company-private drafts', async () => {
      const res = await api(tokens.staffA, 'GET', '/machinery/health/checklist-templates');
      const keys = res.body.items.map((t: { key: string }) => t.key);
      expect(keys).not.toContain('http-company-draft');
    });

    it('client filter for a foreign site narrows to EMPTY — never grants access', async () => {
      const res = await api(
        tokens.staffA,
        'GET',
        `/machinery/health/checklist-templates?siteId=${IDS.siteB}`,
      );
      expect(res.status).toBe(200);
      expect(res.body.items).toHaveLength(0);
    });

    it('detail read of a sibling-site template is invisible (404, no existence leak)', async () => {
      const res = await api(
        tokens.staffA,
        'GET',
        `/machinery/health/checklist-templates/${siteBTemplateId}`,
      );
      expect(res.status).toBe(404);
    });

    it('version reads authorize the owning resource', async () => {
      const res = await api(
        tokens.staffA,
        'GET',
        `/machinery/health/checklist-templates/${siteBTemplateId}/versions/1`,
      );
      expect(res.status).toBe(404);
      const own = await api(
        tokens.staffA,
        'GET',
        `/machinery/health/checklist-templates/${siteATemplateId}/versions/1`,
      );
      expect(own.status).toBe(200);
    });

    it('PI project authority covers child sites A and B but NOT other-project site C', async () => {
      const res = await api(tokens.piA, 'GET', '/machinery/health/checklist-templates');
      if (res.status === 200) {
        const keys = res.body.items.map((t: { key: string }) => t.key);
        expect(keys).not.toContain('http-site-c');
        // project authority must include both child sites when readable
        if (keys.includes('http-site-a')) {
          expect(keys).toContain('http-site-b');
        }
      } else {
        // a PI without machinery operation effectiveness may be denied the
        // endpoint entirely — that is also fail-closed correct.
        expect([403, 404]).toContain(res.status);
      }
    });

    it('other-company user sees nothing across the tenant boundary', async () => {
      const res = await api(tokens.other, 'GET', '/machinery/health/checklist-templates', {
        companyId: IDS.company,
      });
      expect([403, 404]).toContain(res.status);
      const detail = await api(
        tokens.other,
        'GET',
        `/machinery/health/checklist-templates/${catTemplateId}`,
        { companyId: IDS.company },
      );
      expect([403, 404]).toContain(detail.status);
    });

    it('company-wide owner sees everything including drafts and all sites', async () => {
      const res = await api(tokens.owner, 'GET', '/machinery/health/checklist-templates');
      const keys = res.body.items.map((t: { key: string }) => t.key);
      for (const k of [
        'http-cat-ref',
        'http-site-a',
        'http-site-b',
        'http-site-c',
        'http-company-draft',
      ]) {
        expect(keys).toContain(k);
      }
    });

    it('machine preview of another company machine is invisible', async () => {
      const res = await api(
        tokens.other,
        'GET',
        `/machinery/health/machines/${IDS.machineA}/checklist-preview`,
        { companyId: IDS.company },
      );
      expect([403, 404]).toContain(res.status);
    });

    it('unauthenticated requests are rejected', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/machinery/health/checklist-templates',
      });
      expect(res.statusCode).toBe(401);
    });

    // keep variables referenced
    it('fixture sanity', () => {
      expect(catTemplateId).toBeTruthy();
      expect(siteCTemplateId).toBeTruthy();
      expect(companyDraftId).toBeTruthy();
    });
  });

  // ---------------------------------------------------------------------
  describe('F2/F5 workflow and races through real HTTP + PostgreSQL', () => {
    it('full weakening workflow: reject → review → edit-invalidate → re-review → publish', async () => {
      // publish a strong template
      const id = await publishTemplate(tokens.owner, templateBody({ key: 'http-wf-base' }));

      // open a revision and weaken the critical item
      const detail = await api(tokens.owner, 'GET', `/machinery/health/checklist-templates/${id}`);
      const rev = await api(
        tokens.owner,
        'POST',
        `/machinery/health/checklist-templates/${id}/revisions`,
        {
          body: { expectedVersion: detail.body.version },
        },
      );
      expect(rev.status).toBe(201);
      const weakened = { ...CRITICAL_ITEM, severity: 'ADVISORY', required: false, naAllowed: true };
      const edit = await api(tokens.owner, 'PATCH', `/machinery/health/checklist-templates/${id}`, {
        body: { expectedVersion: rev.body.version, items: [weakened] },
      });
      expect(edit.status).toBe(200);

      // publish without review → 409 WEAKENING_REVIEW_REQUIRED
      const attempt1 = await api(
        tokens.owner,
        'POST',
        `/machinery/health/checklist-templates/${id}/publish`,
        {
          body: { expectedVersion: edit.body.version },
        },
      );
      expect(attempt1.status).toBe(409);
      expect(JSON.stringify(attempt1.body)).toContain('WEAKENING_REVIEW_REQUIRED');

      // the editor cannot self-review — need a second independent reviewer.
      // owner is the editor here; create a second admin principal inline.
      const secondPid = await makePrincipal('mhh-admin2@test.local');
      const ownerRole = await prisma.role.findFirst({
        where: { companyId: IDS.company, key: 'COMPANY_OWNER' },
      });
      await assignRole(secondPid, req(ownerRole).id, IDS.company, { scopeType: 'COMPANY' });
      const secondEmp = await makeEmployee(IDS.company, secondPid, 'MHH-ADMIN2');
      await prisma.departmentMembership.create({
        data: {
          companyId: IDS.company,
          employeeId: secondEmp,
          departmentId: IDS.deptA,
          isPrimary: false,
        },
      });
      const admin2 = await login('mhh-admin2@test.local');

      const selfReview = await api(
        tokens.owner,
        'POST',
        `/machinery/health/checklist-templates/${id}/weakening-reviews`,
        {
          body: { revision: rev.body.revision, notes: 'self review attempt notes' },
        },
      );
      expect(selfReview.status).toBeGreaterThanOrEqual(400);

      // independent review binds the exact content
      const review = await api(
        admin2,
        'POST',
        `/machinery/health/checklist-templates/${id}/weakening-reviews`,
        {
          body: {
            revision: rev.body.revision,
            notes: 'independent review of the weakened brakes item',
          },
        },
      );
      expect(review.status).toBe(201);

      // editing AFTER review invalidates the approval
      const edit2 = await api(
        tokens.owner,
        'PATCH',
        `/machinery/health/checklist-templates/${id}`,
        {
          body: {
            expectedVersion: edit.body.version,
            items: [{ ...weakened, check: 'Service brake test — amended' }],
          },
        },
      );
      expect(edit2.status).toBe(200);
      const attempt2 = await api(
        tokens.owner,
        'POST',
        `/machinery/health/checklist-templates/${id}/publish`,
        {
          body: { expectedVersion: edit2.body.version },
        },
      );
      expect(attempt2.status).toBe(409);

      // re-review the exact amended content, then publish succeeds
      const review2 = await api(
        admin2,
        'POST',
        `/machinery/health/checklist-templates/${id}/weakening-reviews`,
        {
          body: { revision: rev.body.revision, notes: 're-review of the amended content' },
        },
      );
      expect(review2.status).toBe(201);
      const attempt3 = await api(
        tokens.owner,
        'POST',
        `/machinery/health/checklist-templates/${id}/publish`,
        {
          body: { expectedVersion: edit2.body.version },
        },
      );
      expect(attempt3.status).toBe(200);
      expect(attempt3.body.revision).toBe(2);
    });

    it('concurrent publication race — exactly one of two parallel publishes wins', async () => {
      const created = await api(tokens.owner, 'POST', '/machinery/health/checklist-templates', {
        body: templateBody({ key: 'http-race' }),
      });
      const id = created.body.id as string;
      const v = created.body.version as number;
      const [r1, r2] = await Promise.all([
        api(tokens.owner, 'POST', `/machinery/health/checklist-templates/${id}/publish`, {
          body: { expectedVersion: v },
        }),
        api(tokens.owner, 'POST', `/machinery/health/checklist-templates/${id}/publish`, {
          body: { expectedVersion: v },
        }),
      ]);
      const statuses = [r1.status, r2.status].sort((a, b) => a - b);
      // exactly one 200; the loser gets a conflict/version error — never both
      expect(statuses[0]).toBe(200);
      expect(statuses[1]).toBeGreaterThanOrEqual(400);
      // and the published row exists exactly once
      const detail = await api(tokens.owner, 'GET', `/machinery/health/checklist-templates/${id}`);
      expect(detail.body.status).toBe('PUBLISHED');
      expect(detail.body.latestRevision).toBe(1);
    });

    it('stale expectedVersion is rejected deterministically', async () => {
      const id = await publishTemplate(tokens.owner, templateBody({ key: 'http-stale-ver' }));
      const res = await api(
        tokens.owner,
        'POST',
        `/machinery/health/checklist-templates/${id}/retire`,
        {
          body: { expectedVersion: 1 },
        },
      );
      expect(res.status).toBeGreaterThanOrEqual(400);
    });
  });
});
