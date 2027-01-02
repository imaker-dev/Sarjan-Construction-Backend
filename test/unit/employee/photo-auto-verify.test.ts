import { describe, expect, it, vi } from 'vitest';
import { EmployeeDocumentService } from '../../../src/modules/employee/document-service.js';

function makeFixture() {
  const create = vi.fn().mockImplementation(async (_companyId: string, data: Record<string, unknown>) => ({
    id: 'ed-1',
    verificationStatus: data.verificationStatus ?? 'PENDING',
    ...data,
  }));
  const findMany = vi.fn().mockResolvedValue([]);
  const auditCreate = vi.fn().mockResolvedValue({ id: 'aud-1' });
  const uploadPreAuthorized = vi.fn().mockResolvedValue({ id: 'doc-1' });

  const prisma = {
    employee: {
      findFirst: vi.fn().mockResolvedValue({ id: 'emp-1', companyId: 'comp-1' }),
    },
    employeeDocument: {
      findMany,
    },
    auditLog: {
      create: auditCreate,
    },
  };
  const authorizer = {
    assertPermission: vi.fn().mockResolvedValue(undefined),
  };
  const signMediaUrl = vi.fn(
    (companyId: string, docId: string) => `https://cdn.test/api/v1/media/${docId}?companyId=${companyId}&sig=ok`,
  );

  const service = new EmployeeDocumentService({
    repo: { create } as never,
    documentService: { uploadPreAuthorized } as never,
    prisma: prisma as never,
    authorizer,
    signMediaUrl,
  });

  return { service, create, findMany, signMediaUrl };
}

describe('EmployeeDocumentService PHOTO auto-verification & photoUrl resolution', () => {
  const actor = { actorId: 'prin-1', actorType: 'USER' as const };

  it('auto-verifies PHOTO uploads with no approval required', async () => {
    const { service, create } = makeFixture();

    const doc = await service.uploadAndAttach(
      actor,
      'comp-1',
      'emp-1',
      { body: Buffer.from('img'), fileName: 'avatar.jpg', declaredContentType: 'image/jpeg' },
      { documentType: 'PHOTO', title: 'Profile Picture' },
    );

    expect(create).toHaveBeenCalledWith(
      'comp-1',
      expect.objectContaining({
        documentType: 'PHOTO',
        verificationStatus: 'VERIFIED',
        verifiedByPrincipalId: 'prin-1',
      }),
    );
    expect(doc.verificationStatus).toBe('VERIFIED');
  });

  it('does NOT auto-verify non-PHOTO documents', async () => {
    const { service, create } = makeFixture();

    const doc = await service.uploadAndAttach(
      actor,
      'comp-1',
      'emp-1',
      { body: Buffer.from('pdf'), fileName: 'aadhaar.pdf', declaredContentType: 'application/pdf' },
      { documentType: 'AADHAAR', title: 'Aadhaar Card' },
    );

    expect(create.mock.calls[0]?.[1]?.verificationStatus).toBeUndefined();
    expect(doc.verificationStatus).toBe('PENDING');
  });

  it('resolveLatestPhotoUrls batches one query and picks newest photo per employee', async () => {
    const { service, findMany, signMediaUrl } = makeFixture();
    findMany.mockResolvedValue([
      { employeeId: 'emp-1', documentId: 'doc-new' },
      { employeeId: 'emp-1', documentId: 'doc-old' },
      { employeeId: 'emp-2', documentId: 'doc-e2' },
    ]);

    const map = await service.resolveLatestPhotoUrls('comp-1', ['emp-1', 'emp-2', 'emp-1']);

    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          companyId: 'comp-1',
          employeeId: { in: ['emp-1', 'emp-2'] },
          documentType: 'PHOTO',
          verificationStatus: { not: 'REJECTED' },
        }),
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      }),
    );
    expect(map.get('emp-1')?.photoDocumentId).toBe('doc-new');
    expect(map.get('emp-2')?.photoDocumentId).toBe('doc-e2');
    expect(signMediaUrl).toHaveBeenCalledTimes(2);
  });
});
