# Machinery Review & Reservations — M3 API Guide

**Milestone M3 — Machinery Review, Request Decisions, Alternatives, and
Confirmed Reservations.** Requests can now be reviewed and reserved.
RESERVED means booked for the approved interval; actual custody and use are
not yet recorded. Handover/start/return remain M4.

This document is the reviewer- and reservation-facing contract: the review
inbox, every decision action, alternative proposals and requester consent,
the atomic acceptance pipeline, and the allocation read/cancel surface.
Requester-side create/edit/submit/track is documented in
[`MACHINE-REQUEST-API.md`](./MACHINE-REQUEST-API.md). Everything runs on the
M1 schema — no new migration was required for M3.

---

## 1. Extended lifecycle

```
DRAFT ──submit──▶ SUBMITTED ──review──▶ UNDER_REVIEW ──accept──▶ ACCEPTED
                    │  ▲                   │  ▲                     │
                    │  └─────respond───────┘  │                     │ cancel
                    │     (clarification)     │                     ▼
                    ├────clarification──▶ CLARIFICATION_REQUIRED   CANCELLED
                    ├────hold───────────▶ ON_HOLD ──resume──▶ UNDER_REVIEW
                    ├────alternative────▶ ALTERNATIVE_PROPOSED
                    │                          │          │
                    ├────reject (from any non-terminal state)────▶ REJECTED
                    │                     consent: ACCEPTED ──▶ ACCEPTED
                    │                     consent: DECLINED ──▶ UNDER_REVIEW
                    ▼
                 CANCELLED (from DRAFT … ACCEPTED)
```

| Status | Meaning | Capacity held? |
|---|---|---|
| `DRAFT` | owner-editable | no |
| `SUBMITTED` | in the Machinery queue | no |
| `UNDER_REVIEW` | reviewer opened / resumed / answered | no |
| `ON_HOLD` | parked by Machinery — must **resume** before acceptance | no |
| `CLARIFICATION_REQUIRED` | waiting on the requester — must **respond** before acceptance | no |
| `ALTERNATIVE_PROPOSED` | immutable proposal awaiting requester consent | no |
| `ACCEPTED` | decided; exactly one `RESERVED` allocation exists | **yes** |
| `REJECTED` / `CANCELLED` / `EXPIRED` | terminal | no |

Only `ACCEPTED` holds capacity — every earlier state reserves nothing.

---

## 2. Authority model

Route gate for everything below: `MACHINERY_REQUEST_PORTAL` at any scope —
the same least-privilege key as the requester surface. The service then
enforces, **live on every call**:

1. The caller is an **ACTIVE employee** of the tenant.
2. The required **operation is effective at the routed Machinery
   department** (decision actions) or at the requesting department
   (requester-side respond/consent).
3. **API-permission site coverage intersects the request site** — an API
   grant at Site A plus an operation at Site B authorizes neither.
4. `decisionByPrincipalId ≠ requesterPrincipalId` on every decision —
   self-approval is `403 SELF_DECISION_DENIED` regardless of authority
   source (a requester who is also machinery staff must use the requester
   path, never the review path).

### Operation keys per action

| Endpoint | Operation | Leadership-inheritable? |
|---|---|---|
| `GET /machinery-requests/inbox`, `POST …/review` | `MACHINERY_REQUEST_REVIEW` | **yes** — PI/PD coverage works |
| `POST …/accept` | `MACHINERY_REQUEST_ACCEPT` | **yes** |
| `POST …/reject` | `MACHINERY_REQUEST_REJECT` | **no** — member/direct/scoped grant only |
| `POST …/hold` | `MACHINERY_REQUEST_HOLD` | **no** |
| `POST …/resume` | `MACHINERY_REQUEST_RESUME` | **no** |
| `POST …/clarification` | `MACHINERY_REQUEST_CLARIFICATION_REQUEST` | **yes** |
| `POST …/clarification/respond` | `MACHINERY_REQUEST_CLARIFICATION_RESPOND` at the **requesting** dept + requester ownership + membership | yes (but ownership binds it to the requester anyway) |
| `POST …/alternative` | `MACHINERY_REQUEST_ALTERNATIVE_PROPOSE` | **yes** |
| `POST …/alternative/decide` | `MACHINERY_REQUEST_ALTERNATIVE_ACCEPT` at the **requesting** dept + requester ownership + membership | yes (bound by ownership) |
| `POST …/accept` with `operatorEmployeeId` | also requires `MACHINERY_OPERATOR_ASSIGN` at the machinery dept | per catalogue |
| `GET /machinery-allocations*` | `MACHINERY_ALLOCATION_VIEW` at machinery **or** requesting dept, or requester-of-record | per catalogue |
| `POST /machinery-allocations/:id/cancel` | `MACHINERY_ALLOCATION_CANCEL` at the machinery dept + site scope + not the requester | per catalogue |

The evaluator resolves membership grants, leadership coverage (only when
the catalogue marks the key `leadershipInheritable` and non-`sensitive`),
backed direct grants, and scoped grants with use-time verification — PI/PD
acceptance follows that policy with no special-casing. An ended membership
or a disabled department operation denies at request time.

---

## 3. Review inbox

### `GET /machinery-requests/inbox`

Paginated queue of **submitted** work routed to Machinery departments where
the caller effectively holds `MACHINERY_REQUEST_REVIEW`. Drafts never
appear (`status=DRAFT` filtering returns an empty page). Callers with no
review authority get `{items:[], nextCursor:null}`, not an error.

**Filters** (all optional, `limit` 1–100 default 50):

| Param | Meaning |
|---|---|
| `departmentId` | restrict to one routed Machinery dept — `403 OPERATION_NOT_ASSIGNED` if the caller lacks `REVIEW` there |
| `siteId`, `projectId` | request site / project |
| `status` | any non-DRAFT status literal |
| `priority` | `LOW` `NORMAL` `HIGH` `URGENT` |
| `machineId`, `categoryId` | requested machine / category |
| `submittedFrom`, `submittedTo` | `submittedAt` bounds (inclusive) |
| `requestedFrom`, `requestedTo` | requested-window overlap (`requestedEndAt > from`, `requestedStartAt < to`) |
| `cursor`, `limit` | keyset pagination on `(submittedAt ASC, id ASC)` |

**Response:** `{items: [summary…], nextCursor}` — each item is the safe
summary (request number, machine/category, site, requesting/routed
departments, requested interval, purpose, priority, `status`, `version`,
`submittedAt`, decided-machine/interval fields when accepted). Detail and
history reuse `GET /machinery-requests/:id` and `…/history` — reviewers get
read authority there automatically through effective `REQUEST_REVIEW`.

---

## 4. Decision actions

All under `POST /api/v1/machinery-requests/:id/…`. Every body requires
`expectedVersion` (int ≥ 0, the request's current `version`) and
`idempotencyKey` (string ≤80). Responses are the request detail plus
`replayed:true|false`; accept/consent also return `allocation`.

| Action | Allowed from | To | Required remarks |
|---|---|---|---|
| `…/review` | `SUBMITTED` | `UNDER_REVIEW` | — |
| `…/reject` | `SUBMITTED`, `UNDER_REVIEW`, `ON_HOLD`, `CLARIFICATION_REQUIRED`, `ALTERNATIVE_PROPOSED` | `REJECTED` | `reason` ≥10 chars |
| `…/hold` | `SUBMITTED`, `UNDER_REVIEW` | `ON_HOLD` | `reason` ≥10 + `reviewAt` (when review resumes) |
| `…/resume` | `ON_HOLD` | `UNDER_REVIEW` | — |
| `…/clarification` | `SUBMITTED`, `UNDER_REVIEW` | `CLARIFICATION_REQUIRED` | `question` ≥10 |
| `…/clarification/respond` | `CLARIFICATION_REQUIRED` | `UNDER_REVIEW` | `answer` ≥1 (requester only; optional `attachmentDocumentIds` merge into the request's evidence set — revalidated like create attachments) |
| `…/alternative` | `SUBMITTED`, `UNDER_REVIEW`, `ALTERNATIVE_PROPOSED` | `ALTERNATIVE_PROPOSED` | `note` ≥10 + `proposedStartAt`/`proposedEndAt`; optional `machineId`, `requirementDelta` |
| `…/alternative/decide` | `ALTERNATIVE_PROPOSED` | `ACCEPTED` or `UNDER_REVIEW` | `alternativeId` + `decision` (`ACCEPTED`/`DECLINED`) |
| `…/accept` | `SUBMITTED`, `UNDER_REVIEW` | `ACCEPTED` | — |

Every decision appends a `MachineRequestEvent` (immutable), an `AuditLog`
entry, and — where the matrix requires — an `OutboxEvent`, all **inside the
same transaction** as the guarded state change.

**No silent changes.** Ordinary `accept` takes the request *as requested*:
passing `machineId` that differs from the requested machine, or
`approvedStartAt`/`approvedEndAt` differing from the requested interval,
fails **422** — material changes must go through the alternative flow.
`accept` *does* accept an explicit `machineId` for `CATEGORY`-mode requests
(it must match the requested category), `operatorEmployeeId` (requires the
extra `OPERATOR_ASSIGN` grant), `bufferBeforeMinutes`/`bufferAfterMinutes`
(0–720), and `note`.

### Rejection notification

Reject supersedes any pending alternative and notifies the requester side
with email (see §9).

---

## 5. Alternatives — immutable consent

An alternative is an **immutable proposal**: proposed machine (optional;
required when the request was CATEGORY-mode — a category request can't be
consented without a concrete machine), proposed interval, typed
`requirementDelta` (`capacityRequirement`, `attachmentRequirement`,
`operatorRequired`), proposer, and `note` ≥10.

```json
POST /machinery-requests/{id}/alternative
{
  "expectedVersion": 4,
  "machineId": "8b1…",
  "proposedStartAt": "2026-04-12T06:00:00.000Z",
  "proposedEndAt":   "2026-04-12T12:00:00.000Z",
  "requirementDelta": { "operatorRequired": true },
  "note": "Requested unit is committed; offering the sister 20T excavator.",
  "idempotencyKey": "alt-7f3c"
}
```

Rules:

- The proposed machine must sit at the request site (`409
  CROSS_SITE_NOT_SUPPORTED`) and belong to the routed Machinery department
  (422 otherwise).
- Proposing on `ALTERNATIVE_PROPOSED` **supersedes** the earlier PENDING
  row — it stays in history marked `SUPERSEDED`; it is never edited or
  deleted. Consent to a superseded/declined row fails `409
  MACHINERY_VERSION_CONFLICT`.
- Consent binds the **exact alternative id + the request version**.
  `decision: DECLINED` → request back to `UNDER_REVIEW`, reviewers are
  notified, the alternative is `DECLINED`.
- `decision: ACCEPTED` runs the **full acceptance pipeline** on the
  proposed machine/interval/delta — the same revalidation, readiness,
  evidence, operator, and constraint checks as ordinary accept. If the
  proposed slot has been taken since, the consent is **409
  `MACHINE_SLOT_CONFLICT` with no allocation and no false consent** — the
  request stays `ALTERNATIVE_PROPOSED` and the alternative stays
  `PENDING`.
- Requester consent to a reviewer-proposed alternative is **not**
  self-approval: the proposal was authored by a different principal and the
  reservation is created under the reviewer's decision authority.

---

## 6. Acceptance pipeline (one transaction)

`POST …/accept` and alternative-consent share `runAcceptance`:

1. Reviewer authority + separation of duties (pre-checked, re-guarded by
   the version).
2. `SELECT … FOR UPDATE` on the `Machine` row — the same lock the
   safety-hold/clearance write paths take, so a racing hold serialize
   against acceptance.
3. Guarded transition `SUBMITTED|UNDER_REVIEW → ACCEPTED` (or
   `ALTERNATIVE_PROPOSED → ACCEPTED` for consent), `version+1`,
   `decisionIdempotencyKey` recorded.
4. Requester revalidation: still an ACTIVE employee and a **current
   member** of the requesting department; requesting department still
   ACTIVE and covering the site.
5. Machine revalidation: same site (`409 CROSS_SITE_NOT_SUPPORTED`),
   belongs to the routed dept (`409 MACHINE_BACKING_DEPT_INVALID`),
   `REGISTERED` + `ACTIVE_ENTRY` (`409 MACHINE_NOT_ACTIVE`), category match
   for CATEGORY requests (422).
6. Requirement suitability: capacity value/unit must satisfy the merged
   requirement; attachment keys must be declared on the machine's
   `specifications.attachments` when that list exists.
7. **B3 readiness** via `evaluateReadiness` — must be `READY` or
   `READY_WITH_ADVISORY`; anything else is `409 MACHINE_NOT_READY` (with
   `details.blockers`/`configurationGaps`). Open maintenance episodes —
   advisory in readiness output — independently block with `409
   MAINTENANCE_EPISODE_OPEN`.
8. **Forward evidence validity** — a mandatory artifact valid today but
   expiring inside the approved interval is `409
   EVIDENCE_EXPIRES_IN_WINDOW`. Readiness is never extrapolated into the
   future; this is a deterministic validity check.
9. Operator: `operatorRequired` (or the delta) without an operator →
   allocation is `REQUIRED_UNASSIGNED` — the machine still reserves, but
   handover cannot proceed until resolved (M4 enforces). An assigned
   operator passes the real `OPERATOR` competency model — anything but
   `VERIFIED` is `409 OPERATOR_NOT_QUALIFIED`, and an applicability or
   backing document expiring in-window is `409
   EVIDENCE_EXPIRES_IN_WINDOW`. Operator assignment needs
   `MACHINERY_OPERATOR_ASSIGN`.
10. Buffers: `bufferBeforeMinutes`/`bufferAfterMinutes` from the request or
    `MachineBookingSettings` (default 15/15) → `effectiveStart =
    reservedStart − before`, `effectiveEnd = reservedEnd + after`.
11. `MachineAllocation(status=RESERVED)` insert — the PostgreSQL
    **exclusion constraints** on machine and operator `[)` ranges are the
    final arbiter; a violation rolls back everything and maps to `409
    MACHINE_SLOT_CONFLICT` / `409 OPERATOR_SLOT_CONFLICT` (with
    `details.conflictingAllocationCode`, `from`, `to` when diagnosable) or
    `409 ALLOCATION_IN_CUSTODY` for open-custody collisions.
12. Request event `ACCEPTED`, allocation event `RESERVED`, two audit
    entries (`MACHINE_REQUEST_ACCEPTED`, `MACHINE_ALLOCATION_RESERVED`),
    outbox `MACHINE_REQUEST_ACCEPTED` (+ `MACHINE_AVAILABILITY_CHANGED`
    refresh hint) — all in the same transaction.

Concurrent accepts on one request produce **exactly one winner** — the
loser gets `409`. A slot conflict rolls back decision, allocation, events,
audit, and outbox atomically.

---

## 7. Reservation surfaces

### `GET /machinery-allocations`

Authorized list. A row is visible when the caller is the requester-of-record
or holds effective `MACHINERY_ALLOCATION_VIEW` at the machinery or
requesting department, **and** the caller's API scope covers the
allocation's site. Filters: `machineId`, `siteId`, `departmentId`
(machinery), `requestingDepartmentId`, `status`, `from`/`to`
(effective-range overlap), `cursor`/`limit` (keyset `(createdAt,id) DESC`).

Items are safe projected summaries — `id`, `code`, `requestId`/`requestCode`,
`requestStatus`, `machine {id,code,name}`, site/project ids,
`requestingDepartment`/`machineryDepartment` `{id,code,name}`,
`responsibleEmployee`, `reservedStartAt`/`reservedEndAt`, buffers,
`effectiveStartAt`/`effectiveEndAt`, `expectedReleaseAt`
(= `effectiveEndAt` — no custody data exists yet), `operatorEmployeeId`,
`operator` ref, `operatorState`, `operatorPending`, `status`, `version`,
timestamps. Work descriptions, work details, and private fields are never
exposed — those stay behind request read authority.

### `GET /machinery-allocations/:id` · `…/history`

Same authority rule; unauthorized → **404** (existence not leaked).
History returns the allocation event stream (`RESERVED`, `CANCELLED`, …)
with actor refs.

### `POST /machinery-allocations/:id/cancel`

Machinery-side release of a `RESERVED` allocation — requires
`MACHINERY_ALLOCATION_CANCEL` at the routed dept, API scope covering the
site, `reason` ≥10, `expectedVersion`, `idempotencyKey`, and the caller
must not be the requester (`403 SELF_DECISION_DENIED` — requesters cancel
through `POST /machinery-requests/:id/cancel`).

**Coordination:** the allocation goes `CANCELLED` and the linked `ACCEPTED`
request goes `CANCELLED` **in the same transaction** — a race between the
requester path and the machinery path can never leave an accepted request
holding an unintended live reservation. Original decisions and history are
preserved; availability is always re-derived from durable state.
Custody states (`HANDED_OVER` onward) return `409 ALLOCATION_IN_CUSTODY` —
those need the M4 return/release paths.

The requester-side cancel (`POST /machinery-requests/:id/cancel`) covers
`DRAFT … ACCEPTED`; on an accepted request it locks the machine row and
cancels the `RESERVED` allocation in the same transaction.

---

## 8. Concurrency & idempotency

- `expectedVersion` is the optimistic-concurrency guard on every mutation —
  `409 MACHINERY_VERSION_CONFLICT` on staleness.
- Every decision stores `decisionIdempotencyKey =
  "{action}:{clientKey}"`. A replay with the **same key** after a lost
  response returns `200 {…, replayed:true}` with the committed state and
  allocation — no duplicate event, audit, outbox, or second allocation. A
  **different key** on a decided request is a real `409`.
- Outbox `eventKey`s are versioned (`mreq:{id}:{action}:{version}`,
  `malloc:{id}:cancelled:{version}`) so retries dedupe while genuine later
  actions (a future resubmission cycle, a re-proposed alternative) are never
  suppressed.
- Acceptance transaction order: machine row lock → guarded transition →
  revalidations → constrained insert. The lock ordering matches the
  safety-hold/clearance write paths — a racing safety hold either lands
  before acceptance (readiness fails) or after (the reservation exists and
  availability reflects it).

---

## 9. Notifications

All delivery flows through the durable outbox → inbox + realtime gateway +
verified-email pipeline. **No direct socket/SMTP sends inside
transactions**, and a delivery failure never undoes a committed booking.
Recipients are resolved live (currently-effective operation holders, ACTIVE
employees only), deduped across overlapping roles, and delivery-time access
revalidators (`MACHINE_REQUEST`, `MACHINE_ALLOCATION`) re-check current read
authority before any inbox row lands — a revoked reviewer/requester gets
nothing even though the event was emitted to them.

| Event | Recipients | Email |
|---|---|---|
| `MACHINE_REQUEST_SUBMITTED` | reviewers at routed dept (excl. requester) | no |
| `MACHINE_REQUEST_ACCEPTED` | requester + responsible + supervisor + assigned operator + reviewers/PI-PD | **yes** |
| `MACHINE_REQUEST_REJECTED` | requester side | **yes** |
| `MACHINE_REQUEST_ON_HOLD` / `RESUMED` | requester side | no |
| `MACHINE_REQUEST_CLARIFICATION_REQUIRED` | requester side | no |
| `MACHINE_REQUEST_CLARIFICATION_ANSWERED` | reviewers (excl. actor) | no |
| `MACHINE_REQUEST_ALTERNATIVE_PROPOSED` | requester side | no |
| `MACHINE_REQUEST_ALTERNATIVE_DECIDED` | reviewers (decline) / full accepted-matrix (consent) | per outcome |
| `MACHINE_REQUEST_CANCELLED` | reviewers / counterparties | no |
| `MACHINE_ALLOCATION_CANCELLED` | requester side + operator + reviewers | no |
| `MACHINE_AVAILABILITY_CHANGED` | SCHEDULE_VIEW holders at the involved depts | no — hint carries `{machineId, siteId, appPath}` only; request details are never broadcast |

Payloads contain safe identifiers and `appPath` deep links — no work
descriptions, attachments, or personal details.

---

## 10. Errors

| Code | HTTP | When |
|---|---|---|
| `MACHINERY_VALIDATION` | 422 | field-level contract failure (e.g. reason <10, wrong category machine, changed machine/interval on ordinary accept) |
| `MACHINERY_NOT_FOUND` | 404 | unknown id **or** read without authority |
| `OPERATION_NOT_ASSIGNED` | 403 | required op not effective at the anchored dept |
| `SELF_DECISION_DENIED` | 403 | requester attempted a review-path decision |
| `REQUEST_NOT_OWNER` | 403 | non-owner mutation (respond/consent/cancel) |
| `REQUEST_SCOPE_DENIED` | 403 | API permission scope doesn't cover the site |
| `MACHINERY_VERSION_CONFLICT` | 409 | stale `expectedVersion`, or consent to a superseded/declined alternative |
| `MACHINERY_IDEMPOTENCY_CONFLICT` | 409 | same key, different payload / different principal |
| `MACHINERY_TRANSITION` | 409 | illegal source state (e.g. accept on ON_HOLD / CLARIFICATION_REQUIRED, hold on REJECTED) |
| `MACHINE_NOT_ACTIVE` | 409 | machine not `REGISTERED`+`ACTIVE_ENTRY` |
| `MACHINE_BACKING_DEPT_INVALID` | 409 | decided machine not owned by the routed dept |
| `MACHINE_NOT_READY` | 409 | B3 readiness not READY/READY_WITH_ADVISORY (`details.blockers`) |
| `MAINTENANCE_EPISODE_OPEN` | 409 | open maintenance episode on the machine |
| `EVIDENCE_EXPIRES_IN_WINDOW` | 409 | mandatory evidence / operator qualification expires inside the interval (`details.items[].validUntil`) |
| `OPERATOR_NOT_QUALIFIED` | 409 | assigned operator fails the real competency evaluation |
| `MACHINE_SLOT_CONFLICT` | 409 | exclusion constraint — machine overlap (incl. lost-slot alternative consent) |
| `OPERATOR_SLOT_CONFLICT` | 409 | exclusion constraint — operator overlap |
| `ALLOCATION_IN_CUSTODY` | 409 | reservation is past RESERVED — needs M4 custody paths |
| `CROSS_SITE_NOT_SUPPORTED` | 409 | decided/proposed machine at a different site |
| `REQUESTER_MEMBERSHIP_ENDED` | 409 | requester no longer a member at decision time |

---

## 11. Full journeys

### Engineer submits → Machinery holds/resumes → clarify → accept → requester sees reservation → cancel

```bash
# 1) Engineer drafts + submits (M2 surface)
POST /api/v1/machinery-requests              → 201 {id, version:0, status:"DRAFT"}
POST /api/v1/machinery-requests/{id}/submit  → 200 {status:"SUBMITTED", version:1}

# 2) Machinery opens the inbox — reviewer sees the row
GET  /api/v1/machinery-requests/inbox?status=SUBMITTED
     → 200 {items:[{id, code:"MR-…", status:"SUBMITTED", …}], nextCursor}

# 3) Hold while ground conditions are confirmed
POST /api/v1/machinery-requests/{id}/hold
{ "expectedVersion":1, "reason":"Awaiting ground-bearing confirmation.",
  "reviewAt":"2026-04-10T00:00:00.000Z", "idempotencyKey":"h-1" }
     → 200 {status:"ON_HOLD", version:2}

#    — accept is now impossible: 409 MACHINERY_TRANSITION —
POST /api/v1/machinery-requests/{id}/resume
{ "expectedVersion":2, "idempotencyKey":"r-1" }
     → 200 {status:"UNDER_REVIEW", version:3}

# 4) Clarification round-trip
POST /api/v1/machinery-requests/{id}/clarification
{ "expectedVersion":3,
  "question":"Confirm crane mat layout against the marked excavation.",
  "idempotencyKey":"c-1" }                    → 200 {status:"CLARIFICATION_REQUIRED", version:4}
POST /api/v1/machinery-requests/{id}/clarification/respond        # requester
{ "expectedVersion":4, "answer":"Mats follow the marked layout; photos attached." }
     → 200 {status:"UNDER_REVIEW", version:5}

# 5) Accept — one transaction: request ACCEPTED + allocation RESERVED
POST /api/v1/machinery-requests/{id}/accept
{ "expectedVersion":5, "idempotencyKey":"a-1" }
     → 200 {
         status:"ACCEPTED", version:6, decidedMachineId:"…",
         allocation:{
           id:"…", code:"MA-…", status:"RESERVED",
           reservedStartAt:"…", reservedEndAt:"…",
           bufferBeforeMinutes:15, bufferAfterMinutes:15,
           effectiveStartAt:"…", effectiveEndAt:"…",
           operatorState:"NONE_REQUIRED", operatorPending:false,
           version:0 },
         replayed:false }

# 6) Requester tracks — request detail + reservation detail
GET /api/v1/machinery-requests/{id}            → 200 {status:"ACCEPTED", …}
GET /api/v1/machinery-allocations/{allocId}    → 200 {status:"RESERVED", expectedReleaseAt:"…"}
GET /api/v1/machinery-allocations/{allocId}/history
     → 200 {events:[{action:"RESERVED", …}]}

# 7) Either side cancels before handover — atomically coordinated
POST /api/v1/machinery-requests/{id}/cancel            # requester path
{ "expectedVersion":6, "reason":"Work package descoped." }
     → 200 {status:"CANCELLED"}                        # allocation → CANCELLED too
#   — or —
POST /api/v1/machinery-allocations/{allocId}/cancel    # machinery path
{ "expectedVersion":0, "reason":"Reassigned to a breakdown.",
  "idempotencyKey":"ac-1" }     → 200 {status:"CANCELLED"} # request → CANCELLED too
```

### Alternative journey

```bash
# Reviewer proposes a different machine/time (material change — the ONLY
# way to change machine or interval on a submitted request)
POST /api/v1/machinery-requests/{id}/alternative
{ "expectedVersion":1, "machineId":"<machineB>",
  "proposedStartAt":"…", "proposedEndAt":"…",
  "note":"Requested unit committed; sister unit offered.",
  "idempotencyKey":"alt-1" }       → 200 {status:"ALTERNATIVE_PROPOSED", version:2}

# Requester inspects and consents (or declines → UNDER_REVIEW)
POST /api/v1/machinery-requests/{id}/alternative/decide
{ "alternativeId":"<altId>", "expectedVersion":2,
  "decision":"ACCEPTED", "idempotencyKey":"alt-c-1" }
     → 200 {status:"ACCEPTED",
            allocation:{machineId:"<machineB>", reservedStartAt:"<proposed>", …}}

# A second proposal supersedes the first — consent to the stale row is 409.
# If the proposed slot was taken meanwhile, consent is 409
# MACHINE_SLOT_CONFLICT and NO allocation/consent is recorded.
```

---

## 12. Explicitly not in M3

Handover, work start, finish/return, extensions, operator
(re)assignment after acceptance, no-show/expire workers, dashboards, and
any frontend — M4/M5. `REQUIRED_UNASSIGNED` reservations block handover
until an operator is assigned; that path ships with custody in M4.
