// Machine Booking M2+M3 — requester workflow and Machinery review routes.
//
// Gate: MACHINERY_REQUEST_PORTAL at any scope (same least-privilege portal
// key as availability browse). The service then enforces the requester
// operation at the requesting department for every requester mutation,
// ownership for writes, and the review operation at the routed Machinery
// department for every decision — plus requester/decider separation.
//
// Lifecycle (M2): create draft -> edit (DRAFT only) -> submit -> track ->
// cancel. Review surface (M3): inbox, review-start, accept, reject, hold,
// resume, clarification request/respond, alternative proposal/consent.
// Acceptance produces a RESERVED allocation — no custody endpoints exist
// here (M4+).
//
// PATCH semantics: omitted field = unchanged, null = clear, value = set.
// expectedVersion + idempotencyKey guard every mutation; a replayed command
// answers { ..., replayed: true }.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type } from '@sinclair/typebox';
import { UnauthorizedError } from '../../common/errors/app-error.js';
import type { ActorContext } from '../organization/types.js';
import type { MachineRequestService, RequestPayloadInput } from './request-service.js';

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

const SelectionMode = Type.Union([Type.Literal('MACHINE'), Type.Literal('CATEGORY')]);
const Purpose = Type.Union([
  Type.Literal('FOUNDATION_WORK'),
  Type.Literal('EARTHWORK'),
  Type.Literal('MATERIAL_HANDLING'),
  Type.Literal('LIFTING'),
  Type.Literal('TRANSPORT'),
  Type.Literal('CONCRETE_WORK'),
  Type.Literal('MAINTENANCE_SUPPORT'),
  Type.Literal('OTHER'),
]);
const Priority = Type.Union([
  Type.Literal('LOW'),
  Type.Literal('NORMAL'),
  Type.Literal('HIGH'),
  Type.Literal('URGENT'),
]);
const Status = Type.Union([
  Type.Literal('DRAFT'),
  Type.Literal('SUBMITTED'),
  Type.Literal('CANCELLED'),
  Type.Literal('UNDER_REVIEW'),
  Type.Literal('ON_HOLD'),
  Type.Literal('CLARIFICATION_REQUIRED'),
  Type.Literal('ALTERNATIVE_PROPOSED'),
  Type.Literal('ACCEPTED'),
  Type.Literal('REJECTED'),
  Type.Literal('EXPIRED'),
]);

/** Typed requirement payloads — arbitrary JSON is not a contract. */
const CapacityRequirement = Type.Object(
  {
    capacityValue: Type.Number({ exclusiveMinimum: 0 }),
    capacityUnit: Type.String({ minLength: 1, maxLength: 40 }),
  },
  { additionalProperties: false },
);
const AttachmentRequirement = Type.Object(
  {
    items: Type.Array(
      Type.Object(
        {
          attachmentTypeKey: Type.String({ minLength: 1, maxLength: 80 }),
          count: Type.Integer({ minimum: 1, maximum: 50 }),
        },
        { additionalProperties: false },
      ),
      { maxItems: 20 },
    ),
  },
  { additionalProperties: false },
);

// Null first: ajv coercion would otherwise turn `null` into '' (string
// branch wins), silently breaking null-clearing PATCH semantics.
const NullableString = (max: number) =>
  Type.Union([Type.Null(), Type.String({ maxLength: max })]);
const NullableNumber = Type.Union([Type.Null(), Type.Number()]);
const NullableInt = Type.Union([Type.Null(), Type.Integer()]);
const NullableUuid = Type.Union([Type.Null(), Uuid]);

/** Full create contract. */
const CreateBody = Type.Object(
  {
    siteId: Uuid,
    requestingDepartmentId: Uuid,
    selectionMode: SelectionMode,
    machineId: Type.Optional(Uuid),
    categoryId: Type.Optional(Uuid),
    machineryDepartmentId: Type.Optional(Uuid),
    workTitle: Type.String({ minLength: 1, maxLength: 200 }),
    workDescription: Type.Optional(NullableString(2000)),
    purpose: Purpose,
    purposeDetails: Type.Optional(NullableString(500)),
    requestedStartAt: IsoDateTime,
    requestedEndAt: IsoDateTime,
    estimatedProductiveMinutes: Type.Optional(NullableInt),
    workZone: Type.Optional(NullableString(120)),
    workBlock: Type.Optional(NullableString(120)),
    workFloor: Type.Optional(NullableString(60)),
    workLandmark: Type.Optional(NullableString(200)),
    gpsLat: Type.Optional(NullableNumber),
    gpsLng: Type.Optional(NullableNumber),
    gpsAccuracyM: Type.Optional(NullableNumber),
    workQuantity: Type.Optional(NullableNumber),
    workQuantityUnit: Type.Optional(NullableString(40)),
    capacityRequirement: Type.Optional(Type.Union([CapacityRequirement, Type.Null()])),
    attachmentRequirement: Type.Optional(Type.Union([AttachmentRequirement, Type.Null()])),
    operatorRequired: Type.Optional(Type.Boolean()),
    responsibleEmployeeId: Type.Optional(NullableUuid),
    supervisorEmployeeId: Type.Optional(NullableUuid),
    priority: Type.Optional(Priority),
    justification: Type.Optional(NullableString(1000)),
    attachmentDocumentIds: Type.Optional(Type.Array(Uuid, { maxItems: 10 })),
    remarks: Type.Optional(NullableString(2000)),
    idempotencyKey: Type.String({ minLength: 1, maxLength: 80 }),
  },
  { additionalProperties: false },
);

/** PATCH contract — every field optional; null clears, omitted keeps. */
const PatchBody = Type.Object(
  {
    siteId: Type.Optional(Uuid),
    requestingDepartmentId: Type.Optional(Uuid),
    selectionMode: Type.Optional(SelectionMode),
    machineId: Type.Optional(NullableUuid),
    categoryId: Type.Optional(NullableUuid),
    machineryDepartmentId: Type.Optional(NullableUuid),
    workTitle: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    workDescription: Type.Optional(NullableString(2000)),
    purpose: Type.Optional(Purpose),
    purposeDetails: Type.Optional(NullableString(500)),
    requestedStartAt: Type.Optional(IsoDateTime),
    requestedEndAt: Type.Optional(IsoDateTime),
    estimatedProductiveMinutes: Type.Optional(NullableInt),
    workZone: Type.Optional(NullableString(120)),
    workBlock: Type.Optional(NullableString(120)),
    workFloor: Type.Optional(NullableString(60)),
    workLandmark: Type.Optional(NullableString(200)),
    gpsLat: Type.Optional(NullableNumber),
    gpsLng: Type.Optional(NullableNumber),
    gpsAccuracyM: Type.Optional(NullableNumber),
    workQuantity: Type.Optional(NullableNumber),
    workQuantityUnit: Type.Optional(NullableString(40)),
    capacityRequirement: Type.Optional(Type.Union([CapacityRequirement, Type.Null()])),
    attachmentRequirement: Type.Optional(Type.Union([AttachmentRequirement, Type.Null()])),
    operatorRequired: Type.Optional(Type.Boolean()),
    responsibleEmployeeId: Type.Optional(NullableUuid),
    supervisorEmployeeId: Type.Optional(NullableUuid),
    priority: Type.Optional(Priority),
    justification: Type.Optional(NullableString(1000)),
    attachmentDocumentIds: Type.Optional(Type.Array(Uuid, { maxItems: 10 })),
    remarks: Type.Optional(NullableString(2000)),
    expectedVersion: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

const SubmitBody = Type.Object(
  { expectedVersion: Type.Integer({ minimum: 0 }) },
  { additionalProperties: false },
);
const CancelBody = Type.Object(
  {
    expectedVersion: Type.Integer({ minimum: 0 }),
    reason: Type.Optional(Type.String({ maxLength: 500 })),
  },
  { additionalProperties: false },
);

const ListQuery = Type.Object({
  status: Type.Optional(Status),
  siteId: Type.Optional(Uuid),
  cursor: Type.Optional(Type.String()),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
});
const DeptListQuery = Type.Object({
  departmentId: Uuid,
  status: Type.Optional(Status),
  siteId: Type.Optional(Uuid),
  cursor: Type.Optional(Type.String()),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
});

// ------------------------------------------------------------------
// M3 review surface — inbox filters + decision commands. Every decision
// takes expectedVersion + idempotencyKey; remarks-bearing actions enforce
// minimum lengths in the service.
// ------------------------------------------------------------------
const InboxQuery = Type.Object({
  departmentId: Type.Optional(Uuid),
  siteId: Type.Optional(Uuid),
  projectId: Type.Optional(Uuid),
  status: Type.Optional(Status),
  priority: Type.Optional(Priority),
  machineId: Type.Optional(Uuid),
  categoryId: Type.Optional(Uuid),
  submittedFrom: Type.Optional(IsoDateTime),
  submittedTo: Type.Optional(IsoDateTime),
  requestedFrom: Type.Optional(IsoDateTime),
  requestedTo: Type.Optional(IsoDateTime),
  cursor: Type.Optional(Type.String()),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
});

const DecisionBody = Type.Object(
  {
    expectedVersion: Type.Integer({ minimum: 0 }),
    idempotencyKey: Type.String({ minLength: 1, maxLength: 80 }),
  },
  { additionalProperties: false },
);
const RejectBody = Type.Object(
  {
    expectedVersion: Type.Integer({ minimum: 0 }),
    reason: Type.String({ minLength: 10, maxLength: 2000 }),
    idempotencyKey: Type.String({ minLength: 1, maxLength: 80 }),
  },
  { additionalProperties: false },
);
const HoldBody = Type.Object(
  {
    expectedVersion: Type.Integer({ minimum: 0 }),
    reason: Type.String({ minLength: 10, maxLength: 2000 }),
    reviewAt: IsoDateTime,
    idempotencyKey: Type.String({ minLength: 1, maxLength: 80 }),
  },
  { additionalProperties: false },
);
const ClarificationBody = Type.Object(
  {
    expectedVersion: Type.Integer({ minimum: 0 }),
    question: Type.String({ minLength: 10, maxLength: 2000 }),
    idempotencyKey: Type.String({ minLength: 1, maxLength: 80 }),
  },
  { additionalProperties: false },
);
const ClarificationAnswerBody = Type.Object(
  {
    expectedVersion: Type.Integer({ minimum: 0 }),
    answer: Type.String({ minLength: 1, maxLength: 4000 }),
    attachmentDocumentIds: Type.Optional(Type.Array(Uuid, { maxItems: 10 })),
  },
  { additionalProperties: false },
);
const AlternativeBody = Type.Object(
  {
    expectedVersion: Type.Integer({ minimum: 0 }),
    machineId: Type.Optional(Uuid),
    proposedStartAt: IsoDateTime,
    proposedEndAt: IsoDateTime,
    requirementDelta: Type.Optional(
      Type.Object(
        {
          capacityRequirement: Type.Optional(
            Type.Union([CapacityRequirement, Type.Null()]),
          ),
          attachmentRequirement: Type.Optional(
            Type.Union([AttachmentRequirement, Type.Null()]),
          ),
          operatorRequired: Type.Optional(Type.Boolean()),
        },
        { additionalProperties: false },
      ),
    ),
    note: Type.String({ minLength: 10, maxLength: 2000 }),
    idempotencyKey: Type.String({ minLength: 1, maxLength: 80 }),
  },
  { additionalProperties: false },
);
const AlternativeDecisionBody = Type.Object(
  {
    alternativeId: Uuid,
    expectedVersion: Type.Integer({ minimum: 0 }),
    decision: Type.Union([Type.Literal('ACCEPTED'), Type.Literal('DECLINED')]),
    note: Type.Optional(Type.String({ maxLength: 2000 })),
    idempotencyKey: Type.String({ minLength: 1, maxLength: 80 }),
  },
  { additionalProperties: false },
);
const AcceptBody = Type.Object(
  {
    expectedVersion: Type.Integer({ minimum: 0 }),
    machineId: Type.Optional(Uuid),
    approvedStartAt: Type.Optional(IsoDateTime),
    approvedEndAt: Type.Optional(IsoDateTime),
    operatorEmployeeId: Type.Optional(Uuid),
    bufferBeforeMinutes: Type.Optional(Type.Integer({ minimum: 0, maximum: 480 })),
    bufferAfterMinutes: Type.Optional(Type.Integer({ minimum: 0, maximum: 480 })),
    note: Type.Optional(Type.String({ maxLength: 2000 })),
    idempotencyKey: Type.String({ minLength: 1, maxLength: 80 }),
  },
  { additionalProperties: false },
);

interface CreateBodyT {
  siteId: string;
  requestingDepartmentId: string;
  selectionMode: 'MACHINE' | 'CATEGORY';
  machineId?: string;
  categoryId?: string;
  machineryDepartmentId?: string;
  workTitle: string;
  workDescription?: string | null;
  purpose: string;
  purposeDetails?: string | null;
  requestedStartAt: string;
  requestedEndAt: string;
  estimatedProductiveMinutes?: number | null;
  workZone?: string | null;
  workBlock?: string | null;
  workFloor?: string | null;
  workLandmark?: string | null;
  gpsLat?: number | null;
  gpsLng?: number | null;
  gpsAccuracyM?: number | null;
  workQuantity?: number | null;
  workQuantityUnit?: string | null;
  capacityRequirement?: { capacityValue: number; capacityUnit: string } | null;
  attachmentRequirement?: {
    items: { attachmentTypeKey: string; count: number }[];
  } | null;
  operatorRequired?: boolean;
  responsibleEmployeeId?: string | null;
  supervisorEmployeeId?: string | null;
  priority?: string;
  justification?: string | null;
  attachmentDocumentIds?: string[];
  remarks?: string | null;
  idempotencyKey: string;
}

function toPayload(b: CreateBodyT): RequestPayloadInput {
  return {
    ...b,
    requestedStartAt: new Date(b.requestedStartAt),
    requestedEndAt: new Date(b.requestedEndAt),
  };
}

export function machineRequestRoutes(service: MachineRequestService) {
  return async function routes(app: FastifyInstance) {
    const portal = {
      preHandler: [
        app.authenticate,
        app.tenantCompanyGuard,
        app.requireAnyScopePermission('MACHINERY_REQUEST_PORTAL', companyIdOf),
      ],
    };

    // Static segments rank above :id in Fastify's router — /my,
    // /department and /inbox never collide with GET /:id.
    app.get(
      '/machinery-requests/inbox',
      { schema: { querystring: InboxQuery }, ...portal },
      async (req) => {
        const q = req.query as {
          departmentId?: string;
          siteId?: string;
          projectId?: string;
          status?: string;
          priority?: string;
          machineId?: string;
          categoryId?: string;
          submittedFrom?: string;
          submittedTo?: string;
          requestedFrom?: string;
          requestedTo?: string;
          cursor?: string;
          limit?: number;
        };
        return service.listInbox(actorOf(req), companyIdOf(req), {
          departmentId: q.departmentId,
          siteId: q.siteId,
          projectId: q.projectId,
          status: q.status,
          priority: q.priority,
          machineId: q.machineId,
          categoryId: q.categoryId,
          submittedFrom:
            q.submittedFrom !== undefined ? new Date(q.submittedFrom) : undefined,
          submittedTo: q.submittedTo !== undefined ? new Date(q.submittedTo) : undefined,
          requestedFrom:
            q.requestedFrom !== undefined ? new Date(q.requestedFrom) : undefined,
          requestedTo: q.requestedTo !== undefined ? new Date(q.requestedTo) : undefined,
          cursor: q.cursor,
          limit: q.limit ?? 50,
        });
      },
    );

    app.post(
      '/machinery-requests',
      { schema: { body: CreateBody }, ...portal },
      async (req, reply) => {
        const body = req.body as CreateBodyT;
        const result = await service.create(
          actorOf(req),
          companyIdOf(req),
          toPayload(body),
          body.idempotencyKey,
        );
        return reply
          .code(result.idempotent ? 200 : 201)
          .send({ ...result.request, idempotent: result.idempotent });
      },
    );

    app.get(
      '/machinery-requests/my',
      { schema: { querystring: ListQuery }, ...portal },
      async (req) => {
        const q = req.query as {
          status?: string;
          siteId?: string;
          cursor?: string;
          limit?: number;
        };
        return service.listMine(actorOf(req), companyIdOf(req), {
          status: q.status,
          siteId: q.siteId,
          cursor: q.cursor,
          limit: q.limit ?? 50,
        });
      },
    );

    app.get(
      '/machinery-requests/department',
      { schema: { querystring: DeptListQuery }, ...portal },
      async (req) => {
        const q = req.query as {
          departmentId: string;
          status?: string;
          siteId?: string;
          cursor?: string;
          limit?: number;
        };
        return service.listDepartment(actorOf(req), companyIdOf(req), q.departmentId, {
          status: q.status,
          siteId: q.siteId,
          cursor: q.cursor,
          limit: q.limit ?? 50,
        });
      },
    );

    app.get('/machinery-requests/:id', portal, async (req) => {
      const result = await service.get(
        actorOf(req),
        companyIdOf(req),
        (req.params as { id: string }).id,
      );
      return result.request;
    });

    app.get('/machinery-requests/:id/history', portal, async (req) => {
      return service.history(actorOf(req), companyIdOf(req), (req.params as { id: string }).id);
    });

    app.patch(
      '/machinery-requests/:id',
      { schema: { body: PatchBody }, ...portal },
      async (req) => {
        const body = req.body as RequestPatch & { expectedVersion: number };
        const { expectedVersion, ...patch } = body;
        // Convert ISO strings on the patch surface where present.
        const normalized = {
          ...patch,
          ...(patch.requestedStartAt !== undefined
            ? { requestedStartAt: new Date(patch.requestedStartAt) }
            : {}),
          ...(patch.requestedEndAt !== undefined
            ? { requestedEndAt: new Date(patch.requestedEndAt) }
            : {}),
        };
        const result = await service.update(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          normalized as never,
          expectedVersion,
        );
        return result.request;
      },
    );

    app.post(
      '/machinery-requests/:id/submit',
      { schema: { body: SubmitBody }, ...portal },
      async (req) => {
        const { expectedVersion } = req.body as { expectedVersion: number };
        const result = await service.submit(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          expectedVersion,
        );
        return { ...result.request, replayed: result.replayed };
      },
    );

    app.post(
      '/machinery-requests/:id/cancel',
      { schema: { body: CancelBody }, ...portal },
      async (req) => {
        const { expectedVersion, reason } = req.body as {
          expectedVersion: number;
          reason?: string;
        };
        const result = await service.cancel(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          expectedVersion,
          reason,
        );
        return { ...result.request, replayed: result.replayed };
      },
    );

    // ----------------------------------------------------------------
    // M3 — Machinery review actions. Each takes expectedVersion +
    // idempotencyKey; the service applies source-state rules, separation
    // of duties, and the live operation check at the routed department.
    // ----------------------------------------------------------------
    const requestId = (req: FastifyRequest) => (req.params as { id: string }).id;

    app.post(
      '/machinery-requests/:id/review',
      { schema: { body: DecisionBody }, ...portal },
      async (req) => {
        const b = req.body as { expectedVersion: number; idempotencyKey: string };
        const result = await service.reviewStart(
          actorOf(req), companyIdOf(req), requestId(req),
          b.expectedVersion, b.idempotencyKey,
        );
        return { ...result.request, replayed: result.replayed };
      },
    );

    app.post(
      '/machinery-requests/:id/reject',
      { schema: { body: RejectBody }, ...portal },
      async (req) => {
        const b = req.body as {
          expectedVersion: number; reason: string; idempotencyKey: string;
        };
        const result = await service.reject(
          actorOf(req), companyIdOf(req), requestId(req), b,
        );
        return { ...result.request, replayed: result.replayed };
      },
    );

    app.post(
      '/machinery-requests/:id/hold',
      { schema: { body: HoldBody }, ...portal },
      async (req) => {
        const b = req.body as {
          expectedVersion: number; reason: string; reviewAt: string; idempotencyKey: string;
        };
        const result = await service.hold(
          actorOf(req), companyIdOf(req), requestId(req),
          { ...b, reviewAt: new Date(b.reviewAt) },
        );
        return { ...result.request, replayed: result.replayed };
      },
    );

    app.post(
      '/machinery-requests/:id/resume',
      { schema: { body: DecisionBody }, ...portal },
      async (req) => {
        const b = req.body as { expectedVersion: number; idempotencyKey: string };
        const result = await service.resume(
          actorOf(req), companyIdOf(req), requestId(req), b,
        );
        return { ...result.request, replayed: result.replayed };
      },
    );

    app.post(
      '/machinery-requests/:id/clarification',
      { schema: { body: ClarificationBody }, ...portal },
      async (req) => {
        const b = req.body as {
          expectedVersion: number; question: string; idempotencyKey: string;
        };
        const result = await service.requestClarification(
          actorOf(req), companyIdOf(req), requestId(req), b,
        );
        return { ...result.request, replayed: result.replayed };
      },
    );

    app.post(
      '/machinery-requests/:id/clarification/respond',
      { schema: { body: ClarificationAnswerBody }, ...portal },
      async (req) => {
        const b = req.body as {
          expectedVersion: number; answer: string; attachmentDocumentIds?: string[];
        };
        const result = await service.respondClarification(
          actorOf(req), companyIdOf(req), requestId(req), b,
        );
        return { ...result.request, replayed: result.replayed };
      },
    );

    app.post(
      '/machinery-requests/:id/alternative',
      { schema: { body: AlternativeBody }, ...portal },
      async (req) => {
        const b = req.body as {
          expectedVersion: number;
          machineId?: string;
          proposedStartAt: string;
          proposedEndAt: string;
          requirementDelta?: {
            capacityRequirement?: { capacityValue: number; capacityUnit: string } | null;
            attachmentRequirement?: { items: { attachmentTypeKey: string; count: number }[] } | null;
            operatorRequired?: boolean;
          };
          note: string;
          idempotencyKey: string;
        };
        const result = await service.proposeAlternative(
          actorOf(req), companyIdOf(req), requestId(req),
          {
            ...b,
            proposedStartAt: new Date(b.proposedStartAt),
            proposedEndAt: new Date(b.proposedEndAt),
          },
        );
        return { ...result.request, replayed: result.replayed };
      },
    );

    app.post(
      '/machinery-requests/:id/alternative/decide',
      { schema: { body: AlternativeDecisionBody }, ...portal },
      async (req) => {
        const b = req.body as {
          alternativeId: string;
          expectedVersion: number;
          decision: 'ACCEPTED' | 'DECLINED';
          note?: string;
          idempotencyKey: string;
        };
        const result = await service.decideAlternative(
          actorOf(req), companyIdOf(req), requestId(req), b,
        );
        return {
          ...result.request,
          allocation: 'allocation' in result ? (result.allocation ?? null) : null,
          replayed: result.replayed,
        };
      },
    );

    app.post(
      '/machinery-requests/:id/accept',
      { schema: { body: AcceptBody }, ...portal },
      async (req) => {
        const b = req.body as {
          expectedVersion: number;
          machineId?: string;
          approvedStartAt?: string;
          approvedEndAt?: string;
          operatorEmployeeId?: string;
          bufferBeforeMinutes?: number;
          bufferAfterMinutes?: number;
          note?: string;
          idempotencyKey: string;
        };
        const result = await service.accept(
          actorOf(req), companyIdOf(req), requestId(req),
          {
            ...b,
            approvedStartAt:
              b.approvedStartAt !== undefined ? new Date(b.approvedStartAt) : undefined,
            approvedEndAt:
              b.approvedEndAt !== undefined ? new Date(b.approvedEndAt) : undefined,
          },
        );
        return {
          ...result.request,
          allocation: result.allocation ?? null,
          replayed: result.replayed,
        };
      },
    );
  };
}

type RequestPatch = Partial<CreateBodyT>;
