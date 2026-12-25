-- Machine inspection B2-2 - database integrity close-out + scheduling
-- infrastructure. ADDITIVE ONLY: no existing migration is rewritten, no
-- existing row is modified. Establishes tenant-safe composite foreign keys
-- for identifiers B2-1 carried without relationships, durable pause-period
-- truth, structured per-machine exclusion outcomes, the stable fan-out
-- selection snapshot, and scheduler tuning settings.
--
-- Consistency philosophy: where redundant identifiers exist (plan.siteId +
-- plan.projectId + plan.companyId; occurrence.planRevisionId + planId;
-- reminder.taskId + occurrenceId), ONE composite foreign key enforces their
-- mutual consistency - independent FKs that would still allow mismatched
-- records are deliberately NOT used.

-- ==========================================================================
-- 1. Supporting unique indexes for composite FK targets.
--    All are trivially unique because they include the primary key - they
--    exist so foreign keys can reference the exact consistency surface.
-- ==========================================================================

CREATE UNIQUE INDEX "Site_id_projectId_companyId_key"
  ON "Site"("id", "projectId", "companyId");

CREATE UNIQUE INDEX "MachineInspectionPlanRevision_id_planId_companyId_key"
  ON "MachineInspectionPlanRevision"("id", "planId", "companyId");

CREATE UNIQUE INDEX "MachineInspectionOccurrence_id_planId_occurrenceDate_companyId_key"
  ON "MachineInspectionOccurrence"("id", "planId", "occurrenceDate", "companyId");

CREATE UNIQUE INDEX "MachineInspectionTask_id_occurrenceId_companyId_key"
  ON "MachineInspectionTask"("id", "occurrenceId", "companyId");

-- ==========================================================================
-- 2. Plan -> site (+ parent project, + company) - one composite FK.
--    The plan's projectId/companyId can never diverge from its site's own.
-- ==========================================================================

ALTER TABLE "MachineInspectionPlan"
  ADD CONSTRAINT "MachineInspectionPlan_site_fk"
  FOREIGN KEY ("siteId", "projectId", "companyId")
  REFERENCES "Site"("id", "projectId", "companyId") ON DELETE RESTRICT;

-- ==========================================================================
-- 3. Occurrence -> revision belonging to the SAME plan and company.
-- ==========================================================================

ALTER TABLE "MachineInspectionOccurrence"
  ADD CONSTRAINT "MachineInspectionOccurrence_revision_fk"
  FOREIGN KEY ("planRevisionId", "planId", "companyId")
  REFERENCES "MachineInspectionPlanRevision"("id", "planId", "companyId") ON DELETE RESTRICT;

-- ==========================================================================
-- 4. Replacement lineage - the replaced occurrence provably belongs to the
--    SAME plan, the SAME logical cycle date, and the same company.
--    Cross-plan/cross-cycle/cross-company lineage cannot be written.
--    Lineage-number consistency is enforced by CHECK.
-- ==========================================================================

ALTER TABLE "MachineInspectionOccurrence"
  ADD CONSTRAINT "MachineInspectionOccurrence_replaces_fk"
  FOREIGN KEY ("replacesOccurrenceId", "planId", "occurrenceDate", "companyId")
  REFERENCES "MachineInspectionOccurrence"("id", "planId", "occurrenceDate", "companyId") ON DELETE RESTRICT;

ALTER TABLE "MachineInspectionOccurrence"
  ADD CONSTRAINT "MachineInspectionOccurrence_lineage_consistency"
  CHECK (
    ("lineageNo" = 0 AND "replacesOccurrenceId" IS NULL)
    OR ("lineageNo" > 0 AND "replacesOccurrenceId" IS NOT NULL)
  );

-- ==========================================================================
-- 5. Scheduled task -> occurrence (tenant-safe). NULL occurrenceId on manual
--    and initial-receipt tasks remains valid - MATCH SIMPLE never checks
--    rows carrying NULL.
-- ==========================================================================

ALTER TABLE "MachineInspectionTask"
  ADD CONSTRAINT "MachineInspectionTask_occurrence_fk"
  FOREIGN KEY ("occurrenceId", "companyId")
  REFERENCES "MachineInspectionOccurrence"("id", "companyId") ON DELETE RESTRICT;

-- ==========================================================================
-- 6. Reminder -> task AND occurrence with consistent ownership: the single
--    composite FK forces reminder.occurrenceId = task.occurrenceId (and
--    company). A reminder cannot point at one task and a different
--    occurrence, and cannot cross companies. The direct occurrence FK is
--    redundant-but-harmless documentation of ownership; the composite is
--    the enforcement.
-- ==========================================================================

ALTER TABLE "MachineInspectionReminder"
  ADD CONSTRAINT "MachineInspectionReminder_occurrence_fk"
  FOREIGN KEY ("occurrenceId", "companyId")
  REFERENCES "MachineInspectionOccurrence"("id", "companyId") ON DELETE RESTRICT;

ALTER TABLE "MachineInspectionReminder"
  ADD CONSTRAINT "MachineInspectionReminder_task_fk"
  FOREIGN KEY ("taskId", "occurrenceId", "companyId")
  REFERENCES "MachineInspectionTask"("id", "occurrenceId", "companyId") ON DELETE RESTRICT;

-- ==========================================================================
-- 7. Stable fan-out selection snapshot on the occurrence.
-- ==========================================================================

ALTER TABLE "MachineInspectionOccurrence"
  ADD COLUMN "selectedMachineIds" UUID[] NOT NULL DEFAULT '{}';

-- ==========================================================================
-- 8. Scheduler tuning on inspection settings - NULL = documented defaults
--    (24h lookahead, 7-day catch-up window with hard cap 14).
-- ==========================================================================

ALTER TABLE "MachineInspectionSettings"
  ADD COLUMN "schedulerLookaheadHours" INTEGER,
  ADD COLUMN "catchupWindowDays" INTEGER;

ALTER TABLE "MachineInspectionSettings"
  ADD CONSTRAINT "MachineInspectionSettings_catchup_bounds"
  CHECK ("catchupWindowDays" IS NULL OR ("catchupWindowDays" >= 1 AND "catchupWindowDays" <= 14));

ALTER TABLE "MachineInspectionSettings"
  ADD CONSTRAINT "MachineInspectionSettings_lookahead_bounds"
  CHECK ("schedulerLookaheadHours" IS NULL OR ("schedulerLookaheadHours" >= 1 AND "schedulerLookaheadHours" <= 168));

-- ==========================================================================
-- 9. Durable pause/effective-period truth. At most one OPEN period per plan
--    (partial unique index). The plan's current status never reconstructs
--    history - these rows can.
-- ==========================================================================

CREATE TABLE "MachineInspectionPlanPausePeriod" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "companyId" UUID NOT NULL,
  "planId" UUID NOT NULL,
  "startedAt" TIMESTAMPTZ NOT NULL,
  "endedAt" TIMESTAMPTZ,
  "createdByPrincipalId" UUID,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "MachineInspectionPlanPausePeriod_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MachineInspectionPlanPausePeriod_company_fk"
    FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT,
  CONSTRAINT "MachineInspectionPlanPausePeriod_plan_fk"
    FOREIGN KEY ("planId", "companyId")
    REFERENCES "MachineInspectionPlan"("id", "companyId") ON DELETE RESTRICT,
  CONSTRAINT "MachineInspectionPlanPausePeriod_bounds"
    CHECK ("endedAt" IS NULL OR "endedAt" > "startedAt")
);

CREATE UNIQUE INDEX "MachineInspectionPlanPausePeriod_id_companyId_key"
  ON "MachineInspectionPlanPausePeriod"("id", "companyId");
CREATE INDEX "MachineInspectionPlanPausePeriod_companyId_planId_startedAt_idx"
  ON "MachineInspectionPlanPausePeriod"("companyId", "planId", "startedAt");
-- At most one open pause period per plan.
CREATE UNIQUE INDEX "MachineInspectionPlanPausePeriod_one_open_per_plan"
  ON "MachineInspectionPlanPausePeriod"("planId") WHERE "endedAt" IS NULL;

-- ==========================================================================
-- 10. Structured per-machine exclusion truth.
-- ==========================================================================

CREATE TABLE "MachineInspectionOccurrenceExclusion" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "companyId" UUID NOT NULL,
  "occurrenceId" UUID NOT NULL,
  "machineId" UUID NOT NULL,
  "reason" VARCHAR(40) NOT NULL,
  "detail" VARCHAR(500),
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "MachineInspectionOccurrenceExclusion_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MachineInspectionOccurrenceExclusion_company_fk"
    FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT,
  CONSTRAINT "MachineInspectionOccurrenceExclusion_occurrence_fk"
    FOREIGN KEY ("occurrenceId", "companyId")
    REFERENCES "MachineInspectionOccurrence"("id", "companyId") ON DELETE RESTRICT,
  CONSTRAINT "MachineInspectionOccurrenceExclusion_machine_fk"
    FOREIGN KEY ("machineId", "companyId")
    REFERENCES "Machine"("id", "companyId") ON DELETE RESTRICT,
  CONSTRAINT "MachineInspectionOccurrenceExclusion_reason_vocab"
    CHECK ("reason" IN ('NOT_REGISTERED','TRANSFERRED_OUT','IN_GARAGE','SAFETY_HOLD','OPEN_TASK_EXISTS'))
);

CREATE UNIQUE INDEX "MachineInspectionOccurrenceExclusion_occurrenceId_machineId_key"
  ON "MachineInspectionOccurrenceExclusion"("occurrenceId", "machineId");
CREATE UNIQUE INDEX "MachineInspectionOccurrenceExclusion_id_companyId_key"
  ON "MachineInspectionOccurrenceExclusion"("id", "companyId");
CREATE INDEX "MachineInspectionOccurrenceExclusion_companyId_occurrenceId_idx"
  ON "MachineInspectionOccurrenceExclusion"("companyId", "occurrenceId");
