import { Type, type Static } from '@sinclair/typebox';
import type { PrismaClient } from '@prisma/client';
import { classifyWithOverrides, type ScheduleWeekSpec } from '../schedule/classify.js';
import type { AccessControlService, ScopeTarget } from '../access-control/service.js';
import { AttendanceEntityNotFoundError } from './errors.js';

const ATTENDANCE_READ = 'ATTENDANCE_READ';

export const MonthlyAttendanceReportQuery = Type.Object(
  {
    month: Type.String({ pattern: '^\\d{4}-(?:0[1-9]|1[0-2])$' }),
    workerClass: Type.Optional(Type.Union([Type.Literal('EMPLOYEE'), Type.Literal('LABOUR')])),
    projectId: Type.Optional(Type.String({ format: 'uuid' })),
    siteId: Type.Optional(Type.String({ format: 'uuid' })),
    departmentId: Type.Optional(Type.String({ format: 'uuid' })),
    search: Type.Optional(Type.String({ maxLength: 120 })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500, default: 200 })),
    cursor: Type.Optional(Type.String({ format: 'uuid' })),
  },
  { additionalProperties: false },
);

export const EmployeeMonthlyCalendarQuery = Type.Object(
  {
    month: Type.String({ pattern: '^\\d{4}-(?:0[1-9]|1[0-2])$' }),
  },
  { additionalProperties: false },
);

export const EmployeeMonthlyCalendarParams = Type.Object({
  employeeId: Type.String({ format: 'uuid' }),
});

export type MonthlyAttendanceReportFilter = Static<typeof MonthlyAttendanceReportQuery>;
export type EmployeeMonthlyCalendarFilter = Static<typeof EmployeeMonthlyCalendarQuery>;

export type MonthlyDayCode = 'P' | 'A' | 'L' | 'H' | 'O' | 'HD' | null;

export interface MonthlyReportTotals {
  P: number;
  A: number;
  L: number;
  H: number;
  O: number;
  HD: number;
}

export interface MonthlyReportEmployeeInput {
  employeeId: string;
  employeeCode: string;
  displayName: string;
  workerClass: 'EMPLOYEE' | 'LABOUR';
  designation: string | null;
  departmentId: string | null;
  departmentName: string | null;
  siteId: string | null;
  siteName: string | null;
  projectId: string | null;
  projectName: string | null;
  joiningDate: Date | null;
}

export interface MonthlyReportSessionInput {
  employeeId: string;
  businessDate: string;
  presentUnits: number;
  netDurationMins: number;
  punchInAt: Date | null;
  punchOutAt: Date | null;
  scheduledStartAt: Date | null;
  scheduledEndAt: Date | null;
  overtimeHours: number;
  status: string;
  breakMode?: 'FIXED' | 'DYNAMIC' | null;
  breakCount?: number;
  breakMinutes?: number;
}

export interface MonthlyReportLeaveInput {
  employeeId: string;
  startDate: Date;
  endDate: Date;
  leaveType: string;
  reason: string;
  isHalfDay: boolean;
}

export interface MonthlyReportHolidayInput {
  calendarId: string;
  date: Date;
  name: string;
}

export interface MonthlyReportScheduleInput {
  id: string;
  scopeType: string;
  employeeId: string | null;
  departmentId: string | null;
  siteId: string | null;
  projectId: string | null;
  effectiveFrom: Date;
  effectiveTo: Date | null;
  revisions: Array<{
    effectiveFrom: Date;
    workingWeekdays: number[];
    offNthWeekdays: unknown;
    rotationAnchor: Date | null;
    rotationLengthDays: number | null;
    rotationWorkingOffsets: number[];
    rotationOffOffsets: number[];
    holidayCalendarId: string | null;
  }>;
  overrides: Array<{
    date: Date;
    disposition: 'WORKING' | 'OFF';
  }>;
}

export interface MonthlyReportDataInput {
  month: string;
  daysInMonth: number;
  todayStr: string;
  employees: MonthlyReportEmployeeInput[];
  sessions: MonthlyReportSessionInput[];
  leaves: MonthlyReportLeaveInput[];
  holidays: MonthlyReportHolidayInput[];
  schedules: MonthlyReportScheduleInput[];
}

export interface MonthlyReportRow {
  employeeId: string;
  employeeCode: string;
  displayName: string;
  workerClass: 'EMPLOYEE' | 'LABOUR';
  designation: string | null;
  departmentId: string | null;
  departmentName: string | null;
  siteId: string | null;
  siteName: string | null;
  projectId: string | null;
  projectName: string | null;
  days: Record<string, MonthlyDayCode>;
  totals: MonthlyReportTotals;
}

export interface MonthlyCalendarDayDetail {
  day: number;
  date: string;
  code: MonthlyDayCode;
  punchInAt: string | null;
  punchOutAt: string | null;
  workedMinutes: number;
  overtimeHours: number;
  presentUnits: number;
  lateMinutes: number;
  earlyLeaveMinutes: number;
  breakMode?: 'FIXED' | 'DYNAMIC' | null;
  breakCount?: number;
  breakMinutes?: number;
  leaveType: string | null;
  leaveReason: string | null;
  holidayName: string | null;
  statusNote: string | null;
}

export function csvEscapeCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let str = String(value);
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function buildMonthlyReportCsv(input: {
  month: string;
  daysInMonth: number;
  rows: MonthlyReportRow[];
}): string {
  const dayHeaders = Array.from({ length: input.daysInMonth }, (_, i) => String(i + 1));
  const header = [
    'Employee',
    'Code',
    'Type',
    'Department',
    'Site',
    ...dayHeaders,
    'P',
    'A',
    'L',
    'H',
    'O',
    'HD',
  ].map(csvEscapeCell);

  const lines: string[] = [header.join(',')];
  for (const row of input.rows) {
    const dayCells = Array.from({ length: input.daysInMonth }, (_, i) => {
      const dd = String(i + 1).padStart(2, '0');
      return csvEscapeCell(row.days[dd] ?? '');
    });
    const line = [
      csvEscapeCell(row.displayName),
      csvEscapeCell(row.employeeCode),
      csvEscapeCell(row.workerClass),
      csvEscapeCell(row.departmentName ?? ''),
      csvEscapeCell(row.siteName ?? ''),
      ...dayCells,
      csvEscapeCell(row.totals.P),
      csvEscapeCell(row.totals.A),
      csvEscapeCell(row.totals.L),
      csvEscapeCell(row.totals.H),
      csvEscapeCell(row.totals.O),
      csvEscapeCell(row.totals.HD),
    ];
    lines.push(line.join(','));
  }

  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

function scheduleScopeRank(scopeType: string): number {
  switch (scopeType) {
    case 'EMPLOYEE':
      return 5;
    case 'DEPARTMENT':
      return 4;
    case 'SITE':
      return 3;
    case 'PROJECT':
      return 2;
    default:
      return 1;
  }
}

function createScheduleClassifier(
  holidays: MonthlyReportHolidayInput[],
  schedules: MonthlyReportScheduleInput[],
) {
  const holidaysByCalendar = new Map<string, Map<string, string>>();
  const allCompanyHolidays = new Map<string, string>();

  for (const h of holidays) {
    const dStr = h.date.toISOString().slice(0, 10);
    if (!allCompanyHolidays.has(dStr)) allCompanyHolidays.set(dStr, h.name);
    let calMap = holidaysByCalendar.get(h.calendarId);
    if (!calMap) {
      calMap = new Map<string, string>();
      holidaysByCalendar.set(h.calendarId, calMap);
    }
    calMap.set(dStr, h.name);
  }

  const sortedSchedules = [...schedules].sort(
    (a, b) => scheduleScopeRank(b.scopeType) - scheduleScopeRank(a.scopeType),
  );

  const overrideMapBySchedule = new Map<string, Map<string, 'WORKING' | 'OFF'>>();
  for (const sch of sortedSchedules) {
    const m = new Map<string, 'WORKING' | 'OFF'>();
    for (const ov of sch.overrides) {
      m.set(ov.date.toISOString().slice(0, 10), ov.disposition);
    }
    overrideMapBySchedule.set(sch.id, m);
  }

  return (
    emp: MonthlyReportEmployeeInput,
    dateStr: string,
  ): { code: 'H' | 'O' | null; holidayName: string | null } => {
    for (const sch of sortedSchedules) {
      if (sch.scopeType === 'EMPLOYEE' && sch.employeeId !== emp.employeeId) continue;
      if (sch.scopeType === 'DEPARTMENT' && sch.departmentId !== emp.departmentId) continue;
      if (sch.scopeType === 'SITE' && sch.siteId !== emp.siteId) continue;
      if (sch.scopeType === 'PROJECT' && sch.projectId !== emp.projectId) continue;

      const effFrom = sch.effectiveFrom.toISOString().slice(0, 10);
      const effTo = sch.effectiveTo ? sch.effectiveTo.toISOString().slice(0, 10) : null;
      if (effFrom > dateStr || (effTo !== null && effTo < dateStr)) continue;

      const rev = sch.revisions.find((r) => r.effectiveFrom.toISOString().slice(0, 10) <= dateStr);
      if (!rev) continue;

      const spec: ScheduleWeekSpec = {
        workingWeekdays: rev.workingWeekdays,
        offNthWeekdays: (rev.offNthWeekdays as ScheduleWeekSpec['offNthWeekdays']) ?? null,
        rotation:
          rev.rotationAnchor !== null && rev.rotationLengthDays !== null
            ? {
              anchor: rev.rotationAnchor.toISOString().slice(0, 10),
              lengthDays: rev.rotationLengthDays,
              workingOffsets: rev.rotationWorkingOffsets,
              offOffsets: rev.rotationOffOffsets,
            }
            : null,
      };

      const calMap = rev.holidayCalendarId
        ? (holidaysByCalendar.get(rev.holidayCalendarId) ?? new Map<string, string>())
        : allCompanyHolidays;
      const calDates = new Set(calMap.keys());
      const ov = overrideMapBySchedule.get(sch.id)?.get(dateStr) ?? null;
      const classified = classifyWithOverrides(spec, dateStr, calDates, ov);

      if (classified.day === 'HOLIDAY') {
        return {
          code: 'H',
          holidayName: calMap.get(dateStr) ?? allCompanyHolidays.get(dateStr) ?? 'Holiday',
        };
      }
      if (classified.day === 'WEEKLY_OFF') {
        return { code: 'O', holidayName: null };
      }
      return { code: null, holidayName: null };
    }

    if (allCompanyHolidays.has(dateStr)) {
      return { code: 'H', holidayName: allCompanyHolidays.get(dateStr) ?? 'Holiday' };
    }
    return { code: null, holidayName: null };
  };
}

export function buildMonthlyAttendanceRows(input: MonthlyReportDataInput): {
  rows: MonthlyReportRow[];
  summary: MonthlyReportTotals & { totalPeople: number };
  detailsByEmployee: Map<string, MonthlyCalendarDayDetail[]>;
} {
  const sessionsByKey = new Map<string, MonthlyReportSessionInput[]>();
  for (const s of input.sessions) {
    const key = `${s.employeeId}:${s.businessDate}`;
    const list = sessionsByKey.get(key) ?? [];
    list.push(s);
    sessionsByKey.set(key, list);
  }

  const leavesByEmp = new Map<string, MonthlyReportLeaveInput[]>();
  for (const l of input.leaves) {
    const list = leavesByEmp.get(l.employeeId) ?? [];
    list.push(l);
    leavesByEmp.set(l.employeeId, list);
  }

  const classifyDay = createScheduleClassifier(input.holidays, input.schedules);
  const summary = { totalPeople: input.employees.length, P: 0, A: 0, L: 0, H: 0, O: 0, HD: 0 };
  const detailsByEmployee = new Map<string, MonthlyCalendarDayDetail[]>();

  const rows: MonthlyReportRow[] = input.employees.map((emp) => {
    const days: Record<string, MonthlyDayCode> = {};
    const totals: MonthlyReportTotals = { P: 0, A: 0, L: 0, H: 0, O: 0, HD: 0 };
    const dayDetails: MonthlyCalendarDayDetail[] = [];
    const joiningDateStr = emp.joiningDate ? emp.joiningDate.toISOString().slice(0, 10) : null;
    const empLeaves = leavesByEmp.get(emp.employeeId) ?? [];

    for (let d = 1; d <= input.daysInMonth; d++) {
      const dd = String(d).padStart(2, '0');
      const dateStr = `${input.month}-${dd}`;

      if (dateStr > input.todayStr || (joiningDateStr !== null && dateStr < joiningDateStr)) {
        days[dd] = null;
        dayDetails.push({
          day: d,
          date: dateStr,
          code: null,
          punchInAt: null,
          punchOutAt: null,
          workedMinutes: 0,
          overtimeHours: 0,
          presentUnits: 0,
          lateMinutes: 0,
          earlyLeaveMinutes: 0,
          leaveType: null,
          leaveReason: null,
          holidayName: null,
          statusNote:
            joiningDateStr !== null && dateStr < joiningDateStr ? 'Before joining date' : null,
        });
        continue;
      }

      const daySessions = sessionsByKey.get(`${emp.employeeId}:${dateStr}`) ?? [];
      if (daySessions.length > 0) {
        const presentUnitsSum = daySessions.reduce(
          (acc, s) => acc + Number(s.presentUnits || 0),
          0,
        );
        const workedMinsSum = daySessions.reduce(
          (acc, s) => acc + Number(s.netDurationMins || 0),
          0,
        );
        const overtimeSum = daySessions.reduce((acc, s) => acc + Number(s.overtimeHours || 0), 0);
        const dayBreakMode =
          daySessions.find((s) => s.breakMode === 'DYNAMIC')?.breakMode ??
          daySessions.find((s) => s.breakMode !== null && s.breakMode !== undefined)?.breakMode ??
          null;
        const breakCountSum = daySessions.reduce((acc, s) => acc + Number(s.breakCount || 0), 0);
        const breakMinutesSum = daySessions.reduce(
          (acc, s) => acc + Number(s.breakMinutes || 0),
          0,
        );
        const sortedIn = daySessions
          .map((s) => s.punchInAt)
          .filter((t): t is Date => t !== null)
          .sort((a, b) => a.getTime() - b.getTime());
        const sortedOut = daySessions
          .map((s) => s.punchOutAt)
          .filter((t): t is Date => t !== null)
          .sort((a, b) => b.getTime() - a.getTime());
        const firstSession = daySessions[0]!;
        const lastSession = daySessions[daySessions.length - 1]!;
        const punchInAt = sortedIn[0] ?? null;
        const punchOutAt = sortedOut[0] ?? null;

        let lateMinutes = 0;
        if (punchInAt && firstSession.scheduledStartAt) {
          lateMinutes = Math.max(
            0,
            Math.round((punchInAt.getTime() - firstSession.scheduledStartAt.getTime()) / 60000),
          );
        }
        let earlyLeaveMinutes = 0;
        if (punchOutAt && lastSession.scheduledEndAt) {
          earlyLeaveMinutes = Math.max(
            0,
            Math.round((lastSession.scheduledEndAt.getTime() - punchOutAt.getTime()) / 60000),
          );
        }

        const isHalfDay = presentUnitsSum > 0 && presentUnitsSum < 1;
        const code: MonthlyDayCode = isHalfDay ? 'HD' : 'P';
        days[dd] = code;
        totals[code] += 1;
        summary[code] += 1;

        dayDetails.push({
          day: d,
          date: dateStr,
          code,
          punchInAt: punchInAt ? punchInAt.toISOString() : null,
          punchOutAt: punchOutAt ? punchOutAt.toISOString() : null,
          workedMinutes: workedMinsSum,
          overtimeHours: Number(overtimeSum.toFixed(2)),
          presentUnits: Number(presentUnitsSum.toFixed(1)),
          lateMinutes,
          earlyLeaveMinutes,
          breakMode: dayBreakMode,
          breakCount: breakCountSum,
          breakMinutes: breakMinutesSum,
          leaveType: null,
          leaveReason: null,
          holidayName: null,
          statusNote: firstSession.status === 'IN_PROGRESS' ? 'Shift in progress' : null,
        });
        continue;
      }

      const matchedLeave = empLeaves.find(
        (l) =>
          l.startDate.toISOString().slice(0, 10) <= dateStr &&
          dateStr <= l.endDate.toISOString().slice(0, 10),
      );
      if (matchedLeave) {
        days[dd] = 'L';
        totals.L += 1;
        summary.L += 1;
        dayDetails.push({
          day: d,
          date: dateStr,
          code: 'L',
          punchInAt: null,
          punchOutAt: null,
          workedMinutes: 0,
          overtimeHours: 0,
          presentUnits: 0,
          lateMinutes: 0,
          earlyLeaveMinutes: 0,
          leaveType: matchedLeave.leaveType,
          leaveReason: matchedLeave.reason,
          holidayName: null,
          statusNote: matchedLeave.isHalfDay ? 'Half-day approved leave' : 'Approved leave',
        });
        continue;
      }

      const nonWorking = classifyDay(emp, dateStr);
      if (nonWorking.code === 'H') {
        days[dd] = 'H';
        totals.H += 1;
        summary.H += 1;
        dayDetails.push({
          day: d,
          date: dateStr,
          code: 'H',
          punchInAt: null,
          punchOutAt: null,
          workedMinutes: 0,
          overtimeHours: 0,
          presentUnits: 0,
          lateMinutes: 0,
          earlyLeaveMinutes: 0,
          leaveType: null,
          leaveReason: null,
          holidayName: nonWorking.holidayName,
          statusNote: nonWorking.holidayName,
        });
        continue;
      }
      if (nonWorking.code === 'O') {
        days[dd] = 'O';
        totals.O += 1;
        summary.O += 1;
        dayDetails.push({
          day: d,
          date: dateStr,
          code: 'O',
          punchInAt: null,
          punchOutAt: null,
          workedMinutes: 0,
          overtimeHours: 0,
          presentUnits: 0,
          lateMinutes: 0,
          earlyLeaveMinutes: 0,
          leaveType: null,
          leaveReason: null,
          holidayName: null,
          statusNote: 'Week off / Rest day',
        });
        continue;
      }

      days[dd] = 'A';
      totals.A += 1;
      summary.A += 1;
      dayDetails.push({
        day: d,
        date: dateStr,
        code: 'A',
        punchInAt: null,
        punchOutAt: null,
        workedMinutes: 0,
        overtimeHours: 0,
        presentUnits: 0,
        lateMinutes: 0,
        earlyLeaveMinutes: 0,
        leaveType: null,
        leaveReason: null,
        holidayName: null,
        statusNote: 'No attendance recorded',
      });
    }

    detailsByEmployee.set(emp.employeeId, dayDetails);

    return {
      employeeId: emp.employeeId,
      employeeCode: emp.employeeCode,
      displayName: emp.displayName,
      workerClass: emp.workerClass,
      designation: emp.designation,
      departmentId: emp.departmentId,
      departmentName: emp.departmentName,
      siteId: emp.siteId,
      siteName: emp.siteName,
      projectId: emp.projectId,
      projectName: emp.projectName,
      days,
      totals,
    };
  });

  return { rows, summary, detailsByEmployee };
}

export class MonthlyAttendanceReportService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly authorizer: AccessControlService,
  ) { }

  private async hasCompanyWideRead(principalId: string, companyId: string): Promise<boolean> {
    return this.authorizer.hasPermission(principalId, ATTENDANCE_READ, {
      companyId,
      scopeType: 'COMPANY',
      scopeId: companyId,
    });
  }

  private async loadMonthPayload(
    principalId: string,
    companyId: string,
    filter: MonthlyAttendanceReportFilter & { onlyEmployeeId?: string },
  ) {
    const year = Number(filter.month.slice(0, 4));
    const monthNum = Number(filter.month.slice(5, 7));
    const daysInMonth = new Date(Date.UTC(year, monthNum, 0)).getUTCDate();
    const monthStartStr = `${filter.month}-01`;
    const monthEndStr = `${filter.month}-${String(daysInMonth).padStart(2, '0')}`;
    const monthStartDate = new Date(`${monthStartStr}T00:00:00.000Z`);
    const monthEndDate = new Date(`${monthEndStr}T23:59:59.999Z`);
    const limit = Math.min(Math.max(filter.limit ?? 200, 1), 500);

    const companyWide = await this.hasCompanyWideRead(principalId, companyId);

    const searchTrimmed = filter.search?.trim();
    const membershipFilter: Record<string, unknown> = { endedAt: null };
    if (filter.departmentId) membershipFilter.departmentId = filter.departmentId;
    if (filter.siteId || filter.projectId) {
      membershipFilter.department = {
        ...(filter.siteId ? { siteId: filter.siteId } : {}),
        ...(filter.projectId ? { projectId: filter.projectId } : {}),
      };
    }

    const where: Record<string, unknown> = {
      companyId,
      status: 'ACTIVE',
      ...(filter.onlyEmployeeId ? { id: filter.onlyEmployeeId } : {}),
      ...(filter.onlyEmployeeId && !filter.workerClass
        ? {}
        : filter.workerClass === 'LABOUR'
          ? { labourProfile: { isNot: null } }
          : {
              labourProfile: { is: null },
              labourEngagements: { none: { companyId } },
            }),
      ...(filter.departmentId || filter.siteId || filter.projectId
        ? { memberships: { some: membershipFilter } }
        : {}),
      ...(searchTrimmed
        ? {
          OR: [
            { displayName: { contains: searchTrimmed, mode: 'insensitive' } },
            { employeeCode: { contains: searchTrimmed, mode: 'insensitive' } },
          ],
        }
        : {}),
    };

    const rawEmployees = await this.prisma.employee.findMany({
      where,
      orderBy: [{ displayName: 'asc' }, { id: 'asc' }],
      take: filter.onlyEmployeeId ? 1 : limit + 1,
      ...(filter.cursor && !filter.onlyEmployeeId
        ? { cursor: { id: filter.cursor }, skip: 1 }
        : {}),
      select: {
        id: true,
        employeeCode: true,
        displayName: true,
        designation: true,
        joiningDate: true,
        labourProfile: { select: { id: true } },
        labourEngagements: {
          where: { companyId },
          orderBy: [{ status: 'asc' }, { joiningDate: 'desc' }],
          take: 1,
          select: {
            id: true,
            siteId: true,
            site: { select: { id: true, name: true, projectId: true } },
            projectId: true,
            project: { select: { id: true, name: true } },
          },
        },
        memberships: {
          where: { endedAt: null },
          orderBy: [{ isPrimary: 'desc' }, { startedAt: 'desc' }],
          take: 1,
          select: {
            departmentId: true,
            department: {
              select: {
                id: true,
                name: true,
                siteId: true,
                site: { select: { id: true, name: true, projectId: true } },
                projectId: true,
                project: { select: { id: true, name: true } },
                baseHeadOfficeId: true,
              },
            },
          },
        },
      },
    });

    // If caller doesn't hold company/HO-wide read, filter strictly to scopes they can read.
    const authorizedEmployees = [];
    for (const emp of rawEmployees) {
      if (companyWide) {
        authorizedEmployees.push(emp);
        continue;
      }
      const dept = emp.memberships[0]?.department;
      const eng = emp.labourEngagements?.[0];
      let target: ScopeTarget = { companyId, scopeType: 'COMPANY', scopeId: companyId };
      if (dept?.siteId) {
        target = { companyId, scopeType: 'SITE', scopeId: dept.siteId };
      } else if (eng?.siteId) {
        target = { companyId, scopeType: 'SITE', scopeId: eng.siteId };
      } else if (dept?.projectId) {
        target = { companyId, scopeType: 'PROJECT', scopeId: dept.projectId };
      } else if (eng?.projectId) {
        target = { companyId, scopeType: 'PROJECT', scopeId: eng.projectId };
      } else if (dept?.baseHeadOfficeId) {
        target = { companyId, scopeType: 'HEAD_OFFICE', scopeId: dept.baseHeadOfficeId };
      }
      const allowed = await this.authorizer.hasPermission(principalId, ATTENDANCE_READ, target);
      if (allowed) {
        authorizedEmployees.push(emp);
      }
    }

    const hasMore = !filter.onlyEmployeeId && authorizedEmployees.length > limit;
    const pageEmployees = hasMore ? authorizedEmployees.slice(0, limit) : authorizedEmployees;
    const nextCursor = hasMore ? (pageEmployees[pageEmployees.length - 1]?.id ?? null) : null;

    const employees: MonthlyReportEmployeeInput[] = pageEmployees.map((emp) => {
      const dept = emp.memberships[0]?.department ?? null;
      const eng = emp.labourEngagements?.[0] ?? null;
      const isLabour = Boolean(emp.labourProfile) || Boolean(eng);
      return {
        employeeId: emp.id,
        employeeCode: emp.employeeCode,
        displayName: emp.displayName,
        workerClass: isLabour ? 'LABOUR' : 'EMPLOYEE',
        designation: emp.designation,
        departmentId: dept?.id ?? null,
        departmentName: dept?.name ?? null,
        siteId: dept?.site?.id ?? eng?.site?.id ?? null,
        siteName: dept?.site?.name ?? eng?.site?.name ?? null,
        projectId: dept?.project?.id ?? dept?.site?.projectId ?? eng?.project?.id ?? eng?.site?.projectId ?? null,
        projectName: dept?.project?.name ?? eng?.project?.name ?? null,
        joiningDate: emp.joiningDate,
      };
    });

    const employeeIds = employees.map((e) => e.employeeId);

    const [sessions, leaves, holidays, schedules] =
      employeeIds.length === 0
        ? [[], [], [], []]
        : await Promise.all([
          this.prisma.attendanceSession.findMany({
            where: {
              companyId,
              employeeId: { in: employeeIds },
              businessDate: { gte: monthStartStr, lte: monthEndStr },
            },
            select: {
              employeeId: true,
              businessDate: true,
              presentUnits: true,
              netDurationMins: true,
              punchInAt: true,
              punchOutAt: true,
              scheduledStartAt: true,
              scheduledEndAt: true,
              overtimeHours: true,
              status: true,
              policy: {
                select: { breakMode: true },
              },
              breaks: {
                select: {
                  durationMins: true,
                  startedAt: true,
                  endedAt: true,
                },
              },
            },
          }),
          this.prisma.leaveRequest.findMany({
            where: {
              companyId,
              employeeId: { in: employeeIds },
              status: 'APPROVED',
              startDate: { lte: monthEndDate },
              endDate: { gte: monthStartDate },
            },
            select: {
              employeeId: true,
              startDate: true,
              endDate: true,
              leaveType: true,
              reason: true,
              isHalfDay: true,
            },
          }),
          this.prisma.holiday.findMany({
            where: {
              companyId,
              status: 'ACTIVE',
              date: { gte: monthStartDate, lte: monthEndDate },
            },
            select: {
              calendarId: true,
              date: true,
              name: true,
            },
          }),
          this.prisma.workSchedule.findMany({
            where: {
              companyId,
              status: 'ACTIVE',
              effectiveFrom: { lte: monthEndDate },
              OR: [{ effectiveTo: null }, { effectiveTo: { gte: monthStartDate } }],
            },
            select: {
              id: true,
              scopeType: true,
              employeeId: true,
              departmentId: true,
              siteId: true,
              projectId: true,
              effectiveFrom: true,
              effectiveTo: true,
              revisions: {
                orderBy: { effectiveFrom: 'desc' },
                select: {
                  effectiveFrom: true,
                  workingWeekdays: true,
                  offNthWeekdays: true,
                  rotationAnchor: true,
                  rotationLengthDays: true,
                  rotationWorkingOffsets: true,
                  rotationOffOffsets: true,
                  holidayCalendarId: true,
                },
              },
              overrides: {
                where: {
                  status: 'ACTIVE',
                  date: { gte: monthStartDate, lte: monthEndDate },
                },
                select: {
                  date: true,
                  disposition: true,
                },
              },
            },
          }),
        ]);

    const primaryHo = await this.prisma.headOffice.findFirst({
      where: { companyId, status: 'ACTIVE' },
      orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
      select: { timezone: true },
    });
    const timezone = primaryHo?.timezone || 'Asia/Kolkata';
    const todayStr = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());

    const built = buildMonthlyAttendanceRows({
      month: filter.month,
      daysInMonth,
      todayStr,
      employees,
      sessions: sessions.map((s) => {
        const breakList = Array.isArray(s.breaks) ? s.breaks : [];
        const breakMinutes = breakList.reduce((acc, b) => {
          const stored = Number(b.durationMins ?? 0);
          if (stored > 0) return acc + stored;
          if (b.startedAt && b.endedAt) {
            return (
              acc +
              Math.max(
                0,
                Math.round(
                  (new Date(b.endedAt).getTime() - new Date(b.startedAt).getTime()) / 60000,
                ),
              )
            );
          }
          return acc;
        }, 0);
        return {
          ...s,
          presentUnits: Number(s.presentUnits),
          overtimeHours: Number(s.overtimeHours),
          breakMode: s.policy?.breakMode ?? null,
          breakCount: breakList.length,
          breakMinutes,
        };
      }),
      leaves,
      holidays,
      schedules: schedules.map((sch) => ({
        ...sch,
        overrides: sch.overrides.map((ov) => ({
          date: ov.date,
          disposition: ov.disposition === 'WORKING' ? 'WORKING' : 'OFF',
        })),
      })),
    });

    const days = Array.from({ length: daysInMonth }, (_, i) => {
      const day = i + 1;
      const dd = String(day).padStart(2, '0');
      const dateStr = `${filter.month}-${dd}`;
      const weekday = new Intl.DateTimeFormat('en-US', {
        weekday: 'short',
        timeZone: 'UTC',
      }).format(new Date(`${dateStr}T00:00:00.000Z`));
      return { day, dd, date: dateStr, weekday };
    });

    return {
      month: filter.month,
      year,
      monthNumber: monthNum,
      daysInMonth,
      timezone,
      days,
      nextCursor,
      ...built,
    };
  }

  async getMonthlyReport(
    principalId: string,
    companyId: string,
    filter: MonthlyAttendanceReportFilter,
  ) {
    const payload = await this.loadMonthPayload(principalId, companyId, filter);
    return {
      month: payload.month,
      year: payload.year,
      monthNumber: payload.monthNumber,
      daysInMonth: payload.daysInMonth,
      timezone: payload.timezone,
      days: payload.days,
      summary: payload.summary,
      rows: payload.rows,
      nextCursor: payload.nextCursor,
    };
  }

  async getEmployeeMonthlyCalendar(
    principalId: string,
    companyId: string,
    employeeId: string,
    month: string,
  ) {
    const payload = await this.loadMonthPayload(principalId, companyId, {
      month,
      onlyEmployeeId: employeeId,
    });
    const row = payload.rows[0];
    if (!row) {
      throw new AttendanceEntityNotFoundError('Employee', employeeId);
    }
    return {
      month: payload.month,
      year: payload.year,
      monthNumber: payload.monthNumber,
      daysInMonth: payload.daysInMonth,
      timezone: payload.timezone,
      employee: {
        employeeId: row.employeeId,
        employeeCode: row.employeeCode,
        displayName: row.displayName,
        workerClass: row.workerClass,
        designation: row.designation,
        departmentName: row.departmentName,
        siteName: row.siteName,
        projectName: row.projectName,
      },
      totals: row.totals,
      days: payload.detailsByEmployee.get(employeeId) ?? [],
    };
  }

  async exportMonthlyReportCsv(
    principalId: string,
    companyId: string,
    filter: MonthlyAttendanceReportFilter,
  ): Promise<{ fileName: string; contentType: string; csv: string }> {
    const payload = await this.loadMonthPayload(principalId, companyId, {
      ...filter,
      limit: 500,
    });
    const csv = buildMonthlyReportCsv({
      month: payload.month,
      daysInMonth: payload.daysInMonth,
      rows: payload.rows,
    });
    return {
      fileName: `attendance-monthly-${payload.month}.csv`,
      contentType: 'text/csv; charset=utf-8',
      csv,
    };
  }
}
