import { ForbiddenError } from '../../common/errors/app-error.js';
import type { ScopeTarget } from '../access-control/service.js';
import { auditEntry } from '../organization/service.js';
import type { ActorContext } from '../organization/types.js';
import {
  TvtAssigneeIneligibleError,
  TvtAttendanceDeadlineError,
  TvtConflictError,
  TvtEntityNotFoundError,
  TvtNotAssigneeError,
  TvtSessionNotOpenError,
  TvtTransitionError,
  TvtValidationError,
} from './errors.js';
import { localDateFor, localDateTimeToUtc, nextLocalDate } from './zoned-time.js';
import {
  buildTvtExportFileName,
  renderTvtExportCsv,
  renderTvtExportPdf,
} from './tvt-exporter.js';
import type {
  TvtAssignmentAction,
  TvtAudienceSpec,
  TvtCorrection,
  TvtExpectationStatus,
  TvtExportFormat,
  TvtExportRosterFilter,
  TvtListFilter,
  TvtPage,
  TvtQrOutcome,
  TvtRecurringSchedule,
  TvtReminderDispatch,
  TvtRepos,
  TvtRosterEntry,
  TvtScheduleStatus,
  TvtSession,
  TvtSessionAssignment,
  TvtSite,
  TvtUnitOfWork,
} from './types.js';

const SYSTEM_PRINCIPAL_ID = '00000000-0000-4000-8000-000000000001';
const OP_TVT_SESSION_VIEW = 'SAFETY_TVT_SESSION_VIEW';
const OP_TVT_SESSION_MANAGE = 'SAFETY_TVT_SESSION_MANAGE';
const OP_TVT_SESSION_CONDUCT = 'SAFETY_TVT_SESSION_CONDUCT';
const OP_TVT_ATTENDANCE_RECORD = 'SAFETY_TVT_ATTENDANCE_RECORD';
const OP_TVT_ATTENDANCE_CORRECT = 'SAFETY_TVT_ATTENDANCE_CORRECT';

const LEADERSHIP_KEYS = ['PROJECT_DIRECTOR', 'PROJECT_INCHARGE'] as const;
const UNRESTRICTED_ROLE_KEYS = ['COMPANY_OWNER', 'HO_ADMIN', 'FINANCE_MANAGER'] as const;

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_REMINDER_OFFSET_MIN = 120;

interface ActorAccess {
  employeeId: string | null;
  isOwner: boolean;
}

export interface CreateTvtSessionInput {
  siteId: string;
  title: string;
  topic?: string;
  description?: string;
  trainerName?: string;
  meetingPoint?: string;
  localDate: string;
  startTime: string;
  endTime: string;
  startMode: 'AUTOMATIC' | 'MANUAL';
  attendanceMethod: 'QR' | 'MANUAL' | 'BOTH';
  reminderOffsetsMin: number[];
  audience: TvtAudienceSpec;
  /** Optional responsible Safety employee — validated server-side. */
  responsibleEmployeeId?: string;
  idempotencyKey: string;
}

export interface AssignResponsibilityInput {
  /** Target employee; null clears the assignment (unassign). */
  employeeId: string | null;
  /** Required whenever an existing assignment is replaced or cleared. */
  reason?: string;
  expectedVersion: number;
  idempotencyKey?: string;
}

/** Safe per-item payload for the assignee's personal inbox. */
export interface TvtMyTaskItem {
  sessionId: string;
  title: string;
  topic: string;
  siteId: string;
  meetingPoint: string | null;
  businessDate: string;
  timezone: string | null;
  scheduledStartAt: Date | null;
  scheduledEndAt: Date | null;
  startMode: 'AUTOMATIC' | 'MANUAL' | null;
  attendanceMethod: 'QR' | 'MANUAL' | 'BOTH' | null;
  assignedToEmployeeId: string;
  assignedAt: Date | null;
  assignmentState: 'ASSIGNED' | 'NEEDS_ATTENTION';
  status: TvtSession['status'];
  counts: { total: number; pending: number; present: number; absent: number };
  actions: { canStart: boolean; canMarkAttendance: boolean; canClose: boolean };
  version: number;
}

export interface PatchTvtSessionInput {
  title?: string;
  description?: string;
  trainerName?: string;
  meetingPoint?: string;
  localDate?: string;
  startTime?: string;
  endTime?: string;
  startMode?: 'AUTOMATIC' | 'MANUAL';
  attendanceMethod?: 'QR' | 'MANUAL' | 'BOTH';
  reminderOffsetsMin?: number[];
  audience?: TvtAudienceSpec;
  expectedVersion: number;
}

export class TvtService {
  constructor(
    private readonly uow: TvtUnitOfWork,
    private readonly resolveOperations: (
      companyId: string,
      employeeId: string,
    ) => Promise<string[]>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  // ------------------------------------------------------------------ auth
  private async assertAnyOperation(
    repos: TvtRepos,
    actor: ActorContext,
    companyId: string,
    operationKeys: readonly string[],
  ): Promise<ActorAccess> {
    const isOwner = await repos.access.hasRoleAssignment(
      companyId,
      actor.actorId,
      UNRESTRICTED_ROLE_KEYS,
      new Date(),
    );
    const employee = await repos.employees.findByPrincipal(companyId, actor.actorId);
    if (isOwner) return { employeeId: employee?.id ?? null, isOwner: true };
    if (employee !== null) {
      const ops = await this.resolveOperations(companyId, employee.id);
      if (operationKeys.some((k) => ops.includes(k))) {
        return { employeeId: employee.id, isOwner: false };
      }
    }
    if (operationKeys.includes(OP_TVT_SESSION_VIEW)) {
      const hasViewRole = await repos.access.hasRoleAssignment(
        companyId,
        actor.actorId,
        [...LEADERSHIP_KEYS, 'SITE_ENGINEER', 'FINANCE_STAFF'],
        new Date(),
      );
      if (hasViewRole) {
        return { employeeId: employee?.id ?? null, isOwner: false };
      }
    }
    throw new ForbiddenError(
      'OPERATION_NOT_ASSIGNED',
      `Required operation (${operationKeys.join(' | ')}) is not assigned to the actor`,
    );
  }

  private async canViewAllAssignedSessions(
    repos: TvtRepos,
    actor: ActorContext,
    companyId: string,
    access: ActorAccess,
  ): Promise<boolean> {
    if (access.isOwner) return true;
    return repos.access.hasRoleAssignment(
      companyId,
      actor.actorId,
      LEADERSHIP_KEYS,
      new Date(),
    );
  }

  private async getActorBoundary(
    repos: TvtRepos,
    actor: ActorContext,
    companyId: string,
    employeeId: string | null,
    isOwner: boolean,
  ): Promise<{ unrestricted: boolean; projectIds: string[]; siteIds: string[] }> {
    if (isOwner) return { unrestricted: true, projectIds: [], siteIds: [] };
    const now = new Date();
    const projectIds = new Set(
      await repos.access.listAssignedProjectIds(companyId, actor.actorId, LEADERSHIP_KEYS, now),
    );
    const siteIds = new Set<string>();
    let companyWide = false;
    if (employeeId !== null) {
      const deptScopes = await repos.employees.listActiveScopeIds(companyId, employeeId);
      for (const pid of deptScopes.projectIds) projectIds.add(pid);
      for (const sid of deptScopes.siteIds) siteIds.add(sid);
      companyWide = deptScopes.companyWide === true;
    }
    return {
      unrestricted: companyWide,
      projectIds: [...projectIds],
      siteIds: [...siteIds],
    };
  }

  private async assertSiteInBoundary(
    repos: TvtRepos,
    actor: ActorContext,
    companyId: string,
    siteId: string,
    access: ActorAccess,
  ): Promise<TvtSite> {
    const site = await repos.sites.findById(companyId, siteId);
    if (site === null) throw new TvtEntityNotFoundError('Site');
    if (access.isOwner) return site;
    const boundary = await this.getActorBoundary(repos, actor, companyId, access.employeeId, false);
    if (
      !boundary.unrestricted &&
      !boundary.siteIds.includes(site.id) &&
      !boundary.projectIds.includes(site.projectId)
    ) {
      throw new ForbiddenError('ACCESS_DENIED', 'Insufficient permission for this site scope');
    }
    return site;
  }

  private async assertSessionInBoundary(
    repos: TvtRepos,
    actor: ActorContext,
    companyId: string,
    session: TvtSession,
    access: ActorAccess,
  ): Promise<void> {
    if (access.isOwner) return;
    const boundary = await this.getActorBoundary(repos, actor, companyId, access.employeeId, false);
    if (boundary.unrestricted) return;
    if (
      !boundary.siteIds.includes(session.siteId) &&
      (session.projectId === null || !boundary.projectIds.includes(session.projectId))
    ) {
      throw new ForbiddenError('ACCESS_DENIED', 'Insufficient permission for this scope');
    }
  }

  private async loadSession(
    repos: TvtRepos,
    actor: ActorContext,
    companyId: string,
    sessionId: string,
    access: ActorAccess,
  ): Promise<TvtSession> {
    const session = await repos.sessions.findById(companyId, sessionId);
    if (session === null) throw new TvtEntityNotFoundError('TVT session');
    await this.assertSessionInBoundary(repos, actor, companyId, session, access);
    return session;
  }

  // --------------------------------------------------- responsibility assignment
  /**
   * Server-side eligibility for the responsible Safety employee:
   * same company, ACTIVE employee, ACTIVE linked principal (login),
   * an in-window membership of an ACTIVE SAFETY-category department that
   * covers the session site, and the conduct + attendance operations in the
   * employee's effective operation set. Returns reasons, never throws.
   */
  private async checkAssigneeEligibility(
    repos: TvtRepos,
    companyId: string,
    scope: { siteId: string; projectId: string | null },
    employeeId: string,
  ): Promise<{ ok: boolean; reasons: string[] }> {
    const reasons: string[] = [];
    const [candidates, scopes] = await Promise.all([
      repos.employees.findAssignees(companyId, [employeeId]),
      repos.departments.safetyMembershipScopes(companyId, [employeeId]),
    ]);
    const candidate = candidates.get(employeeId);
    if (candidate === undefined) {
      reasons.push('EMPLOYEE_NOT_FOUND_OR_WRONG_COMPANY');
    } else {
      if (candidate.status !== 'ACTIVE') reasons.push('EMPLOYEE_INACTIVE');
      if (candidate.principalId === null || candidate.principalStatus !== 'ACTIVE') {
        reasons.push('NO_ACTIVE_LOGIN_IDENTITY');
      }
    }
    const cover = scopes.get(employeeId);
    const covered =
      cover !== undefined &&
      (cover.companyWide ||
        cover.siteIds.has(scope.siteId) ||
        (scope.projectId !== null && cover.projectIds.has(scope.projectId)));
    if (!covered) reasons.push('NOT_SAFETY_DEPARTMENT_MEMBER_FOR_SITE');
    const ops =
      candidate === undefined ? [] : await this.resolveOperations(companyId, employeeId);
    for (const op of [OP_TVT_SESSION_CONDUCT, OP_TVT_ATTENDANCE_RECORD]) {
      if (!ops.includes(op)) reasons.push(`MISSING_OPERATION:${op}`);
    }
    return { ok: reasons.length === 0, reasons };
  }

  /** Throwing variant — actionable 422 with a structured reasons list. */
  private async requireAssigneeEligible(
    repos: TvtRepos,
    companyId: string,
    scope: { siteId: string; projectId: string | null },
    employeeId: string,
  ): Promise<void> {
    const eligibility = await this.checkAssigneeEligibility(repos, companyId, scope, employeeId);
    if (!eligibility.ok) throw new TvtAssigneeIneligibleError(eligibility.reasons);
  }

  /**
   * Operational gate for assigned sessions: only the currently assigned
   * employee may start/mark/close, and only while still eligible.
   * Unassigned sessions keep the legacy rule (operation + scope alone).
   */
  private async assertSessionOperator(
    repos: TvtRepos,
    companyId: string,
    session: TvtSession,
    access: ActorAccess,
  ): Promise<void> {
    if (session.assignedToEmployeeId === null) return;
    if (access.employeeId === null || access.employeeId !== session.assignedToEmployeeId) {
      throw new TvtNotAssigneeError();
    }
    const eligibility = await this.checkAssigneeEligibility(
      repos,
      companyId,
      { siteId: session.siteId, projectId: session.projectId },
      session.assignedToEmployeeId,
    );
    if (!eligibility.ok) {
      throw new ForbiddenError(
        'TVT_ASSIGNEE_INELIGIBLE',
        `Assigned employee no longer eligible: ${eligibility.reasons.join(', ')}`,
      );
    }
  }

  /**
   * Wrap an operational mutation: when it fails because the assignee went
   * stale, emit the assignment-attention outbox intent in a follow-up
   * transaction (the failing tx rolled back) — deduped by eventKey.
   * A stale assignee trips different gates depending on what was lost
   * (ops vanish → OPERATION_NOT_ASSIGNED; site cover lost → the operator
   * check) — normalize every such denial to TVT_ASSIGNEE_INELIGIBLE so the
   * caller always gets the actionable code.
   */
  private async withStaleAssigneeAttention<T>(
    companyId: string,
    sessionId: string,
    work: (repos: TvtRepos) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.uow.run(work);
    } catch (err) {
      if (!(err instanceof ForbiddenError)) throw err;
      const code = (err as { code?: string }).code;
      if (code !== 'TVT_ASSIGNEE_INELIGIBLE' && code !== 'OPERATION_NOT_ASSIGNED') {
        throw err;
      }
      const stale = await this.uow.run(async (repos) => {
        const session = await repos.sessions.findById(companyId, sessionId);
        if (session === null) return null;
        const assigneeId = session.assignedToEmployeeId;
        if (assigneeId === null) return null;
        const eligibility = await this.checkAssigneeEligibility(
          repos,
          companyId,
          { siteId: session.siteId, projectId: session.projectId },
          assigneeId,
        );
        return eligibility.ok ? null : { session, reasons: eligibility.reasons };
      });
      if (stale === null) throw err;
      await this.emitAssignmentAttention(companyId, stale.session, [
        'STALE_ASSIGNMENT_OPERATION_BLOCKED',
      ]);
      throw new ForbiddenError(
        'TVT_ASSIGNEE_INELIGIBLE',
        `Assigned employee no longer eligible: ${stale.reasons.join(', ')}`,
      );
    }
  }

  /** PI/PD notification that a session's assignment needs intervention.
   *  Best-effort and eventKey-deduped — a repeat detection is a no-op. */
  private async emitAssignmentAttention(
    companyId: string,
    session: TvtSession,
    reasons: string[],
    reposOverride?: TvtRepos,
  ): Promise<void> {
    const emit = async (repos: TvtRepos) => {
      const recipients = await repos.access.listLeadershipPrincipalIds(
        companyId,
        { siteId: session.siteId, projectId: session.projectId },
        this.now(),
      );
      if (recipients.length === 0) return;
      const title = `TVT assignment needs attention: ${session.title ?? session.topic}`;
      const titles: Record<string, string> = {};
      const emails: Record<string, { subject: string; bodyText: string; appPath: string }> = {};
      for (const pid of recipients) {
        titles[pid] = title;
        emails[pid] = {
          subject: `TVT responsibility requires reassignment — ${session.title ?? session.topic}`,
          bodyText:
            `Session "${session.title ?? session.topic}" on ${session.businessDate} ` +
            `requires attention (${reasons.join(', ')}). Open the session and reassign responsibility.`,
          appPath: `/tvt/sessions/${session.id}`,
        };
      }
      await repos.outbox.record({
        companyId,
        eventType: 'TVT_ASSIGNMENT_ATTENTION',
        aggregateType: 'SAFETY_TVT_SESSION',
        aggregateId: session.id,
        eventKey: `tvt-assignment-attention:${session.id}:${session.assignedToEmployeeId ?? 'unassigned'}:${reasons.join('+')}`,
        recipientPrincipalIds: recipients,
        summary: {
          title: session.title ?? session.topic,
          businessDate: session.businessDate,
          reasons: reasons.join(','),
          assigneeEmployeeId: session.assignedToEmployeeId ?? '',
        },
        titles,
        emails,
      });
    };
    try {
      if (reposOverride !== undefined) {
        await emit(reposOverride);
      } else {
        await this.uow.run(emit);
      }
    } catch {
      // Deduped eventKey or transient failure — attention surfacing must
      // never fail the calling operation.
    }
  }

  /** Durable notification for an assignment change — new + previous
   *  assignee, distinct principals, per-recipient titles. Emitted inside
   *  the mutation transaction so it commits atomically. */
  private async emitAssignmentNotice(
    repos: TvtRepos,
    companyId: string,
    session: TvtSession,
    assignmentId: string,
    action: TvtAssignmentAction,
    fromEmployeeId: string | null,
    toEmployeeId: string | null,
  ): Promise<void> {
    const employeeIds = [toEmployeeId, fromEmployeeId].filter(
      (id): id is string => id !== null,
    );
    if (employeeIds.length === 0) return;
    const principals = await repos.employees.principalIdsFor(companyId, employeeIds);
    const names = await repos.employees.displayInfo(companyId, employeeIds);
    const site = await repos.sites.findById(companyId, session.siteId);
    const titles: Record<string, string> = {};
    const emails: Record<string, { subject: string; bodyText: string; appPath: string }> = {};
    const startTime =
      session.startMinutes !== null ? minutesToHhmm(session.startMinutes) : '';
    const label = session.title ?? session.topic;
    const at = `${site?.name ?? 'site'} on ${session.businessDate}${startTime !== '' ? ` at ${startTime}` : ''}`;
    const toPrincipal = toEmployeeId !== null ? principals.get(toEmployeeId) : undefined;
    const fromPrincipal = fromEmployeeId !== null ? principals.get(fromEmployeeId) : undefined;
    if (toPrincipal !== undefined) {
      titles[toPrincipal] =
        action === 'REASSIGNED'
          ? `TVT reassigned to you: ${label}`
          : `TVT assigned to you: ${label}`;
      emails[toPrincipal] = {
        subject: `You are responsible for Toolbox Talk "${label}"`,
        bodyText: `You are the assigned responsible Safety employee for "${label}" at ${at}. Open My TVT Tasks to conduct it and record attendance.`,
        appPath: `/tvt/my-tasks`,
      };
    }
    if (action !== 'ASSIGNED' && fromPrincipal !== undefined) {
      const fromName = names.get(fromEmployeeId ?? '')?.displayName ?? 'the previous assignee';
      titles[fromPrincipal] =
        action === 'UNASSIGNED'
          ? `TVT assignment removed: ${label}`
          : `TVT reassigned: ${label}`;
      emails[fromPrincipal] = {
        subject: `Toolbox Talk "${label}" — responsibility changed`,
        bodyText:
          action === 'UNASSIGNED'
            ? `Your responsibility for "${label}" at ${at} was removed.`
            : `"${label}" at ${at} was reassigned — you are no longer responsible (${fromName} → new assignee).`,
        appPath: `/tvt/sessions/${session.id}`,
      };
    }
    const recipientPrincipalIds = [toPrincipal, fromPrincipal].filter(
      (pid): pid is string => pid !== undefined,
    );
    if (recipientPrincipalIds.length === 0) return;
    await repos.outbox.record({
      companyId,
      eventType:
        action === 'ASSIGNED'
          ? 'TVT_RESPONSIBILITY_ASSIGNED'
          : action === 'REASSIGNED'
            ? 'TVT_RESPONSIBILITY_REASSIGNED'
            : 'TVT_RESPONSIBILITY_UNASSIGNED',
      aggregateType: 'SAFETY_TVT_SESSION',
      aggregateId: session.id,
      eventKey: `tvt-assignment:${assignmentId}`,
      recipientPrincipalIds: [...new Set(recipientPrincipalIds)],
      summary: {
        title: label,
        businessDate: session.businessDate,
        action,
        toEmployeeId: toEmployeeId ?? '',
        fromEmployeeId: fromEmployeeId ?? '',
      },
      titles,
      emails,
    });
  }

  /** Route-scope resolution — a session anchor resolves to its SITE target. */
  async resolveScope(
    companyId: string,
    kind: 'session' | 'site' | 'schedule',
    id: string,
  ): Promise<ScopeTarget> {
    return this.uow.run(async (repos) => {
      if (kind === 'site') {
        const site = await repos.sites.findById(companyId, id);
        if (site === null) throw new TvtEntityNotFoundError('Site');
        return { companyId, scopeType: 'SITE', scopeId: site.id };
      }
      if (kind === 'schedule') {
        const schedule = await repos.schedules.findById(companyId, id);
        if (schedule === null) throw new TvtEntityNotFoundError('TVT schedule');
        return { companyId, scopeType: 'SITE', scopeId: schedule.siteId };
      }
      const session = await repos.sessions.findById(companyId, id);
      if (session === null) throw new TvtEntityNotFoundError('TVT session');
      return { companyId, scopeType: 'SITE', scopeId: session.siteId };
    });
  }

  // ------------------------------------------------------------- validation
  private requireTime(field: string, value: string): number {
    const m = TIME_RE.exec(value);
    if (m === null) throw new TvtValidationError(field, 'must be HH:mm (24h)');
    return Number(m[1]) * 60 + Number(m[2]);
  }

  private resolveSchedule(input: {
    localDate: string;
    startTime: string;
    endTime: string;
    timezone: string;
  }): {
    startMinutes: number;
    endMinutes: number;
    scheduledStartAt: Date;
    scheduledEndAt: Date;
  } {
    if (!DATE_RE.test(input.localDate)) {
      throw new TvtValidationError('localDate', 'must be YYYY-MM-DD');
    }
    const startMinutes = this.requireTime('startTime', input.startTime);
    const endMinutes = this.requireTime('endTime', input.endTime);
    if (endMinutes <= startMinutes) {
      throw new TvtValidationError('endTime', 'must be after startTime');
    }
    const scheduledStartAt = localDateTimeToUtc(input.localDate, input.startTime, input.timezone);
    const scheduledEndAt = localDateTimeToUtc(input.localDate, input.endTime, input.timezone);
    if (scheduledEndAt.getTime() <= scheduledStartAt.getTime()) {
      throw new TvtValidationError('endTime', 'resolved window is not after the start');
    }
    return { startMinutes, endMinutes, scheduledStartAt, scheduledEndAt };
  }

  private requireOffsets(offsets: number[] | undefined): number[] {
    if (offsets === undefined || !Array.isArray(offsets)) {
      throw new TvtValidationError(
        'reminderOffsetsMin',
        'required — pass an explicit list (may be empty)',
      );
    }
    for (const o of offsets) {
      if (!Number.isInteger(o) || o <= 0 || o > MAX_REMINDER_OFFSET_MIN) {
        throw new TvtValidationError(
          'reminderOffsetsMin',
          `each offset must be an integer between 1 and ${MAX_REMINDER_OFFSET_MIN}`,
        );
      }
    }
    return [...new Set(offsets)].sort((a, b) => b - a);
  }

  private requireAudience(audience: TvtAudienceSpec | undefined): TvtAudienceSpec {
    if (audience === undefined) {
      throw new TvtValidationError('audience', 'required — no hidden default audience');
    }
    const spec: TvtAudienceSpec = {};
    if (audience.allSiteWorkforce === true) spec.allSiteWorkforce = true;
    if (Array.isArray(audience.departmentIds) && audience.departmentIds.length > 0) {
      spec.departmentIds = [...new Set(audience.departmentIds)];
    }
    if (Array.isArray(audience.employeeIds) && audience.employeeIds.length > 0) {
      spec.employeeIds = [...new Set(audience.employeeIds)];
    }
    if (Array.isArray(audience.contractorIds) && audience.contractorIds.length > 0) {
      spec.contractorIds = [...new Set(audience.contractorIds)];
    }
    if (
      spec.allSiteWorkforce !== true &&
      spec.departmentIds === undefined &&
      spec.employeeIds === undefined &&
      spec.contractorIds === undefined
    ) {
      throw new TvtValidationError(
        'audience',
        'at least one selector (allSiteWorkforce, departmentIds, employeeIds, contractorIds) is required',
      );
    }
    return spec;
  }

  /**
   * Materialize the frozen expected roster. Every selector resolves against
   * the session site only; explicit employees must be active and site-bound.
   * People reachable through several selectors are deduplicated.
   */
  private async materializeRoster(
    repos: TvtRepos,
    companyId: string,
    site: TvtSite,
    spec: TvtAudienceSpec,
  ): Promise<string[]> {
    const roster = new Set<string>();

    if (spec.departmentIds !== undefined) {
      const valid = await repos.departments.filterSiteDepartments(
        companyId,
        site.id,
        spec.departmentIds,
      );
      if (valid.size !== spec.departmentIds.length) {
        throw new TvtValidationError(
          'audience.departmentIds',
          'every department must be active and bound to the session site',
        );
      }
    }
    if (spec.contractorIds !== undefined) {
      const valid = await repos.contractors.filterActive(companyId, spec.contractorIds);
      if (valid.size !== spec.contractorIds.length) {
        throw new TvtValidationError(
          'audience.contractorIds',
          'every contractor must be an active same-company contractor',
        );
      }
    }

    if (spec.allSiteWorkforce === true) {
      for (const id of await repos.employees.listSiteWorkforceIds(companyId, site.id, {})) {
        roster.add(id);
      }
    }
    if (spec.departmentIds !== undefined) {
      for (const id of await repos.employees.listSiteWorkforceIds(companyId, site.id, {
        departmentIds: spec.departmentIds,
      })) {
        roster.add(id);
      }
    }
    if (spec.contractorIds !== undefined) {
      for (const id of await repos.employees.listSiteWorkforceIds(companyId, site.id, {
        contractorIds: spec.contractorIds,
      })) {
        roster.add(id);
      }
    }
    if (spec.employeeIds !== undefined) {
      const bound = await repos.employees.filterSiteBoundIds(companyId, site.id, spec.employeeIds);
      const invalid = spec.employeeIds.filter((id) => !bound.has(id));
      if (invalid.length > 0) {
        throw new TvtValidationError(
          'audience.employeeIds',
          'every employee must be active and bound to the session site',
        );
      }
      for (const id of spec.employeeIds) roster.add(id);
    }

    if (roster.size === 0) {
      throw new TvtValidationError('audience', 'resolves to zero eligible workers');
    }
    return [...roster].sort();
  }

  // ----------------------------------------------------------------- create
  async createSession(
    actor: ActorContext,
    companyId: string,
    input: CreateTvtSessionInput,
  ): Promise<TvtSession> {
    return this.uow.run(async (repos) => {
      const access = await this.assertAnyOperation(repos, actor, companyId, [
        OP_TVT_SESSION_MANAGE,
      ]);
      const site = await this.assertSiteInBoundary(repos, actor, companyId, input.siteId, access);
      if (site.status !== 'ACTIVE') {
        throw new TvtValidationError('siteId', 'site is not ACTIVE');
      }
      const timezone = (site.timezone ?? site.projectTimezone ?? '').trim();
      if (timezone.length === 0) {
        throw new TvtValidationError('siteId', 'site/project has no configured timezone');
      }
      const schedule = this.resolveSchedule({
        localDate: input.localDate,
        startTime: input.startTime,
        endTime: input.endTime,
        timezone,
      });
      const offsets = this.requireOffsets(input.reminderOffsetsMin);
      const spec = this.requireAudience(input.audience);
      const roster = await this.materializeRoster(repos, companyId, site, spec);
      if (input.responsibleEmployeeId !== undefined) {
        await this.requireAssigneeEligible(
          repos,
          companyId,
          { siteId: site.id, projectId: site.projectId },
          input.responsibleEmployeeId,
        );
      }

      const session = await repos.sessions.create({
        companyId,
        siteId: site.id,
        projectId: site.projectId,
        businessDate: input.localDate,
        topic: (input.topic ?? input.title).trim(),
        title: input.title.trim(),
        description: input.description?.trim() ?? null,
        trainerName: input.trainerName?.trim() ?? null,
        meetingPoint: input.meetingPoint?.trim() ?? null,
        timezone,
        startMinutes: schedule.startMinutes,
        endMinutes: schedule.endMinutes,
        scheduledStartAt: schedule.scheduledStartAt,
        scheduledEndAt: schedule.scheduledEndAt,
        startMode: input.startMode,
        attendanceMethod: input.attendanceMethod,
        reminderOffsetsMin: offsets,
        audience: spec,
        expectedCount: roster.length,
        conductedBy: access.employeeId ?? actor.actorId,
        createdByPrincipalId: actor.actorId,
        assignedToEmployeeId: input.responsibleEmployeeId ?? null,
        assignedByPrincipalId:
          input.responsibleEmployeeId !== undefined ? actor.actorId : null,
      });
      await repos.expectations.replaceForSession(companyId, session.id, roster);
      await repos.audit.record(
        auditEntry(actor, {
          action: 'TVT_SESSION_CREATED',
          entityType: 'SAFETY_TVT_SESSION',
          entityId: session.id,
          companyId,
          statusAfter: session.status,
          metadata: {
            expectedCount: roster.length,
            startMode: input.startMode,
            assignedToEmployeeId: session.assignedToEmployeeId,
          },
        }),
      );
      if (session.assignedToEmployeeId !== null) {
        const row = await repos.assignments.create({
          companyId,
          sessionId: session.id,
          action: 'ASSIGNED',
          fromEmployeeId: null,
          toEmployeeId: session.assignedToEmployeeId,
          reason: null,
          actorPrincipalId: actor.actorId,
        });
        await this.emitAssignmentNotice(
          repos,
          companyId,
          session,
          row.id,
          'ASSIGNED',
          null,
          session.assignedToEmployeeId,
        );
      }
      return session;
    });
  }

  // -------------------------------------------- recurring daily schedules
  private static hhmm(minutes: number): string {
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
  }

  async createSchedule(
    actor: ActorContext,
    companyId: string,
    input: {
      siteId: string;
      title: string;
      description?: string;
      trainerName?: string;
      meetingPoint?: string;
      startTime: string;
      endTime: string;
      attendanceMethod: 'QR' | 'MANUAL' | 'BOTH';
      reminderOffsetsMin?: number[];
      audience: TvtAudienceSpec;
      effectiveFrom?: string;
      effectiveUntil?: string;
      defaultAssigneeId?: string;
    },
  ): Promise<TvtRecurringSchedule> {
    return this.uow.run(async (repos) => {
      const access = await this.assertAnyOperation(repos, actor, companyId, [
        OP_TVT_SESSION_MANAGE,
      ]);
      const site = await this.assertSiteInBoundary(repos, actor, companyId, input.siteId, access);
      if (site.status !== 'ACTIVE') {
        throw new TvtValidationError('siteId', 'site is not ACTIVE');
      }
      const timezone = (site.timezone ?? site.projectTimezone ?? '').trim();
      if (timezone.length === 0) {
        throw new TvtValidationError('siteId', 'site/project has no configured timezone');
      }
      const startMinutes = this.requireTime('startTime', input.startTime);
      const endMinutes = this.requireTime('endTime', input.endTime);
      if (endMinutes <= startMinutes) {
        throw new TvtValidationError('endTime', 'must be after startTime');
      }
      // Prove the window resolves under the site timezone on a real date —
      // an invalid tz name or nonexistent wall-clock fails here, not in the
      // nightly materializer.
      localDateTimeToUtc('2026-01-05', input.startTime, timezone);
      const offsets = this.requireOffsets(input.reminderOffsetsMin);
      const spec = this.requireAudience(input.audience);
      const roster = await this.materializeRoster(repos, companyId, site, spec);
      if (
        input.effectiveFrom !== undefined &&
        input.effectiveUntil !== undefined &&
        input.effectiveFrom > input.effectiveUntil
      ) {
        throw new TvtValidationError('effectiveUntil', 'must not be before effectiveFrom');
      }
      if (input.defaultAssigneeId !== undefined) {
        await this.requireAssigneeEligible(
          repos,
          companyId,
          { siteId: site.id, projectId: site.projectId },
          input.defaultAssigneeId,
        );
      }
      const schedule = await repos.schedules.create({
        companyId,
        siteId: site.id,
        projectId: site.projectId,
        title: input.title.trim(),
        description: input.description?.trim() ?? null,
        trainerName: input.trainerName?.trim() ?? null,
        meetingPoint: input.meetingPoint?.trim() ?? null,
        timezone,
        startMinutes,
        endMinutes,
        attendanceMethod: input.attendanceMethod,
        reminderOffsetsMin: offsets,
        audience: spec,
        expectedCount: roster.length,
        effectiveFrom: input.effectiveFrom ?? null,
        effectiveUntil: input.effectiveUntil ?? null,
        defaultAssigneeId: input.defaultAssigneeId ?? null,
        createdByPrincipalId: actor.actorId,
      });
      await repos.audit.record(
        auditEntry(actor, {
          action: 'TVT_SCHEDULE_CREATED',
          entityType: 'SAFETY_TVT_SCHEDULE',
          entityId: schedule.id,
          companyId,
          statusAfter: schedule.status,
          metadata: { expectedCount: roster.length },
        }),
      );
      return schedule;
    });
  }

  async listSchedules(
    actor: ActorContext,
    companyId: string,
    filter: { siteId: string; status?: TvtScheduleStatus; cursor?: string; limit: number },
  ): Promise<TvtPage<TvtRecurringSchedule>> {
    return this.uow.run(async (repos) => {
      const access = await this.assertAnyOperation(repos, actor, companyId, [OP_TVT_SESSION_VIEW]);
      await this.assertSiteInBoundary(repos, actor, companyId, filter.siteId, access);
      return repos.schedules.list(companyId, filter);
    });
  }

  async getSchedule(
    actor: ActorContext,
    companyId: string,
    id: string,
  ): Promise<TvtRecurringSchedule> {
    return this.uow.run(async (repos) => {
      const access = await this.assertAnyOperation(repos, actor, companyId, [OP_TVT_SESSION_VIEW]);
      const schedule = await repos.schedules.findById(companyId, id);
      if (schedule === null) throw new TvtEntityNotFoundError('TVT schedule');
      await this.assertSiteInBoundary(repos, actor, companyId, schedule.siteId, access);
      return schedule;
    });
  }

  async patchSchedule(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: {
      title?: string;
      description?: string;
      trainerName?: string;
      meetingPoint?: string;
      startTime?: string;
      endTime?: string;
      attendanceMethod?: 'QR' | 'MANUAL' | 'BOTH';
      reminderOffsetsMin?: number[];
      audience?: TvtAudienceSpec;
      status?: TvtScheduleStatus;
      effectiveFrom?: string;
      effectiveUntil?: string;
      /** Present = change the default; null clears it. */
      defaultAssigneeId?: string | null;
      expectedVersion: number;
    },
  ): Promise<TvtRecurringSchedule> {
    return this.uow.run(async (repos) => {
      const access = await this.assertAnyOperation(repos, actor, companyId, [
        OP_TVT_SESSION_MANAGE,
      ]);
      const schedule = await repos.schedules.findById(companyId, id);
      if (schedule === null) throw new TvtEntityNotFoundError('TVT schedule');
      const site = await this.assertSiteInBoundary(
        repos,
        actor,
        companyId,
        schedule.siteId,
        access,
      );
      const data: Record<string, unknown> = {};
      if (input.title !== undefined) data.title = input.title.trim();
      if (input.description !== undefined) data.description = input.description.trim();
      if (input.trainerName !== undefined) data.trainerName = input.trainerName.trim();
      if (input.meetingPoint !== undefined) data.meetingPoint = input.meetingPoint.trim();
      if (input.startTime !== undefined)
        data.startMinutes = this.requireTime('startTime', input.startTime);
      if (input.endTime !== undefined) data.endMinutes = this.requireTime('endTime', input.endTime);
      const nextStart = (data.startMinutes as number | undefined) ?? schedule.startMinutes;
      const nextEnd = (data.endMinutes as number | undefined) ?? schedule.endMinutes;
      if (nextEnd <= nextStart) {
        throw new TvtValidationError('endTime', 'must be after startTime');
      }
      if (input.startTime !== undefined) {
        localDateTimeToUtc('2026-01-05', input.startTime, schedule.timezone);
      }
      if (input.attendanceMethod !== undefined) data.attendanceMethod = input.attendanceMethod;
      if (input.reminderOffsetsMin !== undefined)
        data.reminderOffsetsMin = this.requireOffsets(input.reminderOffsetsMin);
      if (input.audience !== undefined) {
        const spec = this.requireAudience(input.audience);
        data.audience = spec;
        data.expectedCount = (await this.materializeRoster(repos, companyId, site, spec)).length;
      }
      if (input.status !== undefined) data.status = input.status;
      if (input.effectiveFrom !== undefined) data.effectiveFrom = input.effectiveFrom;
      if (input.effectiveUntil !== undefined) data.effectiveUntil = input.effectiveUntil;
      if (input.defaultAssigneeId !== undefined) {
        if (input.defaultAssigneeId !== null) {
          await this.requireAssigneeEligible(
            repos,
            companyId,
            { siteId: schedule.siteId, projectId: schedule.projectId },
            input.defaultAssigneeId,
          );
        }
        data.defaultAssigneeId = input.defaultAssigneeId;
      }
      if (Object.keys(data).length === 0) return schedule;
      const updated = await repos.schedules.update(companyId, id, input.expectedVersion, data);
      if (updated === null) {
        throw new TvtConflictError('schedule was modified concurrently — reload and retry');
      }
      let propagatedSessionCount = 0;
      if (typeof input.defaultAssigneeId === 'string') {
        const nextAssigneeId = input.defaultAssigneeId;
        const upcoming = await repos.sessions.list(companyId, {
          scheduleId: id,
          status: 'SCHEDULED',
          unassignedOnly: true,
          limit: 100,
        });
        const now = this.now();
        for (const sess of upcoming.items) {
          if (sess.assignedToEmployeeId !== null) continue;
          const assigned = await repos.sessions.transition(
            companyId,
            sess.id,
            ['SCHEDULED'],
            {
              assignedToEmployeeId: nextAssigneeId,
              assignedAt: now,
              assignedByPrincipalId: actor.actorId,
            },
            sess.version,
          );
          if (assigned === null) continue;
          const ledgerRow = await repos.assignments.create({
            companyId,
            sessionId: assigned.id,
            action: 'ASSIGNED',
            fromEmployeeId: null,
            toEmployeeId: nextAssigneeId,
            reason: 'Propagated from schedule default assignee',
            actorPrincipalId: actor.actorId,
          });
          await this.emitAssignmentNotice(
            repos,
            companyId,
            assigned,
            ledgerRow.id,
            'ASSIGNED',
            null,
            nextAssigneeId,
          );
          propagatedSessionCount += 1;
        }
      }
      await repos.audit.record(
        auditEntry(actor, {
          action: 'TVT_SCHEDULE_UPDATED',
          entityType: 'SAFETY_TVT_SCHEDULE',
          entityId: id,
          companyId,
          statusBefore: schedule.status,
          statusAfter: updated.status,
          metadata: { fields: Object.keys(data), propagatedSessionCount },
        }),
      );
      return updated;
    });
  }

  /**
   * Worker sweep — materialize one SCHEDULED session per ACTIVE schedule
   * for the site's current local date (and tomorrow, so reminders up to the
   * max offset horizon already exist). Generation is deduped by
   * findByScheduleAndDate + @@unique(scheduleId, businessDate); roster is
   * freshly materialized each day so workforce changes are picked up.
   */
  async materializeDueSessions(): Promise<{ materialized: number }> {
    const now = this.now();
    const schedules = await this.uow.run((repos) => repos.schedules.listActive());
    let materialized = 0;
    for (const sched of schedules) {
      const today = localDateFor(now, sched.timezone);
      for (const localDate of [today, nextLocalDate(today)]) {
        if (sched.effectiveFrom !== null && localDate < sched.effectiveFrom) continue;
        if (sched.effectiveUntil !== null && localDate > sched.effectiveUntil) continue;
        let window_: { scheduledStartAt: Date; scheduledEndAt: Date };
        try {
          window_ = this.resolveSchedule({
            localDate,
            startTime: TvtService.hhmm(sched.startMinutes),
            endTime: TvtService.hhmm(sched.endMinutes),
            timezone: sched.timezone,
          });
        } catch {
          continue; // local window nonexistent/ambiguous that day (DST) — skip
        }
        if (window_.scheduledEndAt.getTime() <= now.getTime()) continue;
        const created = await this.uow.run(async (repos) => {
          if ((await repos.sessions.findByScheduleAndDate(sched.id, localDate)) !== null)
            return null;
          const site = await repos.sites.findById(sched.companyId, sched.siteId);
          if (site === null) return null;
          const roster = await this.materializeRoster(repos, sched.companyId, site, sched.audience);
          // Copy the schedule's default assignee only while they remain
          // eligible — an ineligible default never silently substitutes
          // another employee; the session is generated unassigned and
          // flagged for PI/PD attention instead.
          let assignedTo: string | null = null;
          let ineligibleReasons: string[] = [];
          if (sched.defaultAssigneeId !== null) {
            const eligibility = await this.checkAssigneeEligibility(
              repos,
              sched.companyId,
              { siteId: sched.siteId, projectId: sched.projectId ?? site.projectId },
              sched.defaultAssigneeId,
            );
            if (eligibility.ok) assignedTo = sched.defaultAssigneeId;
            else ineligibleReasons = eligibility.reasons;
          }
          const session = await repos.sessions.create({
            companyId: sched.companyId,
            siteId: sched.siteId,
            projectId: sched.projectId ?? site.projectId,
            businessDate: localDate,
            topic: sched.title,
            title: sched.title,
            description: sched.description,
            trainerName: sched.trainerName,
            meetingPoint: sched.meetingPoint,
            timezone: sched.timezone,
            startMinutes: sched.startMinutes,
            endMinutes: sched.endMinutes,
            scheduledStartAt: window_.scheduledStartAt,
            scheduledEndAt: window_.scheduledEndAt,
            startMode: 'AUTOMATIC',
            attendanceMethod: sched.attendanceMethod,
            reminderOffsetsMin: sched.reminderOffsetsMin,
            audience: sched.audience,
            expectedCount: roster.length,
            conductedBy: sched.createdByPrincipalId ?? SYSTEM_PRINCIPAL_ID,
            createdByPrincipalId: sched.createdByPrincipalId ?? SYSTEM_PRINCIPAL_ID,
            scheduleId: sched.id,
            assignedToEmployeeId: assignedTo,
            assignedByPrincipalId: assignedTo !== null ? SYSTEM_PRINCIPAL_ID : null,
          });
          await repos.expectations.replaceForSession(sched.companyId, session.id, roster);
          await repos.audit.record(
            auditEntry(
              { actorId: 'SYSTEM', actorType: 'SYSTEM' },
              {
                action: 'TVT_SESSION_CREATED',
                entityType: 'SAFETY_TVT_SESSION',
                entityId: session.id,
                companyId: sched.companyId,
                statusAfter: session.status,
                metadata: {
                  automatic: true,
                  scheduleId: sched.id,
                  localDate,
                  assignedToEmployeeId: assignedTo,
                  assigneeSkipped:
                    sched.defaultAssigneeId !== null && assignedTo === null
                      ? { defaultAssigneeId: sched.defaultAssigneeId, reasons: ineligibleReasons }
                      : undefined,
                },
              },
            ),
          );
          if (assignedTo !== null) {
            const row = await repos.assignments.create({
              companyId: sched.companyId,
              sessionId: session.id,
              action: 'ASSIGNED',
              fromEmployeeId: null,
              toEmployeeId: assignedTo,
              reason: 'recurring schedule default',
              actorPrincipalId: SYSTEM_PRINCIPAL_ID,
            });
            await this.emitAssignmentNotice(
              repos,
              sched.companyId,
              session,
              row.id,
              'ASSIGNED',
              null,
              assignedTo,
            );
          } else if (sched.defaultAssigneeId !== null) {
            await this.emitAssignmentAttention(
              sched.companyId,
              session,
              ['DEFAULT_ASSIGNEE_INELIGIBLE', ...ineligibleReasons],
              repos,
            );
          }
          return session;
        });
        if (created !== null) materialized += 1;
      }
    }
    return { materialized };
  }

  // ------------------------------------------------------------------- read
  /**
   * Batched assignment-state computation for a page of sessions:
   * ASSIGNED (currently eligible) or NEEDS_ATTENTION (assignee stale).
   */
  private async assignmentStates(
    repos: TvtRepos,
    companyId: string,
    sessions: readonly TvtSession[],
  ): Promise<Map<string, 'ASSIGNED' | 'NEEDS_ATTENTION'>> {
    const states = new Map<string, 'ASSIGNED' | 'NEEDS_ATTENTION'>();
    const assigneeIds = [
      ...new Set(
        sessions
          .map((s) => s.assignedToEmployeeId)
          .filter((id): id is string => id !== null),
      ),
    ];
    if (assigneeIds.length === 0) return states;
    const [candidates, scopes] = await Promise.all([
      repos.employees.findAssignees(companyId, assigneeIds),
      repos.departments.safetyMembershipScopes(companyId, assigneeIds),
    ]);
    // Effective ops are resolved per distinct assignee (batched map, never
    // per session) — suppression-aware via the shared operation resolver.
    const opsByEmployee = new Map<string, string[]>();
    await Promise.all(
      assigneeIds.map(async (employeeId) => {
        opsByEmployee.set(employeeId, await this.resolveOperations(companyId, employeeId));
      }),
    );
    for (const session of sessions) {
      const assigneeId = session.assignedToEmployeeId;
      if (assigneeId === null) continue;
      const candidate = candidates.get(assigneeId);
      const cover = scopes.get(assigneeId);
      const ops = opsByEmployee.get(assigneeId) ?? [];
      const eligible =
        candidate?.status === 'ACTIVE' &&
        candidate.principalId !== null &&
        candidate.principalStatus === 'ACTIVE' &&
        cover !== undefined &&
        (cover.companyWide ||
          cover.siteIds.has(session.siteId) ||
          (session.projectId !== null && cover.projectIds.has(session.projectId))) &&
        ops.includes(OP_TVT_SESSION_CONDUCT) &&
        ops.includes(OP_TVT_ATTENDANCE_RECORD);
      states.set(session.id, eligible ? 'ASSIGNED' : 'NEEDS_ATTENTION');
    }
    return states;
  }

  async listSessions(
    actor: ActorContext,
    companyId: string,
    filter: TvtListFilter & { needsAttention?: boolean },
  ): Promise<TvtPage<TvtSession>> {
    return this.uow.run(async (repos) => {
      const access = await this.assertAnyOperation(repos, actor, companyId, [OP_TVT_SESSION_VIEW]);
      if (!access.isOwner) {
        const boundary = await this.getActorBoundary(
          repos,
          actor,
          companyId,
          access.employeeId,
          false,
        );
        if (!boundary.unrestricted) {
          filter.allowedProjectIds = boundary.projectIds;
          filter.allowedSiteIds = boundary.siteIds;
          if (filter.siteId !== undefined && !boundary.siteIds.includes(filter.siteId)) {
            const site = await repos.sites.findById(companyId, filter.siteId);
            if (site === null || !boundary.projectIds.includes(site.projectId)) {
              return { items: [], nextCursor: null };
            }
          }
        }
      }
      const canViewAll = await this.canViewAllAssignedSessions(repos, actor, companyId, access);
      if (!canViewAll) {
        filter.visibleToEmployeeId = access.employeeId;
      }
      const { needsAttention, ...repoFilter } = filter;
      if (needsAttention !== true) return repos.sessions.list(companyId, repoFilter);
      // Assignment staleness can't be expressed in one WHERE (it correlates
      // assignee state to the session's own site) — scan assigned sessions
      // in-scope (bounded), compute states in batch, filter in memory.
      const scanned: TvtSession[] = [];
      let cursor = repoFilter.cursor;
      while (scanned.length < 500) {
        const page = await repos.sessions.list(companyId, {
          ...repoFilter,
          assignedOnly: true,
          limit: 100,
          ...(cursor !== undefined ? { cursor } : {}),
        });
        scanned.push(...page.items);
        cursor = page.nextCursor ?? undefined;
        if (page.nextCursor === null) break;
      }
      const states = await this.assignmentStates(repos, companyId, scanned);
      const attention = scanned.filter((s) => states.get(s.id) === 'NEEDS_ATTENTION');
      const limited = attention.slice(0, repoFilter.limit);
      return {
        items: limited,
        nextCursor:
          attention.length > repoFilter.limit || cursor !== undefined
            ? (limited.at(-1)?.id ?? null)
            : null,
      };
    });
  }

  /**
   * "My TVT Tasks" — the assignee's personal inbox. Identity is derived
   * from the authenticated principal only; a client-supplied employeeId is
   * never consulted. Unassigned and other people's sessions are invisible.
   */
  async myTasks(
    actor: ActorContext,
    companyId: string,
    filter: {
      siteId?: string;
      status?: TvtSession['status'];
      dateFrom?: string;
      dateTo?: string;
      cursor?: string;
      limit: number;
    },
  ): Promise<TvtPage<TvtMyTaskItem>> {
    return this.uow.run(async (repos) => {
      const employee = await repos.employees.findByPrincipal(companyId, actor.actorId);
      if (employee === null) return { items: [], nextCursor: null };
      const page = await repos.sessions.list(companyId, {
        assignedToEmployeeId: employee.id,
        ...(filter.siteId !== undefined ? { siteId: filter.siteId } : {}),
        ...(filter.status !== undefined ? { status: filter.status } : {}),
        ...(filter.dateFrom !== undefined ? { dateFrom: filter.dateFrom } : {}),
        ...(filter.dateTo !== undefined ? { dateTo: filter.dateTo } : {}),
        ...(filter.cursor !== undefined ? { cursor: filter.cursor } : {}),
        limit: filter.limit,
      });
      const [counts, states] = await Promise.all([
        repos.expectations.countsForSessions(companyId, page.items.map((s) => s.id)),
        this.assignmentStates(repos, companyId, page.items),
      ]);
      const now = this.now();
      const items = page.items.map((s): TvtMyTaskItem => {
        const state = states.get(s.id) ?? 'NEEDS_ATTENTION';
        const eligible = state === 'ASSIGNED';
        const windowOpen =
          s.scheduledEndAt === null || now.getTime() < s.scheduledEndAt.getTime();
        return {
          sessionId: s.id,
          title: s.title ?? s.topic,
          topic: s.topic,
          siteId: s.siteId,
          meetingPoint: s.meetingPoint,
          businessDate: s.businessDate,
          timezone: s.timezone,
          scheduledStartAt: s.scheduledStartAt,
          scheduledEndAt: s.scheduledEndAt,
          startMode: s.startMode,
          attendanceMethod: s.attendanceMethod,
          assignedToEmployeeId: s.assignedToEmployeeId ?? employee.id,
          assignedAt: s.assignedAt,
          assignmentState: state,
          status: s.status,
          counts: counts.get(s.id) ?? { total: 0, pending: 0, present: 0, absent: 0 },
          // Safe action hints — the server re-validates on every mutation;
          // a stale hint can never grant authority.
          actions: {
            canStart: eligible && s.status === 'SCHEDULED' && windowOpen,
            canMarkAttendance: eligible && s.status === 'OPEN' && windowOpen,
            canClose: eligible && s.status === 'OPEN',
          },
          version: s.version,
        };
      });
      return { items, nextCursor: page.nextCursor };
    });
  }

  async getSession(actor: ActorContext, companyId: string, sessionId: string): Promise<TvtSession> {
    return this.uow.run(async (repos) => {
      const access = await this.assertAnyOperation(repos, actor, companyId, [OP_TVT_SESSION_VIEW]);
      const session = await this.loadSession(repos, actor, companyId, sessionId, access);
      const canViewAll = await this.canViewAllAssignedSessions(repos, actor, companyId, access);
      if (
        !canViewAll &&
        session.assignedToEmployeeId !== null &&
        session.assignedToEmployeeId !== access.employeeId
      ) {
        throw new ForbiddenError(
          'TVT_SESSION_NOT_ASSIGNED_TO_ACTOR',
          'This TVT session is assigned to another employee',
        );
      }
      return session;
    });
  }

  async listRoster(
    actor: ActorContext,
    companyId: string,
    sessionId: string,
    filter: { status?: TvtExpectationStatus; cursor?: string; limit: number },
  ): Promise<TvtPage<TvtRosterEntry>> {
    return this.uow.run(async (repos) => {
      const access = await this.assertAnyOperation(repos, actor, companyId, [OP_TVT_SESSION_VIEW]);
      await this.loadSession(repos, actor, companyId, sessionId, access);
      return repos.expectations.list(companyId, sessionId, filter);
    });
  }

  async listCorrections(
    actor: ActorContext,
    companyId: string,
    sessionId: string,
  ): Promise<TvtCorrection[]> {
    return this.uow.run(async (repos) => {
      const access = await this.assertAnyOperation(repos, actor, companyId, [OP_TVT_SESSION_VIEW]);
      await this.loadSession(repos, actor, companyId, sessionId, access);
      return repos.corrections.list(companyId, sessionId);
    });
  }

  private formatExportInstant(date: Date | null | undefined, timeZone: string): string {
    if (!date) return '-';
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).formatToParts(date);
      const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00';
      const hh = String(Number(get('hour')) % 24).padStart(2, '0');
      return `${get('year')}-${get('month')}-${get('day')} ${hh}:${get('minute')}`;
    } catch {
      return date.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
    }
  }

  async exportSession(
    actor: ActorContext,
    companyId: string,
    sessionId: string,
    opts: { format: TvtExportFormat; status: TvtExportRosterFilter },
  ): Promise<{ buffer: Buffer; contentType: string; fileName: string }> {
    const payload = await this.uow.run(async (repos) => {
      const access = await this.assertAnyOperation(repos, actor, companyId, [OP_TVT_SESSION_VIEW]);
      const session = await this.loadSession(repos, actor, companyId, sessionId, access);
      if (session.scheduledStartAt === null) {
        throw new TvtEntityNotFoundError('TVT session');
      }

      const [site, project, allRoster, corrections, reminders] = await Promise.all([
        repos.sites.findById(companyId, session.siteId),
        session.projectId !== null && repos.projects !== undefined
          ? repos.projects.findById(companyId, session.projectId)
          : Promise.resolve(null),
        repos.expectations.listAllForExport !== undefined
          ? repos.expectations.listAllForExport(companyId, session.id)
          : repos.expectations.list(companyId, session.id, { limit: 1000 }).then((p) => p.items),
        repos.corrections.list(companyId, session.id),
        repos.reminderDispatches.list(companyId, session.id),
      ]);

      const principalIds = new Set<string>();
      if (session.startedByPrincipalId) principalIds.add(session.startedByPrincipalId);
      if (session.closedByPrincipalId) principalIds.add(session.closedByPrincipalId);
      if (session.cancelledByPrincipalId) principalIds.add(session.cancelledByPrincipalId);
      for (const r of allRoster) {
        if (r.markedByPrincipalId) principalIds.add(r.markedByPrincipalId);
      }
      for (const c of corrections) {
        principalIds.add(c.correctedByPrincipalId);
      }

      const principalMap =
        principalIds.size > 0 && repos.employees.findNamesByPrincipalIds !== undefined
          ? await repos.employees.findNamesByPrincipalIds(companyId, [...principalIds])
          : new Map<string, { employeeCode: string; displayName: string }>();

      const resolvePrincipal = (pid: string | null): string => {
        if (!pid) return '-';
        const info = principalMap.get(pid);
        return info ? `${info.displayName} (${info.employeeCode})` : pid;
      };

      const tz = session.timezone ?? site?.timezone ?? site?.projectTimezone ?? 'UTC';
      const rosterByEmpId = new Map(allRoster.map((r) => [r.employeeId, r]));

      let expectedCount = 0;
      let presentCount = 0;
      let absentCount = 0;
      let pendingCount = 0;
      let walkInCount = 0;
      for (const r of allRoster) {
        if (r.expected) expectedCount += 1;
        else walkInCount += 1;
        if (r.status === 'PRESENT') presentCount += 1;
        else if (r.status === 'ABSENT') absentCount += 1;
        else pendingCount += 1;
      }

      const filteredRoster =
        opts.status === 'ALL' ? allRoster : allRoster.filter((r) => r.status === opts.status);

      return {
        sessionId: session.id,
        title: session.title ?? session.topic,
        topic: session.topic,
        description: session.description,
        status: session.status,
        scheduleId: session.scheduleId,
        siteLabel: site ? `${site.name} (${site.code})` : session.siteId,
        projectLabel: project ? `${project.name} (${project.code})` : (session.projectId ?? '-'),
        timezone: tz,
        businessDate: session.businessDate,
        scheduledStart: this.formatExportInstant(session.scheduledStartAt, tz),
        scheduledEnd: this.formatExportInstant(session.scheduledEndAt, tz),
        startMode: session.startMode,
        attendanceMethod: session.attendanceMethod,
        trainerName: session.trainerName,
        meetingPoint: session.meetingPoint,
        startedAt: this.formatExportInstant(session.startedAt, tz),
        startedBy: resolvePrincipal(session.startedByPrincipalId),
        closedAt: this.formatExportInstant(session.closedAt, tz),
        closedBy: resolvePrincipal(session.closedByPrincipalId),
        cancelledAt: this.formatExportInstant(session.cancelledAt, tz),
        cancelledBy: resolvePrincipal(session.cancelledByPrincipalId),
        cancelReason: session.cancelReason,
        counts: {
          expectedCount,
          presentCount,
          absentCount,
          pendingCount,
          walkInCount,
        },
        roster: filteredRoster.map((r) => ({
          displayName: r.displayName,
          employeeCode: r.employeeCode,
          labourId: r.labourId ?? null,
          status: r.status,
          expected: r.expected,
          method: r.method,
          markedAt: this.formatExportInstant(r.markedAt, tz),
          markedBy: resolvePrincipal(r.markedByPrincipalId),
        })),
        corrections: corrections.map((c) => {
          const worker = rosterByEmpId.get(c.employeeId);
          return {
            displayName: worker?.displayName ?? c.employeeId,
            employeeCode: worker?.employeeCode ?? '-',
            fromStatus: c.fromStatus,
            toStatus: c.toStatus,
            reason: c.reason,
            correctedBy: resolvePrincipal(c.correctedByPrincipalId),
            correctedAt: this.formatExportInstant(c.createdAt, tz),
          };
        }),
        reminders: reminders.map((r) => ({
          offsetMinutes: r.offsetMinutes,
          dueAt: this.formatExportInstant(r.dueAt, tz),
          status: r.status,
          recipientCount: r.recipientCount,
          dispatchedAt: this.formatExportInstant(r.dispatchedAt, tz),
        })),
      };
    });

    const fileName = buildTvtExportFileName(payload.title, payload.businessDate, opts.format);
    if (opts.format === 'pdf') {
      const buffer = await renderTvtExportPdf(payload);
      return { buffer, contentType: 'application/pdf', fileName };
    }
    const buffer = renderTvtExportCsv(payload);
    return { buffer, contentType: 'text/csv; charset=utf-8', fileName };
  }

  // ------------------------------------------------------------------ patch
  async patchSession(
    actor: ActorContext,
    companyId: string,
    sessionId: string,
    input: PatchTvtSessionInput,
  ): Promise<TvtSession> {
    return this.uow.run(async (repos) => {
      const access = await this.assertAnyOperation(repos, actor, companyId, [
        OP_TVT_SESSION_MANAGE,
      ]);
      const session = await this.loadSession(repos, actor, companyId, sessionId, access);
      if (session.status !== 'SCHEDULED') {
        throw new TvtTransitionError(session.status, 'SCHEDULED');
      }
      if (session.version !== input.expectedVersion) {
        throw new TvtConflictError();
      }

      const data: Record<string, unknown> = {};
      if (input.title !== undefined) {
        data.title = input.title.trim();
        data.topic = input.title.trim();
      }
      if (input.description !== undefined) data.description = input.description.trim();
      if (input.trainerName !== undefined) data.trainerName = input.trainerName.trim();
      if (input.meetingPoint !== undefined) data.meetingPoint = input.meetingPoint.trim();
      if (input.startMode !== undefined) data.startMode = input.startMode;
      if (input.attendanceMethod !== undefined) data.attendanceMethod = input.attendanceMethod;
      if (input.reminderOffsetsMin !== undefined) {
        data.reminderOffsetsMin = this.requireOffsets(input.reminderOffsetsMin);
      }

      const scheduleTouched =
        input.localDate !== undefined ||
        input.startTime !== undefined ||
        input.endTime !== undefined;
      if (scheduleTouched) {
        const timezone = (session.timezone ?? '').trim();
        if (timezone.length === 0) {
          throw new TvtValidationError('timezone', 'session has no stored timezone');
        }
        const schedule = this.resolveSchedule({
          localDate: input.localDate ?? session.businessDate,
          startTime: input.startTime ?? minutesToHhmm(session.startMinutes),
          endTime: input.endTime ?? minutesToHhmm(session.endMinutes),
          timezone,
        });
        data.businessDate = input.localDate ?? session.businessDate;
        data.startMinutes = schedule.startMinutes;
        data.endMinutes = schedule.endMinutes;
        data.scheduledStartAt = schedule.scheduledStartAt;
        data.scheduledEndAt = schedule.scheduledEndAt;
      }

      let rosterCount: number | null = null;
      let spec: TvtAudienceSpec | null = null;
      if (input.audience !== undefined) {
        const site = await repos.sites.findById(companyId, session.siteId);
        if (site === null) throw new TvtEntityNotFoundError('Site');
        spec = this.requireAudience(input.audience);
        const roster = await this.materializeRoster(repos, companyId, site, spec);
        rosterCount = await repos.expectations.replaceForSession(companyId, session.id, roster);
        data.audience = spec;
        data.expectedCount = rosterCount;
      }

      const updated = await repos.sessions.transition(
        companyId,
        sessionId,
        ['SCHEDULED'],
        data,
        input.expectedVersion,
      );
      if (updated === null) throw new TvtConflictError();
      await repos.audit.record(
        auditEntry(actor, {
          action: 'TVT_SESSION_UPDATED',
          entityType: 'SAFETY_TVT_SESSION',
          entityId: sessionId,
          companyId,
          statusAfter: updated.status,
          metadata: { audienceReMaterialized: spec !== null, expectedCount: rosterCount },
        }),
      );
      if (scheduleTouched && updated.assignedToEmployeeId !== null) {
        const principals = await repos.employees.principalIdsFor(companyId, [
          updated.assignedToEmployeeId,
        ]);
        const pid = principals.get(updated.assignedToEmployeeId);
        if (pid !== undefined) {
          const label = updated.title ?? updated.topic;
          await repos.outbox.record({
            companyId,
            eventType: 'TVT_SESSION_RESCHEDULED',
            aggregateType: 'SAFETY_TVT_SESSION',
            aggregateId: updated.id,
            eventKey: `tvt-session-rescheduled:${updated.id}:${updated.version}`,
            recipientPrincipalIds: [pid],
            summary: {
              title: label,
              businessDate: updated.businessDate,
              startTime: updated.startMinutes !== null ? minutesToHhmm(updated.startMinutes) : '',
            },
            titles: { [pid]: `TVT rescheduled: ${label}` },
            emails: {
              [pid]: {
                subject: `Toolbox Talk "${label}" was rescheduled`,
                bodyText: `"${label}" now runs on ${updated.businessDate} at ${updated.startMinutes !== null ? minutesToHhmm(updated.startMinutes) : 'the scheduled time'} (${updated.timezone ?? 'site time'}).`,
                appPath: `/tvt/sessions/${updated.id}`,
              },
            },
          });
        }
      }
      return updated;
    });
  }

  // ----------------------------------------------------------------- cancel
  async cancelSession(
    actor: ActorContext,
    companyId: string,
    sessionId: string,
    input: { reason: string; expectedVersion: number },
  ): Promise<TvtSession> {
    return this.uow.run(async (repos) => {
      const access = await this.assertAnyOperation(repos, actor, companyId, [
        OP_TVT_SESSION_MANAGE,
      ]);
      const session = await this.loadSession(repos, actor, companyId, sessionId, access);
      const updated = await repos.sessions.transition(
        companyId,
        sessionId,
        ['SCHEDULED', 'OPEN'],
        {
          status: 'CANCELLED',
          cancelledAt: this.now(),
          cancelReason: input.reason.trim(),
          cancelledByPrincipalId: actor.actorId,
        },
        input.expectedVersion,
      );
      if (updated === null) {
        if (session.version !== input.expectedVersion) throw new TvtConflictError();
        throw new TvtTransitionError(session.status, 'CANCELLED');
      }
      await repos.audit.record(
        auditEntry(actor, {
          action: 'TVT_SESSION_CANCELLED',
          entityType: 'SAFETY_TVT_SESSION',
          entityId: sessionId,
          companyId,
          statusBefore: session.status,
          statusAfter: 'CANCELLED',
          metadata: { reason: input.reason.trim() },
        }),
      );
      if (updated.assignedToEmployeeId !== null) {
        const principals = await repos.employees.principalIdsFor(companyId, [
          updated.assignedToEmployeeId,
        ]);
        const pid = principals.get(updated.assignedToEmployeeId);
        if (pid !== undefined) {
          const label = updated.title ?? updated.topic;
          await repos.outbox.record({
            companyId,
            eventType: 'TVT_SESSION_CANCELLED',
            aggregateType: 'SAFETY_TVT_SESSION',
            aggregateId: updated.id,
            eventKey: `tvt-session-cancelled:${updated.id}`,
            recipientPrincipalIds: [pid],
            summary: { title: label, businessDate: updated.businessDate },
            titles: { [pid]: `TVT cancelled: ${label}` },
            emails: {
              [pid]: {
                subject: `Toolbox Talk "${label}" was cancelled`,
                bodyText: `"${label}" scheduled for ${updated.businessDate} was cancelled. You are no longer required to conduct it.`,
                appPath: `/tvt/my-tasks`,
              },
            },
          });
        }
      }
      return updated;
    });
  }

  // -------------------------------------------------- assign / reassign
  /**
   * Single command covering assign (null → employee), reassign
   * (employee → employee) and unassign (employee → null). Only
   * SCHEDULED/OPEN sessions accept responsibility changes — CLOSED and
   * CANCELLED sessions are historical and never rewritten. A reason is
   * mandatory whenever an existing assignment is replaced or cleared.
   * Same-target calls are idempotent no-ops (safe retry).
   */
  async assignResponsibility(
    actor: ActorContext,
    companyId: string,
    sessionId: string,
    input: AssignResponsibilityInput,
  ): Promise<TvtSession> {
    return this.uow.run(async (repos) => {
      const access = await this.assertAnyOperation(repos, actor, companyId, [
        OP_TVT_SESSION_MANAGE,
      ]);
      const session = await this.loadSession(repos, actor, companyId, sessionId, access);
      if (session.status !== 'SCHEDULED' && session.status !== 'OPEN') {
        throw new TvtTransitionError(session.status, 'ASSIGNMENT_CHANGE');
      }
      if (session.version !== input.expectedVersion) throw new TvtConflictError();
      const reason = input.reason?.trim() ?? null;
      const target = input.employeeId;
      if (target === session.assignedToEmployeeId) return session; // retry-safe no-op
      if (session.assignedToEmployeeId !== null && reason === null) {
        throw new TvtValidationError('reason', 'required when replacing or clearing an assignment');
      }
      if (target !== null) {
        await this.requireAssigneeEligible(
          repos,
          companyId,
          { siteId: session.siteId, projectId: session.projectId },
          target,
        );
      }
      const action: TvtAssignmentAction =
        session.assignedToEmployeeId === null
          ? 'ASSIGNED'
          : target === null
            ? 'UNASSIGNED'
            : 'REASSIGNED';
      const updated = await repos.sessions.transition(
        companyId,
        sessionId,
        ['SCHEDULED', 'OPEN'],
        {
          assignedToEmployeeId: target,
          assignedAt: target === null ? null : this.now(),
          assignedByPrincipalId: target === null ? null : actor.actorId,
        },
        input.expectedVersion,
      );
      if (updated === null) throw new TvtConflictError();
      const row = await repos.assignments.create({
        companyId,
        sessionId,
        action,
        fromEmployeeId: session.assignedToEmployeeId,
        toEmployeeId: target,
        reason,
        actorPrincipalId: actor.actorId,
      });
      await repos.audit.record(
        auditEntry(actor, {
          action: `TVT_RESPONSIBILITY_${action}`,
          entityType: 'SAFETY_TVT_SESSION',
          entityId: sessionId,
          companyId,
          statusBefore: session.status,
          statusAfter: updated.status,
          metadata: {
            fromEmployeeId: session.assignedToEmployeeId,
            toEmployeeId: target,
            reason,
          },
        }),
      );
      await this.emitAssignmentNotice(
        repos,
        companyId,
        updated,
        row.id,
        action,
        session.assignedToEmployeeId,
        target,
      );
      return updated;
    });
  }

  /** Assignment ledger for a session — PI/PD oversight + audit trail. */
  async listAssignmentHistory(
    actor: ActorContext,
    companyId: string,
    sessionId: string,
  ): Promise<TvtSessionAssignment[]> {
    return this.uow.run(async (repos) => {
      const access = await this.assertAnyOperation(repos, actor, companyId, [OP_TVT_SESSION_VIEW]);
      await this.loadSession(repos, actor, companyId, sessionId, access);
      return repos.assignments.list(companyId, sessionId);
    });
  }

  // ------------------------------------------------------------------ start
  /**
   * Manual start. MANUAL sessions require it; AUTOMATIC sessions may be
   * started early by an authorized Safety user. Starting after the scheduled
   * end is always rejected.
   */
  async startSession(
    actor: ActorContext,
    companyId: string,
    sessionId: string,
  ): Promise<TvtSession> {
    return this.withStaleAssigneeAttention(companyId, sessionId, async (repos) => {
      const access = await this.assertAnyOperation(repos, actor, companyId, [
        OP_TVT_SESSION_CONDUCT,
      ]);
      const session = await this.loadSession(repos, actor, companyId, sessionId, access);
      await this.assertSessionOperator(repos, companyId, session, access);
      if (session.status !== 'SCHEDULED') {
        throw new TvtTransitionError(session.status, 'OPEN');
      }
      const now = this.now();
      if (session.startMode === 'AUTOMATIC') {
        throw new TvtValidationError(
          'start',
          'this session starts automatically at its scheduled time',
        );
      }
      if (session.scheduledEndAt !== null && now.getTime() >= session.scheduledEndAt.getTime()) {
        throw new TvtValidationError('start', 'scheduled end time has already passed');
      }
      const updated = await repos.sessions.transition(companyId, sessionId, ['SCHEDULED'], {
        status: 'OPEN',
        startedAt: now,
        startedByPrincipalId: actor.actorId,
      });
      if (updated === null) throw new TvtConflictError();
      await repos.audit.record(
        auditEntry(actor, {
          action: 'TVT_SESSION_STARTED',
          entityType: 'SAFETY_TVT_SESSION',
          entityId: sessionId,
          companyId,
          statusBefore: 'SCHEDULED',
          statusAfter: 'OPEN',
        }),
      );
      return updated;
    });
  }

  // ------------------------------------------------------------- attendance
  private async syncLabourWorkAttendance(
    repos: TvtRepos,
    actor: ActorContext,
    companyId: string,
    session: { siteId: string; projectId: string | null; businessDate: string },
    access: { employeeId: string | null },
    employeeIds: readonly string[],
    now: Date,
  ): Promise<void> {
    if (employeeIds.length === 0 || repos.workAttendance === undefined) return;
    await repos.workAttendance.autoPunchInLabours({
      companyId,
      siteId: session.siteId,
      projectId: session.projectId,
      businessDate: session.businessDate,
      employeeIds,
      punchInAt: now,
      supervisorEmployeeId: access.employeeId ?? actor.actorId,
    });
  }

  /**
   * Minimal Slice-1 write path: mark expected workers PRESENT manually.
   * Idempotent — already-PRESENT rows are reported, not duplicated. Workers
   * outside the frozen roster are recorded as walk-ins. Every PRESENT row
   * writes a SafetyTvtAttendee row so the existing punch-in TVT gate sees it.
   */
  async markManual(
    actor: ActorContext,
    companyId: string,
    sessionId: string,
    input: { employeeIds: string[]; idempotencyKey: string },
  ): Promise<{
    marked: number;
    alreadyPresent: number;
    walkIns: { employeeId: string }[];
    rejected: { employeeId: string; reason: string }[];
  }> {
    return this.withStaleAssigneeAttention(companyId, sessionId, async (repos) => {
      const access = await this.assertAnyOperation(repos, actor, companyId, [
        OP_TVT_ATTENDANCE_RECORD,
      ]);
      const session = await this.loadSession(repos, actor, companyId, sessionId, access);
      await this.assertSessionOperator(repos, companyId, session, access);
      if (session.status !== 'OPEN') {
        throw new TvtSessionNotOpenError(session.status);
      }
      const now = this.now();
      if (session.scheduledEndAt !== null && now.getTime() >= session.scheduledEndAt.getTime()) {
        throw new TvtAttendanceDeadlineError();
      }
      if (session.attendanceMethod === 'QR') {
        throw new TvtValidationError('attendanceMethod', 'session does not allow manual marking');
      }
      const uniqueIds = [...new Set(input.employeeIds)];
      const bound = await repos.employees.filterSiteBoundIds(companyId, session.siteId, uniqueIds);
      const rejected = uniqueIds
        .filter((id) => !bound.has(id))
        .map((employeeId) => ({ employeeId, reason: 'not site-bound or inactive' }));
      const eligible = uniqueIds.filter((id) => bound.has(id));

      const marked = await repos.expectations.markPresent(companyId, sessionId, eligible, {
        method: 'MANUAL',
        markedByPrincipalId: actor.actorId,
        markedAt: now,
      });
      const markedSet = new Set(marked);
      const rest = eligible.filter((id) => !markedSet.has(id));
      const existing = await repos.expectations.findForEmployees(companyId, sessionId, rest);
      const alreadyPresent: string[] = [];
      const walkIns: string[] = [];
      for (const id of rest) {
        const row = existing.get(id);
        if (row?.status === 'PRESENT') alreadyPresent.push(id);
        else if (row === undefined) walkIns.push(id);
      }
      // Walk-ins: insert as PRESENT (skipDuplicates guards races), then flip
      // any raced PENDING row — every walk-in ends PRESENT exactly once.
      await repos.expectations.createMarked(companyId, sessionId, walkIns, {
        method: 'MANUAL',
        markedByPrincipalId: actor.actorId,
        markedAt: now,
      });
      await repos.expectations.markPresent(companyId, sessionId, walkIns, {
        method: 'MANUAL',
        markedByPrincipalId: actor.actorId,
        markedAt: now,
      });
      await repos.gateAttendees.add(companyId, sessionId, [...marked, ...walkIns], now);
      await this.syncLabourWorkAttendance(
        repos,
        actor,
        companyId,
        session,
        access,
        [...marked, ...alreadyPresent, ...walkIns],
        now,
      );
      if (marked.length > 0 || walkIns.length > 0) {
        await repos.audit.record(
          auditEntry(actor, {
            action: 'TVT_ATTENDANCE_MARKED',
            entityType: 'SAFETY_TVT_SESSION',
            entityId: sessionId,
            companyId,
            metadata: {
              method: 'MANUAL',
              marked: marked.length,
              walkIns: walkIns.length,
              employeeIds: [...marked, ...alreadyPresent, ...walkIns],
            },
          }),
        );
      }
      return {
        marked: marked.length,
        alreadyPresent: alreadyPresent.length,
        walkIns: walkIns.map((employeeId) => ({ employeeId })),
        rejected,
      };
    });
  }

  /**
   * Session-bound QR attendance. Reuses the labour-card validation rules —
   * unknown, revoked, cross-company, and site-out-of-scope values all fail
   * with the same opaque 404; the raw QR value is never stored, audited, or
   * logged. Idempotent: repeat scans for the same worker report
   * ALREADY_MARKED without duplicating records.
   */
  async markQr(
    actor: ActorContext,
    companyId: string,
    sessionId: string,
    input: { qrValue: string; idempotencyKey: string },
  ): Promise<{
    outcome: TvtQrOutcome;
    employeeId: string;
    displayName: string;
    employeeCode: string;
    labourId: string;
    markedAt: Date | null;
    expected: boolean;
  }> {
    const rawQr = input.qrValue.trim();
    const qrValue = rawQr.startsWith('LABOUR:') ? rawQr.slice('LABOUR:'.length).trim() : rawQr;
    if (qrValue.length === 0) {
      throw new TvtValidationError('qrValue', 'must be a non-empty card identifier');
    }

    interface Denied {
      denied: true;
      reason: string;
    }
    interface Ok {
      denied: false;
      outcome: TvtQrOutcome;
      employeeId: string;
      displayName: string;
      employeeCode: string;
      labourId: string;
      markedAt: Date | null;
      expected: boolean;
    }

    const result: Denied | Ok = await this.withStaleAssigneeAttention(
      companyId,
      sessionId,
      async (repos) => {
      const access = await this.assertAnyOperation(repos, actor, companyId, [
        OP_TVT_ATTENDANCE_RECORD,
      ]);
      const session = await this.loadSession(repos, actor, companyId, sessionId, access);
      await this.assertSessionOperator(repos, companyId, session, access);
      if (session.status !== 'OPEN') {
        throw new TvtSessionNotOpenError(session.status);
      }
      const nowEarly = this.now();
      if (
        session.scheduledEndAt !== null &&
        nowEarly.getTime() >= session.scheduledEndAt.getTime()
      ) {
        throw new TvtAttendanceDeadlineError();
      }
      if (session.attendanceMethod === 'MANUAL') {
        throw new TvtValidationError('attendanceMethod', 'session does not allow QR attendance');
      }

      const card = await repos.cards.findByQrValue(qrValue);
      if (card?.companyId !== companyId || card.status !== 'ACTIVE') {
        return {
          denied: true,
          reason:
            card === null
              ? 'UNKNOWN'
              : card.companyId !== companyId
                ? 'CROSS_TENANT'
                : 'NOT_ACTIVE',
        };
      }
      const bound = await repos.employees.filterSiteBoundIds(companyId, session.siteId, [
        card.employeeId,
      ]);
      if (!bound.has(card.employeeId)) {
        return { denied: true, reason: 'OUT_OF_SCOPE' };
      }

      const now = this.now();
      const mark = { method: 'QR' as const, markedByPrincipalId: actor.actorId, markedAt: now };
      const flipped = await repos.expectations.markPresent(
        companyId,
        sessionId,
        [card.employeeId],
        mark,
      );

      let outcome: TvtQrOutcome;
      let expected = true;
      if (flipped.length === 1) {
        outcome = 'MARKED';
      } else {
        const existing = await repos.expectations.findByEmployee(
          companyId,
          sessionId,
          card.employeeId,
        );
        if (existing === null) {
          // Walk-in — outside the frozen roster but a valid site-bound worker.
          await repos.expectations.createMarked(companyId, sessionId, [card.employeeId], mark);
          // A raced insert leaves a PENDING row — flip it deterministically.
          await repos.expectations.markPresent(companyId, sessionId, [card.employeeId], mark);
          outcome = 'WALK_IN_MARKED';
          expected = false;
        } else {
          outcome = 'ALREADY_MARKED';
          expected = existing.expected;
        }
      }

      if (outcome !== 'ALREADY_MARKED') {
        // Gate sync in the same transaction — the punch-in TVT gate sees
        // this worker's attendance immediately.
        await repos.gateAttendees.add(companyId, sessionId, [card.employeeId], now);
      }
      await this.syncLabourWorkAttendance(
        repos,
        actor,
        companyId,
        session,
        access,
        [card.employeeId],
        now,
      );
      const info = await repos.employees.displayInfo(companyId, [card.employeeId]);
      const meta = info.get(card.employeeId);
      await repos.audit.record(
        auditEntry(actor, {
          action: 'TVT_QR_ATTENDANCE',
          entityType: 'SAFETY_TVT_SESSION',
          entityId: sessionId,
          companyId,
          metadata: { employeeId: card.employeeId, outcome }, // raw QR never stored
        }),
      );
      return {
        denied: false,
        outcome,
        employeeId: card.employeeId,
        displayName: meta?.displayName ?? '',
        employeeCode: meta?.employeeCode ?? '',
        labourId: card.cardSerialNo,
        markedAt: outcome === 'ALREADY_MARKED' ? null : now,
        expected,
      };
      },
    );

    if (result.denied) {
      // Denial audit lands in a second transaction — writing it inside the
      // read tx then throwing would lose it to rollback. Raw QR never stored.
      try {
        await this.uow.run(async (repos) => {
          await repos.audit.record(
            auditEntry(actor, {
              action: 'TVT_QR_SCAN_DENIED',
              entityType: 'SAFETY_TVT_SESSION',
              entityId: sessionId,
              companyId,
              metadata: { reason: result.reason },
            }),
          );
        });
      } catch {
        // Audit persistence failure must not mask the denial.
      }
      throw new TvtEntityNotFoundError('LabourCard');
    }

    return {
      outcome: result.outcome,
      employeeId: result.employeeId,
      displayName: result.displayName,
      employeeCode: result.employeeCode,
      labourId: result.labourId,
      markedAt: result.markedAt,
      expected: result.expected,
    };
  }

  // ------------------------------------------------------------------ close
  /**
   * Authorized early close + the shared finalization used by the auto-close
   * sweep. Conditional OPEN→CLOSED transition, then PENDING→ABSENT, inside
   * one transaction. PRESENT attendees keep their SafetyTvtAttendee rows —
   * the punch-in gate result never regresses on close.
   */
  async closeSession(
    actor: ActorContext | null,
    companyId: string,
    sessionId: string,
    opts: { expectedVersion?: number } = {},
  ): Promise<TvtSession> {
    return this.withStaleAssigneeAttention(companyId, sessionId, async (repos) => {
      let access: ActorAccess | null = null;
      if (actor !== null) {
        access = await this.assertAnyOperation(repos, actor, companyId, [OP_TVT_SESSION_CONDUCT]);
      }
      const session = await repos.sessions.findById(companyId, sessionId);
      if (session === null) throw new TvtEntityNotFoundError('TVT session');
      if (actor !== null && access !== null) {
        await this.assertSessionInBoundary(repos, actor, companyId, session, access);
        await this.assertSessionOperator(repos, companyId, session, access);
      }
      const now = this.now();
      const updated = await repos.sessions.transition(
        companyId,
        sessionId,
        ['OPEN'],
        {
          status: 'CLOSED',
          closedAt: now,
          ...(actor !== null ? { closedByPrincipalId: actor.actorId } : {}),
        },
        opts.expectedVersion,
      );
      if (updated === null) {
        if (opts.expectedVersion !== undefined && session.version !== opts.expectedVersion) {
          throw new TvtConflictError();
        }
        throw new TvtTransitionError(session.status, 'CLOSED');
      }
      const finalizedAbsent = await repos.expectations.finalizeAbsent(companyId, sessionId, now);
      await repos.audit.record(
        auditEntry(actor ?? { actorId: 'SYSTEM', actorType: 'SYSTEM' }, {
          action: 'TVT_SESSION_CLOSED',
          entityType: 'SAFETY_TVT_SESSION',
          entityId: sessionId,
          companyId,
          statusBefore: 'OPEN',
          statusAfter: 'CLOSED',
          metadata: { finalizedAbsent, automatic: actor === null },
        }),
      );
      return updated;
    });
  }

  // ------------------------------------------------------------- corrections
  /**
   * Post-close only. Requires the dedicated correct operation (never
   * leadership-inheritable), a reason, and optimistic version checking.
   * PRESENT→ABSENT removes the gate attendee row; ABSENT→PRESENT restores it.
   */
  async applyCorrection(
    actor: ActorContext,
    companyId: string,
    sessionId: string,
    input: {
      expectationId: string;
      toStatus: 'PRESENT' | 'ABSENT';
      reason: string;
      expectedVersion: number;
    },
  ): Promise<TvtCorrection> {
    return this.uow.run(async (repos) => {
      const access = await this.assertAnyOperation(repos, actor, companyId, [
        OP_TVT_ATTENDANCE_CORRECT,
      ]);
      const session = await this.loadSession(repos, actor, companyId, sessionId, access);
      if (session.status !== 'CLOSED') {
        throw new TvtTransitionError(session.status, 'CLOSED');
      }
      const expectation = await repos.expectations.findById(companyId, input.expectationId);
      if (expectation?.sessionId !== sessionId) {
        throw new TvtEntityNotFoundError('TVT expectation');
      }
      if (expectation.status === input.toStatus) {
        throw new TvtValidationError('toStatus', 'already in the requested status');
      }
      const now = this.now();
      const updated = await repos.expectations.updateStatusIfVersion(
        companyId,
        expectation.id,
        input.expectedVersion,
        {
          status: input.toStatus,
          method: 'CORRECTION',
          markedAt: input.toStatus === 'PRESENT' ? now : null,
          markedByPrincipalId: actor.actorId,
        },
      );
      if (updated === null) throw new TvtConflictError();
      // Keep the punch-in TVT gate authoritative: PRESENT ⇒ attendee row,
      // anything else ⇒ no row.
      if (input.toStatus === 'PRESENT') {
        await repos.gateAttendees.add(companyId, sessionId, [expectation.employeeId], now);
      } else {
        await repos.gateAttendees.remove(companyId, sessionId, [expectation.employeeId]);
      }
      const correction = await repos.corrections.create({
        companyId,
        sessionId,
        expectationId: expectation.id,
        employeeId: expectation.employeeId,
        fromStatus: expectation.status,
        toStatus: input.toStatus,
        reason: input.reason.trim(),
        correctedByPrincipalId: actor.actorId,
      });
      await repos.audit.record(
        auditEntry(actor, {
          action: 'TVT_ATTENDANCE_CORRECTED',
          entityType: 'SAFETY_TVT_SESSION',
          entityId: sessionId,
          companyId,
          statusBefore: expectation.status,
          statusAfter: input.toStatus,
          metadata: {
            expectationId: expectation.id,
            employeeId: expectation.employeeId,
            reason: input.reason.trim(),
          },
        }),
      );
      return correction;
    });
  }

  // -------------------------------------------------------------- reminders
  /** Dispatch-state inspection — one row per (session, offset) once claimed. */
  async listReminderDispatches(
    actor: ActorContext,
    companyId: string,
    sessionId: string,
  ): Promise<TvtReminderDispatch[]> {
    return this.uow.run(async (repos) => {
      const access = await this.assertAnyOperation(repos, actor, companyId, [OP_TVT_SESSION_VIEW]);
      await this.loadSession(repos, actor, companyId, sessionId, access);
      return repos.reminderDispatches.list(companyId, sessionId);
    });
  }

  /**
   * 60s worker tick. For every configured offset whose dueAt
   * (scheduledStartAt − offset) has passed, atomically claim the
   * (session, offset) dispatch row and emit one durable outbox event.
   *
   * Dedupe: the unique (sessionId, offsetMinutes) claim plus the
   * deterministic outbox eventKey collapse retries, restarts, and
   * concurrent workers to a single send. Cancelled/closed sessions are
   * filtered out — they never dispatch. Edited sessions never resend a
   * claimed offset; unclaimed offsets recompute dueAt from the CURRENT
   * scheduledStartAt (the documented edit rule).
   *
   * Only recipients with a login account (ACTIVE principal) are notified —
   * account-less labourers receive nothing and are never counted.
   */
  async processDueReminders(
    now = this.now(),
  ): Promise<{ sent: number; skipped: number; duplicates: number }> {
    let sent = 0;
    let skipped = 0;
    let duplicates = 0;
    const candidates = await this.uow.run((repos) =>
      repos.sessions.listReminderCandidates(now, MAX_REMINDER_OFFSET_MIN),
    );

    for (const candidate of candidates) {
      if (candidate.scheduledStartAt === null) continue;
      for (const offset of candidate.reminderOffsetsMin) {
        const dueAt = new Date(candidate.scheduledStartAt.getTime() - offset * 60_000);
        if (dueAt.getTime() > now.getTime()) continue;

        const outcome = await this.uow.run(async (repos) => {
          // Re-read inside the claim tx — a cancel/close between the
          // candidate scan and this claim must not dispatch.
          const session = await repos.sessions.findById(candidate.companyId, candidate.id);
          if (session === null || (session.status !== 'SCHEDULED' && session.status !== 'OPEN')) {
            return 'INACTIVE' as const;
          }

          const recipientPrincipalIds = await repos.recipients.resolveSessionPrincipalIds(
            session.companyId,
            session.id,
            session.siteId,
            now,
          );
          // The responsible employee always gets the session reminder too —
          // deduped against attendee recipients via the principal-id set.
          if (session.assignedToEmployeeId !== null) {
            const assigneePrincipals = await repos.employees.principalIdsFor(
              session.companyId,
              [session.assignedToEmployeeId],
            );
            const pid = assigneePrincipals.get(session.assignedToEmployeeId);
            if (pid !== undefined && !recipientPrincipalIds.includes(pid)) {
              recipientPrincipalIds.push(pid);
            }
          }
          const site = await repos.sites.findById(session.companyId, session.siteId);
          const status = recipientPrincipalIds.length > 0 ? 'SENT' : 'SKIPPED_NO_RECIPIENTS';

          const claim = await repos.reminderDispatches.claim({
            companyId: session.companyId,
            sessionId: session.id,
            offsetMinutes: offset,
            dueAt,
            status,
            recipientCount: recipientPrincipalIds.length,
          });
          if (claim === 'DUPLICATE') return 'DUPLICATE' as const;

          if (recipientPrincipalIds.length > 0) {
            const startTime = minutesToHhmm(session.startMinutes);
            const titles: Record<string, string> = {};
            const emails: Record<string, { subject: string; bodyText: string; appPath: string }> =
              {};
            for (const pid of recipientPrincipalIds) {
              titles[pid] =
                `Toolbox Talk: ${session.title ?? session.topic} at ${site?.name ?? 'site'} starts at ${startTime}`;
              emails[pid] = {
                subject: `Toolbox Talk reminder: ${session.title ?? session.topic}`,
                bodyText:
                  `Toolbox Talk "${session.title ?? session.topic}" at ${site?.name ?? 'the site'} ` +
                  `starts at ${startTime} on ${session.businessDate} (${session.timezone ?? 'site time'}).`,
                appPath: `/tvt/sessions/${session.id}`,
              };
            }
            await repos.outbox.record({
              companyId: session.companyId,
              eventType: 'TVT_SESSION_REMINDER',
              aggregateType: 'SAFETY_TVT_SESSION',
              aggregateId: session.id,
              eventKey: `tvt-session-reminder:${session.id}:${offset}`,
              recipientPrincipalIds,
              summary: {
                title: session.title ?? session.topic,
                siteName: site?.name ?? '',
                localDate: session.businessDate,
                startTime,
                offsetMinutes: String(offset),
              },
              titles,
              emails,
            });
          }
          await repos.audit.record(
            auditEntry(
              { actorId: 'SYSTEM', actorType: 'SYSTEM' },
              {
                action: 'TVT_REMINDER_DISPATCHED',
                entityType: 'SAFETY_TVT_SESSION',
                entityId: session.id,
                companyId: session.companyId,
                metadata: {
                  offsetMinutes: offset,
                  status,
                  recipientCount: recipientPrincipalIds.length,
                },
              },
            ),
          );
          return status;
        });

        if (outcome === 'SENT') sent += 1;
        else if (outcome === 'SKIPPED_NO_RECIPIENTS') skipped += 1;
        else if (outcome === 'DUPLICATE') duplicates += 1;
      }
    }
    return { sent, skipped, duplicates };
  }

  // ------------------------------------------------------------------ sweep
  /**
   * 60s worker tick. Auto-starts AUTOMATIC sessions whose window opened and
   * closes anything whose window ended — including SCHEDULED sessions that
   * were never started, which close with their full roster ABSENT. Every
   * transition is conditional, so concurrent ticks cannot double-apply.
   */
  async sweepLifecycle(): Promise<{ autoStarted: number; autoClosed: number }> {
    const now = this.now();
    let autoStarted = 0;
    let autoClosed = 0;

    // Due starts: process per-session in its own transaction so a failure on
    // one session cannot block the others.
    const dueStart = await this.uow.run((repos) => repos.sessions.listDueAutoStart(now));
    for (const session of dueStart) {
      if (session.scheduledEndAt !== null && session.scheduledEndAt.getTime() <= now.getTime()) {
        // Window fully elapsed while the scheduler was down — close directly.
        await this.autoCloseScheduled(session);
        autoClosed += 1;
        continue;
      }
      const opened = await this.uow.run(async (repos) => {
        const updated = await repos.sessions.transition(
          session.companyId,
          session.id,
          ['SCHEDULED'],
          { status: 'OPEN', startedAt: now },
        );
        if (updated === null) return false;
        await repos.audit.record(
          auditEntry(
            { actorId: 'SYSTEM', actorType: 'SYSTEM' },
            {
              action: 'TVT_SESSION_STARTED',
              entityType: 'SAFETY_TVT_SESSION',
              entityId: session.id,
              companyId: session.companyId,
              statusBefore: 'SCHEDULED',
              statusAfter: 'OPEN',
              metadata: { automatic: true },
            },
          ),
        );
        return true;
      });
      if (opened) autoStarted += 1;
    }

    const dueClose = await this.uow.run((repos) => repos.sessions.listDueAutoClose(now));
    for (const session of dueClose) {
      try {
        await this.closeSession(null, session.companyId, session.id);
        autoClosed += 1;
      } catch (err) {
        if (!(err instanceof TvtTransitionError)) throw err;
      }
    }
    return { autoStarted, autoClosed };
  }

  /** SCHEDULED→CLOSED when the whole window elapsed unstarted: the roster
   *  finalizes fully ABSENT and the gate keeps its (empty) attendee set. */
  private async autoCloseScheduled(session: TvtSession): Promise<void> {
    const now = this.now();
    await this.uow.run(async (repos) => {
      const updated = await repos.sessions.transition(
        session.companyId,
        session.id,
        ['SCHEDULED'],
        { status: 'CLOSED', closedAt: now },
      );
      if (updated === null) return;
      const finalizedAbsent = await repos.expectations.finalizeAbsent(
        session.companyId,
        session.id,
        now,
      );
      await repos.audit.record(
        auditEntry(
          { actorId: 'SYSTEM', actorType: 'SYSTEM' },
          {
            action: 'TVT_SESSION_CLOSED',
            entityType: 'SAFETY_TVT_SESSION',
            entityId: session.id,
            companyId: session.companyId,
            statusBefore: 'SCHEDULED',
            statusAfter: 'CLOSED',
            metadata: { finalizedAbsent, automatic: true, neverStarted: true },
          },
        ),
      );
    });
  }
}

function minutesToHhmm(minutes: number | null): string {
  const m = minutes ?? 0;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}
