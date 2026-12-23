// Machine inspection plans (B2-1) — configuration, lifecycle, preview types.
// B2-1 milestone honesty: plans are configuration only. No materialization
// worker runs; activation does not produce tasks; no reminders fire.

export type PlanPurpose = 'PRE_USE' | 'PERIODIC' | 'POST_REPAIR' | 'RELOCATION_REASSEMBLY';

export type ScheduleKind = 'ONCE' | 'DAILY' | 'WEEKLY' | 'CUSTOM_INTERVAL';

export type WeekdayKey = 'MON' | 'TUE' | 'WED' | 'THU' | 'FRI' | 'SAT' | 'SUN';

export interface ScheduleInput {
  kind: ScheduleKind;
  /** CUSTOM_INTERVAL only — count of intervalUnit between occurrences. */
  intervalValue?: number | undefined;
  intervalUnit?: 'DAYS' | 'WEEKS' | undefined;
  /** WEEKLY only — non-empty unique subset. */
  weekdays?: WeekdayKey[] | undefined;
  /** Site-local YYYY-MM-DD civil dates. endDate nullable (open-ended). */
  startDate: string;
  endDate?: string | null | undefined;
  /** Local minutes since midnight — start of the work window. */
  dueTimeMinutes: number;
  /** Local minutes since midnight of the occurrence date. When LESS than
   *  dueTimeMinutes the deadline falls on the NEXT local day (explicit
   *  next-day policy). Equality is rejected; span bounded to ≤ 24h. */
  completionDeadlineMinutes: number;
}

export type MachineSelectionMode = 'MACHINE_LIST' | 'CATEGORY' | 'ALL_IN_SITE';

export interface MachineSelectionInput {
  mode: MachineSelectionMode;
  /** MACHINE_LIST — explicit machine ids, non-empty, no duplicates. */
  machineIds?: string[] | undefined;
  /** CATEGORY — machine-category ids within the site, non-empty. */
  categoryIds?: string[] | undefined;
  /** false = frozen initial selection recorded in the revision snapshot;
   *  true = re-evaluated per materialization (CATEGORY/ALL_IN_SITE only). */
  includeFutureMachines: boolean;
}

export type PlanAssignmentMode = 'DEPARTMENT' | 'EMPLOYEE' | 'EMPLOYEE_SET';

export interface AssignmentRuleInput {
  mode: PlanAssignmentMode;
  /** Always required — the performing department whose genuine members
   *  execute. Same semantics as B1 createTask: any ACTIVE department whose
   *  scope covers the site; authority derives from operations, never names. */
  departmentId?: string | undefined;
  /** EMPLOYEE — the single inspector (becomes LEAD). */
  employeeId?: string | undefined;
  /** EMPLOYEE_SET — mandatory lead. */
  leadEmployeeId?: string | undefined;
  /** EMPLOYEE_SET — at least one, no duplicates, never the lead. */
  contributorEmployeeIds?: string[] | undefined;
}

export type EscalationRecipientRule = 'PLAN_OWNER' | 'PI_PD_IN_SCOPE' | 'EXPLICIT_PRINCIPALS';

export interface ReminderPolicyInput {
  /** Minutes BEFORE the due instant — unique positive ints ≤ 10080, max 5. */
  offsetsMinutes: number[];
  overdueReminders: {
    enabled: boolean;
    intervalMinutes?: number | undefined;
    maxCount?: number | undefined;
  };
  escalation: {
    enabled: boolean;
    afterMinutesOverdue?: number | undefined;
    recipientRule?: EscalationRecipientRule | undefined;
    explicitPrincipalIds?: string[] | undefined;
  };
}

export interface CreatePlanInput {
  idempotencyKey: string;
  name: string;
  purpose: PlanPurpose;
  siteId: string;
  machineSelection: MachineSelectionInput;
  schedule: ScheduleInput;
  assignmentRule: AssignmentRuleInput;
  reminderPolicy: ReminderPolicyInput;
}

export interface EditPlanInput {
  expectedVersion: number;
  name?: string | undefined;
  machineSelection?: MachineSelectionInput | undefined;
  schedule?: ScheduleInput | undefined;
  /** Forward-only timezone change — valid IANA name. Omitted = unchanged. */
  timezone?: string | undefined;
  assignmentRule?: AssignmentRuleInput | undefined;
  reminderPolicy?: ReminderPolicyInput | undefined;
  changeReason?: string | undefined;
}

/** The immutable revision snapshot — everything an occurrence needs to know
 *  about the configuration that created it. */
export interface PlanSnapshot {
  siteId: string;
  projectId: string;
  timezone: string;
  purpose: PlanPurpose;
  machineSelection: MachineSelectionInput;
  /** Recorded concrete machine set when includeFutureMachines=false (or
   *  MACHINE_LIST — always frozen). null while DRAFT for re-evaluating modes. */
  frozenMachineIds: string[] | null;
  schedule: ScheduleInput;
  assignmentRule: AssignmentRuleInput;
  reminderPolicy: ReminderPolicyInput;
}

export interface PreviewOccurrence {
  localDate: string;
  weekday: WeekdayKey;
  dueLocal: string;
  dueAtUtc: string;
  deadlineLocal: string;
  deadlineAtUtc: string;
  deadlineNextDay: boolean;
  reminderInstants: { offsetMinutes: number; atUtc: string }[];
  dstAdjustment: 'GAP_SHIFTED' | 'FOLD_FIRST' | null;
  shiftMinutes: number;
}

export interface PlanComplianceEvaluation {
  /** Mandatory calendar-interval outcome over the current machine set. */
  mandatory: {
    status: 'COMPLIANT' | 'VIOLATION' | 'NOT_EVALUABLE';
    violations: {
      templateKey: string | null;
      machineId: string;
      requiredMaxGapDays: number;
      planMaxGapDays: number;
    }[];
    /** null when not evaluable (no machines / nothing resolved). */
    planMaxGapDays: number | null;
  };
  /** Requirements no calendar plan can ever satisfy — reported explicitly,
   *  never claimed satisfied. */
  unsupported: {
    templateKey: string | null;
    templateId: string;
    machineIds: string[];
    kinds: ('METER_BASED' | 'TRIGGER_BASED' | 'AGE_BANDED')[];
  }[];
  /** Machines with no publishable checklist for the purpose — configuration
   *  gap surfaced honestly (B1 startTask fails closed for them). */
  checklistGaps: { machineId: string; reason: string }[];
  selectionEmpty: boolean;
}

/** Edit-supersession outcome — exactly which future occurrences were
 *  reconstituted, which cycles ceased, and how much in-progress work was
 *  preserved untouched. Surfaced in the edit response; never silent. */
export interface SupersessionReport {
  replaced: { occurrenceId: string; replacementOccurrenceId: string; occurrenceDate: string }[];
  cancelled: { occurrenceId: string; occurrenceDate: string }[];
  /** Future occurrences left fully intact because at least one task carries
   *  a claimant, draft, submission, or started work. */
  preservedTouchedOccurrences: number;
}
