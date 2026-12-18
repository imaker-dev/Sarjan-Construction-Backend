import { randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';
import type { AuditRecord } from '../organization/types.js';
import {
  PREDEFINED_SEQUENCES,
  currentResetPeriod,
  type CodeSequenceRecord,
  type SequenceEntityKey,
  type SequenceResetPolicy,
} from './types.js';

type Tx = Prisma.TransactionClient;

export interface SequenceRepos {
  tx: Tx;
  sequences: {
    listByCompany(companyId: string): Promise<CodeSequenceRecord[]>;
    findByKey(companyId: string, entityKey: SequenceEntityKey): Promise<CodeSequenceRecord | null>;
    seedMissing(companyId: string): Promise<void>;
    updateIfVersion(
      companyId: string,
      entityKey: SequenceEntityKey,
      expectedVersion: number,
      data: Partial<{
        prefix: string;
        separator: string;
        tokenPattern: string | null;
        padding: number;
        nextNumber: bigint;
        resetPolicy: SequenceResetPolicy;
        lastResetPeriod: string | null;
        allowManualOverride: boolean;
        isActive: boolean;
        updatedByPrincipalId: string;
      }>,
    ): Promise<CodeSequenceRecord | null>;
    allocateNext(
      companyId: string,
      entityKey: SequenceEntityKey,
      now: Date,
    ): Promise<{
      serial: bigint;
      prefix: string;
      separator: string;
      tokenPattern: string | null;
      padding: number;
      allowManualOverride: boolean;
      isActive: boolean;
    }>;
  };
  access: {
    hasAdminRole(principalId: string, companyId: string, at: Date): Promise<boolean>;
  };
  companies: {
    findCode(companyId: string): Promise<string | null>;
  };
  audit: {
    record(entry: AuditRecord): Promise<unknown>;
  };
}

export interface SequenceUnitOfWork {
  run<T>(fn: (repos: SequenceRepos) => Promise<T>): Promise<T>;
  read<T>(fn: (repos: SequenceRepos) => Promise<T>): Promise<T>;
}

const ADMIN_ROLE_KEYS = ['COMPANY_OWNER', 'HO_ADMIN'];

export function makeSequenceRepos(tx: Tx): SequenceRepos {
  const seedMissing = async (companyId: string) => {
    await tx.codeSequence.createMany({
      data: PREDEFINED_SEQUENCES.map((d) => ({
        id: randomUUID(),
        companyId,
        entityKey: d.entityKey,
        prefix: d.prefix,
        separator: d.separator,
        tokenPattern: d.tokenPattern,
        padding: d.padding,
        nextNumber: 1n,
        resetPolicy: d.resetPolicy,
        allowManualOverride: d.allowManualOverride,
        isActive: true,
      })),
      skipDuplicates: true,
    });
  };

  return {
    tx,
    sequences: {
      listByCompany: async (companyId) => {
        const rows = await tx.codeSequence.findMany({
          where: { companyId },
          orderBy: { entityKey: 'asc' },
        });
        return rows as unknown as CodeSequenceRecord[];
      },
      findByKey: async (companyId, entityKey) => {
        const row = await tx.codeSequence.findUnique({
          where: { companyId_entityKey: { companyId, entityKey } },
        });
        return row as unknown as CodeSequenceRecord | null;
      },
      seedMissing,
      updateIfVersion: async (companyId, entityKey, expectedVersion, data) => {
        const res = await tx.codeSequence.updateMany({
          where: { companyId, entityKey, version: expectedVersion },
          data: {
            ...data,
            version: { increment: 1 },
          },
        });
        if (res.count === 0) return null;
        const row = await tx.codeSequence.findUnique({
          where: { companyId_entityKey: { companyId, entityKey } },
        });
        return row as unknown as CodeSequenceRecord | null;
      },
      allocateNext: async (companyId, entityKey, now) => {
        let existing = await tx.codeSequence.findUnique({
          where: { companyId_entityKey: { companyId, entityKey } },
        });
        if (existing === null) {
          await seedMissing(companyId);
          existing = await tx.codeSequence.findUnique({
            where: { companyId_entityKey: { companyId, entityKey } },
          });
        }
        if (existing === null) {
          throw new Error(`Missing CodeSequence for ${entityKey}`);
        }

        const period = currentResetPeriod(existing.resetPolicy, now);
        const rows = await tx.$queryRaw<
          Array<{
            allocated: bigint;
            prefix: string;
            separator: string;
            tokenPattern: string | null;
            padding: number;
            allowManualOverride: boolean;
            isActive: boolean;
          }>
        >`
          UPDATE "CodeSequence"
          SET
            "nextNumber" = CASE
              WHEN "resetPolicy" <> 'NEVER'::"SequenceResetPolicy"
               AND COALESCE("lastResetPeriod", '') <> ${period ?? ''}
              THEN 2
              ELSE "nextNumber" + 1
            END,
            "lastResetPeriod" = CASE
              WHEN "resetPolicy" <> 'NEVER'::"SequenceResetPolicy"
              THEN ${period}
              ELSE "lastResetPeriod"
            END,
            "updatedAt" = NOW()
          WHERE "companyId" = ${companyId}::uuid
            AND "entityKey" = ${entityKey}::"SequenceEntityKey"
          RETURNING
            CASE
              WHEN "resetPolicy" <> 'NEVER'::"SequenceResetPolicy"
               AND COALESCE("lastResetPeriod", '') <> ${period ?? ''}
              THEN 1::bigint
              ELSE ("nextNumber" - 1)
            END AS "allocated",
            "prefix",
            "separator",
            "tokenPattern",
            "padding",
            "allowManualOverride",
            "isActive"`;
        const row = rows[0];
        if (!row) throw new Error(`Failed to allocate sequence for ${entityKey}`);
        return {
          serial: row.allocated,
          prefix: row.prefix,
          separator: row.separator,
          tokenPattern: row.tokenPattern,
          padding: row.padding,
          allowManualOverride: row.allowManualOverride,
          isActive: row.isActive,
        };
      },
    },
    access: {
      hasAdminRole: async (principalId, companyId, at) => {
        const count = await tx.roleAssignment.count({
          where: {
            principalId,
            companyId,
            revokedAt: null,
            AND: [
              { OR: [{ effectiveFrom: null }, { effectiveFrom: { lte: at } }] },
              { OR: [{ effectiveTo: null }, { effectiveTo: { gt: at } }] },
            ],
            role: { key: { in: ADMIN_ROLE_KEYS } },
          },
        });
        return count > 0;
      },
    },
    companies: {
      findCode: async (companyId) => {
        const c = await tx.company.findUnique({
          where: { id: companyId },
          select: { code: true },
        });
        return c?.code ?? null;
      },
    },
    audit: {
      record: async (entry) =>
        tx.auditLog.create({ data: entry as unknown as Prisma.AuditLogCreateInput }),
    },
  };
}

export class PrismaSequenceUnitOfWork implements SequenceUnitOfWork {
  constructor(private readonly prisma: PrismaClient) {}
  run<T>(fn: (repos: SequenceRepos) => Promise<T>): Promise<T> {
    return this.prisma.$transaction((tx) => fn(makeSequenceRepos(tx)));
  }
  read<T>(fn: (repos: SequenceRepos) => Promise<T>): Promise<T> {
    return fn(makeSequenceRepos(this.prisma));
  }
}
