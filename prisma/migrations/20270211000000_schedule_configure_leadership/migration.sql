-- Allow PI/PD leadership roles to inherit inspection and maintenance schedule
-- configuration operations on Machinery departments within their scope.
UPDATE "OperationCatalogueEntry"
SET "leadershipInheritable" = TRUE
WHERE "key" IN (
  'MACHINERY_INSPECTION_SCHEDULE_CONFIGURE',
  'MACHINERY_MAINTENANCE_SCHEDULE_CONFIGURE'
);
