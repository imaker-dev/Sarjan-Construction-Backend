-- Recurring daily TVT schedules + schedule linkage on sessions.

CREATE TYPE "TvtScheduleStatus" AS ENUM ('ACTIVE', 'PAUSED');

CREATE TABLE "SafetyTvtRecurringSchedule" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "siteId" UUID NOT NULL,
    "projectId" UUID,
    "title" VARCHAR(200) NOT NULL,
    "description" VARCHAR(2000),
    "trainerName" VARCHAR(150),
    "meetingPoint" VARCHAR(200),
    "timezone" VARCHAR(60) NOT NULL,
    "startMinutes" INTEGER NOT NULL,
    "endMinutes" INTEGER NOT NULL,
    "attendanceMethod" "TvtAttendanceMethod" NOT NULL,
    "reminderOffsetsMin" INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[],
    "audience" JSONB NOT NULL,
    "expectedCount" INTEGER NOT NULL DEFAULT 0,
    "status" "TvtScheduleStatus" NOT NULL DEFAULT 'ACTIVE',
    "effectiveFrom" VARCHAR(10),
    "effectiveUntil" VARCHAR(10),
    "createdByPrincipalId" UUID,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,
    CONSTRAINT "SafetyTvtRecurringSchedule_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SafetyTvtRecurringSchedule_companyId_fkey"
        FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SafetyTvtRecurringSchedule_siteId_companyId_fkey"
        FOREIGN KEY ("siteId", "companyId") REFERENCES "Site"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE
);

ALTER TABLE "SafetyTvtSession"
    ADD COLUMN "scheduleId" UUID,
    ADD CONSTRAINT "SafetyTvtSession_scheduleId_fkey"
        FOREIGN KEY ("scheduleId") REFERENCES "SafetyTvtRecurringSchedule"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- One materialized session per schedule per local business date; NULL
-- scheduleId rows (manual sessions) never conflict.
CREATE UNIQUE INDEX "SafetyTvtSession_scheduleId_businessDate_key"
    ON "SafetyTvtSession"("scheduleId", "businessDate");

CREATE INDEX "SafetyTvtRecurringSchedule_companyId_siteId_idx"
    ON "SafetyTvtRecurringSchedule"("companyId", "siteId");
CREATE INDEX "SafetyTvtRecurringSchedule_status_idx"
    ON "SafetyTvtRecurringSchedule"("status");
