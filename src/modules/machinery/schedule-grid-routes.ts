// Machine Booking M7 — seven-day hourly schedule grid + category slot
// search routes. READ-ONLY planning surface: occupancy truth at response
// time, never a promise of future availability. Booking mutations stay on
// the M2/M3 surfaces; the acceptance transaction remains the only
// authority for who gets a slot.
//
// Gate: MACHINERY_REQUEST_PORTAL at any scope (same portal key as M1) —
// coverage then resolves inside the service, detail tier keyed on
// MACHINERY_SCHEDULE_VIEW, busy tier on MACHINERY_AVAILABILITY_VIEW.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type } from '@sinclair/typebox';
import { UnauthorizedError } from '../../common/errors/app-error.js';
import type { ActorContext } from '../organization/types.js';
import type { MachineScheduleGridService } from './schedule-grid-service.js';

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

const WeekQuery = Type.Object(
  {
    machineId: Type.Optional(Uuid),
    categoryId: Type.Optional(Uuid),
    siteId: Type.Optional(Uuid),
    from: Type.Optional(Type.String({ format: 'date-time' })),
  },
  { additionalProperties: false },
);

const SearchQuery = Type.Object(
  {
    siteId: Uuid,
    categoryId: Type.Optional(Uuid),
    q: Type.Optional(Type.String({ maxLength: 120 })),
    from: Type.String({ format: 'date-time' }),
    to: Type.String({ format: 'date-time' }),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
  },
  { additionalProperties: false },
);

export function machineScheduleGridRoutes(service: MachineScheduleGridService) {
  return async function routes(app: FastifyInstance) {
    const portal = {
      preHandler: [
        app.authenticate,
        app.tenantCompanyGuard,
        app.requireAnyScopePermission('MACHINERY_REQUEST_PORTAL', companyIdOf),
      ],
    };

    app.get(
      '/machinery/schedule/week',
      { schema: { querystring: WeekQuery }, ...portal },
      async (req) => {
        const q = req.query as {
          machineId?: string;
          categoryId?: string;
          siteId?: string;
          from?: string;
        };
        return service.week(actorOf(req), companyIdOf(req), {
          machineId: q.machineId,
          categoryId: q.categoryId,
          siteId: q.siteId,
          from: q.from !== undefined ? new Date(q.from) : new Date(),
        });
      },
    );

    app.get(
      '/machinery/schedule/search',
      { schema: { querystring: SearchQuery }, ...portal },
      async (req) => {
        const q = req.query as {
          siteId: string;
          categoryId?: string;
          q?: string;
          from: string;
          to: string;
          limit?: number;
        };
        return service.search(actorOf(req), companyIdOf(req), {
          siteId: q.siteId,
          categoryId: q.categoryId,
          q: q.q,
          from: new Date(q.from),
          to: new Date(q.to),
          limit: q.limit ?? 50,
        });
      },
    );
  };
}
