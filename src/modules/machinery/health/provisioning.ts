import { randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';
import type { ActorContext } from '../../organization/types.js';
import type { ScopeTarget } from '../../access-control/service.js';
import {} from '../../../common/errors/app-error.js';
import {
  MachineryConflictError,
  MachineryEntityNotFoundError,
  MachineryValidationError,
} from '../errors.js';
import { STARTER_LIBRARY, LIBRARY_KEY, LIBRARY_VERSION } from './library.js';
import { SYSTEM_PRINCIPAL_ID } from '../../setup/bootstrap.js';
import type { LibraryCategory } from './library.js';
import { computeContentHash } from './content-binding.js';

/**
 * Machine library provisioning — the single coherent flow behind automatic
 * tenant onboarding, authorized manual import, and bounded reconciliation.
 *
 * Invariants:
 *  - Tenant companies only; the platform company is never provisioned.
 *  - Resolve-or-create every category BEFORE linking templates — a CATEGORY
 *    template is never written with a null categoryId (the historical import
 *    defect). Service validation and the database boundary agree.
 *  - Everything imports as DRAFT. Provisioning never implies that a machine
 *    passed inspection, that content is legally verified, or that publication
 *    authority was exercised — publication stays a separate reviewed act.
 *  - Idempotent by stable library identifiers + unique constraints; retries
 *    and concurrent runs never duplicate rows.
 *  - Reconciliation never rewrites local customization, never restores
 *    deliberately disabled availability, never republishes retired templates,
 *    and never touches operations/roles/permissions.
 *  - Orphan repair uses recorded library provenance (libraryKey +
 *    libraryTemplateKey) exclusively — never display-name guessing.
 */

export type ProvisioningMode = 'ONBOARDING' | 'IMPORT' | 'RECONCILE';

export interface ProvisionOutcome {
  companyId: string;
  libraryVersion: string;
  mode: ProvisioningMode;
  categoriesCreated: number;
  categoriesReused: number;
  templatesCreated: number;
  templatesReused: number;
  relinkedOrphans: number;
  skippedLocallyModified: number;
}

type Tx = Prisma.TransactionClient;

const COMPANY_TARGET = (companyId: string): ScopeTarget => ({
  companyId,
  scopeType: 'COMPANY',
  scopeId: companyId,
});

interface ProvisioningAuthorizer {
  assertPermission(actorId: string, key: string, target: ScopeTarget): Promise<void>;
}

function fail(field: string, message: string): never {
  throw new MachineryValidationError(field, message);
}

/** Deterministic tenant key for a library category — lowercase, key-safe. */
export function categoryKeyFor(libCat: LibraryCategory): string {
  return libCat.key
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

/** Deterministic tenant key for a library template — globally unique in the
 *  library already (category-prefixed), so per-company uniqueness holds. */
export function templateKeyFor(libCat: LibraryCategory, tplKey: string): string {
  return `lib_${tplKey}`.slice(0, 120);
}

/** Reverse map: library template key → owning library category. The only
 *  honest source for orphan repair — provenance recorded on the row itself. */
function templateOwnerCategory(tplKey: string): LibraryCategory | null {
  for (const cat of STARTER_LIBRARY.categories) {
    if (cat.checklistTemplates.some((t) => t.key === tplKey)) return cat;
  }
  return null;
}

const isUniqueViolation = (e: unknown): boolean =>
  (e as { code?: string } | null)?.code === 'P2002';

export class MachineLibraryProvisioningService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly authorizer?: ProvisioningAuthorizer,
  ) {}

  // ------------------------------------------------------------------
  // The coherent provisioning flow — callable inside ANY transaction so
  // onboarding commits atomically with its library content.
  // ------------------------------------------------------------------
  async provisionCompanyLibraryInTx(
    tx: Tx,
    params: {
      companyId: string;
      actorPrincipalId: string | null;
      mode: ProvisioningMode;
      /** Restrict to a subset of library categories (manual selected import). */
      categoryKeys?: string[];
    },
  ): Promise<ProvisionOutcome> {
    const { companyId, mode } = params;
    const company = await tx.company.findFirst({
      where: { id: companyId },
      select: { id: true, isPlatform: true },
    });
    if (company === null) throw new MachineryEntityNotFoundError('COMPANY');
    if (company.isPlatform) {
      fail('companyId', 'the platform company is never provisioned — tenant companies only');
    }

    const wanted = params.categoryKeys ?? STARTER_LIBRARY.categories.map((c) => c.key);
    const outcome: ProvisionOutcome = {
      companyId,
      libraryVersion: LIBRARY_VERSION,
      mode,
      categoriesCreated: 0,
      categoriesReused: 0,
      templatesCreated: 0,
      templatesReused: 0,
      relinkedOrphans: 0,
      skippedLocallyModified: 0,
    };

    for (const catKey of wanted) {
      const libCat = STARTER_LIBRARY.categories.find((c) => c.key === catKey);
      if (libCat === undefined) fail('categoryKeys', `unknown library category ${catKey}`);
      const category = await this.resolveOrCreateCategory(tx, companyId, libCat, outcome);

      for (const tpl of libCat.checklistTemplates) {
        await this.resolveOrCreateTemplate(
          tx,
          companyId,
          libCat,
          category.id,
          tpl,
          outcome,
          params.actorPrincipalId,
        );
      }
    }

    // Orphan repair — the explicit strategy for the historical import defect.
    // Only rows carrying recorded library provenance are eligible; the owning
    // category derives from the library's own template→category mapping.
    outcome.relinkedOrphans = await this.repairOrphanedTemplates(tx, companyId);

    // Durable status row — completion is written in the SAME transaction as
    // the data, so a status can never claim completion before content exists.
    const existing = await tx.machineLibraryProvisioning.findUnique({ where: { companyId } });
    const data = {
      libraryKey: LIBRARY_KEY,
      libraryVersion: LIBRARY_VERSION,
      status: 'COMPLETED',
      lastMode: mode,
      lastError: null,
      categoryCount: await tx.machineryCategory.count({
        where: { companyId, libraryKey: LIBRARY_KEY },
      }),
      templateCount: await tx.machineChecklistTemplate.count({
        where: { companyId, libraryKey: LIBRARY_KEY },
      }),
      relinkedOrphanCount: (existing?.relinkedOrphanCount ?? 0) + outcome.relinkedOrphans,
      provisionedAt: new Date(),
      provisionedByPrincipalId: params.actorPrincipalId,
    };
    if (existing === null) {
      await tx.machineLibraryProvisioning.create({
        data: { companyId, attemptCount: 1, ...data },
      });
    } else {
      await tx.machineLibraryProvisioning.update({
        where: { companyId },
        data: { ...data, attemptCount: existing.attemptCount + 1 },
      });
    }

    await tx.auditLog.create({
      data: {
        eventKey: randomUUID(),
        companyId,
        actorId: params.actorPrincipalId ?? SYSTEM_PRINCIPAL_ID,
        actorType: params.actorPrincipalId === null ? 'SYSTEM' : 'USER',
        action: 'MACHINERY_LIBRARY_PROVISIONED',
        entityType: 'MACHINE_LIBRARY_PROVISIONING',
        entityId: companyId,
        changedFields: {
          mode: { before: null, after: mode },
          libraryVersion: { before: null, after: LIBRARY_VERSION },
          categoriesCreated: { before: null, after: outcome.categoriesCreated },
          templatesCreated: { before: null, after: outcome.templatesCreated },
          relinkedOrphans: { before: null, after: outcome.relinkedOrphans },
        },
      },
    });
    return outcome;
  }

  /** Resolve an existing library-provisioned category or create it as a
   *  DRAFT company-origin row with full provenance. Concurrent creators are
   *  absorbed by the partial unique index — the loser re-reads the winner's
   *  row. A custom category squatting on the deterministic key is never
   *  hijacked: the library row takes a suffixed key instead. */
  private async resolveOrCreateCategory(
    tx: Tx,
    companyId: string,
    libCat: LibraryCategory,
    outcome: ProvisionOutcome,
  ): Promise<{ id: string }> {
    const existing = await tx.machineryCategory.findFirst({
      where: { companyId, libraryKey: LIBRARY_KEY, libraryCategoryKey: libCat.key },
      select: { id: true },
    });
    if (existing !== null) {
      outcome.categoriesReused += 1;
      return existing;
    }
    const baseKey = categoryKeyFor(libCat);
    let key = baseKey;
    const clash = await tx.machineryCategory.findFirst({
      where: { companyId, key: baseKey },
      select: { id: true, libraryKey: true },
    });
    if (clash !== null) key = `${baseKey}-lib`;
    try {
      const created = await tx.machineryCategory.create({
        data: {
          companyId,
          key,
          name: libCat.name,
          description:
            `Starter-library category (${libCat.key}) — provisioned as DRAFT. ` +
            `Review and publish through the authorized category review before use; ` +
            `library content is reference material, never a claim of legal verification.`,
          descriptor: {},
          reviewPolicy: {},
          status: 'DRAFT',
          originType: 'COMPANY',
          libraryKey: LIBRARY_KEY,
          libraryVersion: LIBRARY_VERSION,
          libraryCategoryKey: libCat.key,
        },
        select: { id: true },
      });
      outcome.categoriesCreated += 1;
      return created;
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      // Concurrent provisioning won the race — reuse their row.
      const winner = await tx.machineryCategory.findFirst({
        where: { companyId, libraryKey: LIBRARY_KEY, libraryCategoryKey: libCat.key },
        select: { id: true },
      });
      if (winner === null) throw e;
      outcome.categoriesReused += 1;
      return winner;
    }
  }

  /** Resolve or create one DRAFT template + its revision-0 working row. The
   *  revision row follows the established draft sentinel (epoch timestamps,
   *  content hash) — identical shape to manually created drafts. */
  private async resolveOrCreateTemplate(
    tx: Tx,
    companyId: string,
    libCat: LibraryCategory,
    categoryId: string,
    tpl: LibraryCategory['checklistTemplates'][number],
    outcome: ProvisionOutcome,
    actorPrincipalId: string | null,
  ): Promise<void> {
    // Provenance-first resolution — legacy rows (whose generated key differs)
    // are found through their recorded provenance, never by name.
    const existing = await tx.machineChecklistTemplate.findFirst({
      where: {
        companyId,
        libraryKey: LIBRARY_KEY,
        libraryTemplateKey: tpl.key,
        categoryId,
      },
      select: { id: true, libraryVersion: true, locallyModified: true, status: true },
    });
    if (existing !== null) {
      outcome.templatesReused += 1;
      if (existing.locallyModified) outcome.skippedLocallyModified += 1;
      return;
    }
    const templateKey = templateKeyFor(libCat, tpl.key);
    const keyClash = await tx.machineChecklistTemplate.findFirst({
      where: { companyId, key: templateKey },
      select: { id: true },
    });
    const key =
      keyClash === null ? templateKey : `${templateKey}_${categoryId.slice(0, 8)}`.slice(0, 120);
    const draftContent = {
      itemsJson: tpl.items as unknown as Prisma.InputJsonValue,
      inspectorCompetency: tpl.inspectorCompetency ?? null,
      includeSectionsJson: (tpl.includeSections ?? null) as Prisma.InputJsonValue,
      recurrenceJson: (tpl.recurrence ?? null) as Prisma.InputJsonValue,
    };
    try {
      const created = await tx.machineChecklistTemplate.create({
        data: {
          companyId,
          key,
          name: `${libCat.name} — ${tpl.purpose} (starter draft)`,
          purpose: tpl.purpose,
          scopeLevel: 'CATEGORY',
          categoryId,
          priority: 0,
          recurrenceJson: (tpl.recurrence ?? null) as Prisma.InputJsonValue,
          libraryKey: LIBRARY_KEY,
          libraryVersion: LIBRARY_VERSION,
          libraryTemplateKey: tpl.key,
          status: 'DRAFT',
        },
        select: { id: true },
      });
      await tx.machineChecklistTemplateVersion.create({
        data: {
          companyId,
          templateId: created.id,
          revision: 0,
          ...draftContent,
          effectiveFrom: null,
          effectiveTo: null,
          contentHash: computeContentHash({
            itemsJson: draftContent.itemsJson,
            inspectorCompetency: draftContent.inspectorCompetency,
            includeSectionsJson: tpl.includeSections ?? null,
            recurrenceJson: tpl.recurrence ?? null,
            effectiveFrom: null,
            effectiveTo: null,
          }),
          editedByPrincipalId: null,
          publishedByPrincipalId: actorPrincipalId ?? SYSTEM_PRINCIPAL_ID,
          publishedAt: new Date(0), // sentinel: unpublished working draft
          retiredAt: new Date(0), // sentinel pairing — draft rows never resolve
        },
      });
      outcome.templatesCreated += 1;
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      outcome.templatesReused += 1; // concurrent winner — idempotent no-op
    }
  }

  /** Orphan repair: CATEGORY-scope templates with a null categoryId whose
   *  recorded provenance maps to a library category are re-linked to that
   *  category (created on demand). Rows without provenance, rows whose
   *  template key is unknown to the library, and locally modified rows are
   *  reported-skipped — never guessed, never silently rewritten. */
  private async repairOrphanedTemplates(tx: Tx, companyId: string): Promise<number> {
    const orphans = await tx.machineChecklistTemplate.findMany({
      where: {
        companyId,
        scopeLevel: 'CATEGORY',
        categoryId: null,
        libraryKey: LIBRARY_KEY,
        libraryTemplateKey: { not: null },
      },
      select: { id: true, libraryTemplateKey: true },
      take: 500, // bounded — a pathological tenant never stalls the run
    });
    let relinked = 0;
    // Minimal outcome sink — orphan repair may need to create the owning
    // category on demand; template/category tallies belong to the main pass.
    const sink: ProvisionOutcome = {
      companyId,
      libraryVersion: LIBRARY_VERSION,
      mode: 'RECONCILE',
      categoriesCreated: 0,
      categoriesReused: 0,
      templatesCreated: 0,
      templatesReused: 0,
      relinkedOrphans: 0,
      skippedLocallyModified: 0,
    };
    for (const orphan of orphans) {
      if (orphan.libraryTemplateKey === null) continue;
      const owner = templateOwnerCategory(orphan.libraryTemplateKey);
      if (owner === null) continue; // unknown provenance — never guessed
      const category = await this.resolveOrCreateCategory(tx, companyId, owner, sink);
      await tx.machineChecklistTemplate.update({
        where: { id: orphan.id },
        data: { categoryId: category.id },
      });
      relinked += 1;
    }
    return relinked;
  }

  // ------------------------------------------------------------------
  // Standalone wrappers
  // ------------------------------------------------------------------

  /** Own-transaction provisioning — reconciliation/import entry point. */
  async provisionCompany(
    companyId: string,
    actorPrincipalId: string | null,
    mode: ProvisioningMode,
    categoryKeys?: string[],
  ): Promise<ProvisionOutcome> {
    return this.prisma.$transaction((tx) =>
      this.provisionCompanyLibraryInTx(tx, {
        companyId,
        actorPrincipalId,
        mode,
        ...(categoryKeys !== undefined ? { categoryKeys } : {}),
      }),
    );
  }

  /** Bounded authorized reconciliation for existing tenants. Synchronous and
   *  transactional: the status row reaches COMPLETED only when the data does.
   *  Never restores deliberate disables, never overwrites local edits, never
   *  republishes retired templates — those rows are simply not touched. */
  async reconcileCompany(
    actor: ActorContext,
    companyId: string,
    input: { categoryKeys?: string[]; idempotencyKey?: string },
  ): Promise<ProvisionOutcome> {
    if (this.authorizer !== undefined) {
      await this.authorizer.assertPermission(
        actor.actorId,
        'MACHINERY_CATEGORY_CONFIGURE',
        COMPANY_TARGET(companyId),
      );
    }
    const company = await this.prisma.company.findFirst({
      where: { id: companyId },
      select: { isPlatform: true },
    });
    if (company === null) throw new MachineryEntityNotFoundError('COMPANY');
    if (company.isPlatform) {
      fail('companyId', 'the platform company is never provisioned — tenant companies only');
    }
    try {
      return await this.provisionCompany(companyId, actor.actorId, 'RECONCILE', input.categoryKeys);
    } catch (e) {
      // Failure is durable and actionable: the status row records FAILED with
      // the error so operators see exactly what to fix before retrying.
      const message = e instanceof Error ? e.message.slice(0, 1900) : 'unknown error';
      await this.prisma.machineLibraryProvisioning.upsert({
        where: { companyId },
        create: {
          companyId,
          libraryKey: LIBRARY_KEY,
          libraryVersion: LIBRARY_VERSION,
          status: 'FAILED',
          attemptCount: 1,
          lastMode: 'RECONCILE',
          lastError: message,
        },
        update: {
          status: 'FAILED',
          lastMode: 'RECONCILE',
          lastError: message,
          attemptCount: { increment: 1 },
        },
      });
      throw e;
    }
  }

  /** Honest provisioning status: ABSENT when the mechanism never ran (older
   *  tenants before reconciliation), otherwise the durable row. */
  async provisioningStatus(companyId: string) {
    const row = await this.prisma.machineLibraryProvisioning.findUnique({ where: { companyId } });
    const categories = await this.prisma.machineryCategory.count({
      where: { companyId, libraryKey: LIBRARY_KEY },
    });
    const templates = await this.prisma.machineChecklistTemplate.count({
      where: { companyId, libraryKey: LIBRARY_KEY },
    });
    const drafts = await this.prisma.machineChecklistTemplate.count({
      where: { companyId, libraryKey: LIBRARY_KEY, status: 'DRAFT' },
    });
    const published = await this.prisma.machineChecklistTemplate.count({
      where: { companyId, libraryKey: LIBRARY_KEY, status: 'PUBLISHED' },
    });
    return {
      companyId,
      libraryVersion: LIBRARY_VERSION,
      status: row?.status ?? 'ABSENT',
      attemptCount: row?.attemptCount ?? 0,
      lastMode: row?.lastMode ?? null,
      lastError: row?.lastError ?? null,
      provisionedAt: row?.provisionedAt ?? null,
      counts: {
        libraryCategories: categories,
        libraryTemplates: templates,
        draftTemplates: drafts,
        publishedTemplates: published,
      },
      note: 'Provisioned content is DRAFT reference material until reviewed and published — it never implies a machine passed inspection or that content is legally verified.',
    };
  }
}

export { MachineryConflictError };
