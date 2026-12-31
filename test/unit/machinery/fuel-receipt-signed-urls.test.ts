import { describe, expect, it, vi } from 'vitest';
import { MachineFuelService } from '../../../src/modules/machinery/fuel/service.js';

function makeService({
  receipts,
  docs = [],
  signMediaUrl,
}: {
  receipts: Array<{
    id: string;
    companyId: string;
    storageId: string;
    receiptSlipDocumentIds: string[];
    photoDocumentIds: string[];
  }>;
  docs?: Array<{
    id: string;
    originalFileName: string | null;
    contentType: string | null;
  }>;
  signMediaUrl?: (companyId: string, documentId: string) => string;
}) {
  const storage = {
    id: 'stor-1',
    companyId: 'comp-1',
    projectId: 'proj-1',
    siteId: 'site-1',
    code: 'ST-001',
    name: 'Main Tank',
    departmentId: 'dept-1',
    active: true,
    initializedAt: new Date(),
    measuredCapacityLitres: null,
    lowStockThresholdLitres: 0,
    lowStockRecoveryLitres: null,
    lowStockAlertsEnabled: false,
    reminderCadenceMinutes: null,
    reminderMaxCount: 0,
    version: 1,
  };
  const docFindMany = vi.fn().mockResolvedValue(docs);
  const prisma = {
    employee: {
      findFirst: vi.fn().mockResolvedValue({ id: 'emp-1', employeeCode: 'EMP-1', displayName: 'A' }),
    },
    site: {
      findFirst: vi.fn().mockResolvedValue({
        id: 'site-1',
        projectId: 'proj-1',
        project: { headOfficeId: null },
      }),
    },
    project: {
      findFirst: vi.fn().mockResolvedValue({ headOfficeId: null }),
    },
    machineFuelStorage: {
      findFirst: vi.fn().mockResolvedValue(storage),
    },
    machineFuelReceipt: {
      findFirst: vi.fn().mockResolvedValue(receipts[0] ?? null),
      findMany: vi.fn().mockResolvedValue(receipts),
    },
    document: {
      findMany: docFindMany,
    },
  };
  const ops = {
    resolveReadableScopes: vi.fn().mockResolvedValue({
      companyWide: true,
      headOfficeIds: [],
      projectIds: [],
      siteIds: [],
    }),
    assertOperationAtDepartment: vi.fn().mockResolvedValue(undefined),
    effectiveOperationsAtDepartment: vi.fn().mockResolvedValue(['MACHINERY_FUEL_LEDGER_VIEW']),
    departmentsWhereOperationEffective: vi.fn().mockResolvedValue(new Set(['dept-1'])),
  };

  const service = new MachineFuelService(prisma as never, ops as never, signMediaUrl);
  return { service, docFindMany };
}

describe('MachineFuelService receipt signed media URLs', () => {
  const actor = { actorId: 'actor-1', actorType: 'USER' as const };

  it('enriches getReceipt with receiptSlipDocuments and photoDocuments signed URLs', async () => {
    const signMediaUrl = vi.fn((cid: string, docId: string) => `https://cdn.test/${cid}/${docId}?sig=abc`);
    const { service, docFindMany } = makeService({
      receipts: [
        {
          id: 'rcpt-1',
          companyId: 'comp-1',
          storageId: 'stor-1',
          receiptSlipDocumentIds: ['doc-slip-1'],
          photoDocumentIds: ['doc-photo-1', 'doc-photo-2'],
        },
      ],
      docs: [
        { id: 'doc-slip-1', originalFileName: 'slip.jpg', contentType: 'image/jpeg' },
        { id: 'doc-photo-1', originalFileName: 'meter.png', contentType: 'image/png' },
        { id: 'doc-photo-2', originalFileName: 'tank.jpg', contentType: 'image/jpeg' },
      ],
      signMediaUrl,
    });

    const result = await service.getReceipt(actor, 'comp-1', 'rcpt-1');

    expect(docFindMany).toHaveBeenCalledTimes(1);
    expect(result.receiptSlipDocumentIds).toEqual(['doc-slip-1']);
    expect(result.photoDocumentIds).toEqual(['doc-photo-1', 'doc-photo-2']);
    expect(result.receiptSlipDocuments).toEqual([
      {
        documentId: 'doc-slip-1',
        url: 'https://cdn.test/comp-1/doc-slip-1?sig=abc',
        originalFileName: 'slip.jpg',
        contentType: 'image/jpeg',
      },
    ]);
    expect(result.photoDocuments).toEqual([
      {
        documentId: 'doc-photo-1',
        url: 'https://cdn.test/comp-1/doc-photo-1?sig=abc',
        originalFileName: 'meter.png',
        contentType: 'image/png',
      },
      {
        documentId: 'doc-photo-2',
        url: 'https://cdn.test/comp-1/doc-photo-2?sig=abc',
        originalFileName: 'tank.jpg',
        contentType: 'image/jpeg',
      },
    ]);
  });

  it('batches document lookups in listReceipts and handles receipts without docs', async () => {
    const signMediaUrl = vi.fn((cid: string, docId: string) => `https://cdn.test/${docId}`);
    const { service, docFindMany } = makeService({
      receipts: [
        {
          id: 'rcpt-1',
          companyId: 'comp-1',
          storageId: 'stor-1',
          receiptSlipDocumentIds: ['doc-1'],
          photoDocumentIds: [],
        },
        {
          id: 'rcpt-2',
          companyId: 'comp-1',
          storageId: 'stor-1',
          receiptSlipDocumentIds: [],
          photoDocumentIds: ['doc-2'],
        },
        {
          id: 'rcpt-3',
          companyId: 'comp-1',
          storageId: 'stor-1',
          receiptSlipDocumentIds: [],
          photoDocumentIds: [],
        },
      ],
      docs: [
        { id: 'doc-1', originalFileName: 'slip1.jpg', contentType: 'image/jpeg' },
        { id: 'doc-2', originalFileName: 'photo2.jpg', contentType: 'image/jpeg' },
      ],
      signMediaUrl,
    });

    const result = await service.listReceipts(actor, 'comp-1', 'stor-1', {});

    expect(docFindMany).toHaveBeenCalledTimes(1);
    expect(result.items[0]!.receiptSlipDocuments[0]!.url).toBe('https://cdn.test/doc-1');
    expect(result.items[0]!.photoDocuments).toEqual([]);
    expect(result.items[1]!.photoDocuments[0]!.url).toBe('https://cdn.test/doc-2');
    expect(result.items[2]!.receiptSlipDocuments).toEqual([]);
    expect(result.items[2]!.photoDocuments).toEqual([]);
  });

  it('skips document query when a receipt has no document IDs', async () => {
    const { service, docFindMany } = makeService({
      receipts: [
        {
          id: 'rcpt-empty',
          companyId: 'comp-1',
          storageId: 'stor-1',
          receiptSlipDocumentIds: [],
          photoDocumentIds: [],
        },
      ],
    });

    const result = await service.getReceipt(actor, 'comp-1', 'rcpt-empty');

    expect(docFindMany).not.toHaveBeenCalled();
    expect(result.receiptSlipDocuments).toEqual([]);
    expect(result.photoDocuments).toEqual([]);
  });

  it('returns url: null when signMediaUrl is not configured', async () => {
    const { service } = makeService({
      receipts: [
        {
          id: 'rcpt-1',
          companyId: 'comp-1',
          storageId: 'stor-1',
          receiptSlipDocumentIds: ['doc-1'],
          photoDocumentIds: [],
        },
      ],
      docs: [{ id: 'doc-1', originalFileName: 'slip.jpg', contentType: 'image/jpeg' }],
    });

    const result = await service.getReceipt(actor, 'comp-1', 'rcpt-1');

    expect(result.receiptSlipDocuments).toEqual([
      {
        documentId: 'doc-1',
        url: null,
        originalFileName: 'slip.jpg',
        contentType: 'image/jpeg',
      },
    ]);
  });
});
