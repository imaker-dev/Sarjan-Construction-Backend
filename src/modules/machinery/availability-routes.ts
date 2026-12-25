// Machine Booking M1 — availability browse routes. READ-ONLY endpoints;
// request submission, decisions, handover, and custody mutations ship in
// later milestones and deliberately have no surface here.
//
// Gate: MACHINERY_REQUEST_PORTAL at any scope (least-privilege portal key —
// requesters hold it via MACHINERY_REQUESTER placement; staff/PI/PD/owner
// hold it via their machinery templates). The service then applies the
// department-operation coverage rule — a portal holder without an effective
// MACHINERY_AVAILABILITY_VIEW anchor sees an empty set, never a 403 that
// would leak fleet existence.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type } from '@sinclair/typebox';
import { UnauthorizedError } from '../../common/errors/app-error.js';
import type { ActorContext } from '../organization/types.js';
import type { MachineAvailabilityService } from './availability-service.js';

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

const ListQuery = Type.Object({
  siteId: Type.Optional(Uuid),
  projectId: Type.Optional(Uuid),
  categoryId: Type.Optional(Uuid),
  ownershipType: Type.Optional(
    Type.Union([
      Type.Literal('COMPANY_OWNED'),
      Type.Literal('RENTED'),
      Type.Literal('CLIENT_PROVIDED'),
      Type.Literal('SUBCONTRACTOR_PROVIDED'),
    ]),
  ),
  condition: Type.Optional(
    Type.Union([
      Type.Literal('NEW'),
      Type.Literal('GOOD'),
      Type.Literal('FAIR'),
      Type.Literal('POOR'),
      Type.Literal('DAMAGED'),
    ]),
  ),
  q: Type.Optional(Type.String({ maxLength: 120 })),
  from: Type.Optional(IsoDateTime),
  to: Type.Optional(IsoDateTime),
  availableOnly: Type.Optional(Type.Boolean()),
  cursor: Type.Optional(Type.String()),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
});

const ItemQuery = Type.Object({
  from: Type.Optional(IsoDateTime),
  to: Type.Optional(IsoDateTime),
});

const ScheduleQuery = Type.Object({
  from: Type.Optional(IsoDateTime),
  to: Type.Optional(IsoDateTime),
  cursor: Type.Optional(Type.String()),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
});

export function machineAvailabilityRoutes(service: MachineAvailabilityService) {
  return async function routes(app: FastifyInstance) {
    const portal = {
      preHandler: [
        app.authenticate,
        app.tenantCompanyGuard,
        app.requireAnyScopePermission('MACHINERY_REQUEST_PORTAL', companyIdOf),
      ],
    };

    // Registered on /machines/availability — Fastify's router ranks static
    // segments above :id params, so this never collides with GET /machines/:id.
    app.get('/machines/availability', { schema: { querystring: ListQuery }, ...portal }, async (req) => {
      const q = req.query as {
        siteId?: string;
        projectId?: string;
        categoryId?: string;
        ownershipType?: string;
        condition?: string;
        q?: string;
        from?: string;
        to?: string;
        availableOnly?: boolean;
        cursor?: string;
        limit?: number;
      };
      return service.list(actorOf(req), companyIdOf(req), {
        siteId: q.siteId,
        projectId: q.projectId,
        categoryId: q.categoryId,
        ownershipType: q.ownershipType,
        condition: q.condition,
        q: q.q,
        from: q.from !== undefined ? new Date(q.from) : undefined,
        to: q.to !== undefined ? new Date(q.to) : undefined,
        availableOnly: q.availableOnly,
        cursor: q.cursor,
        limit: q.limit ?? 50,
      });
    });

    app.get(
      '/machines/:id/availability',
      { schema: { querystring: ItemQuery }, ...portal },
      async (req) => {
        const q = req.query as { from?: string; to?: string };
        return service.get(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          q.from !== undefined && q.to !== undefined
            ? { from: new Date(q.from), to: new Date(q.to) }
            : undefined,
        );
      },
    );

    app.get(
      '/machines/:id/schedule',
      { schema: { querystring: ScheduleQuery }, ...portal },
      async (req) => {
        const q = req.query as { from?: string; to?: string; cursor?: string; limit?: number };
        return service.schedule(actorOf(req), companyIdOf(req), (req.params as { id: string }).id, {
          from: q.from !== undefined ? new Date(q.from) : undefined,
          to: q.to !== undefined ? new Date(q.to) : undefined,
          cursor: q.cursor,
          limit: q.limit ?? 50,
        });
      },
    );
  };
}
