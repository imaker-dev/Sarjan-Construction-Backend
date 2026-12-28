import type { Notification, NotificationEmailDelivery, OutboxEvent } from '@prisma/client';

export const EVT_WORKFLOW_TRANSITIONED = 'WORKFLOW_TRANSITIONED';
export const EVT_APPROVAL_TASK_OPENED = 'APPROVAL_TASK_OPENED';
export const EVT_APPROVAL_TASK_DECIDED = 'APPROVAL_TASK_DECIDED';
export const EVT_DOCUMENT_APPROVED = 'DOCUMENT_APPROVED';
export const EVT_DOCUMENT_REJECTED = 'DOCUMENT_REJECTED';

// Hazard lifecycle — emitted inside the hazard transaction; recipients are
// re-resolved against current scope/boundary at emit time, never stored.
export const EVT_SAFETY_HAZARD_SUBMITTED = 'SAFETY_HAZARD_SUBMITTED';
export const EVT_SAFETY_HAZARD_ACCEPTED = 'SAFETY_HAZARD_ACCEPTED';
export const EVT_SAFETY_HAZARD_ASSIGNED = 'SAFETY_HAZARD_ASSIGNED';
export const EVT_SAFETY_HAZARD_PROGRESS = 'SAFETY_HAZARD_PROGRESS';
export const EVT_SAFETY_HAZARD_RESOLUTION_SUBMITTED = 'SAFETY_HAZARD_RESOLUTION_SUBMITTED';
export const EVT_SAFETY_HAZARD_RETURNED = 'SAFETY_HAZARD_RETURNED';
export const EVT_SAFETY_HAZARD_CLOSED = 'SAFETY_HAZARD_CLOSED';
export const EVT_SAFETY_HAZARD_REOPENED = 'SAFETY_HAZARD_REOPENED';
export const EVT_SAFETY_HAZARD_UPDATED = 'SAFETY_HAZARD_UPDATED';

// Daily site safety records — emitted inside the record transaction;
// recipients are re-resolved against current scope/boundary at emit time.
export const EVT_SAFETY_RECORD_SUBMITTED = 'SAFETY_RECORD_SUBMITTED';
export const EVT_SAFETY_RECORD_ACKNOWLEDGED = 'SAFETY_RECORD_ACKNOWLEDGED';
export const EVT_SAFETY_RECORD_ACTION_ASSIGNED = 'SAFETY_RECORD_ACTION_ASSIGNED';
export const EVT_SAFETY_RECORD_RETURNED = 'SAFETY_RECORD_RETURNED';
export const EVT_SAFETY_RECORD_RESUBMITTED = 'SAFETY_RECORD_RESUBMITTED';
export const EVT_SAFETY_RECORD_ACCEPTED = 'SAFETY_RECORD_ACCEPTED';

// Machine onboarding lifecycle — payloads are ids/status/codes only, never
// machine values, financial terms, or document content.
export const EVT_MACHINE_SUBMITTED = 'MACHINE_SUBMITTED';
export const EVT_MACHINE_RETURNED = 'MACHINE_RETURNED';
export const EVT_MACHINE_REGISTERED = 'MACHINE_REGISTERED';

// Machine Health Phase B1 — inspection execution. Payloads are ids/status/
// codes only — never answer content, photos, free-text damage descriptions,
// or financial values. Recipients are re-resolved at delivery time.
export const EVT_MACHINE_INSPECTION_TASK_PUBLISHED = 'MACHINE_INSPECTION_TASK_PUBLISHED';
export const EVT_MACHINE_INSPECTION_TASK_ASSIGNED = 'MACHINE_INSPECTION_TASK_ASSIGNED';
export const EVT_MACHINE_INSPECTION_TASK_UNASSIGNED_NOTIFY = 'MACHINE_INSPECTION_TASK_UNASSIGNED_NOTIFY';
export const EVT_MACHINE_INSPECTION_TASK_CANCELLED = 'MACHINE_INSPECTION_TASK_CANCELLED';
export const EVT_MACHINE_INSPECTION_ESCALATED = 'MACHINE_INSPECTION_ESCALATED';
export const EVT_MACHINE_INSPECTION_REPORT_SUBMITTED = 'MACHINE_INSPECTION_REPORT_SUBMITTED';
export const EVT_MACHINE_INSPECTION_REPORT_RETURNED = 'MACHINE_INSPECTION_REPORT_RETURNED';
export const EVT_MACHINE_INSPECTION_REPORT_ACCEPTED = 'MACHINE_INSPECTION_REPORT_ACCEPTED';
export const EVT_MACHINE_INSPECTION_REPORT_REINSPECTION_REQUIRED = 'MACHINE_INSPECTION_REPORT_REINSPECTION_REQUIRED';
export const EVT_MACHINE_DAMAGE_REPORTED = 'MACHINE_DAMAGE_REPORTED';
export const EVT_MACHINE_DAMAGE_CRITICAL = 'MACHINE_DAMAGE_CRITICAL';
export const EVT_MACHINE_SAFETY_HOLD_APPLIED = 'MACHINE_SAFETY_HOLD_APPLIED';
export const EVT_MACHINE_GARAGE_PLACED = 'MACHINE_GARAGE_PLACED';
export const EVT_MACHINE_GARAGE_RELEASED = 'MACHINE_GARAGE_RELEASED';
export const EVT_ATTENDANCE_CLOCK_IN_REMINDER = 'ATTENDANCE_CLOCK_IN_REMINDER';

/** Payload fields are safe identifiers/statuses only — never record values. */
export interface OutboxEmitInput {
  companyId: string;
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  /** Unique per occurrence — e.g. evt:{aggregate}:{type}:{seq-or-uuid}. */
  eventKey: string;
  /** Transaction-time recipients — principal ids known inside the source tx. */
  recipientPrincipalIds: string[];
  /** Bounded safe summary for title/body construction. */
  summary: Record<string, string>;
  /** Optional per-recipient title override — recipients whose title differs
   *  from the shared TITLES-derived title (e.g. requester confirmation). */
  titles?: Record<string, string>;
  /** Optional per-recipient email intent — recipients listed here also get a
   *  durable NotificationEmailDelivery row; recipients absent from the map get
   *  inbox + realtime only (e.g. cancellation alerts to approvers). Payload
   *  content must stay free of free-text reasons, remarks, and documents. */
  emails?: Record<string, { subject: string; bodyText: string; appPath?: string }>;
}

export interface InboxCursor {
  createdAt: string; // ISO
  id: string;
}

export interface InboxListFilter {
  cursor?: string;
  unreadOnly?: boolean;
  limit?: number;
}

export interface NotificationTicket {
  ticket: string;
  expiresInSeconds: number;
}

export interface TicketClaims {
  principalId: string;
  sessionId: string;
  companyId: string;
  jti: string;
}

/** Redis-backed or in-memory single-use ticket store. */
export interface TicketStore {
  issue(jti: string, ttlSeconds: number): Promise<void>;
  /** Atomically consume — true only for the first caller. */
  consume(jti: string): Promise<boolean>;
}

/** Realtime publisher boundary — Redis pub/sub in production. */
export interface NotificationPublisher {
  publish(channel: string, message: string): Promise<void>;
}

export type { Notification, NotificationEmailDelivery, OutboxEvent };
