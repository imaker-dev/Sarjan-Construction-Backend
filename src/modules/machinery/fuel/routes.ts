// Diesel/Fuel F1 — HTTP surface.
//
// Every mutation body is strictly validated: additionalProperties false at
// the TypeBox level AND strictBody preValidation recursively rejecting
// unknown keys — framework stripping can never silently drop a mistyped
// field. Every mutation carries expectedVersion (where versioned) and an
// optional idempotencyKey; a replayed command answers { ..., replayed: true }.
//
// Gate pattern per route: MACHINERY_FUEL_READ / MACHINERY_FUEL_MANAGE API
// permission at any scope (route level), then the SERVICE enforces exact
// scope coverage of the storage site + the effective operation at the
// storage's responsible Machinery department. The per-endpoint matrix lives
// in docs/DIESEL-FUEL-F1-API.md.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type } from '@sinclair/typebox';
import { UnauthorizedError, DomainValidationError } from '../../../common/errors/app-error.js';
import { strictBody, type JsonSchemaNode } from '../../../common/http/strict-body.js';
import type { ActorContext } from '../../organization/types.js';
import { PERM_FUEL_MANAGE, PERM_FUEL_READ } from './types.js';
import type { MachineFuelService } from './service.js';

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
const Money = Type.Number({ minimum: 0 });
const Idem = Type.Optional(Type.String({ minLength: 1, maxLength: 120 }));
const MeasurementMethod = Type.Union([
  Type.Literal('DIP_ROD'),
  Type.Literal('GAUGE'),
  Type.Literal('FLOWMETER'),
  Type.Literal('MANUAL_ESTIMATE'),
]);

// ---------------------------------------------------------------------------
// Mutation bodies
// ---------------------------------------------------------------------------

const CreateStorageBody = Type.Object(
  {
    siteId: Uuid,
    departmentId: Uuid,
    code: Type.String({ minLength: 1, maxLength: 40 }),
    name: Type.String({ minLength: 1, maxLength: 200 }),
    locationText: Type.Optional(Type.String({ maxLength: 500 })),
    measuredCapacityLitres: Type.Optional(Litres),
    measurementMethod: Type.Optional(MeasurementMethod),
    calibrationJson: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    lowStockThresholdLitres: Type.Optional(LitresZero),
    lowStockRecoveryLitres: Type.Optional(LitresZero),
    lowStockAlertsEnabled: Type.Optional(Type.Boolean()),
    reminderCadenceMinutes: Type.Optional(Type.Integer({ minimum: 5, maximum: 10080 })),
    reminderMaxCount: Type.Optional(Type.Integer({ minimum: 0, maximum: 100 })),
    idempotencyKey: Idem,
  },
  { additionalProperties: false },
);

const UpdateStorageBody = Type.Object(
  {
    name: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    locationText: Type.Optional(Type.Union([Type.Null(), Type.String({ maxLength: 500 })])),
    measuredCapacityLitres: Type.Optional(Type.Union([Type.Null(), Litres])),
    measurementMethod: Type.Optional(MeasurementMethod),
    calibrationJson: Type.Optional(
      Type.Union([Type.Null(), Type.Record(Type.String(), Type.Unknown())]),
    ),
    lowStockThresholdLitres: Type.Optional(LitresZero),
    lowStockRecoveryLitres: Type.Optional(Type.Union([Type.Null(), LitresZero])),
    lowStockAlertsEnabled: Type.Optional(Type.Boolean()),
    reminderCadenceMinutes: Type.Optional(
      Type.Union([Type.Null(), Type.Integer({ minimum: 5, maximum: 10080 })]),
    ),
    reminderMaxCount: Type.Optional(Type.Integer({ minimum: 0, maximum: 100 })),
    expectedVersion: Type.Integer({ minimum: 0 }),
    idempotencyKey: Idem,
  },
  { additionalProperties: false },
);

const DeactivateBody = Type.Object(
  {
    reason: Type.String({ minLength: 1, maxLength: 500 }),
    expectedVersion: Type.Integer({ minimum: 0 }),
    idempotencyKey: Idem,
  },
  { additionalProperties: false },
);

const ReactivateBody = Type.Object(
  {
    expectedVersion: Type.Integer({ minimum: 0 }),
    idempotencyKey: Idem,
  },
  { additionalProperties: false },
);

const OpeningBody = Type.Object(
  {
    observedQuantityLitres: LitresZero,
    countedAt: IsoDateTime,
    measurementMethod: MeasurementMethod,
    evidenceDocumentIds: Type.Optional(Type.Array(Uuid, { maxItems: 20 })),
    note: Type.Optional(Type.String({ maxLength: 1000 })),
    idempotencyKey: Idem,
  },
  { additionalProperties: false },
);

const ReceiptFields = {
  deliveredAt: IsoDateTime,
  actualQuantityLitres: Litres,
  supplierName: Type.Optional(Type.String({ maxLength: 200 })),
  supplierReference: Type.Optional(Type.String({ maxLength: 120 })),
  challanNumber: Type.Optional(Type.String({ maxLength: 80 })),
  invoiceNumber: Type.Optional(Type.String({ maxLength: 80 })),
  referenceNumber: Type.Optional(Type.String({ maxLength: 80 })),
  statedQuantityLitres: Type.Optional(LitresZero),
  discrepancyNote: Type.Optional(Type.String({ maxLength: 500 })),
  unitPriceInr: Type.Optional(Money),
  totalPriceInr: Type.Optional(Money),
  vehicleRegistration: Type.Optional(Type.String({ maxLength: 40 })),
  receivedFromText: Type.Optional(Type.String({ maxLength: 200 })),
  receiptSlipDocumentIds: Type.Optional(Type.Array(Uuid, { maxItems: 10 })),
  photoDocumentIds: Type.Optional(Type.Array(Uuid, { maxItems: 20 })),
  remarks: Type.Optional(Type.String({ maxLength: 1000 })),
};

const CreateReceiptBody = Type.Object(
  { ...ReceiptFields, idempotencyKey: Idem },
  { additionalProperties: false },
);

const UpdateReceiptBody = Type.Object(
  {
    ...ReceiptFields,
    expectedVersion: Type.Integer({ minimum: 0 }),
    idempotencyKey: Idem,
  },
  { additionalProperties: false },
);

const VersionedBody = Type.Object(
  {
    expectedVersion: Type.Integer({ minimum: 0 }),
    idempotencyKey: Idem,
  },
  { additionalProperties: false },
);

const DiscardReceiptBody = Type.Object(
  {
    expectedVersion: Type.Integer({ minimum: 0 }),
    reason: Type.Optional(Type.String({ maxLength: 1000 })),
    idempotencyKey: Idem,
  },
  { additionalProperties: false },
);

const CountBody = Type.Object(
  {
    countedAt: IsoDateTime,
    observedQuantityLitres: LitresZero,
    measurementMethod: MeasurementMethod,
    evidenceDocumentIds: Type.Optional(Type.Array(Uuid, { maxItems: 20 })),
    note: Type.Optional(Type.String({ maxLength: 1000 })),
    idempotencyKey: Idem,
  },
  { additionalProperties: false },
);

const CountReviewBody = Type.Object(
  {
    outcome: Type.Union([Type.Literal('ACCEPTED'), Type.Literal('REJECTED')]),
    note: Type.Optional(Type.String({ maxLength: 500 })),
    idempotencyKey: Idem,
  },
  { additionalProperties: false },
);

const AdjustmentBody = Type.Object(
  {
    kind: Type.Union([Type.Literal('GAIN'), Type.Literal('LOSS')]),
    quantityLitres: Litres,
    reasonText: Type.String({ minLength: 1, maxLength: 1000 }),
    evidenceDocumentIds: Type.Optional(Type.Array(Uuid, { maxItems: 20 })),
    countId: Type.Optional(Uuid),
    idempotencyKey: Idem,
  },
  { additionalProperties: false },
);

const DecisionBody = Type.Object(
  {
    outcome: Type.Union([Type.Literal('APPROVED'), Type.Literal('REJECTED')]),
    note: Type.Optional(Type.String({ maxLength: 500 })),
    expectedVersion: Type.Integer({ minimum: 0 }),
    idempotencyKey: Idem,
  },
  { additionalProperties: false },
);

const ReversalBody = Type.Object(
  {
    targetLedgerEntryId: Uuid,
    reasonText: Type.String({ minLength: 10, maxLength: 1000 }),
    evidenceDocumentIds: Type.Optional(Type.Array(Uuid, { maxItems: 20 })),
    idempotencyKey: Idem,
  },
  { additionalProperties: false },
);

const CreateTransferBody = Type.Object(
  {
    sourceStorageId: Uuid,
    destinationStorageId: Uuid,
    quantityLitres: Litres,
    reasonText: Type.String({ minLength: 1, maxLength: 1000 }),
    evidenceDocumentIds: Type.Optional(Type.Array(Uuid, { maxItems: 20 })),
    idempotencyKey: Idem,
  },
  { additionalProperties: false },
);

const DispatchBody = Type.Object(
  {
    expectedVersion: Type.Integer({ minimum: 0 }),
    evidenceDocumentIds: Type.Optional(Type.Array(Uuid, { maxItems: 20 })),
    idempotencyKey: Idem,
  },
  { additionalProperties: false },
);

const ReceiveTransferBody = Type.Object(
  {
    receivedQuantityLitres: Litres,
    receivedAt: IsoDateTime,
    evidenceDocumentIds: Type.Optional(Type.Array(Uuid, { maxItems: 20 })),
    note: Type.Optional(Type.String({ maxLength: 1000 })),
    dispute: Type.Optional(Type.Boolean()),
    idempotencyKey: Idem,
  },
  { additionalProperties: false },
);

const ReturnBody = Type.Object(
  {
    returnedQuantityLitres: Litres,
    returnedAt: IsoDateTime,
    evidenceDocumentIds: Type.Optional(Type.Array(Uuid, { maxItems: 20 })),
    note: Type.Optional(Type.String({ maxLength: 1000 })),
    idempotencyKey: Idem,
  },
  { additionalProperties: false },
);

const CloseTransferBody = Type.Object(
  {
    lossAcceptedLitres: Type.Optional(LitresZero),
    lossReasonText: Type.Optional(Type.String({ maxLength: 1000 })),
    evidenceDocumentIds: Type.Optional(Type.Array(Uuid, { maxItems: 20 })),
    closureNote: Type.Optional(Type.String({ maxLength: 500 })),
    expectedVersion: Type.Integer({ minimum: 0 }),
    idempotencyKey: Idem,
  },
  { additionalProperties: false },
);

const CancelTransferBody = Type.Object(
  {
    reason: Type.Optional(Type.String({ maxLength: 500 })),
    expectedVersion: Type.Integer({ minimum: 0 }),
    idempotencyKey: Idem,
  },
  { additionalProperties: false },
);

const SettingsBody = Type.Object(
  {
    directIssueEnabled: Type.Optional(Type.Boolean()),
    totalizerToleranceLitres: Type.Optional(Type.Union([Type.Null(), LitresZero])),
    adjustmentAutoApproveBelowLitres: Type.Optional(Type.Union([Type.Null(), LitresZero])),
    lowStockEmailEnabled: Type.Optional(Type.Boolean()),
    consumptionHourFallbackEnabled: Type.Optional(Type.Boolean()),
    ackWaiverEnabled: Type.Optional(Type.Boolean()),
    expectedVersion: Type.Integer({ minimum: 0 }),
    idempotencyKey: Idem,
  },
  { additionalProperties: false },
);

// ---------------------------------------------------------------------------
// F2 — request / issue / acknowledge / return / dispute bodies
// ---------------------------------------------------------------------------

const FillLevelBody = Type.Object(
  {
    method: Type.Union([
      Type.Literal('MEASURED_LITRES'),
      Type.Literal('GAUGE_LITRES'),
      Type.Literal('VISUAL_PERCENT'),
      Type.Literal('UNKNOWN'),
    ]),
    quantityLitres: Type.Optional(LitresZero),
    percentVisual: Type.Optional(Type.Number({ minimum: 0, maximum: 100 })),
    photoDocumentId: Type.Optional(Uuid),
    measuredAt: Type.Optional(IsoDateTime),
  },
  { additionalProperties: false },
);

const CreateRequestBody = Type.Object(
  {
    storageId: Uuid,
    machineId: Uuid,
    requestedQuantityLitres: Litres,
    purposeText: Type.String({ minLength: 1, maxLength: 500 }),
    neededByAt: Type.Optional(IsoDateTime),
    allocationId: Type.Optional(Uuid),
    draft: Type.Optional(Type.Boolean()),
    idempotencyKey: Idem,
  },
  { additionalProperties: false },
);

const UpdateRequestBody = Type.Object(
  {
    machineId: Type.Optional(Uuid),
    storageId: Type.Optional(Uuid),
    allocationId: Type.Optional(Type.Union([Type.Null(), Uuid])),
    requestedQuantityLitres: Type.Optional(Litres),
    purposeText: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
    neededByAt: Type.Optional(Type.Union([Type.Null(), IsoDateTime])),
    expectedVersion: Type.Integer({ minimum: 0 }),
    idempotencyKey: Idem,
  },
  { additionalProperties: false },
);

const DecideRequestBody = Type.Object(
  {
    decision: Type.Union([
      Type.Literal('APPROVE'),
      Type.Literal('PARTIALLY_APPROVE'),
      Type.Literal('REJECT'),
    ]),
    approvedQuantityLitres: Type.Optional(Litres),
    decisionNote: Type.Optional(Type.String({ maxLength: 500 })),
    expectedVersion: Type.Integer({ minimum: 0 }),
    idempotencyKey: Idem,
  },
  { additionalProperties: false },
);

const CloseRemainderBody = Type.Object(
  {
    reasonText: Type.Optional(Type.String({ maxLength: 500 })),
    expectedVersion: Type.Integer({ minimum: 0 }),
    idempotencyKey: Idem,
  },
  { additionalProperties: false },
);

const PostIssueBody = Type.Object(
  {
    storageId: Uuid,
    requestId: Type.Optional(Uuid),
    machineId: Uuid,
    quantityLitres: Litres,
    dispensedAt: IsoDateTime,
    allocationId: Type.Optional(Uuid),
    recipientEmployeeId: Type.Optional(Uuid),
    recipientNameText: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    operatorEmployeeId: Type.Optional(Uuid),
    hourMeterReading: Type.Optional(Type.Number({ minimum: 0 })),
    hourMeterPhotoDocumentId: Type.Optional(Uuid),
    odometerReading: Type.Optional(Type.Number({ minimum: 0 })),
    odometerPhotoDocumentId: Type.Optional(Uuid),
    preFillLevel: Type.Optional(FillLevelBody),
    postFillLevel: Type.Optional(FillLevelBody),
    fullTankIndicator: Type.Optional(Type.Boolean()),
    fullTankEvidenceDocumentId: Type.Optional(Uuid),
    pumpReference: Type.Optional(Type.String({ maxLength: 80 })),
    totalizerOpeningLitres: Type.Optional(LitresZero),
    totalizerClosingLitres: Type.Optional(LitresZero),
    slipVoucherNumber: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
    photoDocumentIds: Type.Optional(Type.Array(Uuid, { maxItems: 20 })),
    dispenserPhotoDocumentIds: Type.Optional(Type.Array(Uuid, { maxItems: 20 })),
    workLocationText: Type.Optional(Type.String({ maxLength: 200 })),
    geoLatitude: Type.Optional(Type.Number({ minimum: -90, maximum: 90 })),
    geoLongitude: Type.Optional(Type.Number({ minimum: -180, maximum: 180 })),
    remarks: Type.Optional(Type.String({ maxLength: 1000 })),
    directIssueReason: Type.Optional(Type.String({ minLength: 10, maxLength: 500 })),
    offlineCaptured: Type.Optional(Type.Boolean()),
    idempotencyKey: Idem,
  },
  { additionalProperties: false },
);

const AcknowledgeIssueBody = Type.Object(
  {
    outcome: Type.Union([
      Type.Literal('CONFIRMED'),
      Type.Literal('DISPUTED'),
      Type.Literal('WAIVED'),
    ]),
    acknowledgedQuantityLitres: Type.Optional(LitresZero),
    note: Type.Optional(Type.String({ maxLength: 1000 })),
    evidenceDocumentIds: Type.Optional(Type.Array(Uuid, { maxItems: 20 })),
    expectedVersion: Type.Integer({ minimum: 0 }),
    idempotencyKey: Idem,
  },
  { additionalProperties: false },
);

const CreateReturnBody = Type.Object(
  {
    storageId: Uuid,
    kind: Type.Union([Type.Literal('MACHINE_RETURN'), Type.Literal('SUPPLIER_RETURN')]),
    machineId: Type.Optional(Uuid),
    issueId: Type.Optional(Uuid),
    quantityLitres: Litres,
    measuredAt: IsoDateTime,
    measurementMethod: MeasurementMethod,
    reasonText: Type.String({ minLength: 1, maxLength: 500 }),
    evidenceDocumentIds: Type.Optional(Type.Array(Uuid, { maxItems: 20 })),
    maintenanceEpisodeId: Type.Optional(Uuid),
    idempotencyKey: Idem,
  },
  { additionalProperties: false },
);

const ResolveDisputeBody = Type.Object(
  {
    resolution: Type.Union([
      Type.Literal('ADJUSTMENT_LINKED'),
      Type.Literal('REVERSAL_LINKED'),
      Type.Literal('RETURN_LINKED'),
      Type.Literal('NO_STOCK_MOVEMENT'),
    ]),
    linkedAdjustmentId: Type.Optional(Uuid),
    linkedReversalId: Type.Optional(Uuid),
    linkedReturnId: Type.Optional(Uuid),
    resolutionNote: Type.Optional(Type.String({ maxLength: 1000 })),
    expectedVersion: Type.Integer({ minimum: 0 }),
    idempotencyKey: Idem,
  },
  { additionalProperties: false },
);

const AckBody = Type.Object({ idempotencyKey: Idem }, { additionalProperties: false });

// ---------------------------------------------------------------------------

export function machineFuelRoutes(fuelService: MachineFuelService) {
  return async function routes(app: FastifyInstance): Promise<void> {
    const anyScope = (key: string) => [
      app.authenticate,
      app.tenantCompanyGuard,
      app.requireAnyScopePermission(key, companyIdOf),
    ];
    const read = anyScope(PERM_FUEL_READ);
    const manage = anyScope(PERM_FUEL_MANAGE);

    // ---- storage ----------------------------------------------------
    app.post(
      '/machinery/fuel/storages',
      {
        preHandler: manage,
        preValidation: [strictBody(CreateStorageBody as unknown as JsonSchemaNode)],
        schema: { body: CreateStorageBody },
      },
      async (request) => {
        const r = await fuelService.createStorage(
          actorOf(request),
          companyIdOf(request),
          request.body as never,
        );
        return r;
      },
    );

    app.get('/machinery/fuel/storages', { preHandler: read }, async (request) => {
      const q = request.query as Record<string, string | undefined>;
      return fuelService.listStorages(actorOf(request), companyIdOf(request), {
        siteId: q.siteId,
        projectId: q.projectId,
        active: q.active === undefined ? undefined : q.active === 'true',
        cursor: q.cursor,
        limit: q.limit !== undefined ? Number(q.limit) : undefined,
      });
    });

    app.get('/machinery/fuel/storages/:storageId', { preHandler: read }, async (request) => {
      const { storageId } = request.params as { storageId: string };
      return fuelService.getStorage(actorOf(request), companyIdOf(request), storageId);
    });

    app.patch(
      '/machinery/fuel/storages/:storageId',
      {
        preHandler: manage,
        preValidation: [strictBody(UpdateStorageBody as unknown as JsonSchemaNode)],
        schema: { body: UpdateStorageBody },
      },
      async (request) => {
        const { storageId } = request.params as { storageId: string };
        return fuelService.updateStorage(
          actorOf(request),
          companyIdOf(request),
          storageId,
          request.body as never,
        );
      },
    );

    app.post(
      '/machinery/fuel/storages/:storageId/deactivate',
      {
        preHandler: manage,
        preValidation: [strictBody(DeactivateBody as unknown as JsonSchemaNode)],
        schema: { body: DeactivateBody },
      },
      async (request) => {
        const { storageId } = request.params as { storageId: string };
        return fuelService.deactivateStorage(
          actorOf(request),
          companyIdOf(request),
          storageId,
          request.body as never,
        );
      },
    );

    app.post(
      '/machinery/fuel/storages/:storageId/reactivate',
      {
        preHandler: manage,
        preValidation: [strictBody(ReactivateBody as unknown as JsonSchemaNode)],
        schema: { body: ReactivateBody },
      },
      async (request) => {
        const { storageId } = request.params as { storageId: string };
        return fuelService.reactivateStorage(
          actorOf(request),
          companyIdOf(request),
          storageId,
          request.body as never,
        );
      },
    );

    app.post(
      '/machinery/fuel/storages/:storageId/opening-balance',
      {
        preHandler: manage,
        preValidation: [strictBody(OpeningBody as unknown as JsonSchemaNode)],
        schema: { body: OpeningBody },
      },
      async (request) => {
        const { storageId } = request.params as { storageId: string };
        return fuelService.initializeOpening(
          actorOf(request),
          companyIdOf(request),
          storageId,
          request.body as never,
        );
      },
    );

    // ---- positions / ledger / summary --------------------------------
    app.get(
      '/machinery/fuel/storages/:storageId/position',
      { preHandler: read },
      async (request) => {
        const { storageId } = request.params as { storageId: string };
        const q = request.query as Record<string, string | undefined>;
        return fuelService.getPosition(actorOf(request), companyIdOf(request), storageId, {
          asOfSeq: q.asOfSeq !== undefined ? Number(q.asOfSeq) : undefined,
          asOfPostedAt: q.asOfPostedAt,
          asOfObservedAt: q.asOfObservedAt,
        });
      },
    );

    app.get('/machinery/fuel/storages/:storageId/ledger', { preHandler: read }, async (request) => {
      const { storageId } = request.params as { storageId: string };
      const q = request.query as Record<string, string | undefined>;
      return fuelService.listLedger(actorOf(request), companyIdOf(request), storageId, {
        entryType: q.entryType,
        effectiveFrom: q.effectiveFrom,
        effectiveTo: q.effectiveTo,
        cursor: q.cursor,
        limit: q.limit !== undefined ? Number(q.limit) : undefined,
      });
    });

    app.get(
      '/machinery/fuel/storages/:storageId/summary',
      { preHandler: read },
      async (request) => {
        const { storageId } = request.params as { storageId: string };
        const q = request.query as Record<string, string | undefined>;
        return fuelService.getSummary(actorOf(request), companyIdOf(request), storageId, {
          from: q.from,
          to: q.to,
        });
      },
    );

    app.get('/machinery/fuel/ledger-entries/:entryId', { preHandler: read }, async (request) => {
      const { entryId } = request.params as { entryId: string };
      return fuelService.getLedgerEntry(actorOf(request), companyIdOf(request), entryId);
    });

    // ---- receipts -----------------------------------------------------
    app.post(
      '/machinery/fuel/storages/:storageId/receipts',
      {
        preHandler: manage,
        preValidation: [strictBody(CreateReceiptBody as unknown as JsonSchemaNode)],
        schema: { body: CreateReceiptBody },
      },
      async (request) => {
        const { storageId } = request.params as { storageId: string };
        return fuelService.createReceipt(
          actorOf(request),
          companyIdOf(request),
          storageId,
          request.body as never,
        );
      },
    );

    app.get(
      '/machinery/fuel/storages/:storageId/receipts',
      { preHandler: read },
      async (request) => {
        const { storageId } = request.params as { storageId: string };
        const q = request.query as Record<string, string | undefined>;
        return fuelService.listReceipts(actorOf(request), companyIdOf(request), storageId, {
          status: q.status,
          cursor: q.cursor,
          limit: q.limit !== undefined ? Number(q.limit) : undefined,
        });
      },
    );

    app.get('/machinery/fuel/receipts/:receiptId', { preHandler: read }, async (request) => {
      const { receiptId } = request.params as { receiptId: string };
      return fuelService.getReceipt(actorOf(request), companyIdOf(request), receiptId);
    });

    app.patch(
      '/machinery/fuel/receipts/:receiptId',
      {
        preHandler: manage,
        preValidation: [strictBody(UpdateReceiptBody as unknown as JsonSchemaNode)],
        schema: { body: UpdateReceiptBody },
      },
      async (request) => {
        const { receiptId } = request.params as { receiptId: string };
        return fuelService.updateReceipt(
          actorOf(request),
          companyIdOf(request),
          receiptId,
          request.body as never,
        );
      },
    );

    app.post(
      '/machinery/fuel/receipts/:receiptId/post',
      {
        preHandler: manage,
        preValidation: [strictBody(VersionedBody as unknown as JsonSchemaNode)],
        schema: { body: VersionedBody },
      },
      async (request) => {
        const { receiptId } = request.params as { receiptId: string };
        return fuelService.postReceipt(
          actorOf(request),
          companyIdOf(request),
          receiptId,
          request.body as never,
        );
      },
    );

    app.post(
      '/machinery/fuel/receipts/:receiptId/discard',
      {
        preHandler: manage,
        preValidation: [strictBody(DiscardReceiptBody as unknown as JsonSchemaNode)],
        schema: { body: DiscardReceiptBody },
      },
      async (request) => {
        const { receiptId } = request.params as { receiptId: string };
        return fuelService.discardReceipt(
          actorOf(request),
          companyIdOf(request),
          receiptId,
          request.body as never,
        );
      },
    );

    // ---- counts -------------------------------------------------------
    app.post(
      '/machinery/fuel/storages/:storageId/counts',
      {
        preHandler: manage,
        preValidation: [strictBody(CountBody as unknown as JsonSchemaNode)],
        schema: { body: CountBody },
      },
      async (request) => {
        const { storageId } = request.params as { storageId: string };
        return fuelService.recordCount(
          actorOf(request),
          companyIdOf(request),
          storageId,
          request.body as never,
        );
      },
    );

    app.get('/machinery/fuel/storages/:storageId/counts', { preHandler: read }, async (request) => {
      const { storageId } = request.params as { storageId: string };
      const q = request.query as Record<string, string | undefined>;
      return fuelService.listCounts(actorOf(request), companyIdOf(request), storageId, {
        status: q.status,
        cursor: q.cursor,
        limit: q.limit !== undefined ? Number(q.limit) : undefined,
      });
    });

    app.get('/machinery/fuel/counts/:countId', { preHandler: read }, async (request) => {
      const { countId } = request.params as { countId: string };
      return fuelService.getCount(actorOf(request), companyIdOf(request), countId);
    });

    app.post(
      '/machinery/fuel/counts/:countId/review',
      {
        preHandler: manage,
        preValidation: [strictBody(CountReviewBody as unknown as JsonSchemaNode)],
        schema: { body: CountReviewBody },
      },
      async (request) => {
        const { countId } = request.params as { countId: string };
        return fuelService.reviewCount(
          actorOf(request),
          companyIdOf(request),
          countId,
          request.body as never,
        );
      },
    );

    // ---- adjustments --------------------------------------------------
    app.post(
      '/machinery/fuel/storages/:storageId/adjustments',
      {
        preHandler: manage,
        preValidation: [strictBody(AdjustmentBody as unknown as JsonSchemaNode)],
        schema: { body: AdjustmentBody },
      },
      async (request) => {
        const { storageId } = request.params as { storageId: string };
        return fuelService.proposeAdjustment(
          actorOf(request),
          companyIdOf(request),
          storageId,
          request.body as never,
        );
      },
    );

    app.get(
      '/machinery/fuel/storages/:storageId/adjustments',
      { preHandler: read },
      async (request) => {
        const { storageId } = request.params as { storageId: string };
        const q = request.query as Record<string, string | undefined>;
        return fuelService.listAdjustments(actorOf(request), companyIdOf(request), storageId, {
          status: q.status,
          cursor: q.cursor,
          limit: q.limit !== undefined ? Number(q.limit) : undefined,
        });
      },
    );

    app.get('/machinery/fuel/adjustments/:adjustmentId', { preHandler: read }, async (request) => {
      const { adjustmentId } = request.params as { adjustmentId: string };
      return fuelService.getAdjustment(actorOf(request), companyIdOf(request), adjustmentId);
    });

    app.post(
      '/machinery/fuel/adjustments/:adjustmentId/decide',
      {
        preHandler: manage,
        preValidation: [strictBody(DecisionBody as unknown as JsonSchemaNode)],
        schema: { body: DecisionBody },
      },
      async (request) => {
        const { adjustmentId } = request.params as { adjustmentId: string };
        return fuelService.decideAdjustment(
          actorOf(request),
          companyIdOf(request),
          adjustmentId,
          request.body as never,
        );
      },
    );

    // ---- reversals ----------------------------------------------------
    app.post(
      '/machinery/fuel/storages/:storageId/reversals',
      {
        preHandler: manage,
        preValidation: [strictBody(ReversalBody as unknown as JsonSchemaNode)],
        schema: { body: ReversalBody },
      },
      async (request) => {
        const { storageId } = request.params as { storageId: string };
        return fuelService.proposeReversal(
          actorOf(request),
          companyIdOf(request),
          storageId,
          request.body as never,
        );
      },
    );

    app.get(
      '/machinery/fuel/storages/:storageId/reversals',
      { preHandler: read },
      async (request) => {
        const { storageId } = request.params as { storageId: string };
        const q = request.query as Record<string, string | undefined>;
        return fuelService.listReversals(actorOf(request), companyIdOf(request), storageId, {
          status: q.status,
          cursor: q.cursor,
          limit: q.limit !== undefined ? Number(q.limit) : undefined,
        });
      },
    );

    app.get('/machinery/fuel/reversals/:reversalId', { preHandler: read }, async (request) => {
      const { reversalId } = request.params as { reversalId: string };
      return fuelService.getReversal(actorOf(request), companyIdOf(request), reversalId);
    });

    app.post(
      '/machinery/fuel/reversals/:reversalId/decide',
      {
        preHandler: manage,
        preValidation: [strictBody(DecisionBody as unknown as JsonSchemaNode)],
        schema: { body: DecisionBody },
      },
      async (request) => {
        const { reversalId } = request.params as { reversalId: string };
        return fuelService.decideReversal(
          actorOf(request),
          companyIdOf(request),
          reversalId,
          request.body as never,
        );
      },
    );

    // ---- transfers ----------------------------------------------------
    app.post(
      '/machinery/fuel/transfers',
      {
        preHandler: manage,
        preValidation: [strictBody(CreateTransferBody as unknown as JsonSchemaNode)],
        schema: { body: CreateTransferBody },
      },
      async (request) =>
        fuelService.createTransfer(actorOf(request), companyIdOf(request), request.body as never),
    );

    app.get('/machinery/fuel/transfers', { preHandler: read }, async (request) => {
      const q = request.query as Record<string, string | undefined>;
      if (q.storageId === undefined) {
        throw new DomainValidationError(
          'VALIDATION_ERROR',
          'storageId query parameter is required',
        );
      }
      return fuelService.listTransfers(actorOf(request), companyIdOf(request), {
        storageId: q.storageId,
        direction: q.direction as 'IN' | 'OUT' | undefined,
        status: q.status,
        cursor: q.cursor,
        limit: q.limit !== undefined ? Number(q.limit) : undefined,
      });
    });

    app.get('/machinery/fuel/transfers/:transferId', { preHandler: read }, async (request) => {
      const { transferId } = request.params as { transferId: string };
      return fuelService.getTransfer(actorOf(request), companyIdOf(request), transferId);
    });

    app.post(
      '/machinery/fuel/transfers/:transferId/dispatch',
      {
        preHandler: manage,
        preValidation: [strictBody(DispatchBody as unknown as JsonSchemaNode)],
        schema: { body: DispatchBody },
      },
      async (request) => {
        const { transferId } = request.params as { transferId: string };
        return fuelService.dispatchTransfer(
          actorOf(request),
          companyIdOf(request),
          transferId,
          request.body as never,
        );
      },
    );

    app.post(
      '/machinery/fuel/transfers/:transferId/receive',
      {
        preHandler: manage,
        preValidation: [strictBody(ReceiveTransferBody as unknown as JsonSchemaNode)],
        schema: { body: ReceiveTransferBody },
      },
      async (request) => {
        const { transferId } = request.params as { transferId: string };
        return fuelService.receiveTransfer(
          actorOf(request),
          companyIdOf(request),
          transferId,
          request.body as never,
        );
      },
    );

    app.post(
      '/machinery/fuel/transfers/:transferId/return-to-source',
      {
        preHandler: manage,
        preValidation: [strictBody(ReturnBody as unknown as JsonSchemaNode)],
        schema: { body: ReturnBody },
      },
      async (request) => {
        const { transferId } = request.params as { transferId: string };
        return fuelService.returnTransferToSource(
          actorOf(request),
          companyIdOf(request),
          transferId,
          request.body as never,
        );
      },
    );

    app.post(
      '/machinery/fuel/transfers/:transferId/close',
      {
        preHandler: manage,
        preValidation: [strictBody(CloseTransferBody as unknown as JsonSchemaNode)],
        schema: { body: CloseTransferBody },
      },
      async (request) => {
        const { transferId } = request.params as { transferId: string };
        return fuelService.closeTransfer(
          actorOf(request),
          companyIdOf(request),
          transferId,
          request.body as never,
        );
      },
    );

    app.post(
      '/machinery/fuel/transfers/:transferId/cancel',
      {
        preHandler: manage,
        preValidation: [strictBody(CancelTransferBody as unknown as JsonSchemaNode)],
        schema: { body: CancelTransferBody },
      },
      async (request) => {
        const { transferId } = request.params as { transferId: string };
        return fuelService.cancelTransfer(
          actorOf(request),
          companyIdOf(request),
          transferId,
          request.body as never,
        );
      },
    );

    // ---- alerts -------------------------------------------------------
    app.get('/machinery/fuel/alerts', { preHandler: read }, async (request) => {
      const q = request.query as Record<string, string | undefined>;
      return fuelService.listAlertEpisodes(actorOf(request), companyIdOf(request), {
        storageId: q.storageId,
        status: q.status,
        cursor: q.cursor,
        limit: q.limit !== undefined ? Number(q.limit) : undefined,
      });
    });

    app.post(
      '/machinery/fuel/alerts/:episodeId/acknowledge',
      {
        preHandler: read,
        preValidation: [strictBody(AckBody as unknown as JsonSchemaNode)],
        schema: { body: AckBody },
      },
      async (request) => {
        const { episodeId } = request.params as { episodeId: string };
        return fuelService.acknowledgeAlert(actorOf(request), companyIdOf(request), episodeId);
      },
    );

    // ---- sites covered by caller's fuel read scope --------------------
    app.get(
      '/machinery/fuel/sites',
      {
        preHandler: read,
        schema: {
          querystring: Type.Object(
            {
              q: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
            },
            { additionalProperties: false },
          ),
        },
      },
      async (request) =>
        fuelService.listSites(
          actorOf(request),
          companyIdOf(request),
          request.query as { q?: string },
        ),
    );

    // ---- lightweight recipient/operator picker (no EMPLOYEE_READ needed) ---
    app.get(
      '/machinery/fuel/recipients',
      {
        preHandler: read,
        schema: {
          querystring: Type.Object(
            {
              siteId: Type.Optional(Uuid),
              q: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
              limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
              cursor: Type.Optional(Uuid),
            },
            { additionalProperties: false },
          ),
        },
      },
      async (request) =>
        fuelService.listRecipients(
          actorOf(request),
          companyIdOf(request),
          request.query as {
            siteId?: string;
            q?: string;
            limit?: number;
            cursor?: string;
          },
        ),
    );

    // ---- company settings ---------------------------------------------
    app.get('/machinery/fuel/settings', { preHandler: read }, async (request) =>
      fuelService.getCompanySettings(actorOf(request), companyIdOf(request)),
    );

    app.put(
      '/machinery/fuel/settings',
      {
        preHandler: manage,
        preValidation: [strictBody(SettingsBody as unknown as JsonSchemaNode)],
        schema: { body: SettingsBody },
      },
      async (request) =>
        fuelService.updateCompanySettings(
          actorOf(request),
          companyIdOf(request),
          request.body as never,
        ),
    );

    // ==================================================================
    // F2 — machine diesel requests
    // ==================================================================
    app.post(
      '/machinery/fuel/requests',
      {
        preHandler: manage,
        preValidation: [strictBody(CreateRequestBody as unknown as JsonSchemaNode)],
        schema: { body: CreateRequestBody },
      },
      async (request) =>
        fuelService.createRequest(actorOf(request), companyIdOf(request), request.body as never),
    );

    app.get('/machinery/fuel/requests', { preHandler: read }, async (request) => {
      const q = request.query as Record<string, string | undefined>;
      return fuelService.listRequests(actorOf(request), companyIdOf(request), {
        siteId: q.siteId,
        storageId: q.storageId,
        machineId: q.machineId,
        status: q.status,
        mine: q.mine === 'true' ? true : undefined,
        inbox: q.inbox === 'true' ? true : undefined,
        cursor: q.cursor,
        limit: q.limit !== undefined ? Number(q.limit) : undefined,
      });
    });

    app.get('/machinery/fuel/requests/:requestId', { preHandler: read }, async (request) => {
      const { requestId } = request.params as { requestId: string };
      return fuelService.getRequest(actorOf(request), companyIdOf(request), requestId);
    });

    app.patch(
      '/machinery/fuel/requests/:requestId',
      {
        preHandler: manage,
        preValidation: [strictBody(UpdateRequestBody as unknown as JsonSchemaNode)],
        schema: { body: UpdateRequestBody },
      },
      async (request) => {
        const { requestId } = request.params as { requestId: string };
        return fuelService.updateRequest(
          actorOf(request),
          companyIdOf(request),
          requestId,
          request.body as never,
        );
      },
    );

    app.post(
      '/machinery/fuel/requests/:requestId/submit',
      {
        preHandler: manage,
        preValidation: [strictBody(VersionedBody as unknown as JsonSchemaNode)],
        schema: { body: VersionedBody },
      },
      async (request) => {
        const { requestId } = request.params as { requestId: string };
        return fuelService.submitRequest(
          actorOf(request),
          companyIdOf(request),
          requestId,
          request.body as never,
        );
      },
    );

    app.post(
      '/machinery/fuel/requests/:requestId/decide',
      {
        preHandler: manage,
        preValidation: [strictBody(DecideRequestBody as unknown as JsonSchemaNode)],
        schema: { body: DecideRequestBody },
      },
      async (request) => {
        const { requestId } = request.params as { requestId: string };
        return fuelService.decideRequest(
          actorOf(request),
          companyIdOf(request),
          requestId,
          request.body as never,
        );
      },
    );

    app.post(
      '/machinery/fuel/requests/:requestId/cancel',
      {
        preHandler: manage,
        preValidation: [strictBody(VersionedBody as unknown as JsonSchemaNode)],
        schema: { body: VersionedBody },
      },
      async (request) => {
        const { requestId } = request.params as { requestId: string };
        return fuelService.cancelRequest(
          actorOf(request),
          companyIdOf(request),
          requestId,
          request.body as never,
        );
      },
    );

    app.post(
      '/machinery/fuel/requests/:requestId/close-remainder',
      {
        preHandler: manage,
        preValidation: [strictBody(CloseRemainderBody as unknown as JsonSchemaNode)],
        schema: { body: CloseRemainderBody },
      },
      async (request) => {
        const { requestId } = request.params as { requestId: string };
        return fuelService.closeRemainder(
          actorOf(request),
          companyIdOf(request),
          requestId,
          request.body as never,
        );
      },
    );

    // ==================================================================
    // F2 — dispensing (issue + fill), acknowledgement, voucher
    // ==================================================================
    app.post(
      '/machinery/fuel/issues',
      {
        preHandler: manage,
        preValidation: [strictBody(PostIssueBody as unknown as JsonSchemaNode)],
        schema: { body: PostIssueBody },
      },
      async (request) =>
        fuelService.postIssue(actorOf(request), companyIdOf(request), request.body as never),
    );

    app.get('/machinery/fuel/issues/:issueId', { preHandler: read }, async (request) => {
      const { issueId } = request.params as { issueId: string };
      return fuelService.getIssue(actorOf(request), companyIdOf(request), issueId);
    });

    app.get('/machinery/fuel/issues/:issueId/voucher', { preHandler: read }, async (request) => {
      const { issueId } = request.params as { issueId: string };
      return fuelService.getIssueVoucher(actorOf(request), companyIdOf(request), issueId);
    });

    // Acknowledgement is authenticated-only at the route layer: the named
    // recipient/operator self-confirms their own fill; the service enforces
    // the witnessed-recorder path via RECEIPT_CONFIRM when the caller is not
    // the recorded recipient.
    app.post(
      '/machinery/fuel/issues/:issueId/acknowledge',
      {
        preHandler: [app.authenticate, app.tenantCompanyGuard],
        preValidation: [strictBody(AcknowledgeIssueBody as unknown as JsonSchemaNode)],
        schema: { body: AcknowledgeIssueBody },
      },
      async (request) => {
        const { issueId } = request.params as { issueId: string };
        return fuelService.acknowledgeIssue(
          actorOf(request),
          companyIdOf(request),
          issueId,
          request.body as never,
        );
      },
    );

    app.get('/machinery/fuel/storages/:storageId/issues', { preHandler: read }, async (request) => {
      const { storageId } = request.params as { storageId: string };
      const q = request.query as Record<string, string | undefined>;
      return fuelService.listStorageIssues(actorOf(request), companyIdOf(request), storageId, {
        machineId: q.machineId,
        from: q.from,
        to: q.to,
        cursor: q.cursor,
        limit: q.limit !== undefined ? Number(q.limit) : undefined,
      });
    });

    app.get('/machinery/fuel/machines/:machineId/fills', { preHandler: read }, async (request) => {
      const { machineId } = request.params as { machineId: string };
      const q = request.query as Record<string, string | undefined>;
      return fuelService.listMachineFills(actorOf(request), companyIdOf(request), machineId, {
        from: q.from,
        to: q.to,
        cursor: q.cursor,
        limit: q.limit !== undefined ? Number(q.limit) : undefined,
      });
    });

    // ==================================================================
    // F2 — physical returns
    // ==================================================================
    app.post(
      '/machinery/fuel/returns',
      {
        preHandler: manage,
        preValidation: [strictBody(CreateReturnBody as unknown as JsonSchemaNode)],
        schema: { body: CreateReturnBody },
      },
      async (request) =>
        fuelService.createReturn(actorOf(request), companyIdOf(request), request.body as never),
    );

    app.get(
      '/machinery/fuel/storages/:storageId/returns',
      { preHandler: read },
      async (request) => {
        const { storageId } = request.params as { storageId: string };
        const q = request.query as Record<string, string | undefined>;
        return fuelService.listStorageReturns(actorOf(request), companyIdOf(request), storageId, {
          kind: q.kind,
          machineId: q.machineId,
          cursor: q.cursor,
          limit: q.limit !== undefined ? Number(q.limit) : undefined,
        });
      },
    );

    app.get('/machinery/fuel/returns/:returnId', { preHandler: read }, async (request) => {
      const { returnId } = request.params as { returnId: string };
      return fuelService.getReturn(actorOf(request), companyIdOf(request), returnId);
    });

    // ==================================================================
    // F2 — acknowledgement disputes
    // ==================================================================
    app.get('/machinery/fuel/disputes', { preHandler: read }, async (request) => {
      const q = request.query as Record<string, string | undefined>;
      return fuelService.listDisputes(actorOf(request), companyIdOf(request), {
        storageId: q.storageId,
        status: q.status,
        cursor: q.cursor,
        limit: q.limit !== undefined ? Number(q.limit) : undefined,
      });
    });

    app.get('/machinery/fuel/disputes/:disputeId', { preHandler: read }, async (request) => {
      const { disputeId } = request.params as { disputeId: string };
      return fuelService.getDispute(actorOf(request), companyIdOf(request), disputeId);
    });

    app.post(
      '/machinery/fuel/disputes/:disputeId/resolve',
      {
        preHandler: manage,
        preValidation: [strictBody(ResolveDisputeBody as unknown as JsonSchemaNode)],
        schema: { body: ResolveDisputeBody },
      },
      async (request) => {
        const { disputeId } = request.params as { disputeId: string };
        return fuelService.resolveDispute(
          actorOf(request),
          companyIdOf(request),
          disputeId,
          request.body as never,
        );
      },
    );
  };
}
