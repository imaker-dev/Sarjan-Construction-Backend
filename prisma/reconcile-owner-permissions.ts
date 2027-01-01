// Idempotent role-template reconcile — run manually after template changes:
//   npm run db:reconcile
// 1) Grants missing employee keys to COMPANY_OWNER system roles.
// 2) Provisions every approved tenant role template (HO_ADMIN, PROJECT_MANAGER,
//    SITE_ENGINEER, PROJECT_DIRECTOR, PROJECT_INCHARGE, DEPT_HEAD, EMPLOYEE)
//    for companies that are missing them, including new permission grants.
// Never removes or broadens other grants; audits only real changes.
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import {
  withCacheInvalidation,
  installTransactionBoundary,
} from '../src/modules/cache/prisma-extension.js';
import pg from 'pg';
import {
  reconcileDefaultLeaveTypes,
  reconcileDefaultSafetyRecordTypes,
  reconcileHoAdminRoles,
  reconcileOwnerPermissions,
  reconcileSafetyRecordDepartmentOps,
  reconcileMachineryDepartmentOps,
  reconcileRequesterDepartmentOps,
  reconcileRequesterPlacements,
} from '../src/modules/setup/reconcile.js';

const DATABASE_URL = process.env.DATABASE_URL;
if (DATABASE_URL === undefined || DATABASE_URL.trim() === '') {
  console.error('Missing required env DATABASE_URL');
  process.exit(1);
}

const pool = new pg.Pool({ connectionString: DATABASE_URL });
// Script writes produce durable cache-invalidation intents through the
// same extension as app.prisma; the app worker drains them on next pass.
const prisma = withCacheInvalidation(new PrismaClient({ adapter: new PrismaPg(pool) }));
installTransactionBoundary(prisma);

prisma
  .$transaction(
    async (tx) => {
      const a = await reconcileOwnerPermissions(tx);
      const b = await reconcileHoAdminRoles(tx);
      const c = await reconcileDefaultLeaveTypes(tx);
      const c2 = await reconcileDefaultSafetyRecordTypes(tx);
      const d = await reconcileSafetyRecordDepartmentOps(tx);
      const e = await reconcileMachineryDepartmentOps(tx);
      // Requester rollout: operation backfill must precede the placement
      // grant backfill; the role/permission template arrives via b.
      const f = await reconcileRequesterDepartmentOps(tx);
      const g = await reconcileRequesterPlacements(tx);
      return a + b + c + c2 + d + e + f + g;
    },
    { timeout: 60_000, maxWait: 10_000 },
  )
  .then((changed) => {
    console.log(`reconcile complete — ${changed} grant(s) added`);
  })
  .catch((err: unknown) => {
    console.error('reconcile failed:', err instanceof Error ? err.message : 'unknown error');
    process.exitCode = 1;
  })
  .finally(() => {
    void prisma.$disconnect().then(() => {
      void pool.end();
    });
  });
