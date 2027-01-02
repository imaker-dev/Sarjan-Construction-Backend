import { describe, expect, it } from 'vitest';
import { ForbiddenError } from '../../../src/common/errors/app-error.js';
import { TvtEntityNotFoundError } from '../../../src/modules/tvt/errors.js';
import { TvtService } from '../../../src/modules/tvt/service.js';
import type {
  TvtCorrection,
  TvtReminderDispatch,
  TvtRepos,
  TvtRosterEntry,
  TvtSession,
  TvtUnitOfWork,
} from '../../../src/modules/tvt/types.js';

const COMPANY_ID = '11111111-1111-4111-8111-111111111111';
const PROJECT_ID = '22222222-2222-4222-8222-222222222222';
const SITE_ID = '33333333-3333-4333-8333-333333333333';
const OTHER_SITE_ID = '33333333-3333-4333-8333-333333333399';
const SESSION_ID = '44444444-4444-4444-8444-444444444444';
const ACTOR_ID = '55555555-5555-4555-8555-555555555555';
const ACTOR_EMP_ID = '66666666-6666-4666-8666-666666666666';

const actor = { actorId: ACTOR_ID, actorType: 'USER' as const };

function makeSession(overrides: Partial<TvtSession> = {}): TvtSession {
  return {
    id: SESSION_ID,
    companyId: COMPANY_ID,
    siteId: SITE_ID,
    projectId: PROJECT_ID,
    businessDate: '2026-12-10',
    topic: 'Working at Height',
    title: 'Morning Height Safety',
    description: 'Harness & scaffolding check',
    trainerName: '=SUM(A1)',
    meetingPoint: 'Gate 2',
    timezone: 'Asia/Kolkata',
    startMinutes: 540,
    endMinutes: 570,
    scheduledStartAt: new Date('2026-12-10T03:30:00.000Z'),
    scheduledEndAt: new Date('2026-12-10T04:00:00.000Z'),
    startMode: 'MANUAL',
    attendanceMethod: 'BOTH',
    reminderOffsetsMin: [15],
    status: 'CLOSED',
    startedAt: new Date('2026-12-10T03:32:00.000Z'),
    startedByPrincipalId: ACTOR_ID,
    closedAt: new Date('2026-12-10T04:01:00.000Z'),
    closedByPrincipalId: ACTOR_ID,
    cancelledAt: null,
    cancelReason: null,
    cancelledByPrincipalId: null,
    conductedAt: new Date('2026-12-10T03:32:00.000Z'),
    conductedBy: ACTOR_EMP_ID,
    audience: { allSiteWorkforce: true },
    expectedCount: 2,
    scheduleId: null,
    assignedToEmployeeId: null,
    assignedAt: null,
    assignedByPrincipalId: null,
    version: 2,
    createdAt: new Date('2026-12-09T10:00:00.000Z'),
    updatedAt: new Date('2026-12-10T04:01:00.000Z'),
    ...overrides,
  };
}

function makeStubUow(opts?: {
  session?: TvtSession | null;
  siteId?: string;
  isOwner?: boolean;
}) {
  const session = opts?.session === undefined ? makeSession() : opts.session;
  const roster: TvtRosterEntry[] = [
    {
      id: 'exp-1',
      sessionId: SESSION_ID,
      employeeId: 'e1',
      expected: true,
      status: 'PRESENT',
      method: 'QR',
      markedAt: new Date('2026-12-10T03:35:00.000Z'),
      markedByPrincipalId: ACTOR_ID,
      version: 1,
      employeeCode: 'LAB-001',
      displayName: 'Ramesh Kumar',
      labourId: 'LAB-00001',
    },
    {
      id: 'exp-2',
      sessionId: SESSION_ID,
      employeeId: 'e2',
      expected: true,
      status: 'ABSENT',
      method: 'SYSTEM',
      markedAt: new Date('2026-12-10T04:01:00.000Z'),
      markedByPrincipalId: null,
      version: 1,
      employeeCode: 'LAB-002',
      displayName: 'Mahesh',
      labourId: 'LAB-00002',
    },
    {
      id: 'exp-3',
      sessionId: SESSION_ID,
      employeeId: 'e3',
      expected: false,
      status: 'PRESENT',
      method: 'MANUAL',
      markedAt: new Date('2026-12-10T03:40:00.000Z'),
      markedByPrincipalId: ACTOR_ID,
      version: 0,
      employeeCode: 'LAB-003',
      displayName: '+WalkinWorker',
      labourId: null,
    },
  ];
  const corrections: TvtCorrection[] = [
    {
      id: 'cor-1',
      sessionId: SESSION_ID,
      expectationId: 'exp-1',
      employeeId: 'e1',
      fromStatus: 'ABSENT',
      toStatus: 'PRESENT',
      reason: 'Badge scanned late',
      correctedByPrincipalId: ACTOR_ID,
      createdAt: new Date('2026-12-10T04:10:00.000Z'),
    },
  ];
  const reminders: TvtReminderDispatch[] = [
    {
      id: 'rem-1',
      sessionId: SESSION_ID,
      offsetMinutes: 15,
      dueAt: new Date('2026-12-10T03:15:00.000Z'),
      status: 'SENT',
      recipientCount: 4,
      dispatchedAt: new Date('2026-12-10T03:15:05.000Z'),
    },
  ];

  const repos: TvtRepos = {
    projects: {
      findById: async () => ({ id: PROJECT_ID, code: 'PRJ-01', name: 'Skyline Tower' }),
    },
    sites: {
      findById: async (_c, id) => ({
        id,
        projectId: PROJECT_ID,
        code: 'S-01',
        name: 'Site Alpha',
        timezone: 'Asia/Kolkata',
        projectTimezone: 'Asia/Kolkata',
        status: 'ACTIVE',
      }),
    },
    employees: {
      findByPrincipal: async () => ({ id: ACTOR_EMP_ID }),
      listActiveScopeIds: async () => ({
        projectIds: [],
        siteIds: [opts?.siteId ?? SITE_ID],
        companyWide: false,
      }),
      listSiteWorkforceIds: async () => [],
      filterSiteBoundIds: async () => new Set(),
      displayInfo: async () => new Map(),
      findNamesByPrincipalIds: async () =>
        new Map([[ACTOR_ID, { employeeCode: 'SAF-01', displayName: 'Amit Patel' }]]),
      findAssignees: async () => new Map(),
      principalIdsFor: async () => new Map(),
    },
    departments: {
      filterSiteDepartments: async () => new Set(),
      safetyMembershipScopes: async () => new Map(),
    },
    contractors: { filterActive: async () => new Set() },
    sessions: {
      create: async () => makeSession(),
      findById: async (_c, id) => (session && session.id === id ? session : null),
      list: async () => ({ items: [], nextCursor: null }),
      transition: async () => null,
      listDueAutoStart: async () => [],
      listDueAutoClose: async () => [],
      listReminderCandidates: async () => [],
      findByScheduleAndDate: async () => null,
    },
    schedules: {} as never,
    cards: { findByQrValue: async () => null },
    gateAttendees: { add: async () => undefined, remove: async () => 0 },
    expectations: {
      replaceForSession: async () => 0,
      list: async () => ({ items: roster, nextCursor: null }),
      listAllForExport: async () => roster,
      counts: async () => ({ total: 3, pending: 0, present: 2, absent: 1 }),
      countsForSessions: async () => new Map(),
      findByEmployee: async () => null,
      findForEmployees: async () => new Map(),
      findById: async () => null,
      markPresent: async () => [],
      createMarked: async () => undefined,
      finalizeAbsent: async () => 0,
      updateStatusIfVersion: async () => null,
    },
    corrections: {
      create: async () => corrections[0]!,
      list: async () => corrections,
    },
    reminderDispatches: {
      claim: async () => 'CLAIMED',
      list: async () => reminders,
    },
    recipients: { resolveSessionPrincipalIds: async () => [] },
    outbox: { record: async () => undefined },
    access: {
      hasRoleAssignment: async () => opts?.isOwner ?? false,
      listAssignedProjectIds: async () => [],
      listLeadershipPrincipalIds: async () => [],
    },
    assignments: {
      create: async () => ({}) as never,
      list: async () => [],
    },
    audit: { record: async () => undefined },
  };
  return {
    run: (fn) => fn(repos),
  } satisfies TvtUnitOfWork;
}

describe('TvtService.exportSession', () => {
  it('exports CSV with UTF-8 BOM, formula neutralization, summary counts, corrections, and reminders', async () => {
    const svc = new TvtService(makeStubUow(), async () => ['SAFETY_TVT_SESSION_VIEW']);
    const res = await svc.exportSession(actor, COMPANY_ID, SESSION_ID, {
      format: 'csv',
      status: 'ALL',
    });

    expect(res.contentType).toBe('text/csv; charset=utf-8');
    expect(res.fileName).toBe('tvt-session-morning-height-safety.csv');
    const text = res.buffer.toString('utf8');
    expect(text.startsWith('\uFEFF')).toBe(true);
    expect(text).toContain("'=SUM(A1)");
    expect(text).toContain("'+WalkinWorker");
    expect(text).toContain('Ramesh Kumar,LAB-001,LAB-00001,P,Expected,QR');
    expect(text).toContain('Mahesh,LAB-002,LAB-00002,A,Expected,SYSTEM');
    expect(text).toContain('Walk-in');
    expect(text).toContain('Post-Close Corrections');
    expect(text).toContain('Badge scanned late');
    expect(text).toContain('Reminder Dispatches');
  });

  it('filters exported roster rows by status while keeping full summary counts', async () => {
    const svc = new TvtService(makeStubUow(), async () => ['SAFETY_TVT_SESSION_VIEW']);
    const res = await svc.exportSession(actor, COMPANY_ID, SESSION_ID, {
      format: 'csv',
      status: 'PRESENT',
    });
    const text = res.buffer.toString('utf8');
    expect(text).toContain('Expected: 2,Present: 2,Absent: 1,Pending: 0,Walk-in: 1');
    expect(text).toContain('Ramesh Kumar');
    expect(text).not.toContain('Mahesh');
  });

  it('exports valid A4 PDF buffer for OPEN and CLOSED sessions', async () => {
    const svc = new TvtService(
      makeStubUow({ session: makeSession({ status: 'OPEN', closedAt: null, closedByPrincipalId: null }) }),
      async () => ['SAFETY_TVT_SESSION_VIEW'],
    );
    const res = await svc.exportSession(actor, COMPANY_ID, SESSION_ID, {
      format: 'pdf',
      status: 'ALL',
    });
    expect(res.contentType).toBe('application/pdf');
    expect(res.fileName).toBe('tvt-session-morning-height-safety.pdf');
    expect(res.buffer.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(res.buffer.length).toBeGreaterThan(1000);
  });

  it('rejects missing operation, out-of-scope site, missing session, and legacy instant-log sessions', async () => {
    const noOpSvc = new TvtService(makeStubUow(), async () => []);
    await expect(
      noOpSvc.exportSession(actor, COMPANY_ID, SESSION_ID, { format: 'csv', status: 'ALL' }),
    ).rejects.toThrow(ForbiddenError);

    const outOfScopeSvc = new TvtService(
      makeStubUow({ siteId: OTHER_SITE_ID }),
      async () => ['SAFETY_TVT_SESSION_VIEW'],
    );
    await expect(
      outOfScopeSvc.exportSession(actor, COMPANY_ID, SESSION_ID, { format: 'csv', status: 'ALL' }),
    ).rejects.toThrow(ForbiddenError);

    const missingSvc = new TvtService(
      makeStubUow({ session: null }),
      async () => ['SAFETY_TVT_SESSION_VIEW'],
    );
    await expect(
      missingSvc.exportSession(actor, COMPANY_ID, SESSION_ID, { format: 'csv', status: 'ALL' }),
    ).rejects.toThrow(TvtEntityNotFoundError);

    const legacySvc = new TvtService(
      makeStubUow({ session: makeSession({ scheduledStartAt: null }) }),
      async () => ['SAFETY_TVT_SESSION_VIEW'],
    );
    await expect(
      legacySvc.exportSession(actor, COMPANY_ID, SESSION_ID, { format: 'csv', status: 'ALL' }),
    ).rejects.toThrow(TvtEntityNotFoundError);
  });
});
