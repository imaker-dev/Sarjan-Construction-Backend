-- Diesel/Fuel F3 + F4 — machine fuel observations, consumption cycles with
-- supersession provenance, external fill support, offline reconciliation
-- cases, and the acknowledgement-waiver policy gate.

-- Fill model: external/supplier fills carry no issue and no storage.
ALTER TABLE "MachineFuelFill" ALTER COLUMN "issueId" DROP NOT NULL;
ALTER TABLE "MachineFuelFill" ALTER COLUMN "storageId" DROP NOT NULL;
ALTER TABLE "MachineFuelFill" ADD COLUMN "sourceType" VARCHAR(20) NOT NULL DEFAULT 'SITE_STORAGE';
ALTER TABLE "MachineFuelFill" ADD COLUMN "externalVendorText" VARCHAR(200);
ALTER TABLE "MachineFuelFill" ADD COLUMN "externalReferenceText" VARCHAR(80);

-- Waiver policy gate (default OFF — WAIVED acknowledgements require it).
ALTER TABLE "CompanyFuelSettings" ADD COLUMN "ackWaiverEnabled" BOOLEAN NOT NULL DEFAULT false;

-- Independent + fill-linked measured level observations.
CREATE TABLE "MachineFuelLevelObservation" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "machineId" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "siteId" UUID NOT NULL,
    "observedAt" TIMESTAMPTZ(6) NOT NULL,
    "serverRecordedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "method" VARCHAR(20) NOT NULL,
    "quantityLitres" DECIMAL(14,3),
    "percentVisual" DECIMAL(5,2),
    "hourMeterReading" DECIMAL(12,2),
    "photoDocumentId" UUID,
    "evidenceDocumentIds" UUID[] NOT NULL DEFAULT '{}',
    "sourceKind" VARCHAR(20) NOT NULL DEFAULT 'INDEPENDENT',
    "fillId" UUID,
    "notes" VARCHAR(500),
    "recordedByPrincipalId" UUID NOT NULL,
    "authorEmployeeId" UUID,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MachineFuelLevelObservation_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "MachineFuelLevelObservation_companyId_fkey"
        FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT,
    CONSTRAINT "MachineFuelLevelObservation_method_check"
        CHECK ("method" IN ('MEASURED_LITRES','GAUGE_LITRES','VISUAL_PERCENT','UNKNOWN')),
    CONSTRAINT "MachineFuelLevelObservation_litres_check"
        CHECK ("quantityLitres" IS NULL OR "quantityLitres" >= 0),
    CONSTRAINT "MachineFuelLevelObservation_percent_check"
        CHECK ("percentVisual" IS NULL OR ("percentVisual" >= 0 AND "percentVisual" <= 100))
);
CREATE UNIQUE INDEX "MachineFuelLevelObservation_id_company_uniq" ON "MachineFuelLevelObservation"("id", "companyId");
CREATE INDEX "MachineFuelLevelObservation_machine_time_idx" ON "MachineFuelLevelObservation"("companyId", "machineId", "observedAt");
CREATE INDEX "MachineFuelLevelObservation_fill_idx" ON "MachineFuelLevelObservation"("companyId", "fillId");

-- Computed consumption truth — immutable rows, supersession chains.
CREATE TABLE "MachineFuelConsumptionCycle" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "machineId" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "siteId" UUID NOT NULL,
    "chainKey" UUID NOT NULL,
    "revision" INTEGER NOT NULL,
    "supersededById" UUID,
    "method" VARCHAR(30) NOT NULL,
    "cycleStartAt" TIMESTAMPTZ(6) NOT NULL,
    "cycleEndAt" TIMESTAMPTZ(6) NOT NULL,
    "openingObservationId" UUID,
    "closingObservationId" UUID,
    "openingFillId" UUID,
    "closingFillId" UUID,
    "openingLitres" DECIMAL(14,3),
    "closingLitres" DECIMAL(14,3),
    "fuelAddedLitres" DECIMAL(14,3) NOT NULL,
    "fuelRemovedMeasuredLitres" DECIMAL(14,3) NOT NULL,
    "consumptionLitres" DECIMAL(14,3),
    "engineHours" DECIMAL(12,2),
    "engineHoursSource" VARCHAR(30),
    "litresPerHour" DECIMAL(10,3),
    "unavailableReason" VARCHAR(60),
    "uncertaintyLabel" VARCHAR(200),
    "meterStallCount" INTEGER NOT NULL DEFAULT 0,
    "inputsHash" VARCHAR(64) NOT NULL,
    "inputsJson" JSONB NOT NULL,
    "computedByPrincipalId" UUID,
    "computedAt" TIMESTAMPTZ(6) NOT NULL,
    "reviewStatus" VARCHAR(20) NOT NULL DEFAULT 'UNREVIEWED',
    "reviewedByPrincipalId" UUID,
    "reviewedAt" TIMESTAMPTZ(6),
    "reviewNote" VARCHAR(1000),
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MachineFuelConsumptionCycle_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "MachineFuelConsumptionCycle_companyId_fkey"
        FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT,
    CONSTRAINT "MachineFuelConsumptionCycle_method_check"
        CHECK ("method" IN ('MEASURED_BALANCE','FULL_TO_FULL','ESTIMATED_OBSERVATION')),
    CONSTRAINT "MachineFuelConsumptionCycle_review_check"
        CHECK ("reviewStatus" IN ('UNREVIEWED','REVIEWED','VARIANCE_FLAGGED')),
    CONSTRAINT "MachineFuelConsumptionCycle_window_check"
        CHECK ("cycleEndAt" > "cycleStartAt")
);
CREATE UNIQUE INDEX "MachineFuelConsumptionCycle_chain_rev_uniq" ON "MachineFuelConsumptionCycle"("chainKey", "revision");
CREATE UNIQUE INDEX "MachineFuelConsumptionCycle_id_company_uniq" ON "MachineFuelConsumptionCycle"("id", "companyId");
CREATE INDEX "MachineFuelConsumptionCycle_machine_start_idx" ON "MachineFuelConsumptionCycle"("companyId", "machineId", "cycleStartAt");
CREATE INDEX "MachineFuelConsumptionCycle_machine_superseded_idx" ON "MachineFuelConsumptionCycle"("companyId", "machineId", "supersededById");

-- F4 — durable unresolved-physical-dispense cases.
CREATE TABLE "MachineFuelReconciliationCase" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "storageId" UUID NOT NULL,
    "machineId" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "siteId" UUID NOT NULL,
    "declaredPayloadJson" JSONB NOT NULL,
    "declaredDispensedAt" TIMESTAMPTZ(6) NOT NULL,
    "quantityLitres" DECIMAL(14,3) NOT NULL,
    "reasonText" VARCHAR(1000) NOT NULL,
    "evidenceDocumentIds" UUID[] NOT NULL DEFAULT '{}',
    "status" VARCHAR(20) NOT NULL DEFAULT 'OPEN',
    "resolution" VARCHAR(30),
    "linkedIssueId" UUID,
    "linkedAdjustmentId" UUID,
    "resolutionNote" VARCHAR(1000),
    "resolvedByPrincipalId" UUID,
    "resolvedAt" TIMESTAMPTZ(6),
    "retryCount" INTEGER NOT NULL DEFAULT 0,
    "lastRetryAt" TIMESTAMPTZ(6),
    "lastRetryErrorCode" VARCHAR(60),
    "createdByPrincipalId" UUID NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MachineFuelReconciliationCase_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "MachineFuelReconciliationCase_companyId_fkey"
        FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT,
    CONSTRAINT "MachineFuelReconciliationCase_status_check"
        CHECK ("status" IN ('OPEN','RESOLVED')),
    CONSTRAINT "MachineFuelReconciliationCase_resolution_check"
        CHECK ("resolution" IS NULL OR "resolution" IN ('POSTED_ISSUE','ADJUSTMENT_RECONCILED','NO_LONGER_REQUIRED'))
);
CREATE UNIQUE INDEX "MachineFuelReconciliationCase_id_company_uniq" ON "MachineFuelReconciliationCase"("id", "companyId");
CREATE INDEX "MachineFuelReconciliationCase_open_idx" ON "MachineFuelReconciliationCase"("companyId", "status", "storageId");
CREATE INDEX "MachineFuelReconciliationCase_machine_idx" ON "MachineFuelReconciliationCase"("companyId", "machineId", "status");
