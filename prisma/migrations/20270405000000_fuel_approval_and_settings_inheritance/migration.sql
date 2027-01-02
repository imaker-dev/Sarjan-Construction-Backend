-- 1. Allow project/site leadership (PI/PD) to inherit the 4 fuel decision
--    operations (request approve/partially_approve/reject and reversal approve)
--    on covered projects/sites. Self-decision SoD guards remain enforced in
--    FuelService.
UPDATE "OperationCatalogueEntry"
SET "leadershipInheritable" = TRUE
WHERE "key" IN (
  'MACHINERY_FUEL_REQUEST_APPROVE',
  'MACHINERY_FUEL_REQUEST_PARTIALLY_APPROVE',
  'MACHINERY_FUEL_REQUEST_REJECT',
  'MACHINERY_FUEL_TRANSACTION_REVERSAL_APPROVE'
)
  AND "leadershipInheritable" = FALSE;

-- 2. Restrict company-wide fuel rules configuration away from project/site
--    leadership inheritance — only company-wide Admin/Owner (or explicit grant)
--    may change CompanyFuelSettings.
UPDATE "OperationCatalogueEntry"
SET "leadershipInheritable" = FALSE
WHERE "key" = 'MACHINERY_FUEL_RULES_CONFIGURE'
  AND "leadershipInheritable" = TRUE;
