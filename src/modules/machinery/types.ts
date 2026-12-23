import type {
  Machine,
  MachineDocument,
  MachinePhoto,
  MachineQrCard,
  MachineSubmission,
  MachineryCategory,
  MachineryCategoryVersion,
  MachineryDocumentType,
  MachineryProvider,
  Prisma,
} from '@prisma/client';
import type { ActorContext, AuditRecord } from '../organization/types.js';
import type { ScopeTarget } from '../access-control/service.js';

export type Tx = Prisma.TransactionClient;

export type {
  Machine,
  MachineDocument,
  MachinePhoto,
  MachineQrCard,
  MachineSubmission,
  MachineryCategory,
  MachineryCategoryVersion,
  MachineryDocumentType,
  MachineryProvider,
};

// ---------------------------------------------------------------------------
// Operation keys (catalogue) used by this module.
// ---------------------------------------------------------------------------
export const OP_ASSET_VIEW = 'MACHINERY_ASSET_VIEW';
export const OP_ASSET_REGISTER = 'MACHINERY_ASSET_REGISTER';
export const OP_ASSET_UPDATE = 'MACHINERY_ASSET_UPDATE';
export const OP_ASSET_ACTIVATE = 'MACHINERY_ASSET_ACTIVATE';
export const OP_ASSET_DEACTIVATE = 'MACHINERY_ASSET_DEACTIVATE';
export const OP_ASSET_PHOTO_MANAGE = 'MACHINERY_ASSET_PHOTO_MANAGE';
export const OP_ASSET_CONDITION_RECORD = 'MACHINERY_ASSET_CONDITION_RECORD';
export const OP_ASSET_HISTORY_VIEW = 'MACHINERY_ASSET_HISTORY_VIEW';
export const OP_QR_GENERATE = 'MACHINERY_QR_GENERATE';
export const OP_QR_PRINT = 'MACHINERY_QR_PRINT';
export const OP_QR_SCAN = 'MACHINERY_QR_SCAN';
export const OP_QR_REISSUE = 'MACHINERY_QR_REISSUE';
export const OP_QR_REVOKE = 'MACHINERY_QR_REVOKE';
export const OP_OWNERSHIP_VIEW = 'MACHINERY_OWNERSHIP_VIEW';
export const OP_OWNERSHIP_UPDATE = 'MACHINERY_OWNERSHIP_UPDATE';
export const OP_PURCHASE_VIEW = 'MACHINERY_PURCHASE_DETAILS_VIEW';
export const OP_PURCHASE_RECORD = 'MACHINERY_PURCHASE_DETAILS_RECORD';
export const OP_RENTAL_VIEW = 'MACHINERY_RENTAL_VIEW';
export const OP_RENTAL_CREATE = 'MACHINERY_RENTAL_AGREEMENT_CREATE';
export const OP_RENTAL_COST_VIEW = 'MACHINERY_RENTAL_COST_VIEW';
export const OP_DOC_VIEW = 'MACHINERY_DOCUMENT_VIEW';
export const OP_DOC_UPLOAD = 'MACHINERY_DOCUMENT_UPLOAD';
export const OP_DOC_SUBMIT = 'MACHINERY_DOCUMENT_SUBMIT';
export const OP_DOC_VERIFY = 'MACHINERY_DOCUMENT_VERIFY';
export const OP_DOC_REJECT = 'MACHINERY_DOCUMENT_REJECT';
export const OP_CATEGORY_CONFIGURE = 'MACHINERY_CATEGORY_CONFIGURE';
export const OP_TECHNICAL_FIELDS_CONFIGURE = 'MACHINERY_TECHNICAL_FIELDS_CONFIGURE';
export const OP_REGISTRATION_REVIEW = 'MACHINERY_REGISTRATION_REVIEW';
export const OP_REGISTRATION_RETURN = 'MACHINERY_REGISTRATION_RETURN';
export const OP_REGISTRATION_ACCEPT = 'MACHINERY_REGISTRATION_ACCEPT';

// API permission keys (REST surface).
export const PERM_MACHINE_CREATE = 'MACHINERY_MACHINE_CREATE';
export const PERM_MACHINE_READ = 'MACHINERY_MACHINE_READ';
export const PERM_MACHINE_MANAGE = 'MACHINERY_MACHINE_MANAGE';
export const PERM_MACHINE_REVIEW = 'MACHINERY_MACHINE_REVIEW';
export const PERM_PROVIDER_READ = 'MACHINERY_PROVIDER_READ';
export const PERM_PROVIDER_MANAGE = 'MACHINERY_PROVIDER_MANAGE';
export const PERM_CATEGORY_CONFIGURE = 'MACHINERY_CATEGORY_CONFIGURE';

// ---------------------------------------------------------------------------
// Descriptor shapes (validated at write; frozen into submissions).
// ---------------------------------------------------------------------------
export interface CategoryApplicability {
  hasEngine?: boolean;
  hasChassis?: boolean;
  hasRegistrationPlate?: boolean;
  hasHourMeter?: boolean;
  hasOdometer?: boolean;
  hasFuelTank?: boolean;
}

export interface CategoryEvidence {
  minPhotos?: number;
  requirePrimaryPhoto?: boolean;
  requiredDocumentTypes?: string[];
}

export interface CategoryUnits {
  capacityUnits?: string[];
  powerUnits?: string[];
}

export interface CategoryDescriptor {
  fields?: unknown[];
  sections?: unknown[];
  applicability?: CategoryApplicability;
  units?: CategoryUnits;
  evidence?: CategoryEvidence;
}

/** Review policy — pinned with the category revision at submission. */
export interface CategoryReviewPolicy {
  /** false → acceptance is automatic at submit (still recorded); default true. */
  requireReview?: boolean;
  /** earliest acceptable manufacturing year when the category chooses one. */
  manufacturingYearMin?: number;
  /** latest acceptable manufacturing year (defaults to current year + 1). */
  manufacturingYearMax?: number;
  /** when true, incomplete required provenance/financial data may be justified
   *  by an explicit provenanceExplanation instead of blocking submission. */
  allowProvenanceExplanation?: boolean;
  /** maximum photographs per machine (bounded 1..100, default 25). */
  maxPhotos?: number;
  /** maximum linked documents per machine (bounded 1..200, default 50). */
  maxDocuments?: number;
}

// ---------------------------------------------------------------------------
// Machine write payloads — decimal strings for money/precision values.
// ---------------------------------------------------------------------------
export interface MachineDraftInput {
  departmentId: string;
  siteId: string;
  categoryId: string;
  ownershipType: string;
  name: string;
  subcategory?: string;
  description?: string;
  manufacturer?: string;
  model?: string;
  manufacturingYear?: number;
  serialNumber?: string;
  registrationNumber?: string;
  engineNumber?: string;
  chassisNumber?: string;
  vendorEquipmentRef?: string;
  specifications?: Record<string, unknown>;
  capacityValue?: string;
  capacityUnit?: string;
  ratedPowerValue?: string;
  ratedPowerUnit?: string;
  energyType?: string;
  tankCapacityLitres?: string;
  hasHourMeter?: boolean;
  hasOdometer?: boolean;
  initialHourMeterReading?: string;
  initialOdometerReading?: string;
  readingAt?: string;
  workArea?: string;
  zone?: string;
  storageLocation?: string;
  plannedArrivalAt?: string;
  receivedAt?: string;
  receiptSource?: string;
  receiptReference?: string;
  initialCondition?: string;
  observedDamage?: string;
  conditionRemarks?: string;
  receivedByEmployeeId?: string;
  provenanceExplanation?: string;
  owned?: {
    purchaseDate?: string;
    supplierId?: string;
    invoiceNumber?: string;
    purchaseAmount?: string;
    purchaseCurrency?: string;
    assetAccountingRef?: string;
    warrantyStart?: string;
    warrantyEnd?: string;
    serviceContact?: string;
  };
  rented?: {
    rentalVendorId?: string;
    agreementReference?: string;
    agreementStart?: string;
    agreementEnd?: string;
    rateAmount?: string;
    rateCurrency?: string;
    billingBasis?: string;
    minimumBillingQuantity?: string;
    minimumBillingUnit?: string;
    overtimeTerms?: string;
    mobilizationCharge?: string;
    demobilizationCharge?: string;
    depositAmount?: string;
    fuelResponsibility?: string;
    operatorResponsibility?: string;
    maintenanceResponsibility?: string;
    transportResponsibility?: string;
    includedOperatingLimits?: string;
  };
  provided?: {
    providingVendorId?: string;
    providingContractorId?: string;
    authorizationReference?: string;
    availabilityStart?: string;
    availabilityEnd?: string;
    fuelResponsibility?: string;
    operatorResponsibility?: string;
    maintenanceResponsibility?: string;
    transportResponsibility?: string;
  };
}

export interface MachineListFilter {
  siteId?: string | undefined;
  projectId?: string | undefined;
  departmentId?: string | undefined;
  categoryId?: string | undefined;
  ownershipType?: string | undefined;
  status?: string | undefined;
  q?: string | undefined;
  cursor?: { updatedAt: Date; id: string } | undefined;
  limit: number;
}

export interface MachinePage {
  items: Machine[];
  nextCursor: string | null;
}

// ---------------------------------------------------------------------------
// Repository contract.
// ---------------------------------------------------------------------------
export interface MachineryRepos {
  /** The underlying transaction client — exposed for cross-module hooks that
   *  must commit atomically with the machinery write (e.g. the machine-health
   *  initial-receipt trigger). Read-only passthrough; domain logic still goes
   *  through the repo methods. */
  readonly tx: Tx;
  providers: {
    findById(companyId: string, id: string): Promise<MachineryProvider | null>;
    findByCode(companyId: string, code: string): Promise<MachineryProvider | null>;
    list(
      companyId: string,
      filter: { status?: string | undefined; role?: string | undefined; q?: string | undefined; cursor?: { id: string } | undefined; limit: number },
    ): Promise<MachineryProvider[]>;
    create(data: Prisma.MachineryProviderUncheckedCreateInput): Promise<MachineryProvider>;
    update(
      companyId: string,
      id: string,
      expectedVersion: number,
      data: Prisma.MachineryProviderUncheckedUpdateInput,
    ): Promise<MachineryProvider | null>;
  };
  categories: {
    findById(companyId: string, id: string): Promise<MachineryCategory | null>;
    findByKey(companyId: string, key: string): Promise<MachineryCategory | null>;
    list(
      companyId: string,
      filter: { status?: string | undefined; q?: string | undefined; cursor?: { id: string } | undefined; limit: number },
    ): Promise<MachineryCategory[]>;
    create(data: Prisma.MachineryCategoryUncheckedCreateInput): Promise<MachineryCategory>;
    update(
      companyId: string,
      id: string,
      expectedVersion: number,
      data: Prisma.MachineryCategoryUncheckedUpdateInput,
    ): Promise<MachineryCategory | null>;
    createVersion(
      data: Prisma.MachineryCategoryVersionUncheckedCreateInput,
    ): Promise<MachineryCategoryVersion>;
    findVersion(
      companyId: string,
      categoryId: string,
      revision: number,
    ): Promise<MachineryCategoryVersion | null>;
    listVersions(companyId: string, categoryId: string): Promise<MachineryCategoryVersion[]>;
  };
  documentTypes: {
    findById(companyId: string, id: string): Promise<MachineryDocumentType | null>;
    findByKey(companyId: string, key: string): Promise<MachineryDocumentType | null>;
    list(companyId: string, includeInactive: boolean): Promise<MachineryDocumentType[]>;
    create(data: Prisma.MachineryDocumentTypeUncheckedCreateInput): Promise<MachineryDocumentType>;
    update(
      companyId: string,
      id: string,
      expectedVersion: number,
      data: Prisma.MachineryDocumentTypeUncheckedUpdateInput,
    ): Promise<MachineryDocumentType | null>;
  };
  machines: {
    findById(companyId: string, id: string): Promise<Machine | null>;
    findByIdempotencyKey(companyId: string, key: string): Promise<Machine | null>;
    list(companyId: string, filter: MachineListFilter, deptIds?: string[]): Promise<Machine[]>;
    create(data: Prisma.MachineUncheckedCreateInput): Promise<Machine>;
    update(
      companyId: string,
      id: string,
      expectedVersion: number,
      data: Prisma.MachineUncheckedUpdateInput,
    ): Promise<Machine | null>;
    identityMatches(
      companyId: string,
      manufacturerNormalized: string,
      serialNormalized: string,
      excludeId?: string,
    ): Promise<Pick<Machine, 'id' | 'code' | 'categoryId' | 'status' | 'name'>[]>;
    lookup(
      companyId: string,
      args: { serialNormalized?: string | undefined; manufacturerNormalized?: string | undefined; model?: string | undefined; q?: string | undefined },
      limit: number,
    ): Promise<Machine[]>;
  };
  submissions: {
    create(data: Prisma.MachineSubmissionUncheckedCreateInput): Promise<MachineSubmission>;
    listForMachine(companyId: string, machineId: string): Promise<MachineSubmission[]>;
    findByRevision(
      companyId: string,
      machineId: string,
      revision: number,
    ): Promise<MachineSubmission | null>;
    decide(
      companyId: string,
      id: string,
      outcome: 'RETURNED' | 'REGISTERED',
      decidedByPrincipalId: string,
      decidedAt: Date,
      reason: string | null,
    ): Promise<void>;
  };
  events: {
    record(data: Prisma.MachineEventUncheckedCreateInput): Promise<unknown>;
    listForMachine(
      companyId: string,
      machineId: string,
      limit: number,
    ): Promise<{ id: string; type: string; actorPrincipalId: string | null; payload: unknown; createdAt: Date }[]>;
  };
  photos: {
    listForMachine(companyId: string, machineId: string): Promise<MachinePhoto[]>;
    listForMachines?(companyId: string, machineIds: string[]): Promise<MachinePhoto[]>;
    countForMachine(companyId: string, machineId: string): Promise<number>;
    findById(companyId: string, id: string): Promise<MachinePhoto | null>;
    create(data: Prisma.MachinePhotoUncheckedCreateInput): Promise<MachinePhoto>;
    delete(companyId: string, id: string): Promise<void>;
    clearPrimary(companyId: string, machineId: string): Promise<void>;
    setPrimary(companyId: string, id: string): Promise<void>;
  };
  machineDocuments: {
    listForMachine(companyId: string, machineId: string): Promise<MachineDocument[]>;
    countForMachine(companyId: string, machineId: string): Promise<number>;
    findById(companyId: string, id: string): Promise<MachineDocument | null>;
    create(data: Prisma.MachineDocumentUncheckedCreateInput): Promise<MachineDocument>;
    update(
      companyId: string,
      id: string,
      expectedVersion: number,
      data: Prisma.MachineDocumentUncheckedUpdateInput,
    ): Promise<MachineDocument | null>;
  };
  qrCards: {
    activeForMachine(companyId: string, machineId: string): Promise<MachineQrCard | null>;
    findByValue(companyId: string, qrValue: string): Promise<MachineQrCard | null>;
    create(data: Prisma.MachineQrCardUncheckedCreateInput): Promise<MachineQrCard>;
    update(
      companyId: string,
      id: string,
      data: Prisma.MachineQrCardUncheckedUpdateInput,
    ): Promise<void>;
  };
  documents: {
    findById(
      companyId: string,
      id: string,
    ): Promise<{
      id: string;
      status: string;
      contentType: string | null;
      scopeType: string;
      headOfficeId: string | null;
      projectId: string | null;
      siteId: string | null;
    } | null>;
  };
  departments: {
    findById(
      companyId: string,
      id: string,
    ): Promise<{
      id: string;
      category: string;
      status: string;
      scopeType: string;
      siteId: string | null;
      projectId: string | null;
      baseHeadOfficeId: string | null;
    } | null>;
  };
  sites: {
    findById(
      companyId: string,
      id: string,
    ): Promise<{ id: string; projectId: string; status: string } | null>;
  };
  employees: {
    findById(companyId: string, id: string): Promise<{ id: string; status: string } | null>;
    findByPrincipalId(
      companyId: string,
      principalId: string,
    ): Promise<{ id: string; status: string } | null>;
  };
  contractors: {
    findById(companyId: string, id: string): Promise<{ id: string; status: string } | null>;
  };
  access: {
    listScopePrincipalIds(
      companyId: string,
      roleKeys: string[],
      scope: { projectId?: string; siteId?: string },
    ): Promise<string[]>;
  };
  audit: { record(entry: AuditRecord): Promise<unknown> };
  outbox: {
    record(entry: {
      companyId: string;
      eventType: string;
      aggregateType: string;
      aggregateId: string;
      eventKey: string;
      recipientPrincipalIds: string[];
      summary: Record<string, string>;
      titles?: Record<string, string>;
      emails?: Record<string, { subject: string; bodyText: string; appPath?: string }>;
    }): Promise<unknown>;
  };
  sequences: {
    resolveCode(
      companyId: string,
      entityKey: 'MACHINE',
      opts: { manualOverride?: string },
    ): Promise<string>;
  };
}

export interface MachineryUnitOfWork {
  run<T>(fn: (repos: MachineryRepos) => Promise<T>): Promise<T>;
}

// ---------------------------------------------------------------------------
// Service dependency contracts.
// ---------------------------------------------------------------------------
export interface MachineryAuthorizer {
  assertPermission(principalId: string, key: string, target: ScopeTarget): Promise<void>;
  hasPermission(principalId: string, key: string, target: ScopeTarget): Promise<boolean>;
  assertAnyScopePermission(principalId: string, key: string, companyId: string): Promise<void>;
}

/** Per-backing-department operation assertion — Phase-1 machinery enforcer. */
export type AssertMachineOperation = (
  actor: ActorContext,
  companyId: string,
  departmentId: string,
  operationKey: string,
) => Promise<void>;

/** Batch variant — departments among candidates where the actor effectively holds the key. */
export type BatchMachineOperationEvaluator = (
  actor: ActorContext,
  companyId: string,
  operationKey: string,
  candidateDeptIds: string[],
) => Promise<Set<string>>;
