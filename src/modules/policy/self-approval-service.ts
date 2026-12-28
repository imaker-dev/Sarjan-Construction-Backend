import type { Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import type { ActorContext } from '../organization/types.js';
import { AppError, ForbiddenError } from '../../common/errors/app-error.js';
import {
  SELF_APPROVAL_ACTOR_TYPES,
  SELF_APPROVAL_CATALOGUE,
  isSelfApprovalAction,
  type SelfApprovalAction,
  type SelfApprovalActorType,
} from './self-approval-catalogue.js';

type Db = PrismaClient | Prisma.TransactionClient;

/** Metadata returned when a self-decision is policy-authorized — every
 *  field the decision's audit/event record must carry. */
export interface SelfApprovalGrant {
  readonly selfApproved: true;
  readonly policyVersion: number;
  readonly actorType: SelfApprovalActorType;
  readonly actorRoleKey: string;
  readonly actorScope: {
    readonly scopeType: string;
    readonly headOfficeId: string | null;
    readonly projectId: string | null;
    readonly siteId: string | null;
  };
}

const ADMIN_ROLE_KEYS = new Set(['COMPANY_OWNER', 'HO_ADMIN']);
const ROLE_TO_ACTOR_TYPE: ReadonlyMap<string, SelfApprovalActorType> = new Map([
  ['COMPANY_OWNER', 'ADMIN'],
  ['HO_ADMIN', 'ADMIN'],
  ['PROJECT_DIRECTOR', 'PD'],
  ['PROJECT_INCHARGE', 'PI'],
]);

/** Precedence when several of the actor's live roles both cover the item
 *  and are policy-enabled — the most senior authority is recorded. */
const ACTOR_TYPE_PRECEDENCE: readonly SelfApprovalActorType[] = ['ADMIN', 'PD', 'PI'];

interface LiveRoleGrant {
  roleKey: string;
  actorType: SelfApprovalActorType;
  scopeType: string;
  headOfficeId: string | null;
  projectId: string | null;
  siteId: string | null;
}

/**
 * Company-controlled self-approval policy.
 *
 * THE ONE RULE for open items: the policy is evaluated live at decision
 * time, never pinned at creation. Enabling or disabling a grant takes
 * effect immediately for every open item, including items created before
 * the change. Disabling never rewrites history — decisions already made
 * keep their recorded policy version in audit.
 */
export class SelfApprovalPolicyService {
  constructor(private readonly prisma: PrismaClient) {}

  // ------------------------------------------------------------------
  // Decision-time evaluation
  // ------------------------------------------------------------------

  /**
   * Evaluate whether `actor` may decide an item they themselves created /
   * submitted / proposed. Call exactly where the hard-coded self-check
   * fired, only when the caller has already determined the actor IS the
   * creator. Returns the grant metadata for audit enrichment when allowed;
   * throws `originalError` when the policy does not authorize the decision
   * (including when the actor holds no PI/PD/ADMIN role at all).
   *
   * Ordering contract: callers must evaluate API-permission and operation
   * authority BEFORE this check, so a missing permission never surfaces as
   * a misleading self-approval error.
   */
  async enforceSelfApproval(
    db: Db | null,
    actor: ActorContext,
    companyId: string,
    action: SelfApprovalAction,
    item: { projectId?: string | null; siteId?: string | null },
    originalError: Error,
  ): Promise<SelfApprovalGrant> {
    const grant = await this.evaluate(db ?? this.prisma, actor.actorId, companyId, action, item);
    if (grant === null) throw originalError;
    return grant;
  }

  /** Non-throwing evaluation — null when self-approval is not authorized. */
  async evaluate(
    db: Db,
    principalId: string,
    companyId: string,
    action: SelfApprovalAction,
    item: { projectId?: string | null; siteId?: string | null },
  ): Promise<SelfApprovalGrant | null> {
    const grants = await this.resolveLiveRoleGrants(db, companyId, principalId);
    if (grants.length === 0) return null;

    // Resolve the item's project/head-office chain once — a site's project
    // and head office decide coverage for project- and head-office-scoped
    // roles.
    const itemCtx = await this.resolveItemContext(db, companyId, item);

    // Covering grants in precedence order — the first policy-enabled one wins.
    const covering = grants
      .filter((g) => this.covers(g, itemCtx))
      .sort(
        (a, b) =>
          ACTOR_TYPE_PRECEDENCE.indexOf(a.actorType) - ACTOR_TYPE_PRECEDENCE.indexOf(b.actorType),
      );
    if (covering.length === 0) return null;

    const states = await this.loadStates(db, companyId, action);
    const version = await this.currentVersion(db, companyId);
    for (const g of covering) {
      if (states.get(g.actorType) === true) {
        return {
          selfApproved: true,
          policyVersion: version,
          actorType: g.actorType,
          actorRoleKey: g.roleKey,
          actorScope: {
            scopeType: g.scopeType,
            headOfficeId: g.headOfficeId,
            projectId: g.projectId,
            siteId: g.siteId,
          },
        };
      }
    }
    return null;
  }

  /** Audit-enrichment payload builder — call sites merge this into their
   *  event/audit payload so creator/decider identity, policy version, and
   *  actor role/scope are never implied. */
  auditEnrichment(grant: SelfApprovalGrant, creatorPrincipalId: string | null): {
    selfApproved: true;
    selfApproval: {
      policyVersion: number;
      actorType: string;
      actorRoleKey: string;
      actorScope: {
        scopeType: string;
        headOfficeId: string | null;
        projectId: string | null;
        siteId: string | null;
      };
      creatorPrincipalId: string | null;
    };
  } {
    return {
      selfApproved: true,
      selfApproval: {
        policyVersion: grant.policyVersion,
        actorType: grant.actorType,
        actorRoleKey: grant.actorRoleKey,
        actorScope: grant.actorScope,
        creatorPrincipalId,
      },
    };
  }

  // ------------------------------------------------------------------
  // Live role resolution — never a stored role name
  // ------------------------------------------------------------------

  private async resolveLiveRoleGrants(
    db: Db,
    companyId: string,
    principalId: string,
  ): Promise<LiveRoleGrant[]> {
    const now = new Date();
    const rows = await db.roleAssignment.findMany({
      where: {
        companyId,
        principalId,
        revokedAt: null,
        OR: [{ effectiveFrom: null }, { effectiveFrom: { lte: now } }],
        AND: [{ OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }] }],
        role: { isSystem: true, key: { in: [...ROLE_TO_ACTOR_TYPE.keys()] } },
      },
      select: {
        scopeType: true,
        headOfficeId: true,
        projectId: true,
        siteId: true,
        role: { select: { key: true } },
      },
    });
    const out: LiveRoleGrant[] = [];
    for (const r of rows) {
      const actorType = ROLE_TO_ACTOR_TYPE.get(r.role.key);
      if (actorType === undefined) continue;
      out.push({
        roleKey: r.role.key,
        actorType,
        scopeType: r.scopeType,
        headOfficeId: r.headOfficeId,
        projectId: r.projectId,
        siteId: r.siteId,
      });
    }
    return out;
  }

  private async resolveItemContext(
    db: Db,
    companyId: string,
    item: { projectId?: string | null; siteId?: string | null },
  ): Promise<{ projectId: string | null; siteId: string | null; headOfficeId: string | null }> {
    let projectId = item.projectId ?? null;
    const siteId = item.siteId ?? null;
    let headOfficeId: string | null = null;
    if (siteId !== null) {
      const site = await db.site.findFirst({
        where: { id: siteId, companyId },
        select: { projectId: true, project: { select: { headOfficeId: true } } },
      });
      if (site !== null) {
        projectId = projectId ?? site.projectId;
        headOfficeId = site.project.headOfficeId;
      }
    }
    if (headOfficeId === null && projectId !== null) {
      const project = await db.project.findFirst({
        where: { id: projectId, companyId },
        select: { headOfficeId: true },
      });
      headOfficeId = project?.headOfficeId ?? null;
    }
    return { projectId, siteId, headOfficeId };
  }

  private covers(
    g: LiveRoleGrant,
    item: { projectId: string | null; siteId: string | null; headOfficeId: string | null },
  ): boolean {
    if (g.scopeType === 'COMPANY') return true;
    if (g.scopeType === 'HEAD_OFFICE') {
      return g.headOfficeId !== null && g.headOfficeId === item.headOfficeId;
    }
    if (g.scopeType === 'PROJECT') {
      return g.projectId !== null && g.projectId === item.projectId;
    }
    if (g.scopeType === 'SITE') {
      return g.siteId !== null && g.siteId === item.siteId;
    }
    return false;
  }

  private async loadStates(
    db: Db,
    companyId: string,
    action: SelfApprovalAction,
  ): Promise<Map<SelfApprovalActorType, boolean>> {
    const rows = await db.companySelfApprovalPolicyState.findMany({
      where: { companyId, actionKey: action },
      select: { actorType: true, enabled: true },
    });
    const map = new Map<SelfApprovalActorType, boolean>();
    for (const r of rows) map.set(r.actorType as SelfApprovalActorType, r.enabled);
    return map;
  }

  private async currentVersion(db: Db, companyId: string): Promise<number> {
    const latest = await db.companySelfApprovalPolicyVersion.findFirst({
      where: { companyId },
      orderBy: { version: 'desc' },
      select: { version: true },
    });
    return latest?.version ?? 0;
  }

  // ------------------------------------------------------------------
  // Configuration API
  // ------------------------------------------------------------------

  /** Company administrator gate for the configuration API: live, active,
   *  unrevoked COMPANY_OWNER or HO_ADMIN system role at company scope.
   *  Checked live on every call — never inferred. */
  async assertCompanyAdmin(actor: ActorContext, companyId: string): Promise<void> {
    const grants = await this.resolveLiveRoleGrants(this.prisma, companyId, actor.actorId);
    const isAdmin = grants.some((g) => g.actorType === 'ADMIN' && ADMIN_ROLE_KEYS.has(g.roleKey));
    if (!isAdmin) {
      throw new ForbiddenError(
        'COMPANY_ADMIN_REQUIRED',
        'self-approval policy configuration requires an active COMPANY_OWNER or HO_ADMIN role',
      );
    }
  }

  /** Full policy read: current matrix, version, and the catalogue with the
   *  authority each action still requires beyond the self-approval grant. */
  async getPolicy(actor: ActorContext, companyId: string) {
    const [versionRow, states] = await Promise.all([
      this.prisma.companySelfApprovalPolicyVersion.findFirst({
        where: { companyId },
        orderBy: { version: 'desc' },
        select: { version: true, createdAt: true, changedByPrincipalId: true },
      }),
      this.prisma.companySelfApprovalPolicyState.findMany({
        where: { companyId },
        select: { actionKey: true, actorType: true, enabled: true },
      }),
    ]);
    const stateMap = new Map<string, boolean>();
    for (const s of states) stateMap.set(`${s.actionKey}:${s.actorType}`, s.enabled);
    return {
      version: versionRow?.version ?? 0,
      updatedAt: versionRow?.createdAt.toISOString() ?? null,
      updatedByPrincipalId: versionRow?.changedByPrincipalId ?? null,
      openTasksRule:
        'The policy is evaluated live at decision time, never pinned at creation. Enabling or disabling takes effect immediately for every open item, including items created before the change. Decisions already made keep their recorded policy version — history is never rewritten.',
      actions: SELF_APPROVAL_CATALOGUE.map((entry) => ({
        action: entry.action,
        label: entry.label,
        description: entry.description,
        creatorIdentity: entry.creatorIdentity,
        requiredAuthority: entry.requiredAuthority,
        grants: Object.fromEntries(
          SELF_APPROVAL_ACTOR_TYPES.map((t) => [
            t,
            stateMap.get(`${entry.action}:${t}`) ?? false,
          ]),
        ),
      })),
    };
  }

  /** Versioned, audited configuration change. `changes` is a list of
   *  (action, actorType, enabled) deltas; unknown actions are rejected —
   *  the catalogue is closed. */
  async updatePolicy(
    actor: ActorContext,
    companyId: string,
    input: {
      expectedVersion: number;
      changes: { action: string; actorType: string; enabled: boolean }[];
      note?: string;
    },
  ) {
    await this.assertCompanyAdmin(actor, companyId);
    if (input.changes.length === 0) {
      throw new AppError(422, 'POLICY_CHANGES_REQUIRED', 'at least one change is required');
    }
    for (const c of input.changes) {
      if (!isSelfApprovalAction(c.action)) {
        throw new AppError(
          422,
          'POLICY_ACTION_UNKNOWN',
          `unknown self-approval action '${c.action}' — the catalogue is closed; new actions must be added deliberately in code`,
        );
      }
      if (!SELF_APPROVAL_ACTOR_TYPES.includes(c.actorType as SelfApprovalActorType)) {
        throw new AppError(422, 'POLICY_ACTOR_TYPE_UNKNOWN', `unknown actor type '${c.actorType}'`);
      }
    }

    return this.prisma.$transaction(async (tx) => {
      const current = await tx.companySelfApprovalPolicyVersion.findFirst({
        where: { companyId },
        orderBy: { version: 'desc' },
        select: { version: true },
      });
      const currentVersion = current?.version ?? 0;
      if (input.expectedVersion !== currentVersion) {
        throw new AppError(
          409,
          'POLICY_VERSION_CONFLICT',
          `expected version ${input.expectedVersion} but current is ${currentVersion} — re-read the policy before changing it`,
        );
      }
      try {
        return await this.applyChanges(tx, actor, companyId, input, currentVersion);
      } catch (e) {
        // Concurrent writers can both pass the version read; the unique
        // (companyId, version) ledger key serializes them. Translate the
        // loser's unique violation into the same honest conflict a stale
        // reader receives — never a raw 500.
        if (
          typeof e === 'object' &&
          e !== null &&
          (e as { code?: string }).code === 'P2002'
        ) {
          throw new AppError(
            409,
            'POLICY_VERSION_CONFLICT',
            'a concurrent policy update won the version race — re-read the policy before changing it',
          );
        }
        throw e;
      }
    });
  }

  private async applyChanges(
    tx: Prisma.TransactionClient,
    actor: ActorContext,
    companyId: string,
    input: {
      expectedVersion: number;
      changes: { action: string; actorType: string; enabled: boolean }[];
      note?: string;
    },
    currentVersion: number,
  ) {
    {
      const newVersion = currentVersion + 1;
      const now = new Date();
      for (const c of input.changes) {
        await tx.companySelfApprovalPolicyState.upsert({
          where: {
            companyId_actionKey_actorType: {
              companyId,
              actionKey: c.action,
              actorType: c.actorType,
            },
          },
          create: {
            companyId,
            actionKey: c.action,
            actorType: c.actorType,
            enabled: c.enabled,
            policyVersion: newVersion,
            updatedByPrincipalId: actor.actorId,
          },
          update: {
            enabled: c.enabled,
            policyVersion: newVersion,
            updatedByPrincipalId: actor.actorId,
          },
        });
      }
      // Full post-change matrix snapshot — every catalogue action × actor type.
      const allStates = await tx.companySelfApprovalPolicyState.findMany({
        where: { companyId },
        select: { actionKey: true, actorType: true, enabled: true },
      });
      const stateMap = new Map<string, boolean>();
      for (const s of allStates) stateMap.set(`${s.actionKey}:${s.actorType}`, s.enabled);
      const snapshot = Object.fromEntries(
        SELF_APPROVAL_CATALOGUE.map((entry) => [
          entry.action,
          Object.fromEntries(
            SELF_APPROVAL_ACTOR_TYPES.map((t) => [t, stateMap.get(`${entry.action}:${t}`) ?? false]),
          ),
        ]),
      );
      await tx.companySelfApprovalPolicyVersion.create({
        data: {
          companyId,
          version: newVersion,
          changedByPrincipalId: actor.actorId,
          changesJson: input.changes as never,
          snapshotJson: snapshot as never,
          note: input.note ?? null,
        },
      });
      // Canonical audit log — the configuration change is a company-security
      // event and must appear in the same audit stream as every other
      // administrative action.
      await tx.auditLog.create({
        data: {
          eventKey: randomUUID(),
          actorId: actor.actorId,
          actorType: actor.actorType,
          companyId,
          action: 'SELF_APPROVAL_POLICY_UPDATED',
          entityType: 'COMPANY_SELF_APPROVAL_POLICY',
          entityId: companyId,
          metadata: {
            version: newVersion,
            changes: input.changes,
            note: input.note ?? null,
          },
        },
      });
      return {
        version: newVersion,
        changedAt: now.toISOString(),
        applied: input.changes.length,
      };
    }
  }

  /** Version history for audit review. */
  async listVersions(actor: ActorContext, companyId: string, limit: number) {
    const rows = await this.prisma.companySelfApprovalPolicyVersion.findMany({
      where: { companyId },
      orderBy: { version: 'desc' },
      take: Math.min(Math.max(limit, 1), 100),
      select: {
        version: true,
        changedByPrincipalId: true,
        changesJson: true,
        note: true,
        createdAt: true,
      },
    });
    return {
      items: rows.map((r) => ({
        version: r.version,
        changedByPrincipalId: r.changedByPrincipalId,
        changes: r.changesJson,
        note: r.note,
        createdAt: r.createdAt.toISOString(),
      })),
    };
  }
}
