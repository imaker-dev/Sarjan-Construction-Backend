-- Contractor onboarding document attachments (CLRA licence, WC policy, GST, PAN, Work Order, Bank proof)
CREATE TYPE "ContractorDocumentType" AS ENUM (
  'LABOUR_LICENCE',
  'WC_POLICY',
  'GST_CERTIFICATE',
  'PAN_CARD',
  'WORK_ORDER',
  'BANK_PROOF',
  'PF_REGISTRATION',
  'ESIC_REGISTRATION',
  'OTHER'
);

CREATE TABLE "ContractorDocument" (
  "id" UUID NOT NULL,
  "companyId" UUID NOT NULL,
  "contractorId" UUID NOT NULL,
  "documentId" UUID NOT NULL,
  "documentType" "ContractorDocumentType" NOT NULL,
  "title" VARCHAR(200) NOT NULL,
  "documentNumber" VARCHAR(80),
  "expiryDate" DATE,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ NOT NULL,

  CONSTRAINT "ContractorDocument_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ContractorDocument_id_companyId_key" ON "ContractorDocument"("id", "companyId");
CREATE INDEX "ContractorDocument_companyId_contractorId_documentType_idx" ON "ContractorDocument"("companyId", "contractorId", "documentType");

ALTER TABLE "ContractorDocument" ADD CONSTRAINT "ContractorDocument_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ContractorDocument" ADD CONSTRAINT "ContractorDocument_contractorId_companyId_fkey" FOREIGN KEY ("contractorId", "companyId") REFERENCES "Contractor"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ContractorDocument" ADD CONSTRAINT "ContractorDocument_documentId_companyId_fkey" FOREIGN KEY ("documentId", "companyId") REFERENCES "Document"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;
