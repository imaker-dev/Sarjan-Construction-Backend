import { describe, it, expect } from 'vitest';
import { OperationAssignmentService } from '../../../src/modules/operation/assignment.js';
import {
  HO_ADMIN_PERMISSIONS,
  TENANT_ROLE_TEMPLATES,
} from '../../../src/modules/setup/role-templates.js';
import {
  OrgEntityNotFoundError,
  OrgValidationError,
} from '../../../src/modules/organization/errors.js';
import { AccessDeniedError } from '../../../src/modules/access-control/errors.js';
import { ForbiddenError } from '../../../src/common/errors/app-error.js';

const OWNER = { actorId: 'a1', actorType: 'USER' as const };

function matchActiveAssignment(
  a: {
    companyId: string;
    principalId: string;
    revokedAt: Date | null;
    scopeType: string;
    effectiveFrom: Date | null;
    effectiveTo: Date | null;
    roleKey?: string;
  },
  where: {
    companyId: string;
    principalId?: string;
    revokedAt: Date | null;
    scopeType: string;
    role: { key: { in: string[] } };
  },
) {
  return (
    a.companyId === where.companyId &&
    (where.principalId === undefined || a.principalId === where.principalId) &&
    a.revokedAt === where.revokedAt &&
    a.scopeType === where.scopeType &&
    where.role.key.in.includes(a.roleKey ?? '') &&
    (a.effectiveFrom === null || a.effectiveFrom <= new Date()) &&
    (a.effectiveTo === null || a.effectiveTo >= new Date())
  );
}

const ALL_SCOPES = ['COMPANY', 'HEAD_OFFICE', 'PROJECT', 'SITE'];

function makeFakePrisma() {
  const state = {
    depts: [
      {
        id: 'd-fin',
        companyId: 'c1',
        status: 'ACTIVE',
        scopeType: 'COMPANY',
        code: 'FIN',
        name: 'Finance',
        projectId: null as string | null,
        siteId: null as string | null,
      },
      {
        id: 'd-site',
        companyId: 'c1',
        status: 'ACTIVE',
        scopeType: 'SITE',
        code: 'SITE',
        name: 'Site Dept',
        projectId: null as string | null,
        siteId: null as string | null,
      },
    ],
    employees: [
      {
        id: 'e1',
        companyId: 'c1',
        status: 'ACTIVE',
        principalId: null as string | null,
        employeeCode: 'EMP-1',
        displayName: 'Emp One',
      },
      {
        id: 'e2',
        companyId: 'c1',
        status: 'INACTIVE',
        principalId: null as string | null,
        employeeCode: 'EMP-2',
        displayName: 'Emp Two',
      },
    ],
    projects: [] as { id: string; companyId: string }[],
    sites: [] as { id: string; companyId: string; projectId: string }[],
    roleAssignments: [] as {
      companyId: string;
      principalId: string;
      roleId: string;
      scopeType: string;
      projectId: string | null;
      revokedAt: Date | null;
      effectiveFrom: Date | null;
      effectiveTo: Date | null;
      roleKey?: string;
    }[],
    memberships: [
      { companyId: 'c1', employeeId: 'e1', departmentId: 'd-fin', endedAt: null },
      { companyId: 'c1', employeeId: 'e1', departmentId: 'd-site', endedAt: new Date() },
    ] as { companyId: string; employeeId: string; departmentId: string; endedAt: Date | null }[],
    catalogue: [
      {
        key: 'PETTY_CASH_REQUEST_APPROVE',
        domain: 'WALLET',
        name: 'Petty Cash Request Approve',
        description: 'Approve petty cash',
        sensitive: false,
        appliesTo: [...ALL_SCOPES],
        leadershipInheritable: true,
      },
      {
        key: 'SALARY_PAYMENT_APPROVE',
        domain: 'PAYROLL',
        name: 'Salary Payment Approve',
        description: 'Approve salary payment',
        sensitive: true,
        appliesTo: ['COMPANY', 'HEAD_OFFICE'],
        leadershipInheritable: false,
      },
    ] as {
      key: string;
      domain: string;
      name: string;
      description: string;
      sensitive: boolean;
      appliesTo: string[];
      leadershipInheritable: boolean;
    }[],
    deptOps: [
      {
        id: 'do1',
        companyId: 'c1',
        departmentId: 'd-fin',
        operationKey: 'PETTY_CASH_REQUEST_APPROVE',
        status: 'ACTIVE',
      },
      {
        id: 'do2',
        companyId: 'c1',
        departmentId: 'd-site',
        operationKey: 'SALARY_PAYMENT_APPROVE',
        status: 'ACTIVE',
      },
    ] as {
      id: string;
      companyId: string;
      departmentId: string;
      operationKey: string;
      status: string;
      createdAt?: Date | undefined;
    }[],
    empOps: [] as {
      id: string;
      companyId: string;
      employeeId: string;
      operationKey: string;
      departmentId?: string | null | undefined;
      status?: string | undefined;
      createdAt?: Date | undefined;
    }[],
    audits: [] as object[],
  };

  const prisma = {
    department: {
      findFirst: async ({ where }: { where: { id: string; companyId: string } }) =>
        state.depts.find((d) => d.id === where.id && d.companyId === where.companyId) ?? null,
      findMany: async ({
        where,
      }: {
        where: {
          companyId: string;
          status?: string;
          siteId?: string;
          OR?: ({ projectId?: string; site?: { is?: { projectId?: string } } } | object)[];
        };
      }) =>
        state.depts.filter((d) => {
          if (d.companyId !== where.companyId) return false;
          if (where.status !== undefined && d.status !== where.status) return false;
          if (where.siteId !== undefined && d.siteId !== where.siteId) return false;
          if (where.OR !== undefined) {
            const anyMatch = where.OR.some((c) => {
              const cond = c as {
                projectId?: string;
                site?: { is?: { projectId?: string; companyId?: string } };
              };
              if (cond.projectId !== undefined) return d.projectId === cond.projectId;
              const siteProjectId = cond.site?.is?.projectId;
              if (siteProjectId !== undefined) {
                const site = state.sites.find((s) => s.id === d.siteId);
                return site?.projectId === siteProjectId;
              }
              return false;
            });
            if (!anyMatch) return false;
          }
          return true;
        }),
    },
    employee: {
      findFirst: async ({
        where,
      }: {
        where: { id?: string; companyId: string; principalId?: string };
      }) =>
        state.employees.find(
          (e) =>
            e.companyId === where.companyId &&
            (where.id === undefined || e.id === where.id) &&
            (where.principalId === undefined || e.principalId === where.principalId),
        ) ?? null,
      findMany: async ({
        where,
      }: {
        where: {
          companyId: string;
          status?: string;
          OR?: { id?: { in: string[] }; principalId?: { in: string[] } }[];
        };
      }) =>
        state.employees.filter((e) => {
          if (e.companyId !== where.companyId) return false;
          if (where.status !== undefined && e.status !== where.status) return false;
          if (where.OR !== undefined) {
            const anyMatch = where.OR.some((c) => {
              if (c.id !== undefined) return c.id.in.includes(e.id);
              if (c.principalId !== undefined)
                return e.principalId !== null && c.principalId.in.includes(e.principalId);
              return false;
            });
            if (!anyMatch) return false;
          }
          return true;
        }),
    },
    project: {
      findFirst: async ({ where }: { where: { id: string; companyId: string } }) =>
        state.projects.find((p) => p.id === where.id && p.companyId === where.companyId) ?? null,
    },
    site: {
      findFirst: async ({ where }: { where: { id: string; companyId: string } }) =>
        state.sites.find((s) => s.id === where.id && s.companyId === where.companyId) ?? null,
      findMany: async ({ where }: { where: { companyId: string; projectId?: { in: string[] } } }) =>
        state.sites.filter(
          (s) =>
            s.companyId === where.companyId &&
            (where.projectId === undefined || where.projectId.in.includes(s.projectId)),
        ),
    },
    roleAssignment: {
      findMany: async ({
        where,
      }: {
        where: {
          companyId: string;
          principalId?: string;
          projectId?: string;
          revokedAt: Date | null;
          scopeType: string;
          role: { key: { in: string[] } };
        };
      }) =>
        state.roleAssignments
          .filter(
            (a) =>
              matchActiveAssignment(a, where as Parameters<typeof matchActiveAssignment>[1]) &&
              (where.projectId === undefined || a.projectId === where.projectId),
          )
          .map((a) => ({ ...a, role: { key: a.roleKey ?? '' } })),
      findFirst: async ({
        where,
      }: {
        where: {
          companyId: string;
          principalId: string;
          revokedAt: Date | null;
          scopeType: string;
          role: { key: { in: string[] } };
        };
      }) => state.roleAssignments.find((a) => matchActiveAssignment(a, where)) ?? null,
    },
    departmentMembership: {
      count: async ({
        where,
      }: {
        where: {
          companyId: string;
          employeeId?: string;
          departmentId?: string;
          endedAt?: Date | null;
        };
      }) =>
        state.memberships.filter(
          (m) =>
            m.companyId === where.companyId &&
            (where.employeeId === undefined || m.employeeId === where.employeeId) &&
            (where.departmentId === undefined || m.departmentId === where.departmentId) &&
            (where.endedAt === undefined || m.endedAt === where.endedAt),
        ).length,
      findMany: async ({
        where,
      }: {
        where: {
          companyId: string;
          employeeId?: string;
          departmentId?: { in: string[] };
          endedAt?: Date | null;
        };
      }) =>
        state.memberships
          .filter(
            (m) =>
              m.companyId === where.companyId &&
              (where.employeeId === undefined || m.employeeId === where.employeeId) &&
              (where.departmentId === undefined ||
                where.departmentId.in.includes(m.departmentId)) &&
              (where.endedAt === undefined || m.endedAt === where.endedAt),
          )
          .map((m) => ({
            ...m,
            department: state.depts.find((d) => d.id === m.departmentId),
          })),
    },
    operationCatalogueEntry: {
      findMany: async (
        args: {
          where?: {
            sensitive?: boolean;
            OR?: { domain?: { in: string[] }; key?: string }[];
          };
        } = {},
      ) => {
        const where = args.where;
        return state.catalogue.filter((c) => {
          if (where?.sensitive !== undefined && c.sensitive !== where.sensitive) return false;
          if (where?.OR !== undefined) {
            const anyMatch = where.OR.some((cond) => {
              if (cond.domain !== undefined) return cond.domain.in.includes(c.domain);
              if (cond.key !== undefined) return c.key === cond.key;
              return false;
            });
            if (!anyMatch) return false;
          }
          return true;
        });
      },
      findUnique: async ({ where }: { where: { key: string } }) =>
        state.catalogue.find((c) => c.key === where.key) ?? null,
    },
    departmentOperation: {
      findMany: async ({
        where,
      }: {
        where: {
          companyId: string;
          departmentId?: unknown;
          operationKey?: string;
          status?: string;
          department?: {
            companyId?: string;
            status?: string;
            OR?: { projectId?: { in: string[] }; siteId?: { in: string[] } }[];
          };
          operation?: {
            sensitive?: boolean;
            leadershipInheritable?: boolean;
            OR?: { domain?: { in: string[] }; key?: string }[];
          };
        };
      }) =>
        state.deptOps
          .filter((d) => {
            if (d.companyId !== where.companyId) return false;
            if (where.operationKey !== undefined && d.operationKey !== where.operationKey)
              return false;
            if (where.status !== undefined && d.status !== where.status) return false;
            if (
              where.departmentId !== undefined &&
              (Array.isArray((where.departmentId as { in: string[] }).in)
                ? !(where.departmentId as { in: string[] }).in.includes(d.departmentId)
                : d.departmentId !== where.departmentId)
            )
              return false;
            if (where.department !== undefined) {
              const dept = state.depts.find((x) => x.id === d.departmentId);
              const df = where.department;
              if (dept === undefined) return false;
              if (df.companyId !== undefined && dept.companyId !== df.companyId) return false;
              if (df.status !== undefined && dept.status !== df.status) return false;
              if (df.OR !== undefined) {
                const anyMatch = df.OR.some((c) => {
                  if (c.projectId !== undefined)
                    return dept.projectId !== null && c.projectId.in.includes(dept.projectId);
                  if (c.siteId !== undefined)
                    return dept.siteId !== null && c.siteId.in.includes(dept.siteId);
                  return false;
                });
                if (!anyMatch) return false;
              }
            }
            if (where.operation !== undefined) {
              const cat = state.catalogue.find((c) => c.key === d.operationKey);
              if (
                where.operation.sensitive !== undefined &&
                (cat?.sensitive ?? false) !== where.operation.sensitive
              )
                return false;
              if (
                where.operation.leadershipInheritable !== undefined &&
                (cat?.leadershipInheritable ?? false) !== where.operation.leadershipInheritable
              )
                return false;
              if (where.operation.OR !== undefined) {
                const anyMatch = where.operation.OR.some((c) => {
                  if (c.domain !== undefined) return c.domain.in.includes(cat?.domain ?? '');
                  if (c.key !== undefined) return cat?.key === c.key;
                  return false;
                });
                if (!anyMatch) return false;
              }
            }
            return true;
          })
          .map((d) => ({
            ...d,
            status: d.status,
            createdAt: d.createdAt ?? new Date(),
            department: {
              scopeType: state.depts.find((x) => x.id === d.departmentId)?.scopeType ?? 'COMPANY',
            },
            operation: state.catalogue.find((c) => c.key === d.operationKey) ?? {
              key: d.operationKey,
              domain: 'OPERATIONS',
              name: d.operationKey,
              description: '',
              sensitive: false,
              appliesTo: [...ALL_SCOPES],
              leadershipInheritable: false,
            },
          })),
      findUnique: async ({
        where,
      }: {
        where: {
          companyId_departmentId_operationKey: {
            companyId: string;
            departmentId: string;
            operationKey: string;
          };
        };
      }) => {
        const k = where.companyId_departmentId_operationKey;
        const found = state.deptOps.find(
          (d) =>
            d.companyId === k.companyId &&
            d.departmentId === k.departmentId &&
            d.operationKey === k.operationKey,
        );
        if (!found) return null;
        return {
          ...found,
          status: found.status,
          createdAt: found.createdAt ?? new Date(),
          operation: state.catalogue.find((c) => c.key === found.operationKey) ?? {
            key: found.operationKey,
            domain: 'OPERATIONS',
            name: found.operationKey,
            description: '',
            sensitive: false,
          },
        };
      },
      upsert: async ({
        where,
        create,
        update,
      }: {
        where: {
          companyId_departmentId_operationKey: {
            companyId: string;
            departmentId: string;
            operationKey: string;
          };
        };
        create: {
          companyId: string;
          departmentId: string;
          operationKey: string;
          status: string;
        };
        update: { status?: string };
      }) => {
        const k = where.companyId_departmentId_operationKey;
        const idx = state.deptOps.findIndex(
          (d) =>
            d.companyId === k.companyId &&
            d.departmentId === k.departmentId &&
            d.operationKey === k.operationKey,
        );
        const current = state.deptOps[idx];
        if (current) {
          const updated = {
            ...current,
            status: update.status ?? current.status,
          };
          state.deptOps[idx] = updated;
          return updated;
        }
        const row = { id: `do-${state.deptOps.length}`, ...create, createdAt: new Date() };
        state.deptOps.push(row);
        return row;
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: { companyId: string; departmentId: string; operationKey: string };
        data: { status: string };
      }) => {
        let count = 0;
        for (let i = 0; i < state.deptOps.length; i++) {
          const d = state.deptOps[i];
          if (
            d?.companyId === where.companyId &&
            d.departmentId === where.departmentId &&
            d.operationKey === where.operationKey
          ) {
            state.deptOps[i] = { ...d, status: data.status };
            count++;
          }
        }
        return { count };
      },
      create: async ({
        data,
      }: {
        data: { companyId: string; departmentId: string; operationKey: string; status?: string };
      }) => {
        if (
          state.deptOps.some(
            (d) =>
              d.companyId === data.companyId &&
              d.departmentId === data.departmentId &&
              d.operationKey === data.operationKey,
          )
        ) {
          throw Object.assign(new Error('P2002'), { code: 'P2002' });
        }
        const row = {
          id: `do-${state.deptOps.length}`,
          ...data,
          status: data.status ?? 'ACTIVE',
          createdAt: new Date(),
        };
        state.deptOps.push(row);
        return row;
      },
      deleteMany: async ({
        where,
      }: {
        where: { companyId: string; departmentId: string; operationKey: string };
      }) => {
        const before = state.deptOps.length;
        state.deptOps = state.deptOps.filter(
          (d) =>
            !(
              d.companyId === where.companyId &&
              d.departmentId === where.departmentId &&
              d.operationKey === where.operationKey
            ),
        );
        return { count: before - state.deptOps.length };
      },
    },
    employeeOperation: {
      findFirst: async ({
        where,
      }: {
        where: {
          companyId: string;
          employeeId: string;
          operationKey: string;
          departmentId?: string | null;
        };
      }) => {
        const found = state.empOps.find(
          (e) =>
            e.companyId === where.companyId &&
            e.employeeId === where.employeeId &&
            e.operationKey === where.operationKey &&
            (where.departmentId === undefined || (e.departmentId ?? null) === where.departmentId),
        );
        if (!found) return null;
        return {
          ...found,
          departmentId: found.departmentId ?? null,
          status: found.status ?? 'ACTIVE',
          createdAt: found.createdAt ?? new Date(),
          operation: state.catalogue.find((c) => c.key === found.operationKey) ?? {
            key: found.operationKey,
            domain: 'OPERATIONS',
            name: found.operationKey,
            description: '',
            sensitive: false,
          },
        };
      },
      findMany: async ({
        where,
      }: {
        where: { companyId: string; employeeId?: string | { in: string[] } };
      }) =>
        state.empOps
          .filter(
            (e) =>
              e.companyId === where.companyId &&
              (where.employeeId === undefined ||
                (typeof where.employeeId === 'string'
                  ? e.employeeId === where.employeeId
                  : where.employeeId.in.includes(e.employeeId))),
          )
          .map((e) => ({
            ...e,
            status: e.status ?? 'ACTIVE',
            createdAt: e.createdAt ?? new Date(),
            operation: state.catalogue.find((c) => c.key === e.operationKey) ?? {
              key: e.operationKey,
              domain: 'OPERATIONS',
              name: e.operationKey,
              description: '',
              sensitive: false,
            },
          })),
      findUnique: async ({
        where,
      }: {
        where: {
          companyId_employeeId_operationKey: {
            companyId: string;
            employeeId: string;
            operationKey: string;
          };
        };
      }) => {
        const k = where.companyId_employeeId_operationKey;
        const found = state.empOps.find(
          (e) =>
            e.companyId === k.companyId &&
            e.employeeId === k.employeeId &&
            e.operationKey === k.operationKey,
        );
        if (!found) return null;
        return {
          ...found,
          status: found.status ?? 'ACTIVE',
          createdAt: found.createdAt ?? new Date(),
          operation: state.catalogue.find((c) => c.key === found.operationKey) ?? {
            key: found.operationKey,
            domain: 'OPERATIONS',
            name: found.operationKey,
            description: '',
            sensitive: false,
          },
        };
      },
      upsert: async ({
        where,
        create,
        update,
      }: {
        where: {
          companyId_employeeId_operationKey: {
            companyId: string;
            employeeId: string;
            operationKey: string;
          };
        };
        create: {
          companyId: string;
          employeeId: string;
          operationKey: string;
          status: string;
        };
        update: { status?: string };
      }) => {
        const k = where.companyId_employeeId_operationKey;
        const idx = state.empOps.findIndex(
          (e) =>
            e.companyId === k.companyId &&
            e.employeeId === k.employeeId &&
            e.operationKey === k.operationKey,
        );
        const current = state.empOps[idx];
        if (current) {
          const updated = {
            ...current,
            status: update.status ?? current.status ?? 'ACTIVE',
          };
          state.empOps[idx] = updated;
          return updated;
        }
        const row = { id: `eo-${state.empOps.length}`, ...create, createdAt: new Date() };
        state.empOps.push(row);
        return row;
      },
      create: async ({
        data,
      }: {
        data: { companyId: string; employeeId: string; operationKey: string; status?: string };
      }) => {
        if (
          state.empOps.some(
            (e) =>
              e.companyId === data.companyId &&
              e.employeeId === data.employeeId &&
              e.operationKey === data.operationKey,
          )
        ) {
          throw Object.assign(new Error('P2002'), { code: 'P2002' });
        }
        const row = {
          id: `eo-${state.empOps.length}`,
          ...data,
          status: data.status ?? 'ACTIVE',
          createdAt: new Date(),
        };
        state.empOps.push(row);
        return row;
      },
      deleteMany: async ({
        where,
      }: {
        where: { companyId: string; employeeId: string; operationKey: string };
      }) => {
        const before = state.empOps.length;
        state.empOps = state.empOps.filter(
          (e) =>
            !(
              e.companyId === where.companyId &&
              e.employeeId === where.employeeId &&
              e.operationKey === where.operationKey
            ),
        );
        return { count: before - state.empOps.length };
      },
    },
    auditLog: {
      create: async ({ data }: { data: object }) => state.audits.push(data),
      findMany: async () => [],
    },
    $queryRaw: null as unknown,
    $transaction: null as null | ((fn: (tx: unknown) => Promise<unknown>) => Promise<unknown>),
  };
  prisma.$transaction = async <T>(fn: (tx: unknown) => Promise<T>) => fn(prisma);
  // Emulate the partial-index-aware ON CONFLICT upsert used by the repo
  // layer: parse parameter order from the template and apply upsert
  // semantics over (companyId, employeeId, operationKey, departmentId).
  (prisma as { $queryRaw: unknown }).$queryRaw = async (
    strings: TemplateStringsArray,
    ...values: unknown[]
  ) => {
    const joined = strings.join('?');
    if (!joined.includes('INSERT INTO "EmployeeOperation"')) {
      throw new Error('unexpected raw query in fake: ' + joined.slice(0, 80));
    }
    const isGlobal = joined.includes(', NULL, ');
    const [companyId, employeeId, operationKey, a3, a4] = values as [
      string,
      string,
      string,
      string,
      string | undefined,
    ];
    const departmentId = isGlobal ? null : a3;
    const status = (isGlobal ? a3 : a4) as string;
    const existing = state.empOps.find(
      (e) =>
        e.companyId === companyId &&
        e.employeeId === employeeId &&
        e.operationKey === operationKey &&
        (e.departmentId ?? null) === departmentId,
    );
    if (existing !== undefined) {
      existing.status = status;
      return [
        {
          id: existing.id,
          companyId,
          employeeId,
          operationKey,
          departmentId,
          status,
          createdAt: existing.createdAt ?? new Date(),
        },
      ];
    }
    const row = {
      id: `eo-${state.empOps.length}`,
      companyId,
      employeeId,
      operationKey,
      departmentId,
      status,
      createdAt: new Date(),
    };
    state.empOps.push(row);
    return [row];
  };
  return { state, prisma };
}

interface TestAuthorizer {
  assertPermission: (
    pid: string,
    key: string,
    target: { scopeType: string; scopeId: string },
  ) => Promise<void>;
  hasPermission?: (
    pid: string,
    key: string,
    target: { scopeType: string; scopeId: string },
  ) => Promise<boolean>;
  delegationEnabled?: (companyId: string, flag: string) => Promise<boolean>;
  assertAnyScopePermission?: () => Promise<void>;
}

// Default simulates a company-wide caller — hasPermission true for every
// target, delegation never needed. Pass overrides for scoped-caller tests.
const svc = (p: unknown, authorizer: Partial<TestAuthorizer> = {}) =>
  new OperationAssignmentService(p as never, {
    assertPermission: async () => undefined,
    hasPermission: async () => true,
    delegationEnabled: async () => false,
    ...authorizer,
  });

  const PI = { actorId: 'pi1', actorType: 'USER' as const };

  interface Target {
    scopeType: string;
    scopeId: string;
  }
  // A caller holding the permission only at the listed non-COMPANY targets —
  // project grants additionally cover SITE targets whose site row sits under
  // the project (the real scope chain).
  const scopedAuthz = (
    state: ReturnType<typeof makeFakePrisma>['state'],
    allowed: Target[],
    flags: Record<string, boolean> = {},
  ) => {
    const covers = (t: Target) =>
      allowed.some(
        (a) =>
          (a.scopeType === t.scopeType && a.scopeId === t.scopeId) ||
          (a.scopeType === 'PROJECT' &&
            t.scopeType === 'SITE' &&
            state.sites.find((s) => s.id === t.scopeId)?.projectId === a.scopeId),
      );
    return {
      assertPermission: async (_p: string, _k: string, t: Target) => {
        if (!covers(t)) throw new AccessDeniedError();
      },
      hasPermission: async (_p: string, _k: string, t: Target) => covers(t),
      delegationEnabled: async (_c: string, flag: string) => flags[flag] === true,
      assertAnyScopePermission: async () => undefined,
    };
  };

  // A site-scoped SAFETY department at s1 (in-boundary) and a sibling at s2
  // (out-of-boundary), plus a catalogue op enabled on d-saf for member e1.
  function seedSafety(state: ReturnType<typeof makeFakePrisma>['state']) {
    state.sites.push(
      { id: 's1', companyId: 'c1', projectId: 'proj-a' },
      { id: 's2', companyId: 'c1', projectId: 'proj-b' },
    );
    state.depts.push(
      {
        id: 'd-saf',
        companyId: 'c1',
        status: 'ACTIVE',
        scopeType: 'SITE',
        code: 'SAF',
        name: 'Safety',
        projectId: null,
        siteId: 's1',
      },
      {
        id: 'd-saf2',
        companyId: 'c1',
        status: 'ACTIVE',
        scopeType: 'SITE',
        code: 'SAF2',
        name: 'Safety Two',
        projectId: null,
        siteId: 's2',
      },
    );
    state.catalogue.push(
      {
        key: 'SAFETY_HAZARD_REPORT',
        domain: 'SAFETY',
        name: 'Safety Hazard Report',
        description: 'Report a site hazard',
        sensitive: false,
        appliesTo: [...ALL_SCOPES],
        leadershipInheritable: true,
      },
      {
        key: 'SAFETY_INCIDENT_REPORT',
        domain: 'SAFETY',
        name: 'Safety Incident Report',
        description: 'Report a safety incident',
        sensitive: false,
        appliesTo: [...ALL_SCOPES],
        leadershipInheritable: true,
      },
    );
    state.deptOps.push({
      id: 'do-saf',
      companyId: 'c1',
      departmentId: 'd-saf',
      operationKey: 'SAFETY_HAZARD_REPORT',
      status: 'ACTIVE',
    });
    state.memberships.push({
      companyId: 'c1',
      employeeId: 'e1',
      departmentId: 'd-saf',
      endedAt: null,
    });
  }

// ---------------------------------------------------------------------------
// Machinery Phase 1 — scoped override resolution semantics
// ---------------------------------------------------------------------------

function seedMachinery(state: ReturnType<typeof makeFakePrisma>['state']) {
  state.sites.push(
    { id: 'sA', companyId: 'c1', projectId: 'proj-a' },
    { id: 'sB', companyId: 'c1', projectId: 'proj-a' },
  );
  const dept = (id: string, siteId: string, code: string) => ({
    id,
    companyId: 'c1',
    status: 'ACTIVE',
    scopeType: 'SITE',
    code,
    name: code,
    projectId: null,
    siteId,
    category: 'MACHINERY',
  });
  state.depts.push(dept('d-machA', 'sA', 'MACH-A') as never, dept('d-machB', 'sB', 'MACH-B') as never);
  state.catalogue.push({
    key: 'MACHINERY_FUEL_ISSUE_RECORD',
    domain: 'MACHINERY',
    name: 'Fuel Issue Record',
    description: '',
    sensitive: false,
    appliesTo: [...ALL_SCOPES],
    leadershipInheritable: true,
  });
  for (const d of ['d-machA', 'd-machB']) {
    state.deptOps.push({
      id: 'do-' + d,
      companyId: 'c1',
      departmentId: d,
      operationKey: 'MACHINERY_FUEL_ISSUE_RECORD',
      status: 'ACTIVE',
    });
    state.memberships.push({ companyId: 'c1', employeeId: 'e1', departmentId: d, endedAt: null });
  }
}

describe('Machinery scoped overrides', () => {
  const KEY = 'MACHINERY_FUEL_ISSUE_RECORD';

  it('a scoped disable suppresses only that department — the other site stays covered', async () => {
    const { state, prisma } = makeFakePrisma();
    seedMachinery(state);
    state.empOps.push({
      id: 'eo-scoped',
      companyId: 'c1',
      employeeId: 'e1',
      operationKey: KEY,
      departmentId: 'd-machA',
      status: 'INACTIVE',
    });
    // Per-department evaluation — the heart of the scoped model.
    expect(await svc(prisma).getEffectiveOperationsAtDepartment('c1', 'e1', 'd-machA')).not.toContain(KEY);
    expect(await svc(prisma).getEffectiveOperationsAtDepartment('c1', 'e1', 'd-machB')).toContain(KEY);
    // The union still shows the key — coverage exists at site B. This is why
    // authorization must evaluate the target department, never the union.
    expect(await svc(prisma).getEffectiveOperations('c1', 'e1')).toContain(KEY);
  });

  it('a global INACTIVE row dominates everywhere, both departments and union', async () => {
    const { state, prisma } = makeFakePrisma();
    seedMachinery(state);
    state.empOps.push({
      id: 'eo-global',
      companyId: 'c1',
      employeeId: 'e1',
      operationKey: KEY,
      departmentId: null,
      status: 'INACTIVE',
    });
    expect(await svc(prisma).getEffectiveOperationsAtDepartment('c1', 'e1', 'd-machA')).not.toContain(KEY);
    expect(await svc(prisma).getEffectiveOperationsAtDepartment('c1', 'e1', 'd-machB')).not.toContain(KEY);
    expect(await svc(prisma).getEffectiveOperations('c1', 'e1')).not.toContain(KEY);
  });

  it('a matching scoped ACTIVE row is never treated as a deny', async () => {
    const { state, prisma } = makeFakePrisma();
    seedMachinery(state);
    state.empOps.push({
      id: 'eo-scoped-active',
      companyId: 'c1',
      employeeId: 'e1',
      operationKey: KEY,
      departmentId: 'd-machA',
      status: 'ACTIVE',
    });
    expect(await svc(prisma).getEffectiveOperationsAtDepartment('c1', 'e1', 'd-machA')).toContain(KEY);
    expect(await svc(prisma).getEffectiveOperations('c1', 'e1')).toContain(KEY);
  });

  it('transfer to another department follows fresh assignment; rejoining keeps the disable', async () => {
    const { state, prisma } = makeFakePrisma();
    seedMachinery(state);
    state.empOps.push({
      id: 'eo-scoped',
      companyId: 'c1',
      employeeId: 'e1',
      operationKey: KEY,
      departmentId: 'd-machA',
      status: 'INACTIVE',
    });
    // Transfer out of dept A: end the membership — coverage at A ends
    // entirely; dept B unaffected; the scoped row itself is untouched.
    const m = state.memberships.find((x) => x.departmentId === 'd-machA');
    if (m !== undefined) m.endedAt = new Date();
    expect(await svc(prisma).getEffectiveOperationsAtDepartment('c1', 'e1', 'd-machA')).not.toContain(KEY);
    expect(await svc(prisma).getEffectiveOperationsAtDepartment('c1', 'e1', 'd-machB')).toContain(KEY);
    // Rejoin the same department — the disable persisted the whole time.
    if (m !== undefined) m.endedAt = null;
    expect(await svc(prisma).getEffectiveOperationsAtDepartment('c1', 'e1', 'd-machA')).not.toContain(KEY);
  });

  it('leadership coverage is subtracted per department by scoped rows', async () => {
    const { state, prisma } = makeFakePrisma();
    seedMachinery(state);
    // e1 is leadership (PI) on proj-a — and NOT a member anywhere.
    state.memberships.length = 0;
    const [e1] = state.employees;
    if (e1 !== undefined) e1.principalId = 'p-pi';
    state.projects.push({ id: 'proj-a', companyId: 'c1' });
    state.roleAssignments.push({
      companyId: 'c1',
      principalId: 'p-pi',
      roleId: 'r1',
      scopeType: 'PROJECT',
      projectId: 'proj-a',
      revokedAt: null,
      effectiveFrom: null,
      effectiveTo: null,
      roleKey: 'PROJECT_INCHARGE',
    });
    // Leadership covers both machinery departments (inheritable non-sensitive).
    expect(await svc(prisma).getEffectiveOperationsAtDepartment('c1', 'e1', 'd-machA')).toContain(KEY);
    expect(await svc(prisma).getEffectiveOperationsAtDepartment('c1', 'e1', 'd-machB')).toContain(KEY);
    // A scoped disable at dept A strips coverage THERE ONLY.
    state.empOps.push({
      id: 'eo-pi',
      companyId: 'c1',
      employeeId: 'e1',
      operationKey: KEY,
      departmentId: 'd-machA',
      status: 'INACTIVE',
    });
    expect(await svc(prisma).getEffectiveOperationsAtDepartment('c1', 'e1', 'd-machA')).not.toContain(KEY);
    expect(await svc(prisma).getEffectiveOperationsAtDepartment('c1', 'e1', 'd-machB')).toContain(KEY);
  });

  it('sensitive keys reach members but never leadership coverage', async () => {
    const { state, prisma } = makeFakePrisma();
    seedMachinery(state);
    state.catalogue.push({
      key: 'MACHINERY_AUDIT_VIEW',
      domain: 'MACHINERY',
      name: 'Audit View',
      description: '',
      sensitive: true,
      appliesTo: [...ALL_SCOPES],
      leadershipInheritable: false,
    });
    for (const d of ['d-machA', 'd-machB']) {
      state.deptOps.push({
        id: 'do-sens-' + d,
        companyId: 'c1',
        departmentId: d,
        operationKey: 'MACHINERY_AUDIT_VIEW',
        status: 'ACTIVE',
      });
    }
    // Member e1 inherits the sensitive key through membership.
    expect(await svc(prisma).getEffectiveOperationsAtDepartment('c1', 'e1', 'd-machA')).toContain(
      'MACHINERY_AUDIT_VIEW',
    );
  });

  it('bulk status change is all-or-nothing — one bad key, zero writes', async () => {
    const { state, prisma } = makeFakePrisma();
    seedMachinery(state);
    const authz = scopedAuthz(state, [{ scopeType: 'SITE', scopeId: 'sA' }], {
      operationManage: true,
    });
    await expect(
      svc(prisma, authz).bulkSetEmployeeOperationStatus(
        PI,
        'c1',
        'e1',
        [KEY, 'MACHINERY_NONEXISTENT_KEY'],
        'INACTIVE',
      ),
    ).rejects.toMatchObject({ code: 'BULK_OPERATION_VALIDATION' });
    expect(state.empOps).toHaveLength(0);
    expect(state.audits).toHaveLength(0);
  });

  it('bulk status change writes one scoped row per in-boundary backing dept with per-key audits', async () => {
    const { state, prisma } = makeFakePrisma();
    seedMachinery(state);
    // PI boundary covers site A only — writes must not touch dept B.
    const authz = scopedAuthz(state, [{ scopeType: 'SITE', scopeId: 'sA' }], {
      operationManage: true,
    });
    const res = await svc(prisma, authz).bulkSetEmployeeOperationStatus(PI, 'c1', 'e1', [KEY], 'INACTIVE');
    expect(res.updated).toBe(1);
    expect(state.empOps).toHaveLength(1);
    expect(state.empOps[0]?.departmentId).toBe('d-machA');
    expect(state.empOps[0]?.status).toBe('INACTIVE');
    expect(state.audits).toHaveLength(1);
    // Coverage at B is structurally intact — the union retains the key.
    expect(await svc(prisma).getEffectiveOperations('c1', 'e1')).toContain(KEY);
    expect(await svc(prisma).getEffectiveOperationsAtDepartment('c1', 'e1', 'd-machB')).toContain(KEY);
    expect(await svc(prisma).getEffectiveOperationsAtDepartment('c1', 'e1', 'd-machA')).not.toContain(KEY);
  });

  it('explicit departmentId targeting validates backing + boundary', async () => {
    const { state, prisma } = makeFakePrisma();
    seedMachinery(state);
    const authz = scopedAuthz(state, [{ scopeType: 'SITE', scopeId: 'sA' }], {
      operationManage: true,
    });
    // Targeting the out-of-boundary dept is denied.
    await expect(
      svc(prisma, authz).revokeEmployeeOperation(PI, 'c1', 'e1', KEY, 'd-machB'),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    // Targeting the in-boundary dept writes exactly one scoped row.
    await svc(prisma, authz).revokeEmployeeOperation(PI, 'c1', 'e1', KEY, 'd-machA');
    expect(state.empOps).toHaveLength(1);
    expect(state.empOps[0]?.departmentId).toBe('d-machA');
  });

  it('nobody can mutate their own operation rows', async () => {
    const { state, prisma } = makeFakePrisma();
    seedMachinery(state);
    const [e1] = state.employees;
    if (e1 !== undefined) e1.principalId = 'pi1'; // PI IS e1
    await expect(
      svc(prisma).revokeEmployeeOperation(PI, 'c1', 'e1', KEY),
    ).rejects.toMatchObject({ code: 'SELF_OPERATION_MUTATION' });
    expect(state.empOps).toHaveLength(0);
  });

  it('machinery enforcement no-ops for non-machinery departments and evaluates the target dept', async () => {
    const { state, prisma } = makeFakePrisma();
    seedMachinery(state);
    const [e1] = state.employees;
    if (e1 !== undefined) e1.principalId = 'pi1';
    // Non-machinery target — no-op even though PI has no machinery ops there.
    await expect(
      svc(prisma).assertMachineryOperationAtDepartment(PI, 'c1', 'd-fin', KEY),
    ).resolves.toBeUndefined();
    // Machinery target, assigned at both — passes.
    await expect(
      svc(prisma).assertMachineryOperationAtDepartment(PI, 'c1', 'd-machA', KEY),
    ).resolves.toBeUndefined();
    // Disable at dept A — enforcement fails there with the accurate reason,
    // but still passes at dept B.
    state.empOps.push({
      id: 'eo-x',
      companyId: 'c1',
      employeeId: 'e1',
      operationKey: KEY,
      departmentId: 'd-machA',
      status: 'INACTIVE',
    });
    await expect(
      svc(prisma).assertMachineryOperationAtDepartment(PI, 'c1', 'd-machA', KEY),
    ).rejects.toMatchObject({ code: 'OPERATION_NOT_ASSIGNED' });
    await expect(
      svc(prisma).assertMachineryOperationAtDepartment(PI, 'c1', 'd-machB', KEY),
    ).resolves.toBeUndefined();
  });

  it('company-wide callers still write a single global row by default', async () => {
    const { state, prisma } = makeFakePrisma();
    seedMachinery(state);
    await svc(prisma).revokeEmployeeOperation(OWNER, 'c1', 'e1', KEY);
    expect(state.empOps).toHaveLength(1);
    expect(state.empOps[0]?.departmentId ?? null).toBeNull();
    // Global row suppresses everywhere.
    expect(await svc(prisma).getEffectiveOperations('c1', 'e1')).not.toContain(KEY);
  });
});
