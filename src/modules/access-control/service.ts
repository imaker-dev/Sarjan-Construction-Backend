import type { RoleAssignment, ScopeType } from '@prisma/client';
import type { PrincipalRepository } from '../auth/repository.js';
import type { AccessRepository, ScopeChain } from './repository.js';
import { AccessDeniedError } from './errors.js';
import { HO_ADMIN_ROLE_KEY, PLACEMENT_ROLE_CATEGORY } from '../setup/role-templates.js';

const TOP_APPROVER_ROLE_KEYS: ReadonlySet<string> = new Set(['COMPANY_OWNER', HO_ADMIN_ROLE_KEY]);
const UNRESTRICTED_TENANT_ROLE_KEYS: ReadonlySet<string> = new Set([
  'COMPANY_OWNER',
  HO_ADMIN_ROLE_KEY,
  'FINANCE_MANAGER',
]);

function hasUnrestrictedTenantRole(
  assignments: readonly { role: { key: string } }[],
  permissionKey: string,
): boolean {
  return (
    !permissionKey.startsWith('PLATFORM_') &&
    assignments.some((a) => UNRESTRICTED_TENANT_ROLE_KEYS.has(a.role.key))
  );
}

type PlacementCategory = 'FINANCE' | 'SAFETY' | 'MACHINERY';

/** Category a placement-gated role assignment must be backed by, or
 *  undefined when the role is ungated. Never special-case a single key —
 *  a missing entry would silently ungate a new placement-bound role. */
function gatedCategory(roleKey: string): PlacementCategory | undefined {
  return PLACEMENT_ROLE_CATEGORY[roleKey];
}

export interface ScopeTarget {
  companyId: string;
  scopeType: ScopeType;
  scopeId: string; // headOfficeId | projectId | siteId — equals companyId when COMPANY
}

export interface ReadableScopes {
  companyWide: boolean;
  headOfficeIds: string[];
  projectIds: string[];
  siteIds: string[];
}

type ScopedAssignment = Pick<
  RoleAssignment,
  'scopeType' | 'headOfficeId' | 'projectId' | 'siteId' | 'companyId'
>;

function scopeRef(a: ScopedAssignment): { type: ScopeType; id: string } | null {
  switch (a.scopeType) {
    case 'COMPANY':
      return { type: 'COMPANY', id: a.companyId };
    case 'HEAD_OFFICE':
      // The migration CHECK constraint guarantees the matching column is set;
      // a null here would be data corruption — fail closed.
      return a.headOfficeId === null ? null : { type: 'HEAD_OFFICE', id: a.headOfficeId };
    case 'PROJECT':
      return a.projectId === null ? null : { type: 'PROJECT', id: a.projectId };
    case 'SITE':
      return a.siteId === null ? null : { type: 'SITE', id: a.siteId };
  }
}

// Downward inheritance: an assignment at an ancestor scope covers its
// descendants. Coverage = the assignment's scope ref is the target or one of
// its ancestors in the resolved chain.
export function scopeCovers(assignment: ScopedAssignment, chain: ScopeChain): boolean {
  const ref = scopeRef(assignment);
  if (ref === null) return false;
  const ancestors: { type: ScopeType; id: string }[] = [{ type: 'COMPANY', id: chain.companyId }];
  if (chain.headOfficeId !== undefined)
    ancestors.push({ type: 'HEAD_OFFICE', id: chain.headOfficeId });
  if (chain.projectId !== undefined) ancestors.push({ type: 'PROJECT', id: chain.projectId });
  if (chain.siteId !== undefined) ancestors.push({ type: 'SITE', id: chain.siteId });
  return ancestors.some((a) => a.type === ref.type && a.id === ref.id);
}

export interface AccessServiceDeps {
  principals: PrincipalRepository;
  access: AccessRepository;
}

export class AccessControlService {
  constructor(
    private readonly deps: AccessServiceDeps,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /**
   * Deny-by-default permission evaluation. Resolves the target's ancestor
   * chain, loads the principal's effective assignments in one query, and
   * checks coverage. Returns true only on a full pass; throws nothing.
   */
  async hasPermission(
    principalId: string,
    permissionKey: string,
    target: ScopeTarget,
  ): Promise<boolean> {
    const principal = await this.deps.principals.findById(principalId);
    if (principal?.status !== 'ACTIVE') return false;

    const chain = await this.resolveChain(target);
    if (!chain) return false; // target doesn't exist in this company — deny

    const assignments = await this.deps.access.assignmentsForPrincipal(
      principalId,
      target.companyId,
      this.now(),
    );
    if (hasUnrestrictedTenantRole(assignments, permissionKey)) return true;
    const granted = assignments.filter(
      (a) =>
        scopeCovers(a, chain) &&
        a.role.permissions.some((rp) => rp.permission.key === permissionKey),
    );
    // An ungated grant (e.g. COMPANY_OWNER — no placement requirement)
    // satisfies the permission immediately.
    if (granted.some((a) => gatedCategory(a.role.key) === undefined)) return true;
    if (granted.length === 0) return false;
    // Placement-gated assignments additionally require current membership in
    // an ACTIVE department of the matching category — fail-closed when the
    // last such membership has ended or the department has left ACTIVE status.
    return this.hasAnyActivePlacement(
      principalId,
      target.companyId,
      granted.map((a) => a.role.key),
    );
  }

  /** Any placement category required by the given role keys is currently
   *  backed by a live dept membership. */
  private async hasAnyActivePlacement(
    principalId: string,
    companyId: string,
    roleKeys: readonly string[],
  ): Promise<boolean> {
    const categories = [
      ...new Set(
        roleKeys
          .map((k) => gatedCategory(k))
          .filter((c): c is PlacementCategory => c !== undefined),
      ),
    ];
    for (const category of categories) {
      if (await this.hasActivePlacementCategory(principalId, companyId, category)) return true;
    }
    return false;
  }

  private hasActivePlacementCategory(
    principalId: string,
    companyId: string,
    category: PlacementCategory,
  ): Promise<boolean> {
    if (category === 'FINANCE') {
      return this.deps.access.hasActiveFinanceMembership(principalId, companyId, this.now());
    }
    if (category === 'MACHINERY') {
      return this.deps.access.hasActiveMachineryMembership(principalId, companyId, this.now());
    }
    return this.deps.access.hasActiveSafetyMembership(principalId, companyId, this.now());
  }
  async assertPermission(
    principalId: string,
    permissionKey: string,
    target: ScopeTarget,
  ): Promise<void> {
    const allowed = await this.hasPermission(principalId, permissionKey, target);
    if (!allowed) throw new AccessDeniedError();
  }

  /**
   * Returns true if the active principal holds `permissionKey` at ANY active
   * scope within `companyId` (COMPANY, HEAD_OFFICE, PROJECT, SITE, or DEPARTMENT).
   * Preserves Finance-role department membership checks.
   */
  async hasAnyScopePermission(
    principalId: string,
    permissionKey: string,
    companyId: string,
  ): Promise<boolean> {
    const principal = await this.deps.principals.findById(principalId);
    if (principal?.status !== 'ACTIVE') return false;

    const exists = await this.deps.access.companyExists(companyId);
    if (!exists) return false;

    const assignments = await this.deps.access.assignmentsForPrincipal(
      principalId,
      companyId,
      this.now(),
    );
    if (hasUnrestrictedTenantRole(assignments, permissionKey)) return true;
    const granted = assignments.filter((a) =>
      a.role.permissions.some((rp) => rp.permission.key === permissionKey),
    );
    if (granted.some((a) => gatedCategory(a.role.key) === undefined)) return true;
    if (granted.length === 0) return false;
    return this.hasAnyActivePlacement(
      principalId,
      companyId,
      granted.map((a) => a.role.key),
    );
  }

  async assertAnyScopePermission(
    principalId: string,
    permissionKey: string,
    companyId: string,
  ): Promise<void> {
    const allowed = await this.hasAnyScopePermission(principalId, permissionKey, companyId);
    if (!allowed) throw new AccessDeniedError();
  }

  /**
   * Resolves all active scopes at which an active principal holds `permissionKey`
   * within `companyId`. Returns null when the principal has no valid grant
   * (including Finance-role grants without an active FINANCE membership).
   */
  async resolveReadableScopes(
    principalId: string,
    permissionKey: string,
    companyId: string,
  ): Promise<ReadableScopes | null> {
    const principal = await this.deps.principals.findById(principalId);
    if (principal?.status !== 'ACTIVE') return null;

    const exists = await this.deps.access.companyExists(companyId);
    if (!exists) return null;

    const assignments = await this.deps.access.assignmentsForPrincipal(
      principalId,
      companyId,
      this.now(),
    );
    if (hasUnrestrictedTenantRole(assignments, permissionKey)) {
      return { companyWide: true, headOfficeIds: [], projectIds: [], siteIds: [] };
    }
    const granted = assignments.filter((a) =>
      a.role.permissions.some((rp) => rp.permission.key === permissionKey),
    );
    if (granted.length === 0) return null;

    const hasUngated = granted.some((a) => gatedCategory(a.role.key) === undefined);
    const activeCategories = new Set<PlacementCategory>();
    if (!hasUngated) {
      const categories = [
        ...new Set(
          granted
            .map((a) => gatedCategory(a.role.key))
            .filter((c): c is PlacementCategory => c !== undefined),
        ),
      ];
      for (const category of categories) {
        if (await this.hasActivePlacementCategory(principalId, companyId, category)) {
          activeCategories.add(category);
        }
      }
    }

    const effective = granted.filter((a) => {
      const category = gatedCategory(a.role.key);
      return category === undefined || hasUngated || activeCategories.has(category);
    });
    if (effective.length === 0) return null;

    if (effective.some((a) => a.scopeType === 'COMPANY')) {
      return { companyWide: true, headOfficeIds: [], projectIds: [], siteIds: [] };
    }

    const headOfficeIds = new Set<string>();
    const projectIds = new Set<string>();
    const siteIds = new Set<string>();
    for (const a of effective) {
      if (a.scopeType === 'HEAD_OFFICE' && a.headOfficeId !== null) {
        headOfficeIds.add(a.headOfficeId);
      } else if (a.scopeType === 'PROJECT' && a.projectId !== null) {
        projectIds.add(a.projectId);
      } else if (a.scopeType === 'SITE' && a.siteId !== null) {
        siteIds.add(a.siteId);
      }
    }

    return {
      companyWide: false,
      headOfficeIds: Array.from(headOfficeIds),
      projectIds: Array.from(projectIds),
      siteIds: Array.from(siteIds),
    };
  }

  /**
   * Enforces approval/regularization hierarchy beyond scope coverage:
   * - Top-tier company admins (COMPANY_OWNER, HO_ADMIN) may approve any non-self target.
   * - Targets holding FINANCE_MANAGER require COMPANY_OWNER or HO_ADMIN.
   * - Peer approvers (target also holds `permissionKey`) sharing a role or active
   *   department with the actor cannot approve each other.
   */
  async assertApprovalHierarchy(params: {
    companyId: string;
    actorPrincipalId: string;
    targetPrincipalId: string | null;
    permissionKey: string;
    sharedDepartment?: boolean;
  }): Promise<void> {
    const { companyId, actorPrincipalId, targetPrincipalId, permissionKey, sharedDepartment } =
      params;
    const now = this.now();
    const actorAssignments = await this.deps.access.assignmentsForPrincipal(
      actorPrincipalId,
      companyId,
      now,
    );
    const actorRoleKeys = new Set(actorAssignments.map((a) => a.role.key));
    if (Array.from(actorRoleKeys).some((k) => TOP_APPROVER_ROLE_KEYS.has(k))) {
      return;
    }

    if (targetPrincipalId === null) return;

    const targetAssignments = await this.deps.access.assignmentsForPrincipal(
      targetPrincipalId,
      companyId,
      now,
    );
    const targetRoleKeys = new Set(targetAssignments.map((a) => a.role.key));
    if (targetRoleKeys.has('FINANCE_MANAGER')) {
      throw new AccessDeniedError(
        'Finance Manager requests require Company Owner or Head Office Admin approval',
      );
    }

    const targetIsApprover = targetAssignments.some((a) =>
      a.role.permissions.some((rp) => rp.permission.key === permissionKey),
    );
    if (!targetIsApprover) return;

    if (Array.from(targetRoleKeys).some((k) => actorRoleKeys.has(k))) {
      throw new AccessDeniedError('Peer approvers with the same role cannot approve each other');
    }
    if (sharedDepartment === true) {
      throw new AccessDeniedError('Approvers in the same department cannot approve each other');
    }
  }

  private resolveChain(target: ScopeTarget): Promise<ScopeChain | null> {
    const { companyId, scopeType, scopeId } = target;
    switch (scopeType) {
      case 'COMPANY':
        // Company scope target: chain is the company itself. Existence check
        // keeps deny-closed on a nonexistent company id.
        return this.deps.access.companyExists(companyId).then((ok) => (ok ? { companyId } : null));
      case 'HEAD_OFFICE':
        return this.deps.access.resolveHeadOfficeChain(companyId, scopeId);
      case 'PROJECT':
        return this.deps.access.resolveProjectChain(companyId, scopeId);
      case 'SITE':
        return this.deps.access.resolveSiteChain(companyId, scopeId);
    }
  }
}
