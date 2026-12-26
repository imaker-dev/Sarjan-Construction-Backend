-- Machine Booking M5 — acceptance hardening. FORWARD ONLY, additive +
-- constraint-tightening; no rows are deleted or rewritten:
--
--   1. MachineAllocationReminder: composite tenant FK
--      (allocationId, companyId) -> MachineAllocation(id, companyId) so a
--      reminder can never reference another tenant's allocation even when
--      both individual ids exist. Pre-checked: the migration refuses to
--      run if any existing row is inconsistent instead of dropping it.
--   2. kind/status vocabulary + numeric CHECKs on the ledger.
--   3. Retry bookkeeping columns (nextAttemptAt, retried*).
--   4. MachineBookingMonitorCursor — durable per-phase keyset cursors so
--      bounded scans are also FAIR (wrap-around, restart-safe, multi-
--      worker-safe).
--   5. safetyDisruptionNotificationsEnabled — safety notifications are an
--      independent switch, not bundled under remindersEnabled.

-- ==========================================================================
-- 1. Data compatibility assertion — never silently drop mismatched rows.
-- ==========================================================================

DO $$
DECLARE mismatches bigint;
BEGIN
  SELECT count(*) INTO mismatches
  FROM "MachineAllocationReminder" r
  LEFT JOIN "MachineAllocation" a
    ON a."id" = r."allocationId" AND a."companyId" = r."companyId"
  WHERE a."id" IS NULL;
  IF mismatches > 0 THEN
    RAISE EXCEPTION 'machine_booking_m5_hardening: % MachineAllocationReminder rows violate tenant pairing — reconcile manually before applying this migration', mismatches;
  END IF;
END $$;

-- Swap the single-column allocation FK for the composite tenant FK.
ALTER TABLE "MachineAllocationReminder"
  DROP CONSTRAINT "MachineAllocationReminder_allocationId_fkey",
  ADD CONSTRAINT "MachineAllocationReminder_allocationId_companyId_fkey"
    FOREIGN KEY ("allocationId", "companyId")
    REFERENCES "MachineAllocation"("id", "companyId")
    ON DELETE CASCADE;

-- ==========================================================================
-- 2. Vocabulary + numeric integrity on the dispatch ledger.
-- ==========================================================================

ALTER TABLE "MachineAllocationReminder"
  ADD CONSTRAINT "MachineAllocationReminder_kind_check" CHECK ("kind" IN (
    'HANDOVER_UPCOMING',
    'RETURN_DUE',
    'WORK_FINISHED_PENDING',
    'RETURN_CONFIRM_PENDING',
    'LATE_RETURN',
    'SAFETY_DISRUPTION'
  )),
  ADD CONSTRAINT "MachineAllocationReminder_status_check" CHECK ("status" IN (
    'QUEUED',
    'DISPATCHING',
    'DISPATCHED',
    'SUPPRESSED',
    'FAILED',
    'NO_RECIPIENTS'
  )),
  ADD CONSTRAINT "MachineAllocationReminder_attempts_check" CHECK ("attempts" >= 0),
  ADD CONSTRAINT "MachineAllocationReminder_sequence_check" CHECK ("sequence" >= 0);

-- ==========================================================================
-- 3. Retry bookkeeping — bounded backoff + audited manual retry.
-- ==========================================================================

ALTER TABLE "MachineAllocationReminder"
  ADD COLUMN "nextAttemptAt"        TIMESTAMPTZ,
  ADD COLUMN "retriedByPrincipalId" UUID,
  ADD COLUMN "retriedAt"            TIMESTAMPTZ;

CREATE INDEX "MachineAllocationReminder_companyId_status_nextAttemptAt_idx"
  ON "MachineAllocationReminder"("companyId", "status", "nextAttemptAt");

-- ==========================================================================
-- 4. Durable sweep cursors.
-- ==========================================================================

CREATE TABLE "MachineBookingMonitorCursor" (
  "id"        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "companyId" UUID NOT NULL,
  "phase"     VARCHAR(80) NOT NULL,
  "cursor"    UUID,
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "MachineBookingMonitorCursor_companyId_fkey"
    FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE
);

CREATE UNIQUE INDEX "MachineBookingMonitorCursor_companyId_phase_key"
  ON "MachineBookingMonitorCursor"("companyId", "phase");

-- ==========================================================================
-- 5. Independent safety-notification switch.
-- ==========================================================================

ALTER TABLE "MachineBookingSettings"
  ADD COLUMN "safetyDisruptionNotificationsEnabled" BOOLEAN NOT NULL DEFAULT true;
