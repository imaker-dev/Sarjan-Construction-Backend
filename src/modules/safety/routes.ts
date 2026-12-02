import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type } from '@sinclair/typebox';
import { UnauthorizedError } from '../../common/errors/app-error.js';
import type { ActorContext } from '../organization/types.js';
import type { SafetyService } from './service.js';
import type {
  SafetyHazardStatus,
  SafetyIncidentType,
  SafetyInspectionItemResult,
  SafetySeverity,
} from './types.js';

const actorOf = (r: FastifyRequest): ActorContext => ({
  actorId: (r.principal as { actorId: string }).actorId,
  actorType: 'USER',
});

const companyIdOf = (r: FastifyRequest): string => {
  const c = r.headers['x-company-id'];
  if (typeof c !== 'string' || c.length === 0) {
    throw new UnauthorizedError('COMPANY_REQUIRED', 'x-company-id header required');
  }
  return c;
};

const Uuid = Type.String({ format: 'uuid' });
const IdemKey = Type.String({ minLength: 1, maxLength: 80 });
const SeveritySchema = Type.Union([
  Type.Literal('LOW'),
  Type.Literal('MEDIUM'),
  Type.Literal('HIGH'),
  Type.Literal('CRITICAL'),
]);
const IdParams = Type.Object({ id: Uuid });

const ListQuery = Type.Object({
  siteId: Type.Optional(Uuid),
  projectId: Type.Optional(Uuid),
  status: Type.Optional(Type.String({ maxLength: 40 })),
  severity: Type.Optional(SeveritySchema),
  type: Type.Optional(Type.Union([Type.Literal('INCIDENT'), Type.Literal('NEAR_MISS')])),
  assignedToEmployeeId: Type.Optional(Uuid),
  cursor: Type.Optional(Uuid),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
});

// ------------------------------------------------------------------- Hazards
const ReportHazardBody = Type.Object(
  {
    siteId: Uuid,
    title: Type.String({ minLength: 1, maxLength: 200 }),
    description: Type.String({ minLength: 1, maxLength: 2000 }),
    location: Type.Optional(Type.String({ maxLength: 200 })),
    category: Type.Optional(Type.String({ maxLength: 80 })),
    severity: Type.Optional(SeveritySchema),
    documentIds: Type.Optional(Type.Array(Uuid, { maxItems: 20 })),
    idempotencyKey: IdemKey,
  },
  { additionalProperties: false },
);

const ReviewHazardBody = Type.Object(
  {
    status: Type.Union([Type.Literal('UNDER_REVIEW'), Type.Literal('MITIGATED')]),
    notes: Type.Optional(Type.String({ maxLength: 1000 })),
    expectedVersion: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

const CloseHazardBody = Type.Object(
  {
    closureNotes: Type.Optional(Type.String({ maxLength: 1000 })),
    expectedVersion: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

// ----------------------------------------------------------------- Incidents
const ReportIncidentBody = Type.Object(
  {
    siteId: Uuid,
    type: Type.Optional(Type.Union([Type.Literal('INCIDENT'), Type.Literal('NEAR_MISS')])),
    title: Type.String({ minLength: 1, maxLength: 200 }),
    description: Type.String({ minLength: 1, maxLength: 2000 }),
    location: Type.Optional(Type.String({ maxLength: 200 })),
    occurredAt: Type.String({ format: 'date-time' }),
    severity: Type.Optional(SeveritySchema),
    injuredCount: Type.Optional(Type.Integer({ minimum: 0, maximum: 1000 })),
    immediateAction: Type.Optional(Type.String({ maxLength: 1000 })),
    documentIds: Type.Optional(Type.Array(Uuid, { maxItems: 20 })),
    idempotencyKey: IdemKey,
  },
  { additionalProperties: false },
);

const InvestigateIncidentBody = Type.Object(
  {
    rootCause: Type.String({ minLength: 1, maxLength: 2000 }),
    immediateAction: Type.Optional(Type.String({ maxLength: 1000 })),
    expectedVersion: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

const ReviewIncidentBody = Type.Object(
  {
    reviewNotes: Type.Optional(Type.String({ maxLength: 1000 })),
    expectedVersion: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

const CloseIncidentBody = Type.Object(
  {
    closureNotes: Type.Optional(Type.String({ maxLength: 1000 })),
    expectedVersion: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

// --------------------------------------------------------------- Inspections
const CreateInspectionBody = Type.Object(
  {
    siteId: Uuid,
    title: Type.String({ minLength: 1, maxLength: 200 }),
    inspectionType: Type.String({ minLength: 1, maxLength: 80 }),
    scheduledDate: Type.Optional(Type.String({ format: 'date' })),
    items: Type.Array(
      Type.Object(
        {
          title: Type.String({ minLength: 1, maxLength: 200 }),
          category: Type.Optional(Type.String({ maxLength: 80 })),
        },
        { additionalProperties: false },
      ),
      { minItems: 1, maxItems: 100 },
    ),
    documentIds: Type.Optional(Type.Array(Uuid, { maxItems: 20 })),
    idempotencyKey: IdemKey,
  },
  { additionalProperties: false },
);

const ConductInspectionBody = Type.Object(
  {
    items: Type.Array(
      Type.Object(
        {
          lineNo: Type.Integer({ minimum: 1 }),
          result: Type.Union([Type.Literal('PASS'), Type.Literal('FAIL'), Type.Literal('NA')]),
          remarks: Type.Optional(Type.Union([Type.String({ maxLength: 1000 }), Type.Null()])),
          documentId: Type.Optional(Type.Union([Uuid, Type.Null()])),
        },
        { additionalProperties: false },
      ),
      { minItems: 1, maxItems: 100 },
    ),
    summary: Type.Optional(Type.String({ maxLength: 2000 })),
    expectedVersion: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

const SubmitInspectionBody = Type.Object(
  {
    summary: Type.Optional(Type.String({ maxLength: 2000 })),
    expectedVersion: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

const ReviewInspectionBody = Type.Object(
  {
    reviewNotes: Type.Optional(Type.String({ maxLength: 1000 })),
    expectedVersion: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

const VersionOnlyBody = Type.Object(
  { expectedVersion: Type.Integer({ minimum: 0 }) },
  { additionalProperties: false },
);

// ---------------------------------------------------------------------- CAPA
const CreateCapaBody = Type.Object(
  {
    siteId: Uuid,
    hazardId: Type.Optional(Uuid),
    incidentId: Type.Optional(Uuid),
    inspectionId: Type.Optional(Uuid),
    title: Type.String({ minLength: 1, maxLength: 200 }),
    description: Type.String({ minLength: 1, maxLength: 2000 }),
    priority: Type.Optional(SeveritySchema),
    dueDate: Type.Optional(Type.String({ format: 'date' })),
    assignedToEmployeeId: Type.Optional(Uuid),
    documentIds: Type.Optional(Type.Array(Uuid, { maxItems: 20 })),
    idempotencyKey: IdemKey,
  },
  { additionalProperties: false },
);

const AssignCapaBody = Type.Object(
  {
    assignedToEmployeeId: Uuid,
    dueDate: Type.Optional(Type.String({ format: 'date' })),
    expectedVersion: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

const UpdateCapaBody = Type.Object(
  {
    status: Type.Union([Type.Literal('IN_PROGRESS'), Type.Literal('PENDING_VERIFICATION')]),
    actionTaken: Type.String({ minLength: 1, maxLength: 2000 }),
    documentIds: Type.Optional(Type.Array(Uuid, { maxItems: 20 })),
    expectedVersion: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

const VerifyCapaBody = Type.Object(
  {
    verificationNotes: Type.Optional(Type.String({ maxLength: 1000 })),
    expectedVersion: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

const EscalateCapaBody = Type.Object(
  {
    reason: Type.String({ minLength: 1, maxLength: 1000 }),
    expectedVersion: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

function parseListFilter(q: Record<string, unknown>) {
  return {
    ...(q.siteId !== undefined ? { siteId: q.siteId as string } : {}),
    ...(q.projectId !== undefined ? { projectId: q.projectId as string } : {}),
    ...(q.status !== undefined ? { status: q.status as string } : {}),
    ...(q.severity !== undefined ? { severity: q.severity as SafetySeverity } : {}),
    ...(q.type !== undefined ? { type: q.type as SafetyIncidentType } : {}),
    ...(q.assignedToEmployeeId !== undefined
      ? { assignedToEmployeeId: q.assignedToEmployeeId as string }
      : {}),
    ...(q.cursor !== undefined ? { cursor: q.cursor as string } : {}),
    limit: typeof q.limit === 'number' ? q.limit : 50,
  };
}

export function safetyRoutes(service: SafetyService) {
  return async function routes(app: FastifyInstance) {
    const guarded = { preHandler: [app.authenticate, app.tenantCompanyGuard] };

    // --------------------------------------------------------------- Hazards
    app.post(
      '/safety/hazards',
      { schema: { tags: ['Safety'], body: ReportHazardBody }, ...guarded },
      async (req, reply) => {
        const res = await service.reportHazard(
          actorOf(req),
          companyIdOf(req),
          req.body as Parameters<SafetyService['reportHazard']>[2],
        );
        return reply.code(201).send(res);
      },
    );

    app.get(
      '/safety/hazards',
      { schema: { tags: ['Safety'], querystring: ListQuery }, ...guarded },
      async (req) =>
        service.listHazards(
          actorOf(req),
          companyIdOf(req),
          parseListFilter(req.query as Record<string, unknown>),
        ),
    );

    app.get(
      '/safety/hazards/:id',
      { schema: { tags: ['Safety'], params: IdParams }, ...guarded },
      async (req) =>
        service.getHazard(actorOf(req), companyIdOf(req), (req.params as { id: string }).id),
    );

    app.post(
      '/safety/hazards/:id/review',
      { schema: { tags: ['Safety'], params: IdParams, body: ReviewHazardBody }, ...guarded },
      async (req) =>
        service.reviewHazard(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as {
            status: Extract<SafetyHazardStatus, 'UNDER_REVIEW' | 'MITIGATED'>;
            notes?: string;
            expectedVersion: number;
          },
        ),
    );

    app.post(
      '/safety/hazards/:id/close',
      { schema: { tags: ['Safety'], params: IdParams, body: CloseHazardBody }, ...guarded },
      async (req) =>
        service.closeHazard(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as { closureNotes?: string; expectedVersion: number },
        ),
    );

    // ------------------------------------------------------------- Incidents
    app.post(
      '/safety/incidents',
      { schema: { tags: ['Safety'], body: ReportIncidentBody }, ...guarded },
      async (req, reply) => {
        const res = await service.reportIncident(
          actorOf(req),
          companyIdOf(req),
          req.body as Parameters<SafetyService['reportIncident']>[2],
        );
        return reply.code(201).send(res);
      },
    );

    app.get(
      '/safety/incidents',
      { schema: { tags: ['Safety'], querystring: ListQuery }, ...guarded },
      async (req) =>
        service.listIncidents(
          actorOf(req),
          companyIdOf(req),
          parseListFilter(req.query as Record<string, unknown>),
        ),
    );

    app.get(
      '/safety/incidents/:id',
      { schema: { tags: ['Safety'], params: IdParams }, ...guarded },
      async (req) =>
        service.getIncident(actorOf(req), companyIdOf(req), (req.params as { id: string }).id),
    );

    app.post(
      '/safety/incidents/:id/investigate',
      {
        schema: { tags: ['Safety'], params: IdParams, body: InvestigateIncidentBody },
        ...guarded,
      },
      async (req) =>
        service.investigateIncident(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as { rootCause: string; immediateAction?: string; expectedVersion: number },
        ),
    );

    app.post(
      '/safety/incidents/:id/review',
      { schema: { tags: ['Safety'], params: IdParams, body: ReviewIncidentBody }, ...guarded },
      async (req) =>
        service.reviewIncident(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as { reviewNotes?: string; expectedVersion: number },
        ),
    );

    app.post(
      '/safety/incidents/:id/close',
      { schema: { tags: ['Safety'], params: IdParams, body: CloseIncidentBody }, ...guarded },
      async (req) =>
        service.closeIncident(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as { closureNotes?: string; expectedVersion: number },
        ),
    );

    // ----------------------------------------------------------- Inspections
    app.post(
      '/safety/inspections',
      { schema: { tags: ['Safety'], body: CreateInspectionBody }, ...guarded },
      async (req, reply) => {
        const res = await service.createInspection(
          actorOf(req),
          companyIdOf(req),
          req.body as Parameters<SafetyService['createInspection']>[2],
        );
        return reply.code(201).send(res);
      },
    );

    app.get(
      '/safety/inspections',
      { schema: { tags: ['Safety'], querystring: ListQuery }, ...guarded },
      async (req) =>
        service.listInspections(
          actorOf(req),
          companyIdOf(req),
          parseListFilter(req.query as Record<string, unknown>),
        ),
    );

    app.get(
      '/safety/inspections/:id',
      { schema: { tags: ['Safety'], params: IdParams }, ...guarded },
      async (req) =>
        service.getInspection(actorOf(req), companyIdOf(req), (req.params as { id: string }).id),
    );

    app.patch(
      '/safety/inspections/:id/conduct',
      {
        schema: { tags: ['Safety'], params: IdParams, body: ConductInspectionBody },
        ...guarded,
      },
      async (req) =>
        service.conductInspection(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as {
            items: {
              lineNo: number;
              result: SafetyInspectionItemResult;
              remarks?: string | null;
              documentId?: string | null;
            }[];
            summary?: string;
            expectedVersion: number;
          },
        ),
    );

    app.post(
      '/safety/inspections/:id/submit',
      { schema: { tags: ['Safety'], params: IdParams, body: SubmitInspectionBody }, ...guarded },
      async (req) =>
        service.submitInspection(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as { summary?: string; expectedVersion: number },
        ),
    );

    app.post(
      '/safety/inspections/:id/review',
      { schema: { tags: ['Safety'], params: IdParams, body: ReviewInspectionBody }, ...guarded },
      async (req) =>
        service.reviewInspection(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as { reviewNotes?: string; expectedVersion: number },
        ),
    );

    app.post(
      '/safety/inspections/:id/close',
      { schema: { tags: ['Safety'], params: IdParams, body: VersionOnlyBody }, ...guarded },
      async (req) =>
        service.closeInspection(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as { expectedVersion: number },
        ),
    );

    // ------------------------------------------------------------------ CAPA
    app.post(
      '/safety/actions',
      { schema: { tags: ['Safety'], body: CreateCapaBody }, ...guarded },
      async (req, reply) => {
        const res = await service.createCapa(
          actorOf(req),
          companyIdOf(req),
          req.body as Parameters<SafetyService['createCapa']>[2],
        );
        return reply.code(201).send(res);
      },
    );

    app.get(
      '/safety/actions',
      { schema: { tags: ['Safety'], querystring: ListQuery }, ...guarded },
      async (req) =>
        service.listCapas(
          actorOf(req),
          companyIdOf(req),
          parseListFilter(req.query as Record<string, unknown>),
        ),
    );

    app.post(
      '/safety/actions/:id/assign',
      { schema: { tags: ['Safety'], params: IdParams, body: AssignCapaBody }, ...guarded },
      async (req) =>
        service.assignCapa(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as { assignedToEmployeeId: string; dueDate?: string; expectedVersion: number },
        ),
    );

    app.patch(
      '/safety/actions/:id',
      { schema: { tags: ['Safety'], params: IdParams, body: UpdateCapaBody }, ...guarded },
      async (req) =>
        service.updateCapaProgress(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as Parameters<SafetyService['updateCapaProgress']>[3],
        ),
    );

    app.post(
      '/safety/actions/:id/verify',
      { schema: { tags: ['Safety'], params: IdParams, body: VerifyCapaBody }, ...guarded },
      async (req) =>
        service.verifyCapa(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as { verificationNotes?: string; expectedVersion: number },
        ),
    );

    app.post(
      '/safety/actions/:id/close',
      { schema: { tags: ['Safety'], params: IdParams, body: VersionOnlyBody }, ...guarded },
      async (req) =>
        service.closeCapa(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as { expectedVersion: number },
        ),
    );

    app.post(
      '/safety/actions/:id/escalate',
      { schema: { tags: ['Safety'], params: IdParams, body: EscalateCapaBody }, ...guarded },
      async (req) =>
        service.escalateCapa(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as { reason: string; expectedVersion: number },
        ),
    );
  };
}
