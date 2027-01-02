import { describe, expect, it } from 'vitest';
import {
  evaluateContractorOnboarding,
  evaluateLabourOnboarding,
  getVerifiedContractorDocTypes,
} from '../../../src/modules/labour/onboarding-checklist.js';
import { LabourService } from '../../../src/modules/labour/service.js';
import type { LabourRepos, LabourUnitOfWork } from '../../../src/modules/labour/types.js';

const COMPANY_ID = '11111111-1111-4111-8111-111111111111';
const PROJECT_ID = '22222222-2222-4222-8222-222222222222';
const SITE_ID = '33333333-3333-4333-8333-333333333333';
const EMP_ID = '44444444-4444-4444-8444-444444444444';
const ACTOR_ID = '55555555-5555-4555-8555-555555555555';
const SE_PRINCIPAL = '88888888-8888-4888-8888-888888888888';
const CONTRACTOR_ID = '77777777-7777-4777-8777-777777777777';

const actor = { actorId: ACTOR_ID, actorType: 'USER' as const };

describe('Onboarding checklist evaluators', () => {
  it('counts all 5 missing items for an empty labour worker and 0 when complete', () => {
    const empty = evaluateLabourOnboarding({
      contactPhone: null,
      emergencyContactName: null,
      emergencyContactPhone: null,
      fitnessStatus: null,
      documentTypes: new Set(),
    });
    expect(empty.onboardingPendingCount).toBe(5);
    expect(empty.onboardingMissing.map((m) => m.key)).toEqual([
      'PHOTO',
      'CONTACT_PHONE',
      'EMERGENCY_CONTACT',
      'ID_PROOF',
      'FITNESS_OR_BANK',
    ]);

    const complete = evaluateLabourOnboarding({
      contactPhone: '9876543210',
      emergencyContactName: 'Suresh',
      emergencyContactPhone: '9876500000',
      fitnessStatus: 'FIT',
      documentTypes: new Set(['PHOTO', 'AADHAAR']),
    });
    expect(complete.onboardingPendingCount).toBe(0);
    expect(complete.onboardingMissing).toEqual([]);
  });

  it('counts all 9 missing items for a minimal contractor and 0 when complete', () => {
    const minimal = evaluateContractorOnboarding({});
    expect(minimal.onboardingPendingCount).toBe(9);

    const complete = evaluateContractorOnboarding({
      contactPhone: '9876543210',
      contactEmail: 'a@b.com',
      address: 'GIDC',
      gstNumber: '24AABCA1234A1Z5',
      panNumber: 'AABCA1234A',
      workOrderRef: 'WO-1',
      labourLicenceNo: 'LL-1',
      labourLicenceValidUntil: new Date('2027-01-01'),
      wcPolicyNo: 'WC-1',
      wcPolicyValidUntil: new Date('2027-01-01'),
      bankAccountName: 'Apex',
      bankAccountNo: '123456',
      bankIfscCode: 'HDFC0001234',
    });
    expect(complete.onboardingPendingCount).toBe(0);
    expect(complete.onboardingMissing).toEqual([]);
  });

  it('satisfies contractor onboarding items from verified non-expired documents only', () => {
    const now = new Date('2027-01-02T00:00:00.000Z');
    const verifiedTypes = getVerifiedContractorDocTypes(
      [
        {
          documentType: 'PAN_CARD',
          verificationStatus: 'VERIFIED',
          expiryDate: new Date('2027-01-06T00:00:00.000Z'),
          createdAt: new Date('2027-01-02T06:00:00.000Z'),
        },
        {
          documentType: 'LABOUR_LICENCE',
          verificationStatus: 'VERIFIED',
          expiryDate: null,
          createdAt: new Date('2027-01-02T05:00:00.000Z'),
        },
        {
          documentType: 'WC_POLICY',
          verificationStatus: 'VERIFIED',
          expiryDate: new Date('2026-12-31T00:00:00.000Z'), // expired!
          createdAt: new Date('2027-01-02T04:00:00.000Z'),
        },
        {
          documentType: 'GST_CERTIFICATE',
          verificationStatus: 'PENDING', // not verified yet!
          expiryDate: null,
          createdAt: new Date('2027-01-02T03:00:00.000Z'),
        },
        {
          documentType: 'BANK_PROOF',
          verificationStatus: 'REJECTED',
          expiryDate: null,
          createdAt: new Date('2027-01-02T02:00:00.000Z'),
        },
      ],
      now,
    );
    expect([...verifiedTypes].sort()).toEqual(['LABOUR_LICENCE', 'PAN_CARD']);

    const status = evaluateContractorOnboarding({}, now, verifiedTypes);
    const keys = status.onboardingMissing.map((m) => m.key);
    expect(keys).not.toContain('PAN_NUMBER');
    expect(keys).not.toContain('LABOUR_LICENCE');
    expect(keys).toContain('GST_NUMBER');
    expect(keys).toContain('WC_POLICY');
    expect(keys).toContain('BANK_DETAILS');
  });
});

describe('Onboarding counts, missing items, and Site Engineer reminders', () => {
  it('returns onboardingPendingCount in list, onboardingMissing in detail, and sends outbox reminders', async () => {
    const outboxEvents: Record<string, unknown>[] = [];
    const engagementRow = {
      id: 'eng-1',
      companyId: COMPANY_ID,
      employeeId: EMP_ID,
      projectId: PROJECT_ID,
      siteId: SITE_ID,
      departmentId: null,
      source: 'INDIVIDUAL' as const,
      contractorId: null,
      skillCategory: 'SKILLED' as const,
      skillLevel: null,
      tradeCategory: null,
      jobRole: null,
      supervisorEmployeeId: null,
      workAssignmentNote: null,
      responsiblePiEmployeeId: null,
      joiningDate: new Date(),
      startedAt: new Date(),
      endedAt: null,
      endReason: null,
      status: 'ACTIVE' as const,
      fitnessStatus: null,
      fitnessUntil: null,
      safetyInductionAt: null,
      ppeIssuedAt: null,
      version: 0,
      idempotencyKey: null,
      createdByPrincipalId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const contractorRow = {
      id: CONTRACTOR_ID,
      companyId: COMPANY_ID,
      code: 'CON-01',
      name: 'Apex Civil',
      type: 'CONTRACTOR' as const,
      parentContractorId: null,
      workOrderRef: null,
      contactName: 'Ramesh',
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
      siteIds: [SITE_ID],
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
      status: 'ACTIVE' as const,
      version: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const repos: LabourRepos = {
      sites: {
        findById: async () => ({
          id: SITE_ID,
          projectId: PROJECT_ID,
          code: 'S1',
          name: 'Main Site',
          status: 'ACTIVE',
        }),
        findByIds: async () => new Map([[SITE_ID, { id: SITE_ID, code: 'S1', name: 'Main Site' }]]),
      },
      departments: { findById: async () => null },
      employees: {
        create: async () => {
          throw new Error('unused');
        },
        findById: async () => ({
          id: EMP_ID,
          companyId: COMPANY_ID,
          employeeCode: 'LAB-00001',
          displayName: 'Ramesh',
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
        findByPrincipal: async () => ({ id: EMP_ID }),
        existsActive: async () => true,
        searchLookup: async () => [],
        listActiveScopeIds: async () => ({ projectIds: [PROJECT_ID], siteIds: [SITE_ID] }),
        listActiveScopeIdsForEmployees: async () => new Map(),
        findPhotoDocumentId: async () => null,
        findSummaryByIds: async () =>
          new Map([
            [
              EMP_ID,
              {
                id: EMP_ID,
                employeeCode: 'LAB-00001',
                displayName: 'Ramesh',
                status: 'ACTIVE',
                tradeCategory: null,
                designation: null,
                contactPhone: null,
                emergencyContactName: null,
                emergencyContactPhone: null,
              },
            ],
          ]),
        findDocumentTypesByEmployeeIds: async () => new Map(),
        updateIfVersion: async () => true,
      },
      access: {
        hasRoleAssignment: async () => false,
        listAssignedProjectIds: async () => [],
        findSitePiEmployeeId: async () => null,
        findSiteEngineerPrincipalIds: async () => [SE_PRINCIPAL],
      },
      memberships: {
        hasActive: async () => true,
        hasAnyActivePrimary: async () => false,
        create: async () => ({ id: 'm1' }),
        endActiveAtSite: async () => [],
        endActiveInDept: async () => null,
      },
      engagements: {
        create: async () => engagementRow,
        findById: async () => engagementRow,
        findByIdempotencyKey: async () => null,
        findActiveForSite: async () => engagementRow,
        countActiveForEmployees: async () => new Map(),
        findCurrentForEmployee: async () => engagementRow,
        listForEmployee: async () => ({ items: [engagementRow], nextCursor: null }),
        countActiveForEmployee: async () => 1,
        updateIfVersion: async () => engagementRow,
        list: async () => ({ items: [engagementRow], nextCursor: null }),
      },
      contractors: {
        create: async () => contractorRow as never,
        findById: async () => contractorRow as never,
        list: async () => ({ items: [contractorRow as never], nextCursor: null }),
        updateIfVersion: async () => contractorRow as never,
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
      outbox: {
        record: async (entry) => {
          outboxEvents.push(entry);
        },
      },
    };
    const uow: LabourUnitOfWork = {
      run: (fn) => fn(repos),
      read: (fn) => fn(repos),
    };
    const svc = new LabourService(uow, async () => [
      'EMPLOYEE_DIRECTORY_VIEW',
      'LABOUR_RECORD_CREATE',
      'LABOUR_CONTRACTOR_MANAGE',
    ]);

    const labourList = await svc.listLabours(actor, COMPANY_ID, {
      onlyIncomplete: true,
      page: 1,
      limit: 20,
    });
    expect(labourList.items[0]?.onboardingPendingCount).toBe(5);
    expect(labourList.pagination).toEqual({
      page: 1,
      limit: 20,
      total: 1,
      totalPages: 1,
      hasNextPage: false,
      hasPrevPage: false,
      nextCursor: null,
    });
    expect(labourList.appliedFilters.onlyIncomplete).toBe(true);
    expect(labourList.filterKeys).toContain('source');

    const labourDetail = await svc.getLabour(actor, COMPANY_ID, EMP_ID);
    expect(labourDetail.onboardingPendingCount).toBe(5);
    expect(labourDetail.onboardingMissing).toHaveLength(5);

    const contractorList = await svc.listContractors(actor, COMPANY_ID, {
      onlyIncomplete: true,
      page: 1,
      limit: 20,
    });
    expect(contractorList.items[0]?.onboardingPendingCount).toBe(9);
    expect(contractorList.pagination.total).toBe(1);
    expect(contractorList.appliedFilters.onlyIncomplete).toBe(true);
    expect(contractorList.filterKeys).toContain('gstNumber'.replace('gstNumber', 'tradeCategory'));

    const contractorDetail = await svc.getContractor(actor, COMPANY_ID, CONTRACTOR_ID);
    expect(contractorDetail.onboardingPendingCount).toBe(9);
    expect(contractorDetail.onboardingMissing).toHaveLength(9);

    const labourReminder = await svc.sendLabourOnboardingReminder(actor, COMPANY_ID, EMP_ID, {
      note: 'Please collect Aadhaar and photo today',
    });
    expect(labourReminder.sent).toBe(true);
    expect(labourReminder.recipientCount).toBe(1);

    const contractorReminder = await svc.sendContractorOnboardingReminder(
      actor,
      COMPANY_ID,
      CONTRACTOR_ID,
      {},
    );
    expect(contractorReminder.sent).toBe(true);
    expect(contractorReminder.recipientCount).toBe(1);
    expect(outboxEvents).toHaveLength(2);
  });
});
