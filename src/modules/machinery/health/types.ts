// Machine Health Phase A — types. Configuration/preview only.

export const HEALTH_PURPOSES = [
  'INITIAL_RECEIPT',
  'PRE_USE',
  'PERIODIC',
  'POST_REPAIR',
  'RELOCATION_REASSEMBLY',
] as const;
export type HealthPurpose = (typeof HEALTH_PURPOSES)[number];

export const SCOPE_LEVELS = ['COMMON', 'CATEGORY', 'MODEL', 'SITE', 'MACHINE'] as const;
export type ScopeLevel = (typeof SCOPE_LEVELS)[number];

export const OP_LIBRARY_VIEW = 'MACHINERY_LIBRARY_VIEW';
export const OP_CHECKLIST_CONFIGURE = 'MACHINERY_INSPECTION_CHECKLIST_CONFIGURE';
export const OP_DOCREQ_CONFIGURE = 'MACHINERY_DOCUMENT_REQUIREMENTS_CONFIGURE';
export const OP_OVERRIDE_PROPOSE = 'MACHINERY_CHECKLIST_OVERRIDE_PROPOSE';
export const OP_CRITICAL_REVIEW = 'MACHINERY_CHECKLIST_CRITICAL_OVERRIDE_REVIEW';

export interface ChecklistItem {
  key: string;
  section: string;
  check: string;
  responseType: 'PASS_FAIL' | 'PASS_FAIL_ATTENTION' | 'MEASUREMENT' | 'TEXT' | 'CHOICE';
  unit?: string;
  required: boolean;
  naAllowed: boolean;
  severity: 'CRITICAL' | 'MAJOR' | 'MINOR' | 'ADVISORY';
  holdEffect: 'ON_FAIL' | 'ON_ATTENTION' | 'NONE';
  failRequires?: { remarks?: boolean; photos?: number };
  competency: 'OPERATOR' | 'TRAINED_INSPECTOR' | 'COMPETENT_PERSON' | 'MANUFACTURER_TECHNICIAN';
  sourceRef?: string | null;
  status?: 'REVIEWED_REQUIREMENT' | 'SUGGESTED_DRAFT';
  legalStanding?: string;
  applicability?: {
    machineTypes?: string[];
    equipmentKinds?: string[];
    engineRequired?: boolean;
    meterRequired?: boolean;
  };
  choices?: string[];
  note?: string;
}

export interface TemplateInput {
  key: string;
  name: string;
  purpose: HealthPurpose;
  scopeLevel: ScopeLevel;
  categoryId?: string | null;
  machineTypeKey?: string | null;
  manufacturerKey?: string | null;
  modelKey?: string | null;
  siteId?: string | null;
  machineId?: string | null;
  priority?: number;
  recurrenceJson?: unknown;
  effectiveFrom?: string | null;
  effectiveTo?: string | null;
  inspectorCompetency?: string | null;
  includeSections?: string[];
  items: ChecklistItem[];
}

export interface DocumentRequirementInput {
  documentTypeId: string;
  categoryId?: string | null;
  machineTypeKey?: string | null;
  ownershipKind?: 'OWNED' | 'RENTED' | 'PROVIDED' | null;
  siteId?: string | null;
  appliesTo?: string[];
  requiredAtStage: 'REGISTRATION' | 'OPERATIONAL';
  verificationRequired?: boolean;
  blocking?: boolean;
  validityWindowDays?: number | null;
  reminderLeadDays?: number | null;
}

export type DocumentComplianceState =
  | 'MISSING'
  | 'AWAITING_VERIFICATION'
  | 'VALID'
  | 'EXPIRED'
  | 'REJECTED'
  | 'NOT_APPLICABLE'
  | 'APPLICABILITY_UNRESOLVED';
