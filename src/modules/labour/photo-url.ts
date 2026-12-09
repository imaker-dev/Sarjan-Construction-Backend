import { createHmac, timingSafeEqual } from 'node:crypto';

const DEFAULT_PHOTO_URL_TTL_SECONDS = 15 * 60;

export interface PhotoUrlSignerConfig {
  baseUrl: string;
  secret: string;
  ttlSeconds?: number;
}

export interface SignedPhotoParams {
  companyId: string;
  employeeId: string;
  documentId: string;
  exp: number;
  sig: string;
}

function computeSignature(
  secret: string,
  companyId: string,
  employeeId: string,
  documentId: string,
  exp: number,
): string {
  return createHmac('sha256', secret)
    .update(`${companyId}:${employeeId}:${documentId}:${exp}`)
    .digest('base64url');
}

/** Builds a short-lived HMAC-signed labour photo URL using APP_BASE_URL. */
export function buildSignedLabourPhotoUrl(
  config: PhotoUrlSignerConfig,
  params: { companyId: string; employeeId: string; documentId: string; nowSeconds?: number },
): string {
  const ttl = config.ttlSeconds ?? DEFAULT_PHOTO_URL_TTL_SECONDS;
  const now = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  const exp = now + ttl;
  const sig = computeSignature(
    config.secret,
    params.companyId,
    params.employeeId,
    params.documentId,
    exp,
  );
  const base = config.baseUrl.replace(/\/+$/, '');
  const qs = new URLSearchParams({
    companyId: params.companyId,
    doc: params.documentId,
    exp: String(exp),
    sig,
  });
  return `${base}/api/v1/labours/${params.employeeId}/photo?${qs.toString()}`;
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
  );
  const actualBuf = Buffer.from(params.sig);
  const expectedBuf = Buffer.from(expected);
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(actualBuf, expectedBuf);
}
