-- Admin Sequence Manager: company-configurable auto-numbering + SafetyHazard/SafetyIncident codes

CREATE TYPE "SequenceEntityKey" AS ENUM (
  'HEAD_OFFICE',
  'PROJECT',
  'SITE',
  'DEPARTMENT',
  'EMPLOYEE',
  'CONTRACTOR',
  'SUBCONTRACTOR',
  'LABOUR',
  'CASH_VOUCHER',
  'PROJECT_BUDGET',
  'LEAVE_TYPE',
  'HOLIDAY_CALENDAR',
  'SAFETY_HAZARD',
  'SAFETY_INCIDENT'
);

CREATE TYPE "SequenceResetPolicy" AS ENUM ('NEVER', 'YEARLY', 'MONTHLY');

CREATE TABLE "CodeSequence" (
  "id" UUID NOT NULL,
  "companyId" UUID NOT NULL,
  "entityKey" "SequenceEntityKey" NOT NULL,
  "prefix" VARCHAR(16) NOT NULL,
  "separator" VARCHAR(4) NOT NULL DEFAULT '-',
  "tokenPattern" VARCHAR(60),
  "padding" INTEGER NOT NULL DEFAULT 4,
  "nextNumber" BIGINT NOT NULL DEFAULT 1,
  "resetPolicy" "SequenceResetPolicy" NOT NULL DEFAULT 'NEVER',
  "lastResetPeriod" VARCHAR(10),
  "allowManualOverride" BOOLEAN NOT NULL DEFAULT true,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "updatedByPrincipalId" UUID,
  "version" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CodeSequence_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CodeSequence_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "CodeSequence_companyId_entityKey_key" ON "CodeSequence"("companyId", "entityKey");
CREATE INDEX "CodeSequence_companyId_isActive_idx" ON "CodeSequence"("companyId", "isActive");

ALTER TABLE "SafetyHazard" ADD COLUMN "code" VARCHAR(40);
CREATE UNIQUE INDEX "SafetyHazard_companyId_code_key" ON "SafetyHazard"("companyId", "code");

ALTER TABLE "SafetyIncident" ADD COLUMN "code" VARCHAR(40);
CREATE UNIQUE INDEX "SafetyIncident_companyId_code_key" ON "SafetyIncident"("companyId", "code");

-- Seed predefined defaults for all existing companies
INSERT INTO "CodeSequence" (
  "id", "companyId", "entityKey", "prefix", "separator", "tokenPattern",
  "padding", "nextNumber", "resetPolicy", "allowManualOverride", "isActive"
)
SELECT
  gen_random_uuid(),
  c."id",
  v."entityKey"::"SequenceEntityKey",
  v."prefix",
  '-',
  v."tokenPattern",
  v."padding",
  1,
  v."resetPolicy"::"SequenceResetPolicy",
  v."allowManualOverride",
  TRUE
FROM "Company" c
CROSS JOIN (
  VALUES
    ('HEAD_OFFICE',     'HO',   NULL,      3, 'NEVER',  TRUE),
    ('PROJECT',         'PRJ',  NULL,      4, 'NEVER',  TRUE),
    ('SITE',            'SITE', '{PROJ}',  3, 'NEVER',  TRUE),
    ('DEPARTMENT',      'DEPT', NULL,      3, 'NEVER',  TRUE),
    ('EMPLOYEE',        'EMP',  NULL,      4, 'NEVER',  TRUE),
    ('CONTRACTOR',      'CON',  NULL,      4, 'NEVER',  TRUE),
    ('SUBCONTRACTOR',   'SUB',  NULL,      4, 'NEVER',  TRUE),
    ('LABOUR',          'LAB',  NULL,      5, 'NEVER',  FALSE),
    ('CASH_VOUCHER',    'CV',   NULL,      6, 'NEVER',  FALSE),
    ('PROJECT_BUDGET',  'BUD',  '{YYYY}',  4, 'YEARLY', TRUE),
    ('LEAVE_TYPE',      'LV',   NULL,      3, 'NEVER',  TRUE),
    ('HOLIDAY_CALENDAR','HC',   NULL,      3, 'NEVER',  TRUE),
    ('SAFETY_HAZARD',   'HAZ',  '{YYYY}',  5, 'YEARLY', FALSE),
    ('SAFETY_INCIDENT', 'INC',  '{YYYY}',  5, 'YEARLY', FALSE)
) AS v("entityKey", "prefix", "tokenPattern", "padding", "resetPolicy", "allowManualOverride")
ON CONFLICT ("companyId", "entityKey") DO NOTHING;

-- Sync LABOUR & CASH_VOUCHER counters from existing legacy counters so zero collisions occur
UPDATE "CodeSequence" cs
SET "nextNumber" = GREATEST(cs."nextNumber", lc."nextSerialNo")
FROM "LabourCardCounter" lc
WHERE cs."companyId" = lc."companyId"
  AND cs."entityKey" = 'LABOUR';

UPDATE "CodeSequence" cs
SET "nextNumber" = GREATEST(cs."nextNumber", wc."nextVoucherNo")
FROM "WalletVoucherCounter" wc
WHERE cs."companyId" = wc."companyId"
  AND cs."entityKey" = 'CASH_VOUCHER';
