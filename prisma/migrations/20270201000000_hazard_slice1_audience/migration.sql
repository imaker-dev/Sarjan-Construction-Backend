-- Hazard Slice 1: audience modes/targets, observation + location metadata,
-- immutable event timeline. All additions are nullable/defaulted; legacy
-- rows default to audienceMode 'SITE' (their effective visibility already
-- was the site boundary). No status migration — zero stored rows verified.

CREATE TYPE "SafetyHazardAudience" AS ENUM ('SITE', 'DEPARTMENT', 'EMPLOYEES');
CREATE TYPE "SafetyHazardEventType" AS ENUM ('REPORTED', 'UPDATED', 'REVIEWED', 'CLOSED');

ALTER TABLE "SafetyHazard"
    ADD COLUMN "audienceMode" "SafetyHazardAudience" NOT NULL DEFAULT 'SITE',
    ADD COLUMN "audienceDepartmentId" UUID,
    ADD COLUMN "reportingDepartmentId" UUID,
    ADD COLUMN "floor" VARCHAR(60),
    ADD COLUMN "zone" VARCHAR(120),
    ADD COLUMN "gpsLat" DECIMAL(9,6),
    ADD COLUMN "gpsLng" DECIMAL(9,6),
    ADD COLUMN "observedAt" TIMESTAMPTZ,
    ADD COLUMN "observedTimezone" VARCHAR(60),
    ADD COLUMN "immediateAction" VARCHAR(1000),
    ADD COLUMN "linkedEmployeeId" UUID,
    ADD COLUMN "linkedLabourId" UUID,
    ADD COLUMN "linkedContractorId" UUID,
    ADD COLUMN "linkedEquipment" VARCHAR(120),
    ADD COLUMN "workActivity" VARCHAR(200),
    ADD COLUMN "incidentId" UUID;

CREATE TABLE "SafetyHazardAudienceTarget" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "hazardId" UUID NOT NULL,
    "employeeId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SafetyHazardAudienceTarget_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SafetyHazardAudienceTarget_companyId_fkey"
        FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SafetyHazardAudienceTarget_hazardId_companyId_fkey"
        FOREIGN KEY ("hazardId", "companyId") REFERENCES "SafetyHazard"("id", "companyId") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "SafetyHazardAudienceTarget_employeeId_companyId_fkey"
        FOREIGN KEY ("employeeId", "companyId") REFERENCES "Employee"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "SafetyHazardAudienceTarget_id_companyId_key"
    ON "SafetyHazardAudienceTarget"("id", "companyId");
CREATE UNIQUE INDEX "SafetyHazardAudienceTarget_hazardId_employeeId_key"
    ON "SafetyHazardAudienceTarget"("hazardId", "employeeId");
CREATE INDEX "SafetyHazardAudienceTarget_companyId_hazardId_idx"
    ON "SafetyHazardAudienceTarget"("companyId", "hazardId");

CREATE TABLE "SafetyHazardEvent" (
    "id" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "hazardId" UUID NOT NULL,
    "type" "SafetyHazardEventType" NOT NULL,
    "actorPrincipalId" UUID,
    "payload" JSONB NOT NULL,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SafetyHazardEvent_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SafetyHazardEvent_companyId_fkey"
        FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SafetyHazardEvent_hazardId_companyId_fkey"
        FOREIGN KEY ("hazardId", "companyId") REFERENCES "SafetyHazard"("id", "companyId") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "SafetyHazardEvent_companyId_hazardId_createdAt_idx"
    ON "SafetyHazardEvent"("companyId", "hazardId", "createdAt");

CREATE INDEX "SafetyHazard_companyId_audienceDepartmentId_idx"
    ON "SafetyHazard"("companyId", "audienceDepartmentId");

-- Read operation for hazard audience readers (view ≠ report ≠ review).
INSERT INTO "OperationCatalogueEntry"("key","domain","name","description","sensitive","appliesTo","leadershipInheritable") VALUES
('SAFETY_HAZARD_VIEW','SAFETY','View hazards','Read hazards permitted by audience and site scope',FALSE,ARRAY['COMPANY','HEAD_OFFICE','PROJECT','SITE']::"ScopeType"[],FALSE)
ON CONFLICT ("key") DO NOTHING;
