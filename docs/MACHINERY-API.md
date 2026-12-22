# Machinery Department — Phase 1 API Guide

Phase 1 covers **Machinery Department administration only**: a PI or PD creates
and manages project/site-scoped `MACHINERY` departments, onboards machinery
employees, invites them to activate accounts, and controls which operations
each employee may exercise **per department**. Machinery employees use the
**existing shared** attendance, leave, notification, and authentication
APIs — there is no machinery-specific login, employee, attendance, or leave
system, and no `/machinery/*` route exists anywhere in the platform.

**Not in Phase 1:** machinery assets, bookings, fuel transactions, maintenance
workflows, transfers, reports, and dashboards. 269 of the 280 bundle
operations are `BUSINESS_ENDPOINT_PENDING` — they are catalogue metadata and
department-assignment state only, explicitly awaiting their business APIs in
later milestones. The 11 operations backed by existing platform routes are
listed in §4. The authoritative per-key matrix — auto-assignment, route,
enforcement, additional authority, supported actors — is generated from live
catalogue rows in `docs/machinery/PHASE1-OPERATION-MATRIX.md` (regenerate with
`npx tsx prisma/machinery-matrix.ts`; never edit by hand).

All examples use placeholder UUIDs — never credentials or real claim codes.
Every request is `Authorization: Bearer <token>` + `x-company-id: <uuid>`
unless noted otherwise.

## 0. One-time company setup (admin)

The PI/PD delegated capabilities are opt-in switches on the company delegation
policy — all default OFF and fail closed.

```bash
PATCH /api/v1/org/company/delegations            # ORG_COMPANY_UPDATE@COMPANY
{ "expectedVersion": 3,
  "deptManage": true,        # PI/PD creates/manages in-boundary departments
  "placement": true,         # PI/PD places members in in-boundary departments
  "employeeOnboard": true,   # PI/PD onboards employee profiles in-boundary
  "operationManage": true,   # PI/PD manages dept + employee operations in-boundary
  "memberSuspend": true,     # PI/PD suspends/reinstates in-boundary workforce
  "memberExit": true,        # PI/PD exits in-boundary workforce
  "employeeInvite": true }   # PI/PD invites in-boundary department members
```

`PROJECT_INCHARGE` and `PROJECT_DIRECTOR` role templates carry
`DEPARTMENT_CONFIGURE`, `OPERATION_CONFIGURE`, `OPERATION_EMPLOYEE_ASSIGN`,
`EMPLOYEE_INVITE`, `ATTENDANCE_MANAGE`, and `ATTENDANCE_RECORD` — the keys
alone grant nothing; the switches above decide. A project-scoped role grant
covers that project's child sites, never unrelated projects; company/HO
administration remains separately authorized. Existing tenants created before
this release need `npm run db:reconcile` once (idempotent — see §13).

## 1. PI creates and activates a Machinery department

`POST /api/v1/departments` — `DEPARTMENT_CONFIGURE` at the declared scope;
for a scoped PI the `deptManage` switch must be ON.

```bash
POST /api/v1/departments
{ "scopeType": "SITE",
  "scopeId": "7c0e8400-e29b-41d4-a716-446655440101",
  "code": "MCH",
  "name": "Machinery",
  "category": "MACHINERY" }
→ 201 { "id": "9f1ce2b0-3a5d-4c7e-9f2b-9a0a00000010", "scopeType": "SITE",
        "siteId": "7c0e8400-…", "category": "MACHINERY", "status": "DRAFT",
        "version": 1, … }

POST /api/v1/departments/9f1ce2b0-…/status
{ "to": "ACTIVE", "expectedVersion": 1 }
```

**Operation seeding.** Creation auto-enables the exact, versioned Machinery
bundle — `MACHINERY_OPERATION_BUNDLE_V1` (version 1, **280 operations**, all
`MACHINERY` domain, `appliesTo=[COMPANY,HEAD_OFFICE,PROJECT,SITE]`). Unlike
other categories, a `MACHINERY`-category department does **not** receive the
generic leadership-inheritable set. The bundle includes review, approval,
configuration, and the 8 sensitive operations deliberately — they reach
members through department inheritance only, never through PI/PD role
coverage (sensitive keys are `leadershipInheritable=false`). The seven legacy
speculative keys (`MACHINERY_ALLOCATION_REVIEW`, `MACHINERY_BOOKING_REQUEST`,
`MACHINERY_CHECK_IN_OUT_RECORD`, `MACHINERY_DAILY_LOG_SUBMIT`,
`MACHINERY_FUEL_RECORD`, `MACHINERY_MAINTENANCE_REQUEST`,
`PROJECT_MACHINERY_REPORT_VIEW`) remain in the catalogue for existing
integrations but are **not** in the bundle.

Group overview (see `docs/machinery/PHASE1-OPERATION-MAPPING.md` for the full
key-by-key table):

```
 1 Department setup and team administration      12    11 Fuel … consumption        20
 2 Operator registration and qualifications      10    12 Breakdown … response      12
 3 Machinery register and identification         14    13 Maintenance … spare parts 17
 4 Ownership and rental management               13    14 Transfers … location      15
 5 Inspection and safety clearance               13    15 Rental return and off-hire12
 6 Machine requests and booking inbox            13    16 Documents and renewals    11
 7 Availability, queue, and scheduling           12    17 Expenses … bills           8
 8 Allocation, operator assignment, arrival      12    18 Dashboards/reports/export 28
 9 Machine start, running activity, close        14    19 Feedback/complaints/SOS   19
10 Hour-meter and odometer records                7    20 Configuration and admin   18
```

Optional head assignment at creation or later — `headEmployeeId` must be an
ACTIVE employee holding an active membership in this department
(project/site-scoped rule M3). Head assignment is governed by
`DEPARTMENT_CONFIGURE` + the `deptManage` switch only; no Machinery operation
gates it (none is mapped to this route — see §4).

## 2. PD performs the same flow

Identical requests. A `PROJECT_DIRECTOR` holding a project-scoped assignment
creates `MACHINERY` departments at that project or any of its child sites.
Unrelated projects and company/HO scopes are out of boundary and fail closed
(`403 ACCESS_DENIED`; with the switch OFF, `403 DELEGATION_DISABLED`;
company/HO-scope targets are never delegated — `403 DELEGATION_NEVER`).

## 3. New employee onboarding

`POST /api/v1/departments/:id/onboard` — creates the employee profile and the
department membership atomically. Requires `EMPLOYEE_ONBOARD` at the
department's scope + the `employeeOnboard` switch, **and** — for
MACHINERY-category departments only — the caller must effectively hold
`MACHINERY_EMPLOYEE_ONBOARD` **at that department** (see §5 for what
"effectively hold" means).

```bash
POST /api/v1/departments/9f1ce2b0-…/onboard
{ "displayName": "Ramesh Kumar",
  "engagementType": "PERMANENT",
  "designation": "Excavator Operator",
  "tradeCategory": "OPERATOR",
  "joiningDate": "2027-02-10",
  "contactPhone": "+91…",                # optional
  "employeeCode": "MCH-001" }            # optional — sequence-generated when omitted
→ 201 { "employee": { "id": "…", "version": 1, … },
        "membership": { "id": "…", "departmentId": "9f1ce2b0-…" } }
```

On placement the member receives all 280 currently-enabled bundle operations
**by derivation** — no assignment rows are materialized.

## 4. Existing employee placement

`POST /api/v1/departments/:id/members` — places an existing company employee.
Requires `EMPLOYEE_MEMBER_MANAGE` + `placement` switch + effective
`MACHINERY_EMPLOYEE_MEMBERSHIP_MANAGE` at the department.

```bash
POST /api/v1/departments/9f1ce2b0-…/members
{ "employeeId": "b3d9f000-1111-4222-8333-444455556666", "isPrimary": true }
→ 201 { "id": "…", "employeeId": "b3d9f000-…", "departmentId": "9f1ce2b0-…",
        "endedAt": null, "version": 1 }
```

### The 11 platform-route-backed operations

| Operation | Shared route | API permission also required |
| --- | --- | --- |
| `MACHINERY_DEPARTMENT_VIEW` | `GET /api/v1/departments/:id` | `DEPARTMENT_READ` |
| `MACHINERY_TEAM_VIEW` | `GET /api/v1/departments/:id/members` | `DEPARTMENT_READ` |
| `MACHINERY_EMPLOYEE_ONBOARD` | `POST /api/v1/departments/:id/onboard` | `EMPLOYEE_ONBOARD` |
| `MACHINERY_EMPLOYEE_INVITE` | `POST /api/v1/employees/:id/invite` | `EMPLOYEE_INVITE` |
| `MACHINERY_EMPLOYEE_PROFILE_UPDATE` | `PATCH /api/v1/employees/:id` | `EMPLOYEE_MANAGE` |
| `MACHINERY_EMPLOYEE_MEMBERSHIP_MANAGE` | `POST /api/v1/departments/:id/members` | `EMPLOYEE_MEMBER_MANAGE` |
| `MACHINERY_EMPLOYEE_SITE_SUSPEND` | `POST /api/v1/org/sites/:id/workforce/:employeeId/suspend` | `EMPLOYEE_MEMBER_MANAGE` |
| `MACHINERY_EMPLOYEE_SITE_REINSTATE` | `POST /api/v1/org/sites/:id/workforce/:employeeId/reinstate` | `EMPLOYEE_MEMBER_MANAGE` |
| `MACHINERY_EMPLOYEE_SITE_EXIT` | `POST /api/v1/org/sites/:id/workforce/:employeeId/exit` | `EMPLOYEE_MEMBER_MANAGE` |
| `MACHINERY_EMPLOYEE_OPERATION_ASSIGN` | `POST /api/v1/employees/:id/operations` | `OPERATION_EMPLOYEE_ASSIGN` |
| `MACHINERY_EMPLOYEE_OPERATION_REVOKE` | `DELETE /api/v1/employees/:id/operations/:operationKey` | `OPERATION_EMPLOYEE_ASSIGN` |

An operation assignment **never replaces** the API permission or delegation
flag — both layers are enforced. Operations marked `business endpoint
pending` in the mapping table have no enforcing route yet; assigning or
disabling them is meaningful state (ready for the future endpoints) but
currently changes no authorization outcome.

### Read-operation enforcement (`MACHINERY_DEPARTMENT_VIEW` / `MACHINERY_TEAM_VIEW`)

Both read operations **are enforced** on the delegated read path for
MACHINERY-category departments:

- `GET /departments/:id` — a scoped reader must effectively hold
  `MACHINERY_DEPARTMENT_VIEW` **at that department**; otherwise `403 OPERATION_NOT_ASSIGNED`.
- `GET /departments` (list) — machinery rows are filtered **before pagination**:
  only departments where the caller effectively holds the view operation appear.
  Non-machinery rows (SAFETY included) are unaffected byte-for-byte.
- `GET /departments/:id/members` and team/member-count surfaces — scoped readers
  need effective `MACHINERY_TEAM_VIEW` at the target department; team lists scoped
  to mixed departments exclude machinery departments without coverage.
- Evaluation is per target department: coverage through department B never
  authorizes a read at department A once A's grant is disabled.
- **Exemption:** holders of company-wide `DEPARTMENT_READ` / `EMPLOYEE_READ`
  (the administration path) are unaffected — the operation gate applies only to
  scoped (delegated) readers. Coverage derives from membership, PI/PD leadership
  inheritance, or an explicit grant.

`MACHINERY_EMPLOYEE_OPERATION_ASSIGN` / `_REVOKE` are **informational
assignments, not enforced controls**: the operation endpoints are gated by the
platform administration authority (`OPERATION_EMPLOYEE_ASSIGN` permission +
`operationManage` switch + boundary checks), and the machinery operation is never
an input to that decision. The bundle therefore grants no role-management,
company-owner, platform, or Finance authority. Self-mutation is prohibited
universally — a machinery employee cannot restore their own disabled operations
even though administration-labelled keys exist in the automatic bundle.

`MACHINERY_RESPONSIBILITY_ASSIGN` stays `BUSINESS_ENDPOINT_PENDING` on evidence:
department-head assignment is generic org administration (one optional field on
department create/update, governed by `DEPARTMENT_CONFIGURE`, never operation-gated
for any category), while the bundle deliberately contains no org-administration keys.
Machinery-domain responsibility is an asset/operations concept arriving with the
asset milestone — see `docs/machinery/PHASE1-OPERATION-MAPPING.md` for the full
evidence trail.

`MACHINERY_EMPLOYEE_PROFILE_UPDATE` is enforced only on delegated (scoped)
profile mutation paths; `PATCH /employees/:id` itself remains a company-admin
surface (`EMPLOYEE_MANAGE` at company scope) — scoped callers do not reach it
today, so the operation is latent there.

## 5. Invitation, claim, login, logout

Shared flows — no machinery variant exists.

```bash
POST /api/v1/employees/b3d9f000-…/invite           # EMPLOYEE_INVITE@dept-scope + employeeInvite switch
{ "loginId": "ramesh@example.com", "loginIdType": "EMAIL" }
→ 201 { "status": "INVITED", … }                   # claim link delivered out-of-band
```

For MACHINERY-category memberships the inviting caller must additionally hold
effective `MACHINERY_EMPLOYEE_INVITE` at **one** of the employee's active
departments inside the caller's boundary; if the operation is disabled at one
department the gate scans the employee's other active in-boundary memberships
before failing closed. Only **currently effective** memberships count — a
membership whose `startedAt` is in the future or whose `endedAt` has passed
does not authorize; one ending in the future still does. Reinvitation preserves
every existing scoped override — resend never restores revoked authority.
Resend uses the same gate:

```bash
POST /api/v1/employees/b3d9f000-…/invite/resend    → 200 { "status": "INVITED" }
```

Claim and login are the shared endpoints (unauthenticated, rate-limited):

```bash
POST /api/v1/auth/claim/verify   { "token": "<claim-token>" }        → 200 { "valid": true, … }
POST /api/v1/auth/claim          { "token": "<claim-token>", "password": "…", … }
POST /api/v1/auth/login          { "loginId": "ramesh@example.com", "password": "…" }
→ 200 { "accessToken": "…", "refreshToken": "…" }   # or an MFA challenge
POST /api/v1/auth/logout         # bearer — invalidates the session
```

Machinery employees receive the existing base employee access through
onboarding/invitation exactly like Safety employees — the employee self-service
role is assigned by the shared claim/onboarding path, not by anything
machinery-specific.

## 6. Listing the department's complete operation bundle

```bash
GET /api/v1/departments/9f1ce2b0-…/operations
→ 200 [ { "operationKey": "MACHINERY_DEPARTMENT_VIEW", "status": "ACTIVE",
          "name": "…", "sensitive": false, "appliesTo": ["COMPANY", …], … },
        … 280 entries … ]
```

`DEPARTMENT_READ` at the department's own scope target. Expect exactly 280
entries for a bundle-provisioned department.

## 7. Inspecting an employee's scoped effective operations

```bash
GET /api/v1/employees/b3d9f000-…/operations
→ 200 [
  { "operationKey": "MACHINERY_FUEL_ISSUE_RECORD",
    "departmentId": "9f1ce2b0-…",
    "status": "ACTIVE",
    "inherited": true,
    "source": "DEPARTMENT",            // DEPARTMENT | DIRECT | ROLE
    "name": "…", "domain": "MACHINERY",
    "operation": { "key": "…", "sensitive": false, … },
    "endpointPending": true,           // business/shared endpoint not implemented
    "scopedOverrides": [               // present only when scoped rows exist
      { "departmentId": "9f1ce2b0-…", "status": "INACTIVE" } ],
    "effectiveOnlyWith": { … } },      // present only when extra authority is required
  … ]
```

The inspection distinguishes the required facts per row: `source` shows
whether coverage arrives through the department bundle (membership
inheritance), a direct grant, or role coverage; `scopedOverrides` shows which
exact departments suppress (or grant) the key; `effectiveOnlyWith` annotates
operations whose mapped route additionally requires API permission/delegation
authority; `endpointPending: true` marks operations whose business endpoint is
not implemented yet — assigned-but-inert capability state.

Company-wide `EMPLOYEE_READ`, or `EMPLOYEE_READ` at the scope of at least one
department where the employee holds an open membership.

**Effective-operation rules (scoped model).** Each operation key is effective
**per department**:

1. **DEPARTMENT inheritance** — `ACTIVE` operations on `ACTIVE` departments
   with an open membership, minus applicable overrides.
2. **Overrides** — `EmployeeOperation` rows are either *global*
   (`departmentId NULL` — pre-Machinery semantics, dominates everywhere) or
   *scoped* (`departmentId` set — affects only that department). An
   `INACTIVE`/`REVOKED` scoped row suppresses both membership inheritance and
   leadership coverage at that department only. An `ACTIVE` row is never a
   deny — it is a department-attributed grant.
3. **ROLE coverage** — PD/PI leadership inherits non-sensitive,
   `leadershipInheritable` operations live from in-scope departments, minus
   applicable overrides per department. Sensitive keys never flow through
   roles.
4. Multiple departments granting the same operation: coverage at each
   department is independent — a disable at one never bleeds into the other.
   The global union view (`getEffectiveOperations`) still shows the key while
   ANY department covers it, which is why authorization always evaluates the
   target department — never the union.

## 8. Single and bulk disable / re-enable

All endpoints accept an **optional** `departmentId` for scoped targeting. A
company-wide caller omitting it writes a single global row (backward
compatible). A scoped caller (PI/PD with `operationManage`) omitting it writes
one scoped row **per in-boundary backing department**; out-of-boundary backing
departments do not block the write but are not modified either — the response
`scopes`/`targets` arrays show exactly which departments were written. An
explicit `departmentId` is validated: it must be a backing department inside
the caller's boundary (`403` otherwise, `404 EMPLOYEE_OPERATION` when not
backed). Nobody can mutate their own operation rows
(`403 SELF_OPERATION_MUTATION`) — an employee cannot restore their own
disabled authority through these or any other administration path.

```bash
# Disable one operation at one department only
POST /api/v1/employees/b3d9f000-…/operations/MACHINERY_FUEL_ISSUE_RECORD/status
{ "status": "INACTIVE", "departmentId": "9f1ce2b0-…" }
→ 200 { "id": "…", "operationKey": "MACHINERY_FUEL_ISSUE_RECORD",
        "status": "INACTIVE", "inherited": true, "source": "DEPARTMENT",
        "targets": [ { "id": "…", "departmentId": "9f1ce2b0-…", "status": "INACTIVE" } ],
        … }
# `targets` lists every row actually written — one per in-boundary backing
# department for a scoped caller without explicit departmentId.

# Bulk — atomic: every item authorized+validated first, one transaction,
# zero partial writes on any failure
POST /api/v1/employees/b3d9f000-…/operations/bulk-status
{ "operationKeys": ["MACHINERY_FUEL_ISSUE_RECORD", "MACHINERY_FUEL_REQUEST_CREATE"],
  "status": "INACTIVE", "departmentId": "9f1ce2b0-…" }
→ 200 { "employeeId": "b3d9f000-…", "status": "INACTIVE", "updated": 2,
        "results": [
          { "operationKey": "MACHINERY_FUEL_ISSUE_RECORD",
            "scopes": [ { "departmentId": "9f1ce2b0-…", "status": "INACTIVE" } ] },
          { "operationKey": "MACHINERY_FUEL_REQUEST_CREATE",
            "scopes": [ { "departmentId": "9f1ce2b0-…", "status": "INACTIVE" } ] } ] }
```

Bulk rejection is structured — `422 BULK_OPERATION_VALIDATION` with a
`details.errors` array of per-item validation errors; the audit log shows
nothing because nothing was written. Successful bulk writes record one audit
row per operation per department (`OPERATION_ASSIGNED_TO_EMPLOYEE` /
`OPERATION_REVOKED_FROM_EMPLOYEE`). Writes are atomic per request inside a
single transaction; rows are upserted by natural key through partial unique
indexes (`ON CONFLICT … WHERE`), so the request is idempotent — re-sending
the same bulk request converges to the same rows and retries are always
safe. Concurrent writers neither duplicate rows nor abort each other's
transactions.

Re-enable is the same call with `"status": "ACTIVE"`. A re-enable at a
department clears the suppressing override there; a persisting disable at
another department is untouched. Rejoining the same department after exit
never revives access — the scoped row survives membership end and rejoin.
Transfer to another department follows fresh-assignment policy: full bundle
coverage at the new department, because the old disable is scoped to the
department left behind.

## 9. Viewing authorized access-change history

```bash
GET /api/v1/employees/b3d9f000-…/operations/audit?limit=50&cursor=…
→ 200 { "items": [
    { "id": "…", "action": "OPERATION_REVOKED_FROM_EMPLOYEE",
      "operationKey": "MACHINERY_FUEL_ISSUE_RECORD",
      "departmentId": "9f1ce2b0-…",
      "status": "INACTIVE",
      "occurredAt": "2027-02-10T09:30:00.000Z",
      "actorId": "…", "actorType": "USER" } ],
  "nextCursor": "2027-02-10T09:30:00.000Z|<audit-id>" }
```

Each event is filtered by its **own** scope attribution: a caller authorized
at site A does not see events attributed to site B merely because the employee
belongs to both sites. Legacy events carrying no scope attribution remain
visible to company-wide readers only — scoped readers never infer cross-site
meaning from unattributed rows, and no audit row was rewritten. Keyset
pagination on `(occurredAt, id)` — pass `nextCursor` back as `cursor`;
`limit` 1–200, default 50. Responses carry safe fields only — no contact
details.

## 10. Employee punch in/out and leave application

Shared self-service, unchanged — see `docs/ATTENDANCE-API.md` and
`docs/LEAVE-API.md` for full schemas. A machinery operator at a site:

```bash
POST /api/v1/attendance/punch-in    { "siteId": "7c0e8400-…", … }   # geofence per site config
POST /api/v1/attendance/punch-out   { … }
GET  /api/v1/attendance/sessions/active?employeeId=…    # currently punched in?
GET  /api/v1/attendance/sessions?…&cursor=…             # session history (keyset)
POST /api/v1/leave/requests         { "leaveType": "…", "startDate": "…", "endDate": "…", "reason": "…" }
GET  /api/v1/leave/balances/:employeeId
```

Self-service punches and breaks run on the employee's own `ATTENDANCE_RECORD`
permission exactly as for Safety staff; the exact field-level schemas are in
`docs/ATTENDANCE-API.md` §3–6 and `docs/LEAVE-API.md`.

There is no employee self-service attendance-correction-request feature in
the platform today — corrections are applied by authorized managers only
(§11). This gap is shared by all departments including Safety; nothing
machinery-specific substitutes for it.

## 11. PI/PD workforce attendance and leave review

PI/PD review their in-boundary workforce through the same shared endpoints —
`ATTENDANCE_MANAGE`/`LEAVE_REVIEW` at the project/site scope plus the
relevant delegation switches. Their own personal attendance and leave run on
their combined role assignments — PI/PD templates carry `ATTENDANCE_RECORD`
exactly so no broad management permission is needed for self-service.

```bash
GET  /api/v1/attendance/sessions?siteId=7c0e8400-…&businessDate=…   # workforce day view
POST /api/v1/attendance/sessions     # manual missed-session correction — ATTENDANCE_MANAGE
GET  /api/v1/leave/requests?scopeType=SITE&scopeId=…                # review queue
POST /api/v1/leave/requests/:id/review   { "action": "APPROVE", "expectedVersion": 1 }
```

## 12. Suspension, transfer, and reinstatement

Scoped lifecycle endpoints — `EMPLOYEE_MEMBER_MANAGE` at the scope, the
`memberSuspend`/`memberExit` switches, and the mapped machinery operation at
the target department:

```bash
POST /api/v1/org/sites/7c0e8400-…/workforce/b3d9f000-…/suspend
{ "reason": "Misconduct under inquiry", "expectedReturnDate": "2027-03-01" }
POST /api/v1/org/sites/7c0e8400-…/workforce/b3d9f000-…/reinstate   { "note": "Cleared" }
POST /api/v1/org/sites/7c0e8400-…/workforce/b3d9f000-…/exit        { "reason": "Resigned" }
```

`MACHINERY_EMPLOYEE_SITE_SUSPEND` / `_REINSTATE` / `_EXIT` respectively, at
the backing machinery department. Suspension/exit end the memberships, which
ends inheritance immediately; scoped override rows persist unchanged.

Transfer uses the membership transfer endpoint — membership management at
both departments plus `MACHINERY_EMPLOYEE_MEMBERSHIP_MANAGE`:

```bash
POST /api/v1/departments/9f1ce2b0-…/members/<membershipId>/transfer
{ "toDepartmentId": "aa00bb11-…", "expectedVersion": 2, "isPrimary": true }
```

Fresh-assignment policy: full bundle coverage at the destination department;
scoped disables at the source stay behind with the source.

## 13. Provisioning & reconciliation (deployment)

- **New tenants** need nothing — the catalogue migration ships with the
  release and department creation seeds the bundle automatically.
- **Existing tenants**: run `npm run db:reconcile` once with deployment. It
  is idempotent and strictly additive: missing bundle rows are inserted,
  deliberate `INACTIVE` department operations stay inactive, employee
  overrides are structurally untouched, and non-bundle grants (including the
  seven legacy keys) are never removed. Re-running adds nothing.
- **Pre-existing MACHINERY departments** created before this release carry
  the generic default seed. Run `npx tsx prisma/machinery-inventory.ts`
  (read-only) for a per-department report classifying every grant as BUNDLE /
  LEGACY_SPECULATIVE / GENERIC_DEFAULT_HINT / EXPLICIT_GRANT / AMBIGUOUS.
  Timestamp proximity and missing audit rows are provenance **hints** only —
  never proof. Removal of suspected accidental grants is a separate, manually
  reviewed cleanup with its own audit rows; the inventory never writes.
- **Bundle upgrades** are explicit and versioned: a future bundle revision
  ships as a new constant (`MACHINERY_OPERATION_BUNDLE_V2`) with its own
  reviewed migration and reconcile step — never a silent mutation of v1.

## Error codes quick reference

| Code | When |
| --- | --- |
| `403 ACCESS_DENIED` | scope/boundary failure, or target department out of boundary |
| `403 DELEGATION_DISABLED` / `DELEGATION_NEVER` | company switch OFF / target never delegatable |
| `403 OPERATION_NOT_ASSIGNED` | the machinery operation is not effective for the caller at the target department |
| `403 SELF_OPERATION_MUTATION` | actor tried to change their own operation rows |
| `404 EMPLOYEE_OPERATION` | operation not backed for that employee/department, or already in the requested state |
| `409 VERSION_CONFLICT` | `expectedVersion` mismatch — re-read and retry |
| `422 BULK_OPERATION_VALIDATION` | bulk request rejected wholesale; `details` lists per-item errors |

Concurrency: mutable resources (`departments`, `memberships`, employees) use
`version` + `expectedVersion` optimistic control — always use the version
returned by the preceding API call rather than assuming a fresh entity is at
any particular version.
