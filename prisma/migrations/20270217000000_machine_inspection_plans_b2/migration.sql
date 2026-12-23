-- Machine inspection plans (B2-1) — recurring inspection arrangements with
-- immutable revision history, logical-cycle occurrence lineage, and durable
-- reminder rows. B2-1 ships configuration + preview only; the materialization
-- worker arrives in B2-2. Additive-only migration: no existing row rewrites.

CREATE TYPE "MachineInspectionPlanStatus" AS ENUM ('DRAFT','ACTIVE','PAUSED','RETIRED');
CREATE TYPE "MachineInspectionOccurrenceStatus" AS ENUM ('PENDING','MATERIALIZED','SUPERSEDED','CANCELLED','MISSED');

CREATE TABLE "MachineInspectionPlan" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "companyId" UUID NOT NULL,
  "name" VARCHAR(200) NOT NULL,
  "purpose" VARCHAR(40) NOT NULL,
  "siteId" UUID NOT NULL,
  "projectId" UUID NOT NULL,
  "status" "MachineInspectionPlanStatus" NOT NULL DEFAULT 'DRAFT',
  "currentRevision" INTEGER NOT NULL DEFAULT 0,
  "materializedThroughDate" VARCHAR(10),
  "nextMaterializeAt" TIMESTAMPTZ,
  "idempotencyKey" VARCHAR(80) NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 0,
  "createdByPrincipalId" UUID,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "MachineInspectionPlan_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MachineInspectionPlan_company_fk"
    FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT
);

CREATE UNIQUE INDEX "MachineInspectionPlan_companyId_idempotencyKey_key"
  ON "MachineInspectionPlan"("companyId", "idempotencyKey");
CREATE UNIQUE INDEX "MachineInspectionPlan_id_companyId_key"
  ON "MachineInspectionPlan"("id", "companyId");
CREATE INDEX "MachineInspectionPlan_companyId_siteId_status_idx"
  ON "MachineInspectionPlan"("companyId", "siteId", "status");
CREATE INDEX "MachineInspectionPlan_companyId_status_nextMaterializeAt_idx"
  ON "MachineInspectionPlan"("companyId", "status", "nextMaterializeAt");

CREATE TABLE "MachineInspectionPlanRevision" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "companyId" UUID NOT NULL,
  "planId" UUID NOT NULL,
  "revision" INTEGER NOT NULL,
  "snapshotJson" JSONB NOT NULL,
  "effectiveFrom" TIMESTAMPTZ NOT NULL,
  "changeReason" VARCHAR(1000),
  "createdByPrincipalId" UUID,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "MachineInspectionPlanRevision_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MachineInspectionPlanRevision_company_fk"
    FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT,
  CONSTRAINT "MachineInspectionPlanRevision_plan_fk"
    FOREIGN KEY ("planId", "companyId") REFERENCES "MachineInspectionPlan"("id", "companyId") ON DELETE RESTRICT
);

CREATE UNIQUE INDEX "MachineInspectionPlanRevision_planId_revision_key"
  ON "MachineInspectionPlanRevision"("planId", "revision");
CREATE UNIQUE INDEX "MachineInspectionPlanRevision_id_companyId_key"
  ON "MachineInspectionPlanRevision"("id", "companyId");
CREATE INDEX "MachineInspectionPlanRevision_companyId_planId_idx"
  ON "MachineInspectionPlanRevision"("companyId", "planId");

CREATE TABLE "MachineInspectionOccurrence" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "companyId" UUID NOT NULL,
  "planId" UUID NOT NULL,
  "planRevisionId" UUID NOT NULL,
  "occurrenceDate" VARCHAR(10) NOT NULL,
  "lineageNo" INTEGER NOT NULL DEFAULT 0,
  "replacesOccurrenceId" UUID,
  "timezone" VARCHAR(60) NOT NULL,
  "dueAtUtc" TIMESTAMPTZ NOT NULL,
  "deadlineAtUtc" TIMESTAMPTZ NOT NULL,
  "dstAdjustment" VARCHAR(20),
  "machineCount" INTEGER NOT NULL DEFAULT 0,
  "status" "MachineInspectionOccurrenceStatus" NOT NULL DEFAULT 'PENDING',
  "skipSummaryJson" JSONB,
  "unsupportedRequirementSummaryJson" JSONB,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "MachineInspectionOccurrence_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MachineInspectionOccurrence_company_fk"
    FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT,
  CONSTRAINT "MachineInspectionOccurrence_plan_fk"
    FOREIGN KEY ("planId", "companyId") REFERENCES "MachineInspectionPlan"("id", "companyId") ON DELETE RESTRICT
);

CREATE UNIQUE INDEX "MachineInspectionOccurrence_planId_occurrenceDate_lineageNo_key"
  ON "MachineInspectionOccurrence"("planId", "occurrenceDate", "lineageNo");
CREATE UNIQUE INDEX "MachineInspectionOccurrence_id_companyId_key"
  ON "MachineInspectionOccurrence"("id", "companyId");
CREATE INDEX "MachineInspectionOccurrence_companyId_planId_createdAt_idx"
  ON "MachineInspectionOccurrence"("companyId", "planId", "createdAt");

-- THE logical-cycle invariant: at most one live (PENDING/MATERIALIZED) row per
-- (planId, occurrenceDate). Replacement is a transactional supersede-and-insert
-- with lineageNo+1; retries collide harmlessly on (planId, occurrenceDate, 0).
CREATE UNIQUE INDEX "MachineInspectionOccurrence_one_live_per_cycle"
  ON "MachineInspectionOccurrence"("planId", "occurrenceDate")
  WHERE "status" IN ('PENDING', 'MATERIALIZED');

CREATE TABLE "MachineInspectionReminder" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "companyId" UUID NOT NULL,
  "taskId" UUID NOT NULL,
  "occurrenceId" UUID NOT NULL,
  "kind" VARCHAR(20) NOT NULL,
  "scheduledForUtc" TIMESTAMPTZ NOT NULL,
  "sequence" INTEGER NOT NULL DEFAULT 0,
  "status" VARCHAR(20) NOT NULL DEFAULT 'PENDING',
  "recipientRuleSnapshotJson" JSONB,
  "eventKey" VARCHAR(160) NOT NULL,
  "sentAt" TIMESTAMPTZ,
  "claimedAt" TIMESTAMPTZ,
  "version" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "MachineInspectionReminder_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MachineInspectionReminder_company_fk"
    FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT
);

CREATE UNIQUE INDEX "MachineInspectionReminder_companyId_eventKey_key"
  ON "MachineInspectionReminder"("companyId", "eventKey");
CREATE UNIQUE INDEX "MachineInspectionReminder_id_companyId_key"
  ON "MachineInspectionReminder"("id", "companyId");
CREATE INDEX "MachineInspectionReminder_status_scheduledForUtc_idx"
  ON "MachineInspectionReminder"("status", "scheduledForUtc");
CREATE INDEX "MachineInspectionReminder_companyId_taskId_status_idx"
  ON "MachineInspectionReminder"("companyId", "taskId", "status");

-- Task linkage: one task per machine per occurrence (NULLs never collide —
-- every manual/initial-receipt task carries NULL occurrenceId).
ALTER TABLE "MachineInspectionTask" ADD COLUMN "occurrenceId" UUID;
CREATE UNIQUE INDEX "MachineInspectionTask_occurrenceId_machineId_key"
  ON "MachineInspectionTask"("occurrenceId", "machineId");

-- SCHEDULED origin for plan-generated tasks (created only by the B2-2 worker).
ALTER TYPE "MachineInspectionTaskOrigin" ADD VALUE 'SCHEDULED';
