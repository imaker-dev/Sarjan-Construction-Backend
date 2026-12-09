import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type } from '@sinclair/typebox';
import { UnauthorizedError } from '../../common/errors/app-error.js';
import type { ActorContext } from '../organization/types.js';
import type {
  CreateTvtReminderInput,
  ListTvtRemindersFilter,
  TvtReminderService,
  UpdateTvtReminderInput,
} from './tvt-reminder.js';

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
const IdParams = Type.Object({ id: Uuid });
const DeptCategorySchema = Type.Union([
  Type.Literal('FINANCE'),
  Type.Literal('ADMINISTRATION'),
  Type.Literal('HR'),
  Type.Literal('PROCUREMENT'),
  Type.Literal('STORE'),
  Type.Literal('MACHINERY'),
  Type.Literal('SAFETY'),
  Type.Literal('QUALITY'),
  Type.Literal('SITE_ENGINEERING'),
  Type.Literal('KITCHEN'),
  Type.Literal('OPERATIONS'),
  Type.Literal('CUSTOM'),
]);

const CreateReminderBody = Type.Object(
  {
    siteId: Uuid,
    title: Type.String({ minLength: 1, maxLength: 200 }),
    notes: Type.Optional(Type.String({ maxLength: 1000 })),
    scheduleType: Type.Optional(
      Type.Union([Type.Literal('RECURRING_DAILY'), Type.Literal('ONE_TIME')]),
    ),
    scheduledDate: Type.Optional(Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' })),
    daysOfWeek: Type.Optional(
      Type.Array(Type.Integer({ minimum: 1, maximum: 7 }), { minItems: 1, maxItems: 7 }),
    ),
    tvtTime: Type.String({ pattern: '^([01]\\d|2[0-3]):[0-5]\\d$' }),
    leadMinutes: Type.Optional(Type.Integer({ minimum: 5, maximum: 120 })),
    timezone: Type.Optional(Type.String({ minLength: 1, maxLength: 60 })),
    targetDepartmentCategories: Type.Optional(Type.Array(DeptCategorySchema, { maxItems: 12 })),
    targetRoleKeys: Type.Optional(Type.Array(Type.String({ maxLength: 60 }), { maxItems: 20 })),
    targetEmployeeIds: Type.Optional(Type.Array(Uuid, { maxItems: 100 })),
  },
  { additionalProperties: false },
);

const ListReminderQuery = Type.Object({
  siteId: Type.Optional(Uuid),
  status: Type.Optional(
    Type.Union([
      Type.Literal('ACTIVE'),
      Type.Literal('PAUSED'),
      Type.Literal('COMPLETED'),
      Type.Literal('ARCHIVED'),
    ]),
  ),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
});

const UpdateReminderBody = Type.Object(
  {
    title: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    notes: Type.Optional(Type.Union([Type.String({ maxLength: 1000 }), Type.Null()])),
    scheduleType: Type.Optional(
      Type.Union([Type.Literal('RECURRING_DAILY'), Type.Literal('ONE_TIME')]),
    ),
    scheduledDate: Type.Optional(
      Type.Union([Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' }), Type.Null()]),
    ),
    daysOfWeek: Type.Optional(
      Type.Array(Type.Integer({ minimum: 1, maximum: 7 }), { minItems: 1, maxItems: 7 }),
    ),
    tvtTime: Type.Optional(Type.String({ pattern: '^([01]\\d|2[0-3]):[0-5]\\d$' })),
    leadMinutes: Type.Optional(Type.Integer({ minimum: 5, maximum: 120 })),
    timezone: Type.Optional(Type.String({ minLength: 1, maxLength: 60 })),
    targetDepartmentCategories: Type.Optional(Type.Array(DeptCategorySchema, { maxItems: 12 })),
    targetRoleKeys: Type.Optional(Type.Array(Type.String({ maxLength: 60 }), { maxItems: 20 })),
    targetEmployeeIds: Type.Optional(Type.Array(Uuid, { maxItems: 100 })),
    status: Type.Optional(
      Type.Union([
        Type.Literal('ACTIVE'),
        Type.Literal('PAUSED'),
        Type.Literal('COMPLETED'),
        Type.Literal('ARCHIVED'),
      ]),
    ),
    expectedVersion: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

export function tvtReminderRoutes(service: TvtReminderService) {
  return async function routes(app: FastifyInstance) {
    const guarded = { preHandler: [app.authenticate, app.tenantCompanyGuard] };

    app.post(
      '/attendance/tvt-reminders',
      { schema: { tags: ['Attendance'], body: CreateReminderBody }, ...guarded },
      async (req, reply) => {
        const res = await service.createReminder(
          actorOf(req),
          companyIdOf(req),
          req.body as CreateTvtReminderInput,
        );
        return reply.code(201).send(res);
      },
    );

    app.get(
      '/attendance/tvt-reminders',
      { schema: { tags: ['Attendance'], querystring: ListReminderQuery }, ...guarded },
      async (req) =>
        service.listReminders(
          actorOf(req),
          companyIdOf(req),
          req.query as ListTvtRemindersFilter,
        ),
    );

    app.patch(
      '/attendance/tvt-reminders/:id',
      {
        schema: { tags: ['Attendance'], params: IdParams, body: UpdateReminderBody },
        ...guarded,
      },
      async (req) =>
        service.updateReminder(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as UpdateTvtReminderInput,
        ),
    );
  };
}
