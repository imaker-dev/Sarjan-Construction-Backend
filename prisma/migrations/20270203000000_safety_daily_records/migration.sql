-- Safety daily records (first usable milestone): configurable record types
-- with immutable published descriptor revisions, daily records with typed
-- audience/evidence joins, and an immutable event timeline. All new tables
-- — zero impact on existing rows.

CREATE TYPE "SafetyRecordTypeStatus" AS ENUM ('DRAFT', 'ACTIVE', 'RETIRED');
CREATE TYPE "SafetyRecordStatus" AS ENUM ('DRAFT', 'SUBMITTED', 'UNDER_REVIEW', 'RETURNED', 'ACCEPTED');
CREATE TYPE "SafetyRecordEventType" AS ENUM ('CREATED', 'UPDATED', 'DOCUMENTS_ATTACHED', 'SUBMITTED', 'ACKNOWLEDGED', 'ACTION_ASSIGNED', 'RETURNED', 'RESUBMITTED', 'ACCEPTED');

CREATE TABLE "SafetyRecordType" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "key" VARCHAR(80) NOT NULL,
    "name" VARCHAR(200) NOT NULL,
    "description" VARCHAR(1000),
    "descriptor" JSONB NOT NULL,
    "requireSafetyVerification" BOOLEAN NOT NULL DEFAULT FALSE,
    "status" "SafetyRecordTypeStatus" NOT NULL DEFAULT 'DRAFT',
    "latestRevision" INTEGER NOT NULL DEFAULT 0,
    "currentVersionId" UUID,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,
    CONSTRAINT "SafetyRecordType_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SafetyRecordType_companyId_fkey"
        FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "SafetyRecordType_companyId_key_key"
    ON "SafetyRecordType"("companyId", "key");
CREATE UNIQUE INDEX "SafetyRecordType_id_companyId_key"
    ON "SafetyRecordType"("id", "companyId");
CREATE INDEX "SafetyRecordType_companyId_status_id_idx"
    ON "SafetyRecordType"("companyId", "status", "id");

CREATE TABLE "SafetyRecordTypeVersion" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "recordTypeId" UUID NOT NULL,
    "revision" INTEGER NOT NULL,
    "descriptor" JSONB NOT NULL,
    -- Pinned review contract: accept/verify reads this row, never the mutable type.
    "requireSafetyVerification" BOOLEAN NOT NULL DEFAULT FALSE,
    "publishedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedByPrincipalId" UUID,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SafetyRecordTypeVersion_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SafetyRecordTypeVersion_companyId_fkey"
        FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SafetyRecordTypeVersion_recordTypeId_companyId_fkey"
        FOREIGN KEY ("recordTypeId", "companyId") REFERENCES "SafetyRecordType"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "SafetyRecordTypeVersion_companyId_recordTypeId_revision_key"
    ON "SafetyRecordTypeVersion"("companyId", "recordTypeId", "revision");
CREATE UNIQUE INDEX "SafetyRecordTypeVersion_id_recordTypeId_companyId_key"
    ON "SafetyRecordTypeVersion"("id", "recordTypeId", "companyId");
CREATE INDEX "SafetyRecordTypeVersion_companyId_recordTypeId_idx"
    ON "SafetyRecordTypeVersion"("companyId", "recordTypeId");

-- Composite FK (hand-added): the pinned current version must belong to THIS
-- record type and company. currentVersionId stays nullable until first publish.
ALTER TABLE "SafetyRecordType" ADD CONSTRAINT "SafetyRecordType_currentVersion_fkey"
  FOREIGN KEY ("currentVersionId", "id", "companyId")
  REFERENCES "SafetyRecordTypeVersion"("id", "recordTypeId", "companyId")
  ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "SafetyRecord" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "siteId" UUID NOT NULL,
    "recordTypeId" UUID NOT NULL,
    "recordTypeRevision" INTEGER NOT NULL,
    "workDate" DATE NOT NULL,
    "timezone" VARCHAR(60) NOT NULL,
    "shiftKey" VARCHAR(40),
    "reportingDepartmentId" UUID,
    "contractorId" UUID,
    "zone" VARCHAR(120),
    "floor" VARCHAR(60),
    "workActivity" VARCHAR(200),
    "audienceMode" "SafetyHazardAudience" NOT NULL DEFAULT 'SITE',
    "audienceDepartmentId" UUID,
    "values" JSONB,
    "status" "SafetyRecordStatus" NOT NULL DEFAULT 'DRAFT',
    "submittedByPrincipalId" UUID NOT NULL,
    "submittedByEmployeeId" UUID,
    "submittedAt" TIMESTAMPTZ,
    "acknowledgedByPrincipalId" UUID,
    "acknowledgedAt" TIMESTAMPTZ,
    "actionAssigneeEmployeeId" UUID,
    "actionAssignedByPrincipalId" UUID,
    "actionAssignedAt" TIMESTAMPTZ,
    "actionNote" VARCHAR(1000),
    "returnReason" VARCHAR(1000),
    "returnCount" INTEGER NOT NULL DEFAULT 0,
    "acceptedByPrincipalId" UUID,
    "acceptedAt" TIMESTAMPTZ,
    "reviewNotes" VARCHAR(1000),
    "relatedHazardIds" UUID[] NOT NULL,
    "relatedInspectionIds" UUID[] NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "idempotencyKey" VARCHAR(80) NOT NULL,
    "idempotencyFingerprint" VARCHAR(64) NOT NULL,
    "latestSubmissionRevision" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,
    CONSTRAINT "SafetyRecord_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SafetyRecord_companyId_fkey"
        FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SafetyRecord_projectId_companyId_fkey"
        FOREIGN KEY ("projectId", "companyId") REFERENCES "Project"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SafetyRecord_siteId_companyId_fkey"
        FOREIGN KEY ("siteId", "companyId") REFERENCES "Site"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SafetyRecord_recordTypeId_companyId_fkey"
        FOREIGN KEY ("recordTypeId", "companyId") REFERENCES "SafetyRecordType"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SafetyRecord_reportingDepartmentId_companyId_fkey"
        FOREIGN KEY ("reportingDepartmentId", "companyId") REFERENCES "Department"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SafetyRecord_contractorId_companyId_fkey"
        FOREIGN KEY ("contractorId", "companyId") REFERENCES "Contractor"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SafetyRecord_audienceDepartmentId_companyId_fkey"
        FOREIGN KEY ("audienceDepartmentId", "companyId") REFERENCES "Department"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SafetyRecord_submittedByEmployeeId_companyId_fkey"
        FOREIGN KEY ("submittedByEmployeeId", "companyId") REFERENCES "Employee"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SafetyRecord_actionAssigneeEmployeeId_companyId_fkey"
        FOREIGN KEY ("actionAssigneeEmployeeId", "companyId") REFERENCES "Employee"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "SafetyRecord_id_companyId_key"
    ON "SafetyRecord"("id", "companyId");
CREATE UNIQUE INDEX "SafetyRecord_companyId_idempotencyKey_key"
    ON "SafetyRecord"("companyId", "idempotencyKey");
CREATE INDEX "SafetyRecord_companyId_siteId_workDate_status_id_idx"
    ON "SafetyRecord"("companyId", "siteId", "workDate", "status", "id");
CREATE INDEX "SafetyRecord_companyId_siteId_recordTypeId_workDate_idx"
    ON "SafetyRecord"("companyId", "siteId", "recordTypeId", "workDate");
CREATE INDEX "SafetyRecord_companyId_submittedByPrincipalId_id_idx"
    ON "SafetyRecord"("companyId", "submittedByPrincipalId", "id");
CREATE INDEX "SafetyRecord_companyId_actionAssigneeEmployeeId_status_idx"
    ON "SafetyRecord"("companyId", "actionAssigneeEmployeeId", "status");
CREATE INDEX "SafetyRecord_companyId_reportingDepartmentId_idx"
    ON "SafetyRecord"("companyId", "reportingDepartmentId");
CREATE INDEX "SafetyRecord_companyId_contractorId_idx"
    ON "SafetyRecord"("companyId", "contractorId");

CREATE TABLE "SafetyRecordTarget" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "recordId" UUID NOT NULL,
    "employeeId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SafetyRecordTarget_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SafetyRecordTarget_companyId_fkey"
        FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SafetyRecordTarget_recordId_companyId_fkey"
        FOREIGN KEY ("recordId", "companyId") REFERENCES "SafetyRecord"("id", "companyId") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "SafetyRecordTarget_employeeId_companyId_fkey"
        FOREIGN KEY ("employeeId", "companyId") REFERENCES "Employee"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "SafetyRecordTarget_id_companyId_key"
    ON "SafetyRecordTarget"("id", "companyId");
CREATE UNIQUE INDEX "SafetyRecordTarget_recordId_employeeId_key"
    ON "SafetyRecordTarget"("recordId", "employeeId");
CREATE INDEX "SafetyRecordTarget_companyId_recordId_idx"
    ON "SafetyRecordTarget"("companyId", "recordId");
CREATE INDEX "SafetyRecordTarget_companyId_employeeId_idx"
    ON "SafetyRecordTarget"("companyId", "employeeId");

CREATE TABLE "SafetyRecordDocument" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "recordId" UUID NOT NULL,
    "documentId" UUID NOT NULL,
    "attachedByPrincipalId" UUID,
    "attachedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SafetyRecordDocument_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SafetyRecordDocument_companyId_fkey"
        FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SafetyRecordDocument_recordId_companyId_fkey"
        FOREIGN KEY ("recordId", "companyId") REFERENCES "SafetyRecord"("id", "companyId") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "SafetyRecordDocument_documentId_companyId_fkey"
        FOREIGN KEY ("documentId", "companyId") REFERENCES "Document"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "SafetyRecordDocument_id_companyId_key"
    ON "SafetyRecordDocument"("id", "companyId");
CREATE UNIQUE INDEX "SafetyRecordDocument_recordId_documentId_key"
    ON "SafetyRecordDocument"("recordId", "documentId");
CREATE INDEX "SafetyRecordDocument_companyId_recordId_idx"
    ON "SafetyRecordDocument"("companyId", "recordId");
CREATE INDEX "SafetyRecordDocument_companyId_documentId_idx"
    ON "SafetyRecordDocument"("companyId", "documentId");

CREATE TABLE "SafetyRecordEvent" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "recordId" UUID NOT NULL,
    "type" "SafetyRecordEventType" NOT NULL,
    "actorPrincipalId" UUID,
    "payload" JSONB NOT NULL,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SafetyRecordEvent_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SafetyRecordEvent_companyId_fkey"
        FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SafetyRecordEvent_recordId_companyId_fkey"
        FOREIGN KEY ("recordId", "companyId") REFERENCES "SafetyRecord"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "SafetyRecordEvent_companyId_recordId_createdAt_idx"
    ON "SafetyRecordEvent"("companyId", "recordId", "createdAt");

-- Immutable submission revisions — one row per submit/resubmit. Captures the
-- exact reviewed content; post-return edits never rewrite a submission.
CREATE TABLE "SafetyRecordSubmission" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "recordId" UUID NOT NULL,
    "revision" INTEGER NOT NULL,
    "recordTypeId" UUID NOT NULL,
    "recordTypeRevision" INTEGER NOT NULL,
    "requireSafetyVerification" BOOLEAN NOT NULL,
    "values" JSONB NOT NULL,
    "documentIds" UUID[] NOT NULL,
    "audienceMode" "SafetyHazardAudience" NOT NULL,
    "audienceDepartmentId" UUID,
    "audienceEmployeeIds" UUID[] NOT NULL,
    "shiftKey" VARCHAR(40),
    "reportingDepartmentId" UUID,
    "contractorId" UUID,
    "zone" VARCHAR(120),
    "floor" VARCHAR(60),
    "workActivity" VARCHAR(200),
    "relatedHazardIds" UUID[] NOT NULL,
    "relatedInspectionIds" UUID[] NOT NULL,
    "submittedByPrincipalId" UUID NOT NULL,
    "submittedByEmployeeId" UUID,
    "submittedAt" TIMESTAMPTZ NOT NULL,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SafetyRecordSubmission_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SafetyRecordSubmission_companyId_fkey"
        FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SafetyRecordSubmission_recordId_companyId_fkey"
        FOREIGN KEY ("recordId", "companyId") REFERENCES "SafetyRecord"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "SafetyRecordSubmission_companyId_recordId_revision_key"
    ON "SafetyRecordSubmission"("companyId", "recordId", "revision");
CREATE UNIQUE INDEX "SafetyRecordSubmission_id_companyId_key"
    ON "SafetyRecordSubmission"("id", "companyId");
CREATE INDEX "SafetyRecordSubmission_companyId_recordId_idx"
    ON "SafetyRecordSubmission"("companyId", "recordId");

-- Effective-dated site/type expectation windows — the authoritative source
-- for the missing-record report. Append-only windows: effectiveFrom is never
-- editable and effectiveTo is set once when closing, so configuration changes
-- cannot rewrite historical expectations.
CREATE TABLE "SafetyRecordRequirement" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "siteId" UUID NOT NULL,
    "recordTypeId" UUID NOT NULL,
    "effectiveFrom" DATE NOT NULL,
    "effectiveTo" DATE,
    "createdByPrincipalId" UUID,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SafetyRecordRequirement_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SafetyRecordRequirement_companyId_fkey"
        FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SafetyRecordRequirement_siteId_companyId_fkey"
        FOREIGN KEY ("siteId", "companyId") REFERENCES "Site"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SafetyRecordRequirement_recordTypeId_companyId_fkey"
        FOREIGN KEY ("recordTypeId", "companyId") REFERENCES "SafetyRecordType"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "SafetyRecordRequirement_companyId_siteId_recordTypeId_effectiveFrom_key"
    ON "SafetyRecordRequirement"("companyId", "siteId", "recordTypeId", "effectiveFrom");
CREATE UNIQUE INDEX "SafetyRecordRequirement_id_companyId_key"
    ON "SafetyRecordRequirement"("id", "companyId");
CREATE INDEX "SafetyRecordRequirement_companyId_siteId_recordTypeId_idx"
    ON "SafetyRecordRequirement"("companyId", "siteId", "recordTypeId");

-- Database-final overlap guard, mirroring leave_request_no_overlap: two
-- concurrent creates can never both establish windows for the same
-- (company, site, type) — the second is rejected even when its
-- application-level overlap check raced the first. Windows are
-- inclusive-inclusive ('[]'): a window covers every local date d with
-- effectiveFrom <= d <= effectiveTo, so adjacency IS a one-day overlap.
-- Open windows treat a NULL effectiveTo as the infinite date.
CREATE EXTENSION IF NOT EXISTS btree_gist;
ALTER TABLE "SafetyRecordRequirement"
ADD CONSTRAINT "safety_record_requirement_no_overlap"
EXCLUDE USING gist (
  "companyId" WITH =,
  "siteId" WITH =,
  "recordTypeId" WITH =,
  daterange("effectiveFrom", COALESCE("effectiveTo", DATE '9999-12-31'), '[]') WITH &&
);

-- Daily-record operation catalogue entries. Read is audience-gated (like
-- SAFETY_HAZARD_VIEW); submit is the field action; review covers PI/PD
-- acknowledge/assign/return; verify is the designated-Safety-reviewer seat
-- (non-inheritable, separation of duties); configure is company admin.
INSERT INTO "OperationCatalogueEntry"("key","domain","name","description","sensitive","appliesTo","leadershipInheritable") VALUES
('SAFETY_RECORD_SUBMIT','SAFETY','Submit daily safety records','Create, edit, submit and resubmit daily site safety records',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
('SAFETY_RECORD_VIEW','SAFETY','View daily safety records','Read daily safety records permitted by audience and site scope',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE),
('SAFETY_RECORD_REVIEW','SAFETY','Review daily safety records','Acknowledge, assign corrective action owners, and return daily safety records',FALSE,ARRAY['PROJECT','SITE']::"ScopeType"[],TRUE),
('SAFETY_RECORD_VERIFY','SAFETY','Verify daily safety records','Formally verify and accept/close daily safety records as the designated Safety reviewer',TRUE,ARRAY['PROJECT','SITE']::"ScopeType"[],FALSE),
('SAFETY_RECORD_CONFIGURE','SAFETY','Configure daily record types','Create, publish, and retire configurable daily safety record types',FALSE,ARRAY['COMPANY']::"ScopeType"[],FALSE)
ON CONFLICT ("key") DO NOTHING;
