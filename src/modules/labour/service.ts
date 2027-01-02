import { randomBytes, randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import { ForbiddenError, UnauthorizedError } from '../../common/errors/app-error.js';
import { getBusinessDate } from '../attendance/types.js';
import type { SignedPhotoParams } from './photo-url.js';
import {
  evaluateContractorOnboarding,
  evaluateLabourOnboarding,
  getVerifiedContractorDocTypes,
  type OnboardingMissingItem,
} from './onboarding-checklist.js';
import { auditEntry } from '../organization/service.js';
import type { ActorContext } from '../organization/types.js';
import {
  LabourConflictError,
  LabourDuplicateEngagementError,
  LabourEntityNotFoundError,
  LabourTransitionError,
  LabourValidationError,
} from './errors.js';
import {
  LABOUR_DEPARTMENT_CATEGORIES,
  OP_EMPLOYEE_DIRECTORY_VIEW,
  OP_EMPLOYEE_PROFILE_UPDATE,
  OP_LABOUR_ATTENDANCE_MARK,
  OP_LABOUR_CARD_ISSUE,
  OP_LABOUR_CONTRACTOR_LINK,
  OP_LABOUR_CONTRACTOR_MANAGE,
  OP_LABOUR_PROJECT_ASSIGN,
  OP_LABOUR_QR_SCAN,
  OP_LABOUR_RECORD_CREATE,
  OP_LABOUR_SENSITIVE_VIEW,
  type LabourEngagement,
  type LabourEngagementSource,
  type LabourListFilter,
  type LabourLookupCandidate,
  type LabourPage,
  type LabourRepos,
  type LabourUnitOfWork,
} from './types.js';

const LEADERSHIP_KEYS = ['PROJECT_DIRECTOR', 'PROJECT_INCHARGE'] as const;
const UNRESTRICTED_ROLE_KEYS = ['COMPANY_OWNER', 'HO_ADMIN', 'FINANCE_MANAGER'] as const;

const DIRECTORY_OPS = [
  OP_EMPLOYEE_DIRECTORY_VIEW,
  OP_LABOUR_RECORD_CREATE,
  OP_LABOUR_PROJECT_ASSIGN,
  OP_LABOUR_CONTRACTOR_LINK,
  OP_LABOUR_QR_SCAN,
] as const;

interface ActorAccess {
  employeeId: string | null;
  isOwner: boolean;
  ops: ReadonlySet<string>;
}

interface Boundary {
  unrestricted: boolean;
  projectIds: string[];
  siteIds: string[];
}

export interface RegisterLabourInput {
  siteId: string;
  departmentId: string;
  source: LabourEngagementSource;
  contractorId?: string;
  /** Explicit reuse of an existing company-wide Employee (returning worker). */
  employeeId?: string;
  displayName?: string;
  engagementType?: string;
  designation?: string;
  skillCategory?: string;
  skillLevel?: string;
  tradeCategory?: string;
  jobRole?: string;
  joiningDate: string;
  supervisorEmployeeId?: string;
  workAssignmentNote?: string;
  contactPhone?: string;
  contactEmail?: string;
  emergencyContactName?: string;
  emergencyContactPhone?: string;
  profile?: {
    dateOfBirth?: string;
    gender?: string;
    bloodGroup?: string;
    currentAddress?: string;
    permanentAddress?: string;
  };
  idempotencyKey: string;
}

export interface CreateEngagementInput {
  siteId: string;
  departmentId: string;
  source: LabourEngagementSource;
  contractorId?: string;
  /** Active engagement to close atomically — TRANSFER when it is at a
   * different site, CONTRACTOR_CHANGE when it is at the same site. */
  endCurrentEngagementId?: string;
  endReason?: 'TRANSFER' | 'CONTRACTOR_CHANGE';
  skillCategory?: string;
  skillLevel?: string;
  tradeCategory?: string;
  jobRole?: string;
  joiningDate: string;
  supervisorEmployeeId?: string;
  workAssignmentNote?: string;
  idempotencyKey: string;
}

function maskPhone(phone: string | null): string | null {
  if (phone === null || phone.length === 0) return null;
  const tail = phone.replace(/\D/g, '').slice(-4);
  return tail.length === 0 ? '••••' : `••••${tail}`;
}

function formatLabourId(serial: bigint): string {
  return `LAB-${serial.toString().padStart(5, '0')}`;
}

function newQrValue(): string {
  // Opaque identifier — NOT an authentication credential. Scans still
  // require an authenticated, authorized caller inside the record boundary.
  return randomBytes(24).toString('base64url');
}

function parseDateOnly(field: string, value: string): Date {
  const d = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime())) {
    throw new LabourValidationError(field, 'must be a valid YYYY-MM-DD date');
  }
  return d;
}

export interface ContractorFieldsInput {
  workOrderRef?: string | null;
  contactName?: string | null;
  contactPhone?: string | null;
  contactEmail?: string | null;
  address?: string | null;
  city?: string | null;
  state?: string | null;
  pincode?: string | null;
  gstNumber?: string | null;
  panNumber?: string | null;
  tradeCategories?: string[];
  projectId?: string | null;
  siteIds?: string[];
  contractStartDate?: string | null;
  contractEndDate?: string | null;
  contractValue?: string | number | null;
  approvedHeadcount?: number | null;
  labourLicenceNo?: string | null;
  labourLicenceValidUntil?: string | null;
  pfCode?: string | null;
  esicCode?: string | null;
  wcPolicyNo?: string | null;
  wcPolicyValidUntil?: string | null;
  bankAccountName?: string | null;
  bankAccountNo?: string | null;
  bankIfscCode?: string | null;
  bankName?: string | null;
  paymentTermsDays?: number | null;
}

function normalizeNullableString(
  value: string | null | undefined,
  opts?: { upper?: boolean },
): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  return opts?.upper ? trimmed.toUpperCase() : trimmed;
}

function parseNullableDateOnly(field: string, value: string | null | undefined): Date | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return parseDateOnly(field, value);
}

export const LABOUR_DOCUMENT_TYPES = [
  'AADHAAR',
  'PAN',
  'VOTER_ID',
  'PASSPORT',
  'DRIVING_LICENSE',
  'OPERATOR_LICENSE',
  'TRADE_CERTIFICATE',
  'ACADEMIC_CERTIFICATE',
  'FITNESS_CERTIFICATE',
  'POLICE_VERIFICATION',
  'EMPLOYMENT_CONTRACT',
  'BANK_DETAILS',
  'PHOTO',
] as const;

export const CONTRACTOR_DOCUMENT_TYPES = [
  'LABOUR_LICENCE',
  'WC_POLICY',
  'GST_CERTIFICATE',
  'PAN_CARD',
  'WORK_ORDER',
  'BANK_PROOF',
  'PF_REGISTRATION',
  'ESIC_REGISTRATION',
  'OTHER',
] as const;

const ALLOWED_DOC_MIMES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'application/pdf']);
const MAX_DOC_BYTES = 10 * 1024 * 1024;

export class LabourService {
  constructor(
    private readonly uow: LabourUnitOfWork,
    private readonly resolveOperations: (
      companyId: string,
      employeeId: string,
    ) => Promise<string[]>,
    /** Optional photo loader for card PDF rendering — already tenant/scope
     * validated by the caller (DocumentService.getRawStream). */
    private readonly loadPhoto?: (companyId: string, documentId: string) => Promise<Buffer | null>,
    /** Optional photo/document uploader for POST /labours/:id/photo & /documents. */
    private readonly uploadPhotoDocument?: (
      actor: ActorContext,
      companyId: string,
      file: { body: Buffer; fileName: string; declaredContentType?: string; siteId?: string },
    ) => Promise<{
      id: string;
      originalFileName: string;
      contentType: string | null;
      sizeBytes: number;
    }>,
    /** Optional photo/document stream loader. */
    private readonly loadPhotoStream?: (
      companyId: string,
      documentId: string,
    ) => Promise<{ contentType: string; fileName: string; stream: Readable } | null>,
    /** Optional signed photo URL builder for list/detail/card/scan responses. */
    private readonly signPhotoUrl?: (params: {
      companyId: string;
      employeeId: string;
      documentId: string;
    }) => string,
    /** Optional signed URL verifier for GET /labours/:id/photo?sig=... & /documents/:docId?sig=... */
    private readonly verifyPhotoUrl?: (params: SignedPhotoParams) => boolean,
    /** Optional signed URL builder for labour/contractor document downloads. */
    private readonly signDocumentUrl?: (
      path: string,
      params: { companyId: string; targetId: string; documentId: string },
    ) => string,
  ) {}

  private buildPhotoFields(
    companyId: string,
    employeeId: string,
    photoDocumentId: string | null,
  ): { photoDocumentId: string | null; photoUrl: string | null } {
    if (photoDocumentId === null) {
      return { photoDocumentId: null, photoUrl: null };
    }
    const photoUrl =
      this.signPhotoUrl !== undefined
        ? this.signPhotoUrl({ companyId, employeeId, documentId: photoDocumentId })
        : `/api/v1/labours/${employeeId}/photo`;
    return { photoDocumentId, photoUrl };
  }

  // ------------------------------------------------------------- auth helpers

  // Operation-scoped authorization memoization. Every uow.run()/uow.read()
  // callback receives a fresh repos object, so keying on it confines cached
  // actor/boundary state to exactly one service operation within one HTTP
  // request. Nothing is shared across requests, users, companies or sites,
  // and no state outlives the request — role, membership, operation,
  // delegation, suspension or exit changes therefore take effect on the very
  // next request. This is not a cross-request cache: there is no TTL and no
  // Redis involvement.
  private readonly actorAccessMemo = new WeakMap<LabourRepos, Promise<ActorAccess>>();
  private readonly actorBoundaryMemo = new WeakMap<LabourRepos, Promise<Boundary>>();

  private resolveActor(
    repos: LabourRepos,
    actor: ActorContext,
    companyId: string,
  ): Promise<ActorAccess> {
    const hit = this.actorAccessMemo.get(repos);
    if (hit !== undefined) return hit;
    const promise = this.computeActorAccess(repos, actor, companyId);
    this.actorAccessMemo.set(repos, promise);
    return promise;
  }

  private async computeActorAccess(
    repos: LabourRepos,
    actor: ActorContext,
    companyId: string,
  ): Promise<ActorAccess> {
    const isOwner = await repos.access.hasRoleAssignment(
      companyId,
      actor.actorId,
      UNRESTRICTED_ROLE_KEYS,
      new Date(),
    );
    const employee = await repos.employees.findByPrincipal(companyId, actor.actorId);
    if (isOwner) {
      return { employeeId: employee?.id ?? null, isOwner: true, ops: new Set() };
    }
    if (employee === null) {
      throw new ForbiddenError(
        'OPERATION_NOT_ASSIGNED',
        'no operation-bearing employee record is linked to the actor',
      );
    }
    const ops = new Set(await this.resolveOperations(companyId, employee.id));
    return { employeeId: employee.id, isOwner: false, ops };
  }

  private requireAnyOperation(access: ActorAccess, keys: readonly string[]): void {
    if (access.isOwner) return;
    if (!keys.some((k) => access.ops.has(k))) {
      throw new ForbiddenError(
        'OPERATION_NOT_ASSIGNED',
        `Required operation (${keys.join(' | ')}) is not assigned to the actor`,
      );
    }
  }

  private requireOperation(access: ActorAccess, key: string): void {
    if (access.isOwner) return;
    if (!access.ops.has(key)) {
      throw new ForbiddenError(
        'OPERATION_NOT_ASSIGNED',
        `Required operation (${key}) is not assigned to the actor`,
      );
    }
  }

  private async requirePhotoOrSiteEngineer(
    repos: LabourRepos,
    actor: ActorContext,
    companyId: string,
    access: ActorAccess,
    allowedOps: readonly string[],
  ): Promise<void> {
    if (access.isOwner || allowedOps.some((k) => access.ops.has(k))) return;
    const isSiteEngineer = await repos.access.hasRoleAssignment(
      companyId,
      actor.actorId,
      ['SITE_ENGINEER'],
      new Date(),
    );
    if (!isSiteEngineer) {
      this.requireAnyOperation(access, allowedOps);
    }
  }

  private getActorBoundary(
    repos: LabourRepos,
    actor: ActorContext,
    companyId: string,
    access: ActorAccess,
  ): Promise<Boundary> {
    const hit = this.actorBoundaryMemo.get(repos);
    if (hit !== undefined) return hit;
    const promise = this.computeActorBoundary(repos, actor, companyId, access);
    this.actorBoundaryMemo.set(repos, promise);
    return promise;
  }

  private async computeActorBoundary(
    repos: LabourRepos,
    actor: ActorContext,
    companyId: string,
    access: ActorAccess,
  ): Promise<Boundary> {
    if (access.isOwner) {
      return { unrestricted: true, projectIds: [], siteIds: [] };
    }
    const now = new Date();
    const projectIds = new Set(
      await repos.access.listAssignedProjectIds(companyId, actor.actorId, LEADERSHIP_KEYS, now),
    );
    const siteIds = new Set<string>(
      repos.access.listAssignedSiteIds !== undefined
        ? await repos.access.listAssignedSiteIds(companyId, actor.actorId, now)
        : [],
    );
    if (access.employeeId !== null) {
      const deptScopes = await repos.employees.listActiveScopeIds(companyId, access.employeeId);
      if (deptScopes.companyWide === true) {
        return { unrestricted: true, projectIds: [], siteIds: [] };
      }
      for (const pid of deptScopes.projectIds) projectIds.add(pid);
      for (const sid of deptScopes.siteIds) siteIds.add(sid);
    }
    return { unrestricted: false, projectIds: [...projectIds], siteIds: [...siteIds] };
  }

  private async assertSiteInBoundary(
    repos: LabourRepos,
    actor: ActorContext,
    companyId: string,
    siteId: string,
    access: ActorAccess,
  ): Promise<{ id: string; projectId: string; code: string; name: string; status: string }> {
    const site = await repos.sites.findById(companyId, siteId);
    if (site === null) throw new LabourEntityNotFoundError('Site');
    if (access.isOwner) return site;
    const boundary = await this.getActorBoundary(repos, actor, companyId, access);
    if (boundary.unrestricted) return site;
    if (!boundary.siteIds.includes(site.id) && !boundary.projectIds.includes(site.projectId)) {
      throw new ForbiddenError('ACCESS_DENIED', 'Insufficient permission for this site scope');
    }
    return site;
  }

  private async assertRecordScope(
    repos: LabourRepos,
    actor: ActorContext,
    companyId: string,
    record: { projectId: string; siteId: string },
    access: ActorAccess,
  ): Promise<void> {
    if (access.isOwner) return;
    const boundary = await this.getActorBoundary(repos, actor, companyId, access);
    if (boundary.unrestricted) return;
    if (
      !boundary.siteIds.includes(record.siteId) &&
      !boundary.projectIds.includes(record.projectId)
    ) {
      throw new ForbiddenError('ACCESS_DENIED', 'Insufficient permission for this scope');
    }
  }

  // ------------------------------------------------------------- validation

  private async validateSiteDepartment(
    repos: LabourRepos,
    companyId: string,
    siteId: string,
    departmentId: string,
  ): Promise<void> {
    const dept = await repos.departments.findById(companyId, departmentId);
    if (dept === null) throw new LabourEntityNotFoundError('Department');
    if (dept.status !== 'ACTIVE') {
      throw new LabourValidationError('departmentId', 'department is not ACTIVE');
    }
    if (dept.scopeType !== 'SITE' || dept.siteId !== siteId) {
      throw new LabourValidationError(
        'departmentId',
        'department must be a SITE-scoped department of the target site',
      );
    }
    if (!(LABOUR_DEPARTMENT_CATEGORIES as readonly string[]).includes(dept.category)) {
      throw new LabourValidationError(
        'departmentId',
        `department category must be one of ${LABOUR_DEPARTMENT_CATEGORIES.join(', ')}`,
      );
    }
  }

  private async validateContractorForSource(
    repos: LabourRepos,
    companyId: string,
    source: LabourEngagementSource,
    contractorId: string | undefined,
  ): Promise<{ id: string; type: string; parentContractorId: string | null } | null> {
    if (source === 'INDIVIDUAL') {
      if (contractorId !== undefined) {
        throw new LabourValidationError(
          'contractorId',
          'must be absent for INDIVIDUAL registrations',
        );
      }
      return null;
    }
    if (contractorId === undefined) {
      throw new LabourValidationError('contractorId', `is required for ${source} registrations`);
    }
    const contractor = await repos.contractors.findById(companyId, contractorId);
    if (contractor === null) throw new LabourEntityNotFoundError('Contractor');
    if (contractor.status !== 'ACTIVE') {
      throw new LabourValidationError('contractorId', 'contractor is not ACTIVE');
    }
    if (source === 'CONTRACTOR') {
      if (contractor.type !== 'CONTRACTOR') {
        throw new LabourValidationError(
          'contractorId',
          'must reference a CONTRACTOR for CONTRACTOR registrations',
        );
      }
      return contractor;
    }
    // SUBCONTRACTOR
    if (contractor.type !== 'SUBCONTRACTOR') {
      throw new LabourValidationError(
        'contractorId',
        'must reference a SUBCONTRACTOR for SUBCONTRACTOR registrations',
      );
    }
    if (contractor.parentContractorId === null) {
      throw new LabourValidationError(
        'contractorId',
        'subcontractor has no parent contractor link',
      );
    }
    const parent = await repos.contractors.findById(companyId, contractor.parentContractorId);
    if (parent?.status !== 'ACTIVE' || parent.type !== 'CONTRACTOR') {
      throw new LabourValidationError(
        'contractorId',
        'subcontractor must have an ACTIVE same-company parent CONTRACTOR',
      );
    }
    return contractor;
  }

  // ------------------------------------------------------------- contractors

  private async assertContractorInBoundary(
    repos: LabourRepos,
    actor: ActorContext,
    companyId: string,
    contractor: { siteIds?: readonly string[] | null },
    access: ActorAccess,
  ): Promise<void> {
    if (access.isOwner) return;
    const siteIds = Array.isArray(contractor.siteIds) ? contractor.siteIds : [];
    // Company-wide contractors (no siteIds restriction) are visible to any
    // caller holding the required contractor permission.
    if (siteIds.length === 0) return;
    const boundary = await this.getActorBoundary(repos, actor, companyId, access);
    if (boundary.unrestricted) return;
    if (siteIds.some((sid) => boundary.siteIds.includes(sid))) return;
    if (boundary.projectIds.length > 0 && repos.sites.findByIds !== undefined) {
      const siteMap = await repos.sites.findByIds(companyId, siteIds);
      for (const s of siteMap.values()) {
        if (boundary.projectIds.includes((s as { projectId?: string }).projectId ?? '')) {
          return;
        }
      }
    }
    throw new ForbiddenError('ACCESS_DENIED', 'Insufficient permission for this contractor scope');
  }

  private async canViewContractorSensitive(
    repos: LabourRepos,
    actor: ActorContext,
    companyId: string,
    access: ActorAccess,
  ): Promise<boolean> {
    if (access.isOwner || access.ops.has(OP_LABOUR_CONTRACTOR_MANAGE)) return true;
    return repos.access.hasRoleAssignment(companyId, actor.actorId, LEADERSHIP_KEYS, new Date());
  }

  private projectContractor<
    T extends {
      contractValue?: unknown;
      panNumber?: string | null;
      bankAccountName?: string | null;
      bankAccountNo?: string | null;
      bankIfscCode?: string | null;
      bankName?: string | null;
      paymentTermsDays?: number | null;
    },
  >(contractor: T, includeSensitive: boolean) {
    const rawValue = contractor.contractValue;
    const contractValue =
      rawValue !== null && rawValue !== undefined ? String(rawValue) : null;
    if (includeSensitive) {
      return { ...contractor, contractValue };
    }
    return {
      ...contractor,
      panNumber: null,
      contractValue: null,
      bankAccountName: null,
      bankAccountNo: null,
      bankIfscCode: null,
      bankName: null,
      paymentTermsDays: null,
    };
  }

  private async buildContractorData(
    repos: LabourRepos,
    companyId: string,
    input: ContractorFieldsInput,
    existingDates?: { contractStartDate?: Date | null; contractEndDate?: Date | null },
  ): Promise<Record<string, unknown>> {
    const contractStartDate = parseNullableDateOnly('contractStartDate', input.contractStartDate);
    const contractEndDate = parseNullableDateOnly('contractEndDate', input.contractEndDate);
    const effectiveStart =
      contractStartDate !== undefined ? contractStartDate : (existingDates?.contractStartDate ?? null);
    const effectiveEnd =
      contractEndDate !== undefined ? contractEndDate : (existingDates?.contractEndDate ?? null);
    if (effectiveStart !== null && effectiveEnd !== null && effectiveEnd < effectiveStart) {
      throw new LabourValidationError('contractEndDate', 'must be on or after contractStartDate');
    }

    if (input.projectId !== undefined && input.projectId !== null && repos.projects !== undefined) {
      const project = await repos.projects.findById(companyId, input.projectId);
      if (project === null) throw new LabourEntityNotFoundError('Project');
    }

    let normalizedSiteIds: string[] | undefined;
    if (input.siteIds !== undefined) {
      normalizedSiteIds = [...new Set(input.siteIds)];
      if (normalizedSiteIds.length > 0) {
        if (repos.sites.findByIds !== undefined) {
          const found = await repos.sites.findByIds(companyId, normalizedSiteIds);
          if (found.size !== normalizedSiteIds.length) {
            throw new LabourEntityNotFoundError('Site');
          }
        } else {
          for (const sid of normalizedSiteIds) {
            const site = await repos.sites.findById(companyId, sid);
            if (site === null) throw new LabourEntityNotFoundError('Site');
          }
        }
      }
    }

    if (
      input.approvedHeadcount !== undefined &&
      input.approvedHeadcount !== null &&
      input.approvedHeadcount < 1
    ) {
      throw new LabourValidationError('approvedHeadcount', 'must be at least 1');
    }
    if (
      input.paymentTermsDays !== undefined &&
      input.paymentTermsDays !== null &&
      input.paymentTermsDays < 0
    ) {
      throw new LabourValidationError('paymentTermsDays', 'must be 0 or greater');
    }

    const labourLicenceValidUntil = parseNullableDateOnly(
      'labourLicenceValidUntil',
      input.labourLicenceValidUntil,
    );
    const wcPolicyValidUntil = parseNullableDateOnly('wcPolicyValidUntil', input.wcPolicyValidUntil);

    const out: Record<string, unknown> = {};
    const setIfDefined = (key: string, val: unknown) => {
      if (val !== undefined) out[key] = val;
    };
    setIfDefined('workOrderRef', normalizeNullableString(input.workOrderRef));
    setIfDefined('contactName', normalizeNullableString(input.contactName));
    setIfDefined('contactPhone', normalizeNullableString(input.contactPhone));
    setIfDefined('contactEmail', normalizeNullableString(input.contactEmail));
    setIfDefined('address', normalizeNullableString(input.address));
    setIfDefined('city', normalizeNullableString(input.city));
    setIfDefined('state', normalizeNullableString(input.state));
    setIfDefined('pincode', normalizeNullableString(input.pincode));
    setIfDefined('gstNumber', normalizeNullableString(input.gstNumber, { upper: true }));
    setIfDefined('panNumber', normalizeNullableString(input.panNumber, { upper: true }));
    if (input.tradeCategories !== undefined) {
      out.tradeCategories = [
        ...new Set(input.tradeCategories.map((t) => t.trim()).filter((t) => t.length > 0)),
      ];
    }
    setIfDefined('projectId', input.projectId);
    setIfDefined('siteIds', normalizedSiteIds);
    setIfDefined('contractStartDate', contractStartDate);
    setIfDefined('contractEndDate', contractEndDate);
    if (input.contractValue !== undefined) {
      out.contractValue =
        input.contractValue === null ? null : String(input.contractValue).trim();
    }
    setIfDefined('approvedHeadcount', input.approvedHeadcount);
    setIfDefined('labourLicenceNo', normalizeNullableString(input.labourLicenceNo));
    setIfDefined('labourLicenceValidUntil', labourLicenceValidUntil);
    setIfDefined('pfCode', normalizeNullableString(input.pfCode));
    setIfDefined('esicCode', normalizeNullableString(input.esicCode));
    setIfDefined('wcPolicyNo', normalizeNullableString(input.wcPolicyNo));
    setIfDefined('wcPolicyValidUntil', wcPolicyValidUntil);
    setIfDefined('bankAccountName', normalizeNullableString(input.bankAccountName));
    setIfDefined('bankAccountNo', normalizeNullableString(input.bankAccountNo));
    setIfDefined('bankIfscCode', normalizeNullableString(input.bankIfscCode, { upper: true }));
    setIfDefined('bankName', normalizeNullableString(input.bankName));
    setIfDefined('paymentTermsDays', input.paymentTermsDays);
    return out;
  }

  async createContractor(
    actor: ActorContext,
    companyId: string,
    input: {
      code?: string;
      name: string;
      type: 'CONTRACTOR' | 'SUBCONTRACTOR';
      parentContractorId?: string;
    } & ContractorFieldsInput,
  ) {
    return this.uow.run(async (repos) => {
      const access = await this.resolveActor(repos, actor, companyId);
      this.requireOperation(access, OP_LABOUR_CONTRACTOR_MANAGE);
      if (input.type === 'SUBCONTRACTOR') {
        if (input.parentContractorId === undefined) {
          throw new LabourValidationError(
            'parentContractorId',
            'is required for SUBCONTRACTOR records',
          );
        }
        const parent = await repos.contractors.findById(companyId, input.parentContractorId);
        if (parent?.type !== 'CONTRACTOR') {
          throw new LabourValidationError(
            'parentContractorId',
            'must reference a same-company CONTRACTOR',
          );
        }
      } else if (input.parentContractorId !== undefined) {
        throw new LabourValidationError(
          'parentContractorId',
          'is only valid on SUBCONTRACTOR records',
        );
      }
      const extraData = await this.buildContractorData(repos, companyId, input);
      const resolvedCode = repos.sequences
        ? (await repos.sequences.resolveCode(companyId, input.type, input.code)).toUpperCase()
        : input.code?.trim().toUpperCase();
      if (!resolvedCode) {
        throw new LabourValidationError('code', 'is required');
      }
      const contractor = await repos.contractors.create({
        companyId,
        code: resolvedCode,
        name: input.name.trim(),
        type: input.type,
        ...(input.parentContractorId !== undefined
          ? { parentContractorId: input.parentContractorId }
          : {}),
        ...extraData,
      });
      await repos.audit.record(
        auditEntry(actor, {
          action: 'LABOUR_CONTRACTOR_CREATED',
          entityType: 'CONTRACTOR',
          entityId: contractor.id,
          companyId,
          statusAfter: contractor.status,
        }),
      );
      return this.projectContractor(contractor, true);
    });
  }

  private buildListPaginationMeta(
    pageNum: number,
    limit: number,
    total: number,
    nextCursor: string | null,
  ) {
    return {
      page: pageNum,
      limit,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / limit),
      hasNextPage: pageNum * limit < total || nextCursor !== null,
      hasPrevPage: pageNum > 1,
      nextCursor,
    };
  }

  private async loadTodayAttendance(
    repos: LabourRepos,
    companyId: string,
    siteIds: readonly string[],
    siteMap: Map<string, { id: string; code: string; name: string; timezone?: string | null }>,
    employeeIds: readonly string[],
  ) {
    const now = new Date();
    const siteBusinessDates = new Map<string, string>();
    for (const sid of siteIds) {
      const tz = siteMap.get(sid)?.timezone ?? 'Asia/Kolkata';
      siteBusinessDates.set(sid, getBusinessDate(now, tz));
    }
    const uniqueDates = [...new Set(siteBusinessDates.values())];
    const sessions =
      employeeIds.length > 0 &&
      uniqueDates.length > 0 &&
      repos.attendance?.findSessionsByEmployeesAndDates !== undefined
        ? await repos.attendance.findSessionsByEmployeesAndDates(
            companyId,
            employeeIds,
            uniqueDates,
          )
        : [];
    type AttendanceRow = (typeof sessions)[number];
    const bySiteKey = new Map<string, AttendanceRow>();
    const byEmpDateKey = new Map<string, AttendanceRow>();
    for (const s of sessions) {
      if (s.siteId !== null) {
        const siteKey = `${s.employeeId}:${s.siteId}:${s.businessDate}`;
        if (!bySiteKey.has(siteKey)) bySiteKey.set(siteKey, s);
      }
      const empKey = `${s.employeeId}:${s.businessDate}`;
      if (!byEmpDateKey.has(empKey)) byEmpDateKey.set(empKey, s);
    }
    const resolve = (employeeId: string, siteId: string) => {
      const businessDate = siteBusinessDates.get(siteId) ?? getBusinessDate(now, 'Asia/Kolkata');
      const session =
        bySiteKey.get(`${employeeId}:${siteId}:${businessDate}`) ??
        byEmpDateKey.get(`${employeeId}:${businessDate}`) ??
        null;
      return { businessDate, session };
    };
    return { resolve };
  }

  private async requireContractorReadAccess(
    repos: LabourRepos,
    actor: ActorContext,
    companyId: string,
    access: ActorAccess,
  ): Promise<void> {
    const allowedOps = [
      ...DIRECTORY_OPS,
      OP_LABOUR_CONTRACTOR_MANAGE,
      'MACHINERY_ASSET_VIEW',
      'MACHINERY_ASSET_REGISTER',
      'MACHINERY_ASSET_UPDATE',
      'MACHINERY_OWNERSHIP_VIEW',
      'MACHINERY_OWNERSHIP_UPDATE',
      'MACHINERY_RENTAL_VIEW',
    ];
    if (access.isOwner || allowedOps.some((op) => access.ops.has(op))) return;
    const isLeadership = await repos.access.hasRoleAssignment(
      companyId,
      actor.actorId,
      LEADERSHIP_KEYS,
      new Date(),
    );
    if (!isLeadership) {
      this.requireAnyOperation(access, [...DIRECTORY_OPS, OP_LABOUR_CONTRACTOR_MANAGE]);
    }
  }

  async listContractors(
    actor: ActorContext,
    companyId: string,
    filter: {
      status?: string;
      type?: 'CONTRACTOR' | 'SUBCONTRACTOR';
      siteId?: string;
      projectId?: string;
      tradeCategory?: string;
      city?: string;
      state?: string;
      q?: string;
      onlyIncomplete?: boolean;
      page?: number;
      cursor?: string;
      limit: number;
    },
  ) {
    return this.uow.read(async (repos) => {
      const access = await this.resolveActor(repos, actor, companyId);
      await this.requireContractorReadAccess(repos, actor, companyId, access);
      const includeSensitive = await this.canViewContractorSensitive(
        repos,
        actor,
        companyId,
        access,
      );
      const pageNum = filter.page !== undefined && filter.page >= 1 ? filter.page : 1;
      const page = await repos.contractors.list(companyId, filter);
      const boundary = await this.getActorBoundary(repos, actor, companyId, access);
      const scopedItems = boundary.unrestricted
        ? page.items
        : page.items.filter((c) => {
            const cSiteIds = Array.isArray(c.siteIds) ? c.siteIds : [];
            if (cSiteIds.length === 0) return true;
            return cSiteIds.some((sid) => boundary.siteIds.includes(sid));
          });
      const contractorIds = scopedItems.map((c) => c.id);
      const activeEngagements =
        contractorIds.length > 0 && repos.engagements.findActiveByContractors !== undefined
          ? await repos.engagements.findActiveByContractors(companyId, contractorIds)
          : [];
      const engSiteIds = [...new Set(activeEngagements.map((e) => e.siteId))];
      const engEmployeeIds = [...new Set(activeEngagements.map((e) => e.employeeId))];
      const engSiteMap =
        engSiteIds.length > 0 && repos.sites.findByIds !== undefined
          ? await repos.sites.findByIds(companyId, engSiteIds)
          : new Map<string, { id: string; code: string; name: string; timezone?: string | null }>();
      const attendanceLookup = await this.loadTodayAttendance(
        repos,
        companyId,
        engSiteIds,
        engSiteMap,
        engEmployeeIds,
      );
      const contractorWorkers = new Map<
        string,
        { active: Set<string>; present: Set<string> }
      >();
      for (const eng of activeEngagements) {
        let entry = contractorWorkers.get(eng.contractorId);
        if (!entry) {
          entry = { active: new Set<string>(), present: new Set<string>() };
          contractorWorkers.set(eng.contractorId, entry);
        }
        entry.active.add(eng.employeeId);
        if (attendanceLookup.resolve(eng.employeeId, eng.siteId).session !== null) {
          entry.present.add(eng.employeeId);
        }
      }
      const projected = scopedItems.map((c) => {
        const onboarding = evaluateContractorOnboarding(c);
        const counts = contractorWorkers.get(c.id);
        const activeWorkersCount = counts ? counts.active.size : 0;
        const presentTodayCount = counts ? counts.present.size : 0;
        return {
          ...this.projectContractor(c, includeSensitive),
          onboardingPendingCount: onboarding.onboardingPendingCount,
          todayAttendance: {
            activeWorkersCount,
            presentTodayCount,
            absentTodayCount: Math.max(0, activeWorkersCount - presentTodayCount),
          },
        };
      });
      const items =
        filter.onlyIncomplete === true
          ? projected.filter((c) => c.onboardingPendingCount > 0)
          : projected;
      const total =
        filter.onlyIncomplete === true ? items.length : (page.total ?? items.length);
      return {
        items,
        nextCursor: page.nextCursor,
        pagination: this.buildListPaginationMeta(pageNum, filter.limit, total, page.nextCursor),
        appliedFilters: {
          status: filter.status ?? null,
          type: filter.type ?? null,
          siteId: filter.siteId ?? null,
          projectId: filter.projectId ?? null,
          tradeCategory: filter.tradeCategory ?? null,
          city: filter.city ?? null,
          state: filter.state ?? null,
          q: filter.q ?? null,
          onlyIncomplete: filter.onlyIncomplete ?? false,
        },
        filterKeys: [
          'status',
          'type',
          'siteId',
          'projectId',
          'tradeCategory',
          'city',
          'state',
          'q',
          'onlyIncomplete',
          'page',
          'limit',
          'cursor',
        ],
        filters: {
          statuses: ['ACTIVE', 'INACTIVE'],
          types: ['CONTRACTOR', 'SUBCONTRACTOR'],
        },
      };
    });
  }

  async getContractor(actor: ActorContext, companyId: string, id: string) {
    return this.uow.read(async (repos) => {
      const access = await this.resolveActor(repos, actor, companyId);
      await this.requireContractorReadAccess(repos, actor, companyId, access);
      const contractor = await repos.contractors.findById(companyId, id);
      if (contractor === null) throw new LabourEntityNotFoundError('Contractor');
      await this.assertContractorInBoundary(repos, actor, companyId, contractor, access);
      const includeSensitive = await this.canViewContractorSensitive(
        repos,
        actor,
        companyId,
        access,
      );
      const docs = repos.contractors.listDocuments
        ? await repos.contractors.listDocuments(companyId, id)
        : [];
      const onboarding = evaluateContractorOnboarding(
        contractor,
        new Date(),
        getVerifiedContractorDocTypes(docs),
      );
      return {
        ...this.projectContractor(contractor, includeSensitive),
        ...onboarding,
      };
    });
  }

  private async requireReminderPermission(
    repos: LabourRepos,
    actor: ActorContext,
    companyId: string,
    access: ActorAccess,
    allowedOps: readonly string[],
  ): Promise<void> {
    if (access.isOwner || allowedOps.some((op) => access.ops.has(op))) return;
    const isAdminOrLeadership = await repos.access.hasRoleAssignment(
      companyId,
      actor.actorId,
      [...LEADERSHIP_KEYS, 'FINANCE_STAFF'],
      new Date(),
    );
    if (!isAdminOrLeadership) {
      this.requireAnyOperation(access, allowedOps);
    }
  }

  async sendContractorOnboardingReminder(
    actor: ActorContext,
    companyId: string,
    contractorId: string,
    input: { siteId?: string; note?: string },
  ): Promise<{
    sent: boolean;
    recipientCount: number;
    onboardingPendingCount: number;
    onboardingMissing: OnboardingMissingItem[];
  }> {
    return this.uow.run(async (repos) => {
      const access = await this.resolveActor(repos, actor, companyId);
      await this.requireReminderPermission(repos, actor, companyId, access, [
        ...DIRECTORY_OPS,
        OP_LABOUR_CONTRACTOR_MANAGE,
      ]);
      const contractor = await repos.contractors.findById(companyId, contractorId);
      if (contractor === null) throw new LabourEntityNotFoundError('Contractor');
      await this.assertContractorInBoundary(repos, actor, companyId, contractor, access);
      const docs = repos.contractors.listDocuments
        ? await repos.contractors.listDocuments(companyId, contractorId)
        : [];
      const onboarding = evaluateContractorOnboarding(
        contractor,
        new Date(),
        getVerifiedContractorDocTypes(docs),
      );
      if (onboarding.onboardingPendingCount === 0) {
        return {
          sent: false,
          recipientCount: 0,
          onboardingPendingCount: 0,
          onboardingMissing: [],
        };
      }
      if (input.siteId !== undefined) {
        await this.assertSiteInBoundary(repos, actor, companyId, input.siteId, access);
      }
      const targetSiteIds =
        input.siteId !== undefined
          ? [input.siteId]
          : Array.isArray(contractor.siteIds)
            ? contractor.siteIds
            : [];
      const recipientPrincipalIds =
        targetSiteIds.length > 0 && repos.access.findSiteEngineerPrincipalIds !== undefined
          ? await repos.access.findSiteEngineerPrincipalIds(companyId, targetSiteIds, new Date())
          : [];
      if (recipientPrincipalIds.length > 0 && repos.outbox !== undefined) {
        await repos.outbox.record({
          companyId,
          eventType: 'CONTRACTOR_ONBOARDING_REMINDER',
          aggregateType: 'CONTRACTOR',
          aggregateId: contractor.id,
          eventKey: randomUUID(),
          recipientPrincipalIds,
          summary: {
            contractorName: contractor.name,
            contractorCode: contractor.code,
            missingCount: String(onboarding.onboardingPendingCount),
            missingLabels: onboarding.onboardingMissing.map((m) => m.label).join(', '),
            ...(input.note?.trim() ? { note: input.note.trim() } : {}),
          },
        });
      }
      await repos.audit.record(
        auditEntry(actor, {
          action: 'CONTRACTOR_ONBOARDING_REMINDER_SENT',
          entityType: 'CONTRACTOR',
          entityId: contractor.id,
          companyId,
          metadata: {
            recipientCount: recipientPrincipalIds.length,
            missingCount: onboarding.onboardingPendingCount,
          },
        }),
      );
      return {
        sent: recipientPrincipalIds.length > 0,
        recipientCount: recipientPrincipalIds.length,
        ...onboarding,
      };
    });
  }

  async updateContractor(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: {
      name?: string;
      status?: 'ACTIVE' | 'INACTIVE';
      expectedVersion: number;
    } & ContractorFieldsInput,
  ) {
    return this.uow.run(async (repos) => {
      const access = await this.resolveActor(repos, actor, companyId);
      this.requireOperation(access, OP_LABOUR_CONTRACTOR_MANAGE);
      const existing = await repos.contractors.findById(companyId, id);
      if (existing === null) throw new LabourEntityNotFoundError('Contractor');
      const extraData = await this.buildContractorData(repos, companyId, input, {
        contractStartDate: existing.contractStartDate ?? null,
        contractEndDate: existing.contractEndDate ?? null,
      });
      const updated = await repos.contractors.updateIfVersion(
        companyId,
        id,
        input.expectedVersion,
        {
          ...(input.name !== undefined ? { name: input.name.trim() } : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
          ...extraData,
        },
      );
      if (updated === null) throw new LabourConflictError();
      await repos.audit.record(
        auditEntry(actor, {
          action: 'LABOUR_CONTRACTOR_UPDATED',
          entityType: 'CONTRACTOR',
          entityId: id,
          companyId,
          statusBefore: existing.status,
          statusAfter: updated.status,
        }),
      );
      return this.projectContractor(updated, true);
    });
  }

  // ----------------------------------------------------------- registration

  async registerLabour(
    actor: ActorContext,
    companyId: string,
    input: RegisterLabourInput,
  ): Promise<{
    employee: { id: string; employeeCode: string; displayName: string };
    engagement: LabourEngagement;
    card: { id: string; cardSerialNo: string; status: string; qrValue?: string };
    membershipCreated: boolean;
    reusedEmployee: boolean;
    replayed?: boolean;
  }> {
    const joiningDate = parseDateOnly('joiningDate', input.joiningDate);
    const hasRestrictedInput =
      input.profile !== undefined ||
      input.emergencyContactName !== undefined ||
      input.emergencyContactPhone !== undefined;

    return this.uow.run(async (repos) => {
      const access = await this.resolveActor(repos, actor, companyId);
      this.requireOperation(access, OP_LABOUR_RECORD_CREATE);
      if (input.source !== 'INDIVIDUAL') {
        this.requireOperation(access, OP_LABOUR_CONTRACTOR_LINK);
      }
      // Restricted personal fields require the sensitive-data grant.
      if (hasRestrictedInput) this.requireOperation(access, OP_LABOUR_SENSITIVE_VIEW);

      // Idempotent retry: the same key returns the stored registration
      // BEFORE creating anything — otherwise a retry would mint an orphan
      // Employee row and burn a counter serial.
      const replay = await repos.engagements.findByIdempotencyKey(
        companyId,
        actor.actorId,
        input.idempotencyKey,
      );
      if (replay !== null) {
        const emp = await repos.employees.findById(companyId, replay.employeeId);
        if (emp === null) throw new LabourEntityNotFoundError('Employee');
        const card =
          (await repos.cards.findActiveForEmployee(companyId, replay.employeeId)) ??
          (await repos.cards.findLatestForEmployee(companyId, replay.employeeId));
        return {
          employee: { id: emp.id, employeeCode: emp.employeeCode, displayName: emp.displayName },
          engagement: replay,
          card:
            card !== null
              ? { id: card.id, cardSerialNo: card.cardSerialNo, status: card.status }
              : { id: '', cardSerialNo: '', status: 'NONE' },
          membershipCreated: false,
          reusedEmployee: true,
          replayed: true,
        };
      }

      const site = await this.assertSiteInBoundary(repos, actor, companyId, input.siteId, access);
      if (site.status !== 'ACTIVE') {
        throw new LabourValidationError('siteId', 'site is not ACTIVE');
      }
      await this.validateSiteDepartment(repos, companyId, site.id, input.departmentId);
      const contractor = await this.validateContractorForSource(
        repos,
        companyId,
        input.source,
        input.contractorId,
      );
      if (input.supervisorEmployeeId !== undefined) {
        if (!(await repos.employees.existsActive(companyId, input.supervisorEmployeeId))) {
          throw new LabourValidationError(
            'supervisorEmployeeId',
            'must be an ACTIVE employee of this company',
          );
        }
      }
      const responsiblePiEmployeeId = await repos.access.findSitePiEmployeeId(
        companyId,
        site.projectId,
        site.id,
        new Date(),
      );

      // ----------------------------------------------------- employee resolve
      let employeeId: string;
      let employeeCode: string;
      let displayName: string;
      let reusedEmployee = false;
      if (input.employeeId !== undefined) {
        const existing = await repos.employees.findById(companyId, input.employeeId);
        if (existing === null) throw new LabourEntityNotFoundError('Employee');
        if (existing.status !== 'ACTIVE') {
          throw new LabourValidationError(
            'employeeId',
            'only ACTIVE employees can be re-engaged; use the workforce reinstate flow first',
          );
        }
        const exitBlocked = await repos.workforceExits.coversSite(
          companyId,
          existing.id,
          site.id,
          site.projectId,
        );
        if (exitBlocked) {
          throw new LabourConflictError('a permanent exit marker covers this site for the worker');
        }
        employeeId = existing.id;
        employeeCode = existing.employeeCode;
        displayName = existing.displayName;
        reusedEmployee = true;
        // Contact fields supplied alongside a reuse are applied with optimistic
        // concurrency — a stale version fails the whole registration atomically.
        const contactPatch: Record<string, unknown> = {};
        if (input.contactPhone !== undefined) contactPatch.contactPhone = input.contactPhone;
        if (input.contactEmail !== undefined) contactPatch.contactEmail = input.contactEmail;
        if (input.emergencyContactName !== undefined) {
          contactPatch.emergencyContactName = input.emergencyContactName;
        }
        if (input.emergencyContactPhone !== undefined) {
          contactPatch.emergencyContactPhone = input.emergencyContactPhone;
        }
        if (Object.keys(contactPatch).length > 0) {
          const patched = await repos.employees.updateIfVersion(
            companyId,
            employeeId,
            existing.version,
            contactPatch,
          );
          if (!patched) throw new LabourConflictError();
        }
      } else {
        if (input.displayName === undefined || input.displayName.trim().length === 0) {
          throw new LabourValidationError('displayName', 'is required for new workers');
        }
        employeeCode = repos.sequences
          ? await repos.sequences.resolveCode(companyId, 'LABOUR')
          : formatLabourId(await repos.cardCounter.allocate(companyId));
        const created = await repos.employees.create({
          companyId,
          employeeCode,
          displayName: input.displayName.trim(),
          engagementType:
            input.engagementType ??
            (input.source === 'INDIVIDUAL' ? 'DAILY_WAGE' : 'CONTRACTOR_WORKER'),
          ...(input.designation !== undefined ? { designation: input.designation.trim() } : {}),
          ...(input.tradeCategory !== undefined
            ? { tradeCategory: input.tradeCategory.trim() }
            : {}),
          joiningDate,
          ...(input.contactPhone !== undefined ? { contactPhone: input.contactPhone } : {}),
          ...(input.contactEmail !== undefined ? { contactEmail: input.contactEmail } : {}),
          ...(input.emergencyContactName !== undefined
            ? { emergencyContactName: input.emergencyContactName }
            : {}),
          ...(input.emergencyContactPhone !== undefined
            ? { emergencyContactPhone: input.emergencyContactPhone }
            : {}),
          status: 'ACTIVE',
        });
        employeeId = created.id;
        displayName = input.displayName.trim();
      }

      // ---------------------------------------------- engagement + membership
      const duplicate = await repos.engagements.findActiveForSite(companyId, employeeId, site.id);
      if (duplicate !== null) throw new LabourDuplicateEngagementError();

      let membershipCreated = false;
      if (!(await repos.memberships.hasActive(companyId, employeeId, input.departmentId))) {
        const isPrimary = !(await repos.memberships.hasAnyActivePrimary(companyId, employeeId));
        await repos.memberships.create({
          companyId,
          employeeId,
          departmentId: input.departmentId,
          isPrimary,
          startedAt: new Date(),
        });
        membershipCreated = true;
      }

      const engagement = await repos.engagements.create({
        companyId,
        employeeId,
        projectId: site.projectId,
        siteId: site.id,
        departmentId: input.departmentId,
        source: input.source,
        ...(contractor !== null ? { contractorId: contractor.id } : {}),
        skillCategory: input.skillCategory ?? 'UNSKILLED',
        ...(input.skillLevel !== undefined ? { skillLevel: input.skillLevel.trim() } : {}),
        ...(input.tradeCategory !== undefined ? { tradeCategory: input.tradeCategory.trim() } : {}),
        ...(input.jobRole !== undefined ? { jobRole: input.jobRole.trim() } : {}),
        ...(input.supervisorEmployeeId !== undefined
          ? { supervisorEmployeeId: input.supervisorEmployeeId }
          : {}),
        ...(input.workAssignmentNote !== undefined
          ? { workAssignmentNote: input.workAssignmentNote.trim() }
          : {}),
        ...(responsiblePiEmployeeId !== null ? { responsiblePiEmployeeId } : {}),
        joiningDate,
        createdByPrincipalId: actor.actorId,
        idempotencyKey: input.idempotencyKey,
      });

      if (input.profile !== undefined) {
        const p = input.profile;
        await repos.profiles.upsert(companyId, employeeId, {
          ...(p.dateOfBirth !== undefined
            ? { dateOfBirth: parseDateOnly('profile.dateOfBirth', p.dateOfBirth) }
            : {}),
          ...(p.gender !== undefined ? { gender: p.gender } : {}),
          ...(p.bloodGroup !== undefined ? { bloodGroup: p.bloodGroup } : {}),
          ...(p.currentAddress !== undefined ? { currentAddress: p.currentAddress } : {}),
          ...(p.permanentAddress !== undefined ? { permanentAddress: p.permanentAddress } : {}),
        });
      }

      // ------------------------------------------------------------- card
      let card = await repos.cards.findActiveForEmployee(companyId, employeeId);
      if (card === null) {
        // Reuse the newly allocated employeeCode so worker ID and card serial
        // match and we never burn two LABOUR sequence numbers on registration.
        const cardSerialNo = !reusedEmployee
          ? employeeCode
          : repos.sequences
            ? await repos.sequences.resolveCode(companyId, 'LABOUR')
            : formatLabourId(await repos.cardCounter.allocate(companyId));
        card = await repos.cards.create({
          companyId,
          employeeId,
          cardSerialNo,
          qrValue: newQrValue(),
          issuedByPrincipalId: actor.actorId,
        });
        await repos.audit.record(
          auditEntry(actor, {
            action: 'LABOUR_CARD_ISSUED',
            entityType: 'LABOUR_CARD',
            entityId: card.id,
            companyId,
            statusAfter: card.status,
          }),
        );
      }

      await repos.audit.record(
        auditEntry(actor, {
          action: 'LABOUR_REGISTERED',
          entityType: 'LABOUR_ENGAGEMENT',
          entityId: engagement.id,
          companyId,
          statusAfter: engagement.status,
          metadata: {
            employeeId,
            siteId: site.id,
            projectId: site.projectId,
            source: input.source,
            reusedEmployee,
            membershipCreated,
          },
        }),
      );

      return {
        employee: { id: employeeId, employeeCode, displayName },
        engagement,
        card: {
          id: card.id,
          cardSerialNo: card.cardSerialNo,
          status: card.status,
        },
        membershipCreated,
        reusedEmployee,
      };
    });
  }

  // ------------------------------------------------------------------ lookup

  async lookupWorkers(
    actor: ActorContext,
    companyId: string,
    probe: { displayName?: string; contactPhone?: string },
  ): Promise<LabourLookupCandidate[]> {
    if (
      (probe.displayName === undefined || probe.displayName.trim().length === 0) &&
      (probe.contactPhone === undefined || probe.contactPhone.length === 0)
    ) {
      throw new LabourValidationError(
        'query',
        'at least one of displayName or contactPhone is required',
      );
    }
    return this.uow.read(async (repos) => {
      const access = await this.resolveActor(repos, actor, companyId);
      this.requireAnyOperation(access, [OP_LABOUR_RECORD_CREATE, OP_EMPLOYEE_DIRECTORY_VIEW]);
      const rows = await repos.employees.searchLookup(companyId, probe, 20);
      // Batched enrichment: three bounded queries regardless of candidate
      // count (previously 3N sequential per-candidate queries). Exact-match
      // semantics and privacy behaviour are unchanged — no auto-merging.
      const ids = rows.map((row) => row.id);
      const [countByEmployee, activeCards, scopesByEmployee] = await Promise.all([
        repos.engagements.countActiveForEmployees(companyId, ids),
        repos.cards.findActiveForEmployees(companyId, ids),
        repos.employees.listActiveScopeIdsForEmployees(companyId, ids),
      ]);
      const cardByEmployee = new Map(activeCards.map((card) => [card.employeeId, card]));
      const candidates: LabourLookupCandidate[] = rows.map((row) => {
        const card = cardByEmployee.get(row.id);
        const scopes = scopesByEmployee.get(row.id);
        return {
          employeeId: row.id,
          labourId: card?.cardSerialNo ?? null,
          displayName: row.displayName,
          maskedPhone: maskPhone(row.contactPhone),
          employeeStatus: row.status,
          currentSiteIds: scopes?.siteIds ?? [],
          activeEngagementCount: countByEmployee.get(row.id) ?? 0,
        };
      });
      return candidates;
    });
  }

  // -------------------------------------------------------------------- list

  async listLabours(
    actor: ActorContext,
    companyId: string,
    filter: LabourListFilter,
  ) {
    const pageNum = filter.page !== undefined && filter.page >= 1 ? filter.page : 1;
    const appliedFilters = {
      siteId: filter.siteId ?? null,
      projectId: filter.projectId ?? null,
      departmentId: filter.departmentId ?? null,
      status: filter.status ?? null,
      source: filter.source ?? null,
      skillCategory: filter.skillCategory ?? null,
      tradeCategory: filter.tradeCategory ?? null,
      contractorId: filter.contractorId ?? null,
      contractorIds: filter.contractorIds ?? [],
      q: filter.q ?? null,
      onlyIncomplete: filter.onlyIncomplete ?? false,
    };
    const filterKeys = [
      'siteId',
      'projectId',
      'departmentId',
      'status',
      'source',
      'skillCategory',
      'tradeCategory',
      'contractorId',
      'contractorIds',
      'q',
      'onlyIncomplete',
      'page',
      'limit',
      'cursor',
    ];
    const filters = {
      statuses: ['ACTIVE', 'ENDED'],
      sources: ['INDIVIDUAL', 'CONTRACTOR', 'SUBCONTRACTOR'],
      skillCategories: ['SKILLED', 'UNSKILLED', 'ALL_ROUNDER'],
    };

    return this.uow.read(async (repos) => {
      const access = await this.resolveActor(repos, actor, companyId);
      this.requireAnyOperation(access, DIRECTORY_OPS);
      const canViewSensitive = access.isOwner || access.ops.has(OP_LABOUR_SENSITIVE_VIEW);
      const boundary = await this.getActorBoundary(repos, actor, companyId, access);
      if (
        !boundary.unrestricted &&
        boundary.projectIds.length === 0 &&
        boundary.siteIds.length === 0
      ) {
        return {
          items: [],
          nextCursor: null,
          pagination: this.buildListPaginationMeta(pageNum, filter.limit, 0, null),
          summary: {
            totalLabour: 0,
            activeLabour: 0,
            endedLabour: 0,
            presentToday: 0,
            absentToday: 0,
          },
          appliedFilters,
          filterKeys,
          filters,
        };
      }
      const listFilter = {
        ...filter,
        ...(boundary.unrestricted
          ? {}
          : { allowedProjectIds: boundary.projectIds, allowedSiteIds: boundary.siteIds }),
      };
      const [page, engSummary] = await Promise.all([
        repos.engagements.list(companyId, listFilter),
        repos.engagements.summarize !== undefined
          ? repos.engagements.summarize(companyId, listFilter)
          : Promise.resolve(null),
      ]);
      const allEmployeeIds = new Set<string>(page.items.map((item) => item.employeeId));
      const allSiteIds = new Set<string>(page.items.map((item) => item.siteId));
      if (engSummary !== null) {
        for (const r of engSummary.activeRows) {
          allEmployeeIds.add(r.employeeId);
          allSiteIds.add(r.siteId);
        }
      }
      const pageEmployeeIds = [...new Set(page.items.map((item) => item.employeeId))];
      const employeeIds = [...allEmployeeIds];
      const siteIds = [...allSiteIds];
      const contractorIds = [
        ...new Set(page.items.map((item) => item.contractorId).filter((id): id is string => id !== null)),
      ];
      const [photoMap, employeeMap, siteMap, contractorMap, docTypesMap] = await Promise.all([
        pageEmployeeIds.length > 0 && repos.employees.findPhotoDocumentIds !== undefined
          ? repos.employees.findPhotoDocumentIds(companyId, pageEmployeeIds)
          : Promise.resolve(new Map<string, string>()),
        pageEmployeeIds.length > 0 && repos.employees.findSummaryByIds !== undefined
          ? repos.employees.findSummaryByIds(companyId, pageEmployeeIds)
          : Promise.resolve(new Map()),
        siteIds.length > 0 && repos.sites.findByIds !== undefined
          ? repos.sites.findByIds(companyId, siteIds)
          : Promise.resolve(new Map()),
        contractorIds.length > 0 && repos.contractors.findByIds !== undefined
          ? repos.contractors.findByIds(companyId, contractorIds)
          : Promise.resolve(new Map()),
        pageEmployeeIds.length > 0 && repos.employees.findDocumentTypesByEmployeeIds !== undefined
          ? repos.employees.findDocumentTypesByEmployeeIds(companyId, pageEmployeeIds)
          : Promise.resolve(new Map<string, Set<string>>()),
      ]);
      const attendanceLookup = await this.loadTodayAttendance(
        repos,
        companyId,
        siteIds,
        siteMap,
        employeeIds,
      );
      const mapped = page.items.map((item) => {
        const emp = employeeMap.get(item.employeeId);
        const docTypes = new Set<string>(docTypesMap.get(item.employeeId) ?? []);
        const photoDocId = photoMap.get(item.employeeId) ?? null;
        if (photoDocId !== null) docTypes.add('PHOTO');
        const onboarding = evaluateLabourOnboarding({
          contactPhone: emp?.contactPhone ?? null,
          emergencyContactName: emp?.emergencyContactName ?? null,
          emergencyContactPhone: emp?.emergencyContactPhone ?? null,
          fitnessStatus: item.fitnessStatus,
          documentTypes: docTypes,
        });
        const siteEntry = siteMap.get(item.siteId);
        const { businessDate: bDate, session: todaySession } = attendanceLookup.resolve(
          item.employeeId,
          item.siteId,
        );
        return {
          ...item,
          employeeCode: emp?.employeeCode ?? null,
          displayName: emp?.displayName ?? null,
          contactPhone: emp
            ? canViewSensitive
              ? emp.contactPhone
              : maskPhone(emp.contactPhone)
            : null,
          employeeStatus: emp?.status ?? null,
          designation: emp?.designation ?? null,
          site: siteEntry
            ? { id: siteEntry.id, code: siteEntry.code, name: siteEntry.name }
            : null,
          contractor:
            item.contractorId !== null ? (contractorMap.get(item.contractorId) ?? null) : null,
          ...this.buildPhotoFields(companyId, item.employeeId, photoDocId),
          onboardingPendingCount: onboarding.onboardingPendingCount,
          todayAttendance: {
            businessDate: bDate,
            status: todaySession !== null ? ('PRESENT' as const) : ('ABSENT' as const),
            sessionStatus: todaySession?.status ?? null,
            punchInAt: todaySession?.punchInAt ?? null,
            punchOutAt: todaySession?.punchOutAt ?? null,
          },
        };
      });
      const items =
        filter.onlyIncomplete === true
          ? mapped.filter((item) => item.onboardingPendingCount > 0)
          : mapped;
      const total =
        filter.onlyIncomplete === true ? items.length : (page.total ?? items.length);
      let summary: {
        totalLabour: number;
        activeLabour: number;
        endedLabour: number;
        presentToday: number;
        absentToday: number;
      };
      if (engSummary !== null && filter.onlyIncomplete !== true) {
        let presentToday = 0;
        for (const r of engSummary.activeRows) {
          if (attendanceLookup.resolve(r.employeeId, r.siteId).session !== null) {
            presentToday += 1;
          }
        }
        summary = {
          totalLabour: engSummary.totalLabour,
          activeLabour: engSummary.activeLabour,
          endedLabour: engSummary.endedLabour,
          presentToday,
          absentToday: Math.max(0, engSummary.activeLabour - presentToday),
        };
      } else {
        let activeLabour = 0;
        let endedLabour = 0;
        let presentToday = 0;
        for (const item of items) {
          if (item.status === 'ACTIVE') {
            activeLabour += 1;
            if (item.todayAttendance.status === 'PRESENT') presentToday += 1;
          } else {
            endedLabour += 1;
          }
        }
        summary = {
          totalLabour: items.length,
          activeLabour,
          endedLabour,
          presentToday,
          absentToday: Math.max(0, activeLabour - presentToday),
        };
      }
      return {
        items,
        nextCursor: page.nextCursor,
        pagination: this.buildListPaginationMeta(pageNum, filter.limit, total, page.nextCursor),
        summary,
        appliedFilters,
        filterKeys,
        filters,
      };
    });
  }

  // ------------------------------------------------------------------ detail

  async getLabour(actor: ActorContext, companyId: string, employeeId: string) {
    return this.uow.read(async (repos) => {
      const access = await this.resolveActor(repos, actor, companyId);
      this.requireAnyOperation(access, DIRECTORY_OPS);
      const employee = await repos.employees.findById(companyId, employeeId);
      if (employee === null) throw new LabourEntityNotFoundError('Employee');
      const engagements = await repos.engagements.listForEmployee(companyId, employeeId, {
        limit: 50,
      });
      if (engagements.items.length === 0) throw new LabourEntityNotFoundError('LabourEngagement');
      // Scope check resolves against the worker's current engagement —
      // deterministic, never an arbitrary history row.
      const current = await repos.engagements.findCurrentForEmployee(companyId, employeeId);
      if (current === null) throw new LabourEntityNotFoundError('LabourEngagement');
      await this.assertRecordScope(repos, actor, companyId, current, access);
      const card = await repos.cards.findActiveForEmployee(companyId, employeeId);
      const photoDocumentId = await repos.employees.findPhotoDocumentId(companyId, employeeId);
      const photoFields = this.buildPhotoFields(companyId, employee.id, photoDocumentId);
      const engSiteIds = [...new Set(engagements.items.map((e) => e.siteId))];
      const engContractorIds = [
        ...new Set(
          engagements.items.map((e) => e.contractorId).filter((id): id is string => id !== null),
        ),
      ];
      const [siteMap, contractorMap, docTypesMap] = await Promise.all([
        engSiteIds.length > 0 && repos.sites.findByIds !== undefined
          ? repos.sites.findByIds(companyId, engSiteIds)
          : Promise.resolve(new Map()),
        engContractorIds.length > 0 && repos.contractors.findByIds !== undefined
          ? repos.contractors.findByIds(companyId, engContractorIds)
          : Promise.resolve(new Map()),
        repos.employees.findDocumentTypesByEmployeeIds !== undefined
          ? repos.employees.findDocumentTypesByEmployeeIds(companyId, [employeeId])
          : Promise.resolve(new Map<string, Set<string>>()),
      ]);
      const docTypes = new Set<string>(docTypesMap.get(employeeId) ?? []);
      if (photoDocumentId !== null) docTypes.add('PHOTO');
      const onboarding = evaluateLabourOnboarding({
        contactPhone: employee.contactPhone,
        emergencyContactName: employee.emergencyContactName,
        emergencyContactPhone: employee.emergencyContactPhone,
        fitnessStatus: current.fitnessStatus,
        documentTypes: docTypes,
      });
      const canViewSensitive = access.isOwner || access.ops.has(OP_LABOUR_SENSITIVE_VIEW);
      const profile = canViewSensitive
        ? await repos.profiles.findForEmployee(companyId, employeeId)
        : null;
      const contactPhone = canViewSensitive
        ? employee.contactPhone
        : maskPhone(employee.contactPhone);
      const contactEmail = canViewSensitive ? employee.contactEmail : null;
      const currentSite = siteMap.get(current.siteId) ?? null;
      const currentContractor =
        current.contractorId !== null ? (contractorMap.get(current.contractorId) ?? null) : null;
      return {
        id: employee.id,
        employeeId: employee.id,
        employeeCode: employee.employeeCode,
        displayName: employee.displayName,
        contactPhone,
        contactEmail,
        status: employee.status,
        tradeCategory: employee.tradeCategory,
        designation: employee.designation,
        joiningDate: employee.joiningDate,
        site: currentSite,
        contractor: currentContractor,
        ...photoFields,
        ...onboarding,
        employee: {
          id: employee.id,
          employeeCode: employee.employeeCode,
          displayName: employee.displayName,
          status: employee.status,
          tradeCategory: employee.tradeCategory,
          designation: employee.designation,
          joiningDate: employee.joiningDate,
          contactPhone,
          contactEmail,
          version: employee.version,
          ...photoFields,
        },
        engagements: engagements.items.map((e) => ({
          ...e,
          site: siteMap.get(e.siteId) ?? null,
          contractor: e.contractorId !== null ? (contractorMap.get(e.contractorId) ?? null) : null,
        })),
        card:
          card !== null
            ? {
                id: card.id,
                cardSerialNo: card.cardSerialNo,
                status: card.status,
                issuedAt: card.issuedAt,
                version: card.version,
                ...photoFields,
              }
            : null,
        ...(canViewSensitive
          ? {
              sensitive: {
                emergencyContactName: employee.emergencyContactName,
                emergencyContactPhone: employee.emergencyContactPhone,
                profile,
              },
            }
          : {}),
      };
    });
  }

  // ------------------------------------------------------------------- patch

  async patchLabour(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    input: {
      displayName?: string;
      designation?: string | null;
      tradeCategory?: string | null;
      contactPhone?: string | null;
      contactEmail?: string | null;
      emergencyContactName?: string | null;
      emergencyContactPhone?: string | null;
      profile?: {
        dateOfBirth?: string | null;
        gender?: string | null;
        bloodGroup?: string | null;
        currentAddress?: string | null;
        permanentAddress?: string | null;
      };
      expectedVersion: number;
    },
  ) {
    return this.uow.run(async (repos) => {
      const access = await this.resolveActor(repos, actor, companyId);
      this.requireOperation(access, OP_EMPLOYEE_PROFILE_UPDATE);
      const hasRestricted =
        input.profile !== undefined ||
        input.emergencyContactName !== undefined ||
        input.emergencyContactPhone !== undefined;
      if (hasRestricted) this.requireOperation(access, OP_LABOUR_SENSITIVE_VIEW);

      const employee = await repos.employees.findById(companyId, employeeId);
      if (employee === null) throw new LabourEntityNotFoundError('Employee');
      const currentEngagement = await repos.engagements.findCurrentForEmployee(
        companyId,
        employeeId,
      );
      if (currentEngagement === null) throw new LabourEntityNotFoundError('LabourEngagement');
      await this.assertRecordScope(repos, actor, companyId, currentEngagement, access);

      const ok = await repos.employees.updateIfVersion(
        companyId,
        employeeId,
        input.expectedVersion,
        {
          ...(input.displayName !== undefined ? { displayName: input.displayName.trim() } : {}),
          ...(input.designation !== undefined ? { designation: input.designation } : {}),
          ...(input.tradeCategory !== undefined ? { tradeCategory: input.tradeCategory } : {}),
          ...(input.contactPhone !== undefined ? { contactPhone: input.contactPhone } : {}),
          ...(input.contactEmail !== undefined ? { contactEmail: input.contactEmail } : {}),
          ...(input.emergencyContactName !== undefined
            ? { emergencyContactName: input.emergencyContactName }
            : {}),
          ...(input.emergencyContactPhone !== undefined
            ? { emergencyContactPhone: input.emergencyContactPhone }
            : {}),
        },
      );
      if (!ok) throw new LabourConflictError();

      if (input.profile !== undefined) {
        const p = input.profile;
        await repos.profiles.upsert(companyId, employeeId, {
          ...(p.dateOfBirth !== undefined
            ? {
                dateOfBirth:
                  p.dateOfBirth === null
                    ? null
                    : parseDateOnly('profile.dateOfBirth', p.dateOfBirth),
              }
            : {}),
          ...(p.gender !== undefined ? { gender: p.gender } : {}),
          ...(p.bloodGroup !== undefined ? { bloodGroup: p.bloodGroup } : {}),
          ...(p.currentAddress !== undefined ? { currentAddress: p.currentAddress } : {}),
          ...(p.permanentAddress !== undefined ? { permanentAddress: p.permanentAddress } : {}),
        });
      }

      await repos.audit.record(
        auditEntry(actor, {
          action: 'LABOUR_PROFILE_UPDATED',
          entityType: 'EMPLOYEE',
          entityId: employeeId,
          companyId,
          // Restricted fields are deliberately never diffed into audit text.
          metadata: { restrictedFieldsChanged: hasRestricted },
        }),
      );
      const fresh = await repos.employees.findById(companyId, employeeId);
      if (!fresh) return null;
      const canSeeSensitive = access.isOwner || access.ops.has(OP_LABOUR_SENSITIVE_VIEW);
      if (!canSeeSensitive) {
        const redacted = { ...fresh };
        delete (redacted as { emergencyContactName?: unknown }).emergencyContactName;
        delete (redacted as { emergencyContactPhone?: unknown }).emergencyContactPhone;
        return redacted;
      }
      return fresh;
    });
  }

  // -------------------------------------------------------------- engagements

  async createEngagement(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    input: CreateEngagementInput,
  ): Promise<{
    engagement: LabourEngagement;
    endedEngagement: LabourEngagement | null;
    membershipCreated: boolean;
    replayed?: boolean;
  }> {
    const joiningDate = parseDateOnly('joiningDate', input.joiningDate);
    return this.uow.run(async (repos) => {
      const access = await this.resolveActor(repos, actor, companyId);
      this.requireOperation(access, OP_LABOUR_PROJECT_ASSIGN);
      if (input.source !== 'INDIVIDUAL') {
        this.requireOperation(access, OP_LABOUR_CONTRACTOR_LINK);
      }

      const replay = await repos.engagements.findByIdempotencyKey(
        companyId,
        actor.actorId,
        input.idempotencyKey,
      );
      if (replay !== null) {
        return {
          engagement: replay,
          endedEngagement: null,
          membershipCreated: false,
          replayed: true,
        };
      }

      const employee = await repos.employees.findById(companyId, employeeId);
      if (employee === null) throw new LabourEntityNotFoundError('Employee');
      if (employee.status !== 'ACTIVE') {
        throw new LabourValidationError('employeeId', 'only ACTIVE employees can be engaged');
      }

      const site = await this.assertSiteInBoundary(repos, actor, companyId, input.siteId, access);
      if (site.status !== 'ACTIVE') {
        throw new LabourValidationError('siteId', 'site is not ACTIVE');
      }
      await this.validateSiteDepartment(repos, companyId, site.id, input.departmentId);
      const contractor = await this.validateContractorForSource(
        repos,
        companyId,
        input.source,
        input.contractorId,
      );
      if (input.supervisorEmployeeId !== undefined) {
        if (!(await repos.employees.existsActive(companyId, input.supervisorEmployeeId))) {
          throw new LabourValidationError(
            'supervisorEmployeeId',
            'must be an ACTIVE employee of this company',
          );
        }
      }
      const exitBlocked = await repos.workforceExits.coversSite(
        companyId,
        employeeId,
        site.id,
        site.projectId,
      );
      if (exitBlocked) {
        throw new LabourConflictError('a permanent exit marker covers this site for the worker');
      }

      // Close the current engagement atomically when supplied.
      let endedEngagement: LabourEngagement | null = null;
      if (input.endCurrentEngagementId !== undefined) {
        const current = await repos.engagements.findById(companyId, input.endCurrentEngagementId);
        if (current?.employeeId !== employeeId) {
          throw new LabourEntityNotFoundError('LabourEngagement');
        }
        await this.assertRecordScope(repos, actor, companyId, current, access);
        if (current.status !== 'ACTIVE') {
          throw new LabourTransitionError('LabourEngagement', current.status, 'ENDED');
        }
        const sameSite = current.siteId === site.id;
        const reason = input.endReason ?? (sameSite ? 'CONTRACTOR_CHANGE' : 'TRANSFER');
        if (sameSite && reason === 'TRANSFER') {
          throw new LabourValidationError(
            'endReason',
            'TRANSFER requires a different target site; use CONTRACTOR_CHANGE at the same site',
          );
        }
        endedEngagement = await repos.engagements.updateIfVersion(
          companyId,
          current.id,
          current.version,
          { status: 'ENDED', endedAt: new Date(), endReason: reason },
        );
        if (endedEngagement === null) throw new LabourConflictError();
        if (!sameSite && current.departmentId !== null) {
          // Site transfer ends the old site membership; attendance placement
          // continues through the new membership created below.
          await repos.memberships.endActiveInDept(
            companyId,
            employeeId,
            current.departmentId,
            'TRANSFERRED',
            `labour engagement ${current.id} transferred to site ${site.id}`,
          );
        }
        await repos.audit.record(
          auditEntry(actor, {
            action: 'LABOUR_ENGAGEMENT_ENDED',
            entityType: 'LABOUR_ENGAGEMENT',
            entityId: current.id,
            companyId,
            statusBefore: 'ACTIVE',
            statusAfter: 'ENDED',
            changedFields: { endReason: { before: null, after: reason } },
          }),
        );
      }

      const duplicate = await repos.engagements.findActiveForSite(companyId, employeeId, site.id);
      if (duplicate !== null) throw new LabourDuplicateEngagementError();

      let membershipCreated = false;
      if (!(await repos.memberships.hasActive(companyId, employeeId, input.departmentId))) {
        const isPrimary = !(await repos.memberships.hasAnyActivePrimary(companyId, employeeId));
        await repos.memberships.create({
          companyId,
          employeeId,
          departmentId: input.departmentId,
          isPrimary,
          startedAt: new Date(),
        });
        membershipCreated = true;
      }

      const responsiblePiEmployeeId = await repos.access.findSitePiEmployeeId(
        companyId,
        site.projectId,
        site.id,
        new Date(),
      );
      const engagement = await repos.engagements.create({
        companyId,
        employeeId,
        projectId: site.projectId,
        siteId: site.id,
        departmentId: input.departmentId,
        source: input.source,
        ...(contractor !== null ? { contractorId: contractor.id } : {}),
        skillCategory: input.skillCategory ?? 'UNSKILLED',
        ...(input.skillLevel !== undefined ? { skillLevel: input.skillLevel.trim() } : {}),
        ...(input.tradeCategory !== undefined ? { tradeCategory: input.tradeCategory.trim() } : {}),
        ...(input.jobRole !== undefined ? { jobRole: input.jobRole.trim() } : {}),
        ...(input.supervisorEmployeeId !== undefined
          ? { supervisorEmployeeId: input.supervisorEmployeeId }
          : {}),
        ...(input.workAssignmentNote !== undefined
          ? { workAssignmentNote: input.workAssignmentNote.trim() }
          : {}),
        ...(responsiblePiEmployeeId !== null ? { responsiblePiEmployeeId } : {}),
        joiningDate,
        createdByPrincipalId: actor.actorId,
        idempotencyKey: input.idempotencyKey,
      });

      // Re-onboarding a previously exited worker re-issues a card when none is
      // ACTIVE — the prior Labour ID serial is reused so the worker's printed
      // identity stays stable across exit and re-onboarding.
      const card = await repos.cards.findActiveForEmployee(companyId, employeeId);
      if (card === null) {
        const previousCard = await repos.cards.findLatestForEmployee(companyId, employeeId);
        const serial =
          previousCard?.cardSerialNo ??
          (repos.sequences
            ? await repos.sequences.resolveCode(companyId, 'LABOUR')
            : formatLabourId(await repos.cardCounter.allocate(companyId)));
        const newCard = await repos.cards.create({
          companyId,
          employeeId,
          cardSerialNo: serial,
          qrValue: newQrValue(),
          issuedByPrincipalId: actor.actorId,
        });
        await repos.audit.record(
          auditEntry(actor, {
            action: 'LABOUR_CARD_ISSUED',
            entityType: 'LABOUR_CARD',
            entityId: newCard.id,
            companyId,
            statusAfter: newCard.status,
          }),
        );
      }

      await repos.audit.record(
        auditEntry(actor, {
          action: 'LABOUR_ENGAGEMENT_STARTED',
          entityType: 'LABOUR_ENGAGEMENT',
          entityId: engagement.id,
          companyId,
          statusAfter: 'ACTIVE',
          metadata: {
            employeeId,
            siteId: site.id,
            source: input.source,
            contractorId: contractor?.id ?? null,
            previousEngagementId: endedEngagement?.id ?? null,
          },
        }),
      );
      return { engagement, endedEngagement, membershipCreated };
    });
  }

  async listEngagements(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    filter: { cursor?: string; limit: number },
  ): Promise<LabourPage<LabourEngagement>> {
    return this.uow.read(async (repos) => {
      const access = await this.resolveActor(repos, actor, companyId);
      this.requireAnyOperation(access, DIRECTORY_OPS);
      const page = await repos.engagements.listForEmployee(companyId, employeeId, filter);
      if (page.items.length === 0) return page;
      // Boundary check against every returned engagement's scope is equivalent
      // to checking the first (most recent ordering is not guaranteed, so use
      // the boundary filter semantics: any record out of scope → deny).
      const boundary = await this.getActorBoundary(repos, actor, companyId, access);
      if (!boundary.unrestricted) {
        const outOfScope = page.items.some(
          (e) => !boundary.siteIds.includes(e.siteId) && !boundary.projectIds.includes(e.projectId),
        );
        if (outOfScope) {
          throw new ForbiddenError('ACCESS_DENIED', 'Insufficient permission for this scope');
        }
      }
      return page;
    });
  }

  async endEngagement(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    engagementId: string,
    input: { note?: string; expectedVersion: number },
  ): Promise<{ engagement: LabourEngagement; cardRevoked: boolean; endedMembershipIds: string[] }> {
    return this.uow.run(async (repos) => {
      const access = await this.resolveActor(repos, actor, companyId);
      this.requireOperation(access, OP_LABOUR_PROJECT_ASSIGN);
      const engagement = await repos.engagements.findById(companyId, engagementId);
      if (engagement?.employeeId !== employeeId) {
        throw new LabourEntityNotFoundError('LabourEngagement');
      }
      await this.assertRecordScope(repos, actor, companyId, engagement, access);
      if (engagement.status !== 'ACTIVE') {
        throw new LabourTransitionError('LabourEngagement', engagement.status, 'ENDED');
      }

      const updated = await repos.engagements.updateIfVersion(
        companyId,
        engagementId,
        input.expectedVersion,
        { status: 'ENDED', endedAt: new Date(), endReason: 'SITE_EXIT' },
      );
      if (updated === null) throw new LabourConflictError();

      const endedMembershipIds = await repos.memberships.endActiveAtSite(
        companyId,
        employeeId,
        engagement.siteId,
        'EXITED',
        input.note ?? 'labour site exit',
      );

      // Site-only exit keeps the worker's identity and card alive while other
      // engagements remain ACTIVE; the card is revoked only when this was the
      // worker's last active engagement (no site entry point left).
      let cardRevoked = false;
      const remaining = await repos.engagements.countActiveForEmployee(companyId, employeeId);
      if (remaining === 0) {
        const card = await repos.cards.findActiveForEmployee(companyId, employeeId);
        if (card !== null) {
          const revoked = await repos.cards.updateIfVersion(companyId, card.id, card.version, {
            status: 'REVOKED',
            revokedAt: new Date(),
            revokeReason: input.note ?? 'last site engagement ended',
          });
          if (revoked === null) throw new LabourConflictError();
          cardRevoked = true;
          await repos.audit.record(
            auditEntry(actor, {
              action: 'LABOUR_CARD_REVOKED',
              entityType: 'LABOUR_CARD',
              entityId: card.id,
              companyId,
              statusBefore: 'ACTIVE',
              statusAfter: 'REVOKED',
            }),
          );
        }
      }

      await repos.audit.record(
        auditEntry(actor, {
          action: 'LABOUR_ENGAGEMENT_ENDED',
          entityType: 'LABOUR_ENGAGEMENT',
          entityId: engagementId,
          companyId,
          statusBefore: 'ACTIVE',
          statusAfter: 'ENDED',
          changedFields: { endReason: { before: null, after: 'SITE_EXIT' } },
          metadata: { cardRevoked, endedMembershipIds },
        }),
      );
      return { engagement: updated, cardRevoked, endedMembershipIds };
    });
  }

  /** Site-access compliance markers on the engagement: medical fitness,
   *  safety induction, PPE issuance. Reviewer-set; null clears a marker back
   *  to pending. Only the provided fields change — all are optional. */
  async patchEngagementCompliance(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    engagementId: string,
    input: {
      fitnessStatus?: string | null;
      fitnessUntil?: string | null;
      safetyInductionAt?: string | null;
      ppeIssuedAt?: string | null;
      expectedVersion: number;
    },
  ): Promise<LabourEngagement> {
    return this.uow.run(async (repos) => {
      const access = await this.resolveActor(repos, actor, companyId);
      this.requireOperation(access, OP_LABOUR_RECORD_CREATE);
      const engagement = await repos.engagements.findById(companyId, engagementId);
      if (engagement?.employeeId !== employeeId) {
        throw new LabourEntityNotFoundError('LabourEngagement');
      }
      await this.assertRecordScope(repos, actor, companyId, engagement, access);

      const dateOnly = (v: string | null | undefined, field: string): Date | null | undefined => {
        if (v === undefined) return undefined;
        if (v === null) return null;
        if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) {
          throw new LabourValidationError(field, 'must be yyyy-mm-dd or null');
        }
        const d = new Date(v + 'T00:00:00.000Z');
        if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) {
          throw new LabourValidationError(field, 'must be a real calendar date');
        }
        return d;
      };

      const data: Record<string, unknown> = {};
      if (input.fitnessStatus !== undefined) {
        if (input.fitnessStatus !== null && !['FIT', 'UNFIT'].includes(input.fitnessStatus)) {
          throw new LabourValidationError('fitnessStatus', 'must be FIT, UNFIT or null');
        }
        data.fitnessStatus = input.fitnessStatus;
        // UNFIT clears the validity window; FIT keeps/requires fitnessUntil.
        if (input.fitnessStatus === 'UNFIT') data.fitnessUntil = null;
      }
      const fitnessUntil = dateOnly(input.fitnessUntil, 'fitnessUntil');
      if (fitnessUntil !== undefined) data.fitnessUntil = fitnessUntil;
      if (
        (data.fitnessStatus ?? engagement.fitnessStatus) === 'FIT' &&
        (data.fitnessUntil !== undefined ? data.fitnessUntil : engagement.fitnessUntil) === null
      ) {
        throw new LabourValidationError('fitnessUntil', 'required when fitnessStatus is FIT');
      }
      const induction = dateOnly(input.safetyInductionAt, 'safetyInductionAt');
      if (induction !== undefined) data.safetyInductionAt = induction;
      const ppe = dateOnly(input.ppeIssuedAt, 'ppeIssuedAt');
      if (ppe !== undefined) data.ppeIssuedAt = ppe;
      if (Object.keys(data).length === 0) {
        throw new LabourValidationError('body', 'at least one compliance field is required');
      }

      const updated = await repos.engagements.updateIfVersion(
        companyId,
        engagementId,
        input.expectedVersion,
        data,
      );
      if (updated === null) throw new LabourConflictError();
      await repos.audit.record(
        auditEntry(actor, {
          action: 'LABOUR_ENGAGEMENT_COMPLIANCE',
          entityType: 'LABOUR_ENGAGEMENT',
          entityId: engagementId,
          companyId,
          changedFields: Object.fromEntries(
            Object.keys(data).map((k) => [
              k,
              { before: (engagement as unknown as Record<string, unknown>)[k] ?? null, after: data[k] },
            ]),
          ),
        }),
      );
      return updated;
    });
  }

  async uploadLabourPhoto(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    file: { body: Buffer; fileName: string; declaredContentType?: string; title?: string },
  ): Promise<{
    employeeId: string;
    employeeDocumentId: string;
    documentId: string;
    fileName: string;
    contentType: string | null;
    sizeBytes: number;
  }> {
    const ALLOWED_PHOTO_MIMES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);
    const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
    if (file.body.length === 0) {
      throw new LabourValidationError('file', 'photo file must not be empty');
    }
    if (file.body.length > MAX_PHOTO_BYTES) {
      throw new LabourValidationError('file', 'photo must be 5 MB or smaller');
    }
    const mime = file.declaredContentType?.toLowerCase().trim() ?? '';
    if (!ALLOWED_PHOTO_MIMES.has(mime)) {
      throw new LabourValidationError('file', 'only JPEG, PNG, and WebP images are allowed');
    }
    if (!this.uploadPhotoDocument) {
      throw new LabourValidationError('photo', 'photo upload service is not configured');
    }

    const { siteId } = await this.uow.read(async (repos) => {
      const access = await this.resolveActor(repos, actor, companyId);
      await this.requirePhotoOrSiteEngineer(repos, actor, companyId, access, [
        OP_LABOUR_RECORD_CREATE,
        OP_EMPLOYEE_PROFILE_UPDATE,
      ]);
      const employee = await repos.employees.findById(companyId, employeeId);
      if (employee === null) throw new LabourEntityNotFoundError('Employee');
      const current = await repos.engagements.findCurrentForEmployee(companyId, employeeId);
      if (current === null) throw new LabourEntityNotFoundError('LabourEngagement');
      await this.assertRecordScope(repos, actor, companyId, current, access);
      return { siteId: current.siteId };
    });

    const uploaded = await this.uploadPhotoDocument(actor, companyId, {
      body: file.body,
      fileName: file.fileName,
      ...(file.declaredContentType !== undefined
        ? { declaredContentType: file.declaredContentType }
        : {}),
      siteId,
    });

    const title = file.title?.trim() && file.title.trim().length > 0 ? file.title.trim() : 'Worker Photo';
    const linked = await this.uow.run(async (repos) => {
      if (!repos.employees.attachPhotoDocument) {
        throw new LabourValidationError('photo', 'photo attachment repository is not configured');
      }
      const doc = await repos.employees.attachPhotoDocument(
        companyId,
        employeeId,
        uploaded.id,
        title,
      );
      await repos.audit.record(
        auditEntry(actor, {
          action: 'LABOUR_PHOTO_UPDATED',
          entityType: 'EMPLOYEE_DOCUMENT',
          entityId: doc.id,
          companyId,
          metadata: { employeeId, documentId: uploaded.id },
        }),
      );
      return doc;
    });

    return {
      employeeId,
      employeeDocumentId: linked.id,
      documentId: uploaded.id,
      fileName: uploaded.originalFileName,
      contentType: uploaded.contentType,
      sizeBytes: uploaded.sizeBytes,
    };
  }

  async getLabourPhoto(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
  ): Promise<{ contentType: string; fileName: string; stream: Readable }> {
    const photoDocumentId = await this.uow.read(async (repos) => {
      const access = await this.resolveActor(repos, actor, companyId);
      await this.requirePhotoOrSiteEngineer(repos, actor, companyId, access, [
        ...DIRECTORY_OPS,
        OP_LABOUR_CARD_ISSUE,
      ]);
      const employee = await repos.employees.findById(companyId, employeeId);
      if (employee === null) throw new LabourEntityNotFoundError('Employee');
      const current = await repos.engagements.findCurrentForEmployee(companyId, employeeId);
      if (current === null) throw new LabourEntityNotFoundError('LabourEngagement');
      await this.assertRecordScope(repos, actor, companyId, current, access);
      return repos.employees.findPhotoDocumentId(companyId, employeeId);
    });
    if (photoDocumentId === null || !this.loadPhotoStream) {
      throw new LabourEntityNotFoundError('LabourPhoto');
    }
    const loaded = await this.loadPhotoStream(companyId, photoDocumentId);
    if (loaded === null) {
      throw new LabourEntityNotFoundError('LabourPhoto');
    }
    return loaded;
  }

  async sendLabourOnboardingReminder(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    input: { note?: string },
  ): Promise<{
    sent: boolean;
    recipientCount: number;
    onboardingPendingCount: number;
    onboardingMissing: OnboardingMissingItem[];
  }> {
    return this.uow.run(async (repos) => {
      const access = await this.resolveActor(repos, actor, companyId);
      await this.requireReminderPermission(repos, actor, companyId, access, [
        ...DIRECTORY_OPS,
        OP_LABOUR_RECORD_CREATE,
      ]);
      const employee = await repos.employees.findById(companyId, employeeId);
      if (employee === null) throw new LabourEntityNotFoundError('Employee');
      const current = await repos.engagements.findCurrentForEmployee(companyId, employeeId);
      if (current === null) throw new LabourEntityNotFoundError('LabourEngagement');
      await this.assertRecordScope(repos, actor, companyId, current, access);

      const [photoDocId, docTypesMap, site] = await Promise.all([
        repos.employees.findPhotoDocumentId(companyId, employeeId),
        repos.employees.findDocumentTypesByEmployeeIds !== undefined
          ? repos.employees.findDocumentTypesByEmployeeIds(companyId, [employeeId])
          : Promise.resolve(new Map<string, Set<string>>()),
        repos.sites.findById(companyId, current.siteId),
      ]);
      const docTypes = new Set<string>(docTypesMap.get(employeeId) ?? []);
      if (photoDocId !== null) docTypes.add('PHOTO');
      const onboarding = evaluateLabourOnboarding({
        contactPhone: employee.contactPhone,
        emergencyContactName: employee.emergencyContactName,
        emergencyContactPhone: employee.emergencyContactPhone,
        fitnessStatus: current.fitnessStatus,
        documentTypes: docTypes,
      });
      if (onboarding.onboardingPendingCount === 0) {
        return {
          sent: false,
          recipientCount: 0,
          onboardingPendingCount: 0,
          onboardingMissing: [],
        };
      }
      let recipientPrincipalIds =
        repos.access.findSiteEngineerPrincipalIds !== undefined
          ? await repos.access.findSiteEngineerPrincipalIds(companyId, [current.siteId], new Date())
          : [];
      if (
        recipientPrincipalIds.length === 0 &&
        current.createdByPrincipalId !== null &&
        current.createdByPrincipalId !== actor.actorId
      ) {
        recipientPrincipalIds = [current.createdByPrincipalId];
      }
      if (recipientPrincipalIds.length > 0 && repos.outbox !== undefined) {
        await repos.outbox.record({
          companyId,
          eventType: 'LABOUR_ONBOARDING_REMINDER',
          aggregateType: 'EMPLOYEE',
          aggregateId: employeeId,
          eventKey: randomUUID(),
          recipientPrincipalIds,
          summary: {
            workerName: employee.displayName,
            employeeCode: employee.employeeCode,
            siteName: site?.name ?? 'site',
            missingCount: String(onboarding.onboardingPendingCount),
            missingLabels: onboarding.onboardingMissing.map((m) => m.label).join(', '),
            ...(input.note?.trim() ? { note: input.note.trim() } : {}),
          },
        });
      }
      await repos.audit.record(
        auditEntry(actor, {
          action: 'LABOUR_ONBOARDING_REMINDER_SENT',
          entityType: 'EMPLOYEE',
          entityId: employeeId,
          companyId,
          metadata: {
            siteId: current.siteId,
            recipientCount: recipientPrincipalIds.length,
            missingCount: onboarding.onboardingPendingCount,
          },
        }),
      );
      return {
        sent: recipientPrincipalIds.length > 0,
        recipientCount: recipientPrincipalIds.length,
        ...onboarding,
      };
    });
  }

  async getSignedLabourPhoto(
    params: SignedPhotoParams,
  ): Promise<{ contentType: string; fileName: string; stream: Readable }> {
    if (this.verifyPhotoUrl === undefined || !this.verifyPhotoUrl(params)) {
      throw new UnauthorizedError('INVALID_PHOTO_SIGNATURE', 'Signed photo URL is invalid or expired');
    }
    if (!this.loadPhotoStream) {
      throw new LabourEntityNotFoundError('LabourPhoto');
    }
    const loaded = await this.loadPhotoStream(params.companyId, params.documentId);
    if (loaded === null) {
      throw new LabourEntityNotFoundError('LabourPhoto');
    }
    return loaded;
  }

  private validateUploadedDoc(
    file: { body: Buffer; declaredContentType?: string; documentType: string },
    allowedTypes: readonly string[],
  ): void {
    if (!allowedTypes.includes(file.documentType)) {
      throw new LabourValidationError(
        'documentType',
        `must be one of: ${allowedTypes.join(', ')}`,
      );
    }
    if (file.body.length === 0) {
      throw new LabourValidationError('file', 'document file must not be empty');
    }
    if (file.body.length > MAX_DOC_BYTES) {
      throw new LabourValidationError('file', 'document must be 10 MB or smaller');
    }
    const mime = file.declaredContentType?.toLowerCase().trim() ?? '';
    if (!ALLOWED_DOC_MIMES.has(mime)) {
      throw new LabourValidationError('file', 'only JPEG, PNG, and PDF files are allowed');
    }
    if (!this.uploadPhotoDocument) {
      throw new LabourValidationError('document', 'document upload service is not configured');
    }
  }

  private buildDocDownloadUrl(
    path: string,
    companyId: string,
    targetId: string,
    documentId: string,
  ): string {
    if (this.signDocumentUrl !== undefined) {
      return this.signDocumentUrl(path, { companyId, targetId, documentId });
    }
    return path;
  }

  private partitionDocumentsByLatest<
    T extends { id: string; documentId: string; documentType: string; createdAt: Date },
  >(rows: readonly T[], buildPath: (row: T) => string, companyId: string, targetId: string) {
    const sorted = [...rows].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    const seenTypes = new Set<string>();
    const items: (T & { isLatest: true; downloadUrl: string })[] = [];
    const history: (T & { isLatest: false; downloadUrl: string })[] = [];
    for (const r of sorted) {
      const downloadUrl = this.buildDocDownloadUrl(buildPath(r), companyId, targetId, r.documentId);
      if (!seenTypes.has(r.documentType)) {
        seenTypes.add(r.documentType);
        items.push({ ...r, isLatest: true, downloadUrl });
      } else {
        history.push({ ...r, isLatest: false, downloadUrl });
      }
    }
    return { items, history };
  }

  async uploadLabourDocument(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    file: {
      body: Buffer;
      fileName: string;
      declaredContentType?: string;
      documentType: string;
      title?: string;
      documentNumber?: string;
      expiryDate?: string;
    },
  ) {
    this.validateUploadedDoc(file, LABOUR_DOCUMENT_TYPES);
    const expiryDate =
      file.expiryDate !== undefined && file.expiryDate.trim().length > 0
        ? parseDateOnly('expiryDate', file.expiryDate.trim())
        : undefined;

    const { siteId } = await this.uow.read(async (repos) => {
      const access = await this.resolveActor(repos, actor, companyId);
      await this.requirePhotoOrSiteEngineer(repos, actor, companyId, access, [
        OP_LABOUR_RECORD_CREATE,
        OP_EMPLOYEE_PROFILE_UPDATE,
      ]);
      const employee = await repos.employees.findById(companyId, employeeId);
      if (employee === null) throw new LabourEntityNotFoundError('Employee');
      const current = await repos.engagements.findCurrentForEmployee(companyId, employeeId);
      if (current === null) throw new LabourEntityNotFoundError('LabourEngagement');
      await this.assertRecordScope(repos, actor, companyId, current, access);
      return { siteId: current.siteId };
    });

    const uploaded = await this.uploadPhotoDocument!(actor, companyId, {
      body: file.body,
      fileName: file.fileName,
      ...(file.declaredContentType !== undefined
        ? { declaredContentType: file.declaredContentType }
        : {}),
      siteId,
    });

    const title =
      file.title?.trim() && file.title.trim().length > 0
        ? file.title.trim()
        : file.documentType;
    const documentNumber =
      file.documentNumber?.trim() && file.documentNumber.trim().length > 0
        ? file.documentNumber.trim()
        : undefined;

    const linked = await this.uow.run(async (repos) => {
      if (!repos.employees.attachDocument) {
        throw new LabourValidationError('document', 'employee document repository is not configured');
      }
      const doc = await repos.employees.attachDocument(companyId, employeeId, {
        documentId: uploaded.id,
        documentType: file.documentType,
        title,
        ...(documentNumber !== undefined ? { documentNumber } : {}),
        ...(expiryDate !== undefined ? { expiryDate } : {}),
      });
      await repos.audit.record(
        auditEntry(actor, {
          action: 'LABOUR_DOCUMENT_UPLOADED',
          entityType: 'EMPLOYEE_DOCUMENT',
          entityId: doc.id,
          companyId,
          metadata: { employeeId, documentId: uploaded.id, documentType: file.documentType },
        }),
      );
      return doc;
    });

    return {
      ...linked,
      employeeId,
      fileName: uploaded.originalFileName,
      contentType: uploaded.contentType,
      sizeBytes: uploaded.sizeBytes,
      downloadUrl: this.buildDocDownloadUrl(
        `/api/v1/labours/${employeeId}/documents/${linked.id}`,
        companyId,
        employeeId,
        uploaded.id,
      ),
    };
  }

  async listLabourDocuments(actor: ActorContext, companyId: string, employeeId: string) {
    return this.uow.read(async (repos) => {
      const access = await this.resolveActor(repos, actor, companyId);
      await this.requirePhotoOrSiteEngineer(repos, actor, companyId, access, [
        ...DIRECTORY_OPS,
        OP_LABOUR_CARD_ISSUE,
      ]);
      const employee = await repos.employees.findById(companyId, employeeId);
      if (employee === null) throw new LabourEntityNotFoundError('Employee');
      const current = await repos.engagements.findCurrentForEmployee(companyId, employeeId);
      if (current === null) throw new LabourEntityNotFoundError('LabourEngagement');
      await this.assertRecordScope(repos, actor, companyId, current, access);
      const rows = repos.employees.listDocuments
        ? await repos.employees.listDocuments(companyId, employeeId)
        : [];
      return this.partitionDocumentsByLatest(
        rows,
        (r) => `/api/v1/labours/${employeeId}/documents/${r.id}`,
        companyId,
        employeeId,
      );
    });
  }

  async getLabourDocumentStream(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    docRowId: string,
  ): Promise<{ contentType: string; fileName: string; stream: Readable }> {
    const row = await this.uow.read(async (repos) => {
      const access = await this.resolveActor(repos, actor, companyId);
      await this.requirePhotoOrSiteEngineer(repos, actor, companyId, access, [
        ...DIRECTORY_OPS,
        OP_LABOUR_CARD_ISSUE,
      ]);
      const current = await repos.engagements.findCurrentForEmployee(companyId, employeeId);
      if (current === null) throw new LabourEntityNotFoundError('LabourEngagement');
      await this.assertRecordScope(repos, actor, companyId, current, access);
      return repos.employees.findDocumentById
        ? repos.employees.findDocumentById(companyId, employeeId, docRowId)
        : null;
    });
    if (row === null || !this.loadPhotoStream) {
      throw new LabourEntityNotFoundError('EmployeeDocument');
    }
    const loaded = await this.loadPhotoStream(companyId, row.documentId);
    if (loaded === null) throw new LabourEntityNotFoundError('EmployeeDocument');
    return loaded;
  }

  async uploadContractorDocument(
    actor: ActorContext,
    companyId: string,
    contractorId: string,
    file: {
      body: Buffer;
      fileName: string;
      declaredContentType?: string;
      documentType: string;
      title?: string;
      documentNumber?: string;
      expiryDate?: string;
    },
  ) {
    this.validateUploadedDoc(file, CONTRACTOR_DOCUMENT_TYPES);
    const expiryDate =
      file.expiryDate !== undefined && file.expiryDate.trim().length > 0
        ? parseDateOnly('expiryDate', file.expiryDate.trim())
        : undefined;

    const { siteId } = await this.uow.read(async (repos) => {
      const access = await this.resolveActor(repos, actor, companyId);
      await this.requirePhotoOrSiteEngineer(repos, actor, companyId, access, [
        OP_LABOUR_CONTRACTOR_MANAGE,
        OP_LABOUR_CONTRACTOR_LINK,
        OP_LABOUR_RECORD_CREATE,
      ]);
      const contractor = await repos.contractors.findById(companyId, contractorId);
      if (contractor === null) throw new LabourEntityNotFoundError('Contractor');
      await this.assertContractorInBoundary(repos, actor, companyId, contractor, access);
      const siteIds = Array.isArray(contractor.siteIds) ? contractor.siteIds : [];
      return { siteId: siteIds[0] };
    });

    const uploaded = await this.uploadPhotoDocument!(actor, companyId, {
      body: file.body,
      fileName: file.fileName,
      ...(file.declaredContentType !== undefined
        ? { declaredContentType: file.declaredContentType }
        : {}),
      ...(siteId !== undefined ? { siteId } : {}),
    });

    const title =
      file.title?.trim() && file.title.trim().length > 0
        ? file.title.trim()
        : file.documentType;
    const documentNumber =
      file.documentNumber?.trim() && file.documentNumber.trim().length > 0
        ? file.documentNumber.trim()
        : undefined;

    const linked = await this.uow.run(async (repos) => {
      if (!repos.contractors.attachDocument) {
        throw new LabourValidationError(
          'document',
          'contractor document repository is not configured',
        );
      }
      const doc = await repos.contractors.attachDocument(companyId, contractorId, {
        documentId: uploaded.id,
        documentType: file.documentType,
        title,
        ...(documentNumber !== undefined ? { documentNumber } : {}),
        ...(expiryDate !== undefined ? { expiryDate } : {}),
      });
      await repos.audit.record(
        auditEntry(actor, {
          action: 'CONTRACTOR_DOCUMENT_UPLOADED',
          entityType: 'CONTRACTOR_DOCUMENT',
          entityId: doc.id,
          companyId,
          metadata: { contractorId, documentId: uploaded.id, documentType: file.documentType },
        }),
      );
      return doc;
    });

    return {
      ...linked,
      contractorId,
      fileName: uploaded.originalFileName,
      contentType: uploaded.contentType,
      sizeBytes: uploaded.sizeBytes,
      downloadUrl: this.buildDocDownloadUrl(
        `/api/v1/labour-contractors/${contractorId}/documents/${linked.id}`,
        companyId,
        contractorId,
        uploaded.id,
      ),
    };
  }

  async listContractorDocuments(actor: ActorContext, companyId: string, contractorId: string) {
    return this.uow.read(async (repos) => {
      const access = await this.resolveActor(repos, actor, companyId);
      await this.requirePhotoOrSiteEngineer(repos, actor, companyId, access, [
        ...DIRECTORY_OPS,
        OP_LABOUR_CONTRACTOR_MANAGE,
      ]);
      const contractor = await repos.contractors.findById(companyId, contractorId);
      if (contractor === null) throw new LabourEntityNotFoundError('Contractor');
      await this.assertContractorInBoundary(repos, actor, companyId, contractor, access);
      const rows = repos.contractors.listDocuments
        ? await repos.contractors.listDocuments(companyId, contractorId)
        : [];
      return this.partitionDocumentsByLatest(
        rows,
        (r) => `/api/v1/labour-contractors/${contractorId}/documents/${r.id}`,
        companyId,
        contractorId,
      );
    });
  }

  async verifyContractorDocument(
    actor: ActorContext,
    companyId: string,
    contractorId: string,
    docRowId: string,
    input: {
      status: 'VERIFIED' | 'REJECTED';
      rejectionReason?: string;
      expectedVersion?: number;
    },
  ) {
    return this.uow.run(async (repos) => {
      const access = await this.resolveActor(repos, actor, companyId);
      this.requireOperation(access, OP_LABOUR_CONTRACTOR_MANAGE);
      const contractor = await repos.contractors.findById(companyId, contractorId);
      if (contractor === null) throw new LabourEntityNotFoundError('Contractor');
      await this.assertContractorInBoundary(repos, actor, companyId, contractor, access);
      if (!repos.contractors.findDocumentById || !repos.contractors.verifyDocument) {
        throw new LabourValidationError('document', 'verification not supported');
      }
      const existing = await repos.contractors.findDocumentById(companyId, contractorId, docRowId);
      if (existing === null) throw new LabourEntityNotFoundError('ContractorDocument');
      const trimmedReason = input.rejectionReason?.trim();
      if (input.status === 'REJECTED' && !trimmedReason) {
        throw new LabourValidationError('rejectionReason', 'is required when rejecting a document');
      }
      const updated = await repos.contractors.verifyDocument(
        companyId,
        contractorId,
        docRowId,
        input.expectedVersion,
        {
          verificationStatus: input.status,
          verifiedByPrincipalId: actor.actorId,
          verifiedAt: new Date(),
          rejectionReason: input.status === 'REJECTED' ? trimmedReason ?? null : null,
        },
      );
      if (updated === null) throw new LabourConflictError();
      await repos.audit.record(
        auditEntry(actor, {
          companyId,
          action:
            input.status === 'VERIFIED'
              ? 'CONTRACTOR_DOCUMENT_VERIFIED'
              : 'CONTRACTOR_DOCUMENT_REJECTED',
          entityType: 'CONTRACTOR_DOCUMENT',
          entityId: updated.id,
          ...(existing.verificationStatus !== undefined
            ? { statusBefore: existing.verificationStatus }
            : {}),
          statusAfter: input.status,
          metadata: {
            contractorId,
            documentType: updated.documentType,
            ...(input.status === 'REJECTED' && trimmedReason
              ? { rejectionReason: trimmedReason }
              : {}),
          },
        }),
      );
      return updated;
    });
  }

  async getContractorDocumentStream(
    actor: ActorContext,
    companyId: string,
    contractorId: string,
    docRowId: string,
  ): Promise<{ contentType: string; fileName: string; stream: Readable }> {
    const row = await this.uow.read(async (repos) => {
      const access = await this.resolveActor(repos, actor, companyId);
      await this.requirePhotoOrSiteEngineer(repos, actor, companyId, access, [
        ...DIRECTORY_OPS,
        OP_LABOUR_CONTRACTOR_MANAGE,
      ]);
      const contractor = await repos.contractors.findById(companyId, contractorId);
      if (contractor === null) throw new LabourEntityNotFoundError('Contractor');
      await this.assertContractorInBoundary(repos, actor, companyId, contractor, access);
      return repos.contractors.findDocumentById
        ? repos.contractors.findDocumentById(companyId, contractorId, docRowId)
        : null;
    });
    if (row === null || !this.loadPhotoStream) {
      throw new LabourEntityNotFoundError('ContractorDocument');
    }
    const loaded = await this.loadPhotoStream(companyId, row.documentId);
    if (loaded === null) throw new LabourEntityNotFoundError('ContractorDocument');
    return loaded;
  }

  // -------------------------------------------------------------------- cards

  async issueCard(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    input: { reason?: string },
  ): Promise<{
    card: {
      id: string;
      cardSerialNo: string;
      qrValue: string;
      photoDocumentId: string | null;
      photoUrl: string | null;
    };
    replacedCardId: string | null;
  }> {
    return this.uow.run(async (repos) => {
      const access = await this.resolveActor(repos, actor, companyId);
      this.requireOperation(access, OP_LABOUR_CARD_ISSUE);
      const employee = await repos.employees.findById(companyId, employeeId);
      if (employee === null) throw new LabourEntityNotFoundError('Employee');
      if (employee.status !== 'ACTIVE') {
        throw new LabourValidationError('employeeId', 'cannot issue a card to an inactive worker');
      }
      const currentEngagement = await repos.engagements.findCurrentForEmployee(
        companyId,
        employeeId,
      );
      if (currentEngagement === null) throw new LabourEntityNotFoundError('LabourEngagement');
      if (currentEngagement.status !== 'ACTIVE') {
        throw new LabourValidationError(
          'engagement',
          'cannot issue a card when the worker has no active engagement',
        );
      }
      await this.assertRecordScope(repos, actor, companyId, currentEngagement, access);

      const current = await repos.cards.findActiveForEmployee(companyId, employeeId);
      // Labour ID stability: reissue keeps the same serial (it is the printed
      // worker-facing id) and rotates only the opaque QR value. The old card
      // is marked REPLACED first — a partial unique index allows only one
      // ACTIVE card per employee.
      const serial =
        current?.cardSerialNo ??
        (repos.sequences
          ? await repos.sequences.resolveCode(companyId, 'LABOUR')
          : formatLabourId(await repos.cardCounter.allocate(companyId)));
      let replacedCardId: string | null = null;
      if (current !== null) {
        const replaced = await repos.cards.updateIfVersion(companyId, current.id, current.version, {
          status: 'REPLACED',
          revokedAt: new Date(),
          revokeReason: input.reason ?? 'card reissued',
        });
        if (replaced === null) throw new LabourConflictError();
        replacedCardId = current.id;
      }
      const card = await repos.cards.create({
        companyId,
        employeeId,
        cardSerialNo: serial,
        qrValue: newQrValue(),
        issuedByPrincipalId: actor.actorId,
      });
      if (current !== null) {
        // Backfill the forward link old card → replacement card.
        const linked = await repos.cards.updateIfVersion(
          companyId,
          current.id,
          current.version + 1,
          { replacedByCardId: card.id },
        );
        if (linked === null) throw new LabourConflictError();
        await repos.audit.record(
          auditEntry(actor, {
            action: 'LABOUR_CARD_REPLACED',
            entityType: 'LABOUR_CARD',
            entityId: current.id,
            companyId,
            statusBefore: 'ACTIVE',
            statusAfter: 'REPLACED',
            metadata: { replacedByCardId: card.id },
          }),
        );
      }
      await repos.audit.record(
        auditEntry(actor, {
          action: 'LABOUR_CARD_ISSUED',
          entityType: 'LABOUR_CARD',
          entityId: card.id,
          companyId,
          statusAfter: 'ACTIVE',
        }),
      );
      const photoDocumentId = await repos.employees.findPhotoDocumentId(companyId, employeeId);
      // qrValue is returned once at issuance so the operator can reprint the
      // card; it is an opaque lookup identifier, never a credential.
      return {
        card: {
          id: card.id,
          cardSerialNo: card.cardSerialNo,
          qrValue: card.qrValue,
          ...this.buildPhotoFields(companyId, employeeId, photoDocumentId),
        },
        replacedCardId,
      };
    });
  }

  async revokeCard(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    input: { reason: string; expectedVersion: number },
  ) {
    return this.uow.run(async (repos) => {
      const access = await this.resolveActor(repos, actor, companyId);
      this.requireOperation(access, OP_LABOUR_CARD_ISSUE);
      const card = await repos.cards.findActiveForEmployee(companyId, employeeId);
      if (card === null) throw new LabourEntityNotFoundError('LabourCard');
      const currentEngagement = await repos.engagements.findCurrentForEmployee(
        companyId,
        employeeId,
      );
      if (currentEngagement === null) throw new LabourEntityNotFoundError('LabourEngagement');
      await this.assertRecordScope(repos, actor, companyId, currentEngagement, access);
      const updated = await repos.cards.updateIfVersion(companyId, card.id, input.expectedVersion, {
        status: 'REVOKED',
        revokedAt: new Date(),
        revokeReason: input.reason,
      });
      if (updated === null) throw new LabourConflictError();
      await repos.audit.record(
        auditEntry(actor, {
          action: 'LABOUR_CARD_REVOKED',
          entityType: 'LABOUR_CARD',
          entityId: card.id,
          companyId,
          statusBefore: 'ACTIVE',
          statusAfter: 'REVOKED',
        }),
      );
      return {
        id: updated.id,
        cardSerialNo: updated.cardSerialNo,
        status: updated.status,
        version: updated.version,
      };
    });
  }

  async getCardState(actor: ActorContext, companyId: string, employeeId: string) {
    return this.uow.read(async (repos) => {
      const access = await this.resolveActor(repos, actor, companyId);
      this.requireAnyOperation(access, [...DIRECTORY_OPS, OP_LABOUR_CARD_ISSUE]);
      const card = await repos.cards.findActiveForEmployee(companyId, employeeId);
      if (card === null) throw new LabourEntityNotFoundError('LabourCard');
      const currentEngagement = await repos.engagements.findCurrentForEmployee(
        companyId,
        employeeId,
      );
      if (currentEngagement === null) throw new LabourEntityNotFoundError('LabourEngagement');
      await this.assertRecordScope(repos, actor, companyId, currentEngagement, access);
      const photoDocumentId = await repos.employees.findPhotoDocumentId(companyId, employeeId);
      return {
        id: card.id,
        cardSerialNo: card.cardSerialNo,
        status: card.status,
        issuedAt: card.issuedAt,
        version: card.version,
        ...this.buildPhotoFields(companyId, employeeId, photoDocumentId),
      };
    });
  }

  /** Loads everything the card PDF needs. `includeContact`/`includeAddress`/
   * `includeBloodGroup` are honoured only for LABOUR_SENSITIVE_VIEW holders —
   * a lost card must not leak restricted fields by default. */
  async getCardPdfData(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    opts: { includeContact?: boolean; includeAddress?: boolean; includeBloodGroup?: boolean },
  ) {
    // Phase 1 — pure read: authorization, card/engagement resolution and the
    // photo document REFERENCE only. No interactive transaction is opened and
    // no storage/network I/O happens here.
    const data = await this.uow.read(async (repos) => {
      const access = await this.resolveActor(repos, actor, companyId);
      this.requireAnyOperation(access, [...DIRECTORY_OPS, OP_LABOUR_CARD_ISSUE]);
      const employee = await repos.employees.findById(companyId, employeeId);
      if (employee === null) throw new LabourEntityNotFoundError('Employee');
      const card = await repos.cards.findActiveForEmployee(companyId, employeeId);
      if (card === null) throw new LabourEntityNotFoundError('LabourCard');
      const engagement = await repos.engagements.findCurrentForEmployee(companyId, employeeId);
      if (engagement === null) throw new LabourEntityNotFoundError('LabourEngagement');
      await this.assertRecordScope(repos, actor, companyId, engagement, access);

      const site = await repos.sites.findById(companyId, engagement.siteId);
      const contractor =
        engagement.contractorId !== null
          ? await repos.contractors.findById(companyId, engagement.contractorId)
          : null;
      const company = await repos.companies.findById(companyId);
      const photoDocumentId = await repos.employees.findPhotoDocumentId(companyId, employeeId);

      const mayPrintRestricted = access.isOwner || access.ops.has(OP_LABOUR_SENSITIVE_VIEW);
      let contactPhone: string | null = null;
      let address: string | null = null;
      let bloodGroup: string | null = null;
      if (mayPrintRestricted && opts.includeContact === true) {
        contactPhone = employee.contactPhone;
      }
      if (mayPrintRestricted && (opts.includeAddress === true || opts.includeBloodGroup === true)) {
        const profile = await repos.profiles.findForEmployee(companyId, employeeId);
        if (opts.includeAddress === true) {
          address = profile?.currentAddress ?? null;
        }
        if (opts.includeBloodGroup === true) {
          bloodGroup = profile?.bloodGroup ?? null;
        }
      }

      return {
        card,
        engagement,
        employee,
        site,
        contractor,
        company,
        photoDocumentId,
        logoDocumentId: company?.logoDocumentId ?? null,
        contactPhone,
        address,
        bloodGroup,
      };
    });

    // Phase 2 — storage I/O strictly outside any database transaction. Only
    // the authorized document references leave the read phase; the loader
    // (DocumentService.getRawStream) applies its own tenant validation.
    const load = this.loadPhoto;
    const [photo, companyLogo] = await Promise.all([
      data.photoDocumentId !== null && load !== undefined
        ? load(companyId, data.photoDocumentId).catch(() => null)
        : Promise.resolve(null),
      data.logoDocumentId !== null && load !== undefined
        ? load(companyId, data.logoDocumentId).catch(() => null)
        : Promise.resolve(null),
    ]);

    // Phase 3 — re-check company/scope authorization immediately before
    // returning document content, then persist the read audit in its own
    // short transaction. Fail-closed semantics: if the card was revoked or
    // replaced (or the scope grant changed) between the read and this point,
    // or the audit write itself fails, the render fails and nothing is
    // returned — matching the pre-change behaviour where an audit failure
    // rolled the response back. Photo-load failure alone degrades to a
    // photo-less card (unchanged), never to an error.
    await this.uow.run(async (repos) => {
      const access = await this.resolveActor(repos, actor, companyId);
      this.requireAnyOperation(access, [...DIRECTORY_OPS, OP_LABOUR_CARD_ISSUE]);
      const card = await repos.cards.findActiveForEmployee(companyId, employeeId);
      if (card?.id !== data.card.id) {
        throw new LabourEntityNotFoundError('LabourCard');
      }
      const engagement = await repos.engagements.findCurrentForEmployee(companyId, employeeId);
      if (engagement === null) throw new LabourEntityNotFoundError('LabourEngagement');
      await this.assertRecordScope(repos, actor, companyId, engagement, access);
      await repos.audit.record(
        auditEntry(actor, {
          action: 'LABOUR_CARD_PDF_RENDERED',
          entityType: 'LABOUR_CARD',
          entityId: data.card.id,
          companyId,
          metadata: {
            includeContact: data.contactPhone !== null,
            includeAddress: data.address !== null,
            includeBloodGroup: data.bloodGroup !== null,
          },
        }),
      );
    });

    return {
      companyName: data.company?.name ?? '',
      companyLogo: companyLogo ?? null,
      labourId: data.card.cardSerialNo,
      displayName: data.employee.displayName,
      skillCategory: data.engagement.skillCategory,
      skillLevel: data.engagement.skillLevel,
      tradeCategory: data.engagement.tradeCategory,
      jobRole: data.engagement.jobRole,
      siteName: data.site?.name ?? '',
      siteCode: data.site?.code ?? '',
      contractorName: data.contractor?.name ?? null,
      issuedAt: data.card.issuedAt,
      joiningDate: data.engagement.joiningDate,
      qrValue: data.card.qrValue,
      contactPhone: data.contactPhone,
      address: data.address,
      bloodGroup: data.bloodGroup,
      photo: photo ?? null,
    };
  }

  // --------------------------------------------------------------------- scan

  async scanQr(
    actor: ActorContext,
    companyId: string,
    input: { qrValue: string },
  ): Promise<{
    labourId: string;
    employeeId: string;
    displayName: string;
    employeeStatus: string;
    engagementStatus: string;
    skillCategory: string;
    skillLevel: string | null;
    tradeCategory: string | null;
    jobRole: string | null;
    fitnessStatus: string | null;
    fitnessUntil: Date | null;
    safetyInductionAt: Date | null;
    ppeIssuedAt: Date | null;
    site: { id: string; code: string; name: string } | null;
    projectId: string | null;
    contractor: { id: string; name: string; type: string } | null;
    photoDocumentId: string | null;
    photoUrl: string | null;
    allowedActions: string[];
  }> {
    const rawQr = input.qrValue.trim();
    const qrValue = rawQr.startsWith('LABOUR:') ? rawQr.slice('LABOUR:'.length).trim() : rawQr;
    if (qrValue.length === 0) {
      throw new LabourValidationError('qrValue', 'must be a non-empty card identifier');
    }
    // Denied scans return a tagged result so the audit row can be written in a
    // second transaction — writing it inside the lookup tx then throwing would
    // lose it to the rollback. The raw QR value is NEVER audited or logged.
    interface Denied {
      denied: true;
      cardId: string | null;
      reason: string;
    }
    interface Ok {
      denied: false;
      cardId: string;
      engagementSiteId: string;
      labourId: string;
      employeeId: string;
      displayName: string;
      employeeStatus: string;
      engagementStatus: string;
      skillCategory: string;
      skillLevel: string | null;
      tradeCategory: string | null;
      jobRole: string | null;
      fitnessStatus: string | null;
      fitnessUntil: Date | null;
      safetyInductionAt: Date | null;
      ppeIssuedAt: Date | null;
      site: { id: string; code: string; name: string } | null;
      projectId: string | null;
      contractor: { id: string; name: string; type: string } | null;
      photoDocumentId: string | null;
      photoUrl: string | null;
      allowedActions: string[];
    }
    // Read path: the lookup pins no transaction connection. Audit writes run
    // afterwards in their own short transactions — a scan mutates nothing, so
    // the audit row is logically independent of the reads (the pre-existing
    // denial audit already worked this way).
    const result: Denied | Ok = await this.uow.read(async (repos) => {
      const access = await this.resolveActor(repos, actor, companyId);
      this.requireOperation(access, OP_LABOUR_QR_SCAN);

      const card = await repos.cards.findByQrValue(qrValue);
      // Unknown, revoked/replaced, or cross-company values all resolve to the
      // same opaque denial — the scan never reveals another company's records.
      if (card?.companyId !== companyId || card.status !== 'ACTIVE') {
        return {
          denied: true,
          cardId: card?.companyId === companyId ? card.id : null,
          reason:
            card === null ? 'UNKNOWN' : card.status !== 'ACTIVE' ? 'NOT_ACTIVE' : 'CROSS_TENANT',
        };
      }

      // Targeted current-engagement resolution — deterministic latest-ACTIVE
      // with latest-any fallback, never an arbitrary history row.
      const engagement = await repos.engagements.findCurrentForEmployee(companyId, card.employeeId);
      if (engagement === null) {
        return { denied: true, cardId: card.id, reason: 'NO_ENGAGEMENT' };
      }
      try {
        await this.assertRecordScope(repos, actor, companyId, engagement, access);
      } catch {
        return { denied: true, cardId: card.id, reason: 'OUT_OF_SCOPE' };
      }

      const employee = await repos.employees.findById(companyId, card.employeeId);
      if (employee === null) {
        return { denied: true, cardId: card.id, reason: 'NO_EMPLOYEE' };
      }
      const site = await repos.sites.findById(companyId, engagement.siteId);
      const contractor =
        engagement.contractorId !== null
          ? await repos.contractors.findById(companyId, engagement.contractorId)
          : null;
      const photoDocumentId = await repos.employees.findPhotoDocumentId(companyId, card.employeeId);

      const allowedActions = ['VIEW'];
      if (access.isOwner || access.ops.has(OP_LABOUR_ATTENDANCE_MARK)) {
        // Hand off to the existing attendance endpoints — no second punch
        // ledger is created here.
        allowedActions.push('MARK_ATTENDANCE');
      }

      return {
        denied: false,
        cardId: card.id,
        engagementSiteId: engagement.siteId,
        labourId: card.cardSerialNo,
        employeeId: card.employeeId,
        displayName: employee.displayName,
        employeeStatus: employee.status,
        engagementStatus: engagement.status,
        skillCategory: engagement.skillCategory,
        skillLevel: engagement.skillLevel,
        tradeCategory: engagement.tradeCategory,
        jobRole: engagement.jobRole,
        fitnessStatus: engagement.fitnessStatus,
        fitnessUntil: engagement.fitnessUntil,
        safetyInductionAt: engagement.safetyInductionAt,
        ppeIssuedAt: engagement.ppeIssuedAt,
        site: site !== null ? { id: site.id, code: site.code, name: site.name } : null,
        projectId: engagement.projectId,
        contractor:
          contractor !== null
            ? { id: contractor.id, name: contractor.name, type: contractor.type }
            : null,
        ...this.buildPhotoFields(companyId, card.employeeId, photoDocumentId),
        allowedActions,
      };
    });

    if (result.denied) {
      try {
        await this.uow.run(async (repos) => {
          await repos.audit.record(
            auditEntry(actor, {
              action: 'LABOUR_SCAN_DENIED',
              entityType: 'LABOUR_CARD',
              entityId: result.cardId ?? 'unresolved',
              companyId,
              metadata: { reason: result.reason }, // raw QR value never stored
            }),
          );
        });
      } catch {
        // Audit persistence failure must not mask the denial result.
      }
      throw new LabourEntityNotFoundError('LabourCard');
    }

    // Success-scan audit in its own short transaction. Failure semantics are
    // unchanged: when the audit write fails the scan response fails and the
    // operator rescans — no partial state exists because scans mutate nothing.
    await this.uow.run(async (repos) => {
      await repos.audit.record(
        auditEntry(actor, {
          action: 'LABOUR_SCAN',
          entityType: 'LABOUR_CARD',
          entityId: result.cardId,
          companyId,
          metadata: { employeeId: result.employeeId, siteId: result.engagementSiteId },
        }),
      );
    });

    // Strip the internal routing fields — they never reach the client.
    const payload: Partial<Ok> = { ...result };
    delete payload.cardId;
    delete payload.engagementSiteId;
    return payload as Omit<Ok, 'denied' | 'cardId' | 'engagementSiteId'>;
  }
}
