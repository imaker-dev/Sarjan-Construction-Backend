/**
 * Self-approval policy catalogue — the CLOSED list of approval action
 * categories the company policy can govern. A new approval action becomes
 * self-approvable only by deliberately adding it here (with its required
 * authority metadata) and wiring its decision path through the policy
 * service — never automatically.
 *
 * Actor types: PI (PROJECT_INCHARGE), PD (PROJECT_DIRECTOR), ADMIN
 * (COMPANY_OWNER / HO_ADMIN — unrestricted company administration).
 * Actor type is always resolved live from active, temporally valid,
 * unrevoked system role assignments — never from a stored role name.
 */

export type SelfApprovalActorType = 'PI' | 'PD' | 'ADMIN';

export const SELF_APPROVAL_ACTOR_TYPES: readonly SelfApprovalActorType[] = [
  'PI',
  'PD',
  'ADMIN',
] as const;

export type SelfApprovalAction =
  | 'WORKFLOW_APPROVAL'
  | 'MACHINERY_REGISTRATION'
  | 'MACHINERY_INSPECTION'
  | 'MACHINERY_COMPETENCY'
  | 'MACHINERY_BOOKING'
  | 'MACHINERY_WORK_REPORT'
  | 'LEAVE_APPROVAL'
  | 'FINANCIAL_APPROVAL'
  | 'SAFETY_SIGNOFF'
  | 'ATTENDANCE_REGULARIZATION';

export interface RequiredAuthority {
  /** API permission(s) the decider must hold at the relevant scope — the
   *  policy never substitutes for these. */
  readonly apiPermissions: readonly string[];
  /** Effective operation(s) required at the backing/routed department,
   *  where the domain uses the operation system. */
  readonly operations: readonly string[];
  /** Human-readable scope rule — displayed so administrators understand
   *  what authority is still required even after enabling self-approval. */
  readonly scopeRule: string;
  /** Additional separation controls that remain enforced regardless of
   *  the policy (never bypassed). */
  readonly preservedChecks: readonly string[];
}

export interface CatalogueEntry {
  readonly action: SelfApprovalAction;
  readonly label: string;
  readonly description: string;
  /** Which identity is treated as creator/requester/submitter/proposer —
   *  the person who may never self-decide unless the policy allows. */
  readonly creatorIdentity: string;
  readonly requiredAuthority: RequiredAuthority;
}

export const SELF_APPROVAL_CATALOGUE: readonly CatalogueEntry[] = [
  {
    action: 'WORKFLOW_APPROVAL',
    label: 'General approval workflow',
    description:
      'Decisions on approval-workflow tasks (non-financial workflows) where the decider is the instance initiator. Applies when the pinned step definition denies self-approval (selfApprove: false, the default). Steps pinned selfApprove: true already permit everyone and are unaffected.',
    creatorIdentity: 'workflow instance initiator (startedByPrincipalId)',
    requiredAuthority: {
      apiPermissions: ['the assignee-resolution authority of the pinned workflow step'],
      operations: [],
      scopeRule: 'assignee resolution of the pinned workflow definition (role-key/scope driven)',
      preservedChecks: [
        'assignee resolution against the pinned definition',
        'task state and instance state validity',
        'step guard evaluation',
      ],
    },
  },
  {
    action: 'MACHINERY_REGISTRATION',
    label: 'Machine registration review/accept',
    description:
      'Reviewing or accepting a machine registration the decider themselves submitted.',
    creatorIdentity: 'registration submitter (machine.submittedByPrincipalId)',
    requiredAuthority: {
      apiPermissions: ['MACHINERY_MACHINE_REVIEW'],
      operations: ['MACHINERY_REGISTRATION_REVIEW', 'MACHINERY_REGISTRATION_ACCEPT'],
      scopeRule: 'review permission at the machine site + operation effective at the machine backing department',
      preservedChecks: [
        'registration completeness validation',
        'document validity',
        'initial-receipt inspection routing and acceptance gates',
        'version and state machine',
      ],
    },
  },
  {
    action: 'MACHINERY_INSPECTION',
    label: 'Machine inspection report review',
    description:
      'Reviewing an inspection report revision the decider submitted, lead-inspected, or contributed answers to. Also governs routing a reviewer who is the lead inspector of the same task.',
    creatorIdentity: 'report submitter / lead inspector / any contributing answer author',
    requiredAuthority: {
      apiPermissions: ['MACHINERY_INSPECTION_REPORT_REVIEW permission scope'],
      operations: ['MACHINERY_INSPECTION_REPORT_REVIEW'],
      scopeRule: 'operation effective at the routed department covering the machine site',
      preservedChecks: [
        'competency-dependent acceptance gate (VERIFIED competency per pinned checklist item)',
        'pinned template snapshot integrity',
        'revision hash binding',
        'version and state machine',
      ],
    },
  },
  {
    action: 'MACHINERY_COMPETENCY',
    label: 'Competency applicability review',
    description:
      'Reviewing a competency applicability proposal the decider submitted, or one whose subject is the decider themselves.',
    creatorIdentity: 'applicability proposal submitter / the subject employee',
    requiredAuthority: {
      apiPermissions: ['MACHINERY_COMPETENCY_REVIEW permission scope'],
      operations: ['MACHINERY_COMPETENCY_REVIEW'],
      scopeRule: 'operation effective at the backing machinery department',
      preservedChecks: [
        'evidence document verification status and validity window',
        'applicability window validation',
        'version and state machine',
      ],
    },
  },
  {
    action: 'MACHINERY_BOOKING',
    label: 'Machine booking and custody decisions',
    description:
      'Machinery-side decisions on machine requests (accept/reject/hold/clarify/alternative), custody terminal actions (cancel/release/reschedule/return-confirm), extension decisions, adjustment decisions, and meter-reset exception decisions where the decider is the requester or proposer.',
    creatorIdentity: 'the requester of record / the return submitter / the extension, adjustment, or meter-reset proposer',
    requiredAuthority: {
      apiPermissions: ['MACHINERY_REQUEST_PORTAL', 'MACHINERY_MACHINE_READ'],
      operations: [
        'MACHINERY_REQUEST_ACCEPT / MACHINERY_REQUEST_REVIEW (decisions)',
        'MACHINERY_OPERATION_EXTENSION_APPROVE (extensions)',
        'MACHINERY_BOOKING_ADJUSTMENT_DECIDE (adjustments)',
        'MACHINERY_METER_CORRECTION_APPROVE (meter resets)',
      ],
      scopeRule: 'operation effective at the routed/backing machinery department + API permission scope covering the allocation site',
      preservedChecks: [
        'full acceptance pipeline: readiness, document validity, capacity, operator competency',
        'slot conflict exclusion constraints and buffers',
        'adjustment conflict rejection (other bookings never move)',
        'reviewer ≠ submitter for return confirmation is governed here as the return-submit/proposer identity',
        'version and state machine',
      ],
    },
  },
  {
    action: 'MACHINERY_WORK_REPORT',
    label: 'Work report / health content review',
    description:
      'Completion-review decisions on reports the decider submitted or contributed to; checklist weakening reviews the decider edited; health override reviews the decider proposed; dispute resolution independence.',
    creatorIdentity: 'report submitter / revision contributor / content editor / override proposer',
    requiredAuthority: {
      apiPermissions: ['MACHINERY_COMPLETION_REVIEW / health review permission scopes'],
      operations: ['MACHINERY_COMPLETION_REVIEW', 'MACHINERY_COMPLETION_DISPUTE_RESOLVE', 'health review operations'],
      scopeRule: 'operation effective at the requesting or backing department per domain rule',
      preservedChecks: [
        'revision + content-hash binding (stale revisions always conflict)',
        'evidence policy completeness',
        'closure state machine',
        'dispute resolver independence from the dispute opener is NOT governed — only report authorship',
      ],
    },
  },
  {
    action: 'LEAVE_APPROVAL',
    label: 'Personal leave approval',
    description:
      'Approving, rejecting, or returning a leave request the decider themselves submitted. Separate named choice — enabling machinery or workflow self-approval never affects leave.',
    creatorIdentity: 'the leave requester (employee linked to the requesting principal)',
    requiredAuthority: {
      apiPermissions: ['LEAVE_APPROVE'],
      operations: [],
      scopeRule: 'LEAVE_APPROVE at the scope target of the request; scoped-approver escalation may additionally require company-scope authority',
      preservedChecks: [
        'scoped-approver management-layer escalation (company-scope approver required when the requester is themselves a scoped approver)',
        'tier/peer-approver hierarchy guard',
        'leave policy validation and balance rules',
      ],
    },
  },
  {
    action: 'FINANCIAL_APPROVAL',
    label: 'Financial approval',
    description:
      'Deciding a budget revision the decider submitted, and workflow-wallet funding decisions where the decider initiated the funding request. Separate named choice — money movement approval is never implied by any other category.',
    creatorIdentity: 'budget revision submitter / wallet funding workflow initiator',
    requiredAuthority: {
      apiPermissions: ['FINANCE_BUDGET_MANAGE', 'wallet funding workflow assignee authority'],
      operations: ['PROJECT_BUDGET_APPROVE'],
      scopeRule: 'finance permission at company/project scope per domain rule',
      preservedChecks: [
        'budget revision state machine and version binding',
        'wallet workflow assignee resolution',
        'funding ledger integrity',
      ],
    },
  },
  {
    action: 'SAFETY_SIGNOFF',
    label: 'Safety-critical sign-off',
    description:
      'Verifying/accepting a safety record the decider submitted, and verifying a hazard resolution the decider submitted. Separate named choice — safety sign-off independence is never implied by any other category.',
    creatorIdentity: 'safety record submitter / hazard resolution submitter',
    requiredAuthority: {
      apiPermissions: ['SAFETY_RECORD_VERIFY / SAFETY_RECORD_REVIEW', 'SAFETY_HAZARD_REVIEW'],
      operations: [],
      scopeRule: 'safety review permission at the record/hazard site scope',
      preservedChecks: [
        'designated Safety reviewer seat for record types requiring safety verification',
        'record type verification requirements',
        'evidence and state machine',
      ],
    },
  },
  {
    action: 'ATTENDANCE_REGULARIZATION',
    label: 'Attendance regularization',
    description:
      'Regularizing (correcting) an attendance session belonging to the decider themselves.',
    creatorIdentity: 'the attendance session owner',
    requiredAuthority: {
      apiPermissions: ['ATTENDANCE_MANAGE'],
      operations: [],
      scopeRule: 'ATTENDANCE_MANAGE at the scope covering the session employee',
      preservedChecks: [
        'tier/peer-approver hierarchy guard',
        'session validity and punch consistency rules',
      ],
    },
  },
] as const;

export const SELF_APPROVAL_ACTIONS: readonly SelfApprovalAction[] = SELF_APPROVAL_CATALOGUE.map(
  (e) => e.action,
);

const BY_KEY = new Map(SELF_APPROVAL_CATALOGUE.map((e) => [e.action, e]));

export function catalogueEntry(action: SelfApprovalAction): CatalogueEntry {
  const entry = BY_KEY.get(action);
  if (entry === undefined) throw new Error(`unknown self-approval action: ${action}`);
  return entry;
}

export function isSelfApprovalAction(value: string): value is SelfApprovalAction {
  return BY_KEY.has(value as SelfApprovalAction);
}

/** Workflow definition keys whose approval tasks are financial decisions —
 *  tasks of these workflows evaluate FINANCIAL_APPROVAL instead of the
 *  generic WORKFLOW_APPROVAL category. Deliberately explicit: a new
 *  financial workflow is never silently absorbed. */
export const FINANCIAL_WORKFLOW_KEYS: ReadonlySet<string> = new Set(['SITE-WALLET-FUNDING']);
