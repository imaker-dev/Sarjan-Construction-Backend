# TVT (Toolbox Talk) Sessions — API Guide

Scheduled toolbox talks with a frozen expected roster, QR/manual attendance
marking, lifecycle automation, post-close corrections, and PI-configured
reminder dispatch. Legacy instant-log TVT routes and records are unchanged;
scheduled sessions are a new capability layered on `SafetyTvtSession`.

Every request is `Authorization: Bearer <token>` + `x-company-id: <uuid>`.
All examples use placeholder UUIDs.

## Concepts

- **Session status:** `SCHEDULED → OPEN → CLOSED` or `→ CANCELLED`. Legacy
  instant-log rows exist as `CLOSED` and are not shown by the scheduled
  session endpoints.
- **Attendance status:** `PENDING` (expected, unmarked — displays as blank
  until close), `PRESENT` (**P**), `ABSENT` (**A**). A TVT mark is never a
  daily attendance punch and never touches daily attendance sessions.
- **Start mode:** `AUTOMATIC` (opened by the 60s lifecycle sweep at
  `scheduledStartAt`; may be started early by hand) or `MANUAL` (only opened
  by hand).
- **Attendance method:** `QR`, `MANUAL`, or `BOTH`. QR scans are rejected on
  `MANUAL`-only sessions.
- **Expected roster:** materialized at creation from the audience spec,
  deduplicated across selectors, frozen until close. Walk-ins are allowed
  but always flagged `expected: false`.
- **Times:** `localDate` + `startTime`/`endTime` are site-local, converted to
  UTC using the site timezone (project timezone fallback). Ambiguous or
  nonexistent local times (DST gaps/folds) are rejected with a field-level
  error — never silently shifted.
- **Two ways to get a session:** create a single dated session (§2), or
  create a **recurring daily schedule** (§1) — the worker materializes one
  session per site-local day automatically. Daily talks use schedules;
  ad-hoc talks use single sessions.
- **Permissions:** `TVT_SESSION_READ`, `TVT_SESSION_MANAGE`,
  `TVT_SESSION_CONDUCT`, `TVT_ATTENDANCE_RECORD`, `TVT_ATTENDANCE_CORRECT`
  (explicit, never leadership-inheritable). Every route also requires the
  matching `SAFETY_TVT_*` operation assignment, tenant guard, and
  same-company site/project scope.

## 1. Recurring daily schedule (the normal setup)

A `SafetyTvtRecurringSchedule` is a **standing daily talk**: every site-local
day, the 60-second worker tick materializes one `SCHEDULED` session for that
date, which then auto-opens at `startTime`, takes attendance, auto-closes at
`endTime`, and fires every configured reminder offset — **every day, with no
further action**. Generation is deduplicated per
`(scheduleId, businessDate)`, so repeated ticks/retries never create
duplicates. Each day's roster is re-materialized fresh, so workforce changes
are picked up automatically.

`POST /api/v1/tvt/schedules` — `TVT_SESSION_MANAGE` @ site of `siteId`.

```bash
POST /api/v1/tvt/schedules
{ "siteId": "7c0e8400-e29b-41d4-a716-446655440101",
  "title": "Daily toolbox talk",
  "description": "Morning safety briefing",     # optional
  "trainerName": "R. Kumar",                    # optional
  "meetingPoint": "Gate B muster area",         # optional
  "startTime": "08:00",                         # site-local, every day
  "endTime":   "08:30",
  "attendanceMethod": "BOTH",                   # QR | MANUAL | BOTH
  "reminderOffsetsMin": [15],                   # fires every day at 07:45 local
  "audience": { "allSiteWorkforce": true },
  "effectiveFrom": "2026-12-15",                # optional — first day to generate
  "effectiveUntil": "2027-06-30",               # optional — last day to generate
  "idempotencyKey": "tvt-sched-a91e" }

→ 201 { "id": "ab12cd34-0000-4000-8000-0000000000s1",
        "status": "ACTIVE", "startMinutes": 480, "endMinutes": 510,
        "timezone": "Asia/Kolkata", "expectedCount": 47, "version": 0, … }
```

```bash
GET /api/v1/tvt/schedules?siteId=7c0e8400-…&status=ACTIVE      # TVT_SESSION_READ
GET /api/v1/tvt/schedules/ab12cd34-…                           # TVT_SESSION_READ

PATCH /api/v1/tvt/schedules/ab12cd34-…                         # TVT_SESSION_MANAGE
{ "status": "PAUSED", "expectedVersion": 0 }                   # pause = stop generating
# or edit: { "startTime": "08:15", "reminderOffsetsMin": [30, 10], … }
→ 200 { updated schedule, "version": 1 }
```

Edits apply **only to sessions generated after the edit** — already-created
sessions are unchanged. `PAUSED` stops generation; flipping back to `ACTIVE`
resumes it from the current local date. A day's session is skipped if its
window already ended when the tick runs, or if the local window doesn't
exist that day (rare DST edge).

Generated sessions appear in the normal list — filter or inspect
`scheduleId` on any session to see which schedule produced it.

## 2. Create a single scheduled session

`POST /api/v1/tvt/sessions` — `TVT_SESSION_MANAGE` @ site of `siteId`.

```bash
POST /api/v1/tvt/sessions
{ "siteId": "7c0e8400-e29b-41d4-a716-446655440101",
  "title": "Working at height",
  "topic": "Harness inspection",                      # optional
  "description": "Harness inspection + anchor points", # optional
  "trainerName": "R. Kumar",                           # optional
  "meetingPoint": "Gate B muster area",                # optional
  "localDate": "2026-12-15",
  "startTime": "07:30",
  "endTime": "08:00",
  "startMode": "AUTOMATIC",                            # AUTOMATIC | MANUAL
  "attendanceMethod": "BOTH",                          # QR | MANUAL | BOTH
  "reminderOffsetsMin": [60, 15],                      # 1..120 min, required
  "audience": {
    "allSiteWorkforce": false,
    "departmentIds": ["a1b2c3d4-0000-4000-8000-0000000000d1"],
    "employeeIds":  ["b2c3d4e5-0000-4000-8000-0000000000e1"],
    "contractorIds": ["c3d4e5f6-0000-4000-8000-0000000000c1"]
  },
  "idempotencyKey": "tvt-create-3f9a2c71" }

→ 201 { "id": "9f1ce2b0-0000-4000-8000-0000000000a1",
        "status": "SCHEDULED",
        "siteId": "7c0e8400-…", "projectId": "d4e5f6a7-…",
        "scheduledStartAt": "2026-12-15T02:00:00.000Z",
        "scheduledEndAt":   "2026-12-15T02:30:00.000Z",
        "expectedCount": 47, "version": 0, … }
```

Audience selectors are validated same-company and site-bound; people matched
by multiple selectors appear once. Errors: `400` invalid/ambiguous local
time or bad times, `403` no permission/operation/site scope, `422`
validation.

## 3. List / read sessions

```bash
GET /api/v1/tvt/sessions?siteId=7c0e8400-…&status=SCHEDULED&dateFrom=2026-12-01&dateTo=2026-12-31&limit=50
→ 200 { "items": [ { "id": "9f1ce2b0-…", "title": "Working at height",
                     "status": "SCHEDULED", "scheduledStartAt": "…",
                     "expectedCount": 47, … } ], "nextCursor": null }

GET /api/v1/tvt/sessions/9f1ce2b0-…
→ 200 { full session detail incl. audience, reminders, start/close metadata }
```

Both `TVT_SESSION_READ`. The list is boundary-filtered: scoped principals
only see sessions inside their assigned sites/projects.

## 4. Edit / cancel (SCHEDULED only)

```bash
PATCH /api/v1/tvt/sessions/9f1ce2b0-…              # TVT_SESSION_MANAGE
{ "startTime": "07:45", "reminderOffsetsMin": [30],
  "audience": { "allSiteWorkforce": true },
  "expectedVersion": 0 }
→ 200 { updated session, "version": 1, "expectedCount": <re-materialized> }
```

Audience edits re-materialize the roster. Reminder edit rule: already-claimed
(session, offset) dispatches are never resent; unclaimed offsets recompute
against the new start time.

```bash
POST /api/v1/tvt/sessions/9f1ce2b0-…/cancel        # TVT_SESSION_MANAGE
{ "reason": "Rain — postponed to Friday", "expectedVersion": 1 }
→ 200 { "status": "CANCELLED", "cancelledBy": "…", "cancelledAt": "…" }
```

Cancelled sessions never dispatch reminders and cannot be reopened.

## 5. Start / close

```bash
POST /api/v1/tvt/sessions/9f1ce2b0-…/start         # TVT_SESSION_CONDUCT
{ "expectedVersion": 1 }
→ 200 { "status": "OPEN", "startedBy": "…", "startedAt": "…" }
```

Early start is allowed (including `AUTOMATIC` sessions); start after
`scheduledEndAt` is rejected `409`. The 60s sweep also auto-opens
`AUTOMATIC` sessions — conditional transitions make double-start impossible.

```bash
POST /api/v1/tvt/sessions/9f1ce2b0-…/close         # TVT_SESSION_CONDUCT
{ "expectedVersion": 2 }
→ 200 { "status": "CLOSED", "closedAt": "…" }
```

Close atomically converts every remaining `PENDING` expectation to `ABSENT`
and writes audit. The sweep auto-closes sessions past `scheduledEndAt`.
`PENDING` is never shown as absent while the session is open.

## 6. Roster

```bash
GET /api/v1/tvt/sessions/9f1ce2b0-…/roster?status=PENDING&limit=100
→ 200 { "items": [ { "id": "ee11…", "employeeId": "…", "displayName": "…",
                     "employeeCode": "…", "status": "PRESENT",
                     "markedBy": "…", "markedAt": "…", "markMethod": "QR",
                     "expected": true } ], "nextCursor": null }
```

`TVT_SESSION_READ`. Display mapping: `PRESENT = P`, `ABSENT = A`,
`PENDING = unmarked`.

## 7. Mark attendance

### 7a. Manual batch — `TVT_ATTENDANCE_RECORD`

```bash
POST /api/v1/tvt/sessions/9f1ce2b0-…/attendance/manual
{ "employeeIds": ["b2c3d4e5-…", "ff22…"],
  "idempotencyKey": "tvt-manual-9c1d" }
→ 200 { "results": [ { "employeeId": "b2c3d4e5-…", "status": "PRESENT",
                       "expected": true, "walkIn": false }, … ] }
```

Session must be `OPEN`; `attendanceMethod` must allow manual (`MANUAL` or
`BOTH`). Unknown employees are marked walk-ins when permitted. Each PRESENT
mark creates the `SafetyTvtAttendee` gate row in the same transaction —
the punch-in gate sees it immediately.

### 7b. Session-bound QR scan — `TVT_ATTENDANCE_RECORD`, rate-limited 30/min

```bash
POST /api/v1/tvt/sessions/9f1ce2b0-…/attendance/qr
{ "qrValue": "<opaque labour card value>", "idempotencyKey": "tvt-qr-cc88bb" }
→ 200 { "outcome": "MARKED",                 # MARKED | ALREADY_MARKED | WALK_IN_MARKED
        "employeeId": "b2c3d4e5-…",
        "displayName": "Ramesh Kumar", "employeeCode": "EMP-0042",
        "labourId": "LAB-00037",
        "markedAt": "2026-12-15T02:12:08.000Z", "expected": true }
```

- The QR must resolve to an **active card of the same company**, and the
  worker must be bound to the session site. Unknown, revoked, cross-company,
  or out-of-scope cards all return the same opaque `404` — raw QR values are
  never stored, audited, or logged.
- The session must be `OPEN` and its `attendanceMethod` must permit QR —
  otherwise `409 TVT_SESSION_NOT_OPEN` / `422`.
- Repeat scans are idempotent: `ALREADY_MARKED`, no duplicate rows, one gate
  row.
- A scan is bound to `:id`; a QR scanned outside an active session can never
  create attendance.
- Never creates/closes/edits a daily attendance punch.

## 8. Post-close corrections — `TVT_ATTENDANCE_CORRECT` (explicit grant)

```bash
POST /api/v1/tvt/sessions/9f1ce2b0-…/corrections
{ "expectationId": "ee11…",
  "toStatus": "ABSENT",
  "reason": "Badge reader confirmed he left before close",
  "expectedVersion": 3 }
→ 201 { "id": "cc44…", "fromStatus": "PRESENT", "toStatus": "ABSENT", … }

GET /api/v1/tvt/sessions/9f1ce2b0-…/corrections    # TVT_SESSION_READ
→ 200 [ { "id": "cc44…", "expectationId": "ee11…", "fromStatus": "PRESENT",
          "toStatus": "ABSENT", "reason": "…", "correctedBy": "…",
          "correctedAt": "…" } ]
```

Corrections are `CLOSED`-only, require a reason + `expectedVersion`, and are
immutable history. Flipping `PRESENT → ABSENT` deletes the gate attendee row
in the same transaction; `ABSENT → PRESENT` re-creates it.

## 9. Reminder dispatch inspection — `TVT_SESSION_READ`

```bash
GET /api/v1/tvt/sessions/9f1ce2b0-…/reminders
→ 200 [ { "id": "dd55…", "sessionId": "9f1ce2b0-…", "offsetMinutes": 60,
          "dueAt": "2026-12-15T01:00:00.000Z", "status": "SENT",
          "recipientCount": 12, "dispatchedAt": "…" } ]
```

Dispatch runs on the same 60s worker tick. One row exists per claimed
`(sessionId, offsetMinutes)` — the unique insert is the dedupe claim across
retries/restarts/concurrent workers. `SENT` or `SKIPPED_NO_RECIPIENTS`.
Recipients are login-capable principals only: rostered attendees with
accounts plus site supervisors — **account-less labourers receive no
reminder and none is claimed for them**. Emails go to verified login
addresses only via the durable outbox; SMTP failure never changes session
or attendance state. Notification payloads contain no medical data,
government identifiers, or raw QR values.

## Status / error summary

| Code  | Meaning                                                                                         |
| ----- | ----------------------------------------------------------------------------------------------- |
| `400` | malformed body, ambiguous/nonexistent local time, bad time range                                |
| `401` | unauthenticated / wrong tenant                                                                  |
| `403` | missing permission, operation assignment, or site/project scope                                 |
| `404` | session/roster row not found; opaque QR rejection                                               |
| `409` | not OPEN (`TVT_SESSION_NOT_OPEN`), illegal transition, stale `expectedVersion`, start after end |
| `422` | attendance method disallows the channel; validation                                             |
