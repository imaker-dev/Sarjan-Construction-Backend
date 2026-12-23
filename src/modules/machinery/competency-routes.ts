import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type } from '@sinclair/typebox';
import type { ActorContext } from '../organization/types.js';
import type { MachineCompetencyService } from './competency-service.js';
import { COMPETENCY_LEVELS } from './competency-service.js';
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
const CompetencyLiteral = Type.Union(
  COMPETENCY_LEVELS.map((level) => Type.Literal(level)) as [
    ReturnType<typeof Type.Literal>,
    ...ReturnType<typeof Type.Literal>[],
  ],
);

/**
 * Machine-competency applicability routes — the governance surface for the
 * ONLY mechanism by which a qualification proves a competency. Proposal and
 * review are distinct acts by distinct people; evaluation is machine-aware
 * and honest about gaps.
 */
export function machineCompetencyRoutes(service: MachineCompetencyService) {
  return async function routes(app: FastifyInstance): Promise<void> {
    const guard = [app.authenticate, app.tenantCompanyGuard];

    // ----- propose an applicability binding -----
    const proposeSchema = Type.Object(
      {
        employeeId: Uuid,
        competency: CompetencyLiteral,
        categoryId: Type.Optional(Type.Union([Uuid, Type.Null()])),
        machineTypeKey: Type.Optional(Type.Union([Type.String({ maxLength: 80 }), Type.Null()])),
        manufacturerKey: Type.Optional(Type.Union([Type.String({ maxLength: 150 }), Type.Null()])),
        modelKey: Type.Optional(Type.Union([Type.String({ maxLength: 150 }), Type.Null()])),
        employeeDocumentId: Uuid,
        validFrom: Type.String({ format: 'date' }),
        validUntil: Type.Optional(Type.Union([Type.String({ format: 'date' }), Type.Null()])),
        submissionNotes: Type.Optional(Type.String({ maxLength: 500 })),
      },
      { additionalProperties: false },
    );
    app.post(
      '/machinery/competency-applicabilities',
      {
        preHandler: guard,
        preValidation: [strictBody(proposeSchema as unknown as JsonSchemaNode)],
        schema: { body: proposeSchema },
      },
      async (request, reply) => {
        const body = request.body as {
          employeeId: string;
          competency: string;
          categoryId?: string | null;
          machineTypeKey?: string | null;
          manufacturerKey?: string | null;
          modelKey?: string | null;
          employeeDocumentId: string;
          validFrom: string;
          validUntil?: string | null;
          submissionNotes?: string;
        };
        const created = await service.proposeApplicability(
          actorOf(request),
          companyIdOf(request),
          body,
        );
        return reply.code(201).send(created);
      },
    );

    // ----- list applicabilities -----
    app.get(
      '/machinery/competency-applicabilities',
      {
        preHandler: guard,
        schema: {
          querystring: Type.Object(
            {
              employeeId: Type.Optional(Uuid),
              competency: Type.Optional(CompetencyLiteral),
              status: Type.Optional(
                Type.Union([
                  Type.Literal('PENDING_REVIEW'),
                  Type.Literal('APPROVED'),
                  Type.Literal('REJECTED'),
                  Type.Literal('REVOKED'),
                ]),
              ),
              limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
            },
            { additionalProperties: false },
          ),
        },
      },
      async (request) => {
        const query = request.query as {
          employeeId?: string;
          competency?: string;
          status?: string;
          limit?: number;
        };
        const items = await service.listApplicabilities(
          actorOf(request),
          companyIdOf(request),
          query,
        );
        return { items };
      },
    );

    // ----- independent review -----
    const reviewSchema = Type.Object(
      {
        decision: Type.Union([Type.Literal('APPROVED'), Type.Literal('REJECTED')]),
        reason: Type.String({ minLength: 10, maxLength: 500 }),
        expectedVersion: Type.Integer({ minimum: 0 }),
      },
      { additionalProperties: false },
    );
    app.post(
      '/machinery/competency-applicabilities/:id/review',
      {
        preHandler: guard,
        preValidation: [strictBody(reviewSchema as unknown as JsonSchemaNode)],
        schema: {
          body: reviewSchema,
          params: Type.Object({ id: Uuid }, { additionalProperties: false }),
        },
      },
      async (request) => {
        const { id } = request.params as { id: string };
        const body = request.body as {
          decision: 'APPROVED' | 'REJECTED';
          reason: string;
          expectedVersion: number;
        };
        return service.reviewApplicability(actorOf(request), companyIdOf(request), id, body);
      },
    );

    // ----- revocation -----
    const revokeSchema = Type.Object(
      {
        reason: Type.String({ minLength: 10, maxLength: 500 }),
        expectedVersion: Type.Integer({ minimum: 0 }),
      },
      { additionalProperties: false },
    );
    app.post(
      '/machinery/competency-applicabilities/:id/revoke',
      {
        preHandler: guard,
        preValidation: [strictBody(revokeSchema as unknown as JsonSchemaNode)],
        schema: {
          body: revokeSchema,
          params: Type.Object({ id: Uuid }, { additionalProperties: false }),
        },
      },
      async (request) => {
        const { id } = request.params as { id: string };
        const body = request.body as { reason: string; expectedVersion: number };
        return service.revokeApplicability(actorOf(request), companyIdOf(request), id, body);
      },
    );

    // ----- evaluation probe — what the acceptance gate will see -----
    app.get(
      '/machinery/competency-applicabilities/evaluate',
      {
        preHandler: guard,
        schema: {
          querystring: Type.Object(
            {
              employeeId: Uuid,
              machineId: Uuid,
              competency: CompetencyLiteral,
            },
            { additionalProperties: false },
          ),
        },
      },
      async (request) => {
        const query = request.query as {
          employeeId: string;
          machineId: string;
          competency: string;
        };
        const machine = await service.probeMachineContext(companyIdOf(request), query.machineId);
        const evaluation = await service.evaluate(
          companyIdOf(request),
          query.employeeId,
          query.competency,
          machine,
        );
        return { evaluation };
      },
    );
  };
}
