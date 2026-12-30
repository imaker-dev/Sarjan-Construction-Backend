# Machinery Department Dashboard API

Read-only, scoped aggregates for the Machinery department dashboard (M8). Every
endpoint derives from existing domain state — machine register, B3 readiness,
bookings/allocations, operator records, inspections, and the diesel/fuel ledger.
Nothing here mutates records or emits notifications.

Base path: `/api/v1/machinery/dashboard/*`

## Access model

Gate (all endpoints): `authenticate` + `tenantCompanyGuard` +
`requireAnyScopePermission('MACHINERY_REQUEST_PORTAL')` — identical to the M7
oversight surface. Inside the service, coverage resolves through the shared M1
rule anchored on `MACHINERY_DASHBOARD_VIEW` (`coverageFor` /
`resolveCoverage`), so a caller sees exactly the sites their effective
department operations cover.

| Caller                              | What they get                                                                        |
| ----------------------------------- | ------------------------------------------------------------------------------------ |
| Machinery department employee       | Sites where their department's `MACHINERY_DASHBOARD_VIEW` is effective               |
| PI / PD                             | Sites under their project/site leadership scope where a machinery dept grants the op |
| Company admin (`allSites` coverage) | Company-wide                                                                         |
| No machinery portal permission      | `403` before any query                                                               |
| `siteId` filter outside coverage    | Empty result (`coverage.closedOut: true`), never widened                             |

Per-section extra authority (effective-operation checks, not permission-name
matching):

- **Operators section** — requires a department with effective
  `MACHINERY_OPERATOR_VIEW`; otherwise `{ available: false, reason:
'OPERATOR_VIEW_NOT_EFFECTIVE' }`. Honest restriction, not zero.
- **Fuel section** — requires `MACHINERY_FUEL_LEDGER_VIEW`; otherwise
  `{ available: false, reason: 'FUEL_LEDGER_VIEW_NOT_EFFECTIVE' }`.
- **Fuel INR costs** — separately gated on `MACHINERY_FUEL_VARIANCE_REVIEW`;
  `costsAuthorized: false` means quantities are shown but costs withheld.

Never granted: department-name matching, client-supplied roles, or combining
one site's operation grant with another site's API permission. Disabled-
operation overrides are preserved by the effective-operation resolver.

## Endpoints

| Endpoint               | Period required | Cursor                          | Purpose                                                   |
| ---------------------- | --------------- | ------------------------------- | --------------------------------------------------------- |
| `GET /overview`        | no              | —                               | Headline cards + per-section availability flags           |
| `GET /fleet`           | no              | —                               | Exclusive primary-status totals + overlapping flag counts |
| `GET /fleet/machines`  | no              | yes (keyset `{u,id}` base64url) | Per-machine drilldown rows                                |
| `GET /bookings`        | `from`+`to`     | —                               | Requests, queues, allocations, hours                      |
| `GET /operators`       | `from`+`to`     | yes (id keyset)                 | Operator activity, eligibility, work minutes              |
| `GET /inspections`     | no              | —                               | Tasks, reports, defects, holds, exams, docs               |
| `GET /fuel`            | `from`+`to`     | —                               | Stock, flows, issues, reconciliation, consumption         |
| `GET /action-required` | no              | yes (offset)                    | Ranked actionable queue with hints                        |
| `GET /activity`        | no              | yes (time+id)                   | Merged domain event feed, desc                            |
| `GET /filters`         | no              | —                               | Authorized filter options for this caller                 |

`from`/`to` are ISO-8601 date-times; the window is bounded to **93 days**
(`MAX_PERIOD_DAYS`). Missing period → `400`; oversized/inverted → `422
MACHINERY_VALIDATION`.

## Filters

All endpoints accept the scope filters (`siteId`, `projectId`,
`machineryDepartmentId`, `categoryId`, `machineId`, `ownershipType`,
`providerId`); period endpoints add `from`, `to`; targeted endpoints add
`operatorEmployeeId`, `requestStatus`, `availabilityNow`, `flag`,
`inspectionStatus`, `dueWithinDays`, `cursor`, `limit`.

| Filter                              | fleet | fleet/machines | bookings       | operators       | inspections | fuel               | action-required | activity |
| ----------------------------------- | ----- | -------------- | -------------- | --------------- | ----------- | ------------------ | --------------- | -------- |
| `siteId`, `projectId`               | ✓     | ✓              | ✓              | ✓               | ✓           | ✓                  | ✓               | ✓        |
| `machineryDepartmentId`             | ✓     | ✓              | ✓              | ✓               | ✓           | storage-scoped     | ✓               | —        |
| `categoryId`, `machineId`           | ✓     | ✓              | ✓              | via allocations | via machine | via machine-issued | ✓               | —        |
| `ownershipType`, `providerId`       | ✓     | ✓              | via machine    | via allocations | via machine | via machine-issued | —               | —        |
| `operatorEmployeeId`                | —     | —              | allocations    | ✓               | —           | —                  | —               | —        |
| `requestStatus`                     | —     | —              | requests       | —               | —           | —                  | —               | —        |
| `availabilityNow`, `flag`           | —     | ✓              | —              | —               | —           | —                  | —               | —        |
| `inspectionStatus`, `dueWithinDays` | —     | —              | —              | —               | ✓           | —                  | —               | —        |
| `from`/`to`                         | —     | —              | period metrics | period metrics  | —           | period flows       | —               | —        |

Notes:

- **`operatorEmployeeId` does NOT filter storage-wide diesel stock** — it only
  scopes allocation/operator-derived numbers. Same for request/inspection
  filters vs. fuel balances: sections never pretend unrelated filters apply.
- `machineryDepartmentId` on fuel filters _storage ownership_, not the fuel
  ledger's own department dimension.
- Filters are intersected with coverage **before** aggregation, totals, and
  pagination — a card and its drilldown share the same filtered row set.

## Time semantics

- `snapshot: 'LIVE'` on fleet/inspections/action-required/overview = state as
  of `generatedAt`. Never presented as historical state.
- `period.basis: 'POSTED'` on bookings/fuel = events occurring inside
  `[from, to)` with posted timestamps.
- `period.basis: 'RECORDED_WORK_WINDOW'` on operators = minutes inside the
  recorded work window ∩ the period.
- There is no "state as of a historical cutoff" endpoint — none of the domain
  models support a truthful as-of reconstruction; this is a deliberate
  unsupported case, not hidden.

## Response shapes

### `/overview`

```json
{
  "generatedAt": "ISO",
  "snapshot": "LIVE",
  "coverage": { "allSites": false, "siteCount": 2, "closedOut": false },
  "cards": {
    "machinesTotal": 0,
    "availableNow": 0,
    "reservedNow": 0,
    "upcomingReserved": 0,
    "inUseNow": 0,
    "handedOver": 0,
    "awaitingReturnConfirm": 0,
    "awaitingRequesterReview": 0,
    "lateReturns": 0,
    "safetyHolds": 0,
    "maintenanceOrGarage": 0,
    "pendingRequestReviews": 0,
    "activeJobs": 0,
    "inspectionsOverdue": 0
  },
  "sections": {
    "fleet": { "available": true },
    "bookings": { "available": true },
    "inspections": { "available": true },
    "operators": { "available": true },
    "fuel": { "available": true, "costsAuthorized": false }
  }
}
```

`machinesTotal` counts distinct machines only — joins never duplicate.
`upcomingReserved`, `lateReturns` are flag counts (may overlap other cards).

### `/fleet`

```json
{
  "snapshot": "LIVE",
  "byPrimaryStatus": { "AVAILABLE": 0, "IN_USE": 0, "...": 0 },
  "byFlag": { "LATE_RETURN": 0, "SAFETY_HOLD": 0, "...": 0 },
  "byOwnership": { "COMPANY_OWNED": 0, "...": 0 },
  "bySite": { "<siteId>": 0 },
  "readiness": { "ready": 0, "readyWithAdvisory": 0, "notReady": 0, "unknownConfiguration": 0 },
  "total": 0
}
```

- `byPrimaryStatus` is mutually exclusive — its sum equals `total`.
  Values: `AVAILABLE | RESERVED_NOW | HANDED_OVER | IN_USE | LATE_RETURN |
AWAITING_RETURN_CONFIRM | AWAITING_REQUESTER_REVIEW | IN_GARAGE |
UNDER_MAINTENANCE | SAFETY_HOLD | NOT_READY | UNKNOWN_CONFIGURATION |
UNAVAILABLE`.
- `byFlag` counts are independent and overlap — **never** sum them to fleet
  size. Includes `REGISTER_*` for non-active register states.
- Derivation is the shared `deriveMachineFacts` (B3 contract): custody ends
  only on `returnConfirmedAt`; a `RESERVED` window passing never marks a
  machine available; requester review (`workReportRequired` +
  `returnConfirmedAt` + no `workAcceptedAt`) blocks rebooking truthfully.

### `/fleet/machines`

```json
{
  "items": [{
    "machine": { "id": "…", "code": "…", "name": "…", "siteId": "…",
                 "categoryId": "…", "ownershipType": "…" },
    "availabilityNow": "IN_USE",
    "flags": ["IN_USE", "LATE_RETURN"],
    "readiness": { "state": "READY", "activeHoldCount": 0, "openCriticalDefects": 0 },
    "custody": { "allocationId": "…", "code": "…", "effectiveEndAt": "ISO" } | null,
    "estimatedNextAvailableAt": "ISO" | null
  }],
  "nextCursor": "base64url | null"
}
```

`estimatedNextAvailableAt` is `null` for overdue open custody — unknown is
reported as unknown, never guessed from a lapsed schedule.

### `/bookings`

```json
{
  "period": { "from": "ISO", "to": "ISO", "basis": "POSTED" },
  "requests": {
    "submittedInPeriod": 0, "submittedByCurrentStatus": {},
    "decidedInPeriod": { "accepted": 0, "rejected": 0, "cancelled": 0, "expired": 0 },
    "currentQueues": { "pendingReview": 0, "onHold": 0,
                       "clarificationRequired": 0, "alternativeProposed": 0 }
  },
  "allocations": {
    "upcomingReserved": 0, "activeJobs": 0, "overdueCustody": 0,
    "pendingExtensionDecisions": 0, "missingPreWorkReports": 0,
    "completionPendingSubmission": 0, "awaitingRequesterReview": 0,
    "completionReturnedOrDisputed": 0
  },
  "hours": {
    "bookedMinutes": 0, "recordedWorkMinutes": 0,
    "provisionalWorkMinutes": 0, "engineHours": 0, "engineHoursAllocations": 0
  },
  "utilization": { "available": false, "reason": "ELIGIBLE_OPERATING_TIME_NOT_CONFIGURED", "detail": "…" },
  "recentCompleted": [{ "allocationId": "…", "code": "…", "machineId": "…",
                        "actualReleaseAt": "ISO", "completionReport": { "id": "…", "status": "…" } | null }]
}
```

Date bases (explicit, per spec):

- **submitted** = `MachineRequest.submittedAt` in period.
- **decided** = `MachineRequestEvent.createdAt` in period for actions
  `ACCEPTED | REJECTED | CANCELLED | EXPIRED` (the request row has no decision
  timestamp — append-only event time is the honest basis).
- **current queues / allocations** = live snapshot, period-independent.

Hours:

- `bookedMinutes` = reserved window ∩ period, per allocation (overlap is
  impossible — DB exclusion constraint).
- `recordedWorkMinutes` = finished `[workStartedAt, workFinishedAt]` ∩ period.
- `provisionalWorkMinutes` = same but `workFinishedAt` still null (running).
- `engineHours` = submitted meter-reading deltas (max−min revision per
  allocation); `engineHoursAllocations` = how many contributed.
- Booked ≠ recorded ≠ engine-hours — always reported separately.

Utilization is `available: false` today: booking settings carry no per-machine
eligible-operating-time configuration, so no honest denominator exists. This
is an **unsupported metric**, returned with a reason rather than faked with a
24h assumption.

### `/operators`

```json
{
  "available": true,
  "period": { "basis": "RECORDED_WORK_WINDOW" },
  "summary": {
    "operatorsInScope": 0, "eligible": 0, "siteSuspended": 0,
    "workingInPeriod": 0, "assignedInPeriod": 0,
    "competencyEvidenceGaps": { "pendingReview": 0, "expiringSoon": 0 }
  },
  "items": [{
    "employeeId": "…", "employee": { "…": "public fields" },
    "eligibility": "ACTIVE | INACTIVE | null",
    "siteSuspended": false,
    "engagement": { "sourceKind": "…", "site": { "…" } } | null,
    "recordedWorkMinutes": 0, "provisionalWorkMinutes": 0,
    "allocationCount": 0, "evidenceIncomplete": false
  }],
  "nextCursor": "… | null"
}
```

- Attribution replays each allocation's operator timeline
  (`allocationOperatorTimeline` — same reconstruction as
  `MachineOperatorService.assignmentIntervals`): previous operators keep their
  recorded intervals; reassignment never erases them.
- Legacy rows with no operator events are attributed from allocation creation
  and flagged `evidenceIncomplete: true` — never silently dropped.
- Managed (account-less) operators appear as normal worker records; nothing
  creates Principals, notifications, punches, or payroll rows for them.
- Personal/medical/government-document fields are not part of this payload —
  `employee` carries directory-public fields only.

### `/inspections`

```json
{
  "snapshot": "LIVE",
  "dueWithinDays": 30,
  "tasks": {
    "open": 0,
    "byStatus": {},
    "overdue": 0,
    "departmentPool": 0,
    "escalatedUnassigned": 0,
    "configurationGaps": 0
  },
  "reports": { "inProgress": 0, "submittedAwaitingReview": 0, "returnedForCorrection": 0 },
  "defects": { "open": 0, "bySeverity": {} },
  "safetyHolds": { "active": 0, "provisional": 0, "pendingRelease": 0 },
  "externalExaminations": { "dueSoon": 0, "expired": 0 },
  "maintenance": { "openEpisodes": 0, "byStatus": {}, "pendingReturnToService": 0 },
  "documents": { "expired": 0, "expiringSoon": 0 },
  "drilldowns": {
    "tasks": "/api/v1/machinery-inspections/tasks",
    "reports": "/api/v1/machinery-inspections/reports"
  }
}
```

- `departmentPool` = `DEPARTMENT`-mode tasks with no assignee — the
  machinery/safety pool, distinct from personally-assigned tasks.
- `externalExaminations` use configured `MachineExternalExamination`
  `nextDueAt`/`expiryAt` — no statutory intervals are invented.
- `documents` count `VERIFIED` machine documents by `expiryDate` vs.
  `dueWithinDays` (default 30).
- A passing inspection never releases a hold — `safetyHolds` counts are
  independent of report status, matching domain hold-release rules.

### `/fuel`

Restricted shape first: `{ "available": false, "reason":
"FUEL_LEDGER_VIEW_NOT_EFFECTIVE" }` when no department grants ledger view.

```json
{
  "available": true,
  "costsAuthorized": false,
  "period": { "basis": "POSTED" },
  "stock": { "storages": 0, "postedLitres": 0, "lowStock": 0, "uninitialized": 0 },
  "storages": [
    {
      "id": "…",
      "code": "…",
      "name": "…",
      "siteId": "…",
      "postedBalanceLitres": 0,
      "lowStockThresholdLitres": 0,
      "isLow": false,
      "initialized": true
    }
  ],
  "flows": {
    "openingLitres": 0,
    "inflowsLitres": 0,
    "outflowsLitres": 0,
    "closingLitres": 0,
    "byEntryType": {}
  },
  "inTransit": { "transfers": 0, "litres": 0, "disputed": 0 },
  "requests": { "pendingApproval": 0, "approvedUnissuedLitres": 0 },
  "issues": { "unacknowledged": 0, "disputed": 0 },
  "reconciliation": { "openCases": 0, "byStatus": {} },
  "machineWiseIssuedLitres": [{ "machineId": "…", "litres": 0 }],
  "consumption": {
    "cycles": 0,
    "qualifyingLitres": 0,
    "qualifyingHours": 0,
    "litresPerHour": null,
    "methodMix": {},
    "pendingRecompute": 0,
    "deadRecomputeJobs": 0
  }
}
```

Identity rules enforced:

- `opening + inflows − outflows = closing` = `postedBalanceLitres` — the ledger
  posts; the test suite asserts this reconciliation identity.
- **In-transit is separate from available stock** — never merged into one
  balance. Storage stock, machine tank observations, and in-transit quantities
  are reported as distinct buckets.
- Issued ≠ consumed: `machineWiseIssuedLitres` is ledger issues;
  `consumption` aggregates only compatible `MachineFuelConsumptionCycle`
  rows, split by measurement `methodMix`; `litresPerHour =
qualifyingLitres/qualifyingHours` and is `null` when either is missing —
  never zero.
- `pendingRecompute`/`deadRecomputeJobs` expose recalculation freshness.

### `/action-required`

```json
{
  "items": [
    {
      "kind": "LATE_RETURN",
      "id": "<domain row id — safe>",
      "severity": "HIGH | MEDIUM | LOW",
      "dueAt": "ISO | null",
      "label": "Allocation … past effective end",
      "siteId": "…",
      "hint": { "endpoint": "/api/v1/machinery-allocations/…" }
    }
  ],
  "nextCursor": "… | null"
}
```

Kinds: `REQUEST_REVIEW_PENDING`, `ADJUSTMENT_DECISION_PENDING`, `LATE_RETURN`,
`MISSING_PRE_WORK_REPORT`, `COMPLETION_REVIEW_PENDING`, `INSPECTION_OVERDUE`,
`INSPECTION_ESCALATED_UNASSIGNED`, `HOLD_RELEASE_PENDING`,
`RETURN_TO_SERVICE_PENDING`, `EXTERNAL_EXAM_DUE`, `FUEL_LOW_STOCK`,
`FUEL_ISSUE_UNACKNOWLEDGED`, `FUEL_RECONCILIATION_OPEN` (fuel kinds suppressed
without ledger-view authority). Sorted by severity then due time; each `hint`
points at the authoritative mutation surface — the dashboard itself performs
no mutations.

### `/activity`

Merged stream of `MachineEvent`, `MachineAllocationEvent`, and
`MachineInspectionTaskEvent`, newest first, keyset-paginated by
`(createdAt, id)`. Each item: `{ kind, action, label, siteId, ref,
actorPrincipalId, occurredAt }` where `ref` carries exactly one of
`machineId | allocationId | taskId`.

## Card → drilldown map

| Card                                  | Drilldown                                                               |
| ------------------------------------- | ----------------------------------------------------------------------- |
| Any `byPrimaryStatus`/`byFlag` count  | `GET /fleet/machines?availabilityNow=…&flag=…`                          |
| `pendingRequestReviews`, queue cells  | `GET /machinery-requests?status=…` (existing list API)                  |
| `activeJobs`, `overdueCustody`, hours | `GET /bookings` cells + `GET /machinery-allocations?…`                  |
| `recentCompleted` row                 | `GET /machinery-allocations/{id}` + linked work report                  |
| Operator row                          | `GET /machinery-operators/{employeeId}/work-history` + `/work-summary`  |
| Inspection cells                      | `GET /machinery-inspections/tasks`, `/reports` (linked in `drilldowns`) |
| Fuel storage/machine cells            | `GET /machinery-fuel/storages`, `…/issues`, `…/reconciliation`          |
| Action item                           | `hint.endpoint` — authoritative mutation surface                        |
| Activity row                          | domain detail route via `ref` id                                        |

## Realtime

No dedicated emitters — dashboard reads emit nothing. Reuse the existing
pipeline: domain writes already enqueue outbox notifications → relay →
per-principal WS `/notifications/stream` (`registerAccessRevalidator` handles
revocation). Frontend should treat those messages as **invalidation hints**:
on any machinery notification (booking/custody/work-report/inspection/
operator/fuel), debounce ~2s and refetch the affected section endpoints.

Coverage gaps (documented, poll instead): fuel reconciliation job progress,
meter-reading-only updates, and document expiry transitions emit no domain
notification — poll `/fuel` and `/inspections` on a bounded interval (≥60s)
while the dashboard is open.

Never push full dashboard payloads over the socket; never cache a safety or
booking decision as authoritative — the mutation endpoints remain so.

## Errors

| Status         | Code                                | When                                       |
| -------------- | ----------------------------------- | ------------------------------------------ |
| 401            | `UNAUTHORIZED` / `COMPANY_REQUIRED` | No session / missing `x-company-id`        |
| 403            | —                                   | No `MACHINERY_REQUEST_PORTAL` at any scope |
| 400            | Fastify schema                      | Missing `from`/`to`, malformed types       |
| 422            | `MACHINERY_VALIDATION`              | Period > 93d, inverted window, bad cursor  |
| 200 restricted | `available:false` + `reason`        | Section authority missing (operators/fuel) |
| 200 empty      | `coverage.closedOut: true`          | Filters outside coverage — never widened   |

## Performance notes

- SQL-side `groupBy`/`count` aggregation; no per-row query loops —
  `loadDerivedFleet` is one machine page + four batched loads
  (allocations/placements/episodes/readiness) shared by overview, fleet, and
  machines so cards and drilldowns come from one evaluation.
- Bounded concurrency: per-endpoint `Promise.all` over ≤ ~10 aggregate
  queries; no unbounded fan-out.
- Keyset cursors (`{u:updatedAt,id}` / offset for action-required) — stable
  under concurrent writes.
- Verified on the disposable `erp_test` fixture dataset (2 sites, ~10
  machines, ~15 allocations): every endpoint < 100 ms warm. **Not a
  performance claim** — representative-dataset p50/p95 require a seeded
  production-scale run; the aggregation shape (no N+1, batched readiness,
  index-backed filters) is the design guarantee.
- No caching implemented — every response computes live at `generatedAt`. If
  caching is added later, key by company + effective scope + filters +
  timezone and never share restricted-section results across callers.
