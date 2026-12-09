import { ForbiddenError } from '../../common/errors/app-error.js';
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
  OP_SAFETY_CAPA_ASSIGN,
  OP_SAFETY_CAPA_CLOSE,
  OP_SAFETY_CAPA_CREATE,
  OP_SAFETY_CAPA_ESCALATE,
  OP_SAFETY_CAPA_UPDATE,
  OP_SAFETY_CAPA_VERIFY,
  OP_SAFETY_HAZARD_REPORT,
  OP_SAFETY_HAZARD_REVIEW,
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
  type SafetyCapaStatus,
  type SafetyCorrectiveAction,
  type SafetyHazard,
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
  ) {}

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
    if (
      !boundary.siteIds.includes(site.id) &&
      !boundary.projectIds.includes(site.projectId)
    ) {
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
      return hazard;
    });
  }

  async listHazards(
    actor: ActorContext,
    companyId: string,
    filter: SafetyListFilter,
  ): Promise<SafetyPage<SafetyHazard>> {
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.assertAnyOperation(repos, actor, companyId, [
        OP_SAFETY_HAZARD_REPORT,
        OP_SAFETY_HAZARD_REVIEW,
        OP_SAFETY_REPORT_VIEW,
        OP_PROJECT_SAFETY_REPORT_VIEW,
      ]);
      const boundary = await this.getActorBoundary(repos, actor, companyId, employeeId, isOwner);
      if (!boundary.unrestricted && boundary.projectIds.length === 0 && boundary.siteIds.length === 0) {
        return { items: [], nextCursor: null };
      }
      return repos.hazards.list(companyId, {
        ...filter,
        ...(boundary.unrestricted
          ? {}
          : { allowedProjectIds: boundary.projectIds, allowedSiteIds: boundary.siteIds }),
      });
    });
  }

  async getHazard(actor: ActorContext, companyId: string, id: string): Promise<SafetyHazard> {
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.assertAnyOperation(repos, actor, companyId, [
        OP_SAFETY_HAZARD_REPORT,
        OP_SAFETY_HAZARD_REVIEW,
        OP_SAFETY_REPORT_VIEW,
        OP_PROJECT_SAFETY_REPORT_VIEW,
      ]);
      const hazard = await repos.hazards.findById(companyId, id);
      if (hazard === null) throw new SafetyEntityNotFoundError('Hazard');
      await this.assertRecordScope(repos, actor, companyId, hazard, employeeId, isOwner);
      return hazard;
    });
  }

  async reviewHazard(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: { status: Extract<SafetyHazardStatus, 'UNDER_REVIEW' | 'MITIGATED'>; notes?: string; expectedVersion: number },
  ): Promise<SafetyHazard> {
    return this.uow.run(async (repos) => {
      const { employeeId, isOwner } = await this.assertAnyOperation(repos, actor, companyId, [
        OP_SAFETY_HAZARD_REVIEW,
      ]);
      const existing = await repos.hazards.findById(companyId, id);
      if (existing === null) throw new SafetyEntityNotFoundError('Hazard');
      await this.assertRecordScope(repos, actor, companyId, existing, employeeId, isOwner);
      if (existing.status === 'CLOSED') {
        throw new SafetyTransitionError('SafetyHazard', existing.status, input.status);
      }
      const updated = await repos.hazards.updateIfVersion(companyId, id, input.expectedVersion, {
        status: input.status,
        reviewedByPrincipalId: actor.actorId,
        reviewedAt: new Date(),
        ...(input.notes !== undefined ? { reviewNotes: input.notes.trim() } : {}),
      });
      if (updated === null) throw new SafetyConflictError();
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
      return updated;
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
      if (existing.status === 'CLOSED') {
        throw new SafetyTransitionError('SafetyHazard', existing.status, 'CLOSED');
      }
      const updated = await repos.hazards.updateIfVersion(companyId, id, input.expectedVersion, {
        status: 'CLOSED',
        closedByPrincipalId: actor.actorId,
        closedAt: new Date(),
        ...(input.closureNotes !== undefined ? { closureNotes: input.closureNotes.trim() } : {}),
      });
      if (updated === null) throw new SafetyConflictError();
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
      return updated;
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
      if (!boundary.unrestricted && boundary.projectIds.length === 0 && boundary.siteIds.length === 0) {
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
      if (!boundary.unrestricted && boundary.projectIds.length === 0 && boundary.siteIds.length === 0) {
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
      const updated = await repos.inspections.updateIfVersion(companyId, id, input.expectedVersion, {
        status: 'SUBMITTED',
        conductedByPrincipalId: existing.conductedByPrincipalId ?? actor.actorId,
        conductedAt: existing.conductedAt ?? new Date(),
        ...(input.summary !== undefined ? { summary: input.summary.trim() } : {}),
      });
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
      const updated = await repos.inspections.updateIfVersion(companyId, id, input.expectedVersion, {
        status: 'REVIEWED',
        reviewedByPrincipalId: actor.actorId,
        reviewedAt: new Date(),
        ...(input.reviewNotes !== undefined ? { reviewNotes: input.reviewNotes.trim() } : {}),
      });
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
      const updated = await repos.inspections.updateIfVersion(companyId, id, input.expectedVersion, {
        status: 'CLOSED',
        closedByPrincipalId: actor.actorId,
        closedAt: new Date(),
      });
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
      if (!boundary.unrestricted && boundary.projectIds.length === 0 && boundary.siteIds.length === 0) {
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
