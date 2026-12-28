// Bounded whole-transaction retry for transient database conflicts
// (serialization failures 40001, deadlocks 40P01, lock timeouts 55P03, and
// Prisma's transaction-conflict marker P2034).
//
// Eligibility rule: only WHOLE transactions are retried — the retried unit
// either fully commits or rolls back, so ledger/audit/outbox effects stay
// exactly-once. Validation and authorization failures (AppError and its
// subclasses thrown inside the callback) never match the conflict codes and
// propagate on the first attempt. After the attempts are exhausted the
// caller gets a documented 409 MACHINE_FUEL_TRANSIENT_TX_CONFLICT — a
// retryable signal, not an unexplained 500.

import { Prisma, type PrismaClient } from '@prisma/client';
import { AppError } from '../../../common/errors/app-error.js';
import { ERR2 } from './types.js';

const TX_CONFLICT_CODES = new Set(['40001', '40P01', '55P03', 'P2034']);
const MAX_TX_ATTEMPTS = 3;

function conflictCodeOf(e: unknown): string | undefined {
  const err = e as { code?: unknown; meta?: unknown } | null;
  const code = typeof err?.code === 'string' ? err.code : undefined;
  if (code !== undefined && TX_CONFLICT_CODES.has(code)) return code;
  // pg driver-adapter wraps the underlying postgres error —
  // meta.driverAdapterError.cause.code carries the SQLSTATE.
  const cause = (err?.meta as { driverAdapterError?: { cause?: { code?: unknown } } } | undefined)
    ?.driverAdapterError?.cause;
  const nested = typeof cause?.code === 'string' ? cause.code : undefined;
  return nested !== undefined && TX_CONFLICT_CODES.has(nested) ? nested : undefined;
}

/** Retry `fn` (a whole prisma.$transaction callback) on transient
 *  serialization/deadlock conflicts; anything else propagates immediately. */
export async function runFuelTx<T>(
  prisma: PrismaClient,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
  opts?: { maxWait?: number; timeout?: number; isolationLevel?: Prisma.TransactionIsolationLevel },
): Promise<T> {
  let lastCode = '';
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt += 1) {
    try {
      return await prisma.$transaction(fn, opts ?? {});
    } catch (e) {
      const code = conflictCodeOf(e);
      if (code === undefined) throw e;
      lastCode = code;
      // brief deterministic backoff — conflicts resolve on the scale of the
      // competing transaction, not seconds.
      await new Promise((r) => setTimeout(r, 20 * (attempt + 1)));
    }
  }
  throw new AppError(
    409,
    ERR2.TX_CONFLICT,
    `concurrent modification (${lastCode}) — the request is safe to retry`,
  );
}
