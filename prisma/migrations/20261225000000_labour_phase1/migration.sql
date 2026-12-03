-- Labour Management Phase 1 (additive):
--   Contractor (company-scoped contractor/subcontractor registry)
--   LabourEngagement (time-bounded site engagement; history-preserving)
--   LabourProfile (restricted personal details, 1:1 with Employee)
--   LabourCardCounter + LabourCard (printed Labour ID + QR state)
--   Labour operation catalogue keys
--
-- Partial unique indexes enforce at most one ACTIVE engagement per
-- (company, employee, site) and one ACTIVE card per (company, employee).

-- CreateEnum
CREATE TYPE "LabourEngagementSource" AS ENUM ('INDIVIDUAL', 'CONTRACTOR', 'SUBCONTRACTOR');
CREATE TYPE "LabourEngagementStatus" AS ENUM ('ACTIVE', 'ENDED');
CREATE TYPE "LabourSkillCategory" AS ENUM ('SKILLED', 'UNSKILLED', 'ALL_ROUNDER');
CREATE TYPE "ContractorType" AS ENUM ('CONTRACTOR', 'SUBCONTRACTOR');
CREATE TYPE "LabourCardStatus" AS ENUM ('ACTIVE', 'REVOKED', 'REPLACED');
CREATE TYPE "LabourGender" AS ENUM ('MALE', 'FEMALE', 'OTHER', 'PREFER_NOT_SAY');

-- CreateTable
CREATE TABLE "Contractor" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "code" VARCHAR(40) NOT NULL,
    "name" VARCHAR(200) NOT NULL,
    "type" "ContractorType" NOT NULL,
    "parentContractorId" UUID,
    "workOrderRef" VARCHAR(120),
    "contactName" VARCHAR(150),
    "contactPhone" VARCHAR(20),
    "status" "OrgNodeStatus" NOT NULL DEFAULT 'ACTIVE',
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "Contractor_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "LabourEngagement" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "employeeId" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "siteId" UUID NOT NULL,
    "departmentId" UUID,
    "source" "LabourEngagementSource" NOT NULL,
    "contractorId" UUID,
    "skillCategory" "LabourSkillCategory" NOT NULL DEFAULT 'UNSKILLED',
    "skillLevel" VARCHAR(50),
    "tradeCategory" VARCHAR(100),
    "jobRole" VARCHAR(150),
    "supervisorEmployeeId" UUID,
    "workAssignmentNote" VARCHAR(500),
    "responsiblePiEmployeeId" UUID,
    "joiningDate" DATE NOT NULL,
    "startedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" TIMESTAMPTZ,
    "endReason" VARCHAR(40),
    "status" "LabourEngagementStatus" NOT NULL DEFAULT 'ACTIVE',
    "fitnessStatus" VARCHAR(10),
    "fitnessUntil" DATE,
    "version" INTEGER NOT NULL DEFAULT 0,
    "idempotencyKey" VARCHAR(80),
    "createdByPrincipalId" UUID,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "LabourEngagement_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "LabourProfile" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "employeeId" UUID NOT NULL,
    "dateOfBirth" DATE,
    "gender" "LabourGender",
    "bloodGroup" VARCHAR(5),
    "currentAddress" VARCHAR(500),
    "permanentAddress" VARCHAR(500),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "LabourProfile_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "LabourCardCounter" (
    "companyId" UUID NOT NULL,
    "nextSerialNo" BIGINT NOT NULL DEFAULT 1,

    CONSTRAINT "LabourCardCounter_pkey" PRIMARY KEY ("companyId")
);

CREATE TABLE "LabourCard" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "employeeId" UUID NOT NULL,
    "cardSerialNo" VARCHAR(20) NOT NULL,
    "qrValue" VARCHAR(80) NOT NULL,
    "status" "LabourCardStatus" NOT NULL DEFAULT 'ACTIVE',
    "issuedByPrincipalId" UUID,
    "issuedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "replacedByCardId" UUID,
    "revokedAt" TIMESTAMPTZ,
    "revokeReason" VARCHAR(255),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "LabourCard_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Contractor_companyId_status_type_idx" ON "Contractor"("companyId", "status", "type");
CREATE UNIQUE INDEX "Contractor_companyId_code_key" ON "Contractor"("companyId", "code");
CREATE UNIQUE INDEX "Contractor_id_companyId_key" ON "Contractor"("id", "companyId");

CREATE INDEX "LabourEngagement_companyId_employeeId_endedAt_idx" ON "LabourEngagement"("companyId", "employeeId", "endedAt");
CREATE INDEX "LabourEngagement_companyId_siteId_status_id_idx" ON "LabourEngagement"("companyId", "siteId", "status", "id");
CREATE INDEX "LabourEngagement_companyId_projectId_status_id_idx" ON "LabourEngagement"("companyId", "projectId", "status", "id");
CREATE INDEX "LabourEngagement_companyId_contractorId_idx" ON "LabourEngagement"("companyId", "contractorId");
CREATE UNIQUE INDEX "LabourEngagement_id_companyId_key" ON "LabourEngagement"("id", "companyId");
CREATE UNIQUE INDEX "LabourEngagement_companyId_createdByPrincipalId_idempotency_key" ON "LabourEngagement"("companyId", "createdByPrincipalId", "idempotencyKey");

CREATE UNIQUE INDEX "LabourProfile_employeeId_companyId_key" ON "LabourProfile"("employeeId", "companyId");
CREATE UNIQUE INDEX "LabourProfile_id_companyId_key" ON "LabourProfile"("id", "companyId");

CREATE INDEX "LabourCard_companyId_employeeId_status_idx" ON "LabourCard"("companyId", "employeeId", "status");
CREATE UNIQUE INDEX "LabourCard_companyId_cardSerialNo_key" ON "LabourCard"("companyId", "cardSerialNo");
CREATE UNIQUE INDEX "LabourCard_id_companyId_key" ON "LabourCard"("id", "companyId");
CREATE UNIQUE INDEX "LabourCard_qrValue_key" ON "LabourCard"("qrValue");

-- Partial unique: one ACTIVE engagement per (company, employee, site)
CREATE UNIQUE INDEX "LabourEngagement_one_active_per_site"
  ON "LabourEngagement"("companyId", "employeeId", "siteId")
  WHERE "status" = 'ACTIVE';

-- Partial unique: one ACTIVE card per (company, employee)
CREATE UNIQUE INDEX "LabourCard_one_active_per_employee"
  ON "LabourCard"("companyId", "employeeId")
  WHERE "status" = 'ACTIVE';

-- AddForeignKey
ALTER TABLE "Contractor" ADD CONSTRAINT "Contractor_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Contractor" ADD CONSTRAINT "Contractor_parentContractorId_companyId_fkey" FOREIGN KEY ("parentContractorId", "companyId") REFERENCES "Contractor"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "LabourEngagement" ADD CONSTRAINT "LabourEngagement_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "LabourEngagement" ADD CONSTRAINT "LabourEngagement_employeeId_companyId_fkey" FOREIGN KEY ("employeeId", "companyId") REFERENCES "Employee"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "LabourEngagement" ADD CONSTRAINT "LabourEngagement_projectId_companyId_fkey" FOREIGN KEY ("projectId", "companyId") REFERENCES "Project"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "LabourEngagement" ADD CONSTRAINT "LabourEngagement_siteId_companyId_fkey" FOREIGN KEY ("siteId", "companyId") REFERENCES "Site"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "LabourEngagement" ADD CONSTRAINT "LabourEngagement_departmentId_companyId_fkey" FOREIGN KEY ("departmentId", "companyId") REFERENCES "Department"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "LabourEngagement" ADD CONSTRAINT "LabourEngagement_contractorId_companyId_fkey" FOREIGN KEY ("contractorId", "companyId") REFERENCES "Contractor"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "LabourEngagement" ADD CONSTRAINT "LabourEngagement_supervisorEmployeeId_companyId_fkey" FOREIGN KEY ("supervisorEmployeeId", "companyId") REFERENCES "Employee"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "LabourEngagement" ADD CONSTRAINT "LabourEngagement_responsiblePiEmployeeId_companyId_fkey" FOREIGN KEY ("responsiblePiEmployeeId", "companyId") REFERENCES "Employee"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "LabourProfile" ADD CONSTRAINT "LabourProfile_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "LabourProfile" ADD CONSTRAINT "LabourProfile_employeeId_companyId_fkey" FOREIGN KEY ("employeeId", "companyId") REFERENCES "Employee"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "LabourCardCounter" ADD CONSTRAINT "LabourCardCounter_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "LabourCard" ADD CONSTRAINT "LabourCard_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "LabourCard" ADD CONSTRAINT "LabourCard_employeeId_companyId_fkey" FOREIGN KEY ("employeeId", "companyId") REFERENCES "Employee"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Labour operation catalogue entries.
-- View/create ops stay leadershipInheritable like existing LABOUR_* keys;
-- card issuance, contractor linkage, QR scan, and restricted PII access are
-- non-inheritable and require an explicit per-employee/dept grant.
-- LABOUR_CONTRACTOR_MANAGE is company/head-office scoped only.
INSERT INTO "OperationCatalogueEntry"("key","domain","name","description","sensitive","appliesTo","leadershipInheritable") VALUES
('LABOUR_CONTRACTOR_LINK','LABOUR','Link labour to contractor','Link a registered worker to a contractor or subcontractor on a site engagement',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE),
('LABOUR_CARD_ISSUE','LABOUR','Issue labour card','Issue, reissue, or revoke a labour ID card with QR',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE),
('LABOUR_QR_SCAN','LABOUR','Scan labour QR','Scan a labour card QR to retrieve safe worker details in scope',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE),
('LABOUR_CONTRACTOR_MANAGE','LABOUR','Manage contractor registry','Create and maintain company contractor/subcontractor registry records',FALSE,ARRAY['COMPANY','HEAD_OFFICE']::"ScopeType"[],FALSE),
('LABOUR_SENSITIVE_VIEW','LABOUR','View restricted labour details','View restricted labour profile data (DOB, address, emergency contacts, fitness detail)',TRUE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE)
ON CONFLICT ("key") DO NOTHING;
