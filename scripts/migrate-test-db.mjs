#!/usr/bin/env node
// Migrate the DISPOSABLE test database only — fail-closed on both the URL
// shape (mirrors test/integration/test-db-url.ts) and, more importantly,
// the ACTUAL connected database identity before prisma ever runs. This
// exists because shell env syntax (`set` vs `export`) silently fell back
// to .env's dev URL once — the connected-identity check makes that class
// of mistake impossible to repeat.
//
//   node scripts/migrate-test-db.mjs
//   TEST_DATABASE_URL=… node scripts/migrate-test-db.mjs
//
// Never prints credentials or the raw URL.

import { spawnSync } from 'node:child_process';
import pg from 'pg';

const ALLOWED_DB = 'erp_test';
const ALLOWED_PORT = '55432';
const ALLOWED_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const DEFAULT_URL = `postgresql://test:test@127.0.0.1:${ALLOWED_PORT}/${ALLOWED_DB}`;

const url = process.env.TEST_DATABASE_URL ?? DEFAULT_URL;

function fail(msg) {
  console.error(`migrate-test-db: REFUSING — ${msg}`);
  process.exit(1);
}

let parsed;
try {
  parsed = new URL(url);
} catch {
  fail('TEST_DATABASE_URL is not a parseable URL');
}
if (!ALLOWED_HOSTS.has(parsed.hostname) || parsed.port !== ALLOWED_PORT || parsed.pathname !== `/${ALLOWED_DB}`) {
  fail('URL is not the guarded disposable target (loopback:55432/erp_test)');
}

const client = new pg.Client({ connectionString: url });
try {
  await client.connect();
} catch (e) {
  fail(`cannot connect to the test database (${e instanceof Error ? e.message : e})`);
}
const { rows } = await client.query(
  "SELECT current_database() AS db, current_user AS usr, inet_server_addr() IS NOT NULL AS remote",
);
const actual = rows[0];
if (actual.db !== ALLOWED_DB) {
  fail(`connected database is "${actual.db}", expected "${ALLOWED_DB}"`);
}
await client.end();
console.log(`migrate-test-db: verified ${ALLOWED_DB} (user ${actual.usr}) — deploying migrations`);

const res = spawnSync(
  process.execPath,
  ['node_modules/prisma/build/index.js', 'migrate', 'deploy'],
  { env: { ...process.env, DATABASE_URL: url }, stdio: 'inherit' },
);
process.exit(res.status ?? 1);
