import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { PlatformService } from '../../src/modules/platform/service.js';
import { PrismaPlatformUnitOfWork } from '../../src/modules/platform/repository.js';
import { MachineHealthService } from '../../src/modules/machinery/health/service.js';
import { MachineLibraryProvisioningService } from '../../src/modules/machinery/health/provisioning.js';
import { MachineryScopedCategoryService } from '../../src/modules/machinery/scoped-category-service.js';
import { STARTER_LIBRARY } from '../../src/modules/machinery/health/library.js';
import { resolveTestDbUrl } from './test-db-url.js';
import type { ActorContext } from '../../src/modules/organization/types.js';
import type { ScopeTarget } from '../../src/modules/access-control/service.js';

// Machine library provisioning — real-PostgreSQL verification on the
// disposable target only. Covers automatic onboarding provisioning, the
// coherent resolve-or-create import flow, orphan repair through recorded
// library provenance, retry/concurrency idempotency, PI/PD scoped
// availability and local categories, removal semantics, weakening
// protection through configuration paths, and upgrade adoption.
const url = resolveTestDbUrl(process.env.TEST_DATABASE_URL);
const run = url === null ? it.skip : it;

const req = <T>(v: T | null | undefined): T => {
  if (v === null || v === undefined) throw new Error('unexpected nullish in test');
  return v;
};

type GrantMap = Map<string, Set<string>>;
function makeAuthorizer(grants: GrantMap) {
  const holds = (pid: string, key: string, target?: ScopeTarget): boolean => {
    const g = grants.get(pid);
    if (g === undefined) return false;
    if (g.has('*')) return true;
    if (g.has(key)) return true;
    if (target?.scopeType === 'SITE') return g.has(`${key}@${target.scopeId}`);
    if (target?.scopeType === 'PROJECT') return g.has(`${key}@proj:${target.scopeId}`);
    return false;
  };
  return {
    assertPermission: async (pid: string, key: string, target: ScopeTarget) => {
      if (!holds(pid, key, target)) throw new Error(`PERMISSION_DENIED ${key}`);
    },
    hasPermission: async (pid: string, key: string, target: ScopeTarget) => holds(pid, key, target),
    assertAnyScopePermission: async () => undefined,
    resolveReadableScopes: async () => null,
    delegationEnabled: async (companyId: string, flag: string) =>
      grants.get(`delegation:${companyId}`)?.has(flag) ?? false,
  };
}

const pid = (n: number) => `00000000-0000-4000-8000-00000000${String(n).padStart(4, '0')}`;
const ACTOR = (n: number): ActorContext => ({ actorId: pid(n), actorType: 'USER' });

// 1 — company admin (company-wide '*')
// 4 — PI with scoped machinery-category authority at project A
// 5 — company B user
// 7 — reviewer/admin second principal

let prisma!: PrismaClient;
let pool!: pg.Pool;
let platform: PlatformService;
let health: MachineHealthService;
let provisioning: MachineLibraryProvisioningService;
let scopedCategories: MachineryScopedCategoryService;
let grants: GrantMap;

const LIB_TOTAL_CATEGORIES = STARTER_LIBRARY.categories.length;
const LIB_TOTAL_TEMPLATES = STARTER_LIBRARY.categories.reduce(
  (n, c) => n + c.checklistTemplates.length,
  0,
);

async function seedOrgCompany(code: string) {
  const r = await seedCompany(code, true);
  return r as {
    company: { id: string };
    project: { id: string };
    site: { id: string };
    dept: { id: string };
  };
}

async function seedCompany(code: string, withOrg = true) {
  const company = await prisma.company.create({ data: { code, name: `Co ${code}` } });
  if (withOrg) {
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
    const site = await prisma.site.create({
      data: { companyId: company.id, projectId: project.id, code: 'SA1', name: 'Site A1' },
    });
    const { MACHINERY_OPERATION_BUNDLE_CURRENT } =
      await import('../../src/modules/setup/machinery-bundle.js');
    const dept = await prisma.department.create({
      data: {
        companyId: company.id,
        scopeType: 'SITE',
        siteId: site.id,
        code: 'MCH-A1',
        name: 'Machinery A1',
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
    return { company, ho, project, site, dept };
  }
  return { company };
}

beforeAll(async () => {
  if (url === null) return;
  pool = new pg.Pool({ connectionString: url });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  grants = new Map();
  const authorizer = makeAuthorizer(grants);
  health = new MachineHealthService(
    prisma,
    authorizer,
    async () => undefined,
    async (_a: unknown, _c: string, _o: string, deptIds: string[]) => new Set<string>(deptIds),
  );
  provisioning = new MachineLibraryProvisioningService(prisma, authorizer);
  scopedCategories = new MachineryScopedCategoryService(
    prisma,
    authorizer,
    authorizer.delegationEnabled,
  );
  platform = new PlatformService(
    new PrismaPlatformUnitOfWork(prisma),
    'http://localhost:3000',
    undefined,
    false,
    (tx, params) =>
      provisioning
        .provisionCompanyLibraryInTx(tx as never, {
          companyId: params.companyId,
          actorPrincipalId: params.actorPrincipalId,
          mode: 'ONBOARDING',
        })
        .then(() => undefined),
  );

  for (const n of [1, 4, 5, 7]) {
    await prisma.principal.upsert({
      where: { loginId: `mlp-user-${n}@test.local` },
      update: {},
      create: {
        id: pid(n),
        type: 'USER',
        status: 'ACTIVE',
        loginId: `mlp-user-${n}@test.local`,
        loginIdType: 'EMAIL',
        passwordHash: 'x-test-hash',
      },
    });
  }
  grants.set(pid(1), new Set(['*']));
  grants.set(pid(7), new Set(['*']));
});

afterAll(async () => {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- skip mode leaves these unassigned
  if (prisma) await prisma.$disconnect();
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- skip mode leaves these unassigned
  if (pool) await pool.end();
});

describe('machine library provisioning (erp_test)', () => {
  // ------------------------------------------------------------------
  // R1 — automatic onboarding provisioning
  // ------------------------------------------------------------------
  run(
    'REPRO: a newly created tenant receives library categories + checklist drafts automatically',
    async () => {
      const created = await platform.createCompanyWithAdmin(ACTOR(1), {
        companyCode: 'MLP-T1',
        companyName: 'Provisioned Tenant',
        adminLoginId: 'mlp-t1-admin@test.local',
        adminDisplayName: 'T1 Admin',
      });
      const categories = await prisma.machineryCategory.count({
        where: { companyId: created.companyId },
      });
      // exact count derives from the library, never hard-coded expectations
      expect(categories).toBe(LIB_TOTAL_CATEGORIES);
      const templates = await prisma.machineChecklistTemplate.count({
        where: { companyId: created.companyId, libraryKey: 'sarjan-starter' },
      });
      expect(templates).toBe(LIB_TOTAL_TEMPLATES);
      // every imported template is DRAFT — nothing implies inspection passage
      const nonDraft = await prisma.machineChecklistTemplate.count({
        where: {
          companyId: created.companyId,
          libraryKey: 'sarjan-starter',
          status: { not: 'DRAFT' },
        },
      });
      expect(nonDraft).toBe(0);
      // every template is linked to a real category — never orphaned
      const orphaned = await prisma.machineChecklistTemplate.count({
        where: {
          companyId: created.companyId,
          scopeLevel: 'CATEGORY',
          libraryKey: 'sarjan-starter',
          categoryId: null,
        },
      });
      expect(orphaned).toBe(0);
      // provisioning state is COMPLETE and auditable
      const state = await prisma.machineLibraryProvisioning.findUnique({
        where: { companyId: created.companyId },
      });
      expect(req(state).status).toBe('COMPLETED');
      expect(req(state).libraryVersion).toBe(STARTER_LIBRARY.libraryVersion);
    },
  );

  run('REPRO: the platform company is never provisioned', async () => {
    const platformCo = await prisma.company.findFirst({ where: { isPlatform: true } });
    if (platformCo === null) return; // no platform company in this fixture DB — nothing to prove against
    await expect(provisioning.provisionCompany(platformCo.id, pid(1), 'RECONCILE')).rejects.toThrow(
      /platform/i,
    );
  });

  // ------------------------------------------------------------------
  // R2 — the import gap: resolve-or-create, never orphan
  // ------------------------------------------------------------------
  run(
    'REPRO: import into a tenant missing categories never creates orphaned CATEGORY templates',
    async () => {
      const { company } = await seedCompany('MLP-T2');
      // the historical defect: import ran without creating categories first
      const result = await health.importLibrary(ACTOR(1), company.id, {});
      expect(result.importedCount).toBeGreaterThan(0);
      const orphans = await prisma.machineChecklistTemplate.findMany({
        where: { companyId: company.id, scopeLevel: 'CATEGORY', categoryId: null },
        select: { id: true, key: true },
      });
      // FAILS at baseline: the legacy import leaves categoryId null
      expect(orphans).toEqual([]);
      const linked = await prisma.machineChecklistTemplate.count({
        where: { companyId: company.id, libraryKey: 'sarjan-starter', categoryId: { not: null } },
      });
      expect(linked).toBe(result.importedCount);
      // the categories themselves exist with library provenance
      const cats = await prisma.machineryCategory.count({
        where: { companyId: company.id, libraryKey: 'sarjan-starter' },
      });
      expect(cats).toBe(LIB_TOTAL_CATEGORIES);
    },
  );

  // ------------------------------------------------------------------
  // R3 — orphan repair through recorded provenance, never name-guessing
  // ------------------------------------------------------------------
  run(
    'REPRO: reconciliation repairs orphaned imports through recorded library provenance',
    async () => {
      const { company } = await seedCompany('MLP-T3');
      // simulate the legacy defect: an orphaned template with provenance
      const libCat = req(STARTER_LIBRARY.categories.find((c) => c.key === 'EARTHMOVING'));
      const tpl = req(libCat.checklistTemplates.find((t) => t.purpose === 'INITIAL_RECEIPT'));
      // legacy orphans predate the database boundary — recreate that exact
      // world: lift the constraint, insert the orphan, restore the boundary.
      await prisma.$executeRawUnsafe(
        'ALTER TABLE "MachineChecklistTemplate" DROP CONSTRAINT "MachineChecklistTemplate_category_scope_requires_category"',
      );
      const orphan = await prisma.machineChecklistTemplate.create({
        data: {
          companyId: company.id,
          key: 'lib_earthmoving_orphaned_legacy',
          name: 'Legacy orphan',
          purpose: tpl.purpose,
          scopeLevel: 'CATEGORY',
          categoryId: null,
          libraryKey: 'sarjan-starter',
          libraryVersion: '1.0.0',
          libraryTemplateKey: tpl.key,
          status: 'DRAFT',
        },
      });
      await prisma.$executeRawUnsafe(
        `ALTER TABLE "MachineChecklistTemplate" ADD CONSTRAINT "MachineChecklistTemplate_category_scope_requires_category" CHECK ("scopeLevel" <> 'CATEGORY' OR "categoryId" IS NOT NULL) NOT VALID`,
      );
      const outcome = await provisioning.reconcileCompany(ACTOR(1), company.id, {});
      expect(outcome.relinkedOrphans).toBeGreaterThanOrEqual(1);
      const repaired = await prisma.machineChecklistTemplate.findUnique({
        where: { id: orphan.id },
      });
      expect(req(repaired).categoryId).not.toBeNull();
      // the re-linked target is the EARTHMOVING library category of THIS company
      const cat = await prisma.machineryCategory.findFirst({
        where: { companyId: company.id, libraryCategoryKey: 'EARTHMOVING' },
      });
      expect(req(repaired).categoryId).toBe(req(cat).id);
    },
  );

  // ------------------------------------------------------------------
  // R4 — retry + concurrency safety
  // ------------------------------------------------------------------
  run(
    'REPRO: repeated and concurrent provisioning never duplicates categories or templates',
    async () => {
      const { company } = await seedCompany('MLP-T4');
      const [a, b] = await Promise.allSettled([
        provisioning.provisionCompany(company.id, pid(1), 'RECONCILE'),
        provisioning.provisionCompany(company.id, pid(7), 'RECONCILE'),
      ]);
      // concurrent runs: both may report success (idempotent) or one may cleanly
      // conflict — but never partial duplication
      expect([a.status, b.status]).not.toEqual(['rejected', 'rejected']);
      await provisioning.provisionCompany(company.id, pid(1), 'RECONCILE');
      const catCount = await prisma.machineryCategory.count({ where: { companyId: company.id } });
      expect(catCount).toBe(LIB_TOTAL_CATEGORIES);
      const tplCount = await prisma.machineChecklistTemplate.count({
        where: { companyId: company.id, libraryKey: 'sarjan-starter' },
      });
      expect(tplCount).toBe(LIB_TOTAL_TEMPLATES);
    },
  );

  // ------------------------------------------------------------------
  // R5 — PI/PD scoped availability: disable inside boundary only
  // ------------------------------------------------------------------
  run(
    'PI disables a shared category inside their site — sibling scope and company category unaffected',
    async () => {
      const { company, project, site } = await seedOrgCompany('MLP-T5');
      await provisioning.provisionCompany(company.id, pid(1), 'RECONCILE');
      const cat = req(
        await prisma.machineryCategory.findFirst({
          where: { companyId: company.id, libraryCategoryKey: 'EARTHMOVING' },
        }),
      );
      // delegation switch ON for this company; PI (pid 4) holds the permission at the SITE scope
      grants.set('delegation:' + company.id, new Set(['machineryCategoryManage']));
      grants.set(pid(4), new Set([`MACHINERY_CATEGORY_CONFIGURE@${site.id}`]));
      const row = await scopedCategories.setCategoryAvailability(ACTOR(4), company.id, cat.id, {
        scopeType: 'SITE',
        projectId: project.id,
        siteId: site.id,
        state: 'DISABLED',
        reason: 'Earthmoving subcontractor demobilized from this site',
      });
      expect(row.state).toBe('DISABLED');
      const effective = await scopedCategories.resolveEffectiveAvailability(company.id, cat.id, {
        projectId: project.id,
        siteId: site.id,
      });
      expect(effective.available).toBe(false);
      expect(effective.basis).toBe('SITE_DISABLE');
      // the company category itself is untouched
      const after = req(await prisma.machineryCategory.findUnique({ where: { id: cat.id } }));
      expect(after.status).not.toBe('ARCHIVED');
      // reconciliation never revives the explicit local disable
      await provisioning.reconcileCompany(ACTOR(1), company.id, {});
      const stillDisabled = await scopedCategories.resolveEffectiveAvailability(
        company.id,
        cat.id,
        {
          projectId: project.id,
          siteId: site.id,
        },
      );
      expect(stillDisabled.available).toBe(false);
    },
  );

  run('PI cannot set availability without the delegation switch or out of scope', async () => {
    const { company, project, site } = await seedOrgCompany('MLP-T6');
    await provisioning.provisionCompany(company.id, pid(1), 'RECONCILE');
    const cat = req(
      await prisma.machineryCategory.findFirst({
        where: { companyId: company.id, libraryCategoryKey: 'EARTHMOVING' },
      }),
    );
    // no delegation switch — fail closed even with the scoped permission
    grants.set(pid(4), new Set([`MACHINERY_CATEGORY_CONFIGURE@${site.id}`]));
    await expect(
      scopedCategories.setCategoryAvailability(ACTOR(4), company.id, cat.id, {
        scopeType: 'SITE',
        projectId: project.id,
        siteId: site.id,
        state: 'DISABLED',
        reason: 'Attempt without delegation switch enabled',
      }),
    ).rejects.toThrow(/DELEGATION_DISABLED|delegat/i);
    // switch ON but permission missing at the scope
    grants.set('delegation:' + company.id, new Set(['machineryCategoryManage']));
    grants.set(pid(5), new Set([]));
    await expect(
      scopedCategories.setCategoryAvailability(ACTOR(5), company.id, cat.id, {
        scopeType: 'SITE',
        projectId: project.id,
        siteId: site.id,
        state: 'DISABLED',
        reason: 'Attempt without any scoped permission held',
      }),
    ).rejects.toThrow(/PERMISSION_DENIED|Forbidden/i);
  });

  // ------------------------------------------------------------------
  // R6 — local categories: creation inside boundary, cross-tenant isolation
  // ------------------------------------------------------------------
  run('PI creates a local category that stays inside its origin boundary', async () => {
    const { company, project, site } = await seedOrgCompany('MLP-T7');
    grants.set('delegation:' + company.id, new Set(['machineryCategoryManage']));
    grants.set(pid(4), new Set([`MACHINERY_CATEGORY_CONFIGURE@${site.id}`]));
    const created = await scopedCategories.createLocalCategory(ACTOR(4), company.id, {
      key: 'tunnel-boring-machines',
      name: 'Tunnel boring machines',
      descriptor: { fields: [] },
      scopeType: 'SITE',
      projectId: project.id,
      siteId: site.id,
    });
    expect(created.originType).toBe('SITE');
    expect(created.originSiteId).toBe(site.id);
    expect(created.status).toBe('DRAFT');
    // a machine at a DIFFERENT site can never pin it — origin boundary enforcement
    const otherSite = await prisma.site.create({
      data: { companyId: company.id, projectId: project.id, code: 'SA2', name: 'Site A2' },
    });
    await expect(
      scopedCategories.assertCategoryUsableAtLocation(
        company.id,
        {
          id: created.id,
          originType: created.originType,
          originProjectId: created.originProjectId,
          originSiteId: created.originSiteId,
        },
        { projectId: project.id, siteId: otherSite.id },
      ),
    ).rejects.toThrow(/local to a different site/i);
    // and the category never appears in another company
    const other = await seedCompany('MLP-T7B', false);
    const cross = await prisma.machineryCategory.findFirst({
      where: { companyId: other.company.id, key: 'tunnel-boring-machines' },
    });
    expect(cross).toBeNull();
  });

  run('site/project chain mismatch is rejected', async () => {
    const { company, project } = await seedOrgCompany('MLP-T8');
    grants.set('delegation:' + company.id, new Set(['machineryCategoryManage']));
    const stray = await prisma.site.create({
      data: { companyId: company.id, projectId: project.id, code: 'SA9', name: 'Stray' },
    });
    // authority is evaluated before the chain check — PI must hold the grant at
    // the stray site's scope for evaluation to reach the chain validation.
    grants.set(
      pid(4),
      new Set([
        'MACHINERY_CATEGORY_CONFIGURE@proj:' + project.id,
        'MACHINERY_CATEGORY_CONFIGURE@' + stray.id,
      ]),
    );
    // claim the site belongs to a different project — must fail
    const otherProject = await prisma.project.create({
      data: {
        companyId: company.id,
        headOfficeId: req(await prisma.headOffice.findFirst({ where: { companyId: company.id } }))
          .id,
        code: 'PB',
        name: 'Project B',
        timezone: 'Asia/Kolkata',
      },
    });
    await expect(
      scopedCategories.createLocalCategory(ACTOR(4), company.id, {
        key: 'chain-mismatch-cat',
        name: 'Chain mismatch',
        descriptor: { fields: [] },
        scopeType: 'SITE',
        projectId: otherProject.id,
        siteId: stray.id,
      }),
    ).rejects.toThrow(/does not belong/i);
  });

  // ------------------------------------------------------------------
  // R7 — archival preserves history; company categories not locally archivable
  // ------------------------------------------------------------------
  run(
    'scoped archive preserves machine history; company categories refuse local archival',
    async () => {
      const { company, project, site } = await seedOrgCompany('MLP-T9');
      grants.set('delegation:' + company.id, new Set(['machineryCategoryManage']));
      grants.set(pid(4), new Set([`MACHINERY_CATEGORY_CONFIGURE@${site.id}`]));
      const local = await scopedCategories.createLocalCategory(ACTOR(4), company.id, {
        key: 'site-crushers',
        name: 'Site crushers',
        descriptor: { fields: [] },
        scopeType: 'SITE',
        projectId: project.id,
        siteId: site.id,
      });
      // wrong version → optimistic concurrency conflict
      await expect(
        scopedCategories.archiveCategoryScoped(ACTOR(4), company.id, local.id, {
          expectedVersion: 99,
          reason: 'Wrong version must conflict cleanly',
        }),
      ).rejects.toThrow(/record changed|conflict|version/i);
      const archived = await scopedCategories.archiveCategoryScoped(
        ACTOR(4),
        company.id,
        local.id,
        {
          expectedVersion: local.version,
          reason: 'TBM-equivalent scope completed on this site',
        },
      );
      expect(req(archived).status).toBe('ARCHIVED');
      // the row still exists — never physically deleted
      expect(await prisma.machineryCategory.findUnique({ where: { id: local.id } })).not.toBeNull();
      // company library categories refuse the scoped path
      await provisioning.provisionCompany(company.id, pid(1), 'RECONCILE');
      const shared = req(
        await prisma.machineryCategory.findFirst({
          where: { companyId: company.id, libraryCategoryKey: 'EARTHMOVING' },
        }),
      );
      await expect(
        scopedCategories.archiveCategoryScoped(ACTOR(4), company.id, shared.id, {
          expectedVersion: shared.version,
          reason: 'PI attempting to archive a company-wide category',
        }),
      ).rejects.toThrow(/COMPANY_CATEGORY_NOT_LOCAL|company-wide/i);
    },
  );

  // ------------------------------------------------------------------
  // R8 — database boundary: invalid category configuration fails closed
  // ------------------------------------------------------------------
  run('the database rejects brand-new orphaned CATEGORY templates', async () => {
    const { company } = await seedCompany('MLP-T10');
    await expect(
      prisma.machineChecklistTemplate.create({
        data: {
          companyId: company.id,
          key: 'boundary-proof-orphan',
          name: 'Must never persist',
          purpose: 'PRE_USE',
          scopeLevel: 'CATEGORY',
          categoryId: null,
          status: 'DRAFT',
        },
      }),
    ).rejects.toThrow(/category_scope_requires_category|violates check/i);
  });

  // ------------------------------------------------------------------
  // R9 — drafts never imply inspection clearance; customization survives
  // ------------------------------------------------------------------
  run(
    'provisioned content is all draft and locally-modified rows survive reconciliation',
    async () => {
      const { company } = await seedCompany('MLP-T11');
      await provisioning.provisionCompany(company.id, pid(1), 'RECONCILE');
      const published = await prisma.machineChecklistTemplate.count({
        where: { companyId: company.id, status: 'PUBLISHED' },
      });
      expect(published).toBe(0);
      // mark one locally modified — reconciliation must never overwrite it
      const tpl = req(
        await prisma.machineChecklistTemplate.findFirst({
          where: { companyId: company.id, libraryKey: 'sarjan-starter' },
        }),
      );
      await prisma.machineChecklistTemplate.update({
        where: { id: tpl.id },
        data: { locallyModified: true, name: 'Locally customized name' },
      });
      await provisioning.reconcileCompany(ACTOR(1), company.id, {});
      const after = req(
        await prisma.machineChecklistTemplate.findUnique({ where: { id: tpl.id } }),
      );
      expect(after.name).toBe('Locally customized name');
      expect(after.locallyModified).toBe(true);
    },
  );
});
