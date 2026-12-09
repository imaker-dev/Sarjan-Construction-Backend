-- TVT Reminders: PI-configurable reminders for Safety & Site Engineers (default 15m before TVT)

CREATE TYPE "TvtReminderScheduleType" AS ENUM ('RECURRING_DAILY', 'ONE_TIME');
CREATE TYPE "TvtReminderStatus" AS ENUM ('ACTIVE', 'PAUSED', 'COMPLETED', 'ARCHIVED');
CREATE TYPE "TvtReminderDispatchStatus" AS ENUM ('SENT', 'SKIPPED_HOLIDAY', 'SKIPPED_TVT_LOGGED', 'SKIPPED_INACTIVE_SITE');

CREATE TABLE "TvtReminder" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "companyId" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "siteId" UUID NOT NULL,
    "title" VARCHAR(200) NOT NULL,
    "notes" VARCHAR(1000),
    "scheduleType" "TvtReminderScheduleType" NOT NULL DEFAULT 'RECURRING_DAILY',
    "scheduledDate" VARCHAR(10),
    "daysOfWeek" INTEGER[] NOT NULL DEFAULT ARRAY[1, 2, 3, 4, 5, 6],
    "tvtTime" VARCHAR(5) NOT NULL,
    "leadMinutes" INTEGER NOT NULL DEFAULT 15,
    "timezone" VARCHAR(60) NOT NULL DEFAULT 'Asia/Kolkata',
    "targetDepartmentCategories" "DepartmentCategory"[] NOT NULL DEFAULT ARRAY['SAFETY'::"DepartmentCategory"],
    "targetRoleKeys" TEXT[] NOT NULL DEFAULT ARRAY['SITE_ENGINEER'],
    "targetEmployeeIds" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
    "status" "TvtReminderStatus" NOT NULL DEFAULT 'ACTIVE',
    "lastDispatchedDate" VARCHAR(10),
    "createdByPrincipalId" UUID NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TvtReminder_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "TvtReminder_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "TvtReminder_projectId_companyId_fkey" FOREIGN KEY ("projectId", "companyId") REFERENCES "Project"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "TvtReminder_siteId_companyId_fkey" FOREIGN KEY ("siteId", "companyId") REFERENCES "Site"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "TvtReminder_id_companyId_key" ON "TvtReminder"("id", "companyId");
CREATE INDEX "TvtReminder_companyId_siteId_status_id_idx" ON "TvtReminder"("companyId", "siteId", "status", "id");
CREATE INDEX "TvtReminder_status_scheduleType_idx" ON "TvtReminder"("status", "scheduleType");

CREATE TABLE "TvtReminderDispatch" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "companyId" UUID NOT NULL,
    "reminderId" UUID NOT NULL,
    "businessDate" VARCHAR(10) NOT NULL,
    "status" "TvtReminderDispatchStatus" NOT NULL,
    "recipientCount" INTEGER NOT NULL DEFAULT 0,
    "dispatchedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TvtReminderDispatch_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "TvtReminderDispatch_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "TvtReminderDispatch_reminderId_companyId_fkey" FOREIGN KEY ("reminderId", "companyId") REFERENCES "TvtReminder"("id", "companyId") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "TvtReminderDispatch_reminderId_businessDate_key" ON "TvtReminderDispatch"("reminderId", "businessDate");
CREATE INDEX "TvtReminderDispatch_companyId_businessDate_idx" ON "TvtReminderDispatch"("companyId", "businessDate");
