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
  MachineryIdempotencyConflictError,
  MachineryVersionConflictError,
} from './errors.js';
import { fail } from './validation.js';
import { resolveSequenceCode } from '../sequence/service.js';
import { commandFingerprint } from '../workflow-instance/fingerprint.js';
import { utcToWallClock, wallClockToUtc } from './timezone.js';

export const OP_OPERATOR_VIEW = 'MACHINERY_OPERATOR_VIEW';
export const OP_OPERATOR_REGISTER = 'MACHINERY_OPERATOR_REGISTER';
export const OP_OPERATOR_UPDATE = 'MACHINERY_OPERATOR_UPDATE';
export const OP_OPERATOR_DOC_VIEW = 'MACHINERY_OPERATOR_DOCUMENT_VIEW';
export const OP_OPERATOR_SENSITIVE_VIEW = 'MACHINERY_OPERATOR_SENSITIVE_DOCUMENT_VIEW';
export const OP_OPERATOR_ELIGIBILITY_VIEW = 'MACHINERY_OPERATOR_ELIGIBILITY_VIEW';
export const OP_OPERATOR_HISTORY_VIEW = 'MACHINERY_OPERATOR_HISTORY_VIEW';
export const OP_OPERATOR_SITE_SUSPEND = 'MACHINERY_OPERATOR_SITE_SUSPEND';
export const OP_OPERATOR_SITE_REINSTATE = 'MACHINERY_OPERATOR_SITE_REINSTATE';

/** Managed-worker classification on Employee.workerClass — account-less by
 *  construction. The DB CHECK guarantees principalId stays NULL; the invite
 *  path additionally refuses these employees with EMPLOYEE_MANAGED_NO_LOGIN. */
export const WORKER_CLASS_MANAGED = 'MANAGED_WORKER';

/** Operator sourcing kinds — deliberately disjoint so a machine-supplied
 *  contractor operator needs no contradictory enum combination:
 *    COMPANY_EMPLOYED     — employed by this company (no external refs)
 *    INDEPENDENT_HIRE     — hired/rented directly, no contractor/provider link
 *    MACHINE_SUPPLIED     — operator arrived together with a machine
 *    CONTRACTOR_SUPPLIED  — supplied by a contractor/subcontractor
 */
export const OPERATOR_SOURCE_KINDS = new Set([
  'COMPANY_EMPLOYED',
  'INDEPENDENT_HIRE',
  'MACHINE_SUPPLIED',
  'CONTRACTOR_SUPPLIED',
]);

const ENGAGEMENT_TYPES = new Set([
  'DIRECT_EMPLOYEE',
  'CONTRACTOR_WORKER',
  'DAILY_WAGE',
  'APPRENTICE',
  'CONSULTANT',
  'OTHER',
]);

const OPERATOR_EVENT_ACTIONS = [
  'OPERATOR_ASSIGNED',
  'OPERATOR_REASSIGNED',
  'OPERATOR_UNASSIGNED',
] as const;

interface OperatorEventRow {
  action: string;
  payloadJson: Prisma.JsonValue | null;
  createdAt: Date;
}

/** Terminal allocation statuses — work on these is never "ongoing". */
const ALLOCATION_TERMINAL = new Set(['COMPLETED', 'CANCELLED', 'NO_SHOW', 'RELEASED']);

const DEFAULT_TIMEZONE = 'Asia/Kolkata';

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

export interface OperatorReadinessPendingItem {
  code: string;
  message: string;
}

export interface OperatorReadinessSummary {
  isQualifiedForAssignment: boolean;
  eligibility: string;
  activeSiteSuspensionsCount: number;
  verifiedDocumentsCount: number;
  pendingDocumentsCount: number;
  verifiedCompetenciesCount: number;
  pendingCompetenciesCount: number;
  pendingItems: OperatorReadinessPendingItem[];
}

function buildOperatorReadinessSummary(
  eligibility: string,
  activeSiteSuspensionsCount: number,
  docs: { documentType: string; verificationStatus: string }[],
  applicabilities: { competency: string; status: string }[],
): OperatorReadinessSummary {
  const verifiedDocs = docs.filter((d) => d.verificationStatus === 'VERIFIED');
  const pendingDocs = docs.filter((d) => d.verificationStatus === 'PENDING');
  const operatorComps = applicabilities.filter((c) => c.competency === 'OPERATOR');
  const verifiedComps = operatorComps.filter((c) => c.status === 'APPROVED');
  const pendingComps = operatorComps.filter((c) => c.status === 'PENDING_REVIEW');

  const pendingItems: OperatorReadinessPendingItem[] = [];
  if (eligibility !== 'ACTIVE') {
    pendingItems.push({
      code: 'ELIGIBILITY_INACTIVE',
      message: `Operator profile eligibility is ${eligibility}`,
    });
  }
  if (activeSiteSuspensionsCount > 0) {
    pendingItems.push({
      code: 'SITE_SUSPENDED',
      message: `Active suspension at ${activeSiteSuspensionsCount} site(s)`,
    });
  }
  if (docs.length === 0) {
    pendingItems.push({
      code: 'NO_DOCUMENTS',
      message: 'No operator qualification documents uploaded',
    });
  } else if (pendingDocs.length > 0) {
    const types = [...new Set(pendingDocs.map((d) => d.documentType))].join(', ');
    pendingItems.push({
      code: 'DOCUMENT_VERIFICATION_PENDING',
      message: `${pendingDocs.length} document(s) pending verification (${types})`,
    });
  }
  if (verifiedComps.length === 0) {
    if (pendingComps.length > 0) {
      pendingItems.push({
        code: 'COMPETENCY_REVIEW_PENDING',
        message: `${pendingComps.length} OPERATOR competency applicability pending independent review`,
      });
    } else {
      pendingItems.push({
        code: 'NO_VERIFIED_COMPETENCY',
        message: 'No APPROVED OPERATOR competency applicability assigned',
      });
    }
  }

  return {
    isQualifiedForAssignment:
      eligibility === 'ACTIVE' && verifiedComps.length > 0 && verifiedDocs.length > 0,
    eligibility,
    activeSiteSuspensionsCount,
    verifiedDocumentsCount: verifiedDocs.length,
    pendingDocumentsCount: pendingDocs.length,
    verifiedCompetenciesCount: verifiedComps.length,
    pendingCompetenciesCount: pendingComps.length,
    pendingItems,
  };
}

const ENGAGEMENT_SELECT = {
  id: true,
  companyId: true,
  employeeId: true,
  profileId: true,
  sourceKind: true,
  contractorId: true,
  providerId: true,
  machineId: true,
  managingDepartmentId: true,
  siteId: true,
  projectId: true,
  engagementStartDate: true,
  engagementEndDate: true,
  remarks: true,
  status: true,
  openedByPrincipalId: true,
  openedAt: true,
  closedByPrincipalId: true,
  closedAt: true,
  closeReason: true,
  createdAt: true,
  contractor: { select: { code: true, name: true, type: true } },
  provider: { select: { code: true, name: true } },
  machine: { select: { code: true, name: true } },
  managingDepartment: { select: { code: true, name: true } },
  site: { select: { code: true, name: true } },
} as const;

type EngagementSummary = Prisma.MachineOperatorEngagementGetPayload<{
  select: typeof ENGAGEMENT_SELECT;
}>;

/** Safe projection of a sourcing row — organizational references only,
 *  never personal data. */
function engagementToItem(e: EngagementSummary) {
  return {
    id: e.id,
    sourceKind: e.sourceKind,
    contractorId: e.contractorId,
    contractorCode: e.contractor?.code ?? null,
    contractorName: e.contractor?.name ?? null,
    contractorType: e.contractor?.type ?? null,
    providerId: e.providerId,
    providerCode: e.provider?.code ?? null,
    providerName: e.provider?.name ?? null,
    machineId: e.machineId,
    machineCode: e.machine?.code ?? null,
    machineName: e.machine?.name ?? null,
    managingDepartmentId: e.managingDepartmentId,
    managingDepartmentCode: e.managingDepartment.code,
    managingDepartmentName: e.managingDepartment.name,
    siteId: e.siteId,
    siteCode: e.site.code,
    siteName: e.site.name,
    projectId: e.projectId,
    engagementStartDate: dateOnly(e.engagementStartDate),
    engagementEndDate: dateOnly(e.engagementEndDate),
    remarks: e.remarks,
    status: e.status,
    openedByPrincipalId: e.openedByPrincipalId,
    openedAt: e.openedAt.toISOString(),
    closedByPrincipalId: e.closedByPrincipalId,
    closedAt: e.closedAt?.toISOString() ?? null,
    closeReason: e.closeReason,
    createdAt: e.createdAt.toISOString(),
  };
}

export class MachineOperatorService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly ops: OperatorOperationAccess,
    /** Optional media URL signer so operator list & detail responses include signed profile photos. */
    private readonly signDocumentUrl?: (companyId: string, documentId: string) => string,
  ) {}

  private signUrl(companyId: string, documentId: string | null): string | null {
    if (!documentId || !this.signDocumentUrl) return null;
    return this.signDocumentUrl(companyId, documentId);
  }

  private tx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.prisma.$transaction((tx) => fn(tx as Tx));
  }

  private async requireEmployee(actor: ActorContext, companyId: string) {
    const emp = await this.prisma.employee.findFirst({
      where: { companyId, principalId: actor.actorId, status: 'ACTIVE' },
      select: { id: true },
    });
    if (emp === null) {
      throw new ForbiddenError(
        'NOT_AN_EMPLOYEE',
        'only active employees can use the operator registry',
      );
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
    const covered = await this.ops.departmentsWhereOperationEffective(
      actor,
      companyId,
      opKey,
      deptIds,
    );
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
    const covered = await this.ops.departmentsWhereOperationEffective(
      actor,
      companyId,
      opKey,
      deptIds,
    );
    if (covered.size === 0) {
      throw new ForbiddenError(
        'OPERATION_NOT_ASSIGNED',
        `the operation ${opKey} is not effective at any department covering this site`,
      );
    }
    return site;
  }

  /** Site-scoped authority for a managed operator: when the operator has an
   *  OPEN engagement, the operation must be effective at a department whose
   *  scope covers the engagement's site — machinery or PI/PD. This is the
   *  fix for the "any one Machinery department" gap: a machinery grant at an
   *  unrelated site never unlocks this operator's records. With no open
   *  engagement the operator is not site-bound and falls back to the
   *  company-wide machinery-dept rule. Returns the engagement (or null). */
  private async assertManagedOperatorAuthority(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    opKey: string,
  ): Promise<EngagementSummary | null> {
    const engagement = await this.prisma.machineOperatorEngagement.findFirst({
      where: { companyId, employeeId, status: 'OPEN' },
      select: ENGAGEMENT_SELECT,
    });
    if (engagement === null) {
      await this.assertMachineryOp(actor, companyId, opKey);
      return null;
    }
    await this.assertSiteCoveringOp(actor, companyId, engagement.siteId, opKey);
    return engagement;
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
    if (
      input.dateOfBirth !== undefined &&
      new Date(`${input.dateOfBirth}T00:00:00Z`) > new Date()
    ) {
      fail('dateOfBirth', 'cannot be in the future');
    }
    return this.tx(async (tx) => {
      if (input.profilePhotoDocumentId !== undefined) {
        await this.assertProfilePhotoDocument(
          tx,
          companyId,
          input.profilePhotoDocumentId,
          input.employeeId,
        );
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
            dateOfBirth:
              input.dateOfBirth !== undefined
                ? new Date(`${input.dateOfBirth}T00:00:00Z`)
                : existing.dateOfBirth,
            currentAddress: input.currentAddress ?? existing.currentAddress,
            permanentAddress: input.permanentAddress ?? existing.permanentAddress,
            profilePhotoDocumentId: input.profilePhotoDocumentId ?? existing.profilePhotoDocumentId,
            experienceStartDate:
              input.experienceStartDate !== undefined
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
          dateOfBirth:
            input.dateOfBirth !== undefined ? new Date(`${input.dateOfBirth}T00:00:00Z`) : null,
          currentAddress: input.currentAddress ?? null,
          permanentAddress: input.permanentAddress ?? null,
          profilePhotoDocumentId: input.profilePhotoDocumentId ?? null,
          experienceStartDate:
            input.experienceStartDate !== undefined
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
      fail(
        'profilePhotoDocumentId',
        'the photo document must belong to the operator’s own employee documents',
      );
    }
  }

  // ------------------------------------------------------------------
  // Reads — tiered projections
  // ------------------------------------------------------------------

  /** Public tier — safe for any allocation participant. Never includes
   *  DOB/address/photo references/notes. Sourcing refs (contractor/provider/
   *  machine codes) are organizational facts, not personal data — safe here;
   *  government identifiers never appear in ANY tier. */
  private toPublic(
    row: ProfileRow,
    employee: {
      employeeCode: string;
      displayName: string;
      designation: string | null;
      status: string;
      workerClass: string;
    },
    suspensions: { siteId: string; status: string }[],
    engagement: EngagementSummary | null = null,
  ) {
    return {
      employeeId: row.employeeId,
      employeeCode: employee.employeeCode,
      displayName: employee.displayName,
      designation: employee.designation,
      employeeStatus: employee.status,
      workerClass: employee.workerClass,
      managedWorker: employee.workerClass === WORKER_CLASS_MANAGED,
      // Managed workers can never hold a Principal — stated explicitly so
      // clients never attempt an invite/claim flow for them.
      loginCapable: employee.workerClass !== WORKER_CLASS_MANAGED,
      sourceKind: engagement?.sourceKind ?? null,
      currentEngagement: engagement === null ? null : engagementToItem(engagement),
      eligibility: row.eligibility,
      suspendedSiteIds: suspensions.filter((s) => s.status === 'OPEN').map((s) => s.siteId),
      experienceStartDate: dateOnly(row.experienceStartDate),
      profilePhotoDocumentId: row.profilePhotoDocumentId,
      profilePhotoUrl: this.signUrl(row.companyId, row.profilePhotoDocumentId),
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
    const [employee, suspensions, engagement, docRows, compRows] = await Promise.all([
      tx.employee.findFirstOrThrow({
        where: { id: row.employeeId, companyId },
        select: {
          employeeCode: true,
          displayName: true,
          designation: true,
          tradeCategory: true,
          status: true,
          workerClass: true,
          engagementType: true,
          contactPhone: true,
          contactEmail: true,
          emergencyContactName: true,
          emergencyContactPhone: true,
          joiningDate: true,
        },
      }),
      tx.machineOperatorSiteSuspension.findMany({
        where: { companyId, employeeId: row.employeeId, status: 'OPEN' },
        select: { siteId: true, status: true },
      }),
      tx.machineOperatorEngagement.findFirst({
        where: { companyId, employeeId: row.employeeId, status: 'OPEN' },
        select: ENGAGEMENT_SELECT,
      }),
      tx.employeeDocument.findMany({
        where: { companyId, employeeId: row.employeeId },
        orderBy: [{ createdAt: 'desc' }],
        select: {
          id: true,
          documentId: true,
          documentType: true,
          title: true,
          documentNumber: true,
          issuingAuthority: true,
          issueDate: true,
          expiryDate: true,
          verificationStatus: true,
          createdAt: true,
          document: {
            select: {
              originalFileName: true,
              contentType: true,
              sizeBytes: true,
              status: true,
            },
          },
        },
      }),
      tx.machineCompetencyApplicability.findMany({
        where: { companyId, employeeId: row.employeeId },
        orderBy: [{ createdAt: 'desc' }],
        select: {
          id: true,
          competency: true,
          categoryId: true,
          machineTypeKey: true,
          manufacturerKey: true,
          modelKey: true,
          employeeDocumentId: true,
          status: true,
          evaluationOutcome: true,
          evaluationReason: true,
          validFrom: true,
          validUntil: true,
          version: true,
        },
      }),
    ]);
    const docs = tier === 'RESTRICTED' ? docRows : [];
    const readinessSummary = buildOperatorReadinessSummary(
      row.eligibility,
      suspensions.length,
      docRows,
      compRows,
    );
    const base = this.toPublic(row, employee, suspensions, engagement);
    if (tier === 'PUBLIC') {
      return {
        ...base,
        tradeCategory: employee.tradeCategory,
        readinessSummary,
        tier: 'PUBLIC' as const,
      };
    }
    const categoryIds = [
      ...new Set(compRows.map((c) => c.categoryId).filter((id): id is string => id !== null)),
    ];
    const categories =
      categoryIds.length > 0
        ? await tx.machineryCategory.findMany({
            where: { companyId, id: { in: categoryIds } },
            select: { id: true, key: true, name: true },
          })
        : [];
    const catMap = new Map(categories.map((c) => [c.id, c]));
    return {
      ...base,
      tradeCategory: employee.tradeCategory,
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
      eligibilityReason: row.eligibilityReason,
      notes: row.notes,
      readinessSummary,
      competencyApplicabilities: compRows.map((c) => {
        const cat = c.categoryId ? catMap.get(c.categoryId) : undefined;
        return {
          id: c.id,
          competency: c.competency,
          categoryId: c.categoryId,
          categoryKey: cat?.key ?? null,
          categoryName: cat?.name ?? null,
          machineTypeKey: c.machineTypeKey,
          manufacturerKey: c.manufacturerKey,
          modelKey: c.modelKey,
          employeeDocumentId: c.employeeDocumentId,
          status: c.status,
          evaluationOutcome: c.evaluationOutcome,
          evaluationReason: c.evaluationReason,
          validFrom: dateOnly(c.validFrom),
          validUntil: dateOnly(c.validUntil),
          version: c.version,
        };
      }),
      documents: docs.map((d) => ({
        id: d.id,
        documentId: d.documentId,
        documentType: d.documentType,
        title: d.title,
        documentNumber: d.documentNumber,
        issuingAuthority: d.issuingAuthority,
        issueDate: dateOnly(d.issueDate),
        expiryDate: dateOnly(d.expiryDate),
        verificationStatus: d.verificationStatus,
        url: this.signUrl(companyId, d.documentId),
        originalFileName: d.document?.originalFileName ?? null,
        contentType: d.document?.contentType ?? null,
        sizeBytes: d.document?.sizeBytes ?? null,
        createdAt: d.createdAt.toISOString(),
      })),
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
      actor,
      companyId,
      OP_OPERATOR_SENSITIVE_VIEW,
      deptIds,
    );
    return covered.size > 0;
  }

  /** Sensitive-view for a specific operator — site-covering authority when
   *  an open engagement binds the operator to a site, else machinery-any. */
  private async canReadSensitiveForOperator(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
  ): Promise<boolean> {
    const engagement = await this.prisma.machineOperatorEngagement.findFirst({
      where: { companyId, employeeId, status: 'OPEN' },
      select: { siteId: true },
    });
    if (engagement === null) return this.canReadSensitive(actor, companyId);
    try {
      const site = await this.loadSite(companyId, engagement.siteId);
      const deptIds = await this.departmentsCoveringSite(companyId, site);
      const covered = await this.ops.departmentsWhereOperationEffective(
        actor,
        companyId,
        OP_OPERATOR_SENSITIVE_VIEW,
        deptIds,
      );
      return covered.size > 0;
    } catch {
      return false;
    }
  }

  /** Registry list — PUBLIC tier only, cursor paginated. Broad reads never
   *  leak restricted fields regardless of caller authority. */
  async list(
    actor: ActorContext,
    companyId: string,
    filter: {
      q?: string | undefined;
      eligibility?: string | undefined;
      workerClass?: string | undefined;
      sourceKind?: string | undefined;
      siteId?: string | undefined;
      cursor?: string | undefined;
      limit: number;
    },
  ) {
    await this.requireEmployee(actor, companyId);
    await this.assertMachineryOp(actor, companyId, OP_OPERATOR_VIEW);
    if (
      filter.workerClass !== undefined &&
      filter.workerClass !== 'STANDARD' &&
      filter.workerClass !== WORKER_CLASS_MANAGED
    ) {
      fail('workerClass', 'must be STANDARD or MANAGED_WORKER');
    }
    if (filter.sourceKind !== undefined && !OPERATOR_SOURCE_KINDS.has(filter.sourceKind)) {
      fail('sourceKind', 'unknown operator source kind');
    }
    const cursor = decodeCursor(filter.cursor);
    const employeeFilter: Record<string, unknown> = {};
    if (filter.q !== undefined && filter.q.trim().length > 0) {
      employeeFilter.displayName = { contains: filter.q.trim(), mode: 'insensitive' };
    }
    if (filter.workerClass !== undefined) employeeFilter.workerClass = filter.workerClass;
    const rows = await this.prisma.machineOperatorProfile.findMany({
      where: {
        companyId,
        ...(filter.eligibility !== undefined ? { eligibility: filter.eligibility } : {}),
        ...(cursor !== null
          ? {
              OR: [
                { createdAt: { lt: cursor.createdAt } },
                { createdAt: cursor.createdAt, id: { lt: cursor.id } },
              ],
            }
          : {}),
        ...(Object.keys(employeeFilter).length > 0 ? { employee: employeeFilter } : {}),
        ...(filter.sourceKind !== undefined || filter.siteId !== undefined
          ? {
              engagements: {
                some: {
                  status: 'OPEN',
                  ...(filter.sourceKind !== undefined ? { sourceKind: filter.sourceKind } : {}),
                  ...(filter.siteId !== undefined ? { siteId: filter.siteId } : {}),
                },
              },
            }
          : {}),
      },
      select: PROFILE_SELECT,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: filter.limit + 1,
    });
    const page = rows.slice(0, filter.limit);
    const lastRow = page.at(-1);
    const nextCursor =
      rows.length > filter.limit && lastRow !== undefined
        ? encodeCursor(lastRow.createdAt, lastRow.id)
        : null;
    const empIds = page.map((r) => r.employeeId);
    const [employees, suspensions, engagements, docRows, compRows] = await Promise.all([
      this.prisma.employee.findMany({
        where: { companyId, id: { in: empIds } },
        select: {
          id: true,
          employeeCode: true,
          displayName: true,
          designation: true,
          status: true,
          workerClass: true,
        },
      }),
      this.prisma.machineOperatorSiteSuspension.findMany({
        where: { companyId, employeeId: { in: empIds }, status: 'OPEN' },
        select: { employeeId: true, siteId: true, status: true },
      }),
      this.prisma.machineOperatorEngagement.findMany({
        where: { companyId, employeeId: { in: empIds }, status: 'OPEN' },
        select: ENGAGEMENT_SELECT,
      }),
      empIds.length > 0
        ? this.prisma.employeeDocument.findMany({
            where: { companyId, employeeId: { in: empIds } },
            select: { employeeId: true, documentType: true, verificationStatus: true },
          })
        : Promise.resolve([]),
      empIds.length > 0
        ? this.prisma.machineCompetencyApplicability.findMany({
            where: { companyId, employeeId: { in: empIds } },
            select: { employeeId: true, competency: true, status: true },
          })
        : Promise.resolve([]),
    ]);
    const empById = new Map(employees.map((e) => [e.id, e]));
    const engByEmp = new Map(engagements.map((e) => [e.employeeId, e]));
    const items = page.flatMap((r) => {
      const employee = empById.get(r.employeeId);
      if (employee === undefined) return [];
      const empSuspensions = suspensions.filter((x) => x.employeeId === r.employeeId);
      const empDocs = docRows.filter((d) => d.employeeId === r.employeeId);
      const empComps = compRows.filter((c) => c.employeeId === r.employeeId);
      const summary = buildOperatorReadinessSummary(
        r.eligibility,
        empSuspensions.length,
        empDocs,
        empComps,
      );
      const qualificationStatus = summary.isQualifiedForAssignment
        ? ('QUALIFIED' as const)
        : summary.pendingDocumentsCount > 0 || summary.pendingCompetenciesCount > 0
          ? ('PENDING_REVIEW' as const)
          : ('UNQUALIFIED' as const);
      return [
        {
          ...this.toPublic(
            r,
            employee,
            empSuspensions,
            engByEmp.get(r.employeeId) ?? null,
          ),
          qualificationStatus,
          pendingCount: summary.pendingItems.length,
        },
      ];
    });
    return { items, nextCursor };
  }

  /** Operator detail — tier decided live from the caller's current
   *  authority. PUBLIC for ordinary viewers; RESTRICTED only with the
   *  sensitive-view operation effective right now. */
  async get(actor: ActorContext, companyId: string, employeeId: string) {
    await this.requireEmployee(actor, companyId);
    await this.assertMachineryOp(actor, companyId, OP_OPERATOR_VIEW);
    const [row, employee] = await Promise.all([
      this.prisma.machineOperatorProfile.findFirst({
        where: { companyId, employeeId },
        select: PROFILE_SELECT,
      }),
      this.prisma.employee.findFirst({
        where: { id: employeeId, companyId },
        select: { workerClass: true },
      }),
    ]);
    if (row === null || employee === null) {
      throw new MachineryEntityNotFoundError('MACHINE_OPERATOR_PROFILE');
    }
    // Managed workers are site-bound: sensitive detail requires the
    // sensitive-view op at a department covering the engagement site — a
    // machinery grant at an unrelated site does not unlock personal fields.
    const tier =
      employee.workerClass === WORKER_CLASS_MANAGED
        ? (await this.canReadSensitiveForOperator(actor, companyId, employeeId))
          ? 'RESTRICTED'
          : 'PUBLIC'
        : (await this.canReadSensitive(actor, companyId))
          ? 'RESTRICTED'
          : 'PUBLIC';
    return this.prisma.$transaction(async (tx) => this.toDetail(tx as Tx, companyId, row, tier));
  }

  // ------------------------------------------------------------------
  // Update + eligibility
  // ------------------------------------------------------------------

  /** Mutation authority for operator registry writes. Managed workers are
   *  site-bound through their open engagement — the update op must be
   *  effective at a department covering that site (machinery or PI/PD), so
   *  a machinery grant at an unrelated site cannot edit them. Ordinary
   *  operators keep the company-wide machinery-dept rule. */
  private async assertOperatorUpdateAuthority(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
  ): Promise<void> {
    const emp = await this.prisma.employee.findFirst({
      where: { id: employeeId, companyId },
      select: { workerClass: true },
    });
    if (emp !== null && emp.workerClass === WORKER_CLASS_MANAGED) {
      await this.assertManagedOperatorAuthority(actor, companyId, employeeId, OP_OPERATOR_UPDATE);
      return;
    }
    await this.assertMachineryOp(actor, companyId, OP_OPERATOR_UPDATE);
  }

  async update(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    input: {
      displayName?: string | undefined;
      engagementType?: string | null | undefined;
      designation?: string | null | undefined;
      tradeCategory?: string | null | undefined;
      joiningDate?: string | null | undefined;
      contactPhone?: string | null | undefined;
      contactEmail?: string | null | undefined;
      emergencyContactName?: string | null | undefined;
      emergencyContactPhone?: string | null | undefined;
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
    await this.assertOperatorUpdateAuthority(actor, companyId, employeeId);
    if (input.displayName !== undefined) {
      const trimmed = input.displayName.trim();
      if (trimmed.length === 0 || trimmed.length > 200) {
        fail('displayName', '1–200 chars');
      }
    }
    if (
      input.engagementType !== undefined &&
      input.engagementType !== null &&
      !ENGAGEMENT_TYPES.has(input.engagementType)
    ) {
      fail('engagementType', 'invalid engagement type');
    }
    if (input.joiningDate !== undefined && input.joiningDate !== null) {
      assertDateOnlyLocal('joiningDate', input.joiningDate);
    }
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
        await this.assertProfilePhotoDocument(
          tx,
          companyId,
          input.profilePhotoDocumentId,
          employeeId,
        );
      }
      const employeePatch: Prisma.EmployeeUncheckedUpdateManyInput = {};
      if (input.displayName !== undefined) employeePatch.displayName = input.displayName.trim();
      if (input.engagementType !== undefined)
        employeePatch.engagementType = input.engagementType as never;
      if (input.designation !== undefined) employeePatch.designation = input.designation;
      if (input.tradeCategory !== undefined) employeePatch.tradeCategory = input.tradeCategory;
      if (input.joiningDate !== undefined) {
        employeePatch.joiningDate =
          input.joiningDate === null ? null : new Date(`${input.joiningDate}T00:00:00Z`);
      }
      if (input.contactPhone !== undefined) employeePatch.contactPhone = input.contactPhone;
      if (input.contactEmail !== undefined) employeePatch.contactEmail = input.contactEmail;
      if (input.emergencyContactName !== undefined)
        employeePatch.emergencyContactName = input.emergencyContactName;
      if (input.emergencyContactPhone !== undefined)
        employeePatch.emergencyContactPhone = input.emergencyContactPhone;

      const patch: Prisma.MachineOperatorProfileUncheckedUpdateInput = {};
      if (input.dateOfBirth !== undefined) {
        patch.dateOfBirth =
          input.dateOfBirth === null ? null : new Date(`${input.dateOfBirth}T00:00:00Z`);
      }
      if (input.currentAddress !== undefined) patch.currentAddress = input.currentAddress;
      if (input.permanentAddress !== undefined) patch.permanentAddress = input.permanentAddress;
      if (input.profilePhotoDocumentId !== undefined)
        patch.profilePhotoDocumentId = input.profilePhotoDocumentId;
      if (input.experienceStartDate !== undefined) {
        patch.experienceStartDate =
          input.experienceStartDate === null
            ? null
            : new Date(`${input.experienceStartDate}T00:00:00Z`);
      }
      if (input.notes !== undefined) patch.notes = input.notes;
      const updated = await tx.machineOperatorProfile.updateMany({
        where: { id: existing.id, companyId, version: input.expectedVersion },
        data: { ...patch, version: { increment: 1 } },
      });
      if (updated.count === 0) throw new MachineryVersionConflictError();
      if (Object.keys(employeePatch).length > 0) {
        await tx.employee.updateMany({
          where: { id: employeeId, companyId },
          data: { ...employeePatch, version: { increment: 1 } },
        });
      }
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
    await this.assertOperatorUpdateAuthority(actor, companyId, employeeId);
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
    const site = await this.assertSiteCoveringOp(
      actor,
      companyId,
      input.siteId,
      OP_OPERATOR_SITE_SUSPEND,
    );
    if (!(await this.apiScopeCoversSite(actor.actorId, companyId, site))) {
      throw new ForbiddenError(
        'REQUEST_SCOPE_DENIED',
        'the caller’s machinery scope does not cover this site',
      );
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
        throw new AppError(
          409,
          'OPERATOR_ALREADY_SUSPENDED_AT_SITE',
          'an open suspension already exists at this site',
        );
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
          throw new AppError(
            409,
            'OPERATOR_ALREADY_SUSPENDED_AT_SITE',
            'an open suspension already exists at this site',
          );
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
      return {
        suspensionId: id,
        employeeId,
        siteId: input.siteId,
        status: 'OPEN',
        suspendedAt: now.toISOString(),
      };
    });
  }

  async reinstateAtSite(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    input: { siteId: string; reason: string },
  ) {
    await this.requireEmployee(actor, companyId);
    const site = await this.assertSiteCoveringOp(
      actor,
      companyId,
      input.siteId,
      OP_OPERATOR_SITE_REINSTATE,
    );
    if (!(await this.apiScopeCoversSite(actor.actorId, companyId, site))) {
      throw new ForbiddenError(
        'REQUEST_SCOPE_DENIED',
        'the caller’s machinery scope does not cover this site',
      );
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
      return {
        suspensionId: open.id,
        employeeId,
        siteId: input.siteId,
        status: 'LIFTED',
        liftedAt: now.toISOString(),
      };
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
          ? {
              OR: [
                { createdAt: { lt: cursor.createdAt } },
                { createdAt: cursor.createdAt, id: { lt: cursor.id } },
              ],
            }
          : {}),
      },
      select: {
        id: true,
        code: true,
        machineId: true,
        siteId: true,
        status: true,
        reservedStartAt: true,
        reservedEndAt: true,
        workStartedAt: true,
        workFinishedAt: true,
        returnedAt: true,
        returnConfirmedAt: true,
        createdAt: true,
        machine: { select: { code: true, name: true } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: filter.limit + 1,
    });
    const page = rows.slice(0, filter.limit);
    const lastRow = page.at(-1);
    const nextCursor =
      rows.length > filter.limit && lastRow !== undefined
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
  // Managed, account-less operators — direct registration
  // ------------------------------------------------------------------
  //
  // A managed operator is a workforce-only identity: Employee with
  // workerClass = MANAGED_WORKER and principalId NULL — a database CHECK
  // makes the NULL permanent, and the invite/provisioning path refuses
  // these employees outright. Registration here creates the employee,
  // the managing-department membership, the operator profile, the first
  // sourcing engagement, document links, audit and notification — all in
  // one transaction. No Principal, claim token, credential, or role
  // assignment is ever created, and nothing about registration implies
  // qualification: competency stays with the verified-evaluation flow.

  async registerManaged(actor: ActorContext, companyId: string, input: ManagedRegistrationInput) {
    await this.requireEmployee(actor, companyId);
    const displayName = input.displayName.trim();
    if (displayName.length === 0 || displayName.length > 200) {
      fail('displayName', '1–200 chars');
    }
    if (!ENGAGEMENT_TYPES.has(input.engagementType)) {
      fail('engagementType', 'unsupported engagement type');
    }
    if (
      (input.emergencyContactName === undefined) !==
      (input.emergencyContactPhone === undefined)
    ) {
      fail('emergencyContact', 'emergency contact name and phone must be provided together');
    }
    for (const f of [
      'dateOfBirth',
      'experienceStartDate',
      'joiningDate',
      'engagementStartDate',
      'engagementEndDate',
    ] as const) {
      const v = input[f];
      if (v !== undefined) assertDateOnlyLocal(f, v);
    }
    if (
      input.dateOfBirth !== undefined &&
      new Date(`${input.dateOfBirth}T00:00:00Z`) > new Date()
    ) {
      fail('dateOfBirth', 'cannot be in the future');
    }
    if (
      input.engagementStartDate !== undefined &&
      input.engagementEndDate !== undefined &&
      input.engagementEndDate < input.engagementStartDate
    ) {
      fail('engagementEndDate', 'must not precede engagementStartDate');
    }
    const docs = input.documents ?? [];
    const seenDocIds = new Set<string>();
    for (const d of docs) {
      if (seenDocIds.has(d.documentId)) fail('documents', 'duplicate documentId');
      seenDocIds.add(d.documentId);
      if (d.title.trim().length === 0) fail('documents', 'document title is required');
    }
    if (
      input.profilePhotoDocumentId !== undefined &&
      !docs.some((d) => d.documentId === input.profilePhotoDocumentId)
    ) {
      // The photo must be owned by THIS employee — for a new identity the
      // only way is to attach it in the same call.
      fail(
        'profilePhotoDocumentId',
        'must also appear in documents[] so it is linked to the new employee',
      );
    }
    // Site-covering authority: machinery or PI/PD department covering the
    // declared site — a grant at an unrelated site never registers here.
    const site = await this.assertSiteCoveringOp(
      actor,
      companyId,
      input.siteId,
      OP_OPERATOR_REGISTER,
    );
    const dept = await this.prisma.department.findFirst({
      where: { id: input.managingDepartmentId, companyId },
      select: {
        id: true,
        status: true,
        category: true,
        scopeType: true,
        siteId: true,
        projectId: true,
        baseHeadOfficeId: true,
      },
    });
    if (dept?.status !== 'ACTIVE' || dept.category !== 'MACHINERY') {
      fail('managingDepartmentId', 'must be an active machinery department of this company');
    }
    if (!(
      dept.scopeType === 'COMPANY' ||
      (dept.scopeType === 'SITE' && dept.siteId === site.id) ||
      (dept.scopeType === 'PROJECT' && dept.projectId === site.projectId) ||
      (dept.scopeType === 'HEAD_OFFICE' && dept.baseHeadOfficeId === site.project.headOfficeId)
    )) {
      fail(
        'managingDepartmentId',
        'the managing department’s scope does not cover the authorized site',
      );
    }
    // Idempotency fingerprint covers the RAW request — a replay returns the
    // original response even if referenced records have since changed state.
    const fingerprint = commandFingerprint({
      displayName,
      engagementType: input.engagementType,
      siteId: site.id,
      managingDepartmentId: input.managingDepartmentId,
      sourceKind: input.sourceKind,
      contractorId: input.contractorId ?? null,
      providerId: input.providerId ?? null,
      machineId: input.machineId ?? null,
      contactPhone: input.contactPhone ?? null,
      contactEmail: input.contactEmail ?? null,
      dateOfBirth: input.dateOfBirth ?? null,
      engagementStartDate: input.engagementStartDate ?? null,
      engagementEndDate: input.engagementEndDate ?? null,
    });
    const prior = await this.prisma.machineOperatorProfile.findFirst({
      where: { companyId, idempotencyKey: input.idempotencyKey },
      select: { ...PROFILE_SELECT, idempotencyFingerprint: true },
    });
    if (prior !== null) {
      if (prior.idempotencyFingerprint !== fingerprint) {
        throw new MachineryIdempotencyConflictError();
      }
      return this.tx(async (tx) => ({
        profile: await this.toDetail(tx, companyId, prior, 'RESTRICTED'),
        engagement: await this.currentEngagementItem(tx, companyId, prior.employeeId),
        created: false,
        replayed: true,
      }));
    }
    const refs = await this.resolveEngagementRefs(companyId, input);
    const now = new Date();
    return this.tx(async (tx) => {
      const employeeCode = (
        await resolveSequenceCode(tx, companyId, 'EMPLOYEE', input.employeeCode)
      ).code;
      const employee = await tx.employee.create({
        data: {
          companyId,
          employeeCode,
          displayName,
          engagementType: input.engagementType as never,
          workerClass: WORKER_CLASS_MANAGED,
          designation: input.designation ?? null,
          tradeCategory: input.tradeCategory ?? null,
          joiningDate:
            input.joiningDate !== undefined ? new Date(`${input.joiningDate}T00:00:00Z`) : null,
          contactPhone: input.contactPhone ?? null,
          contactEmail: input.contactEmail ?? null,
          emergencyContactName: input.emergencyContactName ?? null,
          emergencyContactPhone: input.emergencyContactPhone ?? null,
        },
        select: {
          id: true,
          employeeCode: true,
          displayName: true,
          engagementType: true,
          designation: true,
          tradeCategory: true,
          joiningDate: true,
          contactPhone: true,
          contactEmail: true,
          status: true,
          principalId: true,
          workerClass: true,
        },
      });
      await tx.departmentMembership.create({
        data: {
          companyId,
          employeeId: employee.id,
          departmentId: input.managingDepartmentId,
          isPrimary: true,
        },
      });
      if (docs.length > 0) {
        const available = new Set(
          (
            await tx.document.findMany({
              where: { companyId, id: { in: docs.map((d) => d.documentId) }, status: 'AVAILABLE' },
              select: { id: true },
            })
          ).map((d) => d.id),
        );
        if (docs.some((d) => !available.has(d.documentId))) {
          fail('documents', 'not an available company document');
        }
        await tx.employeeDocument.createMany({
          data: docs.map((d) => ({
            companyId,
            employeeId: employee.id,
            documentId: d.documentId,
            documentType: d.documentType as never,
            title: d.title.trim(),
            documentNumber: d.documentNumber?.trim() ?? null,
            issuingAuthority: d.issuingAuthority?.trim() ?? null,
            issueDate: d.issueDate !== undefined ? new Date(`${d.issueDate}T00:00:00Z`) : null,
            expiryDate: d.expiryDate !== undefined ? new Date(`${d.expiryDate}T00:00:00Z`) : null,
          })),
        });
      }
      const profileId = randomUUID();
      await tx.machineOperatorProfile.create({
        data: {
          id: profileId,
          companyId,
          employeeId: employee.id,
          dateOfBirth:
            input.dateOfBirth !== undefined ? new Date(`${input.dateOfBirth}T00:00:00Z`) : null,
          currentAddress: input.currentAddress ?? null,
          permanentAddress: input.permanentAddress ?? null,
          profilePhotoDocumentId: input.profilePhotoDocumentId ?? null,
          experienceStartDate:
            input.experienceStartDate !== undefined
              ? new Date(`${input.experienceStartDate}T00:00:00Z`)
              : null,
          notes: input.notes ?? null,
          idempotencyKey: input.idempotencyKey,
          idempotencyFingerprint: fingerprint,
        },
      });
      const engagement = await tx.machineOperatorEngagement.create({
        data: {
          companyId,
          employeeId: employee.id,
          profileId,
          sourceKind: input.sourceKind,
          contractorId: refs.contractorId,
          providerId: refs.providerId,
          machineId: refs.machineId,
          managingDepartmentId: input.managingDepartmentId,
          siteId: site.id,
          projectId: site.projectId,
          engagementStartDate:
            input.engagementStartDate !== undefined
              ? new Date(`${input.engagementStartDate}T00:00:00Z`)
              : null,
          engagementEndDate:
            input.engagementEndDate !== undefined
              ? new Date(`${input.engagementEndDate}T00:00:00Z`)
              : null,
          remarks: input.remarks ?? null,
          status: 'OPEN',
          openedByPrincipalId: actor.actorId,
          openedAt: now,
        },
        select: ENGAGEMENT_SELECT,
      });
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_OPERATOR_MANAGED_REGISTERED',
          entityType: 'EMPLOYEE',
          entityId: employee.id,
          statusAfter: 'ACTIVE',
          metadata: {
            employeeCode,
            workerClass: WORKER_CLASS_MANAGED,
            profileId,
            engagementId: engagement.id,
            managingDepartmentId: input.managingDepartmentId,
            siteId: site.id,
            sourceKind: input.sourceKind,
            documentsLinked: docs.length,
          },
        }) as never,
      });
      // Notification goes to the managing department's active staff —
      // never to the operator (a managed worker has no account to notify).
      const recipientRows = await tx.departmentMembership.findMany({
        where: {
          companyId,
          departmentId: input.managingDepartmentId,
          endedAt: null,
          employee: { status: 'ACTIVE', principalId: { not: null } },
        },
        select: { employee: { select: { principalId: true } } },
        take: 25,
      });
      const recipients = recipientRows
        .map((r) => r.employee.principalId)
        .filter((p): p is string => p !== null && p !== actor.actorId);
      await this.emitOutbox(tx, companyId, {
        eventType: 'MACHINE_OPERATOR_MANAGED_REGISTERED',
        aggregateType: 'EMPLOYEE',
        aggregateId: employee.id,
        eventKey: `emp:${employee.id}:operator-managed-registered`,
        payload: {
          employeeId: employee.id,
          employeeCode,
          displayName,
          siteId: site.id,
          managingDepartmentId: input.managingDepartmentId,
          sourceKind: input.sourceKind,
          recipientPrincipalIds: recipients,
        },
      });
      const row = await tx.machineOperatorProfile.findFirstOrThrow({
        where: { id: profileId, companyId },
        select: PROFILE_SELECT,
      });
      return {
        employee: {
          id: employee.id,
          employeeCode: employee.employeeCode,
          displayName: employee.displayName,
          engagementType: employee.engagementType,
          designation: employee.designation,
          tradeCategory: employee.tradeCategory,
          joiningDate: dateOnly(employee.joiningDate),
          contactPhone: employee.contactPhone,
          contactEmail: employee.contactEmail,
          status: employee.status,
          principalId: employee.principalId,
          workerClass: employee.workerClass,
          loginCapable: false,
        },
        profile: await this.toDetail(tx, companyId, row, 'RESTRICTED'),
        engagement: engagementToItem(engagement),
        created: true,
        replayed: false,
      };
    });
  }

  /** Resolves + validates the conditional sourcing references for an
   *  engagement. Company-tenant, ACTIVE-status and machine-link consistency
   *  are enforced here so contradictory combinations can never persist. */
  private async resolveEngagementRefs(
    companyId: string,
    input: {
      sourceKind: string;
      contractorId?: string | undefined;
      providerId?: string | undefined;
      machineId?: string | undefined;
    },
  ): Promise<{ contractorId: string | null; providerId: string | null; machineId: string | null }> {
    if (!OPERATOR_SOURCE_KINDS.has(input.sourceKind)) {
      fail('sourceKind', 'unknown operator source kind');
    }
    const noRefs =
      input.sourceKind === 'COMPANY_EMPLOYED' || input.sourceKind === 'INDEPENDENT_HIRE';
    if (
      noRefs &&
      (input.contractorId !== undefined ||
        input.providerId !== undefined ||
        input.machineId !== undefined)
    ) {
      fail(
        'sourceKind',
        `${input.sourceKind} does not take contractor, provider, or machine references`,
      );
    }
    if (input.sourceKind === 'CONTRACTOR_SUPPLIED' && input.contractorId === undefined) {
      fail('contractorId', 'required for a contractor-supplied operator');
    }
    if (input.sourceKind === 'MACHINE_SUPPLIED' && input.machineId === undefined) {
      fail('machineId', 'required for a machine-supplied operator');
    }
    let contractorId: string | null = null;
    let providerId: string | null = null;
    let machineId: string | null = null;
    if (input.contractorId !== undefined) {
      const contractor = await this.prisma.contractor.findFirst({
        where: { id: input.contractorId, companyId },
        select: { id: true, status: true },
      });
      if (contractor === null) fail('contractorId', 'unknown contractor in this company');
      if (contractor.status !== 'ACTIVE') fail('contractorId', 'contractor is not active');
      contractorId = input.contractorId;
    }
    if (input.providerId !== undefined) {
      const provider = await this.prisma.machineryProvider.findFirst({
        where: { id: input.providerId, companyId },
        select: { id: true, status: true },
      });
      if (provider === null) fail('providerId', 'unknown machinery provider in this company');
      if (provider.status !== 'ACTIVE') fail('providerId', 'machinery provider is not active');
      providerId = input.providerId;
    }
    if (input.machineId !== undefined) {
      const machine = await this.prisma.machine.findFirst({
        where: { id: input.machineId, companyId },
        select: {
          id: true,
          supplierId: true,
          rentalVendorId: true,
          providingVendorId: true,
          providingContractorId: true,
        },
      });
      if (machine === null) fail('machineId', 'unknown machine in this company');
      machineId = input.machineId;
      const machineProviderIds = [
        machine.supplierId,
        machine.rentalVendorId,
        machine.providingVendorId,
      ].filter((x): x is string => x !== null);
      if (
        providerId !== null &&
        machineProviderIds.length > 0 &&
        !machineProviderIds.includes(providerId)
      ) {
        fail('providerId', 'does not match a provider recorded on the supplying machine');
      }
      if (
        contractorId !== null &&
        machine.providingContractorId !== null &&
        machine.providingContractorId !== contractorId
      ) {
        fail('contractorId', 'does not match the contractor recorded on the supplying machine');
      }
      // Derive the machine's own supply chain when the caller did not state
      // it — the engagement then carries the provenance explicitly.
      if (input.sourceKind === 'MACHINE_SUPPLIED') {
        providerId ??=
          machine.providingVendorId ?? machine.rentalVendorId ?? machine.supplierId;
        contractorId ??= machine.providingContractorId;
      }
    }
    return { contractorId, providerId, machineId };
  }

  private async currentEngagementItem(tx: Tx, companyId: string, employeeId: string) {
    const row = await tx.machineOperatorEngagement.findFirst({
      where: { companyId, employeeId, status: 'OPEN' },
      select: ENGAGEMENT_SELECT,
    });
    return row === null ? null : engagementToItem(row);
  }

  private async emitOutbox(
    tx: Tx,
    companyId: string,
    data: {
      eventType: string;
      aggregateType: string;
      aggregateId: string;
      eventKey: string;
      payload: Record<string, unknown>;
      recipientPrincipalIds?: string[];
    },
  ): Promise<void> {
    try {
      await tx.outboxEvent.create({
        data: {
          companyId,
          eventType: data.eventType,
          aggregateType: data.aggregateType,
          aggregateId: data.aggregateId,
          eventKey: data.eventKey,
          payload: data.payload as never,
        },
      });
    } catch (e) {
      if ((e as { code?: string }).code !== 'P2002') throw e;
    }
  }

  // ------------------------------------------------------------------
  // Sourcing / engagement history — append-only
  // ------------------------------------------------------------------

  /** Full sourcing history for an operator — OPEN and CLOSED rows, newest
   *  first. Rows are never updated in place except the close transition. */
  async listEngagements(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    filter: { cursor?: string | undefined; limit: number },
  ) {
    await this.requireEmployee(actor, companyId);
    const profile = await this.prisma.machineOperatorProfile.findFirst({
      where: { companyId, employeeId },
      select: { id: true },
    });
    if (profile === null) throw new MachineryEntityNotFoundError('MACHINE_OPERATOR_PROFILE');
    await this.assertManagedOperatorAuthority(
      actor,
      companyId,
      employeeId,
      OP_OPERATOR_HISTORY_VIEW,
    );
    const cursor = decodeCursor(filter.cursor);
    const rows = await this.prisma.machineOperatorEngagement.findMany({
      where: {
        companyId,
        employeeId,
        ...(cursor !== null
          ? {
              OR: [
                { createdAt: { lt: cursor.createdAt } },
                { createdAt: cursor.createdAt, id: { lt: cursor.id } },
              ],
            }
          : {}),
      },
      select: ENGAGEMENT_SELECT,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: filter.limit + 1,
    });
    const page = rows.slice(0, filter.limit);
    const lastRow = page.at(-1);
    const nextCursor =
      rows.length > filter.limit && lastRow !== undefined
        ? encodeCursor(lastRow.createdAt, lastRow.id)
        : null;
    return { items: page.map(engagementToItem), nextCursor };
  }

  /** Record a new sourcing engagement — supersedes any OPEN row by closing
   *  it in the same transaction. Authority must cover BOTH the new site and
   *  the superseded engagement's site when they differ, so a manager cannot
   *  silently detach an operator from a site they do not cover. */
  async recordEngagement(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    input: {
      sourceKind: string;
      contractorId?: string | undefined;
      providerId?: string | undefined;
      machineId?: string | undefined;
      managingDepartmentId: string;
      siteId: string;
      engagementStartDate?: string | undefined;
      engagementEndDate?: string | undefined;
      remarks?: string | undefined;
      supersedeReason?: string | undefined;
    },
  ) {
    await this.requireEmployee(actor, companyId);
    const profile = await this.prisma.machineOperatorProfile.findFirst({
      where: { companyId, employeeId },
      select: { id: true },
    });
    if (profile === null) throw new MachineryEntityNotFoundError('MACHINE_OPERATOR_PROFILE');
    for (const f of ['engagementStartDate', 'engagementEndDate'] as const) {
      const v = input[f];
      if (v !== undefined) assertDateOnlyLocal(f, v);
    }
    if (
      input.engagementStartDate !== undefined &&
      input.engagementEndDate !== undefined &&
      input.engagementEndDate < input.engagementStartDate
    ) {
      fail('engagementEndDate', 'must not precede engagementStartDate');
    }
    const newSite = await this.assertSiteCoveringOp(
      actor,
      companyId,
      input.siteId,
      OP_OPERATOR_UPDATE,
    );
    const dept = await this.prisma.department.findFirst({
      where: { id: input.managingDepartmentId, companyId },
      select: {
        id: true,
        status: true,
        category: true,
        scopeType: true,
        siteId: true,
        projectId: true,
        baseHeadOfficeId: true,
      },
    });
    if (dept?.status !== 'ACTIVE' || dept.category !== 'MACHINERY') {
      fail('managingDepartmentId', 'must be an active machinery department of this company');
    }
    if (!(
      dept.scopeType === 'COMPANY' ||
      (dept.scopeType === 'SITE' && dept.siteId === newSite.id) ||
      (dept.scopeType === 'PROJECT' && dept.projectId === newSite.projectId) ||
      (dept.scopeType === 'HEAD_OFFICE' && dept.baseHeadOfficeId === newSite.project.headOfficeId)
    )) {
      fail(
        'managingDepartmentId',
        'the managing department’s scope does not cover the engagement site',
      );
    }
    const refs = await this.resolveEngagementRefs(companyId, input);
    const prior = await this.prisma.machineOperatorEngagement.findFirst({
      where: { companyId, employeeId, status: 'OPEN' },
      select: { id: true, siteId: true },
    });
    if (prior !== null && prior.siteId !== newSite.id) {
      await this.assertSiteCoveringOp(actor, companyId, prior.siteId, OP_OPERATOR_UPDATE);
    }
    const now = new Date();
    return this.tx(async (tx) => {
      if (prior !== null) {
        const closed = await tx.machineOperatorEngagement.updateMany({
          where: { id: prior.id, companyId, status: 'OPEN' },
          data: {
            status: 'CLOSED',
            closedByPrincipalId: actor.actorId,
            closedAt: now,
            closeReason: (input.supersedeReason ?? 'superseded by new engagement').slice(0, 500),
          },
        });
        if (closed.count === 0) {
          throw new AppError(
            409,
            'ENGAGEMENT_STATE_CHANGED',
            'the engagement was already closed — retry',
          );
        }
      }
      const engagement = await tx.machineOperatorEngagement.create({
        data: {
          companyId,
          employeeId,
          profileId: profile.id,
          sourceKind: input.sourceKind,
          contractorId: refs.contractorId,
          providerId: refs.providerId,
          machineId: refs.machineId,
          managingDepartmentId: input.managingDepartmentId,
          siteId: newSite.id,
          projectId: newSite.projectId,
          engagementStartDate:
            input.engagementStartDate !== undefined
              ? new Date(`${input.engagementStartDate}T00:00:00Z`)
              : null,
          engagementEndDate:
            input.engagementEndDate !== undefined
              ? new Date(`${input.engagementEndDate}T00:00:00Z`)
              : null,
          remarks: input.remarks ?? null,
          status: 'OPEN',
          openedByPrincipalId: actor.actorId,
          openedAt: now,
        },
        select: ENGAGEMENT_SELECT,
      });
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_OPERATOR_ENGAGEMENT_RECORDED',
          entityType: 'MACHINE_OPERATOR_ENGAGEMENT',
          entityId: engagement.id,
          statusAfter: 'OPEN',
          metadata: {
            employeeId,
            sourceKind: input.sourceKind,
            siteId: newSite.id,
            managingDepartmentId: input.managingDepartmentId,
            supersededEngagementId: prior?.id ?? null,
          },
        }) as never,
      });
      return {
        engagement: engagementToItem(engagement),
        supersededEngagementId: prior?.id ?? null,
      };
    });
  }

  /** Close the open engagement without a replacement — the operator keeps
   *  their identity and profile but is no longer sourced to a site. */
  async closeEngagement(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    engagementId: string,
    input: { closeReason: string },
  ) {
    await this.requireEmployee(actor, companyId);
    if (input.closeReason.trim().length < 5) {
      fail('closeReason', 'a close reason of at least 5 characters is required');
    }
    const engagement = await this.prisma.machineOperatorEngagement.findFirst({
      where: { id: engagementId, companyId, employeeId },
      select: { id: true, siteId: true, status: true },
    });
    if (engagement === null) {
      throw new MachineryEntityNotFoundError('MACHINE_OPERATOR_ENGAGEMENT');
    }
    await this.assertSiteCoveringOp(actor, companyId, engagement.siteId, OP_OPERATOR_UPDATE);
    if (engagement.status !== 'OPEN') {
      throw new AppError(409, 'ENGAGEMENT_ALREADY_CLOSED', 'the engagement is already closed');
    }
    const now = new Date();
    return this.tx(async (tx) => {
      const closed = await tx.machineOperatorEngagement.updateMany({
        where: { id: engagement.id, companyId, status: 'OPEN' },
        data: {
          status: 'CLOSED',
          closedByPrincipalId: actor.actorId,
          closedAt: now,
          closeReason: input.closeReason.trim(),
        },
      });
      if (closed.count === 0) {
        throw new AppError(
          409,
          'ENGAGEMENT_STATE_CHANGED',
          'the engagement was already closed — retry',
        );
      }
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_OPERATOR_ENGAGEMENT_CLOSED',
          entityType: 'MACHINE_OPERATOR_ENGAGEMENT',
          entityId: engagement.id,
          statusBefore: 'OPEN',
          statusAfter: 'CLOSED',
          metadata: { employeeId, reason: input.closeReason.trim() },
        }) as never,
      });
      return {
        engagementId: engagement.id,
        employeeId,
        status: 'CLOSED',
        closedAt: now.toISOString(),
      };
    });
  }

  // ------------------------------------------------------------------
  // Work-derived hours — actual work ∩ operator-assignment intervals
  // ------------------------------------------------------------------
  //
  // Duration truth: the intersection of (a) the operator's assignment
  // interval — rebuilt from OPERATOR_* events plus the allocation's current
  // operator field — and (b) the actual work interval
  // [workStartedAt, workFinishedAt). Never the booking window, never the
  // custody window. An unfinished job yields provisional ongoing duration,
  // labelled as such. Missing assignment evidence (legacy rows created
  // before operator events existed) is flagged, never silently attributed.

  private async loadWorkContext(companyId: string, employeeId: string) {
    const [direct, mentionEvents] = await Promise.all([
      this.prisma.machineAllocation.findMany({
        where: { companyId, operatorEmployeeId: employeeId },
        select: { id: true },
      }),
      this.prisma.machineAllocationEvent.findMany({
        where: {
          companyId,
          action: { in: [...OPERATOR_EVENT_ACTIONS] },
          OR: [
            { payloadJson: { path: ['newOperatorEmployeeId'], equals: employeeId } },
            { payloadJson: { path: ['previousOperatorEmployeeId'], equals: employeeId } },
          ],
        },
        select: { allocationId: true },
      }),
    ]);
    const ids = [
      ...new Set([...direct.map((r) => r.id), ...mentionEvents.map((r) => r.allocationId)]),
    ];
    if (ids.length === 0)
      return { allocations: [], eventsByAlloc: new Map<string, OperatorEventRow[]>() };
    const [allocations, events] = await Promise.all([
      this.prisma.machineAllocation.findMany({
        where: { companyId, id: { in: ids } },
        select: {
          id: true,
          code: true,
          machineId: true,
          siteId: true,
          status: true,
          operatorEmployeeId: true,
          reservedStartAt: true,
          reservedEndAt: true,
          workStartedAt: true,
          workFinishedAt: true,
          createdAt: true,
          machine: { select: { code: true, name: true } },
          site: {
            select: {
              code: true,
              name: true,
              timezone: true,
              project: { select: { timezone: true } },
            },
          },
        },
      }),
      this.prisma.machineAllocationEvent.findMany({
        where: {
          companyId,
          allocationId: { in: ids },
          action: { in: [...OPERATOR_EVENT_ACTIONS] },
        },
        select: { allocationId: true, action: true, payloadJson: true, createdAt: true },
        orderBy: [{ allocationId: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
      }),
    ]);
    const eventsByAlloc = new Map<string, OperatorEventRow[]>();
    for (const ev of events) {
      const list = eventsByAlloc.get(ev.allocationId) ?? [];
      list.push(ev);
      eventsByAlloc.set(ev.allocationId, list);
    }
    return { allocations, eventsByAlloc };
  }

  /** Rebuild this employee's operator-assignment intervals on one
   *  allocation by replaying the operator-event chain. A "previous" event
   *  with no matching open interval means the assignment predates recorded
   *  events — flagged incomplete rather than silently ignored. */
  private assignmentIntervals(
    allocation: { operatorEmployeeId: string | null; createdAt: Date },
    events: { action: string; payloadJson: Prisma.JsonValue | null; createdAt: Date }[],
    employeeId: string,
  ): { intervals: AssignmentInterval[]; conflicts: string[] } {
    const intervals: AssignmentInterval[] = [];
    const conflicts: string[] = [];
    let open: { start: Date; evidenceIncomplete: boolean } | null = null;
    for (const ev of events) {
      const p = (ev.payloadJson ?? {}) as {
        previousOperatorEmployeeId?: string | null;
        newOperatorEmployeeId?: string | null;
        effectiveAt?: string | null;
      };
      const effectiveAt =
        p.effectiveAt !== null && p.effectiveAt !== undefined
          ? new Date(p.effectiveAt)
          : ev.createdAt;
      if (p.previousOperatorEmployeeId === employeeId) {
        intervals.push({
          start: open?.start ?? allocation.createdAt,
          end: effectiveAt,
          evidenceIncomplete: open === null,
        });
        open = null;
      }
      if (p.newOperatorEmployeeId === employeeId) {
        if (open !== null) {
          // Two assigns without an end — a data-quality anomaly worth
          // surfacing; close the earlier interval at the new start.
          conflicts.push('DUPLICATE_ASSIGNMENT');
          intervals.push({ start: open.start, end: effectiveAt, evidenceIncomplete: true });
        }
        open = { start: effectiveAt, evidenceIncomplete: false };
      }
    }
    if (open !== null) {
      if (allocation.operatorEmployeeId === employeeId) {
        intervals.push({
          start: open.start,
          end: null,
          evidenceIncomplete: open.evidenceIncomplete,
        });
      } else {
        conflicts.push('ORPHANED_ASSIGNMENT');
        intervals.push({ start: open.start, end: null, evidenceIncomplete: true });
      }
    }
    if (open === null && allocation.operatorEmployeeId === employeeId && intervals.length === 0) {
      // Current operator with no assignment event at all — legacy row
      // created before operator events existed. Attributed from the
      // allocation's creation, flagged so nobody mistakes it for proven.
      intervals.push({ start: allocation.createdAt, end: null, evidenceIncomplete: true });
    }
    return { intervals, conflicts };
  }

  /** Actual work ∩ assignment intervals for one allocation. */
  private workSegmentsForAllocation(
    allocation: {
      id: string;
      code: string;
      machineId: string;
      siteId: string;
      status: string;
      operatorEmployeeId: string | null;
      createdAt: Date;
      reservedStartAt: Date;
      reservedEndAt: Date;
      workStartedAt: Date | null;
      workFinishedAt: Date | null;
      machine: { code: string; name: string };
      site: { code: string; name: string; timezone: string | null; project: { timezone: string } };
    },
    events: { action: string; payloadJson: Prisma.JsonValue | null; createdAt: Date }[],
    employeeId: string,
    now: Date,
  ): AllocationWorkSlice {
    const tz = allocation.site.timezone ?? allocation.site.project.timezone;
    const { intervals, conflicts } = this.assignmentIntervals(allocation, events, employeeId);
    const segments: WorkSegment[] = [];
    if (allocation.workStartedAt !== null) {
      const workEnd = allocation.workFinishedAt;
      const isTerminal = ALLOCATION_TERMINAL.has(allocation.status);
      for (const iv of intervals) {
        const segStart = iv.start > allocation.workStartedAt ? iv.start : allocation.workStartedAt;
        const ends = [iv.end, workEnd].filter((e): e is Date => e !== null);
        const segEnd = ends.length === 0 ? null : ends.reduce((a, b) => (b < a ? b : a));
        if (segEnd === null) {
          // Open on both sides — provisional unless the allocation is
          // terminally over (then the segment simply records what is known).
          if (!isTerminal) {
            segments.push({
              allocationId: allocation.id,
              start: segStart,
              end: now,
              provisional: true,
              evidenceIncomplete: iv.evidenceIncomplete,
            });
          }
        } else if (segEnd > segStart) {
          segments.push({
            allocationId: allocation.id,
            start: segStart,
            end: segEnd,
            provisional: false,
            evidenceIncomplete: iv.evidenceIncomplete,
          });
        }
      }
    }
    return { allocation, timezone: tz, intervals, segments, conflicts };
  }

  /** Allocation-level work history — every assignment interval and its
   *  intersection with actual work, per allocation. */
  async workHistory(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    filter: {
      from?: string | undefined;
      to?: string | undefined;
      cursor?: string | undefined;
      limit: number;
    },
  ) {
    await this.requireEmployee(actor, companyId);
    const profile = await this.prisma.machineOperatorProfile.findFirst({
      where: { companyId, employeeId },
      select: { id: true },
    });
    if (profile === null) throw new MachineryEntityNotFoundError('MACHINE_OPERATOR_PROFILE');
    await this.assertManagedOperatorAuthority(
      actor,
      companyId,
      employeeId,
      OP_OPERATOR_HISTORY_VIEW,
    );
    const now = new Date();
    const { allocations, eventsByAlloc } = await this.loadWorkContext(companyId, employeeId);
    const fromMs = filter.from !== undefined ? Date.parse(`${filter.from}T00:00:00Z`) : null;
    const toMs = filter.to !== undefined ? Date.parse(`${filter.to}T23:59:59.999Z`) : null;
    const slices = allocations
      .map((a) => this.workSegmentsForAllocation(a, eventsByAlloc.get(a.id) ?? [], employeeId, now))
      .filter((s) => s.segments.length > 0 || s.intervals.length > 0)
      .sort((a, b) => b.allocation.createdAt.getTime() - a.allocation.createdAt.getTime())
      .filter((s) => {
        if (fromMs === null && toMs === null) return true;
        const candidates = [
          ...s.segments.map((x) => [x.start.getTime(), x.end.getTime()] as const),
          ...s.intervals.map((x) => [x.start.getTime(), (x.end ?? now).getTime()] as const),
        ];
        return candidates.some(
          ([s, e]) => (fromMs === null || e >= fromMs) && (toMs === null || s <= toMs),
        );
      });
    const startIdx = filter.cursor !== undefined ? Number(decodeCursor(filter.cursor)?.id ?? 0) : 0;
    const page = slices.slice(startIdx, startIdx + filter.limit);
    const nextCursor =
      startIdx + filter.limit < slices.length
        ? encodeCursor(now, String(startIdx + filter.limit))
        : null;
    const allocIds = page.map((s) => s.allocation.id);
    const engineHours = await this.engineHourDeltas(companyId, allocIds);
    return {
      items: page.map((s) => this.workSliceToItem(s, engineHours.get(s.allocation.id) ?? null)),
      nextCursor,
      basis: WORK_BASIS_NOTE,
    };
  }

  /** Daily/period summary — merged overlapping intervals (no double
   *  counting) split at site-local midnights, per-site-day rows, conflicts
   *  and incomplete-evidence flags surfaced explicitly. */
  async workSummary(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    filter: { from: string; to: string },
  ) {
    await this.requireEmployee(actor, companyId);
    const profile = await this.prisma.machineOperatorProfile.findFirst({
      where: { companyId, employeeId },
      select: { id: true },
    });
    if (profile === null) throw new MachineryEntityNotFoundError('MACHINE_OPERATOR_PROFILE');
    await this.assertManagedOperatorAuthority(
      actor,
      companyId,
      employeeId,
      OP_OPERATOR_HISTORY_VIEW,
    );
    assertDateOnlyLocal('from', filter.from);
    assertDateOnlyLocal('to', filter.to);
    if (filter.to < filter.from) fail('to', 'must not precede from');
    const dayCount =
      (Date.parse(`${filter.to}T00:00:00Z`) - Date.parse(`${filter.from}T00:00:00Z`)) / 86_400_000 +
      1;
    if (dayCount > 93) fail('to', 'the summary range must not exceed 93 days');
    const now = new Date();
    const { allocations, eventsByAlloc } = await this.loadWorkContext(companyId, employeeId);
    const slices = allocations.map((a) =>
      this.workSegmentsForAllocation(a, eventsByAlloc.get(a.id) ?? [], employeeId, now),
    );
    // Per-site day grid + merged wall-clock intervals for the totals.
    const siteIds = [...new Set(slices.map((s) => s.allocation.siteId))];
    const tzBySite = new Map(slices.map((s) => [s.allocation.siteId, s.timezone]));
    const dayRows = new Map<
      string,
      {
        date: string;
        siteId: string;
        siteCode: string;
        recordedSeconds: number;
        provisionalSeconds: number;
        allocationIds: Set<string>;
        incomplete: boolean;
      }
    >();
    const allIntervals: { start: Date; end: Date; allocationId: string; provisional: boolean }[] =
      [];
    for (const slice of slices) {
      const tz = slice.timezone;
      for (const seg of slice.segments) {
        allIntervals.push({
          start: seg.start,
          end: seg.end,
          allocationId: seg.allocationId,
          provisional: seg.provisional,
        });
        for (const part of splitIntervalByDay(seg.start, seg.end, tz)) {
          if (part.date < filter.from || part.date > filter.to) continue;
          const key = `${slice.allocation.siteId}:${part.date}`;
          const row = dayRows.get(key) ?? {
            date: part.date,
            siteId: slice.allocation.siteId,
            siteCode: slice.allocation.site.code,
            recordedSeconds: 0,
            provisionalSeconds: 0,
            allocationIds: new Set<string>(),
            incomplete: false,
          };
          const secs = Math.round((part.end.getTime() - part.start.getTime()) / 1000);
          if (seg.provisional) row.provisionalSeconds += secs;
          else row.recordedSeconds += secs;
          row.allocationIds.add(seg.allocationId);
          if (seg.evidenceIncomplete) row.incomplete = true;
          dayRows.set(key, row);
        }
      }
    }
    // Cross-allocation overlaps for the same operator — merged for totals,
    // surfaced as conflicts.
    allIntervals.sort((a, b) => a.start.getTime() - b.start.getTime());
    const conflicts: Record<string, unknown>[] = [];
    const merged: { start: Date; end: Date; provisional: boolean }[] = [];
    for (const iv of allIntervals) {
      const last = merged.at(-1);
      if (last !== undefined && iv.start.getTime() < last.end.getTime()) {
        const other = allIntervals.find(
          (x) =>
            x !== iv &&
            x.allocationId !== iv.allocationId &&
            x.start.getTime() < iv.end.getTime() &&
            x.end.getTime() > iv.start.getTime(),
        );
        if (other !== undefined) {
          conflicts.push({
            type: 'OVERLAPPING_ASSIGNMENTS',
            allocationIds: [...new Set([iv.allocationId, other.allocationId])],
            from: new Date(Math.max(iv.start.getTime(), other.start.getTime())).toISOString(),
            to: new Date(Math.min(iv.end.getTime(), other.end.getTime())).toISOString(),
          });
        }
        if (iv.end.getTime() > last.end.getTime()) last.end = iv.end;
        last.provisional = last.provisional && iv.provisional;
      } else {
        merged.push({ start: iv.start, end: iv.end, provisional: iv.provisional });
      }
    }
    // Emit zero-activity rows per site so "no recorded work" is explicit —
    // never silently an absence claim.
    const items: Record<string, unknown>[] = [];
    for (const siteId of siteIds) {
      const tz = tzBySite.get(siteId) ?? DEFAULT_TIMEZONE;
      const siteCode =
        slices.find((s) => s.allocation.siteId === siteId)?.allocation.site.code ?? '';
      let day = new Date(`${filter.from}T00:00:00Z`);
      const end = new Date(`${filter.to}T00:00:00Z`);
      while (day <= end) {
        const date = day.toISOString().slice(0, 10);
        const row = dayRows.get(`${siteId}:${date}`);
        const recordedMin = Math.round((row?.recordedSeconds ?? 0) / 60);
        const provisionalMin = Math.round((row?.provisionalSeconds ?? 0) / 60);
        items.push({
          date,
          siteId,
          siteCode,
          timezone: tz,
          recordedMinutes: recordedMin,
          provisionalMinutes: provisionalMin,
          allocationIds: row !== undefined ? [...row.allocationIds] : [],
          evidenceIncomplete: row?.incomplete ?? false,
          status: provisionalMin > 0 ? 'ONGOING' : recordedMin > 0 ? 'WORKED' : 'NO_RECORDED_WORK',
        });
        day = new Date(day.getTime() + 86_400_000);
      }
    }
    items.sort(
      (a, b) =>
        String(a.date).localeCompare(String(b.date)) ||
        String(a.siteId).localeCompare(String(b.siteId)),
    );
    let totalRecorded = 0;
    let totalProvisional = 0;
    for (const iv of merged) {
      const secs = Math.round((iv.end.getTime() - iv.start.getTime()) / 1000);
      if (iv.provisional) totalProvisional += secs;
      else totalRecorded += secs;
    }
    const incompleteAllocs = slices
      .filter(
        (s) =>
          s.segments.some((x) => x.evidenceIncomplete) ||
          s.intervals.some((x) => x.evidenceIncomplete),
      )
      .map((s) => s.allocation.id);
    return {
      operatorEmployeeId: employeeId,
      from: filter.from,
      to: filter.to,
      items,
      totals: {
        recordedMinutes: Math.round(totalRecorded / 60),
        provisionalMinutes: Math.round(totalProvisional / 60),
        daysWorked: items.filter((i) => i.status === 'WORKED' || i.status === 'ONGOING').length,
        daysNoRecordedWork: items.filter((i) => i.status === 'NO_RECORDED_WORK').length,
        allocationCount: new Set(allIntervals.map((i) => i.allocationId)).size,
        evidenceIncompleteAllocations: incompleteAllocs,
      },
      conflicts,
      basis: WORK_BASIS_NOTE,
      notAttendanceNote:
        'Work-derived activity only — recorded machine work proves presence at that machine during the interval; NO_RECORDED_WORK does not prove absence.',
      generatedAt: now.toISOString(),
    };
  }

  /** Latest submitted PRE_WORK / COMPLETION revision meter readings →
   *  engine-hour delta per allocation. Distinguishes machine engine hours
   *  from recorded operator work — the two are never interchangeable. */
  private async engineHourDeltas(
    companyId: string,
    allocationIds: string[],
  ): Promise<
    Map<string, { preWork: string | null; completion: string | null; engineHours: number | null }>
  > {
    const out = new Map<
      string,
      { preWork: string | null; completion: string | null; engineHours: number | null }
    >();
    if (allocationIds.length === 0) return out;
    const reports = await this.prisma.machineAllocationWorkReport.findMany({
      where: {
        companyId,
        allocationId: { in: allocationIds },
        kind: { in: ['PRE_WORK', 'COMPLETION'] },
      },
      select: {
        allocationId: true,
        kind: true,
        revisions: { orderBy: { revision: 'desc' }, take: 1, select: { hourMeterReading: true } },
      },
    });
    const byAlloc = new Map<string, Map<string, string | null>>();
    for (const r of reports) {
      const m = byAlloc.get(r.allocationId) ?? new Map<string, string | null>();
      const reading = r.revisions[0]?.hourMeterReading;
      m.set(r.kind, reading === null || reading === undefined ? null : String(reading));
      byAlloc.set(r.allocationId, m);
    }
    for (const id of allocationIds) {
      const m = byAlloc.get(id);
      const pre = m?.get('PRE_WORK') ?? null;
      const comp = m?.get('COMPLETION') ?? null;
      out.set(id, {
        preWork: pre,
        completion: comp,
        engineHours: pre !== null && comp !== null ? Number(comp) - Number(pre) : null,
      });
    }
    return out;
  }

  private workSliceToItem(
    s: AllocationWorkSlice,
    engine: {
      preWork: string | null;
      completion: string | null;
      engineHours: number | null;
    } | null,
  ) {
    const a = s.allocation;
    return {
      allocationId: a.id,
      allocationCode: a.code,
      allocationStatus: a.status,
      machineId: a.machineId,
      machineCode: a.machine.code,
      machineName: a.machine.name,
      siteId: a.siteId,
      siteCode: a.site.code,
      siteName: a.site.name,
      timezone: s.timezone,
      reservedStartAt: a.reservedStartAt.toISOString(),
      reservedEndAt: a.reservedEndAt.toISOString(),
      workStartedAt: a.workStartedAt?.toISOString() ?? null,
      workFinishedAt: a.workFinishedAt?.toISOString() ?? null,
      assignmentIntervals: s.intervals.map((iv) => ({
        start: iv.start.toISOString(),
        end: iv.end?.toISOString() ?? null,
        evidenceIncomplete: iv.evidenceIncomplete,
      })),
      workSegments: s.segments.map((x) => ({
        start: x.start.toISOString(),
        end: x.end.toISOString(),
        provisional: x.provisional,
        evidenceIncomplete: x.evidenceIncomplete,
        minutes: Math.round((x.end.getTime() - x.start.getTime()) / 60000),
      })),
      recordedMinutes: Math.round(
        s.segments
          .filter((x) => !x.provisional)
          .reduce((acc, x) => acc + (x.end.getTime() - x.start.getTime()), 0) / 60000,
      ),
      provisionalMinutes: Math.round(
        s.segments
          .filter((x) => x.provisional)
          .reduce((acc, x) => acc + (x.end.getTime() - x.start.getTime()), 0) / 60000,
      ),
      // Planned = the approved booking window — deliberately separate from
      // recorded operator work; the two must never be conflated.
      plannedMinutes: Math.round((a.reservedEndAt.getTime() - a.reservedStartAt.getTime()) / 60000),
      engineHourMeter: engine,
      conflicts: s.conflicts,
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

interface AssignmentInterval {
  start: Date;
  end: Date | null; // null = still holding the operator seat
  evidenceIncomplete: boolean;
}

interface WorkSegment {
  allocationId: string;
  start: Date;
  end: Date;
  provisional: boolean;
  evidenceIncomplete: boolean;
}

interface AllocationWorkSlice {
  allocation: {
    id: string;
    code: string;
    machineId: string;
    siteId: string;
    status: string;
    operatorEmployeeId: string | null;
    createdAt: Date;
    reservedStartAt: Date;
    reservedEndAt: Date;
    workStartedAt: Date | null;
    workFinishedAt: Date | null;
    machine: { code: string; name: string };
    site: { code: string; name: string; timezone: string | null; project: { timezone: string } };
  };
  timezone: string;
  intervals: AssignmentInterval[];
  segments: WorkSegment[];
  conflicts: string[];
}

export interface ManagedRegistrationInput {
  displayName: string;
  employeeCode?: string | undefined;
  engagementType: string;
  designation?: string | undefined;
  tradeCategory?: string | undefined;
  joiningDate?: string | undefined;
  contactPhone?: string | undefined;
  contactEmail?: string | undefined;
  emergencyContactName?: string | undefined;
  emergencyContactPhone?: string | undefined;
  dateOfBirth?: string | undefined;
  currentAddress?: string | undefined;
  permanentAddress?: string | undefined;
  profilePhotoDocumentId?: string | undefined;
  experienceStartDate?: string | undefined;
  notes?: string | undefined;
  managingDepartmentId: string;
  siteId: string;
  sourceKind: string;
  contractorId?: string | undefined;
  providerId?: string | undefined;
  machineId?: string | undefined;
  engagementStartDate?: string | undefined;
  engagementEndDate?: string | undefined;
  remarks?: string | undefined;
  documents?:
    | {
        documentId: string;
        documentType: string;
        title: string;
        documentNumber?: string | undefined;
        issuingAuthority?: string | undefined;
        issueDate?: string | undefined;
        expiryDate?: string | undefined;
      }[]
    | undefined;
  idempotencyKey: string;
}

const WORK_BASIS_NOTE =
  'Recorded minutes = operator-assignment interval ∩ actual machine work [workStartedAt, workFinishedAt). ' +
  'Not booking duration, not custody duration, not engine hours. Provisional = still running.';

/** Split a UTC interval into site-local calendar days. Overnight work lands
 *  on each date it touches — never collapsed to the start date. */
function splitIntervalByDay(
  start: Date,
  end: Date,
  timeZone: string,
): { date: string; start: Date; end: Date }[] {
  const out: { date: string; start: Date; end: Date }[] = [];
  let cur = start;
  let guard = 0;
  while (cur < end && guard < 400) {
    guard += 1;
    const wall = utcToWallClock(cur, timeZone);
    const date = `${wall.year}-${String(wall.month).padStart(2, '0')}-${String(wall.day).padStart(2, '0')}`;
    const boundary =
      wallClockToUtcSafe(
        { year: wall.year, month: wall.month, day: wall.day + 1, hour: 0, minute: 0 },
        timeZone,
      ) ?? new Date(cur.getTime() + 3_600_000);
    const segEnd = boundary < end ? boundary : end;
    if (segEnd <= cur) {
      cur = new Date(cur.getTime() + 3_600_000);
      continue;
    }
    out.push({ date, start: cur, end: segEnd });
    cur = segEnd;
  }
  return out;
}

function wallClockToUtcSafe(
  w: { year: number; month: number; day: number; hour: number; minute: number },
  timeZone: string,
): Date | null {
  return wallClockToUtc(w, timeZone);
}

function assertDateOnlyLocal(field: string, value: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) fail(field, 'must be a YYYY-MM-DD date string');
  const d = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime())) fail(field, 'is not a valid calendar date');
}

function encodeCursor(createdAt: Date, id: string): string {
  return Buffer.from(JSON.stringify({ c: createdAt.toISOString(), i: id }), 'utf8').toString(
    'base64url',
  );
}

function decodeCursor(cursor: string | undefined): { createdAt: Date; id: string } | null {
  if (cursor === undefined || cursor.length === 0) return null;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      c: string;
      i: string;
    };
    return { createdAt: new Date(parsed.c), id: parsed.i };
  } catch {
    throw new AppError(422, 'MACHINERY_VALIDATION', 'cursor: malformed cursor');
  }
}
