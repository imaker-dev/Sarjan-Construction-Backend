-- Machinery Phase 1: department-scoped employee operation overrides.
--
-- departmentId NULL    = global row (pre-existing semantics — every row written
--                        before this migration stays valid and unchanged).
-- departmentId non-null = department-scoped row: an INACTIVE/REVOKED row
--                        suppresses inheritance of the key only at that
--                        department; an ACTIVE row is a dept-attributed grant.
--
-- The original full-row unique index cannot coexist with scoped rows (the
-- same key must be allowed once globally AND once per department), so it is
-- replaced by two partial unique indexes. Prisma's schema format cannot
-- express partial unique indexes — they are maintained here and upserts use
-- scope-aware ON CONFLICT clauses matching these exact predicates.

ALTER TABLE "EmployeeOperation" ADD COLUMN "departmentId" UUID;

DROP INDEX "EmployeeOperation_companyId_employeeId_operationKey_key";

CREATE UNIQUE INDEX "EmployeeOperation_global_unique"
  ON "EmployeeOperation" ("companyId", "employeeId", "operationKey")
  WHERE "departmentId" IS NULL;

CREATE UNIQUE INDEX "EmployeeOperation_scoped_unique"
  ON "EmployeeOperation" ("companyId", "employeeId", "operationKey", "departmentId")
  WHERE "departmentId" IS NOT NULL;

CREATE INDEX "EmployeeOperation_companyId_employeeId_departmentId_idx"
  ON "EmployeeOperation" ("companyId", "employeeId", "departmentId");

ALTER TABLE "EmployeeOperation"
  ADD CONSTRAINT "EmployeeOperation_departmentId_companyId_fkey"
  FOREIGN KEY ("departmentId", "companyId")
  REFERENCES "Department"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;
