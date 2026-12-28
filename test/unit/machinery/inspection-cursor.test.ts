import { describe, expect, it } from 'vitest';
import {
  decodeDescCursor,
  descCursorWhere,
  encodeDescCursor,
} from '../../../src/modules/machinery/inspection/cursor.js';
import { MachineryValidationError } from '../../../src/modules/machinery/errors.js';

describe('inspection descending keyset cursor', () => {
  const sampleDate = new Date('2026-12-26T10:15:30.123Z');
  const sampleId = '5a5da03f-de48-41f5-99b8-5f4f73bda9ad';

  it('round-trips createdAt and id faithfully', () => {
    const token = encodeDescCursor(sampleDate, sampleId);
    expect(typeof token).toBe('string');
    expect(token.length).toBeLessThanOrEqual(200);

    const decoded = decodeDescCursor(token);
    expect(decoded.createdAt.toISOString()).toBe(sampleDate.toISOString());
    expect(decoded.id).toBe(sampleId);
  });

  it('builds a strict descending keyset predicate', () => {
    const token = encodeDescCursor(sampleDate, sampleId);
    expect(descCursorWhere(token)).toEqual({
      OR: [
        { createdAt: { lt: sampleDate } },
        { createdAt: sampleDate, id: { lt: sampleId } },
      ],
    });
  });

  it('returns an empty predicate when cursor is undefined', () => {
    expect(descCursorWhere(undefined)).toEqual({});
  });

  it('rejects malformed cursors with MachineryValidationError', () => {
    expect(() => decodeDescCursor('not-valid-base64-json')).toThrow(MachineryValidationError);
    expect(() =>
      decodeDescCursor(Buffer.from(JSON.stringify({ c: 'invalid-date', id: sampleId })).toString('base64url')),
    ).toThrow(MachineryValidationError);
    expect(() =>
      decodeDescCursor(Buffer.from(JSON.stringify({ c: sampleDate.toISOString() })).toString('base64url')),
    ).toThrow(MachineryValidationError);
  });

  it('rejects non-UUID id values in cursors', () => {
    expect(() =>
      decodeDescCursor(Buffer.from(JSON.stringify({ c: sampleDate.toISOString(), id: 'not-a-uuid' })).toString('base64url')),
    ).toThrow(MachineryValidationError);
  });
});
