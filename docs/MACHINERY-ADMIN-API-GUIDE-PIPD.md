# Machinery Department — PI/PD & Admin API Guide

**Audience:** Admin panel — `ADMIN` (`COMPANY_OWNER`), `HO_ADMIN`, `PI`
(`PROJECT_INCHARGE`), `PD` (`PROJECT_DIRECTOR`). Every payload, enum, and
response below is copied from the actual route schemas — nothing invented.

**For field/inspector APIs see `MACHINERY-MOBILE-API-GUIDE.md`.** This guide
covers the admin surface: setup → machine register → **assigning inspection
work to departments** → recurring schedules → oversight → B3 clearance
decisions → competency governance.

## 0. Shared conventions

```
Authorization: Bearer <access-token>
x-company-id: <company-uuid>
```

- Strict bodies: unknown/server-owned keys → `400 UNKNOWN_FIELD`.
- `expectedVersion` = optimistic concurrency (refetch on conflict).
- `idempotencyKey` (8–80 chars) on create-style endpoints — replay returns
  the original record with `idempotent: true`.
- Lists are cursor-paginated: `{ ..., "nextCursor": "val-or-null" }`.
- Two authority layers everywhere: the **API permission**
  (`MACHINERY_MACHINE_*` at company/site scope) AND the **operation** at
  the machine's backing machinery department (`MACHINERY_INSPECTION_*`,
  `MACHINERY_EXTERNAL_EXAM_*`, …). Both must hold — PI/PD scope alone
  grants neither.

---

## Step 1 — One-time machinery setup (Admin)

### 1a. Starter library — auto-provisioned categories + checklists

A tenant company is provisioned with the starter library atomically at
onboarding — **20 categories, their document requirements, and checklist
templates, all as `DRAFT`**. Nothing is usable until published (Step 1c).

```
GET  /api/v1/machinery/health/library                    — raw library content + provenance
GET  /api/v1/machinery/health/library/coverage-matrix    — purpose coverage per category
GET  /api/v1/machinery/health/library/provisioning-status
GET  /api/v1/machinery/health/library/upgrades           — newer library vs local state
POST /api/v1/machinery/health/library/import             — body: { "categoryKeys"?: [...], "idempotencyKey"?: "..." }  (empty = all 20)
POST /api/v1/machinery/health/library/reconcile          — body: { "categoryKeys"?: [...] }  repairs orphans, never overwrites local edits
```

Categories in the library: `EARTHMOVING`, `GRADING_COMPACTION`,
`MOBILE_LIFTING`, `TOWER_CRANE`, `MATERIAL_HANDLING`, `PERSONNEL_ACCESS`,
`TRANSPORT_HAULAGE`, `TANKER_SERVICE`, `CONCRETE_PRODUCTION`,
`CONCRETE_PUMPING`, `CONCRETE_FINISHING`, `REBAR_FABRICATION`,
`WELDING_CUTTING`, `POWER_GENERATION`, `COMPRESSOR_PNEUMATIC`,
`PILING_DRILLING`, `ROADWORK`, `CRUSHING_SCREENING`, `SMALL_POWER_TOOLS`,
`LIFTING_ACCESSORY`.

### 1b. Checklist templates — review and publish the drafts

```
GET /api/v1/machinery/health/checklist-templates?purpose=PRE_USE&scopeLevel=CATEGORY&status=DRAFT&categoryId=&siteId=&cursor=&limit=
```

Publish each template so it participates in resolution:

```
POST /api/v1/machinery/health/checklist-templates/:id/publish
{ "expectedVersion": 1 }
```

Other lifecycle calls:

```
GET   /api/v1/machinery/health/checklist-templates/:id
PATCH /api/v1/machinery/health/checklist-templates/:id            — { expectedVersion, name?, priority?, recurrenceJson?, effectiveFrom?, effectiveTo?, inspectorCompetency?, includeSections?, items? }
POST  /api/v1/machinery/health/checklist-templates/:id/revisions  — { "expectedVersion": n }  (new working revision)
GET   /api/v1/machinery/health/checklist-templates/:id/versions/:revision
POST  /api/v1/machinery/health/checklist-templates/:id/retire     — { expectedVersion, reason (≥5) }
POST  /api/v1/machinery/health/checklist-templates/:id/weakening-reviews — { revision, notes (≥10) }  records a reviewed weakening decision
```

Create a custom template (e.g., SITE- or MACHINE-scoped):

```
POST /api/v1/machinery/health/checklist-templates
{
  "key": "site_a_crane_extra_checks",
  "name": "Site A crane additions",
  "purpose": "PRE_USE",
  "scopeLevel": "SITE",                    // COMMON|CATEGORY|MODEL|SITE|MACHINE
  "categoryId": "uuid-or-null",            // required for CATEGORY scope
  "siteId": "uuid-or-null",                // required for SITE scope
  "machineId": "uuid-or-null",             // required for MACHINE scope
  "machineTypeKey": null, "manufacturerKey": null, "modelKey": null,
  "priority": 100,
  "includeSections": ["documentation", "operator_cab"],
  "recurrenceJson": { "intervalDays": 30, "triggers": ["CALENDAR"] },
  "effectiveFrom": "2027-03-01T00:00:00.000Z",
  "items": [
    {
      "key": "outrigger_pad_condition",
      "section": "stability",
      "check": "Outrigger pads/mats present, undamaged, correctly deployed",
      "responseType": "PASS_FAIL",          // PASS_FAIL|PASS_FAIL_ATTENTION|MEASUREMENT|TEXT|CHOICE
      "required": true,
      "naAllowed": false,
      "severity": "CRITICAL",               // CRITICAL|MAJOR|MINOR|ADVISORY
      "holdEffect": "ON_FAIL",              // ON_FAIL|ON_ATTENTION|NONE
      "failRequires": { "remarks": true, "photos": 1 },
      "competency": "OPERATOR",             // OPERATOR|TRAINED_INSPECTOR|COMPETENT_PERSON|MANUFACTURER_TECHNICIAN
      "applicability": { "machineTypes": ["mobile_crane"], "engineRequired": true },
      "choices": null, "unit": null, "note": null, "sourceRef": null
    }
  ]
}
```

Resolution composes **COMMON → CATEGORY → MODEL → SITE → MACHINE** — one
winner per level (highest `priority`, ties = ambiguity gap). Machines
inherit their category template automatically; you never create a
per-machine checklist unless genuinely machine-specific.

### 1c. Machine/site overrides — controlled customization

```
GET  /api/v1/machinery/health/overrides?machineId=&siteId=&status=&cursor=&limit=
POST /api/v1/machinery/health/overrides                  — propose (DRAFT)
{ "machineId": "uuid", "action": "ADD|REMOVE|MODIFY", "itemKey": "paint_condition",
  "item": { /* ChecklistItemSchema for ADD/MODIFY */ }, "reason": "≥10 chars" }
POST /api/v1/machinery/health/overrides/:id/submit        — { "expectedVersion": n }  → PENDING_REVIEW
POST /api/v1/machinery/health/overrides/:id/review        — { "decision": "APPROVED|REJECTED", "notes"?, "expectedVersion": n }
GET  /api/v1/machinery/health/overrides/:id
```

**Proposer ≠ reviewer** (independent review enforced). Only `APPROVED`
overrides apply at resolution; removing/weakening a mandatory or CRITICAL
item is classified for critical review. Override statuses:
`DRAFT | PENDING_REVIEW | APPROVED | REJECTED | WITHDRAWN | STALE |
SUPERSEDED`.

### 1d. Document types & requirements

```
GET  /api/v1/machinery-document-types
POST /api/v1/machinery-document-types                    — { key, name, description?, requiresExpiry?, requiresVerification?, sensitive?, sensitiveOperationKey? }
PATCH /api/v1/machinery-document-types/:id               — same + status + expectedVersion
```

Document requirements — which documents a machine must carry:

```
GET  /api/v1/machinery/health/document-requirements?categoryId=&siteId=&status=&cursor=&limit=
POST /api/v1/machinery/health/document-requirements
{
  "documentTypeId": "uuid",
  "categoryId": "uuid-or-null",
  "machineTypeKey": null,
  "ownershipKind": "OWNED|RENTED|PROVIDED|null",
  "siteId": "uuid-or-null",
  "appliesTo": ["..."],
  "requiredAtStage": "REGISTRATION|OPERATIONAL",
  "verificationRequired": true,
  "blocking": true,
  "validityWindowDays": 365,
  "reminderLeadDays": 30
}
PATCH /api/v1/machinery/health/document-requirements/:id  — { expectedVersion, ...same fields, status? }
```

### 1e. Examination requirements (company exam policy)

```
POST /api/v1/machinery/examination-requirements
{ "idempotencyKey": "...", "examinationType": "THOROUGH_EXAMINATION",
  "categoryId": "uuid-or-omit-for-all", "blockingForReadiness": true,
  "defaultValidityMonths": 12 }
GET  /api/v1/machinery/examination-requirements          → { "requirements": [...] }
POST /api/v1/machinery/examination-requirements/:requirementId/deactivate
```

### 1f. Inspection settings — **where initial-receipt work is routed**

```
GET /api/v1/machinery/inspection/settings
PUT /api/v1/machinery/inspection/settings
{
  "initialReceiptDepartmentId": "uuid-or-null",
  "initialReceiptRoutingMode": "MACHINE_DEPARTMENT | CONFIGURED_DEPARTMENT | null",
  "initialReceiptScanSince": "2027-03-01T00:00:00.000Z or null",
  "expectedVersion": 1
}
```

- `CONFIGURED_DEPARTMENT` + `initialReceiptDepartmentId` → every
  initial-receipt inspection task lands in that department's inbox.
- `MACHINE_DEPARTMENT` → falls back to the machine's own backing
  department.
- `null` → explicit configuration gap on the generated task (never a
  silent default).
- `initialReceiptScanSince` = durable boundary for the backstop scan —
  only machines created at/after this instant are recovered; `null`
  disables the scan.

---

## Step 2 — Machine register lifecycle (Admin)

```
POST /api/v1/machines                                   — create draft (201)
```

```json
{
  "idempotencyKey": "reg-exc42-2027",
  "departmentId": "backing-machinery-dept-uuid",
  "siteId": "site-uuid",
  "categoryId": "category-uuid",
  "ownershipType": "COMPANY_OWNED | RENTED | CLIENT_PROVIDED | SUBCONTRACTOR_PROVIDED",
  "name": "Excavator 42",
  "subcategory": "crawler_excavator",
  "manufacturer": "Caterpillar",
  "model": "320D",
  "manufacturingYear": 2021,
  "serialNumber": "...",
  "registrationNumber": "...",
  "capacityValue": "20",
  "capacityUnit": "ton",
  "energyType": "DIESEL",
  "tankCapacityLitres": "410",
  "hasHourMeter": true,
  "hasOdometer": false,
  "initialHourMeterReading": "4312.5",
  "storageLocation": "Bay 3, north yard",
  "receivedAt": "2027-02-20",
  "receiptSource": "PURCHASE",
  "initialCondition": "GOOD",
  "receivedByEmployeeId": "uuid",
  "owned": {
    "purchaseDate": "2027-02-15",
    "supplierId": "uuid",
    "invoiceNumber": "...",
    "purchaseAmount": "8500000",
    "purchaseCurrency": "INR"
  },
  "rented": null,
  "provided": null
}
```

Fill exactly ONE ownership group (`owned`/`rented`/`provided`) matching
`ownershipType`. Money is a string, INR-only (`MoneyString`/`CurrencyCode`).

Lifecycle:

```
PATCH  /api/v1/machines/:id                 — draft edits + expectedVersion
POST   /api/v1/machines/:id/repin-category  — { expectedVersion }
POST   /api/v1/machines/:id/submit          — { expectedVersion } → UNDER_REVIEW
POST   /api/v1/machines/:id/review-start    — { expectedVersion }   (REVIEW authority)
POST   /api/v1/machines/:id/accept          — { expectedVersion, reviewNotes? } → REGISTERED
POST   /api/v1/machines/:id/return          — { expectedVersion, returnReason (≥5), reviewNotes? }
POST   /api/v1/machines/:id/cancel          — { expectedVersion, reason? }
POST   /api/v1/machines/:id/register-state  — { expectedVersion, registerState: "ACTIVE_ENTRY|DEACTIVATED_ENTRY", reason? }
```

Attachments & QR:

```
POST   /api/v1/machines/:id/photos            — { documentId, caption?, sortOrder? }
DELETE /api/v1/machines/:id/photos/:photoId
POST   /api/v1/machines/:id/photos/:photoId/primary
POST   /api/v1/machines/:id/documents         — { documentId, documentTypeId, documentNumber?, issuingAuthority?, issueDate?, expiryDate?, remarks? }
POST   /api/v1/machines/:id/documents/:docId/verify  — { expectedVersion, remarks? }   (REVIEW)
POST   /api/v1/machines/:id/documents/:docId/reject  — { expectedVersion, rejectionReason (≥3) }   (REVIEW)
POST   /api/v1/machines/:id/qr                — issue card
POST   /api/v1/machines/:id/qr/reissue        — { reason? }
POST   /api/v1/machines/:id/qr/revoke         — { reason (≥3) }
GET    /api/v1/machines/:id/qr/print          — printable card data
```

**Registration acceptance automatically triggers the initial-receipt
inspection task** — it lands in the department configured at Step 1f (or
the machine's backing department / explicit config gap).

Auxiliary admin:

```
GET/POST/PATCH /api/v1/machinery-providers(/:id)          — vendor registry
POST /api/v1/machinery-providers/:id/status               — { status: ACTIVE|INACTIVE|ARCHIVED, expectedVersion }
GET/POST/PATCH /api/v1/machinery-categories(/:id)         — company categories (+ /publish, /archive)
POST /api/v1/machinery-categories/:id/availability        — scoped enable/disable { scopeType: PROJECT|SITE, projectId|siteId, state: ENABLED|DISABLED, reason, expectedVersion? }
GET  /api/v1/machinery-categories/:id/effective-availability
GET/POST/PATCH /api/v1/machinery-categories/local(/:id)   — project/site-local categories (+ /publish, /archive-scoped, /scoped-detail, /versions)
```

---

## Step 3 — Assign a department (or person) to inspect a machine

**This is the "assign department to check the health of machinery" flow.**
Two mechanisms: ad-hoc tasks (one machine, one job) and recurring plans
(Step 4). Both produce identical tasks the Safety department sees in
`department-inbox`.

### 3a. Ad-hoc assignment

```
POST /api/v1/machinery/inspection/tasks
```

Requires `MACHINERY_INSPECTION_ASSIGN` at the machine's backing machinery
department + machine read at the site.

**Assign to the Safety department pool** (any member with current
membership + CONDUCT can claim):

```json
{
  "idempotencyKey": "task-exc42-per-2027-03",
  "machineId": "machine-uuid",
  "purpose": "PERIODIC",
  "assignmentMode": "DEPARTMENT",
  "assignedDepartmentId": "safety-dept-uuid",
  "dueAt": "2027-03-10T09:30:00.000Z",
  "deadlineAt": "2027-03-10T17:30:00.000Z",
  "instructions": "Monthly safety inspection — focus on undercarriage",
  "supportingDocumentIds": ["doc-uuid"],
  "reviewerPrincipalId": "uuid-or-null"
}
```

**Assign to a specific employee** (skips claim; that employee is LEAD
immediately):

```json
{
  "idempotencyKey": "task-exc42-ali-2027-03",
  "machineId": "machine-uuid",
  "purpose": "POST_REPAIR",
  "assignmentMode": "EMPLOYEE",
  "leadEmployeeId": "employee-uuid",
  "contributorEmployeeIds": ["helper-emp-uuid"],
  "deadlineAt": "2027-03-11T17:30:00.000Z",
  "reviewerPrincipalId": "reviewer-principal-uuid-or-null"
}
```

`assignmentMode` enum: `DEPARTMENT` | `EMPLOYEE` | `EMPLOYEE_SET`
(EMPLOYEE_SET = named lead + contributor set).
`purpose`: `PRE_USE` | `PERIODIC` | `POST_REPAIR` | `RELOCATION_REASSEMBLY`
(`INITIAL_RECEIPT` is system-generated, never client-created).

Server-side validation on every assignment: assigned department must be
ACTIVE in-company; every named assignee re-validated through
`inspectorEligibility` (current membership, ACTIVE employee+principal,
effective CONDUCT at the machine's backing department) — an ineligible
lead is refused at write time with `ASSIGNEE_INELIGIBLE`.

Response `201` (`200` + `idempotent: true` on replay):

```json
{
  "task": { "id": "task-uuid", "status": "OPEN|ASSIGNED", "version": 0, "...": "..." },
  "idempotent": false
}
```

W-5 uniqueness: a machine can hold only one open task per purpose — a
conflicting create is refused.

### 3b. Reassign / cancel

```
POST /api/v1/machinery/inspection/tasks/:id/reassign
{ "expectedVersion": n, "reason": "≥10 chars", "assignmentMode": "DEPARTMENT",
  "assignedDepartmentId": "other-dept-uuid" }

POST /api/v1/machinery/inspection/tasks/:id/cancel
{ "expectedVersion": n, "reason": "≥10 chars" }
```

Reassignment deactivates the old member rows, creates the new assignment,
and notifies both directions — append-only.

### 3c. Initial-receipt routing (standing assignment)

Step 1f's `initialReceiptRoutingMode` is the standing rule — every
newly-accepted machine's mandatory initial inspection lands in the
configured department's inbox automatically. No per-machine task creation
needed.

---

## Step 4 — Recurring schedules (PI/PD)

```
POST /api/v1/machinery/inspection/plans
```

Requires `MACHINERY_INSPECTION_SCHEDULE_CONFIGURE` at the plan's site.

```json
{
  "idempotencyKey": "plan-safety-monthly-siteA-2027",
  "name": "Monthly safety inspection — Site A fleet",
  "purpose": "PERIODIC",
  "siteId": "site-uuid",
  "machineSelection": {
    "mode": "CATEGORY",
    "categoryIds": ["earthmoving-category-uuid"],
    "includeFutureMachines": true
  },
  "schedule": {
    "kind": "WEEKLY",
    "weekdays": ["MON"],
    "startDate": "2027-04-01",
    "endDate": null,
    "dueTimeMinutes": 540,
    "completionDeadlineMinutes": 1020
  },
  "assignmentRule": {
    "mode": "DEPARTMENT",
    "departmentId": "safety-dept-uuid"
  },
  "reminderPolicy": {
    "offsetsMinutes": [1440, 120],
    "overdueReminders": { "enabled": true, "intervalMinutes": 1440, "maxCount": 3 },
    "escalation": {
      "enabled": true,
      "afterMinutesOverdue": 1440,
      "recipientRule": "PI_PD_IN_SCOPE"
    }
  }
}
```

- `machineSelection.mode`: `MACHINE_LIST` (`machineIds[]`, ≤500) |
  `CATEGORY` (`categoryIds[]`, ≤50) | `ALL_IN_SITE`.
  `includeFutureMachines` = machines arriving later join automatically.
- `schedule.kind`: `ONCE` | `DAILY` | `WEEKLY` (+`weekdays`) |
  `CUSTOM_INTERVAL` (+`intervalValue` 1–52 + `intervalUnit` `DAYS|WEEKS`).
  `dueTimeMinutes`/`completionDeadlineMinutes` are minutes-since-midnight
  **in the plan timezone** (site-derived; `deadline` may roll to next day).
- `reminderPolicy.offsetsMinutes`: advance reminders before due (≤5, each
  ≤7 days). `overdueReminders.intervalMinutes` 30–10080, `maxCount` ≤20.
  `escalation.recipientRule`: `PLAN_OWNER` | `PI_PD_IN_SCOPE` |
  `EXPLICIT_PRINCIPALS` (+`explicitPrincipalIds`, ≤10).
- Response `201`: `{ "plan": {...}, "idempotent": false }` — the plan
  starts `DRAFT`; nothing executes until activated.

### Lifecycle + operational reads

```
POST /api/v1/machinery/inspection/plans/:id/activate    — { "expectedVersion": n }
POST /api/v1/machinery/inspection/plans/:id/pause       — { "expectedVersion": n }
POST /api/v1/machinery/inspection/plans/:id/resume      — { "expectedVersion": n }
POST /api/v1/machinery/inspection/plans/:id/retire      — { "expectedVersion": n }
PUT  /api/v1/machinery/inspection/plans/:id             — edit (creates a new immutable revision)
GET  /api/v1/machinery/inspection/plans?status=&siteId=&purpose=&cursor=&limit=   → { plans, nextCursor }
GET  /api/v1/machinery/inspection/plans/:id             → plan + current snapshot
GET  /api/v1/machinery/inspection/plans/:id/revisions   → { revisions } — every edit is versioned
GET  /api/v1/machinery/inspection/plans/:id/preview?count=10
     → { occurrences: [{localDate, weekday, dueLocal, dueAtUtc, deadlineLocal,
                        deadlineAtUtc, deadlineNextDay, reminderInstants[],
                        dstAdjustment, shiftMinutes}], warnings[], compliance, sideEffects: "NONE" }
```

`PUT` body: `{ expectedVersion, name?, machineSelection?, schedule?,
timezone?, assignmentRule?, reminderPolicy?, changeReason? }` — edits are
**immutable revisions**, never rewrites; already-materialized work is
superseded per policy, not silently mutated.

### Operational occurrence truth + recovery

```
GET  /api/v1/machinery/inspection/plans/:id/occurrences?status=&cursor=&limit=
→ { "occurrences": [ { "id", "occurrenceDate", "dueAtUtc", "deadlineAtUtc",
      "status": "PENDING|MATERIALIZED|SUPERSEDED|CANCELLED|MISSED",
      "machineCount", "selectionInitialized", "selectedMachineCount",
      "fanoutAttempts", "fanoutSuspendedAt", "fanoutSuspended",
      "lastFanoutError", "skipSummaryJson", "createdAt" } ],
    "nextCursor": "...", "suspensionThreshold": 25 }

POST /api/v1/machinery/inspection/plans/:id/occurrences/:occurrenceId/recover-fanout
{ "reason": "≥10 chars — what was fixed" }
```

An occurrence suspends durably after `suspensionThreshold` consecutive
fan-out failures — automatic processing stops for it everywhere. Recovery
is the **only** clearing path: scoped, audited
(`MACHINE_INSPECTION_OCCURRENCE_FANOUT_RECOVERED`), preserves all progress,
and refuses non-suspended occurrences + concurrent double-resets.

---

## Step 5 — PI/PD oversight reads

```
GET /api/v1/machinery/inspection/tasks?status=&siteId=&machineId=&purpose=&assignedDepartmentId=&overdueOnly=true&cursor=&limit=
GET /api/v1/machinery/inspection/tasks/:id
GET /api/v1/machinery/inspection/tasks/:id/history
GET /api/v1/machinery/inspection/tasks/:id/reminders
GET /api/v1/machinery/inspection/reports/:id
GET /api/v1/machinery/inspection/machines/:machineId/health-reports?purpose=&status=
GET /api/v1/machinery/inspection/machines/:machineId/health-history
GET /api/v1/machines/:machineId/health-history?kinds=INSPECTION&kinds=HOLD
GET /api/v1/machines/:machineId/readiness
```

Needs site read + `MACHINERY_INSPECTION_VIEW` at the backing department.
Useful oversight filters:

- `status=AWAITING_REVIEW` → reports waiting for a reviewer
- `status=ESCALATED_UNASSIGNED` → escalated unclaimed work
- `overdueOnly=true` → past deadline (composes with `status`)
- `assignedDepartmentId` → per-department queue

Escalation notifications reach PI/PD in scope automatically via the
plan's `recipientRule: "PI_PD_IN_SCOPE"` — no separate subscription.

---

## Step 6 — Authorized review & B3 clearance decisions

### 6a. Review a submitted report

```
POST /api/v1/machinery/inspection/reports/:id/review
{ "revision": 1, "decision": "ACCEPTED|RETURNED|REINSPECTION_REQUIRED",
  "notes": "≥10 chars" }
```

`ACCEPTED` needs `MACHINERY_INSPECTION_APPROVE`;
`RETURNED`/`REINSPECTION_REQUIRED` need `MACHINERY_INSPECTION_REVIEW`.
Anyone who contributed to the revision can never review it. Decision binds
the exact revision + content hash. Report acceptance is **not** clearance
— the machine's operational state is Step 6b–6d.

### 6b. Verify an external examination

```
POST /api/v1/machines/:machineId/external-examinations/:examinationId/verify
{ "decision": "VERIFIED|REJECTED", "notes": "≥10 chars" }
```

Operation `MACHINERY_EXTERNAL_EXAM_VERIFY`. The verifier is always
distinct from the submitter (`SELF_VERIFICATION_PROHIBITED`); the decision
binds the submitted evidence content hash; decisions are final —
corrections use the replacement chain.

### 6c. Decide a hold-release request (independent countersign)

```
POST /api/v1/machines/:machineId/holds/:holdId/release-requests/:requestId/decide
{ "decision": "ACCEPTED|REJECTED", "notes": "≥10 chars" }
```

Operation `MACHINERY_SAFETY_HOLD_RELEASE`. `SELF_COUNTERSIGN_PROHIBITED` —
the decider can never be the requester. The machine row locks inside the
decision transaction; every gate input is snapshotted
(`decisionSnapshotJson`). Critical-finding holds additionally require an
ACCEPTED follow-up inspection created _after_ the hold — repair evidence
alone never suffices. A gate refusal forces REJECTED with recorded
failures — authority cannot override the gate.

### 6d. Decide a return-to-service request

```
POST /api/v1/machines/:machineId/return-to-service/requests/:requestId/decide
{ "decision": "ACCEPTED|REJECTED", "notes": "≥10 chars" }
```

Operation `MACHINERY_RETURN_TO_SERVICE_AUTHORIZE` — deliberately separate
from the request operation (`MACHINERY_INSPECTION_ASSIGN`). The atomic
gate covers register state, every active hold, open placements, initial-
inspection acceptance, overdue inspections, open critical damage,
examination currency, document currency, configuration gaps — snapshotted
onto `gateSnapshotJson`. ACCEPTED = durable authorization **at that
instant**; live `/readiness` can still degrade afterwards.

---

## Step 7 — Inspector competency governance

A qualification document proves a competency only through a reviewed
**applicability binding** — the acceptance gate reads these at submit
time.

```
POST /api/v1/machinery/competency-applicabilities        — propose (PENDING_REVIEW)
{
  "employeeId": "emp-uuid",
  "competency": "TRAINED_INSPECTOR",     // OPERATOR|TRAINED_INSPECTOR|COMPETENT_PERSON|MANUFACTURER_TECHNICIAN
  "categoryId": "uuid-or-null",
  "machineTypeKey": null, "manufacturerKey": null, "modelKey": null,
  "employeeDocumentId": "uuid-of-qualification-doc",
  "validFrom": "2027-01-01",
  "validUntil": "2028-01-01-or-null",
  "submissionNotes": "..."
}
GET  /api/v1/machinery/competency-applicabilities?employeeId=&competency=&status=&limit=
POST /api/v1/machinery/competency-applicabilities/:id/review   — { decision: APPROVED|REJECTED, reason (≥10), expectedVersion }   (independent reviewer)
POST /api/v1/machinery/competency-applicabilities/:id/revoke   — { reason (≥10), expectedVersion }
GET  /api/v1/machinery/competency-applicabilities/evaluate?employeeId=&machineId=&competency=
     → { "evaluation": {...} } — probe what the submit gate will see for this employee/machine
```

Statuses: `PENDING_REVIEW | APPROVED | REJECTED | REVOKED`. Proposal and
review are distinct acts by distinct people.

---

## Assignment cheat-sheet (the direct answer)

| Goal                                            | Call                          | Key fields                                                                         |
| ----------------------------------------------- | ----------------------------- | ---------------------------------------------------------------------------------- |
| Safety dept picks up work from pool             | `POST /inspection/tasks`      | `assignmentMode: "DEPARTMENT"`, `assignedDepartmentId`                             |
| One named inspector                             | `POST /inspection/tasks`      | `assignmentMode: "EMPLOYEE"`, `leadEmployeeId` (+`contributorEmployeeIds`)         |
| Every new machine's receipt inspection → a dept | `PUT /inspection/settings`    | `initialReceiptRoutingMode: "CONFIGURED_DEPARTMENT"`, `initialReceiptDepartmentId` |
| Recurring dept coverage                         | `POST /inspection/plans`      | `assignmentRule: { mode: "DEPARTMENT", departmentId }`                             |
| Move existing work                              | `POST .../tasks/:id/reassign` | new `assignmentMode` + target                                                      |

The dept sees work in `GET /machinery/inspection/department-inbox`
(mobile); PI/PD watch it via `GET /machinery/inspection/tasks?assignedDepartmentId=…`.
