// Diesel/Fuel F3+F4 — HTTP surface for level observations, external fills,
// consumption cycles/reviews/aggregation, and offline reconciliation cases.
// Same gate pattern as the F1/F2 surface: API permission at any scope at the
// route level; exact scope coverage + effective operation enforced inside the
// services. Every mutation is strictly validated and idempotency-aware.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type } from '@sinclair/typebox';
import { UnauthorizedError } from '../../../common/errors/app-error.js';
import { strictBody, type JsonSchemaNode } from '../../../common/http/strict-body.js';
import type { ActorContext } from '../../organization/types.js';
import { PERM_FUEL_MANAGE, PERM_FUEL_READ } from './types.js';
import type { MachineFuelConsumptionService } from './consumption-service.js';
import type { MachineFuelReconciliationService } from './reconciliation-service.js';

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
const Litres = Type.Number({ exclusiveMinimum: 0 });
const LitresZero = Type.Number({ minimum: 0 });
const Idem = Type.Optional(Type.String({ minLength: 1, maxLength: 120 }));

const LevelMethod = Type.Union([
  Type.Literal('MEASURED_LITRES'),
  Type.Literal('GAUGE_LITRES'),
  Type.Literal('VISUAL_PERCENT'),
  Type.Literal('UNKNOWN'),
]);

const LevelPayload = Type.Object(
  {
    method: LevelMethod,
    quantityLitres: Type.Optional(LitresZero),
    percentVisual: Type.Optional(Type.Number({ minimum: 0, maximum: 100 })),
    photoDocumentId: Type.Optional(Uuid),
    measuredAt: Type.Optional(IsoDateTime),
  },
  { additionalProperties: false },
);

const RecordObservationBody = Type.Object(
  {
    method: LevelMethod,
    quantityLitres: Type.Optional(LitresZero),
    percentVisual: Type.Optional(Type.Number({ minimum: 0, maximum: 100 })),
    observedAt: IsoDateTime,
    hourMeterReading: Type.Optional(Type.Number({ minimum: 0 })),
    photoDocumentId: Type.Optional(Uuid),
    evidenceDocumentIds: Type.Optional(Type.Array(Uuid, { maxItems: 10 })),
    notes: Type.Optional(Type.String({ maxLength: 500 })),
    authorEmployeeId: Type.Optional(Uuid),
    idempotencyKey: Idem,
  },
  { additionalProperties: false },
);

const ExternalFillBody = Type.Object(
  {
    sourceType: Type.Union([Type.Literal('EXTERNAL_VENDOR'), Type.Literal('SUPPLIER')]),
    quantityLitres: Litres,
    dispensedAt: IsoDateTime,
    externalVendorText: Type.Optional(Type.String({ maxLength: 200 })),
    externalReferenceText: Type.Optional(Type.String({ maxLength: 80 })),
    recipientEmployeeId: Type.Optional(Uuid),
    recipientNameText: Type.Optional(Type.String({ maxLength: 200 })),
    operatorEmployeeId: Type.Optional(Uuid),
    hourMeterReading: Type.Optional(Type.Number({ minimum: 0 })),
    hourMeterPhotoDocumentId: Type.Optional(Uuid),
    preFillLevel: Type.Optional(LevelPayload),
    postFillLevel: Type.Optional(LevelPayload),
    fullTankIndicator: Type.Optional(Type.Boolean()),
    fullTankEvidenceDocumentId: Type.Optional(Uuid),
    photoDocumentIds: Type.Optional(Type.Array(Uuid, { maxItems: 10 })),
    workLocationText: Type.Optional(Type.String({ maxLength: 200 })),
    remarks: Type.Optional(Type.String({ maxLength: 1000 })),
    idempotencyKey: Idem,
  },
  { additionalProperties: false },
);

const ComputeCycleBody = Type.Object(
  {
    method: Type.Union([
      Type.Literal('MEASURED_BALANCE'),
      Type.Literal('FULL_TO_FULL'),
      Type.Literal('ESTIMATED_OBSERVATION'),
    ]),
    openingObservationId: Type.Optional(Uuid),
    closingObservationId: Type.Optional(Uuid),
    openingFillId: Type.Optional(Uuid),
    closingFillId: Type.Optional(Uuid),
    uncertaintyLabel: Type.Optional(Type.String({ maxLength: 200 })),
    idempotencyKey: Idem,
  },
  { additionalProperties: false },
);

const ReviewCycleBody = Type.Object(
  {
    outcome: Type.Union([Type.Literal('REVIEWED'), Type.Literal('VARIANCE_FLAGGED')]),
    reviewNote: Type.String({ minLength: 10, maxLength: 1000 }),
    idempotencyKey: Idem,
  },
  { additionalProperties: false },
);

const CreateReconciliationBody = Type.Object(
  {
    storageId: Uuid,
    machineId: Uuid,
    quantityLitres: Litres,
    declaredDispensedAt: IsoDateTime,
    declaredPayload: Type.Record(Type.String(), Type.Unknown()),
    reasonText: Type.String({ minLength: 20, maxLength: 1000 }),
    evidenceDocumentIds: Type.Optional(Type.Array(Uuid, { maxItems: 10 })),
    idempotencyKey: Idem,
  },
  { additionalProperties: false },
);

const RetryReconciliationBody = Type.Object(
  { idempotencyKey: Idem },
  { additionalProperties: false },
);

const ResolveReconciliationBody = Type.Object(
  {
    resolution: Type.Union([
      Type.Literal('ADJUSTMENT_RECONCILED'),
      Type.Literal('NO_LONGER_REQUIRED'),
    ]),
    linkedAdjustmentId: Type.Optional(Uuid),
    resolutionNote: Type.String({ minLength: 10, maxLength: 1000 }),
    expectedVersion: Type.Integer({ minimum: 0 }),
    idempotencyKey: Idem,
  },
  { additionalProperties: false },
);

export function machineFuelConsumptionRoutes(
  consumptionService: MachineFuelConsumptionService,
  reconciliationService: MachineFuelReconciliationService,
) {
  return async function routes(app: FastifyInstance): Promise<void> {
    const anyScope = (key: string) => [
      app.authenticate,
      app.tenantCompanyGuard,
      app.requireAnyScopePermission(key, companyIdOf),
    ];
    const read = anyScope(PERM_FUEL_READ);
    const manage = anyScope(PERM_FUEL_MANAGE);

    // ---- level observations ------------------------------------------
    app.post(
      '/machinery/fuel/machines/:machineId/level-observations',
      {
        preHandler: manage,
        preValidation: [strictBody(RecordObservationBody as unknown as JsonSchemaNode)],
        schema: { body: RecordObservationBody },
      },
      async (request) => {
        const { machineId } = request.params as { machineId: string };
        return consumptionService.recordObservation(
          actorOf(request),
          companyIdOf(request),
          machineId,
          request.body as never,
        );
      },
    );

    app.get(
      '/machinery/fuel/machines/:machineId/level-observations',
      { preHandler: read },
      async (request) => {
        const { machineId } = request.params as { machineId: string };
        const q = request.query as Record<string, string | undefined>;
        return consumptionService.listObservations(
          actorOf(request),
          companyIdOf(request),
          machineId,
          {
            from: q.from,
            to: q.to,
            cursor: q.cursor,
            limit: q.limit !== undefined ? Number(q.limit) : undefined,
          },
        );
      },
    );

    // ---- external fills -----------------------------------------------
    app.post(
      '/machinery/fuel/machines/:machineId/external-fills',
      {
        preHandler: manage,
        preValidation: [strictBody(ExternalFillBody as unknown as JsonSchemaNode)],
        schema: { body: ExternalFillBody },
      },
      async (request) => {
        const { machineId } = request.params as { machineId: string };
        return consumptionService.recordExternalFill(
          actorOf(request),
          companyIdOf(request),
          machineId,
          request.body as never,
        );
      },
    );

    // ---- consumption cycles -------------------------------------------
    app.post(
      '/machinery/fuel/machines/:machineId/consumption-cycles',
      {
        preHandler: manage,
        preValidation: [strictBody(ComputeCycleBody as unknown as JsonSchemaNode)],
        schema: { body: ComputeCycleBody },
      },
      async (request) => {
        const { machineId } = request.params as { machineId: string };
        return consumptionService.computeCycle(
          actorOf(request),
          companyIdOf(request),
          machineId,
          request.body as never,
        );
      },
    );

    app.get(
      '/machinery/fuel/machines/:machineId/consumption-cycles',
      { preHandler: read },
      async (request) => {
        const { machineId } = request.params as { machineId: string };
        const q = request.query as Record<string, string | undefined>;
        return consumptionService.listCycles(actorOf(request), companyIdOf(request), machineId, {
          method: q.method,
          currentOnly: q.currentOnly === 'true',
          cursor: q.cursor,
          limit: q.limit !== undefined ? Number(q.limit) : undefined,
        });
      },
    );

    app.get(
      '/machinery/fuel/consumption-cycles/:cycleId',
      { preHandler: read },
      async (request) => {
        const { cycleId } = request.params as { cycleId: string };
        return consumptionService.getCycle(actorOf(request), companyIdOf(request), cycleId);
      },
    );

    app.post(
      '/machinery/fuel/consumption-cycles/:cycleId/review',
      {
        preHandler: manage,
        preValidation: [strictBody(ReviewCycleBody as unknown as JsonSchemaNode)],
        schema: { body: ReviewCycleBody },
      },
      async (request) => {
        const { cycleId } = request.params as { cycleId: string };
        return consumptionService.reviewCycle(
          actorOf(request),
          companyIdOf(request),
          cycleId,
          request.body as never,
        );
      },
    );

    app.get(
      '/machinery/fuel/machines/:machineId/consumption-summary',
      { preHandler: read },
      async (request) => {
        const { machineId } = request.params as { machineId: string };
        const q = request.query as Record<string, string | undefined>;
        return consumptionService.getConsumptionSummary(
          actorOf(request),
          companyIdOf(request),
          machineId,
          {
            from: q.from,
            to: q.to,
            method: q.method,
          },
        );
      },
    );

    // ---- offline reconciliation cases ----------------------------------
    app.post(
      '/machinery/fuel/reconciliation-cases',
      {
        preHandler: manage,
        preValidation: [strictBody(CreateReconciliationBody as unknown as JsonSchemaNode)],
        schema: { body: CreateReconciliationBody },
      },
      async (request) =>
        reconciliationService.createCase(
          actorOf(request),
          companyIdOf(request),
          request.body as never,
        ),
    );

    app.get('/machinery/fuel/reconciliation-cases', { preHandler: read }, async (request) => {
      const q = request.query as Record<string, string | undefined>;
      return reconciliationService.listCases(actorOf(request), companyIdOf(request), {
        status: q.status,
        storageId: q.storageId,
        machineId: q.machineId,
        cursor: q.cursor,
        limit: q.limit !== undefined ? Number(q.limit) : undefined,
      });
    });

    app.get(
      '/machinery/fuel/reconciliation-cases/:caseId',
      { preHandler: read },
      async (request) => {
        const { caseId } = request.params as { caseId: string };
        return reconciliationService.getCase(actorOf(request), companyIdOf(request), caseId);
      },
    );

    app.post(
      '/machinery/fuel/reconciliation-cases/:caseId/retry',
      {
        preHandler: manage,
        preValidation: [strictBody(RetryReconciliationBody as unknown as JsonSchemaNode)],
        schema: { body: RetryReconciliationBody },
      },
      async (request) => {
        const { caseId } = request.params as { caseId: string };
        return reconciliationService.retryCase(
          actorOf(request),
          companyIdOf(request),
          caseId,
          request.body as never,
        );
      },
    );

    app.post(
      '/machinery/fuel/reconciliation-cases/:caseId/resolve',
      {
        preHandler: manage,
        preValidation: [strictBody(ResolveReconciliationBody as unknown as JsonSchemaNode)],
        schema: { body: ResolveReconciliationBody },
      },
      async (request) => {
        const { caseId } = request.params as { caseId: string };
        return reconciliationService.resolveCase(
          actorOf(request),
          companyIdOf(request),
          caseId,
          request.body as never,
        );
      },
    );
  };
}
