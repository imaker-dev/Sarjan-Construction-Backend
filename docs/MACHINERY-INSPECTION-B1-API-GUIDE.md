# Machine Health B1 — Inspection, Damage, Holds & Placement API Guide

Complete reference for the B1 milestone: **scoped inspection assignments,
initial health reports, damage reporting, protective holds, and garage/workshop
placement.**

```
Base URL : http://localhost:3000/api/v1
Auth     : Authorization: Bearer <accessToken>
Tenant   : x-company-id: <company-uuid>     ← required on EVERY call below
```

Errors share one envelope: `{ "error": { "code", "message", "requestId" } }`.
`400` validation/unknown field · `401` missing/expired token · `403`
permission/scope/operation failure · `404` unknown **or** invisible to you ·
`409` stale `expectedVersion` / illegal lifecycle transition.

**Strict unknown-field rejection.** Every write body is closed:
`additionalProperties:false` at every object level, enforced by a raw-body
`strictBody` hook. Unknown or server-owned fields are rejected with 400 naming
the offending path — never silently stripped. Server-owned fields (machine
identity, actor identity, all statuses, results, checklist versions, content
hashes, timestamps beyond the explicitly client-meaningful `observedAt`/
`capturedAt`) are absent from every schema and can never be client-supplied.

---

## 0. Concepts and invariants

**Assignment is not authorization.** A task assignment never grants inspection,
review, hold, or release operations. Every work action revalidates at use time:
performing-department membership (not suspended), employee + principal ACTIVE,
the cross-department operation grant at the machine's authorized machinery
department (with grant attribution, expiry, eligibility basis), and the API
permission at the site scope.

**The corrected collaboration model.** A task assigned to the Safety
department is claimable only by genuine Safety members — never by machinery
members, and safety inspectors never need fake machinery membership. Their
authority comes from cross-department operation grants at the machinery
department, validated at write time and re-verified at every use.

**Critical protection at the first durable record.** When an authorized
inspector saves a critical FAIL answer **or a CRITICAL damage observation** —
in a draft save, a submission, or a direct damage report — the server
atomically persists: the finding, the defect row, a provisional protective
hold, the audit row, and the outbox events — in one transaction. The reporter
does **not** need `MACHINERY_SAFETY_HOLD_APPLY` for this automatic
consequence. Every observation carries a **stable `observationKey`** that
survives editing, reordering, retries, return, and resubmission; deduplication
is by identity, never by array position. Resubmitting the same observation
never creates duplicate defects or holds; a genuinely new occurrence uses a
new key and remains distinguishable. Changing the answer or severity back,
removing the observation from a later draft, cancelling the task, deleting a
draft, voiding a report, or submitting repair evidence **never** silently
removes the hold — release is a B3 gated authority and no B1 endpoint clears
any hold.

**One final review outcome per submission revision.** The review transaction
atomically claims the exact submitted revision and content hash. Concurrent
contradictory decisions produce exactly one winner; the loser receives a clean
`409 REPORT_ALREADY_REVIEWED` — never two review rows, contradictory events,
or HTTP 500. Repeating the **same** decision as the **same** reviewer on the
**same** revision is retry-safe replay: the persisted outcome is returned with
`replayed: true` and no duplicate row. After a return + resubmission the old
revision's decisions are permanently stale.

**Competency is evidence, never inference.** Inspector competency is verified
exclusively through reviewed evidence: an `EmployeeDocument` with
`verificationStatus = VERIFIED` and an unexpired expiry date, of a document
type mapped to the item's required competency. Membership, assignment, and
operation grants are **never** competency evidence. Submission records an
honest `inspectorCompetencySnapshot` (VERIFIED / MISSING / EXPIRED per item);
accepting a report whose competency-pinned items lack verified evidence is
blocked with `409 COMPETENCY_EVIDENCE_MISSING` — the report can still be
returned for correction. Missing competency never blocks critical-damage
reporting: danger is always reportable.

**The rollout boundary is explicit.** New registrations create their
initial-receipt task transactionally. Pre-existing fleet machines remain
explicitly unassessed: the backstop repair scan only recovers machines created
at/after the durable `initialReceiptScanSince` boundary set consciously in
inspection settings. With no boundary configured the scan is disabled — it is
a repair mechanism for demonstrably missed post-rollout triggers, never a
silent historical-fleet backfill. Already-created tasks are never deleted
automatically.

**Initial-receipt routing is configured, never defaulted.** When a new
machine's initial inspection cannot be routed — no explicit
`initialReceiptRoutingMode` policy, an inactive or scope-incompatible
configured department — the task is created in a configuration-gap state
surfacing the exact gap. The server never silently falls back to the machine's
backing machinery department, and a machine at Site B is never routed into a
Site A-scoped department. Routed reviewers are validated for same-company
employment, ACTIVE status, and separation of duties (never the lead inspector
of the same task); an ACTIVE principal alone is insufficient.

**Evidence is authorized, not just present.** Every document reference —
answer photos, damage photographs, meter evidence, receipt/identity/
acknowledgement documents, document findings, placement/return evidence — is
validated at write time **and revalidated at submission**: the caller must
have uploaded the document or hold `DOCUMENT_READ` at its captured scope,
the document must be AVAILABLE (never quarantined), in the same company, and
scope-compatible with the machine. Sensitive machine evidence remains
operation-gated. Validation is batched per save, not per answer. Report
serialization exposes document ids and metadata only — never storage keys or
download URLs.

**Independent machine facets.** Registration lifecycle, physical placement,
maintenance condition, safety holds, and operational eligibility are separate
facets. Closing a garage placement is an administrative record-keeping act:
it never clears holds and never implies readiness.

**Report acceptance ≠ machine clearance.** An ACCEPTED report means the report
was reviewed. It says nothing about operational safety. The readiness preview
is explicitly incomplete and never infers READY from zero holds.

**Offline synchronization contract.** Clients may capture drafts/evidence
offline, but server state changes only on synchronization: damage reports
carry client idempotency keys, draft/review commands carry `expectedVersion`
optimistic concurrency (stale edits are rejected with 409 — never silently
overwritten), both captured-at and server-recorded-at timestamps are
preserved, and authorization + evidence are revalidated server-side on sync.
Be precise about retry semantics: **review decisions are replay-safe** (same
reviewer + same decision + same revision returns the persisted outcome), and
**damage-report creation is idempotent by client key**; draft saves are
**not** idempotent commands — a retried save with a stale version is a clean
conflict the client must resolve by re-reading. Final review and clearance
decisions are online-only. No mobile offline storage/UI is built by this
backend milestone — this is the server-side contract only.

---

## 1. Lifecycle matrices

### 1.1 Task lifecycle

```
OPEN ──claim──> ASSIGNED ──start──> IN_PROGRESS ──submit──> AWAITING_REVIEW ──accept──> COMPLETED
  │                │                   │                        │
  │                │                   └──return──> RETURNED ──resubmit──> AWAITING_REVIEW
  │                │                                                         (correction loop)
  ├──reassign──> (same state, members rotated, history appended)
  ├──lead departs/loses eligibility──> OPEN (department tasks, back to claimable pool)
  │                                   or ESCALATED_UNASSIGNED (explicitly-targeted tasks)
  └──cancel──> CANCELLED (terminal)
```

| State                  | Meaning                                                                                                           |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `OPEN`                 | Department-assigned, in the claimable pool — no individual lead yet                                               |
| `ASSIGNED`             | Has an active lead (claimed or explicitly assigned)                                                               |
| `IN_PROGRESS`          | Inspection started — resolution pinned, report exists                                                             |
| `AWAITING_REVIEW`      | Report submitted, awaiting review decision                                                                        |
| `RETURNED`             | Reviewer returned for correction — draft editable again                                                           |
| `COMPLETED`            | Terminal — review concluded (accepted, or returned with re-inspection required: **never** evidence of acceptance) |
| `CANCELLED`            | Terminal — cancelled with reason                                                                                  |
| `ESCALATED_UNASSIGNED` | Surfaced stuck state — never silently completed or lost                                                           |

### 1.2 Report lifecycle

```
DRAFT ──submit──> SUBMITTED ──accept──> ACCEPTED     (immutable revisions throughout)
                  │──return──> RETURNED ──correct──> resubmit (new revision)
                  └──reinspection──> REINSPECTION_REQUIRED
```

Every submission creates an immutable revision row with a content hash.
Review decisions bind to the exact revision number **and** content hash —
stale or altered content is rejected.

### 1.3 Hold / placement facets

```
MachineSafetyHold   : ACTIVE (B1 terminal — no release path exists yet; B3)
MachinePlacement    : OPEN ──close──> CLOSED   (never affects holds or readiness)
MachineDamageReport : OPEN (closure path arrives with repair-evidence flows)
```

---

## 2. Permission and operation matrix

| Endpoint                                                                                     | API permission (scope)                                                       | Operation (at machine's machinery dept)                                                            |
| -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| GET/PUT `/settings`                                                                          | `MACHINERY_MACHINE_READ` / `MACHINERY_MACHINE_MANAGE` (company)              | —                                                                                                  |
| POST `/tasks`                                                                                | `MACHINERY_MACHINE_MANAGE` (machine site)                                    | `MACHINERY_INSPECTION_ASSIGN`                                                                      |
| GET `/tasks`, `/tasks/{id}`, `/tasks/{id}/history`                                           | `MACHINERY_MACHINE_READ` (task site; PI/PD project scope covers child sites) | —                                                                                                  |
| POST `/tasks/{id}/reassign`, `/cancel`                                                       | `MACHINERY_MACHINE_MANAGE` (machine site)                                    | `MACHINERY_INSPECTION_ASSIGN`                                                                      |
| GET `/my-tasks`, `/department-inbox`                                                         | `MACHINERY_MACHINE_READ` + genuine department membership                     | —                                                                                                  |
| POST `/tasks/{id}/claim`                                                                     | `MACHINERY_MACHINE_READ` (site) + membership in the **assigned** department  | `MACHINERY_INSPECTION_CONDUCT`                                                                     |
| POST `/tasks/{id}/start`                                                                     | same + active lead                                                           | `MACHINERY_INSPECTION_CONDUCT`                                                                     |
| PUT `/reports/{id}/draft`                                                                    | `MACHINERY_MACHINE_READ` (site) + active lead/contributor                    | `MACHINERY_INSPECTION_CONDUCT`                                                                     |
| POST `/reports/{id}/submit`                                                                  | active lead                                                                  | `MACHINERY_INSPECTION_SUBMIT`                                                                      |
| POST `/reports/{id}/review`                                                                  | `MACHINERY_MACHINE_REVIEW` (site)                                            | `MACHINERY_INSPECTION_REVIEW` (RETURNED/REINSPECTION) or `MACHINERY_INSPECTION_APPROVE` (ACCEPTED) |
| GET `/reports/{id}`                                                                          | `MACHINERY_MACHINE_READ` (site)                                              | —                                                                                                  |
| POST `…/damage-reports`                                                                      | `MACHINERY_MACHINE_READ` (site)                                              | `MACHINERY_DEFECT_REPORT`                                                                          |
| GET `…/damage-reports`                                                                       | `MACHINERY_MACHINE_READ` (site)                                              | —                                                                                                  |
| POST `…/holds`                                                                               | `MACHINERY_MACHINE_MANAGE` (site)                                            | `MACHINERY_SAFETY_HOLD_APPLY`                                                                      |
| GET `…/holds`, `…/placements`, `…/health-reports`, `…/health-history`, `…/readiness-preview` | `MACHINERY_MACHINE_READ` (site)                                              | —                                                                                                  |
| POST/close `…/placements`                                                                    | `MACHINERY_MACHINE_MANAGE` (site)                                            | `MACHINERY_PLACEMENT_RECORD`                                                                       |

Notes:

- Operations are validated at the machine's **authorized machinery department**,
  never at the performing (e.g. Safety) department. Cross-department grants are
  the mechanism — fake membership is never required.
- Self-review prohibition covers **everyone who supplied answers, contributed
  to the submitted findings, or submitted that revision** — not just the lead.
  It applies even when the inspector holds full review authority.
- The automatic protective hold on critical findings does **not** require the
  reporter to hold `MACHINERY_SAFETY_HOLD_APPLY` — manual holds always do.

---

## 3. Settings

### GET `/machinery/inspection/settings`

```json
→ 200
{
  "companyId": "…",
  "initialReceiptDepartmentId": "…" | null,
  "initialReceiptRoutingMode": "CONFIGURED_DEPARTMENT" | "MACHINE_DEPARTMENT" | null,
  "initialReceiptScanSince": "2026-05-01T00:00:00.000Z" | null,
  "version": 3
}
```

### PUT `/machinery/inspection/settings`

```json
{
  "initialReceiptDepartmentId": "<dept-uuid>",
  "initialReceiptRoutingMode": "CONFIGURED_DEPARTMENT",
  "initialReceiptScanSince": "2026-05-01T00:00:00.000Z",
  "expectedVersion": 3
}
```

| field                        | req | type                 | notes                                                                                                                                                                                                                                                                          |
| ---------------------------- | --- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `initialReceiptDepartmentId` | yes | uuid \| null         | null clears the configured department — with CONFIGURED_DEPARTMENT mode new machines then surface the configuration-gap state                                                                                                                                                  |
| `initialReceiptRoutingMode`  | opt | enum \| null         | explicit routing policy: `CONFIGURED_DEPARTMENT` uses the referenced department (validated ACTIVE + scope-compatible per machine); `MACHINE_DEPARTMENT` is the conscious fallback to the machine's backing department; null/absent = configuration gap, never a silent default |
| `initialReceiptScanSince`    | opt | iso datetime \| null | durable rollout boundary for the backstop repair scan: only machines created at/after this instant are recovered; null disables the scan — pre-existing fleet machines are never silently backfilled                                                                           |
| `expectedVersion`            | opt | int                  | optimistic concurrency on the settings row                                                                                                                                                                                                                                     |

---

## 4. Tasks

### POST `/machinery/inspection/tasks` — create manual task

Minimum valid body:

```json
{
  "machineId": "uuid",
  "purpose": "PERIODIC",
  "assignmentMode": "DEPARTMENT",
  "assignedDepartmentId": "uuid",
  "idempotencyKey": "insp-2026-001"
}
```

Fully populated:

```json
{
  "machineId": "uuid",
  "purpose": "POST_REPAIR",
  "assignmentMode": "EMPLOYEE_SET",
  "leadEmployeeId": "uuid",
  "contributorEmployeeIds": ["uuid"],
  "dueAt": "2026-05-20T04:30:00.000Z",
  "deadlineAt": "2026-05-20T10:30:00.000Z",
  "instructions": "Verify boom-pin replacement before next shift",
  "supportingDocumentIds": ["uuid"],
  "reviewerPrincipalId": "uuid",
  "idempotencyKey": "insp-2026-002"
}
```

| field                    | req  | type                                                       | notes                                                                      |
| ------------------------ | ---- | ---------------------------------------------------------- | -------------------------------------------------------------------------- |
| `machineId`              | yes  | uuid                                                       | must belong to the tenant company                                          |
| `purpose`                | yes  | `PRE_USE` `PERIODIC` `POST_REPAIR` `RELOCATION_REASSEMBLY` | `INITIAL_RECEIPT` is rejected — system-triggered only                      |
| `assignmentMode`         | yes  | `DEPARTMENT` `EMPLOYEE` `EMPLOYEE_SET`                     |                                                                            |
| `assignedDepartmentId`   | cond | uuid                                                       | required for `DEPARTMENT`; the performing department (often Safety)        |
| `leadEmployeeId`         | cond | uuid                                                       | required for `EMPLOYEE`/`EMPLOYEE_SET`; membership validated at write time |
| `contributorEmployeeIds` | opt  | uuid[] ≤20                                                 | `EMPLOYEE_SET` support cast                                                |
| `dueAt` / `deadlineAt`   | opt  | iso datetime \| null                                       | due window                                                                 |
| `instructions`           | opt  | string ≤2000 \| null                                       |                                                                            |
| `supportingDocumentIds`  | opt  | uuid[] ≤10                                                 | validated through the document service                                     |
| `reviewerPrincipalId`    | opt  | uuid \| null                                               | routing hint — never a grant                                               |
| `idempotencyKey`         | yes  | string 8–80                                                | replay returns the same task; conflicting reuse is rejected                |

```json
→ 200
{ "task": { "id", "companyId", "machineId", "siteId", "projectId", "purpose",
            "status": "OPEN"|"ASSIGNED", "assignedDepartmentId", "version": 1,
            "dueAt", "deadlineAt", … }, "idempotent": false }
```

Stable errors: `VALIDATION` (400), `PERMISSION_DENIED`/`OPERATION_NOT_ASSIGNED`
(403), `MACHINE_NOT_FOUND`/task-invisible (404), cross-tenant machine (404),
assignee without performing-department membership (400/403).

### POST `/machinery/inspection/tasks/{id}/claim`

```json
{ "expectedVersion": 1 }
```

Exactly one winner under concurrent claims (the version-check + member-row
uniqueness make the loser fail with 409). Department membership is revalidated
live — suspended members, exited employees, and operations-revoked inspectors
all fail here even if the task is visible in their inbox.

### POST `/machinery/inspection/tasks/{id}/start`

```json
{ "expectedVersion": 2 }
```

Lead-only. Pins the complete Phase A resolution (template + immutable versions

- machine/company/site/project context) into the report exactly once.
  Configuration gaps (no published applicable template) block the start with a
  clear `409` — the task is never silently started unresolvable. Idempotently
  resumable: a retried start returns the same report (`alreadyStarted: true`).

```json
→ 200 { "task": { … "status": "IN_PROGRESS", "reportId": "…" }, "report": { "id", "version": 1, … }, "alreadyStarted": false }
```

### POST `/machinery/inspection/tasks/{id}/reassign` — PI/PD scope correction

```json
{
  "expectedVersion": 3,
  "reason": "original lead transferred to another site (10+ chars)",
  "assignmentMode": "DEPARTMENT",
  "assignedDepartmentId": "uuid"
}
```

Append-only history; member rows are deactivated, never deleted — historical
attribution (who answered what) is never rewritten. Completed/cancelled tasks
reject reassignment. Both directions are notified.

**The replacement-inspector journey** (exercised end-to-end in integration
tests): the original inspector records answers → the task is reassigned → the
new inspector reviews the draft and either keeps an answer unchanged (no
action needed) or consciously adopts-and-corrects it by re-saving the item
with `adoptItemKeys` naming it. Adoption records `adoptedFromEmployeeId` —
original authorship is preserved forever, the new responsibility is explicit,
and both inspectors remain in the contributor registry so neither can review
the resulting submission. There is no path that silently rewrites another
author's answer.

### POST `/machinery/inspection/tasks/{id}/cancel`

```json
{ "expectedVersion": 1, "reason": "machine off-hired, inspection moot" }
```

### Reads

| endpoint                                                                                               | notes                                                                  |
| ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| GET `/tasks?status=&machineId=&siteId=&purpose=&assignedDepartmentId=&overdueOnly=true&cursor=&limit=` | PI/PD oversight list, scope-filtered, keyset-paginated (`limit` 1–100) |
| GET `/tasks/{id}`                                                                                      | detail incl. members and report reference                              |
| GET `/tasks/{id}/history`                                                                              | append-only event stream                                               |
| GET `/my-tasks?status=&cursor=&limit=`                                                                 | caller's active memberships                                            |
| GET `/department-inbox?cursor=&limit=`                                                                 | claimable pool at the caller's departments                             |

---

## 5. Reports

### PUT `/machinery/inspection/reports/{id}/draft`

Minimum valid body:

```json
{ "expectedVersion": 1 }
```

Fully populated:

```json
{
  "expectedVersion": 1,
  "answers": [
    {
      "itemKey": "engine_oil_level",
      "answer": "PASS",
      "remarks": "at max mark",
      "photoDocumentIds": ["uuid"],
      "capturedAt": "2026-05-14T06:10:00.000Z"
    },
    {
      "itemKey": "hydraulic_pressure",
      "answer": "PASS",
      "measurementValue": "182.5",
      "measurementUnit": "bar"
    },
    {
      "itemKey": "fire_extinguisher",
      "answer": "NOT_APPLICABLE",
      "naExplanation": "cab-mounted unit being replaced under separate order"
    }
  ],
  "meterReadingHours": "3421.5",
  "meterReadingKm": null,
  "meterEvidenceDocumentId": "uuid",
  "fuelObservation": { "method": "PERCENTAGE", "percentage": "75" },
  "generalCondition": {
    "appearance": "good",
    "leaks": "minor seepage at hydraulic coupling",
    "structural": "no cracks observed",
    "notes": null
  },
  "damageObservations": [
    {
      "observationKey": "obs-handrail-01",
      "severity": "MEDIUM",
      "description": "handrail bent",
      "immediateAction": "rope-off access",
      "photoDocumentIds": []
    }
  ],
  "documentFindings": [
    { "documentTypeKey": "rc_book", "finding": "VALID", "remarks": "expires 2027-01" }
  ],
  "adoptItemKeys": ["engine_oil_level"]
}
```

Damage observation object:

| field              | req | type                                     | notes                                                                                                                                                                                        |
| ------------------ | --- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `observationKey`   | opt | string 1–60, `[A-Za-z0-9][A-Za-z0-9_-]*` | stable client-supplied identity — survives editing, reordering, retries, return, resubmission; server assigns one at first save when absent. Duplicate keys in one batch are rejected (400). |
| `severity`         | yes | `LOW` `MEDIUM` `HIGH` `CRITICAL`         | CRITICAL is protected atomically at save time — defect + provisional hold + audit + outbox in the same transaction                                                                           |
| `description`      | yes | string 5–2000                            |                                                                                                                                                                                              |
| `itemKey`          | opt | string ≤120 \| null                      | links the observation to a checklist item                                                                                                                                                    |
| `immediateAction`  | opt | string ≤1000 \| null                     |                                                                                                                                                                                              |
| `photoDocumentIds` | opt | uuid[] ≤10                               | batched authorization: uploader or DOCUMENT_READ at scope, same company, AVAILABLE, machine-scope compatible                                                                                 |

`adoptItemKeys` — the conscious adoption/correction flow after reassignment:
the replacement inspector explicitly lists the item keys they take
responsibility for. Without it, editing another inspector's answer is a
`409 DRAFT_CONFLICT` (original authorship is never silently overwritten).
With it, the answer's `adoptedFromEmployeeId` preserves the original author
forever, and both identities remain in the never-shrinking contributor
registry — the self-review prohibition follows every contributor, including
original authors whose answers were later adopted.

Answer object:

| field                      | req  | type                                                 | notes                                                                                                                           |
| -------------------------- | ---- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `itemKey`                  | yes  | string ≤120                                          | must exist in the pinned resolution                                                                                             |
| `answer`                   | yes  | `PASS` `FAIL` `ATTENTION` `NOT_APPLICABLE` `PENDING` | `PENDING` never passes                                                                                                          |
| `measurementValue`         | cond | decimal string                                       | numeric measurements; always unevaluated observations in B1 — a measured PASS can never produce a fabricated clean PASS overall |
| `measurementUnit`          | cond | string ≤20                                           | required with measurementValue                                                                                                  |
| `naExplanation`            | cond | string ≤1000                                         | required for `NOT_APPLICABLE`, and only where the item permits N/A                                                              |
| `text`/`choice`/`remarks`  | opt  | strings                                              | per response type                                                                                                               |
| `photoDocumentIds`         | opt  | uuid[] ≤10                                           | validated through the document service (scope, availability, quarantine)                                                        |
| `capturedAt`               | opt  | iso datetime                                         | client capture time — server records its own timestamp separately                                                               |
| ~~`answeredByEmployeeId`~~ | —    | **forbidden**                                        | server-owned — authorship is derived per answer                                                                                 |

Fuel observation honesty rules (validated in `validation.ts`, unit-tested):

| method              | required             | forbidden                                                                 |
| ------------------- | -------------------- | ------------------------------------------------------------------------- |
| `LITRES`            | `litres`             | `percentage`, `gaugeText`                                                 |
| `PERCENTAGE`        | `percentage` (0–100) | `litres`, `gaugeText` — never converted without justified capacity/method |
| `GAUGE_OBSERVATION` | `gaugeText` ≤200     | numeric values                                                            |
| `UNKNOWN`           | —                    | all values — **unknown is never zero**                                    |
| `NOT_APPLICABLE`    | —                    | all values                                                                |

`tankCapacityLitres` may only be recorded with `capacityVerified: true` and a
`methodNote` of ≥10 chars justifying the source.

**Critical protection.** A `FAIL` on a CRITICAL item atomically persists the
defect + provisional hold + audit + outbox events inside the same transaction
as the draft save. Retries and resubmissions deduplicate on the stable
`findingKey` (`report:{id}:item:{key}`) — exactly one hold per finding.

```json
→ 200 { "report": { "id", "version": 2, … }, "protectionsApplied": ["safety_travel_alarm"] }
```

Errors: `409 DRAFT_CONFLICT` (another inspector edited the same item — never
silently overwritten), `409` stale `expectedVersion`.

### POST `/machinery/inspection/reports/{id}/submit`

```json
{
  "expectedVersion": 2,
  "declarationText": "I certify this inspection was performed truthfully",
  "observedAt": "2026-05-14T06:30:00.000Z"
}
```

Lead-only. Required unanswered items block submission (`409` naming the item
keys). All evidence references are **revalidated at submission time** — a
document authorized at draft-save but since quarantined, deleted, or access-
revoked blocks submission. The immutable revision records an honest
`inspectorCompetencySnapshot`: per competency-pinned item, whether verified
evidence (VERIFIED, unexpired `EmployeeDocument` of the mapped type) existed
at submission — VERIFIED, MISSING, or EXPIRED, never fabricated. Creates
immutable revision 1 with content hash. Duplicate submission never creates
parallel revisions.

### POST `/machinery/inspection/reports/{id}/review`

```json
{
  "revision": 1,
  "decision": "ACCEPTED",
  "notes": "independent review — all findings verified (10+ chars)"
}
```

| field      | notes                                                                              |
| ---------- | ---------------------------------------------------------------------------------- |
| `revision` | must be the current submitted revision — anything else is `409` stale              |
| `decision` | `ACCEPTED` (needs APPROVE op), `RETURNED`/`REINSPECTION_REQUIRED` (need REVIEW op) |
| `notes`    | ≥10 chars, mandatory                                                               |

Self-review: the submitter and every contributor of that revision are barred
(403) — even with full review authority; the prohibition also follows original
authors whose answers were later adopted by a replacement inspector. The
decision transaction atomically claims the exact submitted revision and binds
the content hash: any tamper invalidates the binding, any decision after
resubmission is permanently stale.

Concurrency and replay: exactly one final outcome exists per submission
revision. Simultaneous contradictory decisions produce one winner; the loser
receives `409 REPORT_ALREADY_REVIEWED` — never two rows, contradictory events,
or HTTP 500. Repeating the same decision as the same reviewer on the same
revision returns the persisted outcome (`replayed: true` in the service
result) without duplicating anything — safe to retry after timeouts.

`ACCEPTED` is competency-gated: if any competency-pinned item lacks verified,
unexpired qualification evidence for its answer's author, acceptance is
blocked with `409 COMPETENCY_EVIDENCE_MISSING` naming the items. The report
can still be `RETURNED` for correction. Critical-damage reporting is never
competency-blocked — danger is always reportable.

A task completed through `REINSPECTION_REQUIRED` is **not** an accepted
initial inspection: the readiness preview and any downstream evaluation treat
it as exactly what it is — a returned report requiring re-inspection.

### GET `/machinery/inspection/reports/{id}` — detail incl. pinned resolution, revisions, decision history

---

## 6. Damage reports

### POST `/machinery/inspection/machines/{machineId}/damage-reports`

```json
{
  "severity": "CRITICAL",
  "description": "boom crack at base weld",
  "itemKey": null,
  "immediateAction": "machine parked, keys withdrawn",
  "photoDocumentIds": ["uuid"],
  "observedAt": "2026-05-14T05:00:00.000Z",
  "idempotencyKey": "dmg-2026-0001"
}
```

`severity`: `LOW` `MEDIUM` `HIGH` `CRITICAL`. CRITICAL atomically applies the
provisional protective hold — without requiring the reporter to hold
`MACHINERY_SAFETY_HOLD_APPLY`. Non-critical severities create no automatic
hold. Idempotent replay returns the same defect (`idempotent: true`), never a
parallel one.

```json
→ 200 { "damageReport": { "id", "status": "OPEN", … }, "holdCreated": true, "idempotent": false }
```

### GET `…/damage-reports?status=OPEN|CLOSED&cursor=&limit=`

---

## 7. Holds

### POST `/machinery/inspection/machines/{machineId}/holds` — manual hold

```json
{
  "reason": "unverified structural repair — hold pending evidence (10+ chars)",
  "idempotencyKey": "hold-2026-0001"
}
```

Separately permission-gated (`MACHINERY_SAFETY_HOLD_APPLY`). Multiple
independent holds coexist on one machine. **No B1 endpoint releases any
hold** — release is a B3 gated authority with follow-up inspection, document,
external-examination, and countersign prerequisites.

### GET `…/holds` — all holds with source attribution (`MANUAL` / `AUTOMATIC_CRITICAL_FINDING`, `provisional` flag, finding key)

---

## 8. Placements

### POST `/machinery/inspection/machines/{machineId}/placements`

```json
{
  "kind": "WORKSHOP",
  "reason": "boom weld repair",
  "locationDescription": "Site A workshop bay 1",
  "workshopReference": "internal",
  "damageReportId": "uuid",
  "safetyHoldId": "uuid",
  "responsibleEmployeeId": "uuid",
  "photoDocumentIds": ["uuid"],
  "expectedReturnAt": "2026-05-21T00:00:00.000Z",
  "idempotencyKey": "place-2026-0001"
}
```

`kind`: `GARAGE` `WORKSHOP` `OFFSITE`. Location truth is required
(`locationDescription` or `workshopReference`). Only one open placement per
machine (`409` otherwise).

### POST `/machinery/inspection/placements/{id}/close`

```json
{
  "expectedVersion": 1,
  "actualReturnAt": "2026-05-20T09:00:00.000Z",
  "closeNotes": "repair completed — returned to yard"
}
```

**Closing never clears holds and never implies readiness** — it is an
administrative record of physical movement only. Integration-tested.

### GET `…/placements` — placement history

---

## 9. Readiness preview — explicitly incomplete

### GET `/machinery/inspection/machines/{machineId}/readiness-preview`

```json
→ 200
{
  "machineId": "…",
  "state": "BLOCKED",
  "blockers": [
    { "code": "SAFETY_HOLD_ACTIVE", "detail": "provisional protective hold: automatic protective hold — critical finding…" },
    { "code": "IN_GARAGE_OR_WORKSHOP", "detail": "WORKSHOP placement open since …" },
    { "code": "INITIAL_INSPECTION_MISSING", "detail": "initial-receipt inspection is OPEN — not yet accepted" }
  ],
  "unassessed": [
    { "code": "DOCUMENTS_UNASSESSED", "detail": "…" },
    { "code": "EXTERNAL_EXAMINATIONS_UNASSESSED", "detail": "…" },
    { "code": "INSPECTION_CURRENCY_UNASSESSED", "detail": "…" },
    { "code": "CLEARANCE_PREREQUISITES_UNASSESSED", "detail": "…" }
  ],
  "openCriticalDefects": 1,
  "evaluatedAt": "…",
  "caveat": "B1 readiness preview — informational, incomplete, and never an operational clearance. Zero holds does not mean ready."
}
```

`state` is `BLOCKED` or `NO_KNOWN_BLOCKERS` — **never `READY`**. Even
`NO_KNOWN_BLOCKERS` always ships with the unassessed-domains list. Blocker
codes: `REGISTER_RETIRED`, `REGISTER_DEACTIVATED`, `REGISTER_CANCELLED`,
`SAFETY_HOLD_ACTIVE`, `IN_GARAGE_OR_WORKSHOP`, `INITIAL_INSPECTION_MISSING`.

---

## 10. History endpoints

| endpoint                                                                    | content                                                   |
| --------------------------------------------------------------------------- | --------------------------------------------------------- |
| GET `…/machines/{machineId}/health-reports?purpose=&status=&cursor=&limit=` | report history with revision counts                       |
| GET `…/machines/{machineId}/health-history`                                 | consolidated timeline: reports, damage, holds, placements |

---

## 11. Initial receipt — automatic trigger

Machine registration acceptance durably creates exactly one
`INITIAL_RECEIPT` task inside the acceptance transaction (unique partial
index — retries never duplicate). The reconciliation worker
(`machine-inspection-worker`) re-scans as a self-healing backstop. When no
department is configured (or the configured one is invalid), the task is
created in the configuration-gap state — visible, actionable, **never
silently omitted and never auto-passed**. `INITIAL_RECEIPT` is rejected on
the manual creation endpoint.

Ownership-appropriate receipt evidence flows through the draft body's
`initialReceipt` object: arrival/handover time and people, identity-plate and
arrival photographs, existing damage and missing accessories, starting meter
readings, document discrepancies, provider/agreement references (subject to
existing financial-field permissions), acknowledgement evidence, and the
honest fuel observation contract of §5. For lifting equipment the external
examination requirement reads as pending/unverified — no uploaded attachment
counts as verified clearance until B3.

---

## 12. Notifications

Transactional outbox events (inbox + realtime + email through the existing
pipeline — email failure never rolls back the business action):

| event                                 | recipients                               |
| ------------------------------------- | ---------------------------------------- |
| `MACHINE_INSPECTION_TASK_ASSIGNED`    | new lead/department members within scope |
| `MACHINE_INSPECTION_TASK_REASSIGNED`  | outgoing + incoming assignees            |
| `MACHINE_INSPECTION_REPORT_SUBMITTED` | reviewer/PI/PD oversight                 |
| `MACHINE_INSPECTION_REPORT_RETURNED`  | submitting lead                          |
| `MACHINE_INSPECTION_REPORT_ACCEPTED`  | submitting lead                          |
| `MACHINE_DAMAGE_CRITICAL`             | PI/PD oversight at machine scope         |
| `MACHINE_SAFETY_HOLD_APPLIED`         | PI/PD oversight at machine scope         |
| `MACHINE_PLACEMENT_RECORDED`          | PI/PD oversight at machine scope         |

Delivery-time access revalidators are registered: recipients who lose scope or
status between emission and delivery do not receive the notification.
