-- F4 acceptance hardening — durable fuel-consumption recompute jobs and
-- reconciliation-case retry leases / adjustment non-reuse.

CREATE TABLE "MachineFuelRecomputeJob" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "machineId" UUID NOT NULL,
    "evidenceAt" TIMESTAMPTZ(6) NOT NULL,
    "dedupeKey" VARCHAR(220) NOT NULL,
    "status" VARCHAR(20) NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "leaseUntil" TIMESTAMPTZ(6),
    "nextAttemptAt" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
    "lastError" TEXT,
    "processedAt" TIMESTAMPTZ(6),
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "MachineFuelRecomputeJob_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "MachineFuelRecomputeJob"
    ADD CONSTRAINT "MachineFuelRecomputeJob_company_fkey"
    FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE UNIQUE INDEX "MachineFuelRecomputeJob_company_dedupe_key"
    ON "MachineFuelRecomputeJob"("companyId", "dedupeKey");
CREATE INDEX "MachineFuelRecomputeJob_machine_status"
    ON "MachineFuelRecomputeJob"("companyId", "machineId", "status");
CREATE INDEX "MachineFuelRecomputeJob_status_nextAttempt_id"
    ON "MachineFuelRecomputeJob"("status", "nextAttemptAt", "id");
CREATE INDEX "MachineFuelRecomputeJob_status_leaseUntil"
    ON "MachineFuelRecomputeJob"("status", "leaseUntil");

-- Reconciliation retry lease: an in-flight retry holds the case in RETRYING
-- until it completes, fails, or its lease expires (crash recovery).
ALTER TABLE "MachineFuelReconciliationCase" ADD COLUMN "retryInFlightOrdinal" INTEGER;
ALTER TABLE "MachineFuelReconciliationCase" ADD COLUMN "retryLeaseUntil" TIMESTAMPTZ(6);
ALTER TABLE "MachineFuelReconciliationCase" DROP CONSTRAINT "MachineFuelReconciliationCase_status_check";
ALTER TABLE "MachineFuelReconciliationCase"
    ADD CONSTRAINT "MachineFuelReconciliationCase_status_check"
    CHECK ("status" IN ('OPEN','RETRYING','RESOLVED'));
CREATE INDEX "MachineFuelReconciliationCase_status_leaseUntil"
    ON "MachineFuelReconciliationCase"("status", "retryLeaseUntil");

-- One approved adjustment can reconcile exactly one physical event — never
-- reused to close multiple unresolved dispensing facts.
CREATE UNIQUE INDEX "MachineFuelReconciliationCase_linkedAdjustment_key"
    ON "MachineFuelReconciliationCase"("companyId", "linkedAdjustmentId")
    WHERE "linkedAdjustmentId" IS NOT NULL;
