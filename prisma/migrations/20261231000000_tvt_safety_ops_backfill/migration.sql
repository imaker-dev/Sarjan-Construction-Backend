-- Backfill SAFETY_TVT_* operations onto existing SAFETY and SITE_ENGINEERING departments
INSERT INTO "DepartmentOperation" ("id", "companyId", "departmentId", "operationKey")
SELECT gen_random_uuid(), d."companyId", d."id", o."key"
FROM "Department" d
JOIN "OperationCatalogueEntry" o
  ON o."key" IN (
    'SAFETY_TVT_SESSION_VIEW',
    'SAFETY_TVT_SESSION_MANAGE',
    'SAFETY_TVT_SESSION_CONDUCT',
    'SAFETY_TVT_ATTENDANCE_RECORD'
  )
 AND o."sensitive" = FALSE
 AND d."scopeType" = ANY(o."appliesTo")
WHERE d."category" = 'SAFETY'
ON CONFLICT ("companyId", "departmentId", "operationKey") DO NOTHING;

INSERT INTO "DepartmentOperation" ("id", "companyId", "departmentId", "operationKey")
SELECT gen_random_uuid(), d."companyId", d."id", o."key"
FROM "Department" d
JOIN "OperationCatalogueEntry" o
  ON o."key" IN ('SAFETY_TVT_SESSION_VIEW', 'SAFETY_TVT_ATTENDANCE_RECORD')
 AND o."sensitive" = FALSE
 AND d."scopeType" = ANY(o."appliesTo")
WHERE d."category" = 'SITE_ENGINEERING'
ON CONFLICT ("companyId", "departmentId", "operationKey") DO NOTHING;
