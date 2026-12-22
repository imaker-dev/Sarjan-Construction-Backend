import type { ActorContext } from '../organization/types.js';
import { auditEntry } from '../organization/service.js';
import type { ScopeTarget } from '../access-control/service.js';
import type {
  MachineryAuthorizer,
  MachineryRepos,
  MachineryUnitOfWork,
  MachineryProvider,
  MachineryCategory,
  MachineryDocumentType,
} from './types.js';
import {
  PERM_MACHINE_READ,
  PERM_PROVIDER_READ,
  PERM_PROVIDER_MANAGE,
  PERM_CATEGORY_CONFIGURE,
} from './types.js';
import {
  MachineryConflictError,
  MachineryEntityNotFoundError,
  MachineryValidationError,
  MachineryVersionConflictError,
} from './errors.js';
import {
  assertValidCategoryDescriptor,
  assertValidReviewPolicy,
  fail,
  KEY_RE,
  validProviderCode,
} from './validation.js';

const COMPANY_TARGET = (companyId: string): ScopeTarget => ({
  companyId,
  scopeType: 'COMPANY',
  scopeId: companyId,
});

const PROVIDER_ROLES = new Set(['SUPPLIER', 'RENTAL_VENDOR', 'CLIENT', 'OTHER_PROVIDER']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ProviderInput {
  code: string;
  name: string;
  roles: string[];
  contractorId?: string | null;
  contactName?: string | null;
  contactPhone?: string | null;
  contactEmail?: string | null;
  address?: string | null;
  city?: string | null;
  state?: string | null;
  pincode?: string | null;
  gstNumber?: string | null;
  panNumber?: string | null;
}

function assertValidProviderInput(input: ProviderInput): void {
  if (!validProviderCode(input.code)) {
    fail('code', 'must be 1-40 chars of letters/digits/hyphens starting alphanumeric');
  }
  if (input.name.trim().length === 0) fail('name', 'must not be empty');
  if (input.name.length > 200) fail('name', 'exceeds 200 characters');
  if (!Array.isArray(input.roles) || input.roles.length === 0) {
    fail('roles', 'at least one party role is required');
  }
  for (const role of input.roles) {
    if (!PROVIDER_ROLES.has(role)) fail('roles', `unknown party role ${JSON.stringify(role)}`);
  }
  if (new Set(input.roles).size !== input.roles.length) fail('roles', 'must not contain duplicates');
  if (input.contractorId !== undefined && input.contractorId !== null && !UUID_RE.test(input.contractorId)) {
    fail('contractorId', 'must be a uuid');
  }
  if (input.contactEmail !== undefined && input.contactEmail !== null && input.contactEmail.length > 0) {
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(input.contactEmail) || input.contactEmail.length > 200) {
      fail('contactEmail', 'must be a valid email address');
    }
  }
  if (input.contactPhone !== undefined && input.contactPhone !== null && input.contactPhone.length > 20) {
    fail('contactPhone', 'exceeds 20 characters');
  }
  if (input.gstNumber !== undefined && input.gstNumber !== null && input.gstNumber.length > 20) {
    fail('gstNumber', 'exceeds 20 characters');
  }
  if (input.panNumber !== undefined && input.panNumber !== null && input.panNumber.length > 20) {
    fail('panNumber', 'exceeds 20 characters');
  }
}

function encodeCursor(id: string): string {
  return Buffer.from(JSON.stringify({ id }), 'utf8').toString('base64url');
}
function decodeCursor(cursor: string): { id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { id?: unknown };
    if (typeof parsed.id !== 'string') throw new Error('bad');
    return { id: parsed.id };
  } catch {
    throw new MachineryValidationError('cursor', 'is not a valid keyset cursor');
  }
}

/**
 * Provider + category + document-type administration. These are company-level
 * master-data surfaces governed by the REST permissions at COMPANY scope —
 * there is no single backing machinery department for company master data,
 * so per-department operation evaluation does not apply here (documented in
 * MACHINERY-API.md). Machine lifecycle endpoints DO enforce per-department
 * operations — see machine-service.ts.
 */
export class MachinerySetupService {
  constructor(
    private readonly uow: MachineryUnitOfWork,
    private readonly authorizer: MachineryAuthorizer,
  ) {}

  // ------------------------------------------------------------------
  // Providers
  // ------------------------------------------------------------------
  /** Tiered provider read: company-scope PROVIDER_READ holders see contact
   *  and financial identifiers; any other machine-authorized caller (e.g. a
   *  site engineer selecting a rental vendor for a draft) sees party identity
   *  only. Returns true when the caller holds the full-view authority. */
  private async assertProviderReadAccess(actor: ActorContext, companyId: string): Promise<boolean> {
    const full = await this.authorizer.hasPermission(
      actor.actorId,
      PERM_PROVIDER_READ,
      COMPANY_TARGET(companyId),
    );
    if (full) return true;
    await this.authorizer.assertAnyScopePermission(actor.actorId, PERM_MACHINE_READ, companyId);
    return false;
  }

  private redactProvider(provider: MachineryProvider): MachineryProvider {
    return {
      ...provider,
      contactName: null,
      contactPhone: null,
      contactEmail: null,
      address: null,
      city: null,
      state: null,
      pincode: null,
      gstNumber: null,
      panNumber: null,
    };
  }

  async createProvider(
    actor: ActorContext,
    companyId: string,
    input: ProviderInput,
  ): Promise<MachineryProvider> {
    return this.uow.run(async (repos) => {
      await this.authorizer.assertPermission(actor.actorId, PERM_PROVIDER_MANAGE, COMPANY_TARGET(companyId));
      assertValidProviderInput(input);
      if (input.contractorId !== undefined && input.contractorId !== null) {
        const contractor = await repos.contractors.findById(companyId, input.contractorId);
        if (contractor === null) throw new MachineryEntityNotFoundError('CONTRACTOR');
      }
      const existing = await repos.providers.findByCode(companyId, input.code);
      if (existing !== null) throw new MachineryConflictError(`provider code '${input.code}' already exists`);
      const provider = await repos.providers.create({
        companyId,
        code: input.code,
        name: input.name.trim(),
        roles: input.roles as never[],
        contractorId: input.contractorId ?? null,
        contactName: input.contactName ?? null,
        contactPhone: input.contactPhone ?? null,
        contactEmail: input.contactEmail ?? null,
        address: input.address ?? null,
        city: input.city ?? null,
        state: input.state ?? null,
        pincode: input.pincode ?? null,
        gstNumber: input.gstNumber ?? null,
        panNumber: input.panNumber ?? null,
      });
      await repos.audit.record(
        auditEntry(actor, {
          action: 'MACHINERY_PROVIDER_CREATED',
          entityType: 'MACHINERY_PROVIDER',
          entityId: provider.id,
          companyId,
          changedFields: {
            code: { before: null, after: provider.code },
            roles: { before: null, after: input.roles.join(',') },
          },
        }),
      );
      return provider;
    });
  }

  async getProvider(actor: ActorContext, companyId: string, id: string): Promise<MachineryProvider> {
    return this.uow.run(async (repos) => {
      const full = await this.assertProviderReadAccess(actor, companyId);
      const provider = await repos.providers.findById(companyId, id);
      if (provider === null) throw new MachineryEntityNotFoundError('MACHINERY_PROVIDER');
      return full ? provider : this.redactProvider(provider);
    });
  }

  async listProviders(
    actor: ActorContext,
    companyId: string,
    filter: { status?: string; role?: string; q?: string; cursor?: string; limit: number },
  ): Promise<{ items: MachineryProvider[]; nextCursor: string | null }> {
    return this.uow.run(async (repos) => {
      const full = await this.assertProviderReadAccess(actor, companyId);
      if (filter.status !== undefined && !['ACTIVE', 'INACTIVE', 'ARCHIVED'].includes(filter.status)) {
        fail('status', 'must be ACTIVE, INACTIVE, or ARCHIVED');
      }
      if (filter.role !== undefined && !PROVIDER_ROLES.has(filter.role)) fail('role', 'unknown party role');
      const cursor = filter.cursor !== undefined ? decodeCursor(filter.cursor) : undefined;
      const rows = await repos.providers.list(companyId, {
        status: filter.status,
        role: filter.role,
        q: filter.q,
        cursor,
        limit: filter.limit,
      });
      const items = rows.slice(0, filter.limit);
      const last = items[items.length - 1];
      return {
        items: full ? items : items.map((p) => this.redactProvider(p)),
        nextCursor: rows.length > filter.limit && last !== undefined ? encodeCursor(last.id) : null,
      };
    });
  }

  async updateProvider(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: Partial<ProviderInput> & { expectedVersion: number },
  ): Promise<MachineryProvider> {
    return this.uow.run(async (repos) => {
      await this.authorizer.assertPermission(actor.actorId, PERM_PROVIDER_MANAGE, COMPANY_TARGET(companyId));
      const existing = await repos.providers.findById(companyId, id);
      if (existing === null) throw new MachineryEntityNotFoundError('MACHINERY_PROVIDER');
      const merged: ProviderInput = {
        code: input.code ?? existing.code,
        name: input.name ?? existing.name,
        roles: (input.roles ?? existing.roles),
        contractorId: input.contractorId !== undefined ? input.contractorId : existing.contractorId,
        contactName: input.contactName !== undefined ? input.contactName : existing.contactName,
        contactPhone: input.contactPhone !== undefined ? input.contactPhone : existing.contactPhone,
        contactEmail: input.contactEmail !== undefined ? input.contactEmail : existing.contactEmail,
        address: input.address !== undefined ? input.address : existing.address,
        city: input.city !== undefined ? input.city : existing.city,
        state: input.state !== undefined ? input.state : existing.state,
        pincode: input.pincode !== undefined ? input.pincode : existing.pincode,
        gstNumber: input.gstNumber !== undefined ? input.gstNumber : existing.gstNumber,
        panNumber: input.panNumber !== undefined ? input.panNumber : existing.panNumber,
      };
      assertValidProviderInput(merged);
      if (merged.contractorId !== null && merged.contractorId !== undefined) {
        const contractor = await repos.contractors.findById(companyId, merged.contractorId);
        if (contractor === null) throw new MachineryEntityNotFoundError('CONTRACTOR');
      }
      if (merged.code !== existing.code) {
        const clash = await repos.providers.findByCode(companyId, merged.code);
        if (clash !== null) throw new MachineryConflictError(`provider code '${merged.code}' already exists`);
      }
      const updated = await repos.providers.update(companyId, id, input.expectedVersion, {
        code: merged.code,
        name: merged.name.trim(),
        roles: merged.roles as never[],
        contractorId: merged.contractorId ?? null,
        contactName: merged.contactName ?? null,
        contactPhone: merged.contactPhone ?? null,
        contactEmail: merged.contactEmail ?? null,
        address: merged.address ?? null,
        city: merged.city ?? null,
        state: merged.state ?? null,
        pincode: merged.pincode ?? null,
        gstNumber: merged.gstNumber ?? null,
        panNumber: merged.panNumber ?? null,
      });
      if (updated === null) throw new MachineryVersionConflictError();
      await repos.audit.record(
        auditEntry(actor, {
          action: 'MACHINERY_PROVIDER_UPDATED',
          entityType: 'MACHINERY_PROVIDER',
          entityId: id,
          companyId,
        }),
      );
      return updated;
    });
  }

  async setProviderStatus(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: { status: 'ACTIVE' | 'INACTIVE' | 'ARCHIVED'; expectedVersion: number },
  ): Promise<MachineryProvider> {
    return this.uow.run(async (repos) => {
      await this.authorizer.assertPermission(actor.actorId, PERM_PROVIDER_MANAGE, COMPANY_TARGET(companyId));
      const existing = await repos.providers.findById(companyId, id);
      if (existing === null) throw new MachineryEntityNotFoundError('MACHINERY_PROVIDER');
      const updated = await repos.providers.update(companyId, id, input.expectedVersion, {
        status: input.status,
      });
      if (updated === null) throw new MachineryVersionConflictError();
      await repos.audit.record(
        auditEntry(actor, {
          action: 'MACHINERY_PROVIDER_STATUS_CHANGED',
          entityType: 'MACHINERY_PROVIDER',
          entityId: id,
          companyId,
          statusBefore: existing.status,
          statusAfter: input.status,
        }),
      );
      return updated;
    });
  }

  // ------------------------------------------------------------------
  // Categories
  // ------------------------------------------------------------------
  async createCategory(
    actor: ActorContext,
    companyId: string,
    input: { key: string; name: string; description?: string; descriptor: unknown; reviewPolicy?: unknown },
  ): Promise<MachineryCategory> {
    return this.uow.run(async (repos) => {
      await this.authorizer.assertPermission(actor.actorId, PERM_CATEGORY_CONFIGURE, COMPANY_TARGET(companyId));
      const key = input.key.trim().toLowerCase();
      if (!KEY_RE.test(key)) {
        fail('key', 'must be 2-80 chars of lowercase letters, digits, hyphens, starting with a letter');
      }
      if (input.name.trim().length === 0) fail('name', 'must not be empty');
      assertValidCategoryDescriptor(input.descriptor);
      assertValidReviewPolicy(input.reviewPolicy ?? {});
      await this.assertDocumentTypeKeysExist(repos, companyId, input.descriptor);
      const clash = await repos.categories.findByKey(companyId, key);
      if (clash !== null) throw new MachineryConflictError(`category key '${key}' already exists`);
      const category = await repos.categories.create({
        companyId,
        key,
        name: input.name.trim(),
        description: input.description ?? null,
        descriptor: input.descriptor as never,
        reviewPolicy: (input.reviewPolicy ?? {}),
      });
      await repos.audit.record(
        auditEntry(actor, {
          action: 'MACHINERY_CATEGORY_CREATED',
          entityType: 'MACHINERY_CATEGORY',
          entityId: category.id,
          companyId,
          changedFields: { key: { before: null, after: key } },
        }),
      );
      return category;
    });
  }

  /** Required document-type keys referenced by a descriptor must exist — the
   *  configuration is validated end-to-end so a typo can never silently
   *  weaken evidence requirements. */
  private async assertDocumentTypeKeysExist(
    repos: MachineryRepos,
    companyId: string,
    descriptor: unknown,
  ): Promise<void> {
    const evidence = (descriptor as { evidence?: { requiredDocumentTypes?: string[] } }).evidence;
    for (const key of evidence?.requiredDocumentTypes ?? []) {
      const type = await repos.documentTypes.findByKey(companyId, key);
      if (type?.status !== 'ACTIVE') {
        fail('descriptor.evidence.requiredDocumentTypes', `document type '${key}' does not exist or is not active`);
      }
    }
  }

  async updateCategory(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: { name?: string; description?: string | null; descriptor?: unknown; reviewPolicy?: unknown; expectedVersion: number },
  ): Promise<MachineryCategory> {
    return this.uow.run(async (repos) => {
      await this.authorizer.assertPermission(actor.actorId, PERM_CATEGORY_CONFIGURE, COMPANY_TARGET(companyId));
      const existing = await repos.categories.findById(companyId, id);
      if (existing === null) throw new MachineryEntityNotFoundError('MACHINERY_CATEGORY');
      const descriptor = input.descriptor ?? (existing.descriptor);
      const reviewPolicy = input.reviewPolicy ?? (existing.reviewPolicy);
      assertValidCategoryDescriptor(descriptor);
      assertValidReviewPolicy(reviewPolicy);
      await this.assertDocumentTypeKeysExist(repos, companyId, descriptor);
      const updated = await repos.categories.update(companyId, id, input.expectedVersion, {
        ...(input.name !== undefined ? { name: input.name.trim() } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        descriptor: descriptor as never,
        reviewPolicy: reviewPolicy as never,
      });
      if (updated === null) throw new MachineryVersionConflictError();
      await repos.audit.record(
        auditEntry(actor, {
          action: 'MACHINERY_CATEGORY_UPDATED',
          entityType: 'MACHINERY_CATEGORY',
          entityId: id,
          companyId,
        }),
      );
      return updated;
    });
  }

  async publishCategory(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: { expectedVersion: number },
  ): Promise<MachineryCategory> {
    return this.uow.run(async (repos) => {
      await this.authorizer.assertPermission(actor.actorId, PERM_CATEGORY_CONFIGURE, COMPANY_TARGET(companyId));
      const existing = await repos.categories.findById(companyId, id);
      if (existing === null) throw new MachineryEntityNotFoundError('MACHINERY_CATEGORY');
      if (existing.status === 'ARCHIVED') {
        throw new MachineryValidationError('status', 'an archived category cannot be republished — create a new key');
      }
      const revision = existing.latestRevision + 1;
      const version = await repos.categories.createVersion({
        companyId,
        categoryId: id,
        revision,
        descriptor: existing.descriptor as never,
        reviewPolicy: existing.reviewPolicy as never,
        publishedByPrincipalId: actor.actorId,
      });
      const updated = await repos.categories.update(companyId, id, input.expectedVersion, {
        status: 'PUBLISHED',
        latestRevision: revision,
        currentVersionId: version.id,
      });
      if (updated === null) throw new MachineryVersionConflictError();
      await repos.audit.record(
        auditEntry(actor, {
          action: 'MACHINERY_CATEGORY_PUBLISHED',
          entityType: 'MACHINERY_CATEGORY',
          entityId: id,
          companyId,
          changedFields: { revision: { before: existing.latestRevision, after: revision } },
        }),
      );
      return updated;
    });
  }

  async archiveCategory(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: { expectedVersion: number },
  ): Promise<MachineryCategory> {
    return this.uow.run(async (repos) => {
      await this.authorizer.assertPermission(actor.actorId, PERM_CATEGORY_CONFIGURE, COMPANY_TARGET(companyId));
      const existing = await repos.categories.findById(companyId, id);
      if (existing === null) throw new MachineryEntityNotFoundError('MACHINERY_CATEGORY');
      const updated = await repos.categories.update(companyId, id, input.expectedVersion, {
        status: 'ARCHIVED',
      });
      if (updated === null) throw new MachineryVersionConflictError();
      await repos.audit.record(
        auditEntry(actor, {
          action: 'MACHINERY_CATEGORY_ARCHIVED',
          entityType: 'MACHINERY_CATEGORY',
          entityId: id,
          companyId,
          statusBefore: existing.status,
          statusAfter: 'ARCHIVED',
        }),
      );
      return updated;
    });
  }

  async getCategory(actor: ActorContext, companyId: string, id: string): Promise<MachineryCategory> {
    return this.uow.run(async (repos) => {
      await this.authorizer.assertAnyScopePermission(actor.actorId, PERM_CATEGORY_CONFIGURE, companyId);
      const category = await repos.categories.findById(companyId, id);
      if (category === null) throw new MachineryEntityNotFoundError('MACHINERY_CATEGORY');
      return category;
    });
  }

  async listCategories(
    actor: ActorContext,
    companyId: string,
    filter: { status?: string; q?: string; cursor?: string; limit: number },
  ): Promise<{ items: MachineryCategory[]; nextCursor: string | null }> {
    return this.uow.run(async (repos) => {
      // Readable by any machine-API holder — actors need category metadata to
      // create drafts. Configuration remains restricted above.
      await this.authorizer.assertAnyScopePermission(actor.actorId, 'MACHINERY_MACHINE_READ', companyId);
      const cursor = filter.cursor !== undefined ? decodeCursor(filter.cursor) : undefined;
      const rows = await repos.categories.list(companyId, {
        status: filter.status,
        q: filter.q,
        cursor,
        limit: filter.limit,
      });
      const items = rows.slice(0, filter.limit);
      const last = items[items.length - 1];
      return {
        items,
        nextCursor: rows.length > filter.limit && last !== undefined ? encodeCursor(last.id) : null,
      };
    });
  }

  async listCategoryVersions(actor: ActorContext, companyId: string, categoryId: string) {
    return this.uow.run(async (repos) => {
      await this.authorizer.assertAnyScopePermission(actor.actorId, 'MACHINERY_MACHINE_READ', companyId);
      const category = await repos.categories.findById(companyId, categoryId);
      if (category === null) throw new MachineryEntityNotFoundError('MACHINERY_CATEGORY');
      return repos.categories.listVersions(companyId, categoryId);
    });
  }

  // ------------------------------------------------------------------
  // Document types
  // ------------------------------------------------------------------
  async createDocumentType(
    actor: ActorContext,
    companyId: string,
    input: {
      key: string;
      name: string;
      description?: string;
      requiresExpiry?: boolean;
      requiresVerification?: boolean;
      sensitive?: boolean;
      sensitiveOperationKey?: string | null;
    },
  ): Promise<MachineryDocumentType> {
    return this.uow.run(async (repos) => {
      await this.authorizer.assertPermission(actor.actorId, PERM_CATEGORY_CONFIGURE, COMPANY_TARGET(companyId));
      const key = input.key.trim().toLowerCase();
      if (!KEY_RE.test(key)) fail('key', 'must be 2-80 chars lowercase letters/digits/hyphens');
      if (input.name.trim().length === 0) fail('name', 'must not be empty');
      if (input.sensitiveOperationKey !== undefined && input.sensitiveOperationKey !== null) {
        if (!/^MACHINERY_[A-Z_]+$/.test(input.sensitiveOperationKey)) {
          fail('sensitiveOperationKey', 'must be a MACHINERY_* operation-catalogue key');
        }
        if (!(input.sensitive ?? false)) {
          fail('sensitiveOperationKey', 'may only be set when sensitive is true');
        }
      }
      const clash = await repos.documentTypes.findByKey(companyId, key);
      if (clash !== null) throw new MachineryConflictError(`document type key '${key}' already exists`);
      const created = await repos.documentTypes.create({
        companyId,
        key,
        name: input.name.trim(),
        description: input.description ?? null,
        requiresExpiry: input.requiresExpiry ?? false,
        requiresVerification: input.requiresVerification ?? false,
        sensitive: input.sensitive ?? false,
        sensitiveOperationKey: input.sensitiveOperationKey ?? null,
      });
      await repos.audit.record(
        auditEntry(actor, {
          action: 'MACHINERY_DOCUMENT_TYPE_CREATED',
          entityType: 'MACHINERY_DOCUMENT_TYPE',
          entityId: created.id,
          companyId,
          changedFields: { key: { before: null, after: key } },
        }),
      );
      return created;
    });
  }

  async updateDocumentType(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: {
      name?: string;
      description?: string | null;
      requiresExpiry?: boolean;
      requiresVerification?: boolean;
      sensitive?: boolean;
      sensitiveOperationKey?: string | null;
      status?: 'ACTIVE' | 'INACTIVE' | 'ARCHIVED';
      expectedVersion: number;
    },
  ): Promise<MachineryDocumentType> {
    return this.uow.run(async (repos) => {
      await this.authorizer.assertPermission(actor.actorId, PERM_CATEGORY_CONFIGURE, COMPANY_TARGET(companyId));
      const existing = await repos.documentTypes.findById(companyId, id);
      if (existing === null) throw new MachineryEntityNotFoundError('MACHINERY_DOCUMENT_TYPE');
      const sensitive = input.sensitive ?? existing.sensitive;
      const sensitiveOperationKey =
        input.sensitiveOperationKey !== undefined ? input.sensitiveOperationKey : existing.sensitiveOperationKey;
      if (sensitiveOperationKey !== null) {
        if (!/^MACHINERY_[A-Z_]+$/.test(sensitiveOperationKey)) {
          fail('sensitiveOperationKey', 'must be a MACHINERY_* operation-catalogue key');
        }
        if (!sensitive) fail('sensitiveOperationKey', 'may only be set when sensitive is true');
      }
      const updated = await repos.documentTypes.update(companyId, id, input.expectedVersion, {
        ...(input.name !== undefined ? { name: input.name.trim() } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.requiresExpiry !== undefined ? { requiresExpiry: input.requiresExpiry } : {}),
        ...(input.requiresVerification !== undefined ? { requiresVerification: input.requiresVerification } : {}),
        ...(input.sensitive !== undefined ? { sensitive: input.sensitive } : {}),
        ...(input.sensitiveOperationKey !== undefined ? { sensitiveOperationKey: input.sensitiveOperationKey } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
      });
      if (updated === null) throw new MachineryVersionConflictError();
      await repos.audit.record(
        auditEntry(actor, {
          action: 'MACHINERY_DOCUMENT_TYPE_UPDATED',
          entityType: 'MACHINERY_DOCUMENT_TYPE',
          entityId: id,
          companyId,
        }),
      );
      return updated;
    });
  }

  async listDocumentTypes(actor: ActorContext, companyId: string, includeInactive: boolean) {
    return this.uow.run(async (repos) => {
      await this.authorizer.assertAnyScopePermission(actor.actorId, 'MACHINERY_MACHINE_READ', companyId);
      return repos.documentTypes.list(companyId, includeInactive);
    });
  }
}
