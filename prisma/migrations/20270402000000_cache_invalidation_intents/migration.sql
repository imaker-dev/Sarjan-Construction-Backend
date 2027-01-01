-- Durable per-event cache-invalidation delivery state.
-- `scope` carries the generation-key scope: normally a company uuid, or the
-- GLOBAL_SCOPE sentinel (__global__) for g:all bumps — hence varchar, not uuid.
CREATE TABLE "CacheInvalidationIntent" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "scope" VARCHAR(80) NOT NULL,
    "tags" TEXT[],
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
    "deliveredAt" TIMESTAMPTZ(6),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastAttemptAt" TIMESTAMPTZ(6),
    "lastError" VARCHAR(500),

    CONSTRAINT "CacheInvalidationIntent_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "CacheInvalidationIntent_deliveredAt_lastAttemptAt_id_idx" ON "CacheInvalidationIntent"("deliveredAt", "lastAttemptAt", "id");
CREATE INDEX "CacheInvalidationIntent_scope_idx" ON "CacheInvalidationIntent"("scope");
