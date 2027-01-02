import type { PrismaClient } from '@prisma/client';
import type { MachineryRepos, MachineryUnitOfWork, Tx } from './types.js';
import { resolveSequenceCode } from '../sequence/service.js';

export function makeMachineryRepos(tx: Tx): MachineryRepos {
  return {
    tx,
    providers: {
      findById: (companyId, id) => tx.machineryProvider.findFirst({ where: { id, companyId } }),
      findByCode: (companyId, code) => tx.machineryProvider.findFirst({ where: { companyId, code } }),
      list: (companyId, filter) =>
        tx.machineryProvider.findMany({
          where: {
            companyId,
            ...(filter.status !== undefined ? { status: filter.status as never } : {}),
            ...(filter.role !== undefined ? { roles: { has: filter.role as never } } : {}),
            ...(filter.q !== undefined
              ? {
                  OR: [
                    { name: { contains: filter.q, mode: 'insensitive' as const } },
                    { code: { contains: filter.q, mode: 'insensitive' as const } },
                  ],
                }
              : {}),
          },
          orderBy: [{ name: 'asc' }, { id: 'asc' }],
          take: filter.limit + 1,
          ...(filter.cursor !== undefined ? { cursor: { id: filter.cursor.id }, skip: 1 } : {}),
        }),
      create: (data) => tx.machineryProvider.create({ data }),
      update: async (companyId, id, expectedVersion, data) => {
        const result = await tx.machineryProvider.updateMany({
          where: { id, companyId, version: expectedVersion },
          data: { ...data, version: { increment: 1 } },
        });
        if (result.count === 0) return null;
        return tx.machineryProvider.findFirst({ where: { id, companyId } });
      },
    },

    categories: {
      findById: (companyId, id) => tx.machineryCategory.findFirst({ where: { id, companyId } }),
      findByKey: (companyId, key) => tx.machineryCategory.findFirst({ where: { companyId, key } }),
      list: (companyId, filter) =>
        tx.machineryCategory.findMany({
          where: {
            companyId,
            ...(filter.status !== undefined ? { status: filter.status as never } : {}),
            ...(filter.q !== undefined
              ? {
                  OR: [
                    { name: { contains: filter.q, mode: 'insensitive' as const } },
                    { key: { contains: filter.q, mode: 'insensitive' as const } },
                  ],
                }
              : {}),
          },
          orderBy: [{ name: 'asc' }, { id: 'asc' }],
          take: filter.limit + 1,
          ...(filter.cursor !== undefined ? { cursor: { id: filter.cursor.id }, skip: 1 } : {}),
        }),
      create: (data) => tx.machineryCategory.create({ data }),
      update: async (companyId, id, expectedVersion, data) => {
        const result = await tx.machineryCategory.updateMany({
          where: { id, companyId, version: expectedVersion },
          data: { ...data, version: { increment: 1 } },
        });
        if (result.count === 0) return null;
        return tx.machineryCategory.findFirst({ where: { id, companyId } });
      },
      createVersion: (data) => tx.machineryCategoryVersion.create({ data }),
      findVersion: (companyId, categoryId, revision) =>
        tx.machineryCategoryVersion.findFirst({ where: { companyId, categoryId, revision } }),
      listVersions: (companyId, categoryId) =>
        tx.machineryCategoryVersion.findMany({
          where: { companyId, categoryId },
          orderBy: { revision: 'desc' },
        }),
    },

    documentTypes: {
      findById: (companyId, id) => tx.machineryDocumentType.findFirst({ where: { id, companyId } }),
      findByKey: (companyId, key) =>
        tx.machineryDocumentType.findFirst({ where: { companyId, key } }),
      list: (companyId, includeInactive) =>
        tx.machineryDocumentType.findMany({
          where: { companyId, ...(includeInactive ? {} : { status: 'ACTIVE' as const }) },
          orderBy: { key: 'asc' },
        }),
      create: (data) => tx.machineryDocumentType.create({ data }),
      update: async (companyId, id, expectedVersion, data) => {
        const result = await tx.machineryDocumentType.updateMany({
          where: { id, companyId, version: expectedVersion },
          data: { ...data, version: { increment: 1 } },
        });
        if (result.count === 0) return null;
        return tx.machineryDocumentType.findFirst({ where: { id, companyId } });
      },
    },

    machines: {
      findById: (companyId, id) => tx.machine.findFirst({ where: { id, companyId } }),
      findByIdempotencyKey: (companyId, key) =>
        tx.machine.findFirst({ where: { companyId, idempotencyKey: key } }),
      list: (companyId, filter, deptIds) =>
        tx.machine.findMany({
          where: {
            companyId,
            ...(deptIds !== undefined ? { departmentId: { in: deptIds } } : {}),
            ...(filter.siteId !== undefined ? { siteId: filter.siteId } : {}),
            ...(filter.projectId !== undefined ? { projectId: filter.projectId } : {}),
            ...(filter.departmentId !== undefined ? { departmentId: filter.departmentId } : {}),
            ...(filter.categoryId !== undefined ? { categoryId: filter.categoryId } : {}),
            ...(filter.ownershipType !== undefined
              ? { ownershipType: filter.ownershipType as never }
              : {}),
            ...(filter.status !== undefined ? { status: filter.status as never } : {}),
            ...(filter.q !== undefined
              ? {
                  OR: [
                    { name: { contains: filter.q, mode: 'insensitive' as const } },
                    { code: { contains: filter.q, mode: 'insensitive' as const } },
                    { serialNumber: { contains: filter.q, mode: 'insensitive' as const } },
                    { registrationNumber: { contains: filter.q, mode: 'insensitive' as const } },
                  ],
                }
              : {}),
            ...(filter.cursor !== undefined
              ? {
                  OR: [
                    { updatedAt: { lt: filter.cursor.updatedAt } },
                    { updatedAt: filter.cursor.updatedAt, id: { lt: filter.cursor.id } },
                  ],
                }
              : {}),
          },
          orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
          take: filter.limit + 1,
        }),
      create: (data) => tx.machine.create({ data }),
      update: async (companyId, id, expectedVersion, data) => {
        const result = await tx.machine.updateMany({
          where: { id, companyId, version: expectedVersion },
          data: { ...data, version: { increment: 1 } },
        });
        if (result.count === 0) return null;
        return tx.machine.findFirst({ where: { id, companyId } });
      },
      identityMatches: (companyId, manufacturerNormalized, serialNormalized, excludeId) =>
        tx.machine.findMany({
          where: {
            companyId,
            manufacturerNormalized,
            serialNormalized,
            status: { not: 'CANCELLED' },
            ...(excludeId !== undefined ? { id: { not: excludeId } } : {}),
          },
          select: { id: true, code: true, categoryId: true, status: true, name: true },
          take: 20,
        }),
      lookup: async (companyId, args, limit) => {
        const or: Record<string, unknown>[] = [];
        if (args.serialNormalized !== undefined && args.serialNormalized.length >= 3) {
          or.push({ serialNormalized: args.serialNormalized });
        }
        if (args.manufacturerNormalized !== undefined && args.model !== undefined) {
          or.push({
            manufacturerNormalized: args.manufacturerNormalized,
            model: { equals: args.model, mode: 'insensitive' },
          });
        }
        if (args.q !== undefined && args.q.trim().length >= 2) {
          or.push(
            { name: { contains: args.q, mode: 'insensitive' } },
            { code: { contains: args.q, mode: 'insensitive' } },
            { serialNumber: { contains: args.q, mode: 'insensitive' } },
            { registrationNumber: { contains: args.q, mode: 'insensitive' } },
            { vendorEquipmentRef: { contains: args.q, mode: 'insensitive' } },
          );
        }
        if (or.length === 0) return [];
        return tx.machine.findMany({
          where: { companyId, OR: or as never },
          orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
          take: limit,
        });
      },
    },

    submissions: {
      create: (data) => tx.machineSubmission.create({ data }),
      listForMachine: (companyId, machineId) =>
        tx.machineSubmission.findMany({
          where: { companyId, machineId },
          orderBy: { revision: 'asc' },
        }),
      findByRevision: (companyId, machineId, revision) =>
        tx.machineSubmission.findFirst({ where: { companyId, machineId, revision } }),
      decide: async (companyId, id, outcome, decidedByPrincipalId, decidedAt, reason) => {
        await tx.machineSubmission.updateMany({
          where: { id, companyId, outcome: 'PENDING' },
          data: { outcome, decidedByPrincipalId, decidedAt, decisionReason: reason },
        });
      },
    },

    events: {
      record: (data) => tx.machineEvent.create({ data }),
      listForMachine: (companyId, machineId, limit) =>
        tx.machineEvent.findMany({
          where: { companyId, machineId },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: limit,
          select: { id: true, type: true, actorPrincipalId: true, payload: true, createdAt: true },
        }),
    },

    photos: {
      listForMachine: (companyId, machineId) =>
        tx.machinePhoto.findMany({
          where: { companyId, machineId },
          orderBy: [{ sortOrder: 'asc' }, { attachedAt: 'asc' }],
        }),
      listForMachines: (companyId, machineIds) =>
        machineIds.length === 0
          ? Promise.resolve([])
          : tx.machinePhoto.findMany({
              where: { companyId, machineId: { in: machineIds } },
              orderBy: [{ isPrimary: 'desc' }, { sortOrder: 'asc' }, { attachedAt: 'asc' }],
            }),
      countForMachine: (companyId, machineId) =>
        tx.machinePhoto.count({ where: { companyId, machineId } }),
      findById: (companyId, id) => tx.machinePhoto.findFirst({ where: { id, companyId } }),
      create: (data) => tx.machinePhoto.create({ data }),
      delete: async (companyId, id) => {
        await tx.machinePhoto.deleteMany({ where: { id, companyId } });
      },
      clearPrimary: async (companyId, machineId) => {
        await tx.machinePhoto.updateMany({
          where: { companyId, machineId, isPrimary: true },
          data: { isPrimary: false },
        });
      },
      setPrimary: async (companyId, id) => {
        await tx.machinePhoto.updateMany({ where: { id, companyId }, data: { isPrimary: true } });
      },
    },

    machineDocuments: {
      listForMachine: (companyId, machineId) =>
        tx.machineDocument.findMany({
          where: { companyId, machineId },
          orderBy: { createdAt: 'asc' },
        }),
      countForMachine: (companyId, machineId) =>
        tx.machineDocument.count({ where: { companyId, machineId } }),
      findById: (companyId, id) => tx.machineDocument.findFirst({ where: { id, companyId } }),
      create: (data) => tx.machineDocument.create({ data }),
      update: async (companyId, id, expectedVersion, data) => {
        const result = await tx.machineDocument.updateMany({
          where: { id, companyId, version: expectedVersion },
          data: { ...data, version: { increment: 1 } },
        });
        if (result.count === 0) return null;
        return tx.machineDocument.findFirst({ where: { id, companyId } });
      },
    },

    qrCards: {
      activeForMachine: (companyId, machineId) =>
        tx.machineQrCard.findFirst({ where: { companyId, machineId, status: 'ACTIVE' } }),
      findByValue: (companyId, qrValue) =>
        tx.machineQrCard.findFirst({ where: { companyId, qrValue } }),
      create: (data) => tx.machineQrCard.create({ data }),
      update: async (companyId, id, data) => {
        await tx.machineQrCard.updateMany({ where: { id, companyId }, data });
      },
    },

    documents: {
      findById: async (companyId, id) =>
        tx.document.findFirst({
          where: { id, companyId },
          select: {
            id: true,
            status: true,
            contentType: true,
            scopeType: true,
            headOfficeId: true,
            projectId: true,
            siteId: true,
          },
        }),
    },

    departments: {
      findById: async (companyId, id) =>
        tx.department.findFirst({
          where: { id, companyId },
          select: {
            id: true,
            category: true,
            status: true,
            scopeType: true,
            siteId: true,
            projectId: true,
            baseHeadOfficeId: true,
          },
        }),
    },

    sites: {
      findById: async (companyId, id) =>
        tx.site.findFirst({
          where: { id, companyId },
          select: { id: true, projectId: true, status: true },
        }),
    },

    employees: {
      findById: async (companyId, id) =>
        tx.employee.findFirst({ where: { id, companyId }, select: { id: true, status: true } }),
      findByPrincipalId: async (companyId, principalId) =>
        tx.employee.findFirst({
          where: { companyId, principalId },
          select: { id: true, status: true },
        }),
    },

    contractors: {
      findById: async (companyId, id) =>
        tx.contractor.findFirst({ where: { id, companyId }, select: { id: true, status: true } }),
    },

    access: {
      listScopePrincipalIds: async (companyId, roleKeys, scope) => {
        const rows = await tx.roleAssignment.findMany({
          where: {
            companyId,
            revokedAt: null,
            role: { key: { in: roleKeys } },
            OR: [
              ...(scope.siteId !== undefined
                ? [{ scopeType: 'SITE' as const, siteId: scope.siteId }]
                : []),
              ...(scope.projectId !== undefined
                ? [
                    { scopeType: 'PROJECT' as const, projectId: scope.projectId },
                    { scopeType: 'SITE' as const, site: { projectId: scope.projectId } },
                  ]
                : []),
            ],
          },
          select: { principalId: true },
          distinct: ['principalId'],
        });
        return rows.map((r) => r.principalId);
      },
    },

    audit: {
      record: (entry) => tx.auditLog.create({ data: entry as never }),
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
              ...(entry.titles !== undefined ? { titles: entry.titles } : {}),
              ...(entry.emails !== undefined ? { emails: entry.emails } : {}),
            } as never,
          },
        });
        return null;
      },
    },

    sequences: {
      resolveCode: async (companyId, entityKey, opts) =>
        (await resolveSequenceCode(tx, companyId, entityKey, opts.manualOverride)).code,
    },
  };
}

export class PrismaMachineryUnitOfWork implements MachineryUnitOfWork {
  constructor(private readonly prisma: PrismaClient) {}
  run<T>(fn: (repos: MachineryRepos) => Promise<T>): Promise<T> {
    return this.prisma.$transaction((tx) => fn(makeMachineryRepos(tx as Tx)));
  }
}
