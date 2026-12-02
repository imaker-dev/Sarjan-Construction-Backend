import { describe, it, expect } from 'vitest';
import { SafetyService } from '../../../src/modules/safety/service.js';
import {
  SafetyConflictError,
  SafetyTransitionError,
} from '../../../src/modules/safety/errors.js';
import { ForbiddenError } from '../../../src/common/errors/app-error.js';
import type {
  SafetyHazard,
  SafetyInspectionWithItems,
  SafetyRepos,
  SafetyUnitOfWork,
} from '../../../src/modules/safety/types.js';

const COMPANY_ID = '11111111-1111-4111-8111-111111111111';
const PROJECT_ID = '22222222-2222-4222-8222-222222222222';
const SITE_A = '33333333-3333-4333-8333-333333333333';
const SITE_B = '44444444-4444-4444-8444-444444444444';
const ACTOR_ID = '55555555-5555-4555-8555-555555555555';
const EMP_ID = '66666666-6666-4666-8666-666666666666';

function makeStubUow(overrides: Partial<SafetyRepos> = {}): SafetyUnitOfWork {
  const hazardRow: SafetyHazard = {
    id: '77777777-7777-4777-8777-777777777777',
    companyId: COMPANY_ID,
    projectId: PROJECT_ID,
    siteId: SITE_A,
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
    },
    employees: {
      findByPrincipal: async () => ({ id: EMP_ID }),
      existsActive: async () => true,
      listActiveScopeIds: async () => ({ projectIds: [], siteIds: [SITE_A] }),
    },
    access: {
      hasRoleAssignment: async () => false,
      listAssignedProjectIds: async () => [],
    },
    hazards: {
      create: async (data) => ({ ...hazardRow, ...data }),
      findById: async () => hazardRow,
      list: async () => ({ items: [hazardRow], nextCursor: null }),
      updateIfVersion: async (_c, _id, expectedVersion, data) =>
        expectedVersion === hazardRow.version
          ? ({ ...hazardRow, ...data, version: expectedVersion + 1 })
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
          ? ({
              ...inspectionRow,
              ...data,
              version: expectedVersion + 1,
            })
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
    audit: { record: async () => undefined },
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
