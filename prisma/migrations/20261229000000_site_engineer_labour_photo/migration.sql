-- Backfill labour photo upload/view operations for existing SITE_ENGINEERING departments
INSERT INTO "DepartmentOperation" ("id", "companyId", "departmentId", "operationKey")
SELECT gen_random_uuid(), d."companyId", d."id", o."key"
FROM "Department" d
JOIN "OperationCatalogueEntry" o
  ON o."key" IN ('LABOUR_RECORD_CREATE', 'EMPLOYEE_DIRECTORY_VIEW', 'EMPLOYEE_PROFILE_UPDATE')
 AND o."sensitive" = FALSE
 AND d."scopeType" = ANY(o."appliesTo")
WHERE d."category" = 'SITE_ENGINEERING'
ON CONFLICT ("companyId", "departmentId", "operationKey") DO NOTHING;
