// Machine Booking M2+M3 — requester workflow and Machinery review.
//
// Lifecycle: DRAFT -> SUBMITTED -> UNDER_REVIEW -> ACCEPTED; reviewer paths
// hold/resume, clarification request/respond, alternative proposal and
// requester consent; CANCELLED/REJECTED are terminal. Edits are DRAFT or
// CLARIFICATION_REQUIRED only. Only ACCEPTED produces a RESERVED
// allocation — every earlier state holds no capacity.
//
// Acceptance (booking plan §12.3) is one transaction: machine row lock
// (the repository's FOR UPDATE convention — coordinates with safety-hold/
// clearance write paths), guarded request transition, live revalidation of
// requester/dept/machine, B3 readiness, forward evidence validity, real
// OPERATOR competency evaluation, and an allocation insert whose GiST
// exclusion constraints are the final slot/operator conflict authority.
//
// Authority: identity is derived from authentication — requesterEmployeeId /
// requesterPrincipalId are never client inputs. Every mutation re-resolves
// the caller's employee, ACTIVE membership, department state, and the
// required operation at the requesting department (a stored requester id or
// stale role never bypasses the live check). Mutations are owner-only in
// M2 — no delegate policy exists yet.
//
// Notifications: submit/cancel emit durable OutboxEvents inside the same
// guarded transaction as the state change + request event + audit entry.
// Event keys are versioned (mreq:{id}:{action}:{version}) so future
// resubmission cycles cannot be suppressed by an earlier occurrence.
// Reviewer recipients are resolved live; delivery-time access revalidation
// (MACHINE_REQUEST revalidator in app.ts) re-checks read authority before
// the inbox row lands. No email is sent for submit/cancel per the event
// matrix — inbox + realtime only.

import { createHash, randomUUID } from 'node:crypto';
import {
  Prisma,
  type MachineAllocationStatus,
  type MachineRequestStatus,
  type PrismaClient,
} from '@prisma/client';
import type { ActorContext } from '../organization/types.js';
import { auditEntry } from '../organization/service.js';
import {
  AppError,
  DetailedValidationError,
  ForbiddenError,
} from '../../common/errors/app-error.js';
import {
  MachineryEntityNotFoundError,
  MachineryIdempotencyConflictError,
  MachineryTransitionError,
  MachineryValidationError,
  MachineryVersionConflictError,
} from './errors.js';
import { resolveSequenceCode } from '../sequence/service.js';
import { SYSTEM_PRINCIPAL_ID } from '../setup/bootstrap.js';
import { resolveEvidencePolicy } from './evidence-policy.js';

const OP_REQUEST_VIEW = 'MACHINERY_REQUEST_VIEW';
const OP_REQUEST_CREATE = 'MACHINERY_REQUEST_CREATE';
const OP_REQUEST_UPDATE = 'MACHINERY_REQUEST_UPDATE';
const OP_REQUEST_SUBMIT = 'MACHINERY_REQUEST_SUBMIT';
const OP_REQUEST_CANCEL = 'MACHINERY_REQUEST_CANCEL';
const OP_REQUEST_REVIEW = 'MACHINERY_REQUEST_REVIEW';
const OP_REQUEST_ACCEPT = 'MACHINERY_REQUEST_ACCEPT';
const OP_REQUEST_REJECT = 'MACHINERY_REQUEST_REJECT';
const OP_REQUEST_HOLD = 'MACHINERY_REQUEST_HOLD';
const OP_REQUEST_RESUME = 'MACHINERY_REQUEST_RESUME';
const OP_CLARIFICATION_REQUEST = 'MACHINERY_REQUEST_CLARIFICATION_REQUEST';
const OP_CLARIFICATION_RESPOND = 'MACHINERY_REQUEST_CLARIFICATION_RESPOND';
const OP_ALTERNATIVE_PROPOSE = 'MACHINERY_REQUEST_ALTERNATIVE_PROPOSE';
const OP_ALTERNATIVE_ACCEPT = 'MACHINERY_REQUEST_ALTERNATIVE_ACCEPT';
const OP_OPERATOR_ASSIGN = 'MACHINERY_OPERATOR_ASSIGN';
const OP_SCHEDULE_VIEW = 'MACHINERY_SCHEDULE_VIEW';

/** Decision endpoints whose op is leadership-inheritable (catalogue):
 *  REVIEW/ACCEPT/CLARIFICATION/ALTERNATIVE resolve through the shared
 *  evaluator so PI/PD coverage works. REJECT/HOLD/RESUME are
 *  leadershipInheritable=FALSE — only member/direct/scoped grants satisfy
 *  them; the evaluator enforces that without special-casing here. */

const PURPOSES = new Set([
  'FOUNDATION_WORK',
  'EARTHWORK',
  'MATERIAL_HANDLING',
  'LIFTING',
  'TRANSPORT',
  'CONCRETE_WORK',
  'MAINTENANCE_SUPPORT',
  'OTHER',
]);
const PRIORITIES = new Set(['LOW', 'NORMAL', 'HIGH', 'URGENT']);
const MAX_ATTACHMENTS = 10;

function fail(field: string, message: string): never {
  throw new MachineryValidationError(field, message);
}

type Tx = Prisma.TransactionClient;

/** Operation-authority surface injected from the operation module. */
export interface RequestOperationAccess {
  assertOperationAtDepartment: (
    actor: ActorContext,
    companyId: string,
    departmentId: string,
    operationKey: string,
  ) => Promise<void>;
  effectiveOperationsAtDepartment: (
    companyId: string,
    employeeId: string,
    departmentId: string,
  ) => Promise<string[]>;
  /** Batch evaluator — depts where the actor effectively holds a key. */
  departmentsWhereOperationEffective: (
    actor: ActorContext,
    companyId: string,
    operationKey: string,
    candidateDeptIds: string[],
  ) => Promise<Set<string>>;
  /** API-permission scope resolution (MACHINERY_REQUEST_PORTAL /
   *  MACHINE_READ) — intersected with the request's site so a permission
   *  at one site never authorizes work at another. */
  resolveReadableScopes: (
    principalId: string,
    permissionKey: string,
    companyId: string,
  ) => Promise<{
    companyWide: boolean;
    headOfficeIds: string[];
    projectIds: string[];
    siteIds: string[];
  } | null>;
}

/** B3 readiness + forward evidence validity (live evaluation contract). */
export interface RequestReadinessGate {
  evaluateReadiness(
    companyId: string,
    machineId: string,
    now: Date,
    tx?: Tx,
  ): Promise<{
    state: 'READY' | 'READY_WITH_ADVISORY' | 'NOT_READY' | 'UNKNOWN_CONFIGURATION_GAP';
    blockers: { code: string; detail: string }[];
    advisories: { code: string; detail: string }[];
    configurationGaps: { code: string; detail: string }[];
  }>;
  evaluateForwardValidity(
    companyId: string,
    machine: { id: string; categoryId: string; siteId: string },
    horizonEnd: Date,
    tx?: Tx,
  ): Promise<{
    expiring: { code: string; detail: string; validUntil: string }[];
    advisoryExpiring: { code: string; detail: string; validUntil: string }[];
  }>;
}

/** Real OPERATOR competency model — qualification is never inferred from
 *  document type, membership, or assignment. */
export interface RequestCompetencyEvaluator {
  evaluate(
    companyId: string,
    employeeId: string,
    competency: string,
    machine: {
      categoryId: string;
      machineTypeKey: string | null;
      manufacturer: string | null;
      model: string | null;
    },
  ): Promise<{
    status: 'VERIFIED' | 'UNVERIFIED' | 'EXPIRED' | 'REVOKED';
    reason: string;
    applicabilityId: string | null;
    validUntil: string | null;
  }>;
}

export interface CapacityRequirement {
  capacityValue: number;
  capacityUnit: string;
}
export interface AttachmentRequirement {
  items: { attachmentTypeKey: string; count: number }[];
}

/** Typed requirement delta a reviewer may attach to an alternative —
 *  merges over the request's requirement fields at acceptance. */
export interface AlternativeRequirementDelta {
  capacityRequirement?: CapacityRequirement | null | undefined;
  attachmentRequirement?: AttachmentRequirement | null | undefined;
  operatorRequired?: boolean | undefined;
}

export interface RequestPayloadInput {
  siteId: string;
  requestingDepartmentId: string;
  selectionMode: 'MACHINE' | 'CATEGORY';
  machineId?: string | null | undefined;
  categoryId?: string | null | undefined;
  machineryDepartmentId?: string | null | undefined;
  workTitle: string;
  workDescription?: string | null | undefined;
  purpose: string;
  purposeDetails?: string | null | undefined;
  requestedStartAt: Date;
  requestedEndAt: Date;
  estimatedProductiveMinutes?: number | null | undefined;
  workZone?: string | null | undefined;
  workBlock?: string | null | undefined;
  workFloor?: string | null | undefined;
  workLandmark?: string | null | undefined;
  gpsLat?: number | null | undefined;
  gpsLng?: number | null | undefined;
  gpsAccuracyM?: number | null | undefined;
  workQuantity?: number | null | undefined;
  workQuantityUnit?: string | null | undefined;
  capacityRequirement?: CapacityRequirement | null | undefined;
  attachmentRequirement?: AttachmentRequirement | null | undefined;
  operatorRequired?: boolean | undefined;
  responsibleEmployeeId?: string | null | undefined;
  supervisorEmployeeId?: string | null | undefined;
  priority?: string | undefined;
  justification?: string | null | undefined;
  attachmentDocumentIds?: string[] | undefined;
  remarks?: string | null | undefined;
}

/** PATCH semantics: undefined = leave untouched, null = clear, value = set. */
export type RequestPatchInput = Partial<RequestPayloadInput>;

interface SiteRef {
  id: string;
  projectId: string;
  status: string;
  project: { headOfficeId: string };
}
interface DeptRef {
  id: string;
  code: string;
  name: string;
  scopeType: string;
  siteId: string | null;
  projectId: string | null;
  baseHeadOfficeId: string | null;
}

/** True when an ACTIVE department's scope covers the request site. */
function deptCoversSite(dept: DeptRef, site: SiteRef): boolean {
  if (dept.scopeType === 'COMPANY') return true;
  if (dept.scopeType === 'SITE') return dept.siteId === site.id;
  if (dept.scopeType === 'PROJECT') return dept.projectId === site.projectId;
  if (dept.scopeType === 'HEAD_OFFICE')
    return dept.baseHeadOfficeId !== null && dept.baseHeadOfficeId === site.project.headOfficeId;
  return false;
}

/** Canonical fingerprint for idempotency replay — stable key order. */
function fingerprintPayload(p: Record<string, unknown>): string {
  const canonical = (v: unknown): unknown => {
    if (v === undefined) return null;
    if (v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(canonical);
    const obj = v as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(obj)
        .sort()
        .map((k) => [k, canonical(obj[k])]),
    );
  };
  return createHash('sha256').update(JSON.stringify(canonical(p))).digest('hex').slice(0, 64);
}

const REQUEST_SELECT = {
  id: true,
  code: true,
  siteId: true,
  projectId: true,
  requestingDepartmentId: true,
  machineryDepartmentId: true,
  requesterEmployeeId: true,
  requesterPrincipalId: true,
  responsibleEmployeeId: true,
  supervisorEmployeeId: true,
  selectionMode: true,
  machineId: true,
  categoryId: true,
  workTitle: true,
  workDescription: true,
  purpose: true,
  purposeDetails: true,
  requestedStartAt: true,
  requestedEndAt: true,
  estimatedProductiveMinutes: true,
  workZone: true,
  workBlock: true,
  workFloor: true,
  workLandmark: true,
  gpsLat: true,
  gpsLng: true,
  gpsAccuracyM: true,
  workQuantity: true,
  workQuantityUnit: true,
  capacityRequirementJson: true,
  attachmentRequirementJson: true,
  operatorRequired: true,
  priority: true,
  justification: true,
  attachmentDocumentIds: true,
  remarks: true,
  status: true,
  submittedAt: true,
  decidedMachineId: true,
  decidedStartAt: true,
  decidedEndAt: true,
  decisionIdempotencyKey: true,
  version: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.MachineRequestSelect;

type RequestRow = Prisma.MachineRequestGetPayload<{ select: typeof REQUEST_SELECT }>;

const MACHINE_ENRICHED_SELECT = {
  id: true,
  code: true,
  name: true,
  categoryId: true,
  categoryRevision: true,
  departmentId: true,
  siteId: true,
  projectId: true,
  ownershipType: true,
  subcategory: true,
  description: true,
  manufacturer: true,
  model: true,
  manufacturingYear: true,
  serialNumber: true,
  registrationNumber: true,
  engineNumber: true,
  chassisNumber: true,
  specifications: true,
  capacityValue: true,
  capacityUnit: true,
  ratedPowerValue: true,
  ratedPowerUnit: true,
  energyType: true,
  tankCapacityLitres: true,
  hasHourMeter: true,
  hasOdometer: true,
  initialHourMeterReading: true,
  initialOdometerReading: true,
  readingAt: true,
  workArea: true,
  zone: true,
  storageLocation: true,
  plannedArrivalAt: true,
  receivedAt: true,
  receiptSource: true,
  receiptReference: true,
  initialCondition: true,
  observedDamage: true,
  conditionRemarks: true,
  status: true,
  registerState: true,
} satisfies Prisma.MachineSelect;

export class MachineRequestService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly ops: RequestOperationAccess,
    private readonly gates?: {
      readiness: RequestReadinessGate;
      competency: RequestCompetencyEvaluator;
    },
    /** Company self-approval policy — absent means self-decision is always
     *  denied (fail-closed, identical to an all-off policy). */
    private readonly selfApproval?: import('../policy/self-approval-service.js').SelfApprovalPolicyService,
    /** Optional media URL signer so list/detail/history responses include signed machine photos. */
    private readonly signDocumentUrl?: (companyId: string, documentId: string) => string,
  ) {}

  private signUrl(companyId: string, documentId: string): string | null {
    return this.signDocumentUrl ? this.signDocumentUrl(companyId, documentId) : null;
  }

  /** Tenant-scoped batch loader returning full non-sensitive machine objects with category and signed photos. */
  private async loadMachinesById(
    db: PrismaClient | Tx,
    companyId: string,
    machineIds: string[],
  ) {
    const uniqueIds = [...new Set(machineIds)];
    if (uniqueIds.length === 0) return new Map<string, Record<string, unknown>>();
    const rows = await db.machine.findMany({
      where: { companyId, id: { in: uniqueIds } },
      select: MACHINE_ENRICHED_SELECT,
    });
    if (rows.length === 0) return new Map<string, Record<string, unknown>>();
    const catIds = [...new Set(rows.map((m) => m.categoryId))];
    const [categories, photos] = await Promise.all([
      catIds.length === 0
        ? Promise.resolve([])
        : db.machineryCategory.findMany({
            where: { companyId, id: { in: catIds } },
            select: { id: true, key: true, name: true },
          }),
      db.machinePhoto.findMany({
        where: { companyId, machineId: { in: uniqueIds } },
        orderBy: [{ isPrimary: 'desc' }, { sortOrder: 'asc' }, { attachedAt: 'asc' }],
        select: { machineId: true, documentId: true, isPrimary: true },
      }),
    ]);
    const catBy = new Map(categories.map((c) => [c.id, c]));
    const photosByMachine = new Map<string, { documentId: string; isPrimary: boolean }[]>();
    for (const p of photos) {
      const list = photosByMachine.get(p.machineId) ?? [];
      list.push(p);
      photosByMachine.set(p.machineId, list);
    }
    const dec = (v: { toString: () => string } | null | undefined): string | null =>
      v === null || v === undefined ? null : v.toString();
    const out = new Map<string, Record<string, unknown>>();
    for (const m of rows) {
      const cat = catBy.get(m.categoryId) ?? null;
      const mPhotos = photosByMachine.get(m.id) ?? [];
      const primaryPhoto = mPhotos.find((p) => p.isPrimary) ?? mPhotos[0] ?? null;
      const photoDocumentIds = mPhotos.map((p) => p.documentId);
      const photoUrls = mPhotos
        .map((p) => this.signUrl(companyId, p.documentId))
        .filter((u): u is string => u !== null);
      const primaryPhotoUrl = primaryPhoto ? this.signUrl(companyId, primaryPhoto.documentId) : null;
      out.set(m.id, {
        id: m.id,
        code: m.code,
        name: m.name,
        categoryId: m.categoryId,
        categoryName: cat?.name ?? null,
        category: cat,
        categoryRevision: m.categoryRevision,
        departmentId: m.departmentId,
        siteId: m.siteId,
        projectId: m.projectId,
        ownershipType: m.ownershipType,
        subcategory: m.subcategory,
        description: m.description,
        manufacturer: m.manufacturer,
        model: m.model,
        manufacturingYear: m.manufacturingYear,
        serialNumber: m.serialNumber,
        registrationNumber: m.registrationNumber,
        engineNumber: m.engineNumber,
        chassisNumber: m.chassisNumber,
        specifications: m.specifications,
        capacityValue: dec(m.capacityValue),
        capacityUnit: m.capacityUnit,
        ratedPowerValue: dec(m.ratedPowerValue),
        ratedPowerUnit: m.ratedPowerUnit,
        energyType: m.energyType,
        tankCapacityLitres: dec(m.tankCapacityLitres),
        hasHourMeter: m.hasHourMeter,
        hasOdometer: m.hasOdometer,
        initialHourMeterReading: dec(m.initialHourMeterReading),
        initialOdometerReading: dec(m.initialOdometerReading),
        readingAt: m.readingAt,
        workArea: m.workArea,
        zone: m.zone,
        storageLocation: m.storageLocation,
        plannedArrivalAt: m.plannedArrivalAt,
        receivedAt: m.receivedAt,
        receiptSource: m.receiptSource,
        receiptReference: m.receiptReference,
        initialCondition: m.initialCondition,
        observedDamage: m.observedDamage,
        conditionRemarks: m.conditionRemarks,
        status: m.status,
        registerState: m.registerState,
        primaryPhotoDocumentId: primaryPhoto?.documentId ?? null,
        primaryPhotoUrl,
        photoDocumentIds,
        photoUrls,
      });
    }
    return out;
  }

  /** Audit/event enrichment for a policy-authorized self-decision — empty
   *  object for ordinary (non-self) decisions. */
  private sapPayload(
    grant: import('../policy/self-approval-service.js').SelfApprovalGrant | null,
    creatorPrincipalId: string | null,
  ): Record<string, Prisma.InputJsonValue> {
    if (grant === null || this.selfApproval === undefined) return {};
    return this.selfApproval.auditEnrichment(grant, creatorPrincipalId);
  }

  // ------------------------------------------------------------------
  // Authority
  // ------------------------------------------------------------------

  /** Caller must be an ACTIVE employee of the tenant — identity anchor. */
  private async requireEmployee(actor: ActorContext, companyId: string) {
    const emp = await this.prisma.employee.findFirst({
      where: { companyId, principalId: actor.actorId, status: 'ACTIVE' },
      select: { id: true, employeeCode: true, displayName: true },
    });
    if (emp === null) {
      throw new ForbiddenError(
        'REQUESTER_NOT_ACTIVE_EMPLOYEE',
        'an active employee record is required for machinery requests',
      );
    }
    return emp;
  }

  private async requireOp(
    actor: ActorContext,
    companyId: string,
    departmentId: string,
    opKey: string,
  ): Promise<void> {
    await this.ops.assertOperationAtDepartment(actor, companyId, departmentId, opKey);
  }

  /** Current ACTIVE membership window at a department — requester-side
   *  mutations anchor on real membership: an effective operation inherited
   *  through leadership or a direct grant is not proof of membership. */
  private async requireMembership(
    companyId: string,
    employeeId: string,
    departmentId: string,
    db: PrismaClient | Tx = this.prisma,
  ): Promise<void> {
    const now = new Date();
    const n = await db.departmentMembership.count({
      where: {
        companyId,
        employeeId,
        departmentId,
        startedAt: { lte: now },
        OR: [{ endedAt: null }, { endedAt: { gt: now } }],
      },
    });
    if (n === 0) {
      throw new ForbiddenError(
        'REQUESTING_DEPT_NOT_MEMBER',
        'the requesting department must be a current membership of the caller',
      );
    }
  }

  /** API-permission scopes cover the site? A portal/MACHINE_READ grant at
   *  one site never authorizes work at another — the API permission and
   *  the operation anchor must agree on the site. */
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

  /** Throws 403 unless the caller's API-permission scope covers the site. */
  private async assertApiSiteScope(
    actor: ActorContext,
    companyId: string,
    siteId: string,
  ): Promise<void> {
    const site = await this.prisma.site.findFirst({
      where: { id: siteId, companyId },
      select: { id: true, projectId: true, project: { select: { headOfficeId: true } } },
    });
    if (site === null || !(await this.apiScopeCoversSite(actor.actorId, companyId, site))) {
      throw new ForbiddenError(
        'REQUEST_SCOPE_DENIED',
        'the caller’s machinery read scope does not cover the request site',
      );
    }
  }

  /** Read authority — separated into explicitly authorized historical
   *  access and current operational access; neither is silently permanent:
   *  - Historical: requester-of-record whose LIVE ACTIVE employee record
   *    still anchors the request. Persists through transfers (tracking),
   *    dies with employment — a stored requester id alone is not access.
   *  - Related: the referenced responsible/supervisor (ACTIVE).
   *  - Operational: effective REQUEST_REVIEW/REQUEST_VIEW at the routed
   *    machinery dept, or REQUEST_VIEW at the requesting dept (resolves
   *    membership, leadership, scoped grants — PI/PD and admin oversight
   *    paths stay valid).
   *  Every path then requires the caller's API-permission scope to cover
   *  the request site — read authority and site scope must agree. */
  private async canRead(actor: ActorContext, companyId: string, r: RequestRow): Promise<boolean> {
    const emp = await this.prisma.employee.findFirst({
      where: { companyId, principalId: actor.actorId, status: 'ACTIVE' },
      select: { id: true },
    });
    let authorized = false;
    if (emp !== null) {
      const historical =
        r.requesterPrincipalId === actor.actorId && r.requesterEmployeeId === emp.id;
      const related =
        r.responsibleEmployeeId === emp.id || r.supervisorEmployeeId === emp.id;
      let operational = false;
      if (!historical && !related) {
        const reviewerOps = await this.ops.effectiveOperationsAtDepartment(
          companyId,
          emp.id,
          r.machineryDepartmentId,
        );
        if (reviewerOps.includes(OP_REQUEST_REVIEW) || reviewerOps.includes(OP_REQUEST_VIEW)) {
          operational = true;
        } else {
          const requesterOps = await this.ops.effectiveOperationsAtDepartment(
            companyId,
            emp.id,
            r.requestingDepartmentId,
          );
          operational = requesterOps.includes(OP_REQUEST_VIEW);
        }
      }
      authorized = historical || related || operational;
    }
    if (!authorized) return false;
    const site = await this.prisma.site.findFirst({
      where: { id: r.siteId, companyId },
      select: { id: true, projectId: true, project: { select: { headOfficeId: true } } },
    });
    return site !== null && (await this.apiScopeCoversSite(actor.actorId, companyId, site));
  }

  /** Notification-relay revalidator — live re-check before inbox delivery. */
  async canPrincipalReadRequest(
    companyId: string,
    requestId: string,
    principalId: string,
  ): Promise<boolean> {
    const r = await this.prisma.machineRequest.findFirst({
      where: { id: requestId, companyId },
      select: REQUEST_SELECT,
    });
    if (r === null) return false;
    return this.canRead({ actorId: principalId, actorType: 'USER' }, companyId, r);
  }

  // ------------------------------------------------------------------
  // Payload validation — strict field contracts; never silently normalize.
  // ------------------------------------------------------------------
  private validatePayload(p: RequestPayloadInput): {
    attachmentDocumentIds: string[];
  } {
    if (p.selectionMode === 'MACHINE') {
      if (p.machineId === undefined || p.machineId === null)
        fail('machineId', 'is required for MACHINE selection mode');
      if (p.categoryId !== undefined && p.categoryId !== null)
        fail('categoryId', 'must be omitted for MACHINE selection mode');
    } else {
      if (p.categoryId === undefined || p.categoryId === null)
        fail('categoryId', 'is required for CATEGORY selection mode');
      if (p.machineId !== undefined && p.machineId !== null)
        fail('machineId', 'must be omitted for CATEGORY selection mode');
    }
    if (!PURPOSES.has(p.purpose)) fail('purpose', 'unknown purpose');
    if (p.purpose === 'OTHER') {
      if (typeof p.purposeDetails !== 'string' || p.purposeDetails.trim().length === 0) {
        fail('purposeDetails', 'is required when purpose is OTHER');
      }
    }
    if (p.requestedEndAt <= p.requestedStartAt) {
      fail('requestedEndAt', 'must be after requestedStartAt');
    }
    if (p.estimatedProductiveMinutes !== undefined && p.estimatedProductiveMinutes !== null) {
      const durationMinutes =
        (p.requestedEndAt.getTime() - p.requestedStartAt.getTime()) / 60000;
      if (p.estimatedProductiveMinutes <= 0)
        fail('estimatedProductiveMinutes', 'must be positive');
      if (p.estimatedProductiveMinutes > durationMinutes)
        fail('estimatedProductiveMinutes', 'cannot exceed the requested duration');
    }
    const lat = p.gpsLat ?? null;
    const lng = p.gpsLng ?? null;
    if ((lat === null) !== (lng === null)) {
      fail('gpsLat/gpsLng', 'GPS latitude and longitude must be supplied together');
    }
    if (lat !== null && (lat < -90 || lat > 90)) fail('gpsLat', 'out of range (-90..90)');
    if (lng !== null && (lng < -180 || lng > 180)) fail('gpsLng', 'out of range (-180..180)');
    if (p.gpsAccuracyM !== undefined && p.gpsAccuracyM !== null) {
      if (lat === null) fail('gpsAccuracyM', 'requires gpsLat/gpsLng');
      if (p.gpsAccuracyM <= 0) fail('gpsAccuracyM', 'must be positive');
    }
    const qty = p.workQuantity ?? null;
    const unit = p.workQuantityUnit ?? null;
    if (qty !== null && qty <= 0) fail('workQuantity', 'must be positive');
    if ((qty === null) !== (unit === null || unit.trim() === '')) {
      fail('workQuantity/workQuantityUnit', 'work quantity and unit must be supplied together');
    }
    if (p.capacityRequirement !== undefined && p.capacityRequirement !== null) {
      const c = p.capacityRequirement;
      if (!(c.capacityValue > 0)) fail('capacityRequirement.capacityValue', 'must be positive');
      if (typeof c.capacityUnit !== 'string' || c.capacityUnit.trim().length === 0)
        fail('capacityRequirement.capacityUnit', 'is required');
    }
    if (p.attachmentRequirement !== undefined && p.attachmentRequirement !== null) {
      const seen = new Set<string>();
      for (const item of p.attachmentRequirement.items) {
        if (typeof item.attachmentTypeKey !== 'string' || item.attachmentTypeKey.trim().length === 0)
          fail('attachmentRequirement.items[].attachmentTypeKey', 'is required');
        if (!Number.isInteger(item.count) || item.count <= 0)
          fail('attachmentRequirement.items[].count', 'must be a positive integer');
        const key = item.attachmentTypeKey.trim();
        if (seen.has(key)) fail('attachmentRequirement.items', 'duplicate attachment type');
        seen.add(key);
      }
    }
    if (p.priority !== undefined && !PRIORITIES.has(p.priority)) {
      fail('priority', 'unknown priority');
    }
    if (p.responsibleEmployeeId !== undefined && p.responsibleEmployeeId !== null &&
        p.supervisorEmployeeId !== undefined && p.supervisorEmployeeId !== null &&
        p.responsibleEmployeeId === p.supervisorEmployeeId) {
      fail('supervisorEmployeeId', 'must differ from responsibleEmployeeId');
    }
    const docIds = [...new Set(p.attachmentDocumentIds ?? [])];
    if (docIds.length > MAX_ATTACHMENTS) {
      fail('attachmentDocumentIds', `supports at most ${MAX_ATTACHMENTS} documents`);
    }
    return { attachmentDocumentIds: docIds };
  }

  // ------------------------------------------------------------------
  // Reference validation — tenant + scope + liveness.
  // ------------------------------------------------------------------
  private async loadSite(tx: Tx, companyId: string, siteId: string): Promise<SiteRef> {
    const site = await tx.site.findFirst({
      where: { id: siteId, companyId, status: 'ACTIVE' },
      select: { id: true, projectId: true, status: true, project: { select: { headOfficeId: true } } },
    });
    if (site === null) fail('siteId', 'unknown or inactive site');
    return site;
  }

  private async loadRequestingDept(
    tx: Tx,
    companyId: string,
    departmentId: string,
    site: SiteRef,
  ): Promise<DeptRef> {
    const dept = await tx.department.findFirst({
      where: { id: departmentId, companyId },
      select: {
        id: true,
        code: true,
        name: true,
        scopeType: true,
        siteId: true,
        projectId: true,
        baseHeadOfficeId: true,
        status: true,
      },
    });
    if (dept?.status !== 'ACTIVE') {
      fail('requestingDepartmentId', 'unknown or inactive department');
    }
    if (!deptCoversSite(dept, site)) {
      fail('requestingDepartmentId', 'department scope does not cover the requested site');
    }
    return dept;
  }

  private async loadRefEmployee(
    tx: Tx,
    companyId: string,
    field: 'responsibleEmployeeId' | 'supervisorEmployeeId',
    employeeId: string | null | undefined,
  ): Promise<void> {
    if (employeeId === undefined || employeeId === null) return;
    const emp = await tx.employee.findFirst({
      where: { id: employeeId, companyId, status: 'ACTIVE' },
      select: { id: true },
    });
    if (emp === null) fail(field, 'unknown or inactive employee');
  }

  private async validateDocuments(
    tx: Tx,
    companyId: string,
    site: SiteRef,
    documentIds: string[],
  ): Promise<void> {
    if (documentIds.length === 0) return;
    const docs = await tx.document.findMany({
      where: { companyId, id: { in: documentIds } },
      select: {
        id: true,
        status: true,
        scopeType: true,
        headOfficeId: true,
        projectId: true,
        siteId: true,
      },
    });
    const byId = new Map(docs.map((d) => [d.id, d]));
    const problems: string[] = [];
    for (const id of documentIds) {
      const d = byId.get(id);
      if (d === undefined) {
        problems.push(`${id}: unknown document`);
        continue;
      }
      if (d.status !== 'AVAILABLE') {
        problems.push(`${id}: not available for linking (${d.status})`);
        continue;
      }
      const covers =
        d.scopeType === 'COMPANY' ||
        (d.scopeType === 'SITE' && d.siteId === site.id) ||
        (d.scopeType === 'PROJECT' && d.projectId === site.projectId) ||
        (d.scopeType === 'HEAD_OFFICE' && d.headOfficeId === site.project.headOfficeId);
      if (!covers) problems.push(`${id}: document scope does not cover the requested site`);
    }
    if (problems.length > 0) {
      fail('attachmentDocumentIds', problems.join('; '));
    }
  }

  // ------------------------------------------------------------------
  // Deterministic Machinery routing — re-run at create AND submit.
  // ------------------------------------------------------------------
  private async resolveRouting(
    tx: Tx,
    companyId: string,
    site: SiteRef,
    p: {
      selectionMode: 'MACHINE' | 'CATEGORY';
      machineId?: string | null | undefined;
      categoryId?: string | null | undefined;
      machineryDepartmentId?: string | null | undefined;
    },
  ): Promise<{ machineryDepartmentId: string }> {
    const deptSelect = {
      id: true,
      code: true,
      name: true,
      scopeType: true,
      siteId: true,
      projectId: true,
      baseHeadOfficeId: true,
    } as const;

    if (p.selectionMode === 'MACHINE') {
      const machine = await tx.machine.findFirst({
        where: { id: p.machineId ?? '', companyId },
        select: { id: true, siteId: true, departmentId: true },
      });
      if (machine === null) throw new MachineryEntityNotFoundError('MACHINE');
      if (machine.siteId !== site.id) {
        // Cross-site machine requests are out of scope — explicit error,
        // never a silent re-route.
        throw new AppError(
          409,
          'CROSS_SITE_NOT_SUPPORTED',
          'the requested machine is not located at the requested site',
        );
      }
      const backing = await tx.department.findFirst({
        where: {
          id: machine.departmentId,
          companyId,
          status: 'ACTIVE',
          category: 'MACHINERY',
        },
        select: deptSelect,
      });
      if (backing === null) {
        throw new AppError(
          409,
          'MACHINERY_DEPT_NOT_CONFIGURED',
          'the machine has no active Machinery backing department',
        );
      }
      if (p.machineryDepartmentId !== undefined && p.machineryDepartmentId !== null &&
          p.machineryDepartmentId !== backing.id) {
        fail('machineryDepartmentId', 'must equal the machine’s backing Machinery department');
      }
      return { machineryDepartmentId: backing.id };
    }

    // CATEGORY mode — tiered precedence: SITE(siteId) > PROJECT(site.projectId)
    // > COMPANY. The candidate set is the highest non-empty tier.
    const category = await tx.machineryCategory.findFirst({
      where: { id: p.categoryId ?? '', companyId },
      select: { id: true },
    });
    if (category === null) throw new MachineryEntityNotFoundError('MACHINERY_CATEGORY');

    const machineryDepts = await tx.department.findMany({
      where: { companyId, status: 'ACTIVE', category: 'MACHINERY' },
      select: deptSelect,
    });
    const tiers: DeptRef[][] = [
      machineryDepts.filter((d) => d.scopeType === 'SITE' && d.siteId === site.id),
      machineryDepts.filter((d) => d.scopeType === 'PROJECT' && d.projectId === site.projectId),
      machineryDepts.filter((d) => d.scopeType === 'COMPANY'),
    ];
    const candidates = tiers.find((t) => t.length > 0) ?? [];
    if (candidates.length === 0) {
      throw new AppError(
        409,
        'MACHINERY_DEPT_NOT_CONFIGURED',
        'no active Machinery department covers the requested site',
      );
    }
    const candidateIds = new Set(candidates.map((c) => c.id));

    // Optional configured default — must itself resolve to a valid candidate.
    const settings = await tx.machineBookingSettings.findUnique({
      where: { companyId },
      select: { requestRoutingDepartmentId: true },
    });
    if (
      candidates.length > 1 &&
      settings?.requestRoutingDepartmentId !== undefined &&
      settings.requestRoutingDepartmentId !== null &&
      candidateIds.has(settings.requestRoutingDepartmentId)
    ) {
      return { machineryDepartmentId: settings.requestRoutingDepartmentId };
    }

    if (p.machineryDepartmentId !== undefined && p.machineryDepartmentId !== null) {
      if (!candidateIds.has(p.machineryDepartmentId)) {
        fail('machineryDepartmentId', 'is not a routed Machinery candidate for this site');
      }
      return { machineryDepartmentId: p.machineryDepartmentId };
    }
    const [only] = candidates;
    if (candidates.length === 1 && only !== undefined) {
      return { machineryDepartmentId: only.id };
    }
    throw new DetailedValidationError(
      'MACHINERY_DEPT_AMBIGUOUS',
      'multiple Machinery departments cover this site — resubmit with an explicit machineryDepartmentId from candidates',
      { candidates: candidates.map((c) => ({ id: c.id, code: c.code, name: c.name })) },
      400,
    );
  }

  // ------------------------------------------------------------------
  // Create — retry-safe via (companyId, idempotencyKey) + fingerprint.
  // ------------------------------------------------------------------
  async create(
    actor: ActorContext,
    companyId: string,
    input: RequestPayloadInput,
    idempotencyKey: string,
  ) {
    const { attachmentDocumentIds } = this.validatePayload(input);
    const employee = await this.requireEmployee(actor, companyId);
    await this.requireOp(actor, companyId, input.requestingDepartmentId, OP_REQUEST_CREATE);
    // The requester must be a CURRENT member of the requesting department —
    // an inherited/direct operation grant alone is not proof of membership.
    await this.requireMembership(companyId, employee.id, input.requestingDepartmentId);
    await this.assertApiSiteScope(actor, companyId, input.siteId);
    const fingerprint = fingerprintPayload({ ...input, attachmentDocumentIds });

    const replayOrConflict = async () => {
      // Post-rollback recovery: the row that won the race is re-read on a
      // fresh connection (a failed statement aborts the tx — queries inside
      // it are unsafe). Replay still revalidates fingerprint AND identity:
      // another principal's request is never returned.
      const winner = await this.prisma.machineRequest.findFirst({
        where: { companyId, idempotencyKey },
        select: { ...REQUEST_SELECT, idempotencyFingerprint: true },
      });
      if (
        winner !== null &&
        winner.idempotencyFingerprint === fingerprint &&
        winner.requesterPrincipalId === actor.actorId
      ) {
        return { request: await this.toDetail(this.prisma, companyId, winner), idempotent: true };
      }
      throw new MachineryIdempotencyConflictError();
    };

    try {
      return await this.prisma.$transaction(async (tx) => {
      const existing = await tx.machineRequest.findFirst({
        where: { companyId, idempotencyKey },
        select: { ...REQUEST_SELECT, idempotencyFingerprint: true },
      });
      if (existing !== null) {
        // Replay revalidates authority, identity, and payload fingerprint —
        // the op/membership/site checks above already ran live on this call.
        if (existing.idempotencyFingerprint !== fingerprint) {
          throw new MachineryIdempotencyConflictError();
        }
        if (existing.requesterPrincipalId !== actor.actorId) {
          throw new MachineryIdempotencyConflictError();
        }
        return { request: await this.toDetail(tx, companyId, existing), idempotent: true };
      }

      const site = await this.loadSite(tx, companyId, input.siteId);
      await this.loadRequestingDept(tx, companyId, input.requestingDepartmentId, site);
      await this.loadRefEmployee(tx, companyId, 'responsibleEmployeeId', input.responsibleEmployeeId);
      await this.loadRefEmployee(tx, companyId, 'supervisorEmployeeId', input.supervisorEmployeeId);
      await this.validateDocuments(tx, companyId, site, attachmentDocumentIds);
      const routing = await this.resolveRouting(tx, companyId, site, input);
      const { code } = await resolveSequenceCode(tx, companyId, 'MACHINE_REQUEST', undefined);

      const request = await tx.machineRequest.create({
          data: {
            companyId,
            code,
            siteId: site.id,
            projectId: site.projectId,
            headOfficeId: site.project.headOfficeId,
            requestingDepartmentId: input.requestingDepartmentId,
            machineryDepartmentId: routing.machineryDepartmentId,
            requesterEmployeeId: employee.id,
            requesterPrincipalId: actor.actorId,
            responsibleEmployeeId: input.responsibleEmployeeId ?? null,
            supervisorEmployeeId: input.supervisorEmployeeId ?? null,
            selectionMode: input.selectionMode,
            machineId: input.selectionMode === 'MACHINE' ? (input.machineId ?? null) : null,
            categoryId: input.selectionMode === 'CATEGORY' ? (input.categoryId ?? null) : null,
            workTitle: input.workTitle,
            workDescription: input.workDescription ?? null,
            purpose: input.purpose as never,
            purposeDetails: input.purpose === 'OTHER' ? (input.purposeDetails ?? null) : null,
            requestedStartAt: input.requestedStartAt,
            requestedEndAt: input.requestedEndAt,
            estimatedProductiveMinutes: input.estimatedProductiveMinutes ?? null,
            workZone: input.workZone ?? null,
            workBlock: input.workBlock ?? null,
            workFloor: input.workFloor ?? null,
            workLandmark: input.workLandmark ?? null,
            gpsLat: input.gpsLat ?? null,
            gpsLng: input.gpsLng ?? null,
            gpsAccuracyM: input.gpsAccuracyM ?? null,
            workQuantity: input.workQuantity ?? null,
            workQuantityUnit: input.workQuantityUnit ?? null,
            capacityRequirementJson: (input.capacityRequirement ?? Prisma.JsonNull) as never,
            attachmentRequirementJson: (input.attachmentRequirement ?? Prisma.JsonNull) as never,
            operatorRequired: input.operatorRequired ?? false,
            priority: (input.priority ?? 'NORMAL') as never,
            justification: input.justification ?? null,
            attachmentDocumentIds,
            remarks: input.remarks ?? null,
            status: 'DRAFT',
            idempotencyKey,
            idempotencyFingerprint: fingerprint,
          },
          select: REQUEST_SELECT,
        });
      // No P2002 catch inside the transaction: a failed statement aborts it —
      // recovery runs after rollback via replayOrConflict() below.
      await tx.machineRequestEvent.create({
        data: {
          companyId,
          requestId: request.id,
          headOfficeId: site.project.headOfficeId,
          actorPrincipalId: actor.actorId,
          action: 'CREATED',
          fromStatus: null,
          toStatus: 'DRAFT',
          payloadJson: {
            code: request.code,
            selectionMode: request.selectionMode,
            machineryDepartmentId: request.machineryDepartmentId,
          },
        },
      });
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_REQUEST_CREATED',
          entityType: 'MACHINE_REQUEST',
          entityId: request.id,
          statusAfter: 'DRAFT',
          metadata: { code: request.code },
        }) as never,
      });
      return { request: await this.toDetail(tx, companyId, request), idempotent: false };
      });
    } catch (e) {
      // Lost-create race: the winner committed between our pre-check and
      // insert; the tx rolled back, so re-read on a fresh connection.
      if ((e as { code?: string }).code === 'P2002') return replayOrConflict();
      throw e;
    }
  }

  // ------------------------------------------------------------------
  // Edit — DRAFT / CLARIFICATION_REQUIRED only, owner-only, version-guarded.
  // ------------------------------------------------------------------
  async update(
    actor: ActorContext,
    companyId: string,
    requestId: string,
    patch: RequestPatchInput,
    expectedVersion: number,
  ) {
    const employee = await this.requireEmployee(actor, companyId);

    return this.prisma.$transaction(async (tx) => {
      const current = await this.loadForUpdate(tx, companyId, requestId, actor, employee.id);
      // DRAFT edits freely; CLARIFICATION_REQUIRED stays editable while the
      // reviewer awaits an answer — every other state is frozen.
      if (current.status !== 'DRAFT' && current.status !== 'CLARIFICATION_REQUIRED') {
        throw new MachineryTransitionError(
          `a ${current.status} request may not be edited`,
        );
      }
      await this.requireOp(actor, companyId, current.requestingDepartmentId, OP_REQUEST_UPDATE);
      await this.requireMembership(companyId, employee.id, current.requestingDepartmentId, tx);

      // Merge: undefined = keep, null = clear, value = set.
      const merged: RequestPayloadInput = {
        siteId: patch.siteId ?? current.siteId,
        requestingDepartmentId:
          patch.requestingDepartmentId ?? current.requestingDepartmentId,
        selectionMode: patch.selectionMode ?? current.selectionMode,
        machineId: patch.machineId !== undefined ? patch.machineId : current.machineId,
        categoryId:
          patch.categoryId !== undefined ? patch.categoryId : current.categoryId,
        machineryDepartmentId:
          patch.machineryDepartmentId !== undefined
            ? (patch.machineryDepartmentId ?? undefined)
            : (patch.selectionMode ?? current.selectionMode) === 'CATEGORY'
              ? current.machineryDepartmentId
              : undefined,
        workTitle: patch.workTitle ?? current.workTitle,
        workDescription:
          patch.workDescription !== undefined ? patch.workDescription : current.workDescription,
        purpose: patch.purpose ?? current.purpose,
        purposeDetails:
          patch.purposeDetails !== undefined ? patch.purposeDetails : current.purposeDetails,
        requestedStartAt: patch.requestedStartAt ?? current.requestedStartAt,
        requestedEndAt: patch.requestedEndAt ?? current.requestedEndAt,
        estimatedProductiveMinutes:
          patch.estimatedProductiveMinutes !== undefined
            ? patch.estimatedProductiveMinutes
            : current.estimatedProductiveMinutes,
        workZone: patch.workZone !== undefined ? patch.workZone : current.workZone,
        workBlock: patch.workBlock !== undefined ? patch.workBlock : current.workBlock,
        workFloor: patch.workFloor !== undefined ? patch.workFloor : current.workFloor,
        workLandmark: patch.workLandmark !== undefined ? patch.workLandmark : current.workLandmark,
        gpsLat: patch.gpsLat !== undefined ? patch.gpsLat : this.dec(current.gpsLat),
        gpsLng: patch.gpsLng !== undefined ? patch.gpsLng : this.dec(current.gpsLng),
        gpsAccuracyM: patch.gpsAccuracyM !== undefined ? patch.gpsAccuracyM : this.dec(current.gpsAccuracyM),
        workQuantity: patch.workQuantity !== undefined ? patch.workQuantity : this.dec(current.workQuantity),
        workQuantityUnit:
          patch.workQuantityUnit !== undefined ? patch.workQuantityUnit : current.workQuantityUnit,
        capacityRequirement:
          patch.capacityRequirement !== undefined
            ? patch.capacityRequirement
            : (current.capacityRequirementJson as CapacityRequirement | null),
        attachmentRequirement:
          patch.attachmentRequirement !== undefined
            ? patch.attachmentRequirement
            : (current.attachmentRequirementJson as AttachmentRequirement | null),
        operatorRequired: patch.operatorRequired ?? current.operatorRequired,
        responsibleEmployeeId:
          patch.responsibleEmployeeId !== undefined
            ? patch.responsibleEmployeeId
            : current.responsibleEmployeeId,
        supervisorEmployeeId:
          patch.supervisorEmployeeId !== undefined
            ? patch.supervisorEmployeeId
            : current.supervisorEmployeeId,
        priority: patch.priority ?? current.priority,
        justification: patch.justification !== undefined ? patch.justification : current.justification,
        attachmentDocumentIds: patch.attachmentDocumentIds ?? current.attachmentDocumentIds,
        remarks: patch.remarks !== undefined ? patch.remarks : current.remarks,
      };
      const { attachmentDocumentIds } = this.validatePayload(merged);
      const site = await this.loadSite(tx, companyId, merged.siteId);
      await this.assertApiSiteScope(actor, companyId, merged.siteId);
      if (merged.requestingDepartmentId !== current.requestingDepartmentId) {
        // Re-anchor operation AND membership on the new department.
        await this.requireOp(actor, companyId, merged.requestingDepartmentId, OP_REQUEST_CREATE);
        await this.requireOp(actor, companyId, merged.requestingDepartmentId, OP_REQUEST_UPDATE);
        await this.requireMembership(
          companyId,
          employee.id,
          merged.requestingDepartmentId,
          tx,
        );
      }
      await this.loadRequestingDept(tx, companyId, merged.requestingDepartmentId, site);
      await this.loadRefEmployee(tx, companyId, 'responsibleEmployeeId', merged.responsibleEmployeeId);
      await this.loadRefEmployee(tx, companyId, 'supervisorEmployeeId', merged.supervisorEmployeeId);
      await this.validateDocuments(tx, companyId, site, attachmentDocumentIds);
      const routing = await this.resolveRouting(tx, companyId, site, {
        selectionMode: merged.selectionMode,
        machineId: merged.machineId,
        categoryId: merged.categoryId,
        machineryDepartmentId: merged.machineryDepartmentId,
      });

      const changed: Record<string, unknown> = {};
      const compare = (key: string, before: unknown, after: unknown) => {
        const b = before instanceof Date ? before.toISOString() : before;
        const a = after instanceof Date ? after.toISOString() : after;
        if (JSON.stringify(b ?? null) !== JSON.stringify(a ?? null)) {
          changed[key] = { before: b ?? null, after: a ?? null };
        }
      };
      const nextValues: Record<string, unknown> = {
        siteId: merged.siteId,
        projectId: site.projectId,
        headOfficeId: site.project.headOfficeId,
        requestingDepartmentId: merged.requestingDepartmentId,
        machineryDepartmentId: routing.machineryDepartmentId,
        selectionMode: merged.selectionMode,
        machineId: merged.selectionMode === 'MACHINE' ? (merged.machineId ?? null) : null,
        categoryId: merged.selectionMode === 'CATEGORY' ? (merged.categoryId ?? null) : null,
        workTitle: merged.workTitle,
        workDescription: merged.workDescription ?? null,
        purpose: merged.purpose,
        purposeDetails: merged.purpose === 'OTHER' ? (merged.purposeDetails ?? null) : null,
        requestedStartAt: merged.requestedStartAt,
        requestedEndAt: merged.requestedEndAt,
        estimatedProductiveMinutes: merged.estimatedProductiveMinutes ?? null,
        workZone: merged.workZone ?? null,
        workBlock: merged.workBlock ?? null,
        workFloor: merged.workFloor ?? null,
        workLandmark: merged.workLandmark ?? null,
        gpsLat: merged.gpsLat ?? null,
        gpsLng: merged.gpsLng ?? null,
        gpsAccuracyM: merged.gpsAccuracyM ?? null,
        workQuantity: merged.workQuantity ?? null,
        workQuantityUnit: merged.workQuantityUnit ?? null,
        capacityRequirementJson: merged.capacityRequirement ?? null,
        attachmentRequirementJson: merged.attachmentRequirement ?? null,
        operatorRequired: merged.operatorRequired ?? false,
        priority: merged.priority ?? 'NORMAL',
        justification: merged.justification ?? null,
        attachmentDocumentIds,
        remarks: merged.remarks ?? null,
      };
      for (const [k, v] of Object.entries(nextValues)) {
        compare(k, (current as unknown as Record<string, unknown>)[k], v);
      }

      const updated = await tx.machineRequest.updateMany({
        where: {
          id: requestId,
          companyId,
          version: expectedVersion,
          status: { in: ['DRAFT', 'CLARIFICATION_REQUIRED'] },
        },
        data: { ...nextValues, version: { increment: 1 } } as never,
      });
      if (updated.count === 0) {
        const latest = await tx.machineRequest.findFirst({
          where: { id: requestId, companyId },
          select: { status: true, version: true },
        });
        if (
          latest !== null &&
          latest.status !== 'DRAFT' &&
          latest.status !== 'CLARIFICATION_REQUIRED'
        ) {
          throw new MachineryTransitionError(`a ${latest.status} request may not be edited`);
        }
        throw new MachineryVersionConflictError();
      }
      await tx.machineRequestEvent.create({
        data: {
          companyId,
          requestId,
          headOfficeId: site.project.headOfficeId,
          actorPrincipalId: actor.actorId,
          action: 'UPDATED',
          fromStatus: current.status,
          toStatus: current.status,
          payloadJson: { changedFields: Object.keys(changed) },
        },
      });
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_REQUEST_UPDATED',
          entityType: 'MACHINE_REQUEST',
          entityId: requestId,
          statusBefore: current.status,
          statusAfter: current.status,
          changedFields: changed as never,
        }) as never,
      });
      const row = await tx.machineRequest.findFirstOrThrow({
        where: { id: requestId, companyId },
        select: REQUEST_SELECT,
      });
      return { request: await this.toDetail(tx, companyId, row) };
    });
  }

  // ------------------------------------------------------------------
  // Submit — guarded state change + event + audit + outbox, one tx.
  // ------------------------------------------------------------------
  async submit(
    actor: ActorContext,
    companyId: string,
    requestId: string,
    expectedVersion: number,
  ) {
    const employee = await this.requireEmployee(actor, companyId);
    return this.prisma.$transaction(async (tx) => {
      const current = await this.loadForUpdate(tx, companyId, requestId, actor, employee.id);
      await this.requireOp(actor, companyId, current.requestingDepartmentId, OP_REQUEST_SUBMIT);
      await this.requireMembership(companyId, employee.id, current.requestingDepartmentId, tx);
      await this.assertApiSiteScope(actor, companyId, current.siteId);
      if (current.status !== 'DRAFT') {
        // Replay after a lost response is a no-op re-read, not an error.
        if (current.status === 'SUBMITTED') {
          return { request: await this.toDetail(tx, companyId, current), replayed: true };
        }
        throw new MachineryTransitionError(`cannot submit a ${current.status} request`);
      }
      // Routing is re-derived at submission — departments, memberships, and
      // machine placement may have changed since the draft was created.
      const site = await this.loadSite(tx, companyId, current.siteId);
      const routing = await this.resolveRouting(tx, companyId, site, {
        selectionMode: current.selectionMode,
        machineId: current.machineId,
        categoryId: current.categoryId,
        machineryDepartmentId: current.machineryDepartmentId,
      });

      const now = new Date();
      const updated = await tx.machineRequest.updateMany({
        where: { id: requestId, companyId, version: expectedVersion, status: 'DRAFT' },
        data: {
          status: 'SUBMITTED',
          submittedAt: now,
          machineryDepartmentId: routing.machineryDepartmentId,
          version: { increment: 1 },
        },
      });
      if (updated.count === 0) {
        const latest = await tx.machineRequest.findFirst({
          where: { id: requestId, companyId },
          select: { status: true },
        });
        if (latest?.status === 'SUBMITTED') {
          const row = await tx.machineRequest.findFirstOrThrow({
            where: { id: requestId, companyId },
            select: REQUEST_SELECT,
          });
          return { request: await this.toDetail(tx, companyId, row), replayed: true };
        }
        throw new MachineryVersionConflictError();
      }

      await tx.machineRequestEvent.create({
        data: {
          companyId,
          requestId,
          headOfficeId: site.project.headOfficeId,
          actorPrincipalId: actor.actorId,
          action: 'SUBMITTED',
          fromStatus: 'DRAFT',
          toStatus: 'SUBMITTED',
          payloadJson: {
            code: current.code,
            machineryDepartmentId: routing.machineryDepartmentId,
            submittedAt: now.toISOString(),
          },
        },
      });
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_REQUEST_SUBMITTED',
          entityType: 'MACHINE_REQUEST',
          entityId: requestId,
          statusBefore: 'DRAFT',
          statusAfter: 'SUBMITTED',
          metadata: { code: current.code },
        }) as never,
      });

      const recipients = await this.reviewerPrincipals(tx, companyId, routing.machineryDepartmentId);
      await this.emitOutbox(tx, {
        companyId,
        eventType: 'MACHINE_REQUEST_SUBMITTED',
        aggregateId: requestId,
        eventKey: `mreq:${requestId}:submitted:${expectedVersion}`,
        payload: {
          recipientPrincipalIds: recipients.filter((pid) => pid !== actor.actorId),
          summary: {
            requestId,
            requestCode: current.code,
            siteId: current.siteId,
            machineryDepartmentId: routing.machineryDepartmentId,
            appPath: `/machinery-requests/${requestId}`,
          },
        },
      });
      const row = await tx.machineRequest.findFirstOrThrow({
        where: { id: requestId, companyId },
        select: REQUEST_SELECT,
      });
      return { request: await this.toDetail(tx, companyId, row), replayed: false };
    });
  }

  // ------------------------------------------------------------------
  // Cancel — requester cancels any pre-handover state; ACCEPTED releases
  // the live reservation in the SAME transaction so a cancelled request
  // can never retain an unintended live reservation (and vice versa).
  // ------------------------------------------------------------------
  async cancel(
    actor: ActorContext,
    companyId: string,
    requestId: string,
    expectedVersion: number,
    reason?: string,
  ) {
    const employee = await this.requireEmployee(actor, companyId);
    try {
      return await this.prisma.$transaction(async (tx) => {
      const current = await this.loadForUpdate(tx, companyId, requestId, actor, employee.id);
      await this.requireOp(actor, companyId, current.requestingDepartmentId, OP_REQUEST_CANCEL);
      await this.requireMembership(companyId, employee.id, current.requestingDepartmentId, tx);
      await this.assertApiSiteScope(actor, companyId, current.siteId);
      const cancellable = new Set<MachineRequestStatus>([
        'DRAFT',
        'SUBMITTED',
        'UNDER_REVIEW',
        'ON_HOLD',
        'CLARIFICATION_REQUIRED',
        'ALTERNATIVE_PROPOSED',
        'ACCEPTED',
      ]);
      if (!cancellable.has(current.status)) {
        if (current.status === 'CANCELLED') {
          return { request: await this.toDetail(tx, companyId, current), replayed: true };
        }
        throw new MachineryTransitionError(`cannot cancel a ${current.status} request`);
      }
      // After DRAFT, cancelling is a real decision — a meaningful reason is
      // required so counterparties see why capacity/work was withdrawn.
      if (current.status !== 'DRAFT' && (reason === undefined || reason.trim().length < 10)) {
        fail('reason', 'a cancellation reason of at least 10 characters is required after submission');
      }
      // An ACCEPTED request carries a live reservation — lock the machine
      // row (same FOR UPDATE ordering as safety/clearance write paths) and
      // release it inside this transaction.
      const liveAlloc =
        current.status === 'ACCEPTED'
          ? await tx.machineAllocation.findFirst({
              where: {
                companyId,
                requestId,
                status: { in: ['RESERVED', 'HANDED_OVER', 'IN_USE'] },
              },
              select: { id: true, code: true, machineId: true, status: true },
            })
          : null;
      if (liveAlloc !== null && liveAlloc.status !== 'RESERVED') {
        throw new AppError(
          409,
          'ALLOCATION_IN_CUSTODY',
          'the reservation is already in physical custody — use return/release paths',
        );
      }
      if (liveAlloc !== null) {
        await tx.$executeRaw`SELECT "id" FROM "Machine" WHERE "id" = ${liveAlloc.machineId}::uuid AND "companyId" = ${companyId}::uuid FOR UPDATE`;
      }

      const updated = await tx.machineRequest.updateMany({
        where: {
          id: requestId,
          companyId,
          version: expectedVersion,
          status: { in: [...cancellable] },
        },
        data: { status: 'CANCELLED', version: { increment: 1 } },
      });
      if (updated.count === 0) {
        const latest = await tx.machineRequest.findFirst({
          where: { id: requestId, companyId },
          select: { status: true },
        });
        if (latest?.status === 'CANCELLED') {
          const row = await tx.machineRequest.findFirstOrThrow({
            where: { id: requestId, companyId },
            select: REQUEST_SELECT,
          });
          return { request: await this.toDetail(tx, companyId, row), replayed: true };
        }
        throw new MachineryVersionConflictError();
      }
      // Supersede any still-pending alternative — terminal requests carry
      // no actionable proposals.
      await tx.machineRequestAlternative.updateMany({
        where: { companyId, requestId, status: 'PENDING' },
        data: { status: 'SUPERSEDED' },
      });
      if (liveAlloc !== null) {
        await tx.machineAllocation.updateMany({
          where: { id: liveAlloc.id, companyId, status: 'RESERVED' },
          data: { status: 'CANCELLED', version: { increment: 1 } },
        });
        await tx.machineAllocationEvent.create({
          data: {
            companyId,
            allocationId: liveAlloc.id,
            headOfficeId: current.headOfficeId,
            actorPrincipalId: actor.actorId,
            action: 'CANCELLED',
            fromStatus: 'RESERVED',
            toStatus: 'CANCELLED',
            payloadJson: {
              code: liveAlloc.code,
              via: 'REQUEST_CANCEL',
              requestCode: current.code,
            },
          },
        });
        await tx.auditLog.create({
          data: auditEntry(actor, {
            companyId,
            action: 'MACHINE_ALLOCATION_CANCELLED',
            entityType: 'MACHINE_ALLOCATION',
            entityId: liveAlloc.id,
            statusBefore: 'RESERVED',
            statusAfter: 'CANCELLED',
            metadata: { code: liveAlloc.code, requestCode: current.code },
          }) as never,
        });
      }
      await tx.machineRequestEvent.create({
        data: {
          companyId,
          requestId,
          headOfficeId: current.headOfficeId,
          actorPrincipalId: actor.actorId,
          action: 'CANCELLED',
          fromStatus: current.status,
          toStatus: 'CANCELLED',
          payloadJson: {
            code: current.code,
            ...(reason !== undefined && reason.trim().length > 0
              ? { reason: reason.trim() }
              : {}),
            ...(liveAlloc !== null ? { releasedAllocationCode: liveAlloc.code } : {}),
          },
        },
      });
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_REQUEST_CANCELLED',
          entityType: 'MACHINE_REQUEST',
          entityId: requestId,
          statusBefore: current.status,
          statusAfter: 'CANCELLED',
          metadata: { code: current.code },
        }) as never,
      });
      if (current.status !== 'DRAFT') {
        // Counterparties = current reviewers at the routed department.
        const recipients = await this.reviewerPrincipals(
          tx,
          companyId,
          current.machineryDepartmentId,
        );
        await this.emitOutbox(tx, {
          companyId,
          eventType: 'MACHINE_REQUEST_CANCELLED',
          aggregateId: requestId,
          eventKey: `mreq:${requestId}:cancelled:${expectedVersion}`,
          payload: {
            recipientPrincipalIds: recipients.filter((pid) => pid !== actor.actorId),
            summary: {
              requestId,
              requestCode: current.code,
              siteId: current.siteId,
              machineryDepartmentId: current.machineryDepartmentId,
              appPath: `/machinery-requests/${requestId}`,
            },
          },
        });
      }
      if (liveAlloc !== null) {
        await this.emitOutbox(tx, {
          companyId,
          eventType: 'MACHINE_ALLOCATION_CANCELLED',
          aggregateType: 'MACHINE_ALLOCATION',
          aggregateId: liveAlloc.id,
          eventKey: `malloc:${liveAlloc.id}:cancelled:${expectedVersion}`,
          payload: {
            recipientPrincipalIds: await this.counterpartyPrincipals(
              tx,
              companyId,
              current,
              actor.actorId,
            ),
            summary: {
              allocationId: liveAlloc.id,
              allocationCode: liveAlloc.code,
              requestId,
              requestCode: current.code,
              siteId: current.siteId,
              appPath: `/machinery-allocations/${liveAlloc.id}`,
            },
          },
        });
        await this.emitAvailabilityHint(tx, companyId, liveAlloc.machineId, current.siteId, current);
      }
      const row = await tx.machineRequest.findFirstOrThrow({
        where: { id: requestId, companyId },
        select: REQUEST_SELECT,
      });
      return { request: await this.toDetail(tx, companyId, row), replayed: false };
      });
    } catch (e) {
      this.mapConstraintError(e);
    }
  }

  /** M5 — system request expiry. Only unattended review-side states are
   *  eligible: SUBMITTED/UNDER_REVIEW await a Machinery decision, while
   *  ON_HOLD/CLARIFICATION_REQUIRED/ALTERNATIVE_PROPOSED have the ball in
   *  one side's court indefinitely. DRAFT is never expired (it is the
   *  requester's own working copy, nothing committed) and ACCEPTED never
   *  expires (it carries a live allocation — release paths own it).
   *  The guarded update races safely with acceptance/cancel/requester
   *  responses; a stale candidate just no-ops. */
  async systemExpire(
    companyId: string,
    requestId: string,
  ): Promise<{ expired: boolean }> {
    const actor: ActorContext = { actorId: SYSTEM_PRINCIPAL_ID, actorType: 'SYSTEM' };
    const expirable = new Set<MachineRequestStatus>([
      'SUBMITTED',
      'UNDER_REVIEW',
      'ON_HOLD',
      'CLARIFICATION_REQUIRED',
      'ALTERNATIVE_PROPOSED',
    ]);
    return this.prisma.$transaction(async (tx) => {
      const current = await tx.machineRequest.findFirst({
        where: { id: requestId, companyId },
        select: {
          id: true, code: true, status: true, siteId: true, headOfficeId: true,
          machineryDepartmentId: true, requestingDepartmentId: true,
          requesterPrincipalId: true,
        },
      });
      if (current === null || !expirable.has(current.status)) return { expired: false };
      // Never expire when a live allocation somehow exists — the guarded
      // status set above already excludes ACCEPTED, and there is no other
      // path to an allocation, but the invariant is re-checked cheaply.
      const liveAlloc = await tx.machineAllocation.findFirst({
        where: {
          companyId, requestId,
          status: { in: ['RESERVED', 'HANDED_OVER', 'IN_USE'] },
        },
        select: { id: true },
      });
      if (liveAlloc !== null) return { expired: false };
      const updated = await tx.machineRequest.updateMany({
        where: { id: requestId, companyId, status: { in: [...expirable] } },
        data: { status: 'EXPIRED', version: { increment: 1 } },
      });
      if (updated.count === 0) return { expired: false };
      await tx.machineRequestAlternative.updateMany({
        where: { companyId, requestId, status: 'PENDING' },
        data: { status: 'SUPERSEDED' },
      });
      await tx.machineRequestEvent.create({
        data: {
          companyId,
          requestId,
          headOfficeId: current.headOfficeId,
          actorPrincipalId: SYSTEM_PRINCIPAL_ID,
          action: 'EXPIRED',
          fromStatus: current.status,
          toStatus: 'EXPIRED',
          payloadJson: { code: current.code, via: 'AUTO_EXPIRE' },
        },
      });
      await tx.auditLog.create({
        data: auditEntry(actor, {
          companyId,
          action: 'MACHINE_REQUEST_EXPIRED',
          entityType: 'MACHINE_REQUEST',
          entityId: requestId,
          statusBefore: current.status,
          statusAfter: 'EXPIRED',
          metadata: { code: current.code },
        }) as never,
      });
      const recipients = await this.reviewerPrincipals(tx, companyId, current.machineryDepartmentId);
      const audience = [...new Set([current.requesterPrincipalId, ...recipients])];
      await this.emitOutbox(tx, {
        companyId,
        eventType: 'MACHINE_REQUEST_EXPIRED',
        aggregateId: requestId,
        eventKey: `mreq:${requestId}:expired`,
        payload: {
          recipientPrincipalIds: audience,
          summary: {
            requestId,
            requestCode: current.code,
            siteId: current.siteId,
            machineryDepartmentId: current.machineryDepartmentId,
            appPath: `/machinery-requests/${requestId}`,
          },
        },
      });
      return { expired: true };
    });
  }

  // ==================================================================
  // M3 — Machinery review: inbox, decision actions, alternatives,
  // acceptance pipeline. Every decision re-checks authority live, guards
  // on expectedVersion, and writes request event + audit + outbox
  // atomically. decisionBy ≠ requester on every reviewer path.
  // ==================================================================

  /** Reviewer-side load — 404 hides existence exactly like requester paths. */
  private async loadForReview(
    db: PrismaClient | Tx,
    companyId: string,
    requestId: string,
  ): Promise<RequestRow & { headOfficeId: string | null }> {
    const r = await db.machineRequest.findFirst({
      where: { id: requestId, companyId },
      select: { ...REQUEST_SELECT, headOfficeId: true },
    });
    if (r === null) throw new MachineryEntityNotFoundError('MACHINE_REQUEST');
    return r;
  }

  /** Reviewer decision authority: the operation must be effective at the
   *  routed Machinery department AND the decision-maker must not be the
   *  requester — unless the company self-approval policy authorizes this
   *  actor type for MACHINERY_BOOKING, live at decision time. API-permission
   *  scope must cover the request site. Returns the self-approval grant for
   *  audit enrichment when the decider is the requester (null otherwise). */
  private async assertDecisionAccess(
    actor: ActorContext,
    companyId: string,
    r: RequestRow,
    opKey: string,
  ): Promise<import('../policy/self-approval-service.js').SelfApprovalGrant | null> {
    await this.requireOp(actor, companyId, r.machineryDepartmentId, opKey);
    let grant: import('../policy/self-approval-service.js').SelfApprovalGrant | null = null;
    if (r.requesterPrincipalId === actor.actorId) {
      const err = new ForbiddenError(
        'SELF_DECISION_DENIED',
        'the requester cannot decide their own request',
      );
      if (this.selfApproval === undefined) throw err;
      grant = await this.selfApproval.enforceSelfApproval(
        this.prisma,
        actor,
        companyId,
        'MACHINERY_BOOKING',
        { projectId: r.projectId, siteId: r.siteId },
        err,
      );
    }
    await this.assertApiSiteScope(actor, companyId, r.siteId);
    return grant;
  }

  /** Guarded status transition with decision-idempotency replay. Returns
   *  {row, replayed}: replayed=true means the decision already committed
   *  under the same idempotency key — no second event/audit/outbox. */
  private async guardTransition(
    tx: Tx,
    companyId: string,
    requestId: string,
    expectedVersion: number,
    from: MachineRequestStatus[],
    to: MachineRequestStatus,
    decisionKey: string,
    extra?: Record<string, unknown>,
  ): Promise<{ row: RequestRow & { headOfficeId: string | null }; replayed: boolean }> {
    const updated = await tx.machineRequest.updateMany({
      where: { id: requestId, companyId, version: expectedVersion, status: { in: from } },
      data: { status: to, version: { increment: 1 }, decisionIdempotencyKey: decisionKey, ...extra } as never,
    });
    const fresh = async () =>
      tx.machineRequest.findFirstOrThrow({
        where: { id: requestId, companyId },
        select: { ...REQUEST_SELECT, headOfficeId: true },
      });
    if (updated.count === 1) return { row: await fresh(), replayed: false };
    const latest = await tx.machineRequest.findFirst({
      where: { id: requestId, companyId },
      select: { status: true, decisionIdempotencyKey: true },
    });
    // Same decision key replaying after a lost response → the committed
    // state answers; a different key is a real conflict.
    if (latest !== null && latest.status === to && latest.decisionIdempotencyKey === decisionKey) {
      return { row: await fresh(), replayed: true };
    }
    throw new MachineryVersionConflictError();
  }

  /** Append-only request event + audit entry for a decision transition. */
  private async decisionWrites(
    tx: Tx,
    actor: ActorContext,
    companyId: string,
    before: RequestRow & { headOfficeId: string | null },
    spec: {
      action: string;
      auditAction: string;
      toStatus: string;
      payload?: Record<string, unknown>;
    },
  ): Promise<void> {
    await tx.machineRequestEvent.create({
      data: {
        companyId,
        requestId: before.id,
        headOfficeId: before.headOfficeId,
        actorPrincipalId: actor.actorId,
        action: spec.action,
        fromStatus: before.status,
        toStatus: spec.toStatus,
        payloadJson: { code: before.code, ...(spec.payload ?? {}) },
      },
    });
    await tx.auditLog.create({
      data: auditEntry(actor, {
        companyId,
        action: spec.auditAction,
        entityType: 'MACHINE_REQUEST',
        entityId: before.id,
        statusBefore: before.status,
        statusAfter: spec.toStatus,
        metadata: { code: before.code },
      }) as never,
    });
  }

  /** Inbox — requests submitted to Machinery departments where the caller
   *  holds effective REQUEST_REVIEW. Drafts never appear. FCFS ordering
   *  on submittedAt with an id tie-breaker; authorization resolves before
   *  pagination through the batch evaluator (no N+1). */
  async listInbox(
    actor: ActorContext,
    companyId: string,
    filter: {
      departmentId?: string | undefined;
      siteId?: string | undefined;
      projectId?: string | undefined;
      status?: string | undefined;
      priority?: string | undefined;
      machineId?: string | undefined;
      categoryId?: string | undefined;
      submittedFrom?: Date | undefined;
      submittedTo?: Date | undefined;
      requestedFrom?: Date | undefined;
      requestedTo?: Date | undefined;
      cursor?: string | undefined;
      limit: number;
    },
  ) {
    await this.requireEmployee(actor, companyId);
    // Coverage: ACTIVE machinery departments where REQUEST_REVIEW is
    // effective — membership, leadership coverage, scoped/direct grants.
    const machineryDepts = await this.prisma.department.findMany({
      where: {
        companyId,
        status: 'ACTIVE',
        category: 'MACHINERY',
        ...(filter.departmentId !== undefined ? { id: filter.departmentId } : {}),
      },
      select: { id: true },
    });
    const covered = await this.ops.departmentsWhereOperationEffective(
      actor,
      companyId,
      OP_REQUEST_REVIEW,
      machineryDepts.map((d) => d.id),
    );
    if (filter.departmentId !== undefined && !covered.has(filter.departmentId)) {
      throw new ForbiddenError(
        'OPERATION_NOT_ASSIGNED',
        `operation ${OP_REQUEST_REVIEW} is not assigned at this department`,
      );
    }
    if (covered.size === 0) return { items: [], nextCursor: null };
    // Drafts must never appear as submitted work.
    if (filter.status === 'DRAFT') return { items: [], nextCursor: null };
    const where: Prisma.MachineRequestWhereInput = {
      companyId,
      machineryDepartmentId: { in: [...covered] },
      status: filter.status !== undefined
        ? (filter.status as never)
        : { not: 'DRAFT' },
      ...(filter.siteId !== undefined ? { siteId: filter.siteId } : {}),
      ...(filter.projectId !== undefined ? { projectId: filter.projectId } : {}),
      ...(filter.priority !== undefined ? { priority: filter.priority as never } : {}),
      ...(filter.machineId !== undefined ? { machineId: filter.machineId } : {}),
      ...(filter.categoryId !== undefined ? { categoryId: filter.categoryId } : {}),
      ...(filter.submittedFrom !== undefined || filter.submittedTo !== undefined
        ? {
            submittedAt: {
              ...(filter.submittedFrom !== undefined ? { gte: filter.submittedFrom } : {}),
              ...(filter.submittedTo !== undefined ? { lte: filter.submittedTo } : {}),
            },
          }
        : {}),
      ...(filter.requestedFrom !== undefined || filter.requestedTo !== undefined
        ? {
            AND: [
              ...(filter.requestedFrom !== undefined
                ? [{ requestedEndAt: { gt: filter.requestedFrom } }]
                : []),
              ...(filter.requestedTo !== undefined
                ? [{ requestedStartAt: { lt: filter.requestedTo } }]
                : []),
            ],
          }
        : {}),
      ...(filter.cursor !== undefined
        ? (() => {
            const c = decodeSubmittedCursor(filter.cursor ?? '');
            return {
              OR: [
                { submittedAt: { lt: c.submittedAt } },
                { submittedAt: c.submittedAt, id: { lt: c.id } },
              ],
            };
          })()
        : {}),
    };
    const rows = await this.prisma.machineRequest.findMany({
      where,
      orderBy: [{ submittedAt: 'desc' }, { id: 'desc' }],
      take: filter.limit + 1,
      select: REQUEST_SELECT,
    });
    const page = rows.slice(0, filter.limit);
    const lastOfPage = page[page.length - 1];
    return {
      items: await this.toSummaries(companyId, page),
      nextCursor:
        rows.length > filter.limit && lastOfPage !== undefined && lastOfPage.submittedAt !== null
          ? encodeSubmittedCursor(lastOfPage.submittedAt, lastOfPage.id)
          : null,
    };
  }

  // ------------------------------------------------------------------
  // Review actions — every one: live op check, self-decision denial,
  // expectedVersion + decision idempotency, event + audit (+ outbox).
  // ------------------------------------------------------------------

  /** SUBMITTED → UNDER_REVIEW. Optional explicit review-start. */
  async reviewStart(
    actor: ActorContext,
    companyId: string,
    requestId: string,
    expectedVersion: number,
    idempotencyKey: string,
  ) {
    await this.requireEmployee(actor, companyId);
    const r0 = await this.loadForReview(this.prisma, companyId, requestId);
    const selfGrant = await this.assertDecisionAccess(actor, companyId, r0, OP_REQUEST_REVIEW);
    return this.prisma.$transaction(async (tx) => {
      const key = `review-start:${idempotencyKey}`;
      const { row, replayed } = await this.guardTransition(
        tx, companyId, requestId, expectedVersion, ['SUBMITTED'], 'UNDER_REVIEW', key,
      );
      if (!replayed) {
        await this.decisionWrites(tx, actor, companyId, r0, {
          action: 'REVIEW_STARTED',
          auditAction: 'MACHINE_REQUEST_REVIEW_STARTED',
          toStatus: 'UNDER_REVIEW',
          payload: { ...this.sapPayload(selfGrant, r0.requesterPrincipalId) },
        });
      }
      return { request: await this.toDetail(tx, companyId, row), replayed };
    });
  }

  /** Any pre-ACCEPTED review state → REJECTED. reason≥10 required. */
  async reject(
    actor: ActorContext,
    companyId: string,
    requestId: string,
    input: { expectedVersion: number; reason: string; idempotencyKey: string },
  ) {
    if (input.reason.trim().length < 10) fail('reason', 'a rejection reason of at least 10 characters is required');
    await this.requireEmployee(actor, companyId);
    const r0 = await this.loadForReview(this.prisma, companyId, requestId);
    const selfGrant = await this.assertDecisionAccess(actor, companyId, r0, OP_REQUEST_REJECT);
    return this.prisma.$transaction(async (tx) => {
      const key = `reject:${input.idempotencyKey}`;
      const { row, replayed } = await this.guardTransition(
        tx, companyId, requestId, input.expectedVersion,
        ['SUBMITTED', 'UNDER_REVIEW', 'ON_HOLD', 'CLARIFICATION_REQUIRED', 'ALTERNATIVE_PROPOSED'],
        'REJECTED', key,
      );
      if (!replayed) {
        await tx.machineRequestAlternative.updateMany({
          where: { companyId, requestId, status: 'PENDING' },
          data: { status: 'SUPERSEDED' },
        });
        await this.decisionWrites(tx, actor, companyId, r0, {
          action: 'REJECTED',
          auditAction: 'MACHINE_REQUEST_REJECTED',
          toStatus: 'REJECTED',
          payload: { reason: input.reason.trim(), ...this.sapPayload(selfGrant, r0.requesterPrincipalId) },
        });
        const recipients = await this.requesterSidePrincipals(tx, companyId, r0, actor.actorId);
        await this.emitOutbox(tx, {
          companyId,
          eventType: 'MACHINE_REQUEST_REJECTED',
          aggregateId: requestId,
          eventKey: `mreq:${requestId}:rejected:${input.expectedVersion}`,
          payload: {
            recipientPrincipalIds: recipients,
            summary: this.requestSummary(r0, requestId),
            emails: this.decisionEmail(
              recipients,
              `Machinery request ${r0.code} was rejected`,
              `/machinery-requests/${requestId}`,
            ),
          },
        });
      }
      return { request: await this.toDetail(tx, companyId, row), replayed };
    });
  }

  /** SUBMITTED|UNDER_REVIEW → ON_HOLD. reason≥10 + reviewAt required. */
  async hold(
    actor: ActorContext,
    companyId: string,
    requestId: string,
    input: { expectedVersion: number; reason: string; reviewAt: Date; idempotencyKey: string },
  ) {
    if (input.reason.trim().length < 10) fail('reason', 'a hold reason of at least 10 characters is required');
    await this.requireEmployee(actor, companyId);
    const r0 = await this.loadForReview(this.prisma, companyId, requestId);
    const selfGrant = await this.assertDecisionAccess(actor, companyId, r0, OP_REQUEST_HOLD);
    return this.prisma.$transaction(async (tx) => {
      const key = `hold:${input.idempotencyKey}`;
      const { row, replayed } = await this.guardTransition(
        tx, companyId, requestId, input.expectedVersion,
        ['SUBMITTED', 'UNDER_REVIEW'], 'ON_HOLD', key,
      );
      if (!replayed) {
        await this.decisionWrites(tx, actor, companyId, r0, {
          action: 'ON_HOLD',
          auditAction: 'MACHINE_REQUEST_ON_HOLD',
          toStatus: 'ON_HOLD',
          payload: { reason: input.reason.trim(), reviewAt: input.reviewAt.toISOString(), ...this.sapPayload(selfGrant, r0.requesterPrincipalId) },
        });
        await this.notifyRequesterSide(tx, companyId, r0, actor, {
          eventType: 'MACHINE_REQUEST_ON_HOLD',
          eventKey: `mreq:${requestId}:on_hold:${input.expectedVersion}`,
        });
      }
      return { request: await this.toDetail(tx, companyId, row), replayed };
    });
  }

  /** ON_HOLD → UNDER_REVIEW. Resume before any acceptance. */
  async resume(
    actor: ActorContext,
    companyId: string,
    requestId: string,
    input: { expectedVersion: number; idempotencyKey: string },
  ) {
    await this.requireEmployee(actor, companyId);
    const r0 = await this.loadForReview(this.prisma, companyId, requestId);
    const selfGrant = await this.assertDecisionAccess(actor, companyId, r0, OP_REQUEST_RESUME);
    return this.prisma.$transaction(async (tx) => {
      const key = `resume:${input.idempotencyKey}`;
      const { row, replayed } = await this.guardTransition(
        tx, companyId, requestId, input.expectedVersion, ['ON_HOLD'], 'UNDER_REVIEW', key,
      );
      if (!replayed) {
        await this.decisionWrites(tx, actor, companyId, r0, {
          action: 'RESUMED',
          auditAction: 'MACHINE_REQUEST_RESUMED',
          toStatus: 'UNDER_REVIEW',
          payload: { ...this.sapPayload(selfGrant, r0.requesterPrincipalId) },
        });
        await this.notifyRequesterSide(tx, companyId, r0, actor, {
          eventType: 'MACHINE_REQUEST_RESUMED',
          eventKey: `mreq:${requestId}:resumed:${input.expectedVersion}`,
        });
      }
      return { request: await this.toDetail(tx, companyId, row), replayed };
    });
  }

  /** SUBMITTED|UNDER_REVIEW → CLARIFICATION_REQUIRED. question≥10. */
  async requestClarification(
    actor: ActorContext,
    companyId: string,
    requestId: string,
    input: { expectedVersion: number; question: string; idempotencyKey: string },
  ) {
    if (input.question.trim().length < 10) fail('question', 'a clarification question of at least 10 characters is required');
    await this.requireEmployee(actor, companyId);
    const r0 = await this.loadForReview(this.prisma, companyId, requestId);
    const selfGrant = await this.assertDecisionAccess(actor, companyId, r0, OP_CLARIFICATION_REQUEST);
    return this.prisma.$transaction(async (tx) => {
      const key = `clarify:${input.idempotencyKey}`;
      const { row, replayed } = await this.guardTransition(
        tx, companyId, requestId, input.expectedVersion,
        ['SUBMITTED', 'UNDER_REVIEW'], 'CLARIFICATION_REQUIRED', key,
      );
      if (!replayed) {
        await this.decisionWrites(tx, actor, companyId, r0, {
          action: 'CLARIFICATION_REQUIRED',
          auditAction: 'MACHINE_REQUEST_CLARIFICATION_REQUESTED',
          toStatus: 'CLARIFICATION_REQUIRED',
          payload: { question: input.question.trim(), ...this.sapPayload(selfGrant, r0.requesterPrincipalId) },
        });
        await this.notifyRequesterSide(tx, companyId, r0, actor, {
          eventType: 'MACHINE_REQUEST_CLARIFICATION_REQUIRED',
          eventKey: `mreq:${requestId}:clarification:${input.expectedVersion}`,
        });
      }
      return { request: await this.toDetail(tx, companyId, row), replayed };
    });
  }

  /** CLARIFICATION_REQUIRED → UNDER_REVIEW. Requester answers (owner +
   *  membership + CLARIFICATION_RESPOND op); optional evidence documents
   *  merge into the request's attachment set. */
  async respondClarification(
    actor: ActorContext,
    companyId: string,
    requestId: string,
    input: { expectedVersion: number; answer: string; attachmentDocumentIds?: string[] },
  ) {
    if (input.answer.trim().length < 1) fail('answer', 'a clarification answer is required');
    const employee = await this.requireEmployee(actor, companyId);
    return this.prisma.$transaction(async (tx) => {
      const current = await this.loadForUpdate(tx, companyId, requestId, actor, employee.id);
      if (current.status !== 'CLARIFICATION_REQUIRED') {
        // Replay after a lost response: the answer already committed.
        if (
          current.status === 'UNDER_REVIEW' &&
          current.decisionIdempotencyKey === `respond:${input.expectedVersion}`
        ) {
          return { request: await this.toDetail(tx, companyId, current), replayed: true };
        }
        throw new MachineryTransitionError(
          `a ${current.status} request is not awaiting clarification`,
        );
      }
      await this.requireOp(actor, companyId, current.requestingDepartmentId, OP_CLARIFICATION_RESPOND);
      await this.requireMembership(companyId, employee.id, current.requestingDepartmentId, tx);
      await this.assertApiSiteScope(actor, companyId, current.siteId);
      const site = await this.loadSite(tx, companyId, current.siteId);
      const extraDocs = [...new Set(input.attachmentDocumentIds ?? [])];
      if (extraDocs.length > 0) {
        await this.validateDocuments(tx, companyId, site, extraDocs);
      }
      const mergedDocs = [...new Set([...current.attachmentDocumentIds, ...extraDocs])];
      if (mergedDocs.length > MAX_ATTACHMENTS) {
        fail('attachmentDocumentIds', `supports at most ${MAX_ATTACHMENTS} documents`);
      }
      const { row, replayed } = await this.guardTransition(
        tx, companyId, requestId, input.expectedVersion,
        ['CLARIFICATION_REQUIRED'], 'UNDER_REVIEW', `respond:${input.expectedVersion}`,
        { attachmentDocumentIds: mergedDocs },
      );
      if (replayed) return { request: await this.toDetail(tx, companyId, row), replayed: true };
      await this.decisionWrites(tx, actor, companyId, current, {
        action: 'CLARIFICATION_ANSWERED',
        auditAction: 'MACHINE_REQUEST_CLARIFICATION_ANSWERED',
        toStatus: 'UNDER_REVIEW',
        payload: {
          answer: input.answer.trim(),
          ...(extraDocs.length > 0 ? { addedDocumentIds: extraDocs } : {}),
        },
      });
      // The reviewers waiting on this answer are the counterparties.
      const reviewers = await this.reviewerPrincipals(tx, companyId, current.machineryDepartmentId);
      await this.emitOutbox(tx, {
        companyId,
        eventType: 'MACHINE_REQUEST_CLARIFICATION_ANSWERED',
        aggregateId: requestId,
        eventKey: `mreq:${requestId}:clarification_answered:${input.expectedVersion}`,
        payload: {
          recipientPrincipalIds: reviewers.filter((pid) => pid !== actor.actorId),
          summary: this.requestSummary(current, requestId),
        },
      });
      return { request: await this.toDetail(tx, companyId, row), replayed: false };
    });
  }

  /** SUBMITTED|UNDER_REVIEW|ALTERNATIVE_PROPOSED → ALTERNATIVE_PROPOSED.
   *  Creates an immutable alternative row; a prior PENDING proposal is
   *  superseded (never edited) which invalidates earlier consent. */
  async proposeAlternative(
    actor: ActorContext,
    companyId: string,
    requestId: string,
    input: {
      expectedVersion: number;
      machineId?: string | undefined;
      proposedStartAt: Date;
      proposedEndAt: Date;
      requirementDelta?: AlternativeRequirementDelta | undefined;
      note: string;
      idempotencyKey: string;
    },
  ) {
    if (input.note.trim().length < 10) fail('note', 'an alternative note of at least 10 characters is required');
    if (input.proposedEndAt <= input.proposedStartAt) {
      fail('proposedEndAt', 'must be after proposedStartAt');
    }
    this.validateRequirementDelta(input.requirementDelta);
    await this.requireEmployee(actor, companyId);
    const r0 = await this.loadForReview(this.prisma, companyId, requestId);
    const selfGrant = await this.assertDecisionAccess(actor, companyId, r0, OP_ALTERNATIVE_PROPOSE);
    return this.prisma.$transaction(async (tx) => {
      const site = await this.loadSite(tx, companyId, r0.siteId);
      // A proposed machine must sit at the request site and belong to the
      // routed Machinery department (v1 same-site rule).
      if (input.machineId !== undefined) {
        const machine = await tx.machine.findFirst({
          where: { id: input.machineId, companyId },
          select: { id: true, siteId: true, departmentId: true },
        });
        if (machine === null) throw new MachineryEntityNotFoundError('MACHINE');
        if (machine.siteId !== site.id) {
          throw new AppError(409, 'CROSS_SITE_NOT_SUPPORTED', 'the proposed machine is not located at the request site');
        }
        if (machine.departmentId !== r0.machineryDepartmentId) {
          fail('machineId', 'the proposed machine must belong to the routed Machinery department');
        }
      }
      if (r0.machineId === null && input.machineId === undefined) {
        fail('machineId', 'an alternative on a category request must propose a machine');
      }
      const key = `alternative:${input.idempotencyKey}`;
      const { row, replayed } = await this.guardTransition(
        tx, companyId, requestId, input.expectedVersion,
        ['SUBMITTED', 'UNDER_REVIEW', 'ALTERNATIVE_PROPOSED'], 'ALTERNATIVE_PROPOSED', key,
      );
      if (!replayed) {
        // History-preserving supersession — the earlier PENDING row stays,
        // marked SUPERSEDED; its consent is void.
        await tx.machineRequestAlternative.updateMany({
          where: { companyId, requestId, status: 'PENDING' },
          data: { status: 'SUPERSEDED' },
        });
        const alt = await tx.machineRequestAlternative.create({
          data: {
            companyId,
            requestId,
            headOfficeId: r0.headOfficeId,
            machineId: input.machineId ?? null,
            proposedStartAt: input.proposedStartAt,
            proposedEndAt: input.proposedEndAt,
            requirementDeltaJson: (input.requirementDelta ?? Prisma.JsonNull) as never,
            note: input.note.trim(),
            proposedByPrincipalId: actor.actorId,
            status: 'PENDING',
          },
        });
        await this.decisionWrites(tx, actor, companyId, r0, {
          action: 'ALTERNATIVE_PROPOSED',
          auditAction: 'MACHINE_REQUEST_ALTERNATIVE_PROPOSED',
          toStatus: 'ALTERNATIVE_PROPOSED',
          payload: {
            alternativeId: alt.id,
            machineId: input.machineId ?? null,
            proposedStartAt: input.proposedStartAt.toISOString(),
            proposedEndAt: input.proposedEndAt.toISOString(),
            note: input.note.trim(),
            ...this.sapPayload(selfGrant, r0.requesterPrincipalId),
          },
        });
        await this.notifyRequesterSide(tx, companyId, r0, actor, {
          eventType: 'MACHINE_REQUEST_ALTERNATIVE_PROPOSED',
          eventKey: `mreq:${requestId}:alternative:${input.expectedVersion}`,
        });
      }
      return { request: await this.toDetail(tx, companyId, row), replayed };
    });
  }

  /** Requester consent on a reviewer proposal — binds the exact
   *  alternative id + its stored version and the request version.
   *  ACCEPTED runs the full acceptance pipeline on the proposed
   *  machine/interval; DECLINED returns the request to UNDER_REVIEW.
   *  Consent is not self-approval: the deciding reviewer recorded on the
   *  proposal is a different principal and the reservation is created
   *  under the proposal's authority. */
  async decideAlternative(
    actor: ActorContext,
    companyId: string,
    requestId: string,
    input: {
      alternativeId: string;
      expectedVersion: number;
      decision: 'ACCEPTED' | 'DECLINED';
      note?: string | undefined;
      idempotencyKey: string;
    },
  ) {
    const employee = await this.requireEmployee(actor, companyId);
    try {
      return await this.prisma.$transaction(async (tx) => {
      const current = await this.loadForUpdate(tx, companyId, requestId, actor, employee.id);
      if (current.status !== 'ALTERNATIVE_PROPOSED') {
        // Replay after a lost response under the same decision key.
        const expectedKey =
          input.decision === 'ACCEPTED'
            ? `alt-accept:${input.idempotencyKey}`
            : `altdecide:${input.idempotencyKey}`;
        if (
          (current.status === 'UNDER_REVIEW' || current.status === 'ACCEPTED') &&
          current.decisionIdempotencyKey === expectedKey
        ) {
          const allocation = await tx.machineAllocation.findFirst({
            where: { companyId, requestId },
            orderBy: { createdAt: 'desc' },
          });
          return {
            request: await this.toDetail(tx, companyId, current),
            allocation: allocation === null ? null : this.allocationSummary(allocation),
            replayed: true,
          };
        }
        throw new MachineryTransitionError(
          `a ${current.status} request has no pending alternative`,
        );
      }
      await this.requireOp(actor, companyId, current.requestingDepartmentId, OP_ALTERNATIVE_ACCEPT);
      await this.requireMembership(companyId, employee.id, current.requestingDepartmentId, tx);
      await this.assertApiSiteScope(actor, companyId, current.siteId);
      const alt = await tx.machineRequestAlternative.findFirst({
        where: { id: input.alternativeId, companyId, requestId },
      });
      // Consent binds the EXACT row: a superseded/declined alternative is
      // never acceptable — obsolete consent does not carry forward.
      if (alt?.status !== 'PENDING') {
        throw new MachineryVersionConflictError();
      }
      if (input.decision === 'DECLINED') {
        await tx.machineRequestAlternative.updateMany({
          where: { id: alt.id, companyId, status: 'PENDING' },
          data: { status: 'DECLINED' },
        });
        const { row } = await this.guardTransition(
          tx, companyId, requestId, input.expectedVersion,
          ['ALTERNATIVE_PROPOSED'], 'UNDER_REVIEW', `altdecide:${input.idempotencyKey}`,
        );
        await this.decisionWrites(tx, actor, companyId, current, {
          action: 'ALTERNATIVE_DECLINED',
          auditAction: 'MACHINE_REQUEST_ALTERNATIVE_DECLINED',
          toStatus: 'UNDER_REVIEW',
          payload: {
            alternativeId: alt.id,
            alternativeVersion: alt.version,
            ...(input.note !== undefined ? { note: input.note.trim() } : {}),
          },
        });
        const reviewers = await this.reviewerPrincipals(tx, companyId, current.machineryDepartmentId);
        await this.emitOutbox(tx, {
          companyId,
          eventType: 'MACHINE_REQUEST_ALTERNATIVE_DECIDED',
          aggregateId: requestId,
          eventKey: `mreq:${requestId}:alternative_decided:${input.expectedVersion}`,
          payload: {
            recipientPrincipalIds: reviewers.filter((pid) => pid !== actor.actorId),
            summary: this.requestSummary(current, requestId),
          },
        });
        return { request: await this.toDetail(tx, companyId, row), replayed: false };
      }
      // ACCEPTED — the full §12.3 pipeline on the proposed slot. A slot
      // that evaporated since proposal fails 409 without any allocation
      // or false consent.
      return this.runAcceptance(tx, actor, companyId, current, {
        decidedMachineId: alt.machineId ?? current.machineId,
        decidedStartAt: alt.proposedStartAt,
        decidedEndAt: alt.proposedEndAt,
        requirementDelta:
          (alt.requirementDeltaJson as AlternativeRequirementDelta | null) ?? undefined,
        alternativeId: alt.id,
        alternativeVersion: alt.version,
        decisionKey: `alt-accept:${input.idempotencyKey}`,
        expectedVersion: input.expectedVersion,
        consentedByRequester: true,
        note: input.note,
      });
      });
    } catch (e) {
      return this.mapAcceptanceError(e, companyId, requestId, {
        alternativeId: input.alternativeId,
      });
    }
  }

  /** Ordinary acceptance — reviewer (or PI/PD via leadership coverage)
   *  accepts the request AS REQUESTED: no machine/interval/requirement
   *  change (material changes go through the alternative flow). One
   *  transaction: request → ACCEPTED + RESERVED allocation + events +
   *  audit + outbox; the exclusion constraints are the final arbiter. */
  async accept(
    actor: ActorContext,
    companyId: string,
    requestId: string,
    input: {
      expectedVersion: number;
      machineId?: string | undefined;
      approvedStartAt?: Date | undefined;
      approvedEndAt?: Date | undefined;
      operatorEmployeeId?: string | undefined;
      bufferBeforeMinutes?: number | undefined;
      bufferAfterMinutes?: number | undefined;
      note?: string | undefined;
      idempotencyKey: string;
    },
  ) {
    await this.requireEmployee(actor, companyId);
    const r0 = await this.loadForReview(this.prisma, companyId, requestId);
    const selfGrant = await this.assertDecisionAccess(actor, companyId, r0, OP_REQUEST_ACCEPT);
    // Ordinary acceptance takes the request as-is — a differing machine or
    // interval is a material change that MUST go through alternatives.
    if (
      input.approvedStartAt !== undefined &&
      input.approvedStartAt.getTime() !== r0.requestedStartAt.getTime()
    ) {
      fail('approvedStartAt', 'differs from the requested start — propose an alternative instead');
    }
    if (
      input.approvedEndAt !== undefined &&
      input.approvedEndAt.getTime() !== r0.requestedEndAt.getTime()
    ) {
      fail('approvedEndAt', 'differs from the requested end — propose an alternative instead');
    }
    if (
      input.machineId !== undefined &&
      r0.machineId !== null &&
      input.machineId !== r0.machineId
    ) {
      fail('machineId', 'differs from the requested machine — propose an alternative instead');
    }
    if (input.operatorEmployeeId !== undefined) {
      await this.requireOp(actor, companyId, r0.machineryDepartmentId, OP_OPERATOR_ASSIGN);
    }
    try {
      return await this.prisma.$transaction(async (tx) =>
        this.runAcceptance(tx, actor, companyId, r0, {
          decidedMachineId: r0.machineId ?? input.machineId ?? null,
          decidedStartAt: r0.requestedStartAt,
          decidedEndAt: r0.requestedEndAt,
          operatorEmployeeId: input.operatorEmployeeId,
          bufferBeforeMinutes: input.bufferBeforeMinutes,
          bufferAfterMinutes: input.bufferAfterMinutes,
          decisionKey: `accept:${input.idempotencyKey}`,
          expectedVersion: input.expectedVersion,
          consentedByRequester: false,
          note: input.note,
          selfApprovalEnrichment: this.sapPayload(selfGrant, r0.requesterPrincipalId),
        }),
      );
    } catch (e) {
      return this.mapAcceptanceError(e, companyId, requestId, {
        machineId: r0.machineId ?? input.machineId,
        operatorEmployeeId: input.operatorEmployeeId,
        decidedStartAt: r0.requestedStartAt,
        decidedEndAt: r0.requestedEndAt,
        bufferBeforeMinutes: input.bufferBeforeMinutes,
        bufferAfterMinutes: input.bufferAfterMinutes,
      });
    }
  }

  // ------------------------------------------------------------------
  // Acceptance pipeline — §12.3, shared by ordinary accept and
  // requester-consented alternative acceptance.
  // ------------------------------------------------------------------
  private async runAcceptance(
    tx: Tx,
    actor: ActorContext,
    companyId: string,
    request: RequestRow & { headOfficeId: string | null },
    decided: {
      decidedMachineId: string | null;
      decidedStartAt: Date;
      decidedEndAt: Date;
      requirementDelta?: AlternativeRequirementDelta | undefined;
      alternativeId?: string | undefined;
      alternativeVersion?: number | undefined;
      operatorEmployeeId?: string | undefined;
      bufferBeforeMinutes?: number | undefined;
      bufferAfterMinutes?: number | undefined;
      decisionKey: string;
      expectedVersion: number;
      consentedByRequester: boolean;
      note?: string | undefined;
      selfApprovalEnrichment?: Record<string, unknown> | undefined;
    },
  ) {
    if (this.gates === undefined) {
      throw new AppError(500, 'MACHINERY_NOT_CONFIGURED', 'acceptance gates are not wired');
    }
    if (decided.decidedMachineId === null) {
      fail('machineId', 'a machine must be selected to accept this request');
    }
    const machineId = decided.decidedMachineId;
    // Serialize against safety-hold apply / defect auto-hold / clearance
    // writes — the repository's proven strategy: the machine row lock
    // (FOR UPDATE), identical ordering to B1/B3 write paths.
    await tx.$executeRaw`SELECT "id" FROM "Machine" WHERE "id" = ${machineId}::uuid AND "companyId" = ${companyId}::uuid FOR UPDATE`;

    // M6 closure block — concurrency-safe by construction: the probe runs
    // INSIDE the same machine-row lock that review acceptance takes when
    // clearing the block, so no acceptance can slip past a pending review
    // and no review acceptance can race a new booking onto the machine.
    // The probe keys on the two independent truths directly: physically
    // returned (returnConfirmedAt set) but work not yet accepted
    // (workAcceptedAt null). Allocations still in live custody are governed
    // by the overlap/custody constraints instead — a RESERVED or IN_USE
    // allocation never false-triggers this block. Legacy allocations
    // (workReportRequired=false) never appear here at all.
    const reviewBlocking = await tx.machineAllocation.findFirst({
      where: {
        companyId,
        machineId,
        workReportRequired: true,
        returnConfirmedAt: { not: null },
        workAcceptedAt: null,
      },
      select: { id: true, code: true, completionReviewStatus: true },
    });
    if (reviewBlocking !== null) {
      throw new AppError(
        409,
        'MACHINE_AWAITING_REVIEW_CLOSURE',
        `the machine was physically returned but job closure review is still outstanding on ${reviewBlocking.code} — the machine is not bookable until the requesting side accepts the completion report`,
      );
    }

    // --- guarded request transition -----------------------------------
    const fromStates: MachineRequestStatus[] = decided.consentedByRequester
      ? ['ALTERNATIVE_PROPOSED']
      : ['SUBMITTED', 'UNDER_REVIEW'];
    const { row, replayed } = await this.guardTransition(
      tx, companyId, request.id, decided.expectedVersion, fromStates, 'ACCEPTED',
      decided.decisionKey,
      {
        decidedMachineId: machineId,
        decidedStartAt: decided.decidedStartAt,
        decidedEndAt: decided.decidedEndAt,
      },
    );
    if (replayed) {
      const allocation = await tx.machineAllocation.findFirst({
        where: { companyId, requestId: request.id },
        orderBy: { createdAt: 'desc' },
      });
      return {
        request: await this.toDetail(tx, companyId, row),
        allocation: allocation === null ? null : this.allocationSummary(allocation),
        replayed: true,
      };
    }

    // --- requester/dept revalidation at decision time -------------------
    const requesterEmp = await tx.employee.findFirst({
      where: { id: request.requesterEmployeeId, companyId },
      select: { id: true, status: true },
    });
    if (requesterEmp?.status !== 'ACTIVE') {
      throw new AppError(409, 'REQUESTER_NOT_ACTIVE', 'the requester is no longer an active employee');
    }
    const now = new Date();
    const member = await tx.departmentMembership.count({
      where: {
        companyId,
        employeeId: request.requesterEmployeeId,
        departmentId: request.requestingDepartmentId,
        startedAt: { lte: now },
        OR: [{ endedAt: null }, { endedAt: { gt: now } }],
      },
    });
    if (member === 0) {
      throw new AppError(409, 'REQUESTER_MEMBERSHIP_ENDED', 'the requester is no longer a member of the requesting department');
    }
    const site = await this.loadSite(tx, companyId, request.siteId);
    await this.loadRequestingDept(tx, companyId, request.requestingDepartmentId, site);

    // --- machine revalidation ------------------------------------------
    const machine = await tx.machine.findFirst({
      where: { id: machineId, companyId },
      select: {
        id: true, code: true, siteId: true, departmentId: true, categoryId: true,
        status: true, registerState: true, subcategory: true,
        manufacturer: true, model: true,
        capacityValue: true, capacityUnit: true, specifications: true,
        hasHourMeter: true, hasOdometer: true,
      },
    });
    if (machine === null) throw new MachineryEntityNotFoundError('MACHINE');
    if (machine.siteId !== site.id) {
      throw new AppError(409, 'CROSS_SITE_NOT_SUPPORTED', 'the decided machine is not located at the request site');
    }
    if (machine.departmentId !== request.machineryDepartmentId) {
      throw new AppError(409, 'MACHINE_BACKING_DEPT_INVALID', 'the decided machine does not belong to the routed Machinery department');
    }
    if (machine.status !== 'REGISTERED' || machine.registerState !== 'ACTIVE_ENTRY') {
      throw new AppError(409, 'MACHINE_NOT_ACTIVE', 'the decided machine is not an active register entry');
    }
    // Category-mode: the decided machine must satisfy the requested
    // category; requirement deltas merge over the request payload.
    if (request.selectionMode === 'CATEGORY' && machine.categoryId !== request.categoryId) {
      fail('machineId', 'the decided machine does not match the requested category');
    }

    // --- suitability against requirements -------------------------------
    const mergedCapacity = (decided.requirementDelta?.capacityRequirement ??
      (request.capacityRequirementJson as CapacityRequirement | null));
    if (mergedCapacity !== null) {
      const mv = machine.capacityValue === null ? null : Number(machine.capacityValue);
      const mu = machine.capacityUnit;
      if (mv === null || mu === null) {
        fail('capacityRequirement', 'the decided machine does not declare a capacity — the requirement cannot be verified');
      }
      if (mu.trim().toUpperCase() !== mergedCapacity.capacityUnit.trim().toUpperCase()) {
        fail('capacityRequirement', `the decided machine capacity unit (${mu}) does not match the requirement (${mergedCapacity.capacityUnit})`);
      }
      if (mv < mergedCapacity.capacityValue) {
        fail('capacityRequirement', 'the decided machine capacity is below the requirement');
      }
    }
    // Attachment requirements: verifiable only when the machine declares
    // a supported list; unverifiable declarations are decision advisories.
    const mergedAttachments = (decided.requirementDelta?.attachmentRequirement ??
      (request.attachmentRequirementJson as AttachmentRequirement | null));
    const specAttachments = (machine.specifications as { attachments?: unknown } | null)
      ?.attachments;
    if (mergedAttachments !== null && Array.isArray(specAttachments)) {
      const supported = new Set(
        specAttachments.map((a) => String(a).trim().toUpperCase()),
      );
      for (const item of mergedAttachments.items) {
        if (!supported.has(item.attachmentTypeKey.trim().toUpperCase())) {
          fail('attachmentRequirement', `attachment '${item.attachmentTypeKey}' is not declared on the decided machine`);
        }
      }
    }

    // --- B3 readiness through its service contract -----------------------
    const readiness = await this.gates.readiness.evaluateReadiness(companyId, machineId, now, tx);
    if (readiness.state !== 'READY' && readiness.state !== 'READY_WITH_ADVISORY') {
      throw new DetailedValidationError(
        'MACHINE_NOT_READY',
        `machine readiness is ${readiness.state} — acceptance blocked`,
        {
          state: readiness.state,
          blockers: readiness.blockers.map((b) => b.code),
          configurationGaps: readiness.configurationGaps.map((g) => g.code),
        },
        409,
      );
    }
    // Open maintenance episode — one consistent rule: non-requestable,
    // blocks acceptance (advisory-only in readiness output).
    const openEpisodes = await tx.machineMaintenanceEpisode.count({
      where: { companyId, machineId, status: { in: ['OPEN', 'REPAIR_IN_PROGRESS', 'REPAIR_EVIDENCE_SUBMITTED'] } },
    });
    if (openEpisodes > 0) {
      throw new AppError(409, 'MAINTENANCE_EPISODE_OPEN', `${openEpisodes} maintenance episode(s) are open — the machine is not requestable`);
    }

    // --- forward evidence validity across the approved interval ---------
    const forward = await this.gates.readiness.evaluateForwardValidity(
      companyId, machine, decided.decidedEndAt, tx,
    );
    if (forward.expiring.length > 0) {
      throw new DetailedValidationError(
        'EVIDENCE_EXPIRES_IN_WINDOW',
        'mandatory evidence expires inside the approved interval',
        { codes: forward.expiring.map((e) => e.code), items: forward.expiring },
        409,
      );
    }

    // --- operator --------------------------------------------------------
    const operatorRequired =
      decided.requirementDelta?.operatorRequired ?? request.operatorRequired;
    let operatorState: 'NONE_REQUIRED' | 'REQUIRED_UNASSIGNED' | 'ASSIGNED' =
      operatorRequired ? 'REQUIRED_UNASSIGNED' : 'NONE_REQUIRED';
    if (decided.operatorEmployeeId !== undefined) {
      const opEmp = await tx.employee.findFirst({
        where: { id: decided.operatorEmployeeId, companyId, status: 'ACTIVE' },
        select: { id: true },
      });
      if (opEmp === null) fail('operatorEmployeeId', 'unknown or inactive employee');
      const evalResult = await this.gates.competency.evaluate(
        companyId,
        decided.operatorEmployeeId,
        'OPERATOR',
        {
          categoryId: machine.categoryId,
          machineTypeKey: machine.subcategory,
          manufacturer: machine.manufacturer,
          model: machine.model,
        },
      );
      if (evalResult.status !== 'VERIFIED') {
        throw new DetailedValidationError(
          'OPERATOR_NOT_QUALIFIED',
          'the assigned operator is not qualified for this machine',
          { status: evalResult.status, reason: evalResult.reason },
          409,
        );
      }
      // Operator evidence validity across the approved interval —
      // applicability validUntil and the backing document expiry.
      if (evalResult.validUntil !== null && new Date(evalResult.validUntil) < decided.decidedEndAt) {
        throw new DetailedValidationError(
          'EVIDENCE_EXPIRES_IN_WINDOW',
          'operator qualification expires inside the approved interval',
          { codes: ['OPERATOR_QUALIFICATION_EXPIRES_IN_WINDOW'], items: [{ code: 'OPERATOR_QUALIFICATION_EXPIRES_IN_WINDOW', detail: `applicability valid until ${evalResult.validUntil}`, validUntil: evalResult.validUntil }] },
          409,
        );
      }
      if (evalResult.applicabilityId !== null) {
        const applicability = await tx.machineCompetencyApplicability.findFirst({
          where: { id: evalResult.applicabilityId, companyId },
          select: { employeeDocument: { select: { expiryDate: true } } },
        });
        const docExpiry = applicability?.employeeDocument.expiryDate ?? null;
        if (docExpiry !== null && docExpiry < decided.decidedEndAt) {
          throw new DetailedValidationError(
            'EVIDENCE_EXPIRES_IN_WINDOW',
            'operator qualification document expires inside the approved interval',
            { codes: ['OPERATOR_DOCUMENT_EXPIRES_IN_WINDOW'], items: [{ code: 'OPERATOR_DOCUMENT_EXPIRES_IN_WINDOW', detail: `backing document expires ${docExpiry.toISOString()}`, validUntil: docExpiry.toISOString() }] },
            409,
          );
        }
      }
      operatorState = 'ASSIGNED';
    }

    // --- buffers + effective range ---------------------------------------
    const settings = await tx.machineBookingSettings.findUnique({
      where: { companyId },
      select: {
        bufferBeforeMinutes: true, bufferAfterMinutes: true,
        workEvidenceRequired: true, workEvidencePolicyJson: true, workEvidenceEnabledAt: true,
      },
    });
    const checkBuffer = (v: number | undefined, fallback: number, field: string): number => {
      const out = v ?? fallback;
      if (!Number.isInteger(out) || out < 0 || out > 720) {
        fail(field, 'must be an integer between 0 and 720 minutes');
      }
      return out;
    };
    const bufferBefore = checkBuffer(decided.bufferBeforeMinutes, settings?.bufferBeforeMinutes ?? 15, 'bufferBeforeMinutes');
    const bufferAfter = checkBuffer(decided.bufferAfterMinutes, settings?.bufferAfterMinutes ?? 15, 'bufferAfterMinutes');
    const effectiveStartAt = new Date(decided.decidedStartAt.getTime() - bufferBefore * 60000);
    const effectiveEndAt = new Date(decided.decidedEndAt.getTime() + bufferAfter * 60000);

    // --- M6 evidence-policy pinning --------------------------------------
    // Per-company enablement: workEvidenceRequired pins the resolved policy
    // verbatim onto the allocation. Legacy companies (flag off) create
    // allocations with workReportRequired=false — M4 release semantics are
    // byte-for-byte unchanged for them. A malformed configured template
    // fails acceptance CLOSED (resolveEvidencePolicy throws).
    const workEvidenceEnabled = settings?.workEvidenceRequired === true;
    const pinnedPolicy = workEvidenceEnabled
      ? resolveEvidencePolicy(settings.workEvidencePolicyJson, {
          hasHourMeter: machine.hasHourMeter === true,
          hasOdometer: machine.hasOdometer === true,
        })
      : null;

    // --- the reservation — exclusion constraints are the final arbiter ---
    const { code } = await resolveSequenceCode(tx, companyId, 'MACHINE_ALLOCATION', undefined);
    // No catch here: a failed insert aborts the transaction — the conflict
    // lookup and error mapping run post-rollback in the caller's catch.
    const allocation = await tx.machineAllocation.create({
      data: {
        companyId,
        code,
        requestId: request.id,
        alternativeId: decided.alternativeId ?? null,
        headOfficeId: request.headOfficeId,
        machineId,
        siteId: site.id,
        projectId: site.projectId,
        requestingDepartmentId: request.requestingDepartmentId,
        machineryDepartmentId: request.machineryDepartmentId,
        reservedStartAt: decided.decidedStartAt,
        reservedEndAt: decided.decidedEndAt,
        bufferBeforeMinutes: bufferBefore,
        bufferAfterMinutes: bufferAfter,
        effectiveStartAt,
        effectiveEndAt,
        operatorEmployeeId: decided.operatorEmployeeId ?? null,
        operatorState,
        approvedByPrincipalId: actor.actorId,
        approvedAt: now,
        status: 'RESERVED',
        decisionIdempotencyKey: decided.decisionKey,
        ...(pinnedPolicy !== null
          ? {
              workReportRequired: true,
              // NONE until a completion report is submitted — the review
              // lifecycle starts at submission, not at reservation.
              completionReviewStatus: 'NONE',
              evidencePolicyPinnedJson: pinnedPolicy as never,
            }
          : {}),
      },
    });
    // Alternative consent lands only when the reservation exists.
    if (decided.alternativeId !== undefined) {
      await tx.machineRequestAlternative.updateMany({
        where: { id: decided.alternativeId, companyId, status: 'PENDING' },
        data: { status: 'ACCEPTED' },
      });
    }
    await tx.machineRequestAlternative.updateMany({
      where: { companyId, requestId: request.id, status: 'PENDING' },
      data: { status: 'SUPERSEDED' },
    });

    // --- append-only history + audit + outbox ---------------------------
    await tx.machineRequestEvent.create({
      data: {
        companyId,
        requestId: request.id,
        headOfficeId: request.headOfficeId,
        actorPrincipalId: actor.actorId,
        action: 'ACCEPTED',
        fromStatus: request.status,
        toStatus: 'ACCEPTED',
        payloadJson: {
          code: request.code,
          allocationId: allocation.id,
          allocationCode: allocation.code,
          decidedMachineId: machineId,
          decidedStartAt: decided.decidedStartAt.toISOString(),
          decidedEndAt: decided.decidedEndAt.toISOString(),
          bufferBeforeMinutes: bufferBefore,
          bufferAfterMinutes: bufferAfter,
          operatorState,
          ...(decided.alternativeId !== undefined
            ? { alternativeId: decided.alternativeId, alternativeVersion: decided.alternativeVersion, consentedByRequester: true }
            : {}),
          ...(forward.advisoryExpiring.length > 0
            ? { advisoryExpiring: forward.advisoryExpiring.map((e) => e.code) }
            : {}),
          ...(decided.note !== undefined ? { note: decided.note.trim() } : {}),
          ...(decided.selfApprovalEnrichment ?? {}),
        },
      },
    });
    await tx.machineAllocationEvent.create({
      data: {
        companyId,
        allocationId: allocation.id,
        headOfficeId: request.headOfficeId,
        actorPrincipalId: actor.actorId,
        action: 'RESERVED',
        fromStatus: null,
        toStatus: 'RESERVED',
        payloadJson: {
          code: allocation.code,
          requestId: request.id,
          requestCode: request.code,
          reservedStartAt: decided.decidedStartAt.toISOString(),
          reservedEndAt: decided.decidedEndAt.toISOString(),
          effectiveStartAt: effectiveStartAt.toISOString(),
          effectiveEndAt: effectiveEndAt.toISOString(),
          operatorState,
        },
      },
    });
    await tx.auditLog.create({
      data: auditEntry(actor, {
        companyId,
        action: 'MACHINE_REQUEST_ACCEPTED',
        entityType: 'MACHINE_REQUEST',
        entityId: request.id,
        statusBefore: request.status,
        statusAfter: 'ACCEPTED',
        metadata: { code: request.code, allocationCode: allocation.code },
      }) as never,
    });
    await tx.auditLog.create({
      data: auditEntry(actor, {
        companyId,
        action: 'MACHINE_ALLOCATION_RESERVED',
        entityType: 'MACHINE_ALLOCATION',
        entityId: allocation.id,
        statusAfter: 'RESERVED',
        metadata: { code: allocation.code, requestCode: request.code, machineId },
      }) as never,
    });

    // Recipients: requester side + operator + reviewers/PI-PD at the
    // routed dept — resolved live, deduped, safe summary payload.
    const counterparties = await this.counterpartyPrincipals(tx, companyId, request, actor.actorId, decided.operatorEmployeeId);
    await this.emitOutbox(tx, {
      companyId,
      eventType: 'MACHINE_REQUEST_ACCEPTED',
      aggregateId: request.id,
      eventKey: `mreq:${request.id}:accepted:${decided.expectedVersion}`,
      payload: {
        recipientPrincipalIds: counterparties,
        summary: {
          ...this.requestSummary(request, request.id),
          allocationId: allocation.id,
          allocationCode: allocation.code,
          machineId,
          machineCode: machine.code,
          appPath: `/machinery-allocations/${allocation.id}`,
        },
        emails: this.decisionEmail(
          counterparties,
          `Machinery request ${request.code} was accepted`,
          `/machinery-requests/${request.id}`,
        ),
      },
    });
    await this.emitAvailabilityHint(tx, companyId, machineId, site.id, request);
    return {
      request: await this.toDetail(tx, companyId, row),
      allocation: this.allocationSummary(allocation),
      replayed: false,
    };
  }

  // ------------------------------------------------------------------
  // Reads
  // ------------------------------------------------------------------
  async get(actor: ActorContext, companyId: string, requestId: string) {
    const r = await this.prisma.machineRequest.findFirst({
      where: { id: requestId, companyId },
      select: REQUEST_SELECT,
    });
    if (r === null) throw new MachineryEntityNotFoundError('MACHINE_REQUEST');
    if (!(await this.canRead(actor, companyId, r))) {
      throw new MachineryEntityNotFoundError('MACHINE_REQUEST');
    }
    return { request: await this.toDetail(this.prisma, companyId, r) };
  }

  async history(actor: ActorContext, companyId: string, requestId: string) {
    const r = await this.prisma.machineRequest.findFirst({
      where: { id: requestId, companyId },
      select: { ...REQUEST_SELECT, headOfficeId: true },
    });
    if (r === null) throw new MachineryEntityNotFoundError('MACHINE_REQUEST');
    if (!(await this.canRead(actor, companyId, r))) {
      throw new MachineryEntityNotFoundError('MACHINE_REQUEST');
    }
    const events = await this.prisma.machineRequestEvent.findMany({
      where: { companyId, requestId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        action: true,
        fromStatus: true,
        toStatus: true,
        payloadJson: true,
        actorPrincipalId: true,
        createdAt: true,
      },
    });
    // Redact actor identity to a code-free safe label — history shows WHAT
    // happened; the principal id stays internal.
    const actorIds = [...new Set(events.flatMap((e) => (e.actorPrincipalId === null ? [] : [e.actorPrincipalId])))];
    const actors = actorIds.length === 0
      ? []
      : await this.prisma.employee.findMany({
          where: { companyId, principalId: { in: actorIds } },
          select: { principalId: true, employeeCode: true, displayName: true },
        });
    const actorBy = new Map(actors.map((a) => [a.principalId, a]));
    const machineIds = [r.machineId, r.decidedMachineId].filter(
      (id): id is string => id !== null,
    );
    const machineBy = await this.loadMachinesById(this.prisma, companyId, machineIds);
    return {
      request: {
        ...this.toSummary(r),
        machine: r.machineId !== null ? (machineBy.get(r.machineId) ?? null) : null,
        decidedMachine:
          r.decidedMachineId !== null ? (machineBy.get(r.decidedMachineId) ?? null) : null,
      },
      events: events.map((e) => ({
        id: e.id,
        action: e.action,
        fromStatus: e.fromStatus,
        toStatus: e.toStatus,
        payload: e.payloadJson,
        actor:
          e.actorPrincipalId !== null ? (actorBy.get(e.actorPrincipalId) ?? null) : null,
        createdAt: e.createdAt.toISOString(),
      })),
    };
  }

  /** Requester's own tracking list — ownership anchored, no dept op needed
   *  beyond the portal gate (you always see your own submissions). */
  async listMine(
    actor: ActorContext,
    companyId: string,
    filter: { status?: string | undefined; siteId?: string | undefined; cursor?: string | undefined; limit: number },
  ) {
    const rows = await this.prisma.machineRequest.findMany({
      where: {
        companyId,
        requesterPrincipalId: actor.actorId,
        ...(filter.status !== undefined ? { status: filter.status as never } : {}),
        ...(filter.siteId !== undefined ? { siteId: filter.siteId } : {}),
        ...(filter.cursor !== undefined
          ? (() => {
              const c = decodeRequestCursor(filter.cursor ?? '');
              return {
                OR: [
                  { createdAt: { lt: c.createdAt } },
                  { createdAt: c.createdAt, id: { lt: c.id } },
                ],
              };
            })()
          : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: filter.limit + 1,
      select: REQUEST_SELECT,
    });
    const page = rows.slice(0, filter.limit);
    const lastOfPage = page[page.length - 1];
    return {
      items: await this.toSummaries(companyId, page),
      nextCursor:
        rows.length > filter.limit && lastOfPage !== undefined
          ? encodeRequestCursor(lastOfPage.createdAt, lastOfPage.id)
          : null,
    };
  }

  /** Department queue — requires effective REQUEST_VIEW at that dept. */
  async listDepartment(
    actor: ActorContext,
    companyId: string,
    departmentId: string,
    filter: { status?: string | undefined; siteId?: string | undefined; cursor?: string | undefined; limit: number },
  ) {
    await this.requireEmployee(actor, companyId);
    await this.requireOp(actor, companyId, departmentId, OP_REQUEST_VIEW);
    const dept = await this.prisma.department.findFirst({
      where: { id: departmentId, companyId, status: 'ACTIVE' },
      select: { id: true },
    });
    if (dept === null) throw new MachineryEntityNotFoundError('DEPARTMENT');
    const rows = await this.prisma.machineRequest.findMany({
      where: {
        companyId,
        requestingDepartmentId: departmentId,
        ...(filter.status !== undefined ? { status: filter.status as never } : {}),
        ...(filter.siteId !== undefined ? { siteId: filter.siteId } : {}),
        ...(filter.cursor !== undefined
          ? (() => {
              const c = decodeRequestCursor(filter.cursor ?? '');
              return {
                OR: [
                  { createdAt: { lt: c.createdAt } },
                  { createdAt: c.createdAt, id: { lt: c.id } },
                ],
              };
            })()
          : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: filter.limit + 1,
      select: REQUEST_SELECT,
    });
    const page = rows.slice(0, filter.limit);
    const lastOfPage = page[page.length - 1];
    return {
      items: await this.toSummaries(companyId, page),
      nextCursor:
        rows.length > filter.limit && lastOfPage !== undefined
          ? encodeRequestCursor(lastOfPage.createdAt, lastOfPage.id)
          : null,
    };
  }

  // ------------------------------------------------------------------
  // Internals
  // ------------------------------------------------------------------

  /** Safe summary fields shared by every request outbox payload. */
  private requestSummary(r: RequestRow, requestId: string): Record<string, string> {
    return {
      requestId,
      requestCode: r.code,
      siteId: r.siteId,
      machineryDepartmentId: r.machineryDepartmentId,
      appPath: `/machinery-requests/${requestId}`,
    };
  }

  /** Requester-side principals: requester + responsible + supervisor —
   *  resolved live (inactive/absent principals drop out). */
  private async requesterSidePrincipals(
    tx: Tx,
    companyId: string,
    r: RequestRow,
    excludePrincipalId?: string,
  ): Promise<string[]> {
    const empIds = [r.requesterEmployeeId, r.responsibleEmployeeId, r.supervisorEmployeeId]
      .filter((x): x is string => x !== null);
    const emps = await tx.employee.findMany({
      where: { companyId, id: { in: empIds }, status: 'ACTIVE' },
      select: { principalId: true },
    });
    const out = new Set<string>();
    for (const e of emps) {
      if (e.principalId !== null && e.principalId !== excludePrincipalId) out.add(e.principalId);
    }
    return [...out];
  }

  /** All counterparties of a decision: requester side + reviewers at the
   *  routed Machinery department + the assigned operator — deduped. */
  private async counterpartyPrincipals(
    tx: Tx,
    companyId: string,
    r: RequestRow,
    excludePrincipalId: string,
    operatorEmployeeId?: string,
  ): Promise<string[]> {
    const [requesterSide, reviewers] = await Promise.all([
      this.requesterSidePrincipals(tx, companyId, r, excludePrincipalId),
      this.reviewerPrincipals(tx, companyId, r.machineryDepartmentId),
    ]);
    const out = new Set([...requesterSide, ...reviewers]);
    if (operatorEmployeeId !== undefined) {
      const op = await tx.employee.findFirst({
        where: { id: operatorEmployeeId, companyId, status: 'ACTIVE' },
        select: { principalId: true },
      });
      if (op !== null && op.principalId !== null) out.add(op.principalId);
    }
    out.delete(excludePrincipalId);
    return [...out];
  }

  /** Email intents for email-flagged events — safe subject/body, codes
   *  only, deep link via appPath. */
  private decisionEmail(
    recipients: string[],
    subject: string,
    appPath: string,
  ): Record<string, { subject: string; bodyText: string; appPath: string }> {
    return Object.fromEntries(
      recipients.map((pid) => [pid, { subject, bodyText: subject, appPath }]),
    );
  }

  /** Emit a requester-side lifecycle notification (hold/resume/
   *  clarification/alternative proposed) — matrix: inbox + realtime,
   *  NO email. */
  private async notifyRequesterSide(
    tx: Tx,
    companyId: string,
    r: RequestRow,
    actor: ActorContext,
    ev: { eventType: string; eventKey: string },
  ): Promise<void> {
    const recipients = await this.requesterSidePrincipals(tx, companyId, r, actor.actorId);
    await this.emitOutbox(tx, {
      companyId,
      eventType: ev.eventType,
      aggregateId: r.id,
      eventKey: ev.eventKey,
      payload: {
        recipientPrincipalIds: recipients,
        summary: this.requestSummary(r, r.id),
      },
    });
  }

  /** Availability hint — mavail:{machineId}:changed. Recipients are
   *  principals with effective SCHEDULE_VIEW at the machinery and
   *  requesting departments (bounded, live-resolved); the payload carries
   *  machine/site ids ONLY — no request details. */
  private async emitAvailabilityHint(
    tx: Tx,
    companyId: string,
    machineId: string,
    siteId: string,
    request: RequestRow,
  ): Promise<void> {
    const recipients = await this.scheduleViewerPrincipals(tx, companyId, request);
    if (recipients.length === 0) return;
    await this.emitOutbox(tx, {
      companyId,
      eventType: 'MACHINE_AVAILABILITY_CHANGED',
      aggregateType: 'MACHINE_AVAILABILITY',
      aggregateId: machineId,
      eventKey: `mavail:${machineId}:changed:${randomUUID()}`,
      payload: {
        recipientPrincipalIds: recipients,
        summary: { machineId, siteId, appPath: `/machines/${machineId}/schedule` },
      },
    });
  }

  /** Bounded schedule-view audience: ACTIVE members of machinery +
   *  requesting departments covered by effective MACHINERY_SCHEDULE_VIEW. */
  private async scheduleViewerPrincipals(
    tx: Tx,
    companyId: string,
    request: RequestRow,
  ): Promise<string[]> {
    const deptIds = [request.machineryDepartmentId, request.requestingDepartmentId];
    if (deptIds.length === 0) return [];
    const now = new Date();
    const members = await tx.departmentMembership.findMany({
      where: {
        companyId,
        departmentId: { in: deptIds },
        startedAt: { lte: now },
        OR: [{ endedAt: null }, { endedAt: { gt: now } }],
      },
      select: { employee: { select: { id: true, principalId: true, status: true } } },
    });
    const out: string[] = [];
    for (const deptId of deptIds) {
      for (const m of members) {
        if (m.employee.status !== 'ACTIVE' || m.employee.principalId === null) continue;
        const ops = await this.ops.effectiveOperationsAtDepartment(companyId, m.employee.id, deptId);
        if (ops.includes(OP_SCHEDULE_VIEW)) out.push(m.employee.principalId);
      }
    }
    return [...new Set(out)];
  }

  /** Acceptance-path error mapping — exclusion/custody violations surface
   *  post-rollback as safe 409s with a diagnostic conflict row. */
  private async mapAcceptanceError(
    e: unknown,
    companyId: string,
    requestId: string,
    ctx: {
      alternativeId?: string | undefined;
      machineId?: string | null | undefined;
      operatorEmployeeId?: string | undefined;
      decidedStartAt?: Date | undefined;
      decidedEndAt?: Date | undefined;
      bufferBeforeMinutes?: number | undefined;
      bufferAfterMinutes?: number | undefined;
    },
  ): Promise<never> {
    if (e instanceof AppError) throw e;
    const msg = e instanceof Error ? e.message : String(e);
    const code = (e as { code?: string }).code;
    if (code === '23P01' || msg.includes('exclusion constraint')) {
      let machineId = ctx.machineId ?? null;
      let start = ctx.decidedStartAt;
      let end = ctx.decidedEndAt;
      if (ctx.alternativeId !== undefined) {
        const alt = await this.prisma.machineRequestAlternative.findFirst({
          where: { id: ctx.alternativeId, companyId },
          select: { machineId: true, proposedStartAt: true, proposedEndAt: true },
        });
        if (alt !== null) {
          machineId = alt.machineId ?? machineId;
          start = alt.proposedStartAt;
          end = alt.proposedEndAt;
        }
      }
      if (machineId === null || start === undefined || end === undefined) {
        const r = await this.prisma.machineRequest.findFirst({
          where: { id: requestId, companyId },
          select: { machineId: true, requestedStartAt: true, requestedEndAt: true },
        });
        machineId = machineId ?? r?.machineId ?? null;
        start = start ?? r?.requestedStartAt;
        end = end ?? r?.requestedEndAt;
      }
      if (start === undefined || end === undefined) {
        throw new AppError(409, 'MACHINE_SLOT_CONFLICT', 'the slot is no longer available');
      }
      const settings = await this.prisma.machineBookingSettings.findUnique({
        where: { companyId },
        select: { bufferBeforeMinutes: true, bufferAfterMinutes: true },
      });
      const effStart = new Date(
        start.getTime() -
          (ctx.bufferBeforeMinutes ?? settings?.bufferBeforeMinutes ?? 15) * 60000,
      );
      const effEnd = new Date(
        end.getTime() +
          (ctx.bufferAfterMinutes ?? settings?.bufferAfterMinutes ?? 15) * 60000,
      );
      throw await this.slotConflictError(
        companyId,
        machineId,
        ctx.operatorEmployeeId,
        effStart,
        effEnd,
      );
    }
    this.mapConstraintError(e);
  }

  /** Map raw driver errors AFTER rollback to safe 409s — exclusion and
   *  custody constraint names resolve to domain codes; detail lookups run
   *  post-rollback on a fresh connection. */
  private mapConstraintError(e: unknown): never {
    if (e instanceof AppError) throw e;
    const msg = e instanceof Error ? e.message : String(e);
    const code = (e as { code?: string }).code;
    if (code === '23P01' || msg.includes('exclusion constraint')) {
      if (msg.includes('operator_no_overlap')) {
        throw new AppError(409, 'OPERATOR_SLOT_CONFLICT', 'the assigned operator already holds an overlapping reservation');
      }
      throw new AppError(409, 'MACHINE_SLOT_CONFLICT', 'the machine already holds an overlapping reservation in that window');
    }
    if (code === '23505' && msg.includes('custody')) {
      throw new AppError(409, 'PREVIOUS_ALLOCATION_IN_CUSTODY', 'an earlier allocation still holds custody');
    }
    throw e;
  }

  /**
   * M7 — refreshed safe availability for conflict responses: the machine's
   *  occupancy over the seven days following the requested start, projected
   *  to the SAFE tier (state + exact UTC interval only — never allocation
   *  codes, departments, people, work titles). Bounded; clients should
   *  refetch GET /machinery/schedule/week for the full picture, but a
   *  conflicted reviewer can re-plan immediately from this envelope.
   */
  private async refreshedSafeAvailability(
    companyId: string,
    machineId: string,
    from: Date,
  ): Promise<{ intervals: { state: string; startUtc: string; endUtc: string | null }[]; windowEndUtc: string; hint: string }> {
    const windowEnd = new Date(from.getTime() + 7 * 24 * 3600 * 1000);
    const rows = await this.prisma.machineAllocation.findMany({
      where: {
        companyId,
        machineId,
        OR: [
          {
            status: { in: ['RESERVED', 'HANDED_OVER', 'IN_USE'] as MachineAllocationStatus[] },
            effectiveStartAt: { lt: windowEnd },
            effectiveEndAt: { gt: from },
          },
          { status: { in: ['HANDED_OVER', 'IN_USE'] as MachineAllocationStatus[] } },
          { workReportRequired: true, returnConfirmedAt: { not: null }, workAcceptedAt: null },
        ],
      },
      select: {
        status: true,
        effectiveStartAt: true,
        effectiveEndAt: true,
        handoverAt: true,
        returnedAt: true,
        returnConfirmedAt: true,
        workReportRequired: true,
        workAcceptedAt: true,
      },
      orderBy: [{ effectiveStartAt: 'asc' }],
      take: 25,
    });
    const now = new Date();
    const intervals = rows.map((a) => {
      const returnConfirmedAt = a.returnConfirmedAt;
      const reviewPending =
        a.workReportRequired && returnConfirmedAt !== null && a.workAcceptedAt === null;
      if (reviewPending && a.status !== 'HANDED_OVER' && a.status !== 'IN_USE') {
        return {
          state: 'awaiting_requester_review',
          startUtc: returnConfirmedAt.toISOString(),
          endUtc: null,
        };
      }
      if (a.status === 'HANDED_OVER' || a.status === 'IN_USE') {
        const awaitingConfirm = a.returnedAt !== null;
        const overdue = a.effectiveEndAt < now && !awaitingConfirm;
        return {
          state: awaitingConfirm
            ? 'awaiting_return_confirmation'
            : overdue
              ? 'overdue'
              : a.status === 'HANDED_OVER'
                ? 'handed_over'
                : 'in_use',
          startUtc: (a.handoverAt ?? a.effectiveStartAt).toISOString(),
          endUtc: awaitingConfirm || overdue ? null : a.effectiveEndAt.toISOString(),
        };
      }
      return {
        state: 'reserved',
        startUtc: a.effectiveStartAt.toISOString(),
        endUtc: a.effectiveEndAt.toISOString(),
      };
    });
    return {
      intervals,
      windowEndUtc: windowEnd.toISOString(),
      hint: 'planning truth at response time — refetch GET /machinery/schedule/week before choosing a replacement slot; acceptance revalidates everything',
    };
  }

  /** Post-rollback conflict detail: the overlapping reservation — code and
   *  interval ONLY (error privacy: never work title, purpose, requester). */
  private async slotConflictError(
    companyId: string,
    machineId: string | null,
    operatorEmployeeId: string | undefined,
    effectiveStartAt: Date,
    effectiveEndAt: Date,
  ): Promise<AppError> {
    if (machineId === null) {
      return new AppError(409, 'MACHINE_SLOT_CONFLICT', 'the slot is no longer available');
    }
    const live: MachineAllocationStatus[] = ['RESERVED', 'HANDED_OVER', 'IN_USE'];
    const overlap = {
      effectiveStartAt: { lt: effectiveEndAt },
      effectiveEndAt: { gt: effectiveStartAt },
      status: { in: live },
    };
    const machineHit = await this.prisma.machineAllocation.findFirst({
      where: { companyId, machineId, ...overlap },
      select: { code: true, effectiveStartAt: true, effectiveEndAt: true },
    });
    if (machineHit !== null) {
      return new DetailedValidationError(
        'MACHINE_SLOT_CONFLICT',
        'the machine already holds an overlapping reservation in that window',
        {
          conflictingAllocationCode: machineHit.code,
          from: machineHit.effectiveStartAt.toISOString(),
          to: machineHit.effectiveEndAt.toISOString(),
          refreshedAvailability: await this.refreshedSafeAvailability(
            companyId,
            machineId,
            effectiveStartAt,
          ),
        },
        409,
      );
    }
    if (operatorEmployeeId !== undefined) {
      const opHit = await this.prisma.machineAllocation.findFirst({
        where: { companyId, operatorEmployeeId, ...overlap },
        select: { code: true, effectiveStartAt: true, effectiveEndAt: true },
      });
      if (opHit !== null) {
        return new DetailedValidationError(
          'OPERATOR_SLOT_CONFLICT',
          'the assigned operator already holds an overlapping reservation',
          {
            conflictingAllocationCode: opHit.code,
            from: opHit.effectiveStartAt.toISOString(),
            to: opHit.effectiveEndAt.toISOString(),
            refreshedAvailability: await this.refreshedSafeAvailability(
              companyId,
              machineId,
              effectiveStartAt,
            ),
          },
          409,
        );
      }
    }
    return new AppError(409, 'MACHINE_SLOT_CONFLICT', 'the slot is no longer available');
  }

  /** Safe allocation summary — reservation truth without request detail. */
  private allocationSummary(a: {
    id: string; code: string; machineId: string; siteId: string;
    requestId: string | null; alternativeId: string | null;
    reservedStartAt: Date; reservedEndAt: Date;
    bufferBeforeMinutes: number; bufferAfterMinutes: number;
    effectiveStartAt: Date; effectiveEndAt: Date;
    operatorEmployeeId: string | null;
    operatorState: string; status: string; version: number;
    createdAt: Date; updatedAt: Date;
  }) {
    return {
      id: a.id,
      code: a.code,
      machineId: a.machineId,
      siteId: a.siteId,
      requestId: a.requestId,
      alternativeId: a.alternativeId,
      reservedStartAt: a.reservedStartAt.toISOString(),
      reservedEndAt: a.reservedEndAt.toISOString(),
      bufferBeforeMinutes: a.bufferBeforeMinutes,
      bufferAfterMinutes: a.bufferAfterMinutes,
      effectiveStartAt: a.effectiveStartAt.toISOString(),
      effectiveEndAt: a.effectiveEndAt.toISOString(),
      operatorEmployeeId: a.operatorEmployeeId,
      operatorState: a.operatorState,
      operatorPending: a.operatorState === 'REQUIRED_UNASSIGNED',
      status: a.status,
      version: a.version,
      createdAt: a.createdAt.toISOString(),
      updatedAt: a.updatedAt.toISOString(),
    };
  }

  private validateRequirementDelta(d: AlternativeRequirementDelta | undefined): void {
    if (d === undefined) return;
    if (d.capacityRequirement !== undefined && d.capacityRequirement !== null) {
      const c = d.capacityRequirement;
      if (!(c.capacityValue > 0)) fail('requirementDelta.capacityRequirement.capacityValue', 'must be positive');
      if (typeof c.capacityUnit !== 'string' || c.capacityUnit.trim().length === 0) {
        fail('requirementDelta.capacityRequirement.capacityUnit', 'is required');
      }
    }
    if (d.attachmentRequirement !== undefined && d.attachmentRequirement !== null) {
      const seen = new Set<string>();
      for (const item of d.attachmentRequirement.items) {
        if (typeof item.attachmentTypeKey !== 'string' || item.attachmentTypeKey.trim().length === 0) {
          fail('requirementDelta.attachmentRequirement.items[].attachmentTypeKey', 'is required');
        }
        if (!Number.isInteger(item.count) || item.count <= 0) {
          fail('requirementDelta.attachmentRequirement.items[].count', 'must be a positive integer');
        }
        const key = item.attachmentTypeKey.trim();
        if (seen.has(key)) fail('requirementDelta.attachmentRequirement.items', 'duplicate attachment type');
        seen.add(key);
      }
    }
  }

  private dec(v: { toNumber?: () => number } | null): number | null {
    return v === null ? null : typeof v.toNumber === 'function' ? v.toNumber() : Number(v);
  }

  /** Owner-only load for mutation paths — 404 hides existence. */
  private async loadForUpdate(
    tx: Tx,
    companyId: string,
    requestId: string,
    actor: ActorContext,
    employeeId: string,
  ): Promise<RequestRow & { headOfficeId: string | null }> {
    const r = await tx.machineRequest.findFirst({
      where: { id: requestId, companyId },
      select: { ...REQUEST_SELECT, headOfficeId: true },
    });
    if (r === null) throw new MachineryEntityNotFoundError('MACHINE_REQUEST');
    if (r.requesterPrincipalId !== actor.actorId || r.requesterEmployeeId !== employeeId) {
      // Mutations are owner-only in M2 — no delegate policy exists yet.
      throw new ForbiddenError(
        'REQUEST_NOT_OWNER',
        'only the requester may change this request',
      );
    }
    return r;
  }

  /** Currently eligible reviewers at the routed Machinery department:
   *  ACTIVE employees whose effective operations at that dept include
   *  MACHINERY_REQUEST_REVIEW. Candidates are dept members plus employees
   *  holding project-leadership role scopes covering the dept's scope —
   *  both resolve through the same evaluator, so disables, ended
   *  memberships, and suspensions take effect at emit time. */
  private async reviewerPrincipals(
    tx: Tx,
    companyId: string,
    machineryDepartmentId: string,
  ): Promise<string[]> {
    const dept = await tx.department.findFirst({
      where: { id: machineryDepartmentId, companyId },
      select: { scopeType: true, siteId: true, projectId: true, baseHeadOfficeId: true },
    });
    if (dept === null) return [];
    const membershipNow = new Date();
    const members = await tx.departmentMembership.findMany({
      where: {
        companyId,
        departmentId: machineryDepartmentId,
        startedAt: { lte: membershipNow },
        OR: [{ endedAt: null }, { endedAt: { gt: membershipNow } }],
      },
      select: { employee: { select: { id: true, principalId: true, status: true } } },
    });
    // Leadership candidates: PI/PD/PM principals scoped to cover this dept —
    // they are not members but their ops may be effective via inheritance.
    const scopeOr: Prisma.RoleAssignmentWhereInput[] = [{ scopeType: 'COMPANY' }];
    if (dept.siteId !== null) scopeOr.push({ scopeType: 'SITE', siteId: dept.siteId });
    if (dept.projectId !== null) {
      scopeOr.push({ scopeType: 'PROJECT', projectId: dept.projectId });
      // Project-scoped leadership covers site-scope grants inside the project.
      scopeOr.push({ scopeType: 'SITE', site: { projectId: dept.projectId } });
    }
    if (dept.baseHeadOfficeId !== null) {
      scopeOr.push({ scopeType: 'HEAD_OFFICE', headOfficeId: dept.baseHeadOfficeId });
    }
    const leadership = await tx.roleAssignment.findMany({
      where: {
        companyId,
        revokedAt: null,
        AND: [
          { OR: [{ effectiveFrom: null }, { effectiveFrom: { lte: new Date() } }] },
          { OR: [{ effectiveTo: null }, { effectiveTo: { gt: new Date() } }] },
          { OR: scopeOr },
        ],
        role: {
          key: { in: ['PROJECT_INCHARGE', 'PROJECT_DIRECTOR', 'PROJECT_MANAGER'] },
        },
      },
      select: { principalId: true },
      distinct: ['principalId'],
    });
    const leadershipPids = new Set(leadership.map((l) => l.principalId));
    const leadershipEmployees =
      leadershipPids.size === 0
        ? []
        : await tx.employee.findMany({
            where: { companyId, principalId: { in: [...leadershipPids] }, status: 'ACTIVE' },
            select: { id: true, principalId: true },
          });
    const candidates = new Map<string, string>(); // employeeId -> principalId
    for (const m of members) {
      if (m.employee.status === 'ACTIVE' && m.employee.principalId !== null) {
        candidates.set(m.employee.id, m.employee.principalId);
      }
    }
    for (const e of leadershipEmployees) {
      if (e.principalId !== null) candidates.set(e.id, e.principalId);
    }
    const out: string[] = [];
    for (const [empId, pid] of candidates) {
      const ops = await this.ops.effectiveOperationsAtDepartment(
        companyId,
        empId,
        machineryDepartmentId,
      );
      if (ops.includes(OP_REQUEST_REVIEW)) out.push(pid);
    }
    return out;
  }

  private async emitOutbox(
    tx: Tx,
    data: {
      companyId: string;
      eventType: string;
      aggregateType?: string;
      aggregateId: string;
      eventKey: string;
      payload: Record<string, unknown>;
    },
  ): Promise<void> {
    try {
      await tx.outboxEvent.create({
        data: {
          companyId: data.companyId,
          eventType: data.eventType,
          aggregateType: data.aggregateType ?? 'MACHINE_REQUEST',
          aggregateId: data.aggregateId,
          eventKey: data.eventKey,
          payload: data.payload as never,
        },
      });
    } catch (e) {
      // P2002 = same occurrence already emitted — durable dedupe.
      if ((e as { code?: string }).code !== 'P2002') throw e;
    }
  }

  /** Safe summary — ids/codes/status/interval; no work-description text. */
  private toSummary(r: RequestRow) {
    return {
      id: r.id,
      code: r.code,
      siteId: r.siteId,
      projectId: r.projectId,
      requestingDepartmentId: r.requestingDepartmentId,
      machineryDepartmentId: r.machineryDepartmentId,
      requesterEmployeeId: r.requesterEmployeeId,
      responsibleEmployeeId: r.responsibleEmployeeId,
      supervisorEmployeeId: r.supervisorEmployeeId,
      selectionMode: r.selectionMode,
      machineId: r.machineId,
      categoryId: r.categoryId,
      workTitle: r.workTitle,
      purpose: r.purpose,
      requestedStartAt: r.requestedStartAt.toISOString(),
      requestedEndAt: r.requestedEndAt.toISOString(),
      operatorRequired: r.operatorRequired,
      priority: r.priority,
      status: r.status,
      submittedAt: r.submittedAt?.toISOString() ?? null,
      decidedMachineId: r.decidedMachineId,
      decidedStartAt: r.decidedStartAt?.toISOString() ?? null,
      decidedEndAt: r.decidedEndAt?.toISOString() ?? null,
      version: r.version,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    };
  }

  /** Batched safe summaries — display refs resolved in constant queries. */
  private async toSummaries(companyId: string, rows: RequestRow[]) {
    if (rows.length === 0) return [];
    const siteIds = [...new Set(rows.map((r) => r.siteId))];
    const deptIds = [
      ...new Set(rows.flatMap((r) => [r.requestingDepartmentId, r.machineryDepartmentId])),
    ];
    const empIds = [...new Set(rows.map((r) => r.requesterEmployeeId))];
    const machineIds = [
      ...new Set(
        rows.flatMap((r) => [
          ...(r.machineId === null ? [] : [r.machineId]),
          ...(r.decidedMachineId === null ? [] : [r.decidedMachineId]),
        ]),
      ),
    ];
    const categoryIds = [
      ...new Set(rows.map((r) => r.categoryId).filter((id): id is string => id !== null)),
    ];
    const [sites, depts, emps, machineBy, categories] = await Promise.all([
      this.prisma.site.findMany({
        where: { companyId, id: { in: siteIds } },
        select: { id: true, code: true, name: true },
      }),
      this.prisma.department.findMany({
        where: { companyId, id: { in: deptIds } },
        select: { id: true, code: true, name: true },
      }),
      empIds.length === 0
        ? Promise.resolve([])
        : this.prisma.employee.findMany({
            where: { companyId, id: { in: empIds } },
            select: { id: true, employeeCode: true, displayName: true },
          }),
      this.loadMachinesById(this.prisma, companyId, machineIds),
      categoryIds.length === 0
        ? Promise.resolve([])
        : this.prisma.machineryCategory.findMany({
            where: { companyId, id: { in: categoryIds } },
            select: { id: true, key: true, name: true },
          }),
    ]);
    const siteBy = new Map(sites.map((s) => [s.id, s]));
    const deptBy = new Map(depts.map((d) => [d.id, d]));
    const empBy = new Map(emps.map((e) => [e.id, e]));
    const categoryBy = new Map(categories.map((c) => [c.id, c]));
    return rows.map((r) => ({
      ...this.toSummary(r),
      site: siteBy.get(r.siteId) ?? null,
      requestingDepartment: deptBy.get(r.requestingDepartmentId) ?? null,
      machineryDepartment: deptBy.get(r.machineryDepartmentId) ?? null,
      requester: empBy.get(r.requesterEmployeeId) ?? null,
      machine: r.machineId !== null ? (machineBy.get(r.machineId) ?? null) : null,
      decidedMachine:
        r.decidedMachineId !== null ? (machineBy.get(r.decidedMachineId) ?? null) : null,
      category: r.categoryId !== null ? (categoryBy.get(r.categoryId) ?? null) : null,
    }));
  }

  private async toDetail(
    db: PrismaClient | Tx,
    companyId: string,
    r: RequestRow,
  ) {
    const refIds = {
      depts: [r.requestingDepartmentId, r.machineryDepartmentId],
      emps: [r.requesterEmployeeId, r.responsibleEmployeeId, r.supervisorEmployeeId].filter(
        (x): x is string => x !== null,
      ),
      machines: [r.machineId, r.decidedMachineId].filter((x): x is string => x !== null),
    };
    const [site, departments, employees, machineBy, category, pendingAlt, latestAllocation] =
      await Promise.all([
        db.site.findFirst({ where: { id: r.siteId, companyId }, select: { id: true, code: true, name: true } }),
        db.department.findMany({
          where: { companyId, id: { in: refIds.depts } },
          select: { id: true, code: true, name: true },
        }),
        refIds.emps.length === 0
          ? Promise.resolve([])
          : db.employee.findMany({
              where: { companyId, id: { in: refIds.emps } },
              select: { id: true, employeeCode: true, displayName: true },
            }),
        this.loadMachinesById(db, companyId, refIds.machines),
        r.categoryId === null
          ? Promise.resolve(null)
          : db.machineryCategory.findFirst({
              where: { id: r.categoryId, companyId },
              select: { id: true, key: true, name: true },
            }),
        db.machineRequestAlternative.findFirst({
          where: { companyId, requestId: r.id, status: 'PENDING' },
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            machineId: true,
            proposedStartAt: true,
            proposedEndAt: true,
            note: true,
            status: true,
            machine: { select: { id: true, code: true, name: true } },
          },
        }),
        db.machineAllocation.findFirst({
          where: { companyId, requestId: r.id },
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            code: true,
            status: true,
            version: true,
            reservedStartAt: true,
            reservedEndAt: true,
            operatorEmployeeId: true,
            operatorState: true,
            operatorEmployee: {
              select: { id: true, employeeCode: true, displayName: true },
            },
            workReports: {
              where: { kind: 'PRE_WORK', status: 'SUBMITTED' },
              select: { id: true },
              take: 1,
            },
          },
        }),
      ]);
    const deptBy = new Map(departments.map((d) => [d.id, d]));
    const empBy = new Map(employees.map((e) => [e.id, e]));
    const num = (v: { toNumber?: () => number } | null): number | null =>
      v === null ? null : typeof v.toNumber === 'function' ? v.toNumber() : Number(v);
    return {
      ...this.toSummary(r),
      workDescription: r.workDescription,
      purposeDetails: r.purposeDetails,
      estimatedProductiveMinutes: r.estimatedProductiveMinutes,
      workLocation: {
        zone: r.workZone,
        block: r.workBlock,
        floor: r.workFloor,
        landmark: r.workLandmark,
        gpsLat: num(r.gpsLat),
        gpsLng: num(r.gpsLng),
        gpsAccuracyM: num(r.gpsAccuracyM),
      },
      workQuantity: num(r.workQuantity),
      workQuantityUnit: r.workQuantityUnit,
      capacityRequirement: r.capacityRequirementJson ?? null,
      attachmentRequirement: r.attachmentRequirementJson ?? null,
      justification: r.justification,
      remarks: r.remarks,
      attachmentDocumentIds: r.attachmentDocumentIds,
      site,
      requestingDepartment: deptBy.get(r.requestingDepartmentId) ?? null,
      machineryDepartment: deptBy.get(r.machineryDepartmentId) ?? null,
      requester: empBy.get(r.requesterEmployeeId) ?? null,
      responsibleEmployee:
        r.responsibleEmployeeId !== null ? (empBy.get(r.responsibleEmployeeId) ?? null) : null,
      supervisorEmployee:
        r.supervisorEmployeeId !== null ? (empBy.get(r.supervisorEmployeeId) ?? null) : null,
      machine: r.machineId !== null ? (machineBy.get(r.machineId) ?? null) : null,
      decidedMachine:
        r.decidedMachineId !== null ? (machineBy.get(r.decidedMachineId) ?? null) : null,
      category,
      activeAlternative: pendingAlt
        ? {
            id: pendingAlt.id,
            machineId: pendingAlt.machineId,
            machine: pendingAlt.machine,
            proposedStartAt: pendingAlt.proposedStartAt.toISOString(),
            proposedEndAt: pendingAlt.proposedEndAt.toISOString(),
            note: pendingAlt.note,
            status: pendingAlt.status,
          }
        : null,
      allocation: latestAllocation
        ? {
            id: latestAllocation.id,
            code: latestAllocation.code,
            status: latestAllocation.status,
            version: latestAllocation.version,
            reservedStartAt: latestAllocation.reservedStartAt.toISOString(),
            reservedEndAt: latestAllocation.reservedEndAt.toISOString(),
            custodyOpen: ['HANDED_OVER', 'IN_USE'].includes(latestAllocation.status),
            operatorEmployeeId: latestAllocation.operatorEmployeeId,
            operatorState: latestAllocation.operatorState,
            operatorPending: latestAllocation.operatorState === 'REQUIRED_UNASSIGNED',
            operator: latestAllocation.operatorEmployee ?? null,
          }
        : null,
      pre_work_accepted:
        latestAllocation !== null && latestAllocation.workReports.length > 0,
    };
  }
}

function encodeSubmittedCursor(submittedAt: Date, id: string): string {
  return Buffer.from(
    JSON.stringify({ s: submittedAt.toISOString(), id }),
    'utf8',
  ).toString('base64url');
}
function decodeSubmittedCursor(cursor: string): { submittedAt: Date; id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      s?: unknown;
      id?: unknown;
    };
    if (typeof parsed.s !== 'string' || typeof parsed.id !== 'string') throw new Error('bad');
    const submittedAt = new Date(parsed.s);
    if (Number.isNaN(submittedAt.getTime())) throw new Error('bad');
    return { submittedAt, id: parsed.id };
  } catch {
    throw new MachineryValidationError('cursor', 'is not a valid inbox cursor');
  }
}

function encodeRequestCursor(createdAt: Date, id: string): string {
  return Buffer.from(
    JSON.stringify({ c: createdAt.toISOString(), id }),
    'utf8',
  ).toString('base64url');
}
function decodeRequestCursor(cursor: string): { createdAt: Date; id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      c?: unknown;
      id?: unknown;
    };
    if (typeof parsed.c !== 'string' || typeof parsed.id !== 'string') throw new Error('bad');
    const createdAt = new Date(parsed.c);
    if (Number.isNaN(createdAt.getTime())) throw new Error('bad');
    return { createdAt, id: parsed.id };
  } catch {
    throw new MachineryValidationError('cursor', 'is not a valid request cursor');
  }
}
