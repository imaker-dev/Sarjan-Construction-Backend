// onRoute wrapper — transparent GET-response caching.
//
// For every registered route the policy table classifies as cacheable, the
// handler is wrapped:
//   1. preHandler hooks already ran → authentication, session validity,
//      tenant context AND the route's live permission check
//      (requirePermission evaluates role/membership/scope effectiveness
//      against NOW on every request) are enforced BEFORE any cache
//      interaction;
//   2. the caller's visibility/authz/domain generation tokens are read — a
//      hit is only possible while every token equals the value the entry
//      was written under, so any committed authz or data change since then
//      makes the entry unreachable by construction (entries are pinned to
//      the caller's own authz partition, never shared across principals);
//   3. the entry envelope additionally carries `e` = the next scheduled
//      authz boundary (role/membership/op expiry) — hits past it are misses
//      even inside Redis TTL, so scheduled revocation cannot be served;
//   4. HIT → the stored body is returned through the same serializer;
//      MISS → the existing authorized handler runs; its 200 body — captured
//      from either the return value OR reply.send(payload) — is stored
//      under the generation tokens read BEFORE the query started (bumps
//      are post-commit, so those tokens can never precede the data read);
//   5. concurrent misses for the same entry share one fill via an
//      in-process single-flight map (bounded, self-cleaning).
//
// Errors, non-200 statuses, streams, buffers and oversized bodies are never
// stored. Redis failures and the unsafe-delivery gate degrade to the
// authorized path silently. Cache-Control/private semantics are untouched —
// this is a server-side read cache only; debug headers are opt-in and never
// expose keys.

import fp from 'fastify-plugin';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Readable } from 'node:stream';
import { classifyGetRoute } from './policies.js';
import { hasPendingInvalidations } from './invalidation.js';
import type { ResponseCacheService, CachePolicy, CacheKeyContext } from './service.js';
import { GenerationUnavailableError } from './types.js';
import { nextAuthzBoundaryMs } from './authz-boundary.js';

declare module 'fastify' {
  interface FastifyInstance {
    getResponseCache: ResponseCacheService | null;
    getCacheRouteClasses: Map<string, string>;
    cacheInvalidationWorker: import('./invalidation.js').CacheInvalidationWorker;
  }
}

export default fp(
  async function getCachePlugin(
    app: FastifyInstance,
    opts: { cache: ResponseCacheService; debugHeaders: boolean },
  ) {
    const { cache, debugHeaders } = opts;
    const classes = new Map<string, string>();
    app.decorate('getResponseCache', cache);
    app.decorate('getCacheRouteClasses', classes);

    const dbg = (reply: FastifyReply, value: string) => {
      if (debugHeaders) reply.header('x-cache', value);
    };

    app.addHook('onRoute', (routeOptions) => {
      const methods = Array.isArray(routeOptions.method)
        ? routeOptions.method
        : [routeOptions.method];
      const url = routeOptions.url;
      if (!methods.includes('GET')) return;
      const cls = classifyGetRoute(url);
      const label =
        cls === null
          ? 'UNCLASSIFIED'
          : cls.kind === 'excluded'
            ? `excluded:${cls.reason}`
            : `cached:${cls.ns}:${cls.ttlSec}s`;
      classes.set(`GET ${url}`, label);
      if (cls === null || cls.kind === 'excluded') return;

      const policy: CachePolicy = { ns: cls.ns, ttlSec: cls.ttlSec, domains: cls.domains };
      const routePath = url;
      const orig = routeOptions.handler;

      routeOptions.handler = async function (
        this: FastifyInstance,
        request: FastifyRequest,
        reply: FastifyReply,
      ) {
        if (!cache.enabled) {
          dbg(reply, 'BYPASS:disabled');
          return orig.call(this, request, reply);
        }
        const principal = request.principal as { actorId?: string } | null;
        const companyId = request.headers['x-company-id'];
        if (principal?.actorId === undefined || typeof companyId !== 'string' || companyId === '') {
          dbg(reply, 'BYPASS:no-context');
          return orig.call(this, request, reply);
        }
        const actorId = principal.actorId;
        const ctx: CacheKeyContext = {
          companyId,
          principalId: actorId,
          routePath,
          params: (request.params ?? {}) as Record<string, unknown>,
          query: (request.query ?? {}) as Record<string, unknown>,
        };
        const tags = cache.tagsFor(ctx, policy);
        // Committed-state freshness probe (cross-instance): any committed-
        // but-undelivered invalidation intent overlapping this entry's
        // (scope, tags) means a mutation's invalidation hasn't completed —
        // its pre-commit entries may still be reachable on ANY instance, so
        // every instance bypasses until delivery drains. Indexed LIMIT-1;
        // on probe failure we fail closed (the authorized DB read follows
        // and surfaces the same DB error the uncached path would).
        try {
          if (
            await hasPendingInvalidations(this.prisma, companyId, [
              ...tags.scoped,
              ...tags.global,
            ])
          ) {
            dbg(reply, 'BYPASS:pending');
            return orig.call(this, request, reply);
          }
        } catch {
          dbg(reply, 'BYPASS:pending-probe');
          return orig.call(this, request, reply);
        }
        let gens;
        try {
          gens = await cache.readGens(companyId, tags);
        } catch (err) {
          if (!(err instanceof GenerationUnavailableError)) throw err;
          dbg(reply, 'BYPASS:redis');
          return orig.call(this, request, reply);
        }
        const key = cache.entryKey(policy, ctx, gens);
        const hit = await cache.get(key);
        if (hit !== undefined) {
          dbg(reply, 'HIT');
          return hit;
        }
        // Single-flight: if a fill for this entry is running, join it and
        // re-read — the winner's store makes the joiner's read a hit.
        const pending = cache.inflight(key);
        if (pending !== undefined) {
          await pending.catch(() => undefined);
          const joined = await cache.get(key);
          if (joined !== undefined) {
            dbg(reply, 'HIT');
            return joined;
          }
        }
        dbg(reply, 'MISS');
        // Capture the handler's payload whether it returns a value or calls
        // reply.send()/reply.code().send() — many handlers respond via send.
        const sent: { called: boolean; payload: unknown } = {
          called: false,
          payload: undefined,
        };
        const origSend = reply.send.bind(reply);
        reply.send = (payload?: unknown): FastifyReply => {
          sent.called = true;
          sent.payload = payload;
          return origSend(payload);
        };
        const work = (async () => {
          try {
            const body = await orig.call(this, request, reply);
            const storable = sent.called ? sent.payload : body;
            if (
              reply.statusCode === 200 &&
              storable !== undefined &&
              !(storable instanceof Readable) &&
              !Buffer.isBuffer(storable)
            ) {
              // Authz boundary: scheduled role/membership/op expiry caps the
              // entry's effective life so revocation-on-clock never needs TTL.
              const boundary = await nextAuthzBoundaryMs(
                this.prisma,
                companyId,
                actorId,
              ).catch(() => null);
              // Store only under the tokens we read before the query — if a
              // bump landed meanwhile, re-read and skip when they moved
              // (defense in depth; post-commit bumps make this unreachable
              // anyway).
              try {
                const now2 = await cache.readGens(companyId, cache.tagsFor(ctx, policy));
                const freshKey = cache.entryKey(policy, ctx, now2);
                if (freshKey === key) {
                  await cache.set(key, storable, policy, boundary);
                }
              } catch {
                // generation check failed — skip store, never block the response
              }
            }
            return body;
          } finally {
            reply.send = origSend;
          }
        })();
        cache.trackFill(key, work);
        return work;
      };
    });
  },
  { name: 'get-response-cache', dependencies: ['redis', 'config', 'prisma'] },
);
