import { randomUUID } from 'node:crypto';
import type { ActorContext, AuditRecord } from '../organization/types.js';
import { OrgEntityNotFoundError, OrgValidationError } from '../organization/errors.js';
import {
  FINANCE_OPERATION_DOMAINS,
  FINANCE_ROLE_KEYS,
  PROJECT_LEADERSHIP_KEYS,
} from '../setup/role-templates.js';
import type { Authorizer } from '../department/service.js';
import type { Prisma, PrismaClient } from '@prisma/client';
import type { ScopeTarget } from '../access-control/service.js';
import { AccessDeniedError } from '../access-control/errors.js';
import { ForbiddenError, DetailedValidationError } from '../../common/errors/app-error.js';
import { OPERATION_EXTRA_AUTHORITY, machineryEndpointPending } from './machinery-map.js';
import {
  resolveEligibilityBasis,
  verifyBasisAtUseTime,
  type EligibilityAttribution,
  fetchMembershipDetail,
  type EligibilityBasis,
} from './eligibility.js';

const auditEntry = (
  actor: ActorContext,
  base: Omit<AuditRecord, 'eventKey' | 'actorId' | 'actorType' | 'correlationId'>,
): AuditRecord => ({
  eventKey: randomUUID(),
  actorId: actor.actorId,
  actorType: actor.actorType,
  ...base,
});

type Tx = Prisma.TransactionClient;
const CATALOGUE_READ = 'OPERATION_READ';
const DEPT_ENABLE = 'OPERATION_CONFIGURE';
const EMP_ASSIGN = 'OPERATION_EMPLOYEE_ASSIGN';
const DEPT_READ = 'DEPARTMENT_READ';
const EMP_READ = 'EMPLOYEE_READ';

const FUEL_READ_ONLY_OPERATIONS = new Set([
  'MACHINERY_FUEL_LEDGER_VIEW',
  'MACHINERY_FUEL_REQUEST_VIEW',
  'MACHINERY_FUEL_CONSUMPTION_REPORT_VIEW',
  'MACHINERY_FUEL_VARIANCE_REPORT_VIEW',
  'MACHINERY_FUEL_VOUCHER_PRINT',
]);
const FUEL_READ_ONLY_ROLE_KEYS = ['COMPANY_OWNER', 'HO_ADMIN', 'FINANCE_MANAGER'] as const;

const companyTarget = (companyId: string): ScopeTarget => ({
  companyId,
  scopeType: 'COMPANY',
  scopeId: companyId,
});

/** Map key for a (operationKey, departmentId) scoped-override pair. */
const scopedPairKey = (operationKey: string, departmentId: string) =>
  `${operationKey}|${departmentId}`;

interface OverrideRowLike {
  operationKey: string;
  status: string;
  departmentId: string | null;
}

/** Split employee-operation rows into the four resolution dimensions:
 *  global denies, per-department denies, global direct grants, per-dept
 *  grants. INACTIVE and REVOKED both deny (REVOKED is the legacy terminal
 *  spelling of a disable). */
function splitOverrideRows(rows: OverrideRowLike[]): {
  globalInactive: Set<string>;
  scopedInactive: Set<string>;
  globalActive: Set<string>;
  scopedActive: Set<string>;
} {
  const globalInactive = new Set<string>();
  const scopedInactive = new Set<string>();
  const globalActive = new Set<string>();
  const scopedActive = new Set<string>();
  for (const row of rows) {
    const denied = row.status === 'INACTIVE' || row.status === 'REVOKED';
    if (!row.departmentId) {
      if (denied) {
        globalInactive.add(row.operationKey);
        globalActive.delete(row.operationKey);
      } else if (row.status === 'ACTIVE' && !globalInactive.has(row.operationKey)) {
        globalActive.add(row.operationKey);
      }
    } else {
      const pair = scopedPairKey(row.operationKey, row.departmentId);
      if (denied) {
        scopedInactive.add(pair);
        scopedActive.delete(pair);
      } else if (row.status === 'ACTIVE' && !scopedInactive.has(pair)) {
        scopedActive.add(pair);
      }
    }
  }
  return { globalInactive, scopedInactive, globalActive, scopedActive };
}

/** Membership rows effective right now: started, and not ended. Future-dated
 *  placements grant nothing until they start; a scheduled future end is still
 *  effective until it passes. Shared by every operation-effectiveness query —
 *  an ended/future membership must never produce effective operations. */
const membershipWindow = () => {
  const now = new Date();
  return { startedAt: { lte: now }, OR: [{ endedAt: null }, { endedAt: { gt: now } }] };
};

// A department's own columns ARE its scope target (mirrors DepartmentService).
const deptScopeTarget = (dept: {
  companyId: string;
  scopeType: string;
  projectId: string | null;
  siteId: string | null;
}): ScopeTarget => {
  if (dept.scopeType === 'SITE' && dept.siteId !== null) {
    return { companyId: dept.companyId, scopeType: 'SITE', scopeId: dept.siteId };
  }
  if (dept.scopeType === 'PROJECT' && dept.projectId !== null) {
    return { companyId: dept.companyId, scopeType: 'PROJECT', scopeId: dept.projectId };
  }
  return { companyId: dept.companyId, scopeType: 'COMPANY', scopeId: dept.companyId };
};

export function makeAssignmentRepos(tx: Tx) {
  return {
    catalogue: {
      list: () =>
        tx.operationCatalogueEntry.findMany({ orderBy: [{ domain: 'asc' }, { key: 'asc' }] }),
      find: (key: string) => tx.operationCatalogueEntry.findUnique({ where: { key } }),
    },
    deptOps: {
      list: (companyId: string, departmentId: string) =>
        tx.departmentOperation.findMany({
          where: { companyId, departmentId },
          include: { operation: true },
          orderBy: { operationKey: 'asc' },
        }),
      findByKey: (companyId: string, departmentId: string, operationKey: string) =>
        tx.departmentOperation.findUnique({
          where: {
            companyId_departmentId_operationKey: { companyId, departmentId, operationKey },
          },
          include: { operation: true },
        }),
      enabledKeys: (companyId: string, departmentIds: string[]) =>
        tx.departmentOperation.findMany({
          where: { companyId, departmentId: { in: departmentIds }, status: 'ACTIVE' },
          select: { departmentId: true, operationKey: true },
        }),
      upsert: (data: {
        companyId: string;
        departmentId: string;
        operationKey: string;
        status: string;
      }) =>
        tx.departmentOperation.upsert({
          where: {
            companyId_departmentId_operationKey: {
              companyId: data.companyId,
              departmentId: data.departmentId,
              operationKey: data.operationKey,
            },
          },
          create: data,
          update: { status: data.status },
        }),
      create: (data: {
        companyId: string;
        departmentId: string;
        operationKey: string;
        status?: string;
      }) =>
        tx.departmentOperation.create({
          data: {
            companyId: data.companyId,
            departmentId: data.departmentId,
            operationKey: data.operationKey,
            status: data.status ?? 'ACTIVE',
          },
        }),
      setStatus: (companyId: string, departmentId: string, operationKey: string, status: string) =>
        tx.departmentOperation.updateMany({
          where: { companyId, departmentId, operationKey },
          data: { status },
        }),
      delete: (companyId: string, departmentId: string, operationKey: string) =>
        tx.departmentOperation.deleteMany({
          where: { companyId, departmentId, operationKey },
        }),
    },
    empOps: {
      list: (companyId: string, employeeId: string) =>
        tx.employeeOperation.findMany({
          where: { companyId, employeeId },
          include: { operation: true },
          orderBy: { operationKey: 'asc' },
        }),
      listForKey: (companyId: string, employeeId: string, operationKey: string) =>
        tx.employeeOperation.findMany({
          where: { companyId, employeeId, operationKey },
          include: { operation: true },
        }),
      findByKey: (
        companyId: string,
        employeeId: string,
        operationKey: string,
        departmentId: string | null = null,
      ) =>
        tx.employeeOperation.findFirst({
          where: { companyId, employeeId, operationKey, departmentId },
          include: { operation: true },
        }),
      // Scope-aware upsert backed by the partial unique indexes
      // (EmployeeOperation_global_unique / _scoped_unique). ON CONFLICT with
      // the index predicate is atomic and race-safe — no read-then-write
      // window, no aborted-transaction retry needed.
      upsert: async (data: {
        companyId: string;
        employeeId: string;
        operationKey: string;
        status: string;
        departmentId?: string | null;
        eligibilityBasis?: string | null | undefined;
        eligibilitySourceId?: string | null | undefined;
        expiresAt?: Date | null | undefined;
      }) => {
        const departmentId = data.departmentId ?? null;
        const rows =
          departmentId === null
            ? await tx.$queryRaw<
                {
                  id: string;
                  companyId: string;
                  employeeId: string;
                  operationKey: string;
                  departmentId: string | null;
                  status: string;
                  eligibilityBasis: string | null;
                  eligibilitySourceId: string | null;
                  expiresAt: Date | null;
                  createdAt: Date;
                }[]
              >`
              INSERT INTO "EmployeeOperation"
                ("id", "companyId", "employeeId", "operationKey", "departmentId", "status")
              VALUES (
                gen_random_uuid(), ${data.companyId}::uuid, ${data.employeeId}::uuid,
                ${data.operationKey}, NULL, ${data.status}
              )
              ON CONFLICT ("companyId", "employeeId", "operationKey") WHERE "departmentId" IS NULL
              DO UPDATE SET "status" = EXCLUDED."status"
              RETURNING *`
            : await tx.$queryRaw<
                {
                  id: string;
                  companyId: string;
                  employeeId: string;
                  operationKey: string;
                  departmentId: string | null;
                  status: string;
                  eligibilityBasis: string | null;
                  eligibilitySourceId: string | null;
                  expiresAt: Date | null;
                  createdAt: Date;
                }[]
              >`
              INSERT INTO "EmployeeOperation"
                ("id", "companyId", "employeeId", "operationKey", "departmentId", "status",
                 "eligibilityBasis", "eligibilitySourceId", "expiresAt")
              VALUES (
                gen_random_uuid(), ${data.companyId}::uuid, ${data.employeeId}::uuid,
                ${data.operationKey}, ${departmentId}::uuid, ${data.status},
                ${data.eligibilityBasis ?? null}, ${data.eligibilitySourceId ?? null}, ${data.expiresAt ?? null}
              )
              ON CONFLICT ("companyId", "employeeId", "operationKey", "departmentId")
                WHERE "departmentId" IS NOT NULL
              DO UPDATE SET "status" = EXCLUDED."status",
                "eligibilityBasis" = EXCLUDED."eligibilityBasis",
                "eligibilitySourceId" = EXCLUDED."eligibilitySourceId",
                -- expiry tightens a grant and is never silently erased: paths
                -- that do not explicitly set one preserve the existing value.
                "expiresAt" = COALESCE(EXCLUDED."expiresAt", "EmployeeOperation"."expiresAt")
              RETURNING *`;
        const row = rows[0];
        if (row === undefined) throw new Error('employee operation upsert returned no row');
        return row;
      },
      create: (data: {
        companyId: string;
        employeeId: string;
        operationKey: string;
        status?: string;
        departmentId?: string | null;
      }) =>
        tx.employeeOperation.create({
          data: {
            companyId: data.companyId,
            employeeId: data.employeeId,
            operationKey: data.operationKey,
            status: data.status ?? 'ACTIVE',
            departmentId: data.departmentId ?? null,
          },
        }),
      delete: (
        companyId: string,
        employeeId: string,
        operationKey: string,
        departmentId?: string | null,
      ) =>
        tx.employeeOperation.deleteMany({
          where:
            departmentId === undefined
              ? { companyId, employeeId, operationKey }
              : { companyId, employeeId, operationKey, departmentId },
        }),
    },
    audit: {
      record: (entry: AuditRecord) => tx.auditLog.create({ data: entry as never }),
    },
  };
}
export type AssignmentRepos = ReturnType<typeof makeAssignmentRepos>;

export class OperationAssignmentService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly authorizer: Authorizer,
  ) {}

  private run<T>(fn: (r: AssignmentRepos) => Promise<T>) {
    return this.prisma.$transaction((tx) => fn(makeAssignmentRepos(tx)));
  }

  async listCatalogue(actor: ActorContext, companyId: string) {
    // Read-only catalogue: company-scope holders keep their path; scoped
    // holders (PI/PD) may read it with OPERATION_READ at any scope — the
    // catalogue is global non-secret metadata needed for dept-op screens.
    try {
      await this.authorizer.assertPermission(actor.actorId, CATALOGUE_READ, {
        companyId,
        scopeType: 'COMPANY',
        scopeId: companyId,
      });
    } catch (err) {
      if (this.authorizer.assertAnyScopePermission === undefined) throw err;
      await this.authorizer.assertAnyScopePermission(actor.actorId, CATALOGUE_READ, companyId);
    }
    return this.run((r) => r.catalogue.list());
  }

  async listDeptOperations(actor: ActorContext, companyId: string, departmentId: string) {
    // Per-department scope read — a project/site-scoped DEPARTMENT_READ grant
    // reads its own departments; company grants cover via the scope chain.
    return this.run(async (r) => {
      const dept = await this.assertActiveDept(companyId, departmentId);
      await this.authorizer.assertPermission(actor.actorId, DEPT_READ, deptScopeTarget(dept));
      const rows = await r.deptOps.list(companyId, departmentId);
      return rows.map((row) => ({
        id: row.id,
        companyId: row.companyId,
        departmentId: row.departmentId,
        operationKey: row.operationKey,
        name: row.operation.name,
        domain: row.operation.domain,
        status: row.status,
        createdAt: row.createdAt,
        operation: row.operation,
      }));
    });
  }

  async enableDeptOperation(
    actor: ActorContext,
    companyId: string,
    departmentId: string,
    operationKey: string,
  ) {
    return this.run(async (r) => {
      const dept = await this.assertActiveDept(companyId, departmentId);
      await this.assertDeptOpGate(actor, dept);
      const op = await r.catalogue.find(operationKey);
      if (!op) throw new OrgEntityNotFoundError('OPERATION');
      this.assertScopeApplicability(op, dept.scopeType);
      try {
        const row = await r.deptOps.upsert({
          companyId,
          departmentId,
          operationKey,
          status: 'ACTIVE',
        });
        await r.audit.record(
          auditEntry(actor, {
            action: 'OPERATION_ENABLED_ON_DEPT',
            entityType: 'DEPARTMENT_OPERATION',
            entityId: row.id,
            companyId,
            changedFields: {
              operationKey: { before: null, after: operationKey },
              status: { before: null, after: 'ACTIVE' },
            },
          }),
        );
        return {
          id: row.id,
          companyId: row.companyId,
          departmentId: row.departmentId,
          operationKey: row.operationKey,
          name: op.name,
          domain: op.domain,
          status: 'ACTIVE',
          createdAt: row.createdAt,
          operation: op,
        };
      } catch (error) {
        const { mapOrgWriteError } = await import('../organization/errors.js');
        mapOrgWriteError(error, 'DEPARTMENT_OPERATION');
      }
    });
  }

  async disableDeptOperation(
    actor: ActorContext,
    companyId: string,
    departmentId: string,
    operationKey: string,
  ) {
    return this.run(async (r) => {
      const dept = await this.assertActiveDept(companyId, departmentId);
      await this.assertDeptOpGate(actor, dept);
      const existing = await r.deptOps.findByKey(companyId, departmentId, operationKey);
      if (!existing) throw new OrgEntityNotFoundError('DEPARTMENT_OPERATION');

      await r.deptOps.setStatus(companyId, departmentId, operationKey, 'INACTIVE');
      await r.audit.record(
        auditEntry(actor, {
          action: 'OPERATION_DISABLED_ON_DEPT',
          entityType: 'DEPARTMENT_OPERATION',
          entityId: departmentId,
          companyId,
          changedFields: {
            operationKey: { before: operationKey, after: null },
            status: { before: existing.status, after: 'INACTIVE' },
          },
        }),
      );
      return { disabled: true, status: 'INACTIVE' };
    });
  }

  async toggleDeptOperationStatus(
    actor: ActorContext,
    companyId: string,
    departmentId: string,
    operationKey: string,
    targetStatus?: 'ACTIVE' | 'INACTIVE',
  ) {
    return this.run(async (r) => {
      const dept = await this.assertActiveDept(companyId, departmentId);
      await this.assertDeptOpGate(actor, dept);
      const op = await r.catalogue.find(operationKey);
      if (!op) throw new OrgEntityNotFoundError('OPERATION');

      const existing = await r.deptOps.findByKey(companyId, departmentId, operationKey);
      const nextStatus = targetStatus ?? (existing?.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE');
      if (nextStatus === 'ACTIVE') this.assertScopeApplicability(op, dept.scopeType);

      const row = await r.deptOps.upsert({
        companyId,
        departmentId,
        operationKey,
        status: nextStatus,
      });

      await r.audit.record(
        auditEntry(actor, {
          action:
            nextStatus === 'ACTIVE' ? 'OPERATION_ENABLED_ON_DEPT' : 'OPERATION_DISABLED_ON_DEPT',
          entityType: 'DEPARTMENT_OPERATION',
          entityId: row.id,
          companyId,
          changedFields: {
            operationKey: { before: existing ? operationKey : null, after: operationKey },
            status: { before: existing?.status ?? null, after: nextStatus },
          },
        }),
      );

      return {
        id: row.id,
        companyId: row.companyId,
        departmentId: row.departmentId,
        operationKey: row.operationKey,
        name: op.name,
        domain: op.domain,
        status: nextStatus,
        createdAt: row.createdAt,
        operation: op,
      };
    });
  }

  async listEmployeeOperations(actor: ActorContext, companyId: string, employeeId: string) {
    return this.run(async (r) => {
      await this.assertActiveEmployee(companyId, employeeId);

      // Scoped read: company-wide EMPLOYEE_READ keeps its path; a scoped
      // caller (PI/PD) may read when they hold EMPLOYEE_READ at the scope of
      // at least one department the employee is an active member of.
      const memberships = await this.prisma.departmentMembership.findMany({
        where: { companyId, employeeId, ...membershipWindow() },
        select: {
          departmentId: true,
          department: {
            select: { scopeType: true, projectId: true, siteId: true, companyId: true },
          },
        },
      });
      const deptIds = memberships.map((m) => m.departmentId);
      await this.assertEmployeeReadGate(
        actor,
        companyId,
        memberships.map((m) => m.department),
      );

      const [deptOperations, empOperations] = await Promise.all([
        deptIds.length === 0
          ? []
          : this.prisma.departmentOperation.findMany({
              where: { companyId, departmentId: { in: deptIds } },
              include: { operation: true },
              orderBy: { operationKey: 'asc' },
            }),
        r.empOps.list(companyId, employeeId),
      ]);

      // Resolution inputs split by scope: the global row (departmentId NULL)
      // plus per-department scoped rows. A scoped row applies only to its own
      // department; the global row applies everywhere.
      const globalRowMap = new Map(
        empOperations.filter((e) => !e.departmentId).map((e) => [e.operationKey, e]),
      );
      const scopedRowsByKey = new Map<string, typeof empOperations>();
      for (const row of empOperations) {
        if (!row.departmentId) continue;
        const list = scopedRowsByKey.get(row.operationKey) ?? [];
        list.push(row);
        scopedRowsByKey.set(row.operationKey, list);
      }
      const applicableOverride = (operationKey: string, departmentId: string | null) => {
        if (departmentId !== null) {
          const scoped = (scopedRowsByKey.get(operationKey) ?? []).find(
            (x) => x.departmentId === departmentId,
          );
          if (scoped !== undefined) return scoped;
        }
        return globalRowMap.get(operationKey);
      };
      const results: {
        id: string;
        companyId: string;
        employeeId: string;
        departmentId: string | null;
        operationKey: string;
        name: string;
        domain: string;
        status: string;
        inherited: boolean;
        source: 'DEPARTMENT' | 'DIRECT' | 'ROLE';
        createdAt: Date;
        operation: {
          key: string;
          domain: string;
          name: string;
          description: string;
          sensitive: boolean;
        };
      }[] = [];

      const processedKeys = new Set<string>();

      // 1. Process department operations (inherited)
      for (const dOp of deptOperations) {
        if (processedKeys.has(dOp.operationKey)) continue;
        processedKeys.add(dOp.operationKey);

        const override = applicableOverride(dOp.operationKey, dOp.departmentId);
        // If department operation itself is INACTIVE -> INACTIVE
        // If employee override is INACTIVE or REVOKED -> INACTIVE
        // Otherwise -> ACTIVE
        let status = dOp.status;
        if (override) {
          status =
            override.status === 'REVOKED' || override.status === 'INACTIVE'
              ? 'INACTIVE'
              : override.status;
        }

        results.push({
          id: override?.id ?? dOp.id,
          companyId,
          employeeId,
          departmentId: dOp.departmentId,
          operationKey: dOp.operationKey,
          name: dOp.operation.name,
          domain: dOp.operation.domain,
          status,
          inherited: true,
          source: 'DEPARTMENT',
          createdAt: override?.createdAt ?? dOp.createdAt,
          operation: dOp.operation,
        });
      }

      // 2. Process direct grants that might not be on the department —
      // only GLOBAL rows are direct grants; scoped rows are attributed to
      // their department and surfaced via scopedOverrides instead.
      for (const eOp of empOperations) {
        if (eOp.departmentId !== null) continue;
        if (processedKeys.has(eOp.operationKey)) continue;
        processedKeys.add(eOp.operationKey);

        const status = eOp.status === 'REVOKED' ? 'INACTIVE' : eOp.status;

        results.push({
          id: eOp.id,
          companyId,
          employeeId,
          departmentId: null,
          operationKey: eOp.operationKey,
          name: eOp.operation.name,
          domain: eOp.operation.domain,
          status,
          inherited: false,
          source: 'DIRECT',
          createdAt: eOp.createdAt,
          operation: eOp.operation,
        });
      }

      // 3. Role coverage (PD/PI project leadership + FINANCE company roles) —
      // derived live from active role assignments; no EmployeeOperation row
      // exists for these.
      const roleKeys = await this.getRoleScopedOperationKeys(companyId, employeeId);
      if (roleKeys.length > 0) {
        const catalogue = await r.catalogue.list();
        const byKey = new Map(catalogue.map((c) => [c.key, c]));
        for (const key of roleKeys) {
          if (processedKeys.has(key)) continue;
          processedKeys.add(key);
          const op = byKey.get(key);
          const override = globalRowMap.get(key);
          const status =
            override?.status === 'INACTIVE' || override?.status === 'REVOKED'
              ? 'INACTIVE'
              : 'ACTIVE';
          results.push({
            id: override?.id ?? `role:${key}`,
            companyId,
            employeeId,
            departmentId: null,
            operationKey: key,
            name: op?.name ?? key,
            domain: op?.domain ?? 'OPERATIONS',
            status,
            inherited: true,
            source: 'ROLE',
            createdAt: override?.createdAt ?? new Date(0),
            operation: {
              key,
              domain: op?.domain ?? 'OPERATIONS',
              name: op?.name ?? key,
              description: op?.description ?? '',
              sensitive: op?.sensitive ?? false,
            },
          });
        }
      }

      return results
        .sort((a, b) => a.operationKey.localeCompare(b.operationKey))
        .map((row) => {
          const extra = OPERATION_EXTRA_AUTHORITY[row.operationKey];
          const scoped = scopedRowsByKey.get(row.operationKey) ?? [];
          return {
            ...row,
            // Additional platform authority required beyond the operation
            // itself — the operation alone never substitutes for the API
            // permission + delegation flag.
            ...(extra !== undefined ? { effectiveOnlyWith: extra } : {}),
            // Machinery operations whose business/shared endpoint is not
            // implemented yet — assigned-but-inert capability markers.
            ...(machineryEndpointPending(row.operationKey) ? { endpointPending: true } : {}),
            // Department-scoped override rows for this key — which exact
            // department grants or denies access, per source.
            ...(scoped.length > 0
              ? {
                  scopedOverrides: scoped.map((x) => ({
                    departmentId: x.departmentId,
                    status: x.status,
                  })),
                }
              : {}),
          };
        });
    });
  }

  async assignEmployeeOperation(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    operationKey: string,
    departmentId?: string,
    options?: { expiresAt?: Date | null },
  ) {
    return this.run(async (r) => {
      await this.assertActiveEmployee(companyId, employeeId);
      await this.assertNotSelfMutation(actor, companyId, employeeId);
      const op = await r.catalogue.find(operationKey);
      if (!op) throw new OrgEntityNotFoundError('OPERATION');
      const targets = await this.resolveWriteTargets(
        actor,
        companyId,
        employeeId,
        op,
        departmentId,
      );
      // Machinery scoped writes use the corrected eligibility-basis model
      // (validated at write time, re-verified at use time). Everything else
      // keeps the legacy write-gate byte-for-byte — no silent rewrite of
      // EmployeeOperation behavior across unrelated modules.
      const isMachineryScoped = (t: string | null): t is string =>
        t !== null && op.domain === 'MACHINERY';
      if (!targets.some(isMachineryScoped)) {
        await this.assertDirectGrantEligible(companyId, employeeId, op);
      }
      const basisByTarget = new Map<string, EligibilityAttribution>();
      for (const target of targets) {
        if (isMachineryScoped(target)) {
          basisByTarget.set(
            target,
            await this.assertMachineryScopedGrantEligible(companyId, employeeId, op, target),
          );
        }
      }

      try {
        const rows = [];
        for (const target of targets) {
          const scopedMachinery = isMachineryScoped(target);
          const row = await r.empOps.upsert({
            companyId,
            employeeId,
            operationKey,
            status: 'ACTIVE',
            departmentId: target,
            eligibilityBasis: scopedMachinery
              ? (basisByTarget.get(target)?.basis ?? null)
              : undefined,
            eligibilitySourceId: scopedMachinery
              ? (basisByTarget.get(target)?.sourceId ?? null)
              : undefined,
            expiresAt: scopedMachinery ? (options?.expiresAt ?? null) : undefined,
          });
          await r.audit.record(
            auditEntry(actor, {
              action: 'OPERATION_ASSIGNED_TO_EMPLOYEE',
              entityType: 'EMPLOYEE_OPERATION',
              entityId: employeeId,
              companyId,
              changedFields: {
                operationKey: { before: null, after: operationKey },
                status: { before: null, after: 'ACTIVE' },
                departmentId: { before: null, after: target },
                ...(scopedMachinery
                  ? {
                      eligibilityBasis: {
                        before: null,
                        after: basisByTarget.get(target)?.basis ?? null,
                      },
                      eligibilitySourceId: {
                        before: null,
                        after: basisByTarget.get(target)?.sourceId ?? null,
                      },
                      expiresAt: { before: null, after: options?.expiresAt?.toISOString() ?? null },
                    }
                  : {}),
              },
            }),
          );
          rows.push(row);
        }
        const row = rows[0];
        if (row === undefined) throw new Error('operation write produced no row');
        return {
          id: row.id,
          companyId: row.companyId,
          employeeId: row.employeeId,
          departmentId: row.departmentId,
          operationKey: row.operationKey,
          name: op.name,
          domain: op.domain,
          status: 'ACTIVE',
          createdAt: row.createdAt,
          operation: op,
          targets: rows.map((x) => ({ id: x.id, departmentId: x.departmentId })),
        };
      } catch (error) {
        const { mapOrgWriteError } = await import('../organization/errors.js');
        mapOrgWriteError(error, 'EMPLOYEE_OPERATION');
      }
    });
  }

  async revokeEmployeeOperation(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    operationKey: string,
    departmentId?: string,
  ) {
    return this.run(async (r) => {
      await this.assertActiveEmployee(companyId, employeeId);
      await this.assertNotSelfMutation(actor, companyId, employeeId);
      const op = await r.catalogue.find(operationKey);
      if (!op) throw new OrgEntityNotFoundError('OPERATION');
      const targets = await this.resolveWriteTargets(
        actor,
        companyId,
        employeeId,
        op,
        departmentId,
      );

      // Check if employee has this operation either via active department membership or direct grant
      const memberships = await this.prisma.departmentMembership.findMany({
        where: { companyId, employeeId, ...membershipWindow() },
        select: { departmentId: true },
      });
      const deptIds = memberships.map((m) => m.departmentId);

      const [deptOps, existingRows] = await Promise.all([
        deptIds.length === 0 ? [] : r.deptOps.enabledKeys(companyId, deptIds),
        r.empOps.listForKey(companyId, employeeId, operationKey),
      ]);

      const isDeptEnabled = deptOps.some((d) => d.operationKey === operationKey);
      // Scoped ACTIVE rows at the target departments are live authority too —
      // without counting them a scoped grant could never be revoked (Machine
      // Health Phase A correction; legacy global-row behavior unchanged).
      const isDirectActive = existingRows.some(
        (x) =>
          x.status === 'ACTIVE' && (x.departmentId === null || targets.includes(x.departmentId)),
      );

      // If already inactive or not enabled on either department or direct grant, throw
      if (!isDeptEnabled && !isDirectActive) {
        throw new OrgEntityNotFoundError('EMPLOYEE_OPERATION');
      }
      const targetRows = targets.map(
        (t) => existingRows.find((x) => x.departmentId === t)?.status ?? null,
      );
      if (
        targetRows.every((s) => s === 'INACTIVE' || s === 'REVOKED') &&
        existingRows.some((x) => x.status === 'INACTIVE' || x.status === 'REVOKED')
      ) {
        throw new OrgEntityNotFoundError('EMPLOYEE_OPERATION');
      }

      // Mark as INACTIVE per target scope. DepartmentOperation is untouched.
      for (const target of targets) {
        await r.empOps.upsert({
          companyId,
          employeeId,
          operationKey,
          status: 'INACTIVE',
          departmentId: target,
        });
        await r.audit.record(
          auditEntry(actor, {
            action: 'OPERATION_REVOKED_FROM_EMPLOYEE',
            entityType: 'EMPLOYEE_OPERATION',
            entityId: employeeId,
            companyId,
            changedFields: {
              operationKey: { before: operationKey, after: null },
              status: { before: 'ACTIVE', after: 'INACTIVE' },
              departmentId: { before: null, after: target },
            },
          }),
        );
      }
      return {
        revoked: true,
        status: 'INACTIVE',
        scopes: targets.map((t) => ({ departmentId: t, status: 'INACTIVE' })),
      };
    });
  }

  async toggleEmployeeOperationStatus(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    operationKey: string,
    targetStatus?: 'ACTIVE' | 'INACTIVE',
    departmentId?: string,
  ) {
    return this.run(async (r) => {
      await this.assertActiveEmployee(companyId, employeeId);
      await this.assertNotSelfMutation(actor, companyId, employeeId);
      const op = await r.catalogue.find(operationKey);
      if (!op) throw new OrgEntityNotFoundError('OPERATION');
      const targets = await this.resolveWriteTargets(
        actor,
        companyId,
        employeeId,
        op,
        departmentId,
      );

      const memberships = await this.prisma.departmentMembership.findMany({
        where: { companyId, employeeId, ...membershipWindow() },
        select: { departmentId: true },
      });
      const deptIds = memberships.map((m) => m.departmentId);

      const [deptOps, existingRows] = await Promise.all([
        deptIds.length === 0 ? [] : r.deptOps.enabledKeys(companyId, deptIds),
        r.empOps.listForKey(companyId, employeeId, operationKey),
      ]);

      const isDeptEnabled = deptOps.some((d) => d.operationKey === operationKey);
      // Current status is evaluated per target scope: the scope's own row if
      // present, else the department-inherited state for that scope.
      const primaryExisting = existingRows.find((x) => x.departmentId === (targets[0] ?? null));
      let currentStatus = 'INACTIVE';
      if (primaryExisting) {
        currentStatus = primaryExisting.status === 'REVOKED' ? 'INACTIVE' : primaryExisting.status;
      } else if (isDeptEnabled) {
        currentStatus = 'ACTIVE';
      }

      const nextStatus = targetStatus ?? (currentStatus === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE');
      const isMachineryScoped = (t: string | null): t is string =>
        t !== null && op.domain === 'MACHINERY';
      const basisByTarget = new Map<string, EligibilityAttribution>();
      if (nextStatus === 'ACTIVE') {
        if (!targets.some(isMachineryScoped)) {
          await this.assertDirectGrantEligible(companyId, employeeId, op);
        }
        for (const target of targets) {
          if (isMachineryScoped(target)) {
            basisByTarget.set(
              target,
              await this.assertMachineryScopedGrantEligible(companyId, employeeId, op, target),
            );
          }
        }
      }

      const rows = [];
      for (const target of targets) {
        const scopedMachinery = isMachineryScoped(target);
        const row = await r.empOps.upsert({
          companyId,
          employeeId,
          operationKey,
          status: nextStatus,
          departmentId: target,
          // ACTIVE re-grants recompute and re-stamp the basis; INACTIVE rows
          // and non-machinery writes preserve whatever the row already
          // carried (null for everything written before Phase A).
          eligibilityBasis:
            nextStatus === 'ACTIVE' && scopedMachinery
              ? (basisByTarget.get(target)?.basis ?? null)
              : (existingRows.find((x) => x.departmentId === target)?.eligibilityBasis ?? null),
          // Re-grants re-stamp the concrete relationship attribution; inactive
          // rows and non-machinery writes preserve the existing attribution.
          eligibilitySourceId:
            nextStatus === 'ACTIVE' && scopedMachinery
              ? (basisByTarget.get(target)?.sourceId ?? null)
              : (existingRows.find((x) => x.departmentId === target)?.eligibilitySourceId ?? null),
          // Expiry tightens a grant; it must never be silently dropped by a
          // status toggle in either direction.
          expiresAt: existingRows.find((x) => x.departmentId === target)?.expiresAt ?? null,
        });
        await r.audit.record(
          auditEntry(actor, {
            action:
              nextStatus === 'ACTIVE'
                ? 'OPERATION_ASSIGNED_TO_EMPLOYEE'
                : 'OPERATION_REVOKED_FROM_EMPLOYEE',
            entityType: 'EMPLOYEE_OPERATION',
            entityId: employeeId,
            companyId,
            changedFields: {
              operationKey: { before: primaryExisting ? operationKey : null, after: operationKey },
              status: { before: currentStatus, after: nextStatus },
              departmentId: { before: null, after: target },
            },
          }),
        );
        rows.push(row);
      }

      const row = rows[0];
      if (row === undefined) throw new Error('operation write produced no row');
      return {
        id: row.id,
        companyId: row.companyId,
        employeeId: row.employeeId,
        departmentId: row.departmentId,
        operationKey: row.operationKey,
        name: op.name,
        domain: op.domain,
        status: nextStatus,
        inherited: primaryExisting ? false : isDeptEnabled,
        source: primaryExisting ? 'DIRECT' : isDeptEnabled ? 'DEPARTMENT' : 'DIRECT',
        createdAt: row.createdAt,
        operation: op,
        targets: rows.map((x) => ({ id: x.id, departmentId: x.departmentId, status: nextStatus })),
      };
    });
  }

  /**
   * Bulk status change: authorize and validate EVERY key first, then apply
   * the whole request inside this method's single transaction — any invalid
   * or unauthorized item rejects the request with structured per-key errors
   * and zero partial writes (the transaction rolls back). Per-operation audit
   * rows are written for each applied scope. Idempotent: re-sending the same
   * request converges to the same rows; no version negotiation applies
   * because rows are upserted by natural key, so retries are always safe.
   */
  async bulkSetEmployeeOperationStatus(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    operationKeys: string[],
    status: 'ACTIVE' | 'INACTIVE',
    departmentId?: string,
  ) {
    return this.run(async (r) => {
      await this.assertActiveEmployee(companyId, employeeId);
      await this.assertNotSelfMutation(actor, companyId, employeeId);
      const errors: { operationKey: string; code: string; message: string }[] = [];
      const plan: { key: string; targets: (string | null)[] }[] = [];
      const uniqueKeys = [...new Set(operationKeys)];
      for (const key of uniqueKeys) {
        const op = await r.catalogue.find(key);
        if (!op) {
          errors.push({
            operationKey: key,
            code: 'OPERATION_NOT_FOUND',
            message: 'unknown operation key',
          });
          continue;
        }
        try {
          const targets = await this.resolveWriteTargets(
            actor,
            companyId,
            employeeId,
            op,
            departmentId,
          );
          if (status === 'ACTIVE') {
            await this.assertDirectGrantEligible(companyId, employeeId, op);
          }
          plan.push({ key, targets });
        } catch (err) {
          const code =
            err instanceof Error && 'code' in err && typeof err.code === 'string'
              ? err.code
              : 'ACCESS_DENIED';
          errors.push({
            operationKey: key,
            code,
            message: err instanceof Error ? err.message : 'not authorized for this operation',
          });
        }
      }
      if (errors.length > 0) {
        throw new DetailedValidationError(
          'BULK_OPERATION_VALIDATION',
          'one or more operations are invalid or unauthorized — no changes applied',
          { errors },
        );
      }

      const results: {
        operationKey: string;
        scopes: { departmentId: string | null; status: string }[];
      }[] = [];
      for (const item of plan) {
        const scopes: { departmentId: string | null; status: string }[] = [];
        for (const target of item.targets) {
          await r.empOps.upsert({
            companyId,
            employeeId,
            operationKey: item.key,
            status,
            departmentId: target,
          });
          await r.audit.record(
            auditEntry(actor, {
              action:
                status === 'ACTIVE'
                  ? 'OPERATION_ASSIGNED_TO_EMPLOYEE'
                  : 'OPERATION_REVOKED_FROM_EMPLOYEE',
              entityType: 'EMPLOYEE_OPERATION',
              entityId: employeeId,
              companyId,
              changedFields: {
                operationKey: { before: null, after: item.key },
                status: { before: null, after: status },
                departmentId: { before: null, after: target },
                bulk: { before: null, after: true },
              },
            }),
          );
          scopes.push({ departmentId: target, status });
        }
        results.push({ operationKey: item.key, scopes });
      }
      return { employeeId, status, updated: results.length, results };
    });
  }

  /**
   * Scoped access-change history for one employee. Every event is filtered
   * by its own scope attribution: rows carrying a departmentId are visible
   * only to callers authorized at that department's scope (or company-wide);
   * un-attributed legacy/global rows are company-wide only — a scoped caller
   * never sees another site's access changes merely because the employee
   * belongs to both sites. Keyset-paginated on (occurredAt, id), newest first.
   *
   * New events normalize entityId to the EMPLOYEE id; legacy rows used the
   * per-row id — since rows are upserted and never deleted in these flows,
   * they are still reachable by collecting the employee's current row ids.
   * Legacy rows are never rewritten.
   */
  async listEmployeeOperationAudit(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    query: { cursor?: string; limit?: number },
  ) {
    await this.assertActiveEmployee(companyId, employeeId);
    const memberships = await this.prisma.departmentMembership.findMany({
      where: { companyId, employeeId, ...membershipWindow() },
      select: {
        department: {
          select: { scopeType: true, projectId: true, siteId: true, companyId: true },
        },
      },
    });
    await this.assertEmployeeReadGate(
      actor,
      companyId,
      memberships.map((m) => m.department),
    );
    const companyWide =
      this.authorizer.hasPermission !== undefined &&
      (await this.authorizer.hasPermission(actor.actorId, EMP_READ, companyTarget(companyId)));

    const limit = Math.min(Math.max(query.limit ?? 50, 1), 200);
    const rows = await this.prisma.employeeOperation.findMany({
      where: { companyId, employeeId },
      select: { id: true },
    });
    const entityIds = [employeeId, ...rows.map((x) => x.id)];

    let occurredBefore: Date | null = null;
    let cursorId: string | null = null;
    if (query.cursor !== undefined) {
      const [ts = '', id] = query.cursor.split('|');
      const parsed = new Date(ts);
      if (!Number.isNaN(parsed.getTime()) && id !== undefined && id.length > 0) {
        occurredBefore = parsed;
        cursorId = id;
      }
    }

    const where: Prisma.AuditLogWhereInput = {
      companyId,
      entityType: 'EMPLOYEE_OPERATION',
      entityId: { in: entityIds },
      action: {
        in: [
          'OPERATION_ASSIGNED_TO_EMPLOYEE',
          'OPERATION_REVOKED_FROM_EMPLOYEE',
          'OPERATION_ENABLED_ON_DEPT',
          'OPERATION_DISABLED_ON_DEPT',
        ],
      },
    };
    if (occurredBefore !== null) {
      where.OR = [
        { occurredAt: { lt: occurredBefore } },
        { occurredAt: occurredBefore, id: { lt: cursorId ?? '' } },
      ];
    }
    const events = await this.prisma.auditLog.findMany({
      where,
      orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
      take: limit * 4,
      select: {
        id: true,
        action: true,
        occurredAt: true,
        actorId: true,
        actorType: true,
        changedFields: true,
      },
    });

    // Scope attribution filter: events carrying departmentId metadata are
    // visible only when the caller is authorized at that department's scope.
    const deptCache = new Map<
      string,
      {
        scopeType: string;
        projectId: string | null;
        siteId: string | null;
        companyId: string;
      } | null
    >();
    const visible: typeof events = [];
    for (const event of events) {
      const fields = (event.changedFields ?? {}) as Record<string, unknown>;
      const deptAfter = (fields.departmentId as { after?: string | null } | undefined)?.after;
      if (deptAfter === undefined || deptAfter === null) {
        if (companyWide) visible.push(event);
        continue;
      }
      if (!deptCache.has(deptAfter)) {
        const dept = await this.prisma.department.findFirst({
          where: { id: deptAfter, companyId },
          select: { scopeType: true, projectId: true, siteId: true, companyId: true },
        });
        deptCache.set(deptAfter, dept);
      }
      const dept = deptCache.get(deptAfter);
      if (dept === null || dept === undefined) continue;
      if (companyWide || (await this.inBoundary(actor, dept, EMP_READ))) {
        visible.push(event);
      }
      if (visible.length >= limit) break;
    }

    const items = visible.slice(0, limit).map((event) => {
      const fields = (event.changedFields ?? {}) as Record<string, unknown>;
      const opField = fields.operationKey as
        { before?: string | null; after?: string | null } | undefined;
      const statusField = fields.status as
        { before?: string | null; after?: string | null } | undefined;
      const deptField = fields.departmentId as { after?: string | null } | undefined;
      return {
        id: event.id,
        action: event.action,
        occurredAt: event.occurredAt,
        actorId: event.actorId,
        actorType: event.actorType,
        operationKey: opField?.after ?? opField?.before ?? null,
        status: statusField?.after ?? null,
        departmentId: deptField?.after ?? null,
      };
    });
    const last = items[items.length - 1];
    return {
      items,
      nextCursor:
        items.length === limit && last !== undefined
          ? `${last.occurredAt.toISOString()}|${last.id}`
          : null,
    };
  }

  /**
   * Effective ops =
   *   (ops enabled on active-membership departments − employee overrides)
   *   ∪ active direct grants
   *   ∪ PD/PI role coverage: every ACTIVE op enabled on departments scoped to
   *     the employee's assigned projects (or their sites) — no per-op grant
   *     needed. Sensitive ops are excluded from role coverage; they still
   *     require an explicit per-employee grant (the distinct policy).
   * Coverage ends the moment the role assignment is revoked — it is resolved
   * from live rows on every call.
   */
  async getEffectiveOperations(companyId: string, employeeId: string): Promise<string[]> {
    const memberships = await this.prisma.departmentMembership.findMany({
      where: { companyId, employeeId, ...membershipWindow() },
      select: { departmentId: true },
    });
    const deptIds = memberships.map((m) => m.departmentId);
    const [empOps, enabled, leadershipPairs, financeKeys] = await Promise.all([
      this.prisma.employeeOperation.findMany({
        where: { companyId, employeeId },
        select: { operationKey: true, status: true, departmentId: true },
      }),
      deptIds.length === 0
        ? []
        : this.prisma.departmentOperation.findMany({
            where: {
              companyId,
              departmentId: { in: deptIds },
              status: 'ACTIVE',
              department: { status: 'ACTIVE' },
            },
            select: { operationKey: true, departmentId: true },
          }),
      this.getLeadershipCoveragePairs(companyId, employeeId),
      this.getFinanceScopedOperationKeys(companyId, employeeId),
    ]);
    const denials = splitOverrideRows(empOps);
    // Department-enabled coverage: a key is effective through a department
    // unless a GLOBAL override (departmentId NULL) suppresses it everywhere
    // or a SCOPED override suppresses it at that exact department. Overrides
    // never cross department boundaries — a disable at site A leaves site B
    // coverage fully intact.
    const inheritedActive = enabled
      .filter(
        (e) =>
          !denials.globalInactive.has(e.operationKey) &&
          !denials.scopedInactive.has(scopedPairKey(e.operationKey, e.departmentId)),
      )
      .map((e) => e.operationKey);
    // Direct grants are only effective while backed by an eligible department:
    // the op must still be ACTIVE on an ACTIVE department the employee holds
    // an open membership in, and not scoped-disabled at that backing
    // department. Disabling the op everywhere, ending the membership, or
    // deactivating the department removes access on the next check.
    const directActiveKeys = [...denials.globalActive]
      .filter((key) =>
        enabled.some(
          (e) =>
            e.operationKey === key &&
            !denials.scopedInactive.has(scopedPairKey(key, e.departmentId)),
        ),
      )
      .filter((key) => !denials.globalInactive.has(key));
    const leadershipActive = leadershipPairs
      .filter(
        (p) =>
          !denials.globalInactive.has(p.operationKey) &&
          !denials.scopedInactive.has(scopedPairKey(p.operationKey, p.departmentId)),
      )
      .map((p) => p.operationKey);
    const financeActive = financeKeys.filter((k) => !denials.globalInactive.has(k));
    return Array.from(
      new Set([...inheritedActive, ...directActiveKeys, ...leadershipActive, ...financeActive]),
    ).sort();
  }

  /**
   * Scoped evaluation: the operations effective for this employee AT ONE
   * department — the only correct way to authorize an action against a
   * concrete target. The global union must never be used for target-scoped
   * decisions, because a key effective at one site must not unlock the same
   * action at a site where it was explicitly disabled.
   *
   * Coverage at department D requires the key ACTIVE-enabled on ACTIVE D and:
   *   - membership inheritance (open membership in D — no sensitivity filter), or
   *   - leadership coverage of D's scope (PD/PI project assignment; inheritable
   *     non-sensitive keys only), or
   *   - a backed global ACTIVE direct grant, or
   *   - a scoped ACTIVE grant row for (key, D).
   * A global INACTIVE/REVOKED row denies everywhere; a scoped INACTIVE/REVOKED
   * row denies at D only. Deny rows dominate same-scope ACTIVE rows.
   */
  async getEffectiveOperationsAtDepartment(
    companyId: string,
    employeeId: string,
    departmentId: string,
  ): Promise<string[]> {
    const dept = await this.prisma.department.findFirst({
      where: { id: departmentId, companyId },
      select: {
        id: true,
        status: true,
        scopeType: true,
        projectId: true,
        siteId: true,
        companyId: true,
      },
    });
    if (dept?.status !== 'ACTIVE') return [];
    const [deptOps, empOps, membershipCount, leadershipProjects, hasFuelReadRole] =
      await Promise.all([
        this.prisma.departmentOperation.findMany({
          where: { companyId, departmentId, status: 'ACTIVE' },
          select: {
            operationKey: true,
            operation: { select: { sensitive: true, leadershipInheritable: true, appliesTo: true } },
          },
        }),
        this.prisma.employeeOperation.findMany({
          where: { companyId, employeeId },
          select: {
            operationKey: true,
            status: true,
            departmentId: true,
            eligibilityBasis: true,
            eligibilitySourceId: true,
            expiresAt: true,
          },
        }),
        this.prisma.departmentMembership.count({
          where: { companyId, employeeId, departmentId, ...membershipWindow() },
        }),
        this.getLeadershipProjectIds(companyId, employeeId),
        this.hasFuelReadOnlyRoleForEmployee(companyId, employeeId),
      ]);
    const isMember = membershipCount > 0;
    let coveringProjectId: string | null = null;
    if (dept.scopeType === 'PROJECT' && dept.projectId !== null) {
      coveringProjectId = dept.projectId;
    } else if (dept.scopeType === 'SITE' && dept.siteId !== null) {
      const site = await this.prisma.site.findFirst({
        where: { id: dept.siteId, companyId },
        select: { projectId: true },
      });
      coveringProjectId = site?.projectId ?? null;
    }
    const leadershipCovers =
      coveringProjectId !== null && leadershipProjects.includes(coveringProjectId);
    const denials = splitOverrideRows(empOps);
    // Backing for global direct grants: key ACTIVE on any ACTIVE member dept
    // without a scoped disable there. Membership detail carries department
    // site/status for cross-department use-time eligibility verification.
    const membershipDetail = await fetchMembershipDetail(this.prisma, companyId, employeeId);
    const memberDeptIds = membershipDetail.map((m) => m.departmentId);
    const backingRows =
      memberDeptIds.length === 0
        ? []
        : await this.prisma.departmentOperation.findMany({
            where: {
              companyId,
              departmentId: { in: memberDeptIds },
              status: 'ACTIVE',
              department: { status: 'ACTIVE' },
            },
            select: { operationKey: true, departmentId: true },
          });
    const backedAnywhere = new Set(
      backingRows
        .filter((r) => !denials.scopedInactive.has(scopedPairKey(r.operationKey, r.departmentId)))
        .map((r) => r.operationKey),
    );

    // Use-time eligibility verification for scoped grants. Legacy rows
    // (eligibilityBasis NULL) keep self-backing semantics; stamped rows are
    // re-verified against live membership/leadership state — the grant dies
    // with the relationship that justified it. expiry can only tighten.
    const now = Date.now();
    const scopedGrantEffective = (key: string): boolean => {
      const pair = scopedPairKey(key, departmentId);
      if (!denials.scopedActive.has(pair) || denials.globalInactive.has(key)) return false;
      const row = empOps.find(
        (x) => x.operationKey === key && x.departmentId === departmentId && x.status === 'ACTIVE',
      );
      if (!row) return false;
      if (row.expiresAt != null && row.expiresAt.getTime() <= now) return false;
      if (row.eligibilityBasis == null) return true;
      return verifyBasisAtUseTime(
        row.eligibilityBasis as EligibilityBasis,
        { id: dept.id, scopeType: dept.scopeType, projectId: dept.projectId, siteId: dept.siteId },
        membershipDetail,
        coveringProjectId,
        leadershipProjects,
        row.eligibilitySourceId ?? null,
      );
    };

    const result: string[] = [];
    for (const dOp of deptOps) {
      const key = dOp.operationKey;
      if (!dOp.operation.appliesTo.includes(dept.scopeType)) continue;
      if (denials.globalInactive.has(key)) continue;
      if (denials.scopedInactive.has(scopedPairKey(key, departmentId))) continue;
      const memberGrant = isMember;
      const leaderGrant =
        leadershipCovers && !dOp.operation.sensitive && dOp.operation.leadershipInheritable;
      const fuelReadGrant = hasFuelReadRole && FUEL_READ_ONLY_OPERATIONS.has(key);
      const directGrant = denials.globalActive.has(key) && backedAnywhere.has(key);
      const scopedGrant = scopedGrantEffective(key);
      if (memberGrant || leaderGrant || fuelReadGrant || directGrant || scopedGrant)
        result.push(key);
    }
    return result.sort();
  }

  /**
   * Actor-facing form of departmentsWhereOperationEffective: resolves the
   * caller's employee record ( principals without one hold no operations ),
   * used by shared list endpoints filtering machinery data per department.
   */
  async departmentsWhereActorOperationEffective(
    actor: ActorContext,
    companyId: string,
    operationKey: string,
    candidateDeptIds: string[],
  ): Promise<Set<string>> {
    if (candidateDeptIds.length === 0) return new Set();
    const emp = await this.prisma.employee.findFirst({
      where: { companyId, principalId: actor.actorId },
      select: { id: true },
    });
    if (emp === null) {
      if (
        FUEL_READ_ONLY_OPERATIONS.has(operationKey) &&
        (await this.hasActiveRoleKeys(companyId, actor.actorId, ['COMPANY_OWNER']))
      ) {
        return new Set(candidateDeptIds);
      }
      return new Set();
    }
    return this.departmentsWhereOperationEffective(
      companyId,
      emp.id,
      operationKey,
      candidateDeptIds,
    );
  }

  /**
   * Batch form of per-department evaluation for ONE operation key across
   * many candidate departments — the list-endpoint companion of
   * getEffectiveOperationsAtDepartment. Returns the subset of candidate ids
   * where the employee effectively holds the key, using the identical
   * resolution rules (membership inheritance, leadership coverage, backed
   * global direct grants, scoped grants, global/scoped denies). Constant
   * query count regardless of candidate count — no N+1.
   */
  async departmentsWhereOperationEffective(
    companyId: string,
    employeeId: string,
    operationKey: string,
    candidateDeptIds: string[],
  ): Promise<Set<string>> {
    if (candidateDeptIds.length === 0) return new Set();
    const [depts, catalogue, deptOps, empOps, memberships, leadershipProjects, hasFuelReadRole] =
      await Promise.all([
        this.prisma.department.findMany({
          where: { id: { in: candidateDeptIds }, companyId, status: 'ACTIVE' },
          select: { id: true, scopeType: true, projectId: true, siteId: true },
        }),
        this.prisma.operationCatalogueEntry.findUnique({
          where: { key: operationKey },
          select: { sensitive: true, leadershipInheritable: true, appliesTo: true },
        }),
        this.prisma.departmentOperation.findMany({
          where: {
            companyId,
            operationKey,
            departmentId: { in: candidateDeptIds },
            status: 'ACTIVE',
          },
          select: { departmentId: true },
        }),
        this.prisma.employeeOperation.findMany({
          where: { companyId, employeeId, operationKey },
          select: {
            operationKey: true,
            status: true,
            departmentId: true,
            eligibilityBasis: true,
            eligibilitySourceId: true,
            expiresAt: true,
          },
        }),
        fetchMembershipDetail(this.prisma, companyId, employeeId),
        this.getLeadershipProjectIds(companyId, employeeId),
        FUEL_READ_ONLY_OPERATIONS.has(operationKey)
          ? this.hasFuelReadOnlyRoleForEmployee(companyId, employeeId)
          : Promise.resolve(false),
      ]);
    if (catalogue === null) return new Set();
    const activeDeptIds = new Set(deptOps.map((d) => d.departmentId));
    const memberDeptIds = new Set(memberships.map((m) => m.departmentId));
    const denials = splitOverrideRows(empOps);
    // Backing for global direct grants: key ACTIVE on an ACTIVE member dept
    // without a scoped disable there — same rule as single-department eval.
    let backedAnywhere = false;
    if (denials.globalActive.has(operationKey) && !denials.globalInactive.has(operationKey)) {
      const memberDeptList = [...memberDeptIds];
      if (memberDeptList.length > 0) {
        const backingRows = await this.prisma.departmentOperation.findMany({
          where: {
            companyId,
            operationKey,
            departmentId: { in: memberDeptList },
            status: 'ACTIVE',
            department: { status: 'ACTIVE' },
          },
          select: { departmentId: true },
        });
        backedAnywhere = backingRows.some(
          (r) => !denials.scopedInactive.has(scopedPairKey(operationKey, r.departmentId)),
        );
      }
    }
    // Site-to-project resolution for leadership coverage of site-scoped depts.
    const siteIds = depts.flatMap((d) =>
      d.scopeType === 'SITE' && d.siteId !== null ? [d.siteId] : [],
    );
    const siteProjects = new Map<string, string>();
    if (siteIds.length > 0 && leadershipProjects.length > 0) {
      const sites = await this.prisma.site.findMany({
        where: { id: { in: siteIds }, companyId },
        select: { id: true, projectId: true },
      });
      for (const s of sites) siteProjects.set(s.id, s.projectId);
    }
    const result = new Set<string>();
    const now = Date.now();
    for (const dept of depts) {
      if (!activeDeptIds.has(dept.id)) continue;
      if (!catalogue.appliesTo.includes(dept.scopeType)) continue;
      if (denials.globalInactive.has(operationKey)) continue;
      if (denials.scopedInactive.has(scopedPairKey(operationKey, dept.id))) continue;
      const coveringProjectId: string | null =
        dept.scopeType === 'PROJECT' && dept.projectId !== null
          ? dept.projectId
          : dept.scopeType === 'SITE' && dept.siteId !== null
            ? (siteProjects.get(dept.siteId) ?? null)
            : null;
      const leadershipCovers =
        coveringProjectId !== null && leadershipProjects.includes(coveringProjectId);
      const memberGrant = memberDeptIds.has(dept.id);
      const leaderGrant =
        leadershipCovers && !catalogue.sensitive && catalogue.leadershipInheritable;
      const fuelReadGrant = hasFuelReadRole && FUEL_READ_ONLY_OPERATIONS.has(operationKey);
      const directGrant = denials.globalActive.has(operationKey) && backedAnywhere;
      // Scoped grant with use-time eligibility verification — identical
      // semantics to the single-department evaluator.
      let scopedGrant = false;
      if (
        denials.scopedActive.has(scopedPairKey(operationKey, dept.id)) &&
        !denials.globalInactive.has(operationKey)
      ) {
        const row = empOps.find(
          (x) =>
            x.operationKey === operationKey && x.departmentId === dept.id && x.status === 'ACTIVE',
        );
        if (row) {
          if (row.expiresAt != null && row.expiresAt.getTime() <= now) {
            scopedGrant = false;
          } else if (row.eligibilityBasis == null) {
            scopedGrant = true; // legacy self-backing row
          } else {
            scopedGrant = verifyBasisAtUseTime(
              row.eligibilityBasis as EligibilityBasis,
              {
                id: dept.id,
                scopeType: dept.scopeType,
                projectId: dept.projectId,
                siteId: dept.siteId,
              },
              memberships,
              coveringProjectId,
              leadershipProjects,
              row.eligibilitySourceId ?? null,
            );
          }
        }
      }
      if (memberGrant || leaderGrant || fuelReadGrant || directGrant || scopedGrant)
        result.add(dept.id);
    }
    return result;
  }

  /**
   * Enforcement primitive for shared endpoints acting on a concrete
   * department target: assert the actor's own employee record effectively
   * holds `operationKey` at this department. Denial explains the real cause —
   * disabled by an administrator's override vs never covered — so operators
   * can act on the answer.
   */
  /**
   * Category-gated variant wired into shared endpoints: no-ops unless the
   * target department is MACHINERY-category, so SAFETY and every other
   * department category are byte-for-byte unaffected by the injection.
   */
  async assertMachineryOperationAtDepartment(
    actor: ActorContext,
    companyId: string,
    departmentId: string,
    operationKey: string,
  ): Promise<void> {
    const dept = await this.prisma.department.findFirst({
      where: { id: departmentId, companyId },
      select: { category: true },
    });
    if (dept?.category !== 'MACHINERY') return;
    return this.assertOperationAtDepartment(actor, companyId, departmentId, operationKey);
  }

  async assertOperationAtDepartment(
    actor: ActorContext,
    companyId: string,
    departmentId: string,
    operationKey: string,
  ): Promise<void> {
    const emp = await this.prisma.employee.findFirst({
      where: { companyId, principalId: actor.actorId },
      select: { id: true },
    });
    if (emp === null) {
      if (
        FUEL_READ_ONLY_OPERATIONS.has(operationKey) &&
        (await this.hasActiveRoleKeys(companyId, actor.actorId, ['COMPANY_OWNER']))
      ) {
        return;
      }
      throw new ForbiddenError(
        'OPERATION_NOT_ASSIGNED',
        `operation ${operationKey} is not assigned at this department`,
      );
    }
    const ops = await this.getEffectiveOperationsAtDepartment(companyId, emp.id, departmentId);
    if (ops.includes(operationKey)) return;
    const overrides = await this.prisma.employeeOperation.findMany({
      where: {
        companyId,
        employeeId: emp.id,
        operationKey,
        status: { in: ['INACTIVE', 'REVOKED'] },
        OR: [{ departmentId: null }, { departmentId }],
      },
      select: { departmentId: true },
    });
    const disabled = overrides.length > 0;
    throw new ForbiddenError(
      'OPERATION_NOT_ASSIGNED',
      disabled
        ? `operation ${operationKey} was disabled for you at this department by an access administrator` +
            ' — only an authorized administrator can re-enable it'
        : `operation ${operationKey} is not assigned to you at this department`,
    );
  }

  /**
   * Project-leadership coverage: resolve the employee's active PD/PI
   * RoleAssignments (PROJECT scope), then collect ACTIVE operations enabled
   * on departments scoped to those projects or to sites beneath them.
   * Company-wide (Head Office) departments are structurally out of scope —
   * only projectId/siteId-scoped departments match. Only catalogue entries
   * explicitly marked leadershipInheritable (and non-sensitive) are covered;
   * approval/payment/payroll and other high-impact ops are never inherited —
   * they require department membership plus an explicit per-employee grant.
   */
  private async hasActiveRoleKeys(
    companyId: string,
    principalId: string | null | undefined,
    roleKeys: readonly string[],
  ): Promise<boolean> {
    if (!principalId) return false;
    const now = new Date();
    const row = await this.prisma.roleAssignment.findFirst({
      where: {
        companyId,
        principalId,
        revokedAt: null,
        role: { key: { in: [...roleKeys] } },
        OR: [{ effectiveFrom: null }, { effectiveFrom: { lte: now } }],
        AND: [{ OR: [{ effectiveTo: null }, { effectiveTo: { gte: now } }] }],
      },
      select: { id: true },
    });
    return row !== null;
  }

  private async hasFuelReadOnlyRoleForEmployee(
    companyId: string,
    employeeId: string,
  ): Promise<boolean> {
    const emp = await this.prisma.employee.findFirst({
      where: { id: employeeId, companyId },
      select: { principalId: true },
    });
    return this.hasActiveRoleKeys(companyId, emp?.principalId, FUEL_READ_ONLY_ROLE_KEYS);
  }

  /** Active PROJECT-scope PD/PI assignment project ids for this employee. */
  private async getLeadershipProjectIds(companyId: string, employeeId: string): Promise<string[]> {
    const emp = await this.prisma.employee.findFirst({
      where: { id: employeeId, companyId },
      select: { principalId: true },
    });
    if (emp?.principalId === null || emp?.principalId === undefined) return [];
    const now = new Date();
    const assignments = await this.prisma.roleAssignment.findMany({
      where: {
        companyId,
        principalId: emp.principalId,
        revokedAt: null,
        scopeType: 'PROJECT',
        role: { key: { in: [...PROJECT_LEADERSHIP_KEYS] } },
        OR: [{ effectiveFrom: null }, { effectiveFrom: { lte: now } }],
        AND: [{ OR: [{ effectiveTo: null }, { effectiveTo: { gte: now } }] }],
      },
      select: { projectId: true },
    });
    return [...new Set(assignments.map((a) => a.projectId).filter((p): p is string => p !== null))];
  }

  /**
   * Leadership coverage as (operationKey, departmentId) pairs — the
   * department attribution is required for scoped-override subtraction: a
   * disable at one department must not strip coverage the leader holds at
   * another, and must strip it exactly where applied.
   */
  private async getLeadershipCoveragePairs(
    companyId: string,
    employeeId: string,
  ): Promise<{ operationKey: string; departmentId: string }[]> {
    const projectIds = await this.getLeadershipProjectIds(companyId, employeeId);
    if (projectIds.length === 0) return [];
    const sites = await this.prisma.site.findMany({
      where: { companyId, projectId: { in: projectIds } },
      select: { id: true },
    });
    const siteIds = sites.map((s) => s.id);
    const deptOps = await this.prisma.departmentOperation.findMany({
      where: {
        companyId,
        status: 'ACTIVE',
        department: {
          companyId,
          status: 'ACTIVE',
          OR: [{ projectId: { in: projectIds } }, { siteId: { in: siteIds } }],
        },
        operation: { sensitive: false, leadershipInheritable: true },
      },
      select: {
        operationKey: true,
        departmentId: true,
        department: { select: { scopeType: true } },
        operation: { select: { appliesTo: true } },
      },
    });
    // Belt-and-suspenders: the op must also be valid for the department's
    // scope under catalogue metadata, in case it was enabled before the
    // appliesTo rule existed.
    return deptOps
      .filter((d) => d.operation.appliesTo.includes(d.department.scopeType))
      .map((d) => ({ operationKey: d.operationKey, departmentId: d.departmentId }));
  }

  async getLeadershipScopedOperationKeys(companyId: string, employeeId: string): Promise<string[]> {
    const pairs = await this.getLeadershipCoveragePairs(companyId, employeeId);
    return pairs.map((p) => p.operationKey);
  }

  /** Union of every role-derived coverage source (PD/PI projects + Finance roles). */
  async getRoleScopedOperationKeys(companyId: string, employeeId: string): Promise<string[]> {
    const [leadership, finance] = await Promise.all([
      this.getLeadershipScopedOperationKeys(companyId, employeeId),
      this.getFinanceScopedOperationKeys(companyId, employeeId),
    ]);
    return Array.from(new Set([...leadership, ...finance]));
  }

  /**
   * Finance-role coverage: an active COMPANY-scope FINANCE_MANAGER/FINANCE_STAFF
   * assignment automatically covers every non-sensitive catalogue op in a
   * finance domain (FINANCE_OPERATION_DOMAINS, plus PROJECT_DASHBOARD_VIEW
   * which the finance read APIs require) — no department enablement required.
   * Admin control still applies per employee: an INACTIVE/REVOKED
   * EmployeeOperation override subtracts a covered key everywhere
   * (effective ops, /auth/me, op gates), and re-activating it restores it.
   * Sensitive operations are never covered — they require an explicit
   * per-employee grant (the distinct restricted policy).
   */
  async getFinanceScopedOperationKeys(companyId: string, employeeId: string): Promise<string[]> {
    const emp = await this.prisma.employee.findFirst({
      where: { id: employeeId, companyId },
      select: { principalId: true },
    });
    if (emp?.principalId === null || emp?.principalId === undefined) return [];
    const now = new Date();
    const assignment = await this.prisma.roleAssignment.findFirst({
      where: {
        companyId,
        principalId: emp.principalId,
        revokedAt: null,
        scopeType: 'COMPANY',
        role: { key: { in: [...FINANCE_ROLE_KEYS] } },
        OR: [{ effectiveFrom: null }, { effectiveFrom: { lte: now } }],
        AND: [{ OR: [{ effectiveTo: null }, { effectiveTo: { gte: now } }] }],
      },
      select: { id: true },
    });
    if (assignment === null) return [];
    const entries = await this.prisma.operationCatalogueEntry.findMany({
      where: {
        sensitive: false,
        OR: [{ domain: { in: [...FINANCE_OPERATION_DOMAINS] } }, { key: 'PROJECT_DASHBOARD_VIEW' }],
      },
      select: { key: true },
    });
    return entries.map((e) => e.key);
  }

  /**
   * Effective-operation inspection for a project or site: which employees can
   * perform which catalogue operations inside that scope, with source
   * attribution. Keyset-paginated on (employeeId, operationKey).
   *
   * - PROJECT: departments scoped to the project or any of its sites, plus
   *   leadership coverage from active PD/PI assignments on the project.
   * - SITE: departments scoped to the site, plus leadership coverage from
   *   active PD/PI assignments on the site's parent project.
   * Only ACTIVE rows contribute — revoked grants, ended memberships, disabled
   * department ops, and inactive departments never appear. Sensitive employee
   * fields are never selected; only id/employeeCode/displayName are returned.
   */
  async listEffectiveOperationsForScope(
    actor: ActorContext,
    companyId: string,
    target: { scopeType: 'PROJECT' | 'SITE'; scopeId: string },
    options: { cursor?: string | undefined; limit?: number | undefined } = {},
  ) {
    await this.authorizer.assertPermission(
      actor.actorId,
      target.scopeType === 'PROJECT' ? 'ORG_PROJECT_READ' : 'ORG_SITE_READ',
      { companyId, scopeType: target.scopeType, scopeId: target.scopeId },
    );
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);

    // Same-company parent check + resolve the dept set for the scope.
    let projectId: string;
    let siteId: string | null = null;
    if (target.scopeType === 'PROJECT') {
      const project = await this.prisma.project.findFirst({
        where: { id: target.scopeId, companyId },
        select: { id: true },
      });
      if (!project) throw new OrgEntityNotFoundError('PROJECT');
      projectId = project.id;
    } else {
      const site = await this.prisma.site.findFirst({
        where: { id: target.scopeId, companyId },
        select: { id: true, projectId: true },
      });
      if (!site) throw new OrgEntityNotFoundError('SITE');
      projectId = site.projectId;
      siteId = site.id;
    }

    const departments = await this.prisma.department.findMany({
      where:
        target.scopeType === 'PROJECT'
          ? {
              companyId,
              status: 'ACTIVE',
              OR: [{ projectId }, { site: { is: { projectId, companyId } } }],
            }
          : { companyId, status: 'ACTIVE', siteId: siteId ?? '' },
      select: {
        id: true,
        code: true,
        name: true,
        scopeType: true,
        projectId: true,
        siteId: true,
      },
    });
    const deptById = new Map(departments.map((d) => [d.id, d]));
    const deptIds = departments.map((d) => d.id);

    const [deptOps, memberships, catalogue] = await Promise.all([
      deptIds.length === 0
        ? []
        : this.prisma.departmentOperation.findMany({
            where: { companyId, departmentId: { in: deptIds }, status: 'ACTIVE' },
            select: { departmentId: true, operationKey: true },
          }),
      deptIds.length === 0
        ? []
        : this.prisma.departmentMembership.findMany({
            where: { companyId, departmentId: { in: deptIds }, ...membershipWindow() },
            select: { employeeId: true, departmentId: true },
          }),
      this.prisma.operationCatalogueEntry.findMany({
        select: {
          key: true,
          domain: true,
          name: true,
          sensitive: true,
          appliesTo: true,
          leadershipInheritable: true,
        },
      }),
    ]);
    const opByKey = new Map(catalogue.map((c) => [c.key, c]));

    // Dept ops valid for their dept's scope only.
    const validDeptOps = deptOps.filter((d) => {
      const dept = deptById.get(d.departmentId);
      const op = opByKey.get(d.operationKey);
      return dept !== undefined && (op?.appliesTo.includes(dept.scopeType) ?? false);
    });

    // Active PD/PI assignments on the (parent) project → leadership coverage.
    const now = new Date();
    const leadershipAssignments = await this.prisma.roleAssignment.findMany({
      where: {
        companyId,
        revokedAt: null,
        scopeType: 'PROJECT',
        projectId,
        role: { key: { in: [...PROJECT_LEADERSHIP_KEYS] } },
        OR: [{ effectiveFrom: null }, { effectiveFrom: { lte: now } }],
        AND: [{ OR: [{ effectiveTo: null }, { effectiveTo: { gte: now } }] }],
      },
      select: { id: true, principalId: true, projectId: true, role: { select: { key: true } } },
    });
    const leaderPrincipalIds = leadershipAssignments.map((a) => a.principalId);

    const allEmployeeIds = [...new Set(memberships.map((m) => m.employeeId))];
    const employees = await this.prisma.employee.findMany({
      where: {
        companyId,
        status: 'ACTIVE',
        OR: [{ id: { in: allEmployeeIds } }, { principalId: { in: leaderPrincipalIds } }],
      },
      select: { id: true, employeeCode: true, displayName: true, principalId: true },
    });
    const empById = new Map(employees.map((e) => [e.id, e]));
    const empByPrincipal = new Map<string, (typeof employees)[number]>();
    for (const e of employees) {
      if (e.principalId !== null) empByPrincipal.set(e.principalId, e);
    }

    const empOps = await this.prisma.employeeOperation.findMany({
      where: { companyId, employeeId: { in: employees.map((e) => e.id) } },
      select: { employeeId: true, operationKey: true, status: true },
    });
    const empOpStatus = new Map(empOps.map((e) => [`${e.employeeId}|${e.operationKey}`, e.status]));

    interface Row {
      employeeId: string;
      operationKey: string;
      source: 'DEPARTMENT' | 'DIRECT' | 'ROLE';
      inherited: boolean;
      departmentId: string | null;
      roleAssignmentId: string | null;
      roleKey: string | null;
    }
    const rows = new Map<string, Row>();
    const suppressed = (employeeId: string, key: string) => {
      const s = empOpStatus.get(`${employeeId}|${key}`);
      return s === 'INACTIVE' || s === 'REVOKED';
    };

    // Department coverage — a DIRECT row exists but stays dept-backed.
    for (const m of memberships) {
      if (!empById.has(m.employeeId)) continue; // inactive employee
      for (const dOp of validDeptOps) {
        if (dOp.departmentId !== m.departmentId) continue;
        if (suppressed(m.employeeId, dOp.operationKey)) continue;
        const key = `${m.employeeId}|${dOp.operationKey}`;
        const explicit = empOpStatus.get(key) === 'ACTIVE';
        const existing = rows.get(key);
        // Prefer DIRECT attribution; keep the explaining department.
        if (existing === undefined || (explicit && existing.source !== 'DIRECT')) {
          rows.set(key, {
            employeeId: m.employeeId,
            operationKey: dOp.operationKey,
            source: explicit ? 'DIRECT' : 'DEPARTMENT',
            inherited: !explicit,
            departmentId: dOp.departmentId,
            roleAssignmentId: null,
            roleKey: null,
          });
        }
      }
    }

    // Leadership coverage — inheritable ops enabled on this scope's depts.
    const leadershipKeys = new Set(
      validDeptOps
        .filter((d) => {
          const op = opByKey.get(d.operationKey);
          return op !== undefined && !op.sensitive && op.leadershipInheritable;
        })
        .map((d) => d.operationKey),
    );
    const leaderDeptByKey = new Map<string, string>();
    for (const d of validDeptOps) {
      if (leadershipKeys.has(d.operationKey) && !leaderDeptByKey.has(d.operationKey)) {
        leaderDeptByKey.set(d.operationKey, d.departmentId);
      }
    }
    for (const a of leadershipAssignments) {
      const emp = empByPrincipal.get(a.principalId);
      if (emp === undefined) continue; // no active employee row for this principal
      for (const key of leadershipKeys) {
        if (suppressed(emp.id, key)) continue;
        const rowKey = `${emp.id}|${key}`;
        if (rows.has(rowKey)) continue; // already covered by dept/direct
        rows.set(rowKey, {
          employeeId: emp.id,
          operationKey: key,
          source: 'ROLE',
          inherited: true,
          departmentId: leaderDeptByKey.get(key) ?? null,
          roleAssignmentId: a.id,
          roleKey: a.role.key,
        });
      }
    }

    const sorted = [...rows.values()].sort((a, b) =>
      `${a.employeeId}|${a.operationKey}`.localeCompare(`${b.employeeId}|${b.operationKey}`),
    );
    let start = 0;
    const cursor = options.cursor;
    if (cursor !== undefined && cursor.length > 0) {
      const idx = sorted.findIndex((r) => `${r.employeeId}|${r.operationKey}` > cursor);
      start = idx === -1 ? sorted.length : idx;
    }
    const page = sorted.slice(start, start + limit);
    const next = sorted[start + limit];
    const items = page.map((r) => {
      const emp = empById.get(r.employeeId);
      const op = opByKey.get(r.operationKey);
      const dept = r.departmentId !== null ? deptById.get(r.departmentId) : undefined;
      return {
        employeeId: r.employeeId,
        employeeCode: emp?.employeeCode ?? '',
        displayName: emp?.displayName ?? '',
        operationKey: r.operationKey,
        name: op?.name ?? r.operationKey,
        domain: op?.domain ?? 'OPERATIONS',
        sensitive: op?.sensitive ?? false,
        leadershipInheritable: op?.leadershipInheritable ?? false,
        source: r.source,
        inherited: r.inherited,
        department:
          dept === undefined
            ? null
            : {
                id: dept.id,
                code: dept.code,
                name: dept.name,
                scopeType: dept.scopeType,
              },
        roleAssignment:
          r.roleAssignmentId === null
            ? null
            : { id: r.roleAssignmentId, roleKey: r.roleKey, scopeType: 'PROJECT', projectId },
      };
    });
    return {
      items,
      nextCursor: next === undefined ? null : `${next.employeeId}|${next.operationKey}`,
    };
  }

  private async assertActiveDept(companyId: string, departmentId: string) {
    const dept = await this.prisma.department.findFirst({ where: { id: departmentId, companyId } });
    if (!dept) throw new OrgEntityNotFoundError('DEPARTMENT');
    if (dept.status !== 'ACTIVE') {
      throw new OrgValidationError('departmentId', 'department must be active');
    }
    return dept;
  }

  /**
   * Department-operation mutation gate: company-wide OPERATION_CONFIGURE
   * holders keep their existing path. Scoped holders (PI/PD) need the
   * company "operationManage" delegation switch ON plus OPERATION_CONFIGURE
   * at the department's own scope. Company/HO departments are never
   * delegated (mirrors the membership mutation rule).
   */
  private async assertDeptOpGate(
    actor: ActorContext,
    dept: { companyId: string; scopeType: string; projectId: string | null; siteId: string | null },
  ): Promise<void> {
    const companyWide =
      this.authorizer.hasPermission !== undefined &&
      (await this.authorizer.hasPermission(
        actor.actorId,
        DEPT_ENABLE,
        companyTarget(dept.companyId),
      ));
    if (companyWide) return;
    if (dept.scopeType !== 'PROJECT' && dept.scopeType !== 'SITE') {
      throw new ForbiddenError(
        'DELEGATION_NEVER',
        'company and head-office operation configuration is never delegated',
      );
    }
    const delegated =
      this.authorizer.delegationEnabled === undefined
        ? false
        : await this.authorizer.delegationEnabled(dept.companyId, 'operationManage');
    if (!delegated) {
      throw new ForbiddenError(
        'DELEGATION_DISABLED',
        'company has not enabled delegated operation management (operationManage)',
      );
    }
    await this.authorizer.assertPermission(actor.actorId, DEPT_ENABLE, deptScopeTarget(dept));
  }

  /**
   * Employee-operation read gate: company-wide EMPLOYEE_READ keeps its
   * path; scoped callers must hold EMPLOYEE_READ at the scope of at least
   * one department the employee is an active member of.
   */
  private async assertEmployeeReadGate(
    actor: ActorContext,
    companyId: string,
    depts: {
      scopeType: string;
      projectId: string | null;
      siteId: string | null;
      companyId: string;
    }[],
  ): Promise<void> {
    const companyWide =
      this.authorizer.hasPermission !== undefined &&
      (await this.authorizer.hasPermission(actor.actorId, EMP_READ, companyTarget(companyId)));
    if (companyWide) return;
    for (const dept of depts) {
      if (await this.inBoundary(actor, dept, EMP_READ)) return;
    }
    throw new AccessDeniedError();
  }

  /**
   * Employee-operation mutation gate. Returns how the caller may write:
   * - companyWide: company-wide OPERATION_EMPLOYEE_ASSIGN holders write
   *   GLOBAL rows (departmentId NULL) by default, exactly as before; they may
   *   also target a backing department explicitly.
   * - scoped holders (PI/PD): need "operationManage" ON plus OPERATION_EMPLOYEE_ASSIGN
   *   at the scope of AT LEAST ONE backing department — the ACTIVE departments
   *   where the employee holds an open membership and the op is ACTIVE-enabled
   *   and scope-valid. Writes then apply ONLY to the in-boundary backing
   *   departments (department-scoped rows); coverage the employee holds at
   *   out-of-boundary departments is structurally untouched because a scoped
   *   row can never suppress another department's inheritance. For the
   *   dominant single-backing-department case this is byte-identical to the
   *   previous all-or-nothing rule.
   */
  private async assertEmpOpGate(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    op: { key: string; appliesTo: string[]; domain?: string },
  ): Promise<{ companyWide: boolean; backingDeptIds: string[]; writableDeptIds: string[] }> {
    const memberships = await this.prisma.departmentMembership.findMany({
      where: { companyId, employeeId, ...membershipWindow() },
      select: {
        department: {
          select: {
            id: true,
            status: true,
            scopeType: true,
            projectId: true,
            siteId: true,
            companyId: true,
          },
        },
      },
    });
    const memberDepts = memberships.map((m) => m.department).filter((d) => d.status === 'ACTIVE');
    const deptOps =
      memberDepts.length === 0
        ? []
        : await this.prisma.departmentOperation.findMany({
            where: {
              companyId,
              departmentId: { in: memberDepts.map((d) => d.id) },
              operationKey: op.key,
              status: 'ACTIVE',
            },
            select: { departmentId: true },
          });
    const enabledDeptIds = new Set(deptOps.map((d) => d.departmentId));
    const backingDepts = memberDepts.filter(
      (d) => enabledDeptIds.has(d.id) && op.appliesTo.includes(d.scopeType),
    );
    // Leadership backing: PD/PI coverage reaches the employee through the
    // ACTIVE departments of their assigned projects (and child sites) — the
    // resolution layer subtracts scoped denies from exactly those
    // departments, so the write path must be able to target them too.
    // This gate governs EXPLICIT writes, not automatic inheritance: the
    // leadershipInheritable/sensitive catalogue flags control only whether an
    // operation flows to leaders automatically. Non-inheritable keys (e.g.
    // MACHINERY_REGISTRATION_ACCEPT) are precisely the ones that require an
    // explicit, audited, scoped grant — blocking that grant here would make
    // them unreachable for leadership employees altogether.
    const leadershipProjects = await this.getLeadershipProjectIds(companyId, employeeId);
    if (leadershipProjects.length > 0) {
      const coveredSites = await this.prisma.site.findMany({
        where: { companyId, projectId: { in: leadershipProjects } },
        select: { id: true },
      });
      const coveredSiteIds = coveredSites.map((s) => s.id);
      const leadershipDeptOps = await this.prisma.departmentOperation.findMany({
        where: {
          companyId,
          operationKey: op.key,
          status: 'ACTIVE',
          department: {
            companyId,
            status: 'ACTIVE',
            OR: [{ projectId: { in: leadershipProjects } }, { siteId: { in: coveredSiteIds } }],
          },
        },
        select: {
          department: {
            select: {
              id: true,
              status: true,
              scopeType: true,
              projectId: true,
              siteId: true,
              companyId: true,
            },
          },
        },
      });
      const seen = new Set(backingDepts.map((d) => d.id));
      for (const row of leadershipDeptOps) {
        const d = row.department;
        if (!seen.has(d.id) && op.appliesTo.includes(d.scopeType)) {
          backingDepts.push(d);
          seen.add(d.id);
        }
      }
    }
    // Cross-department backing — Machine Health Phase A, machinery domain
    // only. A scoped machinery grant may target an ACTIVE SITE-scoped
    // department where the operation is enabled when the employee holds an
    // active membership at another ACTIVE department of the same site — the
    // sanctioned Safety-collaborator path (CROSS_DEPT_SITE_MEMBERSHIP basis).
    // This is not the rejected broad rule: the operation must still be enabled
    // at the target, the writer's in-boundary authority is evaluated below
    // unchanged, and the basis is re-verified at every use.
    if (op.domain === 'MACHINERY') {
      const memberSiteIds = [
        ...new Set(
          memberships.flatMap((m) =>
            m.department.status === 'ACTIVE' && m.department.siteId !== null
              ? [m.department.siteId]
              : [],
          ),
        ),
      ];
      if (memberSiteIds.length > 0) {
        const crossDeptOps = await this.prisma.departmentOperation.findMany({
          where: {
            companyId,
            operationKey: op.key,
            status: 'ACTIVE',
            department: {
              companyId,
              status: 'ACTIVE',
              scopeType: 'SITE',
              siteId: { in: memberSiteIds },
            },
          },
          select: {
            department: {
              select: {
                id: true,
                status: true,
                scopeType: true,
                projectId: true,
                siteId: true,
                companyId: true,
              },
            },
          },
        });
        const crossSeen = new Set(backingDepts.map((d) => d.id));
        for (const row of crossDeptOps) {
          const d = row.department;
          if (!crossSeen.has(d.id) && op.appliesTo.includes(d.scopeType)) {
            backingDepts.push(d);
            crossSeen.add(d.id);
          }
        }
      }
    }
    const backingDeptIds = backingDepts.map((d) => d.id);

    const companyWide =
      this.authorizer.hasPermission !== undefined &&
      (await this.authorizer.hasPermission(actor.actorId, EMP_ASSIGN, companyTarget(companyId)));
    if (companyWide) {
      return { companyWide: true, backingDeptIds, writableDeptIds: backingDeptIds };
    }
    const delegated =
      this.authorizer.delegationEnabled === undefined
        ? false
        : await this.authorizer.delegationEnabled(companyId, 'operationManage');
    if (!delegated) {
      throw new ForbiddenError(
        'DELEGATION_DISABLED',
        'company has not enabled delegated operation management (operationManage)',
      );
    }
    if (backingDepts.length === 0) throw new AccessDeniedError();
    const writableDeptIds: string[] = [];
    for (const dept of backingDepts) {
      if (await this.inBoundary(actor, dept, EMP_ASSIGN)) {
        writableDeptIds.push(dept.id);
      }
    }
    if (writableDeptIds.length === 0) throw new AccessDeniedError();
    return { companyWide: false, backingDeptIds, writableDeptIds };
  }

  /**
   * Resolve which rows a mutation writes. departmentId explicitly supplied:
   * must be a backing department AND writable by this caller — never a free
   * choice. Otherwise: company-wide callers write one global row (existing
   * semantics); scoped callers write one scoped row per in-boundary backing
   * department. Returns a list of departmentId values where null = global.
   */
  private async resolveWriteTargets(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    op: { key: string; appliesTo: string[] },
    departmentId?: string,
  ): Promise<(string | null)[]> {
    const gate = await this.assertEmpOpGate(actor, companyId, employeeId, op);
    if (departmentId !== undefined) {
      if (!gate.backingDeptIds.includes(departmentId)) {
        throw new OrgValidationError(
          'departmentId',
          'department is not a backing department for this operation and employee',
        );
      }
      if (!gate.companyWide && !gate.writableDeptIds.includes(departmentId)) {
        throw new AccessDeniedError();
      }
      return [departmentId];
    }
    if (gate.companyWide) return [null];
    return gate.writableDeptIds;
  }

  /** Nobody may mutate their own operation rows through these endpoints —
   *  a disable applied by an administrator must never be self-reversible.
   *  This mirrors the self-regularization ban in attendance. */
  private async assertNotSelfMutation(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
  ): Promise<void> {
    const emp = await this.prisma.employee.findFirst({
      where: { id: employeeId, companyId },
      select: { principalId: true },
    });
    if (emp !== null && emp.principalId === actor.actorId) {
      throw new ForbiddenError(
        'SELF_OPERATION_MUTATION',
        'employees cannot change their own operation assignments',
      );
    }
  }

  /** Non-throwing boundary probe: does the actor hold `permission` at this
   *  department's own scope target (project grants cover child sites). */
  private async inBoundary(
    actor: ActorContext,
    dept: { scopeType: string; projectId: string | null; siteId: string | null; companyId: string },
    permission: string,
  ): Promise<boolean> {
    if (this.authorizer.hasPermission === undefined) {
      try {
        await this.authorizer.assertPermission(actor.actorId, permission, deptScopeTarget(dept));
        return true;
      } catch {
        return false;
      }
    }
    return this.authorizer.hasPermission(actor.actorId, permission, deptScopeTarget(dept));
  }

  /** The op must be valid for the department's scope under catalogue metadata. */
  private assertScopeApplicability(op: { appliesTo: string[] }, scopeType: string) {
    if (!op.appliesTo.includes(scopeType)) {
      throw new OrgValidationError(
        'operationKey',
        `operation is not applicable to ${scopeType}-scoped departments`,
      );
    }
  }

  /**
   * Direct-grant eligibility: the employee must hold an effective open
   * membership in an ACTIVE department that has the operation enabled and
   * ACTIVE, and the operation must be valid for that department's scope.
   * No direct-override bypass exists — leadership coverage is the separate
   * approved path for PD/PI.
   */
  private async assertDirectGrantEligible(
    companyId: string,
    employeeId: string,
    op: { key: string; appliesTo: string[] },
  ) {
    const memberships = await this.prisma.departmentMembership.findMany({
      where: { companyId, employeeId, ...membershipWindow() },
      select: { departmentId: true },
    });
    const deptIds = memberships.map((m) => m.departmentId);
    const deptOps =
      deptIds.length === 0
        ? []
        : await this.prisma.departmentOperation.findMany({
            where: {
              companyId,
              departmentId: { in: deptIds },
              operationKey: op.key,
              status: 'ACTIVE',
              department: { status: 'ACTIVE' },
            },
            select: { department: { select: { scopeType: true } } },
          });
    if (deptOps.some((d) => op.appliesTo.includes(d.department.scopeType))) return;
    // Leadership eligibility: a PD/PI leader with no memberships still holds
    // coverage through their assigned projects' departments — explicit grants
    // and re-enables must not demand a membership that the coverage model
    // never required. Mirrors the backing extension in assertEmpOpGate:
    // inheritability governs automatic effectiveness only; an explicit scoped
    // grant is the sanctioned path for non-inheritable keys.
    const leadershipProjects = await this.getLeadershipProjectIds(companyId, employeeId);
    if (leadershipProjects.length > 0) {
      const coveredSites = await this.prisma.site.findMany({
        where: { companyId, projectId: { in: leadershipProjects } },
        select: { id: true },
      });
      const count = await this.prisma.departmentOperation.count({
        where: {
          companyId,
          operationKey: op.key,
          status: 'ACTIVE',
          department: {
            companyId,
            status: 'ACTIVE',
            OR: [
              { projectId: { in: leadershipProjects } },
              { siteId: { in: coveredSites.map((s) => s.id) } },
            ],
          },
        },
      });
      if (count > 0) return;
    }
    throw new OrgValidationError(
      'operationKey',
      'operation must be enabled on an active department the employee belongs to',
    );
  }

  private async assertActiveEmployee(companyId: string, employeeId: string) {
    const emp = await this.prisma.employee.findFirst({ where: { id: employeeId, companyId } });
    if (!emp) throw new OrgEntityNotFoundError('EMPLOYEE');
    if (emp.status !== 'ACTIVE') {
      throw new OrgValidationError('employeeId', 'employee must be active');
    }
  }

  /**
   * Corrected machinery scoped-grant admission (Phase A). Requirements:
   *   - target department exists, is ACTIVE, same company;
   *   - the operation key is enabled (ACTIVE) AT THE TARGET department — not
   *     merely somewhere the employee belongs;
   *   - the employee holds a live eligibility basis there: membership at the
   *     target, leadership coverage, or active membership at another ACTIVE
   *     department of the same site (the sanctioned Safety-collaborator
   *     path — fake Machinery membership is never required).
   * The resolved basis is stamped on the row and re-verified at use time.
   * Writer scope/delegation authority is enforced separately by
   * resolveWriteTargets/assertEmpOpGate and is unchanged.
   */
  private async assertMachineryScopedGrantEligible(
    companyId: string,
    employeeId: string,
    op: { key: string },
    targetDeptId: string,
  ): Promise<EligibilityAttribution> {
    const dept = await this.prisma.department.findFirst({
      where: { id: targetDeptId, companyId },
      select: { id: true, status: true, scopeType: true, projectId: true, siteId: true },
    });
    if (dept?.status !== 'ACTIVE') {
      throw new OrgValidationError('departmentId', 'target department must exist and be active');
    }
    const enabled = await this.prisma.departmentOperation.findFirst({
      where: { companyId, departmentId: targetDeptId, operationKey: op.key, status: 'ACTIVE' },
      select: { operationKey: true },
    });
    if (!enabled) {
      throw new OrgValidationError(
        'operationKey',
        'operation must be enabled (ACTIVE) at the target department before it can be granted there',
      );
    }
    const attribution = await resolveEligibilityBasis(this.prisma, companyId, employeeId, dept);
    if (attribution === null) {
      throw new OrgValidationError(
        'operationKey',
        'employee has no eligibility basis at the target department: requires active membership there, leadership coverage of it, or active membership at another active department of the same site',
      );
    }
    return attribution;
  }
}
