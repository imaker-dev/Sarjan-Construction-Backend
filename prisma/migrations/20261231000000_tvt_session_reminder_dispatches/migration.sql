-- TVT Slice 2: per-session reminder dispatch ledger. One row per
-- (session, offset) — the unique key is the atomic claim that makes
-- dispatch idempotent across worker retries and concurrent workers.

-- CreateEnum
CREATE TYPE "TvtSessionReminderDispatchStatus" AS ENUM ('SENT', 'SKIPPED_NO_RECIPIENTS');

-- CreateTable
CREATE TABLE "SafetyTvtReminderDispatch" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "sessionId" UUID NOT NULL,
    "offsetMinutes" INTEGER NOT NULL,
    "dueAt" TIMESTAMPTZ NOT NULL,
    "status" "TvtSessionReminderDispatchStatus" NOT NULL,
    "recipientCount" INTEGER NOT NULL DEFAULT 0,
    "dispatchedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SafetyTvtReminderDispatch_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SafetyTvtReminderDispatch_sessionId_offsetMinutes_key" ON "SafetyTvtReminderDispatch"("sessionId", "offsetMinutes");
CREATE INDEX "SafetyTvtReminderDispatch_companyId_sessionId_idx" ON "SafetyTvtReminderDispatch"("companyId", "sessionId");

-- AddForeignKey
ALTER TABLE "SafetyTvtReminderDispatch" ADD CONSTRAINT "SafetyTvtReminderDispatch_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SafetyTvtReminderDispatch" ADD CONSTRAINT "SafetyTvtReminderDispatch_sessionId_companyId_fkey" FOREIGN KEY ("sessionId", "companyId") REFERENCES "SafetyTvtSession"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;
