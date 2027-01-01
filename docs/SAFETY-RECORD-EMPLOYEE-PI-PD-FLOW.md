# Safety Record — Employee Upload & PI/PD Review Flow

Step-by-step API reference for the daily safety-record workflow:

- **Part A — Safety employee** (SITE_ENGINEER, SAFETY-department staff): upload
  evidence, create a record (same-day **or back-dated**), submit for review,
  track own submissions.
- **Part B — PI/PD** (PROJECT_INCHARGE, PROJECT_DIRECTOR): review queue,
  acknowledge, assign actions, return for correction, accept.

Source of truth: `src/modules/safety/records/routes.ts` +
`src/modules/safety/records/service.ts`. Document upload detail:
`docs/SAFETY-EMPLOYEE-PI-PD-DOCUMENT-FLOW.md`.

## Conventions

- Base path: `/api/v1`. All routes require `Authorization: Bearer <token>` and
  `x-company-id: <companyUuid>`.
- Every record mutation body carries `expectedVersion` (optimistic
  concurrency). Responses return the record with its new `version` — pass it
  into the next call. Stale version → `409 CONFLICT`.
- Status flow: `DRAFT → SUBMITTED → UNDER_REVIEW → ACCEPTED`; a `RETURNED`
  record loops back through `SUBMITTED` on resubmit.
- Permissions: create/edit/submit → `SAFETY_RECORD_CREATE` (site scope);
  read → `SAFETY_RECORD_READ`; review actions → `SAFETY_RECORD_REVIEW`;
  accept on verification-required types → `SAFETY_RECORD_VERIFY` operation.

---

## PART A — Safety employee

### A1. Upload evidence files (before creating the record)

Evidence is attached by `documentId`, so files are uploaded first. Two options:

**Option 1 — direct media upload** (`POST /media/upload?siteId=<siteUuid>`),
`multipart/form-data` with the file field. Returns a reusable `documentId`
plus a 7-day signed URL. Allowed: JPEG/PNG/WEBP/GIF/PDF, 10MB, bytes sniffed.

```json
{
  "documentId": "f47ac10b-58cc-4372-a567-0e02b2c3d479",
  "url": "https://…/media/f47ac10b-…?signature=…&expires=…"
}
```

**Option 2 — named site-register upload**
(`POST /org/sites/{siteId}/documents/upload`), for documents that should
appear in the site register (title/type/number/discipline fields — see the
document-flow doc).

Both produce `AVAILABLE` documents scoped to the site — required for
`documentIds` in A3.

### A2. Discover submittable record types

`GET /safety/record-types/submittable?siteId={siteUuid}`

Returns ACTIVE record types the caller may submit at that site (requires
`SAFETY_RECORD_CREATE` + `SAFETY_RECORD_SUBMIT` operation + site boundary).
Response: array of record types — keep `id` (or `key`) for the next step.

```json
[
  {
    "id": "7c9e6679-7425-40de-944b-e07fc1f90ae7",
    "key": "daily-safety-check",
    "name": "Daily Safety Check",
    "latestRevision": 2,
    "requireSafetyVerification": false,
    "status": "ACTIVE"
  }
]
```

### A3. Create the record (same-day or back-dated)

`POST /safety/records` — creates a `DRAFT`, pinned to the type's current
published revision. **201** on success.

```json
{
  "siteId": "3fa85f64-5717-4562-b3fc-2c963f66afa6",
  "recordTypeId": "7c9e6679-7425-40de-944b-e07fc1f90ae7",
  "workDate": "2026-04-28",
  "shiftKey": "MORNING",
  "zone": "Block C",
  "floor": "L2",
  "workActivity": "Scaffolding inspection near lift shaft",
  "audience": { "mode": "SITE" },
  "values": {
    "ppe_compliant": true,
    "housekeeping_score": 4,
    "remarks": "Guardrail missing on east edge — cordoned off"
  },
  "documentIds": ["f47ac10b-58cc-4372-a567-0e02b2c3d479"],
  "relatedHazardIds": [],
  "relatedInspectionIds": [],
  "idempotencyKey": "srec-2026-04-28-site3-morning-01"
}
```

**Back-dated records:** `workDate` is the record's **site-local date**
(`yyyy-mm-dd`). Any past or present local date is accepted — there is no
maximum backdate window (paper catch-up and connectivity loss are intended
uses). Only **future** dates are rejected (`workDate` is compared against
"today" in the site's timezone). A back-dated record uses the identical
payload — just set `workDate` to the earlier date. Note it pins the record
type's *current* revision at create time, and the `missing` report counts the
date as covered once the record is submitted.

Other rules:

- `recordTypeId` **or** `recordTypeKey` (either is accepted).
- `values` is descriptor-validated but may be partial in `DRAFT` — full
  validation runs at submit.
- `documentIds` (max 20) must be `AVAILABLE` documents covering the site
  scope — upload them in A1 first.
- `audience.mode`: `SITE` (default — whole site sees it), `DEPARTMENT`
  (+`departmentId`), or `EMPLOYEES` (+`employeeIds`, 1–50).
- `idempotencyKey` (required, ≤80 chars) — a retry with the same key replays
  the original response; the same key with a different payload is a conflict.

Response — the created record (`status: "DRAFT"`, `version: 0`):

```json
{
  "id": "a1b2c3d4-0000-4000-8000-abcdef123456",
  "siteId": "3fa85f64-…",
  "projectId": "…",
  "recordTypeId": "7c9e6679-…",
  "recordTypeRevision": 2,
  "workDate": "2026-04-28",
  "status": "DRAFT",
  "submittedByEmployeeId": "…",
  "version": 0,
  "latestSubmissionRevision": 0,
  "createdAt": "2026-04-29T05:12:40.000Z"
}
```

### A4. Edit / attach before submit (optional)

While `DRAFT` (or `RETURNED` after a review return — submitter only):

`PATCH /safety/records/{id}` — any editable field + `expectedVersion`:

```json
{
  "values": { "ppe_compliant": true, "housekeeping_score": 5, "remarks": "Fixed" },
  "workActivity": "Scaffolding inspection — follow-up",
  "expectedVersion": 0
}
```

`POST /safety/records/{id}/documents` — additive attach (duplicates ignored):

```json
{ "documentIds": ["8f3c2a10-…"], "expectedVersion": 1 }
```

### A5. Submit for review

`POST /safety/records/{id}/submit`

```json
{ "expectedVersion": 2 }
```

Full descriptor validation is enforced **here** — a record missing required
fields is rejected at submit, not at create. `DRAFT → SUBMITTED`; an
immutable submission revision (v1) is frozen — reviewers see exactly this
snapshot.

### A6. See own uploaded records

`GET /safety/records` — boundary- and audience-filtered in SQL. **The
caller's own records are always included** (the audience clause always passes
for `submittedByPrincipalId = caller`), regardless of the record's audience
mode. There is no `mine` filter — identify own rows by
`submittedByEmployeeId` / `submittedByPrincipalId` in the response.

Useful filters for the own-uploads view:

```
GET /safety/records?siteId={site}&status=RETURNED
GET /safety/records?siteId={site}&workDateFrom=2026-04-01&workDateTo=2026-04-30
GET /safety/records?siteId={site}&recordTypeId={typeId}&status=ACCEPTED
```

Filter params: `siteId`, `projectId`, `recordTypeId`, `workDate` (exact) /
`workDateFrom`+`workDateTo` (range), `status`, `reportingDepartmentId`,
`contractorId`, `actionAssigneeEmployeeId`, `cursor`, `limit` (≤100).
Keyset-paginated: `{ "items": [ …records… ], "nextCursor": "uuid-or-null" }`.

- `GET /safety/records/{id}` — full detail incl. `documentIds`,
  `audienceEmployeeIds`, review fields (`returnReason`, `reviewNotes`,
  `acceptedByPrincipalId`). Storage keys are never exposed.
- `GET /safety/records/{id}/events` — immutable timeline
  (CREATED/SUBMITTED/ACKNOWLEDGED/RETURNED/RESUBMITTED/ACCEPTED…).
- `GET /safety/records/{id}/submissions` — each submitted snapshot (what the
  reviewer actually saw per revision).
- `GET /safety/records/calendar` — per-day upload-status grid (see **B1a**
  for full params + response). For the own-uploads view, call it with your
  own `employeeId`:

```
GET /safety/records/calendar?siteId={site}&month=2027-01&employeeId={self}&limit=50
```

### A7. Fix a RETURNED record

When PI/PD returns the record (`status: RETURNED`, `returnReason` set):

1. `PATCH /safety/records/{id}` — correct `values`/`documentIds` with the
   current `expectedVersion`.
2. `POST /safety/records/{id}/resubmit` `{ "expectedVersion": n }` →
   `SUBMITTED` again; a new submission revision is frozen.

---

## PART B — PI / PD

PROJECT_INCHARGE and PROJECT_DIRECTOR both hold `SAFETY_RECORD_READ` +
`SAFETY_RECORD_REVIEW` (project scope). PI/PD are *privileged readers* —
`SAFETY_RECORD_REVIEW` bypasses the record's audience clause; the site/
project boundary still applies.

### B1. Review queue

`GET /safety/records?siteId={site}&status=SUBMITTED`

Also useful: `status=UNDER_REVIEW` (acknowledged, pending decision),
`status=RETURNED` (awaiting resubmission), `actionAssigneeEmployeeId={empId}`
(actions owned by a person), `workDate` range for a reporting period.

Coverage reports:

- `GET /safety/records/missing?siteId={site}&date=2026-04-28` — per expected
  record type: `SUBMITTED` / `RETURNED_PENDING` / `MISSING` /
  `configured:false` (no requirement window covers the date). Back-dated
  submissions filed in Part A flip a `MISSING` to `SUBMITTED` here.
- `GET /safety/record-requirements?siteId={site}` — the expectation windows
  that drive `missing`.

#### B1a. Upload calendar — `GET /safety/records/calendar`

Monthly per-employee "Daily Report Upload Calendar" at a site. Permission:
`SAFETY_RECORD_READ` at the site's scope.

Query params:

| Param | Required | Notes |
|---|---|---|
| `siteId` | yes | UUID — site boundary enforced |
| `month` | yes | `yyyy-mm` (e.g. `2027-01`) |
| `recordTypeId` | no | restrict the grid to one record type |
| `employeeId` | no | restrict to one employee (the own-uploads view) |
| `search` | no | ≤100 chars — name/code filter on employees |
| `cursor` | no | keyset cursor from `nextCursor` |
| `limit` | no | 1–100, default 50 — rows are **employees**, not days |

```
GET /api/v1/safety/records/calendar?siteId=e9842d9f-…&month=2027-01&limit=50&employeeId=5a5da03f-…
```

Response — one row per active non-labour site employee; `days` is keyed by
zero-padded day-of-month; a day is `null` for future dates or before the
employee's `joiningDate`; cell status comes from the submitter's records that
day (`ACCEPTED > UNDER_REVIEW > SUBMITTED > RETURNED > DRAFT` precedence when
several exist), or `MISSING`. Site-register documents uploaded that day also
count toward `documentCount`/`siteDocumentCount` and can mark a bare-upload
day `SUBMITTED`:

```json
{
  "siteId": "e9842d9f-54f4-4191-9bf2-6f3f8faa8c4e",
  "month": "2027-01",
  "daysInMonth": 31,
  "timezone": "Asia/Kolkata",
  "items": [
    {
      "employeeId": "5a5da03f-de48-41f5-99b8-5f4f73bda9ad",
      "employeeCode": "SE-014",
      "displayName": "Field Engineer",
      "designation": "Site Engineer",
      "days": {
        "01": { "status": "ACCEPTED", "recordCount": 1, "documentCount": 2,
                "siteDocumentCount": 0, "latestRecordId": "…", "latestSiteDocumentLinkId": null },
        "02": { "status": "MISSING", "recordCount": 0, "documentCount": 0,
                "siteDocumentCount": 0, "latestRecordId": null, "latestSiteDocumentLinkId": null },
        "30": null
      },
      "totals": { "submitted": 4, "accepted": 20, "underReview": 1,
                  "returned": 2, "draft": 0, "missing": 3, "documents": 41 }
    }
  ],
  "nextCursor": null
}
```

`latestRecordId` / `latestSiteDocumentLinkId` deep-link into
`GET /safety/records/{id}` / `GET /org/sites/{siteId}/documents/{linkId}`.

### B2. Inspect a record

`GET /safety/records/{id}` → detail incl. `documentIds`, `values`,
`latestSubmissionRevision`, `version` (needed for every action).

Open each evidence file:

`GET /safety/records/{id}/documents/{documentId}` — streams the file
(`content-type` + `content-disposition: attachment`), gated by record
visibility. Never exposes storage paths or signed URLs.

Optional — the exact reviewed snapshot:

- `GET /safety/records/{id}/submissions` — revision list (newest last).
- `GET /safety/records/{id}/submissions/{revision}` — pinned values, evidence
  refs, audience, type revision, and the review decisions that reference it.
- `GET /safety/records/{id}/events` — full immutable timeline.

### B3. Review actions

All four take `expectedVersion` = the record's current `version` and return
the updated record.

**Acknowledge** — `POST /safety/records/{id}/acknowledge`
`SUBMITTED → UNDER_REVIEW` (operational acknowledgement, *not* Safety
verification):

```json
{ "notes": "Reviewed on walkthrough", "expectedVersion": 3 }
```

**Assign corrective action** — `POST /safety/records/{id}/assign-action`
(no status change; assignee must be an ACTIVE employee bound to the record
site):

```json
{
  "assigneeEmployeeId": "d290f1ee-6c54-4b01-90e6-d701748f0851",
  "note": "Reinstall guardrail on east edge before next shift",
  "expectedVersion": 4
}
```

**Return for correction** — `POST /safety/records/{id}/return` → `RETURNED`
(reason mandatory; the submitter edits + resubmits via A7):

```json
{
  "reason": "Missing photo of cordoned area — attach and resubmit",
  "expectedVersion": 5
}
```

**Accept / close** — `POST /safety/records/{id}/accept` → `ACCEPTED`
(terminal positive outcome, from `SUBMITTED` or `UNDER_REVIEW`):

```json
{ "notes": "Verified — all findings closed", "expectedVersion": 6 }
```

Accept rules (pinned on the record's type revision — republishing the type
later cannot change them):

- If the pinned type has `requireSafetyVerification: true`, **only**
  `SAFETY_RECORD_VERIFY` holders may accept — PI/PD `REVIEW` alone is not
  sufficient for those types.
- The submitter can never accept their own record (separation of duties;
  self-approval grants aside, standard callers get `403
  SEPARATION_OF_DUTIES`).

### B4. Typical end-to-end sequence

```
GET  /safety/records?siteId=…&status=SUBMITTED        → pick record, note id
GET  /safety/records/{id}                            → note version + documentIds
GET  /safety/records/{id}/documents/{documentId}     → open each file
POST /safety/records/{id}/acknowledge                → {expectedVersion: v}
POST /safety/records/{id}/assign-action              → optional corrective owner
POST /safety/records/{id}/accept                     → {expectedVersion: v2}
     …or POST /safety/records/{id}/return            → {reason, expectedVersion}
```

---

## Error reference

| Status | Code | Cause |
|---|---|---|
| 400 | `VALIDATION_ERROR` | Malformed body/query (bad UUID, missing `reason`, >20 documentIds) |
| 400 | `workDate` | Not `yyyy-mm-dd`, not a real date, or **future** site-local date |
| 400 | `recordTypeKey` | No ACTIVE type with that key |
| 400 | descriptor validation at submit | Required `values` missing/invalid against the pinned descriptor |
| 400 | transition | Action invalid from current status (e.g. accept a `DRAFT`, submit a `RETURNED` record — use `/resubmit`) |
| 401 | `COMPANY_REQUIRED` / `SITE_REQUIRED` | Missing `x-company-id`, or `siteId` missing where required |
| 403 | `ACCESS_DENIED` | Outside site/project boundary, or missing permission (`*_CREATE`/`*_READ`/`*_REVIEW`) |
| 403 | `SEPARATION_OF_DUTIES` | Submitter accepting their own record |
| 403 | verification gate | `accept` on a `requireSafetyVerification` type without `SAFETY_RECORD_VERIFY` |
| 404 | `SafetyRecord` / `SafetyRecordType` | Not found **or** outside the caller's audience/visibility (uniform denial — restricted records are indistinguishable from missing) |
| 409 | `CONFLICT` | `expectedVersion` mismatch — refetch `GET /safety/records/{id}` and retry |
| 409 | idempotency fingerprint | Reused `idempotencyKey` with a different create payload |
