import { describe, it, expect, vi } from 'vitest';
import { LeaveService } from '../../../src/modules/leave/service.js';
import { MonthlyAttendanceReportService } from '../../../src/modules/attendance/monthly-report.js';
import { EmployeeAccessService } from '../../../src/modules/employee/access.js';
import { LabourService } from '../../../src/modules/labour/service.js';
import {
  buildSignedLabourDocumentUrl,
  buildSignedLabourPhotoUrl,
  verifySignedLabourPhotoUrl,
} from '../../../src/modules/labour/photo-url.js';
import { AccessDeniedError } from '../../../src/modules/access-control/errors.js';
import { ForbiddenError } from '../../../src/common/errors/app-error.js';
import type { LabourRepos, LabourUnitOfWork } from '../../../src/modules/labour/types.js';

const COMPANY = '11111111-1111-4111-8111-111111111111';
const SITE_A = '22222222-2222-4222-8222-222222222222';
const SITE_B = '33333333-3333-4333-8333-333333333333';
const PROJECT_A = '44444444-4444-4444-8444-444444444444';
const PROJECT_B = '55555555-5555-4555-8555-555555555555';
const HO_A = '66666666-6666-4666-8666-666666666666';
const HO_B = '77777777-7777-4777-8777-777777777777';
const EMP_A = '88888888-8888-4888-8888-888888888888';
const EMP_B = '99999999-9999-4999-8999-999999999999';
const CONTRACTOR_B = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DOC_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ACTOR_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

describe('Batch 1 P0 Security & Scope Leaks', () => {
  describe('1. LeaveService cross-site / cross-project leak', () => {
    const makeLeaveSvc = () => {
      const requestsList = vi.fn().mockResolvedValue([
        { id: 'req-a', companyId: COMPANY, employeeId: EMP_A, startDate: new Date('2026-12-01') },
      ]);
      const balancesList = vi.fn().mockResolvedValue([
        {
          id: 'bal-a',
          companyId: COMPANY,
          employeeId: EMP_A,
          leaveType: 'CASUAL',
          year: 2026,
          allocatedDays: 10,
          carriedOverDays: 0,
          usedDays: 0,
          pendingDays: 0,
        },
      ]);
      const repos = {
        employees: {
          findByPrincipal: vi.fn().mockResolvedValue({ id: EMP_A, companyId: COMPANY }),
          findById: vi.fn().mockResolvedValue({ id: EMP_B, companyId: COMPANY }),
        },
        departments: {
          findById: vi.fn().mockResolvedValue(null),
        },
        memberships: {
          findAtDate: vi.fn().mockResolvedValue({
            departmentId: 'dept-b',
            department: {
              id: 'dept-b',
              siteId: SITE_B,
              projectId: PROJECT_B,
              baseHeadOfficeId: HO_B,
            },
          }),
        },
        requests: { list: requestsList },
        balances: { list: balancesList },
      };
      const uow = {
        run: vi.fn(async (fn: (r: typeof repos) => Promise<unknown>) => fn(repos)),
      };
      // Caller has LEAVE_APPROVE at SITE_A ONLY, NOT at COMPANY and NOT at SITE_B.
      const access = {
        hasPermission: vi.fn(async (_p: string, perm: string, target: { scopeType: string; scopeId: string }) => {
          return perm === 'LEAVE_APPROVE' && target.scopeType === 'SITE' && target.scopeId === SITE_A;
        }),
        assertPermission: vi.fn(async (_p: string, perm: string, target: { scopeType: string; scopeId: string }) => {
          if (perm === 'LEAVE_APPROVE' && target.scopeType === 'SITE' && target.scopeId === SITE_A) return;
          throw new ForbiddenError('ACCESS_DENIED', 'denied');
        }),
        assertAnyScopePermission: vi.fn(async () => undefined),
      };
      return { service: new LeaveService(uow as never, access as never), requestsList, balancesList };
    };

    it('restricts unfiltered listRequests to caller own employee when approver is only site-scoped', async () => {
      const { service, requestsList } = makeLeaveSvc();
      await service.listRequests({ actorId: ACTOR_ID, actorType: 'USER' }, COMPANY, {});
      expect(requestsList).toHaveBeenCalledWith(
        COMPANY,
        expect.objectContaining({ employeeId: EMP_A }),
      );
    });

    it('denies listRequests for an out-of-scope siteId even when caller holds LEAVE_APPROVE at another site', async () => {
      const { service } = makeLeaveSvc();
      await expect(
        service.listRequests({ actorId: ACTOR_ID, actorType: 'USER' }, COMPANY, { siteId: SITE_B }),
      ).rejects.toThrow(ForbiddenError);
    });

    it('restricts unfiltered listBalances to caller own employee when approver is only site-scoped', async () => {
      const { service, balancesList } = makeLeaveSvc();
      await service.listBalances({ actorId: ACTOR_ID, actorType: 'USER' }, COMPANY, { year: 2026 });
      expect(balancesList).toHaveBeenCalledWith(
        COMPANY,
        expect.objectContaining({ employeeId: EMP_A }),
      );
    });

    it('denies listBalances for an out-of-scope siteId even when caller holds LEAVE_APPROVE at another site', async () => {
      const { service } = makeLeaveSvc();
      await expect(
        service.listBalances({ actorId: ACTOR_ID, actorType: 'USER' }, COMPANY, {
          siteId: SITE_B,
          year: 2026,
        }),
      ).rejects.toThrow(ForbiddenError);
    });
  });

  describe('2. MonthlyAttendanceReportService cross-HO leak', () => {
    it('does not treat HEAD_OFFICE ATTENDANCE_READ as company-wide access', async () => {
      const prisma = {
        headOffice: {
          findMany: vi.fn().mockResolvedValue([{ id: HO_A }, { id: HO_B }]),
          findFirst: vi.fn().mockResolvedValue({ timezone: 'Asia/Kolkata' }),
        },
        employee: {
          findMany: vi.fn().mockResolvedValue([
            {
              id: EMP_B,
              employeeCode: 'EMP-B',
              displayName: 'Bob HO-B',
              designation: 'Staff',
              joiningDate: null,
              labourProfile: null,
              memberships: [
                {
                  departmentId: 'dept-b',
                  department: {
                    id: 'dept-b',
                    name: 'Admin B',
                    siteId: null,
                    site: null,
                    projectId: null,
                    project: null,
                    baseHeadOfficeId: HO_B,
                  },
                },
              ],
            },
          ]),
        },
        attendanceSession: { findMany: vi.fn().mockResolvedValue([]) },
        leaveRequest: { findMany: vi.fn().mockResolvedValue([]) },
        holiday: { findMany: vi.fn().mockResolvedValue([]) },
        workSchedule: { findMany: vi.fn().mockResolvedValue([]) },
      };
      const authorizer = {
        hasPermission: vi.fn(
          async (_p: string, _perm: string, target: { scopeType: string; scopeId: string }) => {
            return target.scopeType === 'HEAD_OFFICE' && target.scopeId === HO_A;
          },
        ),
      };
      const svc = new MonthlyAttendanceReportService(prisma as never, authorizer as never);
      const res = await svc.getMonthlyReport(ACTOR_ID, COMPANY, { month: '2026-12' });
      expect(res.rows.map((r) => r.employeeId)).not.toContain(EMP_B);
    });
  });

  describe('3. EmployeeAccessService self-grant denial for admin roles', () => {
    it('blocks self-granting COMPANY_OWNER, HO_ADMIN, and FINANCE_MANAGER', async () => {
      for (const roleKey of ['COMPANY_OWNER', 'HO_ADMIN', 'FINANCE_MANAGER']) {
        const prisma = {
          $transaction: async <T>(fn: (tx: unknown) => Promise<T>) =>
            fn({
              employee: {
                findFirst: async () => ({
                  id: EMP_A,
                  companyId: COMPANY,
                  status: 'ACTIVE',
                  principalId: ACTOR_ID,
                }),
              },
            }),
        };
        const svc = new EmployeeAccessService(prisma as never);
        const scopeType = roleKey === 'HO_ADMIN' ? 'HEAD_OFFICE' : 'COMPANY';
        await expect(
          svc.grant({ actorId: ACTOR_ID, actorType: 'USER' }, COMPANY, {
            employeeId: EMP_A,
            roleKey,
            scopeType,
            scopeId: scopeType === 'HEAD_OFFICE' ? HO_A : COMPANY,
          }),
        ).rejects.toThrow(AccessDeniedError);
      }
    });
  });

  describe('4. Signed URL cross-endpoint replay prevention', () => {
    it('rejects a contractor document signature when verified as a labour photo', () => {
      const secret = 'test-secret-123';
      const url = buildSignedLabourDocumentUrl(
        { baseUrl: 'http://localhost:3050', secret, ttlSeconds: 600 },
        `/api/v1/labour-contractors/${CONTRACTOR_B}/documents/link-1`,
        {
          companyId: COMPANY,
          targetId: CONTRACTOR_B,
          documentId: DOC_ID,
          resource: 'CONTRACTOR_DOCUMENT',
          nowSeconds: 1000,
        },
      );
      const parsed = new URL(url);
      const sig = parsed.searchParams.get('sig') ?? '';
      const exp = Number(parsed.searchParams.get('exp') ?? '');

      expect(
        verifySignedLabourPhotoUrl(
          secret,
          {
            companyId: COMPANY,
            employeeId: CONTRACTOR_B,
            documentId: DOC_ID,
            exp,
            sig,
            resource: 'LABOUR_PHOTO',
          },
          1100,
        ),
      ).toBe(false);

      expect(
        verifySignedLabourPhotoUrl(
          secret,
          {
            companyId: COMPANY,
            employeeId: CONTRACTOR_B,
            documentId: DOC_ID,
            exp,
            sig,
            resource: 'CONTRACTOR_DOCUMENT',
          },
          1100,
        ),
      ).toBe(true);

      const photoUrl = buildSignedLabourPhotoUrl(
        { baseUrl: 'http://localhost:3050', secret, ttlSeconds: 600 },
        { companyId: COMPANY, employeeId: EMP_A, documentId: DOC_ID, nowSeconds: 1000 },
      );
      const p2 = new URL(photoUrl);
      expect(
        verifySignedLabourPhotoUrl(
          secret,
          {
            companyId: COMPANY,
            employeeId: EMP_A,
            documentId: DOC_ID,
            exp: Number(p2.searchParams.get('exp')),
            sig: p2.searchParams.get('sig') ?? '',
            resource: 'LABOUR_DOCUMENT',
          },
          1100,
        ),
      ).toBe(false);

      // MEDIA & COMPANY_LOGO round-trip and stay isolated from each other
      const mediaUrl = buildSignedLabourDocumentUrl(
        { baseUrl: 'http://localhost:3050', secret, ttlSeconds: 600 },
        `/api/v1/media/${DOC_ID}`,
        { companyId: COMPANY, targetId: DOC_ID, documentId: DOC_ID, nowSeconds: 1000 },
      );
      const pm = new URL(mediaUrl);
      const mediaParams = {
        companyId: COMPANY,
        employeeId: DOC_ID,
        documentId: DOC_ID,
        exp: Number(pm.searchParams.get('exp')),
        sig: pm.searchParams.get('sig') ?? '',
      };
      expect(verifySignedLabourPhotoUrl(secret, { ...mediaParams, resource: 'MEDIA' }, 1100)).toBe(true);
      expect(verifySignedLabourPhotoUrl(secret, { ...mediaParams, resource: 'LABOUR_PHOTO' }, 1100)).toBe(false);

      const logoUrl = buildSignedLabourDocumentUrl(
        { baseUrl: 'http://localhost:3050', secret, ttlSeconds: 600 },
        '/api/v1/org/company/logo',
        { companyId: COMPANY, targetId: COMPANY, documentId: DOC_ID, nowSeconds: 1000 },
      );
      const pl = new URL(logoUrl);
      const logoParams = {
        companyId: COMPANY,
        employeeId: COMPANY,
        documentId: DOC_ID,
        exp: Number(pl.searchParams.get('exp')),
        sig: pl.searchParams.get('sig') ?? '',
      };
      expect(verifySignedLabourPhotoUrl(secret, { ...logoParams, resource: 'COMPANY_LOGO' }, 1100)).toBe(true);
      expect(verifySignedLabourPhotoUrl(secret, { ...logoParams, resource: 'MEDIA' }, 1100)).toBe(false);
    });
  });

  describe('5. Labour contractor scope & patchLabour PII redaction', () => {
    const makeLabourSvc = (ops: string[]) => {
      const repos = {
        sites: { findById: async () => null },
        departments: { findById: async () => null },
        contractors: {
          create: async () => {
            throw new Error('unused');
          },
          findById: async () => ({
            id: CONTRACTOR_B,
            companyId: COMPANY,
            code: 'CON-B',
            name: 'Contractor B',
            type: 'CONTRACTOR',
            status: 'ACTIVE',
            siteIds: [SITE_B],
            version: 0,
          }),
          list: async () => ({
            items: [
              {
                id: CONTRACTOR_B,
                companyId: COMPANY,
                code: 'CON-B',
                name: 'Contractor B',
                type: 'CONTRACTOR',
                status: 'ACTIVE',
                siteIds: [SITE_B],
                version: 0,
              },
            ],
            nextCursor: null,
          }),
          updateIfVersion: async () => null,
          listDocuments: async () => [],
          findDocumentById: async () => null,
        },
        employees: {
          create: async () => {
            throw new Error('unused');
          },
          findById: async () => ({
            id: EMP_A,
            companyId: COMPANY,
            employeeCode: 'LAB-1',
            displayName: 'Worker A',
            status: 'ACTIVE',
            tradeCategory: null,
            designation: null,
            joiningDate: null,
            contactPhone: '9999999999',
            contactEmail: null,
            emergencyContactName: 'Secret Contact',
            emergencyContactPhone: '8888888888',
            version: 1,
          }),
          findByPrincipal: async () => ({ id: EMP_A }),
          existsActive: async () => true,
          searchLookup: async () => [],
          listActiveScopeIds: async () => ({ projectIds: [PROJECT_A], siteIds: [SITE_A], companyWide: false }),
          listActiveScopeIdsForEmployees: async () => new Map(),
          updateIfVersion: async () => true,
        },
        access: {
          hasRoleAssignment: async () => false,
          listAssignedProjectIds: async () => [],
          listAssignedSiteIds: async () => [SITE_A],
          findSitePiEmployeeId: async () => null,
        },
        memberships: {
          hasActive: async () => true,
          hasAnyActivePrimary: async () => false,
          create: async () => ({ id: 'mem-1' }),
          endActiveAtSite: async () => [],
          endActiveInDept: async () => null,
        },
        engagements: {
          findCurrentForEmployee: async () => ({
            id: 'eng-1',
            companyId: COMPANY,
            employeeId: EMP_A,
            siteId: SITE_A,
            projectId: PROJECT_A,
            status: 'ACTIVE',
          }),
        },
        audit: { record: async () => undefined },
      } as unknown as LabourRepos;
      const uow: LabourUnitOfWork = {
        run: async (fn) => fn(repos),
        read: async (fn) => fn(repos),
      };
      return new LabourService(uow, async () => ops);
    };

    it('denies site-A scoped user from reading a contractor bound only to site-B', async () => {
      const svc = makeLabourSvc(['LABOUR_DIRECTORY_VIEW', 'LABOUR_RECORD_CREATE']);
      await expect(
        svc.getContractor({ actorId: ACTOR_ID, actorType: 'USER' }, COMPANY, CONTRACTOR_B),
      ).rejects.toThrow(ForbiddenError);
    });

    it('redacts emergencyContactName/Phone from patchLabour response when caller lacks OP_LABOUR_SENSITIVE_VIEW', async () => {
      const svc = makeLabourSvc(['EMPLOYEE_PROFILE_UPDATE']);
      const updated = await svc.patchLabour(
        { actorId: ACTOR_ID, actorType: 'USER' },
        COMPANY,
        EMP_A,
        { displayName: 'Worker A Updated', expectedVersion: 0 },
      );
      expect(updated?.emergencyContactName).toBeUndefined();
      expect(updated?.emergencyContactPhone).toBeUndefined();
    });
  });
});
