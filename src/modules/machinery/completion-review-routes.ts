// Machine Work Evidence M6 — completion review routes: reviewer inbox,
// decisions, dispute resolution, delegation, closure status.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type } from '@sinclair/typebox';
import type { ActorContext } from '../organization/types.js';
import type { MachineCompletionReviewService } from './completion-review-service.js';
import { strictBody, type JsonSchemaNode } from '../../common/http/strict-body.js';

const actorOf = (request: FastifyRequest): ActorContext => ({
  actorId: (request.principal as { actorId: string }).actorId,
  actorType: 'USER',
});
const companyIdOf = (request: FastifyRequest): string => {
  const companyId = request.headers['x-company-id'];
  if (typeof companyId !== 'string' || companyId.length === 0) {
    throw new Error('COMPANY_REQUIRED');
  }
  return companyId;
};

const Uuid = Type.String({ format: 'uuid' });

export function machineCompletionReviewRoutes(service: MachineCompletionReviewService) {
  return async function routes(app: FastifyInstance): Promise<void> {
    const guard = [app.authenticate, app.tenantCompanyGuard, app.requireAnyScopePermission('MACHINERY_REQUEST_PORTAL', companyIdOf)];

    // ----- reviewer inbox -----
    app.get(
      '/machinery-completion-reviews',
      {
        preHandler: guard,
        schema: {
          querystring: Type.Object(
            {
              cursor: Type.Optional(Type.String()),
              limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
            },
            { additionalProperties: false },
          ),
        },
      },
      async (request, reply) => {
        const query = request.query as { cursor?: string; limit?: number };
        const result = await service.inbox(actorOf(request), companyIdOf(request), {
          cursor: query.cursor,
          limit: query.limit ?? 25,
        });
        return reply.send(result);
      },
    );

    // ----- review decision -----
    const decideSchema = Type.Object(
      {
        reportId: Uuid,
        revision: Type.Integer({ minimum: 1 }),
        contentHash: Type.String({ minLength: 64, maxLength: 64 }),
        decision: Type.Union([
          Type.Literal('ACCEPT_AND_CLOSE'),
          Type.Literal('RETURN_FOR_CORRECTION'),
          Type.Literal('DISPUTE_OPENED'),
        ]),
        remarks: Type.Optional(Type.String({ maxLength: 2000 })),
        idempotencyKey: Type.String({ minLength: 8, maxLength: 80 }),
      },
      { additionalProperties: false },
    );
    app.post(
      '/machinery-allocations/:id/completion-review',
      {
        preHandler: guard,
        preValidation: [strictBody(decideSchema as unknown as JsonSchemaNode)],
        schema: { body: decideSchema },
      },
      async (request, reply) => {
        const { id } = request.params as { id: string };
        const body = request.body as {
          reportId: string;
          revision: number;
          contentHash: string;
          decision: 'ACCEPT_AND_CLOSE' | 'RETURN_FOR_CORRECTION' | 'DISPUTE_OPENED';
          remarks?: string;
          idempotencyKey: string;
        };
        const result = await service.decide(actorOf(request), companyIdOf(request), id, body);
        return reply.code(result.replayed ? 200 : 201).send(result);
      },
    );

    // ----- dispute resolution -----
    const disputeSchema = Type.Object(
      {
        decision: Type.Union([
          Type.Literal('DISPUTE_ACCEPT'),
          Type.Literal('DISPUTE_REQUIRE_CORRECTION'),
        ]),
        remarks: Type.String({ minLength: 10, maxLength: 2000 }),
        idempotencyKey: Type.String({ minLength: 8, maxLength: 80 }),
      },
      { additionalProperties: false },
    );
    app.post(
      '/machinery-allocations/:id/completion-review/dispute-resolve',
      {
        preHandler: guard,
        preValidation: [strictBody(disputeSchema as unknown as JsonSchemaNode)],
        schema: { body: disputeSchema },
      },
      async (request, reply) => {
        const { id } = request.params as { id: string };
        const body = request.body as {
          decision: 'DISPUTE_ACCEPT' | 'DISPUTE_REQUIRE_CORRECTION';
          remarks: string;
          idempotencyKey: string;
        };
        const result = await service.resolveDispute(actorOf(request), companyIdOf(request), id, body);
        return reply.code(201).send(result);
      },
    );

    // ----- delegation -----
    const delegateSchema = Type.Object(
      {
        delegateEmployeeId: Uuid,
        note: Type.Optional(Type.String({ maxLength: 500 })),
      },
      { additionalProperties: false },
    );
    app.post(
      '/machinery-allocations/:id/review-delegates',
      {
        preHandler: guard,
        preValidation: [strictBody(delegateSchema as unknown as JsonSchemaNode)],
        schema: { body: delegateSchema },
      },
      async (request, reply) => {
        const { id } = request.params as { id: string };
        const body = request.body as { delegateEmployeeId: string; note?: string };
        const result = await service.appointDelegate(actorOf(request), companyIdOf(request), id, body);
        return reply.code(result.replayed ? 200 : 201).send(result);
      },
    );

    app.delete(
      '/machinery-allocations/:id/review-delegates/:delegateId',
      { preHandler: guard },
      async (request, reply) => {
        const { id, delegateId } = request.params as { id: string; delegateId: string };
        const result = await service.revokeDelegate(actorOf(request), companyIdOf(request), id, delegateId);
        return reply.send(result);
      },
    );

    // ----- PI/PD replacement appointment (machinery administration) -----
    const replacementSchema = Type.Object(
      {
        delegateEmployeeId: Uuid,
        note: Type.String({ minLength: 10, maxLength: 500 }),
      },
      { additionalProperties: false },
    );
    app.post(
      '/machinery-allocations/:id/review-replacement',
      {
        preHandler: guard,
        preValidation: [strictBody(replacementSchema as unknown as JsonSchemaNode)],
        schema: { body: replacementSchema },
      },
      async (request, reply) => {
        const { id } = request.params as { id: string };
        const body = request.body as { delegateEmployeeId: string; note: string };
        const result = await service.appointReplacement(actorOf(request), companyIdOf(request), id, body);
        return reply.code(201).send(result);
      },
    );

    // ----- closure/return status -----
    app.get(
      '/machinery-allocations/:id/completion-review',
      { preHandler: guard },
      async (request, reply) => {
        const { id } = request.params as { id: string };
        const result = await service.reviewStatus(actorOf(request), companyIdOf(request), id);
        return reply.send(result);
      },
    );
  };
}
