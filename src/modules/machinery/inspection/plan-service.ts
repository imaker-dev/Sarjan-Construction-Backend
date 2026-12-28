// Machine Health B2-1 — inspection plan configuration, validation, lifecycle,
// and schedule preview. CONFIGURATION ONLY: no materialization worker runs in
// this milestone. Activating a plan does NOT generate tasks, occurrences,
// reminders, or notifications — activation validates and freezes the operative
// configuration; execution arrives in B2-2 with the materialization worker
// whose invariants are pinned by the occurrence/revision schema written here.
//
// Immutable history: every configuration-affecting mutation appends a
// MachineInspectionPlanRevision row (never updated, never deleted). Future
// occurrences will reference exactly the revision whose snapshot created them.
//
// Mandatory intervals: recurrence on a PUBLISHED template that resolves for a
// selected machine is a mandatory requirement — drafts and unadopted library
// suggestions never resolve, so they never enter the evaluation. A plan whose
// maximum calendar gap exceeds any applicable intervalDays is REJECTED at
// creation, edit, activation, and resume — there is no bypass. Meter-based
// (intervalHours), trigger-based, and age-banded requirements are reported
// explicitly as unsatisfiable-by-calendar; no calendar plan ever claims to
// satisfy them.

import type { Prisma, PrismaClient } from '@prisma/client';
import type { ActorContext } from '../../organization/types.js';
import { auditEntry } from '../../organization/service.js';
import type { ScopeTarget } from '../../access-control/service.js';
import {
  MachineryConflictError,
  MachineryEntityNotFoundError,
  MachineryValidationError,
  MachineryVersionConflictError,
} from '../errors.js';
import { MATERIALIZATION_LIMITS } from './plan-materialization.js';
import { DESC_ORDER_BY, descCursorWhere, encodeDescCursor } from './cursor.js';
import { MachineHealthResolution } from '../health/resolution.js';
import type { HealthPurpose } from '../health/types.js';
import {
  assertValidTimeZone,
  localDateFor,
  minutesToHhmm,
  ZonedTimeError,
} from '../../../common/zoned-time.js';

/** IANA validation mapped into the domain error surface — never a 500. */
function assertTimezoneInput(timezone: string): void {
  try {
    assertValidTimeZone(timezone);
  } catch (e) {
    if (e instanceof ZonedTimeError)
      fail('timezone', `'${timezone}' is not a valid IANA time zone`);
    throw e;
  }
}
import type {
  AssignmentRuleInput,
  CreatePlanInput,
  EditPlanInput,
  MachineSelectionInput,
  PlanComplianceEvaluation,
  PlanSnapshot,
  PreviewOccurrence,
  ReminderPolicyInput,
  SupersessionReport,
} from './plan-types.js';
import {
  deadlineIsNextDay,
  isCycleDate,
  maxGapDays,
  occurrenceDates,
  resolveOccurrenceInstants,
  validateScheduleShape,
} from './plan-validation.js';
import { canonicalJson } from '../health/content-binding.js';

const PERM_MACHINE_READ = 'MACHINERY_MACHINE_READ';
const PERM_MACHINE_MANAGE = 'MACHINERY_MACHINE_MANAGE';
const OP_SCHEDULE_CONFIGURE = 'MACHINERY_INSPECTION_SCHEDULE_CONFIGURE';

const PLAN_PURPOSES = ['PRE_USE', 'PERIODIC', 'POST_REPAIR', 'RELOCATION_REASSEMBLY'];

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

function fail(field: string, message: string): never {
  throw new MachineryValidationError(field, message);
}

export interface PlanAuthorizer {
  assertPermission: (principalId: string, key: string, target: ScopeTarget) => Promise<void>;
  hasPermission: (principalId: string, key: string, target: ScopeTarget) => Promise<boolean>;
  resolveReadableScopes: (
    principalId: string,
    key: string,
    companyId: string,
  ) => Promise<{
    companyWide: boolean;
    headOfficeIds: string[];
    projectIds: string[];
    siteIds: string[];
  } | null>;
}

export type PlanOpAssert = (
  actor: ActorContext,
  companyId: string,
  departmentId: string,
  operationKey: string,
) => Promise<void>;

/** Narrow probe into the scoped-category availability machinery — same
 *  binding used at machine onboarding. */
export type CategoryUsabilityProbe = (
  companyId: string,
  category: {
    id: string;
    originType: string;
    originProjectId: string | null;
    originSiteId: string | null;
  },
  location: { projectId: string; siteId: string },
) => Promise<void>;

export class MachineInspectionPlanService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly authorizer: PlanAuthorizer,
    private readonly assertOperation: PlanOpAssert,
    private readonly categoryUsabilityProbe: CategoryUsabilityProbe,
  ) {}

  // ------------------------------------------------------------------
  // Authorization — independent layers: API permission at the plan's SITE
  // target (project/head-office authority descends through access-control)
  // plus the SCHEDULE_CONFIGURE operation at every backing machinery
  // department of the selection. Company-wide holders pass both directly.
  // ------------------------------------------------------------------
  /** Phase 1 — API permission at the site target. Runs BEFORE any
   *  referential validation: an actor without scope authority over the site
   *  receives 403 and never learns which identifiers exist there. */
  private async assertApiPermission(
    actor: ActorContext,
    companyId: string,
    siteId: string,
  ): Promise<void> {
    await this.authorizer.assertPermission(
      actor.actorId,
      PERM_MACHINE_MANAGE,
      siteTarget(companyId, siteId),
    );
  }

  /** Phase 2 — the independent operation layer, after machine resolution. */
  private async assertWriteAuthority(
    actor: ActorContext,
    companyId: string,
    site: { id: string; projectId: string; project: { headOfficeId: string | null } },
    backingDepartmentIds: string[],
  ): Promise<void> {
    await this.assertApiPermission(actor, companyId, site.id);
    const companyWide = await this.authorizer.hasPermission(
      actor.actorId,
      PERM_MACHINE_MANAGE,
      companyTarget(companyId),
    );
    if (companyWide) return;
    let deptIds = backingDepartmentIds;
    if (deptIds.length === 0) {
      // Empty selection: the operation check binds to the ACTIVE machinery
      // departments any machine at this site could ever be backed by — the
      // exact coverage rule the assignment validator uses. Fail closed when
      // no machinery department covers the site at all: nothing can be
      // inspected there, and authority is unverifiable.
      const covering = await this.prisma.department.findMany({
        where: {
          companyId,
          status: 'ACTIVE',
          category: 'MACHINERY',
          OR: [
            { scopeType: 'COMPANY' },
            { scopeType: 'HEAD_OFFICE', baseHeadOfficeId: site.project.headOfficeId ?? 'none' },
            { scopeType: 'PROJECT', projectId: site.projectId },
            { scopeType: 'SITE', siteId: site.id },
          ],
        },
        select: { id: true },
      });
      if (covering.length === 0) {
        throw new MachineryValidationError(
          'machineSelection',
          'selection resolves to no machines and no ACTIVE machinery department covers this site — configure authority cannot be verified',
        );
      }
      deptIds = covering.map((d) => d.id);
    }
    for (const deptId of deptIds) {
      await this.assertOperation(actor, companyId, deptId, OP_SCHEDULE_CONFIGURE);
    }
  }

  private async readableSiteIds(
    actor: ActorContext,
    companyId: string,
  ): Promise<{ companyWide: boolean; siteIds: string[] }> {
    const scopes = await this.authorizer.resolveReadableScopes(
      actor.actorId,
      PERM_MACHINE_READ,
      companyId,
    );
    if (scopes === null) return { companyWide: false, siteIds: [] };
    if (scopes.companyWide) return { companyWide: true, siteIds: [] };
    const direct = new Set(scopes.siteIds);
    if (scopes.projectIds.length > 0 || scopes.headOfficeIds.length > 0) {
      const sites = await this.prisma.site.findMany({
        where: {
          companyId,
          OR: [
            { projectId: { in: scopes.projectIds } },
            { project: { headOfficeId: { in: scopes.headOfficeIds } } },
          ],
        },
        select: { id: true },
      });
      for (const s of sites) direct.add(s.id);
    }
    return { companyWide: false, siteIds: [...direct] };
  }

  private async assertReadAuthority(
    actor: ActorContext,
    companyId: string,
    siteId: string,
  ): Promise<void> {
    await this.authorizer.assertPermission(
      actor.actorId,
      PERM_MACHINE_READ,
      siteTarget(companyId, siteId),
    );
  }

  // ------------------------------------------------------------------
  // Validation helpers
  // ------------------------------------------------------------------
  private async siteOr404(companyId: string, siteId: string) {
    const site = await this.prisma.site.findFirst({
      where: { id: siteId, companyId },
      select: {
        id: true,
        projectId: true,
        timezone: true,
        status: true,
        project: { select: { timezone: true, headOfficeId: true } },
      },
    });
    if (site === null) throw new MachineryEntityNotFoundError('SITE');
    return site;
  }

  /** Shape-validate the machine selection; returns nothing — throws on the
   *  first issue. Mode-exclusive fields are enforced strictly. */
  private validateSelectionShape(sel: MachineSelectionInput): void {
    if (!['MACHINE_LIST', 'CATEGORY', 'ALL_IN_SITE'].includes(sel.mode)) {
      fail('machineSelection.mode', 'must be MACHINE_LIST, CATEGORY, or ALL_IN_SITE');
    }
    if (typeof sel.includeFutureMachines !== 'boolean') {
      fail('machineSelection.includeFutureMachines', 'required — true or false, never defaulted');
    }
    if (sel.mode === 'MACHINE_LIST') {
      const ids = sel.machineIds ?? [];
      if (ids.length === 0)
        fail('machineSelection.machineIds', 'MACHINE_LIST requires a non-empty machineIds array');
      if (ids.length > 500) fail('machineSelection.machineIds', 'at most 500 machines per plan');
      if (new Set(ids).size !== ids.length)
        fail('machineSelection.machineIds', 'duplicates are not allowed');
      if ((sel.categoryIds ?? []).length > 0) {
        fail('machineSelection.categoryIds', 'MACHINE_LIST cannot carry categoryIds');
      }
    } else if (sel.mode === 'CATEGORY') {
      const ids = sel.categoryIds ?? [];
      if (ids.length === 0)
        fail('machineSelection.categoryIds', 'CATEGORY requires a non-empty categoryIds array');
      if (ids.length > 50) fail('machineSelection.categoryIds', 'at most 50 categories per plan');
      if (new Set(ids).size !== ids.length)
        fail('machineSelection.categoryIds', 'duplicates are not allowed');
      if ((sel.machineIds ?? []).length > 0) {
        fail('machineSelection.machineIds', 'CATEGORY cannot carry machineIds');
      }
    } else {
      if ((sel.machineIds ?? []).length > 0 || (sel.categoryIds ?? []).length > 0) {
        fail('machineSelection', 'ALL_IN_SITE cannot carry machineIds or categoryIds');
      }
    }
  }

  /** Referential validation of the selection: machines exist in company, at
   *  this site, REGISTERED; categories exist and are usable at the location
   *  (same binding as machine onboarding). */
  private async validateSelectionRefs(
    companyId: string,
    site: { id: string; projectId: string },
    sel: MachineSelectionInput,
  ): Promise<void> {
    if (sel.mode === 'MACHINE_LIST') {
      const machines = await this.prisma.machine.findMany({
        where: { id: { in: sel.machineIds ?? [] }, companyId },
        select: { id: true, siteId: true, status: true },
      });
      const byId = new Map(machines.map((m) => [m.id, m]));
      for (const id of sel.machineIds ?? []) {
        const m = byId.get(id);
        if (m === undefined)
          fail('machineSelection.machineIds', `machine ${id} does not exist in this company`);
        if (m.siteId !== site.id) {
          fail(
            'machineSelection.machineIds',
            `machine ${id} does not belong to the plan's site — cross-site selection is never allowed`,
          );
        }
        if (m.status !== 'REGISTERED') {
          fail(
            'machineSelection.machineIds',
            `machine ${id} is ${m.status} — only REGISTERED machines can be scheduled`,
          );
        }
      }
    } else if (sel.mode === 'CATEGORY') {
      const categories = await this.prisma.machineryCategory.findMany({
        where: { id: { in: sel.categoryIds ?? [] }, companyId },
        select: {
          id: true,
          originType: true,
          originProjectId: true,
          originSiteId: true,
          status: true,
        },
      });
      const byId = new Map(categories.map((c) => [c.id, c]));
      for (const id of sel.categoryIds ?? []) {
        const c = byId.get(id);
        if (c === undefined)
          fail('machineSelection.categoryIds', `category ${id} does not exist in this company`);
        if (c.status !== 'PUBLISHED') {
          fail(
            'machineSelection.categoryIds',
            `category ${id} is ${c.status} — only PUBLISHED categories can drive a selection`,
          );
        }
        await this.categoryUsabilityProbe(
          companyId,
          {
            id: c.id,
            originType: c.originType,
            originProjectId: c.originProjectId,
            originSiteId: c.originSiteId,
          },
          { projectId: site.projectId, siteId: site.id },
        );
      }
    }
  }

  /** Resolve the CURRENT machine set of a selection — REGISTERED machines at
   *  the plan's site. Used for validation, compliance evaluation, backing
   *  departments, and the includeFutureMachines=false freeze. */
  private async resolveSelectionMachines(
    companyId: string,
    siteId: string,
    sel: MachineSelectionInput,
  ): Promise<{ id: string; departmentId: string }[]> {
    if (sel.mode === 'MACHINE_LIST') {
      return this.prisma.machine.findMany({
        where: { id: { in: sel.machineIds ?? [] }, companyId, status: 'REGISTERED' },
        select: { id: true, departmentId: true },
      });
    }
    if (sel.mode === 'CATEGORY') {
      return this.prisma.machine.findMany({
        where: {
          companyId,
          siteId,
          status: 'REGISTERED',
          categoryId: { in: sel.categoryIds ?? [] },
        },
        select: { id: true, departmentId: true },
      });
    }
    return this.prisma.machine.findMany({
      where: { companyId, siteId, status: 'REGISTERED' },
      select: { id: true, departmentId: true },
    });
  }

  /** Assignment validation mirroring B1 createTask exactly: ACTIVE performing
   *  department whose scope covers the site; EMPLOYEE/EMPLOYEE_SET members
   *  exist, ACTIVE, principal-linked, and hold genuine active membership at
   *  the performing department. Authority is never granted by assignment —
   *  use-time eligibility revalidation stays authoritative. */
  private async validateAssignmentRule(
    companyId: string,
    site: { id: string; projectId: string; project: { headOfficeId: string | null } },
    rule: AssignmentRuleInput,
  ): Promise<void> {
    if (!['DEPARTMENT', 'EMPLOYEE', 'EMPLOYEE_SET'].includes(rule.mode)) {
      fail('assignmentRule.mode', 'must be DEPARTMENT, EMPLOYEE, or EMPLOYEE_SET');
    }
    if (rule.departmentId === undefined) {
      fail('assignmentRule.departmentId', 'required — the performing department');
    }
    const deptId = rule.departmentId;
    const dept = await this.prisma.department.findFirst({
      where: { id: deptId, companyId },
      select: {
        id: true,
        status: true,
        scopeType: true,
        baseHeadOfficeId: true,
        projectId: true,
        siteId: true,
      },
    });
    if (dept === null)
      fail('assignmentRule.departmentId', 'must reference a department in this company');
    if (dept.status !== 'ACTIVE') {
      fail('assignmentRule.departmentId', 'must be an ACTIVE department');
    }
    const covers =
      dept.scopeType === 'COMPANY'
        ? true
        : dept.scopeType === 'HEAD_OFFICE'
          ? dept.baseHeadOfficeId !== null && dept.baseHeadOfficeId === site.project.headOfficeId
          : dept.scopeType === 'PROJECT'
            ? dept.projectId === site.projectId
            : dept.siteId === site.id;
    if (!covers) {
      fail(
        'assignmentRule.departmentId',
        'the performing department scope does not cover this site — work is never assigned across the site boundary',
      );
    }

    const memberIds: { employeeId: string; label: string }[] = [];
    if (rule.mode === 'DEPARTMENT') {
      if (rule.employeeId !== undefined || rule.leadEmployeeId !== undefined) {
        fail('assignmentRule', 'DEPARTMENT mode cannot carry employee references');
      }
      if ((rule.contributorEmployeeIds ?? []).length > 0) {
        fail('assignmentRule.contributorEmployeeIds', 'DEPARTMENT mode cannot carry contributors');
      }
    } else if (rule.mode === 'EMPLOYEE') {
      if (rule.employeeId === undefined)
        fail('assignmentRule.employeeId', 'required for EMPLOYEE mode');
      if (rule.leadEmployeeId !== undefined) {
        fail('assignmentRule.leadEmployeeId', 'EMPLOYEE mode uses employeeId, not leadEmployeeId');
      }
      if ((rule.contributorEmployeeIds ?? []).length > 0) {
        fail(
          'assignmentRule.contributorEmployeeIds',
          'EMPLOYEE mode is a single inspector — use EMPLOYEE_SET for a crew',
        );
      }
      memberIds.push({ employeeId: rule.employeeId ?? '', label: 'employeeId' });
    } else {
      if (rule.employeeId !== undefined) {
        fail('assignmentRule.employeeId', 'EMPLOYEE_SET uses leadEmployeeId, not employeeId');
      }
      if (rule.leadEmployeeId === undefined) {
        fail('assignmentRule.leadEmployeeId', 'EMPLOYEE_SET requires an explicit lead');
      }
      const contributors = rule.contributorEmployeeIds ?? [];
      if (contributors.length === 0) {
        fail(
          'assignmentRule.contributorEmployeeIds',
          'EMPLOYEE_SET requires at least one contributor — use EMPLOYEE for a single inspector',
        );
      }
      if (contributors.includes(rule.leadEmployeeId ?? '')) {
        fail('assignmentRule.contributorEmployeeIds', 'the lead cannot also be a contributor');
      }
      if (new Set(contributors).size !== contributors.length) {
        fail('assignmentRule.contributorEmployeeIds', 'duplicates are not allowed');
      }
      memberIds.push({ employeeId: rule.leadEmployeeId ?? '', label: 'leadEmployeeId' });
      for (const id of contributors)
        memberIds.push({ employeeId: id, label: 'contributorEmployeeIds' });
    }

    const now = new Date();
    for (const m of memberIds) {
      const emp = await this.prisma.employee.findFirst({
        where: { id: m.employeeId, companyId },
        select: { id: true, status: true, principalId: true },
      });
      if (emp === null)
        fail(
          `assignmentRule.${m.label}`,
          `employee ${m.employeeId} does not exist in this company`,
        );
      if (emp.status !== 'ACTIVE') {
        fail(
          `assignmentRule.${m.label}`,
          `employee ${m.employeeId} is ${emp.status} — only ACTIVE employees can be assigned`,
        );
      }
      if (emp.principalId === null) {
        fail(
          `assignmentRule.${m.label}`,
          `employee ${m.employeeId} has no linked principal — they cannot receive work`,
        );
      }
      const membership = await this.prisma.departmentMembership.findFirst({
        where: {
          companyId,
          employeeId: m.employeeId,
          departmentId: deptId,
          startedAt: { lte: now },
          OR: [{ endedAt: null }, { endedAt: { gt: now } }],
        },
        select: { id: true },
      });
      if (membership === null) {
        fail(
          'assignmentRule.departmentId',
          `employee ${m.employeeId} has no active membership at the performing department — assign their genuine department`,
        );
      }
    }
  }

  private validateReminderPolicy(policy: ReminderPolicyInput): void {
    const offsets = (policy.offsetsMinutes as number[] | undefined) ?? [];
    if (!Array.isArray(offsets) || offsets.length > 5) {
      fail('reminderPolicy.offsetsMinutes', 'at most 5 advance reminder offsets');
    }
    for (const o of offsets) {
      if (typeof o !== 'number' || !Number.isInteger(o) || o < 1 || o > 10080) {
        fail('reminderPolicy.offsetsMinutes', 'offsets must be integers in 1..10080 minutes');
      }
    }
    if (new Set(offsets).size !== offsets.length) {
      fail('reminderPolicy.offsetsMinutes', 'duplicates are not allowed');
    }
    const ov = policy.overdueReminders as ReminderPolicyInput['overdueReminders'] | undefined;
    if (ov === undefined || typeof ov.enabled !== 'boolean') {
      fail('reminderPolicy.overdueReminders.enabled', 'required — true or false');
    }
    if (ov.enabled) {
      const im = ov.intervalMinutes;
      if (typeof im !== 'number' || !Number.isInteger(im) || im < 30 || im > 10080) {
        fail(
          'reminderPolicy.overdueReminders.intervalMinutes',
          'required when enabled — integer in 30..10080 minutes',
        );
      }
      const mc = ov.maxCount;
      if (typeof mc !== 'number' || !Number.isInteger(mc) || mc < 1 || mc > 20) {
        fail(
          'reminderPolicy.overdueReminders.maxCount',
          'required when enabled — integer in 1..20 (reminder count is bounded; the task itself never expires)',
        );
      }
    } else if (ov.intervalMinutes !== undefined || ov.maxCount !== undefined) {
      fail(
        'reminderPolicy.overdueReminders',
        'disabled overdue reminders cannot carry interval/maxCount',
      );
    }
    const esc = policy.escalation as ReminderPolicyInput['escalation'] | undefined;
    if (esc === undefined || typeof esc.enabled !== 'boolean') {
      fail('reminderPolicy.escalation.enabled', 'required — true or false');
    }
    if (esc.enabled) {
      const am = esc.afterMinutesOverdue;
      if (typeof am !== 'number' || !Number.isInteger(am) || am < 1 || am > 10080) {
        fail(
          'reminderPolicy.escalation.afterMinutesOverdue',
          'required when enabled — integer in 1..10080 minutes',
        );
      }
      if (
        !['PLAN_OWNER', 'PI_PD_IN_SCOPE', 'EXPLICIT_PRINCIPALS'].includes(esc.recipientRule ?? '')
      ) {
        fail(
          'reminderPolicy.escalation.recipientRule',
          'must be PLAN_OWNER, PI_PD_IN_SCOPE, or EXPLICIT_PRINCIPALS',
        );
      }
      if (esc.recipientRule === 'EXPLICIT_PRINCIPALS') {
        const ids = esc.explicitPrincipalIds ?? [];
        if (ids.length === 0)
          fail(
            'reminderPolicy.escalation.explicitPrincipalIds',
            'EXPLICIT_PRINCIPALS requires a non-empty recipient list',
          );
        if (ids.length > 10)
          fail('reminderPolicy.escalation.explicitPrincipalIds', 'at most 10 recipients');
        if (new Set(ids).size !== ids.length)
          fail('reminderPolicy.escalation.explicitPrincipalIds', 'duplicates are not allowed');
      } else if ((esc.explicitPrincipalIds ?? []).length > 0) {
        fail(
          'reminderPolicy.escalation.explicitPrincipalIds',
          'only EXPLICIT_PRINCIPALS may carry explicit recipients',
        );
      }
    } else if (
      esc.afterMinutesOverdue !== undefined ||
      esc.recipientRule !== undefined ||
      (esc.explicitPrincipalIds ?? []).length > 0
    ) {
      fail('reminderPolicy.escalation', 'disabled escalation cannot carry timing or recipients');
    }
  }

  private async validateEscalationPrincipals(
    companyId: string,
    policy: ReminderPolicyInput,
  ): Promise<void> {
    if (!policy.escalation.enabled || policy.escalation.recipientRule !== 'EXPLICIT_PRINCIPALS') {
      return;
    }
    for (const pid of policy.escalation.explicitPrincipalIds ?? []) {
      // Same-company identity: the recipient must be an ACTIVE employee of
      // this company — authorization itself is re-resolved live at send time.
      const emp = await this.prisma.employee.findFirst({
        where: { companyId, principalId: pid, status: 'ACTIVE' },
        select: { id: true },
      });
      if (emp === null) {
        fail(
          'reminderPolicy.escalation.explicitPrincipalIds',
          `principal ${pid} is not an ACTIVE employee of this company`,
        );
      }
    }
  }

  // ------------------------------------------------------------------
  // Mandatory-interval compliance — published templates resolving for the
  // machine set. Rejected violations; unsupported kinds reported explicitly.
  // ------------------------------------------------------------------
  async evaluateCompliance(
    companyId: string,
    machineIds: string[],
    purpose: HealthPurpose,
    schedule: Parameters<typeof maxGapDays>[0],
  ): Promise<PlanComplianceEvaluation> {
    // Resolution never consults the authorizer for machine-local composition —
    // the full authorizer is passed structurally for interface completeness.
    const resolution = new MachineHealthResolution(this.prisma, this.authorizer);
    const gap = maxGapDays(schedule);
    const violations: PlanComplianceEvaluation['mandatory']['violations'] = [];
    const unsupported = new Map<
      string,
      {
        templateKey: string | null;
        templateId: string;
        machineIds: Set<string>;
        kinds: Set<'METER_BASED' | 'TRIGGER_BASED' | 'AGE_BANDED'>;
      }
    >();
    const checklistGaps: PlanComplianceEvaluation['checklistGaps'] = [];

    for (const machineId of machineIds) {
      const res = await resolution.resolveChecklist(companyId, machineId, purpose);
      if (res.status !== 'RESOLVED') {
        checklistGaps.push({
          machineId,
          reason: `${res.status}: ${res.gapReason ?? 'no published checklist resolves for this purpose'}`,
        });
        continue;
      }
      const templateIds = [...new Set(res.items.map((i) => i.originTemplateId))].filter(
        (id) => id !== 'override',
      );
      if (templateIds.length === 0) continue;
      const templates = await this.prisma.machineChecklistTemplate.findMany({
        where: { id: { in: templateIds }, companyId },
        select: { id: true, key: true, currentVersionId: true },
      });
      // Recurrence is read from the PUBLISHED VERSION (versioned atomically at
      // publication) — never the template row, whose recurrenceJson is the
      // working draft an unpublished edit can mutate. Mandatory evaluation
      // binds exactly what inspectors will be held to.
      const versionIds = templates
        .map((t) => t.currentVersionId)
        .filter((v): v is string => v !== null);
      const versions = await this.prisma.machineChecklistTemplateVersion.findMany({
        where: { companyId, id: { in: versionIds } },
        select: { id: true, recurrenceJson: true },
      });
      const recurrenceByVersionId = new Map<string, unknown>(
        versions.map((v) => [v.id, v.recurrenceJson]),
      );
      for (const t of templates) {
        const recRaw: unknown =
          t.currentVersionId !== null ? recurrenceByVersionId.get(t.currentVersionId) : null;
        if (recRaw === null || recRaw === undefined || typeof recRaw !== 'object') continue;
        const rec = recRaw as Record<string, unknown>;
        // Calendar-mandatory: published intervalDays. The plan's maximum gap
        // must never exceed it — no acknowledgment bypass exists.
        if (typeof rec.intervalDays === 'number' && gap !== null && gap > rec.intervalDays) {
          violations.push({
            templateKey: t.key,
            machineId,
            requiredMaxGapDays: rec.intervalDays,
            planMaxGapDays: gap,
          });
        }
        // Unsupported-by-calendar kinds — reported, never claimed satisfied.
        const kinds = new Set<'METER_BASED' | 'TRIGGER_BASED' | 'AGE_BANDED'>();
        if (typeof rec.intervalHours === 'number') kinds.add('METER_BASED');
        if (Array.isArray(rec.triggers) && rec.triggers.length > 0) kinds.add('TRIGGER_BASED');
        if (Array.isArray(rec.ageBands) && rec.ageBands.length > 0) kinds.add('AGE_BANDED');
        if (kinds.size > 0) {
          const entry = unsupported.get(t.id) ?? {
            templateKey: t.key,
            templateId: t.id,
            machineIds: new Set<string>(),
            kinds: new Set<'METER_BASED' | 'TRIGGER_BASED' | 'AGE_BANDED'>(),
          };
          entry.machineIds.add(machineId);
          for (const k of kinds) entry.kinds.add(k);
          unsupported.set(t.id, entry);
        }
      }
    }

    return {
      mandatory: {
        status:
          machineIds.length === 0
            ? 'NOT_EVALUABLE'
            : violations.length > 0
              ? 'VIOLATION'
              : 'COMPLIANT',
        violations,
        planMaxGapDays: gap,
      },
      unsupported: [...unsupported.values()].map((u) => ({
        templateKey: u.templateKey,
        templateId: u.templateId,
        machineIds: [...u.machineIds],
        kinds: [...u.kinds],
      })),
      checklistGaps,
      selectionEmpty: machineIds.length === 0,
    };
  }

  private assertComplianceAllowsActivation(evaln: PlanComplianceEvaluation): void {
    if (evaln.mandatory.status === 'VIOLATION') {
      const v = evaln.mandatory.violations[0];
      throw new MachineryValidationError(
        'schedule',
        `the plan's maximum gap of ${v?.planMaxGapDays ?? '?'} days exceeds the mandatory interval of ${v?.requiredMaxGapDays ?? '?'} days` +
          ` (template ${v?.templateKey ?? '?'} on machine ${v?.machineId ?? '?'}) — calendar scheduling can never weaken a published mandatory interval`,
      );
    }
  }

  // ------------------------------------------------------------------
  // Snapshot construction
  // ------------------------------------------------------------------
  private buildSnapshot(params: {
    siteId: string;
    projectId: string;
    timezone: string;
    purpose: string;
    machineSelection: MachineSelectionInput;
    frozenMachineIds: string[] | null;
    schedule: CreatePlanInput['schedule'];
    assignmentRule: AssignmentRuleInput;
    reminderPolicy: ReminderPolicyInput;
  }): PlanSnapshot {
    return {
      siteId: params.siteId,
      projectId: params.projectId,
      timezone: params.timezone,
      purpose: params.purpose as PlanSnapshot['purpose'],
      machineSelection: params.machineSelection,
      frozenMachineIds: params.frozenMachineIds,
      schedule: params.schedule,
      assignmentRule: params.assignmentRule,
      reminderPolicy: params.reminderPolicy,
    };
  }

  // ------------------------------------------------------------------
  // CRUD + lifecycle
  // ------------------------------------------------------------------
  async createPlan(
    actor: ActorContext,
    companyId: string,
    input: CreatePlanInput,
  ): Promise<{ plan: unknown; idempotent: boolean }> {
    if (
      typeof input.idempotencyKey !== 'string' ||
      input.idempotencyKey.length < 8 ||
      input.idempotencyKey.length > 80
    ) {
      fail('idempotencyKey', 'must be 8-80 characters');
    }
    if (
      typeof input.name !== 'string' ||
      input.name.trim().length === 0 ||
      input.name.length > 200
    ) {
      fail('name', 'required — 1..200 characters');
    }
    if (!PLAN_PURPOSES.includes(input.purpose)) {
      fail(
        'purpose',
        `must be one of ${PLAN_PURPOSES.join('/')} — INITIAL_RECEIPT is system-triggered, never planned`,
      );
    }
    const shapeIssue = validateScheduleShape(input.schedule);
    if (shapeIssue !== null) fail(`schedule.${shapeIssue.field}`, shapeIssue.message);
    this.validateSelectionShape(input.machineSelection);
    this.validateReminderPolicy(input.reminderPolicy);

    const site = await this.siteOr404(companyId, input.siteId);
    // Scope authorization precedes referential validation — out-of-scope
    // actors receive 403 without learning anything about the site's content.
    await this.assertApiPermission(actor, companyId, site.id);
    await this.validateSelectionRefs(companyId, site, input.machineSelection);
    await this.validateAssignmentRule(companyId, site, input.assignmentRule);
    await this.validateEscalationPrincipals(companyId, input.reminderPolicy);

    // Timezone derived server-side from the site chain — never client input.
    const timezone = site.timezone ?? site.project.timezone;
    assertTimezoneInput(timezone);

    const machines = await this.resolveSelectionMachines(
      companyId,
      site.id,
      input.machineSelection,
    );
    const backingDepartments = [...new Set(machines.map((m) => m.departmentId))];
    await this.assertWriteAuthority(actor, companyId, site, backingDepartments);

    // Mandatory interval enforcement at creation — no bypass.
    const compliance = await this.evaluateCompliance(
      companyId,
      machines.map((m) => m.id),
      input.purpose,
      input.schedule,
    );
    this.assertComplianceAllowsActivation(compliance);

    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.machineInspectionPlan.findFirst({
        where: { companyId, idempotencyKey: input.idempotencyKey },
      });
      if (existing !== null) {
        if (existing.name !== input.name.trim() || existing.siteId !== site.id) {
          throw new MachineryConflictError(
            'idempotency key was already used with a different payload',
          );
        }
        return { plan: existing, idempotent: true };
      }

      // MACHINE_LIST snapshots the verbatim configured list — never the
      // REGISTERED-filtered resolution: a machine retired later stays in the
      // recorded selection and is handled by materialization-time skip
      // semantics, never silently erased from the plan's obligations.
      const frozenMachineIds =
        input.machineSelection.mode === 'MACHINE_LIST'
          ? [...(input.machineSelection.machineIds ?? [])].sort()
          : null; // re-evaluating modes freeze at activation, never while DRAFT
      const revision = 1;
      const snapshot = this.buildSnapshot({
        siteId: site.id,
        projectId: site.projectId,
        timezone,
        purpose: input.purpose,
        machineSelection: input.machineSelection,
        frozenMachineIds,
        schedule: input.schedule,
        assignmentRule: input.assignmentRule,
        reminderPolicy: input.reminderPolicy,
      });
      const plan = await tx.machineInspectionPlan.create({
        data: {
          companyId,
          name: input.name.trim(),
          purpose: input.purpose,
          siteId: site.id,
          projectId: site.projectId,
          status: 'DRAFT',
          currentRevision: revision,
          idempotencyKey: input.idempotencyKey,
          createdByPrincipalId: actor.actorId,
        },
      });
      await tx.machineInspectionPlanRevision.create({
        data: {
          companyId,
          planId: plan.id,
          revision,
          snapshotJson: snapshot as unknown as Prisma.InputJsonValue,
          effectiveFrom: new Date(),
          createdByPrincipalId: actor.actorId,
        },
      });
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_INSPECTION_PLAN_CREATED',
          entityType: 'MACHINE_INSPECTION_PLAN',
          entityId: plan.id,
          statusAfter: 'DRAFT',
        }) as never,
      });
      return { plan, idempotent: false };
    });
  }

  private async planOr404(companyId: string, planId: string) {
    const plan = await this.prisma.machineInspectionPlan.findFirst({
      where: { id: planId, companyId },
    });
    if (plan === null) throw new MachineryEntityNotFoundError('MACHINE_INSPECTION_PLAN');
    return plan;
  }

  private async currentSnapshot(companyId: string, plan: { id: string; currentRevision: number }) {
    const rev = await this.prisma.machineInspectionPlanRevision.findFirst({
      where: { companyId, planId: plan.id, revision: plan.currentRevision },
    });
    if (rev === null) {
      throw new MachineryConflictError(
        'plan revision history is inconsistent — current revision missing',
      );
    }
    return rev;
  }

  /** Apply configuration edits — every config-affecting mutation writes a new
   *  immutable revision. ACTIVE plans are revalidated end-to-end: a violating
   *  edit is rejected outright, never partially applied. */
  async editPlan(
    actor: ActorContext,
    companyId: string,
    planId: string,
    input: EditPlanInput,
  ): Promise<{ plan: unknown; supersession?: SupersessionReport | undefined }> {
    const plan = await this.planOr404(companyId, planId);
    await this.assertApiPermission(actor, companyId, plan.siteId);
    if (plan.status === 'RETIRED') {
      throw new MachineryConflictError('a RETIRED plan is terminal — it can never be edited');
    }
    if (input.expectedVersion !== plan.version) {
      throw new MachineryVersionConflictError();
    }
    const revRow = await this.currentSnapshot(companyId, plan);
    const snap = revRow.snapshotJson as unknown as PlanSnapshot;

    const nextSelection = input.machineSelection ?? snap.machineSelection;
    const nextSchedule = input.schedule ?? snap.schedule;
    const nextAssignment = input.assignmentRule ?? snap.assignmentRule;
    const nextReminders = input.reminderPolicy ?? snap.reminderPolicy;
    const nextTimezone = input.timezone ?? snap.timezone;
    const nextName = input.name?.trim() ?? plan.name;

    if (input.name !== undefined && (input.name.trim().length === 0 || input.name.length > 200)) {
      fail('name', 'must be 1..200 characters');
    }
    const shapeIssue = validateScheduleShape(nextSchedule);
    if (shapeIssue !== null) fail(`schedule.${shapeIssue.field}`, shapeIssue.message);
    this.validateSelectionShape(nextSelection);
    this.validateReminderPolicy(nextReminders);
    assertTimezoneInput(nextTimezone);
    // Timezone edits are versioned in the immutable revision and apply
    // forward-only: already-materialized occurrences are never touched (B2-1
    // materializes nothing, so the forward-only invariant is structural here).

    const site = await this.siteOr404(companyId, snap.siteId);
    if (input.machineSelection !== undefined) {
      await this.validateSelectionRefs(companyId, site, nextSelection);
    }
    if (input.assignmentRule !== undefined) {
      await this.validateAssignmentRule(companyId, site, nextAssignment);
    }
    if (input.reminderPolicy !== undefined) {
      await this.validateEscalationPrincipals(companyId, nextReminders);
    }

    const machines = await this.resolveSelectionMachines(companyId, site.id, nextSelection);
    const backingDepartments = [...new Set(machines.map((m) => m.departmentId))];
    await this.assertWriteAuthority(actor, companyId, site, backingDepartments);

    // Mandatory-interval revalidation on relevant edits — always evaluated;
    // violating edits are rejected regardless of plan status.
    const compliance = await this.evaluateCompliance(
      companyId,
      machines.map((m) => m.id),
      snap.purpose,
      nextSchedule,
    );
    this.assertComplianceAllowsActivation(compliance);

    // Freeze semantics: the recorded initial selection changes ONLY when the
    // selection itself is being edited on a live (non-DRAFT) plan. Edits to
    // any other configuration dimension carry the recorded set over verbatim —
    // a reminder-policy edit must never silently re-resolve the fleet.
    const selectionEdited = input.machineSelection !== undefined;
    const frozenMachineIds =
      nextSelection.mode === 'MACHINE_LIST'
        ? [...(nextSelection.machineIds ?? [])].sort()
        : !nextSelection.includeFutureMachines && plan.status !== 'DRAFT'
          ? selectionEdited
            ? machines.map((m) => m.id).sort()
            : snap.frozenMachineIds
          : null;

    const nextSnapshot = this.buildSnapshot({
      siteId: snap.siteId,
      projectId: snap.projectId,
      timezone: nextTimezone,
      purpose: snap.purpose,
      machineSelection: nextSelection,
      frozenMachineIds,
      schedule: nextSchedule,
      assignmentRule: nextAssignment,
      reminderPolicy: nextReminders,
    });

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.machineInspectionPlan.updateMany({
        where: { id: plan.id, companyId, version: input.expectedVersion },
        data: {
          name: nextName,
          currentRevision: plan.currentRevision + 1,
          version: { increment: 1 },
        },
      });
      if (updated.count === 0) {
        throw new MachineryVersionConflictError();
      }
      const revisionRow = await tx.machineInspectionPlanRevision.create({
        data: {
          companyId,
          planId: plan.id,
          revision: plan.currentRevision + 1,
          snapshotJson: nextSnapshot as unknown as Prisma.InputJsonValue,
          effectiveFrom: new Date(),
          changeReason: input.changeReason ?? null,
          createdByPrincipalId: actor.actorId,
        },
      });
      // Edit supersession (B2-2): execution-affecting edits reconstitute
      // ONLY eligible untouched future occurrences — anything with a
      // claimant, draft, submission, or started work is preserved verbatim.
      const executionAffecting =
        canonicalJson(snap.schedule) !== canonicalJson(nextSnapshot.schedule) ||
        snap.timezone !== nextSnapshot.timezone ||
        canonicalJson(snap.machineSelection) !== canonicalJson(nextSnapshot.machineSelection) ||
        canonicalJson(snap.assignmentRule) !== canonicalJson(nextSnapshot.assignmentRule);
      let supersession: SupersessionReport | undefined;
      if (executionAffecting && (plan.status === 'ACTIVE' || plan.status === 'PAUSED')) {
        supersession = await this.supersedeEligibleFutureOccurrences(tx, actor, companyId, {
          planId: plan.id,
          newRevisionId: revisionRow.id,
          newSnapshot: nextSnapshot,
        });
      }
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_INSPECTION_PLAN_EDITED',
          entityType: 'MACHINE_INSPECTION_PLAN',
          entityId: plan.id,
          changedFields: {
            revision: { before: plan.currentRevision, after: plan.currentRevision + 1 },
          },
        }) as never,
      });
      return {
        plan: await tx.machineInspectionPlan.findFirstOrThrow({
          where: { id: plan.id, companyId },
        }),
        supersession,
      };
    });
  }

  /** Edit supersession — the ONLY replacement path in the system. For each
   *  future live occurrence of the plan: when every fanned-out task is
   *  untouched (no claimant, no draft, no submission — born-assignment alone
   *  does not count as a claim), the obligation is reconstituted under the
   *  new revision through transactional supersede-and-insert lineage. A
   *  cycle the revised schedule no longer carries is cancelled outright.
   *  Anything with recorded work is preserved untouched — edits never
   *  rewrite in-progress obligations. */
  private async supersedeEligibleFutureOccurrences(
    tx: Prisma.TransactionClient,
    actor: ActorContext,
    companyId: string,
    params: {
      planId: string;
      newRevisionId: string;
      newSnapshot: PlanSnapshot;
    },
  ): Promise<SupersessionReport> {
    const now = new Date();
    const report: SupersessionReport = {
      replaced: [],
      cancelled: [],
      preservedTouchedOccurrences: 0,
    };
    const occurrences = await tx.machineInspectionOccurrence.findMany({
      where: {
        companyId,
        planId: params.planId,
        status: { in: ['PENDING', 'MATERIALIZED'] },
        dueAtUtc: { gt: now },
      },
      orderBy: { occurrenceDate: 'asc' },
    });
    for (const occ of occurrences) {
      // ---- Serialization with fan-out and claim/start (B2-2 hardening) ----
      // Lock ordering is consistent everywhere: occurrence row BEFORE task
      // rows, never the reverse. Fan-out batches lock the same occurrence
      // row; B1 claim/start take row locks on the task itself. A concurrent
      // claim either commits before our lock (and becomes visible to the
      // post-lock re-read) or blocks behind the edit transaction and then
      // fails cleanly against the cancelled status/version.
      const lockedRows = await tx.$queryRaw<{ id: string; status: string }[]>`
        SELECT "id", "status" FROM "MachineInspectionOccurrence"
        WHERE "id" = ${occ.id}::uuid AND "companyId" = ${companyId}::uuid
        FOR UPDATE`;
      const locked = lockedRows[0];
      // Revalidate inside the protected transaction: the occurrence may have
      // been superseded/cancelled/completed by an overlapping edit or worker
      // between the candidate read and the lock acquisition.
      if (
        locked === undefined ||
        (locked.status !== 'PENDING' && locked.status !== 'MATERIALIZED')
      ) {
        continue;
      }

      const taskRows = await tx.machineInspectionTask.findMany({
        where: { companyId, occurrenceId: occ.id },
        select: { id: true },
        orderBy: { id: 'asc' },
      });
      if (taskRows.length > 0) {
        // Lock every task row in deterministic id order BEFORE evaluating —
        // after this point no claim/start can commit invisibly: either it
        // already committed (visible to the re-read below) or it blocks
        // behind this transaction and fails cleanly after our cancellation.
        await tx.$executeRaw`SELECT "id" FROM "MachineInspectionTask"
          WHERE "companyId" = ${companyId}::uuid AND "occurrenceId" = ${occ.id}::uuid
          ORDER BY "id" FOR UPDATE`;
      }
      // Post-lock consistent re-read: statuses, members, and work events as
      // they actually are NOW — never the stale pre-lock snapshot.
      const tasks = await tx.machineInspectionTask.findMany({
        where: { companyId, occurrenceId: occ.id },
        select: { id: true, status: true, reportId: true, machineId: true, version: true },
      });
      let touched = false;
      if (tasks.length > 0) {
        const taskIds = tasks.map((t) => t.id);
        const workEvents = await tx.machineInspectionTaskEvent.findMany({
          where: { companyId, taskId: { in: taskIds }, type: { in: ['CLAIMED', 'STARTED'] } },
          select: { taskId: true },
          take: 1,
        });
        touched =
          workEvents.length > 0 ||
          tasks.some(
            (t) => t.reportId !== null || !(t.status === 'OPEN' || t.status === 'ASSIGNED'),
          );
      }
      if (touched) {
        report.preservedTouchedOccurrences += 1;
        continue;
      }

      const stillCycle = isCycleDate(params.newSnapshot.schedule, occ.occurrenceDate);
      // Cancel every untouched task — the plan revision is the cause, and
      // the cancellation is explicit, audited, and notified (never silent).
      // The predicate is restricted to genuinely-untouched statuses:
      // IN_PROGRESS/RETURNED/AWAITING_REVIEW are started work and never
      // cancel through this path no matter what the pre-lock read believed.
      // Every side effect is conditional on the guarded update landing —
      // a zero-row cancellation emits NO event, audit, or notification.
      for (const task of tasks) {
        const cancelled = await tx.machineInspectionTask.updateMany({
          where: {
            id: task.id,
            companyId,
            status: { in: ['OPEN', 'ASSIGNED', 'ESCALATED_UNASSIGNED'] },
          },
          data: { status: 'CANCELLED', version: { increment: 1 } },
        });
        if (cancelled.count === 0) continue;
        // B2-3 suppression: supersession-cancellation terminates the
        // reminder cadence atomically — only inside the genuinely-cancelled
        // branch, so a zero-row cancellation never touches reminder truth.
        await tx.machineInspectionReminder.updateMany({
          where: { companyId, taskId: task.id, status: 'PENDING' },
          data: { status: 'SUPERSEDED' },
        });
        await tx.machineInspectionTaskEvent.create({
          data: {
            companyId,
            taskId: task.id,
            type: 'CANCELLED',
            actorPrincipalId: actor.actorId,
            payload: { reason: 'PLAN_REVISED', occurrenceId: occ.id },
          },
        });
        await tx.auditLog.create({
          data: auditEntry(actor, {
            companyId,
            action: 'MACHINE_INSPECTION_TASK_CANCELLED',
            entityType: 'MACHINE_INSPECTION_TASK',
            entityId: task.id,
            statusAfter: 'CANCELLED',
            metadata: { reason: 'PLAN_REVISED', occurrenceId: occ.id },
          }) as never,
        });
        const members = await tx.machineInspectionTaskMember.findMany({
          where: { companyId, taskId: task.id, active: true },
          select: { employeeId: true },
        });
        if (members.length > 0) {
          const principals = await tx.employee.findMany({
            where: {
              companyId,
              id: { in: members.map((m) => m.employeeId) },
              principalId: { not: null },
            },
            select: { principalId: true },
          });
          const recipientIds = principals.flatMap((e) =>
            e.principalId === null ? [] : [e.principalId],
          );
          if (recipientIds.length > 0) {
            await tx.outboxEvent.create({
              data: {
                companyId,
                eventType: 'MACHINE_INSPECTION_TASK_CANCELLED',
                aggregateType: 'MACHINE_INSPECTION_TASK',
                aggregateId: task.id,
                eventKey: `itask:${task.id}:cancelled:plan-revised`,
                payload: {
                  recipientPrincipalIds: recipientIds.filter((p) => p !== actor.actorId),
                  summary: {
                    machineId: task.machineId,
                    taskId: task.id,
                    purpose: params.newSnapshot.purpose,
                  },
                },
              },
            });
          }
        }
      }

      if (!stillCycle) {
        // The revised schedule no longer carries this cycle — the obligation
        // ceases explicitly, with the cancellation truth preserved.
        await tx.machineInspectionOccurrence.updateMany({
          where: { id: occ.id, companyId, status: { in: ['PENDING', 'MATERIALIZED'] } },
          data: { status: 'CANCELLED' },
        });
        report.cancelled.push({ occurrenceId: occ.id, occurrenceDate: occ.occurrenceDate });
        continue;
      }

      // Transactional supersede-and-insert: the old row leaves the live set
      // before its replacement enters it — the one-live-per-cycle invariant
      // holds at every instant. Lineage identity is the SAME logical cycle.
      const inst = resolveOccurrenceInstants(
        occ.occurrenceDate,
        params.newSnapshot.schedule,
        params.newSnapshot.timezone,
      );
      await tx.machineInspectionOccurrence.updateMany({
        where: { id: occ.id, companyId, status: { in: ['PENDING', 'MATERIALIZED'] } },
        data: { status: 'SUPERSEDED' },
      });
      const replacement = await tx.machineInspectionOccurrence.create({
        data: {
          companyId,
          planId: params.planId,
          planRevisionId: params.newRevisionId,
          occurrenceDate: occ.occurrenceDate,
          lineageNo: occ.lineageNo + 1,
          replacesOccurrenceId: occ.id,
          timezone: params.newSnapshot.timezone,
          dueAtUtc: inst.dueAtUtc,
          deadlineAtUtc: inst.deadlineAtUtc,
          dstAdjustment: inst.dstAdjustment,
          status: 'PENDING',
        },
      });
      report.replaced.push({
        occurrenceId: occ.id,
        replacementOccurrenceId: replacement.id,
        occurrenceDate: occ.occurrenceDate,
      });
    }
    return report;
  }

  /** Lifecycle transition with count-guarded concurrency. activate/pause/
   *  resume/retire share this spine; activation and resume revalidate the
   *  mandatory intervals against live templates before committing. */
  private async transition(
    actor: ActorContext,
    companyId: string,
    planId: string,
    expectedVersion: number,
    from: readonly string[],
    to: 'ACTIVE' | 'PAUSED' | 'RETIRED',
    action: string,
    opts: { freezeOnActivate: boolean },
  ): Promise<{ plan: unknown }> {
    const plan = await this.planOr404(companyId, planId);
    await this.assertApiPermission(actor, companyId, plan.siteId);
    if (!from.includes(plan.status)) {
      throw new MachineryConflictError(
        `cannot ${action} a plan in status ${plan.status} — allowed from: ${from.join('/')}`,
      );
    }
    if (expectedVersion !== plan.version) {
      throw new MachineryVersionConflictError();
    }
    const revRow = await this.currentSnapshot(companyId, plan);
    const snap = revRow.snapshotJson as unknown as PlanSnapshot;
    const site = await this.siteOr404(companyId, snap.siteId);
    // Frozen-selection consistency (B2-2): once a selection is frozen the
    // recorded set is the plan's truth for compliance AND authority —
    // pause/resume and unrelated edits never expand it. Live resolution is
    // only correct before the initial freeze happens (freezeOnActivate).
    const useFrozen = snap.frozenMachineIds !== null && !opts.freezeOnActivate;
    const machines = useFrozen
      ? await this.prisma.machine.findMany({
          where: { companyId, id: { in: snap.frozenMachineIds ?? [] } },
          select: { id: true, departmentId: true },
        })
      : await this.resolveSelectionMachines(companyId, site.id, snap.machineSelection);
    const backingDepartments = [...new Set(machines.map((m) => m.departmentId))];
    await this.assertWriteAuthority(actor, companyId, site, backingDepartments);

    let freeze: string[] | null = null;
    let needsNewRevision = false;
    if (to === 'ACTIVE') {
      // Activation/resume revalidation — templates may have strengthened
      // since the configuration was written. Violations refuse activation.
      const compliance = await this.evaluateCompliance(
        companyId,
        machines.map((m) => m.id),
        snap.purpose,
        snap.schedule,
      );
      this.assertComplianceAllowsActivation(compliance);
      if (
        opts.freezeOnActivate &&
        snap.machineSelection.mode !== 'MACHINE_LIST' &&
        !snap.machineSelection.includeFutureMachines
      ) {
        const frozenNow = machines.map((m) => m.id).sort();
        freeze = frozenNow;
        // A new immutable revision records the freeze when the snapshot does
        // not already carry exactly this set.
        const existing = snap.frozenMachineIds;
        if (existing === null) {
          needsNewRevision = true;
        } else {
          needsNewRevision =
            existing.length !== frozenNow.length || existing.some((id, i) => id !== frozenNow[i]);
        }
      }
    }

    return this.prisma.$transaction(async (tx) => {
      const now = new Date();
      const data: Prisma.MachineInspectionPlanUpdateManyMutationInput = {
        status: to,
        version: { increment: 1 },
      };
      if (needsNewRevision) data.currentRevision = plan.currentRevision + 1;
      // Scheduler cursor + durable pause-period truth (B2-2): activation and
      // resume make the plan immediately examinable; pause/retire withdraw it
      // from scheduling. Pause intervals are durable rows — never inferred
      // later from the plan's current status.
      if (to === 'ACTIVE') {
        data.nextMaterializeAt = now;
        // Activation boundary: the FIRST activation is recorded durably —
        // cycles whose due instant precedes it never become obligations.
        // Resume never rewrites the original boundary.
        if (plan.firstActivatedAt === null) data.firstActivatedAt = now;
      }
      if (to === 'PAUSED' || to === 'RETIRED') data.nextMaterializeAt = null;
      const updated = await tx.machineInspectionPlan.updateMany({
        where: {
          id: plan.id,
          companyId,
          version: expectedVersion,
          status: { in: [...from] as never[] },
        },
        data,
      });
      if (updated.count === 0) {
        throw new MachineryVersionConflictError();
      }
      if (to === 'PAUSED') {
        await tx.machineInspectionPlanPausePeriod.create({
          data: {
            companyId,
            planId: plan.id,
            startedAt: now,
            createdByPrincipalId: actor.actorId,
          },
        });
      }
      if (to === 'ACTIVE' || to === 'RETIRED') {
        // Close any open pause period — resume/retire ends the paused
        // interval exactly here. Bounded by the partial unique index (at
        // most one open period per plan).
        await tx.machineInspectionPlanPausePeriod.updateMany({
          where: { companyId, planId: plan.id, endedAt: null },
          data: { endedAt: now },
        });
      }
      if (needsNewRevision) {
        const nextSnapshot: PlanSnapshot = { ...snap, frozenMachineIds: freeze };
        // The activation freeze is not a forward configuration change — it
        // records activation-time truth for the SAME configuration. No
        // obligation can predate first activation (the activation boundary),
        // so the freeze revision governs every cycle this plan ever owes:
        // its effective window opens at the FIRST revision's boundary, which
        // collapses every pre-activation draft revision's window to empty.
        // Without this, same-activation-date cycles due before the freeze
        // instant would resolve against the pre-freeze snapshot and evaluate
        // a live selection — exactly the frozen-selection violation the
        // freeze exists to prevent.
        const firstRevision = await tx.machineInspectionPlanRevision.findFirst({
          where: { companyId, planId: plan.id },
          orderBy: { revision: 'asc' },
          select: { effectiveFrom: true },
        });
        await tx.machineInspectionPlanRevision.create({
          data: {
            companyId,
            planId: plan.id,
            revision: plan.currentRevision + 1,
            snapshotJson: nextSnapshot as unknown as Prisma.InputJsonValue,
            effectiveFrom: firstRevision?.effectiveFrom ?? new Date(),
            changeReason: `selection frozen at ${action}`,
            createdByPrincipalId: actor.actorId,
          },
        });
      }
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action,
          entityType: 'MACHINE_INSPECTION_PLAN',
          entityId: plan.id,
          statusBefore: plan.status,
          statusAfter: to,
        }) as never,
      });
      return {
        plan: await tx.machineInspectionPlan.findFirstOrThrow({
          where: { id: plan.id, companyId },
        }),
      };
    });
  }

  async activatePlan(
    actor: ActorContext,
    companyId: string,
    planId: string,
    expectedVersion: number,
  ) {
    return this.transition(
      actor,
      companyId,
      planId,
      expectedVersion,
      ['DRAFT'],
      'ACTIVE',
      'MACHINE_INSPECTION_PLAN_ACTIVATED',
      { freezeOnActivate: true },
    );
  }

  async pausePlan(actor: ActorContext, companyId: string, planId: string, expectedVersion: number) {
    return this.transition(
      actor,
      companyId,
      planId,
      expectedVersion,
      ['ACTIVE'],
      'PAUSED',
      'MACHINE_INSPECTION_PLAN_PAUSED',
      { freezeOnActivate: false },
    );
  }

  async resumePlan(
    actor: ActorContext,
    companyId: string,
    planId: string,
    expectedVersion: number,
  ) {
    return this.transition(
      actor,
      companyId,
      planId,
      expectedVersion,
      ['PAUSED'],
      'ACTIVE',
      'MACHINE_INSPECTION_PLAN_RESUMED',
      { freezeOnActivate: false },
    );
  }

  async retirePlan(
    actor: ActorContext,
    companyId: string,
    planId: string,
    expectedVersion: number,
  ) {
    return this.transition(
      actor,
      companyId,
      planId,
      expectedVersion,
      ['DRAFT', 'ACTIVE', 'PAUSED'],
      'RETIRED',
      'MACHINE_INSPECTION_PLAN_RETIRED',
      { freezeOnActivate: false },
    );
  }

  // ------------------------------------------------------------------
  // Reads
  // ------------------------------------------------------------------
  async listPlans(
    actor: ActorContext,
    companyId: string,
    filter: {
      status?: string | undefined;
      siteId?: string | undefined;
      purpose?: string | undefined;
      cursor?: string | undefined;
      limit?: number | undefined;
    },
  ) {
    const scope = await this.readableSiteIds(actor, companyId);
    if (!scope.companyWide && scope.siteIds.length === 0) return { plans: [], nextCursor: null };
    // An explicit site filter outside the caller's readable boundary yields
    // ZERO — never silently degrade to the unfiltered scoped list.
    if (
      filter.siteId !== undefined &&
      !scope.companyWide &&
      !scope.siteIds.includes(filter.siteId)
    ) {
      return { plans: [], nextCursor: null };
    }
    const limit = Math.min(filter.limit ?? 25, 100);
    const rows = await this.prisma.machineInspectionPlan.findMany({
      where: {
        companyId,
        ...(scope.companyWide ? {} : { siteId: { in: scope.siteIds } }),
        ...(filter.status !== undefined ? { status: filter.status as never } : {}),
        ...(filter.siteId !== undefined &&
        (scope.companyWide || scope.siteIds.includes(filter.siteId))
          ? { siteId: filter.siteId }
          : {}),
        ...(filter.purpose !== undefined ? { purpose: filter.purpose } : {}),
        ...descCursorWhere(filter.cursor),
      },
      orderBy: DESC_ORDER_BY,
      take: limit + 1,
    });
    const page = rows.slice(0, limit);
    const lastOfPage = page[page.length - 1];
    const siteIds = [...new Set(page.map((p) => p.siteId))];
    const sites =
      siteIds.length === 0
        ? []
        : await this.prisma.site.findMany({
            where: { companyId, id: { in: siteIds } },
            select: { id: true, code: true, name: true },
          });
    const siteBy = new Map(sites.map((s) => [s.id, s]));
    return {
      plans: page.map((p) => ({
        ...p,
        site: siteBy.get(p.siteId) ?? null,
      })),
      nextCursor:
        rows.length > limit && lastOfPage !== undefined
          ? encodeDescCursor(lastOfPage.createdAt, lastOfPage.id)
          : null,
    };
  }

  /** Detail read: plan + current immutable revision + live compliance
   *  evaluation + honest capability statement. */
  async getPlan(actor: ActorContext, companyId: string, planId: string) {
    const plan = await this.planOr404(companyId, planId);
    await this.assertReadAuthority(actor, companyId, plan.siteId);
    const revRow = await this.currentSnapshot(companyId, plan);
    const snap = revRow.snapshotJson as unknown as PlanSnapshot;
    const machines = await this.resolveSelectionMachines(
      companyId,
      plan.siteId,
      snap.machineSelection,
    );
    // Frozen selections evaluate compliance over the recorded set verbatim —
    // a frozen machine that left the site is an explicit exclusion outcome,
    // never a silent rewrite of the selection truth.
    const complianceIds = snap.frozenMachineIds ?? machines.map((m) => m.id);
    const compliance = await this.evaluateCompliance(
      companyId,
      complianceIds,
      snap.purpose,
      snap.schedule,
    );
    return {
      plan,
      revision: revRow,
      snapshot: snap,
      compliance,
      executionCapability:
        'B2-2 — automatic occurrence generation and task creation are implemented and run only while the inspection scheduler worker is operating (NOTIFICATIONS_WORKER on, or auto in production). Scheduled advance/overdue reminder delivery is NOT yet implemented (B2-3); escalation dispatch and overdue dashboards are later slices.',
    };
  }

  async listRevisions(actor: ActorContext, companyId: string, planId: string) {
    const plan = await this.planOr404(companyId, planId);
    await this.assertReadAuthority(actor, companyId, plan.siteId);
    const revisions = await this.prisma.machineInspectionPlanRevision.findMany({
      where: { companyId, planId: plan.id },
      orderBy: { revision: 'asc' },
    });
    return { revisions };
  }

  // ------------------------------------------------------------------
  // Preview — pure computation, ZERO writes. Occurrences resolve under the
  // recurring DST policy with every adjustment surfaced.
  // ------------------------------------------------------------------
  async previewSchedule(
    actor: ActorContext,
    companyId: string,
    planId: string,
    count: number,
  ): Promise<{
    plan: unknown;
    revision: unknown;
    timezone: string;
    generatedAtUtc: string;
    previewFromLocalDate: string;
    occurrences: PreviewOccurrence[];
    warnings: string[];
    compliance: PlanComplianceEvaluation;
    sideEffects: 'NONE — preview never creates tasks, occurrences, reminders, or notifications';
  }> {
    const plan = await this.planOr404(companyId, planId);
    await this.assertReadAuthority(actor, companyId, plan.siteId);
    const revRow = await this.currentSnapshot(companyId, plan);
    const snap = revRow.snapshotJson as unknown as PlanSnapshot;
    const n = Math.min(Math.max(count, 1), 25);

    const todayLocal = localDateFor(new Date(), snap.timezone);
    const dates = occurrenceDates(snap.schedule, todayLocal, n);
    const occurrences: PreviewOccurrence[] = dates.map((d) => {
      const inst = resolveOccurrenceInstants(d.localDate, snap.schedule, snap.timezone);
      const dueLocal = `${d.localDate}T${minutesToHhmm(snap.schedule.dueTimeMinutes)}`;
      const deadlineDateObj = new Date(inst.deadlineAtUtc.getTime());
      // Deadline local date: derive through the timezone for correctness.
      const deadlineLocalDate = new Intl.DateTimeFormat('en-CA', {
        timeZone: snap.timezone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(deadlineDateObj);
      const deadlineLocal = `${deadlineLocalDate}T${minutesToHhmm(snap.schedule.completionDeadlineMinutes)}`;
      return {
        localDate: d.localDate,
        weekday: d.weekday,
        dueLocal,
        dueAtUtc: inst.dueAtUtc.toISOString(),
        deadlineLocal,
        deadlineAtUtc: inst.deadlineAtUtc.toISOString(),
        deadlineNextDay: deadlineIsNextDay(snap.schedule),
        reminderInstants: ((snap.reminderPolicy.offsetsMinutes as number[] | undefined) ?? []).map(
          (offsetMinutes) => ({
            offsetMinutes,
            atUtc: new Date(inst.dueAtUtc.getTime() - offsetMinutes * 60000).toISOString(),
          }),
        ),
        dstAdjustment: inst.dstAdjustment,
        shiftMinutes: inst.shiftMinutes,
      };
    });

    const machines = await this.resolveSelectionMachines(
      companyId,
      plan.siteId,
      snap.machineSelection,
    );
    const liveIds =
      snap.frozenMachineIds !== null
        ? snap.frozenMachineIds.filter((id) => machines.some((m) => m.id === id))
        : machines.map((m) => m.id);
    const compliance = await this.evaluateCompliance(
      companyId,
      liveIds,
      snap.purpose,
      snap.schedule,
    );

    const warnings: string[] = [];
    if (plan.status === 'RETIRED') warnings.push('plan is RETIRED — no execution will ever occur');
    if (plan.status === 'PAUSED')
      warnings.push(
        'plan is PAUSED — occurrences preview the configuration but nothing executes while paused',
      );
    if (compliance.selectionEmpty) {
      warnings.push(
        snap.machineSelection.includeFutureMachines
          ? 'selection currently resolves to zero machines — machines arriving later will join automatically (includeFutureMachines=true)'
          : 'selection is empty and frozen — this plan will never cover any machine',
      );
    }
    if (compliance.mandatory.status === 'VIOLATION') {
      warnings.push(
        'MANDATORY INTERVAL VIOLATION — templates strengthened since activation; this plan no longer satisfies published mandatory intervals',
      );
    }
    for (const u of compliance.unsupported) {
      warnings.push(
        `template ${u.templateKey ?? u.templateId} carries ${u.kinds.join('+')} requirements no calendar plan can satisfy — they remain explicitly unsatisfied`,
      );
    }
    if (compliance.checklistGaps.length > 0) {
      warnings.push(
        `${compliance.checklistGaps.length} machine(s) have no publishable checklist resolution for ${snap.purpose} — inspections cannot start for them`,
      );
    }
    if (occurrences.some((o) => o.dstAdjustment !== null)) {
      warnings.push(
        'some occurrence times fall inside DST transitions — adjusted instants are recorded per occurrence',
      );
    }

    return {
      plan,
      revision: revRow,
      timezone: snap.timezone,
      generatedAtUtc: new Date().toISOString(),
      previewFromLocalDate: todayLocal,
      occurrences,
      warnings,
      compliance,
      sideEffects: 'NONE — preview never creates tasks, occurrences, reminders, or notifications',
    };
  }

  // ------------------------------------------------------------------
  // Operational status — occurrence truth for diagnosis (no dashboard).
  // Every row exposes the full fan-out state: initialization marker,
  // consecutive failure count, last error, and the derived suspension
  // flag, so an operator can diagnose stalled processing directly.
  // ------------------------------------------------------------------
  async listOccurrences(
    actor: ActorContext,
    companyId: string,
    planId: string,
    filter: {
      status?: string | undefined;
      cursor?: string | undefined;
      limit?: number | undefined;
    },
  ) {
    const plan = await this.planOr404(companyId, planId);
    await this.assertReadAuthority(actor, companyId, plan.siteId);
    const limit = Math.min(Math.max(filter.limit ?? 25, 1), 100);
    const rows = await this.prisma.machineInspectionOccurrence.findMany({
      where: {
        companyId,
        planId: plan.id,
        ...(filter.status !== undefined ? { status: filter.status as never } : {}),
        ...descCursorWhere(filter.cursor),
      },
      orderBy: DESC_ORDER_BY,
      take: limit + 1,
    });
    const page = rows.slice(0, limit);
    const lastOfPage = page[page.length - 1];
    const suspensionThreshold = MATERIALIZATION_LIMITS.fanoutSuspensionThreshold;
    return {
      occurrences: page.map((o) => ({
        id: o.id,
        planId: o.planId,
        planRevisionId: o.planRevisionId,
        occurrenceDate: o.occurrenceDate,
        lineageNo: o.lineageNo,
        replacesOccurrenceId: o.replacesOccurrenceId,
        timezone: o.timezone,
        dueAtUtc: o.dueAtUtc,
        deadlineAtUtc: o.deadlineAtUtc,
        dstAdjustment: o.dstAdjustment,
        machineCount: o.machineCount,
        status: o.status,
        skipSummaryJson: o.skipSummaryJson,
        selectionInitialized: o.selectionInitializedAt !== null,
        selectedMachineCount: o.selectedMachineIds.length,
        fanoutAttempts: o.fanoutAttempts,
        fanoutSuspendedAt: o.fanoutSuspendedAt,
        lastFanoutError: o.lastFanoutError,
        fanoutSuspended: o.fanoutSuspendedAt !== null,
        createdAt: o.createdAt,
      })),
      nextCursor:
        rows.length > limit && lastOfPage !== undefined
          ? encodeDescCursor(lastOfPage.createdAt, lastOfPage.id)
          : null,
      suspensionThreshold,
    };
  }

  // ------------------------------------------------------------------
  // Authorized fan-out recovery — the ONLY path that clears suspension.
  // Scoped to the plan's site, operation-gated like configuration,
  // reason mandatory, fully audited. Recovery NEVER fabricates progress:
  // it resets the consecutive-failure truth to zero so the next automatic
  // tick re-attempts the occurrence from its durable position — already-
  // created tasks and exclusions are preserved untouched and uniqueness
  // constraints make re-processing idempotent. Concurrent recovery
  // attempts serialize on the occurrence row lock: exactly one succeeds;
  // the loser observes the already-recovered state and is refused with a
  // conflict rather than double-resetting.
  // ------------------------------------------------------------------
  async recoverOccurrenceFanout(
    actor: ActorContext,
    companyId: string,
    planId: string,
    occurrenceId: string,
    input: { reason: string },
  ) {
    const plan = await this.planOr404(companyId, planId);
    if (typeof input.reason !== 'string' || input.reason.trim().length < 10) {
      fail('reason', 'recovery reason is mandatory (at least 10 characters)');
    }
    const revRow = await this.currentSnapshot(companyId, plan);
    const snap = revRow.snapshotJson as unknown as PlanSnapshot;
    const site = await this.siteOr404(companyId, snap.siteId);
    const machines = snap.frozenMachineIds
      ? await this.prisma.machine.findMany({
          where: { companyId, id: { in: snap.frozenMachineIds } },
          select: { id: true, departmentId: true },
        })
      : await this.resolveSelectionMachines(companyId, site.id, snap.machineSelection);
    const backingDepartments = [...new Set(machines.map((m) => m.departmentId))];
    await this.assertWriteAuthority(actor, companyId, site, backingDepartments);

    return this.prisma.$transaction(async (tx) => {
      // Serialize all recovery/fan-out interleavings on the occurrence row
      // lock — the same lock fan-out batches take, in the same order.
      const locked = await tx.$queryRaw<
        {
          id: string;
          status: string;
          fanoutAttempts: number;
          fanoutSuspendedAt: Date | null;
          planId: string;
        }[]
      >`
        SELECT "id", "status", "fanoutAttempts", "fanoutSuspendedAt", "planId" FROM "MachineInspectionOccurrence"
        WHERE "id" = ${occurrenceId}::uuid AND "companyId" = ${companyId}::uuid
        FOR UPDATE`;
      const occ = locked[0];
      if (occ?.planId !== plan.id) {
        throw new MachineryEntityNotFoundError('MACHINE_INSPECTION_OCCURRENCE');
      }
      if (occ.status !== 'PENDING') {
        throw new MachineryConflictError(
          `cannot recover fan-out for an occurrence in status ${occ.status} — recovery applies only to PENDING occurrences whose materialization is unfinished`,
        );
      }
      if (occ.fanoutSuspendedAt === null) {
        throw new MachineryConflictError(
          `occurrence is not suspended (fanoutAttempts=${occ.fanoutAttempts}) — recovery is only valid for a durably suspended occurrence`,
        );
      }
      // Conditional reset: zero the consecutive-failure truth. Nothing else
      // changes — progress rows, task uniqueness, and history are preserved
      // exactly; the next automatic tick resumes from durable state.
      await tx.machineInspectionOccurrence.update({
        where: { id: occ.id },
        data: { fanoutAttempts: 0, lastFanoutError: null, fanoutSuspendedAt: null },
      });
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_INSPECTION_OCCURRENCE_FANOUT_RECOVERED',
          entityType: 'MACHINE_INSPECTION_OCCURRENCE',
          entityId: occ.id,
          statusBefore: `SUSPENDED(${occ.fanoutAttempts})`,
          statusAfter: 'PENDING',
          metadata: { reason: input.reason.trim(), planId: plan.id },
        }) as never,
      });
      return {
        occurrenceId: occ.id,
        planId: plan.id,
        recovered: true,
        previousFanoutAttempts: occ.fanoutAttempts,
        effect:
          'failure truth reset — the next automatic scheduler tick resumes fan-out from durable progress; no task or exclusion was created, deleted, or altered by this action',
      };
    });
  }
}
