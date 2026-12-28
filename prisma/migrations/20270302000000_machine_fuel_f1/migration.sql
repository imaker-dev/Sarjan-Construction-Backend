-- Diesel/Fuel F1 — storage, stock accounting, receipts, counts, adjustments,
-- reversals, transfers, low-stock alerts. FORWARD ONLY, additive new tables +
-- additive operation catalogue rows; no existing rows modified. The operation
-- backfill uses ON CONFLICT DO NOTHING — pre-existing INACTIVE/disabled rows
-- are never re-activated. Applied ONLY to approved disposable test
-- infrastructure during development.

-- ==========================================================================
-- 1. Storage point. postedBalanceLitres is a cached ledger projection mutated
--    only inside posting transactions by atomic guarded increment; the CHECK
--    is the database backstop, not the proof of ledger agreement (that proof
--    is the serialized posting core + reconciliation verification).
-- ==========================================================================

CREATE TABLE "MachineFuelStorage" (
  "id"                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "companyId"                UUID NOT NULL,
  "projectId"                UUID NOT NULL,
  "siteId"                   UUID NOT NULL,
  "code"                     VARCHAR(40) NOT NULL,
  "name"                     VARCHAR(200) NOT NULL,
  "locationText"             VARCHAR(500),
  "fuelType"                 VARCHAR(20) NOT NULL DEFAULT 'DIESEL',
  "measuredCapacityLitres"   DECIMAL(14,3),
  "measurementMethod"        VARCHAR(30) NOT NULL DEFAULT 'MANUAL_ESTIMATE',
  "calibrationJson"          JSONB,
  "departmentId"             UUID NOT NULL,
  "active"                   BOOLEAN NOT NULL DEFAULT true,
  "deactivatedAt"            TIMESTAMPTZ,
  "deactivationReason"       VARCHAR(500),
  "initializedAt"            TIMESTAMPTZ,
  "postedBalanceLitres"      DECIMAL(14,3) NOT NULL DEFAULT 0,
  "ledgerVersion"            INTEGER NOT NULL DEFAULT 0,
  "lowStockThresholdLitres"  DECIMAL(14,3) NOT NULL DEFAULT 500,
  "lowStockRecoveryLitres"   DECIMAL(14,3),
  "lowStockAlertsEnabled"    BOOLEAN NOT NULL DEFAULT true,
  "reminderCadenceMinutes"   INTEGER,
  "reminderMaxCount"         INTEGER NOT NULL DEFAULT 0,
  "version"                  INTEGER NOT NULL DEFAULT 1,
  "createdByPrincipalId"     UUID NOT NULL,
  "createdAt"                TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt"                TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "MachineFuelStorage_companyId_fkey"
    FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT,
  CONSTRAINT "MachineFuelStorage_balance_nonnegative" CHECK ("postedBalanceLitres" >= 0),
  CONSTRAINT "MachineFuelStorage_capacity_positive" CHECK ("measuredCapacityLitres" IS NULL OR "measuredCapacityLitres" > 0),
  CONSTRAINT "MachineFuelStorage_threshold_nonnegative" CHECK ("lowStockThresholdLitres" >= 0),
  CONSTRAINT "MachineFuelStorage_recovery_positive" CHECK ("lowStockRecoveryLitres" IS NULL OR "lowStockRecoveryLitres" >= 0),
  CONSTRAINT "MachineFuelStorage_measurement_method" CHECK ("measurementMethod" IN ('DIP_ROD','GAUGE','FLOWMETER','MANUAL_ESTIMATE')),
  CONSTRAINT "MachineFuelStorage_fueltype_diesel" CHECK ("fuelType" = 'DIESEL'),
  CONSTRAINT "MachineFuelStorage_reminder_bounds" CHECK ("reminderMaxCount" >= 0 AND "reminderMaxCount" <= 100 AND ("reminderCadenceMinutes" IS NULL OR ("reminderCadenceMinutes" >= 5 AND "reminderCadenceMinutes" <= 10080)))
);

CREATE UNIQUE INDEX "MachineFuelStorage_companyId_code_key" ON "MachineFuelStorage"("companyId", "code");
CREATE UNIQUE INDEX "MachineFuelStorage_id_companyId_key" ON "MachineFuelStorage"("id", "companyId");
CREATE INDEX "MachineFuelStorage_companyId_siteId_idx" ON "MachineFuelStorage"("companyId", "siteId");
CREATE INDEX "MachineFuelStorage_companyId_departmentId_idx" ON "MachineFuelStorage"("companyId", "departmentId");

-- ==========================================================================
-- 2. Append-only stock ledger. postingSeq is the truth order; effectiveAt is
--    the actor-declared observation time and never reorders the ledger.
--    Direction rule: exactly one of in/out positive for movement types;
--    OPENING_BALANCE alone may be zero-zero so a genuine empty opening is
--    distinguishable from missing initialization.
-- ==========================================================================

CREATE TABLE "MachineFuelLedgerEntry" (
  "id"                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "companyId"           UUID NOT NULL,
  "storageId"           UUID NOT NULL,
  "projectId"           UUID NOT NULL,
  "siteId"              UUID NOT NULL,
  "entryCode"           VARCHAR(80) NOT NULL,
  "entryType"           VARCHAR(30) NOT NULL,
  "quantityInLitres"    DECIMAL(14,3) NOT NULL DEFAULT 0,
  "quantityOutLitres"   DECIMAL(14,3) NOT NULL DEFAULT 0,
  "balanceAfterLitres"  DECIMAL(14,3) NOT NULL,
  "ledgerVersionAfter"  INTEGER NOT NULL,
  "postingSeq"          INTEGER NOT NULL,
  "effectiveAt"         TIMESTAMPTZ NOT NULL,
  "postedAt"            TIMESTAMPTZ NOT NULL DEFAULT now(),
  "machineId"           UUID,
  "receiptId"           UUID,
  "transferId"          UUID,
  "adjustmentId"        UUID,
  "countId"             UUID,
  "reversalId"          UUID,
  "reversalOfEntryId"   UUID,
  "actorPrincipalId"    UUID NOT NULL,
  "reasonText"          VARCHAR(1000),
  "evidenceDocumentIds" UUID[] NOT NULL DEFAULT '{}',
  "metaJson"            JSONB,
  "reversedByEntryId"   UUID,

  CONSTRAINT "MachineFuelLedgerEntry_companyId_fkey"
    FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT,
  CONSTRAINT "MachineFuelLedgerEntry_storage_fkey"
    FOREIGN KEY ("storageId", "companyId") REFERENCES "MachineFuelStorage"("id", "companyId") ON DELETE RESTRICT,
  CONSTRAINT "MachineFuelLedgerEntry_type_check" CHECK ("entryType" IN (
    'OPENING_BALANCE','RECEIPT','ISSUE_MACHINE','RETURN_FROM_MACHINE','RETURN_TO_SUPPLIER',
    'TRANSFER_OUT','TRANSFER_IN','ADJUSTMENT_GAIN','ADJUSTMENT_LOSS','REVERSAL')),
  CONSTRAINT "MachineFuelLedgerEntry_quantities_nonnegative" CHECK ("quantityInLitres" >= 0 AND "quantityOutLitres" >= 0),
  CONSTRAINT "MachineFuelLedgerEntry_direction_check" CHECK (
    ("entryType" = 'OPENING_BALANCE' AND "quantityOutLitres" = 0)
    OR ("entryType" <> 'OPENING_BALANCE' AND (
      ("quantityInLitres" > 0 AND "quantityOutLitres" = 0) OR ("quantityOutLitres" > 0 AND "quantityInLitres" = 0)
    ))
  ),
  CONSTRAINT "MachineFuelLedgerEntry_direction_matches_type" CHECK (
    ("entryType" IN ('RECEIPT','RETURN_FROM_MACHINE','TRANSFER_IN','ADJUSTMENT_GAIN') AND "quantityInLitres" > 0)
    OR ("entryType" IN ('ISSUE_MACHINE','RETURN_TO_SUPPLIER','TRANSFER_OUT','ADJUSTMENT_LOSS') AND "quantityOutLitres" > 0)
    OR ("entryType" = 'OPENING_BALANCE')
    OR ("entryType" = 'REVERSAL')
  ),
  CONSTRAINT "MachineFuelLedgerEntry_balance_nonnegative" CHECK ("balanceAfterLitres" >= 0),
  CONSTRAINT "MachineFuelLedgerEntry_seq_positive" CHECK ("postingSeq" > 0)
);

CREATE UNIQUE INDEX "MachineFuelLedgerEntry_companyId_entryCode_key" ON "MachineFuelLedgerEntry"("companyId", "entryCode");
CREATE UNIQUE INDEX "MachineFuelLedgerEntry_storageId_postingSeq_key" ON "MachineFuelLedgerEntry"("storageId", "postingSeq");
CREATE UNIQUE INDEX "MachineFuelLedgerEntry_id_companyId_key" ON "MachineFuelLedgerEntry"("id", "companyId");
CREATE INDEX "MachineFuelLedgerEntry_companyId_storageId_postingSeq_idx" ON "MachineFuelLedgerEntry"("companyId", "storageId", "postingSeq");
CREATE INDEX "MachineFuelLedgerEntry_companyId_siteId_idx" ON "MachineFuelLedgerEntry"("companyId", "siteId");
CREATE INDEX "MachineFuelLedgerEntry_companyId_entryType_idx" ON "MachineFuelLedgerEntry"("companyId", "entryType");

-- ==========================================================================
-- 3. Supplier receipt — DRAFT|POSTED|DISCARDED.
-- ==========================================================================

CREATE TABLE "MachineFuelReceipt" (
  "id"                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "companyId"              UUID NOT NULL,
  "storageId"              UUID NOT NULL,
  "projectId"              UUID NOT NULL,
  "siteId"                 UUID NOT NULL,
  "status"                 VARCHAR(20) NOT NULL DEFAULT 'DRAFT',
  "supplierName"           VARCHAR(200),
  "supplierReference"      VARCHAR(120),
  "deliveredAt"            TIMESTAMPTZ NOT NULL,
  "serverReceivedAt"       TIMESTAMPTZ,
  "challanNumber"          VARCHAR(80),
  "invoiceNumber"          VARCHAR(80),
  "referenceNumber"        VARCHAR(80),
  "statedQuantityLitres"   DECIMAL(14,3),
  "actualQuantityLitres"   DECIMAL(14,3) NOT NULL,
  "discrepancyLitres"      DECIMAL(14,3),
  "discrepancyNote"        VARCHAR(500),
  "unitPriceInr"           DECIMAL(18,2),
  "totalPriceInr"          DECIMAL(18,2),
  "currency"               VARCHAR(3) NOT NULL DEFAULT 'INR',
  "vehicleRegistration"    VARCHAR(40),
  "receivedFromText"       VARCHAR(200),
  "receiptSlipDocumentIds" UUID[] NOT NULL DEFAULT '{}',
  "photoDocumentIds"       UUID[] NOT NULL DEFAULT '{}',
  "remarks"                VARCHAR(1000),
  "createdByPrincipalId"   UUID NOT NULL,
  "postedByPrincipalId"    UUID,
  "ledgerEntryId"          UUID,
  "version"                INTEGER NOT NULL DEFAULT 1,
  "createdAt"              TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt"              TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "MachineFuelReceipt_companyId_fkey"
    FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT,
  CONSTRAINT "MachineFuelReceipt_storage_fkey"
    FOREIGN KEY ("storageId", "companyId") REFERENCES "MachineFuelStorage"("id", "companyId") ON DELETE RESTRICT,
  CONSTRAINT "MachineFuelReceipt_status_check" CHECK ("status" IN ('DRAFT','POSTED','DISCARDED')),
  CONSTRAINT "MachineFuelReceipt_actual_positive" CHECK ("actualQuantityLitres" > 0),
  CONSTRAINT "MachineFuelReceipt_stated_positive" CHECK ("statedQuantityLitres" IS NULL OR "statedQuantityLitres" >= 0),
  CONSTRAINT "MachineFuelReceipt_prices_nonnegative" CHECK (("unitPriceInr" IS NULL OR "unitPriceInr" >= 0) AND ("totalPriceInr" IS NULL OR "totalPriceInr" >= 0)),
  CONSTRAINT "MachineFuelReceipt_currency_inr" CHECK ("currency" = 'INR')
);

CREATE UNIQUE INDEX "MachineFuelReceipt_id_companyId_key" ON "MachineFuelReceipt"("id", "companyId");
CREATE INDEX "MachineFuelReceipt_companyId_storageId_status_idx" ON "MachineFuelReceipt"("companyId", "storageId", "status");
CREATE INDEX "MachineFuelReceipt_companyId_siteId_idx" ON "MachineFuelReceipt"("companyId", "siteId");

-- ==========================================================================
-- 4. Physical stock count — observation only.
-- ==========================================================================

CREATE TABLE "MachineFuelStockCount" (
  "id"                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "companyId"              UUID NOT NULL,
  "storageId"              UUID NOT NULL,
  "projectId"              UUID NOT NULL,
  "siteId"                 UUID NOT NULL,
  "countedAt"              TIMESTAMPTZ NOT NULL,
  "serverRecordedAt"       TIMESTAMPTZ NOT NULL DEFAULT now(),
  "pinnedLedgerVersion"    INTEGER NOT NULL,
  "expectedQuantityLitres" DECIMAL(14,3) NOT NULL,
  "observedQuantityLitres" DECIMAL(14,3) NOT NULL,
  "varianceLitres"         DECIMAL(14,3) NOT NULL,
  "measurementMethod"      VARCHAR(30) NOT NULL,
  "evidenceDocumentIds"    UUID[] NOT NULL DEFAULT '{}',
  "note"                   VARCHAR(1000),
  "staleMovementWarning"   BOOLEAN NOT NULL DEFAULT false,
  "movementsAfterPinJson"  JSONB,
  "status"                 VARCHAR(20) NOT NULL DEFAULT 'RECORDED',
  "countedByPrincipalId"   UUID NOT NULL,
  "reviewedByPrincipalId"  UUID,
  "reviewedAt"             TIMESTAMPTZ,
  "adjustmentId"           UUID,
  "version"                INTEGER NOT NULL DEFAULT 1,
  "createdAt"              TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "MachineFuelStockCount_companyId_fkey"
    FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT,
  CONSTRAINT "MachineFuelStockCount_storage_fkey"
    FOREIGN KEY ("storageId", "companyId") REFERENCES "MachineFuelStorage"("id", "companyId") ON DELETE RESTRICT,
  CONSTRAINT "MachineFuelStockCount_status_check" CHECK ("status" IN ('RECORDED','ACCEPTED','ADJUSTMENT_POSTED','REJECTED')),
  CONSTRAINT "MachineFuelStockCount_observed_nonnegative" CHECK ("observedQuantityLitres" >= 0),
  CONSTRAINT "MachineFuelStockCount_method_check" CHECK ("measurementMethod" IN ('DIP_ROD','GAUGE','FLOWMETER','MANUAL_ESTIMATE'))
);

CREATE UNIQUE INDEX "MachineFuelStockCount_id_companyId_key" ON "MachineFuelStockCount"("id", "companyId");
CREATE INDEX "MachineFuelStockCount_companyId_storageId_status_idx" ON "MachineFuelStockCount"("companyId", "storageId", "status");

-- ==========================================================================
-- 5. Manual adjustment — proposal/approval lifecycle.
-- ==========================================================================

CREATE TABLE "MachineFuelAdjustment" (
  "id"                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "companyId"             UUID NOT NULL,
  "storageId"             UUID NOT NULL,
  "projectId"             UUID NOT NULL,
  "siteId"                UUID NOT NULL,
  "kind"                  VARCHAR(10) NOT NULL,
  "quantityLitres"        DECIMAL(14,3) NOT NULL,
  "reasonText"            VARCHAR(1000) NOT NULL,
  "evidenceDocumentIds"   UUID[] NOT NULL DEFAULT '{}',
  "countId"               UUID,
  "status"                VARCHAR(20) NOT NULL DEFAULT 'PENDING_APPROVAL',
  "proposedByPrincipalId" UUID NOT NULL,
  "proposedAt"            TIMESTAMPTZ NOT NULL DEFAULT now(),
  "decidedByPrincipalId"  UUID,
  "decidedAt"             TIMESTAMPTZ,
  "decisionNote"          VARCHAR(500),
  "autoApproved"          BOOLEAN NOT NULL DEFAULT false,
  "ledgerEntryId"         UUID,
  "version"               INTEGER NOT NULL DEFAULT 1,
  "createdAt"             TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "MachineFuelAdjustment_companyId_fkey"
    FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT,
  CONSTRAINT "MachineFuelAdjustment_storage_fkey"
    FOREIGN KEY ("storageId", "companyId") REFERENCES "MachineFuelStorage"("id", "companyId") ON DELETE RESTRICT,
  CONSTRAINT "MachineFuelAdjustment_kind_check" CHECK ("kind" IN ('GAIN','LOSS')),
  CONSTRAINT "MachineFuelAdjustment_status_check" CHECK ("status" IN ('PENDING_APPROVAL','APPROVED','REJECTED')),
  CONSTRAINT "MachineFuelAdjustment_quantity_positive" CHECK ("quantityLitres" > 0)
);

CREATE UNIQUE INDEX "MachineFuelAdjustment_id_companyId_key" ON "MachineFuelAdjustment"("id", "companyId");
CREATE INDEX "MachineFuelAdjustment_companyId_storageId_status_idx" ON "MachineFuelAdjustment"("companyId", "storageId", "status");

-- ==========================================================================
-- 6. Reversal — one per target entry, two-step.
-- ==========================================================================

CREATE TABLE "MachineFuelReversal" (
  "id"                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "companyId"             UUID NOT NULL,
  "storageId"             UUID NOT NULL,
  "projectId"             UUID NOT NULL,
  "siteId"                UUID NOT NULL,
  "targetLedgerEntryId"   UUID NOT NULL,
  "reasonText"            VARCHAR(1000) NOT NULL,
  "evidenceDocumentIds"   UUID[] NOT NULL DEFAULT '{}',
  "status"                VARCHAR(20) NOT NULL DEFAULT 'PENDING_APPROVAL',
  "proposedByPrincipalId" UUID NOT NULL,
  "decidedByPrincipalId"  UUID,
  "decidedAt"             TIMESTAMPTZ,
  "decisionNote"          VARCHAR(500),
  "reversalLedgerEntryId" UUID,
  "version"               INTEGER NOT NULL DEFAULT 1,
  "createdAt"             TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "MachineFuelReversal_companyId_fkey"
    FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT,
  CONSTRAINT "MachineFuelReversal_storage_fkey"
    FOREIGN KEY ("storageId", "companyId") REFERENCES "MachineFuelStorage"("id", "companyId") ON DELETE RESTRICT,
  CONSTRAINT "MachineFuelReversal_target_fkey"
    FOREIGN KEY ("targetLedgerEntryId", "companyId") REFERENCES "MachineFuelLedgerEntry"("id", "companyId") ON DELETE RESTRICT,
  CONSTRAINT "MachineFuelReversal_status_check" CHECK ("status" IN ('PENDING_APPROVAL','APPROVED','REJECTED'))
);

CREATE UNIQUE INDEX "MachineFuelReversal_id_companyId_key" ON "MachineFuelReversal"("id", "companyId");
CREATE UNIQUE INDEX "MachineFuelReversal_one_pending_per_target" ON "MachineFuelReversal"("companyId", "targetLedgerEntryId") WHERE "status" = 'PENDING_APPROVAL';
CREATE INDEX "MachineFuelReversal_companyId_storageId_status_idx" ON "MachineFuelReversal"("companyId", "storageId", "status");

-- ==========================================================================
-- 7. Transfer — explicit in-transit accounting.
-- ==========================================================================

CREATE TABLE "MachineFuelTransfer" (
  "id"                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "companyId"                UUID NOT NULL,
  "sourceStorageId"          UUID NOT NULL,
  "destinationStorageId"     UUID NOT NULL,
  "projectId"                UUID NOT NULL,
  "siteId"                   UUID NOT NULL,
  "destinationProjectId"     UUID NOT NULL,
  "destinationSiteId"        UUID NOT NULL,
  "status"                   VARCHAR(24) NOT NULL DEFAULT 'DRAFT',
  "dispatchedQuantityLitres" DECIMAL(14,3) NOT NULL,
  "totalReceivedLitres"      DECIMAL(14,3) NOT NULL DEFAULT 0,
  "totalReturnedLitres"      DECIMAL(14,3) NOT NULL DEFAULT 0,
  "lossAcceptedLitres"       DECIMAL(14,3) NOT NULL DEFAULT 0,
  "excessRecordedLitres"     DECIMAL(14,3) NOT NULL DEFAULT 0,
  "reasonText"               VARCHAR(1000) NOT NULL,
  "evidenceDocumentIds"      UUID[] NOT NULL DEFAULT '{}',
  "createdByPrincipalId"     UUID NOT NULL,
  "dispatchedByPrincipalId"  UUID,
  "dispatchedAt"             TIMESTAMPTZ,
  "sourceLedgerEntryId"      UUID,
  "closedByPrincipalId"      UUID,
  "closedAt"                 TIMESTAMPTZ,
  "closureNote"              VARCHAR(500),
  "version"                  INTEGER NOT NULL DEFAULT 1,
  "createdAt"                TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt"                TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "MachineFuelTransfer_companyId_fkey"
    FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT,
  CONSTRAINT "MachineFuelTransfer_source_fkey"
    FOREIGN KEY ("sourceStorageId", "companyId") REFERENCES "MachineFuelStorage"("id", "companyId") ON DELETE RESTRICT,
  CONSTRAINT "MachineFuelTransfer_destination_fkey"
    FOREIGN KEY ("destinationStorageId", "companyId") REFERENCES "MachineFuelStorage"("id", "companyId") ON DELETE RESTRICT,
  CONSTRAINT "MachineFuelTransfer_status_check" CHECK ("status" IN ('DRAFT','IN_TRANSIT','RECEIVED','DISPUTED','CLOSED','RETURNED_TO_SOURCE','CANCELLED')),
  CONSTRAINT "MachineFuelTransfer_quantity_positive" CHECK ("dispatchedQuantityLitres" > 0),
  CONSTRAINT "MachineFuelTransfer_totals_nonnegative" CHECK ("totalReceivedLitres" >= 0 AND "totalReturnedLitres" >= 0 AND "lossAcceptedLitres" >= 0 AND "excessRecordedLitres" >= 0),
  CONSTRAINT "MachineFuelTransfer_distinct_storages" CHECK ("sourceStorageId" <> "destinationStorageId")
);

CREATE UNIQUE INDEX "MachineFuelTransfer_id_companyId_key" ON "MachineFuelTransfer"("id", "companyId");
CREATE INDEX "MachineFuelTransfer_companyId_source_idx" ON "MachineFuelTransfer"("companyId", "sourceStorageId", "status");
CREATE INDEX "MachineFuelTransfer_companyId_destination_idx" ON "MachineFuelTransfer"("companyId", "destinationStorageId", "status");

-- ==========================================================================
-- 8. Low-stock alert episode — one OPEN per storage (partial unique index).
-- ==========================================================================

CREATE TABLE "MachineFuelAlertEpisode" (
  "id"                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "companyId"                UUID NOT NULL,
  "storageId"                UUID NOT NULL,
  "projectId"                UUID NOT NULL,
  "siteId"                   UUID NOT NULL,
  "status"                   VARCHAR(12) NOT NULL DEFAULT 'OPEN',
  "openedAt"                 TIMESTAMPTZ NOT NULL DEFAULT now(),
  "openedAtBalanceLitres"    DECIMAL(14,3) NOT NULL,
  "thresholdLitres"          DECIMAL(14,3) NOT NULL,
  "resolvedAt"               TIMESTAMPTZ,
  "resolvedAtBalanceLitres"  DECIMAL(14,3),
  "resolutionReason"         VARCHAR(30),
  "notificationsSent"        INTEGER NOT NULL DEFAULT 0,
  "lastNotifiedAt"           TIMESTAMPTZ,
  "nextReminderAt"           TIMESTAMPTZ,
  "acknowledgedByPrincipalIds" UUID[] NOT NULL DEFAULT '{}',
  "createdAt"                TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "MachineFuelAlertEpisode_companyId_fkey"
    FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT,
  CONSTRAINT "MachineFuelAlertEpisode_storage_fkey"
    FOREIGN KEY ("storageId", "companyId") REFERENCES "MachineFuelStorage"("id", "companyId") ON DELETE RESTRICT,
  CONSTRAINT "MachineFuelAlertEpisode_status_check" CHECK ("status" IN ('OPEN','RESOLVED')),
  CONSTRAINT "MachineFuelAlertEpisode_resolution_check" CHECK ("resolutionReason" IS NULL OR "resolutionReason" IN ('REPLENISHED','THRESHOLD_CHANGED','DEACTIVATED'))
);

CREATE UNIQUE INDEX "MachineFuelAlertEpisode_id_companyId_key" ON "MachineFuelAlertEpisode"("id", "companyId");
CREATE UNIQUE INDEX "MachineFuelAlertEpisode_one_open_per_storage" ON "MachineFuelAlertEpisode"("storageId") WHERE "status" = 'OPEN';
CREATE INDEX "MachineFuelAlertEpisode_companyId_storageId_status_idx" ON "MachineFuelAlertEpisode"("companyId", "storageId", "status");

-- ==========================================================================
-- 9. Company fuel settings singleton.
-- ==========================================================================

CREATE TABLE "CompanyFuelSettings" (
  "id"                               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "companyId"                        UUID NOT NULL,
  "directIssueEnabled"               BOOLEAN NOT NULL DEFAULT false,
  "adjustmentAutoApproveBelowLitres" DECIMAL(14,3),
  "consumptionHourFallbackEnabled"   BOOLEAN NOT NULL DEFAULT false,
  "lowStockEmailEnabled"             BOOLEAN NOT NULL DEFAULT false,
  "version"                          INTEGER NOT NULL DEFAULT 1,
  "updatedByPrincipalId"             UUID,
  "createdAt"                        TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt"                        TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "CompanyFuelSettings_companyId_fkey"
    FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT,
  CONSTRAINT "CompanyFuelSettings_autoapprove_positive" CHECK ("adjustmentAutoApproveBelowLitres" IS NULL OR "adjustmentAutoApproveBelowLitres" >= 0)
);

CREATE UNIQUE INDEX "CompanyFuelSettings_companyId_key" ON "CompanyFuelSettings"("companyId");

-- ==========================================================================
-- 10. Durable idempotency receipts.
-- ==========================================================================

CREATE TABLE "MachineFuelIdempotencyRecord" (
  "id"               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "companyId"        UUID NOT NULL,
  "action"           VARCHAR(60) NOT NULL,
  "idempotencyKey"   VARCHAR(120) NOT NULL,
  "fingerprint"      VARCHAR(64) NOT NULL,
  "entityType"       VARCHAR(40) NOT NULL,
  "entityId"         UUID NOT NULL,
  "actorPrincipalId" UUID NOT NULL,
  "createdAt"        TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "MachineFuelIdempotencyRecord_companyId_fkey"
    FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT
);

CREATE UNIQUE INDEX "MachineFuelIdempotencyRecord_companyId_action_key" ON "MachineFuelIdempotencyRecord"("companyId", "action", "idempotencyKey");

-- ==========================================================================
-- 11. Operation catalogue — the four genuinely missing operations.
--     All four are recording/operational-config class and therefore
--     leadershipInheritable=TRUE: PI/PD create/configure storage and record
--     deliveries, counts, adjustment PROPOSALS, and transfers at their
--     authorized sites — that is the operating flow. No value-moving
--     decision power is inherited through these: adjustment decisions gate
--     on the pre-existing MACHINERY_FUEL_VARIANCE_REVIEW and reversal
--     decisions on MACHINERY_FUEL_TRANSACTION_REVERSAL_APPROVE
--     (leadershipInheritable=FALSE — explicit machinery membership/grant).
--     The backfill uses ON CONFLICT DO NOTHING — an existing INACTIVE row
--     is never re-activated by provisioning.
-- ==========================================================================

INSERT INTO "OperationCatalogueEntry" ("key", "domain", "name", "description", "sensitive", "appliesTo", "leadershipInheritable")
VALUES
  ('MACHINERY_FUEL_STORAGE_MANAGE','MACHINERY','Fuel Storage Manage','Machinery: Fuel storage administration — create, configure, thresholds, activation',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
  ('MACHINERY_FUEL_STOCK_RECEIVE','MACHINERY','Fuel Stock Receive','Machinery: Fuel stock-in — supplier receipts, opening balance, transfer destination receipt',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
  ('MACHINERY_FUEL_STOCK_ADJUST','MACHINERY','Fuel Stock Adjust','Machinery: Fuel stock counts and gain/loss adjustment proposals — decisions gate on VARIANCE_REVIEW',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE),
  ('MACHINERY_FUEL_TRANSFER_RECORD','MACHINERY','Fuel Transfer Record','Machinery: Fuel storage-to-storage transfers — create, dispatch, receive, close',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],TRUE)
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "DepartmentOperation" ("id", "companyId", "departmentId", "operationKey")
SELECT gen_random_uuid(), d."companyId", d."id", o."key"
FROM "Department" d
JOIN "OperationCatalogueEntry" o
  ON o."key" IN ('MACHINERY_FUEL_STORAGE_MANAGE','MACHINERY_FUEL_STOCK_RECEIVE','MACHINERY_FUEL_STOCK_ADJUST','MACHINERY_FUEL_TRANSFER_RECORD')
 AND d."scopeType" = ANY(o."appliesTo")
WHERE d."category" = 'MACHINERY'
ON CONFLICT ("companyId", "departmentId", "operationKey") DO NOTHING;
