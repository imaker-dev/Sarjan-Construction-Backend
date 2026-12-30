// Machine Work Evidence M6 — operator registry routes. All mutations are
// TypeBox-strict; list reads expose the PUBLIC tier only regardless of
// caller authority — detail reads tier live by current sensitive-view
// authority.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type } from '@sinclair/typebox';
import type { ActorContext } from '../organization/types.js';
import type { MachineOperatorService, ManagedRegistrationInput } from './operator-service.js';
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
    const guard = [
      app.authenticate,
      app.tenantCompanyGuard,
      app.requireAnyScopePermission('MACHINERY_REQUEST_PORTAL', companyIdOf),
    ];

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

    // ----- register a managed (account-less) operator -----
    // One atomic call: worker identity (principalId NULL forever), managing
    // department membership, operator profile, sourcing engagement,
    // document links, audit + notification. No login can ever be created.
    const operatorDocumentSchema = Type.Object(
      {
        documentId: Uuid,
        documentType: Type.String({ minLength: 1, maxLength: 40 }),
        title: Type.String({ minLength: 1, maxLength: 200 }),
        documentNumber: Type.Optional(Type.String({ maxLength: 100 })),
        issuingAuthority: Type.Optional(Type.String({ maxLength: 200 })),
        issueDate: Type.Optional(DateOnly),
        expiryDate: Type.Optional(DateOnly),
      },
      { additionalProperties: false },
    );
    const managedRegisterSchema = Type.Object(
      {
        displayName: Type.String({ minLength: 1, maxLength: 200 }),
        employeeCode: Type.Optional(Type.String({ minLength: 1, maxLength: 40 })),
        engagementType: Type.Union([
          Type.Literal('DIRECT_EMPLOYEE'),
          Type.Literal('CONTRACTOR_WORKER'),
          Type.Literal('DAILY_WAGE'),
          Type.Literal('APPRENTICE'),
          Type.Literal('CONSULTANT'),
          Type.Literal('OTHER'),
        ]),
        designation: Type.Optional(Type.String({ maxLength: 100 })),
        tradeCategory: Type.Optional(Type.String({ maxLength: 100 })),
        joiningDate: Type.Optional(DateOnly),
        contactPhone: Type.Optional(Type.String({ maxLength: 30 })),
        contactEmail: Type.Optional(Type.String({ format: 'email', maxLength: 320 })),
        emergencyContactName: Type.Optional(Type.String({ maxLength: 150 })),
        emergencyContactPhone: Type.Optional(Type.String({ maxLength: 30 })),
        dateOfBirth: Type.Optional(DateOnly),
        currentAddress: Type.Optional(Type.String({ maxLength: 500 })),
        permanentAddress: Type.Optional(Type.String({ maxLength: 500 })),
        profilePhotoDocumentId: Type.Optional(Uuid),
        experienceStartDate: Type.Optional(DateOnly),
        notes: Type.Optional(Type.String({ maxLength: 1000 })),
        managingDepartmentId: Uuid,
        siteId: Uuid,
        sourceKind: Type.Union([
          Type.Literal('COMPANY_EMPLOYED'),
          Type.Literal('INDEPENDENT_HIRE'),
          Type.Literal('MACHINE_SUPPLIED'),
          Type.Literal('CONTRACTOR_SUPPLIED'),
        ]),
        contractorId: Type.Optional(Uuid),
        providerId: Type.Optional(Uuid),
        machineId: Type.Optional(Uuid),
        engagementStartDate: Type.Optional(DateOnly),
        engagementEndDate: Type.Optional(DateOnly),
        remarks: Type.Optional(Type.String({ maxLength: 1000 })),
        documents: Type.Optional(Type.Array(operatorDocumentSchema, { maxItems: 20 })),
        idempotencyKey: Type.String({ minLength: 8, maxLength: 80 }),
      },
      { additionalProperties: false },
    );
    app.post(
      '/machinery-operators/managed',
      {
        preHandler: guard,
        preValidation: [strictBody(managedRegisterSchema as unknown as JsonSchemaNode)],
        schema: { body: managedRegisterSchema },
      },
      async (request, reply) => {
        const body = request.body as ManagedRegistrationInput;
        const result = await service.registerManaged(actorOf(request), companyIdOf(request), body);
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
              workerClass: Type.Optional(
                Type.Union([Type.Literal('STANDARD'), Type.Literal('MANAGED_WORKER')]),
              ),
              sourceKind: Type.Optional(
                Type.Union([
                  Type.Literal('COMPANY_EMPLOYED'),
                  Type.Literal('INDEPENDENT_HIRE'),
                  Type.Literal('MACHINE_SUPPLIED'),
                  Type.Literal('CONTRACTOR_SUPPLIED'),
                ]),
              ),
              siteId: Type.Optional(Uuid),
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
          workerClass?: string;
          sourceKind?: string;
          siteId?: string;
          cursor?: string;
          limit?: number;
        };
        const result = await service.list(actorOf(request), companyIdOf(request), {
          q: query.q,
          eligibility: query.eligibility,
          workerClass: query.workerClass,
          sourceKind: query.sourceKind,
          siteId: query.siteId,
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
        displayName: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
        engagementType: Type.Optional(
          Nullable(
            Type.Union([
              Type.Literal('DIRECT_EMPLOYEE'),
              Type.Literal('CONTRACTOR_WORKER'),
              Type.Literal('DAILY_WAGE'),
              Type.Literal('APPRENTICE'),
              Type.Literal('CONSULTANT'),
              Type.Literal('OTHER'),
            ]),
          ),
        ),
        designation: Type.Optional(Nullable(Type.String({ maxLength: 100 }))),
        tradeCategory: Type.Optional(Nullable(Type.String({ maxLength: 100 }))),
        joiningDate: Type.Optional(Nullable(DateOnly)),
        contactPhone: Type.Optional(Nullable(Type.String({ maxLength: 30 }))),
        contactEmail: Type.Optional(Nullable(Type.String({ format: 'email', maxLength: 320 }))),
        emergencyContactName: Type.Optional(Nullable(Type.String({ maxLength: 150 }))),
        emergencyContactPhone: Type.Optional(Nullable(Type.String({ maxLength: 30 }))),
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
          displayName?: string;
          engagementType?: string | null;
          designation?: string | null;
          tradeCategory?: string | null;
          joiningDate?: string | null;
          contactPhone?: string | null;
          contactEmail?: string | null;
          emergencyContactName?: string | null;
          emergencyContactPhone?: string | null;
          dateOfBirth?: string | null;
          currentAddress?: string | null;
          permanentAddress?: string | null;
          profilePhotoDocumentId?: string | null;
          experienceStartDate?: string | null;
          notes?: string | null;
          expectedVersion: number;
        };
        const result = await service.update(
          actorOf(request),
          companyIdOf(request),
          employeeId,
          body,
        );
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
        const result = await service.setEligibility(
          actorOf(request),
          companyIdOf(request),
          employeeId,
          body,
        );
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
        const result = await service.suspendAtSite(
          actorOf(request),
          companyIdOf(request),
          employeeId,
          body,
        );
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
        const result = await service.reinstateAtSite(
          actorOf(request),
          companyIdOf(request),
          employeeId,
          body,
        );
        return reply.send(result);
      },
    );

    // ----- sourcing / engagement history (append-only) -----
    app.get(
      '/machinery-operators/:employeeId/engagements',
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
        const result = await service.listEngagements(
          actorOf(request),
          companyIdOf(request),
          employeeId,
          {
            cursor: query.cursor,
            limit: query.limit ?? 25,
          },
        );
        return reply.send(result);
      },
    );

    const engagementSchema = Type.Object(
      {
        sourceKind: Type.Union([
          Type.Literal('COMPANY_EMPLOYED'),
          Type.Literal('INDEPENDENT_HIRE'),
          Type.Literal('MACHINE_SUPPLIED'),
          Type.Literal('CONTRACTOR_SUPPLIED'),
        ]),
        contractorId: Type.Optional(Uuid),
        providerId: Type.Optional(Uuid),
        machineId: Type.Optional(Uuid),
        managingDepartmentId: Uuid,
        siteId: Uuid,
        engagementStartDate: Type.Optional(DateOnly),
        engagementEndDate: Type.Optional(DateOnly),
        remarks: Type.Optional(Type.String({ maxLength: 1000 })),
        supersedeReason: Type.Optional(Type.String({ minLength: 5, maxLength: 500 })),
      },
      { additionalProperties: false },
    );
    app.post(
      '/machinery-operators/:employeeId/engagements',
      {
        preHandler: guard,
        preValidation: [strictBody(engagementSchema as unknown as JsonSchemaNode)],
        schema: {
          params: Type.Object({ employeeId: Uuid }, { additionalProperties: false }),
          body: engagementSchema,
        },
      },
      async (request, reply) => {
        const { employeeId } = request.params as { employeeId: string };
        const body = request.body as Parameters<typeof service.recordEngagement>[3];
        const result = await service.recordEngagement(
          actorOf(request),
          companyIdOf(request),
          employeeId,
          body,
        );
        return reply.code(201).send(result);
      },
    );

    const closeEngagementSchema = Type.Object(
      { closeReason: Type.String({ minLength: 5, maxLength: 500 }) },
      { additionalProperties: false },
    );
    app.post(
      '/machinery-operators/:employeeId/engagements/:engagementId/close',
      {
        preHandler: guard,
        preValidation: [strictBody(closeEngagementSchema as unknown as JsonSchemaNode)],
        schema: {
          params: Type.Object(
            { employeeId: Uuid, engagementId: Uuid },
            { additionalProperties: false },
          ),
          body: closeEngagementSchema,
        },
      },
      async (request, reply) => {
        const { employeeId, engagementId } = request.params as {
          employeeId: string;
          engagementId: string;
        };
        const body = request.body as { closeReason: string };
        const result = await service.closeEngagement(
          actorOf(request),
          companyIdOf(request),
          employeeId,
          engagementId,
          body,
        );
        return reply.send(result);
      },
    );

    // ----- work-derived hours: allocation-level segments -----
    app.get(
      '/machinery-operators/:employeeId/work-history',
      {
        preHandler: guard,
        schema: {
          params: Type.Object({ employeeId: Uuid }, { additionalProperties: false }),
          querystring: Type.Object(
            {
              from: Type.Optional(DateOnly),
              to: Type.Optional(DateOnly),
              cursor: Type.Optional(Type.String()),
              limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
            },
            { additionalProperties: false },
          ),
        },
      },
      async (request, reply) => {
        const { employeeId } = request.params as { employeeId: string };
        const query = request.query as {
          from?: string;
          to?: string;
          cursor?: string;
          limit?: number;
        };
        const result = await service.workHistory(
          actorOf(request),
          companyIdOf(request),
          employeeId,
          {
            from: query.from,
            to: query.to,
            cursor: query.cursor,
            limit: query.limit ?? 25,
          },
        );
        return reply.send(result);
      },
    );

    // ----- work-derived daily/period summary -----
    app.get(
      '/machinery-operators/:employeeId/work-summary',
      {
        preHandler: guard,
        schema: {
          params: Type.Object({ employeeId: Uuid }, { additionalProperties: false }),
          querystring: Type.Object(
            {
              from: DateOnly,
              to: DateOnly,
            },
            { additionalProperties: false },
          ),
        },
      },
      async (request, reply) => {
        const { employeeId } = request.params as { employeeId: string };
        const query = request.query as { from: string; to: string };
        const result = await service.workSummary(
          actorOf(request),
          companyIdOf(request),
          employeeId,
          {
            from: query.from,
            to: query.to,
          },
        );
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
