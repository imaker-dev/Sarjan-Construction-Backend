import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type } from '@sinclair/typebox';
import type { ActorContext } from '../organization/types.js';
import type { ScopeTarget } from '../access-control/service.js';
import type { OperationAssignmentService } from './assignment.js';
import { UnauthorizedError } from '../../common/errors/app-error.js';

const OpKeyBody = Type.Object({
  operationKey: Type.String({ minLength: 1, maxLength: 80 }),
});

const StatusBody = Type.Object({
  status: Type.Union([Type.Literal('ACTIVE'), Type.Literal('INACTIVE')]),
});

const PatchStatusBody = Type.Object({
  status: Type.Optional(Type.Union([Type.Literal('ACTIVE'), Type.Literal('INACTIVE')])),
  // Optional explicit department targeting — must be a backing department
  // inside the caller's authorized boundary (validated server-side).
  departmentId: Type.Optional(Type.String({ format: 'uuid' })),
});

const BulkStatusBody = Type.Object({
  operationKeys: Type.Array(Type.String({ minLength: 1, maxLength: 80 }), {
    minItems: 1,
    maxItems: 100,
  }),
  status: Type.Union([Type.Literal('ACTIVE'), Type.Literal('INACTIVE')]),
  departmentId: Type.Optional(Type.String({ format: 'uuid' })),
});

const EmpOpAuditQuery = Type.Object({
  cursor: Type.Optional(Type.String({ maxLength: 200 })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
});

const EffectiveOpsQuery = Type.Object({
  cursor: Type.Optional(Type.String({ maxLength: 200 })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
});

function companyIdOf(request: FastifyRequest): string {
  const companyId = request.headers['x-company-id'];
  if (typeof companyId !== 'string' || companyId.length === 0) {
    throw new UnauthorizedError('COMPANY_REQUIRED', 'x-company-id header required');
  }
  return companyId;
}
const actorOf = (request: FastifyRequest): ActorContext => ({
  actorId: (request.principal as { actorId: string }).actorId,
  actorType: 'USER',
});

export function operationAssignmentRoutes(service: OperationAssignmentService) {
  return async function routes(app: FastifyInstance) {
    // Operation routes carry delegated scope-aware callers (PI/PD): the
    // service resolves the real scope target from the path resource and
    // re-asserts permission + delegation there, so no company-scope gate.
    const guarded = () => ({
      preHandler: [app.authenticate, app.tenantCompanyGuard],
    });
    const scopedPerm = (key: string, scope: (r: FastifyRequest) => ScopeTarget) => ({
      preHandler: [app.authenticate, app.tenantCompanyGuard, app.requirePermission(key, scope)],
    });
    const atProject = (request: FastifyRequest): ScopeTarget => ({
      companyId: companyIdOf(request),
      scopeType: 'PROJECT',
      scopeId: (request.params as { id?: string }).id ?? '',
    });
    const atSite = (request: FastifyRequest): ScopeTarget => ({
      companyId: companyIdOf(request),
      scopeType: 'SITE',
      scopeId: (request.params as { id?: string }).id ?? '',
    });

    // Global operation catalogue — admin reads the master list.
    app.get('/operations', { ...guarded() }, async (req) =>
      service.listCatalogue(actorOf(req), companyIdOf(req)),
    );

    // Department enablement — which ops this dept can perform.
    app.get('/departments/:id/operations', { ...guarded() }, async (req) =>
      service.listDeptOperations(actorOf(req), companyIdOf(req), (req.params as { id: string }).id),
    );
    app.post(
      '/departments/:id/operations',
      { schema: { body: OpKeyBody }, ...guarded() },
      async (req) =>
        service.enableDeptOperation(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          (req.body as { operationKey: string }).operationKey,
        ),
    );
    app.delete('/departments/:id/operations/:operationKey', { ...guarded() }, async (req) => {
      const { id, operationKey } = req.params as { id: string; operationKey: string };
      return service.disableDeptOperation(actorOf(req), companyIdOf(req), id, operationKey);
    });
    app.post(
      '/departments/:id/operations/:operationKey/status',
      { schema: { body: StatusBody }, ...guarded() },
      async (req) => {
        const { id, operationKey } = req.params as { id: string; operationKey: string };
        const { status } = req.body as { status: 'ACTIVE' | 'INACTIVE' };
        return status === 'ACTIVE'
          ? service.enableDeptOperation(actorOf(req), companyIdOf(req), id, operationKey)
          : service.disableDeptOperation(actorOf(req), companyIdOf(req), id, operationKey);
      },
    );
    app.patch(
      '/departments/:id/operations/:operationKey',
      { schema: { body: PatchStatusBody }, ...guarded() },
      async (req) => {
        const { id, operationKey } = req.params as { id: string; operationKey: string };
        const body = (req.body ?? {}) as { status?: 'ACTIVE' | 'INACTIVE' };
        return service.toggleDeptOperationStatus(
          actorOf(req),
          companyIdOf(req),
          id,
          operationKey,
          body.status,
        );
      },
    );
    app.patch(
      '/departments/:id/operations/:operationKey/status',
      { schema: { body: PatchStatusBody }, ...guarded() },
      async (req) => {
        const { id, operationKey } = req.params as { id: string; operationKey: string };
        const body = (req.body ?? {}) as { status?: 'ACTIVE' | 'INACTIVE' };
        return service.toggleDeptOperationStatus(
          actorOf(req),
          companyIdOf(req),
          id,
          operationKey,
          body.status,
        );
      },
    );

    // Employee assignment — subset of the employee's active-dept enabled ops.
    app.get('/employees/:id/operations', { ...guarded() }, async (req) =>
      service.listEmployeeOperations(
        actorOf(req),
        companyIdOf(req),
        (req.params as { id: string }).id,
      ),
    );
    app.post(
      '/employees/:id/operations',
      { schema: { body: OpKeyBody }, ...guarded() },
      async (req) =>
        service.assignEmployeeOperation(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          (req.body as { operationKey: string }).operationKey,
        ),
    );
    app.delete('/employees/:id/operations/:operationKey', { ...guarded() }, async (req) => {
      const { id, operationKey } = req.params as { id: string; operationKey: string };
      return service.revokeEmployeeOperation(actorOf(req), companyIdOf(req), id, operationKey);
    });
    app.post(
      '/employees/:id/operations/:operationKey/status',
      { schema: { body: StatusBody }, ...guarded() },
      async (req) => {
        const { id, operationKey } = req.params as { id: string; operationKey: string };
        const { status } = req.body as { status: 'ACTIVE' | 'INACTIVE' };
        return status === 'ACTIVE'
          ? service.assignEmployeeOperation(actorOf(req), companyIdOf(req), id, operationKey)
          : service.revokeEmployeeOperation(actorOf(req), companyIdOf(req), id, operationKey);
      },
    );
    app.patch(
      '/employees/:id/operations/:operationKey',
      { schema: { body: PatchStatusBody }, ...guarded() },
      async (req) => {
        const { id, operationKey } = req.params as { id: string; operationKey: string };
        const body = (req.body ?? {}) as {
          status?: 'ACTIVE' | 'INACTIVE';
          departmentId?: string;
        };
        return service.toggleEmployeeOperationStatus(
          actorOf(req),
          companyIdOf(req),
          id,
          operationKey,
          body.status,
          body.departmentId,
        );
      },
    );
    app.patch(
      '/employees/:id/operations/:operationKey/status',
      { schema: { body: PatchStatusBody }, ...guarded() },
      async (req) => {
        const { id, operationKey } = req.params as { id: string; operationKey: string };
        const body = (req.body ?? {}) as {
          status?: 'ACTIVE' | 'INACTIVE';
          departmentId?: string;
        };
        return service.toggleEmployeeOperationStatus(
          actorOf(req),
          companyIdOf(req),
          id,
          operationKey,
          body.status,
          body.departmentId,
        );
      },
    );

    // Bulk status change — all-or-nothing transaction, structured errors.
    app.post(
      '/employees/:id/operations/bulk-status',
      { schema: { body: BulkStatusBody }, ...guarded() },
      async (req) => {
        const body = req.body as {
          operationKeys: string[];
          status: 'ACTIVE' | 'INACTIVE';
          departmentId?: string;
        };
        return service.bulkSetEmployeeOperationStatus(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          body.operationKeys,
          body.status,
          body.departmentId,
        );
      },
    );

    // Scoped access-change history — per-event scope filtering.
    app.get(
      '/employees/:id/operations/audit',
      { schema: { querystring: EmpOpAuditQuery }, ...guarded() },
      async (req) => {
        const query = req.query as { cursor?: string; limit?: number };
        return service.listEmployeeOperationAudit(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          query,
        );
      },
    );

    // Effective-operation inspection — who can perform what inside a scope.
    app.get(
      '/org/projects/:id/effective-operations',
      { schema: { querystring: EffectiveOpsQuery }, ...scopedPerm('ORG_PROJECT_READ', atProject) },
      async (req) => {
        const query = req.query as { cursor?: string; limit?: number };
        return service.listEffectiveOperationsForScope(
          actorOf(req),
          companyIdOf(req),
          { scopeType: 'PROJECT', scopeId: (req.params as { id: string }).id },
          query,
        );
      },
    );
    app.get(
      '/org/sites/:id/effective-operations',
      { schema: { querystring: EffectiveOpsQuery }, ...scopedPerm('ORG_SITE_READ', atSite) },
      async (req) => {
        const query = req.query as { cursor?: string; limit?: number };
        return service.listEffectiveOperationsForScope(
          actorOf(req),
          companyIdOf(req),
          { scopeType: 'SITE', scopeId: (req.params as { id: string }).id },
          query,
        );
      },
    );
  };
}
