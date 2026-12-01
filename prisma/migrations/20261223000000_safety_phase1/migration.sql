-- Safety Phase 1: delegated operation management + scoped employee invite
-- switches on CompanyDelegationPolicy, and the minimal Safety view/report
-- catalogue entries needed for the department operation screen.
--
-- Both flags default OFF (fail closed); a missing policy row means nothing is
-- delegated. Company-scope operation configuration and company admin invite
-- paths are unchanged.

ALTER TABLE "CompanyDelegationPolicy"
  ADD COLUMN "operationManage" BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN "employeeInvite" BOOLEAN NOT NULL DEFAULT FALSE;

-- Minimal Phase-1 Safety catalogue entries. View ops are non-sensitive and
-- leadership-inheritable like the existing SAFETY_* set; the export op is
-- sensitive + never role-inherited (mirrors FINANCE_REPORT_EXPORT policy).
INSERT INTO "OperationCatalogueEntry"
  ("key","domain","name","description","sensitive","appliesTo","leadershipInheritable")
VALUES
  ('SAFETY_DASHBOARD_VIEW','SAFETY','Safety Dashboard View',
   'View the site/project safety dashboard and its summary tiles',
   FALSE, ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[], TRUE),
  ('SAFETY_KPI_VIEW','SAFETY','Safety KPI View',
   'View safety KPIs and trend indicators for the site/project',
   FALSE, ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[], TRUE),
  ('SAFETY_ALERT_VIEW','SAFETY','Safety Alert View',
   'View open safety alerts and overdue safety items for the site/project',
   FALSE, ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[], TRUE),
  ('SAFETY_REPORT_VIEW','SAFETY','Safety Report View',
   'View generated safety reports for the site/project',
   FALSE, ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[], TRUE),
  ('SAFETY_REPORT_EXPORT','SAFETY','Safety Report Export',
   'Export safety reports — sensitive; requires explicit per-employee grant',
   TRUE, ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[], FALSE)
ON CONFLICT ("key") DO NOTHING;
