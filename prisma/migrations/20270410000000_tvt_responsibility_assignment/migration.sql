-- TVT responsibility assignment: one responsible Safety-department employee
-- per session (NULL = unassigned, the valid default for legacy rows and
-- sessions awaiting assignment), an immutable assignment ledger, and a
-- prospective default assignee on recurring schedules.

ALTER TABLE "SafetyTvtSession"
  ADD COLUMN "assignedToEmployeeId" UUID,
  ADD COLUMN "assignedAt" TIMESTAMPTZ(6),
  ADD COLUMN "assignedByPrincipalId" UUID;

ALTER TABLE "SafetyTvtRecurringSchedule"
  ADD COLUMN "defaultAssigneeId" UUID;

CREATE TABLE "SafetyTvtSessionAssignment" (
  "id" UUID NOT NULL,
  "companyId" UUID NOT NULL,
  "sessionId" UUID NOT NULL,
  "action" VARCHAR(12) NOT NULL,
  "fromEmployeeId" UUID,
  "toEmployeeId" UUID,
  "reason" VARCHAR(500),
  "actorPrincipalId" UUID NOT NULL,
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "SafetyTvtSessionAssignment_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SafetyTvtSessionAssignment_id_companyId_key"
  ON "SafetyTvtSessionAssignment"("id", "companyId");
CREATE INDEX "SafetyTvtSessionAssignment_companyId_sessionId_createdAt_idx"
  ON "SafetyTvtSessionAssignment"("companyId", "sessionId", "createdAt");
CREATE INDEX "SafetyTvtSession_companyId_assignedToEmployeeId_status_id_idx"
  ON "SafetyTvtSession"("companyId", "assignedToEmployeeId", "status", "id");

ALTER TABLE "SafetyTvtSession"
  ADD CONSTRAINT "SafetyTvtSession_assignedToEmployeeId_companyId_fkey"
  FOREIGN KEY ("assignedToEmployeeId", "companyId")
  REFERENCES "Employee"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "SafetyTvtSessionAssignment"
  ADD CONSTRAINT "SafetyTvtSessionAssignment_companyId_fkey"
  FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "SafetyTvtSessionAssignment"
  ADD CONSTRAINT "SafetyTvtSessionAssignment_sessionId_companyId_fkey"
  FOREIGN KEY ("sessionId", "companyId")
  REFERENCES "SafetyTvtSession"("id", "companyId") ON DELETE CASCADE ON UPDATE CASCADE;
