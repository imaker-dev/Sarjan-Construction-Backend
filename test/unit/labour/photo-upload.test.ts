import { describe, it, expect } from 'vitest';
import { Readable } from 'node:stream';
import { LabourService } from '../../../src/modules/labour/service.js';
import {
  LabourEntityNotFoundError,
  LabourValidationError,
} from '../../../src/modules/labour/errors.js';
import { ForbiddenError, UnauthorizedError } from '../../../src/common/errors/app-error.js';
import {
  buildSignedLabourPhotoUrl,
  verifySignedLabourPhotoUrl,
} from '../../../src/modules/labour/photo-url.js';
import type { LabourRepos, LabourUnitOfWork } from '../../../src/modules/labour/types.js';

const COMPANY_ID = '11111111-1111-4111-8111-111111111111';
const PROJECT_ID = '22222222-2222-4222-8222-222222222222';
const SITE_ID = '33333333-3333-4333-8333-333333333333';
const EMP_ID = '44444444-4444-4444-8444-444444444444';
const ACTOR_ID = '55555555-5555-4555-8555-555555555555';
const DOC_ID = '66666666-6666-4666-8666-666666666666';

function makeStubUow(): LabourUnitOfWork {
  const repos: LabourRepos = {
    sites: { findById: async () => null },
    departments: { findById: async () => null },
    contractors: {
      create: async () => {
        throw new Error('unused');
      },
      findById: async () => null,
      list: async () => ({ items: [], nextCursor: null }),
      updateIfVersion: async () => null,
    },
    employees: {
      create: async () => {
        throw new Error('unused');
      },
      findById: async () => ({
        id: EMP_ID,
        companyId: COMPANY_ID,
        employeeCode: 'LAB-1',
        displayName: 'Worker',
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
      attachPhotoDocument: async () => ({ id: 'emp-doc-1' }),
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
      create: async () => ({ id: 'mem-1' }),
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
      findCurrentForEmployee: async () => ({
        id: 'eng-1',
        companyId: COMPANY_ID,
        employeeId: EMP_ID,
        projectId: PROJECT_ID,
        siteId: SITE_ID,
        departmentId: null,
        source: 'INDIVIDUAL',
        contractorId: null,
        skillCategory: 'SKILLED',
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
        status: 'ACTIVE',
        fitnessStatus: null,
        fitnessUntil: null,
        safetyInductionAt: null,
        ppeIssuedAt: null,
        version: 0,
        idempotencyKey: null,
        createdByPrincipalId: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
      listForEmployee: async () => ({ items: [], nextCursor: null }),
      countActiveForEmployee: async () => 1,
      updateIfVersion: async () => null,
      list: async () => ({ items: [], nextCursor: null }),
    },
    profiles: {
      upsert: async () => {
        throw new Error('unused');
      },
      findForEmployee: async () => null,
    },
    companies: {
      findById: async () => null,
    },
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
    cardCounter: {
      allocate: async () => 1n,
    },
    workforceExits: {} as never,
    audit: {
      record: async () => undefined,
    },
  };
  return {
    run: (fn) => fn(repos),
    read: (fn) => fn(repos),
  };
}

const actor = { actorId: ACTOR_ID, actorType: 'USER' as const };

describe('LabourService.uploadLabourPhoto', () => {
  it('uploads JPEG photo when actor has LABOUR_RECORD_CREATE within site scope', async () => {
    const svc = new LabourService(
      makeStubUow(),
      async () => ['LABOUR_RECORD_CREATE'],
      undefined,
      async () => ({
        id: DOC_ID,
        originalFileName: 'photo.jpg',
        contentType: 'image/jpeg',
        sizeBytes: 128,
      }),
    );
    const res = await svc.uploadLabourPhoto(actor, COMPANY_ID, EMP_ID, {
      body: Buffer.from('fake-jpeg'),
      fileName: 'photo.jpg',
      declaredContentType: 'image/jpeg',
    });
    expect(res).toEqual({
      employeeId: EMP_ID,
      employeeDocumentId: 'emp-doc-1',
      documentId: DOC_ID,
      fileName: 'photo.jpg',
      contentType: 'image/jpeg',
      sizeBytes: 128,
    });
  });

  it('rejects non-image MIME types', async () => {
    const svc = new LabourService(makeStubUow(), async () => ['LABOUR_RECORD_CREATE']);
    await expect(
      svc.uploadLabourPhoto(actor, COMPANY_ID, EMP_ID, {
        body: Buffer.from('pdf-bytes'),
        fileName: 'doc.pdf',
        declaredContentType: 'application/pdf',
      }),
    ).rejects.toThrow(LabourValidationError);
  });

  it('allows SITE_ENGINEER role to upload and view photo within site scope without explicit photo op', async () => {
    const baseUow = makeStubUow();
    const uow: LabourUnitOfWork = {
      run: (fn) =>
        baseUow.run((repos) =>
          fn({
            ...repos,
            employees: { ...repos.employees, findPhotoDocumentId: async () => DOC_ID },
            access: {
              ...repos.access,
              hasRoleAssignment: async (_c, _p, roleKeys) => roleKeys.includes('SITE_ENGINEER'),
            },
          }),
        ),
      read: (fn) =>
        baseUow.read((repos) =>
          fn({
            ...repos,
            employees: { ...repos.employees, findPhotoDocumentId: async () => DOC_ID },
            access: {
              ...repos.access,
              hasRoleAssignment: async (_c, _p, roleKeys) => roleKeys.includes('SITE_ENGINEER'),
            },
          }),
        ),
    };
    const svc = new LabourService(
      uow,
      async () => [],
      undefined,
      async () => ({
        id: DOC_ID,
        originalFileName: 'se-photo.jpg',
        contentType: 'image/jpeg',
        sizeBytes: 256,
      }),
      async () => ({
        contentType: 'image/jpeg',
        fileName: 'se-photo.jpg',
        stream: Readable.from(Buffer.from('img')),
      }),
    );

    const uploaded = await svc.uploadLabourPhoto(actor, COMPANY_ID, EMP_ID, {
      body: Buffer.from('fake-jpeg'),
      fileName: 'se-photo.jpg',
      declaredContentType: 'image/jpeg',
    });
    expect(uploaded.documentId).toBe(DOC_ID);

    const photo = await svc.getLabourPhoto(actor, COMPANY_ID, EMP_ID);
    expect(photo.fileName).toBe('se-photo.jpg');
  });

  it('resolves SITE_ENGINEER scope from SITE RoleAssignment even without DepartmentMembership siteIds', async () => {
    const baseUow = makeStubUow();
    const uow: LabourUnitOfWork = {
      run: baseUow.run,
      read: (fn) =>
        baseUow.read((repos) =>
          fn({
            ...repos,
            employees: {
              ...repos.employees,
              listActiveScopeIds: async () => ({ projectIds: [], siteIds: [] }),
            },
            access: {
              ...repos.access,
              hasRoleAssignment: async (_c, _p, roleKeys) => roleKeys.includes('SITE_ENGINEER'),
              listAssignedSiteIds: async () => [SITE_ID],
            },
          }),
        ),
    };
    const svc = new LabourService(
      uow,
      async () => [],
      undefined,
      async () => ({
        id: DOC_ID,
        originalFileName: 'se-role-scope.jpg',
        contentType: 'image/jpeg',
        sizeBytes: 256,
      }),
    );

    const uploaded = await svc.uploadLabourPhoto(actor, COMPANY_ID, EMP_ID, {
      body: Buffer.from('fake-jpeg'),
      fileName: 'se-role-scope.jpg',
      declaredContentType: 'image/jpeg',
    });
    expect(uploaded.documentId).toBe(DOC_ID);
  });

  it('rejects callers without LABOUR_RECORD_CREATE or EMPLOYEE_PROFILE_UPDATE', async () => {
    const svc = new LabourService(
      makeStubUow(),
      async () => ['EMPLOYEE_DIRECTORY_VIEW'],
      undefined,
      async () => ({
        id: DOC_ID,
        originalFileName: 'photo.jpg',
        contentType: 'image/jpeg',
        sizeBytes: 128,
      }),
    );
    await expect(
      svc.uploadLabourPhoto(actor, COMPANY_ID, EMP_ID, {
        body: Buffer.from('fake-jpeg'),
        fileName: 'photo.jpg',
        declaredContentType: 'image/jpeg',
      }),
    ).rejects.toThrow(ForbiddenError);
  });
});

describe('Labour profile photo URLs and stream', () => {
  it('includes photoDocumentId and photoUrl in listLabours, getLabour, card, and scan responses', async () => {
    const baseUow = makeStubUow();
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
    const cardRow = {
      id: 'card-1',
      companyId: COMPANY_ID,
      employeeId: EMP_ID,
      cardSerialNo: 'LAB-00001',
      qrValue: 'qr-secret-1',
      status: 'ACTIVE' as const,
      issuedAt: new Date(),
      issuedByPrincipalId: ACTOR_ID,
      revokedAt: null,
      revokeReason: null,
      replacedByCardId: null,
      version: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const uow: LabourUnitOfWork = {
      run: (fn) =>
        baseUow.run((repos) =>
          fn({
            ...repos,
            employees: {
              ...repos.employees,
              findPhotoDocumentId: async () => DOC_ID,
              findPhotoDocumentIds: async () => new Map([[EMP_ID, DOC_ID]]),
            },
            engagements: {
              ...repos.engagements,
              list: async () => ({ items: [engagementRow], nextCursor: null }),
              listForEmployee: async () => ({ items: [engagementRow], nextCursor: null }),
            },
            cards: {
              ...repos.cards,
              findActiveForEmployee: async () => cardRow,
              findByQrValue: async () => cardRow,
              create: async () => cardRow,
              updateIfVersion: async () => cardRow,
            },
          }),
        ),
      read: (fn) =>
        baseUow.read((repos) =>
          fn({
            ...repos,
            employees: {
              ...repos.employees,
              findPhotoDocumentId: async () => DOC_ID,
              findPhotoDocumentIds: async () => new Map([[EMP_ID, DOC_ID]]),
            },
            engagements: {
              ...repos.engagements,
              list: async () => ({ items: [engagementRow], nextCursor: null }),
              listForEmployee: async () => ({ items: [engagementRow], nextCursor: null }),
            },
            cards: {
              ...repos.cards,
              findActiveForEmployee: async () => cardRow,
              findByQrValue: async () => cardRow,
            },
          }),
        ),
    };

    const svc = new LabourService(
      uow,
      async () => [
        'EMPLOYEE_DIRECTORY_VIEW',
        'LABOUR_CARD_ISSUE',
        'LABOUR_QR_SCAN',
        'LABOUR_ATTENDANCE_MARK',
      ],
      undefined,
      undefined,
      async () => ({
        contentType: 'image/jpeg',
        fileName: 'worker.jpg',
        stream: Readable.from(Buffer.from('img')),
      }),
    );

    const expectedUrl = `/api/v1/labours/${EMP_ID}/photo`;

    const listRes = await svc.listLabours(actor, COMPANY_ID, { limit: 20 });
    expect(listRes.items[0]?.photoDocumentId).toBe(DOC_ID);
    expect(listRes.items[0]?.photoUrl).toBe(expectedUrl);

    const detailRes = await svc.getLabour(actor, COMPANY_ID, EMP_ID);
    expect(detailRes.employee.photoDocumentId).toBe(DOC_ID);
    expect(detailRes.employee.photoUrl).toBe(expectedUrl);
    expect(detailRes.card?.photoDocumentId).toBe(DOC_ID);
    expect(detailRes.card?.photoUrl).toBe(expectedUrl);

    const cardStateRes = await svc.getCardState(actor, COMPANY_ID, EMP_ID);
    expect(cardStateRes.photoDocumentId).toBe(DOC_ID);
    expect(cardStateRes.photoUrl).toBe(expectedUrl);

    const issueRes = await svc.issueCard(actor, COMPANY_ID, EMP_ID, {});
    expect(issueRes.card.photoDocumentId).toBe(DOC_ID);
    expect(issueRes.card.photoUrl).toBe(expectedUrl);

    const scanRes = await svc.scanQr(actor, COMPANY_ID, { qrValue: 'qr-secret-1' });
    expect(scanRes.photoDocumentId).toBe(DOC_ID);
    expect(scanRes.photoUrl).toBe(expectedUrl);

    const streamRes = await svc.getLabourPhoto(actor, COMPANY_ID, EMP_ID);
    expect(streamRes.contentType).toBe('image/jpeg');
    expect(streamRes.fileName).toBe('worker.jpg');
  });

  it('throws LabourEntityNotFoundError when worker has no photo', async () => {
    const svc = new LabourService(makeStubUow(), async () => ['EMPLOYEE_DIRECTORY_VIEW']);
    await expect(svc.getLabourPhoto(actor, COMPANY_ID, EMP_ID)).rejects.toThrow(
      LabourEntityNotFoundError,
    );
  });

  it('signs and verifies short-lived photo URLs and streams via getSignedLabourPhoto', async () => {
    const secret = 'test-signing-secret';
    const baseUrl = 'http://localhost:3050';
    const signedUrl = buildSignedLabourPhotoUrl(
      { baseUrl, secret, ttlSeconds: 900 },
      { companyId: COMPANY_ID, employeeId: EMP_ID, documentId: DOC_ID, nowSeconds: 1000 },
    );
    const parsed = new URL(signedUrl);
    expect(`${parsed.origin}${parsed.pathname}`).toBe(
      `http://localhost:3050/api/v1/labours/${EMP_ID}/photo`,
    );
    const params = {
      companyId: parsed.searchParams.get('companyId') ?? '',
      employeeId: EMP_ID,
      documentId: parsed.searchParams.get('doc') ?? '',
      exp: Number(parsed.searchParams.get('exp') ?? ''),
      sig: parsed.searchParams.get('sig') ?? '',
    };
    expect(verifySignedLabourPhotoUrl(secret, params, 1500)).toBe(true);
    expect(verifySignedLabourPhotoUrl(secret, params, 1901)).toBe(false);
    expect(verifySignedLabourPhotoUrl(secret, { ...params, employeeId: 'other' }, 1500)).toBe(
      false,
    );

    const svc = new LabourService(
      makeStubUow(),
      async () => [],
      undefined,
      undefined,
      async () => ({
        contentType: 'image/jpeg',
        fileName: 'signed.jpg',
        stream: Readable.from(Buffer.from('img')),
      }),
      (p) => buildSignedLabourPhotoUrl({ baseUrl, secret }, p),
      (p) => verifySignedLabourPhotoUrl(secret, p),
    );

    const validStream = await svc.getSignedLabourPhoto({
      ...params,
      exp: Math.floor(Date.now() / 1000) + 60,
      sig: new URL(
        buildSignedLabourPhotoUrl({ baseUrl, secret, ttlSeconds: 60 }, {
          companyId: COMPANY_ID,
          employeeId: EMP_ID,
          documentId: DOC_ID,
        }),
      ).searchParams.get('sig') ?? '',
    });
    expect(validStream.fileName).toBe('signed.jpg');

    await expect(
      svc.getSignedLabourPhoto({ ...params, sig: 'tampered' }),
    ).rejects.toThrow(UnauthorizedError);
  });
});
