-- Allow project/site leadership (PI/PD) to inherit MACHINERY_FUEL_RULES_CONFIGURE
-- through the standard operation evaluator (src/modules/operation/assignment.ts),
-- so scoped leaders can configure fuel settings without needing direct membership
-- in a MACHINERY department. Explicit per-employee denies still take precedence.
-- Idempotent.

UPDATE "OperationCatalogueEntry"
SET "leadershipInheritable" = TRUE
WHERE "key" = 'MACHINERY_FUEL_RULES_CONFIGURE'
  AND "leadershipInheritable" = FALSE;
