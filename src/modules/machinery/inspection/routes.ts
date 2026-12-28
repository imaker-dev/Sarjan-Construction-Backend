// Machine Health Phase B1 — inspection execution routes.
// Every body schema is strict: additionalProperties:false at every object
// level, enforced by the strictBody preValidation hook (the ajv chain strips
// unknown keys instead of rejecting them, so schema alone is not enforcement).
// Server-owned fields — machine identity, actor identity, statuses, results,
// checklist versions, content hashes — are absent from every schema and can
// never be client-supplied.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type } from '@sinclair/typebox';
import type { ActorContext } from '../../organization/types.js';
import type { MachineInspectionService } from './service.js';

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
const DecimalString = Type.String({ pattern: '^[+-]?[0-9]+(\\.[0-9]+)?$', maxLength: 24 });
const IsoDateTime = Type.String({ format: 'date-time' });

// ---------------------------------------------------------------------------
// strictBody — same raw-body unknown-key rejection as the health routes.
// ---------------------------------------------------------------------------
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

// ---------------------------------------------------------------------------
// Shared schema fragments
// ---------------------------------------------------------------------------
const IdParams = Type.Object({ id: Uuid });
const MachineParams = Type.Object({ machineId: Uuid });
const PaginationQuery = {
  cursor: Type.Optional(Type.String({ maxLength: 200 })),
  limit: Type.Optional(Type.String({ pattern: '^[0-9]{1,3}$' })),
};
const asLimit = (v: string | undefined): number | undefined =>
  v === undefined ? undefined : Math.max(1, Math.min(100, Number.parseInt(v, 10) || 25));
// exactOptionalPropertyTypes: an explicit undefined is not an omitted key —
// strip undefined-valued keys from filter objects before handing them down.
const compact = <T extends object>(obj: T): T =>
  Object.fromEntries(
    Object.entries(obj as Record<string, unknown>).filter(([, v]) => v !== undefined),
  ) as T;

const PurposeLiteral = Type.Union([
  Type.Literal('INITIAL_RECEIPT'),
  Type.Literal('PRE_USE'),
  Type.Literal('PERIODIC'),
  Type.Literal('POST_REPAIR'),
  Type.Literal('RELOCATION_REASSEMBLY'),
]);
const AssignmentModeLiteral = Type.Union([
  Type.Literal('DEPARTMENT'),
  Type.Literal('EMPLOYEE'),
  Type.Literal('EMPLOYEE_SET'),
]);
const TaskStatusLiteral = Type.Union([
  Type.Literal('OPEN'),
  Type.Literal('ASSIGNED'),
  Type.Literal('IN_PROGRESS'),
  Type.Literal('AWAITING_REVIEW'),
  Type.Literal('RETURNED'),
  Type.Literal('COMPLETED'),
  Type.Literal('ESCALATED_UNASSIGNED'),
  Type.Literal('CANCELLED'),
]);

// ---------------------------------------------------------------------------
// Task bodies
// ---------------------------------------------------------------------------
const CreateTaskBody = Type.Object(
  {
    machineId: Uuid,
    purpose: Type.Union([
      Type.Literal('PRE_USE'),
      Type.Literal('PERIODIC'),
      Type.Literal('POST_REPAIR'),
      Type.Literal('RELOCATION_REASSEMBLY'),
    ]),
    assignmentMode: AssignmentModeLiteral,
    assignedDepartmentId: Type.Optional(Type.Union([Uuid, Type.Null()])),
    leadEmployeeId: Type.Optional(Type.Union([Uuid, Type.Null()])),
    contributorEmployeeIds: Type.Optional(Type.Array(Uuid, { maxItems: 20 })),
    dueAt: Type.Optional(Type.Union([IsoDateTime, Type.Null()])),
    deadlineAt: Type.Optional(Type.Union([IsoDateTime, Type.Null()])),
    instructions: Type.Optional(Type.Union([Type.String({ maxLength: 2000 }), Type.Null()])),
    supportingDocumentIds: Type.Optional(Type.Array(Uuid, { maxItems: 10 })),
    reviewerPrincipalId: Type.Optional(Type.Union([Uuid, Type.Null()])),
    idempotencyKey: IdempotencyKey,
  },
  { additionalProperties: false },
);

const TaskActionBody = Type.Object(
  { expectedVersion: Type.Integer({ minimum: 0 }) },
  { additionalProperties: false },
);

const ReassignBody = Type.Object(
  {
    expectedVersion: Type.Integer({ minimum: 0 }),
    reason: Type.String({ minLength: 10, maxLength: 1000 }),
    assignmentMode: AssignmentModeLiteral,
    assignedDepartmentId: Type.Optional(Type.Union([Uuid, Type.Null()])),
    leadEmployeeId: Type.Optional(Type.Union([Uuid, Type.Null()])),
    contributorEmployeeIds: Type.Optional(Type.Array(Uuid, { maxItems: 20 })),
  },
  { additionalProperties: false },
);

const CancelTaskBody = Type.Object(
  {
    expectedVersion: Type.Integer({ minimum: 0 }),
    reason: Type.String({ minLength: 10, maxLength: 1000 }),
  },
  { additionalProperties: false },
);

const TaskListQuery = Type.Object({
  status: Type.Optional(TaskStatusLiteral),
  machineId: Type.Optional(Uuid),
  siteId: Type.Optional(Uuid),
  purpose: Type.Optional(PurposeLiteral),
  assignedDepartmentId: Type.Optional(Uuid),
  overdueOnly: Type.Optional(Type.Union([Type.Literal('true'), Type.Literal('false')])),
  ...PaginationQuery,
});

// ---------------------------------------------------------------------------
// Report bodies
// ---------------------------------------------------------------------------
const AnswerSchema = Type.Object(
  {
    itemKey: Type.String({ minLength: 1, maxLength: 120 }),
    answer: Type.Union([
      Type.Literal('PASS'),
      Type.Literal('FAIL'),
      Type.Literal('ATTENTION'),
      Type.Literal('NOT_APPLICABLE'),
      Type.Literal('PENDING'),
    ]),
    measurementValue: Type.Optional(Type.Union([DecimalString, Type.Null()])),
    measurementUnit: Type.Optional(Type.Union([Type.String({ maxLength: 20 }), Type.Null()])),
    text: Type.Optional(Type.Union([Type.String({ maxLength: 2000 }), Type.Null()])),
    choice: Type.Optional(Type.Union([Type.String({ maxLength: 100 }), Type.Null()])),
    remarks: Type.Optional(Type.Union([Type.String({ maxLength: 2000 }), Type.Null()])),
    naExplanation: Type.Optional(Type.Union([Type.String({ maxLength: 1000 }), Type.Null()])),
    photoDocumentIds: Type.Optional(Type.Array(Uuid, { maxItems: 10 })),
    capturedAt: Type.Optional(Type.Union([IsoDateTime, Type.Null()])),
    // answeredByEmployeeId and serverRecordedAt are server-owned — absent and
    // rejected by additionalProperties:false + strictBody.
  },
  { additionalProperties: false },
);

const FuelObservationSchema = Type.Object(
  {
    method: Type.Union([
      Type.Literal('LITRES'),
      Type.Literal('PERCENTAGE'),
      Type.Literal('GAUGE_OBSERVATION'),
      Type.Literal('UNKNOWN'),
      Type.Literal('NOT_APPLICABLE'),
    ]),
    litres: Type.Optional(Type.Union([DecimalString, Type.Null()])),
    percentage: Type.Optional(Type.Union([DecimalString, Type.Null()])),
    gaugeText: Type.Optional(Type.Union([Type.String({ maxLength: 200 }), Type.Null()])),
    tankCapacityLitres: Type.Optional(Type.Union([DecimalString, Type.Null()])),
    capacityVerified: Type.Optional(Type.Boolean()),
    methodNote: Type.Optional(Type.Union([Type.String({ maxLength: 500 }), Type.Null()])),
  },
  { additionalProperties: false },
);

const DamageObservationSchema = Type.Object(
  {
    // Stable observation identity — survives editing, reordering, retries,
    // return, and resubmission. Client-supplied when synchronizing offline
    // captures; the server assigns one at first save when absent.
    observationKey: Type.Optional(
      Type.Union([
        Type.String({ minLength: 1, maxLength: 60, pattern: '^[A-Za-z0-9][A-Za-z0-9_-]*$' }),
        Type.Null(),
      ]),
    ),
    severity: Type.Union([
      Type.Literal('LOW'),
      Type.Literal('MEDIUM'),
      Type.Literal('HIGH'),
      Type.Literal('CRITICAL'),
    ]),
    description: Type.String({ minLength: 5, maxLength: 2000 }),
    itemKey: Type.Optional(Type.Union([Type.String({ maxLength: 120 }), Type.Null()])),
    immediateAction: Type.Optional(Type.Union([Type.String({ maxLength: 1000 }), Type.Null()])),
    photoDocumentIds: Type.Optional(Type.Array(Uuid, { maxItems: 10 })),
  },
  { additionalProperties: false },
);

const DocumentFindingSchema = Type.Object(
  {
    documentTypeKey: Type.String({ minLength: 1, maxLength: 120 }),
    finding: Type.Union([
      Type.Literal('PRESENT_VALID'),
      Type.Literal('PRESENT_EXPIRED'),
      Type.Literal('MISSING'),
      Type.Literal('NOT_CHECKED'),
    ]),
    remarks: Type.Optional(Type.Union([Type.String({ maxLength: 1000 }), Type.Null()])),
  },
  { additionalProperties: false },
);

const GeneralConditionSchema = Type.Object(
  {
    summary: Type.Optional(Type.Union([Type.String({ maxLength: 2000 }), Type.Null()])),
    conditionRating: Type.Optional(
      Type.Union([Type.Literal('GOOD'), Type.Literal('FAIR'), Type.Literal('POOR'), Type.Null()]),
    ),
    notes: Type.Optional(Type.Union([Type.String({ maxLength: 2000 }), Type.Null()])),
  },
  { additionalProperties: false },
);

const InitialReceiptSchema = Type.Object(
  {
    handoverAt: Type.Optional(Type.Union([IsoDateTime, Type.Null()])),
    handoverByName: Type.Optional(Type.Union([Type.String({ maxLength: 200 }), Type.Null()])),
    receivedByEmployeeId: Type.Optional(Type.Union([Uuid, Type.Null()])),
    arrivalPhotoDocumentIds: Type.Optional(Type.Array(Uuid, { maxItems: 10 })),
    identityPlatePhotoDocumentIds: Type.Optional(Type.Array(Uuid, { maxItems: 10 })),
    existingDamageNotes: Type.Optional(Type.Union([Type.String({ maxLength: 2000 }), Type.Null()])),
    existingDamagePhotoDocumentIds: Type.Optional(Type.Array(Uuid, { maxItems: 10 })),
    startingHourMeter: Type.Optional(Type.Union([DecimalString, Type.Null()])),
    startingOdometer: Type.Optional(Type.Union([DecimalString, Type.Null()])),
    accessories: Type.Optional(
      Type.Array(
        Type.Object(
          {
            item: Type.String({ minLength: 1, maxLength: 200 }),
            present: Type.Boolean(),
            notes: Type.Optional(Type.Union([Type.String({ maxLength: 500 }), Type.Null()])),
          },
          { additionalProperties: false },
        ),
        { maxItems: 50 },
      ),
    ),
    discrepancies: Type.Optional(Type.Union([Type.String({ maxLength: 2000 }), Type.Null()])),
    acknowledgementDocumentIds: Type.Optional(Type.Array(Uuid, { maxItems: 10 })),
  },
  { additionalProperties: false },
);

const SaveDraftBody = Type.Object(
  {
    expectedVersion: Type.Integer({ minimum: 0 }),
    answers: Type.Optional(Type.Array(AnswerSchema, { maxItems: 500 })),
    meterReadingHours: Type.Optional(Type.Union([DecimalString, Type.Null()])),
    meterReadingKm: Type.Optional(Type.Union([DecimalString, Type.Null()])),
    meterEvidenceDocumentId: Type.Optional(Type.Union([Uuid, Type.Null()])),
    fuelObservation: Type.Optional(Type.Union([FuelObservationSchema, Type.Null()])),
    generalCondition: Type.Optional(Type.Union([GeneralConditionSchema, Type.Null()])),
    damageObservations: Type.Optional(Type.Array(DamageObservationSchema, { maxItems: 50 })),
    documentFindings: Type.Optional(Type.Array(DocumentFindingSchema, { maxItems: 50 })),
    initialReceipt: Type.Optional(Type.Union([InitialReceiptSchema, Type.Null()])),
    // Conscious adoption/correction of another inspector's answers after
    // reassignment: the replacement inspector explicitly lists the item keys
    // they take responsibility for. Original authorship is never erased.
    adoptItemKeys: Type.Optional(Type.Array(Type.String({ maxLength: 120 }), { maxItems: 500 })),
  },
  { additionalProperties: false },
);

const SubmitReportBody = Type.Object(
  {
    expectedVersion: Type.Integer({ minimum: 0 }),
    declarationText: Type.String({ minLength: 10, maxLength: 2000 }),
    observedAt: Type.Optional(Type.Union([IsoDateTime, Type.Null()])),
  },
  { additionalProperties: false },
);

const ReviewReportBody = Type.Object(
  {
    revision: Type.Integer({ minimum: 1 }),
    decision: Type.Union([
      Type.Literal('ACCEPTED'),
      Type.Literal('RETURNED'),
      Type.Literal('REINSPECTION_REQUIRED'),
    ]),
    notes: Type.String({ minLength: 10, maxLength: 2000 }),
  },
  { additionalProperties: false },
);

// ---------------------------------------------------------------------------
// Damage / hold / placement bodies
// ---------------------------------------------------------------------------
const CreateDamageReportBody = Type.Object(
  {
    severity: Type.Union([
      Type.Literal('LOW'),
      Type.Literal('MEDIUM'),
      Type.Literal('HIGH'),
      Type.Literal('CRITICAL'),
    ]),
    description: Type.String({ minLength: 5, maxLength: 2000 }),
    itemKey: Type.Optional(Type.Union([Type.String({ maxLength: 120 }), Type.Null()])),
    immediateAction: Type.Optional(Type.Union([Type.String({ maxLength: 1000 }), Type.Null()])),
    photoDocumentIds: Type.Optional(Type.Array(Uuid, { maxItems: 10 })),
    observedAt: Type.Optional(Type.Union([IsoDateTime, Type.Null()])),
    idempotencyKey: IdempotencyKey,
  },
  { additionalProperties: false },
);

const CreateHoldBody = Type.Object(
  {
    reason: Type.String({ minLength: 10, maxLength: 1000 }),
    idempotencyKey: IdempotencyKey,
  },
  { additionalProperties: false },
);

const CreatePlacementBody = Type.Object(
  {
    kind: Type.Union([Type.Literal('GARAGE'), Type.Literal('WORKSHOP'), Type.Literal('OFFSITE')]),
    reason: Type.String({ minLength: 5, maxLength: 1000 }),
    locationDescription: Type.Optional(Type.Union([Type.String({ maxLength: 500 }), Type.Null()])),
    workshopReference: Type.Optional(Type.Union([Type.String({ maxLength: 200 }), Type.Null()])),
    damageReportId: Type.Optional(Type.Union([Uuid, Type.Null()])),
    safetyHoldId: Type.Optional(Type.Union([Uuid, Type.Null()])),
    healthReportId: Type.Optional(Type.Union([Uuid, Type.Null()])),
    responsibleEmployeeId: Type.Optional(Type.Union([Uuid, Type.Null()])),
    photoDocumentIds: Type.Optional(Type.Array(Uuid, { maxItems: 10 })),
    expectedReturnAt: Type.Optional(Type.Union([IsoDateTime, Type.Null()])),
    idempotencyKey: IdempotencyKey,
  },
  { additionalProperties: false },
);

const ClosePlacementBody = Type.Object(
  {
    expectedVersion: Type.Integer({ minimum: 0 }),
    actualReturnAt: Type.Optional(Type.Union([IsoDateTime, Type.Null()])),
    closeNotes: Type.Optional(Type.Union([Type.String({ maxLength: 2000 }), Type.Null()])),
  },
  { additionalProperties: false },
);

const SettingsBody = Type.Object(
  {
    initialReceiptDepartmentId: Type.Union([Uuid, Type.Null()]),
    // Explicit initial-receipt routing policy. MACHINE_DEPARTMENT = conscious
    // fallback to the machine's backing department; CONFIGURED_DEPARTMENT =
    // the referenced department (validated ACTIVE + scope-compatible per
    // machine at trigger time). Absent policy = configuration gap, never a
    // silent default.
    initialReceiptRoutingMode: Type.Optional(
      Type.Union([
        Type.Literal('MACHINE_DEPARTMENT'),
        Type.Literal('CONFIGURED_DEPARTMENT'),
        Type.Null(),
      ]),
    ),
    // Durable rollout boundary for the backstop repair scan: only machines
    // created at/after this instant are recovered. NULL/absent disables the
    // scan — pre-existing fleet machines are never silently backfilled.
    initialReceiptScanSince: Type.Optional(Type.Union([IsoDateTime, Type.Null()])),
    expectedVersion: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  { additionalProperties: false },
);

const ReportListQuery = Type.Object({
  purpose: Type.Optional(PurposeLiteral),
  status: Type.Optional(Type.String({ maxLength: 40 })),
  ...PaginationQuery,
});
const DamageListQuery = Type.Object({
  status: Type.Optional(Type.Union([Type.Literal('OPEN'), Type.Literal('CLOSED')])),
  ...PaginationQuery,
});
const MyTasksQuery = Type.Object({
  status: Type.Optional(TaskStatusLiteral),
  view: Type.Optional(Type.Union([Type.Literal('active'), Type.Literal('history')])),
  ...PaginationQuery,
});

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------
export function machineInspectionRoutes(
  service: MachineInspectionService,
  // B2-3 — reminder status/history read reusing the task's read authority:
  // the service method performs the identical scope check before listing.
  reminders?: { listForTask: (companyId: string, taskId: string) => Promise<unknown> },
) {
  return async function routes(app: FastifyInstance): Promise<void> {
    const guard = [app.authenticate, app.tenantCompanyGuard];

    // ----- settings -----
    app.get('/machinery/inspection/settings', { preHandler: guard }, async (request) => {
      return service.getSettings(actorOf(request), companyIdOf(request));
    });
    app.put(
      '/machinery/inspection/settings',
      {
        preHandler: guard,
        schema: { body: SettingsBody },
        preValidation: [strictBody(SettingsBody as unknown as JsonSchemaNode)],
      },
      async (request) => {
        return service.putSettings(actorOf(request), companyIdOf(request), request.body as never);
      },
    );

    // ----- task administration (PI/PD oversight + assign authority) -----
    app.post(
      '/machinery/inspection/tasks',
      {
        preHandler: guard,
        schema: { body: CreateTaskBody },
        preValidation: [strictBody(CreateTaskBody as unknown as JsonSchemaNode)],
      },
      async (request) => {
        return service.createTask(actorOf(request), companyIdOf(request), request.body as never);
      },
    );
    app.get(
      '/machinery/inspection/tasks',
      { preHandler: guard, schema: { querystring: TaskListQuery } },
      async (request) => {
        const q = request.query as Record<string, string | undefined>;
        return service.listTasks(
          actorOf(request),
          companyIdOf(request),
          compact({
            status: q.status,
            machineId: q.machineId,
            siteId: q.siteId,
            purpose: q.purpose,
            assignedDepartmentId: q.assignedDepartmentId,
            overdueOnly: q.overdueOnly === 'true',
            cursor: q.cursor,
            limit: asLimit(q.limit),
          }),
        );
      },
    );
    app.get(
      '/machinery/inspection/tasks/:id',
      { preHandler: guard, schema: { params: IdParams } },
      async (request) => {
        return service.getTask(
          actorOf(request),
          companyIdOf(request),
          (request.params as { id: string }).id,
        );
      },
    );
    if (reminders !== undefined) {
      app.get(
        '/machinery/inspection/tasks/:id/reminders',
        { preHandler: guard, schema: { params: IdParams } },
        async (request) => {
          // Read authority is the task read itself — no separate rule.
          const taskDetail = await service.getTask(
            actorOf(request),
            companyIdOf(request),
            (request.params as { id: string }).id,
          );
          return {
            reminders: await reminders.listForTask(
              companyIdOf(request),
              (request.params as { id: string }).id,
            ),
            machine: taskDetail.item?.machine ?? null,
            contract:
              'PENDING rows fire at scheduledForUtc; SENT rows carried their outbox event in the same commit; SUPERSEDED rows were terminated by completion/cancellation and never fired',
          };
        },
      );
    }
    app.get(
      '/machinery/inspection/tasks/:id/history',
      { preHandler: guard, schema: { params: IdParams } },
      async (request) => {
        return service.taskHistory(
          actorOf(request),
          companyIdOf(request),
          (request.params as { id: string }).id,
        );
      },
    );
    app.post(
      '/machinery/inspection/tasks/:id/reassign',
      {
        preHandler: guard,
        schema: { params: IdParams, body: ReassignBody },
        preValidation: [strictBody(ReassignBody as unknown as JsonSchemaNode)],
      },
      async (request) => {
        return service.reassignTask(
          actorOf(request),
          companyIdOf(request),
          (request.params as { id: string }).id,
          request.body as never,
        );
      },
    );
    app.post(
      '/machinery/inspection/tasks/:id/cancel',
      {
        preHandler: guard,
        schema: { params: IdParams, body: CancelTaskBody },
        preValidation: [strictBody(CancelTaskBody as unknown as JsonSchemaNode)],
      },
      async (request) => {
        return service.cancelTask(
          actorOf(request),
          companyIdOf(request),
          (request.params as { id: string }).id,
          request.body as never,
        );
      },
    );

    // ----- inspector work surface -----
    app.get(
      '/machinery/inspection/my-tasks',
      { preHandler: guard, schema: { querystring: MyTasksQuery } },
      async (request) => {
        const q = request.query as Record<string, string | undefined>;
        return service.myTasks(
          actorOf(request),
          companyIdOf(request),
          compact({
            status: q.status,
            view: q.view,
            cursor: q.cursor,
            limit: asLimit(q.limit),
          }),
        );
      },
    );
    app.get(
      '/machinery/inspection/department-inbox',
      { preHandler: guard, schema: { querystring: MyTasksQuery } },
      async (request) => {
        const q = request.query as Record<string, string | undefined>;
        return service.departmentInbox(
          actorOf(request),
          companyIdOf(request),
          compact({
            cursor: q.cursor,
            limit: asLimit(q.limit),
          }),
        );
      },
    );
    app.post(
      '/machinery/inspection/tasks/:id/claim',
      {
        preHandler: guard,
        schema: { params: IdParams, body: TaskActionBody },
        preValidation: [strictBody(TaskActionBody as unknown as JsonSchemaNode)],
      },
      async (request) => {
        return service.claimTask(
          actorOf(request),
          companyIdOf(request),
          (request.params as { id: string }).id,
          request.body as never,
        );
      },
    );
    app.post(
      '/machinery/inspection/tasks/:id/start',
      {
        preHandler: guard,
        schema: { params: IdParams, body: TaskActionBody },
        preValidation: [strictBody(TaskActionBody as unknown as JsonSchemaNode)],
      },
      async (request) => {
        return service.startTask(
          actorOf(request),
          companyIdOf(request),
          (request.params as { id: string }).id,
          request.body as never,
        );
      },
    );

    // ----- reports -----
    app.put(
      '/machinery/inspection/reports/:id/draft',
      {
        preHandler: guard,
        schema: { params: IdParams, body: SaveDraftBody },
        preValidation: [strictBody(SaveDraftBody as unknown as JsonSchemaNode)],
      },
      async (request) => {
        return service.saveDraft(
          actorOf(request),
          companyIdOf(request),
          (request.params as { id: string }).id,
          request.body as never,
        );
      },
    );
    app.post(
      '/machinery/inspection/reports/:id/submit',
      {
        preHandler: guard,
        schema: { params: IdParams, body: SubmitReportBody },
        preValidation: [strictBody(SubmitReportBody as unknown as JsonSchemaNode)],
      },
      async (request) => {
        return service.submitReport(
          actorOf(request),
          companyIdOf(request),
          (request.params as { id: string }).id,
          request.body as never,
        );
      },
    );
    app.post(
      '/machinery/inspection/reports/:id/review',
      {
        preHandler: guard,
        schema: { params: IdParams, body: ReviewReportBody },
        preValidation: [strictBody(ReviewReportBody as unknown as JsonSchemaNode)],
      },
      async (request) => {
        return service.reviewReport(
          actorOf(request),
          companyIdOf(request),
          (request.params as { id: string }).id,
          request.body as never,
        );
      },
    );
    app.get(
      '/machinery/inspection/reports/:id',
      { preHandler: guard, schema: { params: IdParams } },
      async (request) => {
        return service.getReport(
          actorOf(request),
          companyIdOf(request),
          (request.params as { id: string }).id,
        );
      },
    );

    // ----- machine-scoped: damage, holds, placements, readiness, history -----
    app.post(
      '/machinery/inspection/machines/:machineId/damage-reports',
      {
        preHandler: guard,
        schema: { params: MachineParams, body: CreateDamageReportBody },
        preValidation: [strictBody(CreateDamageReportBody as unknown as JsonSchemaNode)],
      },
      async (request) => {
        return service.createDamageReport(
          actorOf(request),
          companyIdOf(request),
          (request.params as { machineId: string }).machineId,
          request.body as never,
        );
      },
    );
    app.get(
      '/machinery/inspection/machines/:machineId/damage-reports',
      { preHandler: guard, schema: { params: MachineParams, querystring: DamageListQuery } },
      async (request) => {
        const q = request.query as Record<string, string | undefined>;
        return service.listDamageReports(
          actorOf(request),
          companyIdOf(request),
          (request.params as { machineId: string }).machineId,
          compact({ status: q.status, cursor: q.cursor, limit: asLimit(q.limit) }),
        );
      },
    );
    app.post(
      '/machinery/inspection/machines/:machineId/holds',
      {
        preHandler: guard,
        schema: { params: MachineParams, body: CreateHoldBody },
        preValidation: [strictBody(CreateHoldBody as unknown as JsonSchemaNode)],
      },
      async (request) => {
        return service.createManualHold(
          actorOf(request),
          companyIdOf(request),
          (request.params as { machineId: string }).machineId,
          request.body as never,
        );
      },
    );
    app.get(
      '/machinery/inspection/machines/:machineId/holds',
      { preHandler: guard, schema: { params: MachineParams } },
      async (request) => {
        return service.listHolds(
          actorOf(request),
          companyIdOf(request),
          (request.params as { machineId: string }).machineId,
        );
      },
    );
    app.post(
      '/machinery/inspection/machines/:machineId/placements',
      {
        preHandler: guard,
        schema: { params: MachineParams, body: CreatePlacementBody },
        preValidation: [strictBody(CreatePlacementBody as unknown as JsonSchemaNode)],
      },
      async (request) => {
        return service.createPlacement(
          actorOf(request),
          companyIdOf(request),
          (request.params as { machineId: string }).machineId,
          request.body as never,
        );
      },
    );
    app.get(
      '/machinery/inspection/machines/:machineId/placements',
      { preHandler: guard, schema: { params: MachineParams } },
      async (request) => {
        return service.listPlacements(
          actorOf(request),
          companyIdOf(request),
          (request.params as { machineId: string }).machineId,
        );
      },
    );
    app.post(
      '/machinery/inspection/placements/:id/close',
      {
        preHandler: guard,
        schema: { params: IdParams, body: ClosePlacementBody },
        preValidation: [strictBody(ClosePlacementBody as unknown as JsonSchemaNode)],
      },
      async (request) => {
        return service.closePlacement(
          actorOf(request),
          companyIdOf(request),
          (request.params as { id: string }).id,
          request.body as never,
        );
      },
    );
    app.get(
      '/machinery/inspection/machines/:machineId/readiness-preview',
      { preHandler: guard, schema: { params: MachineParams } },
      async (request) => {
        return service.readinessPreview(
          actorOf(request),
          companyIdOf(request),
          (request.params as { machineId: string }).machineId,
        );
      },
    );
    app.get(
      '/machinery/inspection/machines/:machineId/health-reports',
      { preHandler: guard, schema: { params: MachineParams, querystring: ReportListQuery } },
      async (request) => {
        const q = request.query as Record<string, string | undefined>;
        return service.listMachineReports(
          actorOf(request),
          companyIdOf(request),
          (request.params as { machineId: string }).machineId,
          compact({
            purpose: q.purpose,
            status: q.status,
            cursor: q.cursor,
            limit: asLimit(q.limit),
          }),
        );
      },
    );
    app.get(
      '/machinery/inspection/machines/:machineId/health-history',
      { preHandler: guard, schema: { params: MachineParams } },
      async (request) => {
        return service.healthHistory(
          actorOf(request),
          companyIdOf(request),
          (request.params as { machineId: string }).machineId,
        );
      },
    );
  };
}
