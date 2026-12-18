-- Allow LABOUR_CONTRACTOR_MANAGE on PROJECT and SITE scopes so site/project
-- SAFETY departments can create/manage contractors alongside linking them,
-- and backfill LABOUR_CONTRACTOR_MANAGE + LABOUR_SENSITIVE_VIEW onto existing
-- SAFETY-category departments.

UPDATE "OperationCatalogueEntry"
SET "appliesTo" = ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[]
WHERE "key" = 'LABOUR_CONTRACTOR_MANAGE';

INSERT INTO "DepartmentOperation" ("id", "companyId", "departmentId", "operationKey")
SELECT gen_random_uuid(), d."companyId", d."id", o."key"
FROM "Department" d
JOIN "OperationCatalogueEntry" o
  ON o."key" IN ('LABOUR_CONTRACTOR_MANAGE', 'LABOUR_SENSITIVE_VIEW')
 AND d."scopeType" = ANY(o."appliesTo")
WHERE d."category" = 'SAFETY'
ON CONFLICT ("companyId", "departmentId", "operationKey") DO NOTHING;
