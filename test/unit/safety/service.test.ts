import { describe, it, expect } from 'vitest';
import { SafetyService } from '../../../src/modules/safety/service.js';
import {
  SafetyConflictError,
  SafetyEntityNotFoundError,
  SafetyTransitionError,
  SafetyValidationError,
} from '../../../src/modules/safety/errors.js';
import { ForbiddenError } from '../../../src/common/errors/app-error.js';
import type {
  SafetyHazard,
  SafetyInspectionWithItems,
  SafetyListFilter,
  SafetyRepos,
  SafetyUnitOfWork,
} from '../../../src/modules/safety/types.js';

const COMPANY_ID = '11111111-1111-4111-8111-111111111111';
const PROJECT_ID = '22222222-2222-4222-8222-222222222222';
const SITE_A = '33333333-3333-4333-8333-333333333333';
const SITE_B = '44444444-4444-4444-8444-444444444444';
const ACTOR_ID = '55555555-5555-4555-8555-555555555555';
const EMP_ID = '66666666-6666-4666-8666-666666666666';

/** Mirrors updateMany semantics — {increment:n} mutates the current value. */
function applyData(row: SafetyHazard, data: Record<string, unknown>): Partial<SafetyHazard> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (v !== null && typeof v === 'object' && 'increment' in (v as Record<string, unknown>)) {
      out[k] = (row[k as keyof SafetyHazard] as number) + (v as { increment: number }).increment;
    } else {
      out[k] = v;
    }
  }
  return out;
}

function makeStubUow(overrides: Partial<SafetyRepos> = {}): SafetyUnitOfWork {
  const hazardRow: SafetyHazard = {
    id: '77777777-7777-4777-8777-777777777777',
    companyId: COMPANY_ID,
    projectId: PROJECT_ID,
    siteId: SITE_A,
    code: null,
    title: 'Uncovered pit',
    description: 'Missing barricade near gate 2',
    location: 'Gate 2',
    category: 'EXCAVATION',
    severity: 'HIGH',
    status: 'OPEN',
    reportedByPrincipalId: ACTOR_ID,
    reportedByEmployeeId: EMP_ID,
    reviewedByPrincipalId: null,
    reviewedAt: null,
    reviewNotes: null,
    closedByPrincipalId: null,
    closedAt: null,
    closureNotes: null,
    documentIds: [],
    idempotencyKey: 'idem-1',
    version: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    audienceMode: 'SITE',
    audienceDepartmentId: null,
    reportingDepartmentId: null,
    floor: null,
    zone: null,
    gpsLat: null,
    gpsLng: null,
    observedAt: null,
    observedTimezone: null,
    immediateAction: null,
    linkedEmployeeId: null,
    linkedLabourId: null,
    linkedContractorId: null,
    linkedEquipment: null,
    workActivity: null,
    incidentId: null,
    assignedToEmployeeId: null,
    assignedByPrincipalId: null,
    assignedAt: null,
    resolutionNotes: null,
    resolutionDocumentIds: [],
    resolutionSubmittedByPrincipalId: null,
    resolutionSubmittedAt: null,
    returnReason: null,
    returnCount: 0,
    reopenReason: null,
  };

  const inspectionRow: SafetyInspectionWithItems = {
    id: '88888888-8888-4888-8888-888888888888',
    companyId: COMPANY_ID,
    projectId: PROJECT_ID,
    siteId: SITE_A,
    title: 'Daily PPE Check',
    inspectionType: 'PPE',
    scheduledDate: '2026-12-02',
    conductedAt: null,
    status: 'DRAFT',
    overallScore: null,
    summary: null,
    createdByPrincipalId: ACTOR_ID,
    conductedByPrincipalId: null,
    reviewedByPrincipalId: null,
    reviewedAt: null,
    reviewNotes: null,
    closedByPrincipalId: null,
    closedAt: null,
    documentIds: [],
    idempotencyKey: 'idem-insp-1',
    version: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    items: [
      {
        id: '99999999-9999-4999-8999-999999999991',
        companyId: COMPANY_ID,
        inspectionId: '88888888-8888-4888-8888-888888888888',
        lineNo: 1,
        title: 'Helmets worn',
        category: 'PPE',
        result: 'NA',
        remarks: null,
        documentId: null,
      },
      {
        id: '99999999-9999-4999-8999-999999999992',
        companyId: COMPANY_ID,
        inspectionId: '88888888-8888-4888-8888-888888888888',
        lineNo: 2,
        title: 'Harnesses clipped',
        category: 'HEIGHT',
        result: 'NA',
        remarks: null,
        documentId: null,
      },
    ],
  };

  const repos: SafetyRepos = {
    sites: {
      findById: async (_c, siteId) =>
        siteId === SITE_A || siteId === SITE_B ? { id: siteId, projectId: PROJECT_ID } : null,
      findTimezone: async () => 'Asia/Kolkata',
    },
    employees: {
      findByPrincipal: async () => ({ id: EMP_ID }),
      existsActive: async () => true,
      listActiveScopeIds: async () => ({ projectIds: [], siteIds: [SITE_A] }),
      filterSiteBoundIds: async (_c, _s, ids) => new Set(ids),
      listBoundPrincipalIds: async () => [],
      listMemberPrincipalIds: async () => [],
      principalIdsFor: async (_c, ids) => new Map(ids.map((id) => [id, `p-${id}`])),
    },
    access: {
      hasRoleAssignment: async () => false,
      listAssignedProjectIds: async () => [],
      listScopePrincipalIds: async () => [],
    },
    hazards: {
      create: async (data) => ({ ...hazardRow, ...data }) as SafetyHazard,
      findById: async () => hazardRow,
      list: async () => ({ items: [hazardRow], nextCursor: null }),
      updateIfVersion: async (_c, _id, expectedVersion, data) =>
        expectedVersion === hazardRow.version
          ? { ...hazardRow, ...data, version: expectedVersion + 1 }
          : null,
      transitionIfVersion: async (_c, _id, expectedVersion, from, data, extraWhere) =>
        expectedVersion === hazardRow.version &&
        from.includes(hazardRow.status) &&
        (extraWhere?.assignedToEmployeeId !== null || hazardRow.assignedToEmployeeId === null)
          ? { ...hazardRow, ...applyData(hazardRow, data), version: expectedVersion + 1 }
          : null,
    },
    incidents: {
      create: async () => {
        throw new Error('not used');
      },
      findById: async () => null,
      list: async () => ({ items: [], nextCursor: null }),
      updateIfVersion: async () => null,
    },
    inspections: {
      create: async () => inspectionRow,
      findById: async () => inspectionRow,
      list: async () => ({ items: [inspectionRow], nextCursor: null }),
      replaceItemsAndUpdate: async (_c, _id, expectedVersion, _items, data) =>
        expectedVersion === inspectionRow.version
          ? {
              ...inspectionRow,
              ...data,
              version: expectedVersion + 1,
            }
          : null,
      updateIfVersion: async () => null,
    },
    capas: {
      create: async () => {
        throw new Error('not used');
      },
      findById: async () => null,
      list: async () => ({ items: [], nextCursor: null }),
      updateIfVersion: async () => null,
    },
    hazardTargets: {
      replaceForHazard: async () => undefined,
      employeeIdsFor: async () => [],
      employeeIsTarget: async () => new Set<string>(),
    },
    hazardEvents: {
      create: async (d) => ({
        id: 'evt-1',
        createdAt: new Date(),
        ...d,
      }),
      list: async () => [],
      listAll: async () => ({ items: [], nextCursor: null }),
    },
    departments: {
      findById: async () => null,
      listMemberDepartmentIds: async () => [],
    },
    documents: {
      filterUsable: async (_c, _s, _p, ids) => new Set(ids),
    },
    contractors: {
      filterActive: async (_c, ids) => new Set(ids),
    },
    labour: {
      filterEngagedAt: async (_c, _s, ids) => new Set(ids),
    },
    audit: { record: async () => undefined },
    outbox: { record: async () => undefined },
    ...overrides,
  };

  return {
    run: (fn) => fn(repos),
  };
}

const actor = { actorId: ACTOR_ID, actorType: 'USER' as const };

describe('SafetyService (Phase 2A)', () => {
  it('denies reporting a hazard when SAFETY_HAZARD_REPORT is not assigned', async () => {
    const svc = new SafetyService(makeStubUow(), async () => ['SAFETY_DASHBOARD_VIEW']);
    await expect(
      svc.reportHazard(actor, COMPANY_ID, {
        siteId: SITE_A,
        title: 'Exposed wire',
        description: 'Live cable near puddle',
        idempotencyKey: 'k1',
      }),
    ).rejects.toThrow(ForbiddenError);
  });

  it('denies reporting a hazard on a site outside the employee boundary', async () => {
    const svc = new SafetyService(makeStubUow(), async () => ['SAFETY_HAZARD_REPORT']);
    await expect(
      svc.reportHazard(actor, COMPANY_ID, {
        siteId: SITE_B,
        title: 'Exposed wire',
        description: 'Live cable near puddle',
        idempotencyKey: 'k2',
      }),
    ).rejects.toThrow(ForbiddenError);
  });

  it('reports and reviews a hazard within site boundary', async () => {
    const svc = new SafetyService(makeStubUow(), async () => [
      'SAFETY_HAZARD_REPORT',
      'SAFETY_HAZARD_REVIEW',
    ]);
    const created = await svc.reportHazard(actor, COMPANY_ID, {
      siteId: SITE_A,
      title: 'Uncovered pit',
      description: 'Missing barricade near gate 2',
      severity: 'HIGH',
      idempotencyKey: 'idem-1',
    });
    expect(created.status).toBe('OPEN');
    expect(created.siteId).toBe(SITE_A);

    const reviewed = await svc.reviewHazard(actor, COMPANY_ID, created.id, {
      status: 'MITIGATED',
      notes: 'Barricade installed',
      expectedVersion: 0,
    });
    expect(reviewed.status).toBe('MITIGATED');
    expect(reviewed.version).toBe(1);
  });

  it('rejects stale expectedVersion with SafetyConflictError', async () => {
    const svc = new SafetyService(makeStubUow(), async () => ['SAFETY_HAZARD_REVIEW']);
    await expect(
      svc.reviewHazard(actor, COMPANY_ID, '77777777-7777-4777-8777-777777777777', {
        status: 'UNDER_REVIEW',
        expectedVersion: 99,
      }),
    ).rejects.toThrow(SafetyConflictError);
  });

  it('rejects closing an inspection that has not been reviewed', async () => {
    const svc = new SafetyService(makeStubUow(), async () => ['SAFETY_INSPECTION_CLOSE']);
    await expect(
      svc.closeInspection(actor, COMPANY_ID, '88888888-8888-4888-8888-888888888888', {
        expectedVersion: 0,
      }),
    ).rejects.toThrow(SafetyTransitionError);
  });

  it('computes overallScore when conducting an inspection', async () => {
    const svc = new SafetyService(makeStubUow(), async () => ['SAFETY_INSPECTION_CONDUCT']);
    const updated = await svc.conductInspection(
      actor,
      COMPANY_ID,
      '88888888-8888-4888-8888-888888888888',
      {
        items: [
          { lineNo: 1, result: 'PASS' },
          { lineNo: 2, result: 'FAIL', remarks: '2 workers missing harness' },
        ],
        expectedVersion: 0,
      },
    );
    expect(updated.status).toBe('IN_PROGRESS');
    expect(updated.overallScore).toBe(50);
  });
});

const REPORT_OPS = ['SAFETY_HAZARD_REPORT'];
const VIEW_OPS = ['SAFETY_HAZARD_VIEW', 'SAFETY_HAZARD_REPORT'];

const BASE_REPORT = {
  siteId: SITE_A,
  title: 'Unguarded slab edge',
  description: 'Mid-rail missing near east hoist on L3',
  idempotencyKey: 'k-new',
};

function hazardWith(over: Partial<SafetyHazard>): Pick<SafetyRepos, 'hazards'> {
  return {
    hazards: {
      create: async (d) => ({ ...baseHazard(over), ...d }) as SafetyHazard,
      findById: async () => baseHazard(over),
      list: async () => ({ items: [baseHazard(over)], nextCursor: null }),
      updateIfVersion: async (_c, _id, expectedVersion, data) =>
        expectedVersion === over.version || over.version === undefined
          ? { ...baseHazard(over), ...data, version: expectedVersion + 1 }
          : null,
      transitionIfVersion: async (_c, _id, expectedVersion, from, data, extraWhere) => {
        const row = baseHazard(over);
        const versionOk = expectedVersion === over.version || over.version === undefined;
        const assigneeOk =
          extraWhere?.assignedToEmployeeId !== null || row.assignedToEmployeeId === null;
        return versionOk && from.includes(row.status) && assigneeOk
          ? { ...row, ...applyData(row, data), version: expectedVersion + 1 }
          : null;
      },
    },
  };
}

function baseHazard(over: Partial<SafetyHazard>): SafetyHazard {
  return {
    id: '77777777-7777-4777-8777-777777777777',
    companyId: COMPANY_ID,
    projectId: PROJECT_ID,
    siteId: SITE_A,
    code: null,
    title: 'H',
    description: 'D',
    location: null,
    category: null,
    severity: 'MEDIUM',
    status: 'OPEN',
    reportedByPrincipalId: '99999999-9999-4999-8999-999999999999',
    reportedByEmployeeId: null,
    reviewedByPrincipalId: null,
    reviewedAt: null,
    reviewNotes: null,
    closedByPrincipalId: null,
    closedAt: null,
    closureNotes: null,
    documentIds: [],
    idempotencyKey: 'i',
    version: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    audienceMode: 'SITE',
    audienceDepartmentId: null,
    reportingDepartmentId: null,
    floor: null,
    zone: null,
    gpsLat: null,
    gpsLng: null,
    observedAt: null,
    observedTimezone: null,
    immediateAction: null,
    linkedEmployeeId: null,
    linkedLabourId: null,
    linkedContractorId: null,
    linkedEquipment: null,
    workActivity: null,
    incidentId: null,
    assignedToEmployeeId: null,
    assignedByPrincipalId: null,
    assignedAt: null,
    resolutionNotes: null,
    resolutionDocumentIds: [],
    resolutionSubmittedByPrincipalId: null,
    resolutionSubmittedAt: null,
    returnReason: null,
    returnCount: 0,
    reopenReason: null,
    ...over,
  };
}

describe('hazard audience + Slice 1 fields', () => {
  it('DEPARTMENT mode requires a valid site-bound audience department', async () => {
    const svc = new SafetyService(makeStubUow(), async () => REPORT_OPS);
    await expect(
      svc.reportHazard(actor, COMPANY_ID, {
        ...BASE_REPORT,
        audience: { mode: 'DEPARTMENT' },
      }),
    ).rejects.toThrow(SafetyValidationError);
    await expect(
      svc.reportHazard(actor, COMPANY_ID, {
        ...BASE_REPORT,
        audience: { mode: 'DEPARTMENT', departmentId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      }),
    ).rejects.toThrow(SafetyValidationError); // dept not found
  });

  it('DEPARTMENT mode stores the audience target department', async () => {
    const deptId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const svc = new SafetyService(
      makeStubUow({
        departments: {
          findById: async (_c, id) =>
            id === deptId ? { id, status: 'ACTIVE', siteId: SITE_A, projectId: PROJECT_ID } : null,
          listMemberDepartmentIds: async () => [],
        },
      }),
      async () => REPORT_OPS,
    );
    const h = await svc.reportHazard(actor, COMPANY_ID, {
      ...BASE_REPORT,
      audience: { mode: 'DEPARTMENT', departmentId: deptId },
    });
    expect(h.audienceMode).toBe('DEPARTMENT');
    expect(h.audienceDepartmentId).toBe(deptId);
  });

  it('EMPLOYEES mode validates count, binding, and writes targets', async () => {
    const svc = new SafetyService(makeStubUow(), async () => REPORT_OPS);
    await expect(
      svc.reportHazard(actor, COMPANY_ID, { ...BASE_REPORT, audience: { mode: 'EMPLOYEES' } }),
    ).rejects.toThrow(SafetyValidationError);
    const unbound = new SafetyService(
      makeStubUow({
        employees: {
          findByPrincipal: async () => ({ id: EMP_ID }),
          existsActive: async () => true,
          listActiveScopeIds: async () => ({ projectIds: [], siteIds: [SITE_A] }),
          filterSiteBoundIds: async () => new Set<string>(),
          listBoundPrincipalIds: async () => [],
          listMemberPrincipalIds: async () => [],
          principalIdsFor: async () => new Map(),
        },
      }),
      async () => REPORT_OPS,
    );
    await expect(
      unbound.reportHazard(actor, COMPANY_ID, {
        ...BASE_REPORT,
        audience: { mode: 'EMPLOYEES', employeeIds: [EMP_ID] },
      }),
    ).rejects.toThrow(SafetyValidationError);

    let written: string[] = [];
    const ok = new SafetyService(
      makeStubUow({
        hazardTargets: {
          replaceForHazard: async (_c, _h, ids) => {
            written = ids;
          },
          employeeIdsFor: async () => [],
          employeeIsTarget: async () => new Set<string>(),
        },
      }),
      async () => REPORT_OPS,
    );
    await ok.reportHazard(actor, COMPANY_ID, {
      ...BASE_REPORT,
      audience: { mode: 'EMPLOYEES', employeeIds: [EMP_ID, EMP_ID] }, // deduped
    });
    expect(written).toEqual([EMP_ID]);
  });

  it('rejects unpaired/out-of-range GPS, unusable documents, unbound labour', async () => {
    const svc = new SafetyService(makeStubUow(), async () => REPORT_OPS);
    await expect(
      svc.reportHazard(actor, COMPANY_ID, { ...BASE_REPORT, gpsLat: 28.6 }),
    ).rejects.toThrow(SafetyValidationError);
    await expect(
      svc.reportHazard(actor, COMPANY_ID, { ...BASE_REPORT, gpsLat: 91, gpsLng: 0 }),
    ).rejects.toThrow(SafetyValidationError);

    const badDocs = new SafetyService(
      makeStubUow({ documents: { filterUsable: async () => new Set<string>() } }),
      async () => REPORT_OPS,
    );
    await expect(
      badDocs.reportHazard(actor, COMPANY_ID, {
        ...BASE_REPORT,
        documentIds: ['dddddddd-dddd-4ddd-8ddd-dddddddddddd'],
      }),
    ).rejects.toThrow(SafetyValidationError);

    const noLabour = new SafetyService(
      makeStubUow({ labour: { filterEngagedAt: async () => new Set<string>() } }),
      async () => REPORT_OPS,
    );
    await expect(
      noLabour.reportHazard(actor, COMPANY_ID, { ...BASE_REPORT, linkedLabourId: EMP_ID }),
    ).rejects.toThrow(SafetyValidationError);
  });

  it('records a REPORTED timeline event in the same unit of work', async () => {
    const events: { type: string }[] = [];
    const svc = new SafetyService(
      makeStubUow({
        hazardEvents: {
          create: async (d) => {
            events.push(d);
            return { id: 'e1', createdAt: new Date(), ...d };
          },
          list: async () => [],
        },
      }),
      async () => REPORT_OPS,
    );
    await svc.reportHazard(actor, COMPANY_ID, BASE_REPORT);
    expect(events[0]?.type).toBe('REPORTED');
  });
});

describe('hazard visibility matrix', () => {
  it('privilege: Safety VIEW reads restricted audience; plain reporter cannot', async () => {
    const empH = baseHazard({ audienceMode: 'EMPLOYEES' });
    const priv = new SafetyService(makeStubUow(hazardWith(empH)), async () => VIEW_OPS);
    await expect(priv.getHazard(actor, COMPANY_ID, empH.id)).resolves.toMatchObject({
      id: empH.id,
    });
    const plain = new SafetyService(makeStubUow(hazardWith(empH)), async () => REPORT_OPS);
    await expect(plain.getHazard(actor, COMPANY_ID, empH.id)).rejects.toThrow(
      SafetyEntityNotFoundError,
    );
  });

  it('DEPARTMENT audience: current member sees, non-member does not', async () => {
    const deptId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const deptH = baseHazard({ audienceMode: 'DEPARTMENT', audienceDepartmentId: deptId });
    const member = new SafetyService(
      makeStubUow({
        ...hazardWith(deptH),
        departments: {
          findById: async () => null,
          listMemberDepartmentIds: async () => [deptId],
        },
      }),
      async () => REPORT_OPS,
    );
    await expect(member.getHazard(actor, COMPANY_ID, deptH.id)).resolves.toBeTruthy();
    const outsider = new SafetyService(makeStubUow(hazardWith(deptH)), async () => REPORT_OPS);
    await expect(outsider.getHazard(actor, COMPANY_ID, deptH.id)).rejects.toThrow(
      SafetyEntityNotFoundError,
    );
  });

  it('EMPLOYEES audience: explicit target sees', async () => {
    const targetH = baseHazard({ audienceMode: 'EMPLOYEES' });
    const target = new SafetyService(
      makeStubUow({
        ...hazardWith(targetH),
        hazardTargets: {
          replaceForHazard: async () => undefined,
          employeeIdsFor: async () => [EMP_ID],
          employeeIsTarget: async () => new Set([targetH.id]),
        },
      }),
      async () => REPORT_OPS,
    );
    await expect(target.getHazard(actor, COMPANY_ID, targetH.id)).resolves.toBeTruthy();
  });

  it('out-of-boundary hazard is a uniform 404 even for privileged readers', async () => {
    const far = baseHazard({ siteId: SITE_B });
    const svc = new SafetyService(makeStubUow(hazardWith(far)), async () => VIEW_OPS);
    await expect(svc.getHazard(actor, COMPANY_ID, far.id)).rejects.toThrow(
      SafetyEntityNotFoundError,
    );
    await expect(svc.listHazardEvents(actor, COMPANY_ID, far.id)).rejects.toThrow(
      SafetyEntityNotFoundError,
    );
  });

  it('listHazards passes audience composition for non-privileged readers', async () => {
    let captured: SafetyListFilter | undefined;
    const deptH = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const svc = new SafetyService(
      makeStubUow({
        hazards: {
          create: async (d) => ({ ...baseHazard({}), ...d }) as SafetyHazard,
          findById: async () => null,
          list: async (_c, f) => {
            captured = f;
            return { items: [], nextCursor: null };
          },
          updateIfVersion: async () => null,
          transitionIfVersion: async () => null,
        },
        departments: {
          findById: async () => null,
          listMemberDepartmentIds: async () => [deptH],
        },
      }),
      async () => REPORT_OPS,
    );
    await svc.listHazards(actor, COMPANY_ID, { limit: 50 });
    expect(captured?.privilegedReader).toBe(false);
    expect(captured?.visibleAudienceDeptIds).toEqual([deptH]);
    expect(captured?.visibleForEmployeeId).toBe(EMP_ID);
  });
});

describe('patchHazard + evidence access', () => {
  it('reporter edits own OPEN hazard; non-reporter without review is denied', async () => {
    const own = baseHazard({ reportedByPrincipalId: ACTOR_ID });
    const svc = new SafetyService(makeStubUow(hazardWith(own)), async () => REPORT_OPS);
    await svc.patchHazard(actor, COMPANY_ID, own.id, {
      title: 'Renamed',
      expectedVersion: 0,
    });
    const other = new SafetyService(
      makeStubUow(hazardWith(baseHazard({}))),
      async () => REPORT_OPS,
    );
    await expect(
      other.patchHazard(actor, COMPANY_ID, '77777777-7777-4777-8777-777777777777', {
        title: 'x',
        expectedVersion: 0,
      }),
    ).rejects.toThrow(ForbiddenError);
  });

  it('rejects edits once reviewed', async () => {
    const reviewed = baseHazard({ status: 'UNDER_REVIEW' });
    const svc = new SafetyService(makeStubUow(hazardWith(reviewed)), async () => [
      'SAFETY_HAZARD_REVIEW',
    ]);
    await expect(
      svc.patchHazard(actor, COMPANY_ID, reviewed.id, { title: 'x', expectedVersion: 0 }),
    ).rejects.toThrow(SafetyTransitionError);
  });

  it('document download requires membership in hazard documentIds', async () => {
    const svc = new SafetyService(makeStubUow(hazardWith(baseHazard({}))), async () => VIEW_OPS, {
      getRawStream: async () => {
        throw new Error('should not stream');
      },
    } as never);
    await expect(
      svc.getHazardDocument(
        actor,
        COMPANY_ID,
        '77777777-7777-4777-8777-777777777777',
        'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      ),
    ).rejects.toThrow(SafetyEntityNotFoundError);
  });
});

const RESPOND_OPS = ['SAFETY_HAZARD_RESPOND'];
const HAZARD_ID = '77777777-7777-4777-8777-777777777777';

describe('hazard lifecycle — claim (Slice 2)', () => {
  it('claims an OPEN hazard atomically (status + assignee + ACCEPTED event)', async () => {
    const svc = new SafetyService(makeStubUow(hazardWith({})), async () => RESPOND_OPS);
    const claimed = await svc.acceptHazard(actor, COMPANY_ID, HAZARD_ID, { expectedVersion: 0 });
    expect(claimed.status).toBe('ACCEPTED');
    expect(claimed.assignedToEmployeeId).toBe(EMP_ID);
    expect(claimed.assignedByPrincipalId).toBe(ACTOR_ID);
  });

  it('a second claim on an already-claimed hazard conflicts', async () => {
    const svc = new SafetyService(
      makeStubUow(hazardWith({ status: 'ACCEPTED', assignedToEmployeeId: EMP_ID })),
      async () => RESPOND_OPS,
    );
    await expect(
      svc.acceptHazard(actor, COMPANY_ID, HAZARD_ID, { expectedVersion: 0 }),
    ).rejects.toThrow(SafetyTransitionError);
  });

  it('claim requires the RESPOND operation', async () => {
    const svc = new SafetyService(makeStubUow(hazardWith({})), async () => REPORT_OPS);
    await expect(
      svc.acceptHazard(actor, COMPANY_ID, HAZARD_ID, { expectedVersion: 0 }),
    ).rejects.toThrow(ForbiddenError);
  });

  it('a stale version rejects the claim', async () => {
    const svc = new SafetyService(makeStubUow(hazardWith({ version: 0 })), async () => RESPOND_OPS);
    await expect(
      svc.acceptHazard(actor, COMPANY_ID, HAZARD_ID, { expectedVersion: 9 }),
    ).rejects.toThrow(SafetyConflictError);
  });

  it('EMPLOYEES-mode hazard can only be claimed by a pinned target', async () => {
    const emp = { audienceMode: 'EMPLOYEES' } as Partial<SafetyHazard>;
    const targetStub = {
      hazardTargets: {
        replaceForHazard: async () => undefined,
        employeeIdsFor: async () => [],
        employeeIsTarget: async (_c: string, _e: string, ids: string[]) => new Set(ids),
      },
    };
    const pinned = new SafetyService(
      makeStubUow({ ...hazardWith(emp), ...targetStub }),
      async () => RESPOND_OPS,
    );
    const claimed = await pinned.acceptHazard(actor, COMPANY_ID, HAZARD_ID, {
      expectedVersion: 0,
    });
    expect(claimed.status).toBe('ACCEPTED');

    const outsider = new SafetyService(makeStubUow(hazardWith(emp)), async () => RESPOND_OPS);
    await expect(
      outsider.acceptHazard(actor, COMPANY_ID, HAZARD_ID, { expectedVersion: 0 }),
    ).rejects.toThrow(SafetyEntityNotFoundError);
  });

  it('project-scope visibility alone does not qualify a responder', async () => {
    const svc = new SafetyService(
      makeStubUow({
        ...hazardWith({}),
        employees: {
          findByPrincipal: async () => ({ id: EMP_ID }),
          existsActive: async () => true,
          listActiveScopeIds: async () => ({ projectIds: [PROJECT_ID], siteIds: [] }),
          filterSiteBoundIds: async (_c, _s, ids) => new Set(ids),
          listBoundPrincipalIds: async () => [],
          listMemberPrincipalIds: async () => [],
          principalIdsFor: async () => new Map(),
        },
      }),
      async () => RESPOND_OPS,
    );
    await expect(
      svc.acceptHazard(actor, COMPANY_ID, HAZARD_ID, { expectedVersion: 0 }),
    ).rejects.toThrow(ForbiddenError);
  });
});

describe('hazard lifecycle — assign (Slice 2)', () => {
  const EMP_B = 'abababab-abab-4bab-8bab-abababababab';

  it('a Safety reviewer assigns a site-bound responder', async () => {
    const svc = new SafetyService(makeStubUow(hazardWith({})), async (_c, eid) =>
      eid === EMP_B ? ['SAFETY_HAZARD_RESPOND'] : ['SAFETY_HAZARD_REVIEW'],
    );
    const updated = await svc.assignHazard(actor, COMPANY_ID, HAZARD_ID, {
      employeeId: EMP_B,
      expectedVersion: 0,
    });
    expect(updated.status).toBe('ACCEPTED');
    expect(updated.assignedToEmployeeId).toBe(EMP_B);
    expect(updated.assignedByPrincipalId).toBe(ACTOR_ID);
  });

  it('PI/PD leadership can assign without a REVIEW op', async () => {
    const svc = new SafetyService(
      makeStubUow({
        ...hazardWith({}),
        access: {
          hasRoleAssignment: async (_c, _p, keys) => keys.includes('PROJECT_INCHARGE'),
          listAssignedProjectIds: async () => [PROJECT_ID],
          listScopePrincipalIds: async (_c, keys) =>
            keys.includes('PROJECT_INCHARGE') || keys.includes('PROJECT_DIRECTOR')
              ? ['principal-pi-1']
              : [],
        },
      }),
      async () => ['SAFETY_HAZARD_RESPOND'],
    );
    const updated = await svc.assignHazard(actor, COMPANY_ID, HAZARD_ID, {
      employeeId: EMP_B,
      expectedVersion: 0,
    });
    expect(updated.assignedToEmployeeId).toBe(EMP_B);
  });

  it('a plain reporter cannot assign', async () => {
    const svc = new SafetyService(makeStubUow(hazardWith({})), async () => REPORT_OPS);
    await expect(
      svc.assignHazard(actor, COMPANY_ID, HAZARD_ID, {
        employeeId: EMP_B,
        expectedVersion: 0,
      }),
    ).rejects.toThrow(ForbiddenError);
  });

  it('assignee must be site-bound and hold RESPOND', async () => {
    const svc = new SafetyService(
      makeStubUow({
        ...hazardWith({}),
        employees: {
          findByPrincipal: async () => ({ id: EMP_ID }),
          existsActive: async () => true,
          listActiveScopeIds: async () => ({ projectIds: [], siteIds: [SITE_A] }),
          filterSiteBoundIds: async () => new Set<string>(),
          listBoundPrincipalIds: async () => [],
          listMemberPrincipalIds: async () => [],
          principalIdsFor: async () => new Map(),
        },
      }),
      async () => ['SAFETY_HAZARD_REVIEW'],
    );
    await expect(
      svc.assignHazard(actor, COMPANY_ID, HAZARD_ID, {
        employeeId: EMP_B,
        expectedVersion: 0,
      }),
    ).rejects.toThrow(SafetyValidationError);
  });
});

describe('hazard lifecycle — progress / resolution / verify (Slice 2)', () => {
  it('the assignee progresses ACCEPTED → IN_PROGRESS', async () => {
    const svc = new SafetyService(
      makeStubUow(hazardWith({ status: 'ACCEPTED', assignedToEmployeeId: EMP_ID })),
      async () => RESPOND_OPS,
    );
    const updated = await svc.progressHazard(actor, COMPANY_ID, HAZARD_ID, {
      note: 'posts installed',
      expectedVersion: 0,
    });
    expect(updated.status).toBe('IN_PROGRESS');
  });

  it('a non-assignee cannot record progress', async () => {
    const svc = new SafetyService(
      makeStubUow(
        hazardWith({
          status: 'ACCEPTED',
          assignedToEmployeeId: 'abababab-abab-4bab-8bab-abababababab',
        }),
      ),
      async () => RESPOND_OPS,
    );
    await expect(
      svc.progressHazard(actor, COMPANY_ID, HAZARD_ID, { expectedVersion: 0 }),
    ).rejects.toThrow(ForbiddenError);
  });

  it('assignee submits a resolution with evidence → RESOLUTION_SUBMITTED', async () => {
    const svc = new SafetyService(
      makeStubUow(hazardWith({ status: 'IN_PROGRESS', assignedToEmployeeId: EMP_ID })),
      async () => RESPOND_OPS,
    );
    const updated = await svc.submitResolution(actor, COMPANY_ID, HAZARD_ID, {
      notes: 'Guardrail reinstalled',
      documentIds: ['dddddddd-dddd-4ddd-8ddd-dddddddddddd'],
      expectedVersion: 0,
    });
    expect(updated.status).toBe('RESOLUTION_SUBMITTED');
    expect(updated.resolutionSubmittedByPrincipalId).toBe(ACTOR_ID);
    expect(updated.resolutionDocumentIds).toHaveLength(1);
  });

  it('resolution requires notes and usable documents', async () => {
    const inProgress = hazardWith({ status: 'IN_PROGRESS', assignedToEmployeeId: EMP_ID });
    const svc = new SafetyService(makeStubUow(inProgress), async () => RESPOND_OPS);
    await expect(
      svc.submitResolution(actor, COMPANY_ID, HAZARD_ID, { notes: '   ', expectedVersion: 0 }),
    ).rejects.toThrow(SafetyValidationError);

    const docFail = new SafetyService(
      makeStubUow({
        ...inProgress,
        documents: { filterUsable: async () => new Set<string>() },
      }),
      async () => RESPOND_OPS,
    );
    await expect(
      docFail.submitResolution(actor, COMPANY_ID, HAZARD_ID, {
        notes: 'done',
        documentIds: ['dddddddd-dddd-4ddd-8ddd-dddddddddddd'],
        expectedVersion: 0,
      }),
    ).rejects.toThrow(SafetyValidationError);
  });
  it('verify RETURN keeps the assignee, requires a reason, bumps returnCount', async () => {
    const submitted = hazardWith({
      status: 'RESOLUTION_SUBMITTED',
      assignedToEmployeeId: 'abababab-abab-4bab-8bab-abababababab',
      resolutionSubmittedByPrincipalId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    });
    const svc = new SafetyService(makeStubUow(submitted), async () => ['SAFETY_HAZARD_REVIEW']);
    const returned = await svc.verifyHazardResolution(actor, COMPANY_ID, HAZARD_ID, {
      decision: 'RETURN',
      reason: 'gap remains',
      expectedVersion: 0,
    });
    expect(returned.status).toBe('RETURNED');
    expect(returned.assignedToEmployeeId).toBe('abababab-abab-4bab-8bab-abababababab');
    expect(returned.returnCount).toBe(1);
    expect(returned.returnReason).toBe('gap remains');

    await expect(
      svc.verifyHazardResolution(actor, COMPANY_ID, HAZARD_ID, {
        decision: 'RETURN',
        expectedVersion: 0,
      }),
    ).rejects.toThrow(SafetyValidationError);
  });

  it('verify CLOSE requires the CLOSE operation beyond REVIEW', async () => {
    const submitted = hazardWith({
      status: 'RESOLUTION_SUBMITTED',
      assignedToEmployeeId: 'abababab-abab-4bab-8bab-abababababab',
      resolutionSubmittedByPrincipalId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    });
    const reviewerOnly = new SafetyService(makeStubUow(submitted), async () => [
      'SAFETY_HAZARD_REVIEW',
    ]);
    await expect(
      reviewerOnly.verifyHazardResolution(actor, COMPANY_ID, HAZARD_ID, {
        decision: 'CLOSE',
        expectedVersion: 0,
      }),
    ).rejects.toThrow(ForbiddenError);

    const closer = new SafetyService(makeStubUow(submitted), async () => [
      'SAFETY_HAZARD_REVIEW',
      'SAFETY_HAZARD_CLOSE',
    ]);
    const closed = await closer.verifyHazardResolution(actor, COMPANY_ID, HAZARD_ID, {
      decision: 'CLOSE',
      notes: 'verified',
      expectedVersion: 0,
    });
    expect(closed.status).toBe('CLOSED');
  });

  it('separation of duties: the submitter cannot verify; the owner can', async () => {
    const submitted = hazardWith({
      status: 'RESOLUTION_SUBMITTED',
      assignedToEmployeeId: EMP_ID,
      resolutionSubmittedByPrincipalId: ACTOR_ID,
    });
    const selfReviewer = new SafetyService(makeStubUow(submitted), async () => [
      'SAFETY_HAZARD_REVIEW',
      'SAFETY_HAZARD_CLOSE',
    ]);
    await expect(
      selfReviewer.verifyHazardResolution(actor, COMPANY_ID, HAZARD_ID, {
        decision: 'CLOSE',
        expectedVersion: 0,
      }),
    ).rejects.toThrow(ForbiddenError);

    const owner = new SafetyService(
      makeStubUow({
        ...submitted,
        access: {
          hasRoleAssignment: async (_c, _p, keys) => keys.includes('COMPANY_OWNER'),
          listAssignedProjectIds: async () => [],
          listScopePrincipalIds: async () => [],
        },
      }),
      async () => [],
    );
    const closed = await owner.verifyHazardResolution(actor, COMPANY_ID, HAZARD_ID, {
      decision: 'CLOSE',
      expectedVersion: 0,
    });
    expect(closed.status).toBe('CLOSED');
  });

  it('RETURNED resumes via progress back to IN_PROGRESS before resubmit', async () => {
    const returned = hazardWith({
      status: 'RETURNED',
      assignedToEmployeeId: EMP_ID,
      returnReason: 'fix it',
    });
    const svc = new SafetyService(makeStubUow(returned), async () => RESPOND_OPS);
    const back = await svc.progressHazard(actor, COMPANY_ID, HAZARD_ID, {
      note: 'reworking',
      expectedVersion: 0,
    });
    expect(back.status).toBe('IN_PROGRESS');
  });
});

describe('hazard lifecycle — reopen + legacy guards (Slice 2)', () => {
  it('reopen returns CLOSED → OPEN, clears the assignee, keeps history', async () => {
    const closed = hazardWith({
      status: 'CLOSED',
      assignedToEmployeeId: EMP_ID,
      resolutionNotes: 'done',
      closedByPrincipalId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    });
    const svc = new SafetyService(makeStubUow(closed), async () => ['SAFETY_HAZARD_REOPEN']);
    const reopened = await svc.reopenHazard(actor, COMPANY_ID, HAZARD_ID, {
      reason: 'defect re-observed',
      expectedVersion: 0,
    });
    expect(reopened.status).toBe('OPEN');
    expect(reopened.assignedToEmployeeId).toBeNull();
    expect(reopened.assignedByPrincipalId).toBeNull();
    expect(reopened.reopenReason).toBe('defect re-observed');
    expect(reopened.resolutionNotes).toBe('done');
  });

  it('reopen requires the REOPEN operation and a reason', async () => {
    const closed = hazardWith({ status: 'CLOSED' });
    const svc = new SafetyService(makeStubUow(closed), async () => ['SAFETY_HAZARD_REVIEW']);
    await expect(
      svc.reopenHazard(actor, COMPANY_ID, HAZARD_ID, { reason: 'r', expectedVersion: 0 }),
    ).rejects.toThrow(ForbiddenError);

    const opener = new SafetyService(makeStubUow(closed), async () => ['SAFETY_HAZARD_REOPEN']);
    await expect(
      opener.reopenHazard(actor, COMPANY_ID, HAZARD_ID, { reason: '  ', expectedVersion: 0 }),
    ).rejects.toThrow(SafetyValidationError);
  });

  it('legacy /review and /close reject new-lifecycle states', async () => {
    const accepted = hazardWith({ status: 'ACCEPTED' });
    const svc = new SafetyService(makeStubUow(accepted), async () => ['SAFETY_HAZARD_REVIEW']);
    await expect(
      svc.reviewHazard(actor, COMPANY_ID, HAZARD_ID, {
        status: 'UNDER_REVIEW',
        expectedVersion: 0,
      }),
    ).rejects.toThrow(SafetyTransitionError);
    await expect(
      svc.closeHazard(actor, COMPANY_ID, HAZARD_ID, { expectedVersion: 0 }),
    ).rejects.toThrow(SafetyTransitionError);

    const submitted = hazardWith({ status: 'RESOLUTION_SUBMITTED' });
    const svc2 = new SafetyService(makeStubUow(submitted), async () => ['SAFETY_HAZARD_REVIEW']);
    await expect(
      svc2.closeHazard(actor, COMPANY_ID, HAZARD_ID, { expectedVersion: 0 }),
    ).rejects.toThrow(SafetyTransitionError);
  });
});

describe('hazard recipient read access (Slice 2)', () => {
  it('a recipient with NO safety ops reads a SITE-mode hazard', async () => {
    const svc = new SafetyService(makeStubUow(hazardWith({})), async () => []);
    const h = await svc.getHazard(actor, COMPANY_ID, HAZARD_ID);
    expect(h.id).toBe(HAZARD_ID);
  });

  it('a recipient with NO ops still cannot read a restricted EMPLOYEES hazard', async () => {
    const svc = new SafetyService(
      makeStubUow(hazardWith({ audienceMode: 'EMPLOYEES' })),
      async () => [],
    );
    await expect(svc.getHazard(actor, COMPANY_ID, HAZARD_ID)).rejects.toThrow(
      SafetyEntityNotFoundError,
    );
  });

  it('the active assignee reads their hazard even outside the audience', async () => {
    const svc = new SafetyService(
      makeStubUow(hazardWith({ audienceMode: 'EMPLOYEES', assignedToEmployeeId: EMP_ID })),
      async () => [],
    );
    const h = await svc.getHazard(actor, COMPANY_ID, HAZARD_ID);
    expect(h.assignedToEmployeeId).toBe(EMP_ID);
  });
});

describe('resolution evidence download (Slice 2)', () => {
  it('serves a resolutionDocumentIds entry through the visibility-gated route', async () => {
    const docId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const svc = new SafetyService(
      makeStubUow(hazardWith({ status: 'CLOSED', resolutionDocumentIds: [docId] })),
      async () => [],
      {
        getRawStream: async (_c: string, d: string) => ({
          document: { id: d },
          contentType: 'image/jpeg',
          fileName: 'fix.jpg',
          stream: null,
        }),
      } as never,
    );
    const res = await svc.getHazardDocument(actor, COMPANY_ID, HAZARD_ID, docId);
    expect(res.fileName).toBe('fix.jpg');
    // A document linked to neither set is a uniform 404.
    await expect(
      svc.getHazardDocument(actor, COMPANY_ID, HAZARD_ID, 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'),
    ).rejects.toThrow(SafetyEntityNotFoundError);
  });
});

describe('hazard notification fanout (Slice 3)', () => {
  const REVIEWER_PID = 'rev11111-1111-4111-8111-111111111111';
  const LEAD_PID = 'lead2222-2222-4222-8222-222222222222';
  const AUD_PID = 'aud33333-3333-4333-8333-333333333333';
  const EMP_B = 'abababab-abab-4bab-8bab-abababababab';
  const EMP_B_PID = `p-${EMP_B}`;

  function outboxCapture() {
    const out: import('../../../src/modules/notification/types.js').OutboxEmitInput[] = [];
    return {
      out,
      outbox: {
        record: async (i: import('../../../src/modules/notification/types.js').OutboxEmitInput) => {
          out.push(i);
        },
      } satisfies SafetyRepos['outbox'],
    };
  }

  const scopedAccess = (
    reviewers: string[] = [REVIEWER_PID],
    leadership: string[] = [LEAD_PID],
  ) => ({
    hasRoleAssignment: async () => false,
    listAssignedProjectIds: async () => [] as string[],
    listScopePrincipalIds: async (_c: string, keys: readonly string[]) =>
      keys.includes('SAFETY_REVIEWER') ? reviewers : leadership,
  });

  const siteEmployees = (bound: string[] = [AUD_PID]) => ({
    findByPrincipal: async () => ({ id: EMP_ID }),
    existsActive: async () => true,
    listActiveScopeIds: async () => ({ projectIds: [], siteIds: [SITE_A] }),
    filterSiteBoundIds: async (_c: string, _s: string, ids: string[]) => new Set(ids),
    listBoundPrincipalIds: async () => bound,
    listMemberPrincipalIds: async () => [] as string[],
    principalIdsFor: async (_c: string, ids: string[]) => new Map(ids.map((id) => [id, `p-${id}`])),
  });

  function onlyEvent<T>(out: T[]): T {
    const ev = out[0];
    if (ev === undefined) throw new Error('expected at least one outbox event');
    return ev;
  }

  it('SUBMITTED notifies site audience + reviewers + leadership, minus the reporter', async () => {
    const cap = outboxCapture();
    const svc = new SafetyService(
      makeStubUow({
        ...hazardWith({}),
        employees: siteEmployees(),
        access: scopedAccess(),
        outbox: cap.outbox,
      }),
      async () => REPORT_OPS,
    );
    await svc.reportHazard(actor, COMPANY_ID, BASE_REPORT);
    expect(cap.out).toHaveLength(1);
    const ev = onlyEvent(cap.out);
    expect(ev.eventType).toBe('SAFETY_HAZARD_SUBMITTED');
    expect(ev.aggregateType).toBe('SAFETY_HAZARD');
    expect(ev.eventKey).toMatch(/^hzd:.+:SAFETY_HAZARD_SUBMITTED:v0$/);
    const recipients = new Set(ev.recipientPrincipalIds);
    expect(recipients.has(AUD_PID)).toBe(true); // site audience
    expect(recipients.has(REVIEWER_PID)).toBe(true); // Safety reviewer
    expect(recipients.has(LEAD_PID)).toBe(true); // PI/PD
    expect(recipients.has(ACTOR_ID)).toBe(false); // actor never self-notifies
    // Reviewer bucket gets a durable email intent
    expect(Object.keys(ev.emails ?? {})).toEqual([REVIEWER_PID]);
    // Payload carries only safe fields
    expect(Object.keys(ev.summary)).toEqual(['hazardTitle', 'toStatus']);
  });

  it('DEPARTMENT audience resolves live dept members, not the whole site', async () => {
    const cap = outboxCapture();
    const deptId = 'de9e9e9e-9e9e-4e9e-8e9e-9e9e9e9e9e9e';
    const svc = new SafetyService(
      makeStubUow({
        ...hazardWith({}),
        employees: {
          ...siteEmployees(),
          listMemberPrincipalIds: async () => [AUD_PID],
        },
        departments: {
          findById: async (_c, id) =>
            id === deptId ? { id, status: 'ACTIVE', siteId: SITE_A, projectId: PROJECT_ID } : null,
          listMemberDepartmentIds: async () => [],
        },
        access: scopedAccess(),
        outbox: cap.outbox,
      }),
      async () => REPORT_OPS,
    );
    await svc.reportHazard(actor, COMPANY_ID, {
      ...BASE_REPORT,
      audience: { mode: 'DEPARTMENT', departmentId: deptId },
    });
    expect(cap.out).toHaveLength(1);
    expect(onlyEvent(cap.out).recipientPrincipalIds).toEqual(
      expect.arrayContaining([AUD_PID, REVIEWER_PID, LEAD_PID]),
    );
    // Only one audience principal — the SITE workforce was not pulled in.
    expect(
      onlyEvent(cap.out).recipientPrincipalIds.filter(
        (p) => ![AUD_PID, REVIEWER_PID, LEAD_PID].includes(p),
      ),
    ).toEqual([]);
  });

  it('EMPLOYEES audience resolves only pinned targets with linked accounts', async () => {
    const cap = outboxCapture();
    const svc = new SafetyService(
      makeStubUow({
        ...hazardWith({}),
        employees: {
          ...siteEmployees(),
          principalIdsFor: async (_c, ids) =>
            new Map(ids.filter((i) => i === EMP_B).map((i) => [i, EMP_B_PID])),
        },
        hazardTargets: {
          replaceForHazard: async () => undefined,
          employeeIdsFor: async () => [EMP_B],
          employeeIsTarget: async (_c, eid, hids) => new Set(eid === EMP_B ? hids : []),
        },
        access: scopedAccess(),
        outbox: cap.outbox,
      }),
      async () => REPORT_OPS,
    );
    await svc.reportHazard(actor, COMPANY_ID, {
      ...BASE_REPORT,
      audience: { mode: 'EMPLOYEES', employeeIds: [EMP_B] },
    });
    expect(cap.out).toHaveLength(1);
    const recipients = new Set(onlyEvent(cap.out).recipientPrincipalIds);
    expect(recipients.has(EMP_B_PID)).toBe(true);
    expect(recipients.has(AUD_PID)).toBe(false); // site workforce not included
  });

  it('emits nothing when the audience resolves to nobody but the actor', async () => {
    const cap = outboxCapture();
    const svc = new SafetyService(
      makeStubUow({
        ...hazardWith({}),
        employees: siteEmployees([]),
        access: scopedAccess([], []),
        outbox: cap.outbox,
      }),
      async () => REPORT_OPS,
    );
    await svc.reportHazard(actor, COMPANY_ID, BASE_REPORT);
    expect(cap.out).toHaveLength(0);
  });

  it('ACCEPTED notifies reporter + reviewers + leadership — not the claimer', async () => {
    const cap = outboxCapture();
    const svc = new SafetyService(
      makeStubUow({
        ...hazardWith({}),
        employees: siteEmployees(),
        access: scopedAccess(),
        outbox: cap.outbox,
      }),
      async () => ['SAFETY_HAZARD_RESPOND'],
    );
    await svc.acceptHazard(actor, COMPANY_ID, HAZARD_ID, { expectedVersion: 0 });
    expect(cap.out).toHaveLength(1);
    const ev = onlyEvent(cap.out);
    expect(ev.eventType).toBe('SAFETY_HAZARD_ACCEPTED');
    expect(ev.eventKey).toContain(':v1');
    const recipients = new Set(ev.recipientPrincipalIds);
    expect(recipients.has(ACTOR_ID)).toBe(false);
    expect(recipients.has(REVIEWER_PID)).toBe(true);
  });

  it('ASSIGNED reaches the assignee principal with an email intent', async () => {
    const cap = outboxCapture();
    const svc = new SafetyService(
      makeStubUow({
        ...hazardWith({}),
        employees: siteEmployees(),
        access: {
          hasRoleAssignment: async (_c, _p, keys) => keys.includes('PROJECT_INCHARGE'),
          listAssignedProjectIds: async () => [PROJECT_ID],
          listScopePrincipalIds: async (_c, keys) =>
            keys.includes('SAFETY_REVIEWER') ? [REVIEWER_PID] : [LEAD_PID],
        },
        outbox: cap.outbox,
      }),
      async () => ['SAFETY_HAZARD_RESPOND'],
    );
    await svc.assignHazard(actor, COMPANY_ID, HAZARD_ID, {
      employeeId: EMP_B,
      expectedVersion: 0,
    });
    const ev = onlyEvent(cap.out);
    expect(ev.eventType).toBe('SAFETY_HAZARD_ASSIGNED');
    expect(ev.recipientPrincipalIds).toContain(EMP_B_PID);
    expect(Object.keys(ev.emails ?? {})).toEqual([EMP_B_PID]);
    expect(ev.emails?.[EMP_B_PID]?.appPath).toBe(`/safety/hazards/${HAZARD_ID}`);
  });

  it('PROGRESS notifies only when work actually (re)starts', async () => {
    const cap = outboxCapture();
    const started = new SafetyService(
      makeStubUow({
        ...hazardWith({ status: 'ACCEPTED', assignedToEmployeeId: EMP_ID }),
        employees: siteEmployees(),
        access: scopedAccess(),
        outbox: cap.outbox,
      }),
      async () => ['SAFETY_HAZARD_RESPOND'],
    );
    await started.progressHazard(actor, COMPANY_ID, HAZARD_ID, { expectedVersion: 0 });
    expect(cap.out.map((e) => e.eventType)).toEqual(['SAFETY_HAZARD_PROGRESS']);

    const already = new SafetyService(
      makeStubUow({
        ...hazardWith({ status: 'IN_PROGRESS', assignedToEmployeeId: EMP_ID }),
        employees: siteEmployees(),
        access: scopedAccess(),
        outbox: cap.outbox,
      }),
      async () => ['SAFETY_HAZARD_RESPOND'],
    );
    await already.progressHazard(actor, COMPANY_ID, HAZARD_ID, { expectedVersion: 0 });
    expect(cap.out).toHaveLength(1); // note-only progress stays quiet
  });

  it('RESOLUTION_SUBMITTED reaches reviewers with an email intent', async () => {
    const cap = outboxCapture();
    const svc = new SafetyService(
      makeStubUow({
        ...hazardWith({ status: 'IN_PROGRESS', assignedToEmployeeId: EMP_ID }),
        employees: siteEmployees(),
        access: scopedAccess(),
        outbox: cap.outbox,
      }),
      async () => ['SAFETY_HAZARD_RESPOND'],
    );
    await svc.submitResolution(actor, COMPANY_ID, HAZARD_ID, {
      notes: 'Guardrail installed and welded.',
      expectedVersion: 0,
    });
    const ev = onlyEvent(cap.out);
    expect(ev.eventType).toBe('SAFETY_HAZARD_RESOLUTION_SUBMITTED');
    expect(ev.recipientPrincipalIds).toContain(REVIEWER_PID);
    // Reporter = actor here (baseHazard reportedByPrincipalId = ACTOR_ID), so
    // the actor-exclusion drops them — only reviewers + leadership remain.
    expect(ev.recipientPrincipalIds).not.toContain(ACTOR_ID);
    expect(Object.keys(ev.emails ?? {})).toEqual([REVIEWER_PID]);
  });

  it('RETURNED reaches the assignee + reporter with a reason-free payload', async () => {
    const cap = outboxCapture();
    const svc = new SafetyService(
      makeStubUow({
        ...hazardWith({
          status: 'RESOLUTION_SUBMITTED',
          assignedToEmployeeId: EMP_B,
          resolutionSubmittedByPrincipalId: EMP_B_PID,
        }),
        employees: siteEmployees(),
        access: scopedAccess(),
        outbox: cap.outbox,
      }),
      async () => ['SAFETY_HAZARD_REVIEW'],
    );
    await svc.verifyHazardResolution(actor, COMPANY_ID, HAZARD_ID, {
      decision: 'RETURN',
      reason: 'photos do not show the weld',
      expectedVersion: 0,
    });
    const ev = onlyEvent(cap.out);
    expect(ev.eventType).toBe('SAFETY_HAZARD_RETURNED');
    expect(ev.recipientPrincipalIds).toContain(EMP_B_PID);
    expect(Object.keys(ev.emails ?? {})).toEqual([EMP_B_PID]);
    // The return reason is private — never in the notification payload.
    expect(JSON.stringify(ev)).not.toContain('photos do not show the weld');
  });

  it('CLOSED notifies audience + reporter + assignee + reviewers + leadership', async () => {
    const cap = outboxCapture();
    const svc = new SafetyService(
      makeStubUow({
        ...hazardWith({
          status: 'RESOLUTION_SUBMITTED',
          assignedToEmployeeId: EMP_B,
          resolutionSubmittedByPrincipalId: 'p-other',
        }),
        employees: siteEmployees(),
        access: scopedAccess(),
        outbox: cap.outbox,
      }),
      async () => ['SAFETY_HAZARD_REVIEW', 'SAFETY_HAZARD_CLOSE'],
    );
    await svc.verifyHazardResolution(actor, COMPANY_ID, HAZARD_ID, {
      decision: 'CLOSE',
      expectedVersion: 0,
    });
    const ev = onlyEvent(cap.out);
    expect(ev.eventType).toBe('SAFETY_HAZARD_CLOSED');
    expect(ev.recipientPrincipalIds).toEqual(
      expect.arrayContaining([AUD_PID, REVIEWER_PID, LEAD_PID, EMP_B_PID]),
    );
    // The verifying actor is excluded — and here the reporter IS the actor,
    // so the reporter bucket contributes nothing.
    expect(ev.recipientPrincipalIds).not.toContain(ACTOR_ID);
  });

  it('SoD override: owner closing their own submission records sodOverride in audit', async () => {
    const cap = outboxCapture();
    const audits: { metadata?: Record<string, unknown> }[] = [];
    const svc = new SafetyService(
      makeStubUow({
        ...hazardWith({
          status: 'RESOLUTION_SUBMITTED',
          assignedToEmployeeId: EMP_B,
          resolutionSubmittedByPrincipalId: ACTOR_ID,
        }),
        employees: siteEmployees(),
        access: {
          hasRoleAssignment: async (_c, _p, keys) => keys.includes('COMPANY_OWNER'),
          listAssignedProjectIds: async () => [],
          listScopePrincipalIds: async () => [],
        },
        audit: {
          record: async (e) => {
            audits.push(e as { metadata?: Record<string, unknown> });
          },
        },
        outbox: cap.outbox,
      }),
      async () => [],
    );
    await svc.verifyHazardResolution(actor, COMPANY_ID, HAZARD_ID, {
      decision: 'CLOSE',
      expectedVersion: 0,
    });
    expect(audits.some((a) => a.metadata?.sodOverride !== undefined)).toBe(true);
  });

  it('REOPENED reaches the prior assignee + reporter + audience', async () => {
    const cap = outboxCapture();
    const svc = new SafetyService(
      makeStubUow({
        ...hazardWith({
          status: 'CLOSED',
          assignedToEmployeeId: EMP_B,
        }),
        employees: siteEmployees(),
        access: scopedAccess(),
        outbox: cap.outbox,
      }),
      async () => ['SAFETY_HAZARD_REOPEN'],
    );
    await svc.reopenHazard(actor, COMPANY_ID, HAZARD_ID, {
      reason: 'audit found the fix removed',
      expectedVersion: 0,
    });
    const ev = onlyEvent(cap.out);
    expect(ev.eventType).toBe('SAFETY_HAZARD_REOPENED');
    expect(ev.recipientPrincipalIds).toContain(EMP_B_PID);
    expect(ev.recipientPrincipalIds).toContain(AUD_PID);
    expect(JSON.stringify(ev)).not.toContain('audit found the fix removed');
  });

  it('enriches hazards with signed documentUrls and resolutionDocumentUrls when signer is wired', async () => {
    const svc = new SafetyService(
      makeStubUow({
        ...hazardWith({
          documentIds: ['doc-1'],
          resolutionDocumentIds: ['doc-2'],
        }),
        access: scopedAccess(),
      }),
      async () => [],
      undefined,
      (cid, docId) => `https://api.example.com/api/v1/media/${docId}?companyId=${cid}&sig=ok`,
    );
    const detail = (await svc.getHazard(actor, COMPANY_ID, HAZARD_ID)) as unknown as {
      documentUrls: string[];
      resolutionDocumentUrls: string[];
    };
    expect(detail.documentUrls).toEqual([
      `https://api.example.com/api/v1/media/doc-1?companyId=${COMPANY_ID}&sig=ok`,
    ]);
    expect(detail.resolutionDocumentUrls).toEqual([
      `https://api.example.com/api/v1/media/doc-2?companyId=${COMPANY_ID}&sig=ok`,
    ]);
  });

  it('getHazardLifecycle returns hazard, allowedActions for caller, and events', async () => {
    const svc = new SafetyService(
      makeStubUow({
        ...hazardWith({ status: 'OPEN', reportedByPrincipalId: ACTOR_ID }),
        access: scopedAccess(),
      }),
      async () => ['SAFETY_HAZARD_REPORT', 'SAFETY_HAZARD_RESPOND', 'SAFETY_HAZARD_REVIEW'],
    );
    const lifecycle = await svc.getHazardLifecycle(actor, COMPANY_ID, HAZARD_ID);
    expect(lifecycle.hazard.id).toBe(HAZARD_ID);
    expect(lifecycle.allowedActions).toEqual(expect.arrayContaining(['EDIT', 'ACCEPT', 'ASSIGN']));
    expect(lifecycle.events).toEqual([]);
  });

  it('listAllHazardLifecycle scopes events by actor boundary and audience', async () => {
    let capturedFilter: Record<string, unknown> | undefined;
    const baseUow = makeStubUow({
      ...hazardWith({}),
      access: scopedAccess(),
    });
    const svc = new SafetyService(
      {
        run: (fn) =>
          baseUow.run((repos) =>
            fn({
              ...repos,
              hazardEvents: {
                ...repos.hazardEvents,
                listAll: async (_c, f) => {
                  capturedFilter = f as unknown as Record<string, unknown>;
                  return { items: [], nextCursor: null };
                },
              },
            }),
          ),
      },
      async () => ['SAFETY_HAZARD_REPORT'],
    );
    const out = await svc.listAllHazardLifecycle(actor, COMPANY_ID, {
      siteId: SITE_A,
      limit: 20,
    });
    expect(out.items).toEqual([]);
    expect(capturedFilter?.privilegedReader).toBe(false);
    expect(capturedFilter?.allowedSiteIds).toEqual([SITE_A]);
  });
});
