import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import type {
  CreateTvtSessionRecord,
  TvtExpectation,
  TvtPage,
  TvtRecurringSchedule,
  TvtRepos,
  TvtRosterEntry,
  TvtSession,
  TvtSessionAssignment,
  TvtSessionStatus,
  TvtSite,
  TvtUnitOfWork,
} from './types.js';

type Tx = Prisma.TransactionClient;

function paginate<T extends { id: string }>(rows: T[], limit: number): TvtPage<T> {
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  const nextCursor = hasMore ? (items[items.length - 1]?.id ?? null) : null;
  return { items, nextCursor };
}

function toSession(row: Prisma.SafetyTvtSessionGetPayload<object>): TvtSession {
  return {
    id: row.id,
    companyId: row.companyId,
    siteId: row.siteId,
    projectId: row.projectId,
    businessDate: row.businessDate,
    topic: row.topic,
    title: row.title,
    description: row.description,
    trainerName: row.trainerName,
    meetingPoint: row.meetingPoint,
    timezone: row.timezone,
    startMinutes: row.startMinutes,
    endMinutes: row.endMinutes,
    scheduledStartAt: row.scheduledStartAt,
    scheduledEndAt: row.scheduledEndAt,
    startMode: row.startMode,
    attendanceMethod: row.attendanceMethod,
    reminderOffsetsMin: row.reminderOffsetsMin,
    status: row.status,
    startedAt: row.startedAt,
    startedByPrincipalId: row.startedByPrincipalId,
    closedAt: row.closedAt,
    closedByPrincipalId: row.closedByPrincipalId,
    cancelledAt: row.cancelledAt,
    cancelReason: row.cancelReason,
    cancelledByPrincipalId: row.cancelledByPrincipalId,
    conductedAt: row.conductedAt,
    conductedBy: row.conductedBy,
    audience: (row.audience as TvtSession['audience']) ?? null,
    expectedCount: row.expectedCount,
    scheduleId: row.scheduleId,
    assignedToEmployeeId: row.assignedToEmployeeId,
    assignedAt: row.assignedAt,
    assignedByPrincipalId: row.assignedByPrincipalId,
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toAssignment(
  row: Prisma.SafetyTvtSessionAssignmentGetPayload<object>,
): TvtSessionAssignment {
  return {
    id: row.id,
    sessionId: row.sessionId,
    action: row.action as TvtSessionAssignment['action'],
    fromEmployeeId: row.fromEmployeeId,
    toEmployeeId: row.toEmployeeId,
    reason: row.reason,
    actorPrincipalId: row.actorPrincipalId,
    createdAt: row.createdAt,
  };
}

function toSchedule(
  row: Prisma.SafetyTvtRecurringScheduleGetPayload<object>,
): TvtRecurringSchedule {
  return {
    id: row.id,
    companyId: row.companyId,
    siteId: row.siteId,
    projectId: row.projectId,
    title: row.title,
    description: row.description,
    trainerName: row.trainerName,
    meetingPoint: row.meetingPoint,
    timezone: row.timezone,
    startMinutes: row.startMinutes,
    endMinutes: row.endMinutes,
    attendanceMethod: row.attendanceMethod,
    reminderOffsetsMin: row.reminderOffsetsMin,
    audience: row.audience as TvtRecurringSchedule['audience'],
    expectedCount: row.expectedCount,
    status: row.status,
    effectiveFrom: row.effectiveFrom,
    effectiveUntil: row.effectiveUntil,
    defaultAssigneeId: row.defaultAssigneeId,
    createdByPrincipalId: row.createdByPrincipalId,
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toExpectation(row: Prisma.SafetyTvtExpectationGetPayload<object>): TvtExpectation {
  return {
    id: row.id,
    sessionId: row.sessionId,
    employeeId: row.employeeId,
    expected: row.expected,
    status: row.status,
    method: row.method,
    markedAt: row.markedAt,
    markedByPrincipalId: row.markedByPrincipalId,
    version: row.version,
  };
}

function buildRepos(tx: Tx): TvtRepos {
  const now = () => new Date();
  return {
    projects: {
      findById: (companyId, projectId) =>
        tx.project.findFirst({
          where: { id: projectId, companyId },
          select: { id: true, code: true, name: true },
        }),
    },
    sites: {
      findById: async (companyId, siteId): Promise<TvtSite | null> => {
        const row = await tx.site.findFirst({
          where: { id: siteId, companyId },
          select: {
            id: true,
            projectId: true,
            code: true,
            name: true,
            timezone: true,
            status: true,
            project: { select: { timezone: true } },
          },
        });
        if (row === null) return null;
        return {
          id: row.id,
          projectId: row.projectId,
          code: row.code,
          name: row.name,
          timezone: row.timezone,
          projectTimezone: row.project.timezone,
          status: row.status,
        };
      },
    },
    employees: {
      findByPrincipal: async (companyId, principalId) =>
        tx.employee.findFirst({
          where: { companyId, principalId },
          select: { id: true },
        }),
      findNamesByPrincipalIds: async (companyId, principalIds) => {
        const map = new Map<string, { employeeCode: string; displayName: string }>();
        if (principalIds.length === 0) return map;
        const rows = await tx.employee.findMany({
          where: { companyId, principalId: { in: [...principalIds] } },
          select: { principalId: true, employeeCode: true, displayName: true },
        });
        for (const r of rows) {
          if (r.principalId !== null) {
            map.set(r.principalId, { employeeCode: r.employeeCode, displayName: r.displayName });
          }
        }
        return map;
      },
      listActiveScopeIds: async (companyId, employeeId) => {
        const at = now();
        const departments = await tx.department.findMany({
          where: {
            companyId,
            status: 'ACTIVE',
            memberships: {
              some: {
                companyId,
                employeeId,
                endedAt: null,
                OR: [{ suspendUntil: null }, { suspendUntil: { lte: at } }],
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
      listSiteWorkforceIds: async (companyId, siteId, selectors) => {
        const ids = new Set<string>();
        // Labour engaged at the site (optionally narrowed by department or
        // contractor selectors).
        const engaged = await tx.labourEngagement.findMany({
          where: {
            companyId,
            siteId,
            status: 'ACTIVE',
            ...(selectors.departmentIds !== undefined
              ? { departmentId: { in: selectors.departmentIds } }
              : {}),
            ...(selectors.contractorIds !== undefined
              ? { contractorId: { in: selectors.contractorIds } }
              : {}),
          },
          select: { employeeId: true },
        });
        for (const r of engaged) ids.add(r.employeeId);
        return [...ids];
      },
      filterSiteBoundIds: async (companyId, siteId, employeeIds) => {
        const bound = new Set<string>();
        if (employeeIds.length === 0) return bound;
        const active = await tx.employee.findMany({
          where: { companyId, id: { in: employeeIds }, status: 'ACTIVE' },
          select: { id: true },
        });
        const activeIds = active.map((e) => e.id);
        if (activeIds.length === 0) return bound;
        const at = now();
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
      displayInfo: async (companyId, employeeIds) => {
        const map = new Map<string, { employeeCode: string; displayName: string }>();
        if (employeeIds.length === 0) return map;
        const rows = await tx.employee.findMany({
          where: { companyId, id: { in: employeeIds } },
          select: { id: true, employeeCode: true, displayName: true },
        });
        for (const r of rows)
          map.set(r.id, { employeeCode: r.employeeCode, displayName: r.displayName });
        return map;
      },
      findAssignees: async (companyId, employeeIds) => {
        const map = new Map<
          string,
          { status: string; principalId: string | null; principalStatus: string | null }
        >();
        if (employeeIds.length === 0) return map;
        const rows = await tx.employee.findMany({
          where: { companyId, id: { in: [...employeeIds] } },
          select: {
            id: true,
            status: true,
            principalId: true,
            principal: { select: { status: true } },
          },
        });
        for (const r of rows) {
          map.set(r.id, {
            status: r.status,
            principalId: r.principalId,
            principalStatus: r.principal?.status ?? null,
          });
        }
        return map;
      },
      principalIdsFor: async (companyId, employeeIds) => {
        const map = new Map<string, string>();
        if (employeeIds.length === 0) return map;
        const rows = await tx.employee.findMany({
          where: {
            companyId,
            id: { in: [...employeeIds] },
            principalId: { not: null },
            principal: { status: 'ACTIVE' },
          },
          select: { id: true, principalId: true },
        });
        for (const r of rows) {
          if (r.principalId !== null) map.set(r.id, r.principalId);
        }
        return map;
      },
    },
    departments: {
      filterSiteDepartments: async (companyId, siteId, departmentIds) => {
        if (departmentIds.length === 0) return new Set<string>();
        const rows = await tx.department.findMany({
          where: { companyId, id: { in: departmentIds }, siteId, status: 'ACTIVE' },
          select: { id: true },
        });
        return new Set(rows.map((r) => r.id));
      },
      safetyMembershipScopes: async (companyId, employeeIds) => {
        const map = new Map<
          string,
          { siteIds: Set<string>; projectIds: Set<string>; companyWide: boolean }
        >();
        if (employeeIds.length === 0) return map;
        const at = now();
        const rows = await tx.departmentMembership.findMany({
          where: {
            companyId,
            employeeId: { in: [...employeeIds] },
            endedAt: null,
            OR: [{ suspendUntil: null }, { suspendUntil: { lte: at } }],
            department: { companyId, status: 'ACTIVE', category: 'SAFETY' },
          },
          select: {
            employeeId: true,
            department: { select: { scopeType: true, projectId: true, siteId: true } },
          },
        });
        for (const r of rows) {
          let entry = map.get(r.employeeId);
          if (entry === undefined) {
            entry = { siteIds: new Set(), projectIds: new Set(), companyWide: false };
            map.set(r.employeeId, entry);
          }
          if (r.department.scopeType === 'COMPANY') entry.companyWide = true;
          if (r.department.projectId !== null) entry.projectIds.add(r.department.projectId);
          if (r.department.siteId !== null) entry.siteIds.add(r.department.siteId);
        }
        return map;
      },
    },
    contractors: {
      filterActive: async (companyId, contractorIds) => {
        if (contractorIds.length === 0) return new Set<string>();
        const rows = await tx.contractor.findMany({
          where: { companyId, id: { in: contractorIds }, status: 'ACTIVE' },
          select: { id: true },
        });
        return new Set(rows.map((r) => r.id));
      },
    },
    sessions: {
      create: async (data: CreateTvtSessionRecord): Promise<TvtSession> => {
        const row = await tx.safetyTvtSession.create({
          data: {
            companyId: data.companyId,
            siteId: data.siteId,
            projectId: data.projectId,
            businessDate: data.businessDate,
            topic: data.topic,
            title: data.title,
            description: data.description,
            trainerName: data.trainerName,
            meetingPoint: data.meetingPoint,
            timezone: data.timezone,
            startMinutes: data.startMinutes,
            endMinutes: data.endMinutes,
            scheduledStartAt: data.scheduledStartAt,
            scheduledEndAt: data.scheduledEndAt,
            startMode: data.startMode,
            attendanceMethod: data.attendanceMethod,
            reminderOffsetsMin: data.reminderOffsetsMin,
            status: 'SCHEDULED',
            audience: data.audience as Prisma.InputJsonValue,
            expectedCount: data.expectedCount,
            conductedBy: data.conductedBy,
            createdByPrincipalId: data.createdByPrincipalId,
            scheduleId: data.scheduleId ?? null,
            assignedToEmployeeId: data.assignedToEmployeeId ?? null,
            assignedAt: data.assignedToEmployeeId !== undefined && data.assignedToEmployeeId !== null ? new Date() : null,
            assignedByPrincipalId: data.assignedByPrincipalId ?? null,
          },
        });
        return toSession(row);
      },
      findById: async (companyId, id) => {
        const row = await tx.safetyTvtSession.findFirst({ where: { id, companyId } });
        if (row === null) return null;
        const session = toSession(row);
        const totalAny = await tx.safetyTvtExpectation.count({
          where: { companyId, sessionId: id },
        });
        if (totalAny > 0) {
          session.expectedCount = await tx.safetyTvtExpectation.count({
            where: {
              companyId,
              sessionId: id,
              employee: { labourEngagements: { some: { companyId } } },
            },
          });
        }
        return session;
      },
      list: async (companyId, filter) => {
        const where: Record<string, unknown> = { companyId };
        if (filter.siteId !== undefined) where.siteId = filter.siteId;
        if (filter.scheduleId !== undefined) where.scheduleId = filter.scheduleId;
        if (filter.status !== undefined) where.status = filter.status;
        if (filter.dateFrom !== undefined || filter.dateTo !== undefined) {
          where.businessDate = {
            ...(filter.dateFrom !== undefined ? { gte: filter.dateFrom } : {}),
            ...(filter.dateTo !== undefined ? { lte: filter.dateTo } : {}),
          };
        }
        if (filter.assignedToEmployeeId !== undefined) {
          where.assignedToEmployeeId = filter.assignedToEmployeeId;
        }
        if (filter.unassignedOnly === true) where.assignedToEmployeeId = null;
        if (filter.assignedOnly === true) where.assignedToEmployeeId = { not: null };
        const andClauses: Record<string, unknown>[] = [];
        const orClauses: Record<string, unknown>[] = [];
        if (filter.allowedProjectIds !== undefined) {
          orClauses.push({ projectId: { in: [...filter.allowedProjectIds] } });
        }
        if (filter.allowedSiteIds !== undefined) {
          orClauses.push({ siteId: { in: [...filter.allowedSiteIds] } });
        }
        if (orClauses.length > 0) andClauses.push({ OR: orClauses });
        if (filter.visibleToEmployeeId !== undefined) {
          if (filter.visibleToEmployeeId === null) {
            andClauses.push({ assignedToEmployeeId: null });
          } else {
            andClauses.push({
              OR: [
                { assignedToEmployeeId: null },
                { assignedToEmployeeId: filter.visibleToEmployeeId },
              ],
            });
          }
        }
        if (andClauses.length > 0) where.AND = andClauses;
        const rows = await tx.safetyTvtSession.findMany({
          where,
          orderBy: [{ businessDate: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
          take: filter.limit + 1,
          ...(filter.cursor !== undefined ? { cursor: { id: filter.cursor }, skip: 1 } : {}),
        });
        const page = paginate(rows.map(toSession), filter.limit);
        if (page.items.length > 0) {
          const ids = page.items.map((s) => s.id);
          const [anyCounts, labourCounts] = await Promise.all([
            tx.safetyTvtExpectation.groupBy({
              by: ['sessionId'],
              where: { companyId, sessionId: { in: ids } },
              _count: { _all: true },
            }),
            tx.safetyTvtExpectation.groupBy({
              by: ['sessionId'],
              where: {
                companyId,
                sessionId: { in: ids },
                employee: { labourEngagements: { some: { companyId } } },
              },
              _count: { _all: true },
            }),
          ]);
          const hasRows = new Set(anyCounts.map((g) => g.sessionId));
          const labourMap = new Map(labourCounts.map((g) => [g.sessionId, g._count._all]));
          page.items = page.items.map((s) =>
            hasRows.has(s.id) ? { ...s, expectedCount: labourMap.get(s.id) ?? 0 } : s,
          );
        }
        return page;
      },
      transition: async (companyId, id, fromStatuses, data, expectedVersion) => {
        const res = await tx.safetyTvtSession.updateMany({
          where: {
            id,
            companyId,
            status: { in: [...fromStatuses] as TvtSessionStatus[] },
            ...(expectedVersion !== undefined ? { version: expectedVersion } : {}),
          },
          data: { ...data, version: { increment: 1 } },
        });
        if (res.count !== 1) return null;
        const row = await tx.safetyTvtSession.findFirst({ where: { id, companyId } });
        return row === null ? null : toSession(row);
      },
      listDueAutoStart: async (at) => {
        const rows = await tx.safetyTvtSession.findMany({
          where: { status: 'SCHEDULED', startMode: 'AUTOMATIC', scheduledStartAt: { lte: at } },
          orderBy: { scheduledStartAt: 'asc' },
          take: 200,
        });
        return rows.map(toSession);
      },
      listDueAutoClose: async (at) => {
        const rows = await tx.safetyTvtSession.findMany({
          where: { status: 'OPEN', scheduledEndAt: { lte: at } },
          orderBy: { scheduledEndAt: 'asc' },
          take: 200,
        });
        return rows.map(toSession);
      },
      listReminderCandidates: async (at, maxOffsetMinutes) => {
        const rows = await tx.safetyTvtSession.findMany({
          where: {
            status: { in: ['SCHEDULED', 'OPEN'] },
            scheduledStartAt: {
              not: null,
              lte: new Date(at.getTime() + maxOffsetMinutes * 60_000),
            },
            reminderOffsetsMin: { isEmpty: false },
          },
          orderBy: { scheduledStartAt: 'asc' },
          take: 200,
        });
        return rows.map(toSession);
      },
      findByScheduleAndDate: async (scheduleId, businessDate) => {
        const row = await tx.safetyTvtSession.findFirst({
          where: { scheduleId, businessDate },
        });
        return row === null ? null : toSession(row);
      },
    },
    schedules: {
      create: async (data) => {
        const row = await tx.safetyTvtRecurringSchedule.create({
          data: {
            companyId: data.companyId,
            siteId: data.siteId,
            projectId: data.projectId,
            title: data.title,
            description: data.description,
            trainerName: data.trainerName,
            meetingPoint: data.meetingPoint,
            timezone: data.timezone,
            startMinutes: data.startMinutes,
            endMinutes: data.endMinutes,
            attendanceMethod: data.attendanceMethod,
            reminderOffsetsMin: data.reminderOffsetsMin,
            audience: data.audience as Prisma.InputJsonValue,
            expectedCount: data.expectedCount,
            effectiveFrom: data.effectiveFrom,
            effectiveUntil: data.effectiveUntil,
            defaultAssigneeId: data.defaultAssigneeId ?? null,
            createdByPrincipalId: data.createdByPrincipalId,
          },
        });
        return toSchedule(row);
      },
      findById: async (companyId, id) => {
        const row = await tx.safetyTvtRecurringSchedule.findFirst({ where: { id, companyId } });
        return row === null ? null : toSchedule(row);
      },
      list: async (companyId, filter) => {
        const rawLimit =
          typeof filter.limit === 'number' && Number.isFinite(filter.limit) ? filter.limit : 50;
        const limit = Math.min(Math.max(Math.trunc(rawLimit), 1), 100);
        const rows = await tx.safetyTvtRecurringSchedule.findMany({
          where: {
            companyId,
            ...(filter.siteId !== undefined ? { siteId: filter.siteId } : {}),
            ...(filter.status !== undefined ? { status: filter.status } : {}),
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: limit + 1,
          ...(filter.cursor !== undefined ? { cursor: { id: filter.cursor }, skip: 1 } : {}),
        });
        const items = rows.slice(0, limit).map(toSchedule);
        return {
          items,
          nextCursor: rows.length > limit ? (items[items.length - 1]?.id ?? null) : null,
        };
      },
      listActive: async () => {
        const rows = await tx.safetyTvtRecurringSchedule.findMany({
          where: { status: 'ACTIVE' },
          take: 500,
        });
        return rows.map(toSchedule);
      },
      update: async (companyId, id, expectedVersion, data) => {
        const res = await tx.safetyTvtRecurringSchedule.updateMany({
          where: { id, companyId, version: expectedVersion },
          data: { ...data, version: { increment: 1 } },
        });
        if (res.count === 0) return null;
        const row = await tx.safetyTvtRecurringSchedule.findFirst({ where: { id, companyId } });
        return row === null ? null : toSchedule(row);
      },
    },
    cards: {
      findByQrValue: async (qrValue) =>
        tx.labourCard.findFirst({
          where: { qrValue },
          select: {
            id: true,
            companyId: true,
            employeeId: true,
            status: true,
            cardSerialNo: true,
          },
        }),
    },
    expectations: {
      replaceForSession: async (companyId, sessionId, employeeIds) => {
        await tx.safetyTvtExpectation.deleteMany({ where: { companyId, sessionId } });
        if (employeeIds.length === 0) return 0;
        const res = await tx.safetyTvtExpectation.createMany({
          data: employeeIds.map((employeeId) => ({
            id: randomUUID(),
            companyId,
            sessionId,
            employeeId,
            expected: true,
            status: 'PENDING',
          })),
          skipDuplicates: true,
        });
        return res.count;
      },
      list: async (companyId, sessionId, filter) => {
        const where: Record<string, unknown> = {
          companyId,
          sessionId,
          employee: {
            labourEngagements: {
              some: { companyId },
            },
          },
        };
        if (filter.status !== undefined) where.status = filter.status;
        const rows = await tx.safetyTvtExpectation.findMany({
          where,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: filter.limit + 1,
          ...(filter.cursor !== undefined ? { cursor: { id: filter.cursor }, skip: 1 } : {}),
        });
        const page = paginate(rows, filter.limit);
        const info = await tx.employee.findMany({
          where: { companyId, id: { in: page.items.map((r) => r.employeeId) } },
          select: { id: true, employeeCode: true, displayName: true },
        });
        const infoMap = new Map(info.map((r) => [r.id, r]));
        return {
          items: page.items.map((r): TvtRosterEntry => {
            const meta = infoMap.get(r.employeeId);
            return {
              ...toExpectation(r),
              employeeCode: meta?.employeeCode ?? '',
              displayName: meta?.displayName ?? '',
            };
          }),
          nextCursor: page.nextCursor,
        };
      },
      listAllForExport: async (companyId, sessionId) => {
        const rows = await tx.safetyTvtExpectation.findMany({
          where: {
            companyId,
            sessionId,
            employee: {
              labourEngagements: {
                some: { companyId },
              },
            },
          },
          orderBy: [{ expected: 'desc' }, { id: 'asc' }],
          take: 5000,
        });
        const empIds = [...new Set(rows.map((r) => r.employeeId))];
        if (empIds.length === 0) return [];
        const [info, cards] = await Promise.all([
          tx.employee.findMany({
            where: { companyId, id: { in: empIds } },
            select: { id: true, employeeCode: true, displayName: true },
          }),
          tx.labourCard.findMany({
            where: { companyId, employeeId: { in: empIds }, status: 'ACTIVE' },
            select: { employeeId: true, cardSerialNo: true },
          }),
        ]);
        const infoMap = new Map(info.map((r) => [r.id, r]));
        const cardMap = new Map(cards.map((c) => [c.employeeId, c.cardSerialNo]));
        return rows.map((r): TvtRosterEntry => {
          const meta = infoMap.get(r.employeeId);
          return {
            ...toExpectation(r),
            employeeCode: meta?.employeeCode ?? '',
            displayName: meta?.displayName ?? '',
            labourId: cardMap.get(r.employeeId) ?? null,
          };
        });
      },
      countsForSessions: async (companyId, sessionIds) => {
        const map = new Map<
          string,
          { total: number; pending: number; present: number; absent: number }
        >();
        if (sessionIds.length === 0) return map;
        const grouped = await tx.safetyTvtExpectation.groupBy({
          by: ['sessionId', 'status'],
          where: { companyId, sessionId: { in: [...sessionIds] } },
          _count: { _all: true },
        });
        for (const g of grouped) {
          let entry = map.get(g.sessionId);
          if (entry === undefined) {
            entry = { total: 0, pending: 0, present: 0, absent: 0 };
            map.set(g.sessionId, entry);
          }
          const n = g._count._all;
          entry.total += n;
          if (g.status === 'PENDING') entry.pending = n;
          else if (g.status === 'PRESENT') entry.present = n;
          else entry.absent = n;
        }
        return map;
      },
      counts: async (companyId, sessionId) => {
        const grouped = await tx.safetyTvtExpectation.groupBy({
          by: ['status'],
          where: {
            companyId,
            sessionId,
            employee: {
              labourEngagements: {
                some: { companyId },
              },
            },
          },
          _count: { _all: true },
        });
        const out = { total: 0, pending: 0, present: 0, absent: 0 };
        for (const g of grouped) {
          const n = g._count._all;
          out.total += n;
          if (g.status === 'PENDING') out.pending = n;
          else if (g.status === 'PRESENT') out.present = n;
          else out.absent = n;
        }
        return out;
      },
      findByEmployee: async (companyId, sessionId, employeeId) => {
        const row = await tx.safetyTvtExpectation.findFirst({
          where: { companyId, sessionId, employeeId },
        });
        return row === null ? null : toExpectation(row);
      },
      findById: async (companyId, id) => {
        const row = await tx.safetyTvtExpectation.findFirst({ where: { id, companyId } });
        return row === null ? null : toExpectation(row);
      },
      findForEmployees: async (companyId, sessionId, employeeIds) => {
        const map = new Map<string, TvtExpectation>();
        if (employeeIds.length === 0) return map;
        const rows = await tx.safetyTvtExpectation.findMany({
          where: { companyId, sessionId, employeeId: { in: employeeIds } },
        });
        for (const r of rows) map.set(r.employeeId, toExpectation(r));
        return map;
      },
      markPresent: async (companyId, sessionId, employeeIds, mark) => {
        if (employeeIds.length === 0) return [];
        const pending = await tx.safetyTvtExpectation.findMany({
          where: { companyId, sessionId, employeeId: { in: employeeIds }, status: 'PENDING' },
          select: { id: true, employeeId: true },
        });
        if (pending.length === 0) return [];
        await tx.safetyTvtExpectation.updateMany({
          where: { id: { in: pending.map((r) => r.id) }, status: 'PENDING' },
          data: {
            status: 'PRESENT',
            method: mark.method,
            markedAt: mark.markedAt,
            markedByPrincipalId: mark.markedByPrincipalId,
            version: { increment: 1 },
          },
        });
        return pending.map((r) => r.employeeId);
      },
      createMarked: async (companyId, sessionId, employeeIds, mark) => {
        if (employeeIds.length === 0) return;
        await tx.safetyTvtExpectation.createMany({
          data: employeeIds.map((employeeId) => ({
            id: randomUUID(),
            companyId,
            sessionId,
            employeeId,
            expected: false,
            status: 'PRESENT',
            method: mark.method,
            markedAt: mark.markedAt,
            markedByPrincipalId: mark.markedByPrincipalId,
          })),
          skipDuplicates: true,
        });
      },
      finalizeAbsent: async (companyId, sessionId, at) => {
        const res = await tx.safetyTvtExpectation.updateMany({
          where: { companyId, sessionId, status: 'PENDING' },
          data: { status: 'ABSENT', method: 'SYSTEM', markedAt: at, version: { increment: 1 } },
        });
        return res.count;
      },
      updateStatusIfVersion: async (companyId, id, expectedVersion, data) => {
        const res = await tx.safetyTvtExpectation.updateMany({
          where: { id, companyId, version: expectedVersion },
          data: {
            status: data.status,
            method: data.method,
            markedAt: data.markedAt,
            markedByPrincipalId: data.markedByPrincipalId,
            version: { increment: 1 },
          },
        });
        if (res.count !== 1) return null;
        const row = await tx.safetyTvtExpectation.findFirst({ where: { id, companyId } });
        return row === null ? null : toExpectation(row);
      },
    },
    gateAttendees: {
      add: async (companyId, sessionId, employeeIds, attendedAt) => {
        if (employeeIds.length === 0) return;
        await tx.safetyTvtAttendee.createMany({
          data: employeeIds.map((employeeId) => ({
            id: randomUUID(),
            companyId,
            sessionId,
            employeeId,
            attendedAt,
          })),
          skipDuplicates: true,
        });
      },
      remove: async (companyId, sessionId, employeeIds) => {
        if (employeeIds.length === 0) return 0;
        const res = await tx.safetyTvtAttendee.deleteMany({
          where: { companyId, sessionId, employeeId: { in: employeeIds } },
        });
        return res.count;
      },
    },
    workAttendance: {
      autoPunchInLabours: async ({
        companyId,
        siteId,
        projectId,
        businessDate,
        employeeIds,
        punchInAt,
        supervisorEmployeeId,
      }) => {
        if (employeeIds.length === 0) return 0;
        const labourRows = await tx.labourEngagement.findMany({
          where: {
            companyId,
            siteId,
            status: 'ACTIVE',
            employeeId: { in: [...employeeIds] },
            employee: { status: 'ACTIVE' },
          },
          select: { employeeId: true },
          distinct: ['employeeId'],
        });
        const labourIds = labourRows.map((r) => r.employeeId);
        if (labourIds.length === 0) return 0;

        const [policies, existing] = await Promise.all([
          tx.attendancePolicy.findMany({
            where: {
              companyId,
              status: 'ACTIVE',
              OR: [
                { scope: 'SITE', siteId },
                ...(projectId !== null ? [{ scope: 'PROJECT' as const, projectId }] : []),
                { scope: 'COMPANY' },
              ],
            },
            select: { id: true, scope: true },
          }),
          tx.attendanceSession.findMany({
            where: {
              companyId,
              employeeId: { in: labourIds },
              OR: [
                { status: 'IN_PROGRESS' },
                { businessDate, status: { not: 'REJECTED' } },
              ],
            },
            select: { employeeId: true },
          }),
        ]);

        const skipSet = new Set(existing.map((e) => e.employeeId));
        const toCreate = labourIds.filter((id) => !skipSet.has(id));
        if (toCreate.length === 0) return 0;

        const policy =
          policies.find((p) => p.scope === 'SITE') ??
          policies.find((p) => p.scope === 'PROJECT') ??
          policies.find((p) => p.scope === 'COMPANY') ??
          (await tx.attendancePolicy.create({
            data: {
              companyId,
              scope: 'COMPANY',
              name: 'Company Default Policy',
            },
            select: { id: true, scope: true },
          }));

        await tx.attendanceSession.createMany({
          data: toCreate.map((employeeId) => ({
            id: randomUUID(),
            companyId,
            employeeId,
            siteId,
            policyId: policy.id,
            businessDate,
            status: 'IN_PROGRESS',
            source: 'SUPERVISOR_KIOSK',
            punchInAt,
            punchInWithinGeofence: true,
            punchInRemarks: 'Auto-punched in via TVT attendance',
            punchInSupervisorId: supervisorEmployeeId,
          })),
        });
        return toCreate.length;
      },
    },
    corrections: {
      create: async (data) => {
        const row = await tx.safetyTvtCorrection.create({ data });
        return row;
      },
      list: async (companyId, sessionId) => {
        const rows = await tx.safetyTvtCorrection.findMany({
          where: { companyId, sessionId },
          orderBy: { createdAt: 'asc' },
        });
        return rows;
      },
    },
    reminderDispatches: {
      claim: async (data) => {
        try {
          await tx.safetyTvtReminderDispatch.create({
            data: {
              companyId: data.companyId,
              sessionId: data.sessionId,
              offsetMinutes: data.offsetMinutes,
              dueAt: data.dueAt,
              status: data.status,
              recipientCount: data.recipientCount,
            },
          });
          return 'CLAIMED';
        } catch (err) {
          if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
            return 'DUPLICATE';
          }
          throw err;
        }
      },
      list: async (companyId, sessionId) => {
        const rows = await tx.safetyTvtReminderDispatch.findMany({
          where: { companyId, sessionId },
          orderBy: { offsetMinutes: 'desc' },
        });
        return rows.map((r) => ({
          id: r.id,
          sessionId: r.sessionId,
          offsetMinutes: r.offsetMinutes,
          dueAt: r.dueAt,
          status: r.status,
          recipientCount: r.recipientCount,
          dispatchedAt: r.dispatchedAt,
        }));
      },
    },
    recipients: {
      resolveSessionPrincipalIds: async (companyId, sessionId, siteId, at) => {
        const ids = new Set<string>();
        const principalActive = {
          principalId: { not: null },
          principal: { status: 'ACTIVE' },
        } as const;
        // (1) Rostered attendees who hold a login account. Account-less
        // labourers have principalId = null and are correctly excluded —
        // they cannot receive per-user in-app or email notifications.
        const attendees = await tx.employee.findMany({
          where: {
            companyId,
            status: 'ACTIVE',
            ...principalActive,
            safetyTvtExpectations: { some: { companyId, sessionId } },
          },
          select: { principalId: true },
        });
        for (const e of attendees) {
          if (e.principalId !== null) ids.add(e.principalId);
        }
        // (2) Engagement supervisors working at the session site.
        const supervisors = await tx.labourEngagement.findMany({
          where: {
            companyId,
            siteId,
            status: 'ACTIVE',
            supervisorEmployeeId: { not: null },
            supervisor: principalActive,
          },
          select: { supervisor: { select: { principalId: true } } },
        });
        for (const s of supervisors) {
          if (s.supervisor?.principalId) ids.add(s.supervisor.principalId);
        }
        // (3) Active members of departments bound to the session site —
        // covers site-department safety staff who hold accounts.
        const members = await tx.employee.findMany({
          where: {
            companyId,
            status: 'ACTIVE',
            ...principalActive,
            memberships: {
              some: {
                companyId,
                endedAt: null,
                OR: [{ suspendUntil: null }, { suspendUntil: { lte: at } }],
                department: { companyId, status: 'ACTIVE', siteId },
              },
            },
          },
          select: { principalId: true },
        });
        for (const m of members) {
          if (m.principalId !== null) ids.add(m.principalId);
        }
        return [...ids];
      },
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
            },
          },
        });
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
      listLeadershipPrincipalIds: async (companyId, scope, at) => {
        const rows = await tx.roleAssignment.findMany({
          where: {
            companyId,
            revokedAt: null,
            AND: [
              { OR: [{ effectiveFrom: null }, { effectiveFrom: { lte: at } }] },
              { OR: [{ effectiveTo: null }, { effectiveTo: { gt: at } }] },
            ],
            role: { key: { in: ['PROJECT_DIRECTOR', 'PROJECT_INCHARGE'] } },
            OR: [
              { scopeType: 'COMPANY' },
              { scopeType: 'HEAD_OFFICE' },
              { scopeType: 'SITE', siteId: scope.siteId },
              ...(scope.projectId !== null
                ? [{ scopeType: 'PROJECT' as const, projectId: scope.projectId }]
                : []),
            ],
          },
          select: { principalId: true },
          distinct: ['principalId'],
        });
        return rows.map((r) => r.principalId);
      },
    },
    assignments: {
      create: async (data) => {
        const row = await tx.safetyTvtSessionAssignment.create({
          data: {
            id: randomUUID(),
            companyId: data.companyId,
            sessionId: data.sessionId,
            action: data.action,
            fromEmployeeId: data.fromEmployeeId,
            toEmployeeId: data.toEmployeeId,
            reason: data.reason,
            actorPrincipalId: data.actorPrincipalId,
          },
        });
        return toAssignment(row);
      },
      list: async (companyId, sessionId) => {
        const rows = await tx.safetyTvtSessionAssignment.findMany({
          where: { companyId, sessionId },
          orderBy: { createdAt: 'asc' },
        });
        return rows.map(toAssignment);
      },
    },
    audit: {
      record: async (entry) =>
        tx.auditLog.create({ data: entry as unknown as Prisma.AuditLogCreateInput }),
    },
  };
}

export class PrismaTvtUnitOfWork implements TvtUnitOfWork {
  constructor(private readonly prisma: PrismaClient) {}

  async run<T>(fn: (repos: TvtRepos) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(async (tx) => fn(buildRepos(tx)));
  }
}
