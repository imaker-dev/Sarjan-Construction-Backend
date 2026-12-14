import type { FastifyInstance, FastifyRequest } from 'fastify';
import { UnauthorizedError } from '../../common/errors/app-error.js';
import type { ActorContext } from '../organization/types.js';
import type { SequenceService } from './service.js';
import {
  PreviewSequenceBody,
  SequenceParams,
  UpdateSequenceBody,
  type PreviewSequenceInput,
  type SequenceEntityKey,
  type UpdateSequenceInput,
} from './types.js';

function actorOf(req: FastifyRequest): ActorContext {
  const p = req.principal;
  if (!p) throw new UnauthorizedError('Authentication required');
  return {
    actorId: p.actorId,
    actorType: 'USER',
    ...(req.id ? { correlationId: String(req.id) } : {}),
  };
}

function companyIdOf(req: FastifyRequest): string {
  const cid = req.headers['x-company-id'];
  if (typeof cid !== 'string' || cid.length === 0) {
    throw new UnauthorizedError('COMPANY_REQUIRED', 'x-company-id header is required');
  }
  return cid;
}

export function sequenceRoutes(service: SequenceService) {
  return async function routes(app: FastifyInstance) {
    const authGuard = {
      preHandler: [
        async (req: FastifyRequest) => {
          await app.authenticate(req);
          await app.tenantCompanyGuard(req);
        },
      ],
    };

    app.get('/sequences', { schema: { tags: ['Sequences'] }, ...authGuard }, async (req) =>
      service.listSequences(actorOf(req), companyIdOf(req)),
    );

    app.patch(
      '/sequences/:entityKey',
      {
        schema: { tags: ['Sequences'], params: SequenceParams, body: UpdateSequenceBody },
        ...authGuard,
      },
      async (req) =>
        service.updateSequence(
          actorOf(req),
          companyIdOf(req),
          (req.params as { entityKey: SequenceEntityKey }).entityKey,
          req.body as UpdateSequenceInput,
        ),
    );

    app.post(
      '/sequences/:entityKey/preview',
      {
        schema: { tags: ['Sequences'], params: SequenceParams, body: PreviewSequenceBody },
        ...authGuard,
      },
      async (req) =>
        service.previewSequence(
          actorOf(req),
          companyIdOf(req),
          (req.params as { entityKey: SequenceEntityKey }).entityKey,
          req.body as PreviewSequenceInput,
        ),
    );
  };
}
