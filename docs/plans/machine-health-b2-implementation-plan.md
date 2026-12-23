# Machine Health B2 — Recurring Scheduling, Durable Reminders, Escalation

**Status: B2-1 (configuration + preview), B2-2 (occurrence generation + task fan-out, acceptance-hardened), and B2-3 (durable reminders, overdue cadence, escalation — atomically created at fan-out, exactly-once dispatch, no-burst downtime policy, terminal suppression) IMPLEMENTED and integration-verified. B3 (external examinations, controlled hold release, return-to-service gates, derived readiness, expiry monitoring, machine health history) IMPLEMENTED through the operational backend per the Phase B plan — see PHASE 6E of the admin API guide. B2-4/B2-5 (dashboards, analytics) deliberately excluded.**

This plan is grounded in the **actual shipped B1 implementation**, not the original Phase B plan
text. Where the original plan (`machine-health-phase-b-plan.md`) and shipped B1 differ, the shipped
code wins and this document says so explicitly. B1 is not redesigned anywhere in this document.

> ## Correction record — decided policy + B2-1 corrections (supersedes conflicting text below)
>
> **Decided policy (all five open decisions resolved):**
>
> 1. **Overdue tasks persist.** Overdue work remains outstanding until completed or explicitly
>    cancelled by an authorized action. Reminder counts are bounded; task lifetime is never tied
>    to reminder count. No auto-cancellation, ever.
> 2. **Mandatory calendar intervals are hard constraints.** Schedules whose maximum gap between
>    consecutive inspections exceeds an applicable mandatory calendar interval are REJECTED at
>    write, at activation, and at relevant edits. There is **no** `acknowledgeInsufficientFrequency`
>    bypass — that concept is removed. Only requirements on PUBLISHED templates count as
>    mandatory; draft/library cadences are suggestions and never mandatory. Meter-driven
>    (`intervalHours`), trigger-driven, and age-band requirements are reported as explicitly
>    unsupported-by-calendar on plan readback/preview/occurrences — a calendar plan never claims
>    to satisfy them.
> 3. **Timezone changes are versioned, forward-only edits.** Existing occurrences keep their
>    resolved instants; future materialization uses the new timezone through the replacement
>    lineage below.
> 4. **ONCE is kept** alongside B1 manual task creation.
> 5. **Meter-driven, age-band-driven, and equipment-event generation remain outside B2.** B1
>    initial-receipt triggering is unchanged.
>
> **B2-1 corrections to the original design text:**
>
> - **C-1 Scope model.** One plan = one explicitly selected site (`siteId` input; `projectId`
>   derived server-side from the site). PI/PD project authority may cover child sites, but every
>   selected site is independently authorized. No cross-site plans exist; a project-level UI
>   manages multiple single-site plans. Nothing silently applies one timezone or department
>   assignment across unrelated sites. The `scopeType` column and multi-site rejection logic in
>   the original text are removed.
> - **C-2 `includeFutureMachines=false` is a recorded initial selection.** For CATEGORY/ALL_IN_SITE
>   modes with `includeFutureMachines=false`, the concrete machine set is resolved and recorded in
>   the plan revision snapshot (`frozenMachineIds`) at activation/edit time — future materialization
>   uses exactly that set (minus retired/transferred-out), never re-evaluates membership. Only
>   `includeFutureMachines=true` re-evaluates per materialization.
> - **C-3 Empty selection honesty.** MACHINE_LIST requires ≥1 machine. CATEGORY/ALL_IN_SITE with
>   `includeFutureMachines=true` may activate empty — `selectionEmpty: true` is surfaced on reads
>   and preview. `includeFutureMachines=false` resolving empty is rejected at activation
>   (`PLAN_SELECTION_EMPTY_PERMANENT`) — a permanently empty frozen selection is never useful work.
> - **C-4 Immutable plan revisions.** `MachineInspectionPlanRevision` rows are the durable
>   configuration history: revision number, full immutable snapshot (site/timezone, selection rule
>   - frozen ids, purpose, calendar, assignment, due/deadline, reminder/escalation, effectiveFrom),
>     author, timestamp. Occurrences pin `planRevisionId` — every future occurrence identifies exactly
>     which configuration created it. No checklist content is ever pinned on plans or occurrences;
>     B1's resolution-at-startTask is unchanged.
> - **C-5 Occurrence identity is logical-cycle lineage, not generation scoping.** The intended
>   obligation is `(planId, occurrenceDate)` — the site-local cycle date, which is timezone-independent
>   because weekday/date arithmetic is always performed in the plan's own timezone. Schema:
>   `@@unique([planId, occurrenceDate, lineageNo])` plus a partial unique index (raw SQL in the
>   migration) guaranteeing **at most one live (PENDING/MATERIALIZED) row per (planId,
>   occurrenceDate)**. Retry of the same materialization collides on lineageNo=0 and is a no-op.
>   Replacement of an eligible untouched occurrence is a transactional supersede-and-insert with
>   `lineageNo = prior + 1` and `replacesOccurrenceId` set — supersession records its replacement.
>   The plan's `materializedThroughDate` high-water mark is forward-only and never rewinds across
>   edits, so edits cannot regenerate cycles. Timezone edits produce replacement-lineage rows for
>   the same logical dates with corrected UTC instants — never duplicate obligations.
> - **C-6 Deadline policy.** `completionDeadlineMinutes` is local minutes since midnight of the
>   occurrence date; when it is **less than** `dueTimeMinutes` the deadline falls on the **next
>   local day** (explicit next-day policy). Equality with the due time is rejected. Total span is
>   bounded to ≤ 24h after the due instant.
> - **C-7 Preview.** `GET /machinery/inspection-plans/:id/preview?count=N` returns fully resolved
>   local+UTC due/deadline/reminder instants, the governing `planRevisionId`, DST adjustment markers
>   (gap-shifted/fold-first), warnings, and configuration gaps — with zero side effects (no tasks,
>   occurrences, reminders, or notifications are ever created). Calendar arithmetic is civil-date
>   iteration, never fixed 24h addition. Maximum-gap mandatory-interval validation runs in preview
>   exactly as at activation.
> - **C-8 Shared timezone helpers.** `src/common/zoned-time.ts` holds the probing core. TVT keeps
>   its exact strict rejection behavior (gap/fold = validation error, identical error surface —
>   regression-proven). Recurring plans use the explicit policy: nonexistent local time shifts
>   forward to the first valid instant; ambiguous local time resolves to the first of the two
>   instants; every adjustment is recorded on the occurrence/preview output.
>
> **B2-1 milestone honesty:** B2-1 ships configuration, lifecycle, revision history, and preview
> ONLY. No materialization worker runs; activation does not produce tasks; no reminders fire. API
> responses carry `executionCapability: "CONFIGURATION_ONLY"` until B2-2 lands. Nothing in B2-1
> claims scheduled work is generated.
>
> **Corrected later-worker contracts (binding for B2-2+, documented now):**
>
> - **W-1** Reminder dispatch state and the corresponding OutboxEvent commit atomically in one
>   transaction — a reminder row is never marked SENT without its durable event existing.
> - **W-2** Dispatch is not delivery: email/websocket outcomes remain separate durable pipelines;
>   an SMTP or realtime failure never mutates reminder or inspection state.
> - **W-3** ESCALATED_UNASSIGNED tasks remain fully eligible for overdue reminders and escalation —
>   escalation is not terminal for notification cadence.
> - **W-4** Returned reports (task RETURNED during correction) reactivate the reminder cadence:
>   remaining un-fired overdue rows resume firing; no new rows are created beyond maxCount.
> - **W-5** An old open task never counts as completion of later cycles: per-purpose open tasks
>   suppress duplicate fan-out (recorded `OPEN_TASK_EXISTS`) but each occurrence row is its own
>   missed/completed truth, and the overdue original keeps its own escalation independently.
> - **W-6** Missed-cycle recording and catch-up are bounded and resumable after arbitrarily long
>   downtime: computation is driven by the forward-only high-water mark plus the catchup window —
>   a year of downtime materializes at most the window, with older cycles recorded as
>   beyond-window misses in a single bounded pass.
> - **W-7** Pause intervals are distinguishable from worker downtime: pausing writes an audited
>   plan event and no occurrence rows accrue; downtime simply delays materialization. Catch-up
>   never backfills a paused interval beyond the standard window, and the gap is attributed to the
>   pause, not the worker.
> - **W-8** Machine transfers never silently cancel started work: OPEN/unclaimed tasks cancel with
>   reason `MACHINE_TRANSFERRED`; tasks with a claimant, draft answers, or submissions are never
>   cancelled by transfer handling — the obligation transfers to explicit human disposition.
> - **W-9** Strengthened mandatory templates surface plan noncompliance at materialization time in
>   the occurrence's `unsupportedRequirementSummaryJson` / noncompliance markers — never silently
>   claimed adequate; the plan row itself is not retroactively invalidated.
>
> Where the text below conflicts with this record, **this record wins**.

---

## Part 0 — Verified baseline for B2 (inspected, not inferred)

### 0.1 What B1 actually shipped that B2 builds on

| Asset                       | Verified fact (file:line evidence class)                                                                                                                                                                                                                                                                                                                                                                | B2 consequence                                                                                                                                                                                                                                                                       |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `MachineInspectionTask`     | Already carries `purpose`, `dueAt`, `deadlineAt`, `instructions`, `assignmentMode` (DEPARTMENT/EMPLOYEE/EMPLOYEE_SET), `assignedDepartmentId`, `reviewerPrincipalId`, `configurationGap`, `idempotencyKey` unique per company, status enum `OPEN/ASSIGNED/IN_PROGRESS/AWAITING_REVIEW/RETURNED/COMPLETED/ESCALATED_UNASSIGNED/CANCELLED`, origin enum `MANUAL/INITIAL_RECEIPT`                          | B2 extends additively: new origin `SCHEDULED`, new nullable `occurrenceId` FK. No semantic change to any existing column.                                                                                                                                                            |
| Task members                | `MachineInspectionTaskMember` rows (LEAD/CONTRIBUTOR, active flag, unassignedAt) — the assignment snapshot is per-task already                                                                                                                                                                                                                                                                          | Plan assignment rules are **materialized** into the same member/mode/department columns at fan-out. No new assignment model on tasks.                                                                                                                                                |
| Claim/start/reassign        | Exactly-one-winner guarded updates; reassign requires re-`startTask` after claiming (hardened submit transition); adoption flow with `adoptItemKeys`                                                                                                                                                                                                                                                    | B2 tasks enter the identical flows unchanged — a scheduled task is indistinguishable from a manual one after creation.                                                                                                                                                               |
| Checklist pinning point     | **Resolution is pinned at `startTask`** (`resolutionJson`/`templatePinsJson`/`resolvedAt` frozen when the report shell is created — service.ts ~1118-1145), NOT at task creation                                                                                                                                                                                                                        | Occurrences and plans never pin resolutions. Template edits after task creation but before start legitimately apply; after start, never. B2 preserves this exactly.                                                                                                                  |
| `MachineInspectionSettings` | Per-company row: `initialReceiptDepartmentId`, `initialReceiptRoutingMode`, `initialReceiptScanSince`, `reconcileCursor`, versioned                                                                                                                                                                                                                                                                     | B2 extends with scheduler company config (lookahead, catch-up window) — additive nullable columns, same settings API surface.                                                                                                                                                        |
| Reconciliation worker       | `MachineInspectionWorker` (BullMQ queue `machine-inspection-sweep`, 2-min repeat, per-company loop, concurrency 1) driving `reconcileSweep` (cursor-fair bounded walk, guarded transitions) + `reconcileInitialReceipts`                                                                                                                                                                                | B2 adds scheduler/reminder passes as **separate repeatable jobs in a new worker class in the same module**, sharing the enablement rule (`NOTIFICATIONS_WORKER` on/auto) and the business-logic-in-service rule.                                                                     |
| ESCALATED_UNASSIGNED        | Already a real state entered by the sweep for deadline-passed OPEN tasks; `MACHINE_INSPECTION_ESCALATED` event exists                                                                                                                                                                                                                                                                                   | B2 overdue/escalation cadence builds on this exact machinery instead of inventing a parallel one.                                                                                                                                                                                    |
| Notification pipeline       | Outbox (`eventKey` unique per company, lease/attempts/nextAttemptAt exponential backoff, dead-letter), per-recipient inbox dedupe `@@unique(companyId, recipientPrincipalId, eventKey)`, durable `NotificationEmailDelivery` rows (verified-address gate, SKIPPED never sent), delivery-time access revalidators registered per aggregate type, realtime publish = hint with unpublished-sweep recovery | Reminder firing is modeled as outbox emission at fire time — the pipeline itself needs **zero changes**. New aggregate types (`MACHINE_INSPECTION_PLAN` if needed) register revalidators resolving to the machine read-authority chain exactly like the five existing B1 aggregates. |
| Scoped authorization        | `assertWrite` = API permission at `siteTarget` **plus** independent operation key evaluation at the machine's backing department, attribution-strict, expiry-aware; PI/PD authority derives from leadership coverage + scoped grants; performing-department scope-coverage validation at write time (a Site-B machine never routes into a Site-A department)                                            | Plan write authorization reuses the same two layers per machine in the selection; plan scope is derived from machines, never client-supplied.                                                                                                                                        |
| Timezone chain              | `Company.timezone` → `Project.timezone` → `Site.timezone` (IANA-validated, nullable inherit); TVT sessions snapshot `timezone` + `startMinutes` (local minutes since midnight) at creation — proven precedent                                                                                                                                                                                           | Plans snapshot the resolved site timezone at creation; edits are versioned forward-only changes.                                                                                                                                                                                     |
| TZ arithmetic               | `src/modules/tvt/zoned-time.ts` — Intl-based IANA validation, UTC probing with ±24h offset collection, exact gap/fold detection, `localDateFor`/`nextLocalDate` helpers. **No luxon/date-fns dependency exists in the repo.**                                                                                                                                                                           | B2 generalizes this into `src/common/zoned-time.ts` adding the deterministic recurrence-resolution policy (§3.3). **No new dependency is introduced** — the proven probing arithmetic is sufficient and auditable.                                                                   |
| TVT materializer            | `materializeDueSessions` — per-schedule daily fan-out deduped by `@@unique(scheduleId, businessDate)`, roster freshly re-materialized per day, effective-date bounds                                                                                                                                                                                                                                    | Direct precedent for occurrence materialization; B2 generalizes to multi-weekday/custom-interval calendars with a lookahead horizon and per-machine fan-out.                                                                                                                         |
| Phase A recurrence          | `validateRecurrence` (health/weakening.ts): `intervalDays`/`intervalHours`/`triggers`(6 kinds)/`ageBands` — includes **meter-based** (intervalHours = operating hours), **trigger-based** (COMMISSIONING/REPAIR_COMPLETED/RELOCATION), and age-band requirements                                                                                                                                        | The mandatory-interval honesty rules of §3.6 are derived directly from this vocabulary.                                                                                                                                                                                              |
| Placements/holds            | `MachinePlacement` (OPEN status, kinds GARAGE/WORKSHOP/OFFSITE, close is a separate action, never clears holds); `MachineSafetyHold` (multiple simultaneous ACTIVE, apply-only in B1)                                                                                                                                                                                                                   | Skip semantics of §3.5 read these exactly as-is.                                                                                                                                                                                                                                     |
| Operation catalogue         | `MACHINERY_INSPECTION_SCHEDULE_CONFIGURE`, `MACHINERY_INSPECTION_SCHEDULE`, `MACHINERY_NOTIFICATION_RULES_CONFIGURE`, `MACHINERY_ESCALATION_RULES_CONFIGURE` all already exist in the bundle                                                                                                                                                                                                            | **Zero new operation keys required for B2 core** — see §6.6 for the justification audit.                                                                                                                                                                                             |

### 0.2 Deliberate deviations from the original Phase B plan text

1. **No `MachineInspectionAssignment` entity.** The original plan sketched one; shipped B1 already
   snapshots assignment into task columns + member rows + append-only task events. B2 uses that.
2. **Task states are the shipped eight**, not the draft sketch — occurrence-cancelled work uses
   `CANCELLED` with a reason payload in the task event chain.
3. **Report pinning is at start** (see baseline). The original plan's `resolutionBaselineJson` on the
   plan is **rejected**: pinning earlier than start would weaken B1's exact-content guarantees
   without benefit, because resolution is deterministic given the machine+purpose at start time.
4. **ONCE plan kind exists** for API uniformity (a scheduled single occurrence), but it is explicitly
   sugar over the same occurrence pipeline — manual `POST /machinery/inspection/tasks` remains the
   B1 path and is not deprecated.

---

## Part 1 — The required user journey, mapped

PI/PD within their authorized project/sites configure a plan:

```
POST /api/v1/machinery/inspection-plans
```

Example — the mandated weekly journey, exactly as it will be written by the frontend:

```json
{
  "idempotencyKey": "pi-weekly-safety-siteA-2027-03",
  "name": "Weekly safety inspection — Site A",
  "purpose": "PERIODIC",
  "machineSelection": { "mode": "ALL_IN_SCOPE", "includeFutureMachines": true },
  "schedule": {
    "kind": "WEEKLY",
    "weekdays": ["MON"],
    "startDate": "2027-03-01",
    "endDate": null,
    "dueTimeMinutes": 540,
    "completionDeadlineMinutes": 1020
  },
  "assignmentRule": { "mode": "DEPARTMENT", "departmentId": "<safety-dept-id>" },
  "reminderPolicy": {
    "offsetsMinutes": [15],
    "overdueReminders": { "enabled": true, "intervalMinutes": 1440, "maxCount": 5 },
    "escalation": { "enabled": true, "afterMinutesOverdue": 120, "recipientRule": "PI_PD_IN_SCOPE" }
  }
}
```

Every Monday 09:00 site-local, inspect the site's machines; Safety department performs; eligible
staff reminded 15 minutes before; completion deadline 17:00 same day; overdue work escalates to
PI/PD in scope. The resulting tasks use the existing B1 claim/inspection/evidence/review/damage/
protective-hold flows **with zero modification** — a scheduled task after fan-out is the same row
shape a manual task is.

Scope derivation is server-side: the plan's `siteId`/`projectId` come from the machine selection
boundary (§2.2), never from the client.

---

## Part 2 — Data model (one additive migration)

```
MachineInspectionPlan {
  id, companyId,
  name String(200), purpose String(40),           — purpose enum-string reuse, INITIAL_RECEIPT forbidden (system-triggered)
  scopeType SITE|PROJECT,                         — derived from selection validation, server-stamped
  siteId?, projectId,                             — server-derived; SITE plans pin both
  machineSelectionJson,                           — {mode: MACHINE_LIST|CATEGORY|ALL_IN_SCOPE, machineIds?, categoryIds?, includeFutureMachines}
  scheduleJson,                                   — §3.1 exact shape + timezone snapshot inside
  assignmentRuleJson,                             — {mode, departmentId?|leadEmployeeId?+contributorEmployeeIds?|employeeId?} — same vocabulary as B1 createTask
  reminderPolicyJson,                             — §5.1 exact shape
  status DRAFT|ACTIVE|PAUSED|RETIRED,             — default DRAFT
  nextMaterializeAt DateTime?,                    — scheduler cursor, advanced transactionally
  materializedThroughDate String?,                — last site-local occurrence date generated (catch-up anchor)
  generation Int @default(0),                     — incremented on schedule-affecting edits; occurrence uniqueness input
  version, idempotencyKey unique-per-company, audit columns
  @@index([companyId, status, nextMaterializeAt]) — the scheduler polling index
  @@index([companyId, siteId, status])
}

MachineInspectionOccurrence {
  id, companyId, planId,
  occurrenceDate String(10),                      — site-local YYYY-MM-DD
  generation Int,                                 — plan generation at materialization
  dueAtUtc, deadlineAtUtc DateTime,               — resolved UTC instants, immutable
  machineCount Int,                               — fan-out truth
  status PENDING|MATERIALIZED|SUPERSEDED|CANCELLED,
  skipSummaryJson?,                               — {IN_GARAGE: n, SAFETY_HOLD: n, TRANSFERRED_OUT: n, RETIRED: n, OPEN_TASK_EXISTS: n} — recorded, never silent
  unsupportedRequirementSummaryJson?,             — §3.6 advisory truth
  createdAt
  @@unique([planId, occurrenceDate, generation])  — THE dedupe anchor
  @@index([companyId, planId, createdAt])
}

MachineInspectionReminder {
  id, companyId, taskId, occurrenceId,
  kind UPCOMING|DUE|OVERDUE|ESCALATION,
  scheduledForUtc DateTime,
  sequence Int,                                   — per-(task,kind) ordering for overdue repeats
  status PENDING|SENT|SUPERSEDED|CANCELLED,
  sentAt?, recipientRuleSnapshotJson,             — recipient RULE copy; recipients re-resolved at fire time
  eventKey String,                                — the exact outbox eventKey this row will emit — stable identity
  version Int, createdAt
  @@unique([companyId, eventKey])                 — one durable identity per reminder
  @@index([status, scheduledForUtc])              — the fire query
  @@index([companyId, taskId, status])
}
```

**Task linkage (additive):** `MachineInspectionTask.occurrenceId String? @db.Uuid` + index
`@@unique([occurrenceId, machineId])` — one task per machine per occurrence, structurally. Plus
`origin` enum gain `SCHEDULED` (additive enum value). Existing rows keep `occurrenceId = null`,
`origin` unchanged — zero backfill, zero rewrite.

**Settings extension (additive, nullable):** `schedulerLookaheadHours Int?` (default 24),
`catchupWindowDays Int?` (default 7, hard max 14 validated), `overdueSweepEnabled Boolean?` —
nulls mean documented defaults; no migration of behavior for existing companies.

### 2.1 Uniqueness across retries, concurrent workers, plan revisions

Three independent structural lines, strongest last:

1. **BullMQ jobId determinism** — materialization jobs are enqueued as
   `plan:{planId}:gen:{generation}` repeating every 60s; BullMQ dedupes same-id jobs.
2. **Occurrence unique `[planId, occurrenceDate, generation]`** — two workers computing the same
   occurrence race into exactly one insert; the loser gets a clean P2002 handled as a no-op.
3. **Task unique `[occurrenceId, machineId]`** — fan-out retry can never double-create; `createMany`
   with skipDuplicates plus per-row verification.

A plan edit that changes schedule/selection/assignment increments `generation`: future occurrences
materialize under the new identity. **The same intended calendar occurrence can never produce two
task sets**, because within one generation the date key is unique, and across generations the old
generation's occurrences are explicitly superseded or completed-first (§2.3). Editing does not
create a second task for an already-materialized occurrence because materialized rows are never
re-fanned-out — supersession is a row status, not a delete+recreate.

### 2.2 Snapshot semantics — what is frozen where

| Snapshot             | Frozen at                                                     | Content                                                                                                                        | Mutable after?                                                                                    |
| -------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| Plan working copy    | each versioned edit                                           | selection rule, schedule, assignment rule, reminder policy                                                                     | yes — via `expectedVersion` edits, forward-only                                                   |
| Occurrence           | materialization                                               | site-local date, UTC due/deadline instants, generation                                                                         | never — immutable row                                                                             |
| Machine selection    | **occurrence materialization** (not plan write)               | the concrete machine id set after exclusions/skips — recorded as the task rows themselves + `machineCount` + `skipSummaryJson` | never — tasks are the snapshot                                                                    |
| Assignment           | task fan-out                                                  | assignmentMode + assignedDepartmentId/member rows copied from the plan's rule **as validated at fan-out time**                 | reassignment appends new truth per B1 — snapshot is the initial state, history is the event chain |
| Reminder rows        | fan-out (UPCOMING/DUE) and overdue sweep (OVERDUE/ESCALATION) | recipient rule copy + fire instants                                                                                            | supersession only — never edited                                                                  |
| Checklist resolution | **task start** (unchanged B1 pinning point)                   | resolutionJson/templatePins                                                                                                    | never                                                                                             |

### 2.3 Lifecycle — activation, pause, resume, edit, retirement

```
DRAFT ──activate──▶ ACTIVE ⇄ PAUSED ──retire──▶ RETIRED (terminal)
```

- **activate**: validates the full plan (§3.1) against live reference data; sets
  `nextMaterializeAt = now` (immediate first pass); audited.
- **edit** (DRAFT or ACTIVE, `expectedVersion`): schedule/selection/assignment/reminder fields.
  Schedule-affecting edits increment `generation` and reset `nextMaterializeAt = now`.
  - **Never rewritten:** existing tasks (any state), existing reports, existing occurrence rows.
  - **Superseded:** PENDING reminder rows of unclaimed/open tasks generated under the old
    generation are marked SUPERSEDED in the same transaction when the assignment or timing they
    were derived from no longer matches — detail in §5.4. Future occurrences use the new
    generation. Occurrences materialized but whose tasks are ALL still unclaimed (OPEN, zero
    work recorded) may be superseded wholesale: tasks cancelled with reason `PLAN_REVISED`,
    occurrence SUPERSEDED, replacement occurrence materialized under the new generation for the
    same intended date — **this is the only supersede path** and it is explicit in the response
    payload. Any task with a claimant, draft answers, or submission is never touched.
- **pause**: materialization stops immediately (`nextMaterializeAt` nulled). Open tasks are
  untouched — pausing a plan never strands work in progress. No occurrence rows are created for
  the paused interval, and resume does **not** backfill the gap beyond the standard bounded
  catch-up window — no avalanche.
- **resume**: `nextMaterializeAt = now`; the catch-up rule of §3.4 applies with its cap.
- **retire** (`reason` mandatory ≥10 chars): no future materialization. Existing tasks proceed
  under B1 rules or are explicitly cancelled one audited action at a time by an authorized user —
  retirement itself cancels nothing silently. The plan remains readable forever.
- **rescheduling** is an edit of `scheduleJson` — there is no separate concept; the generation
  mechanism above is the whole story.

---

## Part 3 — Scheduling correctness

### 3.1 `scheduleJson` exact shape and validation

```json
{
  "kind": "ONCE | DAILY | WEEKLY | CUSTOM_INTERVAL",
  "intervalValue": 2, "intervalUnit": "WEEKS",   — CUSTOM_INTERVAL only; DAYS|WEEKS, 1..52
  "weekdays": ["MON","WED"],                      — WEEKLY only, non-empty unique subset; forbidden elsewhere
  "startDate": "2027-03-01",                      — site-local YYYY-MM-DD, mandatory
  "endDate": null,                                — nullable; ≥ startDate when present; ONCE forbids
  "dueTimeMinutes": 540,                          — 0..1439 local minutes — start of the work window
  "completionDeadlineMinutes": 1020,              — must be > dueTimeMinutes, may cross midnight (≤ dueTime+1439)
  "timezone": "Asia/Kolkata"                      — server-stamped from site resolution at plan creation; editable forward-only
}
```

strictBody rejection of unknown keys at any depth; cross-field contradictions rejected at write
(weekdays on DAILY, intervals on WEEKLY, endDate on ONCE, deadline before due, offsets empty
shapes). `intervalValue/intervalUnit` bounds reuse the Phase A positive-integer limits.

### 3.2 Occurrence computation

The occurrence calendar is pure date arithmetic in the pinned timezone:

- **DAILY**: every local date in [startDate, endDate].
- **WEEKLY**: local dates whose weekday ∈ weekdays.
- **CUSTOM_INTERVAL**: every `intervalValue` units from startDate forward.
- **ONCE**: startDate only.

The worker never computes "far future" — it materializes occurrences whose `dueAtUtc` falls inside
the lookahead horizon (`schedulerLookaheadHours`, default 24h) plus anything owed by bounded
catch-up (§3.4). `materializedThroughDate` on the plan is the high-water mark making each pass
incremental and restart-safe.

### 3.3 DST and timezone policy (deterministic, documented)

Storage is UTC everywhere; arithmetic is local-calendar in the pinned timezone using the
generalized `src/common/zoned-time.ts` (extracted from the proven TVT probing implementation —
no new dependency):

- **Nonexistent local time (spring-forward gap):** the occurrence resolves to the **first valid
  instant after the gap** (e.g. 02:30 nonexistent → 03:00 or whenever the clock lands). Documented
  on the occurrence row (`dueAtUtc` simply is the resolved instant; the resolution rule is a
  documented constant, not per-row data).
- **Ambiguous local time (fall-back fold):** the **first** of the two instants is used.
- Rationale: a recurring plan cannot skip or reject — safety work must surface deterministically.
  This differs deliberately from TVT's strict write-time rejection (one-off sessions can demand
  the user pick a valid time; a 09:00-every-Monday plan cannot be invalid).
- **Timezone changes:** the plan pins `timezone` at creation. A site/company config change does
  not rewrite plans. Editing the plan's timezone is a normal versioned edit applying to future
  materializations only — existing occurrences keep their resolved UTC instants.

### 3.4 Worker downtime and bounded catch-up

On each pass, for every ACTIVE plan: occurrences owed are all dates in `(materializedThroughDate,
today-local]` ∪ lookahead — bounded by `catchupWindowDays` (company settings, default 7, hard max
14 validated at write):

- Occurrences missed **within** the window: materialized normally (their tasks may be born
  near-deadline or overdue — real work that must surface, and the overdue machinery handles it).
- Occurrences missed **beyond** the window: occurrence rows are still written with status
  SUPERSEDED and `skipSummaryJson.reason: BEYOND_CATCHUP_WINDOW` but **fan out zero tasks** —
  audit truth ("this inspection was due and did not happen") without uncontrolled backlog. The
  dashboard counts them as missed cycles.

### 3.5 Machine-selection dynamics and recorded skips

At materialization the selection rule evaluates live:

| Condition                                                                           | Effect                                                                                                                                        | Recorded as                   |
| ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| `MACHINE_LIST`                                                                      | explicit list only, minus exclusions below — never auto-adds                                                                                  | —                             |
| `CATEGORY` / `ALL_IN_SCOPE`                                                         | re-evaluated each materialization; new REGISTERED machines join when `includeFutureMachines`                                                  | occurrence machineCount grows |
| machine not `REGISTERED` status or `registerState` RETIRED/CANCELLED                | excluded                                                                                                                                      | `skipSummaryJson.RETIRED`     |
| machine transferred out of plan scope                                               | excluded; existing open tasks cancelled reason `MACHINE_TRANSFERRED` (B1 cancel path, history preserved)                                      | `TRANSFERRED_OUT`             |
| active OPEN placement (GARAGE/WORKSHOP/OFFSITE)                                     | periodic-purpose fan-out skipped — **but never for a purpose the placement itself requires** (repair/clearance inspections, see below)        | `IN_GARAGE`                   |
| active safety hold                                                                  | periodic-purpose fan-out skipped — **except** triggered follow-up inspections required by the hold/repair path, which are never suppressed    | `SAFETY_HOLD`                 |
| machine already has an OPEN/ASSIGNED/IN_PROGRESS/RETURNED task for the same purpose | no duplicate task — the occurrence links the existing task id in the skip summary; the existing task's deadline pressure is the honest signal | `OPEN_TASK_EXISTS`            |

**Garage must not suppress required inspection:** placement-skip applies only to calendar-periodic
purposes (PRE_USE/PERIODIC). POST_REPAIR/RELOCATION_REASSEMBLY and any task explicitly created for
the hold-release evidence chain are never skipped — B2 changes nothing about manually or
system-triggered tasks, and the skip logic is purpose-aware, not blanket.

### 3.6 Mandatory-interval honesty (never weaken, never pretend)

Checklist templates carry Phase A `recurrenceJson` — potentially meter-based (`intervalHours`),
trigger-based, or age-banded. A calendar plan interacts as follows:

1. **At plan write** the service resolves the currently-published templates for the plan's purpose
   across the selected machines/categories (advisory resolution — the same Phase A resolver, read
   path only). If any applicable template declares `intervalDays` smaller than the plan's calendar
   interval, the write is **rejected** (`PLAN_INTERVAL_EXCEEDS_MANDATORY`, 422-class validation)
   unless the caller passes `acknowledgeInsufficientFrequency: true` — in which case the plan is
   created with a durable `insufficiencyAdvisory` surfaced on every read. A calendar plan can
   never silently under-serve a day-based mandatory interval.
2. **Meter-based (`intervalHours`), trigger-based, and age-band requirements are never pretended
   away**: they are recorded in `unsupportedRequirementSummaryJson` on the plan readback and each
   occurrence — "this checklist also requires hour-meter/triggered evaluation that no calendar
   plan can satisfy". The response names them explicitly; the UI must show them. B2 does not
   implement meter-triggered generation (genuinely future work — see §8).
3. At each materialization the evaluation re-runs: a template strengthened after plan write
   surfaces in the occurrence's unsupported-requirement summary — never silently.

---

## Part 4 — Assignment and authorization

- **Reuse verbatim:** B1 `inspectorEligibility` (active membership at performing department,
  principal ACTIVE, `MACHINERY_INSPECTION_CONDUCT` effective at the backing machinery department,
  attribution-strict expiry-aware) and the performing-department scope-coverage validation copied
  into fan-out from `createTask` — the exact same checks run per generated task.
- **Fan-out-time validation:** the plan's assignment rule is validated live at every
  materialization. If the department is no longer ACTIVE/scope-compatible, or the explicit lead
  has departed/lost eligibility, the tasks are still created but born with
  `configurationGap` populated (the existing B1 column — e.g. `ASSIGNED_DEPARTMENT_INACTIVE`,
  `LEAD_INELIGIBLE`) and status OPEN unassigned — **surfaced work, never silently lost**. The
  occurrence records the gap; escalation rules still apply. Creating no task would hide the gap;
  creating a broken assignment would falsify authority — the configuration-gap surface is the
  honest middle B1 already established.
- **Assignment never grants** operations or competency — unchanged B1 truth, revalidated at every
  claim/start/draft/submit exactly as today.
- **PI/PD plan management** requires both layers per machine in the selection: API permission at
  the site target + `MACHINERY_INSPECTION_SCHEDULE_CONFIGURE` effective at the backing department.
  Multi-site selections are rejected unless the caller's authority covers every machine — a PI can
  never reach a sibling site through a category-mode selection. The scope type is derived: all
  machines in one site → SITE plan; one project → PROJECT plan; mixed → rejected with the exact
  offending machines listed.
- Reviewers/unavailability: reviewer routing stays advisory exactly as B1; unavailable reviewers
  never block work generation — the B1 reviewer-eligibility-at-decision-time rule is untouched.

---

## Part 5 — Durable reminders and notifications

### 5.1 `reminderPolicyJson` exact shape

```json
{
  "offsetsMinutes": [15, 60],
  "overdueReminders": { "enabled": true, "intervalMinutes": 1440, "maxCount": 5 },
  "escalation": { "enabled": true, "afterMinutesOverdue": 120, "recipientRule": "PI_PD_IN_SCOPE" }
}
```

- `offsetsMinutes`: minutes BEFORE `dueAtUtc`, unique positive ints ≤ 10080 (one week), max 5
  entries. `10` and `15` are ordinary values — nothing hard-coded.
- `overdueReminders`: intervalMinutes 30..10080, maxCount 1..20 — bounded repetition.
- `escalation.recipientRule`: `PLAN_OWNER | PI_PD_IN_SCOPE | EXPLICIT_PRINCIPALS` (+
  `explicitPrincipalIds` when EXPLICIT, validated resolvable in-scope at write).

### 5.2 Row creation and fire lifecycle

1. **At task fan-out** (same transaction): for each task, one UPCOMING reminder row per offset +
   one DUE row at `dueAtUtc`. Event keys are deterministic:
   `evt:task:{taskId}:UPCOMING:{offset}` / `evt:task:{taskId}:DUE` — durable identity stable across
   retries; the unique constraint makes double-creation structurally impossible.
2. **Fire pass** (scheduler worker, every 60s): rows `status=PENDING AND scheduledForUtc <= now`
   claimed in batches by **guarded update** (`UPDATE ... SET status='SENDING'-equivalent via
versioned transition` — concretely: `updateMany` on id+status=PENDING, count-verified) so two
   workers can never double-fire. For each claimed row the service re-reads the task and
   revalidates: task still pre-submission (`OPEN/ASSIGNED/IN_PROGRESS/RETURNED`), plan still
   ACTIVE-or-PAUSED-matters-not (the work exists regardless), then emits the outbox event **with
   the row's eventKey**. Recipients re-resolved at emit: current assignee members, or — unclaimed —
   eligible department members (deduped per principal); delivery-time access revalidation then
   applies unchanged. Emit failure leaves the row claimed; lease-style expiry returns it to
   PENDING (same philosophy as the outbox itself, simpler: status transition guard + sweep).
   Success → status SENT with `sentAt`.
3. **OVERDUE rows**: created by the same fire pass when a task passes `deadlineAt` —
   first row immediately, then one per `intervalMinutes` up to `maxCount`, keyed
   `evt:task:{taskId}:OVERDUE:{sequence}`. Each fire revalidates task state; a completed/cancelled
   task's remaining rows are SUPERSEDED in the state-change transaction itself (see 5.4) **and**
   re-checked at fire time — two lines, either sufficient.
4. **ESCALATION rows**: one per task at `deadlineAt + afterMinutesOverdue`, recipients per the
   escalation rule — PI_PD_IN_SCOPE resolves live to principals holding leadership/scoped
   authority over the machine's site at fire time. ESCALATED_UNASSIGNED task transitions (the B1
   sweep) also fire the existing `MACHINE_INSPECTION_ESCALATED` event; the B2 escalation row is
   the deadline-driven complement, keyed `evt:task:{taskId}:ESCALATION`.

### 5.3 Events (new types, existing pipeline)

| New event type                                  | Email?                   | Notes                                                                                                  |
| ----------------------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------ |
| `MACHINE_INSPECTION_DUE_SOON`                   | no                       | UPCOMING/DUE reminder fire                                                                             |
| `MACHINE_INSPECTION_OVERDUE`                    | yes — first overdue only | subsequent repeats inbox-only                                                                          |
| `MACHINE_INSPECTION_PLAN_EMPTY_MATERIALIZATION` | no                       | advisory to plan owner when a materialization produced zero machines — configuration truth, not silent |

Existing `MACHINE_INSPECTION_ESCALATED` / `TASK_ASSIGNED` / `TASK_PUBLISHED` / `TASK_CANCELLED`
are reused unchanged — scheduled tasks emit them through the same B1 code paths.
Payload rules unchanged: ids, codes, statuses only — never answers, remarks, or free text.
`appPath` deep links: `/machines/{machineId}/inspections/tasks/{taskId}` and
`/machinery/inspection-plans/{planId}`.

An **SMTP failure never changes inspection state** — email is a separate durable pipeline already;
websocket delivery is a hint; the inbox row is the durable truth. Overdue work remains visible
until explicitly completed or authorizedly cancelled — nothing auto-completes or is discarded.

### 5.4 Cancellation/supersession triggers (all in-transaction with their cause)

| Cause                              | SUPERSEDED rows                                                                                                                                                                                         |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| task submitted/completed/cancelled | all PENDING rows of the task                                                                                                                                                                            |
| task reassigned                    | ESCALATION/OVERDUE rows survive (deadline truth unchanged); UPCOMING/DUE rows survive but re-resolve recipients at fire — reassignment never needs reminder rewrite because recipients are never stored |
| plan edit (generation increment)   | PENDING rows of tasks whose occurrence is wholesale-superseded per §2.3 — nothing else                                                                                                                  |
| plan retired/paused                | none — existing work and its reminders proceed; retirement stops generation, not in-flight obligations                                                                                                  |

---

## Part 6 — APIs and frontend contracts

All under `/api/v1`, `x-company-id`, TypeBox + strictBody, keyset pagination (`cursor`, `limit`
default 25 max 100), stable `{error:{code,message}}`, `expectedVersion` on every mutation,
idempotency keys unique per company. API permission and operation key are independent enforced
layers. New routes registered in the openapi parity inventory (test enforced).

### 6.1 Plan management

| Route                                              | API permission                                     | Operation key                                                    | Contract                                                                                                                                                                    |
| -------------------------------------------------- | -------------------------------------------------- | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /machinery/inspection-plans`                 | `MACHINERY_MACHINE_MANAGE` at every machine's site | `MACHINERY_INSPECTION_SCHEDULE_CONFIGURE` at backing departments | body = full plan §1 + `idempotencyKey`; 201 plan; 422 validation with field paths; scope-mixed selection 422 naming offenders                                               |
| `GET /machinery/inspection-plans`                  | `MACHINERY_MACHINE_READ` scoped                    | `MACHINERY_INSPECTION_VIEW`                                      | filters `status/purpose/siteId`; keyset; read-boundary scoped — cross-scope rows invisible                                                                                  |
| `GET /machinery/inspection-plans/:id`              | same                                               | same                                                             | full plan + materialization stats + `unsupportedRequirementSummary` + `insufficiencyAdvisory` + `availableActions` for the caller                                           |
| `PATCH /machinery/inspection-plans/:id`            | write per selection                                | `SCHEDULE_CONFIGURE`                                             | `{expectedVersion}` + partial fields; response names superseded occurrences/tasks explicitly                                                                                |
| `POST …/:id/activate` `/pause` `/resume` `/retire` | write in scope                                     | same                                                             | `{expectedVersion, reason?}` — reason mandatory for retire ≥10 chars                                                                                                        |
| `GET …/:id/preview?count=5`                        | read                                               | `MACHINERY_INSPECTION_VIEW`                                      | next N occurrences fully resolved: local dates, UTC instants, **would-be machine set evaluated now**, would-be skips — a dry run of the materializer with zero side effects |

### 6.2 Occurrences, reminders, dashboards

| Route                                             | Permission/op                             | Contract                                                                                                                                                  |
| ------------------------------------------------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /machinery/inspection-plans/:id/occurrences` | read / VIEW                               | keyset; includes SUPERSEDED rows and skip summaries — the missed-cycle truth                                                                              |
| `GET /machinery/inspection/occurrences/:id`       | read / VIEW                               | occurrence + its tasks (ids/states)                                                                                                                       |
| `GET /machinery/inspection/tasks/:id/reminders`   | read / VIEW                               | reminder rows incl. SENT/SUPERSEDED with timestamps — dispatch history                                                                                    |
| `GET /machinery/inspection/overdue`               | read / `MACHINERY_INSPECTION_REPORT_VIEW` | boundary-scoped overdue dashboard: tasks past deadline grouped by site with age, escalation state, unassigned-vs-claimed split; aggregated in SQL, keyset |
| `GET /machinery/inspection/tasks` (extended)      | existing                                  | new optional filters `planId`, `occurrenceId`, `origin` — additive, existing behavior default                                                             |

### 6.3 What is deliberately NOT in B2

No booking/start APIs, no hold release, no return-to-service, no external-examination endpoints,
no meter-triggered generation. No changes to fleet rollout settings or reconciliation execution.

### 6.4 Catalogue justification audit

Every route above maps to existing keys: `MACHINERY_INSPECTION_SCHEDULE_CONFIGURE` (plan writes —
exactly its catalogued purpose), `MACHINERY_INSPECTION_VIEW`/`REPORT_VIEW` (reads),
`MACHINERY_INSPECTION_SCHEDULE` is not needed separately because the perform-side keys already
cover task execution. **Zero new operation keys.** Event types are not operations. The settings
extension rides the existing settings endpoint authorization.

---

## Part 7 — Worker design

One new worker class `MachineInspectionSchedulerWorker` in `src/modules/machinery/inspection/`
sharing the module, registered in the existing `machine-inspection-worker` plugin (same
enablement rule), owning scheduling only — all logic in the service:

```
queue machine-inspection-scheduler, concurrency 1, three repeatable jobs:
  materialize-plans     every 60s   → service.materializeDuePlans()      — per-plan transactions
  fire-reminders        every 60s   → service.fireDueReminders()         — batch-claimed guarded rows
  overdue-cadence       every 5min  → service.overdueCadencePass()       — OVERDUE row creation + escalation rows
```

Per-plan failure isolation: one poisoned plan logs and never stalls others (the B1 worker loop
pattern). Crash recovery is structural: partially-materialized occurrences are impossible because
occurrence row + task fan-out + reminder rows + plan cursor advance commit in **one transaction
per occurrence batch per plan**; a crash before commit means the next pass simply recomputes —
dedupe constraints absorb any overlap. Batch fairness: plans processed in `nextMaterializeAt`
order, bounded batch per tick, cursor advanced per plan so one heavy plan cannot starve others
beyond one tick.

---

## Part 8 — Implementation slices (each vertically complete)

Dependency-ordered; each slice ships routes+service+worker-logic+notifications+tests it owns.

**Slice B2-1 — Schema, plan CRUD, validation, preview.**
Migration (plans/occurrences/reminders tables, task.occurrenceId, origin SCHEDULED, settings
columns); zoned-time generalization; plan service CRUD+lifecycle; strictBody validation;
preview endpoint. _Acceptance:_ schedule arithmetic unit matrix (§9) green; authenticated HTTP
create/edit/activate/pause/resume/retire lifecycle; scope isolation probes; openapi parity.

**Slice B2-2 — Materialization worker + exactly-once fan-out.**
Occurrence computation + fan-out + assignment snapshots + configuration-gap surfacing.
_Acceptance:_ exactly-one task per machine occurrence under parallel workers and forced retries;
crash-recovery zero duplicates; generation edit produces no double tasks.

**Slice B2-3 — Selection dynamics, catch-up, skips.**
New arrivals/transfers/retired/garage/holds/open-task-exists; bounded catch-up; missed-cycle
truth; mandatory-interval honesty enforcement.
_Acceptance:_ every §3.5 row proven by test; garage never suppresses repair/clearance purposes;
interval-exceeding plans rejected or explicitly advisory.

**Slice B2-4 — Durable reminders + notification events.**
Reminder row creation/fire/supersession; three new event types; recipient re-resolution;
department dedupe; email-intent rules.
_Acceptance:_ fire-once under concurrency; completed/cancelled tasks never fire stale reminders;
SMTP failure leaves inspection state untouched; inbox dedupe exact.

**Slice B2-5 — Overdue cadence, escalation, dashboard, final verification.**
_Acceptance:_ bounded overdue repetition; escalation recipient correctness in scope; dashboard
aggregation correctness; **full regression matrix + idle-machine complete default suite run
(reported separately from any isolated re-runs)** + all repository checks.

---

## Part 9 — Test matrix

| Mandated area                     | Tests (unit u / integration i / http h)                                                                                                                                                              |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Daily/weekly calendars + DST      | u: spring-gap forward-shift resolution; fall-fold first-instant resolution; weekday computation across DST boundaries; nonexistent/ambiguous correctness in Asia/Kolkata + America/New_York fixtures |
| Exactly-one task per occurrence   | i: parallel worker materialization of same plan; forced job retry; P2002 absorption; `createMany` idempotency                                                                                        |
| Parallel workers + crash recovery | i: kill between occurrences → rerun zero duplicates; partial fan-out impossible (transaction boundary test)                                                                                          |
| Plan edits without duplicates     | i: edit schedule mid-flight → no double tasks for same intended occurrence; supersession scope exactly as §2.3; tasks with work never touched                                                        |
| Stale reminder suppression        | i: submit/complete/cancel → PENDING rows SUPERSEDED in same transaction; fire-time revalidation second line proven by forced ordering                                                                |
| Fair processing beyond one batch  | i: >batchSize plans all progress within bounded ticks                                                                                                                                                |
| Scope isolation                   | h: sibling-site plan CRUD probes 403/404; category-mode selection crossing boundary rejected; PI cannot reach sibling site through ALL_IN_SCOPE                                                      |
| Eligibility changes               | i: department deactivated post-write → tasks born with configurationGap, work surfaced; departed lead likewise                                                                                       |
| Notification dedupe/isolation     | i+h: member eligible via two grant paths gets one row; revoked recipient never receives; cross-scope inbox probes                                                                                    |
| Email failure isolation           | i: forced SMTP failure — reminder SENT truth intact, email rows backed off, zero inspection-state change                                                                                             |
| B1 regression intact              | full machinery matrix re-run per the established fresh-DB-per-suite method                                                                                                                           |
| Mandatory-interval honesty        | i: intervalDays-exceeding plan rejected without ack; meter/trigger requirements surfaced, never claimed satisfied                                                                                    |
| Idle-machine default suite        | final verification: complete `npm test` on an idle machine, reported separately from isolated re-runs                                                                                                |
| openapi parity                    | new routes in the authoritative inventory                                                                                                                                                            |

---

## Part 10 — Genuinely unresolved decisions (input needed)

- **D-B2-1 — Overdue ceiling:** after `maxCount` overdue reminders the cadence stops but the task
  persists + stays escalated forever (proposal) vs auto-cancel with a final missed-inspection
  record. Proposal: persist — never silently cancel safety work. Confirm. (Carries original D-5.)
- **D-B2-2 — Insufficient-frequency posture:** reject day-interval-violating plans outright vs
  allow-with-explicit-advisory (`acknowledgeInsufficientFrequency`). Proposal: reject by default,
  advisory only with the explicit ack flag. Confirm.
- **D-B2-3 — Plan timezone editability:** editable forward-only (proposal) vs immutable requiring
  new plan. Proposal: editable — site tz config corrections are real. Confirm.
- **D-B2-4 — ONCE kind necessity:** keep for API uniformity (proposal) vs drop since manual tasks
  cover single inspections. Minor surface decision.
- **D-B2-5 — Meter/trigger-driven generation:** confirmed out of B2 scope? The honesty surfacing
  is specified either way; generating tasks from hour-meter telemetry is genuinely future work
  needing a meter-ingestion source that does not exist yet.

---

**End of read-only plan. No implementation, migration, seeding, reconciliation, deployment, or
commit performed. Stop for review before any B2 implementation begins.**
