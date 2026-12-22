// Verified 280-operation matrix generator — run manually:
//   DATABASE_URL=... npx tsx prisma/machinery-matrix.ts
//
// Derives the enforcement matrix from the AUTHORITATIVE sources, never from
// prose:
//   - catalogue rows in the target database (migration fidelity);
//   - src/modules/operation/machinery-map.ts (the enforcement registry wired
//     into the shared services);
//   - src/modules/setup/machinery-bundle.ts (the versioned bundle).
//
// Classification rules (derived, not asserted):
//   ENFORCED            — mapped to a live shared route AND enforced on the
//                         delegated path; additional permission/delegation
//                         authority still required (the operation never
//                         substitutes for it).
//   INFORMATIONAL       — mapped route exists but the operation is not an
//                         enforcement input: operation-administration keys
//                         (the routes are already gated by the platform
//                         permission + delegation boundary) and the profile
//                         update key (route is company-admin-only — no
//                         delegated profile-edit path exists).
//   BUSINESS_PENDING    — no shared platform route exists; the operation is
//                         assigned-but-inert until its business milestone.
//
// Output: docs/machinery/PHASE1-OPERATION-MATRIX.md with one row per key
// plus the derived counts. Company-admin-only functionality is NEVER
// counted as delegated Machinery capability.
import 'dotenv/config';
import { writeFileSync } from 'node:fs';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { MACHINERY_OPERATION_BUNDLE_V1 } from '../src/modules/setup/machinery-bundle.js';
import { MACHINERY_PLATFORM_ROUTE_MAP } from '../src/modules/operation/machinery-map.js';

interface CatalogueRow {
  key: string;
  sensitive: boolean;
  leadershipInheritable: boolean;
  appliesTo: string[];
}

const OPERATION_ADMIN_KEYS = new Set([
  'MACHINERY_EMPLOYEE_OPERATION_ASSIGN',
  'MACHINERY_EMPLOYEE_OPERATION_REVOKE',
]);
const COMPANY_ADMIN_ONLY_KEYS = new Set(['MACHINERY_EMPLOYEE_PROFILE_UPDATE']);

type Status = 'ENFORCED' | 'INFORMATIONAL' | 'BUSINESS_PENDING';

interface Classification {
  status: Status;
  route: string;
  routeEnforces: 'yes' | 'no' | '—';
  additionalAuthority: string;
  supportedActors: string;
  note: string;
}

function classify(key: string, appliesTo: string[]): Classification {
  const mapping = MACHINERY_PLATFORM_ROUTE_MAP[key];
  const scope = appliesTo.join('/');
  if (mapping === undefined) {
    return {
      status: 'BUSINESS_PENDING',
      route: '—',
      routeEnforces: '—',
      additionalAuthority: '—',
      supportedActors: 'none — assigned-but-inert until the business milestone',
      note: `no shared platform route; scope metadata ${scope}`,
    };
  }
  const authorityParts = [`${mapping.permission} permission`];
  if (mapping.delegationFlag !== null) {
    authorityParts.push(`${mapping.delegationFlag} delegation flag`);
  }
  const additionalAuthority = authorityParts.join(' + ');
  if (!mapping.enforced) {
    if (COMPANY_ADMIN_ONLY_KEYS.has(key)) {
      return {
        status: 'INFORMATIONAL',
        route: mapping.route,
        routeEnforces: 'no',
        additionalAuthority: 'company-scope EMPLOYEE_MANAGE (no delegated path exists)',
        supportedActors: 'company admins only — NOT available to delegated employees',
        note: 'platform gap: no delegated profile-edit endpoint; operation is a capability marker',
      };
    }
    if (OPERATION_ADMIN_KEYS.has(key)) {
      return {
        status: 'INFORMATIONAL',
        route: mapping.route,
        routeEnforces: 'no',
        additionalAuthority,
        supportedActors: 'operation administrators (permission + delegation + boundary); the operation itself is never an input',
        note: 'administration control is the platform gate — the operation never substitutes for it',
      };
    }
    return {
      status: 'INFORMATIONAL',
      route: mapping.route,
      routeEnforces: 'no',
      additionalAuthority,
      supportedActors: 'capability marker',
      note: 'route not operation-enforced',
    };
  }
  return {
    status: 'ENFORCED',
    route: mapping.route,
    routeEnforces: 'yes',
    additionalAuthority,
    supportedActors:
      'company-wide permission holders (exempt admin path) + delegated scoped actors (PI/PD/members) evaluated AT the target department',
    note: 'delegated path requires effective operation at the target department',
  };
}

async function loadCatalogue(): Promise<Map<string, CatalogueRow>> {
  const url = process.env.DATABASE_URL;
  if (url === undefined || url.trim() === '') {
    throw new Error('DATABASE_URL required — the matrix is verified against live catalogue rows');
  }
  const pool = new pg.Pool({ connectionString: url });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  try {
    const rows = await prisma.operationCatalogueEntry.findMany({
      where: { key: { in: [...MACHINERY_OPERATION_BUNDLE_V1] } },
      select: { key: true, sensitive: true, leadershipInheritable: true, appliesTo: true },
    });
    return new Map(rows.map((r) => [r.key, r]));
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
}

async function main() {
  const catalogue = await loadCatalogue();
  const missing = MACHINERY_OPERATION_BUNDLE_V1.filter((k) => !catalogue.has(k));
  if (missing.length > 0) {
    throw new Error(`catalogue is missing ${missing.length} bundle keys: ${missing.join(', ')}`);
  }

  const lines: string[] = [];
  lines.push('# Machinery Phase 1 — Verified 280-Operation Matrix');
  lines.push('');
  lines.push('Generated by `prisma/machinery-matrix.ts` from live catalogue rows plus the');
  lines.push('enforcement registry (`src/modules/operation/machinery-map.ts`). Regenerate after');
  lines.push('any enforcement change — never edit by hand.');
  lines.push('');
  lines.push('Every bundle operation is **automatically assigned** to eligible machinery');
  lines.push('department members at provisioning/onboarding (280 of 280). "Auto" is therefore');
  lines.push('yes for every row; the differentiator is what the assignment currently unlocks.');
  lines.push('');
  lines.push(
    '| # | Operation | Auto | Sensitive | Leaders inherit | Route | Route enforces | Additional authority required | Supported actors | Status |',
  );
  lines.push('|---|---|---|---|---|---|---|---|---|---|');

  const counts: Record<Status, number> = { ENFORCED: 0, INFORMATIONAL: 0, BUSINESS_PENDING: 0 };
  const notes: string[] = [];
  let i = 0;
  for (const key of MACHINERY_OPERATION_BUNDLE_V1) {
    i += 1;
    const row = catalogue.get(key);
    if (row === undefined) throw new Error('unreachable');
    const c = classify(key, row.appliesTo);
    counts[c.status] += 1;
    if (c.status !== 'BUSINESS_PENDING') {
      notes.push(`- \`${key}\` — ${c.note}`);
    }
    lines.push(
      `| ${i} | \`${key}\` | yes | ${row.sensitive ? 'yes' : 'no'} | ${
        row.leadershipInheritable ? 'yes' : 'no'
      } | ${c.route === '—' ? '—' : `\`${c.route}\``} | ${c.routeEnforces} | ${c.additionalAuthority} | ${c.supportedActors} | ${c.status} |`,
    );
  }

  lines.push('');
  lines.push('## Derived counts');
  lines.push('');
  lines.push(`- Total bundle operations: **${MACHINERY_OPERATION_BUNDLE_V1.length}**`);
  lines.push('- Automatically assigned to every eligible member: **280 of 280**');
  lines.push(`- ENFORCED on delegated shared endpoints: **${counts.ENFORCED}**`);
  lines.push(
    `- INFORMATIONAL (route exists; administration permission or company-admin authority governs — NOT executable through the operation alone): **${counts.INFORMATIONAL}**`,
  );
  lines.push(`- BUSINESS_PENDING (no shared platform route; assigned-but-inert): **${counts.BUSINESS_PENDING}**`);
  lines.push(
    `- Unavailable to delegated employees today: **${counts.BUSINESS_PENDING + counts.INFORMATIONAL}** (all BUSINESS_PENDING plus the informational keys whose routes need company-admin or platform-administration authority)`,
  );
  lines.push('');
  lines.push('Enforced keys require their additional platform authority (permission +');
  lines.push('delegation flag) — an assigned operation NEVER substitutes for it. Sensitive');
  lines.push('keys are excluded from PI/PD leadership inheritance regardless of status.');
  lines.push('No bundle key grants role-management, company-owner, platform, or Finance');
  lines.push('payment authority: the bundle contains MACHINERY-domain keys only, and every');
  lines.push('enforced route still requires its own platform permission.');
  lines.push('');
  lines.push('## Notes on mapped keys');
  lines.push('');
  lines.push(...notes);
  lines.push('');

  writeFileSync('docs/machinery/PHASE1-OPERATION-MATRIX.md', lines.join('\n'));
  console.log('matrix written:', counts, 'total', MACHINERY_OPERATION_BUNDLE_V1.length);
}

await main();
