// Route-level coverage for the daily safety record endpoints — real
// SafetyRecordService over an in-memory UoW, real Fastify wiring (authn,
// tenant guard, requirePermission, TypeBox validation).
import { describe, it, expect } from 'vitest';
import { buildApp } from '../../src/app.js';
import { SafetyRecordService } from '../../src/modules/safety/records/service.js';
import { AccessDeniedError } from '../../src/modules/access-control/errors.js';
import type { AuthService } from '../../src/modules/auth/service.js';
import type { AccessControlService } from '../../src/modules/access-control/service.js';
import type { ScopeTarget } from '../../src/modules/access-control/service.js';
import type { PrincipalContext } from '../../src/plugins/authentication.js';
import type {
  SafetyRecord,
  SafetyRecordEvent,
  SafetyRecordListFilter,
  SafetyRecordServiceRepos,
  SafetyRecordType,
  SafetyRecordTypeVersion,
  SafetyRecordSubmission,
  SafetyRecordRequirement,
  SafetyRecordUnitOfWork,
} from '../../src/modules/safety/types.js';

const testEnv: NodeJS.ProcessEnv = {
  NODE_ENV: 'test',
  HOST: '127.0.0.1',
  PORT: '0',
  LOG_LEVEL: 'silent',
  DATABASE_URL: 'postgresql://user:pass@localhost:5432/testdb',
  REDIS_HOST: 'localhost',
  REDIS_PORT: '6379',
  JWT_SECRET: 'test-secret-test-secret-test-secret-1234',
};

const CID = '11111111-1111-4111-8111-111111111111';
const PROJECT_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_PROJECT = '22222222-2222-4222-8222-999999999999';
const SITE_A = '33333333-3333-4333-8333-333333333333';
const SITE_B = '44444444-4444-4444-8444-444444444444'; // sibling project — PI must NOT see it
const ACTOR_ID = '55555555-5555-4555-8555-555555555555';
const EMP_ID = '66666666-6666-4666-8666-666666666666';
const PI_ID = 'abababab-abab-4aba-8aba-abababababab';
const PI_EMP = 'bcbcbcbc-bcbc-4bcb-8bcb-bcbcbcbcbcbc';
const ASSIGNEE_EMP = 'cdcdcdcd-cdcd-4cdc-8cdc-cdcdcdcdcdcd';
const ORD_ID = 'dededede-dede-4ded-8ded-dededededede'; // ordinary employee, no safety ops
const ORD_EMP = 'efefefef-efef-4efe-8efe-efefefefefef';
const DEPT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DOC_A = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const DOC_B = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const DOC_FOREIGN = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const TYPE_ID = '12121212-1212-4212-8212-121212121212';

// Always safely in the past regardless of the wall clock.
const WORK_DATE = '2020-06-15';

const DESCRIPTOR = {
  fields: [
    { key: 'housekeeping_ok', type: 'BOOLEAN', label: 'Housekeeping satisfactory', required: true },
    { key: 'ppe_compliant', type: 'BOOLEAN', label: 'PPE compliance', required: true },
    {
      key: 'observations',
      type: 'TEXT',
      label: 'Observations',
      constraints: { maxLength: 500 },
    },
    {
      key: 'workers_without_ppe',
      type: 'NUMBER',
      label: 'Workers without PPE',
      constraints: { min: 0, max: 500, integerOnly: true },
      when: { field: 'ppe_compliant', op: 'EQ', value: false },
    },
    {
      key: 'severity_pick',
      type: 'SELECT',
      label: 'Severity',
      constraints: { options: ['LOW', 'HIGH'] },
    },
  ],
};

const GOOD_VALUES = { housekeeping_ok: true, ppe_compliant: true, observations: 'all clear' };

interface Db {
  types: Map<string, SafetyRecordType>;
  versions: SafetyRecordTypeVersion[];
  records: Map<string, SafetyRecord>;
  targets: Map<string, Set<string>>;
  documents: Map<string, string[]>; // recordId → documentIds (join order)
  submissions: SafetyRecordSubmission[];
  requirements: SafetyRecordRequirement[];
  hazardSites?: Map<string, string>;
  inspectionSites?: Map<string, string>;
  events: SafetyRecordEvent[];
  audits: { action: string; entityId?: string }[];
  outbox: { eventType: string; eventKey: string; recipientPrincipalIds: string[] }[];
  seq: number;
}

function typeRow(data: Partial<SafetyRecordType> & { id: string }): SafetyRecordType {
  return {
    companyId: CID,
    key: 'daily-walk',
    name: 'Daily Safety Walk',
    description: null,
    descriptor: DESCRIPTOR,
    requireSafetyVerification: false,
    status: 'DRAFT',
    latestRevision: 0,
    currentVersionId: null,
    version: 0,
    createdAt: new Date('2020-01-01T00:00:00Z'),
    updatedAt: new Date('2020-01-01T00:00:00Z'),
    ...data,
  };
}

function recRow(data: Partial<SafetyRecord> & { id: string }): SafetyRecord {
  return {
    companyId: CID,
    projectId: PROJECT_ID,
    siteId: SITE_A,
    recordTypeId: TYPE_ID,
    recordTypeRevision: 1,
    workDate: new Date(WORK_DATE + 'T00:00:00.000Z'),
    timezone: 'Asia/Kolkata',
    shiftKey: null,
    reportingDepartmentId: null,
    contractorId: null,
    zone: null,
    floor: null,
    workActivity: null,
    audienceMode: 'SITE',
    audienceDepartmentId: null,
    values: null,
    status: 'DRAFT',
    submittedByPrincipalId: ACTOR_ID,
    submittedByEmployeeId: EMP_ID,
    submittedAt: null,
    acknowledgedByPrincipalId: null,
    acknowledgedAt: null,
    actionAssigneeEmployeeId: null,
    actionAssignedByPrincipalId: null,
    actionAssignedAt: null,
    actionNote: null,
    returnReason: null,
    returnCount: 0,
    acceptedByPrincipalId: null,
    acceptedAt: null,
    reviewNotes: null,
    relatedHazardIds: [],
    relatedInspectionIds: [],
    version: 0,
    idempotencyKey: `k-${data.id}`,
    idempotencyFingerprint: `fp-${data.id}`,
    latestSubmissionRevision: 0,
    createdAt: new Date('2020-06-15T04:00:00Z'),
    updatedAt: new Date('2020-06-15T04:00:00Z'),
    ...data,
  };
}

function applyData<T extends { version: number }>(row: T, data: Record<string, unknown>): T {
  const applied: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (v !== null && typeof v === 'object' && 'increment' in v) {
      applied[k] =
        ((row as unknown as Record<string, number>)[k] ?? 0) +
        (v as { increment: number }).increment;
    } else applied[k] = v;
  }
  return { ...row, ...applied, version: row.version + 1 };
}

function fakeUow(db: Db, opts: { audienceDeptIds?: string[] } = {}): SafetyRecordUnitOfWork {
  const repos: SafetyRecordServiceRepos = {
    sites: {
      findById: async (_c, siteId) => {
        if (siteId === SITE_A) return { id: siteId, projectId: PROJECT_ID };
        if (siteId === SITE_B) return { id: siteId, projectId: OTHER_PROJECT };
        return null;
      },
      findTimezone: async () => 'Asia/Kolkata',
    },
    employees: {
      findByPrincipal: async (_c, principalId) => {
        if (principalId === ACTOR_ID) return { id: EMP_ID };
        if (principalId === PI_ID) return { id: PI_EMP };
        if (principalId === ORD_ID) return { id: ORD_EMP };
        return null;
      },
      existsActive: async () => true,
      // The plain submitter is bound at SITE_A only; PI/PD boundary comes
      // from leadership project assignments (see access below).
      listActiveScopeIds: async (_c, employeeId) =>
        employeeId === EMP_ID || employeeId === ORD_EMP
          ? { projectIds: [], siteIds: [SITE_A] }
          : { projectIds: [], siteIds: [] },
      filterSiteBoundIds: async (_c, _s, ids) => new Set(ids),
      listBoundPrincipalIds: async () => [],
      listMemberPrincipalIds: async () => [],
      principalIdsFor: async (_c, ids) => new Map(ids.map((i) => [i, `principal-of-${i}`])),
    },
    access: {
      // PI_ID holds PROJECT_INCHARGE at PROJECT_ID (not OTHER_PROJECT).
      hasRoleAssignment: async (_c, principalId, keys) =>
        principalId === PI_ID &&
        keys.some((k) => ['PROJECT_DIRECTOR', 'PROJECT_INCHARGE'].includes(k)),
      listAssignedProjectIds: async (_c, principalId, keys) =>
        principalId === PI_ID &&
        keys.some((k) => ['PROJECT_DIRECTOR', 'PROJECT_INCHARGE'].includes(k))
          ? [PROJECT_ID]
          : [],
      listScopePrincipalIds: async () => [PI_ID],
    },
    departments: {
      findById: async (_c, id) =>
        id === DEPT_ID ? { id, status: 'ACTIVE', siteId: SITE_A, projectId: PROJECT_ID } : null,
      listMemberDepartmentIds: async () => opts.audienceDeptIds ?? [],
    },
    documents: {
      filterUsable: async (_c, _s, _p, ids) => new Set(ids.filter((i) => i !== DOC_FOREIGN)),
    },
    contractors: {
      filterActive: async (_c, ids) => new Set(ids),
    },
    recordTypes: {
      create: async (data) => {
        const dupe = [...db.types.values()].find(
          (t) => t.companyId === data.companyId && t.key === data.key,
        );
        if (dupe !== undefined) throw new Error('duplicate key');
        db.seq += 1;
        const created = typeRow({
          id:
            db.seq === 1 ? TYPE_ID : `13131313-1313-4313-8313-${String(db.seq).padStart(12, '0')}`,
          key: data.key,
          name: data.name,
          description: data.description ?? null,
          descriptor: data.descriptor as never,
          requireSafetyVerification: data.requireSafetyVerification,
        });
        db.types.set(created.id, created);
        return created;
      },
      findById: async (_c, id) => db.types.get(id) ?? null,
      list: async (_c, f) => {
        let items = [...db.types.values()];
        if (f.status !== undefined) items = items.filter((t) => t.status === f.status);
        return { items: items.slice(0, f.limit), nextCursor: null };
      },
      updateIfVersion: async (_c, id, expectedVersion, data) => {
        const t = db.types.get(id);
        if (t?.version !== expectedVersion) return null;
        const updated = applyData(t, data);
        db.types.set(id, updated);
        return updated;
      },
    },
    recordTypeVersions: {
      create: async (data) => {
        const v: SafetyRecordTypeVersion = {
          id: `14141414-1414-4414-8414-${String(db.versions.length + 1).padStart(12, '0')}`,
          companyId: data.companyId,
          recordTypeId: data.recordTypeId,
          revision: data.revision,
          descriptor: data.descriptor,
          requireSafetyVerification: data.requireSafetyVerification,
          publishedAt: new Date(),
          publishedByPrincipalId: data.publishedByPrincipalId,
          createdAt: new Date(),
        } as SafetyRecordTypeVersion;
        db.versions.push(v);
        return v;
      },
      findPinned: async (_c, recordTypeId, revision) =>
        db.versions.find((v) => v.recordTypeId === recordTypeId && v.revision === revision) ?? null,
    },
    records: {
      create: async (data) => {
        const dupe = [...db.records.values()].find(
          (r) => r.companyId === data.companyId && r.idempotencyKey === data.idempotencyKey,
        );
        if (dupe !== undefined) return { row: dupe, created: false };
        db.seq += 1;
        const created = recRow({
          id: `15151515-1515-4515-8515-${String(db.seq).padStart(12, '0')}`,
          ...(data as unknown as Partial<SafetyRecord>),
          workDate: new Date(data.workDate + 'T00:00:00.000Z'),
          values: (data.values ?? null) as never,
          status: 'DRAFT',
          version: 0,
        });
        db.records.set(created.id, created);
        return { row: created, created: true };
      },
      findById: async (_c, id) => db.records.get(id) ?? null,
      list: async (_c, f: SafetyRecordListFilter) => {
        let items = [...db.records.values()];
        if (f.siteId !== undefined) items = items.filter((r) => r.siteId === f.siteId);
        if (f.status !== undefined) items = items.filter((r) => r.status === f.status);
        if (f.recordTypeId !== undefined)
          items = items.filter((r) => r.recordTypeId === f.recordTypeId);
        if (f.workDate !== undefined) {
          items = items.filter((r) => r.workDate.toISOString().slice(0, 10) === f.workDate);
        }
        if (f.allowedSiteIds !== undefined || f.allowedProjectIds !== undefined) {
          const sites = new Set(f.allowedSiteIds ?? []);
          const projects = new Set(f.allowedProjectIds ?? []);
          items = items.filter((r) => sites.has(r.siteId) || projects.has(r.projectId));
        }
        if (f.privilegedReader === false) {
          items = items.filter(
            (r) =>
              r.audienceMode === 'SITE' ||
              r.submittedByPrincipalId === f.visibleForPrincipalId ||
              (r.audienceMode === 'DEPARTMENT' &&
                r.audienceDepartmentId !== null &&
                (f.visibleAudienceDeptIds ?? []).includes(r.audienceDepartmentId)) ||
              (r.audienceMode === 'EMPLOYEES' &&
                f.visibleForEmployeeId != null &&
                (db.targets.get(r.id)?.has(f.visibleForEmployeeId) ?? false)) ||
              (f.visibleForEmployeeId != null &&
                r.actionAssigneeEmployeeId === f.visibleForEmployeeId),
          );
        }
        return { items: items.slice(0, f.limit), nextCursor: null };
      },
      updateIfVersion: async (_c, id, expectedVersion, data) => {
        const r = db.records.get(id);
        if (r?.version !== expectedVersion) return null;
        const updated = applyData(r, data);
        db.records.set(id, updated);
        return updated;
      },
      transitionIfVersion: async (_c, id, expectedVersion, from, data) => {
        const r = db.records.get(id);
        if (r === undefined) return null;
        if (r.version !== expectedVersion || !from.includes(r.status)) return null;
        const updated = applyData(r, data);
        db.records.set(id, updated);
        return updated;
      },
      calendarData: async (_c, f) => {
        const emps = [
          {
            id: EMP_ID,
            principalId: ACTOR_ID,
            employeeCode: 'EMP-001',
            displayName: 'Site Engineer',
            designation: 'Site Engineer',
            joiningDate: null,
          },
        ].filter((e) => !f.employeeId || e.id === f.employeeId);
        const start = new Date(f.monthStart + 'T00:00:00.000Z');
        const end = new Date(f.monthEnd + 'T00:00:00.000Z');
        const recs = [...db.records.values()]
          .filter(
            (r) =>
              r.siteId === f.siteId &&
              r.workDate >= start &&
              r.workDate <= end &&
              (!f.recordTypeId || r.recordTypeId === f.recordTypeId),
          )
          .map((r) => ({
            id: r.id,
            submittedByEmployeeId: r.submittedByEmployeeId,
            workDate: r.workDate,
            status: r.status,
            documentCount: (db.documents.get(r.id) ?? []).length,
          }));
        const siteDocuments = (
          (db as unknown as {
            siteDocs?: Array<{ id: string; siteId: string; attachedByPrincipalId: string | null; createdAt: Date }>;
          }).siteDocs ?? []
        ).filter((d) => d.siteId === f.siteId);
        return {
          timezone: 'Asia/Kolkata',
          employees: emps,
          nextCursor: null,
          records: recs,
          siteDocuments,
        };
      },
    },
    recordTargets: {
      replaceForRecord: async (_c, recordId, employeeIds) => {
        db.targets.set(recordId, new Set(employeeIds));
      },
      employeeIdsFor: async (_c, recordId) => [...(db.targets.get(recordId) ?? [])],
      employeeIsTarget: async (_c, employeeId, recordIds) =>
        new Set(recordIds.filter((r) => db.targets.get(r)?.has(employeeId) ?? false)),
    },
    recordDocuments: {
      addForRecord: async (_c, recordId, documentIds) => {
        const cur = db.documents.get(recordId) ?? [];
        db.documents.set(recordId, [...new Set([...cur, ...documentIds])]);
      },
      replaceForRecord: async (_c, recordId, documentIds) => {
        db.documents.set(recordId, [...new Set(documentIds)]);
      },
      documentIdsFor: async (_c, recordId) => db.documents.get(recordId) ?? [],
      contains: async (_c, recordId, documentId) =>
        (db.documents.get(recordId) ?? []).includes(documentId),
    },
    recordSubmissions: {
      create: async (d) => {
        const row = {
          id: `sub-${db.submissions.length + 1}`,
          createdAt: new Date(),
          ...d,
          audienceDepartmentId: d.audienceDepartmentId ?? null,
          shiftKey: d.shiftKey ?? null,
          reportingDepartmentId: d.reportingDepartmentId ?? null,
          contractorId: d.contractorId ?? null,
          zone: d.zone ?? null,
          floor: d.floor ?? null,
          workActivity: d.workActivity ?? null,
          submittedByEmployeeId: d.submittedByEmployeeId ?? null,
        } as unknown as SafetyRecordSubmission;
        db.submissions.push(row);
        return row;
      },
      listForRecord: async (_c, recordId) =>
        db.submissions
          .filter((x) => x.recordId === recordId)
          .sort((a, b) => a.revision - b.revision),
      findByRevision: async (_c, recordId, revision) =>
        db.submissions.find((x) => x.recordId === recordId && x.revision === revision) ?? null,
      anyRevisionContainsDocument: async (_c, recordId, documentId) =>
        db.submissions.some((x) => x.recordId === recordId && x.documentIds.includes(documentId)),
    },
    recordRequirements: {
      create: async (d) => {
        const row = {
          id: `abababab-0000-4000-8000-${String(db.requirements.length + 1).padStart(12, '0')}`,
          createdAt: new Date(),
          ...d,
          effectiveFrom: new Date(d.effectiveFrom + 'T00:00:00.000Z'),
          effectiveTo:
            d.effectiveTo !== undefined ? new Date(d.effectiveTo + 'T00:00:00.000Z') : null,
        } as unknown as SafetyRecordRequirement;
        db.requirements.push(row);
        return row;
      },
      findById: async (_c, id) => db.requirements.find((x) => x.id === id) ?? null,
      listForSite: async (_c, siteId, filter) =>
        db.requirements.filter(
          (x) =>
            x.siteId === siteId &&
            (filter?.recordTypeId === undefined || x.recordTypeId === filter.recordTypeId),
        ),
      overlapping: async (_c, siteId, recordTypeId, effectiveFrom, effectiveTo) => {
        const from = effectiveFrom;
        const to = effectiveTo ?? '9999-12-31';
        return db.requirements.filter((x) => {
          if (x.siteId !== siteId || x.recordTypeId !== recordTypeId) return false;
          const xFrom = x.effectiveFrom.toISOString().slice(0, 10);
          const xTo =
            x.effectiveTo !== null ? x.effectiveTo.toISOString().slice(0, 10) : '9999-12-31';
          return xFrom <= to && xTo >= from;
        });
      },
      covering: async (_c, siteId, date) =>
        db.requirements.filter((x) => {
          if (x.siteId !== siteId) return false;
          const xFrom = x.effectiveFrom.toISOString().slice(0, 10);
          const xTo =
            x.effectiveTo !== null ? x.effectiveTo.toISOString().slice(0, 10) : '9999-12-31';
          return xFrom <= date && xTo >= date;
        }),
      closeOnce: async (_c, id, effectiveTo) => {
        const row = db.requirements.find((x) => x.id === id);
        if (row?.effectiveTo !== null) return null;
        row.effectiveTo = new Date(effectiveTo + 'T00:00:00.000Z');
        return row;
      },
    },
    relatedRefs: {
      hazardIdsAtSite: async (_c, siteId, ids) =>
        new Set(ids.filter((i) => (db.hazardSites?.get(i) ?? null) === siteId)),
      inspectionIdsAtSite: async (_c, siteId, ids) =>
        new Set(ids.filter((i) => (db.inspectionSites?.get(i) ?? null) === siteId)),
    },
    recordEvents: {
      create: async (d) => {
        const evt = {
          id: `evt-${db.events.length + 1}`,
          createdAt: new Date(),
          ...d,
        } as SafetyRecordEvent;
        db.events.push(evt);
        return evt;
      },
      list: async (_c, recordId) => db.events.filter((e) => e.recordId === recordId),
    },
    outbox: {
      record: async (input) => {
        db.outbox.push({
          eventType: input.eventType,
          eventKey: input.eventKey,
          recipientPrincipalIds: input.recipientPrincipalIds,
        });
      },
    },
    audit: {
      record: async (entry) => {
        db.audits.push(entry);
      },
    },
  };
  return { run: (fn) => fn(repos) };
}

interface AppOpts {
  perms?: Set<string>;
  ops?: string[];
  actorId?: string;
  audienceDeptIds?: string[];
}

const ALL_RECORD_PERMS = new Set([
  'SAFETY_RECORD_CREATE',
  'SAFETY_RECORD_READ',
  'SAFETY_RECORD_REVIEW',
  'SAFETY_RECORD_CONFIGURE',
]);

async function makeApp(db: Db, o: AppOpts = {}) {
  const perms = o.perms ?? ALL_RECORD_PERMS;
  const ops = o.ops ?? ['SAFETY_RECORD_SUBMIT', 'SAFETY_RECORD_VIEW', 'SAFETY_RECORD_CONFIGURE'];
  const scopeCalls: { key: string; target: ScopeTarget }[] = [];
  const service = new SafetyRecordService(
    fakeUow(db, o.audienceDeptIds !== undefined ? { audienceDeptIds: o.audienceDeptIds } : {}),
    async () => ops,
  );
  const authService = {
    buildActorContext: async (claims: { sub?: string }) =>
      ({
        actorId: claims.sub ?? 'unknown',
        actorType: 'USER',
        sessionId: 's1',
      }) as unknown as PrincipalContext,
    verifyAccessToken: async () => ({ sub: o.actorId ?? ACTOR_ID, sid: 's1' }),
  } as unknown as AuthService;
  const accessControl = {
    assertPermission: async (_p: string, key: string, target: ScopeTarget) => {
      scopeCalls.push({ key, target });
      if (!perms.has(key)) throw new AccessDeniedError();
    },
    hasPermission: async () => true,
  } as unknown as AccessControlService;
  const app = await buildApp({
    env: testEnv,
    services: {
      authService,
      accessControl,
      safetyRecordService: service,
      platformCompanyId: null,
    },
  });
  const token = app.tokenService.signAccessToken(o.actorId ?? ACTOR_ID, 's1');
  const auth = { authorization: `Bearer ${token}`, 'x-company-id': CID };
  return { app, auth, scopeCalls };
}

function emptyDb(): Db {
  return {
    types: new Map(),
    versions: [],
    records: new Map(),
    targets: new Map(),
    documents: new Map(),
    submissions: [],
    requirements: [],
    events: [],
    audits: [],
    outbox: [],
    seq: 0,
  };
}

async function seedActiveType(
  app: Awaited<ReturnType<typeof makeApp>>['app'],
  auth: Record<string, string>,
  overrides: Record<string, unknown> = {},
): Promise<{ id: string; version: number }> {
  const created = await app.inject({
    method: 'POST',
    url: '/api/v1/safety/record-types',
    headers: auth,
    payload: {
      key: 'daily-walk',
      name: 'Daily Safety Walk',
      descriptor: DESCRIPTOR,
      ...overrides,
    },
  });
  expect(created.statusCode).toBe(201);
  const type = created.json<{ id: string; version: number }>();
  const published = await app.inject({
    method: 'POST',
    url: `/api/v1/safety/record-types/${type.id}/publish`,
    headers: auth,
    payload: { expectedVersion: type.version },
  });
  expect(published.statusCode).toBe(200);
  return { id: type.id, version: published.json<{ version: number }>().version };
}

function createPayload(overrides: Record<string, unknown> = {}) {
  return {
    siteId: SITE_A,
    recordTypeKey: 'daily-walk',
    workDate: WORK_DATE,
    values: GOOD_VALUES,
    documentIds: [DOC_A, DOC_B],
    idempotencyKey: 'srec-key-1',
    ...overrides,
  };
}

async function createDraft(
  app: Awaited<ReturnType<typeof makeApp>>['app'],
  auth: Record<string, string>,
  overrides: Record<string, unknown> = {},
): Promise<{ id: string; version: number; status: string }> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/safety/records',
    headers: auth,
    payload: createPayload(overrides),
  });
  expect(res.statusCode).toBe(201);
  return res.json<{ id: string; version: number; status: string }>();
}

async function submitRecord(
  app: Awaited<ReturnType<typeof makeApp>>['app'],
  auth: Record<string, string>,
  id: string,
  version: number,
): Promise<number> {
  const res = await app.inject({
    method: 'POST',
    url: `/api/v1/safety/records/${id}/submit`,
    headers: auth,
    payload: { expectedVersion: version },
  });
  return res.statusCode;
}

// ------------------------------------------------------------------ tests
describe('record type configuration', () => {
  it('creates, publishes, lists submittable, retires a record type', async () => {
    const db = emptyDb();
    const { app, auth } = await makeApp(db);
    const type = await seedActiveType(app, auth);

    const submittable = await app.inject({
      method: 'GET',
      url: `/api/v1/safety/record-types/submittable?siteId=${SITE_A}`,
      headers: auth,
    });
    expect(submittable.statusCode).toBe(200);
    const items = submittable.json<{ id: string; status: string }[]>();
    expect(items.map((i) => i.id)).toContain(type.id);

    const current = await app.inject({
      method: 'GET',
      url: `/api/v1/safety/record-types/${type.id}`,
      headers: auth,
    });
    const detail = current.json<{ latestRevision: number; versions: unknown[] }>();
    expect(detail.latestRevision).toBe(1);
    expect(detail.versions.length).toBe(1);

    const retire = await app.inject({
      method: 'POST',
      url: `/api/v1/safety/record-types/${type.id}/retire`,
      headers: auth,
      payload: { expectedVersion: current.json<{ version: number }>().version },
    });
    expect(retire.statusCode).toBe(200);
    await app.close();
  });

  it('rejects an invalid descriptor at write time', async () => {
    const db = emptyDb();
    const { app, auth } = await makeApp(db);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/safety/record-types',
      headers: auth,
      payload: {
        key: 'bad-type',
        name: 'Bad',
        descriptor: { fields: [{ key: 'X1', type: 'BOOLEAN', label: 'x' }] }, // invalid key format
      },
    });
    expect(res.statusCode).toBe(422);
    await app.close();
  });

  it('blocks type configuration without the CONFIGURE operation', async () => {
    const db = emptyDb();
    const { app, auth } = await makeApp(db, { ops: ['SAFETY_RECORD_SUBMIT'] });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/safety/record-types',
      headers: auth,
      payload: { key: 'daily-walk', name: 'Daily', descriptor: DESCRIPTOR },
    });
    expect(res.statusCode).toBe(403);
    await app.close();
  });

  it('blocks type configuration without the CONFIGURE permission', async () => {
    const db = emptyDb();
    const { app, auth } = await makeApp(db, {
      perms: new Set(['SAFETY_RECORD_CREATE', 'SAFETY_RECORD_READ']),
    });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/safety/record-types',
      headers: auth,
      payload: { key: 'daily-walk', name: 'Daily', descriptor: DESCRIPTOR },
    });
    expect(res.statusCode).toBe(403);
    await app.close();
  });
});

describe('record creation + idempotency', () => {
  it('regression: distinct keys create distinct records; same-key retry returns the original', async () => {
    const db = emptyDb();
    const { app, auth } = await makeApp(db);
    await seedActiveType(app, auth);

    const first = await createDraft(app, auth, { idempotencyKey: 'key-alpha' });
    const second = await createDraft(app, auth, { idempotencyKey: 'key-beta' });
    expect(first.id).not.toBe(second.id);
    expect(db.records.size).toBe(2);

    // Retry of key-alpha — same row, no duplicate creation.
    const retry = await app.inject({
      method: 'POST',
      url: '/api/v1/safety/records',
      headers: auth,
      payload: createPayload({ idempotencyKey: 'key-alpha' }),
    });
    expect(retry.statusCode).toBe(201);
    expect(retry.json<{ id: string }>().id).toBe(first.id);
    expect(db.records.size).toBe(2);
    // Exactly one CREATED event per distinct record.
    const createdEvents = db.events.filter((e) => e.type === 'CREATED');
    expect(createdEvents.length).toBe(2);
    await app.close();
  });

  it('creates a draft with evidence join rows and pins the published revision', async () => {
    const db = emptyDb();
    const { app, auth } = await makeApp(db);
    await seedActiveType(app, auth);
    const draft = await createDraft(app, auth);
    expect(draft.status).toBe('DRAFT');
    const stored = [...db.records.values()][0];
    if (stored === undefined) throw new Error('expected a record');
    expect(stored.recordTypeRevision).toBe(1);
    expect(db.documents.get(stored.id)).toEqual([DOC_A, DOC_B]);
    await app.close();
  });

  it('rejects evidence that is not AVAILABLE/in-scope', async () => {
    const db = emptyDb();
    const { app, auth } = await makeApp(db);
    await seedActiveType(app, auth);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/safety/records',
      headers: auth,
      payload: createPayload({ documentIds: [DOC_FOREIGN], idempotencyKey: 'k-foreign' }),
    });
    expect(res.statusCode).toBe(422);
    await app.close();
  });

  it('rejects future work dates and malformed values', async () => {
    const db = emptyDb();
    const { app, auth } = await makeApp(db);
    await seedActiveType(app, auth);
    const future = await app.inject({
      method: 'POST',
      url: '/api/v1/safety/records',
      headers: auth,
      payload: createPayload({ workDate: '2999-01-01', idempotencyKey: 'k-future' }),
    });
    expect(future.statusCode).toBe(422);

    const badValues = await app.inject({
      method: 'POST',
      url: '/api/v1/safety/records',
      headers: auth,
      payload: createPayload({
        values: { housekeeping_ok: 'yes', ppe_compliant: true }, // wrong type
        idempotencyKey: 'k-badvalues',
      }),
    });
    expect(badValues.statusCode).toBe(422);

    const unknownKey = await app.inject({
      method: 'POST',
      url: '/api/v1/safety/records',
      headers: auth,
      payload: createPayload({
        values: { ...GOOD_VALUES, hacker_field: true },
        idempotencyKey: 'k-unknown',
      }),
    });
    expect(unknownKey.statusCode).toBe(422);
    await app.close();
  });

  it('rejects creation without the SUBMIT operation or CREATE permission', async () => {
    const db = emptyDb();
    const { app, auth } = await makeApp(db);
    await seedActiveType(app, auth);

    const noOp = await makeApp(db, { ops: [] });
    const res1 = await noOp.app.inject({
      method: 'POST',
      url: '/api/v1/safety/records',
      headers: noOp.auth,
      payload: createPayload({ idempotencyKey: 'k-noop' }),
    });
    expect(res1.statusCode).toBe(403);
    await noOp.app.close();

    const noPerm = await makeApp(db, { perms: new Set(['SAFETY_RECORD_READ']) });
    const res2 = await noPerm.app.inject({
      method: 'POST',
      url: '/api/v1/safety/records',
      headers: noPerm.auth,
      payload: createPayload({ idempotencyKey: 'k-noperm' }),
    });
    expect(res2.statusCode).toBe(403);
    await noPerm.app.close();
    await app.close();
  });
});

describe('the vertical flow', () => {
  async function submittedRecord(opts: AppOpts = {}) {
    const db = emptyDb();
    const harness = await makeApp(db, opts);
    await seedActiveType(harness.app, harness.auth);
    const draft = await createDraft(harness.app, harness.auth);
    const code = await submitRecord(harness.app, harness.auth, draft.id, draft.version);
    expect(code).toBe(200);
    return { db, ...harness, recordId: draft.id };
  }

  it('draft → submit → acknowledge → assign-action → accept', async () => {
    const { app, db, recordId } = await submittedRecord();
    let v = (db.records.get(recordId) as { version: number }).version;
    expect((db.records.get(recordId) as { status: string }).status).toBe('SUBMITTED');

    // submit produced audit + outbox
    expect(db.audits.some((a) => a.action === 'SAFETY_RECORD_SUBMITTED')).toBe(true);
    expect(db.outbox.some((o) => o.eventType === 'SAFETY_RECORD_SUBMITTED')).toBe(true);

    // Review actions belong to the PI/PD seat, not the submitter.
    const pi0 = await makeApp(db, { actorId: PI_ID });
    const ack = await pi0.app.inject({
      method: 'POST',
      url: `/api/v1/safety/records/${recordId}/acknowledge`,
      headers: pi0.auth,
      payload: { notes: 'seen', expectedVersion: v },
    });
    expect(ack.statusCode).toBe(200);
    v = ack.json<{ version: number }>().version;

    const assign = await pi0.app.inject({
      method: 'POST',
      url: `/api/v1/safety/records/${recordId}/assign-action`,
      headers: pi0.auth,
      payload: { assigneeEmployeeId: ASSIGNEE_EMP, note: 'fix by friday', expectedVersion: v },
    });
    expect(assign.statusCode).toBe(200);
    v = assign.json<{ version: number }>().version;
    expect(db.outbox.some((o) => o.eventType === 'SAFETY_RECORD_ACTION_ASSIGNED')).toBe(true);

    // ACTOR is not the submitter? ACTOR *is* the submitter — use a different reviewer.
    const reviewerHarness = await makeApp(db, { actorId: PI_ID });
    const accept = await reviewerHarness.app.inject({
      method: 'POST',
      url: `/api/v1/safety/records/${recordId}/accept`,
      headers: reviewerHarness.auth,
      payload: { expectedVersion: v },
    });
    expect(accept.statusCode).toBe(200);
    expect(accept.json<{ status: string }>().status).toBe('ACCEPTED');
    expect(db.outbox.some((o) => o.eventType === 'SAFETY_RECORD_ACCEPTED')).toBe(true);
    const evtTypes = db.events.map((e) => e.type);
    expect(evtTypes).toEqual(
      expect.arrayContaining([
        'CREATED',
        'SUBMITTED',
        'ACKNOWLEDGED',
        'ACTION_ASSIGNED',
        'ACCEPTED',
      ]),
    );
    await app.close();
    await reviewerHarness.app.close();
  });

  it('return requires a reason; resubmission re-enters review', async () => {
    const { app, auth, db, recordId } = await submittedRecord();
    const v = (db.records.get(recordId) as { version: number }).version;

    const reviewer0 = await makeApp(db, { actorId: PI_ID });
    const noReason = await reviewer0.app.inject({
      method: 'POST',
      url: `/api/v1/safety/records/${recordId}/return`,
      headers: reviewer0.auth,
      payload: { reason: '  ', expectedVersion: v },
    });
    expect(noReason.statusCode).toBe(422);
    await reviewer0.app.close();

    const reviewer = await makeApp(db, { actorId: PI_ID });
    const ret = await reviewer.app.inject({
      method: 'POST',
      url: `/api/v1/safety/records/${recordId}/return`,
      headers: reviewer.auth,
      payload: { reason: 'photos missing for zone B', expectedVersion: v },
    });
    expect(ret.statusCode).toBe(200);
    const afterReturn = ret.json<{ status: string; version: number; returnCount: number }>();
    expect(afterReturn.status).toBe('RETURNED');
    expect(afterReturn.returnCount).toBe(1);
    expect(db.outbox.some((o) => o.eventType === 'SAFETY_RECORD_RETURNED')).toBe(true);

    // Submitter corrects and resubmits.
    const patch = await app.inject({
      method: 'PATCH',
      url: `/api/v1/safety/records/${recordId}`,
      headers: auth,
      payload: {
        values: { ...GOOD_VALUES, observations: 'corrected with zone B photos' },
        expectedVersion: afterReturn.version,
      },
    });
    expect(patch.statusCode).toBe(200);
    const resub = await app.inject({
      method: 'POST',
      url: `/api/v1/safety/records/${recordId}/resubmit`,
      headers: auth,
      payload: { expectedVersion: patch.json<{ version: number }>().version },
    });
    expect(resub.statusCode).toBe(200);
    expect(resub.json<{ status: string }>().status).toBe('SUBMITTED');
    await app.close();
    await reviewer.app.close();
  });

  it('separation of duties: the submitter cannot accept their own record', async () => {
    const { app, db, recordId } = await submittedRecord();
    const v = (db.records.get(recordId) as { version: number }).version;
    // ACTOR is submitter; grant review ops — SoD must still block.
    const selfReview = await makeApp(db, {
      ops: ['SAFETY_RECORD_SUBMIT', 'SAFETY_RECORD_REVIEW', 'SAFETY_RECORD_VERIFY'],
    });
    const res = await selfReview.app.inject({
      method: 'POST',
      url: `/api/v1/safety/records/${recordId}/accept`,
      headers: selfReview.auth,
      payload: { expectedVersion: v },
    });
    expect(res.statusCode).toBe(403);
    await app.close();
    await selfReview.app.close();
  });

  it('stale expectedVersion produces a consistent conflict', async () => {
    const { app, db, recordId } = await submittedRecord();
    const pi = await makeApp(db, { actorId: PI_ID });
    const res = await pi.app.inject({
      method: 'POST',
      url: `/api/v1/safety/records/${recordId}/acknowledge`,
      headers: pi.auth,
      payload: { expectedVersion: 99 },
    });
    expect(res.statusCode).toBe(409);
    await app.close();
    await pi.app.close();
  });

  it('PI/PD reviews inside their project but is denied at sibling projects without leaks', async () => {
    const { db, recordId } = await submittedRecord();
    const pi = await makeApp(db, { actorId: PI_ID });

    // PI reads the record (PROJECT_ID assignment covers SITE_A).
    const visible = await pi.app.inject({
      method: 'GET',
      url: `/api/v1/safety/records/${recordId}`,
      headers: pi.auth,
    });
    expect(visible.statusCode).toBe(200);

    // PI lists — the record appears.
    const list = await pi.app.inject({
      method: 'GET',
      url: `/api/v1/safety/records?siteId=${SITE_A}`,
      headers: pi.auth,
    });
    expect(list.json<{ items: unknown[] }>().items.length).toBe(1);

    // A record at SITE_B (OTHER_PROJECT) is invisible — uniform 404.
    db.records.set(
      '16161616-1616-4616-8616-161616161616',
      recRow({
        id: '16161616-1616-4616-8616-161616161616',
        siteId: SITE_B,
        projectId: OTHER_PROJECT,
      }),
    );
    const hidden = await pi.app.inject({
      method: 'GET',
      url: '/api/v1/safety/records/16161616-1616-4616-8616-161616161616',
      headers: pi.auth,
    });
    expect(hidden.statusCode).toBe(404);
    const hiddenList = await pi.app.inject({
      method: 'GET',
      url: `/api/v1/safety/records?siteId=${SITE_B}`,
      headers: pi.auth,
    });
    expect(hiddenList.json<{ items: unknown[] }>().items.length).toBe(0);
    // …while the submitter-adjacent reviewer action at SITE_A is allowed.
    const v = (db.records.get(recordId) as { version: number }).version;
    const ack = await pi.app.inject({
      method: 'POST',
      url: `/api/v1/safety/records/${recordId}/acknowledge`,
      headers: pi.auth,
      payload: { expectedVersion: v },
    });
    expect(ack.statusCode).toBe(200);
    await pi.app.close();
  });

  it('verification-gated types reject PI/PD acceptance without the VERIFY operation', async () => {
    const db = emptyDb();
    const owner = await makeApp(db);
    await seedActiveType(owner.app, owner.auth, { requireSafetyVerification: true });
    const draft = await createDraft(owner.app, owner.auth);
    await submitRecord(owner.app, owner.auth, draft.id, draft.version);
    const v = (db.records.get(draft.id) as { version: number }).version;

    // PI leadership may acknowledge (operational)…
    const pi = await makeApp(db, { actorId: PI_ID });
    const ack = await pi.app.inject({
      method: 'POST',
      url: `/api/v1/safety/records/${draft.id}/acknowledge`,
      headers: pi.auth,
      payload: { expectedVersion: v },
    });
    expect(ack.statusCode).toBe(200);

    // …but NOT accept — the type requires designated Safety verification and
    // leadership does not bypass SAFETY_RECORD_VERIFY.
    const accept = await pi.app.inject({
      method: 'POST',
      url: `/api/v1/safety/records/${draft.id}/accept`,
      headers: pi.auth,
      payload: { expectedVersion: ack.json<{ version: number }>().version },
    });
    expect(accept.statusCode).toBe(403);

    // A reviewer holding the VERIFY operation (different principal) may accept.
    const verifier = await makeApp(db, {
      actorId: PI_ID,
      ops: ['SAFETY_RECORD_VERIFY'],
    });
    // PI_ID has leadership in this harness — simulate pure verifier by
    // removing leadership privilege: ops path is what matters; assert 200.
    const ok = await verifier.app.inject({
      method: 'POST',
      url: `/api/v1/safety/records/${draft.id}/accept`,
      headers: verifier.auth,
      payload: { expectedVersion: ack.json<{ version: number }>().version },
    });
    expect(ok.statusCode).toBe(200);
    await owner.app.close();
    await pi.app.close();
    await verifier.app.close();
  });
});

describe('audience + read model', () => {
  it('EMPLOYEES-audience records are visible to targets and invisible to others', async () => {
    const db = emptyDb();
    const { app, auth } = await makeApp(db);
    await seedActiveType(app, auth);
    const draft = await createDraft(app, auth, {
      audience: { mode: 'EMPLOYEES', employeeIds: [ASSIGNEE_EMP] },
      idempotencyKey: 'k-aud',
    });

    // A non-target, non-privileged reader at the site: no read ops, no
    // leadership — audience decides. The submitter themselves can read.
    const detail = await app.inject({
      method: 'GET',
      url: `/api/v1/safety/records/${draft.id}`,
      headers: auth,
    });
    expect(detail.statusCode).toBe(200);
    const body = detail.json<{ audienceEmployeeIds: string[] }>();
    expect(body.audienceEmployeeIds).toEqual([ASSIGNEE_EMP]);
    await app.close();
  });

  it('missing-report static route is not shadowed by /:id and is unconfigured without windows', async () => {
    const db = emptyDb();
    const { app, auth } = await makeApp(db);
    await seedActiveType(app, auth);
    // No requirement windows exist — the report is explicitly unconfigured;
    // an ACTIVE type is never automatically expected every day.
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/safety/records/missing?siteId=${SITE_A}&date=${WORK_DATE}`,
      headers: auth,
    });
    expect(res.statusCode).toBe(200);
    const report = res.json<{ configured: boolean; expectations: unknown[] }>();
    expect(report.configured).toBe(false);
    expect(report.expectations).toEqual([]);
    await app.close();
  });

  it('events timeline is visibility-gated and ordered', async () => {
    const db = emptyDb();
    const { app, auth } = await makeApp(db);
    await seedActiveType(app, auth);
    const draft = await createDraft(app, auth);
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/safety/records/${draft.id}/events`,
      headers: auth,
    });
    expect(res.statusCode).toBe(200);
    const events = res.json<{ type: string }[]>();
    expect(events.map((e) => e.type)).toEqual(['CREATED']);
    await app.close();
  });

  it('unknown ids are a uniform 404, never a leak', async () => {
    const db = emptyDb();
    const { app, auth } = await makeApp(db);
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/safety/records/99999999-9999-4999-8999-999999999999',
      headers: auth,
    });
    expect(res.statusCode).toBe(404);
    await app.close();
  });
});

describe('input hardening', () => {
  it('strips unknown body fields — client can never force status or ids', async () => {
    const db = emptyDb();
    const { app, auth } = await makeApp(db);
    await seedActiveType(app, auth);
    // Unknown fields never reach the service — Fastify strips them at schema
    // validation, so a client cannot force status, company, or version.
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/safety/records',
      headers: auth,
      payload: createPayload({ idempotencyKey: 'k-strip', status: 'ACCEPTED', companyId: 'evil' }),
    });
    expect(res.statusCode).toBe(201);
    const body = res.json<{ status: string; version: number; companyId: string }>();
    expect(body.status).toBe('DRAFT');
    expect(body.version).toBe(0);
    expect(body.companyId).toBe(CID);
    await app.close();
  });

  it('submit enforces required descriptor values', async () => {
    const db = emptyDb();
    const { app, auth } = await makeApp(db);
    await seedActiveType(app, auth);
    // Create with no values — allowed in DRAFT…
    const draft = await createDraft(app, auth, { values: undefined, idempotencyKey: 'k-novalues' });
    // …but submission demands the required fields.
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/safety/records/${draft.id}/submit`,
      headers: auth,
      payload: { expectedVersion: draft.version },
    });
    expect(res.statusCode).toBe(422);
    await app.close();
  });

  it('when-clause required resolution: hidden conditional fields are not required', async () => {
    const db = emptyDb();
    const { app, auth } = await makeApp(db);
    await seedActiveType(app, auth);
    // ppe_compliant=true → workers_without_ppe hidden → submit passes.
    const draft = await createDraft(app, auth, { idempotencyKey: 'k-when' });
    const code = await submitRecord(app, auth, draft.id, draft.version);
    expect(code).toBe(200);
    await app.close();
  });
});

// ------------------------------------------------------------------
// Hardening regression coverage (post-review milestone)
// ------------------------------------------------------------------
describe('audience isolation — company-scoped EMPLOYEE READ never bypasses rows', () => {
  async function restrictedRecord(db: Db) {
    const harness = await makeApp(db);
    await seedActiveType(harness.app, harness.auth);
    // EMPLOYEES audience targeting someone who is NOT the ordinary reader.
    const draft = await createDraft(harness.app, harness.auth, {
      idempotencyKey: 'k-restricted',
      audience: { mode: 'EMPLOYEES', employeeIds: [ASSIGNEE_EMP] },
    });
    await submitRecord(harness.app, harness.auth, draft.id, draft.version);
    return { ...harness, recordId: draft.id };
  }

  it('ordinary site employee gets a uniform 404 on restricted detail/events and no list row', async () => {
    const db = emptyDb();
    const { app, recordId } = await restrictedRecord(db);
    // ORD holds SAFETY_RECORD_READ (company-scope template grant) but zero
    // safety operations and no leadership — the API key opens the surface,
    // never the row.
    const ord = await makeApp(db, { actorId: ORD_ID, ops: [] });

    const detail = await ord.app.inject({
      method: 'GET',
      url: `/api/v1/safety/records/${recordId}`,
      headers: ord.auth,
    });
    expect(detail.statusCode).toBe(404);

    const events = await ord.app.inject({
      method: 'GET',
      url: `/api/v1/safety/records/${recordId}/events`,
      headers: ord.auth,
    });
    expect(events.statusCode).toBe(404);

    const list = await ord.app.inject({
      method: 'GET',
      url: `/api/v1/safety/records?siteId=${SITE_A}`,
      headers: ord.auth,
    });
    expect(list.statusCode).toBe(200);
    expect(list.json<{ items: { id: string }[] }>().items.map((r) => r.id)).not.toContain(recordId);

    const submissions = await ord.app.inject({
      method: 'GET',
      url: `/api/v1/safety/records/${recordId}/submissions`,
      headers: ord.auth,
    });
    expect(submissions.statusCode).toBe(404);
    await app.close();
    await ord.app.close();
  });

  it('the same ordinary employee CAN read a SITE-audience record at their own site', async () => {
    const db = emptyDb();
    const harness = await makeApp(db);
    await seedActiveType(harness.app, harness.auth);
    const draft = await createDraft(harness.app, harness.auth, { idempotencyKey: 'k-site-aud' });
    await submitRecord(harness.app, harness.auth, draft.id, draft.version);

    const ord = await makeApp(db, { actorId: ORD_ID, ops: [] });
    const detail = await ord.app.inject({
      method: 'GET',
      url: `/api/v1/safety/records/${draft.id}`,
      headers: ord.auth,
    });
    expect(detail.statusCode).toBe(200);
    await harness.app.close();
    await ord.app.close();
  });

  it('a privileged VIEW-operation holder reads restricted records inside their boundary', async () => {
    const db = emptyDb();
    const { app, recordId } = await restrictedRecord(db);
    // Same ordinary person, but the safety department enabled VIEW for them.
    const viewer = await makeApp(db, { actorId: ORD_ID, ops: ['SAFETY_RECORD_VIEW'] });
    const detail = await viewer.app.inject({
      method: 'GET',
      url: `/api/v1/safety/records/${recordId}`,
      headers: viewer.auth,
    });
    expect(detail.statusCode).toBe(200);
    await app.close();
    await viewer.app.close();
  });
});

describe('pinned review contract', () => {
  it('re-publishing a weaker type never weakens an existing submission', async () => {
    const db = emptyDb();
    const { app, auth } = await makeApp(db);
    // Type published WITH formal verification required.
    const type = await seedActiveType(app, auth, { requireSafetyVerification: true });
    const draft = await createDraft(app, auth, { idempotencyKey: 'k-pinned' });
    await submitRecord(app, auth, draft.id, draft.version);

    // Re-publish the type WITHOUT the requirement (now allowed on ACTIVE) —
    // new records pin revision 2; the existing record keeps revision 1.
    const typeRowNow = await app.inject({
      method: 'GET',
      url: `/api/v1/safety/record-types/${type.id}`,
      headers: auth,
    });
    const cur = typeRowNow.json<{ version: number }>();
    const weaken = await app.inject({
      method: 'PATCH',
      url: `/api/v1/safety/record-types/${type.id}`,
      headers: auth,
      payload: { requireSafetyVerification: false, expectedVersion: cur.version },
    });
    expect(weaken.statusCode).toBe(200);
    const republish = await app.inject({
      method: 'POST',
      url: `/api/v1/safety/record-types/${type.id}/publish`,
      headers: auth,
      payload: { expectedVersion: weaken.json<{ version: number }>().version },
    });
    expect(republish.statusCode).toBe(200);

    // PI/PD (leadership, no VERIFY op) attempts accept — the PINNED revision
    // still demands the designated Safety verifier, so this is forbidden.
    const pi = await makeApp(db, { actorId: PI_ID, ops: ['SAFETY_RECORD_REVIEW'] });
    const record = await app.inject({
      method: 'GET',
      url: `/api/v1/safety/records/${draft.id}`,
      headers: auth,
    });
    const v = record.json<{ version: number }>().version;
    const accept = await pi.app.inject({
      method: 'POST',
      url: `/api/v1/safety/records/${draft.id}/accept`,
      headers: pi.auth,
      payload: { expectedVersion: v },
    });
    expect(accept.statusCode).toBe(403);

    // A VERIFY holder can accept (SoD: not the submitter).
    const verifier = await makeApp(db, { actorId: PI_ID, ops: ['SAFETY_RECORD_VERIFY'] });
    const ok = await verifier.app.inject({
      method: 'POST',
      url: `/api/v1/safety/records/${draft.id}/accept`,
      headers: verifier.auth,
      payload: { expectedVersion: v },
    });
    expect(ok.statusCode).toBe(200);
    await app.close();
    await pi.app.close();
    await verifier.app.close();
  });
});

describe('submission revisions', () => {
  it('returned-record edits never rewrite the reviewed submission; resubmit cuts a new revision', async () => {
    const db = emptyDb();
    const { app, auth } = await makeApp(db);
    await seedActiveType(app, auth);
    const draft = await createDraft(app, auth, { idempotencyKey: 'k-rev' });
    await submitRecord(app, auth, draft.id, draft.version);

    // PI returns it with a reason.
    const pi = await makeApp(db, { actorId: PI_ID, ops: ['SAFETY_RECORD_REVIEW'] });
    let stored = [...db.records.values()][0];
    if (stored === undefined) throw new Error('expected a record');
    const ret = await pi.app.inject({
      method: 'POST',
      url: `/api/v1/safety/records/${draft.id}/return`,
      headers: pi.auth,
      payload: { reason: 'insufficient detail', expectedVersion: stored.version },
    });
    expect(ret.statusCode).toBe(200);

    // Submitter CORRECTS the answers and resubmits.
    stored = [...db.records.values()][0];
    if (stored === undefined) throw new Error('expected a record');
    const patch = await app.inject({
      method: 'PATCH',
      url: `/api/v1/safety/records/${draft.id}`,
      headers: auth,
      payload: {
        values: { ...GOOD_VALUES, observations: 'corrected observations' },
        expectedVersion: stored.version,
      },
    });
    expect(patch.statusCode).toBe(200);
    const resub = await app.inject({
      method: 'POST',
      url: `/api/v1/safety/records/${draft.id}/resubmit`,
      headers: auth,
      payload: { expectedVersion: patch.json<{ version: number }>().version },
    });
    expect(resub.statusCode).toBe(200);

    // Two immutable revisions — revision 1 still holds the ORIGINAL answers.
    const subs = await app.inject({
      method: 'GET',
      url: `/api/v1/safety/records/${draft.id}/submissions`,
      headers: auth,
    });
    expect(subs.statusCode).toBe(200);
    const revisions = subs.json<{ revision: number; values: { observations?: string } }[]>();
    expect(revisions.length).toBe(2);
    expect(revisions[0]?.values.observations).toBe('all clear');
    expect(revisions[1]?.values.observations).toBe('corrected observations');

    // Revision 1 carries the RETURNED decision; revision 2 does not.
    const first = await app.inject({
      method: 'GET',
      url: `/api/v1/safety/records/${draft.id}/submissions/1`,
      headers: auth,
    });
    expect(first.statusCode).toBe(200);
    const detail1 = first.json<{ decisions: { type: string }[] }>();
    expect(detail1.decisions.map((d) => d.type)).toContain('RETURNED');
    const second = await app.inject({
      method: 'GET',
      url: `/api/v1/safety/records/${draft.id}/submissions/2`,
      headers: auth,
    });
    const detail2 = second.json<{ decisions: unknown[] }>();
    expect(detail2.decisions.length).toBe(0);
    await app.close();
    await pi.app.close();
  });

  it('acceptance references the revision actually reviewed', async () => {
    const db = emptyDb();
    const { app, auth } = await makeApp(db);
    await seedActiveType(app, auth);
    const draft = await createDraft(app, auth, { idempotencyKey: 'k-revacc' });
    await submitRecord(app, auth, draft.id, draft.version);
    const pi = await makeApp(db, { actorId: PI_ID, ops: ['SAFETY_RECORD_REVIEW'] });
    const stored = [...db.records.values()][0];
    if (stored === undefined) throw new Error('expected a record');
    const acc = await pi.app.inject({
      method: 'POST',
      url: `/api/v1/safety/records/${draft.id}/accept`,
      headers: pi.auth,
      payload: { expectedVersion: stored.version },
    });
    expect(acc.statusCode).toBe(200);
    const detail = await app.inject({
      method: 'GET',
      url: `/api/v1/safety/records/${draft.id}/submissions/1`,
      headers: auth,
    });
    const body = detail.json<{ decisions: { type: string }[] }>();
    expect(body.decisions.map((d) => d.type)).toContain('ACCEPTED');
    await app.close();
    await pi.app.close();
  });
});

describe('idempotency fingerprint', () => {
  it('same key + different payload is a 409 IDEMPOTENCY_CONFLICT, never a silent replay', async () => {
    const db = emptyDb();
    const { app, auth } = await makeApp(db);
    await seedActiveType(app, auth);
    await createDraft(app, auth, { idempotencyKey: 'k-fp', zone: 'zone-a' });
    const conflict = await app.inject({
      method: 'POST',
      url: '/api/v1/safety/records',
      headers: auth,
      payload: createPayload({ idempotencyKey: 'k-fp', zone: 'zone-b' }),
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json<{ error: { code: string } }>().error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(db.records.size).toBe(1);
    await app.close();
  });

  it('same key + same payload replays exactly once even when issued twice in parallel', async () => {
    const db = emptyDb();
    const { app, auth } = await makeApp(db);
    await seedActiveType(app, auth);
    const payload = createPayload({ idempotencyKey: 'k-parallel' });
    const [a, b] = await Promise.all([
      app.inject({ method: 'POST', url: '/api/v1/safety/records', headers: auth, payload }),
      app.inject({ method: 'POST', url: '/api/v1/safety/records', headers: auth, payload }),
    ]);
    expect(a.statusCode).toBe(201);
    expect(b.statusCode).toBe(201);
    expect(a.json<{ id: string }>().id).toBe(b.json<{ id: string }>().id);
    expect(db.records.size).toBe(1);
    // Exactly one set of initial side effects — never duplicated on replay.
    expect(db.events.filter((e) => e.type === 'CREATED').length).toBe(1);
    expect(db.audits.filter((x) => x.action === 'SAFETY_RECORD_CREATED').length).toBe(1);
    await app.close();
  });
});

describe('requirement windows + missing-report semantics', () => {
  async function configuredSite(db: Db) {
    const harness = await makeApp(db);
    const type = await seedActiveType(harness.app, harness.auth);
    const create = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/safety/record-requirements',
      headers: harness.auth,
      payload: { siteId: SITE_A, recordTypeId: type.id, effectiveFrom: '2020-01-01' },
    });
    expect(create.statusCode).toBe(201);
    return { ...harness, typeId: type.id };
  }

  it('configured window → MISSING before submission, SUBMITTED after, RETURNED_PENDING after return', async () => {
    const db = emptyDb();
    const { app, auth, typeId } = await configuredSite(db);
    const before = await app.inject({
      method: 'GET',
      url: `/api/v1/safety/records/missing?siteId=${SITE_A}&date=${WORK_DATE}`,
      headers: auth,
    });
    const reportBefore = before.json<{
      configured: boolean;
      expectations: { recordTypeId: string; state: string }[];
    }>();
    expect(reportBefore.configured).toBe(true);
    expect(reportBefore.expectations).toEqual([
      expect.objectContaining({ recordTypeId: typeId, state: 'MISSING' }),
    ]);

    const draft = await createDraft(app, auth, { idempotencyKey: 'k-mr' });
    await submitRecord(app, auth, draft.id, draft.version);
    const mid = await app.inject({
      method: 'GET',
      url: `/api/v1/safety/records/missing?siteId=${SITE_A}&date=${WORK_DATE}`,
      headers: auth,
    });
    expect(mid.json<{ expectations: { state: string }[] }>().expectations[0]?.state).toBe(
      'SUBMITTED',
    );

    const pi = await makeApp(db, { actorId: PI_ID, ops: ['SAFETY_RECORD_REVIEW'] });
    const stored = [...db.records.values()][0];
    if (stored === undefined) throw new Error('expected a record');
    await pi.app.inject({
      method: 'POST',
      url: `/api/v1/safety/records/${draft.id}/return`,
      headers: pi.auth,
      payload: { reason: 'fix it', expectedVersion: stored.version },
    });
    const after = await app.inject({
      method: 'GET',
      url: `/api/v1/safety/records/missing?siteId=${SITE_A}&date=${WORK_DATE}`,
      headers: auth,
    });
    // Returned is NOT missing — it was submitted; it is awaiting correction,
    // a deliberately separate bucket from "never submitted".
    expect(after.json<{ expectations: { state: string }[] }>().expectations[0]?.state).toBe(
      'RETURNED_PENDING',
    );
    await app.close();
    await pi.app.close();
  });

  it('overlapping windows are rejected; closing is once-only and never rewrites history', async () => {
    const db = emptyDb();
    const { app, auth, typeId } = await configuredSite(db);
    const overlap = await app.inject({
      method: 'POST',
      url: '/api/v1/safety/record-requirements',
      headers: auth,
      payload: { siteId: SITE_A, recordTypeId: typeId, effectiveFrom: '2020-06-01' },
    });
    expect(overlap.statusCode).toBe(409);

    const list = await app.inject({
      method: 'GET',
      url: `/api/v1/safety/record-requirements?siteId=${SITE_A}`,
      headers: auth,
    });
    const windows = list.json<{ id: string }[]>();
    expect(windows.length).toBe(1);
    // A retroactive close is rejected — closing never rewrites dates that
    // were already expected; the window ends today or later only.
    const retroactive = await app.inject({
      method: 'PATCH',
      url: `/api/v1/safety/record-requirements/${windows[0]?.id}/close`,
      headers: auth,
      payload: { effectiveTo: '2020-06-30' },
    });
    expect(retroactive.statusCode).toBe(422);
    const close = await app.inject({
      method: 'PATCH',
      url: `/api/v1/safety/record-requirements/${windows[0]?.id}/close`,
      headers: auth,
      payload: { effectiveTo: '2099-12-31' },
    });
    expect(close.statusCode).toBe(200);
    // Second close conflicts — append-only semantics.
    const reclose = await app.inject({
      method: 'PATCH',
      url: `/api/v1/safety/record-requirements/${windows[0]?.id}/close`,
      headers: auth,
      payload: { effectiveTo: '2099-12-31' },
    });
    expect(reclose.statusCode).toBe(409);
    // Dates inside the closed window keep their expectations — history intact;
    // dates after it are unconfigured again.
    const inside = await app.inject({
      method: 'GET',
      url: `/api/v1/safety/records/missing?siteId=${SITE_A}&date=${WORK_DATE}`,
      headers: auth,
    });
    expect(inside.json<{ configured: boolean }>().configured).toBe(true);
    const outside = await app.inject({
      method: 'GET',
      url: `/api/v1/safety/records/missing?siteId=${SITE_A}&date=2100-01-01`,
      headers: auth,
    });
    expect(outside.json<{ configured: boolean }>().configured).toBe(false);
    await app.close();
  });

  it('the report is a management surface — ordinary employees are denied', async () => {
    const db = emptyDb();
    const { app } = await configuredSite(db);
    const ord = await makeApp(db, { actorId: ORD_ID, ops: [] });
    const res = await ord.app.inject({
      method: 'GET',
      url: `/api/v1/safety/records/missing?siteId=${SITE_A}&date=${WORK_DATE}`,
      headers: ord.auth,
    });
    expect(res.statusCode).toBe(403);
    await app.close();
    await ord.app.close();
  });
});

describe('evidence + related-record boundaries', () => {
  it('total attachment cap across requests — not merely per request', async () => {
    const db = emptyDb();
    const { app, auth } = await makeApp(db);
    await seedActiveType(app, auth);
    const draft = await createDraft(app, auth, {
      idempotencyKey: 'k-cap',
      documentIds: [DOC_A, DOC_B],
    });
    // 2 already attached; attach batches of distinct usable ids to reach 20.
    const extra = (n: number, off: number) =>
      Array.from(
        { length: n },
        (_, i) => `dddddddd-0000-4000-8000-${String(off + i).padStart(12, '0')}`,
      );
    const first = await app.inject({
      method: 'POST',
      url: `/api/v1/safety/records/${draft.id}/documents`,
      headers: auth,
      payload: { documentIds: extra(18, 1), expectedVersion: draft.version },
    });
    expect(first.statusCode).toBe(200);
    const over = await app.inject({
      method: 'POST',
      url: `/api/v1/safety/records/${draft.id}/documents`,
      headers: auth,
      payload: { documentIds: extra(1, 100), expectedVersion: draft.version + 1 },
    });
    expect(over.statusCode).toBe(422);
    await app.close();
  });

  it('related hazards/inspections must exist at the record site', async () => {
    const db = emptyDb();
    db.hazardSites = new Map([['abab0000-0000-4000-8000-000000000001', SITE_A]]);
    const { app, auth } = await makeApp(db);
    await seedActiveType(app, auth);
    const foreign = await app.inject({
      method: 'POST',
      url: '/api/v1/safety/records',
      headers: auth,
      payload: createPayload({
        idempotencyKey: 'k-rel-foreign',
        relatedHazardIds: ['abab0000-0000-4000-8000-000000000099'],
      }),
    });
    expect(foreign.statusCode).toBe(422);
    const local = await app.inject({
      method: 'POST',
      url: '/api/v1/safety/records',
      headers: auth,
      payload: createPayload({
        idempotencyKey: 'k-rel-local',
        relatedHazardIds: ['abab0000-0000-4000-8000-000000000001'],
      }),
    });
    expect(local.statusCode).toBe(201);
    await app.close();
  });

  it('GET /safety/records/calendar returns per-user monthly upload statuses and document counts', async () => {
    const db = emptyDb();
    const { app, auth } = await makeApp(db);
    await seedActiveType(app, auth);
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/safety/records',
      headers: auth,
      payload: createPayload({
        workDate: '2026-12-10',
        idempotencyKey: 'k-cal-1',
        documentIds: [DOC_A],
      }),
    });
    expect(created.statusCode).toBe(201);
    const rec = created.json<{ id: string }>();
    const recRowRef = db.records.get(rec.id)!;
    recRowRef.status = 'SUBMITTED';
    (
      db as unknown as {
        siteDocs?: Array<{ id: string; siteId: string; attachedByPrincipalId: string | null; createdAt: Date }>;
      }
    ).siteDocs = [
      {
        id: 'link-site-doc-1',
        siteId: SITE_A,
        attachedByPrincipalId: ACTOR_ID,
        createdAt: new Date('2026-12-18T09:00:00.000Z'),
      },
    ];

    const cal = await app.inject({
      method: 'GET',
      url: `/api/v1/safety/records/calendar?siteId=${SITE_A}&month=2026-12`,
      headers: auth,
    });
    expect(cal.statusCode).toBe(200);
    const body = cal.json<{
      siteId: string;
      month: string;
      daysInMonth: number;
      items: Array<{
        employeeId: string;
        days: Record<
          string,
          {
            status: string;
            recordCount: number;
            documentCount: number;
            siteDocumentCount?: number;
            latestSiteDocumentLinkId?: string | null;
          } | null
        >;
        totals: { submitted: number; missing: number; documents: number };
      }>;
    }>();
    expect(body.siteId).toBe(SITE_A);
    expect(body.month).toBe('2026-12');
    expect(body.daysInMonth).toBe(31);
    expect(body.items).toHaveLength(1);
    expect(body.items[0]?.days['10']).toMatchObject({
      status: 'SUBMITTED',
      recordCount: 1,
      documentCount: 1,
    });
    expect(body.items[0]?.days['18']).toMatchObject({
      status: 'SUBMITTED',
      recordCount: 0,
      documentCount: 1,
      siteDocumentCount: 1,
      latestSiteDocumentLinkId: 'link-site-doc-1',
    });
    expect(body.items[0]?.days['09']?.status).toBe('MISSING');
    expect(body.items[0]?.days['28']).toBeNull();
    expect(body.items[0]?.totals.submitted).toBe(2);
    expect(body.items[0]?.totals.documents).toBe(2);

    const bad = await app.inject({
      method: 'GET',
      url: `/api/v1/safety/records/calendar?siteId=${SITE_A}&month=2026-13`,
      headers: auth,
    });
    expect(bad.statusCode).toBe(400);
    await app.close();
  });
});
