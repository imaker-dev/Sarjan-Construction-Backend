import type { PrismaClient } from '@prisma/client';
import { getBusinessDate, resolveShiftWindow } from './types.js';
import type { ScheduleResolver } from './service.js';
import type { DayClassification } from '../schedule/classify.js';
import { channelFor, realtimeMessage } from '../notification/service.js';
import {
  EVT_ATTENDANCE_CLOCK_IN_REMINDER,
  type NotificationPublisher,
} from '../notification/types.js';

export type ClockInReminderReason =
  | 'CLOCK_IN_MISSING'
  | 'ACTIVE_SESSION'
  | 'ALREADY_CLOCKED_IN_TODAY'
  | 'BEFORE_SHIFT_START'
  | 'WEEKLY_OFF'
  | 'HOLIDAY'
  | 'ON_LEAVE'
  | 'NOT_APPLICABLE';

export interface ClockInReminderStatus {
  required: boolean;
  businessDate: string | null;
  reason: ClockInReminderReason;
  shiftStartAt: string | null;
  siteId: string | null;
  headOfficeId: string | null;
  message: string | null;
}

const NOT_APPLICABLE: ClockInReminderStatus = {
  required: false,
  businessDate: null,
  reason: 'NOT_APPLICABLE',
  shiftStartAt: null,
  siteId: null,
  headOfficeId: null,
  message: null,
};

const REMINDER_MESSAGE =
  'You have not clocked in yet for today. Please clock in to start your shift.';

/**
 * Evaluates whether an active employee has missed clocking in for today's
 * business date, and optionally persists + pushes a deduped notification
 * (at most once per employee per businessDate) over the realtime WebSocket
 * channel.
 */
export class ClockInReminderService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly deps: {
      scheduleResolver?: ScheduleResolver;
      publisher?: NotificationPublisher;
      now?: () => Date;
    } = {},
  ) {}

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  async evaluate(
    principalId: string,
    opts: { emitNotification?: boolean } = {},
  ): Promise<ClockInReminderStatus> {
    const now = this.now();
    const principal = await this.prisma.principal.findFirst({
      where: { id: principalId, status: 'ACTIVE', type: 'USER' },
      select: {
        id: true,
        roleAssignments: {
          where: { revokedAt: null },
          select: { role: { select: { key: true } } },
        },
        employees: {
          where: { status: 'ACTIVE', company: { status: 'ACTIVE', isPlatform: false } },
          take: 1,
          select: {
            id: true,
            companyId: true,
            memberships: {
              where: {
                startedAt: { lte: now },
                OR: [{ endedAt: null }, { endedAt: { gt: now } }],
              },
              orderBy: [{ isPrimary: 'desc' }, { startedAt: 'desc' }],
              select: {
                department: {
                  select: {
                    scopeType: true,
                    siteId: true,
                    baseHeadOfficeId: true,
                    site: { select: { timezone: true } },
                    baseHeadOffice: { select: { timezone: true } },
                  },
                },
              },
            },
          },
        },
      },
    });

    const emp = principal?.employees[0];
    if (!principal || !emp) return NOT_APPLICABLE;

    const roles = principal.roleAssignments.map((r) => r.role.key);
    if (roles.includes('COMPANY_OWNER')) return NOT_APPLICABLE;

    const primaryLoc =
      emp.memberships.find(
        (m) => m.department.siteId !== null || m.department.baseHeadOfficeId !== null,
      )?.department ?? emp.memberships[0]?.department;

    const siteId = primaryLoc?.siteId ?? null;
    const headOfficeId = siteId === null ? (primaryLoc?.baseHeadOfficeId ?? null) : null;

    // Resolve policy anchor (8 AM - 8 AM construction cycle by default).
    const policy = await this.prisma.attendancePolicy.findFirst({
      where: {
        companyId: emp.companyId,
        status: 'ACTIVE',
        OR: [
          { scope: 'EMPLOYEE', employeeId: emp.id },
          ...(siteId !== null ? [{ scope: 'SITE' as const, siteId }] : []),
          { scope: 'COMPANY' },
        ],
      },
      orderBy: { createdAt: 'desc' },
      select: { dayStartHour: true, dayStartMinute: true },
    });
    const dayStartHour = policy?.dayStartHour ?? 8;
    const dayStartMinute = policy?.dayStartMinute ?? 0;

    let timezone =
      primaryLoc?.site?.timezone ?? primaryLoc?.baseHeadOffice?.timezone ?? 'Asia/Kolkata';
    let shiftStartAt: string | null = null;

    const schedule = this.deps.scheduleResolver
      ? await this.deps.scheduleResolver.resolveForEmployee(emp.companyId, emp.id, now)
      : null;

    if (schedule !== null) {
      timezone = schedule.revision.timezone || timezone;
      const businessDate = getBusinessDate(now, timezone, dayStartHour, dayStartMinute);
      const dayClass = (schedule as { classification?: { day?: DayClassification } }).classification
        ?.day;

      if (dayClass === 'HOLIDAY') {
        return {
          required: false,
          businessDate,
          reason: 'HOLIDAY',
          shiftStartAt: null,
          siteId,
          headOfficeId,
          message: null,
        };
      }
      if (dayClass === 'WEEKLY_OFF') {
        return {
          required: false,
          businessDate,
          reason: 'WEEKLY_OFF',
          shiftStartAt: null,
          siteId,
          headOfficeId,
          message: null,
        };
      }
      if (
        schedule.revision.scheduledStartMins != null &&
        schedule.revision.scheduledEndMins != null
      ) {
        const win = resolveShiftWindow(
          now,
          schedule.revision.scheduledStartMins,
          schedule.revision.scheduledEndMins,
          timezone,
        );
        shiftStartAt = win.scheduledStartAt.toISOString();
        if (now.getTime() < win.scheduledStartAt.getTime()) {
          return {
            required: false,
            businessDate,
            reason: 'BEFORE_SHIFT_START',
            shiftStartAt,
            siteId,
            headOfficeId,
            message: null,
          };
        }
      }
      return this.finishCheck(
        emp.companyId,
        emp.id,
        principal.id,
        businessDate,
        shiftStartAt,
        siteId,
        headOfficeId,
        now,
        opts.emitNotification === true,
      );
    }

    const businessDate = getBusinessDate(now, timezone, dayStartHour, dayStartMinute);
    return this.finishCheck(
      emp.companyId,
      emp.id,
      principal.id,
      businessDate,
      shiftStartAt,
      siteId,
      headOfficeId,
      now,
      opts.emitNotification === true,
    );
  }

  private async finishCheck(
    companyId: string,
    employeeId: string,
    principalId: string,
    businessDate: string,
    shiftStartAt: string | null,
    siteId: string | null,
    headOfficeId: string | null,
    now: Date,
    emitNotification: boolean,
  ): Promise<ClockInReminderStatus> {
    const bizDateObj = new Date(`${businessDate}T00:00:00.000Z`);

    const [approvedLeave, existingSession] = await Promise.all([
      this.prisma.leaveRequest.findFirst({
        where: {
          companyId,
          employeeId,
          status: 'APPROVED',
          startDate: { lte: bizDateObj },
          endDate: { gte: bizDateObj },
        },
        select: { id: true },
      }),
      this.prisma.attendanceSession.findFirst({
        where: { companyId, employeeId, businessDate },
        orderBy: { punchInAt: 'desc' },
        select: { id: true, status: true },
      }),
    ]);

    if (approvedLeave !== null) {
      return {
        required: false,
        businessDate,
        reason: 'ON_LEAVE',
        shiftStartAt,
        siteId,
        headOfficeId,
        message: null,
      };
    }

    if (existingSession !== null) {
      return {
        required: false,
        businessDate,
        reason:
          existingSession.status === 'IN_PROGRESS' ? 'ACTIVE_SESSION' : 'ALREADY_CLOCKED_IN_TODAY',
        shiftStartAt,
        siteId,
        headOfficeId,
        message: null,
      };
    }

    if (emitNotification) {
      await this.ensureAndPublishNotification(
        companyId,
        principalId,
        employeeId,
        businessDate,
        now,
      );
    }

    return {
      required: true,
      businessDate,
      reason: 'CLOCK_IN_MISSING',
      shiftStartAt,
      siteId,
      headOfficeId,
      message: REMINDER_MESSAGE,
    };
  }

  private async ensureAndPublishNotification(
    companyId: string,
    principalId: string,
    employeeId: string,
    businessDate: string,
    now: Date,
  ) {
    const eventKey = `clockin-reminder:${employeeId}:${businessDate}`;
    const existing = await this.prisma.notification.findFirst({
      where: { companyId, recipientPrincipalId: principalId, eventKey },
    });
    if (existing !== null) return existing;

    try {
      const created = await this.prisma.notification.create({
        data: {
          companyId,
          recipientPrincipalId: principalId,
          eventType: EVT_ATTENDANCE_CLOCK_IN_REMINDER,
          title: `Clock-in reminder (${businessDate}): please clock in to start your shift`,
          body: REMINDER_MESSAGE,
          resourceType: 'ATTENDANCE',
          resourceId: employeeId,
          eventKey,
          publishedAt: now,
        },
      });
      if (this.deps.publisher) {
        await this.deps.publisher
          .publish(channelFor(companyId, principalId), realtimeMessage(created))
          .catch(() => undefined);
      }
      return created;
    } catch (err) {
      if ((err as { code?: string }).code === 'P2002') {
        return this.prisma.notification.findFirst({
          where: { companyId, recipientPrincipalId: principalId, eventKey },
        });
      }
      throw err;
    }
  }

  /**
   * Called when a user connects to GET /api/v1/notifications/stream.
   * Ensures any pending clock-in reminder for today is pushed directly to
   * the newly connected socket (covering the post-login WS connect race).
   */
  async pushPendingOnSocketConnect(
    binding: { companyId: string; principalId: string },
    send: (payload: string) => void,
  ): Promise<void> {
    const status = await this.evaluate(binding.principalId, { emitNotification: false });
    if (!status.required || status.businessDate === null) return;

    const emp = await this.prisma.employee.findFirst({
      where: { principalId: binding.principalId, companyId: binding.companyId, status: 'ACTIVE' },
      select: { id: true },
    });
    if (!emp) return;

    const notif = await this.ensureAndPublishNotification(
      binding.companyId,
      binding.principalId,
      emp.id,
      status.businessDate,
      this.now(),
    );
    if (notif?.readAt === null) {
      send(realtimeMessage(notif));
    }
  }
}
