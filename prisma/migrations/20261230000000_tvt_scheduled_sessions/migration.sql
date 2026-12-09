-- TVT scheduled sessions (Slice 1): lifecycle on SafetyTvtSession, frozen
-- expectation roster, immutable correction history, and the SAFETY_TVT_*
-- operation catalogue keys. Legacy instant-log rows created by the
-- /attendance/tvt routes become CLOSED sessions — their gate semantics are
-- unchanged because attendance still reads SafetyTvtAttendee rows.

-- CreateEnum
CREATE TYPE "TvtSessionStatus" AS ENUM ('SCHEDULED', 'OPEN', 'CLOSED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "TvtStartMode" AS ENUM ('AUTOMATIC', 'MANUAL');

-- CreateEnum
CREATE TYPE "TvtAttendanceMethod" AS ENUM ('QR', 'MANUAL', 'BOTH');

-- CreateEnum
CREATE TYPE "TvtExpectationStatus" AS ENUM ('PENDING', 'PRESENT', 'ABSENT');

-- CreateEnum
CREATE TYPE "TvtMarkMethod" AS ENUM ('MANUAL', 'QR', 'CORRECTION', 'SYSTEM');

-- AlterTable — all additions nullable or defaulted so legacy rows stay valid
ALTER TABLE "SafetyTvtSession"
  ADD COLUMN "projectId" UUID,
  ADD COLUMN "title" VARCHAR(200),
  ADD COLUMN "description" VARCHAR(2000),
  ADD COLUMN "trainerName" VARCHAR(150),
  ADD COLUMN "meetingPoint" VARCHAR(200),
  ADD COLUMN "timezone" VARCHAR(60),
  ADD COLUMN "startMinutes" INTEGER,
  ADD COLUMN "endMinutes" INTEGER,
  ADD COLUMN "scheduledStartAt" TIMESTAMPTZ,
  ADD COLUMN "scheduledEndAt" TIMESTAMPTZ,
  ADD COLUMN "startMode" "TvtStartMode",
  ADD COLUMN "attendanceMethod" "TvtAttendanceMethod",
  ADD COLUMN "reminderOffsetsMin" INTEGER[] NOT NULL DEFAULT '{}',
  ADD COLUMN "status" "TvtSessionStatus" NOT NULL DEFAULT 'CLOSED',
  ADD COLUMN "startedAt" TIMESTAMPTZ,
  ADD COLUMN "startedByPrincipalId" UUID,
  ADD COLUMN "closedAt" TIMESTAMPTZ,
  ADD COLUMN "closedByPrincipalId" UUID,
  ADD COLUMN "cancelledAt" TIMESTAMPTZ,
  ADD COLUMN "cancelReason" VARCHAR(500),
  ADD COLUMN "cancelledByPrincipalId" UUID,
  ADD COLUMN "audience" JSONB,
  ADD COLUMN "expectedCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "createdByPrincipalId" UUID;

-- Legacy backfill: instant logs become CLOSED sessions closed at conductedAt,
-- with projectId resolved from their site. One consistent legacy state —
-- no COMPLETED status exists anywhere.
UPDATE "SafetyTvtSession" s
SET "closedAt" = s."conductedAt",
    "projectId" = st."projectId"
FROM "Site" st
WHERE st."id" = s."siteId" AND st."companyId" = s."companyId";

-- CreateTable
CREATE TABLE "SafetyTvtExpectation" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "sessionId" UUID NOT NULL,
    "employeeId" UUID NOT NULL,
    "expected" BOOLEAN NOT NULL DEFAULT true,
    "status" "TvtExpectationStatus" NOT NULL DEFAULT 'PENDING',
    "method" "TvtMarkMethod",
    "markedAt" TIMESTAMPTZ,
    "markedByPrincipalId" UUID,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "SafetyTvtExpectation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SafetyTvtCorrection" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "sessionId" UUID NOT NULL,
    "expectationId" UUID NOT NULL,
    "employeeId" UUID NOT NULL,
    "fromStatus" "TvtExpectationStatus" NOT NULL,
    "toStatus" "TvtExpectationStatus" NOT NULL,
    "reason" VARCHAR(500) NOT NULL,
    "correctedByPrincipalId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SafetyTvtCorrection_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SafetyTvtExpectation_id_companyId_key" ON "SafetyTvtExpectation"("id", "companyId");
CREATE UNIQUE INDEX "SafetyTvtExpectation_sessionId_employeeId_key" ON "SafetyTvtExpectation"("sessionId", "employeeId");
CREATE INDEX "SafetyTvtExpectation_companyId_sessionId_status_idx" ON "SafetyTvtExpectation"("companyId", "sessionId", "status");
CREATE INDEX "SafetyTvtCorrection_companyId_sessionId_idx" ON "SafetyTvtCorrection"("companyId", "sessionId");
CREATE INDEX "SafetyTvtCorrection_companyId_expectationId_idx" ON "SafetyTvtCorrection"("companyId", "expectationId");
CREATE INDEX "SafetyTvtSession_companyId_siteId_status_id_idx" ON "SafetyTvtSession"("companyId", "siteId", "status", "id");
CREATE INDEX "SafetyTvtSession_status_scheduledStartAt_idx" ON "SafetyTvtSession"("status", "scheduledStartAt");
CREATE INDEX "SafetyTvtSession_status_scheduledEndAt_idx" ON "SafetyTvtSession"("status", "scheduledEndAt");

-- AddForeignKey
ALTER TABLE "SafetyTvtExpectation" ADD CONSTRAINT "SafetyTvtExpectation_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SafetyTvtExpectation" ADD CONSTRAINT "SafetyTvtExpectation_sessionId_companyId_fkey" FOREIGN KEY ("sessionId", "companyId") REFERENCES "SafetyTvtSession"("id", "companyId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SafetyTvtExpectation" ADD CONSTRAINT "SafetyTvtExpectation_employeeId_companyId_fkey" FOREIGN KEY ("employeeId", "companyId") REFERENCES "Employee"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SafetyTvtCorrection" ADD CONSTRAINT "SafetyTvtCorrection_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SafetyTvtCorrection" ADD CONSTRAINT "SafetyTvtCorrection_sessionId_companyId_fkey" FOREIGN KEY ("sessionId", "companyId") REFERENCES "SafetyTvtSession"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SafetyTvtCorrection" ADD CONSTRAINT "SafetyTvtCorrection_expectationId_companyId_fkey" FOREIGN KEY ("expectationId", "companyId") REFERENCES "SafetyTvtExpectation"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Seed the SAFETY_TVT_* operation catalogue keys. Correction is never
-- leadership-inheritable — it always requires an explicit employee grant.
INSERT INTO "OperationCatalogueEntry"
  ("key", "domain", "name", "description", "sensitive", "appliesTo", "leadershipInheritable")
VALUES
  ('SAFETY_TVT_SESSION_VIEW','SAFETY','View toolbox talk sessions','View scheduled toolbox talk sessions and rosters',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
  ('SAFETY_TVT_SESSION_MANAGE','SAFETY','Manage toolbox talk sessions','Create, edit and cancel scheduled toolbox talk sessions',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
  ('SAFETY_TVT_SESSION_CONDUCT','SAFETY','Conduct toolbox talk sessions','Start and close toolbox talk sessions',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
  ('SAFETY_TVT_ATTENDANCE_RECORD','SAFETY','Record TVT attendance','Mark toolbox talk attendance manually or by QR',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
  ('SAFETY_TVT_ATTENDANCE_CORRECT','SAFETY','Correct TVT attendance','Correct finalized toolbox talk attendance records',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE)
ON CONFLICT ("key") DO NOTHING;
