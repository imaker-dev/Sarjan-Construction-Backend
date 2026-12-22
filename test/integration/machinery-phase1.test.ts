import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { OperationAssignmentService } from '../../src/modules/operation/assignment.js';
import { makeDepartmentRepos } from '../../src/modules/department/repository.js';
import { reconcileMachineryDepartmentOps } from '../../src/modules/setup/reconcile.js';
import {
  MACHINERY_OPERATION_BUNDLE_V1,
  MACHINERY_OPERATION_BUNDLE_CURRENT,
  MACHINERY_BUNDLE_VERSION,
} from '../../src/modules/setup/machinery-bundle.js';
import { resolveTestDbUrl } from './test-db-url.js';
import type { ActorContext } from '../../src/modules/organization/types.js';

// Machinery Phase 1 real-PostgreSQL verification — disposable target only
// (loopback :55432 / erp_test, enforced by resolveTestDbUrl). Covers what
// unit fakes cannot: the catalogue migration contents, the parameterized
// provisioning branch, partial unique indexes, the scope-aware upsert SQL,
// per-department resolution, and reconcile idempotency.
const url = resolveTestDbUrl(process.env.TEST_DATABASE_URL);
const run = url === null ? it.skip : it;

const ACTOR: ActorContext = { actorId: '00000000-0000-4000-8000-0000000000bb', actorType: 'USER' };
const AUTHORIZER = {
  assertPermission: async () => undefined,
  hasPermission: async () => true,
  delegationEnabled: async () => false,
  assertAnyScopePermission: async () => undefined,
};

const SENSITIVE = new Set([
  'MACHINERY_OPERATOR_SENSITIVE_DOCUMENT_VIEW',
  'MACHINERY_OPERATOR_ELIGIBILITY_VIEW',
  'MACHINERY_PURCHASE_DETAILS_VIEW',
  'MACHINERY_RENTAL_COST_VIEW',
  'MACHINERY_PAYMENT_STATUS_VIEW',
  'MACHINERY_MAINTENANCE_COST_REPORT_VIEW',
  'MACHINERY_RENTAL_COST_REPORT_VIEW',
  'MACHINERY_AUDIT_VIEW',
]);

const ALL_SCOPES = ['COMPANY', 'HEAD_OFFICE', 'PROJECT', 'SITE'];

let prisma: PrismaClient;
let pool: pg.Pool;
let svc: OperationAssignmentService;

const IDS = {
  company: '',
  projectA: '',
  siteA: '',
  siteB: '',
  deptMachA: '',
  deptMachB: '',
  deptSafety: '',
  empMember: '',
  principalMember: '',
};

async function cleanup() {
  const cid = IDS.company;
  if (cid === '') return;
  await prisma.employeeOperation.deleteMany({ where: { companyId: cid } });
  await prisma.departmentOperation.deleteMany({ where: { companyId: cid } });
  await prisma.departmentMembership.deleteMany({ where: { companyId: cid } });
  await prisma.department.deleteMany({ where: { companyId: cid } });
  await prisma.site.deleteMany({ where: { companyId: cid } });
  await prisma.project.deleteMany({ where: { companyId: cid } });
  await prisma.headOffice.deleteMany({ where: { companyId: cid } });
  await prisma.employee.deleteMany({ where: { companyId: cid } });
  await prisma.auditLog.deleteMany({ where: { companyId: cid } });
  await prisma.company.deleteMany({ where: { id: cid } });
  if (IDS.principalMember !== '') {
    await prisma.principal.deleteMany({ where: { id: IDS.principalMember } });
  }
}

beforeAll(async () => {
  if (url === null) return;
  pool = new pg.Pool({ connectionString: url });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  svc = new OperationAssignmentService(prisma, AUTHORIZER);

  const company = await prisma.company.create({
    data: { code: 'MACH-T1', name: 'Machinery Phase1 Test Co' },
  });
  IDS.company = company.id;
  const ho = await prisma.headOffice.create({
    data: { companyId: company.id, code: 'HO1', name: 'Main HO', isPrimary: true },
  });
  const projectA = await prisma.project.create({
    data: {
      companyId: company.id,
      headOfficeId: ho.id,
      code: 'MPA',
      name: 'Mach Project A',
      timezone: 'Asia/Kolkata',
    },
  });
  IDS.projectA = projectA.id;
  const siteA = await prisma.site.create({
    data: { companyId: company.id, projectId: projectA.id, code: 'MSA', name: 'Mach Site A' },
  });
  const siteB = await prisma.site.create({
    data: { companyId: company.id, projectId: projectA.id, code: 'MSB', name: 'Mach Site B' },
  });
  IDS.siteA = siteA.id;
  IDS.siteB = siteB.id;

  IDS.deptMachA = (
    await prisma.department.create({
      data: {
        companyId: company.id,
        scopeType: 'SITE',
        code: 'MCHA',
        name: 'Machinery A',
        status: 'ACTIVE',
        category: 'MACHINERY',
        siteId: siteA.id,
      },
    })
  ).id;
  IDS.deptMachB = (
    await prisma.department.create({
      data: {
        companyId: company.id,
        scopeType: 'SITE',
        code: 'MCHB',
        name: 'Machinery B',
        status: 'ACTIVE',
        category: 'MACHINERY',
        siteId: siteB.id,
      },
    })
  ).id;
  IDS.deptSafety = (
    await prisma.department.create({
      data: {
        companyId: company.id,
        scopeType: 'SITE',
        code: 'MSAF',
        name: 'Safety regression',
        status: 'ACTIVE',
        category: 'SAFETY',
        siteId: siteA.id,
      },
    })
  ).id;

  IDS.principalMember = (
    await prisma.principal.create({
      data: {
        loginId: 'mach-member@mach.test',
        loginIdType: 'EMAIL',
        type: 'USER',
        status: 'ACTIVE',
        passwordHash: 'fixture',
      },
    })
  ).id;
  IDS.empMember = (
    await prisma.employee.create({
      data: {
        companyId: company.id,
        principalId: IDS.principalMember,
        employeeCode: 'E-MACH',
        displayName: 'Mach Member',
      },
    })
  ).id;
  await prisma.departmentMembership.createMany({
    data: [
      { companyId: company.id, employeeId: IDS.empMember, departmentId: IDS.deptMachA },
      { companyId: company.id, employeeId: IDS.empMember, departmentId: IDS.deptMachB },
    ],
  });
});

afterAll(async () => {
  if (url === null) return;
  await cleanup();
  await prisma.$disconnect();
  await pool.end();
});

describe('machinery catalogue migration', () => {
  run('all 280 bundle keys exist exactly once with reviewed metadata', async () => {
    const rows = await prisma.operationCatalogueEntry.findMany({
      where: { key: { in: [...MACHINERY_OPERATION_BUNDLE_V1] } },
    });
    expect(rows).toHaveLength(MACHINERY_OPERATION_BUNDLE_V1.length);
    expect(new Set(rows.map((r) => r.key)).size).toBe(280);
    for (const row of rows) {
      expect(row.domain).toBe('MACHINERY');
      expect([...row.appliesTo].sort()).toEqual([...ALL_SCOPES].sort());
      expect(row.sensitive).toBe(SENSITIVE.has(row.key));
      // Sensitive keys must never be leadership-inheritable.
      if (row.sensitive) expect(row.leadershipInheritable).toBe(false);
    }
  });

  run('the seven legacy speculative keys remain in the catalogue untouched', async () => {
    const legacy = await prisma.operationCatalogueEntry.findMany({
      where: {
        key: {
          in: [
            'MACHINERY_ALLOCATION_REVIEW',
            'MACHINERY_BOOKING_REQUEST',
            'MACHINERY_CHECK_IN_OUT_RECORD',
            'MACHINERY_DAILY_LOG_SUBMIT',
            'MACHINERY_FUEL_RECORD',
            'MACHINERY_MAINTENANCE_REQUEST',
            'PROJECT_MACHINERY_REPORT_VIEW',
          ],
        },
      },
    });
    expect(legacy).toHaveLength(7);
    for (const row of legacy) {
      expect(MACHINERY_OPERATION_BUNDLE_V1).not.toContain(row.key);
    }
  });
});

describe('machinery provisioning (parameterized bundle branch)', () => {
  run('seeding a machinery department writes exactly the current-version bundle', async () => {
    await prisma.$transaction(async (tx) => {
      const repos = makeDepartmentRepos(tx);
      const count = await repos.departments.seedDefaultOperations(
        IDS.company,
        IDS.deptMachA,
        'SITE',
        'MACHINERY',
      );
      expect(count).toBe(MACHINERY_OPERATION_BUNDLE_CURRENT.length);
      // Dept B carries the same bundle — later resolution/isolation tests
      // depend on membership inheritance at both sites.
      const countB = await repos.departments.seedDefaultOperations(
        IDS.company,
        IDS.deptMachB,
        'SITE',
        'MACHINERY',
      );
      expect(countB).toBe(MACHINERY_OPERATION_BUNDLE_CURRENT.length);
    });
    const rows = await prisma.departmentOperation.findMany({
      where: { companyId: IDS.company, departmentId: IDS.deptMachA },
    });
    expect(rows).toHaveLength(MACHINERY_OPERATION_BUNDLE_CURRENT.length);
    const keys = new Set(rows.map((r) => r.operationKey));
    for (const key of MACHINERY_OPERATION_BUNDLE_V1) expect(keys.has(key)).toBe(true);
  });

  run('seeding a safety department writes zero machinery keys (regression)', async () => {
    await prisma.$transaction(async (tx) => {
      const repos = makeDepartmentRepos(tx);
      await repos.departments.seedDefaultOperations(IDS.company, IDS.deptSafety, 'SITE', 'SAFETY');
    });
    const mach = await prisma.departmentOperation.count({
      where: {
        companyId: IDS.company,
        departmentId: IDS.deptSafety,
        operationKey: { startsWith: 'MACHINERY_' },
      },
    });
    expect(mach).toBe(0);
    const total = await prisma.departmentOperation.count({
      where: { companyId: IDS.company, departmentId: IDS.deptSafety },
    });
    expect(total).toBeGreaterThan(0);
  });
});

describe('scoped override rows — partial unique index semantics', () => {
  const KEY = 'MACHINERY_FUEL_ISSUE_RECORD';

  run('global and scoped rows for the same key coexist; re-upsert is idempotent', async () => {
    await prisma.employeeOperation.deleteMany({ where: { companyId: IDS.company } });
    // Global row (departmentId NULL).
    await svc.revokeEmployeeOperation(ACTOR, IDS.company, IDS.empMember, KEY);
    // Scoped rows at two departments — must not collide with the global row
    // or each other under the partial unique indexes.
    await svc.revokeEmployeeOperation(ACTOR, IDS.company, IDS.empMember, KEY, IDS.deptMachA);
    await svc.revokeEmployeeOperation(ACTOR, IDS.company, IDS.empMember, KEY, IDS.deptMachB);
    // Flipping status re-uses the same upsert path — updates in place with no
    // duplicates and no uniqueness violations. (A repeated identical revoke is
    // deliberately rejected as a domain no-op — covered by the API tests.)
    await svc.toggleEmployeeOperationStatus(ACTOR, IDS.company, IDS.empMember, KEY, 'ACTIVE');
    await svc.revokeEmployeeOperation(ACTOR, IDS.company, IDS.empMember, KEY);
    await svc.toggleEmployeeOperationStatus(
      ACTOR,
      IDS.company,
      IDS.empMember,
      KEY,
      'ACTIVE',
      IDS.deptMachA,
    );
    await svc.revokeEmployeeOperation(ACTOR, IDS.company, IDS.empMember, KEY, IDS.deptMachA);
    const rows = await prisma.employeeOperation.findMany({
      where: { companyId: IDS.company, employeeId: IDS.empMember, operationKey: KEY },
    });
    expect(rows).toHaveLength(3);
    expect(rows.filter((r) => r.departmentId === null)).toHaveLength(1);
    expect(rows.filter((r) => r.departmentId !== null)).toHaveLength(2);
  });

  run('concurrent upserts never violate uniqueness or abort the transaction', async () => {
    await prisma.employeeOperation.deleteMany({ where: { companyId: IDS.company } });
    await Promise.all(
      Array.from({ length: 6 }, () =>
        svc.revokeEmployeeOperation(ACTOR, IDS.company, IDS.empMember, KEY, IDS.deptMachA),
      ),
    );
    const rows = await prisma.employeeOperation.findMany({
      where: {
        companyId: IDS.company,
        employeeId: IDS.empMember,
        operationKey: KEY,
        departmentId: IDS.deptMachA,
      },
    });
    expect(rows).toHaveLength(1);
  });
});

describe('per-department resolution against real SQL', () => {
  const KEY = 'MACHINERY_FUEL_ISSUE_RECORD';

  run('scoped disable suppresses only the target department; union still misleads', async () => {
    await prisma.employeeOperation.deleteMany({ where: { companyId: IDS.company } });
    // Member inherits the full bundle at both machinery sites.
    expect(
      await svc.getEffectiveOperationsAtDepartment(IDS.company, IDS.empMember, IDS.deptMachA),
    ).toContain(KEY);
    expect(
      await svc.getEffectiveOperationsAtDepartment(IDS.company, IDS.empMember, IDS.deptMachB),
    ).toContain(KEY);

    await svc.revokeEmployeeOperation(ACTOR, IDS.company, IDS.empMember, KEY, IDS.deptMachA);
    expect(
      await svc.getEffectiveOperationsAtDepartment(IDS.company, IDS.empMember, IDS.deptMachA),
    ).not.toContain(KEY);
    expect(
      await svc.getEffectiveOperationsAtDepartment(IDS.company, IDS.empMember, IDS.deptMachB),
    ).toContain(KEY);
    // The union retains the key via site B — proof that authorization must
    // evaluate the target department, never the global union.
    expect(await svc.getEffectiveOperations(IDS.company, IDS.empMember)).toContain(KEY);
  });

  run('a global INACTIVE row dominates at every department', async () => {
    await prisma.employeeOperation.deleteMany({ where: { companyId: IDS.company } });
    await svc.revokeEmployeeOperation(ACTOR, IDS.company, IDS.empMember, KEY);
    expect(
      await svc.getEffectiveOperationsAtDepartment(IDS.company, IDS.empMember, IDS.deptMachA),
    ).not.toContain(KEY);
    expect(
      await svc.getEffectiveOperationsAtDepartment(IDS.company, IDS.empMember, IDS.deptMachB),
    ).not.toContain(KEY);
  });

  run('machinery enforcement evaluates the target department end-to-end', async () => {
    await prisma.employeeOperation.deleteMany({ where: { companyId: IDS.company } });
    const memberActor: ActorContext = { actorId: IDS.principalMember, actorType: 'USER' };
    await expect(
      svc.assertMachineryOperationAtDepartment(memberActor, IDS.company, IDS.deptMachA, KEY),
    ).resolves.toBeUndefined();
    await svc.revokeEmployeeOperation(ACTOR, IDS.company, IDS.empMember, KEY, IDS.deptMachA);
    await expect(
      svc.assertMachineryOperationAtDepartment(memberActor, IDS.company, IDS.deptMachA, KEY),
    ).rejects.toMatchObject({ code: 'OPERATION_NOT_ASSIGNED' });
    await expect(
      svc.assertMachineryOperationAtDepartment(memberActor, IDS.company, IDS.deptMachB, KEY),
    ).resolves.toBeUndefined();
    // Non-machinery target — no-op.
    await expect(
      svc.assertMachineryOperationAtDepartment(memberActor, IDS.company, IDS.deptSafety, KEY),
    ).resolves.toBeUndefined();
  });
});

describe('machinery reconcile — idempotent, additive, override-preserving', () => {
  run('backfills missing rows only; preserves disables and employee overrides', async () => {
    await prisma.employeeOperation.deleteMany({ where: { companyId: IDS.company } });
    // Baseline: reconcile once so BOTH machinery departments carry the full
    // bundle (dept B was never provisioned in this suite) — later counts then
    // measure only the deliberate damage repair on dept A.
    await prisma.$transaction((tx) => reconcileMachineryDepartmentOps(tx));
    const before = await prisma.departmentOperation.count({
      where: { companyId: IDS.company, departmentId: IDS.deptMachA },
    });
    expect(before).toBe(MACHINERY_OPERATION_BUNDLE_CURRENT.length);

    // Damage: delete three rows, disable a fourth — an intentional disable.
    const victim = await prisma.departmentOperation.findMany({
      where: { companyId: IDS.company, departmentId: IDS.deptMachA },
      take: 4,
    });
    const [d1, d2, d3, d4] = victim.map((v) => v.operationKey);
    await prisma.departmentOperation.deleteMany({
      where: {
        companyId: IDS.company,
        departmentId: IDS.deptMachA,
        operationKey: { in: [d1 ?? '', d2 ?? '', d3 ?? ''] },
      },
    });
    await prisma.departmentOperation.updateMany({
      where: { companyId: IDS.company, departmentId: IDS.deptMachA, operationKey: d4 ?? '' },
      data: { status: 'INACTIVE' },
    });
    // An employee-level override — reconcile must never touch it.
    await prisma.employeeOperation.create({
      data: {
        companyId: IDS.company,
        employeeId: IDS.empMember,
        operationKey: d1 ?? 'MACHINERY_FUEL_ISSUE_RECORD',
        departmentId: IDS.deptMachA,
        status: 'INACTIVE',
      },
    });

    const added = await prisma.$transaction((tx) => reconcileMachineryDepartmentOps(tx));
    // Exactly the 3 deleted rows return — nothing else is written.
    expect(added).toBe(3);
    const after = await prisma.departmentOperation.findMany({
      where: { companyId: IDS.company, departmentId: IDS.deptMachA },
    });
    expect(after).toHaveLength(MACHINERY_OPERATION_BUNDLE_CURRENT.length);
    expect(after.find((r) => r.operationKey === d4)?.status).toBe('INACTIVE');
    const override = await prisma.employeeOperation.findFirst({
      where: { companyId: IDS.company, employeeId: IDS.empMember },
    });
    expect(override?.status).toBe('INACTIVE');

    // Second run — fully idempotent.
    const again = await prisma.$transaction((tx) => reconcileMachineryDepartmentOps(tx));
    expect(again).toBe(0);
  });

  run('never deletes non-bundle grants (legacy keys survive reconciliation)', async () => {
    await prisma.departmentOperation.create({
      data: {
        companyId: IDS.company,
        departmentId: IDS.deptMachA,
        operationKey: 'MACHINERY_BOOKING_REQUEST', // legacy speculative key
      },
    });
    await prisma.$transaction((tx) => reconcileMachineryDepartmentOps(tx));
    const legacy = await prisma.departmentOperation.findFirst({
      where: {
        companyId: IDS.company,
        departmentId: IDS.deptMachA,
        operationKey: 'MACHINERY_BOOKING_REQUEST',
      },
    });
    expect(legacy).not.toBeNull();
  });
});

describe('bundle constant integrity', () => {
  it('the versioned constant is exactly 280 unique keys', () => {
    expect(MACHINERY_BUNDLE_VERSION).toBe(1);
    expect(MACHINERY_OPERATION_BUNDLE_V1).toHaveLength(280);
    expect(new Set(MACHINERY_OPERATION_BUNDLE_V1).size).toBe(280);
    for (const key of MACHINERY_OPERATION_BUNDLE_V1) {
      expect(key.startsWith('MACHINERY_')).toBe(true);
    }
  });
});
