# Diesel/Fuel F2 — Machine Requests, Dispensing, Acknowledgement & Returns API Guide

**Milestone F2** builds on the F1 storage/ledger foundation and delivers the
machine-facing fuel flow: diesel requests with reviewer decisions, dispensing
(issue + machine fill record in one transaction), recipient acknowledgement
and disputes, and physical returns (machine → storage, storage → supplier).

**Explicitly absent in F2 (later slices):** consumption calculations and
work-hour integration (F3), dashboards/analytics and frontend screens (F4),
wallet/finance integration. Filling a machine never starts work, releases a
safety hold, or changes machine readiness/custody.

All requests: `Authorization: Bearer <token>` + `x-company-id: <uuid>`.
All F1 conventions carry over unchanged: exact `DECIMAL(14,3)` litres
(over-precision rejected, never rounded), immutable ledger, durable
idempotency with payload fingerprints, `expectedVersion` optimistic
concurrency, unknown fields rejected at validation, cursor-paginated lists.

---

## 1. Permission model

### 1.1 Two independent gates (unchanged from F1)

| Layer | Keys | Notes |
|---|---|---|
| Route gate (API permission) | `MACHINERY_FUEL_READ` / `MACHINERY_FUEL_MANAGE` | must cover the storage's site scope chain |
| Operation gate (department operation) | per-endpoint matrix below | effective at the storage's responsible machinery department |

One deliberate exception: `POST /issues/:id/acknowledge` is gated by
authentication + tenant guard only — the named recipient/operator
self-acknowledges their own fill; anyone else needs
`MACHINERY_FUEL_RECEIPT_CONFIRM` + `MACHINERY_FUEL_MANAGE` (witnessed path).

### 1.2 F2 operation keys (all pre-existing in the catalogue — no new seeding)

| Operation | Class | leadershipInheritable | Purpose |
|---|---|---|---|
| `MACHINERY_FUEL_REQUEST_CREATE` | recording | yes | create request drafts |
| `MACHINERY_FUEL_REQUEST_UPDATE` | recording | yes | edit a draft |
| `MACHINERY_FUEL_REQUEST_SUBMIT` | recording | yes | submit a draft for review |
| `MACHINERY_FUEL_REQUEST_CANCEL` | recording | yes | cancel a request, close a partial-issue remainder |
| `MACHINERY_FUEL_REQUEST_VIEW` | read | yes | own requests, request detail |
| `MACHINERY_FUEL_REQUEST_REVIEW` | read | yes | reviewer inbox (`?inbox=true`) |
| `MACHINERY_FUEL_REQUEST_APPROVE` | decision | **no** | decide APPROVE |
| `MACHINERY_FUEL_REQUEST_PARTIALLY_APPROVE` | decision | **no** | decide PARTIALLY_APPROVE |
| `MACHINERY_FUEL_REQUEST_REJECT` | decision | **no** | decide REJECT |
| `MACHINERY_FUEL_ISSUE_RECORD` | recording | yes | post a dispense (issue + fill) |
| `MACHINERY_FUEL_RECEIPT_CONFIRM` | recording | yes | witnessed acknowledgement of someone else's fill |
| `MACHINERY_FUEL_RETURN_RECORD` | recording | yes | record a machine/supplier return |
| `MACHINERY_FUEL_VOUCHER_PRINT` | read | yes | printable voucher data |
| `MACHINERY_FUEL_VARIANCE_REVIEW` | decision | yes (pre-existing) | dispute review + resolution |
| `MACHINERY_FUEL_LEDGER_VIEW` | read | yes (pre-existing) | issue/fill/return histories |

Decision operations are `leadershipInheritable = FALSE`: PI/PD inherit the
recording flow but can never decide requests unless they hold the operation
through machinery membership or an explicit grant. Self-decision is
additionally denied absolutely (`MACHINE_FUEL_REQUEST_SELF_DECISION_DENIED`)
— no self-approval catalogue extension exists or was added.

### 1.3 Lifecycle-enforced authority

Authority (active employment + API scope + effective operation) is
re-evaluated inside every transaction at decision/post time — including on
idempotent replay, because the replay check runs after the authority
assertion. A revoked principal replaying an old idempotency key gets 403,
not a phantom replay.

---

## 2. Request lifecycle

```
DRAFT ──submit──▶ SUBMITTED ──decide APPROVE─────────────▶ APPROVED ──┐
  │                │           decide PARTIALLY_APPROVE ─▶ PARTIALLY_APPROVED ─┐
  │                │           decide REJECT ─────────────▶ REJECTED           │
  └──cancel──▶ CANCELLED ◀────cancel───────────────────────────────────────────┤
                                                                               ▼
        issue posts against remaining approved balance ──▶ PARTIALLY_ISSUED ──┐
        issue covering the whole remaining balance ──────▶ FULFILLED         │
        close-remainder (approved − issued abandoned) ───▶ CLOSED ◀──────────┘
```

Rules enforced server-side:

- `machineId` is **mandatory** on every request (K.7 correction). The machine
  must be diesel-compatible (`energyType ∈ {DIESEL, HYBRID}` — anything else,
  including unset, is `MACHINE_FUEL_MACHINE_INCOMPATIBLE`), belong to the
  tenant, and either sit at the storage's site or hold a live allocation
  covering it (`MACHINE_FUEL_MACHINE_SITE_MISMATCH` otherwise).
- `storageId` selects the default dispensing storage; issues may also post
  from other storages at the same site (each still needs `ISSUE_RECORD` there).
- Quantities stay separate forever: `requestedQuantityLitres` (requester),
  `approvedQuantityLitres` (decider), `issuedQuantityLitres` (posted fills —
  system-maintained), remainder = approved − issued.
- `PARTIALLY_APPROVE` requires `approvedQuantityLitres < requested`; approving
  more than requested is `MACHINE_FUEL_APPROVED_EXCEEDS_REQUESTED`.
- An issue exactly covering the remaining balance flips the request straight
  to `FULFILLED` — no intermediate step.
- `close-remainder` explicitly abandons the unissued balance (reason
  optional); the request closes as `CLOSED`. Posted movements are never
  cancelled — a wrong issue is corrected by reversal (PENDING ack only) or a
  physical return, never by deleting state.
- `expectedVersion` is required on update/submit/decide/cancel/close;
  conflicts return 409 `MACHINE_FUEL_VERSION_CONFLICT`.

---

## 3. Endpoints

Base path: `/api/v1/machinery/fuel`. Error envelope:
`{ "error": { "code", "message", "requestId" } }`. List responses:
`{ items: [...], nextCursor: string|null }` — pass `cursor` + `limit` (≤200).

### 3.1 Requests

#### `POST /machinery/fuel/requests` — create (draft or submitted)
API `MANAGE` · op `MACHINERY_FUEL_REQUEST_CREATE`

```json
{
  "storageId": "uuid",                    // required — default dispensing storage
  "machineId": "uuid",                    // required — diesel-compatible machine
  "requestedQuantityLitres": "120.000",   // required, > 0, ≤3dp
  "purposeText": "excavator — north trench night shift", // required, ≤500
  "neededByAt": "2027-01-05T18:00:00+05:30",             // optional
  "allocationId": "uuid",                 // optional — must match machine@site
  "draft": true,                          // optional — true saves DRAFT, false/omitted submits
  "idempotencyKey": "req-001"             // optional, durable replay protection
}
```
→ `200 { request }` — `requestCode` is server-generated (`FR-00001`), requester
is the caller's principal — never client-supplied.

#### `GET /machinery/fuel/requests` — list / inbox / mine
API `READ` · op `MACHINERY_FUEL_REQUEST_VIEW` (`REQUEST_REVIEW` when `inbox=true`)

Query: `siteId`, `storageId`, `machineId`, `status`, `mine=true` (own
requests), `inbox=true` (SUBMITTED awaiting review), `cursor`, `limit`.
→ `{ items: [request], nextCursor }`

#### `GET /machinery/fuel/requests/:requestId`
API `READ` · op `REQUEST_VIEW` → `{ request, issues, remainingIssuableLitres }`

#### `PATCH /machinery/fuel/requests/:requestId` — edit (DRAFT only)
API `MANAGE` · op `REQUEST_UPDATE` — all fields optional, `expectedVersion`
required. Only the requester may edit their own draft.

#### `POST /machinery/fuel/requests/:requestId/submit` — DRAFT → SUBMITTED
API `MANAGE` · op `REQUEST_SUBMIT` — `{ expectedVersion, idempotencyKey? }`

#### `POST /machinery/fuel/requests/:requestId/decide` — reviewer decision
API `MANAGE` · op per decision: `REQUEST_APPROVE` / `REQUEST_PARTIALLY_APPROVE`
/ `REQUEST_REJECT` (all non-inheritable) — SUBMITTED only, decider ≠ requester.

```json
{ "decision": "PARTIALLY_APPROVE", "approvedQuantityLitres": "80.000",
  "decisionNote": "tank A only until delivery", "expectedVersion": 3 }
```
→ `{ request }` — emits `MACHINE_FUEL_REQUEST_DECIDED` to the requester.

#### `POST /machinery/fuel/requests/:requestId/cancel` — requester cancels
API `MANAGE` · op `REQUEST_CANCEL` — DRAFT/SUBMITTED/APPROVED/
PARTIALLY_APPROVED before any issue posts; emits `…_CANCELLED`.

#### `POST /machinery/fuel/requests/:requestId/close-remainder`
API `MANAGE` · op `REQUEST_CANCEL` — PARTIALLY_ISSUED only; abandons the
approved-but-unissued balance → `CLOSED`. `{ reasonText?, expectedVersion }`.

### 3.2 Dispensing — issue + fill in one transaction

#### `POST /machinery/fuel/issues` — post a dispense
API `MANAGE` · op `MACHINERY_FUEL_ISSUE_RECORD` at the dispensing storage

Minimum valid body (request-linked):
```json
{
  "storageId": "uuid", "requestId": "uuid", "machineId": "uuid",
  "quantityLitres": "60.000", "dispensedAt": "2027-01-04T06:30:00+05:30",
  "recipientEmployeeId": "uuid"
}
```

Full body adds: `allocationId`, `recipientNameText` (account-less recipient —
recorded by name, never impersonated), `operatorEmployeeId` (must hold an
ACTIVE `MachineOperatorProfile` and no open site suspension),
`hourMeterReading` + `hourMeterPhotoDocumentId`, `odometerReading` +
`odometerPhotoDocumentId`, `preFillLevel`/`postFillLevel` (below),
`fullTankIndicator` (+ mandatory `fullTankEvidenceDocumentId`),
`pumpReference`, `totalizerOpeningLitres` + `totalizerClosingLitres`,
`slipVoucherNumber`, `photoDocumentIds[]` (≤20), `dispenserPhotoDocumentIds[]`,
`workLocationText`, `geoLatitude`/`geoLongitude`, `remarks`,
`directIssueReason` (required ≥10 chars when `requestId` omitted),
`idempotencyKey`.

Fill-level observation object — the method determines which value is legal;
a visual estimate is **never** coerced to litres:
```json
{ "method": "MEASURED_LITRES", "quantityLitres": "45.000", "photoDocumentId": "uuid", "measuredAt": "…" }
{ "method": "GAUGE_LITRES",    "quantityLitres": "40.000" }
{ "method": "VISUAL_PERCENT",  "percentVisual": 70 }
{ "method": "UNKNOWN" }
```

Validations (all inside the same serializable transaction — domain rows,
ledger entry, balance, request totals, audit, outbox, low-stock evaluation
commit or roll back together):

- Storage locked + revalidated; request locked + revalidated (status must be
  `APPROVED`/`PARTIALLY_APPROVED`/`PARTIALLY_ISSUED`, machine must match,
  `quantity ≤ approved − issued` else `MACHINE_FUEL_REQUEST_BALANCE_EXCEEDED`).
- Direct issue (no `requestId`) requires company policy
  `directIssueEnabled = true` (settings, default OFF → 403
  `MACHINE_FUEL_DIRECT_ISSUE_DISABLED`) and a `directIssueReason`.
- `dispensedAt` is the client-reported physical time; `serverRecordedAt` is
  always the server's own clock.
- Meter readings rejected if the machine lacks that meter, or the reading
  regresses below the machine's last recorded fill
  (`MACHINE_FUEL_METER_INVALID`).
- Totalizer closing−opening must equal the dispensed quantity within the
  company-configured `totalizerToleranceLitres` (settings; **unset = exact
  match required** — no silently invented tolerance), else
  `MACHINE_FUEL_TOTALIZER_MISMATCH`.
- Measured/gauge `postFillLevel` above `tankCapacityLitres` →
  `MACHINE_FUEL_TANK_CAPACITY_EXCEEDED`.
- `slipVoucherNumber` unique per (company, machine) while set — a repeat is
  409 `MACHINE_FUEL_DUPLICATE_DISPENSE` (race-proof via partial unique index).
- All `*DocumentId` references validated for tenant scope-cover, same as F1.

→ `200 { issue, fill, replayed }` — `issueCode`/`voucherNumber` server
(`FI-00001`); `issue.ledgerEntryId` links the immutable `ISSUE_MACHINE`
debit; `issuedQuantityLitres` on the request is updated atomically.
Emits `MACHINE_FUEL_ISSUE_POSTED` (+ `MACHINE_FUEL_REQUEST_FULFILLED` when the
balance completes).

**Filling never mutates machine status, readiness, custody, or safety holds.**

#### `GET /machinery/fuel/issues/:issueId`
API `READ` · `LEDGER_VIEW` → `{ issue, fill, dispute }`

#### `GET /machinery/fuel/issues/:issueId/voucher` — printable voucher data
API `READ` · op `MACHINERY_FUEL_VOUCHER_PRINT` →
`{ voucherNumber, issueCode, dispensedAt, serverRecordedAt, quantityLitres,
acknowledgement, acknowledgedQuantityLitres, storage{id,code,name}, machine,
site, request{id,requestCode,approvedQuantityLitres}|null, recipient,
dispenser, hourMeterReading, odometerReading, fullTankIndicator, remarks }`

#### `POST /machinery/fuel/issues/:issueId/acknowledge` — receipt ack
Auth only (recipient self) or op `MACHINERY_FUEL_RECEIPT_CONFIRM` + `MANAGE`
(witnessed). One-way: `PENDING → CONFIRMED | DISPUTED | WAIVED`.

```json
{ "outcome": "DISPUTED", "acknowledgedQuantityLitres": "55.000",
  "note": "gauge shows ~5 L short of the slip", "evidenceDocumentIds": ["uuid"],
  "expectedVersion": 1 }
```

- `CONFIRMED` — recipient attests physical receipt; `acknowledgedQuantityLitres`
  defaults to the issued quantity. **Never debits stock again** — the ledger
  movement already happened at issue time.
- `DISPUTED` — atomically creates the `MachineFuelDispute` (OPEN) and emits
  `MACHINE_FUEL_ISSUE_DISPUTED` to machinery reviewers.
- `WAIVED` — authorized recorder attests the dispense happened but the
  account-less recipient cannot sign (witnessed path only; requires
  `RECEIPT_CONFIRM`, never a self-outcome).
- Self-ack requires the caller's ACTIVE employee record to equal the fill's
  `recipientEmployeeId` or `operatorEmployeeId`, else
  `MACHINE_FUEL_ACK_NOT_SELF`. Re-ack or wrong `expectedVersion` → 409
  `MACHINE_FUEL_ISSUE_ACK_STATE`.

#### `GET /machinery/fuel/storages/:storageId/issues` — dispensing history
API `READ` · `LEDGER_VIEW` — query `machineId`, `from`, `to`, `cursor`, `limit`.

#### `GET /machinery/fuel/machines/:machineId/fills` — machine fill history
API `READ` · `LEDGER_VIEW` — query `from`, `to`, `cursor`, `limit`. Includes
level observations and meter readings as recorded.

### 3.3 Physical returns

#### `POST /machinery/fuel/returns` — record a physical return
API `MANAGE` · op `MACHINERY_FUEL_RETURN_RECORD` at the storage

```json
{
  "storageId": "uuid", "kind": "MACHINE_RETURN",
  "machineId": "uuid", "issueId": "uuid",
  "quantityLitres": "12.500", "measuredAt": "2027-01-04T19:00:00+05:30",
  "measurementMethod": "MEASURED_LITRES",          // see FillLevelBody methods
  "reasonText": "shift ended — pumped back to tank",
  "evidenceDocumentIds": ["uuid"],
  "maintenanceEpisodeId": "uuid",
  "idempotencyKey": "ret-01"
}
```

- `MACHINE_RETURN` — fuel physically returned from a machine tank →
  `RETURN_FROM_MACHINE` **inflow** (+qty). `machineId` required;
  `issueId` optional but must reference an issue of the same storage/machine.
- `SUPPLIER_RETURN` — storage sends fuel back to the supplier →
  `RETURN_TO_SUPPLIER` **outflow** (−qty; insufficient stock → 409).
- Reversal of a posted return is permitted while `POSTED` (recorded
  erroneously, fuel never moved) via the F1 reversal flow.

→ `{ returnRow, replayed }` — emits `MACHINE_FUEL_RETURN_RECORDED`.

#### `GET /machinery/fuel/storages/:storageId/returns` — history
API `READ` · `LEDGER_VIEW` — query `kind`, `machineId`, `cursor`, `limit`.

#### `GET /machinery/fuel/returns/:returnId`
API `READ` · `LEDGER_VIEW` → `{ returnRow, ledgerEntry }`

### 3.4 Disputes

#### `GET /machinery/fuel/disputes` — list
API `READ` · `LEDGER_VIEW` — query `storageId`, `status` (`OPEN`/`RESOLVED`),
`cursor`, `limit`.

#### `GET /machinery/fuel/disputes/:disputeId`
API `READ` · `LEDGER_VIEW` → `{ dispute }` (includes `issueId`, acknowledged vs
issued quantity, note, evidence, and the linked resolution target).

#### `POST /machinery/fuel/disputes/:disputeId/resolve`
API `MANAGE` · op `MACHINERY_FUEL_VARIANCE_REVIEW` — OPEN only, `expectedVersion`.

```json
{ "resolution": "RETURN_LINKED", "linkedReturnId": "uuid",
  "resolutionNote": "measured 5.5 L pumped back", "expectedVersion": 1 }
```

| resolution | required link | semantics |
|---|---|---|
| `RETURN_LINKED` | `linkedReturnId` — POSTED return at the dispute storage for the same machine | physical return actually happened |
| `ADJUSTMENT_LINKED` | `linkedAdjustmentId` — APPROVED adjustment at the storage | variance corrected through F1 adjustment |
| `REVERSAL_LINKED` | `linkedReversalId` — APPROVED reversal of **this issue's** ledger entry | entry was erroneous, fill never occurred |
| `NO_STOCK_MOVEMENT` | `resolutionNote` ≥ 10 chars | discrepancy accepted without stock movement |

Posted quantities remain immutable — resolution only links the compensating
record; it never edits the issue. Emits `MACHINE_FUEL_DISPUTE_RESOLVED` to the
disputer + request stakeholders.

### 3.5 Company settings (F2 additions)

`GET /machinery/fuel/settings`, `PUT /machinery/fuel/settings` (F1 contract)
now also accept:

```json
{ "directIssueEnabled": false,               // default OFF — request-free dispensing disabled
  "totalizerToleranceLitres": null,          // null = exact totalizer match required
  "expectedVersion": 2 }
```

`adjustmentAutoApproveBelowLitres` remains NULL by default — automatic
approval stays OFF.

---

## 4. Reversal policy (F2 movements)

F1's reversal flow (`POST /reversals`, `…/decide`) now covers machine
movements, guarded per entry type:

| Ledger entry | reversible while | after that, the physical path is |
|---|---|---|
| `ISSUE_MACHINE` | issue `POSTED` **and** ack = `PENDING` | measured `MACHINE_RETURN` — reversal never fabricates stock for consumed/confirmed fuel |
| `RETURN_FROM_MACHINE` / `RETURN_TO_SUPPLIER` | return `POSTED` | — |

A `CONFIRMED`, `DISPUTED`, or `WAIVED` issue is **never** reversible —
422 `MACHINE_FUEL_ISSUE_NOT_REVERSIBLE`. Disputed fills must go through
dispute resolution; confirmed fills that physically come back go through
returns.

---

## 5. Notifications (F2)

All emitted through the durable outbox → inbox/socket delivery; access is
revalidated live for the new aggregate types (`MACHINE_FUEL_REQUEST`,
`MACHINE_FUEL_ISSUE`, `MACHINE_FUEL_FILL`, `MACHINE_FUEL_RETURN`,
`MACHINERY_FUEL_DISPUTE`/`MACHINE_FUEL_DISPUTE`). Payloads carry codes and
quantities only — no private documents. Rollback leaves no events; replay
does not duplicate (`eventKey` dedupe). Email follows the existing opt-in
policy — nothing new is emailed by default.

| Event | Emitted on | Recipients |
|---|---|---|
| `MACHINE_FUEL_REQUEST_SUBMITTED` | submit | reviewers at the storage's department (excl. actor) |
| `MACHINE_FUEL_REQUEST_DECIDED` | approve/partial/reject | requester |
| `MACHINE_FUEL_REQUEST_CANCELLED` | cancel | reviewers |
| `MACHINE_FUEL_REQUEST_FULFILLED` | issue completing the balance | requester + reviewers |
| `MACHINE_FUEL_ISSUE_POSTED` | dispense posted | requester + dept fuel staff |
| `MACHINE_FUEL_ISSUE_CONFIRMED` | ack CONFIRMED | issuer + reviewers |
| `MACHINE_FUEL_ISSUE_DISPUTED` | ack DISPUTED (dispute row created) | reviewers |
| `MACHINE_FUEL_DISPUTE_RESOLVED` | resolve | disputer + issuer |
| `MACHINE_FUEL_RETURN_RECORDED` | return posted | dept fuel staff |

---

## 6. Actor journey — end to end

1. **Requester (machinery staff)** `POST /requests` `{machineId, storageId,
   requestedQuantityLitres: "120", purposeText}` → `FR-00001` SUBMITTED;
   reviewers notified.
2. **Reviewer (non-inheritable `REQUEST_APPROVE`)** `POST /requests/FR-…/decide`
   `PARTIALLY_APPROVE 80` → requester notified; remaining issuable = 80.
3. **Dispenser** `POST /issues` with `requestId`, meter readings + photo doc
   IDs, `preFillLevel{GAUGE_LITRES 40}`/`postFillLevel{MEASURED_LITRES 95}`,
   totalizer pair, slip number → `FI-00001` POSTED, stock debited, request →
   `PARTIALLY_ISSUED` (or `FULFILLED` at exactly 80).
4. **Recipient/operator** `POST /issues/FI-…/acknowledge` `CONFIRMED 60` →
   no second stock movement; or `DISPUTED 55` → dispute OPEN, reviewers
   notified.
5. **Resolver** (if disputed) records a `MACHINE_RETURN` of 5 L then
   `POST /disputes/:id/resolve` `RETURN_LINKED` → dispute RESOLVED, ledger
   holds the real inflow.
6. **Anyone with `VOUCHER_PRINT`** `GET /issues/FI-…/voucher` → printable
   voucher; `GET /machines/:id/fills` → machine history;
   `GET /storages/:id/issues` → dispensing history.

---

## 7. Error catalogue (F2)

| Code | HTTP | Trigger |
|---|---|---|
| `MACHINE_FUEL_REQUEST_NOT_FOUND` | 404 | request missing/foreign tenant |
| `MACHINE_FUEL_REQUEST_STATE_INVALID` | 422 | illegal transition (edit SUBMITTED, decide DRAFT, issue on CANCELLED…) |
| `MACHINE_FUEL_REQUEST_BALANCE_EXCEEDED` | 422 | issue > approved − issued |
| `MACHINE_FUEL_APPROVED_EXCEEDS_REQUESTED` | 422 | partial approve ≥ requested |
| `MACHINE_FUEL_REQUEST_SELF_DECISION_DENIED` | 403 | requester deciding own request |
| `MACHINE_FUEL_MACHINE_INCOMPATIBLE` | 422 | energyType ∉ {DIESEL, HYBRID} |
| `MACHINE_FUEL_MACHINE_NOT_FOUND` | 404 | machine missing/foreign |
| `MACHINE_FUEL_MACHINE_SITE_MISMATCH` | 422 | machine at foreign site, no live allocation |
| `MACHINE_FUEL_ALLOCATION_INVALID` | 422 | allocationId doesn't match machine@site |
| `MACHINE_FUEL_DIRECT_ISSUE_DISABLED` | 403/422 | no requestId without policy / reason |
| `MACHINE_FUEL_INSUFFICIENT_STOCK` | 409 | dispense/return-out exceeds balance |
| `MACHINE_FUEL_DUPLICATE_DISPENSE` | 409 | slip/voucher re-used on the same machine |
| `MACHINE_FUEL_TOTALIZER_MISMATCH` | 422 | closing−opening deviates beyond tolerance |
| `MACHINE_FUEL_TANK_CAPACITY_EXCEEDED` | 422 | level observation > tankCapacityLitres |
| `MACHINE_FUEL_METER_INVALID` | 422 | meter absent or regressing reading |
| `MACHINE_FUEL_LEVEL_INVALID` | 422 | malformed level obs / full-tank without evidence |
| `MACHINE_FUEL_ISSUE_NOT_FOUND` | 404 | issue missing/foreign |
| `MACHINE_FUEL_ISSUE_ACK_STATE` | 409 | re-ack or stale expectedVersion |
| `MACHINE_FUEL_ACK_NOT_SELF` | 403 | non-recipient without RECEIPT_CONFIRM |
| `MACHINE_FUEL_ISSUE_NOT_REVERSIBLE` | 422 | confirmed/disputed/waived issue reversal |
| `MACHINE_FUEL_RETURN_NOT_FOUND` / `…_INVALID` | 404/422 | return row or issue linkage invalid |
| `MACHINE_FUEL_DISPUTE_NOT_FOUND` / `…_NOT_OPEN` | 404/409 | dispute missing or already resolved |
| `MACHINE_FUEL_DISPUTE_LINK_INVALID` | 422 | wrong/missing resolution link target |
| `MACHINE_FUEL_EMPLOYEE_INVALID` | 422 | recipient/operator not an active employee / suspended / ineligible |
| `MACHINE_FUEL_VERSION_CONFLICT` / `…_IDEMPOTENCY_CONFLICT` | 409 | stale version, replayed key with changed payload |
| `MACHINE_FUEL_SCOPE_DENIED` / `OPERATION_NOT_ASSIGNED` | 403 | API scope or operation missing |
