-- Machine Health B2-2 acceptance hardening — additive lifecycle and retry
-- truth. Never rewrites existing rows or constraints.
--
--  1. MachineInspectionPlan.firstActivatedAt — the activation boundary.
--     Obligations never accrue for cycles whose due instant precedes first
--     activation: a backdated schedule start date bounds future cycles only;
--     it never manufactures pre-activation inspections.
--  2. MachineInspectionOccurrence.selectionInitializedAt — distinguishes an
--     intentionally empty evaluated selection (final) from an unevaluated
--     one, so retries can never expand an empty selection after fleet growth.
--  3. fanoutAttempts/lastFanoutError — bounded-retry truth: persistent
--     failures surface visibly; obligations are never deleted nor falsely
--     completed.

ALTER TABLE "MachineInspectionPlan"
  ADD COLUMN "firstActivatedAt" TIMESTAMPTZ;

ALTER TABLE "MachineInspectionOccurrence"
  ADD COLUMN "selectionInitializedAt" TIMESTAMPTZ,
  ADD COLUMN "fanoutAttempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "lastFanoutError" VARCHAR(1000);

-- Existing rows with a non-empty selection snapshot are retroactively
-- initialized truth: their snapshot was already the durable cutoff.
UPDATE "MachineInspectionOccurrence"
  SET "selectionInitializedAt" = "createdAt"
  WHERE "selectedMachineIds" <> '{}'::uuid[]
     OR "status" IN ('MATERIALIZED', 'MISSED', 'SUPERSEDED', 'CANCELLED');
