-- Phase 2A Safety Module: Core Field Safety (Hazards, Incidents & Near-Miss, Inspections, CAPA)
-- Plus Phase 2A OperationCatalogueEntry keys.

CREATE TYPE "SafetySeverity" AS ENUM ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL');
CREATE TYPE "SafetyHazardStatus" AS ENUM ('OPEN', 'UNDER_REVIEW', 'MITIGATED', 'CLOSED');
CREATE TYPE "SafetyIncidentType" AS ENUM ('INCIDENT', 'NEAR_MISS');
CREATE TYPE "SafetyIncidentStatus" AS ENUM ('REPORTED', 'INVESTIGATING', 'UNDER_REVIEW', 'CLOSED');
CREATE TYPE "SafetyInspectionStatus" AS ENUM ('DRAFT', 'IN_PROGRESS', 'SUBMITTED', 'REVIEWED', 'CLOSED');
CREATE TYPE "SafetyInspectionItemResult" AS ENUM ('PASS', 'FAIL', 'NA');
CREATE TYPE "SafetyCapaStatus" AS ENUM ('OPEN', 'ASSIGNED', 'IN_PROGRESS', 'PENDING_VERIFICATION', 'VERIFIED', 'CLOSED', 'ESCALATED');

CREATE TABLE "SafetyHazard" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "companyId" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "siteId" UUID NOT NULL,
    "title" VARCHAR(200) NOT NULL,
    "description" VARCHAR(2000) NOT NULL,
    "location" VARCHAR(200),
    "category" VARCHAR(80),
    "severity" "SafetySeverity" NOT NULL DEFAULT 'MEDIUM',
    "status" "SafetyHazardStatus" NOT NULL DEFAULT 'OPEN',
    "reportedByPrincipalId" UUID NOT NULL,
    "reportedByEmployeeId" UUID,
    "reviewedByPrincipalId" UUID,
    "reviewedAt" TIMESTAMPTZ,
    "reviewNotes" VARCHAR(1000),
    "closedByPrincipalId" UUID,
    "closedAt" TIMESTAMPTZ,
    "closureNotes" VARCHAR(1000),
    "documentIds" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
    "idempotencyKey" VARCHAR(80) NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SafetyHazard_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SafetyHazard_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SafetyHazard_projectId_companyId_fkey" FOREIGN KEY ("projectId", "companyId") REFERENCES "Project"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SafetyHazard_siteId_companyId_fkey" FOREIGN KEY ("siteId", "companyId") REFERENCES "Site"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "SafetyHazard_id_companyId_key" ON "SafetyHazard"("id", "companyId");
CREATE UNIQUE INDEX "SafetyHazard_companyId_reportedByPrincipalId_idempotencyKey_key" ON "SafetyHazard"("companyId", "reportedByPrincipalId", "idempotencyKey");
CREATE INDEX "SafetyHazard_companyId_siteId_status_id_idx" ON "SafetyHazard"("companyId", "siteId", "status", "id");
CREATE INDEX "SafetyHazard_companyId_projectId_status_id_idx" ON "SafetyHazard"("companyId", "projectId", "status", "id");

CREATE TABLE "SafetyIncident" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "companyId" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "siteId" UUID NOT NULL,
    "type" "SafetyIncidentType" NOT NULL DEFAULT 'INCIDENT',
    "title" VARCHAR(200) NOT NULL,
    "description" VARCHAR(2000) NOT NULL,
    "location" VARCHAR(200),
    "occurredAt" TIMESTAMPTZ NOT NULL,
    "severity" "SafetySeverity" NOT NULL DEFAULT 'MEDIUM',
    "injuredCount" INTEGER NOT NULL DEFAULT 0,
    "status" "SafetyIncidentStatus" NOT NULL DEFAULT 'REPORTED',
    "reportedByPrincipalId" UUID NOT NULL,
    "reportedByEmployeeId" UUID,
    "investigatedByPrincipalId" UUID,
    "investigatedAt" TIMESTAMPTZ,
    "rootCause" VARCHAR(2000),
    "immediateAction" VARCHAR(1000),
    "reviewedByPrincipalId" UUID,
    "reviewedAt" TIMESTAMPTZ,
    "reviewNotes" VARCHAR(1000),
    "closedByPrincipalId" UUID,
    "closedAt" TIMESTAMPTZ,
    "closureNotes" VARCHAR(1000),
    "documentIds" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
    "idempotencyKey" VARCHAR(80) NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SafetyIncident_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SafetyIncident_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SafetyIncident_projectId_companyId_fkey" FOREIGN KEY ("projectId", "companyId") REFERENCES "Project"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SafetyIncident_siteId_companyId_fkey" FOREIGN KEY ("siteId", "companyId") REFERENCES "Site"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "SafetyIncident_id_companyId_key" ON "SafetyIncident"("id", "companyId");
CREATE UNIQUE INDEX "SafetyIncident_companyId_reportedByPrincipalId_idempotencyKey_key" ON "SafetyIncident"("companyId", "reportedByPrincipalId", "idempotencyKey");
CREATE INDEX "SafetyIncident_companyId_siteId_status_id_idx" ON "SafetyIncident"("companyId", "siteId", "status", "id");
CREATE INDEX "SafetyIncident_companyId_projectId_type_status_idx" ON "SafetyIncident"("companyId", "projectId", "type", "status");

CREATE TABLE "SafetyInspection" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "companyId" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "siteId" UUID NOT NULL,
    "title" VARCHAR(200) NOT NULL,
    "inspectionType" VARCHAR(80) NOT NULL,
    "scheduledDate" VARCHAR(10),
    "conductedAt" TIMESTAMPTZ,
    "status" "SafetyInspectionStatus" NOT NULL DEFAULT 'DRAFT',
    "overallScore" INTEGER,
    "summary" VARCHAR(2000),
    "createdByPrincipalId" UUID NOT NULL,
    "conductedByPrincipalId" UUID,
    "reviewedByPrincipalId" UUID,
    "reviewedAt" TIMESTAMPTZ,
    "reviewNotes" VARCHAR(1000),
    "closedByPrincipalId" UUID,
    "closedAt" TIMESTAMPTZ,
    "documentIds" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
    "idempotencyKey" VARCHAR(80) NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SafetyInspection_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SafetyInspection_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SafetyInspection_projectId_companyId_fkey" FOREIGN KEY ("projectId", "companyId") REFERENCES "Project"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SafetyInspection_siteId_companyId_fkey" FOREIGN KEY ("siteId", "companyId") REFERENCES "Site"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "SafetyInspection_id_companyId_key" ON "SafetyInspection"("id", "companyId");
CREATE UNIQUE INDEX "SafetyInspection_companyId_createdByPrincipalId_idempotencyKey_key" ON "SafetyInspection"("companyId", "createdByPrincipalId", "idempotencyKey");
CREATE INDEX "SafetyInspection_companyId_siteId_status_id_idx" ON "SafetyInspection"("companyId", "siteId", "status", "id");
CREATE INDEX "SafetyInspection_companyId_projectId_status_id_idx" ON "SafetyInspection"("companyId", "projectId", "status", "id");

CREATE TABLE "SafetyInspectionItem" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "companyId" UUID NOT NULL,
    "inspectionId" UUID NOT NULL,
    "lineNo" INTEGER NOT NULL,
    "title" VARCHAR(200) NOT NULL,
    "category" VARCHAR(80),
    "result" "SafetyInspectionItemResult" NOT NULL DEFAULT 'NA',
    "remarks" VARCHAR(1000),
    "documentId" UUID,
    CONSTRAINT "SafetyInspectionItem_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SafetyInspectionItem_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SafetyInspectionItem_inspectionId_companyId_fkey" FOREIGN KEY ("inspectionId", "companyId") REFERENCES "SafetyInspection"("id", "companyId") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "SafetyInspectionItem_inspectionId_lineNo_key" ON "SafetyInspectionItem"("inspectionId", "lineNo");
CREATE UNIQUE INDEX "SafetyInspectionItem_id_companyId_key" ON "SafetyInspectionItem"("id", "companyId");

CREATE TABLE "SafetyCorrectiveAction" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "companyId" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "siteId" UUID NOT NULL,
    "hazardId" UUID,
    "incidentId" UUID,
    "inspectionId" UUID,
    "title" VARCHAR(200) NOT NULL,
    "description" VARCHAR(2000) NOT NULL,
    "priority" "SafetySeverity" NOT NULL DEFAULT 'MEDIUM',
    "status" "SafetyCapaStatus" NOT NULL DEFAULT 'OPEN',
    "dueDate" VARCHAR(10),
    "createdByPrincipalId" UUID NOT NULL,
    "assignedToEmployeeId" UUID,
    "assignedByPrincipalId" UUID,
    "assignedAt" TIMESTAMPTZ,
    "actionTaken" VARCHAR(2000),
    "completedAt" TIMESTAMPTZ,
    "verifiedByPrincipalId" UUID,
    "verifiedAt" TIMESTAMPTZ,
    "verificationNotes" VARCHAR(1000),
    "closedByPrincipalId" UUID,
    "closedAt" TIMESTAMPTZ,
    "escalatedByPrincipalId" UUID,
    "escalatedAt" TIMESTAMPTZ,
    "escalationReason" VARCHAR(1000),
    "documentIds" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
    "idempotencyKey" VARCHAR(80) NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SafetyCorrectiveAction_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SafetyCorrectiveAction_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SafetyCorrectiveAction_projectId_companyId_fkey" FOREIGN KEY ("projectId", "companyId") REFERENCES "Project"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SafetyCorrectiveAction_siteId_companyId_fkey" FOREIGN KEY ("siteId", "companyId") REFERENCES "Site"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SafetyCorrectiveAction_hazardId_companyId_fkey" FOREIGN KEY ("hazardId", "companyId") REFERENCES "SafetyHazard"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SafetyCorrectiveAction_incidentId_companyId_fkey" FOREIGN KEY ("incidentId", "companyId") REFERENCES "SafetyIncident"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SafetyCorrectiveAction_inspectionId_companyId_fkey" FOREIGN KEY ("inspectionId", "companyId") REFERENCES "SafetyInspection"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "SafetyCorrectiveAction_id_companyId_key" ON "SafetyCorrectiveAction"("id", "companyId");
CREATE UNIQUE INDEX "SafetyCorrectiveAction_companyId_createdByPrincipalId_idempotencyKey_key" ON "SafetyCorrectiveAction"("companyId", "createdByPrincipalId", "idempotencyKey");
CREATE INDEX "SafetyCorrectiveAction_companyId_siteId_status_id_idx" ON "SafetyCorrectiveAction"("companyId", "siteId", "status", "id");
CREATE INDEX "SafetyCorrectiveAction_companyId_projectId_status_id_idx" ON "SafetyCorrectiveAction"("companyId", "projectId", "status", "id");
CREATE INDEX "SafetyCorrectiveAction_companyId_assignedToEmployeeId_status_idx" ON "SafetyCorrectiveAction"("companyId", "assignedToEmployeeId", "status");

-- Phase 2A Safety Operation Catalogue entries (review/investigate/close default leadershipInheritable=FALSE)
INSERT INTO "OperationCatalogueEntry"("key","domain","name","description","sensitive","appliesTo","leadershipInheritable") VALUES
('SAFETY_HAZARD_REVIEW','SAFETY','Review hazard','Review a reported site hazard and transition status',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE),
('SAFETY_NEAR_MISS_REPORT','SAFETY','Report near miss','Report a safety near-miss event at site or project',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
('SAFETY_INCIDENT_INVESTIGATE','SAFETY','Investigate incident','Record root cause and immediate actions for an incident',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE),
('SAFETY_INCIDENT_REVIEW','SAFETY','Review incident','Review an investigated safety incident',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE),
('SAFETY_INCIDENT_CLOSE','SAFETY','Close incident','Close a reviewed safety incident',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE),
('SAFETY_INSPECTION_CONDUCT','SAFETY','Conduct safety inspection','Fill checklist items and conduct a site safety inspection',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
('SAFETY_INSPECTION_REVIEW','SAFETY','Review safety inspection','Review a submitted safety inspection',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE),
('SAFETY_INSPECTION_CLOSE','SAFETY','Close safety inspection','Close a reviewed safety inspection',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE),
('SAFETY_CORRECTIVE_ACTION_CREATE','SAFETY','Create corrective action','Create a safety CAPA item',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
('SAFETY_CORRECTIVE_ACTION_UPDATE','SAFETY','Update corrective action','Update corrective action progress and action taken',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
('SAFETY_CORRECTIVE_ACTION_ESCALATE','SAFETY','Escalate corrective action','Escalate an overdue or blocked corrective action',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE)
ON CONFLICT ("key") DO NOTHING;
