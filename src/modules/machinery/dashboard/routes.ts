// Machine Booking M8 — Machinery department dashboard routes. READ-ONLY:
// every endpoint derives scoped aggregates from existing domain state;
// mutations keep their own surfaces. Nothing here emits notifications or
// touches records.
//
// Gate: MACHINERY_REQUEST_PORTAL at any scope (same portal key as M1/M7).
// Coverage and per-section authority resolve inside the service through the
// shared M1 rule anchored on MACHINERY_DASHBOARD_VIEW, plus extra effective-
// operation checks for the operator (MACHINERY_OPERATOR_VIEW) and fuel
// (MACHINERY_FUEL_LEDGER_VIEW / MACHINERY_FUEL_VARIANCE_REVIEW) sections.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type } from '@sinclair/typebox';
import { UnauthorizedError } from '../../../common/errors/app-error.js';
import type { ActorContext } from '../../organization/types.js';
import type { MachineDashboardService, DashboardFilter } from './service.js';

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

const Uuid = Type.String({ format: 'uuid' });
const IsoDateTime = Type.String({ format: 'date-time' });

const ScopeQuery = {
  siteId: Type.Optional(Uuid),
  projectId: Type.Optional(Uuid),
  machineryDepartmentId: Type.Optional(Uuid),
  categoryId: Type.Optional(Uuid),
  machineId: Type.Optional(Uuid),
  ownershipType: Type.Optional(Type.String({ maxLength: 40 })),
  providerId: Type.Optional(Uuid),
};

const OverviewQuery = Type.Object({ ...ScopeQuery });
const FleetQuery = Type.Object({ ...ScopeQuery });
const FleetMachinesQuery = Type.Object({
  ...ScopeQuery,
  availabilityNow: Type.Optional(Type.String({ maxLength: 40 })),
  flag: Type.Optional(Type.String({ maxLength: 60 })),
  cursor: Type.Optional(Type.String()),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
});
const PeriodQuery = Type.Object({
  ...ScopeQuery,
  operatorEmployeeId: Type.Optional(Uuid),
  requestStatus: Type.Optional(Type.String({ maxLength: 40 })),
  from: IsoDateTime,
  to: IsoDateTime,
});
const OperatorsQuery = Type.Object({
  ...ScopeQuery,
  operatorEmployeeId: Type.Optional(Uuid),
  from: IsoDateTime,
  to: IsoDateTime,
  cursor: Type.Optional(Type.String()),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
});
const InspectionsQuery = Type.Object({
  ...ScopeQuery,
  inspectionStatus: Type.Optional(Type.String({ maxLength: 40 })),
  dueWithinDays: Type.Optional(Type.Integer({ minimum: 1, maximum: 365 })),
});
const FuelQuery = Type.Object({
  ...ScopeQuery,
  from: IsoDateTime,
  to: IsoDateTime,
});
const ActionQuery = Type.Object({
  ...ScopeQuery,
  cursor: Type.Optional(Type.String()),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
});
const ActivityQuery = Type.Object({
  ...ScopeQuery,
  cursor: Type.Optional(Type.String()),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
});

interface RawScopeQuery {
  siteId?: string;
  projectId?: string;
  machineryDepartmentId?: string;
  categoryId?: string;
  machineId?: string;
  ownershipType?: string;
  providerId?: string;
}

function baseFilter(q: RawScopeQuery): DashboardFilter {
  return {
    siteId: q.siteId,
    projectId: q.projectId,
    machineryDepartmentId: q.machineryDepartmentId,
    categoryId: q.categoryId,
    machineId: q.machineId,
    ownershipType: q.ownershipType,
    providerId: q.providerId,
  };
}

export function machineDashboardRoutes(service: MachineDashboardService) {
  return async function routes(app: FastifyInstance) {
    const portal = {
      preHandler: [
        app.authenticate,
        app.tenantCompanyGuard,
        app.requireAnyScopePermission('MACHINERY_REQUEST_PORTAL', companyIdOf),
      ],
    };

    app.get(
      '/machinery/dashboard/overview',
      { schema: { querystring: OverviewQuery }, ...portal },
      async (req) =>
        service.overview(actorOf(req), companyIdOf(req), baseFilter(req.query as RawScopeQuery)),
    );

    app.get(
      '/machinery/dashboard/fleet',
      { schema: { querystring: FleetQuery }, ...portal },
      async (req) =>
        service.fleetSummary(
          actorOf(req),
          companyIdOf(req),
          baseFilter(req.query as RawScopeQuery),
        ),
    );

    app.get(
      '/machinery/dashboard/fleet/machines',
      { schema: { querystring: FleetMachinesQuery }, ...portal },
      async (req) => {
        const q = req.query as RawScopeQuery & {
          availabilityNow?: string;
          flag?: string;
          cursor?: string;
          limit?: number;
        };
        return service.fleetMachines(actorOf(req), companyIdOf(req), {
          ...baseFilter(q),
          availabilityNow: q.availabilityNow,
          flag: q.flag,
          cursor: q.cursor,
          limit: q.limit,
        });
      },
    );

    app.get(
      '/machinery/dashboard/bookings',
      { schema: { querystring: PeriodQuery }, ...portal },
      async (req) => {
        const q = req.query as RawScopeQuery & {
          operatorEmployeeId?: string;
          requestStatus?: string;
          from: string;
          to: string;
        };
        return service.bookings(actorOf(req), companyIdOf(req), {
          ...baseFilter(q),
          operatorEmployeeId: q.operatorEmployeeId,
          requestStatus: q.requestStatus,
          from: new Date(q.from),
          to: new Date(q.to),
        });
      },
    );

    app.get(
      '/machinery/dashboard/operators',
      { schema: { querystring: OperatorsQuery }, ...portal },
      async (req) => {
        const q = req.query as RawScopeQuery & {
          operatorEmployeeId?: string;
          from: string;
          to: string;
          cursor?: string;
          limit?: number;
        };
        return service.operators(actorOf(req), companyIdOf(req), {
          ...baseFilter(q),
          operatorEmployeeId: q.operatorEmployeeId,
          from: new Date(q.from),
          to: new Date(q.to),
          cursor: q.cursor,
          limit: q.limit,
        });
      },
    );

    app.get(
      '/machinery/dashboard/inspections',
      { schema: { querystring: InspectionsQuery }, ...portal },
      async (req) => {
        const q = req.query as RawScopeQuery & { dueWithinDays?: number };
        return service.inspections(actorOf(req), companyIdOf(req), {
          ...baseFilter(q),
          dueWithinDays: q.dueWithinDays,
        });
      },
    );

    app.get(
      '/machinery/dashboard/fuel',
      { schema: { querystring: FuelQuery }, ...portal },
      async (req) => {
        const q = req.query as RawScopeQuery & { from: string; to: string };
        return service.fuel(actorOf(req), companyIdOf(req), {
          ...baseFilter(q),
          from: new Date(q.from),
          to: new Date(q.to),
        });
      },
    );

    app.get(
      '/machinery/dashboard/action-required',
      { schema: { querystring: ActionQuery }, ...portal },
      async (req) => {
        const q = req.query as RawScopeQuery & { cursor?: string; limit?: number };
        return service.actionRequired(actorOf(req), companyIdOf(req), {
          ...baseFilter(q),
          cursor: q.cursor,
          limit: q.limit,
        });
      },
    );

    app.get(
      '/machinery/dashboard/activity',
      { schema: { querystring: ActivityQuery }, ...portal },
      async (req) => {
        const q = req.query as RawScopeQuery & { cursor?: string; limit?: number };
        return service.activity(actorOf(req), companyIdOf(req), {
          ...baseFilter(q),
          cursor: q.cursor,
          limit: q.limit,
        });
      },
    );

    app.get('/machinery/dashboard/filters', { ...portal }, async (req) =>
      service.filterOptions(actorOf(req), companyIdOf(req)),
    );
  };
}
