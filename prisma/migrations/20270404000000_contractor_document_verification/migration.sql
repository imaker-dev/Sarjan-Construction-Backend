-- Add verification columns to ContractorDocument matching EmployeeDocument.
ALTER TABLE "ContractorDocument"
  ADD COLUMN IF NOT EXISTS "verificationStatus" "DocumentVerificationStatus" NOT NULL DEFAULT 'PENDING',
  ADD COLUMN IF NOT EXISTS "verifiedByPrincipalId" UUID,
  ADD COLUMN IF NOT EXISTS "verifiedAt" TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS "rejectionReason" VARCHAR(500),
  ADD COLUMN IF NOT EXISTS "version" INTEGER NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ContractorDocument_verifiedByPrincipalId_fkey'
  ) THEN
    ALTER TABLE "ContractorDocument"
      ADD CONSTRAINT "ContractorDocument_verifiedByPrincipalId_fkey"
      FOREIGN KEY ("verifiedByPrincipalId") REFERENCES "Principal"("id")
      ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;
