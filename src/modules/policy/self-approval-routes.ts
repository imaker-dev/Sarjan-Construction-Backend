import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type } from '@sinclair/typebox';
import type { ActorContext } from '../organization/types.js';
import { UnauthorizedError } from '../../common/errors/app-error.js';
import type { SelfApprovalPolicyService } from './self-approval-service.js';

const ChangeItem = Type.Object(
  {
    action: Type.String({ minLength: 1, maxLength: 60 }),
    actorType: Type.String({ minLength: 1, maxLength: 10 }),
    enabled: Type.Boolean(),
  },
  { additionalProperties: false },
);

const UpdateBody = Type.Object(
  {
    expectedVersion: Type.Integer({ minimum: 0 }),
    changes: Type.Array(ChangeItem, { minItems: 1, maxItems: 60 }),
    note: Type.Optional(Type.String({ maxLength: 500 })),
  },
  { additionalProperties: false },
);

const VersionsQuery = Type.Object(
  {
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  },
  { additionalProperties: false },
);

function actorOf(req: FastifyRequest): ActorContext {
  const p = req.principal;
  if (!p) throw new UnauthorizedError();
  return { actorId: p.actorId, actorType: 'USER' };
}

function companyIdOf(req: FastifyRequest): string {
  const c = req.headers['x-company-id'];
  if (typeof c !== 'string' || c.length === 0) {
    throw new UnauthorizedError('COMPANY_REQUIRED', 'x-company-id header required');
  }
  return c;
}

export function selfApprovalPolicyRoutes(service: SelfApprovalPolicyService) {
  return async function routes(app: FastifyInstance) {
    const guarded = {
      preHandler: [app.authenticate, app.tenantCompanyGuard],
    };

    app.get(
      '/company/self-approval-policy',
      {
        ...guarded,
        schema: {
          tags: ['Company Policy'],
          summary:
            'Read the company self-approval policy — full action catalogue with per-actor-type grants and the approval authority still required beyond self-approval',
        },
      },
      async (req) => service.getPolicy(actorOf(req), companyIdOf(req)),
    );

    app.put(
      '/company/self-approval-policy',
      {
        ...guarded,
        schema: {
          body: UpdateBody,
          tags: ['Company Policy'],
          summary:
            'Update self-approval grants (COMPANY_OWNER / HO_ADMIN only, live role check) — versioned and audited; every action defaults OFF and unknown actions are rejected',
        },
      },
      async (req) =>
        service.updatePolicy(
          actorOf(req),
          companyIdOf(req),
          req.body as {
            expectedVersion: number;
            changes: { action: string; actorType: string; enabled: boolean }[];
            note?: string;
          },
        ),
    );

    app.get(
      '/company/self-approval-policy/versions',
      {
        ...guarded,
        schema: {
          querystring: VersionsQuery,
          tags: ['Company Policy'],
          summary: 'Self-approval policy version history — who changed what, when',
        },
      },
      async (req) => {
        const q = req.query as { limit?: number };
        return service.listVersions(actorOf(req), companyIdOf(req), q.limit ?? 25);
      },
    );
  };
}
