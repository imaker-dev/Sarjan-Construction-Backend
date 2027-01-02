import type { AuditRecord } from '../organization/types.js';
import type {
  Contractor,
  ContractorType,
  LabourCard,
  LabourCardStatus,
  LabourEngagement,
  LabourEngagementSource,
  LabourEngagementStatus,
  LabourGender,
  LabourProfile,
  LabourSkillCategory,
} from '@prisma/client';

export type {
  Contractor,
  ContractorType,
  LabourCard,
  LabourCardStatus,
  LabourEngagement,
  LabourEngagementSource,
  LabourEngagementStatus,
  LabourGender,
  LabourProfile,
  LabourSkillCategory,
};

// Labour operation keys — catalogue rows are seeded by migration
// 20261225000000_labour_phase1; reuse keys seeded by earlier migrations.
export const OP_LABOUR_RECORD_CREATE = 'LABOUR_RECORD_CREATE';
export const OP_LABOUR_PROJECT_ASSIGN = 'LABOUR_PROJECT_ASSIGN';
export const OP_LABOUR_CONTRACTOR_LINK = 'LABOUR_CONTRACTOR_LINK';
export const OP_LABOUR_CARD_ISSUE = 'LABOUR_CARD_ISSUE';
export const OP_LABOUR_QR_SCAN = 'LABOUR_QR_SCAN';
export const OP_LABOUR_CONTRACTOR_MANAGE = 'LABOUR_CONTRACTOR_MANAGE';
export const OP_LABOUR_SENSITIVE_VIEW = 'LABOUR_SENSITIVE_VIEW';
export const OP_LABOUR_ATTENDANCE_MARK = 'LABOUR_ATTENDANCE_MARK';
export const OP_EMPLOYEE_DIRECTORY_VIEW = 'EMPLOYEE_DIRECTORY_VIEW';
export const OP_EMPLOYEE_PROFILE_UPDATE = 'EMPLOYEE_PROFILE_UPDATE';

// Department categories accepted as site labour placements.
export const LABOUR_DEPARTMENT_CATEGORIES = [
  'OPERATIONS',
  'CUSTOM',
  'SITE_ENGINEERING',
  'MACHINERY',
] as const;

export interface LabourPage<T> {
  items: T[];
  nextCursor: string | null;
  total?: number;
}

export interface LabourListFilter {
  siteId?: string;
  projectId?: string;
  departmentId?: string;
  status?: LabourEngagementStatus;
  source?: LabourEngagementSource;
  skillCategory?: LabourSkillCategory;
  tradeCategory?: string;
  contractorId?: string;
  contractorIds?: readonly string[];
  q?: string;
  onlyIncomplete?: boolean;
  allowedProjectIds?: readonly string[];
  allowedSiteIds?: readonly string[];
  page?: number;
  cursor?: string;
  limit: number;
}

/** Safe directory projection — never carries restricted PII. */
export interface LabourDirectoryItem {
  engagementId: string;
  employeeId: string;
  labourId: string;
  displayName: string;
  employeeStatus: string;
  engagementStatus: LabourEngagementStatus;
  source: LabourEngagementSource;
  skillCategory: LabourSkillCategory;
  skillLevel: string | null;
  tradeCategory: string | null;
  jobRole: string | null;
  siteId: string;
  projectId: string;
  departmentId: string | null;
  joiningDate: Date;
  contractor: { id: string; name: string; type: ContractorType } | null;
}

export interface LabourLookupCandidate {
  employeeId: string;
  labourId: string | null;
  displayName: string;
  maskedPhone: string | null;
  employeeStatus: string;
  currentSiteIds: string[];
  activeEngagementCount: number;
}

export interface AttachedDocumentRecord {
  id: string;
  documentId: string;
  documentType: string;
  title: string;
  documentNumber: string | null;
  expiryDate: Date | null;
  verificationStatus?: string;
  rejectionReason?: string | null;
  version?: number;
  createdAt: Date;
}

export interface CreateContractorRecord {
  companyId: string;
  code: string;
  name: string;
  type: ContractorType;
  parentContractorId?: string;
  workOrderRef?: string;
  contactName?: string;
  contactPhone?: string;
  contactEmail?: string;
  address?: string;
  city?: string;
  state?: string;
  pincode?: string;
  gstNumber?: string;
  panNumber?: string;
  tradeCategories?: string[];
  projectId?: string;
  siteIds?: string[];
  contractStartDate?: Date;
  contractEndDate?: Date;
  contractValue?: string | number;
  approvedHeadcount?: number;
  labourLicenceNo?: string;
  labourLicenceValidUntil?: Date;
  pfCode?: string;
  esicCode?: string;
  wcPolicyNo?: string;
  wcPolicyValidUntil?: Date;
  bankAccountName?: string;
  bankAccountNo?: string;
  bankIfscCode?: string;
  bankName?: string;
  paymentTermsDays?: number;
}

export interface LabourRepos {
  projects?: {
    findById(companyId: string, projectId: string): Promise<{ id: string } | null>;
  };
  sites: {
    findById(
      companyId: string,
      siteId: string,
    ): Promise<{
      id: string;
      projectId: string;
      code: string;
      name: string;
      status: string;
    } | null>;
    findByIds?: (
      companyId: string,
      siteIds: readonly string[],
    ) => Promise<Map<string, { id: string; code: string; name: string; timezone?: string | null }>>;
  };
  departments: {
    findById(
      companyId: string,
      departmentId: string,
    ): Promise<{
      id: string;
      scopeType: string;
      siteId: string | null;
      category: string;
      status: string;
      name: string;
    } | null>;
  };
  employees: {
    findByPrincipal(companyId: string, principalId: string): Promise<{ id: string } | null>;
    existsActive(companyId: string, employeeId: string): Promise<boolean>;
    findById(
      companyId: string,
      employeeId: string,
    ): Promise<{
      id: string;
      employeeCode: string;
      displayName: string;
      status: string;
      tradeCategory: string | null;
      designation: string | null;
      joiningDate: Date | null;
      contactPhone: string | null;
      contactEmail: string | null;
      emergencyContactName: string | null;
      emergencyContactPhone: string | null;
      version: number;
    } | null>;
    create(data: Record<string, unknown>): Promise<{ id: string; employeeCode: string }>;
    updateIfVersion(
      companyId: string,
      employeeId: string,
      expectedVersion: number,
      data: Record<string, unknown>,
    ): Promise<boolean>;
    searchLookup(
      companyId: string,
      probe: { displayName?: string; contactPhone?: string },
      limit: number,
    ): Promise<
      {
        id: string;
        employeeCode: string;
        displayName: string;
        contactPhone: string | null;
        status: string;
      }[]
    >;
    listActiveScopeIds(
      companyId: string,
      employeeId: string,
    ): Promise<{ projectIds: string[]; siteIds: string[]; companyWide?: boolean }>;
    /** Batched variant of listActiveScopeIds — one query for many employees,
     * used by the returning-worker lookup to stay bounded in candidate count. */
    listActiveScopeIdsForEmployees(
      companyId: string,
      employeeIds: readonly string[],
    ): Promise<Map<string, { projectIds: string[]; siteIds: string[] }>>;
    findPhotoDocumentId(companyId: string, employeeId: string): Promise<string | null>;
    findPhotoDocumentIds?: (
      companyId: string,
      employeeIds: readonly string[],
    ) => Promise<Map<string, string>>;
    findSummaryByIds?: (
      companyId: string,
      employeeIds: readonly string[],
    ) => Promise<
      Map<
        string,
        {
          id: string;
          employeeCode: string;
          displayName: string;
          status: string;
          tradeCategory: string | null;
          designation: string | null;
          contactPhone: string | null;
          emergencyContactName: string | null;
          emergencyContactPhone: string | null;
        }
      >
    >;
    findDocumentTypesByEmployeeIds?: (
      companyId: string,
      employeeIds: readonly string[],
    ) => Promise<Map<string, Set<string>>>;
    attachPhotoDocument?: (
      companyId: string,
      employeeId: string,
      documentId: string,
      title: string,
    ) => Promise<{ id: string }>;
    attachDocument?: (
      companyId: string,
      employeeId: string,
      data: {
        documentId: string;
        documentType: string;
        title: string;
        documentNumber?: string;
        expiryDate?: Date;
      },
    ) => Promise<AttachedDocumentRecord>;
    listDocuments?: (companyId: string, employeeId: string) => Promise<AttachedDocumentRecord[]>;
    findDocumentById?: (
      companyId: string,
      employeeId: string,
      docRowId: string,
    ) => Promise<AttachedDocumentRecord | null>;
  };
  access: {
    hasRoleAssignment(
      companyId: string,
      principalId: string,
      roleKeys: readonly string[],
      at: Date,
    ): Promise<boolean>;
    listAssignedProjectIds(
      companyId: string,
      principalId: string,
      roleKeys: readonly string[],
      at: Date,
    ): Promise<string[]>;
    listAssignedSiteIds?: (
      companyId: string,
      principalId: string,
      at: Date,
    ) => Promise<string[]>;
    findSiteEngineerPrincipalIds?: (
      companyId: string,
      siteIds: readonly string[],
      at: Date,
    ) => Promise<string[]>;
    /** SITE-scoped PI assignment wins over PROJECT-scoped; resolves principal
     * to the same-company Employee id. Returns null when no PI is assigned. */
    findSitePiEmployeeId(
      companyId: string,
      projectId: string,
      siteId: string,
      at: Date,
    ): Promise<string | null>;
  };
  contractors: {
    findById(companyId: string, id: string): Promise<Contractor | null>;
    findByIds?: (
      companyId: string,
      ids: readonly string[],
    ) => Promise<Map<string, { id: string; name: string; type: string }>>;
    create(data: CreateContractorRecord): Promise<Contractor>;
    list(
      companyId: string,
      filter: {
        status?: string;
        type?: ContractorType;
        siteId?: string;
        projectId?: string;
        tradeCategory?: string;
        city?: string;
        state?: string;
        q?: string;
        onlyIncomplete?: boolean;
        page?: number;
        cursor?: string;
        limit: number;
      },
    ): Promise<LabourPage<Contractor>>;
    updateIfVersion(
      companyId: string,
      id: string,
      expectedVersion: number,
      data: Record<string, unknown>,
    ): Promise<Contractor | null>;
    attachDocument?: (
      companyId: string,
      contractorId: string,
      data: {
        documentId: string;
        documentType: string;
        title: string;
        documentNumber?: string;
        expiryDate?: Date;
      },
    ) => Promise<AttachedDocumentRecord>;
    listDocuments?: (companyId: string, contractorId: string) => Promise<AttachedDocumentRecord[]>;
    findDocumentById?: (
      companyId: string,
      contractorId: string,
      docRowId: string,
    ) => Promise<AttachedDocumentRecord | null>;
    verifyDocument?: (
      companyId: string,
      contractorId: string,
      docRowId: string,
      expectedVersion: number | undefined,
      data: {
        verificationStatus: 'VERIFIED' | 'REJECTED';
        verifiedByPrincipalId: string;
        verifiedAt: Date;
        rejectionReason: string | null;
      },
    ) => Promise<AttachedDocumentRecord | null>;
  };
  engagements: {
    create(data: Record<string, unknown>): Promise<LabourEngagement>;
    findById(companyId: string, id: string): Promise<LabourEngagement | null>;
    /** Idempotent replay lookup — unique on (company, principal, key). */
    findByIdempotencyKey(
      companyId: string,
      createdByPrincipalId: string,
      key: string,
    ): Promise<LabourEngagement | null>;
    findActiveForSite(
      companyId: string,
      employeeId: string,
      siteId: string,
    ): Promise<LabourEngagement | null>;
    listForEmployee(
      companyId: string,
      employeeId: string,
      filter: { cursor?: string; limit: number },
    ): Promise<LabourPage<LabourEngagement>>;
    countActiveForEmployee(companyId: string, employeeId: string): Promise<number>;
    /** Batched active-engagement counts keyed by employee id (absent keys mean
     * zero) — keeps the returning-worker lookup bounded in candidate count. */
    countActiveForEmployees(
      companyId: string,
      employeeIds: readonly string[],
    ): Promise<Map<string, number>>;
    /** Targeted current-engagement resolution: the latest ACTIVE engagement
     * (deterministic ordering), falling back to the latest engagement of any
     * status for ended workers. Replaces the old "fetch 50 history rows and
     * pick one" pattern on scan/detail/patch/card paths. Workers with no
     * engagement at all resolve to null (fail-closed). */
    findCurrentForEmployee(companyId: string, employeeId: string): Promise<LabourEngagement | null>;
    updateIfVersion(
      companyId: string,
      id: string,
      expectedVersion: number,
      data: Record<string, unknown>,
    ): Promise<LabourEngagement | null>;
    list(companyId: string, filter: LabourListFilter): Promise<LabourPage<LabourEngagement>>;
    summarize?: (
      companyId: string,
      filter: LabourListFilter,
    ) => Promise<{
      totalLabour: number;
      activeLabour: number;
      endedLabour: number;
      activeRows: Array<{ employeeId: string; siteId: string }>;
    }>;
    findActiveByContractors?: (
      companyId: string,
      contractorIds: readonly string[],
    ) => Promise<Array<{ contractorId: string; employeeId: string; siteId: string }>>;
  };
  memberships: {
    hasActive(companyId: string, employeeId: string, departmentId: string): Promise<boolean>;
    hasAnyActivePrimary(companyId: string, employeeId: string): Promise<boolean>;
    create(data: {
      companyId: string;
      employeeId: string;
      departmentId: string;
      isPrimary: boolean;
      startedAt: Date;
    }): Promise<{ id: string }>;
    /** Ends every ACTIVE membership the employee holds in departments of the
     * given site. Returns the ended row ids for audit. */
    endActiveAtSite(
      companyId: string,
      employeeId: string,
      siteId: string,
      endReason: string,
      endNote: string,
    ): Promise<string[]>;
    /** Ends the ACTIVE membership in one department (engagement transfer). */
    endActiveInDept(
      companyId: string,
      employeeId: string,
      departmentId: string,
      endReason: string,
      endNote: string,
    ): Promise<string | null>;
  };
  workforceExits: {
    /** True when a permanent exit marker already covers this site (site marker
     * or the project marker that contains it). */
    coversSite(
      companyId: string,
      employeeId: string,
      siteId: string,
      projectId: string,
    ): Promise<boolean>;
    create(data: {
      companyId: string;
      employeeId: string;
      siteId: string;
      exitedByPrincipalId: string;
      note?: string;
    }): Promise<{ id: string }>;
  };
  companies: {
    findById(
      companyId: string,
    ): Promise<{ id: string; name: string; code: string; logoDocumentId?: string | null } | null>;
  };
  cards: {
    findActiveForEmployee(companyId: string, employeeId: string): Promise<LabourCard | null>;
    /** Batched active-card lookup for the returning-worker lookup path. */
    findActiveForEmployees(
      companyId: string,
      employeeIds: readonly string[],
    ): Promise<LabourCard[]>;
    /** Most recent card of any status — used to keep the Labour ID serial
     * stable across revoke + re-issue on re-onboarding. */
    findLatestForEmployee(companyId: string, employeeId: string): Promise<LabourCard | null>;
    findByQrValue(qrValue: string): Promise<LabourCard | null>;
    create(data: {
      companyId: string;
      employeeId: string;
      cardSerialNo: string;
      qrValue: string;
      issuedByPrincipalId: string;
    }): Promise<LabourCard>;
    updateIfVersion(
      companyId: string,
      id: string,
      expectedVersion: number,
      data: Record<string, unknown>,
    ): Promise<LabourCard | null>;
  };
  cardCounter: {
    /** Atomic per-company serial allocation — returns the next value. */
    allocate(companyId: string): Promise<bigint>;
  };
  profiles: {
    findForEmployee(companyId: string, employeeId: string): Promise<LabourProfile | null>;
    upsert(
      companyId: string,
      employeeId: string,
      data: Record<string, unknown>,
    ): Promise<LabourProfile>;
  };
  attendance?: {
    findSessionsByEmployeesAndDates(
      companyId: string,
      employeeIds: readonly string[],
      businessDates: readonly string[],
    ): Promise<
      Array<{
        employeeId: string;
        siteId: string | null;
        businessDate: string;
        status: string;
        punchInAt: Date;
        punchOutAt: Date | null;
      }>
    >;
  };
  audit: {
    record(entry: AuditRecord): Promise<unknown>;
  };
  sequences?: {
    resolveCode(
      companyId: string,
      entityKey: 'CONTRACTOR' | 'SUBCONTRACTOR' | 'LABOUR',
      providedCode?: string,
    ): Promise<string>;
  };
  outbox?: {
    record(entry: {
      companyId: string;
      eventType: string;
      aggregateType: string;
      aggregateId: string;
      eventKey: string;
      recipientPrincipalIds: string[];
      summary: Record<string, string>;
    }): Promise<void>;
  };
}

export interface LabourUnitOfWork {
  /** Write path — interactive transaction. Every business mutation plus its
   * required audit/outbox rows shares one transaction. */
  run<T>(fn: (repos: LabourRepos) => Promise<T>): Promise<T>;
  /** Pure-read path — executes the callback directly against the client
   * without opening an interactive transaction, so reads never pin a pool
   * connection across BEGIN/COMMIT. Must not be used for writes: callers
   * needing audit/outbox atomicity use run(). */
  read<T>(fn: (repos: LabourRepos) => Promise<T>): Promise<T>;
}
