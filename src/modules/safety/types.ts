import type { AuditRecord } from '../organization/types.js';
import type { OutboxEmitInput } from '../notification/types.js';
import type {
  SafetyCapaStatus,
  SafetyCorrectiveAction,
  SafetyHazard,
  SafetyHazardStatus,
  SafetyIncident,
  SafetyIncidentStatus,
  SafetyIncidentType,
  SafetyInspection,
  SafetyInspectionItem,
  SafetyInspectionItemResult,
  SafetyInspectionStatus,
  SafetySeverity,
} from '@prisma/client';

export type {
  SafetyCapaStatus,
  SafetyCorrectiveAction,
  SafetyHazard,
  SafetyHazardStatus,
  SafetyIncident,
  SafetyIncidentStatus,
  SafetyIncidentType,
  SafetyInspection,
  SafetyInspectionItem,
  SafetyInspectionItemResult,
  SafetyInspectionStatus,
  SafetySeverity,
};

// Phase 2A Operation Keys
export const OP_SAFETY_HAZARD_REPORT = 'SAFETY_HAZARD_REPORT';
export const OP_SAFETY_HAZARD_VIEW = 'SAFETY_HAZARD_VIEW';
export const OP_SAFETY_HAZARD_REVIEW = 'SAFETY_HAZARD_REVIEW';
export const OP_SAFETY_HAZARD_RESPOND = 'SAFETY_HAZARD_RESPOND';
export const OP_SAFETY_HAZARD_CLOSE = 'SAFETY_HAZARD_CLOSE';
export const OP_SAFETY_HAZARD_REOPEN = 'SAFETY_HAZARD_REOPEN';
export const OP_SAFETY_INCIDENT_REPORT = 'SAFETY_INCIDENT_REPORT';
export const OP_SAFETY_NEAR_MISS_REPORT = 'SAFETY_NEAR_MISS_REPORT';
export const OP_SAFETY_INCIDENT_INVESTIGATE = 'SAFETY_INCIDENT_INVESTIGATE';
export const OP_SAFETY_INCIDENT_REVIEW = 'SAFETY_INCIDENT_REVIEW';
export const OP_SAFETY_INCIDENT_CLOSE = 'SAFETY_INCIDENT_CLOSE';
export const OP_SAFETY_INSPECTION_CREATE = 'SAFETY_INSPECTION_CREATE';
export const OP_SAFETY_INSPECTION_CONDUCT = 'SAFETY_INSPECTION_CONDUCT';
export const OP_SAFETY_INSPECTION_SUBMIT = 'SAFETY_INSPECTION_SUBMIT';
export const OP_SAFETY_INSPECTION_REVIEW = 'SAFETY_INSPECTION_REVIEW';
export const OP_SAFETY_INSPECTION_CLOSE = 'SAFETY_INSPECTION_CLOSE';
export const OP_SAFETY_INSPECTION_VIEW = 'SAFETY_INSPECTION_VIEW';
export const OP_SAFETY_CAPA_CREATE = 'SAFETY_ACTION_CREATE';
export const OP_SAFETY_CAPA_ASSIGN = 'SAFETY_ACTION_ASSIGN';
export const OP_SAFETY_CAPA_UPDATE = 'SAFETY_ACTION_UPDATE';
export const OP_SAFETY_CAPA_VERIFY = 'SAFETY_ACTION_VERIFY';
export const OP_SAFETY_CAPA_CLOSE = 'SAFETY_ACTION_CLOSE';
export const OP_SAFETY_CAPA_ESCALATE = 'SAFETY_ACTION_ESCALATE';
export const OP_PROJECT_SAFETY_REPORT_VIEW = 'PROJECT_SAFETY_REPORT_VIEW';
export const OP_SAFETY_REPORT_VIEW = 'SAFETY_REPORT_VIEW';

export interface SafetyPage<T> {
  items: T[];
  nextCursor: string | null;
}

export interface SafetyListFilter {
  siteId?: string;
  projectId?: string;
  status?: string;
  severity?: SafetySeverity;
  type?: SafetyIncidentType;
  assignedToEmployeeId?: string;
  allowedProjectIds?: readonly string[];
  allowedSiteIds?: readonly string[];
  audienceMode?: SafetyHazardAudience;
  /** Visibility composition (hazards): when `privilegedReader` is false the
   *  repo adds the audience clause — reporter, SITE mode, member of the
   *  audience department, or explicit employee target. */
  privilegedReader?: boolean;
  visibleForPrincipalId?: string;
  visibleForEmployeeId?: string | null;
  visibleAudienceDeptIds?: readonly string[];
  cursor?: string;
  limit: number;
}

export type SafetyInspectionWithItems = SafetyInspection & {
  items: SafetyInspectionItem[];
};

export type SafetyHazardAudience = 'SITE' | 'DEPARTMENT' | 'EMPLOYEES';
export type SafetyHazardEventType =
  | 'REPORTED'
  | 'UPDATED'
  | 'REVIEWED'
  | 'CLOSED'
  | 'ACCEPTED'
  | 'ASSIGNED'
  | 'PROGRESS'
  | 'RESOLUTION_SUBMITTED'
  | 'RETURNED'
  | 'REOPENED';

export interface HazardAudienceSpec {
  mode: SafetyHazardAudience;
  departmentId?: string; // required when mode = DEPARTMENT — the TARGET dept
  employeeIds?: string[]; // required when mode = EMPLOYEES
}

export interface HazardLocationInput {
  floor?: string;
  zone?: string;
  latitude?: number;
  longitude?: number;
}

export interface SafetyHazardEvent {
  id: string;
  companyId: string;
  hazardId: string;
  type: SafetyHazardEventType;
  actorPrincipalId: string | null;
  payload: Record<string, unknown>;
  createdAt: Date;
}

export type HazardLifecycleAction =
  | 'EDIT'
  | 'ACCEPT'
  | 'ASSIGN'
  | 'PROGRESS'
  | 'SUBMIT_RESOLUTION'
  | 'VERIFY_RETURN'
  | 'VERIFY_CLOSE'
  | 'REOPEN';

export interface HazardEventActorRef {
  principalId: string | null;
  employeeId: string | null;
  employeeCode: string | null;
  displayName: string | null;
}

export interface HazardEventEmployeeRef {
  employeeId: string;
  employeeCode: string;
  displayName: string;
}

export interface HazardSummaryRef {
  id: string;
  code: string | null;
  title: string;
  status: SafetyHazardStatus;
  severity: SafetySeverity;
  siteId: string;
  projectId: string;
}

export interface EnrichedHazardEvent extends SafetyHazardEvent {
  actor: HazardEventActorRef;
  assignee: HazardEventEmployeeRef | null;
  hazard?: HazardSummaryRef | null;
}

export interface HazardLifecycleDetail {
  hazard: SafetyHazard;
  allowedActions: HazardLifecycleAction[];
  events: EnrichedHazardEvent[];
}

export interface HazardLifecycleFilter {
  siteId?: string;
  projectId?: string;
  hazardId?: string;
  eventType?: SafetyHazardEventType;
  from?: Date;
  to?: Date;
  allowedProjectIds?: readonly string[];
  allowedSiteIds?: readonly string[];
  privilegedReader?: boolean;
  visibleForPrincipalId?: string;
  visibleForEmployeeId?: string | null;
  visibleAudienceDeptIds?: readonly string[];
  cursor?: string;
  limit: number;
}

export interface CreateHazardRecord {
  companyId: string;
  projectId: string;
  siteId: string;
  title: string;
  description: string;
  location?: string;
  category?: string;
  severity: SafetySeverity;
  reportedByPrincipalId: string;
  reportedByEmployeeId?: string;
  documentIds: string[];
  idempotencyKey: string;
  audienceMode?: SafetyHazardAudience;
  audienceDepartmentId?: string;
  reportingDepartmentId?: string;
  floor?: string;
  zone?: string;
  gpsLat?: number;
  gpsLng?: number;
  observedAt?: Date;
  observedTimezone?: string;
  immediateAction?: string;
  linkedEmployeeId?: string;
  linkedLabourId?: string;
  linkedContractorId?: string;
  linkedEquipment?: string;
  workActivity?: string;
  incidentId?: string;
}

export interface CreateIncidentRecord {
  companyId: string;
  projectId: string;
  siteId: string;
  type: SafetyIncidentType;
  title: string;
  description: string;
  location?: string;
  occurredAt: Date;
  severity: SafetySeverity;
  injuredCount: number;
  reportedByPrincipalId: string;
  reportedByEmployeeId?: string;
  immediateAction?: string;
  documentIds: string[];
  idempotencyKey: string;
}

export interface CreateInspectionRecord {
  companyId: string;
  projectId: string;
  siteId: string;
  title: string;
  inspectionType: string;
  scheduledDate?: string;
  createdByPrincipalId: string;
  documentIds: string[];
  idempotencyKey: string;
  items: { lineNo: number; title: string; category?: string }[];
}

export interface CreateCapaRecord {
  companyId: string;
  projectId: string;
  siteId: string;
  hazardId?: string;
  incidentId?: string;
  inspectionId?: string;
  title: string;
  description: string;
  priority: SafetySeverity;
  dueDate?: string;
  createdByPrincipalId: string;
  assignedToEmployeeId?: string;
  assignedByPrincipalId?: string;
  assignedAt?: Date;
  documentIds: string[];
  idempotencyKey: string;
}

export interface SafetyRepos {
  sites: {
    findById(companyId: string, siteId: string): Promise<{ id: string; projectId: string } | null>;
    /** Effective IANA timezone for a site: site override, else the project
     *  timezone (required on Project). Null when the site does not exist. */
    findTimezone(companyId: string, siteId: string, projectId: string): Promise<string | null>;
  };
  employees: {
    findByPrincipal(companyId: string, principalId: string): Promise<{ id: string } | null>;
    existsActive(companyId: string, employeeId: string): Promise<boolean>;
    listActiveScopeIds(
      companyId: string,
      employeeId: string,
    ): Promise<{ projectIds: string[]; siteIds: string[] }>;
    /** Which of the given employees are ACTIVE and bound to the site via an
     *  active site-scoped department membership or LabourEngagement. */
    filterSiteBoundIds(
      companyId: string,
      siteId: string,
      employeeIds: string[],
    ): Promise<Set<string>>;
    /** Notification recipients for a SITE-audience hazard: ACTIVE employees
     *  bound to the site (site-scoped dept membership or ACTIVE
     *  LabourEngagement) or bound via a project-scoped dept membership.
     *  Employees without a linked principal (account-less labourers) are
     *  never returned — they can never receive inbox/WS/email delivery. */
    listBoundPrincipalIds(companyId: string, siteId: string, projectId: string): Promise<string[]>;
    /** Principal ids of the department's current ACTIVE members. */
    listMemberPrincipalIds(companyId: string, departmentId: string): Promise<string[]>;
    /** employeeId → principalId for ACTIVE employees with a linked account. */
    principalIdsFor(companyId: string, employeeIds: string[]): Promise<Map<string, string>>;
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
    /** Distinct ACTIVE principals holding any of roleKeys via assignments at
     *  SITE(siteId) and/or PROJECT(projectId) scope — used to resolve Safety
     *  reviewers and PI/PD oversight for notification fanout. */
    listScopePrincipalIds(
      companyId: string,
      roleKeys: readonly string[],
      scope: { siteId?: string; projectId?: string; companyWide?: boolean },
    ): Promise<string[]>;
  };
  hazards: {
    create(data: CreateHazardRecord): Promise<SafetyHazard>;
    findByIdempotencyKey?(
      companyId: string,
      reportedByPrincipalId: string,
      idempotencyKey: string,
    ): Promise<SafetyHazard | null>;
    findById(companyId: string, id: string): Promise<SafetyHazard | null>;
    list(companyId: string, filter: SafetyListFilter): Promise<SafetyPage<SafetyHazard>>;
    updateIfVersion(
      companyId: string,
      id: string,
      expectedVersion: number,
      data: Record<string, unknown>,
    ): Promise<SafetyHazard | null>;
    /** Guarded lifecycle transition: single UPDATE ... WHERE id + company +
     *  version + status IN (from) + extraWhere. Returns the fresh row, or null
     *  when the guard matched nothing (stale version OR wrong state). */
    transitionIfVersion(
      companyId: string,
      id: string,
      expectedVersion: number,
      from: readonly SafetyHazardStatus[],
      data: Record<string, unknown>,
      extraWhere?: Record<string, unknown>,
    ): Promise<SafetyHazard | null>;
  };
  hazardTargets: {
    /** Replace the EMPLOYEES-audience target set (empty array clears). */
    replaceForHazard(companyId: string, hazardId: string, employeeIds: string[]): Promise<void>;
    employeeIdsFor(companyId: string, hazardId: string): Promise<string[]>;
    /** True when the given employee is a target of any of these hazards — used
     *  by the visibility predicate. */
    employeeIsTarget(
      companyId: string,
      employeeId: string,
      hazardIds: string[],
    ): Promise<Set<string>>;
  };
  hazardEvents: {
    create(data: {
      companyId: string;
      hazardId: string;
      type: SafetyHazardEventType;
      actorPrincipalId: string | null;
      payload: Record<string, unknown>;
    }): Promise<SafetyHazardEvent>;
    list(companyId: string, hazardId: string): Promise<EnrichedHazardEvent[]>;
    listAll?(
      companyId: string,
      filter: HazardLifecycleFilter,
    ): Promise<SafetyPage<EnrichedHazardEvent>>;
  };
  departments: {
    /** Same-company dept row (status + site for boundary validation). */
    findById(
      companyId: string,
      id: string,
    ): Promise<{
      id: string;
      status: string;
      siteId: string | null;
      projectId: string | null;
    } | null>;
    /** Active departments the employee currently belongs to (live membership). */
    listMemberDepartmentIds(companyId: string, employeeId: string): Promise<string[]>;
  };
  documents: {
    /** Subset of ids that exist, are AVAILABLE, and whose scope covers the
     *  given site (site-scoped, project-scoped, or company-scoped). */
    filterUsable(
      companyId: string,
      siteId: string,
      projectId: string,
      ids: string[],
    ): Promise<Set<string>>;
  };
  contractors: {
    filterActive(companyId: string, ids: string[]): Promise<Set<string>>;
  };
  labour: {
    /** Employee ids with an ACTIVE LabourEngagement at this site. */
    filterEngagedAt(companyId: string, siteId: string, employeeIds: string[]): Promise<Set<string>>;
  };
  incidents: {
    create(data: CreateIncidentRecord): Promise<SafetyIncident>;
    findById(companyId: string, id: string): Promise<SafetyIncident | null>;
    list(companyId: string, filter: SafetyListFilter): Promise<SafetyPage<SafetyIncident>>;
    updateIfVersion(
      companyId: string,
      id: string,
      expectedVersion: number,
      data: Record<string, unknown>,
    ): Promise<SafetyIncident | null>;
  };
  inspections: {
    create(data: CreateInspectionRecord): Promise<SafetyInspectionWithItems>;
    findById(companyId: string, id: string): Promise<SafetyInspectionWithItems | null>;
    list(companyId: string, filter: SafetyListFilter): Promise<SafetyPage<SafetyInspection>>;
    replaceItemsAndUpdate(
      companyId: string,
      id: string,
      expectedVersion: number,
      items: {
        lineNo: number;
        result: SafetyInspectionItemResult;
        remarks?: string | null;
        documentId?: string | null;
      }[],
      data: Record<string, unknown>,
    ): Promise<SafetyInspectionWithItems | null>;
    updateIfVersion(
      companyId: string,
      id: string,
      expectedVersion: number,
      data: Record<string, unknown>,
    ): Promise<SafetyInspectionWithItems | null>;
  };
  capas: {
    create(data: CreateCapaRecord): Promise<SafetyCorrectiveAction>;
    findById(companyId: string, id: string): Promise<SafetyCorrectiveAction | null>;
    list(companyId: string, filter: SafetyListFilter): Promise<SafetyPage<SafetyCorrectiveAction>>;
    updateIfVersion(
      companyId: string,
      id: string,
      expectedVersion: number,
      data: Record<string, unknown>,
    ): Promise<SafetyCorrectiveAction | null>;
  };
  audit: {
    record(entry: AuditRecord): Promise<unknown>;
  };
  /** Durable notification intent — recorded in the SAME transaction as the
   *  hazard transition, domain event, and audit row. The outbox relay fans
   *  out to per-user inbox rows, realtime frames, and verified-email
   *  deliveries; payload stays limited to safe identifiers/statuses. */
  outbox: {
    record(input: OutboxEmitInput): Promise<void>;
  };
}

export interface SafetyUnitOfWork {
  run<T>(fn: (repos: SafetyRepos) => Promise<T>): Promise<T>;
}

// ---------------------------------------------------------------------------
// Daily site safety records — operation keys (seeded in migration
// 20270203000000_safety_daily_records; never invent keys ad hoc).
export const OP_SAFETY_RECORD_SUBMIT = 'SAFETY_RECORD_SUBMIT';
export const OP_SAFETY_RECORD_VIEW = 'SAFETY_RECORD_VIEW';
export const OP_SAFETY_RECORD_REVIEW = 'SAFETY_RECORD_REVIEW';
export const OP_SAFETY_RECORD_VERIFY = 'SAFETY_RECORD_VERIFY';
export const OP_SAFETY_RECORD_CONFIGURE = 'SAFETY_RECORD_CONFIGURE';

import type {
  SafetyRecord,
  SafetyRecordDocument,
  SafetyRecordEvent as PrismaSafetyRecordEvent,
  SafetyRecordSubmission,
  SafetyRecordRequirement,
  SafetyRecordType,
  SafetyRecordTypeVersion,
} from '@prisma/client';

export type {
  SafetyRecord,
  SafetyRecordDocument,
  SafetyRecordType,
  SafetyRecordTypeVersion,
  SafetyRecordSubmission,
  SafetyRecordRequirement,
};
export type { SafetyRecordStatus, SafetyRecordTypeStatus } from '@prisma/client';

export type SafetyRecordEventType =
  | 'CREATED'
  | 'UPDATED'
  | 'DOCUMENTS_ATTACHED'
  | 'SUBMITTED'
  | 'ACKNOWLEDGED'
  | 'ACTION_ASSIGNED'
  | 'RETURNED'
  | 'RESUBMITTED'
  | 'ACCEPTED';

export type SafetyRecordEvent = PrismaSafetyRecordEvent;

export interface RecordAudienceSpec {
  mode: SafetyHazardAudience;
  departmentId?: string; // required when mode = DEPARTMENT — the TARGET dept
  employeeIds?: string[]; // required when mode = EMPLOYEES
}

export interface CreateRecordTypeInput {
  companyId: string;
  key: string;
  name: string;
  description?: string;
  descriptor: unknown;
  requireSafetyVerification: boolean;
}

export interface CreateSafetyRecordInput {
  companyId: string;
  projectId: string;
  siteId: string;
  recordTypeId: string;
  recordTypeRevision: number;
  workDate: string; // yyyy-mm-dd — @db.Date column
  timezone: string;
  shiftKey?: string;
  reportingDepartmentId?: string;
  contractorId?: string;
  zone?: string;
  floor?: string;
  workActivity?: string;
  audienceMode: SafetyHazardAudience;
  audienceDepartmentId?: string;
  values?: Record<string, unknown>;
  submittedByPrincipalId: string;
  submittedByEmployeeId?: string;
  relatedHazardIds: string[];
  relatedInspectionIds: string[];
  idempotencyKey: string;
  /** sha256 hex of the canonical create payload — replay mismatch = conflict. */
  idempotencyFingerprint: string;
}

export interface CreateRecordSubmissionInput {
  companyId: string;
  recordId: string;
  revision: number;
  recordTypeId: string;
  recordTypeRevision: number;
  requireSafetyVerification: boolean;
  values: Record<string, unknown>;
  documentIds: string[];
  audienceMode: SafetyHazardAudience;
  audienceDepartmentId?: string;
  audienceEmployeeIds: string[];
  shiftKey?: string;
  reportingDepartmentId?: string;
  contractorId?: string;
  zone?: string;
  floor?: string;
  workActivity?: string;
  relatedHazardIds: string[];
  relatedInspectionIds: string[];
  submittedByPrincipalId: string;
  submittedByEmployeeId?: string;
  submittedAt: Date;
}

export interface CreateRecordRequirementInput {
  companyId: string;
  siteId: string;
  recordTypeId: string;
  effectiveFrom: string; // yyyy-mm-dd
  effectiveTo?: string;
  createdByPrincipalId: string;
}

export interface SafetyRecordListFilter {
  siteId?: string;
  projectId?: string;
  recordTypeId?: string;
  workDate?: string; // exact local date yyyy-mm-dd
  workDateFrom?: string;
  workDateTo?: string;
  status?: string;
  reportingDepartmentId?: string;
  contractorId?: string;
  actionAssigneeEmployeeId?: string;
  allowedProjectIds?: readonly string[];
  allowedSiteIds?: readonly string[];
  /** Same audience composition as hazards — SQL-level, never post-paginated. */
  privilegedReader?: boolean;
  visibleForPrincipalId?: string;
  visibleForEmployeeId?: string | null;
  visibleAudienceDeptIds?: readonly string[];
  cursor?: string;
  limit: number;
}

export interface SafetyRecordTypeListFilter {
  status?: string;
  cursor?: string;
  limit: number;
}

export interface SafetyRecordReposExtension {
  recordTypes: {
    create(data: CreateRecordTypeInput & { status: 'DRAFT' }): Promise<SafetyRecordType>;
    findById(companyId: string, id: string): Promise<SafetyRecordType | null>;
    list(
      companyId: string,
      filter: SafetyRecordTypeListFilter,
    ): Promise<SafetyPage<SafetyRecordType>>;
    updateIfVersion(
      companyId: string,
      id: string,
      expectedVersion: number,
      data: Record<string, unknown>,
    ): Promise<SafetyRecordType | null>;
  };
  recordTypeVersions: {
    create(data: {
      companyId: string;
      recordTypeId: string;
      revision: number;
      descriptor: unknown;
      requireSafetyVerification: boolean;
      publishedByPrincipalId: string;
    }): Promise<SafetyRecordTypeVersion>;
    findPinned(
      companyId: string,
      recordTypeId: string,
      revision: number,
    ): Promise<SafetyRecordTypeVersion | null>;
  };
  recordSubmissions: {
    create(data: CreateRecordSubmissionInput): Promise<SafetyRecordSubmission>;
    listForRecord(companyId: string, recordId: string): Promise<SafetyRecordSubmission[]>;
    findByRevision(
      companyId: string,
      recordId: string,
      revision: number,
    ): Promise<SafetyRecordSubmission | null>;
    /** True when ANY submission revision of the record references the document —
     *  historical evidence stays downloadable while the document itself remains
     *  AVAILABLE under the Document service's own rules. */
    anyRevisionContainsDocument(
      companyId: string,
      recordId: string,
      documentId: string,
    ): Promise<boolean>;
  };
  recordRequirements: {
    create(data: CreateRecordRequirementInput): Promise<SafetyRecordRequirement>;
    findById(companyId: string, id: string): Promise<SafetyRecordRequirement | null>;
    listForSite(
      companyId: string,
      siteId: string,
      filter?: { recordTypeId?: string },
    ): Promise<SafetyRecordRequirement[]>;
    /** Open or overlapping windows for (site, type) — overlap prevention. */
    overlapping(
      companyId: string,
      siteId: string,
      recordTypeId: string,
      effectiveFrom: string,
      effectiveTo: string | null,
    ): Promise<SafetyRecordRequirement[]>;
    /** Windows covering the given local date — the missing-report expectation
     *  source. One row per (site, type) window. */
    covering(
      companyId: string,
      siteId: string,
      date: string,
    ): Promise<SafetyRecordRequirement[]>;
    /** Close a window exactly once — sets effectiveTo only when currently
     *  null/open; returns null when already closed or missing. */
    closeOnce(
      companyId: string,
      id: string,
      effectiveTo: string,
    ): Promise<SafetyRecordRequirement | null>;
  };
  relatedRefs: {
    /** Same-company hazards that exist AND belong to the record's site —
     *  related-record linkage never crosses site boundaries. */
    hazardIdsAtSite(companyId: string, siteId: string, ids: string[]): Promise<Set<string>>;
    inspectionIdsAtSite(companyId: string, siteId: string, ids: string[]): Promise<Set<string>>;
  };
  records: {
    /** Idempotent on (companyId, idempotencyKey) — a retry of the same key
     *  returns the originally created row with created=false instead of
     *  throwing, so the service can skip duplicate events/audit. */
    create(data: CreateSafetyRecordInput): Promise<{ row: SafetyRecord; created: boolean }>;
    findById(companyId: string, id: string): Promise<SafetyRecord | null>;
    list(companyId: string, filter: SafetyRecordListFilter): Promise<SafetyPage<SafetyRecord>>;
    updateIfVersion(
      companyId: string,
      id: string,
      expectedVersion: number,
      data: Record<string, unknown>,
    ): Promise<SafetyRecord | null>;
    transitionIfVersion(
      companyId: string,
      id: string,
      expectedVersion: number,
      from: readonly string[],
      data: Record<string, unknown>,
    ): Promise<SafetyRecord | null>;
    calendarData?(
      companyId: string,
      filter: {
        siteId: string;
        monthStart: string;
        monthEnd: string;
        recordTypeId?: string;
        employeeId?: string;
        search?: string;
        cursor?: string;
        limit: number;
      },
    ): Promise<{
      timezone: string;
      employees: {
        id: string;
        principalId: string | null;
        employeeCode: string;
        displayName: string;
        designation: string | null;
        joiningDate: Date | null;
      }[];
      nextCursor: string | null;
      records: {
        id: string;
        submittedByEmployeeId: string | null;
        workDate: Date;
        status: string;
        documentCount: number;
      }[];
      siteDocuments?: {
        id: string;
        attachedByPrincipalId: string | null;
        createdAt: Date;
      }[];
    }>;
  };
  recordTargets: {
    replaceForRecord(companyId: string, recordId: string, employeeIds: string[]): Promise<void>;
    employeeIdsFor(companyId: string, recordId: string): Promise<string[]>;
    employeeIsTarget(
      companyId: string,
      employeeId: string,
      recordIds: string[],
    ): Promise<Set<string>>;
  };
  recordDocuments: {
    addForRecord(
      companyId: string,
      recordId: string,
      documentIds: string[],
      attachedByPrincipalId: string,
    ): Promise<void>;
    replaceForRecord(
      companyId: string,
      recordId: string,
      documentIds: string[],
      attachedByPrincipalId: string,
    ): Promise<void>;
    documentIdsFor(companyId: string, recordId: string): Promise<string[]>;
    contains(companyId: string, recordId: string, documentId: string): Promise<boolean>;
  };
  recordEvents: {
    create(data: {
      companyId: string;
      recordId: string;
      type: SafetyRecordEventType;
      actorPrincipalId: string | null;
      payload: Record<string, unknown>;
    }): Promise<SafetyRecordEvent>;
    list(companyId: string, recordId: string): Promise<SafetyRecordEvent[]>;
  };
}

/** Repo surface consumed by the daily-records service — the shared pieces of
 *  SafetyRepos it needs plus the record-specific extension. Structural
 *  typing: the production UoW (full SafetyRepos + extension) satisfies this
 *  without any hazard-side change. */
export type SafetyRecordServiceRepos = Pick<
  SafetyRepos,
  | 'sites'
  | 'employees'
  | 'access'
  | 'departments'
  | 'documents'
  | 'contractors'
  | 'audit'
  | 'outbox'
> &
  SafetyRecordReposExtension;

export interface SafetyRecordUnitOfWork {
  run<T>(fn: (repos: SafetyRecordServiceRepos) => Promise<T>): Promise<T>;
}

export type RecordCalendarDayStatus =
  | 'ACCEPTED'
  | 'UNDER_REVIEW'
  | 'SUBMITTED'
  | 'RETURNED'
  | 'DRAFT'
  | 'MISSING';

export interface RecordCalendarDayCell {
  status: RecordCalendarDayStatus;
  recordCount: number;
  documentCount: number;
  siteDocumentCount?: number;
  latestRecordId: string | null;
  latestSiteDocumentLinkId?: string | null;
}

export interface RecordCalendarRow {
  employeeId: string;
  employeeCode: string;
  displayName: string;
  designation: string | null;
  days: Record<string, RecordCalendarDayCell | null>;
  totals: {
    submitted: number;
    accepted: number;
    underReview: number;
    returned: number;
    draft: number;
    missing: number;
    documents: number;
  };
}

export interface RecordCalendarResponse {
  siteId: string;
  month: string;
  daysInMonth: number;
  timezone: string;
  items: RecordCalendarRow[];
  nextCursor: string | null;
}
