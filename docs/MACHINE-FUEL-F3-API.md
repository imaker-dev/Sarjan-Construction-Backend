# Machine Fuel F3/F4 — Consumption, External Fills, Offline Reconciliation API

This document extends `MACHINE-FUEL-F1-API.md` and `MACHINE-FUEL-F2-API.md`.
F3 adds machine level observations, external/supplier fills, and the
consumption-cycle engine. F4 adds the offline reconciliation contracts and
operational hardening. Everything inherits the F1/F2 disciplines: exact
`Decimal(10,3)` litres, immutable ledger, durable idempotency, strict
unknown-field rejection, server-derived identities, and audit+outbox in one
transaction.

**Base URL**: `/api/v1` — every route requires `Authorization: Bearer` +
`x-company-id`. Route-level gates are the API permissions below; the service
additionally enforces exact scope coverage and effective operation authority
at the responsible machinery department on every call, including replays.

---

## 1. What F3 is — and is not

**Issued fuel is not automatically consumed fuel.** Consumption is computed
only from evidence:

```
consumption = opening fuel + additions − closing fuel − measured non-engine removals
```

- `additions` = every fill into the machine inside the window — site-storage
  issues AND external/supplier fills — excluding fills whose issue was
  reversed and `OPENING`-source rows. Each fill counts exactly once.
- `measured non-engine removals` = posted `MACHINE_RETURN` rows in the window
  (drainage, maintenance). They are never classified as engine consumption.
- Unknown values are `null` with an explicit `unavailableReason` — never a
  guess, never an interpolation, never a negative burn rate.
- Engine hours prefer the actual hour-meter difference (from fill readings,
  observation readings, and work-report revisions). The optional work-time
  fallback (`consumptionHourFallbackEnabled`, default **off**) merges
  overlapping recorded work intervals and is always labelled
  `WORK_TIME_FALLBACK` — an estimate of elapsed work time, never proven
  engine hours.
- An approved `HOUR_METER` reset exception inside the window makes hours
  unavailable (`METER_RESET_IN_WINDOW`) — hours are never computed across a
  reset. Split the window at the reset and compute separate cycles.
- Zero engine hours suppress the rate but never the consumption litres.

### Method summary

| Method                  | Endpoints                                                        | Consumption                                             | When to use                                                                                |
| ----------------------- | ---------------------------------------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `MEASURED_BALANCE`      | two litre-method observations (`MEASURED_LITRES`/`GAUGE_LITRES`) | `O + added − C − removed`                               | routine measured dips                                                                      |
| `FULL_TO_FULL`          | two evidenced full-tank fills, opening before closing            | `added((f1,f2]) − removed`                              | full-to-full verification; partial fills inside count exactly once but cannot be endpoints |
| `ESTIMATED_OBSERVATION` | any observations; `uncertaintyLabel` mandatory                   | same maths when litre endpoints exist, otherwise `null` | explicitly uncertain estimates — the label is stored and displayed                         |

`unavailableReason` values: `NO_MEASURED_ENDPOINTS`,
`NO_HOUR_METER_ENDPOINTS`, `METER_RESET_IN_WINDOW`,
`METER_REGRESSION_UNEXPLAINED`, `DIVISION_BY_ZERO_HOURS`,
`IMPOSSIBLE_MEASUREMENT`.

### Supersession (immutability with honest correction)

Cycle rows are immutable. When late evidence (a fill, a return, an
observation, a reversal) lands strictly inside a computed window, the system
writes a **new revision** in the same chain (`chainKey`), marks the old row
superseded, and records system provenance (`computedByPrincipalId: null`).
Every row carries `inputsHash` + full `inputsJson` — the exact fill ids,
return ids, endpoint keys, meter readings, and fallback intervals that
produced the numbers. Nothing is edited in place; nothing is deleted.

### Durable recalculation

Recalculation is a durable job, not a synchronous side-effect of posting.
Every evidence mutation that can change a computed cycle — an issue posting,
a machine return, an external fill, a level observation, an approved
reversal, a work-report hour-meter revision, an approved meter-reset
decision — writes a `MachineFuelRecomputeJob` row **inside the same
transaction**. Posting therefore never depends on synchronous calculation,
and a crash between commit and recompute cannot lose the intent: the job
row survives and a later worker drains it.

Semantics (mirroring the notification-relay conventions):

- **Deduped, never lost**: `(companyId, dedupeKey)` unique, keyed by machine
  + evidence timestamp. A repeat enqueue of a still-pending job collapses;
  but enqueueing onto a `DONE` (or in-flight) job **resets it to PENDING**
  and bumps a durable generation — a correction arriving after the original
  job ran is reprocessed, never silently dropped. Completion is conditional:
  the worker only marks `DONE` when the generation/lease it claimed still
  matches, so an in-flight reset cannot be clobbered.
- **Bounded**: the worker claims at most `batchSize` (20) due jobs per
  `tickMs` (15 s) under a lease; fairness comes from random-UUID claim order
  plus `nextAttemptAt` rotation — a flooding tenant is sampled in proportion
  to its share and a failing job cannot squat on the head of the queue.
- **Complete**: one job sweeps **all** affected chains in a bounded
  cursor-paginated pass inside its transaction — there is no truncation and
  no reliance on follow-on evidence. Verified beyond five affected cycles.
- **Retries**: per-job exponential backoff; `DEAD` after 5 attempts, visible
  via the summary's `recompute` block — a poison job is never silently lost.
  To recover a `DEAD` job, reset it to `PENDING` (`status='PENDING',
  nextAttemptAt=now(), leaseUntil=null`); fresh evidence does this
  automatically via the dedupe reset.
- **Recovery**: leases expire and are reclaimed to `PENDING` on the next
  tick — a crashed worker's jobs reprocess automatically. Attempts count up
  across reclaims so a repeatedly crashing job still dead-letters.
- **Staleness safety**: each recomputation locks the chain tip
  (`SELECT ... FOR UPDATE`) inside a serializable transaction and writes a
  NEW revision — an older read can never commit over a newer result, because
  the loser's serializable/lock conflict is retried and it re-reads the
  newest tip. The unique `(chainKey, revision)` index makes a residual race
  converge on retry instead of corrupting history.
- **Identical-inputs no-op**: if recomputed inputs hash to the chain tip's
  `inputsHash`, no revision is written — re-running a job against unchanged
  evidence terminates cleanly instead of growing the chain.

**Transient conflicts**: every whole mutation transaction (issue posting,
returns, external fills, observations, reviews, cycle recompute,
reconciliation open/retry/resolve) runs under bounded retry for
serialization/deadlock conflicts (`40001`/`40P01`/`55P03`/`P2034`) — three
attempts with brief backoff. Only whole transactions are retried, so ledger,
audit, and outbox effects remain exactly-once; validation and authorization
failures are never retried. After exhaustion the request returns
`409 MACHINE_FUEL_TRANSIENT_TX_CONFLICT` — a documented "safe to retry"
signal, not an unexplained 500.

### Aggregation rule

`GET …/consumption-summary` aggregates compatible, current (non-superseded),
non-overlapping cycles as **total consumption litres ÷ total qualifying
engine hours** — never an average of per-cycle rates. Cycles whose windows
overlap an already-accepted cycle are skipped and named in
`skippedOverlappingCycleIds`.

---

## 2. Endpoints

### 2.1 Level observations

#### `POST /machinery/fuel/machines/{machineId}/level-observations`

Record an independent fuel-level observation.
**Permission**: `MACHINERY_FUEL_MANAGE` + operation `MACHINERY_FUEL_LEVEL_RECORD` at the machine's department.

| Field                                     | Req  | Type          | Notes                                                                                    |
| ----------------------------------------- | ---- | ------------- | ---------------------------------------------------------------------------------------- |
| `method`                                  | ✔    | enum          | `MEASURED_LITRES` \| `GAUGE_LITRES` \| `VISUAL_PERCENT` \| `UNKNOWN`                     |
| `quantityLitres`                          | cond | number        | required for litre methods; ≤ tank capacity; ≤3dp; must be absent-meaningless for others |
| `percentVisual`                           | cond | number 0–100  | required for `VISUAL_PERCENT`                                                            |
| `observedAt`                              | ✔    | date-time     | user-reported physical time (server keeps `serverRecordedAt` separately)                 |
| `hourMeterReading`                        | –    | number ≥0     | feeds engine-hour evidence                                                               |
| `photoDocumentId` / `evidenceDocumentIds` | –    | uuid / uuid[] | must be `AVAILABLE` documents in the site scope chain                                    |
| `notes`                                   | –    | string ≤500   |                                                                                          |
| `authorEmployeeId`                        | –    | uuid          | defaults to the recorder's own employee record                                           |
| `idempotencyKey`                          | –    | string        | durable replay protection                                                                |

Minimum valid payload:

```json
{ "method": "UNKNOWN", "observedAt": "2027-01-10T08:00:00.000Z" }
```

Full valid payload:

```json
{
  "method": "MEASURED_LITRES",
  "quantityLitres": 120,
  "observedAt": "2027-01-10T08:00:00.000Z",
  "hourMeterReading": 412.5,
  "photoDocumentId": "9f1c…",
  "evidenceDocumentIds": ["9f1c…", "aa02…"],
  "notes": "morning dip before shift",
  "idempotencyKey": "obs-2027-01-10-exc-07"
}
```

**200**: `{ observation, replayed }` — replay with the same key and identical
payload returns the original row with `replayed: true`; a changed payload
with the same key is `409 MACHINE_FUEL_IDEMPOTENCY_CONFLICT`.
**Errors**: 403 scope/operation denial · 422 `MACHINE_FUEL_LEVEL_INVALID`,
`MACHINE_FUEL_TANK_CAPACITY_EXCEEDED`, `MACHINE_FUEL_DOCUMENT_INVALID`.

#### `GET /machinery/fuel/machines/{machineId}/level-observations`

**Permission**: `MACHINERY_FUEL_READ` + `MACHINERY_FUEL_LEDGER_VIEW`.
Query: `from`, `to` (ISO), `cursor`, `limit` (≤200).
**200**: `{ items: [...], nextCursor }` ordered by `observedAt` asc.

---

### 2.2 External fills

#### `POST /machinery/fuel/machines/{machineId}/external-fills`

Record vendor/supplier refuelling. **Never debits site stock, never creates
a ledger entry, never touches any storage** — by construction there is no
code path from this endpoint to the posting core.
**Permission**: `MACHINERY_FUEL_MANAGE` + `MACHINERY_FUEL_ISSUE_RECORD`.

| Field                                              | Req  | Notes                                                                                                                                                          |
| -------------------------------------------------- | ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sourceType`                                       | ✔    | `EXTERNAL_VENDOR` \| `SUPPLIER`                                                                                                                                |
| `quantityLitres`                                   | ✔    | positive, ≤3dp                                                                                                                                                 |
| `dispensedAt`                                      | ✔    | physical time                                                                                                                                                  |
| `externalVendorText`                               | cond | **required for `EXTERNAL_VENDOR`** — who sold the fuel                                                                                                         |
| `externalReferenceText`                            | –    | vendor slip/invoice reference                                                                                                                                  |
| `recipientEmployeeId` / `recipientNameText`        | –    | account-less recipients recorded by name, never impersonated                                                                                                   |
| `operatorEmployeeId`                               | –    | must be machinery-eligible when present                                                                                                                        |
| `hourMeterReading` + `hourMeterPhotoDocumentId`    | –    |                                                                                                                                                                |
| `preFillLevel` / `postFillLevel`                   | –    | `{method, quantityLitres?, percentVisual?, photoDocumentId?, measuredAt?}` — litre methods automatically become observation endpoints (`FILL_PRE`/`FILL_POST`) |
| `fullTankIndicator` + `fullTankEvidenceDocumentId` | cond | full-tank claims **require** the evidence document                                                                                                             |
| `photoDocumentIds`, `workLocationText`, `remarks`  | –    |                                                                                                                                                                |
| `idempotencyKey`                                   | –    |                                                                                                                                                                |

Minimum valid payload:

```json
{
  "sourceType": "SUPPLIER",
  "quantityLitres": 60,
  "dispensedAt": "2027-01-10T14:00:00.000Z"
}
```

Full valid payload:

```json
{
  "sourceType": "EXTERNAL_VENDOR",
  "quantityLitres": 80,
  "dispensedAt": "2027-01-10T14:00:00.000Z",
  "externalVendorText": "Highway Fuel Services",
  "externalReferenceText": "INV-9912",
  "recipientNameText": "Contract operator",
  "hourMeterReading": 77.5,
  "preFillLevel": { "method": "MEASURED_LITRES", "quantityLitres": 20 },
  "postFillLevel": { "method": "MEASURED_LITRES", "quantityLitres": 100 },
  "fullTankIndicator": true,
  "fullTankEvidenceDocumentId": "9f1c…",
  "photoDocumentIds": ["aa02…"],
  "idempotencyKey": "extfill-exc07-20270110"
}
```

**200**: `{ fill, replayed }` — `fill.storageId` and `fill.issueId` are
always `null`. Audit `MACHINE_FUEL_EXTERNAL_FILL_RECORDED` + outbox event in
the same transaction. Late external fills inside a computed window trigger
supersession recomputation.

---

### 2.3 Consumption cycles

#### `POST /machinery/fuel/machines/{machineId}/consumption-cycles`

Compute a cycle. Always writes a new immutable revision — recomputing the
same endpoints creates the next revision in one chain.
**Permission**: `MACHINERY_FUEL_MANAGE` + `MACHINERY_FUEL_CONSUMPTION_RECORD`.

| Field                                           | Req  | Notes                                                                                                        |
| ----------------------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------ |
| `method`                                        | ✔    | see method table                                                                                             |
| `openingObservationId` / `closingObservationId` | cond | required for `MEASURED_BALANCE`/`ESTIMATED_OBSERVATION`; must belong to this machine, closing strictly later |
| `openingFillId` / `closingFillId`               | cond | required for `FULL_TO_FULL`; both must be evidenced full-tank fills on this machine, not reversed            |
| `uncertaintyLabel`                              | cond | required for `ESTIMATED_OBSERVATION` (min 3 chars)                                                           |
| `idempotencyKey`                                | –    | replay returns the same revision                                                                             |

Minimum valid payload:

```json
{
  "method": "MEASURED_BALANCE",
  "openingObservationId": "c101…",
  "closingObservationId": "c102…"
}
```

**200**: `{ cycle, replayed }` — `cycle` carries `consumptionLitres` (or
`null`), `engineHours` + `engineHoursSource`, `litresPerHour` (or `null`),
`unavailableReason`, `inputsHash`, `inputsJson`, `revision`, `chainKey`,
`meterStallCount`, `reviewStatus`.
**Errors**: 422 `MACHINE_FUEL_CONSUMPTION_INPUT_INVALID` — missing/incomparable
endpoints, non-evidenced full-tank endpoints, reversed endpoint fills,
missing uncertainty label.

#### `GET /machinery/fuel/machines/{machineId}/consumption-cycles`

**Permission**: `MACHINERY_FUEL_READ` + `MACHINERY_FUEL_LEDGER_VIEW`.
Query: `method`, `currentOnly=true` (excludes superseded), `cursor`, `limit`.

#### `GET /machinery/fuel/consumption-cycles/{cycleId}`

**200**: `{ cycle, revisionChain }` — full provenance plus every revision of
the chain (id, revision, supersededById, computedAt, inputsHash).

#### `POST /machinery/fuel/consumption-cycles/{cycleId}/review`

**Permission**: `MACHINERY_FUEL_MANAGE` + `MACHINERY_FUEL_CONSUMPTION_REVIEW`.
The computing principal cannot review their own computation (403); superseded
revisions refuse review (409).

```json
{
  "outcome": "VARIANCE_FLAGGED",
  "reviewNote": "stall pattern consistent with meter fault — inspect",
  "idempotencyKey": "…"
}
```

`outcome`: `REVIEWED` | `VARIANCE_FLAGGED`. `reviewNote` min 10 chars.
A variance flag **requests review — it never implies misconduct**. Cycles
with ≥3 stalled meter segments are auto-flagged at computation time.

#### `GET /machinery/fuel/machines/{machineId}/consumption-summary`

**Permission**: `MACHINERY_FUEL_READ` + `MACHINERY_FUEL_CONSUMPTION_REPORT_VIEW`.
Query: `from`, `to`, `method`.
**200**: `{ machineId, cycleCount, methodsUsed, skippedOverlappingCycleIds,
totalConsumptionLitres, totalEngineHours, aggregateLitresPerHour, byMethod,
mixedMethodNote, recompute, aggregateNote, unavailableNote, cycles[] }` —
the aggregate is `Σconsumption / ΣqualifyingHours` over compatible, current,
non-overlapping cycles, never a mean of rates.

- **Methods are never blended.** With no `method` filter and more than one
  method present, the headline totals are `null`, `mixedMethodNote` explains
  why, and `byMethod` carries a separate aggregate per method. A `method`
  filter scopes everything to that one method.
- **`recompute`** reports recalculation freshness honestly:
  `{ pendingJobs, deadJobs, lastDeadError, lastDeadAt, freshnessNote }` —
  `pendingJobs` counts PENDING + in-flight jobs: fresh evidence recorded but
  not yet folded into the cycles shown; `deadJobs > 0` means a recalculation
  permanently failed and needs operator attention (`freshnessNote` says so).

---

### 2.4 Offline reconciliation cases (F4)

The durable capture path for **physically dispensed fuel whose posting
failed** — typically a late offline sync rejected because current stock is
insufficient. Stock is never invented to permit a retry.

**The offline contract for `POST /machinery/fuel/issues`**: include
`offlineCaptured: true` when the payload records fuel physically dispensed
while offline. If posting then fails for insufficient stock, the error is
`409 MACHINE_FUEL_OFFLINE_SYNC_STOCK_SHORT` with guidance; without the flag
the error remains `MACHINE_FUEL_INSUFFICIENT_STOCK`. Nothing is posted in
either case — no partial state.

> Offline honesty boundary: the backend provides durable idempotency,
> declared-time acceptance, and the reconciliation path. It does **not** by
> itself give the frontend offline capability — offline capture, evidence
> storage, and retry UX are client responsibilities.

#### `POST /machinery/fuel/reconciliation-cases`

**Permission**: `MACHINERY_FUEL_MANAGE` + `MACHINERY_FUEL_ISSUE_RECORD` at the storage's department.

| Field                    | Req | Notes                                                                                                   |
| ------------------------ | --- | ------------------------------------------------------------------------------------------------------- |
| `storageId`, `machineId` | ✔   |                                                                                                         |
| `quantityLitres`         | ✔   | positive ≤3dp                                                                                           |
| `declaredDispensedAt`    | ✔   | the physical dispensing time                                                                            |
| `declaredPayload`        | ✔   | the exact issue payload attempted — `machineId`/`storageId`/`quantityLitres` must match the case or 422 |
| `reasonText`             | ✔   | min 20 chars — a substantive account of the physical facts                                              |
| `evidenceDocumentIds`    | –   | in-scope AVAILABLE documents                                                                            |
| `idempotencyKey`         | –   |                                                                                                         |

```json
{
  "storageId": "s1…",
  "machineId": "m1…",
  "quantityLitres": 100,
  "declaredDispensedAt": "2027-01-10T05:30:00.000Z",
  "declaredPayload": {
    "storageId": "s1…",
    "machineId": "m1…",
    "quantityLitres": 100,
    "dispensedAt": "2027-01-10T05:30:00.000Z",
    "recipientEmployeeId": "e1…",
    "directIssueReason": "offline dispensing during outage"
  },
  "reasonText": "physically dispensed during the network outage at the weighbridge; vendor slip 9912 in hand",
  "idempotencyKey": "recon-case-0001"
}
```

**200**: `{ case, replayed }` — status `OPEN`, audit
`MACHINE_FUEL_RECONCILIATION_OPENED` + notification to the storage
department.

#### `POST /machinery/fuel/reconciliation-cases/{caseId}/retry`

Re-executes the exact declared payload through the genuine posting path.
**Permission**: same as create.

- Success (stock was honestly replenished in the meantime): the case becomes
  `RESOLVED`/`POSTED_ISSUE` with `linkedIssueId`; response
  `{ outcome: 'POSTED', issueId, case }`.
- Failure: `retryCount` increments, `lastRetryErrorCode` records the exact
  posting error; response `{ outcome: 'FAILED', errorCode, case }`. Nothing
  is invented; the case stays `OPEN`.
- A resolved case rejects further retries (409).

**Crash-safety contract**: a retry first claims the case atomically into
`RETRYING` (with `retryInFlightOrdinal` + `retryLeaseUntil`); a concurrent
resolve or second retry gets `409` while the slot is held. If the worker
crashes mid-attempt the lease expires and the next read or retry reclaims
the case to `OPEN` honestly — the in-flight state is never reported as open
work. Every attempt posts under the **per-case** idempotency key
`recon-{caseId}`, so a retry that committed its posting but died before the
case bookkeeping replays the ORIGINAL issue on the next attempt instead of
debiting stock twice.

#### `POST /machinery/fuel/reconciliation-cases/{caseId}/resolve`

**Permission**: `MACHINERY_FUEL_MANAGE` + `MACHINERY_FUEL_VARIANCE_REVIEW`.
The case creator cannot resolve their own case (403).

| resolution              | requirements                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ADJUSTMENT_RECONCILED` | `linkedAdjustmentId` required — must be an **APPROVED** adjustment **at the same storage** whose `kind` is `LOSS` and whose `quantityLitres` equals the case quantity **exactly** (unrecorded dispensing makes stock short by exactly that amount; any other correction is not evidence of this event → 422). An adjustment already linked to another case is refused (409) — one physical event per correction, enforced by a partial unique index on `(companyId, linkedAdjustmentId)`. The adjustment records the stock-side truth only — it never fabricates a machine fill or issue, so consumption evidence stays honest. |
| `NO_LONGER_REQUIRED`    | `resolutionNote` min 20 chars — substantive justification. The declared physical event is **kept** (payload, quantities, retry history are never erased); the resolution records that no posting is required — it does not delete evidence.                                                                                                                                                                                     |

```json
{
  "resolution": "NO_LONGER_REQUIRED",
  "resolutionNote": "verified duplicate capture of the same physical dispensing event",
  "expectedVersion": 0,
  "idempotencyKey": "…"
}
```

`expectedVersion` guards concurrent resolution (409 on stale).

#### Reads

- `GET /machinery/fuel/reconciliation-cases` — `status`, `storageId`,
  `machineId`, `cursor`, `limit`; scoped to readable sites/projects.
- `GET /machinery/fuel/reconciliation-cases/{caseId}` — full detail incl.
  declared payload and retry history.

Both require `MACHINERY_FUEL_READ` + `MACHINERY_FUEL_LEDGER_VIEW`.

---

## 3. Settings additions

`GET/PUT /machinery/fuel/settings` now also carries:

| field                            | default   | meaning                                                                                                           |
| -------------------------------- | --------- | ----------------------------------------------------------------------------------------------------------------- |
| `consumptionHourFallbackEnabled` | **false** | enables the work-time fallback for engine hours — always labelled `WORK_TIME_FALLBACK`, never proven engine hours |
| `ackWaiverEnabled`               | **false** | enables the witnessed `WAIVED` acknowledgement path (requires reason + authority regardless)                      |

Both are audited on change exactly like the F1/F2 settings.

---

## 4. Notifications

| event                                               | recipients           | payload                                                     |
| --------------------------------------------------- | -------------------- | ----------------------------------------------------------- |
| `MACHINE_FUEL_EXTERNAL_FILL_RECORDED`               | machine dept members | machineCode, sourceType, quantity                           |
| `MACHINE_FUEL_CONSUMPTION_COMPUTED`                 | machine dept members | machineCode, method, consumption/rate or unavailable reason |
| `MACHINE_FUEL_CONSUMPTION_VARIANCE_FLAGGED`         | machine dept members | explicit "review requested, not an accusation" wording      |
| `MACHINE_FUEL_RECONCILIATION_OPENED` / `…_RESOLVED` | storage dept members | storageCode, quantity/resolution                            |

All ride the existing durable outbox → inbox/realtime pipeline with
delivery-time access revalidation (extended to the new aggregate types);
rollback leaves no events and replay never duplicates. Fuel events do not
carry email intents — the email escalation path remains governed by the
existing verified-address + opt-in machinery (`lowStockEmailEnabled` for
low-stock alerts); nothing in F3/F4 broadens email delivery.

Worker verification (F4), confirmed against the implementation:

- **Bounded**: the relay claims at most `batchSize` (50) events per 500 ms
  tick under lease; the email relay is separately bounded the same way.
- **Recovery**: a crashed worker's events stay `PROCESSING` only until lease
  expiry, when the 60 s sweep (`reclaimExpiredLeases`) returns them to
  `PENDING`; socket publishes that never happened are republished from the
  durable inbox rows by the same sweep. Nothing lives only in memory.
- **Retries**: per-event exponential backoff (`BASE_BACKOFF_MS × 2^attempts`,
  recorded in a separate transaction so backoff survives delivery rollback),
  dead-lettering (`DEAD`) after 5 attempts — a poison event cannot block the
  queue because claims skip rows whose `nextAttemptAt` is in the future.
- **Deduplication**: `(companyId, eventKey)` is unique; inbox rows and email
  intents are written skip-on-duplicate, so outbox replays never duplicate
  notifications, and rollback leaves no rows at all.
- **Fair progression across tenants**: claims order by the random UUID `id`,
  so each batch is effectively a uniform random sample of the due backlog —
  a flooding tenant's events are picked only in proportion to their share of
  the backlog and other tenants progress in the same proportion. Ordering
  does not correlate with insertion time or tenant, so no insertion-order
  starvation is possible. Per-aggregate ordering is not required: every
  notification is a state-bearing pointer, not a sequencing instruction.
- The fuel low-stock reminder worker ticks every 60 s, processes at most 100
  due episodes per tick **in deterministic `(nextReminderAt, id)` order**,
  persists all state in episode rows, and uses deterministic per-(episode,
  ordinal) event keys — a restart loses nothing and a crash mid-tick cannot
  double-notify. Episodes it cannot progress — alerts disabled, reminder
  budget exhausted, a failing notification write — are **deferred** out of
  the due head (or unscheduled when the budget is spent), so dead rows can
  never squat on the bounded scan and starve healthy episodes behind them.
- The consumption-recompute worker (see §Durable recalculation) follows the
  same lease/backoff/dead-letter/reclaim conventions on its own job table —
  verified end-to-end by the hardening suite: a crash after posting commit
  but before recalculation is recovered from the durable intent row; two
  workers claiming concurrently see disjoint batches; retries run without
  any new evidence arriving; a permanently failing job dead-letters while
  healthy jobs behind it still progress.

---

## 5. Actor walkthrough — consumption verification

1. **Site engineer** records morning dips:
   `POST …/machines/{m}/level-observations` `{method: MEASURED_LITRES,
quantityLitres: 100, observedAt: …, hourMeterReading: 200}`.
2. During the week the machine is filled twice from site stock (F2 issue
   flow) and once by a vendor (`POST …/external-fills` with
   `externalVendorText`). The vendor fill never moves storage stock.
3. Evening closing dip: 60 L at hour meter 204.
4. **Machinery staff** computes:
   `POST …/machines/{m}/consumption-cycles` `{method: MEASURED_BALANCE,
openingObservationId, closingObservationId}` →
   `consumptionLitres 40 + additions`, `litresPerHour` from the 4 metered
   hours.
5. A late fill record appears inside the window (posted with a past
   `dispensedAt`). The system supersedes the cycle: revision 2 appears in the
   chain with the new fill in `inputsJson.fills`; revision 1 is immutable.
6. **Independent reviewer** inspects `GET /consumption-cycles/{id}` —
   `inputsJson` names every fill/return/reading — and posts
   `…/review {outcome: REVIEWED}`.
7. `GET …/consumption-summary` aggregates the machine's non-overlapping
   cycles as total litres ÷ total qualifying hours.

## 6. Actor walkthrough — offline recovery

1. Operator physically dispenses 100 L at 05:30 during a network outage;
   the app stores the payload + slip photo locally.
2. Connectivity returns; the app syncs with `offlineCaptured: true`. Stock is
   short (site tank at 30 L) → `409 MACHINE_FUEL_OFFLINE_SYNC_STOCK_SHORT`.
   Nothing posted.
3. The operator opens a case: `POST /reconciliation-cases` with the exact
   payload + evidence + a substantive reason.
4. A real supplier receipt arrives and is posted through the normal F1
   receipt flow — stock honestly rises to 230 L.
5. `POST …/reconciliation-cases/{id}/retry` → the genuine posting succeeds;
   the case resolves `POSTED_ISSUE` with the linked issue. Stock debited
   exactly once. The machine's fill feeds consumption windows normally.
6. Alternative ending: the count+adjustment path captures the physical truth
   instead; an independent reviewer resolves the case
   `ADJUSTMENT_RECONCILED` linking the approved adjustment.
