import type { Prisma, PrismaClient } from '@prisma/client';
import type { ActorContext } from '../../organization/types.js';
import { auditEntry } from '../../organization/service.js';
import type { ScopeTarget } from '../../access-control/service.js';
import { ForbiddenError } from '../../../common/errors/app-error.js';
import {
  MachineryConflictError,
  MachineryWeakeningReviewRequiredError,
  MachineryEntityNotFoundError,
  MachineryValidationError,
  MachineryVersionConflictError,
} from '../errors.js';
import {
  OP_LIBRARY_VIEW,
  OP_CHECKLIST_CONFIGURE,
  OP_DOCREQ_CONFIGURE,
  OP_OVERRIDE_PROPOSE,
  OP_CRITICAL_REVIEW,
  type ChecklistItem,
  type TemplateInput,
  type DocumentRequirementInput,
} from './types.js';
import {
  analyzeRevisionWeakening,
  analyzeRecurrenceWeakeningFull,
  analyzeEffectiveWindowWeakening,
  validateRecurrence,
  classifyOverride,
  compareItems,
  type WeakeningFinding,
} from './weakening.js';
import { computeContentHash, hashVersionRow } from './content-binding.js';
import { STARTER_LIBRARY, LIBRARY_KEY, LIBRARY_VERSION } from './library.js';
import { MachineLibraryProvisioningService } from './provisioning.js';

type Tx = Prisma.TransactionClient;

const COMPANY_TARGET = (companyId: string): ScopeTarget => ({
  companyId,
  scopeType: 'COMPANY',
  scopeId: companyId,
});
const siteTarget = (companyId: string, siteId: string): ScopeTarget => ({
  companyId,
  scopeType: 'SITE',
  scopeId: siteId,
});

export interface HealthAuthorizer {
  assertPermission: (principalId: string, key: string, target: ScopeTarget) => Promise<void>;
  hasPermission: (principalId: string, key: string, target: ScopeTarget) => Promise<boolean>;
  /** Established scope-enumeration mechanism (AccessControlService) — drives
   *  resource-specific read boundaries. */
  resolveReadableScopes: (
    principalId: string,
    key: string,
    companyId: string,
  ) => Promise<{
    companyWide: boolean;
    headOfficeIds: string[];
    projectIds: string[];
    siteIds: string[];
  } | null>;
}

/** Resource-specific read scope for tenant configuration. Templates are
 *  visible to a scoped reader when they are company-level PUBLISHED reference
 *  content (COMMON/CATEGORY/MODEL — never drafts) or belong to an authorized
 *  site. Everything else — drafts, other sites' configuration — is invisible
 *  and unauthorized, enforced in the database predicate before pagination. */
export interface HealthReadScope {
  companyWide: boolean;
  /** Authorized site ids: direct site grants plus sites of authorized
   *  projects and head offices — project authority covers its child sites. */
  siteIds: ReadonlySet<string>;
  /** Library-view operation effective at any machinery department — entitles
   *  reference-content browsing only, never tenant-private configuration. */
  libraryBrowse: boolean;
  /** True when caller holds MACHINERY_CATEGORY_CONFIGURE (any scope) plus
   *  OP_CHECKLIST_CONFIGURE on a machinery department — lets PI/PD view and
   *  publish COMMON/CATEGORY/MODEL DRAFT templates they imported. */
  canConfigureCompanyTemplates?: boolean;
  /** True when caller holds MACHINERY_CATEGORY_CONFIGURE (any scope) plus
   *  MACHINERY_DOCUMENT_REQUIREMENTS_CONFIGURE on a machinery department —
   *  lets PI/PD view and activate company-level DRAFT document requirements. */
  canConfigureDocRequirements?: boolean;
}

export type OpAssert = (
  actor: ActorContext,
  companyId: string,
  departmentId: string,
  operationKey: string,
) => Promise<void>;

export type BatchEvaluator = (
  actor: ActorContext,
  companyId: string,
  operationKey: string,
  candidateDeptIds: string[],
) => Promise<Set<string>>;

const KEY_RE = /^[a-z0-9][a-z0-9_-]{0,119}$/;

function fail(field: string, message: string): never {
  throw new MachineryValidationError(field, message);
}

export function assertValidItems(items: ChecklistItem[]): void {
  if (!Array.isArray(items) || items.length === 0) fail('items', 'at least one item is required');
  if (items.length > 500) fail('items', 'exceeds 500 items');
  const keys = new Set<string>();
  for (const item of items) {
    if (!KEY_RE.test(item.key)) fail('items.key', `invalid item key ${JSON.stringify(item.key)}`);
    if (keys.has(item.key)) fail('items.key', `duplicate item key ${item.key}`);
    keys.add(item.key);
    const checkText =
      item.check || (item as unknown as { description?: string }).description;
    if (!checkText || checkText.length > 1000)
      fail('items.check', 'check text required (≤1000 chars)');
    if (!item.section || item.section.length > 80)
      fail('items.section', 'section required (≤80 chars)');
    if (
      !['PASS_FAIL', 'PASS_FAIL_ATTENTION', 'MEASUREMENT', 'TEXT', 'CHOICE'].includes(
        item.responseType,
      )
    ) {
      fail('items.responseType', `unknown response type on ${item.key}`);
    }
    if (
      ![
        'CRITICAL',
        'HIGH',
        'MAJOR',
        'MEDIUM',
        'MINOR',
        'LOW',
        'ADVISORY',
        'INFO',
      ].includes(item.severity)
    ) {
      fail('items.severity', `unknown severity on ${item.key}`);
    }
    if (!['ON_FAIL', 'ON_ATTENTION', 'SAFETY_HOLD', 'NONE'].includes(item.holdEffect)) {
      fail('items.holdEffect', `unknown hold effect on ${item.key}`);
    }
    if (item.holdEffect === 'ON_ATTENTION' && item.responseType !== 'PASS_FAIL_ATTENTION') {
      fail(
        'items.holdEffect',
        `ON_ATTENTION requires a PASS_FAIL_ATTENTION response type on ${item.key}`,
      );
    }
    if (
      ![
        'OPERATOR',
        'MACHINE_SUPERVISOR',
        'TRAINED_INSPECTOR',
        'COMPETENT_PERSON',
        'COMPETENT_PERSON_EXTERNAL',
        'MANUFACTURER_TECHNICIAN',
      ].includes(item.competency)
    ) {
      fail('items.competency', `unknown competency on ${item.key}`);
    }
    // Unanswered must never count as passed — structural invariant: required
    // items are explicitly required in the resolution output, never defaulted.
  }
}

export class MachineHealthService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly authorizer: HealthAuthorizer,
    private readonly opAssert: OpAssert,
    private readonly batchEvaluator: BatchEvaluator,
    /** Company self-approval policy — absent means self-review is always
     *  denied (fail-closed, identical to an all-off policy). */
    private readonly selfApproval?: import('../../policy/self-approval-service.js').SelfApprovalPolicyService,
  ) {}

  private sapMeta(
    grant: import('../../policy/self-approval-service.js').SelfApprovalGrant | null,
    creatorPrincipalId: string | null,
  ): Record<string, Prisma.InputJsonValue> {
    if (grant === null || this.selfApproval === undefined) return {};
    return this.selfApproval.auditEnrichment(grant, creatorPrincipalId);
  }

  private tx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.prisma.$transaction((tx) => fn(tx));
  }

  private async audit(
    tx: Tx,
    actor: ActorContext,
    entry: {
      action: string;
      entityType: string;
      entityId: string;
      companyId: string;
      changedFields: Record<string, { before: unknown; after: unknown }>;
      metadata?: Record<string, unknown>;
    },
  ) {
    await tx.auditLog.create({
      data: auditEntry(actor, entry) as never,
    });
  }

  /** Machinery departments of the company — candidates for batch evaluation. */
  private async machineryDepartmentIds(companyId: string, siteId?: string): Promise<string[]> {
    const rows = await this.prisma.department.findMany({
      where: {
        companyId,
        category: 'MACHINERY',
        status: 'ACTIVE',
        ...(siteId ? { siteId } : {}),
      },
      select: { id: true },
    });
    return rows.map((r) => r.id);
  }

  /** Company-scope configuration authority: API permission at company target
   *  plus the configure operation effective at any machinery department. A
   *  site-level user without company-scope permission cannot silently change
   *  company-wide templates for every site. */
  private async assertCompanyConfigAuthority(
    actor: ActorContext,
    companyId: string,
    operationKey: string,
  ): Promise<void> {
    if (typeof this.authorizer.resolveReadableScopes === 'function') {
      const scopes = await this.authorizer.resolveReadableScopes(
        actor.actorId,
        'MACHINERY_CATEGORY_CONFIGURE',
        companyId,
      );
      if (scopes === null) {
        throw new ForbiddenError('ACCESS_DENIED', 'Insufficient permission for this scope');
      }
      if (scopes.companyWide) return;
      if (
        scopes.headOfficeIds.length === 0 &&
        scopes.projectIds.length === 0 &&
        scopes.siteIds.length === 0
      ) {
        throw new ForbiddenError('ACCESS_DENIED', 'Insufficient permission for this scope');
      }
    } else {
      await this.authorizer.assertPermission(
        actor.actorId,
        'MACHINERY_CATEGORY_CONFIGURE',
        COMPANY_TARGET(companyId),
      );
      return;
    }
    const deptIds = await this.machineryDepartmentIds(companyId);
    const effective = await this.batchEvaluator(actor, companyId, operationKey, deptIds);
    if (effective.size === 0) {
      throw new ForbiddenError(
        'OPERATION_NOT_ASSIGNED',
        `${operationKey} is not effective for you at any machinery department`,
      );
    }
  }

  /** Site/machine-scoped authority: API permission at the site (or company)
   *  plus the operation effective at the machine's backing department. */
  private async assertScopedConfigAuthority(
    actor: ActorContext,
    companyId: string,
    operationKey: string,
    departmentId: string,
    siteId: string,
  ): Promise<void> {
    const companyWide = await this.authorizer.hasPermission(
      actor.actorId,
      'MACHINERY_CATEGORY_CONFIGURE',
      COMPANY_TARGET(companyId),
    );
    if (!companyWide) {
      await this.authorizer.assertPermission(
        actor.actorId,
        'MACHINERY_CATEGORY_CONFIGURE',
        siteTarget(companyId, siteId),
      );
    }
    await this.opAssert(actor, companyId, departmentId, operationKey);
  }

  /** Public wrapper for library read access used by routes. */
  async assertLibraryReadAccess(actor: ActorContext, companyId: string): Promise<void> {
    return this.assertReadAuthority(actor, companyId);
  }

  /** Machine-scoped read access for previews. Machine configuration is
   *  tenant-private: the API permission is required at company scope or at
   *  the machine's site (project/head-office authority covers the site
   *  through the scope chain). An operation assignment alone never
   *  substitutes — operations gate what you can DO, permissions gate what
   *  you can SEE, and the checks stay separate. */
  async assertMachineReadAccess(
    actor: ActorContext,
    companyId: string,
    machineId: string,
  ): Promise<void> {
    const companyWide = await this.authorizer.hasPermission(
      actor.actorId,
      'MACHINERY_MACHINE_READ',
      COMPANY_TARGET(companyId),
    );
    if (companyWide) return;
    const machine = await this.prisma.machine.findFirst({
      where: { id: machineId, companyId },
      select: { siteId: true, departmentId: true },
    });
    if (!machine) throw new MachineryEntityNotFoundError('MACHINE');
    const siteRead = await this.authorizer.hasPermission(
      actor.actorId,
      'MACHINERY_MACHINE_READ',
      siteTarget(companyId, machine.siteId),
    );
    if (siteRead) return;
    throw new ForbiddenError('ACCESS_DENIED', 'no read authority for this machine');
  }

  /** Starter-library reference content — read-only catalogue view. */
  async libraryRead(actor: ActorContext, companyId: string) {
    await this.assertReadAuthority(actor, companyId);
    return {
      libraryVersion: STARTER_LIBRARY.libraryVersion,
      meta: STARTER_LIBRARY.meta,
      sources: STARTER_LIBRARY.sources,
      categories: STARTER_LIBRARY.categories.map((c) => ({
        key: c.key,
        name: c.name,
        equipmentKind: c.equipmentKind ?? null,
        powered: c.powered ?? false,
        machineTypes: c.machineTypes ?? [],
        purposeCoverage: c.purposeCoverage ?? {},
        templates: c.checklistTemplates.map((t) => ({
          key: t.key,
          purpose: t.purpose,
          inspectorCompetency: t.inspectorCompetency ?? null,
          recurrence: t.recurrence ?? null,
          note: t.note ?? null,
          itemCount: t.items.length,
          items: t.items,
        })),
        documentRequirements: c.documentRequirements ?? [],
      })),
    };
  }

  /** Resolve the actor's resource-specific read scope in a bounded number
   *  of queries: scope enumeration through the established access-control
   *  mechanism, then ONE batched descent of projects/head-offices to their
   *  child sites. */
  private async resolveReadScope(actor: ActorContext, companyId: string): Promise<HealthReadScope> {
    const scopes = await this.authorizer.resolveReadableScopes(
      actor.actorId,
      'MACHINERY_MACHINE_READ',
      companyId,
    );
    const siteIds = new Set<string>(scopes?.siteIds ?? []);
    if (
      scopes !== null &&
      !scopes.companyWide &&
      (scopes.projectIds.length > 0 || scopes.headOfficeIds.length > 0)
    ) {
      // project/head-office authority covers child sites — one batched query
      const sites = await this.prisma.site.findMany({
        where: {
          companyId,
          OR: [
            ...(scopes.projectIds.length > 0 ? [{ projectId: { in: scopes.projectIds } }] : []),
            ...(scopes.headOfficeIds.length > 0
              ? [{ project: { headOfficeId: { in: scopes.headOfficeIds } } }]
              : []),
          ],
        },
        select: { id: true },
        take: 1000,
      });
      for (const site of sites) siteIds.add(site.id);
    }
    const deptIds = await this.machineryDepartmentIds(companyId);
    const effective = await this.batchEvaluator(actor, companyId, OP_LIBRARY_VIEW, deptIds);
    const configScopes = await this.authorizer.resolveReadableScopes(
      actor.actorId,
      'MACHINERY_CATEGORY_CONFIGURE',
      companyId,
    );
    const hasConfigPerm =
      configScopes !== null &&
      (configScopes.companyWide ||
        configScopes.headOfficeIds.length > 0 ||
        configScopes.projectIds.length > 0 ||
        configScopes.siteIds.length > 0);
    const effectiveConfig = hasConfigPerm
      ? await this.batchEvaluator(actor, companyId, OP_CHECKLIST_CONFIGURE, deptIds)
      : new Set<string>();
    const effectiveDocReqConfig = hasConfigPerm
      ? await this.batchEvaluator(
          actor,
          companyId,
          'MACHINERY_DOCUMENT_REQUIREMENTS_CONFIGURE',
          deptIds,
        )
      : new Set<string>();
    return {
      companyWide: scopes?.companyWide === true,
      siteIds,
      libraryBrowse: effective.size > 0,
      canConfigureCompanyTemplates: hasConfigPerm && effectiveConfig.size > 0,
      canConfigureDocRequirements: hasConfigPerm && effectiveDocReqConfig.size > 0,
    };
  }

  /** Any read access at all — the gate for list endpoints. The scope
   *  predicates still restrict WHICH rows come back; this only decides
   *  whether the endpoint itself is reachable. */
  private async assertAnyReadAccess(
    actor: ActorContext,
    companyId: string,
  ): Promise<HealthReadScope> {
    const scope = await this.resolveReadScope(actor, companyId);
    if (!scope.companyWide && scope.siteIds.size === 0 && !scope.libraryBrowse) {
      throw new ForbiddenError('ACCESS_DENIED', 'no machine-health read authority in this company');
    }
    return scope;
  }

  /** Prisma where-fragment restricting templates to what the scope may see,
   *  applied in the database query BEFORE pagination. Client filters narrow
   *  further — they never widen. Published company-level reference templates
   *  (COMMON/CATEGORY/MODEL) are browsable by any legitimate reader; drafts
   *  of company-scope templates are company-private; site/machine rows are
   *  visible only inside their authorized sites. */
  private templateVisibilityPredicate(
    scope: HealthReadScope,
  ): Prisma.MachineChecklistTemplateWhereInput[] {
    if (scope.companyWide) return [];
    const or: Prisma.MachineChecklistTemplateWhereInput[] = [
      scope.canConfigureCompanyTemplates
        ? { scopeLevel: { in: ['COMMON', 'CATEGORY', 'MODEL'] } }
        : { scopeLevel: { in: ['COMMON', 'CATEGORY', 'MODEL'] }, status: 'PUBLISHED' },
    ];
    if (scope.siteIds.size > 0) {
      const ids = [...scope.siteIds];
      or.push({ siteId: { in: ids } });
      or.push({ machine: { siteId: { in: ids } } });
    }
    return or;
  }

  /** Detail/version read authorization against the owning resource. */
  private assertTemplateVisible(
    scope: HealthReadScope,
    tpl: {
      scopeLevel: string;
      status: string;
      siteId: string | null;
      machineSiteId?: string | null;
    },
  ): void {
    if (scope.companyWide) return;
    if (
      ['COMMON', 'CATEGORY', 'MODEL'].includes(tpl.scopeLevel) &&
      (tpl.status === 'PUBLISHED' || scope.canConfigureCompanyTemplates)
    )
      return;
    if (tpl.siteId !== null && scope.siteIds.has(tpl.siteId)) return;
    if (tpl.machineSiteId != null && scope.siteIds.has(tpl.machineSiteId)) return;
    throw new MachineryEntityNotFoundError('CHECKLIST_TEMPLATE');
  }

  /** Read authority: library view operation at any machinery department OR
   *  company machine-read permission. Safety collaborators reach this through
   *  cross-department scoped grants — never through fake membership. */
  private async assertReadAuthority(actor: ActorContext, companyId: string): Promise<void> {
    await this.assertAnyReadAccess(actor, companyId);
  }

  private async getTemplateOrThrow(companyId: string, id: string) {
    const tpl = await this.prisma.machineChecklistTemplate.findFirst({
      where: { id, companyId },
    });
    if (!tpl) throw new MachineryEntityNotFoundError('CHECKLIST_TEMPLATE');
    return tpl;
  }

  // -------------------------------------------------------------------------
  // Template CRUD
  // -------------------------------------------------------------------------

  async listTemplates(
    actor: ActorContext,
    companyId: string,
    query: {
      purpose?: string | undefined;
      scopeLevel?: string | undefined;
      status?: string | undefined;
      categoryId?: string | undefined;
      siteId?: string | undefined;
      machineId?: string | undefined;
      cursor?: string | undefined;
      limit?: number | undefined;
    },
  ) {
    const scope = await this.assertAnyReadAccess(actor, companyId);
    const limit = Math.min(Math.max(query.limit ?? 25, 1), 100);
    // Resource-specific read boundary: the visibility predicate is part of
    // the database query BEFORE pagination. Client filters (purpose/status/
    // siteId/...) are intersected — they narrow, never grant.
    const visibility = this.templateVisibilityPredicate(scope);
    const rows = await this.prisma.machineChecklistTemplate.findMany({
      where: {
        companyId,
        ...(visibility.length > 0 ? { OR: visibility } : {}),
        ...(query.purpose ? { purpose: query.purpose } : {}),
        ...(query.scopeLevel ? { scopeLevel: query.scopeLevel } : {}),
        ...(query.status ? { status: query.status } : {}),
        ...(query.categoryId ? { categoryId: query.categoryId } : {}),
        ...(query.siteId ? { siteId: query.siteId } : {}),
        ...(query.machineId ? { machineId: query.machineId } : {}),
      },
      select: {
        id: true,
        key: true,
        name: true,
        purpose: true,
        scopeLevel: true,
        categoryId: true,
        machineTypeKey: true,
        manufacturerKey: true,
        modelKey: true,
        siteId: true,
        machineId: true,
        priority: true,
        status: true,
        latestRevision: true,
        libraryKey: true,
        libraryVersion: true,
        libraryTemplateKey: true,
        locallyModified: true,
        version: true,
        effectiveFrom: true,
        effectiveTo: true,
        createdAt: true,
        updatedAt: true,
      },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      take: limit + 1,
      ...(query.cursor ? { cursor: { id: decodeCursor(query.cursor) }, skip: 1 } : {}),
    });
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const categoryIds = [
      ...new Set(page.map((r) => r.categoryId).filter((id): id is string => id !== null)),
    ];
    const categories =
      categoryIds.length === 0
        ? []
        : await this.prisma.machineryCategory.findMany({
            where: { companyId, id: { in: categoryIds } },
            select: { id: true, key: true, name: true },
          });
    const categoryBy = new Map(categories.map((c) => [c.id, c]));
    return {
      items: page.map((r) => ({
        ...r,
        category: r.categoryId !== null ? (categoryBy.get(r.categoryId) ?? null) : null,
      })),
      nextCursor: hasMore ? encodeCursor(page[page.length - 1]?.id ?? '') : null,
    };
  }

  async getTemplate(actor: ActorContext, companyId: string, id: string) {
    const scope = await this.assertAnyReadAccess(actor, companyId);
    const tpl = await this.getTemplateOrThrow(companyId, id);
    await this.assertTemplateVisibleResolved(scope, tpl);
    const versions = await this.prisma.machineChecklistTemplateVersion.findMany({
      where: { companyId, templateId: id },
      select: {
        id: true,
        revision: true,
        weakeningDetected: true,
        publishedAt: true,
        publishedByPrincipalId: true,
        retiredAt: true,
      },
      orderBy: { revision: 'desc' },
    });
    return { ...tpl, versions };
  }

  async getTemplateVersion(actor: ActorContext, companyId: string, id: string, revision: number) {
    const scope = await this.assertAnyReadAccess(actor, companyId);
    const tpl = await this.getTemplateOrThrow(companyId, id);
    await this.assertTemplateVisibleResolved(scope, tpl);
    const version = await this.prisma.machineChecklistTemplateVersion.findFirst({
      where: { companyId, templateId: id, revision },
    });
    if (!version) throw new MachineryEntityNotFoundError('CHECKLIST_TEMPLATE_VERSION');
    return version;
  }

  /** Resolve machine-bound templates to their machine's site before the
   *  visibility check — the machine's site is the owning resource scope. */
  private async assertTemplateVisibleResolved(
    scope: HealthReadScope,
    tpl: { scopeLevel: string; status: string; siteId: string | null; machineId: string | null },
  ): Promise<void> {
    let machineSiteId: string | null = null;
    if (tpl.machineId !== null) {
      const machine = await this.prisma.machine.findFirst({
        where: { id: tpl.machineId },
        select: { siteId: true },
      });
      machineSiteId = machine?.siteId ?? null;
    }
    this.assertTemplateVisible(scope, { ...tpl, machineSiteId });
  }

  private async validateApplicabilityRefs(
    tx: Tx,
    companyId: string,
    input: TemplateInput,
  ): Promise<void> {
    if (input.categoryId) {
      const cat = await tx.machineryCategory.findFirst({
        where: { id: input.categoryId, companyId },
      });
      if (!cat) fail('categoryId', 'category not found in company');
    }
    if (input.siteId) {
      const site = await tx.site.findFirst({ where: { id: input.siteId, companyId } });
      if (!site) fail('siteId', 'site not found in company');
    }
    if (input.machineId) {
      const machine = await tx.machine.findFirst({ where: { id: input.machineId, companyId } });
      if (!machine) fail('machineId', 'machine not found in company');
    }
  }

  private static validateScopeShape(input: TemplateInput): void {
    if (!KEY_RE.test(input.key))
      fail('key', 'must be lowercase alphanumerics/underscore/hyphen, ≤120 chars');
    if (!input.name || input.name.length > 200) fail('name', 'required, ≤200 chars');
    switch (input.scopeLevel) {
      case 'COMMON':
        if (input.categoryId || input.machineId || input.siteId || input.modelKey) {
          fail(
            'scopeLevel',
            'COMMON templates must not carry category/model/site/machine applicability',
          );
        }
        break;
      case 'CATEGORY':
        if (!input.categoryId) fail('categoryId', 'CATEGORY templates require a category');
        if (input.machineId || input.siteId)
          fail('scopeLevel', 'CATEGORY templates must not carry site/machine applicability');
        break;
      case 'MODEL':
        if (!input.manufacturerKey)
          fail('manufacturerKey', 'MODEL overlays require a manufacturer key');
        if (input.machineId || input.siteId)
          fail('scopeLevel', 'MODEL overlays must not carry site/machine applicability');
        break;
      case 'SITE':
        if (!input.siteId) fail('siteId', 'SITE templates require a site');
        if (input.machineId)
          fail('scopeLevel', 'SITE templates must not carry machine applicability');
        break;
      case 'MACHINE':
        if (!input.machineId) fail('machineId', 'MACHINE templates require a machine');
        break;
    }
  }

  async createTemplate(actor: ActorContext, companyId: string, input: TemplateInput) {
    MachineHealthService.validateScopeShape(input);
    assertValidItems(input.items);
    return this.tx(async (tx) => {
      await this.validateApplicabilityRefs(tx, companyId, input);
      await this.assertWriteAuthority(
        actor,
        companyId,
        input.scopeLevel,
        input.siteId ?? null,
        input.machineId ?? null,
        tx,
      );
      const existing = await tx.machineChecklistTemplate.findFirst({
        where: { companyId, key: input.key },
        select: { id: true },
      });
      if (existing) throw new MachineryConflictError(`template key already exists: ${input.key}`);
      const tpl = await tx.machineChecklistTemplate.create({
        data: {
          companyId,
          key: input.key,
          name: input.name,
          purpose: input.purpose,
          scopeLevel: input.scopeLevel,
          categoryId: input.categoryId ?? null,
          machineTypeKey: input.machineTypeKey ?? null,
          manufacturerKey: input.manufacturerKey ?? null,
          modelKey: input.modelKey ?? null,
          siteId: input.siteId ?? null,
          machineId: input.machineId ?? null,
          priority: input.priority ?? 0,
          // recurrence/effective window are versioned content: they stage on
          // the draft revision row and reach the template row only through an
          // atomic publication. Draft templates expose them via the draft row.
          status: 'DRAFT',
        },
      });
      const recurrenceError = validateRecurrence(input.recurrenceJson ?? null);
      if (recurrenceError !== null) fail('recurrenceJson', recurrenceError);
      // Draft items live on a pending revision buffer: stored as revision 0
      // is avoided — drafts keep items in a version row only at publish. The
      // working draft items are carried on the template creation response and
      // persisted in the first publish payload; for editing before first
      // publish, the draft items are stored in a revision-0 row marked
      // clearly as unpublished working content.
      const draftContent = {
        itemsJson: input.items as unknown as Prisma.InputJsonValue,
        inspectorCompetency: input.inspectorCompetency ?? null,
        includeSectionsJson: (input.includeSections ?? null) as Prisma.InputJsonValue,
        recurrenceJson: (input.recurrenceJson ?? null) as Prisma.InputJsonValue,
        effectiveFrom: input.effectiveFrom ? new Date(input.effectiveFrom) : null,
        effectiveTo: input.effectiveTo ? new Date(input.effectiveTo) : null,
      };
      await tx.machineChecklistTemplateVersion.create({
        data: {
          companyId,
          templateId: tpl.id,
          revision: 0,
          ...draftContent,
          contentHash: computeContentHash({
            itemsJson: draftContent.itemsJson,
            inspectorCompetency: draftContent.inspectorCompetency,
            includeSectionsJson: input.includeSections ?? null,
            recurrenceJson: input.recurrenceJson ?? null,
            effectiveFrom: draftContent.effectiveFrom?.toISOString() ?? null,
            effectiveTo: draftContent.effectiveTo?.toISOString() ?? null,
          }),
          editedByPrincipalId: actor.actorId,
          publishedByPrincipalId: actor.actorId,
          publishedAt: new Date(0), // sentinel: unpublished working draft
          retiredAt: new Date(0), // sentinel pairing — draft rows never resolve
        },
      });
      await this.audit(tx, actor, {
        action: 'MACHINERY_CHECKLIST_TEMPLATE_CREATED',
        entityType: 'MACHINE_CHECKLIST_TEMPLATE',
        entityId: tpl.id,
        companyId,
        changedFields: {
          key: { before: null, after: input.key },
          purpose: { before: null, after: input.purpose },
          scopeLevel: { before: null, after: input.scopeLevel },
        },
      });
      return tpl;
    });
  }

  /** Write-authority router: company-scope template kinds need company-level
   *  permission; site/machine scoped rows go through backing-department
   *  operation enforcement. */
  private async assertWriteAuthority(
    actor: ActorContext,
    companyId: string,
    scopeLevel: string,
    siteId: string | null,
    machineId: string | null,
    tx?: Tx,
  ): Promise<void> {
    if (scopeLevel === 'COMMON' || scopeLevel === 'CATEGORY' || scopeLevel === 'MODEL') {
      await this.assertCompanyConfigAuthority(actor, companyId, OP_CHECKLIST_CONFIGURE);
      return;
    }
    const db = tx ?? this.prisma;
    let deptId: string | null = null;
    let resolvedSiteId = siteId;
    if (machineId) {
      const machine = await db.machine.findFirst({
        where: { id: machineId, companyId },
        select: { departmentId: true, siteId: true },
      });
      if (!machine) throw new MachineryEntityNotFoundError('MACHINE');
      deptId = machine.departmentId;
      resolvedSiteId = machine.siteId;
    } else if (siteId) {
      const deptIds = await this.machineryDepartmentIds(companyId, siteId);
      if (deptIds.length === 0) {
        throw new MachineryValidationError(
          'siteId',
          'no active machinery department backs this site',
        );
      }
      // operation must be effective at at least one backing department
      const effective = await this.batchEvaluator(
        actor,
        companyId,
        OP_CHECKLIST_CONFIGURE,
        deptIds,
      );
      if (effective.size === 0) {
        throw new ForbiddenError(
          'OPERATION_NOT_ASSIGNED',
          `${OP_CHECKLIST_CONFIGURE} not effective at any machinery department of this site`,
        );
      }
      const companyWide = await this.authorizer.hasPermission(
        actor.actorId,
        'MACHINERY_CATEGORY_CONFIGURE',
        COMPANY_TARGET(companyId),
      );
      if (!companyWide) {
        await this.authorizer.assertPermission(
          actor.actorId,
          'MACHINERY_CATEGORY_CONFIGURE',
          siteTarget(companyId, siteId),
        );
      }
      return;
    }
    if (deptId && resolvedSiteId) {
      await this.assertScopedConfigAuthority(
        actor,
        companyId,
        OP_CHECKLIST_CONFIGURE,
        deptId,
        resolvedSiteId,
      );
    }
  }

  async updateTemplate(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: Partial<TemplateInput> & { expectedVersion: number },
  ) {
    const tpl = await this.getTemplateOrThrow(companyId, id);
    if (tpl.status === 'RETIRED') {
      throw new MachineryValidationError('status', 'retired templates are immutable');
    }
    // Binding metadata immutability: priority changes on a PUBLISHED template
    // re-order which template wins at its scope level — a weakening vector
    // that cannot be review-bound to content. Binding changes require
    // retiring this template and configuring its replacement explicitly.
    if (
      input.priority !== undefined &&
      tpl.status === 'PUBLISHED' &&
      input.priority !== tpl.priority
    ) {
      throw new MachineryValidationError(
        'priority',
        'binding priority is immutable once published — retire this template and configure the replacement so the change is reviewed against the full baseline',
      );
    }
    const contentTouched =
      input.items !== undefined ||
      input.inspectorCompetency !== undefined ||
      input.includeSections !== undefined ||
      input.recurrenceJson !== undefined ||
      input.effectiveFrom !== undefined ||
      input.effectiveTo !== undefined;
    await this.tx(async (tx) => {
      await this.assertWriteAuthority(
        actor,
        companyId,
        tpl.scopeLevel,
        tpl.siteId,
        tpl.machineId,
        tx,
      );
      if (input.items) assertValidItems(input.items);
      if (input.recurrenceJson !== undefined) {
        const recurrenceError = validateRecurrence(input.recurrenceJson);
        if (recurrenceError !== null) fail('recurrenceJson', recurrenceError);
      }
      // optimistic concurrency on metadata
      const updated = await tx.machineChecklistTemplate.updateMany({
        where: { id, companyId, version: input.expectedVersion },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.priority !== undefined && tpl.status !== 'PUBLISHED'
            ? { priority: input.priority }
            : {}),
          version: { increment: 1 },
          locallyModified: tpl.libraryKey ? true : tpl.locallyModified,
        },
      });
      if (updated.count === 0) {
        throw new MachineryVersionConflictError();
      }
      if (contentTouched) {
        // All content — items, competency, sections, recurrence, effective
        // window — stages on the working-draft row ONLY. Published content is
        // never mutated by draft edits; changes publish atomically.
        const draftRevision = tpl.status === 'DRAFT' ? 0 : tpl.latestRevision + 1;
        const draft = await tx.machineChecklistTemplateVersion.findFirst({
          where: { companyId, templateId: id, revision: draftRevision, publishedAt: new Date(0) },
        });
        if (!draft) {
          throw new MachineryValidationError(
            'status',
            'content may only be edited on an open draft — published content is immutable; create a new revision draft first',
          );
        }
        const nextItems = input.items ?? (draft.itemsJson as unknown as ChecklistItem[]);
        const nextCompetency =
          input.inspectorCompetency !== undefined
            ? (input.inspectorCompetency ?? null)
            : draft.inspectorCompetency;
        const nextSections =
          input.includeSections !== undefined
            ? (input.includeSections ?? null)
            : (draft.includeSectionsJson as unknown as unknown[] | null);
        const nextRecurrence =
          input.recurrenceJson !== undefined
            ? (input.recurrenceJson ?? null)
            : (draft.recurrenceJson as unknown);
        const nextEffectiveFrom =
          input.effectiveFrom !== undefined
            ? input.effectiveFrom
              ? new Date(input.effectiveFrom)
              : null
            : draft.effectiveFrom;
        const nextEffectiveTo =
          input.effectiveTo !== undefined
            ? input.effectiveTo
              ? new Date(input.effectiveTo)
              : null
            : draft.effectiveTo;
        const nextHash = computeContentHash({
          itemsJson: nextItems,
          inspectorCompetency: nextCompetency,
          includeSectionsJson: nextSections,
          recurrenceJson: nextRecurrence,
          effectiveFrom: nextEffectiveFrom?.toISOString() ?? null,
          effectiveTo: nextEffectiveTo?.toISOString() ?? null,
        });
        await tx.machineChecklistTemplateVersion.update({
          where: { id: draft.id },
          data: {
            itemsJson: nextItems as unknown as Prisma.InputJsonValue,
            inspectorCompetency: nextCompetency,
            includeSectionsJson: (nextSections ?? null) as Prisma.InputJsonValue,
            recurrenceJson: (nextRecurrence ?? null) as Prisma.InputJsonValue,
            effectiveFrom: nextEffectiveFrom,
            effectiveTo: nextEffectiveTo,
            // Content binding: the hash changes with every edit — any review
            // recorded against earlier content no longer matches and cannot
            // publish. The review row is never rewritten; the binding simply
            // fails closed.
            contentHash: nextHash,
            editedByPrincipalId: actor.actorId,
          },
        });
        if (tpl.libraryKey) {
          await tx.machineChecklistTemplate.update({
            where: { id },
            data: { locallyModified: true },
          });
        }
      }
      await this.audit(tx, actor, {
        action: 'MACHINERY_CHECKLIST_TEMPLATE_UPDATED',
        entityType: 'MACHINE_CHECKLIST_TEMPLATE',
        entityId: id,
        companyId,
        changedFields: {
          fields: {
            before: null,
            after: Object.keys(input).filter((k) => k !== 'expectedVersion'),
          },
        },
      });
    });
    // Read AFTER commit: re-reading through the non-transactional client
    // inside the open transaction would return the pre-commit version row
    // (MVCC), breaking the optimistic-concurrency chain for callers.
    return this.getTemplateOrThrow(companyId, id);
  }

  /**
   * Open a new revision draft on a PUBLISHED template. Copies the currently
   * published items into an unpublished working row at latestRevision + 1;
   * item edits then flow through updateTemplate, and publication follows the
   * usual weakening-protected path. Published revisions stay immutable —
   * this never rewrites existing content.
   */
  async createRevision(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: { expectedVersion: number },
  ) {
    const tpl = await this.getTemplateOrThrow(companyId, id);
    if (tpl.status !== 'PUBLISHED') {
      throw new MachineryValidationError(
        'status',
        'only PUBLISHED templates can open a new revision draft',
      );
    }
    return this.tx(async (tx) => {
      await this.assertWriteAuthority(
        actor,
        companyId,
        tpl.scopeLevel,
        tpl.siteId,
        tpl.machineId,
        tx,
      );
      const updated = await tx.machineChecklistTemplate.updateMany({
        where: { id, companyId, version: input.expectedVersion },
        data: { version: { increment: 1 } },
      });
      if (updated.count === 0) throw new MachineryVersionConflictError();
      const nextRevision = tpl.latestRevision + 1;
      const existing = await tx.machineChecklistTemplateVersion.findFirst({
        where: { companyId, templateId: id, revision: nextRevision },
        select: { id: true },
      });
      if (existing) {
        throw new MachineryConflictError(
          'revision draft already open at revision ' + String(nextRevision),
        );
      }
      const current = await tx.machineChecklistTemplateVersion.findFirst({
        where: { companyId, templateId: id, revision: tpl.latestRevision },
      });
      if (!current) throw new MachineryEntityNotFoundError('CHECKLIST_TEMPLATE_VERSION');
      // The draft opens as an exact copy of the published content including
      // the published recurrence/effective window (carried on the template
      // row) — edits then stage on this draft, never on published state.
      const copiedHash = computeContentHash({
        itemsJson: current.itemsJson,
        inspectorCompetency: current.inspectorCompetency,
        includeSectionsJson: current.includeSectionsJson ?? null,
        recurrenceJson: tpl.recurrenceJson ?? null,
        effectiveFrom: tpl.effectiveFrom?.toISOString() ?? null,
        effectiveTo: tpl.effectiveTo?.toISOString() ?? null,
      });
      await tx.machineChecklistTemplateVersion.create({
        data: {
          companyId,
          templateId: id,
          revision: nextRevision,
          itemsJson: current.itemsJson as Prisma.InputJsonValue,
          inspectorCompetency: current.inspectorCompetency,
          includeSectionsJson: (current.includeSectionsJson ?? null) as Prisma.InputJsonValue,
          recurrenceJson: (tpl.recurrenceJson ?? null) as Prisma.InputJsonValue,
          effectiveFrom: tpl.effectiveFrom,
          effectiveTo: tpl.effectiveTo,
          contentHash: copiedHash,
          editedByPrincipalId: actor.actorId,
          publishedByPrincipalId: actor.actorId,
          publishedAt: new Date(0),
          retiredAt: new Date(0),
        },
      });
      await this.audit(tx, actor, {
        action: 'MACHINERY_CHECKLIST_REVISION_DRAFT_CREATED',
        entityType: 'MACHINE_CHECKLIST_TEMPLATE',
        entityId: id,
        companyId,
        changedFields: { revision: { before: null, after: nextRevision } },
      });
      return { revision: nextRevision, draft: true, version: input.expectedVersion + 1 };
    });
  }

  /** Independent weakening review — bound to the EXACT draft content under
   *  review. The recorded content hash must still match at publication: any
   *  edit invalidates the approval, and the review can never be reused for a
   *  different change or a later recurrence amendment. Reviews are accepted
   *  only on unpublished draft revisions — published and historical versions
   *  are immutable records that no review endpoint may rewrite. */
  async recordWeakeningReview(
    actor: ActorContext,
    companyId: string,
    templateId: string,
    input: {
      revision: number;
      notes: string;
    },
  ) {
    const tpl = await this.getTemplateOrThrow(companyId, templateId);
    if (tpl.status === 'RETIRED') {
      throw new MachineryValidationError('status', 'retired templates accept no reviews');
    }
    return this.tx(async (tx) => {
      await this.assertWriteAuthorityForOp(actor, companyId, tpl, OP_CRITICAL_REVIEW, tx);
      if (!input.notes || input.notes.length < 10)
        fail('notes', 'review notes required (≥10 chars)');
      const row = await tx.machineChecklistTemplateVersion.findFirst({
        where: { companyId, templateId, revision: input.revision },
      });
      if (!row) throw new MachineryEntityNotFoundError('CHECKLIST_TEMPLATE_VERSION');
      // Lifecycle guard: only unpublished working drafts are reviewable.
      // The sentinel pairing (publishedAt epoch) marks draft rows.
      if (row.publishedAt.getTime() !== 0) {
        throw new MachineryValidationError(
          'revision',
          'weakening reviews apply to unpublished draft revisions only — published versions are immutable historical records',
        );
      }
      const contentHash = row.contentHash ?? hashVersionRow(row);
      // Separation of duties against the people who made the reviewed change:
      // the editor of the draft content can never review it.
      const editor = row.editedByPrincipalId ?? row.publishedByPrincipalId;
      let weakSelfGrant: import('../../policy/self-approval-service.js').SelfApprovalGrant | null = null;
      if (editor === actor.actorId) {
        const err = new ForbiddenError(
          'SELF_REVIEW_PROHIBITED',
          'weakening review must be independent — the editor cannot review their own weakening',
        );
        if (this.selfApproval === undefined) throw err;
        weakSelfGrant = await this.selfApproval.enforceSelfApproval(
          tx,
          actor,
          companyId,
          'MACHINERY_WORK_REPORT',
          { siteId: tpl.siteId ?? null, projectId: null },
          err,
        );
      }
      // Atomic claim: the review binds to the hash visible at review time;
      // a concurrent edit either lands first (the update matches zero rows
      // and the reviewer re-reads) or after (the publish-time comparison
      // fails). Either way the outcome is deterministic.
      const claimed = await tx.machineChecklistTemplateVersion.updateMany({
        where: { id: row.id, contentHash },
        data: {
          weakeningReviewedByPrincipalId: actor.actorId,
          weakeningReviewNotes: input.notes.slice(0, 1000),
          weakeningReviewedAt: new Date(),
          weakeningReviewedContentHash: contentHash,
        },
      });
      if (claimed.count === 0) {
        throw new MachineryVersionConflictError();
      }
      await this.audit(tx, actor, {
        action: 'MACHINERY_CHECKLIST_WEAKENING_REVIEWED',
        entityType: 'MACHINE_CHECKLIST_TEMPLATE',
        entityId: templateId,
        companyId,
        changedFields: {
          revision: { before: null, after: input.revision },
          reviewedContentHash: { before: null, after: contentHash },
        },
        ...(weakSelfGrant !== null
          ? { metadata: this.sapMeta(weakSelfGrant, editor) }
          : {}),
      });
      return { reviewed: true, revision: input.revision, contentHash };
    });
  }

  private async assertWriteAuthorityForOp(
    actor: ActorContext,
    companyId: string,
    tpl: { scopeLevel: string; siteId: string | null; machineId: string | null },
    operationKey: string,
    tx?: Tx,
  ): Promise<void> {
    if (
      tpl.scopeLevel === 'COMMON' ||
      tpl.scopeLevel === 'CATEGORY' ||
      tpl.scopeLevel === 'MODEL'
    ) {
      await this.assertCompanyConfigAuthority(actor, companyId, operationKey);
      return;
    }
    const db = tx ?? this.prisma;
    if (tpl.machineId) {
      const machine = await db.machine.findFirst({
        where: { id: tpl.machineId, companyId },
        select: { departmentId: true, siteId: true },
      });
      if (!machine) throw new MachineryEntityNotFoundError('MACHINE');
      await this.assertScopedConfigAuthority(
        actor,
        companyId,
        operationKey,
        machine.departmentId,
        machine.siteId,
      );
      return;
    }
    if (tpl.siteId) {
      const deptIds = await this.machineryDepartmentIds(companyId, tpl.siteId);
      const effective = await this.batchEvaluator(actor, companyId, operationKey, deptIds);
      if (effective.size === 0) {
        throw new ForbiddenError(
          'OPERATION_NOT_ASSIGNED',
          `${operationKey} not effective at any machinery department of this site`,
        );
      }
      const companyWide = await this.authorizer.hasPermission(
        actor.actorId,
        'MACHINERY_CATEGORY_CONFIGURE',
        COMPANY_TARGET(companyId),
      );
      if (!companyWide) {
        await this.authorizer.assertPermission(
          actor.actorId,
          'MACHINERY_CATEGORY_CONFIGURE',
          siteTarget(companyId, tpl.siteId),
        );
      }
    }
  }

  /** Inheritance order: less specific first. The draft template's own level
   *  and anything more specific are NOT part of its baseline. */
  private static readonly INHERITANCE_ORDER: readonly string[] = [
    'COMMON',
    'CATEGORY',
    'MODEL',
    'SITE',
    'MACHINE',
  ];

  /** Compute the applicable published baseline for a template publish: the
   *  composed content resolution would use for affected machines EXCLUDING
   *  the template's own scope level and below. Keys resolve most-specific-
   *  first, mirroring resolution semantics. Ambiguous equal-priority binding
   *  at any inherited level fails closed — publication is rejected with a
   *  clear error rather than classified against a guess. */
  private async computeInheritedBaseline(
    tx: Tx,
    companyId: string,
    tpl: {
      scopeLevel: string;
      purpose: string;
      categoryId: string | null;
      machineTypeKey: string | null;
      manufacturerKey: string | null;
      siteId: string | null;
      machineId: string | null;
    },
  ): Promise<{
    items: Map<string, { item: ChecklistItem; templateId: string; revision: number }>;
    contributing: { templateId: string; revision: number }[];
  }> {
    const levelIndex = MachineHealthService.INHERITANCE_ORDER.indexOf(tpl.scopeLevel);
    const inheritedLevels = MachineHealthService.INHERITANCE_ORDER.slice(
      0,
      Math.max(levelIndex, 0),
    );
    const empty = {
      items: new Map<string, { item: ChecklistItem; templateId: string; revision: number }>(),
      contributing: [],
    };
    if (inheritedLevels.length === 0) return empty;
    const machine = tpl.machineId
      ? await tx.machine.findFirst({
          where: { id: tpl.machineId, companyId },
          select: {
            categoryId: true,
            siteId: true,
            subcategory: true,
            manufacturer: true,
            model: true,
          },
        })
      : null;
    const categoryId = tpl.categoryId ?? machine?.categoryId ?? null;
    // Resolution composes per purpose — the inherited baseline is the
    // composition for THIS template's purpose only. Cross-purpose templates
    // never compete for a winner and never overlay each other's keys.
    const candidates = await tx.machineChecklistTemplate.findMany({
      where: {
        companyId,
        status: 'PUBLISHED',
        purpose: tpl.purpose,
        scopeLevel: { in: inheritedLevels },
      },
      select: {
        id: true,
        scopeLevel: true,
        categoryId: true,
        machineTypeKey: true,
        manufacturerKey: true,
        modelKey: true,
        siteId: true,
        machineId: true,
        priority: true,
        currentVersionId: true,
        latestRevision: true,
      },
      take: 200,
    });
    const norm = (v: string | null | undefined) => (v ?? '').toLowerCase();
    const matches = (c: (typeof candidates)[number]): boolean => {
      switch (c.scopeLevel) {
        case 'COMMON':
          return true;
        case 'CATEGORY':
          return categoryId !== null && c.categoryId === categoryId;
        case 'MODEL': {
          if (machine) {
            if (
              c.machineTypeKey &&
              machine.subcategory &&
              norm(c.machineTypeKey) !== norm(machine.subcategory)
            )
              return false;
            if (
              c.manufacturerKey &&
              machine.manufacturer &&
              norm(c.manufacturerKey) !== norm(machine.manufacturer)
            )
              return false;
            if (c.modelKey && machine.model && norm(c.modelKey) !== norm(machine.model))
              return false;
            return true;
          }
          return categoryId !== null && (c.categoryId === null || c.categoryId === categoryId);
        }
        case 'SITE': {
          const siteId = tpl.siteId ?? machine?.siteId ?? null;
          return siteId !== null && c.siteId === siteId;
        }
        default:
          return false;
      }
    };
    const byLevel = new Map<string, (typeof candidates)[number][]>();
    for (const c of candidates.filter(matches)) {
      const list = byLevel.get(c.scopeLevel) ?? [];
      list.push(c);
      byLevel.set(c.scopeLevel, list);
    }
    // Union semantics: every version of every key in ANY matching
    // inherited published template is baseline content. Weakening analysis
    // compares the draft against the MOST PROTECTIVE inherited variant per
    // key — winner composition can never mask protective content, and
    // templates that would not compete in resolution cannot false-positive
    // an ambiguity here. More-specific levels overwrite less-specific ones
    // for the representative variant, mirroring resolution precedence.
    const items = new Map<string, { item: ChecklistItem; templateId: string; revision: number }>();
    const contributing: { templateId: string; revision: number }[] = [];
    for (const level of inheritedLevels) {
      const group = byLevel.get(level);
      if (!group || group.length === 0) continue;
      for (const candidate of group) {
        if (!candidate.currentVersionId) continue;
        const version = await tx.machineChecklistTemplateVersion.findFirst({
          where: { companyId, id: candidate.currentVersionId, publishedAt: { not: new Date(0) } },
        });
        if (!version) continue;
        contributing.push({ templateId: candidate.id, revision: version.revision });
        for (const item of version.itemsJson as unknown as ChecklistItem[]) {
          // keep the most protective variant per key: highest severity rank,
          // then required — deterministic across scan order.
          const SEVERITY_RANK: Record<string, number> = {
            ADVISORY: 0,
            MINOR: 1,
            MAJOR: 2,
            CRITICAL: 3,
          };
          const existing = items.get(item.key);
          if (
            !existing ||
            (SEVERITY_RANK[item.severity] ?? 0) > (SEVERITY_RANK[existing.item.severity] ?? 0) ||
            ((SEVERITY_RANK[item.severity] ?? 0) === (SEVERITY_RANK[existing.item.severity] ?? 0) &&
              item.required &&
              !existing.item.required)
          ) {
            items.set(item.key, { item, templateId: candidate.id, revision: version.revision });
          }
        }
      }
    }
    return { items, contributing };
  }

  /** Publish the working draft as the next immutable revision — atomically,
   *  with weakening analysis against the ACTUAL applicable published
   *  baseline (own published revision + inherited composition), review
   *  verification bound to the exact reviewed content hash, and override
   *  fingerprint invalidation so approved overrides never ride forward onto
   *  a changed baseline. */
  async publishTemplate(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: { expectedVersion: number },
  ) {
    const tpl = await this.getTemplateOrThrow(companyId, id);
    if (tpl.status === 'RETIRED') {
      throw new MachineryValidationError('status', 'retired templates cannot be published');
    }
    // Rejection-persistence plumbing: the reviewer-facing weakening analysis
    // must survive the rollback of the rejected publication attempt.
    // Holder object: closure assignments are invisible to control-flow
    // narrowing, so the catch block reads a property instead of a local.
    const rejected: { analysis: { draftId: string; findings: WeakeningFinding[] } | null } = {
      analysis: null,
    };
    try {
      return await this.tx(async (tx) => {
        await this.assertWriteAuthority(
          actor,
          companyId,
          tpl.scopeLevel,
          tpl.siteId,
          tpl.machineId,
          tx,
        );
        const draftRevision =
          tpl.status === 'DRAFT' && tpl.latestRevision === 0 ? 0 : tpl.latestRevision + 1;
        const publishRevisionEarly = draftRevision === 0 ? 1 : draftRevision;
        // Version-guard claim FIRST: this UPDATE takes the template row lock
        // for the rest of the transaction. Concurrent publishers serialize on
        // it — after the winner commits the loser's WHERE (version =
        // expectedVersion) matches nothing and it exits 409 before touching
        // any version row. Everything below runs inside the same transaction,
        // so any later failure rolls this claim back cleanly.
        const claim = await tx.machineChecklistTemplate.updateMany({
          where: { id, companyId, version: input.expectedVersion },
          data: {
            status: 'PUBLISHED',
            latestRevision: publishRevisionEarly,
            version: { increment: 1 },
          },
        });
        if (claim.count === 0) {
          throw new MachineryVersionConflictError();
        }
        const draft = await tx.machineChecklistTemplateVersion.findFirst({
          where: { companyId, templateId: id, revision: draftRevision, publishedAt: new Date(0) },
        });
        if (!draft) {
          throw new MachineryValidationError(
            'items',
            'no working draft to publish — edit items first',
          );
        }
        const items = draft.itemsJson as unknown as ChecklistItem[];
        assertValidItems(items);
        // ---- weakening analysis against the applicable baseline -------------
        const findings: WeakeningFinding[] = [];
        const ownPublished = tpl.currentVersionId
          ? await tx.machineChecklistTemplateVersion.findFirst({
              where: { companyId, id: tpl.currentVersionId, publishedAt: { not: new Date(0) } },
            })
          : null;
        const ownKeys = new Set<string>();
        if (ownPublished) {
          const ownItems = ownPublished.itemsJson as unknown as ChecklistItem[];
          for (const i of ownItems) ownKeys.add(i.key);
          findings.push(...analyzeRevisionWeakening(ownItems, items));
        }
        // Overlay replacement: draft keys that collide with inherited content
        // replace it in resolution — first publication included. Inherited-only
        // keys absent from the draft are NOT removals (composition still
        // supplies them); keys the template itself published before are handled
        // by the own-revision comparison above.
        if (tpl.scopeLevel !== 'COMMON' && tpl.scopeLevel !== 'CATEGORY') {
          const baseline = await this.computeInheritedBaseline(tx, companyId, tpl);
          for (const draftItem of items) {
            if (ownKeys.has(draftItem.key)) continue;
            const inherited = baseline.items.get(draftItem.key);
            if (inherited) {
              findings.push(...compareItems(inherited.item, draftItem));
            }
          }
        }
        // Recurrence/effective-window: published baseline vs staged draft —
        // never a self-comparison. Draft edits never mutated published state,
        // so tpl.recurrenceJson IS the current published recurrence.
        findings.push(
          ...analyzeRecurrenceWeakeningFull(
            tpl.recurrenceJson ?? null,
            draft.recurrenceJson ?? null,
          ),
        );
        findings.push(
          ...analyzeEffectiveWindowWeakening(
            {
              from: tpl.effectiveFrom?.toISOString() ?? null,
              to: tpl.effectiveTo?.toISOString() ?? null,
            },
            {
              from: draft.effectiveFrom?.toISOString() ?? null,
              to: draft.effectiveTo?.toISOString() ?? null,
            },
          ),
        );
        // ---- exact-content review verification ------------------------------
        if (findings.length > 0) {
          const contentHash = draft.contentHash ?? hashVersionRow(draft);
          const editor = draft.editedByPrincipalId ?? draft.publishedByPrincipalId;
          const reviewed =
            draft.weakeningReviewedByPrincipalId != null &&
            draft.weakeningReviewedContentHash === contentHash &&
            draft.weakeningReviewedByPrincipalId !== actor.actorId &&
            draft.weakeningReviewedByPrincipalId !== editor;
          if (!reviewed) {
            rejected.analysis = { draftId: draft.id, findings };
            throw new MachineryWeakeningReviewRequiredError(
              `weakening detected — independent review of THIS exact draft content required before publication: ${findings.map((f) => `${f.kind}(${f.itemKey})`).join(', ')}`,
            );
          }
        }
        // ---- atomic publish --------------------------------------------------
        const publishRevision = draftRevision === 0 ? 1 : draftRevision;
        const contentHash = draft.contentHash ?? hashVersionRow(draft);
        const publishPayload = {
          itemsJson: items as unknown as Prisma.InputJsonValue,
          inspectorCompetency: draft.inspectorCompetency,
          includeSectionsJson: (draft.includeSectionsJson ?? null) as Prisma.InputJsonValue,
          recurrenceJson: (draft.recurrenceJson ?? null) as Prisma.InputJsonValue,
          effectiveFrom: draft.effectiveFrom,
          effectiveTo: draft.effectiveTo,
          contentHash,
          weakeningDetected: findings.length > 0,
          weakeningSummaryJson:
            findings.length > 0
              ? (findings as unknown as Prisma.InputJsonValue)
              : (null as unknown as Prisma.InputJsonValue),
          weakeningReviewedByPrincipalId: draft.weakeningReviewedByPrincipalId,
          weakeningReviewNotes: draft.weakeningReviewNotes,
          publishedByPrincipalId: actor.actorId,
          publishedAt: new Date(),
        };
        if (draftRevision === 0) {
          // move working content to revision 1 and remove the sentinel row
          await tx.machineChecklistTemplateVersion.delete({ where: { id: draft.id } });
          await tx.machineChecklistTemplateVersion.create({
            data: {
              companyId,
              templateId: id,
              revision: publishRevision,
              ...publishPayload,
            },
          });
        } else {
          await tx.machineChecklistTemplateVersion.update({
            where: { id: draft.id },
            data: publishPayload,
          });
        }
        // Recurrence/effective window stage onto the template row — the row
        // lock is already held by the version-guard claim above, so this is a
        // plain update inside the same atomic transaction.
        await tx.machineChecklistTemplate.update({
          where: { id },
          data: {
            recurrenceJson: (draft.recurrenceJson ?? null) as Prisma.InputJsonValue,
            effectiveFrom: draft.effectiveFrom,
            effectiveTo: draft.effectiveTo,
          },
        });
        const versionRow = await tx.machineChecklistTemplateVersion.findFirst({
          where: { companyId, templateId: id, revision: publishRevision },
          select: { id: true },
        });
        await tx.machineChecklistTemplate.update({
          where: { id },
          data: { currentVersionId: versionRow?.id ?? null },
        });
        // ---- baseline-change invalidation ------------------------------------
        // Approved overrides whose classification fingerprint references this
        // template no longer describe reality — they go STALE and stop applying
        // in resolution until resubmitted and re-reviewed against the new
        // baseline. Historical decisions are never rewritten: the review record
        // stays, only the applicability status moves.
        const fingerprinted = await tx.machineChecklistOverride.findMany({
          where: { companyId, status: 'APPROVED' },
          select: { id: true, baselineFingerprintJson: true },
          take: 500,
        });
        const staleIds = fingerprinted
          .filter((o) => {
            const fp = o.baselineFingerprintJson as {
              contributing?: { templateId?: string }[];
            } | null;
            return (
              Array.isArray(fp?.contributing) && fp.contributing.some((c) => c.templateId === id)
            );
          })
          .map((o) => o.id);
        if (staleIds.length > 0) {
          await tx.machineChecklistOverride.updateMany({
            where: { id: { in: staleIds }, companyId, status: 'APPROVED' },
            data: { status: 'STALE', version: { increment: 1 } },
          });
          await this.audit(tx, actor, {
            action: 'MACHINERY_CHECKLIST_OVERRIDES_STALED',
            entityType: 'MACHINE_CHECKLIST_TEMPLATE',
            entityId: id,
            companyId,
            changedFields: { staleOverrideIds: { before: null, after: staleIds } },
          });
        }
        await this.audit(tx, actor, {
          action: 'MACHINERY_CHECKLIST_TEMPLATE_PUBLISHED',
          entityType: 'MACHINE_CHECKLIST_TEMPLATE',
          entityId: id,
          companyId,
          changedFields: {
            revision: { before: tpl.latestRevision, after: publishRevision },
            weakeningDetected: { before: null, after: findings.length > 0 },
          },
        });
        return {
          published: true,
          revision: publishRevision,
          weakeningDetected: findings.length > 0,
          weakeningFindings: findings,
        };
      });
    } catch (err) {
      // Persist the reviewer-facing analysis outside the rolled-back
      // transaction — best-effort, never masking the rejection itself.
      if (rejected.analysis !== null) {
        const analysis = rejected.analysis;
        await this.prisma.machineChecklistTemplateVersion
          .update({
            where: { id: analysis.draftId },
            data: {
              weakeningDetected: true,
              weakeningSummaryJson: analysis.findings as unknown as Prisma.InputJsonValue,
            },
          })
          .catch(() => undefined);
      }
      throw err;
    }
  }

  /** Retire — archival never destroys machines, versions, or evidence. */
  async retireTemplate(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: { expectedVersion: number; reason: string },
  ) {
    const tpl = await this.getTemplateOrThrow(companyId, id);
    if (!input.reason || input.reason.length < 5)
      fail('reason', 'retirement reason required (≥5 chars)');
    return this.tx(async (tx) => {
      await this.assertWriteAuthority(
        actor,
        companyId,
        tpl.scopeLevel,
        tpl.siteId,
        tpl.machineId,
        tx,
      );
      // Retirement removes every check this template contributes to
      // resolution. When published content carries critical or verified
      // checks, retirement is itself a weakening decision and requires the
      // critical-review operation — never just configure authority.
      if (tpl.status === 'PUBLISHED' && tpl.currentVersionId) {
        const published = await tx.machineChecklistTemplateVersion.findFirst({
          where: { companyId, id: tpl.currentVersionId },
          select: { itemsJson: true },
        });
        const items = (published?.itemsJson ?? []) as unknown as ChecklistItem[];
        const protectedContent = items.some(
          (i) =>
            i.severity === 'CRITICAL' ||
            i.status === 'REVIEWED_REQUIREMENT' ||
            (i.required && i.holdEffect !== 'NONE'),
        );
        if (protectedContent) {
          await this.assertWriteAuthorityForOp(actor, companyId, tpl, OP_CRITICAL_REVIEW, tx);
        }
      }
      const updated = await tx.machineChecklistTemplate.updateMany({
        where: { id, companyId, version: input.expectedVersion },
        data: { status: 'RETIRED', version: { increment: 1 } },
      });
      if (updated.count === 0) {
        throw new MachineryVersionConflictError();
      }
      await this.audit(tx, actor, {
        action: 'MACHINERY_CHECKLIST_TEMPLATE_RETIRED',
        entityType: 'MACHINE_CHECKLIST_TEMPLATE',
        entityId: id,
        companyId,
        changedFields: {
          status: { before: tpl.status, after: 'RETIRED' },
          reason: { before: null, after: input.reason.slice(0, 200) },
        },
      });
      return { retired: true };
    });
  }

  // -------------------------------------------------------------------------
  // Starter-library import — creates DRAFT templates only, idempotent,
  // never overwrites company customization.
  // -------------------------------------------------------------------------

  async importLibrary(
    actor: ActorContext,
    companyId: string,
    input: {
      categoryKeys?: string[];
      idempotencyKey?: string;
    },
  ) {
    await this.assertCompanyConfigAuthority(actor, companyId, OP_CHECKLIST_CONFIGURE);
    // The coherent provisioning flow — identical to automatic onboarding and
    // authorized reconciliation: resolve-or-create every category BEFORE
    // linking templates, repair provenance-carrying orphans, never overwrite
    // local modification. (The historical direct-write import orphaned
    // CATEGORY templates with categoryId=null; that path is gone.)
    const provisioning = new MachineLibraryProvisioningService(this.prisma);
    const outcome = await this.prisma.$transaction(async (tx) => {
      const inner = await provisioning.provisionCompanyLibraryInTx(tx, {
        companyId,
        actorPrincipalId: actor.actorId,
        mode: 'IMPORT',
        ...(input.categoryKeys !== undefined ? { categoryKeys: input.categoryKeys } : {}),
      });
      await this.audit(tx, actor, {
        action: 'MACHINERY_LIBRARY_IMPORTED',
        entityType: 'MACHINE_CHECKLIST_TEMPLATE',
        entityId: companyId,
        companyId,
        changedFields: {
          imported: { before: null, after: inner.templatesCreated },
          libraryVersion: { before: null, after: LIBRARY_VERSION },
          idempotencyKey: { before: null, after: input.idempotencyKey ?? null },
        },
      });
      return inner;
    });
    // Per-template outcome rows for the import response — derived from the
    // final state, never from guesses: created in this run vs already present
    // (at current library version) vs upgrade available (older version).
    const wanted = input.categoryKeys ?? STARTER_LIBRARY.categories.map((c) => c.key);
    const results: {
      templateKey: string;
      outcome: 'IMPORTED' | 'ALREADY_EXISTS' | 'UPGRADE_AVAILABLE';
    }[] = [];
    for (const catKey of wanted) {
      const libCat = STARTER_LIBRARY.categories.find((c) => c.key === catKey);
      if (libCat === undefined) continue;
      for (const tpl of libCat.checklistTemplates) {
        const row = await this.prisma.machineChecklistTemplate.findFirst({
          where: { companyId, libraryKey: LIBRARY_KEY, libraryTemplateKey: tpl.key },
          select: { libraryVersion: true, createdAt: true },
        });
        results.push({
          templateKey: tpl.key,
          outcome:
            row === null
              ? 'IMPORTED' // unreachable in practice — the flow just wrote it
              : row.libraryVersion !== LIBRARY_VERSION
                ? 'UPGRADE_AVAILABLE'
                : 'ALREADY_EXISTS',
        });
      }
    }
    return {
      libraryVersion: LIBRARY_VERSION,
      results,
      importedCount: outcome.templatesCreated,
      categoriesCreated: outcome.categoriesCreated,
      relinkedOrphans: outcome.relinkedOrphans,
      note: 'All starter content imports as DRAFT — nothing activates a compliance restriction automatically.',
    };
  }

  /** Upgrade comparison: imported templates whose library version differs,
   *  with item-level diffs. Never overwrites local changes. */
  async libraryUpgrades(actor: ActorContext, companyId: string) {
    await this.assertReadAuthority(actor, companyId);
    const imported = await this.prisma.machineChecklistTemplate.findMany({
      where: { companyId, libraryKey: LIBRARY_KEY },
      select: {
        id: true,
        key: true,
        libraryTemplateKey: true,
        libraryVersion: true,
        locallyModified: true,
        categoryId: true,
        status: true,
      },
      take: 500,
    });
    const upgrades = [];
    for (const tpl of imported) {
      if (tpl.libraryVersion === LIBRARY_VERSION) continue;
      const libTpl = STARTER_LIBRARY.categories
        .flatMap((c) => c.checklistTemplates)
        .find((t) => t.key === tpl.libraryTemplateKey);
      if (!libTpl) continue;
      // Exact published version only — unpublished drafts never masquerade
      // as the company's adopted content in upgrade comparisons.
      const published = await this.prisma.machineChecklistTemplateVersion.findFirst({
        where: { companyId, templateId: tpl.id, publishedAt: { not: new Date(0) } },
        orderBy: { revision: 'desc' },
        select: { itemsJson: true },
      });
      const currentKeys = new Set(
        ((published?.itemsJson ?? []) as unknown as ChecklistItem[]).map((i) => i.key),
      );
      const libraryKeys = new Set(libTpl.items.map((i) => i.key));
      upgrades.push({
        templateId: tpl.id,
        templateKey: tpl.key,
        importedVersion: tpl.libraryVersion,
        currentLibraryVersion: LIBRARY_VERSION,
        locallyModified: tpl.locallyModified,
        itemsAddedInLibrary: [...libraryKeys].filter((k) => !currentKeys.has(k)),
        itemsRemovedInLibrary: [...currentKeys].filter((k) => !libraryKeys.has(k)),
        note: 'Comparison only — re-import never overwrites local customization. Adopt upgrades by explicit edit + publish.',
      });
    }
    return { libraryVersion: LIBRARY_VERSION, upgrades };
  }

  // -------------------------------------------------------------------------
  // Overrides — propose / submit / review
  // -------------------------------------------------------------------------

  async proposeOverride(
    actor: ActorContext,
    companyId: string,
    input: {
      machineId?: string;
      siteId?: string;
      action: 'ADD' | 'REMOVE' | 'MODIFY';
      itemKey: string;
      item?: ChecklistItem;
      reason: string;
    },
  ) {
    if (!input.machineId && !input.siteId) fail('machineId', 'machineId or siteId required');
    if (input.machineId && input.siteId)
      fail('machineId', 'machineId and siteId are mutually exclusive');
    if (!input.reason || input.reason.length < 10)
      fail('reason', 'reason required (≥10 chars) — overrides are audited decisions');
    if ((input.action === 'ADD' || input.action === 'MODIFY') && !input.item) {
      fail('item', `${input.action} requires the full item definition`);
    }
    if (input.item) assertValidItems([input.item]);
    return this.tx(async (tx) => {
      let deptId: string;
      let siteId: string;
      if (input.machineId) {
        const machine = await tx.machine.findFirst({
          where: { id: input.machineId, companyId },
          select: { departmentId: true, siteId: true },
        });
        if (!machine) throw new MachineryEntityNotFoundError('MACHINE');
        deptId = machine.departmentId;
        siteId = machine.siteId;
      } else {
        const deptIds = await this.machineryDepartmentIds(companyId, input.siteId);
        const backing = deptIds[0];
        // input.siteId is guaranteed truthy here: the entry validation
        // rejected the both-missing case before branching.
        if (backing === undefined) {
          throw new MachineryValidationError(
            'siteId',
            'no active machinery department at this site',
          );
        }
        deptId = backing;
        siteId = input.siteId ?? '';
      }
      // propose authority: override-propose operation effective at ANY
      // backing department of the target — never an arbitrary first one.
      // Safety collaborators reach it through cross-department scoped grants.
      const companyWide = await this.authorizer.hasPermission(
        actor.actorId,
        'MACHINERY_MACHINE_MANAGE',
        COMPANY_TARGET(companyId),
      );
      if (!companyWide) {
        await this.authorizer.assertPermission(
          actor.actorId,
          'MACHINERY_MACHINE_READ',
          siteTarget(companyId, siteId),
        );
      }
      // machine overrides: the machine's own backing department exactly.
      // site overrides: every machinery department backing the site — never
      // an arbitrary first one.
      const proposeDeptIds = input.machineId
        ? [deptId]
        : await this.machineryDepartmentIds(companyId, siteId);
      const proposeEffective = await this.batchEvaluator(
        actor,
        companyId,
        OP_OVERRIDE_PROPOSE,
        proposeDeptIds,
      );
      if (proposeEffective.size === 0) {
        throw new ForbiddenError(
          'OPERATION_NOT_ASSIGNED',
          OP_OVERRIDE_PROPOSE + ' not effective at any backing department of this target',
        );
      }
      // Criticality classification against the ACTUAL applicable published
      // configuration — machine and site overrides alike. Unknown baselines
      // fail closed: a REMOVE/MODIFY of content we cannot locate is rejected,
      // never classified harmless.
      const baseline = await this.computeOverrideBaseline(
        tx,
        companyId,
        { machineId: input.machineId ?? null, siteId: input.siteId ?? null },
        input.itemKey,
      );
      if ((input.action === 'REMOVE' || input.action === 'MODIFY') && baseline.item === null) {
        throw new MachineryValidationError(
          'itemKey',
          `item '${input.itemKey}' is not present in the applicable published configuration for this target — cannot establish whether the change weakens a required check (fail-closed)`,
        );
      }
      // Union classification: weakening ANY applicable published variant
      // is weakening — never masked by winner composition or ambiguity.
      const variantFindings = new Map<string, WeakeningFinding>();
      if (input.action !== 'ADD' || baseline.variants.length > 0) {
        for (const variant of baseline.variants) {
          const classified = classifyOverride(
            input.action === 'ADD' ? 'MODIFY' : input.action,
            variant.item,
            input.item ?? null,
          );
          for (const f of classified.findings) variantFindings.set(f.kind, f);
        }
      }
      const findings = [...variantFindings.values()];
      const criticalityClass: 'STANDARD' | 'CRITICAL_REVIEW' =
        findings.length > 0 ? 'CRITICAL_REVIEW' : 'STANDARD';
      const override = await tx.machineChecklistOverride.create({
        data: {
          companyId,
          machineId: input.machineId ?? null,
          siteId: input.siteId ?? null,
          action: input.action,
          itemKey: input.itemKey,
          itemJson: (input.item ?? null) as unknown as Prisma.InputJsonValue,
          reason: input.reason.slice(0, 1000),
          criticalityClass,
          status: 'DRAFT',
          proposedByPrincipalId: actor.actorId,
          baselineFingerprintJson: baseline.fingerprint,
          baselineItemJson: (baseline.item ?? null) as unknown as Prisma.InputJsonValue,
        },
      });
      await this.audit(tx, actor, {
        action: 'MACHINERY_CHECKLIST_OVERRIDE_PROPOSED',
        entityType: 'MACHINE_CHECKLIST_OVERRIDE',
        entityId: override.id,
        companyId,
        changedFields: {
          action: { before: null, after: input.action },
          itemKey: { before: null, after: input.itemKey },
          criticalityClass: { before: null, after: criticalityClass },
          weakeningFindings: { before: null, after: findings.map((f) => f.kind) },
        },
      });
      return { ...override, weakeningFindings: findings };
    });
  }

  /** Compute the override baseline: every version of the item key as it
   *  appears in the EXACT applicable published configuration for the target,
   *  across all matching published templates and purposes, using exact
   *  published versions only.
   *
   *  Union semantics: classification never depends on winner composition.
   *  If ANY applicable published template carries the key, weakening that
   *  version is weakening — conservative in the fail-safe direction, immune
   *  to false ambiguity (templates serving different categories/models never
   *  compete here, and genuine resolution ambiguity cannot hide protective
   *  content). Unknown baselines still fail closed: REMOVE/MODIFY of a key
   *  absent everywhere is rejected by the caller.
   *
   *  The fingerprint records every contributing template version so a
   *  baseline change anywhere marks the approval STALE. */
  private async computeOverrideBaseline(
    tx: Tx,
    companyId: string,
    target: { machineId: string | null; siteId: string | null },
    itemKey: string,
  ): Promise<{
    item: ChecklistItem | null;
    variants: { item: ChecklistItem; templateId: string; revision: number }[];
    fingerprint: { contributing: { templateId: string; revision: number }[] };
  }> {
    let machine: {
      categoryId: string;
      siteId: string;
      subcategory: string | null;
      manufacturer: string | null;
      model: string | null;
    } | null = null;
    let siteId: string | null = target.siteId;
    if (target.machineId) {
      machine = await tx.machine.findFirst({
        where: { id: target.machineId, companyId },
        select: {
          categoryId: true,
          siteId: true,
          subcategory: true,
          manufacturer: true,
          model: true,
        },
      });
      if (!machine) throw new MachineryEntityNotFoundError('MACHINE');
      siteId = machine.siteId;
    }
    const categoryId = machine?.categoryId ?? null;
    const candidates = await tx.machineChecklistTemplate.findMany({
      where: { companyId, status: 'PUBLISHED' },
      select: {
        id: true,
        scopeLevel: true,
        purpose: true,
        categoryId: true,
        machineTypeKey: true,
        manufacturerKey: true,
        modelKey: true,
        siteId: true,
        machineId: true,
        priority: true,
        currentVersionId: true,
      },
      orderBy: { id: 'asc' },
      take: 200,
    });
    const norm = (v: string | null | undefined) => (v ?? '').toLowerCase();
    const matches = (c: (typeof candidates)[number]): boolean => {
      switch (c.scopeLevel) {
        case 'COMMON':
          return true;
        case 'CATEGORY':
          // machine override: exact category. site override: any category —
          // machines of every category at the site inherit their templates.
          return categoryId !== null ? c.categoryId === categoryId : true;
        case 'MODEL':
          if (machine) {
            if (
              c.machineTypeKey &&
              machine.subcategory &&
              norm(c.machineTypeKey) !== norm(machine.subcategory)
            )
              return false;
            if (
              c.manufacturerKey &&
              machine.manufacturer &&
              norm(c.manufacturerKey) !== norm(machine.manufacturer)
            )
              return false;
            if (c.modelKey && machine.model && norm(c.modelKey) !== norm(machine.model))
              return false;
            return true;
          }
          return true;
        case 'SITE':
          return siteId !== null && c.siteId === siteId;
        case 'MACHINE':
          return target.machineId !== null && c.machineId === target.machineId;
        default:
          return false;
      }
    };
    // deterministic scan order: scope specificity, then priority desc, id asc
    const SCOPE_RANK: Record<string, number> = {
      COMMON: 0,
      CATEGORY: 1,
      MODEL: 2,
      SITE: 3,
      MACHINE: 4,
    };
    const matching = candidates
      .filter(matches)
      .sort(
        (a, b) =>
          (SCOPE_RANK[a.scopeLevel] ?? 0) - (SCOPE_RANK[b.scopeLevel] ?? 0) ||
          b.priority - a.priority ||
          a.id.localeCompare(b.id),
      );
    const variants: { item: ChecklistItem; templateId: string; revision: number }[] = [];
    for (const c of matching) {
      if (!c.currentVersionId) continue;
      const version = await tx.machineChecklistTemplateVersion.findFirst({
        where: { companyId, id: c.currentVersionId, publishedAt: { not: new Date(0) } },
      });
      if (!version) continue;
      const found = (version.itemsJson as unknown as ChecklistItem[]).find(
        (i) => i.key === itemKey,
      );
      if (found) {
        variants.push({ item: found, templateId: c.id, revision: version.revision });
      }
    }
    // representative baseline item: the most protective variant (severity,
    // then required) — deterministic given the sorted scan.
    const SEVERITY_RANK: Record<string, number> = { ADVISORY: 0, MINOR: 1, MAJOR: 2, CRITICAL: 3 };
    const strongest = variants.reduce<(typeof variants)[number] | null>(
      (best, v) =>
        best === null ||
        (SEVERITY_RANK[v.item.severity] ?? 0) > (SEVERITY_RANK[best.item.severity] ?? 0) ||
        ((SEVERITY_RANK[v.item.severity] ?? 0) === (SEVERITY_RANK[best.item.severity] ?? 0) &&
          v.item.required &&
          !best.item.required)
          ? v
          : best,
      null,
    );
    return {
      item: strongest?.item ?? null,
      variants,
      fingerprint: {
        contributing: variants.map((v) => ({ templateId: v.templateId, revision: v.revision })),
      },
    };
  }

  async submitOverride(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: { expectedVersion: number },
  ) {
    return this.tx(async (tx) => {
      const override = await this.getOverrideOrThrow(tx, companyId, id);
      if (override.status !== 'DRAFT' && override.status !== 'STALE') {
        throw new MachineryValidationError(
          'status',
          'only DRAFT or STALE overrides can be submitted',
        );
      }
      if (override.proposedByPrincipalId !== actor.actorId) {
        throw new ForbiddenError(
          'NOT_PROPOSER',
          'only the proposer submits their override for review',
        );
      }
      // STALE resubmission: the baseline moved under the previously approved
      // override — classification and fingerprint are recomputed against the
      // CURRENT applicable published configuration. The re-review evaluates
      // what the override means now, never what it meant before.
      const recompute: Record<string, unknown> = {};
      if (override.status === 'STALE') {
        const baseline = await this.computeOverrideBaseline(
          tx,
          companyId,
          { machineId: override.machineId, siteId: override.siteId },
          override.itemKey,
        );
        if (
          (override.action === 'REMOVE' || override.action === 'MODIFY') &&
          baseline.item === null
        ) {
          throw new MachineryValidationError(
            'itemKey',
            'the item is no longer present in the applicable published configuration — this override is moot and cannot be resubmitted',
          );
        }
        const classified = classifyOverride(
          override.action as 'ADD' | 'REMOVE' | 'MODIFY',
          baseline.item,
          override.itemJson as unknown as ChecklistItem | null,
        );
        recompute.criticalityClass = classified.criticalityClass;
        recompute.baselineFingerprintJson = baseline.fingerprint;
        recompute.baselineItemJson = baseline.item ?? null;
      }
      const updated = await tx.machineChecklistOverride.updateMany({
        where: { id, companyId, version: input.expectedVersion, status: override.status },
        data: {
          status: 'PENDING_REVIEW',
          version: { increment: 1 },
          // fresh review cycle: prior review identity never carries forward
          reviewedByPrincipalId: null,
          reviewNotes: null,
          reviewedAt: null,
          ...recompute,
        },
      });
      if (updated.count === 0) throw new MachineryVersionConflictError();
      await this.audit(tx, actor, {
        action: 'MACHINERY_CHECKLIST_OVERRIDE_SUBMITTED',
        entityType: 'MACHINE_CHECKLIST_OVERRIDE',
        entityId: id,
        companyId,
        changedFields: { status: { before: 'DRAFT', after: 'PENDING_REVIEW' } },
      });
      return { submitted: true };
    });
  }

  private async getOverrideOrThrow(tx: Tx, companyId: string, id: string) {
    const override = await tx.machineChecklistOverride.findFirst({ where: { id, companyId } });
    if (!override) throw new MachineryEntityNotFoundError('CHECKLIST_OVERRIDE');
    return override;
  }

  async reviewOverride(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: {
      decision: 'APPROVED' | 'REJECTED';
      notes?: string;
      expectedVersion: number;
    },
  ) {
    return this.tx(async (tx) => {
      const override = await this.getOverrideOrThrow(tx, companyId, id);
      if (override.status !== 'PENDING_REVIEW') {
        throw new MachineryValidationError(
          'status',
          'only PENDING_REVIEW overrides can be decided',
        );
      }
      let ovrSelfGrant: import('../../policy/self-approval-service.js').SelfApprovalGrant | null = null;
      if (override.proposedByPrincipalId === actor.actorId) {
        const err = new ForbiddenError(
          'SELF_REVIEW_PROHIBITED',
          'the proposer cannot review their own override',
        );
        if (this.selfApproval === undefined) throw err;
        ovrSelfGrant = await this.selfApproval.enforceSelfApproval(
          tx,
          actor,
          companyId,
          'MACHINERY_WORK_REPORT',
          { siteId: override.siteId ?? null, projectId: null },
          err,
        );
      }
      // review authority: the operation must be effective at ANY backing
      // department of the override target — never an arbitrary 'first'
      // department. Machine overrides have exactly one backing department;
      // site overrides evaluate across all of the site's machinery
      // departments.
      const deptIds = await this.overrideBackingDepartments(
        tx,
        companyId,
        override.machineId,
        override.siteId,
      );
      const opKey =
        override.criticalityClass === 'CRITICAL_REVIEW'
          ? OP_CRITICAL_REVIEW
          : OP_CHECKLIST_CONFIGURE;
      const effective = await this.batchEvaluator(actor, companyId, opKey, deptIds);
      if (effective.size === 0) {
        throw new ForbiddenError(
          'OPERATION_NOT_ASSIGNED',
          `${opKey} not effective at any backing department of this override`,
        );
      }
      const updated = await tx.machineChecklistOverride.updateMany({
        where: { id, companyId, version: input.expectedVersion, status: 'PENDING_REVIEW' },
        data: {
          status: input.decision,
          reviewedByPrincipalId: actor.actorId,
          reviewNotes: input.notes?.slice(0, 1000) ?? null,
          reviewedAt: new Date(),
          version: { increment: 1 },
        },
      });
      if (updated.count === 0) {
        throw new MachineryVersionConflictError();
      }
      if (input.decision === 'APPROVED') {
        // Same-scope same-key supersession — deterministic conflict handling:
        // the newly approved override supersedes every previously approved
        // override targeting the same item key at the same scope. Resolution
        // never sees two live conflicting approvals for one key.
        const conflicting = await tx.machineChecklistOverride.findMany({
          where: {
            companyId,
            id: { not: id },
            itemKey: override.itemKey,
            status: 'APPROVED',
            ...(override.machineId !== null
              ? { machineId: override.machineId }
              : { siteId: override.siteId, machineId: null }),
          },
          select: { id: true },
          take: 100,
        });
        if (conflicting.length > 0) {
          await tx.machineChecklistOverride.updateMany({
            where: { id: { in: conflicting.map((c) => c.id) }, companyId, status: 'APPROVED' },
            data: { status: 'SUPERSEDED', supersedesId: id, version: { increment: 1 } },
          });
          await this.audit(tx, actor, {
            action: 'MACHINERY_CHECKLIST_OVERRIDES_SUPERSEDED',
            entityType: 'MACHINE_CHECKLIST_OVERRIDE',
            entityId: id,
            companyId,
            changedFields: { supersededIds: { before: null, after: conflicting.map((c) => c.id) } },
          });
        }
      }
      await this.audit(tx, actor, {
        action:
          input.decision === 'APPROVED'
            ? 'MACHINERY_CHECKLIST_OVERRIDE_APPROVED'
            : 'MACHINERY_CHECKLIST_OVERRIDE_REJECTED',
        entityType: 'MACHINE_CHECKLIST_OVERRIDE',
        entityId: id,
        companyId,
        changedFields: {
          status: { before: 'PENDING_REVIEW', after: input.decision },
          criticalityClass: { before: null, after: override.criticalityClass },
          // internal approval is never a waiver of any applicable legal
          // requirement — the decision is a company configuration choice only.
          legalWaiverDisclaimer: {
            before: null,
            after: 'internal approval is not a waiver of any applicable legal requirement',
          },
        },
        ...(ovrSelfGrant !== null
          ? { metadata: this.sapMeta(ovrSelfGrant, override.proposedByPrincipalId) }
          : {}),
      });
      return { decided: true, decision: input.decision };
    });
  }

  private async overrideBackingDepartments(
    tx: Tx,
    companyId: string,
    machineId: string | null,
    siteId: string | null,
  ): Promise<string[]> {
    if (machineId) {
      const machine = await tx.machine.findFirst({
        where: { id: machineId, companyId },
        select: { departmentId: true },
      });
      if (!machine) throw new MachineryEntityNotFoundError('MACHINE');
      return [machine.departmentId];
    }
    if (siteId) {
      const deptIds = await this.machineryDepartmentIds(companyId, siteId);
      if (deptIds.length === 0)
        throw new MachineryValidationError('siteId', 'no active machinery department at this site');
      return deptIds;
    }
    throw new MachineryValidationError('scope', 'override has no target');
  }

  async listOverrides(
    actor: ActorContext,
    companyId: string,
    query: {
      machineId?: string | undefined;
      siteId?: string | undefined;
      status?: string | undefined;
      cursor?: string | undefined;
      limit?: number | undefined;
    },
  ) {
    const scope = await this.assertAnyReadAccess(actor, companyId);
    const limit = Math.min(Math.max(query.limit ?? 25, 1), 100);
    const rows = await this.prisma.machineChecklistOverride.findMany({
      where: {
        companyId,
        ...(scope.companyWide
          ? {}
          : scope.siteIds.size > 0
            ? {
                OR: [
                  { siteId: { in: [...scope.siteIds] } },
                  { machine: { siteId: { in: [...scope.siteIds] } } },
                ],
              }
            : // operation-only browsers see no tenant override configuration
              { id: { equals: '00000000-0000-0000-0000-000000000000' } }),
        ...(query.machineId ? { machineId: query.machineId } : {}),
        ...(query.siteId ? { siteId: query.siteId } : {}),
        ...(query.status ? { status: query.status } : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(query.cursor ? { cursor: { id: decodeCursor(query.cursor) }, skip: 1 } : {}),
    });
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    return {
      items: page,
      nextCursor: hasMore ? encodeCursor(page[page.length - 1]?.id ?? '') : null,
    };
  }

  async getOverride(actor: ActorContext, companyId: string, id: string) {
    const scope = await this.assertAnyReadAccess(actor, companyId);
    const override = await this.prisma.machineChecklistOverride.findFirst({
      where: { id, companyId },
      include: { machine: { select: { siteId: true } } },
    });
    if (!override) throw new MachineryEntityNotFoundError('CHECKLIST_OVERRIDE');
    if (!scope.companyWide) {
      const owningSite = override.siteId ?? override.machine?.siteId ?? null;
      if (owningSite === null || !scope.siteIds.has(owningSite)) {
        // existence is not disclosed across the boundary
        throw new MachineryEntityNotFoundError('CHECKLIST_OVERRIDE');
      }
    }
    return override;
  }

  // -------------------------------------------------------------------------
  // Document requirements
  // -------------------------------------------------------------------------

  async createDocumentRequirement(
    actor: ActorContext,
    companyId: string,
    input: DocumentRequirementInput,
  ) {
    await this.assertCompanyConfigAuthority(actor, companyId, OP_DOCREQ_CONFIGURE);
    return this.tx(async (tx) => {
      const docType = await tx.machineryDocumentType.findFirst({
        where: { id: input.documentTypeId, companyId, status: 'ACTIVE' },
      });
      if (!docType)
        throw new MachineryValidationError(
          'documentTypeId',
          'document type not found or not active',
        );
      if (input.categoryId) {
        const cat = await tx.machineryCategory.findFirst({
          where: { id: input.categoryId, companyId },
        });
        if (!cat) fail('categoryId', 'category not found');
      }
      if (input.siteId) {
        const site = await tx.site.findFirst({ where: { id: input.siteId, companyId } });
        if (!site) fail('siteId', 'site not found');
      }
      const req = await tx.machineDocumentRequirement.create({
        data: {
          companyId,
          documentTypeId: input.documentTypeId,
          categoryId: input.categoryId ?? null,
          machineTypeKey: input.machineTypeKey ?? null,
          ownershipKind: input.ownershipKind ?? null,
          siteId: input.siteId ?? null,
          appliesTo: input.appliesTo ?? [],
          requiredAtStage: input.requiredAtStage,
          verificationRequired: input.verificationRequired ?? true,
          // Phase A: blocking flags are configuration data only — they never
          // gate onboarding acceptance in this phase.
          blocking: input.blocking ?? false,
          validityWindowDays: input.validityWindowDays ?? null,
          reminderLeadDays: input.reminderLeadDays ?? null,
          status: 'DRAFT',
        },
      });
      await this.audit(tx, actor, {
        action: 'MACHINERY_DOCUMENT_REQUIREMENT_CREATED',
        entityType: 'MACHINE_DOCUMENT_REQUIREMENT',
        entityId: req.id,
        companyId,
        changedFields: { documentTypeId: { before: null, after: input.documentTypeId } },
      });
      return req;
    });
  }

  async updateDocumentRequirement(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: Partial<DocumentRequirementInput> & {
      expectedVersion: number;
      status?: 'DRAFT' | 'ACTIVE' | 'RETIRED';
    },
  ) {
    return this.tx(async (tx) => {
      const req = await tx.machineDocumentRequirement.findFirst({ where: { id, companyId } });
      if (!req) throw new MachineryEntityNotFoundError('DOCUMENT_REQUIREMENT');
      if (req.siteId) {
        const deptIds = await this.machineryDepartmentIds(companyId, req.siteId);
        const effective = await this.batchEvaluator(actor, companyId, OP_DOCREQ_CONFIGURE, deptIds);
        if (effective.size === 0) {
          throw new ForbiddenError(
            'OPERATION_NOT_ASSIGNED',
            `${OP_DOCREQ_CONFIGURE} not effective at backing departments of this site`,
          );
        }
      } else {
        await this.assertCompanyConfigAuthority(actor, companyId, OP_DOCREQ_CONFIGURE);
      }
      const updated = await tx.machineDocumentRequirement.updateMany({
        where: { id, companyId, version: input.expectedVersion },
        data: {
          ...(input.ownershipKind !== undefined ? { ownershipKind: input.ownershipKind } : {}),
          ...(input.appliesTo !== undefined ? { appliesTo: input.appliesTo } : {}),
          ...(input.requiredAtStage !== undefined
            ? { requiredAtStage: input.requiredAtStage }
            : {}),
          ...(input.verificationRequired !== undefined
            ? { verificationRequired: input.verificationRequired }
            : {}),
          ...(input.blocking !== undefined ? { blocking: input.blocking } : {}),
          ...(input.validityWindowDays !== undefined
            ? { validityWindowDays: input.validityWindowDays }
            : {}),
          ...(input.reminderLeadDays !== undefined
            ? { reminderLeadDays: input.reminderLeadDays }
            : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
          version: { increment: 1 },
        },
      });
      if (updated.count === 0) throw new MachineryVersionConflictError();
      await this.audit(tx, actor, {
        action: 'MACHINERY_DOCUMENT_REQUIREMENT_UPDATED',
        entityType: 'MACHINE_DOCUMENT_REQUIREMENT',
        entityId: id,
        companyId,
        changedFields: {
          fields: {
            before: null,
            after: Object.keys(input).filter((k) => k !== 'expectedVersion'),
          },
        },
      });
      return tx.machineDocumentRequirement.findFirst({ where: { id, companyId } });
    });
  }

  async listDocumentRequirements(
    actor: ActorContext,
    companyId: string,
    query: {
      categoryId?: string | undefined;
      siteId?: string | undefined;
      status?: string | undefined;
      cursor?: string | undefined;
      limit?: number | undefined;
    },
  ) {
    const scope = await this.assertAnyReadAccess(actor, companyId);
    const limit = Math.min(Math.max(query.limit ?? 25, 1), 100);
    const rows = await this.prisma.machineDocumentRequirement.findMany({
      where: {
        companyId,
        ...(scope.companyWide
          ? {}
          : {
              OR: [
                // ACTIVE company-level rows are reference configuration every
                // legitimate reader may apply in previews; drafts stay private
                // unless the caller holds document-requirements configure authority.
                scope.canConfigureDocRequirements
                  ? { siteId: null }
                  : { siteId: null, status: 'ACTIVE' },
                ...(scope.siteIds.size > 0 ? [{ siteId: { in: [...scope.siteIds] } }] : []),
              ],
            }),
        ...(query.categoryId ? { categoryId: query.categoryId } : {}),
        ...(query.siteId ? { siteId: query.siteId } : {}),
        ...(query.status ? { status: query.status } : {}),
      },
      include: {
        documentType: {
          select: {
            id: true,
            key: true,
            name: true,
            sensitive: true,
            requiresExpiry: true,
            requiresVerification: true,
          },
        },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(query.cursor ? { cursor: { id: decodeCursor(query.cursor) }, skip: 1 } : {}),
    });
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const categoryIds = [
      ...new Set(page.map((r) => r.categoryId).filter((id): id is string => id !== null)),
    ];
    const categories =
      categoryIds.length === 0
        ? []
        : await this.prisma.machineryCategory.findMany({
            where: { companyId, id: { in: categoryIds } },
            select: { id: true, key: true, name: true },
          });
    const categoryBy = new Map(categories.map((c) => [c.id, c]));
    return {
      items: page.map((r) => ({
        ...r,
        category: r.categoryId !== null ? (categoryBy.get(r.categoryId) ?? null) : null,
      })),
      nextCursor: hasMore ? encodeCursor(page[page.length - 1]?.id ?? '') : null,
    };
  }
}

function encodeCursor(id: string): string {
  return Buffer.from(JSON.stringify({ id }), 'utf8').toString('base64url');
}
function decodeCursor(cursor: string): string {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      id?: unknown;
    };
    if (typeof parsed.id !== 'string') throw new Error('bad');
    return parsed.id;
  } catch {
    throw new MachineryValidationError('cursor', 'is not a valid keyset cursor');
  }
}
