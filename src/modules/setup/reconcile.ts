import { randomUUID } from 'node:crypto';
import type { LeaveType } from '@prisma/client';
import { SYSTEM_PRINCIPAL_ID } from './bootstrap.js';
import { signalRawWrite } from '../cache/prisma-extension.js';
import { GLOBAL_SCOPE } from '../cache/service.js';
import {
  FINANCE_API_PERMISSIONS,
  MACHINERY_API_PERMISSIONS,
  TENANT_ROLE_TEMPLATES,
} from './role-templates.js';
import { DEFAULT_LEAVE_TYPES } from './leave-defaults.js';
import { DEFAULT_SAFETY_RECORD_TYPES } from './safety-record-defaults.js';

/**
 * Additive owner-permission reconcile: grants only the employee keys to
 * isSystem COMPANY_OWNER roles. Idempotent — re-runs add nothing and write
 * no audit rows. Runs inside the caller's transaction.
 */
export const RECONCILE_KEYS = [
  'EMPLOYEE_READ',
  'EMPLOYEE_MANAGE',
  'EMPLOYEE_INVITE',
  'ROLE_ASSIGNMENT_READ',
  'ACCESS_ROLE_ASSIGN',
  'ACCESS_ROLE_REVOKE',
  'COMPLIANCE_READ',
  'COMPLIANCE_MANAGE',
  // Project/site document register — upload, read, link, review at the
  // owning scope; tenant owner administers the whole document surface.
  'DOCUMENT_UPLOAD',
  'DOCUMENT_READ',
  'DOCUMENT_LINK',
  'DOCUMENT_REVIEW',
  'ATTENDANCE_RECORD',
  'ATTENDANCE_READ',
  'ATTENDANCE_MANAGE',
  // Scheduled TVT surface — tenant owner administers it company-wide,
  // including post-close corrections.
  'TVT_SESSION_READ',
  'SAFETY_HAZARD_CREATE',
  'SAFETY_HAZARD_READ',
  'SAFETY_HAZARD_RESPOND',
  'SAFETY_HAZARD_MANAGE',
  'SAFETY_HAZARD_REVIEW',
  'SAFETY_RECORD_CREATE',
  'SAFETY_RECORD_READ',
  'SAFETY_RECORD_REVIEW',
  'SAFETY_RECORD_CONFIGURE',
  'TVT_SESSION_MANAGE',
  'TVT_SESSION_CONDUCT',
  'TVT_ATTENDANCE_RECORD',
  'TVT_ATTENDANCE_CORRECT',
  'LEAVE_APPLY',
  'LEAVE_READ',
  'LEAVE_APPROVE',
  'LEAVE_MANAGE',
  'OPERATION_READ',
  'OPERATION_CONFIGURE',
  'OPERATION_EMPLOYEE_ASSIGN',
  'FORM_READ',
  'FORM_CONFIGURE',
  'FORM_PUBLISH',
  'AUDIT_LOG_VIEW',
  // Sensitive site fields (access instructions / emergency details) — owner
  // only by default; other roles must be granted it explicitly.
  'ORG_SITE_SENSITIVE_READ',
  // Site wallet — PI/PD surface; tenant owner administers it company-wide.
  'SITE_WALLET_VIEW',
  'SITE_WALLET_MANAGE',
  // Finance API keys — tenant owner administers the whole Finance surface,
  // including the sensitive/payroll tiers that stay off staff templates.
  // Shared with onboarding (TENANT_OWNER_PERMISSIONS) — one source of truth.
  ...FINANCE_API_PERMISSIONS,
  // Machinery onboarding keys — same canonical list as onboarding, so
  // existing tenants' owner roles gain the full machinery surface.
  ...MACHINERY_API_PERMISSIONS,
] as const;

export interface ReconcileTx {
  principal: {
    findFirst(args: { where: Record<string, unknown> }): Promise<{ id: string } | null>;
  };
  company: {
    findMany(args: { where: { isPlatform: boolean } }): Promise<{ id: string }[]>;
  };
  role: {
    findMany(args: {
      where: { key: string; isSystem: boolean };
    }): Promise<{ id: string; companyId: string }[]>;
    findFirst(args: {
      where: { companyId: string; key: string; isSystem: boolean };
    }): Promise<{ id: string } | null>;
    create(args: {
      data: { companyId: string; key: string; name: string; isSystem: boolean };
    }): Promise<{ id: string }>;
  };
  permission: {
    findMany?: (args: {
      where: { key: { in: string[] } };
      select: { id: true; key: true };
    }) => Promise<{ id: string; key: string }[]>;
    upsert(args: {
      where: { key: string };
      update: Record<string, unknown>;
      create: { key: string };
    }): Promise<{ id: string }>;
  };
  rolePermission: {
    findMany?: (args: {
      where: { roleId: string };
      select: { permissionId: true };
    }) => Promise<{ permissionId: string }[]>;
    findUnique?: (args: {
      where: { roleId_permissionId: { roleId: string; permissionId: string } };
    }) => Promise<unknown>;
    create(args: { data: { roleId: string; permissionId: string } }): Promise<unknown>;
  };
  auditLog: { create(args: { data: Record<string, unknown> }): Promise<unknown> };
}

/** Resolve permission IDs for a set of keys once, creating only missing rows. */
async function ensurePermissionIds(
  tx: ReconcileTx,
  keys: readonly string[],
  cache: Map<string, string>,
): Promise<Map<string, string>> {
  const missing = [...new Set(keys)].filter((k) => !cache.has(k));
  if (missing.length > 0) {
    if (tx.permission.findMany !== undefined) {
      const existing = await tx.permission.findMany({
        where: { key: { in: missing } },
        select: { id: true, key: true },
      });
      for (const row of existing) {
        cache.set(row.key, row.id);
      }
    }
    for (const key of missing) {
      if (!cache.has(key)) {
        const created = await tx.permission.upsert({
          where: { key },
          update: {},
          create: { key },
        });
        cache.set(key, created.id);
      }
    }
  }
  return cache;
}

/** Grant missing permission keys to a role using a single rolePermission lookup when supported. */
async function grantMissingRolePermissions(
  tx: ReconcileTx,
  roleId: string,
  companyId: string,
  keys: readonly string[],
  permIds: Map<string, string>,
  systemId: string,
): Promise<number> {
  const granted =
    tx.rolePermission.findMany !== undefined
      ? new Set(
          (
            await tx.rolePermission.findMany({
              where: { roleId },
              select: { permissionId: true },
            })
          ).map((r) => r.permissionId),
        )
      : null;
  let changed = 0;
  for (const key of keys) {
    const permissionId = permIds.get(key);
    if (permissionId === undefined) continue;
    if (granted !== null) {
      if (granted.has(permissionId)) continue;
    } else if (tx.rolePermission.findUnique !== undefined) {
      const existing = await tx.rolePermission.findUnique({
        where: { roleId_permissionId: { roleId, permissionId } },
      });
      if (existing !== null) continue;
    }
    await tx.rolePermission.create({ data: { roleId, permissionId } });
    granted?.add(permissionId);
    changed += 1;
    await tx.auditLog.create({
      data: {
        eventKey: randomUUID(),
        actorId: systemId,
        actorType: 'SYSTEM',
        action: 'SYSTEM_PERMISSION_RECONCILED',
        entityType: 'ROLE',
        entityId: roleId,
        companyId,
        changedFields: { grantedPermission: { before: null, after: key } },
      },
    });
  }
  return changed;
}

export async function reconcileOwnerPermissions(tx: ReconcileTx): Promise<number> {
  const system = await tx.principal.findFirst({ where: { id: SYSTEM_PRINCIPAL_ID } });
  if (system === null) {
    throw new Error('SYSTEM bootstrap principal not found — run db:bootstrap first');
  }
  // Tenant grants only — a COMPANY_OWNER role on the platform company is not a
  // tenant admin and must not receive tenant permission keys.
  const tenants = new Set(
    (await tx.company.findMany({ where: { isPlatform: false } })).map((c) => c.id),
  );
  const roles = await tx.role.findMany({ where: { key: 'COMPANY_OWNER', isSystem: true } });
  const permIds = await ensurePermissionIds(tx, RECONCILE_KEYS, new Map());
  let changed = 0;
  for (const role of roles) {
    if (!tenants.has(role.companyId)) continue;
    changed += await grantMissingRolePermissions(
      tx,
      role.id,
      role.companyId,
      RECONCILE_KEYS,
      permIds,
      system.id,
    );
  }
  return changed;
}

/** Provision the fixed system role templates for every company missing them
 *  or missing template grants. Idempotent — audits only real changes.
 *  COMPANY_OWNER is skipped here: reconcileOwnerPermissions owns its keyset. */
export async function reconcileHoAdminRoles(tx: ReconcileTx): Promise<number> {
  const system = await tx.principal.findFirst({ where: { id: SYSTEM_PRINCIPAL_ID } });
  if (system === null) throw new Error('SYSTEM bootstrap principal not found');
  const companies = await tx.company.findMany({ where: { isPlatform: false } });
  const allTemplateKeys = TENANT_ROLE_TEMPLATES.filter((t) => t.key !== 'COMPANY_OWNER').flatMap(
    (t) => t.permissions,
  );
  const permIds = await ensurePermissionIds(tx, allTemplateKeys, new Map());
  let changed = 0;
  for (const company of companies) {
    for (const tpl of TENANT_ROLE_TEMPLATES) {
      if (tpl.key === 'COMPANY_OWNER') continue;
      changed += await provisionRoleTemplate(tx, company.id, tpl, permIds, system.id);
    }
  }
  return changed;
}

async function provisionRoleTemplate(
  tx: ReconcileTx,
  companyId: string,
  tpl: { key: string; name: string; permissions: readonly string[] },
  permIds: Map<string, string>,
  systemId: string,
): Promise<number> {
  let changed = 0;
  let role = await tx.role.findFirst({
    where: { companyId, key: tpl.key, isSystem: true },
  });
  if (role === null) {
    role = await tx.role.create({
      data: { companyId, key: tpl.key, name: tpl.name, isSystem: true },
    });
    await tx.auditLog.create({
      data: {
        eventKey: randomUUID(),
        actorId: systemId,
        actorType: 'SYSTEM',
        action: 'SYSTEM_ROLE_PROVISIONED',
        entityType: 'ROLE',
        entityId: role.id,
        companyId,
        changedFields: { roleKey: { before: null, after: tpl.key } },
      },
    });
    changed += 1;
  }
  changed += await grantMissingRolePermissions(
    tx,
    role.id,
    companyId,
    tpl.permissions,
    permIds,
    systemId,
  );
  return changed;
}

export interface LeaveReconcileTx {
  company: {
    findMany(args: { where: { isPlatform: boolean } }): Promise<{ id: string }[]>;
  };
  leaveTypeDef: {
    findMany(args: {
      where: { companyId: string };
      select: { code: true; leaveType: true };
    }): Promise<{ code: string; leaveType: string | null }[]>;
    createMany(args: {
      data: {
        companyId: string;
        code: string;
        name: string;
        description: string;
        leaveType: LeaveType;
      }[];
      skipDuplicates: boolean;
    }): Promise<{ count: number }>;
  };
}

/**
 * Idempotently provisions DEFAULT_LEAVE_TYPES for existing customer companies
 * that are missing them (skipping any code or leaveType already present).
 */
export async function reconcileDefaultLeaveTypes(tx: LeaveReconcileTx): Promise<number> {
  const companies = await tx.company.findMany({ where: { isPlatform: false } });
  let added = 0;
  for (const { id: companyId } of companies) {
    const existing = await tx.leaveTypeDef.findMany({
      where: { companyId },
      select: { code: true, leaveType: true },
    });
    const usedCodes = new Set(existing.map((e) => e.code));
    const usedTypes = new Set(
      existing.map((e) => e.leaveType).filter((t): t is string => t !== null),
    );
    const missing = DEFAULT_LEAVE_TYPES.filter(
      (t) => !usedCodes.has(t.code) && !usedTypes.has(t.leaveType),
    );
    if (missing.length === 0) continue;
    const res = await tx.leaveTypeDef.createMany({
      data: missing.map((item) => ({
        companyId,
        code: item.code,
        name: item.name,
        description: item.description,
        leaveType: item.leaveType,
      })),
      skipDuplicates: true,
    });
    added += res.count;
  }
  return added;
}

export interface SafetyRecordTypeReconcileTx {
  company: {
    findMany(args: { where: { isPlatform: boolean } }): Promise<{ id: string }[]>;
  };
  safetyRecordType: {
    findMany(args: {
      where: { companyId: string };
      select: { key: true };
    }): Promise<{ key: string }[]>;
    create(args: {
      data: {
        companyId: string;
        key: string;
        name: string;
        description: string;
        descriptor: unknown;
        requireSafetyVerification: boolean;
        status: 'ACTIVE';
        latestRevision: number;
        currentVersionId: null;
      };
    }): Promise<{ id: string }>;
    update(args: {
      where: { id: string };
      data: { currentVersionId: string };
    }): Promise<{ id: string }>;
  };
  safetyRecordTypeVersion: {
    create(args: {
      data: {
        companyId: string;
        recordTypeId: string;
        revision: number;
        descriptor: unknown;
        requireSafetyVerification: boolean;
        publishedByPrincipalId: null;
      };
    }): Promise<{ id: string }>;
  };
}

/**
 * Idempotently provisions DEFAULT_SAFETY_RECORD_TYPES as ACTIVE (revision 1)
 * for existing customer companies that are missing them. Existing keys are
 * left untouched so customized or retired types are never overwritten.
 * Creates each type with `currentVersionId: null` first, then inserts its
 * revision 1 snapshot and links it, satisfying the triple composite FK.
 */
export async function reconcileDefaultSafetyRecordTypes(
  tx: SafetyRecordTypeReconcileTx,
): Promise<number> {
  const companies = await tx.company.findMany({ where: { isPlatform: false } });
  let added = 0;
  for (const { id: companyId } of companies) {
    const existing = await tx.safetyRecordType.findMany({
      where: { companyId },
      select: { key: true },
    });
    const usedKeys = new Set(existing.map((e) => e.key));
    const missing = DEFAULT_SAFETY_RECORD_TYPES.filter((t) => !usedKeys.has(t.key));
    for (const item of missing) {
      const created = await tx.safetyRecordType.create({
        data: {
          companyId,
          key: item.key,
          name: item.name,
          description: item.description,
          descriptor: item.descriptor,
          requireSafetyVerification: item.requireSafetyVerification,
          status: 'ACTIVE',
          latestRevision: 1,
          currentVersionId: null,
        },
      });
      const versionRow = await tx.safetyRecordTypeVersion.create({
        data: {
          companyId,
          recordTypeId: created.id,
          revision: 1,
          descriptor: item.descriptor,
          requireSafetyVerification: item.requireSafetyVerification,
          publishedByPrincipalId: null,
        },
      });
      await tx.safetyRecordType.update({
        where: { id: created.id },
        data: { currentVersionId: versionRow.id },
      });
      added += 1;
    }
  }
  return added;
}

/**
 * Daily safety record department-op reconcile — existing SAFETY-category
 * departments created before the records milestone never received the new
 * field operations (seeding runs only at department creation). Backfills the
 * non-sensitive leadership-inheritable record ops (SUBMIT/REVIEW) exactly as
 * the new-department seed does. VIEW stays explicit per department, VERIFY
 * sensitive (direct grant only), CONFIGURE company-scope. Idempotent —
 * ON CONFLICT DO NOTHING, audit-free re-runs add nothing. TVT precedent:
 * prisma/migrations/20261231000000_tvt_safety_ops_backfill.
 */
export interface SafetyOpsReconcileTx {
  $executeRaw(strings: TemplateStringsArray, ...values: unknown[]): Promise<number>;
}

export async function reconcileSafetyRecordDepartmentOps(
  tx: SafetyOpsReconcileTx,
): Promise<number> {
  const count = await tx.$executeRaw`
    INSERT INTO "DepartmentOperation" ("id", "companyId", "departmentId", "operationKey")
    SELECT gen_random_uuid(), d."companyId", d."id", o."key"
    FROM "Department" d
    JOIN "OperationCatalogueEntry" o
      ON o."key" IN ('SAFETY_RECORD_SUBMIT', 'SAFETY_RECORD_REVIEW')
      AND o."sensitive" = FALSE
      AND o."leadershipInheritable" = TRUE
      AND o."domain" = 'SAFETY'
      AND d."scopeType" = ANY(o."appliesTo")
    WHERE d."category" = 'SAFETY'
      AND d."status" = 'ACTIVE'
      AND d."scopeType" IN ('PROJECT', 'SITE')
    ON CONFLICT ("companyId", "departmentId", "operationKey") DO NOTHING`;
  // Cross-company authz-structure write the model hooks cannot see — the
  // global generation covers every affected tenant.
  await signalRawWrite(tx as never, GLOBAL_SCOPE, ['g:all']);
  return count;
}

/**
 * Machinery Phase 1 reconcile: backfills the exact versioned Machinery
 * operation bundle onto every existing MACHINERY-category department.
 * Parameterized from MACHINERY_OPERATION_BUNDLE_V1 — never a second
 * handwritten key list.
 *
 * Idempotent and strictly additive:
 * - ON CONFLICT DO NOTHING preserves existing rows in ANY state — a
 *   deliberately INACTIVE department operation stays inactive.
 * - Employee-level INACTIVE/REVOKED overrides live in EmployeeOperation and
 *   are structurally untouched by anything here.
 * - Nothing is ever deleted; non-bundle grants (including the seven legacy
 *   speculative keys) remain exactly as they are. Removal of suspected
 *   accidental generic-seed grants is a separate reviewed cleanup informed
 *   by prisma/machinery-inventory.ts — never automatic.
 * Re-runs add nothing and write no audit rows (matches the reconcile
 * precedent); provisioning-time seeding is audited with the department
 * creation itself.
 */
export async function reconcileMachineryDepartmentOps(tx: {
  $executeRaw(strings: TemplateStringsArray, ...values: unknown[]): Promise<number>;
}): Promise<number> {
  const { Prisma } = await import('@prisma/client');
  const { MACHINERY_OPERATION_BUNDLE_CURRENT } = await import('./machinery-bundle.js');
  const count = await tx.$executeRaw`
    INSERT INTO "DepartmentOperation" ("id", "companyId", "departmentId", "operationKey")
    SELECT gen_random_uuid(), d."companyId", d."id", o."key"
    FROM "Department" d
    JOIN "OperationCatalogueEntry" o
      ON o."key" IN (${Prisma.join([...MACHINERY_OPERATION_BUNDLE_CURRENT])})
      AND d."scopeType" = ANY(o."appliesTo")
    WHERE d."category" = 'MACHINERY'
    ON CONFLICT ("companyId", "departmentId", "operationKey") DO NOTHING`;
  await signalRawWrite(tx as never, GLOBAL_SCOPE, ['g:all']);
  return count;
}

/**
 * Machinery requester backfill — DepartmentOperation half. Existing
 * non-Machinery departments created before the booking milestone never
 * received requester operations (the catalogue migration writes catalogue
 * rows only and reconcileMachineryDepartmentOps covers category=MACHINERY
 * exclusively). Adds exactly the MACHINERY_REQUESTER_SEEDED_KEYS allowlist —
 * request/availability surface only; reviewer/decision keys stay off
 * non-Machinery departments.
 *
 * Idempotent and strictly additive: ON CONFLICT DO NOTHING preserves a
 * deliberately INACTIVE department operation and every non-allowlist grant.
 * Category=MACHINERY departments are covered by
 * reconcileMachineryDepartmentOps and skipped here.
 */
export async function reconcileRequesterDepartmentOps(tx: {
  $executeRaw(strings: TemplateStringsArray, ...values: unknown[]): Promise<number>;
}): Promise<number> {
  const { Prisma } = await import('@prisma/client');
  const { MACHINERY_REQUESTER_SEEDED_KEYS } = await import('./machinery-bundle.js');
  const count = await tx.$executeRaw`
    INSERT INTO "DepartmentOperation" ("id", "companyId", "departmentId", "operationKey")
    SELECT gen_random_uuid(), d."companyId", d."id", o."key"
    FROM "Department" d
    JOIN "OperationCatalogueEntry" o
      ON o."key" IN (${Prisma.join([...MACHINERY_REQUESTER_SEEDED_KEYS])})
      AND d."scopeType" = ANY(o."appliesTo")
    WHERE d."category" <> 'MACHINERY'
    ON CONFLICT ("companyId", "departmentId", "operationKey") DO NOTHING`;
  await signalRawWrite(tx as never, GLOBAL_SCOPE, ['g:all']);
  return count;
}

/**
 * Machinery requester backfill — RoleAssignment half. Backfilling
 * DepartmentOperation alone does not let existing employees pass the
 * MACHINERY_REQUEST_PORTAL API permission gate: this creates the
 * PLACEMENT-stamped MACHINERY_REQUESTER role assignment per supporting
 * (principal, scope) pair — exactly what the membership-create forward path
 * grants. Run AFTER reconcileHoAdminRoles (provisions the role + permission
 * template via TENANT_ROLE_TEMPLATES).
 *
 * Idempotent and source-preserving: the NOT EXISTS dedup matches only
 * non-revoked PLACEMENT rows at the same scope — an existing ADMIN or LEGACY
 * grant at that scope never blocks a placement row (each source keeps its
 * own row), and re-runs add nothing. Membership support requires the same
 * predicate as the runtime grant: current membership (started, not ended)
 * in an ACTIVE department holding an ACTIVE MACHINERY_REQUEST_CREATE
 * operation at that exact scope.
 */
export async function reconcileRequesterPlacements(tx: {
  $executeRaw(strings: TemplateStringsArray, ...values: unknown[]): Promise<number>;
}): Promise<number> {
  return tx.$executeRaw`
    WITH eligible AS (
      SELECT DISTINCT
        d."companyId",
        e."principalId",
        CASE
          WHEN d."scopeType" = 'SITE' AND d."siteId" IS NOT NULL THEN 'SITE'::"ScopeType"
          WHEN d."scopeType" = 'PROJECT' AND d."projectId" IS NOT NULL THEN 'PROJECT'::"ScopeType"
          WHEN d."scopeType" = 'HEAD_OFFICE' AND d."baseHeadOfficeId" IS NOT NULL THEN 'HEAD_OFFICE'::"ScopeType"
          ELSE 'COMPANY'::"ScopeType"
        END AS "scopeType",
        CASE WHEN d."scopeType" = 'SITE' THEN d."siteId" END AS "siteId",
        CASE WHEN d."scopeType" = 'PROJECT' THEN d."projectId" END AS "projectId",
        CASE WHEN d."scopeType" = 'HEAD_OFFICE' THEN d."baseHeadOfficeId" END AS "headOfficeId"
      FROM "DepartmentMembership" m
      JOIN "Department" d
        ON d."id" = m."departmentId" AND d."companyId" = m."companyId"
      JOIN "Employee" e
        ON e."id" = m."employeeId" AND e."companyId" = m."companyId"
      JOIN "DepartmentOperation" o
        ON o."departmentId" = d."id" AND o."companyId" = d."companyId"
        AND o."operationKey" = 'MACHINERY_REQUEST_CREATE'
        AND o."status" = 'ACTIVE'
      WHERE e."principalId" IS NOT NULL
        AND m."startedAt" <= now()
        AND (m."endedAt" IS NULL OR m."endedAt" > now())
        AND d."status" = 'ACTIVE'
    )
    INSERT INTO "RoleAssignment" (
      "id", "companyId", "principalId", "roleId", "scopeType",
      "siteId", "projectId", "headOfficeId",
      "grantedByPrincipalId", "grantedVia", "createdAt", "updatedAt"
    )
    SELECT
      gen_random_uuid(), x."companyId", x."principalId", r."id", x."scopeType",
      x."siteId", x."projectId", x."headOfficeId",
      NULL, 'PLACEMENT'::"RoleAssignmentSource", now(), now()
    FROM eligible x
    JOIN "Role" r
      ON r."companyId" = x."companyId"
      AND r."key" = 'MACHINERY_REQUESTER'
      AND r."isSystem" = TRUE
    WHERE NOT EXISTS (
      SELECT 1 FROM "RoleAssignment" a
      WHERE a."companyId" = x."companyId"
        AND a."principalId" = x."principalId"
        AND a."roleId" = r."id"
        AND a."revokedAt" IS NULL
        AND a."grantedVia" = 'PLACEMENT'::"RoleAssignmentSource"
        AND a."scopeType" = x."scopeType"
        AND a."siteId" IS NOT DISTINCT FROM x."siteId"
        AND a."projectId" IS NOT DISTINCT FROM x."projectId"
        AND a."headOfficeId" IS NOT DISTINCT FROM x."headOfficeId"
    )`;
}
