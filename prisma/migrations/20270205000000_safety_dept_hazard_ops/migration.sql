-- Backfill all hazard lifecycle operations (VIEW, REVIEW, CLOSE, REOPEN) onto
-- existing SAFETY-category departments. New SAFETY departments receive them
-- automatically via DepartmentRepository.seedDefaultOperations.

INSERT INTO "DepartmentOperation" ("id", "companyId", "departmentId", "operationKey")
SELECT gen_random_uuid(), d."companyId", d."id", o."key"
FROM "Department" d
JOIN "OperationCatalogueEntry" o
  ON o."key" IN (
    'SAFETY_HAZARD_VIEW',
    'SAFETY_HAZARD_REVIEW',
    'SAFETY_HAZARD_CLOSE',
    'SAFETY_HAZARD_REOPEN'
  )
 AND d."scopeType" = ANY(o."appliesTo")
WHERE d."category" = 'SAFETY'
ON CONFLICT ("companyId", "departmentId", "operationKey") DO NOTHING;
