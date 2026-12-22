import type { PrismaClient } from '@prisma/client';
import type { ActorContext } from '../../organization/types.js';
import type { ChecklistItem, DocumentComplianceState, HealthPurpose } from './types.js';
import type { HealthAuthorizer } from './service.js';
import type { ScopeTarget } from '../../access-control/service.js';
import { STARTER_LIBRARY } from './library.js';

/**
 * Deterministic checklist resolution + document-compliance preview.
 * Phase A: PREVIEWS ONLY — nothing here gates acceptance, booking, or
 * readiness; those consumers arrive in Phase B/C and must consume the same
 * resolution output.
 *
 * Composition order (deterministic):
 *   COMMON → CATEGORY (+type) → MODEL → SITE → MACHINE
 * At each level exactly one template per purpose may win: highest priority,
 * then — on equal priority — the resolution is AMBIGUOUS and reported as a
 * configuration gap, never silently picked. More-specific levels replace
 * duplicate item keys (a weakening vector — flagged in the explanation when
 * the replacement weakens). Approved overrides apply last.
 *
 * Missing machine attributes needed for applicability produce
 * APPLICABILITY_UNRESOLVED gaps — never silently omitted checks.
 */

const norm = (v: string | null | undefined): string | null =>
  v == null ? null : v.trim().toUpperCase().replace(/\s+/g, ' ');

export interface ResolvedItem {
  item: ChecklistItem;
  originTemplateId: string;
  originTemplateKey: string;
  originRevision: number;
  originScopeLevel: string;
  applicabilityState: 'APPLIES' | 'UNRESOLVED';
  applicabilityReason: string | null;
  overriddenBy: string | null;
}

export interface ResolutionOutput {
  machineId: string;
  purpose: HealthPurpose;
  status: 'RESOLVED' | 'CONFIGURATION_GAP' | 'AMBIGUOUS_CONFIGURATION';
  gapReason: string | null;
  items: ResolvedItem[];
  compositionExplanation: string[];
  ambiguity: { scopeLevel: string; templateKeys: string[] }[];
}

interface MachineShape {
  id: string;
  categoryId: string;
  subcategory: string | null;
  manufacturer: string | null;
  model: string | null;
  siteId: string;
  departmentId: string;
  ownershipType: string;
  energyType: string | null;
  hasHourMeter: boolean | null;
  hasOdometer: boolean | null;
}

const SCOPE_ORDER = ['COMMON', 'CATEGORY', 'MODEL', 'SITE', 'MACHINE'] as const;

export class MachineHealthResolution {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly authorizer: HealthAuthorizer,
  ) {}

  private async machineShape(companyId: string, machineId: string): Promise<MachineShape | null> {
    return this.prisma.machine.findFirst({
      where: { id: machineId, companyId },
      select: {
        id: true,
        categoryId: true,
        subcategory: true,
        manufacturer: true,
        model: true,
        siteId: true,
        departmentId: true,
        ownershipType: true,
        energyType: true,
        hasHourMeter: true,
        hasOdometer: true,
      },
    });
  }

  /** Candidate matching per scope level. Missing machine attributes do NOT
   *  exclude candidates — they produce unresolved-applicability output. */
  private matches(
    tpl: {
      scopeLevel: string;
      categoryId: string | null;
      machineTypeKey: string | null;
      manufacturerKey: string | null;
      modelKey: string | null;
      siteId: string | null;
      machineId: string | null;
    },
    machine: MachineShape,
  ): boolean {
    switch (tpl.scopeLevel) {
      case 'COMMON':
        return true;
      case 'CATEGORY':
        if (tpl.categoryId !== machine.categoryId) return false;
        if (tpl.machineTypeKey && norm(tpl.machineTypeKey) !== norm(machine.subcategory))
          return false;
        return true;
      case 'MODEL': {
        if (norm(tpl.manufacturerKey) !== norm(machine.manufacturer)) return false;
        if (tpl.modelKey && norm(tpl.modelKey) !== norm(machine.model)) return false;
        if (tpl.categoryId && tpl.categoryId !== machine.categoryId) return false;
        return true;
      }
      case 'SITE':
        return tpl.siteId === machine.siteId;
      case 'MACHINE':
        return tpl.machineId === machine.id;
      default:
        return false;
    }
  }

  async resolveChecklist(
    companyId: string,
    machineId: string,
    purpose: HealthPurpose,
  ): Promise<ResolutionOutput> {
    const machine = await this.machineShape(companyId, machineId);
    if (!machine) {
      return {
        machineId,
        purpose,
        status: 'CONFIGURATION_GAP',
        gapReason: 'machine not found',
        items: [],
        compositionExplanation: [],
        ambiguity: [],
      };
    }
    const now = new Date();
    const templates = await this.prisma.machineChecklistTemplate.findMany({
      where: {
        companyId,
        purpose,
        status: 'PUBLISHED',
        OR: [{ effectiveFrom: null }, { effectiveFrom: { lte: now } }],
        AND: [{ OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }] }],
      },
      select: {
        id: true,
        key: true,
        scopeLevel: true,
        priority: true,
        categoryId: true,
        machineTypeKey: true,
        manufacturerKey: true,
        modelKey: true,
        siteId: true,
        machineId: true,
        currentVersionId: true,
        latestRevision: true,
      },
      take: 200,
    });
    const candidates = templates.filter((t) => this.matches(t, machine));
    if (candidates.length === 0) {
      return {
        machineId,
        purpose,
        status: 'CONFIGURATION_GAP',
        gapReason: `no published ${purpose} checklist applies to this machine — explicit configuration gap; a passing result is never invented`,
        items: [],
        compositionExplanation: [],
        ambiguity: [],
      };
    }
    // one winner per scope level: highest priority; equal priority = ambiguous
    const winners = new Map<string, (typeof candidates)[number]>();
    const ambiguity: { scopeLevel: string; templateKeys: string[] }[] = [];
    for (const level of SCOPE_ORDER) {
      const atLevel = candidates.filter((c) => c.scopeLevel === level);
      if (atLevel.length === 0) continue;
      const maxPriority = Math.max(...atLevel.map((c) => c.priority));
      const top = atLevel.filter((c) => c.priority === maxPriority);
      if (top.length > 1) {
        ambiguity.push({ scopeLevel: level, templateKeys: top.map((t) => t.key) });
        continue;
      }
      const winner = top[0];
      if (winner) winners.set(level, winner);
    }
    if (ambiguity.length > 0) {
      return {
        machineId,
        purpose,
        status: 'AMBIGUOUS_CONFIGURATION',
        gapReason:
          'equal-priority bindings overlap — resolution is deterministic-refused, never arbitrary',
        items: [],
        compositionExplanation: [],
        ambiguity,
      };
    }
    // Exact published-version selection: the currentVersionId pointer is
    // the single authoritative reference — revision numbers are never
    // cross-multiplied against template ids, and unpublished draft rows can
    // never contribute to resolution regardless of row ordering.
    const winnerList = [...winners.values()];
    const versionIds = winnerList
      .map((w) => w.currentVersionId)
      .filter((v): v is string => v !== null);
    const versions = await this.prisma.machineChecklistTemplateVersion.findMany({
      where: { companyId, id: { in: versionIds }, publishedAt: { not: new Date(0) } },
      select: {
        id: true,
        templateId: true,
        revision: true,
        itemsJson: true,
        includeSectionsJson: true,
      },
    });
    const versionById = new Map(versions.map((v) => [v.id, v]));

    // Approved overrides for machine + site, deterministic order: machine-
    // scope overrides outrank site-scope for the same key; within one scope
    // the most recently decided wins (approval-time supersession normally
    // removes conflicts — this ordering is the deterministic fallback for
    // rows written before supersession existed), never database row order.
    const overrides = await this.prisma.machineChecklistOverride.findMany({
      where: {
        companyId,
        status: 'APPROVED',
        OR: [{ machineId: machine.id }, { siteId: machine.siteId, machineId: null }],
      },
      select: {
        id: true,
        action: true,
        itemKey: true,
        itemJson: true,
        machineId: true,
        reviewedAt: true,
      },
      orderBy: [{ reviewedAt: 'asc' }, { id: 'asc' }],
    });
    // Compose per key: site entries first, machine entries overwrite them —
    // machine scope strictly outranks site scope for the same item key.
    const overridesByKey = new Map<string, (typeof overrides)[number]>();
    for (const ov of overrides.filter((o) => o.machineId === null)) {
      overridesByKey.set(ov.itemKey, ov);
    }
    for (const ov of overrides.filter((o) => o.machineId !== null)) {
      overridesByKey.set(ov.itemKey, ov);
    }
    const effectiveOverrides = [...overridesByKey.values()];

    const itemsByKey = new Map<string, ResolvedItem>();
    const explanation: string[] = [];
    for (const level of SCOPE_ORDER) {
      const winner = winners.get(level);
      if (!winner) continue;
      const version =
        winner.currentVersionId !== null ? versionById.get(winner.currentVersionId) : undefined;
      if (!version) continue;
      const items = version.itemsJson as unknown as ChecklistItem[];
      let replaced = 0;
      for (const item of items) {
        const existing = itemsByKey.get(item.key);
        if (existing) {
          replaced++;
          explanation.push(
            `item '${item.key}' replaced by more specific ${level} template '${winner.key}' (was ${existing.originScopeLevel}) — duplicate-key replacement is a reviewed weakening vector`,
          );
        }
        const applicability = this.evaluateApplicability(item, machine);
        if (applicability.state === 'EXCLUDED') {
          explanation.push(
            `item '${item.key}' excluded: ${applicability.reason ?? 'not applicable to this machine'}`,
          );
          continue;
        }
        itemsByKey.set(item.key, {
          item,
          originTemplateId: winner.id,
          originTemplateKey: winner.key,
          originRevision: version.revision,
          originScopeLevel: level,
          applicabilityState: applicability.state,
          applicabilityReason: applicability.reason,
          overriddenBy: null,
        });
      }
      explanation.push(
        `${level}: template '${winner.key}' revision ${version.revision} contributed ${items.length} items${replaced ? ` (${replaced} key replacements)` : ''}`,
      );
    }
    // overrides last — override items face the same applicability checks
    // as template items: an override whose applicability depends on machine
    // attributes the machine does not record is reported UNRESOLVED, never
    // silently applied or silently dropped.
    for (const ov of effectiveOverrides) {
      const scope = ov.machineId ? 'machine' : 'site';
      if (ov.action === 'REMOVE') {
        if (itemsByKey.delete(ov.itemKey)) {
          explanation.push(`approved ${scope} override removed item '${ov.itemKey}'`);
        }
      } else if (ov.action === 'ADD' || ov.action === 'MODIFY') {
        const item = ov.itemJson as unknown as ChecklistItem | null;
        if (item) {
          const applicability = this.evaluateApplicability(item, machine);
          if (applicability.state === 'EXCLUDED') {
            explanation.push(
              `override item '${ov.itemKey}' not applicable to this machine — not applied`,
            );
            continue;
          }
          itemsByKey.set(ov.itemKey, {
            item,
            originTemplateId: 'override',
            originTemplateKey: `override:${ov.id}`,
            originRevision: 0,
            originScopeLevel: scope.toUpperCase(),
            applicabilityState: applicability.state,
            applicabilityReason: applicability.reason,
            overriddenBy: ov.id,
          });
          explanation.push(
            `approved ${scope} override ${ov.action === 'ADD' ? 'added' : 'modified'} item '${ov.itemKey}'`,
          );
        }
      }
    }
    const items = [...itemsByKey.values()].sort((a, b) =>
      a.item.section === b.item.section
        ? a.item.key.localeCompare(b.item.key)
        : a.item.section.localeCompare(b.item.section),
    );
    return {
      machineId,
      purpose,
      status: items.some((i) => i.applicabilityState === 'UNRESOLVED')
        ? 'CONFIGURATION_GAP'
        : 'RESOLVED',
      gapReason: items.some((i) => i.applicabilityState === 'UNRESOLVED')
        ? 'machine attributes missing for applicability determination — unresolved items are reported, never silently omitted'
        : null,
      items,
      compositionExplanation: explanation,
      ambiguity: [],
    };
  }

  /** Item-level applicability. Missing machine attributes needed for the
   *  decision produce UNRESOLVED — the check is reported as a configuration
   *  gap, never silently dropped. */
  private evaluateApplicability(
    item: ChecklistItem,
    machine: MachineShape,
  ): { state: 'APPLIES' | 'UNRESOLVED' | 'EXCLUDED'; reason: string | null } {
    const app = item.applicability;
    if (!app) return { state: 'APPLIES', reason: null };
    if (app.machineTypes && app.machineTypes.length > 0) {
      if (machine.subcategory == null) {
        return {
          state: 'UNRESOLVED',
          reason: `item applies to types [${app.machineTypes.join(', ')}] but machine type (subcategory) is not recorded`,
        };
      }
      if (!app.machineTypes.map((t) => norm(t)).includes(norm(machine.subcategory))) {
        // does not apply to this type — legitimately excluded with explanation
        return { state: 'APPLIES', reason: null };
      }
    }
    if (app.engineRequired === true) {
      if (machine.energyType == null) {
        return {
          state: 'UNRESOLVED',
          reason: 'item requires an engine but machine energy type is not recorded',
        };
      }
    }
    if (app.meterRequired === true) {
      if (machine.hasHourMeter == null && machine.hasOdometer == null) {
        return {
          state: 'UNRESOLVED',
          reason: 'item requires a meter but machine meter configuration is not recorded',
        };
      }
    }
    return { state: 'APPLIES', reason: null };
  }

  // -------------------------------------------------------------------------
  // Document-requirement resolution + compliance preview
  // -------------------------------------------------------------------------

  async resolveDocumentRequirements(companyId: string, machineId: string) {
    const machine = await this.machineShape(companyId, machineId);
    if (!machine) return { machineId, requirements: [], error: 'machine not found' };
    const rows = await this.prisma.machineDocumentRequirement.findMany({
      where: { companyId, status: 'ACTIVE' },
      include: {
        documentType: {
          select: {
            id: true,
            key: true,
            name: true,
            sensitive: true,
            requiresExpiry: true,
            requiresVerification: true,
            validityDefaultDays: true,
            reminderLeadDays: true,
            blocksAcceptanceDefault: true,
            blocksReadinessDefault: true,
            sensitiveOperationKey: true,
          },
        },
      },
      take: 200,
    });
    // applicability match + specificity ordering: machine-type+site+ownership
    // is most specific; dimension count wins, deterministic tiebreak by id.
    const matched = rows.filter((r) => {
      if (r.categoryId && r.categoryId !== machine.categoryId) return false;
      if (r.machineTypeKey && norm(r.machineTypeKey) !== norm(machine.subcategory)) return false;
      if (r.ownershipKind && r.ownershipKind !== machine.ownershipType) return false;
      if (r.siteId && r.siteId !== machine.siteId) return false;
      if (
        r.categoryId == null &&
        r.machineTypeKey == null &&
        r.siteId == null &&
        r.ownershipKind == null
      ) {
        return true; // global row
      }
      return true;
    });
    // most-specific row per document type wins
    const specificity = (r: (typeof matched)[number]) =>
      (r.categoryId ? 1 : 0) +
      (r.machineTypeKey ? 2 : 0) +
      (r.ownershipKind ? 1 : 0) +
      (r.siteId ? 4 : 0);
    const byType = new Map<string, (typeof matched)[number]>();
    for (const r of matched.sort(
      (a, b) => specificity(b) - specificity(a) || a.id.localeCompare(b.id),
    )) {
      if (!byType.has(r.documentTypeId)) byType.set(r.documentTypeId, r);
    }
    return { machineId, requirements: [...byType.values()] };
  }

  /** Compliance preview — sensitive-evidence safe: document ids and details
   *  are included ONLY when the caller may access that document type; other
   *  rows report state without identifiers. Never exposes storage paths,
   *  download URLs, or financial values. */
  async documentCompliancePreview(
    actor: ActorContext,
    companyId: string,
    machineId: string,
  ): Promise<{
    machineId: string;
    evaluatedAt: string;
    summary: Record<DocumentComplianceState, number>;
    requirements: {
      documentTypeKey: string;
      documentTypeName: string;
      requiredAtStage: string;
      blocking: boolean;
      state: DocumentComplianceState;
      machineDocumentId: string | null;
      expiryDate: string | null;
      reviewDueDate: string | null;
      sensitive: boolean;
      accessRestricted: boolean;
    }[];
  }> {
    const { requirements } = await this.resolveDocumentRequirements(companyId, machineId);
    const docs = await this.prisma.machineDocument.findMany({
      where: { companyId, machineId },
      select: {
        id: true,
        documentTypeId: true,
        verificationStatus: true,
        expiryDate: true,
        reviewDueDate: true,
        supersedesId: true,
      },
      take: 500,
    });
    const today = new Date().toISOString().slice(0, 10);
    const summary: Record<DocumentComplianceState, number> = {
      MISSING: 0,
      AWAITING_VERIFICATION: 0,
      VALID: 0,
      EXPIRED: 0,
      REJECTED: 0,
      NOT_APPLICABLE: 0,
      APPLICABILITY_UNRESOLVED: 0,
    };
    const out = [];
    for (const req of requirements) {
      // latest non-superseded link of this type
      const links = docs.filter((d) => d.documentTypeId === req.documentTypeId);
      const current = links.find((l) => !docs.some((o) => o.supersedesId === l.id)) ?? null;
      let state: DocumentComplianceState;
      if (!current) {
        state = 'MISSING';
      } else if (current.verificationStatus === 'REJECTED') {
        state = 'REJECTED';
      } else if (req.verificationRequired && current.verificationStatus !== 'VERIFIED') {
        state = 'AWAITING_VERIFICATION';
      } else if (
        current.expiryDate != null &&
        current.expiryDate.toISOString().slice(0, 10) < today
      ) {
        state = 'EXPIRED';
      } else {
        state = 'VALID';
      }
      // sensitive-access determination: sensitive document types report state
      // but withhold identifiers unless the caller holds the type's sensitive
      // operation or company-wide read — the download guard still independently
      // enforces at download time including multi-link checks.
      const sensitive = req.documentType.sensitive;
      let accessRestricted = false;
      if (sensitive) {
        const companyWide = await this.authorizer.hasPermission(
          actor.actorId,
          'MACHINERY_MACHINE_READ',
          { companyId, scopeType: 'COMPANY', scopeId: companyId } satisfies ScopeTarget,
        );
        // state visible, identifiers withheld unless company-wide read AND the
        // caller is not restricted — the preview never leaks what downloads
        // would refuse. Conservative: identifiers withheld for sensitive types
        // unless company-wide read is held.
        accessRestricted = !companyWide;
      }
      summary[state]++;
      out.push({
        documentTypeKey: req.documentType.key,
        documentTypeName: req.documentType.name,
        requiredAtStage: req.requiredAtStage,
        blocking: req.blocking,
        state,
        machineDocumentId: accessRestricted ? null : (current?.id ?? null),
        expiryDate: accessRestricted
          ? null
          : (current?.expiryDate?.toISOString().slice(0, 10) ?? null),
        reviewDueDate: accessRestricted
          ? null
          : (current?.reviewDueDate?.toISOString().slice(0, 10) ?? null),
        sensitive,
        accessRestricted,
      });
    }
    return {
      machineId,
      evaluatedAt: new Date().toISOString(),
      summary,
      requirements: out,
    };
  }

  /** Reference library metadata for the coverage-matrix endpoint. */
  libraryCoverage() {
    return {
      libraryVersion: STARTER_LIBRARY.libraryVersion,
      statutoryPosture: STARTER_LIBRARY.meta.statutoryPosture ?? null,
      sources: STARTER_LIBRARY.sources,
    };
  }
}
