import { randomBytes, createHash } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import type { ActorContext } from '../organization/types.js';
import { auditEntry } from '../organization/service.js';
import { OrgEntityNotFoundError, OrgValidationError } from '../organization/errors.js';
import { AppError } from '../../common/errors/app-error.js';
import {
  findRoleTemplate,
  PLACEMENT_ROLE_CATEGORY,
  PROJECT_LEADERSHIP_KEYS,
} from '../setup/role-templates.js';
import { AccessDeniedError } from '../access-control/errors.js';
import type { ScopeTarget } from '../access-control/service.js';
import { passwordService } from '../identity/password.js';
import type { MailService } from '../mail/service.js';
import type { Authorizer } from '../department/service.js';
import { ForbiddenError } from '../../common/errors/app-error.js';
import { ensurePlacementRoleAssignment, MACHINERY_REQUEST_CREATE_OP } from './repository.js';
import {
  buildClaimUrl,
  type ClaimDelivery,
  type ClaimTokenPurposeValue,
} from '../../common/claim-url.js';

export type { ClaimDelivery } from '../../common/claim-url.js';

const CLAIM_TTL_MS = 24 * 60 * 60 * 1000;

/** Department categories whose active membership enables the delegated
 *  (scoped) employee invite. Membership in any one of these departments,
 *  inside the caller's authorized boundary, is sufficient — behaviour for
 *  SAFETY is unchanged because the category set is additive only. */
const DELEGATED_INVITE_CATEGORIES = [
  'SAFETY',
  'MACHINERY',
  'OPERATIONS',
  'SITE_ENGINEERING',
  'QUALITY',
  'STORE',
  'PROCUREMENT',
  'KITCHEN',
  'CUSTOM',
] as const;
export function normalizeClaimToken(raw: string): string {
  const trimmed = raw.trim();
  const match = /^(?:token[:=_-\s]*)?([0-9a-f]{64})$/i.exec(trimmed);
  if (match?.[1]) {
    return match[1].toLowerCase();
  }
  return trimmed;
}

const hashToken = (raw: string) => {
  const normalized = normalizeClaimToken(raw);
  return createHash('sha256').update(normalized).digest('hex');
};

export { resolveClaimOrigin, claimPathFor } from '../../common/claim-url.js';

function assertValidId(id: string, name = 'employeeId'): void {
  if (!id || id === 'undefined' || id === 'null' || id.trim() === '') {
    throw new OrgValidationError(name, `Valid ${name} required`);
  }
}

export class EmployeeAccessService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly cache?: import('../auth/cache.js').UserProfileCache,
    private readonly mailService?: MailService,
    private readonly appBaseUrl = 'http://localhost:3000',
    private readonly claimUrlOrigins: readonly string[] = [],
    private readonly requireHttpsOrigin = false,
    private readonly authorizer?: Authorizer,
    private readonly operationEnforcer?: import('../operation/machinery-map.js').DepartmentOperationEnforcer,
  ) {}

  /** Build the trusted claim URL — null when no configured origin exists. */
  private claimUrlFor(
    purpose: ClaimTokenPurposeValue,
    raw: string,
    requestOrigin?: string,
  ): string | null {
    return buildClaimUrl(
      purpose,
      raw,
      requestOrigin,
      this.claimUrlOrigins,
      this.appBaseUrl,
      this.requireHttpsOrigin,
    );
  }

  /** Post-commit invite email — honest delivery status, never throws. */
  private async deliverInvite(
    to: string | undefined,
    employeeName: string,
    companyName: string,
    claimCode: string,
    claimUrl: string | null,
  ): Promise<ClaimDelivery> {
    if (this.mailService === undefined || to === undefined || to === '') {
      return 'NOT_ATTEMPTED';
    }
    try {
      const res = await this.mailService.sendEmployeeInvitation({
        to,
        employeeName,
        companyName,
        claimCode,
        ...(claimUrl !== null ? { claimUrl } : {}),
      });
      if (!res.success) {
        console.error('[employee-invite] email delivery failed:', res.error ?? 'unknown error');
        return 'EMAIL_FAILED';
      }
      return 'EMAIL_SENT';
    } catch (err) {
      console.error(
        '[employee-invite] email delivery threw:',
        err instanceof Error ? err.message : String(err),
      );
      return 'EMAIL_FAILED';
    }
  }

  /**
   * Delegated invite for scoped callers (PI/PD). Company-wide EMPLOYEE_INVITE
   * holders keep the plain invite path. Scoped holders need the company
   * "employeeInvite" switch ON plus EMPLOYEE_INVITE at the scope of an ACTIVE
   * SAFETY-category department where the employee holds an open membership —
   * the literal Phase 1 boundary. The scoped path also grants the
   * least-privilege EMPLOYEE role at COMPANY scope inside the same
   * transaction so the claimed account can self-serve immediately; the
   * caller cannot choose any other role.
   */
  async scopedInvite(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    loginId: string,
    loginIdType = 'EMAIL',
    frontendUrl?: string,
  ) {
    const grantEmployeeRole = !(await this.assertInviteGate(actor, companyId, employeeId));
    return this.inviteInternal(
      actor,
      companyId,
      employeeId,
      loginId,
      loginIdType,
      frontendUrl,
      grantEmployeeRole,
    );
  }

  /** Delegated resend — same gate as scopedInvite, no role re-grant (a
   *  deliberate admin revoke must not be silently undone). */
  async scopedResend(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    frontendUrl?: string,
  ) {
    await this.assertInviteGate(actor, companyId, employeeId);
    return this.resend(actor, companyId, employeeId, frontendUrl);
  }

  /**
   * Invite gate: returns true for company-wide holders (plain invite, no
   * auto-grant); otherwise validates flag + in-boundary safety membership
   * and returns false so the caller auto-grants EMPLOYEE.
   */
  private async assertInviteGate(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
  ): Promise<boolean> {
    assertValidId(employeeId, 'employeeId');
    if (this.authorizer === undefined) {
      throw new AppError(500, 'AUTHORIZER_MISSING', 'scoped invite requires an authorizer');
    }
    const companyTarget: ScopeTarget = { companyId, scopeType: 'COMPANY', scopeId: companyId };
    const companyWide =
      this.authorizer.hasPermission !== undefined &&
      (await this.authorizer.hasPermission(actor.actorId, 'EMPLOYEE_INVITE', companyTarget));
    if (companyWide) return true;
    const delegated =
      this.authorizer.delegationEnabled === undefined
        ? false
        : await this.authorizer.delegationEnabled(companyId, 'employeeInvite');
    if (!delegated) {
      throw new ForbiddenError(
        'DELEGATION_DISABLED',
        'company has not enabled delegated employee invites (employeeInvite)',
      );
    }
    // Effective memberships only: started and not yet ended. A future-dated
    // or already-ended placement must never authorize an invite.
    const now = new Date();
    const memberships = await this.prisma.departmentMembership.findMany({
      where: {
        companyId,
        employeeId,
        startedAt: { lte: now },
        OR: [{ endedAt: null }, { endedAt: { gt: now } }],
        department: {
          is: { status: 'ACTIVE', category: { in: [...DELEGATED_INVITE_CATEGORIES] } },
        },
      },
      select: {
        department: {
          select: {
            id: true,
            category: true,
            scopeType: true,
            projectId: true,
            siteId: true,
            companyId: true,
          },
        },
      },
    });
    for (const m of memberships) {
      const d = m.department;
      const target: ScopeTarget =
        d.scopeType === 'SITE' && d.siteId !== null
          ? { companyId: d.companyId, scopeType: 'SITE', scopeId: d.siteId }
          : d.scopeType === 'PROJECT' && d.projectId !== null
            ? { companyId: d.companyId, scopeType: 'PROJECT', scopeId: d.projectId }
            : { companyId: d.companyId, scopeType: 'COMPANY', scopeId: d.companyId };
      if (!(await this.inviteInBoundary(actor, target))) continue;
      if (d.category === 'MACHINERY' && this.operationEnforcer !== undefined) {
        try {
          const deptId = (m.department as { id?: string }).id;
          if (typeof deptId === 'string') {
            await this.operationEnforcer(actor, companyId, deptId, 'MACHINERY_EMPLOYEE_INVITE');
          }
        } catch {
          // The operation is disabled or unassigned at THIS department — but
          // another membership may still authorize the invite, so keep scanning.
          continue;
        }
      }
      return false;
    }
    throw new AccessDeniedError();
  }

  private async inviteInBoundary(actor: ActorContext, target: ScopeTarget): Promise<boolean> {
    if (this.authorizer === undefined) return false;
    if (this.authorizer.hasPermission === undefined) {
      try {
        await this.authorizer.assertPermission(actor.actorId, 'EMPLOYEE_INVITE', target);
        return true;
      } catch {
        return false;
      }
    }
    return this.authorizer.hasPermission(actor.actorId, 'EMPLOYEE_INVITE', target);
  }

  /** Invite a profile-only employee — suspended principal + one-time code. */
  async invite(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    loginId: string,
    loginIdType = 'EMAIL',
    frontendUrl?: string,
  ) {
    return this.inviteInternal(
      actor,
      companyId,
      employeeId,
      loginId,
      loginIdType,
      frontendUrl,
      false,
    );
  }

  private async inviteInternal(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    loginId: string,
    loginIdType = 'EMAIL',
    frontendUrl?: string,
    grantEmployeeRole = false,
  ) {
    assertValidId(employeeId, 'employeeId');
    const email = loginId.toLowerCase().trim();
    if (loginIdType !== 'EMAIL' || email.length < 3 || email.length > 320) {
      throw new OrgValidationError('loginId', 'valid EMAIL required');
    }
    const raw = randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + CLAIM_TTL_MS);
    const issued = await this.prisma.$transaction(async (tx) => {
      const emp = await tx.employee.findFirst({ where: { id: employeeId, companyId } });
      if (!emp) throw new OrgEntityNotFoundError('EMPLOYEE');
      if (emp.status !== 'ACTIVE')
        throw new AppError(409, 'EMPLOYEE_INACTIVE', 'employee is not active');
      if (emp.workerClass === 'MANAGED_WORKER')
        throw new AppError(
          409,
          'EMPLOYEE_MANAGED_NO_LOGIN',
          'managed workers are account-less by design — invite, claim, and login provisioning are disabled',
        );
      if (emp.principalId !== null)
        throw new AppError(409, 'ALREADY_LINKED', 'employee already has an account');
      const dup = await tx.principal.findUnique({ where: { loginId: email } });
      if (dup) throw new AppError(409, 'LOGIN_ID_TAKEN', 'loginId already exists');
      const placeholder = await passwordService.hash(randomBytes(32).toString('hex'));
      const principal = await tx.principal.create({
        data: {
          loginId: email,
          loginIdType: 'EMAIL',
          type: 'USER',
          status: 'SUSPENDED',
          passwordHash: placeholder,
        },
      });
      const { count } = await tx.employee.updateMany({
        where: { id: employeeId, companyId, principalId: null },
        data: { principalId: principal.id, version: { increment: 1 } },
      });
      if (count !== 1) throw new AppError(409, 'ALREADY_LINKED', 'employee already has an account');
      // Bound invite token: purpose + exact (company, employee, principal).
      await tx.claimToken.create({
        data: {
          principalId: principal.id,
          tokenHash: hashToken(raw),
          expiresAt,
          purpose: 'EMPLOYEE_INVITE',
          companyId,
          employeeId,
        },
      });
      // Scoped-invite only: pre-grant the least-privilege EMPLOYEE role at
      // COMPANY scope so the claimed account can self-serve. Inert while the
      // principal is SUSPENDED; live once the one-time claim completes.
      if (grantEmployeeRole) {
        const tpl = findRoleTemplate('EMPLOYEE');
        let role =
          tpl === undefined
            ? null
            : await tx.role.findFirst({ where: { companyId, key: tpl.key, isSystem: true } });
        if (!role && tpl !== undefined && typeof tx.role.create === 'function') {
          role = await tx.role.create({
            data: { companyId, key: tpl.key, name: tpl.name, isSystem: true },
          });
          for (const permKey of tpl.permissions) {
            const perm = await tx.permission.upsert({
              where: { key: permKey },
              update: {},
              create: { key: permKey, description: `${permKey} permission` },
            });
            await tx.rolePermission.createMany({
              data: [{ roleId: role.id, permissionId: perm.id }],
              skipDuplicates: true,
            });
          }
        }
        if (!role) {
          throw new AppError(
            409,
            'ROLE_NOT_PROVISIONED',
            'EMPLOYEE role template not provisioned for company',
          );
        }
        const assignment = await tx.roleAssignment.create({
          data: {
            principalId: principal.id,
            roleId: role.id,
            companyId,
            scopeType: 'COMPANY',
            grantedByPrincipalId: actor.actorId,
            grantedVia: 'ADMIN',
          },
        });
        await tx.auditLog.create({
          data: auditEntry(actor, {
            action: 'ROLE_ASSIGNMENT_GRANTED',
            entityType: 'ROLE_ASSIGNMENT',
            entityId: assignment.id,
            companyId,
            changedFields: {
              roleKey: { before: null, after: 'EMPLOYEE' },
              scopeType: { before: null, after: 'COMPANY' },
            },
          }) as never,
        });
      }
      if (typeof tx.departmentMembership?.findMany === 'function') {
        // Placement-derived grants cover (a) category-gated departments and
        // (b) any department holding an ACTIVE MACHINERY_REQUEST_CREATE
        // operation (requester eligibility — category-independent).
        const gatedMemberships = await tx.departmentMembership.findMany({
          where: {
            companyId,
            employeeId,
            endedAt: null,
            department: {
              companyId,
              status: 'ACTIVE',
              OR: [
                { category: { in: ['SAFETY', 'MACHINERY'] } },
                {
                  departmentOperations: {
                    some: {
                      operationKey: MACHINERY_REQUEST_CREATE_OP,
                      status: 'ACTIVE',
                    },
                  },
                },
              ],
            },
          },
          select: {
            department: {
              select: {
                id: true,
                category: true,
                scopeType: true,
                siteId: true,
                projectId: true,
                baseHeadOfficeId: true,
              },
            },
          },
        });
        for (const sm of gatedMemberships) {
          const autoRoles = await ensurePlacementRoleAssignment(
            tx,
            companyId,
            principal.id,
            sm.department,
            actor.actorId,
          );
          for (const autoRole of autoRoles) {
            await tx.auditLog.create({
              data: auditEntry(actor, {
                action: 'ROLE_ASSIGNMENT_GRANTED',
                entityType: 'ROLE_ASSIGNMENT',
                entityId: autoRole.assignmentId,
                companyId,
                changedFields: {
                  roleKey: { before: null, after: autoRole.roleKey },
                  reason: { before: null, after: 'auto-assigned via placement-gated department' },
                },
              }) as never,
            });
          }
        }
      }
      await tx.auditLog.create({
        data: auditEntry(actor, {
          action: 'EMPLOYEE_INVITED',
          entityType: 'EMPLOYEE',
          entityId: employeeId,
          companyId,
        }) as never,
      });
      const company = await tx.company.findUnique({
        where: { id: companyId },
        select: { name: true },
      });
      return { employeeName: emp.displayName, companyName: company?.name ?? '' };
    });
    const claimUrl = this.claimUrlFor('EMPLOYEE_INVITE', raw, frontendUrl);
    // Email is sent AFTER the transaction commits — the response reports
    // the real outcome; the one-time code is always returned for handoff.
    const delivery = await this.deliverInvite(
      email,
      issued.employeeName,
      issued.companyName,
      raw,
      claimUrl,
    );
    return { claimCode: raw, claimUrl, expiresAt, delivery };
  }

  /** Reissue — close prior unconsumed INVITE codes for this
   *  (principal, company), mint a new bound one-time code. A platform
   *  onboard token on the same principal is never touched. Rejected when
   *  the account was already claimed — a minted code could never activate. */
  async resend(actor: ActorContext, companyId: string, employeeId: string, frontendUrl?: string) {
    assertValidId(employeeId, 'employeeId');
    const raw = randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + CLAIM_TTL_MS);
    const issued = await this.prisma.$transaction(async (tx) => {
      const emp = await tx.employee.findFirst({
        where: { id: employeeId, companyId, principalId: { not: null } },
      });
      if (!emp?.principalId) {
        const managed = await tx.employee.findFirst({
          where: { id: employeeId, companyId, workerClass: 'MANAGED_WORKER' },
          select: { id: true },
        });
        if (managed !== null) {
          throw new AppError(
            409,
            'EMPLOYEE_MANAGED_NO_LOGIN',
            'managed workers are account-less by design — invite, claim, and login provisioning are disabled',
          );
        }
        throw new OrgEntityNotFoundError('EMPLOYEE');
      }
      if (emp.status !== 'ACTIVE')
        throw new AppError(409, 'EMPLOYEE_INACTIVE', 'employee is not active');
      const principal = await tx.principal.findUnique({
        where: { id: emp.principalId },
      });
      if (principal?.status === 'ACTIVE') {
        throw new AppError(
          409,
          'ACCOUNT_ALREADY_CLAIMED',
          'account already claimed — no pending invitation',
        );
      }
      const recipientEmail = (principal as { loginId?: string } | null)?.loginId;

      await tx.claimToken.updateMany({
        where: {
          principalId: emp.principalId,
          consumedAt: null,
          purpose: 'EMPLOYEE_INVITE',
          companyId,
        },
        data: { consumedAt: new Date() },
      });
      await tx.claimToken.create({
        data: {
          principalId: emp.principalId,
          tokenHash: hashToken(raw),
          expiresAt,
          purpose: 'EMPLOYEE_INVITE',
          companyId,
          employeeId,
        },
      });
      await tx.auditLog.create({
        data: auditEntry(actor, {
          action: 'EMPLOYEE_INVITE_RESENT',
          entityType: 'EMPLOYEE',
          entityId: employeeId,
          companyId,
        }) as never,
      });
      const company = await tx.company.findUnique({
        where: { id: companyId },
        select: { name: true },
      });
      return { recipientEmail, employeeName: emp.displayName, companyName: company?.name ?? '' };
    });
    const claimUrl = this.claimUrlFor('EMPLOYEE_INVITE', raw, frontendUrl);
    const delivery = await this.deliverInvite(
      issued.recipientEmail,
      issued.employeeName,
      issued.companyName,
      raw,
      claimUrl,
    );
    return { claimCode: raw, claimUrl, expiresAt, delivery };
  }

  async listAssignments(companyId: string, employeeId: string) {
    assertValidId(employeeId, 'employeeId');
    const emp = await this.prisma.employee.findFirst({ where: { id: employeeId, companyId } });
    if (!emp) throw new OrgEntityNotFoundError('EMPLOYEE');
    if (!emp.principalId) return [];
    const assignments = await this.prisma.roleAssignment.findMany({
      where: { companyId, principalId: emp.principalId, revokedAt: null },
      include: {
        role: { select: { key: true, name: true } },
        headOffice: {
          select: {
            id: true,
            code: true,
            name: true,
            isPrimary: true,
            status: true,
          },
        },
        project: {
          select: {
            id: true,
            code: true,
            name: true,
            status: true,
            headOfficeId: true,
            headOffice: {
              select: {
                id: true,
                code: true,
                name: true,
              },
            },
          },
        },
        site: {
          select: {
            id: true,
            code: true,
            name: true,
            projectId: true,
            status: true,
            project: {
              select: {
                id: true,
                code: true,
                name: true,
                status: true,
                headOfficeId: true,
                headOffice: {
                  select: {
                    id: true,
                    code: true,
                    name: true,
                  },
                },
              },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    return assignments.map((a) => {
      const headOffice =
        a.headOffice ?? a.project?.headOffice ?? a.site?.project.headOffice ?? null;
      const headOfficeId = a.headOfficeId ?? headOffice?.id ?? null;

      const project = a.project ?? a.site?.project ?? null;
      const projectId = a.projectId ?? a.site?.projectId ?? null;

      const site = a.site ?? null;
      const siteId = a.siteId ?? null;

      const scopeId =
        a.scopeType === 'HEAD_OFFICE'
          ? headOfficeId
          : a.scopeType === 'PROJECT'
            ? projectId
            : a.scopeType === 'SITE'
              ? siteId
              : null;

      return {
        ...a,
        headOfficeId,
        headOffice,
        projectId,
        project,
        siteId,
        site,
        scopeId,
      };
    });
  }

  /** Grant a whitelisted role at its required scope shape. */
  async grant(
    actor: ActorContext,
    companyId: string,
    input: { employeeId: string; roleKey: string; scopeType: string; scopeId?: string | null },
  ) {
    assertValidId(input.employeeId, 'employeeId');
    const tpl = findRoleTemplate(input.roleKey);
    if (!tpl) throw new OrgValidationError('roleKey', 'not an assignable tenant role template');
    if (tpl.scopeShape !== input.scopeType) {
      throw new OrgValidationError('scopeType', `${tpl.key} requires ${tpl.scopeShape} scope`);
    }
    const isProjectLeadership = PROJECT_LEADERSHIP_KEYS.has(tpl.key);
    return this.prisma.$transaction(async (tx) => {
      const emp = await tx.employee.findFirst({ where: { id: input.employeeId, companyId } });
      if (!emp) throw new OrgEntityNotFoundError('EMPLOYEE');
      if (emp.status !== 'ACTIVE' || !emp.principalId) {
        throw new AppError(
          409,
          'EMPLOYEE_NOT_LINKED',
          'employee must be ACTIVE with a linked account',
        );
      }
      // Self-grant denial: an administrator may not grant roles to themselves
      // (prevents privilege escalation across ownership, admin, finance, and
      // project leadership roles).
      const isSelfGrantBlocked =
        isProjectLeadership ||
        tpl.key === 'COMPANY_OWNER' ||
        tpl.key === 'HO_ADMIN' ||
        tpl.key === 'FINANCE_MANAGER' ||
        tpl.key === 'FINANCE_STAFF' ||
        tpl.key === 'SAFETY_HEAD';
      if (isSelfGrantBlocked && emp.principalId === actor.actorId) {
        throw new AccessDeniedError();
      }
      const principal = await tx.principal.findUnique({ where: { id: emp.principalId } });
      if (principal?.status !== 'ACTIVE' || principal.type !== 'USER') {
        throw new AppError(409, 'PRINCIPAL_INACTIVE', 'linked account must be an active user');
      }
      // Placement-gated roles bind to placement: the employee must hold an
      // effective membership in an ACTIVE department of the required category
      // (FINANCE → finance ops, SAFETY → hazard reviewers). Category is
      // authoritative — name/baseHeadOfficeId never identify it.
      const placementCategory = PLACEMENT_ROLE_CATEGORY[tpl.key];
      if (placementCategory !== undefined) {
        const now = new Date();
        const membership = await tx.departmentMembership.findFirst({
          where: {
            companyId,
            employeeId: emp.id,
            startedAt: { lte: now },
            OR: [{ endedAt: null }, { endedAt: { gt: now } }],
            department: { is: { category: placementCategory, status: 'ACTIVE' } },
          },
          select: { id: true },
        });
        if (membership === null) {
          throw new AppError(
            409,
            `${placementCategory}_MEMBERSHIP_REQUIRED`,
            `${placementCategory.toLowerCase()} roles require an active membership in an active ${placementCategory} department`,
          );
        }
      }
      let role = await tx.role.findFirst({ where: { companyId, key: tpl.key, isSystem: true } });
      if (!role && typeof tx.role.create === 'function') {
        role = await tx.role.create({
          data: { companyId, key: tpl.key, name: tpl.name, isSystem: true },
        });
        for (const permKey of tpl.permissions) {
          const perm = await tx.permission.upsert({
            where: { key: permKey },
            update: {},
            create: { key: permKey, description: `${permKey} permission` },
          });
          await tx.rolePermission.createMany({
            data: [{ roleId: role.id, permissionId: perm.id }],
            skipDuplicates: true,
          });
        }
      }
      if (!role)
        throw new AppError(
          409,
          'ROLE_NOT_PROVISIONED',
          'role template not provisioned for company',
        );
      // Scope-shape check: COMPANY = null ids; HEAD_OFFICE = primary HO; PROJECT/SITE = owned by company.
      const scopeData: Record<string, unknown> = { scopeType: input.scopeType };
      const scopeFilter: Record<string, unknown> = {
        headOfficeId: null,
        projectId: null,
        siteId: null,
      };
      let project: { id: string; status: string } | null = null;
      if (input.scopeType === 'HEAD_OFFICE') {
        const ho = input.scopeId
          ? await tx.headOffice.findFirst({
              where: { id: input.scopeId, companyId, isPrimary: true, status: 'ACTIVE' },
            })
          : await tx.headOffice.findFirst({
              where: { companyId, isPrimary: true, status: 'ACTIVE' },
            });
        if (!ho) throw new OrgValidationError('scopeId', 'must be the company primary head office');
        scopeData.headOfficeId = ho.id;
        scopeFilter.headOfficeId = ho.id;
      } else if (input.scopeType === 'PROJECT') {
        project = await tx.project.findFirst({
          where: { id: input.scopeId ?? '', companyId },
        });
        if (!project)
          throw new OrgValidationError('scopeId', 'must be a valid project in this company');
        // Leadership appointments only land on live projects.
        if (isProjectLeadership && project.status !== 'ACTIVE') {
          throw new OrgValidationError('scopeId', 'project must be ACTIVE for this role');
        }
        scopeData.projectId = input.scopeId;
        scopeFilter.projectId = input.scopeId;
      } else if (input.scopeType === 'SITE') {
        const site = await tx.site.findFirst({
          where: { id: input.scopeId ?? '', companyId },
        });
        if (!site) throw new OrgValidationError('scopeId', 'must be a valid site in this company');
        scopeData.siteId = input.scopeId;
        scopeFilter.siteId = input.scopeId;
      } else if (input.scopeType === 'COMPANY') {
        if (input.scopeId !== undefined && input.scopeId !== null)
          throw new OrgValidationError('scopeId', 'COMPANY scope has no scopeId');
      }
      const dup = await tx.roleAssignment.findFirst({
        where: {
          companyId,
          principalId: emp.principalId,
          roleId: role.id,
          scopeType: input.scopeType as never,
          ...scopeFilter,
          revokedAt: null,
        },
      });
      if (dup) throw new AppError(409, 'ASSIGNMENT_EXISTS', 'assignment already active');

      // One active PD/PI per project: lock the project row so concurrent
      // grants serialize, then replace any other current holder of this role
      // on this project. A director may still hold other projects — the lock
      // and uniqueness are scoped to (project, role), not to the employee.
      if (isProjectLeadership && project !== null) {
        await tx.$queryRaw`SELECT id FROM "Project" WHERE id = ${project.id}::uuid FOR UPDATE`;
        const holders = await tx.roleAssignment.findMany({
          where: {
            companyId,
            roleId: role.id,
            scopeType: 'PROJECT' as never,
            projectId: project.id,
            revokedAt: null,
          },
        });
        for (const holder of holders) {
          await tx.roleAssignment.update({
            where: { id: holder.id },
            data: { revokedAt: new Date() },
          });
          await tx.auditLog.create({
            data: auditEntry(actor, {
              action: 'ROLE_ASSIGNMENT_REPLACED',
              entityType: 'ROLE_ASSIGNMENT',
              entityId: holder.id,
              companyId,
              changedFields: {
                roleKey: { before: tpl.key, after: tpl.key },
                replacedByPrincipalId: { before: null, after: emp.principalId },
              },
            }) as never,
          });
          if (this.cache) await this.cache.invalidate(holder.principalId);
        }
      }
      const assignment = await tx.roleAssignment.create({
        data: {
          principalId: emp.principalId,
          roleId: role.id,
          companyId,
          scopeType: input.scopeType as never,
          grantedVia: 'ADMIN',
          ...(scopeData.headOfficeId !== undefined
            ? { headOfficeId: scopeData.headOfficeId as string }
            : {}),
          ...(scopeData.projectId !== undefined
            ? { projectId: scopeData.projectId as string }
            : {}),
          ...(scopeData.siteId !== undefined ? { siteId: scopeData.siteId as string } : {}),
          grantedByPrincipalId: actor.actorId,
        },
      });
      await tx.auditLog.create({
        data: auditEntry(actor, {
          action: 'ROLE_ASSIGNMENT_GRANTED',
          entityType: 'ROLE_ASSIGNMENT',
          entityId: assignment.id,
          companyId,
          changedFields: {
            roleKey: { before: null, after: tpl.key },
            scopeType: { before: null, after: input.scopeType },
          },
        }) as never,
      });
      if (this.cache && emp.principalId) {
        await this.cache.invalidate(emp.principalId);
      }
      return assignment;
    });
  }

  async revoke(actor: ActorContext, companyId: string, assignmentId: string) {
    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.roleAssignment.findFirst({
        where: { id: assignmentId, companyId, revokedAt: null },
        include: { role: { select: { key: true } } },
      });
      if (!existing) throw new OrgEntityNotFoundError('ROLE_ASSIGNMENT');
      if (existing.role?.key === 'COMPANY_OWNER') {
        if (typeof (tx as { $executeRaw?: unknown }).$executeRaw === 'function') {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`owner-revoke:${companyId}`}))`;
        }
        const activeOwners = await tx.roleAssignment.count({
          where: { companyId, revokedAt: null, role: { key: 'COMPANY_OWNER' } },
        });
        if (activeOwners <= 1) {
          throw new OrgValidationError(
            'assignmentId',
            'Cannot revoke the last active COMPANY_OWNER role assignment',
          );
        }
      }
      await tx.roleAssignment.update({
        where: { id: assignmentId },
        data: { revokedAt: new Date() },
      });
      await tx.auditLog.create({
        data: auditEntry(actor, {
          action: 'ROLE_ASSIGNMENT_REVOKED',
          entityType: 'ROLE_ASSIGNMENT',
          entityId: assignmentId,
          companyId,
        }) as never,
      });
      if (this.cache && existing.principalId) {
        await this.cache.invalidate(existing.principalId);
      }
      return { id: assignmentId, revoked: true };
    });
  }
}
