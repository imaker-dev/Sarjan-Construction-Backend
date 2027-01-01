import { describe, it, expect, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import type { AuthService } from '../../src/modules/auth/service.js';
import type { AccessControlService } from '../../src/modules/access-control/service.js';
import type { PrincipalContext } from '../../src/plugins/authentication.js';
import type { PlatformService } from '../../src/modules/platform/service.js';
import type { ComplianceService } from '../../src/modules/compliance/service.js';
import { AccessDeniedError } from '../../src/modules/access-control/errors.js';

const env = {
  NODE_ENV: 'test',
  HOST: '127.0.0.1',
  PORT: '0',
  LOG_LEVEL: 'silent',
  DATABASE_URL: 'postgresql://user:pass@localhost:5432/testdb',
  REDIS_HOST: 'localhost',
  REDIS_PORT: '6379',
  JWT_SECRET: 'test-secret-test-secret-test-secret-1234',
  NOTIFICATIONS_WORKER: 'off',
};

let apps: FastifyInstance[] = [];
afterAll(async () => {
  for (const a of apps) await a.close();
  apps = [];
});

const stubAuth = {
  buildActorContext: async (claims: { sub?: string }) =>
    ({ actorId: claims.sub ?? 'u1', actorType: 'USER', sessionId: 's1' }) as PrincipalContext,
  verifyAccessToken: async () => ({ sub: 'adm', sid: 's1' }),
} as unknown as AuthService;
const allowAll = {
  assertPermission: async () => undefined,
  hasPermission: async () => true,
} as unknown as AccessControlService;
const denyAll = {
  assertPermission: async () => {
    throw new AccessDeniedError();
  },
  hasPermission: async () => false,
} as unknown as AccessControlService;

// The production boot path eagerly connects Redis clients (fail-closed).
// Route-exposure coverage must not depend on a developer's live Redis, so
// tests inject a connectable stub through the supported DI seam — no
// rate-limited or queue-backed route is exercised by these assertions.
function redisStub(): import('ioredis').Redis {
  const stub: Record<string, unknown> = {
    status: 'ready',
    connect: async () => undefined,
    disconnect: () => undefined,
    quit: async () => 'OK',
    on: () => undefined,
    duplicate: () => redisStub(),
    // @fastify/rate-limit defines its Lua commands at registration; the test
    // never exercises a rate-limited route, but the defined commands stay
    // benign-callable so nothing can fail even if one were hit.
    defineCommand(name: string) {
      stub[name] = (...args: unknown[]) => {
        const cb = args[args.length - 1];
        if (typeof cb === 'function') (cb as (e: null, r: number[]) => void)(null, [0, 0]);
        return Promise.resolve([0, 0]);
      };
    },
  };
  return stub as unknown as import('ioredis').Redis;
}

async function makeApp(extra: Record<string, unknown> = {}) {
  const app = await buildApp({
    env: { ...env, ...extra },
    services: {
      authService: stubAuth,
      accessControl: allowAll,
      platformService: {} as PlatformService,
      complianceService: {} as ComplianceService,
      redis: redisStub(),
      rateLimitRedis: redisStub(),
      platformCompanyId: null,
    },
  });
  apps.push(app);
  return app;
}

describe('openapi document', () => {
  it('serves /openapi.json covering every registered route + security', async () => {
    const app = await makeApp();
    const res = await app.inject({ method: 'GET', url: '/documentation/json' });
    expect(res.statusCode).toBe(200);
    const doc: {
      openapi: string;
      paths: Record<string, unknown>;
      components: { securitySchemes: Record<string, unknown> };
    } = res.json();
    expect(doc.openapi.startsWith('3.')).toBe(true);
    for (const path of [
      '/api/v1/health',
      '/api/v1/auth/login',
      '/api/v1/auth/claim',
      '/api/v1/org/company',
      '/api/v1/departments',
      '/api/v1/employees',
      '/api/v1/platform/companies',
      '/api/v1/compliance-records',
      '/api/v1/notifications',
    ]) {
      expect(doc.paths[path], `missing ${path}`).toBeDefined();
    }
    expect(doc.components.securitySchemes.bearerAuth).toEqual({
      type: 'http',
      scheme: 'bearer',
      bearerFormat: 'JWT',
    });
  });

  it('platform create schema includes profile + adminDisplayName, no password', async () => {
    const app = await makeApp();
    const doc: {
      paths: Record<string, Record<string, Record<string, unknown>>>;
      components: Record<string, Record<string, Record<string, unknown>>>;
    } = (await app.inject({ method: 'GET', url: '/documentation/json' })).json();
    const body = doc.paths['/api/v1/platform/companies']?.post?.requestBody;
    const schema = JSON.stringify(body);
    expect(schema).toContain('adminDisplayName');
    expect(schema).toContain('pan');
    expect(schema).not.toContain('password');
  });

  it('security per operation: public empty, tenant header, platform no header', async () => {
    const app = await makeApp();
    const doc: {
      paths: Record<
        string,
        Record<string, { security?: unknown[]; parameters?: unknown[]; summary?: string }>
      >;
    } = (await app.inject({ method: 'GET', url: '/documentation/json' })).json();
    const hasCompanyHeader = (op?: { parameters?: unknown[] }) =>
      JSON.stringify(op?.parameters ?? []).includes('x-company-id');
    // Public operations explicitly unauthenticated.
    expect(doc.paths['/api/v1/health']?.get?.security).toEqual([]);
    expect(doc.paths['/api/v1/auth/login']?.post?.security).toEqual([]);
    expect(doc.paths['/api/v1/auth/claim']?.post?.security).toEqual([]);
    // Tenant operation: bearerAuth + required x-company-id header param.
    const companyGet = doc.paths['/api/v1/org/company']?.get;
    expect(companyGet?.security).toEqual([{ bearerAuth: [] }]);
    expect(hasCompanyHeader(companyGet)).toBe(true);
    // Platform operation: bearerAuth, NO x-company-id.
    const platPost = doc.paths['/api/v1/platform/companies']?.post;
    expect(platPost?.security).toEqual([{ bearerAuth: [] }]);
    expect(hasCompanyHeader(platPost)).toBe(false);
    // Summaries/permission documented.
    expect(platPost?.summary).toBeTruthy();
    expect(JSON.stringify(doc.paths['/api/v1/compliance-records'])).toContain('COMPLIANCE_');
  });

  it('completeness: every operation has metadata, security, responses', async () => {
    const app = await makeApp();
    const doc: {
      paths: Record<string, Record<string, Record<string, unknown>>>;
    } = (await app.inject({ method: 'GET', url: '/documentation/json' })).json();
    const operationIds = new Set<string>();
    const PUBLIC = new Set([
      'GET /api/v1/health',
      'GET /api/v1/ready',
      'POST /api/v1/auth/login',
      'POST /api/v1/auth/refresh',
      'POST /api/v1/auth/mfa/verify',
      'POST /api/v1/auth/mfa/send-otp',
      'POST /api/v1/auth/claim',
      'GET /api/v1/auth/claim/verify',
      'POST /api/v1/auth/claim/onboard',
    ]);
    const isTenant = (p: string) =>
      /^\/api\/v1\/(org|departments|employees|roles|compliance-records|notifications|forms|machines|machinery-providers|machinery-categories|machinery-document-types|machinery\/health|machinery\/inspection|machinery\/fuel)\b/.test(
        p,
      );
    const isPlatform = (p: string) => p.startsWith('/api/v1/platform/');
    for (const [path, item] of Object.entries(doc.paths)) {
      for (const [method, op] of Object.entries(item)) {
        const key = `${method.toUpperCase()} ${path}`;
        const failures: string[] = [];
        if (typeof op.operationId !== 'string' || op.operationId === '')
          failures.push('operationId');
        else if (operationIds.has(op.operationId))
          failures.push(`duplicate operationId ${op.operationId}`);
        operationIds.add(op.operationId as string);
        if (typeof op.summary !== 'string' || op.summary === '') failures.push('summary');
        if (op.responses === undefined || Object.keys(op.responses as object).length === 0)
          failures.push('responses');
        const security = op.security;
        const companyHdr =
          JSON.stringify(op.parameters ?? []) +
          JSON.stringify((op as { headers?: unknown }).headers ?? {});
        const hasHdr = companyHdr.includes('x-company-id');
        if (PUBLIC.has(key)) {
          if (!Array.isArray(security) || security.length !== 0)
            failures.push('public must have security:[]');
        } else if (!Array.isArray(security) || security.length === 0) {
          failures.push('protected must have security:[bearerAuth]');
        }
        if (isTenant(path) && !hasHdr) failures.push('tenant op missing x-company-id');
        if (isPlatform(path) && hasHdr) failures.push('platform op must not have x-company-id');
        expect(failures, `${key}: ${failures.join(', ')}`).toEqual([]);
      }
    }
    expect(operationIds.size).toBeGreaterThanOrEqual(30);
  });

  it('reconciles registered routes ↔ documented operations both ways', async () => {
    const app = await makeApp();
    await app.ready();
    const doc: { paths: Record<string, Record<string, Record<string, unknown>>> } = (
      await app.inject({ method: 'GET', url: '/documentation/json' })
    ).json();
    const documented = new Set<string>();
    for (const [path, item] of Object.entries(doc.paths)) {
      for (const method of Object.keys(item)) {
        if (method === 'head') continue;
        documented.add(`${method.toUpperCase()} ${path}`);
      }
    }
    // Authoritative list: every documented operation must be a real registered
    // route and vice versa (verified via printRoutes during reconciliation).
    const EXPECTED = [
      'GET /api/v1/health',
      'GET /api/v1/ready',
      'POST /api/v1/auth/login',
      'POST /api/v1/auth/refresh',
      'POST /api/v1/auth/logout',
      'POST /api/v1/auth/mfa/verify',
      'POST /api/v1/auth/mfa/send-otp',
      'GET /api/v1/auth/mfa/status',
      'POST /api/v1/auth/mfa/setup',
      'POST /api/v1/auth/mfa/enable',
      'POST /api/v1/auth/mfa/disable',
      'POST /api/v1/auth/change-password',
      'GET /api/v1/auth/me',
      'GET /api/v1/profile',
      'POST /api/v1/auth/claim',
      'GET /api/v1/auth/claim/verify',
      'POST /api/v1/auth/claim/onboard',
      'GET /api/v1/org/company',
      'PATCH /api/v1/org/company',
      'GET /api/v1/org/company/logo',
      'POST /api/v1/org/company/logo',
      'DELETE /api/v1/org/company/logo',
      'GET /api/v1/org/company/delegations',
      'PATCH /api/v1/org/company/delegations',
      'GET /api/v1/company/self-approval-policy',
      'PUT /api/v1/company/self-approval-policy',
      'GET /api/v1/company/self-approval-policy/versions',
      'GET /api/v1/org/head-offices',
      'POST /api/v1/org/head-offices',
      'PATCH /api/v1/org/head-offices/{id}',
      'POST /api/v1/org/head-offices/{id}/status',
      'GET /api/v1/org/projects',
      'POST /api/v1/org/projects',
      'GET /api/v1/org/projects/{id}',
      'PATCH /api/v1/org/projects/{id}',
      'POST /api/v1/org/projects/{id}/status',
      'DELETE /api/v1/org/projects/{id}',
      'POST /api/v1/org/projects/{id}/parcels',
      'GET /api/v1/org/projects/{id}/parcels',
      'POST /api/v1/org/projects/{id}/documents',
      'GET /api/v1/org/projects/{id}/documents',
      'GET /api/v1/org/projects/{projectId}/documents/{linkId}/download',
      'POST /api/v1/org/projects/{id}/documents/upload',
      'PATCH /api/v1/org/projects/{id}/documents/{linkId}',
      'POST /api/v1/org/projects/{id}/approvals',
      'GET /api/v1/org/projects/{id}/approvals',
      'PATCH /api/v1/org/projects/{id}/approvals/{approvalId}',
      'GET /api/v1/org/projects/{id}/effective-operations',
      'GET /api/v1/org/projects/{id}/activity',
      'GET /api/v1/org/projects/{id}/team',
      'GET /api/v1/org/sites',
      'POST /api/v1/org/sites',
      'GET /api/v1/org/sites/{id}',
      'PATCH /api/v1/org/sites/{id}',
      'POST /api/v1/org/sites/{id}/status',
      'DELETE /api/v1/org/sites/{id}',
      'POST /api/v1/org/sites/{id}/documents',
      'GET /api/v1/org/sites/{id}/documents',
      'GET /api/v1/org/sites/{siteId}/documents/{linkId}/download',
      'POST /api/v1/org/sites/{id}/documents/upload',
      'PATCH /api/v1/org/sites/{id}/documents/{linkId}',
      'GET /api/v1/org/sites/{id}/effective-operations',
      'GET /api/v1/org/sites/{id}/activity',
      'GET /api/v1/org/sites/{id}/team',
      'POST /api/v1/org/sites/{id}/workforce/{employeeId}/suspend',
      'POST /api/v1/org/sites/{id}/workforce/{employeeId}/exit',
      'POST /api/v1/org/sites/{id}/workforce/{employeeId}/reinstate',
      'POST /api/v1/org/projects/{id}/workforce/{employeeId}/suspend',
      'POST /api/v1/org/projects/{id}/workforce/{employeeId}/exit',
      'POST /api/v1/org/projects/{id}/workforce/{employeeId}/reinstate',
      'GET /api/v1/departments',
      'POST /api/v1/departments',
      'GET /api/v1/departments/{id}',
      'PATCH /api/v1/departments/{id}',
      'POST /api/v1/departments/{id}/status',
      'DELETE /api/v1/departments/{id}',
      'GET /api/v1/departments/{id}/members',
      'POST /api/v1/departments/{id}/members',
      'GET /api/v1/departments/{id}/members/{mid}',
      'PATCH /api/v1/departments/{id}/members/{mid}',
      'POST /api/v1/departments/{id}/members/{mid}/end',
      'POST /api/v1/departments/{id}/members/{mid}/transfer',
      'POST /api/v1/departments/{id}/onboard',
      'GET /api/v1/employees',
      'POST /api/v1/employees',
      'GET /api/v1/employees/{id}',
      'PATCH /api/v1/employees/{id}',
      'POST /api/v1/employees/{id}/status',
      'DELETE /api/v1/employees/{id}',
      'GET /api/v1/employees/{id}/memberships',
      'POST /api/v1/employees/{id}/memberships',
      'PATCH /api/v1/employees/{id}/memberships/{membershipId}',
      'POST /api/v1/employees/{id}/memberships/{membershipId}/end',
      'GET /api/v1/operations',
      'GET /api/v1/departments/{id}/operations',
      'POST /api/v1/departments/{id}/operations',
      'DELETE /api/v1/departments/{id}/operations/{operationKey}',
      'POST /api/v1/departments/{id}/operations/{operationKey}/status',
      'PATCH /api/v1/departments/{id}/operations/{operationKey}',
      'PATCH /api/v1/departments/{id}/operations/{operationKey}/status',
      'GET /api/v1/employees/{id}/operations',
      'POST /api/v1/employees/{id}/operations',
      'DELETE /api/v1/employees/{id}/operations/{operationKey}',
      'POST /api/v1/employees/{id}/operations/{operationKey}/status',
      'PATCH /api/v1/employees/{id}/operations/{operationKey}',
      'PATCH /api/v1/employees/{id}/operations/{operationKey}/status',
      'POST /api/v1/employees/{id}/operations/bulk-status',
      'GET /api/v1/employees/{id}/operations/audit',
      'POST /api/v1/employees/{id}/invite',
      'POST /api/v1/employees/{id}/invite/resend',
      'GET /api/v1/employees/{id}/assignments',
      'POST /api/v1/employees/{id}/assignments',
      'DELETE /api/v1/employees/{id}/assignments/{assignmentId}',
      'GET /api/v1/employees/documents/expiring',
      'POST /api/v1/employees/{id}/documents/upload',
      'POST /api/v1/employees/{id}/documents',
      'GET /api/v1/employees/{id}/documents',
      'GET /api/v1/employees/{id}/documents/{docId}',
      'PATCH /api/v1/employees/{id}/documents/{docId}',
      'DELETE /api/v1/employees/{id}/documents/{docId}',
      'GET /api/v1/employees/{id}/documents/{docId}/download',
      'POST /api/v1/employees/{id}/documents/{docId}/verify',
      'GET /api/v1/me/documents',
      'POST /api/v1/me/documents/upload',
      'GET /api/v1/me/documents/{docId}/download',
      'GET /api/v1/roles',
      'GET /api/v1/compliance-records',
      'POST /api/v1/compliance-records',
      'PATCH /api/v1/compliance-records/{id}',
      'POST /api/v1/compliance-records/{id}/status',
      'POST /api/v1/compliance-records/{id}/verify',
      'GET /api/v1/notifications',
      'POST /api/v1/notifications/ticket',
      'POST /api/v1/notifications/{id}/read',
      'POST /api/v1/notifications/read-all',
      'GET /api/v1/notifications/unread-count',
      'POST /api/v1/platform/companies',
      'GET /api/v1/platform/companies',
      'POST /api/v1/platform/companies/{companyId}/claim-token',
      'GET /api/v1/platform/companies/{companyId}',
      'PATCH /api/v1/platform/companies/{companyId}',
      'POST /api/v1/platform/companies/{companyId}/status',
      'POST /api/v1/platform/companies/{companyId}/impersonate',
      'GET /api/v1/platform/operations',
      'POST /api/v1/platform/operations',
      'DELETE /api/v1/platform/operations/{key}',
      'GET /api/v1/forms',
      'POST /api/v1/forms',
      'GET /api/v1/forms/{id}',
      'PATCH /api/v1/forms/{id}',
      'POST /api/v1/forms/{id}/status',
      'POST /api/v1/forms/{id}/publish',
      'GET /api/v1/forms/{id}/versions',
      'GET /api/v1/attendance/policies',
      'POST /api/v1/attendance/policies',
      'GET /api/v1/attendance/policies/effective',
      'GET /api/v1/attendance/policies/{id}',
      'PATCH /api/v1/attendance/policies/{id}',
      'POST /api/v1/attendance/punch-in',
      'POST /api/v1/attendance/punch-out',
      'POST /api/v1/attendance/breaks/start',
      'POST /api/v1/attendance/breaks/end',
      'GET /api/v1/attendance/sessions/active',
      'GET /api/v1/attendance/sessions',
      'POST /api/v1/attendance/sessions',
      'GET /api/v1/attendance/sessions/{id}',
      'POST /api/v1/attendance/sessions/{id}/regularize',
      'GET /api/v1/attendance/daily-summary',
      'POST /api/v1/attendance/kiosk/batch-punch-in',
      'POST /api/v1/attendance/kiosk/batch-punch-out',
      'POST /api/v1/attendance/kiosk/sync',
      'POST /api/v1/attendance/tvt',
      'GET /api/v1/attendance/tvt',
      'GET /api/v1/attendance/tvt/{id}',
      'POST /api/v1/attendance/tvt/{id}/attendees',
      'POST /api/v1/attendance/tvt-reminders',
      'GET /api/v1/attendance/tvt-reminders',
      'PATCH /api/v1/attendance/tvt-reminders/{id}',
      'GET /api/v1/attendance/muster-roll',
      'POST /api/v1/attendance/daily-reports/calculate',
      'GET /api/v1/attendance/daily-reports',
      'GET /api/v1/attendance/daily-reports/{id}',
      'PATCH /api/v1/attendance/daily-reports/{id}',
      'PATCH /api/v1/attendance/daily-reports/{id}/labour-summary/{summaryId}',
      'POST /api/v1/attendance/daily-reports/{id}/submit',
      'POST /api/v1/attendance/daily-reports/{id}/approve',
      'POST /api/v1/attendance/daily-reports/{id}/reject',
      'POST /api/v1/attendance/daily-reports/{id}/lock',
      'GET /api/v1/attendance/daily-reports/{id}/audit-trail',
      'POST /api/v1/attendance/reports/export',
      'GET /api/v1/attendance/daily-reports/{id}/export',
      'GET /api/v1/attendance/muster-roll/export',
      'GET /api/v1/attendance/site-register',
      'GET /api/v1/attendance/monthly-report',
      'GET /api/v1/attendance/monthly-report/export',
      'GET /api/v1/attendance/monthly-report/{employeeId}',
      'POST /api/v1/leave/types',
      'GET /api/v1/leave/types',
      'PATCH /api/v1/leave/types/{id}',
      'POST /api/v1/leave/types/{id}/archive',
      'POST /api/v1/leave/policies',
      'GET /api/v1/leave/policies',
      'GET /api/v1/leave/policies/effective',
      'GET /api/v1/leave/policies/{id}',
      'PATCH /api/v1/leave/policies/{id}',
      'POST /api/v1/leave/policies/{id}/archive',
      'GET /api/v1/leave/policies/{id}/versions',
      'POST /api/v1/leave/policies/{id}/versions',
      'POST /api/v1/leave/policies/{id}/versions/{versionId}/cancel',
      'POST /api/v1/leave/allocations',
      'GET /api/v1/leave/balances',
      'GET /api/v1/leave/balances/{employeeId}',
      'POST /api/v1/leave/requests',
      'GET /api/v1/leave/requests',
      'GET /api/v1/leave/requests/{id}',
      'POST /api/v1/leave/requests/{id}/review',
      'POST /api/v1/leave/requests/{id}/resubmit',
      'POST /api/v1/leave/requests/{id}/cancel',
      'POST /api/v1/schedules',
      'GET /api/v1/schedules',
      'GET /api/v1/schedules/effective',
      'GET /api/v1/schedules/{id}',
      'PATCH /api/v1/schedules/{id}',
      'POST /api/v1/schedules/{id}/archive',
      'GET /api/v1/schedules/{id}/revisions',
      'POST /api/v1/schedules/{id}/revisions',
      'POST /api/v1/schedules/{id}/revisions/{revisionId}/cancel',
      'GET /api/v1/schedules/{id}/overrides',
      'POST /api/v1/schedules/{id}/overrides',
      'POST /api/v1/schedules/{id}/overrides/{overrideId}/cancel',
      'GET /api/v1/schedules/{id}/classify/{date}',
      'POST /api/v1/holiday-calendars',
      'GET /api/v1/holiday-calendars',
      'PATCH /api/v1/holiday-calendars/{id}',
      'POST /api/v1/holiday-calendars/{id}/archive',
      'POST /api/v1/holiday-categories',
      'GET /api/v1/holiday-categories',
      'POST /api/v1/holiday-categories/{id}/archive',
      'GET /api/v1/holiday-calendars/{calendarId}/holidays',
      'POST /api/v1/holiday-calendars/{calendarId}/holidays',
      'POST /api/v1/holiday-calendars/{calendarId}/holidays/bulk',
      'POST /api/v1/holiday-calendars/{calendarId}/holidays/{holidayId}/cancel',
      'GET /api/v1/approval-tasks',
      'GET /api/v1/approval-tasks/{id}',
      'GET /api/v1/approval-tasks/{id}/decisions',
      'POST /api/v1/approval-tasks/{id}/decisions',
      'POST /api/v1/finance/projects/{projectId}/budgets',
      'GET /api/v1/finance/projects/{projectId}/budgets',
      'GET /api/v1/finance/budgets/{id}',
      'PATCH /api/v1/finance/budgets/{id}',
      'POST /api/v1/finance/budgets/{id}/revisions',
      'GET /api/v1/finance/budgets/{id}/revisions',
      'GET /api/v1/finance/budgets/{id}/revisions/{revisionId}',
      'POST /api/v1/finance/budgets/{id}/revisions/{revisionId}/submit',
      'POST /api/v1/finance/budgets/{id}/revisions/{revisionId}/decisions',
      'GET /api/v1/finance/budgets/{id}/revisions/{revisionId}/decisions',
      'GET /api/v1/finance/projects/{projectId}/costs',
      'POST /api/v1/finance/projects/{projectId}/cash-flow-forecasts',
      'GET /api/v1/finance/projects/{projectId}/cash-flow-forecasts',
      'GET /api/v1/finance/cash-flow-forecasts/{id}',
      'PATCH /api/v1/finance/cash-flow-forecasts/{id}',
      'GET /api/v1/finance/projects',
      'GET /api/v1/finance/projects/{projectId}/sites',
      'GET /api/v1/finance/employees',
      'GET /api/v1/finance/employees/{employeeId}',
      'GET /api/v1/finance/employees/{employeeId}/attendance-summary',
      'GET /api/v1/finance/employees/{employeeId}/leave-summary',
      'GET /api/v1/finance/dashboard',
      'GET /api/v1/dashboard/admin',
      'GET /api/v1/dashboard/finance',
      'GET /api/v1/dashboard/site',
      'GET /api/v1/audit-logs',
      'GET /api/v1/audit-logs/{id}',
      'POST /api/v1/finance/sites/{siteId}/wallet',
      'GET /api/v1/sites/{siteId}/wallet',
      'GET /api/v1/finance/wallets',
      'GET /api/v1/finance/wallets/{walletId}',
      'GET /api/v1/sites/{siteId}/wallet/ledger',
      'GET /api/v1/finance/wallets/{walletId}/ledger',
      'GET /api/v1/sites/{siteId}/wallet/reports',
      'GET /api/v1/finance/wallets/reports',
      'GET /api/v1/finance/wallets/{walletId}/reports',
      'POST /api/v1/sites/{siteId}/wallet/funding-requests',
      'GET /api/v1/sites/{siteId}/wallet/funding-requests',
      'PATCH /api/v1/sites/{siteId}/wallet/funding-requests/{requestId}',
      'GET /api/v1/sites/{siteId}/wallet/funding-requests/{requestId}',
      'POST /api/v1/sites/{siteId}/wallet/funding-requests/{requestId}/submit',
      'POST /api/v1/sites/{siteId}/wallet/funding-requests/{requestId}/cancel',
      'GET /api/v1/sites/{siteId}/wallet/funding-requests/{requestId}/attempts',
      'GET /api/v1/finance/wallet-funding-requests',
      'GET /api/v1/finance/wallet-funding-requests/{requestId}',
      'POST /api/v1/finance/wallet-funding-requests/{requestId}/transfers',
      'GET /api/v1/finance/wallet-funding-requests/{requestId}/transfers',
      'POST /api/v1/sites/{siteId}/wallet/transfers/{transferId}/confirm',
      'GET /api/v1/sites/{siteId}/wallet/transfers/{transferId}',
      'POST /api/v1/finance/wallet-transfers/{transferId}/resolve-dispute',
      'POST /api/v1/finance/wallet-transfers/{transferId}/cancel',
      'GET /api/v1/finance/wallet-transfers/{transferId}/pdf',
      'POST /api/v1/finance/wallet-funding-requests/{requestId}/close-short',
      'POST /api/v1/finance/wallet-funding-requests/{requestId}/reduce-amount',
      'GET /api/v1/sites/{siteId}/wallet/transfers/{transferId}/pdf',
      'GET /api/v1/sites/{siteId}/wallet/account-heads',
      'POST /api/v1/finance/wallet/account-heads',
      'GET /api/v1/finance/wallet/account-heads',
      'PATCH /api/v1/finance/wallet/account-heads/{accountHeadId}',
      'POST /api/v1/sites/{siteId}/wallet/expenses',
      'GET /api/v1/sites/{siteId}/wallet/expenses',
      'GET /api/v1/sites/{siteId}/wallet/expenses/{expenseId}',
      'GET /api/v1/sites/{siteId}/wallet/vouchers/{voucherId}',
      'GET /api/v1/sites/{siteId}/wallet/vouchers/{voucherId}/print',
      'GET /api/v1/sites/{siteId}/wallet/vouchers/{voucherId}/pdf',
      'GET /api/v1/finance/wallets/{walletId}/vouchers/{voucherId}/pdf',
      'POST /api/v1/sites/{siteId}/wallet/vouchers/{voucherId}/signed-document',
      'POST /api/v1/sites/{siteId}/wallet/ledger/{entryId}/documents',
      'POST /api/v1/sites/{siteId}/wallet/ledger/{entryId}/reversal-requests',
      'GET /api/v1/finance/wallet-reversal-requests',
      'POST /api/v1/finance/wallet/ledger/{entryId}/reverse',
      'GET /api/v1/mail/config',
      'POST /api/v1/mail/verify',
      'POST /api/v1/mail/send',
      'POST /api/v1/safety/hazards',
      'GET /api/v1/safety/hazards',
      'GET /api/v1/safety/hazards/lifecycle',
      'GET /api/v1/safety/hazards/{id}',
      'GET /api/v1/safety/hazards/{id}/lifecycle',
      'PATCH /api/v1/safety/hazards/{id}',
      'GET /api/v1/safety/hazards/{id}/events',
      'GET /api/v1/safety/hazards/{id}/documents/{documentId}',
      'POST /api/v1/safety/hazards/{id}/review',
      'POST /api/v1/safety/hazards/{id}/close',
      'POST /api/v1/safety/hazards/{id}/accept',
      'POST /api/v1/safety/hazards/{id}/assign',
      'POST /api/v1/safety/hazards/{id}/progress',
      'POST /api/v1/safety/hazards/{id}/resolution',
      'POST /api/v1/safety/hazards/{id}/verify',
      'POST /api/v1/safety/hazards/{id}/reopen',
      'POST /api/v1/safety/incidents',
      'GET /api/v1/safety/incidents',
      'GET /api/v1/safety/incidents/{id}',
      'POST /api/v1/safety/incidents/{id}/investigate',
      'POST /api/v1/safety/incidents/{id}/review',
      'POST /api/v1/safety/incidents/{id}/close',
      'POST /api/v1/safety/inspections',
      'GET /api/v1/safety/inspections',
      'GET /api/v1/safety/inspections/{id}',
      'PATCH /api/v1/safety/inspections/{id}/conduct',
      'POST /api/v1/safety/inspections/{id}/submit',
      'POST /api/v1/safety/inspections/{id}/review',
      'POST /api/v1/safety/inspections/{id}/close',
      'POST /api/v1/safety/actions',
      'GET /api/v1/safety/actions',
      'POST /api/v1/safety/actions/{id}/assign',
      'PATCH /api/v1/safety/actions/{id}',
      'POST /api/v1/safety/actions/{id}/verify',
      'POST /api/v1/safety/actions/{id}/close',
      'POST /api/v1/safety/actions/{id}/escalate',
      'POST /api/v1/safety/record-types',
      'GET /api/v1/safety/record-types',
      'GET /api/v1/safety/record-types/submittable',
      'GET /api/v1/safety/record-types/{id}',
      'PATCH /api/v1/safety/record-types/{id}',
      'POST /api/v1/safety/record-types/{id}/publish',
      'POST /api/v1/safety/record-types/{id}/retire',
      'POST /api/v1/safety/records',
      'GET /api/v1/safety/records',
      'GET /api/v1/safety/records/missing',
      'GET /api/v1/safety/records/calendar',
      'GET /api/v1/safety/records/{id}',
      'PATCH /api/v1/safety/records/{id}',
      'POST /api/v1/safety/records/{id}/documents',
      'POST /api/v1/safety/records/{id}/submit',
      'POST /api/v1/safety/records/{id}/resubmit',
      'POST /api/v1/safety/records/{id}/acknowledge',
      'POST /api/v1/safety/records/{id}/assign-action',
      'POST /api/v1/safety/records/{id}/return',
      'POST /api/v1/safety/records/{id}/accept',
      'GET /api/v1/safety/records/{id}/events',
      'GET /api/v1/safety/records/{id}/submissions',
      'GET /api/v1/safety/records/{id}/submissions/{revision}',
      'POST /api/v1/safety/record-requirements',
      'GET /api/v1/safety/record-requirements',
      'PATCH /api/v1/safety/record-requirements/{id}/close',
      'GET /api/v1/safety/records/{id}/documents/{documentId}',
      'POST /api/v1/tvt/schedules',
      'GET /api/v1/tvt/schedules',
      'GET /api/v1/tvt/schedules/{id}',
      'PATCH /api/v1/tvt/schedules/{id}',
      'POST /api/v1/tvt/sessions',
      'GET /api/v1/tvt/sessions',
      'GET /api/v1/tvt/sessions/{id}',
      'PATCH /api/v1/tvt/sessions/{id}',
      'POST /api/v1/tvt/sessions/{id}/cancel',
      'POST /api/v1/tvt/sessions/{id}/start',
      'POST /api/v1/tvt/sessions/{id}/close',
      'GET /api/v1/tvt/sessions/{id}/roster',
      'POST /api/v1/tvt/sessions/{id}/attendance/manual',
      'POST /api/v1/tvt/sessions/{id}/attendance/qr',
      'GET /api/v1/tvt/sessions/{id}/reminders',
      'POST /api/v1/tvt/sessions/{id}/corrections',
      'GET /api/v1/tvt/sessions/{id}/corrections',
      'GET /api/v1/tvt/sessions/{id}/export',
      'POST /api/v1/labour-contractors',
      'GET /api/v1/labour-contractors',
      'GET /api/v1/labour-contractors/{id}',
      'PATCH /api/v1/labour-contractors/{id}',
      'POST /api/v1/labour-contractors/{id}/onboarding-reminder',
      'POST /api/v1/labour-contractors/{id}/documents',
      'GET /api/v1/labour-contractors/{id}/documents',
      'GET /api/v1/labour-contractors/{id}/documents/{docId}',
      'GET /api/v1/labours/lookup',
      'POST /api/v1/labours',
      'GET /api/v1/labours',
      'GET /api/v1/labours/{id}',
      'PATCH /api/v1/labours/{id}',
      'POST /api/v1/labours/{id}/onboarding-reminder',
      'POST /api/v1/labours/{id}/documents',
      'GET /api/v1/labours/{id}/documents',
      'GET /api/v1/labours/{id}/documents/{docId}',
      'GET /api/v1/labours/{id}/engagements',
      'POST /api/v1/labours/{id}/engagements',
      'POST /api/v1/labours/{id}/engagements/{eid}/end',
      'POST /api/v1/labours/{id}/card',
      'GET /api/v1/labours/{id}/card',
      'POST /api/v1/labours/{id}/card/revoke',
      'GET /api/v1/labours/{id}/card.pdf',
      'POST /api/v1/labours/{id}/photo',
      'GET /api/v1/labours/{id}/photo',
      'POST /api/v1/labour/scan',
      'GET /api/v1/sequences',
      'PATCH /api/v1/sequences/{entityKey}',
      'POST /api/v1/sequences/{entityKey}/preview',
      'POST /api/v1/media/upload',
      'GET /api/v1/media/{id}',
      'POST /api/v1/machinery-providers',
      'GET /api/v1/machinery-providers',
      'GET /api/v1/machinery-providers/{id}',
      'PATCH /api/v1/machinery-providers/{id}',
      'POST /api/v1/machinery-providers/{id}/status',
      'POST /api/v1/machinery-categories',
      'GET /api/v1/machinery-categories',
      'GET /api/v1/machinery-categories/{id}',
      'PATCH /api/v1/machinery-categories/{id}',
      'POST /api/v1/machinery-categories/{id}/publish',
      'POST /api/v1/machinery-categories/{id}/archive',
      'GET /api/v1/machinery-categories/{id}/versions',
      'GET /api/v1/machinery/health/library',
      'GET /api/v1/machinery/health/library/coverage-matrix',
      'POST /api/v1/machinery/health/library/import',
      'GET /api/v1/machinery/health/library/upgrades',
      'GET /api/v1/machinery/health/checklist-templates',
      'POST /api/v1/machinery/health/checklist-templates',
      'GET /api/v1/machinery/health/checklist-templates/{id}',
      'PATCH /api/v1/machinery/health/checklist-templates/{id}',
      'POST /api/v1/machinery/health/checklist-templates/{id}/revisions',
      'POST /api/v1/machinery/health/checklist-templates/{id}/publish',
      'POST /api/v1/machinery/health/checklist-templates/{id}/retire',
      'GET /api/v1/machinery/health/checklist-templates/{id}/versions/{revision}',
      'POST /api/v1/machinery/health/checklist-templates/{id}/weakening-reviews',
      'GET /api/v1/machinery/health/overrides',
      'POST /api/v1/machinery/health/overrides',
      'GET /api/v1/machinery/health/overrides/{id}',
      'POST /api/v1/machinery/health/overrides/{id}/submit',
      'POST /api/v1/machinery/health/overrides/{id}/review',
      'GET /api/v1/machinery/health/document-requirements',
      'POST /api/v1/machinery/health/document-requirements',
      'PATCH /api/v1/machinery/health/document-requirements/{id}',
      'GET /api/v1/machinery/health/machines/{machineId}/checklist-preview',
      'GET /api/v1/machinery/health/machines/{machineId}/document-compliance-preview',
      'POST /api/v1/machinery-document-types',
      'GET /api/v1/machinery-document-types',
      'PATCH /api/v1/machinery-document-types/{id}',
      'GET /api/v1/machines/lookup',
      'POST /api/v1/machines/scan',
      'POST /api/v1/machines',
      'GET /api/v1/machines',
      'GET /api/v1/machines/{id}',
      'PATCH /api/v1/machines/{id}',
      'POST /api/v1/machines/{id}/repin-category',
      'POST /api/v1/machines/{id}/submit',
      'POST /api/v1/machines/{id}/resubmit',
      'POST /api/v1/machines/{id}/review-start',
      'POST /api/v1/machines/{id}/return',
      'POST /api/v1/machines/{id}/accept',
      'POST /api/v1/machines/{id}/cancel',
      'POST /api/v1/machines/{id}/register-state',
      'POST /api/v1/machines/{id}/photos',
      'DELETE /api/v1/machines/{id}/photos/{photoId}',
      'POST /api/v1/machines/{id}/photos/{photoId}/primary',
      'POST /api/v1/machines/{id}/documents',
      'POST /api/v1/machines/{id}/documents/{docId}/verify',
      'POST /api/v1/machines/{id}/documents/{docId}/reject',
      'GET /api/v1/machines/{id}/submissions',
      'GET /api/v1/machines/{id}/events',
      'POST /api/v1/machines/{id}/qr',
      'POST /api/v1/machines/{id}/qr/reissue',
      'POST /api/v1/machines/{id}/qr/revoke',
      'GET /api/v1/machinery/inspection/settings',
      'PUT /api/v1/machinery/inspection/settings',
      'POST /api/v1/machinery/inspection/tasks',
      'GET /api/v1/machinery/inspection/tasks',
      'GET /api/v1/machinery/inspection/tasks/{id}',
      'GET /api/v1/machinery/inspection/tasks/{id}/history',
      'POST /api/v1/machinery/inspection/tasks/{id}/reassign',
      'POST /api/v1/machinery/inspection/tasks/{id}/cancel',
      'GET /api/v1/machinery/inspection/my-tasks',
      'GET /api/v1/machinery/inspection/department-inbox',
      'POST /api/v1/machinery/inspection/tasks/{id}/claim',
      'POST /api/v1/machinery/inspection/tasks/{id}/start',
      'PUT /api/v1/machinery/inspection/reports/{id}/draft',
      'POST /api/v1/machinery/inspection/reports/{id}/submit',
      'POST /api/v1/machinery/inspection/reports/{id}/review',
      'GET /api/v1/machinery/inspection/reports/{id}',
      'POST /api/v1/machinery/inspection/machines/{machineId}/damage-reports',
      'GET /api/v1/machinery/inspection/machines/{machineId}/damage-reports',
      'POST /api/v1/machinery/inspection/machines/{machineId}/holds',
      'GET /api/v1/machinery/inspection/machines/{machineId}/holds',
      'POST /api/v1/machinery/inspection/machines/{machineId}/placements',
      'GET /api/v1/machinery/inspection/machines/{machineId}/placements',
      'POST /api/v1/machinery/inspection/placements/{id}/close',
      'GET /api/v1/machinery/inspection/machines/{machineId}/readiness-preview',
      'GET /api/v1/machinery/inspection/machines/{machineId}/health-reports',
      'GET /api/v1/machinery/inspection/machines/{machineId}/health-history',
      'GET /api/v1/machines/{id}/qr/print',
      'POST /api/v1/machinery-categories/local',
      'PUT /api/v1/machinery-categories/{id}/availability',
      'GET /api/v1/machinery-categories/{id}/availability',
      'GET /api/v1/machinery-categories/{id}/effective-availability',
      'POST /api/v1/machinery-categories/{id}/archive-scoped',
      'GET /api/v1/machinery/health/library/provisioning-status',
      'POST /api/v1/machinery/health/library/reconcile',
      'PUT /api/v1/machinery-categories/local/{id}',
      'POST /api/v1/machinery-categories/local/{id}/publish',
      'GET /api/v1/machinery-categories/{id}/scoped-detail',
      'POST /api/v1/machinery/competency-applicabilities',
      'GET /api/v1/machinery/competency-applicabilities',
      'POST /api/v1/machinery/competency-applicabilities/{id}/review',
      'POST /api/v1/machinery/competency-applicabilities/{id}/revoke',
      'GET /api/v1/machinery/competency-applicabilities/evaluate',
      'POST /api/v1/machinery/inspection/plans',
      'GET /api/v1/machinery/inspection/plans',
      'GET /api/v1/machinery/inspection/plans/{id}',
      'PUT /api/v1/machinery/inspection/plans/{id}',
      'GET /api/v1/machinery/inspection/plans/{id}/revisions',
      'GET /api/v1/machinery/inspection/plans/{id}/preview',
      'POST /api/v1/machinery/inspection/plans/{id}/activate',
      'POST /api/v1/machinery/inspection/plans/{id}/pause',
      'POST /api/v1/machinery/inspection/plans/{id}/resume',
      'POST /api/v1/machinery/inspection/plans/{id}/retire',
      'GET /api/v1/machinery/inspection/plans/{id}/occurrences',
      'POST /api/v1/machinery/inspection/plans/{id}/occurrences/{occurrenceId}/recover-fanout',
      'GET /api/v1/machinery/inspection/tasks/{id}/reminders',
      'POST /api/v1/machinery/examination-requirements',
      'GET /api/v1/machinery/examination-requirements',
      'POST /api/v1/machinery/examination-requirements/{requirementId}/deactivate',
      'POST /api/v1/machines/{machineId}/external-examinations',
      'GET /api/v1/machines/{machineId}/external-examinations',
      'POST /api/v1/machines/{machineId}/external-examinations/{examinationId}/verify',
      'POST /api/v1/machines/{machineId}/maintenance-episodes',
      'GET /api/v1/machines/{machineId}/maintenance-episodes',
      'POST /api/v1/machines/{machineId}/maintenance-episodes/{episodeId}/repair-evidence',
      'POST /api/v1/machines/{machineId}/maintenance-episodes/{episodeId}/close',
      'POST /api/v1/machines/{machineId}/holds/{holdId}/release-requests',
      'GET /api/v1/machines/{machineId}/holds/{holdId}/release-requests',
      'POST /api/v1/machines/{machineId}/holds/{holdId}/release-requests/{requestId}/decide',
      'POST /api/v1/machines/{machineId}/return-to-service/requests',
      'GET /api/v1/machines/{machineId}/return-to-service/requests',
      'POST /api/v1/machines/{machineId}/return-to-service/requests/{requestId}/decide',
      'GET /api/v1/machines/{machineId}/readiness',
      'GET /api/v1/machines/{machineId}/health-history',
      'GET /api/v1/machines/availability',
      'GET /api/v1/machines/{id}/availability',
      'GET /api/v1/machines/{id}/schedule',
      'POST /api/v1/machinery-requests',
      'GET /api/v1/machinery-requests/my',
      'GET /api/v1/machinery-requests/department',
      'GET /api/v1/machinery-requests/inbox',
      'GET /api/v1/machinery-requests/{id}',
      'GET /api/v1/machinery-requests/{id}/history',
      'PATCH /api/v1/machinery-requests/{id}',
      'POST /api/v1/machinery-requests/{id}/submit',
      'POST /api/v1/machinery-requests/{id}/cancel',
      'POST /api/v1/machinery-requests/{id}/review',
      'POST /api/v1/machinery-requests/{id}/accept',
      'POST /api/v1/machinery-requests/{id}/reject',
      'POST /api/v1/machinery-requests/{id}/hold',
      'POST /api/v1/machinery-requests/{id}/resume',
      'POST /api/v1/machinery-requests/{id}/clarification',
      'POST /api/v1/machinery-requests/{id}/clarification/respond',
      'POST /api/v1/machinery-requests/{id}/alternative',
      'POST /api/v1/machinery-requests/{id}/alternative/decide',
      'GET /api/v1/machinery-allocations',
      'GET /api/v1/machinery-allocations/{id}',
      'GET /api/v1/machinery-allocations/{id}/history',
      'POST /api/v1/machinery-allocations/{id}/cancel',
      'POST /api/v1/machinery-allocations/{id}/handover',
      'POST /api/v1/machinery-allocations/{id}/start',
      'POST /api/v1/machinery-allocations/{id}/work-finish',
      'POST /api/v1/machinery-allocations/{id}/return',
      'POST /api/v1/machinery-allocations/{id}/return-confirm',
      'POST /api/v1/machinery-allocations/{id}/release',
      'POST /api/v1/machinery-allocations/{id}/no-show',
      'POST /api/v1/machinery-allocations/{id}/extension-request',
      'POST /api/v1/machinery-allocations/{id}/extension-decide',
      'POST /api/v1/machinery-allocations/{id}/reschedule',
      'POST /api/v1/machinery-allocations/{id}/operator',
      'GET /api/v1/machinery/booking-settings',
      'PUT /api/v1/machinery/booking-settings',
      'GET /api/v1/machinery/monitoring/reminders',
      'POST /api/v1/machinery/monitoring/reminders/{id}/retry',
      'GET /api/v1/machinery-allocations/{id}/reminders',
      'POST /api/v1/machinery-operators',
      'GET /api/v1/machinery-operators',
      'GET /api/v1/machinery-operators/{employeeId}',
      'PATCH /api/v1/machinery-operators/{employeeId}',
      'POST /api/v1/machinery-operators/{employeeId}/eligibility',
      'POST /api/v1/machinery-operators/{employeeId}/site-suspension',
      'POST /api/v1/machinery-operators/{employeeId}/site-reinstatement',
      'GET /api/v1/machinery-operators/{employeeId}/history',
      // Managed (account-less) operators — registration, engagements, derived work
      'POST /api/v1/machinery-operators/managed',
      'GET /api/v1/machinery-operators/{employeeId}/engagements',
      'POST /api/v1/machinery-operators/{employeeId}/engagements',
      'POST /api/v1/machinery-operators/{employeeId}/engagements/{engagementId}/close',
      'GET /api/v1/machinery-operators/{employeeId}/work-history',
      'GET /api/v1/machinery-operators/{employeeId}/work-summary',
      // M6 — work evidence + requester completion review
      'PUT /api/v1/machinery-allocations/{id}/pre-work-report',
      'POST /api/v1/machinery-allocations/{id}/pre-work-report/submit',
      'GET /api/v1/machinery-allocations/{id}/pre-work-report',
      'PUT /api/v1/machinery-allocations/{id}/completion-report',
      'POST /api/v1/machinery-allocations/{id}/completion-report/submit',
      'GET /api/v1/machinery-allocations/{id}/completion-report',
      'POST /api/v1/machines/{id}/meter-reset-exceptions',
      'POST /api/v1/machinery/meter-reset-exceptions/{id}/decide',
      'GET /api/v1/machinery-completion-reviews',
      'POST /api/v1/machinery-allocations/{id}/completion-review',
      'GET /api/v1/machinery-allocations/{id}/completion-review',
      'POST /api/v1/machinery-allocations/{id}/completion-review/dispute-resolve',
      'POST /api/v1/machinery-allocations/{id}/review-delegates',
      'DELETE /api/v1/machinery-allocations/{id}/review-delegates/{delegateId}',
      'POST /api/v1/machinery-allocations/{id}/review-replacement',
      // M6 — machinery-initiated slot adjustments
      'POST /api/v1/machinery-allocations/{id}/adjustments',
      'GET /api/v1/machinery-allocations/{id}/adjustments',
      'POST /api/v1/machinery-allocations/{id}/adjustments/{adjustmentId}/consent',
      'POST /api/v1/machinery-allocations/{id}/adjustments/{adjustmentId}/decide',
      // M7 — scoped oversight + seven-day schedule grid
      'GET /api/v1/machinery/oversight/machines',
      'GET /api/v1/machinery/oversight/machines/{id}',
      'GET /api/v1/machinery/oversight/machines/{id}/activity',
      'GET /api/v1/machinery/schedule/week',
      'GET /api/v1/machinery/schedule/search',
      // M8 — Machinery department dashboard (read-only scoped aggregates)
      'GET /api/v1/machinery/dashboard/overview',
      'GET /api/v1/machinery/dashboard/fleet',
      'GET /api/v1/machinery/dashboard/fleet/machines',
      'GET /api/v1/machinery/dashboard/bookings',
      'GET /api/v1/machinery/dashboard/operators',
      'GET /api/v1/machinery/dashboard/inspections',
      'GET /api/v1/machinery/dashboard/fuel',
      'GET /api/v1/machinery/dashboard/action-required',
      'GET /api/v1/machinery/dashboard/activity',
      'GET /api/v1/machinery/dashboard/filters',
      // Safety department dashboard (read-only scoped aggregates)
      'GET /api/v1/safety/dashboard/overview',
      'GET /api/v1/safety/dashboard/workforce',
      'GET /api/v1/safety/dashboard/labour',
      'GET /api/v1/safety/dashboard/tvt',
      'GET /api/v1/safety/dashboard/hazards',
      'GET /api/v1/safety/dashboard/records',
      'GET /api/v1/safety/dashboard/documents',
      'GET /api/v1/safety/dashboard/inspections',
      'GET /api/v1/safety/dashboard/actions',
      'GET /api/v1/safety/dashboard/activity',
      'GET /api/v1/safety/dashboard/upcoming',
      'GET /api/v1/safety/dashboard/filter-options',
      // Diesel/Fuel F1 — storage, stock accounting, transfers, alerts.
      'POST /api/v1/machinery/fuel/storages',
      'GET /api/v1/machinery/fuel/storages',
      'GET /api/v1/machinery/fuel/storages/{storageId}',
      'PATCH /api/v1/machinery/fuel/storages/{storageId}',
      'POST /api/v1/machinery/fuel/storages/{storageId}/deactivate',
      'POST /api/v1/machinery/fuel/storages/{storageId}/reactivate',
      'POST /api/v1/machinery/fuel/storages/{storageId}/opening-balance',
      'GET /api/v1/machinery/fuel/storages/{storageId}/position',
      'GET /api/v1/machinery/fuel/storages/{storageId}/ledger',
      'GET /api/v1/machinery/fuel/storages/{storageId}/summary',
      'GET /api/v1/machinery/fuel/ledger-entries/{entryId}',
      'POST /api/v1/machinery/fuel/storages/{storageId}/receipts',
      'GET /api/v1/machinery/fuel/storages/{storageId}/receipts',
      'GET /api/v1/machinery/fuel/receipts/{receiptId}',
      'PATCH /api/v1/machinery/fuel/receipts/{receiptId}',
      'POST /api/v1/machinery/fuel/receipts/{receiptId}/post',
      'POST /api/v1/machinery/fuel/receipts/{receiptId}/discard',
      'POST /api/v1/machinery/fuel/storages/{storageId}/counts',
      'GET /api/v1/machinery/fuel/storages/{storageId}/counts',
      'GET /api/v1/machinery/fuel/counts/{countId}',
      'POST /api/v1/machinery/fuel/counts/{countId}/review',
      'POST /api/v1/machinery/fuel/storages/{storageId}/adjustments',
      'GET /api/v1/machinery/fuel/storages/{storageId}/adjustments',
      'GET /api/v1/machinery/fuel/adjustments/{adjustmentId}',
      'POST /api/v1/machinery/fuel/adjustments/{adjustmentId}/decide',
      'POST /api/v1/machinery/fuel/storages/{storageId}/reversals',
      'GET /api/v1/machinery/fuel/storages/{storageId}/reversals',
      'GET /api/v1/machinery/fuel/reversals/{reversalId}',
      'POST /api/v1/machinery/fuel/reversals/{reversalId}/decide',
      'POST /api/v1/machinery/fuel/transfers',
      'GET /api/v1/machinery/fuel/transfers',
      'GET /api/v1/machinery/fuel/transfers/{transferId}',
      'POST /api/v1/machinery/fuel/transfers/{transferId}/dispatch',
      'POST /api/v1/machinery/fuel/transfers/{transferId}/receive',
      'POST /api/v1/machinery/fuel/transfers/{transferId}/return-to-source',
      'POST /api/v1/machinery/fuel/transfers/{transferId}/close',
      'POST /api/v1/machinery/fuel/transfers/{transferId}/cancel',
      'GET /api/v1/machinery/fuel/alerts',
      'POST /api/v1/machinery/fuel/alerts/{episodeId}/acknowledge',
      'GET /api/v1/machinery/fuel/settings',
      'PUT /api/v1/machinery/fuel/settings',
      'POST /api/v1/machinery/fuel/requests',
      'GET /api/v1/machinery/fuel/requests',
      'GET /api/v1/machinery/fuel/requests/{requestId}',
      'PATCH /api/v1/machinery/fuel/requests/{requestId}',
      'POST /api/v1/machinery/fuel/requests/{requestId}/submit',
      'POST /api/v1/machinery/fuel/requests/{requestId}/decide',
      'POST /api/v1/machinery/fuel/requests/{requestId}/cancel',
      'POST /api/v1/machinery/fuel/requests/{requestId}/close-remainder',
      'POST /api/v1/machinery/fuel/issues',
      'GET /api/v1/machinery/fuel/issues/{issueId}',
      'GET /api/v1/machinery/fuel/issues/{issueId}/voucher',
      'POST /api/v1/machinery/fuel/issues/{issueId}/acknowledge',
      'GET /api/v1/machinery/fuel/storages/{storageId}/issues',
      'GET /api/v1/machinery/fuel/machines/{machineId}/fills',
      'POST /api/v1/machinery/fuel/returns',
      'GET /api/v1/machinery/fuel/storages/{storageId}/returns',
      'GET /api/v1/machinery/fuel/returns/{returnId}',
      'GET /api/v1/machinery/fuel/disputes',
      'GET /api/v1/machinery/fuel/disputes/{disputeId}',
      'POST /api/v1/machinery/fuel/disputes/{disputeId}/resolve',
      'POST /api/v1/machinery/fuel/machines/{machineId}/level-observations',
      'GET /api/v1/machinery/fuel/machines/{machineId}/level-observations',
      'POST /api/v1/machinery/fuel/machines/{machineId}/external-fills',
      'POST /api/v1/machinery/fuel/machines/{machineId}/consumption-cycles',
      'GET /api/v1/machinery/fuel/machines/{machineId}/consumption-cycles',
      'GET /api/v1/machinery/fuel/consumption-cycles/{cycleId}',
      'POST /api/v1/machinery/fuel/consumption-cycles/{cycleId}/review',
      'GET /api/v1/machinery/fuel/machines/{machineId}/consumption-summary',
      'POST /api/v1/machinery/fuel/reconciliation-cases',
      'GET /api/v1/machinery/fuel/reconciliation-cases',
      'GET /api/v1/machinery/fuel/reconciliation-cases/{caseId}',
      'POST /api/v1/machinery/fuel/reconciliation-cases/{caseId}/retry',
      'POST /api/v1/machinery/fuel/reconciliation-cases/{caseId}/resolve',
    ];
    const missing = EXPECTED.filter((r) => !documented.has(r));
    const extra = [...documented].filter(
      (r) => !EXPECTED.includes(r) && r !== 'GET /api/v1/notifications/stream',
    );
    expect(missing, 'registered routes missing from doc').toEqual([]);
    expect(extra, 'documented routes not registered').toEqual([]);
    // WebSocket upgrades aren't HTTP JSON ops — swagger correctly omits the
    // route; the contract is documented in info.description instead.
    expect(documented.has('GET /api/v1/notifications/stream')).toBe(false);
  });

  it('websocket stream documented in info, not as a JSON operation', async () => {
    const app = await makeApp();
    const doc: {
      paths: Record<string, Record<string, unknown>>;
      info: { description?: string };
    } = (await app.inject({ method: 'GET', url: '/documentation/json' })).json();
    expect(doc.paths['/api/v1/notifications/stream']).toBeUndefined();
    expect(doc.info.description).toContain('/notifications/stream');
    expect(doc.info.description).toContain('Sec-WebSocket-Protocol');
  });

  it('production exposure is impossible — docs and JSON both absent', async () => {
    const prod = await makeApp({ NODE_ENV: 'production', SWAGGER_UI: 'true' });
    expect((await prod.inject({ method: 'GET', url: '/docs' })).statusCode).toBe(404);
    expect((await prod.inject({ method: 'GET', url: '/documentation/json' })).statusCode).toBe(404);
  });

  it('swagger UI gated by SWAGGER_UI policy', async () => {
    const on = await makeApp({ SWAGGER_UI: 'true' });
    expect((await on.inject({ method: 'GET', url: '/docs' })).statusCode).not.toBe(404);
    const off = await makeApp({ SWAGGER_UI: 'false' });
    expect((await off.inject({ method: 'GET', url: '/docs' })).statusCode).toBe(404);
  });
});

describe('platform create route', () => {
  it('creates with profile fields; claimCode only in response', async () => {
    const calls: unknown[] = [];
    const platformService = {
      createCompanyWithAdmin: async (actor: unknown, input: unknown) => {
        calls.push(input);
        return { companyId: 'c1', claimCode: 'raw-claim-code-once', claimExpiresAt: new Date() };
      },
    } as unknown as PlatformService;
    const app = await buildApp({
      env,
      services: {
        authService: stubAuth,
        accessControl: allowAll,
        platformService,
        platformCompanyId: null,
      },
    });
    apps.push(app);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/platform/companies',
      headers: { authorization: `Bearer ${app.tokenService.signAccessToken('admin1', 's1')}` },
      payload: {
        companyCode: 'acme',
        companyName: 'Acme',
        adminLoginId: 'a@a.test',
        adminDisplayName: 'Admin One',
        pan: 'ABCDE1234F',
        entityType: 'PRIVATE_LIMITED',
        contactEmail: 'x@y.z',
      },
    });
    expect(res.statusCode).toBe(200);
    const body: { claimCode?: string } = res.json();
    expect(body.claimCode).toBe('raw-claim-code-once');
    expect(JSON.stringify(calls)).toContain('adminDisplayName');
    expect(JSON.stringify(calls)).toContain('pan');
    // 403 when permission denied
    const appDeny = await buildApp({
      env,
      services: {
        authService: stubAuth,
        accessControl: denyAll,
        platformService,
        platformCompanyId: null,
      },
    });
    apps.push(appDeny);
    const denied = await appDeny.inject({
      method: 'POST',
      url: '/api/v1/platform/companies',
      headers: { authorization: `Bearer ${app.tokenService.signAccessToken('admin1', 's1')}` },
      payload: {
        companyCode: 'acme',
        companyName: 'Acme',
        adminLoginId: 'a@a.test',
        adminDisplayName: 'Admin One',
      },
    });
    expect(denied.statusCode).toBe(403);
  });
});
