import { Prisma, type PrismaClient } from '@prisma/client';
import { resolveSequenceCode } from '../sequence/service.js';
import type {
  LabourEngagement,
  LabourListFilter,
  LabourPage,
  LabourRepos,
  LabourUnitOfWork,
} from './types.js';
import { LabourDuplicateEngagementError } from './errors.js';

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

function paginate<T extends { id: string }>(
  rows: T[],
  limit: number,
  total?: number,
): LabourPage<T> {
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  const nextCursor = hasMore ? (items[items.length - 1]?.id ?? null) : null;
  return { items, nextCursor, ...(total !== undefined ? { total } : {}) };
}

function buildEngagementWhere(
  companyId: string,
  filter: LabourListFilter,
): Prisma.LabourEngagementWhereInput {
  const where: Prisma.LabourEngagementWhereInput = { companyId };
  if (filter.siteId !== undefined) where.siteId = filter.siteId;
  if (filter.projectId !== undefined) where.projectId = filter.projectId;
  if (filter.departmentId !== undefined) where.departmentId = filter.departmentId;
  if (filter.status !== undefined) where.status = filter.status;
  if (filter.source !== undefined) where.source = filter.source;
  if (filter.skillCategory !== undefined) where.skillCategory = filter.skillCategory;
  if (filter.tradeCategory !== undefined && filter.tradeCategory.trim().length > 0) {
    where.tradeCategory = { equals: filter.tradeCategory.trim(), mode: 'insensitive' };
  }
  const contractorIds = [
    ...(filter.contractorIds ?? []),
    ...(filter.contractorId !== undefined ? [filter.contractorId] : []),
  ];
  if (contractorIds.length === 1) {
    where.contractorId = contractorIds[0]!;
  } else if (contractorIds.length > 1) {
    where.contractorId = { in: [...new Set(contractorIds)] };
  }
  if (filter.q !== undefined && filter.q.trim().length > 0) {
    const q = filter.q.trim();
    where.employee = {
      OR: [
        { displayName: { contains: q, mode: 'insensitive' } },
        { employeeCode: { contains: q, mode: 'insensitive' } },
        { contactPhone: { contains: q, mode: 'insensitive' } },
      ],
    };
  }

  const orClauses: Prisma.LabourEngagementWhereInput[] = [];
  if (filter.allowedProjectIds !== undefined && filter.allowedProjectIds.length > 0) {
    orClauses.push({ projectId: { in: [...filter.allowedProjectIds] } });
  }
  if (filter.allowedSiteIds !== undefined && filter.allowedSiteIds.length > 0) {
    orClauses.push({ siteId: { in: [...filter.allowedSiteIds] } });
  }
  if (orClauses.length > 0) where.OR = orClauses;
  return where;
}

export function makeLabourRepos(tx: Prisma.TransactionClient): LabourRepos {
  return {
    projects: {
      findById: (companyId, projectId) =>
        tx.project.findFirst({ where: { id: projectId, companyId }, select: { id: true } }),
    },
    sites: {
      findById: (companyId, siteId) =>
        tx.site.findFirst({
          where: { id: siteId, companyId },
          select: { id: true, projectId: true, code: true, name: true, status: true },
        }),
      findByIds: async (companyId, siteIds) => {
        const result = new Map<
          string,
          { id: string; code: string; name: string; timezone?: string | null }
        >();
        if (siteIds.length === 0) return result;
        const rows = await tx.site.findMany({
          where: { companyId, id: { in: [...siteIds] } },
          select: { id: true, code: true, name: true, timezone: true },
        });
        for (const r of rows) result.set(r.id, r);
        return result;
      },
    },
    departments: {
      findById: (companyId, departmentId) =>
        tx.department.findFirst({
          where: { id: departmentId, companyId },
          select: {
            id: true,
            scopeType: true,
            siteId: true,
            category: true,
            status: true,
            name: true,
          },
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
      findById: (companyId, employeeId) =>
        tx.employee.findFirst({
          where: { id: employeeId, companyId },
          select: {
            id: true,
            employeeCode: true,
            displayName: true,
            status: true,
            tradeCategory: true,
            designation: true,
            joiningDate: true,
            contactPhone: true,
            contactEmail: true,
            emergencyContactName: true,
            emergencyContactPhone: true,
            version: true,
          },
        }),
      create: (data) =>
        tx.employee.create({
          data: data as Prisma.EmployeeCreateInput,
          select: { id: true, employeeCode: true },
        }),
      updateIfVersion: async (companyId, employeeId, expectedVersion, data) => {
        const res = await tx.employee.updateMany({
          where: { id: employeeId, companyId, version: expectedVersion },
          data: { ...data, version: { increment: 1 } },
        });
        return res.count === 1;
      },
      searchLookup: async (companyId, probe, limit) => {
        const or: Prisma.EmployeeWhereInput[] = [];
        if (probe.contactPhone !== undefined && probe.contactPhone.length > 0) {
          or.push({ contactPhone: probe.contactPhone });
        }
        if (probe.displayName !== undefined && probe.displayName.trim().length > 0) {
          or.push({ displayName: { equals: probe.displayName.trim(), mode: 'insensitive' } });
        }
        if (or.length === 0) return [];
        return tx.employee.findMany({
          where: { companyId, OR: or },
          select: {
            id: true,
            employeeCode: true,
            displayName: true,
            contactPhone: true,
            status: true,
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: limit,
        });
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
          select: { scopeType: true, projectId: true, siteId: true },
        });
        const projectIds = new Set<string>();
        const siteIds = new Set<string>();
        let companyWide = false;
        for (const d of departments) {
          if (d.scopeType === 'COMPANY') companyWide = true;
          if (d.projectId !== null) projectIds.add(d.projectId);
          if (d.siteId !== null) siteIds.add(d.siteId);
        }
        return { projectIds: [...projectIds], siteIds: [...siteIds], companyWide };
      },
      listActiveScopeIdsForEmployees: async (companyId, employeeIds) => {
        const result = new Map<string, { projectIds: string[]; siteIds: string[] }>();
        if (employeeIds.length === 0) return result;
        const now = new Date();
        const rows = await tx.departmentMembership.findMany({
          where: {
            companyId,
            employeeId: { in: [...employeeIds] },
            endedAt: null,
            OR: [{ suspendUntil: null }, { suspendUntil: { lte: now } }],
            department: { companyId, status: 'ACTIVE' },
          },
          select: {
            employeeId: true,
            department: { select: { projectId: true, siteId: true } },
          },
        });
        for (const row of rows) {
          let entry = result.get(row.employeeId);
          if (entry === undefined) {
            entry = { projectIds: [], siteIds: [] };
            result.set(row.employeeId, entry);
          }
          const { projectId, siteId } = row.department;
          if (projectId !== null && !entry.projectIds.includes(projectId)) {
            entry.projectIds.push(projectId);
          }
          if (siteId !== null && !entry.siteIds.includes(siteId)) {
            entry.siteIds.push(siteId);
          }
        }
        return result;
      },
      findPhotoDocumentId: async (companyId, employeeId) => {
        const doc = await tx.employeeDocument.findFirst({
          where: { companyId, employeeId, documentType: 'PHOTO' },
          orderBy: { createdAt: 'desc' },
          select: { documentId: true },
        });
        return doc?.documentId ?? null;
      },
      findPhotoDocumentIds: async (companyId, employeeIds) => {
        const result = new Map<string, string>();
        if (employeeIds.length === 0) return result;
        const rows = await tx.employeeDocument.findMany({
          where: { companyId, employeeId: { in: [...employeeIds] }, documentType: 'PHOTO' },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          distinct: ['employeeId'],
          select: { employeeId: true, documentId: true },
        });
        for (const row of rows) {
          result.set(row.employeeId, row.documentId);
        }
        return result;
      },
      findSummaryByIds: async (companyId, employeeIds) => {
        const result = new Map<
          string,
          {
            id: string;
            employeeCode: string;
            displayName: string;
            status: string;
            tradeCategory: string | null;
            designation: string | null;
            contactPhone: string | null;
            emergencyContactName: string | null;
            emergencyContactPhone: string | null;
          }
        >();
        if (employeeIds.length === 0) return result;
        const rows = await tx.employee.findMany({
          where: { companyId, id: { in: [...employeeIds] } },
          select: {
            id: true,
            employeeCode: true,
            displayName: true,
            status: true,
            tradeCategory: true,
            designation: true,
            contactPhone: true,
            emergencyContactName: true,
            emergencyContactPhone: true,
          },
        });
        for (const r of rows) result.set(r.id, r);
        return result;
      },
      findDocumentTypesByEmployeeIds: async (companyId, employeeIds) => {
        const result = new Map<string, Set<string>>();
        if (employeeIds.length === 0) return result;
        const rows = await tx.employeeDocument.findMany({
          where: { companyId, employeeId: { in: [...employeeIds] } },
          select: { employeeId: true, documentType: true },
        });
        for (const row of rows) {
          let set = result.get(row.employeeId);
          if (set === undefined) {
            set = new Set<string>();
            result.set(row.employeeId, set);
          }
          set.add(row.documentType);
        }
        return result;
      },
      attachPhotoDocument: (companyId, employeeId, documentId, title) =>
        tx.employeeDocument.create({
          data: {
            companyId,
            employeeId,
            documentId,
            documentType: 'PHOTO',
            title,
          },
          select: { id: true },
        }),
      attachDocument: (companyId, employeeId, data) =>
        tx.employeeDocument.create({
          data: {
            companyId,
            employeeId,
            documentId: data.documentId,
            documentType: data.documentType as never,
            title: data.title,
            ...(data.documentNumber !== undefined ? { documentNumber: data.documentNumber } : {}),
            ...(data.expiryDate !== undefined ? { expiryDate: data.expiryDate } : {}),
          },
          select: {
            id: true,
            documentId: true,
            documentType: true,
            title: true,
            documentNumber: true,
            expiryDate: true,
            verificationStatus: true,
            rejectionReason: true,
            version: true,
            createdAt: true,
          },
        }),
      listDocuments: (companyId, employeeId) =>
        tx.employeeDocument.findMany({
          where: { companyId, employeeId },
          orderBy: { createdAt: 'desc' },
          take: 100,
          select: {
            id: true,
            documentId: true,
            documentType: true,
            title: true,
            documentNumber: true,
            expiryDate: true,
            verificationStatus: true,
            rejectionReason: true,
            version: true,
            createdAt: true,
          },
        }),
      findDocumentById: (companyId, employeeId, docRowId) =>
        tx.employeeDocument.findFirst({
          where: {
            companyId,
            employeeId,
            OR: [{ id: docRowId }, { documentId: docRowId }],
          },
          select: {
            id: true,
            documentId: true,
            documentType: true,
            title: true,
            documentNumber: true,
            expiryDate: true,
            verificationStatus: true,
            rejectionReason: true,
            version: true,
            createdAt: true,
          },
        }),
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
      listAssignedSiteIds: async (companyId, principalId, at) => {
        const rows = await tx.roleAssignment.findMany({
          where: {
            companyId,
            principalId,
            scopeType: 'SITE',
            siteId: { not: null },
            revokedAt: null,
            AND: [
              { OR: [{ effectiveFrom: null }, { effectiveFrom: { lte: at } }] },
              { OR: [{ effectiveTo: null }, { effectiveTo: { gt: at } }] },
            ],
          },
          select: { siteId: true },
        });
        return rows.map((r) => r.siteId).filter((id): id is string => id !== null);
      },
      findSiteEngineerPrincipalIds: async (companyId, siteIds, at) => {
        if (siteIds.length === 0) return [];
        const [roleRows, deptRows] = await Promise.all([
          tx.roleAssignment.findMany({
            where: {
              companyId,
              scopeType: 'SITE',
              siteId: { in: [...siteIds] },
              revokedAt: null,
              AND: [
                { OR: [{ effectiveFrom: null }, { effectiveFrom: { lte: at } }] },
                { OR: [{ effectiveTo: null }, { effectiveTo: { gt: at } }] },
              ],
              role: { key: 'SITE_ENGINEER' },
            },
            select: { principalId: true },
          }),
          tx.departmentMembership.findMany({
            where: {
              companyId,
              endedAt: null,
              OR: [{ suspendUntil: null }, { suspendUntil: { lte: at } }],
              department: {
                companyId,
                status: 'ACTIVE',
                category: { in: ['SITE_ENGINEERING', 'SAFETY'] },
                siteId: { in: [...siteIds] },
              },
              employee: { principalId: { not: null }, status: 'ACTIVE' },
            },
            select: { employee: { select: { principalId: true } } },
          }),
        ]);
        const ids = new Set<string>();
        for (const r of roleRows) ids.add(r.principalId);
        for (const d of deptRows) {
          if (d.employee.principalId) ids.add(d.employee.principalId);
        }
        return [...ids];
      },
      findSitePiEmployeeId: async (companyId, projectId, siteId, at) => {
        const assignment = await tx.roleAssignment.findFirst({
          where: {
            companyId,
            revokedAt: null,
            role: { key: 'PROJECT_INCHARGE' },
            AND: [
              { OR: [{ effectiveFrom: null }, { effectiveFrom: { lte: at } }] },
              { OR: [{ effectiveTo: null }, { effectiveTo: { gt: at } }] },
              {
                OR: [
                  { scopeType: 'SITE', siteId },
                  { scopeType: 'PROJECT', projectId },
                ],
              },
            ],
          },
          // SITE-scoped assignments sort before PROJECT-scoped ones.
          orderBy: { scopeType: 'desc' },
          select: { principalId: true },
        });
        if (assignment === null) return null;
        const employee = await tx.employee.findFirst({
          where: { companyId, principalId: assignment.principalId },
          select: { id: true },
        });
        return employee?.id ?? null;
      },
    },
    contractors: {
      findById: (companyId, id) => tx.contractor.findFirst({ where: { id, companyId } }),
      findByIds: async (companyId, ids) => {
        const result = new Map<string, { id: string; name: string; type: string }>();
        if (ids.length === 0) return result;
        const rows = await tx.contractor.findMany({
          where: { companyId, id: { in: [...ids] } },
          select: { id: true, name: true, type: true },
        });
        for (const r of rows) result.set(r.id, r);
        return result;
      },
      create: async (data) => {
        try {
          return await tx.contractor.create({ data });
        } catch (err) {
          if (isUniqueViolation(err)) {
            const existing = await tx.contractor.findFirst({
              where: { companyId: data.companyId, code: data.code },
            });
            if (existing !== null) return existing;
          }
          throw err;
        }
      },
      list: async (companyId, filter) => {
        const where: Prisma.ContractorWhereInput = { companyId };
        if (filter.status !== undefined) where.status = filter.status as never;
        if (filter.type !== undefined) where.type = filter.type;
        if (filter.projectId !== undefined) where.projectId = filter.projectId;
        if (filter.tradeCategory !== undefined && filter.tradeCategory.trim().length > 0) {
          where.tradeCategories = { has: filter.tradeCategory.trim() };
        }
        if (filter.city !== undefined && filter.city.trim().length > 0) {
          where.city = { contains: filter.city.trim(), mode: 'insensitive' };
        }
        if (filter.state !== undefined && filter.state.trim().length > 0) {
          where.state = { contains: filter.state.trim(), mode: 'insensitive' };
        }
        const andClauses: Prisma.ContractorWhereInput[] = [];
        if (filter.siteId !== undefined) {
          andClauses.push({ OR: [{ siteIds: { isEmpty: true } }, { siteIds: { has: filter.siteId } }] });
        }
        if (filter.q !== undefined && filter.q.trim().length > 0) {
          const q = filter.q.trim();
          andClauses.push({
            OR: [
              { code: { contains: q, mode: 'insensitive' } },
              { name: { contains: q, mode: 'insensitive' } },
              { gstNumber: { contains: q, mode: 'insensitive' } },
              { contactName: { contains: q, mode: 'insensitive' } },
              { contactPhone: { contains: q, mode: 'insensitive' } },
            ],
          });
        }
        if (andClauses.length > 0) where.AND = andClauses;

        const page = filter.page !== undefined && filter.page >= 1 ? filter.page : 1;
        const [total, rows] = await Promise.all([
          tx.contractor.count({ where }),
          tx.contractor.findMany({
            where,
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: filter.limit + 1,
            ...(filter.cursor !== undefined
              ? { cursor: { id: filter.cursor }, skip: 1 }
              : page > 1
                ? { skip: (page - 1) * filter.limit }
                : {}),
          }),
        ]);
        return paginate(rows, filter.limit, total);
      },
      updateIfVersion: async (companyId, id, expectedVersion, data) => {
        const res = await tx.contractor.updateMany({
          where: { id, companyId, version: expectedVersion },
          data: { ...data, version: { increment: 1 } },
        });
        if (res.count === 0) return null;
        return tx.contractor.findFirst({ where: { id, companyId } });
      },
      attachDocument: (companyId, contractorId, data) =>
        tx.contractorDocument.create({
          data: {
            companyId,
            contractorId,
            documentId: data.documentId,
            documentType: data.documentType as never,
            title: data.title,
            ...(data.documentNumber !== undefined ? { documentNumber: data.documentNumber } : {}),
            ...(data.expiryDate !== undefined ? { expiryDate: data.expiryDate } : {}),
          },
          select: {
            id: true,
            documentId: true,
            documentType: true,
            title: true,
            documentNumber: true,
            expiryDate: true,
            verificationStatus: true,
            rejectionReason: true,
            version: true,
            createdAt: true,
          },
        }),
      listDocuments: (companyId, contractorId) =>
        tx.contractorDocument.findMany({
          where: { companyId, contractorId },
          orderBy: { createdAt: 'desc' },
          take: 100,
          select: {
            id: true,
            documentId: true,
            documentType: true,
            title: true,
            documentNumber: true,
            expiryDate: true,
            verificationStatus: true,
            rejectionReason: true,
            version: true,
            createdAt: true,
          },
        }),
      findDocumentById: (companyId, contractorId, docRowId) =>
        tx.contractorDocument.findFirst({
          where: {
            companyId,
            contractorId,
            OR: [{ id: docRowId }, { documentId: docRowId }],
          },
          select: {
            id: true,
            documentId: true,
            documentType: true,
            title: true,
            documentNumber: true,
            expiryDate: true,
            verificationStatus: true,
            rejectionReason: true,
            version: true,
            createdAt: true,
          },
        }),
      verifyDocument: async (companyId, contractorId, docRowId, expectedVersion, data) => {
        const res = await tx.contractorDocument.updateMany({
          where: {
            companyId,
            contractorId,
            OR: [{ id: docRowId }, { documentId: docRowId }],
            ...(expectedVersion !== undefined ? { version: expectedVersion } : {}),
          },
          data: {
            verificationStatus: data.verificationStatus,
            verifiedByPrincipalId: data.verifiedByPrincipalId,
            verifiedAt: data.verifiedAt,
            rejectionReason: data.rejectionReason,
            version: { increment: 1 },
          },
        });
        if (res.count === 0) return null;
        return tx.contractorDocument.findFirst({
          where: {
            companyId,
            contractorId,
            OR: [{ id: docRowId }, { documentId: docRowId }],
          },
          select: {
            id: true,
            documentId: true,
            documentType: true,
            title: true,
            documentNumber: true,
            expiryDate: true,
            verificationStatus: true,
            rejectionReason: true,
            version: true,
            createdAt: true,
          },
        });
      },
    },
    engagements: {
      create: async (data): Promise<LabourEngagement> => {
        try {
          return await tx.labourEngagement.create({
            data: data as Prisma.LabourEngagementCreateInput,
          });
        } catch (err) {
          if (isUniqueViolation(err)) {
            // Idempotent retry: same creator + key returns the stored row.
            const existing = await tx.labourEngagement.findFirst({
              where: {
                companyId: data.companyId as string,
                createdByPrincipalId: data.createdByPrincipalId as string,
                idempotencyKey: data.idempotencyKey as string,
              },
            });
            if (existing !== null) return existing;
            // Otherwise the partial-unique active-slot guard fired.
            throw new LabourDuplicateEngagementError();
          }
          throw err;
        }
      },
      findById: (companyId, id) => tx.labourEngagement.findFirst({ where: { id, companyId } }),
      findByIdempotencyKey: (companyId, createdByPrincipalId, key) =>
        tx.labourEngagement.findFirst({
          where: { companyId, createdByPrincipalId, idempotencyKey: key },
        }),
      findActiveForSite: (companyId, employeeId, siteId) =>
        tx.labourEngagement.findFirst({
          where: { companyId, employeeId, siteId, status: 'ACTIVE' },
        }),
      listForEmployee: async (companyId, employeeId, filter) => {
        const rows = await tx.labourEngagement.findMany({
          where: { companyId, employeeId },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: filter.limit + 1,
          ...(filter.cursor !== undefined ? { cursor: { id: filter.cursor }, skip: 1 } : {}),
        });
        return paginate(rows, filter.limit);
      },
      countActiveForEmployees: async (companyId, employeeIds) => {
        const result = new Map<string, number>();
        if (employeeIds.length === 0) return result;
        const rows = await tx.labourEngagement.groupBy({
          by: ['employeeId'],
          where: { companyId, employeeId: { in: [...employeeIds] }, status: 'ACTIVE' },
          _count: { _all: true },
        });
        for (const row of rows) result.set(row.employeeId, row._count._all);
        return result;
      },
      findCurrentForEmployee: async (companyId, employeeId) => {
        const active = await tx.labourEngagement.findFirst({
          where: { companyId, employeeId, status: 'ACTIVE' },
          orderBy: [{ startedAt: 'desc' }, { id: 'asc' }],
        });
        if (active !== null) return active;
        return tx.labourEngagement.findFirst({
          where: { companyId, employeeId },
          orderBy: [{ startedAt: 'desc' }, { id: 'asc' }],
        });
      },
      countActiveForEmployee: (companyId, employeeId) =>
        tx.labourEngagement.count({ where: { companyId, employeeId, status: 'ACTIVE' } }),
      updateIfVersion: async (companyId, id, expectedVersion, data) => {
        const res = await tx.labourEngagement.updateMany({
          where: { id, companyId, version: expectedVersion },
          data: { ...data, version: { increment: 1 } },
        });
        if (res.count === 0) return null;
        return tx.labourEngagement.findFirst({ where: { id, companyId } });
      },
      list: async (companyId, filter) => {
        const where = buildEngagementWhere(companyId, filter);
        const page = filter.page !== undefined && filter.page >= 1 ? filter.page : 1;
        const [total, rows] = await Promise.all([
          tx.labourEngagement.count({ where }),
          tx.labourEngagement.findMany({
            where,
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: filter.limit + 1,
            ...(filter.cursor !== undefined
              ? { cursor: { id: filter.cursor }, skip: 1 }
              : page > 1
                ? { skip: (page - 1) * filter.limit }
                : {}),
          }),
        ]);
        return paginate(rows, filter.limit, total);
      },
      summarize: async (companyId, filter) => {
        const where = buildEngagementWhere(companyId, filter);
        const rows = await tx.labourEngagement.findMany({
          where,
          select: { employeeId: true, siteId: true, status: true },
        });
        let activeLabour = 0;
        let endedLabour = 0;
        const activeRows: Array<{ employeeId: string; siteId: string }> = [];
        for (const r of rows) {
          if (r.status === 'ACTIVE') {
            activeLabour += 1;
            activeRows.push({ employeeId: r.employeeId, siteId: r.siteId });
          } else {
            endedLabour += 1;
          }
        }
        return {
          totalLabour: rows.length,
          activeLabour,
          endedLabour,
          activeRows,
        };
      },
      findActiveByContractors: async (companyId, contractorIds) => {
        if (contractorIds.length === 0) return [];
        const rows = await tx.labourEngagement.findMany({
          where: {
            companyId,
            status: 'ACTIVE',
            contractorId: { in: [...contractorIds] },
          },
          select: { contractorId: true, employeeId: true, siteId: true },
        });
        return rows.filter(
          (r): r is { contractorId: string; employeeId: string; siteId: string } =>
            r.contractorId !== null,
        );
      },
    },
    memberships: {
      hasActive: async (companyId, employeeId, departmentId) => {
        const row = await tx.departmentMembership.findFirst({
          where: { companyId, employeeId, departmentId, endedAt: null },
          select: { id: true },
        });
        return row !== null;
      },
      hasAnyActivePrimary: async (companyId, employeeId) => {
        const row = await tx.departmentMembership.findFirst({
          where: { companyId, employeeId, endedAt: null, isPrimary: true },
          select: { id: true },
        });
        return row !== null;
      },
      create: async (data) =>
        tx.departmentMembership.create({
          data: {
            companyId: data.companyId,
            employeeId: data.employeeId,
            departmentId: data.departmentId,
            isPrimary: data.isPrimary,
            startedAt: data.startedAt,
          },
          select: { id: true },
        }),
      endActiveAtSite: async (companyId, employeeId, siteId, endReason, endNote) => {
        const rows = await tx.departmentMembership.findMany({
          where: {
            companyId,
            employeeId,
            endedAt: null,
            department: { siteId },
          },
          select: { id: true },
        });
        const ids = rows.map((r) => r.id);
        if (ids.length === 0) return [];
        await tx.departmentMembership.updateMany({
          where: { companyId, id: { in: ids }, endedAt: null },
          data: {
            endedAt: new Date(),
            endReason: endReason as never,
            endNote,
          },
        });
        return ids;
      },
      endActiveInDept: async (companyId, employeeId, departmentId, endReason, endNote) => {
        const rows = await tx.departmentMembership.findMany({
          where: { companyId, employeeId, departmentId, endedAt: null },
          select: { id: true },
        });
        if (rows.length === 0) return null;
        await tx.departmentMembership.updateMany({
          where: { companyId, id: { in: rows.map((r) => r.id) }, endedAt: null },
          data: { endedAt: new Date(), endReason: endReason as never, endNote },
        });
        return rows[0]?.id ?? null;
      },
    },
    workforceExits: {
      coversSite: async (companyId, employeeId, siteId, projectId) => {
        const row = await tx.siteWorkforceExit.findFirst({
          where: {
            companyId,
            employeeId,
            OR: [{ siteId }, { projectId }],
          },
          select: { id: true },
        });
        return row !== null;
      },
      create: async (data) =>
        tx.siteWorkforceExit.create({
          data: {
            companyId: data.companyId,
            employeeId: data.employeeId,
            siteId: data.siteId,
            exitedByPrincipalId: data.exitedByPrincipalId,
            ...(data.note !== undefined ? { note: data.note } : {}),
          },
          select: { id: true },
        }),
    },
    companies: {
      findById: (companyId) =>
        tx.company.findFirst({
          where: { id: companyId },
          select: { id: true, name: true, code: true, logoDocumentId: true },
        }),
    },
    cards: {
      findActiveForEmployees: (companyId, employeeIds) =>
        tx.labourCard.findMany({
          where: { companyId, employeeId: { in: [...employeeIds] }, status: 'ACTIVE' },
        }),
      findActiveForEmployee: (companyId, employeeId) =>
        tx.labourCard.findFirst({
          where: { companyId, employeeId, status: 'ACTIVE' },
        }),
      findLatestForEmployee: (companyId, employeeId) =>
        tx.labourCard.findFirst({
          where: { companyId, employeeId },
          orderBy: { createdAt: 'desc' },
        }),
      findByQrValue: (qrValue) => tx.labourCard.findFirst({ where: { qrValue } }),
      create: async (data) =>
        tx.labourCard.create({
          data: {
            companyId: data.companyId,
            employeeId: data.employeeId,
            cardSerialNo: data.cardSerialNo,
            qrValue: data.qrValue,
            issuedByPrincipalId: data.issuedByPrincipalId,
          },
        }),
      updateIfVersion: async (companyId, id, expectedVersion, data) => {
        const res = await tx.labourCard.updateMany({
          where: { id, companyId, version: expectedVersion },
          data: { ...data, version: { increment: 1 } },
        });
        if (res.count === 0) return null;
        return tx.labourCard.findFirst({ where: { id, companyId } });
      },
    },
    cardCounter: {
      allocate: async (companyId) => {
        const row = await tx.labourCardCounter.upsert({
          where: { companyId },
          create: { companyId, nextSerialNo: 2 },
          update: { nextSerialNo: { increment: 1 } },
        });
        return row.nextSerialNo - BigInt(1);
      },
    },
    profiles: {
      findForEmployee: (companyId, employeeId) =>
        tx.labourProfile.findFirst({ where: { companyId, employeeId } }),
      upsert: (companyId, employeeId, data) =>
        tx.labourProfile.upsert({
          where: {
            employeeId_companyId: { employeeId, companyId },
          },
          create: {
            ...(data as Prisma.LabourProfileUncheckedCreateInput),
            companyId,
            employeeId,
          },
          update: {
            ...(data as Prisma.LabourProfileUncheckedUpdateInput),
            version: { increment: 1 },
          },
        }),
    },
    attendance: {
      findSessionsByEmployeesAndDates: async (companyId, employeeIds, businessDates) => {
        if (employeeIds.length === 0 || businessDates.length === 0) return [];
        return tx.attendanceSession.findMany({
          where: {
            companyId,
            employeeId: { in: [...employeeIds] },
            businessDate: { in: [...businessDates] },
            status: { not: 'REJECTED' },
          },
          select: {
            employeeId: true,
            siteId: true,
            businessDate: true,
            status: true,
            punchInAt: true,
            punchOutAt: true,
          },
          orderBy: { punchInAt: 'desc' },
        });
      },
    },
    audit: {
      record: (entry) =>
        tx.auditLog.create({ data: entry as unknown as Prisma.AuditLogCreateInput }),
    },
    sequences: {
      resolveCode: async (companyId, entityKey, providedCode) =>
        (await resolveSequenceCode(tx, companyId, entityKey, providedCode)).code,
    },
    outbox: {
      record: async (entry) => {
        await tx.outboxEvent.create({
          data: {
            companyId: entry.companyId,
            eventType: entry.eventType,
            aggregateType: entry.aggregateType,
            aggregateId: entry.aggregateId,
            eventKey: entry.eventKey,
            payload: {
              recipientPrincipalIds: entry.recipientPrincipalIds,
              summary: entry.summary,
            },
          },
        });
      },
    },
  };
}

export class PrismaLabourUnitOfWork implements LabourUnitOfWork {
  constructor(private readonly prisma: PrismaClient) {}
  run<T>(fn: (repos: LabourRepos) => Promise<T>): Promise<T> {
    return this.prisma.$transaction((tx) => fn(makeLabourRepos(tx)));
  }
  read<T>(fn: (repos: LabourRepos) => Promise<T>): Promise<T> {
    // Pure-read path: no interactive transaction — each statement runs in its
    // own implicit transaction and no pool connection is pinned across the
    // callback. Writes must use run() so mutations, audit and outbox rows
    // commit atomically.
    return fn(makeLabourRepos(this.prisma));
  }
}
