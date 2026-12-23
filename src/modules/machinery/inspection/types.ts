// Machine Health Phase B1 — inspection execution types.
// Boundary: tasks, reports, damage, holds, placements. No scheduling (B2),
// no external examinations / hold-release / return-to-service decisions (B3).

export const OP_INSPECTION_VIEW = 'MACHINERY_INSPECTION_VIEW';
export const OP_INSPECTION_REPORT_VIEW = 'MACHINERY_INSPECTION_REPORT_VIEW';
export const OP_INSPECTION_ASSIGN = 'MACHINERY_INSPECTION_ASSIGN';
export const OP_INSPECTION_CONDUCT = 'MACHINERY_INSPECTION_CONDUCT';
export const OP_INSPECTION_SUBMIT = 'MACHINERY_INSPECTION_SUBMIT';
export const OP_INSPECTION_REVIEW = 'MACHINERY_INSPECTION_REVIEW';
export const OP_INSPECTION_APPROVE = 'MACHINERY_INSPECTION_APPROVE';
export const OP_DEFECT_REPORT = 'MACHINERY_DEFECT_REPORT';
export const OP_HOLD_APPLY = 'MACHINERY_SAFETY_HOLD_APPLY';
export const OP_PLACEMENT_RECORD = 'MACHINERY_PLACEMENT_RECORD';
export const OP_SCHEDULE_CONFIGURE = 'MACHINERY_INSPECTION_SCHEDULE_CONFIGURE';

export const TASK_STATUSES = [
  'OPEN',
  'ASSIGNED',
  'IN_PROGRESS',
  'AWAITING_REVIEW',
  'RETURNED',
  'COMPLETED',
  'ESCALATED_UNASSIGNED',
  'CANCELLED',
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/** Claimable states — the single canonical predicate used by service, worker,
 *  routes, and docs. Department-inbox tasks in either state may be claimed. */
export const CLAIMABLE_STATUSES: readonly TaskStatus[] = ['OPEN', 'ESCALATED_UNASSIGNED'];

export const ASSIGNMENT_MODES = ['DEPARTMENT', 'EMPLOYEE', 'EMPLOYEE_SET'] as const;
export type AssignmentMode = (typeof ASSIGNMENT_MODES)[number];

export const REPORT_STATUSES = [
  'IN_PROGRESS',
  'SUBMITTED',
  'ACCEPTED',
  'RETURNED',
  'REINSPECTION_REQUIRED',
  'VOID',
] as const;

export const REVIEW_DECISIONS = ['ACCEPTED', 'RETURNED', 'REINSPECTION_REQUIRED'] as const;
export type ReviewDecision = (typeof REVIEW_DECISIONS)[number];

export const DAMAGE_SEVERITIES = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] as const;
export type DamageSeverity = (typeof DAMAGE_SEVERITIES)[number];

export const PLACEMENT_KINDS = ['GARAGE', 'WORKSHOP', 'OFFSITE'] as const;
export type PlacementKind = (typeof PLACEMENT_KINDS)[number];

export const FUEL_METHODS = [
  'LITRES',
  'PERCENTAGE',
  'GAUGE_OBSERVATION',
  'UNKNOWN',
  'NOT_APPLICABLE',
] as const;
export type FuelMethod = (typeof FUEL_METHODS)[number];

export const ANSWER_VALUES = ['PASS', 'FAIL', 'ATTENTION', 'NOT_APPLICABLE', 'PENDING'] as const;
export type AnswerValue = (typeof ANSWER_VALUES)[number];

// ---------------------------------------------------------------------------
// Draft shape — mutable scratch on the report row pre-submission. Every
// answer carries per-item authorship so reassignment never silently transfers
// authorship and the self-review prohibition covers every contributor.
// ---------------------------------------------------------------------------
export interface DraftAnswer {
  itemKey: string;
  answer: AnswerValue;
  measurementValue?: string | null; // decimal-string, never float
  measurementUnit?: string | null;
  text?: string | null;
  choice?: string | null;
  remarks?: string | null;
  naExplanation?: string | null;
  photoDocumentIds?: string[];
  answeredByEmployeeId: string;
  // Set when a replacement inspector consciously adopts/corrects another
  // author's answer through the adoptItemKeys flow — the original author is
  // never erased and remains a contributor for the self-review prohibition.
  adoptedFromEmployeeId?: string | null;
  capturedAt?: string | null; // client-declared offline capture time (ISO)
  serverRecordedAt: string; // server clock when the answer was first/last saved
}

export interface DraftState {
  answers: Record<string, DraftAnswer>;
  // Every employee who ever supplied an answer to this report — accumulated,
  // never shrunk. The self-review prohibition is deliberately over-inclusive:
  // correction never launders authorship out of the contributor set.
  contributorEmployeeIds?: string[];
  meterReadingHours?: string | null;
  meterReadingKm?: string | null;
  meterEvidenceDocumentId?: string | null;
  fuelObservation?: FuelObservationInput | null;
  generalCondition?: {
    summary?: string | null;
    conditionRating?: 'GOOD' | 'FAIR' | 'POOR' | null;
    notes?: string | null;
  } | null;
  damageObservations?: DamageObservationInput[];
  documentFindings?: DocumentFindingInput[];
  initialReceipt?: InitialReceiptInput | null;
}

export interface FuelObservationInput {
  method: FuelMethod;
  litres?: string | null;
  percentage?: string | null;
  gaugeText?: string | null;
  tankCapacityLitres?: string | null;
  capacityVerified?: boolean;
  methodNote?: string | null;
}

export interface DamageObservationInput {
  // Stable observation identity — survives editing, reordering, retries,
  // return, and resubmission. Client-supplied when synchronizing offline
  // captures; the server assigns one at first save when absent. NEVER an
  // array position or a revision number.
  observationKey?: string | null;
  severity: DamageSeverity;
  description: string;
  itemKey?: string | null;
  immediateAction?: string | null;
  photoDocumentIds?: string[];
}

export interface DocumentFindingInput {
  documentTypeKey: string;
  finding: 'PRESENT_VALID' | 'PRESENT_EXPIRED' | 'MISSING' | 'NOT_CHECKED';
  remarks?: string | null;
}

export interface InitialReceiptInput {
  handoverAt?: string | null;
  handoverByName?: string | null;
  receivedByEmployeeId?: string | null;
  arrivalPhotoDocumentIds?: string[];
  identityPlatePhotoDocumentIds?: string[];
  existingDamageNotes?: string | null;
  existingDamagePhotoDocumentIds?: string[];
  startingHourMeter?: string | null;
  startingOdometer?: string | null;
  accessories?: { item: string; present: boolean; notes?: string | null }[];
  discrepancies?: string | null;
  acknowledgementDocumentIds?: string[];
}

export interface CreateTaskInput {
  machineId: string;
  purpose: string;
  assignmentMode: AssignmentMode;
  assignedDepartmentId?: string | null;
  leadEmployeeId?: string | null;
  contributorEmployeeIds?: string[];
  dueAt?: string | null;
  deadlineAt?: string | null;
  instructions?: string | null;
  supportingDocumentIds?: string[];
  reviewerPrincipalId?: string | null;
  idempotencyKey: string;
}

export interface TaskFilter {
  status?: string | undefined;
  machineId?: string | undefined;
  siteId?: string | undefined;
  purpose?: string | undefined;
  assignedDepartmentId?: string | undefined;
  overdueOnly?: boolean | undefined;
  cursor?: string | undefined;
  limit?: number | undefined;
}
