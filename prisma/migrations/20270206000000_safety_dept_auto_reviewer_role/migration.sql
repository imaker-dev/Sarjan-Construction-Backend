-- Backfill SAFETY_REVIEWER role for active employees in SAFETY-category
-- departments who already have a linked Principal account.

INSERT INTO "RoleAssignment" (
  "id",
  "companyId",
  "principalId",
  "roleId",
  "scopeType",
  "headOfficeId",
  "projectId",
  "siteId",
  "updatedAt"
)
SELECT
  gen_random_uuid(),
  dm."companyId",
  e."principalId",
  r."id",
  CASE
    WHEN d."scopeType" = 'SITE' AND d."siteId" IS NOT NULL THEN 'SITE'::"ScopeType"
    WHEN d."scopeType" = 'PROJECT' AND d."projectId" IS NOT NULL THEN 'PROJECT'::"ScopeType"
    WHEN d."scopeType" = 'HEAD_OFFICE' AND d."baseHeadOfficeId" IS NOT NULL THEN 'HEAD_OFFICE'::"ScopeType"
    ELSE 'COMPANY'::"ScopeType"
  END,
  CASE WHEN d."scopeType" = 'HEAD_OFFICE' THEN d."baseHeadOfficeId" ELSE NULL END,
  CASE WHEN d."scopeType" = 'PROJECT' THEN d."projectId" ELSE NULL END,
  CASE WHEN d."scopeType" = 'SITE' THEN d."siteId" ELSE NULL END,
  NOW()
FROM "DepartmentMembership" dm
JOIN "Department" d
  ON d."id" = dm."departmentId"
 AND d."companyId" = dm."companyId"
JOIN "Employee" e
  ON e."id" = dm."employeeId"
 AND e."companyId" = dm."companyId"
JOIN "Role" r
  ON r."companyId" = dm."companyId"
 AND r."key" = 'SAFETY_REVIEWER'
 AND r."isSystem" = TRUE
WHERE d."category" = 'SAFETY'
  AND d."status" = 'ACTIVE'
  AND e."status" = 'ACTIVE'
  AND e."principalId" IS NOT NULL
  AND dm."endedAt" IS NULL
  AND NOT EXISTS (
    SELECT 1
    FROM "RoleAssignment" ra
    WHERE ra."companyId" = dm."companyId"
      AND ra."principalId" = e."principalId"
      AND ra."roleId" = r."id"
      AND ra."revokedAt" IS NULL
      AND (
        (d."scopeType" = 'SITE' AND ra."scopeType" = 'SITE' AND ra."siteId" = d."siteId")
        OR (d."scopeType" = 'PROJECT' AND ra."scopeType" = 'PROJECT' AND ra."projectId" = d."projectId")
        OR (d."scopeType" = 'HEAD_OFFICE' AND ra."scopeType" = 'HEAD_OFFICE' AND ra."headOfficeId" = d."baseHeadOfficeId")
        OR (d."scopeType" = 'COMPANY' AND ra."scopeType" = 'COMPANY')
      )
  );
