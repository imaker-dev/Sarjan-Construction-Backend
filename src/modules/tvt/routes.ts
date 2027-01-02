import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type } from '@sinclair/typebox';
import { UnauthorizedError } from '../../common/errors/app-error.js';
import type { ScopeTarget } from '../access-control/service.js';
import type { ActorContext } from '../organization/types.js';
import type { TvtService } from './service.js';
import type { TvtExpectationStatus, TvtSessionStatus } from './types.js';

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
const Hhmm = Type.String({ pattern: '^([01]\\d|2[0-3]):[0-5]\\d$' });
const IsoDate = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' });
const IdParams = Type.Object({ id: Uuid });
const Versioned = { expectedVersion: Type.Integer({ minimum: 0 }) } as const;

const AudienceSchema = Type.Object(
  {
    allSiteWorkforce: Type.Optional(Type.Boolean()),
    departmentIds: Type.Optional(Type.Array(Uuid, { maxItems: 50 })),
    employeeIds: Type.Optional(Type.Array(Uuid, { maxItems: 500 })),
    contractorIds: Type.Optional(Type.Array(Uuid, { maxItems: 50 })),
  },
  { additionalProperties: false },
);

const CreateSessionBody = Type.Object(
  {
    siteId: Uuid,
    title: Type.String({ minLength: 1, maxLength: 200 }),
    topic: Type.Optional(Type.String({ maxLength: 200 })),
    description: Type.Optional(Type.String({ maxLength: 2000 })),
    trainerName: Type.Optional(Type.String({ maxLength: 150 })),
    meetingPoint: Type.Optional(Type.String({ maxLength: 200 })),
    localDate: IsoDate,
    startTime: Hhmm,
    endTime: Hhmm,
    startMode: Type.Union([Type.Literal('AUTOMATIC'), Type.Literal('MANUAL')]),
    attendanceMethod: Type.Union([
      Type.Literal('QR'),
      Type.Literal('MANUAL'),
      Type.Literal('BOTH'),
    ]),
    reminderOffsetsMin: Type.Array(Type.Integer({ minimum: 1, maximum: 120 }), {
      maxItems: 10,
    }),
    audience: AudienceSchema,
    responsibleEmployeeId: Type.Optional(Uuid),
    idempotencyKey: IdemKey,
  },
  { additionalProperties: false },
);

const PatchSessionBody = Type.Object(
  {
    title: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    description: Type.Optional(Type.String({ maxLength: 2000 })),
    trainerName: Type.Optional(Type.String({ maxLength: 150 })),
    meetingPoint: Type.Optional(Type.String({ maxLength: 200 })),
    localDate: Type.Optional(IsoDate),
    startTime: Type.Optional(Hhmm),
    endTime: Type.Optional(Hhmm),
    startMode: Type.Optional(Type.Union([Type.Literal('AUTOMATIC'), Type.Literal('MANUAL')])),
    attendanceMethod: Type.Optional(
      Type.Union([Type.Literal('QR'), Type.Literal('MANUAL'), Type.Literal('BOTH')]),
    ),
    reminderOffsetsMin: Type.Optional(
      Type.Array(Type.Integer({ minimum: 1, maximum: 120 }), { maxItems: 10 }),
    ),
    audience: Type.Optional(AudienceSchema),
    ...Versioned,
  },
  { additionalProperties: false },
);

const CancelBody = Type.Object(
  {
    reason: Type.String({ minLength: 1, maxLength: 500 }),
    ...Versioned,
  },
  { additionalProperties: false },
);

const VersionedBody = Type.Object({ ...Versioned }, { additionalProperties: false });

const ManualMarkBody = Type.Object(
  {
    employeeIds: Type.Array(Uuid, { minItems: 1, maxItems: 200 }),
    idempotencyKey: IdemKey,
  },
  { additionalProperties: false },
);

const QrMarkBody = Type.Object(
  {
    qrValue: Type.String({ minLength: 1, maxLength: 200 }),
    idempotencyKey: IdemKey,
  },
  { additionalProperties: false },
);

const QrMarkResponse = Type.Object({
  outcome: Type.Union([
    Type.Literal('MARKED'),
    Type.Literal('ALREADY_MARKED'),
    Type.Literal('WALK_IN_MARKED'),
  ]),
  employeeId: Uuid,
  displayName: Type.String(),
  employeeCode: Type.String(),
  labourId: Type.String(),
  markedAt: Type.Union([Type.String({ format: 'date-time' }), Type.Null()]),
  expected: Type.Boolean(),
});

const ReminderDispatchResponse = Type.Array(
  Type.Object({
    id: Uuid,
    sessionId: Uuid,
    offsetMinutes: Type.Integer(),
    dueAt: Type.String({ format: 'date-time' }),
    status: Type.Union([Type.Literal('SENT'), Type.Literal('SKIPPED_NO_RECIPIENTS')]),
    recipientCount: Type.Integer(),
    dispatchedAt: Type.String({ format: 'date-time' }),
  }),
);

const CorrectionBody = Type.Object(
  {
    expectationId: Uuid,
    toStatus: Type.Union([Type.Literal('PRESENT'), Type.Literal('ABSENT')]),
    reason: Type.String({ minLength: 1, maxLength: 500 }),
    ...Versioned,
  },
  { additionalProperties: false },
);

const CreateScheduleBody = Type.Object(
  {
    siteId: Uuid,
    title: Type.String({ minLength: 1, maxLength: 200 }),
    description: Type.Optional(Type.String({ maxLength: 2000 })),
    trainerName: Type.Optional(Type.String({ maxLength: 150 })),
    meetingPoint: Type.Optional(Type.String({ maxLength: 200 })),
    startTime: Hhmm,
    endTime: Hhmm,
    attendanceMethod: Type.Union([
      Type.Literal('QR'),
      Type.Literal('MANUAL'),
      Type.Literal('BOTH'),
    ]),
    reminderOffsetsMin: Type.Array(Type.Integer({ minimum: 1, maximum: 120 }), {
      maxItems: 10,
    }),
    audience: AudienceSchema,
    effectiveFrom: Type.Optional(IsoDate),
    effectiveUntil: Type.Optional(IsoDate),
    defaultAssigneeId: Type.Optional(Uuid),
    idempotencyKey: IdemKey,
  },
  { additionalProperties: false },
);

const PatchScheduleBody = Type.Object(
  {
    title: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    description: Type.Optional(Type.String({ maxLength: 2000 })),
    trainerName: Type.Optional(Type.String({ maxLength: 150 })),
    meetingPoint: Type.Optional(Type.String({ maxLength: 200 })),
    startTime: Type.Optional(Hhmm),
    endTime: Type.Optional(Hhmm),
    attendanceMethod: Type.Optional(
      Type.Union([Type.Literal('QR'), Type.Literal('MANUAL'), Type.Literal('BOTH')]),
    ),
    reminderOffsetsMin: Type.Optional(
      Type.Array(Type.Integer({ minimum: 1, maximum: 120 }), { maxItems: 10 }),
    ),
    audience: Type.Optional(AudienceSchema),
    status: Type.Optional(Type.Union([Type.Literal('ACTIVE'), Type.Literal('PAUSED')])),
    effectiveFrom: Type.Optional(IsoDate),
    effectiveUntil: Type.Optional(IsoDate),
    defaultAssigneeId: Type.Optional(Type.Union([Uuid, Type.Null()])),
    ...Versioned,
  },
  { additionalProperties: false },
);

const ScheduleListQuery = Type.Object({
  siteId: Uuid,
  status: Type.Optional(Type.Union([Type.Literal('ACTIVE'), Type.Literal('PAUSED')])),
  cursor: Type.Optional(Uuid),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
});

const ExportQuery = Type.Object(
  {
    format: Type.Optional(Type.Union([Type.Literal('csv'), Type.Literal('pdf')])),
    status: Type.Optional(
      Type.Union([
        Type.Literal('ALL'),
        Type.Literal('PRESENT'),
        Type.Literal('ABSENT'),
        Type.Literal('PENDING'),
      ]),
    ),
  },
  { additionalProperties: false },
);

const ListQuery = Type.Object({
  siteId: Type.Optional(Uuid),
  status: Type.Optional(
    Type.Union([
      Type.Literal('SCHEDULED'),
      Type.Literal('OPEN'),
      Type.Literal('CLOSED'),
      Type.Literal('CANCELLED'),
    ]),
  ),
  dateFrom: Type.Optional(IsoDate),
  dateTo: Type.Optional(IsoDate),
  assignedTo: Type.Optional(Uuid),
  assignment: Type.Optional(
    Type.Union([
      Type.Literal('ASSIGNED'),
      Type.Literal('UNASSIGNED'),
      Type.Literal('NEEDS_ATTENTION'),
    ]),
  ),
  cursor: Type.Optional(Uuid),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
});

const MyTasksQuery = Type.Object({
  siteId: Type.Optional(Uuid),
  status: Type.Optional(
    Type.Union([
      Type.Literal('SCHEDULED'),
      Type.Literal('OPEN'),
      Type.Literal('CLOSED'),
      Type.Literal('CANCELLED'),
    ]),
  ),
  dateFrom: Type.Optional(IsoDate),
  dateTo: Type.Optional(IsoDate),
  cursor: Type.Optional(Uuid),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
});

const MyTaskItem = Type.Object({
  sessionId: Uuid,
  title: Type.String(),
  topic: Type.String(),
  siteId: Uuid,
  meetingPoint: Type.Union([Type.String(), Type.Null()]),
  businessDate: Type.String(),
  timezone: Type.Union([Type.String(), Type.Null()]),
  scheduledStartAt: Type.Union([Type.String({ format: 'date-time' }), Type.Null()]),
  scheduledEndAt: Type.Union([Type.String({ format: 'date-time' }), Type.Null()]),
  startMode: Type.Union([Type.Literal('AUTOMATIC'), Type.Literal('MANUAL'), Type.Null()]),
  attendanceMethod: Type.Union([
    Type.Literal('QR'),
    Type.Literal('MANUAL'),
    Type.Literal('BOTH'),
    Type.Null(),
  ]),
  assignedToEmployeeId: Uuid,
  assignedAt: Type.Union([Type.String({ format: 'date-time' }), Type.Null()]),
  assignmentState: Type.Union([Type.Literal('ASSIGNED'), Type.Literal('NEEDS_ATTENTION')]),
  status: Type.Union([
    Type.Literal('SCHEDULED'),
    Type.Literal('OPEN'),
    Type.Literal('CLOSED'),
    Type.Literal('CANCELLED'),
  ]),
  counts: Type.Object({
    total: Type.Integer(),
    pending: Type.Integer(),
    present: Type.Integer(),
    absent: Type.Integer(),
  }),
  actions: Type.Object({
    canStart: Type.Boolean(),
    canMarkAttendance: Type.Boolean(),
    canClose: Type.Boolean(),
  }),
  version: Type.Integer(),
});

const MyTasksResponse = Type.Object({
  items: Type.Array(MyTaskItem),
  nextCursor: Type.Union([Uuid, Type.Null()]),
});

const AssignResponsibilityBody = Type.Object(
  {
    employeeId: Type.Union([Uuid, Type.Null()]),
    reason: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
    ...Versioned,
    idempotencyKey: Type.Optional(IdemKey),
  },
  { additionalProperties: false },
);

const AssignmentHistoryResponse = Type.Array(
  Type.Object({
    id: Uuid,
    sessionId: Uuid,
    action: Type.Union([
      Type.Literal('ASSIGNED'),
      Type.Literal('REASSIGNED'),
      Type.Literal('UNASSIGNED'),
    ]),
    fromEmployeeId: Type.Union([Uuid, Type.Null()]),
    toEmployeeId: Type.Union([Uuid, Type.Null()]),
    reason: Type.Union([Type.String(), Type.Null()]),
    actorPrincipalId: Uuid,
    createdAt: Type.String({ format: 'date-time' }),
  }),
);

const RosterQuery = Type.Object({
  status: Type.Optional(
    Type.Union([Type.Literal('PENDING'), Type.Literal('PRESENT'), Type.Literal('ABSENT')]),
  ),
  cursor: Type.Optional(Uuid),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
});

export function tvtRoutes(service: TvtService) {
  return async function routes(app: FastifyInstance) {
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
    const listPerm = (key: string) => ({
      preHandler: [
        app.authenticate,
        app.tenantCompanyGuard,
        async (r: FastifyRequest) => {
          const q = (r.query ?? {}) as { siteId?: string };
          if (q.siteId !== undefined) {
            return app.requirePermission(key, companyScope)(r);
          }
          return app.requireAnyScopePermission(key, companyIdOf)(r);
        },
      ],
    });
    const companyScope = (r: FastifyRequest): ScopeTarget => {
      const companyId = companyIdOf(r);
      const q = (r.query ?? {}) as { siteId?: string };
      if (q.siteId !== undefined) return { companyId, scopeType: 'SITE', scopeId: q.siteId };
      return { companyId, scopeType: 'COMPANY', scopeId: companyId };
    };
    const bodySiteScope = (r: FastifyRequest): Promise<ScopeTarget> => {
      const b = (r.body ?? {}) as { siteId?: string };
      if (b.siteId !== undefined) {
        return service.resolveScope(companyIdOf(r), 'site', b.siteId);
      }
      const companyId = companyIdOf(r);
      return Promise.resolve({ companyId, scopeType: 'COMPANY', scopeId: companyId });
    };
    const atSession = (r: FastifyRequest): Promise<ScopeTarget> =>
      service.resolveScope(companyIdOf(r), 'session', (r.params as { id: string }).id);
    const atSchedule = (r: FastifyRequest): Promise<ScopeTarget> =>
      service.resolveScope(companyIdOf(r), 'schedule', (r.params as { id: string }).id);

    app.post(
      '/tvt/schedules',
      {
        schema: {
          tags: ['TVT Sessions'],
          description:
            'Create a recurring daily toolbox-talk schedule. The worker materializes one ' +
            'session per site-local day (deduped by schedule+businessDate) between ' +
            'effectiveFrom/effectiveUntil; generated sessions are AUTOMATIC (auto-open at ' +
            'startTime, auto-close at endTime) and fire every configured reminder offset daily.',
          body: CreateScheduleBody,
        },
        ...perm('TVT_SESSION_MANAGE', bodySiteScope),
      },
      async (req, reply) =>
        reply
          .code(201)
          .send(
            await service.createSchedule(
              actorOf(req),
              companyIdOf(req),
              req.body as Parameters<TvtService['createSchedule']>[2],
            ),
          ),
    );

    app.get(
      '/tvt/schedules',
      {
        schema: { tags: ['TVT Sessions'], querystring: ScheduleListQuery },
        ...listPerm('TVT_SESSION_READ'),
      },
      async (req) =>
        service.listSchedules(
          actorOf(req),
          companyIdOf(req),
          req.query as Parameters<TvtService['listSchedules']>[2],
        ),
    );

    app.get(
      '/tvt/schedules/:id',
      {
        schema: { tags: ['TVT Sessions'], params: IdParams },
        ...perm('TVT_SESSION_READ', atSchedule),
      },
      async (req) =>
        service.getSchedule(actorOf(req), companyIdOf(req), (req.params as { id: string }).id),
    );

    app.patch(
      '/tvt/schedules/:id',
      {
        schema: {
          tags: ['TVT Sessions'],
          description:
            'Edit a recurring schedule (or PAUSED/ACTIVE toggle). Changes apply only to ' +
            'sessions materialized after the edit — already-generated sessions are unchanged.',
          params: IdParams,
          body: PatchScheduleBody,
        },
        ...perm('TVT_SESSION_MANAGE', atSchedule),
      },
      async (req) =>
        service.patchSchedule(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as Parameters<TvtService['patchSchedule']>[3],
        ),
    );

    // "My TVT Tasks" — the assignee's personal inbox. Identity is derived
    // from the authenticated principal; no client-supplied employeeId is
    // trusted. Requester-safe: it only ever returns the caller's own
    // assignments, so no permission/scope gate applies.
    app.get(
      '/tvt/my-tasks',
      {
        schema: {
          tags: ['TVT Sessions'],
          description:
            'Assigned TVT tasks for the logged-in Safety employee (self-derived identity). ' +
            'assignmentState NEEDS_ATTENTION means the assignment is stale (membership/ops/login lost) — actions will be rejected.',
          querystring: MyTasksQuery,
          response: { 200: MyTasksResponse },
        },
        preHandler: [app.authenticate, app.tenantCompanyGuard],
      },
      async (req) => {
        const q = req.query as Record<string, unknown>;
        return service.myTasks(actorOf(req), companyIdOf(req), {
          ...(q.siteId !== undefined ? { siteId: q.siteId as string } : {}),
          ...(q.status !== undefined
            ? { status: q.status as TvtSessionStatus }
            : {}),
          ...(q.dateFrom !== undefined ? { dateFrom: q.dateFrom as string } : {}),
          ...(q.dateTo !== undefined ? { dateTo: q.dateTo as string } : {}),
          ...(q.cursor !== undefined ? { cursor: q.cursor as string } : {}),
          limit: typeof q.limit === 'number' ? q.limit : 50,
        });
      },
    );

    app.post(
      '/tvt/sessions',
      {
        schema: { tags: ['TVT Sessions'], body: CreateSessionBody },
        ...perm('TVT_SESSION_MANAGE', bodySiteScope),
      },
      async (req, reply) =>
        reply
          .code(201)
          .send(
            await service.createSession(
              actorOf(req),
              companyIdOf(req),
              req.body as Parameters<TvtService['createSession']>[2],
            ),
          ),
    );

    app.get(
      '/tvt/sessions',
      {
        schema: { tags: ['TVT Sessions'], querystring: ListQuery },
        ...listPerm('TVT_SESSION_READ'),
      },
      async (req) => {
        const q = req.query as Record<string, unknown>;
        return service.listSessions(actorOf(req), companyIdOf(req), {
          ...(q.siteId !== undefined ? { siteId: q.siteId as string } : {}),
          ...(q.status !== undefined ? { status: q.status as TvtSessionStatus } : {}),
          ...(q.dateFrom !== undefined ? { dateFrom: q.dateFrom as string } : {}),
          ...(q.dateTo !== undefined ? { dateTo: q.dateTo as string } : {}),
          ...(q.assignedTo !== undefined
            ? { assignedToEmployeeId: q.assignedTo as string }
            : {}),
          ...(q.assignment === 'UNASSIGNED' ? { unassignedOnly: true } : {}),
          ...(q.assignment === 'ASSIGNED' ? { assignedOnly: true } : {}),
          ...(q.assignment === 'NEEDS_ATTENTION' ? { needsAttention: true } : {}),
          ...(q.cursor !== undefined ? { cursor: q.cursor as string } : {}),
          limit: typeof q.limit === 'number' ? q.limit : 50,
        });
      },
    );

    app.get(
      '/tvt/sessions/:id',
      {
        schema: { tags: ['TVT Sessions'], params: IdParams },
        ...perm('TVT_SESSION_READ', atSession),
      },
      async (req) =>
        service.getSession(actorOf(req), companyIdOf(req), (req.params as { id: string }).id),
    );

    app.get(
      '/tvt/sessions/:id/export',
      {
        schema: { tags: ['TVT Sessions'], params: IdParams, querystring: ExportQuery },
        ...perm('TVT_SESSION_READ', atSession),
      },
      async (req, reply) => {
        const q = req.query as {
          format?: 'csv' | 'pdf';
          status?: 'ALL' | 'PRESENT' | 'ABSENT' | 'PENDING';
        };
        const exported = await service.exportSession(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          {
            format: q.format ?? 'csv',
            status: q.status ?? 'ALL',
          },
        );
        return reply
          .header('content-type', exported.contentType)
          .header('content-disposition', `attachment; filename="${exported.fileName}"`)
          .send(exported.buffer);
      },
    );

    app.patch(
      '/tvt/sessions/:id',
      {
        schema: { tags: ['TVT Sessions'], params: IdParams, body: PatchSessionBody },
        ...perm('TVT_SESSION_MANAGE', atSession),
      },
      async (req) =>
        service.patchSession(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as Parameters<TvtService['patchSession']>[3],
        ),
    );

    app.post(
      '/tvt/sessions/:id/assignment',
      {
        schema: {
          tags: ['TVT Sessions'],
          description:
            'Assign, reassign or clear the responsible Safety employee. ' +
            'employeeId = employee to take responsibility (422 TVT_ASSIGNEE_INELIGIBLE with actionable reasons when not eligible); ' +
            'employeeId = null clears the assignment. reason is required when replacing/clearing an existing assignment. ' +
            'Only SCHEDULED/OPEN sessions accept changes — CLOSED/CANCELLED are historical (409 TVT_INVALID_TRANSITION).',
          params: IdParams,
          body: AssignResponsibilityBody,
        },
        ...perm('TVT_SESSION_MANAGE', atSession),
      },
      async (req) =>
        service.assignResponsibility(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as Parameters<TvtService['assignResponsibility']>[3],
        ),
    );

    app.get(
      '/tvt/sessions/:id/assignments',
      {
        schema: {
          tags: ['TVT Sessions'],
          description:
            'Immutable assignment ledger for the session (assign/reassign/unassign ' +
            'with actor, reason and timestamps). Records who was assigned, not who conducted.',
          params: IdParams,
          response: { 200: AssignmentHistoryResponse },
        },
        ...perm('TVT_SESSION_READ', atSession),
      },
      async (req) =>
        service.listAssignmentHistory(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
        ),
    );

    app.post(
      '/tvt/sessions/:id/cancel',
      {
        schema: { tags: ['TVT Sessions'], params: IdParams, body: CancelBody },
        ...perm('TVT_SESSION_MANAGE', atSession),
      },
      async (req) =>
        service.cancelSession(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as Parameters<TvtService['cancelSession']>[3],
        ),
    );

    app.post(
      '/tvt/sessions/:id/start',
      {
        schema: { tags: ['TVT Sessions'], params: IdParams, body: VersionedBody },
        ...perm('TVT_SESSION_CONDUCT', atSession),
      },
      async (req) =>
        service.startSession(actorOf(req), companyIdOf(req), (req.params as { id: string }).id),
    );

    app.post(
      '/tvt/sessions/:id/close',
      {
        schema: { tags: ['TVT Sessions'], params: IdParams, body: VersionedBody },
        ...perm('TVT_SESSION_CONDUCT', atSession),
      },
      async (req) => {
        const b = (req.body ?? {}) as { expectedVersion?: number };
        return service.closeSession(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          {
            ...(b.expectedVersion !== undefined ? { expectedVersion: b.expectedVersion } : {}),
          },
        );
      },
    );

    app.get(
      '/tvt/sessions/:id/roster',
      {
        schema: { tags: ['TVT Sessions'], params: IdParams, querystring: RosterQuery },
        ...perm('TVT_SESSION_READ', atSession),
      },
      async (req) => {
        const q = req.query as Record<string, unknown>;
        return service.listRoster(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          {
            ...(q.status !== undefined ? { status: q.status as TvtExpectationStatus } : {}),
            ...(q.cursor !== undefined ? { cursor: q.cursor as string } : {}),
            limit: typeof q.limit === 'number' ? q.limit : 50,
          },
        );
      },
    );

    app.post(
      '/tvt/sessions/:id/attendance/manual',
      {
        schema: { tags: ['TVT Sessions'], params: IdParams, body: ManualMarkBody },
        ...perm('TVT_ATTENDANCE_RECORD', atSession),
      },
      async (req) =>
        service.markManual(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as Parameters<TvtService['markManual']>[3],
        ),
    );

    // Session-bound QR attendance — same per-actor+IP burst limit as the
    // general labour scan. The raw card value never persists anywhere.
    app.post(
      '/tvt/sessions/:id/attendance/qr',
      {
        schema: {
          tags: ['TVT Sessions'],
          description:
            'Session-bound QR attendance on an OPEN session (attendanceMethod QR or BOTH). ' +
            'Permission TVT_ATTENDANCE_RECORD + operation SAFETY_TVT_ATTENDANCE_RECORD; scope resolves to the session site. ' +
            'Validates an ACTIVE same-company labour card and site-bound worker; unknown, revoked, cross-company, and out-of-scope values all return an opaque 404. ' +
            'Idempotent: repeated scans return ALREADY_MARKED. Walk-ins (valid site workers outside the frozen roster) return WALK_IN_MARKED with expected=false. ' +
            'The raw QR value is never stored. Errors: 404 (opaque card denial), 409 TVT_SESSION_NOT_OPEN, 422 TVT_VALIDATION_ERROR, 429 rate limit (30/min per actor+IP).',
          params: IdParams,
          body: QrMarkBody,
          response: { 200: QrMarkResponse },
        },
        config: {
          rateLimit: {
            max: 30,
            timeWindow: '1 minute',
            keyGenerator: (req: FastifyRequest) =>
              `${(req.principal as { actorId?: string } | undefined)?.actorId ?? 'anon'}:${req.ip}`,
          },
        },
        ...perm('TVT_ATTENDANCE_RECORD', atSession),
      },
      async (req) =>
        service.markQr(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as Parameters<TvtService['markQr']>[3],
        ),
    );

    app.get(
      '/tvt/sessions/:id/reminders',
      {
        schema: {
          tags: ['TVT Sessions'],
          description:
            'Per-offset reminder dispatch state for the session. One row exists per claimed (session, offset) pair — ' +
            'unclaimed offsets have no row. Rows are never resent after edits; cancelled sessions never dispatch. ' +
            'Recipients are login-capable principals only — account-less labourers cannot receive in-app or email reminders.',
          params: IdParams,
          response: { 200: ReminderDispatchResponse },
        },
        ...perm('TVT_SESSION_READ', atSession),
      },
      async (req) =>
        service.listReminderDispatches(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
        ),
    );

    app.post(
      '/tvt/sessions/:id/corrections',
      {
        schema: { tags: ['TVT Sessions'], params: IdParams, body: CorrectionBody },
        ...perm('TVT_ATTENDANCE_CORRECT', atSession),
      },
      async (req, reply) =>
        reply
          .code(201)
          .send(
            await service.applyCorrection(
              actorOf(req),
              companyIdOf(req),
              (req.params as { id: string }).id,
              req.body as Parameters<TvtService['applyCorrection']>[3],
            ),
          ),
    );

    app.get(
      '/tvt/sessions/:id/corrections',
      {
        schema: { tags: ['TVT Sessions'], params: IdParams },
        ...perm('TVT_SESSION_READ', atSession),
      },
      async (req) =>
        service.listCorrections(actorOf(req), companyIdOf(req), (req.params as { id: string }).id),
    );
  };
}
