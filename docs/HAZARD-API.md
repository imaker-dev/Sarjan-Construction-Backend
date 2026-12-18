# Hazard Management API — step-by-step reference

Base URL: `/api/v1/safety/hazards`. All endpoints require:

```http
Authorization: Bearer <accessToken>
x-company-id: <companyUuid>
Content-Type: application/json
```

`401` = missing/expired token or missing `x-company-id`. `403` = permission,
operation, scope, or boundary failure. `404` = unknown **or** invisible to the
caller (uniform — no existence signal leaks). `409` = stale `expectedVersion`
(`SAFETY_CONFLICT`), illegal transition (`INVALID_SAFETY_TRANSITION`), or lost
claim race. `422` = validation.

## Role × action matrix

| Action                    | ADMIN / HO_ADMIN                      | PI / PD                       | SAFETY_REVIEWER (Safety-dept member, SITE grant) | SITE_ENGINEER / employee responder              | Ordinary EMPLOYEE / DEPT_HEAD |
| ------------------------- | ------------------------------------- | ----------------------------- | ------------------------------------------------ | ----------------------------------------------- | ----------------------------- |
| Report hazard             | ✓                                     | ✓                             | ✓                                                | ✓ (`SAFETY_HAZARD_CREATE`)                      | —                             |
| Read (own audience)       | ✓                                     | ✓ in scope                    | ✓ at grant site                                  | ✓ audience-gated                                | ✓ audience-gated              |
| Edit while OPEN           | ✓                                     | ✓ in scope                    | ✓ at grant site                                  | own report                                      | —                             |
| Claim (`accept`)          | ✓                                     | ✓                             | ✓                                                | ✓ (`SAFETY_HAZARD_RESPOND` + audience-eligible) | —                             |
| `assign`                  | ✓                                     | ✓ in scope                    | ✓                                                | —                                               | —                             |
| `progress` / `resolution` | —                                     | —                             | —                                                | active assignee only                            | —                             |
| `verify` CLOSE            | owner/HO_ADMIN (`REVIEW`+`CLOSE` ops) | ✓ in scope (`REVIEW`+`CLOSE`) | ✓ at grant site (`REVIEW`+`CLOSE`)               | —                                               | —                             |
| `verify` RETURN           | ✓ (`REVIEW`)                          | ✓ (`REVIEW`)                  | ✓ (`REVIEW`)                                     | —                                               | —                             |
| `reopen`                  | ✓ (`SAFETY_HAZARD_REOPEN`)            | ✓                             | ✓                                                | —                                               | —                             |
| Legacy `/review` `/close` | ✓                                     | ✓                             | legacy states only                               | —                                               | —                             |

Every mutating call additionally checks its **operation grant** (employee
op assignments / department op sets) at the hazard's site scope, and every
read is filtered by the SQL audience predicate + site/tenant boundary.

## Prerequisites (one-time, admin)

1. Safety Department exists (`POST /api/v1/departments`, category `SAFETY`)
   and employees are members (`POST /departments/:id/members`).
2. Operations enabled on the dept / assigned to employees:
   `SAFETY_HAZARD_RESPOND` (responders), `SAFETY_HAZARD_REVIEW` +
   `SAFETY_HAZARD_CLOSE` (verifiers), `SAFETY_HAZARD_REOPEN` (reopeners).
3. Designate reviewers: grant the `SAFETY_REVIEWER` role at the **site** to
   Safety-department members (`POST /api/v1/role-assignments` or employee
   access UI). Grant dies automatically when the member leaves the dept or
   moves site.
4. Evidence documents uploaded and `AVAILABLE` at site scope — multipart via
   `POST /api/v1/org/sites/{siteId}/documents/upload` (auto-approved; there
   is no standalone `/api/v1/documents` endpoint — see
   docs/DOCUMENT-UPLOAD-API.md). Pass the returned `documentId` values in
   `documentIds`.

---

## Flow A — report a hazard (reporter / PI / reviewer)

### A1. `POST /api/v1/safety/hazards`

```jsonc
// Request
{
  "siteId": "a1e2c3d4-0000-4000-8000-0000000000s1",
  "title": "Exposed rebar at stairwell",
  "description": "Uncapped rebar near B2 stair landing, foot traffic area",
  "location": "Block B, Stair 2",
  "category": "STRUCTURAL",
  "severity": "HIGH",
  "floor": "B2",
  "zone": "North wing",
  "gpsLat": 28.6139,
  "gpsLng": 77.209,
  "observedAt": "2026-04-01T09:15:00.000Z",
  "observedTimezone": "Asia/Kolkata",
  "immediateAction": "Area cordoned with tape",
  "audience": { "mode": "SITE" },
  "documentIds": ["d0cument-0000-4000-8000-000000000001"],
  "linkedLabourId": null,
  "idempotencyKey": "hzd-report-8f3a2c",
}
```

`audience.mode`: `SITE` (default — all site-bound principals),
`DEPARTMENT` (+`departmentId`), `EMPLOYEES` (+`employeeIds[1..50]`, pinned).
GPS: lat+lng together or neither. `documentIds` ≤20, must be `AVAILABLE` and
cover this site. `idempotencyKey` — same key replays return the same hazard.

```jsonc
// 201 Created
{
  "id": "77777777-7777-4777-8777-777777777777",
  "companyId": "...",
  "projectId": "...",
  "siteId": "a1e2c3d4-0000-4000-8000-0000000000s1",
  "title": "Exposed rebar at stairwell",
  "description": "Uncapped rebar near B2 stair landing, foot traffic area",
  "severity": "HIGH",
  "status": "OPEN",
  "audienceMode": "SITE",
  "reportedByPrincipalId": "...",
  "reportedByEmployeeId": "...",
  "documentIds": ["d0cument-0000-4000-8000-000000000001"],
  "assignedToEmployeeId": null,
  "resolutionNotes": null,
  "returnCount": 0,
  "version": 0,
  "createdAt": "2026-04-01T09:20:11.000Z",
  "updatedAt": "2026-04-01T09:20:11.000Z",
}
```

Notified: site audience + site `SAFETY_REVIEWER`s (email intent) + site PI/PD.

### A2. List + read

```http
GET /api/v1/safety/hazards?siteId=...&status=OPEN&severity=HIGH&limit=50
GET /api/v1/safety/hazards/:id
GET /api/v1/safety/hazards/:id/events          // immutable timeline
```

List is SQL-filtered by audience + boundary — restricted rows are simply
absent; detail on an invisible hazard returns 404.

### A3. Edit while OPEN (reporter or reviewer)

```jsonc
// PATCH /api/v1/safety/hazards/:id
{ "severity": "CRITICAL", "expectedVersion": 0 }
// 200 → same hazard object, version: 1
```

Only `status: OPEN` is editable; `status` is not an accepted field — clients
can never set state.

### A4. Stream evidence

```http
GET /api/v1/safety/hazards/:id/documents/:documentId
// 200 binary stream (content-type + content-disposition headers)
```

Gated by hazard visibility; covers both `documentIds` and
`resolutionDocumentIds`. Writes a `DOCUMENT_DOWNLOADED` audit entry.

---

## Flow B — responder lifecycle (site engineer / safety member)

### B1. Claim — `POST /:id/accept`

```jsonc
// Request
{ "expectedVersion": 0 }
// 200 → status: "ACCEPTED", assignedToEmployeeId: <me>, assignedAt: <ts>
```

Atomic: `status='OPEN' AND assignedToEmployeeId IS NULL`. A competing claim
gets `409`. Requires `SAFETY_HAZARD_RESPOND` op + current site binding +
audience eligibility (pinned target for `EMPLOYEES`, member for
`DEPARTMENT`). Notifies reviewers + PI/PD + reporter.

### B2. Start work — `POST /:id/progress`

```jsonc
// Request (active assignee only)
{ "note": "Barricades installed, rebar caps ordered", "expectedVersion": 1 }
// 200 → status: "IN_PROGRESS", version: 2
```

Also resumes `RETURNED → IN_PROGRESS` before resubmission. `PROGRESS`
notification fires on start/restart only, not repeat notes.

### B3. Submit resolution — `POST /:id/resolution`

```jsonc
// Request (active assignee only, from IN_PROGRESS)
{
  "notes": "Rebar capped, stair landing cleared, photos attached",
  "documentIds": ["d0cument-0000-4000-8000-000000000002", "d0cument-0000-4000-8000-000000000003"],
  "expectedVersion": 2,
}
// 200 → status: "RESOLUTION_SUBMITTED", resolutionNotes/…At set, version: 3
```

Multiple images supported — each id revalidated: exists, `AVAILABLE`,
same company, covers the site scope. Notifies reviewers (email intent) +
PI/PD + reporter.

---

## Flow C — verification (Safety reviewer / PI / PD / owner)

Reviewer = Safety-dept member holding a SITE-scoped `SAFETY_REVIEWER` role
grant + `SAFETY_HAZARD_REVIEW` op; `CLOSE` additionally needs the
non-inheritable `SAFETY_HAZARD_CLOSE` op. **SoD:** whoever submitted the
resolution can never verify it — owner override only (audited).

### C1. Return for more work

```jsonc
// POST /:id/verify
{ "decision": "RETURN", "reason": "Cap photo shows a gap at step 3", "expectedVersion": 3 }
// 200 → status: "RETURNED", returnReason set, returnCount: 1, version: 4
```

`reason` required (422 without it). Same assignee retains responsibility →
`progress` → `resolution` resubmits. Assignee gets an email intent.

### C2. Close

```jsonc
// POST /:id/verify
{ "decision": "CLOSE", "notes": "Verified on site", "expectedVersion": 3 }
// 200 → status: "CLOSED", reviewedBy*/closedBy*/closedAt set, version: 4
```

Without `SAFETY_HAZARD_CLOSE` op → `403 OPERATION_NOT_ASSIGNED` (RETURN
still works). Notifies audience + reviewers + PI/PD + reporter + assignee
(email).

### C3. Reopen a closed hazard

```jsonc
// POST /:id/reopen  (SAFETY_HAZARD_REOPEN op, reason required)
{ "reason": "Same defect re-observed at B2", "expectedVersion": 4 }
// 200 → status: "OPEN", assignedTo* cleared, reopenReason set, version: 5
```

`REOPENED` event recorded; prior assignment + resolution history preserved;
hazard must be claimed again.

---

## Flow D — management assign (PI / PD / admin / reviewer)

```jsonc
// POST /:id/assign — OPEN or RETURNED row
{ "employeeId": "emp-uuid-of-responder", "expectedVersion": 0 }
// 200 → status: "ACCEPTED", assignedTo* set, ASSIGNED event
```

Assignee must be ACTIVE + site-bound + hold `SAFETY_HAZARD_RESPOND` +
audience-eligible — else `422`. Notifies the assignee (email intent) +
reviewers + PI/PD + reporter.

---

## Legacy flow (preserved — old rows only)

`POST /:id/review` `{status: "UNDER_REVIEW"|"MITIGATED", notes?, expectedVersion}`
`POST /:id/close` `{closureNotes?, expectedVersion}` — accept only legacy
states (`OPEN/UNDER_REVIEW/MITIGATED`); a new-lifecycle hazard returns
`409 INVALID_SAFETY_TRANSITION` so claim + verification can never be bypassed.

## Notifications (summary)

Every transition emits an `OutboxEvent` in the same DB transaction; the relay
creates per-user inbox rows, a minimal WebSocket frame
(`eventType` + hazard id + title + status only), and email intents for
verified addresses. Notifications are refresh signals — clients re-fetch via
REST and must pass current authorization. Account-less labourers get no
inbox/WS/email. Event key: `hzd:{hazardId}:{EVENT}:v{version}` (replay-safe).

## Error quick reference

| Code                        | HTTP | Meaning                                        |
| --------------------------- | ---- | ---------------------------------------------- |
| `ACCESS_DENIED`             | 403  | permission/scope/boundary failure              |
| `OPERATION_NOT_ASSIGNED`    | 403  | missing required operation                     |
| `SAFETY_ENTITY_NOT_FOUND`   | 404  | unknown or not visible to you                  |
| `SAFETY_CONFLICT`           | 409  | stale `expectedVersion` / lost claim race      |
| `INVALID_SAFETY_TRANSITION` | 409  | state doesn't allow this transition            |
| `SAFETY_VALIDATION`         | 422  | field-level (reason, documentIds, assignee, …) |
