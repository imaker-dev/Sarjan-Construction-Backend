-- Machine Work Evidence M6 — operator management, before-work evidence,
-- completion reports, requester review, closure separation, adjustments.
-- FORWARD ONLY, additive + new tables; no rows deleted or rewritten.
-- Applied ONLY to approved disposable test infrastructure.

-- ==========================================================================
-- 1. MachineAllocation — closure track decoupled from physical custody.
--    Legacy rows keep workReportRequired=false / completionReviewStatus=NONE
--    -> M4 release semantics unchanged (backward compatibility).
-- ==========================================================================

ALTER TABLE "MachineAllocation"
  ADD COLUMN "workReportRequired"       BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "completionReviewStatus"   VARCHAR(20) NOT NULL DEFAULT 'NONE',
  ADD COLUMN "workAcceptedAt"           TIMESTAMPTZ,
  ADD COLUMN "workAcceptedByPrincipalId" UUID,
  ADD COLUMN "evidencePolicyPinnedJson" JSONB;

ALTER TABLE "MachineAllocation"
  ADD CONSTRAINT "MachineAllocation_completionReviewStatus_check"
    CHECK ("completionReviewStatus" IN ('NONE','PENDING_REVIEW','ACCEPTED','RETURNED','DISPUTED'));

-- Rebooking block probe: review-pending closure rows are found under the
-- machine lock at acceptance/handover time — this index keeps it cheap.
CREATE INDEX "MachineAllocation_company_machine_review_pending_idx"
  ON "MachineAllocation"("companyId", "machineId")
  WHERE "workReportRequired" = true
    AND "completionReviewStatus" IN ('PENDING_REVIEW','RETURNED','DISPUTED');

-- ==========================================================================
-- 2. MachineBookingSettings — M6 rollout flags.
-- ==========================================================================

ALTER TABLE "MachineBookingSettings"
  ADD COLUMN "workEvidenceRequired"       BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "workEvidencePolicyJson"     JSONB,
  ADD COLUMN "workEvidenceEnabledAt"      TIMESTAMPTZ,
  ADD COLUMN "reviewOverdueReminderHours" INTEGER NOT NULL DEFAULT 24;

-- ==========================================================================
-- 3. Operator profile — narrowly scoped extension of the EXISTING Employee.
-- ==========================================================================

CREATE TABLE "MachineOperatorProfile" (
  "id"                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "companyId"              UUID NOT NULL,
  "employeeId"             UUID NOT NULL,
  "dateOfBirth"            DATE,
  "currentAddress"         VARCHAR(500),
  "permanentAddress"       VARCHAR(500),
  "profilePhotoDocumentId" UUID,
  "experienceStartDate"    DATE,
  "eligibility"            VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
  "eligibilityReason"      VARCHAR(500),
  "notes"                  VARCHAR(1000),
  "version"                INTEGER NOT NULL DEFAULT 0,
  "createdAt"              TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt"              TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "MachineOperatorProfile_companyId_fkey"
    FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT,
  CONSTRAINT "MachineOperatorProfile_employeeId_companyId_fkey"
    FOREIGN KEY ("employeeId", "companyId")
    REFERENCES "Employee"("id", "companyId") ON DELETE RESTRICT,
  CONSTRAINT "MachineOperatorProfile_eligibility_check"
    CHECK ("eligibility" IN ('ACTIVE','INACTIVE'))
);

CREATE UNIQUE INDEX "MachineOperatorProfile_employeeId_companyId_key"
  ON "MachineOperatorProfile"("employeeId", "companyId");
CREATE UNIQUE INDEX "MachineOperatorProfile_id_companyId_key"
  ON "MachineOperatorProfile"("id", "companyId");
CREATE INDEX "MachineOperatorProfile_companyId_eligibility_idx"
  ON "MachineOperatorProfile"("companyId", "eligibility");

-- ==========================================================================
-- 4. Per-site operator suspension — never global.
-- ==========================================================================

CREATE TABLE "MachineOperatorSiteSuspension" (
  "id"                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "companyId"              UUID NOT NULL,
  "employeeId"             UUID NOT NULL,
  "siteId"                 UUID NOT NULL,
  "status"                 VARCHAR(20) NOT NULL DEFAULT 'OPEN',
  "reason"                 VARCHAR(500) NOT NULL,
  "suspendedByPrincipalId" UUID NOT NULL,
  "suspendedAt"            TIMESTAMPTZ NOT NULL,
  "liftedByPrincipalId"    UUID,
  "liftedAt"               TIMESTAMPTZ,
  "liftReason"             VARCHAR(500),
  "createdAt"              TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "MachineOperatorSiteSuspension_companyId_fkey"
    FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT,
  CONSTRAINT "MachineOperatorSiteSuspension_status_check"
    CHECK ("status" IN ('OPEN','LIFTED'))
);

CREATE UNIQUE INDEX "MachineOperatorSiteSuspension_id_companyId_key"
  ON "MachineOperatorSiteSuspension"("id", "companyId");
CREATE INDEX "MachineOperatorSiteSuspension_lookup_idx"
  ON "MachineOperatorSiteSuspension"("companyId", "employeeId", "siteId", "status");
-- At most one OPEN suspension per operator per site.
CREATE UNIQUE INDEX "machine_operator_one_open_site_suspension"
  ON "MachineOperatorSiteSuspension"("companyId", "employeeId", "siteId")
  WHERE "status" = 'OPEN';

-- ==========================================================================
-- 5. Work-evidence reports + immutable revisions.
-- ==========================================================================

CREATE TABLE "MachineAllocationWorkReport" (
  "id"                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "companyId"             UUID NOT NULL,
  "allocationId"          UUID NOT NULL,
  "machineId"             UUID NOT NULL,
  "kind"                  VARCHAR(20) NOT NULL,
  "status"                VARCHAR(20) NOT NULL DEFAULT 'DRAFT',
  "draftJson"             JSONB,
  "currentRevision"       INTEGER NOT NULL DEFAULT 0,
  "pinnedPolicyJson"      JSONB,
  "submittedByEmployeeId" UUID,
  "createdByPrincipalId"  UUID NOT NULL,
  "version"               INTEGER NOT NULL DEFAULT 0,
  "createdAt"             TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt"             TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "MachineAllocationWorkReport_companyId_fkey"
    FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT,
  CONSTRAINT "MachineAllocationWorkReport_allocationId_companyId_fkey"
    FOREIGN KEY ("allocationId", "companyId")
    REFERENCES "MachineAllocation"("id", "companyId") ON DELETE CASCADE,
  CONSTRAINT "MachineAllocationWorkReport_kind_check"
    CHECK ("kind" IN ('PRE_WORK','COMPLETION')),
  CONSTRAINT "MachineAllocationWorkReport_status_check"
    CHECK ("status" IN ('DRAFT','SUBMITTED'))
);

CREATE UNIQUE INDEX "MachineAllocationWorkReport_company_allocation_kind_key"
  ON "MachineAllocationWorkReport"("companyId", "allocationId", "kind");
CREATE UNIQUE INDEX "MachineAllocationWorkReport_id_companyId_key"
  ON "MachineAllocationWorkReport"("id", "companyId");
CREATE INDEX "MachineAllocationWorkReport_machine_idx"
  ON "MachineAllocationWorkReport"("companyId", "machineId", "kind");

CREATE TABLE "MachineAllocationWorkReportRevision" (
  "id"                          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "companyId"                   UUID NOT NULL,
  "reportId"                    UUID NOT NULL,
  "revision"                    INTEGER NOT NULL,
  "observedAt"                  TIMESTAMPTZ,
  "serverRecordedAt"            TIMESTAMPTZ NOT NULL,
  "submittedByEmployeeId"       UUID NOT NULL,
  "submittedByPrincipalId"      UUID NOT NULL,
  "contributorEmployeeIds"      UUID[] NOT NULL DEFAULT '{}',
  "workLocationText"            VARCHAR(500),
  "gpsLat"                      DECIMAL(9,6),
  "gpsLng"                      DECIMAL(9,6),
  "sitePhotosJson"              JSONB NOT NULL DEFAULT '[]',
  "conditionPhotosJson"         JSONB NOT NULL DEFAULT '[]',
  "hourMeterReading"            DECIMAL(12,2),
  "hourMeterUnit"               VARCHAR(20),
  "hourMeterPhotoDocumentId"    UUID,
  "odometerReading"             DECIMAL(12,2),
  "odometerUnit"                VARCHAR(20),
  "odometerPhotoDocumentId"     UUID,
  "engineOilObservationJson"    JSONB,
  "hydraulicOilObservationJson" JSONB,
  "coolantObservationJson"      JSONB,
  "fuelObservationJson"         JSONB,
  "damageObservationsJson"      JSONB,
  "workDescription"             VARCHAR(2000),
  "completedQuantity"           DECIMAL(14,3),
  "completedQuantityUnit"       VARCHAR(30),
  "completionState"             VARCHAR(20),
  "issuesJson"                  JSONB,
  "remarks"                     VARCHAR(2000),
  "supportingDocumentIds"       UUID[] NOT NULL DEFAULT '{}',
  "contentHash"                 VARCHAR(64) NOT NULL,
  "createdAt"                   TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "MachineAllocationWorkReportRevision_companyId_fkey"
    FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT,
  CONSTRAINT "MachineAllocationWorkReportRevision_reportId_companyId_fkey"
    FOREIGN KEY ("reportId", "companyId")
    REFERENCES "MachineAllocationWorkReport"("id", "companyId") ON DELETE RESTRICT,
  CONSTRAINT "MachineAllocationWorkReportRevision_completionState_check"
    CHECK ("completionState" IS NULL OR "completionState" IN ('COMPLETE','PARTIAL','NO_WORK'))
);

CREATE UNIQUE INDEX "MachineAllocationWorkReportRevision_report_revision_key"
  ON "MachineAllocationWorkReportRevision"("reportId", "revision");
CREATE UNIQUE INDEX "MachineAllocationWorkReportRevision_id_companyId_key"
  ON "MachineAllocationWorkReportRevision"("id", "companyId");
CREATE INDEX "MachineAllocationWorkReportRevision_report_idx"
  ON "MachineAllocationWorkReportRevision"("companyId", "reportId");

-- ==========================================================================
-- 6. Completion reviews + delegates.
-- ==========================================================================

CREATE TABLE "MachineCompletionReview" (
  "id"                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "companyId"           UUID NOT NULL,
  "allocationId"        UUID NOT NULL,
  "reportId"            UUID NOT NULL,
  "revision"            INTEGER NOT NULL,
  "contentHash"         VARCHAR(64) NOT NULL,
  "decision"            VARCHAR(30) NOT NULL,
  "remarks"             VARCHAR(2000) NOT NULL,
  "reviewerPrincipalId" UUID NOT NULL,
  "reviewerEmployeeId"  UUID NOT NULL,
  "reviewerBasis"       VARCHAR(30) NOT NULL,
  "createdAt"           TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "MachineCompletionReview_companyId_fkey"
    FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT,
  CONSTRAINT "MachineCompletionReview_allocationId_companyId_fkey"
    FOREIGN KEY ("allocationId", "companyId")
    REFERENCES "MachineAllocation"("id", "companyId") ON DELETE CASCADE,
  CONSTRAINT "MachineCompletionReview_reportId_companyId_fkey"
    FOREIGN KEY ("reportId", "companyId")
    REFERENCES "MachineAllocationWorkReport"("id", "companyId") ON DELETE RESTRICT,
  CONSTRAINT "MachineCompletionReview_decision_check"
    CHECK ("decision" IN ('ACCEPT_AND_CLOSE','RETURN_FOR_CORRECTION','DISPUTE_OPENED','DISPUTE_ACCEPT','DISPUTE_REQUIRE_CORRECTION')),
  CONSTRAINT "MachineCompletionReview_basis_check"
    CHECK ("reviewerBasis" IN ('REQUESTER','RESPONSIBLE','DELEGATE','PI_PD_REPLACEMENT','DISPUTE_RESOLVER'))
);

CREATE UNIQUE INDEX "MachineCompletionReview_report_revision_decision_key"
  ON "MachineCompletionReview"("reportId", "revision", "decision");
CREATE UNIQUE INDEX "MachineCompletionReview_id_companyId_key"
  ON "MachineCompletionReview"("id", "companyId");
CREATE INDEX "MachineCompletionReview_allocation_idx"
  ON "MachineCompletionReview"("companyId", "allocationId");

CREATE TABLE "MachineCompletionReviewDelegate" (
  "id"                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "companyId"              UUID NOT NULL,
  "allocationId"           UUID NOT NULL,
  "delegateEmployeeId"     UUID NOT NULL,
  "kind"                   VARCHAR(30) NOT NULL,
  "status"                 VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
  "appointedByPrincipalId" UUID NOT NULL,
  "appointedAt"            TIMESTAMPTZ NOT NULL,
  "revokedByPrincipalId"   UUID,
  "revokedAt"              TIMESTAMPTZ,
  "note"                   VARCHAR(500),
  "createdAt"              TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "MachineCompletionReviewDelegate_companyId_fkey"
    FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT,
  CONSTRAINT "MachineCompletionReviewDelegate_allocationId_companyId_fkey"
    FOREIGN KEY ("allocationId", "companyId")
    REFERENCES "MachineAllocation"("id", "companyId") ON DELETE CASCADE,
  CONSTRAINT "MachineCompletionReviewDelegate_kind_check"
    CHECK ("kind" IN ('DELEGATE','PI_PD_REPLACEMENT')),
  CONSTRAINT "MachineCompletionReviewDelegate_status_check"
    CHECK ("status" IN ('ACTIVE','REVOKED'))
);

CREATE UNIQUE INDEX "MachineCompletionReviewDelegate_id_companyId_key"
  ON "MachineCompletionReviewDelegate"("id", "companyId");
CREATE INDEX "MachineCompletionReviewDelegate_allocation_idx"
  ON "MachineCompletionReviewDelegate"("companyId", "allocationId", "status");

-- ==========================================================================
-- 7. Meter reset exceptions.
-- ==========================================================================

CREATE TABLE "MachineMeterResetException" (
  "id"                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "companyId"             UUID NOT NULL,
  "machineId"             UUID NOT NULL,
  "meterType"             VARCHAR(20) NOT NULL,
  "reason"                VARCHAR(1000) NOT NULL,
  "newBaselineReading"    DECIMAL(12,2) NOT NULL,
  "evidenceDocumentIds"   UUID[] NOT NULL DEFAULT '{}',
  "status"                VARCHAR(20) NOT NULL DEFAULT 'PENDING',
  "proposedByPrincipalId" UUID NOT NULL,
  "proposedAt"            TIMESTAMPTZ NOT NULL,
  "decidedByPrincipalId"  UUID,
  "decidedAt"             TIMESTAMPTZ,
  "decisionNotes"         VARCHAR(1000),
  "createdAt"             TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "MachineMeterResetException_companyId_fkey"
    FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT,
  CONSTRAINT "MachineMeterResetException_meterType_check"
    CHECK ("meterType" IN ('HOUR_METER','ODOMETER')),
  CONSTRAINT "MachineMeterResetException_status_check"
    CHECK ("status" IN ('PENDING','APPROVED','REJECTED'))
);

CREATE UNIQUE INDEX "MachineMeterResetException_id_companyId_key"
  ON "MachineMeterResetException"("id", "companyId");
CREATE INDEX "MachineMeterResetException_machine_idx"
  ON "MachineMeterResetException"("companyId", "machineId", "meterType", "status");

-- ==========================================================================
-- 8. Booking adjustments.
-- ==========================================================================

CREATE TABLE "MachineAllocationAdjustment" (
  "id"                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "companyId"              UUID NOT NULL,
  "allocationId"           UUID NOT NULL,
  "reason"                 VARCHAR(1000) NOT NULL,
  "originalStartAt"        TIMESTAMPTZ NOT NULL,
  "originalEndAt"          TIMESTAMPTZ NOT NULL,
  "proposedStartAt"        TIMESTAMPTZ NOT NULL,
  "proposedEndAt"          TIMESTAMPTZ NOT NULL,
  "consentRequired"        BOOLEAN NOT NULL DEFAULT false,
  "consentedByPrincipalId" UUID,
  "consentedAt"            TIMESTAMPTZ,
  "affectedBookingsJson"   JSONB NOT NULL DEFAULT '[]',
  "status"                 VARCHAR(20) NOT NULL DEFAULT 'PENDING',
  "proposedByPrincipalId"  UUID NOT NULL,
  "proposedAt"             TIMESTAMPTZ NOT NULL,
  "decidedByPrincipalId"   UUID,
  "decidedAt"              TIMESTAMPTZ,
  "decisionNotes"          VARCHAR(1000),
  "createdAt"              TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "MachineAllocationAdjustment_companyId_fkey"
    FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT,
  CONSTRAINT "MachineAllocationAdjustment_allocationId_companyId_fkey"
    FOREIGN KEY ("allocationId", "companyId")
    REFERENCES "MachineAllocation"("id", "companyId") ON DELETE CASCADE,
  CONSTRAINT "MachineAllocationAdjustment_status_check"
    CHECK ("status" IN ('PENDING','APPROVED','REJECTED','SUPERSEDED')),
  CONSTRAINT "MachineAllocationAdjustment_interval_check"
    CHECK ("proposedEndAt" > "proposedStartAt")
);

CREATE UNIQUE INDEX "MachineAllocationAdjustment_id_companyId_key"
  ON "MachineAllocationAdjustment"("id", "companyId");
CREATE INDEX "MachineAllocationAdjustment_allocation_idx"
  ON "MachineAllocationAdjustment"("companyId", "allocationId", "status");

-- ==========================================================================
-- 9. Operation catalogue — new M6 keys. Requester-side review keys are
--    seeded at eligible non-machinery departments by the requester
--    reconcile; machinery-side keys join bundle v7 explicitly.
-- ==========================================================================

INSERT INTO "OperationCatalogueEntry"("key","domain","name","description","sensitive","appliesTo","leadershipInheritable") VALUES
('MACHINERY_WORK_REPORT_VIEW','MACHINERY','Work Report View','Machinery: work evidence — view pre-work/completion reports',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE)
ON CONFLICT ("key") DO NOTHING;
INSERT INTO "OperationCatalogueEntry"("key","domain","name","description","sensitive","appliesTo","leadershipInheritable") VALUES
('MACHINERY_WORK_REPORT_DRAFT','MACHINERY','Work Report Draft','Machinery: work evidence — create/edit report drafts',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE)
ON CONFLICT ("key") DO NOTHING;
INSERT INTO "OperationCatalogueEntry"("key","domain","name","description","sensitive","appliesTo","leadershipInheritable") VALUES
('MACHINERY_WORK_REPORT_SUBMIT','MACHINERY','Work Report Submit','Machinery: work evidence — submit pre-work/completion reports',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE)
ON CONFLICT ("key") DO NOTHING;
INSERT INTO "OperationCatalogueEntry"("key","domain","name","description","sensitive","appliesTo","leadershipInheritable") VALUES
('MACHINERY_COMPLETION_REVIEW','MACHINERY','Completion Review','Machinery: work evidence — requester-side review of completion reports',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE)
ON CONFLICT ("key") DO NOTHING;
INSERT INTO "OperationCatalogueEntry"("key","domain","name","description","sensitive","appliesTo","leadershipInheritable") VALUES
('MACHINERY_COMPLETION_REVIEW_DELEGATE','MACHINERY','Completion Review Delegate','Machinery: work evidence — appoint review delegates',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE)
ON CONFLICT ("key") DO NOTHING;
INSERT INTO "OperationCatalogueEntry"("key","domain","name","description","sensitive","appliesTo","leadershipInheritable") VALUES
('MACHINERY_COMPLETION_DISPUTE_RESOLVE','MACHINERY','Completion Dispute Resolve','Machinery: work evidence — independent dispute resolution',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE)
ON CONFLICT ("key") DO NOTHING;
INSERT INTO "OperationCatalogueEntry"("key","domain","name","description","sensitive","appliesTo","leadershipInheritable") VALUES
('MACHINERY_OPERATOR_SITE_SUSPEND','MACHINERY','Operator Site Suspend','Machinery: operator management — suspend operator at one site',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE)
ON CONFLICT ("key") DO NOTHING;
INSERT INTO "OperationCatalogueEntry"("key","domain","name","description","sensitive","appliesTo","leadershipInheritable") VALUES
('MACHINERY_OPERATOR_SITE_REINSTATE','MACHINERY','Operator Site Reinstate','Machinery: operator management — reinstate operator at one site',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE)
ON CONFLICT ("key") DO NOTHING;
INSERT INTO "OperationCatalogueEntry"("key","domain","name","description","sensitive","appliesTo","leadershipInheritable") VALUES
('MACHINERY_BOOKING_ADJUSTMENT_PROPOSE','MACHINERY','Booking Adjustment Propose','Machinery: scheduling — propose machinery-initiated slot adjustment',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE)
ON CONFLICT ("key") DO NOTHING;

-- ==========================================================================
-- N. M6 reminder vocabulary — REVIEW_PENDING joins the dispatch ledger kinds.
-- The M5 hardening migration constrains the vocabulary by CHECK; M6 extends
-- it additively (drop + re-create, same constraint name, superset values).
-- ==========================================================================

ALTER TABLE "MachineAllocationReminder" DROP CONSTRAINT "MachineAllocationReminder_kind_check";
ALTER TABLE "MachineAllocationReminder"
  ADD CONSTRAINT "MachineAllocationReminder_kind_check" CHECK ("kind" IN (
    'HANDOVER_UPCOMING',
    'RETURN_DUE',
    'WORK_FINISHED_PENDING',
    'RETURN_CONFIRM_PENDING',
    'LATE_RETURN',
    'SAFETY_DISRUPTION',
    'REVIEW_PENDING'
  ));

INSERT INTO "OperationCatalogueEntry"("key","domain","name","description","sensitive","appliesTo","leadershipInheritable") VALUES
('MACHINERY_BOOKING_ADJUSTMENT_DECIDE','MACHINERY','Booking Adjustment Decide','Machinery: scheduling — approve/reject slot adjustments',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE)
ON CONFLICT ("key") DO NOTHING;
