-- Catalogue additions: external examination recording and independent
-- verification — verification MUST be a separate key from recording so the
-- submitter/verifier separation is enforceable through the operation layer.
INSERT INTO "OperationCatalogueEntry"("key","domain","name","description","sensitive","appliesTo","leadershipInheritable") VALUES
('MACHINERY_EXTERNAL_EXAM_RECORD','MACHINERY','External Examination Record','Machinery: Record third-party examination evidence for a machine — uploading is never verification',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE),
('MACHINERY_EXTERNAL_EXAM_VERIFY','MACHINERY','External Examination Verify','Machinery: Independently verify or reject recorded external examination evidence — verifier is always distinct from submitter',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE);

-- Machine Health — durable fan-out suspension (B2-2 operational completion).
-- Suspension is durable state, never a per-process derivation: once the
-- consecutive-failure threshold is crossed the row itself carries the truth,
-- so every service instance regardless of its limit configuration agrees,
-- and only the scoped authorized recovery action can clear it.
ALTER TABLE "MachineInspectionOccurrence"
  ADD COLUMN IF NOT EXISTS "fanoutSuspendedAt" TIMESTAMPTZ;

-- Retroactive truth: rows already past the default threshold (25) at
-- migration time are marked suspended now — their automatic processing was
-- already being skipped by the derived check; this merely makes the same
-- truth durable. Rows below the threshold are untouched: no suspension is
-- ever invented for them.
UPDATE "MachineInspectionOccurrence"
  SET "fanoutSuspendedAt" = now()
  WHERE "fanoutSuspendedAt" IS NULL
    AND "status" = 'PENDING'
    AND "fanoutAttempts" >= 25;

-- ---------------------------------------------------------------------------
-- Machine Health B3 — external examinations, maintenance episodes, hold
-- release workflow, return-to-service workflow, examination requirements.
-- All additive; every row company-scoped; immutable decision evidence.
-- ---------------------------------------------------------------------------

CREATE TABLE "MachineExternalExamination" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "companyId" UUID NOT NULL,
  "machineId" UUID NOT NULL,
  "siteId" UUID NOT NULL,
  "projectId" UUID NOT NULL,
  "attachmentDescription" VARCHAR(500),
  "examinationType" VARCHAR(80) NOT NULL,
  "agencyName" VARCHAR(200) NOT NULL,
  "examinerName" VARCHAR(200) NOT NULL,
  "examinerQualification" VARCHAR(500),
  "examinerAccreditation" VARCHAR(500),
  "qualificationDocumentIds" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
  "reportNumber" VARCHAR(120) NOT NULL,
  "certificateNumber" VARCHAR(120),
  "examinationAt" TIMESTAMPTZ NOT NULL,
  "nextDueAt" TIMESTAMPTZ,
  "expiryAt" TIMESTAMPTZ,
  "examinationScope" VARCHAR(1000),
  "referencedStandard" VARCHAR(200),
  "result" VARCHAR(30) NOT NULL,
  "limitations" VARCHAR(2000),
  "defectsSummary" VARCHAR(2000),
  "requiredFollowUp" VARCHAR(2000),
  "documentIds" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
  "submittedByPrincipalId" UUID NOT NULL,
  "submittedAt" TIMESTAMPTZ NOT NULL,
  "verificationStatus" VARCHAR(20) NOT NULL DEFAULT 'UNVERIFIED',
  "verifiedByPrincipalId" UUID,
  "verifiedAt" TIMESTAMPTZ,
  "verificationNotes" VARCHAR(2000),
  "verificationContentHash" VARCHAR(64),
  "supersedesExaminationId" UUID,
  "idempotencyKey" VARCHAR(80) NOT NULL,
  "version" INT NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT "MachineExternalExamination_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MachineExternalExamination_company_machine_fk"
    FOREIGN KEY ("machineId", "companyId") REFERENCES "Machine"("id", "companyId") ON DELETE RESTRICT,
  CONSTRAINT "MachineExternalExamination_company_fk"
    FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT
);
CREATE UNIQUE INDEX "MachineExternalExamination_id_companyId_key" ON "MachineExternalExamination"("id", "companyId");
CREATE UNIQUE INDEX "MachineExternalExamination_companyId_idempotencyKey_key" ON "MachineExternalExamination"("companyId", "idempotencyKey");
CREATE UNIQUE INDEX "MachineExternalExamination_id_machine_company_key" ON "MachineExternalExamination"("id", "machineId", "companyId");
CREATE INDEX "MachineExternalExamination_company_machine_status_idx" ON "MachineExternalExamination"("companyId", "machineId", "verificationStatus");
CREATE INDEX "MachineExternalExamination_company_expiry_idx" ON "MachineExternalExamination"("companyId", "verificationStatus", "expiryAt");

-- Append-only verification/rejection review history — decisions never mutate.
CREATE TABLE "MachineExternalExaminationReview" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "companyId" UUID NOT NULL,
  "examinationId" UUID NOT NULL,
  "decision" VARCHAR(20) NOT NULL,
  "notes" VARCHAR(2000) NOT NULL,
  "contentHash" VARCHAR(64) NOT NULL,
  "reviewerPrincipalId" UUID NOT NULL,
  "reviewedAt" TIMESTAMPTZ NOT NULL,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT "MachineExternalExaminationReview_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "MachineExternalExaminationReview_id_company_key" ON "MachineExternalExaminationReview"("id", "companyId");
CREATE INDEX "MachineExternalExaminationReview_exam_idx" ON "MachineExternalExaminationReview"("companyId", "examinationId");

-- Company examination policy — configurable per category/type. NEVER a
-- statutory interval: defaultValidityMonths is explicit company-policy
-- input, labeled as such, never represented as law.
CREATE TABLE "MachineExaminationRequirement" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "companyId" UUID NOT NULL,
  "categoryId" UUID,
  "machineTypeKey" VARCHAR(80),
  "examinationType" VARCHAR(80) NOT NULL,
  "blockingForReadiness" BOOLEAN NOT NULL DEFAULT true,
  "defaultValidityMonths" INT,
  "status" VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
  "idempotencyKey" VARCHAR(80) NOT NULL,
  "version" INT NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT "MachineExaminationRequirement_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MachineExaminationRequirement_company_fk"
    FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT
);
CREATE UNIQUE INDEX "MachineExaminationRequirement_id_company_key" ON "MachineExaminationRequirement"("id", "companyId");
CREATE UNIQUE INDEX "MachineExaminationRequirement_companyId_idempotencyKey_key" ON "MachineExaminationRequirement"("companyId", "idempotencyKey");
CREATE INDEX "MachineExaminationRequirement_company_category_idx" ON "MachineExaminationRequirement"("companyId", "status", "categoryId");

-- Maintenance episodes — repair lifecycle truth, fully independent of holds
-- and placements. Closure NEVER clears a hold nor authorizes operation.
CREATE TABLE "MachineMaintenanceEpisode" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "companyId" UUID NOT NULL,
  "machineId" UUID NOT NULL,
  "siteId" UUID NOT NULL,
  "projectId" UUID NOT NULL,
  "status" VARCHAR(40) NOT NULL DEFAULT 'OPEN',
  "reason" VARCHAR(1000) NOT NULL,
  "damageReportId" UUID,
  "safetyHoldId" UUID,
  "placementId" UUID,
  "openedByPrincipalId" UUID NOT NULL,
  "openedAt" TIMESTAMPTZ NOT NULL,
  "repairEvidenceDocumentIds" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
  "repairNotes" VARCHAR(2000),
  "evidenceSubmittedByPrincipalId" UUID,
  "evidenceSubmittedAt" TIMESTAMPTZ,
  "closedByPrincipalId" UUID,
  "closedAt" TIMESTAMPTZ,
  "closeNotes" VARCHAR(1000),
  "idempotencyKey" VARCHAR(80) NOT NULL,
  "version" INT NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT "MachineMaintenanceEpisode_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MachineMaintenanceEpisode_company_machine_fk"
    FOREIGN KEY ("machineId", "companyId") REFERENCES "Machine"("id", "companyId") ON DELETE RESTRICT,
  CONSTRAINT "MachineMaintenanceEpisode_company_fk"
    FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT
);
CREATE UNIQUE INDEX "MachineMaintenanceEpisode_id_company_key" ON "MachineMaintenanceEpisode"("id", "companyId");
CREATE UNIQUE INDEX "MachineMaintenanceEpisode_companyId_idempotencyKey_key" ON "MachineMaintenanceEpisode"("companyId", "idempotencyKey");
CREATE INDEX "MachineMaintenanceEpisode_company_machine_status_idx" ON "MachineMaintenanceEpisode"("companyId", "machineId", "status");

-- Hold release workflow — request + independent countersigned decision.
-- The decision row snapshots every gate input (hold states, evidence
-- versions, examination/document validity) so the exact basis of every
-- release is auditable forever. Decisions never mutate.
CREATE TABLE "MachineHoldReleaseRequest" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "companyId" UUID NOT NULL,
  "holdId" UUID NOT NULL,
  "machineId" UUID NOT NULL,
  "reason" VARCHAR(1000) NOT NULL,
  "evidenceDocumentIds" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
  "requestedByPrincipalId" UUID NOT NULL,
  "requestedAt" TIMESTAMPTZ NOT NULL,
  "status" VARCHAR(20) NOT NULL DEFAULT 'PENDING',
  "decidedByPrincipalId" UUID,
  "decidedAt" TIMESTAMPTZ,
  "decisionNotes" VARCHAR(2000),
  "decisionSnapshotJson" JSONB,
  "idempotencyKey" VARCHAR(80) NOT NULL,
  "version" INT NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT "MachineHoldReleaseRequest_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MachineHoldReleaseRequest_company_fk"
    FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT
);
CREATE UNIQUE INDEX "MachineHoldReleaseRequest_id_company_key" ON "MachineHoldReleaseRequest"("id", "companyId");
CREATE UNIQUE INDEX "MachineHoldReleaseRequest_companyId_idempotencyKey_key" ON "MachineHoldReleaseRequest"("companyId", "idempotencyKey");
CREATE INDEX "MachineHoldReleaseRequest_company_hold_status_idx" ON "MachineHoldReleaseRequest"("companyId", "holdId", "status");
CREATE INDEX "MachineHoldReleaseRequest_company_machine_idx" ON "MachineHoldReleaseRequest"("companyId", "machineId", "status");

-- Return-to-service workflow — full gate evaluation atomically at decision
-- time with every input snapshotted. An ACCEPTED decision is a durable
-- record of authorization AT THAT INSTANT; readiness remains derived live,
-- so later evidence expiry or new holds degrade it honestly.
CREATE TABLE "MachineReturnToServiceRequest" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "companyId" UUID NOT NULL,
  "machineId" UUID NOT NULL,
  "siteId" UUID NOT NULL,
  "projectId" UUID NOT NULL,
  "reason" VARCHAR(1000) NOT NULL,
  "evidenceDocumentIds" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
  "requestedByPrincipalId" UUID NOT NULL,
  "requestedAt" TIMESTAMPTZ NOT NULL,
  "status" VARCHAR(20) NOT NULL DEFAULT 'PENDING',
  "decidedByPrincipalId" UUID,
  "decidedAt" TIMESTAMPTZ,
  "decisionNotes" VARCHAR(2000),
  "gateSnapshotJson" JSONB,
  "idempotencyKey" VARCHAR(80) NOT NULL,
  "version" INT NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT "MachineReturnToServiceRequest_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MachineReturnToServiceRequest_company_machine_fk"
    FOREIGN KEY ("machineId", "companyId") REFERENCES "Machine"("id", "companyId") ON DELETE RESTRICT,
  CONSTRAINT "MachineReturnToServiceRequest_company_fk"
    FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT
);
CREATE UNIQUE INDEX "MachineReturnToServiceRequest_id_company_key" ON "MachineReturnToServiceRequest"("id", "companyId");
CREATE UNIQUE INDEX "MachineReturnToServiceRequest_companyId_idempotencyKey_key" ON "MachineReturnToServiceRequest"("companyId", "idempotencyKey");
CREATE INDEX "MachineReturnToServiceRequest_company_machine_status_idx" ON "MachineReturnToServiceRequest"("companyId", "machineId", "status");

-- Composite FKs added after every referenced unique index exists — inline
-- declaration would fail because the matching unique constraint does not
-- exist at CREATE TABLE time.
ALTER TABLE "MachineExternalExamination"
  ADD CONSTRAINT "MachineExternalExamination_supersedes_same_machine_fk"
  FOREIGN KEY ("supersedesExaminationId", "machineId", "companyId")
  REFERENCES "MachineExternalExamination"("id", "machineId", "companyId") ON DELETE RESTRICT;
ALTER TABLE "MachineExternalExaminationReview"
  ADD CONSTRAINT "MachineExternalExaminationReview_exam_fk"
  FOREIGN KEY ("examinationId", "companyId")
  REFERENCES "MachineExternalExamination"("id", "companyId") ON DELETE RESTRICT;
ALTER TABLE "MachineHoldReleaseRequest"
  ADD CONSTRAINT "MachineHoldReleaseRequest_hold_fk"
  FOREIGN KEY ("holdId", "companyId")
  REFERENCES "MachineSafetyHold"("id", "companyId") ON DELETE RESTRICT;
