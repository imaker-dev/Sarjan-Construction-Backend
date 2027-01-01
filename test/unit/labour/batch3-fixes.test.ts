import { describe, expect, it, vi } from 'vitest';
import {
  evaluateContractorOnboarding,
  evaluateLabourOnboarding,
} from '../../../src/modules/labour/onboarding-checklist.js';
import { LabourService } from '../../../src/modules/labour/service.js';
import { LabourValidationError } from '../../../src/modules/labour/errors.js';
import type { LabourRepos, LabourUnitOfWork } from '../../../src/modules/labour/types.js';

const COMPANY_ID = '11111111-1111-4111-8111-111111111111';
const PROJECT_ID = '22222222-2222-4222-8222-222222222222';
const SITE_ID = '33333333-3333-4333-8333-333333333333';
const DEPT_ID = '44444444-4444-4444-8444-444444444444';
const EMP_ID = '55555555-5555-4555-8555-555555555555';
const ACTOR_ID = '66666666-6666-4666-8666-666666666666';

const actor = { actorId: ACTOR_ID, actorType: 'USER' as const };

describe('Batch 3 — Labour Onboarding Checklist & Service Fixes', () => {
  it('evaluateContractorOnboarding flags expired labour licence and WC policy as pending', () => {
    const expired = new Date('2020-01-01T00:00:00.000Z');
    const now = new Date('2027-01-01T00:00:00.000Z');
    const status = evaluateContractorOnboarding(
      {
        contactPhone: '9876543210',
        contactEmail: 'c@example.com',
        address: 'GIDC',
        gstNumber: '24AABCA1234A1Z5',
        panNumber: 'AABCA1234A',
        workOrderRef: 'WO-1',
        labourLicenceNo: 'LL-1',
        labourLicenceValidUntil: expired,
        wcPolicyNo: 'WC-1',
        wcPolicyValidUntil: expired,
        bankAccountName: 'Apex',
        bankAccountNo: '123456',
        bankIfscCode: 'HDFC0001234',
      },
      now,
    );
    expect(status.onboardingMissing.map((m) => m.key)).toEqual([
      'LABOUR_LICENCE',
      'WC_POLICY',
    ]);
    expect(status.onboardingPendingCount).toBe(2);
  });

  it('evaluateLabourOnboarding treats fitnessStatus=UNFIT as not clearing FITNESS_OR_BANK', () => {
    const status = evaluateLabourOnboarding({
      contactPhone: '9876543210',
      emergencyContactName: 'Suresh',
      emergencyContactPhone: '9876500000',
      fitnessStatus: 'UNFIT',
      documentTypes: new Set(['PHOTO', 'AADHAAR']),
    });
    expect(status.onboardingMissing.map((m) => m.key)).toEqual(['FITNESS_OR_BANK']);
    expect(status.onboardingPendingCount).toBe(1);
  });

  it('registerLabour allocates the LABOUR sequence only once so employeeCode matches cardSerialNo', async () => {
    const resolveCode = vi.fn().mockResolvedValue('LAB-00042');
    let createdCardSerial = '';
    const repos = {
      sites: {
        findById: async () => ({
          id: SITE_ID,
          projectId: PROJECT_ID,
          code: 'S-1',
          name: 'Site 1',
          status: 'ACTIVE',
        }),
      },
      departments: {
        findById: async () => ({
          id: DEPT_ID,
          companyId: COMPANY_ID,
          scopeType: 'SITE',
          siteId: SITE_ID,
          projectId: PROJECT_ID,
          status: 'ACTIVE',
          category: 'SITE_ENGINEERING',
        }),
      },
      contractors: { findById: async () => null },
      employees: {
        create: async (d: Record<string, unknown>) => ({
          id: EMP_ID,
          employeeCode: d.employeeCode,
          displayName: d.displayName,
        }),
        findByPrincipal: async () => ({ id: 'caller-emp' }),
        listActiveScopeIds: async () => ({ projectIds: [PROJECT_ID], siteIds: [SITE_ID], companyWide: false }),
      },
      access: {
        hasRoleAssignment: async () => false,
        listAssignedProjectIds: async () => [],
        listAssignedSiteIds: async () => [SITE_ID],
        findSitePiEmployeeId: async () => null,
      },
      memberships: {
        hasActive: async () => false,
        hasAnyActivePrimary: async () => false,
        create: async () => ({ id: 'mem-1' }),
      },
      engagements: {
        findByIdempotencyKey: async () => null,
        findActiveForSite: async () => null,
        create: async (d: Record<string, unknown>) => ({ id: 'eng-1', ...d }),
      },
      profiles: { upsert: async () => undefined },
      cards: {
        findActiveForEmployee: async () => null,
        create: async (d: { cardSerialNo: string }) => {
          createdCardSerial = d.cardSerialNo;
          return {
            id: 'card-1',
            cardSerialNo: d.cardSerialNo,
            qrValue: 'qr-1',
            status: 'ACTIVE',
          };
        },
      },
      sequences: { resolveCode },
      audit: { record: async () => undefined },
      workforceExits: { coversSite: async () => false },
    } as unknown as LabourRepos;

    const uow: LabourUnitOfWork = {
      run: async (fn) => fn(repos),
      read: async (fn) => fn(repos),
    };
    const svc = new LabourService(uow, async () => ['LABOUR_RECORD_CREATE']);
    const res = await svc.registerLabour(actor, COMPANY_ID, {
      siteId: SITE_ID,
      departmentId: DEPT_ID,
      source: 'INDIVIDUAL',
      displayName: 'Raju Kumar',
      joiningDate: '2026-12-01',
      idempotencyKey: 'reg-once-1',
    });

    expect(resolveCode).toHaveBeenCalledTimes(1);
    expect(res.employee.employeeCode).toBe('LAB-00042');
    expect(createdCardSerial).toBe('LAB-00042');
  });

  it('issueCard rejects issuing a QR card to an inactive worker or ended engagement', async () => {
    const makeSvc = (empStatus: string, engStatus: string) => {
      const repos = {
        employees: {
          findById: async () => ({
            id: EMP_ID,
            companyId: COMPANY_ID,
            employeeCode: 'LAB-1',
            displayName: 'Ended Worker',
            status: empStatus,
            version: 0,
          }),
          findByPrincipal: async () => ({ id: 'caller-emp' }),
          listActiveScopeIds: async () => ({ projectIds: [PROJECT_ID], siteIds: [SITE_ID], companyWide: false }),
        },
        access: {
          hasRoleAssignment: async () => false,
          listAssignedProjectIds: async () => [],
          listAssignedSiteIds: async () => [SITE_ID],
        },
        engagements: {
          findCurrentForEmployee: async () => ({
            id: 'eng-1',
            companyId: COMPANY_ID,
            employeeId: EMP_ID,
            projectId: PROJECT_ID,
            scopeType: 'SITE',
          siteId: SITE_ID,
            status: engStatus,
          }),
        },
        cards: { findActiveForEmployee: async () => null },
        audit: { record: async () => undefined },
      } as unknown as LabourRepos;
      const uow: LabourUnitOfWork = {
        run: async (fn) => fn(repos),
        read: async (fn) => fn(repos),
      };
      return new LabourService(uow, async () => ['LABOUR_CARD_ISSUE']);
    };

    await expect(makeSvc('INACTIVE', 'ACTIVE').issueCard(actor, COMPANY_ID, EMP_ID, {})).rejects.toThrow(
      LabourValidationError,
    );
    await expect(makeSvc('ACTIVE', 'ENDED').issueCard(actor, COMPANY_ID, EMP_ID, {})).rejects.toThrow(
      LabourValidationError,
    );
  });
});
