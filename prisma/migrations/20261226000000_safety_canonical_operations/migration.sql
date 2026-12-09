-- Canonical Safety operation catalogue.
--
-- 1) Key normalization renames. DepartmentOperation / EmployeeOperation rows
--    reference the catalogue with ON UPDATE CASCADE, so assigned operations
--    follow the rename automatically — no assignments are lost.
UPDATE "OperationCatalogueEntry"
SET "key" = 'SAFETY_ACTION_CREATE', "name" = 'Create corrective action'
WHERE "key" = 'SAFETY_CORRECTIVE_ACTION_CREATE';
UPDATE "OperationCatalogueEntry"
SET "key" = 'SAFETY_ACTION_ASSIGN', "name" = 'Assign corrective action'
WHERE "key" = 'SAFETY_CORRECTIVE_ACTION_ASSIGN';
UPDATE "OperationCatalogueEntry"
SET "key" = 'SAFETY_ACTION_UPDATE', "name" = 'Update corrective action'
WHERE "key" = 'SAFETY_CORRECTIVE_ACTION_UPDATE';
UPDATE "OperationCatalogueEntry"
SET "key" = 'SAFETY_ACTION_VERIFY', "name" = 'Verify corrective action'
WHERE "key" = 'SAFETY_CORRECTIVE_ACTION_VERIFY';
UPDATE "OperationCatalogueEntry"
SET "key" = 'SAFETY_ACTION_CLOSE', "name" = 'Close corrective action'
WHERE "key" = 'SAFETY_CORRECTIVE_ACTION_CLOSE';
UPDATE "OperationCatalogueEntry"
SET "key" = 'SAFETY_ACTION_ESCALATE', "name" = 'Escalate corrective action'
WHERE "key" = 'SAFETY_CORRECTIVE_ACTION_ESCALATE';
UPDATE "OperationCatalogueEntry"
SET "key" = 'SAFETY_PERMIT_CREATE', "name" = 'Create work permit',
    "description" = 'Create a controlled-work permit where the process requires one'
WHERE "key" = 'SAFETY_PERMIT_REQUEST';
UPDATE "OperationCatalogueEntry"
SET "key" = 'SAFETY_INDUCTION_CREATE', "name" = 'Create safety induction',
    "description" = 'Create a worker safety induction record for a site'
WHERE "key" = 'SAFETY_INDUCTION_RECORD';

-- 2) Remove never-implemented observation keys (no endpoints reference them;
--    superseded by the canonical hazard/incident flow).
--    Clean up referencing DepartmentOperation / EmployeeOperation rows first (ON DELETE RESTRICT).
DELETE FROM "EmployeeOperation"
WHERE "operationKey" IN ('SAFETY_OBSERVATION_CREATE', 'SAFETY_OBSERVATION_VIEW');
DELETE FROM "DepartmentOperation"
WHERE "operationKey" IN ('SAFETY_OBSERVATION_CREATE', 'SAFETY_OBSERVATION_VIEW');
DELETE FROM "OperationCatalogueEntry"
WHERE "key" IN ('SAFETY_OBSERVATION_CREATE', 'SAFETY_OBSERVATION_VIEW');

-- 3) Canonical additions. Flags are explicit and reviewed — never inferred:
--    field-execution operations are leadership-inheritable (auto-seeded into
--    SAFETY departments at SITE scope); review/verify/approve/close gates and
--    configuration operations require explicit assignment; operations that
--    expose identity or compliance documents are sensitive.
INSERT INTO "OperationCatalogueEntry"
  ("key", "domain", "name", "description", "sensitive", "appliesTo", "leadershipInheritable")
VALUES
  -- Labour management (catalogue companions to the implemented LABOUR_* keys)
  ('SAFETY_LABOUR_DIRECTORY_VIEW','SAFETY','View labour directory','View the site labour directory',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
  ('SAFETY_LABOUR_REGISTER','SAFETY','Register labour','Register a worker at a site',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
  ('SAFETY_LABOUR_PROFILE_UPDATE','SAFETY','Update labour profile','Update a worker labour profile',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
  ('SAFETY_LABOUR_ONBOARD','SAFETY','Onboard labour','Complete worker onboarding at a site',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
  ('SAFETY_LABOUR_VERIFY','SAFETY','Verify labour','Verify worker identity and onboarding details',TRUE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE),
  ('SAFETY_LABOUR_DOCUMENT_REVIEW','SAFETY','Review labour documents','Review worker identity and eligibility documents',TRUE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE),
  ('SAFETY_LABOUR_CARD_ISSUE','SAFETY','Issue labour card','Issue or replace a labour identity card',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
  ('SAFETY_LABOUR_CARD_VERIFY','SAFETY','Verify labour card','Verify a labour card at the site gate',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
  ('SAFETY_LABOUR_EXIT','SAFETY','Exit labour','Record a worker site exit',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
  -- Induction and training
  ('SAFETY_INDUCTION_DELIVER','SAFETY','Deliver safety induction','Deliver a scheduled safety induction',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
  ('SAFETY_INDUCTION_VERIFY','SAFETY','Verify safety induction','Verify a completed induction',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE),
  ('SAFETY_TRAINING_SESSION_MANAGE','SAFETY','Manage training session','Schedule and manage safety training sessions',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
  ('SAFETY_TRAINING_ATTENDANCE_RECORD','SAFETY','Record training attendance','Record attendance for a training session',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
  ('SAFETY_TRAINING_ASSESS','SAFETY','Assess training','Assess training outcomes and competence',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE),
  ('SAFETY_TRAINING_RECORD_VIEW','SAFETY','View training records','View worker training records',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
  -- PPE
  ('SAFETY_PPE_ISSUE','SAFETY','Issue PPE','Issue personal protective equipment to a worker',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
  ('SAFETY_PPE_RETURN','SAFETY','Return PPE','Record return of issued PPE',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
  ('SAFETY_PPE_INSPECT','SAFETY','Inspect PPE','Inspect PPE condition and compliance on site',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
  ('SAFETY_PPE_COMPLIANCE_VIEW','SAFETY','View PPE compliance','View PPE issue and compliance status',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
  -- Permits and documents
  ('SAFETY_PERMIT_REVIEW','SAFETY','Review work permit','Review a requested controlled-work permit',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE),
  ('SAFETY_PERMIT_APPROVE','SAFETY','Approve work permit','Approve a reviewed controlled-work permit',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE),
  ('SAFETY_PERMIT_SUSPEND','SAFETY','Suspend work permit','Suspend an active controlled-work permit',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE),
  ('SAFETY_DOCUMENT_VIEW','SAFETY','View safety documents','View safety documents in scope',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
  ('SAFETY_DOCUMENT_MANAGE','SAFETY','Manage safety documents','Upload and manage safety documents',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
  ('SAFETY_RISK_ASSESSMENT_REVIEW','SAFETY','Review risk assessment','Review a task or activity risk assessment',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE),
  -- Emergency and SOS
  ('SAFETY_EMERGENCY_DECLARE','SAFETY','Declare emergency','Declare a site emergency or SOS',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
  ('SAFETY_EMERGENCY_ALERT','SAFETY','Raise emergency alert','Raise or relay an emergency alert',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
  ('SAFETY_EMERGENCY_RESPOND','SAFETY','Respond to emergency','Record emergency response actions',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
  ('SAFETY_EMERGENCY_CLOSE','SAFETY','Close emergency','Close a declared emergency after all-clear',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE),
  ('SAFETY_EMERGENCY_CONTACT_MANAGE','SAFETY','Manage emergency contacts','Manage site emergency contact lists',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
  -- Audits, meetings, contractors, and equipment
  ('SAFETY_AUDIT_SCHEDULE','SAFETY','Schedule safety audit','Schedule a safety audit',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
  ('SAFETY_AUDIT_CONDUCT','SAFETY','Conduct safety audit','Conduct a scheduled safety audit',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
  ('SAFETY_AUDIT_REVIEW','SAFETY','Review safety audit','Review and sign off a completed audit',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE),
  ('SAFETY_MEETING_MANAGE','SAFETY','Manage safety meeting','Schedule and manage safety meetings and toolbox talks',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
  ('SAFETY_MEETING_ATTENDANCE_RECORD','SAFETY','Record meeting attendance','Record attendance at safety meetings',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
  ('SAFETY_CONTRACTOR_REVIEW','SAFETY','Review contractor safety','Review contractor safety compliance',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE),
  ('SAFETY_CONTRACTOR_DOCUMENT_VERIFY','SAFETY','Verify contractor documents','Verify contractor compliance documents',TRUE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE),
  ('SAFETY_EQUIPMENT_REGISTER','SAFETY','Register safety equipment','Register safety-critical equipment',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
  ('SAFETY_EQUIPMENT_INSPECT','SAFETY','Inspect safety equipment','Inspect safety-critical equipment',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
  ('SAFETY_EQUIPMENT_CALIBRATION_TRACK','SAFETY','Track equipment calibration','Track calibration status and due dates',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
  -- Notifications, escalation, and settings
  ('SAFETY_NOTIFICATION_MANAGE','SAFETY','Manage safety notifications','Configure safety notification routing',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE),
  ('SAFETY_ESCALATION_MANAGE','SAFETY','Manage safety escalation','Configure safety escalation chains',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE),
  ('SAFETY_CHECKLIST_CONFIGURE','SAFETY','Configure safety checklists','Configure inspection checklist templates',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE),
  ('SAFETY_CATEGORY_CONFIGURE','SAFETY','Configure safety categories','Configure hazard and incident categories',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE),
  ('SAFETY_RULE_CONFIGURE','SAFETY','Configure safety rules','Configure safety rules and thresholds',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE)
ON CONFLICT ("key") DO NOTHING;
