import { ForbiddenError } from '../../common/errors/app-error.js';
import type { ScopeTarget } from '../access-control/service.js';
import type { DocumentService } from '../document/service.js';
import {
  EVT_SAFETY_HAZARD_ACCEPTED,
  EVT_SAFETY_HAZARD_ASSIGNED,
  EVT_SAFETY_HAZARD_CLOSED,
  EVT_SAFETY_HAZARD_PROGRESS,
  EVT_SAFETY_HAZARD_REOPENED,
  EVT_SAFETY_HAZARD_RESOLUTION_SUBMITTED,
  EVT_SAFETY_HAZARD_RETURNED,
  EVT_SAFETY_HAZARD_SUBMITTED,
  EVT_SAFETY_HAZARD_UPDATED,
} from '../notification/types.js';
import { SAFETY_REVIEWER_ROLE_KEY } from '../setup/role-templates.js';
import { auditEntry } from '../organization/service.js';
import type { ActorContext } from '../organization/types.js';
import {
  SafetyConflictError,
  SafetyEntityNotFoundError,
  SafetyTransitionError,
  SafetyValidationError,
} from './errors.js';
import {
  OP_PROJECT_SAFETY_REPORT_VIEW,
  OP_SAFETY_HAZARD_VIEW,
  OP_SAFETY_CAPA_ASSIGN,
  OP_SAFETY_CAPA_CLOSE,
  OP_SAFETY_CAPA_CREATE,
  OP_SAFETY_CAPA_ESCALATE,
  OP_SAFETY_CAPA_UPDATE,
  OP_SAFETY_CAPA_VERIFY,
  OP_SAFETY_HAZARD_REPORT,
  OP_SAFETY_HAZARD_RESPOND,
  OP_SAFETY_HAZARD_REOPEN,
  OP_SAFETY_HAZARD_REVIEW,
  OP_SAFETY_HAZARD_CLOSE,
  OP_SAFETY_INCIDENT_CLOSE,
  OP_SAFETY_INCIDENT_INVESTIGATE,
  OP_SAFETY_INCIDENT_REPORT,
  OP_SAFETY_INCIDENT_REVIEW,
  OP_SAFETY_INSPECTION_CLOSE,
  OP_SAFETY_INSPECTION_CONDUCT,
  OP_SAFETY_INSPECTION_CREATE,
  OP_SAFETY_INSPECTION_REVIEW,
  OP_SAFETY_INSPECTION_SUBMIT,
  OP_SAFETY_INSPECTION_VIEW,
  OP_SAFETY_NEAR_MISS_REPORT,
  OP_SAFETY_REPORT_VIEW,
  type EnrichedHazardEvent,
  type HazardAudienceSpec,
  type HazardLifecycleAction,
  type HazardLifecycleDetail,
  type HazardLifecycleFilter,
  type SafetyCapaStatus,
  type SafetyCorrectiveAction,
  type SafetyHazard,
  type SafetyHazardEvent,
  type SafetyHazardStatus,
  type SafetyIncident,
  type SafetyIncidentType,
  type SafetyInspection,
  type SafetyInspectionItemResult,
  type SafetyInspectionWithItems,
  type SafetyListFilter,
  type SafetyPage,
  type SafetyRepos,
  type SafetySeverity,
  type SafetyUnitOfWork,
} from './types.js';

const LEADERSHIP_KEYS = ['PROJECT_DIRECTOR', 'PROJECT_INCHARGE'] as const;
const UNRESTRICTED_ROLE_KEYS = ['COMPANY_OWNER', 'HO_ADMIN', 'FINANCE_MANAGER'] as const;

export class SafetyService {
  constructor(
    private readonly uow: SafetyUnitOfWork,
    private readonly resolveOperations: (
      companyId: string,
      employeeId: string,
    ) => Promise<string[]>,
    private readonly documentService?: DocumentService,
    private readonly signDocumentUrl?: (companyId: string, documentId: string) => string,
    /** Company self-approval policy — absent means self-verification is
     *  always denied for non-owners (fail-closed). */
    private readonly selfApproval?: import('../policy/self-approval-service.js').SelfApprovalPolicyService,
  ) {}

  private withHazardUrls<T extends SafetyHazard>(
    hazard: T,
  ): T & { documentUrls: string[]; resolutionDocumentUrls: string[] } {
    const sign = this.signDocumentUrl;
    return {
      ...hazard,
      documentUrls: sign ? hazard.documentIds.map((docId) => sign(hazard.companyId, docId)) : [],
      resolutionDocumentUrls: sign
        ? hazard.resolutionDocumentIds.map((docId) => sign(hazard.companyId, docId))
        : [],
    };
  }

  /** Scope resolver for route-level requirePermission — site from body, or
   *  the hazard's site for entity routes. */
  async resolveScope(companyId: string, kind: 'site' | 'hazard', id: string): Promise<ScopeTarget> {
    return this.uow.run(async (repos) => {
      if (kind === 'site') {
        const site = await repos.sites.findById(companyId, id);
        if (site === null) throw new SafetyEntityNotFoundError('Site');
        return { companyId, scopeType: 'SITE', scopeId: site.id };
      }
      const hazard = await repos.hazards.findById(companyId, id);
      if (hazard === null) throw new SafetyEntityNotFoundError('Hazard');
      return { companyId, scopeType: 'SITE', scopeId: hazard.siteId };
    });
  }

  /** Read-only authorization bundle for the Safety dashboard — composes the
   *  same private helpers the operational reads use (actor → employee/owner,
   *  leadership flag, effective operations, scope boundary, hazard audience
   *  visibility) so the dashboard surface can never drift from operational
   *  authority. Pure read; never mutates. */
  async dashboardReadContext(
    actor: ActorContext,
    companyId: string,
  ): Promise<{
    employeeId: string | null;
    isOwner: boolean;
    isLeadership: boolean;
    ops: string[];
    boundary: { unrestricted: boolean; projectIds: string[]; siteIds: string[] };
    hazardVisibility: { privileged: boolean; audienceDeptIds: string[] };
  }> {
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.resolveReadActor(repos, actor, companyId);
      const [boundary, hazardVisibility, ops, isLeadership] = await Promise.all([
        this.getActorBoundary(repos, actor, companyId, employeeId, isOwner),
        this.hazardVisibility(repos, actor, companyId, employeeId, isOwner),
        employeeId !== null ? this.resolveOperations(companyId, employeeId) : Promise.resolve([]),
        repos.access.hasRoleAssignment(companyId, actor.actorId, LEADERSHIP_KEYS, new Date()),
      ]);
      return { employeeId, isOwner, isLeadership, ops, boundary, hazardVisibility };
    });
  }

  /** Read-path actor resolution — no operation required. Recipients open
   *  hazards through the audience predicate (assertHazardVisible / SQL filter),
   *  not through an operation grant; the API permission on the route supplies
   *  the capability check, boundary + audience decide the row. */
  private async resolveReadActor(
    repos: SafetyRepos,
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
    repos: SafetyRepos,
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

  private async getActorBoundary(
    repos: SafetyRepos,
    actor: ActorContext,
    companyId: string,
    employeeId: string | null,
    isOwner: boolean,
  ): Promise<{ unrestricted: boolean; projectIds: string[]; siteIds: string[] }> {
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
    repos: SafetyRepos,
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

  private async assertRecordScope(
    repos: SafetyRepos,
    actor: ActorContext,
    companyId: string,
    record: { projectId: string; siteId: string },
    employeeId: string | null,
    isOwner: boolean,
  ): Promise<void> {
    if (isOwner) return;
    const boundary = await this.getActorBoundary(repos, actor, companyId, employeeId, false);
    if (
      !boundary.siteIds.includes(record.siteId) &&
      !boundary.projectIds.includes(record.projectId)
    ) {
      throw new ForbiddenError('ACCESS_DENIED', 'Insufficient permission for this scope');
    }
  }

  // ----------------------------------------------------------------- Hazards
  /** States the legacy /review + /close routes may act on. New-lifecycle
   *  states (ACCEPTED/IN_PROGRESS/RESOLUTION_SUBMITTED/RETURNED) are managed
   *  exclusively by the lifecycle routes — legacy rows keep legacy semantics. */
  private static readonly LEGACY_HAZARD_STATES: readonly string[] = [
    'OPEN',
    'UNDER_REVIEW',
    'MITIGATED',
  ];

  /** Readers who bypass the audience clause (they still need boundary scope):
   *  Safety reviewers/viewers and PI/PD leadership. Plain workforce reporters
   *  see only what the audience permits. */
  private static readonly HAZARD_PRIVILEGED_READ_OPS = [
    OP_SAFETY_HAZARD_VIEW,
    OP_SAFETY_HAZARD_REVIEW,
    OP_SAFETY_REPORT_VIEW,
    OP_PROJECT_SAFETY_REPORT_VIEW,
  ] as const;

  private async hazardVisibility(
    repos: SafetyRepos,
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
      isLeadership || SafetyService.HAZARD_PRIVILEGED_READ_OPS.some((k) => ops.includes(k));
    const audienceDeptIds =
      employeeId !== null
        ? await repos.departments.listMemberDepartmentIds(companyId, employeeId)
        : [];
    return { privileged, audienceDeptIds };
  }

  /** Uniform denial: out-of-scope OR outside-audience both surface as
   *  not-found — restricted hazards are never discoverable via error
   *  differences. Boundary (current site/project authorization) is always
   *  required first. */
  private async assertHazardVisible(
    repos: SafetyRepos,
    actor: ActorContext,
    companyId: string,
    hazard: SafetyHazard,
    employeeId: string | null,
    isOwner: boolean,
    visibility?: { privileged: boolean; audienceDeptIds: string[] },
  ): Promise<void> {
    if (!isOwner) {
      const boundary = await this.getActorBoundary(repos, actor, companyId, employeeId, false);
      if (
        !boundary.siteIds.includes(hazard.siteId) &&
        !boundary.projectIds.includes(hazard.projectId)
      ) {
        throw new SafetyEntityNotFoundError('Hazard');
      }
      const vis =
        visibility ?? (await this.hazardVisibility(repos, actor, companyId, employeeId, false));
      if (vis.privileged) return;
      const audienceOk =
        hazard.audienceMode === 'SITE' ||
        hazard.reportedByPrincipalId === actor.actorId ||
        // The active assignee retains read access — but only while the
        // boundary check above still passes (a site transfer revokes it).
        (employeeId !== null && hazard.assignedToEmployeeId === employeeId) ||
        (hazard.audienceMode === 'DEPARTMENT' &&
          hazard.audienceDepartmentId !== null &&
          vis.audienceDeptIds.includes(hazard.audienceDepartmentId)) ||
        (hazard.audienceMode === 'EMPLOYEES' &&
          employeeId !== null &&
          (await repos.hazardTargets.employeeIsTarget(companyId, employeeId, [hazard.id])).has(
            hazard.id,
          ));
      if (!audienceOk) throw new SafetyEntityNotFoundError('Hazard');
    }
  }

  private async validateHazardRefs(
    repos: SafetyRepos,
    companyId: string,
    site: { id: string; projectId: string },
    input: {
      audience?: HazardAudienceSpec;
      reportingDepartmentId?: string;
      linkedEmployeeId?: string;
      linkedLabourId?: string;
      linkedContractorId?: string;
      incidentId?: string;
      documentIds?: string[];
    },
  ): Promise<{ audience: HazardAudienceSpec; targetIds: string[] }> {
    const audience: HazardAudienceSpec = input.audience ?? { mode: 'SITE' };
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
    if (input.linkedEmployeeId !== undefined) {
      const bound = await repos.employees.filterSiteBoundIds(companyId, site.id, [
        input.linkedEmployeeId,
      ]);
      if (!bound.has(input.linkedEmployeeId)) {
        throw new SafetyValidationError(
          'linkedEmployeeId',
          'must be an ACTIVE employee bound to this site',
        );
      }
    }
    if (input.linkedLabourId !== undefined) {
      const engaged = await repos.labour.filterEngagedAt(companyId, site.id, [
        input.linkedLabourId,
      ]);
      if (!engaged.has(input.linkedLabourId)) {
        throw new SafetyValidationError(
          'linkedLabourId',
          'must have an ACTIVE labour engagement at this site',
        );
      }
    }
    if (input.linkedContractorId !== undefined) {
      const ok = await repos.contractors.filterActive(companyId, [input.linkedContractorId]);
      if (!ok.has(input.linkedContractorId)) {
        throw new SafetyValidationError('linkedContractorId', 'must be an ACTIVE contractor');
      }
    }
    if (input.incidentId !== undefined) {
      const inc = await repos.incidents.findById(companyId, input.incidentId);
      if (inc === null) {
        throw new SafetyValidationError('incidentId', 'incident not found in this company');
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
    return { audience, targetIds };
  }

  private async recordHazardEvent(
    repos: SafetyRepos,
    actor: ActorContext | null,
    companyId: string,
    hazardId: string,
    type: SafetyHazardEvent['type'],
    payload: Record<string, unknown>,
  ): Promise<void> {
    await repos.hazardEvents.create({
      companyId,
      hazardId,
      type,
      actorPrincipalId: actor?.actorId ?? null,
      payload,
    });
  }

  /** Notification recipient buckets for a hazard — resolved against CURRENT
   *  scope only: live site bindings, live dept membership, live scoped role
   *  assignments. A recipient that lost its boundary is simply absent, and
   *  employees without a linked principal (account-less labourers) can never
   *  appear — the queries exclude NULL principalIds. */
  private async hazardRecipientBuckets(
    repos: SafetyRepos,
    companyId: string,
    hazard: SafetyHazard,
    include: {
      audience?: boolean;
      reviewers?: boolean;
      leadership?: boolean;
      reporter?: boolean;
      assigner?: boolean;
      assigneeEmployeeIds?: string[];
    },
  ): Promise<{
    audience: Set<string>;
    reviewers: Set<string>;
    leadership: Set<string>;
    reporter: Set<string>;
    assigner: Set<string>;
    assignees: Set<string>;
  }> {
    const buckets = {
      audience: new Set<string>(),
      reviewers: new Set<string>(),
      leadership: new Set<string>(),
      reporter: new Set<string>(),
      assigner: new Set<string>(),
      assignees: new Set<string>(),
    };
    const jobs: Promise<void>[] = [];
    if (include.audience === true) {
      if (hazard.audienceMode === 'DEPARTMENT' && hazard.audienceDepartmentId !== null) {
        jobs.push(
          repos.employees
            .listMemberPrincipalIds(companyId, hazard.audienceDepartmentId)
            .then((ids) => {
              ids.forEach((i) => buckets.audience.add(i));
            }),
        );
      } else if (hazard.audienceMode === 'EMPLOYEES') {
        jobs.push(
          (async () => {
            const targetIds = await repos.hazardTargets.employeeIdsFor(companyId, hazard.id);
            const principals = await repos.employees.principalIdsFor(companyId, targetIds);
            for (const pid of principals.values()) buckets.audience.add(pid);
          })(),
        );
      } else {
        // SITE (or unset/legacy) — current authorized workforce at the site.
        jobs.push(
          repos.employees
            .listBoundPrincipalIds(companyId, hazard.siteId, hazard.projectId)
            .then((ids) => {
              ids.forEach((i) => buckets.audience.add(i));
            }),
        );
      }
    }
    if (include.reviewers === true) {
      jobs.push(
        repos.access
          .listScopePrincipalIds(companyId, [SAFETY_REVIEWER_ROLE_KEY], {
            siteId: hazard.siteId,
          })
          .then((ids) => {
            ids.forEach((i) => buckets.reviewers.add(i));
          }),
      );
    }
    if (include.leadership === true) {
      jobs.push(
        repos.access
          .listScopePrincipalIds(companyId, [...LEADERSHIP_KEYS, ...UNRESTRICTED_ROLE_KEYS], {
            siteId: hazard.siteId,
            projectId: hazard.projectId,
            companyWide: true,
          })
          .then((ids) => {
            ids.forEach((i) => buckets.leadership.add(i));
          }),
      );
    }
    if (include.reporter === true) buckets.reporter.add(hazard.reportedByPrincipalId);
    if (include.assigner === true && hazard.assignedByPrincipalId !== null) {
      buckets.assigner.add(hazard.assignedByPrincipalId);
    }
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

  /** Record the durable notification intent inside the transition's
   *  transaction. The eventKey is deterministic (hazard + transition +
   *  post-transition version) so relay retries and replays dedupe on
   *  (companyId, recipientPrincipalId, eventKey); the acting principal is
   *  never a recipient of their own action. Payload = safe fields only —
   *  the notification is a refresh signal, content comes via REST re-fetch. */
  private async emitHazardNotification(
    repos: SafetyRepos,
    actor: ActorContext,
    companyId: string,
    hazard: SafetyHazard,
    updated: { status: string; version: number },
    eventType: string,
    opts: {
      audience?: boolean;
      reviewers?: boolean;
      leadership?: boolean;
      reporter?: boolean;
      assigner?: boolean;
      assigneeEmployeeIds?: string[];
      /** Buckets whose members also get a durable email intent. */
      emailTo?: readonly (
        | 'reviewers'
        | 'leadership'
        | 'reporter'
        | 'assigner'
        | 'assignees'
        | 'audience'
      )[];
      emailReason?: string;
    },
  ): Promise<void> {
    const buckets = await this.hazardRecipientBuckets(repos, companyId, hazard, {
      ...(opts.audience !== undefined ? { audience: opts.audience } : {}),
      ...(opts.reviewers !== undefined ? { reviewers: opts.reviewers } : {}),
      ...(opts.leadership !== undefined ? { leadership: opts.leadership } : {}),
      ...(opts.reporter !== undefined ? { reporter: opts.reporter } : {}),
      ...(opts.assigner !== undefined ? { assigner: opts.assigner } : {}),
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
          subject: `Safety hazard ${reason}: ${hazard.title}`,
          bodyText:
            'A safety hazard needs your attention. Sign in and open the hazard for details.',
          appPath: `/safety/hazards/${hazard.id}`,
        };
      }
    }

    await repos.outbox.record({
      companyId,
      eventType,
      aggregateType: 'SAFETY_HAZARD',
      aggregateId: hazard.id,
      eventKey: `hzd:${hazard.id}:${eventType}:v${updated.version}`,
      recipientPrincipalIds: [...recipients],
      summary: { hazardTitle: hazard.title, toStatus: updated.status },
      ...(emails !== undefined ? { emails } : {}),
    });
  }

  async reportHazard(
    actor: ActorContext,
    companyId: string,
    input: {
      siteId: string;
      title: string;
      description: string;
      location?: string;
      category?: string;
      severity?: SafetySeverity;
      documentIds?: string[];
      reportingDepartmentId?: string;
      floor?: string;
      zone?: string;
      gpsLat?: number;
      gpsLng?: number;
      observedAt?: Date;
      observedTimezone?: string;
      immediateAction?: string;
      audience?: HazardAudienceSpec;
      linkedEmployeeId?: string;
      linkedLabourId?: string;
      linkedContractorId?: string;
      linkedEquipment?: string;
      workActivity?: string;
      incidentId?: string;
      idempotencyKey: string;
    },
  ): Promise<SafetyHazard> {
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.assertAnyOperation(repos, actor, companyId, [
        OP_SAFETY_HAZARD_REPORT,
      ]);
      const site = await this.assertSiteInBoundary(
        repos,
        actor,
        companyId,
        input.siteId,
        employeeId,
        isOwner,
      );
      if ((input.gpsLat === undefined) !== (input.gpsLng === undefined)) {
        throw new SafetyValidationError(
          'location',
          'latitude and longitude must be provided together',
        );
      }
      if (
        (input.gpsLat !== undefined && (input.gpsLat < -90 || input.gpsLat > 90)) ||
        (input.gpsLng !== undefined && (input.gpsLng < -180 || input.gpsLng > 180))
      ) {
        throw new SafetyValidationError('location', 'coordinates out of range');
      }
      const { audience, targetIds } = await this.validateHazardRefs(repos, companyId, site, input);
      const existing = await repos.hazards.findByIdempotencyKey?.(
        companyId,
        actor.actorId,
        input.idempotencyKey,
      );
      if (existing !== undefined && existing !== null) {
        return this.withHazardUrls(existing);
      }
      const hazard = await repos.hazards.create({
        companyId,
        projectId: site.projectId,
        siteId: site.id,
        title: input.title.trim(),
        description: input.description.trim(),
        ...(input.location !== undefined ? { location: input.location.trim() } : {}),
        ...(input.category !== undefined ? { category: input.category.trim() } : {}),
        severity: input.severity ?? 'MEDIUM',
        reportedByPrincipalId: actor.actorId,
        ...(employeeId !== null ? { reportedByEmployeeId: employeeId } : {}),
        documentIds: input.documentIds ?? [],
        idempotencyKey: input.idempotencyKey,
        audienceMode: audience.mode,
        ...(audience.mode === 'DEPARTMENT' && audience.departmentId !== undefined
          ? { audienceDepartmentId: audience.departmentId }
          : {}),
        ...(input.reportingDepartmentId !== undefined
          ? { reportingDepartmentId: input.reportingDepartmentId }
          : {}),
        ...(input.floor !== undefined ? { floor: input.floor.trim() } : {}),
        ...(input.zone !== undefined ? { zone: input.zone.trim() } : {}),
        ...(input.gpsLat !== undefined ? { gpsLat: input.gpsLat } : {}),
        ...(input.gpsLng !== undefined ? { gpsLng: input.gpsLng } : {}),
        ...(input.observedAt !== undefined ? { observedAt: input.observedAt } : {}),
        ...(input.observedTimezone !== undefined
          ? { observedTimezone: input.observedTimezone.trim() }
          : {}),
        ...(input.immediateAction !== undefined
          ? { immediateAction: input.immediateAction.trim() }
          : {}),
        ...(input.linkedEmployeeId !== undefined
          ? { linkedEmployeeId: input.linkedEmployeeId }
          : {}),
        ...(input.linkedLabourId !== undefined ? { linkedLabourId: input.linkedLabourId } : {}),
        ...(input.linkedContractorId !== undefined
          ? { linkedContractorId: input.linkedContractorId }
          : {}),
        ...(input.linkedEquipment !== undefined
          ? { linkedEquipment: input.linkedEquipment.trim() }
          : {}),
        ...(input.workActivity !== undefined ? { workActivity: input.workActivity.trim() } : {}),
        ...(input.incidentId !== undefined ? { incidentId: input.incidentId } : {}),
      });
      if (audience.mode === 'EMPLOYEES') {
        await repos.hazardTargets.replaceForHazard(companyId, hazard.id, targetIds);
      }
      await this.recordHazardEvent(repos, actor, companyId, hazard.id, 'REPORTED', {
        audienceMode: audience.mode,
        severity: hazard.severity,
        documentIds: hazard.documentIds,
      });
      await repos.audit.record(
        auditEntry(actor, {
          action: 'SAFETY_HAZARD_REPORTED',
          entityType: 'SAFETY_HAZARD',
          entityId: hazard.id,
          companyId,
          statusAfter: hazard.status,
        }),
      );
      await this.emitHazardNotification(
        repos,
        actor,
        companyId,
        hazard,
        hazard,
        EVT_SAFETY_HAZARD_SUBMITTED,
        audience.mode === 'EMPLOYEES'
          ? {
              audience: true,
              reviewers: false,
              leadership: false,
              emailTo: ['audience'],
              emailReason: 'reported',
            }
          : {
              audience: true,
              reviewers: true,
              leadership: true,
              emailTo: ['reviewers'],
              emailReason: 'reported',
            },
      );
      const refreshed =
        audience.mode === 'EMPLOYEES'
          ? await repos.hazards.findById(companyId, hazard.id)
          : null;
      const resultHazard =
        refreshed !== null &&
        refreshed.id === hazard.id &&
        refreshed.audienceMode === hazard.audienceMode
          ? refreshed
          : {
              ...hazard,
              audienceEmployeeIds: audience.mode === 'EMPLOYEES' ? targetIds : [],
            };
      return this.withHazardUrls(resultHazard);
    });
  }

  async patchHazard(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: {
      title?: string;
      description?: string;
      location?: string;
      category?: string;
      severity?: SafetySeverity;
      documentIds?: string[];
      reportingDepartmentId?: string;
      floor?: string;
      zone?: string;
      gpsLat?: number;
      gpsLng?: number;
      observedAt?: Date;
      observedTimezone?: string;
      immediateAction?: string;
      audience?: HazardAudienceSpec;
      linkedEmployeeId?: string;
      linkedLabourId?: string;
      linkedContractorId?: string;
      linkedEquipment?: string;
      workActivity?: string;
      incidentId?: string;
      expectedVersion: number;
    },
  ): Promise<SafetyHazard> {
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.assertAnyOperation(repos, actor, companyId, [
        OP_SAFETY_HAZARD_REPORT,
        OP_SAFETY_HAZARD_REVIEW,
      ]);
      const existing = await repos.hazards.findById(companyId, id);
      if (existing === null) throw new SafetyEntityNotFoundError('Hazard');
      await this.assertHazardVisible(repos, actor, companyId, existing, employeeId, isOwner);
      // Editable while still pre-review (legacy OPEN = submitted/unreviewed);
      // a non-reviewer may only edit their own report.
      if (existing.status !== 'OPEN') {
        throw new SafetyTransitionError('SafetyHazard', existing.status, 'EDIT');
      }
      const vis = await this.hazardVisibility(repos, actor, companyId, employeeId, isOwner);
      if (!vis.privileged && existing.reportedByPrincipalId !== actor.actorId) {
        throw new ForbiddenError('ACCESS_DENIED', 'only the reporter may edit this hazard');
      }
      if ((input.gpsLat === undefined) !== (input.gpsLng === undefined)) {
        throw new SafetyValidationError(
          'location',
          'latitude and longitude must be provided together',
        );
      }
      const site = { id: existing.siteId, projectId: existing.projectId };
      const { audience, targetIds } = await this.validateHazardRefs(repos, companyId, site, input);
      const data: Record<string, unknown> = {};
      if (input.title !== undefined) data.title = input.title.trim();
      if (input.description !== undefined) data.description = input.description.trim();
      if (input.location !== undefined) data.location = input.location.trim();
      if (input.category !== undefined) data.category = input.category.trim();
      if (input.severity !== undefined) data.severity = input.severity;
      if (input.documentIds !== undefined) data.documentIds = input.documentIds;
      if (input.reportingDepartmentId !== undefined)
        data.reportingDepartmentId = input.reportingDepartmentId;
      if (input.floor !== undefined) data.floor = input.floor.trim();
      if (input.zone !== undefined) data.zone = input.zone.trim();
      if (input.gpsLat !== undefined) data.gpsLat = input.gpsLat;
      if (input.gpsLng !== undefined) data.gpsLng = input.gpsLng;
      if (input.observedAt !== undefined) data.observedAt = input.observedAt;
      if (input.observedTimezone !== undefined)
        data.observedTimezone = input.observedTimezone.trim();
      if (input.immediateAction !== undefined) data.immediateAction = input.immediateAction.trim();
      if (input.linkedEmployeeId !== undefined) data.linkedEmployeeId = input.linkedEmployeeId;
      if (input.linkedLabourId !== undefined) data.linkedLabourId = input.linkedLabourId;
      if (input.linkedContractorId !== undefined)
        data.linkedContractorId = input.linkedContractorId;
      if (input.linkedEquipment !== undefined) data.linkedEquipment = input.linkedEquipment.trim();
      if (input.workActivity !== undefined) data.workActivity = input.workActivity.trim();
      if (input.incidentId !== undefined) data.incidentId = input.incidentId;
      if (input.audience !== undefined) {
        data.audienceMode = audience.mode;
        data.audienceDepartmentId =
          audience.mode === 'DEPARTMENT' ? (audience.departmentId ?? null) : null;
      }
      if (Object.keys(data).length === 0) return existing;
      const updated = await repos.hazards.updateIfVersion(
        companyId,
        id,
        input.expectedVersion,
        data,
      );
      if (updated === null) throw new SafetyConflictError();
      if (input.audience !== undefined) {
        await repos.hazardTargets.replaceForHazard(
          companyId,
          id,
          audience.mode === 'EMPLOYEES' ? targetIds : [],
        );
      }
      await this.recordHazardEvent(repos, actor, companyId, id, 'UPDATED', {
        fields: Object.keys(data),
      });
      await repos.audit.record(
        auditEntry(actor, {
          action: 'SAFETY_HAZARD_UPDATED',
          entityType: 'SAFETY_HAZARD',
          entityId: id,
          companyId,
          statusBefore: existing.status,
          statusAfter: updated.status,
          metadata: { fields: Object.keys(data) },
        }),
      );
      const refreshed =
        input.audience !== undefined ? await repos.hazards.findById(companyId, id) : null;
      const resultUpdated =
        refreshed !== null &&
        refreshed.id === updated.id &&
        refreshed.audienceMode === updated.audienceMode
          ? refreshed
          : {
              ...updated,
              ...(input.audience !== undefined
                ? { audienceEmployeeIds: audience.mode === 'EMPLOYEES' ? targetIds : [] }
                : {}),
            };
      await this.emitHazardNotification(
        repos,
        actor,
        companyId,
        resultUpdated,
        resultUpdated,
        EVT_SAFETY_HAZARD_UPDATED,
        {
          audience: true,
          reviewers: true,
          leadership: true,
          reporter: true,
          assigner: true,
          ...(resultUpdated.assignedToEmployeeId !== null
            ? { assigneeEmployeeIds: [resultUpdated.assignedToEmployeeId] }
            : {}),
        },
      );
      return this.withHazardUrls(resultUpdated);
    });
  }

  async listHazards(
    actor: ActorContext,
    companyId: string,
    filter: SafetyListFilter,
  ): Promise<SafetyPage<SafetyHazard>> {
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.resolveReadActor(repos, actor, companyId);
      const boundary = await this.getActorBoundary(repos, actor, companyId, employeeId, isOwner);
      if (
        !boundary.unrestricted &&
        boundary.projectIds.length === 0 &&
        boundary.siteIds.length === 0
      ) {
        return { items: [], nextCursor: null };
      }
      const vis = await this.hazardVisibility(repos, actor, companyId, employeeId, isOwner);
      const page = await repos.hazards.list(companyId, {
        ...filter,
        ...(boundary.unrestricted
          ? {}
          : { allowedProjectIds: boundary.projectIds, allowedSiteIds: boundary.siteIds }),
        privilegedReader: isOwner || vis.privileged,
        visibleForPrincipalId: actor.actorId,
        visibleForEmployeeId: employeeId,
        visibleAudienceDeptIds: vis.audienceDeptIds,
      });
      return {
        ...page,
        items: page.items.map((h) => this.withHazardUrls(h)),
      };
    });
  }

  async getHazard(actor: ActorContext, companyId: string, id: string): Promise<SafetyHazard> {
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.resolveReadActor(repos, actor, companyId);
      const hazard = await repos.hazards.findById(companyId, id);
      if (hazard === null) throw new SafetyEntityNotFoundError('Hazard');
      await this.assertHazardVisible(repos, actor, companyId, hazard, employeeId, isOwner);
      return this.withHazardUrls(hazard);
    });
  }

  async listHazardEvents(
    actor: ActorContext,
    companyId: string,
    id: string,
  ): Promise<EnrichedHazardEvent[]> {
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.resolveReadActor(repos, actor, companyId);
      const hazard = await repos.hazards.findById(companyId, id);
      if (hazard === null) throw new SafetyEntityNotFoundError('Hazard');
      await this.assertHazardVisible(repos, actor, companyId, hazard, employeeId, isOwner);
      return repos.hazardEvents.list(companyId, id);
    });
  }

  async listAllHazardLifecycle(
    actor: ActorContext,
    companyId: string,
    filter: HazardLifecycleFilter,
  ): Promise<SafetyPage<EnrichedHazardEvent>> {
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.resolveReadActor(repos, actor, companyId);
      const boundary = await this.getActorBoundary(repos, actor, companyId, employeeId, isOwner);
      if (
        !boundary.unrestricted &&
        boundary.projectIds.length === 0 &&
        boundary.siteIds.length === 0
      ) {
        return { items: [], nextCursor: null };
      }
      const vis = await this.hazardVisibility(repos, actor, companyId, employeeId, isOwner);
      if (repos.hazardEvents.listAll === undefined) {
        return { items: [], nextCursor: null };
      }
      return repos.hazardEvents.listAll(companyId, {
        ...filter,
        ...(boundary.unrestricted
          ? {}
          : { allowedProjectIds: boundary.projectIds, allowedSiteIds: boundary.siteIds }),
        privilegedReader: isOwner || vis.privileged,
        visibleForPrincipalId: actor.actorId,
        visibleForEmployeeId: employeeId,
        visibleAudienceDeptIds: vis.audienceDeptIds,
      });
    });
  }

  async getHazardLifecycle(
    actor: ActorContext,
    companyId: string,
    id: string,
  ): Promise<HazardLifecycleDetail> {
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.resolveReadActor(repos, actor, companyId);
      const hazard = await repos.hazards.findById(companyId, id);
      if (hazard === null) throw new SafetyEntityNotFoundError('Hazard');
      await this.assertHazardVisible(repos, actor, companyId, hazard, employeeId, isOwner);
      const [events, allowedActions] = await Promise.all([
        repos.hazardEvents.list(companyId, id),
        this.computeAllowedHazardActions(repos, actor, companyId, hazard, employeeId, isOwner),
      ]);
      return {
        hazard: this.withHazardUrls(hazard),
        allowedActions,
        events,
      };
    });
  }

  private async computeAllowedHazardActions(
    repos: SafetyRepos,
    actor: ActorContext,
    companyId: string,
    hazard: SafetyHazard,
    employeeId: string | null,
    isOwner: boolean,
  ): Promise<HazardLifecycleAction[]> {
    const actions: HazardLifecycleAction[] = [];
    const [ops, isLeadership] = await Promise.all([
      employeeId !== null ? this.resolveOperations(companyId, employeeId) : Promise.resolve([]),
      isOwner
        ? Promise.resolve(true)
        : repos.access.hasRoleAssignment(companyId, actor.actorId, LEADERSHIP_KEYS, new Date()),
    ]);
    const hasOp = (key: string) => isOwner || ops.includes(key);
    const canAssign = isOwner || isLeadership || ops.includes(OP_SAFETY_HAZARD_REVIEW);
    const isAssignee = employeeId !== null && hazard.assignedToEmployeeId === employeeId;

    let responderEligible = false;
    if (employeeId !== null && (isOwner || ops.includes(OP_SAFETY_HAZARD_RESPOND))) {
      const bound = await repos.employees.filterSiteBoundIds(companyId, hazard.siteId, [employeeId]);
      if (bound.has(employeeId)) {
        if (hazard.audienceMode === 'DEPARTMENT' && hazard.audienceDepartmentId !== null) {
          const deptIds = await repos.departments.listMemberDepartmentIds(companyId, employeeId);
          responderEligible = deptIds.includes(hazard.audienceDepartmentId);
        } else if (hazard.audienceMode === 'EMPLOYEES') {
          const targets = await repos.hazardTargets.employeeIsTarget(companyId, employeeId, [
            hazard.id,
          ]);
          responderEligible = targets.has(hazard.id);
        } else {
          responderEligible = true;
        }
      }
    }

    if (
      hazard.status === 'OPEN' &&
      (hazard.reportedByPrincipalId === actor.actorId || hasOp(OP_SAFETY_HAZARD_REVIEW))
    ) {
      actions.push('EDIT');
    }
    if (hazard.status === 'OPEN' && hazard.assignedToEmployeeId === null && responderEligible) {
      actions.push('ACCEPT');
    }
    if (
      ['OPEN', 'ACCEPTED', 'IN_PROGRESS', 'RETURNED'].includes(hazard.status) &&
      canAssign
    ) {
      actions.push('ASSIGN');
    }
    if (
      ['ACCEPTED', 'IN_PROGRESS', 'RETURNED'].includes(hazard.status) &&
      isAssignee &&
      hasOp(OP_SAFETY_HAZARD_RESPOND)
    ) {
      actions.push('PROGRESS');
    }
    if (
      hazard.status === 'IN_PROGRESS' &&
      isAssignee &&
      hasOp(OP_SAFETY_HAZARD_RESPOND)
    ) {
      actions.push('SUBMIT_RESOLUTION');
    }
    if (
      hazard.status === 'RESOLUTION_SUBMITTED' &&
      hasOp(OP_SAFETY_HAZARD_REVIEW) &&
      (isOwner || hazard.resolutionSubmittedByPrincipalId !== actor.actorId)
    ) {
      actions.push('VERIFY_RETURN');
      if (hasOp(OP_SAFETY_HAZARD_CLOSE)) {
        actions.push('VERIFY_CLOSE');
      }
    }
    if (hazard.status === 'CLOSED' && hasOp(OP_SAFETY_HAZARD_REOPEN)) {
      actions.push('REOPEN');
    }
    return actions;
  }

  /** Evidence download — gated by hazard visibility, then delegated to the
   *  document service for the raw stream (no storage URLs are ever emitted). */
  async getHazardDocument(actor: ActorContext, companyId: string, id: string, documentId: string) {
    if (this.documentService === undefined) {
      throw new SafetyValidationError('documents', 'document service unavailable');
    }
    await this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.resolveReadActor(repos, actor, companyId);
      const h = await repos.hazards.findById(companyId, id);
      // Report evidence + resolution evidence are both served through the
      // same visibility-gated route.
      if (!h?.documentIds.includes(documentId) && !h?.resolutionDocumentIds.includes(documentId)) {
        throw new SafetyEntityNotFoundError('Hazard');
      }
      await this.assertHazardVisible(repos, actor, companyId, h, employeeId, isOwner);
      await repos.audit.record(
        auditEntry(actor, {
          action: 'DOCUMENT_DOWNLOADED',
          entityType: 'DOCUMENT',
          entityId: documentId,
          companyId,
        }),
      );
      return h;
    });
    return this.documentService.getRawStream(companyId, documentId);
  }

  // --------------------------------------------------- Lifecycle (Slice 2)
  /** Guarded transition with precise error semantics: stale version → 409
   *  conflict, wrong state → 409 invalid-transition, gone → 404. */
  private async transitionOrThrow(
    repos: SafetyRepos,
    companyId: string,
    id: string,
    expectedVersion: number,
    from: readonly SafetyHazardStatus[],
    to: SafetyHazardStatus,
    data: Record<string, unknown>,
    extraWhere?: Record<string, unknown>,
  ): Promise<SafetyHazard> {
    const updated = await repos.hazards.transitionIfVersion(
      companyId,
      id,
      expectedVersion,
      from,
      data,
      extraWhere,
    );
    if (updated !== null) return updated;
    const current = await repos.hazards.findById(companyId, id);
    if (current === null) throw new SafetyEntityNotFoundError('Hazard');
    if (current.version !== expectedVersion) throw new SafetyConflictError();
    if (!from.includes(current.status)) {
      throw new SafetyTransitionError('SafetyHazard', current.status, to);
    }
    // Version + status still match, but the write lost the guard — a racing
    // transition (e.g. a competing claim) landed between read and update.
    throw new SafetyConflictError('Concurrent modification — retry the operation');
  }

  /** Responder gate: an ACTIVE employee with a CURRENT binding to the hazard's
   *  site — project-level scope alone never qualifies a responder, and a stored
   *  assignee id never survives a transfer (checked live every call). */
  private async assertResponderEligible(
    repos: SafetyRepos,
    actor: ActorContext,
    companyId: string,
    hazard: SafetyHazard,
    employeeId: string | null,
  ): Promise<void> {
    if (employeeId === null) {
      throw new ForbiddenError('ACCESS_DENIED', 'only a site-bound employee may respond');
    }
    const boundary = await this.getActorBoundary(repos, actor, companyId, employeeId, false);
    if (!boundary.siteIds.includes(hazard.siteId)) {
      throw new ForbiddenError('ACCESS_DENIED', 'responder must be bound to the hazard site');
    }
  }

  async acceptHazard(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: { expectedVersion: number },
  ): Promise<SafetyHazard> {
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.assertAnyOperation(repos, actor, companyId, [
        OP_SAFETY_HAZARD_RESPOND,
      ]);
      const hazard = await repos.hazards.findById(companyId, id);
      if (hazard === null) throw new SafetyEntityNotFoundError('Hazard');
      // Claim requires audience eligibility — an EMPLOYEES-mode hazard can only
      // be claimed by a pinned target; DEPARTMENT mode by a current member.
      await this.assertHazardVisible(repos, actor, companyId, hazard, employeeId, isOwner);
      await this.assertResponderEligible(repos, actor, companyId, hazard, employeeId);
      const claimed = await this.transitionOrThrow(
        repos,
        companyId,
        id,
        input.expectedVersion,
        ['OPEN'],
        'ACCEPTED',
        {
          status: 'ACCEPTED',
          assignedToEmployeeId: employeeId,
          assignedByPrincipalId: actor.actorId,
          assignedAt: new Date(),
        },
        // Concurrency guard: exactly one claim wins the unassigned OPEN row.
        { assignedToEmployeeId: null },
      );
      await this.recordHazardEvent(repos, actor, companyId, id, 'ACCEPTED', {
        assigneeEmployeeId: employeeId,
        via: 'CLAIM',
      });
      await repos.audit.record(
        auditEntry(actor, {
          action: 'SAFETY_HAZARD_ACCEPTED',
          entityType: 'SAFETY_HAZARD',
          entityId: id,
          companyId,
          statusBefore: 'OPEN',
          statusAfter: 'ACCEPTED',
        }),
      );
      await this.emitHazardNotification(
        repos,
        actor,
        companyId,
        hazard,
        claimed,
        EVT_SAFETY_HAZARD_ACCEPTED,
        { reviewers: true, leadership: true, reporter: true },
      );
      return this.withHazardUrls(claimed);
    });
  }

  async assignHazard(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: { employeeId: string; expectedVersion: number },
  ): Promise<SafetyHazard> {
    return this.uow.run(async (repos) => {
      const { employeeId: actorEmployeeId, isOwner } = await this.resolveReadActor(
        repos,
        actor,
        companyId,
      );
      const hazard = await repos.hazards.findById(companyId, id);
      if (hazard === null) throw new SafetyEntityNotFoundError('Hazard');
      await this.assertRecordScope(repos, actor, companyId, hazard, actorEmployeeId, isOwner);
      if (!isOwner) {
        // Assign authority: PI/PD leadership within scope, or a REVIEW op holder.
        const [isLeadership, ops] = await Promise.all([
          repos.access.hasRoleAssignment(companyId, actor.actorId, LEADERSHIP_KEYS, new Date()),
          actorEmployeeId !== null
            ? this.resolveOperations(companyId, actorEmployeeId)
            : Promise.resolve([] as string[]),
        ]);
        if (!isLeadership && !ops.includes(OP_SAFETY_HAZARD_REVIEW)) {
          throw new ForbiddenError(
            'OPERATION_NOT_ASSIGNED',
            'Required operation (SAFETY_HAZARD_REVIEW) is not assigned to the actor',
          );
        }
      }
      // Assignee: ACTIVE + site-bound + holds RESPOND + audience-eligible.
      const bound = await repos.employees.filterSiteBoundIds(companyId, hazard.siteId, [
        input.employeeId,
      ]);
      if (!bound.has(input.employeeId)) {
        throw new SafetyValidationError(
          'employeeId',
          'must be an ACTIVE employee bound to this site',
        );
      }
      const assigneeOps = await this.resolveOperations(companyId, input.employeeId);
      if (!assigneeOps.includes(OP_SAFETY_HAZARD_RESPOND)) {
        throw new SafetyValidationError(
          'employeeId',
          'assignee does not hold the SAFETY_HAZARD_RESPOND operation',
        );
      }
      if (
        hazard.audienceMode === 'DEPARTMENT' &&
        hazard.audienceDepartmentId !== null &&
        !(await repos.departments.listMemberDepartmentIds(companyId, input.employeeId)).includes(
          hazard.audienceDepartmentId,
        )
      ) {
        throw new SafetyValidationError(
          'employeeId',
          'assignee must be a current member of the audience department',
        );
      }
      if (
        hazard.audienceMode === 'EMPLOYEES' &&
        !(await repos.hazardTargets.employeeIsTarget(companyId, input.employeeId, [id])).has(id)
      ) {
        throw new SafetyValidationError(
          'employeeId',
          'assignee must be a pinned audience target for this hazard',
        );
      }
      const updated = await this.transitionOrThrow(
        repos,
        companyId,
        id,
        input.expectedVersion,
        ['OPEN', 'ACCEPTED', 'IN_PROGRESS', 'RETURNED'],
        'ACCEPTED',
        {
          status: 'ACCEPTED',
          assignedToEmployeeId: input.employeeId,
          assignedByPrincipalId: actor.actorId,
          assignedAt: new Date(),
        },
      );
      await this.recordHazardEvent(repos, actor, companyId, id, 'ASSIGNED', {
        assigneeEmployeeId: input.employeeId,
      });
      await repos.audit.record(
        auditEntry(actor, {
          action: 'SAFETY_HAZARD_ASSIGNED',
          entityType: 'SAFETY_HAZARD',
          entityId: id,
          companyId,
          statusBefore: hazard.status,
          statusAfter: 'ACCEPTED',
        }),
      );
      await this.emitHazardNotification(
        repos,
        actor,
        companyId,
        hazard,
        updated,
        EVT_SAFETY_HAZARD_ASSIGNED,
        {
          reviewers: true,
          leadership: true,
          reporter: true,
          assigneeEmployeeIds: [input.employeeId],
          emailTo: ['assignees'],
          emailReason: 'assigned',
        },
      );
      return this.withHazardUrls(updated);
    });
  }

  async progressHazard(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: { note?: string; expectedVersion: number },
  ): Promise<SafetyHazard> {
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.assertAnyOperation(repos, actor, companyId, [
        OP_SAFETY_HAZARD_RESPOND,
      ]);
      const hazard = await repos.hazards.findById(companyId, id);
      if (hazard === null) throw new SafetyEntityNotFoundError('Hazard');
      await this.assertHazardVisible(repos, actor, companyId, hazard, employeeId, isOwner);
      await this.assertResponderEligible(repos, actor, companyId, hazard, employeeId);
      if (hazard.assignedToEmployeeId !== employeeId) {
        throw new ForbiddenError('ACCESS_DENIED', 'only the active assignee may record progress');
      }
      const updated = await this.transitionOrThrow(
        repos,
        companyId,
        id,
        input.expectedVersion,
        ['ACCEPTED', 'IN_PROGRESS', 'RETURNED'],
        'IN_PROGRESS',
        { status: 'IN_PROGRESS' },
      );
      await this.recordHazardEvent(repos, actor, companyId, id, 'PROGRESS', {
        ...(input.note !== undefined ? { note: input.note.trim() } : {}),
      });
      await repos.audit.record(
        auditEntry(actor, {
          action: 'SAFETY_HAZARD_PROGRESS',
          entityType: 'SAFETY_HAZARD',
          entityId: id,
          companyId,
          statusBefore: hazard.status,
          statusAfter: 'IN_PROGRESS',
        }),
      );
      if (hazard.status !== 'IN_PROGRESS') {
        // Work (re)started — useful signal; note-only progress stays quiet.
        await this.emitHazardNotification(
          repos,
          actor,
          companyId,
          hazard,
          updated,
          EVT_SAFETY_HAZARD_PROGRESS,
          { reviewers: true, leadership: true, reporter: true, assigner: true },
        );
      }
      return this.withHazardUrls(updated);
    });
  }

  async submitResolution(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: { notes: string; documentIds?: string[]; expectedVersion: number },
  ): Promise<SafetyHazard> {
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.assertAnyOperation(repos, actor, companyId, [
        OP_SAFETY_HAZARD_RESPOND,
      ]);
      const hazard = await repos.hazards.findById(companyId, id);
      if (hazard === null) throw new SafetyEntityNotFoundError('Hazard');
      await this.assertHazardVisible(repos, actor, companyId, hazard, employeeId, isOwner);
      await this.assertResponderEligible(repos, actor, companyId, hazard, employeeId);
      if (hazard.assignedToEmployeeId !== employeeId) {
        throw new ForbiddenError(
          'ACCESS_DENIED',
          'only the active assignee may submit a resolution',
        );
      }
      const notes = input.notes.trim();
      if (notes.length === 0) {
        throw new SafetyValidationError('notes', 'resolution notes are required');
      }
      const documentIds = input.documentIds ?? [];
      if (documentIds.length > 0) {
        const usable = await repos.documents.filterUsable(
          companyId,
          hazard.siteId,
          hazard.projectId,
          documentIds,
        );
        if (documentIds.some((d) => !usable.has(d))) {
          throw new SafetyValidationError(
            'documentIds',
            'every document must exist, be AVAILABLE, and cover this site scope',
          );
        }
      }
      const updated = await this.transitionOrThrow(
        repos,
        companyId,
        id,
        input.expectedVersion,
        ['IN_PROGRESS'],
        'RESOLUTION_SUBMITTED',
        {
          status: 'RESOLUTION_SUBMITTED',
          resolutionNotes: notes,
          resolutionDocumentIds: documentIds,
          resolutionSubmittedByPrincipalId: actor.actorId,
          resolutionSubmittedAt: new Date(),
          returnReason: null,
        },
      );
      await this.recordHazardEvent(repos, actor, companyId, id, 'RESOLUTION_SUBMITTED', {
        documentIds,
      });
      await repos.audit.record(
        auditEntry(actor, {
          action: 'SAFETY_HAZARD_RESOLUTION_SUBMITTED',
          entityType: 'SAFETY_HAZARD',
          entityId: id,
          companyId,
          statusBefore: 'IN_PROGRESS',
          statusAfter: 'RESOLUTION_SUBMITTED',
        }),
      );
      await this.emitHazardNotification(
        repos,
        actor,
        companyId,
        hazard,
        updated,
        EVT_SAFETY_HAZARD_RESOLUTION_SUBMITTED,
        {
          reviewers: true,
          leadership: true,
          reporter: true,
          assigner: true,
          emailTo: ['reviewers', 'assigner'],
          emailReason: 'awaiting verification',
        },
      );
      return this.withHazardUrls(updated);
    });
  }

  async verifyHazardResolution(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: {
      decision: 'CLOSE' | 'RETURN';
      reason?: string;
      notes?: string;
      expectedVersion: number;
    },
  ): Promise<SafetyHazard> {
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.assertAnyOperation(repos, actor, companyId, [
        OP_SAFETY_HAZARD_REVIEW,
      ]);
      const hazard = await repos.hazards.findById(companyId, id);
      if (hazard === null) throw new SafetyEntityNotFoundError('Hazard');
      await this.assertRecordScope(repos, actor, companyId, hazard, employeeId, isOwner);
      if (input.decision === 'CLOSE' && !isOwner) {
        const ops = employeeId !== null ? await this.resolveOperations(companyId, employeeId) : [];
        if (!ops.includes(OP_SAFETY_HAZARD_CLOSE)) {
          throw new ForbiddenError(
            'OPERATION_NOT_ASSIGNED',
            'Required operation (SAFETY_HAZARD_CLOSE) is not assigned to the actor',
          );
        }
      }
      let hazardSelfGrant: import('../policy/self-approval-service.js').SelfApprovalGrant | null = null;
      // Separation of duties: the resolution submitter can never verify their
      // own submission. Unrestricted roles (owner) are the only override.
      if (!isOwner && hazard.resolutionSubmittedByPrincipalId === actor.actorId) {
        const err = new ForbiddenError(
          'ACCESS_DENIED',
          'the resolution submitter cannot verify their own submission',
        );
        if (this.selfApproval === undefined) throw err;
        hazardSelfGrant = await this.selfApproval.enforceSelfApproval(
          null,
          actor,
          companyId,
          'SAFETY_SIGNOFF',
          { siteId: hazard.siteId, projectId: null },
          err,
        );
      }
      if (input.decision === 'RETURN') {
        const reason = (input.reason ?? '').trim();
        if (reason.length === 0) {
          throw new SafetyValidationError('reason', 'required when returning a resolution');
        }
        const updated = await this.transitionOrThrow(
          repos,
          companyId,
          id,
          input.expectedVersion,
          ['RESOLUTION_SUBMITTED'],
          'RETURNED',
          {
            status: 'RETURNED',
            returnReason: reason,
            returnCount: { increment: 1 },
          },
        );
        await this.recordHazardEvent(repos, actor, companyId, id, 'RETURNED', { reason });
        await repos.audit.record(
          auditEntry(actor, {
            action: 'SAFETY_HAZARD_RETURNED',
            entityType: 'SAFETY_HAZARD',
            entityId: id,
            companyId,
            statusBefore: 'RESOLUTION_SUBMITTED',
            statusAfter: 'RETURNED',
            metadata: { reason },
          }),
        );
        await this.emitHazardNotification(
          repos,
          actor,
          companyId,
          hazard,
          updated,
          EVT_SAFETY_HAZARD_RETURNED,
          {
            reviewers: true,
            leadership: true,
            reporter: true,
            assigner: true,
            assigneeEmployeeIds:
              hazard.assignedToEmployeeId !== null ? [hazard.assignedToEmployeeId] : [],
            emailTo: ['assignees'],
            emailReason: 'returned for more work',
          },
        );
        return this.withHazardUrls(updated);
      }
      const updated = await this.transitionOrThrow(
        repos,
        companyId,
        id,
        input.expectedVersion,
        ['RESOLUTION_SUBMITTED'],
        'CLOSED',
        {
          status: 'CLOSED',
          closedByPrincipalId: actor.actorId,
          closedAt: new Date(),
          ...(input.notes !== undefined ? { closureNotes: input.notes.trim() } : {}),
        },
      );
      await this.recordHazardEvent(repos, actor, companyId, id, 'CLOSED', {
        via: 'VERIFICATION',
        ...(hazardSelfGrant !== null && this.selfApproval !== undefined
          ? this.selfApproval.auditEnrichment(hazardSelfGrant, hazard.resolutionSubmittedByPrincipalId)
          : {}),
      });
      await repos.audit.record(
        auditEntry(actor, {
          action: 'SAFETY_HAZARD_CLOSED',
          entityType: 'SAFETY_HAZARD',
          entityId: id,
          companyId,
          statusBefore: 'RESOLUTION_SUBMITTED',
          statusAfter: 'CLOSED',
          // Owner override: an unrestricted role closing their own submitted
          // resolution bypasses separation of duties — flag it in audit.
          ...(isOwner && hazard.resolutionSubmittedByPrincipalId === actor.actorId
            ? { metadata: { sodOverride: 'unrestricted role verified own submission' } }
            : {}),
        }),
      );
      await this.emitHazardNotification(
        repos,
        actor,
        companyId,
        hazard,
        updated,
        EVT_SAFETY_HAZARD_CLOSED,
        {
          audience: true,
          reviewers: true,
          leadership: true,
          reporter: true,
          assigner: true,
          assigneeEmployeeIds:
            hazard.assignedToEmployeeId !== null ? [hazard.assignedToEmployeeId] : [],
          emailTo: ['reporter', 'assignees'],
          emailReason: 'closed',
        },
      );
      return this.withHazardUrls(updated);
    });
  }

  async reopenHazard(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: { reason: string; expectedVersion: number },
  ): Promise<SafetyHazard> {
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.assertAnyOperation(repos, actor, companyId, [
        OP_SAFETY_HAZARD_REOPEN,
      ]);
      const hazard = await repos.hazards.findById(companyId, id);
      if (hazard === null) throw new SafetyEntityNotFoundError('Hazard');
      await this.assertRecordScope(repos, actor, companyId, hazard, employeeId, isOwner);
      const reason = input.reason.trim();
      if (reason.length === 0) {
        throw new SafetyValidationError('reason', 'required to reopen a hazard');
      }
      const priorAssignee = hazard.assignedToEmployeeId;
      const updated = await this.transitionOrThrow(
        repos,
        companyId,
        id,
        input.expectedVersion,
        ['CLOSED'],
        'OPEN',
        {
          status: 'OPEN',
          // Clear the active assignee — the hazard must be accepted again.
          assignedToEmployeeId: null,
          assignedByPrincipalId: null,
          assignedAt: null,
          reopenReason: reason,
        },
      );
      await this.recordHazardEvent(repos, actor, companyId, id, 'REOPENED', {
        reason,
        priorAssigneeEmployeeId: priorAssignee,
      });
      await repos.audit.record(
        auditEntry(actor, {
          action: 'SAFETY_HAZARD_REOPENED',
          entityType: 'SAFETY_HAZARD',
          entityId: id,
          companyId,
          statusBefore: 'CLOSED',
          statusAfter: 'OPEN',
          metadata: { reason },
        }),
      );
      await this.emitHazardNotification(
        repos,
        actor,
        companyId,
        hazard,
        updated,
        EVT_SAFETY_HAZARD_REOPENED,
        {
          audience: true,
          reviewers: true,
          leadership: true,
          reporter: true,
          assigner: true,
          assigneeEmployeeIds: priorAssignee !== null ? [priorAssignee] : [],
          emailTo: ['reporter', 'assignees'],
          emailReason: 'reopened',
        },
      );
      return this.withHazardUrls(updated);
    });
  }

  async reviewHazard(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: {
      status: Extract<SafetyHazardStatus, 'UNDER_REVIEW' | 'MITIGATED'>;
      notes?: string;
      expectedVersion: number;
    },
  ): Promise<SafetyHazard> {
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.assertAnyOperation(repos, actor, companyId, [
        OP_SAFETY_HAZARD_REVIEW,
      ]);
      const existing = await repos.hazards.findById(companyId, id);
      if (existing === null) throw new SafetyEntityNotFoundError('Hazard');
      await this.assertRecordScope(repos, actor, companyId, existing, employeeId, isOwner);
      // Legacy route — acts only on the legacy state set; new-lifecycle rows
      // must flow through the claim/resolution/verification routes.
      if (!SafetyService.LEGACY_HAZARD_STATES.includes(existing.status)) {
        throw new SafetyTransitionError('SafetyHazard', existing.status, input.status);
      }
      const updated = await repos.hazards.updateIfVersion(companyId, id, input.expectedVersion, {
        status: input.status,
        reviewedByPrincipalId: actor.actorId,
        reviewedAt: new Date(),
        ...(input.notes !== undefined ? { reviewNotes: input.notes.trim() } : {}),
      });
      if (updated === null) throw new SafetyConflictError();
      await this.recordHazardEvent(repos, actor, companyId, id, 'REVIEWED', {
        to: input.status,
      });
      await repos.audit.record(
        auditEntry(actor, {
          action: 'SAFETY_HAZARD_REVIEWED',
          entityType: 'SAFETY_HAZARD',
          entityId: id,
          companyId,
          statusBefore: existing.status,
          statusAfter: updated.status,
        }),
      );
      return this.withHazardUrls(updated);
    });
  }

  async closeHazard(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: { closureNotes?: string; expectedVersion: number },
  ): Promise<SafetyHazard> {
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.assertAnyOperation(repos, actor, companyId, [
        OP_SAFETY_HAZARD_REVIEW,
      ]);
      const existing = await repos.hazards.findById(companyId, id);
      if (existing === null) throw new SafetyEntityNotFoundError('Hazard');
      await this.assertRecordScope(repos, actor, companyId, existing, employeeId, isOwner);
      if (!SafetyService.LEGACY_HAZARD_STATES.includes(existing.status)) {
        throw new SafetyTransitionError('SafetyHazard', existing.status, 'CLOSED');
      }
      const updated = await repos.hazards.updateIfVersion(companyId, id, input.expectedVersion, {
        status: 'CLOSED',
        closedByPrincipalId: actor.actorId,
        closedAt: new Date(),
        ...(input.closureNotes !== undefined ? { closureNotes: input.closureNotes.trim() } : {}),
      });
      if (updated === null) throw new SafetyConflictError();
      await this.recordHazardEvent(repos, actor, companyId, id, 'CLOSED', {});
      await repos.audit.record(
        auditEntry(actor, {
          action: 'SAFETY_HAZARD_CLOSED',
          entityType: 'SAFETY_HAZARD',
          entityId: id,
          companyId,
          statusBefore: existing.status,
          statusAfter: 'CLOSED',
        }),
      );
      return this.withHazardUrls(updated);
    });
  }

  // --------------------------------------------------------------- Incidents
  async reportIncident(
    actor: ActorContext,
    companyId: string,
    input: {
      siteId: string;
      type?: SafetyIncidentType;
      title: string;
      description: string;
      location?: string;
      occurredAt: string;
      severity?: SafetySeverity;
      injuredCount?: number;
      immediateAction?: string;
      documentIds?: string[];
      idempotencyKey: string;
    },
  ): Promise<SafetyIncident> {
    const incidentType = input.type ?? 'INCIDENT';
    const requiredOps =
      incidentType === 'NEAR_MISS'
        ? [OP_SAFETY_NEAR_MISS_REPORT, OP_SAFETY_INCIDENT_REPORT]
        : [OP_SAFETY_INCIDENT_REPORT];
    const occurredAt = new Date(input.occurredAt);
    if (Number.isNaN(occurredAt.getTime())) {
      throw new SafetyValidationError('occurredAt', 'must be a valid ISO date-time');
    }
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.assertAnyOperation(
        repos,
        actor,
        companyId,
        requiredOps,
      );
      const site = await this.assertSiteInBoundary(
        repos,
        actor,
        companyId,
        input.siteId,
        employeeId,
        isOwner,
      );
      const incident = await repos.incidents.create({
        companyId,
        projectId: site.projectId,
        siteId: site.id,
        type: incidentType,
        title: input.title.trim(),
        description: input.description.trim(),
        ...(input.location !== undefined ? { location: input.location.trim() } : {}),
        occurredAt,
        severity: input.severity ?? 'MEDIUM',
        injuredCount: input.injuredCount ?? 0,
        reportedByPrincipalId: actor.actorId,
        ...(employeeId !== null ? { reportedByEmployeeId: employeeId } : {}),
        ...(input.immediateAction !== undefined
          ? { immediateAction: input.immediateAction.trim() }
          : {}),
        documentIds: input.documentIds ?? [],
        idempotencyKey: input.idempotencyKey,
      });
      await repos.audit.record(
        auditEntry(actor, {
          action: 'SAFETY_INCIDENT_REPORTED',
          entityType: 'SAFETY_INCIDENT',
          entityId: incident.id,
          companyId,
          statusAfter: incident.status,
        }),
      );
      return incident;
    });
  }

  async listIncidents(
    actor: ActorContext,
    companyId: string,
    filter: SafetyListFilter,
  ): Promise<SafetyPage<SafetyIncident>> {
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.assertAnyOperation(repos, actor, companyId, [
        OP_SAFETY_INCIDENT_REPORT,
        OP_SAFETY_NEAR_MISS_REPORT,
        OP_SAFETY_INCIDENT_INVESTIGATE,
        OP_SAFETY_INCIDENT_REVIEW,
        OP_SAFETY_INCIDENT_CLOSE,
        OP_SAFETY_REPORT_VIEW,
        OP_PROJECT_SAFETY_REPORT_VIEW,
      ]);
      const boundary = await this.getActorBoundary(repos, actor, companyId, employeeId, isOwner);
      if (
        !boundary.unrestricted &&
        boundary.projectIds.length === 0 &&
        boundary.siteIds.length === 0
      ) {
        return { items: [], nextCursor: null };
      }
      return repos.incidents.list(companyId, {
        ...filter,
        ...(boundary.unrestricted
          ? {}
          : { allowedProjectIds: boundary.projectIds, allowedSiteIds: boundary.siteIds }),
      });
    });
  }

  async getIncident(actor: ActorContext, companyId: string, id: string): Promise<SafetyIncident> {
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.assertAnyOperation(repos, actor, companyId, [
        OP_SAFETY_INCIDENT_REPORT,
        OP_SAFETY_NEAR_MISS_REPORT,
        OP_SAFETY_INCIDENT_INVESTIGATE,
        OP_SAFETY_INCIDENT_REVIEW,
        OP_SAFETY_INCIDENT_CLOSE,
        OP_SAFETY_REPORT_VIEW,
        OP_PROJECT_SAFETY_REPORT_VIEW,
      ]);
      const incident = await repos.incidents.findById(companyId, id);
      if (incident === null) throw new SafetyEntityNotFoundError('Incident');
      await this.assertRecordScope(repos, actor, companyId, incident, employeeId, isOwner);
      return incident;
    });
  }

  async investigateIncident(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: { rootCause: string; immediateAction?: string; expectedVersion: number },
  ): Promise<SafetyIncident> {
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.assertAnyOperation(repos, actor, companyId, [
        OP_SAFETY_INCIDENT_INVESTIGATE,
      ]);
      const existing = await repos.incidents.findById(companyId, id);
      if (existing === null) throw new SafetyEntityNotFoundError('Incident');
      await this.assertRecordScope(repos, actor, companyId, existing, employeeId, isOwner);
      if (existing.status !== 'REPORTED' && existing.status !== 'INVESTIGATING') {
        throw new SafetyTransitionError('SafetyIncident', existing.status, 'INVESTIGATING');
      }
      const updated = await repos.incidents.updateIfVersion(companyId, id, input.expectedVersion, {
        status: 'INVESTIGATING',
        investigatedByPrincipalId: actor.actorId,
        investigatedAt: new Date(),
        rootCause: input.rootCause.trim(),
        ...(input.immediateAction !== undefined
          ? { immediateAction: input.immediateAction.trim() }
          : {}),
      });
      if (updated === null) throw new SafetyConflictError();
      await repos.audit.record(
        auditEntry(actor, {
          action: 'SAFETY_INCIDENT_INVESTIGATED',
          entityType: 'SAFETY_INCIDENT',
          entityId: id,
          companyId,
          statusBefore: existing.status,
          statusAfter: 'INVESTIGATING',
        }),
      );
      return updated;
    });
  }

  async reviewIncident(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: { reviewNotes?: string; expectedVersion: number },
  ): Promise<SafetyIncident> {
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.assertAnyOperation(repos, actor, companyId, [
        OP_SAFETY_INCIDENT_REVIEW,
      ]);
      const existing = await repos.incidents.findById(companyId, id);
      if (existing === null) throw new SafetyEntityNotFoundError('Incident');
      await this.assertRecordScope(repos, actor, companyId, existing, employeeId, isOwner);
      if (existing.status !== 'REPORTED' && existing.status !== 'INVESTIGATING') {
        throw new SafetyTransitionError('SafetyIncident', existing.status, 'UNDER_REVIEW');
      }
      const updated = await repos.incidents.updateIfVersion(companyId, id, input.expectedVersion, {
        status: 'UNDER_REVIEW',
        reviewedByPrincipalId: actor.actorId,
        reviewedAt: new Date(),
        ...(input.reviewNotes !== undefined ? { reviewNotes: input.reviewNotes.trim() } : {}),
      });
      if (updated === null) throw new SafetyConflictError();
      await repos.audit.record(
        auditEntry(actor, {
          action: 'SAFETY_INCIDENT_REVIEWED',
          entityType: 'SAFETY_INCIDENT',
          entityId: id,
          companyId,
          statusBefore: existing.status,
          statusAfter: 'UNDER_REVIEW',
        }),
      );
      return updated;
    });
  }

  async closeIncident(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: { closureNotes?: string; expectedVersion: number },
  ): Promise<SafetyIncident> {
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.assertAnyOperation(repos, actor, companyId, [
        OP_SAFETY_INCIDENT_CLOSE,
      ]);
      const existing = await repos.incidents.findById(companyId, id);
      if (existing === null) throw new SafetyEntityNotFoundError('Incident');
      await this.assertRecordScope(repos, actor, companyId, existing, employeeId, isOwner);
      if (existing.status !== 'UNDER_REVIEW') {
        throw new SafetyTransitionError('SafetyIncident', existing.status, 'CLOSED');
      }
      const updated = await repos.incidents.updateIfVersion(companyId, id, input.expectedVersion, {
        status: 'CLOSED',
        closedByPrincipalId: actor.actorId,
        closedAt: new Date(),
        ...(input.closureNotes !== undefined ? { closureNotes: input.closureNotes.trim() } : {}),
      });
      if (updated === null) throw new SafetyConflictError();
      await repos.audit.record(
        auditEntry(actor, {
          action: 'SAFETY_INCIDENT_CLOSED',
          entityType: 'SAFETY_INCIDENT',
          entityId: id,
          companyId,
          statusBefore: existing.status,
          statusAfter: 'CLOSED',
        }),
      );
      return updated;
    });
  }

  // ------------------------------------------------------------- Inspections
  async createInspection(
    actor: ActorContext,
    companyId: string,
    input: {
      siteId: string;
      title: string;
      inspectionType: string;
      scheduledDate?: string;
      items: { title: string; category?: string }[];
      documentIds?: string[];
      idempotencyKey: string;
    },
  ): Promise<SafetyInspectionWithItems> {
    if (input.items.length === 0) {
      throw new SafetyValidationError('items', 'at least one checklist item is required');
    }
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.assertAnyOperation(repos, actor, companyId, [
        OP_SAFETY_INSPECTION_CREATE,
      ]);
      const site = await this.assertSiteInBoundary(
        repos,
        actor,
        companyId,
        input.siteId,
        employeeId,
        isOwner,
      );
      const created = await repos.inspections.create({
        companyId,
        projectId: site.projectId,
        siteId: site.id,
        title: input.title.trim(),
        inspectionType: input.inspectionType.trim(),
        ...(input.scheduledDate !== undefined ? { scheduledDate: input.scheduledDate } : {}),
        createdByPrincipalId: actor.actorId,
        documentIds: input.documentIds ?? [],
        idempotencyKey: input.idempotencyKey,
        items: input.items.map((item, idx) => ({
          lineNo: idx + 1,
          title: item.title.trim(),
          ...(item.category !== undefined ? { category: item.category.trim() } : {}),
        })),
      });
      await repos.audit.record(
        auditEntry(actor, {
          action: 'SAFETY_INSPECTION_CREATED',
          entityType: 'SAFETY_INSPECTION',
          entityId: created.id,
          companyId,
          statusAfter: created.status,
        }),
      );
      return created;
    });
  }

  async listInspections(
    actor: ActorContext,
    companyId: string,
    filter: SafetyListFilter,
  ): Promise<SafetyPage<SafetyInspection>> {
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.assertAnyOperation(repos, actor, companyId, [
        OP_SAFETY_INSPECTION_VIEW,
        OP_SAFETY_INSPECTION_CREATE,
        OP_SAFETY_INSPECTION_CONDUCT,
        OP_SAFETY_INSPECTION_SUBMIT,
        OP_SAFETY_INSPECTION_REVIEW,
        OP_SAFETY_INSPECTION_CLOSE,
        OP_SAFETY_REPORT_VIEW,
        OP_PROJECT_SAFETY_REPORT_VIEW,
      ]);
      const boundary = await this.getActorBoundary(repos, actor, companyId, employeeId, isOwner);
      if (
        !boundary.unrestricted &&
        boundary.projectIds.length === 0 &&
        boundary.siteIds.length === 0
      ) {
        return { items: [], nextCursor: null };
      }
      return repos.inspections.list(companyId, {
        ...filter,
        ...(boundary.unrestricted
          ? {}
          : { allowedProjectIds: boundary.projectIds, allowedSiteIds: boundary.siteIds }),
      });
    });
  }

  async getInspection(
    actor: ActorContext,
    companyId: string,
    id: string,
  ): Promise<SafetyInspectionWithItems> {
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.assertAnyOperation(repos, actor, companyId, [
        OP_SAFETY_INSPECTION_VIEW,
        OP_SAFETY_INSPECTION_CREATE,
        OP_SAFETY_INSPECTION_CONDUCT,
        OP_SAFETY_INSPECTION_SUBMIT,
        OP_SAFETY_INSPECTION_REVIEW,
        OP_SAFETY_INSPECTION_CLOSE,
        OP_SAFETY_REPORT_VIEW,
        OP_PROJECT_SAFETY_REPORT_VIEW,
      ]);
      const inspection = await repos.inspections.findById(companyId, id);
      if (inspection === null) throw new SafetyEntityNotFoundError('Inspection');
      await this.assertRecordScope(repos, actor, companyId, inspection, employeeId, isOwner);
      return inspection;
    });
  }

  async conductInspection(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: {
      items: {
        lineNo: number;
        result: SafetyInspectionItemResult;
        remarks?: string | null;
        documentId?: string | null;
      }[];
      summary?: string;
      expectedVersion: number;
    },
  ): Promise<SafetyInspectionWithItems> {
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.assertAnyOperation(repos, actor, companyId, [
        OP_SAFETY_INSPECTION_CONDUCT,
      ]);
      const existing = await repos.inspections.findById(companyId, id);
      if (existing === null) throw new SafetyEntityNotFoundError('Inspection');
      await this.assertRecordScope(repos, actor, companyId, existing, employeeId, isOwner);
      if (existing.status !== 'DRAFT' && existing.status !== 'IN_PROGRESS') {
        throw new SafetyTransitionError('SafetyInspection', existing.status, 'IN_PROGRESS');
      }
      const applicable = input.items.filter((i) => i.result !== 'NA');
      const passed = applicable.filter((i) => i.result === 'PASS').length;
      const overallScore =
        applicable.length > 0 ? Math.round((passed / applicable.length) * 100) : null;

      const updated = await repos.inspections.replaceItemsAndUpdate(
        companyId,
        id,
        input.expectedVersion,
        input.items,
        {
          status: 'IN_PROGRESS',
          conductedByPrincipalId: actor.actorId,
          conductedAt: new Date(),
          overallScore,
          ...(input.summary !== undefined ? { summary: input.summary.trim() } : {}),
        },
      );
      if (updated === null) throw new SafetyConflictError();
      return updated;
    });
  }

  async submitInspection(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: { summary?: string; expectedVersion: number },
  ): Promise<SafetyInspectionWithItems> {
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.assertAnyOperation(repos, actor, companyId, [
        OP_SAFETY_INSPECTION_SUBMIT,
      ]);
      const existing = await repos.inspections.findById(companyId, id);
      if (existing === null) throw new SafetyEntityNotFoundError('Inspection');
      await this.assertRecordScope(repos, actor, companyId, existing, employeeId, isOwner);
      if (existing.status !== 'DRAFT' && existing.status !== 'IN_PROGRESS') {
        throw new SafetyTransitionError('SafetyInspection', existing.status, 'SUBMITTED');
      }
      const updated = await repos.inspections.updateIfVersion(
        companyId,
        id,
        input.expectedVersion,
        {
          status: 'SUBMITTED',
          conductedByPrincipalId: existing.conductedByPrincipalId ?? actor.actorId,
          conductedAt: existing.conductedAt ?? new Date(),
          ...(input.summary !== undefined ? { summary: input.summary.trim() } : {}),
        },
      );
      if (updated === null) throw new SafetyConflictError();
      await repos.audit.record(
        auditEntry(actor, {
          action: 'SAFETY_INSPECTION_SUBMITTED',
          entityType: 'SAFETY_INSPECTION',
          entityId: id,
          companyId,
          statusBefore: existing.status,
          statusAfter: 'SUBMITTED',
        }),
      );
      return updated;
    });
  }

  async reviewInspection(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: { reviewNotes?: string; expectedVersion: number },
  ): Promise<SafetyInspectionWithItems> {
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.assertAnyOperation(repos, actor, companyId, [
        OP_SAFETY_INSPECTION_REVIEW,
      ]);
      const existing = await repos.inspections.findById(companyId, id);
      if (existing === null) throw new SafetyEntityNotFoundError('Inspection');
      await this.assertRecordScope(repos, actor, companyId, existing, employeeId, isOwner);
      if (existing.status !== 'SUBMITTED') {
        throw new SafetyTransitionError('SafetyInspection', existing.status, 'REVIEWED');
      }
      const updated = await repos.inspections.updateIfVersion(
        companyId,
        id,
        input.expectedVersion,
        {
          status: 'REVIEWED',
          reviewedByPrincipalId: actor.actorId,
          reviewedAt: new Date(),
          ...(input.reviewNotes !== undefined ? { reviewNotes: input.reviewNotes.trim() } : {}),
        },
      );
      if (updated === null) throw new SafetyConflictError();
      await repos.audit.record(
        auditEntry(actor, {
          action: 'SAFETY_INSPECTION_REVIEWED',
          entityType: 'SAFETY_INSPECTION',
          entityId: id,
          companyId,
          statusBefore: existing.status,
          statusAfter: 'REVIEWED',
        }),
      );
      return updated;
    });
  }

  async closeInspection(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: { expectedVersion: number },
  ): Promise<SafetyInspectionWithItems> {
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.assertAnyOperation(repos, actor, companyId, [
        OP_SAFETY_INSPECTION_CLOSE,
      ]);
      const existing = await repos.inspections.findById(companyId, id);
      if (existing === null) throw new SafetyEntityNotFoundError('Inspection');
      await this.assertRecordScope(repos, actor, companyId, existing, employeeId, isOwner);
      if (existing.status !== 'REVIEWED') {
        throw new SafetyTransitionError('SafetyInspection', existing.status, 'CLOSED');
      }
      const updated = await repos.inspections.updateIfVersion(
        companyId,
        id,
        input.expectedVersion,
        {
          status: 'CLOSED',
          closedByPrincipalId: actor.actorId,
          closedAt: new Date(),
        },
      );
      if (updated === null) throw new SafetyConflictError();
      await repos.audit.record(
        auditEntry(actor, {
          action: 'SAFETY_INSPECTION_CLOSED',
          entityType: 'SAFETY_INSPECTION',
          entityId: id,
          companyId,
          statusBefore: existing.status,
          statusAfter: 'CLOSED',
        }),
      );
      return updated;
    });
  }

  // --------------------------------------------------- Corrective Actions (CAPA)
  async createCapa(
    actor: ActorContext,
    companyId: string,
    input: {
      siteId: string;
      hazardId?: string;
      incidentId?: string;
      inspectionId?: string;
      title: string;
      description: string;
      priority?: SafetySeverity;
      dueDate?: string;
      assignedToEmployeeId?: string;
      documentIds?: string[];
      idempotencyKey: string;
    },
  ): Promise<SafetyCorrectiveAction> {
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.assertAnyOperation(repos, actor, companyId, [
        OP_SAFETY_CAPA_CREATE,
      ]);
      const site = await this.assertSiteInBoundary(
        repos,
        actor,
        companyId,
        input.siteId,
        employeeId,
        isOwner,
      );
      if (input.assignedToEmployeeId !== undefined) {
        const exists = await repos.employees.existsActive(companyId, input.assignedToEmployeeId);
        if (!exists) throw new SafetyEntityNotFoundError('Assignee employee');
      }
      const capa = await repos.capas.create({
        companyId,
        projectId: site.projectId,
        siteId: site.id,
        ...(input.hazardId !== undefined ? { hazardId: input.hazardId } : {}),
        ...(input.incidentId !== undefined ? { incidentId: input.incidentId } : {}),
        ...(input.inspectionId !== undefined ? { inspectionId: input.inspectionId } : {}),
        title: input.title.trim(),
        description: input.description.trim(),
        priority: input.priority ?? 'MEDIUM',
        ...(input.dueDate !== undefined ? { dueDate: input.dueDate } : {}),
        createdByPrincipalId: actor.actorId,
        ...(input.assignedToEmployeeId !== undefined
          ? {
              assignedToEmployeeId: input.assignedToEmployeeId,
              assignedByPrincipalId: actor.actorId,
              assignedAt: new Date(),
            }
          : {}),
        documentIds: input.documentIds ?? [],
        idempotencyKey: input.idempotencyKey,
      });
      await repos.audit.record(
        auditEntry(actor, {
          action: 'SAFETY_CAPA_CREATED',
          entityType: 'SAFETY_CAPA',
          entityId: capa.id,
          companyId,
          statusAfter: capa.status,
        }),
      );
      return capa;
    });
  }

  async listCapas(
    actor: ActorContext,
    companyId: string,
    filter: SafetyListFilter,
  ): Promise<SafetyPage<SafetyCorrectiveAction>> {
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.assertAnyOperation(repos, actor, companyId, [
        OP_SAFETY_CAPA_CREATE,
        OP_SAFETY_CAPA_ASSIGN,
        OP_SAFETY_CAPA_UPDATE,
        OP_SAFETY_CAPA_VERIFY,
        OP_SAFETY_CAPA_CLOSE,
        OP_SAFETY_CAPA_ESCALATE,
        OP_SAFETY_REPORT_VIEW,
        OP_PROJECT_SAFETY_REPORT_VIEW,
      ]);
      const boundary = await this.getActorBoundary(repos, actor, companyId, employeeId, isOwner);
      if (
        !boundary.unrestricted &&
        boundary.projectIds.length === 0 &&
        boundary.siteIds.length === 0
      ) {
        return { items: [], nextCursor: null };
      }
      return repos.capas.list(companyId, {
        ...filter,
        ...(boundary.unrestricted
          ? {}
          : { allowedProjectIds: boundary.projectIds, allowedSiteIds: boundary.siteIds }),
      });
    });
  }

  async assignCapa(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: { assignedToEmployeeId: string; dueDate?: string; expectedVersion: number },
  ): Promise<SafetyCorrectiveAction> {
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.assertAnyOperation(repos, actor, companyId, [
        OP_SAFETY_CAPA_ASSIGN,
      ]);
      const existing = await repos.capas.findById(companyId, id);
      if (existing === null) throw new SafetyEntityNotFoundError('Corrective action');
      await this.assertRecordScope(repos, actor, companyId, existing, employeeId, isOwner);
      if (existing.status === 'VERIFIED' || existing.status === 'CLOSED') {
        throw new SafetyTransitionError('SafetyCorrectiveAction', existing.status, 'ASSIGNED');
      }
      const exists = await repos.employees.existsActive(companyId, input.assignedToEmployeeId);
      if (!exists) throw new SafetyEntityNotFoundError('Assignee employee');
      const updated = await repos.capas.updateIfVersion(companyId, id, input.expectedVersion, {
        status: 'ASSIGNED',
        assignedToEmployeeId: input.assignedToEmployeeId,
        assignedByPrincipalId: actor.actorId,
        assignedAt: new Date(),
        ...(input.dueDate !== undefined ? { dueDate: input.dueDate } : {}),
      });
      if (updated === null) throw new SafetyConflictError();
      await repos.audit.record(
        auditEntry(actor, {
          action: 'SAFETY_CAPA_ASSIGNED',
          entityType: 'SAFETY_CAPA',
          entityId: id,
          companyId,
          statusBefore: existing.status,
          statusAfter: 'ASSIGNED',
        }),
      );
      return updated;
    });
  }

  async updateCapaProgress(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: {
      status: Extract<SafetyCapaStatus, 'IN_PROGRESS' | 'PENDING_VERIFICATION'>;
      actionTaken: string;
      documentIds?: string[];
      expectedVersion: number;
    },
  ): Promise<SafetyCorrectiveAction> {
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.assertAnyOperation(repos, actor, companyId, [
        OP_SAFETY_CAPA_UPDATE,
      ]);
      const existing = await repos.capas.findById(companyId, id);
      if (existing === null) throw new SafetyEntityNotFoundError('Corrective action');
      await this.assertRecordScope(repos, actor, companyId, existing, employeeId, isOwner);
      if (existing.status === 'VERIFIED' || existing.status === 'CLOSED') {
        throw new SafetyTransitionError('SafetyCorrectiveAction', existing.status, input.status);
      }
      const updated = await repos.capas.updateIfVersion(companyId, id, input.expectedVersion, {
        status: input.status,
        actionTaken: input.actionTaken.trim(),
        ...(input.status === 'PENDING_VERIFICATION' ? { completedAt: new Date() } : {}),
        ...(input.documentIds !== undefined ? { documentIds: input.documentIds } : {}),
      });
      if (updated === null) throw new SafetyConflictError();
      return updated;
    });
  }

  async verifyCapa(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: { verificationNotes?: string; expectedVersion: number },
  ): Promise<SafetyCorrectiveAction> {
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.assertAnyOperation(repos, actor, companyId, [
        OP_SAFETY_CAPA_VERIFY,
      ]);
      const existing = await repos.capas.findById(companyId, id);
      if (existing === null) throw new SafetyEntityNotFoundError('Corrective action');
      await this.assertRecordScope(repos, actor, companyId, existing, employeeId, isOwner);
      if (existing.status !== 'PENDING_VERIFICATION') {
        throw new SafetyTransitionError('SafetyCorrectiveAction', existing.status, 'VERIFIED');
      }
      const updated = await repos.capas.updateIfVersion(companyId, id, input.expectedVersion, {
        status: 'VERIFIED',
        verifiedByPrincipalId: actor.actorId,
        verifiedAt: new Date(),
        ...(input.verificationNotes !== undefined
          ? { verificationNotes: input.verificationNotes.trim() }
          : {}),
      });
      if (updated === null) throw new SafetyConflictError();
      await repos.audit.record(
        auditEntry(actor, {
          action: 'SAFETY_CAPA_VERIFIED',
          entityType: 'SAFETY_CAPA',
          entityId: id,
          companyId,
          statusBefore: existing.status,
          statusAfter: 'VERIFIED',
        }),
      );
      return updated;
    });
  }

  async closeCapa(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: { expectedVersion: number },
  ): Promise<SafetyCorrectiveAction> {
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.assertAnyOperation(repos, actor, companyId, [
        OP_SAFETY_CAPA_CLOSE,
      ]);
      const existing = await repos.capas.findById(companyId, id);
      if (existing === null) throw new SafetyEntityNotFoundError('Corrective action');
      await this.assertRecordScope(repos, actor, companyId, existing, employeeId, isOwner);
      if (existing.status !== 'VERIFIED') {
        throw new SafetyTransitionError('SafetyCorrectiveAction', existing.status, 'CLOSED');
      }
      const updated = await repos.capas.updateIfVersion(companyId, id, input.expectedVersion, {
        status: 'CLOSED',
        closedByPrincipalId: actor.actorId,
        closedAt: new Date(),
      });
      if (updated === null) throw new SafetyConflictError();
      await repos.audit.record(
        auditEntry(actor, {
          action: 'SAFETY_CAPA_CLOSED',
          entityType: 'SAFETY_CAPA',
          entityId: id,
          companyId,
          statusBefore: existing.status,
          statusAfter: 'CLOSED',
        }),
      );
      return updated;
    });
  }

  async escalateCapa(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: { reason: string; expectedVersion: number },
  ): Promise<SafetyCorrectiveAction> {
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.assertAnyOperation(repos, actor, companyId, [
        OP_SAFETY_CAPA_ESCALATE,
      ]);
      const existing = await repos.capas.findById(companyId, id);
      if (existing === null) throw new SafetyEntityNotFoundError('Corrective action');
      await this.assertRecordScope(repos, actor, companyId, existing, employeeId, isOwner);
      if (existing.status === 'VERIFIED' || existing.status === 'CLOSED') {
        throw new SafetyTransitionError('SafetyCorrectiveAction', existing.status, 'ESCALATED');
      }
      const updated = await repos.capas.updateIfVersion(companyId, id, input.expectedVersion, {
        status: 'ESCALATED',
        escalatedByPrincipalId: actor.actorId,
        escalatedAt: new Date(),
        escalationReason: input.reason.trim(),
      });
      if (updated === null) throw new SafetyConflictError();
      await repos.audit.record(
        auditEntry(actor, {
          action: 'SAFETY_CAPA_ESCALATED',
          entityType: 'SAFETY_CAPA',
          entityId: id,
          companyId,
          statusBefore: existing.status,
          statusAfter: 'ESCALATED',
        }),
      );
      return updated;
    });
  }
}
