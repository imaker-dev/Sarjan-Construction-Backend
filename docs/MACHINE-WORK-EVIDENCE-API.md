# Machine Work Evidence, Operator Management & Review Closure — M6 API Guide

**Milestone M6 — evidence-backed work truth.** Machinery operators are a
managed registry with site-scoped eligibility. Allocations accepted while a
company's work-evidence rollout is enabled carry a **pinned evidence
policy**: before-work evidence gates `/start`, completion evidence is an
immutable revision chain, and the requesting employee (or an authorized
replacement) must accept the work before the job truly closes and the
machine becomes bookable again. Machinery-initiated booking adjustments
record truthful overruns without ever silently moving other bookings.

Custody lifecycle APIs are in
[`MACHINE-ALLOCATION-LIFECYCLE-API.md`](./MACHINE-ALLOCATION-LIFECYCLE-API.md);
reminder/monitoring configuration in
[`MACHINE-BOOKING-MONITORING-API.md`](./MACHINE-BOOKING-MONITORING-API.md).

---

## 1. The closure contract — custody ≠ acceptance ≠ readiness

M6 separates three truths that M4 treated as one:

| Truth | Field(s) | Meaning |
|---|---|---|
| **Physical custody** | `returnConfirmedAt`, `status` | Machinery physically received the machine back. |
| **Requester acceptance** | `completionReviewStatus`, `workAcceptedAt`, `workAcceptedByPrincipalId` | The requesting side accepted the completion report's exact revision. |
| **Machine readiness** | availability derivation | bookable only when no hold, maintenance block, conflicting reservation, or pending review remains. |

For allocations accepted **while work evidence is disabled** (the default —
rollout is opt-in per company), nothing changes: `workReportRequired` is
`false`, `completionReviewStatus` stays `NONE`, return confirmation closes
the job exactly as in M4.

For allocations accepted **while enabled**:

1. Booking acceptance resolves the company policy against the machine's
   meter configuration and **pins** it on the allocation
   (`evidencePolicyPinnedJson`). The pin is immutable for the allocation's
   life — later policy edits never retroactively change it.
2. `/start` requires a **submitted pre-work report** (409
   `PRE_WORK_REPORT_REQUIRED`), probed under the machine lock.
3. The completion report may be submitted **before or after** physical
   return — evidence and return confirmation are independent truths.
4. Submitting completion evidence flips `completionReviewStatus` to
   `PENDING_REVIEW` and opens the review lifecycle.
5. Return confirmation still records the true physical hand-back time
   (`returnConfirmedAt`) and still ends custody — the machine is **never
   falsely shown as still held by the operator**. But the job is not
   closed: `awaitingRequesterReview` is projected on every allocation read.
6. While `returnConfirmedAt` is set and `workAcceptedAt` is null, the
   machine is **not bookable**: the acceptance probe inside the machine
   row lock rejects **every** new reservation for the machine —
   time-independent, overlapping or not — with 409
   `MACHINE_AWAITING_REVIEW_CLOSURE`, and the availability projection
   shows `AWAITING_REQUESTER_REVIEW`.
7. Only when the completion review is `ACCEPTED` **and** physical return
   is confirmed is the closure complete (`closureComplete: true` on the
   review status read). The machine then becomes bookable subject to the
   ordinary readiness rules.

### Exact availability rule

`GET /machines/:id/availability` derives `availabilityNow` per machine:

- `AWAITING_REQUESTER_REVIEW` — some allocation for this machine has
  `returnConfirmedAt` set, `workReportRequired = true`, and
  `workAcceptedAt` null. The custody labels `IN_USE`/`HANDED_OVER` are
  **absent** for that machine state — the machine is physically back.
- Otherwise the M1–M5 ladder applies unchanged (in-custody, reserved,
  hold, maintenance, free).
- A requested `from`/`to` slot overlapping any review-pending window is
  `available: false` with conflict code `REQUESTER_REVIEW_PENDING`.
  Review-pending blocking is **time-independent**: until the work is
  accepted, no future slot is honestly bookable.

The DB-level enforcement lives inside the existing acceptance transaction:
under the machine row lock, `runAcceptance` probes for physically
returned-but-unaccepted allocations on the same machine and rejects with
409. Because the probe shares the lock with every custody transition,
acceptance can never race past a pending review.

---

## 2. Enablement and settings

Rollout is disabled by default. `PUT
/machinery/booking-settings` (partial update with `expectedVersion` —
see the monitoring guide) accepts:

| Field | Type | Meaning |
|---|---|---|
| `workEvidenceRequired` | boolean | master switch — new acceptances pin the evidence policy while true |
| `workEvidencePolicyJson` | object \| null | company policy overrides (merged over the built-in defaults) |
| `workEvidenceEnabledAt` | timestamp (read-only) | last enablement time; null while disabled |
| `reviewOverdueReminderHours` | integer 1–720 | cadence for `REVIEW_PENDING` reminders |

The built-in default policy (version 1):

- **Pre-work**: ≥1 site photo, ≥2 machine-condition photos, hour-meter
  reading + photo when the machine has an hour meter, odometer reading +
  photo when it has an odometer, fuel observation with explicit method.
- **Completion**: ≥2 finished-site photos, meter readings + photos as
  configured, work description, completion state, quantity/unit when
  partial/complete. `NO_WORK` relaxes meter/photo requirements but demands
  remarks ≥ 10 characters.

Malformed or missing pinned policy **fails closed** at submission (422
`EVIDENCE_POLICY_INCOMPLETE` with a per-field problem list).

---

## 3. Operator registry

Operators remain ordinary `Employee` records — government IDs, licences,
certificates, verification and expiry stay in the protected document and
competency systems. `MachineOperatorProfile` adds only the operator-specific
extension: experience start date, notes, and optional photo document.
Registering an operator creates **no login**, grants **no operations**, and
qualifies them for **nothing** — machine-specific competency verification is
the existing M3 gate.

| Endpoint | Operation | Notes |
|---|---|---|
| `POST /machinery-operators` | `MACHINERY_OPERATOR_REGISTER` | register profile for an existing employee |
| `GET /machinery-operators` | `MACHINERY_OPERATOR_VIEW` | safe list rows — no sensitive payloads |
| `GET /machinery-operators/:employeeId` | `MACHINERY_OPERATOR_VIEW` | detail — company-wide eligibility state and per-site suspension rows are read here; sensitive fields tiered by authority |
| `PATCH /machinery-operators/:employeeId` | `MACHINERY_OPERATOR_UPDATE` | experience start, notes, photo document |
| `POST /machinery-operators/:employeeId/eligibility` | `MACHINERY_OPERATOR_UPDATE` | set company-wide operator eligibility — body `{ eligibility: ACTIVE\|INACTIVE, reason ≥ 10 chars, expectedVersion }`; the operator profile only, never the employee record |
| `POST /machinery-operators/:employeeId/site-suspension` | `MACHINERY_OPERATOR_SITE_SUSPEND` | PI/PD/machinery — one site only |
| `POST /machinery-operators/:employeeId/site-reinstatement` | `MACHINERY_OPERATOR_SITE_REINSTATE` | lift a site suspension |
| `GET /machinery-operators/:employeeId/history` | `MACHINERY_OPERATOR_HISTORY_VIEW` | assignment + suspension history |

Site suspension is **site-scoped by construction**: the row carries
`siteId`, and the eligibility recheck in assignment/handover/start/
extension/reschedule/changeover (`assertOperatorEligible`) consults only
suspensions for the allocation's own site. Suspending an operator at site A
never affects their eligibility at site B and never disables the employee.

---

## 4. Work evidence reports

Both report kinds share one surface; `<report>` is `pre-work-report` or
`completion-report`.

| Endpoint | Operation | Notes |
|---|---|---|
| `PUT /machinery-allocations/:id/<report>` | `MACHINERY_WORK_REPORT_DRAFT` at machinery dept | create/replace the mutable draft |
| `POST /machinery-allocations/:id/<report>/submit` | `MACHINERY_WORK_REPORT_SUBMIT` at machinery dept | immutable revision append; 201 (200 on idempotent replay) |
| `GET /machinery-allocations/:id/<report>` | `MACHINERY_WORK_REPORT_VIEW` machinery-side **or** requester/responsible/delegate of record | read with full revision history |

### Submission payload (strict — `additionalProperties: false`)

```json
{
  "workLocationText": "Yard A — bay 3",
  "observedAt": "2027-03-01T09:30:00.000Z",
  "sitePhotos": [{ "documentId": "<uuid>", "caption": "north bay" }],
  "conditionPhotos": [{ "documentId": "<uuid>" }, { "documentId": "<uuid>" }],
  "hourMeterReading": "1005.5",
  "hourMeterUnit": "HOURS",
  "hourMeterPhotoDocumentId": "<uuid>",
  "odometerReading": null,
  "fuelObservation": { "level": 75, "unit": "PERCENT", "method": "VISUAL_PERCENT" },
  "engineOilObservation": { "level": "NORMAL", "condition": "CLEAN" },
  "hydraulicOilObservation": { "level": "NORMAL" },
  "coolantObservation": { "level": "NORMAL" },
  "damageObservations": [],
  "workDescription": "completion only — what was done",
  "completedQuantity": "12",
  "completedQuantityUnit": "panels",
  "completionState": "COMPLETE",
  "issues": [],
  "remarks": "free text",
  "supportingDocumentIds": [],
  "idempotencyKey": "submit-<uuid>"
}
```

Rules enforced server-side:

- Company, site, machine, operator assignment, and actor are derived from
  the allocation and the caller — never client-supplied.
- A meter reading requires its unit; a unit without a reading is rejected.
- Every photo/document id is validated: owned by the company, status
  `AVAILABLE`, image content type, scope covering the allocation site,
  count/size limits per policy.
- `observedAt` is the **reported observation time** — distinct from
  `serverRecordedAt` on the revision, and never in the future.
- `NO_WORK` requires remarks ≥ 10 chars; meters/finished photos relax.
- Fuel level requires an explicit measurement method — unknown is never
  silently recorded as zero.

### Immutability and revision binding

Each submit appends an immutable `MachineAllocationWorkReportRevision`
with a SHA-256 `contentHash` over the canonical payload. Reports are never
edited in place — a returned report is corrected by editing the draft and
submitting again, producing revision N+1. Every review decision binds
`reportId + revision + contentHash`; a decision against a stale revision
returns 409 `REVIEW_STALE_REVISION` and never closes the current report.

---

## 5. Meter validation and reset exceptions

Completion meter readings validate against the **correct prior baseline** —
the pre-work reading for the same allocation when present, else the
machine's last accepted baseline. A decrease is rejected with 409
`METER_DECREASE_REQUIRES_EXCEPTION` unless a separately reviewed exception
exists:

| Endpoint | Operation | Notes |
|---|---|---|
| `POST /machines/:id/meter-reset-exceptions` | `MACHINERY_WORK_REPORT_SUBMIT` | propose; body: `meterType`, `reason` (≥10 chars), `newBaselineReading`, optional `evidenceDocumentIds` → 201 `{ exceptionId, status: "PENDING" }` |
| `POST /machinery/meter-reset-exceptions/:id/decide` | machinery-side decision | `decision: APPROVED\|REJECTED` + `notes` ≥5 chars; the proposer cannot self-decide |

An approved exception re-baselines the meter; the next completion reading
validates against the new baseline.

---

## 6. Requester review

### Authority model

- The **requester of record** and the **responsible of record** — live
  employees with `MACHINERY_COMPLETION_REVIEW` effective at the requesting
  department — may decide. Authority is re-evaluated live on every call; a
  stored principal id is never sufficient.
- Review authority is provisioned at eligible requesting departments by the
  reconcile (`reconcileRequesterDepartmentOps`) — additive, override
  preserving, and never grants Machinery administration.
- **Delegates**: the requester/responsible may appoint a department member
  holding the review operation (`POST …/review-delegates`). Delegation is
  audited, immediately effective, and revocation immediately removes
  authority **and** report read access. Self-delegation is denied
  (`SELF_DELEGATION_DENIED`); machinery-side users cannot appoint — a
  machinery user can never grant themselves requester approval.
- **Replacement path** (`POST …/review-replacement`): when the original
  requester leaves, an active in-scope responsible employee or a
  specifically appointed PI/PD reviewer can be substituted — audited,
  live-checked. Appointment authority is `MACHINERY_COMPLETION_REVIEW_DELEGATE`
  **at the requesting department** — machinery users can never appoint the
  reviewer of their own work.
- Nobody may review a report they submitted or any revision they
  contributed to (`REVIEW_SELF_PROHIBITED`).

### Endpoints

| Endpoint | Notes |
|---|---|
| `GET /machinery-completion-reviews` | the caller's review inbox — follows the **current** authorized reviewer |
| `GET /machinery-allocations/:id/completion-review` | review status for one allocation — includes `closureComplete` |
| `POST /machinery-allocations/:id/completion-review` | decide — body below; 201 |
| `POST /machinery-allocations/:id/completion-review/dispute-resolve` | independent resolver (`MACHINERY_COMPLETION_DISPUTE_RESOLVE`) — never the requester, submitter, or disputing reviewer |
| `POST /machinery-allocations/:id/review-delegates` | appoint — 201 |
| `DELETE /machinery-allocations/:id/review-delegates/:delegateId` | revoke |
| `POST /machinery-allocations/:id/review-replacement` | audited replacement — body `{ delegateEmployeeId, note }` (note ≥ 10 chars) → 201 `{ delegateId, status, kind: "PI_PD_REPLACEMENT" }`; 409 `REPLACEMENT_NOT_NEEDED` while the requester or responsible is still available (active employee + current requesting-department member) |

### Decision payload

```json
{
  "reportId": "<uuid>",
  "revision": 2,
  "contentHash": "<64 hex chars>",
  "decision": "ACCEPT_AND_CLOSE",
  "remarks": "required for RETURN_FOR_CORRECTION and DISPUTE_OPENED",
  "idempotencyKey": "review-<uuid>"
}
```

- `ACCEPT_AND_CLOSE` — sets `completionReviewStatus = ACCEPTED`,
  `workAcceptedAt/By` on the allocation. If physical return is already
  confirmed, the closure is complete.
- `RETURN_FOR_CORRECTION` — remarks mandatory; the report can be corrected
  and resubmitted (new revision); stale decisions then conflict.
- `DISPUTE_OPENED` — remarks mandatory; resolution requires the independent
  dispute operation, never a generic machinery correction path.

A closed review rejects further decisions (409 `REVIEW_ALREADY_CLOSED`).
The decision endpoint returns 201, or 200 on an idempotent replay of the
same key and payload.

### Dispute-resolution payload

```json
{
  "decision": "DISPUTE_ACCEPT | DISPUTE_REQUIRE_CORRECTION",
  "remarks": "required, ≥ 10 chars",
  "idempotencyKey": "dispute-<uuid>"
}
```

`DISPUTE_ACCEPT` closes the review as accepted; `DISPUTE_REQUIRE_CORRECTION`
returns the report for correction. Either way the resolution is recorded
against the disputed revision with the resolver's identity.

### Reminders

`REVIEW_PENDING` reminders plan per open review against
`reviewOverdueReminderHours` (default 24h), keyed
`rp:<reportId>:<revision>:<seq>` — a resubmission invalidates pending
episodes, and dispatch revalidates the live revision so obsolete reminders
never fire. Recipients follow the current authorized reviewer including
active delegates.

---

## 7. Machinery-initiated adjustments

For a booking approved 2–4 pm whose work actually ends at 5 pm: the
approved slot, actual finish/return times, and the late flag all stay
truthful. Prospective changes still use the M4 extension flow where
possible. When Machinery must move the booking itself:

| Endpoint | Operation | Notes |
|---|---|---|
| `POST /machinery-allocations/:id/adjustments` | `MACHINERY_BOOKING_ADJUSTMENT_PROPOSE` | body: `proposedStartAt`, `proposedEndAt`, `reason`, `idempotencyKey` → 201 `{ adjustmentId, status, consentRequired }` |
| `POST …/adjustments/:adjustmentId/consent` | requester of record | consent when terms change |
| `POST …/adjustments/:adjustmentId/decide` | `MACHINERY_BOOKING_ADJUSTMENT_DECIDE` | `decision`, `notes`, `idempotencyKey` — proposer cannot self-decide |
| `GET /machinery-allocations/:id/adjustments` | immutable history with affected bookings |

The decision transaction, under the machine row lock:

1. Re-checks the allocation hasn't moved since proposal (409 stale).
2. Re-checks machine + operator conflicts and readiness for the proposed
   slot.
3. **If a later confirmed booking overlaps the proposed slot, the
   adjustment is rejected (409 `ADJUSTMENT_CONFLICT`) — the other booking
   is never moved or cancelled silently.** It must change through its own
   authorized path.
4. Requires requester consent where terms changed (409 `CONSENT_REQUIRED`).
5. On approval, M5 reminder episodes reconcile to the new slot without
   replaying obsolete reminders.

---

## 8. Damage reporting

Damage observations inside a completion report enter the existing
defect/hold flow atomically in the submission transaction: a
`MachineDamageReport` row is created per observation, and severity
`CRITICAL`/`SAFETY` creates the protective machine hold in the same commit —
evidence and the safety state can never diverge.

---

## 9. Privacy and projections

- List rows and notifications carry safe projections only: operator names,
  allocation codes, review states.
- Sensitive identifiers, addresses, raw document storage paths, and
  free-text report content never appear in broad reads, notification
  payloads, or realtime events.
- Report reads are authorized: machinery-side viewers, or the
  requester/responsible/delegate of record — cross-tenant and unrelated
  employees get 404/403.
- Photo documents must be image documents whose scope covers the
  allocation site; ownership and access are validated before linking.

---

## 10. Error vocabulary (M6 additions)

| Code | Status | Meaning |
|---|---|---|
| `PRE_WORK_REPORT_REQUIRED` | 409 | `/start` without a submitted pre-work report |
| `EVIDENCE_POLICY_INCOMPLETE` | 422 | mandatory evidence missing — per-field problem list in `details` |
| `WORK_REPORT_NOT_REQUIRED` | 409 | report/review attempted on a legacy (unpinned) allocation |
| `METER_DECREASE_REQUIRES_EXCEPTION` | 409 | decreasing meter reading without an approved exception |
| `REVIEW_SELF_PROHIBITED` | 403 | submitter/contributor cannot review |
| `REVIEW_STALE_REVISION` | 409 | decision binds a superseded revision/hash |
| `REVIEW_ALREADY_CLOSED` | 409 | further submissions/decisions after acceptance |
| `REVIEWER_NOT_AUTHORIZED` | 403 | no live review authority for this allocation |
| `SELF_DELEGATION_DENIED` | 403 | delegate grant cannot target its own creator |
| `DELEGATE_NOT_AUTHORIZED` | 403 | appointer is not requester/responsible of record |
| `ADJUSTMENT_CONFLICT` | 409 | proposed slot overlaps another confirmed booking |
| `CONSENT_REQUIRED` | 409 | approval before requester consent |
| `MACHINE_AWAITING_REVIEW_CLOSURE` | 409 | booking acceptance while the machine has a physically-returned but unaccepted allocation |
| `REPLACEMENT_NOT_NEEDED` | 409 | replacement appointment while the requester or responsible is still available |
