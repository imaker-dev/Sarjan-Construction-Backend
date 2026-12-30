-- Backfill the SAFETY dashboard/KPI/alert/report view operations onto
-- existing SAFETY-category departments. The catalogue entries are
-- non-sensitive + leadership-inheritable and are seeded automatically on
-- departments created after safety_phase1 — this covers older rows.
--
-- Idempotent and strictly additive:
-- - ON CONFLICT DO NOTHING preserves existing rows in ANY state — a
--   deliberately INACTIVE department operation stays inactive.
-- - Employee-level INACTIVE/REVOKED overrides are structurally untouched.
-- - Nothing is ever deleted (same contract as the other safety backfills).

INSERT INTO "DepartmentOperation" ("id", "companyId", "departmentId", "operationKey")
SELECT gen_random_uuid(), d."companyId", d."id", o."key"
FROM "Department" d
JOIN "OperationCatalogueEntry" o
  ON o."key" IN (
    'SAFETY_DASHBOARD_VIEW',
    'SAFETY_KPI_VIEW',
    'SAFETY_ALERT_VIEW',
    'SAFETY_REPORT_VIEW'
  )
 AND d."scopeType" = ANY(o."appliesTo")
WHERE d."category" = 'SAFETY'
ON CONFLICT ("companyId", "departmentId", "operationKey") DO NOTHING;
