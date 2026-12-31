-- Backfill requester-side M6 completion review operations onto all existing
-- eligible non-Machinery departments (including SAFETY).
-- Matches MACHINERY_REQUESTER_SEEDED_KEYS in src/modules/setup/machinery-bundle.ts
-- and reconcileRequesterDepartmentOps in src/modules/setup/reconcile.ts.
-- Idempotent and strictly additive (ON CONFLICT DO NOTHING preserves any
-- intentionally disabled/inactive overrides).

INSERT INTO "DepartmentOperation" ("id", "companyId", "departmentId", "operationKey")
SELECT gen_random_uuid(), d."companyId", d."id", o."key"
FROM "Department" d
JOIN "OperationCatalogueEntry" o
  ON o."key" IN ('MACHINERY_COMPLETION_REVIEW', 'MACHINERY_COMPLETION_REVIEW_DELEGATE')
  AND d."scopeType" = ANY(o."appliesTo")
WHERE d."category" <> 'MACHINERY'
ON CONFLICT ("companyId", "departmentId", "operationKey") DO NOTHING;
