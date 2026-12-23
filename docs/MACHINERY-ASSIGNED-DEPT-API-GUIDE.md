# Machinery Health — Assigned Department API Guide (Safety / inspecting dept)

**Audience:** members of the department assigned machinery-health
responsibility (typically **Safety**) — dept members who see the work pool,
claim tasks, fill checklists, submit reports, and handle returned work.

All payloads and responses below are copied from the actual route schemas
and service return shapes. Companion docs:
`MACHINERY-ADMIN-API-GUIDE-PIPD.md` (who assigns you the work) and
`MACHINERY-MOBILE-API-GUIDE.md` (wider field surface).

## 0. Conventions

```
Authorization: Bearer <access-token>
x-company-id: <company-uuid>
```

- Strict bodies — unknown keys → `400 UNKNOWN_FIELD`.
- `expectedVersion` = optimistic concurrency on every mutation (refetch on
  conflict).
- `idempotencyKey` (8–80 chars) on create-style calls — replay returns the
  same record with `idempotent: true`.
- Lists: `{ "items"|"tasks"|..., "nextCursor": "…" }` — pass the cursor back
  until `null`.
- Error envelope: `{ "error": { "code": "...", "message": "...", "details": {} } }`.

**Who sees what — the eligibility rule.** A department member appears in
the inbox and can claim/start only when ALL of these hold:

1. Employee record is `ACTIVE`, principal (login) is `ACTIVE`.
2. Current dept membership: `startedAt <= now` AND
   (`endedAt` is null OR `endedAt > now`), not suspended.
3. Effective `MACHINERY_INSPECTION_CONDUCT` operation at the machine's
   **backing machinery department**.
4. Machine `MACHINERY_MACHINE_READ` permission at the machine's site.

A stale member row alone never grants access — every mutation revalidates
the live window.

---

## Step 1 — How work reaches your department

You don't pull work — PI/PD or a recurring plan creates tasks
(`POST /machinery/inspection/tasks` / plans) with
`assignmentMode: "DEPARTMENT"` + your `assignedDepartmentId`. Those tasks
land in your **department inbox** as claimable `OPEN` work. Work assigned
to you personally (`assignmentMode: EMPLOYEE`) appears directly in
**my-tasks**.

Initial-receipt inspections (new machine accepted into the register) also
arrive automatically at the department configured in inspection settings —
no action needed on your side.

## Step 2 — See all machinery you can read

### 2a. Browse the register

```
GET /api/v1/machines?siteId=&projectId=&departmentId=&categoryId=&ownershipType=&status=&q=&cursor=&limit=
```

`limit` 1–200 (default 50). Response:

```json
{
  "items": [
    {
      "id": "machine-uuid",
      "code": "MCH-00042",
      "name": "Excavator 42",
      "categoryId": "...",
      "siteId": "...",
      "status": "REGISTERED",
      "ownershipType": "COMPANY_OWNED",
      "manufacturer": "Caterpillar",
      "model": "320D",
      "serialNumber": "...",
      "departmentId": "...",
      "storageLocation": "Bay 3",
      "...": "..."
    }
  ],
  "nextCursor": "opaque-or-null"
}
```

Rows are scope-filtered — you only ever see machines at sites you can read.
Financial terms are sensitive-gated and never exposed by machine-read.

### 2b. Find one machine

```
GET /api/v1/machines/lookup?serial=&manufacturer=&model=&q=&limit=   → { "items": [ { "matchKind", "id", "code", "name", "manufacturer", "model", "serialNumber", "status", "ownershipType", "siteId", "categoryId" } ] }
POST /api/v1/machines/scan        { "qrValue": "opaque-value-from-qr" }   → serialized machine + "qrCardId", "qrIssuedAt"  (identity only — never financials)
GET /api/v1/machines/:id          → { "machine": {...}, "photos": [{ "id","documentId","isPrimary","sortOrder","caption","attachedAt" }], "documents": [...] }
```

Use `scan` when standing at the machine; `lookup` for serial/name search.

### 2c. Machine's inspection history

```
GET /api/v1/machinery/inspection/machines/:machineId/health-reports?purpose=&status=&cursor=&limit=
    → { "reports": [...], "nextCursor": "..." }
GET /api/v1/machinery/inspection/machines/:machineId/health-history       — event timeline
GET /api/v1/machines/:machineId/health-history?kinds=INSPECTION&kinds=HOLD
GET /api/v1/machines/:machineId/readiness                                 — live readiness + blockers
```

---

## Step 3 — Your work queues (the department inbox)

### 3a. Claimable pool — `department-inbox`

```
GET /api/v1/machinery/inspection/department-inbox?cursor=&limit=
```

Claimable `OPEN`/`ESCALATED_UNASSIGNED` tasks at departments where you
hold a **current** membership + conduct authority. Eligibility filtering
happens before each page is cut — an ineligible leading batch can never
hide your later tasks; the cursor marks the last _examined_ row.

Response — every row is the safe projected item:

```json
{
  "items": [
    {
      "id": "task-uuid",
      "version": 0,
      "status": "OPEN",
      "purpose": "PERIODIC",
      "origin": "PLAN | AD_HOC | INITIAL_RECEIPT",
      "assignmentMode": "DEPARTMENT",
      "machine": {
        "id": "...",
        "code": "MCH-00042",
        "name": "Excavator 42",
        "categoryName": "Earthmoving",
        "primaryPhotoDocumentId": "doc-uuid-or-null"
      },
      "site": { "id": "...", "name": "Site A" },
      "storageLocation": "Bay 3, north yard",
      "backingDepartment": { "id": "...", "name": "Machinery" },
      "assignedDepartment": { "id": "...", "name": "Safety" },
      "lead": null,
      "contributors": [],
      "callerRole": null,
      "dueAt": "2027-03-10T09:30:00.000Z",
      "deadlineAt": "2027-03-10T17:30:00.000Z",
      "overdue": false,
      "report": null,
      "configurationGap": null,
      "activeHoldCount": 0,
      "allowedActions": ["CLAIM"]
    }
  ],
  "nextCursor": "opaque-or-null"
}
```

`allowedActions` is guidance only — `CLAIM`/`START`/`SAVE_DRAFT`/`SUBMIT` —
every mutation revalidates live authority.

### 3b. Your personal queue — `my-tasks`

```
GET /api/v1/machinery/inspection/my-tasks?view=active&status=RETURNED&cursor=&limit=
```

- `view=active` (default): your `ASSIGNED`/`IN_PROGRESS`/`RETURNED` work —
  **returned reports needing correction live here**.
- `view=history`: your `AWAITING_REVIEW`/`COMPLETED` record.
- `status`: narrow further (`ASSIGNED`, `IN_PROGRESS`, `RETURNED`, …).

Same item projection as the inbox; `callerRole` is `LEAD`/`CONTRIBUTOR`.

### 3c. Task detail, history, reminders

```
GET /api/v1/machinery/inspection/tasks/:id          → { ...rawTaskRow, "item": {same projection} }
GET /api/v1/machinery/inspection/tasks/:id/history  → [ { taskEvent rows, createdAt asc } ]
GET /api/v1/machinery/inspection/tasks/:id/reminders
    → { "reminders": [ { "id", "kind": "UPCOMING|DUE|OVERDUE|ESCALATION",
          "sequence", "scheduledForUtc", "status": "PENDING|SENDING|SENT|SUPERSEDED",
          "sentAt", "eventKey" } ], "contract": "..." }
```

`PENDING` reminder rows fire at `scheduledForUtc`; `SUPERSEDED` rows were
killed by completion/cancellation and never fire.

---

## Step 4 — Claim the task (department pool)

```
POST /api/v1/machinery/inspection/tasks/:id/claim
{ "expectedVersion": 0 }
```

Body is exactly `{expectedVersion}` — nothing else. Atomically one winner:
the first claim flips `OPEN → ASSIGNED` and makes you `LEAD`; everyone
else gets `409 TASK_ALREADY_CLAIMED`. Response `200` = task row with
`members` included. Unassigned-pool tasks (`assignedDepartmentId: null`)
can't be claimed — `409 TASK_UNASSIGNED_POOL`.

Requires: current membership in the task's **assigned** department +
conduct at the backing department (checked live — future/ended/suspended
memberships fail).

## Step 5 — Start the inspection (checklist gets pinned)

```
POST /api/v1/machinery/inspection/tasks/:id/start
{ "expectedVersion": 1 }
```

Only the active LEAD can start. The resolved checklist is **pinned once**
to the new report — later template edits never change it.

Response `200`:

```json
{
  "task": { "id": "...", "status": "IN_PROGRESS", "reportId": "report-uuid", "version": 2, "...": "..." },
  "report": {
    "id": "report-uuid", "code": "MHR-0007", "status": "IN_PROGRESS",
    "purpose": "PERIODIC",
    "resolutionJson": {
      "items": [
        { "key": "engine_oil_level", "section": "engine_fluids",
          "check": "Engine oil level within marks", "responseType": "PASS_FAIL",
          "required": true, "naAllowed": false, "severity": "MAJOR",
          "holdEffect": "NONE", "failRequires": { "remarks": true },
          "competency": "OPERATOR",
          "originTemplateId": "...", "originTemplateKey": "...",
          "originRevision": 1, "originScopeLevel": "CATEGORY" }
      ],
      "compositionExplanation": "..."
    },
    "templatePinsJson": [ { "templateId", "templateKey", "revision", "scopeLevel" } ],
    "resolvedAt": "2027-03-08T04:05:00.000Z",
    "draftJson": {}
  },
  "alreadyStarted": false
}
```

- `resolutionJson.items` = the pinned checklist to render (COMMON +
  CATEGORY + MODEL + SITE + MACHINE composition, ordered).
- Retry-safe: calling `start` again on your own in-progress task returns
  `alreadyStarted: true` with the same pinned report.
- Errors: `404` task; `403 NOT_THE_ASSIGNEE` (you're not the lead);
  `409 TASK_NOT_STARTABLE` (`OPEN` — claim first);
  **`409 CHECKLIST_CONFIGURATION_GAP`** — nothing publishable resolves for
  this machine/purpose. The task stays open and visible; the gap is admin
  work (publish a template), not yours.

## Step 6 — Save drafts (answers, photos, damage)

```
PUT /api/v1/machinery/inspection/reports/:id/draft
```

Full body — every field optional except `expectedVersion`; save as often
as you like, resume later:

```json
{
  "expectedVersion": 0,
  "answers": [
    {
      "itemKey": "engine_oil_level",
      "answer": "PASS | FAIL | ATTENTION | NOT_APPLICABLE | PENDING",
      "measurementValue": "12.5",
      "measurementUnit": "mm",
      "text": "free text for TEXT items",
      "choice": "for CHOICE items",
      "remarks": "site remark",
      "naExplanation": "required when answer=NOT_APPLICABLE and the item demands it",
      "photoDocumentIds": ["doc-uuid-1", "doc-uuid-2"],
      "capturedAt": "2027-03-08T04:12:00.000Z"
    }
  ],
  "meterReadingHours": "4325.5",
  "meterReadingKm": null,
  "meterEvidenceDocumentId": "doc-uuid",
  "fuelObservation": {
    "method": "LITRES | PERCENTAGE | GAUGE_OBSERVATION | UNKNOWN | NOT_APPLICABLE",
    "litres": "220.5",
    "percentage": null,
    "gaugeText": null,
    "tankCapacityLitres": "410",
    "capacityVerified": true,
    "methodNote": null
  },
  "generalCondition": {
    "summary": "...",
    "conditionRating": "GOOD | FAIR | POOR",
    "notes": "..."
  },
  "damageObservations": [
    {
      "observationKey": "dent-left-door",
      "severity": "LOW | MEDIUM | HIGH | CRITICAL",
      "description": "≥5 chars",
      "itemKey": "linked-checklist-item-key-or-null",
      "immediateAction": "cordoned the area",
      "photoDocumentIds": ["doc-uuid"]
    }
  ],
  "documentFindings": [
    {
      "documentTypeKey": "operator_manual",
      "finding": "PRESENT_VALID | PRESENT_EXPIRED | MISSING | NOT_CHECKED",
      "remarks": "..."
    }
  ],
  "initialReceipt": {
    "handoverAt": "...",
    "handoverByName": "...",
    "receivedByEmployeeId": "uuid",
    "arrivalPhotoDocumentIds": ["..."],
    "identityPlatePhotoDocumentIds": ["..."],
    "existingDamageNotes": "...",
    "existingDamagePhotoDocumentIds": ["..."],
    "startingHourMeter": "0.0",
    "startingOdometer": null,
    "accessories": [{ "item": "fire extinguisher", "present": true, "notes": null }],
    "discrepancies": "...",
    "acknowledgementDocumentIds": ["..."]
  },
  "adoptItemKeys": ["item-key-from-previous-inspector"]
}
```

- **Photos**: upload first via `POST /media/upload` (multipart) →
  `documentId`, then reference the ids here (≤10 per answer/observation).
- `observationKey` = stable damage identity across edits/retries — client
  supplies it for offline sync; server assigns one when absent.
- **CRITICAL damage protection**: a merged draft containing a critical
  finding persists finding + defect + **provisional protective hold**
  atomically in the same commit — even on a draft save. Holds never come
  off through later edits or inspection actions.
- `adoptItemKeys`: used by a replacement inspector to consciously take over
  another inspector's answers after reassignment — original authorship is
  never erased.
- `initialReceipt` is only meaningful for `INITIAL_RECEIPT` reports.

Response `200` = updated report (status stays `IN_PROGRESS`).

## Step 7 — Submit

```
POST /api/v1/machinery/inspection/reports/:id/submit
{
  "expectedVersion": 3,
  "declarationText": "I declare this inspection was performed in full and the findings recorded are true and complete.",
  "observedAt": "2027-03-08T04:30:00.000Z"
}
```

`declarationText` ≥10 chars — the inspector's signed statement, required.

Server-side gates at submit:

- Required items answered; `NOT_APPLICABLE` explanations where the item
  demands them; FAIL evidence (`failRequires.remarks`/`.photos`);
  measurement units on MEASUREMENT items; no unknown `itemKey`s.
- Missing pieces → `409` listing the unmet items — fix the draft and
  resubmit.
- Version conflict → refetch, merge, retry. Duplicate submission is
  refused — a submitted revision is immutable.

Task → `AWAITING_REVIEW`; PI/PD + configured reviewers get a
`MACHINE_INSPECTION_REPORT_SUBMITTED` notification.

## Step 8 — Returned work: correct & resubmit

Reviewer decisions: `ACCEPTED` / `RETURNED` / `REINSPECTION_REQUIRED`.

- **`RETURNED`** → task flips back, you get
  `MACHINE_INSPECTION_REPORT_RETURNED`, and it reappears in
  `my-tasks?view=active&status=RETURNED`. `POST .../tasks/:id/start`
  again (idempotent resume — the pinned checklist and your attributed
  work are preserved), fix the draft, `submit` again. A new immutable
  revision is created; nothing is overwritten.
- **`REINSPECTION_REQUIRED`** → a fresh inspection task is generated; it
  re-enters the normal queue.

## Step 9 — Read outcomes

```
GET /api/v1/machinery/inspection/reports/:id
→ { "report": {...}, "revisions": [ ...append-only... ], "reviews": [ ... ] }
```

`revisions` is the append-only history; `reviews` holds each decision
(who/when/notes). Task history:

```
GET /api/v1/machinery/inspection/tasks/:id/history → [ events, createdAt asc ]
```

## Step 10 — Reminders & notifications

### Durable inbox (survives restarts; the source of truth)

```
GET  /api/v1/notifications?cursor=&unreadOnly=true
     → { "notifications": [ { "id", "eventType", "title",
           "resourceType": "MACHINE_INSPECTION_TASK|MACHINE_HEALTH_REPORT|...",
           "resourceId": "task-or-report-uuid",
           "readAt": null, "createdAt": "..." } ], "nextCursor": "..." }
GET  /api/v1/notifications/unread-count     → { "unreadCount": 3 }
POST /api/v1/notifications/:id/read         → { "id", "readAt" }
POST /api/v1/notifications/read-all         → { "updatedCount": 4, "readAt": "..." }
```

Navigate from `resourceType`+`resourceId` — open the task/report through
the normal endpoints; **access is revalidated on open** (the notifier also
revalidates at delivery: if you lost access between event and delivery,
you were dropped entirely — no row, no frame).

### Realtime (reconnect → pull inbox to recover)

```
POST /api/v1/notifications/ticket            → single-use ticket (browser WS)
GET  /api/v1/notifications/stream            → WebSocket upgrade
```

Native: `Authorization: Bearer` + `x-company-id` headers. Browser: ticket
in `Sec-WebSocket-Protocol`. Frame shape:
`{"notificationId","eventType","title","resourceType","resourceId","createdAt"}`.
Realtime is a hint — after any disconnect, pull the inbox; nothing is
lost.

### Machinery event types you'll receive

| eventType                                                          | Title                    | Arrives when                     |
| ------------------------------------------------------------------ | ------------------------ | -------------------------------- |
| `MACHINE_INSPECTION_TASK_PUBLISHED`                                | task published           | dept-pool task created for you   |
| `MACHINE_INSPECTION_TASK_ASSIGNED`                                 | assigned to you          | personal assignment / your claim |
| `MACHINE_INSPECTION_TASK_UNASSIGNED_NOTIFY`                        | reassigned away          | work moved off you               |
| `MACHINE_INSPECTION_TASK_CANCELLED`                                | cancelled                | —                                |
| `MACHINE_INSPECTION_ESCALATED`                                     | escalated — unassigned   | overdue unclaimed escalation     |
| `MACHINE_INSPECTION_DUE_SOON`                                      | due soon                 | reminder offset hit              |
| `MACHINE_INSPECTION_OVERDUE`                                       | overdue                  | past deadline                    |
| `MACHINE_INSPECTION_REPORT_SUBMITTED`                              | submitted for review     | you/team submitted               |
| `MACHINE_INSPECTION_REPORT_RETURNED`                               | returned for correction  | reviewer returned it             |
| `MACHINE_INSPECTION_REPORT_ACCEPTED`                               | accepted                 | —                                |
| `MACHINE_INSPECTION_REPORT_REINSPECTION_REQUIRED`                  | re-inspection required   | —                                |
| `MACHINE_DAMAGE_REPORTED` / `MACHINE_DAMAGE_CRITICAL`              | damage / critical + hold | —                                |
| `MACHINE_SAFETY_HOLD_APPLIED`                                      | hold applied             | —                                |
| `MACHINE_EXTERNAL_EXAM_EXPIRING` / `MACHINE_EXTERNAL_EXAM_EXPIRED` | exam expiring/expired    | —                                |
| `MACHINE_OPERATIONAL_DOCUMENT_EXPIRED`                             | document expired         | —                                |

Titles carry machine/report codes only — never finding content, answer
values, or personal data.

**Email policy (actual behavior):** email intent exists only for
escalations, the **first** overdue reminder per task, and expired
examinations. Advance (`DUE_SOON`) reminders and repeated overdue notices
are inbox + realtime only — not emailed.

## Step 11 — Report damage & holds (side actions)

```
POST /api/v1/machinery/inspection/machines/:machineId/damage-reports
{ "severity": "LOW|MEDIUM|HIGH|CRITICAL", "description": "≥5 chars",
  "itemKey": null, "immediateAction": "...", "photoDocumentIds": ["..."],
  "observedAt": "...", "idempotencyKey": "dmg-exc42-001" }

POST /api/v1/machinery/inspection/machines/:machineId/holds
{ "reason": "≥10 chars", "idempotencyKey": "hold-001" }          — manual protective hold

GET  /api/v1/machinery/inspection/machines/:machineId/damage-reports?status=OPEN&cursor=&limit=
GET  /api/v1/machinery/inspection/machines/:machineId/holds
GET  /api/v1/machinery/inspection/machines/:machineId/readiness-preview
```

Critical damage (report or checklist FAIL on a `holdEffect` item) applies
a protective hold automatically — **you can never release it**; hold
release + return-to-service are independent B3 countersigns by other
authorities. Your job ends at accurate capture; clearance is separate.

---

## Journey recap — the full loop

| #   | Moment                   | Call                                                                         |
| --- | ------------------------ | ---------------------------------------------------------------------------- |
| 1   | Work arrives             | automatic — dept inbox / my-tasks                                            |
| 2   | See machines             | `GET /machines`, `/lookup`, `/scan`, `GET /machines/:id`                     |
| 3   | Pool check               | `GET /machinery/inspection/department-inbox`                                 |
| 4   | Claim                    | `POST .../tasks/:id/claim` `{expectedVersion}`                               |
| 5   | Start + pinned checklist | `POST .../tasks/:id/start` → `resolutionJson.items`                          |
| 6   | Fill + save (repeatable) | `PUT .../reports/:id/draft`                                                  |
| 7   | Submit                   | `POST .../reports/:id/submit` `{expectedVersion, declarationText}`           |
| 8   | Returned?                | notification → `my-tasks?view=active&status=RETURNED` → start → fix → submit |
| 9   | Track                    | `GET .../reports/:id`, `GET .../tasks/:id/history`                           |
| 10  | Reminders                | `GET /notifications` (+stream), `GET .../tasks/:id/reminders`                |
