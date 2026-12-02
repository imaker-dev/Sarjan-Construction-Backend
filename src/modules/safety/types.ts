import type { AuditRecord } from '../organization/types.js';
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
export const OP_SAFETY_HAZARD_REVIEW = 'SAFETY_HAZARD_REVIEW';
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
export const OP_SAFETY_CAPA_CREATE = 'SAFETY_CORRECTIVE_ACTION_CREATE';
export const OP_SAFETY_CAPA_ASSIGN = 'SAFETY_CORRECTIVE_ACTION_ASSIGN';
export const OP_SAFETY_CAPA_UPDATE = 'SAFETY_CORRECTIVE_ACTION_UPDATE';
export const OP_SAFETY_CAPA_VERIFY = 'SAFETY_CORRECTIVE_ACTION_VERIFY';
export const OP_SAFETY_CAPA_CLOSE = 'SAFETY_CORRECTIVE_ACTION_CLOSE';
export const OP_SAFETY_CAPA_ESCALATE = 'SAFETY_CORRECTIVE_ACTION_ESCALATE';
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
  cursor?: string;
  limit: number;
}

export type SafetyInspectionWithItems = SafetyInspection & {
  items: SafetyInspectionItem[];
};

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
  };
  employees: {
    findByPrincipal(companyId: string, principalId: string): Promise<{ id: string } | null>;
    existsActive(companyId: string, employeeId: string): Promise<boolean>;
    listActiveScopeIds(
      companyId: string,
      employeeId: string,
    ): Promise<{ projectIds: string[]; siteIds: string[] }>;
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
  };
  hazards: {
    create(data: CreateHazardRecord): Promise<SafetyHazard>;
    findById(companyId: string, id: string): Promise<SafetyHazard | null>;
    list(companyId: string, filter: SafetyListFilter): Promise<SafetyPage<SafetyHazard>>;
    updateIfVersion(
      companyId: string,
      id: string,
      expectedVersion: number,
      data: Record<string, unknown>,
    ): Promise<SafetyHazard | null>;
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
}

export interface SafetyUnitOfWork {
  run<T>(fn: (repos: SafetyRepos) => Promise<T>): Promise<T>;
}
