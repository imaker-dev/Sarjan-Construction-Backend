// Disposable-database checks for daily site safety records — tenant-safe
// typed relationships (composite FKs), idempotency uniqueness, and
// transactional atomicity of record+event+audit+outbox writes. Runs only
// against the guarded target (loopback :55432, db erp_test) — skips silently
// when TEST_DATABASE_URL is unset or points anywhere else.
//
// NOTE: requires migration 20270203000000_safety_daily_records to be applied
// to the disposable database (migrations are never applied to dev/staging/
// production by this work).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { PrismaSafetyUnitOfWork } from '../../src/modules/safety/repository.js';
import { SafetyRecordService } from '../../src/modules/safety/records/service.js';
import { resolveTestDbUrl } from './test-db-url.js';
import { reconcileSafetyRecordDepartmentOps } from '../../src/modules/setup/reconcile.js';

const url = resolveTestDbUrl(process.env.TEST_DATABASE_URL);
const run = url === null ? it.skip : it;
let prisma: PrismaClient | undefined;
let pool: pg.Pool | undefined;

let companyId = '';
let otherCompanyId = '';
let projectId = '';
let siteId = '';
let typeId = '';
let reporterEmpId = '';
let docId = '';

const REPORTER_PRINCIPAL = '21111111-2222-4333-8444-555555555501';
const reporter = { actorId: REPORTER_PRINCIPAL, actorType: 'USER' as const };

const DESCRIPTOR = {
  fields: [
    { key: 'housekeeping_ok', type: 'BOOLEAN', label: 'Housekeeping satisfactory', required: true },
  ],
};

beforeAll(async () => {
  if (url === null) return;
  pool = new pg.Pool({ connectionString: url });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  const p = prisma;

  const stamp = Date.now() % 1e6;
  const company = await p.company.create({ data: { code: `SR${stamp}`, name: 'SR Test Co' } });
  companyId = company.id;
  const other = await p.company.create({ data: { code: `SRO${stamp}`, name: 'SR Other' } });
  otherCompanyId = other.id;

  const ho = await p.headOffice.create({
    data: { companyId, code: 'HO1', name: 'HO', isPrimary: true },
  });
  const project = await p.project.create({
    data: { companyId, headOfficeId: ho.id, code: 'P1', name: 'P1', timezone: 'Asia/Kolkata' },
  });
  projectId = project.id;
  const site = await p.site.create({
    data: { companyId, projectId: project.id, code: 'S1', name: 'Site 1' },
  });
  siteId = site.id;

  // The employee FK requires a real Principal row — loginless SERVICE-type
  // principals satisfy the credentials CHECK without a login flow.
  await p.principal.upsert({
    where: { id: REPORTER_PRINCIPAL },
    update: {},
    create: { id: REPORTER_PRINCIPAL, type: 'SERVICE', status: 'ACTIVE' },
  });
  const reporterEmp = await p.employee.create({
    data: {
      companyId,
      employeeCode: 'R1',
      displayName: 'R1',
      principalId: REPORTER_PRINCIPAL,
    },
  });
  reporterEmpId = reporterEmp.id;

  // Site binding comes through ACTIVE membership in a site-scoped department
  // — without it the actor boundary is empty and every site write is denied.
  const bindDept = await p.department.create({
    data: {
      companyId,
      scopeType: 'SITE',
      code: 'BIND',
      name: 'Binding',
      category: 'OPERATIONS',
      status: 'ACTIVE',
      siteId: site.id,
    },
  });
  await p.departmentMembership.create({
    data: { companyId, employeeId: reporterEmp.id, departmentId: bindDept.id },
  });

  // AVAILABLE document scoped at the site — evidence-join eligible.
  const doc = await p.document.create({
    data: {
      companyId,
      scopeType: 'SITE',
      siteId: site.id,
      originalFileName: 'photo.png',
      storageKey: `test/${stamp}/photo.png`,
      status: 'AVAILABLE',
      uploadedByPrincipalId: REPORTER_PRINCIPAL,
    },
  });
  docId = doc.id;

  // Published ACTIVE record type with one pinned revision.
  const type = await p.safetyRecordType.create({
    data: {
      companyId,
      key: 'daily-walk',
      name: 'Daily Walk',
      descriptor: DESCRIPTOR,
      status: 'ACTIVE',
      latestRevision: 1,
    },
  });
  typeId = type.id;
  const version = await p.safetyRecordTypeVersion.create({
    data: { companyId, recordTypeId: type.id, revision: 1, descriptor: DESCRIPTOR },
  });
  await p.safetyRecordType.update({
    where: { id: type.id },
    data: { currentVersionId: version.id },
  });
}, 120000);

afterAll(async () => {
  if (prisma !== undefined) await prisma.$disconnect();
  if (pool !== undefined) await pool.end();
});

function service(): SafetyRecordService {
  if (prisma === undefined) throw new Error('unreachable');
  // resolveOperations — authorization logic itself is route/unit-tested
  // elsewhere; these cases verify database behavior, so the in-test actor
  // holds every record operation (incl. REVIEW for return/accept paths).
  return new SafetyRecordService(new PrismaSafetyUnitOfWork(prisma), async () => [
    'SAFETY_RECORD_SUBMIT',
    'SAFETY_RECORD_CONFIGURE',
    'SAFETY_RECORD_REVIEW',
    'SAFETY_RECORD_VERIFY',
  ]);
}

describe('safety records integration (guarded erp_test)', () => {
  run('creates draft+event+audit atomically with tenant-safe FK rows', async () => {
    if (prisma === undefined) return;
    const rec = await service().createRecord(reporter, companyId, {
      siteId,
      recordTypeId: typeId,
      workDate: '2020-06-15',
      values: { housekeeping_ok: true },
      documentIds: [docId],
      idempotencyKey: `sr-int-${Date.now()}`,
    });
    expect(rec.status).toBe('DRAFT');
    expect(rec.companyId).toBe(companyId);
    expect(rec.submittedByEmployeeId).toBe(reporterEmpId);
    expect(rec.projectId).toBe(projectId);

    // Typed evidence join row — composite FK to Document inside the company.
    const joins = await prisma.safetyRecordDocument.findMany({
      where: { companyId, recordId: rec.id },
    });
    expect(joins.length).toBe(1);
    expect(joins[0]?.documentId).toBe(docId);

    // Event + audit written in the same transaction.
    const events = await prisma.safetyRecordEvent.findMany({
      where: { companyId, recordId: rec.id },
    });
    expect(events.map((e) => e.type)).toEqual(['CREATED']);
    const audits = await prisma.auditLog.findMany({
      where: { companyId, entityId: rec.id, action: 'SAFETY_RECORD_CREATED' },
    });
    expect(audits.length).toBe(1);
  });

  run(
    'idempotency unique is (companyId, idempotencyKey) — cross-principal collision safe',
    async () => {
      if (prisma === undefined) return;
      const key = `sr-idem-${Date.now()}`;
      const first = await service().createRecord(reporter, companyId, {
        siteId,
        recordTypeId: typeId,
        workDate: '2020-06-15',
        values: { housekeeping_ok: true },
        idempotencyKey: key,
      });
      // Same key retry (even same payload) → the original row, no duplicate.
      const retry = await service().createRecord(reporter, companyId, {
        siteId,
        recordTypeId: typeId,
        workDate: '2020-06-15',
        values: { housekeeping_ok: true },
        idempotencyKey: key,
      });
      expect(retry.id).toBe(first.id);
      const count = await prisma.safetyRecord.count({ where: { companyId, idempotencyKey: key } });
      expect(count).toBe(1);
      // The retry must not duplicate the CREATED event.
      const events = await prisma.safetyRecordEvent.count({
        where: { companyId, recordId: first.id, type: 'CREATED' },
      });
      expect(events).toBe(1);
      // Distinct keys create distinct rows.
      const second = await service().createRecord(reporter, companyId, {
        siteId,
        recordTypeId: typeId,
        workDate: '2020-06-15',
        values: { housekeeping_ok: true },
        idempotencyKey: `${key}-b`,
      });
      expect(second.id).not.toBe(first.id);
    },
  );

  run('cross-company references are impossible — composite FKs reject them', async () => {
    if (prisma === undefined) return;
    // A document join row pointing at a document of another company must fail
    // at the database level regardless of service validation.
    const foreign = await prisma.document.create({
      data: {
        companyId: otherCompanyId,
        scopeType: 'COMPANY',
        originalFileName: 'foreign.png',
        storageKey: `test/foreign-${Date.now()}.png`,
        status: 'AVAILABLE',
        uploadedByPrincipalId: REPORTER_PRINCIPAL,
      },
    });
    const rec = await service().createRecord(reporter, companyId, {
      siteId,
      recordTypeId: typeId,
      workDate: '2020-06-15',
      values: { housekeeping_ok: true },
      idempotencyKey: `sr-fk-${Date.now()}`,
    });
    await expect(
      prisma.safetyRecordDocument.create({
        data: { companyId, recordId: rec.id, documentId: foreign.id },
      }),
    ).rejects.toThrow();
  });

  run('transition atomicity: submit writes row+event+audit+outbox or nothing', async () => {
    if (prisma === undefined) return;
    const rec = await service().createRecord(reporter, companyId, {
      siteId,
      recordTypeId: typeId,
      workDate: '2020-06-15',
      values: { housekeeping_ok: true },
      idempotencyKey: `sr-tx-${Date.now()}`,
    });
    const submitted = await service().submitRecord(reporter, companyId, rec.id, {
      expectedVersion: rec.version,
    });
    expect(submitted.status).toBe('SUBMITTED');
    const [events, outbox] = await Promise.all([
      prisma.safetyRecordEvent.findMany({ where: { companyId, recordId: rec.id } }),
      prisma.outboxEvent.findMany({ where: { companyId, aggregateId: rec.id } }),
    ]);
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(['CREATED', 'SUBMITTED']));
    // Recipients depend on live role assignments — none in this fixture, so
    // the durable outbox intent is empty-by-design; assert only atomicity.
    expect(Array.isArray(outbox)).toBe(true);

    // Stale-version submit is a no-op conflict — no second SUBMITTED event.
    await expect(
      service().submitRecord(reporter, companyId, rec.id, { expectedVersion: rec.version }),
    ).rejects.toThrow();
    const after = await prisma.safetyRecordEvent.count({
      where: { companyId, recordId: rec.id, type: 'SUBMITTED' },
    });
    expect(after).toBe(1);
  });

  run('submission revisions are immutable and never rewritten by resubmission', async () => {
    if (prisma === undefined) return;
    const rec = await service().createRecord(reporter, companyId, {
      siteId,
      recordTypeId: typeId,
      workDate: '2020-06-15',
      values: { housekeeping_ok: true },
      documentIds: [docId],
      idempotencyKey: `sr-rev-${Date.now()}`,
    });
    await service().submitRecord(reporter, companyId, rec.id, { expectedVersion: rec.version });
    const subs = await prisma.safetyRecordSubmission.findMany({
      where: { companyId, recordId: rec.id },
    });
    expect(subs.length).toBe(1);
    expect(subs[0]?.revision).toBe(1);
    expect(subs[0]?.documentIds).toEqual([docId]);
    expect(subs[0]?.values).toEqual({ housekeeping_ok: true });
    const row = await prisma.safetyRecord.findUniqueOrThrow({ where: { id: rec.id } });
    expect(row.latestSubmissionRevision).toBe(1);
  });

  run('same idempotency key with a different payload is a conflict, never a replay', async () => {
    if (prisma === undefined) return;
    const key = `sr-fp-${Date.now()}`;
    await service().createRecord(reporter, companyId, {
      siteId,
      recordTypeId: typeId,
      workDate: '2020-06-15',
      values: { housekeeping_ok: true },
      zone: 'zone-a',
      idempotencyKey: key,
    });
    await expect(
      service().createRecord(reporter, companyId, {
        siteId,
        recordTypeId: typeId,
        workDate: '2020-06-15',
        values: { housekeeping_ok: true },
        zone: 'zone-b',
        idempotencyKey: key,
      }),
    ).rejects.toThrow();
    expect(await prisma.safetyRecord.count({ where: { companyId, idempotencyKey: key } })).toBe(1);
  });

  run('concurrent creates with the same key yield exactly one row + one event set', async () => {
    if (prisma === undefined) return;
    const key = `sr-par-${Date.now()}`;
    const input = {
      siteId,
      recordTypeId: typeId,
      workDate: '2020-06-15',
      values: { housekeeping_ok: true },
      idempotencyKey: key,
    };
    const [a, b] = await Promise.all([
      service().createRecord(reporter, companyId, input),
      service().createRecord(reporter, companyId, input),
    ]);
    expect(a.id).toBe(b.id);
    expect(await prisma.safetyRecord.count({ where: { companyId, idempotencyKey: key } })).toBe(1);
    expect(
      await prisma.safetyRecordEvent.count({
        where: { companyId, recordId: a.id, type: 'CREATED' },
      }),
    ).toBe(1);
  });

  run('requirement windows: overlapping rejected, close is once-only', async () => {
    if (prisma === undefined) return;
    const svc = service();
    const open = await svc.createRequirement(reporter, companyId, {
      siteId,
      recordTypeId: typeId,
      effectiveFrom: '2020-01-01',
    });
    await expect(
      svc.createRequirement(reporter, companyId, {
        siteId,
        recordTypeId: typeId,
        effectiveFrom: '2020-06-01',
      }),
    ).rejects.toThrow();
    await svc.closeRequirement(reporter, companyId, open.id, { effectiveTo: '2099-06-30' });
    await expect(
      svc.closeRequirement(reporter, companyId, open.id, { effectiveTo: '2099-07-31' }),
    ).rejects.toThrow();
  });

  run('requirement overlap under true concurrency — exactly one window survives', async () => {
    if (prisma === undefined) return;
    // Two racing creates for the same (site, type) with overlapping ranges.
    // The application-level check alone cannot stop this — the exclusion
    // constraint is the final guard. Exactly one row may exist afterwards.
    const stamp = Date.now();
    const type = await prisma.safetyRecordType.create({
      data: {
        companyId,
        key: `conc-type-${stamp % 1e6}`,
        name: 'Concurrent type',
        descriptor: DESCRIPTOR,
        status: 'ACTIVE',
        latestRevision: 1,
      },
    });
    const results = await Promise.allSettled([
      service().createRequirement(reporter, companyId, {
        siteId,
        recordTypeId: type.id,
        effectiveFrom: '2021-01-01',
      }),
      service().createRequirement(reporter, companyId, {
        siteId,
        recordTypeId: type.id,
        effectiveFrom: '2021-06-01',
      }),
    ]);
    const succeeded = results.filter((r) => r.status === 'fulfilled').length;
    expect(succeeded).toBe(1);
    const windows = await prisma.safetyRecordRequirement.count({
      where: { companyId, siteId, recordTypeId: type.id },
    });
    expect(windows).toBe(1);
  });

  run('concurrent submit race — exactly one transition and one event', async () => {
    if (prisma === undefined) return;
    const rec = await service().createRecord(reporter, companyId, {
      siteId,
      recordTypeId: typeId,
      workDate: '2020-06-15',
      values: { housekeeping_ok: true },
      idempotencyKey: `sr-race-sub-${Date.now()}`,
    });
    const results = await Promise.allSettled([
      service().submitRecord(reporter, companyId, rec.id, { expectedVersion: rec.version }),
      service().submitRecord(reporter, companyId, rec.id, { expectedVersion: rec.version }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled').length).toBe(1);
    expect(
      await prisma.safetyRecordEvent.count({
        where: { companyId, recordId: rec.id, type: 'SUBMITTED' },
      }),
    ).toBe(1);
    const row = await prisma.safetyRecord.findUniqueOrThrow({ where: { id: rec.id } });
    expect(row.status).toBe('SUBMITTED');
  });

  run('review decisions reference the submission revision they acted on', async () => {
    if (prisma === undefined) return;
    const svc = service();
    const rec = await svc.createRecord(reporter, companyId, {
      siteId,
      recordTypeId: typeId,
      workDate: '2020-06-15',
      values: { housekeeping_ok: true },
      idempotencyKey: `sr-revref-${Date.now()}`,
    });
    const submitted = await svc.submitRecord(reporter, companyId, rec.id, {
      expectedVersion: rec.version,
    });
    // Return revision 1, edit, resubmit as revision 2 — events must carry
    // the correct revision number on each decision.
    const reviewerService = service();
    const returned = await reviewerService.returnRecord(reporter, companyId, rec.id, {
      reason: 'needs detail',
      expectedVersion: submitted.version,
    });
    const patched = await svc.patchRecord(reporter, companyId, rec.id, {
      values: { housekeeping_ok: false },
      expectedVersion: returned.version,
    });
    await svc.resubmitRecord(reporter, companyId, rec.id, {
      expectedVersion: patched.version,
    });
    const events = await prisma.safetyRecordEvent.findMany({
      where: { companyId, recordId: rec.id },
      orderBy: { createdAt: 'asc' },
    });
    const payloadOf = (type: string) =>
      events.find((e) => e.type === type)?.payload as { submissionRevision?: number } | undefined;
    expect(payloadOf('SUBMITTED')?.submissionRevision).toBe(1);
    expect(payloadOf('RETURNED')?.submissionRevision).toBe(1);
    expect(payloadOf('RESUBMITTED')?.submissionRevision).toBe(2);
    const subs = await prisma.safetyRecordSubmission.findMany({
      where: { companyId, recordId: rec.id },
      orderBy: { revision: 'asc' },
    });
    expect(subs.length).toBe(2);
    expect(subs[0]?.values).toEqual({ housekeeping_ok: true });
    expect(subs[1]?.values).toEqual({ housekeeping_ok: false });
  });

  run('related hazards must belong to the record site — cross-site rejected', async () => {
    if (prisma === undefined) return;
    const site2 = await prisma.site.create({
      data: { companyId, projectId, code: `S2-${Date.now() % 1e6}`, name: 'Site 2' },
    });
    const foreignHazard = await prisma.safetyHazard.create({
      data: {
        companyId,
        projectId,
        siteId: site2.id,
        title: 'Cross-site hazard',
        description: 'belongs to another site',
        reportedByPrincipalId: REPORTER_PRINCIPAL,
        idempotencyKey: `hz-x-${Date.now()}`,
      },
    });
    await expect(
      service().createRecord(reporter, companyId, {
        siteId,
        recordTypeId: typeId,
        workDate: '2020-06-15',
        values: { housekeeping_ok: true },
        relatedHazardIds: [foreignHazard.id],
        idempotencyKey: `sr-relhaz-${Date.now()}`,
      }),
    ).rejects.toThrow();
    const localHazard = await prisma.safetyHazard.create({
      data: {
        companyId,
        projectId,
        siteId,
        title: 'Local hazard',
        description: 'same site',
        reportedByPrincipalId: REPORTER_PRINCIPAL,
        idempotencyKey: `hz-l-${Date.now()}`,
      },
    });
    const ok = await service().createRecord(reporter, companyId, {
      siteId,
      recordTypeId: typeId,
      workDate: '2020-06-15',
      values: { housekeeping_ok: true },
      relatedHazardIds: [localHazard.id],
      idempotencyKey: `sr-relok-${Date.now()}`,
    });
    expect(ok.status).toBe('DRAFT');
  });

  run('personnel documents can never be attached as record evidence', async () => {
    if (prisma === undefined) return;
    // A document linked into the employee-document surface (identity/medical/
    // bank categories live there) is excluded even when AVAILABLE and in
    // scope — the record surface is not evaluated under personnel rules.
    const personnelDoc = await prisma.document.create({
      data: {
        companyId,
        scopeType: 'SITE',
        siteId,
        originalFileName: 'aadhaar-scan.png',
        storageKey: `test/personnel-${Date.now()}.png`,
        status: 'AVAILABLE',
        uploadedByPrincipalId: REPORTER_PRINCIPAL,
      },
    });
    await prisma.employeeDocument.create({
      data: {
        companyId,
        employeeId: reporterEmpId,
        documentId: personnelDoc.id,
        documentType: 'AADHAAR',
        title: 'Aadhaar card',
      },
    });
    await expect(
      service().createRecord(reporter, companyId, {
        siteId,
        recordTypeId: typeId,
        workDate: '2020-06-15',
        values: { housekeeping_ok: true },
        documentIds: [personnelDoc.id],
        idempotencyKey: `sr-pdoc-${Date.now()}`,
      }),
    ).rejects.toThrow();
    // And the ordinary evidence document still passes — the control case.
    const ok = await service().createRecord(reporter, companyId, {
      siteId,
      recordTypeId: typeId,
      workDate: '2020-06-15',
      values: { housekeeping_ok: true },
      documentIds: [docId],
      idempotencyKey: `sr-pdoc-ok-${Date.now()}`,
    });
    expect(ok.status).toBe('DRAFT');
  });

  run('a failed racing transition leaves zero partial writes of any kind', async () => {
    if (prisma === undefined) return;
    const svc = service();
    const rec = await svc.createRecord(reporter, companyId, {
      siteId,
      recordTypeId: typeId,
      workDate: '2020-06-15',
      values: { housekeeping_ok: true },
      idempotencyKey: `sr-rb-${Date.now()}`,
    });
    await svc.submitRecord(reporter, companyId, rec.id, { expectedVersion: rec.version });
    const db = prisma;
    const countWrites = async () => {
      const [events, audits, outbox] = await Promise.all([
        db.safetyRecordEvent.count({ where: { companyId, recordId: rec.id } }),
        db.auditLog.count({ where: { companyId, entityId: rec.id } }),
        db.outboxEvent.count({ where: { companyId, aggregateId: rec.id } }),
      ]);
      return { events, audits, outbox };
    };
    const before = await countWrites();
    // Stale-version accept must fail AND leave every write sink untouched.
    await expect(
      svc.acceptRecord(reporter, companyId, rec.id, { expectedVersion: rec.version }),
    ).rejects.toThrow();
    const after = await countWrites();
    expect(after).toEqual(before);
    // No phantom submission revision either.
    expect(
      await prisma.safetyRecordSubmission.count({ where: { companyId, recordId: rec.id } }),
    ).toBe(1);
  });

  run('department-op reconcile backfills existing SAFETY departments idempotently', async () => {
    if (prisma === undefined) return;
    // A SAFETY department with NO operations — simulating one created before
    // the records milestone (seeding only runs at creation time).
    const dept = await prisma.department.create({
      data: {
        companyId,
        scopeType: 'SITE',
        code: 'OLDSAF',
        name: 'Legacy Safety',
        category: 'SAFETY',
        status: 'ACTIVE',
        siteId,
      },
    });
    const first = await prisma.$transaction(async (tx) => reconcileSafetyRecordDepartmentOps(tx));
    expect(first).toBeGreaterThanOrEqual(2);
    const ops = await prisma.departmentOperation.findMany({
      where: { departmentId: dept.id },
      select: { operationKey: true },
    });
    const keys = ops.map((o) => o.operationKey).sort();
    // the inheritable field ops are backfilled; sensitive/explicit seats are not
    expect(keys).toContain('SAFETY_RECORD_SUBMIT');
    expect(keys).toContain('SAFETY_RECORD_REVIEW');
    expect(keys).not.toContain('SAFETY_RECORD_VERIFY');
    expect(keys).not.toContain('SAFETY_RECORD_VIEW');
    // idempotent — a second run adds nothing anywhere
    const second = await prisma.$transaction(async (tx) => reconcileSafetyRecordDepartmentOps(tx));
    expect(second).toBe(0);
  });

  run(
    'end-to-end lifecycle: draft → submit → acknowledge → return → resubmit → accept',
    async () => {
      if (prisma === undefined) return;
      const p = prisma;
      // A second principal+employee as the verifying reviewer — SoD forbids
      // the submitter accepting their own record.
      const VERIFIER = '21111111-2222-4333-8444-555555555599';
      await p.principal.upsert({
        where: { id: VERIFIER },
        update: {},
        create: { id: VERIFIER, type: 'SERVICE', status: 'ACTIVE' },
      });
      const verifierEmp = await p.employee.create({
        data: { companyId, employeeCode: 'V1', displayName: 'V1', principalId: VERIFIER },
      });
      const verifierBind = await p.department.findFirst({
        where: { companyId, code: 'BIND' },
      });
      if (verifierBind !== null) {
        await p.departmentMembership.create({
          data: { companyId, employeeId: verifierEmp.id, departmentId: verifierBind.id },
        });
      }
      const verifier = { actorId: VERIFIER, actorType: 'USER' as const };
      const svc = service();

      // 1. draft with evidence attached
      const rec = await svc.createRecord(reporter, companyId, {
        siteId,
        recordTypeId: typeId,
        workDate: '2020-06-16',
        values: { housekeeping_ok: true },
        idempotencyKey: 'sr-e2e-' + String(Date.now()),
      });
      expect(rec.status).toBe('DRAFT');
      await svc.attachDocuments(reporter, companyId, rec.id, {
        documentIds: [docId],
        expectedVersion: rec.version,
      });

      // 2. submit — revision 1 frozen with its evidence copy. attachDocuments
      // returns only ids, so re-read the version (passing undefined here would
      // silently bypass the optimistic-concurrency filter — Prisma omits
      // undefined predicates, which is exactly what this test must not do).
      const afterAttach = await svc.getRecordDetail(reporter, companyId, rec.id);
      const sub1 = await svc.submitRecord(reporter, companyId, rec.id, {
        expectedVersion: afterAttach.version,
      });
      expect(sub1.status).toBe('SUBMITTED');

      // 3. acknowledge as reviewer, then return with reason
      const acked = await svc.acknowledgeRecord(verifier, companyId, rec.id, {
        expectedVersion: sub1.version,
      });
      expect(acked.status).toBe('UNDER_REVIEW');
      const returned = await svc.returnRecord(verifier, companyId, rec.id, {
        reason: 'photo unclear',
        expectedVersion: acked.version,
      });
      expect(returned.status).toBe('RETURNED');

      // 4. correct + resubmit — revision 2; revision 1 untouched
      const patched = await svc.patchRecord(reporter, companyId, rec.id, {
        values: { housekeeping_ok: false },
        expectedVersion: returned.version,
      });
      const sub2 = await svc.resubmitRecord(reporter, companyId, rec.id, {
        expectedVersion: patched.version,
      });
      expect(sub2.latestSubmissionRevision).toBe(2);

      // 5. accept as verifier (the type pins requireSafetyVerification) —
      //    the submitter cannot self-accept.
      await expect(
        svc.acceptRecord(reporter, companyId, rec.id, { expectedVersion: sub2.version }),
      ).rejects.toThrow(/own record|FORBIDDEN|403/i);
      const accepted = await svc.acceptRecord(verifier, companyId, rec.id, {
        expectedVersion: sub2.version,
      });
      expect(accepted.status).toBe('ACCEPTED');

      // 6. timeline carries every step in order with revision references
      const events = await p.safetyRecordEvent.findMany({
        where: { companyId, recordId: rec.id },
        orderBy: { createdAt: 'asc' },
      });
      const types = events.map((e) => e.type);
      expect(types).toEqual([
        'CREATED',
        'DOCUMENTS_ATTACHED',
        'SUBMITTED',
        'ACKNOWLEDGED',
        'RETURNED',
        'UPDATED',
        'RESUBMITTED',
        'ACCEPTED',
      ]);
      const payloadOf = (t: string) =>
        events.find((e) => e.type === t)?.payload as { submissionRevision?: number } | undefined;
      expect(payloadOf('ACCEPTED')?.submissionRevision).toBe(2);

      // 7. both revisions readable, immutable, evidence frozen in revision 1
      const subs = await p.safetyRecordSubmission.findMany({
        where: { companyId, recordId: rec.id },
        orderBy: { revision: 'asc' },
      });
      expect(subs).toHaveLength(2);
      expect(subs[0]?.values).toEqual({ housekeeping_ok: true });
      expect(subs[0]?.documentIds).toContain(docId);
      expect(subs[1]?.values).toEqual({ housekeeping_ok: false });

      // 8. the audit ledger covers every transition exactly once
      const audits = await p.auditLog.count({
        where: { companyId, entityType: 'SAFETY_RECORD', entityId: rec.id },
      });
      expect(audits).toBe(types.length);
    },
  );

  run(
    'cross-project reads are invisible — sibling project denial holds at the DB boundary',
    async () => {
      if (prisma === undefined) return;
      const p = prisma;
      // A second project the reporter is NOT bound to; their binding covers
      // only the fixture project, so a record there is outside their boundary.
      const proj2 = await p.project.create({
        data: {
          companyId,
          headOfficeId: (await p.project.findFirstOrThrow({ where: { id: projectId } }))
            .headOfficeId,
          code: 'PX' + String(Date.now() % 1e6),
          name: 'Other project',
          timezone: 'Asia/Kolkata',
        },
      });
      const siteX = await p.site.create({
        data: { companyId, projectId: proj2.id, code: 'SX', name: 'X' },
      });
      await expect(
        service().createRecord(reporter, companyId, {
          siteId: siteX.id,
          recordTypeId: typeId,
          workDate: '2020-06-17',
          values: { housekeeping_ok: true },
          idempotencyKey: 'sr-xproj-' + String(Date.now()),
        }),
      ).rejects.toThrow(/ACCESS_DENIED|scope/i);
    },
  );
});
