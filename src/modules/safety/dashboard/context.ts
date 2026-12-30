// Safety — department dashboard read model: shared context.
//
// Authorization rule (mirrors the Machinery M8 coverage contract, anchored
// on safety keys):
//   - REST gate: SAFETY_HAZARD_READ at any scope (routes.ts).
//   - Coverage: approvedSystemRoleScopes ∪
//     (departments where SAFETY_DASHBOARD_VIEW is effective ∩ API readable
//      scopes of SAFETY_HAZARD_READ). One site's operation can never combine
//     with another site's API permission; explicit out-of-coverage filters
//     fail closed (empty results), never widen.
//   - Section authority is layered per domain underneath coverage: hazard
//     audience rules, record audience, labour DIRECTORY_OPS, TVT_SESSION_VIEW,
//     incident/inspection/CAPA operation sets, machinery-inspection dept
//     pools — restricted sections return { available:false, reason } instead
//     of fake zeros.
//   - No personal/medical/government-document, bank, or unrestricted-contact
//     fields are exposed anywhere in this surface.

import type { Prisma } from '@prisma/client';
import type { ActorContext } from '../../organization/types.js';
import { DomainValidationError } from '../../../common/errors/app-error.js';
import { localDateFor } from '../../../common/zoned-time.js';
import { PLACEMENT_ROLE_CATEGORY, TENANT_ROLE_TEMPLATES } from '../../setup/role-templates.js';

export const PERM_SAFETY_READ = 'SAFETY_HAZARD_READ';
export const OP_DASHBOARD_VIEW = 'SAFETY_DASHBOARD_VIEW';
export const OP_ALERT_VIEW = 'SAFETY_ALERT_VIEW';
export const OP_TVT_SESSION_VIEW = 'SAFETY_TVT_SESSION_VIEW';
export const OP_LABOUR_SENSITIVE_VIEW = 'LABOUR_SENSITIVE_VIEW';
export const OP_MACHINE_INSPECTION_VIEW = 'MACHINERY_INSPECTION_VIEW';
export const OP_MACHINE_INSPECTION_CONDUCT = 'MACHINERY_INSPECTION_CONDUCT';
export const OP_MACHINE_INSPECTION_REVIEW = 'MACHINERY_INSPECTION_REVIEW';

export const LABOUR_DIRECTORY_OPS = [
  'EMPLOYEE_DIRECTORY_VIEW',
  'LABOUR_RECORD_CREATE',
  'LABOUR_PROJECT_ASSIGN',
  'LABOUR_CONTRACTOR_LINK',
  'LABOUR_QR_SCAN',
] as const;

export const INCIDENT_READ_OPS = [
  'SAFETY_INCIDENT_REPORT',
  'SAFETY_NEAR_MISS_REPORT',
  'SAFETY_INCIDENT_INVESTIGATE',
  'SAFETY_INCIDENT_REVIEW',
  'SAFETY_INCIDENT_CLOSE',
  'SAFETY_REPORT_VIEW',
  'PROJECT_SAFETY_REPORT_VIEW',
] as const;

export const SAFETY_INSPECTION_READ_OPS = [
  'SAFETY_INSPECTION_CREATE',
  'SAFETY_INSPECTION_CONDUCT',
  'SAFETY_INSPECTION_SUBMIT',
  'SAFETY_INSPECTION_REVIEW',
  'SAFETY_INSPECTION_CLOSE',
  'SAFETY_INSPECTION_VIEW',
  'SAFETY_REPORT_VIEW',
  'PROJECT_SAFETY_REPORT_VIEW',
] as const;

export const CAPA_READ_OPS = [
  'SAFETY_ACTION_CREATE',
  'SAFETY_ACTION_ASSIGN',
  'SAFETY_ACTION_UPDATE',
  'SAFETY_ACTION_VERIFY',
  'SAFETY_ACTION_CLOSE',
  'SAFETY_ACTION_ESCALATE',
  'SAFETY_REPORT_VIEW',
  'PROJECT_SAFETY_REPORT_VIEW',
] as const;

export const RECORD_PRIVILEGED_OPS = [
  'SAFETY_RECORD_VIEW',
  'SAFETY_RECORD_REVIEW',
  'SAFETY_RECORD_VERIFY',
] as const;

export const HAZARD_PRIVILEGED_OPS = [
  'SAFETY_HAZARD_VIEW',
  'SAFETY_HAZARD_REVIEW',
  'SAFETY_REPORT_VIEW',
  'PROJECT_SAFETY_REPORT_VIEW',
] as const;

export const MAX_PERIOD_DAYS = 93;
export const MAX_ACTION_ITEMS = 200;

/** System roles approved for scope-only dashboard reads (no department
 *  operation anchor required): tenant administration plus project
 *  leadership — derived from the seeded templates holding SAFETY_HAZARD_READ.
 *  Placement-gated roles (SAFETY_REVIEWER, MACHINERY_STAFF, FINANCE staff)
 *  resolve coverage ONLY through the department-operation path so a dept
 *  disable always takes effect at evaluation time. */
const APPROVED_READ_ROLE_KEYS: ReadonlySet<string> = new Set<string>([
  'COMPANY_OWNER',
  'HO_ADMIN',
  ...TENANT_ROLE_TEMPLATES.filter(
    (t) => PLACEMENT_ROLE_CATEGORY[t.key] === undefined && t.permissions.includes(PERM_SAFETY_READ),
  ).map((t) => t.key),
]);

export interface DashboardFilter {
  siteId?: string | undefined;
  projectId?: string | undefined;
  safetyDepartmentId?: string | undefined;
  employeeId?: string | undefined;
  contractorId?: string | undefined;
  skillCategory?: string | undefined;
  status?: string | undefined;
  severity?: string | undefined;
  businessDate?: string | undefined;
  assignedToMe?: boolean | undefined;
  overdueOnly?: boolean | undefined;
  from?: Date | undefined;
  to?: Date | undefined;
  dueWithinDays?: number | undefined;
  cursor?: string | undefined;
  limit?: number | undefined;
}

/** Resolved read context shared by every section. `siteIds === null` means
 *  all company sites pass; `closedOut` means a requested filter was outside
 *  coverage and every section must return empty. */
export interface DashboardContext {
  companyId: string;
  actor: ActorContext;
  employeeId: string | null;
  isOwner: boolean;
  isLeadership: boolean;
  /** Company-wide effective operation union (membership + leadership +
   *  scoped grants), same source the domain services' assertAnyOperation
   *  uses for capability checks. */
  ops: Set<string>;
  /** Member department ids — hazard/record DEPARTMENT-audience targets. */
  audienceDeptIds: string[];
  hazardPrivileged: boolean;
  boundary: { unrestricted: boolean; projectIds: string[]; siteIds: string[] };
  /** Coverage: role scopes ∪ (SAFETY_DASHBOARD_VIEW op sites ∩ API scopes). */
  coverage: { allSites: boolean; siteIds: Set<string>; projectIds: Set<string> };
  closedOut: boolean;
  /** Coverage-clamped filters applied to section queries. */
  siteFilter: string[] | null;
  now: Date;
  /** Default due-soon horizon in days. */
  dueWithinDays: number;
}

export class SafetyDashboardValidationError extends DomainValidationError {
  constructor(field: string, message: string) {
    super('SAFETY_DASHBOARD_VALIDATION_ERROR', `${field}: ${message}`);
  }
}

// ---------------------------------------------------------------- cursors

export function encodeIdCursor(id: string): string {
  return Buffer.from(JSON.stringify({ id }), 'utf8').toString('base64url');
}

export function decodeIdCursor(cursor: string): string {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      id?: unknown;
    };
    if (typeof parsed.id !== 'string' || parsed.id.length === 0) throw new Error('shape');
    return parsed.id;
  } catch {
    throw new SafetyDashboardValidationError('cursor', 'is not a valid keyset cursor');
  }
}

export function encodeTimeCursor(createdAt: Date, id: string): string {
  return Buffer.from(JSON.stringify({ t: createdAt.toISOString(), id }), 'utf8').toString(
    'base64url',
  );
}

export function decodeTimeCursor(cursor: string): { createdAt: Date; id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      t?: unknown;
      id?: unknown;
    };
    if (typeof parsed.t !== 'string' || typeof parsed.id !== 'string') throw new Error('shape');
    const createdAt = new Date(parsed.t);
    if (Number.isNaN(createdAt.getTime())) throw new Error('date');
    return { createdAt, id: parsed.id };
  } catch {
    throw new SafetyDashboardValidationError('cursor', 'is not a valid keyset cursor');
  }
}

// ------------------------------------------------------------------ dates

export const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function assertPeriod(filter: DashboardFilter): void {
  if ((filter.from === undefined) !== (filter.to === undefined)) {
    throw new SafetyDashboardValidationError('from/to', 'must both be provided together');
  }
  if (filter.from !== undefined && filter.to !== undefined) {
    if (!(filter.from < filter.to)) {
      throw new SafetyDashboardValidationError('from', 'must be before to');
    }
    const days = (filter.to.getTime() - filter.from.getTime()) / 86_400_000;
    if (days > MAX_PERIOD_DAYS) {
      throw new SafetyDashboardValidationError(
        'to',
        `date window exceeds the ${MAX_PERIOD_DAYS}-day bound`,
      );
    }
  }
  if (filter.businessDate !== undefined && !DATE_ONLY_RE.test(filter.businessDate)) {
    throw new SafetyDashboardValidationError('businessDate', 'must be yyyy-mm-dd');
  }
}

/** Per-site local business date map. `businessDate` explicit filter wins for
 *  every site; otherwise each covered site resolves its own local date from
 *  its timezone (site.timezone ?? project.timezone ?? 'Asia/Kolkata'). */
export function siteBusinessDates(
  now: Date,
  sites: { id: string; timezone: string }[],
  explicit?: string,
): Map<string, string> {
  const map = new Map<string, string>();
  for (const s of sites) map.set(s.id, explicit ?? localDateFor(now, s.timezone));
  return map;
}

// -------------------------------------------------------------- where glue

/** Coverage-clamped site predicate for domain rows. Returns the where
 *  fragment to merge into a Prisma `where`, or null when closed out. */
export function siteWhere(
  ctx: DashboardContext,
  filter: DashboardFilter,
): { siteId?: { in: string[] } | string } | null {
  if (ctx.closedOut) return null;
  if (filter.siteId !== undefined) return { siteId: filter.siteId };
  if (ctx.coverage.allSites) return {};
  return { siteId: { in: [...ctx.coverage.siteIds] } };
}

/** Site-or-project coverage predicate (safety domain rows carry both ids). */
export function scopeWhere(
  ctx: DashboardContext,
  filter: DashboardFilter,
): Prisma.SafetyHazardWhereInput | null {
  if (ctx.closedOut) return null;
  const and: Prisma.SafetyHazardWhereInput[] = [];
  if (!ctx.coverage.allSites) {
    and.push({
      OR: [
        { siteId: { in: [...ctx.coverage.siteIds] } },
        { projectId: { in: [...ctx.coverage.projectIds] } },
      ],
    });
  }
  if (filter.siteId !== undefined) and.push({ siteId: filter.siteId });
  if (filter.projectId !== undefined) and.push({ projectId: filter.projectId });
  return and.length === 0 ? {} : { AND: and };
}

/** Hazard audience clause — identical to SafetyRepository.hazards.list:
 *  SITE rows always pass; DEPARTMENT rows only when the audience dept is one
 *  of the caller's member departments; EMPLOYEES rows only via a pin row.
 *  Privileged readers (owner/leadership/privileged ops) bypass the clause. */
export function hazardAudienceWhere(ctx: DashboardContext): Prisma.SafetyHazardWhereInput {
  if (ctx.isOwner || ctx.hazardPrivileged) return {};
  const or: Prisma.SafetyHazardWhereInput[] = [
    { audienceMode: 'SITE' },
    { audienceMode: 'DEPARTMENT', audienceDepartmentId: { in: ctx.audienceDeptIds } },
  ];
  if (ctx.employeeId !== null) {
    or.push({
      audienceMode: 'EMPLOYEES',
      audienceTargets: { some: { employeeId: ctx.employeeId } },
    });
  }
  return { OR: or };
}

/** Same audience rule for SafetyRecord rows. */
export function recordAudienceWhere(
  ctx: DashboardContext,
  recordPrivileged: boolean,
): Prisma.SafetyRecordWhereInput {
  if (ctx.isOwner || recordPrivileged) return {};
  const or: Prisma.SafetyRecordWhereInput[] = [
    { audienceMode: 'SITE' },
    { audienceMode: 'DEPARTMENT', audienceDepartmentId: { in: ctx.audienceDeptIds } },
  ];
  if (ctx.employeeId !== null) {
    or.push({ audienceMode: 'EMPLOYEES', targets: { some: { employeeId: ctx.employeeId } } });
  }
  return { OR: or };
}

export function boundedLimit(limit: number | undefined, max = 100): number {
  return Math.min(Math.max(limit ?? 50, 1), max);
}

export function approvedReadRoleKeys(): ReadonlySet<string> {
  return APPROVED_READ_ROLE_KEYS;
}
