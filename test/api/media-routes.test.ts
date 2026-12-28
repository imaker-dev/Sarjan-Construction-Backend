import { Readable } from 'node:stream';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import errorHandlerPlugin from '../../src/plugins/error-handler.js';
import multipartPlugin from '../../src/plugins/multipart.js';
import { mediaRoutes } from '../../src/modules/document/media-routes.js';
import type { DocumentService } from '../../src/modules/document/service.js';

const CID = '00000000-0000-4000-8000-0000000000c0';
const DOC_ID = '00000000-0000-4000-8000-0000000000d1';
const SITE_ID = '00000000-0000-4000-8000-0000000000e1';
const SECRET = 'test-secret-test-secret-test-secret-1234';

function buildMultipart(
  fileName: string,
  contentType: string,
  bytes: Buffer,
  fields: Record<string, string> = {},
) {
  const boundary = '----TestBoundary12345';
  const chunks: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`,
      ),
    );
  }
  chunks.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\nContent-Type: ${contentType}\r\n\r\n`,
    ),
  );
  chunks.push(bytes);
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    payload: Buffer.concat(chunks),
  };
}

async function makeApp(overrides: Partial<DocumentService> = {}) {
  const app = Fastify({ logger: false });
  await app.register(errorHandlerPlugin);
  await app.register(multipartPlugin);
  app.decorate('authenticate', async (req: { principal?: unknown }) => {
    req.principal = { actorId: 'p1', actorType: 'USER', sessionId: 's1' };
  });
  app.decorate('tenantCompanyGuard', async () => {});

  const documentService = {
    uploadPreAuthorized: vi.fn().mockResolvedValue({
      id: DOC_ID,
      originalFileName: 'site.png',
      contentType: 'image/png',
      sizeBytes: 8,
      status: 'AVAILABLE',
    }),
    getRawStream: vi.fn().mockResolvedValue({
      contentType: 'image/png',
      fileName: 'site.png',
      stream: Readable.from(Buffer.from('PNG_DATA')),
    }),
    getDownload: vi.fn().mockResolvedValue({
      contentType: 'image/png',
      fileName: 'site.png',
      stream: Readable.from(Buffer.from('PNG_DATA')),
    }),
    ...overrides,
  } as unknown as DocumentService;

  const authorizer = {
    assertPermission: vi.fn().mockResolvedValue(undefined),
  };

  await app.register(
    mediaRoutes({
      documentService,
      authorizer,
      baseUrl: 'https://api.example.com',
      signingSecret: SECRET,
      assertCompanyMember: vi.fn().mockResolvedValue(undefined),
    }),
    { prefix: '/api/v1' },
  );
  return { app, documentService };
}

describe('common media upload & signed URL routes', () => {
  it('uploads an image with optional siteId and returns a direct signed URL', async () => {
    const { app, documentService } = await makeApp();
    try {
      const mp = buildMultipart('site.png', 'image/png', Buffer.from([137, 80, 78, 71]), {
        siteId: SITE_ID,
      });
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/media/upload',
        headers: {
          'content-type': mp.contentType,
          'x-company-id': CID,
        },
        payload: mp.payload,
      });
      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(body.documentId).toBe(DOC_ID);
      expect(body.status).toBe('AVAILABLE');
      expect(body.url).toContain(`https://api.example.com/api/v1/media/${DOC_ID}?`);
      expect(documentService.uploadPreAuthorized).toHaveBeenCalledWith(
        expect.objectContaining({ actorId: 'p1' }),
        CID,
        expect.objectContaining({
          scope: { scopeType: 'SITE', siteId: SITE_ID },
          autoApprove: true,
        }),
      );

      // Verify the returned signed URL streams directly without Authorization header
      const parsed = new URL(body.url);
      const getRes = await app.inject({
        method: 'GET',
        url: `${parsed.pathname}${parsed.search}`,
      });
      expect(getRes.statusCode).toBe(200);
      expect(getRes.headers['content-type']).toBe('image/png');
      expect(getRes.body).toBe('PNG_DATA');
    } finally {
      await app.close();
    }
  });

  it('uploads a PDF and returns a direct signed URL', async () => {
    const uploadPreAuthorized = vi.fn().mockResolvedValue({
      id: DOC_ID,
      originalFileName: 'doc.pdf',
      contentType: 'application/pdf',
      sizeBytes: 8,
      status: 'AVAILABLE',
    });
    const { app } = await makeApp({ uploadPreAuthorized });
    try {
      const mp = buildMultipart('doc.pdf', 'application/pdf', Buffer.from('%PDF-1.4'));
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/media/upload',
        headers: {
          'content-type': mp.contentType,
          'x-company-id': CID,
        },
        payload: mp.payload,
      });
      expect(res.statusCode).toBe(201);
      const body = res.json<{
        documentId: string;
        contentType: string;
        url: string;
      }>();
      expect(body.documentId).toBe(DOC_ID);
      expect(body.contentType).toBe('application/pdf');
      expect(body.url).toContain(`https://api.example.com/api/v1/media/${DOC_ID}?`);
      expect(uploadPreAuthorized).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it('rejects unsupported file uploads with 422', async () => {
    const { app } = await makeApp();
    try {
      const mp = buildMultipart('notes.txt', 'text/plain', Buffer.from('hello world'));
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/media/upload',
        headers: {
          'content-type': mp.contentType,
          'x-company-id': CID,
        },
        payload: mp.payload,
      });
      expect(res.statusCode).toBe(422);
    } finally {
      await app.close();
    }
  });

  it('allows application/octet-stream declared MIME when magic bytes sniff as a valid image', async () => {
    const { app, documentService } = await makeApp();
    try {
      const mp = buildMultipart(
        'photo.jpg',
        'application/octet-stream',
        Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
      );
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/media/upload',
        headers: {
          'x-company-id': CID,
          'content-type': mp.contentType,
        },
        payload: mp.payload,
      });
      expect(res.statusCode).toBe(201);
      expect(documentService.uploadPreAuthorized).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it('rejects tampered signed media URLs with 403', async () => {
    const { app } = await makeApp();
    try {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/media/${DOC_ID}?companyId=${CID}&doc=${DOC_ID}&exp=9999999999&sig=bad-sig`,
      });
      expect(res.statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });
});
