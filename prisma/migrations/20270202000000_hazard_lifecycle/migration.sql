-- Hazard Management Slice 2: claim/resolution lifecycle.
-- Additive only: new enum values, new nullable/defaulted columns, new index,
-- and new operation-catalogue seeds. No existing row or value is rewritten.

-- Lifecycle statuses (OPEN stays the submitted/pre-acceptance state; legacy
-- UNDER_REVIEW/MITIGATED/CLOSED are untouched).
ALTER TYPE "SafetyHazardStatus" ADD VALUE IF NOT EXISTS 'ACCEPTED';
ALTER TYPE "SafetyHazardStatus" ADD VALUE IF NOT EXISTS 'IN_PROGRESS';
ALTER TYPE "SafetyHazardStatus" ADD VALUE IF NOT EXISTS 'RESOLUTION_SUBMITTED';
ALTER TYPE "SafetyHazardStatus" ADD VALUE IF NOT EXISTS 'RETURNED';

-- Lifecycle timeline event types.
ALTER TYPE "SafetyHazardEventType" ADD VALUE IF NOT EXISTS 'ACCEPTED';
ALTER TYPE "SafetyHazardEventType" ADD VALUE IF NOT EXISTS 'ASSIGNED';
ALTER TYPE "SafetyHazardEventType" ADD VALUE IF NOT EXISTS 'PROGRESS';
ALTER TYPE "SafetyHazardEventType" ADD VALUE IF NOT EXISTS 'RESOLUTION_SUBMITTED';
ALTER TYPE "SafetyHazardEventType" ADD VALUE IF NOT EXISTS 'RETURNED';
ALTER TYPE "SafetyHazardEventType" ADD VALUE IF NOT EXISTS 'REOPENED';

-- Assignment (claim/assignee) fields.
ALTER TABLE "SafetyHazard" ADD COLUMN IF NOT EXISTS "assignedToEmployeeId" UUID;
ALTER TABLE "SafetyHazard" ADD COLUMN IF NOT EXISTS "assignedByPrincipalId" UUID;
ALTER TABLE "SafetyHazard" ADD COLUMN IF NOT EXISTS "assignedAt" TIMESTAMPTZ;

-- Resolution submission fields (history until the next submission).
ALTER TABLE "SafetyHazard" ADD COLUMN IF NOT EXISTS "resolutionNotes" VARCHAR(2000);
ALTER TABLE "SafetyHazard" ADD COLUMN IF NOT EXISTS "resolutionDocumentIds" UUID[] NOT NULL DEFAULT '{}';
ALTER TABLE "SafetyHazard" ADD COLUMN IF NOT EXISTS "resolutionSubmittedByPrincipalId" UUID;
ALTER TABLE "SafetyHazard" ADD COLUMN IF NOT EXISTS "resolutionSubmittedAt" TIMESTAMPTZ;

-- Return / reopen metadata.
ALTER TABLE "SafetyHazard" ADD COLUMN IF NOT EXISTS "returnReason" VARCHAR(1000);
ALTER TABLE "SafetyHazard" ADD COLUMN IF NOT EXISTS "returnCount" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "SafetyHazard" ADD COLUMN IF NOT EXISTS "reopenReason" VARCHAR(1000);

CREATE INDEX IF NOT EXISTS "SafetyHazard_companyId_assignedToEmployeeId_status_idx"
    ON "SafetyHazard"("companyId", "assignedToEmployeeId", "status");

-- Slice 2 operation keys. RESPOND is leadership-inheritable like the other
-- field actions; CLOSE/REOPEN are verification-authority keys — never
-- inherited, always an explicit assignment.
INSERT INTO "OperationCatalogueEntry"("key","domain","name","description","sensitive","appliesTo","leadershipInheritable") VALUES
('SAFETY_HAZARD_RESPOND','SAFETY','Respond to hazard','Claim or be assigned a hazard and work its resolution',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
('SAFETY_HAZARD_CLOSE','SAFETY','Close hazard','Verify a submitted resolution and close the hazard',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE),
('SAFETY_HAZARD_REOPEN','SAFETY','Reopen hazard','Reopen a closed hazard with a recorded reason',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE)
ON CONFLICT ("key") DO NOTHING;
