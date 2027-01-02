# TVT Responsibility Assignment — Safety Employee API

PI/PD assigns **one responsible Safety-department employee** per scheduled
TVT session. The assignee sees the session in **My TVT Tasks**, conducts it,
and records attendance during the permitted window. PI/PD can reassign with
a mandatory reason, watch a full assignment ledger, and get alerted when an
assignment goes stale.

Base URL: `http://localhost:3000/api/v1` — every request needs
`Authorization: Bearer <token>` + `x-company-id: <uuid>`.

## Who can do what

| Actor | Capability |
| :--- | :--- |
| **PI / PD** | Create/configure sessions in their project boundary; assign, reassign, clear responsibility; view sessions, roster, assignment ledger; get notified when an assignment needs attention. Requires `TVT_SESSION_MANAGE` + `SAFETY_TVT_SESSION_MANAGE`. |
| **Assigned Safety employee** | Sees own assignments (`/tvt/my-tasks`); starts MANUAL sessions; records manual/QR attendance; closes the session. Requires the session to be *currently assigned to them* **plus** `TVT_SESSION_CONDUCT` / `TVT_ATTENDANCE_RECORD` and `SAFETY_TVT_SESSION_CONDUCT` / `SAFETY_TVT_ATTENDANCE_RECORD` at the session site. |
| **Other Safety staff** | Cannot start/mark/close a session assigned to someone else (`403 TVT_NOT_ASSIGNEE`) even with identical roles. On **unassigned** sessions the legacy rule stands: any operator with the op + site scope may act. |

## Assignee eligibility (server-side, checked on every write)

An employee is assignable only when **all** hold:

1. Same company; `Employee.status = ACTIVE`.
2. Linked `Principal` with `status = ACTIVE` (a live login identity).
3. In-window `DepartmentMembership` (`endedAt` null, not suspended) of an
   `ACTIVE` department with `category = SAFETY` covering the session site
   (site-scoped dept at that site, project-scoped at its project, or
   company-wide).
4. Effective operations include **both** `SAFETY_TVT_SESSION_CONDUCT` and
   `SAFETY_TVT_ATTENDANCE_RECORD` — no global disable or scoped disable at
   the backing department.

Eligibility is re-validated on **every** operational mutation — an
assignment never grants authority by itself.

## Distinct concepts (do not conflate)

- `assignedToEmployeeId` — the scheduled responsible employee (this feature).
- `trainerName` — free-text label only; never an identifier.
- `audience.employeeIds` — expected attendees; unrelated to responsibility.
- `conductedBy` / `createdByPrincipalId` — creator/system attribution.
- `startedByPrincipalId`, `closedByPrincipalId`, `markedByPrincipalId` —
  actual actors, recorded per action.

## Endpoints

| Method & path | Permission | Purpose |
| :--- | :--- | :--- |
| `POST /tvt/sessions` | `TVT_SESSION_MANAGE` @ site | Create session (optional `responsibleEmployeeId`) |
| `POST /tvt/sessions/:id/assignment` | `TVT_SESSION_MANAGE` @ session site | Assign / reassign / clear (`employeeId: null`) |
| `GET /tvt/sessions/:id/assignments` | `TVT_SESSION_READ` @ session site | Immutable assignment ledger |
| `GET /tvt/my-tasks` | authenticated | Assignee inbox — self-derived identity |
| `GET /tvt/sessions?assignedTo=&assignment=` | `TVT_SESSION_READ` | PI/PD oversight filters |
| `POST /tvt/schedules` / `PATCH /tvt/schedules/:id` | `TVT_SESSION_MANAGE` | Recurring `defaultAssigneeId` |
| `POST /tvt/sessions/:id/start` / `/close` | `TVT_SESSION_CONDUCT` | Assignee-gated when assigned |
| `POST /tvt/sessions/:id/attendance/manual` / `/qr` | `TVT_ATTENDANCE_RECORD` | Assignee-gated when assigned |

### Assign at creation

```bash
POST /api/v1/tvt/sessions
{
  "siteId": "7c0e8400-…-0101",
  "title": "Morning toolbox talk",
  "localDate": "2026-04-11",
  "startTime": "08:00",
  "endTime": "08:30",
  "startMode": "MANUAL",            # AUTOMATIC | MANUAL
  "attendanceMethod": "BOTH",       # QR | MANUAL | BOTH
  "reminderOffsetsMin": [15],
  "audience": { "allSiteWorkforce": true },
  "responsibleEmployeeId": "ab12cd34-…",   # optional
  "idempotencyKey": "pi-phone-2026-04-11-1"
}
```

Response `201` carries `assignedToEmployeeId`, `assignedAt`,
`assignedByPrincipalId` alongside the usual session fields, plus `version`
for optimistic concurrency.

### Assign / reassign / clear

```bash
POST /api/v1/tvt/sessions/{sessionId}/assignment
{ "employeeId": "cd34ef56-…", "reason": "Ramesh on leave", "expectedVersion": 3 }
```

- `employeeId: <uuid>` — assign or reassign. `reason` is **required** when an
  assignment already exists (reassign or clear); optional on first assign.
- `employeeId: null` + `reason` — clears to the unassigned state.
- `expectedVersion` — optimistic concurrency; stale → `409 TVT_CONFLICT`.
- Repeating the current assignee is a safe no-op (returns the session
  unchanged, no new ledger row, no duplicate notification) — retries are
  safe.
- Only `SCHEDULED`/`OPEN` accept changes — `CLOSED`/`CANCELLED` →
  `409 TVT_INVALID_TRANSITION` (history is never rewritten).

Response `200` = the updated session.

### Assignment ledger

```bash
GET /api/v1/tvt/sessions/{sessionId}/assignments
```

```json
[
  { "id": "…", "sessionId": "…", "action": "ASSIGNED",
    "fromEmployeeId": null, "toEmployeeId": "ab12-…",
    "reason": null, "actorPrincipalId": "…", "createdAt": "2026-04-10T07:00:00.000Z" },
  { "id": "…", "sessionId": "…", "action": "REASSIGNED",
    "fromEmployeeId": "ab12-…", "toEmployeeId": "cd34-…",
    "reason": "Ramesh on leave", "actorPrincipalId": "…", "createdAt": "2026-04-10T09:12:00.000Z" }
]
```

The ledger records **who was assigned**, never who conducted — actual
conduct lives on `startedByPrincipalId` / `markedByPrincipalId` / audits.

### My TVT Tasks (assignee inbox)

```bash
GET /api/v1/tvt/my-tasks?siteId=…&status=SCHEDULED&dateFrom=2026-04-11&dateTo=2026-04-12&limit=50&cursor=…
```

Identity comes from the auth token only — no `employeeId` param exists.
Response `200`:

```json
{
  "items": [{
    "sessionId": "…", "title": "Morning toolbox talk", "topic": "…",
    "siteId": "…", "meetingPoint": "Gate B",
    "businessDate": "2026-04-11", "timezone": "Asia/Kolkata",
    "scheduledStartAt": "2026-04-10T02:30:00.000Z",
    "scheduledEndAt": "2026-04-10T03:00:00.000Z",
    "startMode": "MANUAL", "attendanceMethod": "BOTH",
    "assignedToEmployeeId": "ab12-…", "assignedAt": "2026-04-10T07:00:00.000Z",
    "assignmentState": "ASSIGNED",
    "status": "SCHEDULED",
    "counts": { "total": 42, "pending": 42, "present": 0, "absent": 0 },
    "actions": { "canStart": true, "canMarkAttendance": false, "canClose": false },
    "version": 3
  }],
  "nextCursor": null
}
```

- `assignmentState: NEEDS_ATTENTION` — the assignment went stale
  (membership ended, suspended, login/ops revoked). Action hints drop to
  `false`; the server rejects mutations anyway — hints are advisory only.
- `actions.*` are hints computed server-side; every mutation revalidates, so
  a stale hint can never grant authority.

### PI/PD oversight filters

`GET /api/v1/tvt/sessions` accepts, alongside the existing filters:

| Param | Values | Meaning |
| :--- | :--- | :--- |
| `assignedTo` | UUID | Sessions assigned to this employee |
| `assignment` | `ASSIGNED` | Has a current responsible employee |
| | `UNASSIGNED` | No responsible employee — needs assignment |
| | `NEEDS_ATTENTION` | Assigned, but the assignee is currently ineligible (stale) |

Results stay scoped to the caller's leadership boundary. The Safety
dashboard "My actions" queue also surfaces `TVT_NEEDS_ASSIGNMENT` items for
users holding `SAFETY_TVT_SESSION_MANAGE` (or ownership/leadership).

### Recurring schedules — `defaultAssigneeId`

```bash
POST /api/v1/tvt/schedules
{ "siteId": "…", "title": "Daily TBT", "startTime": "08:00", "endTime": "08:30",
  "attendanceMethod": "BOTH", "reminderOffsetsMin": [15],
  "audience": { "allSiteWorkforce": true },
  "defaultAssigneeId": "ab12-…",          # optional — validated at create
  "idempotencyKey": "sched-1" }

PATCH /api/v1/tvt/schedules/{id}
{ "defaultAssigneeId": "cd34-…", "expectedVersion": 4 }   # or null to clear
```

Materialization behavior (60s worker tick):

- Each generated session copies the schedule's `defaultAssigneeId` **only if
  the employee is still eligible** — eligibility is checked per occurrence.
- If the default is ineligible, the session is still generated **unassigned**
  (never silently substitutes another employee) and PI/PD are notified via a
  `TVT_ASSIGNMENT_ATTENTION` outbox event.
- Schedule edits are **prospective** — existing sessions keep their own
  assignment untouched. Per-session `POST /…/assignment` changes only that
  session and never writes back to the schedule.
- Generated sessions record an `ASSIGNED` ledger row with
  `reason: "recurring schedule default"`.

## Notifications

All emitted via the transactional outbox (committed atomically with the
mutation), then delivered by the durable inbox/realtime/email pipeline.
A missing email address or SMTP failure never fails or rolls back the TVT
action.

| Event | Trigger | Recipients | Email |
| :--- | :--- | :--- | :--- |
| `TVT_RESPONSIBILITY_ASSIGNED` | create-with-assignee / assign / schedule-materialize | new assignee | yes (verified address only) |
| `TVT_RESPONSIBILITY_REASSIGNED` | reassign | new + previous assignee | yes, both |
| `TVT_RESPONSIBILITY_UNASSIGNED` | cleared | previous assignee | yes |
| `TVT_ASSIGNMENT_ATTENTION` | stale assignee blocked / ineligible recurring default | PI/PD principals covering the site | yes |
| `TVT_REMINDER` (existing) | configured offsets | attendee audience **plus the assignee** (deduped — an assignee who is also an attendee is emailed once) | per existing policy |
| session time-change / cancel (existing) | `PATCH` / `cancel` | existing recipients + assignee | per existing policy |

Assignment recipients are always distinct from attendee-reminder
recipients. Attention events are deduped by `eventKey`, so a repeated stale
detection does not spam PI/PD.

## Step-by-step flows

**PI/PD:** `POST /tvt/sessions` (or `/tvt/schedules`) with
`responsibleEmployeeId` → assignee is notified → monitor via
`GET /tvt/sessions?assignment=UNASSIGNED|NEEDS_ATTENTION` and the dashboard
action queue → reassign with `POST /…/assignment` (reason + current
`version`) when needed → review `GET /…/assignments` for the ledger.

**Safety employee:** login → `GET /tvt/my-tasks` → for a MANUAL session,
`POST /tvt/sessions/:id/start` inside the window → mark attendance
(`POST …/attendance/manual` or `…/attendance/qr`) until `scheduledEndAt`
(server time — a slow auto-close worker cannot extend the window) →
`POST /tvt/sessions/:id/close` finalizes remaining PENDING rows to ABSENT.

**Reassignment mid-session:** marks, recorder attribution, the clock and
counts are untouched; the new assignee continues inside the same window;
the old assignee loses `start`/`mark`/`close` immediately
(`403 TVT_NOT_ASSIGNEE`). Closed/cancelled sessions reject assignment
changes — the ledger stays historical.

## Errors

| Status | Code | When | Frontend action |
| :--- | :--- | :--- | :--- |
| 422 | `TVT_ASSIGNEE_INELIGIBLE` | Assignee fails eligibility; `error.details.reasons` lists: `EMPLOYEE_NOT_FOUND_OR_WRONG_COMPANY`, `EMPLOYEE_INACTIVE`, `NO_ACTIVE_LOGIN_IDENTITY`, `NOT_SAFETY_DEPARTMENT_MEMBER_FOR_SITE`, `MISSING_OPERATION:<key>` | Show the reasons; link to dept/ops admin |
| 403 | `TVT_ASSIGNEE_INELIGIBLE` | Operational call while the assignment is stale (any gate — lost ops, membership, suspension) | Show "assignment needs attention"; PI/PD alerted |
| 403 | `TVT_NOT_ASSIGNEE` | Non-assignee start/mark/close on an assigned session | Hide operational buttons for non-assignees |
| 403 | `OPERATION_NOT_ASSIGNED` | Caller lacks the `SAFETY_TVT_*` op at all | Role/ops admin path |
| 403 | `ACCESS_DENIED` / permission | Outside leadership/site boundary or missing `TVT_*` permission | Scope fix |
| 409 | `TVT_CONFLICT` | Stale `expectedVersion` | Reload, retry |
| 409 | `TVT_INVALID_TRANSITION` | Assignment change on CLOSED/CANCELLED | Read-only view |
| 409 | `TVT_SESSION_NOT_OPEN` | Marking outside OPEN state | Refresh status |
| 409 | `TVT_ATTENDANCE_DEADLINE_PASSED` | Marking after `scheduledEndAt` | Explain window closed |
| 422 | `TVT_VALIDATION_ERROR` | `reason` missing on replace/clear, bad field values | Field-level errors |

## Backward compatibility

- Existing sessions have `assignedToEmployeeId = null` — the **unassigned**
  state. They behave exactly as before: any operator with the operation +
  site scope may start/mark/close; nothing is backfilled or fabricated.
- Legacy instant-log rows remain `CLOSED` and out of scope for assignment.
- `trainerName`, `audience`, `conductedBy`, all actor fields, the QR
  eligibility/denial rules, duplicate-scan protection, post-close
  corrections, and the punch-in TVT gate are unchanged.
- New fields on existing payloads (`assignedToEmployeeId`, `assignedAt`,
  `defaultAssigneeId`, query params) are additive — older clients ignore
  them safely.

## Verification & deployment

- Unit: `test/unit/tvt` — 75/75 pass.
- Integration: `test/integration/tvt-assignment.test.ts` — 18/18 pass on
  disposable Postgres (`erp_test`) + Redis. Regressions: safety-dashboard
  25/25, attendance-auto-close 3/3, notification-worker 1/1,
  get-response-cache 28/28.
- Typecheck clean; touched-file lint clean; `npm run build` clean.
- **Migration:** `prisma/migrations/20270410000000_tvt_responsibility_assignment`
  adds `SafetyTvtSession.assignedToEmployeeId/assignedByPrincipalId/assignedAt`,
  `SafetyTvtRecurringSchedule.defaultAssigneeId`, and the
  `SafetyTvtSessionAssignment` ledger table — additive, nullable, indexed;
  apply via `prisma migrate deploy` at release time. Not yet applied to dev.

### Known limitations

- `idempotencyKey` on session/schedule create is accepted by the schema for
  forward compatibility; duplicate-create dedupe is not yet enforced
  server-side (pre-existing gap — retries may create a second session).
- `my-tasks` responses may be served from the 60s GET cache like all
  `/tvt/*` reads; action hints are advisory and authority is always
  revalidated server-side on mutation.
