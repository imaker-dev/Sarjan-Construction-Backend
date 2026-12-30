# Safety Department Dashboard — API & Integration Guide

Read-only scoped aggregates for the Safety department. Twelve small endpoints,
one shared authorization model. No endpoint mutates business state, finalizes
attendance, closes TVT sessions, generates tasks, or emits notifications.

Base path: `/api/v1/safety/dashboard/*` — all endpoints are `GET`.

---

## 1. Actor / access matrix

### 1.1 Route gate (outer boundary)

Every endpoint requires:

- `authenticate` (valid JWT).
- `tenantCompanyGuard` (platform company is never a valid tenant target).
- `requireAnyScopePermission('SAFETY_HAZARD_READ')` — the principal must hold
  `SAFETY_HAZARD_READ` at **any** active scope inside `x-company-id`. This is a
  capability gate only; it grants nothing by itself.

A caller with no `SAFETY_HAZARD_READ` in the target company gets `403`.

### 1.2 Coverage model (what the caller may see)

Identical contract to the Machinery M8 dashboard:

```
coverage = approvedSystemRoleScopes
         ∪ ( sites where SAFETY_DASHBOARD_VIEW is effective
             ∩ readable scopes of SAFETY_HAZARD_READ )
```

- **Approved system roles** (scope-only access, no department anchor):
  `COMPANY_OWNER`, `HO_ADMIN` (company-wide), `PROJECT_INCHARGE`,
  `PROJECT_DIRECTOR` (their project/sites), plus any other ungated template
  role holding `SAFETY_HAZARD_READ`.
- **Placement-gated roles** (`SAFETY_REVIEWER`, `MACHINERY_STAFF`, …) resolve
  coverage **only** through the department-operation path: an effective
  `SAFETY_DASHBOARD_VIEW` operation on a department they actively belong to,
  intersected with their `SAFETY_HAZARD_READ` API scopes. A SITE-scoped op can
  never combine with another site's API permission.
- A permission without an effective operation → **zero coverage** (empty
  results). An operation without the API permission → **zero coverage**.
- Explicit out-of-coverage filters (`siteId`, `projectId`) **fail closed** —
  the request returns empty aggregates, never widened scope.

| Actor | Route gate | Coverage | Hazard audience |
|---|---|---|---|
| Safety employee (dept member) | dept op + role perm | op sites ∩ perm sites | audience clause applies unless privileged ops held |
| PI / PD | template perm | all sites of their project | bypasses audience (leadership) |
| COMPANY_OWNER / HO_ADMIN | role key bypass | company-wide | bypasses audience (privileged) |
| Custom role, perm but no op | passes gate | **empty** | n/a |
| Other company | **403** | n/a | n/a |

### 1.3 Per-section authority (underneath coverage)

| Section | Additional requirement | If missing |
|---|---|---|
| Labour directory stats | any of `EMPLOYEE_DIRECTORY_VIEW`, `LABOUR_RECORD_CREATE`, `LABOUR_PROJECT_ASSIGN`, `LABOUR_CONTRACTOR_LINK`, `LABOUR_QR_SCAN` (owner bypasses) | `{available:false, reason:'LABOUR_DIRECTORY_OPS_REQUIRED'}` |
| TVT | `SAFETY_TVT_SESSION_VIEW` op (owner bypasses) | `{available:false, reason:'TVT_SESSION_VIEW_REQUIRED'}` |
| Corrective actions | any `SAFETY_ACTION_*` / `SAFETY_REPORT_VIEW` / `PROJECT_SAFETY_REPORT_VIEW` op | `{available:false, reason:'CAPA_OPS_REQUIRED…'}` |
| Incidents | `SAFETY_INCIDENT_*` / report-view ops | `{available:false, reason:'INCIDENT_OPS_REQUIRED…'}` |
| Safety inspections | `SAFETY_INSPECTION_*` / report-view ops | `{available:false, reason:'SAFETY_INSPECTION_OPS_REQUIRED'}` |
| Machinery task pool | active SAFETY-dept membership + effective `MACHINERY_INSPECTION_VIEW`/`CONDUCT` on that dept | `{available:false, reason}` |
| Machine safety holds | `MACHINERY_MACHINE_READ` readable scope overlapping covered sites | `{available:false, reason:'MACHINERY_MACHINE_READ_REQUIRED'}` |
| Pending leave count | `LEAVE_APPROVE` scope covering every selected site | `{available:false, reason:'LEAVE_APPROVE_*'}` |
| Hazard rows | hazard audience clause (below) | rows silently filtered |

Restricted sections return `{available:false, reason}` — never fabricated
zeros. Sections the caller cannot read simply do not contribute to counts.

### 1.4 Hazard / record audience clause (row-level)

Identical to the operational reads (`SafetyRepository.hazards.list`,
`recordVisibility`):

- `SITE` audience rows pass for anyone in coverage.
- `DEPARTMENT` rows pass only when `audienceDepartmentId` is one of the
  caller's **member** departments.
- `EMPLOYEES` rows pass only via a `SafetyHazardAudienceTarget` /
  `SafetyRecordTarget` pin for the caller's employee id. With no employee
  record, EMPLOYEES-audience rows match nothing.
- Privileged readers bypass: `COMPANY_OWNER`, PI/PD leadership, or any of
  `SAFETY_HAZARD_VIEW|REVIEW`, `SAFETY_RECORD_VIEW|REVIEW|VERIFY`,
  `SAFETY_REPORT_VIEW`, `PROJECT_SAFETY_REPORT_VIEW` ops.

The clause is applied to **every** aggregate surface: counts, group-bys,
period events, activity feed, action queue. Restricted hazards cannot leak
through totals, groupings, feeds, or filters.

### 1.5 What dashboard access never grants

No endpoint returns: LabourProfile fields (DOB, bank, medical —
`LABOUR_SENSITIVE_VIEW` data), Aadhaar/PAN numbers, document images, storage
keys, signed URLs, unrestricted phone numbers, attendance/leave row detail,
or write authority of any kind. Aggregate counts only.

---

## 2. Endpoint list

| Method | Path | Section |
|---|---|---|
| GET | `/api/v1/safety/dashboard/overview` | Summary cards, one per authorized section |
| GET | `/api/v1/safety/dashboard/workforce` | Safety dept members + attendance + leave counts |
| GET | `/api/v1/safety/dashboard/labour` | Labour identities/engagements/cards/onboarding |
| GET | `/api/v1/safety/dashboard/tvt` | TVT sessions + roster aggregates |
| GET | `/api/v1/safety/dashboard/hazards` | Hazards + corrective actions + incidents |
| GET | `/api/v1/safety/dashboard/records` | Daily safety record obligations/status |
| GET | `/api/v1/safety/dashboard/documents` | Employee/contractor document verification+expiry |
| GET | `/api/v1/safety/dashboard/inspections` | Safety inspections + machinery task pool + holds |
| GET | `/api/v1/safety/dashboard/actions` | "My actions" queue (offset cursor) |
| GET | `/api/v1/safety/dashboard/activity` | Recent domain events (time cursor) |
| GET | `/api/v1/safety/dashboard/filter-options` | Authorized filter values + applicability |

## 3. Filters

Common query params (all optional unless noted):

| Param | Type | Applies to |
|---|---|---|
| `siteId` | uuid | all sections; out-of-coverage → empty, not 403 |
| `projectId` | uuid | all sections; same fail-closed rule |
| `businessDate` | `yyyy-mm-dd` | workforce, tvt, records, inspections (overrides per-site local date for ALL sites) |
| `from`+`to` | ISO date-time | **required together**; period events in hazards, labour (new/returning), records (`submittedInPeriod`); max window **93 days** |
| `dueWithinDays` | int 1–365 | labour fitness horizon, documents expiring (default 30) |
| `employeeId` | uuid | labour, documents, hazards(=assignee), CAPA |
| `contractorId` | uuid | labour, documents |
| `skillCategory` | `SKILLED\|UNSKILLED\|ALL_ROUNDER` | labour, documents |
| `severity` | `LOW\|MEDIUM\|HIGH\|CRITICAL` | hazards + CAPA (CAPA maps to `priority`) |
| `status` | string | hazards, CAPA, safety inspections |
| `assignedToMe` | `true\|false` | hazards, CAPA |
| `overdueOnly` | `true\|false` | corrective actions |
| `cursor`, `limit` | pagination | actions (limit≤200, offset cursor), activity (limit≤100, time cursor) |
| `safetyDepartmentId` | uuid | parsed but currently **advisory only** — see §9 |

Validation: `from` without `to` (or `from≥to`, or window >93d, or malformed
`businessDate`) → `422 SAFETY_DASHBOARD_VALIDATION_ERROR`. Unknown query
keys are rejected by TypeBox (`additionalProperties:false`).

**Applicability rule:** filters are only ever applied where listed above —
e.g. `contractorId` never filters hazards; `severity` never filters TVT.
`filter-options.applicability` returns this same matrix to the client.

## 4. Time semantics

- **Live state** (statuses, queues, holds, rosters): as of `generatedAt`.
- **businessDate** per site: `site.timezone ?? project.timezone`; the default
  for the project is validated at write time (typically `Asia/Kolkata`).
  Multi-site results carry `siteDates` / `businessDates` maps so each site's
  rows are matched to **its own** local date — a session/record/leave counts
  only when its stored `businessDate`/`workDate` equals the local date of
  the site it belongs to, never the union of dates.
- **Period `[from,to)`** is wall-clock on `createdAt`/`closedAt`/`submittedAt`,
  independent of business dates.
- **No historical-as-of reconstruction** is claimed — the models do not
  support truthful state rewind; nothing here fakes it.
- Document `expiryDate` (@db.Date) compares against the site-local date —
  matches the existing local-date expiry convention.

## 5. Metric dictionary (condensed)

| Metric | Source | Entity | Included states | Dedup | Notes |
|---|---|---|---|---|---|
| `cards.safetyEmployees` | DepartmentMembership + Employee(status=ACTIVE) | person | in-window membership (startedAt≤now, endedAt∈{null,>now}) in covered SAFETY depts | distinct employeeId | live |
| `cards.labourAtSites` | LabourEngagement | person | status=ACTIVE, startedAt≤now | distinct employeeId | ≠ engagement count |
| `cards.activeEngagements` | LabourEngagement | engagement | ACTIVE | row | overlaps `labourAtSites` — **do not add** |
| `cards.tvtToday.*` | SafetyTvtSession/Expectation | session/row | businessDate = site-local date | per row | gated by TVT op |
| `cards.hazardsOpen` | SafetyHazard | hazard | any status except CLOSED/MITIGATED | row | audience-filtered |
| `cards.hazardsCriticalOpen` | SafetyHazard | hazard | open ∧ severity∈{HIGH,CRITICAL} | row | audience-filtered |
| `cards.capaOverdue` | SafetyCorrectiveAction | action | open status ∧ dueDate < site-local date | row | `null` dueDate never overdue |
| `cards.recordsPendingReview` | SafetyRecord | record | SUBMITTED/UNDER_REVIEW | row | audience-filtered |
| `cards.documentsPendingVerification` | EmployeeDocument (of covered-site ACTIVE labour) | doc row | PENDING | row | logical docs, not versions |
| `cards.machineInspectionsForSafety` | MachineInspectionTask | task | open-ish statuses, dept-pooled or member-assigned | row | eligibility = inbox rule |
| `cards.safetyInspectionsOpen` | SafetyInspection | inspection | DRAFT/IN_PROGRESS/SUBMITTED | row | op-gated |
| `attendance.clockedIn/clockedOut/autoClosed/flagged` | AttendanceSession | session | status≠REJECTED, site-local businessDate | per session | dept-member aggregate only |
| `attendance.missingCheckout` | AttendanceSession | session | IN_PROGRESS ∧ businessDate < local date | per session | stale open = no checkout |
| `attendance.noPunch` | — | member | members with no session today | person | **informational — NOT confirmed absence** |
| `leave.approvedToday` | LeaveRequest | request | APPROVED ∧ covers local date | row | count of requests, not days |
| `leave.pendingRequests` | LeaveRequest | request | PENDING, LEAVE_APPROVE-scoped | row | restricted when scope missing |
| `totals.registeredLabour` | LabourEngagement | person | any engagement at covered sites | distinct employeeId | |
| `totals.onboardingPending` | evaluateLabourOnboarding | person | >0 missing required items | distinct employeeId | checklist = authoritative rule |
| `roster.uniqueExpectedPersons/uniquePresentPersons/uniqueWalkInPersons` | SafetyTvtExpectation | person | today’s sessions | DISTINCT employeeId | multi-session day never double-counts |
| `attendanceRate` | Expectation on **CLOSED** sessions | row | PRESENT/expected | per expected row | `null` when denominator=0 — never 0% substituted |
| `expected.obligations` | SafetyRecordRequirement | obligation | window covers site-local date | siteId+recordTypeId | ACTIVE type alone ≠ obligation |
| `records.missing` | derived | obligation | expected ∧ no non-DRAFT record | siteId+recordTypeId | DRAFT never satisfies |
| `machineryTasks.poolOpen/poolEscalated/assignedToMe/dueToday/upcoming/overdue` | MachineInspectionTask | task | OPEN/ASSIGNED/IN_PROGRESS/RETURNED/ESCALATED_UNASSIGNED/AWAITING_REVIEW | row | overdue = deadlineAt<now |
| `machineSafetyHolds.count` | MachineSafetyHold | hold | ACTIVE | row | machine-read scoped |

Weighted totals are used throughout (counts, not averages of percentages).
`attendanceRate` numerator/denominator are spelled out in the response.

## 6. Card → drilldown map

Every overview card carries `definition`, `timeBasis`, `drilldown.path` and
optional `drilldown.filters`. Drilldown targets:

| Card | Drilldown |
|---|---|
| safetyEmployees | `GET /safety/dashboard/workforce` |
| labourAtSites | `GET /safety/dashboard/labour` |
| activeEngagements | `GET /api/v1/labours` (operational list) |
| tvtToday | `GET /safety/dashboard/tvt` |
| hazardsOpen / hazardsCriticalOpen | `GET /safety/dashboard/hazards` (`?severity=CRITICAL`) |
| capaOverdue | `GET /safety/dashboard/hazards?overdueOnly=true` |
| recordsPendingReview | `GET /safety/dashboard/records` |
| documentsPendingVerification | `GET /safety/dashboard/documents` |
| machineInspectionsForSafety | `GET /safety/dashboard/inspections` |
| safetyInspectionsOpen | `GET /safety/dashboard/inspections` |

Reconciliation rule: a card's value must equal the count derivable from its
drilldown under the same filter — verified in integration tests.

## 7. Response envelope

All sections share:

```jsonc
{
  "generatedAt": "2026-12-30T07:58:01.067Z",   // server UTC instant
  "businessDate": "2026-12-30",                // only when filter.businessDate given
  "period": { "from": "…", "to": "…" },        // only when from+to given
  "available": true | { "available": false, "reason": "…" }  // per section
}
```

Distinguish in UI: `available:true`+zero counts = genuinely empty;
`available:false` = restricted (show reason chip, do NOT render zeros);
missing module = see §9.

## 8. Realtime & polling map

No dashboard-specific emitters exist. Source-of-truth events you can key on:

| Backend emitter | Fires on | Refetch |
|---|---|---|
| `emitHazardNotification` (safety service) | hazard create/assign/resolution/close/return | `hazards`, `overview`, `actions`, `activity` |
| `emitRecordNotification` (records service) | record submit/accept/return | `records`, `overview` |
| TVT outbox dispatches (`tvt/service.ts`) | session schedule/open/close, reminders | `tvt` |
| Labour outbox | registration/engagement/card changes | `labour`, `documents` |
| Inspection outbox (machinery) | task assign/claim/submit/review | `inspections`, `actions` |

Client guidance:

- Debounce bursts (≥500 ms) — one notification may represent a batch.
- On reconnect: refetch `actions` + `activity` with stored cursors.
- **No event exists** for document expiry transitions, fitness expiry, or
  CAPA due-date rollover — these are derived-date states. Poll `documents`
  and `hazards` on a bounded interval (e.g. 60 s while the page is open) or
  on window focus.
- Permission revocation / dept transfer / audience changes take effect on
  the **next read** — there is no dashboard cache, so nothing stale is
  possible. Re-run `filter-options` after a 403/empty jump.

## 9. Known limitations (honest list)

- **Missing modules** (catalogue keys exist, no implementation): PPE
  registers, work permits, audits, SOS/emergency, training sessions,
  equipment calibration, incident severity classification for rate
  computation. The dashboard returns **no cards** for these — there is no
  authoritative data; zeros would be misleading.
- `hazards.overdue` → `{supported:false}` (hazards carry no due-date field;
  overdue lives on corrective actions).
- `hazards.assignedToMyDepartment` → `{supported:false}` (assignment is
  per-employee only).
- `incidents` never yields frequency rates — no reliable exposure-hour
  denominator exists.
- `noPunch` is informational only — a missing punch is not confirmed
  absence under the attendance model.
- `safetyDepartmentId` filter is accepted but only influences membership
  scoping indirectly; explicit per-department narrowing is not yet wired.
- `closureTurnaroundHours` is null unless `from`/`to` given and ≥1 closure
  exists — never an invented figure.
- `returningWorkersInPeriod`/`newRegistrationsInPeriod` are `null` without
  a period.
- Action queue uses offset cursor (base64 `{id:<offset>}`) — stable for
  reads within a session; items may shift between pages if underlying
  state changes (acceptable for a live queue).

## 10. Performance notes

- Constant query count per section: groupBy/count facets + batched lookups;
  no per-row queries. `overview` issues ~10 parallel aggregate queries.
- Section reads are uncached by design — permission revocation, department
  transfer and hazard-audience changes are effective immediately.
- Measured on the disposable test rig (small fixture dataset, Dockerized
  Postgres 16 on localhost): each endpoint completed in ~20–80 ms; the full
  21-test suite exercised all endpoints in ~7 s including fixture setup.
  No production-scale benchmarking was performed; date windows are bounded
  (93 days) and list endpoints are cursor/offset capped to keep large
  tenants safe.
- No new indexes were added — existing `@@index([companyId, siteId, status, id])`
  on SafetyHazard and equivalent per-domain indexes cover the predicates used.

## 11. Frontend integration sequence

1. `GET /filter-options` → render filter bar (`sites`, `projects`,
   `safetyDepartments`, `contractors`, `recordTypes`, `enums`,
   `applicability`).
2. `GET /overview` → render cards; cards with `available:false` show the
   reason, not a number.
3. Section panels fetch their own endpoints lazily; pass the current
   filters. Honour `period` semantics: send `from`+`to` only when the user
   picks a range.
4. `GET /actions?limit=N&cursor=…` → infinite-scroll action queue; `hints`
   are advisory — mutations still hit the operational APIs which re-validate.
5. `GET /activity?cursor=…` → recent-events feed; rows carry
   `type/refId/siteId/at` only — resolve labels client-side.
6. Subscribe to notification stream per §8 for invalidation hints; poll
   expiry-derived sections on focus/interval.
