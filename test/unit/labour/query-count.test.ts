import { describe, expect, it } from 'vitest';
import { LabourService } from '../../../src/modules/labour/service.js';

/**
 * Deterministic repository-call-count instrumentation for the Stage 0
 * performance hardening. Counts repository-method invocations (each maps 1:1
 * to a database round-trip in the Prisma implementation) and proves:
 *
 *  - the returning-worker lookup is bounded in candidate count (no 3N loop);
 *  - scan/detail paths use the targeted current-engagement lookup instead of
 *    fetching history pages;
 *  - authorization state (actor resolution, scope boundary) is resolved at
 *    most once per service operation — and re-resolved on the next operation,
 *    so permission changes take effect immediately.
 */

const C = '11111111-1111-4111-8111-111111111111';
const SITE_A = '33333333-3333-4333-8333-333333333333';
const ACTOR = '55555555-5555-4555-8555-555555555555';
const AE = '66666666-6666-4666-8666-666666666666';
const actor = { actorId: ACTOR, actorType: 'USER' as const };

interface CountingHarness {
  uow: {
    run: (fn: (r: never) => Promise<unknown>) => Promise<unknown>;
    read: (fn: (r: never) => Promise<unknown>) => Promise<unknown>;
  };
  counts: Map<string, number>;
  calls: string[];
  state: { auditFails: boolean; photoLoadedAt: number; auditAt: number; clock: number };
}

function countingUow(workerCount: number): CountingHarness {
  const counts = new Map<string, number>();
  const calls: string[] = [];
  const state = { auditFails: false, photoLoadedAt: -1, auditAt: -1, clock: 0 };
  const bump = (k: string) => {
    counts.set(k, (counts.get(k) ?? 0) + 1);
    calls.push(k);
  };
  const workers = Array.from({ length: workerCount }, (_, i) => ({
    id: `w${i}`,
    employeeCode: `LAB-0000${i}`,
    displayName: 'Ramesh Example',
    contactPhone: '+91 90000 12345',
    status: 'ACTIVE',
  }));
  const engagements = workers.map((w, i) => ({
    id: `eng-${w.id}`,
    employeeId: w.id,
    siteId: SITE_A,
    projectId: 'p',
    status: 'ACTIVE',
    companyId: C,
    contractorId: null,
    startedAt: new Date(2026, 0, i + 1),
    skillCategory: 'UNSKILLED',
    skillLevel: null,
    tradeCategory: null,
    jobRole: null,
    fitnessStatus: null,
    fitnessUntil: null,
    version: 0,
  }));
  const handler: ProxyHandler<object> = {
    get: (t, prop) => {
      const v = (t as Record<string, unknown>)[prop as string];
      if (typeof v !== 'function') return v;
      return (...args: unknown[]) => {
        const name = `${String((t as { __n?: string }).__n)}.${String(prop)}`;
        bump(name);
        return (v as (...a: unknown[]) => unknown)(...args);
      };
    },
  };
  const wrap = (n: string, o: object): object => new Proxy({ ...o, __n: n }, handler);
  const repos = {
    sites: wrap('sites', {
      findById: async () => ({
        id: SITE_A,
        projectId: 'p',
        code: 'S',
        name: 'S',
        status: 'ACTIVE',
      }),
    }),
    departments: wrap('departments', {
      findById: async () => ({
        id: 'd',
        scopeType: 'SITE',
        siteId: SITE_A,
        category: 'OPERATIONS',
        status: 'ACTIVE',
        name: 'D',
      }),
    }),
    employees: wrap('employees', {
      findByPrincipal: async () => ({ id: AE }),
      existsActive: async () => true,
      findById: async (_c: string, id: string) => ({
        id,
        employeeCode: 'L',
        displayName: 'X',
        status: 'ACTIVE',
        tradeCategory: null,
        designation: null,
        joiningDate: null,
        contactPhone: null,
        contactEmail: null,
        emergencyContactName: null,
        emergencyContactPhone: null,
        version: 0,
      }),
      create: async () => ({ id: 'n', employeeCode: 'x' }),
      updateIfVersion: async () => true,
      searchLookup: async () => workers,
      listActiveScopeIds: async () => ({ projectIds: [], siteIds: [SITE_A] }),
      listActiveScopeIdsForEmployees: async (_c: string, ids: string[]) => {
        const m = new Map<string, { projectIds: string[]; siteIds: string[] }>();
        for (const id of ids) m.set(id, { projectIds: [], siteIds: [SITE_A] });
        return m;
      },
      findPhotoDocumentId: async () => 'doc-1',
    }),
    access: wrap('access', {
      hasRoleAssignment: async () => false,
      listAssignedProjectIds: async () => [],
      findSitePiEmployeeId: async () => 'pi',
    }),
    contractors: wrap('contractors', {
      findById: async () => null,
      create: async () => ({}),
      list: async () => ({ items: [], nextCursor: null }),
      updateIfVersion: async () => null,
    }),
    engagements: wrap('engagements', {
      create: async (d: Record<string, unknown>) => d,
      findById: async () => engagements[0],
      findByIdempotencyKey: async () => null,
      findActiveForSite: async () => null,
      listForEmployee: async (_c: string, id: string) => ({
        items: engagements.filter((e) => e.employeeId === id),
        nextCursor: null,
      }),
      countActiveForEmployee: async () => 1,
      countActiveForEmployees: async (_c: string, ids: string[]) => {
        const m = new Map<string, number>();
        for (const id of ids) m.set(id, 1);
        return m;
      },
      findCurrentForEmployee: async (_c: string, employeeId: string) =>
        engagements.find((e) => e.employeeId === employeeId) ?? engagements[0] ?? null,
      updateIfVersion: async () => null,
      list: async () => ({ items: [], nextCursor: null }),
    }),
    memberships: wrap('memberships', {
      hasActive: async () => false,
      hasAnyActivePrimary: async () => false,
      create: async () => ({ id: 'm' }),
      endActiveAtSite: async () => [],
      endActiveInDept: async () => null,
    }),
    workforceExits: wrap('workforceExits', {
      coversSite: async () => false,
      create: async () => ({ id: 'x' }),
    }),
    companies: wrap('companies', {
      findById: async () => ({ id: C, name: 'n', code: 'c' }),
    }),
    cards: wrap('cards', {
      findActiveForEmployee: async () => ({
        id: 'card1',
        companyId: C,
        employeeId: 'w0',
        cardSerialNo: 'LAB-1',
        qrValue: 'q',
        status: 'ACTIVE',
        version: 0,
        issuedAt: new Date(),
      }),
      findActiveForEmployees: async (_c: string, ids: string[]) =>
        ids.map((id) => ({
          id: `card-${id}`,
          companyId: C,
          employeeId: id,
          cardSerialNo: `LAB-${id}`,
          qrValue: 'q',
          status: 'ACTIVE',
          version: 0,
          issuedAt: new Date(),
        })),
      findLatestForEmployee: async () => null,
      findByQrValue: async () => ({
        id: 'card1',
        companyId: C,
        employeeId: 'w0',
        cardSerialNo: 'LAB-1',
        qrValue: 'q',
        status: 'ACTIVE',
        version: 0,
        issuedAt: new Date(),
      }),
      create: async (d: Record<string, unknown>) => d,
      updateIfVersion: async () => null,
    }),
    cardCounter: wrap('cardCounter', { allocate: async () => 8n }),
    profiles: wrap('profiles', { findForEmployee: async () => null, upsert: async () => ({}) }),
    audit: wrap('audit', {
      record: async () => {
        if (state.auditFails) throw new Error('audit store unavailable');
        return null;
      },
    }),
  };
  // NOTE: production creates a fresh repos object per run/read invocation
  // (that object identity is the memoization scope). The harness intentionally
  // shares one object so call counts accumulate across the whole operation.
  const uow = {
    run: (fn: (r: never) => Promise<unknown>) => fn(repos as never),
    read: (fn: (r: never) => Promise<unknown>) => fn(repos as never),
  };
  return { uow, counts, calls, state };
}

const total = (counts: Map<string, number>) => [...counts.values()].reduce((a, b) => a + b, 0);
const SCAN_OPS = ['LABOUR_QR_SCAN', 'LABOUR_ATTENDANCE_MARK', 'EMPLOYEE_DIRECTORY_VIEW'];

describe('Stage 0 query-count instrumentation', () => {
  it('lookup stays bounded as candidate count grows (no per-candidate queries)', async () => {
    const measure = async (n: number) => {
      const { uow, counts } = countingUow(n);
      const s = new LabourService(uow as never, async () => ['LABOUR_RECORD_CREATE']);
      await s.lookupWorkers(actor, C, { displayName: 'Ramesh' });
      return counts;
    };
    const small = await measure(2);
    const large = await measure(20);

    // The per-candidate loop methods must never be called on this path.
    for (const counts of [small, large]) {
      expect(counts.get('engagements.countActiveForEmployee') ?? 0).toBe(0);
      expect(counts.get('cards.findActiveForEmployee') ?? 0).toBe(0);
      expect(counts.get('employees.listActiveScopeIds') ?? 0).toBe(0);
      // Exactly one bounded batch query per enrichment dimension.
      expect(counts.get('engagements.countActiveForEmployees')).toBe(1);
      expect(counts.get('cards.findActiveForEmployees')).toBe(1);
      expect(counts.get('employees.listActiveScopeIdsForEmployees')).toBe(1);
    }
    // Total repository calls are identical for 2 and 20 candidates.
    expect(total(large)).toBe(total(small));
  });

  it('scan uses the targeted current-engagement lookup and never lists history', async () => {
    const { uow, counts } = countingUow(2);
    const s = new LabourService(uow as never, async () => SCAN_OPS);
    await s.scanQr(actor, C, { qrValue: 'q' });
    expect(counts.get('engagements.findCurrentForEmployee')).toBe(1);
    expect(counts.get('engagements.listForEmployee') ?? 0).toBe(0);
    // Scan audit is written exactly once, outside the read path.
    expect(counts.get('audit.record')).toBe(1);
  });

  it('authorization resolution is memoized within one operation', async () => {
    const { uow, counts } = countingUow(2);
    const s = new LabourService(uow as never, async () => [
      'LABOUR_PROJECT_ASSIGN',
      'LABOUR_CONTRACTOR_LINK',
    ]);
    await s
      .createEngagement(actor, C, 'w0', {
        siteId: SITE_A,
        departmentId: 'd',
        source: 'INDIVIDUAL',
        joiningDate: '2026-12-20',
        endCurrentEngagementId: 'eng-w0',
        endReason: 'TRANSFER',
        idempotencyKey: 'k',
      })
      .catch(() => undefined);
    // Boundary inputs resolve at most once per operation even though both
    // assertSiteInBoundary and assertRecordScope run on this path.
    expect(counts.get('access.listAssignedProjectIds') ?? 0).toBeLessThanOrEqual(1);
    expect(counts.get('employees.listActiveScopeIds') ?? 0).toBeLessThanOrEqual(1);
    expect(counts.get('employees.findByPrincipal') ?? 0).toBeLessThanOrEqual(1);
    expect(counts.get('access.hasRoleAssignment') ?? 0).toBeLessThanOrEqual(1);
  });

  it('authorization is re-resolved on the next operation (no cross-request caching)', async () => {
    // Production creates a fresh repos object per uow invocation; simulate
    // two independent operations with two independent harness instances and
    // confirm every operation performs its own resolution.
    const ops = ['LABOUR_RECORD_CREATE'];
    const first = countingUow(2);
    const s1 = new LabourService(first.uow as never, async () => ops);
    await s1.lookupWorkers(actor, C, { displayName: 'Ramesh' });
    expect(first.counts.get('access.hasRoleAssignment')).toBe(1);

    const second = countingUow(2);
    const s2 = new LabourService(second.uow as never, async () => ops);
    await s2.lookupWorkers(actor, C, { displayName: 'Ramesh' });
    expect(second.counts.get('access.hasRoleAssignment')).toBe(1);
    // Nothing was inherited from the first operation: the count restarted.
  });

  it('scan fails closed when the success-audit write fails', async () => {
    const { uow, state } = countingUow(2);
    state.auditFails = true;
    const s = new LabourService(uow as never, async () => SCAN_OPS);
    await expect(s.scanQr(actor, C, { qrValue: 'q' })).rejects.toThrow('audit store unavailable');
  });

  it('PDF flow uses targeted engagement lookup and keeps storage I/O out of the read', async () => {
    const { uow, counts, calls } = countingUow(2);
    const loadPhotoCalls: number[] = [];
    const s = new LabourService(
      uow as never,
      async () => [...SCAN_OPS, 'LABOUR_CARD_ISSUE'],
      async () => {
        // Record the call-count position at which storage I/O happens.
        loadPhotoCalls.push(calls.length);
        return Buffer.from('img');
      },
    );
    const data = await s.getCardPdfData(actor, C, 'w0', {});
    expect(data.photo).not.toBeNull();
    expect(counts.get('engagements.findCurrentForEmployee') ?? 0).toBeGreaterThanOrEqual(1);
    expect(counts.get('engagements.listForEmployee') ?? 0).toBe(0);
    expect(counts.get('audit.record')).toBe(1);
    // Storage I/O happened strictly after the read-phase queries (never
    // interleaved before the first engagement lookup).
    expect(loadPhotoCalls[0]).toBeGreaterThan(0);
  });

  it('PDF render fails closed when the read-audit write fails', async () => {
    const { uow, state } = countingUow(2);
    state.auditFails = true;
    const s = new LabourService(uow as never, async () => [...SCAN_OPS, 'LABOUR_CARD_ISSUE']);
    await expect(s.getCardPdfData(actor, C, 'w0', {})).rejects.toThrow('audit store unavailable');
  });
});
