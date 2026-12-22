-- Machine Health Phase A acceptance-hardening: review-content binding,
-- versioned recurrence/effective windows, override baseline fingerprints,
-- eligibility relationship attribution. Additive-only; no existing row is
-- rewritten (NULL content hashes/sources simply carry pre-hardening semantics).

ALTER TABLE "MachineChecklistTemplateVersion"
  ADD COLUMN "weakeningReviewedAt" TIMESTAMPTZ,
  ADD COLUMN "contentHash" VARCHAR(64),
  ADD COLUMN "weakeningReviewedContentHash" VARCHAR(64),
  ADD COLUMN "editedByPrincipalId" UUID,
  ADD COLUMN "recurrenceJson" JSONB,
  ADD COLUMN "effectiveFrom" TIMESTAMPTZ,
  ADD COLUMN "effectiveTo" TIMESTAMPTZ;

ALTER TABLE "MachineChecklistOverride"
  ADD COLUMN "baselineFingerprintJson" JSONB,
  ADD COLUMN "baselineItemJson" JSONB,
  ADD COLUMN "supersedesId" UUID;

ALTER TABLE "EmployeeOperation"
  ADD COLUMN "eligibilitySourceId" UUID;

-- Fingerprinted approved overrides are looked up when baselines change.
CREATE INDEX "MachineChecklistOverride_company_status_target_idx"
  ON "MachineChecklistOverride" ("companyId", "status", "machineId", "siteId");

-- Lifecycle expansion: STALE (baseline drift invalidates approval) and
-- SUPERSEDED (a newer same-target approval replaced this one). The original
-- Phase A CHECK constraint predates the hardening lifecycle.
ALTER TABLE "MachineChecklistOverride"
  DROP CONSTRAINT "MachineChecklistOverride_status_check";
ALTER TABLE "MachineChecklistOverride"
  ADD CONSTRAINT "MachineChecklistOverride_status_check"
  CHECK ("status" IN ('DRAFT','PENDING_REVIEW','APPROVED','REJECTED','WITHDRAWN','STALE','SUPERSEDED'));
