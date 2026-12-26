// Machine Booking M3 — reservation (MachineAllocation) surfaces.
//
// Gate: MACHINERY_REQUEST_PORTAL at any scope. The service then enforces
// per-row authority — requester-of-record, or effective
// MACHINERY_ALLOCATION_VIEW at the machinery/requesting department —
// intersected with the caller's API-permission site coverage. Safe
// projected summaries only: codes, machine, departments, interval, state.
// Work details stay behind request read authority.
//
// Cancellation is the machinery-side release of a RESERVED allocation —
// atomic with the linked accepted request's cancellation.
//
// M4 custody lifecycle: handover → start → work-finish → return submission
// → return confirmation, plus release, no-show, extensions, rescheduling,
// and operator assign/reassign/end. Every mutation takes expectedVersion +
// idempotencyKey; every reported event time is distinguishable from the
// server-recorded event row timestamps.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type } from '@sinclair/typebox';
import { UnauthorizedError } from '../../common/errors/app-error.js';
import type { ActorContext } from '../organization/types.js';
import type {
  CustodyDamage,
  CustodyLocation,
  MachineAllocationService,
} from './allocation-service.js';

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

const ListQuery = Type.Object({
  machineId: Type.Optional(Uuid),
  siteId: Type.Optional(Uuid),
  departmentId: Type.Optional(Uuid),
  requestingDepartmentId: Type.Optional(Uuid),
  status: Type.Optional(
    Type.Union([
      Type.Literal('RESERVED'),
      Type.Literal('HANDED_OVER'),
      Type.Literal('IN_USE'),
      Type.Literal('COMPLETED'),
      Type.Literal('CANCELLED'),
      Type.Literal('NO_SHOW'),
      Type.Literal('RELEASED'),
    ]),
  ),
  from: Type.Optional(IsoDateTime),
  to: Type.Optional(IsoDateTime),
  cursor: Type.Optional(Type.String()),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
});

const CancelBody = Type.Object(
  {
    expectedVersion: Type.Integer({ minimum: 0 }),
    reason: Type.String({ minLength: 10, maxLength: 2000 }),
    idempotencyKey: Type.String({ minLength: 1, maxLength: 80 }),
  },
  { additionalProperties: false },
);

const Idempotency = Type.String({ minLength: 1, maxLength: 80 });
const ExpectedVersion = Type.Integer({ minimum: 0 });
const UuidArray = Type.Array(Uuid, { maxItems: 10 });

const LocationSchema = Type.Object(
  {
    zone: Type.Optional(Type.String({ maxLength: 120 })),
    landmark: Type.Optional(Type.String({ maxLength: 200 })),
    gpsLat: Type.Optional(Type.Number({ minimum: -90, maximum: 90 })),
    gpsLng: Type.Optional(Type.Number({ minimum: -180, maximum: 180 })),
    gpsAccuracyM: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
  },
  { additionalProperties: false },
);

const DamageSchema = Type.Object(
  {
    severity: Type.Union([
      Type.Literal('LOW'),
      Type.Literal('MEDIUM'),
      Type.Literal('HIGH'),
      Type.Literal('CRITICAL'),
    ]),
    description: Type.String({ minLength: 5, maxLength: 2000 }),
    itemKey: Type.Optional(Type.String({ maxLength: 120 })),
    immediateAction: Type.Optional(Type.String({ maxLength: 1000 })),
  },
  { additionalProperties: false },
);

const HandoverBody = Type.Object(
  {
    expectedVersion: ExpectedVersion,
    handoverToEmployeeId: Type.Optional(Uuid),
    location: Type.Optional(LocationSchema),
    conditionObservations: Type.Optional(Type.String({ maxLength: 2000 })),
    notes: Type.Optional(Type.String({ maxLength: 1000 })),
    photoDocumentIds: Type.Optional(UuidArray),
    idempotencyKey: Idempotency,
  },
  { additionalProperties: false },
);

const StartBody = Type.Object(
  {
    expectedVersion: ExpectedVersion,
    startedAt: Type.Optional(IsoDateTime),
    remarks: Type.Optional(Type.String({ maxLength: 2000 })),
    photoDocumentIds: Type.Optional(UuidArray),
    idempotencyKey: Idempotency,
  },
  { additionalProperties: false },
);

const WorkFinishBody = Type.Object(
  {
    expectedVersion: ExpectedVersion,
    workFinishedAt: Type.Optional(IsoDateTime),
    description: Type.Optional(Type.String({ maxLength: 2000 })),
    workQuantity: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
    workQuantityUnit: Type.Optional(Type.String({ maxLength: 40 })),
    photoDocumentIds: Type.Optional(UuidArray),
    remarks: Type.Optional(Type.String({ maxLength: 2000 })),
    idempotencyKey: Idempotency,
  },
  { additionalProperties: false },
);

const ReturnSubmitBody = Type.Object(
  {
    expectedVersion: ExpectedVersion,
    returnedAt: Type.Optional(IsoDateTime),
    returnLocation: Type.Optional(LocationSchema),
    conditionObservations: Type.Optional(Type.String({ maxLength: 2000 })),
    damage: Type.Optional(DamageSchema),
    photoDocumentIds: Type.Optional(UuidArray),
    remarks: Type.Optional(Type.String({ maxLength: 2000 })),
    idempotencyKey: Idempotency,
  },
  { additionalProperties: false },
);

const ReturnConfirmBody = Type.Object(
  {
    expectedVersion: ExpectedVersion,
    conditionObservations: Type.Optional(Type.String({ maxLength: 2000 })),
    damage: Type.Optional(DamageSchema),
    photoDocumentIds: Type.Optional(UuidArray),
    remarks: Type.Optional(Type.String({ maxLength: 2000 })),
    idempotencyKey: Idempotency,
  },
  { additionalProperties: false },
);

const ExtensionRequestBody = Type.Object(
  {
    expectedVersion: ExpectedVersion,
    requestedEndAt: IsoDateTime,
    reason: Type.String({ minLength: 5, maxLength: 2000 }),
    idempotencyKey: Idempotency,
  },
  { additionalProperties: false },
);

const ExtensionDecideBody = Type.Object(
  {
    expectedVersion: ExpectedVersion,
    decision: Type.Union([Type.Literal('APPROVED'), Type.Literal('REJECTED')]),
    approvedEndAt: Type.Optional(IsoDateTime),
    reason: Type.Optional(Type.String({ maxLength: 2000 })),
    idempotencyKey: Idempotency,
  },
  { additionalProperties: false },
);

const RescheduleBody = Type.Object(
  {
    expectedVersion: ExpectedVersion,
    newStartAt: IsoDateTime,
    newEndAt: IsoDateTime,
    reason: Type.String({ minLength: 10, maxLength: 2000 }),
    idempotencyKey: Idempotency,
  },
  { additionalProperties: false },
);

const OperatorBody = Type.Object(
  {
    expectedVersion: ExpectedVersion,
    action: Type.Union([
      Type.Literal('ASSIGN'),
      Type.Literal('REASSIGN'),
      Type.Literal('END'),
    ]),
    operatorEmployeeId: Type.Optional(Uuid),
    effectiveAt: Type.Optional(IsoDateTime),
    reason: Type.Optional(Type.String({ maxLength: 1000 })),
    idempotencyKey: Idempotency,
  },
  { additionalProperties: false },
);

const AdjustmentProposeBody = Type.Object(
  {
    proposedStartAt: IsoDateTime,
    proposedEndAt: IsoDateTime,
    reason: Type.String({ minLength: 10, maxLength: 1000 }),
    idempotencyKey: Idempotency,
  },
  { additionalProperties: false },
);

const AdjustmentDecideBody = Type.Object(
  {
    decision: Type.Union([Type.Literal('APPROVED'), Type.Literal('REJECTED')]),
    notes: Type.String({ minLength: 5, maxLength: 1000 }),
    idempotencyKey: Idempotency,
  },
  { additionalProperties: false },
);

export function machineAllocationRoutes(service: MachineAllocationService) {
  return async function routes(app: FastifyInstance) {
    const portal = {
      preHandler: [
        app.authenticate,
        app.tenantCompanyGuard,
        app.requireAnyScopePermission('MACHINERY_REQUEST_PORTAL', companyIdOf),
      ],
    };

    app.get(
      '/machinery-allocations',
      { schema: { querystring: ListQuery }, ...portal },
      async (req) => {
        const q = req.query as {
          machineId?: string;
          siteId?: string;
          departmentId?: string;
          requestingDepartmentId?: string;
          status?: string;
          from?: string;
          to?: string;
          cursor?: string;
          limit?: number;
        };
        return service.list(actorOf(req), companyIdOf(req), {
          machineId: q.machineId,
          siteId: q.siteId,
          departmentId: q.departmentId,
          requestingDepartmentId: q.requestingDepartmentId,
          status: q.status,
          from: q.from !== undefined ? new Date(q.from) : undefined,
          to: q.to !== undefined ? new Date(q.to) : undefined,
          cursor: q.cursor,
          limit: q.limit ?? 50,
        });
      },
    );

    app.get('/machinery-allocations/:id', portal, async (req) => {
      return service.get(
        actorOf(req),
        companyIdOf(req),
        (req.params as { id: string }).id,
      );
    });

    app.get('/machinery-allocations/:id/history', portal, async (req) => {
      return service.history(
        actorOf(req),
        companyIdOf(req),
        (req.params as { id: string }).id,
      );
    });

    app.post(
      '/machinery-allocations/:id/cancel',
      { schema: { body: CancelBody }, ...portal },
      async (req) => {
        const b = req.body as {
          expectedVersion: number;
          reason: string;
          idempotencyKey: string;
        };
        const result = await service.cancel(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          b,
        );
        return { ...result.allocation, replayed: result.replayed };
      },
    );

    const idOf = (req: FastifyRequest) => (req.params as { id: string }).id;
    const spread = (result: { allocation: unknown; replayed: boolean } & Record<string, unknown>) => {
      const { allocation, ...rest } = result;
      return { ...(allocation as object), ...rest };
    };

    app.post(
      '/machinery-allocations/:id/handover',
      { schema: { body: HandoverBody }, ...portal },
      async (req) =>
        spread(
          await service.handover(actorOf(req), companyIdOf(req), idOf(req), {
            ...(req.body as Parameters<MachineAllocationService['handover']>[3]),
          }),
        ),
    );

    app.post(
      '/machinery-allocations/:id/start',
      { schema: { body: StartBody }, ...portal },
      async (req) => {
        const b = req.body as {
          expectedVersion: number;
          startedAt?: string;
          remarks?: string;
          photoDocumentIds?: string[];
          idempotencyKey: string;
        };
        return spread(
          await service.start(actorOf(req), companyIdOf(req), idOf(req), {
            ...b,
            startedAt: b.startedAt !== undefined ? new Date(b.startedAt) : undefined,
          }),
        );
      },
    );

    app.post(
      '/machinery-allocations/:id/work-finish',
      { schema: { body: WorkFinishBody }, ...portal },
      async (req) => {
        const b = req.body as {
          expectedVersion: number;
          workFinishedAt?: string;
          description?: string;
          workQuantity?: number;
          workQuantityUnit?: string;
          photoDocumentIds?: string[];
          remarks?: string;
          idempotencyKey: string;
        };
        return spread(
          await service.workFinish(actorOf(req), companyIdOf(req), idOf(req), {
            ...b,
            workFinishedAt: b.workFinishedAt !== undefined ? new Date(b.workFinishedAt) : undefined,
          }),
        );
      },
    );

    app.post(
      '/machinery-allocations/:id/return',
      { schema: { body: ReturnSubmitBody }, ...portal },
      async (req) => {
        const b = req.body as {
          expectedVersion: number;
          returnedAt?: string;
          returnLocation?: CustodyLocation;
          conditionObservations?: string;
          damage?: CustodyDamage;
          photoDocumentIds?: string[];
          remarks?: string;
          idempotencyKey: string;
        };
        return spread(
          await service.submitReturn(actorOf(req), companyIdOf(req), idOf(req), {
            ...b,
            returnedAt: b.returnedAt !== undefined ? new Date(b.returnedAt) : undefined,
          }),
        );
      },
    );

    app.post(
      '/machinery-allocations/:id/return-confirm',
      { schema: { body: ReturnConfirmBody }, ...portal },
      async (req) =>
        spread(
          await service.confirmReturn(actorOf(req), companyIdOf(req), idOf(req), {
            ...(req.body as Parameters<MachineAllocationService['confirmReturn']>[3]),
          }),
        ),
    );

    app.post(
      '/machinery-allocations/:id/release',
      { schema: { body: CancelBody }, ...portal },
      async (req) =>
        spread(
          await service.release(actorOf(req), companyIdOf(req), idOf(req), {
            ...(req.body as Parameters<MachineAllocationService['release']>[3]),
          }),
        ),
    );

    app.post(
      '/machinery-allocations/:id/no-show',
      { schema: { body: CancelBody }, ...portal },
      async (req) =>
        spread(
          await service.markNoShow(actorOf(req), companyIdOf(req), idOf(req), {
            ...(req.body as Parameters<MachineAllocationService['markNoShow']>[3]),
          }),
        ),
    );

    app.post(
      '/machinery-allocations/:id/extension-request',
      { schema: { body: ExtensionRequestBody }, ...portal },
      async (req) => {
        const b = req.body as {
          expectedVersion: number;
          requestedEndAt: string;
          reason: string;
          idempotencyKey: string;
        };
        return spread(
          await service.requestExtension(actorOf(req), companyIdOf(req), idOf(req), {
            ...b,
            requestedEndAt: new Date(b.requestedEndAt),
          }),
        );
      },
    );

    app.post(
      '/machinery-allocations/:id/extension-decide',
      { schema: { body: ExtensionDecideBody }, ...portal },
      async (req) => {
        const b = req.body as {
          expectedVersion: number;
          decision: 'APPROVED' | 'REJECTED';
          approvedEndAt?: string;
          reason?: string;
          idempotencyKey: string;
        };
        return spread(
          await service.decideExtension(actorOf(req), companyIdOf(req), idOf(req), {
            ...b,
            approvedEndAt: b.approvedEndAt !== undefined ? new Date(b.approvedEndAt) : undefined,
          }),
        );
      },
    );

    app.post(
      '/machinery-allocations/:id/reschedule',
      { schema: { body: RescheduleBody }, ...portal },
      async (req) => {
        const b = req.body as {
          expectedVersion: number;
          newStartAt: string;
          newEndAt: string;
          reason: string;
          idempotencyKey: string;
        };
        return spread(
          await service.reschedule(actorOf(req), companyIdOf(req), idOf(req), {
            ...b,
            newStartAt: new Date(b.newStartAt),
            newEndAt: new Date(b.newEndAt),
          }),
        );
      },
    );

    app.post(
      '/machinery-allocations/:id/operator',
      { schema: { body: OperatorBody }, ...portal },
      async (req) => {
        const b = req.body as {
          expectedVersion: number;
          action: 'ASSIGN' | 'REASSIGN' | 'END';
          operatorEmployeeId?: string;
          effectiveAt?: string;
          reason?: string;
          idempotencyKey: string;
        };
        return spread(
          await service.changeOperator(actorOf(req), companyIdOf(req), idOf(req), {
            ...b,
            effectiveAt: b.effectiveAt !== undefined ? new Date(b.effectiveAt) : undefined,
          }),
        );
      },
    );

    // ----- M6 — machinery-initiated slot adjustments -----
    app.post(
      '/machinery-allocations/:id/adjustments',
      { schema: { body: AdjustmentProposeBody }, ...portal },
      async (req, reply) => {
        const b = req.body as {
          proposedStartAt: string;
          proposedEndAt: string;
          reason: string;
          idempotencyKey: string;
        };
        const result = await service.proposeAdjustment(actorOf(req), companyIdOf(req), idOf(req), {
          ...b,
          proposedStartAt: new Date(b.proposedStartAt),
          proposedEndAt: new Date(b.proposedEndAt),
        });
        return reply.code(result.replayed ? 200 : 201).send(result);
      },
    );

    app.post(
      '/machinery-allocations/:id/adjustments/:adjustmentId/consent',
      { ...portal },
      async (req) => {
        const { adjustmentId } = req.params as { id: string; adjustmentId: string };
        return service.consentAdjustment(actorOf(req), companyIdOf(req), idOf(req), adjustmentId);
      },
    );

    app.post(
      '/machinery-allocations/:id/adjustments/:adjustmentId/decide',
      { schema: { body: AdjustmentDecideBody }, ...portal },
      async (req) => {
        const { adjustmentId } = req.params as { id: string; adjustmentId: string };
        const b = req.body as { decision: 'APPROVED' | 'REJECTED'; notes: string; idempotencyKey: string };
        return service.decideAdjustment(actorOf(req), companyIdOf(req), idOf(req), adjustmentId, b);
      },
    );

    app.get(
      '/machinery-allocations/:id/adjustments',
      { ...portal },
      async (req) => service.listAdjustments(actorOf(req), companyIdOf(req), idOf(req)),
    );
  };
}
