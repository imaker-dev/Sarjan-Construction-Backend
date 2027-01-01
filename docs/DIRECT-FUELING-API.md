# Direct Fueling API — Machinery Department

Direct issue = dispensing diesel from a site storage to a machine **without a
fuel request and without an approval step**. It exists for field reality
(emergency refills, spot fueling) and is deliberately company-gated with a
mandatory recorded reason.

Everything else is still enforced: site/storage authority, stock debit through
the immutable ledger, recipient acknowledgement, audit trail, notifications.

All endpoints are under `/api/v1` and require:

```
Authorization: Bearer <JWT>
x-company-id: <company uuid>
```

---

## Step 0 — Enable direct issue (one-time, company admin)

Direct issue is **off by default**. A machinery admin holding
`MACHINERY_FUEL_RULES_CONFIGURE` enables it once per company.

### 0a. Read current settings

```http
GET /api/v1/machinery/fuel/settings
```

```json
{
  "settings": {
    "directIssueEnabled": false,
    "totalizerToleranceLitres": null,
    "adjustmentAutoApproveBelowLitres": null,
    "lowStockEmailEnabled": false,
    "consumptionHourFallbackEnabled": false,
    "ackWaiverEnabled": false,
    "version": 1
  }
}
```

### 0b. Enable the flag

```http
PUT /api/v1/machinery/fuel/settings
```

```json
{
  "directIssueEnabled": true,
  "expectedVersion": 1,
  "idempotencyKey": "enable-direct-issue-2026-12-31"
}
```

`expectedVersion` must equal the `version` from step 0a (optimistic lock).

---

## Step 1 — Find the storage and machine IDs

### 1a. List fuel storages (pick the site's tank)

```http
GET /api/v1/machinery/fuel/storages?siteId=<site uuid>&active=true
```

```json
{
  "items": [
    {
      "id": "0f3d2a10-....",
      "code": "TK-SITE1-01",
      "name": "Site 1 Diesel Tank",
      "siteId": "...",
      "projectId": "...",
      "postedBalanceLitres": "4200.000",
      "active": true
    }
  ],
  "nextCursor": null
}
```

### 1b. Find the machine

```http
GET /api/v1/machines?siteId=<site uuid>&limit=50
```

The machine must be **diesel-compatible** and located at the storage's site —
the server rejects anything else.

---

## Step 2 — Post the direct issue (the fill itself)

```http
POST /api/v1/machinery/fuel/issues
```

Minimal working payload — `requestId` is **omitted**, `directIssueReason` is
**mandatory** (min 10 chars):

```json
{
  "storageId": "0f3d2a10-8b4c-4e2a-9d1f-aa22cc33dd44",
  "machineId": "7a1b9c55-2f30-4d8e-b6a1-55cc77ee8899",
  "quantityLitres": 45.500,
  "dispensedAt": "2026-12-31T09:30:00+05:30",
  "recipientEmployeeId": "c2d4e6f8-1111-4aaa-bbbb-222233334444",
  "directIssueReason": "Emergency refill — excavator stalled mid-pour, no time to raise a request",
  "idempotencyKey": "direct-issue-TK1-EX07-20261231-0930"
}
```

Full payload — every optional field:

```json
{
  "storageId": "<uuid>",
  "machineId": "<uuid>",
  "quantityLitres": 45.5,
  "dispensedAt": "2026-12-31T09:30:00+05:30",
  "allocationId": "<uuid — machine's live allocation at this site>",
  "recipientEmployeeId": "<uuid — employee receiving the diesel>",
  "recipientNameText": "Ramesh Driver — use instead of recipientEmployeeId when the recipient has no login",
  "operatorEmployeeId": "<uuid — machine operator, for self-acknowledgement matching>",
  "hourMeterReading": 4120.5,
  "hourMeterPhotoDocumentId": "<uuid>",
  "odometerReading": 88234,
  "odometerPhotoDocumentId": "<uuid>",
  "preFillLevel": {
    "method": "MEASURED_LITRES",
    "quantityLitres": 30,
    "measuredAt": "2026-12-31T09:28:00+05:30"
  },
  "postFillLevel": {
    "method": "GAUGE_LITRES",
    "quantityLitres": 75.5
  },
  "fullTankIndicator": false,
  "fullTankEvidenceDocumentId": "<uuid>",
  "pumpReference": "PUMP-02",
  "totalizerOpeningLitres": 10520.0,
  "totalizerClosingLitres": 10565.5,
  "slipVoucherNumber": "SLP-8831",
  "photoDocumentIds": ["<uuid>"],
  "dispenserPhotoDocumentIds": ["<uuid>"],
  "workLocationText": "Block C foundation pit",
  "geoLatitude": 19.076,
  "geoLongitude": 72.8777,
  "remarks": "Top-up before night shift",
  "directIssueReason": "Emergency refill — excavator stalled mid-pour, no time to raise a request",
  "offlineCaptured": false,
  "idempotencyKey": "unique-per-physical-dispense"
}
```

Field notes:

| Field | Rule |
|---|---|
| `requestId` | **Omit entirely** for direct issue. Providing it makes this a request-serving issue (subject to approved-balance checks). |
| `directIssueReason` | Required when `requestId` is absent — min 10 chars, goes to audit. |
| `quantityLitres` | Physically dispensed amount; must be > 0 and ≤ tank balance. Immutable after posting. |
| `totalizerOpeningLitres` + `totalizerClosingLitres` | Must be supplied together. Their delta is cross-checked against `quantityLitres` within `totalizerToleranceLitres` (default 0 = exact). |
| `slipVoucherNumber` | Pump slip no. — duplicate values per machine trigger duplicate-dispense detection. |
| `preFillLevel` / `postFillLevel` | `method`: `MEASURED_LITRES` \| `GAUGE_LITRES` \| `VISUAL_PERCENT` \| `UNKNOWN`. A visual estimate is never coerced into litres. |
| `offlineCaptured` | `true` for offline-synced dispenses — may route to a reconciliation case if stock can't cover the late posting. |
| `idempotencyKey` | Stable per physical dispense — safe retries, never double-posts. |

**Success response** (`200`):

```json
{
  "issue": {
    "id": "issue-uuid",
    "issueCode": "TK-SITE1-01-FLI-000142",
    "voucherNumber": "TK-SITE1-01-FLI-000142",
    "quantityLitres": "45.500",
    "dispensedAt": "2026-12-31T04:00:00.000Z",
    "status": "POSTED",
    "acknowledgement": "PENDING",
    "requestId": null,
    "directIssueReason": "Emergency refill — ...",
    "actorPrincipalId": "<dispenser uuid>"
  },
  "fill": {
    "id": "fill-uuid",
    "machineId": "...",
    "sourceType": "SITE_STORAGE",
    "recipientEmployeeId": "...",
    "preFillLevelJson": { "method": "MEASURED_LITRES", "quantityLitres": "30.000" }
  },
  "replayed": false
}
```

Behind the scenes (atomic transaction): storage row locked → `ISSUE_MACHINE`
ledger entry appended → `postedBalanceLitres` debited → low-stock episode
re-evaluated → audit + outbox notifications → idempotency receipt.

**Common errors:**

| Status | Code | Meaning |
|---|---|---|
| 403 | `DIRECT_ISSUE_DISABLED` | Company hasn't enabled direct issue, or `directIssueReason` missing/too short |
| 422 | `TOTALIZER_MISMATCH` | Pump totalizer delta ≠ dispensed quantity beyond tolerance |
| 422 | — | Machine not diesel-compatible / not at this site |
| 409 | `VERSION_CONFLICT` | Retry with fresh entity version |
| 422 | — | Insufficient stock |

---

## Step 3 — Acknowledge the fill

The issue posts with `acknowledgement: PENDING`. It must be closed by the
recipient or an authorized witness.

```http
POST /api/v1/machinery/fuel/issues/:issueId/acknowledge
```

**Recipient self-confirming** (caller is `recipientEmployeeId` or
`operatorEmployeeId` — no extra authority needed):

```json
{
  "outcome": "CONFIRMED",
  "acknowledgedQuantityLitres": 45.5,
  "expectedVersion": 1,
  "idempotencyKey": "ack-issue-142-ramesh"
}
```

**Witnessed confirmation** — a `MACHINERY_FUEL_RECEIPT_CONFIRM` holder
attesting for a recipient without login:

```json
{
  "outcome": "CONFIRMED",
  "acknowledgedQuantityLitres": 45.5,
  "note": "Received by Ramesh (driver, no login) — witnessed at pump 02",
  "evidenceDocumentIds": ["<signed slip photo uuid>"],
  "expectedVersion": 1,
  "idempotencyKey": "ack-issue-142-witness"
}
```

`outcome` values:

- `CONFIRMED` — recipient agrees (may declare a different
  `acknowledgedQuantityLitres` than dispensed)
- `DISPUTED` — opens a dispute case; `note` ≥ 10 chars required
- `WAIVED` — witnessed only; requires `ackWaiverEnabled` in settings + `note`
  ≥ 10 chars. A recipient **cannot waive their own** acknowledgement.

---

## Step 4 — Verify & print (optional)

### Stock position after the fill

```http
GET /api/v1/machinery/fuel/storages/:storageId/position
```

```json
{
  "storageId": "0f3d2a10-....",
  "current": {
    "balanceLitres": "4154.500",
    "ledgerVersion": 142,
    "initialized": true
  }
}
```

Optional `?asOfSeq=` / `?asOfPostedAt=` / `?asOfObservedAt=` query params add
`asPosted` / `asObserved` historical reconstructions.

### Printable voucher

```http
GET /api/v1/machinery/fuel/issues/:issueId/voucher
```

Returns the voucher projection (`voucherNumber` = `issueCode`) for printing a
physical slip. Requires `MACHINERY_FUEL_VOUCHER_PRINT`.

### Machine's fill history

```http
GET /api/v1/machinery/fuel/machines/:machineId/fills?from=2026-12-01&to=2026-12-31
```

---

## Recap — minimum calls per direct fill

| # | Call | Actor |
|---|---|---|
| 0 | `PUT /machinery/fuel/settings` (once per company) | `MACHINERY_FUEL_RULES_CONFIGURE` holder |
| 1 | `GET /machinery/fuel/storages` + `GET /machines` | any fuel reader |
| 2 | `POST /machinery/fuel/issues` | dispenser with `MACHINERY_FUEL_ISSUE_RECORD` |
| 3 | `POST /machinery/fuel/issues/:id/acknowledge` | recipient employee, or witness with `MACHINERY_FUEL_RECEIPT_CONFIRM` |

The request inbox (`/requests`), approval (`/decide`), and receipt endpoints
are **not** part of the direct-fueling flow — requestId stays null end to end.

---

# Part 2 — Tank management & re-stock

Stock **in** to a tank only ever enters through five ledger entry types:
`OPENING_BALANCE`, `RECEIPT`, `TRANSFER_IN`, `RETURN_FROM_MACHINE`,
`ADJUSTMENT_GAIN`. The APIs below produce them. `postedBalanceLitres` is never
edited directly.

## A. Create a tank (one-time per physical tank)

```http
POST /api/v1/machinery/fuel/storages
```

```json
{
  "siteId": "<site uuid>",
  "departmentId": "<machinery backing department uuid>",
  "code": "TK-SITE1-01",
  "name": "Site 1 Diesel Tank",
  "locationText": "Behind batching plant, bay 3",
  "measuredCapacityLitres": 10000,
  "measurementMethod": "DIP_ROD",
  "lowStockThresholdLitres": 500,
  "lowStockRecoveryLitres": 1500,
  "lowStockAlertsEnabled": true,
  "reminderCadenceMinutes": 120,
  "reminderMaxCount": 5,
  "idempotencyKey": "create-tank-tk-site1-01"
}
```

`measurementMethod`: `DIP_ROD` | `GAUGE` | `FLOWMETER` | `MANUAL_ESTIMATE`.
`code` is unique per company.

## B. First stock — opening balance (one-time)

Until this posts, the tank is **uninitialized** (`initializedAt: null`) and all
other postings are refused — zero rows is not the same as zero stock.

```http
POST /api/v1/machinery/fuel/storages/:storageId/opening-balance
```

```json
{
  "observedQuantityLitres": 3200,
  "countedAt": "2026-12-31T07:00:00+05:30",
  "measurementMethod": "DIP_ROD",
  "evidenceDocumentIds": ["<dip-rod photo uuid>"],
  "note": "Physical count at tank commissioning",
  "idempotencyKey": "opening-tk-site1-01"
}
```

Posts an `OPENING_BALANCE` ledger entry. Callable exactly once.

## C. Supplier re-stock — the receipt flow

### C1. Record the delivery (DRAFT — no stock change yet)

```http
POST /api/v1/machinery/fuel/storages/:storageId/receipts
```

```json
{
  "deliveredAt": "2026-12-31T10:15:00+05:30",
  "actualQuantityLitres": 4950,
  "statedQuantityLitres": 5000,
  "discrepancyNote": "Challan says 5000, flowmeter received 4950",
  "supplierName": "Sharma Petroleum",
  "challanNumber": "CHN-2026-88134",
  "invoiceNumber": "INV-5521",
  "unitPriceInr": 89.50,
  "vehicleRegistration": "MH-04-TR-2210",
  "receiptSlipDocumentIds": ["<challan photo uuid>"],
  "photoDocumentIds": ["<tanker photo uuid>"],
  "remarks": "Morning delivery",
  "idempotencyKey": "receipt-tk1-20261231-chn88134"
}
```

`actualQuantityLitres` = measured amount actually received — **this is what
will be added**, never the challan-stated quantity.

### C2. Fix the draft if needed

```http
PATCH /api/v1/machinery/fuel/receipts/:receiptId
```

```json
{
  "actualQuantityLitres": 4960,
  "expectedVersion": 1,
  "idempotencyKey": "receipt-88134-fix1"
}
```

All C1 fields editable while `DRAFT`. To kill a wrong draft:
`POST /machinery/fuel/receipts/:id/discard` with `{ expectedVersion, reason? }`.

### C3. Post it — this is the re-stock

```http
POST /api/v1/machinery/fuel/receipts/:receiptId/post
```

```json
{
  "expectedVersion": 2,
  "idempotencyKey": "receipt-88134-post"
}
```

Atomically: appends `RECEIPT` ledger entry (+`actualQuantityLitres`), updates
`postedBalanceLitres`, resolves any open low-stock episode (`REPLENISHED`),
notifies fuel recipients. **POSTED is terminal** — corrections only via
reversal.

List deliveries: `GET /machinery/fuel/storages/:id/receipts?status=POSTED`.

## D. Tank-to-tank transfer

Four steps — stock leaves the source at dispatch and lands at the destination
on receive:

```http
POST /api/v1/machinery/fuel/transfers          # create + plan
{ "sourceStorageId": "<uuid>", "destinationStorageId": "<uuid>",
  "quantityLitres": 500, "reasonText": "Site 2 tank dry", "idempotencyKey": "..." }

POST /api/v1/machinery/fuel/transfers/:id/dispatch    # debits source (TRANSFER_OUT)
{ "expectedVersion": 1, "idempotencyKey": "..." }

POST /api/v1/machinery/fuel/transfers/:id/receive     # credits destination (TRANSFER_IN)
{ "receivedQuantityLitres": 497, "receivedAt": "2026-12-31T15:00:00+05:30",
  "note": "3 L transit loss", "dispute": false, "idempotencyKey": "..." }

POST /api/v1/machinery/fuel/transfers/:id/close       # settle any variance
{ "lossAcceptedLitres": 3, "lossReasonText": "hose residue",
  "expectedVersion": 3, "idempotencyKey": "..." }
```

`return-to-source` and `cancel` handle aborted transfers.

## E. Physical count → variance → adjustment

```http
POST /api/v1/machinery/fuel/storages/:storageId/counts   # dip the tank
```

```json
{
  "countedAt": "2026-12-31T18:00:00+05:30",
  "observedQuantityLitres": 4590,
  "measurementMethod": "DIP_ROD",
  "evidenceDocumentIds": ["<photo uuid>"],
  "note": "Evening count",
  "idempotencyKey": "count-tk1-20261231-eve"
}
```

The system compares observed vs posted balance pinned at the count's
`ledgerVersion`. A reviewer then accepts/rejects:
`POST /machinery/fuel/counts/:countId/review` → `{ "outcome": "ACCEPTED" }`.

If a variance needs correction:

```http
POST /api/v1/machinery/fuel/storages/:storageId/adjustments
```

```json
{
  "kind": "LOSS",
  "quantityLitres": 64.5,
  "reasonText": "Evening dip 4590 vs posted 4654.5 — evaporation/pilferage under investigation",
  "countId": "<count uuid>",
  "idempotencyKey": "adj-tk1-20261231"
}
```

Creates `PENDING_APPROVAL` (auto-approves only below
`adjustmentAutoApproveBelowLitres`). Decider calls
`POST /machinery/fuel/adjustments/:id/decide` →
`{ "outcome": "APPROVED", "expectedVersion": 1 }` — only then does the
`ADJUSTMENT_GAIN`/`ADJUSTMENT_LOSS` ledger entry post.

## Re-stock recap

| Goal | Calls |
|---|---|
| New tank | `POST /storages` → `POST /storages/:id/opening-balance` |
| Supplier delivery | `POST /storages/:id/receipts` → `POST /receipts/:id/post` |
| Move stock between tanks | `POST /transfers` → `/dispatch` → `/receive` → `/close` |
| Fix book-vs-physical mismatch | `POST /storages/:id/counts` → `/counts/:id/review` → `POST /storages/:id/adjustments` → `/adjustments/:id/decide` |
| Verify result | `GET /storages/:id/position` |
