# Machine Booking — Actor Flows (Requester / Machinery / PI-PD)

The complete machinery booking API organized **by actor**. Each flow is a
step-by-step sequence with exact endpoints, payloads, and realistic
responses. The three actors:

| Actor | Example person | What they do |
|---|---|---|
| **Requester** | Ravi — Site Engineer, Engineering dept at Site A | discovers machines, books, tracks, records field truth (start/finish/return), reviews completion evidence |
| **Machinery employee** | Meena / Suresh — Machinery dept staff at Site A | reviews and decides requests, hands over machines, writes evidence reports, confirms returns, manages operators and adjustments |
| **PI/PD** | Anita — Project Incharge covering Site A | scoped oversight, seven-day planning grid, work-report reads, leadership-inheritable review decisions, operator site suspension, replacement-reviewer appointment |

> `MACHINERY_REQUESTER` is a **role, not a department** — any non-Machinery
> department member can be a requester. The Site Engineer is just the
> example.

---

## Part 0 — Conventions (read once, applies everywhere)

**Headers on every call:**

```http
Authorization: Bearer <accessToken from POST /api/v1/auth/login>
x-company-id: <company UUID>
Content-Type: application/json
```

**Booking/custody mutations** carry `expectedVersion` (optimistic
concurrency — stale version → `409`) and `idempotencyKey` (retry-safe
execution: same key + same payload → replayed response, no duplicate
events; same key + different payload → `409 MACHINERY_IDEMPOTENCY_CONFLICT`).
Some administrative endpoints — operator registry actions, review-delegate
appointments, meter-reset exceptions, adjustment consent — take neither;
**all bodies are strict (`additionalProperties: false`)**, so send exactly
the fields shown per endpoint in this document.

**Authorization is two-layered, always:**

1. `MACHINERY_REQUEST_PORTAL` API permission at the route.
2. The action's **operation key** effective at the correct department —
   machinery-side verbs need the op at the Machinery department; field-truth
   verbs (start, work-finish, return, extension-request) also accept the op
   at the **requesting** department. Site scopes must intersect the
   allocation's site — sibling-site actors get `403`.

**Separation of duties (enforced, not advisory):** requester ≠ decision
maker (`403 SELF_DECISION_DENIED`); return confirmer ≠ return submitter;
extension decider ≠ proposer; adjustment decider ≠ proposer; reviewer ≠
report submitter (`REVIEW_SELF_PROHIBITED`).

**Concurrency:** machine-row serialization + GiST exclusion constraints —
two writers never both win; the loser gets a clean `409`, never a partial
state.

**Notifications** ride the transactional outbox → in-app + websocket.
Payloads carry small identifiers and status hints; clients refetch detail.
`GET /api/v1/notifications` returns `{ "notifications": […] }`.

**Error envelope:**

```json
{ "error": { "code": "MACHINE_SLOT_CONFLICT", "message": "…", "details": { } } }
```

**Photo/document upload** (needed wherever `photoDocumentIds` /
`*DocumentId` appear):

```http
POST /api/v1/media/upload?siteId=<site-uuid>      (multipart/form-data, field "file")
```

→ returns a reusable `documentId`. Images must be JPEG/PNG/WEBP/GIF (or
PDF), scoped to the allocation's site, status `AVAILABLE`.

IDs below are illustrative UUIDs. All timestamps are ISO-8601 UTC.

---
---

# PART 1 — REQUESTER FLOW (Site Engineer)

```
discover ─▶ plan slot ─▶ draft ─▶ submit ─▶ track ─▶ (clarify/alternative)
        ─▶ ACCEPTED ─▶ start work ─▶ finish ─▶ return ─▶ completion review
```

## 1.1 Discover what the fleet looks like

### `GET /api/v1/machines/availability`

```http
GET /api/v1/machines/availability?siteId=site-a-uuid&categoryId=excavator-cat-uuid&availableOnly=true
```

```json
{
  "items": [
    {
      "machine": { "id": "mch-exc-42", "code": "EXC-042", "name": "CAT 320 Excavator",
                   "siteId": "site-a-uuid", "categoryId": "excavator-cat-uuid",
                   "capacityValue": 20, "capacityUnit": "TON" },
      "availabilityNow": "AVAILABLE",
      "flags": [],
      "expectedReleaseAt": null
    }
  ],
  "nextCursor": null
}
```

`availabilityNow` is live truth: `AVAILABLE`, `RESERVED_NOW`, `HANDED_OVER`,
`IN_USE`, `AWAITING_RETURN_CONFIRM`, `AWAITING_REQUESTER_REVIEW`,
`LATE_RETURN`, `SAFETY_HOLD`, `IN_GARAGE`, `NOT_READY`, `UNAVAILABLE`.
`expectedReleaseAt` is `null` while custody is open — a machine is never
advertised free because its planned interval merely ended.

### `GET /api/v1/machines/:id/availability?from=…&to=…` and `GET /api/v1/machines/:id/schedule?from=…&to=…`

The machine's own timeline — occupancy windows, inspection tasks,
maintenance episodes, holds. Use it before choosing a slot.

## 1.2 Plan a slot — seven-day grid + category search (M7)

### `GET /api/v1/machinery/schedule/search` — "JCB at Site A tomorrow 17:00–20:00"

```http
GET /api/v1/machinery/schedule/search?siteId=site-a-uuid&categoryId=jcb-cat-uuid&from=2026-01-06T17:00:00Z&to=2026-01-06T20:00:00Z
```

```json
{
  "siteId": "site-a-uuid",
  "slot": { "from": "2026-01-06T17:00:00Z", "to": "2026-01-06T20:00:00Z" },
  "candidates": [
    {
      "machine": { "id": "mch-jcb-11", "code": "JCB-011", "name": "JCB 3DX", "subcategory": null },
      "availabilityNow": "AVAILABLE",
      "flags": [],
      "readinessState": "READY",
      "slot": { "from": "2026-01-06T17:00:00Z", "to": "2026-01-06T20:00:00Z",
                "available": true, "conflicts": [] }
    },
    {
      "machine": { "id": "mch-jcb-07", "code": "JCB-007", "name": "JCB 3DX Eco" },
      "availabilityNow": "RESERVED_NOW",
      "readinessState": "READY",
      "slot": { "available": false,
                "conflicts": [ { "state": "reserved", "startUtc": "2026-01-06T15:45:00Z", "endUtc": "2026-01-06T18:15:00Z" } ] }
    }
  ],
  "candidateCount": 2,
  "truncated": false,
  "evaluatedAt": "2026-01-05T10:00:00Z"
}
```

Candidates are ordered **bookable-first**. `slot.available` evaluates the
exact instants: readiness, forward document validity, holds, open custody,
review pendings, buffer-inclusive overlap. The search **never reserves
anything** — two users can read the same green slot; at most one acceptance
wins. Params: `siteId` (required), `categoryId`, `q`, `from`/`to` (required,
span ≤ 7 days), `limit` (≤ 50).

### `GET /api/v1/machinery/schedule/week` — the hourly calendar

```http
GET /api/v1/machinery/schedule/week?machineId=mch-jcb-11&from=2026-01-05T08:00:00Z
```

or category-at-site form: `?categoryId=…&siteId=…` (mutually exclusive with
`machineId`). Seven **calendar days in the site timezone** (fallback chain:
site → project → `Asia/Kolkata`). Each day is wall-clock hours; every cell
carries exact UTC `startUtc`/`endUtc`.

```json
{
  "window": {
    "timeZone": "Asia/Kolkata", "timeZoneSource": "project",
    "days": [
      { "date": "2026-01-05", "skippedHours": [],
        "cells": [ { "hour": 0, "startUtc": "2026-01-04T18:30:00Z", "endUtc": "2026-01-04T19:30:00Z" } ] }
    ]
  },
  "machines": [
    {
      "machine": { "id": "mch-jcb-11", "code": "JCB-011", "name": "JCB 3DX" },
      "tier": "busy",
      "availabilityNow": "AVAILABLE",
      "cells": [
        { "date": "2026-01-06", "hour": 17, "startUtc": "…", "endUtc": "…",
          "state": "reserved", "states": ["reserved"], "partial": true }
      ],
      "intervals": [
        { "kind": "RESERVATION", "state": "reserved",
          "startUtc": "2026-01-06T11:45:00Z", "endUtc": "2026-01-06T14:15:00Z", "openEnded": false }
      ]
    }
  ],
  "machineCount": 1, "truncated": false, "evaluatedAt": "…"
}
```

**Reading rules that matter:**

- `partial: true` — an occupied interval overlaps only part of the hour. A
  partially occupied cell is **never** `available`; exact boundaries live in
  `intervals`, never in the cells.
- Cell states: `available`, `reserved`, `handed_over`, `in_use`, `overdue`,
  `awaiting_return_confirmation`, `awaiting_requester_review`,
  `safety_hold`, `garage`, `maintenance`, `not_ready`, `unavailable`.
- **`tier`**: requesters typically see the **busy tier** — exact intervals
  and states, but no `allocationId`, no requesting department, no
  responsible person. Detail-tier viewers (machinery staff, PI/PD) see those
  fields. Everyone knows *when* a machine is busy; only authorized viewers
  learn *by whom*.
- Open-ended occupation is honest: overdue custody and pending requester
  review emit `endUtc: null, openEnded: true` — the machine is occupied
  until a human act closes it.
- **No-promise rule**: everything is evaluated at response time. A green
  cell can be taken a second later — the acceptance transaction is the only
  authority.
- DST: spring-forward hours are omitted and listed in `skippedHours`;
  fall-back repeated hours are one honest longer cell. Booking instants are
  always exact UTC.

## 1.3 Create the request draft

### `POST /api/v1/machinery-requests`

```json
{
  "siteId": "site-a-uuid",
  "requestingDepartmentId": "dept-eng-a-uuid",
  "selectionMode": "MACHINE",
  "machineId": "mch-jcb-11",
  "workTitle": "Lift precast panels — Block C",
  "workDescription": "Setting 12 precast wall panels on level 2.",
  "purpose": "LIFTING",
  "purposeDetails": "Panels up to 4.2 t each",
  "requestedStartAt": "2026-01-06T17:00:00Z",
  "requestedEndAt": "2026-01-06T20:00:00Z",
  "estimatedProductiveMinutes": 150,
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
  "remarks": "Prefer evening handover.",
  "idempotencyKey": "ravi-booking-0001"
}
```

**Field notes:**

- `selectionMode: "MACHINE"` picks a specific machine; `"CATEGORY"` asks
  Machinery to choose any suitable machine in `categoryId` (then `machineId`
  must be absent).
- `requestedStartAt/EndAt` copy the slot instants verbatim — **the grid is
  a planning window, never a booking restriction**; any slot bookable by
  policy and readiness works.
- `operatorRequired: true` means a qualified operator must be assigned
  before handover.
- `attachmentDocumentIds` (optional, ≤ 10) attaches method statements /
  lifting plans — site-scoped AVAILABLE documents.

**Response `201`:**

```json
{
  "id": "req-9f01-uuid",
  "code": "MR-00042",
  "status": "DRAFT",
  "version": 1,
  "selectionMode": "MACHINE",
  "machineId": "mch-jcb-11",
  "requestedStartAt": "2026-01-06T17:00:00Z",
  "requestedEndAt": "2026-01-06T20:00:00Z",
  "operatorRequired": true,
  "submittedAt": null,
  "site": { "id": "site-a-uuid", "code": "SA", "name": "Site A" },
  "requestingDepartment": { "id": "dept-eng-a-uuid", "code": "ENG-A", "name": "Site Engineering" },
  "machine": { "id": "mch-jcb-11", "code": "JCB-011", "name": "JCB 3DX" },
  "requester": { "id": "emp-ravi-uuid", "employeeCode": "ENG-114", "displayName": "Ravi Kumar" }
}
```

The draft reserves **nothing** — the machine still shows free to everyone.

## 1.4 Edit the draft (optional, DRAFT only)

```http
PATCH /api/v1/machinery-requests/req-9f01-uuid
```

```json
{ "expectedVersion": 1, "workZone": "Zone C — east wing", "priority": "HIGH" }
```

PATCH semantics: omitted = unchanged, `null` = cleared, value = set. After
submit the request is immutable — changes then go through the review flow,
never by editing.

## 1.5 Submit to the Machinery queue

```http
POST /api/v1/machinery-requests/req-9f01-uuid/submit
```

```json
{ "expectedVersion": 2 }
```

**Response `200`** — `status: "SUBMITTED"`, `submittedAt` set,
`machineryDepartmentId` resolved (machine mode follows the machine's owning
Machinery dept). Machinery staff are notified.

## 1.6 Track requests

```http
GET /api/v1/machinery-requests/my?status=SUBMITTED&limit=50
GET /api/v1/machinery-requests/department?departmentId=dept-eng-a-uuid&status=ACCEPTED
GET /api/v1/machinery-requests/req-9f01-uuid
GET /api/v1/machinery-requests/req-9f01-uuid/history
```

`/my` — the caller's own requests. `/department` — the department queue
(requires the department's portal authority). `/:id` — full detail including
the linked allocation once accepted. `/:id/history` — the complete event
stream (submission, review, decisions, clarifications, alternatives).

### The requester-visible lifecycle

```
DRAFT ──submit──▶ SUBMITTED ──▶ UNDER_REVIEW ──accept──▶ ACCEPTED (+RESERVED allocation)
                    │              │  ▲                      │
                    ├─hold─▶ ON_HOLD ─resume─┘               │ cancel
                    ├─clarification─▶ CLARIFICATION_REQUIRED ─respond─▶ UNDER_REVIEW
                    ├─alternative─▶ ALTERNATIVE_PROPOSED ─consent─▶ ACCEPTED / UNDER_REVIEW
                    └─reject─▶ REJECTED
                 CANCELLED (from DRAFT … ACCEPTED, reason ≥10 chars after submit)
```

## 1.7 Answer a clarification

When Machinery asks (`status: CLARIFICATION_REQUIRED`):

```http
POST /api/v1/machinery-requests/req-9f01-uuid/clarification/respond
```

```json
{ "expectedVersion": 4, "answer": "Mobile crane MC-12 is on standby at yard 3.", "attachmentDocumentIds": [] }
```

→ request returns to `UNDER_REVIEW`. Requester-only, at the requesting
department.

## 1.8 Consent or decline an alternative slot/machine

When Machinery proposes instead of rejecting (`status:
ALTERNATIVE_PROPOSED`):

```http
POST /api/v1/machinery-requests/req-9f01-uuid/alternative/decide
```

```json
{ "expectedVersion": 5, "alternativeId": "alt-77-uuid", "decision": "ACCEPTED", "idempotencyKey": "ravi-consent-1" }
```

`ACCEPTED` reruns the entire booking pipeline on the proposed terms — if
the slot was lost meanwhile → `409 MACHINE_SLOT_CONFLICT`, nothing commits.
`DECLINED` returns the request to `UNDER_REVIEW`. This is **consent**, not
self-approval — the machinery decision is still the authority.

## 1.9 Cancel

```http
POST /api/v1/machinery-requests/req-9f01-uuid/cancel
```

```json
{ "expectedVersion": 5, "reason": "Panel delivery delayed to next week.", "idempotencyKey": "ravi-cancel-1" }
```

Works from `DRAFT` through `ACCEPTED` (reason ≥ 10 chars once submitted).
Once custody opens, cancellation is impossible — the machine must come back
through the return flow.

## 1.10 After acceptance — what the requester sees

The acceptance response (and `GET /machinery-requests/:id`) now carries the
newborn allocation:

```json
{
  "status": "ACCEPTED",
  "decidedMachineId": "mch-jcb-11",
  "decidedStartAt": "2026-01-06T17:00:00Z",
  "decidedEndAt": "2026-01-06T20:00:00Z",
  "allocation": {
    "id": "alloc-3141-uuid", "code": "AL-00042", "status": "RESERVED",
    "reservedStartAt": "2026-01-06T17:00:00Z", "reservedEndAt": "2026-01-06T20:00:00Z",
    "bufferBeforeMinutes": 15, "bufferAfterMinutes": 15,
    "effectiveStartAt": "2026-01-06T16:45:00Z", "effectiveEndAt": "2026-01-06T20:15:00Z",
    "operatorEmployeeId": "emp-karan-uuid", "operatorState": "ASSIGNED",
    "custodyOpen": false, "version": 1
  }
}
```

`RESERVED` = booked. `effectiveStartAt/EndAt` are buffer-inclusive — the
machine is occupied for others across that wider range. Nothing is in
anyone's hands yet.

## 1.11 Record field truth — start, finish, return

> These verbs need the operation at the **requesting department**
> (`MACHINERY_OPERATION_START`, `_PROGRESS_RECORD`, `_CLOSE`,
> `_EXTENSION_REQUEST`) **or** at the machinery department. Requesting-side
> ops are an admin-enabled rollout step — if the engineer gets `403`, the
> department hasn't been opted in and machinery staff must record instead.

### Start work (explicit — never inferred)

```http
POST /api/v1/machinery-allocations/alloc-3141-uuid/start
```

```json
{ "expectedVersion": 2, "remarks": "Work began at first lift.", "idempotencyKey": "ravi-start-42" }
```

**Prerequisite when work evidence is enabled:** machinery must have
submitted the pre-work report — otherwise `409 PRE_WORK_REPORT_REQUIRED`.
Readiness is re-checked live: a safety hold created after handover still
blocks (`409 MACHINE_NOT_READY`).

```json
{ "status": "IN_USE", "workStartedAt": "2026-01-06T17:10:00Z", "custodyOpen": true, "version": 3 }
```

### Ask for an extension (optional)

```http
POST /api/v1/machinery-allocations/alloc-3141-uuid/extension-request
```

```json
{ "expectedVersion": 3, "requestedEndAt": "2026-01-06T23:00:00Z",
  "reason": "Rain delay pushed the pour — need three more hours.", "idempotencyKey": "ravi-ext-42" }
```

Machinery decides (Part 2.8). Approval rechecks the slot on the extended
range; rejection leaves the original window. Either way custody truth is
never falsified.

### Record work finish (ends work, NOT custody)

```http
POST /api/v1/machinery-allocations/alloc-3141-uuid/work-finish
```

```json
{ "expectedVersion": 5, "description": "All 12 panels set and bolted on level 2.",
  "workQuantity": 12, "workQuantityUnit": "panels",
  "remarks": "Completed ahead of the second shift.", "idempotencyKey": "ravi-finish-42" }
```

`workFinishedAt` is stamped; status stays `IN_USE`. Readiness problems
never block recording finish — the truth must be recordable even on a
broken machine. Finishing after the approved end is recorded truthfully —
the approved slot never moves.

### Submit the return

```http
POST /api/v1/machinery-allocations/alloc-3141-uuid/return
```

```json
{
  "expectedVersion": 6,
  "returnLocation": { "zone": "Yard A", "landmark": "Gate 2" },
  "conditionObservations": "Returned clean; minor scratch on counterweight.",
  "damage": { "severity": "LOW", "description": "Paint scratch on counterweight — cosmetic only.", "itemKey": "counterweight" },
  "photoDocumentIds": ["doc-photo-9"],
  "remarks": "Fuel tank returned 3/4 full.",
  "idempotencyKey": "ravi-return-42"
}
```

Sets `returnedAt`; availability shows `AWAITING_RETURN_CONFIRM`. Custody is
**still open** until machinery confirms. `severity: "CRITICAL"` atomically
creates a damage report **and** a provisional safety hold.

## 1.12 Consent to a machinery-initiated adjustment

If machinery proposes moving the booking (e.g. an overrun reshuffle), the
requester of record consents before approval:

```http
POST /api/v1/machinery-allocations/alloc-3141-uuid/adjustments/adj-55-uuid/consent
```

No body — the act of posting is the consent, attributed to the caller.

`GET /api/v1/machinery-allocations/alloc-3141-uuid/adjustments` shows the
immutable adjustment history including affected bookings.

## 1.13 The completion review — the requester's closing act

> Applies to allocations accepted while the company's **work evidence
> rollout is enabled**. Legacy bookings close at return confirmation with
> no review.

When machinery submits the completion report, the allocation flips to
`completionReviewStatus: PENDING_REVIEW` and appears in the review inbox:

### `GET /api/v1/machinery-completion-reviews` — the caller's review inbox

```json
{
  "items": [
    {
      "allocationId": "alloc-3141-uuid",
      "allocationCode": "AL-00042",
      "machineId": "mch-jcb-11",
      "machineCode": "JCB-011",
      "machineName": "JCB 3DX",
      "siteId": "site-a-uuid",
      "completionReviewStatus": "PENDING_REVIEW",
      "reviewerBasis": "REQUESTER",
      "reservedStartAt": "2026-01-06T17:00:00Z",
      "reservedEndAt": "2026-01-06T20:00:00Z",
      "workFinishedAt": "2026-01-06T20:05:00Z",
      "returnConfirmedAt": "2026-01-06T20:40:00Z"
    }
  ],
  "nextCursor": null
}
```

The inbox is **live-resolved per request**: it follows the current
authorized reviewer (including active delegates), never a stored principal
id. Rows where the caller submitted or contributed to the current revision
are pre-filtered out — they can never act. Only `PENDING_REVIEW` and
`DISPUTED` allocations appear.

### Read the evidence before deciding

```http
GET /api/v1/machinery-allocations/alloc-3141-uuid/completion-report
```

→ the report with its **full immutable revision chain** — every revision
carries `revision`, `contentHash` (SHA-256 over the canonical payload),
`serverRecordedAt`, and the complete observation payload (photos as
document ids, meter readings, fuel/fluids, work description, completion
state, damage observations). Photo documents open through the document
download chain.

```http
GET /api/v1/machinery-allocations/alloc-3141-uuid/completion-review
```

→ review status for the allocation, including `closureComplete`.

### Decide

```http
POST /api/v1/machinery-allocations/alloc-3141-uuid/completion-review
```

```json
{
  "reportId": "rep-881-uuid",
  "revision": 1,
  "contentHash": "9f2c…64hex…",
  "decision": "ACCEPT_AND_CLOSE",
  "idempotencyKey": "ravi-review-42"
}
```

| Decision | Effect |
|---|---|
| `ACCEPT_AND_CLOSE` | `completionReviewStatus = ACCEPTED`, `workAcceptedAt/By` set. With physical return already confirmed → closure complete, **machine bookable again** |
| `RETURN_FOR_CORRECTION` | `remarks` mandatory. Machinery corrects the draft and resubmits as revision N+1; decisions against the stale revision then conflict (`409 REVIEW_STALE_REVISION`) |
| `DISPUTE_OPENED` | `remarks` mandatory. Resolution requires the independent dispute operation — never a generic machinery path |

The decision **binds the exact revision** — `reportId + revision +
contentHash`. Reviewing a report you submitted or contributed to → `403
REVIEW_SELF_PROHIBITED`. A closed review rejects further decisions (`409
REVIEW_ALREADY_CLOSED`).

**Why it matters for the fleet:** while return is confirmed but the review
is pending, the machine is `AWAITING_REQUESTER_REVIEW` and **every** new
booking acceptance for it is rejected — time-independent — with `409
MACHINE_AWAITING_REVIEW_CLOSURE`. The review decision is what releases the
machine back into the bookable pool.

### Delegates and replacement (optional)

```http
POST /api/v1/machinery-allocations/alloc-3141-uuid/review-delegates
```

```json
{ "delegateEmployeeId": "emp-colleague-uuid", "note": "I am on leave next week — colleague covers review." }
```

The requester/responsible of record may appoint a department member holding
the review operation. Revocation: `DELETE
…/review-delegates/:delegateId` — immediately removes authority **and**
report read access. Self-delegation is denied. If the original requester
leaves the company, a replacement reviewer is appointed through `POST
…/review-replacement` (Part 3.7).

## 1.14 What the requester is never allowed to do

- Decide their own request (`SELF_DECISION_DENIED`) — consenting to an
  alternative is consent, not approval.
- Confirm their own return submission.
- Review a report they wrote or contributed to.
- See detail-tier scheduling fields (who holds the machine) without the
  schedule-view operation — the busy tier is the safe projection.
- Open sensitive machine documents (invoices, rental agreements) — those
  stay behind the typed download guard regardless of booking involvement.

---
---

# PART 2 — MACHINERY EMPLOYEE FLOW

```
inbox ─▶ review ─▶ decide (accept/reject/hold/clarify/alternative)
     ─▶ handover ─▶ evidence reports ─▶ return-confirm
     ─▶ operators / reschedule / extensions / adjustments / oversight
```

Meena and Suresh are both `MACHINERY_STAFF` at the Site A Machinery
department — two actors are needed wherever self-decision is prohibited.

## 2.1 Open the review inbox

```http
GET /api/v1/machinery-requests/inbox?departmentId=dept-mach-a-uuid&status=SUBMITTED&limit=50
```

Filters: `departmentId`, `siteId`, `projectId`, `status`, `priority`,
`machineId`, `categoryId`, `submittedFrom/To`, `requestedFrom/To`, keyset
`cursor`/`limit`. Drafts never appear.

```json
{
  "items": [
    {
      "id": "req-9f01-uuid", "code": "MR-00042", "status": "SUBMITTED",
      "priority": "HIGH", "workTitle": "Lift precast panels — Block C",
      "machineId": "mch-jcb-11",
      "requestedStartAt": "2026-01-06T17:00:00Z", "requestedEndAt": "2026-01-06T20:00:00Z",
      "submittedAt": "2026-01-05T09:20:10Z",
      "requestingDepartmentId": "dept-eng-a-uuid", "version": 2
    }
  ],
  "nextCursor": null
}
```

A reviewer with zero effective authority sees an empty page — never an
error.

## 2.2 Take under review

```http
POST /api/v1/machinery-requests/req-9f01-uuid/review
```

```json
{ "expectedVersion": 2, "idempotencyKey": "meena-review-42" }
```

→ `status: UNDER_REVIEW`. Operation: `MACHINERY_REQUEST_REVIEW` at the
routed Machinery dept.

## 2.3 The decision commands

All take `expectedVersion` + `idempotencyKey`; all enforce requester ≠
decider:

| Action | Endpoint | Required body fields | From states |
|---|---|---|---|
| Accept | `POST …/:id/accept` | all optional overrides: `machineId`, `approvedStartAt/EndAt`, `operatorEmployeeId`, `bufferBefore/AfterMinutes`, `note` | `SUBMITTED`, `UNDER_REVIEW`, `ALTERNATIVE_PROPOSED` (accepted consent) |
| Reject | `POST …/:id/reject` | `reason` ≥ 10 chars | any non-terminal |
| Hold | `POST …/:id/hold` | `reason` ≥ 10, `reviewAt` | `SUBMITTED`, `UNDER_REVIEW`, `CLARIFICATION_REQUIRED`, `ALTERNATIVE_PROPOSED` |
| Resume | `POST …/:id/resume` | — | `ON_HOLD` only |
| Ask clarification | `POST …/:id/clarification` | `question` ≥ 10 chars | `SUBMITTED`, `UNDER_REVIEW` |
| Propose alternative | `POST …/:id/alternative` | `proposedStartAt/EndAt`, `note` ≥ 10; optional `machineId`, `requirementDelta` | `SUBMITTED`, `UNDER_REVIEW` |

**Clarification example:**

```http
POST /api/v1/machinery-requests/req-9f01-uuid/clarification
```

```json
{ "expectedVersion": 3, "question": "Which crane backup do you have if the JCB is unavailable?",
  "idempotencyKey": "meena-clarify-42" }
```

**Alternative example** — propose instead of rejecting:

```json
{
  "expectedVersion": 4,
  "machineId": "mch-jcb-07",
  "proposedStartAt": "2026-01-06T18:00:00Z",
  "proposedEndAt": "2026-01-06T21:00:00Z",
  "requirementDelta": { "operatorRequired": true },
  "note": "JCB-011 is committed until 17:45; JCB-007 is free after 18:00.",
  "idempotencyKey": "meena-alt-42"
}
```

→ `status: ALTERNATIVE_PROPOSED`; the requester consents or declines (Part
1.8). The proposal is immutable — replacing it supersedes the old row,
preserving history.

## 2.4 Accept — the reservation is born

```http
POST /api/v1/machinery-requests/req-9f01-uuid/accept
```

```json
{ "expectedVersion": 4, "operatorEmployeeId": "emp-karan-uuid",
  "note": "Approved — panels must be barricaded during lifts.", "idempotencyKey": "meena-accept-42" }
```

Inside **one transaction**: reviewer authority + separation → requester
membership/site revalidation → machine `REGISTERED` + `ACTIVE_ENTRY` → live
readiness ∈ {READY, READY_WITH_ADVISORY} + no open maintenance → document
validity across the interval → capacity/attachment suitability → operator
competency for the assignee (or `REQUIRED_UNASSIGNED` state if
`operatorRequired` and none given) → buffers → GiST-exclusion `RESERVED`
insert → events + audit + outbox.

**Response `200`** — request detail with the allocation attached (shape as
in Part 1.10).

**Conflicts:** two overlapping acceptances → exactly one winner. The loser
receives:

```json
{
  "error": {
    "code": "MACHINE_SLOT_CONFLICT",
    "details": {
      "conflictingAllocationCode": "AL-00031",
      "from": "…", "to": "…",
      "refreshedAvailability": {
        "intervals": [ { "state": "reserved", "startUtc": "…", "endUtc": "…" } ],
        "windowEndUtc": "…",
        "hint": "planning truth at response time — refetch GET /machinery/schedule/week before choosing a replacement slot; acceptance revalidates everything"
      }
    }
  }
}
```

The refreshed view is privacy-safe — interval times and states, never the
other party's work title or purpose.

**While the machine has a physically-returned-but-unaccepted allocation**,
every acceptance is rejected with `409 MACHINE_AWAITING_REVIEW_CLOSURE` —
time-independent, overlapping or not.

## 2.5 Handover — custody opens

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

Live gates: `MACHINERY_ARRIVAL_CONFIRM` at the Machinery dept, timing
policy (no handover before `effectiveStartAt − grace`), no other open
custody on the machine, recipient ACTIVE + dept member or named on the
request, operator resolved (`REQUIRED_UNASSIGNED` blocks), live readiness,
photos AVAILABLE + site-scoped.

```json
{ "status": "HANDED_OVER", "handoverAt": "2026-01-06T16:52:14Z",
  "handoverToEmployeeId": "emp-ravi-uuid", "custodyOpen": true, "version": 2 }
```

## 2.6 Evidence reports (work-evidence-enabled companies)

Both report kinds share one surface; `<report>` is `pre-work-report` or
`completion-report`. **The draft PUT is mutable staging only — the submit
endpoint takes the full observation payload again.**

### Draft (optional staging)

```http
PUT /api/v1/machinery-allocations/alloc-3141-uuid/pre-work-report
```

→ same payload shape as submit, minus `idempotencyKey`, plus
`expectedVersion`. Requires `MACHINERY_WORK_REPORT_DRAFT` at the machinery
dept.

### Submit — immutable revision append

```http
POST /api/v1/machinery-allocations/alloc-3141-uuid/pre-work-report/submit
```

```json
{
  "workLocationText": "Yard A — bay 3",
  "observedAt": "2026-01-06T16:55:00Z",
  "sitePhotos": [{ "documentId": "doc-photo-3", "caption": "north bay" }],
  "conditionPhotos": [{ "documentId": "doc-photo-4" }, { "documentId": "doc-photo-5" }],
  "hourMeterReading": "1005.5",
  "hourMeterUnit": "HOURS",
  "hourMeterPhotoDocumentId": "doc-photo-6",
  "odometerReading": null,
  "fuelObservation": { "level": 75, "unit": "PERCENT", "method": "VISUAL_PERCENT" },
  "engineOilObservation": { "level": "NORMAL", "condition": "CLEAN" },
  "hydraulicOilObservation": { "level": "NORMAL" },
  "coolantObservation": { "level": "NORMAL" },
  "damageObservations": [],
  "remarks": "Machine in good order at handover.",
  "supportingDocumentIds": [],
  "idempotencyKey": "meena-prework-42"
}
```

`201` (200 on replay). `MACHINERY_WORK_REPORT_SUBMIT` at the machinery
dept. The completion report adds `workDescription` (≥ 10 chars),
`completedQuantity`, `completedQuantityUnit`, `completionState`
(`COMPLETE`/`PARTIAL`/`NO_WORK`), `issues`. `NO_WORK` relaxes meter/photo
requirements but demands remarks ≥ 10 chars.

**Default policy minimums:** pre-work — ≥1 site photo, ≥2 condition
photos, hour-meter reading + photo when the machine has an hour meter,
fuel observation with explicit method. Completion — ≥2 finished-site
photos, meter readings, work description, completion state. Missing
mandatory evidence → `422 EVIDENCE_POLICY_INCOMPLETE` with a per-field
problem list.

**Server-enforced rules:** company/site/machine/operator/actor are derived
server-side, never client-supplied. Meter reading requires its unit. Every
document id validated — company-owned, `AVAILABLE`, image type, scope
covering the allocation site. `observedAt` is the reported observation
time, never in the future. A meter decrease is rejected (`409
METER_DECREASE_REQUIRES_EXCEPTION`) unless an approved reset exception
exists (Part 2.11).

**Immutability:** each submit appends an immutable revision with a SHA-256
`contentHash`. Reports are never edited in place — correction = edit draft
+ submit again = revision N+1.

**Damage in a completion report:** severity `CRITICAL`/`SAFETY` creates the
`MachineDamageReport` row **and** the protective machine hold in the same
commit — evidence and safety state can never diverge.

## 2.7 Return confirmation — custody closes

A **different** machinery actor confirms — never the submitter, never the
requester:

```http
POST /api/v1/machinery-allocations/alloc-3141-uuid/return-confirm
```

```json
{ "expectedVersion": 7, "conditionObservations": "Verified — scratch logged, no other damage.",
  "idempotencyKey": "suresh-confirm-42" }
```

```json
{ "status": "COMPLETED", "returnConfirmedAt": "2026-01-06T20:40:00Z",
  "actualReleaseAt": "2026-01-06T20:40:00Z", "custodyOpen": false, "version": 8 }
```

Custody is released — but with evidence enabled the machine is **not yet
bookable**: it sits in `AWAITING_REQUESTER_REVIEW` until the requester
accepts (Part 1.13). Confirmation releases custody, never health
restrictions — a critical-damage hold still shows `SAFETY_HOLD`.

## 2.8 Pre-custody terminals, reschedule, extension decisions

| Action | Endpoint | Notes |
|---|---|---|
| Release | `POST …/:id/release` | `RESERVED` only; releases reservation + cancels request atomically; `reason` ≥ 10 |
| No-show | `POST …/:id/no-show` | `RESERVED` only — the recipient never took the machine |
| Cancel allocation | `POST …/:id/cancel` | `RESERVED` only — once custody opens → `409 ALLOCATION_IN_CUSTODY` |
| Reschedule | `POST …/:id/reschedule` | `RESERVED` only — full revalidation |

**Reschedule:**

```json
{ "expectedVersion": 1, "newStartAt": "2026-01-07T06:00:00Z", "newEndAt": "2026-01-07T14:00:00Z",
  "reason": "Pour shifted by the site schedule.", "idempotencyKey": "…" }
```

**Extension decision** (different person than the proposer,
`MACHINERY_OPERATION_EXTENSION_APPROVE`):

```http
POST /api/v1/machinery-allocations/alloc-3141-uuid/extension-decide
```

```json
{ "expectedVersion": 4, "decision": "APPROVED", "idempotencyKey": "suresh-ext-ok" }
```

Approval rechecks the slot on the extended range — conflict → `409
MACHINE_SLOT_CONFLICT`, reservation untouched.

## 2.9 Operator management on the allocation

```http
POST /api/v1/machinery-allocations/alloc-3141-uuid/operator
```

```json
{ "expectedVersion": 1, "action": "ASSIGN",   "operatorEmployeeId": "emp-karan-uuid", "idempotencyKey": "…" }
{ "expectedVersion": 3, "action": "REASSIGN", "operatorEmployeeId": "emp-karan2-uuid",
  "effectiveAt": "2026-01-06T19:00:00Z", "reason": "Shift change.", "idempotencyKey": "…" }
{ "expectedVersion": 5, "action": "END",      "reason": "Operator contract ended.", "idempotencyKey": "…" }
```

The target is re-evaluated live: ACTIVE employee, real `OPERATOR`
competency valid through the horizon, no open custody elsewhere
(`OPERATOR_IN_CUSTODY`), no planned overlap (`OPERATOR_SLOT_CONFLICT`).
`REASSIGN`/`END` during custody requires `effectiveAt` + reason. `END` of a
required operator in custody → `OPERATOR_REQUIRED_IN_CUSTODY`.

## 2.10 The operator registry

| Endpoint | Operation | Notes |
|---|---|---|
| `POST /machinery-operators` | `MACHINERY_OPERATOR_REGISTER` | register profile for an existing employee — creates no login, grants nothing |
| `GET /machinery-operators` / `GET /machinery-operators/:employeeId` | `MACHINERY_OPERATOR_VIEW` | safe rows; detail carries eligibility + per-site suspensions |
| `PATCH /machinery-operators/:employeeId` | `MACHINERY_OPERATOR_UPDATE` | experience start, notes, photo document |
| `POST /machinery-operators/:employeeId/eligibility` | `MACHINERY_OPERATOR_UPDATE` | `{ eligibility: ACTIVE\|INACTIVE, reason ≥10, expectedVersion }` — operator profile only, never the employee record |
| `GET /machinery-operators/:employeeId/history` | `MACHINERY_OPERATOR_HISTORY_VIEW` | assignment + suspension history |

Registration creates the profile only — machine-specific competency
verification (certificates/licences in the employee document system +
competency applicability approval) is the existing gate that makes an
operator assignable.

## 2.11 Meter reset exceptions

```http
POST /api/v1/machines/mch-jcb-11/meter-reset-exceptions
```

```json
{ "meterType": "HOUR_METER", "reason": "Meter replaced after electrical failure at 1005 h.",
  "newBaselineReading": "0", "evidenceDocumentIds": ["doc-invoice-2"] }
```

→ `201 { exceptionId, status: "PENDING" }`. A different machinery actor
decides:

```http
POST /api/v1/machinery/meter-reset-exceptions/:id/decide
```

```json
{ "decision": "APPROVED", "notes": "Replacement invoice verified." }
```

An approved exception re-baselines the meter; the next completion reading
validates against the new baseline.

## 2.12 Machinery-initiated adjustments

For a booking approved 2–4 pm whose work actually ends at 5 pm: approved
slot, actual finish, and late flag all stay truthful — nothing is rewritten.
When Machinery must move the booking itself:

```http
POST /api/v1/machinery-allocations/alloc-3141-uuid/adjustments
```

```json
{ "proposedStartAt": "2026-01-06T17:00:00Z", "proposedEndAt": "2026-01-06T21:00:00Z",
  "reason": "Overrun — reshuffling to the evening window.", "idempotencyKey": "…" }
```

→ `201 { adjustmentId, status, consentRequired }`. Then, in order:

1. Requester consent where terms changed (Part 1.12) — otherwise the
   decision fails `409 CONSENT_REQUIRED`.
2. Decision by a **different** machinery actor
   (`MACHINERY_BOOKING_ADJUSTMENT_DECIDE`):

```http
POST /api/v1/machinery-allocations/alloc-3141-uuid/adjustments/adj-55-uuid/decide
```

```json
{ "decision": "APPROVED", "notes": "Slot verified free.", "idempotencyKey": "…" }
```

**The hard rule:** if a later confirmed booking overlaps the proposed slot,
the adjustment is rejected `409 ADJUSTMENT_CONFLICT` — **the other booking
is never moved or cancelled silently**. It must change through its own
authorized path.

## 2.13 Machinery oversight and planning reads

Machinery employees hold detail-tier schedule coverage through their
department operations:

```http
GET /api/v1/machinery/oversight/machines?siteId=site-a-uuid&limit=50
GET /api/v1/machinery/oversight/machines/mch-jcb-11
GET /api/v1/machinery/oversight/machines/mch-jcb-11/activity?kinds=custody,report&limit=50
GET /api/v1/machinery/schedule/week?categoryId=jcb-cat-uuid&siteId=site-a-uuid
GET /api/v1/machinery/schedule/search?siteId=site-a-uuid&from=…&to=…
```

See Part 3 for the full shapes — the machinery view is the same detail
tier. The activity endpoint composes registration/document events, booking
and custody transitions, operator changes, immutable report submissions,
review decisions, adjustments, damage, holds, placements, and maintenance
into one descending, cursor-paginated timeline.

## 2.14 Monitoring and reminders

```http
GET /api/v1/machinery/monitoring/reminders?status=PENDING&limit=50
POST /api/v1/machinery/monitoring/reminders/:id/retry
GET /api/v1/machinery-allocations/alloc-3141-uuid/reminders
```

Reminder episodes plan automatically around booking milestones
(pre-start, overdue-return, review-pending). Dispatch revalidates live
state — obsolete reminders never fire. `POST …/retry` re-arms a failed
delivery.

## 2.15 What machinery employees are never allowed to do

- Decide a request they themselves submitted (separation), confirm a return
  they submitted, decide their own extension/adjustment/meter-exception
  proposal.
- Move or cancel another confirmed booking through an adjustment — the
  conflict rejection is absolute.
- Appoint the completion-review replacement reviewer — that authority sits
  **at the requesting department**, so machinery users can never appoint
  the reviewer of their own work.
- Edit a submitted report — corrections are new immutable revisions only.
- Grant themselves requester-side authority of any kind.

---
---

# PART 3 — PI/PD FLOW

```
scoped oversight ─▶ schedule grid (detail tier) ─▶ work-report reads
                ─▶ leadership-inheritable decisions ─▶ operator site suspension
                ─▶ replacement-reviewer appointment
```

Anita is a Project Incharge whose approved system role covers Site A's
project. Her authority comes from two sources:

1. **Approved system role scopes** — the project/site assignments of her
   PI/PD role, which feed directly into coverage.
2. **Leadership-inheritable operations** — several machinery operations
   (e.g. `MACHINERY_REQUEST_REVIEW`, inspection report review) are
   inheritable by leadership covering the site.

Coverage is re-resolved on **every** request: an ended assignment or
revoked role closes access immediately.

## 3.1 Scoped machine oversight

### `GET /api/v1/machinery/oversight/machines`

Machines inside her `MACHINERY_SCHEDULE_VIEW` coverage — her authorized
projects/sites. Filters: `siteId`, `projectId`, `categoryId`, `q` (code/name
contains), `cursor`/`limit` (≤ 100).

```json
{
  "items": [
    {
      "machine": { "id": "…", "code": "JCB-011", "name": "JCB 3DX",
                   "category": { "id": "…", "key": "JCB", "name": "JCB" },
                   "ownershipType": "COMPANY_OWNED", "registerState": "ACTIVE_ENTRY",
                   "registrationStatus": "REGISTERED", "version": 3 },
      "site": { "id": "…", "code": "SA", "name": "Site A" },
      "projectId": "…",
      "responsibleDepartment": { "id": "…", "code": "MCH-A", "name": "Machinery A" },
      "readiness": { "state": "READY", "blockerCodes": [], "advisoryCodes": [], "activeHoldCount": 0, "openCriticalDefects": 0 },
      "placement": null,
      "openMaintenanceEpisodes": 0,
      "activeSafetyHolds": 0,
      "currentAllocation": {
        "allocationId": "…", "code": "AL-00042", "status": "IN_USE",
        "approvedStartAt": "2026-01-06T17:00:00Z", "approvedEndAt": "2026-01-06T20:00:00Z",
        "effectiveStartAt": "2026-01-06T16:45:00Z", "effectiveEndAt": "2026-01-06T20:15:00Z",
        "bufferBeforeMinutes": 15, "bufferAfterMinutes": 15,
        "handoverAt": "2026-01-06T16:52:14Z", "workStartedAt": "2026-01-06T17:10:00Z",
        "workFinishedAt": null, "returnedAt": null, "returnConfirmedAt": null,
        "late": false,
        "requestingDepartment": { "id": "…", "code": "ENG-A", "name": "Engineering" },
        "operator": { "employeeCode": "OP-7", "displayName": "Karan S." },
        "operatorState": "ASSIGNED",
        "workReportRequired": true, "completionReviewStatus": "NONE", "workAcceptedAt": null
      },
      "reviewPendingAllocation": null,
      "nextReservation": null,
      "lastRecordedLocation": {
        "text": "Yard A — bay 3", "gpsLat": null, "gpsLng": null,
        "serverRecordedAt": "2026-01-06T16:55:00Z",
        "source": "WORK_REPORT", "isLive": false,
        "reportId": "…", "reportKind": "PRE_WORK", "revision": 1,
        "allocationId": "…", "allocationCode": "AL-00042"
      },
      "availabilityNow": "IN_USE",
      "flags": ["IN_USE"],
      "estimatedNextAvailableAt": "2026-01-06T20:15:00Z",
      "evaluatedAt": "…"
    }
  ],
  "nextCursor": null,
  "evaluatedAt": "…"
}
```

**Truths kept separate in this projection:**

| Fact | Fields | Meaning |
|---|---|---|
| Approved plan | `approvedStartAt/EndAt` | the accepted booking — never rewritten by reality |
| Physical truth | `handoverAt`, `workStartedAt`, `workFinishedAt`, `returnedAt`, `returnConfirmedAt` | what actually happened |
| Occupation bounds | `effectiveStartAt/EndAt` | buffer-inclusive — what blocks other bookings |
| Physical return ≠ closure | `returnConfirmedAt` vs `completionReviewStatus`/`workAcceptedAt` | a machine can be physically back yet unbookable (`reviewPendingAllocation` set) |
| Location truth | `lastRecordedLocation` | **always `isLive: false`** with `source` and `serverRecordedAt` — the last *recorded* position, never live GPS, never to be presented as live |

**Privacy of the broad projection:** no report narrative, no request work
title/purpose, no licence numbers, no contact details, no document storage
paths. A machine outside coverage → **404** on detail, empty page on list —
never a leak of existence.

### `GET /api/v1/machinery/oversight/machines/:id` — one machine, same projection

### `GET /api/v1/machinery/oversight/machines/:id/activity` — the complete history

```http
GET /api/v1/machinery/oversight/machines/mch-jcb-11/activity?kinds=custody,report,review&from=2026-01-01T00:00:00Z&limit=50
```

```json
{
  "items": [
    {
      "id": "ae:…", "at": "2026-01-06T17:10:00Z", "kind": "custody", "action": "WORK_STARTED",
      "actor": { "employeeCode": "ENG-114", "displayName": "Ravi Kumar" },
      "allocationId": "…", "allocationCode": "AL-00042", "requestId": "…",
      "summary": "work started on AL-00042",
      "refs": { "fromStatus": "HANDED_OVER", "toStatus": "IN_USE" },
      "payload": {}
    },
    {
      "id": "ae:…", "at": "2026-01-06T16:58:00Z", "kind": "report", "action": "PRE_WORK_REPORT_SUBMITTED",
      "actor": { "employeeCode": "MCH-3", "displayName": "Meena J." },
      "allocationCode": "AL-00042", "refs": { "revision": 1 }, "payload": {}
    }
  ],
  "nextCursor": null,
  "machine": { "id": "…", "code": "JCB-011", "name": "JCB 3DX" }
}
```

Valid kinds: `registration`, `document`, `booking`, `custody`, `operator`,
`report`, `review`, `adjustment`, `damage`, `hold`, `maintenance`. `kinds`
accepts single, repeated, or comma-joined forms; filtering is exact through
pagination. Only **immutable facts** are history — report drafts never
appear. Damage free-text and photo ids are never inlined; they open through
the typed reads and the document guard.

## 3.2 The seven-day grid — detail tier

```http
GET /api/v1/machinery/schedule/week?siteId=site-a-uuid&categoryId=jcb-cat-uuid&from=2026-01-06T08:00:00Z
```

Same response as Part 1.2, but PI/PD coverage yields `tier: "detail"` —
intervals additionally carry `allocationId`/`allocationCode`, the
`approved` vs `actual` time breakdowns, `requestingDepartment`, and
`responsiblePerson`. The busy tier strips exactly those fields. Timezone,
DST, partial-cell honesty, and the no-promise rule are identical for every
viewer (see Part 1.2).

## 3.3 Work-report and review-status reads

Where her schedule coverage includes the allocation's site, Anita opens —
without any participant role:

```http
GET /api/v1/machinery-allocations/alloc-3141-uuid/pre-work-report
GET /api/v1/machinery-allocations/alloc-3141-uuid/completion-report
GET /api/v1/machinery-allocations/alloc-3141-uuid/completion-review
```

Reports return the full immutable revision history with content hashes.
**Read-only** — oversight confers no mutation authority. Photo evidence
opens through the generic document chain; **sensitive machine documents**
(invoices, rental agreements, deposits) remain behind the typed download
guard (`MACHINERY_PURCHASE_DETAILS_VIEW` at the backing department or
privileged admin) — oversight never bypasses it.

## 3.4 Leadership-inheritable review decisions

`MACHINERY_REQUEST_REVIEW` is leadership-inheritable: a PI/PD covering the
site may take requests under review and decide them through the same
endpoints as machinery staff (Part 2.2–2.4). Every constraint still
applies — separation of duties, expected versions, the full acceptance
pipeline. Nothing about PI/PD authority skips a validation.

**Boundary:** PI/PD may request or manage bookings only where their
existing scoped permissions and department operations allow it — oversight
coverage widens nothing.

## 3.5 Operator site suspension

```http
POST /api/v1/machinery-operators/emp-karan-uuid/site-suspension
```

```json
{ "siteId": "site-a-uuid", "reason": "Safety violation during lift — suspended pending inquiry." }
```

`MACHINERY_OPERATOR_SITE_SUSPEND`. **Site-scoped by construction** — the
row carries `siteId`; suspension at Site A never affects eligibility at
Site B and never disables the employee record. Reinstatement:

```http
POST /api/v1/machinery-operators/emp-karan-uuid/site-reinstatement
```

```json
{ "siteId": "site-a-uuid", "reason": "Inquiry closed — reinstated." }
```

## 3.6 Dispute resolution (independent resolver)

When a completion review is opened as a dispute, resolution requires the
independent `MACHINERY_COMPLETION_DISPUTE_RESOLVE` operation — never the
requester, the submitter, or the disputing reviewer:

```http
POST /api/v1/machinery-allocations/alloc-3141-uuid/completion-review/dispute-resolve
```

```json
{ "decision": "DISPUTE_ACCEPT", "remarks": "Evidence verified against site photos — work accepted.",
  "idempotencyKey": "anita-dispute-1" }
```

`DISPUTE_ACCEPT` closes as accepted; `DISPUTE_REQUIRE_CORRECTION` returns
the report for correction. Either way the resolution binds the disputed
revision with the resolver's identity.

## 3.7 Replacement-reviewer appointment

When the original requester leaves the company mid-closure, an active
in-scope responsible employee or a specifically appointed PI/PD reviewer
can be substituted:

```http
POST /api/v1/machinery-allocations/alloc-3141-uuid/review-replacement
```

```json
{ "delegateEmployeeId": "emp-anita-uuid", "note": "Original requester left the company — PI takes over closure review." }
```

→ `201 { delegateId, status, kind: "PI_PD_REPLACEMENT" }`. Appointment
authority is `MACHINERY_COMPLETION_REVIEW_DELEGATE` **at the requesting
department** — machinery users can never appoint the reviewer of their own
work. `409 REPLACEMENT_NOT_NEEDED` while the original requester or
responsible is still available.

## 3.8 What PI/PD cannot do

- See machines outside their approved scopes — out-of-coverage is a
  404-shaped denial or an empty page, never a leak.
- Bypass the sensitive-document guard — oversight coverage is not document
  authority.
- Mutate work reports, decide their own submissions, or review reports they
  contributed to.
- Exercise machinery-department operations they don't hold — coverage is
  the intersection of operation authority and API permission scopes, and
  leadership inheritance applies only to operations explicitly marked
  inheritable.
- Treat the schedule grid as a promise — like everyone else, their planning
  truth expires the moment the response is sent.

---

## Appendix A — The full allocation lifecycle

```
RESERVED ──handover──▶ HANDED_OVER ──start──▶ IN_USE ──finish──▶ IN_USE
   │                      │                     │           (workFinishedAt)
   │                      │                     │
   │                   return                return        ← custody OPEN in all these
   │                      │                     │
   │                      └───────┬─────────────┘
   │                        return-confirm
   │                              ▼
   │                          COMPLETED  ◀—— custody released
   ├──release──▶ RELEASED  (RESERVED only)
   └──no-show──▶ NO_SHOW   (RESERVED only)

With work evidence enabled, COMPLETED is custody closure only —
the machine stays AWAITING_REQUESTER_REVIEW (unbookable) until
the requester ACCEPT_AND_CLOSEs the completion report.
```

## Appendix B — Notifications the actors receive

| Event | Requester | Machinery staff | PI/PD (scoped) |
|---|---|---|---|
| Request submitted | — | `MACHINE_REQUEST_SUBMITTED` | if in audience scope |
| Request decided (accept/reject/hold/alternative) | yes | actor excluded | — |
| Operator assigned/reassigned/unassigned | yes | yes | — |
| Handover / start / finish | yes | yes | — |
| Return submitted / confirmed | yes | yes | — |
| Extension requested / decided | yes | yes | — |
| Adjustment proposed / consent / decided | yes | yes | — |
| Completion report submitted | yes (review pending) | yes | — |
| Review decision / delegation / replacement | yes | yes | involved parties |
| Overdue / review-pending reminders | yes | yes | — |
| Safety disruption / availability change hints | affected parties | yes | — |

All notifications are small payloads — identifiers + status hints. Clients
refetch protected detail. Unrelated employees receive nothing; access is
revalidated at delivery time.

## Appendix C — Error vocabulary quick reference

| Code | Status | Meaning |
|---|---|---|
| `MACHINE_SLOT_CONFLICT` | 409 | overlapping machine reservation (details carry conflicting allocation + refreshed availability) |
| `OPERATOR_SLOT_CONFLICT` / `OPERATOR_IN_CUSTODY` | 409 | operator double-booked or in open custody |
| `MACHINE_AWAITING_REVIEW_CLOSURE` | 409 | machine physically returned but completion review pending — time-independent block |
| `PRE_WORK_REPORT_REQUIRED` | 409 | `/start` without submitted pre-work evidence |
| `EVIDENCE_POLICY_INCOMPLETE` | 422 | mandatory evidence missing — per-field problem list |
| `MACHINE_NOT_READY` | 409 | readiness gate failed (hold/maintenance/defects) |
| `SELF_DECISION_DENIED` | 403 | requester deciding their own request |
| `REVIEW_SELF_PROHIBITED` | 403 | submitter/contributor reviewing their own report |
| `REVIEW_STALE_REVISION` | 409 | decision binds a superseded revision/hash |
| `REVIEW_ALREADY_CLOSED` | 409 | decision after acceptance |
| `ADJUSTMENT_CONFLICT` | 409 | proposed adjustment overlaps another confirmed booking — never moved silently |
| `CONSENT_REQUIRED` | 409 | adjustment approval before requester consent |
| `ALLOCATION_IN_CUSTODY` | 409 | cancel/release attempted after custody opened |
| `MACHINERY_IDEMPOTENCY_CONFLICT` | 409 | same idempotency key, different payload |
| `METER_DECREASE_REQUIRES_EXCEPTION` | 409 | decreasing meter without approved exception |
| `REPLACEMENT_NOT_NEEDED` | 409 | replacement while requester/responsible still available |

## Reference docs

- [`MACHINE-REQUEST-API.md`](./MACHINE-REQUEST-API.md) — requester create/edit/submit/track/cancel (M2)
- [`MACHINE-REVIEW-ALLOCATION-API.md`](./MACHINE-REVIEW-ALLOCATION-API.md) — inbox, decisions, alternatives, acceptance pipeline (M3)
- [`MACHINE-ALLOCATION-LIFECYCLE-API.md`](./MACHINE-ALLOCATION-LIFECYCLE-API.md) — custody lifecycle (M4)
- [`MACHINE-AVAILABILITY-API.md`](./MACHINE-AVAILABILITY-API.md) — availability projections (M1)
- [`MACHINE-WORK-EVIDENCE-API.md`](./MACHINE-WORK-EVIDENCE-API.md) — evidence, operators, review closure, adjustments (M6)
- [`MACHINE-BOOKING-MONITORING-API.md`](./MACHINE-BOOKING-MONITORING-API.md) — reminders/monitoring (M5)
- [`MACHINE-OVERSIGHT-SCHEDULE-API.md`](./MACHINE-OVERSIGHT-SCHEDULE-API.md) — oversight + seven-day grid + slot search (M7)
- [`MACHINE-BOOKING-END-TO-END-JOURNEY.md`](./MACHINE-BOOKING-END-TO-END-JOURNEY.md) — the same flow told as one continuous story
