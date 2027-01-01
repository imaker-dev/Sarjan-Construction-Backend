-- Site-access compliance markers on the engagement: safety induction and PPE
-- issuance are reviewer-set completion dates (NULL = pending/not compliant).
-- Medical fitness reuses the existing fitnessStatus/fitnessUntil pair.
ALTER TABLE "LabourEngagement" ADD COLUMN "safetyInductionAt" DATE;
ALTER TABLE "LabourEngagement" ADD COLUMN "ppeIssuedAt" DATE;
