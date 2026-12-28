import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { ClockInReminderService } from '../../../src/modules/attendance/clock-in-reminder.js';

const CID = '00000000-0000-4000-8000-0000000000c1';
const PID = '00000000-0000-4000-8000-0000000000p1';
const EID = '00000000-0000-4000-8000-0000000000e1';
const SITE_ID = '00000000-0000-4000-8000-0000000000s1';
const NID = '00000000-0000-4000-8000-0000000000n1';

// 2026-12-28T05:00:00Z = 10:30 AM IST (after 09:00 AM shift start, same businessDate 2026-12-28)
const NOW = new Date('2026-12-28T05:00:00.000Z');

function makePrisma(overrides: {
  roles?: string[];
  leave?: { id: string } | null;
  session?: { id: string; status: string } | null;
  existingNotif?: {
    id: string;
    companyId: string;
    recipientPrincipalId: string;
    eventType: string;
    title: string;
    resourceType: string;
    resourceId: string;
    readAt: Date | null;
    createdAt: Date;
  } | null;
} = {}) {
  const roles = overrides.roles ?? ['SAFETY'];
  const createdNotif = {
    id: NID,
    companyId: CID,
    recipientPrincipalId: PID,
    eventType: 'ATTENDANCE_CLOCK_IN_REMINDER',
    title: 'Clock-in reminder (2026-12-28): please clock in to start your shift',
    body: 'You have not clocked in yet for today. Please clock in to start your shift.',
    resourceType: 'ATTENDANCE',
    resourceId: EID,
    eventKey: `clockin-reminder:${EID}:2026-12-28`,
    readAt: null,
    publishedAt: NOW,
    createdAt: NOW,
  };

  return {
    principal: {
      findFirst: vi.fn().mockResolvedValue({
        id: PID,
        roleAssignments: roles.map((key) => ({ role: { key } })),
        employees: [
          {
            id: EID,
            companyId: CID,
            memberships: [
              {
                department: {
                  scopeType: 'SITE',
                  siteId: SITE_ID,
                  baseHeadOfficeId: null,
                  site: { timezone: 'Asia/Kolkata' },
                  baseHeadOffice: null,
                },
              },
            ],
          },
        ],
      }),
    },
    employee: {
      findFirst: vi.fn().mockResolvedValue({ id: EID }),
    },
    attendancePolicy: {
      findFirst: vi.fn().mockResolvedValue({ dayStartHour: 8, dayStartMinute: 0 }),
    },
    leaveRequest: {
      findFirst: vi.fn().mockResolvedValue(overrides.leave ?? null),
    },
    attendanceSession: {
      findFirst: vi.fn().mockResolvedValue(overrides.session ?? null),
    },
    notification: {
      findFirst: vi.fn().mockResolvedValue(overrides.existingNotif ?? null),
      create: vi.fn().mockResolvedValue(createdNotif),
    },
  } as unknown as PrismaClient;
}

describe('ClockInReminderService', () => {
  it('flags missing clock-in, persists deduped notification, and publishes WS event', async () => {
    const createdNotif = {
      id: NID,
      companyId: CID,
      recipientPrincipalId: PID,
      eventType: 'ATTENDANCE_CLOCK_IN_REMINDER',
      title: 'Clock-in reminder (2026-12-28): please clock in to start your shift',
      body: 'You have not clocked in yet for today. Please clock in to start your shift.',
      resourceType: 'ATTENDANCE',
      resourceId: EID,
      eventKey: `clockin-reminder:${EID}:2026-12-28`,
      readAt: null,
      publishedAt: NOW,
      createdAt: NOW,
    };
    const notifCreate = vi.fn().mockResolvedValue(createdNotif);
    const prisma = makePrisma();
    (prisma.notification as unknown as { create: typeof notifCreate }).create = notifCreate;
    const publish = vi.fn().mockResolvedValue(undefined);
    const svc = new ClockInReminderService(prisma, {
      publisher: { publish },
      now: () => NOW,
    });

    const res = await svc.evaluate(PID, { emitNotification: true });
    expect(res).toMatchObject({
      required: true,
      businessDate: '2026-12-28',
      reason: 'CLOCK_IN_MISSING',
      siteId: SITE_ID,
    });
    expect(notifCreate).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith(
      `notif:${CID}:${PID}`,
      expect.stringContaining('"eventType":"ATTENDANCE_CLOCK_IN_REMINDER"'),
    );
  });

  it('does not create duplicate notification when already created today', async () => {
    const notifCreate = vi.fn();
    const prisma = makePrisma({
      existingNotif: {
        id: NID,
        companyId: CID,
        recipientPrincipalId: PID,
        eventType: 'ATTENDANCE_CLOCK_IN_REMINDER',
        title: 'Clock-in reminder (2026-12-28): please clock in to start your shift',
        resourceType: 'ATTENDANCE',
        resourceId: EID,
        readAt: null,
        createdAt: NOW,
      },
    });
    (prisma.notification as unknown as { create: typeof notifCreate }).create = notifCreate;
    const publish = vi.fn().mockResolvedValue(undefined);
    const svc = new ClockInReminderService(prisma, {
      publisher: { publish },
      now: () => NOW,
    });

    const res = await svc.evaluate(PID, { emitNotification: true });
    expect(res.required).toBe(true);
    expect(notifCreate).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it('skips COMPANY_OWNER principals', async () => {
    const prisma = makePrisma({ roles: ['COMPANY_OWNER'] });
    const svc = new ClockInReminderService(prisma, { now: () => NOW });

    const res = await svc.evaluate(PID, { emitNotification: true });
    expect(res.required).toBe(false);
    expect(res.reason).toBe('NOT_APPLICABLE');
  });

  it('suppresses when employee is before scheduled shift start', async () => {
    const prisma = makePrisma();
    const scheduleResolver = {
      resolveForEmployee: vi.fn().mockResolvedValue({
        classification: { day: 'WORKING' as const, reason: 'WORKING' },
        revision: {
          id: 'rev-1',
          timezone: 'Asia/Kolkata',
          scheduledStartMins: 11 * 60, // 11:00 AM IST (NOW is 10:30 AM IST)
          scheduledEndMins: 19 * 60,
          graceInMins: 15,
          graceOutMins: 0,
          breakWindowMode: 'FIXED_WINDOW' as const,
          autoClockOutMode: 'DISABLED' as const,
          autoClockOutGraceMins: null,
        },
      }),
    };
    const svc = new ClockInReminderService(prisma, {
      scheduleResolver,
      now: () => NOW,
    });

    const res = await svc.evaluate(PID, { emitNotification: true });
    expect(res.required).toBe(false);
    expect(res.reason).toBe('BEFORE_SHIFT_START');
  });

  it('suppresses on WEEKLY_OFF, HOLIDAY, ON_LEAVE, and existing session', async () => {
    const prismaOff = makePrisma();
    const offSvc = new ClockInReminderService(prismaOff, {
      scheduleResolver: {
        resolveForEmployee: vi.fn().mockResolvedValue({
          classification: { day: 'WEEKLY_OFF', reason: 'NOT_WORKING' },
          revision: {
            id: 'rev-1',
            timezone: 'Asia/Kolkata',
            scheduledStartMins: null,
            scheduledEndMins: null,
            graceInMins: null,
            graceOutMins: null,
            breakWindowMode: null,
            autoClockOutMode: null,
            autoClockOutGraceMins: null,
          },
        }),
      },
      now: () => NOW,
    });
    expect((await offSvc.evaluate(PID)).reason).toBe('WEEKLY_OFF');

    const leaveSvc = new ClockInReminderService(makePrisma({ leave: { id: 'lv-1' } }), {
      now: () => NOW,
    });
    expect((await leaveSvc.evaluate(PID)).reason).toBe('ON_LEAVE');

    const activeSvc = new ClockInReminderService(
      makePrisma({ session: { id: 'att-1', status: 'IN_PROGRESS' } }),
      { now: () => NOW },
    );
    expect((await activeSvc.evaluate(PID)).reason).toBe('ACTIVE_SESSION');

    const doneSvc = new ClockInReminderService(
      makePrisma({ session: { id: 'att-1', status: 'CLOCKED_OUT' } }),
      { now: () => NOW },
    );
    expect((await doneSvc.evaluate(PID)).reason).toBe('ALREADY_CLOCKED_IN_TODAY');
  });

  it('pushes unread clock-in reminder directly when WebSocket connects', async () => {
    const prisma = makePrisma();
    const svc = new ClockInReminderService(prisma, { now: () => NOW });
    const send = vi.fn();

    await svc.pushPendingOnSocketConnect({ companyId: CID, principalId: PID }, send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0]).toContain('"eventType":"ATTENDANCE_CLOCK_IN_REMINDER"');
  });
});
