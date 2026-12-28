import { randomUUID } from 'node:crypto';
import type {
  AttendanceBreak,
  AttendancePolicy,
  AttendancePolicyScope,
  AttendanceSession,
  DailySiteReport,
  DailySiteReportLabour,
  LabourCategory,
  Prisma,
} from '@prisma/client';
import type { ReadableScopes, ScopeTarget } from '../access-control/service.js';
import { AccessDeniedError } from '../access-control/errors.js';
import { SYSTEM_PRINCIPAL_ID } from '../setup/bootstrap.js';
import type { ActorContext, AuditRecord } from '../organization/types.js';
import { classifyWithOverrides, type ScheduleWeekSpec } from '../schedule/classify.js';
import {
  ActiveSessionExistsError,
  AttendanceEntityNotFoundError,
  AttendanceValidationError,
  BreakAlreadyActiveError,
  BreakOutsideWindowError,
  DailyReportAlreadyLockedError,
  DailyReportInvalidStateTransitionError,
  DailyReportNotFoundError,
  GeofenceBreachError,
  InvalidDateRangeError,
  NoActiveBreakError,
  NoActiveSessionError,
  PunchNotAllowedError,
  TvtSafetyBriefingRequiredError,
} from './errors.js';
import type {
  AttendanceRepos,
  AttendanceSessionWithDetails,
  AttendanceUnitOfWork,
} from './repository.js';
import {
  AUTO_CLOSED_BY_SCHEDULED_END,
  AUTO_CLOSED_BY_SETTLEMENT,
  buildDailyActivitySummary,
  calculateActiveSessionTiming,
  calculateHaversineDistanceMeters,
  calculateWeeklyWorkHoursProgress,
  calculateWorkAndOvertime,
  assertBreakModeConsistent,
  calcPolicyFromSnapshot,
  DEFAULT_ATTENDANCE_POLICY,
  dynamicBreakCapMins,
  getBusinessDate,
  isEarlyOut,
  isLateIn,
  localMinutesOfDay,
  MAX_MUSTER_ROLL_DAYS,
  resolveDateRangeForPeriod,
  resolveShiftWindow,
  type ManualSessionInput,
  type PolicySnapshot,
  type ResolvedIntraday,
  type ActiveSessionWithTiming,
  type DailyActivitySummary,
  type WeeklyWorkHoursProgress,
  type AddTvtAttendeesInput,
  type CalculateDailyReportInput,
  type CreatePolicyInput,
  type CreateTvtSessionInput,
  type DailySummaryFilter,
  type EndBreakInput,
  type KioskBatchPunchInInput,
  type KioskBatchPunchOutInput,
  type KioskOfflineSyncInput,
  type ListDailyReportsFilter,
  type ListSessionsFilter,
  type ListTvtSessionsFilter,
  type LockDailyReportInput,
  type MusterRollRangeFilter,
  type PunchInInput,
  type PunchOutInput,
  type RegularizeSessionInput,
  type RejectDailyReportInput,
  type SiteRegisterDayStatus,
  type SiteRegisterFilter,
  type SiteRegisterResult,
  type StartBreakInput,
  type TriggerReportExportInput,
  type UpdateDailyReportInput,
  type UpdateLabourSummaryInput,
  type UpdatePolicyInput,
} from './types.js';
import {
  exportMusterRollToStream,
  exportSiteReportToStream,
  type ExportStreamResult,
  type ReportExportFormat,
} from './report-exporter.js';

export const ATTENDANCE_RECORD = 'ATTENDANCE_RECORD';
export const ATTENDANCE_READ = 'ATTENDANCE_READ';
export const ATTENDANCE_MANAGE = 'ATTENDANCE_MANAGE';

interface Authorizer {
  assertPermission(principalId: string, permissionKey: string, target: ScopeTarget): Promise<void>;
  assertAnyScopePermission?(
    principalId: string,
    permissionKey: string,
    companyId: string,
  ): Promise<void>;
  resolveReadableScopes?(
    principalId: string,
    permissionKey: string,
    companyId: string,
  ): Promise<ReadableScopes | null>;
  assertApprovalHierarchy?(params: {
    companyId: string;
    actorPrincipalId: string;
    targetPrincipalId: string | null;
    permissionKey: string;
    sharedDepartment?: boolean;
  }): Promise<void>;
}

/** Structural view of a resolved work-schedule revision — the intraday fields
 *  a session snapshots at punch time. */
interface ResolvedRevisionLike {
  id: string;
  timezone: string;
  scheduledStartMins: number | null;
  scheduledEndMins: number | null;
  graceInMins: number | null;
  graceOutMins: number | null;
  breakWindowMode: 'FIXED_WINDOW' | 'DYNAMIC' | null;
  breakWindowStartMins: number | null;
  breakWindowEndMins: number | null;
  breakDurationMins: number | null;
  autoClockOutMode: 'DISABLED' | 'AT_SCHEDULED_END' | 'AFTER_GRACE' | null;
  autoClockOutGraceMins: number | null;
}

/** Authorization-free schedule resolution for internal callers. The schedule
 *  service enforces its own read scope for HTTP callers; punch flows enforce
 *  their own permission model before calling this. */
export interface ScheduleResolver {
  resolveForEmployee(
    companyId: string,
    employeeId: string,
    asOf?: Date,
  ): Promise<{ revision: ResolvedRevisionLike } | null>;
}

export interface AttendanceServiceDeps {
  scheduleResolver?: ScheduleResolver;
}

const SYSTEM_ACTOR: ActorContext = { actorId: 'SYSTEM', actorType: 'SYSTEM' };

const auditEntry = (
  actor: ActorContext,
  base: Omit<AuditRecord, 'eventKey' | 'actorId' | 'actorType' | 'correlationId'>,
): AuditRecord => ({
  eventKey: randomUUID(),
  actorId: actor.actorId,
  actorType: actor.actorType,
  ...(actor.correlationId !== undefined ? { correlationId: actor.correlationId } : {}),
  ...base,
});

const companyTarget = (companyId: string): ScopeTarget => ({
  companyId,
  scopeType: 'COMPANY',
  scopeId: companyId,
});

const siteTarget = (companyId: string, siteId: string): ScopeTarget => ({
  companyId,
  scopeType: 'SITE',
  scopeId: siteId,
});

const headOfficeTarget = (companyId: string, headOfficeId: string): ScopeTarget => ({
  companyId,
  scopeType: 'HEAD_OFFICE',
  scopeId: headOfficeId,
});

/** Authorization target for a session's location anchor (site or head office). */
const sessionLocationTarget = (
  companyId: string,
  session: { siteId?: string | null; headOfficeId?: string | null },
): ScopeTarget =>
  session.siteId != null
    ? siteTarget(companyId, session.siteId)
    : headOfficeTarget(companyId, session.headOfficeId ?? companyId);

export const createDefaultPolicyFallback = (companyId?: string): AttendancePolicy =>
  ({
    id: 'default-fallback',
    companyId: companyId ?? 'default-company',
    scope: 'COMPANY',
    projectId: null,
    siteId: null,
    employeeId: null,
    name: 'Default Construction Policy',
    description: 'Auto-fallback policy (8:00 AM to 8:00 AM cycle)',
    ...DEFAULT_ATTENDANCE_POLICY,
    createdAt: new Date(),
    updatedAt: new Date(),
  }) as unknown as AttendancePolicy;

export class AttendanceService {
  constructor(
    private readonly uow: AttendanceUnitOfWork,
    private readonly authorizer: Authorizer,
    private readonly deps?: AttendanceServiceDeps,
    /** Company self-approval policy — absent means self-regularization is
     *  always denied (fail-closed, identical to an all-off policy). */
    private readonly selfApproval?: import('../policy/self-approval-service.js').SelfApprovalPolicyService,
  ) {}

  // -------------------------------------------------------------------------
  // Policy Management
  // -------------------------------------------------------------------------

  async createPolicy(
    actor: ActorContext,
    companyId: string,
    input: CreatePolicyInput,
  ): Promise<AttendancePolicy> {
    await this.authorizer.assertPermission(
      actor.actorId,
      ATTENDANCE_MANAGE,
      companyTarget(companyId),
    );

    return this.uow.run(async (repos) => {
      const policy = await repos.policies.create(companyId, {
        name: input.name,
        description: input.description ?? null,
        scope: input.scope ?? 'COMPANY',
        ...(input.projectId ? { project: { connect: { id: input.projectId } } } : {}),
        ...(input.siteId ? { site: { connect: { id: input.siteId } } } : {}),
        ...(input.employeeId ? { employee: { connect: { id: input.employeeId } } } : {}),
        dayStartHour: input.dayStartHour ?? 8,
        dayStartMinute: input.dayStartMinute ?? 0,
        shiftDurationMins: input.shiftDurationMins ?? 480,
        halfDayThresholdMins: input.halfDayThresholdMins ?? 240,
        fullDayThresholdMins: input.fullDayThresholdMins ?? 480,
        breakMode: input.breakMode ?? 'FIXED',
        fixedBreakMins: input.fixedBreakMins ?? 60,
        minWorkForBreakMins: input.minWorkForBreakMins ?? 240,
        maxDynamicBreakMins: input.maxDynamicBreakMins ?? 90,
        overtimeMode: input.overtimeMode ?? 'HOURLY',
        minOvertimeMins: input.minOvertimeMins ?? 30,
        otSlabMins: input.otSlabMins ?? 30,
        ...(input.pMultiplierSlabs ? { pMultiplierSlabs: input.pMultiplierSlabs } : {}),
        geofenceStrict: input.geofenceStrict ?? true,
        allowMobilePunch: input.allowMobilePunch ?? true,
        allowKioskPunch: input.allowKioskPunch ?? true,
        allowBiometric: input.allowBiometric ?? true,
        requireTvtGate: input.requireTvtGate ?? false,
        tvtGateAction: input.tvtGateAction ?? 'FLAG',
      });

      await repos.audit.record(
        auditEntry(actor, {
          action: 'ATTENDANCE_POLICY_CREATED',
          entityType: 'ATTENDANCE_POLICY',
          entityId: policy.id,
          companyId,
          statusAfter: policy.status,
          metadata: { name: policy.name, scope: policy.scope },
        }),
      );

      return policy;
    });
  }

  async updatePolicy(
    actor: ActorContext,
    companyId: string,
    policyId: string,
    input: UpdatePolicyInput,
    expectedVersion?: number,
  ): Promise<AttendancePolicy> {
    await this.authorizer.assertPermission(
      actor.actorId,
      ATTENDANCE_MANAGE,
      companyTarget(companyId),
    );

    return this.uow.run(async (repos) => {
      const existing = await repos.policies.findById(companyId, policyId);
      if (!existing) throw new AttendanceEntityNotFoundError('AttendancePolicy', policyId);

      const updated = await repos.policies.update(
        companyId,
        policyId,
        {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.dayStartHour !== undefined ? { dayStartHour: input.dayStartHour } : {}),
          ...(input.dayStartMinute !== undefined ? { dayStartMinute: input.dayStartMinute } : {}),
          ...(input.shiftDurationMins !== undefined
            ? { shiftDurationMins: input.shiftDurationMins }
            : {}),
          ...(input.halfDayThresholdMins !== undefined
            ? { halfDayThresholdMins: input.halfDayThresholdMins }
            : {}),
          ...(input.fullDayThresholdMins !== undefined
            ? { fullDayThresholdMins: input.fullDayThresholdMins }
            : {}),
          ...(input.breakMode !== undefined ? { breakMode: input.breakMode } : {}),
          ...(input.fixedBreakMins !== undefined ? { fixedBreakMins: input.fixedBreakMins } : {}),
          ...(input.minWorkForBreakMins !== undefined
            ? { minWorkForBreakMins: input.minWorkForBreakMins }
            : {}),
          ...(input.maxDynamicBreakMins !== undefined
            ? { maxDynamicBreakMins: input.maxDynamicBreakMins }
            : {}),
          ...(input.overtimeMode !== undefined ? { overtimeMode: input.overtimeMode } : {}),
          ...(input.minOvertimeMins !== undefined
            ? { minOvertimeMins: input.minOvertimeMins }
            : {}),
          ...(input.otSlabMins !== undefined ? { otSlabMins: input.otSlabMins } : {}),
          ...(input.pMultiplierSlabs !== undefined
            ? { pMultiplierSlabs: input.pMultiplierSlabs }
            : {}),
          ...(input.geofenceStrict !== undefined ? { geofenceStrict: input.geofenceStrict } : {}),
          ...(input.allowMobilePunch !== undefined
            ? { allowMobilePunch: input.allowMobilePunch }
            : {}),
          ...(input.allowKioskPunch !== undefined
            ? { allowKioskPunch: input.allowKioskPunch }
            : {}),
          ...(input.allowBiometric !== undefined ? { allowBiometric: input.allowBiometric } : {}),
          ...(input.requireTvtGate !== undefined ? { requireTvtGate: input.requireTvtGate } : {}),
          ...(input.tvtGateAction !== undefined ? { tvtGateAction: input.tvtGateAction } : {}),
        },
        expectedVersion,
      );

      await repos.audit.record(
        auditEntry(actor, {
          action: 'ATTENDANCE_POLICY_UPDATED',
          entityType: 'ATTENDANCE_POLICY',
          entityId: policyId,
          companyId,
          statusBefore: existing.status,
          statusAfter: updated.status,
          metadata: { name: updated.name },
        }),
      );

      return updated;
    });
  }

  private async assertAnyScope(
    actorId: string,
    permissionKey: string,
    companyId: string,
  ): Promise<void> {
    if (typeof this.authorizer.assertAnyScopePermission === 'function') {
      await this.authorizer.assertAnyScopePermission(actorId, permissionKey, companyId);
    } else {
      await this.authorizer.assertPermission(actorId, permissionKey, companyTarget(companyId));
    }
  }

  /**
   * Supervisor or privileged-source punches/breaks require ATTENDANCE_MANAGE at
   * the exact location target. Self-service actions check ATTENDANCE_RECORD at
   * any active scope (location eligibility is enforced via department membership).
   */
  private async assertPunchOrBreakPermission(
    actorId: string,
    companyId: string,
    isPrivileged: boolean,
    target: ScopeTarget,
  ): Promise<void> {
    if (isPrivileged) {
      await this.authorizer.assertPermission(actorId, ATTENDANCE_MANAGE, target);
      return;
    }
    if (typeof this.authorizer.assertAnyScopePermission === 'function') {
      await this.authorizer.assertAnyScopePermission(actorId, ATTENDANCE_RECORD, companyId);
      return;
    }
    await this.authorizer.assertPermission(actorId, ATTENDANCE_RECORD, target);
  }

  async getPolicy(
    actor: ActorContext,
    companyId: string,
    policyId: string,
  ): Promise<AttendancePolicy> {
    await this.assertAnyScope(actor.actorId, ATTENDANCE_READ, companyId);
    return this.uow.run(async (repos) => {
      const p = await repos.policies.findById(companyId, policyId);
      if (!p) throw new AttendanceEntityNotFoundError('AttendancePolicy', policyId);
      return p;
    });
  }

  async listPolicies(
    actor: ActorContext,
    companyId: string,
    scope?: AttendancePolicyScope,
  ): Promise<AttendancePolicy[]> {
    await this.assertAnyScope(actor.actorId, ATTENDANCE_READ, companyId);
    return this.uow.run((repos) =>
      repos.policies.list(companyId, scope !== undefined ? { scope } : {}),
    );
  }

  async resolveEffectivePolicy(
    actor: ActorContext,
    companyId: string,
    criteria: { employeeId?: string; siteId?: string },
  ): Promise<AttendancePolicy> {
    if (criteria.siteId) {
      await this.authorizer.assertPermission(
        actor.actorId,
        ATTENDANCE_READ,
        siteTarget(companyId, criteria.siteId),
      );
    } else {
      await this.assertAnyScope(actor.actorId, ATTENDANCE_READ, companyId);
    }

    return this.uow.run(async (repos) => {
      let projectId: string | undefined;
      if (criteria.siteId) {
        const site = await repos.sites.findById(companyId, criteria.siteId);
        if (site) projectId = site.projectId;
      }

      const lookupCriteria: { employeeId?: string; siteId?: string; projectId?: string } = {};
      if (criteria.employeeId !== undefined) lookupCriteria.employeeId = criteria.employeeId;
      if (criteria.siteId !== undefined) lookupCriteria.siteId = criteria.siteId;
      if (projectId !== undefined) lookupCriteria.projectId = projectId;

      const policy = await repos.policies.findEffective(companyId, lookupCriteria);

      if (policy) return policy;

      // Safe default fallback
      return createDefaultPolicyFallback(companyId);
    });
  }

  // -------------------------------------------------------------------------
  // Punch In / Punch Out
  // -------------------------------------------------------------------------

  async punchIn(
    actor: ActorContext,
    companyId: string,
    input: PunchInInput,
  ): Promise<AttendanceSession> {
    return this.uow.run(async (repos) => {
      // 1. Resolve employee and supervisor context
      let employeeId = input.employeeId;
      let supervisorId: string | undefined;
      const callerEmp = await repos.employees.findByPrincipal(companyId, actor.actorId);
      if (!employeeId) {
        if (!callerEmp)
          throw new AttendanceEntityNotFoundError('Employee for caller', actor.actorId);
        employeeId = callerEmp.id;
      } else if (callerEmp && callerEmp.id !== employeeId) {
        supervisorId = callerEmp.id;
      } else if (!callerEmp) {
        supervisorId = actor.actorId;
      }

      // Exactly one location anchor: siteId (site staff) or headOfficeId
      // (Head-Office-department employees — they have no site).
      const punchTarget = (() => {
        if (input.siteId !== undefined && input.headOfficeId === undefined) {
          return siteTarget(companyId, input.siteId);
        }
        if (input.headOfficeId !== undefined && input.siteId === undefined) {
          return headOfficeTarget(companyId, input.headOfficeId);
        }
        throw new AttendanceValidationError('Provide exactly one of siteId or headOfficeId');
      })();

      // Assert permission: supervisor punch or privileged source requires ATTENDANCE_MANAGE
      const isPrivilegedSource = input.source !== undefined && input.source !== 'MOBILE_SELF';
      await this.assertPunchOrBreakPermission(
        actor.actorId,
        companyId,
        Boolean(supervisorId) || isPrivilegedSource,
        punchTarget,
      );

      const emp = await repos.employees.findById(companyId, employeeId);
      if (emp?.status !== 'ACTIVE') {
        throw new AttendanceEntityNotFoundError('Active Employee', employeeId);
      }

      // 2. Validate the location anchor. For head-office punches the employee
      // must hold an active membership in a department based at that office.
      const site =
        input.siteId !== undefined ? await repos.sites.findById(companyId, input.siteId) : null;
      if (input.siteId !== undefined && site === null) {
        throw new AttendanceEntityNotFoundError('Site', input.siteId);
      }
      // Site punches require an active membership in a department scoped to
      // THIS site or its parent project (e.g., Project Incharge / Director).
      if (site !== null) {
        const atSite = await repos.memberships.hasActiveAtSite(companyId, employeeId, site.id);
        const atProject =
          !atSite && repos.memberships.hasActiveAtProject !== undefined
            ? await repos.memberships.hasActiveAtProject(companyId, employeeId, site.projectId)
            : false;
        if (!atSite && !atProject) {
          throw new PunchNotAllowedError(
            'Employee has no active membership in a department scoped to this site',
          );
        }
      }
      const headOffice =
        input.headOfficeId !== undefined
          ? await repos.headOffices.findById(companyId, input.headOfficeId)
          : null;
      if (input.headOfficeId !== undefined) {
        if (headOffice?.status !== 'ACTIVE') {
          throw new AttendanceEntityNotFoundError('Active Head Office', input.headOfficeId);
        }
        const atOffice = await repos.memberships.hasActiveAtHeadOffice(
          companyId,
          employeeId,
          headOffice.id,
        );
        if (!atOffice) {
          throw new PunchNotAllowedError(
            'Employee has no active membership in a department based at this head office',
          );
        }
      }

      // 3. Check for existing active session
      const existingSession = await repos.sessions.findActive(companyId, employeeId);
      if (existingSession) {
        throw new ActiveSessionExistsError(existingSession.id);
      }

      // 4. Resolve Effective Policy
      const policy =
        (await repos.policies.findEffective(companyId, {
          employeeId,
          ...(site !== null ? { siteId: site.id, projectId: site.projectId } : {}),
        })) ?? createDefaultPolicyFallback(companyId);

      // If policy id was default-fallback, make sure we persist or connect a real company policy
      let policyIdToPersist = policy.id;
      if (policyIdToPersist === 'default-fallback') {
        const compPolicy = repos.policies.ensureDefaultPolicy
          ? await repos.policies.ensureDefaultPolicy(companyId)
          : await repos.policies.create(companyId, {
              name: 'Company Default Policy',
              scope: 'COMPANY',
            });
        policyIdToPersist = compPolicy.id;
      }

      const source = input.source ?? (supervisorId ? 'SUPERVISOR_KIOSK' : 'MOBILE_SELF');
      if (source === 'MOBILE_SELF' && !policy.allowMobilePunch) {
        throw new PunchNotAllowedError('Mobile self-punch disabled by policy');
      }
      if (source === 'SUPERVISOR_KIOSK' && !policy.allowKioskPunch) {
        throw new PunchNotAllowedError('Supervisor kiosk punch disabled by policy');
      }
      if (source === 'BIOMETRIC_DEVICE' && !policy.allowBiometric) {
        throw new PunchNotAllowedError('Biometric sync disabled by policy');
      }

      // 5. Geofence Verification (site or head-office anchor)
      let distanceM: number | null = null;
      let isWithinGeofence = true;
      const geoLat = site?.geoLatitude ?? headOffice?.geoLatitude ?? null;
      const geoLng = site?.geoLongitude ?? headOffice?.geoLongitude ?? null;
      const fenceRadiusM = site?.geoFenceRadiusM ?? headOffice?.geoFenceRadiusM ?? 100;
      if (geoLat !== null && geoLng !== null) {
        distanceM = calculateHaversineDistanceMeters(
          input.latitude,
          input.longitude,
          Number(geoLat),
          Number(geoLng),
        );
        if (distanceM > fenceRadiusM) {
          isWithinGeofence = false;
          if (policy.geofenceStrict) {
            throw new GeofenceBreachError(distanceM, fenceRadiusM);
          }
        }
      }

      // 6. Business Date Calculation (8 AM to 8 AM cycle)
      const now = new Date();
      const timezone =
        site !== null
          ? (site.timezone ?? site.project.timezone)
          : (headOffice?.timezone ?? 'Asia/Kolkata');
      const businessDate = getBusinessDate(
        now,
        timezone,
        policy.dayStartHour,
        policy.dayStartMinute,
      );

      // 7. Safety TVT Gate Check (sites only — head offices run no TVT)
      let isFlagged = !isWithinGeofence;
      let flagReason = !isWithinGeofence ? 'Geofence breach on punch in' : null;

      if (site !== null && policy.requireTvtGate) {
        const hasAttendedTvt = await repos.tvt.hasAttended(
          companyId,
          site.id,
          employeeId,
          businessDate,
        );
        if (!hasAttendedTvt) {
          if (policy.tvtGateAction === 'BLOCK') {
            throw new TvtSafetyBriefingRequiredError(employeeId, businessDate);
          } else {
            isFlagged = true;
            flagReason = flagReason
              ? `${flagReason}; Safety TVT briefing missed`
              : 'Safety TVT briefing missed';
          }
        }
      }

      // 7b. Resolve the governing work schedule and pin its intraday values
      // on the session — later schedule/policy edits never reclassify this
      // session's classification.
      const resolvedRevision = this.deps?.scheduleResolver
        ? ((await this.deps.scheduleResolver.resolveForEmployee(companyId, employeeId, now))
            ?.revision ?? null)
        : null;
      const intraday: ResolvedIntraday | null =
        resolvedRevision?.scheduledStartMins != null && resolvedRevision.scheduledEndMins != null
          ? {
              scheduledStartMins: resolvedRevision.scheduledStartMins,
              scheduledEndMins: resolvedRevision.scheduledEndMins,
              graceInMins: resolvedRevision.graceInMins ?? 0,
              graceOutMins: resolvedRevision.graceOutMins ?? 0,
              breakWindowMode: resolvedRevision.breakWindowMode,
              breakWindowStartMins: resolvedRevision.breakWindowStartMins,
              breakWindowEndMins: resolvedRevision.breakWindowEndMins,
              breakDurationMins: resolvedRevision.breakDurationMins,
              autoClockOutMode: resolvedRevision.autoClockOutMode,
              autoClockOutGraceMins: resolvedRevision.autoClockOutGraceMins,
            }
          : null;
      // Fail closed when the resolved schedule's break mode contradicts the
      // resolved policy's own breakMode — never silently pick a winner.
      assertBreakModeConsistent(policy.breakMode, intraday);
      const window =
        intraday !== null && resolvedRevision !== null
          ? resolveShiftWindow(
              now,
              intraday.scheduledStartMins,
              intraday.scheduledEndMins,
              resolvedRevision.timezone,
            )
          : null;
      const snapshot: PolicySnapshot = {
        shiftDurationMins: policy.shiftDurationMins,
        halfDayThresholdMins: policy.halfDayThresholdMins,
        fullDayThresholdMins: policy.fullDayThresholdMins,
        policyBreakMode: policy.breakMode,
        fixedBreakMins: policy.fixedBreakMins,
        minWorkForBreakMins: policy.minWorkForBreakMins,
        maxDynamicBreakMins: policy.maxDynamicBreakMins,
        overtimeMode: policy.overtimeMode,
        minOvertimeMins: policy.minOvertimeMins,
        otSlabMins: policy.otSlabMins,
        pMultiplierSlabs: policy.pMultiplierSlabs ?? undefined,
        dayStartHour: policy.dayStartHour,
        dayStartMinute: policy.dayStartMinute,
        timezone: resolvedRevision?.timezone ?? timezone,
        intraday,
        scheduleRevisionId: resolvedRevision?.id ?? null,
      };

      // Late-in flag against the resolved shift window + configured grace.
      if (
        window !== null &&
        intraday !== null &&
        isLateIn(now, window.scheduledStartAt, intraday.graceInMins)
      ) {
        isFlagged = true;
        flagReason = flagReason ? `${flagReason}; Late punch in` : 'Late punch in';
      }

      // 8. Create Session
      const session = await repos.sessions.create(companyId, {
        employee: { connect: { id: employeeId } },
        ...(site !== null ? { site: { connect: { id: site.id } } } : {}),
        ...(headOffice !== null ? { headOffice: { connect: { id: headOffice.id } } } : {}),
        policy: { connect: { id: policyIdToPersist } },
        businessDate,
        status: 'IN_PROGRESS',
        source,
        punchInAt: now,
        punchInLat: input.latitude,
        punchInLng: input.longitude,
        punchInDistanceM: distanceM,
        punchInWithinGeofence: isWithinGeofence,
        punchInRemarks: input.remarks ?? null,
        punchInSupervisorId: supervisorId ?? null,
        isFlagged,
        flagReason,
        policySnapshot: snapshot as unknown as Prisma.InputJsonValue,
        scheduledStartAt: window?.scheduledStartAt ?? null,
        scheduledEndAt: window?.scheduledEndAt ?? null,
        autoClockOutMode: intraday?.autoClockOutMode ?? null,
        autoClockOutGraceMins: intraday?.autoClockOutGraceMins ?? null,
        ...(resolvedRevision !== null
          ? {
              scheduleRevision: {
                connect: { id_companyId: { id: resolvedRevision.id, companyId } },
              },
            }
          : {}),
      });

      await repos.audit.record(
        auditEntry(actor, {
          action: 'ATTENDANCE_PUNCH_IN',
          entityType: 'ATTENDANCE_SESSION',
          entityId: session.id,
          companyId,
          statusAfter: session.status,
          metadata: {
            employeeId,
            siteId: site?.id ?? null,
            headOfficeId: headOffice?.id ?? null,
            businessDate,
            distanceM,
            isWithinGeofence,
          },
        }),
      );

      return session;
    });
  }

  async punchOut(
    actor: ActorContext,
    companyId: string,
    input: PunchOutInput,
  ): Promise<AttendanceSession> {
    return this.uow.run(async (repos) => {
      // 1. Resolve employee
      let employeeId = input.employeeId;
      const callerEmp = await repos.employees.findByPrincipal(companyId, actor.actorId);
      if (!employeeId) {
        if (!callerEmp)
          throw new AttendanceEntityNotFoundError('Employee for caller', actor.actorId);
        employeeId = callerEmp.id;
      }

      // 2. Find active session
      let session = input.sessionId
        ? await repos.sessions.findById(companyId, input.sessionId)
        : await repos.sessions.findActive(companyId, employeeId);

      // A punch-out arriving after a system auto-close must not overwrite the
      // system-generated close — it records an audited late-out correction.
      if (session === null && repos.sessions.findLatestAutoClosed !== undefined) {
        session = await repos.sessions.findLatestAutoClosed(
          companyId,
          employeeId,
          new Date(Date.now() - 24 * 3600 * 1000),
        );
      }
      if (session === null) {
        throw new NoActiveSessionError(employeeId);
      }
      const postAutoClose = session.status === 'AUTO_CLOSED' && session.autoClosedBy !== null;
      if (session.status !== 'IN_PROGRESS' && !postAutoClose) {
        throw new NoActiveSessionError(employeeId);
      }

      // Resolve supervisor & assert permissions
      let supervisorId: string | undefined;
      if (callerEmp && callerEmp.id !== session.employeeId) {
        supervisorId = callerEmp.id;
      } else if (!callerEmp) {
        supervisorId = actor.actorId;
      }

      const outTarget = sessionLocationTarget(companyId, session);
      await this.assertPunchOrBreakPermission(
        actor.actorId,
        companyId,
        Boolean(supervisorId),
        outTarget,
      );

      if (postAutoClose) {
        // Keep the system-generated close + punchOutAt; the real out instant
        // lands in audit metadata + remarks. Duration fields stay as computed
        // by the close — a supervisor uses regularize to change them.
        const lateReason = `PUNCH_OUT_AFTER_AUTO_CLOSE at ${new Date().toISOString()}`;
        const flagReason = session.flagReason ? `${session.flagReason}; ${lateReason}` : lateReason;
        const corrected = await repos.sessions.update(companyId, session.id, {
          isFlagged: true,
          flagReason,
          punchOutRemarks: session.punchOutRemarks
            ? `${session.punchOutRemarks} | ${lateReason}`
            : lateReason,
        });
        await repos.audit.record(
          auditEntry(actor, {
            action: 'ATTENDANCE_PUNCH_OUT_AFTER_AUTO_CLOSE',
            entityType: 'ATTENDANCE_SESSION',
            entityId: session.id,
            companyId,
            statusBefore: session.status,
            statusAfter: corrected.status,
            metadata: {
              employeeId: session.employeeId,
              autoClosedBy: session.autoClosedBy,
              systemPunchOutAt: session.punchOutAt?.toISOString() ?? null,
              actualPunchOutAt: new Date().toISOString(),
              remarks: input.remarks ?? null,
            },
          }),
        );
        return corrected;
      }

      const site =
        session.siteId != null ? await repos.sites.findById(companyId, session.siteId) : null;
      const headOffice =
        session.headOfficeId != null
          ? await repos.headOffices.findById(companyId, session.headOfficeId)
          : null;
      if (session.siteId != null && !site) {
        throw new AttendanceEntityNotFoundError('Site', session.siteId);
      }

      // 3. Close any active break
      const activeBreak = await repos.breaks.findActive(companyId, session.id);
      const now = new Date();
      if (activeBreak) {
        const breakMins = Math.max(
          1,
          Math.round((now.getTime() - activeBreak.startedAt.getTime()) / 60000),
        );
        await repos.breaks.update(companyId, activeBreak.id, {
          endedAt: now,
          durationMins: breakMins,
        });
      }

      // 4. Geofence Verification (site or head-office anchor)
      let distanceM: number | null = null;
      let isWithinGeofence = true;
      let isFlagged = session.isFlagged;
      let flagReason = session.flagReason;

      const outGeoLat = site?.geoLatitude ?? headOffice?.geoLatitude ?? null;
      const outGeoLng = site?.geoLongitude ?? headOffice?.geoLongitude ?? null;
      const outRadiusM = site?.geoFenceRadiusM ?? headOffice?.geoFenceRadiusM ?? 100;
      if (outGeoLat !== null && outGeoLng !== null) {
        distanceM = calculateHaversineDistanceMeters(
          input.latitude,
          input.longitude,
          Number(outGeoLat),
          Number(outGeoLng),
        );
        const radiusM = outRadiusM;
        if (distanceM > radiusM) {
          isWithinGeofence = false;
          isFlagged = true;
          const outReason = `Punch-out outside geofence (${distanceM}m vs ${radiusM}m)`;
          flagReason = flagReason ? `${flagReason}; ${outReason}` : outReason;
        }
      }

      // 5. Calculate Durations & Work/Overtime Units — when the session
      // carries a punch-time snapshot the pinned policy + schedule values
      // govern; legacy sessions without a snapshot read the live policy as
      // before.
      const snapshot = (session.policySnapshot as PolicySnapshot | null) ?? null;
      const policy = snapshot
        ? calcPolicyFromSnapshot(snapshot)
        : ((await repos.policies.findById(companyId, session.policyId)) ??
          createDefaultPolicyFallback(companyId));

      const grossDurationMins = Math.max(
        0,
        Math.round((now.getTime() - session.punchInAt.getTime()) / 60000),
      );

      // Dynamic breaks total — bounded by the snapshot's per-day cap (the
      // schedule's configured duration wins, then the legacy policy cap).
      let dynamicBreaksMins = 0;
      if (policy.breakMode === 'DYNAMIC') {
        const allBreaks = await repos.breaks.listForSession(companyId, session.id);
        const raw = allBreaks.reduce((acc, b) => acc + (b.durationMins || 0), 0);
        dynamicBreaksMins = snapshot ? Math.min(raw, dynamicBreakCapMins(snapshot)) : raw;
      }

      const calc = calculateWorkAndOvertime({
        grossMinutes: grossDurationMins,
        breakMinutes: dynamicBreaksMins,
        policy,
      });

      // Early-out flag against the pinned scheduled end + its grace.
      if (
        snapshot?.intraday != null &&
        session.scheduledEndAt != null &&
        isEarlyOut(now, session.scheduledEndAt, snapshot.intraday.graceOutMins)
      ) {
        isFlagged = true;
        flagReason = flagReason ? `${flagReason}; Early punch out` : 'Early punch out';
      }

      // 6. Complete Session
      const updated = await repos.sessions.update(companyId, session.id, {
        status: 'COMPLETED',
        punchOutAt: now,
        punchOutLat: input.latitude,
        punchOutLng: input.longitude,
        punchOutDistanceM: distanceM,
        punchOutWithinGeofence: isWithinGeofence,
        punchOutRemarks: input.remarks ?? null,
        punchOutSupervisorId: supervisorId ?? null,
        grossDurationMins,
        breakDurationMins: calc.breakDurationMins,
        netDurationMins: calc.netDurationMins,
        presentUnits: calc.presentUnits,
        overtimePUnits: calc.overtimePUnits,
        totalPUnits: calc.totalPUnits,
        overtimeHours: calc.overtimeHours,
        isFlagged,
        flagReason,
      });

      await repos.audit.record(
        auditEntry(actor, {
          action: 'ATTENDANCE_PUNCH_OUT',
          entityType: 'ATTENDANCE_SESSION',
          entityId: session.id,
          companyId,
          statusBefore: session.status,
          statusAfter: updated.status,
          metadata: {
            employeeId,
            siteId: site?.id ?? null,
            headOfficeId: headOffice?.id ?? null,
            grossDurationMins,
            netDurationMins: calc.netDurationMins,
            presentUnits: calc.presentUnits,
            overtimePUnits: calc.overtimePUnits,
            totalPUnits: calc.totalPUnits,
            overtimeHours: calc.overtimeHours,
          },
        }),
      );

      return updated;
    });
  }

  // -------------------------------------------------------------------------
  // Dynamic Break Management
  // -------------------------------------------------------------------------

  async startBreak(actor: ActorContext, companyId: string, input: StartBreakInput) {
    return this.uow.run(async (repos) => {
      let employeeId = input.employeeId;
      const callerEmp = await repos.employees.findByPrincipal(companyId, actor.actorId);
      if (!employeeId) {
        if (!callerEmp)
          throw new AttendanceEntityNotFoundError('Employee for caller', actor.actorId);
        employeeId = callerEmp.id;
      }

      const session = input.sessionId
        ? await repos.sessions.findById(companyId, input.sessionId)
        : await repos.sessions.findActive(companyId, employeeId);

      if (session?.status !== 'IN_PROGRESS') {
        throw new NoActiveSessionError(employeeId);
      }

      const isSupervisor = callerEmp?.id !== session.employeeId;
      await this.assertPunchOrBreakPermission(
        actor.actorId,
        companyId,
        isSupervisor,
        sessionLocationTarget(companyId, session),
      );

      // Pinned break window: DYNAMIC breaks may only start inside the
      // configured local window (FIXED_WINDOW auto-deducts, so punches are
      // recorded for audit without affecting the deduction).
      const snapshot = (session.policySnapshot as PolicySnapshot | null) ?? null;
      const breakWindow = snapshot?.intraday;
      if (
        snapshot !== null &&
        breakWindow?.breakWindowMode === 'DYNAMIC' &&
        breakWindow.breakWindowStartMins != null &&
        breakWindow.breakWindowEndMins != null
      ) {
        const localMin = localMinutesOfDay(new Date(), snapshot.timezone);
        const s = breakWindow.breakWindowStartMins;
        const e = breakWindow.breakWindowEndMins;
        const within = e > s ? localMin >= s && localMin < e : localMin >= s || localMin < e;
        if (!within) throw new BreakOutsideWindowError();
      }

      const activeBreak = await repos.breaks.findActive(companyId, session.id);
      if (activeBreak) {
        throw new BreakAlreadyActiveError(activeBreak.id);
      }

      const brk = await repos.breaks.create(companyId, {
        session: { connect: { id: session.id } },
        breakType: input.breakType ?? 'LUNCH',
        startedAt: new Date(),
        remarks: input.remarks ?? null,
      });

      await repos.audit.record(
        auditEntry(actor, {
          action: 'ATTENDANCE_BREAK_STARTED',
          entityType: 'ATTENDANCE_BREAK',
          entityId: brk.id,
          companyId,
          metadata: { sessionId: session.id, breakType: brk.breakType },
        }),
      );

      return brk;
    });
  }

  async endBreak(actor: ActorContext, companyId: string, input: EndBreakInput) {
    return this.uow.run(async (repos) => {
      let brk: AttendanceBreak | null = null;
      if (input.breakId) {
        brk = await repos.breaks.findById(companyId, input.breakId);
        if (brk?.endedAt !== null) {
          throw new NoActiveBreakError(input.breakId);
        }
      } else {
        let employeeId = input.employeeId;
        if (!employeeId && !input.sessionId) {
          const callerEmp = await repos.employees.findByPrincipal(companyId, actor.actorId);
          if (!callerEmp)
            throw new AttendanceEntityNotFoundError('Employee for caller', actor.actorId);
          employeeId = callerEmp.id;
        }

        let sessionId = input.sessionId;
        if (!sessionId && employeeId) {
          const session = await repos.sessions.findActive(companyId, employeeId);
          if (session) sessionId = session.id;
        }

        if (!sessionId) {
          throw new NoActiveBreakError('unknown');
        }

        brk = await repos.breaks.findActive(companyId, sessionId);
      }

      if (!brk) {
        throw new NoActiveBreakError(input.breakId ?? input.sessionId ?? 'unknown');
      }

      const session = await repos.sessions.findById(companyId, brk.sessionId);
      if (!session) {
        throw new AttendanceEntityNotFoundError('AttendanceSession', brk.sessionId);
      }

      const callerEmp = await repos.employees.findByPrincipal(companyId, actor.actorId);
      const isSupervisor = callerEmp?.id !== session.employeeId;
      await this.assertPunchOrBreakPermission(
        actor.actorId,
        companyId,
        isSupervisor,
        sessionLocationTarget(companyId, session),
      );

      const now = new Date();
      const durationMins = Math.max(
        1,
        Math.round((now.getTime() - brk.startedAt.getTime()) / 60000),
      );

      const updated = await repos.breaks.update(companyId, brk.id, {
        endedAt: now,
        durationMins,
        ...(input.remarks ? { remarks: input.remarks } : {}),
      });

      await repos.audit.record(
        auditEntry(actor, {
          action: 'ATTENDANCE_BREAK_ENDED',
          entityType: 'ATTENDANCE_BREAK',
          entityId: updated.id,
          companyId,
          metadata: { sessionId: brk.sessionId, durationMins },
        }),
      );

      return updated;
    });
  }

  // -------------------------------------------------------------------------
  // Regularization & Queries
  // -------------------------------------------------------------------------

  async regularizeSession(
    actor: ActorContext,
    companyId: string,
    sessionId: string,
    input: RegularizeSessionInput,
  ): Promise<AttendanceSession> {
    return this.uow.run(async (repos) => {
      const session = await repos.sessions.findById(companyId, sessionId);
      if (!session) throw new AttendanceEntityNotFoundError('AttendanceSession', sessionId);

      await this.authorizer.assertPermission(
        actor.actorId,
        ATTENDANCE_MANAGE,
        sessionLocationTarget(companyId, session),
      );

      // Separation of duties & tier/peer-approver hierarchy guard
      const [callerEmp, targetEmp] =
        (repos.employees as typeof repos.employees | undefined) !== undefined
          ? await Promise.all([
              repos.employees.findByPrincipal(companyId, actor.actorId),
              repos.employees.findById(companyId, session.employeeId),
            ])
          : [null, null];
      const isSelf =
        (targetEmp?.principalId !== undefined &&
          targetEmp.principalId !== null &&
          targetEmp.principalId === actor.actorId) ||
        (callerEmp !== null && callerEmp.id === session.employeeId);
      let attSelfGrant: import('../policy/self-approval-service.js').SelfApprovalGrant | null = null;
      if (isSelf) {
        const err = new AccessDeniedError('Employees cannot regularize their own attendance sessions');
        if (this.selfApproval === undefined) throw err;
        attSelfGrant = await this.selfApproval.enforceSelfApproval(
          null,
          actor,
          companyId,
          'ATTENDANCE_REGULARIZATION',
          { siteId: session.siteId ?? null, projectId: null },
          err,
        );
      }
      if (this.authorizer.assertApprovalHierarchy !== undefined) {
        const sharedDepartment =
          callerEmp !== null && repos.memberships.haveSharedActiveDepartment !== undefined
            ? await repos.memberships.haveSharedActiveDepartment(
                companyId,
                callerEmp.id,
                session.employeeId,
              )
            : false;
        await this.authorizer.assertApprovalHierarchy({
          companyId,
          actorPrincipalId: actor.actorId,
          targetPrincipalId: targetEmp?.principalId ?? null,
          permissionKey: ATTENDANCE_MANAGE,
          sharedDepartment,
        });
      }

      const effectivePunchInAt = input.punchInAt ? new Date(input.punchInAt) : session.punchInAt;
      const effectivePunchOutAt = input.punchOutAt
        ? new Date(input.punchOutAt)
        : session.punchOutAt;

      if (!effectivePunchOutAt) {
        throw new AttendanceValidationError(
          'Cannot regularize session to completed without punch out timestamp',
        );
      }

      if (effectivePunchOutAt.getTime() <= effectivePunchInAt.getTime()) {
        throw new AttendanceValidationError(
          'Punch out timestamp must be strictly after punch in timestamp',
        );
      }

      const grossDurationMins = Math.max(
        0,
        Math.round((effectivePunchOutAt.getTime() - effectivePunchInAt.getTime()) / 60000),
      );

      const policy =
        (await repos.policies.findById(companyId, session.policyId)) ??
        createDefaultPolicyFallback(companyId);

      let dynamicBreaksMins = 0;
      if (policy.breakMode === 'DYNAMIC') {
        const allBreaks = await repos.breaks.listForSession(companyId, session.id);
        dynamicBreaksMins = allBreaks.reduce((acc, b) => acc + (b.durationMins || 0), 0);
      }

      const calc = calculateWorkAndOvertime({
        grossMinutes: grossDurationMins,
        breakMinutes: dynamicBreaksMins,
        policy,
      });

      const presentUnits = input.presentUnits ?? calc.presentUnits;
      const overtimePUnits = input.overtimePUnits ?? calc.overtimePUnits;
      const totalPUnits = Number((presentUnits + overtimePUnits).toFixed(1));
      const overtimeHours = input.overtimeHours ?? calc.overtimeHours;

      const updated = await repos.sessions.update(companyId, sessionId, {
        punchInAt: effectivePunchInAt,
        punchOutAt: effectivePunchOutAt,
        grossDurationMins,
        breakDurationMins: calc.breakDurationMins,
        netDurationMins: calc.netDurationMins,
        presentUnits,
        overtimePUnits,
        totalPUnits,
        overtimeHours,
        status: 'COMPLETED',
        source: 'MANUAL_CORRECTION',
        approvedBy: actor.actorId,
        approvedAt: new Date(),
        punchOutRemarks: input.remarks,
      });

      await repos.audit.record(
        auditEntry(actor, {
          action: 'ATTENDANCE_REGULARIZED',
          entityType: 'ATTENDANCE_SESSION',
          entityId: sessionId,
          companyId,
          statusBefore: session.status,
          statusAfter: updated.status,
          metadata: {
            reason: input.remarks,
            presentUnits,
            overtimePUnits,
            totalPUnits,
            overtimeHours,
            grossDurationMins,
            netDurationMins: calc.netDurationMins,
            ...(attSelfGrant !== null && this.selfApproval !== undefined
              ? this.selfApproval.auditEnrichment(attSelfGrant, targetEmp?.principalId ?? null)
              : {}),
          },
        }),
      );

      // Auto-recalculate active DSR if one exists in DRAFT or SUBMITTED.
      // Head-office-anchored sessions have no site DSR — skip them.
      if (session.siteId !== null) {
        const existingReport = await repos.dailyReports.findBySiteAndDate(
          companyId,
          session.siteId,
          session.businessDate,
        );
        if (
          existingReport &&
          (existingReport.status === 'DRAFT' || existingReport.status === 'SUBMITTED')
        ) {
          await this.internalRecalculateReport(
            repos,
            companyId,
            session.siteId,
            session.businessDate,
            actor.actorId,
            `Session ${sessionId} regularized`,
          );
        }
      }

      return updated;
    });
  }

  async sweepStaleSessions(companyId?: string, maxShiftDurationHours = 24): Promise<number> {
    const cutoff = new Date(Date.now() - maxShiftDurationHours * 60 * 60 * 1000);
    return this.uow.run(async (repos) => {
      if (repos.sessions.autoCloseStaleSessions) {
        return repos.sessions.autoCloseStaleSessions(cutoff, companyId);
      }
      return 0;
    });
  }

  async getSession(
    actor: ActorContext,
    companyId: string,
    sessionId: string,
  ): Promise<AttendanceSessionWithDetails & Partial<DailyActivitySummary>> {
    return this.uow.run(async (repos) => {
      const s = await repos.sessions.findById(companyId, sessionId);
      if (!s) throw new AttendanceEntityNotFoundError('AttendanceSession', sessionId);
      const callerEmp =
        (repos.employees as typeof repos.employees | undefined) !== undefined
          ? await repos.employees.findByPrincipal(companyId, actor.actorId)
          : null;
      if (callerEmp?.id === s.employeeId) {
        await this.assertAnyScope(actor.actorId, ATTENDANCE_READ, companyId);
      } else {
        await this.authorizer.assertPermission(
          actor.actorId,
          ATTENDANCE_READ,
          sessionLocationTarget(companyId, s),
        );
      }

      const reposAny = repos as Partial<AttendanceRepos>;
      let dailySummary: DailyActivitySummary | undefined;
      if (s.businessDate && reposAny.sessions?.findByEmployeeAndDate) {
        const todaySessions = await reposAny.sessions.findByEmployeeAndDate(
          companyId,
          s.employeeId,
          s.businessDate,
        );
        dailySummary = buildDailyActivitySummary(s.businessDate, todaySessions);
      }

      return {
        ...s,
        ...(dailySummary ?? {}),
      };
    });
  }

  async getActiveSession(
    actor: ActorContext,
    companyId: string,
    employeeId?: string,
  ): Promise<ActiveSessionWithTiming | null> {
    return this.uow.run(async (repos) => {
      const callerEmp = await repos.employees.findByPrincipal(companyId, actor.actorId);
      const isTargetingOther = employeeId !== undefined && callerEmp?.id !== employeeId;

      const targetEmpId = employeeId ?? callerEmp?.id;
      if (!targetEmpId) return null;

      const session = await repos.sessions.findActive(companyId, targetEmpId);
      if (!session) return null;

      if (isTargetingOther) {
        await this.authorizer.assertPermission(
          actor.actorId,
          ATTENDANCE_READ,
          sessionLocationTarget(companyId, session),
        );
      }

      const maybeIncomplete = session as { punchInAt?: Date; businessDate?: string };
      if (!maybeIncomplete.punchInAt || !maybeIncomplete.businessDate) {
        return session;
      }

      const reposAny = repos as Partial<AttendanceRepos>;
      let policy = null;
      if (session.policyId && reposAny.policies?.findById) {
        policy = await repos.policies.findById(companyId, session.policyId);
      }

      let timezone = 'Asia/Kolkata';
      if (session.siteId && reposAny.sites?.findById) {
        const site = await repos.sites.findById(companyId, session.siteId);
        if (site) {
          timezone = site.timezone ?? site.project.timezone;
        }
      } else if (session.headOfficeId && reposAny.headOffices?.findById) {
        const ho = await repos.headOffices.findById(companyId, session.headOfficeId);
        if (ho?.timezone) {
          timezone = ho.timezone;
        }
      }

      const timing = calculateActiveSessionTiming({
        punchInAt: session.punchInAt,
        businessDate: session.businessDate,
        policy,
        timezone,
        breaks: session.breaks,
      });

      let dailySummary: DailyActivitySummary | undefined;
      if (reposAny.sessions?.findByEmployeeAndDate) {
        const todaySessions = await reposAny.sessions.findByEmployeeAndDate(
          companyId,
          targetEmpId,
          session.businessDate,
        );
        dailySummary = buildDailyActivitySummary(session.businessDate, todaySessions);
      } else {
        dailySummary = buildDailyActivitySummary(session.businessDate, [session]);
      }

      let weeklyProgress: WeeklyWorkHoursProgress | undefined;
      const { from: weekStart, to: weekEnd } = resolveDateRangeForPeriod(
        'WEEKLY',
        session.businessDate,
      );
      if (reposAny.sessions?.findSessionsForDateRange) {
        const weeklySessions = await reposAny.sessions.findSessionsForDateRange(
          companyId,
          targetEmpId,
          weekStart,
          weekEnd,
        );
        weeklyProgress = calculateWeeklyWorkHoursProgress({
          businessDate: session.businessDate,
          weeklySessions,
          targetWeeklyHours: 48.0,
        });
      } else if (reposAny.sessions?.findByEmployeeAndDate) {
        const todaySessions = await reposAny.sessions.findByEmployeeAndDate(
          companyId,
          targetEmpId,
          session.businessDate,
        );
        weeklyProgress = calculateWeeklyWorkHoursProgress({
          businessDate: session.businessDate,
          weeklySessions: todaySessions,
          targetWeeklyHours: 48.0,
        });
      }

      return {
        ...session,
        ...timing,
        ...dailySummary,
        ...(weeklyProgress ? { weeklyProgress } : {}),
      };
    });
  }

  async getDailySummaryForEmployee(
    actor: ActorContext,
    companyId: string,
    employeeId?: string,
    businessDate?: string,
  ): Promise<DailyActivitySummary | null> {
    return this.uow.run(async (repos) => {
      const callerEmp = await repos.employees.findByPrincipal(companyId, actor.actorId);
      const isTargetingOther = employeeId !== undefined && callerEmp?.id !== employeeId;
      const targetEmpId = employeeId ?? callerEmp?.id;
      if (!targetEmpId) return null;

      if (isTargetingOther) {
        await this.authorizer.assertPermission(
          actor.actorId,
          ATTENDANCE_READ,
          companyTarget(companyId),
        );
      }

      const reposAny = repos as Partial<AttendanceRepos>;
      if (!reposAny.sessions?.findByEmployeeAndDate) {
        return null;
      }

      const dateStr = businessDate ?? new Date().toISOString().slice(0, 10);
      const sessions = await reposAny.sessions.findByEmployeeAndDate(
        companyId,
        targetEmpId,
        dateStr,
      );
      const summary = buildDailyActivitySummary(dateStr, sessions);

      let weeklyProgress: WeeklyWorkHoursProgress | undefined;
      const { from: weekStart, to: weekEnd } = resolveDateRangeForPeriod('WEEKLY', dateStr);
      if (reposAny.sessions.findSessionsForDateRange) {
        const weeklySessions = await reposAny.sessions.findSessionsForDateRange(
          companyId,
          targetEmpId,
          weekStart,
          weekEnd,
        );
        weeklyProgress = calculateWeeklyWorkHoursProgress({
          businessDate: dateStr,
          weeklySessions,
          targetWeeklyHours: 48.0,
        });
      }

      return {
        ...summary,
        ...(weeklyProgress ? { weeklyProgress } : {}),
      };
    });
  }

  async listSessions(
    actor: ActorContext,
    companyId: string,
    filter: ListSessionsFilter,
  ): Promise<AttendanceSessionWithDetails[]> {
    return this.uow.run(async (repos) => {
      if (filter.siteId) {
        await this.authorizer.assertPermission(
          actor.actorId,
          ATTENDANCE_READ,
          siteTarget(companyId, filter.siteId),
        );
      } else if (filter.employeeId) {
        const callerEmp = await repos.employees.findByPrincipal(companyId, actor.actorId);
        if (callerEmp?.id === filter.employeeId) {
          await this.assertAnyScope(actor.actorId, ATTENDANCE_READ, companyId);
        } else {
          await this.authorizer.assertPermission(
            actor.actorId,
            ATTENDANCE_READ,
            companyTarget(companyId),
          );
        }
      } else {
        await this.authorizer.assertPermission(
          actor.actorId,
          ATTENDANCE_READ,
          companyTarget(companyId),
        );
      }
      return repos.sessions.list(companyId, filter);
    });
  }

  private async assertSummaryOrMusterScope(
    actorId: string,
    companyId: string,
    filter: {
      siteId?: string | undefined;
      headOfficeId?: string | undefined;
      departmentId?: string | undefined;
      employeeId?: string | undefined;
    },
  ): Promise<void> {
    if (filter.siteId !== undefined) {
      await this.authorizer.assertPermission(
        actorId,
        ATTENDANCE_READ,
        siteTarget(companyId, filter.siteId),
      );
      return;
    }
    if (filter.headOfficeId !== undefined) {
      await this.authorizer.assertPermission(
        actorId,
        ATTENDANCE_READ,
        headOfficeTarget(companyId, filter.headOfficeId),
      );
      return;
    }
    if (filter.departmentId !== undefined) {
      const target = await this.resolveScope(companyId, 'department', filter.departmentId);
      await this.authorizer.assertPermission(actorId, ATTENDANCE_READ, target);
      return;
    }
    if (filter.employeeId !== undefined) {
      const callerEmp = await this.uow.run((repos) =>
        (repos.employees as typeof repos.employees | undefined) !== undefined
          ? repos.employees.findByPrincipal(companyId, actorId)
          : Promise.resolve(null),
      );
      if (callerEmp?.id === filter.employeeId) {
        await this.assertAnyScope(actorId, ATTENDANCE_READ, companyId);
        return;
      }
      const target = await this.resolveScope(companyId, 'employee', filter.employeeId);
      await this.authorizer.assertPermission(actorId, ATTENDANCE_READ, target);
      return;
    }
    await this.authorizer.assertPermission(actorId, ATTENDANCE_READ, companyTarget(companyId));
  }

  async getDailySummary(actor: ActorContext, companyId: string, filter: DailySummaryFilter) {
    await this.assertSummaryOrMusterScope(actor.actorId, companyId, filter);
    return this.uow.run((repos) => repos.sessions.getDailySummary(companyId, filter));
  }

  // -------------------------------------------------------------------------
  // Kiosk Batch Operations & Offline Sync
  // -------------------------------------------------------------------------

  async kioskBatchPunchIn(actor: ActorContext, companyId: string, input: KioskBatchPunchInInput) {
    await this.authorizer.assertPermission(
      actor.actorId,
      ATTENDANCE_RECORD,
      siteTarget(companyId, input.siteId),
    );

    return this.uow.run(async (repos) => {
      const site = await repos.sites.findById(companyId, input.siteId);
      if (!site) throw new AttendanceEntityNotFoundError('Site', input.siteId);

      const punchInAt = input.punchInAt ? new Date(input.punchInAt) : new Date();
      const timezone = site.timezone ?? site.project.timezone;

      let distanceM: number | null = null;
      let isWithinGeofence = true;
      if (site.geoLatitude !== null && site.geoLongitude !== null) {
        distanceM = calculateHaversineDistanceMeters(
          input.latitude,
          input.longitude,
          Number(site.geoLatitude),
          Number(site.geoLongitude),
        );
        const radiusM = site.geoFenceRadiusM ?? 100;
        if (distanceM > radiusM) {
          isWithinGeofence = false;
        }
      }

      // 1. Pre-batch active employees
      const employees = repos.employees.findManyByIds
        ? await repos.employees.findManyByIds(companyId, input.employeeIds)
        : await Promise.all(
            input.employeeIds.map(async (id) => {
              const e = await repos.employees.findById(companyId, id);
              return e ? { id: e.id, displayName: e.displayName, status: e.status } : null;
            }),
          ).then((list) =>
            list.filter(
              (e): e is { id: string; displayName: string; status: string } => e !== null,
            ),
          );
      const employeeMap = new Map(employees.map((e) => [e.id, e]));

      // 2. Pre-batch active sessions
      const activeSessions = repos.sessions.findActiveMany
        ? await repos.sessions.findActiveMany(companyId, input.employeeIds)
        : await Promise.all(
            input.employeeIds.map(async (id) => {
              const s = await repos.sessions.findActive(companyId, id);
              return s
                ? {
                    ...s,
                    employeeId:
                      'employeeId' in s && typeof s.employeeId === 'string' && s.employeeId
                        ? s.employeeId
                        : id,
                  }
                : null;
            }),
          ).then((list) => list.filter((s): s is NonNullable<typeof s> => s !== null));
      const activeSessionEmployeeIds = new Set(activeSessions.map((s) => s.employeeId));

      // 3. Resolve site/project policy ONCE upfront
      const basePolicy =
        (await repos.policies.findEffective(companyId, {
          siteId: site.id,
          projectId: site.projectId,
        })) ?? createDefaultPolicyFallback(companyId);

      const employeePolicies = repos.policies.findEmployeePolicies
        ? await repos.policies.findEmployeePolicies(companyId, input.employeeIds)
        : [];
      const employeePolicyMap = new Map<string, AttendancePolicy>();
      for (const p of employeePolicies) {
        if (p.employeeId) {
          employeePolicyMap.set(p.employeeId, p);
        }
      }

      let fallbackPersistedPolicyId: string | null = null;
      if (basePolicy.id === 'default-fallback') {
        const compPolicy = repos.policies.ensureDefaultPolicy
          ? await repos.policies.ensureDefaultPolicy(companyId)
          : await repos.policies.create(companyId, {
              name: 'Company Default Policy',
              scope: 'COMPANY',
            });
        fallbackPersistedPolicyId = compPolicy.id;
      }

      // 4. Pre-batch TVT attendance if required
      const anyRequiresTvt =
        basePolicy.requireTvtGate || employeePolicies.some((p) => p.requireTvtGate);
      let attendedTvtSet = new Set<string>();
      if (anyRequiresTvt) {
        const businessDate = getBusinessDate(
          punchInAt,
          timezone,
          basePolicy.dayStartHour,
          basePolicy.dayStartMinute,
        );
        if (repos.tvt.findAttendeesForSiteAndDate) {
          const attendees = await repos.tvt.findAttendeesForSiteAndDate(
            companyId,
            site.id,
            businessDate,
            input.employeeIds,
          );
          attendedTvtSet = new Set(attendees);
        } else {
          await Promise.all(
            input.employeeIds.map(async (id) => {
              const has = await repos.tvt.hasAttended(companyId, site.id, id, businessDate);
              if (has) attendedTvtSet.add(id);
            }),
          );
        }
      }

      const results: {
        employeeId: string;
        sessionId?: string;
        success: boolean;
        error?: string;
        isFlagged?: boolean;
        flagReason?: string | null;
      }[] = [];

      let successCount = 0;
      let failureCount = 0;

      for (const employeeId of input.employeeIds) {
        const emp = employeeMap.get(employeeId);
        if (emp?.status !== 'ACTIVE') {
          results.push({ employeeId, success: false, error: 'EMPLOYEE_NOT_ACTIVE' });
          failureCount++;
          continue;
        }

        if (activeSessionEmployeeIds.has(employeeId)) {
          results.push({ employeeId, success: false, error: 'ACTIVE_SESSION_EXISTS' });
          failureCount++;
          continue;
        }

        const policy = employeePolicyMap.get(employeeId) ?? basePolicy;
        const policyIdToPersist =
          policy.id === 'default-fallback' ? (fallbackPersistedPolicyId ?? policy.id) : policy.id;

        if (!isWithinGeofence && policy.geofenceStrict) {
          results.push({ employeeId, success: false, error: 'GEOFENCE_BREACH' });
          failureCount++;
          continue;
        }

        const businessDate = getBusinessDate(
          punchInAt,
          timezone,
          policy.dayStartHour,
          policy.dayStartMinute,
        );

        let isFlagged = !isWithinGeofence;
        let flagReason = !isWithinGeofence ? 'Geofence breach on punch in' : null;

        if (policy.requireTvtGate) {
          const hasAttendedTvt = attendedTvtSet.has(employeeId);
          if (!hasAttendedTvt) {
            if (policy.tvtGateAction === 'BLOCK') {
              results.push({
                employeeId,
                success: false,
                error: 'TVT_SAFETY_BRIEFING_REQUIRED',
              });
              failureCount++;
              continue;
            } else {
              isFlagged = true;
              flagReason = flagReason
                ? `${flagReason}; Safety TVT briefing missed`
                : 'Safety TVT briefing missed';
            }
          }
        }

        try {
          const session = await repos.sessions.create(companyId, {
            employee: { connect: { id: employeeId } },
            site: { connect: { id: site.id } },
            policy: { connect: { id: policyIdToPersist } },
            businessDate,
            status: 'IN_PROGRESS',
            source: 'SUPERVISOR_KIOSK',
            punchInAt,
            punchInLat: input.latitude,
            punchInLng: input.longitude,
            punchInDistanceM: distanceM,
            punchInWithinGeofence: isWithinGeofence,
            punchInRemarks: input.remarks ?? null,
            punchInSupervisorId: actor.actorId,
            isFlagged,
            flagReason,
          });

          activeSessionEmployeeIds.add(employeeId);

          results.push({
            employeeId,
            sessionId: session.id,
            success: true,
            isFlagged,
            flagReason,
          });
          successCount++;
        } catch (err: unknown) {
          results.push({
            employeeId,
            success: false,
            error: err instanceof Error ? err.message : 'UNKNOWN_ERROR',
          });
          failureCount++;
        }
      }

      await repos.audit.record(
        auditEntry(actor, {
          action: 'ATTENDANCE_KIOSK_BATCH_PUNCH_IN',
          entityType: 'ATTENDANCE_SESSION',
          entityId: input.siteId,
          companyId,
          metadata: {
            siteId: input.siteId,
            totalSubmitted: input.employeeIds.length,
            successCount,
            failureCount,
          },
        }),
      );

      return {
        siteId: input.siteId,
        totalSubmitted: input.employeeIds.length,
        successCount,
        failureCount,
        results,
      };
    });
  }

  async kioskBatchPunchOut(actor: ActorContext, companyId: string, input: KioskBatchPunchOutInput) {
    await this.authorizer.assertPermission(
      actor.actorId,
      ATTENDANCE_RECORD,
      siteTarget(companyId, input.siteId),
    );

    return this.uow.run(async (repos) => {
      const site = await repos.sites.findById(companyId, input.siteId);
      if (!site) throw new AttendanceEntityNotFoundError('Site', input.siteId);

      const punchOutAt = input.punchOutAt ? new Date(input.punchOutAt) : new Date();

      let distanceM: number | null = null;
      let isWithinGeofence = true;
      if (site.geoLatitude !== null && site.geoLongitude !== null) {
        distanceM = calculateHaversineDistanceMeters(
          input.latitude,
          input.longitude,
          Number(site.geoLatitude),
          Number(site.geoLongitude),
        );
        const radiusM = site.geoFenceRadiusM ?? 100;
        if (distanceM > radiusM) {
          isWithinGeofence = false;
        }
      }

      // Pre-batch active sessions
      const activeSessions = repos.sessions.findActiveMany
        ? await repos.sessions.findActiveMany(companyId, input.employeeIds)
        : await Promise.all(
            input.employeeIds.map(async (id) => {
              const s = await repos.sessions.findActive(companyId, id);
              return s
                ? {
                    ...s,
                    employeeId:
                      'employeeId' in s && typeof s.employeeId === 'string' && s.employeeId
                        ? s.employeeId
                        : id,
                  }
                : null;
            }),
          ).then((list) => list.filter((s): s is NonNullable<typeof s> => s !== null));

      const sessionMap = new Map(activeSessions.map((s) => [s.employeeId, s]));

      const results: {
        employeeId: string;
        sessionId?: string;
        success: boolean;
        error?: string;
        netDurationMins?: number;
        presentUnits?: number;
        overtimePUnits?: number;
        totalPUnits?: number;
        overtimeHours?: number;
      }[] = [];

      let successCount = 0;
      let failureCount = 0;

      for (const employeeId of input.employeeIds) {
        const session = sessionMap.get(employeeId);
        if (!session) {
          results.push({ employeeId, success: false, error: 'NO_ACTIVE_SESSION' });
          failureCount++;
          continue;
        }

        if (session.siteId && session.siteId !== input.siteId) {
          results.push({ employeeId, success: false, error: 'SESSION_SITE_MISMATCH' });
          failureCount++;
          continue;
        }

        const sessionPolicy =
          'policy' in session && session.policy ? (session.policy as AttendancePolicy) : null;
        const policy: AttendancePolicy =
          sessionPolicy ??
          (await repos.policies.findById(companyId, session.policyId)) ??
          createDefaultPolicyFallback(companyId);

        const grossDurationMins = Math.max(
          0,
          Math.round((punchOutAt.getTime() - session.punchInAt.getTime()) / 60000),
        );

        let dynamicBreaksMins = 0;
        if (policy.breakMode === 'DYNAMIC') {
          const allBreaks = session.breaks;
          dynamicBreaksMins = allBreaks.reduce((acc, b) => acc + (b.durationMins || 0), 0);
        }

        const calc = calculateWorkAndOvertime({
          grossMinutes: grossDurationMins,
          breakMinutes: dynamicBreaksMins,
          policy,
        });

        let isFlagged = session.isFlagged;
        let flagReason = session.flagReason;
        if (!isWithinGeofence) {
          isFlagged = true;
          const radiusM = site.geoFenceRadiusM ?? 100;
          const outReason = `Punch-out outside geofence (${distanceM}m vs ${radiusM}m)`;
          flagReason = flagReason ? `${flagReason}; ${outReason}` : outReason;
        }

        try {
          await repos.sessions.update(companyId, session.id, {
            punchOutAt,
            punchOutLat: input.latitude,
            punchOutLng: input.longitude,
            punchOutDistanceM: distanceM,
            punchOutWithinGeofence: isWithinGeofence,
            punchOutRemarks: input.remarks ?? null,
            punchOutSupervisorId: actor.actorId,
            grossDurationMins,
            breakDurationMins: calc.breakDurationMins,
            netDurationMins: calc.netDurationMins,
            presentUnits: calc.presentUnits,
            overtimePUnits: calc.overtimePUnits,
            totalPUnits: calc.totalPUnits,
            overtimeHours: calc.overtimeHours,
            status: 'COMPLETED',
            isFlagged,
            flagReason,
          });

          results.push({
            employeeId,
            sessionId: session.id,
            success: true,
            netDurationMins: calc.netDurationMins,
            presentUnits: calc.presentUnits,
            overtimePUnits: calc.overtimePUnits,
            totalPUnits: calc.totalPUnits,
            overtimeHours: calc.overtimeHours,
          });
          successCount++;
        } catch (err: unknown) {
          results.push({
            employeeId,
            success: false,
            error: err instanceof Error ? err.message : 'UNKNOWN_ERROR',
          });
          failureCount++;
        }
      }

      await repos.audit.record(
        auditEntry(actor, {
          action: 'ATTENDANCE_KIOSK_BATCH_PUNCH_OUT',
          entityType: 'ATTENDANCE_SESSION',
          entityId: input.siteId,
          companyId,
          metadata: {
            siteId: input.siteId,
            totalSubmitted: input.employeeIds.length,
            successCount,
            failureCount,
          },
        }),
      );

      return {
        siteId: input.siteId,
        totalSubmitted: input.employeeIds.length,
        successCount,
        failureCount,
        results,
      };
    });
  }

  async kioskOfflineSync(actor: ActorContext, companyId: string, input: KioskOfflineSyncInput) {
    await this.authorizer.assertPermission(
      actor.actorId,
      ATTENDANCE_RECORD,
      siteTarget(companyId, input.siteId),
    );

    return this.uow.run(async (repos) => {
      const site = await repos.sites.findById(companyId, input.siteId);
      if (!site) throw new AttendanceEntityNotFoundError('Site', input.siteId);

      const timezone = site.timezone ?? site.project.timezone;

      // Pre-batch check existing client session IDs
      const clientSessionIds = input.sessions.map((s) => s.clientSessionId);
      const existingSessions = repos.sessions.findManyByClientSessionIds
        ? await repos.sessions.findManyByClientSessionIds(companyId, clientSessionIds)
        : await Promise.all(
            clientSessionIds.map((cid) => repos.sessions.findByClientSessionId(companyId, cid)),
          ).then((list) => list.filter((s): s is AttendanceSession => s !== null));
      const existingSessionMap = new Map<string, AttendanceSession>();
      for (const s of existingSessions) {
        if (s.clientSessionId) {
          existingSessionMap.set(s.clientSessionId, s);
        }
      }

      // Resolve base policy once
      const basePolicy =
        (await repos.policies.findEffective(companyId, {
          siteId: site.id,
          projectId: site.projectId,
        })) ?? createDefaultPolicyFallback(companyId);

      const distinctEmployeeIds = [...new Set(input.sessions.map((s) => s.employeeId))];
      const employeePolicies = repos.policies.findEmployeePolicies
        ? await repos.policies.findEmployeePolicies(companyId, distinctEmployeeIds)
        : [];
      const employeePolicyMap = new Map<string, AttendancePolicy>();
      for (const p of employeePolicies) {
        if (p.employeeId) {
          employeePolicyMap.set(p.employeeId, p);
        }
      }

      // Pre-batch employees to verify ACTIVE status
      const employees = repos.employees.findManyByIds
        ? await repos.employees.findManyByIds(companyId, distinctEmployeeIds)
        : await Promise.all(
            distinctEmployeeIds.map(async (id) => repos.employees.findById(companyId, id)),
          ).then((list) => list.filter((e): e is NonNullable<typeof e> => e !== null));
      const employeeMap = new Map(employees.map((e) => [e.id, e]));

      // Pre-batch active sessions to detect duplicate active sessions
      const activeSessions = repos.sessions.findActiveMany
        ? await repos.sessions.findActiveMany(companyId, distinctEmployeeIds)
        : await Promise.all(
            distinctEmployeeIds.map(async (id) => repos.sessions.findActive(companyId, id)),
          ).then((list) => list.filter((s): s is NonNullable<typeof s> => s !== null));
      const activeEmployeeSet = new Set<string>(activeSessions.map((s) => s.employeeId));

      // Pre-batch TVT attendance grouped by business date — each item can map
      // to a different date (its own punchInAt + per-employee dayStart).
      const tvtEmployeeIdsByDate = new Map<string, Set<string>>();
      for (const item of input.sessions) {
        const policy = employeePolicyMap.get(item.employeeId) ?? basePolicy;
        if (!policy.requireTvtGate) continue;
        const businessDate = getBusinessDate(
          new Date(item.punchInAt),
          timezone,
          policy.dayStartHour,
          policy.dayStartMinute,
        );
        const ids = tvtEmployeeIdsByDate.get(businessDate) ?? new Set<string>();
        ids.add(item.employeeId);
        tvtEmployeeIdsByDate.set(businessDate, ids);
      }
      const attendedTvtSet = new Set<string>();
      for (const [businessDate, employeeIds] of tvtEmployeeIdsByDate) {
        if (repos.tvt.findAttendeesForSiteAndDate) {
          const attendees = await repos.tvt.findAttendeesForSiteAndDate(
            companyId,
            site.id,
            businessDate,
            [...employeeIds],
          );
          for (const empId of attendees) attendedTvtSet.add(`${businessDate}|${empId}`);
        } else {
          await Promise.all(
            [...employeeIds].map(async (empId) => {
              const has = await repos.tvt.hasAttended(companyId, site.id, empId, businessDate);
              if (has) attendedTvtSet.add(`${businessDate}|${empId}`);
            }),
          );
        }
      }

      let fallbackPersistedPolicyId: string | null = null;
      if (basePolicy.id === 'default-fallback') {
        const compPolicy = repos.policies.ensureDefaultPolicy
          ? await repos.policies.ensureDefaultPolicy(companyId)
          : await repos.policies.create(companyId, {
              name: 'Company Default Policy',
              scope: 'COMPANY',
            });
        fallbackPersistedPolicyId = compPolicy.id;
      }

      const results: {
        clientSessionId: string;
        status: 'SYNCED' | 'ALREADY_SYNCED' | 'FAILED';
        sessionId?: string;
        error?: string;
      }[] = [];

      let syncedCount = 0;
      let alreadySyncedCount = 0;
      let failedCount = 0;

      for (const item of input.sessions) {
        const existing = existingSessionMap.get(item.clientSessionId);
        if (existing) {
          results.push({
            clientSessionId: item.clientSessionId,
            status: 'ALREADY_SYNCED',
            sessionId: existing.id,
          });
          alreadySyncedCount++;
          continue;
        }

        const emp = employeeMap.get(item.employeeId);
        if (emp?.status !== 'ACTIVE') {
          results.push({
            clientSessionId: item.clientSessionId,
            status: 'FAILED',
            error: 'EMPLOYEE_NOT_ACTIVE',
          });
          failedCount++;
          continue;
        }

        const isStartingNewSession = !item.punchOutAt;
        if (isStartingNewSession && activeEmployeeSet.has(item.employeeId)) {
          results.push({
            clientSessionId: item.clientSessionId,
            status: 'FAILED',
            error: 'ACTIVE_SESSION_EXISTS',
          });
          failedCount++;
          continue;
        }

        const punchInAt = new Date(item.punchInAt);
        const policy = employeePolicyMap.get(item.employeeId) ?? basePolicy;
        const policyIdToPersist =
          policy.id === 'default-fallback' ? (fallbackPersistedPolicyId ?? policy.id) : policy.id;

        const businessDate = getBusinessDate(
          punchInAt,
          timezone,
          policy.dayStartHour,
          policy.dayStartMinute,
        );

        let isFlagged = false;
        let flagReason: string | null = null;
        let punchInDistanceM: number | null = null;
        let punchInWithinGeofence = true;
        let punchOutDistanceM: number | null = null;
        let punchOutWithinGeofence = true;
        const radiusM = site.geoFenceRadiusM ?? 100;

        if (site.geoLatitude !== null && site.geoLongitude !== null) {
          if (item.punchInLat !== undefined && item.punchInLng !== undefined) {
            punchInDistanceM = calculateHaversineDistanceMeters(
              item.punchInLat,
              item.punchInLng,
              Number(site.geoLatitude),
              Number(site.geoLongitude),
            );
            if (punchInDistanceM > radiusM) {
              punchInWithinGeofence = false;
              isFlagged = true;
              flagReason = `Punch-in outside geofence (${punchInDistanceM}m vs ${radiusM}m)`;
            }
          }
          if (item.punchOutLat !== undefined && item.punchOutLng !== undefined) {
            punchOutDistanceM = calculateHaversineDistanceMeters(
              item.punchOutLat,
              item.punchOutLng,
              Number(site.geoLatitude),
              Number(site.geoLongitude),
            );
            if (punchOutDistanceM > radiusM) {
              punchOutWithinGeofence = false;
              isFlagged = true;
              const outReason = `Punch-out outside geofence (${punchOutDistanceM}m vs ${radiusM}m)`;
              flagReason = flagReason ? `${flagReason}; ${outReason}` : outReason;
            }
          }
        }

        if (policy.requireTvtGate) {
          const hasAttended = attendedTvtSet.has(`${businessDate}|${item.employeeId}`);
          if (!hasAttended) {
            if (policy.tvtGateAction === 'BLOCK') {
              results.push({
                clientSessionId: item.clientSessionId,
                status: 'FAILED',
                error: 'TVT_SAFETY_BRIEFING_REQUIRED',
              });
              failedCount++;
              continue;
            } else {
              isFlagged = true;
              flagReason = flagReason
                ? `${flagReason}; Safety TVT briefing missed`
                : 'Safety TVT briefing missed';
            }
          }
        }

        let grossDurationMins = 0;
        let breakDurationMins = 0;
        let netDurationMins = 0;
        let presentUnits = 0;
        let overtimePUnits = 0;
        let totalPUnits = 0;
        let overtimeHours = 0;
        let status: 'IN_PROGRESS' | 'COMPLETED' = 'IN_PROGRESS';
        let punchOutAt: Date | null = null;

        if (item.punchOutAt) {
          punchOutAt = new Date(item.punchOutAt);
          status = 'COMPLETED';
          grossDurationMins = Math.max(
            0,
            Math.round((punchOutAt.getTime() - punchInAt.getTime()) / 60000),
          );
          const calc = calculateWorkAndOvertime({
            grossMinutes: grossDurationMins,
            breakMinutes: 0,
            policy,
          });
          breakDurationMins = calc.breakDurationMins;
          netDurationMins = calc.netDurationMins;
          presentUnits = calc.presentUnits;
          overtimePUnits = calc.overtimePUnits;
          totalPUnits = calc.totalPUnits;
          overtimeHours = calc.overtimeHours;
        }

        try {
          const session = await repos.sessions.create(companyId, {
            employee: { connect: { id: item.employeeId } },
            site: { connect: { id: site.id } },
            policy: { connect: { id: policyIdToPersist } },
            businessDate,
            status,
            source: 'SUPERVISOR_KIOSK',
            punchInAt,
            ...(item.punchInLat !== undefined ? { punchInLat: item.punchInLat } : {}),
            ...(item.punchInLng !== undefined ? { punchInLng: item.punchInLng } : {}),
            punchInDistanceM,
            punchInWithinGeofence,
            punchInSupervisorId: actor.actorId,
            punchInRemarks: item.remarks ?? null,
            punchOutAt,
            ...(item.punchOutLat !== undefined ? { punchOutLat: item.punchOutLat } : {}),
            ...(item.punchOutLng !== undefined ? { punchOutLng: item.punchOutLng } : {}),
            punchOutDistanceM,
            punchOutWithinGeofence,
            punchOutSupervisorId: punchOutAt ? actor.actorId : null,
            grossDurationMins,
            breakDurationMins,
            netDurationMins,
            presentUnits,
            overtimePUnits,
            totalPUnits,
            overtimeHours,
            isFlagged,
            flagReason,
            clientSessionId: item.clientSessionId,
            syncBatchId: input.syncBatchId,
            isSyncedOffline: true,
          });

          if (status === 'IN_PROGRESS') {
            activeEmployeeSet.add(item.employeeId);
          }

          existingSessionMap.set(item.clientSessionId, session);

          results.push({
            clientSessionId: item.clientSessionId,
            status: 'SYNCED',
            sessionId: session.id,
          });
          syncedCount++;
        } catch (err: unknown) {
          if (err instanceof ActiveSessionExistsError) {
            results.push({
              clientSessionId: item.clientSessionId,
              status: 'FAILED',
              error: 'ACTIVE_SESSION_EXISTS',
            });
            failedCount++;
          } else {
            // Concurrent collision or duplicate
            results.push({
              clientSessionId: item.clientSessionId,
              status: 'ALREADY_SYNCED',
            });
            alreadySyncedCount++;
          }
        }
      }

      await repos.audit.record(
        auditEntry(actor, {
          action: 'ATTENDANCE_KIOSK_OFFLINE_SYNC',
          entityType: 'ATTENDANCE_SESSION',
          entityId: input.syncBatchId,
          companyId,
          metadata: {
            siteId: input.siteId,
            syncBatchId: input.syncBatchId,
            totalSubmitted: input.sessions.length,
            syncedCount,
            alreadySyncedCount,
            failedCount,
          },
        }),
      );

      return {
        syncBatchId: input.syncBatchId,
        siteId: input.siteId,
        totalSubmitted: input.sessions.length,
        syncedCount,
        alreadySyncedCount,
        failedCount,
        results,
      };
    });
  }

  // -------------------------------------------------------------------------
  // Safety Toolbox Talk (TVT) Gate Operations
  // -------------------------------------------------------------------------

  async createTvtSession(actor: ActorContext, companyId: string, input: CreateTvtSessionInput) {
    await this.authorizer.assertPermission(
      actor.actorId,
      ATTENDANCE_RECORD,
      siteTarget(companyId, input.siteId),
    );

    return this.uow.run(async (repos) => {
      const site = await repos.sites.findById(companyId, input.siteId);
      if (!site) throw new AttendanceEntityNotFoundError('Site', input.siteId);

      const conductedAt = input.conductedAt ? new Date(input.conductedAt) : new Date();
      const timezone = site.timezone ?? site.project.timezone;
      const businessDate = input.businessDate ?? getBusinessDate(conductedAt, timezone);

      const conductedByEmp = await repos.employees.findByPrincipal(companyId, actor.actorId);
      const conductedBy = conductedByEmp ? conductedByEmp.id : actor.actorId;

      const session = await repos.tvt.create(companyId, {
        siteId: input.siteId,
        businessDate,
        topic: input.topic,
        conductedAt,
        conductedBy,
        ...(input.remarks !== undefined ? { remarks: input.remarks } : {}),
        ...(input.attendeeEmployeeIds !== undefined
          ? { attendeeEmployeeIds: input.attendeeEmployeeIds }
          : {}),
      });

      await repos.audit.record(
        auditEntry(actor, {
          action: 'ATTENDANCE_SAFETY_TVT_CREATED',
          entityType: 'SAFETY_TVT_SESSION',
          entityId: session.id,
          companyId,
          metadata: {
            siteId: input.siteId,
            businessDate,
            topic: input.topic,
            attendeeCount: session.attendees.length,
          },
        }),
      );

      return session;
    });
  }

  async listTvtSessions(actor: ActorContext, companyId: string, filter: ListTvtSessionsFilter) {
    const target = filter.siteId ? siteTarget(companyId, filter.siteId) : companyTarget(companyId);
    await this.authorizer.assertPermission(actor.actorId, ATTENDANCE_READ, target);

    return this.uow.run((repos) => repos.tvt.list(companyId, filter));
  }

  async getTvtSession(actor: ActorContext, companyId: string, id: string) {
    return this.uow.run(async (repos) => {
      const session = await repos.tvt.findById(companyId, id);
      if (!session) throw new AttendanceEntityNotFoundError('SafetyTvtSession', id);
      await this.authorizer.assertPermission(
        actor.actorId,
        ATTENDANCE_READ,
        siteTarget(companyId, session.siteId),
      );
      return session;
    });
  }

  async addTvtAttendees(
    actor: ActorContext,
    companyId: string,
    sessionId: string,
    input: AddTvtAttendeesInput,
  ) {
    const existing = await this.uow.run((repos) => repos.tvt.findById(companyId, sessionId));
    if (!existing) throw new AttendanceEntityNotFoundError('SafetyTvtSession', sessionId);

    await this.authorizer.assertPermission(
      actor.actorId,
      ATTENDANCE_RECORD,
      siteTarget(companyId, existing.siteId),
    );

    return this.uow.run(async (repos) => {
      const addedCount = await repos.tvt.addAttendees(companyId, sessionId, input.employeeIds);

      await repos.audit.record(
        auditEntry(actor, {
          action: 'ATTENDANCE_SAFETY_TVT_ATTENDEES_ADDED',
          entityType: 'SAFETY_TVT_SESSION',
          entityId: sessionId,
          companyId,
          metadata: {
            sessionId,
            addedCount,
            submittedCount: input.employeeIds.length,
          },
        }),
      );

      return {
        sessionId,
        addedCount,
        totalAttendees: existing.attendees.length + addedCount,
      };
    });
  }

  // -------------------------------------------------------------------------
  // Muster Roll Range Settlement Export
  // -------------------------------------------------------------------------

  async getMusterRollRange(actor: ActorContext, companyId: string, filter: MusterRollRangeFilter) {
    await this.assertSummaryOrMusterScope(actor.actorId, companyId, filter);

    const { from: resolvedFrom, to: resolvedTo } = resolveDateRangeForPeriod(
      filter.period,
      filter.date,
      filter.from,
      filter.to,
    );

    const fromDate = new Date(`${resolvedFrom}T00:00:00.000Z`);
    const toDate = new Date(`${resolvedTo}T00:00:00.000Z`);

    if (isNaN(fromDate.getTime()) || isNaN(toDate.getTime())) {
      throw new InvalidDateRangeError('Invalid date format. Expected YYYY-MM-DD');
    }

    if (fromDate.getTime() > toDate.getTime()) {
      throw new InvalidDateRangeError("'from' date must be on or before 'to' date");
    }

    const diffDays =
      Math.round((toDate.getTime() - fromDate.getTime()) / (1000 * 60 * 60 * 24)) + 1;
    if (diffDays > MAX_MUSTER_ROLL_DAYS) {
      throw new InvalidDateRangeError(
        `Date range cannot exceed ${MAX_MUSTER_ROLL_DAYS} days (requested ${diffDays} days)`,
      );
    }

    return this.uow.run((repos) =>
      repos.sessions.getMusterRollRange(companyId, {
        ...filter,
        from: resolvedFrom,
        to: resolvedTo,
      }),
    );
  }

  // -------------------------------------------------------------------------
  // Monthly Site Attendance Register (P/A/L/H/W Matrix)
  // -------------------------------------------------------------------------

  async getSiteRegister(
    actor: ActorContext,
    companyId: string,
    filter: SiteRegisterFilter,
  ): Promise<SiteRegisterResult> {
    await this.authorizer.assertPermission(
      actor.actorId,
      ATTENDANCE_READ,
      siteTarget(companyId, filter.siteId),
    );

    const year = Number(filter.month.slice(0, 4));
    const monthNum = Number(filter.month.slice(5, 7));
    const daysInMonth = new Date(Date.UTC(year, monthNum, 0)).getUTCDate();
    const monthStartStr = `${filter.month}-01`;
    const monthEndStr = `${filter.month}-${String(daysInMonth).padStart(2, '0')}`;
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 100);

    return this.uow.run(async (repos) => {
      const site = await repos.sites.findById(companyId, filter.siteId);
      if (!site) throw new AttendanceEntityNotFoundError('Site', filter.siteId);
      const timezone = site.timezone ?? site.project.timezone;

      const todayStr = new Intl.DateTimeFormat('en-CA', {
        timeZone: timezone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date());

      let excludeEmployeeId: string | undefined;
      if (filter.excludeSelf !== false) {
        const callerEmp = await repos.employees.findByPrincipal(companyId, actor.actorId);
        excludeEmployeeId = callerEmp?.id;
      }

      const data = repos.siteRegister
        ? await repos.siteRegister.loadMonthData({
            companyId,
            siteId: filter.siteId,
            projectId: site.projectId,
            monthStartStr,
            monthEndStr,
            workerType: filter.workerType,
            ...(filter.search !== undefined ? { search: filter.search } : {}),
            ...(excludeEmployeeId !== undefined ? { excludeEmployeeId } : {}),
            ...(filter.cursor !== undefined ? { cursor: filter.cursor } : {}),
            limit,
          })
        : {
            workers: [],
            nextCursor: null,
            sessions: [],
            leaves: [],
            holidays: [],
            schedules: [],
          };

      const presentSet = new Set<string>();
      for (const s of data.sessions) {
        presentSet.add(`${s.employeeId}:${s.businessDate}`);
      }

      const leavesByEmp = new Map<string, { start: string; end: string }[]>();
      for (const l of data.leaves) {
        const arr = leavesByEmp.get(l.employeeId) ?? [];
        arr.push({
          start: l.startDate.toISOString().slice(0, 10),
          end: l.endDate.toISOString().slice(0, 10),
        });
        leavesByEmp.set(l.employeeId, arr);
      }

      const holidaysByCalendar = new Map<string, Set<string>>();
      const allCompanyHolidays = new Set<string>();
      for (const h of data.holidays) {
        const dStr = h.date.toISOString().slice(0, 10);
        allCompanyHolidays.add(dStr);
        let calSet = holidaysByCalendar.get(h.calendarId);
        if (!calSet) {
          calSet = new Set<string>();
          holidaysByCalendar.set(h.calendarId, calSet);
        }
        calSet.add(dStr);
      }

      const scopeRank = (scopeType: string): number => {
        switch (scopeType) {
          case 'EMPLOYEE':
            return 4;
          case 'SITE':
            return 3;
          case 'PROJECT':
            return 2;
          default:
            return 1;
        }
      };

      const sortedSchedules = [...data.schedules].sort(
        (a, b) => scopeRank(b.scopeType) - scopeRank(a.scopeType),
      );

      const overrideMapBySchedule = new Map<
        string,
        Map<string, 'WORKING' | 'OFF'>
      >();
      for (const sch of sortedSchedules) {
        const m = new Map<string, 'WORKING' | 'OFF'>();
        for (const ov of sch.overrides) {
          m.set(ov.date.toISOString().slice(0, 10), ov.disposition);
        }
        overrideMapBySchedule.set(sch.id, m);
      }

      const classifyScheduleDay = (employeeId: string, dateStr: string): 'H' | 'W' | null => {
        for (const sch of sortedSchedules) {
          if (sch.scopeType === 'EMPLOYEE' && sch.employeeId !== employeeId) continue;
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
          const calHolidays = rev.holidayCalendarId
            ? (holidaysByCalendar.get(rev.holidayCalendarId) ?? new Set<string>())
            : allCompanyHolidays;
          const ov = overrideMapBySchedule.get(sch.id)?.get(dateStr) ?? null;
          const classified = classifyWithOverrides(spec, dateStr, calHolidays, ov);
          if (classified.day === 'HOLIDAY') return 'H';
          if (classified.day === 'WEEKLY_OFF') return 'W';
          return null;
        }
        return allCompanyHolidays.has(dateStr) ? 'H' : null;
      };

      const items = data.workers.map((w) => {
        const days: Record<string, SiteRegisterDayStatus> = {};
        const totals = { present: 0, absent: 0, leave: 0, holiday: 0, weekOff: 0 };
        const joiningDateStr = w.joiningDate ? w.joiningDate.toISOString().slice(0, 10) : null;
        const empLeaves = leavesByEmp.get(w.employeeId) ?? [];

        for (let d = 1; d <= daysInMonth; d++) {
          const dd = String(d).padStart(2, '0');
          const dateStr = `${filter.month}-${dd}`;

          if (dateStr > todayStr || (joiningDateStr !== null && dateStr < joiningDateStr)) {
            days[dd] = null;
            continue;
          }
          if (presentSet.has(`${w.employeeId}:${dateStr}`)) {
            days[dd] = 'P';
            totals.present += 1;
            continue;
          }
          if (empLeaves.some((l) => l.start <= dateStr && dateStr <= l.end)) {
            days[dd] = 'L';
            totals.leave += 1;
            continue;
          }
          const nonWorking = classifyScheduleDay(w.employeeId, dateStr);
          if (nonWorking === 'H') {
            days[dd] = 'H';
            totals.holiday += 1;
          } else if (nonWorking === 'W') {
            days[dd] = 'W';
            totals.weekOff += 1;
          } else {
            days[dd] = 'A';
            totals.absent += 1;
          }
        }

        return {
          employeeId: w.employeeId,
          displayName: w.displayName,
          employeeCode: w.employeeCode,
          labourId: w.labourId,
          designation: w.designation,
          days,
          totals,
        };
      });

      return {
        siteId: filter.siteId,
        month: filter.month,
        workerType: filter.workerType,
        daysInMonth,
        timezone,
        items,
        nextCursor: data.nextCursor,
      };
    });
  }

  // -------------------------------------------------------------------------
  // Daily Site Report (DSR) & End-of-Day Settlement Engine
  // -------------------------------------------------------------------------

  private async internalRecalculateReport(
    repos: AttendanceRepos,
    companyId: string,
    siteId: string,
    businessDate: string,
    actorId?: string,
    reason?: string,
  ) {
    const site = await repos.sites.findById(companyId, siteId);
    if (!site) return null;

    const summary = await repos.sessions.getDailySummary(companyId, siteId, businessDate);
    const sessions = summary.sessions;

    let catAStaffCount = 0;
    let catAStaffUnits = 0;
    let catBDirectCount = 0;
    let catBDirectUnits = 0;
    let catCSubconCount = 0;
    let catCSubconUnits = 0;

    const labourMap = new Map<
      string,
      {
        category: LabourCategory;
        tradeCategory: string;
        headcount: number;
        presentUnits: number;
        overtimeHours: number;
      }
    >();

    for (const s of sessions) {
      const trade = (s.employee.tradeCategory ?? 'GENERAL').toUpperCase();
      let cat: LabourCategory = 'CAT_B_DIRECT_LABOUR';

      if (
        trade.includes('STAFF') ||
        trade.includes('ENGINEER') ||
        trade.includes('MANAGER') ||
        trade.includes('SUPERVISOR') ||
        trade.includes('OFFICE') ||
        trade.includes('HSE') ||
        trade.includes('QS') ||
        trade.includes('STORE') ||
        trade.includes('ACCOUNTS')
      ) {
        cat = 'CAT_A_STAFF';
        catAStaffCount += 1;
        catAStaffUnits += Number(s.presentUnits);
      } else if (
        trade.includes('SUBCON') ||
        trade.includes('GANG') ||
        trade.includes('CONTRACTOR')
      ) {
        cat = 'CAT_C_SUBCONTRACTOR';
        catCSubconCount += 1;
        catCSubconUnits += Number(s.presentUnits);
      } else {
        cat = 'CAT_B_DIRECT_LABOUR';
        catBDirectCount += 1;
        catBDirectUnits += Number(s.presentUnits);
      }

      const key = `${cat}:${trade}`;
      const entry = labourMap.get(key) ?? {
        category: cat,
        tradeCategory: trade,
        headcount: 0,
        presentUnits: 0,
        overtimeHours: 0,
      };
      entry.headcount += 1;
      entry.presentUnits += Number(s.presentUnits);
      entry.overtimeHours += Number(s.overtimeHours);
      labourMap.set(key, entry);
    }

    const labourSummaries = Array.from(labourMap.values());

    const totalWorkersHeadcount = sessions.length;
    const totalPresentUnits = summary.totalPresentUnits;
    const totalOvertimeHours = summary.totalOvertimeHours;
    const totalOvertimePUnits = summary.totalOvertimePUnits;
    const totalFlaggedSessions = sessions.filter((s) => s.isFlagged).length;

    const report = await repos.dailyReports.upsert(companyId, {
      siteId,
      projectId: site.projectId,
      businessDate,
      totalWorkersHeadcount,
      totalPresentUnits,
      totalOvertimeHours,
      totalOvertimePUnits,
      totalFlaggedSessions,
      catAStaffCount,
      catAStaffUnits,
      catBDirectCount,
      catBDirectUnits,
      catCSubconCount,
      catCSubconUnits,
      labourSummaries,
    });

    if (actorId && reason) {
      await repos.dailyReports.addAuditLog(companyId, report.id, {
        actorId,
        action: 'AUTO_CALCULATED',
        reason,
      });
    }

    return report;
  }

  async calculateDailyReport(
    actor: ActorContext,
    companyId: string,
    input: CalculateDailyReportInput,
  ): Promise<
    | (DailySiteReport & { labourSummaries: DailySiteReportLabour[] })
    | {
        headOfficeId: string;
        headOfficeName: string;
        businessDate: string;
        autoClosedCount: number;
        totalSessions: number;
        message: string;
      }
  > {
    if (input.siteId) {
      await this.authorizer.assertPermission(
        actor.actorId,
        ATTENDANCE_MANAGE,
        siteTarget(companyId, input.siteId),
      );
    } else if (input.headOfficeId) {
      await this.authorizer.assertPermission(
        actor.actorId,
        ATTENDANCE_MANAGE,
        headOfficeTarget(companyId, input.headOfficeId),
      );
    } else {
      await this.authorizer.assertPermission(
        actor.actorId,
        ATTENDANCE_MANAGE,
        companyTarget(companyId),
      );
    }

    return this.uow.run(async (repos) => {
      // 1. Office / Head Office settlement
      if (input.headOfficeId) {
        const headOffice = await repos.headOffices.findById(companyId, input.headOfficeId);
        if (!headOffice) {
          throw new AttendanceEntityNotFoundError('HeadOffice', input.headOfficeId);
        }

        const summary = await repos.sessions.getDailySummary(companyId, {
          headOfficeId: input.headOfficeId,
          businessDate: input.businessDate,
        });

        let autoClosedCount = 0;
        for (const s of summary.sessions) {
          if (s.status === 'IN_PROGRESS') {
            await repos.sessions.update(companyId, s.id, {
              status: 'AUTO_CLOSED',
              isFlagged: true,
              flagReason: 'MISSING_PUNCH_OUT',
              punchOutRemarks: 'Auto-closed at daily settlement due to missing punch out',
            });
            autoClosedCount += 1;
          }
        }

        return {
          headOfficeId: input.headOfficeId,
          headOfficeName: headOffice.name,
          businessDate: input.businessDate,
          autoClosedCount,
          totalSessions: summary.sessions.length,
          message: `Recalculated office attendance for ${headOffice.name} on ${input.businessDate}`,
        };
      }

      // 2. Construction Site settlement
      if (!input.siteId) {
        throw new AttendanceValidationError('Either siteId or headOfficeId must be provided');
      }

      const existing = await repos.dailyReports.findBySiteAndDate(
        companyId,
        input.siteId,
        input.businessDate,
      );
      if (existing?.status === 'LOCKED') {
        throw new DailyReportAlreadyLockedError(existing.id);
      }

      // Auto-close in-progress sessions at settlement — only once the
      // session's business day has ended in the site timezone or its pinned
      // scheduled end has arrived. A session punched in this morning must
      // never be closed by a midday settlement run.
      const settleSite = await repos.sites.findById(companyId, input.siteId);
      const settleTz = settleSite?.project.timezone ?? 'Asia/Kolkata';
      const settleNow = new Date();
      const currentBusinessDate = getBusinessDate(settleNow, settleTz);
      const summary = await repos.sessions.getDailySummary(
        companyId,
        input.siteId,
        input.businessDate,
      );
      for (const s of summary.sessions) {
        if (
          s.status === 'IN_PROGRESS' &&
          this.shouldCloseAtSettlement(
            s.businessDate,
            s.scheduledEndAt,
            s.autoClockOutMode,
            s.autoClockOutGraceMins,
            currentBusinessDate,
            settleNow,
          )
        ) {
          await repos.sessions.update(companyId, s.id, {
            status: 'AUTO_CLOSED',
            autoClosedBy: AUTO_CLOSED_BY_SETTLEMENT,
            isFlagged: true,
            flagReason: 'MISSING_PUNCH_OUT',
            punchOutRemarks: 'Auto-closed at daily settlement due to missing punch out',
          });
        }
      }

      const report = await this.internalRecalculateReport(
        repos,
        companyId,
        input.siteId,
        input.businessDate,
        actor.actorId,
        'Triggered manual calculation',
      );
      if (!report) {
        throw new AttendanceEntityNotFoundError('Site', input.siteId);
      }
      return report;
    });
  }

  async getDailyReports(actor: ActorContext, companyId: string, filter: ListDailyReportsFilter) {
    let scopeFilter:
      | { projectIds: string[]; siteIds: string[]; headOfficeIds: string[] }
      | undefined;

    if (filter.siteId) {
      await this.authorizer.assertPermission(
        actor.actorId,
        ATTENDANCE_READ,
        siteTarget(companyId, filter.siteId),
      );
    } else if (filter.projectId) {
      await this.authorizer.assertPermission(actor.actorId, ATTENDANCE_READ, {
        companyId,
        scopeType: 'PROJECT',
        scopeId: filter.projectId,
      });
    } else if (this.authorizer.resolveReadableScopes !== undefined) {
      const scopes = await this.authorizer.resolveReadableScopes(
        actor.actorId,
        ATTENDANCE_READ,
        companyId,
      );
      if (scopes === null) throw new AccessDeniedError();
      if (!scopes.companyWide) {
        if (
          scopes.projectIds.length === 0 &&
          scopes.siteIds.length === 0 &&
          scopes.headOfficeIds.length === 0
        ) {
          return { items: [], total: 0 };
        }
        scopeFilter = {
          projectIds: scopes.projectIds,
          siteIds: scopes.siteIds,
          headOfficeIds: scopes.headOfficeIds,
        };
      }
    } else {
      await this.authorizer.assertPermission(
        actor.actorId,
        ATTENDANCE_READ,
        companyTarget(companyId),
      );
    }
    return this.uow.run((repos) =>
      repos.dailyReports.list(companyId, {
        ...filter,
        ...(scopeFilter !== undefined ? { scopeFilter } : {}),
      }),
    );
  }

  async getDailyReportById(actor: ActorContext, companyId: string, id: string) {
    return this.uow.run(async (repos) => {
      const report = await repos.dailyReports.findById(companyId, id);
      if (!report) {
        throw new DailyReportNotFoundError(id);
      }
      await this.authorizer.assertPermission(
        actor.actorId,
        ATTENDANCE_READ,
        siteTarget(companyId, report.siteId),
      );
      return report;
    });
  }

  async updateDailyReport(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: UpdateDailyReportInput,
  ) {
    return this.uow.run(async (repos) => {
      const report = await repos.dailyReports.findById(companyId, id);
      if (!report) throw new DailyReportNotFoundError(id);
      if (report.status === 'LOCKED') throw new DailyReportAlreadyLockedError(id);

      await this.authorizer.assertPermission(
        actor.actorId,
        ATTENDANCE_MANAGE,
        siteTarget(companyId, report.siteId),
      );

      const updateData: Prisma.DailySiteReportUpdateInput = {
        ...(input.weather ? { weather: input.weather } : {}),
        ...(input.weatherStoppageHours !== undefined
          ? { weatherStoppageHours: input.weatherStoppageHours }
          : {}),
        ...(input.workProgressNotes !== undefined
          ? { workProgressNotes: input.workProgressNotes }
          : {}),
        ...(input.siteObstaclesRemarks !== undefined
          ? { siteObstaclesRemarks: input.siteObstaclesRemarks }
          : {}),
        ...(input.safetyIncidentReported !== undefined
          ? { safetyIncidentReported: input.safetyIncidentReported }
          : {}),
        ...(input.safetyNotes !== undefined ? { safetyNotes: input.safetyNotes } : {}),
      };

      const updated = await repos.dailyReports.update(companyId, id, updateData, input.version);

      await repos.dailyReports.addAuditLog(companyId, id, {
        actorId: actor.actorId,
        action: 'EDITED_HEADER',
        reason: 'Updated report header & conditions',
      });

      return updated;
    });
  }

  async updateLabourSummary(
    actor: ActorContext,
    companyId: string,
    id: string,
    summaryId: string,
    input: UpdateLabourSummaryInput,
  ) {
    return this.uow.run(async (repos) => {
      const report = await repos.dailyReports.findById(companyId, id);
      if (!report) throw new DailyReportNotFoundError(id);
      if (report.status === 'LOCKED') throw new DailyReportAlreadyLockedError(id);

      await this.authorizer.assertPermission(
        actor.actorId,
        ATTENDANCE_MANAGE,
        siteTarget(companyId, report.siteId),
      );

      await repos.dailyReports.updateLabourSummary(companyId, id, summaryId, {
        ...(input.headcount !== undefined ? { headcount: input.headcount } : {}),
        ...(input.presentUnits !== undefined ? { presentUnits: input.presentUnits } : {}),
        ...(input.overtimeHours !== undefined ? { overtimeHours: input.overtimeHours } : {}),
        ...(input.remarks !== undefined ? { remarks: input.remarks } : {}),
      });

      // Re-aggregate parent report totals from all labour summaries
      const allSummaries = await repos.dailyReports.findById(companyId, id);
      if (allSummaries) {
        let totalWorkersHeadcount = 0;
        let totalPresentUnits = 0;
        let totalOvertimeHours = 0;
        let catAStaffCount = 0;
        let catAStaffUnits = 0;
        let catBDirectCount = 0;
        let catBDirectUnits = 0;
        let catCSubconCount = 0;
        let catCSubconUnits = 0;

        for (const s of allSummaries.labourSummaries) {
          totalWorkersHeadcount += s.headcount;
          totalPresentUnits += Number(s.presentUnits);
          totalOvertimeHours += Number(s.overtimeHours);

          if (s.category === 'CAT_A_STAFF') {
            catAStaffCount += s.headcount;
            catAStaffUnits += Number(s.presentUnits);
          } else if (s.category === 'CAT_C_SUBCONTRACTOR') {
            catCSubconCount += s.headcount;
            catCSubconUnits += Number(s.presentUnits);
          } else {
            catBDirectCount += s.headcount;
            catBDirectUnits += Number(s.presentUnits);
          }
        }

        await repos.dailyReports.update(companyId, id, {
          totalWorkersHeadcount,
          totalPresentUnits,
          totalOvertimeHours,
          catAStaffCount,
          catAStaffUnits,
          catBDirectCount,
          catBDirectUnits,
          catCSubconCount,
          catCSubconUnits,
        });
      }

      await repos.dailyReports.addAuditLog(companyId, id, {
        actorId: actor.actorId,
        action: 'EDITED_LABOUR_SUMMARY',
        reason: input.reason,
      });

      return repos.dailyReports.findById(companyId, id);
    });
  }

  async submitDailyReport(actor: ActorContext, companyId: string, id: string) {
    return this.uow.run(async (repos) => {
      const report = await repos.dailyReports.findById(companyId, id);
      if (!report) throw new DailyReportNotFoundError(id);
      if (report.status === 'LOCKED') throw new DailyReportAlreadyLockedError(id);
      if (report.status !== 'DRAFT' && report.status !== 'REJECTED') {
        throw new DailyReportInvalidStateTransitionError(report.status, 'SUBMITTED');
      }

      await this.authorizer.assertPermission(
        actor.actorId,
        ATTENDANCE_RECORD,
        siteTarget(companyId, report.siteId),
      );

      const emp = await repos.employees.findByPrincipal(companyId, actor.actorId);

      const updated = await repos.dailyReports.update(companyId, id, {
        status: 'SUBMITTED',
        submittedAt: new Date(),
        rejectionReason: null,
        ...(emp ? { submittedById: emp.id } : {}),
      });

      await repos.dailyReports.addAuditLog(companyId, id, {
        actorId: actor.actorId,
        action: 'SUBMITTED',
        reason: 'Submitted for PM review',
      });

      return updated;
    });
  }

  async approveDailyReport(actor: ActorContext, companyId: string, id: string) {
    return this.uow.run(async (repos) => {
      const report = await repos.dailyReports.findById(companyId, id);
      if (!report) throw new DailyReportNotFoundError(id);
      if (report.status === 'LOCKED') throw new DailyReportAlreadyLockedError(id);
      if (report.status !== 'SUBMITTED' && report.status !== 'DRAFT') {
        throw new DailyReportInvalidStateTransitionError(report.status, 'APPROVED');
      }

      await this.authorizer.assertPermission(
        actor.actorId,
        ATTENDANCE_MANAGE,
        siteTarget(companyId, report.siteId),
      );

      const emp = await repos.employees.findByPrincipal(companyId, actor.actorId);

      const updated = await repos.dailyReports.update(companyId, id, {
        status: 'APPROVED',
        approvedAt: new Date(),
        ...(emp ? { approvedById: emp.id } : {}),
      });

      await repos.dailyReports.addAuditLog(companyId, id, {
        actorId: actor.actorId,
        action: 'APPROVED',
        reason: 'Approved by Project Manager',
      });

      return updated;
    });
  }

  async rejectDailyReport(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: RejectDailyReportInput,
  ) {
    return this.uow.run(async (repos) => {
      const report = await repos.dailyReports.findById(companyId, id);
      if (!report) throw new DailyReportNotFoundError(id);
      if (report.status === 'LOCKED') throw new DailyReportAlreadyLockedError(id);
      if (report.status !== 'SUBMITTED') {
        throw new DailyReportInvalidStateTransitionError(report.status, 'REJECTED');
      }

      await this.authorizer.assertPermission(
        actor.actorId,
        ATTENDANCE_MANAGE,
        siteTarget(companyId, report.siteId),
      );

      const updated = await repos.dailyReports.update(companyId, id, {
        status: 'REJECTED',
        rejectionReason: input.reason,
      });

      await repos.dailyReports.addAuditLog(companyId, id, {
        actorId: actor.actorId,
        action: 'REJECTED',
        reason: input.reason,
      });

      return updated;
    });
  }

  async lockDailyReport(
    actor: ActorContext,
    companyId: string,
    id: string,
    input?: LockDailyReportInput,
  ) {
    return this.uow.run(async (repos) => {
      const report = await repos.dailyReports.findById(companyId, id);
      if (!report) throw new DailyReportNotFoundError(id);
      if (report.status === 'LOCKED') throw new DailyReportAlreadyLockedError(id);
      if (report.status !== 'APPROVED') {
        throw new DailyReportInvalidStateTransitionError(report.status, 'LOCKED');
      }

      await this.authorizer.assertPermission(
        actor.actorId,
        ATTENDANCE_MANAGE,
        siteTarget(companyId, report.siteId),
      );

      const emp = await repos.employees.findByPrincipal(companyId, actor.actorId);

      const updated = await repos.dailyReports.update(companyId, id, {
        status: 'LOCKED',
        lockedAt: new Date(),
        ...(emp ? { lockedById: emp.id } : {}),
      });

      await repos.dailyReports.addAuditLog(companyId, id, {
        actorId: actor.actorId,
        action: 'LOCKED',
        reason: input?.reason ?? 'Locked by HO Admin for payroll and billing',
      });

      return updated;
    });
  }

  async getDailyReportAuditTrail(actor: ActorContext, companyId: string, id: string) {
    return this.uow.run(async (repos) => {
      const report = await repos.dailyReports.findById(companyId, id);
      if (!report) throw new DailyReportNotFoundError(id);

      await this.authorizer.assertPermission(
        actor.actorId,
        ATTENDANCE_READ,
        siteTarget(companyId, report.siteId),
      );

      return repos.dailyReports.getAuditLogs(companyId, id);
    });
  }

  async settleAllActiveSites(companyId?: string): Promise<{ settledCount: number }> {
    return this.uow.run(async (repos) => {
      const sites = await repos.dailyReports.getActiveSitesForSettlement(companyId);
      let settledCount = 0;
      const now = new Date();

      for (const site of sites) {
        try {
          const siteDetails = await repos.sites.findById(site.companyId, site.id);
          const tz = siteDetails?.project.timezone ?? 'Asia/Kolkata';
          const businessDate = getBusinessDate(now, tz);

          const existing = await repos.dailyReports.findBySiteAndDate(
            site.companyId,
            site.id,
            businessDate,
          );
          if (existing?.status === 'LOCKED') {
            continue;
          }

          const summary = await repos.sessions.getDailySummary(
            site.companyId,
            site.id,
            businessDate,
          );
          // Today's sessions close only once their pinned scheduled end has
          // arrived — the 5-minute tick must not close a session punched in
          // this morning. Unscheduled sessions wait for the 24h sweep.
          for (const s of summary.sessions) {
            if (
              s.status === 'IN_PROGRESS' &&
              this.shouldCloseAtSettlement(
                s.businessDate,
                s.scheduledEndAt,
                s.autoClockOutMode,
                s.autoClockOutGraceMins,
                businessDate,
                now,
              )
            ) {
              await repos.sessions.update(site.companyId, s.id, {
                status: 'AUTO_CLOSED',
                autoClosedBy: AUTO_CLOSED_BY_SETTLEMENT,
                isFlagged: true,
                flagReason: 'MISSING_PUNCH_OUT',
                punchOutRemarks: 'Auto-closed at daily settlement due to missing punch out',
              });
            }
          }
          // Strays from earlier business days: the day has ended, close them —
          // unless a pinned scheduled end hasn't arrived yet (overnight shift
          // still inside its window); those wait for the scheduled-close job.
          const stale =
            repos.sessions.findOpenBeforeBusinessDate !== undefined
              ? await repos.sessions.findOpenBeforeBusinessDate(
                  site.companyId,
                  { siteId: site.id },
                  businessDate,
                )
              : [];
          for (const s of stale) {
            if (
              s.scheduledEndAt != null &&
              AttendanceService.closeBoundaryAt(
                s.scheduledEndAt,
                s.autoClockOutMode,
                s.autoClockOutGraceMins,
              ).getTime() > now.getTime()
            ) {
              continue;
            }
            await repos.sessions.update(site.companyId, s.id, {
              status: 'AUTO_CLOSED',
              autoClosedBy: AUTO_CLOSED_BY_SETTLEMENT,
              isFlagged: true,
              flagReason: 'MISSING_PUNCH_OUT',
              punchOutRemarks: 'Auto-closed at daily settlement due to missing punch out',
            });
          }

          await this.internalRecalculateReport(
            repos,
            site.companyId,
            site.id,
            businessDate,
            SYSTEM_PRINCIPAL_ID,
            'Scheduled end-of-day settlement',
          );
          settledCount += 1;
        } catch {
          // Continue to next site on individual site failure
        }
      }

      return { settledCount };
    });
  }

  /** Instant at which an automated path may close a session with a pinned
   *  scheduled end — `AFTER_GRACE` extends the boundary by its grace minutes.
   *  Shared by the scheduled-end worker tick and EOD settlement. */
  private static closeBoundaryAt(
    scheduledEndAt: Date,
    autoClockOutMode: string | null,
    autoClockOutGraceMins: number | null,
  ): Date {
    const grace = autoClockOutMode === 'AFTER_GRACE' ? (autoClockOutGraceMins ?? 0) : 0;
    return new Date(scheduledEndAt.getTime() + grace * 60000);
  }

  /** A settlement run may close a session only once it is actually due:
   *  a pinned scheduled end is authoritative — an overnight shift whose end
   *  lands after the business-date rollover must never be closed early by the
   *  business-day fallback. Only sessions with no pinned end fall back to the
   *  business-day rule; anything else waits for the 24h stale sweep. */
  private shouldCloseAtSettlement(
    sessionBusinessDate: string,
    scheduledEndAt: Date | null | undefined,
    autoClockOutMode: string | null,
    autoClockOutGraceMins: number | null,
    currentBusinessDate: string,
    now: Date,
  ): boolean {
    if (scheduledEndAt != null) {
      return (
        AttendanceService.closeBoundaryAt(
          scheduledEndAt,
          autoClockOutMode,
          autoClockOutGraceMins,
        ).getTime() <= now.getTime()
      );
    }
    return sessionBusinessDate < currentBusinessDate;
  }

  /**
   * Scheduled-end auto clock-out — idempotent worker entrypoint. Closes
   * IN_PROGRESS sessions whose pinned scheduled end (+ AFTER_GRACE grace) has
   * arrived. The conditional `autoCloseSession` update only transitions rows
   * still IN_PROGRESS, so repeated and concurrent runs can never double-close.
   */
  async closeSessionsAtScheduledEnd(companyId?: string): Promise<{ closed: number }> {
    return this.uow.run(async (repos) => {
      if (
        repos.sessions.findDueForScheduledClose === undefined ||
        repos.sessions.autoCloseSession === undefined
      ) {
        return { closed: 0 };
      }
      const now = new Date();
      const due = await repos.sessions.findDueForScheduledClose(companyId, now);
      let closed = 0;

      for (const s of due) {
        const scheduledEndAt = s.scheduledEndAt;
        if (scheduledEndAt === null) continue;
        const grace = s.autoClockOutMode === 'AFTER_GRACE' ? (s.autoClockOutGraceMins ?? 0) : 0;
        const closeAt = AttendanceService.closeBoundaryAt(
          scheduledEndAt,
          s.autoClockOutMode,
          s.autoClockOutGraceMins,
        );
        if (closeAt.getTime() > now.getTime()) continue;

        // Close an open dynamic break at the same instant so break totals
        // stay consistent with the session close.
        const openBreak = s.breaks.find((b) => b.endedAt === null);
        if (openBreak) {
          const breakMins = Math.max(
            1,
            Math.round((closeAt.getTime() - openBreak.startedAt.getTime()) / 60000),
          );
          await repos.breaks.update(s.companyId, openBreak.id, {
            endedAt: closeAt,
            durationMins: breakMins,
          });
        }

        const snapshot = (s.policySnapshot as PolicySnapshot | null) ?? null;
        const policy = snapshot ? calcPolicyFromSnapshot(snapshot) : null;
        const gross = Math.max(0, Math.round((closeAt.getTime() - s.punchInAt.getTime()) / 60000));
        let dynamicBreaks = 0;
        if (snapshot !== null && policy?.breakMode === 'DYNAMIC') {
          const raw = s.breaks.reduce((acc, b) => acc + b.durationMins, 0);
          dynamicBreaks = Math.min(raw, dynamicBreakCapMins(snapshot));
        }
        const calc = policy
          ? calculateWorkAndOvertime({ grossMinutes: gross, breakMinutes: dynamicBreaks, policy })
          : null;

        const remark = `System auto clock-out at scheduled end${
          grace > 0 ? ` + ${grace}m grace` : ''
        } (${scheduledEndAt.toISOString()})`;
        const reason = 'Auto-closed at scheduled shift end';
        const updated = await repos.sessions.autoCloseSession(s.companyId, s.id, {
          status: 'AUTO_CLOSED',
          autoClosedBy: AUTO_CLOSED_BY_SCHEDULED_END,
          punchOutAt: closeAt,
          punchOutRemarks: remark,
          grossDurationMins: gross,
          ...(calc !== null
            ? {
                breakDurationMins: calc.breakDurationMins,
                netDurationMins: calc.netDurationMins,
                presentUnits: calc.presentUnits,
                overtimePUnits: calc.overtimePUnits,
                totalPUnits: calc.totalPUnits,
                overtimeHours: calc.overtimeHours,
              }
            : {}),
          isFlagged: true,
          flagReason: s.flagReason ? `${s.flagReason}; ${reason}` : reason,
        });
        if (updated === null) continue; // another run already closed it
        closed += 1;

        await repos.audit.record(
          auditEntry(SYSTEM_ACTOR, {
            action: 'ATTENDANCE_AUTO_CLOCK_OUT',
            entityType: 'ATTENDANCE_SESSION',
            entityId: s.id,
            companyId: s.companyId,
            statusBefore: 'IN_PROGRESS',
            statusAfter: 'AUTO_CLOSED',
            metadata: {
              employeeId: s.employeeId,
              scheduledEndAt: scheduledEndAt.toISOString(),
              closedAt: closeAt.toISOString(),
              autoClockOutMode: s.autoClockOutMode,
              graceAppliedMins: grace,
            },
          }),
        );
      }

      return { closed };
    });
  }

  /**
   * Manual missed-session creation — server-labeled MANUAL_CORRECTION,
   * scope-authorized, audited. The client never controls `source`.
   * `clientSessionId` makes replays idempotent (returns the existing row).
   */
  async createManualSession(
    actor: ActorContext,
    companyId: string,
    input: ManualSessionInput,
  ): Promise<AttendanceSession> {
    if ((input.siteId === undefined) === (input.headOfficeId === undefined)) {
      throw new AttendanceValidationError('Provide exactly one of siteId or headOfficeId');
    }
    const siteId = input.siteId;
    const headOfficeId = input.headOfficeId;
    const punchTarget =
      siteId !== undefined
        ? siteTarget(companyId, siteId)
        : headOfficeId !== undefined
          ? headOfficeTarget(companyId, headOfficeId)
          : (() => {
              throw new AttendanceValidationError('anchor resolution failed after XOR check');
            })();
    await this.authorizer.assertPermission(actor.actorId, ATTENDANCE_MANAGE, punchTarget);

    return this.uow.run(async (repos) => {
      if (input.clientSessionId !== undefined) {
        const existing = await repos.sessions.findByClientSessionId(
          companyId,
          input.clientSessionId,
        );
        if (existing) return existing;
      }

      const emp = await repos.employees.findById(companyId, input.employeeId);
      if (emp?.status !== 'ACTIVE') {
        throw new AttendanceEntityNotFoundError('Active Employee', input.employeeId);
      }

      const site =
        input.siteId !== undefined ? await repos.sites.findById(companyId, input.siteId) : null;
      if (input.siteId !== undefined && site === null) {
        throw new AttendanceEntityNotFoundError('Site', input.siteId);
      }
      if (site !== null) {
        const atSite = await repos.memberships.hasActiveAtSite(
          companyId,
          input.employeeId,
          site.id,
        );
        if (!atSite) {
          throw new PunchNotAllowedError(
            'Employee has no active membership in a department scoped to this site',
          );
        }
      }
      const headOffice =
        input.headOfficeId !== undefined
          ? await repos.headOffices.findById(companyId, input.headOfficeId)
          : null;
      if (input.headOfficeId !== undefined) {
        if (headOffice?.status !== 'ACTIVE') {
          throw new AttendanceEntityNotFoundError('Active Head Office', input.headOfficeId);
        }
        const atOffice = await repos.memberships.hasActiveAtHeadOffice(
          companyId,
          input.employeeId,
          headOffice.id,
        );
        if (!atOffice) {
          throw new PunchNotAllowedError(
            'Employee has no active membership in a department based at this head office',
          );
        }
      }

      const punchInAt = new Date(input.punchInAt);
      const punchOutAt = input.punchOutAt !== undefined ? new Date(input.punchOutAt) : null;
      if (Number.isNaN(punchInAt.getTime()) || (punchOutAt && Number.isNaN(punchOutAt.getTime()))) {
        throw new AttendanceValidationError('punchInAt/punchOutAt must be valid date-times');
      }
      if (punchOutAt !== null && punchOutAt.getTime() <= punchInAt.getTime()) {
        throw new AttendanceValidationError('punchOutAt must be after punchInAt');
      }
      if (punchOutAt === null) {
        const active = await repos.sessions.findActive(companyId, input.employeeId);
        if (active) throw new ActiveSessionExistsError(active.id);
      }

      const policy =
        (await repos.policies.findEffective(companyId, {
          employeeId: input.employeeId,
          ...(site !== null ? { siteId: site.id, projectId: site.projectId } : {}),
        })) ?? createDefaultPolicyFallback(companyId);
      let policyIdToPersist = policy.id;
      if (policyIdToPersist === 'default-fallback') {
        const compPolicy = repos.policies.ensureDefaultPolicy
          ? await repos.policies.ensureDefaultPolicy(companyId)
          : await repos.policies.create(companyId, {
              name: 'Company Default Policy',
              scope: 'COMPANY',
            });
        policyIdToPersist = compPolicy.id;
      }

      const timezone =
        site !== null
          ? (site.timezone ?? site.project.timezone)
          : (headOffice?.timezone ?? 'Asia/Kolkata');
      const businessDate = getBusinessDate(
        punchInAt,
        timezone,
        policy.dayStartHour,
        policy.dayStartMinute,
      );

      // Pin the resolved schedule + policy values at the punch-in instant so
      // this correction classifies under the schedule effective at that time.
      const resolvedRevision = this.deps?.scheduleResolver
        ? ((
            await this.deps.scheduleResolver.resolveForEmployee(
              companyId,
              input.employeeId,
              punchInAt,
            )
          )?.revision ?? null)
        : null;
      const intraday: ResolvedIntraday | null =
        resolvedRevision?.scheduledStartMins != null && resolvedRevision.scheduledEndMins != null
          ? {
              scheduledStartMins: resolvedRevision.scheduledStartMins,
              scheduledEndMins: resolvedRevision.scheduledEndMins,
              graceInMins: resolvedRevision.graceInMins ?? 0,
              graceOutMins: resolvedRevision.graceOutMins ?? 0,
              breakWindowMode: resolvedRevision.breakWindowMode,
              breakWindowStartMins: resolvedRevision.breakWindowStartMins,
              breakWindowEndMins: resolvedRevision.breakWindowEndMins,
              breakDurationMins: resolvedRevision.breakDurationMins,
              autoClockOutMode: resolvedRevision.autoClockOutMode,
              autoClockOutGraceMins: resolvedRevision.autoClockOutGraceMins,
            }
          : null;
      // Same fail-closed rule as punch-in: a contradictory break-mode pair
      // must not be snapshotted into a manual correction either.
      assertBreakModeConsistent(policy.breakMode, intraday);
      const window =
        intraday !== null && resolvedRevision !== null
          ? resolveShiftWindow(
              punchInAt,
              intraday.scheduledStartMins,
              intraday.scheduledEndMins,
              resolvedRevision.timezone,
            )
          : null;
      const snapshot: PolicySnapshot = {
        shiftDurationMins: policy.shiftDurationMins,
        halfDayThresholdMins: policy.halfDayThresholdMins,
        fullDayThresholdMins: policy.fullDayThresholdMins,
        policyBreakMode: policy.breakMode,
        fixedBreakMins: policy.fixedBreakMins,
        minWorkForBreakMins: policy.minWorkForBreakMins,
        maxDynamicBreakMins: policy.maxDynamicBreakMins,
        overtimeMode: policy.overtimeMode,
        minOvertimeMins: policy.minOvertimeMins,
        otSlabMins: policy.otSlabMins,
        pMultiplierSlabs: policy.pMultiplierSlabs ?? undefined,
        dayStartHour: policy.dayStartHour,
        dayStartMinute: policy.dayStartMinute,
        timezone: resolvedRevision?.timezone ?? timezone,
        intraday,
        scheduleRevisionId: resolvedRevision?.id ?? null,
      };

      let flagReason: string | null = 'MANUAL_CORRECTION';
      if (
        window !== null &&
        intraday !== null &&
        isLateIn(punchInAt, window.scheduledStartAt, intraday.graceInMins)
      ) {
        flagReason = `${flagReason}; Late punch in`;
      }
      if (
        punchOutAt !== null &&
        snapshot.intraday != null &&
        window !== null &&
        isEarlyOut(punchOutAt, window.scheduledEndAt, snapshot.intraday.graceOutMins)
      ) {
        flagReason = `${flagReason}; Early punch out`;
      }

      const gross = punchOutAt
        ? Math.max(0, Math.round((punchOutAt.getTime() - punchInAt.getTime()) / 60000))
        : null;
      const calc =
        gross !== null
          ? calculateWorkAndOvertime({
              grossMinutes: gross,
              breakMinutes: 0,
              policy: calcPolicyFromSnapshot(snapshot),
            })
          : null;

      const session = await repos.sessions.create(companyId, {
        employee: { connect: { id: input.employeeId } },
        ...(site !== null ? { site: { connect: { id: site.id } } } : {}),
        ...(headOffice !== null ? { headOffice: { connect: { id: headOffice.id } } } : {}),
        policy: { connect: { id: policyIdToPersist } },
        businessDate,
        status: punchOutAt === null ? 'IN_PROGRESS' : 'COMPLETED',
        source: 'MANUAL_CORRECTION',
        punchInAt,
        punchInRemarks: input.remarks,
        punchOutAt: punchOutAt ?? null,
        punchOutRemarks: punchOutAt !== null ? input.remarks : null,
        grossDurationMins: gross ?? 0,
        ...(calc !== null
          ? {
              breakDurationMins: calc.breakDurationMins,
              netDurationMins: calc.netDurationMins,
              presentUnits: calc.presentUnits,
              overtimePUnits: calc.overtimePUnits,
              totalPUnits: calc.totalPUnits,
              overtimeHours: calc.overtimeHours,
            }
          : {}),
        isFlagged: true,
        flagReason,
        clientSessionId: input.clientSessionId ?? null,
        policySnapshot: snapshot as unknown as Prisma.InputJsonValue,
        scheduledStartAt: window?.scheduledStartAt ?? null,
        scheduledEndAt: window?.scheduledEndAt ?? null,
        autoClockOutMode: intraday?.autoClockOutMode ?? null,
        autoClockOutGraceMins: intraday?.autoClockOutGraceMins ?? null,
        ...(resolvedRevision !== null
          ? {
              scheduleRevision: {
                connect: { id_companyId: { id: resolvedRevision.id, companyId } },
              },
            }
          : {}),
      });

      await repos.audit.record(
        auditEntry(actor, {
          action: 'ATTENDANCE_MANUAL_SESSION_CREATED',
          entityType: 'ATTENDANCE_SESSION',
          entityId: session.id,
          companyId,
          statusAfter: session.status,
          metadata: {
            employeeId: input.employeeId,
            siteId: site?.id ?? null,
            headOfficeId: headOffice?.id ?? null,
            businessDate,
            remarks: input.remarks,
            source: 'MANUAL_CORRECTION',
          },
        }),
      );

      return session;
    });
  }

  /**
   * Authorization target for route-level scoped gates. `kind`+`id` resolve
   * server-side; unresolvable entities fall back to COMPANY so the check
   * fails closed (never leaks the entity's scope).
   */
  async resolveScope(
    companyId: string,
    kind: 'session' | 'dailyReport' | 'department' | 'employee' | 'tvt' | 'principal',
    id: string,
  ): Promise<ScopeTarget> {
    return this.uow.run(async (repos) => {
      const employeeAnchor = async (employeeId: string): Promise<ScopeTarget> => {
        const memberships =
          repos.memberships.findActiveByEmployee !== undefined
            ? await repos.memberships.findActiveByEmployee(companyId, employeeId)
            : [];
        for (const m of memberships) {
          if (m.department.siteId != null) return siteTarget(companyId, m.department.siteId);
          if (m.department.projectId != null)
            return { companyId, scopeType: 'PROJECT', scopeId: m.department.projectId };
          if (m.department.baseHeadOfficeId != null)
            return headOfficeTarget(companyId, m.department.baseHeadOfficeId);
        }
        return companyTarget(companyId);
      };

      switch (kind) {
        case 'session': {
          const s = await repos.sessions.findById(companyId, id);
          return s ? sessionLocationTarget(companyId, s) : companyTarget(companyId);
        }
        case 'dailyReport': {
          const r = await repos.dailyReports.findById(companyId, id);
          return r ? siteTarget(companyId, r.siteId) : companyTarget(companyId);
        }
        case 'tvt': {
          const t = await repos.tvt.findById(companyId, id);
          return t ? siteTarget(companyId, t.siteId) : companyTarget(companyId);
        }
        case 'principal': {
          // The caller's own employee anchor — self-punch endpoints that
          // carry no location resolve scope through the caller's membership.
          const emp = await repos.employees.findByPrincipal(companyId, id);
          return emp ? employeeAnchor(emp.id) : companyTarget(companyId);
        }
        case 'department': {
          const d = await repos.departments.findById(companyId, id);
          if (d === null) return companyTarget(companyId);
          if (d.siteId != null) return siteTarget(companyId, d.siteId);
          if (d.projectId != null) return { companyId, scopeType: 'PROJECT', scopeId: d.projectId };
          if (d.baseHeadOfficeId != null) return headOfficeTarget(companyId, d.baseHeadOfficeId);
          return companyTarget(companyId);
        }
        case 'employee': {
          return employeeAnchor(id);
        }
      }
    });
  }

  async exportDailySiteReport(
    actor: ActorContext,
    companyId: string,
    reportId: string,
    format: ReportExportFormat,
  ): Promise<ExportStreamResult> {
    const data = await this.uow.run(async (repos) => {
      const report = await repos.dailyReports.findById(companyId, reportId);
      if (!report) throw new DailyReportNotFoundError(reportId);

      await this.authorizer.assertPermission(
        actor.actorId,
        ATTENDANCE_READ,
        siteTarget(companyId, report.siteId),
      );

      const summary = await repos.sessions.getDailySummary(
        companyId,
        report.siteId,
        report.businessDate,
      );

      return { report, sessions: summary.sessions };
    });

    return exportSiteReportToStream(data, format);
  }

  async exportMusterRollReport(
    actor: ActorContext,
    companyId: string,
    filter: MusterRollRangeFilter,
    format: ReportExportFormat,
  ): Promise<ExportStreamResult> {
    const muster = await this.getMusterRollRange(actor, companyId, filter);
    const isSite = Boolean(filter.siteId && !filter.headOfficeId);
    const scopeParts: string[] = [];
    if (filter.headOfficeId) scopeParts.push(`Head Office: ${filter.headOfficeId}`);
    else if (filter.siteId) scopeParts.push(`Site: ${filter.siteId}`);
    else scopeParts.push('Company-Wide');
    if (filter.departmentId) scopeParts.push(`Department: ${filter.departmentId}`);

    return exportMusterRollToStream(
      {
        title: isSite ? 'Site Attendance Muster Roll' : 'Office Attendance Report',
        scopeLabel: scopeParts.join(' | '),
        ...muster,
        period: muster.period ?? filter.period ?? 'DAILY',
      },
      format,
    );
  }

  async triggerAndExportReport(
    actor: ActorContext,
    companyId: string,
    input: TriggerReportExportInput,
  ): Promise<ExportStreamResult> {
    const businessDate = input.date ?? getBusinessDate(new Date(), 'Asia/Kolkata');

    if (input.reportType === 'SITE') {
      if (input.reportId) {
        if (input.recalculate) {
          const existing = await this.getDailyReportById(actor, companyId, input.reportId);
          await this.calculateDailyReport(actor, companyId, {
            siteId: existing.siteId,
            businessDate: existing.businessDate,
          });
        }
        return this.exportDailySiteReport(actor, companyId, input.reportId, input.format);
      }

      if (!input.siteId) {
        throw new AttendanceValidationError('siteId or reportId is required when reportType is SITE');
      }

      const isRange = input.period === 'WEEKLY' || input.period === 'MONTHLY' || Boolean(input.from && input.to);
      if (isRange) {
        if (input.recalculate) {
          await this.calculateDailyReport(actor, companyId, {
            siteId: input.siteId,
            businessDate,
          });
        }
        return this.exportMusterRollReport(
          actor,
          companyId,
          {
            siteId: input.siteId,
            period: input.period ?? 'DAILY',
            ...(input.departmentId !== undefined ? { departmentId: input.departmentId } : {}),
            ...(input.date !== undefined ? { date: input.date } : {}),
            ...(input.from !== undefined ? { from: input.from } : {}),
            ...(input.to !== undefined ? { to: input.to } : {}),
          },
          input.format,
        );
      }

      if (input.recalculate) {
        const calculated = (await this.calculateDailyReport(actor, companyId, {
          siteId: input.siteId,
          businessDate,
        })) as DailySiteReport;
        return this.exportDailySiteReport(actor, companyId, calculated.id, input.format);
      }

      const targetSiteId = input.siteId;
      const report = await this.uow.run(async (repos) => {
        await this.authorizer.assertPermission(
          actor.actorId,
          ATTENDANCE_READ,
          siteTarget(companyId, targetSiteId),
        );
        return repos.dailyReports.findBySiteAndDate(companyId, targetSiteId, businessDate);
      });
      if (!report) {
        throw new DailyReportNotFoundError(`${input.siteId}:${businessDate}`);
      }
      return this.exportDailySiteReport(actor, companyId, report.id, input.format);
    }

    // OFFICE report export
    if (input.recalculate) {
      if (input.headOfficeId) {
        await this.calculateDailyReport(actor, companyId, {
          headOfficeId: input.headOfficeId,
          businessDate,
        });
      } else {
        await this.authorizer.assertPermission(
          actor.actorId,
          ATTENDANCE_MANAGE,
          companyTarget(companyId),
        );
      }
    }

    const effectiveDate = input.from || input.to ? input.date : (input.date ?? businessDate);
    return this.exportMusterRollReport(
      actor,
      companyId,
      {
        period: input.period ?? 'DAILY',
        ...(input.headOfficeId !== undefined ? { headOfficeId: input.headOfficeId } : {}),
        ...(input.departmentId !== undefined ? { departmentId: input.departmentId } : {}),
        ...(effectiveDate !== undefined ? { date: effectiveDate } : {}),
        ...(input.from !== undefined ? { from: input.from } : {}),
        ...(input.to !== undefined ? { to: input.to } : {}),
      },
      input.format,
    );
  }
}
