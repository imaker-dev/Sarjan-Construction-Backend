-- ============================================================================
-- Diesel/Fuel F2 - machine requests, dispensing issues, machine fills,
-- measured returns, acknowledgement disputes.
-- All tables follow the F1 scalar-reference discipline: tenant-safety comes
-- from (id, companyId) composite unique keys + explicit FK clauses here.
-- ============================================================================

-- 1. Sequence entity keys for request codes and issue/voucher numbers.
ALTER TYPE "SequenceEntityKey" ADD VALUE 'MACHINE_FUEL_REQUEST';
ALTER TYPE "SequenceEntityKey" ADD VALUE 'MACHINE_FUEL_ISSUE';

-- 2. Ledger linkage columns for F2 movements.
ALTER TABLE "MachineFuelLedgerEntry" ADD COLUMN "requestId" UUID;
ALTER TABLE "MachineFuelLedgerEntry" ADD COLUMN "issueId" UUID;
ALTER TABLE "MachineFuelLedgerEntry" ADD COLUMN "returnId" UUID;
CREATE INDEX "MachineFuelLedgerEntry_companyId_issueId_idx" ON "MachineFuelLedgerEntry"("companyId", "issueId");
CREATE INDEX "MachineFuelLedgerEntry_companyId_machineId_idx" ON "MachineFuelLedgerEntry"("companyId", "machineId");

-- 3. Machine fuel requests.
CREATE TABLE "MachineFuelRequest" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "siteId" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "storageId" UUID NOT NULL,
    "machineId" UUID NOT NULL,
    "requestCode" VARCHAR(40) NOT NULL,
    "purposeText" VARCHAR(500) NOT NULL,
    "neededByAt" TIMESTAMPTZ(6),
    "requestedQuantityLitres" DECIMAL(14,3) NOT NULL,
    "approvedQuantityLitres" DECIMAL(14,3),
    "issuedQuantityLitres" DECIMAL(14,3) NOT NULL DEFAULT 0,
    "status" VARCHAR(20) NOT NULL DEFAULT 'DRAFT',
    "allocationId" UUID,
    "requesterEmployeeId" UUID NOT NULL,
    "requesterPrincipalId" UUID NOT NULL,
    "decidedByPrincipalId" UUID,
    "decisionNote" VARCHAR(500),
    "decidedAt" TIMESTAMPTZ(6),
    "remainderClosedAt" TIMESTAMPTZ(6),
    "remainderClosedById" UUID,
    "remainderCloseReason" VARCHAR(500),
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "MachineFuelRequest_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "MachineFuelRequest_quantities_chk" CHECK (
        "requestedQuantityLitres" > 0
        AND "issuedQuantityLitres" >= 0
        AND ("approvedQuantityLitres" IS NULL OR (
            "approvedQuantityLitres" > 0
            AND "issuedQuantityLitres" <= "approvedQuantityLitres"
        ))
    ),
    CONSTRAINT "MachineFuelRequest_status_chk" CHECK ("status" IN (
        'DRAFT','SUBMITTED','APPROVED','PARTIALLY_APPROVED','PARTIALLY_ISSUED',
        'FULFILLED','REJECTED','CANCELLED','CLOSED'
    )),
    CONSTRAINT "MachineFuelRequest_companyId_fkey"
        FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT,
    CONSTRAINT "MachineFuelRequest_storage_fkey"
        FOREIGN KEY ("storageId", "companyId") REFERENCES "MachineFuelStorage"("id", "companyId") ON DELETE RESTRICT,
    CONSTRAINT "MachineFuelRequest_machine_fkey"
        FOREIGN KEY ("machineId", "companyId") REFERENCES "Machine"("id", "companyId") ON DELETE RESTRICT,
    CONSTRAINT "MachineFuelRequest_requester_fkey"
        FOREIGN KEY ("requesterEmployeeId", "companyId") REFERENCES "Employee"("id", "companyId") ON DELETE RESTRICT
);
CREATE UNIQUE INDEX "MachineFuelRequest_companyId_requestCode_key" ON "MachineFuelRequest"("companyId", "requestCode");
CREATE UNIQUE INDEX "MachineFuelRequest_id_companyId_key" ON "MachineFuelRequest"("id", "companyId");
CREATE INDEX "MachineFuelRequest_companyId_storageId_status_idx" ON "MachineFuelRequest"("companyId", "storageId", "status");
CREATE INDEX "MachineFuelRequest_companyId_siteId_status_idx" ON "MachineFuelRequest"("companyId", "siteId", "status");
CREATE INDEX "MachineFuelRequest_companyId_requesterPrincipalId_idx" ON "MachineFuelRequest"("companyId", "requesterPrincipalId");
CREATE INDEX "MachineFuelRequest_companyId_machineId_idx" ON "MachineFuelRequest"("companyId", "machineId");

-- 4. Dispense events (storage side).
CREATE TABLE "MachineFuelIssue" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "storageId" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "siteId" UUID NOT NULL,
    "requestId" UUID,
    "machineId" UUID NOT NULL,
    "issueCode" VARCHAR(40) NOT NULL,
    "voucherNumber" VARCHAR(80) NOT NULL,
    "quantityLitres" DECIMAL(14,3) NOT NULL,
    "dispensedAt" TIMESTAMPTZ(6) NOT NULL,
    "serverRecordedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ledgerEntryId" UUID,
    "pumpReference" VARCHAR(80),
    "totalizerOpeningLitres" DECIMAL(14,3),
    "totalizerClosingLitres" DECIMAL(14,3),
    "directIssueReason" VARCHAR(500),
    "slipVoucherNumber" VARCHAR(80),
    "status" VARCHAR(20) NOT NULL DEFAULT 'POSTED',
    "acknowledgement" VARCHAR(20) NOT NULL DEFAULT 'PENDING',
    "acknowledgedQuantityLitres" DECIMAL(14,3),
    "acknowledgedAt" TIMESTAMPTZ(6),
    "acknowledgedByPrincipalId" UUID,
    "ackNote" VARCHAR(500),
    "disputeId" UUID,
    "actorPrincipalId" UUID NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "MachineFuelIssue_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "MachineFuelIssue_quantity_chk" CHECK ("quantityLitres" > 0),
    CONSTRAINT "MachineFuelIssue_status_chk" CHECK ("status" IN ('POSTED','REVERSED')),
    CONSTRAINT "MachineFuelIssue_ack_chk" CHECK ("acknowledgement" IN ('PENDING','CONFIRMED','DISPUTED','WAIVED')),
    CONSTRAINT "MachineFuelIssue_companyId_fkey"
        FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT,
    CONSTRAINT "MachineFuelIssue_storage_fkey"
        FOREIGN KEY ("storageId", "companyId") REFERENCES "MachineFuelStorage"("id", "companyId") ON DELETE RESTRICT,
    CONSTRAINT "MachineFuelIssue_request_fkey"
        FOREIGN KEY ("requestId", "companyId") REFERENCES "MachineFuelRequest"("id", "companyId") ON DELETE RESTRICT,
    CONSTRAINT "MachineFuelIssue_machine_fkey"
        FOREIGN KEY ("machineId", "companyId") REFERENCES "Machine"("id", "companyId") ON DELETE RESTRICT
);
CREATE UNIQUE INDEX "MachineFuelIssue_companyId_issueCode_key" ON "MachineFuelIssue"("companyId", "issueCode");
CREATE UNIQUE INDEX "MachineFuelIssue_id_companyId_key" ON "MachineFuelIssue"("id", "companyId");
CREATE INDEX "MachineFuelIssue_companyId_storageId_dispensedAt_idx" ON "MachineFuelIssue"("companyId", "storageId", "dispensedAt");
CREATE INDEX "MachineFuelIssue_companyId_machineId_dispensedAt_idx" ON "MachineFuelIssue"("companyId", "machineId", "dispensedAt");
CREATE INDEX "MachineFuelIssue_companyId_requestId_idx" ON "MachineFuelIssue"("companyId", "requestId");
CREATE INDEX "MachineFuelIssue_companyId_acknowledgement_idx" ON "MachineFuelIssue"("companyId", "acknowledgement");
-- Same-voucher duplicate-dispense detection: one non-null slip number per machine per company.
CREATE UNIQUE INDEX "MachineFuelIssue_company_machine_slip_uniq" ON "MachineFuelIssue"("companyId", "machineId", "slipVoucherNumber")
    WHERE "slipVoucherNumber" IS NOT NULL;

-- 5. Machine-side fill records (1:1 with issues).
CREATE TABLE "MachineFuelFill" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "machineId" UUID NOT NULL,
    "issueId" UUID NOT NULL,
    "storageId" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "siteId" UUID NOT NULL,
    "requestId" UUID,
    "allocationId" UUID,
    "fuelType" VARCHAR(20) NOT NULL DEFAULT 'DIESEL',
    "quantityLitres" DECIMAL(14,3) NOT NULL,
    "dispensedAt" TIMESTAMPTZ(6) NOT NULL,
    "serverRecordedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "recipientEmployeeId" UUID,
    "recipientNameText" VARCHAR(200),
    "operatorEmployeeId" UUID,
    "hourMeterReading" DECIMAL(12,2),
    "hourMeterPhotoDocumentId" UUID,
    "odometerReading" DECIMAL(12,2),
    "odometerPhotoDocumentId" UUID,
    "preFillLevelJson" JSONB,
    "postFillLevelJson" JSONB,
    "fullTankIndicator" BOOLEAN NOT NULL DEFAULT false,
    "fullTankEvidenceDocumentId" UUID,
    "slipVoucherNumber" VARCHAR(80),
    "photoDocumentIds" UUID[] NOT NULL DEFAULT '{}',
    "dispenserPhotoDocumentIds" UUID[] NOT NULL DEFAULT '{}',
    "workLocationText" VARCHAR(200),
    "geoLatitude" DECIMAL(9,6),
    "geoLongitude" DECIMAL(9,6),
    "remarks" VARCHAR(1000),
    "contentHash" VARCHAR(64),
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MachineFuelFill_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "MachineFuelFill_companyId_fkey"
        FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT,
    CONSTRAINT "MachineFuelFill_issue_fkey"
        FOREIGN KEY ("issueId", "companyId") REFERENCES "MachineFuelIssue"("id", "companyId") ON DELETE RESTRICT,
    CONSTRAINT "MachineFuelFill_machine_fkey"
        FOREIGN KEY ("machineId", "companyId") REFERENCES "Machine"("id", "companyId") ON DELETE RESTRICT,
    CONSTRAINT "MachineFuelFill_recipient_fkey"
        FOREIGN KEY ("recipientEmployeeId", "companyId") REFERENCES "Employee"("id", "companyId") ON DELETE RESTRICT,
    CONSTRAINT "MachineFuelFill_operator_fkey"
        FOREIGN KEY ("operatorEmployeeId", "companyId") REFERENCES "Employee"("id", "companyId") ON DELETE RESTRICT
);
CREATE UNIQUE INDEX "MachineFuelFill_companyId_issueId_key" ON "MachineFuelFill"("companyId", "issueId");
CREATE UNIQUE INDEX "MachineFuelFill_id_companyId_key" ON "MachineFuelFill"("id", "companyId");
CREATE INDEX "MachineFuelFill_companyId_machineId_dispensedAt_idx" ON "MachineFuelFill"("companyId", "machineId", "dispensedAt");

-- 6. Measured physical returns.
CREATE TABLE "MachineFuelReturn" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "storageId" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "siteId" UUID NOT NULL,
    "kind" VARCHAR(20) NOT NULL,
    "machineId" UUID,
    "issueId" UUID,
    "quantityLitres" DECIMAL(14,3) NOT NULL,
    "measuredAt" TIMESTAMPTZ(6) NOT NULL,
    "measurementMethod" VARCHAR(30) NOT NULL,
    "reasonText" VARCHAR(500) NOT NULL,
    "evidenceDocumentIds" UUID[] NOT NULL DEFAULT '{}',
    "maintenanceEpisodeId" UUID,
    "ledgerEntryId" UUID,
    "recordedByPrincipalId" UUID NOT NULL,
    "status" VARCHAR(20) NOT NULL DEFAULT 'POSTED',
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "MachineFuelReturn_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "MachineFuelReturn_quantity_chk" CHECK ("quantityLitres" > 0),
    CONSTRAINT "MachineFuelReturn_kind_chk" CHECK ("kind" IN ('MACHINE_RETURN','SUPPLIER_RETURN')),
    CONSTRAINT "MachineFuelReturn_machine_required_chk" CHECK (
        "kind" <> 'MACHINE_RETURN' OR "machineId" IS NOT NULL
    ),
    CONSTRAINT "MachineFuelReturn_status_chk" CHECK ("status" IN ('POSTED','REVERSED')),
    CONSTRAINT "MachineFuelReturn_companyId_fkey"
        FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT,
    CONSTRAINT "MachineFuelReturn_storage_fkey"
        FOREIGN KEY ("storageId", "companyId") REFERENCES "MachineFuelStorage"("id", "companyId") ON DELETE RESTRICT,
    CONSTRAINT "MachineFuelReturn_machine_fkey"
        FOREIGN KEY ("machineId", "companyId") REFERENCES "Machine"("id", "companyId") ON DELETE RESTRICT,
    CONSTRAINT "MachineFuelReturn_issue_fkey"
        FOREIGN KEY ("issueId", "companyId") REFERENCES "MachineFuelIssue"("id", "companyId") ON DELETE RESTRICT
);
CREATE UNIQUE INDEX "MachineFuelReturn_id_companyId_key" ON "MachineFuelReturn"("id", "companyId");
CREATE INDEX "MachineFuelReturn_companyId_storageId_idx" ON "MachineFuelReturn"("companyId", "storageId");
CREATE INDEX "MachineFuelReturn_companyId_machineId_idx" ON "MachineFuelReturn"("companyId", "machineId");

-- 7. Acknowledgement disputes.
CREATE TABLE "MachineFuelDispute" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "issueId" UUID NOT NULL,
    "storageId" UUID NOT NULL,
    "machineId" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "siteId" UUID NOT NULL,
    "issuedQuantityLitres" DECIMAL(14,3) NOT NULL,
    "acknowledgedQuantityLitres" DECIMAL(14,3),
    "disputeNote" VARCHAR(1000) NOT NULL,
    "raisedByPrincipalId" UUID NOT NULL,
    "raisedAt" TIMESTAMPTZ(6) NOT NULL,
    "evidenceDocumentIds" UUID[] NOT NULL DEFAULT '{}',
    "status" VARCHAR(20) NOT NULL DEFAULT 'OPEN',
    "resolution" VARCHAR(40),
    "resolvedByPrincipalId" UUID,
    "resolvedAt" TIMESTAMPTZ(6),
    "resolutionNote" VARCHAR(1000),
    "linkedAdjustmentId" UUID,
    "linkedReversalId" UUID,
    "linkedReturnId" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "MachineFuelDispute_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "MachineFuelDispute_status_chk" CHECK ("status" IN ('OPEN','RESOLVED')),
    CONSTRAINT "MachineFuelDispute_resolution_chk" CHECK (
        "resolution" IS NULL OR "resolution" IN
        ('ADJUSTMENT_LINKED','REVERSAL_LINKED','RETURN_LINKED','NO_STOCK_MOVEMENT')
    ),
    CONSTRAINT "MachineFuelDispute_companyId_fkey"
        FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT,
    CONSTRAINT "MachineFuelDispute_issue_fkey"
        FOREIGN KEY ("issueId", "companyId") REFERENCES "MachineFuelIssue"("id", "companyId") ON DELETE RESTRICT,
    CONSTRAINT "MachineFuelDispute_adjustment_fkey"
        FOREIGN KEY ("linkedAdjustmentId", "companyId") REFERENCES "MachineFuelAdjustment"("id", "companyId") ON DELETE RESTRICT,
    CONSTRAINT "MachineFuelDispute_reversal_fkey"
        FOREIGN KEY ("linkedReversalId", "companyId") REFERENCES "MachineFuelReversal"("id", "companyId") ON DELETE RESTRICT,
    CONSTRAINT "MachineFuelDispute_return_fkey"
        FOREIGN KEY ("linkedReturnId", "companyId") REFERENCES "MachineFuelReturn"("id", "companyId") ON DELETE RESTRICT
);
CREATE UNIQUE INDEX "MachineFuelDispute_issueId_key" ON "MachineFuelDispute"("issueId");
CREATE UNIQUE INDEX "MachineFuelDispute_id_companyId_key" ON "MachineFuelDispute"("id", "companyId");
CREATE INDEX "MachineFuelDispute_companyId_status_idx" ON "MachineFuelDispute"("companyId", "status");
CREATE INDEX "MachineFuelDispute_companyId_storageId_idx" ON "MachineFuelDispute"("companyId", "storageId");

-- 8. Ledger FK references to the new aggregates.
ALTER TABLE "MachineFuelLedgerEntry" ADD CONSTRAINT "MachineFuelLedgerEntry_issue_fkey"
    FOREIGN KEY ("issueId", "companyId") REFERENCES "MachineFuelIssue"("id", "companyId") ON DELETE RESTRICT;
ALTER TABLE "MachineFuelLedgerEntry" ADD CONSTRAINT "MachineFuelLedgerEntry_request_fkey"
    FOREIGN KEY ("requestId", "companyId") REFERENCES "MachineFuelRequest"("id", "companyId") ON DELETE RESTRICT;
ALTER TABLE "MachineFuelLedgerEntry" ADD CONSTRAINT "MachineFuelLedgerEntry_return_fkey"
    FOREIGN KEY ("returnId", "companyId") REFERENCES "MachineFuelReturn"("id", "companyId") ON DELETE RESTRICT;

-- 9. Company settings: the documented, configurable pump-totalizer
--    consistency tolerance (closing - opening ~= dispensed quantity).
ALTER TABLE "CompanyFuelSettings" ADD COLUMN "totalizerToleranceLitres" DECIMAL(14,3);

-- 10. Issue.disputeId back-reference (dispute unique-per-issue enforced above).
ALTER TABLE "MachineFuelIssue" ADD CONSTRAINT "MachineFuelIssue_dispute_fkey"
    FOREIGN KEY ("disputeId", "companyId") REFERENCES "MachineFuelDispute"("id", "companyId") ON DELETE RESTRICT;
