// Safety — department dashboard routes. Read-only aggregates; every
// endpoint derives scoped counts from existing domain state.
// Route gate: SAFETY_HAZARD_READ at any scope (tenant guard + authenticate).
// Effective authority is enforced inside the service — coverage anchored on
// the SAFETY_DASHBOARD_VIEW operation, per-section domain rules underneath.

import { Type } from '@sinclair/typebox';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { UnauthorizedError } from '../../../common/errors/app-error.js';
import type { ActorContext } from '../../organization/types.js';
import type { SafetyDashboardService } from './service.js';
import type { DashboardFilter } from './context.js';

const Uuid = Type.String({ format: 'uuid' });
const DateOnly = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' });
const DateTime = Type.String({ format: 'date-time' });

const ScopeFields = {
  siteId: Type.Optional(Uuid),
  projectId: Type.Optional(Uuid),
  safetyDepartmentId: Type.Optional(Uuid),
  businessDate: Type.Optional(DateOnly),
  from: Type.Optional(DateTime),
  to: Type.Optional(DateTime),
  dueWithinDays: Type.Optional(Type.Integer({ minimum: 1, maximum: 365 })),
};

const OverviewQuery = Type.Object(ScopeFields, { additionalProperties: false });

const WorkforceQuery = Type.Object(ScopeFields, { additionalProperties: false });

const LabourQuery = Type.Object(
  {
    ...ScopeFields,
    employeeId: Type.Optional(Uuid),
    contractorId: Type.Optional(Uuid),
    skillCategory: Type.Optional(
      Type.Union([Type.Literal('SKILLED'), Type.Literal('UNSKILLED'), Type.Literal('ALL_ROUNDER')]),
    ),
  },
  { additionalProperties: false },
);

const TvtQuery = Type.Object(ScopeFields, { additionalProperties: false });

const HazardsQuery = Type.Object(
  {
    ...ScopeFields,
    employeeId: Type.Optional(Uuid),
    severity: Type.Optional(
      Type.Union([
        Type.Literal('LOW'),
        Type.Literal('MEDIUM'),
        Type.Literal('HIGH'),
        Type.Literal('CRITICAL'),
      ]),
    ),
    status: Type.Optional(Type.String({ maxLength: 40 })),
    assignedToMe: Type.Optional(Type.Union([Type.Literal('true'), Type.Literal('false')])),
    overdueOnly: Type.Optional(Type.Union([Type.Literal('true'), Type.Literal('false')])),
  },
  { additionalProperties: false },
);

const RecordsQuery = Type.Object(ScopeFields, { additionalProperties: false });

const DocumentsQuery = Type.Object(
  {
    ...ScopeFields,
    employeeId: Type.Optional(Uuid),
    contractorId: Type.Optional(Uuid),
    skillCategory: Type.Optional(
      Type.Union([Type.Literal('SKILLED'), Type.Literal('UNSKILLED'), Type.Literal('ALL_ROUNDER')]),
    ),
  },
  { additionalProperties: false },
);

const InspectionsQuery = Type.Object(
  { ...ScopeFields, status: Type.Optional(Type.String({ maxLength: 40 })) },
  { additionalProperties: false },
);

const ActionsQuery = Type.Object(
  {
    ...ScopeFields,
    cursor: Type.Optional(Type.String({ maxLength: 512 })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
  },
  { additionalProperties: false },
);

const ActivityQuery = Type.Object(
  {
    ...ScopeFields,
    cursor: Type.Optional(Type.String({ maxLength: 512 })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  },
  { additionalProperties: false },
);

const UpcomingQuery = Type.Object(
  {
    ...ScopeFields,
    employeeId: Type.Optional(Uuid),
    contractorId: Type.Optional(Uuid),
    skillCategory: Type.Optional(
      Type.Union([Type.Literal('SKILLED'), Type.Literal('UNSKILLED'), Type.Literal('ALL_ROUNDER')]),
    ),
    overdueOnly: Type.Optional(Type.Union([Type.Literal('true'), Type.Literal('false')])),
  },
  { additionalProperties: false },
);

const FilterOptionsQuery = Type.Object(
  { siteId: Type.Optional(Uuid), projectId: Type.Optional(Uuid) },
  { additionalProperties: false },
);

function actorOf(req: FastifyRequest): ActorContext {
  return req.principal as unknown as ActorContext;
}

function companyIdOf(req: FastifyRequest): string {
  const companyId = req.headers['x-company-id'];
  if (typeof companyId !== 'string' || companyId.length === 0) {
    throw new UnauthorizedError('COMPANY_REQUIRED', 'x-company-id header required');
  }
  return companyId;
}

type RawQuery = Record<string, unknown>;

function baseFilter(q: RawQuery): DashboardFilter {
  return {
    siteId: q.siteId as string | undefined,
    projectId: q.projectId as string | undefined,
    safetyDepartmentId: q.safetyDepartmentId as string | undefined,
    businessDate: q.businessDate as string | undefined,
    from: q.from !== undefined ? new Date(q.from as string) : undefined,
    to: q.to !== undefined ? new Date(q.to as string) : undefined,
    dueWithinDays: q.dueWithinDays as number | undefined,
  };
}

export function safetyDashboardRoutes(service: SafetyDashboardService) {
  return async function routes(app: FastifyInstance) {
    const gate = {
      preHandler: [
        app.authenticate,
        app.tenantCompanyGuard,
        app.requireAnyScopePermission('SAFETY_HAZARD_READ', companyIdOf),
      ],
    };

    app.get(
      '/safety/dashboard/overview',
      { schema: { tags: ['Safety Dashboard'], querystring: OverviewQuery }, ...gate },
      async (req) =>
        service.overview(actorOf(req), companyIdOf(req), baseFilter(req.query as RawQuery)),
    );

    app.get(
      '/safety/dashboard/workforce',
      { schema: { tags: ['Safety Dashboard'], querystring: WorkforceQuery }, ...gate },
      async (req) =>
        service.workforce(actorOf(req), companyIdOf(req), baseFilter(req.query as RawQuery)),
    );

    app.get(
      '/safety/dashboard/labour',
      { schema: { tags: ['Safety Dashboard'], querystring: LabourQuery }, ...gate },
      async (req) => {
        const q = req.query as RawQuery;
        return service.labour(actorOf(req), companyIdOf(req), {
          ...baseFilter(q),
          employeeId: q.employeeId as string | undefined,
          contractorId: q.contractorId as string | undefined,
          skillCategory: q.skillCategory as string | undefined,
        });
      },
    );

    app.get(
      '/safety/dashboard/tvt',
      { schema: { tags: ['Safety Dashboard'], querystring: TvtQuery }, ...gate },
      async (req) => service.tvt(actorOf(req), companyIdOf(req), baseFilter(req.query as RawQuery)),
    );

    app.get(
      '/safety/dashboard/hazards',
      { schema: { tags: ['Safety Dashboard'], querystring: HazardsQuery }, ...gate },
      async (req) => {
        const q = req.query as RawQuery;
        return service.hazards(actorOf(req), companyIdOf(req), {
          ...baseFilter(q),
          employeeId: q.employeeId as string | undefined,
          severity: q.severity as string | undefined,
          status: q.status as string | undefined,
          assignedToMe:
            q.assignedToMe === 'true' ? true : q.assignedToMe === 'false' ? false : undefined,
          overdueOnly:
            q.overdueOnly === 'true' ? true : q.overdueOnly === 'false' ? false : undefined,
        });
      },
    );

    app.get(
      '/safety/dashboard/records',
      { schema: { tags: ['Safety Dashboard'], querystring: RecordsQuery }, ...gate },
      async (req) =>
        service.records(actorOf(req), companyIdOf(req), baseFilter(req.query as RawQuery)),
    );

    app.get(
      '/safety/dashboard/documents',
      { schema: { tags: ['Safety Dashboard'], querystring: DocumentsQuery }, ...gate },
      async (req) => {
        const q = req.query as RawQuery;
        return service.documents(actorOf(req), companyIdOf(req), {
          ...baseFilter(q),
          employeeId: q.employeeId as string | undefined,
          contractorId: q.contractorId as string | undefined,
          skillCategory: q.skillCategory as string | undefined,
        });
      },
    );

    app.get(
      '/safety/dashboard/inspections',
      { schema: { tags: ['Safety Dashboard'], querystring: InspectionsQuery }, ...gate },
      async (req) => {
        const q = req.query as RawQuery;
        return service.inspections(actorOf(req), companyIdOf(req), {
          ...baseFilter(q),
          status: q.status as string | undefined,
        });
      },
    );

    app.get(
      '/safety/dashboard/actions',
      { schema: { tags: ['Safety Dashboard'], querystring: ActionsQuery }, ...gate },
      async (req) => {
        const q = req.query as RawQuery;
        return service.actions(actorOf(req), companyIdOf(req), {
          ...baseFilter(q),
          cursor: q.cursor as string | undefined,
          limit: q.limit as number | undefined,
        });
      },
    );

    app.get(
      '/safety/dashboard/activity',
      { schema: { tags: ['Safety Dashboard'], querystring: ActivityQuery }, ...gate },
      async (req) => {
        const q = req.query as RawQuery;
        return service.activity(actorOf(req), companyIdOf(req), {
          ...baseFilter(q),
          cursor: q.cursor as string | undefined,
          limit: q.limit as number | undefined,
        });
      },
    );

    app.get(
      '/safety/dashboard/upcoming',
      { schema: { tags: ['Safety Dashboard'], querystring: UpcomingQuery }, ...gate },
      async (req) => {
        const q = req.query as RawQuery;
        return service.upcoming(actorOf(req), companyIdOf(req), {
          ...baseFilter(q),
          employeeId: q.employeeId as string | undefined,
          contractorId: q.contractorId as string | undefined,
          skillCategory: q.skillCategory as string | undefined,
          overdueOnly:
            q.overdueOnly === 'true' ? true : q.overdueOnly === 'false' ? false : undefined,
        });
      },
    );

    app.get(
      '/safety/dashboard/filter-options',
      { schema: { tags: ['Safety Dashboard'], querystring: FilterOptionsQuery }, ...gate },
      async (req) => {
        const q = req.query as RawQuery;
        return service.filterOptions(actorOf(req), companyIdOf(req), {
          siteId: q.siteId as string | undefined,
          projectId: q.projectId as string | undefined,
        });
      },
    );
  };
}
