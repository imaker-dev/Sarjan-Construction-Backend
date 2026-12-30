import { randomBytes } from 'node:crypto';
import type { ActorContext } from '../organization/types.js';
import { auditEntry } from '../organization/service.js';
import type { ScopeTarget } from '../access-control/service.js';
import {
  EVT_MACHINE_SUBMITTED,
  EVT_MACHINE_RETURNED,
  EVT_MACHINE_REGISTERED,
} from '../notification/types.js';
import type {
  AssertMachineOperation,
  BatchMachineOperationEvaluator,
  CategoryDescriptor,
  CategoryReviewPolicy,
  Machine,
  MachineDraftInput,
  MachineListFilter,
  MachineryAuthorizer,
  MachineryRepos,
  MachineryUnitOfWork,
} from './types.js';
import {
  OP_ASSET_ACTIVATE,
  OP_ASSET_DEACTIVATE,
  OP_ASSET_HISTORY_VIEW,
  OP_ASSET_PHOTO_MANAGE,
  OP_ASSET_REGISTER,
  OP_ASSET_UPDATE,
  OP_ASSET_VIEW,
  OP_DOC_REJECT,
  OP_DOC_UPLOAD,
  OP_DOC_VERIFY,
  OP_OWNERSHIP_VIEW,
  OP_PURCHASE_VIEW,
  OP_QR_GENERATE,
  OP_QR_PRINT,
  OP_QR_REISSUE,
  OP_QR_SCAN,
  OP_RENTAL_COST_VIEW,
  OP_REGISTRATION_ACCEPT,
  OP_REGISTRATION_RETURN,
  OP_REGISTRATION_REVIEW,
  PERM_MACHINE_CREATE,
  PERM_MACHINE_MANAGE,
  PERM_MACHINE_READ,
  PERM_MACHINE_REVIEW,
} from './types.js';
import {
  MachineryConflictError,
  MachineryEntityNotFoundError,
  MachineryIdempotencyConflictError,
  MachineryIdentityCollisionError,
  MachinerySelfApprovalError,
  MachinerySubmissionIncompleteError,
  MachineryTransitionError,
  MachineryValidationError,
  MachineryVersionConflictError,
} from './errors.js';
import {
  assertValidDraftValues,
  fail,
  machineFingerprint,
  normalizeIdentity,
  submissionProblems,
} from './validation.js';

const IMAGE_CONTENT_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/avif']);
const MACHINE_STATUSES = new Set([
  'DRAFT',
  'SUBMITTED',
  'UNDER_REVIEW',
  'RETURNED',
  'REGISTERED',
  'CANCELLED',
]);
const EDITABLE_STATUSES = new Set(['DRAFT', 'RETURNED']);
const ATTACHABLE_STATUSES = new Set(['DRAFT', 'RETURNED', 'REGISTERED']);
const DEFAULT_MAX_PHOTOS = 25;
const DEFAULT_MAX_DOCUMENTS = 50;
const PI_PD_ROLE_KEYS = ['PROJECT_INCHARGE', 'PROJECT_DIRECTOR'];

function siteTarget(companyId: string, siteId: string): ScopeTarget {
  return { companyId, scopeType: 'SITE', scopeId: siteId };
}
function companyTarget(companyId: string): ScopeTarget {
  return { companyId, scopeType: 'COMPANY', scopeId: companyId };
}

function encodeCursor(updatedAt: Date, id: string): string {
  return Buffer.from(JSON.stringify({ u: updatedAt.toISOString(), id }), 'utf8').toString(
    'base64url',
  );
}
function decodeCursor(cursor: string): { updatedAt: Date; id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      u?: unknown;
      id?: unknown;
    };
    if (typeof parsed.u !== 'string' || typeof parsed.id !== 'string') throw new Error('bad');
    const updatedAt = new Date(parsed.u);
    if (Number.isNaN(updatedAt.getTime())) throw new Error('bad');
    return { updatedAt, id: parsed.id };
  } catch {
    throw new MachineryValidationError('cursor', 'is not a valid keyset cursor');
  }
}

export class MachineService {
  constructor(
    private readonly uow: MachineryUnitOfWork,
    private readonly authorizer: MachineryAuthorizer,
    private readonly assertOperation: AssertMachineOperation,
    private readonly batchEvaluator: BatchMachineOperationEvaluator,
    private readonly privilegedAdmin: (principalId: string, companyId: string) => Promise<boolean>,
    /** Post-registration hook — invoked INSIDE the registration transaction so
     *  the machine-health initial-receipt task commits atomically with the
     *  registration itself. Exactly-once is structural (partial unique index);
     *  the reconciliation worker backstops any machine registered while the
     *  hook was absent. */
    private readonly afterMachineRegistered?: (
      tx: import('./types.js').Tx,
      params: {
        companyId: string;
        machine: {
          id: string;
          code: string;
          departmentId: string;
          siteId: string;
          projectId: string;
        };
        actorPrincipalId: string | null;
      },
    ) => Promise<void>,
    /** Scoped-category use validation — origin boundary plus effective
     *  availability at the machine location. Injected from app wiring where
     *  the scoped-category service lives; inside the registration tx. */
    private readonly validateCategoryAtLocation?: (params: {
      companyId: string;
      categoryId: string;
      projectId: string;
      siteId: string;
    }) => Promise<void>,
    private readonly signDocumentUrl?: (companyId: string, documentId: string) => string,
    /** Company self-approval policy — when absent, self-decision is always
     *  denied (fail-closed, identical to a policy with every grant off). */
    private readonly selfApproval?: import('../policy/self-approval-service.js').SelfApprovalPolicyService,
  ) {}

  /** Policy-aware replacement for the hard-coded submitter block. Returns
   *  the grant metadata for audit/event enrichment when the policy
   *  authorizes the self-decision; throws the original error otherwise. */
  private async enforceRegistrationSelfApproval(
    tx: import('./types.js').Tx,
    actor: ActorContext,
    companyId: string,
    machine: Machine,
  ): Promise<import('../policy/self-approval-service.js').SelfApprovalGrant | null> {
    if (machine.submittedByPrincipalId !== actor.actorId) return null;
    if (this.selfApproval === undefined) throw new MachinerySelfApprovalError();
    return this.selfApproval.enforceSelfApproval(
      tx,
      actor,
      companyId,
      'MACHINERY_REGISTRATION',
      { projectId: machine.projectId, siteId: machine.siteId },
      new MachinerySelfApprovalError(),
    );
  }

  private signUrl(companyId: string, documentId: string): string | null {
    return this.signDocumentUrl ? this.signDocumentUrl(companyId, documentId) : null;
  }

  private photoSummary(
    companyId: string,
    photos: { documentId: string; isPrimary: boolean }[],
  ): {
    primaryPhotoDocumentId: string | null;
    primaryPhotoUrl: string | null;
    photoDocumentIds: string[];
    photoUrls: string[];
  } {
    const primary = photos.find((p) => p.isPrimary) ?? photos[0] ?? null;
    const photoDocumentIds = photos.map((p) => p.documentId);
    const photoUrls = photoDocumentIds
      .map((docId) => this.signUrl(companyId, docId))
      .filter((u): u is string => u !== null);
    return {
      primaryPhotoDocumentId: primary?.documentId ?? null,
      primaryPhotoUrl: primary ? this.signUrl(companyId, primary.documentId) : null,
      photoDocumentIds,
      photoUrls,
    };
  }

  // ------------------------------------------------------------------
  // Enforcement helpers
  // ------------------------------------------------------------------

  /** Company-wide machine-permission holders (the administration path) are
   *  exempt from per-department operation evaluation; everyone else must
   *  effectively hold the operation AT the machine's backing department. */
  private async enforceOperation(
    actor: ActorContext,
    companyId: string,
    machine: { departmentId: string },
    operationKey: string,
    apiPermission: string,
  ): Promise<void> {
    const companyWide = await this.authorizer.hasPermission(
      actor.actorId,
      apiPermission,
      companyTarget(companyId),
    );
    if (companyWide) return;
    await this.assertOperation(actor, companyId, machine.departmentId, operationKey);
  }

  /** API permission + operation for write commands targeting a machine. */
  private async assertMachineCommand(
    actor: ActorContext,
    companyId: string,
    machine: { departmentId: string; siteId: string },
    apiPermission: string,
    operationKey: string,
  ): Promise<void> {
    await this.authorizer.assertPermission(
      actor.actorId,
      apiPermission,
      siteTarget(companyId, machine.siteId),
    );
    await this.enforceOperation(actor, companyId, machine, operationKey, apiPermission);
  }

  private async assertMachineRead(
    actor: ActorContext,
    companyId: string,
    machine: { departmentId: string; siteId: string },
    operationKey: string = OP_ASSET_VIEW,
  ): Promise<void> {
    await this.authorizer.assertPermission(
      actor.actorId,
      PERM_MACHINE_READ,
      siteTarget(companyId, machine.siteId),
    );
    await this.enforceOperation(actor, companyId, machine, operationKey, PERM_MACHINE_READ);
  }

  private async loadMachine(
    repos: MachineryRepos,
    companyId: string,
    id: string,
  ): Promise<Machine> {
    const machine = await repos.machines.findById(companyId, id);
    if (machine === null) throw new MachineryEntityNotFoundError('MACHINE');
    return machine;
  }

  private async loadPinnedCategory(
    repos: MachineryRepos,
    companyId: string,
    machine: Machine,
  ): Promise<{
    descriptor: CategoryDescriptor;
    reviewPolicy: CategoryReviewPolicy;
    revision: number;
  }> {
    const version = await repos.categories.findVersion(
      companyId,
      machine.categoryId,
      machine.categoryRevision,
    );
    if (version === null) {
      // Structural invariant — a pinned published version is never deleted.
      throw new MachineryConflictError('pinned category revision is missing');
    }
    return {
      descriptor: version.descriptor as CategoryDescriptor,
      reviewPolicy: version.reviewPolicy as CategoryReviewPolicy,
      revision: version.revision,
    };
  }

  // ------------------------------------------------------------------
  // Draft creation / update
  // ------------------------------------------------------------------
  async createDraft(
    actor: ActorContext,
    companyId: string,
    input: MachineDraftInput & { idempotencyKey: string },
  ): Promise<Machine> {
    if (
      typeof input.idempotencyKey !== 'string' ||
      input.idempotencyKey.length < 8 ||
      input.idempotencyKey.length > 80
    ) {
      fail('idempotencyKey', 'must be 8-80 characters');
    }
    assertValidDraftValues(input);
    // Presence re-check against the honestly-typed partial — the service is a
    // trust boundary even when the route schema already enforced requiredness.
    const raw = input as Partial<MachineDraftInput>;
    if (raw.name === undefined || raw.name.trim().length === 0) fail('name', 'is required');
    if (raw.ownershipType === undefined) fail('ownershipType', 'is required');
    const fingerprint = machineFingerprint(input);

    return this.uow.run(async (repos) => {
      // Idempotency: exact replay returns the original; different payload conflicts.
      const existing = await repos.machines.findByIdempotencyKey(companyId, input.idempotencyKey);
      if (existing !== null) {
        if (existing.idempotencyFingerprint !== fingerprint)
          throw new MachineryIdempotencyConflictError();
        return existing;
      }

      // References: backing department must be an ACTIVE MACHINERY department.
      const dept = await repos.departments.findById(companyId, input.departmentId);
      if (dept === null) throw new MachineryEntityNotFoundError('DEPARTMENT');
      if (dept.category !== 'MACHINERY')
        fail('departmentId', 'must be a MACHINERY-category department');
      if (dept.status !== 'ACTIVE') fail('departmentId', 'department is not ACTIVE');

      const site = await repos.sites.findById(companyId, input.siteId);
      if (site === null) throw new MachineryEntityNotFoundError('SITE');
      if (site.status !== 'ACTIVE') fail('siteId', 'site is not ACTIVE');

      // The backing department must cover the machine's site — a company/HO
      // department covers everything; project/site departments must match.
      if (dept.scopeType === 'PROJECT' && dept.projectId !== site.projectId) {
        fail(
          'departmentId',
          'the backing department is scoped to a different project than the site',
        );
      }
      if (dept.scopeType === 'SITE' && dept.siteId !== site.id) {
        fail('departmentId', 'the backing department is scoped to a different site');
      }

      const category = await repos.categories.findById(companyId, input.categoryId);
      if (category === null) throw new MachineryEntityNotFoundError('MACHINERY_CATEGORY');
      if (category.status !== 'PUBLISHED' || category.currentVersionId === null) {
        fail('categoryId', 'category must be PUBLISHED before machines can pin it');
      }
      // Scoped availability + origin boundary — a PI/PD disable blocks new
      // use inside their subtree; local categories never escape their origin.
      if (this.validateCategoryAtLocation !== undefined) {
        await this.validateCategoryAtLocation({
          companyId,
          categoryId: category.id,
          projectId: site.projectId,
          siteId: site.id,
        });
      }

      // Permission at the target site + REGISTER operation at the backing dept.
      await this.authorizer.assertPermission(
        actor.actorId,
        PERM_MACHINE_CREATE,
        siteTarget(companyId, site.id),
      );
      await this.enforceOperation(
        actor,
        companyId,
        { departmentId: dept.id },
        OP_ASSET_REGISTER,
        PERM_MACHINE_CREATE,
      );

      // Ownership-group reference validation.
      await this.validateOwnershipReferences(repos, companyId, input);

      if (input.receivedByEmployeeId !== undefined) {
        const emp = await repos.employees.findById(companyId, input.receivedByEmployeeId);
        if (emp === null) throw new MachineryEntityNotFoundError('EMPLOYEE');
      }

      // Category descriptor — validate supplied specification values against
      // the PINNED revision's declared field types.
      const pinnedVersion = await repos.categories.findVersion(
        companyId,
        category.id,
        category.latestRevision,
      );
      if (pinnedVersion === null)
        throw new MachineryConflictError('published category revision missing');
      this.validateSpecificationValues(
        input.specifications,
        pinnedVersion.descriptor as CategoryDescriptor,
      );

      // Confirmed identity collision — checked at creation AND again at submit.
      if (input.serialNumber !== undefined && input.manufacturer !== undefined) {
        const collisions = await repos.machines.identityMatches(
          companyId,
          normalizeIdentity(input.manufacturer),
          normalizeIdentity(input.serialNumber),
        );
        if (collisions.some((c) => c.categoryId === category.id)) {
          throw new MachineryIdentityCollisionError();
        }
      }

      const employee = await repos.employees.findByPrincipalId(companyId, actor.actorId);

      // Permanent machine code — allocated NOW, inside this transaction.
      // Non-gapless by design: a cancelled draft burns its number harmlessly.
      const code = await repos.sequences.resolveCode(companyId, 'MACHINE', {});

      let machine: Machine;
      try {
        machine = await repos.machines.create({
          companyId,
          code,
          name: input.name,
          departmentId: dept.id,
          siteId: site.id,
          projectId: site.projectId,
          categoryId: category.id,
          categoryRevision: category.latestRevision,
          ownershipType: input.ownershipType as never,
          ...this.scalarFields(input),
          serialNormalized:
            input.serialNumber !== undefined ? normalizeIdentity(input.serialNumber) : null,
          manufacturerNormalized:
            input.manufacturer !== undefined ? normalizeIdentity(input.manufacturer) : null,
          ...this.ownershipFields(input),
          status: 'DRAFT',
          idempotencyKey: input.idempotencyKey,
          idempotencyFingerprint: fingerprint,
          submittedByEmployeeId: null,
        });
      } catch (error) {
        if (error instanceof Error && error.message.includes('Machine_identity_collision_guard')) {
          throw new MachineryIdentityCollisionError();
        }
        throw error;
      }

      await repos.events.record({
        companyId,
        machineId: machine.id,
        type: 'CREATED',
        actorPrincipalId: actor.actorId,
        payload: {
          code: machine.code,
          categoryRevision: machine.categoryRevision,
          employeeId: employee?.id ?? null,
        },
      });
      await repos.audit.record(
        auditEntry(actor, {
          action: 'MACHINE_DRAFT_CREATED',
          entityType: 'MACHINE',
          entityId: machine.id,
          companyId,
          changedFields: { code: { before: null, after: machine.code } },
        }),
      );
      return machine;
    });
  }

  /** Supplied-value → column mapping for scalar (non-group) fields. */
  private scalarFields(input: Partial<MachineDraftInput>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    const copy = [
      'name',
      'subcategory',
      'description',
      'manufacturer',
      'model',
      'manufacturingYear',
      'serialNumber',
      'registrationNumber',
      'engineNumber',
      'chassisNumber',
      'vendorEquipmentRef',
      'capacityUnit',
      'ratedPowerUnit',
      'energyType',
      'hasHourMeter',
      'hasOdometer',
      'workArea',
      'zone',
      'storageLocation',
      'receiptSource',
      'receiptReference',
      'initialCondition',
      'observedDamage',
      'conditionRemarks',
      'receivedByEmployeeId',
      'provenanceExplanation',
    ] as const;
    for (const key of copy) {
      if (input[key] !== undefined) out[key] = input[key];
    }
    if (input.specifications !== undefined) out.specifications = input.specifications;
    for (const [key, col] of [
      ['capacityValue', 'capacityValue'],
      ['ratedPowerValue', 'ratedPowerValue'],
      ['tankCapacityLitres', 'tankCapacityLitres'],
      ['initialHourMeterReading', 'initialHourMeterReading'],
      ['initialOdometerReading', 'initialOdometerReading'],
    ] as const) {
      if (input[key] !== undefined) out[col] = input[key];
    }
    if (input.readingAt !== undefined) out.readingAt = new Date(input.readingAt);
    if (input.plannedArrivalAt !== undefined)
      out.plannedArrivalAt = new Date(`${input.plannedArrivalAt}T00:00:00.000Z`);
    if (input.receivedAt !== undefined)
      out.receivedAt = new Date(`${input.receivedAt}T00:00:00.000Z`);
    return out;
  }

  private ownershipFields(input: Partial<MachineDraftInput>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    if (input.owned !== undefined) {
      const o = input.owned;
      if (o.purchaseDate !== undefined)
        out.purchaseDate = new Date(`${o.purchaseDate}T00:00:00.000Z`);
      if (o.supplierId !== undefined) out.supplierId = o.supplierId;
      if (o.invoiceNumber !== undefined) out.invoiceNumber = o.invoiceNumber;
      if (o.purchaseAmount !== undefined) out.purchaseAmount = o.purchaseAmount;
      if (o.purchaseCurrency !== undefined) out.purchaseCurrency = o.purchaseCurrency;
      if (o.assetAccountingRef !== undefined) out.assetAccountingRef = o.assetAccountingRef;
      if (o.warrantyStart !== undefined)
        out.warrantyStart = new Date(`${o.warrantyStart}T00:00:00.000Z`);
      if (o.warrantyEnd !== undefined) out.warrantyEnd = new Date(`${o.warrantyEnd}T00:00:00.000Z`);
      if (o.serviceContact !== undefined) out.serviceContact = o.serviceContact;
    }
    if (input.rented !== undefined) {
      const r = input.rented;
      if (r.rentalVendorId !== undefined) out.rentalVendorId = r.rentalVendorId;
      if (r.agreementReference !== undefined) out.agreementReference = r.agreementReference;
      if (r.agreementStart !== undefined)
        out.agreementStart = new Date(`${r.agreementStart}T00:00:00.000Z`);
      if (r.agreementEnd !== undefined)
        out.agreementEnd = new Date(`${r.agreementEnd}T00:00:00.000Z`);
      if (r.rateAmount !== undefined) out.rateAmount = r.rateAmount;
      if (r.rateCurrency !== undefined) out.rateCurrency = r.rateCurrency;
      if (r.billingBasis !== undefined) out.billingBasis = r.billingBasis;
      if (r.minimumBillingQuantity !== undefined)
        out.minimumBillingQuantity = r.minimumBillingQuantity;
      if (r.minimumBillingUnit !== undefined) out.minimumBillingUnit = r.minimumBillingUnit;
      if (r.overtimeTerms !== undefined) out.overtimeTerms = r.overtimeTerms;
      if (r.mobilizationCharge !== undefined) out.mobilizationCharge = r.mobilizationCharge;
      if (r.demobilizationCharge !== undefined) out.demobilizationCharge = r.demobilizationCharge;
      if (r.depositAmount !== undefined) out.depositAmount = r.depositAmount;
      if (r.fuelResponsibility !== undefined) out.fuelResponsibility = r.fuelResponsibility;
      if (r.operatorResponsibility !== undefined)
        out.operatorResponsibility = r.operatorResponsibility;
      if (r.maintenanceResponsibility !== undefined)
        out.maintenanceResponsibility = r.maintenanceResponsibility;
      if (r.transportResponsibility !== undefined)
        out.transportResponsibility = r.transportResponsibility;
      if (r.includedOperatingLimits !== undefined)
        out.includedOperatingLimits = r.includedOperatingLimits;
    }
    if (input.provided !== undefined) {
      const p = input.provided;
      if (p.providingVendorId !== undefined) out.providingVendorId = p.providingVendorId;
      if (p.providingContractorId !== undefined)
        out.providingContractorId = p.providingContractorId;
      if (p.authorizationReference !== undefined)
        out.authorizationReference = p.authorizationReference;
      if (p.availabilityStart !== undefined)
        out.availabilityStart = new Date(`${p.availabilityStart}T00:00:00.000Z`);
      if (p.availabilityEnd !== undefined)
        out.availabilityEnd = new Date(`${p.availabilityEnd}T00:00:00.000Z`);
      if (p.fuelResponsibility !== undefined) out.fuelResponsibility = p.fuelResponsibility;
      if (p.operatorResponsibility !== undefined)
        out.operatorResponsibility = p.operatorResponsibility;
      if (p.maintenanceResponsibility !== undefined)
        out.maintenanceResponsibility = p.maintenanceResponsibility;
      if (p.transportResponsibility !== undefined)
        out.transportResponsibility = p.transportResponsibility;
    }
    return out;
  }

  private async validateOwnershipReferences(
    repos: MachineryRepos,
    companyId: string,
    input: Partial<MachineDraftInput>,
  ): Promise<void> {
    const checkProvider = async (id: string, role: string, field: string) => {
      const provider = await repos.providers.findById(companyId, id);
      if (provider === null) throw new MachineryEntityNotFoundError('MACHINERY_PROVIDER');
      if (provider.status !== 'ACTIVE') fail(field, 'provider is not ACTIVE');
      if (!(provider.roles as string[]).includes(role)) {
        fail(field, `provider does not serve the ${role} role`);
      }
    };
    if (input.owned?.supplierId !== undefined) {
      await checkProvider(input.owned.supplierId, 'SUPPLIER', 'owned.supplierId');
    }
    if (input.rented?.rentalVendorId !== undefined) {
      await checkProvider(input.rented.rentalVendorId, 'RENTAL_VENDOR', 'rented.rentalVendorId');
    }
    if (input.provided?.providingVendorId !== undefined) {
      const provider = await repos.providers.findById(companyId, input.provided.providingVendorId);
      if (provider === null) throw new MachineryEntityNotFoundError('MACHINERY_PROVIDER');
      if (provider.status !== 'ACTIVE')
        fail('provided.providingVendorId', 'provider is not ACTIVE');
      const roles = provider.roles as string[];
      if (!roles.includes('CLIENT') && !roles.includes('OTHER_PROVIDER')) {
        fail(
          'provided.providingVendorId',
          'provider does not serve a providing-party role (CLIENT or OTHER_PROVIDER)',
        );
      }
    }
    if (input.provided?.providingContractorId !== undefined) {
      const contractor = await repos.contractors.findById(
        companyId,
        input.provided.providingContractorId,
      );
      if (contractor === null) throw new MachineryEntityNotFoundError('CONTRACTOR');
    }
  }

  /** Type-check supplied specification values against pinned descriptor fields. */
  private validateSpecificationValues(
    specifications: Record<string, unknown> | undefined,
    descriptor: CategoryDescriptor,
  ): void {
    if (specifications === undefined) return;
    const declared = new Map<string, { type: string; options?: unknown }>();
    for (const field of descriptor.fields ?? []) {
      const f = field as {
        key?: string;
        type?: string;
        options?: unknown;
        constraints?: { options?: unknown };
      };
      if (typeof f.key === 'string' && typeof f.type === 'string') {
        declared.set(f.key, { type: f.type, options: f.options ?? f.constraints?.options });
      }
    }
    for (const [key, value] of Object.entries(specifications)) {
      const spec = declared.get(key);
      if (spec === undefined) {
        fail(
          'specifications',
          `unknown field key '${key}' — not declared by the pinned category descriptor`,
        );
      }
      if (!this.valueMatchesType(value, spec.type, spec.options)) {
        fail('specifications', `field '${key}' does not match its declared type ${spec.type}`);
      }
    }
  }

  private valueMatchesType(value: unknown, type: string, options: unknown): boolean {
    if (value === null) return true; // null means "cleared" — requiredness is submit-time
    switch (type) {
      case 'TEXT':
        return typeof value === 'string';
      case 'NUMBER':
        return typeof value === 'number' && Number.isFinite(value);
      case 'DECIMAL':
        return (
          (typeof value === 'number' && Number.isFinite(value)) ||
          (typeof value === 'string' && /^[+-]?\d+(\.\d+)?$/.test(value))
        );
      case 'BOOLEAN':
        return typeof value === 'boolean';
      case 'DATE':
        return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
      case 'TIME':
        return typeof value === 'string' && /^\d{2}:\d{2}(:\d{2})?$/.test(value);
      case 'SELECT':
        return (
          typeof value === 'string' &&
          (!Array.isArray(options) || (options as string[]).includes(value))
        );
      case 'MULTI_SELECT':
        return (
          Array.isArray(value) &&
          value.every(
            (v) =>
              typeof v === 'string' &&
              (!Array.isArray(options) || (options as string[]).includes(v)),
          )
        );
      default:
        return false; // FILE/IMAGE/SIGNATURE/QR/entity types unsupported in machine specs
    }
  }

  async updateDraft(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: Partial<MachineDraftInput> & { expectedVersion: number },
  ): Promise<Machine> {
    assertValidDraftValues(input);
    return this.uow.run(async (repos) => {
      const machine = await this.loadMachine(repos, companyId, id);
      if (!EDITABLE_STATUSES.has(machine.status)) {
        if (machine.status === 'REGISTERED') {
          const allowedRegisteredFields = new Set(['capacityValue', 'capacityUnit']);
          const providedKeys = Object.keys(input).filter(
            (k) => k !== 'expectedVersion' && input[k as keyof typeof input] !== undefined,
          );
          const isCapacityOnly =
            providedKeys.length > 0 && providedKeys.every((k) => allowedRegisteredFields.has(k));
          if (isCapacityOnly) {
            await this.assertMachineCommand(
              actor,
              companyId,
              machine,
              PERM_MACHINE_MANAGE,
              OP_ASSET_UPDATE,
            );
            const capacityData: Record<string, unknown> = {};
            if (input.capacityValue !== undefined) capacityData.capacityValue = input.capacityValue;
            if (input.capacityUnit !== undefined) capacityData.capacityUnit = input.capacityUnit;

            const updated = await repos.machines.update(
              companyId,
              id,
              input.expectedVersion,
              capacityData,
            );
            if (updated === null) {
              const current = await repos.machines.findById(companyId, id);
              if (current === null) throw new MachineryEntityNotFoundError('MACHINE');
              throw new MachineryVersionConflictError();
            }
            await repos.events.record({
              companyId,
              machineId: id,
              type: 'UPDATED',
              actorPrincipalId: actor.actorId,
              payload: { fields: Object.keys(capacityData) },
            });
            await repos.audit.record(
              auditEntry(actor, {
                action: 'MACHINE_CAPACITY_UPDATED',
                entityType: 'MACHINE',
                entityId: id,
                companyId,
              }),
            );
            return updated;
          }
        }
        throw new MachineryTransitionError(
          machine.status === 'REGISTERED'
            ? 'a registered machine is frozen in this milestone — identity/ownership/financial changes require the reviewed master-revision flow (later milestone)'
            : `machine is ${machine.status} — edits are allowed only in DRAFT or RETURNED`,
        );
      }
      // Immutable-after-creation anchors.
      if (input.departmentId !== undefined && input.departmentId !== machine.departmentId) {
        fail(
          'departmentId',
          'the backing department is fixed at creation — cancel and re-register to change it',
        );
      }
      if (input.siteId !== undefined && input.siteId !== machine.siteId) {
        fail('siteId', 'the initial site is fixed at creation — transfers are a later milestone');
      }
      if (input.categoryId !== undefined && input.categoryId !== machine.categoryId) {
        fail('categoryId', 'category is fixed at creation — cancel and re-create to change it');
      }
      if (input.ownershipType !== undefined && input.ownershipType !== machine.ownershipType) {
        // Ownership-type change is allowed only if no contradictory group data exists.
        const hasGroupData =
          machine.supplierId !== null ||
          machine.rentalVendorId !== null ||
          machine.providingVendorId !== null ||
          machine.providingContractorId !== null ||
          machine.purchaseAmount !== null ||
          machine.rateAmount !== null;
        if (hasGroupData) {
          fail(
            'ownershipType',
            'cannot change ownership type while ownership-group data is present — clear group fields first',
          );
        }
      }

      await this.assertMachineCommand(
        actor,
        companyId,
        machine,
        PERM_MACHINE_MANAGE,
        OP_ASSET_UPDATE,
      );
      await this.validateOwnershipReferences(repos, companyId, input);

      const pinned = await this.loadPinnedCategory(repos, companyId, machine);
      if (input.specifications !== undefined) {
        this.validateSpecificationValues(input.specifications, pinned.descriptor);
      }

      // Identity re-check when serial/manufacturer changes.
      const newSerial = input.serialNumber ?? machine.serialNumber;
      const newManufacturer = input.manufacturer ?? machine.manufacturer;
      if (newSerial !== null && newManufacturer !== null) {
        const collisions = await repos.machines.identityMatches(
          companyId,
          normalizeIdentity(newManufacturer),
          normalizeIdentity(newSerial),
          machine.id,
        );
        if (collisions.some((c) => c.categoryId === machine.categoryId)) {
          throw new MachineryIdentityCollisionError();
        }
      }

      const data: Record<string, unknown> = {
        ...this.scalarFields(input),
        ...this.ownershipFields(input),
      };
      if (input.ownershipType !== undefined) data.ownershipType = input.ownershipType;
      if (input.serialNumber !== undefined) {
        data.serialNormalized = normalizeIdentity(input.serialNumber);
      }
      if (input.manufacturer !== undefined) {
        data.manufacturerNormalized = normalizeIdentity(input.manufacturer);
      }

      let updated: Machine | null;
      try {
        updated = await repos.machines.update(companyId, id, input.expectedVersion, data);
      } catch (error) {
        if (error instanceof Error && error.message.includes('Machine_identity_collision_guard')) {
          throw new MachineryIdentityCollisionError();
        }
        throw error;
      }
      if (updated === null) {
        const current = await repos.machines.findById(companyId, id);
        if (current === null) throw new MachineryEntityNotFoundError('MACHINE');
        throw new MachineryVersionConflictError();
      }
      await repos.events.record({
        companyId,
        machineId: id,
        type: 'UPDATED',
        actorPrincipalId: actor.actorId,
        payload: { fields: Object.keys(data) },
      });
      await repos.audit.record(
        auditEntry(actor, {
          action: 'MACHINE_DRAFT_UPDATED',
          entityType: 'MACHINE',
          entityId: id,
          companyId,
        }),
      );
      return updated;
    });
  }

  // ------------------------------------------------------------------
  // Category re-pin — explicit, audited, revalidated; never self-service
  // bypass because submission revalidates against the new pin anyway.
  // ------------------------------------------------------------------
  async repinCategory(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: { expectedVersion: number },
  ): Promise<Machine> {
    return this.uow.run(async (repos) => {
      const machine = await this.loadMachine(repos, companyId, id);
      if (!EDITABLE_STATUSES.has(machine.status)) {
        throw new MachineryTransitionError('re-pinning is allowed only in DRAFT or RETURNED');
      }
      await this.assertMachineCommand(
        actor,
        companyId,
        machine,
        PERM_MACHINE_MANAGE,
        OP_ASSET_UPDATE,
      );
      const category = await repos.categories.findById(companyId, machine.categoryId);
      if (category === null) throw new MachineryEntityNotFoundError('MACHINERY_CATEGORY');
      if (category.status !== 'PUBLISHED') {
        fail('category', 'the category is no longer PUBLISHED — cannot re-pin');
      }
      if (category.latestRevision === machine.categoryRevision) {
        return machine; // already current — a no-op, not an error
      }
      const updated = await repos.machines.update(companyId, id, input.expectedVersion, {
        categoryRevision: category.latestRevision,
      });
      if (updated === null) throw new MachineryVersionConflictError();
      await repos.events.record({
        companyId,
        machineId: id,
        type: 'CATEGORY_REPINED',
        actorPrincipalId: actor.actorId,
        payload: { from: machine.categoryRevision, to: category.latestRevision },
      });
      await repos.audit.record(
        auditEntry(actor, {
          action: 'MACHINE_CATEGORY_REPINED',
          entityType: 'MACHINE',
          entityId: id,
          companyId,
          changedFields: {
            categoryRevision: { before: machine.categoryRevision, after: category.latestRevision },
          },
        }),
      );
      return updated;
    });
  }

  // ------------------------------------------------------------------
  // Lookup / list / detail
  // ------------------------------------------------------------------
  async lookup(
    actor: ActorContext,
    companyId: string,
    args: { serial?: string; manufacturer?: string; model?: string; q?: string; limit?: number },
  ): Promise<{ machine: Machine; matchKind: 'CONFIRMED' | 'POSSIBLE' }[]> {
    return this.uow.run(async (repos) => {
      await this.authorizer.assertAnyScopePermission(actor.actorId, PERM_MACHINE_READ, companyId);
      const rows = await repos.machines.lookup(
        companyId,
        {
          serialNormalized: args.serial !== undefined ? normalizeIdentity(args.serial) : undefined,
          manufacturerNormalized:
            args.manufacturer !== undefined ? normalizeIdentity(args.manufacturer) : undefined,
          model: args.model,
          q: args.q,
        },
        Math.min(args.limit ?? 20, 50),
      );
      // Privacy: only rows at sites the caller can read — same rule as list.
      const readable = await this.filterReadableMachines(repos, actor, companyId, rows);
      const normalizedSerial = args.serial !== undefined ? normalizeIdentity(args.serial) : null;
      const normalizedManufacturer =
        args.manufacturer !== undefined ? normalizeIdentity(args.manufacturer) : null;
      return readable.map((machine) => ({
        machine,
        matchKind:
          normalizedSerial !== null &&
          normalizedManufacturer !== null &&
          machine.serialNormalized === normalizedSerial &&
          machine.manufacturerNormalized === normalizedManufacturer
            ? ('CONFIRMED' as const)
            : ('POSSIBLE' as const),
      }));
    });
  }

  /** Filters rows to machines whose backing department passes ASSET_VIEW —
   *  company-wide readers pass through. Never reveals out-of-authority rows. */
  private async filterReadableMachines(
    repos: MachineryRepos,
    actor: ActorContext,
    companyId: string,
    rows: Machine[],
  ): Promise<Machine[]> {
    const companyWide = await this.authorizer.hasPermission(
      actor.actorId,
      PERM_MACHINE_READ,
      companyTarget(companyId),
    );
    // Scope pre-filter: without company-wide read, the caller needs SITE scope
    // coverage — enforced per row below by the department evaluator, but the
    // API permission gate itself was already applied at route level for list.
    if (companyWide) return rows;
    if (rows.length === 0) return rows;
    const deptIds = [...new Set(rows.map((r) => r.departmentId))];
    const pass = await this.batchEvaluator(actor, companyId, OP_ASSET_VIEW, deptIds);
    return rows.filter((r) => pass.has(r.departmentId));
  }

  async list(
    actor: ActorContext,
    companyId: string,
    filter: Omit<MachineListFilter, 'cursor' | 'limit'> & { cursor?: string; limit: number },
  ): Promise<{ items: Record<string, unknown>[]; nextCursor: string | null }> {
    if (filter.status !== undefined && !MACHINE_STATUSES.has(filter.status)) {
      fail('status', 'unknown machine status');
    }
    return this.uow.run(async (repos) => {
      await this.authorizer.assertAnyScopePermission(actor.actorId, PERM_MACHINE_READ, companyId);
      const cursor = filter.cursor !== undefined ? decodeCursor(filter.cursor) : undefined;
      // Keyset pagination over (updatedAt, id) DESC. updatedAt is mutable —
      // rows updated mid-pagination may reappear on a later page; this is
      // documented behavior, never a correctness violation (no rows lost,
      // duplicates possible at page boundaries for rows mutated mid-scan).
      const rows = await repos.machines.list(
        companyId,
        { ...filter, cursor, limit: filter.limit },
        undefined,
      );
      const readable = await this.filterReadableMachines(repos, actor, companyId, rows);
      const items = readable.slice(0, filter.limit);
      const lastRow = rows.length > 0 ? rows[Math.min(rows.length, filter.limit) - 1] : undefined;
      const [sensitive, allPhotos, relations] = await Promise.all([
        this.sensitiveAccessMap(actor, companyId, items),
        repos.photos.listForMachines && items.length > 0
          ? repos.photos.listForMachines(
              companyId,
              items.map((m) => m.id),
            )
          : Promise.resolve([]),
        this.loadMachineRelations(repos, companyId, items),
      ]);
      const photosByMachine = new Map<string, { documentId: string; isPrimary: boolean }[]>();
      for (const p of allPhotos) {
        const list = photosByMachine.get(p.machineId) ?? [];
        list.push(p);
        photosByMachine.set(p.machineId, list);
      }
      return {
        items: items.map((m) => {
          const sens = sensitive.get(m.id) ?? noneSensitive();
          return {
            ...this.serializeMachine(m, sens),
            ...this.attachMachineRelations(m, sens, relations),
            ...this.photoSummary(companyId, photosByMachine.get(m.id) ?? []),
          };
        }),
        nextCursor:
          rows.length > filter.limit && lastRow !== undefined
            ? encodeCursor(lastRow.updatedAt, lastRow.id)
            : null,
      };
    });
  }

  async getDetail(
    actor: ActorContext,
    companyId: string,
    id: string,
  ): Promise<{ machine: Record<string, unknown>; photos: unknown[]; documents: unknown[] }> {
    return this.uow.run(async (repos) => {
      const machine = await this.loadMachine(repos, companyId, id);
      await this.assertMachineRead(actor, companyId, machine);
      const sensitiveMap = await this.sensitiveAccessMap(actor, companyId, [machine]);
      const sensitive = sensitiveMap.get(machine.id) ?? noneSensitive();
      const [photos, documents, relations] = await Promise.all([
        repos.photos.listForMachine(companyId, id),
        repos.machineDocuments.listForMachine(companyId, id),
        this.loadMachineRelations(repos, companyId, [machine]),
      ]);
      return {
        machine: {
          ...this.serializeMachine(machine, sensitive),
          ...this.attachMachineRelations(machine, sensitive, relations),
          ...this.photoSummary(companyId, photos),
        },
        photos: photos.map((p) => ({
          id: p.id,
          documentId: p.documentId,
          url: this.signUrl(companyId, p.documentId),
          isPrimary: p.isPrimary,
          sortOrder: p.sortOrder,
          caption: p.caption,
          attachedAt: p.attachedAt,
        })),
        documents: await this.serializeDocuments(repos, actor, companyId, machine, documents),
      };
    });
  }

  // ------------------------------------------------------------------
  // Relation name/code batch enrichment (strictly tenant-scoped).
  // Commercial provider/contractor names are attached only when
  // sensitive.ownership is granted.
  // ------------------------------------------------------------------
  private async loadMachineRelations(
    repos: MachineryRepos,
    companyId: string,
    machines: Machine[],
  ) {
    const empty = {
      sites: new Map<string, { id: string; code: string; name: string }>(),
      projects: new Map<string, { id: string; code: string; name: string }>(),
      departments: new Map<string, { id: string; code: string; name: string }>(),
      categories: new Map<string, { id: string; key: string; name: string }>(),
      employees: new Map<string, { id: string; employeeCode: string; displayName: string }>(),
      providers: new Map<string, { id: string; code: string; name: string }>(),
      contractors: new Map<string, { id: string; code: string; name: string }>(),
    };
    const tx = repos.tx as Partial<typeof repos.tx> | undefined;
    if (!tx || machines.length === 0) return empty;

    const uniq = (ids: (string | null | undefined)[]) => [
      ...new Set(ids.filter((v): v is string => typeof v === 'string' && v.length > 0)),
    ];
    const siteIds = uniq(machines.map((m) => m.siteId));
    const projectIds = uniq(machines.map((m) => m.projectId));
    const departmentIds = uniq(machines.map((m) => m.departmentId));
    const categoryIds = uniq(machines.map((m) => m.categoryId));
    const employeeIds = uniq(machines.map((m) => m.receivedByEmployeeId));
    const providerIds = uniq(
      machines.flatMap((m) => [m.supplierId, m.rentalVendorId, m.providingVendorId]),
    );
    const contractorIds = uniq(machines.map((m) => m.providingContractorId));

    const [sites, projects, departments, categories, employees, providers, contractors] =
      await Promise.all([
        siteIds.length && tx.site?.findMany
          ? tx.site.findMany({
              where: { companyId, id: { in: siteIds } },
              select: { id: true, code: true, name: true },
            })
          : [],
        projectIds.length && tx.project?.findMany
          ? tx.project.findMany({
              where: { companyId, id: { in: projectIds } },
              select: { id: true, code: true, name: true },
            })
          : [],
        departmentIds.length && tx.department?.findMany
          ? tx.department.findMany({
              where: { companyId, id: { in: departmentIds } },
              select: { id: true, code: true, name: true },
            })
          : [],
        categoryIds.length && tx.machineryCategory?.findMany
          ? tx.machineryCategory.findMany({
              where: { companyId, id: { in: categoryIds } },
              select: { id: true, key: true, name: true },
            })
          : [],
        employeeIds.length && tx.employee?.findMany
          ? tx.employee.findMany({
              where: { companyId, id: { in: employeeIds } },
              select: { id: true, employeeCode: true, displayName: true },
            })
          : [],
        providerIds.length && tx.machineryProvider?.findMany
          ? tx.machineryProvider.findMany({
              where: { companyId, id: { in: providerIds } },
              select: { id: true, code: true, name: true },
            })
          : [],
        contractorIds.length && tx.contractor?.findMany
          ? tx.contractor.findMany({
              where: { companyId, id: { in: contractorIds } },
              select: { id: true, code: true, name: true },
            })
          : [],
      ]);

    return {
      sites: new Map(sites.map((r) => [r.id, r])),
      projects: new Map(projects.map((r) => [r.id, r])),
      departments: new Map(departments.map((r) => [r.id, r])),
      categories: new Map(categories.map((r) => [r.id, r])),
      employees: new Map(employees.map((r) => [r.id, r])),
      providers: new Map(providers.map((r) => [r.id, r])),
      contractors: new Map(contractors.map((r) => [r.id, r])),
    };
  }

  private attachMachineRelations(
    m: Machine,
    sensitive: { ownership: boolean; purchase: boolean; rentalCost: boolean },
    rel: Awaited<ReturnType<MachineService['loadMachineRelations']>>,
  ): Record<string, unknown> {
    const out: Record<string, unknown> = {
      site: rel.sites.get(m.siteId) ?? null,
      project: rel.projects.get(m.projectId) ?? null,
      department: rel.departments.get(m.departmentId) ?? null,
      category: rel.categories.get(m.categoryId) ?? null,
      receivedByEmployee: m.receivedByEmployeeId
        ? (rel.employees.get(m.receivedByEmployeeId) ?? null)
        : null,
    };
    if (sensitive.ownership) {
      out.supplier = m.supplierId ? (rel.providers.get(m.supplierId) ?? null) : null;
      out.rentalVendor = m.rentalVendorId ? (rel.providers.get(m.rentalVendorId) ?? null) : null;
      out.providingVendor = m.providingVendorId
        ? (rel.providers.get(m.providingVendorId) ?? null)
        : null;
      out.providingContractor = m.providingContractorId
        ? (rel.contractors.get(m.providingContractorId) ?? null)
        : null;
    }
    return out;
  }

  // ------------------------------------------------------------------
  // Sensitive access evaluation
  // ------------------------------------------------------------------
  private async sensitiveAccessMap(
    actor: ActorContext,
    companyId: string,
    machines: Machine[],
  ): Promise<Map<string, { ownership: boolean; purchase: boolean; rentalCost: boolean }>> {
    const map = new Map<string, { ownership: boolean; purchase: boolean; rentalCost: boolean }>();
    if (machines.length === 0) return map;
    // Sensitive tiers are NEVER cleared by ordinary machine-read authority —
    // only by the effective sensitive operation at the backing department or
    // the explicit privileged-admin role policy. A company-wide MACHINE_READ
    // grant is not sensitive-evidence authority.
    const privileged = await this.privilegedAdmin(actor.actorId, companyId);
    const deptIds = [...new Set(machines.map((m) => m.departmentId))];
    const [own, pur, rent] = privileged
      ? [new Set(deptIds), new Set(deptIds), new Set(deptIds)]
      : await Promise.all([
          this.batchEvaluator(actor, companyId, OP_OWNERSHIP_VIEW, deptIds),
          this.batchEvaluator(actor, companyId, OP_PURCHASE_VIEW, deptIds),
          this.batchEvaluator(actor, companyId, OP_RENTAL_COST_VIEW, deptIds),
        ]);
    for (const m of machines) {
      map.set(m.id, {
        ownership: own.has(m.departmentId),
        purchase: pur.has(m.departmentId),
        rentalCost: rent.has(m.departmentId),
      });
    }
    return map;
  }

  /** Serializes with sensitive fields stripped unless cleared. Financial
   *  values are decimal STRINGS in the API contract — never floats. */
  private serializeMachine(
    m: Machine,
    sensitive: { ownership: boolean; purchase: boolean; rentalCost: boolean },
  ): Record<string, unknown> {
    const dec = (v: { toString: () => string } | null | undefined): string | null =>
      v === null || v === undefined ? null : v.toString();
    const base: Record<string, unknown> = {
      id: m.id,
      code: m.code,
      departmentId: m.departmentId,
      siteId: m.siteId,
      projectId: m.projectId,
      categoryId: m.categoryId,
      categoryRevision: m.categoryRevision,
      ownershipType: m.ownershipType,
      name: m.name,
      subcategory: m.subcategory,
      description: m.description,
      manufacturer: m.manufacturer,
      model: m.model,
      manufacturingYear: m.manufacturingYear,
      serialNumber: m.serialNumber,
      registrationNumber: m.registrationNumber,
      engineNumber: m.engineNumber,
      chassisNumber: m.chassisNumber,
      specifications: m.specifications,
      capacityValue: dec(m.capacityValue),
      capacityUnit: m.capacityUnit,
      ratedPowerValue: dec(m.ratedPowerValue),
      ratedPowerUnit: m.ratedPowerUnit,
      energyType: m.energyType,
      tankCapacityLitres: dec(m.tankCapacityLitres),
      hasHourMeter: m.hasHourMeter,
      hasOdometer: m.hasOdometer,
      initialHourMeterReading: dec(m.initialHourMeterReading),
      initialOdometerReading: dec(m.initialOdometerReading),
      readingAt: m.readingAt,
      workArea: m.workArea,
      zone: m.zone,
      storageLocation: m.storageLocation,
      plannedArrivalAt: m.plannedArrivalAt,
      receivedAt: m.receivedAt,
      receiptSource: m.receiptSource,
      receiptReference: m.receiptReference,
      initialCondition: m.initialCondition,
      observedDamage: m.observedDamage,
      conditionRemarks: m.conditionRemarks,
      receivedByEmployeeId: m.receivedByEmployeeId,
      status: m.status,
      registerState: m.registerState,
      returnReason: m.returnReason,
      returnCount: m.returnCount,
      latestSubmissionRevision: m.latestSubmissionRevision,
      version: m.version,
      createdAt: m.createdAt,
      updatedAt: m.updatedAt,
    };
    if (sensitive.ownership) {
      base.vendorEquipmentRef = m.vendorEquipmentRef;
      base.provenanceExplanation = m.provenanceExplanation;
      base.purchaseDate = m.purchaseDate;
      base.supplierId = m.supplierId;
      base.invoiceNumber = m.invoiceNumber;
      base.assetAccountingRef = m.assetAccountingRef;
      base.warrantyStart = m.warrantyStart;
      base.warrantyEnd = m.warrantyEnd;
      base.serviceContact = m.serviceContact;
      base.rentalVendorId = m.rentalVendorId;
      base.agreementReference = m.agreementReference;
      base.agreementStart = m.agreementStart;
      base.agreementEnd = m.agreementEnd;
      base.billingBasis = m.billingBasis;
      base.minimumBillingQuantity = dec(m.minimumBillingQuantity);
      base.minimumBillingUnit = m.minimumBillingUnit;
      base.overtimeTerms = m.overtimeTerms;
      base.fuelResponsibility = m.fuelResponsibility;
      base.operatorResponsibility = m.operatorResponsibility;
      base.maintenanceResponsibility = m.maintenanceResponsibility;
      base.transportResponsibility = m.transportResponsibility;
      base.includedOperatingLimits = m.includedOperatingLimits;
      base.providingVendorId = m.providingVendorId;
      base.providingContractorId = m.providingContractorId;
      base.authorizationReference = m.authorizationReference;
      base.availabilityStart = m.availabilityStart;
      base.availabilityEnd = m.availabilityEnd;
    }
    if (sensitive.purchase) {
      base.purchaseAmount = dec(m.purchaseAmount);
      base.purchaseCurrency = m.purchaseCurrency;
    }
    if (sensitive.rentalCost) {
      base.rateAmount = dec(m.rateAmount);
      base.rateCurrency = m.rateCurrency;
      base.mobilizationCharge = dec(m.mobilizationCharge);
      base.demobilizationCharge = dec(m.demobilizationCharge);
      base.depositAmount = dec(m.depositAmount);
    }
    return base;
  }

  private async serializeDocuments(
    repos: MachineryRepos,
    actor: ActorContext,
    companyId: string,
    machine: Machine,
    documents: {
      id: string;
      documentId: string;
      documentTypeId: string;
      documentNumber: string | null;
      issuingAuthority: string | null;
      issueDate: Date | null;
      expiryDate: Date | null;
      verificationStatus: string;
      remarks: string | null;
      createdAt: Date;
    }[],
  ): Promise<unknown[]> {
    const privileged = await this.privilegedAdmin(actor.actorId, companyId);
    const types = await repos.documentTypes.list(companyId, true);
    const typeMap = new Map(types.map((t) => [t.id, t]));
    const out = [];
    for (const doc of documents) {
      const type = typeMap.get(doc.documentTypeId);
      const sensitiveType = type?.sensitive === true;
      let cleared = !sensitiveType;
      if (sensitiveType && !cleared) {
        if (privileged) {
          cleared = true;
        } else {
          const opKey = type.sensitiveOperationKey ?? OP_PURCHASE_VIEW;
          const pass = await this.batchEvaluator(actor, companyId, opKey, [machine.departmentId]);
          cleared = pass.has(machine.departmentId);
        }
      }
      out.push({
        id: doc.id,
        documentId: cleared ? doc.documentId : null,
        url: cleared ? this.signUrl(companyId, doc.documentId) : null,
        documentTypeId: doc.documentTypeId,
        documentTypeKey: type?.key ?? null,
        sensitive: sensitiveType,
        accessCleared: cleared,
        documentNumber: cleared ? doc.documentNumber : null,
        issuingAuthority: cleared ? doc.issuingAuthority : null,
        issueDate: cleared ? doc.issueDate : null,
        expiryDate: doc.expiryDate, // expiry visibility is operational, not financial
        verificationStatus: doc.verificationStatus,
        remarks: cleared ? doc.remarks : null,
        createdAt: doc.createdAt,
      });
    }
    return out;
  }

  // ------------------------------------------------------------------
  // Photos
  // ------------------------------------------------------------------
  async attachPhoto(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    input: { documentId: string; caption?: string; sortOrder?: number },
  ): Promise<{ id: string; isPrimary: boolean }> {
    return this.uow.run(async (repos) => {
      const machine = await this.loadMachine(repos, companyId, machineId);
      if (!ATTACHABLE_STATUSES.has(machine.status)) {
        throw new MachineryTransitionError(
          `photos cannot be changed while the machine is ${machine.status}`,
        );
      }
      await this.assertMachineCommand(
        actor,
        companyId,
        machine,
        PERM_MACHINE_MANAGE,
        OP_ASSET_PHOTO_MANAGE,
      );
      const pinned = await this.loadPinnedCategory(repos, companyId, machine);
      const maxPhotos = pinned.reviewPolicy.maxPhotos ?? DEFAULT_MAX_PHOTOS;
      const count = await repos.photos.countForMachine(companyId, machineId);
      if (count >= maxPhotos) {
        fail('photos', `the category permits at most ${maxPhotos} photographs`);
      }
      await this.assertUsableImageDocument(repos, companyId, input.documentId, machine);
      // Deterministic primary: the first attached photo becomes primary.
      const isPrimary = count === 0;
      const photo = await repos.photos.create({
        companyId,
        machineId,
        documentId: input.documentId,
        isPrimary,
        sortOrder: input.sortOrder ?? count,
        caption: input.caption ?? null,
        attachedByPrincipalId: actor.actorId,
      });
      await repos.events.record({
        companyId,
        machineId,
        type: 'PHOTOS_CHANGED',
        actorPrincipalId: actor.actorId,
        payload: { attached: photo.id, isPrimary },
      });
      return { id: photo.id, isPrimary };
    });
  }

  private async assertUsableImageDocument(
    repos: MachineryRepos,
    companyId: string,
    documentId: string,
    machine: Machine,
  ) {
    const document = await repos.documents.findById(companyId, documentId);
    if (document === null) throw new MachineryEntityNotFoundError('DOCUMENT');
    if (document.status !== 'AVAILABLE') {
      fail(
        'documentId',
        `document is ${document.status} — only AVAILABLE documents can be attached`,
      );
    }
    if (document.contentType === null || !IMAGE_CONTENT_TYPES.has(document.contentType)) {
      fail(
        'documentId',
        'server-side content check: only JPEG/PNG/WebP/AVIF images may be machine photographs',
      );
    }
    // Document scope must be consistent with the machine's placement — a
    // site-scoped document from another site cannot evidence this machine.
    if (document.scopeType === 'SITE' && document.siteId !== machine.siteId) {
      fail('documentId', 'the document was captured at a different site than the machine');
    }
    if (document.scopeType === 'PROJECT' && document.projectId !== machine.projectId) {
      fail('documentId', 'the document was captured at a different project than the machine');
    }
    return document;
  }

  async removePhoto(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    photoId: string,
  ): Promise<void> {
    return this.uow.run(async (repos) => {
      const machine = await this.loadMachine(repos, companyId, machineId);
      if (!ATTACHABLE_STATUSES.has(machine.status)) {
        throw new MachineryTransitionError(
          `photos cannot be changed while the machine is ${machine.status}`,
        );
      }
      await this.assertMachineCommand(
        actor,
        companyId,
        machine,
        PERM_MACHINE_MANAGE,
        OP_ASSET_PHOTO_MANAGE,
      );
      const photo = await repos.photos.findById(companyId, photoId);
      if (photo?.machineId !== machineId) throw new MachineryEntityNotFoundError('MACHINE_PHOTO');
      const wasPrimary = photo.isPrimary;
      await repos.photos.delete(companyId, photoId);
      if (wasPrimary) {
        // Deterministic re-election: lowest sortOrder, then earliest attached.
        const remaining = await repos.photos.listForMachine(companyId, machineId);
        const next = remaining[0];
        if (next !== undefined) await repos.photos.setPrimary(companyId, next.id);
      }
      await repos.events.record({
        companyId,
        machineId,
        type: 'PHOTOS_CHANGED',
        actorPrincipalId: actor.actorId,
        payload: { removed: photoId },
      });
    });
  }

  async setPrimaryPhoto(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    photoId: string,
  ): Promise<void> {
    return this.uow.run(async (repos) => {
      const machine = await this.loadMachine(repos, companyId, machineId);
      if (!ATTACHABLE_STATUSES.has(machine.status)) {
        throw new MachineryTransitionError(
          `photos cannot be changed while the machine is ${machine.status}`,
        );
      }
      await this.assertMachineCommand(
        actor,
        companyId,
        machine,
        PERM_MACHINE_MANAGE,
        OP_ASSET_PHOTO_MANAGE,
      );
      const photo = await repos.photos.findById(companyId, photoId);
      if (photo?.machineId !== machineId) throw new MachineryEntityNotFoundError('MACHINE_PHOTO');
      await repos.photos.clearPrimary(companyId, machineId);
      await repos.photos.setPrimary(companyId, photoId);
      await repos.events.record({
        companyId,
        machineId,
        type: 'PHOTOS_CHANGED',
        actorPrincipalId: actor.actorId,
        payload: { primary: photoId },
      });
    });
  }

  // ------------------------------------------------------------------
  // Documents
  // ------------------------------------------------------------------
  async attachDocument(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    input: {
      documentId: string;
      documentTypeId: string;
      documentNumber?: string;
      issuingAuthority?: string;
      issueDate?: string;
      expiryDate?: string;
      remarks?: string;
    },
  ): Promise<{ id: string }> {
    return this.uow.run(async (repos) => {
      const machine = await this.loadMachine(repos, companyId, machineId);
      if (!ATTACHABLE_STATUSES.has(machine.status)) {
        throw new MachineryTransitionError(
          `documents cannot be changed while the machine is ${machine.status}`,
        );
      }
      await this.assertMachineCommand(
        actor,
        companyId,
        machine,
        PERM_MACHINE_MANAGE,
        OP_DOC_UPLOAD,
      );
      const pinned = await this.loadPinnedCategory(repos, companyId, machine);
      const maxDocuments = pinned.reviewPolicy.maxDocuments ?? DEFAULT_MAX_DOCUMENTS;
      const count = await repos.machineDocuments.countForMachine(companyId, machineId);
      if (count >= maxDocuments) {
        fail('documents', `the category permits at most ${maxDocuments} linked documents`);
      }
      const type = await repos.documentTypes.findById(companyId, input.documentTypeId);
      if (type?.status !== 'ACTIVE')
        throw new MachineryEntityNotFoundError('MACHINERY_DOCUMENT_TYPE');
      const document = await repos.documents.findById(companyId, input.documentId);
      if (document === null) throw new MachineryEntityNotFoundError('DOCUMENT');
      if (document.status !== 'AVAILABLE') {
        fail(
          'documentId',
          `document is ${document.status} — only AVAILABLE documents can be attached`,
        );
      }
      if (document.scopeType === 'SITE' && document.siteId !== machine.siteId) {
        fail('documentId', 'the document was captured at a different site than the machine');
      }
      if (document.scopeType === 'PROJECT' && document.projectId !== machine.projectId) {
        fail('documentId', 'the document was captured at a different project than the machine');
      }
      if (type.requiresExpiry && input.expiryDate === undefined) {
        fail('expiryDate', `document type '${type.key}' requires an expiry date`);
      }
      const row = await repos.machineDocuments.create({
        companyId,
        machineId,
        documentId: input.documentId,
        documentTypeId: input.documentTypeId,
        documentNumber: input.documentNumber ?? null,
        issuingAuthority: input.issuingAuthority ?? null,
        issueDate:
          input.issueDate !== undefined ? new Date(`${input.issueDate}T00:00:00.000Z`) : null,
        expiryDate:
          input.expiryDate !== undefined ? new Date(`${input.expiryDate}T00:00:00.000Z`) : null,
        remarks: input.remarks ?? null,
      });
      await repos.events.record({
        companyId,
        machineId,
        type: 'DOCUMENT_ATTACHED',
        actorPrincipalId: actor.actorId,
        payload: { machineDocumentId: row.id, typeKey: type.key },
      });
      return { id: row.id };
    });
  }

  async verifyDocument(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    machineDocumentId: string,
    input: { expectedVersion: number; remarks?: string },
  ): Promise<void> {
    return this.documentDecision(actor, companyId, machineId, machineDocumentId, input, 'VERIFIED');
  }

  async rejectDocument(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    machineDocumentId: string,
    input: { expectedVersion: number; rejectionReason: string },
  ): Promise<void> {
    if (input.rejectionReason.trim().length === 0) fail('rejectionReason', 'is required');
    return this.documentDecision(actor, companyId, machineId, machineDocumentId, input, 'REJECTED');
  }

  private async documentDecision(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    machineDocumentId: string,
    input: { expectedVersion: number; remarks?: string; rejectionReason?: string },
    outcome: 'VERIFIED' | 'REJECTED',
  ): Promise<void> {
    return this.uow.run(async (repos) => {
      const machine = await this.loadMachine(repos, companyId, machineId);
      await this.assertMachineCommand(
        actor,
        companyId,
        machine,
        PERM_MACHINE_REVIEW,
        outcome === 'VERIFIED' ? OP_DOC_VERIFY : OP_DOC_REJECT,
      );
      const doc = await repos.machineDocuments.findById(companyId, machineDocumentId);
      if (doc?.machineId !== machineId) throw new MachineryEntityNotFoundError('MACHINE_DOCUMENT');
      const updated = await repos.machineDocuments.update(
        companyId,
        machineDocumentId,
        input.expectedVersion,
        {
          verificationStatus: outcome,
          verifiedByPrincipalId: actor.actorId,
          verifiedAt: new Date(),
          rejectionReason: outcome === 'REJECTED' ? (input.rejectionReason ?? null) : null,
          ...(input.remarks !== undefined ? { remarks: input.remarks } : {}),
        },
      );
      if (updated === null) throw new MachineryVersionConflictError();
      await repos.events.record({
        companyId,
        machineId,
        type: outcome === 'VERIFIED' ? 'DOCUMENT_VERIFIED' : 'DOCUMENT_REJECTED',
        actorPrincipalId: actor.actorId,
        payload: { machineDocumentId },
      });
    });
  }

  // ------------------------------------------------------------------
  // Submission & review
  // ------------------------------------------------------------------
  async submit(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    input: { expectedVersion: number },
  ): Promise<Machine> {
    return this.submitInternal(actor, companyId, machineId, input, false);
  }

  async resubmit(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    input: { expectedVersion: number },
  ): Promise<Machine> {
    return this.submitInternal(actor, companyId, machineId, input, true);
  }

  private async submitInternal(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    input: { expectedVersion: number },
    isResubmit: boolean,
  ): Promise<Machine> {
    return this.uow.run(async (repos) => {
      const machine = await this.loadMachine(repos, companyId, machineId);
      const expectedStatus = isResubmit ? 'RETURNED' : 'DRAFT';
      if (machine.status !== expectedStatus && !(isResubmit && machine.status === 'DRAFT')) {
        throw new MachineryTransitionError(
          isResubmit
            ? `only a RETURNED machine can be resubmitted (currently ${machine.status})`
            : `only a DRAFT machine can be submitted (currently ${machine.status}) — use resubmit for RETURNED`,
        );
      }
      await this.assertMachineCommand(
        actor,
        companyId,
        machine,
        PERM_MACHINE_MANAGE,
        OP_ASSET_REGISTER,
      );

      const pinned = await this.loadPinnedCategory(repos, companyId, machine);

      // Confirmed identity collision re-checked inside the submit transaction.
      if (machine.serialNormalized !== null && machine.manufacturerNormalized !== null) {
        const collisions = await repos.machines.identityMatches(
          companyId,
          machine.manufacturerNormalized,
          machine.serialNormalized,
          machine.id,
        );
        if (collisions.some((c) => c.categoryId === machine.categoryId)) {
          throw new MachineryIdentityCollisionError();
        }
      }

      // Full requiredness validation against the PINNED configuration.
      const photos = await repos.photos.listForMachine(companyId, machineId);
      const documents = await repos.machineDocuments.listForMachine(companyId, machineId);
      const typeKeys: string[] = [];
      for (const doc of documents) {
        const type = await repos.documentTypes.findById(companyId, doc.documentTypeId);
        if (type !== null) typeKeys.push(type.key);
      }
      const problems = submissionProblems({
        machine: machine,
        descriptor: pinned.descriptor,
        reviewPolicy: pinned.reviewPolicy,
        photoCount: photos.length,
        hasPrimaryPhoto: photos.some((p) => p.isPrimary),
        linkedDocumentTypeKeys: typeKeys,
      });
      if (problems.length > 0) throw new MachinerySubmissionIncompleteError(problems);

      const employee = await repos.employees.findByPrincipalId(companyId, actor.actorId);
      const revision = machine.latestSubmissionRevision + 1;
      const now = new Date();

      // Immutable freeze — machine values, configuration, evidence references.
      await repos.submissions.create({
        companyId,
        machineId,
        revision,
        snapshot: this.buildSnapshot(machine) as never,
        categoryDescriptorSnapshot: pinned.descriptor as never,
        reviewPolicySnapshot: pinned.reviewPolicy as never,
        photosSnapshot: photos.map((p) => ({
          id: p.id,
          documentId: p.documentId,
          isPrimary: p.isPrimary,
          sortOrder: p.sortOrder,
          caption: p.caption,
        })),
        documentsSnapshot: documents.map((d) => ({
          id: d.id,
          documentId: d.documentId,
          documentTypeId: d.documentTypeId,
          documentNumber: d.documentNumber,
          issuingAuthority: d.issuingAuthority,
          issueDate: d.issueDate,
          expiryDate: d.expiryDate,
          verificationStatus: d.verificationStatus,
        })),
        outcome: 'PENDING',
        submittedByPrincipalId: actor.actorId,
        submittedByEmployeeId: employee?.id ?? null,
        submittedAt: now,
      });

      const requireReview = pinned.reviewPolicy.requireReview ?? true;
      const autoRegister = !requireReview;
      const updated = await repos.machines.update(companyId, machineId, input.expectedVersion, {
        status: autoRegister ? 'REGISTERED' : 'SUBMITTED',
        registerState: autoRegister ? 'ACTIVE_ENTRY' : machine.registerState,
        registeredByPrincipalId: autoRegister ? actor.actorId : machine.registeredByPrincipalId,
        registeredAt: autoRegister ? now : machine.registeredAt,
        submittedByPrincipalId: actor.actorId,
        submittedByEmployeeId: employee?.id ?? null,
        submittedAt: now,
        latestSubmissionRevision: revision,
        returnReason: null,
      });
      if (updated === null) throw new MachineryVersionConflictError();

      if (autoRegister) {
        const autoSubmission = await repos.submissions.findByRevision(
          companyId,
          machineId,
          revision,
        );
        if (autoSubmission !== null) {
          await repos.submissions.decide(
            companyId,
            autoSubmission.id,
            'REGISTERED',
            actor.actorId,
            now,
            'auto-registered — category policy does not require review',
          );
        }
      }

      await repos.events.record({
        companyId,
        machineId,
        type: isResubmit ? 'RESUBMITTED' : 'SUBMITTED',
        actorPrincipalId: actor.actorId,
        payload: { revision, autoRegistered: autoRegister },
      });
      await repos.audit.record(
        auditEntry(actor, {
          action: isResubmit ? 'MACHINE_RESUBMITTED' : 'MACHINE_SUBMITTED',
          entityType: 'MACHINE',
          entityId: machineId,
          companyId,
          statusBefore: machine.status,
          statusAfter: updated.status,
        }),
      );

      // Notifications — reviewers (PI/PD at project+site scope) for review-required
      // submissions; the submitter for auto-registrations.
      const recipients = autoRegister
        ? [actor.actorId]
        : await this.reviewRecipients(repos, companyId, machine);
      await repos.outbox.record({
        companyId,
        eventType: autoRegister ? EVT_MACHINE_REGISTERED : EVT_MACHINE_SUBMITTED,
        aggregateType: 'MACHINE',
        aggregateId: machineId,
        eventKey: `machine:${machineId}:${autoRegister ? 'registered' : 'submitted'}:r${revision}`,
        recipientPrincipalIds: [...new Set(recipients)],
        summary: { machineCode: machine.code, machineId, revision: String(revision) },
      });
      if (autoRegister) {
        // Initial-receipt inspection — created atomically with registration.
        await this.afterMachineRegistered?.(repos.tx, {
          companyId,
          machine: {
            id: updated.id,
            code: updated.code,
            departmentId: updated.departmentId,
            siteId: updated.siteId,
            projectId: updated.projectId,
          },
          actorPrincipalId: actor.actorId,
        });
      }
      return updated;
    });
  }

  private buildSnapshot(m: Machine): Record<string, unknown> {
    // Complete frozen values — decimal columns serialize as exact strings.
    const raw = this.serializeMachine(m, { ownership: true, purchase: true, rentalCost: true });
    raw.vendorEquipmentRef = m.vendorEquipmentRef;
    raw.provenanceExplanation = m.provenanceExplanation;
    return raw;
  }

  private async reviewRecipients(
    repos: MachineryRepos,
    companyId: string,
    machine: Machine,
  ): Promise<string[]> {
    return repos.access.listScopePrincipalIds(companyId, PI_PD_ROLE_KEYS, {
      projectId: machine.projectId,
      siteId: machine.siteId,
    });
  }

  async startReview(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    input: { expectedVersion: number },
  ): Promise<Machine> {
    return this.uow.run(async (repos) => {
      const machine = await this.loadMachine(repos, companyId, machineId);
      if (machine.status !== 'SUBMITTED') {
        throw new MachineryTransitionError(
          `only a SUBMITTED machine can enter review (currently ${machine.status})`,
        );
      }
      await this.assertReviewer(actor, companyId, machine, OP_REGISTRATION_REVIEW);
      const selfGrant = await this.enforceRegistrationSelfApproval(repos.tx, actor, companyId, machine);
      const updated = await repos.machines.update(companyId, machineId, input.expectedVersion, {
        status: 'UNDER_REVIEW',
        reviewStartedByPrincipalId: actor.actorId,
        reviewStartedAt: new Date(),
      });
      if (updated === null) throw new MachineryVersionConflictError();
      await repos.events.record({
        companyId,
        machineId,
        type: 'REVIEW_STARTED',
        actorPrincipalId: actor.actorId,
        payload: {
          ...(selfGrant !== null && this.selfApproval !== undefined
            ? this.selfApproval.auditEnrichment(selfGrant, machine.submittedByPrincipalId)
            : {}),
        },
      });
      return updated;
    });
  }

  /** Review authority: REVIEW API permission at the machine's site + the
   *  operation at the backing department — company-wide reviewers exempt
   *  from the operation path but NEVER from self-approval. */
  private async assertReviewer(
    actor: ActorContext,
    companyId: string,
    machine: Machine,
    operationKey: string,
  ): Promise<void> {
    await this.authorizer.assertPermission(
      actor.actorId,
      PERM_MACHINE_REVIEW,
      siteTarget(companyId, machine.siteId),
    );
    await this.enforceOperation(actor, companyId, machine, operationKey, PERM_MACHINE_REVIEW);
  }

  async returnMachine(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    input: { expectedVersion: number; returnReason: string; reviewNotes?: string },
  ): Promise<Machine> {
    if (typeof input.returnReason !== 'string' || input.returnReason.trim().length < 5) {
      fail(
        'returnReason',
        'a specific return reason (≥5 chars) is required — the submitter corrects against it',
      );
    }
    return this.uow.run(async (repos) => {
      const machine = await this.loadMachine(repos, companyId, machineId);
      if (machine.status !== 'SUBMITTED' && machine.status !== 'UNDER_REVIEW') {
        throw new MachineryTransitionError(
          `only a machine in review can be returned (currently ${machine.status})`,
        );
      }
      await this.assertReviewer(actor, companyId, machine, OP_REGISTRATION_RETURN);
      const selfGrant = await this.enforceRegistrationSelfApproval(repos.tx, actor, companyId, machine);
      const now = new Date();
      const submission = await repos.submissions.findByRevision(
        companyId,
        machineId,
        machine.latestSubmissionRevision,
      );
      if (submission !== null) {
        await repos.submissions.decide(
          companyId,
          submission.id,
          'RETURNED',
          actor.actorId,
          now,
          input.returnReason,
        );
      }
      const updated = await repos.machines.update(companyId, machineId, input.expectedVersion, {
        status: 'RETURNED',
        returnReason: input.returnReason,
        returnCount: { increment: 1 },
        reviewNotes: input.reviewNotes ?? machine.reviewNotes,
      });
      if (updated === null) throw new MachineryVersionConflictError();
      await repos.events.record({
        companyId,
        machineId,
        type: 'RETURNED',
        actorPrincipalId: actor.actorId,
        payload: {
          revision: machine.latestSubmissionRevision,
          ...(selfGrant !== null && this.selfApproval !== undefined
            ? this.selfApproval.auditEnrichment(selfGrant, machine.submittedByPrincipalId)
            : {}),
        },
      });
      await repos.audit.record(
        auditEntry(actor, {
          action: 'MACHINE_RETURNED',
          entityType: 'MACHINE',
          entityId: machineId,
          companyId,
          statusBefore: machine.status,
          statusAfter: 'RETURNED',
        }),
      );
      if (machine.submittedByPrincipalId !== null) {
        await repos.outbox.record({
          companyId,
          eventType: EVT_MACHINE_RETURNED,
          aggregateType: 'MACHINE',
          aggregateId: machineId,
          eventKey: `machine:${machineId}:returned:r${machine.latestSubmissionRevision}`,
          recipientPrincipalIds: [machine.submittedByPrincipalId],
          summary: {
            machineCode: machine.code,
            machineId,
            revision: String(machine.latestSubmissionRevision),
          },
        });
      }
      return updated;
    });
  }

  async acceptMachine(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    input: { expectedVersion: number; reviewNotes?: string },
  ): Promise<Machine> {
    return this.uow.run(async (repos) => {
      const machine = await this.loadMachine(repos, companyId, machineId);
      if (machine.status !== 'SUBMITTED' && machine.status !== 'UNDER_REVIEW') {
        throw new MachineryTransitionError(
          `only a machine in review can be accepted (currently ${machine.status})`,
        );
      }
      await this.assertReviewer(actor, companyId, machine, OP_REGISTRATION_ACCEPT);
      const selfGrant = await this.enforceRegistrationSelfApproval(repos.tx, actor, companyId, machine);
      const now = new Date();
      const submission = await repos.submissions.findByRevision(
        companyId,
        machineId,
        machine.latestSubmissionRevision,
      );
      if (submission !== null) {
        await repos.submissions.decide(
          companyId,
          submission.id,
          'REGISTERED',
          actor.actorId,
          now,
          null,
        );
      }
      const updated = await repos.machines.update(companyId, machineId, input.expectedVersion, {
        status: 'REGISTERED',
        registerState: 'ACTIVE_ENTRY',
        registeredByPrincipalId: actor.actorId,
        registeredAt: now,
        reviewNotes: input.reviewNotes ?? machine.reviewNotes,
        returnReason: null,
      });
      if (updated === null) throw new MachineryVersionConflictError();
      await repos.events.record({
        companyId,
        machineId,
        type: 'REGISTERED',
        actorPrincipalId: actor.actorId,
        payload: {
          revision: machine.latestSubmissionRevision,
          ...(selfGrant !== null && this.selfApproval !== undefined
            ? this.selfApproval.auditEnrichment(selfGrant, machine.submittedByPrincipalId)
            : {}),
        },
      });
      await repos.audit.record(
        auditEntry(actor, {
          action: 'MACHINE_REGISTERED',
          entityType: 'MACHINE',
          entityId: machineId,
          companyId,
          statusBefore: machine.status,
          statusAfter: 'REGISTERED',
        }),
      );
      const recipients = new Set<string>();
      if (machine.submittedByPrincipalId !== null) recipients.add(machine.submittedByPrincipalId);
      for (const pid of await this.reviewRecipients(repos, companyId, machine)) recipients.add(pid);
      recipients.delete(actor.actorId);
      if (recipients.size > 0) {
        await repos.outbox.record({
          companyId,
          eventType: EVT_MACHINE_REGISTERED,
          aggregateType: 'MACHINE',
          aggregateId: machineId,
          eventKey: `machine:${machineId}:registered:r${machine.latestSubmissionRevision}`,
          recipientPrincipalIds: [...recipients],
          summary: {
            machineCode: machine.code,
            machineId,
            revision: String(machine.latestSubmissionRevision),
          },
        });
      }
      // Initial-receipt inspection — created atomically with acceptance.
      await this.afterMachineRegistered?.(repos.tx, {
        companyId,
        machine: {
          id: updated.id,
          code: updated.code,
          departmentId: updated.departmentId,
          siteId: updated.siteId,
          projectId: updated.projectId,
        },
        actorPrincipalId: actor.actorId,
      });
      return updated;
    });
  }

  async cancelMachine(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    input: { expectedVersion: number; reason?: string },
  ): Promise<Machine> {
    return this.uow.run(async (repos) => {
      const machine = await this.loadMachine(repos, companyId, machineId);
      if (machine.status !== 'DRAFT' && machine.status !== 'RETURNED') {
        throw new MachineryTransitionError(
          machine.status === 'REGISTERED'
            ? 'a registered machine cannot be cancelled — use register deactivation; cancellation is for abandoned drafts'
            : `a ${machine.status} machine cannot be cancelled — only DRAFT or RETURNED`,
        );
      }
      await this.assertMachineCommand(
        actor,
        companyId,
        machine,
        PERM_MACHINE_MANAGE,
        OP_ASSET_UPDATE,
      );
      const now = new Date();
      const updated = await repos.machines.update(companyId, machineId, input.expectedVersion, {
        status: 'CANCELLED',
        cancelledByPrincipalId: actor.actorId,
        cancelledAt: now,
        cancelReason: input.reason ?? null,
      });
      if (updated === null) throw new MachineryVersionConflictError();
      // Cancellation revokes the active QR card — a cancelled machine must
      // never resolve through scan.
      const activeCard = await repos.qrCards.activeForMachine(companyId, machineId);
      if (activeCard !== null) {
        await repos.qrCards.update(companyId, activeCard.id, {
          status: 'REVOKED',
          revokedAt: now,
          revokeReason: 'machine cancelled',
        });
      }
      await repos.events.record({
        companyId,
        machineId,
        type: 'CANCELLED',
        actorPrincipalId: actor.actorId,
        payload: { reason: input.reason ?? null },
      });
      await repos.audit.record(
        auditEntry(actor, {
          action: 'MACHINE_CANCELLED',
          entityType: 'MACHINE',
          entityId: machineId,
          companyId,
          statusBefore: machine.status,
          statusAfter: 'CANCELLED',
        }),
      );
      return updated;
    });
  }

  /** Delivery-time revocation probe for the notification relay — mirrors the
   *  live read path; any denial (permission, operation disable, scope loss)
   *  drops the pending notification silently. */
  async canPrincipalAccessMachine(
    companyId: string,
    machineId: string,
    principalId: string,
  ): Promise<boolean> {
    try {
      return await this.uow.run(async (repos) => {
        const actor = { actorId: principalId, actorType: 'USER' as const };
        const machine = await repos.machines.findById(companyId, machineId);
        if (machine === null) return false;
        await this.assertMachineRead(actor, companyId, machine);
        return true;
      });
    } catch {
      return false;
    }
  }

  // ------------------------------------------------------------------
  // Register lifecycle — register state only, never operational status.
  // ------------------------------------------------------------------
  async setRegisterState(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    input: {
      expectedVersion: number;
      registerState: 'ACTIVE_ENTRY' | 'DEACTIVATED_ENTRY';
      reason?: string;
    },
  ): Promise<Machine> {
    return this.uow.run(async (repos) => {
      const machine = await this.loadMachine(repos, companyId, machineId);
      if (machine.status !== 'REGISTERED') {
        throw new MachineryTransitionError(
          'register lifecycle applies to REGISTERED machines only',
        );
      }
      if (machine.registerState === input.registerState) {
        throw new MachineryTransitionError(`machine is already ${input.registerState}`);
      }
      await this.assertMachineCommand(
        actor,
        companyId,
        machine,
        PERM_MACHINE_MANAGE,
        input.registerState === 'ACTIVE_ENTRY' ? OP_ASSET_ACTIVATE : OP_ASSET_DEACTIVATE,
      );
      const updated = await repos.machines.update(companyId, machineId, input.expectedVersion, {
        registerState: input.registerState,
      });
      if (updated === null) throw new MachineryVersionConflictError();
      await repos.events.record({
        companyId,
        machineId,
        type: 'REGISTER_STATE_CHANGED',
        actorPrincipalId: actor.actorId,
        payload: {
          from: machine.registerState,
          to: input.registerState,
          reason: input.reason ?? null,
        },
      });
      await repos.audit.record(
        auditEntry(actor, {
          action: 'MACHINE_REGISTER_STATE_CHANGED',
          entityType: 'MACHINE',
          entityId: machineId,
          companyId,
          statusBefore: machine.registerState ?? 'ACTIVE_ENTRY',
          statusAfter: input.registerState,
        }),
      );
      return updated;
    });
  }

  // ------------------------------------------------------------------
  // QR — opaque scan identifier, never an access credential.
  // ------------------------------------------------------------------
  async issueQr(
    actor: ActorContext,
    companyId: string,
    machineId: string,
  ): Promise<{ cardId: string; qrValue: string }> {
    return this.uow.run(async (repos) => {
      const machine = await this.loadMachine(repos, companyId, machineId);
      if (machine.status !== 'REGISTERED') {
        throw new MachineryTransitionError('QR cards are issued for REGISTERED machines only');
      }
      await this.assertMachineCommand(
        actor,
        companyId,
        machine,
        PERM_MACHINE_MANAGE,
        OP_QR_GENERATE,
      );
      const existing = await repos.qrCards.activeForMachine(companyId, machineId);
      if (existing !== null) return { cardId: existing.id, qrValue: existing.qrValue };
      const qrValue = `mq_${randomBytes(24).toString('base64url')}`;
      const card = await repos.qrCards.create({
        companyId,
        machineId,
        qrValue,
        issuedByPrincipalId: actor.actorId,
      });
      await repos.events.record({
        companyId,
        machineId,
        type: 'QR_ISSUED',
        actorPrincipalId: actor.actorId,
        payload: { cardId: card.id },
      });
      return { cardId: card.id, qrValue: card.qrValue };
    });
  }

  async reissueQr(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    input: { reason?: string },
  ): Promise<{ cardId: string; qrValue: string }> {
    return this.uow.run(async (repos) => {
      const machine = await this.loadMachine(repos, companyId, machineId);
      if (machine.status !== 'REGISTERED') {
        throw new MachineryTransitionError('QR cards are reissued for REGISTERED machines only');
      }
      await this.assertMachineCommand(
        actor,
        companyId,
        machine,
        PERM_MACHINE_MANAGE,
        OP_QR_REISSUE,
      );
      const now = new Date();
      const existing = await repos.qrCards.activeForMachine(companyId, machineId);
      // Revoke BEFORE inserting — the partial unique index admits exactly one
      // ACTIVE card per machine and is enforced row-by-row inside the tx.
      if (existing !== null) {
        await repos.qrCards.update(companyId, existing.id, {
          status: 'REVOKED',
          revokedAt: now,
          revokeReason: input.reason ?? 'reissued',
        });
      }
      const qrValue = `mq_${randomBytes(24).toString('base64url')}`;
      const card = await repos.qrCards.create({
        companyId,
        machineId,
        qrValue,
        issuedByPrincipalId: actor.actorId,
      });
      if (existing !== null) {
        await repos.qrCards.update(companyId, existing.id, {
          replacedByCardId: card.id,
        });
      }
      await repos.events.record({
        companyId,
        machineId,
        type: 'QR_REISSUED',
        actorPrincipalId: actor.actorId,
        payload: { cardId: card.id },
      });
      return { cardId: card.id, qrValue: card.qrValue };
    });
  }

  async revokeQr(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    input: { reason: string },
  ): Promise<void> {
    return this.uow.run(async (repos) => {
      const machine = await this.loadMachine(repos, companyId, machineId);
      await this.assertMachineCommand(
        actor,
        companyId,
        machine,
        PERM_MACHINE_MANAGE,
        OP_QR_REISSUE,
      );
      const card = await repos.qrCards.activeForMachine(companyId, machineId);
      if (card === null) throw new MachineryEntityNotFoundError('MACHINE_QR_CARD');
      await repos.qrCards.update(companyId, card.id, {
        status: 'REVOKED',
        revokedAt: new Date(),
        revokeReason: input.reason,
      });
      await repos.events.record({
        companyId,
        machineId,
        type: 'QR_REVOKED',
        actorPrincipalId: actor.actorId,
        payload: { cardId: card.id },
      });
    });
  }

  /** Scan lookup — POST body carries the raw value (never a URL path, which
   *  would leak into request logs). Possession of the value grants NOTHING:
   *  the caller must be authenticated and authorized at the backing scope. */
  async scanQr(
    actor: ActorContext,
    companyId: string,
    input: { qrValue: string },
  ): Promise<Record<string, unknown>> {
    return this.uow.run(async (repos) => {
      await this.authorizer.assertAnyScopePermission(actor.actorId, PERM_MACHINE_READ, companyId);
      const card = await repos.qrCards.findByValue(companyId, input.qrValue);
      if (card?.status !== 'ACTIVE') throw new MachineryEntityNotFoundError('MACHINE_QR_CARD');
      const machine = await this.loadMachine(repos, companyId, card.machineId);
      await this.authorizer.assertPermission(
        actor.actorId,
        PERM_MACHINE_READ,
        siteTarget(companyId, machine.siteId),
      );
      await this.enforceOperation(actor, companyId, machine, OP_QR_SCAN, PERM_MACHINE_READ);
      const sensitive =
        (await this.sensitiveAccessMap(actor, companyId, [machine])).get(machine.id) ??
        noneSensitive();
      // Scan exposes machine identity/registration — never financial terms.
      const serialized = this.serializeMachine(machine, {
        ownership: sensitive.ownership,
        purchase: false,
        rentalCost: false,
      });
      return {
        ...serialized,
        qrCardId: card.id,
        qrIssuedAt: card.issuedAt,
      };
    });
  }

  async getPrintData(
    actor: ActorContext,
    companyId: string,
    machineId: string,
  ): Promise<Record<string, unknown>> {
    return this.uow.run(async (repos) => {
      const machine = await this.loadMachine(repos, companyId, machineId);
      if (machine.status !== 'REGISTERED') {
        throw new MachineryTransitionError('QR printing applies to REGISTERED machines');
      }
      await this.authorizer.assertPermission(
        actor.actorId,
        PERM_MACHINE_READ,
        siteTarget(companyId, machine.siteId),
      );
      await this.enforceOperation(actor, companyId, machine, OP_QR_PRINT, PERM_MACHINE_READ);
      const card = await repos.qrCards.activeForMachine(companyId, machineId);
      if (card === null) throw new MachineryEntityNotFoundError('MACHINE_QR_CARD');
      return {
        machineId,
        code: machine.code,
        name: machine.name,
        qrValue: card.qrValue,
        issuedAt: card.issuedAt,
      };
    });
  }

  // ------------------------------------------------------------------
  // History / submissions
  // ------------------------------------------------------------------
  async listSubmissions(actor: ActorContext, companyId: string, machineId: string) {
    return this.uow.run(async (repos) => {
      const machine = await this.loadMachine(repos, companyId, machineId);
      await this.authorizer.assertPermission(
        actor.actorId,
        PERM_MACHINE_READ,
        siteTarget(companyId, machine.siteId),
      );
      await this.enforceOperation(
        actor,
        companyId,
        machine,
        OP_ASSET_HISTORY_VIEW,
        PERM_MACHINE_READ,
      );
      const submissions = await repos.submissions.listForMachine(companyId, machineId);
      // Frozen submissions carry financial values — apply the same sensitive
      // stripping as the live machine.
      const sensitive =
        (await this.sensitiveAccessMap(actor, companyId, [machine])).get(machine.id) ??
        noneSensitive();
      return submissions.map((s) => ({
        id: s.id,
        revision: s.revision,
        outcome: s.outcome,
        submittedByPrincipalId: s.submittedByPrincipalId,
        submittedAt: s.submittedAt,
        decidedByPrincipalId: s.decidedByPrincipalId,
        decidedAt: s.decidedAt,
        decisionReason: s.decisionReason,
        snapshot:
          sensitive.ownership && sensitive.purchase
            ? s.snapshot
            : stripSensitiveFromSnapshot(s.snapshot as Record<string, unknown>, sensitive),
        categoryDescriptorSnapshot: s.categoryDescriptorSnapshot,
        reviewPolicySnapshot: s.reviewPolicySnapshot,
        photosSnapshot: s.photosSnapshot,
        documentsSnapshot: sensitive.ownership
          ? s.documentsSnapshot
          : stripDocumentRefs(s.documentsSnapshot),
      }));
    });
  }

  async listEvents(actor: ActorContext, companyId: string, machineId: string, limit: number) {
    return this.uow.run(async (repos) => {
      const machine = await this.loadMachine(repos, companyId, machineId);
      await this.authorizer.assertPermission(
        actor.actorId,
        PERM_MACHINE_READ,
        siteTarget(companyId, machine.siteId),
      );
      await this.enforceOperation(
        actor,
        companyId,
        machine,
        OP_ASSET_HISTORY_VIEW,
        PERM_MACHINE_READ,
      );
      return repos.events.listForMachine(companyId, machineId, Math.min(limit, 200));
    });
  }
}

function noneSensitive(): { ownership: boolean; purchase: boolean; rentalCost: boolean } {
  return { ownership: false, purchase: false, rentalCost: false };
}

const OWNERSHIP_SNAPSHOT_KEYS = [
  'purchaseDate',
  'supplierId',
  'invoiceNumber',
  'assetAccountingRef',
  'warrantyStart',
  'warrantyEnd',
  'serviceContact',
  'rentalVendorId',
  'agreementReference',
  'agreementStart',
  'agreementEnd',
  'billingBasis',
  'minimumBillingQuantity',
  'minimumBillingUnit',
  'overtimeTerms',
  'includedOperatingLimits',
  'providingVendorId',
  'providingContractorId',
  'authorizationReference',
  'availabilityStart',
  'availabilityEnd',
  'vendorEquipmentRef',
  'provenanceExplanation',
  'fuelResponsibility',
  'operatorResponsibility',
  'maintenanceResponsibility',
  'transportResponsibility',
];

function stripSensitiveFromSnapshot(
  snapshot: Record<string, unknown>,
  sensitive: { ownership: boolean; purchase: boolean; rentalCost: boolean },
): Record<string, unknown> {
  const drop = new Set<string>();
  if (!sensitive.ownership) for (const k of OWNERSHIP_SNAPSHOT_KEYS) drop.add(k);
  if (!sensitive.purchase) {
    drop.add('purchaseAmount');
    drop.add('purchaseCurrency');
  }
  if (!sensitive.rentalCost) {
    drop.add('rateAmount');
    drop.add('rateCurrency');
    drop.add('mobilizationCharge');
    drop.add('demobilizationCharge');
    drop.add('depositAmount');
  }
  const out = Object.fromEntries(Object.entries(snapshot).filter(([k]) => !drop.has(k)));
  return out;
}

function stripDocumentRefs(snapshot: unknown): unknown {
  if (!Array.isArray(snapshot)) return [];
  return snapshot.map((d) => {
    const row = d as Record<string, unknown>;
    return { ...row, documentId: null, documentNumber: null, issuingAuthority: null };
  });
}
