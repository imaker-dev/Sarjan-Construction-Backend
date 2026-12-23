-- Machine competency applicability — explicit reviewed records binding a
-- verified qualification to a competency for a machine scope. Replaces the
-- coarse document-type shortcut: a generic verified certificate never again
-- proves inspection training, competent-person authorization, or
-- manufacturer-technician authorization by itself.

CREATE TABLE "MachineCompetencyApplicability" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "companyId" UUID NOT NULL,
  "employeeId" UUID NOT NULL,
  "competency" VARCHAR(40) NOT NULL,
  "categoryId" UUID,
  "machineTypeKey" VARCHAR(80),
  "manufacturerKey" VARCHAR(150),
  "modelKey" VARCHAR(150),
  "employeeDocumentId" UUID NOT NULL,
  "status" VARCHAR(20) NOT NULL DEFAULT 'PENDING_REVIEW',
  "submittedByPrincipalId" UUID NOT NULL,
  "submissionNotes" VARCHAR(500),
  "reviewedByPrincipalId" UUID,
  "reviewedAt" TIMESTAMPTZ,
  "evaluationOutcome" VARCHAR(20),
  "evaluationReason" VARCHAR(500),
  "validFrom" DATE NOT NULL,
  "validUntil" DATE,
  "revokedAt" TIMESTAMPTZ,
  "revokedByPrincipalId" UUID,
  "revokeReason" VARCHAR(500),
  "version" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "MachineCompetencyApplicability_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MachineCompetencyApplicability_company_fk"
    FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT,
  CONSTRAINT "MachineCompetencyApplicability_employee_fk"
    FOREIGN KEY ("employeeId", "companyId") REFERENCES "Employee"("id", "companyId") ON DELETE RESTRICT,
  CONSTRAINT "MachineCompetencyApplicability_document_fk"
    FOREIGN KEY ("employeeDocumentId", "companyId") REFERENCES "EmployeeDocument"("id", "companyId") ON DELETE RESTRICT,
  CONSTRAINT "MachineCompetencyApplicability_category_fk"
    FOREIGN KEY ("categoryId", "companyId") REFERENCES "MachineryCategory"("id", "companyId") ON DELETE RESTRICT,
  CONSTRAINT "MachineCompetencyApplicability_id_company_key" UNIQUE ("id", "companyId"),
  CONSTRAINT "MachineCompetencyApplicability_status_check"
    CHECK ("status" IN ('PENDING_REVIEW', 'APPROVED', 'REJECTED', 'REVOKED')),
  CONSTRAINT "MachineCompetencyApplicability_outcome_check"
    CHECK ("evaluationOutcome" IS NULL OR "evaluationOutcome" IN ('APPROVED', 'REJECTED')),
  CONSTRAINT "MachineCompetencyApplicability_validity_check"
    CHECK ("validUntil" IS NULL OR "validUntil" >= "validFrom")
);

CREATE INDEX "MachineCompetencyApplicability_eval_idx"
  ON "MachineCompetencyApplicability" ("companyId", "employeeId", "competency", "status");
