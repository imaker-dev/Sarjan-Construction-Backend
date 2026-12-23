// Machine Health B2-1 — inspection plan routes. Configuration, lifecycle,
// and preview only: no execution surface exists here because none exists in
// the milestone. Every body is strict (additionalProperties:false enforced by
// the strictBody preValidation hook); server-owned fields — site-derived
// timezone, project derivation, statuses, revision counters — are absent from
// every schema and can never be client-supplied.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type } from '@sinclair/typebox';
import type { ActorContext } from '../../organization/types.js';
import type { MachineInspectionPlanService } from './plan-service.js';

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

// ---------------------------------------------------------------------------
// strictBody — identical raw-body unknown-key rejection as the B1 routes.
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
// Schemas
// ---------------------------------------------------------------------------
const IdParams = Type.Object({ id: Uuid });

const WeekdayLiteral = Type.Union([
  Type.Literal('MON'),
  Type.Literal('TUE'),
  Type.Literal('WED'),
  Type.Literal('THU'),
  Type.Literal('FRI'),
  Type.Literal('SAT'),
  Type.Literal('SUN'),
]);
const CivilDate = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' });
const MinutesSinceMidnight = Type.Integer({ minimum: 0, maximum: 1439 });

const ScheduleSchema = Type.Object(
  {
    kind: Type.Union([
      Type.Literal('ONCE'),
      Type.Literal('DAILY'),
      Type.Literal('WEEKLY'),
      Type.Literal('CUSTOM_INTERVAL'),
    ]),
    intervalValue: Type.Optional(Type.Integer({ minimum: 1, maximum: 52 })),
    intervalUnit: Type.Optional(Type.Union([Type.Literal('DAYS'), Type.Literal('WEEKS')])),
    weekdays: Type.Optional(Type.Array(WeekdayLiteral, { minItems: 1, maxItems: 7 })),
    startDate: CivilDate,
    endDate: Type.Optional(Type.Union([CivilDate, Type.Null()])),
    dueTimeMinutes: MinutesSinceMidnight,
    completionDeadlineMinutes: MinutesSinceMidnight,
  },
  { additionalProperties: false },
);

const MachineSelectionSchema = Type.Object(
  {
    mode: Type.Union([
      Type.Literal('MACHINE_LIST'),
      Type.Literal('CATEGORY'),
      Type.Literal('ALL_IN_SITE'),
    ]),
    machineIds: Type.Optional(Type.Array(Uuid, { maxItems: 500 })),
    categoryIds: Type.Optional(Type.Array(Uuid, { maxItems: 50 })),
    includeFutureMachines: Type.Boolean(),
  },
  { additionalProperties: false },
);

const AssignmentRuleSchema = Type.Object(
  {
    mode: Type.Union([
      Type.Literal('DEPARTMENT'),
      Type.Literal('EMPLOYEE'),
      Type.Literal('EMPLOYEE_SET'),
    ]),
    departmentId: Type.Optional(Uuid),
    employeeId: Type.Optional(Uuid),
    leadEmployeeId: Type.Optional(Uuid),
    contributorEmployeeIds: Type.Optional(Type.Array(Uuid, { maxItems: 20 })),
  },
  { additionalProperties: false },
);

const ReminderPolicySchema = Type.Object(
  {
    offsetsMinutes: Type.Array(Type.Integer({ minimum: 1, maximum: 10080 }), {
      minItems: 0,
      maxItems: 5,
    }),
    overdueReminders: Type.Object(
      {
        enabled: Type.Boolean(),
        intervalMinutes: Type.Optional(Type.Integer({ minimum: 30, maximum: 10080 })),
        maxCount: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
      },
      { additionalProperties: false },
    ),
    escalation: Type.Object(
      {
        enabled: Type.Boolean(),
        afterMinutesOverdue: Type.Optional(Type.Integer({ minimum: 1, maximum: 10080 })),
        recipientRule: Type.Optional(
          Type.Union([
            Type.Literal('PLAN_OWNER'),
            Type.Literal('PI_PD_IN_SCOPE'),
            Type.Literal('EXPLICIT_PRINCIPALS'),
          ]),
        ),
        explicitPrincipalIds: Type.Optional(Type.Array(Uuid, { maxItems: 10 })),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

const PlanPurposeLiteral = Type.Union([
  Type.Literal('PRE_USE'),
  Type.Literal('PERIODIC'),
  Type.Literal('POST_REPAIR'),
  Type.Literal('RELOCATION_REASSEMBLY'),
]);

const CreatePlanBody = Type.Object(
  {
    idempotencyKey: IdempotencyKey,
    name: Type.String({ minLength: 1, maxLength: 200 }),
    purpose: PlanPurposeLiteral,
    siteId: Uuid,
    machineSelection: MachineSelectionSchema,
    schedule: ScheduleSchema,
    assignmentRule: AssignmentRuleSchema,
    reminderPolicy: ReminderPolicySchema,
  },
  { additionalProperties: false },
);

const EditPlanBody = Type.Object(
  {
    expectedVersion: Type.Integer({ minimum: 0 }),
    name: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    machineSelection: Type.Optional(MachineSelectionSchema),
    schedule: Type.Optional(ScheduleSchema),
    timezone: Type.Optional(Type.String({ minLength: 1, maxLength: 60 })),
    assignmentRule: Type.Optional(AssignmentRuleSchema),
    reminderPolicy: Type.Optional(ReminderPolicySchema),
    changeReason: Type.Optional(Type.Union([Type.String({ maxLength: 1000 }), Type.Null()])),
  },
  { additionalProperties: false },
);

const LifecycleBody = Type.Object(
  { expectedVersion: Type.Integer({ minimum: 0 }) },
  { additionalProperties: false },
);

const OccurrenceListQuery = Type.Object({
  status: Type.Optional(
    Type.Union([
      Type.Literal('PENDING'),
      Type.Literal('MATERIALIZED'),
      Type.Literal('SUPERSEDED'),
      Type.Literal('CANCELLED'),
      Type.Literal('MISSED'),
    ]),
  ),
  cursor: Type.Optional(Type.String({ maxLength: 200 })),
  limit: Type.Optional(Type.String({ pattern: '^[0-9]{1,3}$' })),
});

const OccurrenceParams = Type.Object({ id: Uuid, occurrenceId: Uuid });

const RecoverFanoutBody = Type.Object(
  { reason: Type.String({ minLength: 10, maxLength: 1000 }) },
  { additionalProperties: false },
);

const PlanListQuery = Type.Object({
  status: Type.Optional(
    Type.Union([
      Type.Literal('DRAFT'),
      Type.Literal('ACTIVE'),
      Type.Literal('PAUSED'),
      Type.Literal('RETIRED'),
    ]),
  ),
  siteId: Type.Optional(Uuid),
  purpose: Type.Optional(PlanPurposeLiteral),
  cursor: Type.Optional(Type.String({ maxLength: 200 })),
  limit: Type.Optional(Type.String({ pattern: '^[0-9]{1,3}$' })),
});

const PreviewQuery = Type.Object({
  count: Type.Optional(Type.String({ pattern: '^[0-9]{1,2}$' })),
});

const asLimit = (v: string | undefined): number | undefined =>
  v === undefined ? undefined : Math.max(1, Math.min(100, Number.parseInt(v, 10) || 25));
const compact = <T extends object>(obj: T): T =>
  Object.fromEntries(
    Object.entries(obj as Record<string, unknown>).filter(([, v]) => v !== undefined),
  ) as T;

export function machineInspectionPlanRoutes(service: MachineInspectionPlanService) {
  return async function routes(app: FastifyInstance): Promise<void> {
    const guard = [app.authenticate, app.tenantCompanyGuard];

    app.post(
      '/machinery/inspection/plans',
      {
        preHandler: guard,
        schema: { body: CreatePlanBody },
        preValidation: [strictBody(CreatePlanBody as unknown as JsonSchemaNode)],
      },
      async (request, reply) => {
        const result = await service.createPlan(
          actorOf(request),
          companyIdOf(request),
          request.body as never,
        );
        // 201 for genuine creation, 200 for idempotent replay — the caller
        // always learns whether their retry actually created anything.
        return reply.code(result.idempotent ? 200 : 201).send(result);
      },
    );

    app.get(
      '/machinery/inspection/plans',
      { preHandler: guard, schema: { querystring: PlanListQuery } },
      async (request) => {
        const q = request.query as Record<string, string | undefined>;
        return service.listPlans(
          actorOf(request),
          companyIdOf(request),
          compact({
            status: q.status,
            siteId: q.siteId,
            purpose: q.purpose,
            cursor: q.cursor,
            limit: asLimit(q.limit),
          }),
        );
      },
    );

    app.get(
      '/machinery/inspection/plans/:id',
      { preHandler: guard, schema: { params: IdParams } },
      async (request) => {
        return service.getPlan(
          actorOf(request),
          companyIdOf(request),
          (request.params as { id: string }).id,
        );
      },
    );

    app.get(
      '/machinery/inspection/plans/:id/revisions',
      { preHandler: guard, schema: { params: IdParams } },
      async (request) => {
        return service.listRevisions(
          actorOf(request),
          companyIdOf(request),
          (request.params as { id: string }).id,
        );
      },
    );

    app.get(
      '/machinery/inspection/plans/:id/preview',
      { preHandler: guard, schema: { params: IdParams, querystring: PreviewQuery } },
      async (request) => {
        const q = request.query as { count?: string | undefined };
        const count =
          q.count === undefined
            ? 10
            : Math.max(1, Math.min(25, Number.parseInt(q.count, 10) || 10));
        return service.previewSchedule(
          actorOf(request),
          companyIdOf(request),
          (request.params as { id: string }).id,
          count,
        );
      },
    );

    app.put(
      '/machinery/inspection/plans/:id',
      {
        preHandler: guard,
        schema: { params: IdParams, body: EditPlanBody },
        preValidation: [strictBody(EditPlanBody as unknown as JsonSchemaNode)],
      },
      async (request) => {
        return service.editPlan(
          actorOf(request),
          companyIdOf(request),
          (request.params as { id: string }).id,
          request.body as never,
        );
      },
    );

    for (const action of ['activate', 'pause', 'resume', 'retire'] as const) {
      app.post(
        `/machinery/inspection/plans/:id/${action}`,
        {
          preHandler: guard,
          schema: { params: IdParams, body: LifecycleBody },
          preValidation: [strictBody(LifecycleBody as unknown as JsonSchemaNode)],
        },
        async (request) => {
          const body = request.body as { expectedVersion: number };
          const id = (request.params as { id: string }).id;
          const actor = actorOf(request);
          const companyId = companyIdOf(request);
          if (action === 'activate')
            return service.activatePlan(actor, companyId, id, body.expectedVersion);
          if (action === 'pause')
            return service.pausePlan(actor, companyId, id, body.expectedVersion);
          if (action === 'resume')
            return service.resumePlan(actor, companyId, id, body.expectedVersion);
          return service.retirePlan(actor, companyId, id, body.expectedVersion);
        },
      );
    }

    // Operational occurrence truth (B2-2 operational completion) — keyset
    // read exposing initialization, failure, and suspension state for
    // diagnosis. Not a dashboard: raw per-occurrence rows only.
    app.get(
      '/machinery/inspection/plans/:id/occurrences',
      { preHandler: guard, schema: { params: IdParams, querystring: OccurrenceListQuery } },
      async (request) => {
        const q = request.query as Record<string, string | undefined>;
        return service.listOccurrences(
          actorOf(request),
          companyIdOf(request),
          (request.params as { id: string }).id,
          compact({ status: q.status, cursor: q.cursor, limit: asLimit(q.limit) }),
        );
      },
    );

    // Authorized, audited fan-out recovery — the only suspension-clearing
    // path. Concurrent attempts conflict cleanly; recovery never fabricates
    // or deletes progress.
    app.post(
      '/machinery/inspection/plans/:id/occurrences/:occurrenceId/recover-fanout',
      {
        preHandler: guard,
        schema: { params: OccurrenceParams, body: RecoverFanoutBody },
        preValidation: [strictBody(RecoverFanoutBody as unknown as JsonSchemaNode)],
      },
      async (request) => {
        const params = request.params as { id: string; occurrenceId: string };
        return service.recoverOccurrenceFanout(
          actorOf(request),
          companyIdOf(request),
          params.id,
          params.occurrenceId,
          request.body as { reason: string },
        );
      },
    );
  };
}
