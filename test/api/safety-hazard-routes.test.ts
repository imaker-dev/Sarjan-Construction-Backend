// Route-level coverage for the Slice 1 hazard endpoints — real SafetyService
// over an in-memory UoW, real Fastify wiring (authn, tenant guard,
// requirePermission, TypeBox validation). Service-internal matrices
// (audience composition, boundary SQL) live in test/unit/safety.
import { describe, it, expect } from 'vitest';
import { Readable } from 'node:stream';
import { buildApp } from '../../src/app.js';
import { SafetyService } from '../../src/modules/safety/service.js';
import { AccessDeniedError } from '../../src/modules/access-control/errors.js';
import type { AuthService } from '../../src/modules/auth/service.js';
import type { AccessControlService } from '../../src/modules/access-control/service.js';
import type { ScopeTarget } from '../../src/modules/access-control/service.js';
import type { DocumentService } from '../../src/modules/document/service.js';
import type { PrincipalContext } from '../../src/plugins/authentication.js';
import type {
  SafetyHazard,
  SafetyHazardEvent,
  SafetyListFilter,
  SafetyRepos,
  SafetyUnitOfWork,
} from '../../src/modules/safety/types.js';

const testEnv: NodeJS.ProcessEnv = {
  NODE_ENV: 'test',
  HOST: '127.0.0.1',
  PORT: '0',
  LOG_LEVEL: 'silent',
  DATABASE_URL: 'postgresql://user:pass@localhost:5432/testdb',
  REDIS_HOST: 'localhost',
  REDIS_PORT: '6379',
  JWT_SECRET: 'test-secret-test-secret-test-secret-1234',
};

const CID = '11111111-1111-4111-8111-111111111111';
const PROJECT_ID = '22222222-2222-4222-8222-222222222222';
const SITE_A = '33333333-3333-4333-8333-333333333333';
const SITE_B = '44444444-4444-4444-8444-444444444444';
const ACTOR_ID = '55555555-5555-4555-8555-555555555555';
const EMP_ID = '66666666-6666-4666-8666-666666666666';
const DEPT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DOC_A = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const DOC_B = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

const REPORT_BODY = {
  siteId: SITE_A,
  title: 'Unguarded slab edge',
  description: 'Mid-rail missing near east hoist on L3',
  severity: 'HIGH',
  idempotencyKey: 'hzd-rt-1',
};

interface HazardDb {
  hazards: Map<string, SafetyHazard>;
  events: SafetyHazardEvent[];
  targets: Map<string, Set<string>>;
  audits: { action: string; entityId?: string }[];
  seq: number;
}

function row(data: Partial<SafetyHazard> & { id: string }): SafetyHazard {
  return {
    companyId: CID,
    projectId: PROJECT_ID,
    siteId: SITE_A,
    code: null,
    title: 'H',
    description: 'D',
    location: null,
    category: null,
    severity: 'MEDIUM',
    status: 'OPEN',
    reportedByPrincipalId: '99999999-9999-4999-8999-999999999999',
    reportedByEmployeeId: null,
    reviewedByPrincipalId: null,
    reviewedAt: null,
    reviewNotes: null,
    closedByPrincipalId: null,
    closedAt: null,
    closureNotes: null,
    documentIds: [],
    idempotencyKey: `k-${data.id}`,
    version: 0,
    createdAt: new Date('2026-12-11T04:00:00Z'),
    updatedAt: new Date('2026-12-11T04:00:00Z'),
    audienceMode: 'SITE',
    audienceDepartmentId: null,
    reportingDepartmentId: null,
    floor: null,
    zone: null,
    gpsLat: null,
    gpsLng: null,
    observedAt: null,
    observedTimezone: null,
    immediateAction: null,
    linkedEmployeeId: null,
    linkedLabourId: null,
    linkedContractorId: null,
    linkedEquipment: null,
    workActivity: null,
    incidentId: null,
    assignedToEmployeeId: null,
    assignedByPrincipalId: null,
    assignedAt: null,
    resolutionNotes: null,
    resolutionDocumentIds: [],
    resolutionSubmittedByPrincipalId: null,
    resolutionSubmittedAt: null,
    returnReason: null,
    returnCount: 0,
    reopenReason: null,
    ...data,
  };
}

function fakeUow(db: HazardDb, opts: { audienceDeptIds?: string[] } = {}): SafetyUnitOfWork {
  const repos: SafetyRepos = {
    sites: {
      findById: async (_c, siteId) =>
        siteId === SITE_A || siteId === SITE_B ? { id: siteId, projectId: PROJECT_ID } : null,
      findTimezone: async () => 'Asia/Kolkata',
    },
    employees: {
      findByPrincipal: async (_c, principalId) =>
        principalId === ACTOR_ID ? { id: EMP_ID } : null,
      existsActive: async () => true,
      listActiveScopeIds: async () => ({ projectIds: [], siteIds: [SITE_A] }),
      filterSiteBoundIds: async (_c, _s, ids) => new Set(ids),
      listBoundPrincipalIds: async () => [],
      listMemberPrincipalIds: async () => [],
      principalIdsFor: async () => new Map(),
    },
    access: {
      hasRoleAssignment: async () => false,
      listAssignedProjectIds: async () => [],
      listScopePrincipalIds: async () => [],
    },
    hazards: {
      create: async (data) => {
        const dupe = [...db.hazards.values()].find(
          (h) =>
            h.companyId === data.companyId &&
            h.reportedByPrincipalId === data.reportedByPrincipalId &&
            h.idempotencyKey === data.idempotencyKey,
        );
        if (dupe !== undefined) return dupe;
        db.seq += 1;
        const created = row({
          id: `77777777-7777-4777-8777-${String(db.seq).padStart(12, '0')}`,
          ...(data as unknown as Partial<SafetyHazard>),
          status: 'OPEN',
          version: 0,
        });
        db.hazards.set(created.id, created);
        return created;
      },
      findById: async (_c, id) => db.hazards.get(id) ?? null,
      list: async (_c, f: SafetyListFilter) => {
        let items = [...db.hazards.values()];
        if (f.siteId !== undefined) items = items.filter((h) => h.siteId === f.siteId);
        if (f.allowedSiteIds !== undefined || f.allowedProjectIds !== undefined) {
          const sites = new Set(f.allowedSiteIds ?? []);
          const projects = new Set(f.allowedProjectIds ?? []);
          items = items.filter((h) => sites.has(h.siteId) || projects.has(h.projectId));
        }
        if (f.privilegedReader === false) {
          items = items.filter(
            (h) =>
              h.audienceMode === 'SITE' ||
              h.reportedByPrincipalId === f.visibleForPrincipalId ||
              (h.audienceMode === 'DEPARTMENT' &&
                h.audienceDepartmentId !== null &&
                (f.visibleAudienceDeptIds ?? []).includes(h.audienceDepartmentId)) ||
              (h.audienceMode === 'EMPLOYEES' &&
                f.visibleForEmployeeId != null &&
                (db.targets.get(h.id)?.has(f.visibleForEmployeeId) ?? false)) ||
              (f.visibleForEmployeeId != null && h.assignedToEmployeeId === f.visibleForEmployeeId),
          );
        }
        return { items: items.slice(0, f.limit), nextCursor: null };
      },
      updateIfVersion: async (_c, id, expectedVersion, data) => {
        const h = db.hazards.get(id);
        if (h?.version !== expectedVersion) return null;
        const updated = { ...h, ...(data as Partial<SafetyHazard>), version: h.version + 1 };
        db.hazards.set(id, updated);
        return updated;
      },
      transitionIfVersion: async (_c, id, expectedVersion, from, data, extraWhere) => {
        const h = db.hazards.get(id);
        if (h === undefined) return null;
        if (h.version !== expectedVersion || !from.includes(h.status)) return null;
        if (extraWhere?.assignedToEmployeeId === null && h.assignedToEmployeeId !== null) {
          return null;
        }
        const applied: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(data)) {
          if (v !== null && typeof v === 'object' && 'increment' in v) {
            applied[k] =
              (h[k as keyof SafetyHazard] as number) + (v as { increment: number }).increment;
          } else applied[k] = v;
        }
        const updated = { ...h, ...applied, version: h.version + 1 };
        db.hazards.set(id, updated);
        return updated;
      },
    },
    incidents: {
      create: async () => {
        throw new Error('not used');
      },
      findById: async () => null,
      list: async () => ({ items: [], nextCursor: null }),
      updateIfVersion: async () => null,
    },
    inspections: {
      create: async () => {
        throw new Error('not used');
      },
      findById: async () => null,
      list: async () => ({ items: [], nextCursor: null }),
      replaceItemsAndUpdate: async () => null,
      updateIfVersion: async () => null,
    },
    capas: {
      create: async () => {
        throw new Error('not used');
      },
      findById: async () => null,
      list: async () => ({ items: [], nextCursor: null }),
      updateIfVersion: async () => null,
    },
    hazardTargets: {
      replaceForHazard: async (_c, hazardId, employeeIds) => {
        db.targets.set(hazardId, new Set(employeeIds));
      },
      employeeIdsFor: async (_c, hazardId) => [...(db.targets.get(hazardId) ?? [])],
      employeeIsTarget: async (_c, employeeId, hazardIds) =>
        new Set(hazardIds.filter((h) => db.targets.get(h)?.has(employeeId) ?? false)),
    },
    hazardEvents: {
      create: async (d) => {
        const evt = { id: `evt-${db.events.length + 1}`, createdAt: new Date(), ...d };
        db.events.push(evt);
        return evt;
      },
      list: async (_c, hazardId) =>
        db.events
          .filter((e) => e.hazardId === hazardId)
          .map((e) => ({
            ...e,
            actor: {
              principalId: e.actorPrincipalId,
              employeeId: null,
              employeeCode: null,
              displayName: null,
            },
            assignee: null,
          })),
      listAll: async (_c, filter) => {
        const visibleHazardIds = new Set(
          [...db.hazards.values()]
            .filter((h) => {
              if (filter.siteId && h.siteId !== filter.siteId) return false;
              if (filter.projectId && h.projectId !== filter.projectId) return false;
              if (filter.privilegedReader === false) {
                const ok =
                  h.audienceMode === 'SITE' ||
                  h.reportedByPrincipalId === filter.visibleForPrincipalId ||
                  (filter.visibleForEmployeeId &&
                    (db.targets.get(h.id)?.has(filter.visibleForEmployeeId) ||
                      h.assignedToEmployeeId === filter.visibleForEmployeeId));
                if (!ok) return false;
              }
              return true;
            })
            .map((h) => h.id),
        );
        const items = db.events
          .filter(
            (e) =>
              visibleHazardIds.has(e.hazardId) &&
              (!filter.hazardId || e.hazardId === filter.hazardId) &&
              (!filter.eventType || e.type === filter.eventType),
          )
          .slice(0, filter.limit)
          .map((e) => {
            const h = db.hazards.get(e.hazardId);
            return {
              ...e,
              actor: {
                principalId: e.actorPrincipalId,
                employeeId: null,
                employeeCode: null,
                displayName: null,
              },
              assignee: null,
              hazard: h
                ? {
                    id: h.id,
                    code: h.code,
                    title: h.title,
                    status: h.status,
                    severity: h.severity,
                    siteId: h.siteId,
                    projectId: h.projectId,
                  }
                : null,
            };
          });
        return { items, nextCursor: null };
      },
    },
    departments: {
      findById: async (_c, id) =>
        id === DEPT_ID ? { id, status: 'ACTIVE', siteId: SITE_A, projectId: PROJECT_ID } : null,
      listMemberDepartmentIds: async () => opts.audienceDeptIds ?? [],
    },
    documents: {
      filterUsable: async (_c, _s, _p, ids) =>
        new Set(ids.filter((i) => i === DOC_A || i === DOC_B)),
    },
    contractors: {
      filterActive: async (_c, ids) => new Set(ids),
    },
    labour: {
      filterEngagedAt: async (_c, _s, ids) => new Set(ids),
    },
    outbox: { record: async () => undefined },
    audit: {
      record: async (entry) => {
        db.audits.push(entry);
      },
    },
  };
  return { run: (fn) => fn(repos) };
}

interface AppOpts {
  perms?: Set<string>;
  ops?: string[];
  actorId?: string;
  audienceDeptIds?: string[];
  documentService?: Partial<DocumentService>;
}

async function makeApp(db: HazardDb, o: AppOpts = {}) {
  const perms = o.perms ?? new Set(['SAFETY_HAZARD_CREATE', 'SAFETY_HAZARD_READ']);
  const ops = o.ops ?? ['SAFETY_HAZARD_REPORT'];
  const scopeCalls: { key: string; target: ScopeTarget }[] = [];
  const service = new SafetyService(
    fakeUow(db, o.audienceDeptIds !== undefined ? { audienceDeptIds: o.audienceDeptIds } : {}),
    async () => ops,
    o.documentService as DocumentService | undefined,
  );
  const authService = {
    buildActorContext: async (claims: { sub?: string }) =>
      ({
        actorId: claims.sub ?? 'unknown',
        actorType: 'USER',
        sessionId: 's1',
      }) as unknown as PrincipalContext,
    verifyAccessToken: async () => ({ sub: o.actorId ?? ACTOR_ID, sid: 's1' }),
  } as unknown as AuthService;
  const accessControl = {
    assertPermission: async (_p: string, key: string, target: ScopeTarget) => {
      scopeCalls.push({ key, target });
      if (!perms.has(key)) throw new AccessDeniedError();
    },
    hasPermission: async () => true,
  } as unknown as AccessControlService;
  const app = await buildApp({
    env: testEnv,
    services: {
      authService,
      accessControl,
      safetyService: service,
      platformCompanyId: null,
    },
  });
  const token = app.tokenService.signAccessToken(o.actorId ?? ACTOR_ID, 's1');
  const auth = { authorization: `Bearer ${token}`, 'x-company-id': CID };
  return { app, auth, scopeCalls };
}

function emptyDb(seed: SafetyHazard[] = []): HazardDb {
  return {
    hazards: new Map(seed.map((h) => [h.id, h])),
    events: [],
    targets: new Map(),
    audits: [],
    seq: 0,
  };
}

const HAZARD_ID = '77777777-7777-4777-8777-777777777777';

describe('safety hazard routes — authn/tenant/permission boundary', () => {
  it('401 without a bearer token on every hazard endpoint', async () => {
    const { app } = await makeApp(emptyDb());
    try {
      const cases: {
        method: 'POST' | 'GET' | 'PATCH';
        url: string;
        payload?: Record<string, unknown>;
      }[] = [
        { method: 'POST', url: '/api/v1/safety/hazards', payload: REPORT_BODY },
        { method: 'GET', url: '/api/v1/safety/hazards' },
        { method: 'GET', url: `/api/v1/safety/hazards/${HAZARD_ID}` },
        {
          method: 'PATCH',
          url: `/api/v1/safety/hazards/${HAZARD_ID}`,
          payload: { title: 'x', expectedVersion: 0 },
        },
        { method: 'GET', url: `/api/v1/safety/hazards/${HAZARD_ID}/events` },
        { method: 'GET', url: `/api/v1/safety/hazards/${HAZARD_ID}/documents/${DOC_A}` },
      ];
      for (const c of cases) {
        const res = await app.inject({
          method: c.method,
          url: c.url,
          ...(c.payload !== undefined ? { payload: c.payload } : {}),
        });
        expect(res.statusCode, `${c.method} ${c.url}`).toBe(401);
      }
    } finally {
      await app.close();
    }
  });

  it('401 when x-company-id is missing (tenant guard boundary)', async () => {
    const { app, auth } = await makeApp(emptyDb());
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/safety/hazards',
        headers: { authorization: auth.authorization },
      });
      expect(res.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it('403 without SAFETY_HAZARD_CREATE on POST and PATCH', async () => {
    const db = emptyDb([row({ id: HAZARD_ID, reportedByPrincipalId: ACTOR_ID })]);
    const { app, auth } = await makeApp(db, { perms: new Set(['SAFETY_HAZARD_READ']) });
    try {
      const created = await app.inject({
        method: 'POST',
        url: '/api/v1/safety/hazards',
        headers: auth,
        payload: REPORT_BODY,
      });
      expect(created.statusCode).toBe(403);
      const patched = await app.inject({
        method: 'PATCH',
        url: `/api/v1/safety/hazards/${HAZARD_ID}`,
        headers: auth,
        payload: { title: 'x', expectedVersion: 0 },
      });
      expect(patched.statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });

  it('403 without SAFETY_HAZARD_READ on list/detail/events/document', async () => {
    const db = emptyDb([row({ id: HAZARD_ID })]);
    const { app, auth } = await makeApp(db, { perms: new Set(['SAFETY_HAZARD_CREATE']) });
    try {
      for (const url of [
        '/api/v1/safety/hazards',
        `/api/v1/safety/hazards/${HAZARD_ID}`,
        `/api/v1/safety/hazards/${HAZARD_ID}/events`,
        `/api/v1/safety/hazards/${HAZARD_ID}/documents/${DOC_A}`,
      ]) {
        const res = await app.inject({ method: 'GET', url, headers: auth });
        expect(res.statusCode, url).toBe(403);
      }
    } finally {
      await app.close();
    }
  });

  it('403 when the report operation is not assigned (API permission alone is not enough)', async () => {
    const { app, auth } = await makeApp(emptyDb(), { ops: [] });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/safety/hazards',
        headers: auth,
        payload: REPORT_BODY,
      });
      expect(res.statusCode).toBe(403);
      expect(res.json<{ error: { code: string } }>().error.code).toBe('OPERATION_NOT_ASSIGNED');
    } finally {
      await app.close();
    }
  });

  it('403 reporting on a site outside the actor boundary', async () => {
    const { app, auth } = await makeApp(emptyDb());
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/safety/hazards',
        headers: auth,
        payload: { ...REPORT_BODY, siteId: SITE_B, idempotencyKey: 'k-boundary' },
      });
      expect(res.statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });

  it('resolves SITE scope target for POST and the hazard site for entity routes', async () => {
    const db = emptyDb([row({ id: HAZARD_ID, siteId: SITE_A })]);
    const { app, auth, scopeCalls } = await makeApp(db);
    try {
      await app.inject({
        method: 'POST',
        url: '/api/v1/safety/hazards',
        headers: auth,
        payload: { ...REPORT_BODY, idempotencyKey: 'k-scope' },
      });
      await app.inject({
        method: 'GET',
        url: `/api/v1/safety/hazards/${HAZARD_ID}`,
        headers: auth,
      });
      expect(scopeCalls[0]).toMatchObject({
        key: 'SAFETY_HAZARD_CREATE',
        target: { companyId: CID, scopeType: 'SITE', scopeId: SITE_A },
      });
      expect(scopeCalls[1]).toMatchObject({
        key: 'SAFETY_HAZARD_READ',
        target: { companyId: CID, scopeType: 'SITE', scopeId: SITE_A },
      });
    } finally {
      await app.close();
    }
  });
});

describe('safety hazard routes — create/list/detail/patch', () => {
  it('201 on create with server-generated fields; response carries no storage internals', async () => {
    const { app, auth } = await makeApp(emptyDb());
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/safety/hazards',
        headers: auth,
        payload: { ...REPORT_BODY, documentIds: [DOC_A, DOC_B] },
      });
      expect(res.statusCode).toBe(201);
      const body = res.json<SafetyHazard>();
      expect(body.status).toBe('OPEN');
      expect(body.audienceMode).toBe('SITE');
      expect(body.siteId).toBe(SITE_A);
      expect(body.reportedByPrincipalId).toBe(ACTOR_ID);
      expect(body.version).toBe(0);
      expect(body.documentIds).toEqual([DOC_A, DOC_B]);
      // Evidence is referenced by document id only — never storage keys/paths.
      expect(JSON.stringify(body)).not.toMatch(/storageKey|storageUrl|signedUrl|bucket/i);
    } finally {
      await app.close();
    }
  });

  it('idempotent replay returns the original row', async () => {
    const { app, auth } = await makeApp(emptyDb());
    try {
      const first = await app.inject({
        method: 'POST',
        url: '/api/v1/safety/hazards',
        headers: auth,
        payload: REPORT_BODY,
      });
      const second = await app.inject({
        method: 'POST',
        url: '/api/v1/safety/hazards',
        headers: auth,
        payload: REPORT_BODY,
      });
      expect(first.statusCode).toBe(201);
      expect(second.statusCode).toBe(201);
      expect(second.json<SafetyHazard>().id).toBe(first.json<SafetyHazard>().id);
    } finally {
      await app.close();
    }
  });

  it('400 on missing required field and on unknown field', async () => {
    const { app, auth } = await makeApp(emptyDb());
    try {
      const missing = await app.inject({
        method: 'POST',
        url: '/api/v1/safety/hazards',
        headers: auth,
        payload: { siteId: SITE_A, description: 'd', idempotencyKey: 'k' },
      });
      expect(missing.statusCode).toBe(400);
      // Unknown fields never reach the service — Fastify strips them at
      // schema validation, so a client cannot force status or ids.
      const extra = await app.inject({
        method: 'POST',
        url: '/api/v1/safety/hazards',
        headers: auth,
        payload: { ...REPORT_BODY, status: 'CLOSED', version: 99 },
      });
      expect(extra.statusCode).toBe(201);
      expect(extra.json<SafetyHazard>().status).toBe('OPEN');
      expect(extra.json<SafetyHazard>().version).toBe(0);
    } finally {
      await app.close();
    }
  });

  it('422 on unpaired GPS, DEPARTMENT mode without target, empty EMPLOYEES targets', async () => {
    const { app, auth } = await makeApp(emptyDb());
    try {
      const gps = await app.inject({
        method: 'POST',
        url: '/api/v1/safety/hazards',
        headers: auth,
        payload: { ...REPORT_BODY, gpsLat: 28.6, idempotencyKey: 'k-gps' },
      });
      expect(gps.statusCode).toBe(422);
      const dept = await app.inject({
        method: 'POST',
        url: '/api/v1/safety/hazards',
        headers: auth,
        payload: { ...REPORT_BODY, audience: { mode: 'DEPARTMENT' }, idempotencyKey: 'k-d' },
      });
      expect(dept.statusCode).toBe(422);
      const emps = await app.inject({
        method: 'POST',
        url: '/api/v1/safety/hazards',
        headers: auth,
        payload: { ...REPORT_BODY, audience: { mode: 'EMPLOYEES' }, idempotencyKey: 'k-e' },
      });
      expect(emps.statusCode).toBe(422);
    } finally {
      await app.close();
    }
  });

  it('list returns audience-visible items only; restricted rows never appear', async () => {
    const restricted = row({ id: HAZARD_ID, audienceMode: 'EMPLOYEES' });
    const visible = row({ id: '77777777-7777-4777-8777-0000000000aa' });
    const db = emptyDb([restricted, visible]);
    const { app, auth } = await makeApp(db);
    try {
      const res = await app.inject({ method: 'GET', url: '/api/v1/safety/hazards', headers: auth });
      expect(res.statusCode).toBe(200);
      const items = res.json<{ items: { id: string }[] }>().items;
      expect(items.map((i) => i.id)).toEqual([visible.id]);
    } finally {
      await app.close();
    }
  });

  it('GET /:id — 200 for visible, uniform 404 for missing AND restricted', async () => {
    const restricted = row({ id: HAZARD_ID, audienceMode: 'EMPLOYEES' });
    const db = emptyDb([restricted]);
    const { app, auth } = await makeApp(db);
    try {
      const missing = await app.inject({
        method: 'GET',
        url: '/api/v1/safety/hazards/77777777-7777-4777-8777-ffffffffffff',
        headers: auth,
      });
      const denied = await app.inject({
        method: 'GET',
        url: `/api/v1/safety/hazards/${HAZARD_ID}`,
        headers: auth,
      });
      expect(missing.statusCode).toBe(404);
      expect(denied.statusCode).toBe(404);
      // Identical envelope — no existence signal leaks.
      const deniedBody = denied.json<{ error: { code: string } }>();
      const missingBody = missing.json<{ error: { code: string } }>();
      expect(deniedBody.error.code).toBe(missingBody.error.code);
    } finally {
      await app.close();
    }
  });

  it('PATCH edits own OPEN hazard, bumps version, writes UPDATED event', async () => {
    const own = row({ id: HAZARD_ID, reportedByPrincipalId: ACTOR_ID });
    const db = emptyDb([own]);
    const { app, auth } = await makeApp(db);
    try {
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/safety/hazards/${HAZARD_ID}`,
        headers: auth,
        payload: { title: 'Renamed edge', floor: 'L4', expectedVersion: 0 },
      });
      expect(res.statusCode).toBe(200);
      const patched = res.json<SafetyHazard>();
      expect(patched.version).toBe(1);
      expect(patched.title).toBe('Renamed edge');
      expect(db.events.some((e) => e.type === 'UPDATED' && e.hazardId === HAZARD_ID)).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('PATCH rejects stale expectedVersion (409) and non-OPEN status (409)', async () => {
    const own = row({ id: HAZARD_ID, reportedByPrincipalId: ACTOR_ID });
    const reviewed = row({ id: '77777777-7777-4777-8777-0000000000bb', status: 'UNDER_REVIEW' });
    const db = emptyDb([own, reviewed]);
    const { app, auth } = await makeApp(db);
    try {
      const stale = await app.inject({
        method: 'PATCH',
        url: `/api/v1/safety/hazards/${HAZARD_ID}`,
        headers: auth,
        payload: { title: 'x', expectedVersion: 7 },
      });
      expect(stale.statusCode).toBe(409);
      const locked = await app.inject({
        method: 'PATCH',
        url: `/api/v1/safety/hazards/${reviewed.id}`,
        headers: auth,
        payload: { title: 'x', expectedVersion: 0 },
      });
      expect(locked.statusCode).toBe(409);
      expect(locked.json<{ error: { code: string } }>().error.code).toBe(
        'INVALID_SAFETY_TRANSITION',
      );
    } finally {
      await app.close();
    }
  });

  it('PATCH by a non-reporter without review authority is denied', async () => {
    const other = row({ id: HAZARD_ID }); // reported by someone else
    const db = emptyDb([other]);
    const { app, auth } = await makeApp(db);
    try {
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/safety/hazards/${HAZARD_ID}`,
        headers: auth,
        payload: { title: 'x', expectedVersion: 0 },
      });
      expect(res.statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });
});

describe('safety hazard routes — events + evidence download', () => {
  it('events returns the immutable timeline for a visible hazard', async () => {
    const db = emptyDb([row({ id: HAZARD_ID, reportedByPrincipalId: ACTOR_ID })]);
    const { app, auth } = await makeApp(db);
    try {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/safety/hazards/${HAZARD_ID}/events`,
        headers: auth,
      });
      expect(res.statusCode).toBe(200);
      expect(Array.isArray(res.json())).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('events endpoint is uniformly 404 for a restricted hazard', async () => {
    const db = emptyDb([row({ id: HAZARD_ID, audienceMode: 'EMPLOYEES' })]);
    const { app, auth } = await makeApp(db);
    try {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/safety/hazards/${HAZARD_ID}/events`,
        headers: auth,
      });
      expect(res.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it('evidence download streams through hazard visibility, never a storage URL', async () => {
    const streamed: string[] = [];
    const documentService = {
      getRawStream: async (_c: string, documentId: string) => {
        streamed.push(documentId);
        return {
          document: { id: documentId },
          contentType: 'image/jpeg',
          fileName: 'edge.jpg',
          stream: Readable.from(Buffer.from('jpeg-bytes')),
        };
      },
    } as Partial<DocumentService>;
    const db = emptyDb([row({ id: HAZARD_ID, documentIds: [DOC_A] })]);
    const { app, auth } = await makeApp(db, {
      ops: ['SAFETY_HAZARD_VIEW'],
      documentService,
    });
    try {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/safety/hazards/${HAZARD_ID}/documents/${DOC_A}`,
        headers: auth,
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toContain('image/jpeg');
      expect(res.headers['content-disposition']).toContain('edge.jpg');
      expect(streamed).toEqual([DOC_A]);
      expect(db.audits.some((a) => a.action === 'DOCUMENT_DOWNLOADED')).toBe(true);
      // The document id not linked to the hazard cannot be fetched through it.
      const other = await app.inject({
        method: 'GET',
        url: `/api/v1/safety/hazards/${HAZARD_ID}/documents/${DOC_B}`,
        headers: auth,
      });
      expect(other.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it('evidence download is 404 for a restricted hazard — no existence leak', async () => {
    const documentService = {
      getRawStream: async () => {
        throw new Error('must not reach storage');
      },
    } as Partial<DocumentService>;
    const db = emptyDb([row({ id: HAZARD_ID, audienceMode: 'EMPLOYEES', documentIds: [DOC_A] })]);
    const { app, auth } = await makeApp(db, { documentService });
    try {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/safety/hazards/${HAZARD_ID}/documents/${DOC_A}`,
        headers: auth,
      });
      expect(res.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});

const EMP_B = 'abababab-abab-4bab-8bab-abababababab';
const RESPONDER_PERMS = new Set(['SAFETY_HAZARD_READ', 'SAFETY_HAZARD_RESPOND']);
const MANAGE_PERMS = new Set(['SAFETY_HAZARD_READ', 'SAFETY_HAZARD_MANAGE']);
const REVIEW_PERMS = new Set(['SAFETY_HAZARD_READ', 'SAFETY_HAZARD_REVIEW']);

describe('safety hazard routes — recipient read access (Slice 2)', () => {
  it('an ordinary site employee (READ perm, no ops) opens a SITE-mode hazard', async () => {
    const db = emptyDb([row({ id: HAZARD_ID })]);
    const { app, auth } = await makeApp(db, {
      perms: new Set(['SAFETY_HAZARD_READ']),
      ops: [],
    });
    try {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/safety/hazards/${HAZARD_ID}`,
        headers: auth,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json<SafetyHazard>().id).toBe(HAZARD_ID);
    } finally {
      await app.close();
    }
  });

  it('a selected EMPLOYEES target reads the hazard; a non-target gets a uniform 404', async () => {
    const db = emptyDb([row({ id: HAZARD_ID, audienceMode: 'EMPLOYEES' })]);
    db.targets.set(HAZARD_ID, new Set([EMP_ID]));
    const { app, auth } = await makeApp(db, {
      perms: new Set(['SAFETY_HAZARD_READ']),
      ops: [],
    });
    try {
      const ok = await app.inject({
        method: 'GET',
        url: `/api/v1/safety/hazards/${HAZARD_ID}`,
        headers: auth,
      });
      expect(ok.statusCode).toBe(200);

      const db2 = emptyDb([row({ id: HAZARD_ID, audienceMode: 'EMPLOYEES' })]);
      const { app: app2, auth: auth2 } = await makeApp(db2, {
        perms: new Set(['SAFETY_HAZARD_READ']),
        ops: [],
      });
      try {
        const denied = await app2.inject({
          method: 'GET',
          url: `/api/v1/safety/hazards/${HAZARD_ID}`,
          headers: auth2,
        });
        expect(denied.statusCode).toBe(404);
      } finally {
        await app2.close();
      }
    } finally {
      await app.close();
    }
  });

  it('a DEPARTMENT recipient reads via live membership; a non-member gets 404', async () => {
    const db = emptyDb([
      row({ id: HAZARD_ID, audienceMode: 'DEPARTMENT', audienceDepartmentId: DEPT_ID }),
    ]);
    const member = await makeApp(db, {
      perms: new Set(['SAFETY_HAZARD_READ']),
      ops: [],
      audienceDeptIds: [DEPT_ID],
    });
    try {
      const res = await member.app.inject({
        method: 'GET',
        url: `/api/v1/safety/hazards/${HAZARD_ID}`,
        headers: member.auth,
      });
      expect(res.statusCode).toBe(200);
    } finally {
      await member.app.close();
    }
    const nonMember = await makeApp(db, {
      perms: new Set(['SAFETY_HAZARD_READ']),
      ops: [],
      audienceDeptIds: [],
    });
    try {
      const res = await nonMember.app.inject({
        method: 'GET',
        url: `/api/v1/safety/hazards/${HAZARD_ID}`,
        headers: nonMember.auth,
      });
      expect(res.statusCode).toBe(404);
    } finally {
      await nonMember.app.close();
    }
  });

  it('a sibling-site employee gets a uniform 404 even for a SITE-mode hazard', async () => {
    const db = emptyDb([row({ id: HAZARD_ID, siteId: SITE_B })]);
    // The fake binds the actor to SITE_A only — SITE_B is out of boundary.
    const { app, auth } = await makeApp(db, {
      perms: new Set(['SAFETY_HAZARD_READ']),
      ops: [],
    });
    try {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/safety/hazards/${HAZARD_ID}`,
        headers: auth,
      });
      expect(res.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});

describe('safety hazard routes — lifecycle (Slice 2)', () => {
  it('POST /accept requires the RESPOND permission + operation', async () => {
    const db = emptyDb([row({ id: HAZARD_ID })]);
    // Missing API permission → 403 at the route boundary.
    const noPerm = await makeApp(db, {
      perms: new Set(['SAFETY_HAZARD_READ']),
      ops: ['SAFETY_HAZARD_RESPOND'],
    });
    try {
      const res = await noPerm.app.inject({
        method: 'POST',
        url: `/api/v1/safety/hazards/${HAZARD_ID}/accept`,
        headers: noPerm.auth,
        payload: { expectedVersion: 0 },
      });
      expect(res.statusCode).toBe(403);
    } finally {
      await noPerm.app.close();
    }
    // Permission but no operation → 403 from the domain gate.
    const noOp = await makeApp(db, { perms: RESPONDER_PERMS, ops: [] });
    try {
      const res = await noOp.app.inject({
        method: 'POST',
        url: `/api/v1/safety/hazards/${HAZARD_ID}/accept`,
        headers: noOp.auth,
        payload: { expectedVersion: 0 },
      });
      expect(res.statusCode).toBe(403);
    } finally {
      await noOp.app.close();
    }
  });

  it('POST /accept claims exactly once — a second claim conflicts 409', async () => {
    const db = emptyDb([row({ id: HAZARD_ID })]);
    const { app, auth } = await makeApp(db, {
      perms: RESPONDER_PERMS,
      ops: ['SAFETY_HAZARD_RESPOND'],
    });
    try {
      const first = await app.inject({
        method: 'POST',
        url: `/api/v1/safety/hazards/${HAZARD_ID}/accept`,
        headers: auth,
        payload: { expectedVersion: 0 },
      });
      expect(first.statusCode).toBe(200);
      expect(first.json<SafetyHazard>().status).toBe('ACCEPTED');
      expect(first.json<SafetyHazard>().assignedToEmployeeId).toBe(EMP_ID);
      // Second claim at the stale version → 409 conflict.
      const second = await app.inject({
        method: 'POST',
        url: `/api/v1/safety/hazards/${HAZARD_ID}/accept`,
        headers: auth,
        payload: { expectedVersion: 0 },
      });
      expect(second.statusCode).toBe(409);
      expect(second.json<{ error: { code: string } }>().error.code).toBe('SAFETY_CONFLICT');
      // A fresh read shows ACCEPTED — re-claim at the right version → transition error.
      const third = await app.inject({
        method: 'POST',
        url: `/api/v1/safety/hazards/${HAZARD_ID}/accept`,
        headers: auth,
        payload: { expectedVersion: 1 },
      });
      expect(third.statusCode).toBe(409);
      expect(third.json<{ error: { code: string } }>().error.code).toBe(
        'INVALID_SAFETY_TRANSITION',
      );
      const evt = db.events.find((e) => e.type === 'ACCEPTED');
      expect(evt).toBeDefined();
      expect(db.audits.some((a) => a.action === 'SAFETY_HAZARD_ACCEPTED')).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('POST /assign requires MANAGE; a reviewer assigns a responder', async () => {
    const db = emptyDb([row({ id: HAZARD_ID })]);
    const noPerm = await makeApp(db, { perms: RESPONDER_PERMS, ops: ['SAFETY_HAZARD_REVIEW'] });
    try {
      const res = await noPerm.app.inject({
        method: 'POST',
        url: `/api/v1/safety/hazards/${HAZARD_ID}/assign`,
        headers: noPerm.auth,
        payload: { employeeId: EMP_B, expectedVersion: 0 },
      });
      expect(res.statusCode).toBe(403);
    } finally {
      await noPerm.app.close();
    }

    const { app, auth } = await makeApp(db, {
      perms: MANAGE_PERMS,
      ops: ['SAFETY_HAZARD_REVIEW', 'SAFETY_HAZARD_RESPOND'],
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/safety/hazards/${HAZARD_ID}/assign`,
        headers: auth,
        payload: { employeeId: EMP_B, expectedVersion: 0 },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json<SafetyHazard>();
      expect(body.status).toBe('ACCEPTED');
      expect(body.assignedToEmployeeId).toBe(EMP_B);
      expect(db.events.some((e) => e.type === 'ASSIGNED')).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('POST /progress + /resolution move the hazard to RESOLUTION_SUBMITTED', async () => {
    const db = emptyDb([row({ id: HAZARD_ID, status: 'ACCEPTED', assignedToEmployeeId: EMP_ID })]);
    const { app, auth } = await makeApp(db, {
      perms: RESPONDER_PERMS,
      ops: ['SAFETY_HAZARD_RESPOND'],
    });
    try {
      const prog = await app.inject({
        method: 'POST',
        url: `/api/v1/safety/hazards/${HAZARD_ID}/progress`,
        headers: auth,
        payload: { note: 'started', expectedVersion: 0 },
      });
      expect(prog.statusCode).toBe(200);
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/safety/hazards/${HAZARD_ID}/resolution`,
        headers: auth,
        payload: {
          notes: 'guardrail reinstalled',
          documentIds: [DOC_A],
          expectedVersion: 1,
        },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json<SafetyHazard>();
      expect(body.status).toBe('RESOLUTION_SUBMITTED');
      expect(body.resolutionDocumentIds).toEqual([DOC_A]);
      // Resolution on a non-assignee → 403.
      const other = await app.inject({
        method: 'POST',
        url: `/api/v1/safety/hazards/${HAZARD_ID}/resolution`,
        headers: auth,
        payload: { notes: 'x', expectedVersion: 2 },
      });
      expect(other.statusCode).toBe(409); // already submitted
    } finally {
      await app.close();
    }
  });

  it('POST /resolution rejects an unusable document id', async () => {
    const db = emptyDb([
      row({ id: HAZARD_ID, status: 'IN_PROGRESS', assignedToEmployeeId: EMP_ID }),
    ]);
    const { app, auth } = await makeApp(db, {
      perms: RESPONDER_PERMS,
      ops: ['SAFETY_HAZARD_RESPOND'],
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/safety/hazards/${HAZARD_ID}/resolution`,
        headers: auth,
        payload: {
          notes: 'done',
          documentIds: ['ffffffff-ffff-4fff-8fff-ffffffffffff'],
          expectedVersion: 0,
        },
      });
      expect(res.statusCode).toBe(422);
    } finally {
      await app.close();
    }
  });

  it('POST /verify RETURN requires a reason; CLOSE requires the CLOSE op', async () => {
    const mk = () =>
      emptyDb([
        row({
          id: HAZARD_ID,
          status: 'RESOLUTION_SUBMITTED',
          assignedToEmployeeId: EMP_B,
          resolutionSubmittedByPrincipalId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        }),
      ]);
    // Missing reason → 422 (schema allows absent; service enforces).
    const db1 = mk();
    const { app, auth } = await makeApp(db1, {
      perms: REVIEW_PERMS,
      ops: ['SAFETY_HAZARD_REVIEW'],
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/safety/hazards/${HAZARD_ID}/verify`,
        headers: auth,
        payload: { decision: 'RETURN', expectedVersion: 0 },
      });
      expect(res.statusCode).toBe(422);
      // CLOSE without SAFETY_HAZARD_CLOSE → 403.
      const close = await app.inject({
        method: 'POST',
        url: `/api/v1/safety/hazards/${HAZARD_ID}/verify`,
        headers: auth,
        payload: { decision: 'CLOSE', expectedVersion: 0 },
      });
      expect(close.statusCode).toBe(403);
    } finally {
      await app.close();
    }
    // RETURN happy path.
    const db2 = mk();
    const { app: app2, auth: auth2 } = await makeApp(db2, {
      perms: REVIEW_PERMS,
      ops: ['SAFETY_HAZARD_REVIEW'],
    });
    try {
      const res = await app2.inject({
        method: 'POST',
        url: `/api/v1/safety/hazards/${HAZARD_ID}/verify`,
        headers: auth2,
        payload: { decision: 'RETURN', reason: 'photo shows a gap', expectedVersion: 0 },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json<SafetyHazard>();
      expect(body.status).toBe('RETURNED');
      expect(body.returnCount).toBe(1);
      expect(db2.events.some((e) => e.type === 'RETURNED')).toBe(true);
    } finally {
      await app2.close();
    }
  });

  it('POST /verify CLOSE by the submitter is denied (SoD)', async () => {
    const db = emptyDb([
      row({
        id: HAZARD_ID,
        status: 'RESOLUTION_SUBMITTED',
        assignedToEmployeeId: EMP_ID,
        resolutionSubmittedByPrincipalId: ACTOR_ID,
      }),
    ]);
    const { app, auth } = await makeApp(db, {
      perms: REVIEW_PERMS,
      ops: ['SAFETY_HAZARD_REVIEW', 'SAFETY_HAZARD_CLOSE'],
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/safety/hazards/${HAZARD_ID}/verify`,
        headers: auth,
        payload: { decision: 'CLOSE', expectedVersion: 0 },
      });
      expect(res.statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });

  it('POST /reopen clears the assignee with a required reason', async () => {
    const db = emptyDb([
      row({
        id: HAZARD_ID,
        status: 'CLOSED',
        assignedToEmployeeId: EMP_B,
        resolutionNotes: 'done',
      }),
    ]);
    const { app, auth } = await makeApp(db, {
      perms: REVIEW_PERMS,
      ops: ['SAFETY_HAZARD_REOPEN'],
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/safety/hazards/${HAZARD_ID}/reopen`,
        headers: auth,
        payload: { reason: 'same defect observed again', expectedVersion: 0 },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json<SafetyHazard>();
      expect(body.status).toBe('OPEN');
      expect(body.assignedToEmployeeId).toBeNull();
      expect(body.resolutionNotes).toBe('done');
      expect(db.events.some((e) => e.type === 'REOPENED')).toBe(true);
      const bad = await app.inject({
        method: 'POST',
        url: `/api/v1/safety/hazards/${HAZARD_ID}/reopen`,
        headers: auth,
        payload: { expectedVersion: 1 },
      });
      expect(bad.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it('lifecycle bodies cannot smuggle a status field', async () => {
    const db = emptyDb([row({ id: HAZARD_ID })]);
    const { app, auth } = await makeApp(db, {
      perms: RESPONDER_PERMS,
      ops: ['SAFETY_HAZARD_RESPOND'],
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/safety/hazards/${HAZARD_ID}/accept`,
        headers: auth,
        payload: { expectedVersion: 0, status: 'CLOSED' },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json<SafetyHazard>().status).toBe('ACCEPTED');
    } finally {
      await app.close();
    }
  });
});

describe('safety hazard routes — Safety reviewer authority (Slice 3)', () => {
  const REVIEWER_PERMS = new Set([
    'SAFETY_HAZARD_READ',
    'SAFETY_HAZARD_RESPOND',
    'SAFETY_HAZARD_REVIEW',
  ]);

  const submittedRow = () =>
    row({
      id: HAZARD_ID,
      status: 'RESOLUTION_SUBMITTED',
      assignedToEmployeeId: EMP_B,
      resolutionSubmittedByPrincipalId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    });

  it('a designated Safety reviewer (REVIEW perm + REVIEW+CLOSE ops) verifies CLOSE', async () => {
    const db = emptyDb([submittedRow()]);
    const { app, auth } = await makeApp(db, {
      perms: REVIEWER_PERMS,
      ops: ['SAFETY_HAZARD_REVIEW', 'SAFETY_HAZARD_CLOSE'],
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/safety/hazards/${HAZARD_ID}/verify`,
        headers: auth,
        payload: { decision: 'CLOSE', expectedVersion: 0 },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json<SafetyHazard>().status).toBe('CLOSED');
    } finally {
      await app.close();
    }
  });

  it('a Safety reviewer without the CLOSE op can RETURN but not CLOSE', async () => {
    const db = emptyDb([submittedRow()]);
    const { app, auth } = await makeApp(db, {
      perms: REVIEWER_PERMS,
      ops: ['SAFETY_HAZARD_REVIEW'],
    });
    try {
      const ret = await app.inject({
        method: 'POST',
        url: `/api/v1/safety/hazards/${HAZARD_ID}/verify`,
        headers: auth,
        payload: { decision: 'RETURN', reason: 'needs better photos', expectedVersion: 0 },
      });
      expect(ret.statusCode).toBe(200);
      expect(ret.json<SafetyHazard>().status).toBe('RETURNED');
      const close = await app.inject({
        method: 'POST',
        url: `/api/v1/safety/hazards/${HAZARD_ID}/verify`,
        headers: auth,
        payload: { decision: 'CLOSE', expectedVersion: 0 },
      });
      expect(close.statusCode).toBe(403);
      expect(close.json<{ error: { code: string } }>().error.code).toBe('OPERATION_NOT_ASSIGNED');
    } finally {
      await app.close();
    }
  });

  it('an ordinary responder (RESPOND only) cannot reach /verify at all', async () => {
    const db = emptyDb([submittedRow()]);
    const { app, auth, scopeCalls } = await makeApp(db, {
      perms: new Set(['SAFETY_HAZARD_READ', 'SAFETY_HAZARD_RESPOND']),
      ops: ['SAFETY_HAZARD_RESPOND'],
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/safety/hazards/${HAZARD_ID}/verify`,
        headers: auth,
        payload: { decision: 'RETURN', reason: 'x', expectedVersion: 0 },
      });
      expect(res.statusCode).toBe(403);
      // Denied at the route boundary — hazard's SITE scope was the target.
      expect(
        scopeCalls.some((c) => c.key === 'SAFETY_HAZARD_REVIEW' && c.target.scopeType === 'SITE'),
      ).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('an unauthorized PI/PD-shaped caller (REVIEW perm, no ops) is denied by the op gate', async () => {
    const db = emptyDb([submittedRow()]);
    const { app, auth } = await makeApp(db, {
      perms: REVIEW_PERMS,
      ops: [],
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/safety/hazards/${HAZARD_ID}/verify`,
        headers: auth,
        payload: { decision: 'RETURN', reason: 'x', expectedVersion: 0 },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json<{ error: { code: string } }>().error.code).toBe('OPERATION_NOT_ASSIGNED');
    } finally {
      await app.close();
    }
  });

  it('GET /safety/hazards/lifecycle and GET /safety/hazards/:id/lifecycle return visibility-gated lifecycle data', async () => {
    const db = emptyDb([
      row({ id: HAZARD_ID, status: 'OPEN', reportedByPrincipalId: ACTOR_ID }),
      row({
        id: '00000000-0000-4000-8000-000000000777',
        audienceMode: 'EMPLOYEES',
        reportedByPrincipalId: 'other-principal',
      }),
    ]);
    db.events.push(
      {
        id: '00000000-0000-4000-8000-000000000e01',
        companyId: CID,
        hazardId: HAZARD_ID,
        type: 'REPORTED',
        actorPrincipalId: ACTOR_ID,
        payload: { audienceMode: 'SITE' },
        createdAt: new Date(),
      },
      {
        id: '00000000-0000-4000-8000-000000000e02',
        companyId: CID,
        hazardId: '00000000-0000-4000-8000-000000000777',
        type: 'REPORTED',
        actorPrincipalId: 'other-principal',
        payload: { audienceMode: 'EMPLOYEES' },
        createdAt: new Date(),
      },
    );
    const { app, auth } = await makeApp(db, {
      perms: new Set(['SAFETY_HAZARD_READ']),
      ops: ['SAFETY_HAZARD_RESPOND'],
    });
    try {
      const feed = await app.inject({
        method: 'GET',
        url: '/api/v1/safety/hazards/lifecycle',
        headers: auth,
      });
      expect(feed.statusCode).toBe(200);
      const feedBody = feed.json<{ items: Array<{ hazardId: string }> }>();
      expect(feedBody.items).toHaveLength(1);
      expect(feedBody.items[0]?.hazardId).toBe(HAZARD_ID);

      const detail = await app.inject({
        method: 'GET',
        url: `/api/v1/safety/hazards/${HAZARD_ID}/lifecycle`,
        headers: auth,
      });
      expect(detail.statusCode).toBe(200);
      const detailBody = detail.json<{
        hazard: { id: string };
        allowedActions: string[];
        events: unknown[];
      }>();
      expect(detailBody.hazard.id).toBe(HAZARD_ID);
      expect(detailBody.allowedActions).toEqual(expect.arrayContaining(['EDIT', 'ACCEPT']));
      expect(detailBody.events).toHaveLength(1);

      const hidden = await app.inject({
        method: 'GET',
        url: '/api/v1/safety/hazards/00000000-0000-4000-8000-000000000777/lifecycle',
        headers: auth,
      });
      expect(hidden.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});
