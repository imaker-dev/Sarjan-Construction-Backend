import { ForbiddenError } from '../../../common/errors/app-error.js';
import type { ScopeTarget } from '../../access-control/service.js';
import type { DocumentService } from '../../document/service.js';
import { commandFingerprint } from '../../workflow-instance/fingerprint.js';
import { IdempotencyConflictError } from '../../workflow-instance/errors.js';
import {
  EVT_SAFETY_RECORD_ACCEPTED,
  EVT_SAFETY_RECORD_ACKNOWLEDGED,
  EVT_SAFETY_RECORD_ACTION_ASSIGNED,
  EVT_SAFETY_RECORD_RESUBMITTED,
  EVT_SAFETY_RECORD_RETURNED,
  EVT_SAFETY_RECORD_SUBMITTED,
} from '../../notification/types.js';
import { SAFETY_REVIEWER_ROLE_KEY } from '../../setup/role-templates.js';
import { auditEntry } from '../../organization/service.js';
import type { ActorContext } from '../../organization/types.js';
import { assertValidFormSchema } from '../../form/schema-validation.js';
import {
  checkConstraints,
  UNSUPPORTED_VALUE_TYPES,
  validateBoundValue,
} from '../../form/value-validation.js';
import {
  SafetyConflictError,
  SafetyEntityNotFoundError,
  SafetyTransitionError,
  SafetyValidationError,
} from '../errors.js';
import {
  OP_SAFETY_RECORD_CONFIGURE,
  OP_SAFETY_RECORD_REVIEW,
  OP_SAFETY_RECORD_SUBMIT,
  OP_SAFETY_RECORD_VERIFY,
  OP_SAFETY_RECORD_VIEW,
  type RecordAudienceSpec,
  type RecordCalendarDayCell,
  type RecordCalendarDayStatus,
  type RecordCalendarResponse,
  type RecordCalendarRow,
  type SafetyRecord,
  type SafetyRecordEvent,
  type SafetyRecordEventType,
  type SafetyRecordListFilter,
  type SafetyRecordRequirement,
  type SafetyRecordServiceRepos,
  type SafetyRecordSubmission,
  type SafetyRecordType,
  type SafetyRecordTypeListFilter,
  type SafetyRecordTypeVersion,
  type SafetyRecordUnitOfWork,
  type SafetyPage,
} from '../types.js';

const LEADERSHIP_KEYS = ['PROJECT_DIRECTOR', 'PROJECT_INCHARGE'] as const;
const UNRESTRICTED_ROLE_KEYS = ['COMPANY_OWNER', 'HO_ADMIN', 'FINANCE_MANAGER'] as const;

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_ONLY_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const KEY_RE = /^[a-z][a-z0-9-]{1,79}$/;

const CALENDAR_STATUS_RANK: Record<string, number> = {
  ACCEPTED: 5,
  UNDER_REVIEW: 4,
  SUBMITTED: 3,
  RETURNED: 2,
  DRAFT: 1,
};

function localDateInTimezone(date: Date, timezone: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

// Boundary/operation/visibility helpers mirror the hazard service's private
// implementation (src/modules/safety/service.ts). They are duplicated here
// narrowly — extracting them would refactor verified hazard behavior, which
// is out of scope for this milestone.

interface Boundary {
  unrestricted: boolean;
  projectIds: string[];
  siteIds: string[];
}

interface WhenClause {
  field: string;
  op: string;
  value?: unknown;
}

interface DescriptorField {
  key: string;
  type: string;
  label: string;
  required?: boolean;
  constraints?: Record<string, unknown>;
  when?: WhenClause;
}

function isEmptyValue(v: unknown): boolean {
  return v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);
}

/** Minimal WHEN_OPS evaluator — same operators as the form engine's rule
 *  evaluator, applied to draft values for visibility/required resolution. */
export function fieldVisible(spec: DescriptorField, values: Record<string, unknown>): boolean {
  const w = spec.when;
  if (w === undefined) return true;
  const target = values[w.field];
  switch (w.op) {
    case 'EQ':
      return target === w.value;
    case 'NE':
      return target !== w.value;
    case 'IN':
      return Array.isArray(w.value) && w.value.includes(target);
    case 'NOT_IN':
      return Array.isArray(w.value) && !w.value.includes(target);
    case 'EMPTY':
      return isEmptyValue(target);
    case 'NOT_EMPTY':
      return !isEmptyValue(target);
    case 'GT':
      return typeof target === 'number' && typeof w.value === 'number' && target > w.value;
    case 'GTE':
      return typeof target === 'number' && typeof w.value === 'number' && target >= w.value;
    case 'LT':
      return typeof target === 'number' && typeof w.value === 'number' && target < w.value;
    case 'LTE':
      return typeof target === 'number' && typeof w.value === 'number' && target <= w.value;
    default:
      return true;
  }
}

function localDateKey(tz: string, at: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(at);
  const y = parts.find((p) => p.type === 'year')?.value ?? '1970';
  const m = parts.find((p) => p.type === 'month')?.value ?? '01';
  const d = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${y}-${m}-${d}`;
}

function assertValidTimezone(tz: string): void {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    throw new SafetyValidationError('timezone', 'must be a valid IANA timezone name');
  }
}

export class SafetyRecordService {
  constructor(
    private readonly uow: SafetyRecordUnitOfWork,
    private readonly resolveOperations: (
      companyId: string,
      employeeId: string,
    ) => Promise<string[]>,
    private readonly documentService?: DocumentService,
    /** Company self-approval policy — absent means self-verification is
     *  always denied (fail-closed, identical to an all-off policy). */
    private readonly selfApproval?: import('../../policy/self-approval-service.js').SelfApprovalPolicyService,
  ) {}

  /** Scope resolver for route-level requirePermission — site from body/query,
   *  or the record's site for entity routes. */
  async resolveScope(companyId: string, kind: 'site' | 'record', id: string): Promise<ScopeTarget> {
    return this.uow.run(async (repos) => {
      if (kind === 'site') {
        const site = await repos.sites.findById(companyId, id);
        if (site === null) throw new SafetyEntityNotFoundError('Site');
        return { companyId, scopeType: 'SITE', scopeId: site.id };
      }
      const record = await repos.records.findById(companyId, id);
      if (record === null) throw new SafetyEntityNotFoundError('SafetyRecord');
      return { companyId, scopeType: 'SITE', scopeId: record.siteId };
    });
  }

  private async resolveReadActor(
    repos: SafetyRecordServiceRepos,
    actor: ActorContext,
    companyId: string,
  ): Promise<{ employeeId: string | null; isOwner: boolean }> {
    const [isOwner, employee] = await Promise.all([
      repos.access.hasRoleAssignment(companyId, actor.actorId, UNRESTRICTED_ROLE_KEYS, new Date()),
      repos.employees.findByPrincipal(companyId, actor.actorId),
    ]);
    return { employeeId: employee?.id ?? null, isOwner };
  }

  private async assertAnyOperation(
    repos: SafetyRecordServiceRepos,
    actor: ActorContext,
    companyId: string,
    operationKeys: readonly string[],
  ): Promise<{ employeeId: string | null; isOwner: boolean }> {
    const isOwner = await repos.access.hasRoleAssignment(
      companyId,
      actor.actorId,
      UNRESTRICTED_ROLE_KEYS,
      new Date(),
    );
    const employee = await repos.employees.findByPrincipal(companyId, actor.actorId);
    if (isOwner) {
      return { employeeId: employee?.id ?? null, isOwner: true };
    }
    if (employee !== null) {
      const ops = await this.resolveOperations(companyId, employee.id);
      if (operationKeys.some((k) => ops.includes(k))) {
        return { employeeId: employee.id, isOwner: false };
      }
    }
    throw new ForbiddenError(
      'OPERATION_NOT_ASSIGNED',
      `Required operation (${operationKeys.join(' | ')}) is not assigned to the actor`,
    );
  }

  /** Review seat: PI/PD leadership OR an explicit operation grant. Mirrors
   *  the hazard assign/verify pattern — leadership bypasses the operation
   *  catalogue for operational review only, never for verification. */
  private async assertReviewSeat(
    repos: SafetyRecordServiceRepos,
    actor: ActorContext,
    companyId: string,
    operationKeys: readonly string[],
    allowLeadership: boolean,
  ): Promise<{ employeeId: string | null; isOwner: boolean }> {
    const isOwner = await repos.access.hasRoleAssignment(
      companyId,
      actor.actorId,
      UNRESTRICTED_ROLE_KEYS,
      new Date(),
    );
    const employee = await repos.employees.findByPrincipal(companyId, actor.actorId);
    if (isOwner) return { employeeId: employee?.id ?? null, isOwner: true };
    if (allowLeadership) {
      const leadership = await repos.access.hasRoleAssignment(
        companyId,
        actor.actorId,
        LEADERSHIP_KEYS,
        new Date(),
      );
      if (leadership) return { employeeId: employee?.id ?? null, isOwner: false };
    }
    if (employee !== null) {
      const ops = await this.resolveOperations(companyId, employee.id);
      if (operationKeys.some((k) => ops.includes(k))) {
        return { employeeId: employee.id, isOwner: false };
      }
    }
    throw new ForbiddenError(
      'OPERATION_NOT_ASSIGNED',
      `Required operation (${operationKeys.join(' | ')}) is not assigned to the actor`,
    );
  }

  private async getActorBoundary(
    repos: SafetyRecordServiceRepos,
    actor: ActorContext,
    companyId: string,
    employeeId: string | null,
    isOwner: boolean,
  ): Promise<Boundary> {
    if (isOwner) {
      return { unrestricted: true, projectIds: [], siteIds: [] };
    }
    const now = new Date();
    const projectIds = new Set(
      await repos.access.listAssignedProjectIds(companyId, actor.actorId, LEADERSHIP_KEYS, now),
    );
    const siteIds = new Set<string>();
    if (employeeId !== null) {
      const deptScopes = await repos.employees.listActiveScopeIds(companyId, employeeId);
      for (const pid of deptScopes.projectIds) projectIds.add(pid);
      for (const sid of deptScopes.siteIds) siteIds.add(sid);
    }
    return { unrestricted: false, projectIds: [...projectIds], siteIds: [...siteIds] };
  }

  private async assertSiteInBoundary(
    repos: SafetyRecordServiceRepos,
    actor: ActorContext,
    companyId: string,
    siteId: string,
    employeeId: string | null,
    isOwner: boolean,
  ): Promise<{ id: string; projectId: string }> {
    const site = await repos.sites.findById(companyId, siteId);
    if (site === null) throw new SafetyEntityNotFoundError('Site');
    if (isOwner) return site;
    const boundary = await this.getActorBoundary(repos, actor, companyId, employeeId, false);
    if (!boundary.siteIds.includes(site.id) && !boundary.projectIds.includes(site.projectId)) {
      throw new ForbiddenError('ACCESS_DENIED', 'Insufficient permission for this site scope');
    }
    return site;
  }

  /** Readers who bypass the audience clause (still need boundary scope). */
  private static readonly PRIVILEGED_READ_OPS = [
    OP_SAFETY_RECORD_VIEW,
    OP_SAFETY_RECORD_REVIEW,
    OP_SAFETY_RECORD_VERIFY,
  ] as const;

  private async recordVisibility(
    repos: SafetyRecordServiceRepos,
    actor: ActorContext,
    companyId: string,
    employeeId: string | null,
    isOwner: boolean,
  ): Promise<{ privileged: boolean; audienceDeptIds: string[] }> {
    if (isOwner) return { privileged: true, audienceDeptIds: [] };
    const [ops, isLeadership] = await Promise.all([
      employeeId !== null ? this.resolveOperations(companyId, employeeId) : Promise.resolve([]),
      repos.access.hasRoleAssignment(companyId, actor.actorId, LEADERSHIP_KEYS, new Date()),
    ]);
    const privileged =
      isLeadership || SafetyRecordService.PRIVILEGED_READ_OPS.some((k) => ops.includes(k));
    const audienceDeptIds =
      employeeId !== null
        ? await repos.departments.listMemberDepartmentIds(companyId, employeeId)
        : [];
    return { privileged, audienceDeptIds };
  }

  /** Uniform denial: out-of-scope OR outside-audience both surface as
   *  not-found — restricted records are never discoverable via error
   *  differences. */
  private async assertRecordVisible(
    repos: SafetyRecordServiceRepos,
    actor: ActorContext,
    companyId: string,
    record: SafetyRecord,
    employeeId: string | null,
    isOwner: boolean,
    visibility?: { privileged: boolean; audienceDeptIds: string[] },
  ): Promise<void> {
    if (isOwner) return;
    const boundary = await this.getActorBoundary(repos, actor, companyId, employeeId, false);
    if (
      !boundary.siteIds.includes(record.siteId) &&
      !boundary.projectIds.includes(record.projectId)
    ) {
      throw new SafetyEntityNotFoundError('SafetyRecord');
    }
    const vis =
      visibility ?? (await this.recordVisibility(repos, actor, companyId, employeeId, false));
    if (vis.privileged) return;
    const audienceOk =
      record.audienceMode === 'SITE' ||
      record.submittedByPrincipalId === actor.actorId ||
      (employeeId !== null && record.actionAssigneeEmployeeId === employeeId) ||
      (record.audienceMode === 'DEPARTMENT' &&
        record.audienceDepartmentId !== null &&
        vis.audienceDeptIds.includes(record.audienceDepartmentId)) ||
      (record.audienceMode === 'EMPLOYEES' &&
        employeeId !== null &&
        (await repos.recordTargets.employeeIsTarget(companyId, employeeId, [record.id])).has(
          record.id,
        ));
    if (!audienceOk) throw new SafetyEntityNotFoundError('SafetyRecord');
  }

  private async recordEvent(
    repos: SafetyRecordServiceRepos,
    actor: ActorContext | null,
    companyId: string,
    recordId: string,
    type: SafetyRecordEventType,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await repos.recordEvents.create({
      companyId,
      recordId,
      type,
      actorPrincipalId: actor?.actorId ?? null,
      payload,
    });
  }

  /** Notification recipients — resolved against CURRENT scope only, same
   *  contract as the hazard fanout. Daily-record notifications deliberately
   *  exclude the broad site audience (a daily submission is routine; the
   *  review seats and the submitter are the interested parties). */
  private async recipientBuckets(
    repos: SafetyRecordServiceRepos,
    companyId: string,
    record: SafetyRecord,
    include: {
      reviewers?: boolean;
      leadership?: boolean;
      submitter?: boolean;
      assigneeEmployeeIds?: string[];
    },
  ): Promise<{
    reviewers: Set<string>;
    leadership: Set<string>;
    submitter: Set<string>;
    assignees: Set<string>;
  }> {
    const buckets = {
      reviewers: new Set<string>(),
      leadership: new Set<string>(),
      submitter: new Set<string>(),
      assignees: new Set<string>(),
    };
    const jobs: Promise<void>[] = [];
    if (include.reviewers === true) {
      jobs.push(
        repos.access
          .listScopePrincipalIds(companyId, [SAFETY_REVIEWER_ROLE_KEY], { siteId: record.siteId })
          .then((ids) => {
            ids.forEach((i) => buckets.reviewers.add(i));
          }),
      );
    }
    if (include.leadership === true) {
      jobs.push(
        repos.access
          .listScopePrincipalIds(companyId, LEADERSHIP_KEYS, {
            siteId: record.siteId,
            projectId: record.projectId,
          })
          .then((ids) => {
            ids.forEach((i) => buckets.leadership.add(i));
          }),
      );
    }
    if (include.submitter === true) buckets.submitter.add(record.submittedByPrincipalId);
    if (include.assigneeEmployeeIds !== undefined && include.assigneeEmployeeIds.length > 0) {
      jobs.push(
        repos.employees.principalIdsFor(companyId, include.assigneeEmployeeIds).then((map) => {
          map.forEach((pid) => buckets.assignees.add(pid));
        }),
      );
    }
    await Promise.all(jobs);
    return buckets;
  }

  private async emitRecordNotification(
    repos: SafetyRecordServiceRepos,
    actor: ActorContext,
    companyId: string,
    record: SafetyRecord,
    updated: { status: string; version: number },
    eventType: string,
    opts: {
      reviewers?: boolean;
      leadership?: boolean;
      submitter?: boolean;
      assigneeEmployeeIds?: string[];
      emailTo?: readonly ('reviewers' | 'leadership' | 'submitter' | 'assignees')[];
      emailReason?: string;
    },
  ): Promise<void> {
    const buckets = await this.recipientBuckets(repos, companyId, record, {
      ...(opts.reviewers !== undefined ? { reviewers: opts.reviewers } : {}),
      ...(opts.leadership !== undefined ? { leadership: opts.leadership } : {}),
      ...(opts.submitter !== undefined ? { submitter: opts.submitter } : {}),
      ...(opts.assigneeEmployeeIds !== undefined
        ? { assigneeEmployeeIds: opts.assigneeEmployeeIds }
        : {}),
    });
    const recipients = new Set<string>();
    for (const bucket of Object.values(buckets)) {
      for (const pid of bucket) recipients.add(pid);
    }
    recipients.delete(actor.actorId);
    if (recipients.size === 0) return;

    let emails: Record<string, { subject: string; bodyText: string; appPath: string }> | undefined;
    if (opts.emailTo !== undefined) {
      const emailSet = new Set<string>();
      for (const bucketName of opts.emailTo) {
        for (const pid of buckets[bucketName]) emailSet.add(pid);
      }
      emailSet.delete(actor.actorId);
      const reason = opts.emailReason ?? 'updated';
      for (const pid of emailSet) {
        if (!recipients.has(pid)) continue;
        (emails ??= {})[pid] = {
          subject: `Daily safety record ${reason}`,
          bodyText:
            'A daily site safety record needs your attention. Sign in and open the record for details.',
          appPath: `/safety/records/${record.id}`,
        };
      }
    }

    await repos.outbox.record({
      companyId,
      eventType,
      aggregateType: 'SAFETY_RECORD',
      aggregateId: record.id,
      eventKey: `srec:${record.id}:${eventType}:v${updated.version}`,
      recipientPrincipalIds: [...recipients],
      summary: {
        recordTypeKey:
          (await repos.recordTypes.findById(companyId, record.recordTypeId))?.key ?? 'unknown',
        toStatus: updated.status,
        workDate: record.workDate.toISOString().slice(0, 10),
      },
      ...(emails !== undefined ? { emails } : {}),
    });
  }

  private async transitionOrThrow(
    repos: SafetyRecordServiceRepos,
    companyId: string,
    id: string,
    expectedVersion: number,
    from: readonly string[],
    to: string,
    data: Record<string, unknown>,
  ): Promise<SafetyRecord> {
    const updated = await repos.records.transitionIfVersion(companyId, id, expectedVersion, from, {
      ...data,
      status: to,
    });
    if (updated !== null) return updated;
    const current = await repos.records.findById(companyId, id);
    if (current === null) throw new SafetyEntityNotFoundError('SafetyRecord');
    if (current.version !== expectedVersion) throw new SafetyConflictError();
    if (!from.includes(current.status)) {
      throw new SafetyTransitionError('SafetyRecord', current.status, to);
    }
    throw new SafetyConflictError('Safety record transition lost a race — retry');
  }

  /** Freeze the current record content into an immutable submission revision.
   *  Runs inside the same transaction as the status transition — a failed
   *  transition rolls the snapshot back with it. Returns the revision number;
   *  review decisions reference it so the exact reviewed content is always
   *  reconstructable. */
  private async snapshotSubmission(
    repos: SafetyRecordServiceRepos,
    companyId: string,
    record: SafetyRecord,
    requireSafetyVerification: boolean,
    submittedAt: Date,
  ): Promise<number> {
    const revision = record.latestSubmissionRevision + 1;
    const [documentIds, audienceEmployeeIds] = await Promise.all([
      repos.recordDocuments.documentIdsFor(companyId, record.id),
      record.audienceMode === 'EMPLOYEES'
        ? repos.recordTargets.employeeIdsFor(companyId, record.id)
        : Promise.resolve([]),
    ]);
    await repos.recordSubmissions.create({
      companyId,
      recordId: record.id,
      revision,
      recordTypeId: record.recordTypeId,
      recordTypeRevision: record.recordTypeRevision,
      requireSafetyVerification,
      // structuredClone: the mutable record row may later be patched — the
      // snapshot must never share object references with it (matters for the
      // in-memory test repositories; JSONB columns copy on write in pg).
      values: structuredClone((record.values ?? {}) as Record<string, unknown>),
      documentIds,
      audienceMode: record.audienceMode,
      ...(record.audienceDepartmentId !== null
        ? { audienceDepartmentId: record.audienceDepartmentId }
        : {}),
      audienceEmployeeIds,
      ...(record.shiftKey !== null ? { shiftKey: record.shiftKey } : {}),
      ...(record.reportingDepartmentId !== null
        ? { reportingDepartmentId: record.reportingDepartmentId }
        : {}),
      ...(record.contractorId !== null ? { contractorId: record.contractorId } : {}),
      ...(record.zone !== null ? { zone: record.zone } : {}),
      ...(record.floor !== null ? { floor: record.floor } : {}),
      ...(record.workActivity !== null ? { workActivity: record.workActivity } : {}),
      relatedHazardIds: [...record.relatedHazardIds],
      relatedInspectionIds: [...record.relatedInspectionIds],
      submittedByPrincipalId: record.submittedByPrincipalId,
      ...(record.submittedByEmployeeId !== null
        ? { submittedByEmployeeId: record.submittedByEmployeeId }
        : {}),
      submittedAt,
    });
    return revision;
  }

  // --------------------------------------------------------- Record types
  async createRecordType(
    actor: ActorContext,
    companyId: string,
    input: {
      key: string;
      name: string;
      description?: string;
      descriptor: unknown;
      requireSafetyVerification?: boolean;
    },
  ): Promise<SafetyRecordType> {
    return this.uow.run(async (repos) => {
      await this.assertAnyOperation(repos, actor, companyId, [OP_SAFETY_RECORD_CONFIGURE]);
      const key = input.key.trim().toLowerCase();
      if (!KEY_RE.test(key)) {
        throw new SafetyValidationError(
          'key',
          'must be 2-80 chars of lowercase letters, digits, hyphens, starting with a letter',
        );
      }
      // Descriptor is validated at write time with the shared persistence-free
      // form validator; the client never controls validation rules.
      assertValidFormSchema(input.descriptor);
      const type = await repos.recordTypes.create({
        companyId,
        key,
        name: input.name.trim(),
        ...(input.description !== undefined ? { description: input.description.trim() } : {}),
        descriptor: input.descriptor,
        requireSafetyVerification: input.requireSafetyVerification ?? false,
        status: 'DRAFT',
      });
      await repos.audit.record(
        auditEntry(actor, {
          action: 'SAFETY_RECORD_TYPE_CREATED',
          entityType: 'SAFETY_RECORD_TYPE',
          entityId: type.id,
          companyId,
          statusAfter: type.status,
        }),
      );
      return type;
    });
  }

  async listRecordTypes(
    actor: ActorContext,
    companyId: string,
    filter: SafetyRecordTypeListFilter,
  ): Promise<SafetyPage<SafetyRecordType>> {
    return this.uow.run(async (repos) => {
      await this.resolveReadActor(repos, actor, companyId);
      return repos.recordTypes.list(companyId, filter);
    });
  }

  /** Types the actor may submit at a given site — ACTIVE types only, and the
   *  caller must actually hold submit authority + site boundary. */
  async listSubmittableTypes(
    actor: ActorContext,
    companyId: string,
    siteId: string,
  ): Promise<SafetyRecordType[]> {
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.assertAnyOperation(repos, actor, companyId, [
        OP_SAFETY_RECORD_SUBMIT,
      ]);
      await this.assertSiteInBoundary(repos, actor, companyId, siteId, employeeId, isOwner);
      const page = await repos.recordTypes.list(companyId, { status: 'ACTIVE', limit: 100 });
      return page.items;
    });
  }

  async getRecordType(
    actor: ActorContext,
    companyId: string,
    id: string,
  ): Promise<SafetyRecordType & { versions: SafetyRecordTypeVersion[] }> {
    return this.uow.run(async (repos) => {
      await this.resolveReadActor(repos, actor, companyId);
      const type = await repos.recordTypes.findById(companyId, id);
      if (type === null) throw new SafetyEntityNotFoundError('SafetyRecordType');
      const versions: SafetyRecordTypeVersion[] = [];
      for (let rev = 1; rev <= type.latestRevision; rev++) {
        const v = await repos.recordTypeVersions.findPinned(companyId, type.id, rev);
        if (v !== null) versions.push(v);
      }
      return { ...type, versions };
    });
  }

  async patchRecordType(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: {
      name?: string;
      description?: string;
      descriptor?: unknown;
      requireSafetyVerification?: boolean;
      expectedVersion: number;
    },
  ): Promise<SafetyRecordType> {
    return this.uow.run(async (repos) => {
      await this.assertAnyOperation(repos, actor, companyId, [OP_SAFETY_RECORD_CONFIGURE]);
      const type = await repos.recordTypes.findById(companyId, id);
      if (type === null) throw new SafetyEntityNotFoundError('SafetyRecordType');
      // DRAFT and ACTIVE types are editable: the type row is the working
      // draft for the NEXT publish. Nothing here affects existing records —
      // they validated and review against their pinned immutable revision.
      if (type.status === 'RETIRED') {
        throw new SafetyTransitionError('SafetyRecordType', type.status, 'EDIT');
      }
      if (input.descriptor !== undefined) assertValidFormSchema(input.descriptor);
      const updated = await repos.recordTypes.updateIfVersion(
        companyId,
        id,
        input.expectedVersion,
        {
          ...(input.name !== undefined ? { name: input.name.trim() } : {}),
          ...(input.description !== undefined ? { description: input.description.trim() } : {}),
          ...(input.descriptor !== undefined ? { descriptor: input.descriptor } : {}),
          ...(input.requireSafetyVerification !== undefined
            ? { requireSafetyVerification: input.requireSafetyVerification }
            : {}),
        },
      );
      if (updated === null) throw new SafetyConflictError();
      await repos.audit.record(
        auditEntry(actor, {
          action: 'SAFETY_RECORD_TYPE_UPDATED',
          entityType: 'SAFETY_RECORD_TYPE',
          entityId: id,
          companyId,
          statusAfter: updated.status,
        }),
      );
      return updated;
    });
  }

  /** Publish freezes the current draft descriptor into an immutable pinned
   *  revision and activates the type. Re-publishing an ACTIVE type cuts a
   *  new revision; existing records keep their pinned revision forever. */
  async publishRecordType(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: { expectedVersion: number },
  ): Promise<SafetyRecordType> {
    return this.uow.run(async (repos) => {
      await this.assertAnyOperation(repos, actor, companyId, [OP_SAFETY_RECORD_CONFIGURE]);
      const type = await repos.recordTypes.findById(companyId, id);
      if (type === null) throw new SafetyEntityNotFoundError('SafetyRecordType');
      if (type.status === 'RETIRED') {
        throw new SafetyTransitionError('SafetyRecordType', type.status, 'ACTIVE');
      }
      const revision = type.latestRevision + 1;
      const versionRow = await repos.recordTypeVersions.create({
        companyId,
        recordTypeId: type.id,
        revision,
        descriptor: type.descriptor,
        // The review contract is frozen INTO the revision — existing records
        // keep the verification requirement they were submitted under even if
        // the type is later re-published with a weaker one.
        requireSafetyVerification: type.requireSafetyVerification,
        publishedByPrincipalId: actor.actorId,
      });
      const updated = await repos.recordTypes.updateIfVersion(
        companyId,
        id,
        input.expectedVersion,
        {
          status: 'ACTIVE',
          latestRevision: revision,
          currentVersionId: versionRow.id,
        },
      );
      if (updated === null) throw new SafetyConflictError();
      await repos.audit.record(
        auditEntry(actor, {
          action: 'SAFETY_RECORD_TYPE_PUBLISHED',
          entityType: 'SAFETY_RECORD_TYPE',
          entityId: id,
          companyId,
          statusAfter: updated.status,
        }),
      );
      return updated;
    });
  }

  async retireRecordType(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: { expectedVersion: number },
  ): Promise<SafetyRecordType> {
    return this.uow.run(async (repos) => {
      await this.assertAnyOperation(repos, actor, companyId, [OP_SAFETY_RECORD_CONFIGURE]);
      const type = await repos.recordTypes.findById(companyId, id);
      if (type === null) throw new SafetyEntityNotFoundError('SafetyRecordType');
      if (type.status !== 'ACTIVE') {
        throw new SafetyTransitionError('SafetyRecordType', type.status, 'RETIRED');
      }
      const updated = await repos.recordTypes.updateIfVersion(
        companyId,
        id,
        input.expectedVersion,
        {
          status: 'RETIRED',
        },
      );
      if (updated === null) throw new SafetyConflictError();
      await repos.audit.record(
        auditEntry(actor, {
          action: 'SAFETY_RECORD_TYPE_RETIRED',
          entityType: 'SAFETY_RECORD_TYPE',
          entityId: id,
          companyId,
          statusAfter: updated.status,
        }),
      );
      return updated;
    });
  }

  // ------------------------------------------------------------- Records
  private async validateRecordRefs(
    repos: SafetyRecordServiceRepos,
    companyId: string,
    site: { id: string; projectId: string },
    input: {
      audience?: RecordAudienceSpec;
      reportingDepartmentId?: string;
      contractorId?: string;
      relatedHazardIds?: string[];
      relatedInspectionIds?: string[];
      documentIds?: string[];
    },
  ): Promise<{ audience: RecordAudienceSpec; targetIds: string[] }> {
    const audience: RecordAudienceSpec = input.audience ?? { mode: 'SITE' };
    let targetIds: string[] = [];

    if (audience.mode === 'DEPARTMENT') {
      if (audience.departmentId === undefined) {
        throw new SafetyValidationError('audience.departmentId', 'required when mode=DEPARTMENT');
      }
      const dept = await repos.departments.findById(companyId, audience.departmentId);
      if (dept?.status !== 'ACTIVE' || dept.siteId !== site.id) {
        throw new SafetyValidationError(
          'audience.departmentId',
          'must be an ACTIVE department at this site',
        );
      }
    } else if (audience.mode === 'EMPLOYEES') {
      const ids = [...new Set(audience.employeeIds ?? [])];
      if (ids.length === 0 || ids.length > 50) {
        throw new SafetyValidationError('audience.employeeIds', 'must contain 1–50 employees');
      }
      const bound = await repos.employees.filterSiteBoundIds(companyId, site.id, ids);
      const missing = ids.filter((i) => !bound.has(i));
      if (missing.length > 0) {
        throw new SafetyValidationError(
          'audience.employeeIds',
          'all targets must be ACTIVE employees bound to this site',
        );
      }
      targetIds = ids;
    }

    if (input.reportingDepartmentId !== undefined) {
      const dept = await repos.departments.findById(companyId, input.reportingDepartmentId);
      if (dept?.status !== 'ACTIVE') {
        throw new SafetyValidationError('reportingDepartmentId', 'must be an ACTIVE department');
      }
    }
    if (input.contractorId !== undefined) {
      const ok = await repos.contractors.filterActive(companyId, [input.contractorId]);
      if (!ok.has(input.contractorId)) {
        throw new SafetyValidationError('contractorId', 'must be an ACTIVE contractor');
      }
    }
    if ((input.documentIds?.length ?? 0) > 0) {
      const usable = await repos.documents.filterUsable(
        companyId,
        site.id,
        site.projectId,
        input.documentIds ?? [],
      );
      const missing = (input.documentIds ?? []).filter((d) => !usable.has(d));
      if (missing.length > 0) {
        throw new SafetyValidationError(
          'documentIds',
          'every document must exist, be AVAILABLE, and cover this site scope',
        );
      }
    }
    // Related-record linkage: referenced hazards/inspections must exist in
    // this company AND belong to the record's own site — cross-site linkage
    // is rejected rather than silently stored. Only ids are ever exposed;
    // readers need their own authorization on the target module to open one.
    if ((input.relatedHazardIds?.length ?? 0) > 0) {
      const ok = await repos.relatedRefs.hazardIdsAtSite(
        companyId,
        site.id,
        input.relatedHazardIds ?? [],
      );
      const missing = (input.relatedHazardIds ?? []).filter((h) => !ok.has(h));
      if (missing.length > 0) {
        throw new SafetyValidationError('relatedHazardIds', 'every hazard must exist at this site');
      }
    }
    if ((input.relatedInspectionIds?.length ?? 0) > 0) {
      const ok = await repos.relatedRefs.inspectionIdsAtSite(
        companyId,
        site.id,
        input.relatedInspectionIds ?? [],
      );
      const missing = (input.relatedInspectionIds ?? []).filter((i) => !ok.has(i));
      if (missing.length > 0) {
        throw new SafetyValidationError(
          'relatedInspectionIds',
          'every inspection must exist at this site',
        );
      }
    }
    return { audience, targetIds };
  }

  /** Validate descriptor answers against the pinned revision. Unknown keys
   *  are rejected; required-visible fields must be present and type-valid;
   *  FILE/IMAGE values are document ids additionally validated for
   *  availability + scope. */
  private validateValues(
    descriptor: unknown,
    values: Record<string, unknown>,
  ): { fileDocumentIds: string[] } {
    const root = descriptor as { fields?: DescriptorField[] };
    const fields = root.fields ?? [];
    const known = new Set(fields.map((f) => f.key));
    for (const key of Object.keys(values)) {
      if (!known.has(key)) {
        throw new SafetyValidationError('values', `unknown field ${JSON.stringify(key)}`);
      }
    }
    const fileDocumentIds: string[] = [];
    for (const spec of fields) {
      const visible = fieldVisible(spec, values);
      const value = values[spec.key];
      if (!visible) continue;
      if (isEmptyValue(value)) {
        if (spec.required === true) {
          throw new SafetyValidationError(
            `values.${spec.key}`,
            `required field ${JSON.stringify(spec.label)} is missing`,
          );
        }
        continue;
      }
      if (UNSUPPORTED_VALUE_TYPES.has(spec.type) && !['FILE', 'IMAGE'].includes(spec.type)) {
        throw new SafetyValidationError(
          `values.${spec.key}`,
          `${spec.type} capture is not supported for daily records yet`,
        );
      }
      if (spec.type === 'FILE' || spec.type === 'IMAGE') {
        // Evidence-valued fields: a document id or array of document ids —
        // availability + scope validated by the caller (needs repo access).
        const ids = Array.isArray(value) ? value : [value];
        if (!ids.every((v): v is string => typeof v === 'string')) {
          throw new SafetyValidationError(`values.${spec.key}`, 'must be document id strings');
        }
        fileDocumentIds.push(...ids);
        continue;
      }
      const constraintsOptions: unknown = spec.constraints?.options;
      const options = Array.isArray(constraintsOptions) ? (constraintsOptions as string[]) : null;
      if (!validateBoundValue(value, { type: spec.type, options })) {
        throw new SafetyValidationError(
          `values.${spec.key}`,
          `value does not match field type ${spec.type}`,
        );
      }
      if (
        !checkConstraints(value, {
          ...(typeof spec.constraints?.maxLength === 'number'
            ? { maxLength: spec.constraints.maxLength }
            : {}),
          ...(typeof spec.constraints?.min === 'number' ? { min: spec.constraints.min } : {}),
          ...(typeof spec.constraints?.max === 'number' ? { max: spec.constraints.max } : {}),
          ...(spec.constraints?.integerOnly === true ? { integerOnly: true } : {}),
        })
      ) {
        throw new SafetyValidationError(`values.${spec.key}`, 'violates field constraints');
      }
    }
    return { fileDocumentIds };
  }

  private resolveWorkDate(input: { workDate: string }, timezone: string): void {
    if (!DATE_ONLY_RE.test(input.workDate)) {
      throw new SafetyValidationError('workDate', 'must be yyyy-mm-dd');
    }
    const parsed = new Date(input.workDate + 'T00:00:00.000Z');
    if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== input.workDate) {
      throw new SafetyValidationError('workDate', 'must be a real calendar date');
    }
    // Not in the future in the site's local timezone — backdating is
    // legitimate (paper catch-up, connectivity loss), future-dating is not.
    const todayLocal = localDateKey(timezone, new Date());
    if (input.workDate > todayLocal) {
      throw new SafetyValidationError('workDate', 'must not be in the future (site local date)');
    }
  }

  async createRecord(
    actor: ActorContext,
    companyId: string,
    input: {
      siteId: string;
      recordTypeKey?: string;
      recordTypeId?: string;
      workDate: string;
      shiftKey?: string;
      reportingDepartmentId?: string;
      contractorId?: string;
      zone?: string;
      floor?: string;
      workActivity?: string;
      audience?: RecordAudienceSpec;
      values?: Record<string, unknown>;
      documentIds?: string[];
      relatedHazardIds?: string[];
      relatedInspectionIds?: string[];
      idempotencyKey: string;
    },
  ): Promise<SafetyRecord> {
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.assertAnyOperation(repos, actor, companyId, [
        OP_SAFETY_RECORD_SUBMIT,
      ]);
      const site = await this.assertSiteInBoundary(
        repos,
        actor,
        companyId,
        input.siteId,
        employeeId,
        isOwner,
      );
      const type = await this.resolveActiveType(repos, companyId, input);
      const pinned = await repos.recordTypeVersions.findPinned(
        companyId,
        type.id,
        type.latestRevision,
      );
      if (pinned === null) {
        throw new SafetyValidationError('recordType', 'type has no published revision');
      }
      const timezone = await this.resolveSiteTimezone(repos, companyId, site);
      this.resolveWorkDate({ workDate: input.workDate }, timezone);
      const { audience, targetIds } = await this.validateRecordRefs(repos, companyId, site, input);
      if (input.values !== undefined) {
        const { fileDocumentIds } = this.validateValues(pinned.descriptor, input.values);
        await this.assertDocumentsUsable(repos, companyId, site, fileDocumentIds);
      }
      // Semantic fingerprint of the complete create payload — the same key
      // retrying the same payload replays the original outcome; the same key
      // with a different payload is a documented 409 IDEMPOTENCY_CONFLICT.
      const fingerprint = commandFingerprint({
        siteId: input.siteId,
        recordTypeKey: input.recordTypeKey,
        recordTypeId: input.recordTypeId,
        workDate: input.workDate,
        shiftKey: input.shiftKey,
        reportingDepartmentId: input.reportingDepartmentId,
        contractorId: input.contractorId,
        zone: input.zone,
        floor: input.floor,
        workActivity: input.workActivity,
        audience: input.audience,
        values: input.values,
        documentIds: input.documentIds,
        relatedHazardIds: input.relatedHazardIds,
        relatedInspectionIds: input.relatedInspectionIds,
      });
      const { row: record, created } = await repos.records.create({
        companyId,
        projectId: site.projectId,
        siteId: site.id,
        recordTypeId: type.id,
        recordTypeRevision: type.latestRevision,
        workDate: input.workDate,
        timezone,
        ...(input.shiftKey !== undefined ? { shiftKey: input.shiftKey.trim() } : {}),
        ...(input.reportingDepartmentId !== undefined
          ? { reportingDepartmentId: input.reportingDepartmentId }
          : {}),
        ...(input.contractorId !== undefined ? { contractorId: input.contractorId } : {}),
        ...(input.zone !== undefined ? { zone: input.zone.trim() } : {}),
        ...(input.floor !== undefined ? { floor: input.floor.trim() } : {}),
        ...(input.workActivity !== undefined ? { workActivity: input.workActivity.trim() } : {}),
        audienceMode: audience.mode,
        ...(audience.mode === 'DEPARTMENT' && audience.departmentId !== undefined
          ? { audienceDepartmentId: audience.departmentId }
          : {}),
        ...(input.values !== undefined ? { values: input.values } : {}),
        submittedByPrincipalId: actor.actorId,
        ...(employeeId !== null ? { submittedByEmployeeId: employeeId } : {}),
        relatedHazardIds: input.relatedHazardIds ?? [],
        relatedInspectionIds: input.relatedInspectionIds ?? [],
        idempotencyKey: input.idempotencyKey,
        idempotencyFingerprint: fingerprint,
      });
      if (audience.mode === 'EMPLOYEES' && created) {
        await repos.recordTargets.replaceForRecord(companyId, record.id, targetIds);
      }
      const docIds = [...new Set(input.documentIds ?? [])];
      if (docIds.length > 0 && created) {
        await repos.recordDocuments.addForRecord(companyId, record.id, docIds, actor.actorId);
      }
      // Idempotent replay: authorization already ran above (operation + site
      // boundary), so the stored row is never returned to an unauthorized
      // caller. A key rebound to a different payload is a conflict, never a
      // silent replay; a matching payload is a pure no-op.
      if (!created) {
        if (record.idempotencyFingerprint !== fingerprint) {
          throw new IdempotencyConflictError(input.idempotencyKey);
        }
        return record;
      }
      await this.recordEvent(repos, actor, companyId, record.id, 'CREATED', {
        recordTypeId: type.id,
        recordTypeRevision: type.latestRevision,
        workDate: input.workDate,
        audienceMode: audience.mode,
        documentIds: docIds,
      });
      await repos.audit.record(
        auditEntry(actor, {
          action: 'SAFETY_RECORD_CREATED',
          entityType: 'SAFETY_RECORD',
          entityId: record.id,
          companyId,
          statusAfter: record.status,
        }),
      );
      return record;
    });
  }

  private async resolveActiveType(
    repos: SafetyRecordServiceRepos,
    companyId: string,
    input: { recordTypeKey?: string; recordTypeId?: string },
  ): Promise<SafetyRecordType> {
    if (input.recordTypeId !== undefined) {
      const type = await repos.recordTypes.findById(companyId, input.recordTypeId);
      if (type === null) throw new SafetyValidationError('recordTypeId', 'record type not found');
      if (type.status !== 'ACTIVE') {
        throw new SafetyValidationError('recordTypeId', 'record type is not ACTIVE');
      }
      return type;
    }
    if (input.recordTypeKey !== undefined) {
      const page = await repos.recordTypes.list(companyId, { status: 'ACTIVE', limit: 100 });
      const type = page.items.find((t) => t.key === input.recordTypeKey);
      if (type === undefined) {
        throw new SafetyValidationError('recordTypeKey', 'no ACTIVE record type with this key');
      }
      return type;
    }
    throw new SafetyValidationError('recordType', 'recordTypeId or recordTypeKey is required');
  }

  private async resolveSiteTimezone(
    repos: SafetyRecordServiceRepos,
    companyId: string,
    site: { id: string; projectId: string },
  ): Promise<string> {
    const tz = await repos.sites.findTimezone(companyId, site.id, site.projectId);
    const resolved = tz ?? 'Asia/Kolkata';
    assertValidTimezone(resolved);
    return resolved;
  }

  private async assertDocumentsUsable(
    repos: SafetyRecordServiceRepos,
    companyId: string,
    site: { id: string; projectId: string },
    ids: string[],
  ): Promise<void> {
    if (ids.length === 0) return;
    const usable = await repos.documents.filterUsable(companyId, site.id, site.projectId, ids);
    const missing = ids.filter((d) => !usable.has(d));
    if (missing.length > 0) {
      throw new SafetyValidationError(
        'documentIds',
        'every document must exist, be AVAILABLE, and cover this site scope',
      );
    }
  }

  private async loadEditableDraft(
    repos: SafetyRecordServiceRepos,
    actor: ActorContext,
    companyId: string,
    id: string,
  ): Promise<{ record: SafetyRecord; employeeId: string | null; isOwner: boolean }> {
    const { employeeId, isOwner } = await this.assertAnyOperation(repos, actor, companyId, [
      OP_SAFETY_RECORD_SUBMIT,
    ]);
    const record = await repos.records.findById(companyId, id);
    if (record === null) throw new SafetyEntityNotFoundError('SafetyRecord');
    // Only the submitter edits their own draft — never another user's.
    if (record.submittedByPrincipalId !== actor.actorId && !isOwner) {
      throw new ForbiddenError('ACCESS_DENIED', 'only the submitting user may edit this draft');
    }
    await this.assertSiteInBoundary(repos, actor, companyId, record.siteId, employeeId, isOwner);
    return { record, employeeId, isOwner };
  }

  async patchRecord(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: {
      workDate?: string;
      shiftKey?: string;
      reportingDepartmentId?: string;
      contractorId?: string;
      zone?: string;
      floor?: string;
      workActivity?: string;
      audience?: RecordAudienceSpec;
      values?: Record<string, unknown>;
      documentIds?: string[];
      relatedHazardIds?: string[];
      relatedInspectionIds?: string[];
      expectedVersion: number;
    },
  ): Promise<SafetyRecord> {
    return this.uow.run(async (repos) => {
      const { record } = await this.loadEditableDraft(repos, actor, companyId, id);
      if (!['DRAFT', 'RETURNED'].includes(record.status)) {
        throw new SafetyTransitionError('SafetyRecord', record.status, 'EDIT');
      }
      const site = { id: record.siteId, projectId: record.projectId };
      if (input.values !== undefined) {
        const pinned = await repos.recordTypeVersions.findPinned(
          companyId,
          record.recordTypeId,
          record.recordTypeRevision,
        );
        if (pinned === null) throw new SafetyEntityNotFoundError('SafetyRecordTypeVersion');
        const { fileDocumentIds } = this.validateValues(pinned.descriptor, input.values);
        await this.assertDocumentsUsable(repos, companyId, site, fileDocumentIds);
      }
      const { audience, targetIds } = await this.validateRecordRefs(repos, companyId, site, {
        ...(input.audience !== undefined ? { audience: input.audience } : {}),
        ...(input.reportingDepartmentId !== undefined
          ? { reportingDepartmentId: input.reportingDepartmentId }
          : {}),
        ...(input.contractorId !== undefined ? { contractorId: input.contractorId } : {}),
        ...(input.documentIds !== undefined ? { documentIds: input.documentIds } : {}),
        ...(input.relatedHazardIds !== undefined
          ? { relatedHazardIds: input.relatedHazardIds }
          : {}),
        ...(input.relatedInspectionIds !== undefined
          ? { relatedInspectionIds: input.relatedInspectionIds }
          : {}),
      });
      if (input.workDate !== undefined) {
        this.resolveWorkDate({ workDate: input.workDate }, record.timezone);
      }
      const updated = await repos.records.updateIfVersion(companyId, id, input.expectedVersion, {
        ...(input.workDate !== undefined
          ? { workDate: new Date(input.workDate + 'T00:00:00.000Z') }
          : {}),
        ...(input.shiftKey !== undefined ? { shiftKey: input.shiftKey.trim() } : {}),
        ...(input.reportingDepartmentId !== undefined
          ? { reportingDepartmentId: input.reportingDepartmentId }
          : {}),
        ...(input.contractorId !== undefined ? { contractorId: input.contractorId } : {}),
        ...(input.zone !== undefined ? { zone: input.zone.trim() } : {}),
        ...(input.floor !== undefined ? { floor: input.floor.trim() } : {}),
        ...(input.workActivity !== undefined ? { workActivity: input.workActivity.trim() } : {}),
        ...(input.audience !== undefined
          ? {
              audienceMode: audience.mode,
              audienceDepartmentId:
                audience.mode === 'DEPARTMENT' ? (audience.departmentId ?? null) : null,
            }
          : {}),
        ...(input.values !== undefined ? { values: input.values } : {}),
        ...(input.relatedHazardIds !== undefined
          ? { relatedHazardIds: input.relatedHazardIds }
          : {}),
        ...(input.relatedInspectionIds !== undefined
          ? { relatedInspectionIds: input.relatedInspectionIds }
          : {}),
      });
      if (updated === null) throw new SafetyConflictError();
      if (input.audience !== undefined && audience.mode === 'EMPLOYEES') {
        await repos.recordTargets.replaceForRecord(companyId, id, targetIds);
      } else if (input.audience !== undefined) {
        await repos.recordTargets.replaceForRecord(companyId, id, []);
      }
      if (input.documentIds !== undefined) {
        await repos.recordDocuments.replaceForRecord(
          companyId,
          id,
          [...new Set(input.documentIds)],
          actor.actorId,
        );
      }
      await this.recordEvent(repos, actor, companyId, id, 'UPDATED', {
        fields: Object.keys(input).filter((k) => k !== 'expectedVersion'),
      });
      await repos.audit.record(
        auditEntry(actor, {
          action: 'SAFETY_RECORD_UPDATED',
          entityType: 'SAFETY_RECORD',
          entityId: id,
          companyId,
          statusAfter: updated.status,
        }),
      );
      return updated;
    });
  }

  /** Attach additional existing documents to a draft/returned record —
   *  additive and idempotent (the join dedupes on (recordId, documentId)). */
  async attachDocuments(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: { documentIds: string[]; expectedVersion: number },
  ): Promise<{ recordId: string; documentIds: string[] }> {
    return this.uow.run(async (repos) => {
      const { record } = await this.loadEditableDraft(repos, actor, companyId, id);
      if (!['DRAFT', 'RETURNED'].includes(record.status)) {
        throw new SafetyTransitionError('SafetyRecord', record.status, 'ATTACH');
      }
      const ids = [...new Set(input.documentIds)];
      if (ids.length === 0 || ids.length > 20) {
        throw new SafetyValidationError('documentIds', 'must contain 1–20 documents');
      }
      // Total cap — not just per-request: repeated additive requests may not
      // accumulate beyond 20 evidence files per record. Already-linked ids
      // are idempotent no-ops and don't count twice.
      const existing = new Set(await repos.recordDocuments.documentIdsFor(companyId, id));
      const totalAfter = existing.size + ids.filter((d) => !existing.has(d)).length;
      if (totalAfter > 20) {
        throw new SafetyValidationError(
          'documentIds',
          `a record carries at most 20 evidence files (${existing.size} already attached)`,
        );
      }
      await this.assertDocumentsUsable(
        repos,
        companyId,
        { id: record.siteId, projectId: record.projectId },
        ids,
      );
      // Version-checked touch keeps optimistic concurrency honest without a
      // status transition.
      const touched = await repos.records.updateIfVersion(companyId, id, input.expectedVersion, {});
      if (touched === null) throw new SafetyConflictError();
      await repos.recordDocuments.addForRecord(companyId, id, ids, actor.actorId);
      const all = await repos.recordDocuments.documentIdsFor(companyId, id);
      await this.recordEvent(repos, actor, companyId, id, 'DOCUMENTS_ATTACHED', {
        documentIds: ids,
      });
      await repos.audit.record(
        auditEntry(actor, {
          action: 'SAFETY_RECORD_DOCUMENTS_ATTACHED',
          entityType: 'SAFETY_RECORD',
          entityId: id,
          companyId,
          statusAfter: touched.status,
        }),
      );
      return { recordId: id, documentIds: all };
    });
  }

  async submitRecord(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: { expectedVersion: number },
  ): Promise<SafetyRecord> {
    return this.uow.run(async (repos) => {
      const { record } = await this.loadEditableDraft(repos, actor, companyId, id);
      // Full descriptor validation is mandatory at submission — a draft may
      // hold partial values, a submitted record may not.
      const pinned = await repos.recordTypeVersions.findPinned(
        companyId,
        record.recordTypeId,
        record.recordTypeRevision,
      );
      if (pinned === null) throw new SafetyEntityNotFoundError('SafetyRecordTypeVersion');
      const values = (record.values ?? {}) as Record<string, unknown>;
      const { fileDocumentIds } = this.validateValues(pinned.descriptor, values);
      await this.assertDocumentsUsable(
        repos,
        companyId,
        { id: record.siteId, projectId: record.projectId },
        fileDocumentIds,
      );
      const submittedAt = new Date();
      const submissionRevision = await this.snapshotSubmission(
        repos,
        companyId,
        record,
        pinned.requireSafetyVerification,
        submittedAt,
      );
      const updated = await this.transitionOrThrow(
        repos,
        companyId,
        id,
        input.expectedVersion,
        ['DRAFT'],
        'SUBMITTED',
        { submittedAt, latestSubmissionRevision: submissionRevision },
      );
      await this.recordEvent(repos, actor, companyId, id, 'SUBMITTED', {
        recordTypeRevision: record.recordTypeRevision,
        submissionRevision,
      });
      await repos.audit.record(
        auditEntry(actor, {
          action: 'SAFETY_RECORD_SUBMITTED',
          entityType: 'SAFETY_RECORD',
          entityId: id,
          companyId,
          statusAfter: updated.status,
        }),
      );
      await this.emitRecordNotification(
        repos,
        actor,
        companyId,
        updated,
        updated,
        EVT_SAFETY_RECORD_SUBMITTED,
        { reviewers: true, leadership: true, emailTo: ['reviewers'], emailReason: 'submitted' },
      );
      return updated;
    });
  }

  private async loadVisibleRecord(
    repos: SafetyRecordServiceRepos,
    actor: ActorContext,
    companyId: string,
    id: string,
  ): Promise<{ record: SafetyRecord; employeeId: string | null; isOwner: boolean }> {
    const { employeeId, isOwner } = await this.resolveReadActor(repos, actor, companyId);
    const record = await repos.records.findById(companyId, id);
    if (record === null) throw new SafetyEntityNotFoundError('SafetyRecord');
    await this.assertRecordVisible(repos, actor, companyId, record, employeeId, isOwner);
    return { record, employeeId, isOwner };
  }

  private async loadReviewableRecord(
    repos: SafetyRecordServiceRepos,
    actor: ActorContext,
    companyId: string,
    id: string,
    operationKeys: readonly string[],
    allowLeadership: boolean,
  ): Promise<{ record: SafetyRecord; employeeId: string | null; isOwner: boolean }> {
    const { employeeId, isOwner } = await this.assertReviewSeat(
      repos,
      actor,
      companyId,
      operationKeys,
      allowLeadership,
    );
    const record = await repos.records.findById(companyId, id);
    if (record === null) throw new SafetyEntityNotFoundError('SafetyRecord');
    await this.assertReviewBoundary(repos, actor, companyId, record, employeeId, isOwner);
    return { record, employeeId, isOwner };
  }

  private async assertReviewBoundary(
    repos: SafetyRecordServiceRepos,
    actor: ActorContext,
    companyId: string,
    record: SafetyRecord,
    employeeId: string | null,
    isOwner: boolean,
  ): Promise<void> {
    if (isOwner) return;
    const boundary = await this.getActorBoundary(repos, actor, companyId, employeeId, false);
    if (
      !boundary.siteIds.includes(record.siteId) &&
      !boundary.projectIds.includes(record.projectId)
    ) {
      // Uniform denial — review actions never leak existence either.
      throw new SafetyEntityNotFoundError('SafetyRecord');
    }
  }

  async listRecords(
    actor: ActorContext,
    companyId: string,
    filter: Omit<
      SafetyRecordListFilter,
      | 'allowedProjectIds'
      | 'allowedSiteIds'
      | 'privilegedReader'
      | 'visibleForPrincipalId'
      | 'visibleForEmployeeId'
      | 'visibleAudienceDeptIds'
    >,
  ): Promise<SafetyPage<SafetyRecord>> {
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.resolveReadActor(repos, actor, companyId);
      const visibility = await this.recordVisibility(repos, actor, companyId, employeeId, isOwner);
      let scoped: SafetyRecordListFilter;
      if (isOwner) {
        scoped = { ...filter, privilegedReader: true };
      } else {
        const boundary = await this.getActorBoundary(repos, actor, companyId, employeeId, false);
        if (boundary.projectIds.length === 0 && boundary.siteIds.length === 0) {
          return { items: [], nextCursor: null };
        }
        scoped = {
          ...filter,
          allowedProjectIds: boundary.projectIds,
          allowedSiteIds: boundary.siteIds,
          privilegedReader: visibility.privileged,
          visibleForPrincipalId: actor.actorId,
          visibleForEmployeeId: employeeId,
          visibleAudienceDeptIds: visibility.audienceDeptIds,
        };
      }
      return repos.records.list(companyId, scoped);
    });
  }

  async getRecord(actor: ActorContext, companyId: string, id: string): Promise<SafetyRecord> {
    return this.uow.run(async (repos) => {
      const { record } = await this.loadVisibleRecord(repos, actor, companyId, id);
      return record;
    });
  }

  /** Delivery-time revalidation for the notification relay — evaluates the
   *  exact current visibility of this record for the recipient principal:
   *  boundary, audience, privileged operations, and leadership are all
   *  resolved live, so a transfer, deactivation, scope or membership change
   *  since event emission suppresses the pending notification. Fail-closed:
   *  any resolution error is treated as no access. */
  async canPrincipalAccessRecord(
    companyId: string,
    recordId: string,
    principalId: string,
  ): Promise<boolean> {
    try {
      return await this.uow.run(async (repos) => {
        const actor = { actorId: principalId, actorType: 'USER' as const };
        const { employeeId, isOwner } = await this.resolveReadActor(repos, actor, companyId);
        const record = await repos.records.findById(companyId, recordId);
        if (record === null) return false;
        await this.assertRecordVisible(repos, actor, companyId, record, employeeId, isOwner);
        return true;
      });
    } catch {
      return false;
    }
  }

  /** Record detail incl. evidence ids + audience targets — the ids are safe
   *  identifiers; file bytes only ever stream through the gated route. */
  async getRecordDetail(
    actor: ActorContext,
    companyId: string,
    id: string,
  ): Promise<SafetyRecord & { documentIds: string[]; audienceEmployeeIds: string[] }> {
    return this.uow.run(async (repos) => {
      const { record } = await this.loadVisibleRecord(repos, actor, companyId, id);
      const [documentIds, audienceEmployeeIds] = await Promise.all([
        repos.recordDocuments.documentIdsFor(companyId, id),
        record.audienceMode === 'EMPLOYEES'
          ? repos.recordTargets.employeeIdsFor(companyId, id)
          : Promise.resolve([]),
      ]);
      return { ...record, documentIds, audienceEmployeeIds };
    });
  }

  async getRecordEvents(
    actor: ActorContext,
    companyId: string,
    id: string,
  ): Promise<SafetyRecordEvent[]> {
    return this.uow.run(async (repos) => {
      await this.loadVisibleRecord(repos, actor, companyId, id);
      return repos.recordEvents.list(companyId, id);
    });
  }

  async getRecordDocument(
    actor: ActorContext,
    companyId: string,
    id: string,
    documentId: string,
  ): Promise<{ stream: NodeJS.ReadableStream; contentType: string; fileName: string }> {
    if (this.documentService === undefined) {
      throw new SafetyValidationError('documents', 'document service unavailable');
    }
    await this.uow.run(async (repos) => {
      const { record } = await this.loadVisibleRecord(repos, actor, companyId, id);
      // Evidence stays downloadable while it is linked to the record OR was
      // frozen into a submission revision — historical evidence of a reviewed
      // submission never becomes unreachable just because a later correction
      // edited the live attachment set. The Document service still enforces
      // AVAILABLE at stream time (quarantine/rejection always wins).
      const [attached, inRevision] = await Promise.all([
        repos.recordDocuments.contains(companyId, record.id, documentId),
        repos.recordSubmissions.anyRevisionContainsDocument(companyId, record.id, documentId),
      ]);
      if (!attached && !inRevision) throw new SafetyEntityNotFoundError('SafetyRecord');
      await repos.audit.record(
        auditEntry(actor, {
          action: 'DOCUMENT_DOWNLOADED',
          entityType: 'DOCUMENT',
          entityId: documentId,
          companyId,
        }),
      );
    });
    return this.documentService.getRawStream(companyId, documentId);
  }

  /** PI/PD operational acknowledgement — SUBMITTED → UNDER_REVIEW. This is
   *  NOT formal Safety verification; it only marks the record as being
   *  actively reviewed. */
  async acknowledgeRecord(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: { notes?: string; expectedVersion: number },
  ): Promise<SafetyRecord> {
    return this.uow.run(async (repos) => {
      const { record: ackedRecord } = await this.loadReviewableRecord(
        repos,
        actor,
        companyId,
        id,
        [OP_SAFETY_RECORD_REVIEW],
        true,
      );
      const updated = await this.transitionOrThrow(
        repos,
        companyId,
        id,
        input.expectedVersion,
        ['SUBMITTED'],
        'UNDER_REVIEW',
        {
          acknowledgedByPrincipalId: actor.actorId,
          acknowledgedAt: new Date(),
          ...(input.notes !== undefined ? { reviewNotes: input.notes.trim() } : {}),
        },
      );
      await this.recordEvent(repos, actor, companyId, id, 'ACKNOWLEDGED', {
        submissionRevision: ackedRecord.latestSubmissionRevision,
      });
      await repos.audit.record(
        auditEntry(actor, {
          action: EVT_SAFETY_RECORD_ACKNOWLEDGED,
          entityType: 'SAFETY_RECORD',
          entityId: id,
          companyId,
          statusAfter: updated.status,
        }),
      );
      await this.emitRecordNotification(
        repos,
        actor,
        companyId,
        updated,
        updated,
        'SAFETY_RECORD_ACKNOWLEDGED',
        { submitter: true },
      );
      return updated;
    });
  }

  /** Assign a corrective-action owner — operational action, allowed in
   *  SUBMITTED/UNDER_REVIEW. The assignee must be an ACTIVE employee bound
   *  to the record's site. */
  async assignAction(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: { assigneeEmployeeId: string; note?: string; expectedVersion: number },
  ): Promise<SafetyRecord> {
    return this.uow.run(async (repos) => {
      const { record } = await this.loadReviewableRecord(
        repos,
        actor,
        companyId,
        id,
        [OP_SAFETY_RECORD_REVIEW],
        true,
      );
      const bound = await repos.employees.filterSiteBoundIds(companyId, record.siteId, [
        input.assigneeEmployeeId,
      ]);
      if (!bound.has(input.assigneeEmployeeId)) {
        throw new SafetyValidationError(
          'assigneeEmployeeId',
          'must be an ACTIVE employee bound to this site',
        );
      }
      const updated = await this.transitionOrThrow(
        repos,
        companyId,
        id,
        input.expectedVersion,
        ['SUBMITTED', 'UNDER_REVIEW'],
        record.status,
        {
          actionAssigneeEmployeeId: input.assigneeEmployeeId,
          actionAssignedByPrincipalId: actor.actorId,
          actionAssignedAt: new Date(),
          ...(input.note !== undefined ? { actionNote: input.note.trim() } : {}),
        },
      );
      await this.recordEvent(repos, actor, companyId, id, 'ACTION_ASSIGNED', {
        assigneeEmployeeId: input.assigneeEmployeeId,
        submissionRevision: record.latestSubmissionRevision,
      });
      await repos.audit.record(
        auditEntry(actor, {
          action: 'SAFETY_RECORD_ACTION_ASSIGNED',
          entityType: 'SAFETY_RECORD',
          entityId: id,
          companyId,
          statusAfter: updated.status,
        }),
      );
      await this.emitRecordNotification(
        repos,
        actor,
        companyId,
        updated,
        updated,
        EVT_SAFETY_RECORD_ACTION_ASSIGNED,
        {
          submitter: true,
          assigneeEmployeeIds: [input.assigneeEmployeeId],
          emailTo: ['assignees'],
          emailReason: 'action assigned',
        },
      );
      return updated;
    });
  }

  /** Return for correction — a reason is mandatory; the submitter edits and
   *  resubmits. Allowed in SUBMITTED/UNDER_REVIEW. */
  async returnRecord(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: { reason: string; expectedVersion: number },
  ): Promise<SafetyRecord> {
    return this.uow.run(async (repos) => {
      const { record: returnedRecord } = await this.loadReviewableRecord(
        repos,
        actor,
        companyId,
        id,
        [OP_SAFETY_RECORD_REVIEW],
        true,
      );
      if (input.reason.trim().length === 0) {
        throw new SafetyValidationError('reason', 'a return reason is required');
      }
      const updated = await this.transitionOrThrow(
        repos,
        companyId,
        id,
        input.expectedVersion,
        ['SUBMITTED', 'UNDER_REVIEW'],
        'RETURNED',
        {
          returnReason: input.reason.trim(),
          returnCount: { increment: 1 },
        },
      );
      await this.recordEvent(repos, actor, companyId, id, 'RETURNED', {
        submissionRevision: returnedRecord.latestSubmissionRevision,
      });
      await repos.audit.record(
        auditEntry(actor, {
          action: 'SAFETY_RECORD_RETURNED',
          entityType: 'SAFETY_RECORD',
          entityId: id,
          companyId,
          statusAfter: updated.status,
        }),
      );
      await this.emitRecordNotification(
        repos,
        actor,
        companyId,
        updated,
        updated,
        EVT_SAFETY_RECORD_RETURNED,
        { submitter: true, emailTo: ['submitter'], emailReason: 'returned for correction' },
      );
      return updated;
    });
  }

  /** Resubmit a RETURNED record after correction — RETURNED → SUBMITTED. */
  async resubmitRecord(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: { expectedVersion: number },
  ): Promise<SafetyRecord> {
    return this.uow.run(async (repos) => {
      const { record } = await this.loadEditableDraft(repos, actor, companyId, id);
      const pinned = await repos.recordTypeVersions.findPinned(
        companyId,
        record.recordTypeId,
        record.recordTypeRevision,
      );
      if (pinned === null) throw new SafetyEntityNotFoundError('SafetyRecordTypeVersion');
      const values = (record.values ?? {}) as Record<string, unknown>;
      const { fileDocumentIds } = this.validateValues(pinned.descriptor, values);
      await this.assertDocumentsUsable(
        repos,
        companyId,
        { id: record.siteId, projectId: record.projectId },
        fileDocumentIds,
      );
      const submittedAt = new Date();
      // Resubmission freezes a NEW revision — the returned content stays
      // immutable in the previous one; nothing is ever rewritten.
      const submissionRevision = await this.snapshotSubmission(
        repos,
        companyId,
        record,
        pinned.requireSafetyVerification,
        submittedAt,
      );
      const updated = await this.transitionOrThrow(
        repos,
        companyId,
        id,
        input.expectedVersion,
        ['RETURNED'],
        'SUBMITTED',
        { submittedAt, returnReason: null, latestSubmissionRevision: submissionRevision },
      );
      await this.recordEvent(repos, actor, companyId, id, 'RESUBMITTED', {
        returnCount: updated.returnCount,
        submissionRevision,
      });
      await repos.audit.record(
        auditEntry(actor, {
          action: EVT_SAFETY_RECORD_RESUBMITTED,
          entityType: 'SAFETY_RECORD',
          entityId: id,
          companyId,
          statusAfter: updated.status,
        }),
      );
      await this.emitRecordNotification(
        repos,
        actor,
        companyId,
        updated,
        updated,
        'SAFETY_RECORD_RESUBMITTED',
        { reviewers: true, leadership: true, emailTo: ['reviewers'], emailReason: 'resubmitted' },
      );
      return updated;
    });
  }

  /** Accept/close — the terminal positive review outcome. When the record
   *  type requires Safety verification, ONLY holders of SAFETY_RECORD_VERIFY
   *  (the designated Safety reviewer seat; PI/PD leadership does NOT bypass)
   *  may accept, and never their own submission (separation of duties).
   *  Otherwise operational reviewers (PI/PD or REVIEW op holders) accept. */
  async acceptRecord(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: { notes?: string; expectedVersion: number },
  ): Promise<SafetyRecord> {
    return this.uow.run(async (repos) => {
      const probe = await repos.records.findById(companyId, id);
      if (probe === null) throw new SafetyEntityNotFoundError('SafetyRecord');
      // The review contract comes from the record's PINNED type revision —
      // never the mutable type row. Re-publishing or retiring the type after
      // submission cannot weaken (or strengthen) an existing submission.
      const pinned = await repos.recordTypeVersions.findPinned(
        companyId,
        probe.recordTypeId,
        probe.recordTypeRevision,
      );
      const requireVerification = pinned?.requireSafetyVerification ?? false;
      const { record } = await this.loadReviewableRecord(
        repos,
        actor,
        companyId,
        id,
        requireVerification
          ? [OP_SAFETY_RECORD_VERIFY]
          : [OP_SAFETY_RECORD_REVIEW, OP_SAFETY_RECORD_VERIFY],
        !requireVerification,
      );
      let recordSelfGrant: import('../../policy/self-approval-service.js').SelfApprovalGrant | null = null;
      if (record.submittedByPrincipalId === actor.actorId) {
        const err = new ForbiddenError(
          'SEPARATION_OF_DUTIES',
          'the submitter cannot verify/accept their own record',
        );
        if (this.selfApproval === undefined) throw err;
        recordSelfGrant = await this.selfApproval.enforceSelfApproval(
          null,
          actor,
          companyId,
          'SAFETY_SIGNOFF',
          { siteId: record.siteId, projectId: null },
          err,
        );
      }
      const updated = await this.transitionOrThrow(
        repos,
        companyId,
        id,
        input.expectedVersion,
        ['SUBMITTED', 'UNDER_REVIEW'],
        'ACCEPTED',
        {
          acceptedByPrincipalId: actor.actorId,
          acceptedAt: new Date(),
          ...(input.notes !== undefined ? { reviewNotes: input.notes.trim() } : {}),
        },
      );
      await this.recordEvent(repos, actor, companyId, id, 'ACCEPTED', {
        verification: requireVerification,
        submissionRevision: record.latestSubmissionRevision,
        ...(recordSelfGrant !== null && this.selfApproval !== undefined
          ? this.selfApproval.auditEnrichment(recordSelfGrant, record.submittedByPrincipalId)
          : {}),
      });
      await repos.audit.record(
        auditEntry(actor, {
          action: 'SAFETY_RECORD_ACCEPTED',
          entityType: 'SAFETY_RECORD',
          entityId: id,
          companyId,
          statusAfter: updated.status,
        }),
      );
      await this.emitRecordNotification(
        repos,
        actor,
        companyId,
        updated,
        updated,
        EVT_SAFETY_RECORD_ACCEPTED,
        { submitter: true, leadership: true, emailTo: ['submitter'], emailReason: 'accepted' },
      );
      return updated;
    });
  }

  // -------------------------------------------------- Submission revisions
  /** Immutable submission history — same visibility as the record itself. */
  async listSubmissions(
    actor: ActorContext,
    companyId: string,
    id: string,
  ): Promise<SafetyRecordSubmission[]> {
    return this.uow.run(async (repos) => {
      await this.loadVisibleRecord(repos, actor, companyId, id);
      return repos.recordSubmissions.listForRecord(companyId, id);
    });
  }

  /** One revision with the review decisions that reference it — the complete
   *  reconstructable picture of what was reviewed and decided. */
  async getSubmission(
    actor: ActorContext,
    companyId: string,
    id: string,
    revision: number,
  ): Promise<{ submission: SafetyRecordSubmission; decisions: SafetyRecordEvent[] }> {
    return this.uow.run(async (repos) => {
      await this.loadVisibleRecord(repos, actor, companyId, id);
      const submission = await repos.recordSubmissions.findByRevision(companyId, id, revision);
      if (submission === null) throw new SafetyEntityNotFoundError('SafetyRecordSubmission');
      const events = await repos.recordEvents.list(companyId, id);
      const decisions = events.filter((e) => {
        if (!['ACKNOWLEDGED', 'ACTION_ASSIGNED', 'RETURNED', 'ACCEPTED'].includes(e.type)) {
          return false;
        }
        const rev = (e.payload as { submissionRevision?: unknown }).submissionRevision;
        return rev === revision;
      });
      return { submission, decisions };
    });
  }

  // ------------------------------------------------- Requirement windows
  /** Open an effective-dated expectation window for a record type at a site.
   *  Windows are append-only — overlapping windows for the same (site, type)
   *  are rejected; effectiveFrom is never editable after creation. */
  async createRequirement(
    actor: ActorContext,
    companyId: string,
    input: { siteId: string; recordTypeId: string; effectiveFrom: string; effectiveTo?: string },
  ): Promise<SafetyRecordRequirement> {
    return this.uow.run(async (repos) => {
      await this.assertAnyOperation(repos, actor, companyId, [OP_SAFETY_RECORD_CONFIGURE]);
      if (!DATE_ONLY_RE.test(input.effectiveFrom)) {
        throw new SafetyValidationError('effectiveFrom', 'must be yyyy-mm-dd');
      }
      if (input.effectiveTo !== undefined) {
        if (!DATE_ONLY_RE.test(input.effectiveTo)) {
          throw new SafetyValidationError('effectiveTo', 'must be yyyy-mm-dd');
        }
        if (input.effectiveTo < input.effectiveFrom) {
          throw new SafetyValidationError('effectiveTo', 'must not precede effectiveFrom');
        }
      }
      const site = await repos.sites.findById(companyId, input.siteId);
      if (site === null) throw new SafetyEntityNotFoundError('Site');
      const type = await repos.recordTypes.findById(companyId, input.recordTypeId);
      if (type === null) throw new SafetyEntityNotFoundError('SafetyRecordType');
      const overlapping = await repos.recordRequirements.overlapping(
        companyId,
        input.siteId,
        input.recordTypeId,
        input.effectiveFrom,
        input.effectiveTo ?? null,
      );
      if (overlapping.length > 0) {
        throw new SafetyConflictError(
          'a requirement window already covers part of this range for this site and type',
        );
      }
      const row = await repos.recordRequirements.create({
        companyId,
        siteId: input.siteId,
        recordTypeId: input.recordTypeId,
        effectiveFrom: input.effectiveFrom,
        ...(input.effectiveTo !== undefined ? { effectiveTo: input.effectiveTo } : {}),
        createdByPrincipalId: actor.actorId,
      });
      await repos.audit.record(
        auditEntry(actor, {
          action: 'SAFETY_RECORD_REQUIREMENT_CREATED',
          entityType: 'SAFETY_RECORD_REQUIREMENT',
          entityId: row.id,
          companyId,
        }),
      );
      return row;
    });
  }

  /** Close an open window exactly once — historical coverage before
   *  effectiveTo is untouched, so past expectations never change. */
  async closeRequirement(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: { effectiveTo: string },
  ): Promise<SafetyRecordRequirement> {
    return this.uow.run(async (repos) => {
      await this.assertAnyOperation(repos, actor, companyId, [OP_SAFETY_RECORD_CONFIGURE]);
      if (!DATE_ONLY_RE.test(input.effectiveTo)) {
        throw new SafetyValidationError('effectiveTo', 'must be yyyy-mm-dd');
      }
      const existing = await repos.recordRequirements.findById(companyId, id);
      if (existing === null) throw new SafetyEntityNotFoundError('SafetyRecordRequirement');
      if (input.effectiveTo < existing.effectiveFrom.toISOString().slice(0, 10)) {
        throw new SafetyValidationError('effectiveTo', 'must not precede effectiveFrom');
      }
      // Non-retroactive close: the window ends today (site-local) or later,
      // never in the past — otherwise dates that were already expected would
      // silently become unconfigured in hindsight. Corrections to genuine
      // history belong in the audit record of a forward-effective close.
      const siteRow = await repos.sites.findById(companyId, existing.siteId);
      if (siteRow !== null) {
        const timezone = await this.resolveSiteTimezone(repos, companyId, siteRow);
        const todayLocal = localDateKey(timezone, new Date());
        if (input.effectiveTo < todayLocal) {
          throw new SafetyValidationError(
            'effectiveTo',
            'must not precede the current site-local date — closing never rewrites past expectations',
          );
        }
      }
      const closed = await repos.recordRequirements.closeOnce(companyId, id, input.effectiveTo);
      if (closed === null) {
        throw new SafetyConflictError('requirement window is already closed');
      }
      await repos.audit.record(
        auditEntry(actor, {
          action: 'SAFETY_RECORD_REQUIREMENT_CLOSED',
          entityType: 'SAFETY_RECORD_REQUIREMENT',
          entityId: id,
          companyId,
        }),
      );
      return closed;
    });
  }

  async listRequirements(
    actor: ActorContext,
    companyId: string,
    input: { siteId: string; recordTypeId?: string },
  ): Promise<SafetyRecordRequirement[]> {
    return this.uow.run(async (repos) => {
      await this.assertAnyOperation(repos, actor, companyId, [
        OP_SAFETY_RECORD_CONFIGURE,
        OP_SAFETY_RECORD_REVIEW,
        OP_SAFETY_RECORD_VIEW,
      ]);
      return repos.recordRequirements.listForSite(
        companyId,
        input.siteId,
        input.recordTypeId !== undefined ? { recordTypeId: input.recordTypeId } : undefined,
      );
    });
  }

  /** Missing-submission report driven EXCLUSIVELY by effective-dated
   *  requirement windows — an ACTIVE record type is never automatically
   *  expected. With no covering windows the result is explicitly
   *  unconfigured, never an invented missing list. Completeness per type:
   *  SUBMITTED/UNDER_REVIEW/ACCEPTED = submitted (awaiting review or done),
   *  RETURNED = submitted but awaiting correction (tracked separately),
   *  DRAFT-only or nothing = not submitted. Restricted to review seats —
   *  this is a management report, not a field-employee surface. */
  async missingReport(
    actor: ActorContext,
    companyId: string,
    input: { siteId: string; date: string },
  ): Promise<{
    siteId: string;
    date: string;
    configured: boolean;
    expectations: {
      recordTypeId: string;
      key: string;
      name: string;
      state: 'SUBMITTED' | 'RETURNED_PENDING' | 'MISSING';
      recordId?: string;
    }[];
  }> {
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.resolveReadActor(repos, actor, companyId);
      await this.assertSiteInBoundary(repos, actor, companyId, input.siteId, employeeId, isOwner);
      const visibility = await this.recordVisibility(repos, actor, companyId, employeeId, isOwner);
      if (!visibility.privileged) {
        throw new ForbiddenError(
          'OPERATION_NOT_ASSIGNED',
          'the missing-record report requires a review or safety-reader seat',
        );
      }
      if (!DATE_ONLY_RE.test(input.date)) {
        throw new SafetyValidationError('date', 'must be yyyy-mm-dd');
      }
      const windows = await repos.recordRequirements.covering(companyId, input.siteId, input.date);
      if (windows.length === 0) {
        return { siteId: input.siteId, date: input.date, configured: false, expectations: [] };
      }
      const typeIds = [...new Set(windows.map((w) => w.recordTypeId))];
      const types = await repos.recordTypes.list(companyId, { limit: 100 });
      const typeById = new Map(types.items.map((t) => [t.id, t]));
      const records = await repos.records.list(companyId, {
        siteId: input.siteId,
        workDate: input.date,
        limit: 100,
        privilegedReader: true,
      });
      const expectations = typeIds.map((typeId) => {
        const type = typeById.get(typeId);
        const candidates = records.items.filter(
          (r) => r.recordTypeId === typeId && r.status !== 'DRAFT',
        );
        const returned = candidates.find((r) => r.status === 'RETURNED');
        const submitted = candidates.find((r) => r.status !== 'RETURNED');
        const covering = submitted ?? returned;
        return {
          recordTypeId: typeId,
          key: type?.key ?? typeId,
          name: type?.name ?? typeId,
          state:
            submitted !== undefined
              ? ('SUBMITTED' as const)
              : returned !== undefined
                ? ('RETURNED_PENDING' as const)
                : ('MISSING' as const),
          ...(covering !== undefined ? { recordId: covering.id } : {}),
        };
      });
      return { siteId: input.siteId, date: input.date, configured: true, expectations };
    });
  }

  /** Monthly per-user Daily Report Upload Calendar at a site. */
  async recordCalendar(
    actor: ActorContext,
    companyId: string,
    input: {
      siteId: string;
      month: string;
      recordTypeId?: string;
      employeeId?: string;
      search?: string;
      cursor?: string;
      limit?: number;
    },
  ): Promise<RecordCalendarResponse> {
    if (!MONTH_ONLY_RE.test(input.month)) {
      throw new SafetyValidationError('month', 'must be YYYY-MM');
    }
    const [yearStr, monthStr] = input.month.split('-') as [string, string];
    const year = Number(yearStr);
    const monthNum = Number(monthStr);
    const daysInMonth = new Date(Date.UTC(year, monthNum, 0)).getUTCDate();
    const monthStart = `${input.month}-01`;
    const monthEnd = `${input.month}-${String(daysInMonth).padStart(2, '0')}`;

    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.resolveReadActor(repos, actor, companyId);
      await this.assertSiteInBoundary(repos, actor, companyId, input.siteId, employeeId, isOwner);
      if (repos.records.calendarData === undefined) {
        return {
          siteId: input.siteId,
          month: input.month,
          daysInMonth,
          timezone: 'Asia/Kolkata',
          items: [],
          nextCursor: null,
        };
      }
      const data = await repos.records.calendarData(companyId, {
        siteId: input.siteId,
        monthStart,
        monthEnd,
        ...(input.recordTypeId !== undefined ? { recordTypeId: input.recordTypeId } : {}),
        ...(input.employeeId !== undefined ? { employeeId: input.employeeId } : {}),
        ...(input.search !== undefined ? { search: input.search } : {}),
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
        limit: Math.min(Math.max(input.limit ?? 50, 1), 100),
      });

      const todayLocal = localDateInTimezone(new Date(), data.timezone);
      const empByPrincipal = new Map<string, string>();
      for (const emp of data.employees) {
        if (emp.principalId !== null) empByPrincipal.set(emp.principalId, emp.id);
      }
      const cellMap = new Map<string, RecordCalendarDayCell>();
      for (const rec of data.records) {
        if (!rec.submittedByEmployeeId) continue;
        const dateKey = rec.workDate.toISOString().slice(0, 10);
        const key = `${rec.submittedByEmployeeId}:${dateKey}`;
        const existing = cellMap.get(key);
        const nextStatus = rec.status as RecordCalendarDayStatus;
        if (!existing) {
          cellMap.set(key, {
            status: nextStatus,
            recordCount: 1,
            documentCount: rec.documentCount,
            siteDocumentCount: 0,
            latestRecordId: rec.id,
            latestSiteDocumentLinkId: null,
          });
        } else {
          existing.recordCount += 1;
          existing.documentCount += rec.documentCount;
          if ((CALENDAR_STATUS_RANK[nextStatus] ?? 0) > (CALENDAR_STATUS_RANK[existing.status] ?? 0)) {
            existing.status = nextStatus;
            existing.latestRecordId = rec.id;
          }
        }
      }
      for (const doc of data.siteDocuments ?? []) {
        if (!doc.attachedByPrincipalId) continue;
        const empId = empByPrincipal.get(doc.attachedByPrincipalId);
        if (!empId) continue;
        const dateKey = localDateInTimezone(doc.createdAt, data.timezone);
        if (!dateKey.startsWith(input.month)) continue;
        const key = `${empId}:${dateKey}`;
        const existing = cellMap.get(key);
        if (!existing) {
          cellMap.set(key, {
            status: 'SUBMITTED',
            recordCount: 0,
            documentCount: 1,
            siteDocumentCount: 1,
            latestRecordId: null,
            latestSiteDocumentLinkId: doc.id,
          });
        } else {
          existing.documentCount += 1;
          existing.siteDocumentCount = (existing.siteDocumentCount ?? 0) + 1;
          existing.latestSiteDocumentLinkId ??= doc.id;
        }
      }

      const items: RecordCalendarRow[] = data.employees.map((emp) => {
        const joinDateStr = emp.joiningDate ? emp.joiningDate.toISOString().slice(0, 10) : null;
        const days: Record<string, RecordCalendarDayCell | null> = {};
        const totals = {
          submitted: 0,
          accepted: 0,
          underReview: 0,
          returned: 0,
          draft: 0,
          missing: 0,
          documents: 0,
        };
        for (let d = 1; d <= daysInMonth; d++) {
          const dayKey = String(d).padStart(2, '0');
          const dateStr = `${input.month}-${dayKey}`;
          if (dateStr > todayLocal || (joinDateStr !== null && dateStr < joinDateStr)) {
            days[dayKey] = null;
            continue;
          }
          const cell = cellMap.get(`${emp.id}:${dateStr}`) ?? {
            status: 'MISSING' as const,
            recordCount: 0,
            documentCount: 0,
            siteDocumentCount: 0,
            latestRecordId: null,
            latestSiteDocumentLinkId: null,
          };
          days[dayKey] = cell;
          totals.documents += cell.documentCount;
          switch (cell.status) {
            case 'ACCEPTED':
              totals.accepted += 1;
              break;
            case 'UNDER_REVIEW':
              totals.underReview += 1;
              break;
            case 'SUBMITTED':
              totals.submitted += 1;
              break;
            case 'RETURNED':
              totals.returned += 1;
              break;
            case 'DRAFT':
              totals.draft += 1;
              break;
            case 'MISSING':
              totals.missing += 1;
              break;
          }
        }
        return {
          employeeId: emp.id,
          employeeCode: emp.employeeCode,
          displayName: emp.displayName,
          designation: emp.designation,
          days,
          totals,
        };
      });

      return {
        siteId: input.siteId,
        month: input.month,
        daysInMonth,
        timezone: data.timezone,
        items,
        nextCursor: data.nextCursor,
      };
    });
  }
}
