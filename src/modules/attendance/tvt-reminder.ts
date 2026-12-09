import { randomUUID } from 'node:crypto';
import {
  Prisma,
  type DepartmentCategory,
  type PrismaClient,
  type TvtReminder,
  type TvtReminderDispatchStatus,
  type TvtReminderScheduleType,
  type TvtReminderStatus,
} from '@prisma/client';
import type { FastifyRequest } from 'fastify';
import { ConflictError, DomainValidationError, NotFoundError } from '../../common/errors/app-error.js';
import type { ScopeTarget } from '../access-control/service.js';
import { auditEntry } from '../organization/service.js';
import type { ActorContext, AuditRecord } from '../organization/types.js';
const ATTENDANCE_MANAGE = 'ATTENDANCE_MANAGE';
const ATTENDANCE_READ = 'ATTENDANCE_READ';
const ATTENDANCE_RECORD = 'ATTENDANCE_RECORD';

export interface TvtReminderAuthorizer {
  hasPermission(principalId: string, permissionKey: string, target: ScopeTarget): Promise<boolean>;
  assertPermission(principalId: string, permissionKey: string, target: ScopeTarget): Promise<void>;
  resolveReadableScopes(
    principalId: string,
    permissionKey: string,
    companyId: string,
  ): Promise<{
    companyWide: boolean;
    headOfficeIds: string[];
    projectIds: string[];
    siteIds: string[];
  } | null>;
}

export interface CreateTvtReminderInput {
  siteId: string;
  title: string;
  notes?: string;
  scheduleType?: TvtReminderScheduleType;
  scheduledDate?: string;
  daysOfWeek?: number[];
  tvtTime: string;
  leadMinutes?: number;
  timezone?: string;
  targetDepartmentCategories?: DepartmentCategory[];
  targetRoleKeys?: string[];
  targetEmployeeIds?: string[];
}

export interface UpdateTvtReminderInput {
  title?: string;
  notes?: string | null;
  scheduleType?: TvtReminderScheduleType;
  scheduledDate?: string | null;
  daysOfWeek?: number[];
  tvtTime?: string;
  leadMinutes?: number;
  timezone?: string;
  targetDepartmentCategories?: DepartmentCategory[];
  targetRoleKeys?: string[];
  targetEmployeeIds?: string[];
  status?: TvtReminderStatus;
  expectedVersion: number;
}

export interface ListTvtRemindersFilter {
  siteId?: string;
  status?: TvtReminderStatus;
  limit?: number;
}

export interface TvtReminderRepos {
  sites: {
    findById(
      companyId: string,
      siteId: string,
    ): Promise<{ id: string; projectId: string; name: string; status: string } | null>;
  };
  reminders: {
    create(data: Record<string, unknown>): Promise<TvtReminder>;
    findById(companyId: string, id: string): Promise<TvtReminder | null>;
    list(
      companyId: string,
      filter: { siteId?: string; projectIds?: string[]; siteIds?: string[]; status?: TvtReminderStatus; limit: number },
    ): Promise<TvtReminder[]>;
    listAllActive(): Promise<TvtReminder[]>;
    updateIfVersion(
      companyId: string,
      id: string,
      expectedVersion: number,
      data: Record<string, unknown>,
    ): Promise<TvtReminder | null>;
  };
  dispatches: {
    exists(reminderId: string, businessDate: string): Promise<boolean>;
    create(data: {
      companyId: string;
      reminderId: string;
      businessDate: string;
      status: TvtReminderDispatchStatus;
      recipientCount: number;
    }): Promise<void>;
  };
  holidays: {
    existsActiveOnDate(companyId: string, date: string): Promise<boolean>;
  };
  tvtSessions: {
    existsForSiteOnDate(companyId: string, siteId: string, businessDate: string): Promise<boolean>;
  };
  recipients: {
    resolvePrincipalIds(params: {
      companyId: string;
      projectId: string;
      siteId: string;
      departmentCategories: readonly DepartmentCategory[];
      roleKeys: readonly string[];
      employeeIds: readonly string[];
      at: Date;
    }): Promise<string[]>;
  };
  outbox: {
    record(entry: {
      companyId: string;
      eventType: string;
      aggregateType: string;
      aggregateId: string;
      eventKey: string;
      recipientPrincipalIds: string[];
      summary: Record<string, string>;
    }): Promise<void>;
  };
  audit: {
    record(entry: AuditRecord): Promise<unknown>;
  };
}

export interface TvtReminderUnitOfWork {
  run<T>(fn: (repos: TvtReminderRepos) => Promise<T>): Promise<T>;
}

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function parseTimeToMinutes(hhmm: string): number {
  const m = HHMM_RE.exec(hhmm);
  if (!m) {
    throw new DomainValidationError('TVT_VALIDATION_ERROR', 'tvtTime must be HH:mm (24h)');
  }
  return Number(m[1]) * 60 + Number(m[2]);
}

export function getZonedDateTimeParts(
  now: Date,
  timeZone: string,
): { businessDate: string; minutesOfDay: number; isoWeekday: number } {
  const tz = timeZone && timeZone.trim().length > 0 ? timeZone : 'Asia/Kolkata';
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    weekday: 'short',
  });
  const parts = fmt.formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  const year = get('year');
  const month = get('month');
  const day = get('day');
  const hour = Number(get('hour')) % 24;
  const minute = Number(get('minute'));
  const wdMap: Record<string, number> = {
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
    Sun: 7,
  };
  const isoWeekday = wdMap[get('weekday')] ?? 1;
  return {
    businessDate: `${year}-${month}-${day}`,
    minutesOfDay: hour * 60 + minute,
    isoWeekday,
  };
}

export class TvtReminderService {
  constructor(
    private readonly uow: TvtReminderUnitOfWork,
    private readonly authorizer: TvtReminderAuthorizer,
  ) {}

  private async assertSiteWritePermission(
    principalId: string,
    companyId: string,
    siteId: string,
  ): Promise<void> {
    const target: ScopeTarget = { companyId, scopeType: 'SITE', scopeId: siteId };
    const canManage = await this.authorizer.hasPermission(principalId, ATTENDANCE_MANAGE, target);
    if (canManage) return;
    await this.authorizer.assertPermission(principalId, ATTENDANCE_RECORD, target);
  }

  async createReminder(
    actor: ActorContext,
    companyId: string,
    input: CreateTvtReminderInput,
  ): Promise<TvtReminder> {
    parseTimeToMinutes(input.tvtTime);
    const scheduleType = input.scheduleType ?? 'RECURRING_DAILY';
    if (scheduleType === 'ONE_TIME') {
      if (!input.scheduledDate || !DATE_RE.test(input.scheduledDate)) {
        throw new DomainValidationError(
          'TVT_VALIDATION_ERROR',
          'scheduledDate (YYYY-MM-DD) is required for ONE_TIME reminders',
        );
      }
    }
    const leadMinutes = input.leadMinutes ?? 15;
    if (leadMinutes < 5 || leadMinutes > 120) {
      throw new DomainValidationError('TVT_VALIDATION_ERROR', 'leadMinutes must be between 5 and 120');
    }
    await this.assertSiteWritePermission(actor.actorId, companyId, input.siteId);

    return this.uow.run(async (repos) => {
      const site = await repos.sites.findById(companyId, input.siteId);
      if (!site) throw new NotFoundError('Site not found');

      const created = await repos.reminders.create({
        companyId,
        projectId: site.projectId,
        siteId: site.id,
        title: input.title.trim(),
        ...(input.notes !== undefined ? { notes: input.notes.trim() } : {}),
        scheduleType,
        ...(input.scheduledDate !== undefined ? { scheduledDate: input.scheduledDate } : {}),
        daysOfWeek: input.daysOfWeek ?? [1, 2, 3, 4, 5, 6],
        tvtTime: input.tvtTime,
        leadMinutes,
        timezone: input.timezone ?? 'Asia/Kolkata',
        targetDepartmentCategories: input.targetDepartmentCategories ?? ['SAFETY'],
        targetRoleKeys: input.targetRoleKeys ?? ['SITE_ENGINEER'],
        targetEmployeeIds: input.targetEmployeeIds ?? [],
        createdByPrincipalId: actor.actorId,
      });

      await repos.audit.record(
        auditEntry(actor, {
          action: 'TVT_REMINDER_CREATED',
          entityType: 'TVT_REMINDER',
          entityId: created.id,
          companyId,
          statusAfter: created.status,
        }),
      );
      return created;
    });
  }

  async listReminders(
    actor: ActorContext,
    companyId: string,
    filter: ListTvtRemindersFilter,
  ): Promise<TvtReminder[]> {
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 100);
    if (filter.siteId) {
      await this.authorizer.assertPermission(actor.actorId, ATTENDANCE_READ, {
        companyId,
        scopeType: 'SITE',
        scopeId: filter.siteId,
      });
      const siteId = filter.siteId;
      return this.uow.run((repos) =>
        repos.reminders.list(companyId, {
          siteId,
          ...(filter.status ? { status: filter.status } : {}),
          limit,
        }),
      );
    }
    const scopes = await this.authorizer.resolveReadableScopes(
      actor.actorId,
      ATTENDANCE_READ,
      companyId,
    );
    if (!scopes) return [];
    return this.uow.run((repos) =>
      repos.reminders.list(companyId, {
        ...(scopes.companyWide
          ? {}
          : { projectIds: scopes.projectIds, siteIds: scopes.siteIds }),
        ...(filter.status ? { status: filter.status } : {}),
        limit,
      }),
    );
  }

  async updateReminder(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: UpdateTvtReminderInput,
  ): Promise<TvtReminder> {
    if (input.tvtTime !== undefined) parseTimeToMinutes(input.tvtTime);
    if (input.leadMinutes !== undefined && (input.leadMinutes < 5 || input.leadMinutes > 120)) {
      throw new DomainValidationError('TVT_VALIDATION_ERROR', 'leadMinutes must be between 5 and 120');
    }
    return this.uow.run(async (repos) => {
      const existing = await repos.reminders.findById(companyId, id);
      if (!existing) throw new NotFoundError('TVT reminder not found');
      await this.assertSiteWritePermission(actor.actorId, companyId, existing.siteId);

      const data: Record<string, unknown> = {};
      if (input.title !== undefined) data.title = input.title.trim();
      if (input.notes !== undefined) data.notes = input.notes === null ? null : input.notes.trim();
      if (input.scheduleType !== undefined) data.scheduleType = input.scheduleType;
      if (input.scheduledDate !== undefined) data.scheduledDate = input.scheduledDate;
      if (input.daysOfWeek !== undefined) data.daysOfWeek = input.daysOfWeek;
      if (input.tvtTime !== undefined) data.tvtTime = input.tvtTime;
      if (input.leadMinutes !== undefined) data.leadMinutes = input.leadMinutes;
      if (input.timezone !== undefined) data.timezone = input.timezone;
      if (input.targetDepartmentCategories !== undefined) {
        data.targetDepartmentCategories = input.targetDepartmentCategories;
      }
      if (input.targetRoleKeys !== undefined) data.targetRoleKeys = input.targetRoleKeys;
      if (input.targetEmployeeIds !== undefined) data.targetEmployeeIds = input.targetEmployeeIds;
      if (input.status !== undefined) data.status = input.status;

      const updated = await repos.reminders.updateIfVersion(
        companyId,
        id,
        input.expectedVersion,
        data,
      );
      if (!updated) throw new ConflictError('CONFLICT', 'TVT reminder was modified concurrently');

      await repos.audit.record(
        auditEntry(actor, {
          action: 'TVT_REMINDER_UPDATED',
          entityType: 'TVT_REMINDER',
          entityId: id,
          companyId,
          statusBefore: existing.status,
          statusAfter: updated.status,
        }),
      );
      return updated;
    });
  }

  /** Called every 60s by AttendanceWorker — dispatches due reminders once per date. */
  async processDueTvtReminders(now = new Date()): Promise<{ sent: number; skipped: number }> {
    let sent = 0;
    let skipped = 0;
    const activeReminders = await this.uow.run((repos) => repos.reminders.listAllActive());

    for (const reminder of activeReminders) {
      const { businessDate, minutesOfDay, isoWeekday } = getZonedDateTimeParts(
        now,
        reminder.timezone,
      );

      if (reminder.scheduleType === 'ONE_TIME') {
        if (reminder.scheduledDate !== businessDate) continue;
      } else if (!reminder.daysOfWeek.includes(isoWeekday)) {
        continue;
      }

      const tvtMins = parseTimeToMinutes(reminder.tvtTime);
      const triggerMins = Math.max(0, tvtMins - reminder.leadMinutes);
      if (minutesOfDay < triggerMins || minutesOfDay > tvtMins) {
        continue;
      }

      const outcome = await this.uow.run(async (repos) => {
        const already = await repos.dispatches.exists(reminder.id, businessDate);
        if (already) return 'ALREADY' as const;

        const site = await repos.sites.findById(reminder.companyId, reminder.siteId);
        if (site?.status !== 'ACTIVE') {
          await repos.dispatches.create({
            companyId: reminder.companyId,
            reminderId: reminder.id,
            businessDate,
            status: 'SKIPPED_INACTIVE_SITE',
            recipientCount: 0,
          });
          return 'SKIPPED' as const;
        }

        const isHoliday = await repos.holidays.existsActiveOnDate(reminder.companyId, businessDate);
        if (isHoliday) {
          await repos.dispatches.create({
            companyId: reminder.companyId,
            reminderId: reminder.id,
            businessDate,
            status: 'SKIPPED_HOLIDAY',
            recipientCount: 0,
          });
          return 'SKIPPED' as const;
        }

        const tvtLogged = await repos.tvtSessions.existsForSiteOnDate(
          reminder.companyId,
          reminder.siteId,
          businessDate,
        );
        if (tvtLogged) {
          await repos.dispatches.create({
            companyId: reminder.companyId,
            reminderId: reminder.id,
            businessDate,
            status: 'SKIPPED_TVT_LOGGED',
            recipientCount: 0,
          });
          return 'SKIPPED' as const;
        }

        const recipientPrincipalIds = await repos.recipients.resolvePrincipalIds({
          companyId: reminder.companyId,
          projectId: reminder.projectId,
          siteId: reminder.siteId,
          departmentCategories: reminder.targetDepartmentCategories,
          roleKeys: reminder.targetRoleKeys,
          employeeIds: reminder.targetEmployeeIds,
          at: now,
        });

        await repos.dispatches.create({
          companyId: reminder.companyId,
          reminderId: reminder.id,
          businessDate,
          status: 'SENT',
          recipientCount: recipientPrincipalIds.length,
        });

        await repos.reminders.updateIfVersion(reminder.companyId, reminder.id, reminder.version, {
          lastDispatchedDate: businessDate,
          ...(reminder.scheduleType === 'ONE_TIME' ? { status: 'COMPLETED' } : {}),
        });

        if (recipientPrincipalIds.length > 0) {
          await repos.outbox.record({
            companyId: reminder.companyId,
            eventType: 'TVT_REMINDER_DUE',
            aggregateType: 'TVT_REMINDER',
            aggregateId: reminder.id,
            eventKey: randomUUID(),
            recipientPrincipalIds,
            summary: {
              title: reminder.title,
              siteName: site.name,
              tvtTime: reminder.tvtTime,
              leadMinutes: String(reminder.leadMinutes),
              businessDate,
            },
          });
        }
        return 'SENT' as const;
      });

      if (outcome === 'SENT') sent += 1;
      else if (outcome === 'SKIPPED') skipped += 1;
    }

    return { sent, skipped };
  }
}

export class PrismaTvtReminderUnitOfWork implements TvtReminderUnitOfWork {
  constructor(private readonly prisma: PrismaClient) {}

  run<T>(fn: (repos: TvtReminderRepos) => Promise<T>): Promise<T> {
    return this.prisma.$transaction((tx) =>
      fn({
        sites: {
          findById: (companyId, siteId) =>
            tx.site.findFirst({
              where: { id: siteId, companyId },
              select: { id: true, projectId: true, name: true, status: true },
            }),
        },
        reminders: {
          create: (data) =>
            tx.tvtReminder.create({ data: data as Prisma.TvtReminderUncheckedCreateInput }),
          findById: (companyId, id) => tx.tvtReminder.findFirst({ where: { id, companyId } }),
          list: (companyId, filter) => {
            const where: Prisma.TvtReminderWhereInput = { companyId };
            if (filter.siteId) where.siteId = filter.siteId;
            if (filter.status) where.status = filter.status;
            if (!filter.siteId && (filter.projectIds || filter.siteIds)) {
              const or: Prisma.TvtReminderWhereInput[] = [];
              if (filter.projectIds && filter.projectIds.length > 0) {
                or.push({ projectId: { in: filter.projectIds } });
              }
              if (filter.siteIds && filter.siteIds.length > 0) {
                or.push({ siteId: { in: filter.siteIds } });
              }
              if (or.length === 0) return Promise.resolve([]);
              where.OR = or;
            }
            return tx.tvtReminder.findMany({
              where,
              orderBy: { createdAt: 'desc' },
              take: filter.limit,
            });
          },
          listAllActive: () =>
            tx.tvtReminder.findMany({
              where: { status: 'ACTIVE' },
            }),
          updateIfVersion: async (companyId, id, expectedVersion, data) => {
            const res = await tx.tvtReminder.updateMany({
              where: { id, companyId, version: expectedVersion },
              data: {
                ...data,
                version: { increment: 1 },
              },
            });
            if (res.count === 0) return null;
            return tx.tvtReminder.findFirst({ where: { id, companyId } });
          },
        },
        dispatches: {
          exists: async (reminderId, businessDate) => {
            const row = await tx.tvtReminderDispatch.findUnique({
              where: { reminderId_businessDate: { reminderId, businessDate } },
              select: { id: true },
            });
            return row !== null;
          },
          create: async (data) => {
            await tx.tvtReminderDispatch.create({ data });
          },
        },
        holidays: {
          existsActiveOnDate: async (companyId, date) => {
            const row = await tx.holiday.findFirst({
              where: { companyId, date, status: 'ACTIVE', calendar: { status: 'ACTIVE' } },
              select: { id: true },
            });
            return row !== null;
          },
        },
        tvtSessions: {
          existsForSiteOnDate: async (companyId, siteId, businessDate) => {
            const row = await tx.safetyTvtSession.findFirst({
              where: { companyId, siteId, businessDate },
              select: { id: true },
            });
            return row !== null;
          },
        },
        recipients: {
          resolvePrincipalIds: async ({
            companyId,
            projectId,
            siteId,
            departmentCategories,
            roleKeys,
            employeeIds,
            at,
          }) => {
            const ids = new Set<string>();

            if (departmentCategories.length > 0) {
              const deptMembers = await tx.employee.findMany({
                where: {
                  companyId,
                  status: 'ACTIVE',
                  principalId: { not: null },
                  principal: { status: 'ACTIVE' },
                  memberships: {
                    some: {
                      companyId,
                      endedAt: null,
                      OR: [{ suspendUntil: null }, { suspendUntil: { lte: at } }],
                      department: {
                        status: 'ACTIVE',
                        category: { in: [...departmentCategories] },
                        OR: [{ siteId }, { projectId }],
                      },
                    },
                  },
                },
                select: { principalId: true },
              });
              for (const m of deptMembers) {
                if (m.principalId) ids.add(m.principalId);
              }
            }

            if (roleKeys.length > 0) {
              const roleHolders = await tx.roleAssignment.findMany({
                where: {
                  companyId,
                  revokedAt: null,
                  effectiveFrom: { lte: at },
                  OR: [{ effectiveTo: null }, { effectiveTo: { gt: at } }],
                  role: { key: { in: [...roleKeys] } },
                  principal: { status: 'ACTIVE' },
                  AND: [
                    {
                      OR: [{ siteId }, { projectId }, { scopeType: 'COMPANY' }],
                    },
                  ],
                },
                select: { principalId: true },
              });
              for (const r of roleHolders) {
                ids.add(r.principalId);
              }
            }

            if (employeeIds.length > 0) {
              const explicit = await tx.employee.findMany({
                where: {
                  companyId,
                  id: { in: [...employeeIds] },
                  status: 'ACTIVE',
                  principalId: { not: null },
                  principal: { status: 'ACTIVE' },
                },
                select: { principalId: true },
              });
              for (const e of explicit) {
                if (e.principalId) ids.add(e.principalId);
              }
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
                },
              },
            });
          },
        },
        audit: {
          record: (entry) =>
            tx.auditLog.create({ data: entry as unknown as Prisma.AuditLogCreateInput }),
        },
      }),
    );
  }
}

export function companyIdOfReq(r: FastifyRequest): string {
  const c = r.headers['x-company-id'];
  return typeof c === 'string' ? c : '';
}
