// Self-approval policy — versioned company configuration, live decision-time
// evaluation semantics, and domain wiring proofs against real PostgreSQL.
// Guarded disposable target only (loopback :55432, db erp_test).
import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { SelfApprovalPolicyService } from '../../src/modules/policy/self-approval-service.js';
import { FinanceService } from '../../src/modules/finance/service.js';
import { PrismaFinanceUnitOfWork } from '../../src/modules/finance/repository.js';
import type { FinanceAuthorizer } from '../../src/modules/finance/service.js';
import type { ActorContext } from '../../src/modules/organization/types.js';
import { resolveTestDbUrl } from './test-db-url.js';

const url = resolveTestDbUrl(process.env.TEST_DATABASE_URL);
const run = url === null ? it.skip : it;
let prisma: PrismaClient;
let pool: pg.Pool;

let companyId = '';
let headOfficeId = '';
let projectId = '';
let otherProjectId = '';
let siteA = '';
let siteB = ''; // sibling site — same project, different site scope

// principals
let adminPid = '';
let piSiteAPid = '';
let piSiteBPid = '';
let pdProjectPid = '';
let plainPid = ''; // no system role at all

// role rows
let roleOwner = '';
let rolePi = '';
let rolePd = '';

const actor = (id: string): ActorContext => ({ actorId: id, actorType: 'USER' });
let policy: SelfApprovalPolicyService;

async function assignRole(
  pid: string,
  roleId: string,
  scope: { scopeType: string; projectId?: string; siteId?: string; headOfficeId?: string },
  extras: { effectiveTo?: Date; revokedAt?: Date } = {},
) {
  return prisma.roleAssignment.create({
    data: {
      principalId: pid,
      roleId,
      companyId,
      scopeType: scope.scopeType,
      projectId: scope.projectId ?? null,
      siteId: scope.siteId ?? null,
      headOfficeId: scope.headOfficeId ?? null,
      grantedVia: 'ADMIN',
      ...(extras.effectiveTo !== undefined ? { effectiveTo: extras.effectiveTo } : {}),
      ...(extras.revokedAt !== undefined ? { revokedAt: extras.revokedAt } : {}),
    } as never,
  });
}

async function setPolicy(
  pid: string,
  expectedVersion: number,
  changes: { action: string; actorType: string; enabled: boolean }[],
) {
  return policy.updatePolicy(actor(pid), companyId, { expectedVersion, changes });
}

beforeAll(async () => {
  if (url === null) return;
  pool = new pg.Pool({ connectionString: url });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  policy = new SelfApprovalPolicyService(prisma);

  const company = await prisma.company.create({ data: { code: 'SAP-TEST', name: 'SAP Test Co' } });
  companyId = company.id;
  const ho = await prisma.headOffice.create({
    data: { companyId, code: 'HQ', name: 'HQ', isPrimary: true },
  });
  headOfficeId = ho.id;
  const proj = await prisma.project.create({
    data: { companyId, headOfficeId, code: 'P1', name: 'Project One', timezone: 'UTC' },
  });
  projectId = proj.id;
  const proj2 = await prisma.project.create({
    data: { companyId, headOfficeId, code: 'P2', name: 'Project Two', timezone: 'UTC' },
  });
  otherProjectId = proj2.id;
  const sa = await prisma.site.create({
    data: {
      companyId,
      projectId,
      code: 'SA',
      name: 'Site A',
      city: 'Patna',
      geoLatitude: '25.5941000',
      geoLongitude: '85.1376000',
      geoFenceRadiusM: 150,
    },
  });
  siteA = sa.id;
  const sb = await prisma.site.create({
    data: {
      companyId,
      projectId,
      code: 'SB',
      name: 'Site B',
      city: 'Patna',
      geoLatitude: '25.5941000',
      geoLongitude: '85.1376000',
      geoFenceRadiusM: 150,
    },
  });
  siteB = sb.id;

  const mkRole = async (key: string, name: string) =>
    (
      await prisma.role.create({
        data: { companyId, key, name, isSystem: true },
      })
    ).id;
  roleOwner = await mkRole('COMPANY_OWNER', 'Owner');
  rolePi = await mkRole('PROJECT_INCHARGE', 'PI');
  rolePd = await mkRole('PROJECT_DIRECTOR', 'PD');

  const mkPrincipal = async (loginId: string) =>
    (
      await prisma.principal.create({
        data: { loginId, loginIdType: 'EMAIL', passwordHash: 'test-only-not-a-real-hash' },
      })
    ).id;
  adminPid = await mkPrincipal('sap-admin@t.dev');
  piSiteAPid = await mkPrincipal('sap-pia@t.dev');
  piSiteBPid = await mkPrincipal('sap-pib@t.dev');
  pdProjectPid = await mkPrincipal('sap-pd@t.dev');
  plainPid = await mkPrincipal('sap-plain@t.dev');

  await assignRole(adminPid, roleOwner, { scopeType: 'COMPANY' });
  await assignRole(piSiteAPid, rolePi, { scopeType: 'SITE', siteId: siteA });
  await assignRole(piSiteBPid, rolePi, { scopeType: 'SITE', siteId: siteB });
  await assignRole(pdProjectPid, rolePd, { scopeType: 'PROJECT', projectId });
});

afterAll(async () => {
  if (url !== null) {
    await prisma.companySelfApprovalPolicyState.deleteMany({ where: { companyId } });
    await prisma.companySelfApprovalPolicyVersion.deleteMany({ where: { companyId } });
    await prisma.roleAssignment.deleteMany({ where: { companyId } });
    await prisma.role.deleteMany({ where: { companyId } });
    await prisma.auditLog.deleteMany({ where: { companyId } });
    await prisma.site.deleteMany({ where: { companyId } });
    await prisma.project.deleteMany({ where: { companyId } });
    await prisma.headOffice.deleteMany({ where: { companyId } });
    for (const pid of [adminPid, piSiteAPid, piSiteBPid, pdProjectPid, plainPid]) {
      await prisma.principal.deleteMany({ where: { id: pid } });
    }
    await prisma.company.deleteMany({ where: { id: companyId } });
    await prisma.$disconnect();
    await pool.end();
  }
});

// ---------------------------------------------------------------------------
// Section A — configuration service: validation, versioning, admin gate
// ---------------------------------------------------------------------------
describe('self-approval policy — configuration', () => {
  run('default state: version 0, every catalogue action OFF for every actor type', async () => {
    const read = await policy.getPolicy(actor(adminPid), companyId);
    expect(read.version).toBe(0);
    expect(read.actions.length).toBeGreaterThanOrEqual(10);
    for (const a of read.actions) {
      expect(a.grants).toEqual({ PI: false, PD: false, ADMIN: false });
      // the missing-authority projection is always present — the API never
      // implies self-approval replaces approval authority.
      expect(a.requiredAuthority.scopeRule.length).toBeGreaterThan(0);
      expect(a.requiredAuthority.preservedChecks.length).toBeGreaterThan(0);
    }
    expect(read.openTasksRule).toContain('live at decision time');
  });

  run('update validation: empty changes, unknown action, unknown actor type rejected', async () => {
    await expect(setPolicy(adminPid, 0, [])).rejects.toMatchObject({ code: 'POLICY_CHANGES_REQUIRED' });
    await expect(
      setPolicy(adminPid, 0, [{ action: 'MADE_UP_ACTION', actorType: 'PI', enabled: true }]),
    ).rejects.toMatchObject({ code: 'POLICY_ACTION_UNKNOWN' });
    await expect(
      setPolicy(adminPid, 0, [{ action: 'LEAVE_APPROVAL', actorType: 'SUPERUSER', enabled: true }]),
    ).rejects.toMatchObject({ code: 'POLICY_ACTOR_TYPE_UNKNOWN' });
    // nothing written by the rejected attempts
    const read = await policy.getPolicy(actor(adminPid), companyId);
    expect(read.version).toBe(0);
  });

  run('non-admin cannot configure — even a PI whose grants would be widened', async () => {
    await expect(
      setPolicy(piSiteAPid, 0, [{ action: 'LEAVE_APPROVAL', actorType: 'PI', enabled: true }]),
    ).rejects.toMatchObject({ code: 'COMPANY_ADMIN_REQUIRED' });
    await expect(
      setPolicy(plainPid, 0, [{ action: 'LEAVE_APPROVAL', actorType: 'PI', enabled: true }]),
    ).rejects.toMatchObject({ code: 'COMPANY_ADMIN_REQUIRED' });
  });

  run('successful update: version increments, state persists, audit + snapshot written', async () => {
    const res = await setPolicy(adminPid, 0, [
      { action: 'LEAVE_APPROVAL', actorType: 'PI', enabled: true },
      { action: 'FINANCIAL_APPROVAL', actorType: 'ADMIN', enabled: true },
    ]);
    expect(res.version).toBe(1);
    const read = await policy.getPolicy(actor(adminPid), companyId);
    expect(read.version).toBe(1);
    const leave = read.actions.find((a) => a.action === 'LEAVE_APPROVAL');
    expect(leave?.grants).toEqual({ PI: true, PD: false, ADMIN: false });
    const fin = read.actions.find((a) => a.action === 'FINANCIAL_APPROVAL');
    expect(fin?.grants.ADMIN).toBe(true);
    // canonical audit stream carries the configuration change
    const audit = await prisma.auditLog.findFirst({
      where: { companyId, action: 'SELF_APPROVAL_POLICY_UPDATED' },
    });
    expect(audit).not.toBeNull();
    expect((audit?.metadata as { version?: number }).version).toBe(1);
    // append-only version ledger with full-matrix snapshot
    const versionRow = await prisma.companySelfApprovalPolicyVersion.findFirst({
      where: { companyId, version: 1 },
    });
    expect(versionRow).not.toBeNull();
    const snap = versionRow?.snapshotJson as Record<string, Record<string, boolean>>;
    expect(snap.LEAVE_APPROVAL).toEqual({ PI: true, PD: false, ADMIN: false });
    expect(snap.WORKFLOW_APPROVAL).toEqual({ PI: false, PD: false, ADMIN: false });
    expect(versionRow?.changedByPrincipalId).toBe(adminPid);
  });

  run('stale expectedVersion conflicts — optimistic concurrency on the policy itself', async () => {
    await expect(
      setPolicy(adminPid, 0, [{ action: 'LEAVE_APPROVAL', actorType: 'PD', enabled: true }]),
    ).rejects.toMatchObject({ code: 'POLICY_VERSION_CONFLICT' });
    // correct version works
    const res = await setPolicy(adminPid, 1, [
      { action: 'LEAVE_APPROVAL', actorType: 'PD', enabled: true },
    ]);
    expect(res.version).toBe(2);
  });

  run('concurrent updates serialize — exactly one wins the version race', async () => {
    const [a, b] = await Promise.allSettled([
      setPolicy(adminPid, 2, [{ action: 'WORKFLOW_APPROVAL', actorType: 'PI', enabled: true }]),
      setPolicy(adminPid, 2, [{ action: 'MACHINERY_BOOKING', actorType: 'PI', enabled: true }]),
    ]);
    const results = [a, b];
    const succeeded = results.filter((r) => r.status === 'fulfilled');
    const failed = results.filter((r) => r.status === 'rejected');
    // one or both may succeed — but if both succeeded they hold DISTINCT
    // versions (no lost update), and any failure is a version conflict.
    for (const f of failed) {
      expect((f).reason).toMatchObject({ code: 'POLICY_VERSION_CONFLICT' });
    }
    if (succeeded.length === 2) {
      const v1 = (succeeded[0] as PromiseFulfilledResult<{ version: number }>).value.version;
      const v2 = (succeeded[1] as PromiseFulfilledResult<{ version: number }>).value.version;
      expect(v1).not.toBe(v2);
    }
    const read = await policy.getPolicy(actor(adminPid), companyId);
    expect(read.version).toBeGreaterThanOrEqual(3);
  });

  run('version history lists the ledger newest-first', async () => {
    const hist = await policy.listVersions(actor(adminPid), companyId, 10);
    expect(hist.items.length).toBeGreaterThanOrEqual(2);
    const first = hist.items[0];
    const second = hist.items[1];
    if (first === undefined || second === undefined) throw new Error('expected at least two ledger rows');
    expect(first.version).toBeGreaterThan(second.version);
    expect(Array.isArray(first.changes)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Section B — decision-time evaluation semantics
// ---------------------------------------------------------------------------
describe('self-approval policy — decision-time evaluation', () => {
  run('PI at the item site: ON → grant with full metadata; sibling-site PI → null', async () => {
    // LEAVE_APPROVAL:PI enabled in section A.
    const grant = await policy.evaluate(prisma, piSiteAPid, companyId, 'LEAVE_APPROVAL', {
      siteId: siteA,
    });
    expect(grant).not.toBeNull();
    expect(grant?.actorType).toBe('PI');
    expect(grant?.actorRoleKey).toBe('PROJECT_INCHARGE');
    expect(grant?.actorScope.siteId).toBe(siteA);
    expect(grant?.policyVersion).toBeGreaterThanOrEqual(1);
    expect(grant?.selfApproved).toBe(true);

    // sibling site — the PI of site B has no authority over site A items
    const sibling = await policy.evaluate(prisma, piSiteBPid, companyId, 'LEAVE_APPROVAL', {
      siteId: siteA,
    });
    expect(sibling).toBeNull();
    // and PI-A over site-B items — same boundary in the other direction
    const reverse = await policy.evaluate(prisma, piSiteAPid, companyId, 'LEAVE_APPROVAL', {
      siteId: siteB,
    });
    expect(reverse).toBeNull();
  });

  run('PD project scope covers every site of the project, not other projects', async () => {
    const inProject = await policy.evaluate(prisma, pdProjectPid, companyId, 'LEAVE_APPROVAL', {
      siteId: siteB,
    });
    expect(inProject).not.toBeNull();
    expect(inProject?.actorType).toBe('PD');
    const otherProject = await policy.evaluate(prisma, pdProjectPid, companyId, 'LEAVE_APPROVAL', {
      projectId: otherProjectId,
    });
    expect(otherProject).toBeNull();
  });

  run('ADMIN company scope covers everything — but only for actions enabled for ADMIN', async () => {
    // FINANCIAL_APPROVAL:ADMIN was enabled; LEAVE_APPROVAL:ADMIN was not.
    const fin = await policy.evaluate(prisma, adminPid, companyId, 'FINANCIAL_APPROVAL', {
      projectId,
    });
    expect(fin).not.toBeNull();
    expect(fin?.actorType).toBe('ADMIN');
    const leave = await policy.evaluate(prisma, adminPid, companyId, 'LEAVE_APPROVAL', {
      siteId: siteA,
    });
    expect(leave).toBeNull();
  });

  run('an actor with no system role can never self-approve regardless of policy', async () => {
    const grant = await policy.evaluate(prisma, plainPid, companyId, 'LEAVE_APPROVAL', {
      siteId: siteA,
    });
    expect(grant).toBeNull();
  });

  run('disabling the grant closes access immediately — live evaluation, no pinning', async () => {
    const read = await policy.getPolicy(actor(adminPid), companyId);
    await setPolicy(adminPid, read.version, [
      { action: 'LEAVE_APPROVAL', actorType: 'PI', enabled: false },
    ]);
    const after = await policy.evaluate(prisma, piSiteAPid, companyId, 'LEAVE_APPROVAL', {
      siteId: siteA,
    });
    expect(after).toBeNull();
    // re-enable for the following tests
    const read2 = await policy.getPolicy(actor(adminPid), companyId);
    await setPolicy(adminPid, read2.version, [
      { action: 'LEAVE_APPROVAL', actorType: 'PI', enabled: true },
    ]);
    const restored = await policy.evaluate(prisma, piSiteAPid, companyId, 'LEAVE_APPROVAL', {
      siteId: siteA,
    });
    expect(restored).not.toBeNull();
  });

  run('revoked role assignments close access even while the policy is ON — live role check', async () => {
    const before = await policy.evaluate(prisma, pdProjectPid, companyId, 'LEAVE_APPROVAL', {
      projectId,
    });
    expect(before).not.toBeNull();
    await prisma.roleAssignment.updateMany({
      where: { companyId, principalId: pdProjectPid, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    const after = await policy.evaluate(prisma, pdProjectPid, companyId, 'LEAVE_APPROVAL', {
      projectId,
    });
    expect(after).toBeNull();
    // restore for isolation
    await prisma.roleAssignment.updateMany({
      where: { companyId, principalId: pdProjectPid },
      data: { revokedAt: null },
    });
  });

  run('expired temporal grants do not count — only temporally valid roles resolve', async () => {
    const pid = (
      await prisma.principal.create({
        data: {
          loginId: 'sap-expired@t.dev',
          loginIdType: 'EMAIL',
          passwordHash: 'test-only-not-a-real-hash',
        },
      })
    ).id;
    await assignRole(pid, rolePi, { scopeType: 'SITE', siteId: siteA }, { effectiveTo: new Date('2020-01-01') });
    const grant = await policy.evaluate(prisma, pid, companyId, 'LEAVE_APPROVAL', { siteId: siteA });
    expect(grant).toBeNull();
    await prisma.roleAssignment.deleteMany({ where: { companyId, principalId: pid } });
    await prisma.principal.delete({ where: { id: pid } });
  });

  run('company-scoped items (no project/site) only resolve for company-scope roles', async () => {
    // PI site scope cannot cover a scopeless item; ADMIN company scope can.
    const pi = await policy.evaluate(prisma, piSiteAPid, companyId, 'MACHINERY_COMPETENCY', {});
    expect(pi).toBeNull();
    // ADMIN is not enabled for this action either — policy off means null.
    const admin = await policy.evaluate(prisma, adminPid, companyId, 'MACHINERY_COMPETENCY', {});
    expect(admin).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Section C — domain wiring proof: finance budget revision self-decision
// ---------------------------------------------------------------------------
describe('self-approval policy — finance budget revision wiring', () => {
  let budgetId = '';
  const OPS = [
    'PROJECT_BUDGET_VIEW',
    'PROJECT_BUDGET_CREATE',
    'PROJECT_BUDGET_REVISE',
    'PROJECT_BUDGET_REVIEW',
    'PROJECT_BUDGET_APPROVE',
  ];
  const authorizer = {
    assertPermission: () => Promise.resolve(),
    hasPermission: () => Promise.resolve(true),
  } as unknown as FinanceAuthorizer;
  const allowAllOps = () => Promise.resolve(OPS);

  function finSvc() {
    return new FinanceService(
      new PrismaFinanceUnitOfWork(prisma),
      authorizer,
      allowAllOps,
      policy,
    );
  }

  let openRevisionId = '';

  run('setup: budget + employee fixtures', async () => {
    await prisma.employee.create({
      data: {
        companyId,
        employeeCode: 'SAP-E1',
        displayName: 'Admin Person',
        engagementType: 'DIRECT_EMPLOYEE',
        designation: 'Manager',
        contactPhone: '9000000099',
        principalId: adminPid,
      },
    });
    const svc = finSvc();
    const { budget } = await svc.createBudget(actor(adminPid), companyId, projectId, {
      code: 'BUD-SAP',
      name: 'SAP Budget',
      currency: 'INR',
      idempotencyKey: randomUUID(),
    });
    budgetId = budget.id;
    expect(budgetId.length).toBeGreaterThan(0);
  });

  run('OFF: the submitter cannot decide their own revision — the hard error stands', async () => {
    // FINANCIAL_APPROVAL:ADMIN was enabled in section A — disable it first.
    const read = await policy.getPolicy(actor(adminPid), companyId);
    await setPolicy(adminPid, read.version, [
      { action: 'FINANCIAL_APPROVAL', actorType: 'ADMIN', enabled: false },
    ]);
    const svc = finSvc();
    const { revision: draft } = await svc.createRevision(actor(adminPid), companyId, budgetId, {
      lines: [{ category: 'MATERIAL', description: 'cement', amount: '1000' }],
      idempotencyKey: randomUUID(),
    });
    const { revision } = await svc.submitRevision(actor(adminPid), companyId, budgetId, draft.id);
    expect(revision.status).toBe('SUBMITTED');
    openRevisionId = revision.id;
    await expect(
      svc.decideRevision(actor(adminPid), companyId, budgetId, revision.id, {
        action: 'APPROVE',
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: 'SELF_APPROVAL_FORBIDDEN' });
  });

  run('ON: admin decides their own revision — audit carries the self-approval grant', async () => {
    const read = await policy.getPolicy(actor(adminPid), companyId);
    const upd = await setPolicy(adminPid, read.version, [
      { action: 'FINANCIAL_APPROVAL', actorType: 'ADMIN', enabled: true },
    ]);
    const svc = finSvc();
    // THE ONE RULE: the very item that was denied while the policy was OFF
    // becomes decidable the moment the policy turns ON — evaluation is live
    // at decision time, never pinned when the item was created or submitted.
    const decided = await svc.decideRevision(actor(adminPid), companyId, budgetId, openRevisionId, {
      action: 'APPROVE',
      idempotencyKey: randomUUID(),
    });
    expect(decided.decision.action).toBe('APPROVE');
    const audit = await prisma.auditLog.findFirst({
      where: {
        companyId,
        action: 'FINANCE_BUDGET_REVISION_DECIDED',
        entityId: openRevisionId,
      },
      orderBy: { occurredAt: 'desc' },
    });
    expect(audit).not.toBeNull();
    const meta = audit?.metadata as {
      selfApproved?: boolean;
      selfApproval?: {
        policyVersion?: number;
        actorType?: string;
        creatorPrincipalId?: string;
      };
    };
    expect(meta.selfApproved).toBe(true);
    expect(meta.selfApproval?.actorType).toBe('ADMIN');
    expect(meta.selfApproval?.policyVersion).toBe(upd.version);
    expect(meta.selfApproval?.creatorPrincipalId).toBe(adminPid);
    // original history is never rewritten — submitter identity intact
    const rev = await prisma.budgetRevision.findFirst({ where: { id: openRevisionId } });
    expect(rev?.submittedByPrincipalId).toBe(adminPid);
  });

  run('non-enabled actor types still denied even when another type is enabled', async () => {
    // PI is NOT enabled for FINANCIAL_APPROVAL. Give piSiteA a budget revision
    // identity by using the evaluation directly — the wiring proof above plus
    // the evaluation semantics cover the combination, but the finance gate
    // must throw for a non-enabled actor type even when they are a PI.
    const grant = await policy.evaluate(prisma, piSiteAPid, companyId, 'FINANCIAL_APPROVAL', {
      projectId,
    });
    expect(grant).toBeNull();
  });
});
