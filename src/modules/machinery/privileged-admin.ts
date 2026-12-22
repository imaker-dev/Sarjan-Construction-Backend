import type { PrismaClient } from '@prisma/client';

/**
 * The narrowly defined privileged-admin policy for sensitive machinery
 * evidence: an ACTIVE, currently effective COMPANY_OWNER or HO_ADMIN system
 * role assignment in this company. This mirrors the top-tier admin concept
 * already used by the approval engine (TOP_APPROVER_ROLE_KEYS) — it is an
 * explicit role check, never an inference from ordinary READ permissions.
 *
 * Sensitive financial evidence is otherwise gated exclusively by the
 * per-department sensitive operations (MACHINERY_OWNERSHIP_VIEW /
 * MACHINERY_PURCHASE_DETAILS_VIEW / MACHINERY_RENTAL_COST_VIEW or the document
 * type's sensitiveOperationKey) effective at the machine's backing department.
 */
export const PRIVILEGED_ADMIN_ROLE_KEYS: readonly string[] = ['COMPANY_OWNER', 'HO_ADMIN'];

export type PrivilegedAdminProbe = (principalId: string, companyId: string) => Promise<boolean>;

export function makePrivilegedAdminProbe(prisma: PrismaClient): PrivilegedAdminProbe {
  return async (principalId, companyId) => {
    const now = new Date();
    const count = await prisma.roleAssignment.count({
      where: {
        principalId,
        companyId,
        revokedAt: null,
        OR: [{ effectiveFrom: null }, { effectiveFrom: { lte: now } }],
        AND: [{ OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }] }],
        role: { is: { key: { in: [...PRIVILEGED_ADMIN_ROLE_KEYS] }, isSystem: true } },
      },
    });
    return count > 0;
  };
}
