-- Machine Health Phase B1 — inspection execution: scoped tasks, immutable
-- health reports, damage reports, protective holds, garage/workshop placement.
-- Additive-only: no existing table or row is rewritten.
--
-- Deliberately absent in B1 (per the corrected milestone boundary):
--   * hold-release / return-to-service decision paths (B3 gate prerequisites
--     — follow-up inspection, document validity, external examination — do
--     not exist yet)
--   * recurring plans/occurrences/reminders (B2)
--   * external examination entities (B3)

-- Catalogue addition: physical placement recording. Not leadership-inheritable
-- (operational write, not a read view); not sensitive.
INSERT INTO "OperationCatalogueEntry"("key","domain","name","description","sensitive","appliesTo","leadershipInheritable") VALUES
('MACHINERY_PLACEMENT_RECORD','MACHINERY','Placement Record','Machinery: Record and close garage/workshop/offsite physical placements — never implies operational clearance',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE);

CREATE TYPE "MachineInspectionTaskStatus" AS ENUM ('OPEN','ASSIGNED','IN_PROGRESS','AWAITING_REVIEW','RETURNED','COMPLETED','ESCALATED_UNASSIGNED','CANCELLED');
CREATE TYPE "MachineInspectionAssignmentMode" AS ENUM ('DEPARTMENT','EMPLOYEE','EMPLOYEE_SET');
CREATE TYPE "MachineInspectionTaskOrigin" AS ENUM ('MANUAL','INITIAL_RECEIPT');
CREATE TYPE "MachineHealthReportStatus" AS ENUM ('IN_PROGRESS','SUBMITTED','ACCEPTED','RETURNED','REINSPECTION_REQUIRED','VOID');
CREATE TYPE "MachineSafetyHoldStatus" AS ENUM ('ACTIVE','RELEASED');
CREATE TYPE "MachinePlacementStatus" AS ENUM ('OPEN','CLOSED');

CREATE TABLE "MachineInspectionSettings" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "companyId" UUID NOT NULL,
  "initialReceiptDepartmentId" UUID,
  "version" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT "MachineInspectionSettings_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MachineInspectionSettings_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "MachineInspectionSettings_companyId_key" ON "MachineInspectionSettings"("companyId");
CREATE UNIQUE INDEX "MachineInspectionSettings_id_companyId_key" ON "MachineInspectionSettings"("id","companyId");

CREATE TABLE "MachineInspectionTask" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "companyId" UUID NOT NULL,
  "machineId" UUID NOT NULL,
  "departmentId" UUID NOT NULL,
  "siteId" UUID NOT NULL,
  "projectId" UUID NOT NULL,
  "purpose" VARCHAR(40) NOT NULL,
  "origin" "MachineInspectionTaskOrigin" NOT NULL DEFAULT 'MANUAL',
  "assignmentMode" "MachineInspectionAssignmentMode" NOT NULL,
  "assignedDepartmentId" UUID,
  "status" "MachineInspectionTaskStatus" NOT NULL DEFAULT 'OPEN',
  "dueAt" TIMESTAMPTZ,
  "deadlineAt" TIMESTAMPTZ,
  "instructions" VARCHAR(2000),
  "supportingDocumentIds" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
  "reviewerPrincipalId" UUID,
  "configurationGap" VARCHAR(500),
  "reportId" UUID,
  "idempotencyKey" VARCHAR(80) NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 0,
  "createdByPrincipalId" UUID,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT "MachineInspectionTask_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MachineInspectionTask_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "MachineInspectionTask_machineId_companyId_fkey" FOREIGN KEY ("machineId","companyId") REFERENCES "Machine"("id","companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "MachineInspectionTask_purpose_check" CHECK ("purpose" IN ('INITIAL_RECEIPT','PRE_USE','PERIODIC','POST_REPAIR','RELOCATION_REASSEMBLY'))
);
CREATE UNIQUE INDEX "MachineInspectionTask_companyId_idempotencyKey_key" ON "MachineInspectionTask"("companyId","idempotencyKey");
CREATE UNIQUE INDEX "MachineInspectionTask_id_companyId_key" ON "MachineInspectionTask"("id","companyId");
CREATE INDEX "MachineInspectionTask_company_machine_status_idx" ON "MachineInspectionTask"("companyId","machineId","status");
CREATE INDEX "MachineInspectionTask_company_site_status_idx" ON "MachineInspectionTask"("companyId","siteId","status");
CREATE INDEX "MachineInspectionTask_company_dept_status_idx" ON "MachineInspectionTask"("companyId","assignedDepartmentId","status");
CREATE INDEX "MachineInspectionTask_company_status_deadline_idx" ON "MachineInspectionTask"("companyId","status","deadlineAt");
-- Exactly-once initial-receipt trigger per machine: partial unique index.
CREATE UNIQUE INDEX "MachineInspectionTask_initial_receipt_once"
  ON "MachineInspectionTask"("companyId","machineId") WHERE "origin" = 'INITIAL_RECEIPT';

CREATE TABLE "MachineInspectionTaskMember" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "companyId" UUID NOT NULL,
  "taskId" UUID NOT NULL,
  "employeeId" UUID NOT NULL,
  "role" VARCHAR(20) NOT NULL,
  "active" BOOLEAN NOT NULL DEFAULT TRUE,
  "assignedByPrincipalId" UUID,
  "assignedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "unassignedAt" TIMESTAMPTZ,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT "MachineInspectionTaskMember_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MachineInspectionTaskMember_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "MachineInspectionTaskMember_taskId_companyId_fkey" FOREIGN KEY ("taskId","companyId") REFERENCES "MachineInspectionTask"("id","companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "MachineInspectionTaskMember_role_check" CHECK ("role" IN ('LEAD','CONTRIBUTOR'))
);
CREATE UNIQUE INDEX "MachineInspectionTaskMember_id_companyId_key" ON "MachineInspectionTaskMember"("id","companyId");
CREATE INDEX "MachineInspectionTaskMember_company_task_active_idx" ON "MachineInspectionTaskMember"("companyId","taskId","active");
CREATE INDEX "MachineInspectionTaskMember_company_employee_active_idx" ON "MachineInspectionTaskMember"("companyId","employeeId","active");
-- One active LEAD per task, enforced structurally.
CREATE UNIQUE INDEX "MachineInspectionTaskMember_one_active_lead"
  ON "MachineInspectionTaskMember"("taskId") WHERE "active" AND "role" = 'LEAD';

CREATE TABLE "MachineInspectionTaskEvent" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "companyId" UUID NOT NULL,
  "taskId" UUID NOT NULL,
  "type" VARCHAR(60) NOT NULL,
  "actorPrincipalId" UUID,
  "payload" JSONB,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT "MachineInspectionTaskEvent_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MachineInspectionTaskEvent_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "MachineInspectionTaskEvent_taskId_companyId_fkey" FOREIGN KEY ("taskId","companyId") REFERENCES "MachineInspectionTask"("id","companyId") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "MachineInspectionTaskEvent_company_task_created_idx" ON "MachineInspectionTaskEvent"("companyId","taskId","createdAt");

CREATE TABLE "MachineHealthReport" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "companyId" UUID NOT NULL,
  "code" VARCHAR(40) NOT NULL,
  "machineId" UUID NOT NULL,
  "taskId" UUID NOT NULL,
  "departmentId" UUID NOT NULL,
  "siteId" UUID NOT NULL,
  "projectId" UUID NOT NULL,
  "purpose" VARCHAR(40) NOT NULL,
  "status" "MachineHealthReportStatus" NOT NULL DEFAULT 'IN_PROGRESS',
  "resolutionJson" JSONB NOT NULL,
  "templatePinsJson" JSONB NOT NULL,
  "resolutionAuditJson" JSONB,
  "draftJson" JSONB,
  "resolvedAt" TIMESTAMPTZ NOT NULL,
  "currentRevision" INTEGER NOT NULL DEFAULT 0,
  "version" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT "MachineHealthReport_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MachineHealthReport_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "MachineHealthReport_machineId_companyId_fkey" FOREIGN KEY ("machineId","companyId") REFERENCES "Machine"("id","companyId") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "MachineHealthReport_companyId_code_key" ON "MachineHealthReport"("companyId","code");
CREATE UNIQUE INDEX "MachineHealthReport_companyId_taskId_key" ON "MachineHealthReport"("companyId","taskId");
CREATE UNIQUE INDEX "MachineHealthReport_id_companyId_key" ON "MachineHealthReport"("id","companyId");
CREATE INDEX "MachineHealthReport_company_machine_status_idx" ON "MachineHealthReport"("companyId","machineId","status");
CREATE INDEX "MachineHealthReport_company_site_status_idx" ON "MachineHealthReport"("companyId","siteId","status");

CREATE TABLE "MachineHealthReportRevision" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "companyId" UUID NOT NULL,
  "reportId" UUID NOT NULL,
  "revision" INTEGER NOT NULL,
  "observedAt" TIMESTAMPTZ,
  "serverRecordedAt" TIMESTAMPTZ NOT NULL,
  "inspectorEmployeeId" UUID NOT NULL,
  "submittedByPrincipalId" UUID NOT NULL,
  "contributorEmployeeIds" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
  "inspectorCompetencySnapshot" JSONB,
  "answersJson" JSONB NOT NULL,
  "meterReadingHours" NUMERIC(12,2),
  "meterReadingKm" NUMERIC(12,2),
  "meterEvidenceDocumentId" UUID,
  "fuelObservationJson" JSONB,
  "generalConditionJson" JSONB,
  "damageObservationsJson" JSONB,
  "documentFindingsJson" JSONB,
  "declarationText" VARCHAR(1000) NOT NULL,
  "overallResult" VARCHAR(30) NOT NULL,
  "contentHash" VARCHAR(64) NOT NULL,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT "MachineHealthReportRevision_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MachineHealthReportRevision_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "MachineHealthReportRevision_reportId_companyId_fkey" FOREIGN KEY ("reportId","companyId") REFERENCES "MachineHealthReport"("id","companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "MachineHealthReportRevision_result_check" CHECK ("overallResult" IN ('PASS','PASS_WITH_ATTENTION','FAIL'))
);
CREATE UNIQUE INDEX "MachineHealthReportRevision_reportId_revision_key" ON "MachineHealthReportRevision"("reportId","revision");
CREATE UNIQUE INDEX "MachineHealthReportRevision_id_companyId_key" ON "MachineHealthReportRevision"("id","companyId");

CREATE TABLE "MachineHealthReportReview" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "companyId" UUID NOT NULL,
  "reportId" UUID NOT NULL,
  "revision" INTEGER NOT NULL,
  "contentHash" VARCHAR(64) NOT NULL,
  "decision" VARCHAR(30) NOT NULL,
  "notes" VARCHAR(1000) NOT NULL,
  "reviewerPrincipalId" UUID NOT NULL,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT "MachineHealthReportReview_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MachineHealthReportReview_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "MachineHealthReportReview_reportId_companyId_fkey" FOREIGN KEY ("reportId","companyId") REFERENCES "MachineHealthReport"("id","companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "MachineHealthReportReview_decision_check" CHECK ("decision" IN ('ACCEPTED','RETURNED','REINSPECTION_REQUIRED'))
);
CREATE INDEX "MachineHealthReportReview_company_report_revision_idx" ON "MachineHealthReportReview"("companyId","reportId","revision");

CREATE TABLE "MachineDamageReport" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "companyId" UUID NOT NULL,
  "machineId" UUID NOT NULL,
  "departmentId" UUID NOT NULL,
  "siteId" UUID NOT NULL,
  "projectId" UUID NOT NULL,
  "healthReportId" UUID,
  "itemKey" VARCHAR(120),
  "severity" VARCHAR(20) NOT NULL,
  "description" VARCHAR(2000) NOT NULL,
  "immediateAction" VARCHAR(1000),
  "photoDocumentIds" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
  "observedAt" TIMESTAMPTZ,
  "serverRecordedAt" TIMESTAMPTZ NOT NULL,
  "reportedByEmployeeId" UUID NOT NULL,
  "reportedByPrincipalId" UUID NOT NULL,
  "status" VARCHAR(30) NOT NULL DEFAULT 'OPEN',
  "correctiveActionId" UUID,
  "idempotencyKey" VARCHAR(80) NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT "MachineDamageReport_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MachineDamageReport_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "MachineDamageReport_machineId_companyId_fkey" FOREIGN KEY ("machineId","companyId") REFERENCES "Machine"("id","companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "MachineDamageReport_severity_check" CHECK ("severity" IN ('LOW','MEDIUM','HIGH','CRITICAL')),
  CONSTRAINT "MachineDamageReport_status_check" CHECK ("status" IN ('OPEN','RECTIFICATION_SUBMITTED','VERIFIED_CLOSED','ESCALATED'))
);
CREATE UNIQUE INDEX "MachineDamageReport_companyId_idempotencyKey_key" ON "MachineDamageReport"("companyId","idempotencyKey");
CREATE UNIQUE INDEX "MachineDamageReport_id_companyId_key" ON "MachineDamageReport"("id","companyId");
CREATE INDEX "MachineDamageReport_company_machine_status_idx" ON "MachineDamageReport"("companyId","machineId","status");
CREATE INDEX "MachineDamageReport_company_site_status_idx" ON "MachineDamageReport"("companyId","siteId","status");

CREATE TABLE "MachineSafetyHold" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "companyId" UUID NOT NULL,
  "machineId" UUID NOT NULL,
  "siteId" UUID NOT NULL,
  "projectId" UUID NOT NULL,
  "source" VARCHAR(40) NOT NULL,
  "findingKey" VARCHAR(160),
  "damageReportId" UUID,
  "healthReportId" UUID,
  "reportRevision" INTEGER,
  "itemKey" VARCHAR(120),
  "provisional" BOOLEAN NOT NULL DEFAULT FALSE,
  "reason" VARCHAR(1000) NOT NULL,
  "appliedByPrincipalId" UUID,
  "appliedAt" TIMESTAMPTZ NOT NULL,
  "status" "MachineSafetyHoldStatus" NOT NULL DEFAULT 'ACTIVE',
  "releasedByPrincipalId" UUID,
  "releasedAt" TIMESTAMPTZ,
  "releaseReason" VARCHAR(1000),
  "version" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT "MachineSafetyHold_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MachineSafetyHold_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "MachineSafetyHold_machineId_companyId_fkey" FOREIGN KEY ("machineId","companyId") REFERENCES "Machine"("id","companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "MachineSafetyHold_source_check" CHECK ("source" IN ('AUTOMATIC_CRITICAL_FINDING','MANUAL'))
);
CREATE UNIQUE INDEX "MachineSafetyHold_id_companyId_key" ON "MachineSafetyHold"("id","companyId");
CREATE INDEX "MachineSafetyHold_company_machine_status_idx" ON "MachineSafetyHold"("companyId","machineId","status");
CREATE INDEX "MachineSafetyHold_company_site_status_idx" ON "MachineSafetyHold"("companyId","siteId","status");
-- Retry-safe dedup: one ACTIVE automatic hold per stable finding identity.
CREATE UNIQUE INDEX "MachineSafetyHold_active_finding_once"
  ON "MachineSafetyHold"("companyId","machineId","findingKey") WHERE "status" = 'ACTIVE' AND "findingKey" IS NOT NULL;

CREATE TABLE "MachinePlacement" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "companyId" UUID NOT NULL,
  "machineId" UUID NOT NULL,
  "siteId" UUID NOT NULL,
  "projectId" UUID NOT NULL,
  "kind" VARCHAR(20) NOT NULL,
  "locationDescription" VARCHAR(500),
  "workshopReference" VARCHAR(200),
  "reason" VARCHAR(1000) NOT NULL,
  "damageReportId" UUID,
  "safetyHoldId" UUID,
  "healthReportId" UUID,
  "responsibleEmployeeId" UUID,
  "photoDocumentIds" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
  "expectedReturnAt" DATE,
  "status" "MachinePlacementStatus" NOT NULL DEFAULT 'OPEN',
  "placedByPrincipalId" UUID NOT NULL,
  "placedAt" TIMESTAMPTZ NOT NULL,
  "closedByPrincipalId" UUID,
  "closedAt" TIMESTAMPTZ,
  "actualReturnAt" TIMESTAMPTZ,
  "closeNotes" VARCHAR(1000),
  "idempotencyKey" VARCHAR(80) NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT "MachinePlacement_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MachinePlacement_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "MachinePlacement_machineId_companyId_fkey" FOREIGN KEY ("machineId","companyId") REFERENCES "Machine"("id","companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "MachinePlacement_kind_check" CHECK ("kind" IN ('GARAGE','WORKSHOP','OFFSITE'))
);
CREATE UNIQUE INDEX "MachinePlacement_companyId_idempotencyKey_key" ON "MachinePlacement"("companyId","idempotencyKey");
CREATE UNIQUE INDEX "MachinePlacement_id_companyId_key" ON "MachinePlacement"("id","companyId");
CREATE INDEX "MachinePlacement_company_machine_status_idx" ON "MachinePlacement"("companyId","machineId","status");
CREATE INDEX "MachinePlacement_company_site_status_idx" ON "MachinePlacement"("companyId","siteId","status");
-- At most one open placement per machine — a machine is in one place.
CREATE UNIQUE INDEX "MachinePlacement_one_open_per_machine"
  ON "MachinePlacement"("companyId","machineId") WHERE "status" = 'OPEN';

-- Report code sequence entity (MIR-xxxxx) — allocated at first submission,
-- permanent like machine codes.
ALTER TYPE "SequenceEntityKey" ADD VALUE 'MACHINE_HEALTH_REPORT';
