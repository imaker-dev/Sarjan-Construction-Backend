# Machinery Requests — M2 API Guide

**Milestone M2 — Machinery Request Creation, Submission, Tracking, and
Cancellation.** Employees can submit and track requests. The M3 review and
reservation surface — inbox, accept/reject/hold/clarification, alternatives,
confirmed reservations — is documented in
[`MACHINE-REVIEW-ALLOCATION-API.md`](./MACHINE-REVIEW-ALLOCATION-API.md).

This document is the requester-facing contract: exact permissions,
operations, payloads, routing, errors, idempotency, and notification
behavior. Everything here runs against the M1 schema — no new migration was
required for M2.

---

## 1. Lifecycle (what exists in M2)

```
DRAFT ──submit──▶ SUBMITTED
DRAFT ──cancel──▶ CANCELLED
SUBMITTED ──cancel──▶ CANCELLED
```

- **DRAFT** — created, freely editable by the owner.
- **SUBMITTED** — routed to a Machinery department; reviewers are notified.
  Submission creates **no reservation** and changes **no machine
  availability** — it only places the request in the reviewable queue.
- **CANCELLED** — terminal.

Edits are **DRAFT-only**. There are no clarification/alternative/decision
transitions in this milestone — `UNDER_REVIEW`, `ON_HOLD`,
`CLARIFICATION_REQUIRED`, `ALTERNATIVE_PROPOSED`, `ACCEPTED`, `REJECTED`,
`EXPIRED` exist in the enum but have no HTTP surface yet.

---

## 2. Permission model

| Layer | Key | Checked |
|---|---|---|
| Route gate (API permission) | `MACHINERY_REQUEST_PORTAL` | any scope — same least-privilege key as availability browse |
| Create | `MACHINERY_REQUEST_CREATE` | effective at `requestingDepartmentId` |
| Edit (PATCH) | `MACHINERY_REQUEST_UPDATE` | effective at the request's requesting department (and at the *new* department when the patch re-anchors it) |
| Submit | `MACHINERY_REQUEST_SUBMIT` | effective at the requesting department |
| Cancel | `MACHINERY_REQUEST_CANCEL` | effective at the requesting department |
| Department queue (`GET /department`) | `MACHINERY_REQUEST_VIEW` | effective at `departmentId` |

Every operation check is **re-evaluated live on every call** — a stored
requester id, a stale role row, or an ended membership never bypasses it.
The operation evaluator resolves membership, leadership-inherited coverage,
and scoped/direct grants, so operation disables and department deactivation
take effect at request time.

**Identity.** `requesterEmployeeId` and `requesterPrincipalId` are always
derived from the authenticated principal — the caller must be an **ACTIVE
employee** of the tenant. Client-supplied requester fields are not accepted
(`additionalProperties: false` on every body).

**Ownership.** Mutations (`PATCH`, `submit`, `cancel`) are **owner-only** in
M2 — no delegate policy exists yet. Department colleagues may *read* (via
`REQUEST_VIEW` at the requesting department) but get
`403 REQUEST_NOT_OWNER` on writes.

**Read authority** for detail/history (`GET /:id`, `GET /:id/history`):
requester-of-record, the referenced responsible/supervisor employee, an
effective `MACHINERY_REQUEST_REVIEW` or `MACHINERY_REQUEST_VIEW` holder at
the **routed** Machinery department (this is how machinery staff and PI/PD
leadership coverage read the queue), or `REQUEST_VIEW` at the requesting
department. Everyone else gets **404** — existence is not leaked.

Historical reads after a transfer follow the existing operation policy: a
requester-of-record always sees their own submissions (`GET /my` is
ownership-anchored, no dept op needed beyond the portal gate); department
reads end when the operation stops being effective.

---

## 3. Endpoints

All paths are relative to `/api/v1`. Every call requires
`Authorization: Bearer <jwt>` and `x-company-id: <uuid>`.

### `POST /machinery-requests` — create draft

Creates a `DRAFT` request. Derives company, project, request number
(`MR-<seq>`), requester identity, and server timestamps.

**Request body** (all string fields trimmed by schema; unknown keys
rejected):

| Field | Type | Required | Rules |
|---|---|---|---|
| `siteId` | uuid | yes | ACTIVE site in the tenant |
| `requestingDepartmentId` | uuid | yes | ACTIVE dept whose scope covers `siteId`; caller must hold `REQUEST_CREATE` there |
| `selectionMode` | `MACHINE` \| `CATEGORY` | yes | |
| `machineId` | uuid | MACHINE only | must sit at `siteId`; backing dept must be ACTIVE MACHINERY |
| `categoryId` | uuid | CATEGORY only | published machinery category |
| `machineryDepartmentId` | uuid | no | explicit routing override — must be in the routed candidate set |
| `workTitle` | string ≤200 | yes | |
| `workDescription` | string? ≤2000 | | |
| `purpose` | enum | yes | `FOUNDATION_WORK` `EARTHWORK` `MATERIAL_HANDLING` `LIFTING` `TRANSPORT` `CONCRETE_WORK` `MAINTENANCE_SUPPORT` `OTHER` |
| `purposeDetails` | string? ≤500 | when `OTHER` | required iff `purpose=OTHER` |
| `requestedStartAt` | iso datetime | yes | |
| `requestedEndAt` | iso datetime | yes | must be after `requestedStartAt` |
| `estimatedProductiveMinutes` | int? | | >0 and ≤ requested duration |
| `workZone` / `workBlock` / `workFloor` / `workLandmark` | string? | | ≤120/120/60/200 chars |
| `gpsLat` / `gpsLng` | number? | paired | both or neither; ±90/±180 |
| `gpsAccuracyM` | number? | | >0, requires the gps pair |
| `workQuantity` / `workQuantityUnit` | number? + string? ≤40 | paired | qty >0, unit required with it |
| `capacityRequirement` | object? | | `{capacityValue:number>0, capacityUnit:string≤40}` |
| `attachmentRequirement` | object? | | `{items:[{attachmentTypeKey:string≤80, count:int 1..50}]}` ≤20 items, no dup keys |
| `operatorRequired` | bool | | default `false` |
| `responsibleEmployeeId` / `supervisorEmployeeId` | uuid? | | ACTIVE employees in the tenant; must differ |
| `priority` | enum | | `LOW` `NORMAL` `HIGH` `URGENT`, default `NORMAL` |
| `justification` | string? ≤1000 | | |
| `attachmentDocumentIds` | uuid[] ≤10 | | each doc: same tenant, `status=AVAILABLE`, scope covers the site (COMPANY / matching SITE / containing PROJECT / HEAD_OFFICE) |
| `remarks` | string? ≤2000 | | |
| `idempotencyKey` | string ≤80 | yes | retry-safe create anchor |

**Responses:** `201` created (`idempotent:false`); `200` when the same
key+payload replays (`idempotent:true`, same request returned — no second
event/audit); `409 MACHINERY_IDEMPOTENCY_CONFLICT` when the same key arrives
with a different payload or from a different requester. A concurrent
duplicate create produces exactly one request and one `CREATED` event.

### `PATCH /machinery-requests/:id` — edit draft

DRAFT-only, owner-only. **Merge semantics: omitted field = unchanged,
`null` = clear, value = set.** `expectedVersion` (int ≥ 0) is required —
`409 MACHINERY_VERSION_CONFLICT` on staleness, `409 MACHINERY_TRANSITION`
when the request left DRAFT.

Every resulting merged payload is fully re-validated (cross-field rules,
documents, routing — including re-derivation when site/machine/category
changed). A `UPDATED` event + audit entry record the changed field names
(values stay in the audit trail's `changedFields`).

### `POST /machinery-requests/:id/submit`

Owner-only, DRAFT-only. Requires `expectedVersion`. In **one transaction**:
guarded `DRAFT→SUBMITTED` (`version+1`, `submittedAt=now`), append-only
`MachineRequestEvent(SUBMITTED)`, `AuditLog(MACHINE_REQUEST_SUBMITTED)`, and
a durable `OutboxEvent` with eventKey `mreq:{id}:submitted:{expectedVersion}`
— versioned so a future resubmission cycle can't be suppressed by this
occurrence.

Routing is **re-derived at submission** — if the routed Machinery dept was
deactivated or the machine moved, submission fails `409
MACHINERY_DEPT_NOT_CONFIGURED` and the request stays DRAFT.

Replay after a lost response (`POST` again, any `expectedVersion` on a
request already `SUBMITTED`) returns `200 {…, replayed:true}` — no
duplicate event, outbox, or notification.

### `POST /machinery-requests/:id/cancel`

Owner-only, `DRAFT` or `SUBMITTED` → `CANCELLED`. Requires `expectedVersion`;
optional `reason` (≤500 chars, recorded on the event payload). Same guarded
transactional pattern; on a previously `SUBMITTED` request an outbox event
`MACHINE_REQUEST_CANCELLED` (`mreq:{id}:cancelled:{expectedVersion}`) goes
to the routed dept's current reviewers. Cancelling a DRAFT emits no outbox
(no counterparty exists). Already-cancelled → `200 {…, replayed:true}`.

### `GET /machinery-requests/my`

The caller's own requests — ownership-anchored (you always see your own
submissions even after a transfer; the portal gate still applies). Filters:
`status`, `siteId`; pagination `limit` (1–100, default 50) + `cursor`
(keyset `(createdAt,id) DESC` → `nextCursor`).

### `GET /machinery-requests/department?departmentId=…`

Queue of requests *filed by* that requesting department — requires
effective `MACHINERY_REQUEST_VIEW` at `departmentId` (`403
OPERATION_NOT_ASSIGNED` otherwise). Same filters/pagination as `/my`.

### `GET /machinery-requests/:id` · `GET /machinery-requests/:id/history`

Detail DTO (full payload echo + resolved `site`, `requestingDepartment`,
`machineryDepartment`, `requester`/`responsible`/`supervisor` employee
refs `{id,employeeCode,displayName}`, `machine {id,code,name,siteId}`,
`category {id,key,name}`). History returns `{request, events[]}` — ordered
`CREATED → UPDATED → SUBMITTED → CANCELLED` entries `{id, action,
fromStatus, toStatus, payload, actor:{employeeCode,displayName}|null,
createdAt}`.

---

## 4. Deterministic Machinery routing

`machineryDepartmentId` is always server-derived or server-validated.

**MACHINE mode:** the machine must sit at the request site
(`409 CROSS_SITE_NOT_SUPPORTED` otherwise — cross-site booking is out of
scope) and its `departmentId` must resolve to an ACTIVE MACHINERY
department (`409 MACHINERY_DEPT_NOT_CONFIGURED` otherwise). A client-supplied
`machineryDepartmentId` that differs fails 422.

**CATEGORY mode:** covering ACTIVE MACHINERY departments are resolved in
tier order `SITE(siteId) > PROJECT(site.projectId) > COMPANY`; the
candidate set is the highest non-empty tier:

- one candidate → resolved server-side;
- several → `400 MACHINERY_DEPT_AMBIGUOUS` with
  `error.details.candidates: [{id,code,name}]` — resubmit with an explicit
  `machineryDepartmentId` from that set;
- none → `409 MACHINERY_DEPT_NOT_CONFIGURED`;
- `MachineBookingSettings.requestRoutingDepartmentId`, when configured and
  inside the candidate set, resolves ambiguity server-side;
- an explicit selection outside the candidate set fails 422.

Routing is re-validated at submit time — department/membership/machine
changes after drafting are honored.

---

## 5. Notifications

| Trigger | `eventType` | Recipients | Email |
|---|---|---|---|
| submit | `MACHINE_REQUEST_SUBMITTED` | employees with effective `MACHINERY_REQUEST_REVIEW` at the routed dept (membership + leadership coverage evaluated live; the requester principal is excluded) | **none** (event matrix — inbox + realtime only) |
| cancel (was SUBMITTED) | `MACHINE_REQUEST_CANCELLED` | same reviewer set | **none** |

Payloads carry safe identifiers only — `requestId`, `requestCode`,
`siteId`, `machineryDepartmentId`, `appPath=/machinery-requests/{id}` —
never work descriptions, attachments, or personal details. Inbox rows are
created per recipient by the durable outbox relay; delivery-time access
revalidation (`MACHINE_REQUEST` revalidator) re-checks
`canPrincipalReadRequest` so a reviewer who lost authority between emit and
relay gets nothing. The requester tracks status through the REST reads
even when realtime delivery was missed.

---

## 6. Errors

| HTTP | `error.code` | When |
|---|---|---|
| 400 | `MACHINERY_DEPT_AMBIGUOUS` | multiple Machinery candidates — resubmit with `machineryDepartmentId` from `details.candidates` |
| 400 | (ajv) | schema violation — unknown fields, bad types, missing required fields |
| 401 | `UNAUTHENTICATED` / `COMPANY_REQUIRED` | missing JWT / `x-company-id` |
| 403 | `FORBIDDEN` | no `MACHINERY_REQUEST_PORTAL` in any scope |
| 403 | `OPERATION_NOT_ASSIGNED` | required requester op not effective at the department (includes admin-disabled ops) |
| 403 | `REQUESTER_NOT_ACTIVE_EMPLOYEE` | caller's employee record inactive/missing |
| 403 | `REQUEST_NOT_OWNER` | mutation attempted by a non-owner |
| 404 | `MACHINERY_NOT_FOUND` | request/machine/category missing **or** no read authority |
| 409 | `CROSS_SITE_NOT_SUPPORTED` | machine not located at the request site |
| 409 | `MACHINERY_DEPT_NOT_CONFIGURED` | no ACTIVE MACHINERY dept covers the site / machine backing dept invalid |
| 409 | `MACHINERY_VERSION_CONFLICT` | stale `expectedVersion` |
| 409 | `MACHINERY_TRANSITION` | illegal lifecycle edge (edit after submit, submit twice-with-change, etc.) |
| 409 | `MACHINERY_IDEMPOTENCY_CONFLICT` | same `idempotencyKey`, different payload/requester |
| 422 | `MACHINERY_VALIDATION` | field contract failure — `error.message` names the field |

---

## 7. End-to-end walkthrough

```bash
H='-H "authorization: Bearer $JWT" -H "x-company-id: $CID" -H "content-type: application/json"'

# 1) Browse availability (M1)
GET  /api/v1/machines/availability?siteId=$SITE&from=…&to=…

# 2) Create a draft (MACHINE mode)
POST /api/v1/machinery-requests
{ "siteId": "…", "requestingDepartmentId": "…", "selectionMode": "MACHINE",
  "machineId": "…", "workTitle": "Excavate footing trench",
  "purpose": "EARTHWORK",
  "requestedStartAt": "2026-03-02T08:00:00Z",
  "requestedEndAt":   "2026-03-02T18:00:00Z",
  "workZone": "Zone-4", "operatorRequired": true,
  "attachmentDocumentIds": ["…"],
  "idempotencyKey": "ui-session-aa11" }
→ 201 { "id": "…", "code": "MR-000041", "status": "DRAFT", "version": 0, … }

# 3) Edit while DRAFT (null clears a field)
PATCH /api/v1/machinery-requests/{id}
{ "workZone": null, "justification": "Updated justification", "expectedVersion": 0 }
→ 200 { …, "version": 1 }

# 4) Submit — reviewers are notified (inbox + realtime, no email)
POST /api/v1/machinery-requests/{id}/submit { "expectedVersion": 1 }
→ 200 { …, "status": "SUBMITTED", "submittedAt": "…", "version": 2, "replayed": false }

# 5) Track
GET /api/v1/machinery-requests/my?status=SUBMITTED
GET /api/v1/machinery-requests/{id}/history

# 6) Cancel
POST /api/v1/machinery-requests/{id}/cancel
{ "expectedVersion": 2, "reason": "work descoped" }
→ 200 { …, "status": "CANCELLED", "replayed": false }
```

Reviewer side: a machinery staffer at the routed department receives the
inbox notification and can open `GET /machinery-requests/{id}` and
`/history` read-only. Decision endpoints are M3.

---

## 8. Honest limitations (M2)

- Owner-only mutations — no delegate/policy override yet.
- No reviewer inbox list endpoint — reviewers get notified and can deep-link
  into detail/history, but triage/decision surfaces are M3.
- `GET /department` is the *requesting* department queue, not the Machinery
  work queue.
- One notification relay hop — no email for submit/cancel per the accepted
  event matrix.
- HEAD_OFFICE-scoped Machinery departments do not participate in category
  routing tiers (SITE > PROJECT > COMPANY only).
- Submission performs no availability check — availability browse is
  informational; reservation overlap enforcement arrives with M3
  reservations.
