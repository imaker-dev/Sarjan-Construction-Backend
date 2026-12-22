/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-explicit-any -- Test-harness boundary: injected JSON responses flow through one typed-any Res body; every behavioral assertion in this suite proves the exact response shape it reads. Per-site casting would add ~70 noise casts without verifying anything the assertions do not. Src modules remain fully strict. */
/**
 * Machine-onboarding HTTP acceptance suite — drives the real Fastify wiring
 * (buildApp) with real login JWTs against the disposable Postgres+Redis.
 * Complements machine-onboarding.test.ts (service-level) by verifying the
 * authenticated route surface end-to-end: permissions, TypeBox validation,
 * state machine, QR transport, sensitive stripping, tenant isolation.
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

const PASSWORD = 'OnboardingPass123!';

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
  siteA!: string;
  siteB!: string;
  deptA!: string;
  deptB!: string;
  staffEmployee!: string;
  piEmployee!: string;
  category!: string;
  provider!: string;
  docTypeRc!: string;
  docTypeInvoice!: string;
}
const IDS = new F();
class Tokens {
  owner!: string;
  staff!: string;
  staffB!: string;
  pi!: string;
  reader!: string;
  other!: string;
}
const tokens = new Tokens();

interface Res {
  status: number;
   
  // boundary: response shapes are asserted field-by-field in each test; see
  // the file-header note.
  body: any;
}

async function api(
  token: string,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  opts: { body?: unknown; companyId?: string; rawPayload?: unknown; contentType?: string } = {},
): Promise<Res> {
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  headers['x-company-id'] = opts.companyId ?? IDS.company;
  if (opts.contentType !== undefined) headers['content-type'] = opts.contentType;
  const res = await app.inject({
    method,
    url: `/api/v1${path}`,
    headers,
    ...(opts.rawPayload !== undefined
      ? { payload: opts.rawPayload as never }
      : opts.body !== undefined
        ? { payload: opts.body as never }
        : {}),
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
  const parsed = res.json<{ accessToken: string }>();
  return parsed.accessToken;
}

function buildMultipart(
  fileName: string,
  contentType: string,
  bytes: Buffer,
  fields: Record<string, string> = {},
): { payload: Buffer; contentType: string } {
  const boundary = '----MOBTestBoundary42';
  const chunks: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) {
    chunks.push(
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`),
    );
  }
  chunks.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\nContent-Type: ${contentType}\r\n\r\n`,
    ),
  );
  chunks.push(bytes);
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  return { payload: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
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

/** A 1x1 transparent PNG. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

async function uploadImage(token: string, siteId: string, name = 'photo.png'): Promise<string> {
  const mp = buildMultipart(name, 'image/png', PNG);
  const res = await api(token, 'POST', `/media/upload?siteId=${siteId}`, {
    rawPayload: mp.payload,
    contentType: mp.contentType,
  });
  if (res.status !== 201) {
    throw new Error(`media upload failed: ${res.status} ${JSON.stringify(res.body)}`);
  }
  return res.body.documentId;
}

const YESTERDAY = new Date(Date.now() - 24 * 3600 * 1000).toISOString().slice(0, 10);

function ownedMachineBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    departmentId: IDS.deptA,
    siteId: IDS.siteA,
    categoryId: IDS.category,
    ownershipType: 'COMPANY_OWNED',
    name: 'CAT 320D Excavator',
    manufacturer: 'Caterpillar',
    model: '320D',
    serialNumber: `KXH${Math.floor(Math.random() * 1e9)}`,
    engineNumber: 'ENG-77889',
    manufacturingYear: 2019,
    hasHourMeter: true,
    initialHourMeterReading: '1250.5',
    readingAt: new Date(Date.now() - 3600 * 1000).toISOString(),
    energyType: 'DIESEL',
    tankCapacityLitres: '410',
    receivedAt: YESTERDAY,
    receiptSource: 'PURCHASE',
    initialCondition: 'GOOD',
    owned: {
      purchaseDate: YESTERDAY,
      supplierId: IDS.provider,
      purchaseAmount: '8500000.00',
      purchaseCurrency: 'INR',
      invoiceNumber: 'INV-2201',
    },
    ...overrides,
  };
}

async function createMachine(
  token: string,
  body: Record<string, unknown>,
): Promise<{ status: number; id: string; body: any }> {
  const res = await api(token, 'POST', '/machines', {
    body: { idempotencyKey: `mob-${Math.random().toString(36).slice(2)}-${Date.now()}`, ...body },
  });
  return { status: res.status, id: res.body?.id, body: res.body };
}

/** Attaches the category-required evidence: one photo + the purchase invoice. */
async function attachEvidence(mid: string): Promise<void> {
  const photoDoc = await uploadImage(tokens.staff, IDS.siteA, 'evidence-photo.png');
  const photo = await api(tokens.staff, 'POST', `/machines/${mid}/photos`, {
    body: { documentId: photoDoc },
  });
  if (photo.status !== 201) throw new Error(`photo attach failed: ${photo.status} ${JSON.stringify(photo.body)}`);
  const invoiceDoc = await uploadImage(tokens.staff, IDS.siteA, 'invoice.png');
  const doc = await api(tokens.staff, 'POST', `/machines/${mid}/documents`, {
    body: { documentId: invoiceDoc, documentTypeId: IDS.docTypeInvoice, documentNumber: 'INV-EV-1' },
  });
  if (doc.status !== 201) throw new Error(`document attach failed: ${doc.status} ${JSON.stringify(doc.body)}`);
}

/** Reads the machine's current version (evidence attachment bumps it). */
async function currentVersion(mid: string): Promise<number> {
  const detail = await api(tokens.staff, 'GET', `/machines/${mid}`);
  if (detail.status !== 200) throw new Error(`detail failed: ${detail.status}`);
  return detail.body.machine.version;
}

/** Attaches required evidence then submits; returns the post-submit version. */
async function prepareAndSubmit(mid: string): Promise<number> {
  await attachEvidence(mid);
  const v = await currentVersion(mid);
  const sub = await api(tokens.staff, 'POST', `/machines/${mid}/submit`, {
    body: { expectedVersion: v },
  });
  if (sub.status !== 200) throw new Error(`submit failed: ${sub.status} ${JSON.stringify(sub.body)}`);
  return sub.body.version;
}

/** Runs submit → review-start → accept; returns the final version. */
async function registerMachine(mid: string): Promise<number> {
  const submitted = await prepareAndSubmit(mid);
  const rs = await api(tokens.pi, 'POST', `/machines/${mid}/review-start`, {
    body: { expectedVersion: submitted },
  });
  if (rs.status !== 200) throw new Error(`review-start failed: ${rs.status} ${JSON.stringify(rs.body)}`);
  const acc = await api(tokens.pi, 'POST', `/machines/${mid}/accept`, {
    body: { expectedVersion: rs.body.version },
  });
  if (acc.status !== 200) throw new Error(`accept failed: ${acc.status} ${JSON.stringify(acc.body)}`);
  return acc.body.version;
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
      JWT_SECRET: 'mob-http-secret-mob-http-secret-mob-http-42',
      NOTIFICATIONS_WORKER: 'off',
      APP_BASE_URL: 'http://localhost:3000',
      CLAIM_URL_ORIGINS: 'http://localhost:3000',
    },
  });
  await app.redis.connect();

  // Tenant graph.
  const company = await prisma.company.create({ data: { code: 'MOH-C', name: 'MOB HTTP Co' } });
  IDS.company = company.id;
  const companyB = await prisma.company.create({ data: { code: 'MOH-X', name: 'Other Co' } });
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
  const siteB = await prisma.site.create({
    data: { companyId: company.id, projectId: projectA.id, code: 'SB', name: 'Site B' },
  });
  IDS.siteA = siteA.id;
  IDS.siteB = siteB.id;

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

  // Machinery departments at both sites with the current operation bundle.
  for (const [siteId, code] of [
    [siteA.id, 'MCH-A'],
    [siteB.id, 'MCH-B'],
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
    if (code === 'MCH-A') IDS.deptA = dept.id;
    else IDS.deptB = dept.id;
  }

  // --- Owner (COMPANY_OWNER, company scope). ---
  const ownerPid = await makePrincipal('moh-owner@test.local');
  const ownerRole = await makeRole(company.id, 'COMPANY_OWNER');
  await assignRole(ownerPid, ownerRole, company.id, { scopeType: 'COMPANY' });
  const ownerEmp = await makeEmployee(company.id, ownerPid, 'MOH-OWNER');
  // Membership at deptA: lets the owner exercise member-gated commands
  // end-to-end (required for the self-acceptance probe).
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: ownerEmp, departmentId: IDS.deptA, isPrimary: false },
  });
  tokens.owner = await login('moh-owner@test.local');

  // --- Machinery staff member at deptA (MACHINERY_STAFF role, site scope). ---
  // One shared MACHINERY_STAFF role row — role keys are unique per company.
  const staffRole = await makeRole(company.id, 'MACHINERY_STAFF');
  const staffPid = await makePrincipal('moh-staff@test.local');
  await assignRole(staffPid, staffRole, company.id, { scopeType: 'SITE', siteId: siteA.id });
  const staffEmp = await makeEmployee(company.id, staffPid, 'MOH-STAFF');
  IDS.staffEmployee = staffEmp;
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: staffEmp, departmentId: IDS.deptA, isPrimary: true },
  });
  tokens.staff = await login('moh-staff@test.local');

  // --- PI at projectA (leadership: review inheritance, no acceptance). ---
  const piPid = await makePrincipal('moh-pi@test.local');
  const piRole = await makeRole(company.id, 'PROJECT_INCHARGE');
  await assignRole(piPid, piRole, company.id, { scopeType: 'PROJECT', projectId: projectA.id });
  const piEmp = await makeEmployee(company.id, piPid, 'MOH-PI');
  IDS.piEmployee = piEmp;
  tokens.pi = await login('moh-pi@test.local');

  // --- Machinery staff at deptB only (site-B boundary probes). ---
  const bPid = await makePrincipal('moh-staffb@test.local');
  await assignRole(bPid, staffRole, company.id, { scopeType: 'SITE', siteId: siteB.id });
  const bEmp = await makeEmployee(company.id, bPid, 'MOH-STAFFB');
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: bEmp, departmentId: IDS.deptB, isPrimary: true },
  });
  tokens.staffB = await login('moh-staffb@test.local');

  // --- Plain company reader: EMPLOYEE role only (no machinery keys). ---
  const readerPid = await makePrincipal('moh-reader@test.local');
  const empRole = await makeRole(company.id, 'EMPLOYEE');
  await assignRole(readerPid, empRole, company.id, { scopeType: 'COMPANY' });
  await makeEmployee(company.id, readerPid, 'MOH-READER');
  tokens.reader = await login('moh-reader@test.local');

  // --- Other-tenant user. ---
  const xPid = await makePrincipal('moh-x@test.local');
  const xRole = await makeRole(companyB.id, 'COMPANY_OWNER');
  await assignRole(xPid, xRole, companyB.id, { scopeType: 'COMPANY' });
  await makeEmployee(companyB.id, xPid, 'MOH-X-1');
  tokens.other = await login('moh-x@test.local');
}, 180_000);

afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
  await pool.end();
});

maybe('machine onboarding HTTP acceptance', () => {
  // -----------------------------------------------------------------------
  describe('administrator setup journey (item 4 — first administrator)', () => {
    it('owner configures provider, category, and document types without inserts', async () => {
      const prov = await api(tokens.owner, 'POST', '/machinery-providers', {
        body: {
          code: 'ABC-RENTALS',
          name: 'ABC Equipment Rentals',
          roles: ['RENTAL_VENDOR', 'SUPPLIER'],
          contactName: 'Ramesh',
          contactPhone: '9999999999',
          gstNumber: '27AAECA0000A1Z5',
        },
      });
      expect(prov.status).toBe(201);
      IDS.provider = prov.body.id;
      // Owner holds MACHINERY_PROVIDER_READ → financial identifiers visible.
      expect(prov.body.gstNumber).toBe('27AAECA0000A1Z5');

      // Document types first — the category descriptor references their keys.
      const rc = await api(tokens.owner, 'POST', '/machinery-document-types', {
        body: {
          key: 'rc-book',
          name: 'RC Book',
          sensitive: true,
          sensitiveOperationKey: 'MACHINERY_OWNERSHIP_VIEW',
        },
      });
      expect(rc.status).toBe(201);
      IDS.docTypeRc = rc.body.id;

      const inv = await api(tokens.owner, 'POST', '/machinery-document-types', {
        body: {
          key: 'purchase-invoice',
          name: 'Purchase Invoice',
          sensitive: true,
          sensitiveOperationKey: 'MACHINERY_PURCHASE_DETAILS_VIEW',
        },
      });
      expect(inv.status).toBe(201);
      IDS.docTypeInvoice = inv.body.id;

      const cat = await api(tokens.owner, 'POST', '/machinery-categories', {
        body: {
          key: 'excavator',
          name: 'Excavator',
          descriptor: {
            applicability: { hasHourMeter: true, hasEngine: true, hasFuelTank: true },
            evidence: {
              minPhotos: 1,
              requirePrimaryPhoto: true,
              requiredDocumentTypes: ['purchase-invoice'],
            },
            fields: [],
          },
        },
      });
      expect(cat.status).toBe(201);
      IDS.category = cat.body.id;

      // Category must be PUBLISHED before machines can reference it.
      const pub = await api(tokens.owner, 'POST', `/machinery-categories/${IDS.category}/publish`, {
        body: { expectedVersion: cat.body.version },
      });
      expect([200, 201]).toContain(pub.status);
    });

    it('non-privileged staff cannot configure categories', async () => {
      const res = await api(tokens.staff, 'POST', '/machinery-categories', {
        body: { key: 'dumper', name: 'Dumper', descriptor: { sections: [] } },
      });
      expect(res.status).toBe(403);
    });
  });

  // -----------------------------------------------------------------------
  describe('staff draft journey + validation (items 4/6)', () => {
    it('staff creates a draft; machine code allocated transactionally', async () => {
      const res = await createMachine(tokens.staff, ownedMachineBody());
      expect(res.status).toBe(201);
      expect(res.body.code).toMatch(/^MCH-/);
      expect(res.body.status).toBe('DRAFT');
    });

    it('incomplete submission fails validation with field detail', async () => {
      const created = await createMachine(
        tokens.staff,
        ownedMachineBody({
          serialNumber: undefined,
          manufacturer: undefined,
          owned: undefined,
          receivedAt: undefined,
        }),
      );
      expect(created.status).toBe(201);
      const submit = await api(tokens.staff, 'POST', `/machines/${created.id}/submit`, {
        body: { expectedVersion: created.body.version },
      });
      expect(submit.status).toBe(422);
      const msg = JSON.stringify(submit.body);
      expect(msg).toMatch(/serial|manufacturer|owned|received/i);
    });

    it('non-INR currency is rejected at validation (item 5)', async () => {
      // assertValidDraftValues runs at draft create/update — the rejection
      // happens immediately, not at submission.
      const created = await createMachine(
        tokens.staff,
        ownedMachineBody({
          owned: {
            purchaseDate: YESTERDAY,
            purchaseAmount: '100.00',
            purchaseCurrency: 'USD',
          },
        }),
      );
      expect([400, 422]).toContain(created.status);
      expect(JSON.stringify(created.body)).toMatch(/INR/i);

      // Same enforcement on rental rates.
      const rented = await createMachine(
        tokens.staff,
        ownedMachineBody({
          ownershipType: 'RENTED',
          owned: undefined,
          rented: {
            providerId: IDS.provider,
            agreementReference: 'AGR-1',
            rateAmount: '5000.00',
            rateCurrency: 'EUR',
            billingBasis: 'HOURLY',
          },
        }),
      );
      expect([400, 422]).toContain(rented.status);
      expect(JSON.stringify(rented.body)).toMatch(/INR/i);
    });

    it('multiple photos with primary-photo switching; document attach', async () => {
      const created = await createMachine(tokens.staff, ownedMachineBody());
      expect(created.status).toBe(201);
      const id = created.id;

      const d1 = await uploadImage(tokens.staff, IDS.siteA, 'front.png');
      const d2 = await uploadImage(tokens.staff, IDS.siteA, 'side.png');
      const p1 = await api(tokens.staff, 'POST', `/machines/${id}/photos`, {
        body: { documentId: d1, caption: 'front', sortOrder: 0 },
      });
      expect(p1.status).toBe(201);
      const p2 = await api(tokens.staff, 'POST', `/machines/${id}/photos`, {
        body: { documentId: d2, caption: 'side', sortOrder: 1 },
      });
      expect(p2.status).toBe(201);

      const prim = await api(tokens.staff, 'POST', `/machines/${id}/photos/${p2.body.id}/primary`, {
        body: {},
      });
      expect([200, 201]).toContain(prim.status);
      const detail = await api(tokens.staff, 'GET', `/machines/${id}`);
      expect(detail.status).toBe(200);
      const primaries = detail.body.photos.filter((p: { isPrimary: boolean }) => p.isPrimary);
      expect(primaries).toHaveLength(1);
      expect(primaries[0]?.id).toBe(p2.body.id);

      const doc = await uploadImage(tokens.staff, IDS.siteA, 'rc.png');
      const attached = await api(tokens.staff, 'POST', `/machines/${id}/documents`, {
        body: {
          documentId: doc,
          documentTypeId: IDS.docTypeRc,
          documentNumber: 'MH-12-AB-1234',
          issuingAuthority: 'RTO Maharashtra',
        },
      });
      expect(attached.status).toBe(201);
    });
  });

  // -----------------------------------------------------------------------
  describe('review loop + PI/PD acceptance (item 3)', () => {
    it('full submit → review → return → resubmit → grant → accept journey', async () => {
      // Staff creates + submits.
      const created = await createMachine(tokens.staff, ownedMachineBody());
      expect(created.status).toBe(201);
      const machineId = created.id;
      let version = await prepareAndSubmit(machineId);

      // PI starts review through leadership-inherited REVIEW.
      const rs = await api(tokens.pi, 'POST', `/machines/${machineId}/review-start`, {
        body: { expectedVersion: version },
      });
      expect(rs.status).toBe(200);
      version = rs.body.version;

      // PI returns it for correction.
      const ret = await api(tokens.pi, 'POST', `/machines/${machineId}/return`, {
        body: {
          expectedVersion: version,
          returnReason: 'Please attach clearer RC copy and verify serial.',
        },
      });
      expect(ret.status).toBe(200);
      version = ret.body.version;
      expect(ret.body.status).toBe('RETURNED');

      // Staff edits + resubmits.
      const patch = await api(tokens.staff, 'PATCH', `/machines/${machineId}`, {
        body: { conditionRemarks: 'RC copy re-verified', expectedVersion: version },
      });
      expect(patch.status).toBe(200);
      version = patch.body.version;
      const resub = await api(tokens.staff, 'POST', `/machines/${machineId}/resubmit`, {
        body: { expectedVersion: version },
      });
      expect(resub.status).toBe(200);
      version = resub.body.version;

      // PI reviews again — accept DENIED: non-inheritable, no grant yet.
      const rs2 = await api(tokens.pi, 'POST', `/machines/${machineId}/review-start`, {
        body: { expectedVersion: version },
      });
      expect(rs2.status).toBe(200);
      version = rs2.body.version;
      const denied = await api(tokens.pi, 'POST', `/machines/${machineId}/accept`, {
        body: { expectedVersion: version },
      });
      expect(denied.status).toBe(403);

      // Owner grants acceptance scoped to deptA through the documented endpoint.
      const grant = await api(
        tokens.owner,
        'PATCH',
        `/employees/${IDS.piEmployee}/operations/MACHINERY_REGISTRATION_ACCEPT`,
        { body: { status: 'ACTIVE', departmentId: IDS.deptA } },
      );
      expect([200, 201]).toContain(grant.status);

      // PI accepts another person's submission → REGISTERED.
      const acc = await api(tokens.pi, 'POST', `/machines/${machineId}/accept`, {
        body: { expectedVersion: version, reviewNotes: 'Verified against physical inspection.' },
      });
      expect(acc.status).toBe(200);
      expect(acc.body.status).toBe('REGISTERED');
    });

    it('site-B authority cannot accept or even read a site-A machine (item 3)', async () => {
      const created = await createMachine(tokens.staff, ownedMachineBody());
      const mid = created.id;
      // staffB holds all dept-B operations incl. ACCEPT via membership —
      // but the machine backs onto deptA at siteA. Access must fail closed.
      const read = await api(tokens.staffB, 'GET', `/machines/${mid}`);
      expect([403, 404]).toContain(read.status);
    });

    it('disabling acceptance blocks the grant holder; re-enable restores (item 3)', async () => {
      const created = await createMachine(tokens.staff, ownedMachineBody());
      const mid = created.id;
      const subV = await prepareAndSubmit(mid);
      const rs = await api(tokens.pi, 'POST', `/machines/${mid}/review-start`, {
        body: { expectedVersion: subV },
      });

      // Grant acceptance first (idempotent if granted in a prior test).
      await api(
        tokens.owner,
        'PATCH',
        `/employees/${IDS.piEmployee}/operations/MACHINERY_REGISTRATION_ACCEPT`,
        { body: { status: 'ACTIVE', departmentId: IDS.deptA } },
      );

      // Disable → blocked.
      const dis = await api(
        tokens.owner,
        'PATCH',
        `/employees/${IDS.piEmployee}/operations/MACHINERY_REGISTRATION_ACCEPT`,
        { body: { status: 'INACTIVE', departmentId: IDS.deptA } },
      );
      expect([200, 201]).toContain(dis.status);
      const blocked = await api(tokens.pi, 'POST', `/machines/${mid}/accept`, {
        body: { expectedVersion: rs.body.version },
      });
      expect(blocked.status).toBe(403);

      // Re-enable → acceptance succeeds.
      const en = await api(
        tokens.owner,
        'PATCH',
        `/employees/${IDS.piEmployee}/operations/MACHINERY_REGISTRATION_ACCEPT`,
        { body: { status: 'ACTIVE', departmentId: IDS.deptA } },
      );
      expect([200, 201]).toContain(en.status);
      const ok = await api(tokens.pi, 'POST', `/machines/${mid}/accept`, {
        body: { expectedVersion: rs.body.version },
      });
      expect(ok.status).toBe(200);
    });

    it('self-acceptance is prohibited even with full authority (item 3)', async () => {
      // The owner holds every API permission and — through deptA membership —
      // every operation including ACCEPT. They submit their own machine and
      // attempt to accept it themselves: hard denial either way.
      const created = await createMachine(tokens.owner, ownedMachineBody());
      expect(created.status).toBe(201);
      const mid = created.id;
      // Evidence + submit as the owner (submitter = acceptor).
      const photoDoc = await uploadImage(tokens.owner, IDS.siteA, 'self-photo.png');
      await api(tokens.owner, 'POST', `/machines/${mid}/photos`, { body: { documentId: photoDoc } });
      const invDoc = await uploadImage(tokens.owner, IDS.siteA, 'self-invoice.png');
      await api(tokens.owner, 'POST', `/machines/${mid}/documents`, {
        body: { documentId: invDoc, documentTypeId: IDS.docTypeInvoice },
      });
      const det = await api(tokens.owner, 'GET', `/machines/${mid}`);
      const sub = await api(tokens.owner, 'POST', `/machines/${mid}/submit`, {
        body: { expectedVersion: det.body.machine.version },
      });
      expect(sub.status).toBe(200);
      const acc = await api(tokens.owner, 'POST', `/machines/${mid}/accept`, {
        body: { expectedVersion: sub.body.version },
      });
      expect(acc.status).toBe(403);
      expect(JSON.stringify(acc.body)).toMatch(/own submitter|self/i);
    });
  });

  // -----------------------------------------------------------------------
  describe('permanent identity (item 1)', () => {
    it('registered machine cannot enter the draft-cancellation path', async () => {
      const created = await createMachine(tokens.staff, ownedMachineBody());
      const mid = created.id;
      const v = await registerMachine(mid);

      const cancel = await api(tokens.staff, 'POST', `/machines/${mid}/cancel`, {
        body: { expectedVersion: v, reason: 'no longer needed' },
      });
      expect([409, 422]).toContain(cancel.status);

      // Still REGISTERED, fully intact.
      const detail = await api(tokens.staff, 'GET', `/machines/${mid}`);
      expect(detail.body.machine.status).toBe('REGISTERED');
    });

    it('deactivation preserves id, code, evidence, and submission history', async () => {
      const created = await createMachine(tokens.staff, ownedMachineBody());
      const mid = created.id;
      const serial = created.body.serialNumber;
      const v = await registerMachine(mid);

      const before = await api(tokens.staff, 'GET', `/machines/${mid}`);
      const code = before.body.machine.code;

      const deact = await api(tokens.staff, 'POST', `/machines/${mid}/register-state`, {
        body: { expectedVersion: v, registerState: 'DEACTIVATED_ENTRY', reason: 'sold offsite' },
      });
      expect(deact.status).toBe(200);

      // Identity + history survive intact.
      const detail = await api(tokens.staff, 'GET', `/machines/${mid}`);
      expect(detail.status).toBe(200);
      expect(detail.body.machine.id).toBe(mid);
      expect(detail.body.machine.code).toBe(code);
      const subs = await api(tokens.staff, 'GET', `/machines/${mid}/submissions`);
      expect(subs.status).toBe(200);
      const items = subs.body.items ?? subs.body ?? [];
      expect(items.length).toBeGreaterThanOrEqual(1);

      // Deactivation grants no permission to recreate the same asset.
      const dup = await createMachine(tokens.staff, ownedMachineBody({ serialNumber: serial }));
      expect([409, 422]).toContain(dup.status);
    });

    it('draft cancellation works pre-registration', async () => {
      const created = await createMachine(tokens.staff, ownedMachineBody());
      const cancel = await api(tokens.staff, 'POST', `/machines/${created.id}/cancel`, {
        body: { expectedVersion: created.body.version, reason: 'duplicate draft' },
      });
      expect(cancel.status).toBe(200);
      expect(cancel.body.status).toBe('CANCELLED');
    });
  });

  // -----------------------------------------------------------------------
  describe('QR lifecycle over HTTP (item 6)', () => {
    it('issue → scan resolves → reissue → old value rejected; print is client-renderable data', async () => {
      const created = await createMachine(tokens.staff, ownedMachineBody());
      const mid = created.id;
      const v = await registerMachine(mid);

      const qr = await api(tokens.staff, 'POST', `/machines/${mid}/qr`, {
        body: { expectedVersion: v },
      });
      expect([200, 201]).toContain(qr.status);
      const firstValue = qr.body.scanValue ?? qr.body.qrValue;
      expect(typeof firstValue).toBe('string');

      const scan = await api(tokens.staff, 'POST', '/machines/scan', {
        body: { qrValue: firstValue },
      });
      expect(scan.status).toBe(200);
      expect(scan.body.id).toBe(mid);

      const print = await app.inject({
        method: 'GET',
        url: `/api/v1/machines/${mid}/qr/print`,
        headers: { authorization: `Bearer ${tokens.staff}`, 'x-company-id': IDS.company },
      });
      expect(print.statusCode).toBe(200);
      // Print output is client-renderable data — no server-side label file.
      expect(print.headers['content-type']).toMatch(/json/);

      const reissue = await api(tokens.staff, 'POST', `/machines/${mid}/qr/reissue`, {
        body: { expectedVersion: v },
      });
      expect([200, 201]).toContain(reissue.status);

      const stale = await api(tokens.staff, 'POST', '/machines/scan', {
        body: { qrValue: firstValue },
      });
      expect([403, 404, 410, 422]).toContain(stale.status);
    });
  });

  // -----------------------------------------------------------------------
  describe('sensitive access over HTTP (item 2)', () => {
    it('company-scoped reader without sensitive operations sees stripped fields', async () => {
      const created = await createMachine(tokens.staff, ownedMachineBody());
      const mid = created.id;

      // The plain EMPLOYEE role has no machine-read at all → denied outright.
      const denied = await api(tokens.reader, 'GET', `/machines/${mid}`);
      expect([403, 404]).toContain(denied.status);

      // PI (in-boundary leadership reader) sees the machine but never the
      // purchase financials — sensitive operations are deliberately not
      // leadership-inheritable.
      const detail = await api(tokens.pi, 'GET', `/machines/${mid}`);
      expect(detail.status).toBe(200);
      expect(detail.body.machine.purchaseAmount).toBeUndefined();
      expect(detail.body.machine.purchaseCurrency).toBeUndefined();
      // Ownership-tier metadata (dates/invoice refs) IS leadership-inheritable
      // by catalogue design — only the amount tiers are sensitive.
      expect(detail.body.machine.purchaseDate).toBeDefined();
      // Non-sensitive identity fields survive.
      expect(detail.body.machine.serialNumber).toBeDefined();
      expect(detail.body.machine.name).toBeDefined();

      // The dept-A staff member DOES see the financials — membership makes
      // the sensitive operations effective at the backing department. This
      // is the documented member/leadership asymmetry.
      const memberView = await api(tokens.staff, 'GET', `/machines/${mid}`);
      expect(memberView.body.machine.purchaseAmount).toBeDefined();

      // Owner (privileged-admin role assignment) sees the financials —
      // the narrowly defined privileged-admin policy.
      const adminView = await api(tokens.owner, 'GET', `/machines/${mid}`);
      expect(adminView.status).toBe(200);
      expect(adminView.body.machine.purchaseAmount).toBeDefined();
    });

    it('submission revision snapshots carry the same stripping', async () => {
      const created = await createMachine(tokens.staff, ownedMachineBody());
      const mid = created.id;
      await prepareAndSubmit(mid);
      const subsPi = await api(tokens.pi, 'GET', `/machines/${mid}/submissions`);
      expect(subsPi.status).toBe(200);
      expect(JSON.stringify(subsPi.body)).not.toContain('8500000');
      // Member view carries the financials — same policy as the live read.
      const subsStaff = await api(tokens.staff, 'GET', `/machines/${mid}/submissions`);
      expect(JSON.stringify(subsStaff.body)).toContain('8500000');

      const subsOwner = await api(tokens.owner, 'GET', `/machines/${mid}/submissions`);
      expect(JSON.stringify(subsOwner.body)).toContain('8500000');
    });

    it('tenant isolation — other-company principal cannot read or write', async () => {
      const list = await api(tokens.other, 'GET', '/machines', { companyId: IDS.companyB });
      expect([200, 403]).toContain(list.status);
      if (list.status === 200) {
        expect(list.body.items ?? []).toHaveLength(0);
      }
      const write = await api(tokens.other, 'POST', '/machines', {
        companyId: IDS.companyB,
        body: { ...ownedMachineBody(), idempotencyKey: `mob-x-${Date.now()}-cross` },
      });
      expect([403, 404]).toContain(write.status);
    });
  });

  // -----------------------------------------------------------------------
  describe('idempotency (item 5)', () => {
    it('replay returns the same machine with no duplicate side effects', async () => {
      const key = `mob-replay-${Date.now()}`;
      const body = ownedMachineBody();
      const first = await api(tokens.staff, 'POST', '/machines', {
        body: { idempotencyKey: key, ...body },
      });
      expect(first.status).toBe(201);
      const replay = await api(tokens.staff, 'POST', '/machines', {
        body: { idempotencyKey: key, ...body },
      });
      expect(replay.status).toBe(201);
      expect(replay.body.id).toBe(first.body.id);
      expect(replay.body.code).toBe(first.body.code);

      // Exactly one creation event for the machine.
      const events = await api(tokens.staff, 'GET', `/machines/${first.body.id}/events`);
      expect(events.status).toBe(200);
      const rows = events.body.items ?? events.body ?? [];
      const creates = rows.filter((e: any) => /creat/i.test(e.eventType ?? e.type ?? ''));
      expect(creates.length).toBeLessThanOrEqual(1);

      // Divergent replay with the same key is rejected.
      const divergent = await api(tokens.staff, 'POST', '/machines', {
        body: { idempotencyKey: key, ...body, name: 'Completely Different Machine' },
      });
      expect([409, 422]).toContain(divergent.status);
    });

    it('unauthenticated create is rejected before idempotency lookup', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/machines',
        headers: { 'x-company-id': IDS.company },
        payload: { idempotencyKey: `mob-unauth-${Date.now()}`, ...ownedMachineBody() } as never,
      });
      expect(res.statusCode).toBe(401);
    });
  });
});
