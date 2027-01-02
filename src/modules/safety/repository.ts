import { Prisma, type PrismaClient } from '@prisma/client';
import { resolveSequenceCode } from '../sequence/service.js';
import type {
  CreateCapaRecord,
  CreateHazardRecord,
  EnrichedHazardEvent,
  HazardLifecycleFilter,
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
  SafetyRecordListFilter,
  SafetyRecordReposExtension,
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

function buildRecordWhere(
  companyId: string,
  filter: SafetyRecordListFilter,
): Record<string, unknown> {
  const where: Record<string, unknown> = { companyId };
  if (filter.siteId !== undefined) where.siteId = filter.siteId;
  if (filter.projectId !== undefined) where.projectId = filter.projectId;
  if (filter.recordTypeId !== undefined) where.recordTypeId = filter.recordTypeId;
  if (filter.status !== undefined) where.status = filter.status;
  if (filter.reportingDepartmentId !== undefined) {
    where.reportingDepartmentId = filter.reportingDepartmentId;
  }
  if (filter.contractorId !== undefined) where.contractorId = filter.contractorId;
  if (filter.actionAssigneeEmployeeId !== undefined) {
    where.actionAssigneeEmployeeId = filter.actionAssigneeEmployeeId;
  }
  // workDate is a @db.Date column — compare as UTC-midnight instants.
  if (filter.workDate !== undefined) {
    where.workDate = { equals: new Date(filter.workDate + 'T00:00:00.000Z') };
  } else if (filter.workDateFrom !== undefined || filter.workDateTo !== undefined) {
    const range: Record<string, Date> = {};
    if (filter.workDateFrom !== undefined)
      range.gte = new Date(filter.workDateFrom + 'T00:00:00.000Z');
    if (filter.workDateTo !== undefined) range.lte = new Date(filter.workDateTo + 'T00:00:00.000Z');
    where.workDate = range;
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

  // Audience visibility — SQL-level, composed BEFORE pagination. Restricted
  // rows never surface for non-privileged readers.
  if (filter.privilegedReader === false) {
    const vis: Record<string, unknown>[] = [{ audienceMode: 'SITE' }];
    if (filter.visibleForPrincipalId !== undefined) {
      vis.push({ submittedByPrincipalId: filter.visibleForPrincipalId });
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
        targets: { some: { employeeId: filter.visibleForEmployeeId } },
      });
      // The corrective-action owner keeps read access — the boundary clause
      // above still revokes it after a site transfer.
      vis.push({ actionAssigneeEmployeeId: filter.visibleForEmployeeId });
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

async function enrichHazardEvents(
  tx: Prisma.TransactionClient,
  companyId: string,
  rows: SafetyHazardEvent[],
  includeHazard: boolean,
): Promise<EnrichedHazardEvent[]> {
  if (rows.length === 0) return [];
  const principalIds = new Set<string>();
  const empIds = new Set<string>();
  const hazardIds = new Set<string>();
  for (const r of rows) {
    if (r.actorPrincipalId !== null) principalIds.add(r.actorPrincipalId);
    const assigneeId =
      typeof r.payload?.assigneeEmployeeId === 'string'
        ? r.payload.assigneeEmployeeId
        : typeof r.payload?.priorAssigneeEmployeeId === 'string'
          ? r.payload.priorAssigneeEmployeeId
          : null;
    if (assigneeId !== null) empIds.add(assigneeId);
    if (includeHazard) hazardIds.add(r.hazardId);
  }
  const [actorEmps, targetEmps, hazards] = await Promise.all([
    principalIds.size > 0
      ? tx.employee.findMany({
          where: { companyId, principalId: { in: [...principalIds] } },
          select: { id: true, principalId: true, employeeCode: true, displayName: true },
        })
      : Promise.resolve([]),
    empIds.size > 0
      ? tx.employee.findMany({
          where: { companyId, id: { in: [...empIds] } },
          select: { id: true, employeeCode: true, displayName: true },
        })
      : Promise.resolve([]),
    includeHazard && hazardIds.size > 0
      ? tx.safetyHazard.findMany({
          where: { companyId, id: { in: [...hazardIds] } },
          select: {
            id: true,
            code: true,
            title: true,
            status: true,
            severity: true,
            siteId: true,
            projectId: true,
          },
        })
      : Promise.resolve([]),
  ]);
  const actorMap = new Map(actorEmps.map((e) => [e.principalId!, e]));
  const empMap = new Map(targetEmps.map((e) => [e.id, e]));
  const hazardMap = new Map(hazards.map((h) => [h.id, h]));

  return rows.map((r) => {
    const actorEmp = r.actorPrincipalId !== null ? actorMap.get(r.actorPrincipalId) : undefined;
    const assigneeId =
      typeof r.payload?.assigneeEmployeeId === 'string'
        ? r.payload.assigneeEmployeeId
        : typeof r.payload?.priorAssigneeEmployeeId === 'string'
          ? r.payload.priorAssigneeEmployeeId
          : null;
    const assigneeEmp = assigneeId !== null ? empMap.get(assigneeId) : undefined;
    return {
      ...r,
      actor: {
        principalId: r.actorPrincipalId,
        employeeId: actorEmp?.id ?? null,
        employeeCode: actorEmp?.employeeCode ?? null,
        displayName: actorEmp?.displayName ?? null,
      },
      assignee: assigneeEmp
        ? {
            employeeId: assigneeEmp.id,
            employeeCode: assigneeEmp.employeeCode,
            displayName: assigneeEmp.displayName,
          }
        : null,
      ...(includeHazard ? { hazard: hazardMap.get(r.hazardId) ?? null } : {}),
    };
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

export function makeSafetyRepos(
  tx: Prisma.TransactionClient,
): SafetyRepos & SafetyRecordReposExtension {
  return {
    sites: {
      findById: (companyId, siteId) =>
        tx.site.findFirst({
          where: { id: siteId, companyId },
          select: { id: true, projectId: true },
        }),
      findTimezone: async (companyId, siteId, projectId) => {
        const [site, project] = await Promise.all([
          tx.site.findFirst({ where: { id: siteId, companyId }, select: { timezone: true } }),
          tx.project.findFirst({ where: { id: projectId, companyId }, select: { timezone: true } }),
        ]);
        if (site === null) return null;
        return site.timezone ?? project?.timezone ?? null;
      },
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
            AND: [
              { OR: [{ effectiveFrom: null }, { effectiveFrom: { lte: at } }] },
              { OR: [{ effectiveTo: null }, { effectiveTo: { gt: at } }] },
            ],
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
            AND: [
              { OR: [{ effectiveFrom: null }, { effectiveFrom: { lte: at } }] },
              { OR: [{ effectiveTo: null }, { effectiveTo: { gt: at } }] },
            ],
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
        return (await enrichHazard(tx, data.companyId, row)) ?? row;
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
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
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
        return enrichHazardEvents(tx, companyId, rows as unknown as SafetyHazardEvent[], false);
      },
      listAll: async (companyId, filter: HazardLifecycleFilter) => {
        const hazardWhere = buildScopeWhere(companyId, {
          ...(filter.siteId !== undefined ? { siteId: filter.siteId } : {}),
          ...(filter.projectId !== undefined ? { projectId: filter.projectId } : {}),
          ...(filter.allowedProjectIds !== undefined
            ? { allowedProjectIds: filter.allowedProjectIds }
            : {}),
          ...(filter.allowedSiteIds !== undefined
            ? { allowedSiteIds: filter.allowedSiteIds }
            : {}),
          ...(filter.privilegedReader !== undefined
            ? { privilegedReader: filter.privilegedReader }
            : {}),
          ...(filter.visibleForPrincipalId !== undefined
            ? { visibleForPrincipalId: filter.visibleForPrincipalId }
            : {}),
          ...(filter.visibleForEmployeeId !== undefined
            ? { visibleForEmployeeId: filter.visibleForEmployeeId }
            : {}),
          ...(filter.visibleAudienceDeptIds !== undefined
            ? { visibleAudienceDeptIds: filter.visibleAudienceDeptIds }
            : {}),
          limit: filter.limit,
        });
        const createdAtFilter: Record<string, Date> = {};
        if (filter.from !== undefined) createdAtFilter.gte = filter.from;
        if (filter.to !== undefined) createdAtFilter.lte = filter.to;
        const rows = await tx.safetyHazardEvent.findMany({
          where: {
            companyId,
            ...(filter.hazardId !== undefined ? { hazardId: filter.hazardId } : {}),
            ...(filter.eventType !== undefined ? { type: filter.eventType } : {}),
            ...(Object.keys(createdAtFilter).length > 0 ? { createdAt: createdAtFilter } : {}),
            hazard: hazardWhere,
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: filter.limit + 1,
          ...(filter.cursor !== undefined ? { cursor: { id: filter.cursor }, skip: 1 } : {}),
        });
        const page = paginate(rows as unknown as SafetyHazardEvent[], filter.limit);
        return {
          ...page,
          items: await enrichHazardEvents(tx, companyId, page.items, true),
        };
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
            // Sensitive-evidence boundary: a file that belongs to the
            // personnel surfaces (employee/contractor documents — identity,
            // medical, bank, verification categories) is NEVER attachable as
            // generic safety evidence. Record visibility is not evaluated
            // under employee-document authorization, so a link would bypass
            // that surface entirely. Evidence must be uploaded as a site/
            // project-scoped document in its own right. The failure surfaces
            // as the same uniform validation error — no category leakage.
            NOT: {
              OR: [{ employeeDocuments: { some: {} } }, { contractorDocuments: { some: {} } }],
            },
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
          orderBy: [{ occurredAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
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
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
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
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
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
    recordTypes: {
      create: (data) => tx.safetyRecordType.create({ data: data as never }),
      findById: (companyId, id) => tx.safetyRecordType.findFirst({ where: { id, companyId } }),
      list: async (companyId, filter) => {
        const rows = await tx.safetyRecordType.findMany({
          where: {
            companyId,
            ...(filter.status !== undefined ? { status: filter.status as never } : {}),
          },
          orderBy: [{ name: 'asc' }, { id: 'asc' }],
          take: filter.limit + 1,
          ...(filter.cursor !== undefined ? { cursor: { id: filter.cursor }, skip: 1 } : {}),
        });
        return paginate(rows, filter.limit);
      },
      updateIfVersion: async (companyId, id, expectedVersion, data) => {
        const res = await tx.safetyRecordType.updateMany({
          where: { id, companyId, version: expectedVersion },
          data: { ...data, version: { increment: 1 } },
        });
        if (res.count === 0) return null;
        return tx.safetyRecordType.findFirst({ where: { id, companyId } });
      },
    },
    recordTypeVersions: {
      create: (data) =>
        tx.safetyRecordTypeVersion.create({
          data: { ...data, descriptor: data.descriptor as never },
        }),
      findPinned: (companyId, recordTypeId, revision) =>
        tx.safetyRecordTypeVersion.findFirst({ where: { companyId, recordTypeId, revision } }),
    },
    records: {
      create: async (data) => {
        // Race-safe idempotency: INSERT ... ON CONFLICT DO NOTHING (via
        // createMany+skipDuplicates) — never a unique-violation error, which
        // in PostgreSQL would abort the whole surrounding transaction and
        // take the events/audit/outbox writes down with it. Exactly one
        // concurrent creator wins; the loser reads back the winner's row
        // with created=false inside its own still-valid transaction.
        const res = await tx.safetyRecord.createMany({
          data: {
            ...data,
            // @db.Date column — Prisma rejects the bare yyyy-mm-dd string;
            // normalize to the UTC-midnight instant exactly like the filters.
            workDate: new Date(data.workDate + 'T00:00:00.000Z'),
            values: (data.values ?? undefined) as never,
          },
          skipDuplicates: true,
        });
        const row = await tx.safetyRecord.findFirst({
          where: { companyId: data.companyId, idempotencyKey: data.idempotencyKey },
        });
        if (row === null) {
          throw new Error('safety record insert/readback inconsistency');
        }
        return { row, created: res.count > 0 };
      },
      findById: (companyId, id) => tx.safetyRecord.findFirst({ where: { id, companyId } }),
      list: async (companyId, filter) => {
        const rows = await tx.safetyRecord.findMany({
          where: buildRecordWhere(companyId, filter),
          orderBy: [{ workDate: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
          take: filter.limit + 1,
          ...(filter.cursor !== undefined ? { cursor: { id: filter.cursor }, skip: 1 } : {}),
        });
        return paginate(rows, filter.limit);
      },
      updateIfVersion: async (companyId, id, expectedVersion, data) => {
        const res = await tx.safetyRecord.updateMany({
          where: { id, companyId, version: expectedVersion },
          data: { ...data, version: { increment: 1 } },
        });
        if (res.count === 0) return null;
        return tx.safetyRecord.findFirst({ where: { id, companyId } });
      },
      transitionIfVersion: async (companyId, id, expectedVersion, from, data) => {
        const res = await tx.safetyRecord.updateMany({
          where: { id, companyId, version: expectedVersion, status: { in: [...from] as never[] } },
          data: { ...data, version: { increment: 1 } },
        });
        if (res.count === 0) return null;
        return tx.safetyRecord.findFirst({ where: { id, companyId } });
      },
      calendarData: async (companyId, filter) => {
        const limit = Math.min(Math.max(filter.limit, 1), 100);
        const searchTrimmed = filter.search?.trim();
        const site = await tx.site.findFirst({
          where: { id: filter.siteId, companyId },
          select: { timezone: true },
        });
        const emps = await tx.employee.findMany({
          where: {
            companyId,
            status: 'ACTIVE',
            ...(filter.employeeId !== undefined ? { id: filter.employeeId } : {}),
            memberships: {
              some: {
                companyId,
                endedAt: null,
                department: { companyId, siteId: filter.siteId, status: 'ACTIVE' },
              },
            },
            labourEngagements: { none: { companyId } },
            ...(searchTrimmed
              ? {
                  OR: [
                    { displayName: { contains: searchTrimmed, mode: 'insensitive' as const } },
                    { employeeCode: { contains: searchTrimmed, mode: 'insensitive' as const } },
                  ],
                }
              : {}),
          },
          select: {
            id: true,
            principalId: true,
            employeeCode: true,
            displayName: true,
            designation: true,
            joiningDate: true,
          },
          orderBy: [{ displayName: 'asc' }, { id: 'asc' }],
          take: limit + 1,
          ...(filter.cursor !== undefined ? { cursor: { id: filter.cursor }, skip: 1 } : {}),
        });
        const hasMore = emps.length > limit;
        const pageEmps = hasMore ? emps.slice(0, limit) : emps;
        const nextCursor = hasMore ? (pageEmps[pageEmps.length - 1]?.id ?? null) : null;
        const empIds = pageEmps.map((e) => e.id);
        const principalIds = pageEmps
          .map((e) => e.principalId)
          .filter((pid): pid is string => pid !== null);
        const bufStart = new Date(filter.monthStart + 'T00:00:00.000Z');
        bufStart.setUTCDate(bufStart.getUTCDate() - 1);
        const bufEnd = new Date(filter.monthEnd + 'T23:59:59.999Z');
        bufEnd.setUTCDate(bufEnd.getUTCDate() + 1);
        const [records, siteDocuments] = await Promise.all([
          empIds.length === 0
            ? Promise.resolve([])
            : tx.safetyRecord.findMany({
                where: {
                  companyId,
                  siteId: filter.siteId,
                  submittedByEmployeeId: { in: empIds },
                  workDate: {
                    gte: new Date(filter.monthStart + 'T00:00:00.000Z'),
                    lte: new Date(filter.monthEnd + 'T00:00:00.000Z'),
                  },
                  ...(filter.recordTypeId !== undefined
                    ? { recordTypeId: filter.recordTypeId }
                    : {}),
                },
                select: {
                  id: true,
                  submittedByEmployeeId: true,
                  workDate: true,
                  status: true,
                  _count: { select: { documents: true } },
                },
                orderBy: [{ workDate: 'asc' }, { updatedAt: 'desc' }],
              }),
          principalIds.length === 0 || filter.recordTypeId !== undefined
            ? Promise.resolve([])
            : tx.siteDocument.findMany({
                where: {
                  companyId,
                  siteId: filter.siteId,
                  attachedByPrincipalId: { in: principalIds },
                  createdAt: { gte: bufStart, lte: bufEnd },
                },
                select: {
                  id: true,
                  attachedByPrincipalId: true,
                  createdAt: true,
                },
                orderBy: { createdAt: 'desc' },
              }),
        ]);
        return {
          timezone: site?.timezone ?? 'Asia/Kolkata',
          employees: pageEmps,
          nextCursor,
          records: records.map((r) => ({
            id: r.id,
            submittedByEmployeeId: r.submittedByEmployeeId,
            workDate: r.workDate,
            status: r.status,
            documentCount: r._count.documents,
          })),
          siteDocuments,
        };
      },
    },
    recordTargets: {
      replaceForRecord: async (companyId, recordId, employeeIds) => {
        await tx.safetyRecordTarget.deleteMany({ where: { companyId, recordId } });
        if (employeeIds.length > 0) {
          await tx.safetyRecordTarget.createMany({
            data: employeeIds.map((employeeId) => ({ companyId, recordId, employeeId })),
            skipDuplicates: true,
          });
        }
      },
      employeeIdsFor: async (companyId, recordId) => {
        const rows = await tx.safetyRecordTarget.findMany({
          where: { companyId, recordId },
          select: { employeeId: true },
        });
        return rows.map((r) => r.employeeId);
      },
      employeeIsTarget: async (companyId, employeeId, recordIds) => {
        if (recordIds.length === 0) return new Set<string>();
        const rows = await tx.safetyRecordTarget.findMany({
          where: { companyId, employeeId, recordId: { in: recordIds } },
          select: { recordId: true },
        });
        return new Set(rows.map((r) => r.recordId));
      },
    },
    recordDocuments: {
      addForRecord: async (companyId, recordId, documentIds, attachedByPrincipalId) => {
        if (documentIds.length === 0) return;
        await tx.safetyRecordDocument.createMany({
          data: documentIds.map((documentId) => ({
            companyId,
            recordId,
            documentId,
            attachedByPrincipalId,
          })),
          skipDuplicates: true,
        });
      },
      replaceForRecord: async (companyId, recordId, documentIds, attachedByPrincipalId) => {
        await tx.safetyRecordDocument.deleteMany({ where: { companyId, recordId } });
        if (documentIds.length > 0) {
          await tx.safetyRecordDocument.createMany({
            data: documentIds.map((documentId) => ({
              companyId,
              recordId,
              documentId,
              attachedByPrincipalId,
            })),
            skipDuplicates: true,
          });
        }
      },
      documentIdsFor: async (companyId, recordId) => {
        const rows = await tx.safetyRecordDocument.findMany({
          where: { companyId, recordId },
          orderBy: { attachedAt: 'asc' },
          select: { documentId: true },
        });
        return rows.map((r) => r.documentId);
      },
      contains: async (companyId, recordId, documentId) => {
        const row = await tx.safetyRecordDocument.findFirst({
          where: { companyId, recordId, documentId },
          select: { id: true },
        });
        return row !== null;
      },
    },
    recordSubmissions: {
      create: (data) =>
        tx.safetyRecordSubmission.create({
          data: {
            ...data,
            values: data.values as never,
            audienceMode: data.audienceMode as never,
          },
        }),
      listForRecord: (companyId, recordId) =>
        tx.safetyRecordSubmission.findMany({
          where: { companyId, recordId },
          orderBy: { revision: 'asc' },
        }),
      findByRevision: (companyId, recordId, revision) =>
        tx.safetyRecordSubmission.findFirst({ where: { companyId, recordId, revision } }),
      anyRevisionContainsDocument: async (companyId, recordId, documentId) => {
        const row = await tx.safetyRecordSubmission.findFirst({
          where: { companyId, recordId, documentIds: { has: documentId } },
          select: { id: true },
        });
        return row !== null;
      },
    },
    recordRequirements: {
      create: (data) =>
        tx.safetyRecordRequirement.create({
          data: {
            ...data,
            effectiveFrom: new Date(data.effectiveFrom + 'T00:00:00.000Z'),
            ...(data.effectiveTo !== undefined
              ? { effectiveTo: new Date(data.effectiveTo + 'T00:00:00.000Z') }
              : {}),
          },
        }),
      findById: (companyId, id) =>
        tx.safetyRecordRequirement.findFirst({ where: { id, companyId } }),
      listForSite: (companyId, siteId, filter) =>
        tx.safetyRecordRequirement.findMany({
          where: {
            companyId,
            siteId,
            ...(filter?.recordTypeId !== undefined ? { recordTypeId: filter.recordTypeId } : {}),
          },
          orderBy: [{ recordTypeId: 'asc' }, { effectiveFrom: 'asc' }],
        }),
      overlapping: (companyId, siteId, recordTypeId, effectiveFrom, effectiveTo) => {
        const from = new Date(effectiveFrom + 'T00:00:00.000Z');
        const to = effectiveTo !== null ? new Date(effectiveTo + 'T00:00:00.000Z') : null;
        return tx.safetyRecordRequirement.findMany({
          where: {
            companyId,
            siteId,
            recordTypeId,
            // overlap: existing.from <= newEnd(or open) AND existing.end(open or >= newStart)
            effectiveFrom: { lte: to ?? new Date('9999-12-31T00:00:00.000Z') },
            OR: [{ effectiveTo: null }, { effectiveTo: { gte: from } }],
          },
        });
      },
      covering: (companyId, siteId, date) => {
        const day = new Date(date + 'T00:00:00.000Z');
        return tx.safetyRecordRequirement.findMany({
          where: {
            companyId,
            siteId,
            effectiveFrom: { lte: day },
            OR: [{ effectiveTo: null }, { effectiveTo: { gte: day } }],
          },
          orderBy: { recordTypeId: 'asc' },
        });
      },
      closeOnce: async (companyId, id, effectiveTo) => {
        const res = await tx.safetyRecordRequirement.updateMany({
          where: { id, companyId, effectiveTo: null },
          data: { effectiveTo: new Date(effectiveTo + 'T00:00:00.000Z') },
        });
        if (res.count === 0) return null;
        return tx.safetyRecordRequirement.findFirst({ where: { id, companyId } });
      },
    },
    relatedRefs: {
      hazardIdsAtSite: async (companyId, siteId, ids) => {
        if (ids.length === 0) return new Set<string>();
        const rows = await tx.safetyHazard.findMany({
          where: { companyId, siteId, id: { in: ids } },
          select: { id: true },
        });
        return new Set(rows.map((r) => r.id));
      },
      inspectionIdsAtSite: async (companyId, siteId, ids) => {
        if (ids.length === 0) return new Set<string>();
        const rows = await tx.safetyInspection.findMany({
          where: { companyId, siteId, id: { in: ids } },
          select: { id: true },
        });
        return new Set(rows.map((r) => r.id));
      },
    },
    recordEvents: {
      create: (data) =>
        tx.safetyRecordEvent.create({
          data: { ...data, type: data.type as never, payload: data.payload as never },
        }),
      list: (companyId, recordId) =>
        tx.safetyRecordEvent.findMany({
          where: { companyId, recordId },
          orderBy: { createdAt: 'asc' },
        }),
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
  run<T>(fn: (repos: SafetyRepos & SafetyRecordReposExtension) => Promise<T>): Promise<T> {
    return this.prisma.$transaction((tx) => fn(makeSafetyRepos(tx)));
  }
}
