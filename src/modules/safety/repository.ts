import { Prisma, type PrismaClient } from '@prisma/client';
import { resolveSequenceCode } from '../sequence/service.js';
import type {
  CreateCapaRecord,
  CreateHazardRecord,
  SafetyHazardEvent,
  CreateIncidentRecord,
  CreateInspectionRecord,
  SafetyCorrectiveAction,
  SafetyHazard,
  SafetyIncident,
  SafetyInspection,
  SafetyInspectionItemResult,
  SafetyInspectionWithItems,
  SafetyListFilter,
  SafetyPage,
  SafetyRepos,
  SafetyUnitOfWork,
} from './types.js';

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

async function withIdempotentSavepoint<T>(
  tx: Prisma.TransactionClient,
  findExisting: () => Promise<T | null>,
  createFn: () => Promise<T>,
): Promise<T> {
  const existing = await findExisting();
  if (existing !== null) return existing;
  await tx.$executeRawUnsafe('SAVEPOINT safety_idem');
  try {
    const created = await createFn();
    await tx.$executeRawUnsafe('RELEASE SAVEPOINT safety_idem');
    return created;
  } catch (err) {
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT safety_idem');
    if (isUniqueViolation(err)) {
      const raceExisting = await findExisting();
      if (raceExisting !== null) return raceExisting;
    }
    throw err;
  }
}

function buildScopeWhere(companyId: string, filter: SafetyListFilter): Record<string, unknown> {
  const where: Record<string, unknown> = { companyId };
  if (filter.siteId !== undefined) where.siteId = filter.siteId;
  if (filter.projectId !== undefined) where.projectId = filter.projectId;
  if (filter.status !== undefined) where.status = filter.status;
  if (filter.severity !== undefined) where.severity = filter.severity;
  if (filter.type !== undefined) where.type = filter.type;
  if (filter.assignedToEmployeeId !== undefined) {
    where.assignedToEmployeeId = filter.assignedToEmployeeId;
  }

  const orClauses: Record<string, unknown>[] = [];
  if (filter.allowedProjectIds !== undefined) {
    orClauses.push({ projectId: { in: [...filter.allowedProjectIds] } });
  }
  if (filter.allowedSiteIds !== undefined) {
    orClauses.push({ siteId: { in: [...filter.allowedSiteIds] } });
  }
  if (orClauses.length > 0) {
    where.OR = orClauses;
  }

  if (filter.audienceMode !== undefined) where.audienceMode = filter.audienceMode;

  // Audience visibility (hazards only — other entities never set these).
  // Restricted rows must never surface through list results for
  // non-privileged readers.
  if (filter.privilegedReader === false) {
    const vis: Record<string, unknown>[] = [{ audienceMode: 'SITE' }];
    if (filter.visibleForPrincipalId !== undefined) {
      vis.push({ reportedByPrincipalId: filter.visibleForPrincipalId });
    }
    if ((filter.visibleAudienceDeptIds?.length ?? 0) > 0) {
      vis.push({
        audienceMode: 'DEPARTMENT',
        audienceDepartmentId: { in: [...(filter.visibleAudienceDeptIds ?? [])] },
      });
    }
    if (filter.visibleForEmployeeId !== null && filter.visibleForEmployeeId !== undefined) {
      vis.push({
        audienceMode: 'EMPLOYEES',
        audienceTargets: { some: { employeeId: filter.visibleForEmployeeId } },
      });
      // The active assignee always sees the hazard they are responsible for —
      // the boundary clause above still revokes access after a site transfer.
      vis.push({ assignedToEmployeeId: filter.visibleForEmployeeId });
    }
    where.AND = [...((where.AND as unknown[] | undefined) ?? []), { OR: vis }];
  }
  return where;
}

function paginate<T extends { id: string }>(rows: T[], limit: number): SafetyPage<T> {
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  const nextCursor = hasMore ? (items[items.length - 1]?.id ?? null) : null;
  return { items, nextCursor };
}

async function enrichHazards(
  tx: Prisma.TransactionClient,
  companyId: string,
  rows: SafetyHazard[],
): Promise<SafetyHazard[]> {
  if (rows.length === 0) return rows;
  const hazardIds = rows.map((r) => r.id);
  const targets = await tx.safetyHazardAudienceTarget.findMany({
    where: { companyId, hazardId: { in: hazardIds } },
    select: { hazardId: true, employeeId: true },
  });
  const targetIdsByHazard = new Map<string, string[]>();
  const employeeIds = new Set<string>();
  const siteIds = new Set<string>();
  const projectIds = new Set<string>();
  const deptIds = new Set<string>();

  for (const t of targets) {
    const list = targetIdsByHazard.get(t.hazardId) ?? [];
    list.push(t.employeeId);
    targetIdsByHazard.set(t.hazardId, list);
    employeeIds.add(t.employeeId);
  }
  for (const r of rows) {
    siteIds.add(r.siteId);
    projectIds.add(r.projectId);
    if (r.reportedByEmployeeId !== null) employeeIds.add(r.reportedByEmployeeId);
    if (r.assignedToEmployeeId !== null) employeeIds.add(r.assignedToEmployeeId);
    if (r.reportingDepartmentId !== null) deptIds.add(r.reportingDepartmentId);
    if (r.audienceDepartmentId !== null) deptIds.add(r.audienceDepartmentId);
  }

  const [sites, projects, employees, depts] = await Promise.all([
    siteIds.size > 0
      ? tx.site.findMany({
          where: { companyId, id: { in: [...siteIds] } },
          select: { id: true, code: true, name: true },
        })
      : Promise.resolve([]),
    projectIds.size > 0
      ? tx.project.findMany({
          where: { companyId, id: { in: [...projectIds] } },
          select: { id: true, code: true, name: true },
        })
      : Promise.resolve([]),
    employeeIds.size > 0
      ? tx.employee.findMany({
          where: { companyId, id: { in: [...employeeIds] } },
          select: { id: true, employeeCode: true, displayName: true },
        })
      : Promise.resolve([]),
    deptIds.size > 0
      ? tx.department.findMany({
          where: { companyId, id: { in: [...deptIds] } },
          select: { id: true, code: true, name: true },
        })
      : Promise.resolve([]),
  ]);

  const siteMap = new Map(sites.map((s) => [s.id, s]));
  const projectMap = new Map(projects.map((p) => [p.id, p]));
  const empMap = new Map(employees.map((e) => [e.id, e]));
  const deptMap = new Map(depts.map((d) => [d.id, d]));

  return rows.map((r) => {
    const audienceEmployeeIds = targetIdsByHazard.get(r.id) ?? [];
    const audienceEmployees = audienceEmployeeIds
      .map((eid) => empMap.get(eid))
      .filter((e): e is NonNullable<typeof e> => e !== undefined);
    return {
      ...r,
      audienceEmployeeIds,
      audienceEmployees,
      site: siteMap.get(r.siteId) ?? null,
      project: projectMap.get(r.projectId) ?? null,
      reportedByEmployee:
        r.reportedByEmployeeId !== null ? (empMap.get(r.reportedByEmployeeId) ?? null) : null,
      assignedToEmployee:
        r.assignedToEmployeeId !== null ? (empMap.get(r.assignedToEmployeeId) ?? null) : null,
      reportingDepartment:
        r.reportingDepartmentId !== null ? (deptMap.get(r.reportingDepartmentId) ?? null) : null,
      audienceDepartment:
        r.audienceDepartmentId !== null ? (deptMap.get(r.audienceDepartmentId) ?? null) : null,
    } as unknown as SafetyHazard;
  });
}

async function enrichHazard(
  tx: Prisma.TransactionClient,
  companyId: string,
  row: SafetyHazard | null,
): Promise<SafetyHazard | null> {
  if (row === null) return null;
  const [enriched] = await enrichHazards(tx, companyId, [row]);
  return enriched ?? row;
}

export function makeSafetyRepos(tx: Prisma.TransactionClient): SafetyRepos {
  return {
    sites: {
      findById: (companyId, siteId) =>
        tx.site.findFirst({
          where: { id: siteId, companyId },
          select: { id: true, projectId: true },
        }),
    },
    employees: {
      findByPrincipal: (companyId, principalId) =>
        tx.employee.findFirst({
          where: { companyId, principalId, status: 'ACTIVE' },
          select: { id: true },
        }),
      existsActive: async (companyId, employeeId) => {
        const row = await tx.employee.findFirst({
          where: { id: employeeId, companyId, status: 'ACTIVE' },
          select: { id: true },
        });
        return row !== null;
      },
      listActiveScopeIds: async (companyId, employeeId) => {
        const now = new Date();
        const departments = await tx.department.findMany({
          where: {
            companyId,
            status: 'ACTIVE',
            memberships: {
              some: {
                companyId,
                employeeId,
                endedAt: null,
                OR: [{ suspendUntil: null }, { suspendUntil: { lte: now } }],
              },
            },
          },
          select: { projectId: true, siteId: true },
        });
        const projectIds = new Set<string>();
        const siteIds = new Set<string>();
        for (const d of departments) {
          if (d.projectId !== null) projectIds.add(d.projectId);
          if (d.siteId !== null) siteIds.add(d.siteId);
        }
        return { projectIds: [...projectIds], siteIds: [...siteIds] };
      },
      filterSiteBoundIds: async (companyId, siteId, employeeIds) => {
        const bound = new Set<string>();
        if (employeeIds.length === 0) return bound;
        const at = new Date();
        const active = await tx.employee.findMany({
          where: { companyId, id: { in: employeeIds }, status: 'ACTIVE' },
          select: { id: true },
        });
        const activeIds = active.map((e) => e.id);
        if (activeIds.length === 0) return bound;
        const [members, engaged] = await Promise.all([
          tx.departmentMembership.findMany({
            where: {
              companyId,
              employeeId: { in: activeIds },
              endedAt: null,
              OR: [{ suspendUntil: null }, { suspendUntil: { lte: at } }],
              department: { companyId, status: 'ACTIVE', siteId },
            },
            select: { employeeId: true },
          }),
          tx.labourEngagement.findMany({
            where: { companyId, siteId, employeeId: { in: activeIds }, status: 'ACTIVE' },
            select: { employeeId: true },
          }),
        ]);
        for (const r of members) bound.add(r.employeeId);
        for (const r of engaged) bound.add(r.employeeId);
        return bound;
      },
      listBoundPrincipalIds: async (companyId, siteId, projectId) => {
        const at = new Date();
        const [members, engaged] = await Promise.all([
          tx.departmentMembership.findMany({
            where: {
              companyId,
              endedAt: null,
              OR: [{ suspendUntil: null }, { suspendUntil: { lte: at } }],
              department: {
                companyId,
                status: 'ACTIVE',
                OR: [{ siteId }, { projectId }],
              },
              employee: {
                is: { companyId, status: 'ACTIVE', principalId: { not: null } },
              },
            },
            select: { employee: { select: { principalId: true } } },
          }),
          tx.labourEngagement.findMany({
            where: {
              companyId,
              siteId,
              status: 'ACTIVE',
              employee: {
                is: { companyId, status: 'ACTIVE', principalId: { not: null } },
              },
            },
            select: { employee: { select: { principalId: true } } },
          }),
        ]);
        const bound = new Set<string>();
        for (const r of [...members, ...engaged]) {
          if (r.employee.principalId !== null) bound.add(r.employee.principalId);
        }
        return [...bound];
      },
      listMemberPrincipalIds: async (companyId, departmentId) => {
        const at = new Date();
        const rows = await tx.departmentMembership.findMany({
          where: {
            companyId,
            departmentId,
            endedAt: null,
            OR: [{ suspendUntil: null }, { suspendUntil: { lte: at } }],
            employee: {
              is: { companyId, status: 'ACTIVE', principalId: { not: null } },
            },
          },
          select: { employee: { select: { principalId: true } } },
        });
        const ids = new Set<string>();
        for (const r of rows) {
          if (r.employee.principalId !== null) ids.add(r.employee.principalId);
        }
        return [...ids];
      },
      principalIdsFor: async (companyId, employeeIds) => {
        const map = new Map<string, string>();
        if (employeeIds.length === 0) return map;
        const rows = await tx.employee.findMany({
          where: {
            companyId,
            id: { in: employeeIds },
            status: 'ACTIVE',
            principalId: { not: null },
          },
          select: { id: true, principalId: true },
        });
        for (const r of rows) {
          if (r.principalId !== null) map.set(r.id, r.principalId);
        }
        return map;
      },
    },
    access: {
      hasRoleAssignment: async (companyId, principalId, roleKeys, at) => {
        const row = await tx.roleAssignment.findFirst({
          where: {
            companyId,
            principalId,
            revokedAt: null,
            effectiveFrom: { lte: at },
            OR: [{ effectiveTo: null }, { effectiveTo: { gt: at } }],
            role: { key: { in: [...roleKeys] } },
          },
          select: { id: true },
        });
        return row !== null;
      },
      listAssignedProjectIds: async (companyId, principalId, roleKeys, at) => {
        const rows = await tx.roleAssignment.findMany({
          where: {
            companyId,
            principalId,
            scopeType: 'PROJECT',
            projectId: { not: null },
            revokedAt: null,
            effectiveFrom: { lte: at },
            OR: [{ effectiveTo: null }, { effectiveTo: { gt: at } }],
            role: { key: { in: [...roleKeys] } },
          },
          select: { projectId: true },
        });
        return rows.map((r) => r.projectId).filter((id): id is string => id !== null);
      },
      listScopePrincipalIds: async (companyId, roleKeys, scope) => {
        if (roleKeys.length === 0) return [];
        const scopeOr: Prisma.RoleAssignmentWhereInput[] = [];
        if (scope.siteId !== undefined) {
          scopeOr.push({ scopeType: 'SITE', siteId: scope.siteId });
        }
        if (scope.projectId !== undefined) {
          scopeOr.push({ scopeType: 'PROJECT', projectId: scope.projectId });
        }
        if (scope.companyWide === true) {
          scopeOr.push({ scopeType: 'COMPANY' });
        }
        if (scopeOr.length === 0) return [];
        const now = new Date();
        const rows = await tx.roleAssignment.findMany({
          where: {
            companyId,
            revokedAt: null,
            role: { is: { key: { in: [...roleKeys] } } },
            principal: { is: { status: 'ACTIVE' } },
            AND: [
              { OR: [{ effectiveFrom: null }, { effectiveFrom: { lte: now } }] },
              { OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }] },
              { OR: scopeOr },
            ],
          },
          select: { principalId: true },
        });
        return [...new Set(rows.map((r) => r.principalId))];
      },
    },
    hazards: {
      create: async (data: CreateHazardRecord): Promise<SafetyHazard> => {
        const row = await withIdempotentSavepoint(
          tx,
          () =>
            tx.safetyHazard.findFirst({
              where: {
                companyId: data.companyId,
                reportedByPrincipalId: data.reportedByPrincipalId,
                idempotencyKey: data.idempotencyKey,
              },
            }),
          async () => {
            const { code } = await resolveSequenceCode(
              tx,
              data.companyId,
              'SAFETY_HAZARD',
              undefined,
            );
            return tx.safetyHazard.create({ data: { ...data, code } });
          },
        );
        return (await enrichHazard(tx, data.companyId, row)) as SafetyHazard;
      },
      findByIdempotencyKey: async (companyId, reportedByPrincipalId, idempotencyKey) =>
        enrichHazard(
          tx,
          companyId,
          await tx.safetyHazard.findFirst({
            where: { companyId, reportedByPrincipalId, idempotencyKey },
          }),
        ),
      findById: async (companyId, id) =>
        enrichHazard(tx, companyId, await tx.safetyHazard.findFirst({ where: { id, companyId } })),
      list: async (companyId, filter) => {
        const rows = await tx.safetyHazard.findMany({
          where: buildScopeWhere(companyId, filter),
          orderBy: { id: 'asc' },
          take: filter.limit + 1,
          ...(filter.cursor !== undefined ? { cursor: { id: filter.cursor }, skip: 1 } : {}),
        });
        const page = paginate(rows, filter.limit);
        return {
          ...page,
          items: await enrichHazards(tx, companyId, page.items),
        };
      },
      updateIfVersion: async (companyId, id, expectedVersion, data) => {
        const res = await tx.safetyHazard.updateMany({
          where: { id, companyId, version: expectedVersion },
          data: { ...data, version: { increment: 1 } },
        });
        if (res.count === 0) return null;
        return enrichHazard(
          tx,
          companyId,
          await tx.safetyHazard.findFirst({ where: { id, companyId } }),
        );
      },
      transitionIfVersion: async (companyId, id, expectedVersion, from, data, extraWhere) => {
        const res = await tx.safetyHazard.updateMany({
          where: {
            id,
            companyId,
            version: expectedVersion,
            status: { in: [...from] },
            ...(extraWhere ?? {}),
          },
          data: { ...data, version: { increment: 1 } },
        });
        if (res.count === 0) return null;
        return enrichHazard(
          tx,
          companyId,
          await tx.safetyHazard.findFirst({ where: { id, companyId } }),
        );
      },
    },
    hazardTargets: {
      replaceForHazard: async (companyId, hazardId, employeeIds) => {
        await tx.safetyHazardAudienceTarget.deleteMany({ where: { companyId, hazardId } });
        if (employeeIds.length > 0) {
          await tx.safetyHazardAudienceTarget.createMany({
            data: employeeIds.map((employeeId) => ({ companyId, hazardId, employeeId })),
            skipDuplicates: true,
          });
        }
      },
      employeeIdsFor: async (companyId, hazardId) => {
        const rows = await tx.safetyHazardAudienceTarget.findMany({
          where: { companyId, hazardId },
          select: { employeeId: true },
        });
        return rows.map((r) => r.employeeId);
      },
      employeeIsTarget: async (companyId, employeeId, hazardIds) => {
        if (hazardIds.length === 0) return new Set<string>();
        const rows = await tx.safetyHazardAudienceTarget.findMany({
          where: { companyId, employeeId, hazardId: { in: hazardIds } },
          select: { hazardId: true },
        });
        return new Set(rows.map((r) => r.hazardId));
      },
    },
    hazardEvents: {
      create: async (data) =>
        (await tx.safetyHazardEvent.create({
          data: { ...data, payload: data.payload as Prisma.InputJsonValue },
        })) as unknown as SafetyHazardEvent,
      list: async (companyId, hazardId) => {
        const rows = await tx.safetyHazardEvent.findMany({
          where: { companyId, hazardId },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          take: 500,
        });
        return rows as unknown as SafetyHazardEvent[];
      },
    },
    departments: {
      findById: (companyId, id) =>
        tx.department.findFirst({
          where: { id, companyId },
          select: { id: true, status: true, siteId: true, projectId: true },
        }),
      listMemberDepartmentIds: async (companyId, employeeId) => {
        const at = new Date();
        const rows = await tx.departmentMembership.findMany({
          where: {
            companyId,
            employeeId,
            endedAt: null,
            OR: [{ suspendUntil: null }, { suspendUntil: { lte: at } }],
            department: { companyId, status: 'ACTIVE' },
          },
          select: { departmentId: true },
        });
        return rows.map((r) => r.departmentId);
      },
    },
    documents: {
      filterUsable: async (companyId, siteId, projectId, ids) => {
        if (ids.length === 0) return new Set<string>();
        const rows = await tx.document.findMany({
          where: {
            companyId,
            id: { in: ids },
            status: 'AVAILABLE',
            OR: [{ siteId }, { siteId: null, projectId }, { scopeType: 'COMPANY' }],
          },
          select: { id: true },
        });
        return new Set(rows.map((r) => r.id));
      },
    },
    contractors: {
      filterActive: async (companyId, ids) => {
        if (ids.length === 0) return new Set<string>();
        const rows = await tx.contractor.findMany({
          where: { companyId, id: { in: ids }, status: 'ACTIVE' },
          select: { id: true },
        });
        return new Set(rows.map((r) => r.id));
      },
    },
    labour: {
      filterEngagedAt: async (companyId, siteId, employeeIds) => {
        if (employeeIds.length === 0) return new Set<string>();
        const rows = await tx.labourEngagement.findMany({
          where: {
            companyId,
            siteId,
            employeeId: { in: employeeIds },
            status: 'ACTIVE',
          },
          select: { employeeId: true },
        });
        return new Set(rows.map((r) => r.employeeId));
      },
    },
    incidents: {
      create: (data: CreateIncidentRecord): Promise<SafetyIncident> =>
        withIdempotentSavepoint(
          tx,
          () =>
            tx.safetyIncident.findFirst({
              where: {
                companyId: data.companyId,
                reportedByPrincipalId: data.reportedByPrincipalId,
                idempotencyKey: data.idempotencyKey,
              },
            }),
          async () => {
            const { code } = await resolveSequenceCode(
              tx,
              data.companyId,
              'SAFETY_INCIDENT',
              undefined,
            );
            return tx.safetyIncident.create({ data: { ...data, code } });
          },
        ),
      findById: (companyId, id) => tx.safetyIncident.findFirst({ where: { id, companyId } }),
      list: async (companyId, filter) => {
        const rows = await tx.safetyIncident.findMany({
          where: buildScopeWhere(companyId, filter),
          orderBy: { id: 'asc' },
          take: filter.limit + 1,
          ...(filter.cursor !== undefined ? { cursor: { id: filter.cursor }, skip: 1 } : {}),
        });
        return paginate(rows, filter.limit);
      },
      updateIfVersion: async (companyId, id, expectedVersion, data) => {
        const res = await tx.safetyIncident.updateMany({
          where: { id, companyId, version: expectedVersion },
          data: {
            ...data,
            version: { increment: 1 },
          },
        });
        if (res.count === 0) return null;
        return tx.safetyIncident.findFirst({ where: { id, companyId } });
      },
    },
    inspections: {
      create: async (data: CreateInspectionRecord): Promise<SafetyInspectionWithItems> => {
        const { items, ...header } = data;
        return withIdempotentSavepoint(
          tx,
          () =>
            tx.safetyInspection.findFirst({
              where: {
                companyId: header.companyId,
                createdByPrincipalId: header.createdByPrincipalId,
                idempotencyKey: header.idempotencyKey,
              },
              include: { items: { orderBy: { lineNo: 'asc' } } },
            }),
          () =>
            tx.safetyInspection.create({
              data: {
                ...header,
                items: {
                  create: items.map((item) => ({
                    companyId: header.companyId,
                    lineNo: item.lineNo,
                    title: item.title,
                    ...(item.category !== undefined ? { category: item.category } : {}),
                  })),
                },
              },
              include: { items: { orderBy: { lineNo: 'asc' } } },
            }),
        );
      },
      findById: (companyId, id) =>
        tx.safetyInspection.findFirst({
          where: { id, companyId },
          include: { items: { orderBy: { lineNo: 'asc' } } },
        }),
      list: async (companyId, filter): Promise<SafetyPage<SafetyInspection>> => {
        const rows = await tx.safetyInspection.findMany({
          where: buildScopeWhere(companyId, filter),
          orderBy: { id: 'asc' },
          take: filter.limit + 1,
          ...(filter.cursor !== undefined ? { cursor: { id: filter.cursor }, skip: 1 } : {}),
        });
        return paginate(rows, filter.limit);
      },
      replaceItemsAndUpdate: async (
        companyId,
        id,
        expectedVersion,
        items: {
          lineNo: number;
          result: SafetyInspectionItemResult;
          remarks?: string | null;
          documentId?: string | null;
        }[],
        data,
      ) => {
        const res = await tx.safetyInspection.updateMany({
          where: { id, companyId, version: expectedVersion },
          data: {
            ...data,
            version: { increment: 1 },
          },
        });
        if (res.count === 0) return null;
        for (const item of items) {
          await tx.safetyInspectionItem.updateMany({
            where: { companyId, inspectionId: id, lineNo: item.lineNo },
            data: {
              result: item.result,
              ...(item.remarks !== undefined ? { remarks: item.remarks } : {}),
              ...(item.documentId !== undefined ? { documentId: item.documentId } : {}),
            },
          });
        }
        return tx.safetyInspection.findFirst({
          where: { id, companyId },
          include: { items: { orderBy: { lineNo: 'asc' } } },
        });
      },
      updateIfVersion: async (companyId, id, expectedVersion, data) => {
        const res = await tx.safetyInspection.updateMany({
          where: { id, companyId, version: expectedVersion },
          data: {
            ...data,
            version: { increment: 1 },
          },
        });
        if (res.count === 0) return null;
        return tx.safetyInspection.findFirst({
          where: { id, companyId },
          include: { items: { orderBy: { lineNo: 'asc' } } },
        });
      },
    },
    capas: {
      create: (data: CreateCapaRecord): Promise<SafetyCorrectiveAction> =>
        withIdempotentSavepoint(
          tx,
          () =>
            tx.safetyCorrectiveAction.findFirst({
              where: {
                companyId: data.companyId,
                createdByPrincipalId: data.createdByPrincipalId,
                idempotencyKey: data.idempotencyKey,
              },
            }),
          () => tx.safetyCorrectiveAction.create({ data }),
        ),
      findById: (companyId, id) =>
        tx.safetyCorrectiveAction.findFirst({ where: { id, companyId } }),
      list: async (companyId, filter) => {
        const rows = await tx.safetyCorrectiveAction.findMany({
          where: buildScopeWhere(companyId, filter),
          orderBy: { id: 'asc' },
          take: filter.limit + 1,
          ...(filter.cursor !== undefined ? { cursor: { id: filter.cursor }, skip: 1 } : {}),
        });
        return paginate(rows, filter.limit);
      },
      updateIfVersion: async (companyId, id, expectedVersion, data) => {
        const res = await tx.safetyCorrectiveAction.updateMany({
          where: { id, companyId, version: expectedVersion },
          data: {
            ...data,
            version: { increment: 1 },
          },
        });
        if (res.count === 0) return null;
        return tx.safetyCorrectiveAction.findFirst({ where: { id, companyId } });
      },
    },
    outbox: {
      record: async (input) => {
        await tx.outboxEvent.createMany({
          data: [
            {
              companyId: input.companyId,
              eventType: input.eventType,
              aggregateType: input.aggregateType,
              aggregateId: input.aggregateId,
              eventKey: input.eventKey,
              payload: {
                recipientPrincipalIds: input.recipientPrincipalIds,
                summary: input.summary,
                ...(input.titles !== undefined ? { titles: input.titles } : {}),
                ...(input.emails !== undefined ? { emails: input.emails } : {}),
              },
            },
          ],
          skipDuplicates: true,
        });
      },
    },
    audit: {
      record: (entry) =>
        tx.auditLog.create({ data: entry as unknown as Prisma.AuditLogCreateInput }),
    },
  };
}

export class PrismaSafetyUnitOfWork implements SafetyUnitOfWork {
  constructor(private readonly prisma: PrismaClient) {}
  run<T>(fn: (repos: SafetyRepos) => Promise<T>): Promise<T> {
    return this.prisma.$transaction((tx) => fn(makeSafetyRepos(tx)));
  }
}
