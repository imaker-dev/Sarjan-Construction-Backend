import {
  ConflictError,
  DomainValidationError,
  ForbiddenError,
  NotFoundError,
} from '../../common/errors/app-error.js';
import { auditEntry } from '../organization/service.js';
import type { ActorContext } from '../organization/types.js';
import { makeSequenceRepos, type SequenceRepos, type SequenceUnitOfWork } from './repository.js';
import {
  PREDEFINED_SEQUENCES,
  formatSequenceCode,
  type CodeSequenceRecord,
  type PreviewSequenceInput,
  type SequenceContext,
  type SequenceEntityKey,
  type UpdateSequenceInput,
} from './types.js';
import type { Prisma } from '@prisma/client';

const DEFAULTS_MAP = new Map(PREDEFINED_SEQUENCES.map((d) => [d.entityKey, d]));

export class SequenceService {
  constructor(
    private readonly uow: SequenceUnitOfWork,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private async assertAdmin(repos: SequenceRepos, actor: ActorContext, companyId: string) {
    const ok = await repos.access.hasAdminRole(actor.actorId, companyId, this.now());
    if (!ok) {
      throw new ForbiddenError('FORBIDDEN', 'Only Company Owner or HO Admin can manage sequences');
    }
  }

  private project(row: CodeSequenceRecord, companyCode: string | null) {
    const meta = DEFAULTS_MAP.get(row.entityKey);
    const nextPreview = formatSequenceCode(row, row.nextNumber, {
      companyCode,
      now: this.now(),
    });
    return {
      id: row.id,
      companyId: row.companyId,
      entityKey: row.entityKey,
      label: meta?.label ?? row.entityKey,
      domain: meta?.domain ?? 'GENERAL',
      prefix: row.prefix,
      separator: row.separator,
      tokenPattern: row.tokenPattern,
      padding: row.padding,
      nextNumber: row.nextNumber.toString(),
      nextPreview,
      resetPolicy: row.resetPolicy,
      lastResetPeriod: row.lastResetPeriod,
      allowManualOverride: row.allowManualOverride,
      isActive: row.isActive,
      version: row.version,
      updatedAt: row.updatedAt,
    };
  }

  async listSequences(actor: ActorContext, companyId: string) {
    return this.uow.run(async (repos) => {
      await this.assertAdmin(repos, actor, companyId);
      let rows = await repos.sequences.listByCompany(companyId);
      if (rows.length < PREDEFINED_SEQUENCES.length) {
        await repos.sequences.seedMissing(companyId);
        rows = await repos.sequences.listByCompany(companyId);
      }
      const companyCode = await repos.companies.findCode(companyId);
      const order = new Map(PREDEFINED_SEQUENCES.map((d, idx) => [d.entityKey, idx]));
      const sorted = [...rows].sort(
        (a, b) => (order.get(a.entityKey) ?? 999) - (order.get(b.entityKey) ?? 999),
      );
      return {
        items: sorted.map((r) => this.project(r, companyCode)),
      };
    });
  }

  async updateSequence(
    actor: ActorContext,
    companyId: string,
    entityKey: SequenceEntityKey,
    input: UpdateSequenceInput,
  ) {
    return this.uow.run(async (repos) => {
      await this.assertAdmin(repos, actor, companyId);
      let existing = await repos.sequences.findByKey(companyId, entityKey);
      if (existing === null) {
        await repos.sequences.seedMissing(companyId);
        existing = await repos.sequences.findByKey(companyId, entityKey);
      }
      if (existing === null) {
        throw new NotFoundError(`CodeSequence ${entityKey} not found`);
      }

      const patch: Parameters<SequenceRepos['sequences']['updateIfVersion']>[3] = {
        updatedByPrincipalId: actor.actorId,
      };
      if (input.prefix !== undefined) {
        const clean = input.prefix.trim().toUpperCase();
        if (clean.length === 0) {
          throw new DomainValidationError('VALIDATION_ERROR', 'prefix must not be blank');
        }
        patch.prefix = clean;
      }
      if (input.separator !== undefined) patch.separator = input.separator;
      if (input.tokenPattern !== undefined) {
        patch.tokenPattern =
          input.tokenPattern !== null && input.tokenPattern.trim().length > 0
            ? input.tokenPattern.trim()
            : null;
      }
      if (input.padding !== undefined) patch.padding = input.padding;
      if (input.nextNumber !== undefined) patch.nextNumber = BigInt(input.nextNumber);
      if (input.resetPolicy !== undefined) patch.resetPolicy = input.resetPolicy;
      if (input.allowManualOverride !== undefined) {
        patch.allowManualOverride = input.allowManualOverride;
      }
      if (input.isActive !== undefined) patch.isActive = input.isActive;

      const updated = await repos.sequences.updateIfVersion(
        companyId,
        entityKey,
        input.expectedVersion,
        patch,
      );
      if (updated === null) {
        throw new ConflictError(
          'CONFLICT',
          'Sequence was modified concurrently; refresh and retry',
        );
      }

      await repos.audit.record(
        auditEntry(actor, {
          action: 'CODE_SEQUENCE_UPDATED',
          entityType: 'CODE_SEQUENCE',
          entityId: updated.id,
          companyId,
          metadata: {
            entityKey,
            prefix: updated.prefix,
            separator: updated.separator,
            tokenPattern: updated.tokenPattern,
            padding: updated.padding,
            nextNumber: updated.nextNumber.toString(),
            resetPolicy: updated.resetPolicy,
            allowManualOverride: updated.allowManualOverride,
            isActive: updated.isActive,
          },
        }),
      );

      const companyCode = await repos.companies.findCode(companyId);
      return this.project(updated, companyCode);
    });
  }

  async previewSequence(
    actor: ActorContext,
    companyId: string,
    entityKey: SequenceEntityKey,
    input: PreviewSequenceInput,
  ) {
    return this.uow.read(async (repos) => {
      await this.assertAdmin(repos, actor, companyId);
      const existing = await repos.sequences.findByKey(companyId, entityKey);
      const fallback = DEFAULTS_MAP.get(entityKey);
      const companyCode = input.companyCode ?? (await repos.companies.findCode(companyId));
      const preview = formatSequenceCode(
        {
          prefix: input.prefix ?? existing?.prefix ?? fallback?.prefix ?? 'SEQ',
          separator: input.separator ?? existing?.separator ?? fallback?.separator ?? '-',
          tokenPattern:
            input.tokenPattern !== undefined
              ? input.tokenPattern
              : (existing?.tokenPattern ?? fallback?.tokenPattern ?? null),
          padding: input.padding ?? existing?.padding ?? fallback?.padding ?? 4,
        },
        input.nextNumber ?? existing?.nextNumber ?? 1n,
        {
          companyCode,
          projectCode: input.projectCode ?? null,
          siteCode: input.siteCode ?? null,
          now: this.now(),
        },
      );
      return { entityKey, preview };
    });
  }

  /**
   * Transaction-safe code resolver for domain services.
   * - If `providedCode` is given and non-empty:
   *   - Allows it when `allowManualOverride` is true (or sequence is inactive).
   *   - Rejects with ValidationError when `allowManualOverride` is false.
   * - If `providedCode` is omitted/empty:
   *   - Allocates the next sequence number atomically inside `tx` and formats it.
   */
  async resolveOrGenerateCode(
    tx: Prisma.TransactionClient,
    companyId: string,
    entityKey: SequenceEntityKey,
    providedCode: string | undefined,
    ctx: SequenceContext = {},
  ): Promise<{ code: string; serial: bigint }> {
    return resolveSequenceCode(tx, companyId, entityKey, providedCode, ctx, this.now());
  }
}

/**
 * Standalone transaction helper so domain repositories can resolve or
 * atomically allocate codes inside their existing `Prisma.TransactionClient`.
 */
export async function resolveSequenceCode(
  tx: Prisma.TransactionClient,
  companyId: string,
  entityKey: SequenceEntityKey,
  providedCode: string | undefined,
  ctx: SequenceContext = {},
  now: Date = new Date(),
): Promise<{ code: string; serial: bigint }> {
  const repos = makeSequenceRepos(tx);
  const trimmed = providedCode?.trim();
  if (trimmed && trimmed.length > 0) {
    let seq = await repos.sequences.findByKey(companyId, entityKey);
    if (seq === null) {
      await repos.sequences.seedMissing(companyId);
      seq = await repos.sequences.findByKey(companyId, entityKey);
    }
    if (seq !== null && seq.isActive && !seq.allowManualOverride) {
      throw new DomainValidationError(
        'MANUAL_CODE_DISABLED',
        `Manual code override is disabled for ${entityKey}`,
      );
    }
    return { code: trimmed, serial: 0n };
  }

  const allocated = await repos.sequences.allocateNext(companyId, entityKey, ctx.now ?? now);
  const companyCode = ctx.companyCode ?? (await repos.companies.findCode(companyId));
  const code = formatSequenceCode(allocated, allocated.serial, {
    ...ctx,
    companyCode,
    now: ctx.now ?? now,
  });
  return { code, serial: allocated.serial };
}
