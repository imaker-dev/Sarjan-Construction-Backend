-- Machine library provisioning milestone. Additive-only; no existing row is
-- rewritten. NULL provenance/origin columns carry pre-existing semantics:
-- company-created categories default to originType COMPANY with no library
-- provenance, and companies without a provisioning row simply predate the
-- mechanism (the bounded reconciliation path backfills them on demand).

-- MachineryCategory: starter-library provenance + local-origin boundary.
ALTER TABLE "MachineryCategory"
  ADD COLUMN "libraryKey" VARCHAR(80),
  ADD COLUMN "libraryVersion" VARCHAR(20),
  ADD COLUMN "libraryCategoryKey" VARCHAR(80),
  ADD COLUMN "originType" VARCHAR(20) NOT NULL DEFAULT 'COMPANY',
  ADD COLUMN "originProjectId" UUID,
  ADD COLUMN "originSiteId" UUID,
  ADD COLUMN "archiveReason" VARCHAR(1000);

ALTER TABLE "MachineryCategory"
  ADD CONSTRAINT "MachineryCategory_origin_type_check"
  CHECK ("originType" IN ('COMPANY','PROJECT','SITE')),
  ADD CONSTRAINT "MachineryCategory_origin_shape_check"
  CHECK (
    ("originType" = 'COMPANY' AND "originProjectId" IS NULL AND "originSiteId" IS NULL)
    OR ("originType" = 'PROJECT' AND "originProjectId" IS NOT NULL AND "originSiteId" IS NULL)
    OR ("originType" = 'SITE' AND "originSiteId" IS NOT NULL)
  );

ALTER TABLE "MachineryCategory"
  ADD CONSTRAINT "MachineryCategory_originProjectId_companyId_fkey"
  FOREIGN KEY ("originProjectId","companyId") REFERENCES "Project"("id","companyId") ON DELETE RESTRICT,
  ADD CONSTRAINT "MachineryCategory_originSiteId_companyId_fkey"
  FOREIGN KEY ("originSiteId","companyId") REFERENCES "Site"("id","companyId") ON DELETE RESTRICT;

CREATE INDEX "MachineryCategory_companyId_libraryKey_libraryCategoryKey_idx"
  ON "MachineryCategory"("companyId","libraryKey","libraryCategoryKey");

-- At most one provisioned row per (company, library, library-category) — the
-- structural dedupe for concurrent/retry provisioning. NULL libraryKey rows
-- (manual/custom categories) never collide.
CREATE UNIQUE INDEX "MachineryCategory_company_library_category_key"
  ON "MachineryCategory"("companyId","libraryKey","libraryCategoryKey")
  WHERE "libraryKey" IS NOT NULL AND "libraryCategoryKey" IS NOT NULL;

-- Scoped category availability.
CREATE TABLE "MachineCategoryAvailability" (
  "id" UUID NOT NULL,
  "companyId" UUID NOT NULL,
  "categoryId" UUID NOT NULL,
  "scopeType" VARCHAR(20) NOT NULL,
  "projectId" UUID,
  "siteId" UUID,
  "state" VARCHAR(20) NOT NULL,
  "reason" VARCHAR(1000) NOT NULL,
  "setByPrincipalId" UUID NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT "MachineCategoryAvailability_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MachineCategoryAvailability_scope_check" CHECK (
    ("scopeType" = 'PROJECT' AND "projectId" IS NOT NULL AND "siteId" IS NULL)
    OR ("scopeType" = 'SITE' AND "siteId" IS NOT NULL)
  ),
  CONSTRAINT "MachineCategoryAvailability_state_check" CHECK ("state" IN ('ENABLED','DISABLED')),
  CONSTRAINT "MachineCategoryAvailability_companyId_fkey"
    FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT,
  CONSTRAINT "MachineCategoryAvailability_categoryId_companyId_fkey"
    FOREIGN KEY ("categoryId","companyId") REFERENCES "MachineryCategory"("id","companyId") ON DELETE RESTRICT,
  CONSTRAINT "MachineCategoryAvailability_projectId_companyId_fkey"
    FOREIGN KEY ("projectId","companyId") REFERENCES "Project"("id","companyId") ON DELETE RESTRICT,
  CONSTRAINT "MachineCategoryAvailability_siteId_companyId_fkey"
    FOREIGN KEY ("siteId","companyId") REFERENCES "Site"("id","companyId") ON DELETE RESTRICT
);

CREATE UNIQUE INDEX "MachineCategoryAvailability_id_companyId_key"
  ON "MachineCategoryAvailability"("id","companyId");
CREATE INDEX "MachineCategoryAvailability_companyId_categoryId_idx"
  ON "MachineCategoryAvailability"("companyId","categoryId");
-- One availability row per (category, scope) — partial uniques because the
-- inactive scope column is NULL.
CREATE UNIQUE INDEX "MachineCategoryAvailability_project_scope_key"
  ON "MachineCategoryAvailability"("companyId","categoryId","projectId")
  WHERE "scopeType" = 'PROJECT';
CREATE UNIQUE INDEX "MachineCategoryAvailability_site_scope_key"
  ON "MachineCategoryAvailability"("companyId","categoryId","siteId")
  WHERE "scopeType" = 'SITE';

-- Per-company provisioning state.
CREATE TABLE "MachineLibraryProvisioning" (
  "id" UUID NOT NULL,
  "companyId" UUID NOT NULL,
  "libraryKey" VARCHAR(80) NOT NULL,
  "libraryVersion" VARCHAR(20) NOT NULL,
  "status" VARCHAR(20) NOT NULL,
  "attemptCount" INTEGER NOT NULL DEFAULT 0,
  "lastMode" VARCHAR(20),
  "lastError" VARCHAR(2000),
  "categoryCount" INTEGER NOT NULL DEFAULT 0,
  "templateCount" INTEGER NOT NULL DEFAULT 0,
  "relinkedOrphanCount" INTEGER NOT NULL DEFAULT 0,
  "provisionedAt" TIMESTAMPTZ,
  "provisionedByPrincipalId" UUID,
  "version" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT "MachineLibraryProvisioning_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MachineLibraryProvisioning_companyId_key" UNIQUE ("companyId"),
  CONSTRAINT "MachineLibraryProvisioning_status_check" CHECK ("status" IN ('PENDING','COMPLETED','FAILED')),
  CONSTRAINT "MachineLibraryProvisioning_companyId_fkey"
    FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT
);

-- PI/PD scoped category management delegation switch — default OFF.
ALTER TABLE "CompanyDelegationPolicy"
  ADD COLUMN "machineryCategoryManage" BOOLEAN NOT NULL DEFAULT false;

-- Database boundary for the import-gap defect: NEW rows may never again be
-- CATEGORY-scoped templates without a category. NOT VALID because historical
-- orphans may exist in long-lived databases — they are repaired explicitly
-- through the provenance-based reconciliation path, never silently rewritten;
-- validating here would either fail the migration or bless them. New writes
-- are rejected regardless.
ALTER TABLE "MachineChecklistTemplate"
  ADD CONSTRAINT "MachineChecklistTemplate_category_scope_requires_category"
  CHECK ("scopeLevel" <> 'CATEGORY' OR "categoryId" IS NOT NULL) NOT VALID;
