import { Prisma } from '@prisma/client';
import type { PrismaClient } from '@prisma/client';
import type { ScopeTarget } from '../access-control/service.js';
import type { ActorContext } from './types.js';
import { recordCompanyAuditLog } from '../audit/service.js';
import { VersionConflictError } from './errors.js';

/**
 * Company-controlled delegation switches for scoped project/site
 * administration. Every flag defaults OFF — a missing policy row means
 * nothing is delegated (fail closed). Policy updates are versioned and audit
 * the mutation atomically.
 */
export type DelegationFlag =
  | 'siteCreate'
  | 'siteUpdate'
  | 'deptManage'
  | 'placement'
  | 'employeeOnboard'
  | 'memberSuspend'
  | 'memberExit'
  | 'scheduleManage'
  | 'leavePolicyManage'
  | 'operationManage'
  | 'employeeInvite'
  | 'machineryCategoryManage';

export const DELEGATION_FLAGS: readonly DelegationFlag[] = [
  'siteCreate',
  'siteUpdate',
  'deptManage',
  'placement',
  'employeeOnboard',
  'memberSuspend',
  'memberExit',
  'scheduleManage',
  'leavePolicyManage',
  'operationManage',
  'employeeInvite',
  'machineryCategoryManage',
];

export interface DelegationPolicyDto {
  siteCreate: boolean;
  siteUpdate: boolean;
  deptManage: boolean;
  placement: boolean;
  employeeOnboard: boolean;
  /** Scoped suspend + reinstate of project/site workforce. */
  memberSuspend: boolean;
  /** Scoped permanent exit of project/site workforce — separately delegated. */
  memberExit: boolean;
  /** Scoped editing of project/site work schedules (shift times, break
   *  windows, auto clock-out) — separate authority from attendance-record
   *  management. */
  scheduleManage: boolean;
  /** Scoped authoring of DEPARTMENT/EMPLOYEE leave policies inside the
   *  holder's project/site chain — company policies, leave types, and
   *  allocations stay Finance/Admin only. */
  leavePolicyManage: boolean;
  /** Scoped department-operation enablement + employee operation subsets
   *  inside the holder project/site boundary. */
  operationManage: boolean;
  /** Scoped category availability enable/disable, local category creation,
   *  and local checklist drafts inside the holder project/site boundary —
   *  company-wide category maintenance is never delegated. */
  machineryCategoryManage: boolean;
  /** Scoped invite of in-boundary workforce — EMPLOYEE@COMPANY role only. */
  employeeInvite: boolean;
  version: number;
}

export interface UpdateDelegationPolicyInput {
  expectedVersion: number;
  siteCreate?: boolean;
  siteUpdate?: boolean;
  deptManage?: boolean;
  placement?: boolean;
  employeeOnboard?: boolean;
  memberSuspend?: boolean;
  memberExit?: boolean;
  scheduleManage?: boolean;
  leavePolicyManage?: boolean;
  operationManage?: boolean;
  employeeInvite?: boolean;
  machineryCategoryManage?: boolean;
}

interface Authorizer {
  assertPermission(principalId: string, permissionKey: string, target: ScopeTarget): Promise<void>;
}

const COMPANY_TARGET = (companyId: string): ScopeTarget => ({
  companyId,
  scopeType: 'COMPANY',
  scopeId: companyId,
});

export class DelegationService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly authorizer: Authorizer,
  ) {}

  /**
   * Internal probe used by domain services — NO authorization here; callers
   * are trusted boundaries that have already authenticated. Missing row →
   * false (fail closed).
   */
  async isEnabled(companyId: string, flag: DelegationFlag): Promise<boolean> {
    const row = await this.prisma.companyDelegationPolicy.findUnique({
      where: { companyId },
      select: {
        siteCreate: true,
        siteUpdate: true,
        deptManage: true,
        placement: true,
        employeeOnboard: true,
        memberSuspend: true,
        memberExit: true,
        scheduleManage: true,
        leavePolicyManage: true,
        operationManage: true,
        employeeInvite: true,
        machineryCategoryManage: true,
      },
    });
    return row?.[flag] ?? false;
  }

  /**
   * Internal probe used by domain services and /auth/me — NO authorization
   * here; callers are trusted boundaries. Missing row -> all false (fail closed).
   */
  async getFlagsForCompany(companyId: string): Promise<DelegationPolicyDto> {
    const row = await this.prisma.companyDelegationPolicy.findUnique({
      where: { companyId },
    });
    return row === null
      ? {
          siteCreate: false,
          siteUpdate: false,
          deptManage: false,
          placement: false,
          employeeOnboard: false,
          memberSuspend: false,
          memberExit: false,
          scheduleManage: false,
          leavePolicyManage: false,
          operationManage: false,
          employeeInvite: false,
          machineryCategoryManage: false,
          version: 0,
        }
      : {
          siteCreate: row.siteCreate,
          siteUpdate: row.siteUpdate,
          deptManage: row.deptManage,
          placement: row.placement,
          employeeOnboard: row.employeeOnboard,
          memberSuspend: row.memberSuspend,
          memberExit: row.memberExit,
          scheduleManage: row.scheduleManage,
          leavePolicyManage: row.leavePolicyManage,
          operationManage: row.operationManage,
          employeeInvite: row.employeeInvite,
          machineryCategoryManage: row.machineryCategoryManage,
          version: row.version,
        };
  }

  async getPolicy(actor: ActorContext, companyId: string): Promise<DelegationPolicyDto> {
    await this.authorizer.assertPermission(
      actor.actorId,
      'ORG_COMPANY_READ',
      COMPANY_TARGET(companyId),
    );
    return this.getFlagsForCompany(companyId);
  }

  async updatePolicy(
    actor: ActorContext,
    companyId: string,
    input: UpdateDelegationPolicyInput,
  ): Promise<DelegationPolicyDto> {
    await this.authorizer.assertPermission(
      actor.actorId,
      'ORG_COMPANY_UPDATE',
      COMPANY_TARGET(companyId),
    );

    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.companyDelegationPolicy.findUnique({ where: { companyId } });
      const currentVersion = existing?.version ?? 0;
      if (currentVersion !== input.expectedVersion) {
        throw new VersionConflictError('DELEGATION_POLICY');
      }

      const next = {
        siteCreate: input.siteCreate ?? existing?.siteCreate ?? false,
        siteUpdate: input.siteUpdate ?? existing?.siteUpdate ?? false,
        deptManage: input.deptManage ?? existing?.deptManage ?? false,
        placement: input.placement ?? existing?.placement ?? false,
        employeeOnboard: input.employeeOnboard ?? existing?.employeeOnboard ?? false,
        memberSuspend: input.memberSuspend ?? existing?.memberSuspend ?? false,
        memberExit: input.memberExit ?? existing?.memberExit ?? false,
        scheduleManage: input.scheduleManage ?? existing?.scheduleManage ?? false,
        leavePolicyManage: input.leavePolicyManage ?? existing?.leavePolicyManage ?? false,
        operationManage: input.operationManage ?? existing?.operationManage ?? false,
        employeeInvite: input.employeeInvite ?? existing?.employeeInvite ?? false,
        machineryCategoryManage:
          input.machineryCategoryManage ?? existing?.machineryCategoryManage ?? false,
      };
      const changed = (Object.keys(next) as DelegationFlag[]).filter(
        (k) => next[k] !== (existing?.[k] ?? false),
      );
      if (existing === null && changed.length === 0) {
        // Nothing to delegate — keep the "no row" canonical state.
        return { ...next, version: 0 };
      }

      let row;
      if (existing === null) {
        // Two concurrent first-PATCHes: the loser's unique-key violation maps
        // to the same conflict response as a stale version.
        try {
          row = await tx.companyDelegationPolicy.create({ data: { companyId, ...next } });
        } catch (e) {
          if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
            throw new VersionConflictError('DELEGATION_POLICY');
          }
          throw e;
        }
      } else {
        const { count } = await tx.companyDelegationPolicy.updateMany({
          where: { companyId, version: input.expectedVersion },
          data: { ...next, version: { increment: 1 } },
        });
        if (count === 0) throw new VersionConflictError('DELEGATION_POLICY');
        row = { ...existing, ...next, version: input.expectedVersion + 1 };
      }

      if (changed.length > 0) {
        await recordCompanyAuditLog(tx, {
          companyId,
          actor,
          action: 'DELEGATION_POLICY_UPDATED',
          entityType: 'COMPANY',
          entityId: companyId,
          changedFields: Object.fromEntries(
            changed.map((k) => [k, { before: existing?.[k] ?? false, after: next[k] }]),
          ),
        });
      }
      return {
        siteCreate: row.siteCreate,
        siteUpdate: row.siteUpdate,
        deptManage: row.deptManage,
        placement: row.placement,
        employeeOnboard: row.employeeOnboard,
        memberSuspend: row.memberSuspend,
        memberExit: row.memberExit,
        scheduleManage: row.scheduleManage,
        leavePolicyManage: row.leavePolicyManage,
        operationManage: row.operationManage,
        employeeInvite: row.employeeInvite,
        machineryCategoryManage: row.machineryCategoryManage,
        version: row.version,
      };
    });
  }
}
