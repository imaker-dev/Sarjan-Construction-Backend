import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { OperationAssignmentService } from '../../src/modules/operation/assignment.js';
import { MachineService } from '../../src/modules/machinery/machine-service.js';
import { MachinerySetupService } from '../../src/modules/machinery/setup-service.js';
import { PrismaMachineryUnitOfWork } from '../../src/modules/machinery/repository.js';
import { makeMachineryDownloadGuard } from '../../src/modules/machinery/download-guard.js';
import { makePrivilegedAdminProbe } from '../../src/modules/machinery/privileged-admin.js';
import { resolveTestDbUrl } from './test-db-url.js';
import type { ActorContext } from '../../src/modules/organization/types.js';
import type { ScopeTarget } from '../../src/modules/access-control/service.js';
import { AccessDeniedError } from '../../src/modules/access-control/errors.js';

// Machine Onboarding real-PostgreSQL verification — disposable target only
// (loopback :55432 / erp_test, enforced by resolveTestDbUrl). Covers what unit
// fakes cannot: transactional sequence allocation, partial-unique identity
// collisions, concurrent idempotency, immutable revision snapshots, real
// operation-disable enforcement, tenant isolation, and the sensitive-evidence
// download guard.
const url = resolveTestDbUrl(process.env.TEST_DATABASE_URL);
const run = url === null ? it.skip : it;

// ---------------------------------------------------------------------------
// Rule-based test authorizer — mirrors the access-control shape with explicit
// per-principal grants. Format: 'PERMISSION_KEY' company-wide, or
// 'PERMISSION_KEY@<siteId>' for site-scoped grants. The operation layer is
// REAL (OperationAssignmentService against Postgres) — that is the security
// boundary under test.
// ---------------------------------------------------------------------------
type GrantMap = Map<string, Set<string>>;

function makeAuthorizer(grants: GrantMap) {
  const holds = (pid: string, key: string, target?: ScopeTarget): boolean => {
    const g = grants.get(pid);
    if (g === undefined) return false;
    if (g.has('*')) return true;
    if (g.has(key)) return true;
    if (target?.scopeType === 'SITE') return g.has(`${key}@${target.scopeId}`);
    if (target?.scopeType === 'COMPANY') return g.has(key);
    return false;
  };
  return {
    assertPermission: async (pid: string, key: string, target: ScopeTarget) => {
      if (!holds(pid, key, target)) {
        throw new AccessDeniedError(`${key} required (test authorizer)`);
      }
    },
    hasPermission: async (pid: string, key: string, target: ScopeTarget) => holds(pid, key, target),
    assertAnyScopePermission: async (pid: string, key: string) => {
      const g = grants.get(pid);
      if (g === undefined) throw new AccessDeniedError(`${key} required at any scope (test authorizer)`);
      if (g.has('*') || g.has(key) || [...g].some((x) => x.startsWith(`${key}@`))) return;
      throw new AccessDeniedError(`${key} required at any scope (test authorizer)`);
    },
  };
}

const pid = (n: number) => `00000000-0000-4000-8000-00000000${String(n).padStart(4, '0')}`;
const ACTOR = (n: number): ActorContext => ({ actorId: pid(n), actorType: 'USER' });

// Principal roles in this suite:
//  1 — company admin (all API permissions company-wide, no '*' so operation layer still governs)
//  2 — site-A engineer (machine read/create/manage at site A)
//  3 — reviewer (machine read/review at site A)
//  4 — site-B engineer (machine perms at site B only)
//  5 — company-B user (full perms in company B)
//  6 — reader-only at site A (MACHINE_READ only)

let prisma: PrismaClient;
let pool: pg.Pool;
let opSvc: OperationAssignmentService;
let machineService: MachineService;
let setupService: MachinerySetupService;
let grants: GrantMap;
const empIds = new Map<number, string>();

const IDS = {
  companyA: '',
  companyB: '',
  siteA: '',
  siteB: '',
  siteB2: '',
  deptA: '',
  deptB: '',
  deptB2: '',
  categoryId: '',
  supplierId: '',
  vendorId: '',
  photoDocTypeId: '',
  invoiceDocTypeId: '',
};

async function seedBase() {
  const companyA = await prisma.company.create({ data: { code: 'MOB-A', name: 'Onboarding Test A' } });
  IDS.companyA = companyA.id;
  const companyB = await prisma.company.create({ data: { code: 'MOB-B', name: 'Onboarding Test B' } });
  IDS.companyB = companyB.id;

  for (const [cid, pfx] of [
    [companyA.id, 'A'],
    [companyB.id, 'B'],
  ] as const) {
    const ho = await prisma.headOffice.create({
      data: { companyId: cid, code: `HO${pfx}`, name: `HO ${pfx}`, isPrimary: true },
    });
    const proj = await prisma.project.create({
      data: {
        companyId: cid,
        headOfficeId: ho.id,
        code: `P${pfx}`,
        name: `Project ${pfx}`,
        timezone: 'Asia/Kolkata',
      },
    });
    const site1 = await prisma.site.create({
      data: { companyId: cid, projectId: proj.id, code: `S${pfx}1`, name: `Site ${pfx}1` },
    });
    if (pfx === 'A') {
      IDS.siteA = site1.id;
      const site2 = await prisma.site.create({
        data: { companyId: cid, projectId: proj.id, code: 'SA2', name: 'Site A2' },
      });
      IDS.siteB = site2.id;
    } else {
      IDS.siteB2 = site1.id;
    }
  }

  // Machinery departments — created directly then provisioned with the current
  // bundle (mirrors the repository seeding path).
  const { MACHINERY_OPERATION_BUNDLE_CURRENT } = await import(
    '../../src/modules/setup/machinery-bundle.js'
  );
  for (const [cid, siteId, code] of [
    [IDS.companyA, IDS.siteA, 'MCH-A1'],
    [IDS.companyA, IDS.siteB, 'MCH-A2'],
    [IDS.companyB, IDS.siteB2, 'MCH-B1'],
  ] as const) {
    const dept = await prisma.department.create({
      data: {
        companyId: cid,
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
        companyId: cid,
        departmentId: dept.id,
        operationKey,
      })),
    });
    if (code === 'MCH-A1') IDS.deptA = dept.id;
    if (code === 'MCH-A2') IDS.deptB = dept.id;
    if (code === 'MCH-B1') IDS.deptB2 = dept.id;
  }

  // Principals — employees are not strictly required for every actor; the
  // machinery services resolve employees where needed but tolerate absence
  // for admin paths. We create employee rows where the flow records them.
  for (const n of [1, 2, 3, 4, 5, 6]) {
    await prisma.principal.create({
      data: {
        id: pid(n),
        type: 'USER',
        status: 'ACTIVE',
        loginId: `mob-user-${n}@test.local`,
        loginIdType: 'EMAIL',
        passwordHash: 'x-test-hash',
      },
    });
  }
  // Employees + machinery-department memberships — the operation layer fails
  // closed for principals without an employee record, and department
  // operations become effective through active membership.
  for (const [n, cid, deptId] of [
    [1, IDS.companyA, IDS.deptA],
    [2, IDS.companyA, IDS.deptA],
    [3, IDS.companyA, IDS.deptA],
    [4, IDS.companyA, IDS.deptB],
    [6, IDS.companyA, IDS.deptA],
  ] as const) {
    const emp = await prisma.employee.create({
      data: {
        companyId: cid,
        principalId: pid(n),
        employeeCode: `EMP-MOB-${n}`,
        displayName: `MOB User ${n}`,
      },
    });
    empIds.set(n, emp.id);
    await prisma.departmentMembership.create({
      data: { companyId: cid, employeeId: emp.id, departmentId: deptId, isPrimary: true },
    });
  }
  // Company-B employee for tenant-isolation probes.
  await prisma.employee.create({
    data: {
      companyId: IDS.companyB,
      principalId: pid(5),
      employeeCode: 'EMP-MOB-5',
      displayName: 'MOB User 5',
    },
  });

  // Privileged-admin policy fixture: principal 1 holds an active system
  // COMPANY_OWNER role assignment in company A — the explicit top-tier
  // authority the sensitive-evidence admin exemption actually checks.
  const ownerRole = await prisma.role.create({
    data: { companyId: IDS.companyA, key: 'COMPANY_OWNER', name: 'Owner', isSystem: true },
  });
  await prisma.roleAssignment.create({
    data: {
      companyId: IDS.companyA,
      principalId: pid(1),
      roleId: ownerRole.id,
      scopeType: 'COMPANY',
    },
  });

  grants = new Map([
    [
      pid(1),
      new Set([
        'MACHINERY_PROVIDER_READ',
        'MACHINERY_PROVIDER_MANAGE',
        'MACHINERY_CATEGORY_CONFIGURE',
        'MACHINERY_CATEGORY_READ',
        'MACHINERY_MACHINE_READ',
        'MACHINERY_MACHINE_CREATE',
        'MACHINERY_MACHINE_MANAGE',
        'MACHINERY_MACHINE_REVIEW',
      ]),
    ],
    [
      pid(2),
      new Set([
        `MACHINERY_MACHINE_READ@${IDS.siteA}`,
        `MACHINERY_MACHINE_CREATE@${IDS.siteA}`,
        `MACHINERY_MACHINE_MANAGE@${IDS.siteA}`,
      ]),
    ],
    [
      pid(3),
      new Set([`MACHINERY_MACHINE_READ@${IDS.siteA}`, `MACHINERY_MACHINE_REVIEW@${IDS.siteA}`]),
    ],
    [
      pid(4),
      new Set([
        `MACHINERY_MACHINE_READ@${IDS.siteB}`,
        `MACHINERY_MACHINE_CREATE@${IDS.siteB}`,
        `MACHINERY_MACHINE_MANAGE@${IDS.siteB}`,
      ]),
    ],
    [pid(5), new Set(['*'])],
    [pid(6), new Set([`MACHINERY_MACHINE_READ@${IDS.siteA}`])],
  ]);

  const authorizer = makeAuthorizer(grants);
  opSvc = new OperationAssignmentService(prisma, {
    assertPermission: async () => undefined,
    hasPermission: async () => true,
    delegationEnabled: async () => false,
    assertAnyScopePermission: async () => undefined,
  });
  const uow = new PrismaMachineryUnitOfWork(prisma);
  setupService = new MachinerySetupService(uow, authorizer);
  machineService = new MachineService(
    uow,
    authorizer,
    (actor, companyId, departmentId, operationKey) =>
      opSvc.assertMachineryOperationAtDepartment(actor, companyId, departmentId, operationKey),
    async (actor, companyId, operationKey, candidateDeptIds) => {
      const out = new Set<string>();
      for (const deptId of candidateDeptIds) {
        try {
          await opSvc.assertMachineryOperationAtDepartment(actor, companyId, deptId, operationKey);
          out.add(deptId);
        } catch {
          // not effective here
        }
      }
      return out;
    },
    makePrivilegedAdminProbe(prisma),
  );
}

async function cleanup() {
  for (const cid of [IDS.companyA, IDS.companyB]) {
    if (cid === '') continue;
    await prisma.machineQrCard.deleteMany({ where: { companyId: cid } });
    await prisma.machineDocument.deleteMany({ where: { companyId: cid } });
    await prisma.machinePhoto.deleteMany({ where: { companyId: cid } });
    await prisma.machineEvent.deleteMany({ where: { companyId: cid } });
    await prisma.machineSubmission.deleteMany({ where: { companyId: cid } });
    await prisma.machine.deleteMany({ where: { companyId: cid } });
    await prisma.machineryCategoryVersion.deleteMany({ where: { companyId: cid } });
    await prisma.machineryCategory.deleteMany({ where: { companyId: cid } });
    await prisma.machineryDocumentType.deleteMany({ where: { companyId: cid } });
    await prisma.machineryProvider.deleteMany({ where: { companyId: cid } });
    await prisma.employeeOperation.deleteMany({ where: { companyId: cid } });
    await prisma.departmentMembership.deleteMany({ where: { companyId: cid } });
    await prisma.employee.deleteMany({ where: { companyId: cid } });
    await prisma.departmentOperation.deleteMany({ where: { companyId: cid } });
    await prisma.department.deleteMany({ where: { companyId: cid } });
    await prisma.site.deleteMany({ where: { companyId: cid } });
    await prisma.project.deleteMany({ where: { companyId: cid } });
    await prisma.headOffice.deleteMany({ where: { companyId: cid } });
    await prisma.document.deleteMany({ where: { companyId: cid } });
    await prisma.outboxEvent.deleteMany({ where: { companyId: cid } });
    await prisma.auditLog.deleteMany({ where: { companyId: cid } });
    await prisma.codeSequence.deleteMany({ where: { companyId: cid } });
    // Role fixtures (privileged-admin probe) — before companies and principals.
    await prisma.roleAssignment.deleteMany({ where: { companyId: cid } });
    const roles = await prisma.role.findMany({ where: { companyId: cid }, select: { id: true } });
    await prisma.rolePermission.deleteMany({ where: { roleId: { in: roles.map((r) => r.id) } } });
    await prisma.role.deleteMany({ where: { companyId: cid } });
    await prisma.company.deleteMany({ where: { id: cid } });
  }
  await prisma.principal.deleteMany({ where: { loginId: { startsWith: 'mob-user-' } } });
}

beforeAll(async () => {
  if (url === null) return;
  pool = new pg.Pool({ connectionString: url });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  await seedBase();
}, 120_000);

afterAll(async () => {
  if (url === null) return;
  await cleanup();
  await prisma.$disconnect();
  await pool.end();
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
async function setupCategoryAndProviders() {
  const supplier = await setupService.createProvider(ACTOR(1), IDS.companyA, {
    code: 'SUP-1',
    name: 'ABC Equipment Sales',
    roles: ['SUPPLIER'],
    gstNumber: '22AAAAA0000A1Z5',
    contactPhone: '9999999999',
  });
  IDS.supplierId = supplier.id;
  const vendor = await setupService.createProvider(ACTOR(1), IDS.companyA, {
    code: 'RNT-1',
    name: 'XYZ Rentals',
    roles: ['RENTAL_VENDOR', 'SUPPLIER'],
  });
  IDS.vendorId = vendor.id;

  const invoiceType = await setupService.createDocumentType(ACTOR(1), IDS.companyA, {
    key: 'purchase-invoice',
    name: 'Purchase Invoice',
    sensitive: true,
  });
  IDS.invoiceDocTypeId = invoiceType.id;
  const rcType = await setupService.createDocumentType(ACTOR(1), IDS.companyA, {
    key: 'rc-book',
    name: 'RC Book',
  });
  IDS.photoDocTypeId = rcType.id;

  const category = await setupService.createCategory(ACTOR(1), IDS.companyA, {
    key: 'excavator',
    name: 'Excavator',
    descriptor: {
      applicability: { hasHourMeter: true, hasEngine: true, hasFuelTank: true },
      evidence: { minPhotos: 1, requirePrimaryPhoto: true, requiredDocumentTypes: ['purchase-invoice'] },
      fields: [],
    },
    reviewPolicy: { requireReview: true, maxPhotos: 10, maxDocuments: 20 },
  });
  IDS.categoryId = category.id;
  await setupService.publishCategory(ACTOR(1), IDS.companyA, category.id, {
    expectedVersion: category.version,
  });

  return { supplier, vendor, category };
}

/** Date helpers — receipt dates are actuals and must never be in the future. */
function daysAgo(n: number): string {
  const d = new Date(Date.now() - n * 86_400_000);
  return d.toISOString().slice(0, 10);
}
function daysAgoIso(n: number): string {
  return new Date(Date.now() - n * 86_400_000).toISOString();
}

/** Minimal valid owned-machine draft input. */
function ownedDraft(overrides: Record<string, unknown> = {}) {
  return {
    idempotencyKey: `idem-${crypto.randomUUID()}`,
    departmentId: IDS.deptA,
    siteId: IDS.siteA,
    categoryId: IDS.categoryId,
    ownershipType: 'COMPANY_OWNED',
    name: 'CAT 320 Excavator',
    manufacturer: 'Caterpillar',
    model: '320D',
    manufacturingYear: 2019,
    serialNumber: 'CAT0320DKXH12345',
    engineNumber: 'ENG-77889',
    energyType: 'DIESEL',
    hasHourMeter: true,
    initialHourMeterReading: '1250.5',
    readingAt: daysAgoIso(10),
    tankCapacityLitres: '410',
    receivedAt: daysAgo(12),
    receiptSource: 'PURCHASE',
    initialCondition: 'GOOD',
    owned: {
      purchaseDate: daysAgo(20),
      supplierId: IDS.supplierId,
      invoiceNumber: 'INV-2027-001',
      purchaseAmount: '8500000.00',
      purchaseCurrency: 'INR',
    },
    ...overrides,
  };
}

async function makeAvailableDocument(companyId: string, contentType = 'image/jpeg') {
  return prisma.document.create({
    data: {
      companyId,
      status: 'AVAILABLE',
      storageKey: `test/${crypto.randomUUID()}`,
      originalFileName: contentType === 'image/jpeg' ? 'evidence.jpg' : 'evidence.pdf',
      declaredContentType: contentType,
      contentType,
      sizeBytes: 1024,
      scopeType: 'COMPANY',
    },
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
describe('machine onboarding (real postgres)', () => {
  run('setup: provider + category + publish + document types', async () => {
    const { category } = await setupCategoryAndProviders();
    expect(category.status).toBe('DRAFT');
    const detail = await setupService.getCategory(ACTOR(1), IDS.companyA, IDS.categoryId);
    expect(detail.latestRevision).toBe(1);
    expect(detail.status).toBe('PUBLISHED');

    // Published versions are immutable — a second publish increments revision.
    const v = await prisma.machineryCategoryVersion.findFirst({
      where: { companyId: IDS.companyA, categoryId: IDS.categoryId, revision: 1 },
    });
    expect(v).not.toBeNull();
  });

  run('provider redaction: machine reader sees identity only, no financial identifiers', async () => {
    const full = await setupService.getProvider(ACTOR(1), IDS.companyA, IDS.supplierId);
    expect(full.gstNumber).toBe('22AAAAA0000A1Z5');
    // Principal 2 holds only machine permissions at site A — redacted view.
    const redacted = await setupService.getProvider(ACTOR(2), IDS.companyA, IDS.supplierId);
    expect(redacted.gstNumber).toBeNull();
    expect(redacted.contactPhone).toBeNull();
    expect(redacted.name).toBe('ABC Equipment Sales');
    expect(redacted.roles).toContain('SUPPLIER');
  });

  let machineId = '';
  let machineCode = '';
  let machineVersion = 0;

  run('draft creation allocates the permanent machine code transactionally', async () => {
    const machine = await machineService.createDraft(ACTOR(2), IDS.companyA, ownedDraft());
    machineId = machine.id;
    machineCode = machine.code;
    machineVersion = machine.version;
    expect(machineCode).toMatch(/^MCH-/);
    expect(machine.status).toBe('DRAFT');
    expect(machine.categoryRevision).toBe(1);
  });

  run('idempotent replay returns the same machine; divergent payload conflicts', async () => {
    const key = `idem-${crypto.randomUUID()}`;
    const input = ownedDraft({ idempotencyKey: key, serialNumber: 'UNIQ-SER-1' });
    const first = await machineService.createDraft(ACTOR(2), IDS.companyA, input);
    const replay = await machineService.createDraft(ACTOR(2), IDS.companyA, input);
    expect(replay.id).toBe(first.id);
    await expect(
      machineService.createDraft(ACTOR(2), IDS.companyA, { ...input, name: 'Different Name' }),
    ).rejects.toThrow(/idempotenc/i);
  });

  run('concurrent creation with the same idempotency key yields exactly one machine', async () => {
    const key = `idem-conc-${crypto.randomUUID()}`;
    const input = ownedDraft({ idempotencyKey: key, serialNumber: 'CONC-SER-1' });
    const results = await Promise.allSettled([
      machineService.createDraft(ACTOR(2), IDS.companyA, input),
      machineService.createDraft(ACTOR(2), IDS.companyA, input),
    ]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    expect(ok.length).toBeGreaterThanOrEqual(1);
    const rows = await prisma.machine.findMany({
      where: { companyId: IDS.companyA, idempotencyKey: key },
    });
    expect(rows).toHaveLength(1);
  });

  run('confirmed identity collision: same manufacturer+serial in the same category rejected', async () => {
    await expect(
      machineService.createDraft(
        ACTOR(2),
        IDS.companyA,
        ownedDraft({ serialNumber: 'cat 0320d kxh12345' }), // normalization-insensitive duplicate
      ),
    ).rejects.toThrow(/already exists/i);
  });

  run('submission incomplete without evidence; complete after photo+document', async () => {
    const machine = await machineService.getDetail(ACTOR(2), IDS.companyA, machineId);
    expect(machine.machine.status).toBe('DRAFT');
    await expect(
      machineService.submit(ACTOR(2), IDS.companyA, machineId, { expectedVersion: machineVersion }),
    ).rejects.toThrow(/photograph|document|required/i);

    // Attach a photo (first becomes deterministically primary) + the required invoice.
    const photoDoc = await makeAvailableDocument(IDS.companyA);
    const photo = await machineService.attachPhoto(ACTOR(2), IDS.companyA, machineId, {
      documentId: photoDoc.id,
      caption: 'Left side',
    });
    expect(photo.isPrimary).toBe(true);

    const invoiceDoc = await makeAvailableDocument(IDS.companyA, 'application/pdf');
    await machineService.attachDocument(ACTOR(2), IDS.companyA, machineId, {
      documentId: invoiceDoc.id,
      documentTypeId: IDS.invoiceDocTypeId,
      documentNumber: 'INV-2027-001',
    });
  });

  run('submit freezes an immutable revision snapshot and notifies reviewers', async () => {
    const current = await prisma.machine.findUniqueOrThrow({ where: { id: machineId } });
    const submitted = await machineService.submit(ACTOR(2), IDS.companyA, machineId, {
      expectedVersion: current.version,
    });
    machineVersion = submitted.version;
    expect(submitted.status).toBe('SUBMITTED');

    const submission = await prisma.machineSubmission.findFirst({
      where: { companyId: IDS.companyA, machineId, revision: 1 },
    });
    expect(submission).not.toBeNull();
    const snapshot = submission?.snapshot as Record<string, unknown>;
    expect(snapshot.name).toBe('CAT 320 Excavator');
    // Outbox intent recorded in the same transaction.
    const outbox = await prisma.outboxEvent.findFirst({
      where: { companyId: IDS.companyA, aggregateId: machineId, eventType: 'MACHINE_SUBMITTED' },
    });
    expect(outbox).not.toBeNull();
  });

  run('returned edits never alter earlier submitted revisions', async () => {
    // Reviewer starts review, then returns with a reason.
    const current = await prisma.machine.findUniqueOrThrow({ where: { id: machineId } });
    const reviewing = await machineService.startReview(ACTOR(3), IDS.companyA, machineId, {
      expectedVersion: current.version,
    });
    expect(reviewing.status).toBe('UNDER_REVIEW');
    const returned = await machineService.returnMachine(ACTOR(3), IDS.companyA, machineId, {
      expectedVersion: reviewing.version,
      returnReason: 'Invoice copy illegible — attach a clearer scan',
    });
    machineVersion = returned.version;
    expect(returned.status).toBe('RETURNED');

    // Edit the draft — revision 1's snapshot must not change.
    const before = await prisma.machineSubmission.findFirst({
      where: { companyId: IDS.companyA, machineId, revision: 1 },
    });
    const updated = await machineService.updateDraft(ACTOR(2), IDS.companyA, machineId, {
      expectedVersion: machineVersion,
      conditionRemarks: 'Minor paint scratch documented',
    });
    machineVersion = updated.version;
    const after = await prisma.machineSubmission.findFirst({
      where: { companyId: IDS.companyA, machineId, revision: 1 },
    });
    expect(JSON.stringify(after?.snapshot)).toBe(JSON.stringify(before?.snapshot));

    // Resubmission creates revision 2 with the corrected values.
    const resubmitted = await machineService.resubmit(ACTOR(2), IDS.companyA, machineId, {
      expectedVersion: machineVersion,
    });
    machineVersion = resubmitted.version;
    expect(resubmitted.status).toBe('SUBMITTED');
    const rev2 = await prisma.machineSubmission.findFirst({
      where: { companyId: IDS.companyA, machineId, revision: 2 },
    });
    expect(rev2).not.toBeNull();
    expect((rev2?.snapshot as Record<string, unknown>).conditionRemarks).toBe(
      'Minor paint scratch documented',
    );
  });

  run('self-approval denied even with full review authority', async () => {
    // Principal 2 submitted; even if granted review permission, self-approval is blocked.
    grants.get(pid(2))?.add(`MACHINERY_MACHINE_REVIEW@${IDS.siteA}`);
    const current = await prisma.machine.findUniqueOrThrow({ where: { id: machineId } });
    await expect(
      machineService.acceptMachine(ACTOR(2), IDS.companyA, machineId, { expectedVersion: current.version }),
    ).rejects.toThrow(/own submitter/i);
    grants.get(pid(2))?.delete(`MACHINERY_MACHINE_REVIEW@${IDS.siteA}`);
  });

  run('reviewer acceptance registers the machine into ACTIVE_ENTRY', async () => {
    const current = await prisma.machine.findUniqueOrThrow({ where: { id: machineId } });
    const accepted = await machineService.acceptMachine(ACTOR(3), IDS.companyA, machineId, {
      expectedVersion: current.version,
    });
    machineVersion = accepted.version;
    expect(accepted.status).toBe('REGISTERED');
    expect(accepted.registerState).toBe('ACTIVE_ENTRY');
  });

  run('registered machine identity fields are frozen — no unrestricted patch', async () => {
    await expect(
      machineService.updateDraft(ACTOR(2), IDS.companyA, machineId, {
        expectedVersion: machineVersion,
        serialNumber: 'CHANGED',
      }),
    ).rejects.toThrow(/frozen/i);
  });

  run('operation disable at the backing department blocks even permission holders', async () => {
    // Disable ASSET_VIEW for principal 2 at dept A — read must now fail even
    // though the API permission grant is unchanged.
    const emp2 = empIds.get(2) ?? '';
    await opSvc.bulkSetEmployeeOperationStatus(
      ACTOR(1),
      IDS.companyA,
      emp2,
      ['MACHINERY_ASSET_VIEW'],
      'INACTIVE',
      IDS.deptA,
    );
    await expect(machineService.getDetail(ACTOR(2), IDS.companyA, machineId)).rejects.toThrow();
    // Company admin (principal 1) is company-wide exempt — still reads fine.
    const adminRead = await machineService.getDetail(ACTOR(1), IDS.companyA, machineId);
    expect(adminRead.machine.id).toBe(machineId);
    await opSvc.bulkSetEmployeeOperationStatus(
      ACTOR(1),
      IDS.companyA,
      emp2,
      ['MACHINERY_ASSET_VIEW'],
      'ACTIVE',
      IDS.deptA,
    );
  });

  run('tenant isolation: company-scoped queries never leak across tenants', async () => {
    // The machine exists in company A — under company B the same id is simply
    // not found (every repository query is company-scoped). Permission-shaped
    // isolation is covered by the access-control suite; this is the data boundary.
    await expect(machineService.getDetail(ACTOR(5), IDS.companyB, machineId)).rejects.toThrow();
    const crossTenant = await prisma.machine.findFirst({ where: { companyId: IDS.companyB, id: machineId } });
    expect(crossTenant).toBeNull();
    const inA = await prisma.machine.findFirst({ where: { companyId: IDS.companyA, id: machineId } });
    expect(inA).not.toBeNull();
  });

  run('site isolation: site-B engineer cannot read site-A machines', async () => {
    await expect(machineService.getDetail(ACTOR(4), IDS.companyA, machineId)).rejects.toThrow();
  });

  run('sensitive financial fields stripped for non-cleared readers', async () => {
    // Membership grants the sensitive operation by design (sensitivity restricts
    // leadership inheritance, not membership) — so principal 6 sees financials.
    const cleared = await machineService.getDetail(ACTOR(6), IDS.companyA, machineId);
    expect(Number((cleared.machine).purchaseAmount)).toBe(8500000);

    // Disable PURCHASE_DETAILS_VIEW for principal 6 at dept A — the operation
    // layer must now strip every sensitive financial field from the same read.
    const emp6 = empIds.get(6) ?? '';
    const keys = ['MACHINERY_PURCHASE_DETAILS_VIEW', 'MACHINERY_OWNERSHIP_VIEW'];
    await opSvc.bulkSetEmployeeOperationStatus(
      ACTOR(1), IDS.companyA, emp6, keys, 'INACTIVE', IDS.deptA,
    );
    try {
      const detail = await machineService.getDetail(ACTOR(6), IDS.companyA, machineId);
      const m = detail.machine;
      expect(m.purchaseAmount ?? null).toBeNull();
      expect(m.purchaseCurrency ?? null).toBeNull();
      expect(m.invoiceNumber ?? null).toBeNull();
      expect(m.supplierId ?? null).toBeNull();
      // Non-sensitive identity fields remain visible.
      expect(m.serialNumber).toBe('CAT0320DKXH12345');
    } finally {
      await opSvc.bulkSetEmployeeOperationStatus(
        ACTOR(1), IDS.companyA, emp6, keys, 'ACTIVE', IDS.deptA,
      );
    }
    // Admin is company-wide exempt — always sees purchase amount.
    const adminDetail = await machineService.getDetail(ACTOR(1), IDS.companyA, machineId);
    expect(Number((adminDetail.machine).purchaseAmount)).toBe(8500000);
  });

  // ---------------------------------------------------------------
  // QR lifecycle
  // ---------------------------------------------------------------
  let qrValue = '';
  run('QR issuance, scan, reissue revocation, and print', async () => {
    const issued = await machineService.issueQr(ACTOR(2), IDS.companyA, machineId);
    qrValue = issued.qrValue;
    expect(qrValue.startsWith('mq_')).toBe(true);

    // Scan with the correct authority resolves the machine.
    const scanned = await machineService.scanQr(ACTOR(2), IDS.companyA, { qrValue });
    expect(scanned.id).toBe(machineId);

    // Reissue — the old value dies immediately.
    const reissued = await machineService.reissueQr(ACTOR(2), IDS.companyA, machineId, {
      reason: 'card damaged',
    });
    expect(reissued.qrValue).not.toBe(qrValue);
    await expect(machineService.scanQr(ACTOR(2), IDS.companyA, { qrValue })).rejects.toThrow();
    const scan2 = await machineService.scanQr(ACTOR(2), IDS.companyA, { qrValue: reissued.qrValue });
    expect(scan2.id).toBe(machineId);

    const print = await machineService.getPrintData(ACTOR(2), IDS.companyA, machineId);
    expect(print.code).toBe(machineCode);
  });

  run('register deactivation + cancellation rules', async () => {
    const current = await prisma.machine.findUniqueOrThrow({ where: { id: machineId } });
    const deactivated = await machineService.setRegisterState(ACTOR(2), IDS.companyA, machineId, {
      expectedVersion: current.version,
      registerState: 'DEACTIVATED_ENTRY',
      reason: 'off-hired',
    });
    expect(deactivated.registerState).toBe('DEACTIVATED_ENTRY');
    // A REGISTERED machine cannot be cancelled — drafts only.
    await expect(
      machineService.cancelMachine(ACTOR(2), IDS.companyA, machineId, {
        expectedVersion: deactivated.version,
        reason: 'mistake',
      }),
    ).rejects.toThrow(/cancel/i);
  });

  // ---------------------------------------------------------------
  // Conditional validation per ownership type
  // ---------------------------------------------------------------
  run('rented machine requires vendor + agreement + rate at submission', async () => {
    const rented = await machineService.createDraft(
      ACTOR(2),
      IDS.companyA,
      ownedDraft({
        serialNumber: 'RENT-SER-1',
        ownershipType: 'RENTED',
        owned: undefined,
        rented: { rentalVendorId: IDS.vendorId },
      }),
    );
    // Draft saves fine — minimal requiredness. Submission enumerates the gaps.
    const doc = await makeAvailableDocument(IDS.companyA);
    await machineService.attachPhoto(ACTOR(2), IDS.companyA, rented.id, { documentId: doc.id });
    const inv = await makeAvailableDocument(IDS.companyA, 'application/pdf');
    await machineService.attachDocument(ACTOR(2), IDS.companyA, rented.id, {
      documentId: inv.id,
      documentTypeId: IDS.invoiceDocTypeId,
    });
    await expect(
      machineService.submit(ACTOR(2), IDS.companyA, rented.id, { expectedVersion: rented.version }),
    ).rejects.toThrow(/agreement|rate|billing|responsibility/i);
  });

  run('contradictory ownership groups rejected at validation', async () => {
    await expect(
      machineService.createDraft(
        ACTOR(2),
        IDS.companyA,
        ownedDraft({
          serialNumber: 'CONTRA-1',
          ownershipType: 'RENTED',
          // owned group still populated — contradictory
        }),
      ),
    ).rejects.toThrow(/owned|contradictor|ownership/i);
  });

  run('legacy asset: missing purchase data accepted with provenance explanation', async () => {
    const legacy = await machineService.createDraft(
      ACTOR(2),
      IDS.companyA,
      ownedDraft({
        serialNumber: 'LEGACY-1',
        receiptSource: 'EXISTING_ASSET',
        provenanceExplanation:
          'Acquired before digital records; original purchase invoice and supplier unavailable.',
        owned: {},
      }),
    );
    const doc = await makeAvailableDocument(IDS.companyA);
    await machineService.attachPhoto(ACTOR(2), IDS.companyA, legacy.id, { documentId: doc.id });
    const inv = await makeAvailableDocument(IDS.companyA, 'application/pdf');
    await machineService.attachDocument(ACTOR(2), IDS.companyA, legacy.id, {
      documentId: inv.id,
      documentTypeId: IDS.invoiceDocTypeId,
    });
    const submitted = await machineService.submit(ACTOR(2), IDS.companyA, legacy.id, {
      expectedVersion: legacy.version,
    });
    expect(submitted.status).toBe('SUBMITTED');
    // Financial data is absent — never invented.
    expect(submitted.purchaseAmount).toBeNull();
  });

  // ---------------------------------------------------------------
  // Download guard — sensitive evidence through the generic document path
  // ---------------------------------------------------------------
  run('download guard blocks sensitive machine evidence without the operation', async () => {
    const invoiceDocRow = await prisma.machineDocument.findFirst({
      where: { companyId: IDS.companyA, machineId },
    });
    expect(invoiceDocRow).not.toBeNull();
    const guard = makeMachineryDownloadGuard(
      prisma,
      async (actor, companyId, operationKey, candidateDeptIds) => {
        const out = new Set<string>();
        for (const deptId of candidateDeptIds) {
          try {
            await opSvc.assertMachineryOperationAtDepartment(actor, companyId, deptId, operationKey);
            out.add(deptId);
          } catch {
            // not effective
          }
        }
        return out;
      },
      makePrivilegedAdminProbe(prisma),
    );
    const docId = invoiceDocRow?.documentId ?? '';
    // Dept-A member — purchase-view is effective through membership: passes.
    await expect(guard(ACTOR(6), IDS.companyA, docId)).resolves.toBeUndefined();
    // Dept-B member with no operations at dept A — hard denial.
    await expect(guard(ACTOR(4), IDS.companyA, docId)).rejects.toThrow(/sensitive/i);
    // Disable PURCHASE_DETAILS_VIEW at dept A for principal 6 — membership no
    // longer saves them; the disable is respected even for members.
    const emp6 = empIds.get(6) ?? '';
    await opSvc.bulkSetEmployeeOperationStatus(
      ACTOR(1), IDS.companyA, emp6, ['MACHINERY_PURCHASE_DETAILS_VIEW'], 'INACTIVE', IDS.deptA,
    );
    try {
      await expect(guard(ACTOR(6), IDS.companyA, docId)).rejects.toThrow(/sensitive/i);
    } finally {
      await opSvc.bulkSetEmployeeOperationStatus(
        ACTOR(1), IDS.companyA, emp6, ['MACHINERY_PURCHASE_DETAILS_VIEW'], 'ACTIVE', IDS.deptA,
      );
    }
    // Privileged admin (active COMPANY_OWNER role assignment) — passes through
    // the explicit top-tier admin policy; ordinary company-wide READ does not count.
    await expect(guard(ACTOR(1), IDS.companyA, docId)).resolves.toBeUndefined();
    // Non-machine documents are untouched.
    const stray = await makeAvailableDocument(IDS.companyA);
    await expect(guard(ACTOR(6), IDS.companyA, stray.id)).resolves.toBeUndefined();
  });

  run('keyset pagination is stable across pages', async () => {
    // Create 3 extra machines then walk pages of size 2.
    const created: string[] = [];
    for (let i = 0; i < 3; i++) {
      const m = await machineService.createDraft(
        ACTOR(1),
        IDS.companyA,
        ownedDraft({ serialNumber: `PAGE-SER-${i}`, name: `Pager ${i}` }),
      );
      created.push(m.id);
    }
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const result = await machineService.list(ACTOR(1), IDS.companyA, {
        limit: 2,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      for (const item of result.items) seen.add((item as { id: string }).id);
      if (result.nextCursor === null) break;
      cursor = result.nextCursor;
    }
    expect(seen.size).toBeGreaterThanOrEqual(4);
  });

  // ---------------------------------------------------------------
  // Acceptance hardening — multi-link documents, lifecycle, identity
  // ---------------------------------------------------------------
  run('multi-link document: one permissive sensitive link never rescues a restrictive one', async () => {
    // Machine at dept B sharing ONE document as sensitive evidence with the
    // dept-A machine. Principal 6 holds purchase-view at dept A only — the
    // dept-B link must fail independently and dominate the outcome.
    const shared = await makeAvailableDocument(IDS.companyA);
    const machineB = await machineService.createDraft(
      ACTOR(4),
      IDS.companyA,
      ownedDraft({
        departmentId: IDS.deptB,
        siteId: IDS.siteB,
        serialNumber: 'MULTILINK-SER-1',
      }),
    );
    for (const mid of [machineId, machineB.id]) {
      await prisma.machineDocument.create({
        data: {
          companyId: IDS.companyA,
          machineId: mid,
          documentId: shared.id,
          documentTypeId: IDS.invoiceDocTypeId,
        },
      });
    }
    const guard = makeMachineryDownloadGuard(
      prisma,
      async (actor, companyId, operationKey, candidateDeptIds) => {
        const out = new Set<string>();
        for (const deptId of candidateDeptIds) {
          try {
            await opSvc.assertMachineryOperationAtDepartment(actor, companyId, deptId, operationKey);
            out.add(deptId);
          } catch {
            // not effective
          }
        }
        return out;
      },
      makePrivilegedAdminProbe(prisma),
    );
    // Principal 6 passes dept A but not dept B → denied overall.
    await expect(guard(ACTOR(6), IDS.companyA, shared.id)).rejects.toThrow(/sensitive/i);
    // Privileged admin (owner role) clears every link → passes.
    await expect(guard(ACTOR(1), IDS.companyA, shared.id)).resolves.toBeUndefined();
  });

  run('use-time lifecycle: future-dated membership grants nothing yet', async () => {
    const emp = await prisma.employee.create({
      data: {
        companyId: IDS.companyA,
        employeeCode: 'EMP-MOB-FUT',
        displayName: 'Future Member',
      },
    });
    const tomorrow = new Date(Date.now() + 86_400_000);
    await prisma.departmentMembership.create({
      data: {
        companyId: IDS.companyA,
        employeeId: emp.id,
        departmentId: IDS.deptA,
        isPrimary: false,
        startedAt: tomorrow,
      },
    });
    // Principal 3 has a second (future) membership at dept A — but their
    // primary membership is at dept A already active in the fixture. Use a
    // fresh principal-free probe instead: effectiveness for the NEW employee
    // must be empty because their only membership is future-dated.
    const ops = await opSvc.getEffectiveOperationsAtDepartment(IDS.companyA, emp.id, IDS.deptA);
    expect(ops).toHaveLength(0);
    await prisma.departmentMembership.deleteMany({ where: { companyId: IDS.companyA, employeeId: emp.id } });
    await prisma.employee.delete({ where: { id: emp.id } });
  });

  run('use-time lifecycle: ended membership is ineffective immediately', async () => {
    const emp = await prisma.employee.create({
      data: {
        companyId: IDS.companyA,
        employeeCode: 'EMP-MOB-END',
        displayName: 'Ended Member',
      },
    });
    await prisma.departmentMembership.create({
      data: {
        companyId: IDS.companyA,
        employeeId: emp.id,
        departmentId: IDS.deptA,
        isPrimary: false,
        startedAt: new Date(Date.now() - 10 * 86_400_000),
        endedAt: new Date(Date.now() - 86_400_000),
      },
    });
    const ops = await opSvc.getEffectiveOperationsAtDepartment(IDS.companyA, emp.id, IDS.deptA);
    expect(ops).toHaveLength(0);
    await prisma.departmentMembership.deleteMany({ where: { companyId: IDS.companyA, employeeId: emp.id } });
    await prisma.employee.delete({ where: { id: emp.id } });
  });

  run('use-time lifecycle: inactive machinery department fails closed', async () => {
    const dept = await prisma.department.findFirst({ where: { id: IDS.deptA } });
    expect(dept?.status).toBe('ACTIVE');
    await prisma.department.update({ where: { id: IDS.deptA }, data: { status: 'INACTIVE' } });
    try {
      const emp1 = empIds.get(1) ?? '';
      const ops = await opSvc.getEffectiveOperationsAtDepartment(IDS.companyA, emp1, IDS.deptA);
      expect(ops).toHaveLength(0);
      await expect(
        opSvc.assertMachineryOperationAtDepartment(ACTOR(2), IDS.companyA, IDS.deptA, 'MACHINERY_ASSET_UPDATE'),
      ).rejects.toThrow();
    } finally {
      await prisma.department.update({ where: { id: IDS.deptA }, data: { status: 'ACTIVE' } });
    }
  });

  run('rejoining does not restore intentionally disabled operations', async () => {
    const emp6 = empIds.get(6) ?? '';
    // Disable scoped, end the membership, delete it, then re-create it —
    // the scoped disable row is independent of membership lifecycle.
    await opSvc.bulkSetEmployeeOperationStatus(
      ACTOR(1), IDS.companyA, emp6, ['MACHINERY_ASSET_VIEW'], 'INACTIVE', IDS.deptA,
    );
    const membership = await prisma.departmentMembership.findFirst({
      where: { companyId: IDS.companyA, employeeId: emp6, departmentId: IDS.deptA },
    });
    expect(membership).not.toBeNull();
    await prisma.departmentMembership.delete({ where: { id: membership?.id ?? '' } });
    await prisma.departmentMembership.create({
      data: {
        companyId: IDS.companyA,
        employeeId: emp6,
        departmentId: IDS.deptA,
        isPrimary: true,
      },
    });
    const ops = await opSvc.getEffectiveOperationsAtDepartment(IDS.companyA, emp6, IDS.deptA);
    expect(ops).not.toContain('MACHINERY_ASSET_VIEW');
    // Other bundle operations remain effective — the disable was surgical.
    expect(ops.length).toBeGreaterThan(0);
    // Restore for subsequent tests.
    await opSvc.bulkSetEmployeeOperationStatus(
      ACTOR(1), IDS.companyA, emp6, ['MACHINERY_ASSET_VIEW'], 'ACTIVE', IDS.deptA,
    );
  });

  run('registered machine cannot enter the cancellation path; history survives deactivation', async () => {
    // Dedicated machine through the full pipeline — never shared state.
    const own = await machineService.createDraft(
      ACTOR(2),
      IDS.companyA,
      ownedDraft({ serialNumber: 'CANCELGUARD-SER-1' }),
    );
    const photoDoc = await makeAvailableDocument(IDS.companyA);
    await machineService.attachPhoto(ACTOR(2), IDS.companyA, own.id, { documentId: photoDoc.id });
    const invoiceDoc = await makeAvailableDocument(IDS.companyA, 'application/pdf');
    await machineService.attachDocument(ACTOR(2), IDS.companyA, own.id, {
      documentId: invoiceDoc.id,
      documentTypeId: IDS.invoiceDocTypeId,
    });
    const submitted = await machineService.submit(ACTOR(2), IDS.companyA, own.id, {
      expectedVersion: own.version,
    });
    const accepted = await machineService.acceptMachine(ACTOR(3), IDS.companyA, own.id, {
      expectedVersion: submitted.version,
    });
    expect(accepted.status).toBe('REGISTERED');

    // The draft-cancellation path is closed to registered machines.
    await expect(
      machineService.cancelMachine(ACTOR(2), IDS.companyA, own.id, {
        expectedVersion: accepted.version,
        reason: 'trying to erase a registered asset',
      }),
    ).rejects.toThrow(/cannot be cancelled/i);

    // Deactivate the register entry — identity, evidence, and submissions intact.
    const deactivated = await machineService.setRegisterState(ACTOR(2), IDS.companyA, own.id, {
      expectedVersion: accepted.version,
      registerState: 'DEACTIVATED_ENTRY',
      reason: 'asset sold — register entry closed',
    });
    expect(deactivated.registerState).toBe('DEACTIVATED_ENTRY');
    const after = await machineService.getDetail(ACTOR(1), IDS.companyA, own.id);
    expect(after.machine.id).toBe(own.id);
    expect(after.machine.code).toBe(own.code);
    expect(after.machine.status).toBe('REGISTERED');
    const submissions = await machineService.listSubmissions(ACTOR(1), IDS.companyA, own.id);
    expect(submissions.length).toBeGreaterThanOrEqual(1);
    const photos = await prisma.machinePhoto.count({ where: { companyId: IDS.companyA, machineId: own.id } });
    expect(photos).toBeGreaterThanOrEqual(1);
    const docs = await prisma.machineDocument.count({ where: { companyId: IDS.companyA, machineId: own.id } });
    expect(docs).toBeGreaterThanOrEqual(1);

    // Deactivation grants no permission to recreate the same physical asset.
    await expect(
      machineService.createDraft(
        ACTOR(2),
        IDS.companyA,
        ownedDraft({ serialNumber: 'cancelguard-ser-1' }),
      ),
    ).rejects.toThrow(/already exists/i);
  });
});
