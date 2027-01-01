import { createHmac, timingSafeEqual } from 'node:crypto';

const DEFAULT_PHOTO_URL_TTL_SECONDS = 15 * 60;

export interface PhotoUrlSignerConfig {
  baseUrl: string;
  secret: string;
  ttlSeconds?: number;
}

export type SignedLabourResource =
  | 'LABOUR_PHOTO'
  | 'LABOUR_DOCUMENT'
  | 'CONTRACTOR_DOCUMENT'
  | 'MEDIA'
  | 'COMPANY_LOGO';

export interface SignedPhotoParams {
  companyId: string;
  employeeId: string;
  documentId: string;
  exp: number;
  sig: string;
  resource?: SignedLabourResource;
}

function inferResourceFromPath(path: string): SignedLabourResource {
  if (path.includes('/labour-contractors/')) return 'CONTRACTOR_DOCUMENT';
  if (path.includes('/org/company/logo')) return 'COMPANY_LOGO';
  if (path.includes('/media/')) return 'MEDIA';
  if (path.endsWith('/photo')) return 'LABOUR_PHOTO';
  return 'LABOUR_DOCUMENT';
}

function computeSignature(
  secret: string,
  companyId: string,
  employeeId: string,
  documentId: string,
  exp: number,
  resource: SignedLabourResource = 'LABOUR_PHOTO',
): string {
  return createHmac('sha256', secret)
    .update(`${resource}:${companyId}:${employeeId}:${documentId}:${exp}`)
    .digest('base64url');
}

/** Builds a short-lived HMAC-signed URL for any labour/contractor/media/logo path. */
export function buildSignedLabourDocumentUrl(
  config: PhotoUrlSignerConfig,
  path: string,
  params: {
    companyId: string;
    targetId: string;
    documentId: string;
    resource?: SignedLabourResource;
    nowSeconds?: number;
  },
): string {
  const ttl = config.ttlSeconds ?? DEFAULT_PHOTO_URL_TTL_SECONDS;
  const now = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  const exp = now + ttl;
  const resource: SignedLabourResource = params.resource ?? inferResourceFromPath(path);
  const sig = computeSignature(
    config.secret,
    params.companyId,
    params.targetId,
    params.documentId,
    exp,
    resource,
  );
  const base = config.baseUrl.replace(/\/+$/, '');
  const qs = new URLSearchParams({
    companyId: params.companyId,
    doc: params.documentId,
    exp: String(exp),
    sig,
  });
  return `${base}${path}?${qs.toString()}`;
}

/** Builds a short-lived HMAC-signed labour photo URL using APP_BASE_URL. */
export function buildSignedLabourPhotoUrl(
  config: PhotoUrlSignerConfig,
  params: { companyId: string; employeeId: string; documentId: string; nowSeconds?: number },
): string {
  return buildSignedLabourDocumentUrl(
    config,
    `/api/v1/labours/${params.employeeId}/photo`,
    {
      companyId: params.companyId,
      targetId: params.employeeId,
      documentId: params.documentId,
      ...(params.nowSeconds !== undefined ? { nowSeconds: params.nowSeconds } : {}),
    },
  );
}

/** Constant-time verification of signed labour photo query parameters. */
export function verifySignedLabourPhotoUrl(
  secret: string,
  params: SignedPhotoParams,
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  if (!Number.isFinite(params.exp) || params.exp <= nowSeconds) {
    return false;
  }
  const expected = computeSignature(
    secret,
    params.companyId,
    params.employeeId,
    params.documentId,
    params.exp,
    params.resource ?? 'LABOUR_PHOTO',
  );
  const actualBuf = Buffer.from(params.sig);
  const expectedBuf = Buffer.from(expected);
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(actualBuf, expectedBuf);
}
