import { describe, it, expect } from 'vitest';
import {
  TvtReminderService,
  type TvtReminderAuthorizer,
  type TvtReminderRepos,
  type TvtReminderUnitOfWork,
} from '../../../src/modules/attendance/tvt-reminder.js';
import type { TvtReminder } from '@prisma/client';

const COMPANY_ID = '11111111-1111-4111-8111-111111111111';
const PROJECT_ID = '22222222-2222-4222-8222-222222222222';
const SITE_ID = '33333333-3333-4333-8333-333333333333';
const PI_ID = '44444444-4444-4444-8444-444444444444';

function makeAuthorizer(): TvtReminderAuthorizer {
  return {
    hasPermission: async () => true,
    assertPermission: async () => undefined,
    resolveReadableScopes: async () => ({
      companyWide: false,
      headOfficeIds: [],
      projectIds: [PROJECT_ID],
      siteIds: [SITE_ID],
    }),
  };
}

function baseReminder(overrides: Partial<TvtReminder> = {}): TvtReminder {
  return {
    id: '55555555-5555-4555-8555-555555555555',
    companyId: COMPANY_ID,
    projectId: PROJECT_ID,
    siteId: SITE_ID,
    title: 'Morning Safety Toolbox Talk',
    notes: null,
    scheduleType: 'RECURRING_DAILY',
    scheduledDate: null,
    daysOfWeek: [1, 2, 3, 4, 5, 6],
    tvtTime: '09:00',
    leadMinutes: 15,
    timezone: 'Asia/Kolkata',
    targetDepartmentCategories: ['SAFETY'],
    targetRoleKeys: ['SITE_ENGINEER'],
    targetEmployeeIds: [],
    status: 'ACTIVE',
    lastDispatchedDate: null,
    createdByPrincipalId: PI_ID,
    version: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function makeStubUow(
  reminders: TvtReminder[],
  opts: {
    holiday?: boolean;
    tvtLogged?: boolean;
    alreadyDispatched?: boolean;
    recipients?: string[];
  } = {},
): { uow: TvtReminderUnitOfWork; sentOutbox: unknown[]; dispatches: string[] } {
  const sentOutbox: unknown[] = [];
  const dispatches: string[] = [];
  const dispatchedSet = new Set<string>(opts.alreadyDispatched ? ['sent'] : []);

  const repos: TvtReminderRepos = {
    sites: {
      findById: async () => ({ id: SITE_ID, projectId: PROJECT_ID, name: 'Site A', status: 'ACTIVE' }),
    },
    reminders: {
      create: async (data) => baseReminder(data),
      findById: async () => reminders[0] ?? null,
      list: async () => reminders,
      listAllActive: async () => reminders,
      updateIfVersion: async (_c, _id, expectedVersion, data) =>
        reminders[0]?.version === expectedVersion
          ? { ...reminders[0], ...data, version: expectedVersion + 1 }
          : null,
    },
    dispatches: {
      exists: async (_id, date) => dispatchedSet.has(date) || dispatchedSet.has('sent'),
      create: async (d) => {
        dispatchedSet.add(d.businessDate);
        dispatches.push(d.status);
      },
    },
    holidays: {
      existsActiveOnDate: async () => opts.holiday ?? false,
    },
    tvtSessions: {
      existsForSiteOnDate: async () => opts.tvtLogged ?? false,
    },
    recipients: {
      resolvePrincipalIds: async () => opts.recipients ?? ['safety-1', 'site-eng-1'],
    },
    outbox: {
      record: async (entry) => {
        sentOutbox.push(entry);
      },
    },
    audit: {
      record: async () => undefined,
    },
  };

  return {
    uow: { run: (fn) => fn(repos) },
    sentOutbox,
    dispatches,
  };
}

describe('TvtReminderService', () => {
  it('does not fire before the 15-minute lead window', async () => {
    const { uow, sentOutbox } = makeStubUow([baseReminder()]);
    const svc = new TvtReminderService(uow, makeAuthorizer());
    // 2026-12-08 08:30 IST = 03:00 UTC (30 mins before 09:00 IST)
    const res = await svc.processDueTvtReminders(new Date('2026-12-08T03:00:00.000Z'));
    expect(res).toEqual({ sent: 0, skipped: 0 });
    expect(sentOutbox).toHaveLength(0);
  });

  it('fires exactly 15 minutes before TVT and prevents duplicate dispatch on same day', async () => {
    const { uow, sentOutbox, dispatches } = makeStubUow([baseReminder()]);
    const svc = new TvtReminderService(uow, makeAuthorizer());
    // 2026-12-08 (Tuesday) 08:45 IST = 03:15 UTC
    const first = await svc.processDueTvtReminders(new Date('2026-12-08T03:15:00.000Z'));
    expect(first).toEqual({ sent: 1, skipped: 0 });
    expect(dispatches).toEqual(['SENT']);
    expect(sentOutbox).toHaveLength(1);

    // Second tick 1 minute later on same day -> must not re-fire
    const second = await svc.processDueTvtReminders(new Date('2026-12-08T03:16:00.000Z'));
    expect(second).toEqual({ sent: 0, skipped: 0 });
    expect(sentOutbox).toHaveLength(1);
  });

  it('skips when a TVT session is already logged for today', async () => {
    const { uow, sentOutbox, dispatches } = makeStubUow([baseReminder()], { tvtLogged: true });
    const svc = new TvtReminderService(uow, makeAuthorizer());
    const res = await svc.processDueTvtReminders(new Date('2026-12-08T03:15:00.000Z'));
    expect(res).toEqual({ sent: 0, skipped: 1 });
    expect(dispatches).toEqual(['SKIPPED_TVT_LOGGED']);
    expect(sentOutbox).toHaveLength(0);
  });

  it('skips on an active company holiday', async () => {
    const { uow, sentOutbox, dispatches } = makeStubUow([baseReminder()], { holiday: true });
    const svc = new TvtReminderService(uow, makeAuthorizer());
    const res = await svc.processDueTvtReminders(new Date('2026-12-08T03:15:00.000Z'));
    expect(res).toEqual({ sent: 0, skipped: 1 });
    expect(dispatches).toEqual(['SKIPPED_HOLIDAY']);
    expect(sentOutbox).toHaveLength(0);
  });
});
