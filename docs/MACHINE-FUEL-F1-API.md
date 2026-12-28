# Diesel/Fuel F1 — Storage & Stock Accounting API Guide

**Milestone F1** delivers diesel storage administration, count-backed opening
stock, supplier receipts, physical counts, manual gain/loss adjustments with
independent approval, immutable ledger reversals, storage-to-storage transfers
with in-transit tracking, and low-stock alert episodes — all company-bound and
project/site scoped.

**Explicitly absent in F1 (later slices):** machine fuel requests, dispensing/
fill records, operator acknowledgements, consumption calculations, machine
returns of fuel, supplier returns, wallet/finance integration. No automatic
site-wallet debit or payment exists anywhere in this surface.

All requests: `Authorization: Bearer <token>` + `x-company-id: <uuid>`.
All quantities are exact decimal **litres** with at most 3 fractional digits
(`DECIMAL(14,3)`); submissions with more precision are rejected with
`MACHINE_FUEL_PRECISION_UNSUPPORTED` — never silently rounded. Monetary
metadata is **INR only** with at most 2 decimal places. All timestamps are
ISO-8601 with timezone; server posting time is always recorded separately
from reported physical time.

---

## 1. Permission model

### 1.1 Two independent gates

Every mutation and read passes **both**:

| Layer | Keys | Held by |
|---|---|---|
| Route gate (API permission) | `MACHINERY_FUEL_READ` / `MACHINERY_FUEL_MANAGE` | `COMPANY_OWNER`, `PROJECT_INCHARGE`, `PROJECT_DIRECTOR`, `MACHINERY_STAFF` (all seeded templates) |
| Operation gate (department operation) | see per-endpoint matrix | effective at the storage's responsible machinery department |

The API permission must **cover the storage's site** (company-wide, or the
project/site/head-office chain). The operation must be **effective at the
storage's responsible department** — through active membership + ACTIVE
`DepartmentOperation`, PI/PD leadership inheritance (non-sensitive,
`leadershipInheritable` catalogue entries only), or explicit grants. Disabled
(`INACTIVE`/`REVOKED`) employee operations win over every other path.
Authority is re-evaluated at posting/decision time inside the transaction —
including on idempotent replays, because the replay check happens after the
authority assertion.

### 1.2 Operation keys

| Operation | Class | leadershipInheritable | Purpose |
|---|---|---|---|
| `MACHINERY_FUEL_STORAGE_MANAGE` | recording | yes (new in F1) | storage create/configure/deactivate |
| `MACHINERY_FUEL_STOCK_RECEIVE` | recording | yes (new in F1) | opening init, receipt draft/edit/post/discard, transfer destination receipt |
| `MACHINERY_FUEL_STOCK_ADJUST` | recording | yes (new in F1) | physical count recording, adjustment **proposals** |
| `MACHINERY_FUEL_TRANSFER_RECORD` | recording | yes (new in F1) | transfer create/dispatch/return/close/cancel at the source |
| `MACHINERY_FUEL_VARIANCE_REVIEW` | decision | yes (pre-existing) | count review, adjustment **decisions** |
| `MACHINERY_FUEL_TRANSACTION_REVERSAL_REQUEST` | recording | yes (pre-existing) | reversal proposals |
| `MACHINERY_FUEL_TRANSACTION_REVERSAL_APPROVE` | decision | **no** (pre-existing) | reversal decisions — requires machinery membership or explicit grant |
| `MACHINERY_FUEL_LEDGER_VIEW` | read | yes (pre-existing) | ledger/position/summary/detail reads, storage list visibility |
| `MACHINERY_FUEL_RULES_CONFIGURE` | config | **no** (pre-existing) | company fuel settings |

New operations are seeded by migration `20270302000000_machine_fuel_f1` and
added to `MACHINERY_OPERATION_BUNDLE_V8` — the reconcile backfills existing
machinery departments additively (`ON CONFLICT DO NOTHING` preserves deliberate
disables).

### 1.3 Default provisioning matrix

| Actor | API keys | Effective operations | Can |
|---|---|---|---|
| PI/PD (project scope) | READ+MANAGE | recording ops inherited at site machinery departments; `VARIANCE_REVIEW` inherited; **not** `REVERSAL_APPROVE` | create storage, opening, receipts, counts, adjustments (propose+decide others'), transfers; cannot approve reversals |
| Machinery staff (site membership) | READ+MANAGE | full department bundle incl. reversal approval | everything within their department's storages, subject to proposer≠decider |
| Company owner | READ+MANAGE company-wide | no department operations by default | oversight reads; operational actions require membership/grants like anyone else |
| Sibling-site staff | READ+MANAGE at own site | own department only | nothing at other sites — 403 |

### 1.4 Separation of duties — absolute

Fuel actions are **not** in the self-approval policy catalogue, and no
configuration can change that: proposer ≠ decider for adjustments and
reversals, counter ≠ count reviewer, always. The check compares principal IDs
before any policy lookup — there is no bypass.

### 1.5 Concurrency and idempotency conventions

- Every mutation accepts an optional `idempotencyKey` (1–120 chars). First use
  executes; identical replay returns the original result with `replayed: true`;
  same key with a **changed business payload** → `409 MACHINE_FUEL_IDEMPOTENCY_CONFLICT`.
  `expectedVersion` and `idempotencyKey` itself are protocol fields excluded
  from the semantic fingerprint — retrying with a reloaded version replays.
- `expectedVersion` mutations use optimistic concurrency: stale version →
  `409 MACHINE_FUEL_VERSION_CONFLICT`. Reload the entity and retry.
- Unknown body fields are rejected (`400`) — the strict-body contract is
  enforced by pre-validation, not by serializer stripping. Client-writable
  balance, posting sequence, actor, or approval identity fields do not exist.
- Ledger ordering truth is `postingSeq` (monotonic per storage), **not**
  physical effective time. Backdated entries never rewrite earlier
  `balanceAfter` values; read the two as-of flavours in §6.

---

## 2. Storage

States: `active: true/false`, `initializedAt: null | timestamp`.
A storage is usable for stock movements only when active **and** initialized.

### `POST /api/v1/machinery/fuel/storages`

Gates: `MACHINERY_FUEL_MANAGE` covering the site + `MACHINERY_FUEL_STORAGE_MANAGE`
at the responsible department.

**Minimal payload:**
```json
{
  "siteId": "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11",
  "departmentId": "b1eebc99-9c0b-4ef8-bb6d-6bb9bd380a22",
  "code": "TNK-01",
  "name": "Main diesel tank",
  "idempotencyKey": "pi-create-tnk01-2027-03-02"
}
```

**Full payload:**
```json
{
  "siteId": "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11",
  "departmentId": "b1eebc99-9c0b-4ef8-bb6d-6bb9bd380a22",
  "code": "TNK-01",
  "name": "Main diesel tank",
  "locationText": "north yard, behind batching plant",
  "measuredCapacityLitres": 20000,
  "measurementMethod": "DIP_ROD",
  "calibrationJson": { "dipRodTable": "2027-02-calibration-v3", "tankShape": "horizontal-cylinder" },
  "lowStockThresholdLitres": 500,
  "lowStockRecoveryLitres": 800,
  "lowStockAlertsEnabled": true,
  "reminderCadenceMinutes": 240,
  "reminderMaxCount": 6,
  "idempotencyKey": "pi-create-tnk01-2027-03-02"
}
```

Rules: `code` uppercases and is unique per company (`409 MACHINE_FUEL_STORAGE_CODE_CONFLICT`).
`departmentId` must be an ACTIVE MACHINERY department scoped to the company/project/site
of the storage (`422 MACHINE_FUEL_DEPARTMENT_INVALID`). Threshold defaults to **500**;
recovery defaults to the threshold; recovery below threshold → `422 MACHINE_FUEL_RECOVERY_BELOW_THRESHOLD`.
`measurementMethod` ∈ `DIP_ROD | GAUGE | FLOWMETER | MANUAL_ESTIMATE` (default `MANUAL_ESTIMATE`).
`measuredCapacityLitres` is the only capacity enforcement input: receipts above it are
rejected. Unknown capacity (null) means no capacity check — never an assumed capacity.

**Response 200:** `{ storage: { id, code, name, active: true, initializedAt: null, postedBalanceLitres: "0.000", ledgerVersion: 0, lowStockThresholdLitres, ... , version: 0 }, replayed: false }`

### `GET /api/v1/machinery/fuel/storages?siteId=&projectId=&active=&cursor=&limit=`

Gate: READ. Returns `{ items, nextCursor }` — only storages whose sites the
caller's read scope covers **and** where `MACHINERY_FUEL_LEDGER_VIEW` is
effective at the responsible department (batch-evaluated, no per-row queries).
Cursor is the storage id; `limit` ≤ 200, default 50.

### `GET /api/v1/machinery/fuel/storages/:storageId`

Gate: READ covering the site + LEDGER_VIEW effective. Cross-tenant or
out-of-scope → 403/404 indistinguishable from nonexistence.

### `PATCH /api/v1/machinery/fuel/storages/:storageId`

Gates as create. Body (all optional except `expectedVersion`): `name`,
`locationText` (nullable), `measuredCapacityLitres` (nullable),
`measurementMethod`, `calibrationJson` (nullable), `lowStockThresholdLitres`,
`lowStockRecoveryLitres` (nullable → recovery collapses to threshold),
`lowStockAlertsEnabled`, `reminderCadenceMinutes` (nullable, 5–10080),
`reminderMaxCount` (0–100), `expectedVersion`, `idempotencyKey`.

**Threshold edits re-evaluate the low-stock condition in the same transaction:**
raising the threshold above the current balance opens an episode immediately;
disabling alerts freezes evaluation but never falsifies an open episode (it
stays factually OPEN, no new notifications, until re-enable or replenishment
re-evaluates).

### `POST /api/v1/machinery/fuel/storages/:storageId/deactivate`

Body: `{ reason, expectedVersion, idempotencyKey }`.
Refused with `409 MACHINE_FUEL_STORAGE_HAS_BALANCE` while posted balance is
nonzero; `409 MACHINE_FUEL_STORAGE_PENDING_WORK` while any adjustment/reversal
is PENDING_APPROVAL or any transfer involving the storage is unresolved
(DRAFT/IN_TRANSIT/DISPUTED/RECEIVED-not-closed). Deactivation is a
configuration tombstone — the ledger is never deleted.

### `POST /api/v1/machinery/fuel/storages/:storageId/reactivate`

Body: `{ expectedVersion, idempotencyKey }`. Restores `active`; initialization
state is unchanged.

### `POST /api/v1/machinery/fuel/storages/:storageId/opening-balance`

Gates: MANAGE + `MACHINERY_FUEL_STOCK_RECEIVE`. Exactly-once — the count-backed
initialization.

```json
{
  "observedQuantityLitres": 1200.5,
  "countedAt": "2027-03-02T06:30:00.000Z",
  "measurementMethod": "DIP_ROD",
  "evidenceDocumentIds": ["c2eebc99-9c0b-4ef8-bb6d-6bb9bd380a33"],
  "note": "commissioning count, joint with supplier",
  "idempotencyKey": "opening-tnk01-2027-03-02"
}
```

`observedQuantityLitres` may be **0** — genuine zero opening is a valid
explicit initialization distinct from missing initialization. Second attempt →
`409 MACHINE_FUEL_ALREADY_INITIALIZED` (corrections go through reversal or
adjustment). Creates the pinned stock count at ledger version 0 and posts the
`OPENING_BALANCE` ledger entry atomically. Response includes `ledgerEntry`.

---

## 3. Supplier receipts

States: `DRAFT → POSTED | DISCARDED`. Only `POSTED` moves stock, only by
`actualQuantityLitres` — never the supplier-stated quantity, never the invoice total.

### `POST /api/v1/machinery/fuel/storages/:storageId/receipts`

Gates: MANAGE + `MACHINERY_FUEL_STOCK_RECEIVE`.

**Minimal payload:**
```json
{
  "deliveredAt": "2027-03-02T07:15:00.000Z",
  "actualQuantityLitres": 480.25,
  "idempotencyKey": "receipt-ch1042-v1"
}
```

**Full payload:**
```json
{
  "deliveredAt": "2027-03-02T07:15:00.000Z",
  "actualQuantityLitres": 480.25,
  "supplierName": "Bharat Petroleum",
  "supplierReference": "BPCL-OUTLET-4412",
  "challanNumber": "CH-1042",
  "invoiceNumber": "INV-88",
  "referenceNumber": "PO-2027-114",
  "statedQuantityLitres": 500,
  "discrepancyNote": "tanker dip short by 19.75 at delivery point",
  "unitPriceInr": 89.5,
  "totalPriceInr": 42982.38,
  "vehicleRegistration": "MH12AB1234",
  "receivedFromText": "tanker driver Ramesh, BPCL depot Pune",
  "receiptSlipDocumentIds": ["c2eebc99-9c0b-4ef8-bb6d-6bb9bd380a33"],
  "photoDocumentIds": ["d3eebc99-9c0b-4ef8-bb6d-6bb9bd380a44", "e4eebc99-9c0b-4ef8-bb6d-6bb9bd380a55"],
  "remarks": "morning delivery, verified by dip rod",
  "idempotencyKey": "receipt-ch1042-v1"
}
```

Price rule: when both `unitPriceInr` and `totalPriceInr` are present they must
agree with `unit × actual` within **±1.00 INR** (supplier per-line rounding);
wider gaps → `422 MACHINE_FUEL_PRICE_MISMATCH`. When only unit price is present
the server derives the total. When only the total is present it is stored as
given. No wallet/payment linkage is created — ever.

Evidence rule: every document must exist in the same company, be `AVAILABLE`,
and its scope must cover the storage site (COMPANY, or HEAD_OFFICE/PROJECT/SITE
chain) — otherwise `422 MACHINE_FUEL_DOCUMENT_INVALID` naming every offending id.

Draft creation does not require prior initialization; **posting does**
(`409 MACHINE_FUEL_NOT_INITIALIZED`). Response: `{ receipt: { id, status: "DRAFT", discrepancyLitres, ... , version: 0 }, replayed: false }`.
`discrepancyLitres` is server-derived (`stated − actual`), never client-supplied.

### `PATCH /api/v1/machinery/fuel/receipts/:receiptId`

**Full replacement** of the editable payload (same fields as create) plus
`expectedVersion` — omitted fields are cleared. DRAFT only
(`409 MACHINE_FUEL_RECEIPT_NOT_DRAFT` otherwise).

### `POST /api/v1/machinery/fuel/receipts/:receiptId/post`

Body: `{ expectedVersion, idempotencyKey }`. Atomically: validates state and
authority, posts the `RECEIPT` ledger entry at `deliveredAt` effective time
with server posting time recorded separately, transitions the receipt, writes
audit + outbox (`MACHINE_FUEL_RECEIPT_POSTED` to responsible staff/leadership
except the actor), evaluates low stock. Double post → `409 MACHINE_FUEL_RECEIPT_ALREADY_POSTED`.
Concurrent posts of different receipts serialize on the storage row lock —
combined inflow never corrupts the running balance.

### `POST /api/v1/machinery/fuel/receipts/:receiptId/discard`

Body: `{ expectedVersion, reason?, idempotencyKey }`. DRAFT → DISCARDED, no
stock effect, history retained. A discarded receipt can never post.

### `GET` list/detail

`GET /machinery/fuel/storages/:storageId/receipts?status=&cursor=&limit=` →
`{ items, nextCursor }`; `GET /machinery/fuel/receipts/:receiptId` → the receipt.
READ gate + LEDGER_VIEW.

---

## 4. Physical counts

A count is an **observation pinned to a ledger version** — it never moves stock.

### `POST /api/v1/machinery/fuel/storages/:storageId/counts`

Gates: MANAGE + `MACHINERY_FUEL_STOCK_ADJUST`. Requires initialized storage.

```json
{
  "countedAt": "2027-03-02T18:00:00.000Z",
  "observedQuantityLitres": 975,
  "measurementMethod": "DIP_ROD",
  "evidenceDocumentIds": [],
  "note": "evening count",
  "idempotencyKey": "count-tnk01-2027-03-02-evening"
}
```

Server pins `pinnedLedgerVersion` = current ledger version and derives
`expectedQuantityLitres` and `varianceLitres`. Nonzero variance emits
`MACHINE_FUEL_COUNT_VARIANCE` to responsible staff — an observation notice,
never a stock movement. Response: `{ count: { id, status: "RECORDED", pinnedLedgerVersion, varianceLitres, ... }, replayed: false }`.

### `GET /machinery/fuel/counts/:countId`

Returns the count plus `movementsAfterPin`: every ledger entry posted after
the pin, each flagged `physicallyBeforeCount` (effectiveAt ≤ countedAt). This
is the staleness exposure surface — movements during/after counting are
visible, never hidden.

### `POST /machinery/fuel/counts/:countId/review`

Gates: MANAGE + `MACHINERY_FUEL_VARIANCE_REVIEW`; the counter can never review
their own count (`403 MACHINE_FUEL_SELF_DECISION_DENIED`).
Body: `{ outcome: "ACCEPTED" | "REJECTED", note?, idempotencyKey? }`.
ACCEPTED = the observation stands as evidence (no stock implication);
REJECTED = bad measurement, excluded from adjustment linkage.

---

## 5. Adjustments

States: `PENDING_APPROVAL → APPROVED | REJECTED`. The proposal never moves
stock; approval is the only movement path.

### `POST /api/v1/machinery/fuel/storages/:storageId/adjustments`

Gates: MANAGE + `MACHINERY_FUEL_STOCK_ADJUST`.

```json
{
  "kind": "LOSS",
  "quantityLitres": 25,
  "reasonText": "evaporation and handling loss — weekly reconciliation",
  "evidenceDocumentIds": ["f5eebc99-9c0b-4ef8-bb6d-6bb9bd380a66"],
  "countId": "a6eebc99-9c0b-4ef8-bb6d-6bb9bd380a77",
  "idempotencyKey": "adj-loss-25-week9"
}
```

`countId` optional — links the proposal to a count as its reconciliation
baseline. `reasonText` required always. Response: `{ adjustment: { id, status: "PENDING_APPROVAL", version: 0 }, replayed: false }`.
Emits `MACHINE_FUEL_ADJUSTMENT_PROPOSED`.

### `POST /machinery/fuel/adjustments/:adjustmentId/decide`

Gates: MANAGE + `MACHINERY_FUEL_VARIANCE_REVIEW`; proposer can never decide
(`403 MACHINE_FUEL_SELF_DECISION_DENIED` — absolute, no self-approval bypass).
Body: `{ outcome: "APPROVED" | "REJECTED", note?, expectedVersion, idempotencyKey? }`.

Approval atomically: re-validates authority, applies the **count reconciliation
rule** when count-linked, posts exactly one `ADJUSTMENT_GAIN`/`ADJUSTMENT_LOSS`
entry, transitions the decision row (versioned — two concurrent approvals
degenerate to exactly one movement), writes audit + outbox. Insufficient stock
for a loss → `409 MACHINE_FUEL_INSUFFICIENT_STOCK`, nothing persists, the
proposal stays PENDING and can be approved after replenishment.

**Count reconciliation rule** (decision time): the reconciled baseline is the
pinned expected quantity plus in−out of entries posted after the pin whose
physical time is at or before the count. `variance = observed − baseline`.
GAIN requires variance > 0 and `quantityLitres == variance` exactly; LOSS
requires variance < 0 and `quantityLitres == −variance` exactly. Any mismatch →
`409 MACHINE_FUEL_COUNT_RECONCILIATION_MISMATCH` — record a fresh count or
correct the proposal. A warning is never sufficient protection; the mismatch
blocks posting.

`REJECTED` preserves the full proposal/decision history and posts nothing.

---

## 6. Reversals

A reversal corrects an **erroneous accounting entry** by appending a
compensating mirror entry — the original ledger row is never modified.
F1 reversible types: `OPENING_BALANCE`, `RECEIPT`, `ADJUSTMENT_GAIN`,
`ADJUSTMENT_LOSS`. Reversal entries themselves are never reversible (no
chains). Transfers correct through return-to-source/closure, machine movements
do not exist until F2.

### `POST /api/v1/machinery/fuel/storages/:storageId/reversals`

Gates: MANAGE + `MACHINERY_FUEL_TRANSACTION_REVERSAL_REQUEST`.

```json
{
  "targetLedgerEntryId": "b7eebc99-9c0b-4ef8-bb6d-6bb9bd380a88",
  "reasonText": "receipt recorded against wrong storage — should be TNK-02",
  "evidenceDocumentIds": [],
  "idempotencyKey": "rev-receipt-1042"
}
```

Duplicate pending reversal against the same entry → `409 MACHINE_FUEL_REVERSAL_ALREADY_EXISTS`;
unsupported type → `422 MACHINE_FUEL_REVERSAL_UNSUPPORTED_TYPE`. A rejected
reversal does not block a corrected re-proposal.

### `POST /machinery/fuel/reversals/:reversalId/decide`

Gates: MANAGE + `MACHINERY_FUEL_TRANSACTION_REVERSAL_APPROVE` — **not
leadership-inheritable**: reversal approval requires machinery membership or
an explicit grant. Proposer ≠ decider, absolutely.

Approval appends the mirror `REVERSAL` entry (in/out inverted), links
`reversedByEntryId` on the target and `reversalOfEntryId` on the compensating
entry — both visible in reads. A reversal that would drive posted stock
negative is rejected with `409 MACHINE_FUEL_INSUFFICIENT_STOCK`: a reversal
never fabricates available diesel.

---

## 7. Transfers

States: `DRAFT → IN_TRANSIT → RECEIVED | DISPUTED → CLOSED | RETURNED_TO_SOURCE`;
`DRAFT → CANCELLED`. Source stock decreases **at dispatch**; destination stock
increases only by **actual received quantity** at receipt.

Conservation invariant — proved by the integration suite:
`dispatched = received + returned + lossAccepted` before any transfer can close.

### `POST /api/v1/machinery/fuel/transfers`

Gates: MANAGE + `MACHINERY_FUEL_TRANSFER_RECORD` **at the source** storage.

```json
{
  "sourceStorageId": "c8eebc99-9c0b-4ef8-bb6d-6bb9bd380a99",
  "destinationStorageId": "d9eebc99-9c0b-4ef8-bb6d-6bb9bd380aa0",
  "quantityLitres": 400,
  "reasonText": "site B replenishment — their tank at 120 L",
  "evidenceDocumentIds": [],
  "idempotencyKey": "transfer-2027-03-02-001"
}
```

Both storages must be active; same-storage → `422 MACHINE_FUEL_TRANSFER_SAME_STORAGE`.
Creates a DRAFT — no stock effect.

### `POST /machinery/fuel/transfers/:transferId/dispatch`

Body: `{ expectedVersion, evidenceDocumentIds?, idempotencyKey? }`. Posts
`TRANSFER_OUT` at the source — stock decreases now. Locks both storages in
deterministic ascending-id order. Insufficient source stock →
`409 MACHINE_FUEL_INSUFFICIENT_STOCK`. Concurrent dispatches serialize on the
source row lock; combined outflow can never exceed balance. Emits
`MACHINE_FUEL_TRANSFER_DISPATCHED` to destination-side recipients.

### `POST /machinery/fuel/transfers/:transferId/receive`

Gates: MANAGE + `MACHINERY_FUEL_STOCK_RECEIVE` **at the destination** — an
ordinary destination receiver needs no source-management authority.

```json
{
  "receivedQuantityLitres": 370,
  "receivedAt": "2027-03-02T15:40:00.000Z",
  "evidenceDocumentIds": ["eaebc99-9c0b-4ef8-bb6d-6bb9bd380bb1"],
  "note": "short by 30 on arrival dip",
  "dispute": true,
  "idempotencyKey": "receive-transfer-001"
}
```

Posts `TRANSFER_IN` at the destination by the actual quantity. Receipts
accumulate (`totalReceivedLitres`); receiving beyond outstanding →
`409 MACHINE_FUEL_TRANSFER_OVER_RECEIVE` — genuine excess resolves as a
documented gain adjustment at the destination, never by inflating the transfer.
Receiving the full outstanding transitions to `RECEIVED`; a short receipt with
`dispute` or a note transitions to `DISPUTED` (partial receipts without dispute
stay IN_TRANSIT awaiting the remainder).

### `POST /machinery/fuel/transfers/:transferId/return-to-source`

Gates as dispatch (source side). Dispatched fuel physically coming back posts
`TRANSFER_IN` at the **source** — never a reversal of the dispatch, because the
dispatch was real. Bounded by outstanding. Fully returned → `RETURNED_TO_SOURCE`.

### `POST /machinery/fuel/transfers/:transferId/close`

Body: `{ lossAcceptedLitres?, lossReasonText?, evidenceDocumentIds?, closureNote?, expectedVersion, idempotencyKey? }`.
Closure is impossible while any unexplained outstanding remains
(`409 MACHINE_FUEL_TRANSFER_OUTSTANDING`) — every litre must be received,
returned, or accepted as documented loss (loss requires `lossReasonText`).
Accepted loss is **not** re-posted to stock: the dispatch already deducted it
at source; the closure row is the authoritative variance record.

### `POST /machinery/fuel/transfers/:transferId/cancel`

DRAFT only (`409 MACHINE_FUEL_TRANSFER_STATE` after dispatch). No stock ever
moved for a draft, so cancellation is pure state.

### `GET` list/detail

`GET /machinery/fuel/transfers?storageId=&status=&cursor=&limit=` — transfers
where the caller-visible storage is source or destination;
`GET /machinery/fuel/transfers/:transferId`.

---

## 8. Ledger, position, summary, alerts, settings

### `GET /machinery/fuel/storages/:storageId/ledger?entryType=&effectiveFrom=&effectiveTo=&cursor=&limit=`

Newest-first (`postingSeq` desc) cursor pagination; cursor is the last seen
`postingSeq`. Each entry: `id, entryCode, entryType, quantityInLitres,
quantityOutLitres, balanceAfterLitres, effectiveAt, postedAt, postingSeq,
receiptId/adjustmentId/reversalId/transferId/countId links, reversalOfEntryId,
reversedByEntryId, reasonText, evidenceDocumentIds, metaJson, actorPrincipalId`.
Ledger rows are immutable — there is no update or delete path anywhere.

### `GET /machinery/fuel/storages/:storageId/position?asOfSeq=&asOfPostedAt=&asOfObservedAt=`

Three explicit flavours, deliberately separate:

- `current` — the cached balance (a pure ledger projection).
- `asPosted` — what the ledger said in **posting order** at seq/time: includes
  backdated entries posted before that point.
- `asObserved` — honest reconstruction by physical time: Σin−Σout of entries
  with `effectiveAt ≤ T`. A late-posted backdated entry changes the as-observed
  past — the two flavours diverging is exactly what makes backdating visible
  instead of silent.

### `GET /machinery/fuel/storages/:storageId/summary?from=&to=`

Bounded period aggregation (one grouped query): opening/closing balance plus
per-type totals `{ entryType, count, totalInLitres, totalOutLitres }`.

### `GET /machinery/fuel/ledger-entries/:entryId`

Single entry with `reversedBy` linkage resolved.

### `GET /machinery/fuel/alerts?storageId=&status=&cursor=&limit=`

Alert episodes. Exactly one OPEN episode per storage at any time (durable
episode row, not a notification counter). Fields include `openedAtBalanceLitres`,
`thresholdLitres`, `notificationsSent`, `lastNotifiedAt`, `nextReminderAt`,
`acknowledgedByPrincipalIds`, resolution fields.

Episode lifecycle: opens when a posted movement takes balance ≤ threshold;
repeat postings below threshold never spawn new episodes; resolves only when
balance ≥ recovery boundary (hysteresis — recovery defaults to the threshold,
validated never below it); threshold edits re-evaluate immediately; reminder
cadence/caps are per-storage and bounded (5 min – 7 days, 0–100 reminders);
`lowStockAlertsEnabled: false` freezes evaluation but never falsifies an open
episode.

### `POST /machinery/fuel/alerts/:episodeId/acknowledge`

Body: `{ idempotencyKey? }`. Appends the caller to `acknowledgedByPrincipalIds`
— acknowledgement is a factual record, not a resolution.

### `GET|PUT /machinery/fuel/settings`

Company fuel settings. PUT gates: MANAGE + `MACHINERY_FUEL_RULES_CONFIGURE`
(not leadership-inheritable). Fields: `adjustmentAutoApproveBelowLitres`
(nullable — **default null = automatic approval OFF**; when set, bounded small
adjustments skip manual approval but never bypass any other permission or the
audit/outbox trail), `lowStockEmailEnabled` (default false — email only under
this explicit opt-in), `expectedVersion`, `idempotencyKey`.
F2/F3 policy surface fields exist in the schema but are inert in F1.

---

## 9. Error catalogue (fuel-specific)

| Code | HTTP | Meaning |
|---|---|---|
| `MACHINE_FUEL_STORAGE_NOT_FOUND` | 404 | storage unknown in this company |
| `MACHINE_FUEL_STORAGE_INACTIVE` | 409 | storage deactivated |
| `MACHINE_FUEL_STORAGE_HAS_BALANCE` | 409 | deactivation blocked by nonzero balance |
| `MACHINE_FUEL_STORAGE_PENDING_WORK` | 409 | deactivation blocked by pending decisions/transfers |
| `MACHINE_FUEL_STORAGE_CODE_CONFLICT` | 409 | duplicate code per company |
| `MACHINE_FUEL_NOT_INITIALIZED` | 409 | no opening initialization yet |
| `MACHINE_FUEL_ALREADY_INITIALIZED` | 409 | second opening attempt |
| `MACHINE_FUEL_INSUFFICIENT_STOCK` | 409 | movement would drive stock negative |
| `MACHINE_FUEL_CAPACITY_EXCEEDED` | 409 | above measured tank capacity |
| `MACHINE_FUEL_PRECISION_UNSUPPORTED` | 422 | more than 3 fractional digits (or 2 for INR) |
| `MACHINE_FUEL_QUANTITY_INVALID` | 422 | non-positive/invalid quantity or money |
| `MACHINE_FUEL_RECEIPT_NOT_FOUND` / `…_NOT_DRAFT` / `…_ALREADY_POSTED` | 404/409/409 | receipt lifecycle |
| `MACHINE_FUEL_COUNT_NOT_FOUND` / `…_STALE` / `…_RECONCILIATION_MISMATCH` | 404/409/409 | count anchoring rules |
| `MACHINE_FUEL_ADJUSTMENT_NOT_FOUND` / `…_NOT_PENDING` | 404/409 | adjustment lifecycle |
| `MACHINE_FUEL_SELF_DECISION_DENIED` | 403 | proposer=counter attempted own decision — absolute |
| `MACHINE_FUEL_REVERSAL_*` | 404/409/422 | reversal lifecycle, duplicates, unsupported types |
| `MACHINE_FUEL_ENTRY_ALREADY_REVERSED` | 409 | target already compensated |
| `MACHINE_FUEL_TRANSFER_*` | 404/409/422 | state machine, same-storage, over-receive, unexplained outstanding |
| `MACHINE_FUEL_VERSION_CONFLICT` | 409 | stale expectedVersion |
| `MACHINE_FUEL_IDEMPOTENCY_CONFLICT` | 409 | key reused with changed business payload |
| `MACHINE_FUEL_SCOPE_DENIED` | 403 | API permission scope does not cover the site |
| `MACHINE_FUEL_DEPARTMENT_INVALID` | 422 | responsible department not ACTIVE MACHINERY covering the site |
| `MACHINE_FUEL_DOCUMENT_INVALID` | 422 | evidence unknown/unavailable/out-of-scope (message names ids) |
| `MACHINE_FUEL_PRICE_MISMATCH` | 422 | total disagrees with unit×actual beyond ±1.00 INR |
| `MACHINE_FUEL_RECOVERY_BELOW_THRESHOLD` | 422 | inverted hysteresis |
| `OPERATION_NOT_ASSIGNED` | 403 | operation not effective at the department (incl. admin-disabled) |

---

## 10. Notification matrix

All events travel the durable outbox → inbox/socket pipeline with live access
revalidation: a principal whose authority is revoked between emit and delivery
never receives the inbox row. Email only when `lowStockEmailEnabled` is on AND
the event is a low-stock episode event; everything else is in-app + realtime.
A notification failure never rolls back a stock transaction (skip-duplicates
insert; the outbox row commits atomically with the movement).

| Event | Audience (excluding the actor) |
|---|---|
| `MACHINE_FUEL_LOW_STOCK_OPENED` / `_REMINDER` / `_RESOLVED` | currently authorized PI/PD + responsible machinery staff |
| `MACHINE_FUEL_RECEIPT_POSTED` | responsible staff + leadership |
| `MACHINE_FUEL_COUNT_VARIANCE` | responsible staff + leadership |
| `MACHINE_FUEL_ADJUSTMENT_PROPOSED` / `_APPROVED` / `_REJECTED` | decision-capable reviewers; proposer always informed of outcome |
| `MACHINE_FUEL_REVERSAL_PROPOSED` / `_APPROVED` / `_REJECTED` | reversal approvers; proposer informed of outcome |
| `MACHINE_FUEL_TRANSFER_DISPATCHED` / `_RETURNED` / `_CLOSED` / `_CANCELLED` | opposite-side recipients |
| `MACHINE_FUEL_TRANSFER_RECEIVED` / `_DISPUTED` | source-side recipients |

---

## 11. Actor walkthroughs

### 11.1 PI creates storage and records opening stock

1. `POST /machinery/fuel/storages` — site in their project, responsible
   machinery department at that site, threshold default 500 or explicit.
2. Physically count the tank with a witness; upload dip-rod photo through the
   Document service (`DOCUMENT_UPLOAD` at site scope, document becomes
   `AVAILABLE`).
3. `POST /machinery/fuel/storages/:id/opening-balance` with the observed
   quantity, count time, method, evidence document ids. Zero is a legitimate
   opening for a new empty tank.
4. Verify: `GET …/position` → `current.balanceLitres`; `GET …/ledger` → one
   `OPENING_BALANCE` entry, `balanceAfterLitres` equal to the opening.

### 11.2 PI receives supplier diesel

1. Tanker arrives; PI verifies challan, dips the tank before/after, photographs
   the delivery and the slip, uploads documents.
2. `POST …/receipts` with actual received litres (the dip-verified figure),
   stated quantity from the challan, prices if invoiced — the server derives
   discrepancy and validates price consistency.
3. Review the draft (`GET /machinery/fuel/receipts/:id`), correct with `PATCH`
   if the entry was mistyped (full replacement semantics).
4. `POST …/post` with the current `version` — balance increases by exactly the
   actual quantity; ledger shows the entry with challan provenance in
   `metaJson`. If the load was a mistake, `POST …/discard` instead — stock is
   unaffected either way until posting.

### 11.3 Machinery employee records a count and proposes an adjustment

1. Evening dip: `POST …/counts` with observed quantity — response shows the
   variance against the pinned ledger version. If a receipt posts while the
   count is being written up, `GET /machinery/fuel/counts/:id` exposes it in
   `movementsAfterPin` with physical-time flags.
2. An independent reviewer accepts the count (`POST …/review`).
3. `POST …/adjustments` with `countId`, kind LOSS/GAIN and the exact variance
   quantity, reason and evidence.

### 11.4 Independent reviewer approves/rejects

1. Reviewer (PI/PD or another machinery member with `VARIANCE_REVIEW`) opens
   `GET /machinery/fuel/adjustments/:id`, inspects evidence documents.
2. `POST …/decide` — approval validates the count reconciliation: the proposed
   quantity must equal the reconciled variance exactly, or the decision is
   refused and the count/proposal must be corrected. Rejection preserves the
   full history.
3. Proposer can never self-decide: the service compares principal IDs before
   any policy lookup — no configuration bypasses this for fuel.

### 11.5 Source dispatches and destination receives a transfer

1. PI (or authorized staff) at the source: `POST /machinery/fuel/transfers`
   then `POST …/dispatch` — source balance decreases immediately, destination
   staff are notified.
2. Destination staff physically receive the tanker, dip their tank, and
   `POST …/receive` with the **actual** quantity. Short by 30 with a note →
   transfer goes DISPUTED, destination balance up by exactly what arrived.
3. Resolution paths: the remainder arrives later (second `receive`), physically
   returns (`return-to-source`), or is accepted as documented loss
   (`close` with `lossReasonText`). Nothing silently deletes in-transit stock;
   `dispatched = received + returned + lossAccepted` always before closure.

### 11.6 Ledger, reconciliation and low-stock visibility

1. `GET …/ledger` — immutable entries with running `balanceAfterLitres`;
   compare against `GET …/position` `current` — they are the same number by
   construction (the suite proves Σ(in−out) ≡ balanceAfter ≡ cached balance).
2. Backdated entry investigation: compare `asPosted` vs `asObserved` — their
   divergence is the backdating made visible.
3. Low stock: the episode appears in `GET /machinery/fuel/alerts` the moment a
   posting crosses the threshold; one episode, reminders per cadence/caps,
   resolution only past the recovery boundary. Acknowledge with
   `POST …/acknowledge`. PI tunes thresholds per storage; the company-wide
   email opt-in lives in `GET|PUT /machinery/fuel/settings`.

---

## 12. Offline boundaries

- Drafts (receipts) and evidence links are retryable through idempotency keys —
  an offline client can safely re-execute the same logical operation.
- Nothing offline is posted stock: a movement exists only when the server
  accepts it inside the posting transaction. Unsynced client state must be
  presented as pending, never as stock on hand.
- `effectiveAt`/`deliveredAt`/`countedAt` preserve physical time; `postedAt`/
  `postingSeq` are server truth. Late synchronization of physically dispensed
  fuel has no hidden automatic path in F1 — it reconciles through counted
  variance → adjustment with evidence, exactly like any other unexplained
  difference.
- Backend idempotency is not complete offline mobile support; F1 claims no
  mobile offline mode.
