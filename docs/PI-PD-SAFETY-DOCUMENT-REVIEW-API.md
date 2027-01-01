# PI/PD — Safety Document Review API

How a **Project Incharge (PI)** or **Project Director (PD)** sees and checks
the safety documents uploaded by site staff — the daily safety records and
their evidence files — and the review actions they can take.

Source of truth: `src/modules/safety/records/routes.ts` +
`src/modules/safety/records/service.ts` (+ `src/modules/safety/dashboard/`).

## Who is PI/PD here

Leadership = an active role assignment of `PROJECT_INCHARGE` or
`PROJECT_DIRECTOR` (`LEADERSHIP_KEYS`). For safety records this means:

- **Privileged reader** — PI/PD bypass the record *audience* clause (SITE /
  DEPARTMENT / EMPLOYEES) but are still **boundary-scoped**: they only see
  records at sites/projects inside their leadership boundary. Out-of-scope
  records return `404` (uniform denial — existence is never leaked).
- **Review seat** — leadership alone grants `SAFETY_RECORD_REVIEW`
  equivalents for acknowledge / assign-action / return / accept. No extra
  operation needs to be assigned to the dept.
- **Not Safety verification** — if the record type was configured with
  `requireSafetyVerification: true`, only a `SAFETY_RECORD_VERIFY` holder
  (Safety dept) can accept; PI/PD can still acknowledge/assign/return.
- **Separation of duties** — a PI/PD who *submitted* a record can never
  accept their own (unless a `SAFETY_SIGNOFF` self-approval grant exists).

All calls need `Authorization: Bearer <jwt>` + `x-company-id: <uuid>`.

## Record lifecycle

```
DRAFT ──submit──▶ SUBMITTED ──acknowledge──▶ UNDER_REVIEW ──accept──▶ ACCEPTED
   ▲                 │    │                      │
   │                 │    └──assign-action───────┤  (operational, no status change)
   │                 │                           │
   └───── resubmit ◀─RETURNED ◀──── return ◀──────┘
```

PI/PD act on `SUBMITTED` / `UNDER_REVIEW` records only. `expectedVersion`
(optimistic concurrency) is required on every mutation — send the current
`version` from the record payload; `409` means re-read first.

---

## 1. See what's pending — the review queue

### `GET /api/v1/safety/records`

List records visible to the caller, boundary-scoped and audience-filtered in
SQL. Keyset cursor pagination — `{ items: SafetyRecord[], nextCursor }`.

Query params (all optional except pagination rules):

| Param | Type | Purpose |
|---|---|---|
| `siteId` / `projectId` | uuid | restrict to a site / project |
| `recordTypeId` | uuid | one record type |
| `workDate` / `workDateFrom` / `workDateTo` | `YYYY-MM-DD` | local site dates |
| `status` | `DRAFT\|SUBMITTED\|UNDER_REVIEW\|RETURNED\|ACCEPTED` | **the queue filter** |
| `reportingDepartmentId` / `contractorId` | uuid | who reported / which contractor |
| `actionAssigneeEmployeeId` | uuid | by assigned action owner |
| `cursor`, `limit` | uuid, 1–100 (default 50) | pagination |

```http
GET /api/v1/safety/records?siteId=<site>&status=SUBMITTED&workDate=2027-04-01
x-company-id: <company>
Authorization: Bearer <pi-token>
```

Each `SafetyRecord` carries: `id, projectId, siteId, recordTypeId,
recordTypeRevision, workDate, timezone, shiftKey, reportingDepartmentId,
contractorId, zone, floor, workActivity, audienceMode, values` (descriptor
answers), `status, submittedByPrincipalId, submittedByEmployeeId,
submittedAt, acknowledgedBy/At, actionAssignee*, returnReason, returnCount,
acceptedBy/At, reviewNotes, relatedHazardIds, relatedInspectionIds,
latestSubmissionRevision, version`.

> Typical queue calls: `status=SUBMITTED` (unacknowledged) and
> `status=UNDER_REVIEW` (acknowledged, awaiting a decision).

### `GET /api/v1/safety/records/missing?siteId=<uuid>&date=YYYY-MM-DD`

Missing-submission report for one site+date, driven by effective-dated
requirement windows (`/safety/record-requirements`). Per expected type:
`SUBMITTED` (in review or accepted), `RETURNED_PENDING`, `MISSING`, or
`configured:false` when no window covers the date.

### `GET /api/v1/safety/records/calendar?siteId=<uuid>&month=YYYY-MM[&recordTypeId][&employeeId][&search][&cursor][&limit]`

Per-user upload calendar — every active non-labour site employee with their
per-day status (`ACCEPTED | UNDER_REVIEW | SUBMITTED | RETURNED | DRAFT |
MISSING | null`) plus record/document counts. Best overview for "who hasn't
uploaded today".

### `GET /api/v1/safety/dashboard/upcoming` *(optional aggregate)*

Single chronological feed incl. `SAFETY_RECORD` obligations due within
`dueWithinDays` (default 7) — PI/PD see it under their leadership scope.

---

## 2. Check an uploaded document

### `GET /api/v1/safety/records/:id` — record detail

Full record **plus** `documentIds: string[]` (evidence attachments) and
`audienceEmployeeIds` (when `audienceMode=EMPLOYEES`). Storage keys/paths are
never exposed.

```json
{
  "id": "…", "status": "SUBMITTED", "workDate": "2027-04-01",
  "recordTypeId": "…", "recordTypeRevision": 2,
  "values": { "ppeCheck": true, "workersOnSite": 34, "notes": "…" },
  "documentIds": ["<docId-1>", "<docId-2>"],
  "submittedByEmployeeId": "…", "submittedAt": "2027-04-01T09:12:00Z",
  "version": 1, "latestSubmissionRevision": 1
}
```

### `GET /api/v1/safety/records/:id/documents/:documentId` — **view the file**

Streams the evidence document bytes (`content-type` +
`content-disposition: attachment`). Gated by the same record visibility —
PI/PD download any in-boundary record's evidence. A document stays
downloadable while it is attached **or** frozen into a submission revision
(historical evidence of what was reviewed never becomes unreachable);
quarantine/rejection by the Document service still wins. Every download is
audit-logged (`DOCUMENT_DOWNLOADED`).

```http
GET /api/v1/safety/records/<recordId>/documents/<documentId>
```

### `GET /api/v1/safety/records/:id/submissions` — immutable submission history

One entry per submit/resubmit, newest last. Each revision pins the **exact
reviewed values, evidence references, audience, type revision and review
policy flag** — so what a reviewer saw can always be reconstructed even if
the record was later corrected and resubmitted.

### `GET /api/v1/safety/records/:id/submissions/:revision`

One revision **plus the review decisions** (acknowledge/assign/return/accept
events) referencing it — the complete picture of "what was reviewed and what
was decided".

### `GET /api/v1/safety/records/:id/events` — timeline

Immutable domain event log for the record (visibility-gated): submitted,
acknowledged, action assigned, returned, accepted — with actor and revision.

---

## 3. Review actions (PI/PD seat)

All are `POST` under `/api/v1`, all need the record's current `version` as
`expectedVersion`, and all emit notifications to the submitter.

### Acknowledge — `POST /safety/records/:id/acknowledge`

"PI/PD has seen this and is reviewing." `SUBMITTED → UNDER_REVIEW`.
Operational acknowledgement — **not** formal Safety verification.

```json
{ "notes": "Reviewed on site walk — evidence matches PPE checklist", "expectedVersion": 1 }
```

### Assign corrective action — `POST /safety/records/:id/assign-action`

Bind a corrective owner. Allowed in `SUBMITTED`/`UNDER_REVIEW`; **no status
change**. The assignee must be an ACTIVE employee bound to the record's site.

```json
{ "assigneeEmployeeId": "<uuid>", "note": "Fix guardrail by Friday", "expectedVersion": 1 }
```

### Return for correction — `POST /safety/records/:id/return`

`→ RETURNED`; `reason` is mandatory (1–1000 chars). The submitter edits and
`POST /safety/records/:id/resubmit`s — a **new submission revision** is cut,
so the returned state stays auditable.

```json
{ "reason": "Photo 2 shows the wrong zone — re-upload evidence for the north scaffold", "expectedVersion": 1 }
```

### Accept — `POST /safety/records/:id/accept`

Terminal positive outcome → `ACCEPTED`. Two hard rules:

- If the pinned type revision has `requireSafetyVerification: true`, only
  `SAFETY_RECORD_VERIFY` holders (Safety dept) may accept — PI/PD get
  `OPERATION_NOT_ASSIGNED`. Otherwise leadership seat suffices.
- The submitter can never accept their own record (`SEPARATION_OF_DUTIES`).

```json
{ "notes": "Verified — matches site observations", "expectedVersion": 2 }
```

---

## 4. Reference reads

| Endpoint | Purpose |
|---|---|
| `GET /safety/record-requirements?siteId=` | Which record types are *expected* daily at the site (the expectation windows driving `missing`/`calendar`) |
| `GET /safety/record-types` | Record type catalogue (`DRAFT/ACTIVE/RETIRED` filter) |
| `GET /safety/record-types/:id` | Type detail incl. descriptor + `requireSafetyVerification` |

## Error semantics

| Status | When |
|---|---|
| `401` | missing/invalid JWT or `x-company-id` |
| `403` | `OPERATION_NOT_ASSIGNED` (no review seat / verification required), `SEPARATION_OF_DUTIES` (self-accept), scope breach on query filters |
| `404` | record outside your boundary or outside your audience — uniform denial, existence never leaked |
| `409` | `expectedVersion` mismatch — re-read the record and retry |
| `400` | invalid transition (e.g. acknowledge an `ACCEPTED` record), validation errors |

## Notes for the mobile/admin client

- Review queue = `GET /safety/records?status=SUBMITTED` per site; counts can
  come from the safety dashboard sections rather than a second list call.
- Always show `version` → send it back as `expectedVersion`.
- Evidence files never have public URLs — always stream through the gated
  document route.
- `values` shape comes from the record type's pinned descriptor revision —
  render dynamically, don't hardcode fields.
