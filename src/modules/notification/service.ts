import { randomUUID } from 'node:crypto';
import type { ActorContext } from '../organization/types.js';
import { OrgEntityNotFoundError } from '../organization/errors.js';
import { AccessDeniedError } from '../access-control/errors.js';
import { NotCompanyMemberError, NotificationTicketError } from './errors.js';
import type { NotificationUnitOfWork } from './repository.js';
import type {
  InboxListFilter,
  InboxCursor,
  NotificationEmailDelivery,
  NotificationPublisher,
  NotificationTicket,
  TicketStore,
} from './types.js';
import type { Notification } from './types.js';

export const NOTIFICATION_READ = 'NOTIFICATION_READ';
export const OUTBOX_ADMIN = 'OUTBOX_ADMIN';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const MAX_ATTEMPTS = 5;
const BASE_BACKOFF_MS = 60_000;

export const TICKET_TTL_SECONDS = 30;
export const TICKET_TYPE = 'NOTIF_TICKET';

const EMAIL_MAX_ATTEMPTS = 5;
const EMAIL_BASE_BACKOFF_MS = 60_000;
export const SKIP_NO_VERIFIED_ADDRESS = 'NO_VERIFIED_ADDRESS';

/** Narrow mail boundary — the worker only needs sendMail. */
export interface MailSender {
  sendMail(options: {
    to: string;
    subject: string;
    text?: string;
  }): Promise<{ success: boolean; error?: string | undefined }>;
}

export function channelFor(companyId: string, principalId: string): string {
  return `notif:${companyId}:${principalId}`;
}

export interface NotificationServiceDeps {
  uow: NotificationUnitOfWork;
  ticketStore: TicketStore;
  publisher: NotificationPublisher;
  /** Signer for the 30s single-use WS ticket (app.jwt.sign-equivalent). */
  signTicket: (claims: {
    sub: string;
    sid: string;
    companyId: string;
    jti: string;
    typ: string;
  }) => string;
  /** Re-validates session + principal status — same check REST auth runs. */
  buildActorContext: (
    claims: { sub: string; sid: string },
    opts?: { correlationId?: string },
  ) => Promise<ActorContext & { sessionId: string }>;
  /** Optional SMTP sender — absent means email deliveries are never claimed. */
  mailService?: MailSender;
  /** Trusted application origin (APP_BASE_URL) — email links are built from
   *  config, never from an incoming Host header. */
  appBaseUrl?: string;
  batchSize?: number;
  leaseMs?: number;
  now?: () => Date;
}

/** Safe realtime message — stable id for client dedupe, no sensitive values. */
export function realtimeMessage(n: Notification): string {
  return JSON.stringify({
    notificationId: n.id,
    eventType: n.eventType,
    title: n.title,
    resourceType: n.resourceType,
    resourceId: n.resourceId,
    createdAt: n.createdAt.toISOString(),
  });
}

export function encodeCursor(n: Notification): string {
  return Buffer.from(JSON.stringify({ createdAt: n.createdAt.toISOString(), id: n.id })).toString(
    'base64url',
  );
}

export function decodeCursor(cursor: string): InboxCursor | null {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString()) as InboxCursor;
    if (typeof parsed.createdAt !== 'string' || typeof parsed.id !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

const TITLES: Record<string, (s: Record<string, string>) => string> = {
  MACHINE_FUEL_LOW_STOCK_OPENED: (s) =>
    `Low diesel stock: ${s.storageName ?? s.storageCode ?? 'storage'} at ${s.balance ?? '?'} L (threshold ${s.threshold ?? '?'} L)`,
  MACHINE_FUEL_LOW_STOCK_REMINDER: (s) =>
    `Low diesel stock reminder: ${s.storageName ?? s.storageCode ?? 'storage'} at ${s.balance ?? '?'} L`,
  MACHINE_FUEL_LOW_STOCK_RESOLVED: (s) =>
    `Diesel stock recovered: ${s.storageName ?? s.storageCode ?? 'storage'} at ${s.balance ?? '?'} L`,
  MACHINE_FUEL_RECEIPT_POSTED: (s) =>
    `Diesel receipt posted: ${s.quantity ?? '?'} L into ${s.storageCode ?? 'storage'}`,
  MACHINE_FUEL_COUNT_VARIANCE: (s) =>
    `Diesel count variance ${s.variance ?? '?'} L at ${s.storageCode ?? 'storage'}`,
  MACHINE_FUEL_ADJUSTMENT_PROPOSED: (s) =>
    `Diesel ${s.kind ?? 'adjustment'} adjustment proposed: ${s.quantity ?? '?'} L at ${s.storageCode ?? 'storage'}`,
  MACHINE_FUEL_ADJUSTMENT_APPROVED: (s) =>
    `Diesel adjustment approved: ${s.kind ?? ''} ${s.quantity ?? '?'} L at ${s.storageCode ?? 'storage'}`,
  MACHINE_FUEL_ADJUSTMENT_REJECTED: () => 'Diesel adjustment rejected',
  MACHINE_FUEL_REVERSAL_PROPOSED: (s) =>
    `Diesel reversal proposed for ${s.targetEntry ?? 'ledger entry'}`,
  MACHINE_FUEL_REVERSAL_APPROVED: (s) =>
    `Diesel reversal approved for ${s.targetEntry ?? 'ledger entry'}`,
  MACHINE_FUEL_REVERSAL_REJECTED: () => 'Diesel reversal rejected',
  MACHINE_FUEL_TRANSFER_DISPATCHED: (s) =>
    `Diesel transfer dispatched: ${s.quantity ?? '?'} L from ${s.sourceCode ?? '?'} to ${s.destinationCode ?? '?'}`,
  MACHINE_FUEL_TRANSFER_RECEIVED: (s) =>
    `Diesel transfer received: ${s.quantity ?? '?'} L (outstanding ${s.outstanding ?? '0'} L)`,
  MACHINE_FUEL_TRANSFER_DISPUTED: () => 'Diesel transfer discrepancy recorded',
  MACHINE_FUEL_TRANSFER_CLOSED: (s) =>
    `Diesel transfer closed (loss accepted ${s.lossAccepted ?? '0'} L)`,
  MACHINE_FUEL_TRANSFER_RETURNED: (s) => `Diesel returned to source: ${s.quantity ?? '?'} L`,
  MACHINE_FUEL_TRANSFER_CANCELLED: () => 'Diesel transfer cancelled',
  MACHINE_FUEL_REQUEST_SUBMITTED: (s) =>
    `Diesel request submitted: ${s.quantity ?? '?'} L for ${s.machineCode ?? 'machine'} at ${s.storageCode ?? 'storage'}`,
  MACHINE_FUEL_REQUEST_DECIDED: (s) =>
    `Diesel request ${s.outcome === 'REJECTED' ? 'rejected' : `approved ${s.approvedQuantityLitres ?? '?'} L`}`,
  MACHINE_FUEL_REQUEST_CANCELLED: () => 'Diesel request cancelled',
  MACHINE_FUEL_REQUEST_FULFILLED: (s) =>
    `Diesel request fulfilled: ${s.issuedQuantityLitres ?? '?'} L issued for ${s.machineCode ?? 'machine'}`,
  MACHINE_FUEL_ISSUE_POSTED: (s) =>
    `Diesel issued: ${s.quantity ?? '?'} L to ${s.machineCode ?? 'machine'} at ${s.storageCode ?? 'storage'}`,
  MACHINE_FUEL_ISSUE_CONFIRMED: (s) =>
    `Diesel receipt confirmed: ${s.acknowledgedQuantityLitres ?? s.issuedQuantityLitres ?? '?'} L for ${s.issueCode ?? 'issue'}`,
  MACHINE_FUEL_ISSUE_DISPUTED: (s) =>
    `Diesel receipt disputed: issued ${s.issuedQuantityLitres ?? '?'} L, acknowledged ${s.acknowledgedQuantityLitres || '?'} L`,
  MACHINE_FUEL_DISPUTE_RESOLVED: (s) =>
    `Diesel dispute resolved (${s.resolution ?? 'resolution recorded'})`,
  MACHINE_FUEL_RETURN_RECORDED: (s) =>
    `Diesel ${s.kind === 'SUPPLIER_RETURN' ? 'return to supplier' : 'machine return'}: ${s.quantity ?? '?'} L at ${s.storageCode ?? 'storage'}`,
  MACHINE_FUEL_ISSUE_REVERSED: (s) => `Diesel issue reversed: ${s.issueCode ?? 'issue'}`,
  MACHINE_FUEL_EXTERNAL_FILL_RECORDED: (s) =>
    `External diesel fill recorded: ${s.quantityLitres ?? '?'} L for ${s.machineCode ?? 'machine'} (${s.sourceType ?? 'external'})`,
  MACHINE_FUEL_CONSUMPTION_COMPUTED: (s) =>
    `Fuel consumption computed for ${s.machineCode ?? 'machine'}: ${s.consumptionLitres != null && s.consumptionLitres !== '' ? s.consumptionLitres + ' L' : 'unavailable'} (${s.method ?? 'cycle'})`,
  MACHINE_FUEL_CONSUMPTION_VARIANCE_FLAGGED: (s) =>
    `Fuel consumption variance review requested for ${s.machineCode ?? 'machine'} — an investigation trigger, not an accusation`,
  MACHINE_FUEL_RECONCILIATION_OPENED: (s) =>
    `Fuel reconciliation case opened: ${s.quantityLitres ?? '?'} L declared dispensed at ${s.storageCode ?? 'storage'}`,
  MACHINE_FUEL_RECONCILIATION_RESOLVED: (s) =>
    `Fuel reconciliation case resolved (${s.resolution ?? 'recorded'}) at ${s.storageCode ?? 'storage'}`,
  WORKFLOW_TRANSITIONED: (s) => `Workflow ${s.action ?? 'moved'} → ${s.toState ?? '?'}`,
  APPROVAL_TASK_OPENED: (s) => `Approval stage ${s.stageKey ?? ''} opened`.trim(),
  APPROVAL_TASK_DECIDED: (s) => `Approval ${s.outcome ?? 'decided'}`,
  DOCUMENT_APPROVED: () => 'Document approved',
  DOCUMENT_REJECTED: () => 'Document rejected',
  LEAVE_REQUEST_SUBMITTED: (s) => `New leave request: ${s.leaveType ?? 'leave'}`,
  LEAVE_REQUEST_RESUBMITTED: (s) => `Leave request resubmitted: ${s.leaveType ?? 'leave'}`,
  LEAVE_REQUEST_APPROVED: (s) => `Leave request approved: ${s.leaveType ?? 'leave'}`,
  LEAVE_REQUEST_REJECTED: (s) => `Leave request rejected: ${s.leaveType ?? 'leave'}`,
  LEAVE_REQUEST_RETURNED: (s) => `Leave request returned for correction: ${s.leaveType ?? 'leave'}`,
  LEAVE_REQUEST_CANCELLED: (s) => `Leave request cancelled: ${s.leaveType ?? 'leave'}`,
  SITE_WALLET_CREATED: () => 'Site wallet created',
  WALLET_FUNDING_SUBMITTED: (s) => `Funding request submitted (attempt ${s.attemptNo ?? '?'})`,
  WALLET_FUNDING_APPROVED: () => 'Funding request approved',
  WALLET_FUNDING_REJECTED: () => 'Funding request rejected',
  WALLET_FUNDING_RETURNED: () => 'Funding request returned for correction',
  WALLET_FUNDING_CANCELLED: () => 'Funding request cancelled',
  WALLET_FUNDING_REDUCED: () => 'Funding approved amount reduced',
  WALLET_TRANSFER_RECORDED: () => 'Wallet transfer recorded',
  WALLET_TRANSFER_CANCELLED: () => 'Wallet transfer cancelled',
  WALLET_RECEIPT_CONFIRMED: () => 'Wallet receipt confirmed',
  WALLET_RECEIPT_DISPUTED: () => 'Wallet receipt discrepancy',
  WALLET_DISPUTE_RESOLVED: () => 'Wallet dispute resolved',
  WALLET_REQUEST_CLOSED_SHORT: () => 'Funding request closed short',
  WALLET_EXPENSE_POSTED: () => 'Wallet expense posted',
  WALLET_VOUCHER_CREATED: () => 'Cash voucher generated',
  WALLET_VOUCHER_SIGNED: () => 'Signed voucher attached',
  WALLET_DOCUMENT_LINKED: () => 'Wallet evidence linked',
  WALLET_REVERSAL_REQUESTED: () => 'Reversal requested',
  WALLET_ENTRY_REVERSED: () => 'Ledger entry reversed',
  TVT_REMINDER_DUE: (s) =>
    `TVT Reminder: ${s.title ?? 'Toolbox Talk'} at ${s.siteName ?? 'site'} in ${s.leadMinutes ?? '15'} mins (${s.tvtTime ?? ''})`.trim(),
  LABOUR_ONBOARDING_REMINDER: (s) =>
    `Onboarding Pending (${s.missingCount ?? '0'}): ${s.workerName ?? 'Worker'} at ${s.siteName ?? 'site'} — ${s.missingLabels ?? ''}`.trim(),
  CONTRACTOR_ONBOARDING_REMINDER: (s) =>
    `Contractor Onboarding Pending (${s.missingCount ?? '0'}): ${s.contractorName ?? 'Contractor'} — ${s.missingLabels ?? ''}`.trim(),
  ONBOARDING_DAILY_DIGEST: (s) =>
    `Daily Onboarding Digest (${s.siteName ?? 'site'}): ${s.incompleteWorkers ?? '0'} worker(s), ${s.incompleteContractors ?? '0'} contractor(s) pending`.trim(),
  TVT_SESSION_REMINDER: (s) =>
    `Toolbox Talk: ${s.title ?? 'Toolbox Talk'} at ${s.siteName ?? 'site'} starts at ${s.startTime ?? ''} (${s.localDate ?? ''})`.trim(),
  ATTENDANCE_CLOCK_IN_REMINDER: (s) =>
    `Clock-in reminder (${s.businessDate ?? 'today'}): please clock in to start your shift`,
  // Hazard lifecycle — hazardTitle + toStatus are the only summary fields the
  // emitter sends; descriptions/GPS/notes/linked-person data never reach here.
  SAFETY_HAZARD_SUBMITTED: (s) => `Hazard reported: ${s.hazardTitle ?? 'safety hazard'}`,
  SAFETY_HAZARD_ACCEPTED: (s) => `Hazard claimed: ${s.hazardTitle ?? 'safety hazard'}`,
  SAFETY_HAZARD_ASSIGNED: (s) =>
    `Hazard assigned to a responder: ${s.hazardTitle ?? 'safety hazard'}`,
  SAFETY_HAZARD_PROGRESS: (s) => `Hazard work started: ${s.hazardTitle ?? 'safety hazard'}`,
  SAFETY_HAZARD_RESOLUTION_SUBMITTED: (s) =>
    `Hazard resolution submitted: ${s.hazardTitle ?? 'safety hazard'}`,
  SAFETY_HAZARD_RETURNED: (s) => `Hazard resolution returned: ${s.hazardTitle ?? 'safety hazard'}`,
  SAFETY_HAZARD_CLOSED: (s) => `Hazard closed: ${s.hazardTitle ?? 'safety hazard'}`,
  SAFETY_HAZARD_REOPENED: (s) => `Hazard reopened: ${s.hazardTitle ?? 'safety hazard'}`,
  // Daily site safety records — summary carries status/workDate only, never
  // checklist values or free-text observations.
  SAFETY_RECORD_SUBMITTED: (s) => `Daily safety record submitted (${s.workDate ?? ''})`.trim(),
  SAFETY_RECORD_ACKNOWLEDGED: (s) =>
    `Daily safety record under review (${s.workDate ?? ''})`.trim(),
  SAFETY_RECORD_ACTION_ASSIGNED: (s) =>
    `Corrective action assigned on daily safety record (${s.workDate ?? ''})`.trim(),
  SAFETY_RECORD_RETURNED: (s) =>
    `Daily safety record returned for correction (${s.workDate ?? ''})`.trim(),
  SAFETY_RECORD_RESUBMITTED: (s) => `Daily safety record resubmitted (${s.workDate ?? ''})`.trim(),
  SAFETY_RECORD_ACCEPTED: (s) => `Daily safety record accepted (${s.workDate ?? ''})`.trim(),
  MACHINE_SUBMITTED: (s) => `Machine registration submitted (${s.machineCode ?? ''})`.trim(),
  MACHINE_RETURNED: (s) =>
    `Machine registration returned for correction (${s.machineCode ?? ''})`.trim(),
  MACHINE_REGISTERED: (s) => `Machine registered (${s.machineCode ?? ''})`.trim(),
  // Machine Health B1 — titles carry machine/report codes only, never
  // finding content, damage descriptions, or answer values.
  MACHINE_INSPECTION_TASK_PUBLISHED: (s) =>
    `Inspection task published (${s.machineCode ?? ''})`.trim(),
  MACHINE_INSPECTION_TASK_ASSIGNED: (s) =>
    `Inspection task assigned to you (${s.machineCode ?? ''})`.trim(),
  MACHINE_INSPECTION_TASK_UNASSIGNED_NOTIFY: (s) =>
    `Inspection task reassigned away (${s.machineCode ?? ''})`.trim(),
  MACHINE_INSPECTION_TASK_CANCELLED: (s) =>
    `Inspection task cancelled (${s.machineCode ?? ''})`.trim(),
  MACHINE_INSPECTION_ESCALATED: (s) =>
    `Inspection task escalated — unassigned (${s.machineCode ?? ''})`.trim(),
  MACHINE_INSPECTION_REPORT_SUBMITTED: (s) =>
    `Inspection report submitted for review (${s.machineCode ?? ''})`.trim(),
  MACHINE_INSPECTION_REPORT_RETURNED: (s) =>
    `Inspection report returned for correction (${s.machineCode ?? ''})`.trim(),
  MACHINE_INSPECTION_REPORT_ACCEPTED: (s) =>
    `Inspection report accepted (${s.machineCode ?? ''})`.trim(),
  MACHINE_INSPECTION_REPORT_REINSPECTION_REQUIRED: (s) =>
    `Re-inspection required (${s.machineCode ?? ''})`.trim(),
  MACHINE_DAMAGE_REPORTED: (s) => `Machine damage reported (${s.machineCode ?? ''})`.trim(),
  MACHINE_DAMAGE_CRITICAL: (s) =>
    `CRITICAL machine damage — protective hold applied (${s.machineCode ?? ''})`.trim(),
  MACHINE_SAFETY_HOLD_APPLIED: (s) => `Safety hold applied (${s.machineCode ?? ''})`.trim(),
  MACHINE_GARAGE_PLACED: (s) => `Machine placed in garage/workshop (${s.machineCode ?? ''})`.trim(),
  MACHINE_GARAGE_RELEASED: (s) =>
    `Machine placement closed — holds and clearance unaffected (${s.machineCode ?? ''})`.trim(),
  // Machine Health B2-3/B3 — reminder, escalation, examination, and expiry
  // titles. Identical sensitivity rule: machine codes and types only.
  MACHINE_INSPECTION_DUE_SOON: (s) => `Inspection due soon (${s.machineCode ?? ''})`.trim(),
  MACHINE_INSPECTION_OVERDUE: (s) => `Inspection overdue (${s.machineCode ?? ''})`.trim(),
  MACHINE_EXTERNAL_EXAM_EXPIRING: (s) =>
    `External examination expiring (${s.machineCode ?? ''})`.trim(),
  MACHINE_EXTERNAL_EXAM_EXPIRED: (s) =>
    `External examination expired (${s.machineCode ?? ''})`.trim(),
  MACHINE_OPERATIONAL_DOCUMENT_EXPIRED: (s) =>
    `Machine document expired (${s.machineCode ?? ''})`.trim(),
  // Machine Booking M2 — request lifecycle. Codes/ids only, never work text.
  MACHINE_REQUEST_SUBMITTED: (s) => `Machinery request submitted (${s.requestCode ?? ''})`.trim(),
  MACHINE_REQUEST_CANCELLED: (s) => `Machinery request cancelled (${s.requestCode ?? ''})`.trim(),
  // Machine Booking M3 — review decisions and confirmed reservations.
  MACHINE_REQUEST_ACCEPTED: (s) => `Machinery request accepted (${s.requestCode ?? ''})`.trim(),
  MACHINE_REQUEST_REJECTED: (s) => `Machinery request rejected (${s.requestCode ?? ''})`.trim(),
  MACHINE_REQUEST_ON_HOLD: (s) => `Machinery request on hold (${s.requestCode ?? ''})`.trim(),
  MACHINE_REQUEST_RESUMED: (s) => `Machinery request resumed (${s.requestCode ?? ''})`.trim(),
  MACHINE_REQUEST_CLARIFICATION_REQUIRED: (s) =>
    `Machinery request needs clarification (${s.requestCode ?? ''})`.trim(),
  MACHINE_REQUEST_CLARIFICATION_ANSWERED: (s) =>
    `Machinery request clarification answered (${s.requestCode ?? ''})`.trim(),
  MACHINE_REQUEST_ALTERNATIVE_PROPOSED: (s) =>
    `Machinery alternative proposed (${s.requestCode ?? ''})`.trim(),
  MACHINE_REQUEST_ALTERNATIVE_DECIDED: (s) =>
    `Machinery alternative decided (${s.requestCode ?? ''})`.trim(),
  MACHINE_ALLOCATION_CANCELLED: (s) =>
    `Machinery reservation cancelled (${s.allocationCode ?? ''})`.trim(),
  MACHINE_ALLOCATION_HANDED_OVER: (s) => `Machinery handed over (${s.allocationCode ?? ''})`.trim(),
  MACHINE_ALLOCATION_WORK_STARTED: (s) =>
    `Machinery work started (${s.allocationCode ?? ''})`.trim(),
  MACHINE_ALLOCATION_WORK_FINISHED: (s) =>
    `Machinery work finished (${s.allocationCode ?? ''})`.trim(),
  MACHINE_ALLOCATION_RETURN_SUBMITTED: (s) =>
    `Machinery return submitted (${s.allocationCode ?? ''})`.trim(),
  MACHINE_ALLOCATION_RETURN_CONFIRMED: (s) =>
    `Machinery return confirmed (${s.allocationCode ?? ''})`.trim(),
  MACHINE_ALLOCATION_RELEASED: (s) =>
    `Machinery reservation released (${s.allocationCode ?? ''})`.trim(),
  MACHINE_ALLOCATION_NO_SHOW: (s) => `Machinery booking no-show (${s.allocationCode ?? ''})`.trim(),
  MACHINE_ALLOCATION_EXTENSION_REQUESTED: (s) =>
    `Machinery extension requested (${s.allocationCode ?? ''})`.trim(),
  MACHINE_ALLOCATION_EXTENSION_DECIDED: (s) =>
    `Machinery extension decided (${s.allocationCode ?? ''})`.trim(),
  MACHINE_ALLOCATION_RESCHEDULED: (s) =>
    `Machinery reservation rescheduled (${s.allocationCode ?? ''})`.trim(),
  MACHINE_ALLOCATION_OPERATOR_ASSIGNED: (s) =>
    `Machinery operator assigned (${s.allocationCode ?? ''})`.trim(),
  MACHINE_ALLOCATION_OPERATOR_REASSIGNED: (s) =>
    `Machinery operator reassigned (${s.allocationCode ?? ''})`.trim(),
  MACHINE_ALLOCATION_OPERATOR_UNASSIGNED: (s) =>
    `Machinery operator unassigned (${s.allocationCode ?? ''})`.trim(),
  MACHINE_OPERATOR_MANAGED_REGISTERED: (s) =>
    `Managed operator registered (${s.employeeCode ?? s.employeeId ?? ''})`.trim(),
  // Machine Booking M5 — monitoring + reminder automation.
  MACHINE_REQUEST_EXPIRED: (s) => `Machinery request expired (${s.requestCode ?? ''})`.trim(),
  MACHINE_ALLOCATION_REMINDER_HANDOVER_UPCOMING: (s) =>
    `Machinery handover due soon (${s.allocationCode ?? ''})`.trim(),
  MACHINE_ALLOCATION_REMINDER_RETURN_DUE: (s) =>
    `Machinery return due soon (${s.allocationCode ?? ''})`.trim(),
  MACHINE_ALLOCATION_REMINDER_WORK_FINISHED_PENDING: (s) =>
    `Machinery return not yet submitted (${s.allocationCode ?? ''})`.trim(),
  MACHINE_ALLOCATION_REMINDER_RETURN_CONFIRM_PENDING: (s) =>
    `Machinery return awaiting confirmation (${s.allocationCode ?? ''})`.trim(),
  MACHINE_ALLOCATION_REMINDER_LATE_RETURN: (s) =>
    `Machinery return overdue (${s.allocationCode ?? ''})`.trim(),
  MACHINE_ALLOCATION_SAFETY_DISRUPTION: (s) =>
    `Machinery booking affected by safety hold (${s.allocationCode ?? ''})`.trim(),
  MACHINE_AVAILABILITY_CHANGED: (s) =>
    `Machine availability changed (${s.machineCode ?? s.machineId ?? ''})`.trim(),
  // Machine Work Evidence M6 — report submissions, reviews, delegation.
  MACHINE_PRE_WORK_REPORT_SUBMITTED: (s) =>
    `Machinery pre-work report submitted (${s.allocationCode ?? ''})`.trim(),
  MACHINE_COMPLETION_REPORT_SUBMITTED: (s) =>
    `Machinery completion report submitted (${s.allocationCode ?? ''})`.trim(),
  MACHINE_COMPLETION_REVIEW_ACCEPT_AND_CLOSE: (s) =>
    `Machinery completion accepted (${s.allocationCode ?? ''})`.trim(),
  MACHINE_COMPLETION_REVIEW_RETURN_FOR_CORRECTION: (s) =>
    `Machinery completion returned for correction (${s.allocationCode ?? ''})`.trim(),
  MACHINE_COMPLETION_REVIEW_DISPUTE_OPENED: (s) =>
    `Machinery completion disputed (${s.allocationCode ?? ''})`.trim(),
  MACHINE_COMPLETION_DISPUTE_ACCEPT: (s) =>
    `Machinery dispute resolved — accepted (${s.allocationCode ?? ''})`.trim(),
  MACHINE_COMPLETION_DISPUTE_REQUIRE_CORRECTION: (s) =>
    `Machinery dispute resolved — correction required (${s.allocationCode ?? ''})`.trim(),
  MACHINE_COMPLETION_DELEGATE_APPOINTED: (s) =>
    `Machinery review delegation (${s.allocationCode ?? ''})`.trim(),
  MACHINE_ALLOCATION_REMINDER_REVIEW_PENDING: (s) =>
    `Machinery completion review pending (${s.allocationCode ?? ''})`.trim(),
  MACHINE_ALLOCATION_ADJUSTMENT_PROPOSED: (s) =>
    `Machinery slot adjustment proposed (${s.allocationCode ?? ''})`.trim(),
  MACHINE_ALLOCATION_ADJUSTMENT_APPROVED: (s) =>
    `Machinery slot adjustment approved (${s.allocationCode ?? ''})`.trim(),
  MACHINE_ALLOCATION_ADJUSTMENT_REJECTED: (s) =>
    `Machinery slot adjustment rejected (${s.allocationCode ?? ''})`.trim(),
  SAFETY_HAZARD_UPDATED: (s) => `Hazard updated: ${s.hazardTitle ?? 'safety hazard'}`,
};

function titleFor(eventType: string, summary: Record<string, string>): string {
  return (TITLES[eventType] ?? (() => eventType))(summary);
}

/** Delivery-time access revalidation — registered per aggregateType by the
 *  owning domain service. Returning false drops the recipient entirely: no
 *  inbox row, no email intent, no realtime frame. This closes the revocation
 *  window between event emission and relay delivery. */
export type NotificationAccessRevalidator = (
  companyId: string,
  aggregateId: string,
  recipientPrincipalId: string,
) => Promise<boolean>;

export class NotificationService {
  private readonly now: () => Date;
  private readonly batchSize: number;
  private readonly leaseMs: number;
  private readonly accessRevalidators = new Map<string, NotificationAccessRevalidator>();

  constructor(private readonly deps: NotificationServiceDeps) {
    this.now = deps.now ?? (() => new Date());
    this.batchSize = deps.batchSize ?? 50;
    this.leaseMs = deps.leaseMs ?? 5 * 60_000;
  }

  /** Register a delivery-time revalidator for one aggregateType. Read per
   *  batch, so registration order against worker startup does not matter. */
  registerAccessRevalidator(
    aggregateType: string,
    revalidator: NotificationAccessRevalidator,
  ): void {
    this.accessRevalidators.set(aggregateType, revalidator);
  }

  /** Recipients who still hold access right now — fail-closed: a revalidator
   *  error treats the recipient as revoked (never deliver on doubt). */
  private async filterRevalidated(
    aggregateType: string,
    companyId: string,
    aggregateId: string,
    recipientIds: string[],
  ): Promise<Set<string>> {
    const revalidator = this.accessRevalidators.get(aggregateType);
    if (revalidator === undefined || recipientIds.length === 0) {
      return new Set(recipientIds);
    }
    const verdicts = await Promise.all(
      recipientIds.map(async (rid) => {
        try {
          return (await revalidator(companyId, aggregateId, rid)) ? rid : null;
        } catch {
          return null;
        }
      }),
    );
    return new Set(verdicts.filter((v): v is string => v !== null));
  }

  // ------------------------------------------------------------ REST surface

  /** Company membership = ≥1 active RoleAssignment in that company. */
  async verifyMembership(principalId: string, companyId: string): Promise<void> {
    await this.deps.uow.run(async (repos) => {
      const count = await repos.assignments.countActive(principalId, companyId, this.now());
      if (count === 0) throw new NotCompanyMemberError();
    });
  }

  private async assertMembership(
    repos: { assignments: { countActive(p: string, c: string, n: Date): Promise<number> } },
    actor: ActorContext,
    companyId: string,
  ): Promise<void> {
    if (actor.actorType !== 'USER') throw new AccessDeniedError('user actor required');
    const count = await repos.assignments.countActive(actor.actorId, companyId, this.now());
    if (count === 0) throw new NotCompanyMemberError();
  }

  /** Session revalidation for socket auth — same live check as REST. */
  async revalidateActor(sub: string, sid: string): Promise<ActorContext & { sessionId: string }> {
    return this.deps.buildActorContext({ sub, sid });
  }

  async list(
    actor: ActorContext,
    companyId: string,
    filter?: InboxListFilter,
  ): Promise<{ notifications: Notification[]; nextCursor: string | null }> {
    const limit = Math.min(filter?.limit ?? DEFAULT_LIMIT, MAX_LIMIT);
    const rows = await this.deps.uow.run(async (repos) => {
      await this.assertMembership(repos, actor, companyId);
      const decoded = filter?.cursor !== undefined ? decodeCursor(filter.cursor) : null;
      return repos.notifications.listInbox(companyId, actor.actorId, {
        ...(decoded !== null
          ? { cursor: { createdAt: new Date(decoded.createdAt), id: decoded.id } }
          : {}),
        ...(filter?.unreadOnly !== undefined ? { unreadOnly: filter.unreadOnly } : {}),
        limit: limit + 1,
      });
    });
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      notifications: page,
      nextCursor: rows.length > limit && last !== undefined ? encodeCursor(last) : null,
    };
  }

  async markRead(actor: ActorContext, companyId: string, id: string): Promise<Notification> {
    return this.deps.uow.run(async (repos) => {
      await this.assertMembership(repos, actor, companyId);
      const row = await repos.notifications.findById(companyId, id);
      if (row?.recipientPrincipalId !== actor.actorId) {
        throw new OrgEntityNotFoundError('NOTIFICATION');
      }
      return repos.notifications.markRead(companyId, id, actor.actorId, this.now(), row.version);
    });
  }

  /** Unread count for the authenticated recipient only — the app badge. */
  async unreadCount(actor: ActorContext, companyId: string): Promise<number> {
    return this.deps.uow.run(async (repos) => {
      await this.assertMembership(repos, actor, companyId);
      return repos.notifications.countUnread(companyId, actor.actorId);
    });
  }

  /** Marks all unread notifications for the authenticated recipient in this company as read. */
  async markAllRead(
    actor: ActorContext,
    companyId: string,
  ): Promise<{ updatedCount: number; readAt: Date }> {
    const at = this.now();
    return this.deps.uow.run(async (repos) => {
      await this.assertMembership(repos, actor, companyId);
      const updatedCount = await repos.notifications.markAllRead(companyId, actor.actorId, at);
      return { updatedCount, readAt: at };
    });
  }

  // ------------------------------------------------------------ ticket flow

  /** Issue a 30s single-use ticket — binds the verified company at issue. */
  async issueTicket(
    actor: ActorContext & { sessionId: string },
    companyId: string,
  ): Promise<NotificationTicket> {
    await this.deps.uow.run((repos) => this.assertMembership(repos, actor, companyId));
    const jti = randomUUID();
    await this.deps.ticketStore.issue(jti, TICKET_TTL_SECONDS);
    const ticket = this.deps.signTicket({
      sub: actor.actorId,
      sid: actor.sessionId,
      companyId,
      jti,
      typ: TICKET_TYPE,
    });
    return { ticket, expiresInSeconds: TICKET_TTL_SECONDS };
  }

  /**
   * Consume a ticket — atomic single use. Returns the verified actor + company
   * for the socket bind. Session/principal revalidated live.
   */
  async consumeTicket(claims: {
    sub: string;
    sid: string;
    companyId: string;
    jti: string;
  }): Promise<ActorContext & { sessionId: string }> {
    const consumed = await this.deps.ticketStore.consume(claims.jti);
    if (!consumed) throw new NotificationTicketError('expired or already used');
    return this.deps.buildActorContext({ sub: claims.sub, sid: claims.sid });
  }

  /** Socket revalidation at a bounded interval — same live check as connect. */
  async revalidate(sub: string, sid: string): Promise<boolean> {
    try {
      await this.deps.buildActorContext({ sub, sid });
      return true;
    } catch {
      return false;
    }
  }

  // ------------------------------------------------------------- relay core

  /**
   * One batch: claim (leased) → durable inbox rows + DONE → publish → mark.
   * Rollback safety: a failed tx2 leaves events PROCESSING until lease expiry,
   * then the sweeper returns them to PENDING; dedupe makes redelivery safe.
   */
  async processBatch(): Promise<{ claimed: number; delivered: number; published: number }> {
    const now = this.now();
    const leaseUntil = new Date(now.getTime() + this.leaseMs);
    const claimed = await this.deps.uow.run((repos) =>
      repos.outbox.claim(now, leaseUntil, this.batchSize),
    );
    if (claimed.length === 0) return { claimed: 0, delivered: 0, published: 0 };

    let deliveredIds: string[] = [];
    try {
      deliveredIds = await this.deps.uow.run(async (repos) => {
        const ids: string[] = [];
        for (const ev of claimed) {
          const payload = ev.payload as {
            recipientPrincipalIds?: string[];
            summary?: Record<string, string>;
            titles?: Record<string, string>;
            emails?: Record<string, { subject: string; bodyText: string; appPath?: string }>;
          };
          // Delivery-time revalidation — emit-time eligibility is necessary
          // but not sufficient: membership, leadership, and audience can be
          // revoked while the event waits in the outbox. Aggregates without a
          // registered revalidator deliver exactly as before.
          const recipients = await this.filterRevalidated(
            ev.aggregateType,
            ev.companyId,
            ev.aggregateId,
            payload.recipientPrincipalIds ?? [],
          );
          const summary = payload.summary ?? {};
          const sharedTitle = titleFor(ev.eventType, summary);
          await repos.notifications.createManySkipping(
            [...recipients].map((rid) => ({
              companyId: ev.companyId,
              recipientPrincipalId: rid,
              eventType: ev.eventType,
              title: payload.titles?.[rid] ?? sharedTitle,
              resourceType: ev.aggregateType,
              resourceId: ev.aggregateId,
              eventKey: ev.eventKey,
            })),
          );
          // Durable email intents — same tx as inbox rows so a committed
          // notification can never lose its email, and dedupe keys make
          // outbox replays idempotent. Recipients without a verified
          // (EMAIL-type) loginId are recorded SKIPPED, never sent.
          const emailRecipients = Object.keys(payload.emails ?? {}).filter((rid) =>
            recipients.has(rid),
          );
          if (emailRecipients.length > 0) {
            const verified = await repos.principals.findVerifiedEmailAddresses(emailRecipients);
            await repos.emailDeliveries.createManySkipping(
              emailRecipients.map((rid) => {
                const mail = payload.emails?.[rid];
                const toAddress = verified.get(rid) ?? null;
                return {
                  companyId: ev.companyId,
                  recipientPrincipalId: rid,
                  eventKey: ev.eventKey,
                  toAddress,
                  subject: mail?.subject ?? ev.eventType,
                  bodyText: mail?.bodyText ?? '',
                  appPath: mail?.appPath ?? null,
                  status: toAddress !== null ? 'PENDING' : 'SKIPPED',
                  skipReason: toAddress !== null ? null : SKIP_NO_VERIFIED_ADDRESS,
                };
              }),
            );
          }
          ids.push(ev.id);
        }
        await repos.outbox.markDone(ids, now);
        return ids;
      });
    } catch (error) {
      // Separate tx per event so backoff persists past the delivery rollback.
      const lastError = error instanceof Error ? error.message : 'delivery failed';
      await this.deps.uow.run(async (repos) => {
        for (const c of claimed) {
          const next = c.attempts + 1;
          const dead = next >= MAX_ATTEMPTS;
          await repos.outbox.recordFailure(c.id, {
            lastError,
            dead,
            nextAttemptAt: new Date(this.now().getTime() + BASE_BACKOFF_MS * 2 ** c.attempts),
          });
        }
      });
      return { claimed: claimed.length, delivered: 0, published: 0 };
    }

    // Publish only rows that are durable but unpublished — a crash between
    // commit and publish is recovered by the sweep on the same query.
    const keys = claimed.map((c) => c.eventKey);
    const unpublished = await this.deps.uow.run((repos) =>
      repos.notifications.findUnpublished(keys, this.batchSize * 10),
    );
    const published = await this.publishAll(unpublished);
    return { claimed: claimed.length, delivered: deliveredIds.length, published };
  }

  private async publishAll(rows: Notification[]): Promise<number> {
    let published = 0;
    for (const n of rows) {
      try {
        await this.deps.publisher.publish(
          channelFor(n.companyId, n.recipientPrincipalId),
          realtimeMessage(n),
        );
        // A publish with zero subscribers still counts as published — the
        // inbox row is durable; offline users resync on reconnect.
        await this.deps.uow.run((repos) => repos.notifications.setPublished([n.id], this.now()));
        published += 1;
      } catch {
        // leave publishedAt null — sweep retries; inbox remains the truth
      }
    }
    return published;
  }

  /** Periodic sweep: reclaim expired leases + republish unpublished rows. */
  async sweep(): Promise<{ reclaimed: number; republished: number }> {
    const [reclaimed, reclaimedEmails] = await Promise.all([
      this.deps.uow.run((repos) => repos.outbox.reclaimExpiredLeases(this.now())),
      this.deps.uow.run((repos) => repos.emailDeliveries.reclaimExpiredLeases(this.now())),
    ]);
    const stale = await this.deps.uow.run((repos) =>
      repos.notifications.listUnpublishedAll(this.batchSize * 10),
    );
    const republished = await this.publishAll(stale);
    return { reclaimed: reclaimed + reclaimedEmails, republished };
  }

  // ---------------------------------------------------------- email delivery

  /**
   * One email batch: claim (leased) → send → mark SENT or record backoff.
   * Send happens strictly after the durable row exists — a crash mid-send is
   * recovered by lease expiry + claim replay; dedupe keys keep replays from
   * enqueueing a second row. Per-row failures are recorded in a separate tx
   * so backoff persists past any rollback. A mail failure never touches the
   * leave decision or the inbox row.
   */
  async processEmailBatch(): Promise<{
    claimed: number;
    sent: number;
    failed: number;
  }> {
    if (this.deps.mailService === undefined) return { claimed: 0, sent: 0, failed: 0 };
    const now = this.now();
    const leaseUntil = new Date(now.getTime() + this.leaseMs);
    const claimed = await this.deps.uow.run((repos) =>
      repos.emailDeliveries.claim(now, leaseUntil, this.batchSize),
    );
    if (claimed.length === 0) return { claimed: 0, sent: 0, failed: 0 };

    let sent = 0;
    let failed = 0;
    for (const d of claimed) {
      const ok = await this.sendDelivery(d);
      if (ok) sent += 1;
      else failed += 1;
    }
    return { claimed: claimed.length, sent, failed };
  }

  private async sendDelivery(d: NotificationEmailDelivery): Promise<boolean> {
    if (d.toAddress === null) {
      await this.deps.uow.run((repos) =>
        repos.emailDeliveries.recordFailure(d.id, {
          lastError: SKIP_NO_VERIFIED_ADDRESS,
          dead: true,
        }),
      );
      return false;
    }
    const link =
      d.appPath !== null && this.deps.appBaseUrl !== undefined
        ? `${this.deps.appBaseUrl.replace(/\/$/, '')}${d.appPath}`
        : null;
    const text = link !== null ? `${d.bodyText}\n\nView: ${link}` : d.bodyText;
    try {
      const result = await this.deps.mailService?.sendMail({
        to: d.toAddress,
        subject: d.subject,
        text,
      });
      if (result?.success === true) {
        await this.deps.uow.run((repos) => repos.emailDeliveries.markSent(d.id, this.now()));
        return true;
      }
      await this.deps.uow.run((repos) =>
        repos.emailDeliveries.recordFailure(d.id, {
          lastError: result?.error ?? 'send failed',
          dead: d.attempts + 1 >= EMAIL_MAX_ATTEMPTS,
          nextAttemptAt: new Date(this.now().getTime() + EMAIL_BASE_BACKOFF_MS * 2 ** d.attempts),
        }),
      );
      return false;
    } catch (error) {
      const lastError = error instanceof Error ? error.message : 'send failed';
      await this.deps.uow.run((repos) =>
        repos.emailDeliveries.recordFailure(d.id, {
          lastError,
          dead: d.attempts + 1 >= EMAIL_MAX_ATTEMPTS,
          nextAttemptAt: new Date(this.now().getTime() + EMAIL_BASE_BACKOFF_MS * 2 ** d.attempts),
        }),
      );
      return false;
    }
  }
}
