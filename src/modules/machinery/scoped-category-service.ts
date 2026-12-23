import type { Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import type { ActorContext } from '../organization/types.js';
import type { ScopeTarget } from '../access-control/service.js';
import { ForbiddenError } from '../../common/errors/app-error.js';
import {
  MachineryConflictError,
  MachineryEntityNotFoundError,
  MachineryVersionConflictError,
} from './errors.js';
import type { MachineryAuthorizer } from './types.js';
import { PERM_CATEGORY_CONFIGURE } from './types.js';
import {
  assertValidCategoryDescriptor,
  assertValidReviewPolicy,
  fail,
  KEY_RE,
} from './validation.js';

/**
 * PI/PD scoped category management — availability enable/disable, local
 * category creation/archival, and the effective-availability resolution that
 * machine registration enforces.
 *
 * Boundary rules:
 *  - Company-wide category maintenance stays with company-scope
 *    MACHINERY_CATEGORY_CONFIGURE holders — this service never widens it.
 *  - The scoped path additionally requires the company delegation switch
 *    `machineryCategoryManage` (default OFF) plus the permission at the
 *    target project/site scope — validated live at use time.
 *  - A PI/PD disable never deletes the company category, never affects
 *    sibling scopes, and never touches existing machines, reports, checklist
 *    snapshots, or history — it blocks NEW use inside the authorized
 *    subtree only.
 *  - Local categories (originType PROJECT/SITE) are usable only inside their
 *    origin subtree; they never appear in unrelated projects or companies,
 *    and their checklists are authored locally — never copied from an
 *    unrelated category.
 */

type Tx = Prisma.TransactionClient;

const COMPANY_TARGET = (companyId: string): ScopeTarget => ({
  companyId,
  scopeType: 'COMPANY',
  scopeId: companyId,
});

const projectTarget = (companyId: string, projectId: string): ScopeTarget => ({
  companyId,
  scopeType: 'PROJECT',
  scopeId: projectId,
});

const siteTarget = (companyId: string, siteId: string): ScopeTarget => ({
  companyId,
  scopeType: 'SITE',
  scopeId: siteId,
});

export interface AvailabilityRow {
  id: string;
  scopeType: string;
  projectId: string | null;
  siteId: string | null;
  state: string;
  reason: string;
  setByPrincipalId: string;
  version: number;
  updatedAt: Date;
}

export interface EffectiveAvailability {
  available: boolean;
  /** INHERITED_DEFAULT — no scoped rows exist; SITE_DISABLE / PROJECT_DISABLE
   *  — explicit local disables (reconciliation preserves these); SITE_ENABLE /
   *  PROJECT_ENABLE — explicit local enables; COMPANY_ARCHIVED — the category
   *  itself is archived. */
  basis:
    | 'INHERITED_DEFAULT'
    | 'SITE_ENABLE'
    | 'SITE_DISABLE'
    | 'PROJECT_ENABLE'
    | 'PROJECT_DISABLE'
    | 'COMPANY_ARCHIVED';
  row: AvailabilityRow | null;
}

export class MachineryScopedCategoryService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly authorizer: MachineryAuthorizer,
    private readonly delegationEnabled: (companyId: string, flag: string) => Promise<boolean>,
  ) {}

  private tx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.prisma.$transaction((tx) => fn(tx as Tx));
  }

  private async audit(
    tx: Tx,
    actor: ActorContext,
    entry: {
      action: string;
      entityType: string;
      entityId: string;
      companyId: string;
      changedFields?: Record<string, { before: unknown; after: unknown }>;
      statusBefore?: string;
      statusAfter?: string;
    },
  ): Promise<void> {
    await tx.auditLog.create({
      data: {
        eventKey: randomUUID(),
        actorId: actor.actorId,
        actorType: actor.actorType,
        companyId: entry.companyId,
        action: entry.action,
        entityType: entry.entityType,
        entityId: entry.entityId,
        ...(entry.statusBefore !== undefined ? { statusBefore: entry.statusBefore } : {}),
        ...(entry.statusAfter !== undefined ? { statusAfter: entry.statusAfter } : {}),
        ...(entry.changedFields !== undefined
          ? { changedFields: entry.changedFields as Prisma.InputJsonValue }
          : {}),
      },
    });
  }

  /** Scoped-or-company authority for category configuration at a project or
   *  site. Company-wide holders pass directly; everyone else needs the
   *  delegation switch ON plus the live permission at the exact scope. */
  private async assertScopedAuthority(
    actor: ActorContext,
    companyId: string,
    scope: { scopeType: 'PROJECT' | 'SITE'; projectId?: string; siteId?: string },
  ): Promise<void> {
    const companyWide = await this.authorizer.hasPermission(
      actor.actorId,
      PERM_CATEGORY_CONFIGURE,
      COMPANY_TARGET(companyId),
    );
    if (companyWide) return;
    const delegated = await this.delegationEnabled(companyId, 'machineryCategoryManage');
    if (!delegated) {
      throw new ForbiddenError(
        'DELEGATION_DISABLED',
        'company has not enabled delegated machinery category management (machineryCategoryManage)',
      );
    }
    const target =
      scope.scopeType === 'SITE'
        ? siteTarget(companyId, scope.siteId ?? 'missing-site')
        : projectTarget(companyId, scope.projectId ?? 'missing-project');
    await this.authorizer.assertPermission(actor.actorId, PERM_CATEGORY_CONFIGURE, target);
  }

  /** Validate the scope chain: project belongs to the company; site belongs
   *  to the company and — when both are given — to the project. */
  private async assertScopeChain(
    tx: Tx,
    companyId: string,
    scope: { scopeType: 'PROJECT' | 'SITE'; projectId?: string; siteId?: string },
  ): Promise<{ projectId: string; siteId: string | null }> {
    if (scope.scopeType === 'PROJECT') {
      const project = await tx.project.findFirst({
        where: { id: scope.projectId ?? 'missing-project', companyId },
        select: { id: true, status: true },
      });
      if (project === null) throw new MachineryEntityNotFoundError('PROJECT');
      return { projectId: project.id, siteId: null };
    }
    const site = await tx.site.findFirst({
      where: { id: scope.siteId ?? 'missing-site', companyId },
      select: { id: true, projectId: true, status: true },
    });
    if (site === null) throw new MachineryEntityNotFoundError('SITE');
    if (scope.projectId !== undefined && scope.projectId !== site.projectId) {
      fail('projectId', 'the site does not belong to the given project');
    }
    return { projectId: site.projectId, siteId: site.id };
  }

  // ------------------------------------------------------------------
  // Availability — the remove/restore semantic for shared categories
  // ------------------------------------------------------------------

  async setCategoryAvailability(
    actor: ActorContext,
    companyId: string,
    categoryId: string,
    input: {
      scopeType: 'PROJECT' | 'SITE';
      projectId?: string;
      siteId?: string;
      state: 'ENABLED' | 'DISABLED';
      reason: string;
      expectedVersion?: number;
    },
  ): Promise<AvailabilityRow> {
    if (typeof input.reason !== 'string' || input.reason.trim().length < 10) {
      fail(
        'reason',
        'at least 10 characters — availability changes are audited with their justification',
      );
    }
    return this.tx(async (tx) => {
      await this.assertScopedAuthority(actor, companyId, input);
      const chain = await this.assertScopeChain(tx, companyId, input);
      const category = await tx.machineryCategory.findFirst({
        where: { id: categoryId, companyId },
        select: {
          id: true,
          originType: true,
          status: true,
          originProjectId: true,
          originSiteId: true,
        },
      });
      if (category === null) throw new MachineryEntityNotFoundError('MACHINERY_CATEGORY');

      // Local categories are availability-managed at their origin only — a
      // project-local category has no meaning at a sibling project.
      if (category.originType !== 'COMPANY') {
        const matchesOrigin =
          (input.scopeType === 'PROJECT' && category.originProjectId === chain.projectId) ||
          (input.scopeType === 'SITE' &&
            (category.originSiteId === chain.siteId ||
              (category.originSiteId === null && category.originProjectId === chain.projectId)));
        if (!matchesOrigin) {
          fail(
            'categoryId',
            'a local category is availability-managed only inside its origin scope',
          );
        }
      }

      const scopeKey =
        input.scopeType === 'PROJECT'
          ? { scopeType: 'PROJECT' as const, projectId: chain.projectId, siteId: null }
          : { scopeType: 'SITE' as const, projectId: chain.projectId, siteId: chain.siteId };
      const existing = await tx.machineCategoryAvailability.findFirst({
        where: {
          companyId,
          categoryId,
          scopeType: scopeKey.scopeType,
          ...(scopeKey.scopeType === 'PROJECT'
            ? { projectId: scopeKey.projectId }
            : { siteId: scopeKey.siteId }),
        },
      });
      if (input.expectedVersion !== undefined) {
        if (existing === null && input.expectedVersion !== 0) {
          throw new MachineryVersionConflictError();
        }
        if (existing !== null && existing.version !== input.expectedVersion) {
          throw new MachineryVersionConflictError();
        }
      }
      let row;
      if (existing === null) {
        row = await tx.machineCategoryAvailability.create({
          data: {
            companyId,
            categoryId,
            ...scopeKey,
            state: input.state,
            reason: input.reason.trim(),
            setByPrincipalId: actor.actorId,
          },
        });
      } else {
        row = await tx.machineCategoryAvailability.update({
          where: { id: existing.id },
          data: {
            state: input.state,
            reason: input.reason.trim(),
            setByPrincipalId: actor.actorId,
            version: { increment: 1 },
          },
        });
      }
      await this.audit(tx, actor, {
        action:
          input.state === 'DISABLED'
            ? 'MACHINERY_CATEGORY_AVAILABILITY_DISABLED'
            : 'MACHINERY_CATEGORY_AVAILABILITY_ENABLED',
        entityType: 'MACHINERY_CATEGORY',
        entityId: categoryId,
        companyId,
        changedFields: {
          scope: {
            before: null,
            after: `${scopeKey.scopeType}:${scopeKey.siteId ?? scopeKey.projectId}`,
          },
          state: { before: existing?.state ?? null, after: input.state },
          reason: { before: null, after: input.reason.trim() },
        },
      });
      return row;
    });
  }

  /** Effective availability at a machine location — the resolution machine
   *  registration enforces. SITE rows beat PROJECT rows; an explicit local
   *  ENABLE never revives an archived category. */
  async resolveEffectiveAvailability(
    companyId: string,
    categoryId: string,
    location: { projectId: string; siteId: string },
  ): Promise<EffectiveAvailability> {
    const category = await this.prisma.machineryCategory.findFirst({
      where: { id: categoryId, companyId },
      select: { status: true },
    });
    if (category === null) throw new MachineryEntityNotFoundError('MACHINERY_CATEGORY');
    const rows = await this.prisma.machineCategoryAvailability.findMany({
      where: {
        companyId,
        categoryId,
        OR: [
          { scopeType: 'SITE', siteId: location.siteId },
          { scopeType: 'PROJECT', projectId: location.projectId },
        ],
      },
    });
    const siteRow = rows.find((r) => r.scopeType === 'SITE') ?? null;
    const projectRow = rows.find((r) => r.scopeType === 'PROJECT') ?? null;
    const winner = siteRow ?? projectRow;
    const basis = (
      winner === null
        ? category.status === 'ARCHIVED'
          ? 'COMPANY_ARCHIVED'
          : 'INHERITED_DEFAULT'
        : `${winner.scopeType}_${winner.state === 'ENABLED' ? 'ENABLE' : 'DISABLE'}`
    ) as EffectiveAvailability['basis'];
    const available =
      category.status !== 'ARCHIVED' && (winner === null || winner.state === 'ENABLED');
    return { available, basis, row: winner as AvailabilityRow | null };
  }

  async listAvailability(actor: ActorContext, companyId: string, categoryId: string) {
    const companyWide = await this.authorizer.hasPermission(
      actor.actorId,
      PERM_CATEGORY_CONFIGURE,
      COMPANY_TARGET(companyId),
    );
    if (!companyWide) {
      const delegated = await this.delegationEnabled(companyId, 'machineryCategoryManage');
      if (!delegated) {
        throw new ForbiddenError('DELEGATION_DISABLED', 'delegated category management is off');
      }
      await this.authorizer.assertAnyScopePermission(
        actor.actorId,
        PERM_CATEGORY_CONFIGURE,
        companyId,
      );
    }
    return this.prisma.machineCategoryAvailability.findMany({
      where: { companyId, categoryId },
      orderBy: [{ scopeType: 'asc' }, { createdAt: 'asc' }],
    });
  }

  // ------------------------------------------------------------------
  // Local categories — genuinely project/site-specific configuration
  // ------------------------------------------------------------------

  async createLocalCategory(
    actor: ActorContext,
    companyId: string,
    input: {
      key: string;
      name: string;
      description?: string;
      descriptor: unknown;
      reviewPolicy?: unknown;
      scopeType: 'PROJECT' | 'SITE';
      projectId?: string;
      siteId?: string;
    },
  ) {
    return this.tx(async (tx) => {
      await this.assertScopedAuthority(actor, companyId, input);
      const chain = await this.assertScopeChain(tx, companyId, input);
      const key = input.key.trim().toLowerCase();
      if (!KEY_RE.test(key)) {
        fail(
          'key',
          'must be 2-80 chars of lowercase letters, digits, hyphens, starting with a letter',
        );
      }
      if (input.name.trim().length === 0) fail('name', 'must not be empty');
      assertValidCategoryDescriptor(input.descriptor);
      assertValidReviewPolicy(input.reviewPolicy ?? {});
      const clash = await tx.machineryCategory.findFirst({ where: { companyId, key } });
      if (clash !== null) throw new MachineryConflictError(`category key '${key}' already exists`);
      const created = await tx.machineryCategory.create({
        data: {
          companyId,
          key,
          name: input.name.trim(),
          description: input.description ?? null,
          descriptor: input.descriptor as never,
          reviewPolicy: (input.reviewPolicy ?? {}) as never,
          status: 'DRAFT',
          originType: input.scopeType,
          originProjectId: chain.projectId,
          originSiteId: input.scopeType === 'SITE' ? chain.siteId : null,
        },
      });
      await this.audit(tx, actor, {
        action: 'MACHINERY_LOCAL_CATEGORY_CREATED',
        entityType: 'MACHINERY_CATEGORY',
        entityId: created.id,
        companyId,
        changedFields: {
          key: { before: null, after: key },
          origin: {
            before: null,
            after: `${input.scopeType}:${chain.siteId ?? chain.projectId}`,
          },
        },
      });
      return created;
    });
  }

  /** Archival of any category with reason + optimistic concurrency. Never
   *  physical deletion: machines, reports, checklist snapshots, and history
   *  referencing the category remain fully accessible. Machines already using
   *  the category keep their pinned revision — archival blocks NEW use only,
   *  exactly like a scoped disable. Company-wide archival requires
   *  company-scope authority; local archival is additionally available to the
   *  origin scope's delegated holders. */
  async archiveCategoryScoped(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: { expectedVersion: number; reason: string },
  ) {
    if (typeof input.reason !== 'string' || input.reason.trim().length < 10) {
      fail('reason', 'at least 10 characters — archival is audited with its justification');
    }
    return this.tx(async (tx) => {
      const existing = await tx.machineryCategory.findFirst({
        where: { id, companyId },
        select: {
          id: true,
          status: true,
          version: true,
          originType: true,
          originProjectId: true,
          originSiteId: true,
        },
      });
      if (existing === null) throw new MachineryEntityNotFoundError('MACHINERY_CATEGORY');
      const companyWide = await this.authorizer.hasPermission(
        actor.actorId,
        PERM_CATEGORY_CONFIGURE,
        COMPANY_TARGET(companyId),
      );
      if (!companyWide) {
        if (existing.originType === 'COMPANY') {
          // Company categories are never locally archivable — scoped holders
          // use availability disable inside their boundary instead.
          throw new ForbiddenError(
            'COMPANY_CATEGORY_NOT_LOCAL',
            'a company-wide category is archived only by company-scope authority — use scoped availability disable for local removal',
          );
        }
        await this.assertScopedAuthority(actor, companyId, {
          scopeType: existing.originSiteId !== null ? 'SITE' : 'PROJECT',
          ...(existing.originProjectId !== null ? { projectId: existing.originProjectId } : {}),
          ...(existing.originSiteId !== null ? { siteId: existing.originSiteId } : {}),
        });
      }
      // Machines already using the category: archival never invalidates them,
      // but the operator is told exactly how many exist in the audit record.
      const machineCount = await tx.machine.count({ where: { companyId, categoryId: id } });
      const updated = await tx.machineryCategory.updateMany({
        where: { id, companyId, version: input.expectedVersion },
        data: {
          status: 'ARCHIVED',
          archiveReason: input.reason.trim(),
          version: { increment: 1 },
        },
      });
      if (updated.count === 0) throw new MachineryVersionConflictError();
      await this.audit(tx, actor, {
        action: 'MACHINERY_CATEGORY_ARCHIVED',
        entityType: 'MACHINERY_CATEGORY',
        entityId: id,
        companyId,
        statusBefore: existing.status,
        statusAfter: 'ARCHIVED',
        changedFields: {
          reason: { before: null, after: input.reason.trim() },
          existingMachinesPreserved: { before: null, after: machineCount },
        },
      });
      // Read inside the transaction — the archival update is only visible here.
      return tx.machineryCategory.findFirst({ where: { id, companyId } });
    });
  }

  /** Use-time validation enforced at machine registration/re-pin: the
   *  category must be usable at the machine's location — published, inside
   *  its origin boundary, and not explicitly disabled there. */
  async assertCategoryUsableAtLocation(
    companyId: string,
    category: {
      id: string;
      originType: string;
      originProjectId: string | null;
      originSiteId: string | null;
    },
    location: { projectId: string; siteId: string },
  ): Promise<void> {
    if (category.originType === 'PROJECT' && category.originProjectId !== location.projectId) {
      fail('categoryId', 'this category is local to a different project — it never applies here');
    }
    if (category.originType === 'SITE' && category.originSiteId !== location.siteId) {
      fail('categoryId', 'this category is local to a different site — it never applies here');
    }
    const effective = await this.resolveEffectiveAvailability(companyId, category.id, location);
    if (!effective.available) {
      fail(
        'categoryId',
        effective.basis === 'COMPANY_ARCHIVED'
          ? 'the category is archived — it is unavailable for new use'
          : `the category is disabled at this ${effective.basis.startsWith('SITE') ? 'site' : 'project'} — new use is blocked within that scope`,
      );
    }
  }

  // ------------------------------------------------------------------
  // Scoped local-category editing — descriptors and machine-type
  // configuration for genuinely local categories only. Company-owned
  // categories are never editable here; company, key, origin, and library
  // provenance are structural and never mutable through any edit path.
  // ------------------------------------------------------------------

  /** Assert the actor may configure this local category: company-wide
   *  authority always may; otherwise the delegation switch plus live
   *  authority at the category's ORIGIN scope — never a caller-chosen scope. */
  private async assertLocalEditAuthority(
    actor: ActorContext,
    companyId: string,
    category: {
      originType: string;
      originProjectId: string | null;
      originSiteId: string | null;
    },
  ): Promise<void> {
    const companyWide = await this.authorizer.hasPermission(
      actor.actorId,
      PERM_CATEGORY_CONFIGURE,
      COMPANY_TARGET(companyId),
    );
    if (companyWide) return;
    if (category.originType === 'COMPANY') {
      throw new ForbiddenError(
        'COMPANY_CATEGORY_NOT_LOCAL',
        'a company-wide category is edited only through the company-scope category API — the scoped path never widens company configuration',
      );
    }
    await this.assertScopedAuthority(actor, companyId, {
      scopeType: category.originSiteId !== null ? 'SITE' : 'PROJECT',
      ...(category.originProjectId !== null ? { projectId: category.originProjectId } : {}),
      ...(category.originSiteId !== null ? { siteId: category.originSiteId } : {}),
    });
  }

  /** Update a local category's descriptive fields and machine-type
   *  configuration. Edits land on the working copy; nothing existing is
   *  re-pinned — machines keep the revision they were registered against,
   *  and structural change reaches future registrations only through an
   *  explicit publication that mints a new immutable revision.
   *
   *  Machine-type removal is use-guarded: a type key that active machines
   *  of this category still carry cannot be removed — removal could never
   *  be allowed to orphan references or quietly narrow what inspections
   *  apply to. Disable availability or keep the type instead. */
  async updateLocalCategory(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: {
      name?: string;
      description?: string | null;
      descriptor?: unknown;
      reviewPolicy?: unknown;
      expectedVersion: number;
    },
  ) {
    return this.tx(async (tx) => {
      const existing = await tx.machineryCategory.findFirst({
        where: { id, companyId },
      });
      if (existing === null) throw new MachineryEntityNotFoundError('MACHINERY_CATEGORY');
      await this.assertLocalEditAuthority(actor, companyId, existing);
      if (existing.status === 'ARCHIVED') {
        throw new MachineryConflictError(
          'an archived category is immutable — its history remains readable but it never accepts edits',
        );
      }
      const descriptor = input.descriptor ?? existing.descriptor;
      const reviewPolicy = input.reviewPolicy ?? existing.reviewPolicy;
      assertValidCategoryDescriptor(descriptor);
      assertValidReviewPolicy(reviewPolicy);
      if (input.name?.trim().length === 0) {
        fail('name', 'must not be empty');
      }

      // Machine-type removal guard — compare the type-key sets before/after.
      const typesOf = (d: unknown): Set<string> => {
        if (d === null || typeof d !== 'object' || Array.isArray(d)) return new Set();
        const mt = (d as Record<string, unknown>).machineTypes;
        if (!Array.isArray(mt)) return new Set();
        return new Set(
          mt
            .filter((e): e is { key: string } => typeof (e as { key?: unknown }).key === 'string')
            .map((e) => e.key),
        );
      };
      const beforeTypes = typesOf(existing.descriptor);
      const afterTypes = typesOf(descriptor);
      const removed = [...beforeTypes].filter((k) => !afterTypes.has(k));
      if (removed.length > 0) {
        // In-use guard: one bounded aggregate over the removed keys —
        // machines whose registration was never CANCELLED still carry the
        // type and must never be orphaned or silently narrowed.
        const rows = await tx.machine.findMany({
          where: {
            companyId,
            categoryId: id,
            subcategory: { in: removed },
            status: { not: 'CANCELLED' },
          },
          select: { subcategory: true },
          take: 500,
        });
        if (rows.length > 0) {
          const counts = new Map<string, number>();
          for (const row of rows) {
            const key = row.subcategory ?? '?';
            counts.set(key, (counts.get(key) ?? 0) + 1);
          }
          const detail = [...counts.entries()]
            .map(([k, n]) => `${k} (${String(n)} machine(s))`)
            .join(', ');
          throw new MachineryConflictError(
            `machine-type removal refused: machines in service still carry ${detail} — removal can never orphan references or narrow which inspections apply; disable availability or retire the machines first`,
          );
        }
      }

      const changedFields: Record<string, { before: unknown; after: unknown }> = {};
      if (input.name !== undefined && input.name.trim() !== existing.name) {
        changedFields.name = { before: existing.name, after: input.name.trim() };
      }
      if (input.description !== undefined && input.description !== existing.description) {
        changedFields.description = { before: existing.description, after: input.description };
      }
      if (input.descriptor !== undefined) {
        changedFields.descriptor = { before: 'replaced', after: 'replaced' };
        if (removed.length > 0) {
          changedFields.machineTypesRemoved = { before: removed, after: null };
        }
      }
      if (input.reviewPolicy !== undefined) {
        changedFields.reviewPolicy = { before: 'replaced', after: 'replaced' };
      }

      const updated = await tx.machineryCategory.updateMany({
        where: { id, companyId, version: input.expectedVersion },
        data: {
          ...(input.name !== undefined ? { name: input.name.trim() } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          descriptor: descriptor as never,
          reviewPolicy: reviewPolicy as never,
          // Editing never alters status: registrations pin the immutable
          // published REVISION, so the working copy may evolve while the
          // last published revision keeps serving new registrations exactly
          // as the company-scope flow behaves. The edit takes effect for
          // future registrations only through explicit republication.
          version: { increment: 1 },
        },
      });
      if (updated.count === 0) throw new MachineryVersionConflictError();
      await this.audit(tx, actor, {
        action: 'MACHINERY_LOCAL_CATEGORY_UPDATED',
        entityType: 'MACHINERY_CATEGORY',
        entityId: id,
        companyId,
        changedFields,
      });
      return tx.machineryCategory.findFirst({ where: { id, companyId } });
    });
  }

  /** Scoped publication of a local category — mirrors the company
   *  publication rules exactly: a new immutable revision minted from the
   *  current working copy, existing machines keep their pinned revisions,
   *  archival is irreversible. The authority is the same scoped delegation
   *  as editing because a local category's blast radius never leaves the
   *  origin subtree — no company review is required, and the response
   *  contract says so explicitly through availableActions. */
  async publishLocalCategoryScoped(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: { expectedVersion: number },
  ) {
    return this.tx(async (tx) => {
      const existing = await tx.machineryCategory.findFirst({
        where: { id, companyId },
      });
      if (existing === null) throw new MachineryEntityNotFoundError('MACHINERY_CATEGORY');
      await this.assertLocalEditAuthority(actor, companyId, existing);
      if (existing.status === 'ARCHIVED') {
        fail('status', 'an archived category cannot be republished — create a new key');
      }
      const revision = existing.latestRevision + 1;
      const versionRow = await tx.machineryCategoryVersion.create({
        data: {
          companyId,
          categoryId: id,
          revision,
          descriptor: existing.descriptor as never,
          reviewPolicy: existing.reviewPolicy as never,
          publishedByPrincipalId: actor.actorId,
        },
        select: { id: true },
      });
      const updated = await tx.machineryCategory.updateMany({
        where: { id, companyId, version: input.expectedVersion },
        data: {
          status: 'PUBLISHED',
          latestRevision: revision,
          currentVersionId: versionRow.id,
          version: { increment: 1 },
        },
      });
      if (updated.count === 0) throw new MachineryVersionConflictError();
      await this.audit(tx, actor, {
        action: 'MACHINERY_LOCAL_CATEGORY_PUBLISHED',
        entityType: 'MACHINERY_CATEGORY',
        entityId: id,
        companyId,
        changedFields: {
          revision: { before: existing.latestRevision, after: revision },
        },
      });
      return tx.machineryCategory.findFirst({ where: { id, companyId } });
    });
  }

  /** Read-back with the configuration origin, effective state, and the
   *  actions available to THIS actor — the frontend never guesses whether
   *  publication needs company review: it is told. */
  async readCategoryWithActions(actor: ActorContext, companyId: string, id: string) {
    const category = await this.prisma.machineryCategory.findFirst({
      where: { id, companyId },
    });
    if (category === null) throw new MachineryEntityNotFoundError('MACHINERY_CATEGORY');
    const companyWide = await this.authorizer.hasPermission(
      actor.actorId,
      PERM_CATEGORY_CONFIGURE,
      COMPANY_TARGET(companyId),
    );
    let scoped = false;
    if (!companyWide && category.originType !== 'COMPANY') {
      scoped = await this.authorizer
        .hasPermission(actor.actorId, PERM_CATEGORY_CONFIGURE, {
          companyId,
          scopeType: category.originSiteId !== null ? 'SITE' : 'PROJECT',
          scopeId: category.originSiteId ?? category.originProjectId ?? 'missing',
        })
        .catch(() => false);
    }
    const editable = companyWide || scoped;
    const isLocal = category.originType !== 'COMPANY';
    const archived = category.status === 'ARCHIVED';
    return {
      category,
      origin: {
        originType: category.originType,
        originProjectId: category.originProjectId,
        originSiteId: category.originSiteId,
        libraryKey: category.libraryKey,
        libraryCategoryKey: category.libraryCategoryKey,
        libraryVersion: category.libraryVersion,
      },
      publicationState: category.status,
      /** Publication of a local category never requires company review —
       *  scoped authority suffices. Company categories are published only
       *  through the company-scope API (this flag is null for them because
       *  the scoped path is irrelevant). */
      publicationRequiresCompanyReview: isLocal ? false : null,
      availableActions: {
        edit: editable && !archived && isLocal,
        publish: editable && !archived && isLocal && category.status !== 'PUBLISHED',
        archive: editable && !archived,
        manageAvailability: editable && !archived,
      },
    };
  }
}
