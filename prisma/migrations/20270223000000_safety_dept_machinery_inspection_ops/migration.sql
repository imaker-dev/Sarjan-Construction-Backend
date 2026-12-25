-- Seed machinery inspection, defect-reporting, and safety-hold operations onto
-- existing SAFETY-category departments so Safety staff can inspect machines and
-- apply/release safety holds without requiring fake MACHINERY memberships.

INSERT INTO "DepartmentOperation" ("id", "companyId", "departmentId", "operationKey")
SELECT gen_random_uuid(), d."companyId", d."id", o."key"
FROM "Department" d
JOIN "OperationCatalogueEntry" o
  ON o."key" IN (
    'MACHINERY_INSPECTION_VIEW',
    'MACHINERY_INSPECTION_CONDUCT',
    'MACHINERY_INSPECTION_SUBMIT',
    'MACHINERY_INSPECTION_REVIEW',
    'MACHINERY_INSPECTION_APPROVE',
    'MACHINERY_INSPECTION_REJECT',
    'MACHINERY_INSPECTION_REPORT_VIEW',
    'MACHINERY_DEFECT_REPORT',
    'MACHINERY_SAFETY_HOLD_APPLY',
    'MACHINERY_SAFETY_HOLD_RELEASE'
  )
 AND d."scopeType" = ANY(o."appliesTo")
WHERE d."category" = 'SAFETY'
ON CONFLICT ("companyId", "departmentId", "operationKey") DO NOTHING;
