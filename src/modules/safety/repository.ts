import { Prisma, type PrismaClient } from '@prisma/client';
import type {
  CreateCapaRecord,
  CreateHazardRecord,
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
  return where;
}

function paginate<T extends { id: string }>(rows: T[], limit: number): SafetyPage<T> {
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  const nextCursor = hasMore ? (items[items.length - 1]?.id ?? null) : null;
  return { items, nextCursor };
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
    },
    hazards: {
      create: async (data: CreateHazardRecord): Promise<SafetyHazard> => {
        try {
          return await tx.safetyHazard.create({ data });
        } catch (err) {
          if (isUniqueViolation(err)) {
            const existing = await tx.safetyHazard.findFirst({
              where: {
                companyId: data.companyId,
                reportedByPrincipalId: data.reportedByPrincipalId,
                idempotencyKey: data.idempotencyKey,
              },
            });
            if (existing !== null) return existing;
          }
          throw err;
        }
      },
      findById: (companyId, id) => tx.safetyHazard.findFirst({ where: { id, companyId } }),
      list: async (companyId, filter) => {
        const rows = await tx.safetyHazard.findMany({
          where: buildScopeWhere(companyId, filter),
          orderBy: { id: 'asc' },
          take: filter.limit + 1,
          ...(filter.cursor !== undefined ? { cursor: { id: filter.cursor }, skip: 1 } : {}),
        });
        return paginate(rows, filter.limit);
      },
      updateIfVersion: async (companyId, id, expectedVersion, data) => {
        const res = await tx.safetyHazard.updateMany({
          where: { id, companyId, version: expectedVersion },
          data: { ...data, version: { increment: 1 } },
        });
        if (res.count === 0) return null;
        return tx.safetyHazard.findFirst({ where: { id, companyId } });
      },
    },
    incidents: {
      create: async (data: CreateIncidentRecord): Promise<SafetyIncident> => {
        try {
          return await tx.safetyIncident.create({ data });
        } catch (err) {
          if (isUniqueViolation(err)) {
            const existing = await tx.safetyIncident.findFirst({
              where: {
                companyId: data.companyId,
                reportedByPrincipalId: data.reportedByPrincipalId,
                idempotencyKey: data.idempotencyKey,
              },
            });
            if (existing !== null) return existing;
          }
          throw err;
        }
      },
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
        try {
          return await tx.safetyInspection.create({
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
          });
        } catch (err) {
          if (isUniqueViolation(err)) {
            const existing = await tx.safetyInspection.findFirst({
              where: {
                companyId: header.companyId,
                createdByPrincipalId: header.createdByPrincipalId,
                idempotencyKey: header.idempotencyKey,
              },
              include: { items: { orderBy: { lineNo: 'asc' } } },
            });
            if (existing !== null) return existing;
          }
          throw err;
        }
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
      create: async (data: CreateCapaRecord): Promise<SafetyCorrectiveAction> => {
        try {
          return await tx.safetyCorrectiveAction.create({ data });
        } catch (err) {
          if (isUniqueViolation(err)) {
            const existing = await tx.safetyCorrectiveAction.findFirst({
              where: {
                companyId: data.companyId,
                createdByPrincipalId: data.createdByPrincipalId,
                idempotencyKey: data.idempotencyKey,
              },
            });
            if (existing !== null) return existing;
          }
          throw err;
        }
      },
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
