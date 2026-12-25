# Machine Booking — Complete End-to-End API Journey

This document walks the **entire booking flow** as one continuous story —
from a site engineer discovering a free excavator, through Machinery
department review and reservation, to physical handover, work, return, and
custody release. Every step shows the exact request, a realistic response,
who can call it, and what just changed.

The people in this story:

| Actor | Role | Department | Key abilities used |
|---|---|---|---|
| **Ravi** — Site Engineer | `MACHINERY_REQUESTER` at Site A | Site Engineering (Site A) | browse availability, create/submit/track requests, record start/finish/return, request extensions |

> `MACHINERY_REQUESTER` is a **role, not a department** — any non-Machinery
> department member (SAFETY, STORE, QUALITY, HR, PROCUREMENT, ENGINEERING,
> CUSTOM) holds it wherever the requester op keys are seeded at their
> department. Only the review/decision/custody bundle is category-gated to
> `MACHINERY` departments. The engineer here is just the example.
| **Meena** — Machinery Staff | `MACHINERY_STAFF` at Site A | Machinery (Site A) | review inbox, decide requests, handover, confirm returns, decide extensions, manage operators |
| **Suresh** — Machinery Supervisor | `MACHINERY_STAFF` at Site A | Machinery (Site A) | second machinery actor — needed where the same person cannot decide their own action |
| **Karan** — certified Operator | `EMPLOYEE` | — | assigned to run the machine (no portal ops needed) |

Common headers on **every** call:

```http
Authorization: Bearer <accessToken from POST /api/v1/auth/login>
x-company-id: <company UUID>
Content-Type: application/json
```

IDs below are illustrative UUIDs.

---

## Stage 0 — The engineer looks for a machine

### `GET /machines/availability`

Every department with the `MACHINERY_REQUEST_PORTAL` permission can see
what the fleet looks like — filtered by site, project, category, ownership,
condition, free-text, or a time window.

```http
GET /api/v1/machines/availability?siteId=site-a-uuid&categoryId=excavator-cat-uuid&availableOnly=true&from=2026-01-05T00:00:00Z&to=2026-01-05T10:00:00Z
```

```json
{
  "items": [
    {
      "machine": {
        "id": "mch-exc-42",
        "code": "EXC-042",
        "name": "CAT 320 Excavator",
        "siteId": "site-a-uuid",
        "categoryId": "excavator-cat-uuid",
        "capacityValue": 20,
        "capacityUnit": "TON"
      },
      "availabilityNow": "AVAILABLE",
      "flags": [],
      "expectedReleaseAt": null
    },
    {
      "machine": { "id": "mch-exc-07", "code": "EXC-007", "name": "Komatsu PC210" },
      "availabilityNow": "RESERVED_NOW",
      "flags": [],
      "expectedReleaseAt": "2026-01-05T14:00:00Z"
    }
  ],
  "nextCursor": null
}
```

`availabilityNow` is **live truth**, not a schedule guess:
`AVAILABLE`, `RESERVED_NOW`, `HANDED_OVER`, `IN_USE`,
`AWAITING_RETURN_CONFIRM`, `LATE_RETURN`, `SAFETY_HOLD`, `IN_GARAGE`,
`NOT_READY`, `UNAVAILABLE`. `expectedReleaseAt` is `null` while custody is
open — a machine is never advertised free because its planned interval
ended.

### `GET /machines/:id/availability` and `GET /machines/:id/schedule`

Before booking, the engineer opens the machine's own timeline:

```http
GET /api/v1/machines/mch-exc-42/availability?from=2026-01-05T00:00:00Z&to=2026-01-07T00:00:00Z
```

```json
{
  "machine": { "id": "mch-exc-42", "code": "EXC-042", "name": "CAT 320 Excavator" },
  "availabilityNow": "AVAILABLE",
  "windows": [
    { "from": "2026-01-06T02:00:00Z", "to": "2026-01-06T10:00:00Z", "kind": "RESERVED", "label": "reserved" }
  ],
  "flags": []
}
```

```http
GET /api/v1/machines/mch-exc-42/schedule?from=2026-01-05T00:00:00Z&to=2026-01-10T00:00:00Z
```

The schedule endpoint returns a paginated feed of everything affecting the
machine — reservations, inspection tasks, maintenance episodes, holds.

> **Rule of thumb:** departments *see* machines through availability —
> they never need the Machinery register's internal detail to book.

---

## Stage 1 — The engineer books (M2)

### Step 1 — Create the request draft

```http
POST /api/v1/machinery-requests
```

```json
{
  "siteId": "site-a-uuid",
  "requestingDepartmentId": "dept-eng-a-uuid",
  "selectionMode": "MACHINE",
  "machineId": "mch-exc-42",
  "workTitle": "Lift precast panels — Block C",
  "workDescription": "Setting 12 precast wall panels on level 2.",
  "purpose": "LIFTING",
  "purposeDetails": "Panels up to 4.2 t each",
  "requestedStartAt": "2026-01-05T06:00:00Z",
  "requestedEndAt": "2026-01-05T14:00:00Z",
  "estimatedProductiveMinutes": 360,
  "workZone": "Zone C",
  "workBlock": "Block C2",
  "workLandmark": "next to tower crane TC-1",
  "workQuantity": 12,
  "workQuantityUnit": "panels",
  "capacityRequirement": { "capacityValue": 20, "capacityUnit": "TON" },
  "operatorRequired": true,
  "responsibleEmployeeId": "emp-ravi-uuid",
  "supervisorEmployeeId": "emp-super-uuid",
  "priority": "NORMAL",
  "justification": "Panel erection is on the critical path this week.",
  "remarks": "Prefer morning handover.",
  "idempotencyKey": "ravi-booking-0001"
}
```

**Field notes**

- `selectionMode: "MACHINE"` picks a specific machine; `"CATEGORY"` asks
  Machinery to pick any suitable machine in a category (then `categoryId`
  is required and `machineId` must be absent).
- `requestedStartAt`/`requestedEndAt` are ISO-8601 UTC — the server adds
  configured buffers around them.
- `operatorRequired: true` tells Machinery a qualified operator must be
  assigned — without one the machine cannot be handed over later.
- `capacityRequirement` / `attachmentRequirement` constrain machine
  suitability — acceptance fails if the chosen machine can't meet them.
- `attachmentDocumentIds` attaches method statements / lifting plans
  (AVAILABLE documents scoped to the site, max 10).
- `idempotencyKey` makes the create retry-safe: a retry with the **same
  payload** returns the same request (`replayed: true`); a changed payload
  under the same key → `409 MACHINERY_IDEMPOTENCY_CONFLICT`.

**Response `201`**

```json
{
  "id": "req-9f01-uuid",
  "code": "MR-00042",
  "status": "DRAFT",
  "version": 1,
  "siteId": "site-a-uuid",
  "requestingDepartmentId": "dept-eng-a-uuid",
  "machineryDepartmentId": null,
  "selectionMode": "MACHINE",
  "machineId": "mch-exc-42",
  "categoryId": null,
  "workTitle": "Lift precast panels — Block C",
  "purpose": "LIFTING",
  "requestedStartAt": "2026-01-05T06:00:00Z",
  "requestedEndAt": "2026-01-05T14:00:00Z",
  "operatorRequired": true,
  "priority": "NORMAL",
  "submittedAt": null,
  "decidedMachineId": null,
  "decidedStartAt": null,
  "decidedEndAt": null,
  "createdAt": "2026-01-02T09:12:31Z",
  "updatedAt": "2026-01-02T09:12:31Z",
  "replayed": false,
  "site": { "id": "site-a-uuid", "code": "SA", "name": "Site A" },
  "requestingDepartment": { "id": "dept-eng-a-uuid", "code": "ENG-A", "name": "Site Engineering" },
  "machine": { "id": "mch-exc-42", "code": "EXC-042", "name": "CAT 320 Excavator", "siteId": "site-a-uuid" },
  "requester": { "id": "emp-ravi-uuid", "employeeCode": "ENG-114", "displayName": "Ravi Kumar" }
}
```

The draft reserves **nothing** — the machine is still visible as free to
everyone.

### Step 2 — Edit the draft (optional, DRAFT only)

```http
PATCH /api/v1/machinery-requests/req-9f01-uuid
```

```json
{ "expectedVersion": 1, "workZone": "Zone C — east wing", "priority": "HIGH" }
```

PATCH semantics: omitted field = unchanged, `null` = clear, value = set.
After submit the request is immutable — changes then go through the review
flow (clarification / alternative), never by editing.

### Step 3 — Submit to the Machinery queue

```http
POST /api/v1/machinery-requests/req-9f01-uuid/submit
```

```json
{ "expectedVersion": 2 }
```

**Response `200`** — `status: "SUBMITTED"`, `submittedAt` set,
`machineryDepartmentId` resolved (for `MACHINE` mode it follows the
machine's owning Machinery dept; for `CATEGORY` mode the requester may
name it or the site default applies).

`GET /api/v1/machinery-requests?status=SUBMITTED&siteId=site-a-uuid` lets
the requester track their own queue; `GET …/:id` and `GET …/:id/history`
give detail and the full event stream.

### The requester-side request lifecycle

```
DRAFT ──submit──▶ SUBMITTED ──▶ UNDER_REVIEW ──accept──▶ ACCEPTED (+RESERVED allocation)
                    │              │  ▲                      │
                    ├─hold─▶ ON_HOLD ─resume─┘               │ cancel
                    ├─clarification─▶ CLARIFICATION_REQUIRED ─respond─▶ UNDER_REVIEW
                    ├─alternative─▶ ALTERNATIVE_PROPOSED ─consent─▶ ACCEPTED / UNDER_REVIEW
                    └─reject─▶ REJECTED
                 CANCELLED (from DRAFT … ACCEPTED, reason ≥10 chars after submit)
```

---

## Stage 2 — Machinery reviews (M3)

### Step 4 — Open the Machinery inbox

```http
GET /api/v1/machinery-requests/inbox?departmentId=dept-mach-a-uuid&status=SUBMITTED&siteId=site-a-uuid&limit=50
```

Filters available: `departmentId`, `siteId`, `projectId`, `status`,
`priority`, `machineId`, `categoryId`, `submittedFrom/To`,
`requestedFrom/To`, plus `cursor`/`limit` keyset pagination
(`submittedAt, id` ascending — stable order, drafts never appear).

```json
{
  "items": [
    {
      "id": "req-9f01-uuid",
      "code": "MR-00042",
      "status": "SUBMITTED",
      "priority": "HIGH",
      "workTitle": "Lift precast panels — Block C",
      "machineId": "mch-exc-42",
      "requestedStartAt": "2026-01-05T06:00:00Z",
      "requestedEndAt": "2026-01-05T14:00:00Z",
      "submittedAt": "2026-01-02T09:20:10Z",
      "requestingDepartmentId": "dept-eng-a-uuid",
      "version": 2
    }
  ],
  "nextCursor": null
}
```

A reviewer with **zero** effective authority sees an empty page, never an
error — authorization happens before pagination.

### Step 5 — Take the request under review

```http
POST /api/v1/machinery-requests/req-9f01-uuid/review
```

```json
{ "expectedVersion": 2, "idempotencyKey": "meena-review-42" }
```

`status → UNDER_REVIEW`. Operation: `MACHINERY_REQUEST_REVIEW` at the
routed Machinery dept (leadership-inheritable — a PI/PD covering the site
can review).

### Step 6 — The decision commands

Every decision takes `expectedVersion` + `idempotencyKey`, enforces
**separation** (`403 SELF_DECISION_DENIED` — the requester can never
decide their own request), and writes event + audit + outbox atomically.

| Action | Endpoint | Required fields | From states |
|---|---|---|---|
| Start review | `POST …/:id/review` | — | `SUBMITTED` |
| Accept | `POST …/:id/accept` | optional `machineId`, `approvedStartAt/EndAt`, `operatorEmployeeId`, `bufferBefore/AfterMinutes`, `note` | `SUBMITTED`, `UNDER_REVIEW`, `ALTERNATIVE_PROPOSED`*(accepted consent)* |
| Reject | `POST …/:id/reject` | `reason ≥10` | any non-terminal |
| Hold | `POST …/:id/hold` | `reason ≥10`, `reviewAt` | `SUBMITTED`, `UNDER_REVIEW`, `CLARIFICATION_REQUIRED`, `ALTERNATIVE_PROPOSED` |
| Resume | `POST …/:id/resume` | — | `ON_HOLD` only — must resume before accept |
| Ask clarification | `POST …/:id/clarification` | `question ≥10` | `SUBMITTED`, `UNDER_REVIEW` |
| Requester answers | `POST …/:id/clarification/respond` | `answer`, optional `attachmentDocumentIds` | `CLARIFICATION_REQUIRED` — requester only, at requesting dept |
| Propose alternative | `POST …/:id/alternative` | `proposedStartAt/EndAt`, `note ≥10`, optional `machineId`, `requirementDelta` | `SUBMITTED`, `UNDER_REVIEW`, `ON_HOLD`-excluded |
| Consent | `POST …/:id/alternative/decide` | `alternativeId`, `decision: ACCEPTED\|DECLINED`, optional `note` | `ALTERNATIVE_PROPOSED` — requester only |

Example — hold:

```http
POST /api/v1/machinery-requests/req-9f01-uuid/hold
```

```json
{
  "expectedVersion": 3,
  "reason": "Lifting plan attachment is missing — holding until uploaded.",
  "reviewAt": "2026-01-04T00:00:00Z",
  "idempotencyKey": "meena-hold-42"
}
```

Example — clarification:

```json
{
  "expectedVersion": 3,
  "question": "Which crane backup do you have if the excavator is unavailable?",
  "idempotencyKey": "meena-clarify-42"
}
```

Requester responds:

```json
{ "expectedVersion": 4, "answer": "Mobile crane MC-12 is on standby at yard 3." }
```

→ request returns to `UNDER_REVIEW`.

### Step 7 — Alternative proposal (optional path)

If the requested slot/machine won't work, the reviewer proposes instead of
rejecting:

```http
POST /api/v1/machinery-requests/req-9f01-uuid/alternative
```

```json
{
  "expectedVersion": 4,
  "machineId": "mch-exc-07",
  "proposedStartAt": "2026-01-05T10:00:00Z",
  "proposedEndAt": "2026-01-05T18:00:00Z",
  "requirementDelta": { "operatorRequired": true },
  "note": "EXC-042 is committed 06:00–10:00; EXC-07 is free after.",
  "idempotencyKey": "meena-alt-42"
}
```

`status → ALTERNATIVE_PROPOSED`. The proposal is immutable — replacing it
supersedes the old row, preserving history and invalidating stale consent.
The requester consents (this is **consent**, not self-approval):

```json
{ "expectedVersion": 5, "alternativeId": "alt-77-uuid", "decision": "ACCEPTED", "idempotencyKey": "ravi-consent-1" }
```

Acceptance reruns the entire booking pipeline on the proposed terms; if
the slot was lost meanwhile → `409 MACHINE_SLOT_CONFLICT` and nothing is
committed. `DECLINED` returns the request to `UNDER_REVIEW`.

### Step 8 — Accept → the reservation is born

```http
POST /api/v1/machinery-requests/req-9f01-uuid/accept
```

```json
{
  "expectedVersion": 4,
  "operatorEmployeeId": "emp-karan-uuid",
  "note": "Approved — panels must be barricaded during lifts.",
  "idempotencyKey": "meena-accept-42"
}
```

Inside **one transaction**: reviewer authority + separation → requester
membership/site revalidation → machine `REGISTERED` + `ACTIVE_ENTRY` →
live B3 readiness ∈ {READY, READY_WITH_ADVISORY} + no open maintenance →
evidence validity across the interval → capacity/attachment suitability →
`OPERATOR` competency for Karan (or `REQUIRED_UNASSIGNED` if
`operatorRequired` and none given) → buffers → GiST-exclusion `RESERVED`
insert → request + allocation events + audit + outbox.

**Response `200`** — the request detail itself, with the newborn
allocation attached:

```json
{
  "id": "req-9f01-uuid",
  "code": "MR-00042",
  "status": "ACCEPTED",
  "decidedMachineId": "mch-exc-42",
  "decidedStartAt": "2026-01-05T06:00:00Z",
  "decidedEndAt": "2026-01-05T14:00:00Z",
  "version": 5,
  "replayed": false,
  "allocation": {
    "id": "alloc-3141-uuid",
    "code": "AL-00042",
    "requestId": "req-9f01-uuid",
    "machineId": "mch-exc-42",
    "status": "RESERVED",
    "reservedStartAt": "2026-01-05T06:00:00Z",
    "reservedEndAt": "2026-01-05T14:00:00Z",
    "bufferBeforeMinutes": 15,
    "bufferAfterMinutes": 15,
    "effectiveStartAt": "2026-01-05T05:45:00Z",
    "effectiveEndAt": "2026-01-05T14:15:00Z",
    "operatorEmployeeId": "emp-karan-uuid",
    "operatorState": "ASSIGNED",
    "operatorPending": false,
    "custodyOpen": false,
    "version": 1
  }
}
```

`RESERVED` = booked for the approved interval — the GiST exclusion now
rejects any overlapping machine/operator reservation (`409
MACHINE_SLOT_CONFLICT` with `{conflictingAllocationCode, from, to}`).
**Nothing is in anyone's hands yet** — that's stage 3.

Two overlapping accepts → exactly one winner; the loser's whole
transaction rolls back.

---

## Stage 3 — Custody: the machine changes hands (M4)

The allocation lifecycle:

```
RESERVED ──handover──▶ HANDED_OVER ──start──▶ IN_USE ──finish──▶ IN_USE
   │                      │                     │           (workFinishedAt)
   │                      │                     │
   │                  return                return          ← custody OPEN in all these
   │                      │                     │
   │                      └───────┬─────────────┘
   │                        return-confirm
   │                              ▼
   │                          COMPLETED  ◀—— custody released
   ├──release──▶ RELEASED  (RESERVED only)
   └──no-show──▶ NO_SHOW   (RESERVED only)
```

### Step 9 — Handover (Machinery → requester)

On the morning of the job, Meena hands the machine over:

```http
POST /api/v1/machinery-allocations/alloc-3141-uuid/handover
```

```json
{
  "expectedVersion": 1,
  "handoverToEmployeeId": "emp-ravi-uuid",
  "location": { "zone": "Yard A", "landmark": "Gate 2", "gpsLat": 23.0225, "gpsLng": 72.5714 },
  "conditionObservations": "Clean, tracks good, bucket pins greased.",
  "notes": "Keys + daily checklist handed over.",
  "photoDocumentIds": ["doc-photo-1", "doc-photo-2"],
  "idempotencyKey": "meena-ho-42"
}
```

Gates enforced live: `MACHINERY_ARRIVAL_CONFIRM` at the Machinery dept,
timing policy (can't hand over before `effectiveStartAt − grace`), no
other open custody on the machine, recipient is ACTIVE + dept member or
named on the request, operator resolved (`REQUIRED_UNASSIGNED` blocks),
live readiness, photo docs AVAILABLE + site-scoped.

```json
{
  "id": "alloc-3141-uuid",
  "code": "AL-00042",
  "status": "HANDED_OVER",
  "handoverAt": "2026-01-05T05:52:14Z",
  "handoverToEmployeeId": "emp-ravi-uuid",
  "custodyOpen": true,
  "version": 2,
  "replayed": false
}
```

**Custody is now open** — the machine is physically with the requester.
Availability shows `HANDED_OVER`; a second booking can't hand over until
this closes, even if its window began.

### Step 10 — Actual work start (explicit)

Karan starts the engine — Ravi (or Machinery) records it:

```http
POST /api/v1/machinery-allocations/alloc-3141-uuid/start
```

```json
{ "expectedVersion": 2, "remarks": "Work began at first lift.", "idempotencyKey": "ravi-start-42" }
```

`MACHINERY_OPERATION_START` at the machinery **or** requesting department
— a responsible engineer can record field truth. Readiness is re-checked
live: a safety hold created after handover still blocks start
(`409 MACHINE_NOT_READY`). Start is **never inferred** from handover or
the schedule.

```json
{ "status": "IN_USE", "workStartedAt": "2026-01-05T06:10:00Z", "custodyOpen": true, "version": 3 }
```

### Step 11 — Extension request (optional)

The pour runs long. Ravi asks for more time:

```http
POST /api/v1/machinery-allocations/alloc-3141-uuid/extension-request
```

```json
{
  "expectedVersion": 3,
  "requestedEndAt": "2026-01-05T18:00:00Z",
  "reason": "Rain delay pushed the pour — need four more hours.",
  "idempotencyKey": "ravi-ext-42"
}
```

`requestedEndAtExtension` is set and the proposal is preserved in history
— repeated fields are never overwritten. Suresh decides (different person
than the proposer, `MACHINERY_OPERATION_EXTENSION_APPROVE` at machinery):

```http
POST /api/v1/machinery-allocations/alloc-3141-uuid/extension-decide
```

```json
{ "expectedVersion": 4, "decision": "APPROVED", "idempotencyKey": "suresh-ext-ok" }
```

Approval rechecks the slot on the extended range — conflicts → `409
MACHINE_SLOT_CONFLICT`, reservation untouched. Rejection leaves the
original window; an overdue machine simply stays in custody either way.

### Step 12 — Work finish (ends work, NOT custody)

```http
POST /api/v1/machinery-allocations/alloc-3141-uuid/work-finish
```

```json
{
  "expectedVersion": 5,
  "description": "All 12 panels set and bolted on level 2.",
  "workQuantity": 12,
  "workQuantityUnit": "panels",
  "remarks": "Completed ahead of the second shift.",
  "idempotencyKey": "ravi-finish-42"
}
```

`workFinishedAt` is stamped; status stays `IN_USE`;
`workFinishedPendingReturn` flips true. Readiness problems **never block**
recording finish — the truth must be recordable even on a broken machine.

### Step 13 — Return submission (custody still open)

Ravi drives it back and submits the return:

```http
POST /api/v1/machinery-allocations/alloc-3141-uuid/return
```

```json
{
  "expectedVersion": 6,
  "returnLocation": { "zone": "Yard A", "landmark": "Gate 2" },
  "conditionObservations": "Returned clean; minor scratch on counterweight.",
  "damage": {
    "severity": "LOW",
    "description": "Paint scratch on counterweight — cosmetic only.",
    "itemKey": "counterweight"
  },
  "photoDocumentIds": ["doc-photo-9"],
  "remarks": "Fuel tank returned 3/4 full.",
  "idempotencyKey": "ravi-return-42"
}
```

Sets `returnedAt` + `returnedByPrincipalId`; status remains `IN_USE`;
`returnPendingConfirmation` = true; availability shows
`AWAITING_RETURN_CONFIRM`. A `CRITICAL` severity would atomically create
the `MachineDamageReport` **and** a provisional `AUTOMATIC_CRITICAL_FINDING`
safety hold — the same defect ledger as everywhere else.

### Step 14 — Return confirmation (custody released)

A *different* Machinery actor confirms receipt — never the submitter,
never the requester:

```http
POST /api/v1/machinery-allocations/alloc-3141-uuid/return-confirm
```

```json
{ "expectedVersion": 7, "conditionObservations": "Verified — scratch logged, no other damage.", "idempotencyKey": "suresh-confirm-42" }
```

```json
{
  "status": "COMPLETED",
  "returnConfirmedAt": "2026-01-05T14:40:00Z",
  "actualReleaseAt": "2026-01-05T14:40:00Z",
  "custodyOpen": false,
  "version": 8
}
```

Now — and only now — the machine is free. The next booking can hand over;
availability derives from live state (a hold from critical damage would
still show `SAFETY_HOLD` — confirmation releases **custody**, never
health restrictions).

---

## Stage 4 — The other paths

### Operator management — `POST …/:id/operator`

```json
{ "expectedVersion": 1, "action": "ASSIGN", "operatorEmployeeId": "emp-karan-uuid", "idempotencyKey": "…" }
{ "expectedVersion": 3, "action": "REASSIGN", "operatorEmployeeId": "emp-karan2-uuid", "effectiveAt": "2026-01-05T12:00:00Z", "reason": "Shift change.", "idempotencyKey": "…" }
{ "expectedVersion": 5, "action": "END", "reason": "Operator contract ended.", "idempotencyKey": "…" }
```

The target is re-evaluated live (ACTIVE employee, real `OPERATOR`
competency, validity through the horizon, no open custody elsewhere →
`OPERATOR_IN_CUSTODY`, no planned overlap → `OPERATOR_SLOT_CONFLICT`).
`REASSIGN`/`END` during custody **requires** `effectiveAt` + reason — the
changeover is attributed, and custody is never implied by the field.
`END` of a required operator in custody → `OPERATOR_REQUIRED_IN_CUSTODY`.

### Reschedule — `POST …/:id/reschedule` (RESERVED only)

```json
{ "expectedVersion": 1, "newStartAt": "2026-01-06T06:00:00Z", "newEndAt": "2026-01-06T14:00:00Z", "reason": "Pour shifted by the site schedule.", "idempotencyKey": "…" }
```

Full revalidation (membership, machine state, suitability, readiness,
operator eligibility, slot conflicts). After handover → `409`.

### Release / no-show — `POST …/:id/release`, `POST …/:id/no-show`

Pre-custody terminals (`RESERVED` only) — releases the reservation and
cancels the request atomically. `{reason ≥10}`.

### Cancel — `POST …/:id/cancel` or request-side `POST /machinery-requests/:id/cancel`

Works only while `RESERVED` — once custody opens → `409
ALLOCATION_IN_CUSTODY`; the machine must come back through return instead.

---

## Cross-cutting rules (what every call enforces)

1. **Portal permission** (`MACHINERY_REQUEST_PORTAL`) at the route, then
   **operation keys per action** at the department — machinery-side verbs
   need the op at the Machinery dept; field-truth verbs (start, finish,
   return submit, extension request) also accept it at the requesting dept.
2. **Site-scope intersection** — API grants must cover the allocation
   site; sibling-site machinery staff get `403`.
3. **`expectedVersion` + `idempotencyKey`** on every mutation. Retried
   commands are recognized by durable receipts on the event record —
   `{replayed: true}`, no duplicate events/audits/notifications; same key
   + different payload → `409 MACHINERY_IDEMPOTENCY_CONFLICT`.
4. **Separation of duties** — requester ≠ decision-maker; return
   confirmer ≠ submitter; extension decider ≠ proposer.
5. **Two writers, one winner** — machine-row `FOR UPDATE` serialization +
   GiST exclusion constraints + custody unique indexes; losers get a clean
   `409`, never a partial state.
6. **Notifications** ride the transactional outbox — requester +
   dept members/leadership, actor excluded, site-scoped, and never
   broadcast request detail.

## Reference docs

- [`MACHINE-REQUEST-API.md`](./MACHINE-REQUEST-API.md) — requester create/edit/submit/track/cancel (M2)
- [`MACHINE-REVIEW-ALLOCATION-API.md`](./MACHINE-REVIEW-ALLOCATION-API.md) — inbox, decisions, alternatives, acceptance pipeline (M3)
- [`MACHINE-ALLOCATION-LIFECYCLE-API.md`](./MACHINE-ALLOCATION-LIFECYCLE-API.md) — custody lifecycle contract (M4)
- [`MACHINE-AVAILABILITY-API.md`](./MACHINE-AVAILABILITY-API.md) — availability projections (M1)
