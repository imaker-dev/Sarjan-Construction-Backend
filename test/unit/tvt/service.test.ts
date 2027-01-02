import { describe, it, expect, beforeEach } from 'vitest';
import { TvtService } from '../../../src/modules/tvt/service.js';
import {
  TvtConflictError,
  TvtSessionNotOpenError,
  TvtTransitionError,
  TvtValidationError,
} from '../../../src/modules/tvt/errors.js';
import { ForbiddenError } from '../../../src/common/errors/app-error.js';
import type {
  TvtExpectation,
  TvtRecurringSchedule,
  TvtRepos,
  TvtSession,
  TvtUnitOfWork,
} from '../../../src/modules/tvt/types.js';
import type { ActorContext } from '../../../src/modules/organization/types.js';
import type { AuditRecord } from '../../../src/modules/organization/types.js';

const COMPANY = '11111111-1111-4111-8111-111111111111';
const PROJECT = '22222222-2222-4222-8222-222222222222';
const SITE = '33333333-3333-4333-8333-333333333333';
const OTHER_SITE = '44444444-4444-4444-8444-444444444444';
const ACTOR = '55555555-5555-4555-8555-555555555555';
const ACTOR_EMP = '66666666-6666-4666-8666-666666666666';
const DEPT = '77777777-7777-4777-8777-777777777777';
const CONTRACTOR = '88888888-8888-4888-8888-888888888888';
const EMP_A = '99999999-9999-4999-8999-999999999991';
const EMP_B = '99999999-9999-4999-8999-999999999992';
const EMP_C = '99999999-9999-4999-8999-999999999993';
const EMP_WALKIN = '99999999-9999-4999-8999-999999999994';

const actor: ActorContext = { actorId: ACTOR, actorType: 'USER' };

interface FakeDb {
  sessions: Map<string, TvtSession>;
  schedules: Map<string, TvtRecurringSchedule>;
  expectations: Map<string, TvtExpectation>;
  attendees: Map<string, { employeeId: string; attendedAt: Date }>; // key sessionId:employeeId
  corrections: unknown[];
  audits: AuditRecord[];
  cards: Map<
    string,
    { id: string; companyId: string; employeeId: string; status: string; cardSerialNo: string }
  >;
  dispatches: Map<
    string,
    {
      id: string;
      sessionId: string;
      offsetMinutes: number;
      dueAt: Date;
      status: string;
      recipientCount: number;
      dispatchedAt: Date;
    }
  >;
  outboxEvents: { eventKey: string; eventType: string; recipientPrincipalIds: string[] }[];
  recipientPrincipalIds: string[]; // what the recipients repo resolves
  assignments: {
    id: string;
    sessionId: string;
    action: string;
    fromEmployeeId: string | null;
    toEmployeeId: string | null;
    reason: string | null;
    actorPrincipalId: string;
    createdAt: Date;
  }[];
  /** Employee directory for assignee eligibility checks. */
  assignees: Map<
    string,
    {
      status: string;
      principalId: string | null;
      principalStatus: string | null;
      safetySiteIds: string[];
      safetyProjectIds: string[];
      safetyCompanyWide: boolean;
    }
  >;
  /** Per-employee effective ops — overrides opts.ops when present. */
  employeeOps?: Map<string, string[]>;
  leadershipPrincipals?: string[];
  autoPunchIns?: {
    companyId: string;
    siteId: string;
    projectId: string | null;
    businessDate: string;
    employeeIds: readonly string[];
  }[];
}

function makeRepos(
  db: FakeDb,
  opts: {
    ops: string[];
    roleKeys?: string[];
    boundary?: { projectIds?: string[]; siteIds?: string[]; companyWide?: boolean } | undefined;
  },
): TvtRepos {
  const siteBound = new Set([EMP_A, EMP_B, EMP_C, EMP_WALKIN]);
  const deptMembers = new Set([EMP_A]);
  const contractorLabour = new Set([EMP_B, EMP_C]);
  const boundary = opts.boundary ?? { siteIds: [SITE] };

  const transitionImpl: TvtRepos['sessions']['transition'] = async (
    companyId,
    id,
    fromStatuses,
    data,
    expectedVersion,
  ) => {
    const row = db.sessions.get(id);
    if (row?.companyId !== companyId) return null;
    if (!fromStatuses.includes(row.status)) return null;
    if (expectedVersion !== undefined && row.version !== expectedVersion) return null;
    const updated = { ...row, ...data, version: row.version + 1 };
    db.sessions.set(id, updated);
    return updated;
  };

  return {
    sites: {
      findById: async (_c, id) => {
        if (id === SITE || id === OTHER_SITE) {
          return {
            id,
            projectId: PROJECT,
            code: 'ST-1',
            name: 'Site One',
            timezone: null,
            projectTimezone: 'Asia/Kolkata',
            status: 'ACTIVE',
          };
        }
        return null;
      },
    },
    employees: {
      findByPrincipal: async (_c, pid) => (pid === ACTOR ? { id: ACTOR_EMP } : null),
      listActiveScopeIds: async () => ({
        projectIds: boundary.projectIds ?? [],
        siteIds: boundary.siteIds ?? [],
        companyWide: boundary.companyWide ?? false,
      }),
      listSiteWorkforceIds: async (_c, siteId, selectors) => {
        if (siteId !== SITE) return [];
        const out = new Set<string>();
        if (selectors.contractorIds === undefined) {
          if (selectors.departmentIds === undefined) {
            deptMembers.forEach((e) => out.add(e));
          } else if (selectors.departmentIds.includes(DEPT)) {
            deptMembers.forEach((e) => out.add(e));
          }
        }
        if (selectors.departmentIds === undefined && selectors.contractorIds === undefined) {
          contractorLabour.forEach((e) => out.add(e));
        } else if (selectors.contractorIds?.includes(CONTRACTOR)) {
          contractorLabour.forEach((e) => out.add(e));
        } else if (selectors.departmentIds?.includes(DEPT)) {
          // department also covers its engaged labour
          out.add(EMP_B);
        }
        return [...out];
      },
      filterSiteBoundIds: async (_c, siteId, ids) =>
        siteId === SITE ? new Set(ids.filter((i) => siteBound.has(i))) : new Set(),
      displayInfo: async (_c, ids) =>
        new Map(
          ids.map((id) => [
            id,
            { employeeCode: 'EC-' + id.slice(-4), displayName: 'Worker ' + id.slice(-4) },
          ]),
        ),
      findAssignees: async (_c, ids) => {
        const map = new Map<
          string,
          { status: string; principalId: string | null; principalStatus: string | null }
        >();
        for (const id of ids) {
          const a = db.assignees.get(id);
          if (a !== undefined) {
            map.set(id, {
              status: a.status,
              principalId: a.principalId,
              principalStatus: a.principalStatus,
            });
          }
        }
        return map;
      },
      principalIdsFor: async (_c, ids) => {
        const map = new Map<string, string>();
        for (const id of ids) {
          const a = db.assignees.get(id);
          if (a !== undefined && a.principalId !== null && a.principalStatus === 'ACTIVE') {
            map.set(id, a.principalId);
          }
        }
        return map;
      },
    },
    departments: {
      filterSiteDepartments: async (_c, siteId, ids) =>
        new Set(ids.filter((i) => i === DEPT && siteId === SITE)),
      safetyMembershipScopes: async (_c, ids) => {
        const map = new Map<
          string,
          { siteIds: Set<string>; projectIds: Set<string>; companyWide: boolean }
        >();
        for (const id of ids) {
          const a = db.assignees.get(id);
          if (a !== undefined) {
            map.set(id, {
              siteIds: new Set(a.safetySiteIds),
              projectIds: new Set(a.safetyProjectIds),
              companyWide: a.safetyCompanyWide,
            });
          }
        }
        return map;
      },
    },
    contractors: {
      filterActive: async (_c, ids) => new Set(ids.filter((i) => i === CONTRACTOR)),
    },
    sessions: {
      create: async (data) => {
        const row: TvtSession = {
          id: `sess-${db.sessions.size + 1}`,
          status: 'SCHEDULED',
          startedAt: null,
          startedByPrincipalId: null,
          closedAt: null,
          closedByPrincipalId: null,
          cancelledAt: null,
          cancelReason: null,
          cancelledByPrincipalId: null,
          conductedAt: new Date(),
          scheduleId: null,
          assignedToEmployeeId: null,
          assignedAt: null,
          assignedByPrincipalId: null,
          version: 0,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        if (row.assignedToEmployeeId !== null) row.assignedAt = new Date();
        db.sessions.set(row.id, row);
        return row;
      },
      findById: async (companyId, id) => {
        const row = db.sessions.get(id);
        return row?.companyId === companyId ? row : null;
      },
      list: async (companyId, filter) => {
        let rows = [...db.sessions.values()].filter((r) => r.companyId === companyId);
        if (filter.siteId !== undefined) rows = rows.filter((r) => r.siteId === filter.siteId);
        if (filter.scheduleId !== undefined) {
          rows = rows.filter((r) => r.scheduleId === filter.scheduleId);
        }
        if (filter.status !== undefined) rows = rows.filter((r) => r.status === filter.status);
        const { dateFrom, dateTo } = filter;
        if (dateFrom !== undefined) rows = rows.filter((r) => r.businessDate >= dateFrom);
        if (dateTo !== undefined) rows = rows.filter((r) => r.businessDate <= dateTo);
        if (filter.assignedToEmployeeId !== undefined) {
          rows = rows.filter((r) => r.assignedToEmployeeId === filter.assignedToEmployeeId);
        }
        if (filter.unassignedOnly === true) {
          rows = rows.filter((r) => r.assignedToEmployeeId === null);
        }
        if (filter.assignedOnly === true) {
          rows = rows.filter((r) => r.assignedToEmployeeId !== null);
        }
        if (filter.visibleToEmployeeId !== undefined) {
          rows = rows.filter(
            (r) =>
              r.assignedToEmployeeId === null ||
              (filter.visibleToEmployeeId !== null &&
                r.assignedToEmployeeId === filter.visibleToEmployeeId),
          );
        }
        if (filter.allowedSiteIds !== undefined || filter.allowedProjectIds !== undefined) {
          rows = rows.filter(
            (r) =>
              (r.projectId !== null &&
                (filter.allowedProjectIds?.includes(r.projectId) ?? false)) ||
              (filter.allowedSiteIds?.includes(r.siteId) ?? false),
          );
        }
        const cursor = filter.cursor;
        if (cursor !== undefined) rows = rows.filter((r) => r.id > cursor);
        rows.sort((a, b) => a.id.localeCompare(b.id));
        return { items: rows.slice(0, filter.limit), nextCursor: null };
      },
      transition: transitionImpl,
      listDueAutoStart: async (now) =>
        [...db.sessions.values()].filter(
          (s) =>
            s.status === 'SCHEDULED' &&
            s.startMode === 'AUTOMATIC' &&
            s.scheduledStartAt !== null &&
            s.scheduledStartAt.getTime() <= now.getTime(),
        ),
      listDueAutoClose: async (now) =>
        [...db.sessions.values()].filter(
          (s) =>
            s.status === 'OPEN' &&
            s.scheduledEndAt !== null &&
            s.scheduledEndAt.getTime() <= now.getTime(),
        ),
      listReminderCandidates: async (now, maxOffsetMinutes) =>
        [...db.sessions.values()].filter(
          (s) =>
            (s.status === 'SCHEDULED' || s.status === 'OPEN') &&
            s.scheduledStartAt !== null &&
            s.scheduledStartAt.getTime() <= now.getTime() + maxOffsetMinutes * 60_000 &&
            s.reminderOffsetsMin.length > 0,
        ),
      findByScheduleAndDate: async (scheduleId, businessDate) =>
        [...db.sessions.values()].find(
          (s) => s.scheduleId === scheduleId && s.businessDate === businessDate,
        ) ?? null,
    },
    schedules: {
      create: async (data) => {
        const row: TvtRecurringSchedule = {
          id: `sched-${db.schedules.size + 1}`,
          status: 'ACTIVE',
          defaultAssigneeId: null,
          version: 0,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        db.schedules.set(row.id, row);
        return row;
      },
      findById: async (companyId, id) => {
        const row = db.schedules.get(id);
        return row?.companyId === companyId ? row : null;
      },
      list: async (companyId, filter) => {
        const items = [...db.schedules.values()].filter(
          (s) =>
            s.companyId === companyId &&
            s.siteId === filter.siteId &&
            (filter.status === undefined || s.status === filter.status),
        );
        return { items, nextCursor: null };
      },
      listActive: async () => [...db.schedules.values()].filter((s) => s.status === 'ACTIVE'),
      update: async (companyId, id, expectedVersion, data) => {
        const row = db.schedules.get(id);
        if (row?.companyId !== companyId || row.version !== expectedVersion) return null;
        Object.assign(row, data);
        row.version += 1;
        return row;
      },
    },
    cards: {
      findByQrValue: async (qrValue) => db.cards.get(qrValue) ?? null,
    },
    expectations: {
      replaceForSession: async (companyId, sessionId, employeeIds) => {
        for (const [k, v] of db.expectations) {
          if (v.sessionId === sessionId) db.expectations.delete(k);
        }
        for (const employeeId of employeeIds) {
          db.expectations.set(`${sessionId}:${employeeId}`, {
            id: `exp-${sessionId}-${employeeId.slice(-4)}`,
            sessionId,
            employeeId,
            expected: true,
            status: 'PENDING',
            method: null,
            markedAt: null,
            markedByPrincipalId: null,
            version: 0,
          });
        }
        return employeeIds.length;
      },
      list: async (companyId, sessionId, filter) => {
        let rows = [...db.expectations.values()].filter((e) => e.sessionId === sessionId);
        if (filter.status !== undefined) rows = rows.filter((e) => e.status === filter.status);
        const items = rows
          .sort((a, b) => a.id.localeCompare(b.id))
          .slice(0, filter.limit)
          .map((e) => ({ ...e, employeeCode: 'EC', displayName: 'W' }));
        return { items, nextCursor: null };
      },
      countsForSessions: async (_c, sessionIds) => {
        const map = new Map<
          string,
          { total: number; pending: number; present: number; absent: number }
        >();
        for (const sessionId of sessionIds) {
          const rows = [...db.expectations.values()].filter((e) => e.sessionId === sessionId);
          map.set(sessionId, {
            total: rows.length,
            pending: rows.filter((e) => e.status === 'PENDING').length,
            present: rows.filter((e) => e.status === 'PRESENT').length,
            absent: rows.filter((e) => e.status === 'ABSENT').length,
          });
        }
        return map;
      },
      counts: async (_c, sessionId) => {
        const rows = [...db.expectations.values()].filter((e) => e.sessionId === sessionId);
        return {
          total: rows.length,
          pending: rows.filter((e) => e.status === 'PENDING').length,
          present: rows.filter((e) => e.status === 'PRESENT').length,
          absent: rows.filter((e) => e.status === 'ABSENT').length,
        };
      },
      findByEmployee: async (_c, sessionId, employeeId) =>
        db.expectations.get(`${sessionId}:${employeeId}`) ?? null,
      findById: async (_c, id) => [...db.expectations.values()].find((e) => e.id === id) ?? null,
      findForEmployees: async (_c, sessionId, employeeIds) => {
        const map = new Map<string, TvtExpectation>();
        for (const id of employeeIds) {
          const row = db.expectations.get(`${sessionId}:${id}`);
          if (row !== undefined) map.set(id, row);
        }
        return map;
      },
      markPresent: async (companyId, sessionId, employeeIds, mark) => {
        const flipped: string[] = [];
        for (const id of employeeIds) {
          const row = db.expectations.get(`${sessionId}:${id}`);
          if (row?.status === 'PENDING') {
            db.expectations.set(`${sessionId}:${id}`, {
              ...row,
              status: 'PRESENT',
              method: mark.method,
              markedAt: mark.markedAt,
              markedByPrincipalId: mark.markedByPrincipalId,
              version: row.version + 1,
            });
            flipped.push(id);
          }
        }
        return flipped;
      },
      createMarked: async (companyId, sessionId, employeeIds, mark) => {
        for (const employeeId of employeeIds) {
          const key = `${sessionId}:${employeeId}`;
          if (!db.expectations.has(key)) {
            db.expectations.set(key, {
              id: `exp-${sessionId}-${employeeId.slice(-4)}`,
              sessionId,
              employeeId,
              expected: false,
              status: 'PRESENT',
              method: mark.method,
              markedAt: mark.markedAt,
              markedByPrincipalId: mark.markedByPrincipalId,
              version: 0,
            });
          }
        }
      },
      finalizeAbsent: async (_c, sessionId, at) => {
        let n = 0;
        for (const [k, row] of db.expectations) {
          if (row.sessionId === sessionId && row.status === 'PENDING') {
            db.expectations.set(k, {
              ...row,
              status: 'ABSENT',
              method: 'SYSTEM',
              markedAt: at,
              version: row.version + 1,
            });
            n += 1;
          }
        }
        return n;
      },
      updateStatusIfVersion: async (_c, id, expectedVersion, data) => {
        const row = [...db.expectations.values()].find((e) => e.id === id);
        if (row?.version !== expectedVersion) return null;
        const updated = { ...row, ...data, version: row.version + 1 };
        db.expectations.set(`${row.sessionId}:${row.employeeId}`, updated);
        return updated;
      },
    },
    gateAttendees: {
      add: async (companyId, sessionId, employeeIds, attendedAt) => {
        for (const employeeId of employeeIds) {
          const key = `${sessionId}:${employeeId}`;
          if (!db.attendees.has(key)) db.attendees.set(key, { employeeId, attendedAt });
        }
      },
      remove: async (_c, sessionId, employeeIds) => {
        let n = 0;
        for (const employeeId of employeeIds) {
          if (db.attendees.delete(`${sessionId}:${employeeId}`)) n += 1;
        }
        return n;
      },
    },
    workAttendance: {
      autoPunchInLabours: async (input) => {
        (db.autoPunchIns ??= []).push(input);
        return input.employeeIds.length;
      },
    },
    corrections: {
      create: async (data) => {
        const row = { id: `corr-${db.corrections.length + 1}`, createdAt: new Date(), ...data };
        db.corrections.push(row);
        return row;
      },
      list: async (_c, sessionId) =>
        db.corrections.filter((r) => (r as { sessionId: string }).sessionId === sessionId) as never,
    },
    reminderDispatches: {
      claim: async (data) => {
        const key = `${data.sessionId}:${data.offsetMinutes}`;
        if (db.dispatches.has(key)) return 'DUPLICATE';
        db.dispatches.set(key, {
          id: `disp-${db.dispatches.size + 1}`,
          sessionId: data.sessionId,
          offsetMinutes: data.offsetMinutes,
          dueAt: data.dueAt,
          status: data.status,
          recipientCount: data.recipientCount,
          dispatchedAt: new Date(),
        });
        return 'CLAIMED';
      },
      list: async (_c, sessionId) =>
        [...db.dispatches.values()].filter((d) => d.sessionId === sessionId) as never,
    },
    recipients: {
      resolveSessionPrincipalIds: async () => db.recipientPrincipalIds,
    },
    outbox: {
      record: async (entry) => {
        db.outboxEvents.push({
          eventKey: entry.eventKey,
          eventType: entry.eventType,
          recipientPrincipalIds: entry.recipientPrincipalIds,
        });
      },
    },
    access: {
      hasRoleAssignment: async (_c, _p, keys) =>
        (opts.roleKeys ?? []).some((k) => keys.includes(k)),
      listAssignedProjectIds: async () => boundary.projectIds ?? [],
      listLeadershipPrincipalIds: async () => db.leadershipPrincipals ?? [],
    },
    assignments: {
      create: async (data) => {
        const row = { id: `asg-${db.assignments.length + 1}`, createdAt: new Date(), ...data };
        db.assignments.push(row);
        return row;
      },
      list: async (_c, sessionId) =>
        db.assignments.filter((a) => a.sessionId === sessionId) as never,
    },
    audit: {
      record: async (entry) => {
        db.audits.push(entry);
        return entry;
      },
    },
  };
}

function makeUow(db: FakeDb, opts: Parameters<typeof makeRepos>[1]): TvtUnitOfWork {
  const repos = makeRepos(db, opts);
  return { run: async (fn) => fn(repos) };
}

const ALL_OPS = [
  'SAFETY_TVT_SESSION_VIEW',
  'SAFETY_TVT_SESSION_MANAGE',
  'SAFETY_TVT_SESSION_CONDUCT',
  'SAFETY_TVT_ATTENDANCE_RECORD',
  'SAFETY_TVT_ATTENDANCE_CORRECT',
];

function makeService(
  db: FakeDb,
  opts: {
    ops?: string[];
    roleKeys?: string[];
    boundary?: Parameters<typeof makeRepos>[1]['boundary'];
    now?: () => Date;
  } = {},
) {
  return new TvtService(
    makeUow(db, {
      ops: opts.ops ?? ALL_OPS,
      ...(opts.roleKeys !== undefined ? { roleKeys: opts.roleKeys } : {}),
      boundary: opts.boundary,
    }),
    async (_companyId, employeeId) =>
      db.employeeOps?.get(employeeId) ?? opts.ops ?? ALL_OPS,
    opts.now ?? (() => new Date('2026-12-09T00:00:00Z')),
  );
}

function seedSession(db: FakeDb, over: Partial<TvtSession> = {}): TvtSession {
  const id = over.id ?? 'sess-1';
  const row: TvtSession = {
    id,
    companyId: COMPANY,
    siteId: SITE,
    projectId: PROJECT,
    businessDate: '2026-12-10',
    scheduleId: null,
    topic: 'Harness check',
    title: 'Harness check',
    description: null,
    trainerName: null,
    meetingPoint: null,
    timezone: 'Asia/Kolkata',
    startMinutes: 480,
    endMinutes: 510,
    scheduledStartAt: new Date('2026-12-10T02:30:00Z'),
    scheduledEndAt: new Date('2026-12-10T03:00:00Z'),
    startMode: 'AUTOMATIC',
    attendanceMethod: 'BOTH',
    reminderOffsetsMin: [15],
    status: 'SCHEDULED',
    startedAt: null,
    startedByPrincipalId: null,
    closedAt: null,
    closedByPrincipalId: null,
    cancelledAt: null,
    cancelReason: null,
    cancelledByPrincipalId: null,
    conductedAt: new Date(),
    conductedBy: ACTOR_EMP,
    audience: { allSiteWorkforce: true },
    expectedCount: 0,
    assignedToEmployeeId: null,
    assignedAt: null,
    assignedByPrincipalId: null,
    version: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...over,
  };
  db.sessions.set(id, row);
  return row;
}

const CREATE_INPUT = {
  siteId: SITE,
  title: 'Working at heights',
  localDate: '2026-12-10',
  startTime: '08:00',
  endTime: '08:30',
  startMode: 'AUTOMATIC' as const,
  attendanceMethod: 'BOTH' as const,
  reminderOffsetsMin: [15, 10],
  audience: { allSiteWorkforce: true },
  idempotencyKey: 'idem-create-1',
};

let db: FakeDb;
beforeEach(() => {
  db = {
    sessions: new Map(),
    schedules: new Map(),
    expectations: new Map(),
    attendees: new Map(),
    corrections: [],
    audits: [],
    cards: new Map(),
    dispatches: new Map(),
    outboxEvents: [],
    recipientPrincipalIds: [],
    assignments: [],
    assignees: new Map(),
  };
});

describe('createSession', () => {
  it('materializes a deduplicated frozen roster across selectors', async () => {
    const svc = makeService(db);
    const session = await svc.createSession(actor, COMPANY, {
      ...CREATE_INPUT,
      audience: {
        allSiteWorkforce: true,
        departmentIds: [DEPT],
        employeeIds: [EMP_A],
        contractorIds: [CONTRACTOR],
      },
    });
    expect(session.status).toBe('SCHEDULED');
    // A via dept+employee+workforce, B+C via contractor+workforce — deduped.
    expect(session.expectedCount).toBe(3);
    expect(db.expectations.size).toBe(3);
    expect(session.scheduledStartAt?.toISOString()).toBe('2026-12-10T02:30:00.000Z');
    expect(session.scheduledEndAt?.toISOString()).toBe('2026-12-10T03:00:00.000Z');
    expect(db.audits.some((a) => a.action === 'TVT_SESSION_CREATED')).toBe(true);
  });

  it('rejects endTime not after startTime', async () => {
    const svc = makeService(db);
    await expect(
      svc.createSession(actor, COMPANY, { ...CREATE_INPUT, endTime: '08:00' }),
    ).rejects.toBeInstanceOf(TvtValidationError);
  });

  it('rejects missing audience and empty selectors', async () => {
    const svc = makeService(db);
    await expect(
      svc.createSession(actor, COMPANY, { ...CREATE_INPUT, audience: undefined as never }),
    ).rejects.toBeInstanceOf(TvtValidationError);
    await expect(
      svc.createSession(actor, COMPANY, { ...CREATE_INPUT, audience: {} }),
    ).rejects.toBeInstanceOf(TvtValidationError);
  });

  it('rejects an explicit employee that is not site-bound', async () => {
    const svc = makeService(db);
    await expect(
      svc.createSession(actor, COMPANY, {
        ...CREATE_INPUT,
        audience: { employeeIds: ['99999999-9999-4999-8999-999999999999'] },
      }),
    ).rejects.toBeInstanceOf(TvtValidationError);
  });

  it('rejects a department not bound to the session site', async () => {
    const svc = makeService(db);
    await expect(
      svc.createSession(actor, COMPANY, {
        ...CREATE_INPUT,
        audience: { departmentIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'] },
      }),
    ).rejects.toBeInstanceOf(TvtValidationError);
  });

  it('rejects an audience resolving to zero workers', async () => {
    const svc = makeService(db);
    await expect(
      svc.createSession(actor, COMPANY, {
        ...CREATE_INPUT,
        audience: { departmentIds: [DEPT] },
      }),
    ).resolves.toBeTruthy(); // dept has EMP_A — valid
    await expect(
      svc.createSession(actor, COMPANY, {
        ...CREATE_INPUT,
        siteId: OTHER_SITE,
        audience: { allSiteWorkforce: true },
      }),
    ).rejects.toBeInstanceOf(ForbiddenError); // out of boundary first
  });

  it('denies actors without the manage operation', async () => {
    const svc = makeService(db, { ops: ['SAFETY_TVT_SESSION_VIEW'] });
    await expect(svc.createSession(actor, COMPANY, CREATE_INPUT)).rejects.toBeInstanceOf(
      ForbiddenError,
    );
  });
});

describe('patchSession', () => {
  it('updates fields and re-materializes the roster while SCHEDULED', async () => {
    const svc = makeService(db);
    const s = seedSession(db);
    const updated = await svc.patchSession(actor, COMPANY, s.id, {
      title: 'New title',
      expectedVersion: 0,
      audience: { employeeIds: [EMP_A, EMP_B] },
    });
    expect(updated.title).toBe('New title');
    expect(updated.expectedCount).toBe(2);
    expect(db.expectations.size).toBe(2);
  });

  it('rejects edits once the session has started or closed', async () => {
    const svc = makeService(db);
    const s = seedSession(db, { status: 'OPEN' });
    await expect(
      svc.patchSession(actor, COMPANY, s.id, { title: 'x', expectedVersion: 0 }),
    ).rejects.toBeInstanceOf(TvtTransitionError);
  });

  it('rejects a stale expectedVersion', async () => {
    const svc = makeService(db);
    const s = seedSession(db, { version: 3 });
    await expect(
      svc.patchSession(actor, COMPANY, s.id, { title: 'x', expectedVersion: 0 }),
    ).rejects.toBeInstanceOf(TvtConflictError);
  });
});

describe('cancelSession', () => {
  it('cancels a scheduled session and audits it', async () => {
    const svc = makeService(db);
    const s = seedSession(db);
    const out = await svc.cancelSession(actor, COMPANY, s.id, {
      reason: 'rain',
      expectedVersion: 0,
    });
    expect(out.status).toBe('CANCELLED');
    expect(out.cancelReason).toBe('rain');
    expect(db.audits.some((a) => a.action === 'TVT_SESSION_CANCELLED')).toBe(true);
  });

  it('cannot cancel a closed session', async () => {
    const svc = makeService(db);
    const s = seedSession(db, { status: 'CLOSED' });
    await expect(
      svc.cancelSession(actor, COMPANY, s.id, { reason: 'x', expectedVersion: 0 }),
    ).rejects.toBeInstanceOf(TvtTransitionError);
  });
});

describe('startSession', () => {
  it('starts a MANUAL session and records actor/timestamp', async () => {
    const svc = makeService(db);
    const s = seedSession(db, { startMode: 'MANUAL' });
    const out = await svc.startSession(actor, COMPANY, s.id);
    expect(out.status).toBe('OPEN');
    expect(out.startedByPrincipalId).toBe(ACTOR);
    expect(out.startedAt).not.toBeNull();
  });

  it('rejects manual start of an AUTOMATIC session', async () => {
    const svc = makeService(db);
    const s = seedSession(db); // AUTOMATIC, starts automatically at scheduled time
    await expect(svc.startSession(actor, COMPANY, s.id)).rejects.toBeInstanceOf(TvtValidationError);
  });

  it('rejects manual start after the scheduled end', async () => {
    const svc = makeService(db, { now: () => new Date('2026-12-10T04:00:00Z') });
    const s = seedSession(db, { startMode: 'MANUAL' });
    await expect(svc.startSession(actor, COMPANY, s.id)).rejects.toBeInstanceOf(TvtValidationError);
  });

  it('rejects start on an already-open session', async () => {
    const svc = makeService(db);
    const s = seedSession(db, { status: 'OPEN' });
    await expect(svc.startSession(actor, COMPANY, s.id)).rejects.toBeInstanceOf(TvtTransitionError);
  });
});

describe('markManual + close — roster and gate sync', () => {
  it('marks expected workers present, dedupes repeats, records walk-ins', async () => {
    const svc = makeService(db);
    const s = seedSession(db, { status: 'OPEN' });
    db.expectations.set(`${s.id}:${EMP_A}`, {
      id: 'exp-a',
      sessionId: s.id,
      employeeId: EMP_A,
      expected: true,
      status: 'PENDING',
      method: null,
      markedAt: null,
      markedByPrincipalId: null,
      version: 0,
    });
    db.expectations.set(`${s.id}:${EMP_B}`, {
      id: 'exp-b',
      sessionId: s.id,
      employeeId: EMP_B,
      expected: true,
      status: 'PENDING',
      method: null,
      markedAt: null,
      markedByPrincipalId: null,
      version: 0,
    });
    const res = await svc.markManual(actor, COMPANY, s.id, {
      employeeIds: [EMP_A, EMP_A, EMP_WALKIN],
      idempotencyKey: 'idem-m1',
    });
    expect(res.marked).toBe(1);
    expect(res.walkIns).toHaveLength(1);
    // Second call — already present, never duplicated.
    const res2 = await svc.markManual(actor, COMPANY, s.id, {
      employeeIds: [EMP_A],
      idempotencyKey: 'idem-m2',
    });
    expect(res2.marked).toBe(0);
    expect(res2.alreadyPresent).toBe(1);
    // Gate sees the present workers.
    expect(db.attendees.has(`${s.id}:${EMP_A}`)).toBe(true);
    expect(db.attendees.has(`${s.id}:${EMP_WALKIN}`)).toBe(true);
  });

  it('rejects marking while not OPEN', async () => {
    const svc = makeService(db);
    const s = seedSession(db); // SCHEDULED
    await expect(
      svc.markManual(actor, COMPANY, s.id, { employeeIds: [EMP_A], idempotencyKey: 'k' }),
    ).rejects.toBeInstanceOf(TvtSessionNotOpenError);
  });

  it('close finalizes remaining PENDING as ABSENT and keeps gate rows', async () => {
    const svc = makeService(db);
    const s = seedSession(db, { status: 'OPEN' });
    db.expectations.set(`${s.id}:${EMP_A}`, {
      id: 'exp-a',
      sessionId: s.id,
      employeeId: EMP_A,
      expected: true,
      status: 'PRESENT',
      method: 'MANUAL',
      markedAt: new Date(),
      markedByPrincipalId: ACTOR,
      version: 1,
    });
    db.expectations.set(`${s.id}:${EMP_B}`, {
      id: 'exp-b',
      sessionId: s.id,
      employeeId: EMP_B,
      expected: true,
      status: 'PENDING',
      method: null,
      markedAt: null,
      markedByPrincipalId: null,
      version: 0,
    });
    db.attendees.set(`${s.id}:${EMP_A}`, { employeeId: EMP_A, attendedAt: new Date() });
    const out = await svc.closeSession(actor, COMPANY, s.id);
    expect(out.status).toBe('CLOSED');
    expect(out.closedByPrincipalId).toBe(ACTOR);
    const b = db.expectations.get(`${s.id}:${EMP_B}`);
    expect(b?.status).toBe('ABSENT');
    expect(b?.method).toBe('SYSTEM');
    // Present worker still satisfies the gate after close.
    expect(db.attendees.has(`${s.id}:${EMP_A}`)).toBe(true);
    // A second close is a no-op transition failure — never double-finalizes.
    await expect(svc.closeSession(actor, COMPANY, s.id)).rejects.toBeInstanceOf(TvtTransitionError);
  });
});

describe('corrections — post-close, gate-authoritative', () => {
  it('PRESENT→ABSENT removes the gate attendee row and writes history', async () => {
    const svc = makeService(db);
    const s = seedSession(db, { status: 'CLOSED' });
    db.expectations.set(`${s.id}:${EMP_A}`, {
      id: 'exp-a',
      sessionId: s.id,
      employeeId: EMP_A,
      expected: true,
      status: 'PRESENT',
      method: 'QR',
      markedAt: new Date(),
      markedByPrincipalId: ACTOR,
      version: 1,
    });
    db.attendees.set(`${s.id}:${EMP_A}`, { employeeId: EMP_A, attendedAt: new Date() });
    const corr = await svc.applyCorrection(actor, COMPANY, s.id, {
      expectationId: 'exp-a',
      toStatus: 'ABSENT',
      reason: 'scanner offline — verified not present',
      expectedVersion: 1,
    });
    expect(corr.fromStatus).toBe('PRESENT');
    expect(corr.toStatus).toBe('ABSENT');
    expect(db.expectations.get(`${s.id}:${EMP_A}`)?.status).toBe('ABSENT');
    // Gate no longer satisfied for this worker.
    expect(db.attendees.has(`${s.id}:${EMP_A}`)).toBe(false);
    expect(db.audits.some((a) => a.action === 'TVT_ATTENDANCE_CORRECTED')).toBe(true);
  });

  it('ABSENT→PRESENT restores the gate attendee row', async () => {
    const svc = makeService(db);
    const s = seedSession(db, { status: 'CLOSED' });
    db.expectations.set(`${s.id}:${EMP_A}`, {
      id: 'exp-a',
      sessionId: s.id,
      employeeId: EMP_A,
      expected: true,
      status: 'ABSENT',
      method: 'SYSTEM',
      markedAt: new Date(),
      markedByPrincipalId: null,
      version: 1,
    });
    await svc.applyCorrection(actor, COMPANY, s.id, {
      expectationId: 'exp-a',
      toStatus: 'PRESENT',
      reason: 'verified present by supervisor',
      expectedVersion: 1,
    });
    expect(db.attendees.has(`${s.id}:${EMP_A}`)).toBe(true);
  });

  it('rejects corrections while the session is still open', async () => {
    const svc = makeService(db);
    const s = seedSession(db, { status: 'OPEN' });
    await expect(
      svc.applyCorrection(actor, COMPANY, s.id, {
        expectationId: 'exp-a',
        toStatus: 'PRESENT',
        reason: 'x',
        expectedVersion: 0,
      }),
    ).rejects.toBeInstanceOf(TvtTransitionError);
  });

  it('rejects stale expectedVersion', async () => {
    const svc = makeService(db);
    const s = seedSession(db, { status: 'CLOSED' });
    db.expectations.set(`${s.id}:${EMP_A}`, {
      id: 'exp-a',
      sessionId: s.id,
      employeeId: EMP_A,
      expected: true,
      status: 'ABSENT',
      method: 'SYSTEM',
      markedAt: new Date(),
      markedByPrincipalId: null,
      version: 2,
    });
    await expect(
      svc.applyCorrection(actor, COMPANY, s.id, {
        expectationId: 'exp-a',
        toStatus: 'PRESENT',
        reason: 'x',
        expectedVersion: 0,
      }),
    ).rejects.toBeInstanceOf(TvtConflictError);
  });

  it('requires the dedicated correct operation', async () => {
    const svc = makeService(db, {
      ops: ALL_OPS.filter((o) => o !== 'SAFETY_TVT_ATTENDANCE_CORRECT'),
    });
    const s = seedSession(db, { status: 'CLOSED' });
    await expect(
      svc.applyCorrection(actor, COMPANY, s.id, {
        expectationId: 'exp-a',
        toStatus: 'PRESENT',
        reason: 'x',
        expectedVersion: 0,
      }),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe('sweepLifecycle', () => {
  it('auto-starts due AUTOMATIC sessions and auto-closes expired ones', async () => {
    const now = new Date('2026-12-10T02:45:00Z'); // inside the 08:00–08:30 IST window
    const svc = makeService(db, { now: () => now });
    const due = seedSession(db, { id: 'sess-due' });
    const expired = seedSession(db, {
      id: 'sess-exp',
      status: 'OPEN',
      scheduledStartAt: new Date('2026-12-10T00:30:00Z'),
      scheduledEndAt: new Date('2026-12-10T01:00:00Z'),
    });
    db.expectations.set(`${expired.id}:${EMP_A}`, {
      id: 'exp-a',
      sessionId: expired.id,
      employeeId: EMP_A,
      expected: true,
      status: 'PENDING',
      method: null,
      markedAt: null,
      markedByPrincipalId: null,
      version: 0,
    });
    const res = await svc.sweepLifecycle();
    expect(res.autoStarted).toBe(1);
    expect(res.autoClosed).toBe(1);
    expect(db.sessions.get(due.id)?.status).toBe('OPEN');
    expect(db.sessions.get(expired.id)?.status).toBe('CLOSED');
    expect(db.expectations.get(`${expired.id}:${EMP_A}`)?.status).toBe('ABSENT');
    // Idempotent second sweep.
    const res2 = await svc.sweepLifecycle();
    expect(res2.autoStarted).toBe(0);
    expect(res2.autoClosed).toBe(0);
  });

  it('closes a never-started session whose whole window elapsed, all ABSENT', async () => {
    const svc = makeService(db, { now: () => new Date('2026-12-10T05:00:00Z') });
    const s = seedSession(db); // window 02:30–03:00 UTC, now after end
    db.expectations.set(`${s.id}:${EMP_A}`, {
      id: 'exp-a',
      sessionId: s.id,
      employeeId: EMP_A,
      expected: true,
      status: 'PENDING',
      method: null,
      markedAt: null,
      markedByPrincipalId: null,
      version: 0,
    });
    const res = await svc.sweepLifecycle();
    expect(res.autoStarted).toBe(0);
    expect(res.autoClosed).toBe(1);
    expect(db.sessions.get(s.id)?.status).toBe('CLOSED');
    expect(db.expectations.get(`${s.id}:${EMP_A}`)?.status).toBe('ABSENT');
    expect(db.attendees.size).toBe(0); // nobody attends → gate unsatisfied
  });

  it('does not touch MANUAL sessions for auto-start', async () => {
    const svc = makeService(db, { now: () => new Date('2026-12-10T02:45:00Z') });
    seedSession(db, { id: 'sess-manual', startMode: 'MANUAL' });
    const res = await svc.sweepLifecycle();
    expect(res.autoStarted).toBe(0);
    expect(db.sessions.get('sess-manual')?.status).toBe('SCHEDULED');
  });
});

describe('boundary scoping', () => {
  it('denies session access outside the actor site boundary', async () => {
    const svc = makeService(db, { boundary: { siteIds: [SITE] } });
    const s = seedSession(db, { id: 'sess-other', siteId: OTHER_SITE });
    await expect(svc.getSession(actor, COMPANY, s.id)).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('lists only boundary-visible sessions', async () => {
    const svc = makeService(db, {
      roleKeys: ['PROJECT_INCHARGE'],
      boundary: { siteIds: [SITE] },
    });
    seedSession(db, { id: 'sess-in' });
    seedSession(db, { id: 'sess-out', siteId: OTHER_SITE });
    const page = await svc.listSessions(actor, COMPANY, { limit: 50 });
    expect(page.items.map((i) => i.id)).toEqual(['sess-in']);
  });
});

describe('legacy compatibility', () => {
  it('a legacy instant-log row (CLOSED, no schedule fields) stays closed and read-only', async () => {
    const svc = makeService(db, { roleKeys: ['COMPANY_OWNER'] });
    const s = seedSession(db, {
      id: 'sess-legacy',
      status: 'CLOSED',
      scheduledStartAt: null,
      scheduledEndAt: null,
      startMinutes: null,
      endMinutes: null,
      startMode: null,
      attendanceMethod: null,
    });
    const got = await svc.getSession(actor, COMPANY, s.id);
    expect(got.status).toBe('CLOSED');
    await expect(svc.startSession(actor, COMPANY, s.id)).rejects.toBeInstanceOf(TvtTransitionError);
    await expect(svc.closeSession(actor, COMPANY, s.id)).rejects.toBeInstanceOf(TvtTransitionError);
  });
});

// ------------------------------------------------------------------ Slice 2
const CARD_QR = 'opaque-card-value-001';

function seedCard(
  db: FakeDb,
  over: Partial<{ companyId: string; employeeId: string; status: string }> = {},
) {
  db.cards.set(CARD_QR, {
    id: 'card-1',
    companyId: COMPANY,
    employeeId: EMP_A,
    status: 'ACTIVE',
    cardSerialNo: 'LAB-00037',
    ...over,
  });
}

function expectRow(
  db: FakeDb,
  sessionId: string,
  employeeId: string,
  over: Partial<TvtExpectation> = {},
) {
  db.expectations.set(`${sessionId}:${employeeId}`, {
    id: `exp-${employeeId.slice(-4)}`,
    sessionId,
    employeeId,
    expected: true,
    status: 'PENDING',
    method: null,
    markedAt: null,
    markedByPrincipalId: null,
    version: 0,
    ...over,
  });
}

describe('markQr — session-bound QR attendance', () => {
  it('marks an expected worker PRESENT and syncs the gate attendee row', async () => {
    const svc = makeService(db);
    const s = seedSession(db, { status: 'OPEN' });
    expectRow(db, s.id, EMP_A);
    seedCard(db);
    const res = await svc.markQr(actor, COMPANY, s.id, {
      qrValue: CARD_QR,
      idempotencyKey: 'k1',
    });
    expect(res.outcome).toBe('MARKED');
    expect(res.expected).toBe(true);
    expect(res.labourId).toBe('LAB-00037');
    expect(res.markedAt).not.toBeNull();
    const row = db.expectations.get(`${s.id}:${EMP_A}`);
    expect(row?.status).toBe('PRESENT');
    expect(row?.method).toBe('QR');
    expect(row?.markedByPrincipalId).toBe(ACTOR);
    expect(db.attendees.has(`${s.id}:${EMP_A}`)).toBe(true); // gate sees it now
    const audit = db.audits.find((a) => a.action === 'TVT_QR_ATTENDANCE');
    expect(audit).toBeDefined();
    expect(JSON.stringify(audit)).not.toContain(CARD_QR); // raw QR never stored
  });

  it('is idempotent — a repeated scan reports ALREADY_MARKED, no dup writes', async () => {
    const svc = makeService(db);
    const s = seedSession(db, { status: 'OPEN' });
    expectRow(db, s.id, EMP_A);
    seedCard(db);
    await svc.markQr(actor, COMPANY, s.id, { qrValue: CARD_QR, idempotencyKey: 'k1' });
    const res = await svc.markQr(actor, COMPANY, s.id, {
      qrValue: CARD_QR,
      idempotencyKey: 'k2',
    });
    expect(res.outcome).toBe('ALREADY_MARKED');
    expect(res.markedAt).toBeNull();
    expect([...db.expectations.values()].filter((e) => e.employeeId === EMP_A)).toHaveLength(1);
    expect(db.attendees.size).toBe(1);
  });

  it('marks a site-bound walk-in flagged expected=false', async () => {
    const svc = makeService(db);
    const s = seedSession(db, { status: 'OPEN' });
    seedCard(db, { employeeId: EMP_WALKIN });
    const res = await svc.markQr(actor, COMPANY, s.id, {
      qrValue: CARD_QR,
      idempotencyKey: 'k1',
    });
    expect(res.outcome).toBe('WALK_IN_MARKED');
    expect(res.expected).toBe(false);
    expect(db.expectations.get(`${s.id}:${EMP_WALKIN}`)?.expected).toBe(false);
    expect(db.attendees.has(`${s.id}:${EMP_WALKIN}`)).toBe(true);
  });

  it.each([
    ['unknown value', undefined],
    ['revoked card', { status: 'REVOKED' }],
    ['cross-company card', { companyId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' }],
    [
      'worker not bound to the session site',
      { employeeId: '99999999-9999-4999-8999-999999999999' },
    ],
  ])('fails safely with an opaque 404 for %s', async (_label, cardOver) => {
    const svc = makeService(db);
    const s = seedSession(db, { status: 'OPEN' });
    if (cardOver !== undefined) seedCard(db, cardOver);
    await expect(
      svc.markQr(actor, COMPANY, s.id, { qrValue: CARD_QR, idempotencyKey: 'k' }),
    ).rejects.toThrow('LabourCard not found');
    const denial = db.audits.find((a) => a.action === 'TVT_QR_SCAN_DENIED');
    expect(denial).toBeDefined();
    expect(JSON.stringify(denial)).not.toContain(CARD_QR);
    expect(db.attendees.size).toBe(0);
  });

  it('rejects scans when the session is not OPEN', async () => {
    const svc = makeService(db);
    const s = seedSession(db, { status: 'CLOSED' });
    seedCard(db);
    const err = await svc
      .markQr(actor, COMPANY, s.id, { qrValue: CARD_QR, idempotencyKey: 'k' })
      .catch((e: unknown) => e);
    expect((err as { code?: string }).code).toBe('TVT_SESSION_NOT_OPEN');
  });

  it('rejects QR marking when the session allows MANUAL only', async () => {
    const svc = makeService(db);
    const s = seedSession(db, { status: 'OPEN', attendanceMethod: 'MANUAL' });
    seedCard(db);
    await expect(
      svc.markQr(actor, COMPANY, s.id, { qrValue: CARD_QR, idempotencyKey: 'k' }),
    ).rejects.toBeInstanceOf(TvtValidationError);
  });
});

describe('processDueReminders', () => {
  const IN_WINDOW = new Date('2026-12-10T02:20:00Z'); // 10 min before the 02:30 UTC start

  it('dispatches a due offset once — a second worker tick is a no-op', async () => {
    const svc = makeService(db, { now: () => IN_WINDOW });
    seedSession(db, { reminderOffsetsMin: [10, 5] });
    db.recipientPrincipalIds = ['principal-1', 'principal-2'];
    const res = await svc.processDueReminders();
    expect(res).toEqual({ sent: 1, skipped: 0, duplicates: 0 }); // only the 10-min offset is due
    expect(db.outboxEvents).toHaveLength(1);
    expect(db.outboxEvents[0]?.eventKey).toContain('tvt-session-reminder:');
    expect(db.outboxEvents[0]?.recipientPrincipalIds).toEqual(['principal-1', 'principal-2']);
    expect(db.audits.some((a) => a.action === 'TVT_REMINDER_DISPATCHED')).toBe(true);

    const res2 = await svc.processDueReminders();
    expect(res2.sent).toBe(0);
    expect(res2.duplicates).toBe(1);
    expect(db.outboxEvents).toHaveLength(1); // no resend
  });

  it('fires both offsets once their windows have passed', async () => {
    const svc = makeService(db, { now: () => new Date('2026-12-10T02:35:00Z') });
    seedSession(db, { reminderOffsetsMin: [10, 5] });
    db.recipientPrincipalIds = ['p1'];
    const res = await svc.processDueReminders();
    expect(res.sent).toBe(2);
    expect(db.outboxEvents).toHaveLength(2);
    expect(db.dispatches.size).toBe(2);
  });

  it('never dispatches for a cancelled session', async () => {
    const svc = makeService(db, { now: () => IN_WINDOW });
    seedSession(db, { status: 'CANCELLED', reminderOffsetsMin: [10] });
    db.recipientPrincipalIds = ['p1'];
    const res = await svc.processDueReminders();
    expect(res.sent).toBe(0);
    expect(db.dispatches.size).toBe(0);
    expect(db.outboxEvents).toHaveLength(0);
  });

  it('records SKIPPED_NO_RECIPIENTS when the whole roster lacks accounts', async () => {
    const svc = makeService(db, { now: () => IN_WINDOW });
    seedSession(db, { reminderOffsetsMin: [10] });
    db.recipientPrincipalIds = []; // account-less labourers are never notified
    const res = await svc.processDueReminders();
    expect(res).toEqual({ sent: 0, skipped: 1, duplicates: 0 });
    expect(db.outboxEvents).toHaveLength(0);
    const disp = [...db.dispatches.values()][0];
    expect(disp?.status).toBe('SKIPPED_NO_RECIPIENTS');
    expect(disp?.recipientCount).toBe(0);
  });

  it('unsent offsets recompute dueAt from the edited scheduledStartAt', async () => {
    const svc = makeService(db, { now: () => new Date('2026-12-10T03:20:00Z') });
    const s = seedSession(db, {
      reminderOffsetsMin: [10],
      scheduledStartAt: new Date('2026-12-10T03:30:00Z'),
      scheduledEndAt: new Date('2026-12-10T04:00:00Z'),
    });
    db.recipientPrincipalIds = ['p1'];
    const res = await svc.processDueReminders();
    expect(res.sent).toBe(1);
    expect(db.dispatches.get(`${s.id}:10`)?.dueAt.toISOString()).toBe('2026-12-10T03:20:00.000Z');
  });

  it('does not resend an already-claimed offset after a schedule edit', async () => {
    const svc = makeService(db, { now: () => IN_WINDOW });
    const s = seedSession(db, { reminderOffsetsMin: [10] });
    db.recipientPrincipalIds = ['p1'];
    await svc.processDueReminders();
    const moved = { ...s, scheduledStartAt: new Date('2026-12-10T05:30:00Z') };
    db.sessions.set(s.id, moved);
    const res = await svc.processDueReminders(new Date('2026-12-10T05:20:00Z'));
    expect(res.sent).toBe(0);
    expect(res.duplicates).toBe(1);
    expect(db.outboxEvents).toHaveLength(1);
  });

  it('listReminderDispatches exposes per-offset claim state', async () => {
    const svc = makeService(db, { now: () => IN_WINDOW });
    const s = seedSession(db, { reminderOffsetsMin: [10, 5] });
    db.recipientPrincipalIds = ['p1'];
    await svc.processDueReminders();
    const rows = await svc.listReminderDispatches(actor, COMPANY, s.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.offsetMinutes).toBe(10);
    expect(rows[0]?.status).toBe('SENT');
    expect(rows[0]?.recipientCount).toBe(1);
  });
});

const SCHEDULE_INPUT = {
  siteId: SITE,
  title: 'Daily toolbox talk',
  startTime: '08:00',
  endTime: '08:30',
  attendanceMethod: 'BOTH' as const,
  reminderOffsetsMin: [15],
  audience: { allSiteWorkforce: true },
};

describe('recurring schedules', () => {
  it('createSchedule stores the daily definition and validates the window', async () => {
    const svc = makeService(db);
    const s = await svc.createSchedule(actor, COMPANY, SCHEDULE_INPUT);
    expect(s.status).toBe('ACTIVE');
    expect(s.startMinutes).toBe(480);
    expect(s.endMinutes).toBe(510);
    expect(s.timezone).toBe('Asia/Kolkata');
    await expect(
      svc.createSchedule(actor, COMPANY, { ...SCHEDULE_INPUT, endTime: '07:00' }),
    ).rejects.toThrow(TvtValidationError);
    await expect(
      makeService(db, { ops: [] }).createSchedule(actor, COMPANY, SCHEDULE_INPUT),
    ).rejects.toThrow(ForbiddenError);
  });

  it('materializes one AUTOMATIC session for today and tomorrow', async () => {
    // 01:00 UTC = 06:30 IST on 2026-12-09; the 08:00-08:30 window is still ahead.
    const svc = makeService(db, { now: () => new Date('2026-12-09T01:00:00Z') });
    const s = await svc.createSchedule(actor, COMPANY, SCHEDULE_INPUT);
    const res = await svc.materializeDueSessions();
    expect(res.materialized).toBe(2);
    const gen = [...db.sessions.values()].filter((x) => x.scheduleId === s.id);
    expect(gen).toHaveLength(2);
    for (const g of gen) {
      expect(g.startMode).toBe('AUTOMATIC');
      expect(g.status).toBe('SCHEDULED');
      expect(g.reminderOffsetsMin).toEqual([15]);
    }
    const today = gen.find((g) => g.businessDate === '2026-12-09');
    // 08:00 IST = 02:30 UTC
    expect(today?.scheduledStartAt?.toISOString()).toBe('2026-12-09T02:30:00.000Z');
    expect(today?.scheduledEndAt?.toISOString()).toBe('2026-12-09T03:00:00.000Z');
    // roster materialized fresh at generation
    expect(db.expectations.size).toBeGreaterThan(0);
  });

  it('is idempotent — repeated ticks never duplicate a schedule+date session', async () => {
    const svc = makeService(db, { now: () => new Date('2026-12-09T01:00:00Z') });
    await svc.createSchedule(actor, COMPANY, SCHEDULE_INPUT);
    await svc.materializeDueSessions();
    const res = await svc.materializeDueSessions();
    expect(res.materialized).toBe(0);
    expect(db.sessions.size).toBe(2);
  });

  it('skips today when the daily window already ended', async () => {
    // 04:00 UTC = 09:30 IST — the 08:00-08:30 talk is over; only tomorrow generates.
    const svc = makeService(db, { now: () => new Date('2026-12-09T04:00:00Z') });
    await svc.createSchedule(actor, COMPANY, SCHEDULE_INPUT);
    const res = await svc.materializeDueSessions();
    expect(res.materialized).toBe(1);
    expect([...db.sessions.values()][0]?.businessDate).toBe('2026-12-10');
  });

  it('PAUSED schedules generate nothing; resume restarts generation', async () => {
    const svc = makeService(db, { now: () => new Date('2026-12-09T01:00:00Z') });
    const s = await svc.createSchedule(actor, COMPANY, SCHEDULE_INPUT);
    await svc.patchSchedule(actor, COMPANY, s.id, { status: 'PAUSED', expectedVersion: 0 });
    expect((await svc.materializeDueSessions()).materialized).toBe(0);
    await svc.patchSchedule(actor, COMPANY, s.id, { status: 'ACTIVE', expectedVersion: 1 });
    expect((await svc.materializeDueSessions()).materialized).toBe(2);
  });

  it('respects effectiveFrom/effectiveUntil', async () => {
    const svc = makeService(db, { now: () => new Date('2026-12-09T01:00:00Z') });
    await svc.createSchedule(actor, COMPANY, {
      ...SCHEDULE_INPUT,
      effectiveUntil: '2026-12-09',
    });
    expect((await svc.materializeDueSessions()).materialized).toBe(1);
    await svc.createSchedule(actor, COMPANY, {
      ...SCHEDULE_INPUT,
      effectiveFrom: '2026-12-20',
    });
    // future-dated schedule generates nothing; schedule 1 is already materialized
    expect((await svc.materializeDueSessions()).materialized).toBe(0);
    expect(db.sessions.size).toBe(1);
  });

  it('generated sessions follow the normal lifecycle and reminder path', async () => {
    const svc = makeService(db, { now: () => new Date('2026-12-09T02:35:00Z') });
    await svc.createSchedule(actor, COMPANY, SCHEDULE_INPUT);
    await svc.materializeDueSessions();
    const res = await svc.sweepLifecycle();
    expect(res.autoStarted).toBe(1); // today's session auto-opened at 02:30 UTC
  });
});

describe('TVT -> labour workAttendance auto-punch-in', () => {
  it('auto-punches in workers on markManual and markQr without requiring separate punch-in', async () => {
    const svc = makeService(db);
    const s = seedSession(db, { status: 'OPEN', attendanceMethod: 'BOTH' });
    db.expectations.set(`${s.id}:${EMP_A}`, {
      id: 'exp-a',
      sessionId: s.id,
      employeeId: EMP_A,
      expected: true,
      status: 'PENDING',
      method: null,
      markedAt: null,
      markedByPrincipalId: null,
      version: 0,
    });

    await svc.markManual(actor, COMPANY, s.id, {
      employeeIds: [EMP_A],
      idempotencyKey: 'k-manual-1',
    });
    expect(db.autoPunchIns).toHaveLength(1);
    expect(db.autoPunchIns?.[0]).toMatchObject({
      companyId: COMPANY,
      siteId: s.siteId,
      projectId: s.projectId,
      businessDate: s.businessDate,
      employeeIds: [EMP_A],
    });

    seedCard(db, { employeeId: EMP_B });
    await svc.markQr(actor, COMPANY, s.id, { qrValue: CARD_QR, idempotencyKey: 'k-qr-1' });
    expect(db.autoPunchIns).toHaveLength(2);
    expect(db.autoPunchIns?.[1]).toMatchObject({
      companyId: COMPANY,
      siteId: s.siteId,
      projectId: s.projectId,
      businessDate: s.businessDate,
      employeeIds: [EMP_B],
    });
  });
});

// ---------------------------------------------------------------------------
// Responsible Safety-employee assignment
// ---------------------------------------------------------------------------
const EMP_SAFETY = '99999999-9999-4999-8999-999999999995';
const EMP_SAFETY_2 = '99999999-9999-4999-8999-999999999996';
const PRIN_SAFETY = 'aaaaaaa0-0000-4000-8000-000000000001';
const PRIN_SAFETY_2 = 'aaaaaaa0-0000-4000-8000-000000000002';
const PRIN_ACTOR_EMP = 'aaaaaaa0-0000-4000-8000-000000000099';

function seedAssignee(
  db: FakeDb,
  employeeId: string,
  over: Partial<{
    status: string;
    principalId: string | null;
    principalStatus: string | null;
    safetySiteIds: string[];
    safetyProjectIds: string[];
    safetyCompanyWide: boolean;
  }> = {},
) {
  db.assignees.set(employeeId, {
    status: 'ACTIVE',
    principalId: 'prin-' + employeeId.slice(-4),
    principalStatus: 'ACTIVE',
    safetySiteIds: [SITE],
    safetyProjectIds: [],
    safetyCompanyWide: false,
    ...over,
  });
}

describe('responsibility assignment', () => {
  it('creates a session with an eligible assignee — ledger + notification', async () => {
    seedAssignee(db, EMP_SAFETY, { principalId: PRIN_SAFETY });
    const svc = makeService(db);
    const s = await svc.createSession(actor, COMPANY, {
      ...CREATE_INPUT,
      responsibleEmployeeId: EMP_SAFETY,
    });
    expect(s.assignedToEmployeeId).toBe(EMP_SAFETY);
    expect(s.assignedByPrincipalId).toBe(ACTOR);
    expect(s.assignedAt).not.toBeNull();
    expect(db.assignments).toHaveLength(1);
    expect(db.assignments[0]).toMatchObject({
      action: 'ASSIGNED',
      fromEmployeeId: null,
      toEmployeeId: EMP_SAFETY,
      actorPrincipalId: ACTOR,
    });
    const evt = db.outboxEvents.find((e) => e.eventType === 'TVT_RESPONSIBILITY_ASSIGNED');
    expect(evt?.recipientPrincipalIds).toEqual([PRIN_SAFETY]);
  });

  it('rejects an ineligible assignee with actionable reasons', async () => {
    seedAssignee(db, EMP_SAFETY, { safetySiteIds: [OTHER_SITE] }); // wrong site
    const svc = makeService(db);
    const err = (await svc
      .createSession(actor, COMPANY, { ...CREATE_INPUT, responsibleEmployeeId: EMP_SAFETY })
      .catch((e: unknown) => e)) as { code?: string; details?: { reasons?: string[] } };
    expect(err.code).toBe('TVT_ASSIGNEE_INELIGIBLE');
    expect(err.details?.reasons).toContain('NOT_SAFETY_DEPARTMENT_MEMBER_FOR_SITE');
    expect(db.sessions.size).toBe(0); // nothing persisted
  });

  it('rejects inactive employee and missing operations', async () => {
    seedAssignee(db, EMP_SAFETY, { status: 'INACTIVE' });
    db.employeeOps = new Map([[EMP_SAFETY, ['SAFETY_TVT_SESSION_CONDUCT']]]); // record op missing
    const svc = makeService(db);
    const err = (await svc
      .createSession(actor, COMPANY, { ...CREATE_INPUT, responsibleEmployeeId: EMP_SAFETY })
      .catch((e: unknown) => e)) as { details?: { reasons?: string[] } };
    expect(err.details?.reasons).toEqual(
      expect.arrayContaining([
        'EMPLOYEE_INACTIVE',
        'MISSING_OPERATION:SAFETY_TVT_ATTENDANCE_RECORD',
      ]),
    );
  });

  it('assign / reassign / unassign — history, notifications, version guard', async () => {
    seedAssignee(db, EMP_SAFETY, { principalId: PRIN_SAFETY });
    seedAssignee(db, EMP_SAFETY_2, { principalId: PRIN_SAFETY_2 });
    const svc = makeService(db);
    const s = seedSession(db);

    const a1 = await svc.assignResponsibility(actor, COMPANY, s.id, {
      employeeId: EMP_SAFETY,
      expectedVersion: 0,
    });
    expect(a1.assignedToEmployeeId).toBe(EMP_SAFETY);
    expect(a1.version).toBe(1);

    // Reassignment requires a reason.
    await expect(
      svc.assignResponsibility(actor, COMPANY, s.id, {
        employeeId: EMP_SAFETY_2,
        expectedVersion: 1,
      }),
    ).rejects.toBeInstanceOf(TvtValidationError);

    const a2 = await svc.assignResponsibility(actor, COMPANY, s.id, {
      employeeId: EMP_SAFETY_2,
      reason: 'Shift rotation',
      expectedVersion: 1,
    });
    expect(a2.assignedToEmployeeId).toBe(EMP_SAFETY_2);
    const reassignEvt = db.outboxEvents.find(
      (e) => e.eventType === 'TVT_RESPONSIBILITY_REASSIGNED',
    );
    expect(reassignEvt?.recipientPrincipalIds.sort()).toEqual(
      [PRIN_SAFETY, PRIN_SAFETY_2].sort(),
    );

    // Same-target call is an idempotent no-op — no extra history row.
    const noop = await svc.assignResponsibility(actor, COMPANY, s.id, {
      employeeId: EMP_SAFETY_2,
      expectedVersion: 2,
    });
    expect(noop.version).toBe(2);

    const a3 = await svc.assignResponsibility(actor, COMPANY, s.id, {
      employeeId: null,
      reason: 'Left site',
      expectedVersion: 2,
    });
    expect(a3.assignedToEmployeeId).toBeNull();

    expect(db.assignments.map((a) => a.action)).toEqual([
      'ASSIGNED',
      'REASSIGNED',
      'UNASSIGNED',
    ]);
    const history = await svc.listAssignmentHistory(actor, COMPANY, s.id);
    expect(history).toHaveLength(3);

    // Stale version is a conflict.
    const s4 = seedSession(db, { id: 'sess-9' });
    await expect(
      svc.assignResponsibility(actor, COMPANY, s4.id, {
        employeeId: EMP_SAFETY,
        expectedVersion: 5,
      }),
    ).rejects.toBeInstanceOf(TvtConflictError);

    // CLOSED sessions are historical — no assignment changes.
    const closed = seedSession(db, { id: 'sess-closed', status: 'CLOSED' });
    await expect(
      svc.assignResponsibility(actor, COMPANY, closed.id, {
        employeeId: EMP_SAFETY,
        expectedVersion: 0,
      }),
    ).rejects.toBeInstanceOf(TvtTransitionError);
  });

  it('gates operational actions to the current assignee only', async () => {
    seedAssignee(db, EMP_SAFETY);
    seedAssignee(db, ACTOR_EMP, { principalId: PRIN_ACTOR_EMP });
    const svc = makeService(db);
    // Assigned to EMP_SAFETY — the actor (ACTOR_EMP, all ops) is not the assignee.
    const s = seedSession(db, { assignedToEmployeeId: EMP_SAFETY, startMode: 'MANUAL' });
    await expect(svc.startSession(actor, COMPANY, s.id)).rejects.toMatchObject({
      code: 'TVT_NOT_ASSIGNEE',
    });

    // Reassign to the actor — now start works.
    await svc.assignResponsibility(actor, COMPANY, s.id, {
      employeeId: ACTOR_EMP,
      reason: 'Takeover',
      expectedVersion: 0,
    });
    const started = await svc.startSession(actor, COMPANY, s.id);
    expect(started.status).toBe('OPEN');
  });

  it('blocks the former assignee immediately after reassignment', async () => {
    seedAssignee(db, EMP_SAFETY);
    seedAssignee(db, ACTOR_EMP, { principalId: PRIN_ACTOR_EMP });
    const svc = makeService(db);
    const s = seedSession(db, {
      assignedToEmployeeId: ACTOR_EMP,
      status: 'OPEN',
      attendanceMethod: 'MANUAL',
    });
    db.expectations.set(`${s.id}:${EMP_A}`, {
      id: 'exp-a',
      sessionId: s.id,
      employeeId: EMP_A,
      expected: true,
      status: 'PENDING',
      method: null,
      markedAt: null,
      markedByPrincipalId: null,
      version: 0,
    });
    await svc.markManual(actor, COMPANY, s.id, {
      employeeIds: [EMP_A],
      idempotencyKey: 'k-before',
    });
    // Reassigned away — the same actor loses the action even though ops remain.
    await svc.assignResponsibility(actor, COMPANY, s.id, {
      employeeId: EMP_SAFETY,
      reason: 'Rotation',
      expectedVersion: 0,
    });
    await expect(
      svc.markManual(actor, COMPANY, s.id, {
        employeeIds: [EMP_A],
        idempotencyKey: 'k-after',
      }),
    ).rejects.toMatchObject({ code: 'TVT_NOT_ASSIGNEE' });
  });

  it('rejects a stale assignee and surfaces attention to leadership', async () => {
    // ACTOR_EMP is assigned but their safety membership ended.
    seedAssignee(db, ACTOR_EMP, { safetySiteIds: [] });
    db.leadershipPrincipals = ['lead-principal-1'];
    const svc = makeService(db);
    const s = seedSession(db, { assignedToEmployeeId: ACTOR_EMP });
    await expect(svc.startSession(actor, COMPANY, s.id)).rejects.toMatchObject({
      code: 'TVT_ASSIGNEE_INELIGIBLE',
    });
    const evt = db.outboxEvents.find((e) => e.eventType === 'TVT_ASSIGNMENT_ATTENTION');
    expect(evt?.recipientPrincipalIds).toEqual(['lead-principal-1']);
  });

  it('rejects marking after the configured end even while still OPEN', async () => {
    seedAssignee(db, ACTOR_EMP);
    const svc = makeService(db, { now: () => new Date('2026-12-10T03:30:00Z') }); // past 03:00 end
    const s = seedSession(db, { status: 'OPEN', attendanceMethod: 'MANUAL' });
    await expect(
      svc.markManual(actor, COMPANY, s.id, {
        employeeIds: [EMP_A],
        idempotencyKey: 'k-late',
      }),
    ).rejects.toMatchObject({ code: 'TVT_ATTENDANCE_DEADLINE_PASSED' });
  });

  it('myTasks returns only the caller assignments with safe hints', async () => {
    seedAssignee(db, ACTOR_EMP);
    const svc = makeService(db);
    seedSession(db, { id: 'sess-mine', assignedToEmployeeId: ACTOR_EMP, status: 'OPEN' });
    seedSession(db, { id: 'sess-other', assignedToEmployeeId: EMP_SAFETY });
    seedSession(db, { id: 'sess-none' });
    const page = await svc.myTasks(actor, COMPANY, { limit: 50 });
    expect(page.items.map((i) => i.sessionId)).toEqual(['sess-mine']);
    expect(page.items[0]?.actions).toEqual({
      canStart: false,
      canMarkAttendance: true,
      canClose: true,
    });
    expect(page.items[0]?.assignmentState).toBe('ASSIGNED');
  });

  it('recurring default assignee copies into generated sessions; ineligible default surfaces attention', async () => {
    seedAssignee(db, EMP_SAFETY, { principalId: PRIN_SAFETY });
    const svc = makeService(db, { now: () => new Date('2026-12-09T01:00:00Z') });
    const sched = await svc.createSchedule(actor, COMPANY, {
      ...SCHEDULE_INPUT,
      defaultAssigneeId: EMP_SAFETY,
    });
    expect(sched.defaultAssigneeId).toBe(EMP_SAFETY);
    await svc.materializeDueSessions();
    const generated = [...db.sessions.values()];
    expect(generated.every((g) => g.assignedToEmployeeId === EMP_SAFETY)).toBe(true);
    expect(db.assignments.every((a) => a.action === 'ASSIGNED')).toBe(true);

    // Ineligible default: session generated unassigned + attention event.
    db.sessions.clear();
    db.assignments.length = 0;
    db.outboxEvents.length = 0;
    seedAssignee(db, EMP_SAFETY, { principalStatus: 'DEACTIVATED' });
    db.leadershipPrincipals = ['lead-principal-1'];
    await svc.materializeDueSessions();
    const orphan = [...db.sessions.values()];
    expect(orphan.every((g) => g.assignedToEmployeeId === null)).toBe(true);
    expect(orphan.length).toBeGreaterThan(0);
    expect(
      db.outboxEvents.some((e) => e.eventType === 'TVT_ASSIGNMENT_ATTENTION'),
    ).toBe(true);
  });

  it('restricts listSessions and getSession strictly to self-assigned for non-owners/non-leadership (even with SESSION_MANAGE)', async () => {
    const base = await makeService(db).createSession(actor, COMPANY, CREATE_INPUT);
    db.sessions.delete(base.id);
    db.sessions.set('sess-global', {
      ...base,
      id: 'sess-global',
      assignedToEmployeeId: null,
    });
    db.sessions.set('sess-self', {
      ...base,
      id: 'sess-self',
      assignedToEmployeeId: ACTOR_EMP,
    });
    db.sessions.set('sess-other', {
      ...base,
      id: 'sess-other',
      assignedToEmployeeId: EMP_B,
    });

    // Even when a Safety team employee inherits SAFETY_TVT_SESSION_MANAGE from the
    // Safety department, they are not Owner/PI/PD so they only see unassigned + their own sessions.
    const safetyUser = makeService(db, {
      ops: ['SAFETY_TVT_SESSION_VIEW', 'SAFETY_TVT_SESSION_MANAGE'],
    });
    const visible = await safetyUser.listSessions(actor, COMPANY, { siteId: SITE, limit: 50 });
    expect(visible.items.map((s) => s.id).sort()).toEqual(['sess-global', 'sess-self']);

    // Explicit assignedTo for another employee intersects with visibility rule -> empty.
    const probed = await safetyUser.listSessions(actor, COMPANY, {
      siteId: SITE,
      assignedToEmployeeId: EMP_B,
      limit: 50,
    });
    expect(probed.items).toEqual([]);

    // getSession allows unassigned & self, blocks another employee's session.
    expect((await safetyUser.getSession(actor, COMPANY, 'sess-global')).id).toBe('sess-global');
    expect((await safetyUser.getSession(actor, COMPANY, 'sess-self')).id).toBe('sess-self');
    await expect(safetyUser.getSession(actor, COMPANY, 'sess-other')).rejects.toThrow(
      ForbiddenError,
    );

    // Owner/Admin sees all sessions in scope.
    const owner = makeService(db, { roleKeys: ['COMPANY_OWNER'], ops: [] });
    const all = await owner.listSessions(actor, COMPANY, { siteId: SITE, limit: 50 });
    expect(all.items.map((s) => s.id).sort()).toEqual([
      'sess-global',
      'sess-other',
      'sess-self',
    ]);
    expect((await owner.getSession(actor, COMPANY, 'sess-other')).id).toBe('sess-other');

    // PI / PD (leadership role) sees all sessions in scope.
    const pi = makeService(db, { roleKeys: ['PROJECT_INCHARGE'], ops: ['SAFETY_TVT_SESSION_VIEW'] });
    const piAll = await pi.listSessions(actor, COMPANY, { siteId: SITE, limit: 50 });
    expect(piAll.items.map((s) => s.id).sort()).toEqual([
      'sess-global',
      'sess-other',
      'sess-self',
    ]);
  });

  it('propagates defaultAssigneeId on updateSchedule to unassigned SCHEDULED sessions only', async () => {
    seedAssignee(db, EMP_SAFETY, { principalId: PRIN_SAFETY });
    const svc = makeService(db, { now: () => new Date('2026-12-09T01:00:00Z') });
    const sched = await svc.createSchedule(actor, COMPANY, SCHEDULE_INPUT);
    await svc.materializeDueSessions();
    const generated = [...db.sessions.values()].filter((s) => s.scheduleId === sched.id);
    expect(generated.length).toBeGreaterThanOrEqual(2);

    const [target, alreadyAssigned] = generated;
    if (!target || !alreadyAssigned) throw new Error('expected at least 2 sessions');
    // Pre-assign one SCHEDULED session (must NOT be overwritten).
    db.sessions.set(alreadyAssigned.id, {
      ...alreadyAssigned,
      assignedToEmployeeId: EMP_B,
    });
    // Add one CLOSED unassigned session (must NOT be touched).
    db.sessions.set('sess-closed-old', {
      ...target,
      id: 'sess-closed-old',
      status: 'CLOSED',
      assignedToEmployeeId: null,
    });
    db.assignments.length = 0;

    await svc.patchSchedule(actor, COMPANY, sched.id, {
      defaultAssigneeId: EMP_SAFETY,
      expectedVersion: sched.version,
    });

    expect(db.sessions.get(target.id)?.assignedToEmployeeId).toBe(EMP_SAFETY);
    expect(db.sessions.get(alreadyAssigned.id)?.assignedToEmployeeId).toBe(EMP_B);
    expect(db.sessions.get('sess-closed-old')?.assignedToEmployeeId).toBeNull();
    expect(
      db.assignments.some(
        (a) => a.sessionId === target.id && a.action === 'ASSIGNED' && a.toEmployeeId === EMP_SAFETY,
      ),
    ).toBe(true);
    expect(db.assignments.some((a) => a.sessionId === alreadyAssigned.id)).toBe(false);
    expect(db.assignments.some((a) => a.sessionId === 'sess-closed-old')).toBe(false);
  });
});
