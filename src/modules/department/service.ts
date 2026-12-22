import { randomUUID } from 'node:crypto';
import type { Department, DepartmentStatus } from '@prisma/client';
import type { ActorContext, AuditRecord } from '../organization/types.js';
import { OrgEntityNotFoundError, OrgValidationError } from '../organization/errors.js';
import { normalizeCode, normalizeName } from '../organization/validation.js';
import { assertTransition } from '../organization/lifecycle.js';
import { DEPARTMENT_TRANSITIONS } from './lifecycle.js';
import type { DepartmentRepos, DepartmentUnitOfWork } from './repository.js';
import type { CreateDepartmentInput, UpdateDepartmentInput } from './types.js';
import type { ReadableScopes, ScopeTarget } from '../access-control/service.js';
import { AccessDeniedError } from '../access-control/errors.js';
import type { DelegationFlag } from '../organization/delegation.js';

import { ForbiddenError } from '../../common/errors/app-error.js';

// Authorization boundary: services check permissions, not just routes.
// Satisfied by AccessControlService in production; faked in unit tests.
export interface Authorizer {
  assertPermission(principalId: string, permissionKey: string, target: ScopeTarget): Promise<void>;
  /**
   * Non-throwing probe — used to distinguish company-scope grants (which
   * bypass the delegation switch) from scoped grants.
   */
  hasPermission?: (
    principalId: string,
    permissionKey: string,
    target: ScopeTarget,
  ) => Promise<boolean>;
  /**
   * Company-controlled delegation switches (all default OFF). Absent probe →
   * treated as OFF (fail closed).
   */
  delegationEnabled?: (companyId: string, flag: DelegationFlag) => Promise<boolean>;
  /** Resolves all readable scopes for auto-scoped list endpoints. */
  resolveReadableScopes?: (
    principalId: string,
    permissionKey: string,
    companyId: string,
  ) => Promise<ReadableScopes | null>;
  /** Permission at ANY scope — self-service catalogue reads. */
  assertAnyScopePermission?: (
    principalId: string,
    permissionKey: string,
    companyId: string,
  ) => Promise<void>;
}

export const DEPT_CONFIGURE = 'DEPARTMENT_CONFIGURE';
export const DEPT_READ = 'DEPARTMENT_READ';

function assertDeptTransition(from: string, to: string): void {
  assertTransition('DEPARTMENT', DEPARTMENT_TRANSITIONS, from, to);
}

function auditEntry(
  actor: ActorContext,
  base: Omit<AuditRecord, 'eventKey' | 'actorId' | 'actorType' | 'correlationId'>,
): AuditRecord {
  return {
    eventKey: randomUUID(),
    actorId: actor.actorId,
    actorType: actor.actorType,
    ...(actor.correlationId !== undefined ? { correlationId: actor.correlationId } : {}),
    ...base,
  };
}

export class DepartmentService {
  constructor(
    private readonly uow: DepartmentUnitOfWork,
    private readonly authorizer: Authorizer,
    private readonly operationEnforcer?: import('../operation/machinery-map.js').DepartmentOperationEnforcer,
    private readonly operationBatchEvaluator?: import('../operation/machinery-map.js').DepartmentOperationBatchEvaluator,
  ) {}

  /** Machinery read-operation enforcement: the single-department assert
   *  no-ops for non-machinery categories, so SAFETY and every other category
   *  are byte-for-byte unaffected. Company-wide DEPT_READ holders (the
   *  administration path) are exempt — only scoped readers are checked. */
  private async enforceMachineryRead(
    actor: ActorContext,
    companyId: string,
    departmentId: string,
    operationKey: string,
  ): Promise<void> {
    if (this.operationEnforcer === undefined) return;
    const companyWide =
      this.authorizer.hasPermission !== undefined &&
      (await this.authorizer.hasPermission(actor.actorId, DEPT_READ, {
        companyId,
        scopeType: 'COMPANY',
        scopeId: companyId,
      }));
    if (companyWide) return;
    await this.operationEnforcer(actor, companyId, departmentId, operationKey);
  }

  /** Batch read filtering for list endpoints: removes MACHINERY rows the
   *  caller cannot read. Runs BEFORE the route-layer paginator, so page
   *  counts never leak hidden rows. Company-wide readers and
   *  non-machinery rows pass through unchanged. */
  private async filterMachineryReadableRows<T extends { id: string; category: string }>(
    actor: ActorContext,
    companyId: string,
    rows: T[],
  ): Promise<T[]> {
    if (this.operationBatchEvaluator === undefined) return rows;
    const machineryIds = rows.filter((r) => r.category === 'MACHINERY').map((r) => r.id);
    if (machineryIds.length === 0) return rows;
    const companyWide =
      this.authorizer.hasPermission !== undefined &&
      (await this.authorizer.hasPermission(actor.actorId, DEPT_READ, {
        companyId,
        scopeType: 'COMPANY',
        scopeId: companyId,
      }));
    if (companyWide) return rows;
    const covered = await this.operationBatchEvaluator(
      actor,
      companyId,
      'MACHINERY_DEPARTMENT_VIEW',
      machineryIds,
    );
    return rows.filter((r) => r.category !== 'MACHINERY' || covered.has(r.id));
  }

  async createDepartment(
    actor: ActorContext,
    companyId: string,
    input: CreateDepartmentInput,
  ): Promise<Department> {
    const manualCode = input.code !== undefined ? normalizeCode(input.code) : undefined;
    const name = normalizeName(input.name);
    const scope = this.resolveScope(input); // validates scopeType + scopeId pairing

    // Permission checked against the scope the department will live at —
    // scoped holders additionally need the company deptManage switch.
    await this.assertConfigureScope(actor, companyId, {
      scopeType: input.scopeType,
      scopeId: scope.scopeId ?? companyId,
    });

    return this.uow.run(async ({ departments, projects, sites, employees, headOffices, audit, sequences }) => {
      // Parent scope validation inside the requested company.
      if (scope.projectId !== undefined) {
        if (!(await projects.findById(companyId, scope.projectId))) {
          throw new OrgEntityNotFoundError('PROJECT');
        }
      }
      if (scope.siteId !== undefined) {
        if (!(await sites.findById(companyId, scope.siteId))) {
          throw new OrgEntityNotFoundError('SITE');
        }
      }
      if (input.headEmployeeId !== undefined) {
        const head = await employees.findById(companyId, input.headEmployeeId);
        if (!head) throw new OrgEntityNotFoundError('EMPLOYEE');
        if (head.status !== 'ACTIVE') {
          throw new OrgValidationError('headEmployeeId', 'must be an active employee');
        }
        // Project/site departments require the head to be a member — at
        // create time no memberships can exist yet, so the head must be
        // assigned via update after members are placed.
        if (input.scopeType === 'PROJECT' || input.scopeType === 'SITE') {
          throw new OrgValidationError(
            'headEmployeeId',
            'project/site department heads must hold an active membership; assign the head after placing members',
          );
        }
      }
      if (input.baseHeadOfficeId !== undefined) {
        if (!(await headOffices.findById(companyId, input.baseHeadOfficeId))) {
          throw new OrgEntityNotFoundError('HEAD_OFFICE');
        }
      }
      const category = input.category ?? 'CUSTOM';
      if (input.category === 'CUSTOM' && (input.categoryLabel ?? '').trim() === '') {
        throw new OrgValidationError('categoryLabel', 'required when category is CUSTOM');
      }
      const code = sequences
        ? normalizeCode(await sequences.resolveCode(companyId, 'DEPARTMENT', manualCode))
        : (manualCode ?? (() => { throw new OrgValidationError('code', 'must not be empty'); })());
      const department = await departments.create(companyId, {
        scopeType: input.scopeType,
        code,
        name,
        category,
        ...(input.categoryLabel !== undefined ? { categoryLabel: input.categoryLabel.trim() } : {}),
        ...(scope.projectId !== undefined ? { projectId: scope.projectId } : {}),
        ...(scope.siteId !== undefined ? { siteId: scope.siteId } : {}),
        // capabilityKey is INTERNAL: derived from the controlled category,
        // never a user-entered free-text field anymore.
        capabilityKey: input.capabilityKey?.trim() ?? `DEPT_${input.category}`,
        ...(input.headEmployeeId !== undefined ? { headEmployeeId: input.headEmployeeId } : {}),
        ...(input.baseHeadOfficeId !== undefined
          ? { baseHeadOfficeId: input.baseHeadOfficeId }
          : {}),
      });
      // New PROJECT/SITE departments start with the reviewed
      // leadership-inheritable operation set enabled — PI/PD role coverage
      // and member inheritance both derive from these rows. Company and
      // head-office departments keep explicit per-op opt-in. SAFETY-category
      // departments seed only the safety operation set.
      if (department.scopeType === 'PROJECT' || department.scopeType === 'SITE') {
        await departments.seedDefaultOperations(
          companyId,
          department.id,
          department.scopeType,
          department.category,
        );
      }
      await audit.record(
        auditEntry(actor, {
          action: 'DEPT_DEPARTMENT_CREATED',
          entityType: 'DEPARTMENT',
          entityId: department.id,
          companyId,
          statusAfter: department.status,
          changedFields: {
            code: { before: null, after: code },
            name: { before: null, after: name },
            scopeType: { before: null, after: input.scopeType },
          },
        }),
      );
      return department;
    });
  }

  async updateDepartment(
    actor: ActorContext,
    companyId: string,
    id: string,
    patch: UpdateDepartmentInput,
    expectedVersion?: number,
  ): Promise<Department> {
    const data: Record<string, unknown> = {};
    if (patch.name !== undefined) data.name = normalizeName(patch.name);
    if (patch.capabilityKey !== undefined) {
      const trimmed = patch.capabilityKey?.trim();
      data.capabilityKey = trimmed !== undefined && trimmed !== '' ? trimmed : null;
    }
    if (patch.headEmployeeId !== undefined) data.headEmployeeId = patch.headEmployeeId;
    if (patch.baseHeadOfficeId !== undefined) data.baseHeadOfficeId = patch.baseHeadOfficeId;

    return this.uow.run(async (repos) => {
      const existing = await repos.departments.findById(companyId, id);
      if (!existing) throw new OrgEntityNotFoundError('DEPARTMENT');
      await this.authorizeForDepartment(actor, DEPT_CONFIGURE, existing);
      if (Object.keys(data).length === 0) return existing; // no-op: no write/audit
      if (typeof data.headEmployeeId === 'string') {
        const head = await repos.employees.findById(companyId, data.headEmployeeId);
        if (!head) throw new OrgEntityNotFoundError('EMPLOYEE');
        if (head.status !== 'ACTIVE') {
          throw new OrgValidationError('headEmployeeId', 'must be an active employee');
        }
        // Project/site departments: the head must hold an active membership
        // in THIS department (M3). Company/HO departments keep the existing
        // ACTIVE-only rule — their heads need not be members.
        if (existing.scopeType === 'PROJECT' || existing.scopeType === 'SITE') {
          const member = await repos.memberships.hasActive(
            companyId,
            id,
            data.headEmployeeId,
            new Date(),
          );
          if (!member) {
            throw new OrgValidationError(
              'headEmployeeId',
              'must hold an active membership in this department',
            );
          }
        }
      }
      if (typeof data.baseHeadOfficeId === 'string') {
        if (!(await repos.headOffices.findById(companyId, data.baseHeadOfficeId))) {
          throw new OrgEntityNotFoundError('HEAD_OFFICE');
        }
      }
      const updated = await repos.departments.update(companyId, id, data, expectedVersion);
      await this.recordMutation(repos, actor, 'DEPT_DEPARTMENT_UPDATED', existing, updated, data);
      return updated;
    });
  }

  async transitionDepartmentStatus(
    actor: ActorContext,
    companyId: string,
    id: string,
    to: string,
    expectedVersion?: number,
  ): Promise<Department> {
    return this.uow.run(async (repos) => {
      const existing = await repos.departments.findById(companyId, id);
      if (!existing) throw new OrgEntityNotFoundError('DEPARTMENT');
      await this.authorizeForDepartment(actor, DEPT_CONFIGURE, existing);
      assertDeptTransition(existing.status, to);
      const updated = await repos.departments.update(
        companyId,
        id,
        { status: to },
        expectedVersion,
      );
      await this.recordMutation(repos, actor, 'DEPT_DEPARTMENT_STATUS_CHANGED', existing, updated, {
        status: to,
      });
      return updated;
    });
  }

  async getDepartment(actor: ActorContext, companyId: string, id: string) {
    return this.uow.run(async ({ departments }) => {
      const dept = await departments.findDetail(companyId, id);
      if (dept === null) throw new OrgEntityNotFoundError('DEPARTMENT');
      // Per-department scope read — a project/site-scoped grant can read its
      // own departments but not company-level ones.
      await this.authorizeForDepartment(actor, DEPT_READ, dept);
      await this.enforceMachineryRead(actor, companyId, dept.id, 'MACHINERY_DEPARTMENT_VIEW');
      return dept;
    });
  }

  async listDepartments(
    actor: ActorContext,
    companyId: string,
    filter?: { status?: DepartmentStatus; projectId?: string; siteId?: string },
  ) {
    return this.uow.run(async ({ departments, projects, sites }) => {
      // Declared-scope reads: a project/site filter authorizes at that scope
      // (project grants cover child sites), so PI/PD can find their eligible
      // departments. Without a scope filter the company-level check applies.
      if (filter?.siteId !== undefined) {
        const site = await sites.findById(companyId, filter.siteId);
        if (site === null) throw new OrgEntityNotFoundError('SITE');
        await this.authorizer.assertPermission(actor.actorId, DEPT_READ, {
          companyId,
          scopeType: 'SITE',
          scopeId: filter.siteId,
        });
      } else if (filter?.projectId !== undefined) {
        const project = await projects.findById(companyId, filter.projectId);
        if (project === null) throw new OrgEntityNotFoundError('PROJECT');
        await this.authorizer.assertPermission(actor.actorId, DEPT_READ, {
          companyId,
          scopeType: 'PROJECT',
          scopeId: filter.projectId,
        });
      } else {
        if (this.authorizer.resolveReadableScopes !== undefined) {
          const scopes = await this.authorizer.resolveReadableScopes(
            actor.actorId,
            DEPT_READ,
            companyId,
          );
          if (scopes === null) throw new AccessDeniedError();
          if (!scopes.companyWide) {
            if (
              scopes.projectIds.length === 0 &&
              scopes.headOfficeIds.length === 0 &&
              scopes.siteIds.length === 0
            ) {
              return [];
            }
            const rows = await departments.list(companyId, {
              ...filter,
              scopeFilter: {
                projectIds: scopes.projectIds,
                headOfficeIds: scopes.headOfficeIds,
                siteIds: scopes.siteIds,
              },
            });
            return this.filterMachineryReadableRows(actor, companyId, rows);
          }
        } else {
          await this.authorizer.assertPermission(actor.actorId, DEPT_READ, {
            companyId,
            scopeType: 'COMPANY',
            scopeId: companyId,
          });
        }
      }
      const rows = await departments.list(companyId, filter);
      return this.filterMachineryReadableRows(actor, companyId, rows);
    });
  }

  // ----------------------------------------------------------------- internal

  // A department's own columns ARE its scope target — no extra lookup needed.
  private scopeTargetOf(dept: Department): ScopeTarget {
    if (dept.scopeType === 'SITE') {
      if (dept.siteId === null) throw new Error('DEPARTMENT invariant violated: missing siteId');
      return { companyId: dept.companyId, scopeType: 'SITE', scopeId: dept.siteId };
    }
    if (dept.scopeType === 'PROJECT') {
      if (dept.projectId === null) {
        throw new Error('DEPARTMENT invariant violated: missing projectId');
      }
      return { companyId: dept.companyId, scopeType: 'PROJECT', scopeId: dept.projectId };
    }
    return { companyId: dept.companyId, scopeType: 'COMPANY', scopeId: dept.companyId };
  }

  private authorizeForDepartment(
    actor: ActorContext,
    permission: string,
    dept: Department,
  ): Promise<void> {
    if (permission === DEPT_CONFIGURE) {
      const target = this.scopeTargetOf(dept);
      return this.assertConfigureScope(actor, dept.companyId, {
        scopeType: target.scopeType,
        scopeId: target.scopeId,
      });
    }
    return this.authorizer.assertPermission(actor.actorId, permission, this.scopeTargetOf(dept));
  }

  /**
   * DEPARTMENT_CONFIGURE against a declared/resolved scope. Company-scope
   * grants keep their existing path; project/site-scope mutations by
   * non-company callers additionally require the company deptManage switch
   * (off by default). Company and Head Office departments are never
   * delegated — the flag is only consulted for PROJECT/SITE scopes.
   */
  private async assertConfigureScope(
    actor: ActorContext,
    companyId: string,
    target: { scopeType: ScopeTarget['scopeType']; scopeId: string },
  ): Promise<void> {
    if (target.scopeType === 'PROJECT' || target.scopeType === 'SITE') {
      const companyWide =
        this.authorizer.hasPermission !== undefined &&
        (await this.authorizer.hasPermission(actor.actorId, DEPT_CONFIGURE, {
          companyId,
          scopeType: 'COMPANY',
          scopeId: companyId,
        }));
      if (!companyWide) {
        const delegated =
          this.authorizer.delegationEnabled === undefined
            ? false
            : await this.authorizer.delegationEnabled(companyId, 'deptManage');
        if (!delegated) {
          throw new ForbiddenError(
            'DELEGATION_DISABLED',
            'company has not enabled delegated department administration',
          );
        }
      }
    }
    await this.authorizer.assertPermission(actor.actorId, DEPT_CONFIGURE, {
      companyId,
      scopeType: target.scopeType,
      scopeId: target.scopeId,
    });
  }

  private resolveScope(input: CreateDepartmentInput): {
    projectId?: string;
    siteId?: string;
    scopeId?: string;
  } {
    switch (input.scopeType) {
      case 'COMPANY':
        if (input.scopeId !== undefined) {
          throw new OrgValidationError('scopeId', 'must be omitted for COMPANY scope');
        }
        return {};
      case 'PROJECT':
        if (input.scopeId === undefined) {
          throw new OrgValidationError('scopeId', 'project id is required for PROJECT scope');
        }
        return { projectId: input.scopeId, scopeId: input.scopeId };
      case 'SITE':
        if (input.scopeId === undefined) {
          throw new OrgValidationError('scopeId', 'site id is required for SITE scope');
        }
        return { siteId: input.scopeId, scopeId: input.scopeId };
      default:
        // HEAD_OFFICE and any unknown scope are rejected.
        throw new OrgValidationError('scopeType', 'must be COMPANY, PROJECT, or SITE');
    }
  }

  private async recordMutation(
    repos: DepartmentRepos,
    actor: ActorContext,
    action: string,
    before: Department,
    after: Department,
    patch: Record<string, unknown>,
  ): Promise<void> {
    const changedFields: Record<string, { before: unknown; after: unknown }> = {};
    for (const [key, afterValue] of Object.entries(patch)) {
      const beforeValue = (before as unknown as Record<string, unknown>)[key];
      if (beforeValue !== afterValue)
        changedFields[key] = { before: beforeValue ?? null, after: afterValue };
    }
    await repos.audit.record(
      auditEntry(actor, {
        action,
        entityType: 'DEPARTMENT',
        entityId: after.id,
        companyId: after.companyId,
        statusBefore: before.status,
        statusAfter: after.status,
        ...(Object.keys(changedFields).length > 0 ? { changedFields } : {}),
      }),
    );
  }
}
