-- Self-approval policy — versioned, audited company configuration for
-- PI/PD/Admin self-decision authority. FORWARD ONLY, additive new tables;
-- no existing rows touched. Applied ONLY to approved disposable test
-- infrastructure.

-- ==========================================================================
-- 1. Current-state matrix — one row per (company, actionKey, actorType).
--    Rows are created lazily by the first configuration change; an absent
--    row means DISABLED (the default is off by construction, never by
--    convention). The action catalogue itself is closed in application
--    code — a row can never come into existence for an unknown action.
-- ==========================================================================

CREATE TABLE "CompanySelfApprovalPolicyState" (
  "id"                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "companyId"            UUID NOT NULL,
  "actionKey"            VARCHAR(60) NOT NULL,
  "actorType"            VARCHAR(10) NOT NULL,
  "enabled"              BOOLEAN NOT NULL DEFAULT false,
  "policyVersion"        INTEGER NOT NULL,
  "updatedByPrincipalId" UUID,
  "createdAt"            TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt"            TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "CompanySelfApprovalPolicyState_companyId_fkey"
    FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT,
  CONSTRAINT "CompanySelfApprovalPolicyState_actorType_check"
    CHECK ("actorType" IN ('PI','PD','ADMIN'))
);

CREATE UNIQUE INDEX "CompanySelfApprovalPolicyState_companyId_actionKey_actorType_key"
  ON "CompanySelfApprovalPolicyState"("companyId", "actionKey", "actorType");
CREATE INDEX "CompanySelfApprovalPolicyState_companyId_actionKey_idx"
  ON "CompanySelfApprovalPolicyState"("companyId", "actionKey");

-- ==========================================================================
-- 2. Append-only version ledger — every configuration change creates one
--    row carrying the applied deltas and the full post-change matrix
--    snapshot. Self-approved decisions record this version so the exact
--    authorizing configuration is always reconstructable.
-- ==========================================================================

CREATE TABLE "CompanySelfApprovalPolicyVersion" (
  "id"                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "companyId"            UUID NOT NULL,
  "version"              INTEGER NOT NULL,
  "changedByPrincipalId" UUID NOT NULL,
  "changesJson"          JSONB NOT NULL,
  "snapshotJson"         JSONB NOT NULL,
  "note"                 VARCHAR(500),
  "createdAt"            TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "CompanySelfApprovalPolicyVersion_companyId_fkey"
    FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT
);

CREATE UNIQUE INDEX "CompanySelfApprovalPolicyVersion_companyId_version_key"
  ON "CompanySelfApprovalPolicyVersion"("companyId", "version");
