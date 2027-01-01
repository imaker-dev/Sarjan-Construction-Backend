import fp from 'fastify-plugin';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import type { FastifyInstance } from 'fastify';
import {
  withCacheInvalidation,
  installTransactionBoundary,
} from '../modules/cache/prisma-extension.js';

declare module 'fastify' {
  interface FastifyInstance {
    prisma: PrismaClient;
  }
}

// Explicit pool sizing — pg defaults are max:10 / idle:10s / no connect
// timeout; a bounded connect timeout keeps a dead database from holding
// requests forever.
const POOL_CONFIG: pg.PoolConfig = {
  max: 10,
  idleTimeoutMillis: 10_000,
  connectionTimeoutMillis: 5_000,
};

export default fp(
  async function prismaPlugin(app: FastifyInstance) {
    // Prisma 7: queries run through the pg driver adapter. The pool is
    // caller-owned — we create and close it; PrismaClient only disconnects.
    const pool = new pg.Pool({
      ...POOL_CONFIG,
      connectionString: app.config.DATABASE_URL,
    });
    pool.on('error', (err) => {
      app.log.error({ err }, 'unexpected idle postgres client error');
    });
    // The cache write-hooks ride inside every business transaction — writes
    // enqueue durable CacheInvalidationIntent rows, and the $transaction
    // boundary wrapper flushes generation bumps strictly AFTER commit (tx
    // clients inherit the extension, so workers/jobs are covered with no
    // call-site edits).
    const prisma = withCacheInvalidation(new PrismaClient({ adapter: new PrismaPg(pool) }));
    installTransactionBoundary(prisma);

    app.decorate('prisma', prisma);

    app.addHook('onClose', async () => {
      await prisma.$disconnect();
      await pool.end();
    });
  },
  { name: 'prisma' },
);
