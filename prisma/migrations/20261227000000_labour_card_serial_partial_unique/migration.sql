-- Replace full unique index on (companyId, cardSerialNo) with a partial unique
-- index for ACTIVE cards only, allowing re-issued/re-onboarded cards to reuse
-- the worker's stable Labour ID serial across REVOKED/REPLACED history rows.
DROP INDEX IF EXISTS "LabourCard_companyId_cardSerialNo_key";

CREATE INDEX IF NOT EXISTS "LabourCard_companyId_cardSerialNo_idx"
  ON "LabourCard"("companyId", "cardSerialNo");

CREATE UNIQUE INDEX IF NOT EXISTS "LabourCard_companyId_cardSerialNo_active_key"
  ON "LabourCard"("companyId", "cardSerialNo")
  WHERE "status" = 'ACTIVE';
