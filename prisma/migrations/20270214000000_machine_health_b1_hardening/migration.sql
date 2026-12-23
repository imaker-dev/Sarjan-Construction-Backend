-- Machine Health B1 acceptance-hardening. Additive-only; no existing row is
-- rewritten. NULLs carry pre-hardening semantics and are interpreted safely:
--   * routing mode NULL with no configured department = configuration gap,
--     never a silent machinery-department fallback
--   * scan boundary NULL = the initial-receipt backstop scan is DISABLED —
--     pre-existing fleet machines are never silently backfilled; an authorized
--     rollout consciously sets the boundary
--   * reconcile cursor NULL = sweep starts at the beginning of the keyspace

-- F2: exactly one final review outcome per submission revision. Retries of the
-- same decision hit this constraint and resolve to the persisted winner.
CREATE UNIQUE INDEX "MachineHealthReportReview_reportId_revision_key"
  ON "MachineHealthReportReview"("reportId","revision");

-- F3/F4: explicit initial-receipt routing policy + rollout scan boundary.
--   initialReceiptRoutingMode:
--     NULL + initialReceiptDepartmentId set  -> CONFIGURED_DEPARTMENT (legacy)
--     'MACHINE_DEPARTMENT'                   -> explicit, conscious fallback
--     NULL + no department                   -> UNCONFIGURED (configuration gap)
--   initialReceiptScanSince: the backstop scan only considers machines created
--     at/after this boundary. NULL disables the scan entirely.
-- F6: reconcileCursor — durable bounded-traversal position so repeated sweeps
--     eventually reach every task instead of re-scanning the same first batch.
ALTER TABLE "MachineInspectionSettings"
  ADD COLUMN "initialReceiptRoutingMode" VARCHAR(40),
  ADD COLUMN "initialReceiptScanSince" TIMESTAMPTZ,
  ADD COLUMN "reconcileCursor" UUID;

ALTER TABLE "MachineInspectionSettings"
  ADD CONSTRAINT "MachineInspectionSettings_routing_mode_check"
  CHECK ("initialReceiptRoutingMode" IS NULL OR "initialReceiptRoutingMode" IN ('MACHINE_DEPARTMENT','CONFIGURED_DEPARTMENT'));
