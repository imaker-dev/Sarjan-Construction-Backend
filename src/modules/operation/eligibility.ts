import type { Prisma, PrismaClient } from '@prisma/client';
import { PROJECT_LEADERSHIP_KEYS } from '../setup/role-templates.js';

/**
 * Scoped-collaboration eligibility basis — Machine Health Phase A.
 *
 * Corrected authorization model (replaces the rejected broad self-backing
 * proposal): a scoped machinery grant is recorded with the eligibility basis
 * validated at write time, and that basis is RE-VERIFIED at use time. The
 * grant dies with the relationship that justified it:
 *
 *   MEMBER_TARGET_DEPT         — active membership at the target department
 *   LEADERSHIP_COVERAGE        — PI/PD leadership currently covers the target
 *   CROSS_DEPT_SITE_MEMBERSHIP — active membership at another ACTIVE department
 *                                sharing the target department's site (the
 *                                sanctioned Safety-collaborator path — fake
 *                                Machinery membership is never required)
 *
 * Relationship attribution (acceptance hardening): every stamped row records
 * `eligibilitySourceId` — the concrete relationship the write-time validation
 * used (backing department id for membership bases, covering project id for
 * leadership). Use-time verification requires THAT relationship to still
 * hold: switching to a different underlying membership or gaining leadership
 * of a different covering project does not carry the grant forward. Rows
 * written before attribution existed (NULL source) fall back to kind-level
 * verification — documented, never silently rewritten.
 *
 * Rows with NULL basis are legacy self-backing rows written before Phase A;
 * their behavior is unchanged and documented. expiresAt may only tighten a
 * grant — it never substitutes for live eligibility.
 */

export type EligibilityBasis =
  'MEMBER_TARGET_DEPT' | 'LEADERSHIP_COVERAGE' | 'CROSS_DEPT_SITE_MEMBERSHIP';

export const ELIGIBILITY_BASES: readonly EligibilityBasis[] = [
  'MEMBER_TARGET_DEPT',
  'LEADERSHIP_COVERAGE',
  'CROSS_DEPT_SITE_MEMBERSHIP',
];

type Db = PrismaClient | Prisma.TransactionClient;

export interface DeptShape {
  id: string;
  scopeType: string;
  projectId: string | null;
  siteId: string | null;
}

export interface EligibilityAttribution {
  basis: EligibilityBasis;
  sourceId: string;
}

/** Membership rows effective right now — mirrors assignment.ts. */
const membershipWindow = () => {
  const now = new Date();
  return { startedAt: { lte: now }, OR: [{ endedAt: null }, { endedAt: { gt: now } }] };
};

/** Temporal-active memberships with the department detail needed for
 *  cross-department site evaluation. Shared by write-time resolution and
 *  use-time verification so the two can never drift apart. */
export async function fetchMembershipDetail(db: Db, companyId: string, employeeId: string) {
  return db.departmentMembership.findMany({
    where: { companyId, employeeId, ...membershipWindow() },
    select: {
      departmentId: true,
      department: { select: { id: true, status: true, siteId: true, scopeType: true } },
    },
  });
}

/** Leadership project ids for the employee — PI/PD coverage source. Mirrors
 *  OperationAssignmentService.getLeadershipProjectIds exactly: temporally
 *  effective, non-revoked PROJECT-scoped leadership role assignments. */
export async function fetchLeadershipProjectIds(
  db: Db,
  companyId: string,
  employeeId: string,
): Promise<string[]> {
  const emp = await db.employee.findFirst({
    where: { id: employeeId, companyId },
    select: { principalId: true },
  });
  if (emp?.principalId === null || emp?.principalId === undefined) return [];
  const now = new Date();
  const assignments = await db.roleAssignment.findMany({
    where: {
      companyId,
      principalId: emp.principalId,
      revokedAt: null,
      scopeType: 'PROJECT',
      role: { key: { in: [...PROJECT_LEADERSHIP_KEYS] } },
      OR: [{ effectiveFrom: null }, { effectiveFrom: { lte: now } }],
      AND: [{ OR: [{ effectiveTo: null }, { effectiveTo: { gte: now } }] }],
    },
    select: { projectId: true },
  });
  return [...new Set(assignments.map((a) => a.projectId).filter((p): p is string => p !== null))];
}

/** The project currently covering this department, topologically: the dept's
 *  own projectId for PROJECT scope, its site's project for SITE scope, null
 *  otherwise. Independent of who leads it. */
export async function coveringProjectForDept(
  db: Db,
  companyId: string,
  dept: DeptShape,
): Promise<string | null> {
  if (dept.scopeType === 'PROJECT' && dept.projectId !== null) return dept.projectId;
  if (dept.scopeType === 'SITE' && dept.siteId !== null) {
    const site = await db.site.findFirst({
      where: { id: dept.siteId, companyId },
      select: { projectId: true },
    });
    return site?.projectId ?? null;
  }
  return null;
}

/** Does leadership currently cover this department? */
export async function leadershipCoversDept(
  db: Db,
  companyId: string,
  leadershipProjects: string[],
  dept: DeptShape,
): Promise<boolean> {
  const covering = await coveringProjectForDept(db, companyId, dept);
  return covering !== null && leadershipProjects.includes(covering);
}

/** Deterministic write-time basis resolution with relationship attribution,
 *  strongest first. Tie-breaks are deterministic (ascending ids) so a re-write
 *  of an unchanged organization reproduces the identical attribution. Returns
 *  null when no basis holds — the write must be rejected. */
export async function resolveEligibilityBasis(
  db: Db,
  companyId: string,
  employeeId: string,
  targetDept: DeptShape,
): Promise<EligibilityAttribution | null> {
  const memberships = await fetchMembershipDetail(db, companyId, employeeId);
  if (memberships.some((m) => m.departmentId === targetDept.id)) {
    return { basis: 'MEMBER_TARGET_DEPT', sourceId: targetDept.id };
  }
  const leadershipProjects = await fetchLeadershipProjectIds(db, companyId, employeeId);
  const covering = await coveringProjectForDept(db, companyId, targetDept);
  if (covering !== null && leadershipProjects.includes(covering)) {
    return { basis: 'LEADERSHIP_COVERAGE', sourceId: covering };
  }
  // Cross-department site membership: the Safety-collaborator path. Only
  // meaningful for SITE-scoped targets — company/project-scope departments
  // have no sibling-site concept and stay membership/leadership-backed.
  if (targetDept.scopeType === 'SITE' && targetDept.siteId !== null) {
    const qualifying = memberships
      .filter(
        (m) =>
          m.departmentId !== targetDept.id &&
          m.department.status === 'ACTIVE' &&
          m.department.siteId === targetDept.siteId,
      )
      .map((m) => m.departmentId)
      .sort();
    const first = qualifying[0];
    if (first !== undefined) {
      return { basis: 'CROSS_DEPT_SITE_MEMBERSHIP', sourceId: first };
    }
  }
  return null;
}

/** Use-time verification of a basis row against live organizational state.
 *  `memberships` is the caller's already-fetched evaluation context so the
 *  batch evaluators stay N+1-free; `coveringProjectId` is the project
 *  currently covering the target department (null when none); `heldProjects`
 *  are the leader project ids the employee currently holds.
 *
 *  Attribution-strict semantics: when the row carries a sourceId, the SAME
 *  relationship must still hold — leadership survives only while that exact
 *  project is both held and still covering; cross-department membership
 *  survives only while membership at that exact backing department is active.
 *  Pre-attribution rows (sourceId null) verify at basis-kind level. */
export function verifyBasisAtUseTime(
  basis: EligibilityBasis,
  targetDept: DeptShape,
  memberships: {
    departmentId: string;
    department: { id: string; status: string; siteId: string | null };
  }[],
  coveringProjectId: string | null,
  heldProjects: string[],
  sourceId: string | null = null,
): boolean {
  switch (basis) {
    case 'MEMBER_TARGET_DEPT':
      return memberships.some((m) => m.departmentId === targetDept.id);
    case 'LEADERSHIP_COVERAGE': {
      if (coveringProjectId === null) return false;
      if (sourceId !== null) {
        return coveringProjectId === sourceId && heldProjects.includes(sourceId);
      }
      return heldProjects.includes(coveringProjectId);
    }
    case 'CROSS_DEPT_SITE_MEMBERSHIP': {
      if (targetDept.scopeType !== 'SITE' || targetDept.siteId === null) return false;
      return memberships.some(
        (m) =>
          m.departmentId !== targetDept.id &&
          (sourceId === null || m.departmentId === sourceId) &&
          m.department.status === 'ACTIVE' &&
          m.department.siteId === targetDept.siteId,
      );
    }
  }
}
