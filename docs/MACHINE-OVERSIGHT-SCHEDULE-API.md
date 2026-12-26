# Machine Oversight, Activity History & Seven-Day Schedule — M7 API Guide

**Milestone M7** delivers the scoped supervision and planning surface for
machine booking: oversight lists and detail for PI/PD and Machinery staff, a
composed per-machine activity history, oversight read access to work reports,
a seven-day hourly availability grid in the site's timezone, and category
slot search ("JCB at Site A tomorrow 17:00–20:00").

**Explicitly not in M7, by design:**
- No dashboard or frontend — API surface only.
- No new restriction on the existing request APIs. The seven-day grid is a
  **planning window**, never a booking constraint. A slot outside the grid
  remains bookable through the M2/M3 flow exactly as before; no company
  setting currently makes the grid a hard limit.
- No live tracking. `lastRecordedLocation` is a **recorded fact with its
  source and timestamp** — never live GPS, never labelled as live.
- No new mutation surface. Booking, custody, review, and adjustment
  mutations keep their M2–M6 endpoints; this milestone is read-only plus
  error-envelope enrichment on the existing acceptance conflict.

All requests: `Authorization: Bearer <token>` + `x-company-id: <uuid>`.
All endpoints are versioned under `/api/v1`.

---

## 1. Permission and coverage model

Every M7 route is gated by the `MACHINERY_REQUEST_PORTAL` API permission
(same portal key as M1 — staff, requester, and leadership templates all
carry it). Passing the gate never reveals fleet data by itself: **coverage**
is resolved per request through the single shared M1 rule, anchored on
operation keys:

```
coverage = approvedSystemRoleScopes ∪ (operationCoverage ∩ apiPermissionScopes)
```

| Surface | Anchor operation | Who typically has it |
|---|---|---|
| Oversight list/detail/activity | `MACHINERY_SCHEDULE_VIEW` | Machinery department members (bundle), requester departments (seeded), PI/PD/owner through approved system roles |
| Schedule grid — **detail tier** | `MACHINERY_SCHEDULE_VIEW` | same as above |
| Schedule grid — **busy tier** | `MACHINERY_AVAILABILITY_VIEW` | requester departments (seeded), machinery members |
| Work-report oversight read | `MACHINERY_SCHEDULE_VIEW` coverage at the allocation's site | PI/PD scoped to the project/site, covered machinery staff |

A portal holder with zero coverage sees an **empty set** on list endpoints
(never a 403 — that would leak fleet existence). A machine outside coverage
returns **404** on detail endpoints — the same shape as "does not exist".

Coverage is re-resolved on **every** request: a disabled department
operation, an ended membership, or a revoked role closes access immediately,
including for work-report reads.

### Busy tier vs detail tier (schedule grid)

Both tiers require availability coverage. The grid response marks each
machine's tier explicitly (`tier: 'detail' | 'busy'`):

| Field | detail | busy |
|---|---|---|
| cells (state/partial/exact UTC bounds) | yes | yes |
| intervals: kind, state, exact UTC start/end, openEnded | yes | yes |
| `allocationId`, `allocationCode` | yes | **absent** |
| `approved` / `actual` time breakdowns | yes | **absent** |
| `requestingDepartment` | yes | **absent** |
| `responsiblePerson` | yes | **absent** |

The busy tier is a complete occupancy answer — exact intervals and states —
with every identifying field stripped. A permitted viewer always knows
*when* a machine is occupied; only detail-tier viewers learn *by whom*.

---

## 2. Scoped oversight

### `GET /api/v1/machinery/oversight/machines`

Machines inside the caller's schedule-view coverage.

**Query params:**

| Param | Type | Notes |
|---|---|---|
| `siteId` | uuid | narrows; a site outside coverage yields an empty page, never a leak |
| `projectId` | uuid | narrows |
| `categoryId` | uuid | narrows |
| `q` | string ≤120 | case-insensitive code/name contains |
| `cursor` | string | opaque continuation |
| `limit` | int 1–100, default 50 | page size |

**Response (abridged example):**

```json
{
  "items": [
    {
      "machine": {
        "id": "…", "code": "EXC-001", "name": "Excavator 20T",
        "category": { "id": "…", "key": "EXCAVATOR", "name": "Excavator" },
        "ownershipType": "COMPANY_OWNED", "registerState": "ACTIVE_ENTRY",
        "registrationStatus": "REGISTERED", "photoDocumentId": null, "version": 3
      },
      "site": { "id": "…", "code": "SA", "name": "Site A" },
      "projectId": "…",
      "responsibleDepartment": { "id": "…", "code": "MCH-A", "name": "Machinery A" },
      "readiness": { "state": "READY", "blockerCodes": [], "advisoryCodes": [], "activeHoldCount": 0, "openCriticalDefects": 0 },
      "placement": null,
      "openMaintenanceEpisodes": 0,
      "activeSafetyHolds": 0,
      "currentAllocation": {
        "allocationId": "…", "code": "AL-00031", "status": "IN_USE",
        "approvedStartAt": "…", "approvedEndAt": "…",
        "effectiveStartAt": "…", "effectiveEndAt": "…",
        "bufferBeforeMinutes": 15, "bufferAfterMinutes": 15,
        "handoverAt": "…", "workStartedAt": "…", "workFinishedAt": null,
        "returnedAt": null, "returnConfirmedAt": null, "late": false,
        "requestingDepartment": { "id": "…", "code": "ENG-A", "name": "Engineering" },
        "operator": { "employeeCode": "OP-7", "displayName": "…" },
        "operatorState": "ASSIGNED",
        "workReportRequired": true, "completionReviewStatus": "NONE", "workAcceptedAt": null
      },
      "reviewPendingAllocation": null,
      "nextReservation": null,
      "lastRecordedLocation": {
        "text": "Yard A — bay 3",
        "gpsLat": null, "gpsLng": null,
        "observedAt": null,
        "serverRecordedAt": "2026-12-26T05:42:36.222Z",
        "source": "WORK_REPORT",
        "isLive": false,
        "reportId": "…", "reportKind": "PRE_WORK", "revision": 1,
        "allocationId": "…", "allocationCode": "AL-00031"
      },
      "availabilityNow": "IN_USE",
      "flags": ["IN_USE"],
      "estimatedNextAvailableAt": "2026-12-26T11:57:34.986Z",
      "evaluatedAt": "…"
    }
  ],
  "nextCursor": null,
  "evaluatedAt": "…"
}
```

**Truths the list keeps separate:**
- **Approved vs actual times** — `approvedStartAt/EndAt` are the accepted
  plan; `handoverAt`, `workStartedAt`, `workFinishedAt`, `returnedAt`,
  `returnConfirmedAt` are physical facts. Neither ever rewrites the other.
- **Effective times include buffers** — `effectiveStartAt/EndAt` are the
  buffer-inclusive occupation bounds used by the overlap constraints.
- **Physical return vs requester review** — `returnConfirmedAt` is physical
  custody closure; `completionReviewStatus`/`workAcceptedAt` are the
  requester's evidence decision. A machine can be physically returned and
  still unbookable (`reviewPendingAllocation` is set).
- **Location truth** — `lastRecordedLocation` is always marked
  `isLive: false` with its `source` and `serverRecordedAt`. It is the last
  *recorded* position (from a work report or custody event), never a live
  reading, and must never be presented as one.

**Privacy of the broad projection:** the list never carries report
narrative (`workDescription`), request work title/purpose, licence numbers,
contact details, or document storage paths. The recorded work location text
is the spec-required location truth — visible only to schedule-view-covered
viewers, who already hold the detail authority for the machine.

### `GET /api/v1/machinery/oversight/machines/:id`

Same projection as a list row, plus the machine's recorded location detail
fields, for one machine inside coverage. **404** outside coverage.

### `GET /api/v1/machinery/oversight/machines/:id/activity`

The composed per-machine history: machine registration/document events,
booking/request events, custody transitions, operator changes, immutable
report submissions, completion-review decisions, adjustments, damage
reports, safety holds, placements, and maintenance episodes — merged into
one descending timeline.

**Query params:**

| Param | Type | Notes |
|---|---|---|
| `kinds` | see below | filter to a subset of kinds |
| `allocationId` | uuid | restrict to one allocation's history |
| `from` / `to` | ISO date-time | time window |
| `cursor` | string | opaque continuation |
| `limit` | int 1–200, default 50 | page size |

**`kinds` encoding** — all three client shapes are accepted:
`kinds=custody` (single), `kinds=custody&kinds=booking` (repeated),
`kinds=custody,booking` (comma-joined). Valid kinds: `registration`,
`document`, `booking`, `custody`, `operator`, `report`, `review`,
`adjustment`, `damage`, `hold`, `maintenance`. An entirely-unknown selection
is an **empty match set, never an unfiltered timeline**. Kind filtering is
pushed into the per-source queries, so cursor pages are exact — a page can
never under-fill because excluded kinds dominated a fetch.

**Response item:**

```json
{
  "items": [
    {
      "id": "ae:…",
      "at": "2026-12-26T05:42:36.342Z",
      "kind": "custody",
      "action": "WORK_STARTED",
      "actor": { "employeeCode": "ENG-3", "displayName": "…" },
      "allocationId": "…", "allocationCode": "AL-00031", "requestId": "…",
      "summary": "work started on AL-00031",
      "refs": { "fromStatus": "HANDED_OVER", "toStatus": "IN_USE" },
      "payload": { }
    }
  ],
  "nextCursor": null,
  "machine": { "id": "…", "code": "EXC-001", "name": "Excavator 20T" }
}
```

Only **immutable facts** are history: report *drafts* never appear — a
mutable staging state is not an event. Actors resolve to `employeeCode` +
`displayName` only. Damage-report free text and photo document ids are never
inlined — they open through the typed damage-report read and the document
download guard respectively.

---

## 3. Work-report oversight reads

The M6 work-report read authority is extended: a caller whose
`MACHINERY_SCHEDULE_VIEW` coverage includes the allocation's site may open
reports, revision history, and review status even without a participant
role. Concretely, these existing endpoints now additionally accept the
oversight authority:

- `GET /api/v1/machinery-allocations/:id/pre-work-report` — report + full
  immutable revision history with content hashes.
- `GET /api/v1/machinery-allocations/:id/completion-report` — same.
- `GET /api/v1/machinery-allocations/:id/completion-review` — closure/return
  status.

Mutation authority is unchanged — oversight is read-only. Photo and document
access keeps its existing rules: site-scoped evidence images open through
the generic document permission chain; **sensitive machine documents**
(invoices, rental agreements, deposits) remain behind the typed download
guard (`MACHINERY_PURCHASE_DETAILS_VIEW` at the backing department, or a
privileged admin role) — oversight coverage does **not** bypass it.

---

## 4. Seven-day hourly schedule grid

### `GET /api/v1/machinery/schedule/week`

**Query params** — exactly one selector form:

| Param | Type | Notes |
|---|---|---|
| `machineId` | uuid | single-machine grid |
| `categoryId` + `siteId` | uuid | category-at-site grid, ≤ 50 machines (`truncated` flags overflow) |
| `from` | ISO date-time | default: now. The window covers the seven **calendar days** (site timezone) beginning with the date containing this instant |

### Timezone rules — read before rendering a calendar

- The zone resolves **site `timezone` → project `timezone` → `Asia/Kolkata`**
  (the same fallback chain as attendance business dates). The response
  reports both `timeZone` and `timeZoneSource`.
- Days are **wall-clock calendar days in that zone** — not rolling 24-hour
  windows. `days[0].date` is the zone's calendar date containing `from`
  (e.g. `2026-01-10T02:00:00Z` is still January 9 in New York).
- Every cell carries its **exact UTC start/end instants**. Cells are display
  groupings only; occupancy truth is in `intervals`.
- **DST spring-forward**: the nonexistent hour is omitted from the day and
  listed in `skippedHours` (e.g. March 8, 2026 in America/New_York has 23
  cells; hour 2 is skipped; hour 1's cell ends exactly where hour 3 begins —
  `2026-03-08T07:00:00Z`).
- **DST fall-back**: the repeated hour is **one honest cell spanning both
  occurrences** — hour 1 on November 1, 2026 runs `05:00Z → 07:00Z` (two
  elapsed hours). Nothing is duplicated, nothing is lost.
- Booking instants are always exact UTC regardless of zone behavior.

### Response shape

```json
{
  "window": {
    "timeZone": "Asia/Kolkata",
    "timeZoneSource": "project",
    "requestedAt": "…", "startUtc": "…", "endUtc": "…",
    "semantics": "Seven calendar days in the site timezone … acceptance revalidates everything.",
    "days": [
      {
        "date": "2026-12-26",
        "skippedHours": [],
        "cells": [
          { "hour": 0, "startUtc": "2026-12-25T18:30:00.000Z", "endUtc": "2026-12-25T19:30:00.000Z" }
        ]
      }
    ]
  },
  "site": { "id": "…", "code": "SA", "name": "Site A" },
  "machines": [
    {
      "machine": { "id": "…", "code": "EXC-001", "name": "…", "subcategory": null, "ownershipType": "COMPANY_OWNED" },
      "tier": "detail",
      "availabilityNow": "IN_USE",
      "flags": ["IN_USE"],
      "readinessState": "READY",
      "cells": [
        {
          "date": "2026-12-26", "hour": 9,
          "startUtc": "…", "endUtc": "…",
          "state": "in_use",
          "states": ["in_use"],
          "partial": true
        }
      ],
      "intervals": [
        {
          "kind": "CUSTODY",
          "state": "in_use",
          "startUtc": "2026-12-26T05:42:35.869Z",
          "endUtc": null,
          "openEnded": true,
          "allocationId": "…", "allocationCode": "AL-00031",
          "approved": { "startUtc": "…", "endUtc": "…" },
          "actual": { "handoverAt": "…", "workStartedAt": "…", "workFinishedAt": null, "returnedAt": null, "returnConfirmedAt": null },
          "requestingDepartment": { "id": "…", "code": "ENG-A", "name": "Engineering" },
          "responsiblePerson": { "employeeCode": "ENG-3", "displayName": "…" }
        }
      ]
    }
  ],
  "machineCount": 1,
  "truncated": false,
  "evaluatedAt": "…"
}
```

### Cell semantics — never trust a green hour blindly

- `cells[].state` is the cell's **dominant** occupancy state; `states` is the
  full set of concurrent facts (a cell can be simultaneously `in_use` and
  `safety_hold`).
- **`partial: true` means an occupied interval overlaps only part of the
  cell.** A booking may start or end between hour marks — a partially
  occupied cell is **never** `available`, and an hour boundary inside the
  cell is never implied free. For exact boundaries, read `intervals`.
- **Cell states**: `available`, `reserved`, `handed_over`, `in_use`,
  `overdue`, `awaiting_return_confirmation`, `awaiting_requester_review`,
  `safety_hold`, `garage`, `maintenance`, `not_ready`, `unavailable`.
- Machine-level facts (`safety_hold`, `garage`, `maintenance`, `not_ready`,
  `unavailable`) apply to every cell while the fact is active.
- **Open-ended occupation is honest**: overdue custody and pending requester
  review emit intervals with `endUtc: null` and `openEnded: true` — the
  machine is occupied until a human act closes it, and cells after the
  planned end stay busy. The grid never implies release at the scheduled
  end.

### Interval truths

| kind | meaning |
|---|---|
| `RESERVATION` | accepted booking not yet handed over; bounds are buffer-inclusive effective times, `approved` holds the accepted slot separately |
| `CUSTODY` | physical custody (handed over / in use / overdue / awaiting return confirmation); starts at the handover fact |
| `REVIEW_PENDING` | physical return confirmed, requester acceptance outstanding — open-ended |

Approved booking times and actual work times are **always separate fields**:
`approved` is the accepted plan, `actual` is the physical record. Buffers
apply to reservation/custody occupation only, never to the displayed
approved slot.

### The no-promise rule

Everything in the grid is **evaluated at response time** (`evaluatedAt`). A
free cell or interval can be taken by a concurrent acceptance the moment
after the response is sent. The grid never promises future availability —
the acceptance transaction is the only authority, and clients must treat a
409 conflict as the normal price of contested planning.

---

## 5. Category slot search

### `GET /api/v1/machinery/schedule/search`

"JCB at Site A tomorrow, 17:00–20:00" — candidate machines with each
candidate's exact slot result.

**Query params:**

| Param | Type | Notes |
|---|---|---|
| `siteId` | uuid | required; outside coverage → empty candidates, never a leak |
| `categoryId` | uuid | narrow to one category |
| `q` | string | machine code/name contains |
| `from`, `to` | ISO date-time | required; span ≤ 7 days (422 beyond) |
| `limit` | int 1–50 | candidate cap (default 50) |

**Response:**

```json
{
  "siteId": "…",
  "slot": { "from": "…", "to": "…" },
  "candidates": [
    {
      "machine": { "id": "…", "code": "EXC-001", "name": "…", "subcategory": null },
      "availabilityNow": "AVAILABLE",
      "flags": [],
      "readinessState": "READY",
      "slot": { "from": "…", "to": "…", "available": true, "conflicts": [] }
    }
  ],
  "candidateCount": 3,
  "truncated": false,
  "semantics": "Point-in-time evaluation only — … the acceptance transaction is the only authority.",
  "evaluatedAt": "…"
}
```

- Candidates are ordered **bookable-first** (stable by machine code).
- `slot.available` evaluates the exact requested instants: readiness,
  forward document validity, active holds/placements, open custody, review
  pendings, buffer-inclusive overlap with live reservations — the same M1
  derivation the acceptance path uses.
- The search never reserves anything. Two users can read the same green
  slot; at most one acceptance wins.

---

## 6. From a selected slot to a booking — the journey

1. **Plan** — `GET /machinery/schedule/search?siteId=…&categoryId=…&from=…&to=…`
   (or browse the week grid). Choose a candidate machine whose
   `slot.available` is true.
2. **Draft** — `POST /api/v1/machinery-requests` (M2 contract):
   ```json
   {
     "siteId": "…", "requestingDepartmentId": "…",
     "selectionMode": "MACHINE", "machineId": "<chosen machine>",
     "workTitle": "…", "purpose": "LIFTING",
     "requestedStartAt": "<slot.from>", "requestedEndAt": "<slot.to>",
     "operatorRequired": false, "priority": "NORMAL",
     "idempotencyKey": "…"
   }
   ```
   The slot instants copy verbatim — the request API imposes no
   seven-day window restriction. PI/PD may request only where their existing
   scoped permissions and department operations allow it; nothing in M7
   widens or narrows that.
3. **Submit** — `POST /api/v1/machinery-requests/:id/submit` with
   `{ "expectedVersion": … }`.
4. **Review** — machinery staff review and decide through the M3 inbox.
   Acceptance re-runs **every** check inside the transaction: readiness,
   forward validity, holds, operator competency, and the overlap exclusion
   constraints.
5. **Race** — two concurrent acceptances of the same slot: exactly one
   succeeds. The loser receives **409 `MACHINE_SLOT_CONFLICT`** (or
   `OPERATOR_SLOT_CONFLICT`) whose details carry the conflicting
   allocation's code and interval **and a refreshed safe availability view**:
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
   Error privacy is preserved end-to-end: no work title, purpose, or
   requester identity ever appears in the conflict envelope; the refreshed
   intervals are the **safe tier** (state + exact instants only).

---

## 7. Realtime and notifications

M7 adds no new event vocabulary — the lifecycle coverage was completed in
M3–M6 and is verified end-to-end here. All of these flow through the
durable outbox into in-app notifications and websocket pushes:

| Lifecycle moment | Event type |
|---|---|
| Request submitted / cancelled / expired | `MACHINE_REQUEST_SUBMITTED` / `_CANCELLED` / `_EXPIRED` |
| Decision (accept/reject/hold/resume/clarify/alternative) | `MACHINE_REQUEST_ACCEPTED` / `_REJECTED` / `_ON_HOLD` / `_RESUMED` / `_CLARIFICATION_*` / `_ALTERNATIVE_*` |
| Operator assignment / reassignment / unassignment | `MACHINE_ALLOCATION_OPERATOR_ASSIGNED` / `_REASSIGNED` / `_UNASSIGNED` |
| Handover / start / finish | `MACHINE_ALLOCATION_HANDED_OVER` / `_WORK_STARTED` / `_WORK_FINISHED` |
| Return submitted / confirmed | `MACHINE_ALLOCATION_RETURN_SUBMITTED` / `_RETURN_CONFIRMED` |
| Late work (return overdue) | `MACHINE_ALLOCATION_REMINDER_LATE_RETURN` (+ the M5 reminder family) |
| Cancellation / release / no-show / reschedule / extension | `MACHINE_ALLOCATION_CANCELLED` / `_RELEASED` / `_NO_SHOW` / `_RESCHEDULED` / `_EXTENSION_*` |
| Review decision / dispute / delegation | `MACHINE_COMPLETION_REVIEW_ACCEPT_AND_CLOSE` / `_RETURN_FOR_CORRECTION` / `_DISPUTE_OPENED`; `MACHINE_COMPLETION_DISPUTE_*`; `MACHINE_COMPLETION_DELEGATE_APPOINTED` |
| Availability-refresh hint to schedule viewers | `MACHINE_AVAILABILITY_CHANGED` |

Delivery rules (unchanged, verified): audiences are computed inside the
mutation transaction **and revalidated at delivery time** — a revoked
membership or disabled operation between write and delivery closes the
notification. Payloads carry small identifiers and status hints
(`allocationId`, `allocationCode`, `machineId`, `siteId`, `appPath`) —
clients refetch the protected detail; work titles, purposes, operator
personal details, and report text never travel in notifications. Nothing in
the notification stream claims live machine movement: custody events are
booking facts, not position readings.

---

## 8. Bounds and query discipline

- Oversight list: ≤ 100 per page; activity: ≤ 200 per page; both
  cursor-paginated with stable `(at, id)` ordering.
- Week grid: 7 days fixed, ≤ 50 machines per request (`truncated` marks
  overflow). All facet loads are batched — query count is constant in the
  machine count; machine-hour-per-cell fan-out happens in memory from four
  indexed queries (allocations, placements, episodes, holds), never as a
  query per machine-hour.
- Search: slot span ≤ 7 days, ≤ 50 candidates.
- Cursor invalid input → 422 with a precise field error; inverted time
  windows → 422.
