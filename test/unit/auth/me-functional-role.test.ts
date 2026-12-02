import { describe, it, expect } from 'vitest';
import { AuthService } from '../../../src/modules/auth/service.js';
import type { AuthUnitOfWork, FullPrincipalDetails } from '../../../src/modules/auth/repository.js';
import type { TokenService } from '../../../src/modules/auth/tokens.js';

function makeService(record: FullPrincipalDetails): AuthService {
  const uow: AuthUnitOfWork = {
    run: (fn) =>
      fn({
        principals: {
          findByLoginId: async () => null,
          findById: async () => null,
          updatePassword: async () => undefined,
          findFullProfile: async () => record,
        },
        sessions: {} as never,
        refreshTokens: {} as never,
        audit: {
          record: async () => undefined,
        },
      }),
  };

  return new AuthService(uow, {} as TokenService, {
    accessTokenTtlS: 900,
    refreshTokenTtlS: 3600,
  });
}

function baseProfile(overrides: Partial<FullPrincipalDetails> = {}): FullPrincipalDetails {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    loginId: 'worker@sarjan.test',
    loginIdType: 'EMAIL',
    type: 'USER',
    passwordHash: 'hash',
    version: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    status: 'ACTIVE',
    employees: [
      {
        id: '00000000-0000-4000-8000-000000000002',
        companyId: '00000000-0000-4000-8000-000000000003',
        employeeCode: 'EMP-001',
        displayName: 'Test Worker',
        designation: 'Safety Officer',
        tradeCategory: null,
        joiningDate: null,
        contactPhone: null,
        contactEmail: null,
        status: 'ACTIVE',
        company: {
          id: '00000000-0000-4000-8000-000000000003',
          code: 'SARJAN',
          name: 'Sarjan',
          isPlatform: false,
        },
        memberships: [
          {
            id: '00000000-0000-4000-8000-000000000010',
            departmentId: '00000000-0000-4000-8000-000000000004',
            isPrimary: true,
            department: {
              id: '00000000-0000-4000-8000-000000000004',
              code: 'SAF',
              name: 'Safety',
              category: 'SAFETY',
              categoryLabel: null,
              scopeType: 'SITE',
              projectId: '00000000-0000-4000-8000-000000000005',
              siteId: '00000000-0000-4000-8000-000000000006',
              baseHeadOfficeId: null,
              baseHeadOffice: null,
            },
          },
        ],
      },
    ],
    roleAssignments: [
      {
        id: '00000000-0000-4000-8000-000000000007',
        roleId: '00000000-0000-4000-8000-000000000011',
        companyId: '00000000-0000-4000-8000-000000000003',
        scopeType: 'COMPANY',
        headOfficeId: null,
        projectId: null,
        siteId: null,
        effectiveFrom: null,
        effectiveTo: null,
        role: {
          id: '00000000-0000-4000-8000-000000000011',
          key: 'EMPLOYEE',
          name: 'Employee',
          permissions: [],
        },
        headOffice: null,
        project: null,
        site: null,
      },
    ],
    ...overrides,
  };
}

describe('/auth/me functional role descriptors', () => {
  it('exposes SAFETY category and designation for a Safety Officer with EMPLOYEE role', async () => {
    const svc = makeService(baseProfile());
    const me = await svc.getMe('00000000-0000-4000-8000-000000000001');
    expect(me.role).toBe('EMPLOYEE');
    expect(me.roleName).toBe('Safety Officer');
    expect(me.functionalCategory).toBe('SAFETY');
    expect(me.functionalRoleKey).toBe('SAFETY');
    expect(me.primaryDepartment?.category).toBe('SAFETY');
    expect(me.primaryDepartment?.scopeType).toBe('SITE');
  });

  it('falls back to category label when designation is null (MACHINERY)', async () => {
    const profile = baseProfile();
    const emp = profile.employees[0];
    const membership = emp?.memberships[0];
    if (!emp || !membership) throw new Error('invalid fixture');
    emp.designation = null;
    membership.department.category = 'MACHINERY';
    membership.department.name = 'Heavy Machinery';
    const svc = makeService(profile);
    const me = await svc.getMe('00000000-0000-4000-8000-000000000001');
    expect(me.functionalCategory).toBe('MACHINERY');
    expect(me.functionalRoleKey).toBe('MACHINERY');
    expect(me.roleName).toBe('Machinery');
  });

  it('uses categoryLabel for CUSTOM department when designation is null', async () => {
    const profile = baseProfile();
    const emp = profile.employees[0];
    const membership = emp?.memberships[0];
    if (!emp || !membership) throw new Error('invalid fixture');
    emp.designation = null;
    membership.department.category = 'CUSTOM';
    membership.department.categoryLabel = 'Rigger Crew';
    const svc = makeService(profile);
    const me = await svc.getMe('00000000-0000-4000-8000-000000000001');
    expect(me.functionalCategory).toBe('CUSTOM');
    expect(me.roleName).toBe('Rigger Crew');
  });

  it('preserves specialized system role for PROJECT_INCHARGE while still exposing functionalCategory', async () => {
    const profile = baseProfile();
    const membership = profile.employees[0]?.memberships[0];
    const assignment = profile.roleAssignments[0];
    if (!membership || !assignment) throw new Error('invalid fixture');
    membership.department.category = 'OPERATIONS';
    assignment.role = {
      id: '00000000-0000-4000-8000-000000000012',
      key: 'PROJECT_INCHARGE',
      name: 'Project Incharge',
      permissions: [],
    };
    const svc = makeService(profile);
    const me = await svc.getMe('00000000-0000-4000-8000-000000000001');
    expect(me.role).toBe('PROJECT_INCHARGE');
    expect(me.roleName).toBe('Project Incharge');
    expect(me.functionalRoleKey).toBe('PROJECT_INCHARGE');
    expect(me.functionalCategory).toBe('OPERATIONS');
  });
});
