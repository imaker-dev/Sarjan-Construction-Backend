import { Type, type Static } from '@sinclair/typebox';
import type { AttendanceBreak, AttendanceSession, BreakMode, OvertimeMode } from '@prisma/client';
import { BreakModeConflictError } from './errors.js';

// ---------------------------------------------------------------------------
// Pure Domain Helper Functions & Default Configuration
// ---------------------------------------------------------------------------

export const MAX_MUSTER_ROLL_DAYS = 31;

export const DEFAULT_ATTENDANCE_POLICY = {
  dayStartHour: 8,
  dayStartMinute: 0,
  shiftDurationMins: 480,
  halfDayThresholdMins: 240,
  fullDayThresholdMins: 480,
  breakMode: 'FIXED' as const,
  fixedBreakMins: 60,
  minWorkForBreakMins: 240,
  maxDynamicBreakMins: 90,
  overtimeMode: 'HOURLY' as const,
  minOvertimeMins: 30,
  otSlabMins: 30,
  pMultiplierSlabs: null,
  geofenceStrict: true,
  allowMobilePunch: true,
  allowKioskPunch: true,
  allowBiometric: true,
  requireTvtGate: false,
  tvtGateAction: 'FLAG' as const,
  status: 'ACTIVE' as const,
  version: 0,
};

/**
 * Calculates the construction business date ('YYYY-MM-DD') for a given UTC timestamp,
 * anchoring the 24-hour cycle to local site time (default 8:00 AM to 8:00 AM next day).
 */
export function getBusinessDate(
  date: Date,
  timezone = 'Asia/Kolkata',
  dayStartHour = 8,
  dayStartMinute = 0,
): string {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });

  const parts = formatter.formatToParts(date);
  const getPart = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';

  let year = parseInt(getPart('year'), 10);
  let month = parseInt(getPart('month'), 10);
  let day = parseInt(getPart('day'), 10);
  let hour = parseInt(getPart('hour'), 10);
  const minute = parseInt(getPart('minute'), 10);

  // Normalize 24:00 (some formatters output 24 for midnight)
  if (hour === 24) hour = 0;

  // If local time is before the cycle start (e.g. 04:30 AM before 08:00 AM),
  // it belongs to the previous calendar day's business day.
  const isBeforeStart = hour < dayStartHour || (hour === dayStartHour && minute < dayStartMinute);
  if (isBeforeStart) {
    const prev = new Date(Date.UTC(year, month - 1, day - 1));
    year = prev.getUTCFullYear();
    month = prev.getUTCMonth() + 1;
    day = prev.getUTCDate();
  }

  const mm = String(month).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  return `${year}-${mm}-${dd}`;
}

/**
 * Calculates scheduled shift start time (as UTC Date) for a business date
 * based on the policy's dayStartHour and dayStartMinute in local timezone.
 */
export function getScheduledShiftStart(
  businessDate: string,
  dayStartHour = 8,
  dayStartMinute = 0,
  timezone = 'Asia/Kolkata',
): Date {
  const parts = businessDate.split('-');
  const year = parseInt(parts[0] ?? '0', 10);
  const month = parseInt(parts[1] ?? '0', 10);
  const day = parseInt(parts[2] ?? '0', 10);
  if (isNaN(year) || isNaN(month) || isNaN(day) || year === 0) {
    return new Date();
  }

  const utcGuess = new Date(Date.UTC(year, month - 1, day, dayStartHour, dayStartMinute, 0));
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });

  const formattedParts = formatter.formatToParts(utcGuess);
  const get = (type: string) =>
    parseInt(formattedParts.find((p) => p.type === type)?.value ?? '0', 10);
  let locHour = get('hour');
  if (locHour === 24) locHour = 0;
  const locDate = new Date(
    Date.UTC(get('year'), get('month') - 1, get('day'), locHour, get('minute'), get('second')),
  );
  const targetLocal = new Date(Date.UTC(year, month - 1, day, dayStartHour, dayStartMinute, 0));
  const offsetMs = locDate.getTime() - targetLocal.getTime();
  return new Date(utcGuess.getTime() - offsetMs);
}

export interface ActiveSessionTiming {
  isDelayedClockIn: boolean;
  delayedClockInMinutes: number;
  delayedClockInTime: string | null;
  delayedClockInFormatted: string | null;
  scheduledClockInAt: string;
  clockOutTimeProper8Hours: string;
  expectedClockOutAt: string;
  targetWorkDurationMins: number;
  remainingMinutesFor8Hours: number;
}

export interface SessionActivityEvent {
  type: 'CHECK_IN' | 'CHECK_OUT' | 'BREAK_START' | 'BREAK_END';
  timestamp: string;
  sessionId: string;
  breakId?: string;
  status?: string;
  source?: string;
  siteId?: string | null;
  headOfficeId?: string | null;
  withinGeofence?: boolean | null;
  durationMins?: number | null;
  remarks?: string | null;
}

export interface DailyActivitySummary {
  businessDate: string;
  totalCheckInsToday: number;
  totalCheckOutsToday: number;
  currentlyCheckedIn: boolean;
  totalWorkMinutesToday: number;
  totalBreakMinutesToday: number;
  activityLog: SessionActivityEvent[];
  weeklyProgress?: WeeklyWorkHoursProgress;
}

export interface WeeklyWorkHoursProgress {
  weekStartDate: string;
  weekEndDate: string;
  targetWeeklyHours: number;
  completedWeeklyHours: number;
  remainingWeeklyHours: number;
  progressPercentage: number;
  isTargetCompleted: boolean;
  remainingWorkDaysInWeek: number;
  isLastWorkingDay: boolean;
  requiredHoursToCompleteTarget: number;
  status: 'ON_TRACK' | 'BEHIND' | 'COMPLETED' | 'DEFICIT_PENDING';
  priorDaysCompletedWeeklyHours?: number;
  todayCompletedHours?: number;
}

export interface DepartmentMusterSummary {
  departmentId: string;
  departmentCode: string;
  departmentName: string;
  category?: string | null;
  totalEmployees: number;
  presentCount: number;
  absentCount: number;
  totalPresentUnits: number;
  totalOvertimeHours: number;
}

export type ActiveSessionWithTiming = AttendanceSession & {
  breaks?: AttendanceBreak[];
} & Partial<ActiveSessionTiming> &
  Partial<DailyActivitySummary> & {
    weeklyProgress?: WeeklyWorkHoursProgress;
  };

export function resolveDateRangeForPeriod(
  period?: 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'CUSTOM',
  referenceDate?: string,
  from?: string,
  to?: string,
): { from: string; to: string } {
  const refDateStr = referenceDate ?? from ?? new Date().toISOString().slice(0, 10);
  const refDate = new Date(`${refDateStr}T00:00:00.000Z`);

  if (period === 'DAILY') {
    return { from: refDateStr, to: refDateStr };
  }

  if (period === 'WEEKLY') {
    const dayOfWeek = refDate.getUTCDay(); // 0=Sun, 1=Mon, ..., 6=Sat
    const diffToMonday = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
    const monday = new Date(refDate.getTime() + diffToMonday * 86400000);
    const saturday = new Date(monday.getTime() + 5 * 86400000);
    return {
      from: monday.toISOString().slice(0, 10),
      to: saturday.toISOString().slice(0, 10),
    };
  }

  if (period === 'MONTHLY') {
    const year = refDate.getUTCFullYear();
    const month = refDate.getUTCMonth();
    const firstDay = new Date(Date.UTC(year, month, 1));
    const lastDay = new Date(Date.UTC(year, month + 1, 0));
    return {
      from: firstDay.toISOString().slice(0, 10),
      to: lastDay.toISOString().slice(0, 10),
    };
  }

  return {
    from: from ?? refDateStr,
    to: to ?? refDateStr,
  };
}

export function calculateWeeklyWorkHoursProgress(params: {
  businessDate: string;
  weeklySessions: {
    netDurationMins?: number | null;
    grossDurationMins?: number | null;
    businessDate: string;
    status?: string;
    punchInAt?: Date | string | null;
    punchOutAt?: Date | string | null;
    breaks?: {
      startTime?: Date | string | null;
      endTime?: Date | string | null;
      startedAt?: Date | string | null;
      endedAt?: Date | string | null;
    }[];
  }[];
  targetWeeklyHours?: number;
}): WeeklyWorkHoursProgress {
  const targetWeeklyHours = params.targetWeeklyHours ?? 48.0;
  const { from: weekStartDate, to: weekEndDate } = resolveDateRangeForPeriod(
    'WEEKLY',
    params.businessDate,
  );

  let totalMins = 0;
  let priorDaysMins = 0;
  let todayMins = 0;
  const nowMs = Date.now();

  for (const s of params.weeklySessions) {
    if (s.businessDate >= weekStartDate && s.businessDate <= weekEndDate) {
      let sessionMins = s.netDurationMins ?? s.grossDurationMins ?? 0;
      if (s.status === 'IN_PROGRESS' && s.punchInAt) {
        const punchInMs = new Date(s.punchInAt).getTime();
        let breakMins = 0;
        if (Array.isArray(s.breaks)) {
          for (const b of s.breaks) {
            const bStartVal = b.startedAt ?? b.startTime;
            const bEndVal = b.endedAt ?? b.endTime;
            const bStart = bStartVal ? new Date(bStartVal).getTime() : NaN;
            const bEnd = bEndVal ? new Date(bEndVal).getTime() : nowMs;
            if (!isNaN(bStart) && !isNaN(bEnd)) {
              breakMins += Math.max(0, Math.floor((bEnd - bStart) / 60000));
            }
          }
        }
        const grossMins = Math.max(0, Math.floor((nowMs - punchInMs) / 60000));
        sessionMins = Math.max(0, grossMins - breakMins);
      } else if (!sessionMins && s.punchInAt && s.punchOutAt) {
        const punchInMs = new Date(s.punchInAt).getTime();
        const punchOutMs = new Date(s.punchOutAt).getTime();
        let breakMins = 0;
        if (Array.isArray(s.breaks)) {
          for (const b of s.breaks) {
            const bStartVal = b.startedAt ?? b.startTime;
            const bEndVal = b.endedAt ?? b.endTime;
            const bStart = bStartVal ? new Date(bStartVal).getTime() : NaN;
            const bEnd = bEndVal ? new Date(bEndVal).getTime() : punchOutMs;
            if (!isNaN(bStart) && !isNaN(bEnd)) {
              breakMins += Math.max(0, Math.floor((bEnd - bStart) / 60000));
            }
          }
        }
        const grossMins = Math.max(0, Math.floor((punchOutMs - punchInMs) / 60000));
        sessionMins = Math.max(0, grossMins - breakMins);
      }

      totalMins += sessionMins;
      if (s.businessDate < params.businessDate) {
        priorDaysMins += sessionMins;
      } else if (s.businessDate === params.businessDate) {
        todayMins += sessionMins;
      }
    }
  }

  const completedWeeklyHours = Number((totalMins / 60).toFixed(2));
  const priorDaysCompletedWeeklyHours = Number((priorDaysMins / 60).toFixed(2));
  const todayCompletedHours = Number((todayMins / 60).toFixed(2));
  const remainingWeeklyHours = Number(
    Math.max(0, targetWeeklyHours - completedWeeklyHours).toFixed(2),
  );
  const progressPercentage = Number(
    Math.min(100, (completedWeeklyHours / targetWeeklyHours) * 100).toFixed(1),
  );
  const isTargetCompleted = completedWeeklyHours >= targetWeeklyHours;

  const bDate = new Date(`${params.businessDate}T00:00:00.000Z`);
  const dayOfWeek = bDate.getUTCDay();
  const dayIndex = dayOfWeek === 0 ? 6 : dayOfWeek;
  const remainingWorkDaysInWeek = Math.max(1, 6 - dayIndex + 1);
  const isLastWorkingDay = dayIndex >= 6;

  const requiredHoursToCompleteTarget = isTargetCompleted
    ? 0
    : isLastWorkingDay
      ? remainingWeeklyHours
      : Number((remainingWeeklyHours / remainingWorkDaysInWeek).toFixed(2));

  let status: WeeklyWorkHoursProgress['status'] = 'ON_TRACK';
  if (isTargetCompleted) {
    status = 'COMPLETED';
  } else if (isLastWorkingDay) {
    status = 'DEFICIT_PENDING';
  } else {
    const expectedHoursSoFar = Math.min(targetWeeklyHours, dayIndex * 8.0);
    status = completedWeeklyHours >= expectedHoursSoFar * 0.85 ? 'ON_TRACK' : 'BEHIND';
  }

  return {
    weekStartDate,
    weekEndDate,
    targetWeeklyHours,
    completedWeeklyHours,
    remainingWeeklyHours,
    progressPercentage,
    isTargetCompleted,
    remainingWorkDaysInWeek,
    isLastWorkingDay,
    requiredHoursToCompleteTarget,
    status,
    priorDaysCompletedWeeklyHours,
    todayCompletedHours,
  };
}

export function buildDailyActivitySummary(
  businessDate: string,
  sessions: (AttendanceSession & { breaks?: AttendanceBreak[] })[],
): DailyActivitySummary {
  const events: SessionActivityEvent[] = [];
  let totalCheckIns = 0;
  let totalCheckOuts = 0;
  let totalWorkMins = 0;
  let totalBreakMins = 0;
  let currentlyCheckedIn = false;

  for (const s of sessions) {
    if (s.status === 'IN_PROGRESS') {
      currentlyCheckedIn = true;
    }
    // 1. Check in
    totalCheckIns++;
    events.push({
      type: 'CHECK_IN',
      timestamp: s.punchInAt.toISOString(),
      sessionId: s.id,
      status: s.status,
      source: s.source,
      siteId: s.siteId,
      headOfficeId: s.headOfficeId,
      withinGeofence: s.punchInWithinGeofence,
      remarks: s.punchInRemarks,
    });

    // 2. Breaks
    if (s.breaks && s.breaks.length > 0) {
      for (const b of s.breaks) {
        events.push({
          type: 'BREAK_START',
          timestamp: b.startedAt.toISOString(),
          sessionId: s.id,
          breakId: b.id,
          remarks: b.remarks,
        });

        if (b.endedAt) {
          const duration =
            b.durationMins > 0
              ? b.durationMins
              : Math.max(0, Math.round((b.endedAt.getTime() - b.startedAt.getTime()) / 60000));
          totalBreakMins += duration;
          events.push({
            type: 'BREAK_END',
            timestamp: b.endedAt.toISOString(),
            sessionId: s.id,
            breakId: b.id,
            durationMins: duration,
          });
        }
      }
    }

    // 3. Check out (if completed)
    if (s.punchOutAt) {
      totalCheckOuts++;
      totalWorkMins += s.netDurationMins;
      events.push({
        type: 'CHECK_OUT',
        timestamp: s.punchOutAt.toISOString(),
        sessionId: s.id,
        status: s.status,
        source: s.source,
        siteId: s.siteId,
        headOfficeId: s.headOfficeId,
        withinGeofence: s.punchOutWithinGeofence,
        durationMins: s.netDurationMins,
        remarks: s.punchOutRemarks,
      });
    }
  }

  events.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());

  return {
    businessDate,
    totalCheckInsToday: totalCheckIns,
    totalCheckOutsToday: totalCheckOuts,
    currentlyCheckedIn,
    totalWorkMinutesToday: totalWorkMins,
    totalBreakMinutesToday: totalBreakMins,
    activityLog: events,
  };
}

export function calculateActiveSessionTiming(params: {
  punchInAt: Date;
  businessDate: string;
  policy?: {
    dayStartHour?: number;
    dayStartMinute?: number;
    shiftDurationMins?: number;
    breakMode?: string;
    fixedBreakMins?: number;
  } | null;
  timezone?: string;
  breaks?: { startedAt: Date; endedAt?: Date | null; durationMins?: number | null }[];
  now?: Date;
}): ActiveSessionTiming {
  const { punchInAt, businessDate, policy, timezone = 'Asia/Kolkata' } = params;
  const now = params.now ?? new Date();

  const dayStartHour = policy?.dayStartHour ?? 8;
  const dayStartMinute = policy?.dayStartMinute ?? 0;
  const shiftDurationMins = policy?.shiftDurationMins ?? 480;

  const scheduledShiftStart = getScheduledShiftStart(
    businessDate,
    dayStartHour,
    dayStartMinute,
    timezone,
  );

  const diffMs = punchInAt.getTime() - scheduledShiftStart.getTime();
  const diffMins = Math.round(diffMs / 60000);

  const isDelayed = diffMins > 0;
  const delayedMinutes = isDelayed ? diffMins : 0;
  const delayHours = Math.floor(delayedMinutes / 60);
  const delayRemMins = delayedMinutes % 60;
  const delayedClockInTime = isDelayed
    ? `${String(delayHours).padStart(2, '0')}:${String(delayRemMins).padStart(2, '0')}`
    : null;
  const delayedClockInFormatted = isDelayed ? `${delayedMinutes} mins` : null;

  // Proper 8 working hours clock out time: punchInAt + 8 hours (480 mins)
  const proper8HoursMs = 8 * 60 * 60 * 1000;
  const clockOutTimeProper8Hours = new Date(punchInAt.getTime() + proper8HoursMs).toISOString();

  // Factor in breaks for net working time
  let totalBreakMins = 0;
  if (policy?.breakMode === 'FIXED') {
    totalBreakMins = policy.fixedBreakMins ?? 60;
  } else if (params.breaks && params.breaks.length > 0) {
    for (const b of params.breaks) {
      if (b.durationMins !== null && b.durationMins !== undefined) {
        totalBreakMins += b.durationMins;
      } else if (b.endedAt) {
        totalBreakMins += Math.round((b.endedAt.getTime() - b.startedAt.getTime()) / 60000);
      } else {
        totalBreakMins += Math.max(0, Math.round((now.getTime() - b.startedAt.getTime()) / 60000));
      }
    }
  }

  const expectedClockOutMs = (shiftDurationMins + totalBreakMins) * 60 * 1000;
  const expectedClockOutDate = new Date(punchInAt.getTime() + expectedClockOutMs);
  const expectedClockOutAt = expectedClockOutDate.toISOString();

  const remainingMinutes = Math.max(
    0,
    Math.round((expectedClockOutDate.getTime() - now.getTime()) / 60000),
  );

  return {
    isDelayedClockIn: isDelayed,
    delayedClockInMinutes: delayedMinutes,
    delayedClockInTime,
    delayedClockInFormatted,
    scheduledClockInAt: scheduledShiftStart.toISOString(),
    clockOutTimeProper8Hours,
    expectedClockOutAt,
    targetWorkDurationMins: shiftDurationMins,
    remainingMinutesFor8Hours: remainingMinutes,
  };
}

/**
 * Calculates the surface distance in metres between two coordinates using the Haversine formula.
 */
export function calculateHaversineDistanceMeters(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
  const R = 6371e3; // Earth radius in metres
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const phi1 = toRad(lat1);
  const phi2 = toRad(lat2);
  const deltaPhi = toRad(lat2 - lat1);
  const deltaLambda = toRad(lon2 - lon1);

  const a =
    Math.sin(deltaPhi / 2) * Math.sin(deltaPhi / 2) +
    Math.cos(phi1) * Math.cos(phi2) * Math.sin(deltaLambda / 2) * Math.sin(deltaLambda / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  return Math.round(R * c);
}

export interface PMultiplierSlab {
  minExtraMins: number;
  pUnit: number;
}

export interface AttendancePolicyLike {
  shiftDurationMins: number;
  halfDayThresholdMins: number;
  fullDayThresholdMins: number;
  breakMode: BreakMode;
  fixedBreakMins: number;
  minWorkForBreakMins: number;
  overtimeMode: OvertimeMode;
  minOvertimeMins: number;
  otSlabMins: number;
  pMultiplierSlabs?: unknown;
}

export interface WorkAndOvertimeResult {
  netDurationMins: number;
  breakDurationMins: number;
  presentUnits: number;
  overtimePUnits: number;
  totalPUnits: number;
  overtimeHours: number;
}

/**
 * Pure calculation of work units (Present P), Hazri multiplier, and Overtime hours.
 */
export function calculateWorkAndOvertime(params: {
  grossMinutes: number;
  breakMinutes?: number;
  policy: AttendancePolicyLike;
}): WorkAndOvertimeResult {
  const { grossMinutes, policy } = params;
  let breakMinutes = params.breakMinutes ?? 0;

  // Auto fixed-break deduction if applicable
  if (policy.breakMode === 'FIXED') {
    if (grossMinutes >= policy.minWorkForBreakMins) {
      breakMinutes = policy.fixedBreakMins;
    } else {
      breakMinutes = 0;
    }
  }

  const netDurationMins = Math.max(0, grossMinutes - breakMinutes);

  let presentUnits = 0.0;
  let overtimePUnits = 0.0;
  let overtimeHours = 0.0;

  if (netDurationMins < policy.halfDayThresholdMins) {
    // Under minimum threshold -> 0 Hazri
    presentUnits = 0.0;
  } else if (netDurationMins < policy.fullDayThresholdMins) {
    // Meets half-day threshold -> 0.5 Hazri
    presentUnits = 0.5;
  } else {
    // Meets full-day threshold -> 1.0 Hazri baseline
    presentUnits = 1.0;
    const extraMinutes = Math.max(0, netDurationMins - policy.shiftDurationMins);

    if (policy.overtimeMode === 'HOURLY') {
      if (extraMinutes >= policy.minOvertimeMins) {
        const slabMins = policy.otSlabMins > 0 ? policy.otSlabMins : 30;
        const slabs = Math.floor(extraMinutes / slabMins);
        overtimeHours = (slabs * slabMins) / 60;
      }
    } else {
      // Dynamic P Multiplier slabs
      const defaultSlabs: PMultiplierSlab[] = [
        { minExtraMins: 120, pUnit: 0.5 },
        { minExtraMins: 240, pUnit: 1.0 },
        { minExtraMins: 480, pUnit: 2.0 },
      ];

      let rawSlabs = defaultSlabs;
      if (Array.isArray(policy.pMultiplierSlabs) && policy.pMultiplierSlabs.length > 0) {
        rawSlabs = policy.pMultiplierSlabs as PMultiplierSlab[];
      }

      // Sort slabs descending by minExtraMins
      const sortedSlabs = [...rawSlabs].sort((a, b) => b.minExtraMins - a.minExtraMins);
      const maxSlab = sortedSlabs[0];

      // Find the highest slab met
      const matchedSlab = sortedSlabs.find((s) => extraMinutes >= s.minExtraMins);

      if (matchedSlab) {
        overtimePUnits = matchedSlab.pUnit;

        // If extra extends beyond the maximum slab (e.g. > 8 hours extra),
        // calculate any additional leftover time as regular hourly OT!
        if (maxSlab && extraMinutes > maxSlab.minExtraMins) {
          const overflowMins = extraMinutes - maxSlab.minExtraMins;
          const slabMins = policy.otSlabMins > 0 ? policy.otSlabMins : 30;
          if (overflowMins >= policy.minOvertimeMins) {
            const slabs = Math.floor(overflowMins / slabMins);
            overtimeHours = (slabs * slabMins) / 60;
          }
        }
      }
    }
  }

  const totalPUnits = Number((presentUnits + overtimePUnits).toFixed(1));

  return {
    netDurationMins,
    breakDurationMins: breakMinutes,
    presentUnits,
    overtimePUnits,
    totalPUnits,
    overtimeHours: Number(overtimeHours.toFixed(2)),
  };
}

// ---------------------------------------------------------------------------
// TypeBox Schemas for Request & Response
// ---------------------------------------------------------------------------

export const PolicyScopeSchema = Type.Union([
  Type.Literal('COMPANY'),
  Type.Literal('PROJECT'),
  Type.Literal('SITE'),
  Type.Literal('EMPLOYEE'),
]);

export const BreakModeSchema = Type.Union([Type.Literal('FIXED'), Type.Literal('DYNAMIC')]);
export const OvertimeModeSchema = Type.Union([
  Type.Literal('HOURLY'),
  Type.Literal('P_MULTIPLIER'),
]);
export const AttendanceSourceSchema = Type.Union([
  Type.Literal('MOBILE_SELF'),
  Type.Literal('SUPERVISOR_KIOSK'),
  Type.Literal('BIOMETRIC_DEVICE'),
  Type.Literal('MANUAL_CORRECTION'),
]);

export const CreatePolicyBody = Type.Object({
  name: Type.String({ minLength: 1, maxLength: 100 }),
  description: Type.Optional(Type.String({ maxLength: 500 })),
  scope: Type.Optional(PolicyScopeSchema),
  projectId: Type.Optional(Type.String({ format: 'uuid' })),
  siteId: Type.Optional(Type.String({ format: 'uuid' })),
  employeeId: Type.Optional(Type.String({ format: 'uuid' })),
  dayStartHour: Type.Optional(Type.Integer({ minimum: 0, maximum: 23 })),
  dayStartMinute: Type.Optional(Type.Integer({ minimum: 0, maximum: 59 })),
  shiftDurationMins: Type.Optional(Type.Integer({ minimum: 60, maximum: 1440 })),
  halfDayThresholdMins: Type.Optional(Type.Integer({ minimum: 60, maximum: 1440 })),
  fullDayThresholdMins: Type.Optional(Type.Integer({ minimum: 60, maximum: 1440 })),
  breakMode: Type.Optional(BreakModeSchema),
  fixedBreakMins: Type.Optional(Type.Integer({ minimum: 0, maximum: 240 })),
  minWorkForBreakMins: Type.Optional(Type.Integer({ minimum: 60, maximum: 720 })),
  maxDynamicBreakMins: Type.Optional(Type.Integer({ minimum: 0, maximum: 300 })),
  overtimeMode: Type.Optional(OvertimeModeSchema),
  minOvertimeMins: Type.Optional(Type.Integer({ minimum: 0, maximum: 120 })),
  otSlabMins: Type.Optional(Type.Integer({ minimum: 15, maximum: 120 })),
  pMultiplierSlabs: Type.Optional(
    Type.Array(
      Type.Object({
        minExtraMins: Type.Integer({ minimum: 15 }),
        pUnit: Type.Number({ minimum: 0.1, maximum: 10.0 }),
      }),
    ),
  ),
  geofenceStrict: Type.Optional(Type.Boolean()),
  allowMobilePunch: Type.Optional(Type.Boolean()),
  allowKioskPunch: Type.Optional(Type.Boolean()),
  allowBiometric: Type.Optional(Type.Boolean()),
  requireTvtGate: Type.Optional(Type.Boolean()),
  tvtGateAction: Type.Optional(Type.Union([Type.Literal('BLOCK'), Type.Literal('FLAG')])),
});

export const UpdatePolicyBody = Type.Partial(CreatePolicyBody);

export const PunchInBody = Type.Object({
  employeeId: Type.Optional(Type.String({ format: 'uuid' })), // Optional for self-punch
  // Exactly one location anchor: siteId (site staff) OR headOfficeId
  // (Head-Office-department employees); enforced in the service.
  siteId: Type.Optional(Type.String({ format: 'uuid' })),
  headOfficeId: Type.Optional(Type.String({ format: 'uuid' })),
  latitude: Type.Number({ minimum: -90, maximum: 90 }),
  longitude: Type.Number({ minimum: -180, maximum: 180 }),
  source: Type.Optional(AttendanceSourceSchema),
  remarks: Type.Optional(Type.String({ maxLength: 500 })),
});

export const PunchOutBody = Type.Object({
  employeeId: Type.Optional(Type.String({ format: 'uuid' })), // Optional for self-punch
  siteId: Type.Optional(Type.String({ format: 'uuid' })),
  sessionId: Type.Optional(Type.String({ format: 'uuid' })),
  latitude: Type.Number({ minimum: -90, maximum: 90 }),
  longitude: Type.Number({ minimum: -180, maximum: 180 }),
  source: Type.Optional(AttendanceSourceSchema),
  remarks: Type.Optional(Type.String({ maxLength: 500 })),
});

export const StartBreakBody = Type.Object({
  sessionId: Type.Optional(Type.String({ format: 'uuid' })),
  employeeId: Type.Optional(Type.String({ format: 'uuid' })),
  breakType: Type.Optional(Type.String({ maxLength: 50 })),
  remarks: Type.Optional(Type.String({ maxLength: 200 })),
});

export const EndBreakBody = Type.Object({
  breakId: Type.Optional(Type.String({ format: 'uuid' })),
  sessionId: Type.Optional(Type.String({ format: 'uuid' })),
  employeeId: Type.Optional(Type.String({ format: 'uuid' })),
  remarks: Type.Optional(Type.String({ maxLength: 200 })),
});

export const RegularizeSessionBody = Type.Object({
  punchInAt: Type.Optional(Type.String({ format: 'date-time' })),
  punchOutAt: Type.Optional(Type.String({ format: 'date-time' })),
  presentUnits: Type.Optional(Type.Number({ minimum: 0, maximum: 5 })),
  overtimePUnits: Type.Optional(Type.Number({ minimum: 0, maximum: 5 })),
  overtimeHours: Type.Optional(Type.Number({ minimum: 0, maximum: 24 })),
  remarks: Type.String({ minLength: 3, maxLength: 500 }),
});

export const ListSessionsQuery = Type.Object({
  siteId: Type.Optional(Type.String({ format: 'uuid' })),
  employeeId: Type.Optional(Type.String({ format: 'uuid' })),
  businessDate: Type.Optional(Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' })),
  status: Type.Optional(
    Type.Union([
      Type.Literal('IN_PROGRESS'),
      Type.Literal('COMPLETED'),
      Type.Literal('AUTO_CLOSED'),
      Type.Literal('REJECTED'),
    ]),
  ),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, default: 50 })),
  cursor: Type.Optional(Type.String()),
});

export const AttendancePeriodEnum = Type.Union([
  Type.Literal('DAILY'),
  Type.Literal('WEEKLY'),
  Type.Literal('MONTHLY'),
  Type.Literal('CUSTOM'),
]);

export const DailySummaryQuery = Type.Object({
  siteId: Type.Optional(Type.String({ format: 'uuid' })),
  headOfficeId: Type.Optional(Type.String({ format: 'uuid' })),
  departmentId: Type.Optional(Type.String({ format: 'uuid' })),
  period: Type.Optional(AttendancePeriodEnum),
  businessDate: Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' }),
});

export const KioskBatchPunchInBody = Type.Object({
  siteId: Type.String({ format: 'uuid' }),
  employeeIds: Type.Array(Type.String({ format: 'uuid' }), { minItems: 1, maxItems: 200 }),
  latitude: Type.Number({ minimum: -90, maximum: 90 }),
  longitude: Type.Number({ minimum: -180, maximum: 180 }),
  punchInAt: Type.Optional(Type.String({ format: 'date-time' })),
  remarks: Type.Optional(Type.String({ maxLength: 500 })),
});

export const KioskBatchPunchOutBody = Type.Object({
  siteId: Type.String({ format: 'uuid' }),
  employeeIds: Type.Array(Type.String({ format: 'uuid' }), { minItems: 1, maxItems: 200 }),
  latitude: Type.Number({ minimum: -90, maximum: 90 }),
  longitude: Type.Number({ minimum: -180, maximum: 180 }),
  punchOutAt: Type.Optional(Type.String({ format: 'date-time' })),
  remarks: Type.Optional(Type.String({ maxLength: 500 })),
});

export const KioskOfflineSyncSessionItem = Type.Object({
  clientSessionId: Type.String({ format: 'uuid' }),
  employeeId: Type.String({ format: 'uuid' }),
  punchInAt: Type.String({ format: 'date-time' }),
  punchInLat: Type.Optional(Type.Number({ minimum: -90, maximum: 90 })),
  punchInLng: Type.Optional(Type.Number({ minimum: -180, maximum: 180 })),
  punchOutAt: Type.Optional(Type.String({ format: 'date-time' })),
  punchOutLat: Type.Optional(Type.Number({ minimum: -90, maximum: 90 })),
  punchOutLng: Type.Optional(Type.Number({ minimum: -180, maximum: 180 })),
  remarks: Type.Optional(Type.String({ maxLength: 500 })),
});

export const KioskOfflineSyncBody = Type.Object({
  siteId: Type.String({ format: 'uuid' }),
  syncBatchId: Type.String({ format: 'uuid' }),
  sessions: Type.Array(KioskOfflineSyncSessionItem, { minItems: 1, maxItems: 500 }),
});

export const CreateTvtSessionBody = Type.Object({
  siteId: Type.String({ format: 'uuid' }),
  topic: Type.String({ minLength: 3, maxLength: 255 }),
  businessDate: Type.Optional(Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' })),
  conductedAt: Type.Optional(Type.String({ format: 'date-time' })),
  remarks: Type.Optional(Type.String({ maxLength: 500 })),
  attendeeEmployeeIds: Type.Optional(
    Type.Array(Type.String({ format: 'uuid' }), { maxItems: 500 }),
  ),
});

export const AddTvtAttendeesBody = Type.Object({
  employeeIds: Type.Array(Type.String({ format: 'uuid' }), { minItems: 1, maxItems: 500 }),
});

export const ListTvtSessionsQuery = Type.Object({
  siteId: Type.Optional(Type.String({ format: 'uuid' })),
  businessDate: Type.Optional(Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, default: 50 })),
  cursor: Type.Optional(Type.String()),
});

export const MusterRollRangeQuery = Type.Object({
  siteId: Type.Optional(Type.String({ format: 'uuid' })),
  headOfficeId: Type.Optional(Type.String({ format: 'uuid' })),
  departmentId: Type.Optional(Type.String({ format: 'uuid' })),
  period: Type.Optional(AttendancePeriodEnum),
  date: Type.Optional(Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' })),
  from: Type.Optional(Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' })),
  to: Type.Optional(Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' })),
  employeeId: Type.Optional(Type.String({ format: 'uuid' })),
  status: Type.Optional(
    Type.Union([
      Type.Literal('IN_PROGRESS'),
      Type.Literal('COMPLETED'),
      Type.Literal('AUTO_CLOSED'),
      Type.Literal('REJECTED'),
    ]),
  ),
});

export const SiteRegisterWorkerTypeEnum = Type.Union([
  Type.Literal('EMPLOYEE'),
  Type.Literal('LABOUR'),
]);

export const SiteRegisterQuery = Type.Object({
  siteId: Type.String({ format: 'uuid' }),
  month: Type.String({ pattern: '^\\d{4}-(?:0[1-9]|1[0-2])$' }),
  workerType: SiteRegisterWorkerTypeEnum,
  search: Type.Optional(Type.String({ maxLength: 120 })),
  excludeSelf: Type.Optional(Type.Boolean({ default: true })),
  cursor: Type.Optional(Type.String({ format: 'uuid' })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, default: 50 })),
});

export type SiteRegisterFilter = Static<typeof SiteRegisterQuery>;
export type SiteRegisterDayStatus = 'P' | 'A' | 'L' | 'H' | 'W' | null;

export interface SiteRegisterRow {
  employeeId: string;
  displayName: string;
  employeeCode: string;
  labourId: string | null;
  designation: string | null;
  days: Record<string, SiteRegisterDayStatus>;
  totals: {
    present: number;
    absent: number;
    leave: number;
    holiday: number;
    weekOff: number;
  };
}

export interface SiteRegisterResult {
  siteId: string;
  month: string;
  workerType: 'EMPLOYEE' | 'LABOUR';
  daysInMonth: number;
  timezone: string;
  items: SiteRegisterRow[];
  nextCursor: string | null;
}

export type CreatePolicyInput = Static<typeof CreatePolicyBody>;
export type UpdatePolicyInput = Static<typeof UpdatePolicyBody>;
export type PunchInInput = Static<typeof PunchInBody>;
export type PunchOutInput = Static<typeof PunchOutBody>;
export type StartBreakInput = Static<typeof StartBreakBody>;
export type EndBreakInput = Static<typeof EndBreakBody>;
export type RegularizeSessionInput = Static<typeof RegularizeSessionBody>;
export type ListSessionsFilter = Static<typeof ListSessionsQuery>;
export type DailySummaryFilter = Static<typeof DailySummaryQuery>;
export type KioskBatchPunchInInput = Static<typeof KioskBatchPunchInBody>;
export type KioskBatchPunchOutInput = Static<typeof KioskBatchPunchOutBody>;
export type KioskOfflineSyncInput = Static<typeof KioskOfflineSyncBody>;
export type CreateTvtSessionInput = Static<typeof CreateTvtSessionBody>;
export type AddTvtAttendeesInput = Static<typeof AddTvtAttendeesBody>;
export type ListTvtSessionsFilter = Static<typeof ListTvtSessionsQuery>;
export type MusterRollRangeFilter = Static<typeof MusterRollRangeQuery>;

// ---------------------------------------------------------------------------
// Daily Site Report (DSR) & End-of-Day Settlement Types & Schemas
// ---------------------------------------------------------------------------

export const DailyReportStatusEnum = Type.Union([
  Type.Literal('DRAFT'),
  Type.Literal('SUBMITTED'),
  Type.Literal('APPROVED'),
  Type.Literal('REJECTED'),
  Type.Literal('LOCKED'),
]);

export const WeatherConditionEnum = Type.Union([
  Type.Literal('CLEAR'),
  Type.Literal('OVERCAST'),
  Type.Literal('LIGHT_RAIN'),
  Type.Literal('HEAVY_RAIN'),
  Type.Literal('STORMY'),
  Type.Literal('EXTREME_HEAT'),
]);

export const LabourCategoryEnum = Type.Union([
  Type.Literal('CAT_A_STAFF'),
  Type.Literal('CAT_B_DIRECT_LABOUR'),
  Type.Literal('CAT_C_SUBCONTRACTOR'),
]);

export const ListDailyReportsQuery = Type.Object({
  projectId: Type.Optional(Type.String({ format: 'uuid' })),
  siteId: Type.Optional(Type.String({ format: 'uuid' })),
  fromDate: Type.Optional(Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' })),
  toDate: Type.Optional(Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' })),
  status: Type.Optional(DailyReportStatusEnum),
  q: Type.Optional(Type.String({ maxLength: 100 })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, default: 20 })),
  offset: Type.Optional(Type.Integer({ minimum: 0, default: 0 })),
  page: Type.Optional(Type.Integer({ minimum: 1 })),
});

export const CalculateDailyReportBody = Type.Object({
  siteId: Type.Optional(Type.String({ format: 'uuid' })),
  headOfficeId: Type.Optional(Type.String({ format: 'uuid' })),
  businessDate: Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' }),
});

export const UpdateDailyReportBody = Type.Object({
  weather: Type.Optional(WeatherConditionEnum),
  weatherStoppageHours: Type.Optional(Type.Number({ minimum: 0, maximum: 24 })),
  workProgressNotes: Type.Optional(Type.String({ maxLength: 5000 })),
  siteObstaclesRemarks: Type.Optional(Type.String({ maxLength: 5000 })),
  safetyIncidentReported: Type.Optional(Type.Boolean()),
  safetyNotes: Type.Optional(Type.String({ maxLength: 2000 })),
  version: Type.Integer({ minimum: 0 }),
});

export const UpdateLabourSummaryBody = Type.Object({
  headcount: Type.Optional(Type.Integer({ minimum: 0 })),
  presentUnits: Type.Optional(Type.Number({ minimum: 0 })),
  overtimeHours: Type.Optional(Type.Number({ minimum: 0 })),
  remarks: Type.Optional(Type.String({ maxLength: 255 })),
  reason: Type.String({ minLength: 3, maxLength: 255 }),
});

export const RejectDailyReportBody = Type.Object({
  reason: Type.String({ minLength: 3, maxLength: 1000 }),
});

export const LockDailyReportBody = Type.Object({
  reason: Type.Optional(Type.String({ maxLength: 500 })),
});

export const ReportExportFormatEnum = Type.Union([
  Type.Literal('pdf'),
  Type.Literal('xlsx'),
]);

export const ReportExportTargetEnum = Type.Union([
  Type.Literal('SITE'),
  Type.Literal('OFFICE'),
]);

export const TriggerReportExportBody = Type.Object({
  reportType: ReportExportTargetEnum,
  format: ReportExportFormatEnum,
  siteId: Type.Optional(Type.String({ format: 'uuid' })),
  headOfficeId: Type.Optional(Type.String({ format: 'uuid' })),
  departmentId: Type.Optional(Type.String({ format: 'uuid' })),
  reportId: Type.Optional(Type.String({ format: 'uuid' })),
  period: Type.Optional(AttendancePeriodEnum),
  date: Type.Optional(Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' })),
  from: Type.Optional(Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' })),
  to: Type.Optional(Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' })),
  recalculate: Type.Optional(Type.Boolean({ default: false })),
});

export const DailyReportExportQuery = Type.Object({
  format: ReportExportFormatEnum,
});

export const MusterRollExportQuery = Type.Intersect([
  MusterRollRangeQuery,
  Type.Object({ format: ReportExportFormatEnum }),
]);

export type ListDailyReportsFilter = Static<typeof ListDailyReportsQuery>;
export type CalculateDailyReportInput = Static<typeof CalculateDailyReportBody>;
export type UpdateDailyReportInput = Static<typeof UpdateDailyReportBody>;
export type UpdateLabourSummaryInput = Static<typeof UpdateLabourSummaryBody>;
export type RejectDailyReportInput = Static<typeof RejectDailyReportBody>;
export type LockDailyReportInput = Static<typeof LockDailyReportBody>;
// ---------------------------------------------------------------------------
// Intraday schedule snapshot — resolved at punch time
// ---------------------------------------------------------------------------

/** Intraday portion of a resolved WorkScheduleRevision (minutes since local
 *  midnight in `timezone`). */
export interface ResolvedIntraday {
  scheduledStartMins: number;
  scheduledEndMins: number;
  graceInMins: number;
  graceOutMins: number;
  breakWindowMode: 'FIXED_WINDOW' | 'DYNAMIC' | null;
  breakWindowStartMins: number | null;
  breakWindowEndMins: number | null;
  breakDurationMins: number | null;
  autoClockOutMode: 'DISABLED' | 'AT_SCHEDULED_END' | 'AFTER_GRACE' | null;
  autoClockOutGraceMins: number | null;
}

/** Calc-relevant AttendancePolicy + resolved intraday values, snapshotted on
 *  the session at punch time so later edits never reclassify history. */
export interface PolicySnapshot {
  shiftDurationMins: number;
  halfDayThresholdMins: number;
  fullDayThresholdMins: number;
  policyBreakMode: 'FIXED' | 'DYNAMIC';
  fixedBreakMins: number;
  minWorkForBreakMins: number;
  maxDynamicBreakMins: number;
  overtimeMode: 'HOURLY' | 'P_MULTIPLIER';
  minOvertimeMins: number;
  otSlabMins: number;
  pMultiplierSlabs?: unknown;
  dayStartHour: number;
  dayStartMinute: number;
  timezone: string;
  intraday: ResolvedIntraday | null;
  scheduleRevisionId: string | null;
}

/** Build the AttendancePolicyLike the calculator consumes. When the snapshot
 *  carries a FIXED_WINDOW break, the schedule's duration/window rules own the
 *  deduction; DYNAMIC keeps punch-recorded breaks; without intraday the
 *  snapshotted policy fields govern exactly as before. */
export function calcPolicyFromSnapshot(snap: PolicySnapshot): AttendancePolicyLike {
  const mode = snap.intraday?.breakWindowMode;
  return {
    shiftDurationMins: snap.shiftDurationMins,
    halfDayThresholdMins: snap.halfDayThresholdMins,
    fullDayThresholdMins: snap.fullDayThresholdMins,
    breakMode:
      mode === 'FIXED_WINDOW' ? 'FIXED' : mode === 'DYNAMIC' ? 'DYNAMIC' : snap.policyBreakMode,
    fixedBreakMins:
      mode === 'FIXED_WINDOW' ? (snap.intraday?.breakDurationMins ?? 0) : snap.fixedBreakMins,
    minWorkForBreakMins: snap.minWorkForBreakMins,
    overtimeMode: snap.overtimeMode,
    minOvertimeMins: snap.minOvertimeMins,
    otSlabMins: snap.otSlabMins,
    pMultiplierSlabs: snap.pMultiplierSlabs,
  };
}

/** Explicit break-ownership mapping. The schedule revision owns the
 *  fixed/dynamic declaration and its local-time window + duration whenever
 *  `breakWindowMode` is set; the policy's own breakMode must then AGREE —
 *  a disagreeing pair is contradictory and fails closed at snapshot time.
 *  When `breakWindowMode` is null the policy alone governs (legacy). */
export function assertBreakModeConsistent(
  policyBreakMode: 'FIXED' | 'DYNAMIC',
  intraday: ResolvedIntraday | null,
): void {
  if (intraday?.breakWindowMode == null) return;
  const expected = intraday.breakWindowMode === 'FIXED_WINDOW' ? 'FIXED' : 'DYNAMIC';
  if (policyBreakMode !== expected) {
    throw new BreakModeConflictError(policyBreakMode, intraday.breakWindowMode);
  }
}

/** Per-day cap on punch-recorded (dynamic) break minutes — the schedule's
 *  configured duration wins when present, else the policy's legacy cap. */
export function dynamicBreakCapMins(snap: PolicySnapshot): number {
  if (snap.intraday?.breakWindowMode === 'DYNAMIC' && snap.intraday.breakDurationMins != null) {
    return snap.intraday.breakDurationMins;
  }
  return snap.maxDynamicBreakMins;
}

/** Local 'YYYY-MM-DD' of an instant in an IANA timezone. */
export function localDateStr(instant: Date, timezone: string): string {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return fmt.format(instant);
}

/** Local minutes-since-midnight of an instant in a timezone. */
export function localMinutesOfDay(instant: Date, timezone: string): number {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = fmt.formatToParts(instant);
  const h = Number(parts.find((p) => p.type === 'hour')?.value ?? '0') % 24;
  const m = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  return h * 60 + m;
}

/**
 * Convert `minutes` past local midnight on `dateStr` ('YYYY-MM-DD') into a UTC
 * instant in `timezone`. Iterates the zone offset (≤3 passes) so DST offsets
 * resolve without a tz database dependency.
 */
export function localMinutesToInstant(dateStr: string, minutes: number, timezone: string): Date {
  const hh = String(Math.floor(minutes / 60)).padStart(2, '0');
  const mm = String(minutes % 60).padStart(2, '0');
  const targetUtc = Date.parse(`${dateStr}T${hh}:${mm}:00.000Z`);
  let guess = targetUtc;
  for (let i = 0; i < 3; i += 1) {
    const d = localDateStr(new Date(guess), timezone);
    const m = localMinutesOfDay(new Date(guess), timezone);
    const localAsUtc = Date.parse(`${d}T00:00:00.000Z`) + m * 60000;
    const delta = targetUtc - localAsUtc;
    if (delta === 0) break;
    guess += delta;
  }
  return new Date(guess);
}

export interface ShiftWindow {
  scheduledStartAt: Date;
  scheduledEndAt: Date;
}

/**
 * Resolve the shift window (UTC instants) covering an employee's punch at
 * `now`. `end < start` local minutes encodes an overnight shift. Rule:
 * - now >= today's start           → today's window
 * - now inside yesterday's tail    → yesterday's window (overnight overlap)
 * - otherwise (early-in)           → today's window
 */
export function resolveShiftWindow(
  now: Date,
  startMins: number,
  endMins: number,
  timezone: string,
): ShiftWindow {
  const span = (endMins - startMins + 1440) % 1440 || 1440;
  const todayStr = localDateStr(now, timezone);
  const todayStart = localMinutesToInstant(todayStr, startMins, timezone);
  if (now.getTime() >= todayStart.getTime()) {
    return {
      scheduledStartAt: todayStart,
      scheduledEndAt: new Date(todayStart.getTime() + span * 60000),
    };
  }
  const y = new Date(Date.parse(`${todayStr}T00:00:00.000Z`) - 86400000);
  const yesterdayStr = localDateStr(y, timezone);
  const yStart = localMinutesToInstant(yesterdayStr, startMins, timezone);
  const yEnd = new Date(yStart.getTime() + span * 60000);
  if (now.getTime() < yEnd.getTime() && endMins < startMins) {
    return { scheduledStartAt: yStart, scheduledEndAt: yEnd };
  }
  return {
    scheduledStartAt: todayStart,
    scheduledEndAt: new Date(todayStart.getTime() + span * 60000),
  };
}

export const AUTO_CLOSED_BY_SCHEDULED_END = 'SCHEDULED_END';
export const AUTO_CLOSED_BY_SETTLEMENT = 'EOD_SETTLEMENT';
export const AUTO_CLOSED_BY_SWEEP = 'STALE_SWEEP';

/** Late-in / early-out against the snapshotted scheduled instants + grace. */
export function isLateIn(punchInAt: Date, scheduledStartAt: Date, graceInMins: number): boolean {
  return punchInAt.getTime() > scheduledStartAt.getTime() + graceInMins * 60000;
}
export function isEarlyOut(punchOutAt: Date, scheduledEndAt: Date, graceOutMins: number): boolean {
  return punchOutAt.getTime() < scheduledEndAt.getTime() - graceOutMins * 60000;
}

/** Manual missed-session creation — server labels source MANUAL_CORRECTION;
 *  the client must not send `source`. */
export const ManualSessionBody = Type.Object(
  {
    employeeId: Type.String({ format: 'uuid' }),
    siteId: Type.Optional(Type.String({ format: 'uuid' })),
    headOfficeId: Type.Optional(Type.String({ format: 'uuid' })),
    punchInAt: Type.String({ format: 'date-time' }),
    punchOutAt: Type.Optional(Type.String({ format: 'date-time' })),
    remarks: Type.String({ minLength: 3, maxLength: 500 }),
    clientSessionId: Type.Optional(Type.String({ format: 'uuid' })),
  },
  { additionalProperties: false },
);
export type ManualSessionInput = Static<typeof ManualSessionBody>;
export type TriggerReportExportInput = Static<typeof TriggerReportExportBody>;
export type DailyReportExportFilter = Static<typeof DailyReportExportQuery>;
export type MusterRollExportFilter = Static<typeof MusterRollExportQuery>;
