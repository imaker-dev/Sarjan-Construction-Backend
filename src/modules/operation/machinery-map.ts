import type { ActorContext } from '../organization/types.js';

/**
 * Machinery group-1 operations mapped to existing shared platform routes.
 * This registry is the single source for:
 *   - operation enforcement wiring in shared endpoints (Phase 1), and
 *   - inspection annotations (`endpointPending`, `effectiveOnlyWith`).
 *
 * Enforcement semantics: when the TARGET of a shared endpoint is a
 * MACHINERY-category department (or a membership/employee backing one), a
 * caller acting through the DELEGATED scoped path must additionally hold the
 * mapped operation effectively AT that department. Company-wide permission
 * holders are unaffected (the administration path), and non-MACHINERY
 * categories — SAFETY included — are byte-for-byte unaffected.
 *
 * The two access-administration keys are deliberately NOT enforced on the
 * operation endpoints: those routes already require the OPERATION_EMPLOYEE_ASSIGN
 * permission + operationManage delegation flag + boundary checks, which the
 * operation alone never substitutes for. They are capability markers consumed
 * by future machinery-scoped administration tooling.
 */
export interface MachineryRouteMapping {
  /** Shared platform route this operation maps to. */
  route: string;
  /** API permission the route already requires. */
  permission: string;
  /** Delegation flag gating the scoped path, where applicable. */
  delegationFlag: string | null;
  /** Whether Phase 1 enforces the operation on the delegated path. */
  enforced: boolean;
}

export const MACHINERY_PLATFORM_ROUTE_MAP: Readonly<Record<string, MachineryRouteMapping>> = {
  // Reads are enforced on the scoped path: company-wide DEPARTMENT_READ /
  // EMPLOYEE_READ holders (the administration path) are exempt; scoped
  // readers must effectively hold the operation AT the target department.
  // Coverage derives from membership, PI/PD leadership inheritance, or an
  // explicit grant — so uninvolved scoped readers lose machinery rows while
  // safety and other categories stay unaffected.
  MACHINERY_DEPARTMENT_VIEW: {
    route: 'GET /api/v1/departments/:id',
    permission: 'DEPARTMENT_READ',
    delegationFlag: null,
    enforced: true,
  },
  MACHINERY_TEAM_VIEW: {
    route: 'GET /api/v1/departments/:id/members',
    permission: 'DEPARTMENT_READ',
    delegationFlag: null,
    enforced: true,
  },
  MACHINERY_EMPLOYEE_ONBOARD: {
    route: 'POST /api/v1/departments/:id/onboard',
    permission: 'EMPLOYEE_ONBOARD',
    delegationFlag: 'employeeOnboard',
    enforced: true,
  },
  MACHINERY_EMPLOYEE_INVITE: {
    route: 'POST /api/v1/employees/:id/invite',
    permission: 'EMPLOYEE_INVITE',
    delegationFlag: 'employeeInvite',
    enforced: true,
  },
  // PATCH /employees/:id currently requires company-scope EMPLOYEE_MANAGE —
  // no delegated profile-update path exists for PI/PD at all (platform gap).
  // The operation is a capability marker until that endpoint exists.
  MACHINERY_EMPLOYEE_PROFILE_UPDATE: {
    route: 'PATCH /api/v1/employees/:id',
    permission: 'EMPLOYEE_MANAGE',
    delegationFlag: null,
    enforced: false,
  },
  MACHINERY_EMPLOYEE_MEMBERSHIP_MANAGE: {
    route: 'POST /api/v1/departments/:id/members',
    permission: 'EMPLOYEE_MEMBER_MANAGE',
    delegationFlag: 'placement',
    enforced: true,
  },
  MACHINERY_EMPLOYEE_SITE_SUSPEND: {
    route: 'POST /api/v1/org/sites/:id/workforce/:employeeId/suspend',
    permission: 'EMPLOYEE_MEMBER_MANAGE',
    delegationFlag: 'memberSuspend',
    enforced: true,
  },
  MACHINERY_EMPLOYEE_SITE_REINSTATE: {
    route: 'POST /api/v1/org/sites/:id/workforce/:employeeId/reinstate',
    permission: 'EMPLOYEE_MEMBER_MANAGE',
    delegationFlag: 'memberSuspend',
    enforced: true,
  },
  MACHINERY_EMPLOYEE_SITE_EXIT: {
    route: 'POST /api/v1/org/sites/:id/workforce/:employeeId/exit',
    permission: 'EMPLOYEE_MEMBER_MANAGE',
    delegationFlag: 'memberExit',
    enforced: true,
  },
  MACHINERY_EMPLOYEE_OPERATION_ASSIGN: {
    route: 'POST /api/v1/employees/:id/operations',
    permission: 'OPERATION_EMPLOYEE_ASSIGN',
    delegationFlag: 'operationManage',
    // Capability marker only — the platform gate (permission + flag +
    // boundary) is the enforcement; the operation never substitutes for it.
    enforced: false,
  },
  MACHINERY_EMPLOYEE_OPERATION_REVOKE: {
    route: 'DELETE /api/v1/employees/:id/operations/:operationKey',
    permission: 'OPERATION_EMPLOYEE_ASSIGN',
    delegationFlag: 'operationManage',
    enforced: false,
  },
};

/** Operations whose use additionally requires platform authority beyond the
 *  operation itself — surfaced on inspection responses so operators see the
 *  real prerequisite instead of assuming the grant is sufficient. */
export const OPERATION_EXTRA_AUTHORITY: Readonly<
  Record<string, { permission: string; delegationFlag: string | null }>
> = Object.fromEntries(
  // Every mapped key carries its route's base authority — read keys included:
  // DEPARTMENT_READ is a real prerequisite for the read routes, and the
  // operation never substitutes for it.
  Object.entries(MACHINERY_PLATFORM_ROUTE_MAP).map(([key, m]) => [
    key,
    { permission: m.permission, delegationFlag: m.delegationFlag },
  ]),
);

/** True when a machinery operation has no live endpoint yet — assigned-but-inert
 *  until the matching milestone lands. Mapped keys (enforced or not) are not
 *  pending: their platform route exists. */
export function machineryEndpointPending(operationKey: string): boolean {
  if (!operationKey.startsWith('MACHINERY_')) return false;
  const mapping = MACHINERY_PLATFORM_ROUTE_MAP[operationKey];
  return mapping === undefined;
}



/** Enforcement primitive injected into shared services: asserts the actor's
 *  own employee record effectively holds `operationKey` AT this department.
 *  Implemented by OperationAssignmentService.assertOperationAtDepartment. */
/**
 * Batch per-department evaluation of ONE operation key — the list-endpoint
 * form of the single-department assert. Returns the subset of candidate
 * department ids where the actor effectively holds the key.
 */
export type DepartmentOperationBatchEvaluator = (
  actor: ActorContext,
  companyId: string,
  operationKey: string,
  candidateDeptIds: string[],
) => Promise<Set<string>>;

export type DepartmentOperationEnforcer = (
  actor: ActorContext,
  companyId: string,
  departmentId: string,
  operationKey: string,
) => Promise<void>;
