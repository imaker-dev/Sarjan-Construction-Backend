// Magic-bytes content sniffing for the v1 allowlist. The declared client
// type is recorded for audit but never trusted.
export type SniffedType =
  | 'image/png'
  | 'image/jpeg'
  | 'image/webp'
  | 'image/gif'
  | 'application/pdf';

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47];
const JPEG_MAGIC = [0xff, 0xd8, 0xff];
const GIF_MAGIC = [0x47, 0x49, 0x46, 0x38]; // GIF8
const RIFF_MAGIC = [0x52, 0x49, 0x46, 0x46]; // RIFF
const WEBP_MAGIC = [0x57, 0x45, 0x42, 0x50]; // WEBP
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46]; // %PDF-

export const ALLOWED_CONTENT_TYPES = new Set<SniffedType>([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'application/pdf',
]);

function startsWith(buf: Buffer, magic: number[], offset = 0): boolean {
  return buf.length >= offset + magic.length && magic.every((b, i) => buf[offset + i] === b);
}

export function sniffContentType(buf: Buffer): SniffedType | null {
  if (startsWith(buf, PNG_MAGIC)) return 'image/png';
  if (startsWith(buf, JPEG_MAGIC)) return 'image/jpeg';
  if (startsWith(buf, GIF_MAGIC)) return 'image/gif';
  if (startsWith(buf, RIFF_MAGIC) && startsWith(buf, WEBP_MAGIC, 8)) return 'image/webp';
  if (startsWith(buf, PDF_MAGIC)) return 'application/pdf';
  return null;
}
