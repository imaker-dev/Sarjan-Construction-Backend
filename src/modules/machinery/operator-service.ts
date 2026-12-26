// Machine Work Evidence M6 — operator registry. The operator IS the
// existing Employee identity: this service manages only the narrowly scoped
// machinery extension row (MachineOperatorProfile) plus per-site
// suspensions. Government IDs, licences, certificates, verification and
// expiry stay in EmployeeDocument; machine qualification stays in
// MachineCompetencyApplicability. Registration NEVER creates a Principal
// login, NEVER grants any operation, and NEVER qualifies anyone to run a
// machine — it is a registry act, not a credentialing act.
//
// Read tiers:
//   PUBLIC     — name/code/designation/eligibility/suspension state. Any
//                allocation participant may read this tier.
//   RESTRICTED — dateOfBirth, addresses, photo document reference, notes.
//                Requires MACHINERY_OPERATOR_SENSITIVE_DOCUMENT_VIEW.
// Government identifier VALUES never appear in either tier — they stay
// inside the protected EmployeeDocument workflow.
//
// Authority: operations anchor at departments whose scope covers the
// relevant site (machinery departments for company-wide acts; any covering
// department — machinery or PI/PD — for per-site suspension). Disabled
// operation overrides are honoured by the shared resolution inside
// departmentsWhereOperationEffective / assertOperationAtDepartment.

import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import type { ActorContext } from '../organization/types.js';
import { auditEntry } from '../organization/service.js';
import { AppError, ForbiddenError } from '../../common/errors/app-error.js';
import {
  MachineryEntityNotFoundError,
  MachineryVersionConflictError,
} from './errors.js';
import { fail } from './validation.js';

export const OP_OPERATOR_VIEW = 'MACHINERY_OPERATOR_VIEW';
export const OP_OPERATOR_REGISTER = 'MACHINERY_OPERATOR_REGISTER';
export const OP_OPERATOR_UPDATE = 'MACHINERY_OPERATOR_UPDATE';
export const OP_OPERATOR_DOC_VIEW = 'MACHINERY_OPERATOR_DOCUMENT_VIEW';
export const OP_OPERATOR_SENSITIVE_VIEW = 'MACHINERY_OPERATOR_SENSITIVE_DOCUMENT_VIEW';
export const OP_OPERATOR_ELIGIBILITY_VIEW = 'MACHINERY_OPERATOR_ELIGIBILITY_VIEW';
export const OP_OPERATOR_HISTORY_VIEW = 'MACHINERY_OPERATOR_HISTORY_VIEW';
export const OP_OPERATOR_SITE_SUSPEND = 'MACHINERY_OPERATOR_SITE_SUSPEND';
export const OP_OPERATOR_SITE_REINSTATE = 'MACHINERY_OPERATOR_SITE_REINSTATE';

type Tx = Prisma.TransactionClient;

export interface OperatorOperationAccess {
  assertOperationAtDepartment(
    actor: ActorContext,
    companyId: string,
    departmentId: string,
    operationKey: string,
  ): Promise<void>;
  effectiveOperationsAtDepartment(
    companyId: string,
    employeeId: string,
    departmentId: string,
  ): Promise<string[]>;
  departmentsWhereOperationEffective(
    actor: ActorContext,
    companyId: string,
    operationKey: string,
    candidateDeptIds: string[],
  ): Promise<Set<string>>;
  resolveReadableScopes(
    principalId: string,
    key: string,
    companyId: string,
  ): Promise<{
    companyWide: boolean;
    headOfficeIds: string[];
    projectIds: string[];
    siteIds: string[];
  } | null>;
}

interface ProfileRow {
  id: string;
  companyId: string;
  employeeId: string;
  dateOfBirth: Date | null;
  currentAddress: string | null;
  permanentAddress: string | null;
  profilePhotoDocumentId: string | null;
  experienceStartDate: Date | null;
  eligibility: string;
  eligibilityReason: string | null;
  notes: string | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

const PROFILE_SELECT = {
  id: true,
  companyId: true,
  employeeId: true,
  dateOfBirth: true,
  currentAddress: true,
  permanentAddress: true,
  profilePhotoDocumentId: true,
  experienceStartDate: true,
  eligibility: true,
  eligibilityReason: true,
  notes: true,
  version: true,
  createdAt: true,
  updatedAt: true,
} as const;

function dateOnly(d: Date | null): string | null {
  return d === null ? null : d.toISOString().slice(0, 10);
}

export class MachineOperatorService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly ops: OperatorOperationAccess,
  ) {}

  private tx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.prisma.$transaction((tx) => fn(tx as Tx));
  }

  private async requireEmployee(actor: ActorContext, companyId: string) {
    const emp = await this.prisma.employee.findFirst({
      where: { companyId, principalId: actor.actorId, status: 'ACTIVE' },
      select: { id: true },
    });
    if (emp === null) {
      throw new ForbiddenError('NOT_AN_EMPLOYEE', 'only active employees can use the operator registry');
    }
    return emp;
  }

  /** Departments whose scope covers the given site — the authority anchor
   *  set for site-level operator acts. Company-scoped departments cover
   *  every site; PI/PD project/site-scoped departments cover only their own. */
  private async departmentsCoveringSite(
    companyId: string,
    site: { id: string; projectId: string; project: { headOfficeId: string } },
  ): Promise<string[]> {
    const rows = await this.prisma.department.findMany({
      where: {
        companyId,
        status: 'ACTIVE',
        OR: [
          { scopeType: 'COMPANY' },
          { scopeType: 'SITE', siteId: site.id },
          { scopeType: 'PROJECT', projectId: site.projectId },
          { scopeType: 'HEAD_OFFICE', baseHeadOfficeId: site.project.headOfficeId },
        ],
      },
      select: { id: true },
    });
    return rows.map((r) => r.id);
  }

  private async machineryDepartmentIds(companyId: string): Promise<string[]> {
    const rows = await this.prisma.department.findMany({
      where: { companyId, status: 'ACTIVE', category: 'MACHINERY' },
      select: { id: true },
    });
    return rows.map((r) => r.id);
  }

  /** Assert the op is effective at ANY active machinery department. Used
   *  for company-wide registry acts (register/update/list). PI/PD-only
   *  actors reach effectiveness through leadership coverage at scoped
   *  departments — never at company-wide ones they do not cover. */
  private async assertMachineryOp(
    actor: ActorContext,
    companyId: string,
    opKey: string,
  ): Promise<void> {
    const deptIds = await this.machineryDepartmentIds(companyId);
    const covered = await this.ops.departmentsWhereOperationEffective(actor, companyId, opKey, deptIds);
    if (covered.size === 0) {
      throw new ForbiddenError(
        'OPERATION_NOT_ASSIGNED',
        `the operation ${opKey} is not effective at any machinery department`,
      );
    }
  }

  /** Assert the op is effective at ANY department covering the site —
   *  machinery or PI/PD. This is the per-site authority check: a PI/PD's
   *  grant at their project/site department qualifies, a grant at another
   *  site never does. */
  private async assertSiteCoveringOp(
    actor: ActorContext,
    companyId: string,
    siteId: string,
    opKey: string,
  ): Promise<{ id: string; projectId: string; project: { headOfficeId: string } }> {
    const site = await this.prisma.site.findFirst({
      where: { id: siteId, companyId },
      select: { id: true, projectId: true, project: { select: { headOfficeId: true } } },
    });
    if (site === null) throw new MachineryEntityNotFoundError('SITE');
    const deptIds = await this.departmentsCoveringSite(companyId, site);
    const covered = await this.ops.departmentsWhereOperationEffective(actor, companyId, opKey, deptIds);
    if (covered.size === 0) {
      throw new ForbiddenError(
        'OPERATION_NOT_ASSIGNED',
        `the operation ${opKey} is not effective at any department covering this site`,
      );
    }
    return site;
  }

  private async loadSite(companyId: string, siteId: string) {
    const site = await this.prisma.site.findFirst({
      where: { id: siteId, companyId },
      select: { id: true, projectId: true, project: { select: { headOfficeId: true } } },
    });
    if (site === null) throw new MachineryEntityNotFoundError('SITE');
    return site;
  }

  /** API-permission scope intersection — the same coverage rule the
   *  allocation service uses. Returns true when the caller's machinery
   *  read scope covers the site. */
  private async apiScopeCoversSite(
    principalId: string,
    companyId: string,
    site: { id: string; projectId: string; project: { headOfficeId: string } },
  ): Promise<boolean> {
    const [portal, machineRead] = await Promise.all([
      this.ops.resolveReadableScopes(principalId, 'MACHINERY_REQUEST_PORTAL', companyId),
      this.ops.resolveReadableScopes(principalId, 'MACHINERY_MACHINE_READ', companyId),
    ]);
    const covers = (s: NonNullable<typeof portal>): boolean =>
      s.companyWide ||
      s.siteIds.includes(site.id) ||
      s.projectIds.includes(site.projectId) ||
      s.headOfficeIds.includes(site.project.headOfficeId);
    return (portal !== null && covers(portal)) || (machineRead !== null && covers(machineRead));
  }

  // ------------------------------------------------------------------
  // Registration
  // ------------------------------------------------------------------

  /** Register an existing employee as a machinery operator. Identity reuse
   *  is mandatory: the employee must already exist as an ACTIVE employee of
   *  this company — re-registration of an existing profile is a benign
   *  replay returning the current row, never a duplicate identity. No
   *  Principal login, no operation grants, no competency implications. */
  async register(
    actor: ActorContext,
    companyId: string,
    input: {
      employeeId: string;
      dateOfBirth?: string | undefined;
      currentAddress?: string | undefined;
      permanentAddress?: string | undefined;
      profilePhotoDocumentId?: string | undefined;
      experienceStartDate?: string | undefined;
      notes?: string | undefined;
    },
  ) {
    await this.requireEmployee(actor, companyId);
    await this.assertMachineryOp(actor, companyId, OP_OPERATOR_REGISTER);
    const employee = await this.prisma.employee.findFirst({
      where: { id: input.employeeId, companyId },
      select: { id: true, status: true },
    });
    if (employee === null) throw new MachineryEntityNotFoundError('EMPLOYEE');
    if (employee.status !== 'ACTIVE') {
      fail('employeeId', 'only an ACTIVE employee can be registered as an operator');
    }
    if (input.dateOfBirth !== undefined) assertDateOnlyLocal('dateOfBirth', input.dateOfBirth);
    if (input.experienceStartDate !== undefined) {
      assertDateOnlyLocal('experienceStartDate', input.experienceStartDate);
    }
    if (input.dateOfBirth !== undefined && new Date(`${input.dateOfBirth}T00:00:00Z`) > new Date()) {
      fail('dateOfBirth', 'cannot be in the future');
    }
    return this.tx(async (tx) => {
      if (input.profilePhotoDocumentId !== undefined) {
        await this.assertProfilePhotoDocument(tx, companyId, input.profilePhotoDocumentId, input.employeeId);
      }
      const existing = await tx.machineOperatorProfile.findFirst({
        where: { companyId, employeeId: input.employeeId },
        select: PROFILE_SELECT,
      });
      if (existing !== null) {
        // Re-onboarding preserves identity and history: the same profile row
        // continues — update mutable registry fields only.
        const updated = await tx.machineOperatorProfile.updateMany({
          where: { id: existing.id, companyId, version: existing.version },
          data: {
            dateOfBirth: input.dateOfBirth !== undefined ? new Date(`${input.dateOfBirth}T00:00:00Z`) : existing.dateOfBirth,
            currentAddress: input.currentAddress ?? existing.currentAddress,
            permanentAddress: input.permanentAddress ?? existing.permanentAddress,
            profilePhotoDocumentId: input.profilePhotoDocumentId ?? existing.profilePhotoDocumentId,
            experienceStartDate: input.experienceStartDate !== undefined
              ? new Date(`${input.experienceStartDate}T00:00:00Z`)
              : existing.experienceStartDate,
            notes: input.notes ?? existing.notes,
            version: { increment: 1 },
          },
        });
        if (updated.count === 0) throw new MachineryVersionConflictError();
        await tx.auditLog.create({
          data: auditEntry(actor, {
            companyId,
            action: 'MACHINE_OPERATOR_PROFILE_REFRESHED',
            entityType: 'MACHINE_OPERATOR_PROFILE',
            entityId: existing.id,
            statusAfter: existing.eligibility,
            metadata: { employeeId: input.employeeId, reOnboarding: true },
          }) as never,
        });
        const row = await tx.machineOperatorProfile.findFirstOrThrow({
          where: { id: existing.id, companyId },
          select: PROFILE_SELECT,
        });
        return { profile: await this.toDetail(tx, companyId, row, 'RESTRICTED'), created: false };
      }
      const id = randomUUID();
      await tx.machineOperatorProfile.create({
        data: {
          id,
          companyId,
          employeeId: input.employeeId,
          dateOfBirth: input.dateOfBirth !== undefined ? new Date(`${input.dateOfBirth}T00:00:00Z`) : null,
          currentAddress: input.currentAddress ?? null,
          permanentAddress: input.permanentAddress ?? null,
          profilePhotoDocumentId: input.profilePhotoDocumentId ?? null,
          experienceStartDate: input.experienceStartDate !== undefined
            ? new Date(`${input.experienceStartDate}T00:00:00Z`)
            : null,
          notes: input.notes ?? null,
        },
      });
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_OPERATOR_REGISTERED',
          entityType: 'MACHINE_OPERATOR_PROFILE',
          entityId: id,
          statusAfter: 'ACTIVE',
          metadata: { employeeId: input.employeeId },
        }) as never,
      });
      const row = await tx.machineOperatorProfile.findFirstOrThrow({
        where: { id, companyId },
        select: PROFILE_SELECT,
      });
      return { profile: await this.toDetail(tx, companyId, row, 'RESTRICTED'), created: true };
    });
  }

  /** Photo documents live in the shared Document pipeline: must be
   *  AVAILABLE and either company-scoped or owned by the operator's
   *  employee document workflow. Employee-scope documents are the normal
   *  path (uploaded through the existing employee document APIs). */
  private async assertProfilePhotoDocument(
    tx: Tx,
    companyId: string,
    documentId: string,
    employeeId: string,
  ): Promise<void> {
    const doc = await tx.document.findFirst({
      where: { id: documentId, companyId },
      select: { id: true, status: true, scopeType: true },
    });
    if (doc === null) fail('profilePhotoDocumentId', 'unknown document');
    if (doc.status !== 'AVAILABLE') {
      fail('profilePhotoDocumentId', `document is not available for linking (${doc.status})`);
    }
    // Ownership proof: the photo must be linked to the operator through
    // the existing employee-document workflow — an arbitrary company
    // document never becomes someone's profile photo by reference alone.
    const owned = await tx.employeeDocument.findFirst({
      where: { companyId, employeeId, documentId },
      select: { id: true },
    });
    if (owned === null) {
      fail('profilePhotoDocumentId', 'the photo document must belong to the operator’s own employee documents');
    }
  }

  // ------------------------------------------------------------------
  // Reads — tiered projections
  // ------------------------------------------------------------------

  /** Public tier — safe for any allocation participant. Never includes
   *  DOB/address/photo references/notes. */
  private toPublic(
    row: ProfileRow,
    employee: { employeeCode: string; displayName: string; designation: string | null; status: string },
    suspensions: { siteId: string; status: string }[],
  ) {
    return {
      employeeId: row.employeeId,
      employeeCode: employee.employeeCode,
      displayName: employee.displayName,
      designation: employee.designation,
      employeeStatus: employee.status,
      eligibility: row.eligibility,
      suspendedSiteIds: suspensions.filter((s) => s.status === 'OPEN').map((s) => s.siteId),
      experienceStartDate: dateOnly(row.experienceStartDate),
    };
  }

  /** Restricted tier — everything in public plus the sensitive extension
   *  fields. Government identifiers are NEVER part of any tier. */
  private async toDetail(
    tx: Tx,
    companyId: string,
    row: ProfileRow,
    tier: 'PUBLIC' | 'RESTRICTED',
  ) {
    const employee = await tx.employee.findFirstOrThrow({
      where: { id: row.employeeId, companyId },
      select: {
        employeeCode: true, displayName: true, designation: true, status: true,
        engagementType: true, contactPhone: true, contactEmail: true,
        emergencyContactName: true, emergencyContactPhone: true, joiningDate: true,
      },
    });
    const suspensions = await tx.machineOperatorSiteSuspension.findMany({
      where: { companyId, employeeId: row.employeeId, status: 'OPEN' },
      select: { siteId: true, status: true },
    });
    const base = this.toPublic(row, employee, suspensions);
    if (tier === 'PUBLIC') {
      return { ...base, tier: 'PUBLIC' as const };
    }
    return {
      ...base,
      tier: 'RESTRICTED' as const,
      engagementType: employee.engagementType,
      contactPhone: employee.contactPhone,
      contactEmail: employee.contactEmail,
      emergencyContactName: employee.emergencyContactName,
      emergencyContactPhone: employee.emergencyContactPhone,
      joiningDate: dateOnly(employee.joiningDate),
      dateOfBirth: dateOnly(row.dateOfBirth),
      currentAddress: row.currentAddress,
      permanentAddress: row.permanentAddress,
      profilePhotoDocumentId: row.profilePhotoDocumentId,
      eligibilityReason: row.eligibilityReason,
      notes: row.notes,
      version: row.version,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  /** Whether the caller holds the sensitive-view operation at any machinery
   *  department — decides the detail tier. */
  private async canReadSensitive(actor: ActorContext, companyId: string): Promise<boolean> {
    const deptIds = await this.machineryDepartmentIds(companyId);
    const covered = await this.ops.departmentsWhereOperationEffective(
      actor, companyId, OP_OPERATOR_SENSITIVE_VIEW, deptIds,
    );
    return covered.size > 0;
  }

  /** Registry list — PUBLIC tier only, cursor paginated. Broad reads never
   *  leak restricted fields regardless of caller authority. */
  async list(
    actor: ActorContext,
    companyId: string,
    filter: { q?: string | undefined; eligibility?: string | undefined; cursor?: string | undefined; limit: number },
  ) {
    await this.requireEmployee(actor, companyId);
    await this.assertMachineryOp(actor, companyId, OP_OPERATOR_VIEW);
    const cursor = decodeCursor(filter.cursor);
    const rows = await this.prisma.machineOperatorProfile.findMany({
      where: {
        companyId,
        ...(filter.eligibility !== undefined ? { eligibility: filter.eligibility } : {}),
        ...(cursor !== null
          ? { OR: [
              { createdAt: { gt: cursor.createdAt } },
              { createdAt: cursor.createdAt, id: { gt: cursor.id } },
            ] }
          : {}),
        ...(filter.q !== undefined && filter.q.trim().length > 0
          ? { employee: { displayName: { contains: filter.q.trim(), mode: 'insensitive' as const } } }
          : {}),
      },
      select: PROFILE_SELECT,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: filter.limit + 1,
    });
    const page = rows.slice(0, filter.limit);
    const lastRow = page.at(-1);
    const nextCursor = rows.length > filter.limit && lastRow !== undefined
      ? encodeCursor(lastRow.createdAt, lastRow.id)
      : null;
    const empIds = page.map((r) => r.employeeId);
    const [employees, suspensions] = await Promise.all([
      this.prisma.employee.findMany({
        where: { companyId, id: { in: empIds } },
        select: { id: true, employeeCode: true, displayName: true, designation: true, status: true },
      }),
      this.prisma.machineOperatorSiteSuspension.findMany({
        where: { companyId, employeeId: { in: empIds }, status: 'OPEN' },
        select: { employeeId: true, siteId: true, status: true },
      }),
    ]);
    const empById = new Map(employees.map((e) => [e.id, e]));
    const items = page.flatMap((r) => {
      const employee = empById.get(r.employeeId);
      if (employee === undefined) return [];
      return [this.toPublic(r, employee, suspensions.filter((x) => x.employeeId === r.employeeId))];
    });
    return { items, nextCursor };
  }

  /** Operator detail — tier decided live from the caller's current
   *  authority. PUBLIC for ordinary viewers; RESTRICTED only with the
   *  sensitive-view operation effective right now. */
  async get(actor: ActorContext, companyId: string, employeeId: string) {
    await this.requireEmployee(actor, companyId);
    await this.assertMachineryOp(actor, companyId, OP_OPERATOR_VIEW);
    const row = await this.prisma.machineOperatorProfile.findFirst({
      where: { companyId, employeeId },
      select: PROFILE_SELECT,
    });
    if (row === null) throw new MachineryEntityNotFoundError('MACHINE_OPERATOR_PROFILE');
    const tier = (await this.canReadSensitive(actor, companyId)) ? 'RESTRICTED' : 'PUBLIC';
    return this.prisma.$transaction(async (tx) => this.toDetail(tx as Tx, companyId, row, tier));
  }

  // ------------------------------------------------------------------
  // Update + eligibility
  // ------------------------------------------------------------------

  async update(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    input: {
      dateOfBirth?: string | null | undefined;
      currentAddress?: string | null | undefined;
      permanentAddress?: string | null | undefined;
      profilePhotoDocumentId?: string | null | undefined;
      experienceStartDate?: string | null | undefined;
      notes?: string | null | undefined;
      expectedVersion: number;
    },
  ) {
    await this.requireEmployee(actor, companyId);
    await this.assertMachineryOp(actor, companyId, OP_OPERATOR_UPDATE);
    if (input.dateOfBirth !== undefined && input.dateOfBirth !== null) {
      assertDateOnlyLocal('dateOfBirth', input.dateOfBirth);
    }
    if (input.experienceStartDate !== undefined && input.experienceStartDate !== null) {
      assertDateOnlyLocal('experienceStartDate', input.experienceStartDate);
    }
    return this.tx(async (tx) => {
      const existing = await tx.machineOperatorProfile.findFirst({
        where: { companyId, employeeId },
        select: PROFILE_SELECT,
      });
      if (existing === null) throw new MachineryEntityNotFoundError('MACHINE_OPERATOR_PROFILE');
      if (input.profilePhotoDocumentId !== undefined && input.profilePhotoDocumentId !== null) {
        await this.assertProfilePhotoDocument(tx, companyId, input.profilePhotoDocumentId, employeeId);
      }
      const patch: Prisma.MachineOperatorProfileUncheckedUpdateInput = {};
      if (input.dateOfBirth !== undefined) {
        patch.dateOfBirth = input.dateOfBirth === null ? null : new Date(`${input.dateOfBirth}T00:00:00Z`);
      }
      if (input.currentAddress !== undefined) patch.currentAddress = input.currentAddress;
      if (input.permanentAddress !== undefined) patch.permanentAddress = input.permanentAddress;
      if (input.profilePhotoDocumentId !== undefined) patch.profilePhotoDocumentId = input.profilePhotoDocumentId;
      if (input.experienceStartDate !== undefined) {
        patch.experienceStartDate = input.experienceStartDate === null ? null : new Date(`${input.experienceStartDate}T00:00:00Z`);
      }
      if (input.notes !== undefined) patch.notes = input.notes;
      const updated = await tx.machineOperatorProfile.updateMany({
        where: { id: existing.id, companyId, version: input.expectedVersion },
        data: { ...patch, version: { increment: 1 } },
      });
      if (updated.count === 0) throw new MachineryVersionConflictError();
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_OPERATOR_PROFILE_UPDATED',
          entityType: 'MACHINE_OPERATOR_PROFILE',
          entityId: existing.id,
          statusAfter: existing.eligibility,
          metadata: { employeeId },
        }) as never,
      });
      const row = await tx.machineOperatorProfile.findFirstOrThrow({
        where: { id: existing.id, companyId },
        select: PROFILE_SELECT,
      });
      return { profile: await this.toDetail(tx, companyId, row, 'RESTRICTED') };
    });
  }

  /** Company-wide machinery eligibility — never touches Employee.status,
   *  never affects login or operations. INACTIVE operators cannot be newly
   *  assigned (enforced inside the allocation service recheck). */
  async setEligibility(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    input: { eligibility: 'ACTIVE' | 'INACTIVE'; reason: string; expectedVersion: number },
  ) {
    await this.requireEmployee(actor, companyId);
    await this.assertMachineryOp(actor, companyId, OP_OPERATOR_UPDATE);
    if (input.reason.trim().length < 10) {
      fail('reason', 'a reason of at least 10 characters is required');
    }
    return this.tx(async (tx) => {
      const existing = await tx.machineOperatorProfile.findFirst({
        where: { companyId, employeeId },
        select: PROFILE_SELECT,
      });
      if (existing === null) throw new MachineryEntityNotFoundError('MACHINE_OPERATOR_PROFILE');
      const updated = await tx.machineOperatorProfile.updateMany({
        where: { id: existing.id, companyId, version: input.expectedVersion },
        data: {
          eligibility: input.eligibility,
          eligibilityReason: input.reason.trim(),
          version: { increment: 1 },
        },
      });
      if (updated.count === 0) throw new MachineryVersionConflictError();
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_OPERATOR_ELIGIBILITY_CHANGED',
          entityType: 'MACHINE_OPERATOR_PROFILE',
          entityId: existing.id,
          statusBefore: existing.eligibility,
          statusAfter: input.eligibility,
          metadata: { employeeId, reason: input.reason.trim() },
        }) as never,
      });
      const row = await tx.machineOperatorProfile.findFirstOrThrow({
        where: { id: existing.id, companyId },
        select: PROFILE_SELECT,
      });
      return { profile: await this.toDetail(tx, companyId, row, 'RESTRICTED') };
    });
  }

  // ------------------------------------------------------------------
  // Per-site suspension — never global, never touches other sites
  // ------------------------------------------------------------------

  async suspendAtSite(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    input: { siteId: string; reason: string },
  ) {
    await this.requireEmployee(actor, companyId);
    const site = await this.assertSiteCoveringOp(actor, companyId, input.siteId, OP_OPERATOR_SITE_SUSPEND);
    if (!(await this.apiScopeCoversSite(actor.actorId, companyId, site))) {
      throw new ForbiddenError('REQUEST_SCOPE_DENIED', 'the caller’s machinery scope does not cover this site');
    }
    if (input.reason.trim().length < 10) {
      fail('reason', 'a suspension reason of at least 10 characters is required');
    }
    return this.tx(async (tx) => {
      const profile = await tx.machineOperatorProfile.findFirst({
        where: { companyId, employeeId },
        select: { id: true },
      });
      if (profile === null) throw new MachineryEntityNotFoundError('MACHINE_OPERATOR_PROFILE');
      const openExisting = await tx.machineOperatorSiteSuspension.findFirst({
        where: { companyId, employeeId, siteId: input.siteId, status: 'OPEN' },
        select: { id: true },
      });
      if (openExisting !== null) {
        throw new AppError(409, 'OPERATOR_ALREADY_SUSPENDED_AT_SITE', 'an open suspension already exists at this site');
      }
      const now = new Date();
      const id = randomUUID();
      try {
        await tx.machineOperatorSiteSuspension.create({
          data: {
            id,
            companyId,
            employeeId,
            siteId: input.siteId,
            status: 'OPEN',
            reason: input.reason.trim(),
            suspendedByPrincipalId: actor.actorId,
            suspendedAt: now,
          },
        });
      } catch (e) {
        if ((e as { code?: string }).code === 'P2002') {
          throw new AppError(409, 'OPERATOR_ALREADY_SUSPENDED_AT_SITE', 'an open suspension already exists at this site');
        }
        throw e;
      }
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_OPERATOR_SITE_SUSPENDED',
          entityType: 'MACHINE_OPERATOR_SITE_SUSPENSION',
          entityId: id,
          statusAfter: 'OPEN',
          metadata: { employeeId, siteId: input.siteId, reason: input.reason.trim() },
        }) as never,
      });
      return { suspensionId: id, employeeId, siteId: input.siteId, status: 'OPEN', suspendedAt: now.toISOString() };
    });
  }

  async reinstateAtSite(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    input: { siteId: string; reason: string },
  ) {
    await this.requireEmployee(actor, companyId);
    const site = await this.assertSiteCoveringOp(actor, companyId, input.siteId, OP_OPERATOR_SITE_REINSTATE);
    if (!(await this.apiScopeCoversSite(actor.actorId, companyId, site))) {
      throw new ForbiddenError('REQUEST_SCOPE_DENIED', 'the caller’s machinery scope does not cover this site');
    }
    if (input.reason.trim().length < 10) {
      fail('reason', 'a reinstatement reason of at least 10 characters is required');
    }
    return this.tx(async (tx) => {
      const open = await tx.machineOperatorSiteSuspension.findFirst({
        where: { companyId, employeeId, siteId: input.siteId, status: 'OPEN' },
        select: { id: true },
      });
      if (open === null) throw new MachineryEntityNotFoundError('MACHINE_OPERATOR_SITE_SUSPENSION');
      const now = new Date();
      await tx.machineOperatorSiteSuspension.updateMany({
        where: { id: open.id, companyId, status: 'OPEN' },
        data: {
          status: 'LIFTED',
          liftedByPrincipalId: actor.actorId,
          liftedAt: now,
          liftReason: input.reason.trim(),
        },
      });
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_OPERATOR_SITE_REINSTATED',
          entityType: 'MACHINE_OPERATOR_SITE_SUSPENSION',
          entityId: open.id,
          statusBefore: 'OPEN',
          statusAfter: 'LIFTED',
          metadata: { employeeId, siteId: input.siteId, reason: input.reason.trim() },
        }) as never,
      });
      return { suspensionId: open.id, employeeId, siteId: input.siteId, status: 'LIFTED', liftedAt: now.toISOString() };
    });
  }

  // ------------------------------------------------------------------
  // Assignment history — the effective truth from allocations + events
  // ------------------------------------------------------------------

  async history(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    filter: { cursor?: string | undefined; limit: number },
  ) {
    await this.requireEmployee(actor, companyId);
    await this.assertMachineryOp(actor, companyId, OP_OPERATOR_HISTORY_VIEW);
    const cursor = decodeCursor(filter.cursor);
    const rows = await this.prisma.machineAllocation.findMany({
      where: {
        companyId,
        operatorEmployeeId: employeeId,
        ...(cursor !== null
          ? { OR: [
              { createdAt: { lt: cursor.createdAt } },
              { createdAt: cursor.createdAt, id: { lt: cursor.id } },
            ] }
          : {}),
      },
      select: {
        id: true, code: true, machineId: true, siteId: true, status: true,
        reservedStartAt: true, reservedEndAt: true, workStartedAt: true,
        workFinishedAt: true, returnedAt: true, returnConfirmedAt: true,
        createdAt: true,
        machine: { select: { code: true, name: true } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: filter.limit + 1,
    });
    const page = rows.slice(0, filter.limit);
    const lastRow = page.at(-1);
    const nextCursor = rows.length > filter.limit && lastRow !== undefined
      ? encodeCursor(lastRow.createdAt, lastRow.id)
      : null;
    return {
      items: page.map((r) => ({
        allocationId: r.id,
        allocationCode: r.code,
        machineId: r.machineId,
        machineCode: r.machine.code,
        machineName: r.machine.name,
        siteId: r.siteId,
        status: r.status,
        reservedStartAt: r.reservedStartAt.toISOString(),
        reservedEndAt: r.reservedEndAt.toISOString(),
        workStartedAt: r.workStartedAt?.toISOString() ?? null,
        workFinishedAt: r.workFinishedAt?.toISOString() ?? null,
        returnedAt: r.returnedAt?.toISOString() ?? null,
        returnConfirmedAt: r.returnConfirmedAt?.toISOString() ?? null,
      })),
      nextCursor,
    };
  }

  // ------------------------------------------------------------------
  // Shared eligibility recheck — consumed by the allocation service at
  // assignment, handover, and start. Everything re-validated live:
  // active employee, company-wide machinery eligibility, per-site
  // suspension. Competency/document/conflict checks stay in the
  // allocation service (they are machine- and interval-aware).
  // ------------------------------------------------------------------

  /** Throws 409 OPERATOR_NOT_ELIGIBLE when the operator cannot serve at
   *  this site right now. Safe to call inside the allocation transaction —
   *  reads only, no writes. Operators without a profile row are NOT
   *  blocked: registration is a management convenience, qualification is
   *  the competency system's job. A profile row, when present, is
   *  authoritative for its own eligibility flags. */
  async assertOperatorUsableAtSite(
    tx: Tx,
    companyId: string,
    operatorEmployeeId: string,
    siteId: string,
  ): Promise<void> {
    const profile = await tx.machineOperatorProfile.findFirst({
      where: { companyId, employeeId: operatorEmployeeId },
      select: { eligibility: true },
    });
    if (profile !== null && profile.eligibility !== 'ACTIVE') {
      throw new AppError(
        409,
        'OPERATOR_NOT_ELIGIBLE',
        'the operator is not machinery-eligible — reactivate eligibility before assignment',
      );
    }
    const suspension = await tx.machineOperatorSiteSuspension.findFirst({
      where: { companyId, employeeId: operatorEmployeeId, siteId, status: 'OPEN' },
      select: { id: true },
    });
    if (suspension !== null) {
      throw new AppError(
        409,
        'OPERATOR_SUSPENDED_AT_SITE',
        'the operator is suspended at this site — lift the suspension or choose another operator',
      );
    }
  }
}

function assertDateOnlyLocal(field: string, value: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) fail(field, 'must be a YYYY-MM-DD date string');
  const d = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime())) fail(field, 'is not a valid calendar date');
}

function encodeCursor(createdAt: Date, id: string): string {
  return Buffer.from(JSON.stringify({ c: createdAt.toISOString(), i: id }), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string | undefined): { createdAt: Date; id: string } | null {
  if (cursor === undefined || cursor.length === 0) return null;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { c: string; i: string };
    return { createdAt: new Date(parsed.c), id: parsed.i };
  } catch {
    throw new AppError(422, 'MACHINERY_VALIDATION', 'cursor: malformed cursor');
  }
}
