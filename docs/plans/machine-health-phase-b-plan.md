# Machine Health Phase B — Inspection Execution, Scheduling, Damage/Holds, and Return-to-Service

**Status: B1 IMPLEMENTED (corrected scope). B2/B3 remain unimplemented plan.**

> ## Implementation record — B1 as shipped (this section supersedes plan text where they differ)
>
> B1 was implemented under a corrected milestone boundary. The corrections applied — all of which
> take precedence over the original plan text below — were:
>
> 1. **Milestone boundary.** B1 ships: manual/one-off tasks; department/employee/lead+contributor
>    assignments; claim/start/reassign/departure handling; initial-receipt tasks on registration
>    acceptance; report drafting/evidence/submission/review/return/resubmission; damage reports and
>    protective holds; garage/workshop placement and history; durable notifications; scoped reads
>    and the explicitly incomplete readiness preview. B1 excludes: recurring scheduling and advance
>    reminders (B2); external-examination verification and return-to-service authorization (B3);
>    maintenance procurement, fuel accounting, booking/start APIs. **No hold-release or
>    return-to-service endpoint exists** — release requires the B3 prerequisites. Garage closure is
>    administrative and never clears holds nor marks readiness.
> 2. **Safety collaboration corrected.** Genuine Safety membership validated for the assigned
>    department; inspection operations validated separately at the machine's authorized machinery
>    department through cross-department grants; fake Machinery membership never required. Task
>    states unified as OPEN/ASSIGNED/IN_PROGRESS/AWAITING_REVIEW/RETURNED/COMPLETED/CANCELLED/
>    ESCALATED_UNASSIGNED (the plan's OPEN vs ASSIGNED_DEPT mix is resolved to OPEN). One task per
>    machine for department assignments, exactly-one-winner claims, lead+contributor model with
>    per-person contribution records, self-review prohibition covering every contributor and the
>    submitter — verified even when the inspector holds full review authority.
> 3. **Critical protection at the first durable server record.** The plan's "drafts are not durable"
>    claim was wrong: server-saved drafts ARE durable. A critical FAIL in a draft save, or a CRITICAL
>    damage report, atomically persists finding + defect + provisional hold + audit + outbox in one
>    transaction — without requiring the reporter to hold HOLD_APPLY. Dedup by stable findingKey;
>    corrections never silently release. Offline findings change nothing before synchronization.
> 4. **Independent facets.** Placement (garage/workshop/offsite) is its own versioned entity with
>    close action; multiple simultaneous holds coexist; readiness preview has no READY state — best
>    case NO_KNOWN_BLOCKERS with unassessed domains always listed. The placement operation uses the
>    new dedicated key MACHINERY_PLACEMENT_RECORD added via bundle V4 (287 keys) — no future
>    external-examination keys were added.
> 5. **Fuel honesty.** UNKNOWN is never zero; no percentage→litres conversion without verified
>    capacity + method note; observations are condition records, never stock/financial transactions.
> 6. **Departure/retry handling.** Eligibility rechecked on every action; the reconciliation worker
>    returns department tasks to the claimable pool when the lead loses eligibility and escalates
>    explicitly-targeted tasks — retry-safe, never rolling back intended state on access errors.
>
> **Verified implementation** (details in the final report):
>
> - Module: src/modules/machinery/inspection/{types,validation,service,routes}.ts +
>   src/plugins/machine-inspection-worker.ts; trigger wired into machine registration acceptance.
> - Migration: prisma/migrations/20270213000000_machine_health_b1 (additive-only).
> - Bundle V4 = V3 + MACHINERY_PLACEMENT_RECORD; sequence MACHINE_HEALTH_REPORT (MIR, NEVER reset).
> - Tests: 22 unit + 42 service-level integration + 24 authenticated-HTTP — all passing; Phase A
>   and onboarding regressions (148 tests) green; openapi parity green with the 26 new routes
>   registered in the authoritative list.
> - API documentation: docs/MACHINERY-INSPECTION-B1-API-GUIDE.md.
>
> ## Acceptance-hardening record — B1 hardening pass (supersedes the above where they differ)
>
> A focused acceptance-hardening pass corrected eight verified defects (F1–F8), each reproduced
> by a failing test before repair (baseline 19 failed / 24 in the reproduction suite; final
> state 24/24 passing):
>
> 1. **Every durable critical observation is protected (F1).** CRITICAL damage observations are
>    materialized into finding/defect/provisional-hold/audit/outbox at draft-save time, not only
>    at submission. Observations carry stable client- or server-assigned `observationKey`
>    identities surviving editing, reordering, retries, return, and resubmission; duplicate keys
>    in one batch are rejected. Resubmission never duplicates defects/holds; severity changes,
>    draft removal, task cancellation, and answer correction never silently release protection.
> 2. **Review decisions are concurrency-safe (F2).** The decision transaction atomically claims
>    the exact submitted revision (guarded update with affected-row verification); a unique
>    constraint enforces one final review outcome per (report, revision). Concurrent contradictory
>    decisions produce exactly one winner and a clean `409 REPORT_ALREADY_REVIEWED` for the loser;
>    same-reviewer/same-decision/same-revision retries replay the persisted outcome. Stale
>    decisions after resubmission are permanently rejected. The readiness preview no longer
>    mistakes a REINSPECTION_REQUIRED completion for an accepted initial inspection.
> 3. **No silent fleet backfill (F3).** The initial-receipt scan is a bounded repair mechanism:
>    only machines created at/after the durable `initialReceiptScanSince` rollout boundary are
>    recovered; a null boundary disables the scan. Pre-existing fleet machines remain explicitly
>    unassessed until an authorized rollout. Already-created tasks are never deleted.
> 4. **Canonical temporal membership + scoped routing (F4).** All membership evaluation uses the
>    repository-canonical semantics (`startedAt <= t AND (endedAt IS NULL OR endedAt > t)`) with
>    established suspension semantics. Assigned departments must be ACTIVE and scope-compatible
>    with the machine. Initial-receipt routing requires the explicit `initialReceiptRoutingMode`
>    policy — never a silent fallback to the machine's machinery department; a machine at Site B
>    is never routed into a Site A-scoped department. Routed reviewers are validated for
>    same-company ACTIVE employment, scope, and separation of duties.
> 5. **Evidence authorization (F5).** All evidence surfaces (answer photos, damage photos, meter
>    evidence, receipt/identity/acknowledgement documents, document findings, placement/return
>    evidence) validate caller authorization (uploader or DOCUMENT_READ at the captured scope),
>    company, machine/site compatibility, AVAILABLE status, and sensitive-document restrictions —
>    batched per save, revalidated at submission. Report serialization never exposes storage keys
>    or download links.
> 6. **Bounded, fair, race-safe reconciliation (F6).** The sweep walks the task keyspace by
>    persisted cursor with wrap-around — a full batch of unaffected tasks can never starve tasks
>    behind it. Each candidate is re-read and transitioned with atomic guarded updates; stale
>    candidates and zero-row updates are clean no-ops; concurrent claims/reassignments/
>    submissions/reviews are never undone; repeated sweeps never duplicate escalation history.
> 7. **Competency is evidence-backed (F7).** Inspector competency is verified exclusively through
>    reviewed evidence: `EmployeeDocument` rows with `verificationStatus = VERIFIED` and unexpired
>    expiry, of the document type mapped to the item's required competency (e.g.
>    TRAINED_INSPECTOR ← TRADE_CERTIFICATE or OPERATOR_LICENSE). Membership, assignment, and
>    operation grants are never competency evidence. Submission records an honest
>    `inspectorCompetencySnapshot`; accepting a report whose competency-pinned items lack verified
>    evidence is blocked with `409 COMPETENCY_EVIDENCE_MISSING`. Critical-damage reporting is
>    never competency-blocked.
> 8. **Conscious adoption after reassignment (F8).** `saveDraft` accepts `adoptItemKeys`: the
>    replacement inspector explicitly takes responsibility for another author's items, original
>    authorship is preserved via `adoptedFromEmployeeId`, and the never-shrinking contributor
>    registry keeps the self-review prohibition attached to every contributor — including original
>    authors whose answers were adopted. Task status names, replay-vs-conflict semantics, settings
>    fields, and the offline contract are reconciled in the API guide.
>
> Hardening migration: `prisma/migrations/20270214000000_machine_health_b1_hardening` (review-outcome
> uniqueness, routing mode, scan boundary, reconcile cursor, observation keys, adoption fields).
> Verification: hardening suite 24/24; B1 service 42/42; B1 HTTP 24/24; Phase A 23/23; Phase A
> hardening 38/38; HTTP hardening 29/29; onboarding 29/29 + 19/19; operation hardening green;
> typecheck/lint clean; openapi parity green.
>
> The remainder of this document is the original plan: still accurate for B2/B3 design intent,
> but where the B1 corrections above conflict with plan text, the corrections win.

This plan builds on
the acceptance-hardened Machine Health Phase A (immutable checklist templates/versions/overrides,
weakening protection, deterministic resolution, read boundaries, eligibility attribution) and on
Machine Onboarding Milestone 1.

---

## Part 0 — Verified baseline (inspected, not inferred)

### 0.1 What exists today and is directly reused

| Asset                                    | Verified location / fact                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Reuse verdict                                                                                                                                                                               |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Checklist templates + immutable versions | `MachineChecklistTemplate` / `MachineChecklistTemplateVersion` (schema.prisma:5457/5508). Purpose enum-string: `INITIAL_RECEIPT\|PRE_USE\|PERIODIC\|POST_REPAIR\|RELOCATION_REASSEMBLY`. Versions carry `contentHash`, weakening-review binding, recurrence versioning.                                                                                                                                                                                                                         | Reuse as the immutable checklist source. Inspection reports pin `templateVersionId` + full resolved item array verbatim — the Phase A resolver output.                                      |
| Template recurrence attribute            | `recurrenceJson` on template + version, bounded schema (positive ints ≤ 100000, one primary unit, 6 trigger kinds, strictly-ordered single-unit age bands)                                                                                                                                                                                                                                                                                                                                      | The template recurrence declares _how often this checklist applies_. It is NOT a scheduling engine — Phase B adds the plan/occurrence model that consumes it.                               |
| Checklist overrides                      | `MachineChecklistOverride` with `STALE`/`SUPERSEDED` lifecycle, content-hash-bound independent review                                                                                                                                                                                                                                                                                                                                                                                           | Unchanged. Overrides affect resolution of FUTURE inspections only — never in-flight tasks.                                                                                                  |
| Deterministic resolver                   | `src/modules/machinery/health/resolution.ts` — COMMON→CATEGORY→MODEL→SITE→MACHINE precedence, exact published-version selection, collision refusal, gap surfacing                                                                                                                                                                                                                                                                                                                               | The single resolution entry point for inspection creation. No second resolution path may be introduced.                                                                                     |
| Operation catalogue                      | 286 machinery keys incl. `MACHINERY_INSPECTION_VIEW/SCHEDULE/ASSIGN/CONDUCT/SUBMIT/REVIEW/APPROVE/REJECT`, `MACHINERY_INSPECTION_REPORT_VIEW`, `MACHINERY_REINSPECTION_REQUEST`, `MACHINERY_DEFECT_REPORT`, `MACHINERY_DEFECT_RECTIFICATION_SUBMIT`, `MACHINERY_SAFETY_HOLD_APPLY/RELEASE`, `MACHINERY_RETURN_INSPECTION_RECORD`, `MACHINERY_RETURN_TO_SERVICE_AUTHORIZE` (already catalogued), `MACHINERY_REPAIR_QUOTATION_SUBMIT/TECHNICAL_REVIEW`, `MACHINERY_INSPECTION_SCHEDULE_CONFIGURE` | Most Phase B authority keys ALREADY EXIST in the catalogue — no new key needed for core flows. Genuine new-key gaps listed in §9.6.                                                         |
| Operation evaluation                     | `src/modules/operation/assignment.ts` + `eligibility.ts` — attribution-strict scoped grants, `eligibilitySourceId`, cross-department grant path (P-4 fix shipped in Phase A)                                                                                                                                                                                                                                                                                                                    | Unchanged. Assignment of inspection work NEVER grants operations; use-time verification revalidates membership/scope/principal status/grants.                                               |
| Machine register                         | `Machine` (schema:5182) — register lifecycle `DRAFT→SUBMITTED→UNDER_REVIEW→REGISTERED` (+RETURNED/CANCELLED); `registerState` ∈ `ACTIVE_ENTRY/DEACTIVATED_ENTRY/RETIRED` with the schema comment "Register lifecycle only — never operational availability/readiness"; already carries `tankCapacityLitres`, `hasHourMeter/hasOdometer`, initial readings, receipt fields, `observedDamage`, ownership groups incl. full rental block                                                           | Registration identity exists independent of inspection state. Phase B adds operational-readiness facets as SEPARATE entities — never by widening `MachineStatus`/`registerState` semantics. |
| Safety CAPA                              | `SafetyCorrectiveAction` (schema:4250) — full lifecycle OPEN→(assigned)→action-taken/completed→verified/closed + escalation, due dates, document links, idempotency, `inspectionId` link slot (currently typed to `SafetyInspection`)                                                                                                                                                                                                                                                           | Reuse for defect corrective-action tracking via a nullable `machineHealthDefectId`-style link or reference field — additive, never repurposing the SafetyInspection FK.                     |
| Notifications                            | Outbox (schema:1815) with `eventKey` uniqueness, lease/attempts/`nextAttemptAt` retry machinery; `OutboxEmitInput` recipient re-resolution contract; inbox + Redis realtime + durable email-delivery rows; `MACHINE_SUBMITTED/RETURNED/REGISTERED` precedents                                                                                                                                                                                                                                   | Extend with Phase B event types using the identical emit-inside-transaction pattern. Websocket is a hint; inbox API is durable catch-up.                                                    |
| Worker infrastructure                    | BullMQ attendance worker (`src/modules/attendance/worker.ts`) — sweep/auto-close/settlement pattern: interval-driven idempotent conditional updates, business logic in service, scheduling-only in worker                                                                                                                                                                                                                                                                                       | The exact template for the Phase B scheduler/reminder worker.                                                                                                                               |
| Timezone chain                           | `Company.timezone` (default Asia/Kolkata) → `Project.timezone` → `Site.timezone` (IANA-validated, nullable inherit) — schema lines 218/283/370                                                                                                                                                                                                                                                                                                                                                  | Plans pin the resolution result at creation (`siteTimezoneSnapshot`) so later tz config changes don't rewrite history.                                                                      |
| Approval tasks                           | `ApprovalTask` (schema:1521) — bound to `WorkflowInstance` state machines                                                                                                                                                                                                                                                                                                                                                                                                                       | NOT reused: inspection tasks are operational work items, not document-approval steps. A dedicated task model is required (§2).                                                              |
| Sequence service                         | `MACHINE` sequence exists, never-reset pattern                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Add `MACHINE_INSPECTION_REPORT` (`MIR-#####`), `MACHINE_HEALTH_DEFECT` (`MHD-#####`) catalogue entries.                                                                                     |
| Audit                                    | `AuditLog` + `auditEntry` helper                                                                                                                                                                                                                                                                                                                                                                                                                                                                | All lifecycle transitions audited inside the same transaction.                                                                                                                              |

### 0.2 Verified constraints the design must honour

- Read boundaries: resource-specific scope filtering in DB queries before pagination; cross-scope probes → 404. Applies equally to plans, tasks, reports, holds, defects.
- Independent layers: API permission and operation key are independent checks, both enforced.
- Self-review prohibition: report reviewer ≠ inspector; hold-release reviewer ≠ release requester; same pattern as registration acceptance and weakening review.
- `strictBody` unknown-key rejection at any depth for all new write endpoints.
- Attribution-strict eligibility: scoped grants revalidate `eligibilitySourceId` backing at use time.
- Idempotency keys unique per company; `expectedVersion` optimistic concurrency on every mutation of a versioned entity.

---

## Part 1 — Product flow

### 1.1 Actors and boundaries

**PI/PD manage inspection arrangements within their authorized project/site boundary.**
Boundary enforcement is the existing mechanism: PI/PD authority derives from project-leadership
coverage plus site-scoped permission targets, evaluated by the per-department operation evaluator —
no new machinery, and leadership-inheritable keys are the ONLY keys they exercise without explicit
membership/grants (catalogue pattern preserved from Phase A).

PI/PD can:

- select machines for inspection plans by individual machine, by category, or by all applicable
  machines in boundary — selection is a _rule_ snapshotted at occurrence materialization (§3.4);
- assign work to a department, a single employee, or an explicit employee set (lead + contributors);
- configure frequency, due windows, reminder offsets, escalation recipients per plan;
- view reports, pending work, overdue inspections, defects, and machine restrictions in boundary;
- review reports and take machine-status actions ONLY where they hold the corresponding operation
  (`MACHINERY_INSPECTION_REVIEW/APPROVE`, `MACHINERY_SAFETY_HOLD_RELEASE`,
  `MACHINERY_RETURN_TO_SERVICE_AUTHORIZE`) — oversight visibility never implies release privilege.

**Safety is the usual inspection department** — especially for weekly checks — by configuration,
never by name. A department named "Safety" grants nothing: authority comes exclusively from active
operation keys at that department plus per-employee eligibility. Inspector competency is a recorded
per-item attribute (Phase A checklist `inspectorCompetency` + per-item competency), never inferred
from department membership.

**Assigned staff** receive work in their inspection task inbox (dedicated model, §2), inspect,
record evidence, submit reports. Mobile-first; offline draft semantics in §9.5.

### 1.2 End-to-end flow

```
PI/PD creates plan (machines × checklist-purpose × recurrence × assignee-rule)
   → plan PUBLISHED (expectedVersion-guarded lifecycle)
   → scheduler worker materializes occurrences per site-local calendar
   → occurrence fan-out: ONE accountable task per machine per occurrence
   → tasks visible in department inbox (eligible members) / personal inbox
   → member claims task (exactly-one-winner) OR direct assignee starts it
   → inspection executed → evidence → submit report (immutable revision 1)
   → reviewer accepts / returns (correction cycle, immutable revision chain)
   → critical findings atomically create defects + safety holds at SUBMIT time
   → return-to-service only through the gated release path (§5)
```

---

## Part 2 — Assignment model

### 2.1 Entity separation (all new, all company-scoped, all auditable)

```
MachineInspectionPlan          — the durable arrangement: machine-selection rule, purpose,
                                 recurrence/calendar config, assignment rule, reminder/escalation
                                 config, lifecycle DRAFT|ACTIVE|PAUSED|RETIRED, versioned.
MachineInspectionOccurrence    — one row per materialized calendar instance of a plan:
                                 planId + occurrenceDate (site-local) + dueAt/deadlineAt UTC,
                                 generation number, status PENDING|MATERIALIZED|CANCELLED|SUPERSEDED.
MachineInspectionTask          — ONE accountable unit per machine per occurrence:
                                 occurrenceId + machineId, assignment snapshot, claim/assignment
                                 state, inspector attribution, lifecycle (§2.4).
MachineInspectionAssignment    — the assignment RULE on the plan (department | employee |
                                 employee-set with explicit lead) + the snapshot copy on each task.
                                 History rows append-only: reassignment never edits, it supersedes.
MachineHealthReport            — the inspection output; multiple immutable submission revisions
                                 per task (§4). Task 1—1 active report; revisions append-only.
MachineHealthReportRevision    — immutable frozen content per submission (answers, evidence refs,
                                 readings, declaration) — mirrors MachineSubmission precedent.
Reviewer                       — a principal with MACHINERY_INSPECTION_REVIEW effective for the
                                 machine's backing department, recorded on the report at decision
                                 time; never the inspector (self-review hard-denied).
```

### 2.2 Department assignment semantics

A department-targeted assignment creates **exactly one task per machine per occurrence**, published
to the department inbox — never one task per member. Eligible members (active membership at that
department + `MACHINERY_INSPECTION_CONDUCT` effective + principal active) see it as claimable.
No report is duplicated; collaborators join the ONE task through the contributor mechanism.

### 2.3 Claim / assignment / reassignment

**Claim** — `POST /inspection-tasks/:id/claim` with `expectedVersion`:

- conditional `UPDATE ... WHERE status IN ('UNASSIGNED','ASSIGNED_DEPT') AND version = :v`
  in one statement — concurrent claims serialize on the row lock; exactly one winner; losers get
  `TASK_ALREADY_CLAIMED` (409). Verified by a concurrency integration test with parallel clients.
- claim revalidates at use time: active membership at the backing department, principal ACTIVE,
  `MACHINERY_INSPECTION_CONDUCT` effective (attribution-strict), site scope in boundary.

**Direct assignment** — PI/PD (or anyone with `MACHINERY_INSPECTION_ASSIGN` in scope) assigns:

- single employee → they are inspector-designate; they still must pass use-time revalidation when
  performing work. Assignment NEVER grants operations.
- explicit employee set → **mandatory lead/contributor model**: exactly one `leadEmployeeId`,
  remaining members `contributors`. Only the lead (or a contributor the lead delegates to in-app,
  recorded) can submit; contributors may record draft answers/evidence. All attributions per-action.

**Reassignment** — same authority, in scope, with mandatory `reason` (≥10 chars); writes an
append-only `MachineInspectionTaskEvent` history row, supersedes the assignment snapshot, notifies
outgoing + incoming parties. Reassignment of an IN_PROGRESS task preserves draft work but requires
the new inspector to confirm or re-answer competency-gated items — honest surfacing, not silent
inheritance (detail: draft answers carry per-item `answeredByEmployeeId`).

### 2.4 Task lifecycle

```
UNASSIGNED ──(dept inbox published)──▶ OPEN ──claim──▶ CLAIMED ──start──▶ IN_PROGRESS
    │                                   │                                 │
    │                                   └──direct assign──▶ ASSIGNED ─────┘
    │                                                                       │
    └──────────── reassignment (any pre-submission state, reason required) ─┤
                                                                            ▼
                              SUBMITTED ◀──submit── (all required items answered)
                                  │
              ┌──accept───────────┼──────────return──────────┐
              ▼                   ▼                          ▼
         COMPLETED           (terminal)                 RETURNED ──correct──▶ IN_PROGRESS (revision+1)

   Also: CANCELLED (occurrence cancelled/plan retired, pre-submission only, reason required)
         ESCALATED_UNASSIGNED (deadline passed with no claimant — a surfaced state, never silent)
```

`ESCALATED_UNASSIGNED` is a real queryable state: overdue-unclaimed tasks enter it automatically
(worker-driven transition), fire escalation notifications, and remain visible in PI/PD dashboards
until claimed, reassigned, or cancelled. Tasks NEVER auto-complete and NEVER silently drop.

### 2.5 Departure / ineligibility handling

Use-time revalidation on every work action (claim, start, answer-save, submit):

- membership ended / employee exited or suspended / principal inactive / grant revoked or lapsed /
  competency backing gone → the action is rejected (`ASSIGNEE_INELIGIBLE`, 409) AND — for
  pre-submission tasks — the task automatically returns to `OPEN` (dept inbox) or
  `ESCALATED_UNASSIGNED` with the full history preserved. The departing inspector's draft answers
  remain attributed to them; the replacement inspector reviews and adopts/overrides each answer,
  so historical attribution is never falsified and responsibility never silently transfers.
- A periodic worker pass also sweeps tasks whose assignee has become ineligible even if they
  never touch the task again — surfacing within one sweep interval, not on next use.

### 2.6 What assignment never does

- never grants `CONDUCT`, `REVIEW`, `HOLD_RELEASE`, `RETURN_TO_SERVICE_AUTHORIZE` or any operation;
- never proves competency — item-level competency evaluation is independent;
- never widens scope — a PI can assign only within their boundary, to employees whose eligibility
  backing is valid at use time;
- never rewrites history — reassignment appends; task events are append-only.

---

## Part 3 — Scheduling: plans, occurrences, reminders

### 3.1 Plan schedule model

```
MachineInspectionPlan {
  id, companyId, siteId, projectId, departmentId,       — backing dept = where ops are evaluated
  key, name, purpose,                                   — reuse Phase A purpose enum-string
  machineSelectionJson: {
    mode: MACHINE_LIST | CATEGORY | ALL_IN_SCOPE,
    machineIds?, categoryIds?,                          — validated in-boundary at write time
    includeFutureMachines: Boolean                      — see §3.4 snapshot semantics
  },
  scheduleJson: {
    kind: ONCE | DAILY | WEEKLY | CUSTOM_INTERVAL,
    intervalValue?, intervalUnit? (DAYS|WEEKS, bounded 1..52),   — CUSTOM_INTERVAL only
    weekdays?: [MON..SUN],                              — WEEKLY: non-empty subset
    startDate, endDate?,                                — site-local dates, endDate ≥ startDate
    dueTimeMinutes,                                     — local minutes since midnight (start of work window)
    completionDeadlineMinutes,                          — local minutes; must be ≥ dueTimeMinutes same day
    timezone: IANA — snapshotted from site resolution at plan creation
  },
  reminderPolicyJson: {
    offsetsMinutes: int[] bounded [-10080..-1] ∪ {10,15,...},  — minutes BEFORE dueTime; negative=after
    overdueReminders: { enabled, intervalMinutes bounded, maxCount bounded ≤20 },
    escalation: { enabled, afterMinutesOverdue, recipientRule: PLAN_OWNER|PI_PD_IN_SCOPE|EXPLICIT_PRINCIPALS, explicitPrincipalIds? }
  },
  assignmentRuleJson: {
    mode: DEPARTMENT | EMPLOYEE | EMPLOYEE_SET,
    departmentId?, leadEmployeeId?, contributorEmployeeIds?      — set requires lead, §2.3
  },
  resolutionBaselineJson?,                              — pinned template versions per machine at materialization, not at plan write
  status DRAFT|ACTIVE|PAUSED|RETIRED, version, idempotencyKey, audit columns
}
```

Validation (server, strict): exactly one primary recurrence kind; WEEKLY requires non-empty
weekdays; CUSTOM_INTERVAL forbids weekdays; ONCE forbids endDate/recurrence fields; deadline after
due time; reminder offsets unique, bounded, at least one ≤ 24h before due if any exist; escalation
recipients resolvable at write time. Recurrence bounds reuse the Phase A `validateRecurrence`
integer limits. **The weekly Safety inspection is one configuration of this model — there is no
universal weekly interval hard-coded anywhere.** PRE_USE / PERIODIC / POST_REPAIR /
RELOCATION_REASSEMBLY / external-examination needs remain separate purposes on separate plans.

### 3.2 Occurrence materialization

A BullMQ worker (`machine-inspection-scheduler`, attendance-worker pattern: queue owns scheduling,
service owns logic) ticks every 60s and processes due plans in batches:

```
for each ACTIVE plan where nextMaterializeAt <= now:
  compute site-local occurrences due within the lookahead horizon (default: materialize
    occurrences whose dueTime falls within the next 24h — bounded, configurable per company)
  for each occurrence: INSERT occurrence row (unique [planId, occurrenceDate, generation])
    then fan out tasks per machine in the machine snapshot — bulk insert, createMany
  advance plan.nextMaterializeAt in the same transaction
```

- **Deduplication**: occurrence uniqueness `[planId, occurrenceDate, generation]` + task uniqueness
  `[occurrenceId, machineId]` — retries and multi-worker overlap are structurally harmless; the
  queue job itself carries a deterministic jobId (`plan:{id}:occ:{date}:gen:{n}`) so BullMQ-level
  dedup is the first line and DB constraints are the authoritative line.
- **Worker downtime catch-up, bounded**: on recovery, occurrences missed within the last
  `catchupWindowDays` (company config, default 7, hard max 14) are still materialized — an overdue
  inspection is real work that must surface. Misses beyond the window are materialized as
  occurrence rows with status `SUPERSEDED` (audit truth: "this inspection was due and did not
  happen") but fan out NO tasks — preventing uncontrolled backlog. The dashboard reports both.
- **Overdue visibility without backlog explosion**: tasks do not pile per-machine-per-day for a
  machine already in a garage or on hold — see §3.4 skip rules. A machine with an OPEN/IN_PROGRESS
  task for purpose P does not receive a second task for purpose P: the new occurrence's fan-out
  skips it and links the occurrence as evidence of a missed cycle (surfaced as an overdue-advisory,
  not a duplicate task).

### 3.3 DST / timezone

- All storage UTC; all schedule arithmetic in the plan's pinned IANA timezone using a real tz
  library (the repo already validates IANA names — use the same validation + Luxon/Temporal-class
  arithmetic, never manual offset math).
- Nonexistent local times (spring-forward): dueTime resolves to the first valid instant after the
  gap (documented, deterministic). Repeated local times (fall-back): the FIRST occurrence is used.
- Site timezone config changes after plan creation do NOT rewrite the plan — the plan pins
  `timezone` at creation; an edit is a versioned plan change with `expectedVersion`.

### 3.4 Machine selection snapshot semantics

- **Snapshot point**: machine selection resolves at _occurrence materialization_ (not plan write,
  not task start). `MACHINE_LIST` = the explicit list minus exclusions below; `CATEGORY`/
  `ALL_IN_SCOPE` re-evaluate membership each materialization.
- **New arrivals**: a machine REGISTERED after plan creation joins category/all-in-scope plans at
  the next materialization automatically when `includeFutureMachines` is true. MACHINE_LIST plans
  never auto-add (explicit means explicit).
- **Transfers**: machine selection is boundary-scoped; a machine transferred OUT of the plan's site
  drops out at next materialization (existing open tasks: cancelled with reason
  `MACHINE_TRANSFERRED`, history preserved). A machine transferred IN joins category-mode plans.
- **Retired/cancelled machines** (`registerState` RETIRED or status CANCELLED): excluded at
  materialization; open tasks cancelled with reason.
- **Machines in a garage** (§5 placement ACTIVE): periodic-purpose tasks are skipped while the
  placement is active — the machine is not in service, and the skip is recorded on the occurrence
  as `skippedReason: IN_GARAGE` (visible, never silent). PRE_USE tasks don't apply; the
  return-to-service inspection is a distinct triggered task (§5.5).
- **Machines with active safety holds**: same skip semantics with `skippedReason: SAFETY_HOLD` for
  periodic purposes — EXCEPT the follow-up inspection explicitly required by a hold-release path,
  which is a triggered task independent of plan cadence.

### 3.5 Plan lifecycle & change semantics

`DRAFT → ACTIVE ⇄ PAUSED → RETIRED`, every transition audited; edits via `expectedVersion`:

- Editing schedule/selection/assignment does NOT rewrite existing tasks or submitted reports.
  Already-materialized open tasks keep their snapshots; the edit applies from the next
  materialization. (Exception: cancelling/deleting is impossible — RETIRED stops future
  materialization; existing tasks proceed or are explicitly cancelled with reason by an authorized
  user, one audited action per task.)
- **Supersession of pending reminders**: reminder rows (§8) are materialized per task; a plan edit
  or task reassignment/cancellation marks matching PENDING reminder rows `SUPERSEDED` in the same
  transaction — the reminder worker only fires PENDING reminders whose task is still in a
  pre-submission state, re-checked at fire time.
- PAUSED plans materialize nothing (occurrence rows are not created; the gap is not backfilled on
  resume beyond the standard bounded catch-up window — no avalanche).

### 3.6 Reminder timing model

Reminders are rows, not timers: `MachineInspectionReminder { taskId, kind: UPCOMING|DUE|OVERDUE|
ESCALATION, scheduledForUtc, status PENDING|SENT|SUPERSEDED|CANCELLED, sentAt?, recipientRule,
eventKey unique }` — created at task fan-out time (UPCOMING offsets + DUE) and by the overdue
worker pass (OVERDUE recurrence up to maxCount, ESCALATION once per escalation threshold).
The worker fires rows where `scheduledForUtc <= now` and revalidates task state before emitting.
This is the outbox philosophy applied to time: durable rows survive restarts; nothing lives only
in memory.

---

## Part 4 — Machine health inspection report

### 4.1 Report model

```
MachineHealthReport {
  id, companyId, code (MIR-##### sequence), machineId, taskId, occurrenceId, planId?,
  departmentId, siteId, projectId,                       — denormalized scope, server-derived
  purpose,                                               — from task/plan
  resolutionJson,                                        — PINNED: full resolved item array with
                                                         —   origin layer per item, verbatim
  templateVersionPinsJson,                               — {templateId, versionId, revision}[] — every source
  resolutionAuditJson,                                   — collisions, dropped items, gap markers
  status DRAFT|IN_PROGRESS|SUBMITTED|ACCEPTED|RETURNED|REINSPECTION_REQUIRED|VOID,
  currentRevision Int, version, audit columns
}
MachineHealthReportRevision {                            — immutable, append-only, never updated
  id, companyId, reportId, revision,
  observedAt,                                            — inspector-declared observation time
  serverRecordedAt,                                      — server clock at submission
  inspectorEmployeeId, inspectorCompetencySnapshotJson,
  meterReadingHours?, meterReadingKm?,                   — NULL when machine has no meter / capture NONE
  meterEvidenceDocumentId?,
  fuelObservationJson?,                                  — §6.3 structure, rented initial-receipt mainly
  generalConditionJson?,                                 — free structured section
  answersJson,                                           — per-item: {itemKey, answer, measurementValue?,
                                                         —   measurementUnit?, remarks?, photoDocumentIds[],
                                                         —   answeredByEmployeeId, competencyGap}
  damageObservationsJson?,                               — zero or more damage entries (§5.2)
  documentFindingsJson?,                                 — document-compliance check results
  declarationText, declarationAcceptedAt,
  contentHash,                                           — sha256 of canonical content — review binding
  submittedByPrincipalId, createdAt
  @@unique([reportId, revision])
}
MachineHealthReportReview {                              — immutable decision rows, append-only
  id, companyId, reportId, revision,                     — binds EXACT revision + contentHash
  contentHash,
  decision ACCEPTED|RETURNED|REINSPECTION_REQUIRED,
  notes, reviewerPrincipalId, reviewedAt, createdAt
}
```

Server derives: all scope ids (from machine), machine ownership/category/identity snapshot,
checklist resolution, totals/result computation, lifecycle state. Client never sends them.

### 4.2 Answer rules

- Required items with `PENDING`/missing answer → submission rejected `REQUIRED_ITEMS_UNANSWERED`
  listing item keys. PENDING never passes.
- `NOT_APPLICABLE` requires the item's applicability to permit it + mandatory explanation (≥10 chars);
  otherwise rejected.
- Measurement items: explicit unit required from the item's allowed unit set; evaluation rules come
  from the item definition or the machine/manufacturer configuration. **No threshold is ever invented**:
  items without configured evaluation record the measurement as an observation, and the report
  surfaces `unevaluatedMeasurement: true` for reviewer judgment — never a fabricated pass/fail.
- Photo evidence: typed join rows in the pinned revision (document ids validated AVAILABLE in the
  Document service, quarantined rejected); multiple photos/documents per item supported.
- Overall result computed server-side: any FAIL → FAIL; else any ATTENTION → PASS_WITH_ATTENTION;
  else PASS — never client-supplied.

### 4.3 Lifecycle mapping

The brief's `ASSIGNED → IN_PROGRESS → SUBMITTED → ACCEPTED` with `RETURNED → correction →
resubmission` maps onto existing conventions as:

| Brief term            | Implemented as                                                           | Rationale                                                                                      |
| --------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| ASSIGNED              | task state (§2.4), not report state                                      | assignment is a task concern; the report exists only once work begins — no empty shell reports |
| IN_PROGRESS           | report `DRAFT/IN_PROGRESS` + revision 1 accumulating                     | matches `MachineStatus` draft convention                                                       |
| SUBMITTED             | report `SUBMITTED` + immutable revision frozen                           | matches MachineSubmission precedent exactly                                                    |
| ACCEPTED              | report `ACCEPTED` — terminal for the report                              | "COMPLETED" in the earlier draft renamed to match the brief                                    |
| RETURNED              | report `RETURNED` + review row; correction creates next revision         | immutable revision chain; prior submissions preserved verbatim                                 |
| REINSPECTION_REQUIRED | terminal for this report + new linked task created                       | physical re-inspection is new work, not an edit                                                |
| VOID                  | administrative invalidation before acceptance, reason mandatory, audited | duplicates/mistakes; never deletes                                                             |

**Report acceptance is fully decoupled from machine clearance** (§5): ACCEPTED means "this report
is an accepted record of observed condition" — it neither releases holds nor certifies operational
readiness.

### 4.4 Critical-failure durability — the earliest blocking point

A known critical defect must block use at the earliest durable reporting action, not at final
review. Design: **the block materializes at submission** — the transaction that freezes a
SUBMITTED revision containing any critical-FAIL item (`holdEffect: SAFETY_HOLD`) atomically
creates the defect row(s) + `MachineSafetyHold` (source AUTOMATIC_CRITICAL_FAIL) + outbox events.
Before submission, a draft is not yet a durable claim about the machine (it may be abandoned
offline noise) — but the moment the inspector's findings become durable, the hold exists, with no
reviewer dependency. Rationale documented: submission is the first point where the company has a
signed, declared, non-repudiable record. Additionally, the standalone damage-report path (§5.2)
creates holds immediately for authorized reporters without requiring a full inspection — covering
the "observed outside any inspection" case.

---

## Part 5 — Damage, holds, garage, return to service

### 5.1 Separate facets — never one ambiguous machine status

```
Registration/ownership lifecycle   — UNCHANGED: Machine.status + registerState (what the machine IS)
MachinePlacement                   — NEW: physical placement: SITE|GARAGE|WORKSHOP|OFFSITE,
                                     rows with placedAt/releasedAt — current = latest open row.
                                     Moving out of a garage NEVER makes a machine operational.
MachineMaintenanceEpisode          — NEW: breakdown/repair episode: OPEN|REPAIR_IN_PROGRESS|
                                     REPAIR_EVIDENCE_SUBMITTED|CLOSED, repair evidence documents,
                                     notes. Costing/spare-parts/procurement explicitly OUT OF SCOPE
                                     (repair quotation keys exist in catalogue for a future milestone).
MachineSafetyHold                  — NEW: independent hold entity, multiple simultaneous ACTIVE
                                     holds per machine, each with own source/reason/release path.
Operational readiness              — DERIVED VIEW ONLY (readiness function, §5.6), never a stored
                                     status column that can drift.
```

"Discontinue" interpretations: temporary restriction = a hold or pause; permanent retirement =
`registerState` RETIRED (existing); disposal/rental off-hire = distinct future register actions —
never conflated, and none of them is implied by any other.

### 5.2 Damage reporting

```
MachineDamageReport {
  id, companyId, machineId, healthReportId?, itemKey?,     — standalone OR inspection-linked
  severity LOW|MEDIUM|HIGH|CRITICAL, description, immediateActionTaken?,
  photoDocumentIds (typed join), reportedByEmployeeId, observedAt, serverRecordedAt,
  status OPEN|RECTIFICATION_SUBMITTED|VERIFIED_CLOSED|ESCALATED,    — CAPA-aligned
  correctiveActionId? → SafetyCorrectiveAction (nullable reuse link),
  idempotencyKey, version, audit
}
```

- Any authorized staff (`MACHINERY_DEFECT_REPORT` effective in scope — includes eligible Safety
  inspectors) can file; severity CRITICAL optionally with `applyHold: true` requires
  `MACHINERY_SAFETY_HOLD_APPLY` — without it the defect is created and the hold decision escalates
  to a holder of that key (notification, surfaced, never silently dropped).
- Defects may link a SafetyCorrectiveAction (reuse) — the machinery defect tracks machine-specific
  truth; CAPA tracks the corrective-work lifecycle. No duplication of CAPA inside machinery.

### 5.3 Safety holds

```
MachineSafetyHold {
  id, companyId, machineId,
  source AUTOMATIC_CRITICAL_FAIL|MANUAL|STATUTORY_EXPIRY|DOCUMENT_EXPIRY,
  damageReportId?, healthReportRevisionId?, reason (mandatory),
  appliedByPrincipalId? (null for automatic), appliedAt,
  status ACTIVE|RELEASED,
  release: releasedByPrincipalId, releasedAt, releaseReason, releaseEvidenceDocumentId?,
           releaseReviewedByPrincipalId (independent countersign, mandatory), releaseReviewedAt
  version, audit; full apply/release event rows immutable
}
```

Rules:

- **Multiple simultaneous holds are first-class**: machine usage eligibility = zero ACTIVE holds;
  releasing one never clears another; every hold releases through its own decision.
- Release requirements (ALL): (a) required follow-up inspection completed+ACCEPTED when the hold's
  policy demands one (critical-fail holds: always; configurable per source), (b) required documents
  and valid external reports present where applicable (§7 blocking rules), (c) explicit release
  authority `MACHINERY_SAFETY_HOLD_RELEASE` effective in scope, (d) independent countersign —
  reviewer ≠ requester, self-release hard-denied, (e) mandatory reason + optional evidence,
  (f) full audit. Repair completion or a passing later report is EVIDENCE INPUT ONLY — never an
  automatic release.
- PI/PD oversight does not confer release: the operation key decides, per the catalogue.

### 5.4 Garage / workshop placement

`POST /machines/:id/placements` — `MACHINERY_INSPECTION_ASSIGN`-level key or a NEW dedicated key
(decision D-4): records placement kind GARAGE|WORKSHOP|OFFSITE + reason + expected return.
Placement close (`releasedAt`) is a distinct audited action. Effects: periodic plan fan-out skips
(§3.4); readiness = NOT_READY while active. Non-effects: no hold implied, no automatic return to
service on close, no register-state mutation.

### 5.5 Return to service

```
POST /machines/:id/return-to-service/requests   — evidence + reason; creates RTS episode
POST /machines/:id/return-to-service/decide     — MACHINERY_RETURN_TO_SERVICE_AUTHORIZE + countersign
```

Gate evaluation (server, atomic at decision time): no ACTIVE holds OR each hold individually
released through §5.3 in this episode; required follow-up inspection (triggered task, purpose
POST_REPAIR or PERIODIC per policy) ACCEPTED; placement closed if any; required documents valid;
external examination in date where applicable (§7). Decision is ACCEPTED/REJECTED with reason;
every input snapshotted onto the decision row for later audit. **Never shipped before its
prerequisites**: the B-stage ordering (§10) holds this route dark until hold + inspection +
external-evidence enforcement all exist.

### 5.6 Readiness derivation (read-only function, no enforcement claim)

`machineOperationalReadiness(machine)` → READY|READY_WITH_ADVISORY|NOT_READY|UNKNOWN_CONFIGURATION_GAP
with blockers/advisories array — inputs: register state, placements, episodes, holds, document
validity, inspection currency, external-examination validity. Explicitly a CONTRACT for future
booking/operation APIs; this milestone exposes it as a read endpoint only and does not implement
any machine-start enforcement, because no start API exists.

---

## Part 6 — Initial checks for rented and newly received machines

### 6.1 Triggered initial-receipt inspection

On machine registration acceptance (`REGISTERED` transition) AND on receipt of a machine at a new
site (transfer-in), the system creates a triggered initial-receipt inspection task —
purpose INITIAL_RECEIPT, assigned per the company-configured initial-inspection assignment rule
(default: the configured inspection department for the site, typically Safety — configurable,
never name-based). Registration identity exists while inspection is pending; operational release
depends on initial health clearance per §6.4.

### 6.2 Ownership ≠ condition

A rented machine may be new or used — `initialCondition` already exists on the register. The
initial-receipt checklist resolution composes ownership-appropriate sections; the report captures
per ownership type:

**Rented:**

```
rentalCapture: {
  providerId, agreementReference,            — already on Machine, echoed into snapshot
  handoverAt, handoverByName, receivedByEmployeeId,
  arrivalPhotoDocumentIds[], identityPlatePhotoDocumentIds[],
  existingDamageNotes, existingDamagePhotoDocumentIds[],
  startingHourMeter?, startingOdometer?,
  fuelType,                                   — from machine energy type
  fuelLevel: { method: LITRES|PERCENTAGE|GAUGE_OBSERVATION|UNKNOWN,
               litres?, percentage?, gaugeText?,
               — exactly one populated per method; UNKNOWN records nothing further
               tankCapacityLitres?            — only when known and verified, never assumed
             },
  accessoriesJson: [{ item, present: Boolean, notes? }],   — attachments/missing items
  discrepanciesJson?, acknowledgementDocumentIds?           — signed handover evidence
}
```

**Hard rules:** unknown fuel is NEVER zero; percentage is NEVER converted to litres without a
verified capacity AND an explicit method note; fuel observations are operational-condition records
fully separate from fuel issue/consumption accounting (finance domain, out of scope).

**Newly purchased / client / subcontractor:** identity verification, arrival condition, documents,
commissioning/installation evidence where applicable, initial health — same report structure,
ownership-appropriate sections resolved by applicability rules.

### 6.3 Onboarding integration — explicit proposal

Verified current behavior: registration acceptance does not require any inspection. **Proposed
change (explicit, reviewable):** registration acceptance continues to be possible without the
initial inspection (the machine must exist in the register to be inspected), BUT the machine's
operational readiness is NOT_READY with blocker `INITIAL_INSPECTION_MISSING` until the
initial-receipt report is ACCEPTED and required verified evidence exists. Acceptance review UI
surfaces the pending-inspection state honestly. This is additive: no registration-flow schema
change beyond a readiness input.

**Backfill policy for existing REGISTERED machines (deliberate, not silent):** a company-scoped
rollout configuration chooses per company: (a) require initial inspection from a configured date
forward only (existing fleet grandfathered but flagged `INITIAL_INSPECTION_NEVER_PERFORMED` as an
advisory — visible, not hidden), or (b) generate backfill initial-inspection tasks for the active
fleet. Default: (a). Never silently mark passed, never invalidate the fleet.

---

## Part 7 — External/statutory inspection reports for lifting machines

### 7.1 Regulatory verification — PRIMARY SOURCES, checked for this plan (February 2027)

**The legal landscape materially changed since the Phase A plan was written.** Verified against
primary sources:

| Fact                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Source                                                                                                                                               | Status                                                                                        |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| The Occupational Safety, Health and Working Conditions Code, 2020 (37 of 2020) **came into force 21 November 2025**                                                                                                                                                                                                                                                                                                                                                                          | Gazette notification S.O. 5321(E), 21 Nov 2025 (egazette 267884)                                                                                     | primary-verified                                                                              |
| The OSH Code consolidates/repeals 13 central labour laws **including the BOCW Act 1996 and the Factories Act 1948**                                                                                                                                                                                                                                                                                                                                                                          | OSH Code 2020 First Schedule; PIB release 21 Nov 2025                                                                                                | primary-verified                                                                              |
| The OSH&WC (Central) Rules, 2026 were notified **8 May 2026** as G.S.R. 345(E), expressly **"in supersession of" the BOCW (RE&CS) Central Rules, 1998**                                                                                                                                                                                                                                                                                                                                      | G.S.R. 345(E) preamble (labour.gov.in / prsindia.org full text, 180 pp)                                                                              | primary-verified                                                                              |
| The Central Rules 2026 **do not reproduce the detailed construction lifting-appliance examination regime** (no equivalent of BOCW Central Rules ch. VII rules 55–75: no test-before-first-use / 5-year test / 12-month thorough examination provisions for construction lifting appliances were found in the full text; construction coverage is health/welfare-oriented)                                                                                                                    | full-text inspection of G.S.R. 345(E) — searched: "thorough examination", "lifting appliance" regime, scaffold/excavation/formwork chapters — absent | primary-verified absence claim, with the honest caveat that rule-making power persists        |
| The OSH Code Second Schedule item 56 **enables** rule-making on "periodical testing and examination… competent persons" for hoists/lifting appliances in construction                                                                                                                                                                                                                                                                                                                        | OSH Code Second Schedule (indiacode)                                                                                                                 | primary-verified                                                                              |
| State dimension: labour is a concurrent subject; for private construction establishments the **appropriate government is generally the State**. States notified their own OSH rules through 2026 (a Ministry Lok Sabha answer of 27 July 2026 states most States finalized/published rules, a few pre-publishing; one secondary source claims all but West Bengal by April 2026 — treated as secondary). Where state rules are not inconsistent during transition, pre-repeal rules continue | Lok Sabha USQ 1162/1242 answers, 27 July 2026 (sansad.in)                                                                                            | primary-verified for the Ministry statement; per-state rule content NOT individually verified |
| Old-regime content (for transition relevance): BOCW Central Rules 1998 r.56 — competent-person test before first use / after strength-affecting repair / after erection on site / at least 5-yearly; thorough examination at least every 12 months; r.73-74 certificates + register Form XXVI. State BOCW rules (e.g. Tamil Nadu 2006 r.56, Bihar 2005 r.56) carried materially identical text                                                                                               | BOCW Central Rules 1998 full text (indiacode); indiankanoon state-rule extracts                                                                      | primary-verified for what the old law said                                                    |

**Consequences honestly drawn (law vs policy vs practice):**

1. **LAW:** There is no longer a single verifiable pan-India central rule text mandating the 12-month
   thorough examination for construction-site lifting appliances — the previous basis (BOCW Central
   Rules 1998 r.56) is superseded, and its successor central rules do not carry the regime. Whether a
   given site is under a state rule regime that carries forward equivalent examination requirements
   is a **per-state, verification-required** question. This plan therefore does NOT repeat the
   earlier report's treatment of the 12-month cycle as straightforwardly binding central law.
2. **COMPANY POLICY (the operative driver):** the brief itself establishes external examination as
   **an explicit Sarjan requirement** with configurable applicability by category/type — this is the
   correct implementation posture regardless of statutory transition: the system enforces the
   company requirement; legal citations are reference metadata, not hard-coded validity logic.
3. **PRACTICE/MANUFACTURER:** manufacturer examination regimes (e.g. Putzmeister age-keyed boom
   inspections, IPAF MEWP practice) remain independent non-statutory drivers, configurable per
   model overlay.
4. **Open compliance homework (flagged, not silently assumed):** per-state OSH rules verification
   for each operating state; monitoring whether the Centre or states issue construction-machinery
   examination rules under the Second Schedule enabling power. The system must therefore represent
   examination requirements as CONFIGURABLE per company/state/category — never hard-coded intervals.

### 7.2 Model

```
MachineExternalExamination {
  id, companyId, machineId,
  attachmentDescription?,                          — applicable attachment/accessory identity
  agencyName, examinerName,                        — NOT system users — recorded identity
  examinerQualification?, examinerAccreditation?,  — evidence where applicable
  qualificationDocumentIds[],
  reportNumber, certificateNumber?,
  examinationAt, nextDueAt?, expiryAt?,            — as stated on the report; never auto-extended
  examinationScope, referencedStandard?,           — procedure/standard as stated by examiner
  result PASS|PASS_WITH_CONDITIONS|FAIL|LIMITED,
  limitations?, defectsSummary?, requiredFollowUp?,
  documentIds[] (typed join — multiple attachments),
  submittedByPrincipalId, submittedAt,
  verification: status UNVERIFIED|VERIFIED|REJECTED,
    verifiedByPrincipalId?, verifiedAt?, verificationNotes?,
    — verifier ≠ submitter (independent), holds verification authority key
  reviewHistory append-only,
  supersedesExaminationId?,                        — replacement chain additive, never mutate
  idempotencyKey, version, audit
}
```

Rules:

- **Uploading is not verification.** Only VERIFIED, non-expired, machine-matching reports count
  as clearance evidence. Expired/rejected/mismatched/unverified reports can never be presented as
  valid — the readiness/expiry evaluation reads only VERIFIED rows with `expiryAt`/`nextDueAt`
  in the future (or absent where the report states no expiry — surfaced as a review flag, company
  policy decides).
- No statutory intervals are invented: the system never computes "next due" — it records what the
  examiner states; a configurable company-policy default validity per category may be applied ONLY
  as an explicit policy input, clearly labelled company policy, never as law.
- An internal Safety signature is never modeled as an external examiner's report — external
  examination rows require agency + examiner identity fields by schema validation.
- Applicability: configurable per category/type via the document-requirement resolution extension
  (`requiredAtStage: OPERATIONAL_READINESS`, `EXTERNAL_EXAMINATION` requirement kind) — lifting
  categories default-on in the starter configuration as company policy; companies adjust.
- Expiry monitoring feeds the reminder/notification pipeline (§8) and readiness blockers
  (`EXTERNAL_EXAMINATION_EXPIRED|MISSING`) — a mid-deployment expiry degrades readiness, never silently.

---

## Part 8 — Notifications, realtime, email

### 8.1 Reuse contract (verified existing machinery)

Emit inside the source transaction via the outbox (`eventKey` unique per occurrence); recipients
re-resolved against current scope/eligibility at emit time — never stored stale; inbox rows are the
durable catch-up path; websocket is a delivery hint; email rows (`NotificationEmailDelivery`) are
per-recipient opt-in intent on selected events; **email failure never rolls back the business
action** (delivery is a separate worker claim on durable rows).

### 8.2 Event catalogue (new event types, existing pipeline)

| Event type                                                         | Emitted when                                | Recipients (re-resolved at emit)                                                                          | Email?                   |
| ------------------------------------------------------------------ | ------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------ |
| `MACHINE_INSPECTION_TASK_ASSIGNED`                                 | direct assignment / reassignment (incoming) | assignee lead + contributors                                                                              | yes (assignment)         |
| `MACHINE_INSPECTION_TASK_PUBLISHED`                                | dept task becomes claimable                 | eligible dept members (membership + CONDUCT effective) — one notification per member, NOT duplicate tasks | no                       |
| `MACHINE_INSPECTION_TASK_UNASSIGNED_NOTIFY`                        | outgoing reassignment                       | previous assignee                                                                                         | no                       |
| `MACHINE_INSPECTION_DUE_SOON`                                      | UPCOMING/DUE reminder rows fire             | current assignee, or eligible dept members if unclaimed                                                   | no                       |
| `MACHINE_INSPECTION_OVERDUE`                                       | OVERDUE reminder fires                      | assignee + plan owner                                                                                     | yes (first overdue only) |
| `MACHINE_INSPECTION_ESCALATED`                                     | escalation threshold / ESCALATED_UNASSIGNED | escalation recipient rule principals (PI/PD in scope)                                                     | yes                      |
| `MACHINE_INSPECTION_REPORT_SUBMITTED`                              | submission frozen                           | reviewer audience: REVIEW-effective principals in scope + plan owner                                      | no                       |
| `MACHINE_INSPECTION_REPORT_RETURNED`                               | reviewer returns                            | inspector + lead                                                                                          | yes                      |
| `MACHINE_INSPECTION_REPORT_ACCEPTED`                               | reviewer accepts                            | inspector + plan owner                                                                                    | no                       |
| `MACHINE_DAMAGE_CRITICAL`                                          | critical damage defect created              | PI/PD in scope + HOLD_APPLY holders + plan owner                                                          | yes                      |
| `MACHINE_SAFETY_HOLD_APPLIED`                                      | hold created (auto or manual)               | PI/PD in scope + machinery lead audience                                                                  | yes                      |
| `MACHINE_SAFETY_HOLD_RELEASED`                                     | hold released                               | requester + PI/PD in scope                                                                                | no                       |
| `MACHINE_GARAGE_PLACED` / `MACHINE_GARAGE_RELEASED`                | placement open/close                        | plan owner + PI/PD in scope                                                                               | no                       |
| `MACHINE_REPAIR_EVIDENCE_SUBMITTED`                                | repair evidence on episode                  | hold-release authority audience                                                                           | no                       |
| `MACHINE_RTS_REQUESTED` / `MACHINE_RTS_DECIDED`                    | return-to-service flow                      | deciders / requester respectively                                                                         | decided: yes             |
| `MACHINE_EXTERNAL_EXAM_EXPIRING` / `MACHINE_EXTERNAL_EXAM_EXPIRED` | expiry monitor pass                         | PI/PD in scope + machinery document audience                                                              | expired: yes             |
| `MACHINE_INSPECTION_TASK_CANCELLED`                                | task cancelled (transfer/retire/plan)       | current assignee                                                                                          | no                       |

Payload rules (following existing precedent): ids, codes, statuses, machine code/name only —
never answer content, financial values, document content, or free-text remarks in payloads.
Deep links: `appPath` per event — e.g. `/machines/{machineId}/inspections/tasks/{taskId}`,
`/machines/{machineId}/health-reports/{reportId}` — mobile route equivalents documented in §9.

### 8.3 Dedup / cancellation / supersession

- `eventKey` format: `evt:{aggregate}:{type}:{occurrence-or-row-id}` — structurally unique; retries
  cannot double-notify.
- Reminder supersession (§3.5): SUPERSEDED reminder rows never emit; fire-time revalidation of task
  state is the second line.
- Department fan-out notifications dedupe per principal: a member eligible through two overlapping
  grant paths receives one row.
- Users see only their own notifications — existing inbox scoping, unchanged; cross-scope probe
  tests included in the test plan.

---

## Part 9 — API and mobile flow specification

Convention: all routes under `/api/v1`, `x-company-id` header, TypeBox-validated, `strictBody`
unknown-key rejection, keyset pagination (`cursor`, `limit` default 25 max 100), errors stable
`{ error: { code, message } }`. API permission (scope target) and operation key are independent
layers and listed separately per route. **Assignment never exposes review/release/company-wide
authority** — authority rows below are complete.

### 9.1 Route matrix — plans & configuration (admin panel: PI/PD/machinery admin)

| Method + route                                               | API permission           | Operation key                             | Notes                                                        |
| ------------------------------------------------------------ | ------------------------ | ----------------------------------------- | ------------------------------------------------------------ |
| POST /machinery/inspection-plans                             | machinery write in scope | `MACHINERY_INSPECTION_SCHEDULE_CONFIGURE` | body = full plan (§3.1); idempotencyKey; 201 + plan          |
| GET /machinery/inspection-plans                              | machinery read in scope  | `MACHINERY_INSPECTION_VIEW`               | filters: status/purpose/siteId; keyset; read-boundary scoped |
| GET /machinery/inspection-plans/:id                          | same                     | same                                      | includes materialization stats                               |
| PATCH /machinery/inspection-plans/:id                        | machinery write          | `MACHINERY_INSPECTION_SCHEDULE_CONFIGURE` | DRAFT/ACTIVE edits, expectedVersion; never rewrites tasks    |
| POST /machinery/inspection-plans/:id/activate /pause /retire | machinery write          | same                                      | each `{expectedVersion, reason?}`; audited                   |
| GET /machinery/inspection-plans/:id/occurrences              | read                     | `MACHINERY_INSPECTION_VIEW`               | occurrence rows incl. skipped/superseded truth               |

### 9.2 Tasks — inbox, claim, execution (mobile + admin)

| Method + route                         | API permission           | Operation key                                             | Notes                                                                                                                    |
| -------------------------------------- | ------------------------ | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| GET /inspection-tasks/my               | authed employee          | `MACHINERY_INSPECTION_CONDUCT` (any backing dept)         | personal inbox: assigned/claimed/in-progress; filters status/due; keyset                                                 |
| GET /inspection-tasks/department-inbox | authed employee          | `MACHINERY_INSPECTION_CONDUCT` at that dept               | claimable OPEN tasks for caller's eligible departments only — server derives departments, client cannot enumerate others |
| GET /inspection-tasks/:id              | scope-read               | `MACHINERY_INSPECTION_VIEW` or assignee                   | cross-scope 404                                                                                                          |
| POST /inspection-tasks/:id/claim       | authed employee          | `MACHINERY_INSPECTION_CONDUCT` + eligibility revalidation | `{expectedVersion}`; exactly-one-winner; 409 `TASK_ALREADY_CLAIMED`                                                      |
| POST /inspection-tasks/:id/assign      | machinery write in scope | `MACHINERY_INSPECTION_ASSIGN`                             | `{mode, leadEmployeeId?, contributorEmployeeIds?, employeeId?, reason≥10}`; append-only history                          |
| POST /inspection-tasks/:id/start       | assignee                 | `MACHINERY_INSPECTION_CONDUCT` revalidated                | creates/attaches report shell IN_PROGRESS + pins resolution NOW (§4.1)                                                   |
| POST /inspection-tasks/:id/reassign    | write in scope           | `MACHINERY_INSPECTION_ASSIGN`                             | mandatory reason; preserves attributed draft truth                                                                       |
| GET /inspection-tasks/:id/history      | scope-read               | `MACHINERY_INSPECTION_VIEW`                               | append-only event chain                                                                                                  |

### 9.3 Report drafting, evidence, submission (mobile-first)

| Method + route                                              | API permission  | Operation key                                                | Notes                                                                                                                                                               |
| ----------------------------------------------------------- | --------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET /machines/:machineId/health-reports/:reportId           | scope-read      | `MACHINERY_INSPECTION_VIEW` / REPORT_VIEW                    | includes current revision + pins                                                                                                                                    |
| PUT /machines/:machineId/health-reports/:reportId/draft     | assignee        | `MACHINERY_INSPECTION_CONDUCT`                               | `{expectedVersion, answers[], meterReadings?, fuelObservation?, generalCondition?}` — partial-save semantics per answer batch; per-item `answeredBy` server-stamped |
| POST /machines/:machineId/health-reports/:reportId/evidence | assignee        | `MACHINERY_INSPECTION_CONDUCT`                               | multipart or document-id attach; item-scoped; quarantine rules reused                                                                                               |
| POST /machines/:machineId/health-reports/:reportId/submit   | assignee (lead) | `MACHINERY_INSPECTION_SUBMIT`                                | `{expectedVersion, declarationText}`; server freezes immutable revision; critical-fail holds atomic; idempotencyKey                                                 |
| POST /machines/:machineId/health-reports/:reportId/review   | scope-write     | `MACHINERY_INSPECTION_REVIEW` (+APPROVE for accept decision) | `{revision, decision, notes≥10}` — binds exact revision+contentHash; stale revision → 409 `REVIEW_STALE_REVISION`; self-review 403 `SELF_REVIEW_PROHIBITED`         |
| POST /machines/:machineId/health-reports/:reportId/resubmit | assignee        | `MACHINERY_INSPECTION_SUBMIT`                                | new immutable revision; prior preserved                                                                                                                             |
| GET /machines/:machineId/health-reports                     | scope-read      | `MACHINERY_INSPECTION_VIEW`                                  | keyset; filters purpose/status/date range                                                                                                                           |

Draft-saving honesty: drafts are server-persisted per save call (online). Offline client behavior in §9.5.

### 9.4 Damage / holds / garage / RTS / external examinations

| Method + route                                        | API permission  | Operation key                                      | Notes                                                                              |
| ----------------------------------------------------- | --------------- | -------------------------------------------------- | ---------------------------------------------------------------------------------- |
| POST /machines/:id/damage-reports                     | authed in scope | `MACHINERY_DEFECT_REPORT`                          | `{severity, description, immediateAction?, applyHold?}` + evidence; idempotencyKey |
| GET /machines/:id/damage-reports                      | scope-read      | `MACHINERY_INSPECTION_VIEW`                        | + defect status filters                                                            |
| POST /machines/:id/damage-reports/:drId/rectification | assigned staff  | `MACHINERY_DEFECT_RECTIFICATION_SUBMIT`            | evidence + notes                                                                   |
| POST /machines/:id/holds                              | in scope        | `MACHINERY_SAFETY_HOLD_APPLY`                      | manual hold, reason mandatory                                                      |
| GET /machines/:id/holds                               | scope-read      | `MACHINERY_INSPECTION_VIEW`                        | active + history                                                                   |
| POST /machines/:id/holds/:holdId/release-request      | in scope        | `MACHINERY_SAFETY_HOLD_RELEASE`                    | evidence + reason; creates pending release                                         |
| POST /machines/:id/holds/:holdId/release-decide       | in scope        | `MACHINERY_SAFETY_HOLD_RELEASE`                    | countersign — decider ≠ requester, hard-denied                                     |
| POST /machines/:id/placements /placements/:pid/close  | in scope        | NEW `MACHINERY_PLACEMENT_RECORD` (or decision D-4) | garage/workshop open/close                                                         |
| POST /machines/:id/return-to-service/requests /decide | in scope        | `MACHINERY_RETURN_TO_SERVICE_AUTHORIZE` (decide)   | full gate evaluation §5.5                                                          |
| POST /machines/:id/external-examinations              | in scope        | NEW `MACHINERY_EXTERNAL_EXAM_RECORD`               | examiner identity mandatory by schema                                              |
| POST /machines/:id/external-examinations/:eid/verify  | in scope        | NEW `MACHINERY_EXTERNAL_EXAM_VERIFY`               | verifier ≠ submitter; REJECTED with notes allowed                                  |
| GET /machines/:id/external-examinations               | scope-read      | `MACHINERY_INSPECTION_VIEW`                        | includes verification state                                                        |
| GET /machines/:id/readiness                           | scope-read      | `MACHINERY_INSPECTION_VIEW`                        | derived readiness contract §5.6                                                    |
| GET /machinery/dashboards/inspections                 | in scope        | `MACHINERY_INSPECTION_REPORT_VIEW`                 | PI/PD: pending/overdue/defects/holds per site, boundary-scoped, aggregated in SQL  |
| GET /machines/:id/health-history                      | scope-read      | `MACHINERY_INSPECTION_REPORT_VIEW`                 | consolidated timeline: reports, holds, placements, defects, exams                  |

### 9.5 Offline draft / evidence behavior — honestly scoped

- **Supported offline:** answer drafting and photo capture queued on device; retry-safe sync via
  the draft PUT (idempotent per `{reportId, itemKey}` upsert semantics client-keyed) — reconnect
  replays in order; server accepts last-write-per-item only while the report is pre-submission and
  stamps `answeredByEmployeeId` per item server-side.
- **Never offline:** submission finalization, review decisions, hold apply/release,
  return-to-service decisions — all require server validation at execution time. The client must
  not present these as completed until the server confirms. No claim is made beyond this design.
- Evidence upload: document pipeline reuse — resumable/retryable by document id, quarantine scan
  before AVAILABLE; a submission referencing non-AVAILABLE evidence is rejected with the exact
  document ids.

### 9.6 Operation keys — reuse vs new

**Reused unchanged (already catalogued):** all §9.1–9.4 keys except the three below.
**New keys required (justified):**

1. `MACHINERY_PLACEMENT_RECORD` — no existing key covers garage/workshop placement recording
   (alternative decision D-4: reuse `MACHINERY_INSPECTION_SCHEDULE` — rejected as semantically
   dishonest; placement is not scheduling).
2. `MACHINERY_EXTERNAL_EXAM_RECORD` / 3. `MACHINERY_EXTERNAL_EXAM_VERIFY` — recording and
   independent verification of third-party examination evidence; no existing key covers either,
   and verification MUST be a separate key from recording.
   Bundle seeding: additive migration appends the three keys to the current bundle version with a new
   bundle version row (existing versioned-bundle mechanism) — existing department bundles unchanged
   until an admin upgrades them, exactly as the machinery bundle mechanism already specifies.

---

## Part 10 — Implementation stages and verification

Dependency rule: **no release path ships before its safety prerequisites.** RTS depends on holds;
holds depend on reports; therefore B1 (reports/damage/holds) precedes everything customer-facing
that depends on them. Scheduling (B2) accelerates work generation but manual/task-triggered
inspections must work first. External-exam gating (B3) completes the clearance chain.

### Stage B1 — Assignment, inspection execution, evidence, review, damage, holds

**Scope:** entities MachineInspectionTask, assignment snapshots/events, MachineHealthReport(+Revision/Review),
MachineDamageReport, MachineSafetyHold, manual task creation (no recurring scheduler yet — PI/PD
creates single tasks/ONCE plans), claim/assign/reassign, use-time revalidation, departure sweep
(pass inside the existing worker infrastructure or a simple interval — full scheduler in B2),
readiness v1 (register + holds only), notifications subset (assignment/claim/submit/review/damage/hold),
initial-receipt trigger on registration acceptance.

**Migrations:** one additive migration; new tables + sequences; zero changes to existing table semantics.
**Reused services:** Phase A resolver (single entry), operation evaluator, notification outbox,
document pipeline, audit helper, sequence service.
**Routes:** §9.2, §9.3, §9.4 damage+holds rows, manual `POST /machinery/inspection-tasks` (ONCE),
readiness endpoint.
**Acceptance criteria:** all B1 tests green; an inspector can be assigned/claim/inspect/submit/
be-reviewed end-to-end through real authenticated HTTP; critical fail atomically holds; multiple
holds independent; release requires countersign; departure returns task to inbox.

### Stage B2 — Scheduling, recurring generation, reminders, escalation

**Scope:** MachineInspectionPlan/Occurrence/Reminder, scheduler+reminder BullMQ workers, plan
lifecycle, materialization with skip semantics, overdue sweep, ESCALATED_UNASSIGNED, escalation
notifications, PI/PD dashboard aggregation.
**Dependencies:** B1 tasks/reports must exist (fan-out target).
**Acceptance criteria:** timezone/DST tests, exactly-once fan-out under retries and parallel
workers, bounded catch-up, no backlog avalanche, superseded reminders never fire, pause/resume
honest gaps, transferred/retired/garaged machine handling per §3.4.

### Stage B3 — External examination, controlled return-to-service, consolidated reporting

**Scope:** MachineExternalExamination + verification, readiness v2 (documents + external exams +
inspection currency), placements (if deferred from B1), RTS request/decide with full gate,
health-history consolidated endpoint, expiry monitor pass in worker.
**Dependencies:** B1 holds + reports; B2 not strictly required (can ship B3 before B2 if business
prioritizes clearance control — ordering flexible, prerequisites are not).
**Acceptance criteria:** unverified/expired/mismatched exams never count as clearance; verifier ≠
submitter enforced; RTS gate evaluates all inputs atomically with snapshot; readiness honestly
reports UNKNOWN_CONFIGURATION_GAP.

### 10.1 Test plan (mapped to mandated coverage)

| Mandated area            | Test (integration unless noted, fresh erp_test, real PG+Redis)                                                                                                                                                |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| tenant isolation         | cross-company probe on every list/detail route → 404/empty; second-company fixtures                                                                                                                           |
| site isolation           | sibling-site/other-project read + write probes on tasks, reports, holds, plans                                                                                                                                |
| authorization revocation | grant revoked mid-flow → next action rejected; membership ended → task returns to inbox; leadership loss for PI boundaries                                                                                    |
| claim races              | N parallel claim requests on one task: exactly one 200, rest 409; DB shows exactly one claimant                                                                                                               |
| immutable snapshots      | edit template after task start → report resolution unchanged; pinned version ids exact; override approval after materialization doesn't mutate in-flight                                                      |
| stale reviews            | review revision 1 → resubmit revision 2 → accept with revision 1 hash → 409                                                                                                                                   |
| duplicate submission     | same idempotencyKey twice → one report; double-submit concurrent → exactly one wins                                                                                                                           |
| critical holds           | critical FAIL submission atomically creates defect+hold in one transaction (kill-on-failure test: partial state impossible)                                                                                   |
| multiple holds           | two independent holds; releasing one leaves the other active; readiness still NOT_READY                                                                                                                       |
| independent release      | requester == decider → hard denial; missing follow-up inspection → release blocked                                                                                                                            |
| rented fuel observations | UNKNOWN never zero; percentage→litres conversion rejected without verified capacity; method exclusivity enforced                                                                                              |
| external report validity | expired/unverified/rejected/superseded never satisfy readiness; upload ≠ verification                                                                                                                         |
| worker retries           | kill worker mid-materialization → rerun produces zero duplicates (DB constraints); reminder rows fire once                                                                                                    |
| notification isolation   | user inbox shows only own; cross-scope recipient re-resolution drops ineligible recipients                                                                                                                    |
| real authenticated HTTP  | full journeys through buildApp() with real JWT login: assign→claim→inspect→submit→review; damage→hold→release; RTS gate                                                                                       |
| unit                     | plan-schedule arithmetic (DST spring/fall, nonexistent/repeated local times), occurrence computation, answer-validation rules, readiness derivation matrix, fuel-validation rules, reminder-offset validation |
| openapi parity           | new routes registered in the openapi surface test                                                                                                                                                             |

### 10.2 State diagrams (consolidated)

Task — §2.4. Report: `IN_PROGRESS → SUBMITTED → ACCEPTED | RETURNED(→ correction → resubmit as
new revision) | REINSPECTION_REQUIRED | VOID`. Hold: `ACTIVE → RELEASED` (one-way, countersigned).
Placement: open → closed. Occurrence: `PENDING → MATERIALIZED | SUPERSEDED | CANCELLED`.
Plan: `DRAFT → ACTIVE ⇄ PAUSED → RETIRED`. External exam verification:
`UNVERIFIED → VERIFIED | REJECTED` (+ supersession chain).

### 10.3 Source-backed requirement matrix

| Requirement                                                                                    | Driver classification                                              | Source                                                                                                                             |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| external examination of lifting equipment as company requirement w/ configurable applicability | **company policy**                                                 | this brief §7 — implemented as configurable requirement kind                                                                       |
| competent-person examination regimes (test before first use, after repair/erection, periodic)  | **transitional/state-dependent law** — verify per operating state  | BOCW Central Rules 1998 r.55-56 (superseded at centre 8 May 2026); state OSH/BOCW-successor rules — per-state verification pending |
| enabling power for future central construction-machinery examination rules                     | law (dormant)                                                      | OSH Code 2020 Second Schedule item 56                                                                                              |
| daily pre-use operator checks; weekly independent checks                                       | manufacturer/industry practice                                     | CPA mobile-crane daily/weekly template; Wolffkran tower-crane sheets; IPAF MEWP pre-use — SUGGESTED_DRAFT, company validates       |
| age-keyed boom inspection intervals                                                            | manufacturer requirement per model                                 | Putzmeister §12 — model-overlay configuration, never globalized                                                                    |
| MEWP wind limits                                                                               | manufacturer manual per model                                      | IPAF pre-use — measurement/observation items, no invented numbers                                                                  |
| fuel observation honesty (unknown ≠ zero)                                                      | company policy                                                     | this brief §6                                                                                                                      |
| RC/fitness/insurance/PUC for road-going vehicles                                               | law — stable (MV Act/CMVR unaffected by labour-code consolidation) | CMVR 1989                                                                                                                          |

### 10.4 Genuinely unresolved policy decisions (input needed)

- **D-1:** initial-inspection rollout mode for existing fleet — default grandfather-with-advisory (a) vs backfill tasks (b)? Per-company config proposed; confirm default.
- **D-2:** may a single employee hold both CONDUCT and REVIEW for the same department (different reports), or is review restricted to a disjoint reviewer pool by policy? (Self-review is hard-denied either way; this is about pool separation.)
- **D-3:** critical damage observed but reporter lacks HOLD_APPLY — auto-apply anyway on CRITICAL severity (conservative) or escalate-only (current proposal)? Proposal: escalate-only with immediate notification; confirm.
- **D-4:** confirm the new `MACHINERY_PLACEMENT_RECORD` key vs alternative reuse.
- **D-5:** overdue-task ceiling — after N days unclaimed, should tasks auto-cancel with a FINAL missed-inspection record, or persist indefinitely? Proposal: persist + escalate (never silently cancel safety work); confirm.
- **D-6:** per-state statutory examination applicability — who supplies the verified per-state rule matrix for the starter configuration (compliance team input needed); until then the requirement is company-policy-labelled everywhere.

---

**End of read-only plan. No implementation, migration, seeding, deployment, commit, or modification
of existing files has been performed. Await review before any Phase B implementation begins.**
