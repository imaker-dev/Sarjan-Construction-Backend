import { MachineryValidationError } from '../errors.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const DESC_ORDER_BY = [{ createdAt: 'desc' as const }, { id: 'desc' as const }];

export function encodeDescCursor(createdAt: Date, id: string): string {
  return Buffer.from(JSON.stringify({ c: createdAt.toISOString(), id }), 'utf8').toString(
    'base64url',
  );
}

export function decodeDescCursor(cursor: string): { createdAt: Date; id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      c?: unknown;
      id?: unknown;
    };
    if (typeof parsed.c !== 'string' || typeof parsed.id !== 'string') {
      throw new Error('bad');
    }
    if (!UUID_RE.test(parsed.id)) {
      throw new Error('bad');
    }
    const createdAt = new Date(parsed.c);
    if (Number.isNaN(createdAt.getTime())) {
      throw new Error('bad');
    }
    return { createdAt, id: parsed.id };
  } catch {
    throw new MachineryValidationError('cursor', 'is not a valid pagination cursor');
  }
}

export function descCursorWhere(cursor: string | undefined): {
  OR?: [{ createdAt: { lt: Date } }, { createdAt: Date; id: { lt: string } }];
} {
  if (cursor === undefined) return {};
  const c = decodeDescCursor(cursor);
  return {
    OR: [
      { createdAt: { lt: c.createdAt } },
      { createdAt: c.createdAt, id: { lt: c.id } },
    ],
  };
}
