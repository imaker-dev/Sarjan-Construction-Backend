import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type } from '@sinclair/typebox';
import { UnauthorizedError } from '../../common/errors/app-error.js';
import type { ScopeTarget } from '../access-control/service.js';
import type { ActorContext } from '../organization/types.js';
import type { SafetyService } from './service.js';
import type {
  HazardLifecycleFilter,
  SafetyHazardEventType,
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

const HazardEventTypeSchema = Type.Union([
  Type.Literal('REPORTED'),
  Type.Literal('UPDATED'),
  Type.Literal('REVIEWED'),
  Type.Literal('CLOSED'),
  Type.Literal('ACCEPTED'),
  Type.Literal('ASSIGNED'),
  Type.Literal('PROGRESS'),
  Type.Literal('RESOLUTION_SUBMITTED'),
  Type.Literal('RETURNED'),
  Type.Literal('REOPENED'),
]);

const HazardLifecycleListQuery = Type.Object({
  siteId: Type.Optional(Uuid),
  projectId: Type.Optional(Uuid),
  hazardId: Type.Optional(Uuid),
  eventType: Type.Optional(HazardEventTypeSchema),
  from: Type.Optional(Type.String({ format: 'date-time' })),
  to: Type.Optional(Type.String({ format: 'date-time' })),
  cursor: Type.Optional(Uuid),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
});

// ------------------------------------------------------------------- Hazards
const HazardAudienceSchema = Type.Object(
  {
    mode: Type.Union([Type.Literal('SITE'), Type.Literal('DEPARTMENT'), Type.Literal('EMPLOYEES')]),
    // Audience TARGET department (DEPARTMENT mode) — distinct from the
    // reporter's own reportingDepartmentId.
    departmentId: Type.Optional(Uuid),
    employeeIds: Type.Optional(Type.Array(Uuid, { minItems: 1, maxItems: 50 })),
  },
  { additionalProperties: false },
);

const HazardEditableFields = {
  title: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
  description: Type.Optional(Type.String({ minLength: 1, maxLength: 2000 })),
  location: Type.Optional(Type.String({ maxLength: 200 })),
  category: Type.Optional(Type.String({ maxLength: 80 })),
  severity: Type.Optional(SeveritySchema),
  reportingDepartmentId: Type.Optional(Uuid),
  floor: Type.Optional(Type.String({ maxLength: 60 })),
  zone: Type.Optional(Type.String({ maxLength: 120 })),
  gpsLat: Type.Optional(Type.Number({ minimum: -90, maximum: 90 })),
  gpsLng: Type.Optional(Type.Number({ minimum: -180, maximum: 180 })),
  observedAt: Type.Optional(Type.String({ format: 'date-time' })),
  observedTimezone: Type.Optional(Type.String({ maxLength: 60 })),
  immediateAction: Type.Optional(Type.String({ maxLength: 1000 })),
  audience: Type.Optional(HazardAudienceSchema),
  linkedEmployeeId: Type.Optional(Uuid),
  linkedLabourId: Type.Optional(Uuid),
  linkedContractorId: Type.Optional(Uuid),
  linkedEquipment: Type.Optional(Type.String({ maxLength: 120 })),
  workActivity: Type.Optional(Type.String({ maxLength: 200 })),
  incidentId: Type.Optional(Uuid),
  documentIds: Type.Optional(Type.Array(Uuid, { maxItems: 20 })),
};

const ReportHazardBody = Type.Object(
  {
    siteId: Uuid,
    title: Type.String({ minLength: 1, maxLength: 200 }),
    description: Type.String({ minLength: 1, maxLength: 2000 }),
    location: Type.Optional(Type.String({ maxLength: 200 })),
    category: Type.Optional(Type.String({ maxLength: 80 })),
    severity: Type.Optional(SeveritySchema),
    documentIds: Type.Optional(Type.Array(Uuid, { maxItems: 20 })),
    reportingDepartmentId: HazardEditableFields.reportingDepartmentId,
    floor: HazardEditableFields.floor,
    zone: HazardEditableFields.zone,
    gpsLat: HazardEditableFields.gpsLat,
    gpsLng: HazardEditableFields.gpsLng,
    observedAt: HazardEditableFields.observedAt,
    observedTimezone: HazardEditableFields.observedTimezone,
    immediateAction: HazardEditableFields.immediateAction,
    audience: HazardEditableFields.audience,
    linkedEmployeeId: HazardEditableFields.linkedEmployeeId,
    linkedLabourId: HazardEditableFields.linkedLabourId,
    linkedContractorId: HazardEditableFields.linkedContractorId,
    linkedEquipment: HazardEditableFields.linkedEquipment,
    workActivity: HazardEditableFields.workActivity,
    incidentId: HazardEditableFields.incidentId,
    idempotencyKey: IdemKey,
  },
  { additionalProperties: false },
);

const PatchHazardBody = Type.Object(
  {
    ...HazardEditableFields,
    expectedVersion: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

const HazardDocParams = Type.Object({ id: Uuid, documentId: Uuid });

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

// ------------------------------------------------- Hazard lifecycle (Slice 2)
const AcceptHazardBody = Type.Object(
  { expectedVersion: Type.Integer({ minimum: 0 }) },
  { additionalProperties: false },
);

const AssignHazardBody = Type.Object(
  {
    employeeId: Uuid,
    expectedVersion: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

const ProgressHazardBody = Type.Object(
  {
    note: Type.Optional(Type.String({ maxLength: 1000 })),
    expectedVersion: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

const ResolutionBody = Type.Object(
  {
    notes: Type.String({ minLength: 1, maxLength: 2000 }),
    documentIds: Type.Optional(Type.Array(Uuid, { maxItems: 20 })),
    expectedVersion: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

const VerifyResolutionBody = Type.Object(
  {
    decision: Type.Union([Type.Literal('CLOSE'), Type.Literal('RETURN')]),
    // Required when decision = RETURN (server-enforced).
    reason: Type.Optional(Type.String({ maxLength: 1000 })),
    notes: Type.Optional(Type.String({ maxLength: 1000 })),
    expectedVersion: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

const ReopenHazardBody = Type.Object(
  {
    reason: Type.String({ minLength: 1, maxLength: 1000 }),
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
    const perm = (
      key: string,
      resolveScope: (r: FastifyRequest) => ScopeTarget | Promise<ScopeTarget>,
    ) => ({
      preHandler: [
        app.authenticate,
        app.tenantCompanyGuard,
        app.requirePermission(key, resolveScope),
      ],
    });
    const companyScope = (r: FastifyRequest): ScopeTarget => ({
      companyId: companyIdOf(r),
      scopeType: 'COMPANY',
      scopeId: companyIdOf(r),
    });
    const anyScopePerm = (key: string) => ({
      preHandler: [
        app.authenticate,
        app.tenantCompanyGuard,
        typeof app.requireAnyScopePermission === 'function'
          ? app.requireAnyScopePermission(key, companyIdOf)
          : app.requirePermission(key, companyScope),
      ],
    });
    const bodySiteScope = (r: FastifyRequest): Promise<ScopeTarget> => {
      const b = r.body as { siteId?: string };
      if (b.siteId === undefined) throw new UnauthorizedError('SITE_REQUIRED', 'siteId required');
      return service.resolveScope(companyIdOf(r), 'site', b.siteId);
    };
    const atHazard = (r: FastifyRequest): Promise<ScopeTarget> =>
      service.resolveScope(companyIdOf(r), 'hazard', (r.params as { id: string }).id);

    // --------------------------------------------------------------- Hazards
    app.post(
      '/safety/hazards',
      {
        schema: {
          tags: ['Safety'],
          description:
            'Report a hazard. `audience.mode` = SITE (default; everyone authorized at the ' +
            'site), DEPARTMENT (audience.departmentId required — the target dept, distinct ' +
            'from reportingDepartmentId), or EMPLOYEES (audience.employeeIds required). ' +
            'GPS requires latitude+longitude together; observedAt is reporter-declared ' +
            '(createdAt remains server time). documentIds must be AVAILABLE documents ' +
            'covering this site scope.',
          body: ReportHazardBody,
        },
        ...perm('SAFETY_HAZARD_CREATE', bodySiteScope),
      },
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
      {
        schema: { tags: ['Safety'], querystring: ListQuery },
        ...anyScopePerm('SAFETY_HAZARD_READ'),
      },
      async (req) =>
        service.listHazards(
          actorOf(req),
          companyIdOf(req),
          parseListFilter(req.query as Record<string, unknown>),
        ),
    );

    app.get(
      '/safety/hazards/lifecycle',
      {
        schema: {
          tags: ['Safety'],
          description:
            'Paginated feed of all hazard lifecycle events across hazards visible to the caller.',
          querystring: HazardLifecycleListQuery,
        },
        ...anyScopePerm('SAFETY_HAZARD_READ'),
      },
      async (req) => {
        const q = req.query as Record<string, unknown>;
        const filter: HazardLifecycleFilter = {
          limit: typeof q.limit === 'number' ? q.limit : 50,
          ...(typeof q.siteId === 'string' ? { siteId: q.siteId } : {}),
          ...(typeof q.projectId === 'string' ? { projectId: q.projectId } : {}),
          ...(typeof q.hazardId === 'string' ? { hazardId: q.hazardId } : {}),
          ...(typeof q.eventType === 'string'
            ? { eventType: q.eventType as SafetyHazardEventType }
            : {}),
          ...(typeof q.from === 'string' ? { from: new Date(q.from) } : {}),
          ...(typeof q.to === 'string' ? { to: new Date(q.to) } : {}),
          ...(typeof q.cursor === 'string' ? { cursor: q.cursor } : {}),
        };
        return service.listAllHazardLifecycle(actorOf(req), companyIdOf(req), filter);
      },
    );

    app.get(
      '/safety/hazards/:id',
      { schema: { tags: ['Safety'], params: IdParams }, ...perm('SAFETY_HAZARD_READ', atHazard) },
      async (req) =>
        service.getHazard(actorOf(req), companyIdOf(req), (req.params as { id: string }).id),
    );

    app.get(
      '/safety/hazards/:id/lifecycle',
      {
        schema: {
          tags: ['Safety'],
          description:
            'Full hazard lifecycle state, allowedActions for the caller, and enriched timeline events.',
          params: IdParams,
        },
        ...perm('SAFETY_HAZARD_READ', atHazard),
      },
      async (req) =>
        service.getHazardLifecycle(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
        ),
    );

    app.patch(
      '/safety/hazards/:id',
      {
        schema: {
          tags: ['Safety'],
          description:
            'Edit a hazard while still OPEN (pre-review). The reporter may edit their own ' +
            'report; Safety reviewers may edit within scope. Audience changes re-validate ' +
            'targets and replace the employee target set.',
          params: IdParams,
          body: PatchHazardBody,
        },
        ...perm('SAFETY_HAZARD_CREATE', atHazard),
      },
      async (req) =>
        service.patchHazard(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as Parameters<SafetyService['patchHazard']>[3],
        ),
    );

    app.get(
      '/safety/hazards/:id/events',
      {
        schema: {
          tags: ['Safety'],
          description: 'Immutable domain timeline for the hazard (visibility-gated).',
          params: IdParams,
        },
        ...perm('SAFETY_HAZARD_READ', atHazard),
      },
      async (req) =>
        service.listHazardEvents(actorOf(req), companyIdOf(req), (req.params as { id: string }).id),
    );

    app.get(
      '/safety/hazards/:id/documents/:documentId',
      {
        schema: {
          tags: ['Safety'],
          description:
            'Stream a hazard evidence document — gated by hazard visibility, never ' +
            'exposes storage paths or signed URLs.',
          params: HazardDocParams,
        },
        ...perm('SAFETY_HAZARD_READ', atHazard),
      },
      async (req, reply) => {
        const { documentId } = req.params as { id: string; documentId: string };
        const res = await service.getHazardDocument(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          documentId,
        );
        return reply
          .header('content-type', res.contentType)
          .header('content-disposition', `attachment; filename="${res.fileName}"`)
          .send(res.stream);
      },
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

    // ------------------------------------------------- Lifecycle (Slice 2)
    // Claim — one eligible responder wins the OPEN row (atomic guard).
    app.post(
      '/safety/hazards/:id/accept',
      {
        schema: {
          tags: ['Safety'],
          description:
            'Claim an OPEN hazard. Requires the SAFETY_HAZARD_RESPOND operation, a ' +
            'current binding to the hazard site, and audience eligibility ' +
            '(EMPLOYEES mode: pinned target; DEPARTMENT mode: current member). ' +
            'Exactly one claim wins — a competing claim returns 409.',
          params: IdParams,
          body: AcceptHazardBody,
        },
        ...perm('SAFETY_HAZARD_RESPOND', atHazard),
      },
      async (req) =>
        service.acceptHazard(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as { expectedVersion: number },
        ),
    );

    app.post(
      '/safety/hazards/:id/assign',
      {
        schema: {
          tags: ['Safety'],
          description:
            'Assign (or reassign) a responder — PI/PD within scope or a Safety ' +
            'reviewer. The assignee must be an ACTIVE site-bound employee holding ' +
            'SAFETY_HAZARD_RESPOND and be audience-eligible.',
          params: IdParams,
          body: AssignHazardBody,
        },
        ...perm('SAFETY_HAZARD_MANAGE', atHazard),
      },
      async (req) =>
        service.assignHazard(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as { employeeId: string; expectedVersion: number },
        ),
    );

    app.post(
      '/safety/hazards/:id/progress',
      {
        schema: {
          tags: ['Safety'],
          description:
            'Record progress on the hazard — active assignee only. Moves ' +
            'ACCEPTED or RETURNED to IN_PROGRESS (RETURNED resumes before resubmission).',
          params: IdParams,
          body: ProgressHazardBody,
        },
        ...perm('SAFETY_HAZARD_RESPOND', atHazard),
      },
      async (req) =>
        service.progressHazard(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as { note?: string; expectedVersion: number },
        ),
    );

    app.post(
      '/safety/hazards/:id/resolution',
      {
        schema: {
          tags: ['Safety'],
          description:
            'Submit a resolution — active assignee only, from IN_PROGRESS. ' +
            'notes required; documentIds must be AVAILABLE documents covering ' +
            'this site scope.',
          params: IdParams,
          body: ResolutionBody,
        },
        ...perm('SAFETY_HAZARD_RESPOND', atHazard),
      },
      async (req) =>
        service.submitResolution(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as { notes: string; documentIds?: string[]; expectedVersion: number },
        ),
    );

    app.post(
      '/safety/hazards/:id/verify',
      {
        schema: {
          tags: ['Safety'],
          description:
            'Verify a submitted resolution. decision=CLOSE closes the hazard ' +
            '(requires SAFETY_HAZARD_CLOSE); decision=RETURN sends it back with ' +
            'a required reason and keeps the same assignee. The resolution ' +
            'submitter can never verify their own submission.',
          params: IdParams,
          body: VerifyResolutionBody,
        },
        ...perm('SAFETY_HAZARD_REVIEW', atHazard),
      },
      async (req) =>
        service.verifyHazardResolution(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as Parameters<SafetyService['verifyHazardResolution']>[3],
        ),
    );

    app.post(
      '/safety/hazards/:id/reopen',
      {
        schema: {
          tags: ['Safety'],
          description:
            'Reopen a CLOSED hazard with a required reason. Records a REOPENED ' +
            'event, clears the active assignee (the hazard must be claimed ' +
            'again), and preserves prior assignment/resolution history.',
          params: IdParams,
          body: ReopenHazardBody,
        },
        ...perm('SAFETY_HAZARD_REVIEW', atHazard),
      },
      async (req) =>
        service.reopenHazard(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as { reason: string; expectedVersion: number },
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
