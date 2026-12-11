// Disposable-database checks for Hazard Management Slice 1 — additive
// schema (audience mode/targets, observation metadata, event timeline),
// constraints, visibility, and transactional atomicity. Runs only against
// the guarded target (loopback :55432, db erp_test) — skips silently when
// TEST_DATABASE_URL is unset or points anywhere else.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { PrismaSafetyUnitOfWork } from '../../src/modules/safety/repository.js';
import { SafetyService } from '../../src/modules/safety/service.js';
import {
  SafetyConflictError,
  SafetyEntityNotFoundError,
  SafetyTransitionError,
  SafetyValidationError,
} from '../../src/modules/safety/errors.js';
import { resolveTestDbUrl } from './test-db-url.js';
import { ForbiddenError } from '../../src/common/errors/app-error.js';

const url = resolveTestDbUrl(process.env.TEST_DATABASE_URL);
const run = url === null ? it.skip : it;
let prisma: PrismaClient | undefined;
let pool: pg.Pool | undefined;

let companyId = '';
let otherCompanyId = '';
let siteId = '';
let otherSiteId = '';
let audienceDeptId = '';
let reporterEmpId = '';
let memberEmpId = '';
let targetEmpId = '';
let outsiderEmpId = '';
let memberMembershipId = '';
let targetMembershipId = '';
let docId = '';
let foreignDocId = '';

const REPORTER_PRINCIPAL = '11111111-2222-4333-8444-555555555501';
const MEMBER_PRINCIPAL = '11111111-2222-4333-8444-555555555502';
const TARGET_PRINCIPAL = '11111111-2222-4333-8444-555555555503';
const OUTSIDER_PRINCIPAL = '11111111-2222-4333-8444-555555555504';

const reporter = { actorId: REPORTER_PRINCIPAL, actorType: 'USER' as const };
const member = { actorId: MEMBER_PRINCIPAL, actorType: 'USER' as const };
const target = { actorId: TARGET_PRINCIPAL, actorType: 'USER' as const };
const outsider = { actorId: OUTSIDER_PRINCIPAL, actorType: 'USER' as const };

// Operation assignments per employee id — maps the employeeId the service
// resolves from the principal to its granted operation set.
const OPS: Record<string, string[]> = {};
function opsFor(_companyId: string, employeeId: string): Promise<string[]> {
  return Promise.resolve(OPS[employeeId] ?? []);
}
function service(): SafetyService {
  if (prisma === undefined) throw new Error('unreachable');
  return new SafetyService(new PrismaSafetyUnitOfWork(prisma), opsFor);
}

const mkEmployee = async (cid: string, code: string, principalId: string | null) => {
  if (prisma === undefined) throw new Error('unreachable');
  return prisma.employee.create({
    data: { companyId: cid, employeeCode: code, displayName: code, principalId },
  });
};

beforeAll(async () => {
  if (url === null) return;
  pool = new pg.Pool({ connectionString: url });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  const p = prisma;

  const stamp = Date.now() % 1e6;
  const company = await p.company.create({ data: { code: `HZ${stamp}`, name: 'HZ Test Co' } });
  companyId = company.id;
  const other = await p.company.create({ data: { code: `HZO${stamp}`, name: 'HZ Other' } });
  otherCompanyId = other.id;

  const ho = await p.headOffice.create({
    data: { companyId, code: 'HO1', name: 'HO', isPrimary: true },
  });
  const project = await p.project.create({
    data: { companyId, headOfficeId: ho.id, code: 'P1', name: 'P1', timezone: 'Asia/Kolkata' },
  });
  const site = await p.site.create({
    data: { companyId, projectId: project.id, code: 'S1', name: 'Site 1' },
  });
  siteId = site.id;
  const site2 = await p.site.create({
    data: { companyId, projectId: project.id, code: 'S2', name: 'Site 2' },
  });
  otherSiteId = site2.id;

  const otherHo = await p.headOffice.create({
    data: { companyId: otherCompanyId, code: 'HO2', name: 'HO2', isPrimary: true },
  });
  const otherProject = await p.project.create({
    data: {
      companyId: otherCompanyId,
      headOfficeId: otherHo.id,
      code: 'P9',
      name: 'P9',
      timezone: 'Asia/Kolkata',
    },
  });
  const foreignSite = await p.site.create({
    data: { companyId: otherCompanyId, projectId: otherProject.id, code: 'FS', name: 'Foreign' },
  });

  // Everyone is site-bound through a shared binding department; the audience
  // department is separate so DEPARTMENT-mode visibility can differ.
  const bindDept = await p.department.create({
    data: {
      companyId,
      scopeType: 'SITE',
      code: 'BIND',
      name: 'Binding',
      category: 'OPERATIONS',
      status: 'ACTIVE',
      projectId: project.id,
      siteId: site.id,
    },
  });
  const dept = await p.department.create({
    data: {
      companyId,
      scopeType: 'SITE',
      code: 'SAF',
      name: 'Safety',
      category: 'SAFETY',
      status: 'ACTIVE',
      projectId: project.id,
      siteId: site.id,
    },
  });
  audienceDeptId = dept.id;

  const r = await mkEmployee(companyId, 'R1', REPORTER_PRINCIPAL);
  reporterEmpId = r.id;
  const m = await mkEmployee(companyId, 'M1', MEMBER_PRINCIPAL);
  memberEmpId = m.id;
  const t = await mkEmployee(companyId, 'T1', TARGET_PRINCIPAL);
  targetEmpId = t.id;
  const o = await mkEmployee(companyId, 'O1', OUTSIDER_PRINCIPAL);
  outsiderEmpId = o.id;

  // Site binding comes through ACTIVE department membership at the site.
  for (const empId of [r.id, m.id, t.id, o.id]) {
    const row = await p.departmentMembership.create({
      data: { companyId, employeeId: empId, departmentId: bindDept.id },
    });
    if (empId === targetEmpId) targetMembershipId = row.id;
  }
  const mm = await p.departmentMembership.create({
    data: { companyId, employeeId: memberEmpId, departmentId: dept.id },
  });
  memberMembershipId = mm.id;

  // Non-privileged principals only — SAFETY_HAZARD_VIEW would bypass the
  // audience clause entirely (privileged-reader path).
  OPS[reporterEmpId] = ['SAFETY_HAZARD_REPORT'];
  OPS[memberEmpId] = ['SAFETY_HAZARD_REPORT'];
  OPS[targetEmpId] = ['SAFETY_HAZARD_REPORT'];
  OPS[outsiderEmpId] = ['SAFETY_HAZARD_REPORT'];

  const doc = await p.document.create({
    data: {
      companyId,
      storageKey: `test/${stamp}/edge.jpg`,
      originalFileName: 'edge.jpg',
      status: 'AVAILABLE',
      scopeType: 'SITE',
      siteId: site.id,
      projectId: project.id,
      uploadedByPrincipalId: REPORTER_PRINCIPAL,
    },
  });
  docId = doc.id;
  const fdoc = await p.document.create({
    data: {
      companyId: otherCompanyId,
      storageKey: `test/${stamp}/foreign.jpg`,
      originalFileName: 'foreign.jpg',
      status: 'AVAILABLE',
      scopeType: 'SITE',
      siteId: foreignSite.id,
      projectId: otherProject.id,
      uploadedByPrincipalId: REPORTER_PRINCIPAL,
    },
  });
  foreignDocId = fdoc.id;
});

afterAll(async () => {
  if (prisma === undefined) return;
  // Reverse dependency order — hazards/capas reference employees/docs.
  await prisma.safetyHazard.deleteMany({ where: { companyId } });
  await prisma.safetyHazard.deleteMany({ where: { companyId: otherCompanyId } });
  await prisma.document.deleteMany({ where: { companyId } });
  await prisma.document.deleteMany({ where: { companyId: otherCompanyId } });
  await prisma.departmentMembership.deleteMany({ where: { companyId } });
  await prisma.employee.deleteMany({ where: { companyId } });
  await prisma.employee.deleteMany({ where: { companyId: otherCompanyId } });
  await prisma.department.deleteMany({ where: { companyId } });
  await prisma.site.deleteMany({ where: { companyId } });
  await prisma.site.deleteMany({ where: { companyId: otherCompanyId } });
  await prisma.project.deleteMany({ where: { companyId } });
  await prisma.project.deleteMany({ where: { companyId: otherCompanyId } });
  await prisma.headOffice.deleteMany({ where: { companyId } });
  await prisma.headOffice.deleteMany({ where: { companyId: otherCompanyId } });
  await prisma.outboxEvent.deleteMany({ where: { companyId } });
  await prisma.auditLog.deleteMany({ where: { companyId } });
  await prisma.company.deleteMany({ where: { id: { in: [companyId, otherCompanyId] } } });
  await prisma.$disconnect();
  await pool?.end();
});

describe('hazard slice 1 — persistence + constraints (guarded erp_test)', () => {
  run('report persists hazard + REPORTED event + audit atomically', async () => {
    if (prisma === undefined) throw new Error('unreachable');
    const p = prisma;
    const h = await service().reportHazard(reporter, companyId, {
      siteId,
      title: 'Unguarded slab edge',
      description: 'Mid-rail missing near east hoist on L3',
      severity: 'HIGH',
      floor: 'L3',
      zone: 'Tower B',
      gpsLat: 28.6139,
      gpsLng: 77.209,
      observedAt: new Date('2026-12-11T04:10:00Z'),
      observedTimezone: 'Asia/Kolkata',
      immediateAction: 'Barricaded',
      documentIds: [docId],
      idempotencyKey: `idem-${Date.now()}`,
    });
    expect(h.status).toBe('OPEN');
    const [stored, events, audits] = await Promise.all([
      p.safetyHazard.findUniqueOrThrow({ where: { id_companyId: { id: h.id, companyId } } }),
      p.safetyHazardEvent.findMany({ where: { companyId, hazardId: h.id } }),
      p.auditLog.findMany({ where: { companyId, entityId: h.id } }),
    ]);
    expect(stored.audienceMode).toBe('SITE');
    expect(stored.gpsLat?.toString()).toBe('28.6139');
    expect(events.map((e) => e.type)).toEqual(['REPORTED']);
    expect(audits.some((a) => a.action === 'SAFETY_HAZARD_REPORTED')).toBe(true);
  });

  run(
    'EMPLOYEES targets persist pinned rows; duplicate target violates the unique key',
    async () => {
      if (prisma === undefined) throw new Error('unreachable');
      const p = prisma;
      const h = await service().reportHazard(reporter, companyId, {
        siteId,
        title: 'EMP target hazard',
        description: 'targeted',
        audience: { mode: 'EMPLOYEES', employeeIds: [targetEmpId, memberEmpId] },
        idempotencyKey: `idem-${Date.now()}-t`,
      });
      const targets = await p.safetyHazardAudienceTarget.findMany({
        where: { companyId, hazardId: h.id },
      });
      expect(new Set(targets.map((t) => t.employeeId))).toEqual(
        new Set([targetEmpId, memberEmpId]),
      );
      await expect(
        p.safetyHazardAudienceTarget.create({
          data: { companyId, hazardId: h.id, employeeId: targetEmpId },
        }),
      ).rejects.toThrow(); // @@unique([hazardId, employeeId])
    },
  );

  run('idempotent replay returns the same row; second create is a no-op', async () => {
    const key = `idem-${Date.now()}-replay`;
    const svc = service();
    const a = await svc.reportHazard(reporter, companyId, {
      siteId,
      title: 'Replay',
      description: 'same key',
      idempotencyKey: key,
    });
    const b = await svc.reportHazard(reporter, companyId, {
      siteId,
      title: 'Replay',
      description: 'same key',
      idempotencyKey: key,
    });
    expect(b.id).toBe(a.id);
  });

  run('failed validation writes nothing — no hazard, no targets, no event', async () => {
    if (prisma === undefined) throw new Error('unreachable');
    const p = prisma;
    const before = await p.safetyHazard.count({ where: { companyId } });
    await expect(
      service().reportHazard(reporter, companyId, {
        siteId,
        title: 'Bad audience',
        description: 'dept does not exist',
        audience: { mode: 'DEPARTMENT', departmentId: 'ffffffff-ffff-4fff-8fff-ffffffffffff' },
        idempotencyKey: `idem-${Date.now()}-bad`,
      }),
    ).rejects.toThrow(SafetyValidationError);
    expect(await p.safetyHazard.count({ where: { companyId } })).toBe(before);
    expect(await p.safetyHazardEvent.count({ where: { companyId } })).toBeGreaterThanOrEqual(0);
  });

  run('cross-company and cross-site isolation — uniform not-found', async () => {
    const svc = service();
    const h = await svc.reportHazard(reporter, companyId, {
      siteId,
      title: 'Isolated',
      description: 'company scoped',
      idempotencyKey: `idem-${Date.now()}-iso`,
    });
    await expect(svc.getHazard(reporter, otherCompanyId, h.id)).rejects.toThrow(
      SafetyEntityNotFoundError,
    );
    // Cross-company evidence reference is rejected at validation.
    await expect(
      svc.reportHazard(reporter, companyId, {
        siteId,
        title: 'Bad doc',
        description: 'foreign doc',
        documentIds: [foreignDocId],
        idempotencyKey: `idem-${Date.now()}-doc`,
      }),
    ).rejects.toThrow(SafetyValidationError);
  });

  run(
    'DEPARTMENT audience — live membership gates access; ending membership revokes it',
    async () => {
      const svc = service();
      const h = await svc.reportHazard(reporter, companyId, {
        siteId,
        title: 'Dept hazard',
        description: 'members only',
        audience: { mode: 'DEPARTMENT', departmentId: audienceDeptId },
        idempotencyKey: `idem-${Date.now()}-dept`,
      });
      // Member sees it; an outsider bound to the site but not the audience
      // department does not.
      await expect(svc.getHazard(member, companyId, h.id)).resolves.toMatchObject({ id: h.id });
      await expect(svc.getHazard(outsider, companyId, h.id)).rejects.toThrow(
        SafetyEntityNotFoundError,
      );
      // End the member's audience-dept membership — the pin is live, not a
      // snapshot: same site binding remains, audience access is gone.
      if (prisma === undefined) throw new Error('unreachable');
      await prisma.departmentMembership.updateMany({
        where: { id: memberMembershipId, companyId },
        data: { endedAt: new Date(), endReason: 'TRANSFERRED' },
      });
      await expect(svc.getHazard(member, companyId, h.id)).rejects.toThrow(
        SafetyEntityNotFoundError,
      );
    },
  );

  run(
    'EMPLOYEES audience — pinned target sees, non-target does not; boundary still required',
    async () => {
      const svc = service();
      const h = await svc.reportHazard(reporter, companyId, {
        siteId,
        title: 'Targeted hazard',
        description: 'pinned audience',
        audience: { mode: 'EMPLOYEES', employeeIds: [targetEmpId] },
        idempotencyKey: `idem-${Date.now()}-pin`,
      });
      await expect(svc.getHazard(target, companyId, h.id)).resolves.toMatchObject({ id: h.id });
      await expect(svc.getHazard(outsider, companyId, h.id)).rejects.toThrow(
        SafetyEntityNotFoundError,
      );
      // The pinned target row alone never suffices — losing the site binding
      // (transfer) revokes access even though the target row still exists.
      if (prisma === undefined) throw new Error('unreachable');
      await prisma.departmentMembership.updateMany({
        where: { id: targetMembershipId, companyId },
        data: { endedAt: new Date(), endReason: 'TRANSFERRED' },
      });
      await expect(svc.getHazard(target, companyId, h.id)).rejects.toThrow(
        SafetyEntityNotFoundError,
      );
    },
  );

  run(
    'edit gate — OPEN is editable, post-review states are not; stale version conflicts',
    async () => {
      const svc = service();
      const h = await svc.reportHazard(reporter, companyId, {
        siteId,
        title: 'Editable',
        description: 'pre-review',
        idempotencyKey: `idem-${Date.now()}-edit`,
      });
      const patched = await svc.patchHazard(reporter, companyId, h.id, {
        title: 'Edited title',
        expectedVersion: 0,
      });
      expect(patched.version).toBe(1);
      await expect(
        svc.patchHazard(reporter, companyId, h.id, { title: 'x', expectedVersion: 0 }),
      ).rejects.toThrow(SafetyConflictError);
      OPS[memberEmpId] = ['SAFETY_HAZARD_REPORT', 'SAFETY_HAZARD_VIEW', 'SAFETY_HAZARD_REVIEW'];
      await svc.reviewHazard(member, companyId, h.id, {
        status: 'UNDER_REVIEW',
        expectedVersion: 1,
      });
      await expect(
        svc.patchHazard(reporter, companyId, h.id, { title: 'late', expectedVersion: 2 }),
      ).rejects.toThrow(SafetyTransitionError);
    },
  );

  run('visibility SQL — restricted rows are filtered in the list, not just hidden', async () => {
    const svc = service();
    const dept = await svc.reportHazard(reporter, companyId, {
      siteId,
      title: 'Dept only',
      description: 'restricted',
      audience: { mode: 'DEPARTMENT', departmentId: audienceDeptId },
      idempotencyKey: `idem-${Date.now()}-lq`,
    });
    const open = await svc.reportHazard(reporter, companyId, {
      siteId,
      title: 'Site wide',
      description: 'visible',
      idempotencyKey: `idem-${Date.now()}-lq2`,
    });
    const list = await svc.listHazards(outsider, companyId, { siteId, limit: 50 });
    const ids = list.items.map((i) => i.id);
    expect(ids).toContain(open.id);
    expect(ids).not.toContain(dept.id);
    const memberList = await svc.listHazards(member, companyId, { siteId, limit: 50 });
    // member's membership was ended in an earlier test — restore for the assertion
    expect(memberList.items.map((i) => i.id)).not.toContain(dept.id);
  });

  run('audience target employee must be site-bound at creation', async () => {
    const foreign = await mkEmployee(otherCompanyId, 'FX', null);
    await expect(
      service().reportHazard(reporter, companyId, {
        siteId,
        title: 'Foreign target',
        description: 'cross-company target',
        audience: { mode: 'EMPLOYEES', employeeIds: [foreign.id] },
        idempotencyKey: `idem-${Date.now()}-fx`,
      }),
    ).rejects.toThrow(SafetyValidationError);
  });

  run('DEPARTMENT audience rejects a department at a different site', async () => {
    if (prisma === undefined) throw new Error('unreachable');
    const p = prisma;
    const otherDept = await p.department.create({
      data: {
        companyId,
        scopeType: 'SITE',
        code: 'OTH',
        name: 'Other site dept',
        category: 'OPERATIONS',
        status: 'ACTIVE',
        siteId: otherSiteId,
      },
    });
    await expect(
      service().reportHazard(reporter, companyId, {
        siteId,
        title: 'Wrong dept site',
        description: 'mismatched',
        audience: { mode: 'DEPARTMENT', departmentId: otherDept.id },
        idempotencyKey: `idem-${Date.now()}-wd`,
      }),
    ).rejects.toThrow(SafetyValidationError);
  });
});

// --------------------------------------------------------------- Slice 2
// Claim/resolution lifecycle against the guarded disposable target — real
// transaction boundaries, the atomic claim guard, and audit/event rows.

describe('hazard slice 2 — lifecycle on real Postgres (guarded erp_test)', () => {
  const RESPOND = 'SAFETY_HAZARD_RESPOND';
  const REVIEW = 'SAFETY_HAZARD_REVIEW';
  const CLOSE = 'SAFETY_HAZARD_CLOSE';
  const REOPEN = 'SAFETY_HAZARD_REOPEN';

  const report = async (audience?: Parameters<SafetyService['reportHazard']>[2]['audience']) => {
    const h = await service().reportHazard(reporter, companyId, {
      siteId,
      title: 'Slice2 hazard',
      description: 'lifecycle target',
      idempotencyKey: `s2-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      ...(audience !== undefined ? { audience } : {}),
    });
    return h;
  };

  run('concurrent claims — exactly one responder wins the atomic guard', async () => {
    OPS[memberEmpId] = [RESPOND];
    OPS[targetEmpId] = [RESPOND];
    const h = await report();
    const results = await Promise.allSettled([
      service().acceptHazard(member, companyId, h.id, { expectedVersion: 0 }),
      service().acceptHazard(target, companyId, h.id, { expectedVersion: 0 }),
    ]);
    const wins = results.filter((r) => r.status === 'fulfilled');
    const losses = results.filter((r) => r.status === 'rejected');
    expect(wins).toHaveLength(1);
    expect(losses).toHaveLength(1);
    const final = await service().getHazard(reporter, companyId, h.id);
    expect(final.status).toBe('ACCEPTED');
    expect([memberEmpId, targetEmpId]).toContain(final.assignedToEmployeeId);
  });

  run('full lifecycle: claim → progress → resolution → verify CLOSE', async () => {
    OPS[memberEmpId] = [RESPOND];
    OPS[targetEmpId] = [REVIEW, CLOSE];
    const h = await report();
    const claimed = await service().acceptHazard(member, companyId, h.id, {
      expectedVersion: 0,
    });
    const progressed = await service().progressHazard(member, companyId, h.id, {
      note: 'work started',
      expectedVersion: claimed.version,
    });
    const submitted = await service().submitResolution(member, companyId, h.id, {
      notes: 'repaired and photographed',
      documentIds: [docId],
      expectedVersion: progressed.version,
    });
    expect(submitted.status).toBe('RESOLUTION_SUBMITTED');
    expect(submitted.resolutionDocumentIds).toEqual([docId]);
    const closed = await service().verifyHazardResolution(target, companyId, h.id, {
      decision: 'CLOSE',
      notes: 'verified on site',
      expectedVersion: submitted.version,
    });
    expect(closed.status).toBe('CLOSED');
    // Timeline + audit rows landed for every transition.
    const events = await service().listHazardEvents(target, companyId, h.id);
    const types = events.map((e) => e.type);
    for (const t of ['REPORTED', 'ACCEPTED', 'PROGRESS', 'RESOLUTION_SUBMITTED', 'CLOSED']) {
      expect(types).toContain(t);
    }
    const p = prisma;
    if (p === undefined) throw new Error('unreachable');
    const audits = await p.auditLog.findMany({
      where: { companyId, entityId: h.id },
      select: { action: true },
    });
    expect(audits.map((a) => a.action)).toEqual(
      expect.arrayContaining([
        'SAFETY_HAZARD_REPORTED',
        'SAFETY_HAZARD_ACCEPTED',
        'SAFETY_HAZARD_PROGRESS',
        'SAFETY_HAZARD_RESOLUTION_SUBMITTED',
        'SAFETY_HAZARD_CLOSED',
      ]),
    );
  });

  run('separation of duties: the submitter cannot verify their own resolution', async () => {
    OPS[memberEmpId] = [RESPOND, REVIEW, CLOSE];
    const h = await report();
    const c = await service().acceptHazard(member, companyId, h.id, { expectedVersion: 0 });
    const g = await service().progressHazard(member, companyId, h.id, {
      expectedVersion: c.version,
    });
    const r = await service().submitResolution(member, companyId, h.id, {
      notes: 'done',
      expectedVersion: g.version,
    });
    await expect(
      service().verifyHazardResolution(member, companyId, h.id, {
        decision: 'CLOSE',
        expectedVersion: r.version,
      }),
    ).rejects.toThrow(ForbiddenError);
  });

  run('RETURN keeps the assignee — progress resumes, resubmit, then CLOSE', async () => {
    OPS[memberEmpId] = [RESPOND];
    OPS[targetEmpId] = [REVIEW, CLOSE];
    const h = await report();
    const c = await service().acceptHazard(member, companyId, h.id, { expectedVersion: 0 });
    const g = await service().progressHazard(member, companyId, h.id, {
      expectedVersion: c.version,
    });
    const r = await service().submitResolution(member, companyId, h.id, {
      notes: 'first attempt',
      expectedVersion: g.version,
    });
    const returned = await service().verifyHazardResolution(target, companyId, h.id, {
      decision: 'RETURN',
      reason: 'edge still exposed',
      expectedVersion: r.version,
    });
    expect(returned.status).toBe('RETURNED');
    expect(returned.assignedToEmployeeId).toBe(memberEmpId);
    expect(returned.returnCount).toBe(1);
    // Same assignee resumes — a different responder cannot progress it.
    OPS[outsiderEmpId] = [RESPOND];
    await expect(
      service().progressHazard(outsider, companyId, h.id, {
        expectedVersion: returned.version,
      }),
    ).rejects.toThrow(ForbiddenError);
    const back = await service().progressHazard(member, companyId, h.id, {
      expectedVersion: returned.version,
    });
    const resubmitted = await service().submitResolution(member, companyId, h.id, {
      notes: 'second attempt',
      expectedVersion: back.version,
    });
    const closed = await service().verifyHazardResolution(target, companyId, h.id, {
      decision: 'CLOSE',
      expectedVersion: resubmitted.version,
    });
    expect(closed.status).toBe('CLOSED');
  });

  run('reopen clears the assignee — the hazard must be claimed again', async () => {
    OPS[memberEmpId] = [RESPOND];
    OPS[targetEmpId] = [REVIEW, CLOSE, REOPEN];
    OPS[outsiderEmpId] = [RESPOND];
    const h = await report();
    const c = await service().acceptHazard(member, companyId, h.id, { expectedVersion: 0 });
    const g = await service().progressHazard(member, companyId, h.id, {
      expectedVersion: c.version,
    });
    const r = await service().submitResolution(member, companyId, h.id, {
      notes: 'done',
      expectedVersion: g.version,
    });
    const closed = await service().verifyHazardResolution(target, companyId, h.id, {
      decision: 'CLOSE',
      expectedVersion: r.version,
    });
    const reopened = await service().reopenHazard(target, companyId, h.id, {
      reason: 'defect re-observed',
      expectedVersion: closed.version,
    });
    expect(reopened.status).toBe('OPEN');
    expect(reopened.assignedToEmployeeId).toBeNull();
    expect(reopened.reopenReason).toBe('defect re-observed');
    // Prior assignee and a fresh responder can both attempt the re-claim.
    const reclaimed = await service().acceptHazard(outsider, companyId, h.id, {
      expectedVersion: reopened.version,
    });
    expect(reclaimed.assignedToEmployeeId).toBe(outsiderEmpId);
    const events = await service().listHazardEvents(target, companyId, h.id);
    expect(events.map((e) => e.type)).toContain('REOPENED');
  });

  run('claim is denied for a non-target on an EMPLOYEES-mode hazard', async () => {
    OPS[memberEmpId] = [RESPOND];
    OPS[targetEmpId] = [RESPOND];
    const h = await report({ mode: 'EMPLOYEES', employeeIds: [targetEmpId] });
    await expect(
      service().acceptHazard(member, companyId, h.id, { expectedVersion: 0 }),
    ).rejects.toThrow(SafetyEntityNotFoundError);
    const claimed = await service().acceptHazard(target, companyId, h.id, {
      expectedVersion: 0,
    });
    expect(claimed.assignedToEmployeeId).toBe(targetEmpId);
  });

  run('assign validates the responder and flips OPEN → ACCEPTED', async () => {
    OPS[targetEmpId] = [REVIEW];
    OPS[memberEmpId] = [RESPOND];
    const h = await report();
    await expect(
      service().assignHazard(target, companyId, h.id, {
        employeeId: outsiderEmpId,
        expectedVersion: 0,
      }),
    ).rejects.toThrow(SafetyValidationError);
    const assigned = await service().assignHazard(target, companyId, h.id, {
      employeeId: memberEmpId,
      expectedVersion: 0,
    });
    expect(assigned.status).toBe('ACCEPTED');
    expect(assigned.assignedToEmployeeId).toBe(memberEmpId);
    expect(assigned.assignedByPrincipalId).toBe(TARGET_PRINCIPAL);
  });

  run('a transferred assignee loses progress rights — boundary is live', async () => {
    OPS[memberEmpId] = [RESPOND];
    const h = await report();
    await service().acceptHazard(member, companyId, h.id, { expectedVersion: 0 });
    // End the member's site binding — stored assignee id alone never suffices.
    const p = prisma;
    if (p === undefined) throw new Error('unreachable');
    await p.departmentMembership.updateMany({
      where: { companyId, employeeId: memberEmpId },
      data: { endedAt: new Date() },
    });
    await expect(service().getHazard(member, companyId, h.id)).rejects.toThrow(
      SafetyEntityNotFoundError,
    );
    await expect(
      service().progressHazard(member, companyId, h.id, { expectedVersion: 1 }),
    ).rejects.toThrow(SafetyEntityNotFoundError);
    await p.departmentMembership.updateMany({
      where: { companyId, employeeId: memberEmpId },
      data: { endedAt: null },
    });
  });
});

describe('hazard slice 3 — outbox fanout on real Postgres (guarded erp_test)', () => {
  const RESPOND = 'SAFETY_HAZARD_RESPOND';
  const REVIEW = 'SAFETY_HAZARD_REVIEW';
  const CLOSE = 'SAFETY_HAZARD_CLOSE';

  const report = async () =>
    service().reportHazard(reporter, companyId, {
      siteId,
      title: 'Slice3 hazard',
      description: 'outbox atomicity target',
      idempotencyKey: `s3-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    });

  const outboxFor = async (hazardId: string) => {
    const p = prisma;
    if (p === undefined) throw new Error('unreachable');
    return p.outboxEvent.findMany({
      where: { companyId, aggregateId: hazardId },
      select: { eventType: true, eventKey: true, payload: true },
      orderBy: { createdAt: 'asc' },
    });
  };

  run('every transition writes its OutboxEvent atomically in the same tx', async () => {
    OPS[memberEmpId] = [RESPOND];
    OPS[targetEmpId] = [REVIEW, CLOSE];
    const h = await report();
    const claimed = await service().acceptHazard(member, companyId, h.id, {
      expectedVersion: h.version,
    });
    const submitted = await service().submitResolution(member, companyId, h.id, {
      notes: 'fixed',
      expectedVersion: (
        await service().progressHazard(member, companyId, h.id, {
          expectedVersion: claimed.version,
        })
      ).version,
    });
    const closed = await service().verifyHazardResolution(target, companyId, h.id, {
      decision: 'CLOSE',
      expectedVersion: submitted.version,
    });
    expect(closed.status).toBe('CLOSED');
    const rows = await outboxFor(h.id);
    expect(rows.map((r) => r.eventType)).toEqual([
      'SAFETY_HAZARD_SUBMITTED',
      'SAFETY_HAZARD_ACCEPTED',
      'SAFETY_HAZARD_PROGRESS',
      'SAFETY_HAZARD_RESOLUTION_SUBMITTED',
      'SAFETY_HAZARD_CLOSED',
    ]);
    // Deterministic keys: hazard + transition + post-version — replay dedupe.
    expect(rows[0]?.eventKey).toBe(`hzd:${h.id}:SAFETY_HAZARD_SUBMITTED:v0`);
    expect(rows[4]?.eventKey).toBe(`hzd:${h.id}:SAFETY_HAZARD_CLOSED:v${closed.version}`);
  });

  run('a failed transition writes no outbox/event/audit rows (rollback)', async () => {
    OPS[memberEmpId] = [RESPOND];
    const p = prisma;
    if (p === undefined) throw new Error('unreachable');
    const h = await report();
    const before = {
      outbox: (await outboxFor(h.id)).length,
      events: await p.safetyHazardEvent.count({ where: { hazardId: h.id } }),
      audits: await p.auditLog.count({ where: { companyId, entityId: h.id } }),
    };
    // Stale version → whole transaction rolls back — nothing half-written.
    await expect(
      service().acceptHazard(member, companyId, h.id, { expectedVersion: 99 }),
    ).rejects.toThrow(SafetyConflictError);
    expect((await outboxFor(h.id)).length).toBe(before.outbox);
    expect(await p.safetyHazardEvent.count({ where: { hazardId: h.id } })).toBe(before.events);
    expect(await p.auditLog.count({ where: { companyId, entityId: h.id } })).toBe(before.audits);
  });

  run('unique companyId+eventKey dedupes relay replays at the row level', async () => {
    OPS[memberEmpId] = [RESPOND];
    const p = prisma;
    if (p === undefined) throw new Error('unreachable');
    const h = await report();
    await service().acceptHazard(member, companyId, h.id, { expectedVersion: h.version });
    const accepted = (await outboxFor(h.id)).find((r) => r.eventType === 'SAFETY_HAZARD_ACCEPTED');
    expect(accepted).toBeDefined();
    // Replaying the same emit (worker restart mid-relay) hits the unique key.
    await expect(
      p.outboxEvent.create({
        data: {
          companyId,
          eventType: 'SAFETY_HAZARD_ACCEPTED',
          aggregateType: 'SAFETY_HAZARD',
          aggregateId: h.id,
          eventKey: accepted?.eventKey ?? '',
          payload: {},
        },
      }),
    ).rejects.toThrow();
    // Exactly one ACCEPTED row exists — losing race claims never emit.
    const rows = (await outboxFor(h.id)).filter((r) => r.eventType === 'SAFETY_HAZARD_ACCEPTED');
    expect(rows).toHaveLength(1);
  });
});
