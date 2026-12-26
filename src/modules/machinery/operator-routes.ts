// Machine Work Evidence M6 — operator registry routes. All mutations are
// TypeBox-strict; list reads expose the PUBLIC tier only regardless of
// caller authority — detail reads tier live by current sensitive-view
// authority.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type } from '@sinclair/typebox';
import type { ActorContext } from '../organization/types.js';
import type { MachineOperatorService } from './operator-service.js';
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
const DateOnly = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' });
const Nullable = <T extends ReturnType<typeof Type.String>>(schema: T) =>
  Type.Union([schema, Type.Null()]);

export function machineOperatorRoutes(service: MachineOperatorService) {
  return async function routes(app: FastifyInstance): Promise<void> {
    const guard = [app.authenticate, app.tenantCompanyGuard, app.requireAnyScopePermission('MACHINERY_REQUEST_PORTAL', companyIdOf)];

    // ----- register (or re-onboard) an existing employee as operator -----
    const registerSchema = Type.Object(
      {
        employeeId: Uuid,
        dateOfBirth: Type.Optional(DateOnly),
        currentAddress: Type.Optional(Type.String({ maxLength: 500 })),
        permanentAddress: Type.Optional(Type.String({ maxLength: 500 })),
        profilePhotoDocumentId: Type.Optional(Uuid),
        experienceStartDate: Type.Optional(DateOnly),
        notes: Type.Optional(Type.String({ maxLength: 1000 })),
      },
      { additionalProperties: false },
    );
    app.post(
      '/machinery-operators',
      {
        preHandler: guard,
        preValidation: [strictBody(registerSchema as unknown as JsonSchemaNode)],
        schema: { body: registerSchema },
      },
      async (request, reply) => {
        const body = request.body as {
          employeeId: string;
          dateOfBirth?: string;
          currentAddress?: string;
          permanentAddress?: string;
          profilePhotoDocumentId?: string;
          experienceStartDate?: string;
          notes?: string;
        };
        const result = await service.register(actorOf(request), companyIdOf(request), body);
        return reply.code(result.created ? 201 : 200).send(result);
      },
    );

    // ----- list (PUBLIC tier) -----
    app.get(
      '/machinery-operators',
      {
        preHandler: guard,
        schema: {
          querystring: Type.Object(
            {
              q: Type.Optional(Type.String({ maxLength: 100 })),
              eligibility: Type.Optional(
                Type.Union([Type.Literal('ACTIVE'), Type.Literal('INACTIVE')]),
              ),
              cursor: Type.Optional(Type.String()),
              limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
            },
            { additionalProperties: false },
          ),
        },
      },
      async (request, reply) => {
        const query = request.query as {
          q?: string;
          eligibility?: string;
          cursor?: string;
          limit?: number;
        };
        const result = await service.list(actorOf(request), companyIdOf(request), {
          q: query.q,
          eligibility: query.eligibility,
          cursor: query.cursor,
          limit: query.limit ?? 25,
        });
        return reply.send(result);
      },
    );

    // ----- detail (live-tiered) -----
    app.get(
      '/machinery-operators/:employeeId',
      {
        preHandler: guard,
        schema: { params: Type.Object({ employeeId: Uuid }, { additionalProperties: false }) },
      },
      async (request, reply) => {
        const { employeeId } = request.params as { employeeId: string };
        const result = await service.get(actorOf(request), companyIdOf(request), employeeId);
        return reply.send(result);
      },
    );

    // ----- update registry fields -----
    const updateSchema = Type.Object(
      {
        dateOfBirth: Type.Optional(Nullable(DateOnly)),
        currentAddress: Type.Optional(Nullable(Type.String({ maxLength: 500 }))),
        permanentAddress: Type.Optional(Nullable(Type.String({ maxLength: 500 }))),
        profilePhotoDocumentId: Type.Optional(Nullable(Uuid)),
        experienceStartDate: Type.Optional(Nullable(DateOnly)),
        notes: Type.Optional(Nullable(Type.String({ maxLength: 1000 }))),
        expectedVersion: Type.Integer({ minimum: 0 }),
      },
      { additionalProperties: false },
    );
    app.patch(
      '/machinery-operators/:employeeId',
      {
        preHandler: guard,
        preValidation: [strictBody(updateSchema as unknown as JsonSchemaNode)],
        schema: { body: updateSchema },
      },
      async (request, reply) => {
        const { employeeId } = request.params as { employeeId: string };
        const body = request.body as {
          dateOfBirth?: string | null;
          currentAddress?: string | null;
          permanentAddress?: string | null;
          profilePhotoDocumentId?: string | null;
          experienceStartDate?: string | null;
          notes?: string | null;
          expectedVersion: number;
        };
        const result = await service.update(actorOf(request), companyIdOf(request), employeeId, body);
        return reply.send(result);
      },
    );

    // ----- company-wide eligibility -----
    const eligibilitySchema = Type.Object(
      {
        eligibility: Type.Union([Type.Literal('ACTIVE'), Type.Literal('INACTIVE')]),
        reason: Type.String({ minLength: 10, maxLength: 500 }),
        expectedVersion: Type.Integer({ minimum: 0 }),
      },
      { additionalProperties: false },
    );
    app.post(
      '/machinery-operators/:employeeId/eligibility',
      {
        preHandler: guard,
        preValidation: [strictBody(eligibilitySchema as unknown as JsonSchemaNode)],
        schema: { body: eligibilitySchema },
      },
      async (request, reply) => {
        const { employeeId } = request.params as { employeeId: string };
        const body = request.body as {
          eligibility: 'ACTIVE' | 'INACTIVE';
          reason: string;
          expectedVersion: number;
        };
        const result = await service.setEligibility(actorOf(request), companyIdOf(request), employeeId, body);
        return reply.send(result);
      },
    );

    // ----- per-site suspension / reinstatement -----
    const siteActionSchema = Type.Object(
      {
        siteId: Uuid,
        reason: Type.String({ minLength: 10, maxLength: 500 }),
      },
      { additionalProperties: false },
    );
    app.post(
      '/machinery-operators/:employeeId/site-suspension',
      {
        preHandler: guard,
        preValidation: [strictBody(siteActionSchema as unknown as JsonSchemaNode)],
        schema: { body: siteActionSchema },
      },
      async (request, reply) => {
        const { employeeId } = request.params as { employeeId: string };
        const body = request.body as { siteId: string; reason: string };
        const result = await service.suspendAtSite(actorOf(request), companyIdOf(request), employeeId, body);
        return reply.code(201).send(result);
      },
    );
    app.post(
      '/machinery-operators/:employeeId/site-reinstatement',
      {
        preHandler: guard,
        preValidation: [strictBody(siteActionSchema as unknown as JsonSchemaNode)],
        schema: { body: siteActionSchema },
      },
      async (request, reply) => {
        const { employeeId } = request.params as { employeeId: string };
        const body = request.body as { siteId: string; reason: string };
        const result = await service.reinstateAtSite(actorOf(request), companyIdOf(request), employeeId, body);
        return reply.send(result);
      },
    );

    // ----- assignment history -----
    app.get(
      '/machinery-operators/:employeeId/history',
      {
        preHandler: guard,
        schema: {
          params: Type.Object({ employeeId: Uuid }, { additionalProperties: false }),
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
        const { employeeId } = request.params as { employeeId: string };
        const query = request.query as { cursor?: string; limit?: number };
        const result = await service.history(actorOf(request), companyIdOf(request), employeeId, {
          cursor: query.cursor,
          limit: query.limit ?? 25,
        });
        return reply.send(result);
      },
    );
  };
}
