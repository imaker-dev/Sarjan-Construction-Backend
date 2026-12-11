import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccessDeniedError } from '../../../src/modules/access-control/errors.js';
import type {
  AttendanceRepos,
  AttendanceUnitOfWork,
} from '../../../src/modules/attendance/repository.js';
import { AttendanceService } from '../../../src/modules/attendance/service.js';
import type { ActorContext } from '../../../src/modules/organization/types.js';

const COMPANY_ID = '00000000-0000-4000-8000-000000000001';
const SITE_ID = '00000000-0000-4000-8000-000000000010';
const PROJECT_ID = '00000000-0000-4000-8000-000000000020';
const CALLER_EMP_ID = '00000000-0000-4000-8000-000000000100';
const EMP_1_ID = '00000000-0000-4000-8000-000000000101';
const LAB_1_ID = '00000000-0000-4000-8000-000000000201';

const actor: ActorContext = { actorId: 'principal-1', actorType: 'USER' };

function makeSite() {
  return {
    id: SITE_ID,
    companyId: COMPANY_ID,
    projectId: PROJECT_ID,
    code: 'SITE-1',
    name: 'Main Site',
    timezone: 'Asia/Kolkata',
    project: { timezone: 'Asia/Kolkata' },
  } as never;
}

describe('AttendanceService.getSiteRegister', () => {
  beforeEach(() => {
    // Fix "today" to 2026-12-06 10:00 IST (04:30 UTC) so days 01..06 are resolved and 07..31 are future null
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-06T04:30:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves P, A, L, H, W, and future/pre-joining null days for EMPLOYEE', async () => {
    const loadMonthData = vi.fn().mockResolvedValue({
      workers: [
        {
          employeeId: EMP_1_ID,
          displayName: 'Ramesh Kumar',
          employeeCode: 'EMP-0042',
          labourId: null,
          designation: 'Site Engineer',
          joiningDate: new Date('2026-12-01T00:00:00.000Z'),
        },
      ],
      nextCursor: null,
      sessions: [
        { employeeId: EMP_1_ID, businessDate: '2026-12-01' },
        { employeeId: EMP_1_ID, businessDate: '2026-12-02' },
      ],
      leaves: [
        {
          employeeId: EMP_1_ID,
          startDate: new Date('2026-12-03T00:00:00.000Z'),
          endDate: new Date('2026-12-03T00:00:00.000Z'),
        },
      ],
      holidays: [
        { calendarId: 'cal-1', date: new Date('2026-12-05T00:00:00.000Z') },
      ],
      schedules: [
        {
          id: 'sch-site',
          scopeType: 'SITE',
          employeeId: null,
          siteId: SITE_ID,
          projectId: null,
          effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
          effectiveTo: null,
          version: 0,
          revisions: [
            {
              effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
              // Mon(1)..Sat(6) working; Sunday(0) off (2026-12-06 is Sunday!)
              workingWeekdays: [1, 2, 3, 4, 5, 6],
              offNthWeekdays: null,
              rotationAnchor: null,
              rotationLengthDays: null,
              rotationWorkingOffsets: [],
              rotationOffOffsets: [],
              holidayCalendarId: 'cal-1',
            },
          ],
          overrides: [],
        },
      ],
    });

    const uow: AttendanceUnitOfWork = {
      run: async <T>(fn: (r: AttendanceRepos) => Promise<T>): Promise<T> =>
        fn({
          sites: { findById: vi.fn().mockResolvedValue(makeSite()) },
          employees: {
            findByPrincipal: vi.fn().mockResolvedValue({
              id: CALLER_EMP_ID,
              displayName: 'Caller',
              status: 'ACTIVE',
            }),
            findById: vi.fn(),
          },
          siteRegister: { loadMonthData },
        } as unknown as AttendanceRepos),
    };

    const authorizer = {
      assertPermission: vi.fn().mockResolvedValue(undefined),
      getReadableScopes: vi.fn(),
    };

    const svc = new AttendanceService(uow, authorizer);
    const res = await svc.getSiteRegister(actor, COMPANY_ID, {
      siteId: SITE_ID,
      month: '2026-12',
      workerType: 'EMPLOYEE',
    });

    expect(loadMonthData).toHaveBeenCalledWith(
      expect.objectContaining({
        workerType: 'EMPLOYEE',
        excludeEmployeeId: CALLER_EMP_ID,
      }),
    );
    expect(res.daysInMonth).toBe(31);
    expect(res.timezone).toBe('Asia/Kolkata');
    expect(res.items).toHaveLength(1);
    const row = res.items[0]!;
    expect(row.days['01']).toBe('P');
    expect(row.days['02']).toBe('P');
    expect(row.days['03']).toBe('L');
    expect(row.days['04']).toBe('A');
    expect(row.days['05']).toBe('H');
    expect(row.days['06']).toBe('W');
    expect(row.days['07']).toBeNull();
    expect(row.days['31']).toBeNull();
    expect(row.totals).toEqual({
      present: 2,
      absent: 1,
      leave: 1,
      holiday: 1,
      weekOff: 1,
    });
  });

  it('passes workerType=LABOUR and omits excludeEmployeeId when excludeSelf=false', async () => {
    const loadMonthData = vi.fn().mockResolvedValue({
      workers: [
        {
          employeeId: LAB_1_ID,
          displayName: 'Ravi Mason',
          employeeCode: 'LAB-0007',
          labourId: 'LAB-0007',
          designation: 'Mason',
          joiningDate: new Date('2026-12-04T00:00:00.000Z'),
        },
      ],
      nextCursor: null,
      sessions: [{ employeeId: LAB_1_ID, businessDate: '2026-12-05' }],
      leaves: [],
      holidays: [],
      schedules: [],
    });

    const findByPrincipal = vi.fn();
    const uow: AttendanceUnitOfWork = {
      run: async <T>(fn: (r: AttendanceRepos) => Promise<T>): Promise<T> =>
        fn({
          sites: { findById: vi.fn().mockResolvedValue(makeSite()) },
          employees: { findByPrincipal, findById: vi.fn() },
          siteRegister: { loadMonthData },
        } as unknown as AttendanceRepos),
    };

    const svc = new AttendanceService(uow, {
      assertPermission: vi.fn().mockResolvedValue(undefined),
    });

    const res = await svc.getSiteRegister(actor, COMPANY_ID, {
      siteId: SITE_ID,
      month: '2026-12',
      workerType: 'LABOUR',
      excludeSelf: false,
    });

    expect(findByPrincipal).not.toHaveBeenCalled();
    expect(loadMonthData).toHaveBeenCalledWith(
      expect.objectContaining({
        workerType: 'LABOUR',
      }),
    );
    expect(loadMonthData.mock.calls[0]?.[0]).not.toHaveProperty('excludeEmployeeId');
    const row = res.items[0]!;
    expect(row.labourId).toBe('LAB-0007');
    // Days 01..03 are before joiningDate (2026-12-04) -> null
    expect(row.days['01']).toBeNull();
    expect(row.days['03']).toBeNull();
    expect(row.days['04']).toBe('A');
    expect(row.days['05']).toBe('P');
    expect(row.days['06']).toBe('A');
    expect(row.totals).toEqual({
      present: 1,
      absent: 2,
      leave: 0,
      holiday: 0,
      weekOff: 0,
    });
  });

  it('throws 403 AccessDeniedError when caller lacks ATTENDANCE_READ at siteId', async () => {
    const uow: AttendanceUnitOfWork = {
      run: async <T>(fn: (r: AttendanceRepos) => Promise<T>): Promise<T> =>
        fn({} as AttendanceRepos),
    };
    const svc = new AttendanceService(uow, {
      assertPermission: vi.fn().mockRejectedValue(new AccessDeniedError('Out of scope')),
    });

    await expect(
      svc.getSiteRegister(actor, COMPANY_ID, {
        siteId: SITE_ID,
        month: '2026-12',
        workerType: 'EMPLOYEE',
      }),
    ).rejects.toThrow(AccessDeniedError);
  });
});
