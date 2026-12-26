# Machinery Booking Monitoring — M5 API + Worker Guide

**Users perform the M4 custody actions. M5 only watches due times and sends
reminders — it never assumes a machine has physically returned.**

M5 adds a bounded BullMQ sweep on top of M1–M4: durable reminder planning
and dispatch for handover/return/confirmation, late-return flagging, and —
only when explicitly enabled — automatic no-show and request expiry.
Every automation path revalidates live state inside its own transaction;
reminders are notifications, never state transitions.

---

## 1. Configuration — `GET/PUT /api/v1/machinery/booking-settings`

Authority: `MACHINERY_REQUEST_PORTAL` (API permission) **and**
`MACHINERY_BOOKING_RULES_CONFIGURE` effective at any machinery-category
department. Requests from anyone else are `403 OPERATION_DENIED`.

Both calls are version-guarded: `GET` returns the current `version`, and
`PUT` must echo it as `expectedVersion`. A company that never saved
settings gets documented defaults with `version: 0` — the first `PUT`
uses `expectedVersion: 0` and creates the row at `version: 1`.

### GET response (saved row)

```json
{
  "companyId": "…",
  "bufferBeforeMinutes": 15,
  "bufferAfterMinutes": 15,
  "handoverGraceMinutes": null,
  "requestRoutingDepartmentId": null,
  "maxRequestHorizonDays": null,
  "remindersEnabled": true,
  "handoverReminderOffsets": [30],
  "returnReminderOffsets": [60, 15],
  "workFinishedReminderMinutes": 120,
  "returnConfirmReminderMinutes": 60,
  "lateReturnCadenceMinutes": 60,
  "lateReturnReminderMaxCount": 3,
  "lateAffectedLeadHours": 24,
  "lateEscalateToLeadership": false,
  "reminderCatchupHours": 24,
  "safetyDisruptionNotificationsEnabled": true,
  "autoNoShowEnabled": false,
  "noShowGraceMinutes": 30,
  "autoNoShowEnabledAt": null,
  "autoExpireEnabled": false,
  "requestExpireAfterHours": 48,
  "autoExpireEnabledAt": null,
  "version": 1
}
```

### PUT body (partial-merge update; omitted fields unchanged)

```json
{
  "expectedVersion": 1,
  "handoverReminderOffsets": [30, 5],
  "lateEscalateToLeadership": true
}
```

| Field | Meaning |
|---|---|
| `handoverReminderOffsets` | Minutes **before** `reservedStartAt` (the approved start — buffers never extend it) to remind (max 10 offsets). |
| `returnReminderOffsets` | Minutes **before** `reservedEndAt` (the approved return deadline) to remind about upcoming return. |
| `workFinishedReminderMinutes` | Cadence for "work finished, return not submitted" reminders. |
| `returnConfirmReminderMinutes` | Cadence for "return submitted, confirmation outstanding" reminders. |
| `lateReturnCadenceMinutes` | Cadence for late-return alerts while custody stays open. |
| `lateReturnReminderMaxCount` | Global cap on repeats per episode — caps **notification volume only**, never releases the allocation. |
| `lateAffectedLeadHours` | Lead window that defines the *genuinely affected* next bookings. |
| `lateEscalateToLeadership` | Add site/project-scoped PI/PD to late alerts. |
| `reminderCatchupHours` | Missed reminders older than this are suppressed (`MISSED_WINDOW`), never burst-sent after downtime. |
| `remindersEnabled` | Master switch for **ordinary reminders only** (all five kinds). It does **not** mute late-return flagging/reconciliation or safety-disruption notifications — those are operational truth with their own switch (default `true`). |
| `safetyDisruptionNotificationsEnabled` | Independent switch for `MACHINE_ALLOCATION_SAFETY_DISRUPTION` notifications (default `true`). There is no global mute — safety notifications are not bundled under `remindersEnabled`. |
| `autoNoShowEnabled` / `noShowGraceMinutes` | OFF by default. When on: `RESERVED` allocations whose `reservedStartAt + grace` passed are terminalized via the **same domain path** as manual no-show. |
| `autoExpireEnabled` / `requestExpireAfterHours` | OFF by default. When on: unattended review-side requests older than the threshold are expired. |

### Effective timing of config changes — no retrospective sweeps

Both auto features stamp an enable marker on the rising edge
(`autoNoShowEnabledAt` / `autoExpireEnabledAt`):

- **Auto no-show** applies only to allocations whose `reservedStartAt` is
  **after** enablement — flipping it on never sweeps bookings that were
  already lapsed. Disabling clears the marker; re-enabling rebaselines.
- **Auto expiry** applies only to requests whose `updatedAt` is **after**
  enablement — a request sitting stale since before the flip never
  expires until it next changes.
- Marker stamps move only on actual transitions; re-saving identical
  values does not re-baseline.
- A committed `remindersEnabled: false` is re-checked **inside** the
  dispatch transaction — reminders already `QUEUED` are suppressed
  (`REMINDERS_DISABLED`), never delivered muted.

---

## 1a. Deadline semantics — approved times, not buffers

The allocation carries two schedule pairs:

- `reservedStartAt` / `reservedEndAt` — the **approved** working/reservation
  period. All reminder anchors, lateness detection, late-flag
  reconciliation, episode keys, the `overdue` read projection, and
  affected-next-booking selection key on these.
- `effectiveStartAt` / `effectiveEndAt` — the **overlap-protection**
  interval (`reserved` padded by `bufferBeforeMinutes` /
  `bufferAfterMinutes`). Buffers protect neighbouring bookings; they are
  **never** an extension of the user's approved use time — a machine is
  late at `reservedEndAt` even while `effectiveEndAt` is still in the
  future.
- `handoverAt`/`workStartedAt`/`workFinishedAt`/`returnedAt`/
  `returnConfirmedAt` — recorded actuals; scheduling never moves them.

---

## 2. Reminder kinds, recipients, dedup

| `kind` | Trigger | Recipients |
|---|---|---|
| `HANDOVER_UPCOMING` | `RESERVED`, start within an offset window | requester side + machinery `MACHINERY_ARRIVAL_CONFIRM` holders |
| `RETURN_DUE` | open custody, end within an offset window | requester side + assigned operator |
| `WORK_FINISHED_PENDING` | `workFinishedAt` set, no `returnedAt` | requester side + assigned operator (cadence, capped) |
| `RETURN_CONFIRM_PENDING` | `returnedAt` set, no `returnConfirmedAt` | **machinery `MACHINERY_OPERATION_CLOSE` holders only** — the operator/requester finished their part and are never nagged |
| `LATE_RETURN` | open custody, `reservedEndAt` passed | requester side + operator + machinery viewers + the **genuinely affected next bookings** (RESERVED on the same machine whose `reservedStartAt` lands within `lateAffectedLeadHours`) + scoped PI/PD when `lateEscalateToLeadership` |

Dedup identity = `(companyId, allocationId, kind, episodeKey)` where the
episode key encodes the schedule anchor that caused it —
`hu:{reservedStartAt}:{offset}`, `rd:{reservedEndAt}:{offset}`,
`wf:{workFinishedAt}:{seq}`, `rc:{returnedAt}:{seq}`,
`lr:{reservedEndAt}:{seq}`.

- **Reschedule/extension** moves the anchor → new episode rows; obsolete
  `QUEUED` rows are suppressed at dispatch revalidation (`STATE_CHANGED`).
- **A new late episode** after an approved extension is a distinct episode
  — old late notifications are never replayed.
- The `LATE_RETURN_FLAGGED` allocation event + `lateReturnFlaggedAt` stamp
  are idempotent; the flag reconciles clear when the end moves back into
  the future or custody closes.

Dispatch outcomes on each ledger row: `QUEUED` → `DISPATCHING` (atomic
claim — duplicate workers contend safely) → `DISPATCHED` (outbox event
committed in the same transaction) · `SUPPRESSED` (state changed,
`MISSED_WINDOW`, or `REMINDERS_DISABLED`) · `NO_RECIPIENTS` · `FAILED`
(after 3 recorded attempts, `lastError` retained for diagnosis).

### Retry + recovery contract

- A dispatch failure leaves the row `QUEUED` with `lastError`, an
  incremented `attempts`, and `nextAttemptAt = now + attempts × 5 min`
  (linear backoff). Later sweeps retry it automatically once the backoff
  elapses; at `attempts >= 3` it lands `FAILED`.
- `FAILED` and `NO_RECIPIENTS` rows are preserved for diagnosis and can
  be re-queued through the authorized, audited retry endpoint
  (`POST /machinery/monitoring/reminders/{id}/retry`,
  `MACHINERY_BOOKING_RULES_CONFIGURE` + `AuditLog`
  `MACHINE_ALLOCATION_REMINDER_RETRIED`). Retry re-evaluates current
  state, schedule anchor, live settings, and audience — it never resends
  an already-committed outbox event.
- One row's failure never starves the queue: failure handling is per-row
  and every other due row in the batch still dispatches.
- If a previous attempt committed the outbox event but crashed before
  recording the outcome, the retry detects the committed `eventKey`
  inside the dispatch transaction and marks the row `DISPATCHED`
  **without** re-creating the event. (A caught P2002 would abort the
  Postgres transaction, so the check is an explicit pre-check — safe
  because the `QUEUED`→`DISPATCHING` claim serializes the row to one
  worker.)

### Recipient race contract

Recipients are resolved **inside** the dispatch transaction, under the
same `Machine` row lock every custody mutation holds. Anything committed
before that protected decision — operator reassignment, responsible-
employee change, a return submission moving the outstanding action to
Machinery confirmation, membership/operation revocation, changed
affected next bookings — is reflected in the audience. Delivery-time
access revalidation downstream remains the second safeguard. An email
already dispatched cannot be recalled; the guarantee ends at the outbox
commit.

Delivery flows through the existing outbox → inbox → realtime → email
pipeline. Dispatch ≠ delivered: `DISPATCHED` means the durable outbox
event was committed; downstream relay owns delivery, and access is
revalidated again at delivery time (revoked recipients get nothing).
SMTP failure never touches booking or custody state.

---

## 3. Safety-disruption reconciliation

Each sweep scans `ACTIVE` `MachineSafetyHold` rows and notifies the
machine's `RESERVED`/`HANDED_OVER`/`IN_USE` bookings once per hold —
outbox `MACHINE_ALLOCATION_SAFETY_DISRUPTION` dedup-keyed on
`malloc:{allocationId}:safety:{holdId}`. Payloads carry ids/codes/`appPath`
only — no finding text or health detail. The notification is advisory
only: live handover/start validation remains authoritative even if the
worker is delayed, and the sweep never cancels bookings, clears holds,
starts work, or fabricates returns.

## 4. Worker

`MachineBookingMonitorWorker` — BullMQ queue `machine-booking-monitor-sweep`,
one repeatable job (`jobId: booking-monitor-sweep`) every **60 s**,
`concurrency: 1`. Enabled inside the app process only when
`NOTIFICATIONS_WORKER` is `on` (or `auto` in production) — identical rule
to the inspection worker.

Per tick: all active non-platform companies sequentially (fair progress);
per company: reconcile late flags → flag late → plan → dispatch →
auto no-show → auto-expire → safety disruption. Phases are bounded
**and fair**: every repeating scan (reservation planning, custody
planning, late flagging, auto no-show, auto-expire, disruption holds,
and the per-machine affected-allocation scan inside a hold) runs through
a durable per-(company, phase) keyset cursor persisted in
`MachineBookingMonitorCursor`. Each tick takes the next `N` ids after
the cursor and wraps around at the tail — so every eligible record is
examined within `ceil(count/batch)` ticks, old unchanged rows cannot
monopolize the head of the scan, the cursor survives worker restarts,
and a `FOR UPDATE` lock on the cursor row serializes duplicate workers.
Bounds per company per tick: `100` planned allocations, `50` dispatches,
`25` no-shows, `25` expiries, `50` disruption holds + `50` affected
allocations per machine. A crashed worker simply re-runs the same
candidates — claims, episode uniques, and outbox `eventKey` dedupes make
every step idempotent.

## 5. Operational reads (not a dashboard)

- `GET /api/v1/machinery-allocations/{id}/reminders` — the allocation's
  dispatch ledger; normal allocation read authority.
- `GET /api/v1/machinery/monitoring/reminders?allocationId=&kind=&status=&cursor=&limit=` —
  machinery-side diagnosis list (`MACHINERY_ALLOCATION_VIEW` at a
  machinery department).
- `POST /api/v1/machinery/monitoring/reminders/{id}/retry` — re-queue a
  `FAILED`/`NO_RECIPIENTS` row (`MACHINERY_BOOKING_RULES_CONFIGURE`;
  audited as `MACHINE_ALLOCATION_REMINDER_RETRIED`). `409` for any other
  status.

Each row shows `kind`, `episodeKey`, `sequence`, `scheduledFor`,
`status`, `attempts`, `lastError`, `recipientPrincipalIds`,
`dispatchedAt`, `suppressedAt`, `suppressReason`.

## 6. Auto no-show and expiry — exact semantics

**No-show** (`autoNoShowEnabled`): eligible =
`status = RESERVED AND reservedStartAt >= autoNoShowEnabledAt AND
reservedStartAt + noShowGraceMinutes <= now`. The transition runs the
**same `terminalizeTx` domain path as the manual route** under the real
SYSTEM principal — machine lock, guarded `RESERVED` check, linked
`ACCEPTED` request cancelled atomically, event/audit/outbox. A racing
handover or cancel wins: the guarded update no-ops. `HANDED_OVER`/`IN_USE`
can never be marked no-show.

**Expiry** (`autoExpireEnabled`): eligible =
`status ∈ {SUBMITTED, UNDER_REVIEW, ON_HOLD, CLARIFICATION_REQUIRED,
ALTERNATIVE_PROPOSED} AND updatedAt >= autoExpireEnabledAt AND
updatedAt + requestExpireAfterHours <= now`. → `EXPIRED` with event +
audit + outbox to requester + reviewers; pending alternatives superseded.
`DRAFT` never expires (nothing committed), `ACCEPTED` never expires
(live allocation owns it — release paths apply), and a racing acceptance
wins because the transition is guarded on the current status.

## 7. Deployment prerequisites

1. `prisma migrate deploy` — migrations
   `20270226000000_machine_booking_m5` (settings columns + reminder
   ledger) and `20270227000000_machine_booking_m5_hardening`
   (composite tenant FK on `(allocationId, companyId)`, kind/status/
   numeric CHECKs, retry bookkeeping columns, `MachineBookingMonitorCursor`,
   `safetyDisruptionNotificationsEnabled`). The hardening migration first
   asserts no existing reminder rows violate tenant pairing — it refuses
   to run rather than silently dropping mismatches.
2. `NOTIFICATIONS_WORKER=on` (or `auto` in production) for the sweep.
3. Redis reachable for BullMQ; Postgres for the ledger.
4. Configure offsets/cadences via the settings API — empty offsets mean
   no reminders of that kind; auto features stay OFF until enabled.
