import { describe, expect, it } from 'vitest';
import { LabourService } from '../../../src/modules/labour/service.js';
import {
  LabourEntityNotFoundError,
  LabourValidationError,
} from '../../../src/modules/labour/errors.js';
import type { LabourRepos, LabourUnitOfWork } from '../../../src/modules/labour/types.js';

const COMPANY_ID = '11111111-1111-4111-8111-111111111111';
const PROJECT_ID = '22222222-2222-4222-8222-222222222222';
const SITE_ID = '33333333-3333-4333-8333-333333333333';
const EMP_ID = '44444444-4444-4444-8444-444444444444';
const ACTOR_ID = '55555555-5555-4555-8555-555555555555';
const CONTRACTOR_ID = '77777777-7777-4777-8777-777777777777';

const actor = { actorId: ACTOR_ID, actorType: 'USER' as const };

function makeContractorUow() {
  const stored: Record<string, unknown>[] = [];
  const repos: LabourRepos = {
    projects: {
      findById: async (_c, id) => (id === PROJECT_ID ? { id } : null),
    },
    sites: {
      findById: async (_c, id) =>
        id === SITE_ID
          ? { id: SITE_ID, projectId: PROJECT_ID, code: 'S1', name: 'Site 1', status: 'ACTIVE' }
          : null,
      findByIds: async (_c, ids) => {
        const m = new Map<string, { id: string; code: string; name: string }>();
        for (const id of ids) {
          if (id === SITE_ID) m.set(SITE_ID, { id: SITE_ID, code: 'S1', name: 'Site 1' });
        }
        return m;
      },
    },
    departments: { findById: async () => null },
    employees: {
      create: async () => {
        throw new Error('unused');
      },
      findById: async () => null,
      findByPrincipal: async () => ({ id: EMP_ID }),
      existsActive: async () => true,
      searchLookup: async () => [],
      listActiveScopeIds: async () => ({ projectIds: [PROJECT_ID], siteIds: [SITE_ID] }),
      listActiveScopeIdsForEmployees: async () => new Map(),
      findPhotoDocumentId: async () => null,
      updateIfVersion: async () => true,
    },
    access: {
      hasRoleAssignment: async () => false,
      listAssignedProjectIds: async () => [],
      findSitePiEmployeeId: async () => null,
    },
    memberships: {
      hasActive: async () => true,
      hasAnyActivePrimary: async () => false,
      create: async () => ({ id: 'm1' }),
      endActiveAtSite: async () => [],
      endActiveInDept: async () => null,
    },
    engagements: {
      create: async () => {
        throw new Error('unused');
      },
      findById: async () => null,
      findByIdempotencyKey: async () => null,
      findActiveForSite: async () => null,
      countActiveForEmployees: async () => new Map(),
      findCurrentForEmployee: async () => null,
      listForEmployee: async () => ({ items: [], nextCursor: null }),
      countActiveForEmployee: async () => 0,
      updateIfVersion: async () => null,
      list: async () => ({ items: [], nextCursor: null }),
    },
    profiles: {
      upsert: async () => {
        throw new Error('unused');
      },
      findForEmployee: async () => null,
    },
    companies: { findById: async () => null },
    cards: {
      findActiveForEmployees: async () => [],
      findActiveForEmployee: async () => null,
      findLatestForEmployee: async () => null,
      findByQrValue: async () => null,
      create: async () => {
        throw new Error('unused');
      },
      updateIfVersion: async () => null,
    },
    cardCounter: { allocate: async () => 1n },
    workforceExits: {} as never,
    audit: { record: async () => undefined },
    contractors: {
      create: async (data) => {
        const row = {
          id: CONTRACTOR_ID,
          companyId: data.companyId,
          code: data.code,
          name: data.name,
          type: data.type,
          parentContractorId: data.parentContractorId ?? null,
          workOrderRef: data.workOrderRef ?? null,
          contactName: data.contactName ?? null,
          contactPhone: data.contactPhone ?? null,
          contactEmail: data.contactEmail ?? null,
          address: data.address ?? null,
          city: data.city ?? null,
          state: data.state ?? null,
          pincode: data.pincode ?? null,
          gstNumber: data.gstNumber ?? null,
          panNumber: data.panNumber ?? null,
          tradeCategories: data.tradeCategories ?? [],
          projectId: data.projectId ?? null,
          siteIds: data.siteIds ?? [],
          contractStartDate: data.contractStartDate ?? null,
          contractEndDate: data.contractEndDate ?? null,
          contractValue: data.contractValue ?? null,
          approvedHeadcount: data.approvedHeadcount ?? null,
          labourLicenceNo: data.labourLicenceNo ?? null,
          labourLicenceValidUntil: data.labourLicenceValidUntil ?? null,
          pfCode: data.pfCode ?? null,
          esicCode: data.esicCode ?? null,
          wcPolicyNo: data.wcPolicyNo ?? null,
          wcPolicyValidUntil: data.wcPolicyValidUntil ?? null,
          bankAccountName: data.bankAccountName ?? null,
          bankAccountNo: data.bankAccountNo ?? null,
          bankIfscCode: data.bankIfscCode ?? null,
          bankName: data.bankName ?? null,
          paymentTermsDays: data.paymentTermsDays ?? null,
          status: 'ACTIVE',
          version: 0,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        stored.push(row);
        return row as never;
      },
      findById: async () => (stored[0] ?? null) as never,
      list: async (_c, filter) => {
        const filtered = stored.filter((r) => {
          if (filter.siteId === undefined) return true;
          const sids = r.siteIds as string[];
          return sids.length === 0 || sids.includes(filter.siteId);
        });
        return { items: filtered as never[], nextCursor: null };
      },
      updateIfVersion: async (_c, _id, expectedVersion, data) => {
        const row = stored[0];
        if (!row || row.version !== expectedVersion) return null;
        Object.assign(row, data, { version: expectedVersion + 1 });
        return row as never;
      },
    },
  };
  const uow: LabourUnitOfWork = {
    run: (fn) => fn(repos),
    read: (fn) => fn(repos),
  };
  return { uow };
}

describe('Contractor onboarding fields', () => {
  it('creates contractor with all 4 field groups and masks sensitive fields for field-only viewers', async () => {
    const { uow } = makeContractorUow();
    const adminSvc = new LabourService(uow, async () => ['LABOUR_CONTRACTOR_MANAGE']);
    const created = await adminSvc.createContractor(actor, COMPANY_ID, {
      code: 'con-01',
      name: 'Apex Civil Works',
      type: 'CONTRACTOR',
      workOrderRef: 'WO-2026-01',
      contactName: 'Ramesh',
      contactPhone: '9876543210',
      contactEmail: 'apex@example.com',
      address: 'Plot 12, GIDC',
      city: 'Gandhinagar',
      state: 'Gujarat',
      pincode: '382010',
      gstNumber: '24aabca1234a1z5',
      panNumber: 'aabca1234a',
      tradeCategories: ['CIVIL', 'MASONRY'],
      projectId: PROJECT_ID,
      siteIds: [SITE_ID],
      contractStartDate: '2026-01-01',
      contractEndDate: '2026-12-31',
      contractValue: '1500000.00',
      approvedHeadcount: 50,
      labourLicenceNo: 'CLRA-GJ-99',
      labourLicenceValidUntil: '2027-01-01',
      pfCode: 'PF-123',
      esicCode: 'ESIC-456',
      wcPolicyNo: 'WC-789',
      wcPolicyValidUntil: '2027-01-01',
      bankAccountName: 'Apex Civil Works',
      bankAccountNo: '123456789012',
      bankIfscCode: 'hdfc0001234',
      bankName: 'HDFC Bank',
      paymentTermsDays: 30,
    });

    expect(created.code).toBe('CON-01');
    expect(created.gstNumber).toBe('24AABCA1234A1Z5');
    expect(created.panNumber).toBe('AABCA1234A');
    expect(created.bankIfscCode).toBe('HDFC0001234');
    expect(created.contractValue).toBe('1500000.00');
    expect(created.siteIds).toEqual([SITE_ID]);

    const fieldSvc = new LabourService(uow, async () => ['EMPLOYEE_DIRECTORY_VIEW']);
    const fieldList = await fieldSvc.listContractors(actor, COMPANY_ID, {
      siteId: SITE_ID,
      limit: 20,
    });
    expect(fieldList.items).toHaveLength(1);
    expect(fieldList.items[0]?.gstNumber).toBe('24AABCA1234A1Z5');
    expect(fieldList.items[0]?.panNumber).toBeNull();
    expect(fieldList.items[0]?.contractValue).toBeNull();
    expect(fieldList.items[0]?.bankAccountNo).toBeNull();
    expect(fieldList.items[0]?.bankIfscCode).toBeNull();

    const fieldDetail = await fieldSvc.getContractor(actor, COMPANY_ID, CONTRACTOR_ID);
    expect(fieldDetail.panNumber).toBeNull();
    expect(fieldDetail.bankAccountNo).toBeNull();
  });

  it('rejects contractEndDate earlier than contractStartDate and unknown siteIds', async () => {
    const { uow } = makeContractorUow();
    const svc = new LabourService(uow, async () => ['LABOUR_CONTRACTOR_MANAGE']);
    await expect(
      svc.createContractor(actor, COMPANY_ID, {
        code: 'CON-02',
        name: 'Bad Dates Co',
        type: 'CONTRACTOR',
        contractStartDate: '2026-06-01',
        contractEndDate: '2026-05-01',
      }),
    ).rejects.toThrow(LabourValidationError);

    await expect(
      svc.createContractor(actor, COMPANY_ID, {
        code: 'CON-03',
        name: 'Bad Site Co',
        type: 'CONTRACTOR',
        siteIds: ['99999999-9999-4999-8999-999999999999'],
      }),
    ).rejects.toThrow(LabourEntityNotFoundError);
  });

  it('enriches contractor list with todayAttendance active/present/absent counts', async () => {
    const { getBusinessDate } = await import('../../../src/modules/attendance/types.js');
    const todayDate = getBusinessDate(new Date(), 'Asia/Kolkata');
    const { uow } = makeContractorUow();
    const adminSvc = new LabourService(uow, async () => ['LABOUR_CONTRACTOR_MANAGE']);
    await adminSvc.createContractor(actor, COMPANY_ID, {
      code: 'CON-ATT',
      name: 'Attendance Test Co',
      type: 'CONTRACTOR',
      siteIds: [SITE_ID],
    });

    // Attach batched engagement & attendance lookups on the same UoW
    const origRead = uow.read.bind(uow);
    uow.read = (fn) =>
      origRead((repos) =>
        fn({
          ...repos,
          sites: {
            ...repos.sites,
            findByIds: async () =>
              new Map([[SITE_ID, { id: SITE_ID, code: 'S-1', name: 'Site 1', timezone: 'Asia/Kolkata' }]]),
          },
          engagements: {
            ...repos.engagements,
            findActiveByContractors: async () => [
              { contractorId: CONTRACTOR_ID, employeeId: 'emp-1', siteId: SITE_ID },
              { contractorId: CONTRACTOR_ID, employeeId: 'emp-2', siteId: SITE_ID },
            ],
          },
          attendance: {
            findSessionsByEmployeesAndDates: async () => [
              {
                employeeId: 'emp-1',
                siteId: SITE_ID,
                businessDate: todayDate,
                status: 'IN_PROGRESS',
                punchInAt: new Date(),
                punchOutAt: null,
              },
            ],
          },
        }),
      );

    const list = await adminSvc.listContractors(actor, COMPANY_ID, { limit: 20 });
    expect(list.items[0]?.todayAttendance).toEqual({
      activeWorkersCount: 2,
      presentTodayCount: 1,
      absentTodayCount: 1,
    });
  });
});
