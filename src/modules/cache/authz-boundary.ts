// Next authorization boundary for a principal — the earliest instant at
// which their access can change WITHOUT a database mutation, matching the
// fields the live authz queries actually evaluate:
//   - roleAssignment.effectiveTo      (scheduled role expiry)
//   - roleAssignment.effectiveFrom    (scheduled role activation — a hit
//                                      cached under the smaller scope must
//                                      refresh at activation)
//   - employeeOperation.expiresAt     (scheduled op-grant expiry)
//   - departmentMembership.endedAt    (pre-dated membership end)
//   - departmentMembership.startedAt  (future membership start — same
//                                      under-inclusive-refresh reasoning)
// Cached entries store this as their envelope `e` and self-expire exactly at
// the boundary — the next GET re-runs live authz instead of serving data
// under a grant that just changed. Revocations/activations that ARE writes
// are covered separately by vis:/authz: generation bumps.

import type { PrismaClient } from '@prisma/client';

const BOUND = 500;

export async function nextAuthzBoundaryMs(
  prisma: PrismaClient,
  companyId: string,
  principalId: string,
): Promise<number | null> {
  const now = new Date();
  const employee = await prisma.employee.findFirst({
    where: { companyId, principalId },
    select: { id: true },
  });
  const [assignments, opGrants, memberships] = await Promise.all([
    prisma.roleAssignment.findMany({
      where: {
        companyId,
        principalId,
        revokedAt: null,
        OR: [
          { effectiveTo: { not: null, gt: now } },
          { effectiveFrom: { not: null, gt: now } },
        ],
      },
      select: { effectiveFrom: true, effectiveTo: true },
      take: BOUND,
    }),
    employee === null
      ? Promise.resolve([])
      : prisma.employeeOperation.findMany({
          where: {
            companyId,
            employeeId: employee.id,
            status: 'ACTIVE',
            expiresAt: { not: null, gt: now },
          },
          select: { expiresAt: true },
          take: BOUND,
        }),
    employee === null
      ? Promise.resolve([])
      : prisma.departmentMembership.findMany({
          where: {
            companyId,
            employeeId: employee.id,
            OR: [{ endedAt: { not: null, gt: now } }, { startedAt: { gt: now } }],
          },
          select: { startedAt: true, endedAt: true },
          take: BOUND,
        }),
  ]);
  const nowMs = now.getTime();
  const times: number[] = [];
  const push = (d: Date | null) => {
    if (d !== null && d.getTime() > nowMs) times.push(d.getTime());
  };
  for (const a of assignments) {
    push(a.effectiveTo);
    push(a.effectiveFrom);
  }
  for (const o of opGrants) push(o.expiresAt);
  for (const m of memberships) {
    push(m.endedAt);
    push(m.startedAt);
  }
  return times.length === 0 ? null : Math.min(...times);
}
