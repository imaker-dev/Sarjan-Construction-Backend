import { describe, it, expect } from 'vitest';
import { LabourService } from '../../../src/modules/labour/service.js';
import {
  LabourConflictError,
  LabourDuplicateEngagementError,
  LabourEntityNotFoundError,
  LabourValidationError,
} from '../../../src/modules/labour/errors.js';
import { ForbiddenError } from '../../../src/common/errors/app-error.js';
import { renderLabourCardPdf } from '../../../src/modules/labour/card-pdf.js';
import type {
  Contractor,
  LabourCard,
  LabourEngagement,
  LabourRepos,
  LabourUnitOfWork,
} from '../../../src/modules/labour/types.js';
import type { AuditRecord } from '../../../src/modules/organization/types.js';

const COMPANY_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_COMPANY = '11111111-1111-4111-8111-111111111199';
const PROJECT_ID = '22222222-2222-4222-8222-222222222222';
const SITE_A = '33333333-3333-4333-8333-333333333333';
const SITE_B = '44444444-4444-4444-8444-444444444444';
const ACTOR_ID = '55555555-5555-4555-8555-555555555555';
const ACTOR_EMP_ID = '66666666-6666-4666-8666-666666666666';
const WORKER_ID = '77777777-7777-4777-8777-777777777777';
const DEPT_ID = '88888888-8888-4888-8888-888888888888';
const DEPT_B = '88888888-8888-4888-8888-888888888899';
const CONTRACTOR_ID = '99999999-9999-4999-8999-999999999991';
const SUBCONTRACTOR_ID = '99999999-9999-4999-8999-999999999992';
const PI_EMP_ID = '99999999-9999-4999-8999-999999999993';
const ENG_ID = '99999999-9999-4999-8999-999999999994';
const CARD_ID = '99999999-9999-4999-8999-999999999995';

const actor = { actorId: ACTOR_ID, actorType: 'USER' as const };

const siteRow = {
  id: SITE_A,
  projectId: PROJECT_ID,
  code: 'S-A',
  name: 'Site A',
  status: 'ACTIVE',
};

const deptRow = {
  id: DEPT_ID,
  scopeType: 'SITE',
  siteId: SITE_A,
  category: 'OPERATIONS',
  status: 'ACTIVE',
  name: 'Civil Works',
};

function makeContractor(overrides: Partial<Contractor> = {}): Contractor {
  return {
    id: CONTRACTOR_ID,
    companyId: COMPANY_ID,
    code: 'CTR-001',
    name: 'BuildRight Contractors',
    type: 'CONTRACTOR',
    parentContractorId: null,
    workOrderRef: null,
    contactName: null,
    contactPhone: null,
    contactEmail: null,
    address: null,
    city: null,
    state: null,
    pincode: null,
    gstNumber: null,
    panNumber: null,
    tradeCategories: [],
    projectId: null,
    siteIds: [],
    contractStartDate: null,
    contractEndDate: null,
    contractValue: null,
    approvedHeadcount: null,
    labourLicenceNo: null,
    labourLicenceValidUntil: null,
    pfCode: null,
    esicCode: null,
    wcPolicyNo: null,
    wcPolicyValidUntil: null,
    bankAccountName: null,
    bankAccountNo: null,
    bankIfscCode: null,
    bankName: null,
    paymentTermsDays: null,
    status: 'ACTIVE',
    version: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function makeEngagement(overrides: Partial<LabourEngagement> = {}): LabourEngagement {
  return {
    id: ENG_ID,
    companyId: COMPANY_ID,
    employeeId: WORKER_ID,
    projectId: PROJECT_ID,
    siteId: SITE_A,
    departmentId: DEPT_ID,
    source: 'INDIVIDUAL',
    contractorId: null,
    skillCategory: 'SKILLED',
    skillLevel: 'L2',
    tradeCategory: 'Masonry',
    jobRole: 'Mason',
    supervisorEmployeeId: null,
    workAssignmentNote: null,
    responsiblePiEmployeeId: PI_EMP_ID,
    joiningDate: new Date('2026-12-01T00:00:00.000Z'),
    startedAt: new Date(),
    endedAt: null,
    endReason: null,
    status: 'ACTIVE',
    fitnessStatus: 'FIT',
    fitnessUntil: new Date('2027-06-01T00:00:00.000Z'),
    safetyInductionAt: null,
    ppeIssuedAt: null,
    version: 0,
    idempotencyKey: 'idem-eng-1',
    createdByPrincipalId: ACTOR_ID,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function makeCard(overrides: Partial<LabourCard> = {}): LabourCard {
  return {
    id: CARD_ID,
    companyId: COMPANY_ID,
    employeeId: WORKER_ID,
    cardSerialNo: 'LAB-00007',
    qrValue: 'opaque-qr-value-1',
    status: 'ACTIVE',
    issuedByPrincipalId: ACTOR_ID,
    issuedAt: new Date(),
    replacedByCardId: null,
    revokedAt: null,
    revokeReason: null,
    version: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

const workerRow = {
  id: WORKER_ID,
  employeeCode: 'LAB-00007',
  displayName: 'Ramesh Example',
  status: 'ACTIVE',
  tradeCategory: 'Masonry',
  designation: 'Mason',
  joiningDate: new Date('2026-12-01T00:00:00.000Z'),
  contactPhone: '+91 90000 12345',
  contactEmail: null,
  emergencyContactName: 'Suresh Example',
  emergencyContactPhone: '+91 90000 67890',
  version: 3,
};

interface StubState {
  isOwner?: boolean;
  actorEmployee?: { id: string } | null;
  assignedProjectIds?: string[];
  actorSiteIds?: string[];
  engagements?: LabourEngagement[];
  cards?: LabourCard[];
  employees?: Record<string, typeof workerRow>;
  contractors?: Record<string, Contractor>;
  audits?: AuditRecord[];
  membershipsCreated?: number;
  depts?: Record<string, typeof deptRow>;
  dept?: typeof deptRow | null;
  site?: typeof siteRow | null;
  profile?: { bloodGroup?: string | null; currentAddress?: string | null } | null;
  attendanceSessions?: Array<{
    employeeId: string;
    siteId: string | null;
    businessDate: string;
    status: string;
    punchInAt: Date;
    punchOutAt: Date | null;
  }>;
  exitCoversSite?: boolean;
  serial?: bigint;
}

function makeStubUow(state: StubState = {}): LabourUnitOfWork {
  const engagements = state.engagements ?? [];
  const cards = state.cards ?? [];
  const employees = state.employees ?? { [WORKER_ID]: workerRow };
  const contractors = state.contractors ?? { [CONTRACTOR_ID]: makeContractor() };
  const audits = state.audits ?? [];
  const memberships = { created: state.membershipsCreated ?? 0 };
  let serial = state.serial ?? 7n;

  const repos: LabourRepos = {
    sites: {
      findById: async (_c, siteId) =>
        state.site === null
          ? null
          : siteId === (state.site ?? siteRow).id
            ? (state.site ?? siteRow)
            : siteId === SITE_B
              ? { id: SITE_B, projectId: PROJECT_ID, code: 'S-B', name: 'Site B', status: 'ACTIVE' }
              : null,
    },
    departments: {
      findById: async (_c, id) =>
        state.depts !== undefined
          ? (state.depts[id] ?? null)
          : state.dept === null
            ? null
            : id === DEPT_ID
              ? (state.dept ?? deptRow)
              : null,
    },
    employees: {
      findByPrincipal: async (_c, pid) =>
        pid === ACTOR_ID
          ? state.actorEmployee === undefined
            ? { id: ACTOR_EMP_ID }
            : state.actorEmployee
          : null,
      existsActive: async (_c, id) => employees[id]?.status === 'ACTIVE',
      findById: async (_c, id) => employees[id] ?? null,
      create: async (data) => {
        const id = 'emp-new-' + String(Object.keys(employees).length + 1);
        employees[id] = {
          ...workerRow,
          id,
          employeeCode: String(data.employeeCode),
          displayName: String(data.displayName),
          status: 'ACTIVE',
        };
        return { id, employeeCode: String(data.employeeCode) };
      },
      updateIfVersion: async (_c, id, expectedVersion, data) => {
        const e = employees[id];
        if (e?.version !== expectedVersion) return false;
        Object.assign(e, data);
        e.version += 1;
        return true;
      },
      searchLookup: async (_c, probe) =>
        Object.values(employees).filter(
          (e) =>
            (probe.displayName !== undefined &&
              e.displayName.toLowerCase().includes(probe.displayName.toLowerCase())) ||
            (probe.contactPhone !== undefined && e.contactPhone === probe.contactPhone),
        ),
      listActiveScopeIds: async (_c, id) =>
        id === ACTOR_EMP_ID
          ? { projectIds: [], siteIds: state.actorSiteIds ?? [SITE_A] }
          : {
              projectIds: [],
              siteIds: [
                ...new Set(
                  engagements
                    .filter((e) => e.employeeId === id && e.status === 'ACTIVE')
                    .map((e) => e.siteId),
                ),
              ],
            },
      listActiveScopeIdsForEmployees: async (_c, ids) => {
        const result = new Map<string, { projectIds: string[]; siteIds: string[] }>();
        for (const id of ids) {
          result.set(id, {
            projectIds: [],
            siteIds: [
              ...new Set(
                engagements
                  .filter((e) => e.employeeId === id && e.status === 'ACTIVE')
                  .map((e) => e.siteId),
              ),
            ],
          });
        }
        return result;
      },
      findPhotoDocumentId: async () => null,
    },
    access: {
      hasRoleAssignment: async () => state.isOwner ?? false,
      listAssignedProjectIds: async () => state.assignedProjectIds ?? [],
      findSitePiEmployeeId: async () => PI_EMP_ID,
    },
    contractors: {
      findById: async (_c, id) => contractors[id] ?? null,
      create: async (data) => {
        const c = makeContractor({ id: 'ctr-new', ...data } as unknown as Partial<Contractor>);
        contractors[c.id] = c;
        return c;
      },
      list: async () => ({ items: Object.values(contractors), nextCursor: null }),
      updateIfVersion: async (_c, id, expectedVersion, data) => {
        const c = contractors[id];
        if (c?.version !== expectedVersion) return null;
        Object.assign(c, data);
        c.version += 1;
        return c;
      },
    },
    engagements: {
      create: async (data) => {
        const e = makeEngagement({
          id: `eng-${engagements.length + 1}`,
          ...(data as Partial<LabourEngagement>),
        });
        engagements.push(e);
        return e;
      },
      findById: async (_c, id) => engagements.find((e) => e.id === id) ?? null,
      findByIdempotencyKey: async (_c, pid, key) =>
        engagements.find((e) => e.createdByPrincipalId === pid && e.idempotencyKey === key) ?? null,
      findActiveForSite: async (_c, employeeId, siteId) =>
        engagements.find(
          (e) => e.employeeId === employeeId && e.siteId === siteId && e.status === 'ACTIVE',
        ) ?? null,
      listForEmployee: async (_c, employeeId) => ({
        items: engagements.filter((e) => e.employeeId === employeeId),
        nextCursor: null,
      }),
      countActiveForEmployee: async (_c, employeeId) =>
        engagements.filter((e) => e.employeeId === employeeId && e.status === 'ACTIVE').length,
      countActiveForEmployees: async (_c, ids) => {
        const result = new Map<string, number>();
        for (const id of ids) {
          const n = engagements.filter((e) => e.employeeId === id && e.status === 'ACTIVE').length;
          if (n > 0) result.set(id, n);
        }
        return result;
      },
      findCurrentForEmployee: async (_c, employeeId) => {
        const mine = engagements.filter((e) => e.employeeId === employeeId);
        const active = mine.filter((e) => e.status === 'ACTIVE');
        const pool = active.length > 0 ? active : mine;
        return pool[pool.length - 1] ?? null;
      },
      updateIfVersion: async (_c, id, expectedVersion, data) => {
        const e = engagements.find((x) => x.id === id);
        if (e?.version !== expectedVersion) return null;
        Object.assign(e, data);
        e.version += 1;
        return e;
      },
      list: async (_c, filter) => ({
        items: engagements.filter(
          (e) =>
            (filter.allowedSiteIds?.includes(e.siteId) ?? false) ||
            (filter.allowedProjectIds?.includes(e.projectId) ?? false) ||
            (filter.allowedSiteIds === undefined && filter.allowedProjectIds === undefined),
        ),
        nextCursor: null,
      }),
    },
    memberships: {
      hasActive: async () => false,
      hasAnyActivePrimary: async () => false,
      create: async () => {
        memberships.created += 1;
        return { id: `mem-${memberships.created}` };
      },
      endActiveAtSite: async () => ['mem-ended-1'],
      endActiveInDept: async () => 'mem-ended-1',
    },
    workforceExits: {
      coversSite: async () => state.exitCoversSite ?? false,
      create: async () => ({ id: 'exit-1' }),
    },
    companies: {
      findById: async () => ({ id: COMPANY_ID, name: 'Test Builders', code: 'TB' }),
    },
    attendance: {
      findSessionsByEmployeesAndDates: async (_c, employeeIds, businessDates) =>
        (state.attendanceSessions ?? []).filter(
          (s) => employeeIds.includes(s.employeeId) && businessDates.includes(s.businessDate),
        ),
    },
    cards: {
      findActiveForEmployee: async (_c, employeeId) =>
        cards.find((c) => c.employeeId === employeeId && c.status === 'ACTIVE') ?? null,
      findActiveForEmployees: async (_c, ids) =>
        cards.filter((c) => ids.includes(c.employeeId) && c.status === 'ACTIVE'),
      findLatestForEmployee: async (_c, employeeId) =>
        [...cards].reverse().find((c) => c.employeeId === employeeId) ?? null,
      findByQrValue: async (qr) => cards.find((c) => c.qrValue === qr) ?? null,
      create: async (data) => {
        const c = makeCard({
          id: `card-${cards.length + 1}`,
          ...data,
        });
        cards.push(c);
        return c;
      },
      updateIfVersion: async (_c, id, expectedVersion, data) => {
        // Snapshot semantics like Prisma: the caller's earlier read keeps its
        // stale version, so chained conditional updates see the new version.
        const idx = cards.findIndex((x) => x.id === id);
        const c = cards[idx];
        if (c?.version !== expectedVersion) return null;
        const updated = { ...c, ...(data as Partial<LabourCard>), version: expectedVersion + 1 };
        cards[idx] = updated;
        return updated;
      },
    },
    cardCounter: {
      allocate: async () => ++serial,
    },
    profiles: {
      findForEmployee: async (_c, employeeId) =>
        state.profile
          ? {
              id: 'prof-1',
              companyId: COMPANY_ID,
              employeeId,
              dateOfBirth: null,
              gender: null,
              bloodGroup: state.profile.bloodGroup ?? null,
              currentAddress: state.profile.currentAddress ?? null,
              permanentAddress: null,
              version: 0,
              createdAt: new Date(),
              updatedAt: new Date(),
            }
          : null,
      upsert: async (_c, employeeId, data) => ({
        id: 'prof-1',
        companyId: COMPANY_ID,
        employeeId,
        dateOfBirth: null,
        gender: null,
        bloodGroup: null,
        currentAddress: null,
        permanentAddress: null,
        version: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
        ...(data as object),
      }),
    },
    audit: {
      record: async (entry) => {
        audits.push(entry);
        return null;
      },
    },
  };

  return { run: (fn) => fn(repos), read: (fn) => fn(repos) };
}

const ALL_OPS = [
  'LABOUR_RECORD_CREATE',
  'LABOUR_PROJECT_ASSIGN',
  'LABOUR_CONTRACTOR_LINK',
  'LABOUR_CARD_ISSUE',
  'LABOUR_QR_SCAN',
  'LABOUR_CONTRACTOR_MANAGE',
  'LABOUR_SENSITIVE_VIEW',
  'LABOUR_ATTENDANCE_MARK',
  'EMPLOYEE_DIRECTORY_VIEW',
  'EMPLOYEE_PROFILE_UPDATE',
];

function svc(state: StubState = {}, ops: string[] = ALL_OPS) {
  return new LabourService(makeStubUow(state), async () => ops);
}

const baseRegister = {
  siteId: SITE_A,
  departmentId: DEPT_ID,
  joiningDate: '2026-12-15',
  displayName: 'New Worker',
  idempotencyKey: 'idem-1',
};

describe('LabourService — registration sources', () => {
  it('rejects INDIVIDUAL registrations that carry a contractorId', async () => {
    await expect(
      svc().registerLabour(actor, COMPANY_ID, {
        ...baseRegister,
        source: 'INDIVIDUAL',
        contractorId: CONTRACTOR_ID,
      }),
    ).rejects.toThrow(LabourValidationError);
  });

  it('requires contractorId for CONTRACTOR registrations and validates type', async () => {
    await expect(
      svc().registerLabour(actor, COMPANY_ID, { ...baseRegister, source: 'CONTRACTOR' }),
    ).rejects.toThrow(LabourValidationError);
    // A SUBCONTRACTOR row must not satisfy a CONTRACTOR registration.
    await expect(
      svc({
        contractors: {
          [SUBCONTRACTOR_ID]: makeContractor({
            id: SUBCONTRACTOR_ID,
            type: 'SUBCONTRACTOR',
            parentContractorId: CONTRACTOR_ID,
          }),
        },
      }).registerLabour(actor, COMPANY_ID, {
        ...baseRegister,
        source: 'CONTRACTOR',
        contractorId: SUBCONTRACTOR_ID,
      }),
    ).rejects.toThrow(LabourValidationError);
  });

  it('rejects SUBCONTRACTOR registration when the parent contractor is inactive', async () => {
    await expect(
      svc({
        contractors: {
          [SUBCONTRACTOR_ID]: makeContractor({
            id: SUBCONTRACTOR_ID,
            type: 'SUBCONTRACTOR',
            parentContractorId: CONTRACTOR_ID,
          }),
          [CONTRACTOR_ID]: makeContractor({ status: 'INACTIVE' }),
        },
      }).registerLabour(actor, COMPANY_ID, {
        ...baseRegister,
        source: 'SUBCONTRACTOR',
        contractorId: SUBCONTRACTOR_ID,
      }),
    ).rejects.toThrow(LabourValidationError);
  });

  it('registers a SUBCONTRACTOR worker against an active parent chain', async () => {
    const state: StubState = {
      contractors: {
        [CONTRACTOR_ID]: makeContractor(),
        [SUBCONTRACTOR_ID]: makeContractor({
          id: SUBCONTRACTOR_ID,
          type: 'SUBCONTRACTOR',
          parentContractorId: CONTRACTOR_ID,
        }),
      },
      audits: [],
    };
    const result = await svc(state).registerLabour(actor, COMPANY_ID, {
      ...baseRegister,
      source: 'SUBCONTRACTOR',
      contractorId: SUBCONTRACTOR_ID,
    });
    expect(result.engagement.contractorId).toBe(SUBCONTRACTOR_ID);
    expect(result.card.cardSerialNo).toMatch(/^LAB-\d{5}$/);
    expect(result.membershipCreated).toBe(true);
    expect(result.reusedEmployee).toBe(false);
    // Card issue + registration audited; no qrValue in audit metadata.
    for (const a of state.audits ?? []) {
      expect(JSON.stringify(a.metadata ?? {})).not.toContain('opaque-qr');
    }
  });

  it('requires LABOUR_CONTRACTOR_LINK in addition to LABOUR_RECORD_CREATE', async () => {
    await expect(
      svc({}, ['LABOUR_RECORD_CREATE']).registerLabour(actor, COMPANY_ID, {
        ...baseRegister,
        source: 'CONTRACTOR',
        contractorId: CONTRACTOR_ID,
      }),
    ).rejects.toThrow(ForbiddenError);
  });
});

describe('LabourService — scope and department validation', () => {
  it('denies registration on a site outside the actor boundary', async () => {
    await expect(
      svc().registerLabour(actor, COMPANY_ID, {
        ...baseRegister,
        siteId: SITE_B,
        source: 'INDIVIDUAL',
      }),
    ).rejects.toThrow(ForbiddenError);
  });

  it('rejects a department scoped to a different site', async () => {
    await expect(
      svc({ dept: { ...deptRow, siteId: SITE_B } }).registerLabour(actor, COMPANY_ID, {
        ...baseRegister,
        source: 'INDIVIDUAL',
      }),
    ).rejects.toThrow(LabourValidationError);
  });

  it('rejects a non-labour department category', async () => {
    await expect(
      svc({ dept: { ...deptRow, category: 'FINANCE' } }).registerLabour(actor, COMPANY_ID, {
        ...baseRegister,
        source: 'INDIVIDUAL',
      }),
    ).rejects.toThrow(LabourValidationError);
  });

  it('rejects an inactive site', async () => {
    await expect(
      svc({ site: { ...siteRow, status: 'CLOSED' } }).registerLabour(actor, COMPANY_ID, {
        ...baseRegister,
        source: 'INDIVIDUAL',
      }),
    ).rejects.toThrow(LabourValidationError);
  });

  it('denies everything when the actor has no linked employee record', async () => {
    await expect(
      svc({ actorEmployee: null }).registerLabour(actor, COMPANY_ID, {
        ...baseRegister,
        source: 'INDIVIDUAL',
      }),
    ).rejects.toThrow(ForbiddenError);
  });
});

describe('LabourService — identity, dedupe and engagement lifecycle', () => {
  it('a retried registration replays the stored record without new side-effects', async () => {
    const stored = makeEngagement({ idempotencyKey: 'reg-001' });
    const result = await svc({
      engagements: [stored],
      cards: [makeCard()],
    }).registerLabour(actor, COMPANY_ID, {
      ...baseRegister,
      source: 'INDIVIDUAL',
      displayName: 'Another Name',
      idempotencyKey: 'reg-001',
    });
    expect(result.replayed).toBe(true);
    expect(result.engagement.id).toBe(stored.id);
    expect(result.employee.id).toBe(WORKER_ID);
    expect(result.card.cardSerialNo).toBe('LAB-00007');
  });

  it('rejects a duplicate ACTIVE engagement for the same worker+site', async () => {
    await expect(
      svc({ engagements: [makeEngagement()] }).registerLabour(actor, COMPANY_ID, {
        ...baseRegister,
        source: 'INDIVIDUAL',
        employeeId: WORKER_ID,
      }),
    ).rejects.toThrow(LabourDuplicateEngagementError);
  });

  it('reuses the Employee + card for a returning worker and never auto-merges', async () => {
    const audits: AuditRecord[] = [];
    const result = await svc({
      engagements: [],
      cards: [makeCard()],
      audits,
    }).registerLabour(actor, COMPANY_ID, {
      ...baseRegister,
      source: 'INDIVIDUAL',
      employeeId: WORKER_ID,
    });
    expect(result.reusedEmployee).toBe(true);
    expect(result.employee.employeeCode).toBe('LAB-00007');
    expect(result.card.cardSerialNo).toBe('LAB-00007');
  });

  it('allocates distinct Labour IDs from the company counter', async () => {
    const s = svc({ audits: [] });
    const a = await s.registerLabour(actor, COMPANY_ID, {
      ...baseRegister,
      source: 'INDIVIDUAL',
      idempotencyKey: 'k1',
    });
    const b = await s.registerLabour(actor, COMPANY_ID, {
      ...baseRegister,
      source: 'INDIVIDUAL',
      displayName: 'Second Worker',
      idempotencyKey: 'k2',
    });
    expect(a.card.cardSerialNo).not.toBe(b.card.cardSerialNo);
  });

  it('lookup returns masked candidates and never merges', async () => {
    const candidates = await svc({
      cards: [makeCard()],
      engagements: [makeEngagement()],
    }).lookupWorkers(actor, COMPANY_ID, { displayName: 'Ramesh' });
    expect(candidates).toHaveLength(1);
    const c = candidates[0];
    expect(c).toBeDefined();
    if (c === undefined) return;
    expect(c.labourId).toBe('LAB-00007');
    expect(c.maskedPhone).toBe('••••2345');
    expect(c.maskedPhone).not.toContain('90000');
    expect(c.activeEngagementCount).toBe(1);
  });

  it('site transfer ends the old engagement and keeps the Labour ID', async () => {
    const old = makeEngagement();
    const state: StubState = {
      engagements: [old],
      cards: [makeCard()],
      actorSiteIds: [SITE_A, SITE_B],
      depts: {
        [DEPT_ID]: deptRow,
        [DEPT_B]: { ...deptRow, id: DEPT_B, siteId: SITE_B },
      },
      audits: [],
    };
    const result = await svc(state).createEngagement(actor, COMPANY_ID, WORKER_ID, {
      siteId: SITE_B,
      departmentId: DEPT_B,
      source: 'INDIVIDUAL',
      joiningDate: '2026-12-20',
      endCurrentEngagementId: old.id,
      endReason: 'TRANSFER',
      idempotencyKey: 'idem-t',
    });
    expect(result.endedEngagement?.status).toBe('ENDED');
    expect(result.endedEngagement?.endReason).toBe('TRANSFER');
    expect(result.engagement.siteId).toBe(SITE_B);
    expect(result.engagement.employeeId).toBe(WORKER_ID);
  });

  it('rejects TRANSFER to the same site (that is a CONTRACTOR_CHANGE)', async () => {
    const old = makeEngagement();
    await expect(
      svc({ engagements: [old] }).createEngagement(actor, COMPANY_ID, WORKER_ID, {
        siteId: SITE_A,
        departmentId: DEPT_ID,
        source: 'CONTRACTOR',
        contractorId: CONTRACTOR_ID,
        joiningDate: '2026-12-20',
        endCurrentEngagementId: old.id,
        endReason: 'TRANSFER',
        idempotencyKey: 'idem-t2',
      }),
    ).rejects.toThrow(LabourValidationError);
  });

  it('site exit keeps the card when another ACTIVE engagement remains', async () => {
    const other = makeEngagement({ id: 'eng-other', siteId: SITE_B });
    const result = await svc({
      engagements: [makeEngagement(), other],
      cards: [makeCard()],
      actorSiteIds: [SITE_A, SITE_B],
    }).endEngagement(actor, COMPANY_ID, WORKER_ID, ENG_ID, { expectedVersion: 0 });
    expect(result.cardRevoked).toBe(false);
  });

  it('site exit on the last engagement revokes the card', async () => {
    const card = makeCard();
    const state: StubState = {
      engagements: [makeEngagement()],
      cards: [card],
    };
    const result = await svc(state).endEngagement(actor, COMPANY_ID, WORKER_ID, ENG_ID, {
      expectedVersion: 0,
    });
    expect(result.cardRevoked).toBe(true);
    expect(state.cards?.find((c) => c.id === card.id)?.status).toBe('REVOKED');
  });
});

describe('LabourService — engagement compliance markers', () => {
  it('sets fitness, induction and PPE markers in one versioned update', async () => {
    const eng = makeEngagement({ fitnessStatus: null, fitnessUntil: null });
    const updated = await svc({ engagements: [eng] }).patchEngagementCompliance(
      actor,
      COMPANY_ID,
      WORKER_ID,
      ENG_ID,
      {
        fitnessStatus: 'FIT',
        fitnessUntil: '2027-06-30',
        safetyInductionAt: '2026-12-02',
        ppeIssuedAt: '2026-12-02',
        expectedVersion: 0,
      },
    );
    expect(updated.fitnessStatus).toBe('FIT');
    expect(updated.fitnessUntil?.toISOString()).toBe('2027-06-30T00:00:00.000Z');
    expect(updated.safetyInductionAt?.toISOString()).toBe('2026-12-02T00:00:00.000Z');
    expect(updated.ppeIssuedAt?.toISOString()).toBe('2026-12-02T00:00:00.000Z');
    expect(updated.version).toBe(1);
  });

  it('clears a marker back to pending with null', async () => {
    const eng = makeEngagement({ ppeIssuedAt: new Date('2026-12-02T00:00:00.000Z') });
    const updated = await svc({ engagements: [eng] }).patchEngagementCompliance(
      actor,
      COMPANY_ID,
      WORKER_ID,
      ENG_ID,
      { ppeIssuedAt: null, expectedVersion: 0 },
    );
    expect(updated.ppeIssuedAt).toBeNull();
    expect(updated.fitnessStatus).toBe('FIT');
  });

  it('UNFIT clears the fitness validity window', async () => {
    const updated = await svc({ engagements: [makeEngagement()] }).patchEngagementCompliance(
      actor,
      COMPANY_ID,
      WORKER_ID,
      ENG_ID,
      { fitnessStatus: 'UNFIT', expectedVersion: 0 },
    );
    expect(updated.fitnessStatus).toBe('UNFIT');
    expect(updated.fitnessUntil).toBeNull();
  });

  it('FIT requires fitnessUntil', async () => {
    const eng = makeEngagement({ fitnessStatus: null, fitnessUntil: null });
    await expect(
      svc({ engagements: [eng] }).patchEngagementCompliance(actor, COMPANY_ID, WORKER_ID, ENG_ID, {
        fitnessStatus: 'FIT',
        expectedVersion: 0,
      }),
    ).rejects.toThrow(LabourValidationError);
  });

  it('rejects an empty compliance body and a stale version', async () => {
    const eng = makeEngagement();
    const s = svc({ engagements: [eng] });
    await expect(
      s.patchEngagementCompliance(actor, COMPANY_ID, WORKER_ID, ENG_ID, { expectedVersion: 0 }),
    ).rejects.toThrow(LabourValidationError);
    await expect(
      s.patchEngagementCompliance(actor, COMPANY_ID, WORKER_ID, ENG_ID, {
        ppeIssuedAt: '2026-12-02',
        expectedVersion: 9,
      }),
    ).rejects.toThrow(LabourConflictError);
  });

  it('hides engagements belonging to another employee', async () => {
    const eng = makeEngagement({ employeeId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' });
    await expect(
      svc({ engagements: [eng] }).patchEngagementCompliance(
        actor,
        COMPANY_ID,
        WORKER_ID,
        eng.id,
        { ppeIssuedAt: '2026-12-02', expectedVersion: 0 },
      ),
    ).rejects.toThrow(LabourEntityNotFoundError);
  });
});

describe('LabourService — card lifecycle', () => {
  it('reissue keeps the Labour ID serial and rotates the QR value', async () => {
    const old = makeCard();
    const state: StubState = {
      engagements: [makeEngagement()],
      cards: [old],
    };
    const result = await svc(state).issueCard(actor, COMPANY_ID, WORKER_ID, {
      reason: 'lost card',
    });
    expect(result.replacedCardId).toBe(old.id);
    expect(result.card.cardSerialNo).toBe(old.cardSerialNo);
    expect(result.card.qrValue).not.toBe(old.qrValue);
    const replaced = state.cards?.find((c) => c.id === old.id);
    expect(replaced?.status).toBe('REPLACED');
    expect(replaced?.replacedByCardId).toBe(result.card.id);
  });

  it('revokes a card with optimistic concurrency', async () => {
    const updated = await svc({
      engagements: [makeEngagement()],
      cards: [makeCard()],
    }).revokeCard(actor, COMPANY_ID, WORKER_ID, {
      reason: 'worker left',
      expectedVersion: 0,
    });
    expect(updated.status).toBe('REVOKED');
    // Revoked card no longer scans.
    await expect(
      svc({
        engagements: [makeEngagement()],
        cards: [makeCard({ status: 'REVOKED' })],
      }).scanQr(actor, COMPANY_ID, { qrValue: 'opaque-qr-value-1' }),
    ).rejects.toThrow(LabourEntityNotFoundError);
  });
});

describe('LabourService — QR scan', () => {
  it('returns safe fields only and gates MARK_ATTENDANCE on its operation', async () => {
    const state: StubState = {
      engagements: [makeEngagement()],
      cards: [makeCard()],
      audits: [],
    };
    const res = await svc(state).scanQr(actor, COMPANY_ID, {
      qrValue: 'opaque-qr-value-1',
    });
    expect(res.labourId).toBe('LAB-00007');
    expect(res.displayName).toBe('Ramesh Example');
    expect(res.site?.id).toBe(SITE_A);
    expect(res.allowedActions).toContain('MARK_ATTENDANCE');
    // No restricted PII keys in the response shape.
    expect(res).not.toHaveProperty('contactPhone');
    expect(res).not.toHaveProperty('dateOfBirth');
    expect(res).not.toHaveProperty('qrValue');
    const scanAudit = (state.audits ?? []).find((a) => a.action === 'LABOUR_SCAN');
    expect(JSON.stringify(scanAudit?.metadata ?? {})).not.toContain('opaque-qr-value-1');
  });

  it('omits MARK_ATTENDANCE without the attendance operation', async () => {
    const res = await svc(
      { engagements: [makeEngagement()], cards: [makeCard()] },
      ALL_OPS.filter((o) => o !== 'LABOUR_ATTENDANCE_MARK'),
    ).scanQr(actor, COMPANY_ID, { qrValue: 'opaque-qr-value-1' });
    expect(res.allowedActions).toEqual(['VIEW']);
  });

  it('unknown QR fails closed and writes a denial audit without the QR value', async () => {
    const audits: AuditRecord[] = [];
    await expect(
      svc({ audits }).scanQr(actor, COMPANY_ID, { qrValue: 'does-not-exist' }),
    ).rejects.toThrow(LabourEntityNotFoundError);
    const denied = audits.find((a) => a.action === 'LABOUR_SCAN_DENIED');
    expect(denied).toBeDefined();
    expect(JSON.stringify(denied?.metadata ?? {})).not.toContain('does-not-exist');
  });

  it('out-of-scope site denies without revealing the card', async () => {
    const audits: AuditRecord[] = [];
    await expect(
      svc({
        engagements: [makeEngagement({ siteId: SITE_B })],
        cards: [makeCard()],
        audits,
      }).scanQr(actor, COMPANY_ID, { qrValue: 'opaque-qr-value-1' }),
    ).rejects.toThrow(LabourEntityNotFoundError);
    expect(audits.some((a) => a.action === 'LABOUR_SCAN_DENIED')).toBe(true);
  });

  it('a QR value from another company fails identically to unknown', async () => {
    await expect(
      svc({
        engagements: [makeEngagement()],
        cards: [makeCard({ companyId: OTHER_COMPANY })],
      }).scanQr(actor, COMPANY_ID, { qrValue: 'opaque-qr-value-1' }),
    ).rejects.toThrow(LabourEntityNotFoundError);
  });

  it('requires LABOUR_QR_SCAN', async () => {
    await expect(
      svc(
        { engagements: [makeEngagement()], cards: [makeCard()] },
        ALL_OPS.filter((o) => o !== 'LABOUR_QR_SCAN'),
      ).scanQr(actor, COMPANY_ID, { qrValue: 'opaque-qr-value-1' }),
    ).rejects.toThrow(ForbiddenError);
  });
});

describe('LabourService — sensitive-field redaction', () => {
  const state: StubState = {
    engagements: [makeEngagement()],
    cards: [makeCard()],
    profile: { bloodGroup: 'B+' },
  };

  it('detail masks contact and omits the sensitive block without the grant', async () => {
    const res = await svc(
      state,
      ALL_OPS.filter((o) => o !== 'LABOUR_SENSITIVE_VIEW'),
    ).getLabour(actor, COMPANY_ID, WORKER_ID);
    expect(res.employee.contactPhone).toBe('••••2345');
    expect(res.employee.contactEmail).toBeNull();
    expect(res).not.toHaveProperty('sensitive');
  });

  it('detail exposes restricted fields only with LABOUR_SENSITIVE_VIEW', async () => {
    const res = await svc(state).getLabour(actor, COMPANY_ID, WORKER_ID);
    expect(res.employee.contactPhone).toBe('+91 90000 12345');
    expect(res.sensitive?.emergencyContactName).toBe('Suresh Example');
  });

  it('patching restricted fields requires the sensitive grant', async () => {
    await expect(
      svc(
        state,
        ALL_OPS.filter((o) => o !== 'LABOUR_SENSITIVE_VIEW'),
      ).patchLabour(actor, COMPANY_ID, WORKER_ID, {
        profile: { bloodGroup: 'O+' },
        expectedVersion: 3,
      }),
    ).rejects.toThrow(ForbiddenError);
  });

  it('PDF data prints contact only when allowed AND requested', async () => {
    const without = await svc(
      state,
      ALL_OPS.filter((o) => o !== 'LABOUR_SENSITIVE_VIEW'),
    ).getCardPdfData(actor, COMPANY_ID, WORKER_ID, {
      includeContact: true,
      includeBloodGroup: true,
    });
    expect(without.contactPhone).toBeNull();
    expect(without.bloodGroup).toBeNull();
    const withGrant = await svc(state).getCardPdfData(actor, COMPANY_ID, WORKER_ID, {
      includeContact: true,
      includeBloodGroup: true,
    });
    expect(withGrant.contactPhone).toBe('+91 90000 12345');
    expect(withGrant.bloodGroup).toBe('B+');
    expect(withGrant.joiningDate).toBeInstanceOf(Date);
    const notRequested = await svc(state).getCardPdfData(actor, COMPANY_ID, WORKER_ID, {});
    expect(notRequested.contactPhone).toBeNull();
    expect(notRequested.bloodGroup).toBeNull();
  });
});

describe('renderLabourCardPdf — field allowlist', () => {
  it('renders a PDF from allowlisted fields only', async () => {
    const buf = await renderLabourCardPdf({
      companyName: 'Test Builders',
      companyLogo: null,
      labourId: 'LAB-00007',
      displayName: 'Ramesh Example',
      skillCategory: 'SKILLED',
      skillLevel: 'L2',
      tradeCategory: 'Masonry',
      jobRole: 'Mason',
      siteName: 'Site A',
      siteCode: 'S-A',
      contractorName: null,
      issuedAt: new Date('2026-12-15T00:00:00.000Z'),
      joiningDate: new Date('2026-12-08T00:00:00.000Z'),
      qrValue: 'opaque-qr-value-1',
      contactPhone: null,
      address: null,
      bloodGroup: null,
    });
    expect(buf.subarray(0, 5).toString()).toBe('%PDF-');
  });

  it('renders a PDF with restricted fields populated and invalid logo fallback', async () => {
    const buf = await renderLabourCardPdf({
      companyName: 'Sarjan Construction Pvt. Ltd.',
      companyLogo: Buffer.from('not-an-image'),
      labourId: 'LAB-0007',
      displayName: 'Ravi Kumar',
      skillCategory: 'SKILLED',
      skillLevel: 'Grade A',
      tradeCategory: 'Masonry',
      jobRole: 'Mason',
      siteName: 'Shree Skyline',
      siteCode: 'GNR-SKY-SITE-001',
      contractorName: null,
      issuedAt: new Date('2026-12-08T00:00:00.000Z'),
      joiningDate: new Date('2026-12-08T00:00:00.000Z'),
      qrValue: 'opaque-qr-value-2',
      contactPhone: '+91 98765 43210',
      address: 'Vill. Parsa, P.O. Gopalpur, Dist. Patna, Bihar - 800001',
      bloodGroup: 'O+',
      photo: Buffer.from('not-a-photo'),
    });
    expect(buf.subarray(0, 5).toString()).toBe('%PDF-');
  });
});

describe('listLabours — todayAttendance enrichment', () => {
  it('marks workers PRESENT when a session exists for today and ABSENT otherwise', async () => {
    const { getBusinessDate } = await import('../../../src/modules/attendance/types.js');
    const todayDate = getBusinessDate(new Date(), 'Asia/Kolkata');
    const punchIn = new Date();
    const res = await svc({
      engagements: [
        makeEngagement({ id: 'eng-present', employeeId: WORKER_ID }),
        makeEngagement({ id: 'eng-absent', employeeId: '66666666-6666-4666-8666-666666666666' }),
        makeEngagement({
          id: 'eng-ended',
          employeeId: '77777777-7777-4777-8777-777777777777',
          status: 'ENDED',
        }),
      ],
      attendanceSessions: [
        {
          employeeId: WORKER_ID,
          siteId: SITE_A,
          businessDate: todayDate,
          status: 'IN_PROGRESS',
          punchInAt: punchIn,
          punchOutAt: null,
        },
      ],
    }).listLabours(actor, COMPANY_ID, { limit: 20 });

    const presentRow = res.items.find((i) => i.employeeId === WORKER_ID);
    const absentRow = res.items.find((i) => i.employeeId === '66666666-6666-4666-8666-666666666666');
    expect(presentRow?.todayAttendance).toEqual({
      businessDate: todayDate,
      status: 'PRESENT',
      sessionStatus: 'IN_PROGRESS',
      punchInAt: punchIn,
      punchOutAt: null,
    });
    expect(absentRow?.todayAttendance).toEqual({
      businessDate: todayDate,
      status: 'ABSENT',
      sessionStatus: null,
      punchInAt: null,
      punchOutAt: null,
    });
    expect(res.summary).toEqual({
      totalLabour: 3,
      activeLabour: 2,
      endedLabour: 1,
      presentToday: 1,
      absentToday: 1,
    });
  });
});
