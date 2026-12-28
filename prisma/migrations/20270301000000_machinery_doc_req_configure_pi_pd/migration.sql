-- Mark MACHINERY_DOCUMENT_REQUIREMENTS_CONFIGURE as leadershipInheritable
-- so PROJECT_INCHARGE (PI) and PROJECT_DIRECTOR (PD) inherit it on
-- MACHINERY-category departments, and backfill it onto all existing
-- MACHINERY departments.

UPDATE "OperationCatalogueEntry"
SET "leadershipInheritable" = TRUE
WHERE "key" = 'MACHINERY_DOCUMENT_REQUIREMENTS_CONFIGURE';

INSERT INTO "DepartmentOperation" ("id", "companyId", "departmentId", "operationKey")
SELECT gen_random_uuid(), d."companyId", d."id", o."key"
FROM "Department" d
JOIN "OperationCatalogueEntry" o
  ON o."key" = 'MACHINERY_DOCUMENT_REQUIREMENTS_CONFIGURE'
 AND d."scopeType" = ANY(o."appliesTo")
WHERE d."category" = 'MACHINERY'
ON CONFLICT ("companyId", "departmentId", "operationKey") DO NOTHING;
