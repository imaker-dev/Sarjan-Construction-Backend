import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { LabourValidationError } from '../../../src/modules/labour/errors.js';
import { LabourService } from '../../../src/modules/labour/service.js';
import type {
  AttachedDocumentRecord,
  LabourRepos,
  LabourUnitOfWork,
} from '../../../src/modules/labour/types.js';

const COMPANY_ID = '11111111-1111-4111-8111-111111111111';
const PROJECT_ID = '22222222-2222-4222-8222-222222222222';
const SITE_ID = '33333333-3333-4333-8333-333333333333';
const EMP_ID = '44444444-4444-4444-8444-444444444444';
const ACTOR_ID = '55555555-5555-4555-8555-555555555555';
const DOC_ID = '66666666-6666-4666-8666-666666666666';
const CONTRACTOR_ID = '77777777-7777-4777-8777-777777777777';

const actor = { actorId: ACTOR_ID, actorType: 'USER' as const };

function makeDocUow() {
  const empDocs: AttachedDocumentRecord[] = [];
  const contractorDocs: AttachedDocumentRecord[] = [];
  const repos: LabourRepos = {
    sites: { findById: async () => null },
    departments: { findById: async () => null },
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
      attachDocument: async (_c, _e, data) => {
        const rec: AttachedDocumentRecord = {
          id: `emp-doc-${empDocs.length + 1}`,
          documentId: data.documentId,
          documentType: data.documentType,
          title: data.title,
          documentNumber: data.documentNumber ?? null,
          expiryDate: data.expiryDate ?? null,
          createdAt: new Date(),
        };
        empDocs.push(rec);
        return rec;
      },
      listDocuments: async () => empDocs,
      findDocumentById: async (_c, _e, id) => empDocs.find((d) => d.id === id) ?? null,
      updateIfVersion: async () => true,
    },
    access: {
      hasRoleAssignment: async (_c, _p, keys) => keys.includes('SITE_ENGINEER'),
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
    contractors: {
      create: async () => {
        throw new Error('unused');
      },
      findById: async () => ({ id: CONTRACTOR_ID, siteIds: [SITE_ID] }) as never,
      list: async () => ({ items: [], nextCursor: null }),
      updateIfVersion: async () => null,
      attachDocument: async (_c, _cid, data) => {
        const rec: AttachedDocumentRecord = {
          id: `con-doc-${contractorDocs.length + 1}`,
          documentId: data.documentId,
          documentType: data.documentType,
          title: data.title,
          documentNumber: data.documentNumber ?? null,
          expiryDate: data.expiryDate ?? null,
          createdAt: new Date(),
          verificationStatus: 'PENDING',
          rejectionReason: null,
          version: 0,
        };
        contractorDocs.push(rec);
        return rec;
      },
      listDocuments: async () => contractorDocs,
      findDocumentById: async (_c, _cid, id) => contractorDocs.find((d) => d.id === id) ?? null,
      verifyDocument: async (_c, _cid, id, expectedVersion, data) => {
        const rec = contractorDocs.find((d) => d.id === id);
        if (!rec) return null;
        if (expectedVersion !== undefined && (rec.version ?? 0) !== expectedVersion) return null;
        rec.verificationStatus = data.verificationStatus;
        rec.rejectionReason = data.rejectionReason;
        rec.version = (rec.version ?? 0) + 1;
        return rec;
      },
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
  };
  return {
    run: (fn) => fn(repos),
    read: (fn) => fn(repos),
  } satisfies LabourUnitOfWork;
}

describe('Mobile Labour & Contractor document upload, list, and stream', () => {
  it('allows SITE_ENGINEER to upload, list, and stream labour PDF/JPEG documents', async () => {
    const svc = new LabourService(
      makeDocUow(),
      async () => [],
      undefined,
      async (_a, _c, f) => ({
        id: DOC_ID,
        originalFileName: f.fileName,
        contentType: f.declaredContentType ?? 'application/pdf',
        sizeBytes: f.body.length,
      }),
      async () => ({
        contentType: 'application/pdf',
        fileName: 'aadhaar.pdf',
        stream: Readable.from(Buffer.from('%PDF-1.4')),
      }),
      undefined,
      undefined,
      (path) => `http://localhost:3050${path}?sig=ok`,
    );

    const uploaded = await svc.uploadLabourDocument(actor, COMPANY_ID, EMP_ID, {
      body: Buffer.from('%PDF-1.4'),
      fileName: 'aadhaar.pdf',
      declaredContentType: 'application/pdf',
      documentType: 'AADHAAR',
      title: 'Aadhaar Card',
      documentNumber: '1234-5678-9012',
    });
    expect(uploaded.documentType).toBe('AADHAAR');
    expect(uploaded.downloadUrl).toContain(`/api/v1/labours/${EMP_ID}/documents/${uploaded.id}`);

    const list = await svc.listLabourDocuments(actor, COMPANY_ID, EMP_ID);
    expect(list.items).toHaveLength(1);
    expect(list.items[0]?.documentType).toBe('AADHAAR');
    expect(list.items[0]?.isLatest).toBe(true);
    expect(list.history).toEqual([]);

    // Upload a newer AADHAAR and verify the older one moves to history[]
    await svc.uploadLabourDocument(actor, COMPANY_ID, EMP_ID, {
      body: Buffer.from('%PDF-1.4'),
      fileName: 'aadhaar-v2.pdf',
      declaredContentType: 'application/pdf',
      documentType: 'AADHAAR',
      title: 'Aadhaar Card v2',
    });
    const listAfterUpdate = await svc.listLabourDocuments(actor, COMPANY_ID, EMP_ID);
    expect(listAfterUpdate.items).toHaveLength(1);
    expect(listAfterUpdate.items[0]?.title).toBe('Aadhaar Card v2');
    expect(listAfterUpdate.items[0]?.isLatest).toBe(true);
    expect(listAfterUpdate.history).toHaveLength(1);
    expect(listAfterUpdate.history[0]?.title).toBe('Aadhaar Card');
    expect(listAfterUpdate.history[0]?.isLatest).toBe(false);

    const stream = await svc.getLabourDocumentStream(actor, COMPANY_ID, EMP_ID, uploaded.id);
    expect(stream.fileName).toBe('aadhaar.pdf');
  });

  it('allows SITE_ENGINEER to upload, list, and stream contractor compliance documents', async () => {
    const svc = new LabourService(
      makeDocUow(),
      async () => [],
      undefined,
      async (_a, _c, f) => ({
        id: DOC_ID,
        originalFileName: f.fileName,
        contentType: f.declaredContentType ?? 'application/pdf',
        sizeBytes: f.body.length,
      }),
      async () => ({
        contentType: 'application/pdf',
        fileName: 'licence.pdf',
        stream: Readable.from(Buffer.from('%PDF-1.4')),
      }),
      undefined,
      undefined,
      (path) => `http://localhost:3050${path}?sig=ok`,
    );

    const uploaded = await svc.uploadContractorDocument(actor, COMPANY_ID, CONTRACTOR_ID, {
      body: Buffer.from('%PDF-1.4'),
      fileName: 'licence.pdf',
      declaredContentType: 'application/pdf',
      documentType: 'LABOUR_LICENCE',
      documentNumber: 'CLRA-001',
      expiryDate: '2027-03-31',
    });
    expect(uploaded.documentType).toBe('LABOUR_LICENCE');

    const list = await svc.listContractorDocuments(actor, COMPANY_ID, CONTRACTOR_ID);
    expect(list.items).toHaveLength(1);

    const stream = await svc.getContractorDocumentStream(
      actor,
      COMPANY_ID,
      CONTRACTOR_ID,
      uploaded.id,
    );
    expect(stream.fileName).toBe('licence.pdf');
  });

  it('rejects invalid documentType or disallowed MIME type', async () => {
    const svc = new LabourService(makeDocUow(), async () => ['LABOUR_RECORD_CREATE']);
    await expect(
      svc.uploadLabourDocument(actor, COMPANY_ID, EMP_ID, {
        body: Buffer.from('abc'),
        fileName: 'x.pdf',
        declaredContentType: 'application/pdf',
        documentType: 'INVALID_TYPE',
      }),
    ).rejects.toThrow(LabourValidationError);

    await expect(
      svc.uploadContractorDocument(actor, COMPANY_ID, CONTRACTOR_ID, {
        body: Buffer.from('abc'),
        fileName: 'x.exe',
        declaredContentType: 'application/x-msdownload',
        documentType: 'LABOUR_LICENCE',
      }),
    ).rejects.toThrow(LabourValidationError);
  });

  it('verifies and rejects contractor documents with reason check, version guard, and op check', async () => {
    const svc = new LabourService(
      makeDocUow(),
      async () => ['LABOUR_CONTRACTOR_MANAGE'],
      undefined,
      async (_a, _c, f) => ({
        id: DOC_ID,
        originalFileName: f.fileName,
        contentType: f.declaredContentType ?? 'application/pdf',
        sizeBytes: f.body.length,
      }),
      undefined,
      undefined,
      undefined,
      (path) => `http://localhost:3050${path}?sig=ok`,
    );

    const uploaded = await svc.uploadContractorDocument(actor, COMPANY_ID, CONTRACTOR_ID, {
      body: Buffer.from('%PDF-1.4'),
      fileName: 'licence.pdf',
      declaredContentType: 'application/pdf',
      documentType: 'LABOUR_LICENCE',
    });

    // Reject without reason fails validation
    await expect(
      svc.verifyContractorDocument(actor, COMPANY_ID, CONTRACTOR_ID, uploaded.id, {
        status: 'REJECTED',
      }),
    ).rejects.toThrow(LabourValidationError);

    // Verify succeeds and increments version
    const verified = await svc.verifyContractorDocument(
      actor,
      COMPANY_ID,
      CONTRACTOR_ID,
      uploaded.id,
      { status: 'VERIFIED', expectedVersion: 0 },
    );
    expect(verified.verificationStatus).toBe('VERIFIED');
    expect(verified.rejectionReason).toBeNull();
    expect(verified.version).toBe(1);

    // Stale expectedVersion throws conflict
    await expect(
      svc.verifyContractorDocument(actor, COMPANY_ID, CONTRACTOR_ID, uploaded.id, {
        status: 'REJECTED',
        rejectionReason: 'Blurry scan',
        expectedVersion: 0,
      }),
    ).rejects.toThrow(/modified concurrently/i);

    // Reject with reason and current version succeeds
    const rejected = await svc.verifyContractorDocument(
      actor,
      COMPANY_ID,
      CONTRACTOR_ID,
      uploaded.id,
      { status: 'REJECTED', rejectionReason: 'Expired licence', expectedVersion: 1 },
    );
    expect(rejected.verificationStatus).toBe('REJECTED');
    expect(rejected.rejectionReason).toBe('Expired licence');
    expect(rejected.version).toBe(2);

    // Unauthorized actor without LABOUR_CONTRACTOR_MANAGE is denied
    const unauthSvc = new LabourService(makeDocUow(), async () => []);
    await expect(
      unauthSvc.verifyContractorDocument(actor, COMPANY_ID, CONTRACTOR_ID, uploaded.id, {
        status: 'VERIFIED',
      }),
    ).rejects.toThrow(/LABOUR_CONTRACTOR_MANAGE/);
  });
});
