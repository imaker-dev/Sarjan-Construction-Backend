// READ-ONLY inventory of pre-existing MACHINERY-category departments —
// run manually:  npx tsx prisma/machinery-inventory.ts
//
// Classifies every DepartmentOperation row on every machinery department:
//   (a) BUNDLE            — part of the versioned Machinery bundle (expected)
//   (b) LEGACY_SPECULATIVE — one of the 7 coarse pre-manifest keys
//   (c) GENERIC_DEFAULT_HINT — non-bundle key whose createdAt closely follows
//       the department's own creation AND has no OPERATION_ENABLED_ON_DEPT
//       audit row — CONSISTENT WITH generic seeding, not proof. Timestamp
//       similarity and missing audit rows are provenance HINTS only.
//   (d) EXPLICIT_GRANT     — non-bundle key with an enabling audit row by a
//       real actor — intentional until proven otherwise; never a cleanup
//       candidate.
//   (e) AMBIGUOUS          — everything else; report for human review.
//
// NOTHING is modified. Removal of any grant is a separate, explicitly
// reviewed action with its own audit rows — this report only informs it.
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import {
  withCacheInvalidation,
  installTransactionBoundary,
} from '../src/modules/cache/prisma-extension.js';
import pg from 'pg';
import { MACHINERY_OPERATION_BUNDLE_V1 } from '../src/modules/setup/machinery-bundle.js';

const LEGACY_KEYS = new Set([
  'MACHINERY_ALLOCATION_REVIEW',
  'MACHINERY_BOOKING_REQUEST',
  'MACHINERY_CHECK_IN_OUT_RECORD',
  'MACHINERY_DAILY_LOG_SUBMIT',
  'MACHINERY_FUEL_RECORD',
  'MACHINERY_MAINTENANCE_REQUEST',
  'PROJECT_MACHINERY_REPORT_VIEW',
]);

const BUNDLE = new Set<string>(MACHINERY_OPERATION_BUNDLE_V1);
const SEED_PROXIMITY_MS = 5_000;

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

async function main() {
  const departments = await prisma.department.findMany({
    where: { category: 'MACHINERY' },
    select: {
      id: true,
      companyId: true,
      code: true,
      name: true,
      status: true,
      scopeType: true,
      createdAt: true,
    },
    orderBy: { createdAt: 'asc' },
  });
  if (departments.length === 0) {
    console.log('no MACHINERY departments found');
    return;
  }
  console.log(`machinery departments: ${departments.length}`);
  for (const dept of departments) {
    const rows = await prisma.departmentOperation.findMany({
      where: { companyId: dept.companyId, departmentId: dept.id },
      orderBy: { operationKey: 'asc' },
    });
    const auditRows = await prisma.auditLog.findMany({
      where: {
        companyId: dept.companyId,
        entityType: 'DEPARTMENT_OPERATION',
        entityId: dept.id,
        action: { in: ['OPERATION_ENABLED_ON_DEPT', 'OPERATION_DISABLED_ON_DEPT'] },
      },
      select: { action: true, changedFields: true, actorId: true, occurredAt: true },
    });
    const auditedKeys = new Set<string>();
    for (const a of auditRows) {
      const fields = (a.changedFields ?? {}) as Record<string, { after?: unknown }>;
      const key = fields.operationKey?.after;
      if (typeof key === 'string') auditedKeys.add(key);
    }

    const missing = [...BUNDLE].filter((k) => !rows.some((r) => r.operationKey === k));
    const inactiveBundle = rows.filter(
      (r) => BUNDLE.has(r.operationKey) && r.status !== 'ACTIVE',
    );
    const classified = { bundle: 0, legacy: [] as string[], hint: [] as string[], explicit: [] as string[], ambiguous: [] as string[] };
    for (const row of rows) {
      if (BUNDLE.has(row.operationKey)) {
        classified.bundle += 1;
        continue;
      }
      if (LEGACY_KEYS.has(row.operationKey)) {
        classified.legacy.push(`${row.operationKey}(${row.status})`);
        continue;
      }
      const nearSeed =
        Math.abs(row.createdAt.getTime() - dept.createdAt.getTime()) <= SEED_PROXIMITY_MS;
      const hasAudit = auditedKeys.has(row.operationKey);
      if (hasAudit) {
        classified.explicit.push(`${row.operationKey}(${row.status})`);
      } else if (nearSeed) {
        classified.hint.push(`${row.operationKey}(${row.status})`);
      } else {
        classified.ambiguous.push(`${row.operationKey}(${row.status})`);
      }
    }
    console.log(`\n${dept.code} ${dept.name} [${dept.status}] scope=${dept.scopeType} id=${dept.id}`);
    console.log(`  bundle keys present: ${classified.bundle}/280, missing: ${missing.length}`);
    if (missing.length > 0 && missing.length <= 10) console.log(`    missing: ${missing.join(', ')}`);
    console.log(`  bundle rows non-ACTIVE (deliberate dept disables — preserved): ${inactiveBundle.length}`);
    console.log(`  legacy speculative keys present: ${classified.legacy.length}${classified.legacy.length > 0 ? ' — ' + classified.legacy.join(', ') : ''}`);
    console.log(`  generic-seed HINTS (review candidates, not proof): ${classified.hint.length}`);
    if (classified.hint.length > 0) console.log(`    ${classified.hint.join(', ')}`);
    console.log(`  explicit audited non-bundle grants (never touch): ${classified.explicit.length}`);
    if (classified.explicit.length > 0) console.log(`    ${classified.explicit.join(', ')}`);
    console.log(`  ambiguous (manual review required): ${classified.ambiguous.length}`);
    if (classified.ambiguous.length > 0) console.log(`    ${classified.ambiguous.join(', ')}`);
  }
}

main()
  .catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
  });
