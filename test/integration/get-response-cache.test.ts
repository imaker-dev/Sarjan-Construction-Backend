/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-explicit-any, @typescript-eslint/no-non-null-assertion -- Test-harness boundary: injected JSON responses flow through one typed-any Res body; every behavioral assertion in this suite proves the exact response shape it reads. Src modules remain fully strict. */
/**
 * GET-response cache — token generation-stamped Redis entries with durable
 * intent-based invalidation. Real PostgreSQL (erp_test) + real Redis
 * (56379), buildApp + real login JWTs.
 *
 * Proves: miss→hit with identical contract, query/cursor/principal/company
 * key isolation, POST-COMMIT mutation invalidation (a GET after a committed
 * write can never see pre-write data), durable intent replay through the
 * delivery table (incl. late-committing transactions), stale-fill safety by
 * construction, authz revocation + scheduled-expiry blocking, Redis outage
 * fail-open + unsafe gating, TTL expiry, rollback semantics, reply.send
 * capture, and complete GET-route classification.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import { passwordService } from '../../src/modules/identity/password.js';
import { TENANT_OWNER_PERMISSIONS } from '../../src/modules/setup/bootstrap.js';
import { TENANT_ROLE_TEMPLATES } from '../../src/modules/setup/role-templates.js';
import { MACHINERY_OPERATION_BUNDLE_CURRENT } from '../../src/modules/setup/machinery-bundle.js';
import { bindInvalidationRuntime } from '../../src/modules/cache/invalidation.js';
import { genKey, GLOBAL_SCOPE } from '../../src/modules/cache/service.js';
import type { CachePolicy } from '../../src/modules/cache/service.js';
import { resolveTestDbUrl } from './test-db-url.js';
import { resolveTestRedisUrl } from './test-redis-url.js';

const PASSWORD = 'CachePass123!';

const url = resolveTestDbUrl(process.env.TEST_DATABASE_URL);
const redisUrl = resolveTestRedisUrl(process.env.TEST_REDIS_URL);
const maybe = url === null || redisUrl === null ? describe.skip : describe;

let pool: pg.Pool;
let prisma: PrismaClient;
let app: FastifyInstance;

const IDS = {
  company: '',
  companyB: '',
  siteA: '',
  deptMachA: '',
  piPrincipal: '',
  staffPrincipal: '',
};

const tokens = { owner: '', pi: '', staff: '', other: '' };

interface Res {
  status: number;
  body: any;
  cache: string | null;
}

async function api(
  token: string,
  method: 'GET' | 'POST' | 'PATCH',
  path: string,
  opts: { body?: unknown; companyId?: string } = {},
): Promise<Res> {
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  headers['x-company-id'] = opts.companyId ?? IDS.company;
  const res = await app.inject({
    method,
    url: `/api/v1${path}`,
    headers,
    ...(opts.body !== undefined ? { payload: opts.body as never } : {}),
  });
  let json: unknown = null;
  try {
    json = res.json();
  } catch {
    json = null;
  }
  const cacheHeader = res.headers['x-cache'];
  return { status: res.statusCode, body: json, cache: typeof cacheHeader === 'string' ? cacheHeader : null };
}

async function login(loginId: string): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { loginId, password: PASSWORD },
  });
  if (res.statusCode !== 200) {
    throw new Error(`login failed for ${loginId}: ${res.statusCode} ${res.body.slice(0, 160)}`);
  }
  return res.json<{ accessToken: string }>().accessToken;
}

async function makePrincipal(loginId: string): Promise<string> {
  const passwordHash = await passwordService.hash(PASSWORD);
  const row = await prisma.principal.create({
    data: { type: 'USER', status: 'ACTIVE', loginId, loginIdType: 'EMAIL', passwordHash },
  });
  return row.id;
}

async function makeRole(companyId: string, key: string): Promise<string> {
  const tpl = TENANT_ROLE_TEMPLATES.find((t) => t.key === key);
  const perms = key === 'COMPANY_OWNER' ? TENANT_OWNER_PERMISSIONS : (tpl?.permissions ?? []);
  const role = await prisma.role.create({
    data: { companyId, key, name: tpl?.name ?? key, isSystem: true },
  });
  for (const p of perms) {
    const perm = await prisma.permission.upsert({
      where: { key: p },
      create: { key: p, description: p },
      update: {},
    });
    await prisma.rolePermission.create({ data: { roleId: role.id, permissionId: perm.id } });
  }
  return role.id;
}

async function assignRole(
  principalId: string,
  roleId: string,
  companyId: string,
  scope: { scopeType: 'COMPANY' | 'PROJECT' | 'SITE'; projectId?: string; siteId?: string },
): Promise<void> {
  await prisma.roleAssignment.create({
    data: {
      principalId,
      roleId,
      companyId,
      scopeType: scope.scopeType,
      projectId: scope.projectId ?? null,
      siteId: scope.siteId ?? null,
      grantedVia: 'ADMIN',
    },
  });
}

async function makeEmployee(companyId: string, principalId: string, code: string): Promise<string> {
  const emp = await prisma.employee.create({
    data: { companyId, principalId, employeeCode: code, displayName: code, status: 'ACTIVE' },
  });
  return emp.id;
}

const noopLog = (): void => undefined;

let seq = 0;
function uniq(prefix: string): string {
  seq += 1;
  return `${prefix}-${seq}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Generation tokens are random values — equality proves "not bumped". */
async function genVal(companyId: string, tag: string): Promise<string | null> {
  return app.redis.get(genKey(companyId, tag));
}

beforeAll(async () => {
  if (url === null || redisUrl === null) return;
  pool = new pg.Pool({ connectionString: url });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  const redisParsed = new URL(redisUrl);
  app = await buildApp({
    env: {
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      PORT: '0',
      LOG_LEVEL: 'silent',
      DATABASE_URL: url,
      REDIS_HOST: '127.0.0.1',
      REDIS_PORT: redisParsed.port,
      JWT_SECRET: 'cache-it-secret-cache-it-secret-cache-it-42',
      NOTIFICATIONS_WORKER: 'off',
      APP_BASE_URL: 'http://localhost:3000',
      CLAIM_URL_ORIGINS: 'http://localhost:3000',
      GET_CACHE_ENABLED: 'true',
      GET_CACHE_DEBUG_HEADERS: 'true',
      // fuel-config (GET /machinery/fuel/settings) carries a 1s TTL so the
      // TTL-expiry test needs one short wait instead of minutes.
      GET_CACHE_TTL_OVERRIDES: '{"fuel-config":1}',
    },
  });
  await app.redis.connect();

  const company = await prisma.company.create({ data: { code: 'CACHE-C', name: 'Cache Co' } });
  IDS.company = company.id;
  const companyB = await prisma.company.create({ data: { code: 'CACHE-X', name: 'Rival Co' } });
  IDS.companyB = companyB.id;
  const ho = await prisma.headOffice.create({
    data: { companyId: company.id, code: 'HO', name: 'HO', isPrimary: true },
  });
  const projectA = await prisma.project.create({
    data: { companyId: company.id, headOfficeId: ho.id, code: 'PA', name: 'Project A', timezone: 'Asia/Kolkata' },
  });
  const siteA = await prisma.site.create({
    data: { companyId: company.id, projectId: projectA.id, code: 'SA', name: 'Site A' },
  });
  IDS.siteA = siteA.id;
  const dept = await prisma.department.create({
    data: {
      companyId: company.id,
      scopeType: 'SITE',
      siteId: siteA.id,
      code: 'MCH-A',
      name: 'MCH-A',
      status: 'ACTIVE',
      category: 'MACHINERY',
    },
  });
  IDS.deptMachA = dept.id;
  await prisma.departmentOperation.createMany({
    data: MACHINERY_OPERATION_BUNDLE_CURRENT.map((operationKey) => ({
      companyId: company.id,
      departmentId: dept.id,
      operationKey,
    })),
  });

  const ownerPid = await makePrincipal('cache-owner@test.local');
  const ownerRole = await makeRole(company.id, 'COMPANY_OWNER');
  await assignRole(ownerPid, ownerRole, company.id, { scopeType: 'COMPANY' });
  await makeEmployee(company.id, ownerPid, 'C-OWNER');
  tokens.owner = await login('cache-owner@test.local');

  const piPid = await makePrincipal('cache-pi@test.local');
  IDS.piPrincipal = piPid;
  const piRole = await makeRole(company.id, 'PROJECT_INCHARGE');
  await assignRole(piPid, piRole, company.id, { scopeType: 'PROJECT', projectId: projectA.id });
  const piEmp = await makeEmployee(company.id, piPid, 'C-PI');
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: piEmp, departmentId: dept.id, isPrimary: true },
  });
  tokens.pi = await login('cache-pi@test.local');

  const staffPid = await makePrincipal('cache-staff@test.local');
  IDS.staffPrincipal = staffPid;
  const staffRole = await makeRole(company.id, 'MACHINERY_STAFF');
  await assignRole(staffPid, staffRole, company.id, { scopeType: 'SITE', siteId: siteA.id });
  const staffEmp = await makeEmployee(company.id, staffPid, 'C-STAFF');
  await prisma.departmentMembership.create({
    data: { companyId: company.id, employeeId: staffEmp, departmentId: dept.id, isPrimary: true },
  });
  tokens.staff = await login('cache-staff@test.local');

  const xPid = await makePrincipal('cache-x@test.local');
  const xRole = await makeRole(companyB.id, 'COMPANY_OWNER');
  await assignRole(xPid, xRole, companyB.id, { scopeType: 'COMPANY' });
  await makeEmployee(companyB.id, xPid, 'C-X-1');
  tokens.other = await login('cache-x@test.local');

  // One storage via the API — also the first real write through the
  // instrumented client.
  const created = await api(tokens.pi, 'POST', '/machinery/fuel/storages', {
    body: {
      siteId: IDS.siteA,
      departmentId: IDS.deptMachA,
      code: uniq('TK'),
      name: 'Cache tank',
      lowStockThresholdLitres: 500,
      idempotencyKey: uniq('idem'),
    },
  });
  expect(created.status).toBe(200);
}, 120_000);

afterAll(async () => {
  await (app as FastifyInstance | undefined)?.close();
  await (pool as pg.Pool | undefined)?.end();
});

maybe('GET response cache', () => {
  it('every registered GET route has a classification', () => {
    const classes = app.getCacheRouteClasses;
    const unclassified = [...classes.entries()].filter(([, v]) => v === 'UNCLASSIFIED');
    expect(unclassified).toEqual([]);
  });

  it('miss then hit with identical body; hit counter grows', async () => {
    const first = await api(tokens.pi, 'GET', '/machinery/fuel/storages');
    expect(first.status).toBe(200);
    const before = app.getResponseCache?.snapshotStats();
    const second = await api(tokens.pi, 'GET', '/machinery/fuel/storages');
    expect(second.status).toBe(200);
    expect(second.cache).toBe('HIT');
    expect(second.body).toEqual(first.body);
    const after = app.getResponseCache?.snapshotStats();
    expect((after?.hits ?? 0) > (before?.hits ?? 0)).toBe(true);
  });

  it('different query params and different principals never collide', async () => {
    const full = await api(tokens.pi, 'GET', '/machinery/fuel/storages?limit=1');
    expect(full.status).toBe(200);
    expect(full.cache).not.toBe('HIT');
    const other = await api(tokens.staff, 'GET', '/machinery/fuel/storages?limit=1');
    expect(other.status).toBe(200);
    // staff is a different principal → a fresh MISS, never the PI's entry.
    expect(other.cache).toBe('MISS');
    const again = await api(tokens.staff, 'GET', '/machinery/fuel/storages?limit=1');
    expect(again.cache).toBe('HIT');
    expect(again.body).toEqual(other.body);
  });

  it('tenant isolation — another company never reads this tenant entry', async () => {
    const res = await api(tokens.other, 'GET', '/machinery/fuel/storages', {
      companyId: IDS.companyB,
    });
    expect(res.status).toBe(200);
    expect(res.cache).toBe('MISS');
    const items = res.body?.storages ?? res.body?.items ?? res.body;
    expect(JSON.stringify(items)).not.toContain('Cache tank');
  });

  it('a committed mutation invalidates the cached projection', async () => {
    const pos = await api(tokens.pi, 'GET', '/machinery/fuel/storages');
    expect(pos.status).toBe(200);
    await api(tokens.pi, 'GET', '/machinery/fuel/storages'); // populate
    const genBefore = await genVal(IDS.company, 'dom:fuel');
    const created = await api(tokens.pi, 'POST', '/machinery/fuel/storages', {
      body: {
        siteId: IDS.siteA,
        departmentId: IDS.deptMachA,
        code: uniq('TK'),
        name: 'Second tank',
        lowStockThresholdLitres: 500,
        idempotencyKey: uniq('idem'),
      },
    });
    expect(created.status).toBe(200);
    const genAfter = await genVal(IDS.company, 'dom:fuel');
    expect(genAfter).not.toBe(genBefore);
    const after = await api(tokens.pi, 'GET', '/machinery/fuel/storages');
    expect(after.cache).toBe('MISS');
    expect(JSON.stringify(after.body)).toContain('Second tank');
    // next read caches the fresh response
    const warm = await api(tokens.pi, 'GET', '/machinery/fuel/storages');
    expect(warm.cache).toBe('HIT');
  });

  it('durable intent replay: an undelivered CacheInvalidation row bumps the generation', async () => {
    const genBefore = await genVal(IDS.company, 'dom:fuel');
    await prisma.cacheInvalidationIntent.create({
      data: {
        scope: IDS.company,
        tags: ['dom:fuel'],
        // backdated past the worker's 3s claim delay — it is the backstop,
        // not the primary delivery path
        createdAt: new Date(Date.now() - 10_000),
      },
    });
    const processed = await app.cacheInvalidationWorker.tickOnce();
    expect(processed).toBeGreaterThan(0);
    const genAfter = await genVal(IDS.company, 'dom:fuel');
    expect(genAfter).not.toBe(genBefore);
    const res = await api(tokens.pi, 'GET', '/machinery/fuel/storages');
    expect(res.cache).toBe('MISS');
  });

  it('rolled-back mutation leaves no durable intent behind', async () => {
    const eventKey = `cache-inv:rollback-${Date.now()}`;
    const genBefore = await genVal(IDS.company, 'dom:fuel');
    const intentsBefore = await prisma.cacheInvalidationIntent.count({
      where: { scope: IDS.company },
    });
    await expect(
      app.prisma.$transaction(async (tx: any) => {
        await tx.outboxEvent.create({
          data: {
            companyId: IDS.company,
            eventType: 'MACHINE_FUEL_TEST',
            aggregateType: 'TEST',
            aggregateId: IDS.company,
            eventKey,
            payload: {},
          },
        });
        throw new Error('forced rollback');
      }),
    ).rejects.toThrow('forced rollback');
    // intents rolled back with the tx, generation untouched, nothing to replay
    expect(await prisma.cacheInvalidationIntent.count({ where: { scope: IDS.company } })).toBe(
      intentsBefore,
    );
    expect(await genVal(IDS.company, 'dom:fuel')).toBe(genBefore);
    const processedBefore = app.cacheInvalidationWorker.processed;
    await app.cacheInvalidationWorker.tickOnce();
    expect(app.cacheInvalidationWorker.processed).toBe(processedBefore);
  });

  it('stale-fill race: an entry written under an old generation is unreachable', async () => {
    const cache = app.getResponseCache;
    expect(cache).not.toBeNull();
    const policy: CachePolicy = { ns: 'fuel', ttlSec: 60, domains: ['fuel'] };
    const ctx = {
      companyId: IDS.company,
      principalId: IDS.piPrincipal,
      routePath: '/api/v1/machinery/fuel/storages',
      params: {},
      query: {},
    };
    const tags = cache!.tagsFor(ctx, policy);
    const gensBefore = await cache!.readGens(IDS.company, tags);
    const oldKey = cache!.entryKey(policy, ctx, gensBefore);
    // GET "started" — the fill reads old data, meanwhile a mutation commits.
    await cache!.bump(IDS.company, ['dom:fuel']);
    // late fill lands under the OLD generation hash
    await cache!.set(oldKey, { stale: true }, policy);
    const gensAfter = await cache!.readGens(IDS.company, tags);
    const newKey = cache!.entryKey(policy, ctx, gensAfter);
    expect(newKey).not.toBe(oldKey);
    // the current key space can never see the stale entry
    expect(await cache!.get(newKey)).toBeUndefined();
  });

  it('authz revocation blocks cached access (generation bump → 403, no HIT)', async () => {
    const warm1 = await api(tokens.staff, 'GET', '/machinery/fuel/storages');
    expect(warm1.status).toBe(200);
    const warm2 = await api(tokens.staff, 'GET', '/machinery/fuel/storages');
    expect(warm2.cache).toBe('HIT');
    // Simulate the authorization mutation's bump (the write hook does this
    // for roleAssignment/membership writes; here we revoke directly).
    await prisma.roleAssignment.updateMany({
      where: { companyId: IDS.company, principalId: IDS.staffPrincipal },
      data: { revokedAt: new Date() },
    });
    await app.getResponseCache!.bump(IDS.company, [
      `vis:${IDS.staffPrincipal}`,
      `authz:${IDS.company}`,
    ]);
    const hitsBefore = app.getResponseCache!.snapshotStats().hits;
    const res = await api(tokens.staff, 'GET', '/machinery/fuel/storages');
    expect(res.status).toBe(403);
    expect(res.cache).not.toBe('HIT');
    expect(app.getResponseCache!.snapshotStats().hits).toBe(hitsBefore);
  });

  it('Redis outage falls back to the authorized DB read, never a 5xx', async () => {
    app.redis.disconnect();
    const res = await api(tokens.pi, 'GET', '/machinery/fuel/storages');
    expect(res.status).toBe(200);
    expect(res.cache).toBe('BYPASS:redis');
    await app.redis.connect();
    const warm = await api(tokens.pi, 'GET', '/machinery/fuel/storages');
    expect(warm.status).toBe(200);
    expect(warm.cache).toBe('MISS');
    const hit = await api(tokens.pi, 'GET', '/machinery/fuel/storages');
    expect(hit.cache).toBe('HIT');
  });

  it('TTL expiry forces a refresh (1s override on fuel-config)', async () => {
    const first = await api(tokens.pi, 'GET', '/machinery/fuel/settings');
    expect(first.status).toBe(200);
    const hit = await api(tokens.pi, 'GET', '/machinery/fuel/settings');
    expect(hit.cache).toBe('HIT');
    await new Promise((r) => setTimeout(r, 1200));
    const expired = await api(tokens.pi, 'GET', '/machinery/fuel/settings');
    expect(expired.status).toBe(200);
    expect(expired.cache).toBe('MISS');
  });

  it('recovery after Redis data loss cannot resurrect stale generations', async () => {
    // Generation reset (e.g. Redis flush loses the counter, entries too):
    // the new key space is unreachable for anything written before — the
    // generation VALUE is inside the entry key, not alongside it.
    const genBefore = await genVal(IDS.company, 'dom:fuel');
    expect(genBefore).not.toBeNull();
    const cache = app.getResponseCache!;
    const policy: CachePolicy = { ns: 'fuel', ttlSec: 60, domains: ['fuel'] };
    const ctx = {
      companyId: IDS.company,
      principalId: IDS.piPrincipal,
      routePath: '/api/v1/x',
      params: {},
      query: {},
    };
    const tags = cache.tagsFor(ctx, policy);
    const gens = await cache.readGens(IDS.company, tags);
    const keyAtGen = cache.entryKey(policy, ctx, gens);
    await cache.set(keyAtGen, { v: 1 }, policy);
    // simulate global wipe: delete the gen counter AND the entry
    await app.redis.del(genKey(IDS.company, 'dom:fuel'), keyAtGen);
    const gensAfter = await cache.readGens(IDS.company, tags);
    const keyAfter = cache.entryKey(policy, ctx, gensAfter);
    // gen counter reset to 0 → new key space; the old entry is gone with it
    expect(await cache.get(keyAfter)).toBeUndefined();
    expect(keyAfter).not.toBe(keyAtGen);
    // restore the counter so later tests keep their baseline
    await app.redis.set(genKey(IDS.company, 'dom:fuel'), String(genBefore));
  });

  it('global generation bump invalidates every entry', async () => {
    const first = await api(tokens.pi, 'GET', '/machinery/fuel/storages');
    expect(first.status).toBe(200);
    await api(tokens.pi, 'GET', '/machinery/fuel/storages');
    await app.getResponseCache!.bump(GLOBAL_SCOPE, ['g:all']);
    const res = await api(tokens.pi, 'GET', '/machinery/fuel/storages');
    expect(res.cache).toBe('MISS');
  });

  // ---- Deterministic hardening cases (A–I) -------------------------------

  it('A: an uncommitted write cannot advance the generation (pre-commit race)', async () => {
    await api(tokens.pi, 'GET', '/machinery/fuel/storages'); // populate
    const genBefore = await genVal(IDS.company, 'dom:fuel');
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const txDone = app.prisma
      .$transaction(async (tx: any) => {
        // The business write is issued; the transaction stays open.
        await tx.outboxEvent.create({
          data: {
            companyId: IDS.company,
            eventType: 'MACHINE_FUEL_RACE',
            aggregateType: 'TEST',
            aggregateId: IDS.company,
            eventKey: `cache-inv:race-${Date.now()}`,
            payload: {},
          },
        });
        await gate;
        return null;
      })
      .catch((e: unknown) => e);
    // While the tx is open: a concurrent GET may hit or miss, but the
    // generation MUST NOT advance — no pre-commit bump may exist.
    const during = await api(tokens.pi, 'GET', '/machinery/fuel/storages');
    expect(during.status).toBe(200);
    expect(await genVal(IDS.company, 'dom:fuel')).toBe(genBefore);
    release();
    await txDone;
    // Post-commit: generation advanced exactly once the commit landed.
    expect(await genVal(IDS.company, 'dom:fuel')).not.toBe(genBefore);
    const after = await api(tokens.pi, 'GET', '/machinery/fuel/storages');
    expect(after.status).toBe(200);
    expect(after.cache).toBe('MISS');
  });

  it('C: a late-committing intent is never skipped by the delivery scan', async () => {
    // TxA writes its intent row first but commits LAST. TxB commits
    // immediately. The old watermark design would process B and permanently
    // skip A; per-event delivery must not.
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const txA = prisma.$transaction(async (tx) => {
      const row = await tx.cacheInvalidationIntent.create({
        data: { scope: IDS.company, tags: ['dom:fuel'] },
      });
      await gate; // hold the commit open — A stays invisible
      return row.id;
    });
    const rowB = await prisma.cacheInvalidationIntent.create({
      data: {
        scope: IDS.company,
        tags: ['dom:leave'],
        createdAt: new Date(Date.now() - 10_000),
      },
    });
    await app.cacheInvalidationWorker.tickOnce();
    expect(
      (await prisma.cacheInvalidationIntent.findUnique({ where: { id: rowB.id } }))!.deliveredAt,
    ).not.toBeNull();
    release();
    const idA = await txA;
    // backdate past the claim delay, then the backstop must still find A —
    // a watermark scan would have skipped it permanently
    await prisma.cacheInvalidationIntent.update({
      where: { id: idA },
      data: { createdAt: new Date(Date.now() - 10_000) },
    });
    await app.cacheInvalidationWorker.tickOnce();
    expect(
      (await prisma.cacheInvalidationIntent.findUnique({ where: { id: idA } }))!.deliveredAt,
    ).not.toBeNull();
  });

  it('D: failed delivery stays pending; reads bypass until the queue drains', async () => {
    const cache = app.getResponseCache!;
    const restore = () => {
      bindInvalidationRuntime({
        bump: (c: string, t: readonly string[]) => cache.bump(c, t),
        markUnsafe: () => {
          cache.markUnsafe();
        },
        markDelivered: async (ids: readonly string[]) => {
          await app.prisma.cacheInvalidationIntent.updateMany({
            where: { id: { in: [...ids] }, deliveredAt: null },
            data: { deliveredAt: new Date() },
          });
        },
      });
    };
    bindInvalidationRuntime({
      bump: async () => false, // injected full failure
      markUnsafe: () => {
        cache.markUnsafe();
      },
      markDelivered: async () => {
        await Promise.resolve(); // intentionally a no-op — failures must NOT mark
      },
    });
    const row = await prisma.cacheInvalidationIntent.create({
      data: {
        scope: IDS.company,
        tags: ['dom:fuel'],
        createdAt: new Date(Date.now() - 10_000),
      },
    });
    try {
      await app.cacheInvalidationWorker.tickOnce();
      const pending = await prisma.cacheInvalidationIntent.findUnique({
        where: { id: row.id },
      });
      expect(pending!.deliveredAt).toBeNull();
      expect(pending!.attempts).toBe(1);
      // While delivery is broken, reads must bypass — never serve entries
      // that may hide a lost invalidation (the committed-but-undelivered
      // intent is itself the cross-instance freshness signal).
      const res = await api(tokens.pi, 'GET', '/machinery/fuel/storages');
      expect(res.status).toBe(200);
      expect(res.cache === 'BYPASS:pending' || res.cache === 'BYPASS:redis').toBe(true);
    } finally {
      restore();
    }
    // Recovery: backdate attempts so the row is due, retry drains it and a
    // clean pass lifts the unsafe gate.
    await prisma.cacheInvalidationIntent.updateMany({
      where: { deliveredAt: null },
      data: { lastAttemptAt: new Date(0) },
    });
    await app.cacheInvalidationWorker.tickOnce();
    expect(
      await prisma.cacheInvalidationIntent.count({ where: { deliveredAt: null } }),
    ).toBe(0);
    expect(cache.isUnsafe).toBe(false);
    const warm = await api(tokens.pi, 'GET', '/machinery/fuel/storages');
    expect(warm.status).toBe(200);
    const hit = await api(tokens.pi, 'GET', '/machinery/fuel/storages');
    expect(hit.cache).toBe('HIT');
  });

  it('F: scheduled role expiry blocks cached access without any mutation', async () => {
    const expPid = await makePrincipal('cache-exp@test.local');
    const expRole =
      (await prisma.role.findFirst({
        where: { companyId: IDS.company, key: 'MACHINERY_STAFF' },
      }))?.id ?? (await makeRole(IDS.company, 'MACHINERY_STAFF'));
    await prisma.roleAssignment.create({
      data: {
        principalId: expPid,
        roleId: expRole,
        companyId: IDS.company,
        scopeType: 'SITE',
        siteId: IDS.siteA,
        grantedVia: 'ADMIN',
        effectiveTo: new Date(Date.now() + 1800),
      },
    });
    const expEmp = await makeEmployee(IDS.company, expPid, 'C-EXP');
    await prisma.departmentMembership.create({
      data: {
        companyId: IDS.company,
        employeeId: expEmp,
        departmentId: IDS.deptMachA,
        isPrimary: true,
      },
    });
    const expToken = await login('cache-exp@test.local');
    await api(expToken, 'GET', '/machinery/fuel/storages');
    const warm = await api(expToken, 'GET', '/machinery/fuel/storages');
    expect(warm.cache).toBe('HIT');
    await new Promise((r) => setTimeout(r, 2200));
    // Clock-driven revocation — no write occurred, yet the grant lapsed:
    // the entry's `e` boundary makes it a miss AND live authz denies it.
    const hitsBefore = app.getResponseCache!.snapshotStats().hits;
    const res = await api(expToken, 'GET', '/machinery/fuel/storages');
    expect(res.status).toBe(403);
    expect(res.cache).not.toBe('HIT');
    expect(app.getResponseCache!.snapshotStats().hits).toBe(hitsBefore);
  });

  it('G: handlers responding via reply.send() populate the cache', async () => {
    // /machinery-operators responds via reply.send(result) — the wrapper
    // must capture that payload, not just the handler's return value.
    // MACHINERY_REQUESTER carries MACHINERY_REQUEST_PORTAL.
    const reqPid = await makePrincipal('cache-req@test.local');
    const reqRole = await makeRole(IDS.company, 'MACHINERY_REQUESTER');
    await assignRole(reqPid, reqRole, IDS.company, {
      scopeType: 'SITE',
      siteId: IDS.siteA,
    });
    const reqEmp = await makeEmployee(IDS.company, reqPid, 'C-REQ');
    await prisma.departmentMembership.create({
      data: {
        companyId: IDS.company,
        employeeId: reqEmp,
        departmentId: IDS.deptMachA,
        isPrimary: true,
      },
    });
    const reqToken = await login('cache-req@test.local');
    const a = await api(reqToken, 'GET', '/machinery-operators');
    expect(a.status).toBe(200);
    const b = await api(reqToken, 'GET', '/machinery-operators');
    expect(b.status).toBe(200);
    expect(b.cache).toBe('HIT');
    expect(b.body).toEqual(a.body);
  });

  it('I: concurrent worker passes are safe; delivery is idempotent', async () => {
    const rows = await Promise.all(
      ['dom:fuel', 'dom:leave', 'dom:safety'].map((tag) =>
        prisma.cacheInvalidationIntent.create({
          data: {
            scope: IDS.company,
            tags: [tag],
            createdAt: new Date(Date.now() - 10_000),
          },
        }),
      ),
    );
    const before = app.cacheInvalidationWorker.processed;
    // Two overlapping passes — the running-guard serializes them; SKIP
    // LOCKED means even truly parallel workers cannot double-hold a row.
    await Promise.all([
      app.cacheInvalidationWorker.tickOnce(),
      app.cacheInvalidationWorker.tickOnce(),
    ]);
    await app.cacheInvalidationWorker.tickOnce();
    const pending = await prisma.cacheInvalidationIntent.count({
      where: { id: { in: rows.map((r) => r.id) }, deliveredAt: null },
    });
    expect(pending).toBe(0);
    expect(app.cacheInvalidationWorker.processed).toBeGreaterThan(before);
    // A repeat pass finds nothing to re-deliver — no starvation, no churn.
    const mid = app.cacheInvalidationWorker.processed;
    await app.cacheInvalidationWorker.tickOnce();
    expect(app.cacheInvalidationWorker.processed).toBe(mid);
  });

  it('A2: a second app instance never serves a pre-commit entry (cross-instance)', async () => {
    const redisParsed = new URL(redisUrl!);
    const app2 = await buildApp({
      env: {
        NODE_ENV: 'test',
        HOST: '127.0.0.1',
        PORT: '0',
        LOG_LEVEL: 'silent',
        DATABASE_URL: url ?? undefined,
        REDIS_HOST: '127.0.0.1',
        REDIS_PORT: redisParsed.port,
        JWT_SECRET: 'cache-it-secret-cache-it-secret-cache-it-42',
        NOTIFICATIONS_WORKER: 'off',
        APP_BASE_URL: 'http://localhost:3000',
        CLAIM_URL_ORIGINS: 'http://localhost:3000',
        GET_CACHE_ENABLED: 'true',
        GET_CACHE_DEBUG_HEADERS: 'true',
      },
    });
    await app2.redis.connect();
    try {
      const api2 = async (path: string) => {
        const res = await app2.inject({
          method: 'GET',
          url: `/api/v1${path}`,
          headers: {
            authorization: `Bearer ${tokens.pi}`,
            'x-company-id': IDS.company,
          },
        });
        const cacheHeader = res.headers['x-cache'];
        return {
          status: res.statusCode,
          body: res.json(),
          cache: typeof cacheHeader === 'string' ? cacheHeader : null,
        };
      };
      // Warm instance B's entry.
      await api2('/machinery/fuel/storages');
      const warm = await api2('/machinery/fuel/storages');
      expect(warm.cache).toBe('HIT');
      // Instance A commits a mutation; its post-commit flush bumps the
      // SHARED generation keys — instance B's next GET cannot hit the old
      // entry.
      const created = await api(tokens.pi, 'POST', '/machinery/fuel/storages', {
        body: {
          siteId: IDS.siteA,
          departmentId: IDS.deptMachA,
          code: uniq('TK'),
          name: 'Cross-instance tank',
          lowStockThresholdLitres: 500,
          idempotencyKey: uniq('idem'),
        },
      });
      expect(created.status).toBe(200);
      const after = await api2('/machinery/fuel/storages');
      expect(after.status).toBe(200);
      expect(after.cache).toBe('MISS');
      expect(JSON.stringify(after.body)).toContain('Cross-instance tank');
    } finally {
      await app2.close();
    }
  });

  it('B/E: crash after commit — pending intent gates reads on another instance until drained', async () => {
    const redisParsed = new URL(redisUrl!);
    const app2 = await buildApp({
      env: {
        NODE_ENV: 'test',
        HOST: '127.0.0.1',
        PORT: '0',
        LOG_LEVEL: 'silent',
        DATABASE_URL: url ?? undefined,
        REDIS_HOST: '127.0.0.1',
        REDIS_PORT: redisParsed.port,
        JWT_SECRET: 'cache-it-secret-cache-it-secret-cache-it-42',
        NOTIFICATIONS_WORKER: 'off',
        APP_BASE_URL: 'http://localhost:3000',
        CLAIM_URL_ORIGINS: 'http://localhost:3000',
        GET_CACHE_ENABLED: 'true',
        GET_CACHE_DEBUG_HEADERS: 'true',
      },
    });
    await app2.redis.connect();
    const cache = app.getResponseCache!;
    const restore = () => {
      bindInvalidationRuntime({
        bump: (c: string, t: readonly string[]) => cache.bump(c, t),
        markUnsafe: () => {
          cache.markUnsafe();
        },
        markDelivered: async (ids: readonly string[]) => {
          await app.prisma.cacheInvalidationIntent.updateMany({
            where: { id: { in: [...ids] }, deliveredAt: null },
            data: { deliveredAt: new Date() },
          });
        },
      });
    };
    try {
      await api(tokens.pi, 'GET', '/machinery/fuel/storages'); // warm A
      // Simulate "process died between commit and flush": the bump throws,
      // so the intent stays committed-but-undelivered.
      bindInvalidationRuntime({
        bump: async () => {
          throw new Error('process lost');
        },
        markUnsafe: () => {
          cache.markUnsafe();
        },
        markDelivered: async () => {
          await Promise.resolve();
        },
      });
      const created = await api(tokens.pi, 'POST', '/machinery/fuel/storages', {
        body: {
          siteId: IDS.siteA,
          departmentId: IDS.deptMachA,
          code: uniq('TK'),
          name: 'Crash-window tank',
          lowStockThresholdLitres: 500,
          idempotencyKey: uniq('idem'),
        },
      });
      // The business write committed (its response is a business success);
      // only the invalidation was lost.
      expect(created.status).toBe(200);
      // Instance B: the overlapping pending intent gates the read — B
      // bypasses instead of serving the entry written pre-commit.
      const res2 = await app2.inject({
        method: 'GET',
        url: '/api/v1/machinery/fuel/storages',
        headers: {
          authorization: `Bearer ${tokens.pi}`,
          'x-company-id': IDS.company,
        },
      });
      expect(res2.statusCode).toBe(200);
      expect(res2.headers['x-cache']).toBe('BYPASS:pending');
      expect(JSON.stringify(res2.json())).toContain('Crash-window tank');
    } finally {
      restore();
      await app2.close();
    }
    // Durable recovery: backdate past the claim delay, worker drains it.
    await prisma.cacheInvalidationIntent.updateMany({
      where: { deliveredAt: null },
      data: { createdAt: new Date(Date.now() - 10_000) },
    });
    await app.cacheInvalidationWorker.tickOnce();
    expect(
      await prisma.cacheInvalidationIntent.count({ where: { deliveredAt: null } }),
    ).toBe(0);
    const after = await api(tokens.pi, 'GET', '/machinery/fuel/storages');
    expect(after.status).toBe(200);
    expect(JSON.stringify(after.body)).toContain('Crash-window tank');
  });

  it('E: batch $transaction commits produce intents; rollback cannot produce a false hit', async () => {
    const genBefore = await genVal(IDS.company, 'dom:fuel');
    await app.prisma.$transaction([
      app.prisma.outboxEvent.create({
        data: {
          companyId: IDS.company,
          eventType: 'MACHINE_FUEL_BATCH',
          aggregateType: 'TEST',
          aggregateId: IDS.company,
          eventKey: `cache-inv:batch-${Date.now()}`,
          payload: {},
        },
      }),
    ]);
    // post-commit flush bumps for the batch write
    expect(await genVal(IDS.company, 'dom:fuel')).not.toBe(genBefore);
    const res = await api(tokens.pi, 'GET', '/machinery/fuel/storages');
    expect(res.status).toBe(200);
    expect(res.cache).toBe('MISS');
    // Rollback: the failing leg aborts the batch; any intent row committed
    // independently (documented batch limitation) causes at most a spurious
    // bump — never a false committed-business result.
    await expect(
      app.prisma.$transaction([
        app.prisma.outboxEvent.create({
          data: {
            companyId: IDS.company,
            eventType: 'MACHINE_FUEL_BATCH2',
            aggregateType: 'TEST',
            aggregateId: IDS.company,
            eventKey: `cache-inv:batch-rb-${Date.now()}`,
            payload: {},
          },
        }),
        app.prisma.outboxEvent.create({
          data: {
            companyId: IDS.company,
            eventType: 'MACHINE_FUEL_BATCH2',
            aggregateType: 'TEST',
            aggregateId: IDS.company,
            eventKey: `cache-inv:batch-rb-${Date.now()}`, // same key → P2002
            payload: {},
          },
        }),
      ]),
    ).rejects.toThrow();
    const committed = await prisma.outboxEvent.findFirst({
      where: { eventKey: { startsWith: 'cache-inv:batch-rb-' } },
    });
    expect(committed).toBeNull();
    // Sweep the spurious intents — they cause only extra invalidation
    // (documented batch limitation), but must not linger as pending rows
    // gating later reads.
    await prisma.cacheInvalidationIntent.deleteMany({ where: { deliveredAt: null } });
  });

  it('H: signalRawWrite covers raw-SQL sites — standalone bumps immediately, in-tx defers to commit', async () => {
    const { signalRawWrite } = await import('../../src/modules/cache/prisma-extension.js');
    // standalone: intent committed first, then immediate bump + delivery
    const genBefore = await genVal(IDS.company, 'dom:fuel');
    await signalRawWrite(app.prisma, IDS.company, ['dom:fuel']);
    expect(await genVal(IDS.company, 'dom:fuel')).not.toBe(genBefore);
    // in-tx: gen must NOT move until the tx commits
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const genBefore2 = await genVal(IDS.company, 'dom:fuel');
    const txDone = app.prisma
      .$transaction(async (tx: any) => {
        await signalRawWrite(tx, IDS.company, ['dom:fuel']);
        await gate;
        return null;
      })
      .catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 30));
    expect(await genVal(IDS.company, 'dom:fuel')).toBe(genBefore2);
    release();
    await txDone;
    expect(await genVal(IDS.company, 'dom:fuel')).not.toBe(genBefore2);
  });

  it('J: reply.send handlers preserve status + content-type on hit', async () => {
    const reqPid = await makePrincipal('cache-req2@test.local');
    const reqRole =
      (await prisma.role.findFirst({
        where: { companyId: IDS.company, key: 'MACHINERY_REQUESTER' },
      }))?.id ?? (await makeRole(IDS.company, 'MACHINERY_REQUESTER'));
    await assignRole(reqPid, reqRole, IDS.company, {
      scopeType: 'SITE',
      siteId: IDS.siteA,
    });
    const reqEmp = await makeEmployee(IDS.company, reqPid, 'C-REQ2');
    await prisma.departmentMembership.create({
      data: {
        companyId: IDS.company,
        employeeId: reqEmp,
        departmentId: IDS.deptMachA,
        isPrimary: true,
      },
    });
    const reqToken = await login('cache-req2@test.local');
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/machinery-operators',
      headers: { authorization: `Bearer ${reqToken}`, 'x-company-id': IDS.company },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('application/json');
    const hit = await app.inject({
      method: 'GET',
      url: '/api/v1/machinery-operators',
      headers: { authorization: `Bearer ${reqToken}`, 'x-company-id': IDS.company },
    });
    expect(hit.statusCode).toBe(200);
    expect(hit.headers['x-cache']).toBe('HIT');
    expect(hit.headers['content-type']).toContain('application/json');
    expect(hit.json()).toEqual(res.json());
  });

  it('K: a delay-0 worker cannot observe an uncommitted in-tx intent', async () => {
    // Correctness is committed-visibility, not the claim delay: run a worker
    // with claimDelaySec=0 — the strictest possible configuration — and park
    // a business transaction open. The intent row exists in the tx but is
    // invisible to the claim query; the business row is equally invisible.
    const { CacheInvalidationWorker } = await import('../../src/modules/cache/invalidation.js');
    const zeroWorker = new CacheInvalidationWorker(app.prisma, app.getResponseCache!, 0, noopLog, 0);
    // Drain leftovers so "nothing claimed" is assertable.
    await zeroWorker.tickOnce();
    const baseProcessed = zeroWorker.processed;
    const code = uniq('KDEPT');
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const txDone = app.prisma
      .$transaction(async (tx: any) => {
        await tx.department.create({
          data: { companyId: IDS.company, scopeType: 'COMPANY', code, name: code },
        });
        await gate; // row + intent inserted but UNCOMMITTED — tx outlives any delay
        return null;
      })
      .catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 60));
    await zeroWorker.tickOnce();
    // Nothing was claimed: the only pending row is invisible pre-commit.
    expect(zeroWorker.processed).toBe(baseProcessed);
    expect(
      await prisma.department.findFirst({ where: { companyId: IDS.company, code } }),
    ).toBeNull();
    release();
    await txDone;
    // Post-commit: business row visible AND the flush delivered the intent
    // (or the backstop does on the next pass — either is correct).
    expect(
      await prisma.department.findFirst({ where: { companyId: IDS.company, code } }),
    ).not.toBeNull();
    await zeroWorker.tickOnce();
    expect(
      await prisma.cacheInvalidationIntent.count({
        where: { scope: IDS.company, deliveredAt: null },
      }),
    ).toBe(0);
  });

  it('L: batch $transaction — success delivers intents; rollback leaves no business state', async () => {
    const code1 = uniq('BD1');
    const code2 = uniq('BD2');
    await app.prisma.$transaction([
      app.prisma.department.create({
        data: { companyId: IDS.company, scopeType: 'COMPANY', code: code1, name: code1 },
      }),
      app.prisma.department.create({
        data: { companyId: IDS.company, scopeType: 'COMPANY', code: code2, name: code2 },
      }),
    ]);
    expect(
      await prisma.department.count({
        where: { companyId: IDS.company, code: { in: [code1, code2] } },
      }),
    ).toBe(2);
    // Flush delivered the batch intents (or the backstop finishes the job).
    await app.cacheInvalidationWorker.tickOnce();
    // Rollback: second op hits an FK violation — nothing may persist.
    const code3 = uniq('BD3');
    await expect(
      app.prisma.$transaction([
        app.prisma.department.create({
          data: { companyId: IDS.company, scopeType: 'COMPANY', code: code3, name: code3 },
        }),
        app.prisma.department.create({
          data: {
            companyId: '00000000-0000-0000-0000-000000000000',
            scopeType: 'COMPANY',
            code: uniq('BDX'),
            name: 'boom',
          },
        }),
      ]),
    ).rejects.toThrow();
    expect(
      await prisma.department.findFirst({ where: { companyId: IDS.company, code: code3 } }),
    ).toBeNull();
    // Spurious intents from the rolled-back batch over-invalidate only —
    // they deliver harmlessly and can never resurrect rolled-back data.
    // Backdate createdAt AND lastAttemptAt so neither the claim delay nor a
    // failed-attempt backoff can defer the backstop's claim now.
    await prisma.cacheInvalidationIntent.updateMany({
      where: { scope: IDS.company, deliveredAt: null },
      data: {
        createdAt: new Date(Date.now() - 10_000),
        lastAttemptAt: new Date(Date.now() - 60_000),
      },
    });
    // The app's interval worker may also race deliveries — tick until drained.
    for (let i = 0; i < 3; i++) {
      await app.cacheInvalidationWorker.tickOnce();
      if (
        (await prisma.cacheInvalidationIntent.count({
          where: { scope: IDS.company, deliveredAt: null },
        })) === 0
      )
        break;
    }
    expect(
      await prisma.cacheInvalidationIntent.count({
        where: { scope: IDS.company, deliveredAt: null },
      }),
    ).toBe(0);
  });

  it('M: document-register writes invalidate cached document lists', async () => {
    const emp = await prisma.employee.findFirst({
      where: { companyId: IDS.company, employeeCode: 'C-OWNER' },
    });
    expect(emp).not.toBeNull();
    const warm1 = await api(tokens.owner, 'GET', `/employees/${emp!.id}/documents`);
    expect(warm1.status).toBe(200);
    const warm2 = await api(tokens.owner, 'GET', `/employees/${emp!.id}/documents`);
    expect(warm2.cache).toBe('HIT');
    // Write the underlying document + the employeeDocument link through the
    // extended client — dom:document must now be part of the route's tag set.
    const doc = await app.prisma.document.create({
      data: {
        companyId: IDS.company,
        storageKey: `perf/${uniq('doc')}`,
        originalFileName: 'evidence.pdf',
        status: 'AVAILABLE',
        scopeType: 'COMPANY',
      },
    });
    await app.prisma.employeeDocument.create({
      data: {
        companyId: IDS.company,
        employeeId: emp!.id,
        documentId: doc.id,
        documentType: 'OTHER',
        title: 'Uploaded evidence',
      },
    });
    const after = await api(tokens.owner, 'GET', `/employees/${emp!.id}/documents`);
    expect(after.status).toBe(200);
    expect(after.cache).toBe('MISS'); // was a stale HIT before the domain fix
  });

  it('N: trigger-derived SiteWallet.balance is invalidated by its originating ledger write', async () => {
    // The trigger wallet_ledger_entry_sync_balance updates SiteWallet INSIDE
    // the originating insert's tx — covered because walletLedgerEntry and
    // siteWallet share the dom:wallet tag family.
    const wallet = await app.prisma.siteWallet.create({
      data: { companyId: IDS.company, siteId: IDS.siteA, currency: 'INR' },
    });
    const piEmp = await prisma.employee.findFirst({
      where: { companyId: IDS.company, employeeCode: 'C-PI' },
    });
    const genBefore = await genVal(IDS.company, 'dom:wallet');
    // CREDIT_FUNDING requires the full request→attempt→transfer chain; the
    // attempt in turn needs a WorkflowInstance.
    const op = await prisma.operation.create({
      data: {
        companyId: IDS.company,
        departmentId: IDS.deptMachA,
        key: uniq('op'),
        name: 'Funding Op',
      },
    });
    const opVer = await prisma.operationVersion.create({
      data: { companyId: IDS.company, operationId: op.id, revision: 1, definition: {} },
    });
    const wf = await prisma.workflow.create({
      data: {
        companyId: IDS.company,
        operationId: op.id,
        operationVersionId: opVer.id,
        key: uniq('wf'),
        name: 'Funding WF',
      },
    });
    const wfVer = await prisma.workflowVersion.create({
      data: { companyId: IDS.company, workflowId: wf.id, revision: 1, definition: {} },
    });
    const inst = await prisma.workflowInstance.create({
      data: {
        companyId: IDS.company,
        operationId: op.id,
        workflowId: wf.id,
        workflowVersionId: wfVer.id,
        operationVersionId: opVer.id,
        state: 'SUBMITTED',
        startedByPrincipalId: IDS.piPrincipal,
      },
    });
    const request = await prisma.walletFundingRequest.create({
      data: {
        companyId: IDS.company,
        walletId: wallet.id,
        siteId: IDS.siteA,
        requestedByPrincipalId: IDS.piPrincipal,
        requestedByEmployeeId: piEmp!.id,
        idempotencyKey: uniq('wfr'),
      },
    });
    const attempt = await prisma.walletFundingAttempt.create({
      data: {
        companyId: IDS.company,
        requestId: request.id,
        attemptNo: 1,
        amount: 1000,
        currency: 'INR',
        purpose: 'Site fuel and petty purchases',
        workflowInstanceId: inst.id,
        submittedByPrincipalId: IDS.piPrincipal,
        idempotencyKey: uniq('wfa'),
      },
    });
    const transfer = await prisma.walletTransfer.create({
      data: {
        companyId: IDS.company,
        requestId: request.id,
        attemptId: attempt.id,
        walletId: wallet.id,
        siteId: IDS.siteA,
        amount: 1000,
        currency: 'INR',
        reference: uniq('UTR'),
        transferredAt: new Date(),
        recordedByPrincipalId: IDS.piPrincipal,
        idempotencyKey: uniq('wft'),
      },
    });
    await app.prisma.walletLedgerEntry.create({
      data: {
        companyId: IDS.company,
        walletId: wallet.id,
        type: 'CREDIT_FUNDING',
        amount: 1000,
        currency: 'INR',
        balanceAfter: 1000,
        fundingRequestId: request.id,
        transferId: transfer.id,
        postedByPrincipalId: IDS.piPrincipal,
        idempotencyKey: uniq('wl'),
      },
    });
    // Trigger ran inside the same transaction: balance synced to the entry's
    // balanceAfter and version incremented.
    const after = await prisma.siteWallet.findUnique({ where: { id: wallet.id } });
    expect(Number(after!.balance)).toBe(1000);
    expect(after!.version).toBe(1);
    // dom:wallet moved — wallet GETs cannot serve the pre-entry balance.
    expect(await genVal(IDS.company, 'dom:wallet')).not.toBe(genBefore);
  });
});
