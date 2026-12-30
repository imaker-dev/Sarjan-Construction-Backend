import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type } from '@sinclair/typebox';
import { UnauthorizedError } from '../../common/errors/app-error.js';
import type { DashboardService } from './service.js';

const PeriodQuery = Type.Optional(
  Type.Union([Type.Literal('7d'), Type.Literal('mtd')]),
);

const AdminQuery = Type.Object({
  period: PeriodQuery,
});

const FinanceQuery = Type.Object({
  period: PeriodQuery,
});

const SiteQuery = Type.Object({
  siteId: Type.Optional(Type.String({ format: 'uuid' })),
  projectId: Type.Optional(Type.String({ format: 'uuid' })),
  period: PeriodQuery,
});

function actorIdOf(request: FastifyRequest): string {
  const principal = request.principal as { actorId?: string } | undefined;
  if (!principal?.actorId) throw new UnauthorizedError('AUTH_REQUIRED', 'authentication required');
  return principal.actorId;
}

function companyIdOf(request: FastifyRequest): string {
  const raw = request.headers['x-company-id'];
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new UnauthorizedError('COMPANY_REQUIRED', 'x-company-id header required');
  }
  return raw;
}

export function dashboardRoutes(service: DashboardService) {
  return async (app: FastifyInstance) => {
    const authOnly = {
      preHandler: [app.authenticate, app.tenantCompanyGuard],
    };

    app.get(
      '/dashboard/admin',
      { schema: { querystring: AdminQuery }, ...authOnly },
      async (req) => {
        const q = req.query as { period?: '7d' | 'mtd' };
        return service.getAdminDashboard(actorIdOf(req), companyIdOf(req), q.period ?? '7d');
      },
    );

    app.get(
      '/dashboard/finance',
      { schema: { querystring: FinanceQuery }, ...authOnly },
      async (req) => {
        const q = req.query as { period?: '7d' | 'mtd' };
        return service.getFinanceDashboard(actorIdOf(req), companyIdOf(req), q.period ?? 'mtd');
      },
    );

    app.get(
      '/dashboard/site',
      { schema: { querystring: SiteQuery }, ...authOnly },
      async (req) => {
        const q = req.query as {
          siteId?: string;
          projectId?: string;
          period?: '7d' | 'mtd';
        };
        return service.getSiteDashboard(actorIdOf(req), companyIdOf(req), {
          siteId: q.siteId,
          projectId: q.projectId,
          period: q.period ?? '7d',
        });
      },
    );
  };
}
