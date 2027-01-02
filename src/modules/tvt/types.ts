import type { AuditRecord } from '../organization/types.js';

// ---------------------------------------------------------------------------
// Scheduled Toolbox Talk (TVT) sessions — repository contracts.
// TVT attendance is training-session attendance only; it never creates,
// closes, or edits a daily attendance punch session.
// ---------------------------------------------------------------------------

export type TvtSessionStatus = 'SCHEDULED' | 'OPEN' | 'CLOSED' | 'CANCELLED';
export type TvtStartMode = 'AUTOMATIC' | 'MANUAL';
export type TvtAttendanceMethod = 'QR' | 'MANUAL' | 'BOTH';
export type TvtExpectationStatus = 'PENDING' | 'PRESENT' | 'ABSENT';
export type TvtMarkMethod = 'MANUAL' | 'QR' | 'CORRECTION' | 'SYSTEM';

export interface TvtAudienceSpec {
  allSiteWorkforce?: boolean;
  departmentIds?: string[];
  employeeIds?: string[];
  contractorIds?: string[];
}

export interface TvtSession {
  id: string;
  companyId: string;
  siteId: string;
  projectId: string | null;
  businessDate: string;
  topic: string;
  title: string | null;
  description: string | null;
  trainerName: string | null;
  meetingPoint: string | null;
  timezone: string | null;
  startMinutes: number | null;
  endMinutes: number | null;
  scheduledStartAt: Date | null;
  scheduledEndAt: Date | null;
  startMode: TvtStartMode | null;
  attendanceMethod: TvtAttendanceMethod | null;
  reminderOffsetsMin: number[];
  status: TvtSessionStatus;
  startedAt: Date | null;
  startedByPrincipalId: string | null;
  closedAt: Date | null;
  closedByPrincipalId: string | null;
  cancelledAt: Date | null;
  cancelReason: string | null;
  cancelledByPrincipalId: string | null;
  conductedAt: Date;
  conductedBy: string;
  audience: TvtAudienceSpec | null;
  expectedCount: number;
  scheduleId: string | null;
  /** Scheduled responsible Safety employee — distinct from conductedBy
   *  (creator), trainerName, and actual start/close/mark actors.
   *  null = unassigned (valid state). */
  assignedToEmployeeId: string | null;
  assignedAt: Date | null;
  assignedByPrincipalId: string | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export type TvtAssignmentAction = 'ASSIGNED' | 'REASSIGNED' | 'UNASSIGNED';

export interface TvtSessionAssignment {
  id: string;
  sessionId: string;
  action: TvtAssignmentAction;
  fromEmployeeId: string | null;
  toEmployeeId: string | null;
  reason: string | null;
  actorPrincipalId: string;
  createdAt: Date;
}

export type TvtScheduleStatus = 'ACTIVE' | 'PAUSED';

export interface TvtRecurringSchedule {
  id: string;
  companyId: string;
  siteId: string;
  projectId: string | null;
  title: string;
  description: string | null;
  trainerName: string | null;
  meetingPoint: string | null;
  timezone: string;
  startMinutes: number;
  endMinutes: number;
  attendanceMethod: TvtAttendanceMethod;
  reminderOffsetsMin: number[];
  audience: TvtAudienceSpec;
  expectedCount: number;
  status: TvtScheduleStatus;
  effectiveFrom: string | null;
  effectiveUntil: string | null;
  /** Default responsible employee copied into generated sessions. */
  defaultAssigneeId: string | null;
  createdByPrincipalId: string | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreateTvtScheduleRecord {
  companyId: string;
  siteId: string;
  projectId: string | null;
  title: string;
  description: string | null;
  trainerName: string | null;
  meetingPoint: string | null;
  timezone: string;
  startMinutes: number;
  endMinutes: number;
  attendanceMethod: TvtAttendanceMethod;
  reminderOffsetsMin: number[];
  audience: TvtAudienceSpec;
  expectedCount: number;
  effectiveFrom: string | null;
  effectiveUntil: string | null;
  defaultAssigneeId?: string | null;
  createdByPrincipalId: string;
}

export interface TvtExpectation {
  id: string;
  sessionId: string;
  employeeId: string;
  expected: boolean;
  status: TvtExpectationStatus;
  method: TvtMarkMethod | null;
  markedAt: Date | null;
  markedByPrincipalId: string | null;
  version: number;
}

export interface TvtRosterEntry extends TvtExpectation {
  employeeCode: string;
  displayName: string;
  labourId?: string | null;
}

export type TvtExportFormat = 'csv' | 'pdf';
export type TvtExportRosterFilter = 'ALL' | 'PRESENT' | 'ABSENT' | 'PENDING';

export interface TvtCorrection {
  id: string;
  sessionId: string;
  expectationId: string;
  employeeId: string;
  fromStatus: TvtExpectationStatus;
  toStatus: TvtExpectationStatus;
  reason: string;
  correctedByPrincipalId: string;
  createdAt: Date;
}

export type TvtReminderDispatchStatus = 'SENT' | 'SKIPPED_NO_RECIPIENTS';

export interface TvtReminderDispatch {
  id: string;
  sessionId: string;
  offsetMinutes: number;
  dueAt: Date;
  status: TvtReminderDispatchStatus;
  recipientCount: number;
  dispatchedAt: Date;
}

export type TvtQrOutcome = 'MARKED' | 'ALREADY_MARKED' | 'WALK_IN_MARKED';

export interface TvtPage<T> {
  items: T[];
  nextCursor: string | null;
}

export interface TvtListFilter {
  siteId?: string;
  scheduleId?: string;
  status?: TvtSessionStatus;
  dateFrom?: string;
  dateTo?: string;
  /** Assignment-state filters for oversight / inbox queries. */
  assignedToEmployeeId?: string;
  unassignedOnly?: boolean;
  assignedOnly?: boolean;
  /** Non-manager visibility restriction: unassigned (null) or matching employee. */
  visibleToEmployeeId?: string | null;
  allowedProjectIds?: readonly string[];
  allowedSiteIds?: readonly string[];
  cursor?: string;
  limit: number;
}

export interface CreateTvtSessionRecord {
  companyId: string;
  siteId: string;
  projectId: string;
  businessDate: string;
  topic: string;
  title: string;
  description: string | null;
  trainerName: string | null;
  meetingPoint: string | null;
  timezone: string;
  startMinutes: number;
  endMinutes: number;
  scheduledStartAt: Date;
  scheduledEndAt: Date;
  startMode: TvtStartMode;
  attendanceMethod: TvtAttendanceMethod;
  reminderOffsetsMin: number[];
  audience: TvtAudienceSpec;
  expectedCount: number;
  conductedBy: string;
  createdByPrincipalId: string;
  scheduleId?: string;
  assignedToEmployeeId?: string | null;
  assignedByPrincipalId?: string | null;
}

export interface TvtSite {
  id: string;
  projectId: string;
  code: string;
  name: string;
  timezone: string | null;
  projectTimezone: string | null;
  status: string;
}

export interface TvtRepos {
  sites: {
    findById(companyId: string, siteId: string): Promise<TvtSite | null>;
  };
  employees: {
    findByPrincipal(companyId: string, principalId: string): Promise<{ id: string } | null>;
    listActiveScopeIds(
      companyId: string,
      employeeId: string,
    ): Promise<{ projectIds: string[]; siteIds: string[]; companyWide?: boolean }>;
    /** Active employees bound to the site via site-scoped departments or an
     *  active labour engagement. Optional selectors narrow the set. */
    listSiteWorkforceIds(
      companyId: string,
      siteId: string,
      selectors: { departmentIds?: string[]; contractorIds?: string[] },
    ): Promise<string[]>;
    /** Which of the given employees are active and bound to the site. */
    filterSiteBoundIds(
      companyId: string,
      siteId: string,
      employeeIds: string[],
    ): Promise<Set<string>>;
    displayInfo(
      companyId: string,
      employeeIds: string[],
    ): Promise<Map<string, { employeeCode: string; displayName: string }>>;
    findNamesByPrincipalIds?: (
      companyId: string,
      principalIds: readonly string[],
    ) => Promise<Map<string, { employeeCode: string; displayName: string }>>;
    /** Assignee-candidate lookup: employee status plus linked-principal
     *  status in one read (null principalId = no login account). */
    findAssignees(
      companyId: string,
      employeeIds: readonly string[],
    ): Promise<
      Map<
        string,
        { status: string; principalId: string | null; principalStatus: string | null }
      >
    >;
    /** employeeId → ACTIVE principalId, for notification fan-out. */
    principalIdsFor(
      companyId: string,
      employeeIds: readonly string[],
    ): Promise<Map<string, string>>;
  };
  projects?: {
    findById(
      companyId: string,
      projectId: string,
    ): Promise<{ id: string; code: string; name: string } | null>;
  };
  departments: {
    /** Departments valid as audience selectors: same-company, ACTIVE,
     *  bound to the session site. Returns the valid subset. */
    filterSiteDepartments(
      companyId: string,
      siteId: string,
      departmentIds: string[],
    ): Promise<Set<string>>;
    /** Coverage map: which ACTIVE SAFETY-category departments each
     *  employee actively belongs to (non-suspended, windowed membership).
     *  Used for assignee eligibility — batched, never per-session. */
    safetyMembershipScopes(
      companyId: string,
      employeeIds: readonly string[],
    ): Promise<
      Map<string, { siteIds: Set<string>; projectIds: Set<string>; companyWide: boolean }>
    >;
  };
  contractors: {
    filterActive(companyId: string, contractorIds: string[]): Promise<Set<string>>;
  };
  sessions: {
    create(data: CreateTvtSessionRecord): Promise<TvtSession>;
    findById(companyId: string, id: string): Promise<TvtSession | null>;
    list(companyId: string, filter: TvtListFilter): Promise<TvtPage<TvtSession>>;
    /** Conditional transition — applies data only while the row is in one of
     *  `fromStatuses` (and at `expectedVersion` when provided). Returns the
     *  updated row, or null when the guard no longer holds (concurrent
     *  transition). */
    transition(
      companyId: string,
      id: string,
      fromStatuses: readonly TvtSessionStatus[],
      data: Record<string, unknown>,
      expectedVersion?: number,
    ): Promise<TvtSession | null>;
    listDueAutoStart(now: Date): Promise<TvtSession[]>;
    listDueAutoClose(now: Date): Promise<TvtSession[]>;
    /** Sessions that could have a reminder falling due within the scan
     *  horizon: still pre-close, scheduled, and starting soon enough that at
     *  least one configured offset may already be due. */
    listReminderCandidates(now: Date, maxOffsetMinutes: number): Promise<TvtSession[]>;
    /** Materialization dedupe — mirrors @@unique([scheduleId, businessDate]). */
    findByScheduleAndDate(scheduleId: string, businessDate: string): Promise<TvtSession | null>;
  };
  schedules: {
    create(data: CreateTvtScheduleRecord): Promise<TvtRecurringSchedule>;
    findById(companyId: string, id: string): Promise<TvtRecurringSchedule | null>;
    list(
      companyId: string,
      filter: { siteId?: string; status?: TvtScheduleStatus; cursor?: string; limit: number },
    ): Promise<TvtPage<TvtRecurringSchedule>>;
    /** All ACTIVE schedules across tenants — worker materialization only. */
    listActive(): Promise<TvtRecurringSchedule[]>;
    /** Conditional update at expectedVersion — returns null on version
     *  mismatch. */
    update(
      companyId: string,
      id: string,
      expectedVersion: number,
      data: Record<string, unknown>,
    ): Promise<TvtRecurringSchedule | null>;
  };
  /** Labour cards — QR values are only ever looked up, never stored or
   *  echoed back in any audit, log, or notification payload. */
  cards: {
    /** Tenant-agnostic lookup so cross-company scans resolve to the same
     *  opaque denial as unknown values. */
    findByQrValue(qrValue: string): Promise<{
      id: string;
      companyId: string;
      employeeId: string;
      status: string;
      cardSerialNo: string;
    } | null>;
  };
  expectations: {
    replaceForSession(companyId: string, sessionId: string, employeeIds: string[]): Promise<number>;
    list(
      companyId: string,
      sessionId: string,
      filter: { status?: TvtExpectationStatus; cursor?: string; limit: number },
    ): Promise<TvtPage<TvtRosterEntry>>;
    listAllForExport?: (companyId: string, sessionId: string) => Promise<TvtRosterEntry[]>;
    counts(
      companyId: string,
      sessionId: string,
    ): Promise<{ total: number; pending: number; present: number; absent: number }>;
    /** Batched counts for inbox/oversight lists — one groupBy, not a loop. */
    countsForSessions(
      companyId: string,
      sessionIds: readonly string[],
    ): Promise<Map<string, { total: number; pending: number; present: number; absent: number }>>;
    findByEmployee(
      companyId: string,
      sessionId: string,
      employeeId: string,
    ): Promise<TvtExpectation | null>;
    findForEmployees(
      companyId: string,
      sessionId: string,
      employeeIds: string[],
    ): Promise<Map<string, TvtExpectation>>;
    findById(companyId: string, id: string): Promise<TvtExpectation | null>;
    /** Conditional PENDING→PRESENT flip. Returns ids that transitioned. */
    markPresent(
      companyId: string,
      sessionId: string,
      employeeIds: string[],
      mark: { method: TvtMarkMethod; markedByPrincipalId: string; markedAt: Date },
    ): Promise<string[]>;
    /** Insert walk-in expectation rows already marked PRESENT
     *  (skipDuplicates — a raced insert leaves the existing row, which the
     *  caller then re-marks via markPresent). */
    createMarked(
      companyId: string,
      sessionId: string,
      employeeIds: string[],
      mark: { method: TvtMarkMethod; markedByPrincipalId: string; markedAt: Date },
    ): Promise<void>;
    /** Close finalization — every remaining PENDING row becomes ABSENT. */
    finalizeAbsent(companyId: string, sessionId: string, at: Date): Promise<number>;
    /** Correction path — optimistic versioned status change. */
    updateStatusIfVersion(
      companyId: string,
      id: string,
      expectedVersion: number,
      data: {
        status: TvtExpectationStatus;
        method: TvtMarkMethod;
        markedAt: Date | null;
        markedByPrincipalId: string;
      },
    ): Promise<TvtExpectation | null>;
  };
  /** SafetyTvtAttendee — the authoritative input for the punch-in TVT gate.
   *  PRESENT expectations always have a row; ABSENT/PENDING never do. */
  gateAttendees: {
    add(
      companyId: string,
      sessionId: string,
      employeeIds: string[],
      attendedAt: Date,
    ): Promise<void>;
    remove(companyId: string, sessionId: string, employeeIds: string[]): Promise<number>;
  };
  workAttendance?: {
    autoPunchInLabours(input: {
      companyId: string;
      siteId: string;
      projectId: string | null;
      businessDate: string;
      employeeIds: readonly string[];
      punchInAt: Date;
      supervisorEmployeeId: string;
    }): Promise<number>;
  };
  corrections: {
    create(data: {
      companyId: string;
      sessionId: string;
      expectationId: string;
      employeeId: string;
      fromStatus: TvtExpectationStatus;
      toStatus: TvtExpectationStatus;
      reason: string;
      correctedByPrincipalId: string;
    }): Promise<TvtCorrection>;
    list(companyId: string, sessionId: string): Promise<TvtCorrection[]>;
  };
  /** Per-(session, offset) dispatch ledger — the insert is the atomic
   *  dedupe claim. */
  reminderDispatches: {
    claim(data: {
      companyId: string;
      sessionId: string;
      offsetMinutes: number;
      dueAt: Date;
      status: TvtReminderDispatchStatus;
      recipientCount: number;
    }): Promise<'CLAIMED' | 'DUPLICATE'>;
    list(companyId: string, sessionId: string): Promise<TvtReminderDispatch[]>;
  };
  recipients: {
    /** Login-capable recipients for a session reminder: rostered attendees
     *  with an ACTIVE principal, engagement supervisors at the site, and
     *  active members of site-scoped departments. Account-less labourers
     *  simply have no principal — they are never listed. */
    resolveSessionPrincipalIds(
      companyId: string,
      sessionId: string,
      siteId: string,
      at: Date,
    ): Promise<string[]>;
  };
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
    }): Promise<void>;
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
    /** Active PI/PD principals scoped to the site (or its project, or
     *  company-wide) — recipients for assignment-attention notices. */
    listLeadershipPrincipalIds(
      companyId: string,
      scope: { siteId: string; projectId: string | null },
      at: Date,
    ): Promise<string[]>;
  };
  /** Immutable assignment ledger — append-only per session. */
  assignments: {
    create(data: {
      companyId: string;
      sessionId: string;
      action: TvtAssignmentAction;
      fromEmployeeId: string | null;
      toEmployeeId: string | null;
      reason: string | null;
      actorPrincipalId: string;
    }): Promise<TvtSessionAssignment>;
    list(companyId: string, sessionId: string): Promise<TvtSessionAssignment[]>;
  };
  audit: {
    record(entry: AuditRecord): Promise<unknown>;
  };
}

export interface TvtUnitOfWork {
  run<T>(fn: (repos: TvtRepos) => Promise<T>): Promise<T>;
}
