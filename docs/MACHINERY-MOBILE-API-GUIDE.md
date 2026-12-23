# Machinery Department — Mobile API Guide

**Audience:** Flutter mobile app — `SAFETY` inspectors, `SITE_ENGINEER`, and
other field/employee roles. Every endpoint, field name, enum, and response
shape below is copied from the actual implementation — nothing is invented.

**Out of scope for mobile (admin-panel only, intentionally not documented
here):** machine register management (create/edit/submit/review/QR admin),
inspection plan administration, settings, checklist-template management,
machinery providers/categories/document-types admin, competency
administration, and every _decision_ endpoint (report review is documented
because authorized field reviewers exist; examination verification, hold-
release decisions, and return-to-service decisions are separate authorized
operations).

---

## 0. Conventions every request shares

### Authentication & tenancy

```
Authorization: Bearer <access-token>
x-company-id: <company-uuid>
Content-Type: application/json        // multipart/form-data for /media/upload
```

- `Authorization` is the standard access token from login.
- `x-company-id` is required on every machinery call — the tenant guard
  rejects without it (`COMPANY_REQUIRED`).
- All machinery paths are under `/api/v1`.

### Request bodies are strict

Every mutation body rejects unknown or server-owned keys with
`400 UNKNOWN_FIELD`. Machine identity, actor identity, statuses, checklist
versions, content hashes, `answeredByEmployeeId`, `serverRecordedAt` are
always server-derived — never send them.

### Concurrency & idempotency

- `expectedVersion: <int>` — optimistic concurrency on the resource's
  `version`. A stale value returns a conflict error; always refetch before
  retrying.
- `idempotencyKey: <string, 8–80 chars>` — required on create-style
  endpoints. Replaying the same key returns the original record with
  `idempotent: true` instead of a duplicate.

### Pagination

Cursor-based on every list:

```
GET ...?limit=25&cursor=<value-from-nextCursor>
```

`limit` defaults to 25, maximum 100 (machines list allows 200).
`nextCursor: null` means the last page — pass the value back verbatim in
`cursor` for the next page.

### Error envelope

```json
{ "code": "MACHINE_INSPECTION_TASK_NOT_FOUND", "message": "...", "statusCode": 404 }
```

Common codes: `UNKNOWN_FIELD`, `MACHINERY_VALIDATION` (field-level),
`ASSIGNEE_INELIGIBLE`, `TASK_ALREADY_CLAIMED`,
`CHECKLIST_CONFIGURATION_GAP`, `OPERATION_DENIED`, `EVIDENCE_UNAVAILABLE`,
`SELF_VERIFICATION_PROHIBITED`, `SELF_COUNTERSIGN_PROHIBITED`, plus the
standard 401/403/404/409 envelopes. `allowedActions` in list items is
guidance only — every mutation revalidates authority live; never gate UI
security on it.

### Enums used throughout

| Field                | Values                                                                                                             |
| -------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `purpose`            | `INITIAL_RECEIPT`, `PRE_USE`, `PERIODIC`, `POST_REPAIR`, `RELOCATION_REASSEMBLY`                                   |
| `assignmentMode`     | `DEPARTMENT`, `EMPLOYEE`, `EMPLOYEE_SET`                                                                           |
| `task.status`        | `OPEN`, `ASSIGNED`, `IN_PROGRESS`, `AWAITING_REVIEW`, `RETURNED`, `COMPLETED`, `ESCALATED_UNASSIGNED`, `CANCELLED` |
| `answer`             | `PASS`, `FAIL`, `ATTENTION`, `NOT_APPLICABLE`, `PENDING`                                                           |
| `severity`           | `LOW`, `MEDIUM`, `HIGH`, `CRITICAL`                                                                                |
| `finding`            | `PRESENT_VALID`, `PRESENT_EXPIRED`, `MISSING`, `NOT_CHECKED`                                                       |
| `examination result` | `PASS`, `PASS_WITH_CONDITIONS`, `FAIL`, `LIMITED`                                                                  |
| `placement kind`     | `GARAGE`, `WORKSHOP`, `OFFSITE`                                                                                    |

---

## Step 1 — Find the machine

Field work always starts from a machine. Three entry points: list, search,
and QR scan.

### 1a. List machines (site-scoped browse)

```
GET /api/v1/machines?siteId=<uuid>&departmentId=<uuid>&categoryId=<uuid>&status=<s>&q=<text>&limit=50&cursor=<c>
```

Permission `MACHINERY_MACHINE_READ` at any scope the caller holds; the
service intersects with the caller's readable sites — machines outside
scope never appear.

Query params (all optional): `siteId`, `projectId`, `departmentId`,
`categoryId`, `ownershipType`, `status`, `q` (≤100 chars), `cursor`,
`limit` (1–200, default 50). Response `{ "items": [ ...machines... ],
"nextCursor": "..." }` — keyset order is `(updatedAt, id)` descending.

### 1b. Search by serial / manufacturer / model

```
GET /api/v1/machines/lookup?serial=<s>&manufacturer=<m>&model=<m>&q=<text>&limit=20
```

Response:

```json
{
  "items": [
    {
      "matchKind": "SERIAL",
      "id": "machine-uuid",
      "code": "EXC-0042",
      "name": "Excavator 42",
      "manufacturer": "Caterpillar",
      "model": "320D",
      "serialNumber": "CAT0320DXXXX",
      "status": "REGISTERED",
      "ownershipType": "COMPANY_OWNED",
      "siteId": "site-uuid",
      "categoryId": "category-uuid"
    }
  ]
}
```

### 1c. QR scan → machine

```
POST /api/v1/machines/scan
{ "qrValue": "<opaque-value-from-qr>" }
```

`qrValue` 10–80 chars, transported in the body (never a URL — it stays out
of request logs). Requires `MACHINERY_MACHINE_READ` at the machine's site +
`MACHINERY_QR_SCAN` at the machine's backing department.

Response — the machine's identity fields (no financial terms are ever
exposed on scan) plus:

```json
{
  "id": "machine-uuid",
  "code": "EXC-0042",
  "name": "Excavator 42",
  "serialNumber": "...",
  "registrationNumber": "...",
  "status": "REGISTERED",
  "siteId": "...",
  "departmentId": "...",
  "qrCardId": "card-uuid",
  "qrIssuedAt": "2027-01-01T00:00:00.000Z"
}
```

An inactive/unknown card returns 404 `MACHINE_QR_CARD` — show "invalid or
revoked QR" to the user.

### 1d. Machine detail & history reads

```
GET /api/v1/machines/:id            — full detail (sensitive fields withheld per caller rights)
GET /api/v1/machines/:id/events?limit=100
GET /api/v1/machines/:id/submissions — register-review submission history
GET /api/v1/machines/:id/qr/print   — printable card data {machineId, code, name, qrValue, issuedAt}
```

---

## Step 2 — Upload photographs (prerequisite for evidence)

Photographs are uploaded **first** as documents, then referenced by their
`documentId` inside answers, damage reports, examinations, and requests.
Never inline image bytes in JSON.

### 2a. Upload an image

```
POST /api/v1/media/upload?siteId=<uuid>     // or ?projectId=<uuid>, or neither → company scope
Content-Type: multipart/form-data
file: <image>
```

- Allowed MIME: `image/jpeg`, `image/png`, `image/webp`, `image/gif`
  (`INVALID_IMAGE_TYPE` otherwise). Content is sniffed — a renamed binary
  is rejected.
- Scope selection: `siteId` → SITE-scoped document, `projectId` → PROJECT,
  neither → COMPANY. Machine evidence should use the machine's `siteId` —
  wrong-site evidence fails validation when referenced.

Response `201`:

```json
{
  "documentId": "doc-uuid",
  "url": "https://host/api/v1/media/<doc-uuid>?companyId=..&doc=..&exp=..&sig=..",
  "fileName": "IMG_1042.jpg",
  "contentType": "image/jpeg",
  "sizeBytes": 1204421,
  "status": "AVAILABLE"
}
```

Keep `documentId` — it goes into `photoDocumentIds` / `documentIds` /
`evidenceDocumentIds` arrays everywhere below.

### 2b. Read back an image

```
GET /api/v1/media/:id?companyId=..&doc=..&exp=..&sig=..   // signed URL — no auth header needed
GET /api/v1/media/:id                                     // or Bearer + x-company-id
```

Streams the bytes (`content-type`, `inline` disposition). Signed URLs are
valid 7 days.

---

## Step 3 — Open the work inbox

Three complementary views. All return the same projected `task` item
shape (see §3d).

### 3a. Personal active work

```
GET /api/v1/machinery/inspection/my-tasks?view=active&status=RETURNED&limit=25
```

`view=active` (default): tasks where the caller is an active member —
`ASSIGNED`, `IN_PROGRESS`, `RETURNED` (returned work needs correction and
reappears here). `view=history`: the caller's submitted/completed record
(`AWAITING_REVIEW`, `COMPLETED`). An inactive employee receives an empty
list from both — a stale member row never grants operational access.

### 3b. Department pool — unclaimed work the caller can pick up

```
GET /api/v1/machinery/inspection/department-inbox?limit=25
```

Returns claimable `OPEN`/`ESCALATED_UNASSIGNED` tasks assigned to
departments where the caller has a **current effective membership**
(`startedAt <= now`, `endedAt` null or future, not suspended, ACTIVE
department) **and** effective `MACHINERY_INSPECTION_CONDUCT` at the
machine's backing department. Eligibility is evaluated before the page is
cut — paging with `nextCursor` never hides later tasks behind an
ineligible batch.

### 3c. Scoped task list (oversight / filters)

```
GET /api/v1/machinery/inspection/tasks?status=OPEN&machineId=<uuid>&siteId=<uuid>&purpose=PERIODIC&assignedDepartmentId=<uuid>&overdueOnly=true&limit=25
```

Requires site read + `MACHINERY_INSPECTION_VIEW` at the backing
department. A `siteId` outside the caller's readable scope fails **closed**
(empty list — never silently widened). `overdueOnly=true` composes with
`status` (adds `deadlineAt < now`; alone it restricts to active work).

Useful mobile filters: `status=AWAITING_REVIEW` → reports awaiting a
reviewer; `status=RETURNED` → correction queue; `overdueOnly=true` →
overdue work.

### 3d. The task item shape (all three endpoints)

```json
{
  "tasks": [
    {
      "id": "task-uuid",
      "version": 3,
      "status": "OPEN",
      "purpose": "PERIODIC",
      "origin": "SCHEDULED",
      "assignmentMode": "DEPARTMENT",
      "machine": {
        "id": "machine-uuid",
        "code": "EXC-0042",
        "name": "Excavator 42",
        "categoryName": "Earthmoving",
        "primaryPhotoDocumentId": "doc-uuid-or-null"
      },
      "site": { "id": "site-uuid", "name": "Site A1" },
      "storageLocation": "Bay 3, north yard",
      "backingDepartment": { "id": "dept-uuid", "name": "Machinery" },
      "assignedDepartment": { "id": "dept-uuid", "name": "Safety" },
      "lead": { "employeeId": "emp-uuid", "displayName": "A. Inspector" },
      "contributors": [{ "employeeId": "emp-uuid", "displayName": "B. Helper" }],
      "callerRole": "LEAD",
      "dueAt": "2027-03-10T09:30:00.000Z",
      "deadlineAt": "2027-03-10T17:30:00.000Z",
      "overdue": false,
      "report": { "id": "report-uuid", "code": "MIR-00007", "status": "IN_PROGRESS" },
      "configurationGap": null,
      "activeHoldCount": 1,
      "allowedActions": ["CLAIM"]
    }
  ],
  "nextCursor": null
}
```

Drive the UI from `allowedActions` (`CLAIM`, `START`, `SAVE_DRAFT`,
`SUBMIT`) + `status` + `callerRole`; use
`machine.primaryPhotoDocumentId` + `/media/:id` for the thumbnail.
`configurationGap` carries a safe code when the machine's inspection
configuration is incomplete.

### 3e. Task detail & history

```
GET /api/v1/machinery/inspection/tasks/:id          → { ...task, item }   (raw task + projected item)
GET /api/v1/machinery/inspection/tasks/:id/history  → append-only event list, oldest first
GET /api/v1/machinery/inspection/tasks/:id/reminders → { reminders: [...], contract: "..." }
```

Read authority: an active task member always reads; others need site read

- `MACHINERY_INSPECTION_VIEW` at the backing department.

---

## Step 4 — Claim and start

### 4a. Claim a department task

```
POST /api/v1/machinery/inspection/tasks/:id/claim
{ "expectedVersion": 3 }
```

- Only `DEPARTMENT`-mode tasks in `OPEN`/`ESCALATED_UNASSIGNED` are
  claimable; `EMPLOYEE`-mode tasks arrive already assigned.
- Exactly one winner — losers get `409 TASK_ALREADY_CLAIMED`. Show
  "someone else picked this up" and refresh the inbox.
- The winner becomes the task `LEAD` (member row created atomically).
- `TASK_UNASSIGNED_POOL` = the task sits in the unassigned pool and must
  be routed by an assigner first — the inspector cannot claim it.
- `ASSIGNEE_INELIGIBLE` = membership window / suspension / department or
  operation check failed — display the eligibility note, do not retry.

Response: the full task row with `status: "ASSIGNED"`, `version`
incremented, and the caller as `LEAD` in `members`.

### 4b. Start the inspection — pins the checklist

```
POST /api/v1/machinery/inspection/tasks/:id/start
{ "expectedVersion": 4 }
```

Lead only. The server resolves the machine's checklist —
**COMMON + applicable published CATEGORY + MODEL + approved SITE/MACHINE
overrides** — and pins it to a new `MachineHealthReport`
(`resolutionJson.items`, per-item `templatePinsJson`, `resolvedAt`).
Template edits after this instant never rewrite the pinned checklist.

`409 CHECKLIST_CONFIGURATION_GAP` = nothing valid resolved — the task
stays open and visible; the inspector should escalate, not retry.

Response:

```json
{
  "task": {
    "id": "...",
    "status": "IN_PROGRESS",
    "reportId": "report-uuid",
    "version": 5,
    "...": "..."
  },
  "report": {
    "id": "report-uuid",
    "code": "MIR-00012",
    "status": "IN_PROGRESS",
    "version": 0,
    "resolutionJson": { "items": [/* pinned checklist items */] },
    "templatePinsJson": [{ "templateId": "...", "revision": 1, "scopeLevel": "CATEGORY" }]
  },
  "alreadyStarted": false
}
```

`alreadyStarted: true` on retry/resume — reopen `report.id` and continue.

### 4c. Preview the checklist before starting (optional)

```
GET /api/v1/machinery/health/machines/:machineId/checklist-preview?purpose=PERIODIC
GET /api/v1/machinery/health/machines/:machineId/document-compliance-preview
```

`checklist-preview` returns the live resolution result:

```json
{
  "machineId": "...",
  "purpose": "PERIODIC",
  "status": "RESOLVED",
  "gapReason": null,
  "items": [
    {
      "item": { "key": "engine_oil_level", "section": "ENGINE", "...": "..." },
      "itemKey": "engine_oil_level",
      "sourceTemplateKey": "...",
      "originScopeLevel": "CATEGORY",
      "applicabilityState": "APPLIES",
      "applicabilityReason": null,
      "overriddenBy": null
    }
  ],
  "compositionExplanation": ["resolved CATEGORY template ...", "..."],
  "ambiguity": []
}
```

`status: "CONFIGURATION_GAP"` warns the inspector the start will be
blocked — each `UNRESOLVED` item is reported, never silently dropped.

---

## Step 5 — Record answers, measurements, defects, photographs

### Save / resume a draft

```
PUT /api/v1/machinery/inspection/reports/:id/draft
```

Body (all optional except `expectedVersion` — merge semantics by
`itemKey`; repeat calls are resumable):

```json
{
  "expectedVersion": 0,
  "answers": [
    {
      "itemKey": "engine_oil_level",
      "answer": "PASS",
      "remarks": "topped up 1.5L",
      "photoDocumentIds": ["doc-uuid-1", "doc-uuid-2"],
      "capturedAt": "2027-03-10T10:12:00.000Z"
    },
    {
      "itemKey": "hydraulic_pressure",
      "answer": "PASS",
      "measurementValue": "110",
      "measurementUnit": "bar"
    },
    {
      "itemKey": "paint_condition",
      "answer": "NOT_APPLICABLE",
      "naExplanation": "panels removed for workshop retrofit"
    },
    {
      "itemKey": "safety_travel_alarm",
      "answer": "FAIL",
      "remarks": "alarm dead — machine unsafe to move",
      "photoDocumentIds": ["doc-uuid-3"]
    }
  ],
  "meterReadingHours": "4312.5",
  "meterReadingKm": null,
  "meterEvidenceDocumentId": "doc-uuid",
  "fuelObservation": {
    "method": "LITRES",
    "litres": "220",
    "capacityVerified": true
  },
  "generalCondition": {
    "conditionRating": "FAIR",
    "summary": "...",
    "notes": "..."
  },
  "damageObservations": [
    {
      "observationKey": "boom-crack-01",
      "severity": "CRITICAL",
      "description": "Alarm housing cracked, no sound on test",
      "itemKey": "safety_travel_alarm",
      "immediateAction": "machine tagged out at bay 3",
      "photoDocumentIds": ["doc-uuid-3", "doc-uuid-4"]
    }
  ],
  "documentFindings": [
    { "documentTypeKey": "registration_certificate", "finding": "PRESENT_VALID" },
    { "documentTypeKey": "insurance", "finding": "PRESENT_EXPIRED", "remarks": "..." }
  ],
  "initialReceipt": {
    "handoverAt": "2027-03-10T09:00:00.000Z",
    "handoverByName": "Vendor rep",
    "arrivalPhotoDocumentIds": ["..."],
    "startingHourMeter": "4312.5",
    "accessories": [{ "item": "fire extinguisher", "present": true }],
    "existingDamageNotes": "..."
  },
  "adoptItemKeys": ["item-key-from-previous-inspector"]
}
```

Validation enforced at the draft boundary:

- `answer` enum: `PASS | FAIL | ATTENTION | NOT_APPLICABLE | PENDING`.
- `NOT_APPLICABLE` requires the item's `naAllowed` configuration plus an
  `naExplanation` (≥10 chars where configured).
- Measurement items require `measurementValue` (decimal **string** —
  `"110"`, never a float) and the item's exact `measurementUnit`.
- `FAIL` honors the item's `failRequires` — mandatory remarks/photos are
  rejected with `MACHINERY_VALIDATION` naming the missing piece.
- `photoDocumentIds` (≤10/answer, ≤10/observation): every document must be
  AVAILABLE in-company and scope-compatible — quarantined or foreign
  documents fail.
- `damageObservations[].observationKey` is the offline-sync identity —
  supply it from the app so retries/edits converge instead of duplicating.
- `adoptItemKeys`: a replacement inspector explicitly takes responsibility
  for another contributor's item answers — original authorship is never
  erased.

Response:

```json
{
  "report": { "id": "...", "version": 1, "status": "IN_PROGRESS" },
  "protectionsApplied": ["safety_travel_alarm"]
}
```

`protectionsApplied` lists item keys whose **critical FAIL** persisted a
defect + provisional protective hold **atomically with this save** —
idempotent per finding. The inspector can never release that hold; show a
"machine is under protective hold" banner.

---

## Step 6 — Submit (and resubmit after return)

```
POST /api/v1/machinery/inspection/reports/:id/submit
{
  "expectedVersion": 1,
  "declarationText": "I inspected this machine thoroughly and truthfully",
  "observedAt": "2027-03-10T10:30:00.000Z"   // optional
}
```

`declarationText` ≥10 chars — render it as the signature text the
inspector taps to confirm. Submit re-validates **everything**: required
items unanswered → rejected; N/A explanations, measurement units,
mandatory FAIL evidence, and live document availability are all rechecked.

Response: `{ "report": { "status": "SUBMITTED", "currentRevision": 1, ... }, "revision": {...} }`.

After submission the report moves to `AWAITING_REVIEW` on the task side
and appears in the inspector's `my-tasks?view=history`. A reviewer may
`RETURN` it → the task returns to the inspector's **active** list
(`status: RETURNED`), corrections are ordinary draft saves on the same
report, and the next submit creates revision 2 — revisions are append-only.

### Read a report

```
GET /api/v1/machinery/inspection/reports/:id
→ { "report": {...}, "revisions": [...], "reviews": [...] }
```

`resolutionJson.items` on the report is the pinned checklist — reopen it
for read-back or correction exactly as pinned at start.

### Reviewer action (authorized field reviewers only)

```
POST /api/v1/machinery/inspection/reports/:id/review
{ "revision": 1, "decision": "RETURNED", "notes": "at least 10 chars — what to fix" }
```

`decision`: `ACCEPTED` (requires `MACHINERY_INSPECTION_APPROVE`),
`RETURNED` / `REINSPECTION_REQUIRED` (requires
`MACHINERY_INSPECTION_REVIEW`). Anyone who supplied answers, contributed
findings, or submitted the revision can never review it. Review binds the
exact revision + content hash — editing after review is impossible by
construction.

---

## Step 7 — Damage reports, holds, garage placements

Damage found **outside** a checklist report uses the standalone surface
(inside a report it belongs in `damageObservations`).

### 7a. Report damage

```
POST /api/v1/machinery/inspection/machines/:machineId/damage-reports
{
  "severity": "HIGH",
  "description": "Hydraulic hose weeping at boom joint",
  "itemKey": "hydraulic_lines",          // optional link to a checklist item
  "immediateAction": "machine parked, spill kit deployed",
  "photoDocumentIds": ["doc-uuid"],
  "observedAt": "2027-03-10T10:00:00.000Z",
  "idempotencyKey": "dmg-exc42-2027-03-10"
}
```

Response: `{ "damageReport": {...}, "holdCreated": false, "idempotent": false }`.
`CRITICAL` severity persists a provisional protective hold atomically —
`holdCreated: true`.

```
GET /api/v1/machinery/inspection/machines/:machineId/damage-reports?status=OPEN&cursor=&limit=
→ { "damageReports": [...], "nextCursor": "..." }
```

### 7b. Safety holds

```
GET  /api/v1/machinery/inspection/machines/:machineId/holds          → all holds, newest first
POST /api/v1/machinery/inspection/machines/:machineId/holds
{ "reason": "at least 10 chars — why the machine is unsafe", "idempotencyKey": "..." }
→ { "hold": {...}, "idempotent": false }
```

Applying a manual hold requires the hold-operation authority at the
machine's backing department. Inspectors see holds (`status: ACTIVE`),
they never release them — release is the request/countersign flow in
Step 10.

### 7c. Garage / workshop placements

```
POST /api/v1/machinery/inspection/machines/:machineId/placements
{
  "kind": "GARAGE",                       // GARAGE | WORKSHOP | OFFSITE
  "reason": "sent for hydraulic repair",
  "locationDescription": "north workshop",
  "workshopReference": "WO-1188",
  "damageReportId": "uuid-or-null",
  "safetyHoldId": "uuid-or-null",
  "healthReportId": "uuid-or-null",
  "responsibleEmployeeId": "uuid-or-null",
  "photoDocumentIds": ["..."],
  "expectedReturnAt": "2027-03-20T00:00:00.000Z",
  "idempotencyKey": "plc-exc42-2027-03-10"
}
→ { "placement": {...}, "idempotent": false }

GET  /api/v1/machinery/inspection/machines/:machineId/placements
POST /api/v1/machinery/inspection/placements/:id/close
{ "expectedVersion": 0, "actualReturnAt": "...", "closeNotes": "..." }
```

**Closing a placement never clears holds and never authorizes
operation** — it is administrative truth only.

### 7d. Inspection-side readiness preview

```
GET /api/v1/machinery/inspection/machines/:machineId/readiness-preview
→ { "blockers": [{ "code": "SAFETY_HOLD_ACTIVE", "detail": "..." }], "..." : "..." }
```

The B3 canonical readiness endpoint is Step 9 — this preview covers the
inspection-specific facets (holds, open placement, initial-receipt
acceptance, open critical defects).

---

## Step 8 — Machine health views

```
GET /api/v1/machinery/inspection/machines/:machineId/health-reports?purpose=&status=&cursor=&limit=
→ { "reports": [...], "nextCursor": "..." }

GET /api/v1/machinery/inspection/machines/:machineId/health-history
→ { "machine": {id,code,name}, "reports": [...], "damageReports": [...],
    "holds": [...], "placements": [...], "tasks": [...] }

GET /api/v1/machines/:machineId/health-history?cursor=&limit=50&kinds=INSPECTION&kinds=HOLD
→ { "machineId": "...", "events": [{ "at": "ISO", "kind": "INSPECTION|DAMAGE|EXAMINATION|HOLD|PLACEMENT|EPISODE|RETURN_TO_SERVICE", "summary": "...", "entityId": "uuid" }], "nextCursor": "ISO-or-null" }
```

The second history endpoint is the consolidated B3 timeline — merge it
into a single chronological list; `kinds` filters the event classes.

---

## Step 9 — Derived readiness

```
GET /api/v1/machines/:machineId/readiness
```

```json
{
  "machineId": "uuid",
  "state": "READY | READY_WITH_ADVISORY | NOT_READY | UNKNOWN_CONFIGURATION_GAP",
  "blockers": [{ "code": "SAFETY_HOLD_ACTIVE", "detail": "..." }],
  "advisories": [{ "code": "MAINTENANCE_EPISODE_OPEN", "detail": "..." }],
  "configurationGaps": [{ "code": "EXAMINATION_POLICY_MISSING", "detail": "..." }],
  "activeHoldCount": 1,
  "openCriticalDefects": 0,
  "evaluatedAt": "2027-01-10T04:00:00.000Z",
  "caveat": "Derived-live evaluation, never a stored status…"
}
```

Blocker codes: `REGISTER_RETIRED`, `REGISTER_DEACTIVATED`,
`REGISTER_CANCELLED`, `SAFETY_HOLD_ACTIVE`, `IN_GARAGE_OR_WORKSHOP`,
`INITIAL_INSPECTION_MISSING`, `INSPECTION_OVERDUE`, `CRITICAL_DEFECT_OPEN`,
`EXTERNAL_EXAMINATION_MISSING`, `EXTERNAL_EXAMINATION_EXPIRED`,
`REQUIRED_DOCUMENT_MISSING`, `REQUIRED_DOCUMENT_EXPIRED`.
`UNKNOWN_CONFIGURATION_GAP` = the evaluation cannot honestly resolve —
render as "configuration incomplete", never as ready.

---

## Step 10 — External examinations (field submission)

Field users **record** examination evidence; verification is a separate
independent operation that mobile never performs.

### 10a. Record an examination

```
POST /api/v1/machines/:machineId/external-examinations
```

Operation `MACHINERY_EXTERNAL_EXAM_RECORD` at the machine's backing
department. Required: `idempotencyKey`, `examinationType`, `agencyName`,
`examinerName`, `reportNumber`, `examinationAt`, `result`.

```json
{
  "idempotencyKey": "exam-2027-01-10-exc114",
  "examinationType": "THOROUGH_EXAMINATION",
  "agencyName": "National Lifting Inspectors Pvt Ltd",
  "examinerName": "R. Examiner",
  "examinerQualification": "Competent person — lifting equipment",
  "examinerAccreditation": "NABCB accredited",
  "qualificationDocumentIds": ["doc-uuid"],
  "reportNumber": "NLI-2027-01142",
  "certificateNumber": "CERT-9918",
  "examinationAt": "2027-01-08T10:00:00.000Z",
  "nextDueAt": "2028-01-08T10:00:00.000Z",
  "expiryAt": "2028-01-08T10:00:00.000Z",
  "examinationScope": "Full thorough examination",
  "referencedStandard": "company-specified standard",
  "result": "PASS",
  "limitations": "optional free text",
  "defectsSummary": "optional free text",
  "requiredFollowUp": "optional free text",
  "documentIds": ["cert-doc-uuid", "report-doc-uuid"],
  "supersedesExaminationId": "uuid-same-machine-only"
}
```

Every referenced document must exist AVAILABLE in-company.
`supersedesExaminationId` records replacement history — the superseded
examination stops counting immediately.

### 10b. Read examination history

```
GET /api/v1/machines/:machineId/external-examinations?cursor=&limit=
→ { "examinations": [ { "...": "with full review history" } ], "nextCursor": "..." }
```

Show the verification state from each row — an uploaded examination is
**not** verified; display "awaiting independent verification".

---

## Step 11 — Maintenance episodes

```
POST /api/v1/machines/:machineId/maintenance-episodes
{ "idempotencyKey": "ep-exc42-01", "reason": "≥10 chars",
  "damageReportId": "uuid?", "safetyHoldId": "uuid?", "placementId": "uuid?" }
→ { "episode": {...}, "idempotent": false }

GET  /api/v1/machines/:machineId/maintenance-episodes?cursor=&limit=
→ { "episodes": [...], "nextCursor": "..." }

POST /api/v1/machines/:machineId/maintenance-episodes/:episodeId/repair-evidence
{ "expectedVersion": 1, "repairEvidenceDocumentIds": ["doc-uuid"], "repairNotes": "..." }

POST /api/v1/machines/:machineId/maintenance-episodes/:episodeId/close
{ "expectedVersion": 2, "closeNotes": "≥10 chars" }
```

Repair completion is **evidence input only** — closing an episode never
releases a hold and never authorizes operation.

---

## Step 12 — Hold-release & return-to-service requests

Field users may **request**; the decide endpoints are separate authorized
operations (`SELF_COUNTERSIGN_PROHIBITED` is enforced — a requester can
never decide their own request).

### 12a. Request a hold release

```
POST /api/v1/machines/:machineId/holds/:holdId/release-requests
{ "idempotencyKey": "hr-exc42-01", "reason": "≥10 chars — repair done + evidence attached",
  "evidenceDocumentIds": ["doc-uuid"] }
→ { "request": { "status": "PENDING", "...": "..." }, "idempotent": false }

GET /api/v1/machines/:machineId/holds/:holdId/release-requests
→ { "requests": [...] }   // decision snapshot attached when decided
```

Only one PENDING request per hold at a time. Each hold is evaluated
independently — request per hold, never bulk.

### 12b. Request return to service

```
POST /api/v1/machines/:machineId/return-to-service/requests
{ "idempotencyKey": "rts-exc42-01", "reason": "≥10 chars", "evidenceDocumentIds": ["..."] }
→ { "request": {...}, "idempotent": false }

GET /api/v1/machines/:machineId/return-to-service/requests?cursor=&limit=
→ { "requests": [...], "nextCursor": "..." }
```

A decision row carries `gateSnapshotJson` — every gate input at the
decision instant — so a `REJECTED` decision tells the requester exactly
which requirement failed. An `ACCEPTED` decision is authorization **at
that instant**; live readiness can degrade afterwards (new hold, expired
evidence) — always render `/readiness` alongside.

---

## Step 13 — Notifications & realtime

Reuse the existing inbox + socket pipeline — there is no separate
machinery notification store.

### 13a. Inbox

```
GET  /api/v1/notifications?cursor=&limit=50&unreadOnly=true
→ { "notifications": [
     { "id": "...", "eventType": "MACHINE_INSPECTION_TASK_ASSIGNED",
       "title": "...", "body": "...",
       "resourceType": "MACHINE_INSPECTION_TASK",
       "resourceId": "task-or-report-uuid",
       "readAt": null, "publishedAt": "...", "createdAt": "..." }
   ], "nextCursor": "..." }

GET  /api/v1/notifications/unread-count   → { "unreadCount": 3 }
POST /api/v1/notifications/:id/read       → { "id": "...", "readAt": "..." }
POST /api/v1/notifications/read-all       → { "updatedCount": 7, "readAt": "..." }
```

Navigate from `resourceType` + `resourceId`: `MACHINE_INSPECTION_TASK` →
task detail (Step 3e); `MACHINE_HEALTH_REPORT` → report (Step 6). Always
recheck access on open — membership may have changed since the event.

Machinery event types:
`MACHINE_INSPECTION_TASK_ASSIGNED`, `_UNASSIGNED_NOTIFY`, `_CANCELLED`,
`MACHINE_INSPECTION_ESCALATED`, `MACHINE_INSPECTION_REPORT_SUBMITTED`,
`_RETURNED`, `_ACCEPTED`, `_REINSPECTION_REQUIRED`,
`MACHINE_DAMAGE_REPORTED`, `MACHINE_DAMAGE_CRITICAL`,
`MACHINE_SAFETY_HOLD_APPLIED`, `MACHINE_GARAGE_PLACED`,
`MACHINE_GARAGE_RELEASED`, reminder/overdue events.

### 13b. Realtime (Flutter → WebSocket)

```
1. POST /api/v1/notifications/ticket   { "companyId": "uuid" }
   → { "ticket": "jwt", "expiresInSeconds": 60 }
2. wss://host/api/v1/notifications/stream
   Auth: Authorization: Bearer <access-token> + x-company-id  (native)
   or Sec-WebSocket-Protocol: sarjan-ticket.<jwt>             (browser path)
```

On reconnect, do not replay the socket — read `GET /notifications`
(durable inbox) and resume the stream; nothing is lost.

**Email policy (actual, do not infer otherwise):** email intent is
emitted only for escalations, the first overdue reminder per task, and
expired examinations — advance reminders, repeated overdue notices, and
all other events are inbox/realtime only. Email failure never affects
inspection state or inbox delivery.

---

## Quick journey recap

| Journey                             | Steps                                                                                                                                    |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Pool → inspect → submit             | dept-inbox → task → `claim` → `start` → upload photos → `PUT draft` → `POST submit`                                                      |
| Assigned → returned → resubmit      | `my-tasks?view=active` → `start` → draft → submit → (RETURNED) → draft → submit again                                                    |
| Damage → hold → garage              | `POST damage-reports` → holds list → `POST placements` → `close` placement                                                               |
| Repair → evidence → request release | `POST maintenance-episodes` → `repair-evidence` → `close` → `POST release-requests` → watch `/notifications` for decision → `/readiness` |
| Exam evidence                       | `POST /media/upload` × N → `POST external-examinations` → list shows verification status                                                 |
| Badge + open work                   | `unread-count` → `GET /notifications` → tap → open `resourceType`/`resourceId`                                                           |
