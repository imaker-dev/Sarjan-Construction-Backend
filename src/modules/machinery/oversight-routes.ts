// Machine Booking M7 — scoped oversight routes. READ-ONLY supervision
// surface: machine state, recorded-location truth, and composed activity
// history. No mutations live here — booking, custody, and review mutations
// keep their own milestone surfaces.
//
// Gate: MACHINERY_REQUEST_PORTAL at any scope (same portal key as M1) —
// coverage then resolves inside the service through the shared M1 rule
// anchored on MACHINERY_SCHEDULE_VIEW. A portal holder without coverage
// sees empty sets / 404-shaped denials, never fleet-existence leakage.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type } from '@sinclair/typebox';
import { UnauthorizedError } from '../../common/errors/app-error.js';
import type { ActorContext } from '../organization/types.js';
import type { MachineOversightService } from './oversight-service.js';
import { machineActivity } from './oversight-activity.js';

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

const ACTIVITY_KINDS = [
  'registration',
  'document',
  'booking',
  'custody',
  'operator',
  'report',
  'review',
  'adjustment',
  'damage',
  'hold',
  'maintenance',
] as const;

const ListQuery = Type.Object({
  siteId: Type.Optional(Uuid),
  projectId: Type.Optional(Uuid),
  categoryId: Type.Optional(Uuid),
  q: Type.Optional(Type.String({ maxLength: 120 })),
  cursor: Type.Optional(Type.String()),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
});

const KindLiteral = Type.Union(ACTIVITY_KINDS.map((k) => Type.Literal(k)));
const ActivityQuery = Type.Object({
  // Array-valued query keys arrive in three shapes depending on the client:
  // repeated (`kinds=a&kinds=b` → array), single (`kinds=a` → bare string),
  // or comma-joined (`kinds=a,b` — the compact form). All three are valid;
  // the handler normalizes before validation against the kind vocabulary.
  kinds: Type.Optional(
    Type.Union([
      Type.Array(KindLiteral, { maxItems: 11 }),
      Type.String({ maxLength: 300 }),
    ]),
  ),
  allocationId: Type.Optional(Uuid),
  from: Type.Optional(IsoDateTime),
  to: Type.Optional(IsoDateTime),
  cursor: Type.Optional(Type.String()),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
});

function normalizeKinds(raw: string | string[] | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const list = (Array.isArray(raw) ? raw : raw.split(','))
    .map((k) => k.trim())
    .filter((k) => k.length > 0);
  const valid = list.filter((k) => (ACTIVITY_KINDS as readonly string[]).includes(k));
  // Unknown kinds never silently widen the filter — an entirely-unknown
  // selection is an empty match set, not an unfiltered timeline.
  return valid;
}

export function machineOversightRoutes(service: MachineOversightService) {
  return async function routes(app: FastifyInstance) {
    const portal = {
      preHandler: [
        app.authenticate,
        app.tenantCompanyGuard,
        app.requireAnyScopePermission('MACHINERY_REQUEST_PORTAL', companyIdOf),
      ],
    };

    app.get(
      '/machinery/oversight/machines',
      { schema: { querystring: ListQuery }, ...portal },
      async (req) => {
        const q = req.query as {
          siteId?: string;
          projectId?: string;
          categoryId?: string;
          q?: string;
          cursor?: string;
          limit?: number;
        };
        return service.list(actorOf(req), companyIdOf(req), {
          siteId: q.siteId,
          projectId: q.projectId,
          categoryId: q.categoryId,
          q: q.q,
          cursor: q.cursor,
          limit: q.limit ?? 50,
        });
      },
    );

    app.get(
      '/machinery/oversight/machines/:id',
      { ...portal },
      async (req) => service.detail(actorOf(req), companyIdOf(req), (req.params as { id: string }).id),
    );

    app.get(
      '/machinery/oversight/machines/:id/activity',
      { schema: { querystring: ActivityQuery }, ...portal },
      async (req) => {
        const q = req.query as {
          kinds?: string | string[];
          allocationId?: string;
          from?: string;
          to?: string;
          cursor?: string;
          limit?: number;
        };
        return machineActivity(
          service,
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          {
            kinds: normalizeKinds(q.kinds),
            allocationId: q.allocationId,
            from: q.from !== undefined ? new Date(q.from) : undefined,
            to: q.to !== undefined ? new Date(q.to) : undefined,
            cursor: q.cursor,
            limit: q.limit ?? 50,
          },
        );
      },
    );
  };
}
