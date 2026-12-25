// Machine Health B3 — clearance surface: external examinations, maintenance
// episodes, hold release, return to service, derived readiness, and machine
// health history. Strict bodies, server-owned fields absent from every
// schema, and no operational shortcut exists anywhere in this surface:
// every state change flows through its authorized workflow.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type } from '@sinclair/typebox';
import type { ActorContext } from '../../organization/types.js';
import type { MachineClearanceService } from './clearance-service.js';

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
const IdempotencyKey = Type.String({ minLength: 8, maxLength: 80 });

interface JsonSchemaNode {
  type?: string;
  properties?: Record<string, JsonSchemaNode>;
  items?: JsonSchemaNode;
  anyOf?: JsonSchemaNode[];
  additionalProperties?: boolean;
}

function collectUnknownKeys(
  schema: JsonSchemaNode,
  value: unknown,
  path: string,
  out: string[],
): void {
  if (value === null || typeof value !== 'object') return;
  if (schema.anyOf) {
    const branch = schema.anyOf.find((b) => b.type === 'object' || b.properties) ?? schema.anyOf[0];
    if (branch) collectUnknownKeys(branch, value, path, out);
    return;
  }
  if (Array.isArray(value)) {
    const itemSchema = schema.items;
    if (itemSchema) {
      value.forEach((entry, i) => {
        collectUnknownKeys(itemSchema, entry, `${path}[${i}]`, out);
      });
    }
    return;
  }
  const properties = schema.properties;
  if (!properties) return;
  for (const key of Object.keys(value)) {
    const childSchema = properties[key];
    if (childSchema === undefined) {
      out.push(`${path}.${key}`);
      continue;
    }
    collectUnknownKeys(childSchema, (value as Record<string, unknown>)[key], `${path}.${key}`, out);
  }
}

const strictBody = (schema: JsonSchemaNode) => {
  return async (req: FastifyRequest): Promise<void> => {
    if (req.body == null || typeof req.body !== 'object') return;
    const unknown: string[] = [];
    collectUnknownKeys(schema, req.body, 'body', unknown);
    if (unknown.length > 0) {
      const err = new Error(
        `unknown or server-owned fields are rejected: ${unknown.slice(0, 10).join(', ')}`,
      ) as Error & { code?: string; statusCode?: number };
      err.code = 'UNKNOWN_FIELD';
      err.statusCode = 400;
      throw err;
    }
  };
};

const MachineParams = Type.Object({ machineId: Uuid });
const ExamParams = Type.Object({ machineId: Uuid, examinationId: Uuid });
const HoldParams = Type.Object({ machineId: Uuid, holdId: Uuid });
const HoldRequestParams = Type.Object({ machineId: Uuid, holdId: Uuid, requestId: Uuid });
const EpisodeParams = Type.Object({ machineId: Uuid, episodeId: Uuid });
const RtsParams = Type.Object({ machineId: Uuid, requestId: Uuid });

const PaginationQuery = Type.Object(
  {
    cursor: Type.Optional(Uuid),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  },
  { additionalProperties: false },
);

const HistoryQuery = Type.Object(
  {
    cursor: Type.Optional(Type.String({ maxLength: 40 })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
    kinds: Type.Optional(
      Type.Array(
        Type.Union([
          Type.Literal('INSPECTION'),
          Type.Literal('DAMAGE'),
          Type.Literal('EXAMINATION'),
          Type.Literal('HOLD'),
          Type.Literal('PLACEMENT'),
          Type.Literal('EPISODE'),
          Type.Literal('RETURN_TO_SERVICE'),
        ]),
        { minItems: 1, maxItems: 7 },
      ),
    ),
  },
  { additionalProperties: false },
);

const SubmitExaminationBody = Type.Object(
  {
    idempotencyKey: IdempotencyKey,
    examinationType: Type.String({ minLength: 1, maxLength: 60 }),
    agencyName: Type.String({ minLength: 2, maxLength: 200 }),
    examinerName: Type.String({ minLength: 2, maxLength: 200 }),
    examinerQualification: Type.Optional(Type.String({ maxLength: 300 })),
    examinerAccreditation: Type.Optional(Type.String({ maxLength: 300 })),
    qualificationDocumentIds: Type.Optional(Type.Array(Uuid, { minItems: 1, maxItems: 10 })),
    reportNumber: Type.String({ minLength: 2, maxLength: 120 }),
    certificateNumber: Type.Optional(Type.String({ maxLength: 120 })),
    examinationAt: Type.String({ format: 'date-time' }),
    nextDueAt: Type.Optional(Type.String({ format: 'date-time' })),
    expiryAt: Type.Optional(Type.String({ format: 'date-time' })),
    examinationScope: Type.Optional(Type.String({ maxLength: 2000 })),
    referencedStandard: Type.Optional(Type.String({ maxLength: 200 })),
    result: Type.Union([
      Type.Literal('PASS'),
      Type.Literal('PASS_WITH_CONDITIONS'),
      Type.Literal('FAIL'),
      Type.Literal('LIMITED'),
    ]),
    limitations: Type.Optional(Type.String({ maxLength: 2000 })),
    defectsSummary: Type.Optional(Type.String({ maxLength: 4000 })),
    requiredFollowUp: Type.Optional(Type.String({ maxLength: 2000 })),
    documentIds: Type.Optional(Type.Array(Uuid, { minItems: 1, maxItems: 20 })),
    attachmentDescription: Type.Optional(Type.String({ maxLength: 1000 })),
    supersedesExaminationId: Type.Optional(Uuid),
  },
  { additionalProperties: false },
);

const VerifyExaminationBody = Type.Object(
  {
    decision: Type.Union([Type.Literal('VERIFIED'), Type.Literal('REJECTED')]),
    notes: Type.String({ minLength: 10, maxLength: 4000 }),
  },
  { additionalProperties: false },
);

const OpenEpisodeBody = Type.Object(
  {
    idempotencyKey: IdempotencyKey,
    reason: Type.String({ minLength: 10, maxLength: 2000 }),
    damageReportId: Type.Optional(Uuid),
    safetyHoldId: Type.Optional(Uuid),
    placementId: Type.Optional(Uuid),
  },
  { additionalProperties: false },
);

const RepairEvidenceBody = Type.Object(
  {
    expectedVersion: Type.Integer({ minimum: 1 }),
    repairEvidenceDocumentIds: Type.Array(Uuid, { minItems: 1, maxItems: 20 }),
    repairNotes: Type.Optional(Type.String({ maxLength: 4000 })),
  },
  { additionalProperties: false },
);

const CloseEpisodeBody = Type.Object(
  {
    expectedVersion: Type.Integer({ minimum: 1 }),
    closeNotes: Type.String({ minLength: 10, maxLength: 4000 }),
  },
  { additionalProperties: false },
);

const HoldReleaseRequestBody = Type.Object(
  {
    idempotencyKey: IdempotencyKey,
    reason: Type.String({ minLength: 10, maxLength: 2000 }),
    evidenceDocumentIds: Type.Optional(Type.Array(Uuid, { minItems: 1, maxItems: 20 })),
  },
  { additionalProperties: false },
);

const DecisionBody = Type.Object(
  {
    decision: Type.Union([Type.Literal('ACCEPTED'), Type.Literal('REJECTED')]),
    notes: Type.String({ minLength: 10, maxLength: 4000 }),
  },
  { additionalProperties: false },
);

const ExamRequirementBody = Type.Object(
  {
    idempotencyKey: IdempotencyKey,
    examinationType: Type.String({ minLength: 2, maxLength: 60 }),
    categoryId: Type.Optional(Uuid),
    blockingForReadiness: Type.Boolean(),
    defaultValidityMonths: Type.Optional(Type.Integer({ minimum: 1, maximum: 240 })),
  },
  { additionalProperties: false },
);

const RequirementParams = Type.Object({ requirementId: Uuid });

const RtsRequestBody = Type.Object(
  {
    idempotencyKey: IdempotencyKey,
    reason: Type.String({ minLength: 10, maxLength: 2000 }),
    evidenceDocumentIds: Type.Optional(Type.Array(Uuid, { minItems: 1, maxItems: 20 })),
  },
  { additionalProperties: false },
);

export function machineClearanceRoutes(service: MachineClearanceService) {
  return async function routes(app: FastifyInstance): Promise<void> {
    app.addHook('preHandler', app.authenticate);
    app.addHook('preHandler', app.tenantCompanyGuard);

    // ---------------------------------------------------------------
    // Examination requirements — company examination policy configuration
    // ---------------------------------------------------------------
    app.post(
      '/machinery/examination-requirements',
      {
        schema: { body: ExamRequirementBody },
        preValidation: strictBody(ExamRequirementBody as unknown as JsonSchemaNode),
      },
      async (request) =>
        service.createExaminationRequirement(
          actorOf(request),
          companyIdOf(request),
          request.body as never,
        ),
    );
    app.get('/machinery/examination-requirements', async (request) =>
      service.listExaminationRequirements(actorOf(request), companyIdOf(request)),
    );
    app.post(
      '/machinery/examination-requirements/:requirementId/deactivate',
      { schema: { params: RequirementParams } },
      async (request) =>
        service.deactivateExaminationRequirement(
          actorOf(request),
          companyIdOf(request),
          (request.params as { requirementId: string }).requirementId,
        ),
    );

    // ---------------------------------------------------------------
    // External examinations
    // ---------------------------------------------------------------
    app.post(
      '/machines/:machineId/external-examinations',
      {
        schema: { params: MachineParams, body: SubmitExaminationBody },
        preValidation: strictBody(SubmitExaminationBody as unknown as JsonSchemaNode),
      },
      async (request) =>
        service.submitExamination(
          actorOf(request),
          companyIdOf(request),
          (request.params as { machineId: string }).machineId,
          request.body as never,
        ),
    );
    app.get(
      '/machines/:machineId/external-examinations',
      { schema: { params: MachineParams, querystring: PaginationQuery } },
      async (request) =>
        service.listExaminations(
          actorOf(request),
          companyIdOf(request),
          (request.params as { machineId: string }).machineId,
          request.query as never,
        ),
    );
    app.post(
      '/machines/:machineId/external-examinations/:examinationId/verify',
      {
        schema: { params: ExamParams, body: VerifyExaminationBody },
        preValidation: strictBody(VerifyExaminationBody as unknown as JsonSchemaNode),
      },
      async (request) => {
        const params = request.params as { machineId: string; examinationId: string };
        return service.verifyExamination(
          actorOf(request),
          companyIdOf(request),
          params.machineId,
          params.examinationId,
          request.body as never,
        );
      },
    );

    // ---------------------------------------------------------------
    // Maintenance episodes
    // ---------------------------------------------------------------
    app.post(
      '/machines/:machineId/maintenance-episodes',
      {
        schema: { params: MachineParams, body: OpenEpisodeBody },
        preValidation: strictBody(OpenEpisodeBody as unknown as JsonSchemaNode),
      },
      async (request) =>
        service.openMaintenanceEpisode(
          actorOf(request),
          companyIdOf(request),
          (request.params as { machineId: string }).machineId,
          request.body as never,
        ),
    );
    app.get(
      '/machines/:machineId/maintenance-episodes',
      { schema: { params: MachineParams, querystring: PaginationQuery } },
      async (request) =>
        service.listMaintenanceEpisodes(
          actorOf(request),
          companyIdOf(request),
          (request.params as { machineId: string }).machineId,
          request.query as never,
        ),
    );
    app.post(
      '/machines/:machineId/maintenance-episodes/:episodeId/repair-evidence',
      {
        schema: { params: EpisodeParams, body: RepairEvidenceBody },
        preValidation: strictBody(RepairEvidenceBody as unknown as JsonSchemaNode),
      },
      async (request) => {
        const params = request.params as { machineId: string; episodeId: string };
        return service.submitRepairEvidence(
          actorOf(request),
          companyIdOf(request),
          params.machineId,
          params.episodeId,
          request.body as never,
        );
      },
    );
    app.post(
      '/machines/:machineId/maintenance-episodes/:episodeId/close',
      {
        schema: { params: EpisodeParams, body: CloseEpisodeBody },
        preValidation: strictBody(CloseEpisodeBody as unknown as JsonSchemaNode),
      },
      async (request) => {
        const params = request.params as { machineId: string; episodeId: string };
        return service.closeMaintenanceEpisode(
          actorOf(request),
          companyIdOf(request),
          params.machineId,
          params.episodeId,
          request.body as never,
        );
      },
    );

    // ---------------------------------------------------------------
    // Hold release — request + independent countersigned decision
    // ---------------------------------------------------------------
    app.post(
      '/machines/:machineId/holds/:holdId/release-requests',
      {
        schema: { params: HoldParams, body: HoldReleaseRequestBody },
        preValidation: strictBody(HoldReleaseRequestBody as unknown as JsonSchemaNode),
      },
      async (request) => {
        const params = request.params as { machineId: string; holdId: string };
        return service.requestHoldRelease(
          actorOf(request),
          companyIdOf(request),
          params.machineId,
          params.holdId,
          request.body as never,
        );
      },
    );
    app.get(
      '/machines/:machineId/holds/:holdId/release-requests',
      { schema: { params: HoldParams } },
      async (request) => {
        const params = request.params as { machineId: string; holdId: string };
        return service.listHoldReleaseRequests(
          actorOf(request),
          companyIdOf(request),
          params.machineId,
          params.holdId,
        );
      },
    );
    app.post(
      '/machines/:machineId/holds/:holdId/release-requests/:requestId/decide',
      {
        schema: { params: HoldRequestParams, body: DecisionBody },
        preValidation: strictBody(DecisionBody as unknown as JsonSchemaNode),
      },
      async (request) => {
        const params = request.params as { machineId: string; holdId: string; requestId: string };
        return service.decideHoldRelease(
          actorOf(request),
          companyIdOf(request),
          params.machineId,
          params.holdId,
          params.requestId,
          request.body as never,
        );
      },
    );

    // ---------------------------------------------------------------
    // Return to service — request + authorized decision
    // ---------------------------------------------------------------
    app.post(
      '/machines/:machineId/return-to-service/requests',
      {
        schema: { params: MachineParams, body: RtsRequestBody },
        preValidation: strictBody(RtsRequestBody as unknown as JsonSchemaNode),
      },
      async (request) =>
        service.requestReturnToService(
          actorOf(request),
          companyIdOf(request),
          (request.params as { machineId: string }).machineId,
          request.body as never,
        ),
    );
    app.get(
      '/machines/:machineId/return-to-service/requests',
      { schema: { params: MachineParams, querystring: PaginationQuery } },
      async (request) =>
        service.listReturnToServiceRequests(
          actorOf(request),
          companyIdOf(request),
          (request.params as { machineId: string }).machineId,
          request.query as never,
        ),
    );
    app.post(
      '/machines/:machineId/return-to-service/requests/:requestId/decide',
      {
        schema: { params: RtsParams, body: DecisionBody },
        preValidation: strictBody(DecisionBody as unknown as JsonSchemaNode),
      },
      async (request) => {
        const params = request.params as { machineId: string; requestId: string };
        return service.decideReturnToService(
          actorOf(request),
          companyIdOf(request),
          params.machineId,
          params.requestId,
          request.body as never,
        );
      },
    );

    // ---------------------------------------------------------------
    // Derived readiness + operational history
    // ---------------------------------------------------------------
    app.get(
      '/machines/:machineId/readiness',
      { schema: { params: MachineParams } },
      async (request) =>
        service.readinessEndpoint(
          actorOf(request),
          companyIdOf(request),
          (request.params as { machineId: string }).machineId,
        ),
    );
    app.get(
      '/machines/:machineId/health-history',
      { schema: { params: MachineParams, querystring: HistoryQuery } },
      async (request) =>
        service.machineHealthHistory(
          actorOf(request),
          companyIdOf(request),
          (request.params as { machineId: string }).machineId,
          request.query as never,
        ),
    );
  };
}
