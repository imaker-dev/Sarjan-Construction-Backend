# Machine Fuel / Diesel — Actor Flows (Machinery / PI-PD)

The complete diesel-fuel API organized **by actor**, step by step, with exact
endpoints, payloads, and realistic responses. This document is the operator
guide; per-phase reference details live in:

- `docs/MACHINE-FUEL-F1-API.md` — storages, receipts, counts, adjustments,
  reversals, transfers, ledger, alerts
- `docs/MACHINE-FUEL-F2-API.md` — fuel requests, dispensing, acknowledgement,
  returns, disputes
- `docs/MACHINE-FUEL-F3-API.md` — level observations, external fills,
  consumption cycles, offline reconciliation

The two actors:

| Actor | Example person | What they do |
|---|---|---|
| **Machinery employee** | Meena — Machinery dept staff at Site A | full operational flow inside their department's storages: setup, receiving, dispensing, returns, transfers, counts, reversal decisions, observations, consumption cycles, reconciliation |
| **PI/PD** | Anita — Project Incharge covering Site A | leadership-inherited recording + oversight: storage setup, receipts, counts, proposals, **decisions on counts/adjustments/disputes/cycles/cases**, request submission — but NOT request approval, reversal approval, or settings |

> A fuel **requester** is not a separate seeded role: anyone with
> `MACHINERY_FUEL_REQUEST_CREATE` effective at the storage's machinery
> department (machinery staff, or PI/PD by inheritance) may raise a request.
> Only a reviewer holding the non-inheritable decision ops can decide it.

---

## Part 0 — Conventions (read once, applies everywhere)

**Headers on every call:**

```http
Authorization: Bearer <accessToken from POST /api/v1/auth/login>
x-company-id: <company UUID>
Content-Type: application/json
```

Base path below is `/api/v1/machinery/fuel` — shown relative.

**Two independent authorization gates, always:**

1. **API permission** at the route — `MACHINERY_FUEL_READ` or
   `MACHINERY_FUEL_MANAGE` — whose scope must cover the storage's site.
2. **Department operation** effective at the storage's **responsible
   machinery department** — via active membership + ACTIVE
   `DepartmentOperation`, PI/PD leadership inheritance (only for ops flagged
   `leadershipInheritable`), or explicit grant.

Authority is re-evaluated **inside the transaction** at decision/post time —
including on idempotent replays. A revoked principal replaying an old key
gets `403`, not a phantom replay.

**Idempotency + versioning:**

- Mutations accept `idempotencyKey` (1–120 chars). First use executes;
  identical replay returns the original result with `replayed: true`; same
  key + changed business payload → `409 MACHINE_FUEL_IDEMPOTENCY_CONFLICT`.
- Versioned rows take `expectedVersion`; stale →
  `409 MACHINE_FUEL_VERSION_CONFLICT`. Reload and retry.
- All bodies are **strict** (`additionalProperties: false`) — send exactly
  the fields shown.
- After three failed serialization-conflict attempts a mutation returns
  `409 MACHINE_FUEL_TRANSIENT_TX_CONFLICT` — a documented "safe to retry"
  signal, never an unexplained 500.

**Separation of duties — absolute, no policy can bypass:**

- adjustment proposer ≠ decider; reversal proposer ≠ approver;
- counter ≠ count reviewer; fuel requester ≠ request decider;
- consumption-cycle computer ≠ reviewer; reconciliation-case creator ≠
  resolver.

**Ledger truth:** litres are `Decimal(10,3)` strings in JSON
(`"60.000"`). Ordering truth is `postingSeq` (posting order), not physical
`effectiveAt` — backdated entries never rewrite earlier `balanceAfter`.

**Error envelope:**

```json
{ "error": { "code": "MACHINE_FUEL_INSUFFICIENT_STOCK", "message": "…", "requestId": "…" } }
```

**Document upload** (for `*DocumentId` fields):

```http
POST /api/v1/media/upload?siteId=<site-uuid>     (multipart, field "file")
→ { "documentId": "…" }
```

Documents must be `AVAILABLE`, same company, scope covering the site —
else `422 MACHINE_FUEL_DOCUMENT_INVALID` naming every offending id.

IDs below are illustrative. All timestamps ISO-8601 UTC.

---
---

# PART 1 — MACHINERY EMPLOYEE FLOW

```
setup ─▶ stock in (receipts) ─▶ dispensing (requests → issue → ack)
     ─▶ returns ─▶ transfers ─▶ counts → adjustments → reversals
     ─▶ observations / external fills ─▶ consumption cycles
     ─▶ offline reconciliation
```

## 1.1 Create a storage and initialize it

### Step 1 — `POST /machinery/fuel/storages`

Op `MACHINERY_FUEL_STORAGE_MANAGE` at the responsible machinery department.

```json
{
  "siteId": "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11",
  "departmentId": "b1eebc99-9c0b-4ef8-bb6d-6bb9bd380a22",
  "code": "TNK-01",
  "name": "Main diesel tank",
  "locationText": "north yard, behind batching plant",
  "measuredCapacityLitres": 20000,
  "measurementMethod": "DIP_ROD",
  "lowStockThresholdLitres": 500,
  "lowStockRecoveryLitres": 800,
  "reminderCadenceMinutes": 240,
  "reminderMaxCount": 6,
  "idempotencyKey": "meena-create-tnk01"
}
```

`200` → `{ "storage": { "id": "st-1…", "code": "TNK-01", "active": true,
"initializedAt": null, "postedBalanceLitres": "0.000", "ledgerVersion": 0,
"version": 0 }, "replayed": false }`

A storage moves stock only when `active` **and** `initializedAt` is set —
the count-backed opening is the only initialization path.

### Step 2 — `POST /machinery/fuel/storages/{storageId}/opening-balance`

Op `MACHINERY_FUEL_STOCK_RECEIVE`. Exactly-once — a second attempt is
`409 MACHINE_FUEL_ALREADY_INITIALIZED` (corrections go through reversal or
adjustment).

```json
{
  "observedQuantityLitres": 1200.5,
  "countedAt": "2027-03-02T06:30:00.000Z",
  "measurementMethod": "DIP_ROD",
  "evidenceDocumentIds": ["c2ee…"],
  "note": "commissioning count, joint with supplier",
  "idempotencyKey": "opening-tnk01"
}
```

`200` → `{ "count": { "id": "cnt-1…", "status": "RECORDED",
"pinnedLedgerVersion": 0, "varianceLitres": "0.000" },
"ledgerEntry": { "entryType": "OPENING_BALANCE",
"quantityInLitres": "1200.500", "balanceAfterLitres": "1200.500",
"postingSeq": 1 }, "replayed": false }`

Zero opening (`observedQuantityLitres: 0`) is a valid explicit
initialization — distinct from missing.

## 1.2 Receive supplier diesel

### Step 1 — `POST /machinery/fuel/storages/{storageId}/receipts`

Op `MACHINERY_FUEL_STOCK_RECEIVE`. Creates a `DRAFT` — nothing moves yet.

```json
{
  "deliveredAt": "2027-03-02T07:15:00.000Z",
  "actualQuantityLitres": 480.25,
  "supplierName": "Bharat Petroleum",
  "challanNumber": "CH-1042",
  "statedQuantityLitres": 500,
  "unitPriceInr": 89.5,
  "totalPriceInr": 42982.38,
  "vehicleRegistration": "MH12AB1234",
  "receivedFromText": "tanker driver Ramesh, BPCL depot Pune",
  "receiptSlipDocumentIds": ["c2ee…"],
  "photoDocumentIds": ["d3ee…"],
  "idempotencyKey": "receipt-ch1042-v1"
}
```

`200` → `{ "receipt": { "id": "rcp-1…", "status": "DRAFT",
"actualQuantityLitres": "480.250", "discrepancyLitres": "19.750",
"version": 0 }, "replayed": false }`

`discrepancyLitres` is server-derived (`stated − actual`). Only
`actualQuantityLitres` will ever move stock — never the supplier's stated
number or invoice total. `unit × actual` must agree with `totalPriceInr`
within ±1.00 INR (`422 MACHINE_FUEL_PRICE_MISMATCH`).

### Step 2 — `POST /machinery/fuel/receipts/{receiptId}/post`

```json
{ "expectedVersion": 0, "idempotencyKey": "post-ch1042" }
```

`200` → receipt becomes `POSTED`; one `RECEIPT` ledger entry is appended
(`balanceAfterLitres` recomputed on the storage lock), audit + outbox
notification `MACHINE_FUEL_RECEIPT_POSTED`, low-stock re-evaluation — all
in one transaction. Double-post → `409 MACHINE_FUEL_RECEIPT_ALREADY_POSTED`.

Editing a draft: `PATCH /receipts/{id}` (full replacement + `expectedVersion`).
Abandoning a draft: `POST /receipts/{id}/discard`.

## 1.3 The fuel-request desk — review and decide

### Step 1 — `GET /machinery/fuel/requests?inbox=true`

Op `MACHINERY_FUEL_REQUEST_REVIEW`. Returns `SUBMITTED` requests awaiting a
decision: `{ "items": [ { "id": "fr-1…", "requestCode": "FR-00007",
"status": "SUBMITTED", "machine": { "code": "EXC-042" },
"requestedQuantityLitres": "120.000", "purposeText": "…", … } ],
"nextCursor": null }`

### Step 2 — `POST /machinery/fuel/requests/{requestId}/decide`

Ops (per decision, **not** leadership-inheritable — machinery membership or
explicit grant required, decider ≠ requester absolutely):

```json
{
  "decision": "PARTIALLY_APPROVE",
  "approvedQuantityLitres": "80.000",
  "decisionNote": "tank low until tomorrow's delivery",
  "expectedVersion": 3,
  "idempotencyKey": "decide-fr7"
}
```

`200` → `{ "request": { "status": "PARTIALLY_APPROVED",
"approvedQuantityLitres": "80.000", "issuedQuantityLitres": "0.000",
"version": 4 } }` — emits `MACHINE_FUEL_REQUEST_DECIDED` to the requester.

| decision | op key | rule |
|---|---|---|
| `APPROVE` | `MACHINERY_FUEL_REQUEST_APPROVE` | full `requestedQuantityLitres` approved |
| `PARTIALLY_APPROVE` | `MACHINERY_FUEL_REQUEST_PARTIALLY_APPROVE` | requires `approvedQuantityLitres < requested` |
| `REJECT` | `MACHINERY_FUEL_REQUEST_REJECT` | terminal `REJECTED` |

## 1.4 Dispense fuel — the issue posting

### `POST /machinery/fuel/issues`

Op `MACHINERY_FUEL_ISSUE_RECORD` **at the dispensing storage**. Issue +
machine fill + ledger debit + request totals + audit + outbox — one
serializable transaction, all-or-nothing.

Request-linked minimum:

```json
{
  "storageId": "st-1…",
  "requestId": "fr-1…",
  "machineId": "mch-exc-42",
  "quantityLitres": "60.000",
  "dispensedAt": "2027-03-02T08:30:00.000Z",
  "recipientEmployeeId": "emp-ravi"
}
```

Full-shape extras (all optional unless noted):

```json
{
  "recipientNameText": "Contract operator Bheem",
  "operatorEmployeeId": "emp-op-1",
  "hourMeterReading": 412.5,
  "hourMeterPhotoDocumentId": "hm-1…",
  "preFillLevel":  { "method": "MEASURED_LITRES", "quantityLitres": "40.000" },
  "postFillLevel": { "method": "MEASURED_LITRES", "quantityLitres": "100.000" },
  "fullTankIndicator": true,
  "fullTankEvidenceDocumentId": "ft-1…",
  "totalizerOpeningLitres": "1520.000",
  "totalizerClosingLitres": "1580.000",
  "slipVoucherNumber": "SLIP-3391",
  "photoDocumentIds": ["ph-1…"],
  "workLocationText": "north trench",
  "idempotencyKey": "issue-exc42-0302"
}
```

`200` → `{ "issue": { "id": "iss-1…", "issueCode": "FI-00012",
"ledgerEntryId": "le-9…", "acknowledgement": "PENDING",
"serverRecordedAt": "…" }, "fill": { "id": "fill-1…",
"quantityLitres": "60.000", "sourceType": "SITE_STORAGE" },
"replayed": false }`

Key rules:

- `quantityLitres ≤ approved − issued` else
  `409 MACHINE_FUEL_REQUEST_BALANCE_EXCEEDED`; an issue covering the full
  remainder flips the request to `FULFILLED`.
- **Direct issue** (no `requestId`) needs company policy
  `directIssueEnabled = true` (default OFF → `403
  MACHINE_FUEL_DIRECT_ISSUE_DISABLED`) plus `directIssueReason` ≥ 10 chars.
- Totalizer `closing − opening` must equal the quantity within
  `totalizerToleranceLitres` (**unset = exact match**), else
  `MACHINE_FUEL_TOTALIZER_MISMATCH`.
- `slipVoucherNumber` is unique per (company, machine) — a repeat is
  `409 MACHINE_FUEL_DUPLICATE_DISPENSE`, race-proof by partial unique index.
- Measured `postFillLevel` above machine `tankCapacityLitres` →
  `MACHINE_FUEL_TANK_CAPACITY_EXCEEDED`. Meter regression →
  `MACHINE_FUEL_METER_INVALID`.
- Offline capture: add `"offlineCaptured": true` when recording fuel already
  physically dispensed offline. Insufficient stock then returns
  `409 MACHINE_FUEL_OFFLINE_SYNC_STOCK_SHORT` (guidance + reconciliation
  path) instead of `MACHINE_FUEL_INSUFFICIENT_STOCK`. Nothing posts either way.

Printable voucher: `GET /machinery/fuel/issues/{issueId}/voucher` (op
`MACHINERY_FUEL_VOUCHER_PRINT`).

## 1.5 Witnessed acknowledgement

The recipient self-acks with auth only (caller = fill's
`recipientEmployeeId`/`operatorEmployeeId`). For account-less recipients a
machinery employee performs the **witnessed** path (op
`MACHINERY_FUEL_RECEIPT_CONFIRM`):

### `POST /machinery/fuel/issues/{issueId}/acknowledge`

```json
{
  "outcome": "CONFIRMED",
  "acknowledgedQuantityLitres": "60.000",
  "note": "contract operator — witnessed dispense",
  "expectedVersion": 1,
  "idempotencyKey": "ack-iss-12"
}
```

Outcomes: `CONFIRMED` (attests receipt — never debits stock again), `DISPUTED`
(opens an OPEN `MachineFuelDispute` atomically), `WAIVED` (witnessed-only;
requires `RECEIPT_CONFIRM` + company `ackWaiverEnabled` policy + substantive
`note`; never a self-outcome). Re-ack → `409 MACHINE_FUEL_ISSUE_ACK_STATE`.

A pending acknowledgement is **not** proof the fuel was never dispensed —
the ledger debit stands until a reversal/return says otherwise.

## 1.6 Physical returns

### `POST /machinery/fuel/returns`

Op `MACHINERY_FUEL_RETURN_RECORD` at the storage.

```json
{
  "storageId": "st-1…",
  "kind": "MACHINE_RETURN",
  "machineId": "mch-exc-42",
  "issueId": "iss-1…",
  "quantityLitres": "12.500",
  "measuredAt": "2027-03-02T19:00:00.000Z",
  "measurementMethod": "MEASURED_LITRES",
  "reasonText": "shift ended — pumped back to tank",
  "evidenceDocumentIds": ["ev-1…"],
  "idempotencyKey": "ret-exc42-01"
}
```

`200` → `{ "returnRow": { "id": "ret-1…", "kind": "MACHINE_RETURN",
"status": "POSTED" }, "replayed": false }` — posts `RETURN_FROM_MACHINE`
**inflow** (+12.5). `SUPPLIER_RETURN` is the outflow kind (tank → supplier).
Physical return ≠ recording-error reversal — they are deliberately separate
flows (returns move stock; reversals correct wrong entries).

## 1.7 Transfers between storages

```text
create (DRAFT) ─▶ dispatch (source −qty NOW) ─▶ receive (dest +actual qty)
                                              ─▶ return-to-source / close
```

### `POST /machinery/fuel/transfers` — op `MACHINERY_FUEL_TRANSFER_RECORD` at source

```json
{
  "sourceStorageId": "st-1…",
  "destinationStorageId": "st-2…",
  "quantityLitres": "400.000",
  "reasonText": "site B replenishment — their tank at 120 L",
  "idempotencyKey": "tr-001"
}
```

### `POST /machinery/fuel/transfers/{id}/dispatch`

`{ "expectedVersion": 0 }` → posts `TRANSFER_OUT` at source; stock decreases
now. Insufficient → `409 MACHINE_FUEL_INSUFFICIENT_STOCK`.

### `POST /machinery/fuel/transfers/{id}/receive` — op `STOCK_RECEIVE` at destination

```json
{
  "receivedQuantityLitres": "370.000",
  "receivedAt": "2027-03-02T15:40:00.000Z",
  "note": "short by 30 on arrival dip",
  "dispute": true
}
```

Posts `TRANSFER_IN` at destination by actual quantity → `DISPUTED`. Close
when every litre is explained: `POST …/close` with
`{ "lossAcceptedLitres": "30.000", "lossReasonText": "…", "expectedVersion": 2 }`
— closure is impossible while unexplained outstanding remains
(`409 MACHINE_FUEL_TRANSFER_OUTSTANDING`).

## 1.8 Count → adjustment → decision

### Step 1 — `POST /machinery/fuel/storages/{storageId}/counts`

Op `MACHINERY_FUEL_STOCK_ADJUST`. A count is an observation pinned to the
current ledger version — it never moves stock.

```json
{
  "countedAt": "2027-03-02T18:00:00.000Z",
  "observedQuantityLitres": 975,
  "measurementMethod": "DIP_ROD",
  "note": "evening count",
  "idempotencyKey": "count-0302-eve"
}
```

`200` → `{ "count": { "id": "cnt-2…", "pinnedLedgerVersion": 5,
"expectedQuantityLitres": "1000.000", "varianceLitres": "-25.000",
"status": "RECORDED" } }` — nonzero variance notifies responsible staff
(observation notice only).

### Step 2 — `POST /machinery/fuel/storages/{storageId}/adjustments`

```json
{
  "kind": "LOSS",
  "quantityLitres": "25.000",
  "reasonText": "evaporation and handling loss — weekly reconciliation",
  "countId": "cnt-2…",
  "idempotencyKey": "adj-loss-25-w9"
}
```

`200` → `{ "adjustment": { "id": "adj-1…", "status": "PENDING_APPROVAL",
"version": 0 } }`. The proposal itself moves nothing — approval is the only
movement path.

### Step 3 — `POST /machinery/fuel/adjustments/{adjustmentId}/decide`

Op `MACHINERY_FUEL_VARIANCE_REVIEW`; **proposer cannot decide**
(`403 MACHINE_FUEL_SELF_DECISION_DENIED`, absolute). Another machinery
member (or PI/PD via inheritance):

```json
{ "outcome": "APPROVED", "expectedVersion": 0, "idempotencyKey": "dec-adj-1" }
```

For a count-linked adjustment the **count reconciliation rule** blocks
posting unless the quantity matches the recomputed variance exactly
(`409 MACHINE_FUEL_COUNT_RECONCILIATION_MISMATCH`). Approval appends exactly
one `ADJUSTMENT_LOSS` entry; insufficient stock →
`409 MACHINE_FUEL_INSUFFICIENT_STOCK`, proposal stays `PENDING_APPROVAL`.

## 1.9 Reversals — correcting wrong entries

A reversal appends a compensating mirror entry; the original ledger row is
never edited.

### `POST /machinery/fuel/storages/{storageId}/reversals`

Op `MACHINERY_FUEL_TRANSACTION_REVERSAL_REQUEST` (inheritable).

```json
{
  "targetLedgerEntryId": "le-9…",
  "reasonText": "issue recorded against wrong machine — should be EXC-043",
  "idempotencyKey": "rev-iss-12"
}
```

### `POST /machinery/fuel/reversals/{reversalId}/decide`

Op `MACHINERY_FUEL_TRANSACTION_REVERSAL_APPROVE` — **not
leadership-inheritable** → machinery members (or explicit grantees) only.
Proposer ≠ approver. Approval appends the mirror `REVERSAL` entry; a
reversal that would drive stock negative → `409
MACHINE_FUEL_INSUFFICIENT_STOCK` (never fabricates diesel). Approving a
reversal also enqueues durable recompute for affected consumption cycles.

## 1.10 Level observations and external fills

### `POST /machinery/fuel/machines/{machineId}/level-observations`

Op `MACHINERY_FUEL_LEVEL_RECORD` at the machine's department. Independent
tank-level truth — feeds consumption endpoints and hour-meter evidence.

```json
{
  "method": "MEASURED_LITRES",
  "quantityLitres": "120.000",
  "observedAt": "2027-03-03T06:00:00.000Z",
  "hourMeterReading": 420.5,
  "photoDocumentId": "dip-1…",
  "notes": "morning dip before shift",
  "idempotencyKey": "obs-exc42-0303"
}
```

`method ∈ MEASURED_LITRES | GAUGE_LITRES | VISUAL_PERCENT | UNKNOWN`.
`VISUAL_PERCENT` takes `percentVisual` (0–100) — a visual estimate is never
coerced to litres. `200` → `{ "observation": { "id": "obs-1…",
"serverRecordedAt": "…" }, "replayed": false }`.

### `POST /machinery/fuel/machines/{machineId}/external-fills`

Op `MACHINERY_FUEL_ISSUE_RECORD`. Vendor refuelling — **never debits site
stock, never creates a ledger entry**.

```json
{
  "sourceType": "EXTERNAL_VENDOR",
  "quantityLitres": "80.000",
  "dispensedAt": "2027-03-03T14:00:00.000Z",
  "externalVendorText": "Highway Fuel Services",
  "externalReferenceText": "INV-9912",
  "hourMeterReading": 428.0,
  "postFillLevel": { "method": "MEASURED_LITRES", "quantityLitres": "180.000" },
  "fullTankIndicator": true,
  "fullTankEvidenceDocumentId": "ft-2…",
  "idempotencyKey": "ext-exc42-0303"
}
```

`200` → `{ "fill": { "id": "fill-2…", "storageId": null, "issueId": null,
"sourceType": "EXTERNAL_VENDOR" }, "replayed": false }`.

## 1.11 Consumption cycles

### `POST /machinery/fuel/machines/{machineId}/consumption-cycles`

Op `MACHINERY_FUEL_CONSUMPTION_RECORD`. Writes a new immutable revision —
recomputing the same endpoints creates the next revision in the chain.

```json
{
  "method": "MEASURED_BALANCE",
  "openingObservationId": "obs-1…",
  "closingObservationId": "obs-9…",
  "idempotencyKey": "cycle-exc42-w9"
}
```

`200` → `{ "cycle": { "id": "cyc-1…", "chainKey": "…", "revision": 1,
"method": "MEASURED_BALANCE", "consumptionLitres": "42.000",
"engineHours": "4.000", "engineHoursSource": "HOUR_METER",
"litresPerHour": "10.500", "unavailableReason": null,
"inputsHash": "sha256:…", "reviewStatus": "UNREVIEWED" },
"replayed": false }`

| method | endpoints required | notes |
|---|---|---|
| `MEASURED_BALANCE` | `openingObservationId` + `closingObservationId` | opening + additions − closing − measured non-engine removals |
| `FULL_TO_FULL` | `openingFillId` + `closingFillId` | both must be evidenced full-tank fills |
| `ESTIMATED_OBSERVATION` | same as MEASURED_BALANCE + `uncertaintyLabel` ≥3 chars | labelled estimate, kept strictly separate |

Unknowns stay `null` with explicit `unavailableReason` — never fabricated.
Negative consumption reports `IMPOSSIBLE_MEASUREMENT`. Issued ≠ consumed.

### `GET /machinery/fuel/machines/{machineId}/consumption-summary?from=&to=&method=`

Op-read `MACHINERY_FUEL_CONSUMPTION_REPORT_VIEW`. Aggregate = Σconsumption ÷
Σqualifying hours over **compatible, current, non-overlapping** cycles —
never a mean of rates, never mixed methods (`method` filter scopes; mixed
sets return `byMethod` + `mixedMethodNote` instead). `recompute` reports
freshness honestly: `{ pendingJobs, deadJobs, lastDeadError,
freshnessNote }`.

## 1.12 Offline reconciliation cases

When an `offlineCaptured` issue fails `MACHINE_FUEL_OFFLINE_SYNC_STOCK_SHORT`,
open the durable case for the physically dispensed fuel:

### `POST /machinery/fuel/reconciliation-cases`

```json
{
  "storageId": "st-1…",
  "machineId": "mch-exc-42",
  "quantityLitres": "100.000",
  "declaredDispensedAt": "2027-03-02T05:30:00.000Z",
  "declaredPayload": {
    "storageId": "st-1…", "machineId": "mch-exc-42",
    "quantityLitres": "100.000",
    "dispensedAt": "2027-03-02T05:30:00.000Z",
    "recipientEmployeeId": "emp-ravi",
    "directIssueReason": "offline dispensing during outage"
  },
  "reasonText": "physically dispensed during the network outage; vendor slip 9912 in hand",
  "idempotencyKey": "recon-0001"
}
```

`declaredPayload.machineId/storageId/quantityLitres` must match the case —
else 422. `200` → `{ "case": { "status": "OPEN", "retryCount": 0 } }`.

### `POST /machinery/fuel/reconciliation-cases/{caseId}/retry`

Re-executes the exact declared payload through the genuine posting path —
**stock is never invented**. Success after honest replenishment →
`{ "outcome": "POSTED", "issueId": "…", "case": { "status": "RESOLVED",
"resolution": "POSTED_ISSUE" } }`. Still short → `{ "outcome": "FAILED",
"errorCode": "MACHINE_FUEL_INSUFFICIENT_STOCK" }`, case stays `OPEN`,
`retryCount` +1. A retry claims the case under a lease (`RETRYING`) — a
concurrent resolve gets `409`; a crashed attempt reclaims honestly and
replays the original issue under the per-case key `recon-{caseId}` rather
than double-debiting.

## 1.13 Ledger, position, alerts — the machinery read surface

| call | what |
|---|---|
| `GET /storages/{id}/ledger?entryType=&cursor=` | newest-first immutable entries (`postingSeq` desc) |
| `GET /storages/{id}/position?asOfSeq=&asOfPostedAt=&asOfObservedAt=` | three honest flavours: `current`, `asPosted` (posting order), `asObserved` (physical time — backdating visible) |
| `GET /storages/{id}/summary?from=&to=` | period aggregation, per-type totals |
| `GET /storages/{id}/issues` / `GET /machines/{id}/fills` | dispensing / fill history |
| `GET /alerts?storageId=&status=` | low-stock episodes (at most one OPEN per storage) |
| `POST /alerts/{episodeId}/acknowledge` | records acknowledgement — factual, not a resolution |

Low-stock lifecycle: opens when a posted movement takes balance ≤
threshold; resolves only at balance ≥ recovery boundary (hysteresis);
reminders are per-storage bounded (`reminderCadenceMinutes`,
`reminderMaxCount`); disabling alerts freezes evaluation but never falsifies
an open episode.

---
---

# PART 2 — PI / PD FLOW (scoped oversight)

PI/PD hold `MACHINERY_FUEL_READ + MANAGE` API keys at their project scope
and **leadership-inherit** every inheritable fuel op at site machinery
departments. What that means concretely:

| PI/PD CAN | PI/PD CANNOT (op is `leadershipInheritable: false`) |
|---|---|
| create storages, opening balances, receipts, counts, transfers | **decide fuel requests** (`REQUEST_APPROVE` / `PARTIALLY_APPROVE` / `REJECT` — machinery member or explicit grantee only) |
| propose adjustments and reversals | **approve reversals** (`TRANSACTION_REVERSAL_APPROVE`) |
| decide counts, adjustments, disputes, consumption reviews, reconciliation resolutions (`VARIANCE_REVIEW`, `CONSUMPTION_REVIEW` — inheritable) | **configure company fuel settings** (`RULES_CONFIGURE`) |
| submit/cancel their own fuel requests, post issues, record returns, observations, external fills, compute cycles, open + retry cases | decide **any** row they themselves proposed/computed/created — absolute self-decision denial |
| read everything in scope: ledger, positions, summaries, histories, alerts, vouchers | act at sibling sites — 403 |

## 2.1 Oversight reads — the daily checks

### Morning stock position

```http
GET /machinery/fuel/storages?siteId=site-a-uuid&active=true
→ { "items": [ { "id": "st-1…", "code": "TNK-01",
    "postedBalanceLitres": "655.750", "lowStockThresholdLitres": "500.000",
    "initializedAt": "…" } ], "nextCursor": null }
```

```http
GET /machinery/fuel/storages/st-1…/summary?from=2027-03-01&to=2027-03-07
→ { "openingBalanceLitres": "1200.500", "closingBalanceLitres": "655.750",
    "byType": [ { "entryType": "ISSUE_MACHINE", "count": 4,
                  "totalOutLitres": "210.000" }, … ] }
```

Backdating check — compare the two position flavours:

```http
GET /machinery/fuel/storages/st-1…/position?asOfPostedAt=2027-03-02T00:00:00Z
GET /machinery/fuel/storages/st-1…/position?asOfObservedAt=2027-03-02T00:00:00Z
```

If a late-posted backdated entry exists, `asPosted` and `asObserved`
diverge — that divergence is the visibility surface.

### Inbox-style checks

```http
GET /machinery/fuel/alerts?status=OPEN                      # low-stock episodes
GET /machinery/fuel/disputes?status=OPEN                    # ack disputes
GET /machinery/fuel/reconciliation-cases?status=OPEN        # offline cases
GET /machinery/fuel/storages/st-1…/counts                   # recent counts
```

## 2.2 PI raises a fuel request for a project machine

PI/PD inherit `MACHINERY_FUEL_REQUEST_CREATE` — a PI can request fuel for a
machine under their project, but **cannot decide it** (the decision ops are
not inheritable and self-decision is denied absolutely).

### `POST /machinery/fuel/requests`

```json
{
  "storageId": "st-1…",
  "machineId": "mch-exc-42",
  "requestedQuantityLitres": "120.000",
  "purposeText": "excavator — north trench night shift",
  "neededByAt": "2027-03-03T18:00:00.000Z",
  "idempotencyKey": "anita-req-0302"
}
```

`200` → `{ "request": { "id": "fr-8…", "requestCode": "FR-00008",
"status": "SUBMITTED", "version": 0 } }` (`draft: true` saves a DRAFT
instead; submit later via `POST …/submit`). The machine must be
diesel-compatible (`energyType ∈ {DIESEL, HYBRID}`) and site-resident or
allocated to the storage's site.

Track it: `GET /machinery/fuel/requests?mine=true`; cancel while unissued:
`POST …/cancel`; abandon the unissued remainder:
`POST …/close-remainder`.

> The machinery reviewer decides — a PI sees their request decided by
> someone with `REQUEST_APPROVE` at the machinery dept, never themselves.

## 2.3 PI posts a dispense directly (policy permitting)

`MACHINERY_FUEL_ISSUE_RECORD` is inheritable — when the company enables
direct issues, a PI can record dispensing without a request:

```json
{
  "storageId": "st-1…",
  "machineId": "mch-exc-42",
  "quantityLitres": "40.000",
  "dispensedAt": "2027-03-03T07:00:00.000Z",
  "recipientEmployeeId": "emp-ravi",
  "directIssueReason": "emergency generator top-up before inspection",
  "idempotencyKey": "anita-issue-0303"
}
```

Same validation surface as §1.4. With `directIssueEnabled` off (default)
this is `403 MACHINE_FUEL_DIRECT_ISSUE_DISABLED` — the request path is then
the only route.

## 2.4 PI reviews a count and decides someone else's adjustment

`MACHINERY_FUEL_VARIANCE_REVIEW` is inheritable — PI/PD are the natural
second-eyes layer for machinery proposals (they can decide only proposals
**they did not make**).

### `POST /machinery/fuel/counts/{countId}/review`

```json
{ "outcome": "ACCEPTED", "note": "dip verified on-site", "idempotencyKey": "rev-cnt-2" }
```

`ACCEPTED` keeps the count as evidence (no stock implication); `REJECTED`
excludes it from adjustment linkage. The counter can never self-review.

### `POST /machinery/fuel/adjustments/{adjustmentId}/decide`

```json
{ "outcome": "APPROVED", "note": "matches evening count variance", "expectedVersion": 0 }
```

Identical decision semantics as §1.8 step 3 — count-linked reconciliation
is enforced, insufficient stock blocks cleanly. `REJECTED` preserves the
full history and posts nothing.

## 2.5 PI resolves an acknowledgement dispute

When a recipient `DISPUTED`s an issue (gauge shows short), the machinery
inbox gets `MACHINE_FUEL_ISSUE_DISPUTED`. PI/PD inherit `VARIANCE_REVIEW`
and resolve by **linking the compensating record** — posted quantities stay
immutable.

### `POST /machinery/fuel/disputes/{disputeId}/resolve`

```json
{
  "resolution": "RETURN_LINKED",
  "linkedReturnId": "ret-1…",
  "resolutionNote": "measured 5.5 L pumped back — verified",
  "expectedVersion": 1
}
```

| resolution | required link | meaning |
|---|---|---|
| `RETURN_LINKED` | POSTED return, same storage + machine | physical return actually happened |
| `ADJUSTMENT_LINKED` | APPROVED adjustment at the storage | variance corrected through F1 |
| `REVERSAL_LINKED` | APPROVED reversal of this issue's ledger entry | entry was erroneous — fill never occurred |
| `NO_STOCK_MOVEMENT` | `resolutionNote` ≥ 10 chars | discrepancy accepted, no movement |

## 2.6 PI reviews consumption evidence

### `POST /machinery/fuel/consumption-cycles/{cycleId}/review`

`MACHINERY_FUEL_CONSUMPTION_REVIEW` is inheritable — but the computing
principal cannot self-review, and superseded revisions refuse review (409).

```json
{
  "outcome": "VARIANCE_FLAGGED",
  "reviewNote": "stall pattern consistent with meter fault — inspect",
  "idempotencyKey": "anita-rev-cyc1"
}
```

`VARIANCE_FLAGGED` **requests review — it never accuses**. Cycles with ≥3
stalled meter segments are auto-flagged at computation time.

### Project-level consumption view

```http
GET /machinery/fuel/machines/mch-exc-42/consumption-summary?from=2027-02-01&to=2027-03-01
```

```json
{
  "machineId": "mch-exc-42",
  "cycleCount": 4,
  "methodsUsed": ["MEASURED_BALANCE"],
  "totalConsumptionLitres": "168.000",
  "totalEngineHours": "17.000",
  "aggregateLitresPerHour": "9.882",
  "skippedOverlappingCycleIds": [],
  "recompute": { "pendingJobs": 0, "deadJobs": 0, "lastDeadError": null, "freshnessNote": null },
  "cycles": [ … ]
}
```

`recompute.pendingJobs > 0` = evidence recorded but not yet folded into the
cycles shown; `deadJobs > 0` = a recalculation permanently failed and needs
operator attention. Staleness is visible, never implied.

## 2.7 PI resolves an offline reconciliation case

The case creator cannot resolve it. A PI with `VARIANCE_REVIEW`:

### `POST /machinery/fuel/reconciliation-cases/{caseId}/resolve`

```json
{
  "resolution": "ADJUSTMENT_RECONCILED",
  "linkedAdjustmentId": "adj-7…",
  "resolutionNote": "weekly loss adjustment covers exactly this dispensing",
  "expectedVersion": 0
}
```

`ADJUSTMENT_RECONCILED` requires an **APPROVED** adjustment **at the same
storage**, `kind = LOSS`, `quantityLitres` equal to the case quantity
**exactly** — an arbitrary stock correction is not proof a machine got
fuel. Non-reuse enforced by a unique index (one physical event per
correction). The adjustment books the stock-side truth only — no machine
fill is fabricated, so consumption evidence stays honest.

`NO_LONGER_REQUIRED` (min-20-char note) keeps the entire declared payload +
retry history — it records "no posting required"; it does not delete the
physical dispensing fact.

## 2.8 What PI/PD should escalate instead of doing

| task | who can | why not PI/PD |
|---|---|---|
| approve / partially-approve / reject a fuel request | machinery member or explicit grantee holding the decision op | ops are `leadershipInheritable: false` |
| approve a reversal | same | `TRANSACTION_REVERSAL_APPROVE` not inheritable |
| change `directIssueEnabled`, `totalizerToleranceLitres`, `ackWaiverEnabled`, email settings | holder of `RULES_CONFIGURE` | not inheritable |
| approve their own proposal/count/cycle/case | nobody — absolute | self-decision denied before any policy lookup |

## 2.9 Notifications PI/PD receive

Leadership-inherited recipients are included in outbox fan-out for:
`MACHINE_FUEL_RECEIPT_POSTED`, `MACHINE_FUEL_COUNT_VARIANCE`,
`MACHINE_FUEL_ADJUSTMENT_PROPOSED`, `MACHINE_FUEL_TRANSFER_DISPATCHED`,
`MACHINE_FUEL_LOW_STOCK_OPENED`, `MACHINE_FUEL_ISSUE_DISPUTED`,
`MACHINE_FUEL_CONSUMPTION_VARIANCE_FLAGGED`,
`MACHINE_FUEL_RECONCILIATION_OPENED`. All ride the transactional outbox →
in-app + websocket; `GET /api/v1/notifications` refetches detail.

---

## Appendix — common error codes

| code | HTTP | meaning |
|---|---|---|
| `MACHINE_FUEL_VERSION_CONFLICT` | 409 | stale `expectedVersion` — reload and retry |
| `MACHINE_FUEL_IDEMPOTENCY_CONFLICT` | 409 | same key, changed payload |
| `MACHINE_FUEL_TRANSIENT_TX_CONFLICT` | 409 | serialization contention exhausted retries — safe to retry |
| `MACHINE_FUEL_INSUFFICIENT_STOCK` | 409 | movement would drive stock negative |
| `MACHINE_FUEL_OFFLINE_SYNC_STOCK_SHORT` | 409 | offline-captured issue failed on stock — open a reconciliation case |
| `MACHINE_FUEL_SELF_DECISION_DENIED` | 403 | proposer/counter/computer tried own decision — absolute |
| `MACHINE_FUEL_REQUEST_BALANCE_EXCEEDED` | 409 | issue exceeds approved − issued |
| `MACHINE_FUEL_DUPLICATE_DISPENSE` | 409 | slipVoucherNumber reuse |
| `MACHINE_FUEL_TOTALIZER_MISMATCH` / `MACHINE_FUEL_METER_INVALID` | 422 | totalizer gap ≠ qty / meter regression |
| `MACHINE_FUEL_COUNT_RECONCILIATION_MISMATCH` | 409 | adjustment qty ≠ recomputed count variance |
| `MACHINE_FUEL_SCOPE_DENIED` / `OPERATION_NOT_ASSIGNED` | 403 | site scope or department operation missing |
| `MACHINE_FUEL_DOCUMENT_INVALID` | 422 | evidence document out of scope/unavailable (message names ids) |
