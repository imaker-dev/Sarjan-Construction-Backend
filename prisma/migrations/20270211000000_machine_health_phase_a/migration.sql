-- Machine Health Phase A — checklist configuration, document requirements,
-- scoped-collaboration eligibility basis. Configuration/preview ONLY:
-- no inspection execution, no recurring workers, no readiness enforcement,
-- no change to existing machine acceptance behavior.
--
-- Catalogue additions verified against the live catalogue: none of the three
-- keys exist in V1/V2 or any prior migration. Inheritance flags follow the
-- reviewed repo rules — read-only views are leadership-inheritable; review
-- authority never is.

INSERT INTO "OperationCatalogueEntry"("key","domain","name","description","sensitive","appliesTo","leadershipInheritable") VALUES
('MACHINERY_LIBRARY_VIEW','MACHINERY','Library View','Machinery: View starter library, categories, checklist templates, versions, and document-requirement configuration',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
('MACHINERY_CHECKLIST_OVERRIDE_PROPOSE','MACHINERY','Checklist Override Propose','Machinery: Propose site/machine-specific checklist additions, removals, and modifications for review',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
('MACHINERY_CHECKLIST_CRITICAL_OVERRIDE_REVIEW','MACHINERY','Critical Override Review','Machinery: Independently review weakening of critical or verified-mandatory checklist content through any configuration path',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE);

-- ---------------------------------------------------------------------------
-- Scoped-collaboration eligibility basis on EmployeeOperation.
-- NULL basis = legacy self-backing row (every row written before this
-- migration): behavior unchanged, documented in docs/MACHINE-HEALTH-API.md.
-- Non-null basis rows are re-verified at use time against live membership /
-- leadership / cross-department site membership. expiresAt may only tighten
-- effectiveness; it never substitutes for live eligibility.
-- ---------------------------------------------------------------------------

ALTER TABLE "EmployeeOperation" ADD COLUMN "eligibilityBasis" VARCHAR(40);
ALTER TABLE "EmployeeOperation" ADD COLUMN "expiresAt" TIMESTAMPTZ;

-- Document-type validity defaults (requirement-level fields take precedence).

ALTER TABLE "MachineryDocumentType" ADD COLUMN "validityDefaultDays" INTEGER;
ALTER TABLE "MachineryDocumentType" ADD COLUMN "reminderLeadDays" INTEGER;
ALTER TABLE "MachineryDocumentType" ADD COLUMN "blocksAcceptanceDefault" BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE "MachineryDocumentType" ADD COLUMN "blocksReadinessDefault" BOOLEAN NOT NULL DEFAULT FALSE;

-- Company review-due date, distinct from issuer expiryDate.

ALTER TABLE "MachineDocument" ADD COLUMN "reviewDueDate" DATE;

-- ---------------------------------------------------------------------------
-- Checklist templates + immutable versions + reviewed overrides.
-- ---------------------------------------------------------------------------

CREATE TABLE "MachineChecklistTemplate" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "companyId" UUID NOT NULL,
  "key" VARCHAR(120) NOT NULL,
  "name" VARCHAR(200) NOT NULL,
  "purpose" VARCHAR(40) NOT NULL,
  "scopeLevel" VARCHAR(20) NOT NULL,
  "categoryId" UUID,
  "machineTypeKey" VARCHAR(80),
  "manufacturerKey" VARCHAR(150),
  "modelKey" VARCHAR(150),
  "siteId" UUID,
  "machineId" UUID,
  "priority" INTEGER NOT NULL DEFAULT 0,
  "recurrenceJson" JSONB,
  "effectiveFrom" TIMESTAMPTZ,
  "effectiveTo" TIMESTAMPTZ,
  "libraryKey" VARCHAR(80),
  "libraryVersion" VARCHAR(20),
  "libraryTemplateKey" VARCHAR(120),
  "locallyModified" BOOLEAN NOT NULL DEFAULT FALSE,
  "status" VARCHAR(20) NOT NULL DEFAULT 'DRAFT',
  "latestRevision" INTEGER NOT NULL DEFAULT 0,
  "currentVersionId" UUID,
  "version" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "MachineChecklistTemplate_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MachineChecklistTemplate_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "MachineChecklistTemplate_categoryId_companyId_fkey" FOREIGN KEY ("categoryId", "companyId") REFERENCES "MachineryCategory"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "MachineChecklistTemplate_siteId_companyId_fkey" FOREIGN KEY ("siteId", "companyId") REFERENCES "Site"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "MachineChecklistTemplate_machineId_companyId_fkey" FOREIGN KEY ("machineId", "companyId") REFERENCES "Machine"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "MachineChecklistTemplate_scope_check" CHECK ("scopeLevel" IN ('COMMON','CATEGORY','MODEL','SITE','MACHINE')),
  CONSTRAINT "MachineChecklistTemplate_purpose_check" CHECK ("purpose" IN ('INITIAL_RECEIPT','PRE_USE','PERIODIC','POST_REPAIR','RELOCATION_REASSEMBLY')),
  CONSTRAINT "MachineChecklistTemplate_status_check" CHECK ("status" IN ('DRAFT','PUBLISHED','RETIRED'))
);

CREATE UNIQUE INDEX "MachineChecklistTemplate_companyId_key_key" ON "MachineChecklistTemplate"("companyId", "key");
CREATE UNIQUE INDEX "MachineChecklistTemplate_id_companyId_key" ON "MachineChecklistTemplate"("id", "companyId");
CREATE INDEX "MachineChecklistTemplate_companyId_status_purpose_idx" ON "MachineChecklistTemplate"("companyId", "status", "purpose");
CREATE INDEX "MachineChecklistTemplate_companyId_scopeLevel_categoryId_idx" ON "MachineChecklistTemplate"("companyId", "scopeLevel", "categoryId");
CREATE INDEX "MachineChecklistTemplate_companyId_siteId_idx" ON "MachineChecklistTemplate"("companyId", "siteId");
CREATE INDEX "MachineChecklistTemplate_companyId_machineId_idx" ON "MachineChecklistTemplate"("companyId", "machineId");
CREATE INDEX "MachineChecklistTemplate_companyId_library_idx" ON "MachineChecklistTemplate"("companyId", "libraryKey", "libraryTemplateKey");

CREATE TABLE "MachineChecklistTemplateVersion" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "companyId" UUID NOT NULL,
  "templateId" UUID NOT NULL,
  "revision" INTEGER NOT NULL,
  "itemsJson" JSONB NOT NULL,
  "inspectorCompetency" VARCHAR(40),
  "includeSectionsJson" JSONB,
  "weakeningDetected" BOOLEAN NOT NULL DEFAULT FALSE,
  "weakeningSummaryJson" JSONB,
  "weakeningReviewedByPrincipalId" UUID,
  "weakeningReviewNotes" VARCHAR(1000),
  "publishedByPrincipalId" UUID NOT NULL,
  "publishedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "retiredAt" TIMESTAMPTZ,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "MachineChecklistTemplateVersion_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MachineChecklistTemplateVersion_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "MachineChecklistTemplateVersion_templateId_companyId_fkey" FOREIGN KEY ("templateId", "companyId") REFERENCES "MachineChecklistTemplate"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "MachineChecklistTemplateVersion_templateId_revision_key" ON "MachineChecklistTemplateVersion"("templateId", "revision");
CREATE UNIQUE INDEX "MachineChecklistTemplateVersion_id_companyId_key" ON "MachineChecklistTemplateVersion"("id", "companyId");
CREATE INDEX "MachineChecklistTemplateVersion_companyId_templateId_idx" ON "MachineChecklistTemplateVersion"("companyId", "templateId");

CREATE TABLE "MachineChecklistOverride" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "companyId" UUID NOT NULL,
  "machineId" UUID,
  "siteId" UUID,
  "action" VARCHAR(10) NOT NULL,
  "itemKey" VARCHAR(120) NOT NULL,
  "itemJson" JSONB,
  "reason" VARCHAR(1000) NOT NULL,
  "criticalityClass" VARCHAR(20) NOT NULL DEFAULT 'STANDARD',
  "status" VARCHAR(20) NOT NULL DEFAULT 'DRAFT',
  "proposedByPrincipalId" UUID NOT NULL,
  "reviewedByPrincipalId" UUID,
  "reviewNotes" VARCHAR(1000),
  "reviewedAt" TIMESTAMPTZ,
  "version" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "MachineChecklistOverride_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MachineChecklistOverride_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "MachineChecklistOverride_machineId_companyId_fkey" FOREIGN KEY ("machineId", "companyId") REFERENCES "Machine"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "MachineChecklistOverride_siteId_companyId_fkey" FOREIGN KEY ("siteId", "companyId") REFERENCES "Site"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "MachineChecklistOverride_action_check" CHECK ("action" IN ('ADD','REMOVE','MODIFY')),
  CONSTRAINT "MachineChecklistOverride_status_check" CHECK ("status" IN ('DRAFT','PENDING_REVIEW','APPROVED','REJECTED','WITHDRAWN')),
  CONSTRAINT "MachineChecklistOverride_scope_xor" CHECK (("machineId" IS NOT NULL)::int + ("siteId" IS NOT NULL)::int = 1)
);

CREATE UNIQUE INDEX "MachineChecklistOverride_id_companyId_key" ON "MachineChecklistOverride"("id", "companyId");
CREATE INDEX "MachineChecklistOverride_companyId_machineId_status_idx" ON "MachineChecklistOverride"("companyId", "machineId", "status");
CREATE INDEX "MachineChecklistOverride_companyId_siteId_status_idx" ON "MachineChecklistOverride"("companyId", "siteId", "status");
CREATE INDEX "MachineChecklistOverride_companyId_status_idx" ON "MachineChecklistOverride"("companyId", "status");

CREATE TABLE "MachineDocumentRequirement" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "companyId" UUID NOT NULL,
  "documentTypeId" UUID NOT NULL,
  "categoryId" UUID,
  "machineTypeKey" VARCHAR(80),
  "ownershipKind" VARCHAR(20),
  "siteId" UUID,
  "appliesTo" TEXT[] NOT NULL DEFAULT '{}',
  "requiredAtStage" VARCHAR(20) NOT NULL,
  "verificationRequired" BOOLEAN NOT NULL DEFAULT TRUE,
  "blocking" BOOLEAN NOT NULL DEFAULT FALSE,
  "validityWindowDays" INTEGER,
  "reminderLeadDays" INTEGER,
  "status" VARCHAR(20) NOT NULL DEFAULT 'DRAFT',
  "version" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "MachineDocumentRequirement_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MachineDocumentRequirement_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "MachineDocumentRequirement_documentTypeId_companyId_fkey" FOREIGN KEY ("documentTypeId", "companyId") REFERENCES "MachineryDocumentType"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "MachineDocumentRequirement_categoryId_companyId_fkey" FOREIGN KEY ("categoryId", "companyId") REFERENCES "MachineryCategory"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "MachineDocumentRequirement_siteId_companyId_fkey" FOREIGN KEY ("siteId", "companyId") REFERENCES "Site"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "MachineDocumentRequirement_stage_check" CHECK ("requiredAtStage" IN ('REGISTRATION','OPERATIONAL')),
  CONSTRAINT "MachineDocumentRequirement_status_check" CHECK ("status" IN ('DRAFT','ACTIVE','RETIRED')),
  CONSTRAINT "MachineDocumentRequirement_ownership_check" CHECK ("ownershipKind" IS NULL OR "ownershipKind" IN ('OWNED','RENTED','PROVIDED'))
);

CREATE UNIQUE INDEX "MachineDocumentRequirement_id_companyId_key" ON "MachineDocumentRequirement"("id", "companyId");
CREATE INDEX "MachineDocumentRequirement_companyId_status_categoryId_idx" ON "MachineDocumentRequirement"("companyId", "status", "categoryId");
CREATE INDEX "MachineDocumentRequirement_companyId_siteId_idx" ON "MachineDocumentRequirement"("companyId", "siteId");
