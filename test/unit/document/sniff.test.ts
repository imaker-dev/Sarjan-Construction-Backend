import { describe, expect, it } from 'vitest';
import { sniffContentType, ALLOWED_CONTENT_TYPES } from '../../../src/modules/document/sniff.js';

describe('sniffContentType', () => {
  it('detects PNG magic bytes', () => {
    const buf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(sniffContentType(buf)).toBe('image/png');
    expect(ALLOWED_CONTENT_TYPES.has('image/png')).toBe(true);
  });

  it('detects JPEG magic bytes', () => {
    const buf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    expect(sniffContentType(buf)).toBe('image/jpeg');
    expect(ALLOWED_CONTENT_TYPES.has('image/jpeg')).toBe(true);
  });

  it('detects GIF magic bytes', () => {
    const buf = Buffer.from('GIF89a\x01\x00\x01\x00', 'binary');
    expect(sniffContentType(buf)).toBe('image/gif');
    expect(ALLOWED_CONTENT_TYPES.has('image/gif')).toBe(true);
  });

  it('detects WEBP magic bytes (RIFF....WEBP)', () => {
    const buf = Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 ', 'binary');
    expect(sniffContentType(buf)).toBe('image/webp');
    expect(ALLOWED_CONTENT_TYPES.has('image/webp')).toBe(true);
  });

  it('detects PDF magic bytes', () => {
    const buf = Buffer.from('%PDF-1.7\n');
    expect(sniffContentType(buf)).toBe('application/pdf');
    expect(ALLOWED_CONTENT_TYPES.has('application/pdf')).toBe(true);
  });

  it('rejects unknown or spoofed content', () => {
    expect(sniffContentType(Buffer.from('not an image or pdf'))).toBeNull();
    expect(sniffContentType(Buffer.from('RIFF\x00\x00\x00\x00WAVEfmt '))).toBeNull();
    expect(sniffContentType(Buffer.alloc(0))).toBeNull();
  });
});
