import libraryJson from './starter-library.json' with { type: 'json' };
import type { ChecklistItem, HealthPurpose } from './types.js';

/**
 * Starter-library access. The library is identifying REFERENCE content:
 * importing creates DRAFT templates only — never a compliance restriction.
 * Re-imports never overwrite company customization; upgrades surface as
 * comparisons instead.
 */

export interface LibraryTemplate {
  key: string;
  purpose: HealthPurpose;
  inspectorCompetency?: string;
  recurrence?: unknown;
  includeSections?: string[];
  note?: string;
  items: ChecklistItem[];
}

export interface LibraryCategory {
  key: string;
  name: string;
  equipmentKind?: string;
  powered?: boolean;
  machineTypes?: { key: string; name: string }[];
  checklistTemplates: LibraryTemplate[];
  documentRequirements?: {
    key: string;
    name: string;
    requiredAtStage?: string;
    verificationRequired?: boolean;
    validityWindowDays?: number | null;
    reminderLeadDays?: number | null;
    blocking?: boolean;
    status?: string;
    sourceRef?: string | null;
    legalStanding?: string;
    ownershipKinds?: string[];
  }[];
  purposeCoverage?: Record<string, string>;
}

export interface StarterLibrary {
  libraryVersion: string;
  meta: Record<string, unknown>;
  sources: Record<
    string,
    {
      title: string;
      url: string;
      jurisdiction: string;
      kind: string;
      edition?: string;
      clause?: string;
      verificationDate?: string;
      verificationStatus?: string;
      note?: string;
      manufacturerApplicability?: string;
      supersededBy?: string;
    }
  >;
  commonSections: Record<string, { name: string; items: ChecklistItem[] }>;
  categories: LibraryCategory[];
}

export const STARTER_LIBRARY = libraryJson as unknown as StarterLibrary;
export const LIBRARY_KEY = 'sarjan-starter';
export const LIBRARY_VERSION = STARTER_LIBRARY.libraryVersion;

/** Category-purpose coverage matrix straight from the library metadata. */
export function coverageMatrix() {
  return STARTER_LIBRARY.categories.map((c) => ({
    categoryKey: c.key,
    name: c.name,
    equipmentKind: c.equipmentKind ?? null,
    powered: c.powered ?? false,
    machineTypes: c.machineTypes ?? [],
    templateCounts: Object.fromEntries(
      (
        ['INITIAL_RECEIPT', 'PRE_USE', 'PERIODIC', 'POST_REPAIR', 'RELOCATION_REASSEMBLY'] as const
      ).map((p) => [p, c.checklistTemplates.filter((t) => t.purpose === p).length]),
    ),
    purposeCoverage: c.purposeCoverage ?? {},
  }));
}
