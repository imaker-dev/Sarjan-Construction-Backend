import { describe, expect, it } from 'vitest';
import {
  MonthlyAttendanceReportService,
  buildMonthlyAttendanceRows,
  buildMonthlyReportCsv,
  csvEscapeCell,
  type MonthlyReportDataInput,
} from '../../../src/modules/attendance/monthly-report.js';

describe('Monthly Attendance Report', () => {
  it('escapes CSV formula injection and quotes special characters', () => {
    expect(csvEscapeCell('Rahul')).toBe('Rahul');
    expect(csvEscapeCell('=SUM(A1:A5)')).toBe("'=SUM(A1:A5)");
    expect(csvEscapeCell('+919822011223')).toBe("'+919822011223");
    expect(csvEscapeCell('-10')).toBe("'-10");
    expect(csvEscapeCell('@admin')).toBe("'@admin");
    expect(csvEscapeCell('Site A, Block 2')).toBe('"Site A, Block 2"');
    expect(csvEscapeCell('He said "OK"')).toBe('"He said ""OK"""');
  });

  it('classifies P, HD, L, H, O, A, and null (future / pre-joining) with exact precedence', () => {
    const input: MonthlyReportDataInput = {
      month: '2026-12',
      daysInMonth: 6,
      todayStr: '2026-12-05', // Day 6 is in the future
      employees: [
        {
          employeeId: 'emp-1',
          employeeCode: 'EMP-001',
          displayName: 'Rahul Sharma',
          workerClass: 'EMPLOYEE',
          designation: 'Site Engineer',
          departmentId: 'dept-1',
          departmentName: 'Civil',
          siteId: 'site-1',
          siteName: 'Site Alpha',
          projectId: 'proj-1',
          projectName: 'Project One',
          joiningDate: new Date('2026-12-01T00:00:00.000Z'),
        },
        {
          employeeId: 'emp-2',
          employeeCode: 'LAB-001',
          displayName: 'Amit Patel',
          workerClass: 'LABOUR',
          designation: 'Mason',
          departmentId: 'dept-1',
          departmentName: 'Civil',
          siteId: 'site-1',
          siteName: 'Site Alpha',
          projectId: 'proj-1',
          projectName: 'Project One',
          joiningDate: new Date('2026-12-03T00:00:00.000Z'), // Days 1-2 pre-joining
        },
      ],
      sessions: [
        {
          employeeId: 'emp-1',
          businessDate: '2026-12-01',
          presentUnits: 1,
          netDurationMins: 480,
          punchInAt: new Date('2026-12-01T03:30:00.000Z'),
          punchOutAt: new Date('2026-12-01T11:30:00.000Z'),
          scheduledStartAt: null,
          scheduledEndAt: null,
          overtimeHours: 0,
          status: 'COMPLETED',
        },
        {
          employeeId: 'emp-1',
          businessDate: '2026-12-02',
          presentUnits: 0.5, // Half Day
          netDurationMins: 240,
          punchInAt: new Date('2026-12-02T03:30:00.000Z'),
          punchOutAt: new Date('2026-12-02T07:30:00.000Z'),
          scheduledStartAt: null,
          scheduledEndAt: null,
          overtimeHours: 0,
          status: 'COMPLETED',
        },
        // emp-1 Day 3: Approved Leave -> L
        // emp-1 Day 4: Holiday -> H
        // emp-1 Day 5: Absent -> A
        // emp-1 Day 6: Future -> null
        // emp-2 Day 1-2: Pre-joining -> null
        // emp-2 Day 3: Leave -> L
        // emp-2 Day 4: Holiday -> H
        {
          employeeId: 'emp-2',
          businessDate: '2026-12-05',
          presentUnits: 1,
          netDurationMins: 490,
          punchInAt: new Date('2026-12-05T03:30:00.000Z'),
          punchOutAt: new Date('2026-12-05T11:40:00.000Z'),
          scheduledStartAt: null,
          scheduledEndAt: null,
          overtimeHours: 0.25,
          status: 'COMPLETED',
        },
      ],
      leaves: [
        {
          employeeId: 'emp-1',
          startDate: new Date('2026-12-03T00:00:00.000Z'),
          endDate: new Date('2026-12-03T00:00:00.000Z'),
          leaveType: 'CASUAL',
          reason: 'Family function',
          isHalfDay: false,
        },
        {
          employeeId: 'emp-2',
          startDate: new Date('2026-12-03T00:00:00.000Z'),
          endDate: new Date('2026-12-03T00:00:00.000Z'),
          leaveType: 'SICK',
          reason: 'Fever',
          isHalfDay: false,
        },
      ],
      holidays: [
        {
          calendarId: 'cal-1',
          date: new Date('2026-12-04T00:00:00.000Z'),
          name: 'Founder Day',
        },
      ],
      schedules: [],
    };

    const { rows, summary } = buildMonthlyAttendanceRows(input);

    expect(rows).toHaveLength(2);
    const [r0, r1] = rows;
    expect(r0?.days).toEqual({
      '01': 'P',
      '02': 'HD',
      '03': 'L',
      '04': 'H',
      '05': 'A',
      '06': null,
    });
    expect(r0?.totals).toEqual({ P: 1, A: 1, L: 1, H: 1, O: 0, HD: 1 });

    expect(r1?.days).toEqual({
      '01': null,
      '02': null,
      '03': 'L',
      '04': 'H',
      '05': 'P',
      '06': null,
    });
    expect(r1?.totals).toEqual({ P: 1, A: 0, L: 1, H: 1, O: 0, HD: 0 });

    expect(summary).toEqual({
      totalPeople: 2,
      P: 2,
      A: 1,
      L: 2,
      H: 2,
      O: 0,
      HD: 1,
    });
  });

  it('produces RFC-4180 CSV with UTF-8 BOM matching the exact matrix layout', () => {
    const csv = buildMonthlyReportCsv({
      month: '2026-12',
      daysInMonth: 3,
      rows: [
        {
          employeeId: 'e1',
          employeeCode: 'EMP-001',
          displayName: 'Rahul',
          workerClass: 'EMPLOYEE',
          designation: 'Engineer',
          departmentId: 'd1',
          departmentName: 'Civil',
          siteId: 's1',
          siteName: 'Site A',
          projectId: 'p1',
          projectName: 'Proj 1',
          days: { '01': 'P', '02': 'A', '03': 'H' },
          totals: { P: 1, A: 1, L: 0, H: 1, O: 0, HD: 0 },
        },
      ],
    });

    expect(csv.startsWith('\uFEFF')).toBe(true);
    const lines = csv.slice(1).trim().split('\r\n');
    expect(lines[0]).toBe('Employee,Code,Type,Department,Site,1,2,3,P,A,L,H,O,HD');
    expect(lines[1]).toBe('Rahul,EMP-001,EMPLOYEE,Civil,Site A,P,A,H,1,1,0,1,0,0');
  });
});

describe('MonthlyAttendanceReportService — labour calendar & workerClass filter', () => {
  function makeMockPrisma(capturedWhere: Array<Record<string, unknown>>, rows: unknown[]) {
    return {
      employee: {
        findMany: async (args: { where: Record<string, unknown> }) => {
          capturedWhere.push(args.where);
          return rows;
        },
      },
      attendanceSession: { findMany: async () => [] },
      leaveRequest: { findMany: async () => [] },
      holiday: { findMany: async () => [] },
      workSchedule: { findMany: async () => [] },
      headOffice: { findFirst: async () => ({ timezone: 'Asia/Kolkata' }) },
    };
  }

  it('does not exclude labourers when fetching a single-employee monthly calendar and resolves scope from engagement', async () => {
    const capturedWhere: Array<Record<string, unknown>> = [];
    const scopeChecks: Array<{ scopeType: string; scopeId: string }> = [];
    const prisma = makeMockPrisma(capturedWhere, [
      {
        id: 'lab-1',
        employeeCode: 'LAB-00006',
        displayName: 'BB-1',
        designation: null,
        joiningDate: new Date('2027-01-01T00:00:00.000Z'),
        labourProfile: null,
        labourEngagements: [
          {
            id: 'eng-1',
            siteId: 'site-1',
            site: { id: 'site-1', name: 'Mundra Warehouse', projectId: 'proj-1' },
            projectId: 'proj-1',
            project: { id: 'proj-1', name: 'Mundra Project' },
          },
        ],
        memberships: [],
      },
    ]);
    const authorizer = {
      hasPermission: async (
        _principalId: string,
        _perm: string,
        target: { scopeType: string; scopeId: string },
      ) => {
        if (target.scopeType === 'COMPANY') return false;
        scopeChecks.push({ scopeType: target.scopeType, scopeId: target.scopeId });
        return target.scopeType === 'SITE' && target.scopeId === 'site-1';
      },
    };

    const svc = new MonthlyAttendanceReportService(prisma as never, authorizer as never);
    const result = await svc.getEmployeeMonthlyCalendar('actor-1', 'comp-1', 'lab-1', '2027-01');

    expect(capturedWhere[0]).toMatchObject({ companyId: 'comp-1', status: 'ACTIVE', id: 'lab-1' });
    expect(capturedWhere[0]).not.toHaveProperty('labourProfile');
    expect(capturedWhere[0]).not.toHaveProperty('labourEngagements');
    expect(scopeChecks).toEqual([{ scopeType: 'SITE', scopeId: 'site-1' }]);
    expect(result.employee.workerClass).toBe('LABOUR');
    expect(result.employee.siteName).toBe('Mundra Warehouse');
    expect(result.employee.projectName).toBe('Mundra Project');
  });

  it('excludes labourers by default in the monthly report list and includes them when workerClass=LABOUR', async () => {
    const capturedWhere: Array<Record<string, unknown>> = [];
    const prisma = makeMockPrisma(capturedWhere, []);
    const authorizer = { hasPermission: async () => true };
    const svc = new MonthlyAttendanceReportService(prisma as never, authorizer as never);

    await svc.getMonthlyReport('actor-1', 'comp-1', { month: '2027-01' });
    expect(capturedWhere[0]).toMatchObject({
      labourProfile: { is: null },
      labourEngagements: { none: { companyId: 'comp-1' } },
    });

    await svc.getMonthlyReport('actor-1', 'comp-1', { month: '2027-01', workerClass: 'LABOUR' });
    expect(capturedWhere[1]).toMatchObject({
      labourProfile: { isNot: null },
    });
  });
});
