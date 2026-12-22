# Machinery Administration API — Step-by-Step Guide (Admin / PI / PD / Finance)

Complete sequential walkthrough of every API in the machinery-department
administration journey: **company bootstrap → machinery department creation →
employee creation → membership assignment → operation control → invitation →
workforce lifecycle → machine register administration → attendance/leave
oversight → finance touchpoints.**

Audience: **Admin panel (web)** roles — `COMPANY_OWNER`, `HO_ADMIN`,
`FINANCE_MANAGER`/`FINANCE_STAFF`, `PROJECT_INCHARGE` (PI),
`PROJECT_DIRECTOR` (PD). Field/mobile self-service is in
`docs/MACHINERY-EMPLOYEE-MOBILE-API-GUIDE.md`.

Every step shows the exact request and a representative response. Run them top
to bottom — later steps use IDs created by earlier ones.

```
Base URL : http://localhost:3000/api/v1
Auth     : Authorization: Bearer <accessToken>
Tenant   : x-company-id: <company-uuid>     ← required on EVERY tenant call
```

Errors share one envelope: `{ "error": { "code", "message", "requestId" } }`.
`401` missing/expired token · `403` permission/scope/delegation failure ·
`404` unknown **or** invisible to you · `409` stale `expectedVersion` /
illegal state transition · `422` validation failure.

---

## PHASE 0 — Admin bootstrap (runs once per company)

The company owner prepares the org structure every machinery flow depends on:
head office → project → site → delegation switches.

### 0.1 — Admin login

```bash
POST /api/v1/auth/login
Content-Type: application/json

{ "loginId": "owner@acme.com", "password": "Owner@123" }
```

```json
→ 200
{
  "accessToken": "eyJhbGciOi…",
  "refreshToken": "eyJhbGciOi…",
  "tokenType": "Bearer",
  "expiresIn": 900
}
```

Use this token as `$ADMIN` below. When it expires:

```bash
POST /api/v1/auth/refresh
{ "refreshToken": "eyJhbGciOi…" }
→ 200 { "accessToken": "…", "refreshToken": "…", "tokenType": "Bearer", "expiresIn": 900 }
```

### 0.2 — Create the primary head office

```bash
POST /api/v1/org/head-offices
Authorization: Bearer $ADMIN        x-company-id: $CO

{ "code": "HO-01", "name": "Acme HQ", "isPrimary": true,
  "addressLine1": "1 MG Road", "city": "Pune", "state": "MH",
  "pinCode": "411001", "country": "IN" }
```

```json
→ 201
{ "id": "b1c9f6e0-…", "code": "HO-01", "name": "Acme HQ",
  "isPrimary": true, "status": "ACTIVE", "version": 1 }
```

### 0.3 — Create the project

```bash
POST /api/v1/org/projects

{ "code": "P-101", "name": "Skyline Tower", "timezone": "Asia/Kolkata" }
```

```json
→ 201
{ "id": "c2d0a1b1-…", "code": "P-101", "name": "Skyline Tower",
  "status": "ACTIVE", "version": 1 }
```

### 0.4 — Create the site (machines live at sites)

```bash
POST /api/v1/org/sites

{ "projectId": "c2d0a1b1-…", "code": "S-01", "name": "Tower Site A",
  "geoLatitude": 25.5941, "geoLongitude": 85.1376, "geoFenceRadiusM": 300 }
```

```json
→ 201
{ "id": "7c0e8400-…", "code": "S-01", "projectId": "c2d0a1b1-…",
  "status": "ACTIVE", "version": 1 }
```

The geo fields matter: mobile punch-in geofencing and machine site anchoring
both resolve against them.

### 0.5 — Switch ON the delegation flags PI/PD need

Every PI/PD delegated capability is an opt-in switch — all default OFF and
fail closed (`403 DELEGATION_DISABLED`).

```bash
PATCH /api/v1/org/company/delegations          # ORG_COMPANY_UPDATE@COMPANY

{ "expectedVersion": 3,
  "deptManage": true,        # PI/PD creates/manages in-boundary departments
  "placement": true,         # PI/PD places members in in-boundary departments
  "employeeOnboard": true,   # PI/PD onboards employee profiles in-boundary
  "operationManage": true,   # PI/PD manages dept + employee operations in-boundary
  "memberSuspend": true,     # PI/PD suspends/reinstates in-boundary workforce
  "memberExit": true,        # PI/PD exits in-boundary workforce
  "employeeInvite": true }   # PI/PD invites in-boundary department members
```

```json
→ 200 { "deptManage": true, "placement": true, …, "version": 4 }
```

Skip this section entirely if machinery administration stays company-admin
only — the same endpoints then require the company-scope permission and no
switch. **You cannot delegate company/HO-scope targets**
(`403 DELEGATION_NEVER`) — project/site scopes only.

### 0.6 — Grant PI/PD their project roles

PI/PD authority is a scope-bound `RoleAssignment` (`PROJECT_INCHARGE` /
`PROJECT_DIRECTOR` at the project). A project-scoped grant covers that
project **and its child sites**, never unrelated projects. Role templates
already carry `DEPARTMENT_CONFIGURE`, `OPERATION_CONFIGURE`,
`OPERATION_EMPLOYEE_ASSIGN`, `EMPLOYEE_INVITE`, `EMPLOYEE_ONBOARD`,
`EMPLOYEE_MEMBER_MANAGE`, `ATTENDANCE_MANAGE`, `ATTENDANCE_RECORD`,
`LEAVE_APPROVE`, `MACHINERY_*` read/configure permissions — the keys alone
grant nothing write-wise until the switches above are ON.

Role assignments are created through the access-control administration path
by the company owner (see `docs/PI-PD-API.md` Phase A for the full invite →
claim → grant sequence, identical for machinery staff). Each PI/PD also
needs the separate `EMPLOYEE`@COMPANY grant that unlocks self-service
(punch/leave for their own attendance).

---

## PHASE 1 — Machinery department creation

### 1.1 — Create the department (PI, PD, or company admin)

`POST /api/v1/departments` — `DEPARTMENT_CONFIGURE` at the declared scope;
for a scoped PI/PD the `deptManage` switch must be ON.

```bash
POST /api/v1/departments

{ "scopeType": "SITE",
  "scopeId": "7c0e8400-…",
  "code": "MCH",
  "name": "Machinery",
  "category": "MACHINERY" }
```

```json
→ 201
{ "id": "9f1ce2b0-…", "scopeType": "SITE", "siteId": "7c0e8400-…",
  "code": "MCH", "name": "Machinery", "category": "MACHINERY",
  "status": "DRAFT", "version": 1 }
```

`scopeType` ∈ `COMPANY | HEAD_OFFICE | PROJECT | SITE` — a PI typically uses
`SITE` (a child site of their project) or `PROJECT` (covers the whole
project). Out-of-boundary scopes fail `403 ACCESS_DENIED`.

**Automatic operation seeding.** Creation auto-enables the exact, versioned
Machinery operation bundle (`MACHINERY_OPERATION_BUNDLE_CURRENT`, all
`MACHINERY` domain) on the department — including review/approval/
configuration and the sensitive operations. They reach members through
department inheritance only, never through PI/PD role coverage (sensitive
keys are `leadershipInheritable = false`). Unlike other categories, a
MACHINERY department does **not** receive the generic leadership-inheritable
set.

### 1.2 — Activate the department

```bash
POST /api/v1/departments/9f1ce2b0-…/status

{ "to": "ACTIVE", "expectedVersion": 1 }
```

```json
→ 200 { "id": "9f1ce2b0-…", "status": "ACTIVE", "version": 2 }
```

Only ACTIVE departments back operation grants, memberships, and machine
registrations.

### 1.3 — Optional: assign a department head

`headEmployeeId` (on create or `PATCH /departments/:id`) must be an ACTIVE
employee holding an active membership in this department. Head assignment is
governed by `DEPARTMENT_CONFIGURE` + `deptManage` only — no machinery
operation gates it.

### 1.4 — Inspect the seeded bundle

```bash
GET /api/v1/departments/9f1ce2b0-…/operations
→ 200 [ { "operationKey": "MACHINERY_DEPARTMENT_VIEW", "status": "ACTIVE",
          "sensitive": false, "appliesTo": ["COMPANY","HEAD_OFFICE","PROJECT","SITE"] },
        … full bundle … ]
```

`DEPARTMENT_READ` at the department's scope. A scoped reader additionally
needs effective `MACHINERY_DEPARTMENT_VIEW` at that department, else
`403 OPERATION_NOT_ASSIGNED` — the operation gate applies to delegated
readers, never to company-wide `DEPARTMENT_READ` holders.

### 1.5 — Disable/re-enable one operation at the department (rare)

The bundle ships complete; disable only to remove a capability department-wide:

```bash
DELETE /api/v1/departments/9f1ce2b0-…/operations/MACHINERY_FUEL_ISSUE_RECORD
→ 200 { "operationKey": "MACHINERY_FUEL_ISSUE_RECORD", "status": "INACTIVE" }

POST /api/v1/departments/9f1ce2b0-…/operations
{ "operationKey": "MACHINERY_FUEL_ISSUE_RECORD" }
→ 201   # re-enable; duplicate enablement of an ACTIVE key → 409
```

---

## PHASE 2 — Employee creation & membership

Two paths — pick per situation. **2A** creates the employee profile and the
machinery membership atomically (the normal machinery flow). **2B** places
an already-existing company employee into the department.

### 2A — Onboard a new employee straight into the machinery department

`POST /api/v1/departments/:id/onboard` — `EMPLOYEE_ONBOARD` at the
department's scope + the `employeeOnboard` switch **and** — for
MACHINERY-category departments only — the caller must effectively hold
`MACHINERY_EMPLOYEE_ONBOARD` at that department (see PHASE 4 for what
"effectively hold" means).

```bash
POST /api/v1/departments/9f1ce2b0-…/onboard

{ "displayName": "Ramesh Kumar",
  "engagementType": "PERMANENT",
  "designation": "Excavator Operator",
  "tradeCategory": "OPERATOR",
  "joiningDate": "2027-02-10",
  "contactPhone": "+9198…",               # optional
  "employeeCode": "MCH-001" }             # optional — sequence-generated when omitted
```

```json
→ 201
{ "employee": { "id": "b3d9f000-…", "employeeCode": "MCH-001",
                "displayName": "Ramesh Kumar", "status": "ACTIVE", "version": 1 },
  "membership": { "id": "mem-…", "departmentId": "9f1ce2b0-…",
                  "isPrimary": true, "endedAt": null, "version": 1 } }
```

`engagementType` ∈ `PERMANENT | CONTRACT | DAILY_WAGE | …` (platform enum).
On placement the member receives all currently-enabled bundle operations **by
derivation through the membership** — no assignment rows are materialized.

### 2A′ — Company admin variant: bare employee profile

Company administration can also create a profile without membership
(`EMPLOYEE_MANAGE`@COMPANY) and place memberships afterwards:

```bash
POST /api/v1/employees

{ "displayName": "Suresh Yadav", "engagementType": "PERMANENT",
  "designation": "Crane Operator", "joiningDate": "2027-02-10",
  "contactPhone": "+9197…", "contactEmail": "suresh@example.com" }
→ 201 { "id": "c4e0a111-…", "employeeCode": "EMP-00042", "status": "ACTIVE", "version": 1 }
```

### 2B — Place an existing employee into the machinery department

`POST /api/v1/departments/:id/members` — `EMPLOYEE_MEMBER_MANAGE` at the
scope + `placement` switch + effective `MACHINERY_EMPLOYEE_MEMBERSHIP_MANAGE`
at the department.

```bash
POST /api/v1/departments/9f1ce2b0-…/members

{ "employeeId": "c4e0a111-…", "isPrimary": true }
```

```json
→ 201
{ "id": "mem-…", "employeeId": "c4e0a111-…",
  "departmentId": "9f1ce2b0-…", "isPrimary": true,
  "startedAt": "2027-02-10T09:00:00.000Z", "endedAt": null, "version": 1 }
```

`isPrimary: true` demotes the prior active primary membership in the same
transaction. Alternative shape — the employee-centric endpoint does the same
thing (`POST /api/v1/employees/:id/memberships` with
`{ "departmentId": "9f1ce2b0-…", "isPrimary": true }`).

### 2C — List the team

```bash
GET /api/v1/departments/9f1ce2b0-…/members
→ 200 [ { "id": "mem-…", "employeeId": "b3d9f000-…", "isPrimary": true,
          "endedAt": null,
          "employee": { "employeeCode": "MCH-001", "displayName": "Ramesh Kumar",
                        "designation": "Excavator Operator" } } ]
```

Scoped readers need effective `MACHINERY_TEAM_VIEW` at the target department;
machinery rows are filtered out of mixed lists **before pagination** when the
caller lacks coverage.

---

## PHASE 3 — Invitation, claim, and credential activation

An employee profile is not a login. The invite flow issues a one-time claim
link out-of-band (email); the employee sets their own password through it.

### 3.1 — Send the invitation

`EMPLOYEE_INVITE` at the department scope + `employeeInvite` switch. For
MACHINERY-category memberships the caller must additionally hold effective
`MACHINERY_EMPLOYEE_INVITE` at **one** of the employee's active in-boundary
departments.

```bash
POST /api/v1/employees/b3d9f000-…/invite

{ "loginId": "ramesh@example.com", "loginIdType": "EMAIL" }
→ 201 { "status": "INVITED" }         # claim link delivered out-of-band
```

Only **currently effective** memberships count for the gate — a membership
starting in the future or already ended does not authorize.

```bash
POST /api/v1/employees/b3d9f000-…/invite/resend
→ 200 { "status": "INVITED" }         # preserves every existing scoped disable — never restores revoked authority
```

### 3.2 — What the employee does (for reference — full detail in the mobile guide)

```bash
GET  /api/v1/auth/claim/verify?token=<claim-token>     → 200 { "valid": true, … }
POST /api/v1/auth/claim        { "token": "<claim-token>", "password": "…" }
POST /api/v1/auth/login        { "loginId": "ramesh@example.com", "password": "…" }
```

The shared claim path assigns the base employee self-service role — nothing
machinery-specific exists or is needed.

---

## PHASE 4 — Per-employee operation control

Membership inheritance covers the whole bundle. Use these endpoints to
**carve out exceptions per employee per department** — never to build up
coverage piecemeal.

### 4.1 — Inspect effective operations

```bash
GET /api/v1/employees/b3d9f000-…/operations
→ 200 [
  { "operationKey": "MACHINERY_FUEL_ISSUE_RECORD",
    "departmentId": "9f1ce2b0-…", "status": "ACTIVE",
    "inherited": true, "source": "DEPARTMENT",      // DEPARTMENT | DIRECT | ROLE
    "endpointPending": true,                        // business route not implemented yet
    "scopedOverrides": [ { "departmentId": "9f1ce2b0-…", "status": "INACTIVE" } ],
    "effectiveOnlyWith": { … } } ]
```

`source` distinguishes department inheritance / direct grant / role coverage;
`scopedOverrides` shows exactly which departments suppress the key.

### 4.2 — Grant one operation explicitly (exceptional)

Strict subset rule: the operation must be enabled on at least one ACTIVE
department the employee is a member of, and — for machinery-scoped grants —
a valid **eligibility basis** must exist (active membership at the target
department, PI/PD leadership covering it, or active membership at another
ACTIVE department of the same site). The basis is recorded on the row with
its concrete relationship attribution and **re-verified at every use** —
membership end, transfer, department deactivation, or leadership loss kills
the authority immediately with no revoke write needed.

```bash
POST /api/v1/employees/b3d9f000-…/operations
      # OPERATION_EMPLOYEE_ASSIGN + operationManage switch + boundary

{ "operationKey": "MACHINERY_CHECKLIST_OVERRIDE_PROPOSE",
  "departmentId": "9f1ce2b0-…",
  "expiresAt": null }                 # optional tightening expiry; never silently dropped
→ 201 { "operationKey": "…", "status": "ACTIVE", "departmentId": "9f1ce2b0-…" }
```

### 4.3 — Disable / re-enable (single and bulk)

```bash
# Disable one operation at one department only
POST /api/v1/employees/b3d9f000-…/operations/MACHINERY_FUEL_ISSUE_RECORD/status
{ "status": "INACTIVE", "departmentId": "9f1ce2b0-…" }
→ 200 { "targets": [ { "departmentId": "9f1ce2b0-…", "status": "INACTIVE" } ] }

# Bulk — atomic: everything validated first, one transaction, zero partial writes
POST /api/v1/employees/b3d9f000-…/operations/bulk-status
{ "operationKeys": ["MACHINERY_FUEL_ISSUE_RECORD", "MACHINERY_FUEL_REQUEST_CREATE"],
  "status": "INACTIVE", "departmentId": "9f1ce2b0-…" }
→ 200 { "updated": 2, "results": [ …per-key scopes written… ] }
```

Rules that matter:

- Omitting `departmentId` as a scoped caller writes one scoped row **per
  in-boundary backing department**; the response `targets`/`scopes` arrays
  show exactly what was written. An explicit `departmentId` must be a backing
  department inside your boundary (`403` otherwise).
- Re-enable is the same call with `"status": "ACTIVE"` — it clears the
  suppressing override at that department only.
- **Nobody can mutate their own operation rows** (`403 SELF_OPERATION_MUTATION`).
- Bulk rejection is wholesale: `422 BULK_OPERATION_VALIDATION` with
  `details.errors` per item; nothing is written.
- Writes are idempotent upserts — retries are always safe.
- Revoke entirely: `DELETE /api/v1/employees/:id/operations/:operationKey`.

### 4.4 — Access-change audit

```bash
GET /api/v1/employees/b3d9f000-…/operations/audit?limit=50
→ 200 { "items": [ { "action": "OPERATION_REVOKED_FROM_EMPLOYEE",
                     "operationKey": "MACHINERY_FUEL_ISSUE_RECORD",
                     "departmentId": "9f1ce2b0-…", "occurredAt": "…", "actorId": "…" } ],
        "nextCursor": null }
```

Events are filtered by their own scope attribution — a site-A reader never
sees site-B events. Keyset pagination, `limit` 1–200.

---

## PHASE 5 — Workforce lifecycle (suspend / reinstate / exit / transfer)

Scoped lifecycle — `EMPLOYEE_MEMBER_MANAGE` at the scope, the
`memberSuspend`/`memberExit` switches, and the mapped machinery operation at
the backing department.

```bash
POST /api/v1/org/sites/7c0e8400-…/workforce/b3d9f000-…/suspend
{ "reason": "Misconduct under inquiry", "expectedReturnDate": "2027-03-01" }
      # MACHINERY_EMPLOYEE_SITE_SUSPEND at the backing department

POST /api/v1/org/sites/7c0e8400-…/workforce/b3d9f000-…/reinstate
{ "note": "Cleared" }                  # MACHINERY_EMPLOYEE_SITE_REINSTATE

POST /api/v1/org/sites/7c0e8400-…/workforce/b3d9f000-…/exit
{ "reason": "Resigned" }               # MACHINERY_EMPLOYEE_SITE_EXIT
```

Suspension/exit end the memberships — inheritance stops **immediately**;
scoped override rows persist unchanged. Project-scope variants exist at
`/org/projects/:id/workforce/:employeeId/*`. End one membership directly with
`POST /api/v1/employees/:id/memberships/:membershipId/end`.

**Transfer** — membership management at both departments +
`MACHINERY_EMPLOYEE_MEMBERSHIP_MANAGE`:

```bash
POST /api/v1/departments/9f1ce2b0-…/members/<membershipId>/transfer
{ "toDepartmentId": "aa00bb11-…", "expectedVersion": 2, "isPrimary": true }
```

Fresh-assignment policy: full bundle coverage at the destination; scoped
disables stay behind at the source. Rejoining a department after exit never
revives a disable — the scoped row survives.

---

## PHASE 6 — Machine register administration (setup + review)

The full machine-onboarding contract is `docs/MACHINE-ONBOARDING-API.md` —
this section is the administrator's path through it.

### 6.1 — One-time register setup (company scope, `MACHINERY_CATEGORY_CONFIGURE`)

```bash
# Category — the compliance descriptor every machine pins to
POST /api/v1/machinery-categories
{ "key": "EARTHMOVING_EXCAVATOR", "name": "Excavators",
  "requiredDocuments": [ … ], "requiredPhotos": { "min": 4 }, … }
→ 201 { "id": "cat-…", "version": 1, "status": "DRAFT" }

POST /api/v1/machinery-categories/cat-…/publish    { "expectedVersion": 1 }   → 200

# Document types — never a parallel register per machine
POST /api/v1/machinery-document-types
{ "key": "PURCHASE_INVOICE", "name": "Purchase Invoice", "requiresExpiry": false }
→ 201

# Providers — suppliers / rental vendors / client providers
POST /api/v1/machinery-providers
{ "kind": "SUPPLIER", "name": "CAT Dealer East", "contactPhone": "+91…" }
→ 201 { "id": "prov-…" }
```

### 6.2 — Review queue and decision (PI/PD or delegated reviewer)

Registration review requires `MACHINERY_MACHINE_REVIEW` at the site scope
plus the matching registration operation at the backing department.
**Self-approval is denied absolutely** — the revision's submitter can never
act on it, even with full authority.

```bash
GET  /api/v1/machines?siteId=7c0e8400-…&status=SUBMITTED       # the queue

POST /api/v1/machines/<id>/review-start   { "expectedVersion": 5 }
POST /api/v1/machines/<id>/return         { "expectedVersion": 5,
            "returnReason": "Invoice copy illegible — re-attach a clear scan" }
POST /api/v1/machines/<id>/accept         { "expectedVersion": 7,
            "reviewNotes": "verified against physical unit" }
```

Acceptance transitions the machine to `REGISTERED` with register state
`ACTIVE_ENTRY` — a register state only, **never an operational-clearance
signal**. Verify/reject individual documents first when needed:

```bash
POST /api/v1/machines/<id>/documents/<docId>/verify   { "expectedVersion": 1 }
POST /api/v1/machines/<id>/documents/<docId>/reject   { "expectedVersion": 1, "rejectionReason": "illegible scan" }
```

Register lifecycle afterwards (registered machines only):

```bash
POST /api/v1/machines/<id>/register-state
{ "expectedVersion": 8, "registerState": "DEACTIVATED_ENTRY", "reason": "off-hired" }
```

History is fully inspectable — `GET /machines/:id/submissions` (immutable
per-submission snapshots) and `GET /machines/:id/events`.

### 6.3 — Machine Health configuration (company scope, optionally delegated)

Phase A health configuration — starter library, checklist templates,
site/machine overrides, document requirements, resolution previews — is
documented endpoint-by-endpoint in `docs/MACHINE-HEALTH-API.md`, including
read-boundary rules, exact review binding, and the bounded recurrence schema.
Highlights for administrators:

```bash
GET  /api/v1/machinery/health/library                     # starter catalogue + honest provenance
POST /api/v1/machinery/health/library/import              # creates DRAFT templates only — nothing enforces until published
POST /api/v1/machinery/health/checklist-templates         # company or site/machine scoped
POST /api/v1/machinery/health/checklist-templates/:id/publish
GET  /api/v1/machinery/health/machines/<machineId>/checklist-preview   # deterministic dry-run resolution
```

Nothing in Phase A gates acceptance, booking, or readiness — previews only.

---

## PHASE 7 — Workforce attendance & leave oversight

PI/PD review their in-boundary workforce through the shared endpoints —
`ATTENDANCE_MANAGE` / `LEAVE_APPROVE` at the project/site scope. Full field
schemas: `docs/ATTENDANCE-API.md`, `docs/LEAVE-API.md`.

```bash
# Attendance
GET  /api/v1/attendance/sessions?siteId=7c0e8400-…&businessDate=2027-02-10    # day view
GET  /api/v1/attendance/daily-summary?siteId=…&date=…
POST /api/v1/attendance/sessions/:id/regularize          # missed-punch correction — ATTENDANCE_MANAGE
GET  /api/v1/attendance/site-register?siteId=…&month=2027-02   # P/A/L/H/W matrix
GET  /api/v1/attendance/muster-roll?siteId=…&month=…

# Leave review queue
GET  /api/v1/leave/requests?siteId=7c0e8400-…&status=PENDING
GET  /api/v1/leave/balances/<employeeId>?leaveType=CASUAL&year=2027
POST /api/v1/leave/requests/<id>/review
{ "action": "APPROVE", "remarks": "Crew covered", "expectedVersion": 1 }
# action ∈ APPROVE | REJECT | RETURN — REJECT/RETURN require remarks
```

A PI's **own** leave routes to company approvers — scoped approvers can never
decide their own requests. When the company opts in `leavePolicyManage`, a PI
holding `LEAVE_MANAGE`@PROJECT can author site-department policies inside
their grant (`POST/PATCH /leave/policies`) — with the flag OFF, the same
calls fail `403 DELEGATION_DISABLED`.

---

## PHASE 8 — Finance touchpoints

`FINANCE_MANAGER`/`FINANCE_STAFF` hold company-scope read authority across
the machinery landscape — no machinery operation bundle keys are involved
(the bundle deliberately grants no Finance authority).

```bash
GET /api/v1/finance/dashboard
GET /api/v1/finance/projects/<projectId>/costs
GET /api/v1/finance/employees/<employeeId>/attendance-summary?month=2027-02
GET /api/v1/finance/employees/<employeeId>/leave-summary?year=2027
GET /api/v1/finance/projects/<projectId>/budgets
```

Machine ownership records (`owned.purchaseAmount` etc.) are register data
visible through `GET /machines/:id` with the usual scope rules — there is no
finance-write machinery API in the platform today; the 20 machinery-finance
bundle operations are `BUSINESS_ENDPOINT_PENDING` state (assigned capability
metadata awaiting their business APIs in later milestones).

---

## Error codes quick reference

| Code | When |
| --- | --- |
| `403 ACCESS_DENIED` | scope/boundary failure, or target department out of boundary |
| `403 DELEGATION_DISABLED` / `DELEGATION_NEVER` | company switch OFF / target never delegatable (company/HO scopes) |
| `403 OPERATION_NOT_ASSIGNED` | the machinery operation is not effective for the caller at the target department |
| `403 SELF_OPERATION_MUTATION` | actor tried to change their own operation rows |
| `404 EMPLOYEE_OPERATION` | operation not backed for that employee/department, or already in the requested state |
| `409 VERSION_CONFLICT` | stale `expectedVersion` — re-read and retry |
| `422 BULK_OPERATION_VALIDATION` | bulk request rejected wholesale; `details.errors` per item |

Concurrency: mutable resources use `version` + `expectedVersion` optimistic
control — always use the version returned by the preceding call rather than
assuming a fresh entity is at any particular version.

## Related references

- `docs/MACHINERY-EMPLOYEE-MOBILE-API-GUIDE.md` — the field/mobile counterpart
- `docs/MACHINERY-API.md` — machinery operation model, inheritance rules, reconciliation
- `docs/MACHINE-ONBOARDING-API.md` — full machine register contract
- `docs/MACHINE-HEALTH-API.md` — Phase A health configuration
- `docs/PI-PD-API.md` — generic PI/PD bootstrap & scoped administration
- `docs/OPERATION-ACCESS.md` — eligibility-basis authorization model
- `docs/ATTENDANCE-API.md` / `docs/LEAVE-API.md` / `docs/FINANCE-API.md`
