-- Profile pictures (documentType = 'PHOTO') require no manual approval.
-- Backfill existing PENDING photo rows to VERIFIED so they display immediately.
UPDATE "EmployeeDocument"
SET
  "verificationStatus" = 'VERIFIED',
  "verifiedAt" = COALESCE("verifiedAt", "createdAt")
WHERE "documentType" = 'PHOTO'
  AND "verificationStatus" = 'PENDING';
