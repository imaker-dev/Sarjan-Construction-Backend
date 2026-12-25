# Machine Availability Browse — M1 API Guide

**Milestone M1** delivers the booking **foundation** (schema, constraints,
requester access, readiness batching) and a **read-only availability browse**.
Authorized department employees can see which machines at their permitted
sites are free now, free in a requested window, and why not — without any
Machinery-department membership.

**Not in M1 — explicitly absent, by design:**
- No request submission (`MachineRequest` mutation APIs)
- No reviewer decisions (accept/reject/hold/clarify/alternative)
- No reservation creation, handover, return, or custody mutation
- No operator assignment, extension, no-show or expiry automation
- `MachineBookingSettings` automation switches (`autoNoShowEnabled`,
  `autoExpireEnabled`) exist in schema only and default **OFF**.

`MachineAllocation` rows can exist only via fixtures/migrations — the three
endpoints below are the complete user-facing surface of this milestone.

All requests: `Authorization: Bearer <token>` + `x-company-id: <uuid>`.

---

## 1. Permission model (two independent gates)

| Layer | Key | Held by |
|---|---|---|
| Route gate (API permission) | `MACHINERY_REQUEST_PORTAL` | `MACHINERY_REQUESTER` (requester placement), `MACHINERY_STAFF`, `COMPANY_OWNER`, `PROJECT_INCHARGE`, `PROJECT_DIRECTOR`, `HO_ADMIN`-adjacent machinery lists |
| Coverage (operation) | `MACHINERY_AVAILABILITY_VIEW` | effective at a department: member dept with the op ACTIVE, leadership-inherited coverage, or a scoped/global operation grant |

`MACHINERY_REQUEST_PORTAL` is a new least-privilege API key. It opens **only**
the availability/schedule browse and (later milestones) the requester's own
request verbs — not submissions/events/QR/provider-registry that
`MACHINERY_MACHINE_READ` exposes. Staff and leadership templates also carry it
so there is a single route gate for everyone.

**Coverage semantics (hardened).** The covered site set is:

```
coverage = approvedSystemRoleScopes ∪ (operationCoverage ∩ apiPermissionScopes)
```

- **Operation coverage** — sites of ACTIVE departments where the *required
  operation* is effective for the actor: `MACHINERY_AVAILABILITY_VIEW` for
  availability reads, `MACHINERY_SCHEDULE_VIEW` for schedule reads.
  Membership, leadership-inherited coverage, and scoped/direct grants all
  resolve through the shared batch evaluator — operation disables,
  department deactivation, ended/future/suspended memberships take effect
  at read time.
- **API-permission scopes** — the actor's readable scopes for
  `MACHINERY_REQUEST_PORTAL` ∪ `MACHINERY_MACHINE_READ`. Operation coverage
  is intersected with this set: an API grant at Site A plus an operation at
  Site B authorizes **neither** — both anchors must agree on a site. A
  company-scoped read permission alone confers *zero* coverage (it is not
  evidence of a privileged identity).
- **Approved system-role scopes** — a closed allowlist of seeded system
  roles (`COMPANY_OWNER`, `HO_ADMIN`, and ungated templates carrying
  machinery read keys: `PROJECT_INCHARGE`, `PROJECT_DIRECTOR`,
  `PROJECT_MANAGER`) keep their scope-read path without a fake membership —
  this is how PI/PD/owner oversight works. A **custom role can never enter
  this set**, so a permission grant alone cannot mint an operation-bypass
  role. Placement-gated roles (`FINANCE_*`, `SAFETY_*`, `MACHINERY_STAFF`,
  `MACHINERY_REQUESTER`) are excluded — for those, only the operation path
  counts, so a disabled operation always wins over a lingering role row.

A portal holder with zero coverage sees `{ items: [], nextCursor: null }` —
never a 403 (which would leak fleet existence). A machine outside coverage
returns **404** on the detail endpoints — same shape as "does not exist".

---

## 2. Endpoints

### `GET /api/v1/machines/availability`

Static path — registered distinctly from `/machines/:id` (Fastify ranks
static segments above parameters; verified by test).

**Query params** (TypeBox-validated):

| Param | Type | Notes |
|---|---|---|
| `siteId` | uuid | must be inside coverage — unauthorized value yields **zero rows**, never widened results |
| `projectId` | uuid | narrows within coverage |
| `categoryId` | uuid | |
| `ownershipType` | `COMPANY_OWNED\|RENTED\|CLIENT_PROVIDED\|SUBCONTRACTOR_PROVIDED` | 400 on unknown value |
| `condition` | `NEW\|GOOD\|FAIR\|POOR\|DAMAGED` | 400 on unknown value |
| `q` | string ≤120 | case-insensitive code/name search |
| `from`, `to` | ISO date-time | **both required together** — defines `requestedSlot`; `to` must be after `from` |
| `availableOnly` | boolean | with `from/to`: only machines whose `requestedSlot.available=true`; without: only `availabilityNow='AVAILABLE'` |
| `cursor` | opaque | keyset cursor from `nextCursor` |
| `limit` | int 1..100 | default 50 |

**Response 200:**

```json
{
  "items": [
    {
      "machine": {
        "id": "…", "code": "MCH-00001", "name": "CAT 320D",
        "subcategory": null,
        "category": { "id": "…", "key": "EXCAVATOR", "name": "Excavator" },
        "photoDocumentId": null,
        "ownershipType": "COMPANY_OWNED",
        "registerState": "ACTIVE_ENTRY",
        "registrationStatus": "REGISTERED",
        "condition": "GOOD",
        "version": 7
      },
      "site": { "id": "…", "code": "SA", "name": "Site A" },
      "projectId": "…",
      "readiness": {
        "state": "READY",
        "blockerCodes": [],
        "advisoryCodes": [],
        "configurationGapCodes": [],
        "activeHoldCount": 0,
        "openCriticalDefects": 0
      },
      "placement": null,
      "openMaintenanceEpisodes": 0,
      "currentAllocation": null,
      "nextReservation": {
        "allocationId": "…", "code": "MA-00007", "status": "RESERVED",
        "reservedStartAt": "…", "reservedEndAt": "…",
        "effectiveStartAt": "…", "effectiveEndAt": "…",
        "requestingDepartment": { "id": "…", "code": "ENG", "name": "Engineering" },
        "operator": null,
        "handoverAt": null, "workStartedAt": null,
        "workFinishedAt": null, "returnedAt": null,
        "late": false
      },
      "availabilityNow": "AVAILABLE",
      "flags": ["RESERVED_FUTURE"],
      "requestedSlot": null,
      "estimatedNextAvailableAt": null,
      "evaluatedAt": "2026-12-25T…Z"
    }
  ],
  "nextCursor": "eyJ1…",
  "evaluatedAt": "2026-12-25T…Z"
}
```

### `GET /api/v1/machines/:id/availability`

Same item object, single machine, wrapped as `{ item, evaluatedAt }`.
Optional `from`/`to` fill `requestedSlot`. 404 outside coverage.

### `GET /api/v1/machines/:id/schedule`

```json
{
  "machine": { … }, "site": { … },
  "availabilityNow": "IN_USE", "flags": ["IN_USE"],
  "readiness": { … },
  "timeline": [
    { "allocationId": "…", "code": "…", "status": "HANDED_OVER",
      "reservedStartAt": "…", "reservedEndAt": "…",
      "effectiveStartAt": "…", "effectiveEndAt": "…",
      "requestingDepartment": { … }, "operator": { "id": "…", "employeeCode": "…", "displayName": "…" },
      "handoverAt": "…", "workStartedAt": null, "workFinishedAt": null,
      "returnedAt": null, "returnConfirmedAt": null, "late": false }
  ],
  "openPlacements": [ { "id": "…", "kind": "GARAGE", "placedAt": "…" } ],
  "openMaintenanceEpisodes": [ { "id": "…", "status": "OPEN" } ],
  "activeHolds": [ { "id": "…", "source": "MANUAL", "provisional": false, "appliedAt": "…" } ],
  "evaluatedAt": "…"
}
```

Window semantics: `from`+`to` → overlapping lookup (`to` must be after
`from`, span ≤ 731 days); `from` alone → upcoming open-ended; `to` alone →
history before that bound; neither → full timeline. The timeline is
keyset-paginated on `(effectiveStartAt, id) ASC` via `limit` (default 50,
max 200) + `cursor` → `nextCursor`. 404 outside coverage; 422 on inverted
or oversized windows and invalid cursors. Schedule reads require
`MACHINERY_SCHEDULE_VIEW` (availability coverage alone is not enough).

---

## 3. Derived status — `availabilityNow` + `flags`

Concurrent facts are never collapsed into one label: `availabilityNow` is the
most actionable state; `flags` carries **every** concurrent fact (an overdue
machine under a safety hold shows `LATE_RETURN` **and** `SAFETY_HOLD`).

| `availabilityNow` | Conditions |
|---|---|
| `AVAILABLE` | `registerState=ACTIVE_ENTRY`, `status=REGISTERED`, readiness `READY`/`READY_WITH_ADVISORY`, no open custody, no covering reservation |
| `RESERVED_NOW` | a `RESERVED` allocation's effective window covers now (not yet handed over) |
| `HANDED_OVER` / `IN_USE` | open physical custody (`returnedAt=null`) within planned end |
| `LATE_RETURN` | open custody past `effectiveEndAt` — distinct, never hidden behind "engaged" |
| `IN_GARAGE` | open placement, otherwise ready |
| `UNDER_MAINTENANCE` | open maintenance episode, otherwise ready (advisory-level) |
| `SAFETY_HOLD` | readiness `NOT_READY` driven by active hold(s) |
| `NOT_READY` | other readiness blockers (missing initial inspection, expired evidence, critical defect, …) |
| `UNKNOWN_CONFIGURATION` | `UNKNOWN_CONFIGURATION_GAP` or missing readiness row |
| `UNAVAILABLE` | register deactivated/retired or registration cancelled/draft |

`flags` (additive): `LATE_RETURN`, `HANDED_OVER`, `IN_USE`, `RESERVED_NOW`,
`RESERVED_FUTURE`, `IN_GARAGE_OR_WORKSHOP`, `MAINTENANCE_OPEN`, `SAFETY_HOLD`,
`CRITICAL_DEFECT`, `REGISTER_<state>`.

**Requested slot** is independent of `availabilityNow`: a machine may be
`AVAILABLE` now and conflicting in the window (and vice-versa). Conflicts are
safe codes + interval bounds only (`RESERVATION_OVERLAP`,
`ALLOCATION_ACTIVE_IN_WINDOW`, `READINESS_NOT_READY`,
`READINESS_CONFIGURATION_GAP`, `REGISTER_NOT_ACTIVE`) — requester, purpose,
and request details are never disclosed. A future reservation never blocks an
unrelated current window — the overlap test is half-open `[start,end)` on the
**effective** (buffered) range, matching the DB exclusion constraint exactly.

`estimatedNextAvailableAt` = `effectiveEndAt` of the busy allocation, or null
when unknown — scheduled end never proves return; late returns report the
missed planned end honestly.

### Errors

| Code | When |
|---|---|
| 400 | invalid enum/UUID, `from` without `to`, `to <= from`, bad cursor |
| 401 | missing/expired JWT |
| 403 | no `MACHINERY_REQUEST_PORTAL` anywhere in scope |
| 404 | machine doesn't exist **or** outside coverage (indistinguishable) |

### Pagination

Keyset `(updatedAt, id) DESC`; `nextCursor=null` when exhausted.
`availableOnly` filtering is derivation-dependent, so the service scans
bounded DB pages until `limit` visible rows are collected or the fleet is
exhausted — later-page machines are never hidden by post-filtering.

---

## 4. Requester provisioning (how employees gain access)

Two legs, both required:

1. **DepartmentOperation** — the 9-key requester allowlist
   (`MACHINERY_REQUEST_VIEW/CREATE/UPDATE/SUBMIT/CANCEL/
   CLARIFICATION_RESPOND/ALTERNATIVE_ACCEPT` + `MACHINERY_AVAILABILITY_VIEW` +
   `MACHINERY_SCHEDULE_VIEW`) is seeded on **every new non-Machinery
   department** (machinery-domain allowlist — unrelated domains, disables and
   custom grants untouched) and backfilled to existing departments by
   `reconcileRequesterDepartmentOps` (`ON CONFLICT DO NOTHING` — a deliberate
   `INACTIVE` op stays disabled; `MACHINERY`-category departments are covered
   by `reconcileMachineryDepartmentOps` and skipped here).
2. **API permission** — the `MACHINERY_REQUESTER` system role
   (`MACHINERY_REQUEST_PORTAL` + `NOTIFICATION_READ`) is auto-granted with
   `grantedVia='PLACEMENT'` at the department's scope when a membership is
   created on a department whose `MACHINERY_REQUEST_CREATE` op is ACTIVE —
   for **any** department category, not only Machinery. Existing employees
   get the same grant via `reconcileRequesterPlacements` (idempotent,
   PLACEMENT-deduped, `grantedByPrincipalId=NULL`).

So after an authorized rollout (`db:reconcile`), an existing Engineering or
Safety employee can immediately browse machines at their department's site —
no Machinery membership involved.

### Provenance — `RoleAssignment.grantedVia`

| Value | Meaning |
|---|---|
| `PLACEMENT` | granted automatically by a membership/placement path — cascade-revocable |
| `ADMIN` | granted by an administrator through access APIs / bootstrap |
| `LEGACY` | every row that predates the column — **unknown origin, not claimed to be verified-manual** |

A manual `ADMIN` grant and a `PLACEMENT` grant for the same
principal/role/scope coexist as **two rows** — ending the membership revokes
only the PLACEMENT row, so the manual entitlement survives (spec: legitimate
independent grants must not silently disappear). The end-membership cascade
now revokes **per scope**: the placement-derived requester row for scope S is
revoked only when no other effective membership still supports S — a Site-B
membership never preserves Site-A access, and multiple Site-A memberships
sustain it. Non-membership end paths (bulk end, transfer-created ends) share
the same helper — a documented gap remains for paths that bypass
`endMembership`; manual grants survive regardless via the provenance split.

Employee suspension/deactivation, department deactivation, operation
disable, and scoped denies take effect at authorization time — nothing here
caches entitlement.

---

## 5. Database integrity (migration `20270225000000_machine_booking_m1`)

- Tenant-safe composite FKs on every repeated `(companyId, *)` reference
  pair — a request/allocation/event can never point across companies.
- `EXCLUDE USING gist` on `(companyId, machineId, tstzrange(effectiveStartAt,
  effectiveEndAt,'[)'))` and the same for `operatorEmployeeId` — two racing
  accepts on the same machine/operator in overlapping windows physically
  cannot both commit (`23P01` → 409 later).
- Partial unique indexes `machine_one_open_custody` /
  `operator_one_open_custody` on `HANDED_OVER`/`IN_USE` — actual physical
  custody is unique **outside** planned bounds (overdue machine still blocks
  a second handover).
- Adjacent intervals are legal (`[)` semantics verified by test).
- `MachineBookingSettings` singleton: buffers (15/15 min default), grace
  windows, horizon — **automation OFF** by default.
- Catalogue: bundle **V6** appends `MACHINERY_REQUEST_HOLD` +
  `MACHINERY_REQUEST_RESUME` (`BUSINESS_PENDING`, non-sensitive,
  non-leadership-inheritable) — V1–V5 contents untouched.
- `RoleAssignmentSource` enum + `grantedVia` column (default `LEGACY` —
  historical rows classified honestly as unknown).
- `SequenceEntityKey` += `MACHINE_REQUEST`, `MACHINE_ALLOCATION` (18 seeded
  sequences total).

## 6. Verification status

`test/integration/machine-availability-m1.test.ts` — **25/25 pass** on real
PostgreSQL+Redis (fresh `erp_test`): requester browse without Machinery
membership, portal gate 403, per-site coverage, owner/PI oversight,
cross-tenant denial, filter narrowing, all derived states, requested-slot
conflicts, `availableOnly` semantics, pagination, safe-DTO projection,
reconcile backfill idempotency + disable preservation + ended-membership
exclusion, and the four DB constraints (machine/operator EXCLUDE overlap,
adjacent legal, one-open-custody outside planned bounds).

Regressions run green: `machine-clearance-b3`, `machine-inspection-b1`,
`machine-inspection-b1-hardening`, `machinery-journeys`, `machinery-phase1`,
`employee-membership`, `employee-access`, `operation-hardening`,
`reconcile-rollback` (assertion hardened for shared-DB runs), full unit suite
(1583) after fakes/catalogue/sequence-count updates.

Query behavior: availability list runs a **constant** query count per page —
coverage (≤4 grouped queries) + page scan (1 query per `limit`-sized batch) +
enrichment (5 batched queries: allocations/placements/episodes/holds +
readiness-batch ~12 grouped + site/category/photo/dept/employee lookups). No
N+1; measured on the 11-machine synthetic fleet at ~10–30 ms/page in test.
Latency numbers beyond that are not claimed.

## 7. Known limitations (M1 honesty)

- Allocations/reservations exist only as schema + fixtures — **no user-facing
  flow can create them yet** (M2+).
- Readiness is derived-live; there is no mutation gate consuming it yet.
- `workFinishedAt`/`returnedAt`/`returnConfirmedAt` exist but nothing sets
  them — "release" semantics activate with the handover milestone.
- Membership-end requester cascade runs in `endMembership`; other end paths
  (transfer/bulk) are a documented gap for a follow-up.
- Operator assignment is schema-only (`operatorState`, competency link) — no
  assignment workflow yet.
