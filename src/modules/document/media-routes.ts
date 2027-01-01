import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type } from '@sinclair/typebox';
import {
  DomainValidationError,
  ForbiddenError,
  UnauthorizedError,
} from '../../common/errors/app-error.js';
import type { ActorContext } from '../organization/types.js';
import { DOCUMENT_UPLOAD, type DocumentService } from './service.js';
import type { AccessControlService, ScopeTarget } from '../access-control/service.js';
import { ALLOWED_CONTENT_TYPES, type SniffedType } from './sniff.js';
import type { DocumentScope } from './types.js';
import {
  buildSignedLabourDocumentUrl,
  verifySignedLabourPhotoUrl,
} from '../labour/photo-url.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MEDIA_URL_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days

const IdParams = Type.Object({ id: Type.String({ format: 'uuid' }) });

const UploadQuery = Type.Object({
  siteId: Type.Optional(Type.String({ format: 'uuid' })),
  projectId: Type.Optional(Type.String({ format: 'uuid' })),
});

const MediaGetQuery = Type.Object({
  companyId: Type.Optional(Type.String({ format: 'uuid' })),
  doc: Type.Optional(Type.String({ format: 'uuid' })),
  exp: Type.Optional(Type.String()),
  sig: Type.Optional(Type.String()),
});

function actorOf(req: FastifyRequest): ActorContext {
  const p = req.principal;
  if (!p) throw new UnauthorizedError();
  return {
    actorId: p.actorId,
    actorType: 'USER',
    ...(req.id ? { correlationId: String(req.id) } : {}),
  };
}

function companyIdOf(req: FastifyRequest): string {
  const c = req.headers['x-company-id'];
  if (typeof c !== 'string' || c.length === 0) {
    throw new UnauthorizedError('COMPANY_REQUIRED', 'x-company-id header required');
  }
  return c;
}

export interface MediaRoutesDeps {
  documentService: DocumentService;
  authorizer: Pick<AccessControlService, 'assertPermission'>;
  baseUrl: string;
  signingSecret: string;
  assertCompanyMember: (actorId: string, companyId: string) => Promise<void>;
}

export function mediaRoutes(deps: MediaRoutesDeps) {
  return async function routes(app: FastifyInstance) {
    app.post(
      '/media/upload',
      {
        schema: {
          tags: ['Media'],
          summary: 'Upload an image or PDF and receive a direct signed URL + reusable documentId',
          querystring: UploadQuery,
        },
        preHandler: [app.authenticate, app.tenantCompanyGuard],
      },
      async (req, reply) => {
        const actor = actorOf(req);
        const companyId = companyIdOf(req);
        await deps.assertCompanyMember(actor.actorId, companyId);

        if (!req.isMultipart()) {
          throw new DomainValidationError(
            'MULTIPART_REQUIRED',
            'multipart/form-data required for media upload',
          );
        }
        const part = await req.file();
        if (!part) {
          throw new DomainValidationError('FILE_REQUIRED', 'file is required');
        }
        const declaredMime = part.mimetype?.toLowerCase();
        if (
          declaredMime &&
          declaredMime !== 'application/octet-stream' &&
          !ALLOWED_CONTENT_TYPES.has(declaredMime as SniffedType)
        ) {
          throw new DomainValidationError(
            'INVALID_MEDIA_TYPE',
            'Only image files (JPEG, PNG, WEBP, GIF) and PDF are allowed',
          );
        }
        const buffer = await part.toBuffer();
        const fields = part.fields as Record<string, { value?: string } | undefined>;
        const q = (req.query ?? {}) as { siteId?: string; projectId?: string };
        const siteId = q.siteId ?? fields.siteId?.value?.trim();
        const projectId = q.projectId ?? fields.projectId?.value?.trim();

        let scope: DocumentScope = { scopeType: 'COMPANY' };
        let scopeTarget: ScopeTarget = {
          companyId,
          scopeType: 'COMPANY',
          scopeId: companyId,
        };
        if (siteId && siteId.length > 0) {
          if (!UUID_RE.test(siteId)) {
            throw new DomainValidationError('INVALID_SITE_ID', 'siteId must be a valid UUID');
          }
          scope = { scopeType: 'SITE', siteId };
          scopeTarget = { companyId, scopeType: 'SITE', scopeId: siteId };
        } else if (projectId && projectId.length > 0) {
          if (!UUID_RE.test(projectId)) {
            throw new DomainValidationError('INVALID_PROJECT_ID', 'projectId must be a valid UUID');
          }
          scope = { scopeType: 'PROJECT', projectId };
          scopeTarget = { companyId, scopeType: 'PROJECT', scopeId: projectId };
        }

        await deps.authorizer.assertPermission(actor.actorId, DOCUMENT_UPLOAD, scopeTarget);

        const doc = await deps.documentService.uploadPreAuthorized(actor, companyId, {
          body: buffer,
          fileName: part.filename,
          declaredContentType: part.mimetype,
          scope,
          autoApprove: true,
        });

        if (
          doc.contentType === null ||
          !ALLOWED_CONTENT_TYPES.has(doc.contentType.toLowerCase() as SniffedType)
        ) {
          throw new DomainValidationError(
            'INVALID_MEDIA_TYPE',
            'Uploaded file content is not a supported image or PDF',
          );
        }

        const url = buildSignedLabourDocumentUrl(
          {
            baseUrl: deps.baseUrl,
            secret: deps.signingSecret,
            ttlSeconds: MEDIA_URL_TTL_SECONDS,
          },
          `/api/v1/media/${doc.id}`,
          { companyId, targetId: doc.id, documentId: doc.id },
        );

        return reply.code(201).send({
          documentId: doc.id,
          url,
          fileName: doc.originalFileName,
          contentType: doc.contentType,
          sizeBytes: doc.sizeBytes,
          status: doc.status,
        });
      },
    );

    app.get(
      '/media/:id',
      {
        schema: {
          tags: ['Media'],
          summary: 'Stream an uploaded media file via signed URL or Bearer token',
          params: IdParams,
          querystring: MediaGetQuery,
        },
      },
      async (req, reply) => {
        const { id } = req.params as { id: string };
        const q = (req.query ?? {}) as {
          companyId?: string;
          doc?: string;
          exp?: string;
          sig?: string;
        };

        let companyId: string;
        let res: Awaited<ReturnType<DocumentService['getRawStream']>>;
        if (q.sig && q.exp && q.companyId && q.doc) {
          const valid =
            q.doc === id &&
            verifySignedLabourPhotoUrl(deps.signingSecret, {
              companyId: q.companyId,
              employeeId: id,
              documentId: q.doc,
              exp: Number(q.exp),
              sig: q.sig,
              resource: 'MEDIA',
            });
          if (!valid) {
            throw new ForbiddenError('INVALID_SIGNATURE', 'Invalid or expired media URL');
          }
          companyId = q.companyId;
          res = await deps.documentService.getRawStream(companyId, id);
        } else {
          await app.authenticate(req);
          await app.tenantCompanyGuard(req);
          companyId = companyIdOf(req);
          res = await deps.documentService.getDownload(actorOf(req), companyId, id);
        }

        return reply
          .header('content-type', res.contentType)
          .header('content-disposition', `inline; filename="${res.fileName}"`)
          .header('x-content-type-options', 'nosniff')
          .header('cache-control', 'private, max-age=300')
          .send(res.stream);
      },
    );
  };
}
