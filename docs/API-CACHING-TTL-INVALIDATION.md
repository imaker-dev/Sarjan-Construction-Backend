# GET Response Caching — TTL & Automatic Invalidation (hardened)

Server-side, generation-stamped Redis cache for authorized JSON `GET` responses.
Implemented in `src/modules/cache/` and wired in `src/app.ts` (`buildApp`).
This document is the delivery record: classification of every GET route, the
exact consistency model, failure behavior, verification results and known
limitations.

> **Status:** implemented and verified on disposable test infra
> (`erp_test` Postgres `127.0.0.1:55432` + `redis://127.0.0.1:56379`).
> **Rollout posture: enabled by default** — `GET_CACHE_ENABLED` defaults to
> on; set `GET_CACHE_ENABLED=false` to opt out per environment. Required
> migration: `20270402000000_cache_invalidation_intents` (applied via
> `prisma migrate deploy`).

---

## 1. Consistency model — the exact guarantee

**Generation tokens, not counters.** Each (scope, tag) generation key holds a
random UUID. A bump *replaces* the token (`SET`, not `INCR`). An entry key
embeds a hash of every generation token read before the data query, so any
committed change to a dependency makes all older entries **unreachable by
construction** — they are never served, only eventually evicted by TTL.

**Bumps are post-commit only.** The original design bumped generations inside
the transaction, which allowed a window where a new generation existed but the
old committed data was still visible — a concurrent fill could store pre-commit
data under the new generation. That path no longer exists:

- **Interactive transactions** (`$transaction`, `uow.run`, all repository
  write paths): `installTransactionBoundary` wraps `client.$transaction` in an
  AsyncLocalStorage collector (`prisma-extension.ts`). Write hooks inside the
  tx (a) enqueue a durable `CacheInvalidationIntent` row **in the same tx**
  via the real tx-bound client (captured from the callback — Prisma's
  `getExtensionContext` does not expose delegates), and (b) record their tags
  in the collector. When `$transaction` resolves — strictly **after commit** —
  the collector flushes: bump each scope's tags, then mark intents delivered.
  Rollback discards intents and tags together; nothing was bumped.

- **Standalone writes**: the intent row is committed *before* the write
  (durable-first: a failed write leaves a harmless spurious intent), then the
  post-write bump + mark-delivered runs immediately. A worker that bumps an
  intent early is self-correcting because the authoritative post-write bump
  always follows the commit.

- **Batch `$transaction([...])`**: ALS context spans the batch but no tx-bound
  client exists; intents commit on the root client (possible spurious intent
  on rollback = harmless over-invalidation; still durable on crash).

**Stated guarantee:** a `GET` whose request begins *after* a mutation's success
response computes entry keys from generation tokens that post-date the commit —
no entry written from pre-commit data can satisfy them. A `GET` *concurrent*
with the mutation may legitimately return either old or new committed state.

**Cross-instance committed-state probe.** Before serving any hit, the wrapper
runs an indexed `LIMIT 1` probe against the delivery table
(`hasPendingInvalidations`): any committed-but-undelivered intent whose
`(scope, tags)` overlaps the candidate entry makes every API instance return
`BYPASS:pending` and take the authorized DB read instead. This closes the
crash window *by instance, not by poll*: between a commit and its delivered
bump, the affected (scope, tag) space bypasses caching on **all** processes —
a dead process's stale entries cannot be served by a live one, and a live
process that missed a bump still refuses the stale entry. Probe failure fails
closed the same way (`BYPASS:pending-probe`).

**Crash window:** commit → flush is in-process. A crash between them leaves
the intent rows committed and undelivered; the probe above makes the overlap
uncacheable on every instance until a worker delivers (or the restarted
process's own flush lands). Stale content is therefore *unreachable*, not
merely eventually-bumped — the residual gap is only for mutations whose
intent commit itself was never reached (i.e. the business tx didn't commit
either, so there is nothing to invalidate).

**Unsafe gate (fail-closed reads).** If any required bump fails — post-commit
flush, worker delivery, or a `null`/per-command-errored pipeline — the service
flips to `unsafe`: every subsequent read bypasses the cache (authorized DB
read, `x-cache: BYPASS:redis`) until a clean worker pass drains the queue and
clears the flag. Stale entries are never served while invalidation is
known-broken. Worker `start()` marks unsafe until its first clean pass, so a
restart cannot silently resurrect pre-crash entries.

**Generation seeding is reset-proof.** A missing generation key is recreated
with a fresh random token (`SET NX` + re-read, results checked) — never a
fixed seed — so a Redis flush/restart can never make old entries reachable
again: the token value inside their key can never recur.

## 2. Durable delivery

`CacheInvalidationIntent` (migration `20270402000000_cache_invalidation_intents`)
replaces the `createdAt,id` watermark scan. Every tag-producing write persists
its intent **in the same transaction** as the business change:

- Per-event delivery state (`deliveredAt`, `attempts`, `lastAttemptAt`,
  `lastError`) — no watermark; a transaction that inserts early but commits
  late is simply "not yet delivered" and is claimed on the next pass.
- Workers claim batches under `FOR UPDATE SKIP LOCKED` — concurrent workers
  never double-hold a row; a crash mid-batch leaves rows pending. Claim
  eligibility is delayed by `GET_CACHE_INV_CLAIM_DELAY_SEC` (default **3 s**,
  configurable, `0` valid): a scheduling optimization that lets the owning
  post-commit flush win delivery — it is **not** a correctness mechanism.
  Correctness at delay `0` is proven deterministically (test K): an intent
  row is invisible to `SKIP LOCKED` claimants while its transaction is
  uncommitted, so no worker can ever deliver it early regardless of delay.
- Delivered is marked **only after a confirmed bump** (`bump()` inspects every
  pipeline result and any null/disconnected outcome; false ⇒ row reschedules
  with `attempts × 2s` backoff and the service goes unsafe).
- **Intent persistence is atomic with the business tx.** An in-tx enqueue
  failure throws — the surrounding business transaction rolls back rather
  than commit without its intent (a mutation that cannot record its
  invalidation does not commit). A standalone-write resolve/enqueue failure
  flips `unsafe` instead of silently continuing.
- Batches bounded at 100/pass; loops drain a full queue. Delivery is a token
  rotation — replays are harmless (extra refills, never stale data).
- Notification `OutboxEvent` delivery status is untouched; the cache has its
  own delivery table.
- Structural/authz writes (roleAssignment, memberships, operations,
  permissions) produce intents through the same hook — no dependence on
  business-event emission.
- Raw-SQL write sites (which hooks cannot see) call `signalRawWrite(tx, …)`
  explicitly at 12 sites: DepartmentOperation inserts, LeaveBalance updates
  (4), reconcile jobs (3), MonitorCursor, inspection-occurrence updates (2),
  Permission inserts.

## 3. Authorization on cache hits

The wrapper (`plugin.ts`, `onRoute`) runs *inside* the handler — after every
`preHandler`. `app.authenticate`, `tenantCompanyGuard`, and the route's live
`requirePermission`/`requireAnyScopePermission`/`requireOperation` checks all
execute on every request, hit or miss. Entries are per-principal
(`principalId` in the key) plus `vis:<principalId>` and `authz:<companyId>`
generation tags — any committed authz write revokes readability of old
entries.

**Scheduled revocation without a mutation** is handled by the entry envelope
`{d, e}`: `e` = `nextAuthzBoundaryMs()` — the earliest instant the caller's
access can change on the clock alone, covering every time-effective field the
live authz queries actually evaluate: `roleAssignment.effectiveTo` /
`effectiveFrom` (scheduled expiry *and* scheduled activation), 
`employeeOperation.expiresAt`, and `departmentMembership.endedAt` /
`startedAt` (future activations refresh under-inclusive entries; past
`startedAt` values are filtered so they cannot poison the boundary). Hits
past `e` count as misses and the entry's Redis TTL is capped at the same
instant — no database write required.

**Honest boundary:** service-level authorization that runs *inside* the handler
(audience filtering in the service body, per-record ownership checks) is NOT
re-executed on a hit — the route's `preHandler` authz is what runs. Where the
preHandler is the full gate this is exact; routes whose service does
additional per-record filtering rely on actor-specific keys + `vis:`/`authz:`
generations to revoke access when the underlying grant changes, and on
`e`-boundaries when it lapses on the clock. Sensitive and non-sensitive
projections never share entries (per-principal keys; audience-affecting
writes bump `vis:`/`authz:`/`dom:` tags).

Errors, non-200 statuses, streams, buffers and oversized bodies are never
stored. `reply.send(payload)` and `reply.code().send()` responses are captured
by the wrapper (many handlers respond via `send`), so classification is
truthful for them.

## 4. Classification & write-path coverage

`classifyGetRoute()` assigns every registered GET a `{ns, ttl, domains}`
policy or an exclusion reason — deterministic, no "maybe" state.

**Live route table: 331 GET routes → 295 cached, 36 excluded, 0 unclassified.**
The excluded set covers all `/pdf` and `/print` variants and every
stream/binary/signed-URL/identity-lookup/preview/queue/platform-scope route
(table in §Inventory).

Write interception covers every Prisma `create/createMany/update/updateMany/
upsert/delete/deleteMany` on all mapped domain, org and authz models;
`outboxEvent` creates map event-type→domain tags; raw writes use
`signalRawWrite`.

**Coverage defect fixed in the acceptance pass:** `Document` writes bump
`dom:document`, but the document-list GETs (`/employees/:id/documents`,
`/org/sites/:id/documents`, `/labour-contractors/:id/documents`,
`/labours/:id/documents`, etc.) were tagged only `org`/`labour` — they could
serve stale until TTL. Their route policies now include the `document`
domain; test M proves a document-register write forces the next list read
to MISS.

**Client inventory** (every `new PrismaClient` in the repo):
`src/plugins/prisma.ts` is the only runtime client and carries the full
extension + transaction boundary; all in-process workers/reconcile jobs share
`app.prisma`. The repo's administrative scripts
(`prisma/bootstrap.ts`, `prisma/seed.ts`,
`prisma/reconcile-owner-permissions.ts`, `prisma/machinery-inventory.ts`)
wrap their clients in `withCacheInvalidation` — their writes emit durable
intents which the running app's worker then drains (or the probe keeps the
affected space uncached until it does). `prisma/machinery-matrix.ts` is
read-only and intentionally unwrapped.

**Known uncovered paths:** writes performed through a *different*
`PrismaClient` that skips the wrapper (a future script constructing a bare
client), direct SQL/psql sessions, and trigger side-effects caused by
*external* writes. `signalRawWrite` covers the 12 audited raw-write sites
inside the app, but any *external* writer mutating cached projections
bypasses invalidation entirely — operationally, run such writers only while
`GET_CACHE_ENABLED` is off, or issue a manual `bump`/`signalRawWrite`
afterward.

**Database triggers (audited):** the only data-mutating trigger is
`wallet_ledger_entry_sync_balance`, which updates `SiteWallet.balance`/
`version` inside the originating `WalletLedgerEntry` insert's transaction.
`walletLedgerEntry` maps to `dom:wallet` — the same tag family every
`/sites/:siteId/wallet*` read carries — so the derived change is covered by
the origin write's intent with no extra instrumentation (proven by test N).
Triggers fired by *external* writers remain uncovered (above).

There is no `KEYS`/`SCAN`/`FLUSHALL`/`FLUSHDB` anywhere; invalidation is pure
generation-token rotation; key cardinality is bounded by
(principal × canonical-request × namespace).

## 5. Redis failure & recovery

| Event | Behavior |
|---|---|
| Redis down at read | `readGens` fails → `GenerationUnavailableError` → `BYPASS:redis`, authorized DB read, never a 5xx |
| Bump failure (post-commit or worker) | `bump()` returns false → caller leaves intents pending + `unsafe` → all reads bypass until drained |
| Pipeline `null` / per-command error | counted as failure, not success — no delivery is marked on partial bumps |
| Worker restart | `markUnsafe` at start → cleared only after a fully clean pass |
| Redis data loss (gen keys evicted) | seeds regenerate with NEW random tokens; old entries unreachable; recovery is fail-open to DB reads |
| Lost connection mid-request | error paths degrade to `BYPASS:redis` |

## 6. Clock-driven changes

- **Authz expiry** (role/membership/op end dates): covered exactly by the `e`
  envelope boundary — no write needed, no TTL wait.
- **Data time-boundaries** (booking overdue, session start/end, certificate
  expiry, business-date rollover): TTL is the bound — `availability`-tier
  namespaces are 30 s; dashboards 60 s. We do **not** claim exactness at the
  boundary second; a response may be at most TTL-stale when status changes
  purely by clock. Consumers needing instantaneous boundary semantics should
  treat these projections as eventually-fresh within TTL.

## 7. Verification

Disposable infra only: `erp_test` (fresh drop/recreate/`prisma migrate deploy`
before each run) + `redis://127.0.0.1:56379`. `vitest.integration.config.ts`.

**`test/integration/get-response-cache.test.ts` — 28/28**
miss→hit contract; hit retains authz while skipping the data query;
principal/company/query isolation; committed-mutation invalidation (token
moves only post-commit); durable-intent replay; rollback leaves no intent and
no bump; stale-fill race unreachable-by-construction; authz revocation → 403
with no hit served; Redis outage → BYPASS + recovery; TTL expiry; generation
reset cannot resurrect entries; global bump.

Deterministic hardening cases (A–J; tests backdate `createdAt` to drive
`tickOnce()` deterministically through the 3 s claim delay):

| Test | Proves |
|---|---|
| A | Parked pre-commit tx: generation does NOT advance while uncommitted; advances exactly once on commit; post-response GET is a MISS with fresh data |
| B | Second `buildApp` instance: mutation committed on instance A is reflected on instance B's GET — cross-instance read-after-write via shared Postgres/Redis |
| C | Late-committing intent: tx-A parks, tx-B commits and delivers; A's intent is claimed after its commit — watermark-skip impossible |
| D | Injected bump failure: row stays `deliveredAt=null`, `attempts` increments, reads go `BYPASS:pending`/`BYPASS:redis`; recovery drains and clears the gate |
| E | Batch `$transaction` semantics: intents for batch writes persist via the root client (spurious-intent cleanup verified — they cannot be delivered before their commit + 3 s delay) |
| F | `roleAssignment.effectiveTo` lapses on the clock — next GET is denied (403), no HIT, hit counter unmoved |
| G | `reply.send()` handler (`/machinery-operators`) populates and hits; response compat preserved |
| H | Writer coverage: standalone/interactive/raw/`signalRawWrite` paths all emit intents; writer-client coverage through wrapped script clients |
| I | Concurrent `tickOnce` passes + idempotent redelivery — all rows delivered, none double-processed, repeat pass is a no-op |
| J | Pending-intent probe: a fake committed-but-undelivered intent overlapping an entry's tags forces `BYPASS:pending` even while a valid Redis entry exists |
| K | **Claim delay = 0**: worker parked behind an open transaction's intent sees nothing to claim (row invisible pre-commit); on commit both business row and intent appear; on rollback neither does — delay is never load-bearing |
| L | Batch `$transaction`: success delivers intents; an FK-failed batch rolls back all business rows — the early-committed spurious intent backstop-delivers harmlessly and leaves no business state |
| M | Document-register writes (`document` + `employeeDocument` via the extended client) invalidate cached document lists — the domain-tag fix, was a stale HIT before |
| N | Trigger coverage: a `walletLedgerEntry` insert drives `wallet_ledger_entry_sync_balance` to update `SiteWallet.balance`/`version` in the same tx, and `dom:wallet` rotates — wallet GETs cannot serve the pre-entry balance |

**Regressions on the same fresh DB:** `machine-fuel-f1` + `safety-dashboard`
— **99/99** (every mutation now rides the intent/bump layer; no behavioral
change to business paths).

Typecheck: clean apart from pre-existing remote-commit errors
(`test/unit/machinery/pre-work-submitter-start.test.ts`, 14 errors) — untouched.
ESLint on all touched files: clean.

## 8. Remaining limitations (explicit)

1. **Concurrent-with-mutation reads** may return either side of the commit —
   only post-response ordering is guaranteed.
2. **Crash-after-commit** leaves stale content *unreachable* via the pending
   probe (not served anywhere), but the affected (scope, tag) space bypasses
   caching until the worker's claim delivers — a bounded cache-off window,
   not a consistency gap. (Claim timing is `GET_CACHE_INV_CLAIM_DELAY_SEC`,
   default 3 s — scheduling only, not correctness.)
3. **Probe cost** is one indexed `LIMIT 1` query per cacheable GET (measured
   ~1.5 ms on the test dataset) — N+1-ish overhead accepted for the
   cross-instance guarantee.
4. **Service-internal filtering** (audience, per-record ownership) is not
   re-run on hits; correctness relies on per-principal keys + generation
   revocation + `e`-boundaries — listed here so it is a conscious trade-off,
   not an assumption.
5. **External writes** (bare `PrismaClient`, psql, triggers) produce no
   intents — see §4 for the required bypass procedure.
6. **Batch `$transaction` intents** may commit independently of the batch —
   spurious invalidation only; never an un-invalidated commit.
7. **Time-boundary data** is TTL-stale (30–60 s), not exact at the boundary.
8. `GET_CACHE_ENABLED` is **on by default** — opt out per environment with
   `GET_CACHE_ENABLED=false`; requires migration
   `20270402000000_cache_invalidation_intents`.

## 8b. Performance (measured, erp_test + Redis 56379, in-process inject)

| Metric | Result |
|---|---|
| Cold MISS (`/machinery/fuel/storages`, n=30) | avg ~43–69 ms, p50 ~42–62 ms |
| Warm HIT (same, n=30) | avg ~25–34 ms, p50 ~24–30 ms |
| Pending-intent probe (indexed LIMIT 1, n=30) | avg ~1.5–1.8 ms, p50 ~1.4 ms |
| Mutation → intent `deliveredAt` (post-commit flush, n=5) | avg ~14–18 ms, p50 ~13–18 ms |
| `BYPASS:pending` response | ~54 ms (probe hit → authorized DB read) |

Per-request cost on a checked hit: 1 Postgres probe + 1 Redis `MGET`
(generations) + 1 Redis `GET` (entry); a MISS adds one re-`MGET` + `SET`.
The MISS→HIT delta (~18–35 ms) is the service+DB work skipped — authn/authz,
the probe and Redis round-trips are paid on every request regardless.

## 9. Inventory (generated from the live classifier)

| Route | Class |
|---|---|
| `GET /api/v1/approval-tasks` | cached:approval:60s |
| `GET /api/v1/approval-tasks/:id` | cached:approval:60s |
| `GET /api/v1/approval-tasks/:id/decisions` | cached:approval:60s |
| `GET /api/v1/attendance/daily-reports` | cached:attendance:60s |
| `GET /api/v1/attendance/daily-reports/:id` | cached:attendance:60s |
| `GET /api/v1/attendance/daily-reports/:id/audit-trail` | cached:attendance:60s |
| `GET /api/v1/attendance/daily-reports/:id/export` | excluded:file/stream/export/PDF payload — non-JSON response or signed-URL body |
| `GET /api/v1/attendance/daily-summary` | cached:attendance:30s |
| `GET /api/v1/attendance/monthly-report` | cached:attendance:60s |
| `GET /api/v1/attendance/monthly-report/:employeeId` | cached:attendance:60s |
| `GET /api/v1/attendance/monthly-report/export` | excluded:file/stream/export/PDF payload — non-JSON response or signed-URL body |
| `GET /api/v1/attendance/muster-roll` | cached:attendance:60s |
| `GET /api/v1/attendance/muster-roll/export` | excluded:file/stream/export/PDF payload — non-JSON response or signed-URL body |
| `GET /api/v1/attendance/policies` | cached:master:300s |
| `GET /api/v1/attendance/policies/:id` | cached:master:300s |
| `GET /api/v1/attendance/policies/effective` | cached:master:300s |
| `GET /api/v1/attendance/sessions` | cached:attendance:60s |
| `GET /api/v1/attendance/sessions/:id` | cached:attendance:60s |
| `GET /api/v1/attendance/sessions/active` | cached:attendance:30s |
| `GET /api/v1/attendance/site-register` | cached:attendance:30s |
| `GET /api/v1/attendance/tvt` | cached:attendance:60s |
| `GET /api/v1/attendance/tvt-reminders` | excluded:reminder queue state — realtime worker-facing data |
| `GET /api/v1/attendance/tvt/:id` | cached:attendance:60s |
| `GET /api/v1/audit-logs` | cached:audit:60s |
| `GET /api/v1/audit-logs/:id` | cached:audit:60s |
| `GET /api/v1/auth/claim/verify` | excluded:authentication/session surface — never response-cached (auth/me has its dedicated profile cache) |
| `GET /api/v1/auth/me` | excluded:authentication/session surface — never response-cached (auth/me has its dedicated profile cache) |
| `GET /api/v1/auth/mfa/status` | excluded:authentication/session surface — never response-cached (auth/me has its dedicated profile cache) |
| `GET /api/v1/company/self-approval-policy` | cached:org:120s |
| `GET /api/v1/company/self-approval-policy/versions` | cached:org:120s |
| `GET /api/v1/compliance-records` | cached:compliance:60s |
| `GET /api/v1/dashboard/admin` | cached:dashboard:60s |
| `GET /api/v1/dashboard/finance` | cached:dashboard:60s |
| `GET /api/v1/dashboard/site` | cached:dashboard:60s |
| `GET /api/v1/departments` | cached:org:120s |
| `GET /api/v1/departments/:id` | cached:org:120s |
| `GET /api/v1/departments/:id/members` | cached:org:120s |
| `GET /api/v1/departments/:id/members/:mid` | cached:org:120s |
| `GET /api/v1/departments/:id/operations` | cached:org:120s |
| `GET /api/v1/employees` | cached:org:120s |
| `GET /api/v1/employees/:id` | cached:org:120s |
| `GET /api/v1/employees/:id/assignments` | cached:org:120s |
| `GET /api/v1/employees/:id/documents` | cached:org:120s |
| `GET /api/v1/employees/:id/documents/:docId` | excluded:signed-URL or document-bytes payload — short-lived signatures must not be replayed from cache |
| `GET /api/v1/employees/:id/documents/:docId/download` | excluded:file/stream/export/PDF payload — non-JSON response or signed-URL body |
| `GET /api/v1/employees/:id/memberships` | cached:org:120s |
| `GET /api/v1/employees/:id/operations` | cached:org:120s |
| `GET /api/v1/employees/:id/operations/audit` | cached:org:120s |
| `GET /api/v1/employees/documents/expiring` | cached:org:120s |
| `GET /api/v1/finance/budgets/:id` | cached:finance:60s |
| `GET /api/v1/finance/budgets/:id/revisions` | cached:finance:60s |
| `GET /api/v1/finance/budgets/:id/revisions/:revisionId` | cached:finance:60s |
| `GET /api/v1/finance/budgets/:id/revisions/:revisionId/decisions` | cached:finance:60s |
| `GET /api/v1/finance/cash-flow-forecasts/:id` | cached:finance:60s |
| `GET /api/v1/finance/dashboard` | cached:finance:60s |
| `GET /api/v1/finance/employees` | cached:finance:60s |
| `GET /api/v1/finance/employees/:employeeId` | cached:finance:60s |
| `GET /api/v1/finance/employees/:employeeId/attendance-summary` | cached:finance:60s |
| `GET /api/v1/finance/employees/:employeeId/leave-summary` | cached:finance:60s |
| `GET /api/v1/finance/projects` | cached:finance:60s |
| `GET /api/v1/finance/projects/:projectId/budgets` | cached:finance:60s |
| `GET /api/v1/finance/projects/:projectId/cash-flow-forecasts` | cached:finance:60s |
| `GET /api/v1/finance/projects/:projectId/costs` | cached:finance:60s |
| `GET /api/v1/finance/projects/:projectId/sites` | cached:finance:60s |
| `GET /api/v1/finance/wallet-funding-requests` | cached:finance:60s |
| `GET /api/v1/finance/wallet-funding-requests/:requestId` | cached:finance:60s |
| `GET /api/v1/finance/wallet-funding-requests/:requestId/transfers` | cached:finance:60s |
| `GET /api/v1/finance/wallet-reversal-requests` | cached:finance:60s |
| `GET /api/v1/finance/wallet-transfers/:transferId/pdf` | excluded:file/stream/export/PDF payload — non-JSON response or signed-URL body |
| `GET /api/v1/finance/wallet/account-heads` | cached:finance:60s |
| `GET /api/v1/finance/wallets` | cached:finance:60s |
| `GET /api/v1/finance/wallets/:walletId` | cached:finance:60s |
| `GET /api/v1/finance/wallets/:walletId/ledger` | cached:finance:60s |
| `GET /api/v1/finance/wallets/:walletId/reports` | cached:finance:60s |
| `GET /api/v1/finance/wallets/:walletId/vouchers/:voucherId/pdf` | excluded:file/stream/export/PDF payload — non-JSON response or signed-URL body |
| `GET /api/v1/finance/wallets/reports` | cached:finance:60s |
| `GET /api/v1/forms` | cached:master:300s |
| `GET /api/v1/forms/:id` | cached:master:300s |
| `GET /api/v1/forms/:id/versions` | cached:master:300s |
| `GET /api/v1/health` | excluded:liveness/docs — unauthenticated infrastructure, not data |
| `GET /api/v1/holiday-calendars` | cached:master:300s |
| `GET /api/v1/holiday-calendars/:calendarId/holidays` | cached:master:300s |
| `GET /api/v1/holiday-categories` | cached:master:300s |
| `GET /api/v1/labour-contractors` | cached:labour:120s |
| `GET /api/v1/labour-contractors/:id` | cached:labour:120s |
| `GET /api/v1/labour-contractors/:id/documents` | cached:labour:120s |
| `GET /api/v1/labour-contractors/:id/documents/:docId` | excluded:signed-URL or document-bytes payload — short-lived signatures must not be replayed from cache |
| `GET /api/v1/labours` | cached:labour:120s |
| `GET /api/v1/labours/:id` | cached:labour:120s |
| `GET /api/v1/labours/:id/card` | excluded:file/stream/export/PDF payload — non-JSON response or signed-URL body |
| `GET /api/v1/labours/:id/card.pdf` | excluded:file/stream/export/PDF payload — non-JSON response or signed-URL body |
| `GET /api/v1/labours/:id/documents` | cached:labour:120s |
| `GET /api/v1/labours/:id/documents/:docId` | excluded:signed-URL or document-bytes payload — short-lived signatures must not be replayed from cache |
| `GET /api/v1/labours/:id/engagements` | cached:labour:120s |
| `GET /api/v1/labours/:id/photo` | excluded:file/stream/export/PDF payload — non-JSON response or signed-URL body |
| `GET /api/v1/labours/lookup` | excluded:identity/QR lookup — lookup inputs act as bearer material; never keyed or replayed |
| `GET /api/v1/leave/balances` | cached:leave:60s |
| `GET /api/v1/leave/balances/:employeeId` | cached:leave:60s |
| `GET /api/v1/leave/policies` | cached:master:300s |
| `GET /api/v1/leave/policies/:id` | cached:master:300s |
| `GET /api/v1/leave/policies/:id/versions` | cached:master:300s |
| `GET /api/v1/leave/policies/effective` | cached:master:300s |
| `GET /api/v1/leave/requests` | cached:leave:60s |
| `GET /api/v1/leave/requests/:id` | cached:leave:60s |
| `GET /api/v1/leave/types` | cached:master:300s |
| `GET /api/v1/machinery-allocations` | cached:machinery:60s |
| `GET /api/v1/machinery-allocations/:id` | cached:machinery:60s |
| `GET /api/v1/machinery-allocations/:id/adjustments` | cached:machinery:60s |
| `GET /api/v1/machinery-allocations/:id/completion-report` | cached:machinery:60s |
| `GET /api/v1/machinery-allocations/:id/completion-review` | cached:machinery:60s |
| `GET /api/v1/machinery-allocations/:id/history` | cached:machinery:60s |
| `GET /api/v1/machinery-allocations/:id/pre-work-report` | cached:machinery:60s |
| `GET /api/v1/machinery-allocations/:id/reminders` | cached:machinery:60s |
| `GET /api/v1/machinery-categories` | cached:machinery:120s |
| `GET /api/v1/machinery-categories/:id` | cached:machinery:120s |
| `GET /api/v1/machinery-categories/:id/availability` | cached:availability:30s |
| `GET /api/v1/machinery-categories/:id/effective-availability` | cached:availability:30s |
| `GET /api/v1/machinery-categories/:id/scoped-detail` | cached:machinery:120s |
| `GET /api/v1/machinery-categories/:id/versions` | cached:machinery:120s |
| `GET /api/v1/machinery-completion-reviews` | cached:machinery:120s |
| `GET /api/v1/machinery-document-types` | cached:master:300s |
| `GET /api/v1/machinery-operators` | cached:machinery:60s |
| `GET /api/v1/machinery-operators/:employeeId` | cached:machinery:60s |
| `GET /api/v1/machinery-operators/:employeeId/engagements` | cached:machinery:60s |
| `GET /api/v1/machinery-operators/:employeeId/history` | cached:machinery:60s |
| `GET /api/v1/machinery-operators/:employeeId/work-history` | cached:machinery:60s |
| `GET /api/v1/machinery-operators/:employeeId/work-summary` | cached:machinery:60s |
| `GET /api/v1/machinery-providers` | cached:machinery:120s |
| `GET /api/v1/machinery-providers/:id` | cached:machinery:120s |
| `GET /api/v1/machinery-requests/:id` | cached:machinery:60s |
| `GET /api/v1/machinery-requests/:id/history` | cached:machinery:60s |
| `GET /api/v1/machinery-requests/department` | cached:machinery:60s |
| `GET /api/v1/machinery-requests/inbox` | cached:machinery:60s |
| `GET /api/v1/machinery-requests/my` | cached:machinery:60s |
| `GET /api/v1/machinery/booking-settings` | cached:master:300s |
| `GET /api/v1/machinery/competency-applicabilities` | cached:machinery:120s |
| `GET /api/v1/machinery/competency-applicabilities/evaluate` | cached:machinery:120s |
| `GET /api/v1/machinery/dashboard/action-required` | cached:machinery-dashboard:60s |
| `GET /api/v1/machinery/dashboard/activity` | cached:machinery-dashboard:60s |
| `GET /api/v1/machinery/dashboard/bookings` | cached:machinery-dashboard:60s |
| `GET /api/v1/machinery/dashboard/filters` | cached:machinery-dashboard:60s |
| `GET /api/v1/machinery/dashboard/fleet` | cached:machinery-dashboard:60s |
| `GET /api/v1/machinery/dashboard/fleet/machines` | cached:machinery-dashboard:60s |
| `GET /api/v1/machinery/dashboard/fuel` | cached:machinery-dashboard:60s |
| `GET /api/v1/machinery/dashboard/inspections` | cached:machinery-dashboard:60s |
| `GET /api/v1/machinery/dashboard/operators` | cached:machinery-dashboard:60s |
| `GET /api/v1/machinery/dashboard/overview` | cached:machinery-dashboard:60s |
| `GET /api/v1/machinery/examination-requirements` | cached:machinery:120s |
| `GET /api/v1/machinery/fuel/adjustments/:adjustmentId` | cached:fuel:60s |
| `GET /api/v1/machinery/fuel/alerts` | cached:fuel:60s |
| `GET /api/v1/machinery/fuel/consumption-cycles/:cycleId` | cached:fuel:60s |
| `GET /api/v1/machinery/fuel/counts/:countId` | cached:fuel:60s |
| `GET /api/v1/machinery/fuel/disputes` | cached:fuel:60s |
| `GET /api/v1/machinery/fuel/disputes/:disputeId` | cached:fuel:60s |
| `GET /api/v1/machinery/fuel/issues/:issueId` | cached:fuel:60s |
| `GET /api/v1/machinery/fuel/issues/:issueId/voucher` | cached:fuel:60s |
| `GET /api/v1/machinery/fuel/ledger-entries/:entryId` | cached:fuel:60s |
| `GET /api/v1/machinery/fuel/machines/:machineId/consumption-cycles` | cached:fuel:60s |
| `GET /api/v1/machinery/fuel/machines/:machineId/consumption-summary` | cached:fuel:60s |
| `GET /api/v1/machinery/fuel/machines/:machineId/fills` | cached:fuel:60s |
| `GET /api/v1/machinery/fuel/machines/:machineId/level-observations` | cached:fuel:60s |
| `GET /api/v1/machinery/fuel/receipts/:receiptId` | cached:fuel:60s |
| `GET /api/v1/machinery/fuel/recipients` | cached:fuel:60s |
| `GET /api/v1/machinery/fuel/reconciliation-cases` | cached:fuel:60s |
| `GET /api/v1/machinery/fuel/reconciliation-cases/:caseId` | cached:fuel:60s |
| `GET /api/v1/machinery/fuel/requests` | cached:fuel:60s |
| `GET /api/v1/machinery/fuel/requests/:requestId` | cached:fuel:60s |
| `GET /api/v1/machinery/fuel/returns/:returnId` | cached:fuel:60s |
| `GET /api/v1/machinery/fuel/reversals/:reversalId` | cached:fuel:60s |
| `GET /api/v1/machinery/fuel/settings` | cached:fuel-config:300s |
| `GET /api/v1/machinery/fuel/sites` | cached:fuel:60s |
| `GET /api/v1/machinery/fuel/storages` | cached:fuel:60s |
| `GET /api/v1/machinery/fuel/storages/:storageId` | cached:fuel:60s |
| `GET /api/v1/machinery/fuel/storages/:storageId/adjustments` | cached:fuel:60s |
| `GET /api/v1/machinery/fuel/storages/:storageId/counts` | cached:fuel:60s |
| `GET /api/v1/machinery/fuel/storages/:storageId/issues` | cached:fuel:60s |
| `GET /api/v1/machinery/fuel/storages/:storageId/ledger` | cached:fuel:60s |
| `GET /api/v1/machinery/fuel/storages/:storageId/position` | cached:fuel:60s |
| `GET /api/v1/machinery/fuel/storages/:storageId/receipts` | cached:fuel:60s |
| `GET /api/v1/machinery/fuel/storages/:storageId/returns` | cached:fuel:60s |
| `GET /api/v1/machinery/fuel/storages/:storageId/reversals` | cached:fuel:60s |
| `GET /api/v1/machinery/fuel/storages/:storageId/summary` | cached:fuel:60s |
| `GET /api/v1/machinery/fuel/transfers` | cached:fuel:60s |
| `GET /api/v1/machinery/fuel/transfers/:transferId` | cached:fuel:60s |
| `GET /api/v1/machinery/health/checklist-templates` | cached:master:300s |
| `GET /api/v1/machinery/health/checklist-templates/:id` | cached:master:300s |
| `GET /api/v1/machinery/health/checklist-templates/:id/versions/:revision` | cached:master:300s |
| `GET /api/v1/machinery/health/document-requirements` | cached:machinery:120s |
| `GET /api/v1/machinery/health/library` | cached:master:300s |
| `GET /api/v1/machinery/health/library/coverage-matrix` | cached:master:300s |
| `GET /api/v1/machinery/health/library/provisioning-status` | cached:master:300s |
| `GET /api/v1/machinery/health/library/upgrades` | cached:master:300s |
| `GET /api/v1/machinery/health/machines/:machineId/checklist-preview` | cached:machinery:120s |
| `GET /api/v1/machinery/health/machines/:machineId/document-compliance-preview` | cached:machinery:120s |
| `GET /api/v1/machinery/health/overrides` | cached:machinery:120s |
| `GET /api/v1/machinery/health/overrides/:id` | cached:machinery:120s |
| `GET /api/v1/machinery/inspection/department-inbox` | cached:machinery:60s |
| `GET /api/v1/machinery/inspection/machines/:machineId/damage-reports` | cached:machinery:60s |
| `GET /api/v1/machinery/inspection/machines/:machineId/health-history` | cached:machinery:60s |
| `GET /api/v1/machinery/inspection/machines/:machineId/health-reports` | cached:machinery:60s |
| `GET /api/v1/machinery/inspection/machines/:machineId/holds` | cached:machinery:60s |
| `GET /api/v1/machinery/inspection/machines/:machineId/placements` | cached:machinery:60s |
| `GET /api/v1/machinery/inspection/machines/:machineId/readiness-preview` | cached:machinery:60s |
| `GET /api/v1/machinery/inspection/my-tasks` | cached:machinery:60s |
| `GET /api/v1/machinery/inspection/plans` | cached:machinery:60s |
| `GET /api/v1/machinery/inspection/plans/:id` | cached:machinery:60s |
| `GET /api/v1/machinery/inspection/plans/:id/occurrences` | cached:machinery:60s |
| `GET /api/v1/machinery/inspection/plans/:id/preview` | excluded:preview/simulation compute — evaluated live, not a stored projection |
| `GET /api/v1/machinery/inspection/plans/:id/revisions` | cached:machinery:60s |
| `GET /api/v1/machinery/inspection/reports/:id` | cached:machinery:60s |
| `GET /api/v1/machinery/inspection/settings` | cached:machinery:60s |
| `GET /api/v1/machinery/inspection/tasks` | cached:machinery:60s |
| `GET /api/v1/machinery/inspection/tasks/:id` | cached:machinery:60s |
| `GET /api/v1/machinery/inspection/tasks/:id/history` | cached:machinery:60s |
| `GET /api/v1/machinery/inspection/tasks/:id/reminders` | cached:machinery:60s |
| `GET /api/v1/machinery/monitoring/reminders` | cached:machinery:60s |
| `GET /api/v1/machinery/oversight/machines` | cached:machinery:60s |
| `GET /api/v1/machinery/oversight/machines/:id` | cached:machinery:60s |
| `GET /api/v1/machinery/oversight/machines/:id/activity` | cached:machinery:60s |
| `GET /api/v1/machinery/schedule/search` | cached:availability:30s |
| `GET /api/v1/machinery/schedule/week` | cached:availability:30s |
| `GET /api/v1/machines` | cached:machinery:60s |
| `GET /api/v1/machines/:id` | cached:machinery:60s |
| `GET /api/v1/machines/:id/availability` | cached:availability:30s |
| `GET /api/v1/machines/:id/events` | cached:machinery:60s |
| `GET /api/v1/machines/:id/qr/print` | excluded:file/stream/export/PDF payload — non-JSON response or signed-URL body |
| `GET /api/v1/machines/:id/schedule` | cached:availability:30s |
| `GET /api/v1/machines/:id/submissions` | cached:machinery:60s |
| `GET /api/v1/machines/:machineId/external-examinations` | cached:machinery:60s |
| `GET /api/v1/machines/:machineId/health-history` | cached:machinery:60s |
| `GET /api/v1/machines/:machineId/holds/:holdId/release-requests` | cached:machinery:60s |
| `GET /api/v1/machines/:machineId/maintenance-episodes` | cached:machinery:60s |
| `GET /api/v1/machines/:machineId/readiness` | cached:machinery:60s |
| `GET /api/v1/machines/:machineId/return-to-service/requests` | cached:machinery:60s |
| `GET /api/v1/machines/availability` | cached:availability:30s |
| `GET /api/v1/machines/lookup` | excluded:identity/QR lookup — lookup inputs act as bearer material; never keyed or replayed |
| `GET /api/v1/mail/config` | cached:master:300s |
| `GET /api/v1/me/documents` | cached:org:120s |
| `GET /api/v1/me/documents/:docId/download` | excluded:file/stream/export/PDF payload — non-JSON response or signed-URL body |
| `GET /api/v1/media/:id` | excluded:private file stream — bytes, not JSON |
| `GET /api/v1/operations` | cached:master:300s |
| `GET /api/v1/org/company` | cached:org:120s |
| `GET /api/v1/org/company/delegations` | cached:org:120s |
| `GET /api/v1/org/company/logo` | excluded:file/stream/export/PDF payload — non-JSON response or signed-URL body |
| `GET /api/v1/org/head-offices` | cached:org:120s |
| `GET /api/v1/org/projects` | cached:org:120s |
| `GET /api/v1/org/projects/:id` | cached:org:120s |
| `GET /api/v1/org/projects/:id/activity` | cached:org:120s |
| `GET /api/v1/org/projects/:id/approvals` | cached:org:120s |
| `GET /api/v1/org/projects/:id/documents` | cached:org:120s |
| `GET /api/v1/org/projects/:id/effective-operations` | cached:org:60s |
| `GET /api/v1/org/projects/:id/parcels` | cached:org:120s |
| `GET /api/v1/org/projects/:id/team` | cached:org:120s |
| `GET /api/v1/org/projects/:projectId/documents/:linkId/download` | excluded:file/stream/export/PDF payload — non-JSON response or signed-URL body |
| `GET /api/v1/org/sites` | cached:org:120s |
| `GET /api/v1/org/sites/:id` | cached:org:120s |
| `GET /api/v1/org/sites/:id/activity` | cached:org:120s |
| `GET /api/v1/org/sites/:id/documents` | cached:org:120s |
| `GET /api/v1/org/sites/:id/effective-operations` | cached:org:120s |
| `GET /api/v1/org/sites/:id/team` | cached:org:120s |
| `GET /api/v1/org/sites/:siteId/documents/:linkId/download` | excluded:file/stream/export/PDF payload — non-JSON response or signed-URL body |
| `GET /api/v1/platform/companies` | excluded:platform-operator scope has no tenant partition — excluded pending a dedicated isolation review |
| `GET /api/v1/platform/companies/:companyId` | excluded:platform-operator scope has no tenant partition — excluded pending a dedicated isolation review |
| `GET /api/v1/platform/operations` | excluded:platform-operator scope has no tenant partition — excluded pending a dedicated isolation review |
| `GET /api/v1/profile` | cached:org:120s |
| `GET /api/v1/ready` | excluded:liveness/docs — unauthenticated infrastructure, not data |
| `GET /api/v1/roles` | cached:master:300s |
| `GET /api/v1/safety/actions` | cached:safety:60s |
| `GET /api/v1/safety/dashboard/actions` | cached:safety-dashboard:60s |
| `GET /api/v1/safety/dashboard/activity` | cached:safety-dashboard:60s |
| `GET /api/v1/safety/dashboard/documents` | cached:safety-dashboard:60s |
| `GET /api/v1/safety/dashboard/filter-options` | cached:safety-dashboard:60s |
| `GET /api/v1/safety/dashboard/hazards` | cached:safety-dashboard:60s |
| `GET /api/v1/safety/dashboard/inspections` | cached:safety-dashboard:60s |
| `GET /api/v1/safety/dashboard/labour` | cached:safety-dashboard:60s |
| `GET /api/v1/safety/dashboard/overview` | cached:safety-dashboard:60s |
| `GET /api/v1/safety/dashboard/records` | cached:safety-dashboard:60s |
| `GET /api/v1/safety/dashboard/tvt` | cached:safety-dashboard:60s |
| `GET /api/v1/safety/dashboard/upcoming` | cached:safety-dashboard:60s |
| `GET /api/v1/safety/dashboard/workforce` | cached:safety-dashboard:60s |
| `GET /api/v1/safety/hazards` | cached:safety:60s |
| `GET /api/v1/safety/hazards/:id` | cached:safety:60s |
| `GET /api/v1/safety/hazards/:id/documents/:documentId` | excluded:signed-URL or document-bytes payload — short-lived signatures must not be replayed from cache |
| `GET /api/v1/safety/hazards/:id/events` | cached:safety:60s |
| `GET /api/v1/safety/hazards/:id/lifecycle` | cached:safety:60s |
| `GET /api/v1/safety/hazards/lifecycle` | cached:safety:60s |
| `GET /api/v1/safety/incidents` | cached:safety:60s |
| `GET /api/v1/safety/incidents/:id` | cached:safety:60s |
| `GET /api/v1/safety/inspections` | cached:safety:60s |
| `GET /api/v1/safety/inspections/:id` | cached:safety:60s |
| `GET /api/v1/safety/record-requirements` | cached:safety:60s |
| `GET /api/v1/safety/record-types` | cached:master:300s |
| `GET /api/v1/safety/record-types/:id` | cached:master:300s |
| `GET /api/v1/safety/record-types/submittable` | cached:master:300s |
| `GET /api/v1/safety/records` | cached:safety:60s |
| `GET /api/v1/safety/records/:id` | cached:safety:60s |
| `GET /api/v1/safety/records/:id/documents/:documentId` | excluded:signed-URL or document-bytes payload — short-lived signatures must not be replayed from cache |
| `GET /api/v1/safety/records/:id/events` | cached:safety:60s |
| `GET /api/v1/safety/records/:id/submissions` | cached:safety:60s |
| `GET /api/v1/safety/records/:id/submissions/:revision` | cached:safety:60s |
| `GET /api/v1/safety/records/calendar` | cached:safety:60s |
| `GET /api/v1/safety/records/missing` | cached:safety:60s |
| `GET /api/v1/schedules` | cached:schedule:120s |
| `GET /api/v1/schedules/:id` | cached:schedule:120s |
| `GET /api/v1/schedules/:id/classify/:date` | cached:schedule:120s |
| `GET /api/v1/schedules/:id/overrides` | cached:schedule:120s |
| `GET /api/v1/schedules/:id/revisions` | cached:schedule:120s |
| `GET /api/v1/schedules/effective` | cached:schedule:120s |
| `GET /api/v1/sequences` | cached:master:300s |
| `GET /api/v1/sites/:siteId/wallet` | cached:wallet:60s |
| `GET /api/v1/sites/:siteId/wallet/account-heads` | cached:wallet:60s |
| `GET /api/v1/sites/:siteId/wallet/expenses` | cached:wallet:60s |
| `GET /api/v1/sites/:siteId/wallet/expenses/:expenseId` | cached:wallet:60s |
| `GET /api/v1/sites/:siteId/wallet/funding-requests` | cached:wallet:60s |
| `GET /api/v1/sites/:siteId/wallet/funding-requests/:requestId` | cached:wallet:60s |
| `GET /api/v1/sites/:siteId/wallet/funding-requests/:requestId/attempts` | cached:wallet:60s |
| `GET /api/v1/sites/:siteId/wallet/ledger` | cached:wallet:60s |
| `GET /api/v1/sites/:siteId/wallet/reports` | cached:wallet:60s |
| `GET /api/v1/sites/:siteId/wallet/transfers/:transferId` | cached:wallet:60s |
| `GET /api/v1/sites/:siteId/wallet/transfers/:transferId/pdf` | excluded:file/stream/export/PDF payload — non-JSON response or signed-URL body |
| `GET /api/v1/sites/:siteId/wallet/vouchers/:voucherId` | cached:wallet:60s |
| `GET /api/v1/sites/:siteId/wallet/vouchers/:voucherId/pdf` | excluded:file/stream/export/PDF payload — non-JSON response or signed-URL body |
| `GET /api/v1/sites/:siteId/wallet/vouchers/:voucherId/print` | excluded:file/stream/export/PDF payload — non-JSON response or signed-URL body |
| `GET /api/v1/tvt/schedules` | cached:tvt:60s |
| `GET /api/v1/tvt/schedules/:id` | cached:tvt:60s |
| `GET /api/v1/tvt/sessions` | cached:tvt:60s |
| `GET /api/v1/tvt/sessions/:id` | cached:tvt:60s |
| `GET /api/v1/tvt/sessions/:id/corrections` | cached:tvt:60s |
| `GET /api/v1/tvt/sessions/:id/export` | excluded:file/stream/export/PDF payload — non-JSON response or signed-URL body |
| `GET /api/v1/tvt/sessions/:id/reminders` | cached:tvt:60s |
| `GET /api/v1/tvt/sessions/:id/roster` | cached:tvt:60s |
