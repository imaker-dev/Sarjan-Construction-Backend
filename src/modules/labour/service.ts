import { randomBytes } from 'node:crypto';
import type { Readable } from 'node:stream';
import { ForbiddenError, UnauthorizedError } from '../../common/errors/app-error.js';
import type { SignedPhotoParams } from './photo-url.js';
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
    /** Optional photo uploader for POST /labours/:id/photo. */
    private readonly uploadPhotoDocument?: (
      actor: ActorContext,
      companyId: string,
      file: { body: Buffer; fileName: string; declaredContentType?: string; siteId: string },
    ) => Promise<{
      id: string;
      originalFileName: string;
      contentType: string | null;
      sizeBytes: number;
    }>,
    /** Optional photo stream loader for GET /labours/:id/photo. */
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
    /** Optional signed photo URL verifier for GET /labours/:id/photo?sig=... */
    private readonly verifyPhotoUrl?: (params: SignedPhotoParams) => boolean,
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

  async createContractor(
    actor: ActorContext,
    companyId: string,
    input: {
      code: string;
      name: string;
      type: 'CONTRACTOR' | 'SUBCONTRACTOR';
      parentContractorId?: string;
      workOrderRef?: string;
      contactName?: string;
      contactPhone?: string;
    },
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
      const contractor = await repos.contractors.create({
        companyId,
        code: input.code.trim().toUpperCase(),
        name: input.name.trim(),
        type: input.type,
        ...(input.parentContractorId !== undefined
          ? { parentContractorId: input.parentContractorId }
          : {}),
        ...(input.workOrderRef !== undefined ? { workOrderRef: input.workOrderRef.trim() } : {}),
        ...(input.contactName !== undefined ? { contactName: input.contactName.trim() } : {}),
        ...(input.contactPhone !== undefined ? { contactPhone: input.contactPhone.trim() } : {}),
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
      return contractor;
    });
  }

  async listContractors(
    actor: ActorContext,
    companyId: string,
    filter: {
      status?: string;
      type?: 'CONTRACTOR' | 'SUBCONTRACTOR';
      cursor?: string;
      limit: number;
    },
  ) {
    return this.uow.read(async (repos) => {
      const access = await this.resolveActor(repos, actor, companyId);
      this.requireAnyOperation(access, [...DIRECTORY_OPS, OP_LABOUR_CONTRACTOR_MANAGE]);
      return repos.contractors.list(companyId, filter);
    });
  }

  async getContractor(actor: ActorContext, companyId: string, id: string) {
    return this.uow.read(async (repos) => {
      const access = await this.resolveActor(repos, actor, companyId);
      this.requireAnyOperation(access, [...DIRECTORY_OPS, OP_LABOUR_CONTRACTOR_MANAGE]);
      const contractor = await repos.contractors.findById(companyId, id);
      if (contractor === null) throw new LabourEntityNotFoundError('Contractor');
      return contractor;
    });
  }

  async updateContractor(
    actor: ActorContext,
    companyId: string,
    id: string,
    input: {
      name?: string;
      workOrderRef?: string | null;
      contactName?: string | null;
      contactPhone?: string | null;
      status?: 'ACTIVE' | 'INACTIVE';
      expectedVersion: number;
    },
  ) {
    return this.uow.run(async (repos) => {
      const access = await this.resolveActor(repos, actor, companyId);
      this.requireOperation(access, OP_LABOUR_CONTRACTOR_MANAGE);
      const existing = await repos.contractors.findById(companyId, id);
      if (existing === null) throw new LabourEntityNotFoundError('Contractor');
      const updated = await repos.contractors.updateIfVersion(
        companyId,
        id,
        input.expectedVersion,
        {
          ...(input.name !== undefined ? { name: input.name.trim() } : {}),
          ...(input.workOrderRef !== undefined ? { workOrderRef: input.workOrderRef } : {}),
          ...(input.contactName !== undefined ? { contactName: input.contactName } : {}),
          ...(input.contactPhone !== undefined ? { contactPhone: input.contactPhone } : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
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
      return updated;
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
        const serial = await repos.cardCounter.allocate(companyId);
        employeeCode = formatLabourId(serial);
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
        const serial = await repos.cardCounter.allocate(companyId);
        card = await repos.cards.create({
          companyId,
          employeeId,
          cardSerialNo: formatLabourId(serial),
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
  ): Promise<
    LabourPage<
      LabourEngagement & {
        employeeCode: string | null;
        displayName: string | null;
        contactPhone: string | null;
        employeeStatus: string | null;
        designation: string | null;
        site: { id: string; code: string; name: string } | null;
        contractor: { id: string; name: string; type: string } | null;
        photoDocumentId: string | null;
        photoUrl: string | null;
      }
    >
  > {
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
        return { items: [], nextCursor: null };
      }
      const page = await repos.engagements.list(companyId, {
        ...filter,
        ...(boundary.unrestricted
          ? {}
          : { allowedProjectIds: boundary.projectIds, allowedSiteIds: boundary.siteIds }),
      });
      const employeeIds = [...new Set(page.items.map((item) => item.employeeId))];
      const siteIds = [...new Set(page.items.map((item) => item.siteId))];
      const contractorIds = [
        ...new Set(page.items.map((item) => item.contractorId).filter((id): id is string => id !== null)),
      ];
      const [photoMap, employeeMap, siteMap, contractorMap] = await Promise.all([
        employeeIds.length > 0 && repos.employees.findPhotoDocumentIds !== undefined
          ? repos.employees.findPhotoDocumentIds(companyId, employeeIds)
          : Promise.resolve(new Map<string, string>()),
        employeeIds.length > 0 && repos.employees.findSummaryByIds !== undefined
          ? repos.employees.findSummaryByIds(companyId, employeeIds)
          : Promise.resolve(new Map()),
        siteIds.length > 0 && repos.sites.findByIds !== undefined
          ? repos.sites.findByIds(companyId, siteIds)
          : Promise.resolve(new Map()),
        contractorIds.length > 0 && repos.contractors.findByIds !== undefined
          ? repos.contractors.findByIds(companyId, contractorIds)
          : Promise.resolve(new Map()),
      ]);
      return {
        items: page.items.map((item) => {
          const emp = employeeMap.get(item.employeeId);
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
            site: siteMap.get(item.siteId) ?? null,
            contractor:
              item.contractorId !== null ? (contractorMap.get(item.contractorId) ?? null) : null,
            ...this.buildPhotoFields(companyId, item.employeeId, photoMap.get(item.employeeId) ?? null),
          };
        }),
        nextCursor: page.nextCursor,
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
      const [siteMap, contractorMap] = await Promise.all([
        engSiteIds.length > 0 && repos.sites.findByIds !== undefined
          ? repos.sites.findByIds(companyId, engSiteIds)
          : Promise.resolve(new Map()),
        engContractorIds.length > 0 && repos.contractors.findByIds !== undefined
          ? repos.contractors.findByIds(companyId, engContractorIds)
          : Promise.resolve(new Map()),
      ]);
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
      return repos.employees.findById(companyId, employeeId);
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
          previousCard?.cardSerialNo ?? formatLabourId(await repos.cardCounter.allocate(companyId));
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
      const currentEngagement = await repos.engagements.findCurrentForEmployee(
        companyId,
        employeeId,
      );
      if (currentEngagement === null) throw new LabourEntityNotFoundError('LabourEngagement');
      await this.assertRecordScope(repos, actor, companyId, currentEngagement, access);

      const current = await repos.cards.findActiveForEmployee(companyId, employeeId);
      // Labour ID stability: reissue keeps the same serial (it is the printed
      // worker-facing id) and rotates only the opaque QR value. The old card
      // is marked REPLACED first — a partial unique index allows only one
      // ACTIVE card per employee.
      const serial =
        current?.cardSerialNo ?? formatLabourId(await repos.cardCounter.allocate(companyId));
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

  /** Loads everything the card PDF needs. `includeContact`/`includeAddress`
   * are honoured only for LABOUR_SENSITIVE_VIEW holders — a lost card must
   * not leak restricted fields by default. */
  async getCardPdfData(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    opts: { includeContact?: boolean; includeAddress?: boolean },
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
      if (mayPrintRestricted && opts.includeContact === true) {
        contactPhone = employee.contactPhone;
      }
      if (mayPrintRestricted && opts.includeAddress === true) {
        const profile = await repos.profiles.findForEmployee(companyId, employeeId);
        address = profile?.currentAddress ?? null;
      }

      return {
        card,
        engagement,
        employee,
        site,
        contractor,
        company,
        photoDocumentId,
        contactPhone,
        address,
      };
    });

    // Phase 2 — storage I/O strictly outside any database transaction. Only
    // the authorized document reference leaves the read phase; the loader
    // (DocumentService.getRawStream) applies its own tenant validation.
    const photo =
      data.photoDocumentId !== null && this.loadPhoto !== undefined
        ? await this.loadPhoto(companyId, data.photoDocumentId).catch(() => null)
        : null;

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
          },
        }),
      );
    });

    return {
      companyName: data.company?.name ?? '',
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
      qrValue: data.card.qrValue,
      contactPhone: data.contactPhone,
      address: data.address,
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
    site: { id: string; code: string; name: string } | null;
    projectId: string | null;
    contractor: { id: string; name: string; type: string } | null;
    photoDocumentId: string | null;
    photoUrl: string | null;
    allowedActions: string[];
  }> {
    const qrValue = input.qrValue.trim();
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
