# Machine Allocation Operational Lifecycle — M4 API Guide

**Milestone M4 — custody, use, and return.** A confirmed `RESERVED`
reservation can now travel the full operational lifecycle: handover →
actual work start → work finish → return submission → authorized return
confirmation. Return-without-start, operator assign/reassign/end, extension
proposals and decisions, pre-handover rescheduling, early release, and
no-show are all supported.

Review/decision/reservation APIs are in
[`MACHINE-REVIEW-ALLOCATION-API.md`](./MACHINE-REVIEW-ALLOCATION-API.md);
requester create/edit/submit is in
[`MACHINE-REQUEST-API.md`](./MACHINE-REQUEST-API.md). M4 adds **no schema
migration** — the M1 columns carry the whole lifecycle.

---

## 1. State & custody contract

```
                 handover         start          finish
RESERVED ───────────────────▶ HANDED_OVER ──▶ IN_USE ──▶ IN_USE (workFinishedAt set)
   │                             │                 │
   │                             │  return         │  return
   │                             ▼                 ▼
   │                        HANDED_OVER/IN_USE (returnedAt set — custody STILL open)
   │                             │                 │
   │                             │  return-confirm │
   │                             ▼                 ▼
   │                            COMPLETED ◀────────┘
   │
   ├──release──▶ RELEASED         (RESERVED only — pre-custody)
   ├──no-show──▶ NO_SHOW          (RESERVED only)
   └──cancel───▶ CANCELLED        (RESERVED only)
```

**Custody** = `status ∈ {HANDED_OVER, IN_USE}`. The DB partial unique
indexes (`machine_one_open_custody`, `operator_one_open_custody`) cover
exactly those statuses — return submission sets `returnedAt` but does **not**
leave custody; only `returnConfirmedAt` (→ `COMPLETED`) releases it.
`workFinishedAt` ends *recorded work*, never custody.

| Field | Set by | Meaning |
|---|---|---|
| `handoverAt` | handover | server recording time of custody transfer |
| `handoverByPrincipalId` / `handoverToEmployeeId` | handover | who released it / who received it |
| `workStartedAt` | start | explicit first-use truth — never inferred from handover/approval/schedule |
| `workFinishedAt` | work-finish | reported end of work (custody continues) |
| `returnedAt` | return | return submitted — awaiting Machinery confirmation |
| `returnedByPrincipalId` | return | submitter — used for confirmer separation |
| `returnConfirmedAt` | return-confirm | authorized custody release |
| `actualReleaseAt` | confirm/release/no-show | when the machine actually became free |
| `requestedEndAtExtension` | extension-request | the pending proposed end (preserves history) |
| `noShowAt` | no-show | lapsed reservation marked unclaimed |

User-reported event time (`effectiveAt` on operator changeover, requested
extensions) is stored on the event/payload; all `*At` row columns are
**server recording time**. The two stay distinguishable in the history
stream.

Derived flags on every allocation read: `custodyOpen`,
`workFinishedPendingReturn`, `returnPendingConfirmation`, `overdue`,
`operatorPending`, `expectedReleaseAt` (null while custody is open — the
release is unknown, never advertised as "free because the interval ended").

---

## 2. Authority model

Route gate: `MACHINERY_REQUEST_PORTAL`. The service then enforces live on
every call:

1. Caller is an **ACTIVE employee** of the tenant.
2. Required operation effective at the **routed Machinery department**
   (machinery-side actions) **or** at the requesting department where the
   action is legitimately requester-side (start, work-finish, return
   submission, extension request) — a responsible engineer can record field
   truth without the full Machinery bundle.
3. API-permission site coverage intersects the allocation site.
4. Separation of duties: return confirmer ≠ return submitter
   (`SELF_DECISION_DENIED`); requester can never confirm; extension decider
   ≠ proposer and ≠ requester.

| Endpoint | Operation (dept evaluated) | Notes |
|---|---|---|
| `GET /machinery-allocations[?filters]` | `MACHINERY_ALLOCATION_VIEW` at machinery **or** requesting dept | safe summary rows |
| `GET …/:id`, `…/:id/history` | same | event stream |
| `POST …/:id/handover` | `MACHINERY_ARRIVAL_CONFIRM` at machinery dept | custody opens |
| `POST …/:id/start` | `MACHINERY_OPERATION_START` at machinery **or** requesting dept | first use |
| `POST …/:id/work-finish` | `MACHINERY_OPERATION_PROGRESS_RECORD` at either dept | ends work only |
| `POST …/:id/return` | `MACHINERY_OPERATION_CLOSE` at either dept | custody stays open |
| `POST …/:id/return-confirm` | `MACHINERY_OPERATION_CLOSE` at **machinery** dept | releases custody; submitter/requester can't self-confirm |
| `POST …/:id/cancel` | `MACHINERY_ALLOCATION_CANCEL` at machinery dept | `RESERVED` only → 409 `ALLOCATION_IN_CUSTODY` after handover |
| `POST …/:id/release` | `MACHINERY_ALLOCATION_CANCEL` at machinery dept | `RESERVED` → `RELEASED`, request → `CANCELLED` |
| `POST …/:id/no-show` | `MACHINERY_ALLOCATION_CANCEL` at machinery dept | `RESERVED` → `NO_SHOW` |
| `POST …/:id/extension-request` | `MACHINERY_OPERATION_EXTENSION_REQUEST` at either dept | propose new end + reason |
| `POST …/:id/extension-decide` | `MACHINERY_OPERATION_EXTENSION_APPROVE` / `_REJECT` at machinery dept | non-leadership-inheritable per catalogue |
| `POST …/:id/reschedule` | `MACHINERY_SCHEDULE_ADJUST` at machinery dept | `RESERVED` only |
| `POST …/:id/operator` | `MACHINERY_OPERATOR_ASSIGN` / `_REASSIGN` / `_ASSIGNMENT_END` at machinery dept | never moves physical custody |

Assignment alone grants no operations and proves no competency — the
operator is re-evaluated through the real `OPERATOR` competency model on
assign, reassign, handover, and start.

---

## 3. Endpoint contracts

Every mutation body carries `expectedVersion` + `idempotencyKey`. All
timestamps are ISO-8601 UTC; `effectiveAt`/extension times are
user-reported. Remarks ≥10 chars where marked.

### `POST /machinery-allocations/:id/handover` — RESERVED → HANDED_OVER

```json
{
  "expectedVersion": 1,
  "idempotencyKey": "ho-001",
  "handoverToEmployeeId": "uuid — optional; defaults to responsible/requester employee",
  "reportedHandoverAt": "optional user-reported event time",
  "location": { "siteId": "uuid", "projectId": "uuid", "zone": "Yard A", "landmark": "Gate 2", "geo": { "lat": 0, "lng": 0 }, "notes": "…" },
  "conditionObservations": "clean, no visible damage",
  "notes": "keys handed over at gate 2",
  "photoDocumentIds": ["uuid", "…"]
}
```

Evaluated inside one transaction (machine row `FOR UPDATE`, same lock path
as M3 acceptance and safety-hold writes): timing policy — `now ≥
effectiveStartAt − handoverGraceMinutes` (`MachineBookingSettings`,
default 0); no other open custody on the machine; recipient is ACTIVE and a
member of the requesting or machinery dept or named on the request;
`REQUIRED_UNASSIGNED` → `409 OPERATOR_REQUIRED_UNASSIGNED`; assigned
operator competency + validity through the reserved end; **live B3
readiness** ∈ {READY, READY_WITH_ADVISORY} + no open maintenance episodes;
photo docs AVAILABLE and site-scoped.

Errors: `422` (validation — not yet due, bad recipient), `409`
`OPERATOR_REQUIRED_UNASSIGNED` / `PREVIOUS_ALLOCATION_IN_CUSTODY` /
`MACHINE_IN_CUSTODY` / `OPERATOR_IN_CUSTODY` / `MACHINE_NOT_READY` /
`EVIDENCE_EXPIRES_IN_WINDOW` / `ALLOCATION_NOT_RESERVED`, `409`
`MACHINERY_IDEMPOTENCY_CONFLICT` (same key, different payload), `403`
(scope/op denial), `404`.

### `POST …/:id/start` — HANDED_OVER → IN_USE

Body: `expectedVersion`, `idempotencyKey`, optional `reportedAt`,
`operatorEmployeeId` (may pin the acting operator), `location`, `notes`,
`photoDocumentIds`. Re-runs live readiness — a safety hold landing *after*
handover still blocks start (`409 MACHINE_NOT_READY`). Explicit always;
handover alone never implies use.

### `POST …/:id/work-finish` — records completion, keeps custody

Body: `expectedVersion`, `idempotencyKey`, optional `reportedAt`,
`description` (≥5 chars), `workQuantity` + `workQuantityUnit` (a known unit
string), `location`, `remarks`, `photoDocumentIds`. Status stays `IN_USE`;
`workFinishedPendingReturn` flips true. **Readiness failure does not block
this** — recording finish/defects is always allowed while in custody.

### `POST …/:id/return` — submits the return, custody still open

Body: `expectedVersion`, `idempotencyKey`, optional `reportedAt`,
`returnLocation`, `conditionObservations`, `remarks`, `photoDocumentIds`,
and optional `damage`:

```json
"damage": {
  "severity": "MINOR|MODERATE|MAJOR|CRITICAL",
  "description": "boom arm cracked at the pin joint",
  "itemKey": "boom-arm",
  "immediateAction": "machine grounded pending inspection",
  "photoDocumentIds": ["uuid"]
}
```

`CRITICAL` damage creates the `MachineDamageReport` **and** the provisional
`AUTOMATIC_CRITICAL_FINDING` safety hold in the same transaction — the
existing defect ledger, not a second one. A second submission → `409
RETURN_ALREADY_SUBMITTED`. Sets `returnedAt` + `returnedByPrincipalId`;
status remains the custody status; `returnPendingConfirmation` = true.

### `POST …/:id/return-confirm` — HANDED_OVER/IN_USE (+submitted) → COMPLETED

Body: `expectedVersion`, `idempotencyKey`, optional `conditionObservations`,
`remarks`, `photoDocumentIds`. Machinery-side only; `returnedAt` must be
set (`409 RETURN_NOT_SUBMITTED`); confirmer ≠ submitter and ≠ requester
(`403 SELF_DECISION_DENIED`). Sets `returnConfirmedAt` + `actualReleaseAt`;
custody closes. Does **not** release safety holds or close maintenance —
availability afterward derives from live state.

### `POST …/:id/release` / `…/:id/no-show` — pre-custody terminals

`RESERVED` only. `{expectedVersion, idempotencyKey, reason≥10}`. Releases
the reservation and cancels the underlying request atomically; sets
`actualReleaseAt` / `noShowAt`.

### `POST …/:id/extension-request` — propose a new end

Body: `expectedVersion`, `idempotencyKey`, `requestedEndAt` (> current
`reservedEndAt`), `reason` ≥10. Sets `requestedEndAtExtension`; emits
`EXTENSION_REQUESTED`. Works from `RESERVED` and custody states (an
in-use allocation may request more time). A pending proposal blocks a
second one — `409 EXTENSION_ALREADY_PENDING`.

### `POST …/:id/extension-decide` — approve/reject

Body: `expectedVersion`, `idempotencyKey`, `decision: "APPROVED"|"REJECTED"`,
`reason` (≥10 when rejecting), optional `approvedEndAt` (≤ proposed end).
Machinery dept; decider ≠ proposer and ≠ requester. APPROVED re-checks
machine/operator conflicts on the extended effective range via the GiST
exclusion — a lost slot → `409 MACHINE_SLOT_CONFLICT`, the reservation is
untouched and the pending proposal is cleared. REJECTED leaves the range
exactly as-is; an overdue allocation stays in custody either way. `409
NO_EXTENSION_PENDING` when nothing is pending.

### `POST …/:id/reschedule` — RESERVED only

Body: `expectedVersion`, `idempotencyKey`, `newStartAt`, `newEndAt`,
`reason` ≥10. Revalidates requester membership, machine state/suitability,
readiness, operator eligibility, and slot conflicts on the new buffered
range. Original times are preserved on the `RESCHEDULED` event. Any
post-`RESERVED` status → `409`.

### `POST …/:id/operator` — assign / reassign / end

Body: `expectedVersion`, `idempotencyKey`, `action: "ASSIGN"|"REASSIGN"|"END"`,
`operatorEmployeeId` (ASSIGN/REASSIGN), `effectiveAt` + `reason` (**required**
while custody is open — an in-use changeover needs explicit attribution),
`remarks`. Target is re-evaluated: ACTIVE employee, live `OPERATOR`
competency for this machine, qualification validity through the horizon,
no open custody elsewhere (`409 OPERATOR_IN_CUSTODY`), no planned overlap
(`409 OPERATOR_SLOT_CONFLICT`). END of a required operator while in custody
→ `409 OPERATOR_REQUIRED_IN_CUSTODY`. Events preserve
`previousOperatorEmployeeId`/`newOperatorEmployeeId`; physical custody
(`handoverToEmployeeId`) is never implied by the operator field.

### `GET` surfaces

- `GET /machinery-allocations?siteId&machineId&status&departmentId&from&to&cursor&limit`
  — keyset-paginated, safe summaries.
- `GET /machinery-allocations/:id` — detail incl. derived flags + request link.
- `GET /machinery-allocations/:id/history` — full `MachineAllocationEvent`
  stream in order.

---

## 4. Concurrency & idempotency

- **`expectedVersion` + guarded `updateMany`** on every transition — the
  loser's 409 is `VERSION_CONFLICT`/state-code, never a partial write.
- **Durable per-command receipts**: every event stores
  `commandKey: "<cmd>:<idempotencyKey>"` + `commandFingerprint` (business
  payload only — `expectedVersion`/`idempotencyKey` are transport metadata).
  A retry of an *earlier* command after later transitions is recognized and
  returns `{replayed: true}` with the current row; the same key with a
  different payload → `409 MACHINERY_IDEMPOTENCY_CONFLICT`. One
  "last decision key" is never enough — the receipt lives on the event, so
  any completed command is replayable forever.
- **Two racing mutations** serialize on the machine-row `FOR UPDATE` lock
  (identical path to M3 acceptance and safety-hold writes); the GiST
  exclusion constraints remain the final arbiter for slot/operator overlap
  and the partial unique indexes for custody.
- **Constraint errors map after rollback**: `23P01` →
  `MACHINE_SLOT_CONFLICT`/`OPERATOR_SLOT_CONFLICT` (payload only
  `{conflictingAllocationCode, from, to}`); `23505` →
  `MACHINE_IN_CUSTODY`/`OPERATOR_IN_CUSTODY`.
- A failed mutation leaves **zero** partial state — guard, events, audit,
  and outbox commit or roll back together.

---

## 5. Availability (M1 projections, lifecycle truth)

`GET /machines/availability` reflects actual state, not the schedule:

| Condition | `availabilityNow` |
|---|---|
| custody open, `effectiveEndAt` passed | `LATE_RETURN` |
| `returnedAt` set, unconfirmed | `AWAITING_RETURN_CONFIRM` (flag `AWAITING_RETURN_CONFIRMATION`) |
| `workFinishedAt` set, custody open | `IN_USE` + `WORK_FINISHED_PENDING_RETURN` flag |
| handed over, not started | `HANDED_OVER` |
| started | `IN_USE` |
| planned `RESERVED` overlapping now | `RESERVED_NOW` |
| holds/episodes/readiness as before | unchanged (readiness, holds, maintenance stay independent) |

`expectedReleaseAt` is `null` while custody is open — a machine is never
advertised free because its planned interval ended.

## 6. Notifications

Every transition emits through the transactional outbox —
`MACHINE_ALLOCATION_HANDED_OVER / WORK_STARTED / WORK_FINISHED /
RETURN_SUBMITTED / RETURN_CONFIRMED / RELEASED / NO_SHOW /
OPERATOR_ASSIGNED|REASSIGNED|UNASSIGNED / EXTENSION_REQUESTED /
EXTENSION_DECIDED / RESCHEDULED`, plus safe `MACHINE_AVAILABILITY_CHANGED`
refresh hints (`{machineId, siteId, appPath}` only). Recipients are
resolved live (requesting + machinery dept members/leadership, requester),
the actor is excluded, and delivery failure never rolls back the committed
transition. Email policy unchanged from M3 — custody events are in-app +
realtime only.

---

## 7. Error catalogue

| Code | When |
|---|---|
| `ALLOCATION_NOT_RESERVED` / `_NOT_IN_CUSTODY` | wrong source state |
| `PREVIOUS_ALLOCATION_IN_CUSTODY` | another allocation holds the machine's open custody |
| `MACHINE_IN_CUSTODY` / `OPERATOR_IN_CUSTODY` | custody unique index / explicit check |
| `OPERATOR_REQUIRED_UNASSIGNED` | handover with `operatorRequired` and no operator |
| `OPERATOR_NOT_QUALIFIED` | competency evaluate ≠ VERIFIED |
| `OPERATOR_REQUIRED_IN_CUSTODY` | END of required operator during custody |
| `MACHINE_NOT_READY` | live readiness ∉ READY/READY_WITH_ADVISORY or open episode |
| `EVIDENCE_EXPIRES_IN_WINDOW` | operator qualification/doc expires inside the interval |
| `RETURN_NOT_SUBMITTED` / `RETURN_ALREADY_SUBMITTED` | confirm order / duplicate submit |
| `SELF_DECISION_DENIED` | confirmer= submitter/requester, decider=proposer |
| `EXTENSION_ALREADY_PENDING` / `NO_EXTENSION_PENDING` | proposal lifecycle |
| `MACHINE_SLOT_CONFLICT` / `OPERATOR_SLOT_CONFLICT` | exclusion violation on extend/reschedule/assign |
| `MACHINERY_IDEMPOTENCY_CONFLICT` | key reused with changed payload |
| `VERSION_CONFLICT` | stale `expectedVersion` |
| `ALLOCATION_IN_CUSTODY` | cancel/reschedule attempted after custody opened |

---

## 8. End-to-end journey

Engineering receives the excavator, the assigned operator starts work,
requests an extension, finishes, reports return condition, and Machinery
confirms receipt — the next booking becomes usable only when custody is
released and live readiness permits it:

```
POST /machinery-requests                  → DRAFT           (requester)
POST …/:id/submit                          → SUBMITTED
POST …/:id/accept                          → ACCEPTED + RESERVED allocation AL-00042
POST /machinery-allocations/AL-00042/handover        → HANDED_OVER  (custody opens)
POST …/AL-00042/operator {ASSIGN, opId}              → operator bound (if required)
POST …/AL-00042/start                               → IN_USE (explicit first use)
POST …/AL-00042/extension-request {requestedEndAt}  → pending extension
POST …/AL-00042/extension-decide {APPROVED}          → reservedEndAt extended
POST …/AL-00042/work-finish {description, qty}      → IN_USE, work ended
POST …/AL-00042/return {condition, damage?}          → returnedAt set, custody OPEN
POST …/AL-00042/return-confirm                       → COMPLETED (custody released)
```

Between handover and confirm, the machine shows `HANDED_OVER`/`IN_USE`/
`LATE_RETURN`/`AWAITING_RETURN_CONFIRM` on availability and blocks the next
handover outright — `PREVIOUS_ALLOCATION_IN_CUSTODY`.

---

## 9. Deferred to M5

Automatic workers only — no new lifecycle verbs: no-show sweeps that mark
lapsed `RESERVED` rows, late-return flagging sweeps (`lateReturnFlaggedAt`
exists), return-reminder notifications, and custody-oversight dashboards.
Every read API already reports overdue/custody truth today; M5 automates
the nagging, not the semantics.
