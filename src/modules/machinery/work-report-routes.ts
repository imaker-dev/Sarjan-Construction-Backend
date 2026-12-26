// Machine Work Evidence M6 — pre-work/completion report routes plus meter
// reset exception endpoints. Strict TypeBox bodies throughout; mutations
// carry idempotency keys; reads are safe projections.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type } from '@sinclair/typebox';
import type { ActorContext } from '../organization/types.js';
import type { MachineWorkReportService } from './work-report-service.js';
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
const DecimalString = Type.String({ pattern: '^\\d+(\\.\\d+)?$' });

const PhotoEntry = Type.Object(
  {
    documentId: Uuid,
    caption: Type.Optional(Type.String({ maxLength: 200 })),
  },
  { additionalProperties: false },
);

const FuelObservation = Type.Object(
  {
    level: Type.Optional(Type.Number({ minimum: 0 })),
    unit: Type.Optional(Type.String({ maxLength: 30 })),
    method: Type.Union([
      Type.Literal('VISUAL_PERCENT'),
      Type.Literal('GAUGE'),
      Type.Literal('MEASURED_LITRES'),
    ]),
  },
  { additionalProperties: false },
);

const FluidObservation = Type.Object(
  {
    level: Type.Optional(Type.String({ maxLength: 40 })),
    condition: Type.Optional(Type.String({ maxLength: 200 })),
    notes: Type.Optional(Type.String({ maxLength: 500 })),
  },
  { additionalProperties: false },
);

const DamageObservation = Type.Object(
  {
    itemKey: Type.Optional(Type.String({ maxLength: 80 })),
    severity: Type.Union([
      Type.Literal('LOW'),
      Type.Literal('MEDIUM'),
      Type.Literal('HIGH'),
      Type.Literal('CRITICAL'),
    ]),
    description: Type.String({ minLength: 10, maxLength: 2000 }),
    immediateAction: Type.Optional(Type.String({ maxLength: 500 })),
    photoDocumentIds: Type.Optional(Type.Array(Uuid, { maxItems: 10 })),
  },
  { additionalProperties: false },
);

const IssueEntry = Type.Object(
  {
    description: Type.String({ minLength: 5, maxLength: 1000 }),
    unresolved: Type.Boolean(),
  },
  { additionalProperties: false },
);

/** Shared observation payload — kind-specific requiredness is enforced
 *  server-side against the pinned policy, not here. */
const ObservationPayload = Type.Object(
  {
    observedAt: Type.Optional(Type.String({ format: 'date-time' })),
    workLocationText: Type.Optional(Type.String({ maxLength: 500 })),
    gpsLat: Type.Optional(Type.Number({ minimum: -90, maximum: 90 })),
    gpsLng: Type.Optional(Type.Number({ minimum: -180, maximum: 180 })),
    sitePhotos: Type.Optional(Type.Array(PhotoEntry, { maxItems: 20 })),
    conditionPhotos: Type.Optional(Type.Array(PhotoEntry, { maxItems: 20 })),
    hourMeterReading: Type.Optional(Type.Union([DecimalString, Type.Null()])),
    hourMeterUnit: Type.Optional(Type.String({ maxLength: 20 })),
    hourMeterPhotoDocumentId: Type.Optional(Type.Union([Uuid, Type.Null()])),
    odometerReading: Type.Optional(Type.Union([DecimalString, Type.Null()])),
    odometerUnit: Type.Optional(Type.String({ maxLength: 20 })),
    odometerPhotoDocumentId: Type.Optional(Type.Union([Uuid, Type.Null()])),
    engineOilObservation: Type.Optional(Type.Union([FluidObservation, Type.Null()])),
    hydraulicOilObservation: Type.Optional(Type.Union([FluidObservation, Type.Null()])),
    coolantObservation: Type.Optional(Type.Union([FluidObservation, Type.Null()])),
    fuelObservation: Type.Optional(Type.Union([FuelObservation, Type.Null()])),
    damageObservations: Type.Optional(Type.Union([Type.Array(DamageObservation, { maxItems: 10 }), Type.Null()])),
    workDescription: Type.Optional(Type.String({ maxLength: 2000 })),
    completedQuantity: Type.Optional(Type.Union([DecimalString, Type.Null()])),
    completedQuantityUnit: Type.Optional(Type.String({ maxLength: 30 })),
    completionState: Type.Optional(
      Type.Union([Type.Literal('COMPLETE'), Type.Literal('PARTIAL'), Type.Literal('NO_WORK')]),
    ),
    issues: Type.Optional(Type.Union([Type.Array(IssueEntry, { maxItems: 20 }), Type.Null()])),
    remarks: Type.Optional(Type.String({ maxLength: 2000 })),
    supportingDocumentIds: Type.Optional(Type.Array(Uuid, { maxItems: 25 })),
    contributorEmployeeIds: Type.Optional(Type.Array(Uuid, { maxItems: 10 })),
  },
  { additionalProperties: false },
);

// Flat object schema — Type.Intersect emits allOf branches whose
// additionalProperties:false claws reject the merged shape, so the submit
// schema is the observation properties plus the idempotency key in ONE
// object. Same rule for every mutation payload in this surface.
const SubmitPayload = Type.Object(
  {
    ...ObservationPayload.properties,
    idempotencyKey: Type.String({ minLength: 8, maxLength: 80 }),
  },
  { additionalProperties: false },
);

export function machineWorkReportRoutes(service: MachineWorkReportService) {
  return async function routes(app: FastifyInstance): Promise<void> {
    const guard = [app.authenticate, app.tenantCompanyGuard, app.requireAnyScopePermission('MACHINERY_REQUEST_PORTAL', companyIdOf)];

    for (const [segment, kind] of [
      ['pre-work-report', 'PRE_WORK'],
      ['completion-report', 'COMPLETION'],
    ] as const) {
      // ----- create or replace the draft -----
      app.put(
        `/machinery-allocations/:id/${segment}`,
        {
          preHandler: guard,
          preValidation: [strictBody(ObservationPayload as unknown as JsonSchemaNode)],
          schema: { body: ObservationPayload },
        },
        async (request, reply) => {
          const { id } = request.params as { id: string };
          const body = request.body as Record<string, unknown>;
          const result = await service.upsertDraft(
            actorOf(request),
            companyIdOf(request),
            id,
            kind,
            body,
          );
          return reply.send(result);
        },
      );

      // ----- submit (immutable revision append) -----
      app.post(
        `/machinery-allocations/:id/${segment}/submit`,
        {
          preHandler: guard,
          preValidation: [strictBody(SubmitPayload as unknown as JsonSchemaNode)],
          schema: { body: SubmitPayload },
        },
        async (request, reply) => {
          const { id } = request.params as { id: string };
          const body = request.body as Record<string, unknown> & { idempotencyKey: string };
          const result = await service.submit(
            actorOf(request),
            companyIdOf(request),
            id,
            kind,
            body,
          );
          return reply.code(result.replayed ? 200 : 201).send(result);
        },
      );

      // ----- read with revision history -----
      app.get(
        `/machinery-allocations/:id/${segment}`,
        { preHandler: guard },
        async (request, reply) => {
          const { id } = request.params as { id: string };
          const result = await service.get(actorOf(request), companyIdOf(request), id, kind);
          return reply.send(result);
        },
      );
    }

    // ----- meter reset exceptions -----
    const proposeResetSchema = Type.Object(
      {
        meterType: Type.Union([Type.Literal('HOUR_METER'), Type.Literal('ODOMETER')]),
        reason: Type.String({ minLength: 10, maxLength: 1000 }),
        newBaselineReading: DecimalString,
        evidenceDocumentIds: Type.Optional(Type.Array(Uuid, { maxItems: 10 })),
      },
      { additionalProperties: false },
    );
    app.post(
      '/machines/:id/meter-reset-exceptions',
      {
        preHandler: guard,
        preValidation: [strictBody(proposeResetSchema as unknown as JsonSchemaNode)],
        schema: { body: proposeResetSchema },
      },
      async (request, reply) => {
        const { id: machineId } = request.params as { id: string };
        const body = request.body as {
          meterType: 'HOUR_METER' | 'ODOMETER';
          reason: string;
          newBaselineReading: string;
          evidenceDocumentIds?: string[];
        };
        const result = await service.proposeMeterReset(actorOf(request), companyIdOf(request), machineId, body);
        return reply.code(201).send(result);
      },
    );

    const decideResetSchema = Type.Object(
      {
        decision: Type.Union([Type.Literal('APPROVED'), Type.Literal('REJECTED')]),
        notes: Type.String({ minLength: 5, maxLength: 1000 }),
      },
      { additionalProperties: false },
    );
    app.post(
      '/machinery/meter-reset-exceptions/:id/decide',
      {
        preHandler: guard,
        preValidation: [strictBody(decideResetSchema as unknown as JsonSchemaNode)],
        schema: { body: decideResetSchema },
      },
      async (request, reply) => {
        const { id } = request.params as { id: string };
        const body = request.body as { decision: 'APPROVED' | 'REJECTED'; notes: string };
        const result = await service.decideMeterReset(actorOf(request), companyIdOf(request), id, body);
        return reply.send(result);
      },
    );
  };
}
