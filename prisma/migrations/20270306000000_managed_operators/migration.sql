-- Managed, account-less machinery operators.
-- 1) Employee.workerClass marks the managed-worker classification. A managed
--    worker is a workforce-only identity: the CHECK below makes principalId
--    NULL a database invariant for the row's entire life, so no code path —
--    invite, claim, role grant, or backfill — can ever link a login account.
-- 2) MachineOperatorEngagement is the append-only sourcing record. At most
--    one OPEN row per employee; superseding closes the previous row rather
--    than rewriting it, preserving per-job provider attribution.
-- 3) MachineOperatorProfile gains nullable idempotency columns so the managed
--    registration path dedupes retries durably.

ALTER TABLE "Employee"
  ADD COLUMN "workerClass" VARCHAR(20) NOT NULL DEFAULT 'STANDARD';

ALTER TABLE "Employee"
  ADD CONSTRAINT "Employee_workerClass_check"
  CHECK ("workerClass" IN ('STANDARD', 'MANAGED_WORKER'));

ALTER TABLE "Employee"
  ADD CONSTRAINT "Employee_managed_worker_no_principal"
  CHECK ("workerClass" <> 'MANAGED_WORKER' OR "principalId" IS NULL);

ALTER TABLE "MachineOperatorProfile"
  ADD COLUMN "idempotencyKey" VARCHAR(80),
  ADD COLUMN "idempotencyFingerprint" VARCHAR(64);

CREATE UNIQUE INDEX "MachineOperatorProfile_companyId_idempotencyKey_key"
  ON "MachineOperatorProfile"("companyId", "idempotencyKey")
  WHERE "idempotencyKey" IS NOT NULL;

CREATE TABLE "MachineOperatorEngagement" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "companyId" UUID NOT NULL,
  "employeeId" UUID NOT NULL,
  "profileId" UUID NOT NULL,
  "sourceKind" VARCHAR(30) NOT NULL,
  "contractorId" UUID,
  "providerId" UUID,
  "machineId" UUID,
  "managingDepartmentId" UUID NOT NULL,
  "siteId" UUID NOT NULL,
  "projectId" UUID NOT NULL,
  "engagementStartDate" DATE,
  "engagementEndDate" DATE,
  "remarks" VARCHAR(1000),
  "status" VARCHAR(20) NOT NULL DEFAULT 'OPEN',
  "openedByPrincipalId" UUID NOT NULL,
  "openedAt" TIMESTAMPTZ NOT NULL,
  "closedByPrincipalId" UUID,
  "closedAt" TIMESTAMPTZ,
  "closeReason" VARCHAR(500),
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "MachineOperatorEngagement_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MachineOperatorEngagement_sourceKind_check"
    CHECK ("sourceKind" IN ('COMPANY_EMPLOYED', 'INDEPENDENT_HIRE', 'MACHINE_SUPPLIED', 'CONTRACTOR_SUPPLIED')),
  CONSTRAINT "MachineOperatorEngagement_status_check"
    CHECK ("status" IN ('OPEN', 'CLOSED')),
  CONSTRAINT "MachineOperatorEngagement_dates_check"
    CHECK ("engagementEndDate" IS NULL OR "engagementStartDate" IS NULL OR "engagementEndDate" >= "engagementStartDate"),
  CONSTRAINT "MachineOperatorEngagement_closed_fields_check"
    CHECK ("status" = 'OPEN' OR "closedAt" IS NOT NULL)
);

CREATE UNIQUE INDEX "MachineOperatorEngagement_id_companyId_key"
  ON "MachineOperatorEngagement"("id", "companyId");

-- At most one OPEN engagement per employee — supersession is close+insert.
CREATE UNIQUE INDEX "MachineOperatorEngagement_one_open_per_employee"
  ON "MachineOperatorEngagement"("companyId", "employeeId")
  WHERE "status" = 'OPEN';

CREATE INDEX "MachineOperatorEngagement_companyId_employeeId_status_idx"
  ON "MachineOperatorEngagement"("companyId", "employeeId", "status");

CREATE INDEX "MachineOperatorEngagement_companyId_siteId_idx"
  ON "MachineOperatorEngagement"("companyId", "siteId");

CREATE INDEX "MachineOperatorEngagement_companyId_managingDepartmentId_idx"
  ON "MachineOperatorEngagement"("companyId", "managingDepartmentId");

ALTER TABLE "MachineOperatorEngagement"
  ADD CONSTRAINT "MachineOperatorEngagement_companyId_fkey"
    FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "MachineOperatorEngagement_employeeId_companyId_fkey"
    FOREIGN KEY ("employeeId", "companyId") REFERENCES "Employee"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "MachineOperatorEngagement_profileId_companyId_fkey"
    FOREIGN KEY ("profileId", "companyId") REFERENCES "MachineOperatorProfile"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "MachineOperatorEngagement_contractorId_companyId_fkey"
    FOREIGN KEY ("contractorId", "companyId") REFERENCES "Contractor"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "MachineOperatorEngagement_providerId_companyId_fkey"
    FOREIGN KEY ("providerId", "companyId") REFERENCES "MachineryProvider"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "MachineOperatorEngagement_machineId_companyId_fkey"
    FOREIGN KEY ("machineId", "companyId") REFERENCES "Machine"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "MachineOperatorEngagement_managingDepartmentId_companyId_fkey"
    FOREIGN KEY ("managingDepartmentId", "companyId") REFERENCES "Department"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "MachineOperatorEngagement_siteId_companyId_fkey"
    FOREIGN KEY ("siteId", "companyId") REFERENCES "Site"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;
