import { createHash } from 'node:crypto';

/**
 * Content binding for independent reviews — a review is valid ONLY for the
 * exact draft content it approved. The hash covers every content dimension
 * whose change could alter the protective effect of the checklist:
 * items, inspector competency, section inclusions, recurrence, and the
 * effective window. Any edit recomputes the hash, so a stale review can
 * never publish.
 */

/** Canonical JSON: stable key ordering, no whitespace — deterministic across
 *  processes and key insertion orders. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

export interface DraftContentInput {
  itemsJson: unknown;
  inspectorCompetency: string | null;
  includeSectionsJson: unknown;
  recurrenceJson: unknown;
  effectiveFrom: string | null;
  effectiveTo: string | null;
}

export function computeContentHash(input: DraftContentInput): string {
  const canonical = canonicalJson({
    items: input.itemsJson ?? null,
    inspectorCompetency: input.inspectorCompetency,
    includeSections: input.includeSectionsJson ?? null,
    recurrence: input.recurrenceJson ?? null,
    effectiveFrom: input.effectiveFrom,
    effectiveTo: input.effectiveTo,
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/** Hash a version row in place — null/undefined recurrence and window fields
 *  normalize identically on both write and verify paths. */
export function hashVersionRow(row: {
  itemsJson: unknown;
  inspectorCompetency: string | null;
  includeSectionsJson: unknown;
  recurrenceJson: unknown;
  effectiveFrom: Date | null;
  effectiveTo: Date | null;
}): string {
  return computeContentHash({
    itemsJson: row.itemsJson,
    inspectorCompetency: row.inspectorCompetency,
    includeSectionsJson: row.includeSectionsJson ?? null,
    recurrenceJson: row.recurrenceJson ?? null,
    effectiveFrom: row.effectiveFrom?.toISOString() ?? null,
    effectiveTo: row.effectiveTo?.toISOString() ?? null,
  });
}
