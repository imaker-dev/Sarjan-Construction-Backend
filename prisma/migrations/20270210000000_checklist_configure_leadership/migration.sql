-- Allow PI/PD leadership roles to inherit MACHINERY_INSPECTION_CHECKLIST_CONFIGURE
-- so they can import the starter checklist library and configure/publish templates
-- for Machinery departments within their project/site scope.
UPDATE "OperationCatalogueEntry"
SET "leadershipInheritable" = TRUE
WHERE "key" = 'MACHINERY_INSPECTION_CHECKLIST_CONFIGURE';
