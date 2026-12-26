// Machine Booking M5 — monitoring configuration + operational reads.
//
// Settings are machinery-owned company config anchored at
// MACHINERY_BOOKING_RULES_CONFIGURE (any machinery-category department).
// Reads are version-guarded full-replacement updates — callers send the
// version they read. Dispatch-history reads expose the reminder ledger so
// automation can be diagnosed without touching custody semantics.
//
// Gate: MACHINERY_REQUEST_PORTAL at any scope (same as every booking
// surface); the service then enforces the machinery-side operation.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type } from '@sinclair/typebox';
import { UnauthorizedError } from '../../common/errors/app-error.js';
import type { ActorContext } from '../organization/types.js';
import type { MachineBookingMonitoringService } from './monitoring-service.js';

declare module 'fastify' {
  interface FastifyInstance {
    /** Always decorated — the monitor sweep is testable/operable even when
     *  the BullMQ worker plugin is disabled (NOTIFICATIONS_WORKER=off). */
    machineBookingMonitorService?: MachineBookingMonitoringService;
  }
}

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

const SettingsBody = Type.Object(
  {
    expectedVersion: Type.Integer({ minimum: 0 }),
    remindersEnabled: Type.Optional(Type.Boolean()),
    handoverReminderOffsets: Type.Optional(
      Type.Array(Type.Integer({ minimum: 0, maximum: 10080 }), { maxItems: 10 }),
    ),
    returnReminderOffsets: Type.Optional(
      Type.Array(Type.Integer({ minimum: 0, maximum: 10080 }), { maxItems: 10 }),
    ),
    workFinishedReminderMinutes: Type.Optional(Type.Integer({ minimum: 5, maximum: 10080 })),
    returnConfirmReminderMinutes: Type.Optional(Type.Integer({ minimum: 5, maximum: 10080 })),
    lateReturnCadenceMinutes: Type.Optional(Type.Integer({ minimum: 5, maximum: 10080 })),
    lateReturnReminderMaxCount: Type.Optional(Type.Integer({ minimum: 0, maximum: 20 })),
    lateAffectedLeadHours: Type.Optional(Type.Integer({ minimum: 1, maximum: 720 })),
    lateEscalateToLeadership: Type.Optional(Type.Boolean()),
    reminderCatchupHours: Type.Optional(Type.Integer({ minimum: 1, maximum: 720 })),
    safetyDisruptionNotificationsEnabled: Type.Optional(Type.Boolean()),
    autoNoShowEnabled: Type.Optional(Type.Boolean()),
    noShowGraceMinutes: Type.Optional(Type.Integer({ minimum: 0, maximum: 1440 })),
    autoExpireEnabled: Type.Optional(Type.Boolean()),
    requestExpireAfterHours: Type.Optional(Type.Integer({ minimum: 1, maximum: 2160 })),
    bufferBeforeMinutes: Type.Optional(Type.Integer({ minimum: 0, maximum: 1440 })),
    bufferAfterMinutes: Type.Optional(Type.Integer({ minimum: 0, maximum: 1440 })),
    handoverGraceMinutes: Type.Optional(Type.Integer({ minimum: 0, maximum: 1440 })),
    maxRequestHorizonDays: Type.Optional(Type.Integer({ minimum: 1, maximum: 730 })),
    requestRoutingDepartmentId: Type.Optional(Type.Union([Uuid, Type.Null()])),
    // M6 — work evidence rollout. Disabled by default; the rising edge
    // stamps workEvidenceEnabledAt and only acceptances after enablement
    // pin the policy. The template is validated at write time.
    workEvidenceRequired: Type.Optional(Type.Boolean()),
    workEvidencePolicyJson: Type.Optional(Type.Union([Type.Object({}, { additionalProperties: true }), Type.Null()])),
    reviewOverdueReminderHours: Type.Optional(Type.Integer({ minimum: 1, maximum: 720 })),
  },
  { additionalProperties: false },
);

const ReminderListQuery = Type.Object({
  allocationId: Type.Optional(Uuid),
  kind: Type.Optional(
    Type.Union([
      Type.Literal('HANDOVER_UPCOMING'),
      Type.Literal('RETURN_DUE'),
      Type.Literal('WORK_FINISHED_PENDING'),
      Type.Literal('RETURN_CONFIRM_PENDING'),
      Type.Literal('LATE_RETURN'),
      Type.Literal('SAFETY_DISRUPTION'),
      Type.Literal('REVIEW_PENDING'),
    ]),
  ),
  status: Type.Optional(
    Type.Union([
      Type.Literal('QUEUED'),
      Type.Literal('DISPATCHING'),
      Type.Literal('DISPATCHED'),
      Type.Literal('SUPPRESSED'),
      Type.Literal('FAILED'),
      Type.Literal('NO_RECIPIENTS'),
    ]),
  ),
  cursor: Type.Optional(Type.String()),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
});

export function machineBookingMonitoringRoutes(service: MachineBookingMonitoringService) {
  return async function routes(app: FastifyInstance) {
    const portal = {
      preHandler: [
        app.authenticate,
        app.tenantCompanyGuard,
        app.requireAnyScopePermission('MACHINERY_REQUEST_PORTAL', companyIdOf),
      ],
    };

    app.get('/machinery/booking-settings', portal, async (req) =>
      service.getBookingSettings(actorOf(req), companyIdOf(req)),
    );

    app.put(
      '/machinery/booking-settings',
      { schema: { body: SettingsBody }, ...portal },
      async (req) => {
        const body = req.body as { expectedVersion: number } & Record<string, unknown>;
        return service.updateBookingSettings(actorOf(req), companyIdOf(req), body);
      },
    );

    app.get(
      '/machinery/monitoring/reminders',
      { schema: { querystring: ReminderListQuery }, ...portal },
      async (req) => {
        const q = req.query as {
          allocationId?: string;
          kind?: string;
          status?: string;
          cursor?: string;
          limit?: number;
        };
        return service.listReminders(actorOf(req), companyIdOf(req), {
          allocationId: q.allocationId,
          kind: q.kind,
          status: q.status,
          cursor: q.cursor,
          limit: q.limit ?? 50,
        });
      },
    );

    app.get('/machinery-allocations/:id/reminders', portal, async (req) =>
      service.allocationReminders(
        actorOf(req),
        companyIdOf(req),
        (req.params as { id: string }).id,
      ),
    );

    // Authorized audited retry — FAILED/NO_RECIPIENTS rows re-queue;
    // dispatch re-evaluates state, schedule, settings, and audience.
    app.post('/machinery/monitoring/reminders/:id/retry', portal, async (req) =>
      service.retryReminder(
        actorOf(req),
        companyIdOf(req),
        (req.params as { id: string }).id,
      ),
    );
  };
}
