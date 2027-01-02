import { describe, expect, it, vi } from 'vitest';
import { MachineFuelService } from '../../../src/modules/machinery/fuel/service.js';

describe('MachineFuelService.listMachineFills signed media URLs', () => {
  const actor = { actorId: 'actor-1', actorType: 'USER' as const };

  it('enriches every document field on fills with signed URLs in one batched document query', async () => {
    const fills = [
      {
        id: 'fill-1',
        companyId: 'comp-1',
        machineId: 'mach-1',
        storageId: null,
        siteId: 'site-1',
        projectId: 'proj-1',
        hourMeterPhotoDocumentId: 'doc-hm',
        odometerPhotoDocumentId: 'doc-odo',
        fullTankEvidenceDocumentId: 'doc-ft',
        photoDocumentIds: ['doc-p1'],
        dispenserPhotoDocumentIds: ['doc-d1'],
        preFillLevelJson: { method: 'GAUGE_LITRES', quantityLitres: '10.000', photoDocumentId: 'doc-pre' },
        postFillLevelJson: { method: 'GAUGE_LITRES', quantityLitres: '50.000', photoDocumentId: 'doc-post' },
      },
      {
        id: 'fill-2',
        companyId: 'comp-1',
        machineId: 'mach-1',
        storageId: null,
        siteId: 'site-1',
        projectId: 'proj-1',
        hourMeterPhotoDocumentId: null,
        odometerPhotoDocumentId: null,
        fullTankEvidenceDocumentId: null,
        photoDocumentIds: [],
        dispenserPhotoDocumentIds: [],
        preFillLevelJson: null,
        postFillLevelJson: null,
      },
    ];
    const docFindMany = vi.fn().mockResolvedValue([
      { id: 'doc-hm', originalFileName: 'hm.jpg', contentType: 'image/jpeg' },
      { id: 'doc-odo', originalFileName: 'odo.jpg', contentType: 'image/jpeg' },
      { id: 'doc-ft', originalFileName: 'ft.jpg', contentType: 'image/jpeg' },
      { id: 'doc-p1', originalFileName: 'p1.jpg', contentType: 'image/jpeg' },
      { id: 'doc-d1', originalFileName: 'd1.jpg', contentType: 'image/jpeg' },
      { id: 'doc-pre', originalFileName: 'pre.jpg', contentType: 'image/jpeg' },
      { id: 'doc-post', originalFileName: 'post.jpg', contentType: 'image/jpeg' },
    ]);
    const prisma = {
      employee: {
        findFirst: vi.fn().mockResolvedValue({ id: 'emp-1', employeeCode: 'EMP-1', displayName: 'A' }),
      },
      machineFuelFill: { findMany: vi.fn().mockResolvedValue(fills) },
      machineFuelStorage: { findMany: vi.fn().mockResolvedValue([]) },
      machine: { findFirst: vi.fn().mockResolvedValue({ departmentId: 'dept-m1' }) },
      document: { findMany: docFindMany },
    };
    const ops = {
      resolveReadableScopes: vi.fn().mockResolvedValue({
        companyWide: true,
        headOfficeIds: [],
        projectIds: [],
        siteIds: [],
      }),
      departmentsWhereOperationEffective: vi.fn().mockResolvedValue(new Set(['dept-m1'])),
    };
    const signMediaUrl = vi.fn((cid: string, docId: string) => `https://cdn.test/${cid}/${docId}?sig=ok`);
    const service = new MachineFuelService(prisma as never, ops as never, signMediaUrl);

    const res = await service.listMachineFills(actor, 'comp-1', 'mach-1', {});

    expect(docFindMany).toHaveBeenCalledTimes(1);
    const f1 = res.items[0]!;
    expect(f1.hourMeterPhotoDocument).toEqual({
      documentId: 'doc-hm',
      url: 'https://cdn.test/comp-1/doc-hm?sig=ok',
      originalFileName: 'hm.jpg',
      contentType: 'image/jpeg',
    });
    expect(f1.odometerPhotoDocument?.url).toBe('https://cdn.test/comp-1/doc-odo?sig=ok');
    expect(f1.fullTankEvidenceDocument?.url).toBe('https://cdn.test/comp-1/doc-ft?sig=ok');
    expect(f1.photoDocuments[0]?.url).toBe('https://cdn.test/comp-1/doc-p1?sig=ok');
    expect(f1.dispenserPhotoDocuments[0]?.url).toBe('https://cdn.test/comp-1/doc-d1?sig=ok');
    expect(f1.preFillLevelPhotoDocument?.url).toBe('https://cdn.test/comp-1/doc-pre?sig=ok');
    expect(f1.postFillLevelPhotoDocument?.url).toBe('https://cdn.test/comp-1/doc-post?sig=ok');

    const f2 = res.items[1]!;
    expect(f2.hourMeterPhotoDocument).toBeNull();
    expect(f2.odometerPhotoDocument).toBeNull();
    expect(f2.fullTankEvidenceDocument).toBeNull();
    expect(f2.photoDocuments).toEqual([]);
    expect(f2.dispenserPhotoDocuments).toEqual([]);
    expect(f2.preFillLevelPhotoDocument).toBeNull();
    expect(f2.postFillLevelPhotoDocument).toBeNull();
  });
});
