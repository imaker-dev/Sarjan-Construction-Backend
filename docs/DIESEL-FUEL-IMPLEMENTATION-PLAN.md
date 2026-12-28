# Diesel Stock, Refuelling, Consumption & Reconciliation — Implementation Plan

**Status: plan only. No schema migration, no implementation, no database change.**
Slices F1–F4 at the end are the build order; each is independently mergeable.

---

## Part A — Verified existing-versus-missing inventory

### A.1 What already exists (verified in the repository)

| Capability                                                                                                                                                                                                                                                     | Where                                                                                                                                                      | Notes                                                                                                                                                              |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Machine register with `energyType: MachineEnergyType` incl. `DIESEL`, `tankCapacityLitres Decimal(10,2)`, dept/site/project binding                                                                                                                            | `prisma/schema.prisma` lines ~5075–5433 (`model Machine`)                                                                                                  | Fuel-type compatibility and tank-capacity ceiling checks build on this.                                                                                            |
| Hour-meter / odometer readings with units + photo evidence on work-report entries                                                                                                                                                                              | `schema.prisma` ~7195 (`MachineAllocationWorkReportEntry`: `hourMeterReading`, `odometerReading`, units, photo doc ids)                                    | Source of _actual_ engine hours for consumption math.                                                                                                              |
| `fuelObservationJson` scratch (`{level?, unit?, method: VISUAL_PERCENT\|GAUGE\|MEASURED}` — "unknown ≠ zero")                                                                                                                                                  | `schema.prisma` ~7201 (work-report entry), ~6278 (inspection revision); type in `src/modules/machinery/work-report-service.ts:91`                          | Observation-only; never stock truth.                                                                                                                               |
| Meter replacement/reset lifecycle with exception approval                                                                                                                                                                                                      | `schema.prisma` `MachineMeterResetException` (~7277); meter-reset exception decisions in `src/modules/machinery/work-report-service.ts`                    | Consumption math treats validated resets as hour-meter discontinuities.                                                                                            |
| Machine maintenance episodes                                                                                                                                                                                                                                   | `schema.prisma` `MachineMaintenanceEpisode` (~6577)                                                                                                        | Drained-during-maintenance fuel links here.                                                                                                                        |
| **Complete fuel operation vocabulary** — request lifecycle ops, ISSUE_RECORD, RECEIPT_CONFIRM, RETURN_RECORD, REVERSAL_REQUEST/APPROVE, LEVEL_RECORD, CONSUMPTION_RECORD/REVIEW, VARIANCE_REVIEW, LEDGER_VIEW, VOUCHER_PRINT, RULES_CONFIGURE + 4 report views | `src/modules/setup/machinery-bundle.ts:143–162,255–258,306`; seeded by `prisma/migrations/20270207000000_machinery_phase1_catalogue/migration.sql:128–146` | **Zero implementation behind any of them** — no fuel service/routes/models exist (verified: no `fuel*` files under `src/`).                                        |
| Legacy `MACHINERY_FUEL_RECORD` (STORES domain)                                                                                                                                                                                                                 | `20261118000000_expanded_operation_catalogue/migration.sql:88`                                                                                             | Superseded; not reused.                                                                                                                                            |
| Operation/permission machinery — catalogue metadata, dept enablement, direct grants, PI/PD live leadership inheritance                                                                                                                                         | `docs/OPERATION-ACCESS.md`; `src/modules/operation/assignment.ts`                                                                                          | Fuel ops already carry `appliesTo=[COMPANY,HEAD_OFFICE,PROJECT,SITE]`; APPROVE/PARTIAL/REJECT/REVERSAL_APPROVE are `leadershipInheritable=false`; the rest `true`. |
| Company self-approval policy, versioned + audited, closed catalogue                                                                                                                                                                                            | `src/modules/policy/` — **implemented, in working tree, NOT yet committed** (see A.3)                                                                      | Fuel actions absent from the closed catalogue by design.                                                                                                           |
| Audit/outbox/notification/realtime pipeline with recipient isolation + delivery-time revalidation                                                                                                                                                              | `src/modules/notification/`; `registerAccessRevalidator` in `src/app.ts:2411,2424,2772`                                                                    | Fuel plugs in unchanged.                                                                                                                                           |
| Durable reminder episode pattern (dedupe by episode key; new episode per state change)                                                                                                                                                                         | `schema.prisma` ~7026–7061; `src/modules/machinery/monitoring-service.ts`, `monitoring-worker.ts`                                                          | Direct template for low-stock alert episodes.                                                                                                                      |
| Company-level machinery settings singleton pattern                                                                                                                                                                                                             | `schema.prisma` `MachineBookingSettings` (~6978)                                                                                                           | Template for company fuel rules.                                                                                                                                   |
| Document service: typed multi-document upload, signed downloads, sensitive-document guard                                                                                                                                                                      | `src/modules/machinery/download-guard.ts`                                                                                                                  | Receipt/slip/meter/tank photos reuse it unchanged.                                                                                                                 |
| GPS precision precedent                                                                                                                                                                                                                                        | `schema.prisma` lines 258/320/400: `Decimal(9,6)`                                                                                                          | Same for optional fill-location evidence.                                                                                                                          |
| Money precision precedent                                                                                                                                                                                                                                      | `schema.prisma` lines 3423+: `Decimal(18,2)` INR                                                                                                           | Same for optional fuel pricing.                                                                                                                                    |
| Two-layer authorization (API permission at scope + operation at backing department)                                                                                                                                                                            | `src/modules/machinery/machine-service.ts:83–257`                                                                                                          | Fuel reuses the same pattern.                                                                                                                                      |

### A.2 What is genuinely missing

1. **All diesel storage models** — no storage/tank entity, stock balance, or ledger anywhere in the schema.
2. **All stock-movement implementation** — receipts, issues, returns, transfers, adjustments, counts, reconciliation, reversals.
3. **Machine fill records** — the dispensed-fuel record linking storage → machine with meter/level evidence.
4. **Consumption computation** — cycles, methods, litres/hour, provenance versioning.
5. **Low-stock alerting** — thresholds, episodes, resolution, reminders.
6. **Operations for storage administration and stock-in** — gap analysis in A.4.
7. **Self-approval catalogue entries for fuel approvals** — absent deliberately; see A.3.

### A.3 Self-approval — actual state inspected

The company self-approval policy **is implemented** (`src/modules/policy/self-approval-service.ts`, routes, migration `20270229000000_self_approval_policy`, 19/19 integration tests) but **uncommitted in the working tree** at the time of writing. Its catalogue is closed and contains **no fuel action**. This plan therefore:

- designs every fuel decision with normal separation of duties (creator ≠ decider) as the default, exactly like the wired domains;
- does **not** depend on the policy existing;
- specifies as an optional deliberate later extension — adding `FUEL_REQUEST_APPROVAL` / `FUEL_ADJUSTMENT_APPROVAL` to the closed catalogue — never automatic.

### A.4 Operation gap analysis (reuse-first)

| Need                                                                                                | Verdict     | Operation                                                                                                        |
| --------------------------------------------------------------------------------------------------- | ----------- | ---------------------------------------------------------------------------------------------------------------- |
| Fuel request lifecycle                                                                              | **Reuse**   | `MACHINERY_FUEL_REQUEST_*` (existing, `leadershipInheritable=true` except decision ops)                          |
| Record physical issue/dispense                                                                      | **Reuse**   | `MACHINERY_FUEL_ISSUE_RECORD`                                                                                    |
| Machine/operator acknowledgement                                                                    | **Reuse**   | `MACHINERY_FUEL_RECEIPT_CONFIRM`                                                                                 |
| Machine→store returns                                                                               | **Reuse**   | `MACHINERY_FUEL_RETURN_RECORD`                                                                                   |
| Reversal request/approve                                                                            | **Reuse**   | `MACHINERY_FUEL_TRANSACTION_REVERSAL_REQUEST` / `_APPROVE`                                                       |
| Tank/level observations on machine                                                                  | **Reuse**   | `MACHINERY_FUEL_LEVEL_RECORD`                                                                                    |
| Consumption recording/review, variance                                                              | **Reuse**   | `MACHINERY_FUEL_CONSUMPTION_RECORD` / `_REVIEW`, `MACHINERY_FUEL_VARIANCE_REVIEW`                                |
| Ledger/stock reads                                                                                  | **Reuse**   | `MACHINERY_FUEL_LEDGER_VIEW`                                                                                     |
| Voucher data/print                                                                                  | **Reuse**   | `MACHINERY_FUEL_VOUCHER_PRINT`                                                                                   |
| Company fuel rules                                                                                  | **Reuse**   | `MACHINERY_FUEL_RULES_CONFIGURE`                                                                                 |
| Report reads                                                                                        | **Reuse**   | `MACHINERY_FUEL_*_REPORT_VIEW`                                                                                   |
| **Storage point create/edit/activate/deactivate, measurement/calibration config, threshold config** | **MISSING** | propose `MACHINERY_FUEL_STORAGE_MANAGE` (`leadershipInheritable=false`)                                          |
| **Supplier receipt into storage incl. opening balance**                                             | **MISSING** | propose `MACHINERY_FUEL_STOCK_RECEIVE` (`leadershipInheritable=true` — PI/PD record deliveries at their sites)   |
| **Manual adjustment gain/loss + physical stock count recording**                                    | **MISSING** | propose `MACHINERY_FUEL_STOCK_ADJUST` (`leadershipInheritable=false` — high-impact write, explicit scoped grant) |

Rationale: decision-side ops were seeded `leadershipInheritable=false` in `20270207000000_machinery_phase1_catalogue`, so PI/PD decision authority flows through **explicit scoped grants** — consistent with the operation-access contract. Recording-side ops are already inheritable, matching the daily-work flow. Nothing existing is redefined — only added.

---

## Part B — Architecture and data model

### B.1 Module layout (mirrors existing machinery module conventions)

```
src/modules/machinery/fuel/
  types.ts                 — shared types, Tx, error classes
  storage-service.ts       — storage CRUD, settings, thresholds
  storage-routes.ts
  stock-service.ts         — receipts, opening balance, ledger posting core
  stock-routes.ts
  request-service.ts       — diesel request lifecycle
  request-routes.ts
  issue-service.ts         — dispensing + machine fill records + acknowledgements
  issue-routes.ts
  movement-service.ts      — returns, transfers, adjustments, counts, reversals
  movement-routes.ts
  consumption-service.ts   — cycles, methods, litres/hour, provenance
  consumption-routes.ts
  alert-service.ts         — low-stock episodes, reminders
  alert-worker.ts          — reminder cadence (mirrors monitoring-worker.ts)
  alert-routes.ts
  read-service.ts          — stock position, history, machine-wise views
  repository.ts            — unit of work + repos
```

Posting core rule (mirrors booking acceptance): **one interactive transaction** per mutation — lock storage row → validate → write ledger entry → update cached balance → audit → outbox. Cached balance is a projection of the ledger, never independently writable.

### B.2 Precision and units (binding rules)

- All fuel quantities: `Decimal(14,3)` litres — **millilitre precision**, rounding mode `HALF_UP` at measurement entry only; arithmetic is exact decimal (`Prisma.Decimal`), never JavaScript `number`.
- Storage balances, thresholds, capacities: `Decimal(14,3)`.
- Machine tank capacity: existing `Decimal(10,2)` — comparisons coerce exactly; no rounding of stock values.
- Money (optional): `Decimal(18,2)`, currency fixed `INR` in this milestone.
- Hour meters: `Decimal(12,2)` hours (existing machine meter convention).
- API wire format: quantities as **strings** (`"125.500"`) — JSON numbers cannot represent the precision guarantee; TypeBox pattern `^\d{1,11}(\.\d{1,3})?$`.
- Fuel type for this milestone: `DIESEL` only — the column exists so PETROL etc. can join later, but every write validates `DIESEL`.

### B.3 Models (new — names prefixed `MachineFuel*` for namespace consistency)

**`MachineFuelStorage`** — the storage point

```
id, companyId, projectId, siteId           — scope binding (tenant-safe FK chain like Machine)
code                                       — per-company unique human code (e.g. TNK-A01)
name                                       — display name
locationText                               — free-text location within site
fuelType                                   — DIESEL (milestone-fixed)
measuredCapacityLitres Decimal(14,3)?      — optional physical capacity
measurementMethod                          — DIP_ROD|GAUGE|FLOWMETER|MANUAL_ESTIMATE
calibrationJson                            — optional tank calibration table/version metadata
departmentId                               — responsible machinery department (backing dept for ops)
active Boolean, deactivatedAt/reason
postedBalanceLitres Decimal(14,3)          — cached projection of ledger, updated only inside posting tx
ledgerVersion Int                          — increments once per posted ledger entry (optimistic pin)
lowStockThresholdLitres Decimal(14,3)      — default 500.000
lowStockAlertsEnabled Boolean default true
lowStockRecoveryLitres Decimal(14,3)?      — optional explicit recovery boundary; default = threshold
alertRecipientPrincipalIds / deptAudience  — resolved live at emit time (see Part G)
reminderCadenceMinutes Int?                — optional repeat cadence; null = single notification per episode
reminderMaxCount Int default 0             — cap; 0 = no repeats
version Int, timestamps, createdByPrincipalId
```

A site may have many; a machine never binds to one permanently (multi-store future is free).

**`MachineFuelLedgerEntry`** — append-only stock ledger (the heart)

```
id, companyId, storageId (+ projectId/siteId denormalized for scoped reads, FK-validated)
entryCode                                  — per-company sequence CodeSequence reuse (e.g. FLE-000123)
entryType                                  — OPENING_BALANCE|RECEIPT|ISSUE_MACHINE|RETURN_FROM_MACHINE|
                                             RETURN_TO_SUPPLIER|TRANSFER_OUT|TRANSFER_IN|
                                             ADJUSTMENT_GAIN|ADJUSTMENT_LOSS|REVERSAL
quantityInLitres  Decimal(14,3) default 0  — exactly one of in/out is non-zero (CHECK)
quantityOutLitres Decimal(14,3) default 0
balanceAfterLitres Decimal(14,3)           — pinned at posting, never updated
ledgerVersionAfter Int                     — storage ledgerVersion after this entry (monotonic per storage)
effectiveAt Timestamptz                    — actor-declared observation/effect time (may be backdated)
postedAt Timestamptz                       — server time, monotonic per storage via posting sequence
postingSeq BigInt                          — per-storage strictly increasing (uniqueness constraint)
machineId?, requestId?, issueId?, transferId?, reversalOfEntryId?, adjustmentId?, countId?
actorPrincipalId, reasonText?, evidenceDocumentIds uuid[]
metaJson                                   — type-specific extras (supplier ref, challan no., count snapshot…)
```

No UPDATE or DELETE ever — corrections are new `REVERSAL` entries. `postingSeq` ordering, not `effectiveAt`, defines ledger truth (see B.6).

**`MachineFuelReceipt`** — supplier delivery into storage (stock-in)

```
id, companyId, storageId, status           — DRAFT|POSTED|DISCARDED (corrected in F1 as-built — see Part K; there is no receipt review decision)
supplierName?, supplierReference?          — links to existing provider identities where available
deliveredAt Timestamptz                    — actor-declared delivery time
serverReceivedAt Timestamptz               — server capture
challanNumber?, invoiceNumber?, referenceNumber?
statedQuantityLitres Decimal(14,3)?        — delivery-note quantity
actualQuantityLitres Decimal(14,3)         — physically received — the ONLY quantity that posts
discrepancyLitres Decimal(14,3)?           — derived actual−stated, stored with sign + explanation text
unitPriceInr Decimal(18,2)?, totalPriceInr Decimal(18,2)?, currency 'INR'
vehicleRegistration?, receivedFromText?
receiptSlipDocumentIds uuid[], photoDocumentIds uuid[]
remarks, idempotencyKey unique per company
submittedByPrincipalId, postedByPrincipalId, ledgerEntryId?
version Int
```

Lifecycle: `DRAFT → POSTED` (single-step posting — PI/PD with authority records the physical fact; there is no second approval for a receipt in the operating flow). A DRAFT may be discarded (`DISCARDED`). Nothing but POSTED touches stock. **No wallet debit, no payment creation** — optional finance linkage is a separate later milestone and noted as out of scope.

**`MachineFuelRequest`** — diesel request lifecycle

```
id, companyId, siteId, projectId, storageId (preferred source), machineId?
requestCode (sequence), purposeText, neededByAt?
requestedQuantityLitres Decimal(14,3)
approvedQuantityLitres Decimal(14,3)?      — set at decision; null until decided
issuedQuantityLitres Decimal(14,3) default 0 — running posted total
status — DRAFT|SUBMITTED|UNDER_REVIEW|APPROVED|PARTIALLY_APPROVED|REJECTED|CANCELLED|
         PARTIALLY_ISSUED|FULFILLED
allocationId?, workReportId?               — optional work linkage
requesterEmployeeId/PrincipalId, decidedByPrincipalId?, decisionNote?, decidedAt?
version Int, idempotencyKey
```

State machine in Part D.

**`MachineFuelIssue` + `MachineFuelFill`** — the dispense event and the machine-side record

One row each, created in the same transaction (`issue` = storage-side fact, `fill` = machine-side fact; 1:1 `fillId` link). Kept as two tables because the fill accumulates machine-only evidence and acknowledgement state independently:

```
MachineFuelIssue:
id, companyId, storageId, requestId? (null for direct issue), machineId
quantityLitres Decimal(14,3)               — physically dispensed
dispensedAt Timestamptz (actor-declared), serverRecordedAt
ledgerEntryId, voucherNumber?, pumpReference?,
totalizerOpeningLitres/totalizerClosingLitres Decimal(14,3)? — consistency-checked when present
dispenserPhotoDocumentIds uuid[]
status — POSTED|REVERSED (never updated in place beyond reversal marking)
acknowledgement — PENDING|CONFIRMED|DISPUTED|WAIVED
acknowledgedQuantityLitres Decimal(14,3)?  — machine-side confirmed amount
ackDiscrepancyNote?, resolvedByAdjustmentId?
idempotencyKey, actorPrincipalId, version

MachineFuelFill:
id, companyId, machineId, issueId unique, storageId, requestId?, allocationId?
fuelType DIESEL, quantityLitres
dispensedAt/serverRecordedAt
recipientEmployeeId?, operatorEmployeeId?  — validated against operator registry where present
hourMeterReading Decimal(12,2)?, hourMeterUnit?, hourMeterPhotoDocumentId?
odometerReading Decimal(12,2)?, odometerUnit?, odometerPhotoDocumentId?
preFillLevelJson  — { quantityLitres? | percentVisual?, method, photoDocumentId?, measuredAt }
postFillLevelJson — same shape
fullTankIndicator Boolean, fullTankEvidenceDocumentId?
slipVoucherNumber?, photoDocumentIds uuid[]
workLocationText?, geoLatitude/longitude Decimal(9,6)?
remarks, contentHash — provenance/versioning for corrections
```

**`MachineFuelTransfer`** — store-to-store movement

```
id, companyId, sourceStorageId, destStorageId
quantityLitres, status — DISPATCHED|IN_TRANSIT|RECEIVED|CANCELLED|DISPUTED
dispatchedAt/by, receivedAt/by, receivedQuantityLitres?
sourceLedgerEntryId, destLedgerEntryId?, discrepancyAdjustmentId?
reasonText, evidenceDocumentIds, idempotencyKey, version
```

Transfer-out posts immediately at source; destination stock only moves on explicit receipt. In-transit quantity is visible but never counted in either usable balance.

**`MachineFuelAdjustment`** — manual gain/loss + corrections

```
id, companyId, storageId, kind — GAIN|LOSS
quantityLitres (always positive; direction by kind)
reasonText (required, min length), evidenceDocumentIds (required ≥1)
countId? — set when born from a stock count
status — PENDING_APPROVAL|APPROVED|REJECTED (approval requirement by company policy thresholds)
proposedByPrincipalId, decidedByPrincipalId?, ledgerEntryId?, reversalOfAdjustmentId?
version, idempotencyKey
```

**`MachineFuelStockCount`** — physical count / reconciliation

```
id, companyId, storageId
countedAt Timestamptz (declared), serverRecordedAt
pinnedLedgerVersion Int                    — ledger position the count is reconciled against
expectedQuantityLitres Decimal(14,3)       — balance at pinned version
observedQuantityLitres Decimal(14,3)
varianceLitres Decimal(14,3)               — observed − expected (signed)
measurementMethod, evidenceDocumentIds
staleMovementWarning Boolean               — true when ledger moved between pin and submission
status — RECORDED|ACCEPTED|ADJUSTMENT_POSTED|REJECTED
countedByPrincipalId, reviewedByPrincipalId?, adjustmentId?
version, idempotencyKey
```

**`MachineFuelAlertEpisode`** — durable low-stock episode

```
id, companyId, storageId
openedAt, openedAtBalanceLitres, thresholdLitres (pinned at open)
status — OPEN|RESOLVED
resolvedAt?, resolvedAtBalanceLitres?
notificationsSent Int, lastNotifiedAt?, nextReminderAt?
```

Unique open episode per storage (partial unique index). Opening/closing driven by the posting core synchronously; reminders by `alert-worker` cadence.

**`MachineFuelConsumptionCycle`** — computed consumption truth with provenance

```
id, companyId, machineId
method — MEASURED_BALANCE|FULL_TO_FULL|ESTIMATED_OBSERVATION
cycleStartAt/cycleEndAt, startFillId?, endFillId? (endpoints)
fuelAddedLitres, fuelRemovedMeasuredLitres, openingLitres?, closingLitres?
consumptionLitres Decimal(14,3)
engineHours Decimal(12,2)?, engineHoursSource — HOUR_METER|WORK_TIME_FALLBACK
litresPerHour Decimal(10,3)?
uncertaintyLabel?                          — required for ESTIMATED_OBSERVATION
inputsHash, inputsJson                     — exact evidence snapshot used
supersededById?, revisionChain             — corrected evidence yields a new cycle row; old rows kept
computedByPrincipalId/system, computedAt, reviewedByPrincipalId?, reviewStatus
```

**`CompanyFuelSettings`** (singleton per company, mirrors `MachineBookingSettings`)

```
companyId unique
directIssueEnabled Boolean default false   — company policy: issue without prior request
adjustmentAutoApproveBelowLitres Decimal(14,3)? — null = every adjustment needs approval
consumptionHourFallbackEnabled Boolean default false — use recorded work time when no hour meter
lowStockEmailEnabled Boolean default false — email escalation opt-in
version Int
```

### B.4 Invariants (enforced by constraints + posting core, never by convention)

1. `quantityInLitres` XOR `quantityOutLitres` non-zero per ledger entry (CHECK).
2. `postingSeq` unique per storage, strictly increasing — the ledger's true order.
3. `balanceAfterLitres` of entry N+1 − entry N = in/out delta of entry N+1 (verified inside the posting transaction).
4. Posted balance never negative — enforced as a `CHECK (postedBalanceLitres >= 0)` plus serialized locking; the check constraint is the database backstop exactly like booking overlap exclusion.
5. `MachineFuelRequest.issuedQuantityLitres` ≤ approved quantity — invariant maintained transactionally; the fill posting re-validates inside the same lock.
6. A fill's `postFillLevelLitres` ≤ machine `tankCapacityLitres` when both known — unsupported tank-capacity claims rejected (`TANK_CAPACITY_EXCEEDED`).
7. Every `REVERSAL` entry references exactly one reversible entry; reversed entries cannot reverse again.
8. Tenant-safe composite FKs `(id, companyId)` everywhere — same discipline as existing machinery tables.
9. `MachineFuelIssue` 1:1 `MachineFuelFill`; an issue in `REVERSED` state never counts in request issued totals.
10. Storage, machine, department, site, project must all belong to the same company and coherent scope chain — validated per request, never trusted from the client.

### B.5 Posting order and "as-of" semantics (the backdating rule)

Ledger truth order is **`postingSeq` (server posting order)**, never `effectiveAt`. A backdated fill (offline sync — fuel physically dispensed yesterday, uploaded today) is appended at the **end** of the ledger with its declared `effectiveAt` preserved as observation time. `balanceAfterLitres` reflects posting-time arithmetic. Consequences, explicit and testable:

- **No balance rewriting**: earlier rows never change.
- **As-of reads**: "stock at time T" queries are answered in two clearly-labelled flavours — `asPosted` (entries with `postedAt ≤ T`, posting order) and `asObserved` (entries with `effectiveAt ≤ T`, posting order tie-break). Only `asPosted` is a reconciliation-grade position; `asObserved` is analytic and labelled as such.
- Negative-stock validation uses posting-time balance: a late-synced issue that would drive the _current_ balance negative is rejected at acceptance time even if the fuel was physically dispensed during the outage — it must then be entered as a counted/adjusted reconciliation (Part E.6 offline flow).

### B.6 Lifecycle diagrams

**Storage receipt:** `DRAFT → POSTED` (or `DISCARDED`). POSTED is terminal; corrections only via reversal+re-post.

**Diesel request:**

```
DRAFT → SUBMITTED → UNDER_REVIEW ⇄ (clarify optional — reuse only if needed; keep minimal)
                 ↘ APPROVED ──────────────→ FULFILLED
                   ↘ PARTIALLY_APPROVED ──→ PARTIALLY_ISSUED → FULFILLED
                 ↘ REJECTED (terminal)
DRAFT/SUBMITTED/UNDER_REVIEW → CANCELLED (terminal, by requester with CANCEL op)
```

Issue posting auto-transitions APPROVED/PARTIALLY_APPROVED → PARTIALLY_ISSUED → FULFILLED when `issuedQuantity = approvedQuantity`. Cancellation is forbidden once any issue exists (correction path = return/reversal).

**Issue acknowledgement:** `PENDING → CONFIRMED | DISPUTED → (dispute resolution: adjustment or rejection of dispute) `. WAIVED for cases where acknowledgement is not required by policy (e.g. direct fill with recipient present evidence).

**Adjustment:** `PENDING_APPROVAL → APPROVED|REJECTED`; auto-approve path when company threshold allows (still writes full audit; never silent).

**Transfer:** `DISPATCHED → IN_TRANSIT → RECEIVED | DISPUTED`; `CANCELLED` only before dispatch posting.

**Alert episode:** `OPEN → RESOLVED` — never reused after resolution; a new low crossing opens a new episode.

---

## Part C — Complete API contracts

Conventions identical to existing machinery APIs: JWT + `x-company-id`, `expectedVersion` on state mutations, `idempotencyKey` on creates/decisions, cursor pagination (`cursor`,`limit` ≤ 100 default 25), error envelope `{ statusCode, code, message, details? }`. Quantities are strings with ≤3 decimals. Two-layer authorization on every route: API permission at the resolved scope + operation at the storage's backing department (or both ends for transfers). Reads never leak cross-scope existence: out-of-scope is 404-shaped.

### C.1 Storage administration

```
POST   /api/v1/machinery/fuel/storages
GET    /api/v1/machinery/fuel/storages?siteId=&active=&q=&cursor=&limit=
GET    /api/v1/machinery/fuel/storages/:id
PATCH  /api/v1/machinery/fuel/storages/:id
POST   /api/v1/machinery/fuel/storages/:id/deactivate
POST   /api/v1/machinery/fuel/storages/:id/reactivate
```

- Gates: `MACHINERY_MACHINE_MANAGE`-class API permission at site scope + `MACHINERY_FUEL_STORAGE_MANAGE` at backing dept. Reads: `MACHINERY_FUEL_LEDGER_VIEW` or storage-manage.
- POST body: `{ code (1..40, per-company unique), name (1..120), siteId, locationText?, measuredCapacityLitres?, measurementMethod (enum), calibrationJson?, departmentId, lowStockThresholdLitres? (default "500.000"), lowStockAlertsEnabled?, lowStockRecoveryLitres?, reminderCadenceMinutes?, reminderMaxCount?, idempotencyKey? }`
- POST response `201`: the storage object incl. `postedBalanceLitres: "0.000"`, `ledgerVersion: 0`, `version: 1`. **No opening stock is set here** — opening requires the opening-balance transaction (C.2).
- PATCH: mutable config only (name, location, capacity, calibration, thresholds, reminders, department). Explicitly **no balance field** — a client sending `postedBalanceLitres` gets `422 VALIDATION` (strict TypeBox additionalProperties=false).
- Errors: `STORAGE_CODE_TAKEN` 409, `DEPARTMENT_SCOPE_MISMATCH` 422, `INACTIVE_STORAGE` 409 on writes to deactivated storage (config edits excepted).

### C.2 Opening balance and receipts

```
POST   /api/v1/machinery/fuel/storages/:id/receipts
GET    /api/v1/machinery/fuel/storages/:id/receipts?status=&from=&to=&cursor=
GET    /api/v1/machinery/fuel/receipts/:receiptId
POST   /api/v1/machinery/fuel/receipts/:receiptId/discard
POST   /api/v1/machinery/fuel/storages/:id/opening-balance
```

- Gates: `MACHINERY_FUEL_STOCK_RECEIVE` (new op) at backing dept + API permission at site scope.
- Receipt body: `{ supplierName?, supplierReference?, deliveredAt (ISO, required), challanNumber?, invoiceNumber?, referenceNumber?, statedQuantityLitres?, actualQuantityLitres (required, >0), discrepancyNote?, unitPriceInr?, totalPriceInr?, vehicleRegistration?, receivedFromText?, receiptSlipDocumentIds? (≤5), photoDocumentIds? (≤10), remarks?, idempotencyKey (required), draft?: boolean }`
- `draft: true` saves without posting; POST without draft posts in one transaction.
- Posting rule: **only `actualQuantityLitres` enters stock**; `discrepancyLitres = actual − stated` computed server-side when stated present. Response includes `ledgerEntry` summary `{ entryCode, balanceAfterLitres, postingSeq }`.
- `opening-balance` body: `{ effectiveAt, quantityLitres (>0), countObservedQuantityLitres (required — equals quantity unless documented difference), measurementMethod, evidenceDocumentIds (≥1 required), remarks?, idempotencyKey }` — creates a `MachineFuelStockCount` + an `OPENING_BALANCE` ledger entry in one transaction. Allowed **only while `ledgerVersion = 0`** (`OPENING_ALREADY_POSTED` 409 otherwise) — opening is exactly once, auditable, count-backed.
- Server time (`serverReceivedAt`) always recorded alongside declared `deliveredAt`.
- Errors: `NEGATIVE_STOCK` impossible here, `RECEIPT_ALREADY_POSTED` 409, `IDEMPOTENCY_CONFLICT` 409 on same key + different payload.

### C.3 Diesel requests

```
POST   /api/v1/machinery/fuel/requests
GET    /api/v1/machinery/fuel/requests?siteId=&machineId=&status=&storageId=&from=&to=&cursor=
GET    /api/v1/machinery/fuel/requests/:id
PATCH  /api/v1/machinery/fuel/requests/:id
POST   /api/v1/machinery/fuel/requests/:id/submit
POST   /api/v1/machinery/fuel/requests/:id/decide
POST   /api/v1/machinery/fuel/requests/:id/cancel
```

- Create/update gates: `MACHINERY_FUEL_REQUEST_CREATE` / `_UPDATE`; submit `_SUBMIT`; cancel `_CANCEL`; decide `_APPROVE` / `_PARTIALLY_APPROVE` / `_REJECT` (+ `MACHINERY_MACHINE_REVIEW`-class API permission at site scope). Reads: `_REQUEST_VIEW`.
- Create body: `{ storageId, machineId?, allocationId?, requestedQuantityLitres (required >0), purposeText (required), neededByAt?, idempotencyKey, draft?: boolean }`
- Decide body: `{ expectedVersion, decision: APPROVE|PARTIALLY_APPROVE|REJECT, approvedQuantityLitres? (required iff PARTIALLY_APPROVE, < requested, >0), decisionNote?, idempotencyKey }` — APPROVE without explicit quantity approves the full requested amount.
- Separation of duties: the requester cannot decide their own request (`SELF_DECISION_DENIED` 403) — default hard rule; see A.3 for the optional catalogue extension.
- Decision validation: machine must exist and be diesel-compatible; storage active. Partial quantity changes requested↔approved are explicit in response: `{ requestedQuantityLitres, approvedQuantityLitres, issuedQuantityLitres, remainingIssuableLitres }`.
- Errors: `REQUEST_STATE_INVALID` 409, `VERSION_CONFLICT` 409, `APPROVED_EXCEEDS_REQUESTED` 422, `SELF_DECISION_DENIED` 403.

### C.4 Issue / dispensing / machine fills / acknowledgement

```
POST   /api/v1/machinery/fuel/storages/:id/issues            — against a request, or direct when enabled
GET    /api/v1/machinery/fuel/issues/:id
GET    /api/v1/machinery/fuel/storages/:id/issues?from=&to=&machineId=&cursor=
POST   /api/v1/machinery/fuel/issues/:id/acknowledge
GET    /api/v1/machinery/fuel/machines/:machineId/fills?from=&to=&cursor=
GET    /api/v1/machinery/fuel/fills/:fillId
```

- Issue gates: `MACHINERY_FUEL_ISSUE_RECORD` at backing dept. Acknowledge gates: `MACHINERY_FUEL_RECEIPT_CONFIRM` **or** the validated recipient/operator themselves (self-acknowledgement of physical receipt is the design intent — the operator confirms what entered their machine; no self-approval implication since it is not a decision on one's own submission).
- Issue body (full fill payload, one call creates Issue+Fill+ledger atomically):

```json
{
  "requestId": "uuid-or-omit",
  "machineId": "uuid",
  "quantityLitres": "45.500",
  "dispensedAt": "2027-03-05T14:05:00+05:30",
  "recipientEmployeeId": "uuid?",
  "allocationId": "uuid?",
  "hourMeterReading": "1234.50", "hourMeterPhotoDocumentId": "uuid?",
  "odometerReading": "?", "odometerPhotoDocumentId": "?",
  "preFillLevel":  { "quantityLitres": "20.000?", "percentVisual": null, "method": "MEASURED|GAUGE|VISUAL_PERCENT", "photoDocumentId": "uuid?", "measuredAt": "?" },
  "postFillLevel": { "…same shape…" },
  "fullTankIndicator": false, "fullTankEvidenceDocumentId": "uuid?",
  "pumpReference": "PUMP-2?", "totalizerOpeningLitres": "?", "totalizerClosingLitres": "?",
  "slipVoucherNumber": "?", "photoDocumentIds": ["…≤8"], "dispenserPhotoDocumentIds": ["…≤4"],
  "workLocationText": "?", "geoLatitude": "?", "geoLongitude": "?",
  "remarks": "?", "idempotencyKey": "required"
}
```

- Atomic posting sequence (one transaction):
  1. Lock storage row (`SELECT … FOR UPDATE`), machine row for cheap validation order — deterministic lock order: storages ordered by id, then machine (multi-store transfers use the same global ordering).
  2. Validate: actor authority (already done pre-tx), storage active, machine exists + `energyType` diesel-compatible, machine site scope coherent with storage (cross-site machine fills allowed only when machine's _current_ allocation/assignment is at the storage's site — validated live), `requestId` state APPROVED/PARTIALLY_APPROVED/PARTIALLY_ISSUED and remaining balance ≥ quantity, direct-issue policy check when no request.
  3. Totalizer consistency when both readings present: `closing − opening = quantity` within `0.5 L` tolerance else `422 TOTALIZER_MISMATCH`.
  4. Tank-capacity ceiling: `postFillLevel.quantityLitres ≤ tankCapacityLitres` when both known; `preFill + quantity − measuredRemoval` plausibility is advisory (warning in response meta, not a block — measurement noise is real).
  5. Post ledger `ISSUE_MACHINE` (quantity out), decrement cached balance — `CHECK ≥ 0` makes overspend impossible; race losers get `409 INSUFFICIENT_STOCK` with current safe balance in details (no cross-party leakage beyond the requester's own storage data).
  6. Insert Issue + Fill rows, increment request `issuedQuantityLitres`, auto-transition request state.
  7. Audit entries (`FUEL_ISSUE_POSTED` etc.) + outbox events in the same transaction.
- Direct issue: rejected `403 DIRECT_ISSUE_DISABLED` unless `CompanyFuelSettings.directIssueEnabled`; when enabled requires reason ≥10 chars and still carries machine/storage/audit/idempotency. **Never silent.**
- Acknowledge body: `{ expectedVersion, outcome: CONFIRMED|DISPUTED, acknowledgedQuantityLitres?, note?, evidenceDocumentIds? }` — a disputed acknowledgement opens a discrepancy record; **resolution is a new adjustment or a reversal+re-post, never editing the posted issue** (`ISSUE_ALREADY_POSTED` on any attempt).
- Filling is independent of machine-operation permission: no competency or operator-authority check beyond identity validation; a fill **must not** release safety holds, alter readiness, or start work — explicitly verified in tests.
- Errors: `INSUFFICIENT_STOCK` 409, `REQUEST_BALANCE_EXCEEDED` 409, `MACHINE_FUEL_TYPE_INCOMPATIBLE` 422, `TANK_CAPACITY_EXCEEDED` 422, `TOTALIZER_MISMATCH` 422, `DUPLICATE_DISPENSE` 409 (idempotency replay protection + same-voucher duplicate detection).

### C.5 Returns, transfers, adjustments, counts, reversals

```
POST   /api/v1/machinery/fuel/storages/:id/returns            — machine→store measured return | supplier return
POST   /api/v1/machinery/fuel/transfers
POST   /api/v1/machinery/fuel/transfers/:id/receive
POST   /api/v1/machinery/fuel/transfers/:id/cancel
GET    /api/v1/machinery/fuel/transfers/:id
POST   /api/v1/machinery/fuel/storages/:id/adjustments
POST   /api/v1/machinery/fuel/adjustments/:id/decide
GET    /api/v1/machinery/fuel/adjustments?storageId=&status=&cursor=
POST   /api/v1/machinery/fuel/storages/:id/counts
POST   /api/v1/machinery/fuel/counts/:id/review
GET    /api/v1/machinery/fuel/counts/:id
POST   /api/v1/machinery/fuel/ledger/:entryId/reverse          — or reversal-request flow per ops
POST   /api/v1/machinery/fuel/reversals/:id/decide
```

- Returns: body `{ kind: MACHINE_RETURN|SUPPLIER_RETURN, machineId? (required for MACHINE_RETURN), quantityLitres, measuredAt, measurementMethod, evidenceDocumentIds, maintenanceEpisodeId? (when drained in maintenance), reasonText, idempotencyKey }` — measured returns post `RETURN_FROM_MACHINE` / `RETURN_TO_SUPPLIER` (negative stock movement for supplier return — still guarded by non-negative balance).
- Transfer gates: `MACHINERY_FUEL_ISSUE_RECORD` at **source** backing dept + at **destination** backing dept — both enforced, no unrestricted cross-site movement; API permission must cover both site scopes. Receive body: `{ expectedVersion, receivedQuantityLitres, measurementMethod, evidenceDocumentIds?, note?, idempotencyKey }` — quantity difference auto-creates a discrepancy for adjustment; destination posts only the **received** quantity.
- Adjustment gates: `MACHINERY_FUEL_STOCK_ADJUST` (new op) propose; decide requires the same op **plus** the decision is forbidden for the proposer (separation of duties, same optional-catalogue treatment as A.3). Company threshold (`adjustmentAutoApproveBelowLitres`) may auto-approve small adjustments — still writes proposer+decider=`SYSTEM_AUTO` audit explicitly.
- Count body: `{ countedAt, pinnedLedgerVersion?, observedQuantityLitres, measurementMethod, evidenceDocumentIds (≥1), note?, idempotencyKey }` — pinned version defaults to current. Server computes `expectedQuantityLitres` at the pinned version and `varianceLitres`. **Stale handling**: if the ledger moved after the pin (concurrent issues during counting), the count is accepted but flagged `staleMovementWarning: true` with the movement delta listed — the reviewer sees exactly what moved; variance is still computed against the pin honestly.
- Count review body: `{ expectedVersion, outcome: ACCEPTED|REJECTED|POST_ADJUSTMENT, adjustmentQuantityLitres?, adjustmentReason?, idempotencyKey }` — posting an adjustment from a count links `countId` and follows the adjustment approval rules.
- Reversal: two-step per the existing ops — `TRANSACTION_REVERSAL_REQUEST` creates the reversal proposal; `TRANSACTION_REVERSAL_APPROVE` posts it (proposer ≠ approver). A posted reversal appends a compensating ledger entry (`REVERSAL` type, opposite sign) referencing `reversalOfEntryId`; the original row is marked but never modified. Effects cascade explicitly: reversing an issue restores stock and decrements request issued totals in the same transaction.
- Errors: `TRANSFER_END_AUTHORITY_MISSING` 403, `COUNT_STALE` warning meta, `REVERSAL_CHAIN_FORBIDDEN` 409, `ADJUSTMENT_EVIDENCE_REQUIRED` 422.

### C.6 Ledger, reads, history, vouchers

```
GET /api/v1/machinery/fuel/storages/:id/ledger?type=&from=&to=&cursor=     — posting order, entry detail expandable
GET /api/v1/machinery/fuel/ledger/:entryId
GET /api/v1/machinery/fuel/storages/:id/position?asOf=&mode=asPosted|asObserved
GET /api/v1/machinery/fuel/storages/:id/summary?from=&to=                   — opening/receipts/issues/returns/adjustments/closing + machine-wise fills breakdown
GET /api/v1/machinery/fuel/machines/:machineId/fuel-history?cursor=
GET /api/v1/machinery/fuel/machines/:machineId/level-history?cursor=
GET /api/v1/machinery/fuel/machines/:machineId/consumption?method=&from=&to=
GET /api/v1/machinery/fuel/machines/:machineId/consumption-cycles/:cycleId
GET /api/v1/machinery/fuel/fills/:fillId/voucher                            — voucher data (print-shaped JSON)
GET /api/v1/machinery/fuel/alerts?siteId=&status=&cursor=
POST /api/v1/machinery/fuel/alerts/:id/acknowledge                          — acknowledgement is informational; resolution is stock-driven only
```

- Read gates: `MACHINERY_FUEL_LEDGER_VIEW` at backing dept for ledger/position/summary; machine-scoped reads reuse machine read authority (PI/PD oversight coverage, dept members) **plus** `MACHINERY_FUEL_LEDGER_VIEW` for stock-linked facts; voucher adds `MACHINERY_FUEL_VOUCHER_PRINT`; reports add their `_REPORT_VIEW` ops. All list endpoints cursor-paginated, filters as shown; summary example:

```json
{
  "storageId": "…",
  "from": "2027-03-01T00:00:00+05:30",
  "to": "2027-03-08T00:00:00+05:30",
  "openingLitres": "1250.000",
  "receiptsLitres": "500.000",
  "issuesLitres": "640.500",
  "machineReturnsLitres": "12.000",
  "supplierReturnsLitres": "0.000",
  "transferNetLitres": "-100.000",
  "adjustmentsNetLitres": "-3.500",
  "closingLitres": "1018.000",
  "machineWise": [
    { "machineId": "…", "machineCode": "JCB-07", "issuedLitres": "210.500", "fillCount": 4 }
  ],
  "inTransitOutLitres": "100.000",
  "lowStock": { "active": false, "thresholdLitres": "500.000" }
}
```

Arithmetic identity enforced in the service and asserted in tests: `opening + receipts − issues + machineReturns − supplierReturns + transferNet + adjustmentsNet = closing` exactly.

### C.7 Settings

```
GET   /api/v1/machinery/fuel/settings
PATCH /api/v1/machinery/fuel/settings      — gate MACHINERY_FUEL_RULES_CONFIGURE, expectedVersion
```

`{ directIssueEnabled?, adjustmentAutoApproveBelowLitres?, consumptionHourFallbackEnabled?, lowStockEmailEnabled? }` — company-scoped; audited like booking settings.

---

## Part D — State transitions (complete tables)

### D.1 Fuel request

| From                         | Event                          | To                 | Actor/op                       | Side effects                                                                                           |
| ---------------------------- | ------------------------------ | ------------------ | ------------------------------ | ------------------------------------------------------------------------------------------------------ |
| —                            | create(draft)                  | DRAFT              | REQUEST_CREATE                 | none                                                                                                   |
| DRAFT                        | update                         | DRAFT              | REQUEST_UPDATE                 | version+1                                                                                              |
| DRAFT                        | submit / create(submit)        | SUBMITTED          | REQUEST_SUBMIT                 | outbox REQUEST_SUBMITTED                                                                               |
| SUBMITTED                    | review-start                   | UNDER_REVIEW       | REQUEST_REVIEW                 | —                                                                                                      |
| SUBMITTED/UNDER_REVIEW       | decide APPROVE                 | APPROVED           | REQUEST_APPROVE, non-requester | approvedQty=requested; outbox                                                                          |
| 〃                           | decide PARTIAL                 | PARTIALLY_APPROVED | REQUEST_PARTIALLY_APPROVE      | approvedQty<requested; outbox                                                                          |
| 〃                           | decide REJECT                  | REJECTED           | REQUEST_REJECT                 | terminal; outbox                                                                                       |
| DRAFT/SUBMITTED/UNDER_REVIEW | cancel                         | CANCELLED          | REQUEST_CANCEL (requester)     | terminal                                                                                               |
| APPROVED/PARTIALLY_APPROVED  | first issue posted             | PARTIALLY_ISSUED   | system (in posting tx)         | —                                                                                                      |
| PARTIALLY_ISSUED             | issue bringing issued=approved | FULFILLED          | system                         | outbox REQUEST_FULFILLED                                                                               |
| APPROVED+                    | cancel attempt                 | —                  | —                              | rejected `REQUEST_HAS_ISSUES` once any issue exists; before any issue, cancellation allowed with audit |

### D.2 Issue acknowledgement

`PENDING → CONFIRMED (qty == issued or qty explicitly equal)`; `PENDING → DISPUTED (acknowledgedQuantity ≠ issued)`; `DISPUTED` resolves only by adjustment/reversal linkage; WAIVED when company policy + recipient-present evidence.

### D.3 Adjustment / count / transfer / storage / episode

As diagrammed in B.6. Full matrix in test plan Part H — every row of these tables has at least one test.

---

## Part E — Consumption: exact equations and worked examples

### E.1 Definitions (kept distinct in the model)

- `IssuedLitres(machine, period)` = sum of posted, non-reversed issue quantities from company storages to the machine.
- `AddedLitres(machine, period)` = all fuel into the machine from any source: site issues + vendor/external fills + supplier refuelling (recorded with `sourceType` on the fill: `SITE_STORAGE|EXTERNAL_VENDOR|SUPPLIER|OPENING`). External fills never debit site stock.
- `RemovedMeasuredLitres` = measured machine→store returns, drained-during-maintenance (linked episode), measured transfers out of machine, measured spill/loss — each with method+evidence. **Never classified as engine consumption.**
- `EngineHours` = validated hour-meter difference over the fuel-measurement window; fallback `WORK_TIME_FALLBACK` (sum of actual recorded work-report engine intervals, clearly labelled) only when company enables it. **Scheduled booking hours never substitute.**
- `ElapsedJobTime` / `ProductiveTime` stay separate concepts — consumption results never claim productive hours.

### E.2 Methods

**Measured balance** — over window W with measured opening O and closing C (both same-method litres):

```
consumption = O + AddedLitres(W) − C − RemovedMeasuredLitres(W)
litresPerHour = consumption / engineHours(W)   (engineHours > 0 required)
```

**Full-to-full** — endpoints are consecutive confirmed full-tank fills (fullTankIndicator + evidence):

```
consumption = Σ AddedLitres(endpoint₁(exclusive)…endpoint₂(inclusive)) − Σ RemovedMeasuredLitres(window)
```

Partial fills inside the window count in the sum but cannot be endpoints. A cycle is valid only when both endpoints are comparable fulls and every fill/removal in the window is accounted — otherwise the cycle is `INCOMPLETE` and yields no rate.

**Estimated observation** — allowed only with explicit `uncertaintyLabel` and method note; VISUAL_PERCENT observations convert to litres **only** through an approved tank calibration conversion recorded on the machine; otherwise they stay percentages and produce no litre consumption.

### E.3 Worked examples (required behavior, asserted in tests)

1. **JCB receives 100 L, works 14:00–16:00 and 18:00–20:00, no closing level, no comparable full refill** → `IssuedLitres = 100`; consumption rate **unavailable** — response carries `consumptionLitres: null, unavailableReason: "NO_MEASURED_ENDPOINTS"`, never a guess.
2. **O=100 L, C=60 L, no fills/removals, 4 actual engine hours** → consumption `40.000 L`, rate `10.000 L/h` (measured balance).
3. **Full-to-full refill 40 L over 4 engine hours** → `10.000 L/h` provided all intermediate fills/removals are accounted; if any fill lacks evidence linkage the cycle is incomplete and labelled.
4. **Idle engine between jobs** → hour-meter deltas include idle time; response labels `engineHoursSource` and never re-presents as productive digging hours.

### E.4 Edge handling (explicit rules)

- **Missing readings**: gap in meter evidence → cycle open/incomplete; no interpolation.
- **Zero hours** (`engineHours = 0` with positive consumption): rate suppressed (`DIVISION_BY_ZERO_HOURS`), consumption litres still reported.
- **Meter replacement/reset**: validated `MachineMeterResetException` splits cycles at the reset — hours never computed across it; the two sides are separate cycles.
- **Duplicate readings** (same meter value at increasing times): treated as zero-hour segment, flagged `METER_STALLED`; three or more stalls raise variance review flag.
- **Partial fills**: accumulate into cycles; never endpoints.
- **External/vendor refuelling**: recorded as fill with `sourceType=EXTERNAL_VENDOR`, enters `AddedLitres`, never touches site stock.
- **Multiple jobs within one fuel cycle**: reported as one cycle; allocation to jobs only as clearly-labelled proportional estimate when hour evidence per job exists — **never** as measured fact.
- **Delayed uploads**: posting-seq rules per B.5; cycles recompute when late evidence lands inside an open window — recomputation writes a **new cycle revision** linked by `supersededById`; old rows preserved with `inputsHash` provenance.
- **Cancelled work**: work hours from cancelled allocations excluded from fallback hour computation; the fuel facts stand independently.
- **Machine moving between sites**: cycles are machine-scoped and continuous across sites; site-stock effects remain per-storage.
- **Aggregate averages**: `Σ consumptionLitres / Σ engineHours` over qualifying cycles — never an arithmetic mean of per-period rates.
- **Rented machines**: onboarding fuel observation = the machine's opening level observation (`sourceType=OPENING`); **not** a site-stock receipt. Supplier refuelling of rented machines = machine fill with `sourceType=SUPPLIER`, zero stock impact.

---

## Part F — Low-stock alerts

- Trigger evaluated **inside every posting transaction** for the affected storage: when `postedBalance ≤ lowStockThresholdLitres` and no OPEN episode exists → open episode + emit `FUEL_STOCK_LOW` outbox event (same tx). When an OPEN episode exists → nothing (spam prevention by construction).
- Resolution: when a posting takes `postedBalance > lowStockRecoveryLitres` (default = threshold) → episode RESOLVED + `FUEL_STOCK_RECOVERED` event. Hysteresis by separate recovery boundary prevents flicker.
- Threshold change while already low: evaluating once at settings-write time — if stock currently ≤ new threshold and no open episode → open immediately; if threshold lowered below current stock with an open episode → resolve honestly with `resolutionReason: THRESHOLD_CHANGED`.
- Reminders: optional cadence per storage (`reminderCadenceMinutes`, `reminderMaxCount`), driven by `alert-worker` (mirrors `monitoring-worker.ts`). Reminders-off never affects stock truth or the episode — only notification emission.
- Audience: live-resolved at emit time — PI/PD with active assignment covering the storage site + employees with effective `MACHINERY_FUEL_LEDGER_VIEW` (or storage-manage) at the backing department; delivery-time revalidation through existing `registerAccessRevalidator` machinery; small payload + refetch semantics. Email only when `CompanyFuelSettings.lowStockEmailEnabled` — default in-app + realtime only. **Notification failure never rolls back the stock transaction** — the outbox is written in-tx but delivery is asynchronous with its own retry/failure accounting (existing pipeline behavior).
- Alert reads: `GET .../alerts` with episode history; acknowledge is informational only.

---

## Part G — Concurrency, offline, audit

1. **Locking discipline**: `SELECT … FOR UPDATE` on storage rows in deterministic id order (transfers lock both storages in sorted order); machine row locked after storages. Exactly like booking acceptance, the database CHECK (`postedBalanceLitres >= 0`) is the backstop — a race loser errors and retries-or-conflicts, never overspends.
2. **Two concurrent issues** for the same stock: serialized by the row lock; the second re-reads balance inside the lock and fails `INSUFFICIENT_STOCK` if short — proven in a dedicated concurrency test firing both in parallel.
3. **Idempotency**: unique `(companyId, idempotencyKey)` per write family; same key + same payload fingerprint returns the original record (`replayed: true` semantics like booking); different payload → `409 IDEMPOTENCY_CONFLICT`.
4. **Offline behavior**: clients may persist drafts/evidence locally — server-side `DRAFT` states exist for receipts and requests. **No offline action is a stock movement until the server accepts it.** Late sync of physically-dispensed fuel: accepted with declared `dispensedAt` in the past subject to posting-order rules (B.5); if acceptance would drive current stock negative, the sync is rejected `OFFLINE_SYNC_STOCK_SHORT` with guidance to reconcile via count+adjustment — the physical truth is then captured through the adjustment evidence path instead of silent negative stock.
5. **Audit**: every mutation/approval/reversal/adjustment/settings change writes `auditEntry` rows (actor, entityType, entityId, before/after, changedFields) + domain events + outbox **in one transaction** — same discipline as booking (`one transaction: decision row → state → audit → outbox`).
6. **Recipient isolation + live revalidation**: register `FUEL_STORAGE`/`FUEL_MACHINE` aggregate revalidators exactly like `MACHINE`/`SAFETY_RECORD` in `src/app.ts` — revoked access means no inbox row, no realtime frame, no email intent.

---

## Part H — Test matrix (fresh `erp_test` per file, guarded)

### H.1 Unit/API (mocked)

| Area                 | Cases                                                                                                                                 |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| TypeBox schemas      | decimal-string acceptance/rejection, extra-field rejection, conditional requirements (partial approve qty, transfer both-ends)        |
| Consumption math     | all E.3 examples, division-by-zero-hours, aggregate-of-aggregates rule, supersede chain provenance                                    |
| Authorization matrix | every route × (no permission / permission no op / op wrong dept / PI own-site / PI sibling-site / PD project / admin / revoked grant) |
| Idempotency          | replay same payload → original; changed payload → 409                                                                                 |

### H.2 Integration `fuel-storage-f1.test.ts`

opening exactly-once; receipt posting adds actual not stated; draft/discard no stock effect; negative-impossible; ledger pin/monotonic seq; adjustment approve/reject/self-decision denial; count stale flag with concurrent movement; reversal compensation arithmetic; threshold trigger/resolve/hysteresis/threshold-change-while-low; reminder cadence caps; settings PATCH never falsifies stock.

### H.3 Integration `fuel-requests-issue-f2.test.ts`

full lifecycle table D.1; partial approval then over-issue blocked at exact remaining balance; two concurrent issues one winner; direct issue disabled/enabled; totalizer mismatch; tank capacity ceiling; fuel-type incompatibility; acknowledgement confirmed/disputed; dispute resolution never edits posted issue; fill does not release holds/start work (cross-check machine readiness unchanged); idempotent replay of dispense; duplicate voucher detection.

### H.4 Integration `fuel-consumption-f3.test.ts`

measured-balance cycle; full-to-full with mid-cycle partial fills; incomplete cycles never yield rates; external fills excluded from stock but included in Added; meter reset splits; stalled meter flags; late-upload recompute supersedes with provenance; multi-job no-measured-allocation; rented machine onboarding/supplier rules; aggregate average correctness over mixed qualifying cycles.

### H.5 Integration `fuel-hardening-f4.test.ts`

offline sync rejection when stock short; transfer both-end authority incl. cross-site denial; in-transit visibility neither balance; concurrent transfer+issue interleavings; notification audience correctness incl. post-revocation silence; audit/outbox atomicity (rollback leaves nothing); as-of asPosted/asObserved correctness with backdated entries; summary arithmetic identity over randomized movement sequences.

---

## Part I — Implementation slices (ordered, bounded)

| Slice  | Contents                                                                                                                                                                                                                                                     | Depends on | Out of scope within slice     |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------- | ----------------------------- |
| **F1** | Schema migration (all models — one additive migration), storage CRUD + settings, opening balance, receipts, ledger posting core + locking, adjustments + counts + reversals, transfers, low-stock episodes + worker, ledger/position/summary reads, F1 tests | —          | no requests/fills/consumption |
| **F2** | Diesel request lifecycle, issue+fill atomic posting, acknowledgements + discrepancy, direct-issue policy, voucher data, machine fill/level history reads, F2 tests                                                                                           | F1         | consumption math              |
| **F3** | Consumption cycles engine, hour integration with work reports + meter-reset exceptions, external/supplier fills, recompute provenance, consumption reads + variance review, F3 tests                                                                         | F2         | hardening                     |
| **F4** | Offline-sync reconciliation endpoints polish, concurrency hardening proofs, alert email escalation, full API documentation (`docs/MACHINE-FUEL-API.md` + actor-flow doc), drift/openapi inventory updates, F4 tests, final matrix                            | F3         | —                             |

Explicit non-goals for the whole milestone: general dashboards, payroll, **automatic wallet posting or payment creation on diesel receipt** (finance linkage, if ever wanted, is a separate design), production deployment, migrating `erp_dev` manually.

---

## Part J — Notification matrix

| Event                                 | Audience (live-resolved)                                                          | Channel                                            |
| ------------------------------------- | --------------------------------------------------------------------------------- | -------------------------------------------------- |
| REQUEST_SUBMITTED                     | deciders: staff with REQUEST_APPROVE/REVIEW at routing dept + PI/PD covering site | in-app + realtime                                  |
| REQUEST_DECIDED                       | requester + submitter audience                                                    | in-app + realtime                                  |
| REQUEST_FULFILLED                     | requester, decider                                                                | in-app + realtime                                  |
| ISSUE_POSTED                          | requester (if request-linked), recipient/operator, storage-responsible staff      | in-app + realtime                                  |
| ISSUE_DISPUTED                        | issuer + PI/PD covering site                                                      | in-app + realtime                                  |
| TRANSFER_DISPATCHED/RECEIVED/DISPUTED | both-end responsible staff + PI/PD both sites                                     | in-app + realtime                                  |
| ADJUSTMENT_PROPOSED/DECIDED           | proposer, approver audience, PI/PD                                                | in-app + realtime                                  |
| COUNT_RECORDED/REVIEWED               | storage-responsible staff, PI/PD                                                  | in-app + realtime                                  |
| REVERSAL_REQUESTED/APPROVED           | proposer + reversal-approve holders                                               | in-app + realtime                                  |
| FUEL_STOCK_LOW / RECOVERED            | PI/PD covering site + fuel-view/storage-manage staff at backing dept              | in-app + realtime (+ email only if company opt-in) |
| CONSUMPTION_VARIANCE_FLAGGED          | VARIANCE_REVIEW holders + PI/PD                                                   | in-app + realtime                                  |

All through the existing outbox → worker → in-app/ws/(email) pipeline with recipient isolation and live revalidation. No new delivery infrastructure.

---

## Part K — F1 as-built corrections and implementation decisions

_Recorded as F1 was implemented (migration `20270302000000_machine_fuel_f1`).
Where this part and earlier parts disagree, this part is correct for F1; the
earlier text remains the design history. F2/F3 sections are unchanged except
where §K.7 amends them forward._

### K.1 Authorization — exact keys, not "MANAGE-class"

- API permission keys: `MACHINERY_FUEL_READ`, `MACHINERY_FUEL_MANAGE` — the only
  route gates. Both provisioned by default to `COMPANY_OWNER` (via
  `MACHINERY_API_PERMISSIONS` in bootstrap/reconcile), `PROJECT_INCHARGE`,
  `PROJECT_DIRECTOR`, `MACHINERY_STAFF` templates.
- New operations seeded (exactly four, justified): `MACHINERY_FUEL_STORAGE_MANAGE`,
  `MACHINERY_FUEL_STOCK_RECEIVE`, `MACHINERY_FUEL_STOCK_ADJUST`,
  `MACHINERY_FUEL_TRANSFER_RECORD` — all recording/operational-config class,
  `sensitive=false`, `leadershipInheritable=true`. Value-moving decisions keep
  gating on pre-existing `MACHINERY_FUEL_VARIANCE_REVIEW` (counts+adjustments)
  and `MACHINERY_FUEL_TRANSACTION_REVERSAL_APPROVE` (`leadershipInheritable=false`
  — reversal approval requires machinery membership or explicit grant; PI/PD do
  **not** inherit it). No pre-existing catalogue entry was modified.
- Operations added to `MACHINERY_OPERATION_BUNDLE_V8`; the additive reconcile
  backfills existing machinery departments and preserves disables.
- Authority is revalidated inside the posting/decision transaction — including
  idempotent replays, because the replay lookup runs after the authority
  assertion, not before.
- Fuel actions are not in the self-approval policy catalogue. Proposer ≠
  decider is enforced by direct principal comparison before any policy lookup;
  no self-approval configuration can ever apply to fuel.

### K.2 Lifecycle corrections (as built)

- Receipt states: `DRAFT → POSTED | DISCARDED` — no rejected state, no review
  decision on receipts. Draft edit is **full replacement** of editable fields.
  Posting requires prior initialization; draft creation does not.
- Genuine zero opening: `observedQuantityLitres: 0` is a valid explicit
  initialization posting a zero `OPENING_BALANCE` entry; missing initialization
  blocks posting with `MACHINE_FUEL_NOT_INITIALIZED`. The gate is
  `initializedAt IS NOT NULL`, never `balance > 0`.
- Storage deactivation refuses on: nonzero posted balance
  (`STORAGE_HAS_BALANCE`), any PENDING adjustment/reversal decision or
  unresolved transfer (`STORAGE_PENDING_WORK`). Ledger is never deleted.
- The F1 migration deliberately contains **only** F1 models
  (`MachineFuelStorage`, `MachineFuelReceipt`, `MachineFuelStockCount`,
  `MachineFuelAdjustment`, `MachineFuelReversal`, `MachineFuelTransfer`,
  `MachineFuelLedgerEntry`, `MachineFuelAlertEpisode`, `MachineFuelIdempotencyRecord`,
  `CompanyFuelSettings`) — no F2/F3 runtime models. `CompanyFuelSettings` carries
  forward-looking policy fields (e.g. `directIssueEnabled`) that are inert in F1.

### K.3 Posting core decisions (as built)

- Quantities `DECIMAL(14,3)` litres; >3 fractional digits rejected, never
  rounded. INR `DECIMAL(18,2)`-compatible validation, ≤2 places.
- Locking: storage rows locked `SELECT … FOR UPDATE` in ascending-uuid order
  for multi-storage movements; cached balance updated by guarded increment
  inside the same transaction that appends the immutable ledger row, writes
  audit, and inserts outbox events (`ON CONFLICT DO NOTHING` for retry dedupe —
  a caught unique violation cannot work inside a Postgres transaction).
- The cached-balance protection is structural, not a CHECK: there is exactly
  one code path (`postEntry`) that writes ledger + balance + sequence together
  in one transaction; the integration suite proves `Σ(in−out) ≡ balanceAfter ≡
cached` after every scenario family.
- Idempotency fingerprint excludes `expectedVersion`/`idempotencyKey` (protocol
  fields) so legitimate retries replay; changed business payload conflicts.
- Automated/system audit actors use real principal identifiers; labels belong
  in metadata.

### K.4 Count reconciliation rule (as built)

Decision-time rule replacing any "warn on stale count" design: reconciled
baseline = pinned expected + Σ(in−out) of entries posted after the pin with
`effectiveAt ≤ countedAt`; GAIN/LOSS quantity must equal the reconciled
variance exactly, otherwise `409 MACHINE_FUEL_COUNT_RECONCILIATION_MISMATCH`.
A warning alone never suffices; a stale count cannot anchor a posting against
an unsuitable baseline. Count detail exposes `movementsAfterPin` with
physical-time flags as the transparency surface. Automatic adjustment approval
defaults OFF (`adjustmentAutoApproveBelowLitres: null`).

### K.5 Reversal semantics (as built)

Compensating mirror entry (quantities inverted), original row immutable with
`reversedByEntryId` linkage. F1-reversible types: `OPENING_BALANCE`, `RECEIPT`,
`ADJUSTMENT_GAIN`, `ADJUSTMENT_LOSS` only. No reversal chains (REVERSAL entries
are not reversible). Negative-resulting reversals rejected — a reversal never
fabricates diesel. A rejected reversal does not block a corrected re-proposal
(partial unique index on pending approvals only). Duplicate pending reversal
rejected. Machine-return/issue reversal explicitly deferred to F2 rules.

### K.6 Transfer semantics (as built)

Source decreases at dispatch; destination increases only by actual received
quantity. Conservation invariant `dispatched = received + returned +
lossAccepted` enforced before closure — closure with unexplained outstanding is
`409 MACHINE_FUEL_TRANSFER_OUTSTANDING`. Accepted loss is not re-posted to
stock (already deducted at dispatch). Over-receipt rejected — genuine excess is
a documented destination gain adjustment. Authority split: dispatch/close/
return/cancel need `TRANSFER_RECORD` at the source; destination receipt needs
only `STOCK_RECEIVE` at the destination. Both rows locked in deterministic
ascending order.

### K.7 Corrections carried forward into F2/F3 (binding amendments)

1. **Machine-required fuel requests:** a fuel request must name a machine;
   free-form diesel requests without machine allocation context are not part
   of the F2 request model.
2. **Direct full issue → FULFILLED:** when a policy-enabled direct issue
   dispenses the full approved/requested quantity atomically, the linked
   request transitions directly to FULFILLED — no separate acknowledgement
   step for an exactly matching full issue. Discrepancy acknowledgement only
   exists when acknowledged ≠ issued.
3. **External fills without site-stock issue:** supplier/vendor refuelling
   directly into a machine creates machine fuel records without any
   site-storage ledger movement — the F3 model must not require a storage
   issue for machine-received fuel.
4. **Nullable unavailable consumption:** consumption averages are `null`
   (unavailable) — never 0 and never silently estimated — whenever measured
   endpoints or valid hour deltas are missing.
5. **No double counting of opening fuel:** opening/onboarding fuel observed in
   a machine or storage is a baseline observation, never an inflow in
   consumption or stock-received aggregates.

### K.9 F2 as-built corrections and implementation decisions

_Recorded as F2 was implemented (migration `20270303000000_machine_fuel_f2`).
Where this part and earlier parts disagree, this part is correct for F2._

1. **No new operations seeded, no bundle bump.** Every F2 op key already
   existed in the catalogue from `20270207000000_machinery_phase1_catalogue`:
   request create/update/submit/cancel/view/review, the three decision ops
   (APPROVE / PARTIALLY_APPROVE / REJECT — `leadershipInheritable = FALSE`),
   ISSUE_RECORD, RECEIPT_CONFIRM, RETURN_RECORD, VOUCHER_PRINT, plus the
   pre-existing VARIANCE_REVIEW (disputes) and LEDGER_VIEW (histories).
   `MACHINERY_OPERATION_BUNDLE` stays at V8.
2. **Sequence keys added:** `MACHINE_FUEL_REQUEST` (codes `FR-#####`) and
   `MACHINE_FUEL_ISSUE` (`FI-#####`, reused as the voucher number) via
   `ALTER TYPE "SequenceEntityKey"` + schema enum update.
3. **Ledger rows link F2 aggregates** through new nullable FKs on
   `MachineFuelLedgerEntry` (`requestId`, `issueId`, `machineId`, `returnId`)
   — created domain row first, entry second, `ledgerEntryId` back-linked, all
   inside the one posting transaction. `REVERSIBLE_ENTRY_TYPES` extended with
   `ISSUE_MACHINE` (reversible only while ack = PENDING — a confirmed/disputed/
   waived fill can only return fuel physically, never via reversal) and both
   return kinds (while POSTED).
4. **Machine placement rule:** the machine must be diesel-compatible
   (`energyType ∈ {DIESEL, HYBRID}`) and either sited at the storage's site or
   covered by a live `MachineAllocation` — cross-site issues are rejected, not
   silently allowed.
5. **Direct issue** is policy-gated: `CompanyFuelSettings.directIssueEnabled`
   (default false → 403) **and** a mandatory `directIssueReason` (≥10 chars).
   It bypasses the request flow only, never stock/authority checks.
6. **Totalizer tolerance is configured, not invented:**
   `CompanyFuelSettings.totalizerToleranceLitres` — NULL means the
   closing−opening must equal the dispensed quantity exactly.
7. **Level observations** are stored as `{method, value}` with four honest
   methods (MEASURED_LITRES / GAUGE_LITRES / VISUAL_PERCENT / UNKNOWN); visual
   estimates are never coerced to litres. Measured/gauge observations are
   checked against `tankCapacityLitres`. Full-tank claims require an evidence
   document.
8. **Slip/voucher dedupe** is a partial unique index on
   `(companyId, machineId, slipVoucherNumber)`; a collision surfaces as 409
   `MACHINE_FUEL_DUPLICATE_DISPENSE` (the pg driver adapter reports the index
   name via `driverAdapterError.cause.constraint.index`, not `meta.target`).
9. **Acknowledgement states** PENDING → CONFIRMED | DISPUTED | WAIVED, once.
   Self-ack = caller's ACTIVE employee record is the fill's recipient/operator;
   otherwise `MACHINERY_FUEL_RECEIPT_CONFIRM` + `MANAGE` (witnessed path —
   account-less operators are never impersonated). WAIVED is witnessed-only.
   DISPUTED atomically opens a `MachineFuelDispute` (unique per issue) with a
   full resolve path: ADJUSTMENT_LINKED / REVERSAL_LINKED (to this issue's
   entry) / RETURN_LINKED / NO_STOCK_MOVEMENT (rationale ≥10 chars), decided
   by VARIANCE_REVIEW.
10. **Returns are real movements:** `MACHINE_RETURN` posts a
    `RETURN_FROM_MACHINE` inflow (machine required, diesel-check applied);
    `SUPPLIER_RETURN` posts a `RETURN_TO_SUPPLIER` outflow (stock-checked).
    `issueId` is an optional soft link that must reference a POSTED issue of
    the same storage/machine.
11. **New notification events** (`MACHINE_FUEL_REQUEST_*`, `_ISSUE_*`,
    `_DISPUTE_RESOLVED`, `_RETURN_RECORDED`) flow through the existing outbox;
    the `registerAccessRevalidator` loop now covers all five F2 aggregate
    types for live access revalidation.
12. **Filling never touches machine state:** status, readiness, custody, and
    safety holds are not read-modified anywhere in the dispense path (asserted
    by test).

### K.10 F3/F4 as-built corrections and implementation decisions

_Recorded as F3/F4 were implemented (migration
`20270304000000_machine_fuel_f3`). Where this part and earlier parts
disagree, this part is correct for F3/F4._

1. **Modules, not one file.** Consumption and reconciliation live in
   `consumption-service.ts` / `reconciliation-service.ts` /
   `consumption-routes.ts`; the F1/F2 posting core in `service.ts` is
   byte-stable apart from two hooks (recompute trigger, offline-sync stock
   check) and the WAIVED/dispute hardening from the F3 preflight. The small
   infrastructure helpers (idempotent replay, outbox, document validation,
   litre decimal discipline) are deliberately duplicated per module — the
   alternative (extracting shared helpers) would have meant touching the
   verified F1/F2 core for zero behavioral gain. The typecheck heap problem
   was measured and is structural: the generated Prisma client is ~845k
   lines of types driving ~18M instantiations; service file length is noise
   by comparison. `NODE_OPTIONS=--max-old-space-size=8192` is required for
   typecheck/lint regardless.
2. **No new operations seeded — the keys pre-existed.** Exactly like F2,
   `MACHINERY_FUEL_LEVEL_RECORD`, `MACHINERY_FUEL_CONSUMPTION_RECORD`, and
   `MACHINERY_FUEL_CONSUMPTION_REVIEW` were already in the catalogue from
   `20270207000000_machinery_phase1_catalogue`; the bundle stays at V8.
   Per the phase-1 catalogue design the review operations are
   leadership-inheritable (unchanged — altering that would retroactively
   change F2 dispute authority); separation of duties is instead enforced in
   the service: a principal cannot review a cycle they themselves computed.
   Reconciliation reuses existing keys: opening/retrying cases rides
   ISSUE_RECORD, resolving rides VARIANCE_REVIEW.
3. **Fill `sourceType`:** SITE_STORAGE (F2 default) | EXTERNAL_VENDOR |
   SUPPLIER | OPENING. External fills create no ledger movement and no
   storage debit; they carry vendor/reference text, recipient name text for
   account-less recipients, and the same level/meter/evidence payload as
   site fills. They feed consumption windows identically.
4. **Level observations** are independent first-class rows
   (`MachineFuelLevelObservation`) with method/value discipline identical
   to F2 fill levels, plus server-recorded vs user-reported time kept
   separate. Measured post-fill levels from site fills are also projected
   into observation rows so F2 evidence is endpoint-usable without
   double-entry.
5. **Consumption cycle math** (§K.7 binding): consumption = opening +
   additions − closing − measured non-engine removals. MEASURED_BALANCE
   requires litre-method endpoints; FULL_TO_FULL uses fill pairs as
   endpoints; ESTIMATED_OBSERVATION accepts gauge/visual endpoints and is
   labelled uncertain, never mixed into measured aggregates. Unknowns are
   null with explicit `unavailableReason` (NO_MEASURED_ENDPOINTS,
   ZERO_ENGINE_HOURS, IMPOSSIBLE_MEASUREMENT, NO_HOUR_EVIDENCE). Negative
   consumption is reported as IMPOSSIBLE_MEASUREMENT, never as a negative
   burn rate.
6. **Engine hours prefer hour-meter differences** across all in-window
   evidence (fills, observations, work-report revisions). Meter resets
   (`machineMeterResetEvents`) split segments instead of fabricating
   negative deltas; regressions without a recorded reset exclude the
   offending pair. The work-time fallback (merged, overlap-free allocation
   intervals — duplicate elapsed time is never double-counted) is gated on
   `CompanyFuelSettings.consumptionHourFallbackEnabled` and labelled
   estimate, not proven engine hours.
7. **Supersession:** cycles are immutable rows keyed by deterministic
   `(chainKey, revision)` — chainKey is machine+method+endpoint ids, so a
   recompute of the same window with late evidence produces the next
   revision of the same chain, never a duplicate parallel cycle. Prior
   revisions keep their input snapshot (`inputsJson`) byte-for-byte.
   Reviews of superseded revisions are rejected (409) — review the current
   revision.
8. **Recompute is durable (hardened):** every evidence mutation — issue
   posting, machine returns, external fills, observation recording, approved
   reversals, work-report hour-meter revisions, approved meter-reset
   decisions — writes a `MachineFuelRecomputeJob` inside the SAME
   transaction (dedupe key = machine + evidence timestamp). The posting
   never depends on synchronous calculation; a crash between commit and
   recompute is recovered by the leased `MachineFuelRecomputeWorker`
   (bounded batches, per-job exponential backoff, DEAD after 5 attempts,
   lease-expiry reclaim — an older job can never overwrite a newer revision
   because outputs are a pure function of current evidence and revisions
   only grow). Freshness/failure status is visible on
   `consumption-summary.recompute`.
9. **Review workflow:** `MACHINERY_FUEL_CONSUMPTION_REVIEW` authority,
   mandatory substantive note, outcomes REVIEWED | VARIANCE_FLAGGED.
   Variance is a review request, not an accusation — notification wording
   says so.
10. **Aggregation** (`consumption-summary`) accepts only non-overlapping,
    non-superseded cycles with known consumption; windows overlapping an
    accepted cycle are skipped rather than double-counted. Rate = total
    litres ÷ total qualifying hours; cycles with zero/null hours contribute
    litres but no hours.
11. **Offline reconciliation (F4):** `offlineCaptured: true` on issue
    posting raises 409 `MACHINE_FUEL_OFFLINE_SYNC_STOCK_SHORT` instead of
    the plain insufficient-stock error so the client can open a case.
    Cases carry the exact original payload + evidence; retry re-executes
    the genuine posting path (never a stock invention); success resolves
    POSTED_ISSUE automatically. Manual resolutions: ADJUSTMENT_RECONCILED
    (validated against an APPROVED adjustment for the right storage/company)
    or NO_LONGER_REQUIRED (rationale ≥20 chars). No path creates stock.
12. **F3 preflight hardening applied to F2:** WAIVED acknowledgement now
    requires the `ackWaiverEnabled` settings flag (default off) plus a
    mandatory reason and emits the honest `MACHINE_FUEL_ISSUE_ACK_WAIVED`
    event instead of masquerading as confirmation; dispute-resolution links
    validate company/storage/machine/issue binding and exact quantities.
13. **Worker verification (F4)** — see docs/MACHINE-FUEL-F3-API.md §4 for
    the exact bounded/recovery/backoff/dead-letter/dedupe/fairness
    properties confirmed against the notification relay and fuel reminder
    worker implementations.

### K.8 Low-stock alert decisions (as built)

One durable OPEN episode per storage. Opening condition `balance ≤ threshold`;
resolution only at `balance ≥ recovery` (recovery ≥ threshold, defaulting to
it). Threshold edits re-evaluate inside the settings transaction. Disabling
alerts freezes evaluation without falsifying episode state. Reminders: per-
storage cadence (5 min–7 days) and cap (0–100), driven by the fuel alert
worker; retry dedupe by deterministic event keys. Recipients live-resolved:
currently authorized PI/PD + responsible machinery staff, actor excluded;
delivery revalidates access. Email only under `lowStockEmailEnabled`.

### K.11 Acceptance-hardening pass (as built)

Post-verification hardening on top of K.10, driven by the focused acceptance
review. Migration `20270305000000_machine_fuel_hardening` carries the schema.

1. **Durable recompute (item 8 above superseded the fire-and-forget hook):**
   `MachineFuelRecomputeJob` rows are written atomically inside every
   triggering evidence transaction — issue posting, machine returns,
   external fills, observations, approved reversals (service.ts), work-report
   hour-meter revisions and approved meter-reset decisions
   (work-report-service.ts). `MachineFuelRecomputeWorker` drains them with
   leased claims (default 15 s tick, batch 20, 5 min lease), per-job
   exponential backoff, `DEAD` after 5 attempts, and lease-expiry reclaim.
   Posting commits never wait for calculation. Because every recompute
   derives from current committed evidence and writes a NEW revision, an
   older job can never overwrite newer state; concurrent jobs on one chain
   collide on `@@unique([chainKey, revision])` and converge on retry.
   `consumption-summary.recompute` exposes pending/dead counts +
   `lastDeadError` — staleness is visible, not implied.
2. **Reconciliation retry leases:** an in-flight retry holds the case in
   `RETRYING` (new CHECK value) with `retryInFlightOrdinal` +
   `retryLeaseUntil`. Concurrent resolve/retry during the slot → 409; lease
   expiry reclaims the case to `OPEN` on the next read or retry. Every
   attempt posts under the per-case key `recon-{caseId}` — a crash between
   the posting commit and the case bookkeeping replays the original issue
   instead of double-debiting (verified by test).
3. **ADJUSTMENT_RECONCILED binding hardened:** the linked adjustment must be
   APPROVED, at the case's storage, `kind = LOSS`, `quantityLitres` exactly
   equal to the case quantity; a partial unique index on
   `(companyId, linkedAdjustmentId)` enforces one physical event per
   correction. The adjustment books stock-side truth only — it never
   fabricates a machine fill/issue. NO_LONGER_REQUIRED keeps the declared
   payload + retry history.
4. **Fairness fixes:** the low-stock due scan now orders deterministically
   `(nextReminderAt, id)` and defers un-progressable episodes (alerts
   disabled, budget exhausted → unscheduled, per-episode failure → deferred
   to next cadence) so dead rows cannot squat on the bounded `take: 100`
   head. The recompute worker's due scan is likewise ordered and rotates
   failures via `nextAttemptAt` backoff.
5. **Aggregation honesty:** `consumption-summary` never blends methods —
   mixed sets return null headline totals plus per-method aggregates in
   `byMethod`; the `method` filter scopes to one method.
6. **Test-environment determinism:** the app's auto-started fuel workers are
   gated off under `NODE_ENV=test`; suites drive `tick()` explicitly so
   worker passes never race a serializable API transaction.
7. **Bug found by the new suite:** the hardening migration originally
   missed widening `MachineFuelReconciliationCase_status_check` for
   `RETRYING` — every retry would have failed on the constraint in
   production. Fixed in the same migration file before it ever deployed.

### K.12 Second acceptance-hardening pass (as built)

Follow-up fixes verified by the expanded `machine-fuel-f3.test.ts` suite
(now 47 tests):

1. **Complete affected-cycle sweep:** a recompute job now sweeps every
   matching chain tip in a bounded cursor-paginated pass inside its own
   transaction — no per-job truncation and no dependence on follow-on
   evidence. Verified with six overlapping affected cycles.
2. **Runaway-revision bug found and fixed:** the original sweep predicate
   also matched the NEW tips it had just written (non-superseded rows
   containing the evidence timestamp), causing infinite re-supersession
   (chains of 40+ revisions). `computeCycleInTx` now compares the recomputed
   `inputsHash` with the tip's and skips the write when identical —
   identical-input recomputes are honest no-ops.
3. **Dedupe never loses changes:** `enqueueFuelRecompute` upserts —
   enqueueing onto a `DONE`/in-flight job resets it to `PENDING` and bumps a
   durable generation; `tick()` completes a job only when the claimed
   generation/lease still matches, so an in-flight reset is reprocessed
   rather than clobbered. Covers correction-after-completion and
   mutation-during-flight.
4. **Transaction/version coordination:** recomputation locks the chain tip
   `SELECT ... FOR UPDATE` inside a serializable transaction — a stale read
   loses the commit race on the lock/SSI conflict, retries, and re-reads the
   newest tip; `@@unique([chainKey, revision])` backstops any residual race.
5. **Bounded whole-transaction retry:** `runFuelTx` (fuel/tx-retry.ts)
   wraps all fuel mutation transactions — issue posting, returns, external
   fills, observations, reviews, recompute, reconciliation open/retry/
   resolve — three attempts on `40001`/`40P01`/`55P03`/`P2034` (including
   driver-adapter-wrapped SQLSTATEs), then
   `409 MACHINE_FUEL_TRANSIENT_TX_CONFLICT`. Validation/authorization
   errors propagate immediately; exactly-once is preserved because only
   whole transactions are retried.
