-- Backfill MACHINERY_FUEL_READ and MACHINERY_FUEL_MANAGE onto existing roles.
-- Idempotent: safe to re-run; never removes or downgrades existing grants.

INSERT INTO "Permission" ("id", "key", "description")
VALUES
  (gen_random_uuid(), 'MACHINERY_FUEL_READ', 'Read machinery fuel storages, ledgers, requests, issues, fills, alerts, and reports'),
  (gen_random_uuid(), 'MACHINERY_FUEL_MANAGE', 'Manage machinery fuel storages, receipts, requests, issues, returns, transfers, counts, adjustments, reversals, and consumption')
ON CONFLICT ("key") DO NOTHING;

-- Full fuel permissions for PI/PD and Machinery roles
INSERT INTO "RolePermission" ("roleId", "permissionId")
SELECT r."id", p."id"
FROM "Role" r
JOIN "Permission" p
  ON p."key" IN ('MACHINERY_FUEL_READ', 'MACHINERY_FUEL_MANAGE')
WHERE r."key" IN ('PROJECT_INCHARGE', 'PROJECT_DIRECTOR', 'MACHINERY_STAFF', 'MACHINERY')
ON CONFLICT ("roleId", "permissionId") DO NOTHING;

-- Read-only fuel oversight permission for HO_ADMIN and FINANCE_MANAGER
INSERT INTO "RolePermission" ("roleId", "permissionId")
SELECT r."id", p."id"
FROM "Role" r
JOIN "Permission" p
  ON p."key" = 'MACHINERY_FUEL_READ'
WHERE r."key" IN ('HO_ADMIN', 'FINANCE_MANAGER')
ON CONFLICT ("roleId", "permissionId") DO NOTHING;
