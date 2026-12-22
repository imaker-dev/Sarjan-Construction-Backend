-- CreateEnum
CREATE TYPE "MachineryProviderRole" AS ENUM ('SUPPLIER', 'RENTAL_VENDOR', 'CLIENT', 'OTHER_PROVIDER');

-- CreateEnum
CREATE TYPE "MachineOwnershipType" AS ENUM ('COMPANY_OWNED', 'RENTED', 'CLIENT_PROVIDED', 'SUBCONTRACTOR_PROVIDED');

-- CreateEnum
CREATE TYPE "MachineStatus" AS ENUM ('DRAFT', 'SUBMITTED', 'UNDER_REVIEW', 'RETURNED', 'REGISTERED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "MachineRegisterState" AS ENUM ('ACTIVE_ENTRY', 'DEACTIVATED_ENTRY', 'RETIRED');

-- CreateEnum
CREATE TYPE "MachineEnergyType" AS ENUM ('DIESEL', 'PETROL', 'ELECTRIC', 'HYBRID', 'CNG', 'MANUAL', 'OTHER', 'NONE');

-- CreateEnum
CREATE TYPE "MachineCondition" AS ENUM ('NEW', 'GOOD', 'FAIR', 'POOR', 'DAMAGED');

-- CreateEnum
CREATE TYPE "MachineBillingBasis" AS ENUM ('HOURLY', 'DAILY', 'WEEKLY', 'MONTHLY', 'PER_KM', 'PER_TRIP', 'LUMPSUM');

-- CreateEnum
CREATE TYPE "MachineResponsibility" AS ENUM ('OWNER', 'VENDOR', 'SHARED', 'NA');

-- CreateEnum
CREATE TYPE "MachineReceiptSource" AS ENUM ('PURCHASE', 'RENTAL_START', 'CLIENT_HANDOVER', 'TRANSFER_IN', 'EXISTING_ASSET', 'OTHER');

-- CreateEnum
CREATE TYPE "MachineSubmissionOutcome" AS ENUM ('PENDING', 'RETURNED', 'REGISTERED');

-- CreateEnum
CREATE TYPE "MachineEventType" AS ENUM ('CREATED', 'UPDATED', 'CATEGORY_REPINED', 'PHOTOS_CHANGED', 'DOCUMENT_ATTACHED', 'DOCUMENT_UPDATED', 'DOCUMENT_VERIFIED', 'DOCUMENT_REJECTED', 'SUBMITTED', 'REVIEW_STARTED', 'RETURNED', 'RESUBMITTED', 'REGISTERED', 'CANCELLED', 'REGISTER_STATE_CHANGED', 'QR_ISSUED', 'QR_REISSUED', 'QR_REVOKED');

-- CreateEnum
CREATE TYPE "MachineryCategoryStatus" AS ENUM ('DRAFT', 'PUBLISHED', 'ARCHIVED');

-- AlterEnum
ALTER TYPE "SequenceEntityKey" ADD VALUE 'MACHINE';

-- CreateTable
CREATE TABLE "MachineryProvider" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "code" VARCHAR(40) NOT NULL,
    "name" VARCHAR(200) NOT NULL,
    "roles" "MachineryProviderRole"[] DEFAULT ARRAY[]::"MachineryProviderRole"[],
    "contractorId" UUID,
    "contactName" VARCHAR(150),
    "contactPhone" VARCHAR(20),
    "contactEmail" VARCHAR(200),
    "address" VARCHAR(500),
    "city" VARCHAR(100),
    "state" VARCHAR(100),
    "pincode" VARCHAR(12),
    "gstNumber" VARCHAR(20),
    "panNumber" VARCHAR(20),
    "status" "OrgNodeStatus" NOT NULL DEFAULT 'ACTIVE',
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "MachineryProvider_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MachineryDocumentType" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "key" VARCHAR(80) NOT NULL,
    "name" VARCHAR(200) NOT NULL,
    "description" VARCHAR(1000),
    "requiresExpiry" BOOLEAN NOT NULL DEFAULT false,
    "requiresVerification" BOOLEAN NOT NULL DEFAULT false,
    "sensitive" BOOLEAN NOT NULL DEFAULT false,
    "sensitiveOperationKey" VARCHAR(120),
    "status" "OrgNodeStatus" NOT NULL DEFAULT 'ACTIVE',
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "MachineryDocumentType_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MachineryCategory" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "key" VARCHAR(80) NOT NULL,
    "name" VARCHAR(200) NOT NULL,
    "description" VARCHAR(1000),
    "descriptor" JSONB NOT NULL DEFAULT '{}',
    "reviewPolicy" JSONB NOT NULL DEFAULT '{}',
    "status" "MachineryCategoryStatus" NOT NULL DEFAULT 'DRAFT',
    "latestRevision" INTEGER NOT NULL DEFAULT 0,
    "currentVersionId" UUID,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "MachineryCategory_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MachineryCategoryVersion" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "categoryId" UUID NOT NULL,
    "revision" INTEGER NOT NULL,
    "descriptor" JSONB NOT NULL,
    "reviewPolicy" JSONB NOT NULL,
    "publishedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedByPrincipalId" UUID,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MachineryCategoryVersion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Machine" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "code" VARCHAR(40) NOT NULL,
    "departmentId" UUID NOT NULL,
    "siteId" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "categoryId" UUID NOT NULL,
    "categoryRevision" INTEGER NOT NULL,
    "ownershipType" "MachineOwnershipType" NOT NULL,
    "name" VARCHAR(200) NOT NULL,
    "subcategory" VARCHAR(120),
    "description" VARCHAR(1000),
    "manufacturer" VARCHAR(150),
    "model" VARCHAR(150),
    "manufacturingYear" INTEGER,
    "serialNumber" VARCHAR(120),
    "registrationNumber" VARCHAR(60),
    "engineNumber" VARCHAR(120),
    "chassisNumber" VARCHAR(120),
    "vendorEquipmentRef" VARCHAR(120),
    "specifications" JSONB,
    "capacityValue" DECIMAL(14,3),
    "capacityUnit" VARCHAR(20),
    "ratedPowerValue" DECIMAL(14,3),
    "ratedPowerUnit" VARCHAR(20),
    "energyType" "MachineEnergyType",
    "tankCapacityLitres" DECIMAL(10,2),
    "hasHourMeter" BOOLEAN,
    "hasOdometer" BOOLEAN,
    "initialHourMeterReading" DECIMAL(12,2),
    "initialOdometerReading" DECIMAL(12,2),
    "readingAt" TIMESTAMPTZ,
    "workArea" VARCHAR(120),
    "zone" VARCHAR(120),
    "storageLocation" VARCHAR(120),
    "plannedArrivalAt" DATE,
    "receivedAt" DATE,
    "receiptSource" "MachineReceiptSource",
    "receiptReference" VARCHAR(120),
    "initialCondition" "MachineCondition",
    "observedDamage" VARCHAR(1000),
    "conditionRemarks" VARCHAR(1000),
    "receivedByEmployeeId" UUID,
    "purchaseDate" DATE,
    "supplierId" UUID,
    "invoiceNumber" VARCHAR(80),
    "purchaseAmount" DECIMAL(18,2),
    "purchaseCurrency" VARCHAR(3),
    "assetAccountingRef" VARCHAR(120),
    "warrantyStart" DATE,
    "warrantyEnd" DATE,
    "serviceContact" VARCHAR(200),
    "rentalVendorId" UUID,
    "agreementReference" VARCHAR(120),
    "agreementStart" DATE,
    "agreementEnd" DATE,
    "rateAmount" DECIMAL(18,2),
    "rateCurrency" VARCHAR(3),
    "billingBasis" "MachineBillingBasis",
    "minimumBillingQuantity" DECIMAL(12,2),
    "minimumBillingUnit" VARCHAR(40),
    "overtimeTerms" VARCHAR(500),
    "mobilizationCharge" DECIMAL(18,2),
    "demobilizationCharge" DECIMAL(18,2),
    "depositAmount" DECIMAL(18,2),
    "fuelResponsibility" "MachineResponsibility",
    "operatorResponsibility" "MachineResponsibility",
    "maintenanceResponsibility" "MachineResponsibility",
    "transportResponsibility" "MachineResponsibility",
    "includedOperatingLimits" VARCHAR(1000),
    "providingVendorId" UUID,
    "providingContractorId" UUID,
    "authorizationReference" VARCHAR(120),
    "availabilityStart" DATE,
    "availabilityEnd" DATE,
    "provenanceExplanation" VARCHAR(1000),
    "status" "MachineStatus" NOT NULL DEFAULT 'DRAFT',
    "registerState" "MachineRegisterState",
    "returnReason" VARCHAR(1000),
    "returnCount" INTEGER NOT NULL DEFAULT 0,
    "reviewNotes" VARCHAR(1000),
    "submittedByPrincipalId" UUID,
    "submittedByEmployeeId" UUID,
    "submittedAt" TIMESTAMPTZ,
    "reviewStartedByPrincipalId" UUID,
    "reviewStartedAt" TIMESTAMPTZ,
    "registeredByPrincipalId" UUID,
    "registeredAt" TIMESTAMPTZ,
    "cancelledByPrincipalId" UUID,
    "cancelledAt" TIMESTAMPTZ,
    "cancelReason" VARCHAR(500),
    "version" INTEGER NOT NULL DEFAULT 0,
    "idempotencyKey" VARCHAR(80) NOT NULL,
    "idempotencyFingerprint" VARCHAR(64) NOT NULL,
    "latestSubmissionRevision" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "Machine_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MachineSubmission" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "machineId" UUID NOT NULL,
    "revision" INTEGER NOT NULL,
    "snapshot" JSONB NOT NULL,
    "categoryDescriptorSnapshot" JSONB NOT NULL,
    "reviewPolicySnapshot" JSONB NOT NULL,
    "photosSnapshot" JSONB NOT NULL,
    "documentsSnapshot" JSONB NOT NULL,
    "outcome" "MachineSubmissionOutcome" NOT NULL DEFAULT 'PENDING',
    "submittedByPrincipalId" UUID NOT NULL,
    "submittedByEmployeeId" UUID,
    "submittedAt" TIMESTAMPTZ NOT NULL,
    "decidedByPrincipalId" UUID,
    "decidedAt" TIMESTAMPTZ,
    "decisionReason" VARCHAR(1000),
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MachineSubmission_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MachineEvent" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "machineId" UUID NOT NULL,
    "type" "MachineEventType" NOT NULL,
    "actorPrincipalId" UUID,
    "payload" JSONB NOT NULL,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MachineEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MachinePhoto" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "machineId" UUID NOT NULL,
    "documentId" UUID NOT NULL,
    "isPrimary" BOOLEAN NOT NULL DEFAULT false,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "caption" VARCHAR(300),
    "attachedByPrincipalId" UUID,
    "attachedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MachinePhoto_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MachineDocument" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "machineId" UUID NOT NULL,
    "documentId" UUID NOT NULL,
    "documentTypeId" UUID NOT NULL,
    "documentNumber" VARCHAR(120),
    "issuingAuthority" VARCHAR(200),
    "issueDate" DATE,
    "expiryDate" DATE,
    "verificationStatus" "DocumentVerificationStatus" NOT NULL DEFAULT 'PENDING',
    "verifiedByPrincipalId" UUID,
    "verifiedAt" TIMESTAMPTZ,
    "rejectionReason" VARCHAR(500),
    "remarks" VARCHAR(1000),
    "supersedesId" UUID,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "MachineDocument_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MachineQrCard" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "machineId" UUID NOT NULL,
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

    CONSTRAINT "MachineQrCard_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "MachineryProvider_companyId_status_name_id_idx" ON "MachineryProvider"("companyId", "status", "name", "id");

-- CreateIndex
CREATE UNIQUE INDEX "MachineryProvider_companyId_code_key" ON "MachineryProvider"("companyId", "code");

-- CreateIndex
CREATE UNIQUE INDEX "MachineryProvider_id_companyId_key" ON "MachineryProvider"("id", "companyId");

-- CreateIndex
CREATE INDEX "MachineryDocumentType_companyId_status_key_idx" ON "MachineryDocumentType"("companyId", "status", "key");

-- CreateIndex
CREATE UNIQUE INDEX "MachineryDocumentType_companyId_key_key" ON "MachineryDocumentType"("companyId", "key");

-- CreateIndex
CREATE UNIQUE INDEX "MachineryDocumentType_id_companyId_key" ON "MachineryDocumentType"("id", "companyId");

-- CreateIndex
CREATE INDEX "MachineryCategory_companyId_status_id_idx" ON "MachineryCategory"("companyId", "status", "id");

-- CreateIndex
CREATE UNIQUE INDEX "MachineryCategory_companyId_key_key" ON "MachineryCategory"("companyId", "key");

-- CreateIndex
CREATE UNIQUE INDEX "MachineryCategory_id_companyId_key" ON "MachineryCategory"("id", "companyId");

-- CreateIndex
CREATE INDEX "MachineryCategoryVersion_companyId_categoryId_idx" ON "MachineryCategoryVersion"("companyId", "categoryId");

-- CreateIndex
CREATE UNIQUE INDEX "MachineryCategoryVersion_companyId_categoryId_revision_key" ON "MachineryCategoryVersion"("companyId", "categoryId", "revision");

-- CreateIndex
CREATE UNIQUE INDEX "MachineryCategoryVersion_id_companyId_key" ON "MachineryCategoryVersion"("id", "companyId");

-- CreateIndex
CREATE INDEX "Machine_companyId_status_updatedAt_id_idx" ON "Machine"("companyId", "status", "updatedAt", "id");

-- CreateIndex
CREATE INDEX "Machine_companyId_siteId_status_idx" ON "Machine"("companyId", "siteId", "status");

-- CreateIndex
CREATE INDEX "Machine_companyId_projectId_status_idx" ON "Machine"("companyId", "projectId", "status");

-- CreateIndex
CREATE INDEX "Machine_companyId_departmentId_status_idx" ON "Machine"("companyId", "departmentId", "status");

-- CreateIndex
CREATE INDEX "Machine_companyId_categoryId_idx" ON "Machine"("companyId", "categoryId");

-- CreateIndex
CREATE UNIQUE INDEX "Machine_companyId_code_key" ON "Machine"("companyId", "code");

-- CreateIndex
CREATE UNIQUE INDEX "Machine_companyId_idempotencyKey_key" ON "Machine"("companyId", "idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "Machine_id_companyId_key" ON "Machine"("id", "companyId");

-- CreateIndex
CREATE INDEX "MachineSubmission_companyId_machineId_idx" ON "MachineSubmission"("companyId", "machineId");

-- CreateIndex
CREATE UNIQUE INDEX "MachineSubmission_companyId_machineId_revision_key" ON "MachineSubmission"("companyId", "machineId", "revision");

-- CreateIndex
CREATE UNIQUE INDEX "MachineSubmission_id_companyId_key" ON "MachineSubmission"("id", "companyId");

-- CreateIndex
CREATE INDEX "MachineEvent_companyId_machineId_createdAt_idx" ON "MachineEvent"("companyId", "machineId", "createdAt");

-- CreateIndex
CREATE INDEX "MachinePhoto_companyId_machineId_idx" ON "MachinePhoto"("companyId", "machineId");

-- CreateIndex
CREATE INDEX "MachinePhoto_companyId_documentId_idx" ON "MachinePhoto"("companyId", "documentId");

-- CreateIndex
CREATE UNIQUE INDEX "MachinePhoto_id_companyId_key" ON "MachinePhoto"("id", "companyId");

-- CreateIndex
CREATE UNIQUE INDEX "MachinePhoto_machineId_documentId_key" ON "MachinePhoto"("machineId", "documentId");

-- CreateIndex
CREATE INDEX "MachineDocument_companyId_machineId_idx" ON "MachineDocument"("companyId", "machineId");

-- CreateIndex
CREATE INDEX "MachineDocument_companyId_documentId_idx" ON "MachineDocument"("companyId", "documentId");

-- CreateIndex
CREATE INDEX "MachineDocument_companyId_expiryDate_idx" ON "MachineDocument"("companyId", "expiryDate");

-- CreateIndex
CREATE INDEX "MachineDocument_companyId_verificationStatus_idx" ON "MachineDocument"("companyId", "verificationStatus");

-- CreateIndex
CREATE UNIQUE INDEX "MachineDocument_id_companyId_key" ON "MachineDocument"("id", "companyId");

-- CreateIndex
CREATE INDEX "MachineQrCard_companyId_machineId_idx" ON "MachineQrCard"("companyId", "machineId");

-- CreateIndex
CREATE UNIQUE INDEX "MachineQrCard_companyId_qrValue_key" ON "MachineQrCard"("companyId", "qrValue");

-- CreateIndex
CREATE UNIQUE INDEX "MachineQrCard_id_companyId_key" ON "MachineQrCard"("id", "companyId");

-- AddForeignKey
ALTER TABLE "MachineryProvider" ADD CONSTRAINT "MachineryProvider_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MachineryProvider" ADD CONSTRAINT "MachineryProvider_contractorId_companyId_fkey" FOREIGN KEY ("contractorId", "companyId") REFERENCES "Contractor"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MachineryDocumentType" ADD CONSTRAINT "MachineryDocumentType_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MachineryCategory" ADD CONSTRAINT "MachineryCategory_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MachineryCategoryVersion" ADD CONSTRAINT "MachineryCategoryVersion_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MachineryCategoryVersion" ADD CONSTRAINT "MachineryCategoryVersion_categoryId_companyId_fkey" FOREIGN KEY ("categoryId", "companyId") REFERENCES "MachineryCategory"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MachineryCategoryVersion" ADD CONSTRAINT "MachineryCategoryVersion_publishedByPrincipalId_fkey" FOREIGN KEY ("publishedByPrincipalId") REFERENCES "Principal"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Machine" ADD CONSTRAINT "Machine_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Machine" ADD CONSTRAINT "Machine_departmentId_companyId_fkey" FOREIGN KEY ("departmentId", "companyId") REFERENCES "Department"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Machine" ADD CONSTRAINT "Machine_siteId_companyId_fkey" FOREIGN KEY ("siteId", "companyId") REFERENCES "Site"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Machine" ADD CONSTRAINT "Machine_projectId_companyId_fkey" FOREIGN KEY ("projectId", "companyId") REFERENCES "Project"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Machine" ADD CONSTRAINT "Machine_categoryId_companyId_fkey" FOREIGN KEY ("categoryId", "companyId") REFERENCES "MachineryCategory"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Machine" ADD CONSTRAINT "Machine_receivedByEmployeeId_companyId_fkey" FOREIGN KEY ("receivedByEmployeeId", "companyId") REFERENCES "Employee"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Machine" ADD CONSTRAINT "Machine_supplierId_companyId_fkey" FOREIGN KEY ("supplierId", "companyId") REFERENCES "MachineryProvider"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Machine" ADD CONSTRAINT "Machine_rentalVendorId_companyId_fkey" FOREIGN KEY ("rentalVendorId", "companyId") REFERENCES "MachineryProvider"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Machine" ADD CONSTRAINT "Machine_providingVendorId_companyId_fkey" FOREIGN KEY ("providingVendorId", "companyId") REFERENCES "MachineryProvider"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Machine" ADD CONSTRAINT "Machine_providingContractorId_companyId_fkey" FOREIGN KEY ("providingContractorId", "companyId") REFERENCES "Contractor"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MachineSubmission" ADD CONSTRAINT "MachineSubmission_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MachineSubmission" ADD CONSTRAINT "MachineSubmission_machineId_companyId_fkey" FOREIGN KEY ("machineId", "companyId") REFERENCES "Machine"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MachineEvent" ADD CONSTRAINT "MachineEvent_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MachineEvent" ADD CONSTRAINT "MachineEvent_machineId_companyId_fkey" FOREIGN KEY ("machineId", "companyId") REFERENCES "Machine"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MachinePhoto" ADD CONSTRAINT "MachinePhoto_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MachinePhoto" ADD CONSTRAINT "MachinePhoto_machineId_companyId_fkey" FOREIGN KEY ("machineId", "companyId") REFERENCES "Machine"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MachinePhoto" ADD CONSTRAINT "MachinePhoto_documentId_companyId_fkey" FOREIGN KEY ("documentId", "companyId") REFERENCES "Document"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MachineDocument" ADD CONSTRAINT "MachineDocument_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MachineDocument" ADD CONSTRAINT "MachineDocument_machineId_companyId_fkey" FOREIGN KEY ("machineId", "companyId") REFERENCES "Machine"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MachineDocument" ADD CONSTRAINT "MachineDocument_documentId_companyId_fkey" FOREIGN KEY ("documentId", "companyId") REFERENCES "Document"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MachineDocument" ADD CONSTRAINT "MachineDocument_documentTypeId_companyId_fkey" FOREIGN KEY ("documentTypeId", "companyId") REFERENCES "MachineryDocumentType"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MachineQrCard" ADD CONSTRAINT "MachineQrCard_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MachineQrCard" ADD CONSTRAINT "MachineQrCard_machineId_companyId_fkey" FOREIGN KEY ("machineId", "companyId") REFERENCES "Machine"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Machine-onboarding additions beyond the schema diff:
-- 1. One ACTIVE QR card per machine (partial unique — nullable-safe).
-- 2. One primary photo per machine (partial unique).
-- 3. Registration review operations missing from the V1 280-key bundle —
--    reviewed metadata matching the inheritance rules: review/return are
--    leadership-inheritable (PI/PD review in-boundary, matching SAFETY review),
--    none sensitive; acceptance is a high-impact decision and therefore NOT
--    leadership-inheritable (consistent with approval/verify/config rules —
--    it reaches PI/PD through explicit department grant or membership
--    inheritance at the backing department only).
-- ---------------------------------------------------------------------------
CREATE UNIQUE INDEX "MachineQrCard_one_active_per_machine"
  ON "MachineQrCard"("machineId") WHERE "status" = 'ACTIVE';

CREATE UNIQUE INDEX "MachinePhoto_one_primary_per_machine"
  ON "MachinePhoto"("machineId") WHERE "isPrimary" = TRUE;

INSERT INTO "OperationCatalogueEntry"("key","domain","name","description","sensitive","appliesTo","leadershipInheritable") VALUES
('MACHINERY_REGISTRATION_REVIEW','MACHINERY','Registration Review','Machinery: Machinery register and identification — Registration Review',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
('MACHINERY_REGISTRATION_RETURN','MACHINERY','Registration Return','Machinery: Machinery register and identification — Registration Return',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
('MACHINERY_REGISTRATION_ACCEPT','MACHINERY','Registration Accept','Machinery: Machinery register and identification — Registration Accept',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE)
ON CONFLICT ("key") DO NOTHING;

-- Identity-collision support: normalized serial/manufacturer columns and the
-- confirmed-collision guard. Exact same manufacturer + serial + category in a
-- non-cancelled machine is a confirmed duplicate (serial uniqueness is only
-- meaningful within one manufacturer's numbering for the same equipment kind);
-- cross-category coincidences surface as soft "possible matches" in lookup.
ALTER TABLE "Machine" ADD COLUMN "serialNormalized" VARCHAR(120);
ALTER TABLE "Machine" ADD COLUMN "manufacturerNormalized" VARCHAR(150);

CREATE UNIQUE INDEX "Machine_identity_collision_guard"
  ON "Machine"("companyId", "manufacturerNormalized", "serialNormalized", "categoryId")
  WHERE "serialNormalized" IS NOT NULL
    AND "manufacturerNormalized" IS NOT NULL
    AND "status" <> 'CANCELLED';

CREATE INDEX "Machine_identity_lookup"
  ON "Machine"("companyId", "serialNormalized")
  WHERE "serialNormalized" IS NOT NULL;
