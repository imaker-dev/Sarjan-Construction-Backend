-- Machine Booking M5 — monitoring + reminder automation. ADDITIVE ONLY:
-- booking-settings reminder configuration columns and the durable
-- MachineAllocationReminder dispatch ledger. No lifecycle semantics change;
-- auto no-show/expiry remain OFF by default and are cut off by their
-- enabledAt stamps so enabling never sweeps a retrospective backlog.

-- ==========================================================================
-- 1. Booking-settings reminder configuration.
-- ==========================================================================

ALTER TABLE "MachineBookingSettings"
  ADD COLUMN "remindersEnabled"            BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "handoverReminderOffsets"     INTEGER[] NOT NULL DEFAULT '{}',
  ADD COLUMN "returnReminderOffsets"       INTEGER[] NOT NULL DEFAULT '{}',
  ADD COLUMN "workFinishedReminderMinutes" INTEGER NOT NULL DEFAULT 120,
  ADD COLUMN "returnConfirmReminderMinutes" INTEGER NOT NULL DEFAULT 60,
  ADD COLUMN "lateReturnCadenceMinutes"    INTEGER NOT NULL DEFAULT 60,
  ADD COLUMN "lateReturnReminderMaxCount"  INTEGER NOT NULL DEFAULT 3,
  ADD COLUMN "lateAffectedLeadHours"       INTEGER NOT NULL DEFAULT 24,
  ADD COLUMN "lateEscalateToLeadership"    BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "reminderCatchupHours"        INTEGER NOT NULL DEFAULT 24,
  ADD COLUMN "autoNoShowEnabledAt"         TIMESTAMPTZ,
  ADD COLUMN "autoExpireEnabledAt"         TIMESTAMPTZ;

-- ==========================================================================
-- 2. Durable reminder/dispatch ledger. The unique (allocation, kind,
--    episode) key is the dedupe identity: reschedule/extension produces a
--    new episode row while the sweep suppresses the obsolete QUEUED one.
-- ==========================================================================

CREATE TABLE "MachineAllocationReminder" (
  "id"                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "companyId"             UUID NOT NULL,
  "allocationId"          UUID NOT NULL,
  "kind"                  TEXT NOT NULL,
  "episodeKey"            TEXT NOT NULL,
  "sequence"              INTEGER NOT NULL DEFAULT 0,
  "scheduledFor"          TIMESTAMPTZ NOT NULL,
  "status"                TEXT NOT NULL DEFAULT 'QUEUED',
  "attempts"              INTEGER NOT NULL DEFAULT 0,
  "lastError"             TEXT,
  "recipientPrincipalIds" UUID[] NOT NULL DEFAULT '{}',
  "outboxEventKey"        TEXT,
  "dispatchedAt"          TIMESTAMPTZ,
  "suppressedAt"          TIMESTAMPTZ,
  "suppressReason"        TEXT,
  "createdAt"             TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt"             TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "MachineAllocationReminder_companyId_fkey"
    FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT,
  CONSTRAINT "MachineAllocationReminder_allocationId_fkey"
    FOREIGN KEY ("allocationId") REFERENCES "MachineAllocation"("id") ON DELETE CASCADE
);

CREATE UNIQUE INDEX "MachineAllocationReminder_companyId_allocationId_kind_episodeKey_key"
  ON "MachineAllocationReminder"("companyId", "allocationId", "kind", "episodeKey");
CREATE INDEX "MachineAllocationReminder_companyId_status_scheduledFor_idx"
  ON "MachineAllocationReminder"("companyId", "status", "scheduledFor");
CREATE INDEX "MachineAllocationReminder_companyId_allocationId_idx"
  ON "MachineAllocationReminder"("companyId", "allocationId");
