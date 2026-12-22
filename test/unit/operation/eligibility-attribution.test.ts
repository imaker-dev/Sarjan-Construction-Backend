import { describe, it, expect } from 'vitest';
import { verifyBasisAtUseTime } from '../../../src/modules/operation/eligibility.js';

// Unit tests for the pure use-time eligibility verification. Relationship
// attribution (sourceId) is the hardening behavior under test: a grant must
// die with the exact relationship that justified it — switching to a
// different membership or project must NOT keep it alive. Complements the
// integration suites that exercise the same logic through real PostgreSQL.

const target = { id: 'dept-target', scopeType: 'SITE', projectId: null, siteId: 'site-1' };

const membershipAt = (departmentId: string, siteId: string | null, status = 'ACTIVE') => ({
  departmentId,
  department: { id: departmentId, status, siteId },
});

describe('verifyBasisAtUseTime — MEMBER_TARGET_DEPT', () => {
  it('holds while membership at the target department is active', () => {
    expect(
      verifyBasisAtUseTime(
        'MEMBER_TARGET_DEPT',
        target,
        [membershipAt('dept-target', 'site-1')],
        null,
        [],
        'dept-target',
      ),
    ).toBe(true);
  });

  it('dies when the membership ends (membership list no longer contains the target)', () => {
    expect(verifyBasisAtUseTime('MEMBER_TARGET_DEPT', target, [], null, [], 'dept-target')).toBe(
      false,
    );
  });
});

describe('verifyBasisAtUseTime — LEADERSHIP_COVERAGE attribution-strict', () => {
  it('holds while the SAME project is held and still covering', () => {
    expect(
      verifyBasisAtUseTime('LEADERSHIP_COVERAGE', target, [], 'proj-a', ['proj-a'], 'proj-a'),
    ).toBe(true);
  });

  it('dies when leadership switches to a DIFFERENT project — even if the new project covers the department', () => {
    // The row was stamped with sourceId proj-a. The employee lost proj-a but
    // gained proj-b, and the department is now covered by proj-b. Attribution-
    // strict semantics: the original relationship is gone — the grant dies.
    expect(
      verifyBasisAtUseTime('LEADERSHIP_COVERAGE', target, [], 'proj-b', ['proj-b'], 'proj-a'),
    ).toBe(false);
  });

  it('dies when leadership ends entirely', () => {
    expect(verifyBasisAtUseTime('LEADERSHIP_COVERAGE', target, [], 'proj-a', [], 'proj-a')).toBe(
      false,
    );
  });

  it('dies when the department is no longer covered by any project', () => {
    expect(
      verifyBasisAtUseTime('LEADERSHIP_COVERAGE', target, [], null, ['proj-a'], 'proj-a'),
    ).toBe(false);
  });

  it('legacy rows (sourceId null) verify at basis-kind level — any held covering project suffices', () => {
    expect(
      verifyBasisAtUseTime('LEADERSHIP_COVERAGE', target, [], 'proj-b', ['proj-b'], null),
    ).toBe(true);
  });
});

describe('verifyBasisAtUseTime — CROSS_DEPT_SITE_MEMBERSHIP attribution-strict', () => {
  it('holds while membership at the exact backing department is active', () => {
    expect(
      verifyBasisAtUseTime(
        'CROSS_DEPT_SITE_MEMBERSHIP',
        target,
        [membershipAt('dept-backing', 'site-1')],
        null,
        [],
        'dept-backing',
      ),
    ).toBe(true);
  });

  it('dies when the employee switches to a DIFFERENT department of the same site — relationship switching does not preserve the grant', () => {
    // Membership moved from dept-backing to dept-other (same site). The
    // stamped attribution names dept-backing; that exact relationship no
    // longer exists, so the grant must not survive.
    expect(
      verifyBasisAtUseTime(
        'CROSS_DEPT_SITE_MEMBERSHIP',
        target,
        [membershipAt('dept-other', 'site-1')],
        null,
        [],
        'dept-backing',
      ),
    ).toBe(false);
  });

  it('dies when the backing department is deactivated', () => {
    expect(
      verifyBasisAtUseTime(
        'CROSS_DEPT_SITE_MEMBERSHIP',
        target,
        [membershipAt('dept-backing', 'site-1', 'INACTIVE')],
        null,
        [],
        'dept-backing',
      ),
    ).toBe(false);
  });

  it('dies for non-SITE targets regardless of membership', () => {
    const companyTarget = { id: 'dept-x', scopeType: 'COMPANY', projectId: null, siteId: null };
    expect(
      verifyBasisAtUseTime(
        'CROSS_DEPT_SITE_MEMBERSHIP',
        companyTarget,
        [membershipAt('dept-backing', 'site-1')],
        null,
        [],
        'dept-backing',
      ),
    ).toBe(false);
  });

  it('legacy rows (sourceId null) accept any active same-site membership', () => {
    expect(
      verifyBasisAtUseTime(
        'CROSS_DEPT_SITE_MEMBERSHIP',
        target,
        [membershipAt('dept-other', 'site-1')],
        null,
        [],
        null,
      ),
    ).toBe(true);
  });

  it('never counts membership AT the target department itself as cross-department backing', () => {
    expect(
      verifyBasisAtUseTime(
        'CROSS_DEPT_SITE_MEMBERSHIP',
        target,
        [membershipAt('dept-target', 'site-1')],
        null,
        [],
        null,
      ),
    ).toBe(false);
  });
});
