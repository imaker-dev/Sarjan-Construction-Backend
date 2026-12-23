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

| Code                                           | When                                                                                 |
| ---------------------------------------------- | ------------------------------------------------------------------------------------ |
| `403 ACCESS_DENIED`                            | scope/boundary failure, or target department out of boundary                         |
| `403 DELEGATION_DISABLED` / `DELEGATION_NEVER` | company switch OFF / target never delegatable (company/HO scopes)                    |
| `403 OPERATION_NOT_ASSIGNED`                   | the machinery operation is not effective for the caller at the target department     |
| `403 SELF_OPERATION_MUTATION`                  | actor tried to change their own operation rows                                       |
| `404 EMPLOYEE_OPERATION`                       | operation not backed for that employee/department, or already in the requested state |
| `409 VERSION_CONFLICT`                         | stale `expectedVersion` — re-read and retry                                          |
| `422 BULK_OPERATION_VALIDATION`                | bulk request rejected wholesale; `details.errors` per item                           |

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

---

## PHASE 6A — Scoped PI/PD category management (project/site boundary)

Automatic provisioning gives every tenant the starter catalogue. PI/PD
customize **inside their own project/site subtree only** when the company has
switched on the `machineryCategoryManage` delegation flag (default OFF —
`PATCH /org/companies/:id/delegation-policy`, `ORG_COMPANY_UPDATE` authority).
Company-wide category maintenance stays with company-scope holders and is
never delegated.

Every scoped route: coarse gate `MACHINERY_CATEGORY_CONFIGURE` at any scope;
the service then enforces EITHER company-scope authority OR the delegation
switch + the live permission at the exact target scope, plus scope-chain
validity (site must belong to the project when both are given).

### Create a genuinely local category

```bash
POST /api/v1/machinery-categories/local
{ "key": "tunnel-boring-machines",
  "name": "Tunnel boring machines",
  "descriptor": { "fields": [ … ], "sections": [ … ] },
  "scopeType": "SITE",
  "projectId": "proj-uuid",
  "siteId": "site-uuid" }
→ 201 { "id": "cat-…", "originType": "SITE", "originSiteId": "site-uuid", "status": "DRAFT" }
```

- `originType`/`originProjectId`/`originSiteId` pin the boundary permanently —
  the category never appears in unrelated projects or companies and can be
  pinned only by machines inside its origin subtree.
- The category arrives as `DRAFT` and publishes through the normal
  category publish flow. Its checklist is authored locally — never fabricated
  by copying an unrelated category.

### Disable or re-enable availability inside a scope ("remove")

```bash
PUT /api/v1/machinery-categories/<id>/availability
{ "scopeType": "SITE", "projectId": "proj-uuid", "siteId": "site-uuid",
  "state": "DISABLED",
  "reason": "Tunneling subcontractor demobilized — no TBMs remain on this site",
  "expectedVersion": 0 }
→ 200 { "id": "…", "state": "DISABLED", "version": 1 }
```

- PI/PD removal means **disable for new use inside the authorized scope** —
  the company category is never deleted, and sibling sites/projects are
  unaffected.
- Existing machines, inspection reports, checklist snapshots, and history
  remain fully accessible to authorized users. A disable never bypasses
  required checks for machines already using the category — it blocks only
  NEW registrations pinning the category at that location.
- `expectedVersion` is optional optimistic concurrency on the availability
  row (use `0` when no row exists yet).
- Precedence at a machine location: explicit **SITE** row beats the enclosing
  **PROJECT** row, which beats the inherited company default. `ENABLED` rows
  distinguish an explicit local re-enable from the inherited default — and
  library reconciliation never overwrites either.

```bash
GET /api/v1/machinery-categories/<id>/availability
→ 200 [ { "scopeType": "SITE", "siteId": "…", "state": "DISABLED",
          "reason": "…", "setByPrincipalId": "…", "version": 1, "updatedAt": "…" } ]

GET /api/v1/machinery-categories/<id>/effective-availability?projectId=…&siteId=…
→ 200 { "available": false, "basis": "SITE_DISABLE", "row": { … } }
```

`basis` is one of `INHERITED_DEFAULT` / `SITE_ENABLE` / `SITE_DISABLE` /
`PROJECT_ENABLE` / `PROJECT_DISABLE` / `COMPANY_ARCHIVED` — the frontend
shows exactly why a category is or is not offered at a location, and who set
the row (`setByPrincipalId` + audit history give the who-and-why).

### Archive a local category

```bash
POST /api/v1/machinery-categories/<id>/archive-scoped
{ "expectedVersion": 3, "reason": "TBM scope completed — category retained for history" }
→ 200
```

- Never physical deletion: referenced categories stay readable forever.
- The audit record carries the count of existing machines preserved.
- Company-wide categories are **not** archivable through the scoped path
  (403 `COMPANY_CATEGORY_NOT_LOCAL`) — scoped holders use availability
  disable instead; company holders use the existing company archive route.
- Archival blocks new use everywhere; machines already pinning the category
  keep their pinned revision, documents, and inspection history.

### Machine registration enforcement

Registration validates, inside the same transaction: the category is
PUBLISHED, the machine location sits inside the category's origin boundary
(for local categories), and the effective availability at the machine's
site/project is not DISABLED. Violations fail closed with a field-level
validation error naming the blocking scope.

## PHASE 6B — Scoped local-category editing + competency applicability

### Edit a local category's descriptor and machine types

PI/PD with the `machineryCategoryManage` delegation switch plus live
`MACHINERY_CATEGORY_CONFIGURE` at the category's **origin** scope edits the
working copy of a genuinely local category. Company-wide categories are never
editable here; key, company, origin project/site, and library provenance are
structurally immutable on every path.

```bash
PUT /api/v1/machinery-categories/local/<id>
{ "name": "Site hoists — revised",                         // optional
  "description": "…",                                      // optional, nullable
  "descriptor": {                                          // optional — same validated shape as company categories
    "fields": [],
    "machineTypes": [ { "key": "mobile-crane", "name": "Mobile crane" } ],
    "applicability": { "hasEngine": true }
  },
  "reviewPolicy": { },                                     // optional
  "expectedVersion": 2 }
→ 200 <category>         # stale version → 409 with no partial writes
→ 403                    # company-owned category, out-of-scope actor, or delegation OFF
→ 409                    # machine-type removal refused while machines in service carry the type
```

Rules:

- Editing never re-pins anything: machines keep the immutable revision they
  registered against; the edit reaches future registrations only through
  republication.
- `descriptor.machineTypes` entries are `{key, name}` pairs (unique keys,
  lowercase-hyphen). **Removal is use-guarded**: a type key carried by any
  non-cancelled machine of the category cannot be removed — removal can never
  orphan references or narrow which inspections apply.
- Unknown fields (including `key`, `originSiteId`, `libraryKey`…) are
  rejected with 400 — provenance is server-owned.

### Publish a local category within scope

```bash
POST /api/v1/machinery-categories/local/<id>/publish
{ "expectedVersion": 3 }
→ 200 <category>   # status PUBLISHED, latestRevision incremented
```

Publication mirrors the company rules exactly: a new immutable revision is
minted from the current working copy, existing machines keep their pinned
revisions, archival is irreversible. For **local** categories no company
review is required — scoped authority suffices because the blast radius never
leaves the origin subtree. The readback below says so explicitly.

### Read configuration origin, publication state, and available actions

```bash
GET /api/v1/machinery-categories/<id>/scoped-detail
→ 200 {
  "category": { … },
  "origin": { "originType": "SITE", "originProjectId": "…", "originSiteId": "…",
              "libraryKey": null, "libraryCategoryKey": null, "libraryVersion": null },
  "publicationState": "DRAFT",
  "publicationRequiresCompanyReview": false,
  "availableActions": { "edit": true, "publish": true, "archive": true, "manageAvailability": true }
}
```

The frontend never guesses whether publication needs company review — it is
told, per category, for the calling actor.

### The full local journey

1. `POST /machinery-categories/local` — PI creates the category (DRAFT).
2. `PUT /machinery-categories/local/<id>` — edit descriptors/machine types,
   repeatable with `expectedVersion`.
3. `POST /machinery-categories/local/<id>/publish` — mints immutable revision.
4. `POST /machines` — a registration-authorized member of the backing
   machinery department onboards machines pinning the published revision.
   (Category configuration and asset registration are deliberately distinct
   authorities.)

### Machine-competency applicability — the only path to competency proof

A verified qualification document alone proves **nothing** about inspection
competency. Competency is established only through an explicit, independently
reviewed applicability record binding: employee + exact competency + machine
scope (category/type/manufacturer/model — every non-null dimension must
match) + backing verified document + verification authority + validity
period + evaluation outcome and reason. No equivalences are invented: a
generic certificate never satisfies competent-person or
manufacturer-technician requirements unless a reviewer explicitly approved
that binding, and applicability is never inferred from document type,
membership, assignment, or operation grants.

```bash
# propose (MACHINERY_CATEGORY_CONFIGURE at company scope)
POST /api/v1/machinery/competency-applicabilities
{ "employeeId": "…", "competency": "TRAINED_INSPECTOR",
  "categoryId": null, "machineTypeKey": null, "manufacturerKey": null, "modelKey": null,
  "employeeDocumentId": "…", "validFrom": "2027-01-01", "validUntil": "2028-01-01",
  "submissionNotes": "…" }
→ 201 <applicability>  # status PENDING_REVIEW

# independent review — never the submitter, never the subject
POST /api/v1/machinery/competency-applicabilities/<id>/review
{ "decision": "APPROVED", "reason": "certificate verified with the issuing registry", "expectedVersion": 0 }
→ 200  # approval is refused while the backing document is not VERIFIED + unexpired

# revocation — future evaluations fail closed; history is never rewritten
POST /api/v1/machinery/competency-applicabilities/<id>/revoke
{ "reason": "authorization withdrawn pending retraining", "expectedVersion": 1 }
→ 200

# browse + probe
GET /api/v1/machinery/competency-applicabilities?employeeId=…&competency=…&status=APPROVED
GET /api/v1/machinery/competency-applicabilities/evaluate?employeeId=…&machineId=…&competency=TRAINED_INSPECTOR
→ { "evaluation": { "status": "VERIFIED|UNVERIFIED|EXPIRED|REVOKED", "reason": "…",
                    "applicabilityId": "…", "sourceDocumentType": "…",
                    "verifiedByPrincipalId": "…", "validUntil": "…" } }
```

Evaluation outcomes and their meaning:

- `VERIFIED` — an applicable APPROVED record whose validity period covers
  today AND whose backing document is still VERIFIED and unexpired **at use
  time** (evidence is re-evaluated, never frozen at approval).
- `EXPIRED` — a record exists but its validity period lapsed.
- `REVOKED` — the record was revoked; see the revocation reason.
- `UNVERIFIED` — no usable binding exists. This is the default for every
  unsupported mapping and always blocks competency-dependent acceptance.

Acceptance of non-FAIL verdicts on competency-pinned items requires the
snapshot entry for the **actual answer author** to be VERIFIED. Missing,
empty, malformed, or author-mismatched snapshots fail closed with
`409 COMPETENCY_EVIDENCE_MISSING`. FAIL verdicts are never gated — danger
reporting and automatic protective holds stay open regardless of
qualification state. Historical snapshots are immutable: revoking an
applicability never rewrites an already-accepted report.

## PHASE 6C — Inspection plans (B2-1: configuration, lifecycle, preview ONLY)

> **Execution capability honesty (B2-2):** plan configuration, preview, AND
> automatic occurrence/task generation are implemented. Generation runs ONLY
> while the inspection scheduler worker operates (`NOTIFICATIONS_WORKER=on`,
> or `auto` in production — the same enablement rule as every worker in this
> backend). Activation itself writes nothing synchronously; the worker
> materializes due cycles within a minute, creating occurrences and B1
> inspection tasks with recorded exclusions. **Scheduled advance reminders,
> overdue reminder cadence, escalation dispatch, and overdue dashboards are
> NOT yet implemented (B2-3+)** — reminder offsets and escalation policy are
> stored configuration with no delivery behind them yet. Every detail response
> carries an `executionCapability` field stating exactly this.

Plans configure recurring inspection arrangements for ONE explicitly selected
site (the project is derived server-side). PI/PD project authority covers
child sites through scope descent, but every plan's site is authorized
independently — a project-level UI manages multiple per-site plans; nothing
silently applies one timezone or assignment across unrelated sites.

Authorization is two independent layers, both required:

1. API permission `MACHINERY_MACHINE_MANAGE` at the plan's site (company-wide
   holders pass directly).
2. Operation `MACHINERY_INSPECTION_SCHEDULE_CONFIGURE` effective at EVERY
   backing machinery department of the selection — for empty selections, at
   every ACTIVE machinery department whose scope covers the site. No machinery
   department covering the site → fail closed.
   Reads use `MACHINERY_MACHINE_READ` at the site with the established
   scoped-enumeration read boundary.

### Create a plan — the mandated example

```
POST /api/v1/machinery/inspection/plans
{
  "idempotencyKey": "site-a-monday-safety-v1",
  "name": "Monday safety inspection",
  "purpose": "PERIODIC",                    // PRE_USE|PERIODIC|POST_REPAIR|RELOCATION_REASSEMBLY — never INITIAL_RECEIPT
  "siteId": "<site uuid>",
  "machineSelection": {
    "mode": "ALL_IN_SITE",                  // MACHINE_LIST|CATEGORY|ALL_IN_SITE
    "includeFutureMachines": true           // required explicit bool — false records a frozen initial selection
  },
  "schedule": {
    "kind": "WEEKLY",                       // ONCE|DAILY|WEEKLY|CUSTOM_INTERVAL
    "weekdays": ["MON"],
    "startDate": "2027-03-01",              // site-local civil date
    "dueTimeMinutes": 540,                  // 09:00 local
    "completionDeadlineMinutes": 1020       // 17:00 local — when EARLIER than dueTimeMinutes the deadline falls on the next local day
  },
  "assignmentRule": { "mode": "DEPARTMENT", "departmentId": "<safety dept uuid>" },
  "reminderPolicy": {
    "offsetsMinutes": [15],                 // advance reminders — max 5, unique, 1..10080
    "overdueReminders": { "enabled": true, "intervalMinutes": 240, "maxCount": 6 },
    "escalation": { "enabled": true, "afterMinutesOverdue": 120, "recipientRule": "PI_PD_IN_SCOPE" }
  }
}
→ 201 { plan, idempotent: false }    # retry with same key+payload → 200 idempotent:true; different payload → 409
→ 400 unknown/server-owned field (timezone, projectId, status are never client input)
→ 403 out-of-scope actor or missing SCHEDULE_CONFIGURE at a backing department
→ 422 validation — stable field-tagged errors
```

Assignment modes mirror B1 exactly: `DEPARTMENT` (claimable pool),
`EMPLOYEE` (single lead), `EMPLOYEE_SET` (lead + contributors). The performing
department must be ACTIVE and its scope must cover the site; employees must be
ACTIVE, principal-linked, genuine members of it. **Assignment never grants
operations or competency** — B1 use-time eligibility revalidation stays
authoritative.

### Mandatory interval enforcement — no bypass exists

Recurrence on a **published** template that resolves for a selected machine
is mandatory (drafts and unadopted library suggestions never resolve, so they
never enter the evaluation). When the plan's maximum calendar gap — computed
across the real weekday selection, e.g. [SAT,SUN]-only = 6 days — exceeds any
applicable `intervalDays`, creation/edit/activation/resume is **rejected**
with `422 schedule: the plan's maximum gap … exceeds the mandatory interval …`.
There is no acknowledgment flag; the field is structurally absent and rejected
as an unknown field.

Meter-based (`intervalHours`), trigger-based, and age-banded requirements are
**reported explicitly** in `compliance.unsupported` on detail/preview reads —
no calendar plan ever claims to satisfy them.

### Lifecycle

```
POST /api/v1/machinery/inspection/plans/:id/activate   { expectedVersion }
POST /api/v1/machinery/inspection/plans/:id/pause      { expectedVersion }
POST /api/v1/machinery/inspection/plans/:id/resume     { expectedVersion }
POST /api/v1/machinery/inspection/plans/:id/retire     { expectedVersion }
```

DRAFT→ACTIVE→⇄PAUSED→RETIRED (terminal). Activation and resume re-validate
mandatory intervals against live templates — templates strengthened since the
configuration was written refuse activation. Activation of a non-expanding
(`includeFutureMachines:false`) CATEGORY/ALL_IN_SITE plan freezes the machine
set into a NEW immutable revision. Empty selections activate honestly: the
plan produces nothing until machines arrive (expanding) or forever (frozen) —
surfaced in `compliance.selectionEmpty` and preview warnings.

### Edit + immutable revision history

```
PUT /api/v1/machinery/inspection/plans/:id   { expectedVersion, name?, machineSelection?, schedule?, timezone?, assignmentRule?, reminderPolicy?, changeReason? }
GET /api/v1/machinery/inspection/plans/:id/revisions
```

Every configuration-affecting mutation appends an immutable
`MachineInspectionPlanRevision` snapshot covering site/timezone, selection
rule (+ frozen machine ids), purpose, calendar, assignment, due/deadline, and
reminder/escalation policy — `GET …/revisions` returns the complete
append-only history. Timezone edits are versioned and forward-only.
Non-selection edits carry the recorded machine set over verbatim. Stale
`expectedVersion` → 409; concurrent writes race-safe (exactly one wins).

### Reads + preview

```
GET /api/v1/machinery/inspection/plans?status=&siteId=&purpose=&cursor=&limit=
GET /api/v1/machinery/inspection/plans/:id
GET /api/v1/machinery/inspection/plans/:id/preview?count=1..25
```

Preview returns, per occurrence: site-local date + weekday, local and UTC due
instants, local and UTC deadline instants (`deadlineNextDay` explicit), every
advance-reminder instant in UTC, and DST adjustment records (`GAP_SHIFTED` /
`FOLD_FIRST` + `shiftMinutes`). Plus the applicable revision, compliance
evaluation, and warnings. **Preview has zero side effects** — verified: no
tasks, occurrences, reminders, or notifications are ever created. Calendar
arithmetic is civil (never fixed 24h addition); spring-forward gaps shift to
the first valid instant after the gap, fall-back folds take the first of the
two instants — every adjustment surfaced, never silent.

### What activation actually does now (B2-2 generation semantics)

With the scheduler worker operating, activation makes the plan examinable
within one minute. The materializer then:

- **Materializes owed cycles** as immutable occurrence rows — pinned to the
  exact plan revision whose configuration created them, with site-local date,
  UTC due/deadline instants, timezone, and DST adjustment metadata. Logical
  cycle identity is `(planId, occurrenceDate)` — retries, concurrent
  workers, and plan edits can never duplicate an obligation (structural
  unique constraints are the final line).
- **Fans out one B1 inspection task per selected machine** through the same
  domain machinery as manual tasks — assignment validation, member rows,
  audit, task events, and the established outbox notifications. Tasks carry
  `origin: SCHEDULED`, the occurrence link, due/deadline attribution, and
  use the existing claim/start/report/review workflow unchanged. Checklist
  pinning still happens at task start — never earlier.
- **Records structured exclusions** for machines that receive no task:
  `NOT_REGISTERED`, `TRANSFERRED_OUT`, `IN_GARAGE`, `SAFETY_HOLD`,
  `OPEN_TASK_EXISTS` — each with detail, never silent. Garage/hold skips
  apply ONLY to calendar-periodic purposes; repair/clearance inspections are
  never suppressed. An old incomplete task suppresses duplicate fan-out but
  the later cycle remains its own recorded obligation.
- **Degrades honestly on configuration decay**: departed inspectors,
  deactivated departments, or scope-incompatible assignments birth the task
  into the unassigned pool with an actionable `configurationGap` — work is
  surfaced, never silently lost or falsely authorized.
- **Catch-up is bounded and pause-aware**: cycles missed within the catch-up
  window (default 7 days, company-tunable 1..14) materialize normally; older
  cycles are recorded as `MISSED` rows with zero fan-out — audit truth
  without backlog avalanche. Cycles whose due instant fell inside a durable
  pause period never materialize at all; the pause rows explain the gap.
- **Selection semantics**: frozen selections (`includeFutureMachines: false`)
  use the recorded set verbatim forever; dynamic selections evaluate
  membership exactly once per occurrence at fan-out start and persist the
  snapshot on the occurrence row — machines appearing mid-fanout join the
  NEXT occurrence, never the in-flight one. The snapshot write is conditional
  on the occurrence still being eligible, and `selectionInitializedAt` is an
  explicit initialization marker: an intentionally empty evaluated selection
  is FINAL — retries can never expand it when machines appear afterwards,
  and overlapping workers converge on exactly one snapshot.
- **Edits reconstitute only untouched future work**: a schedule/timezone/
  selection/assignment edit supersedes future occurrences whose tasks are
  all unclaimed with zero recorded work (cancelled with reason
  `PLAN_REVISED`, replaced through lineage rows under the new revision);
  cycles the revised schedule no longer carries are cancelled outright. The
  edit response names every replaced and cancelled occurrence explicitly.
  Anything with a claimant, draft, submission, or started work is preserved
  verbatim — edits never rewrite in-progress obligations. Serialization is
  structural: supersession locks the occurrence row then its task rows in
  that order (the same order fan-out uses) and revalidates claim/start
  events after locking, so a claim committing mid-edit is always seen; a
  cancellation that lands zero rows emits no event, audit, or notification.

### Lifecycle meanings — read them precisely

- `PENDING` occurrence — the obligation exists; fan-out is incomplete or
  not yet started. It says nothing about inspection outcomes.
- `MATERIALIZED` occurrence — task generation/accounting FINISHED: every
  selected machine has either a durable task or a recorded exclusion. It
  does NOT mean any machine passed inspection, or even that any inspection
  happened — an occurrence can materialize with zero tasks (empty
  selection, or every machine excluded).
- Exclusion outcomes (`OPEN_TASK_EXISTS` etc.) are recorded truth about why
  no NEW task was created for that machine in that cycle. In particular
  `OPEN_TASK_EXISTS` means an earlier same-purpose task is still open —
  **the exclusion is not a completed inspection, and the earlier task's
  later completion never retrospectively marks the excluded cycle
  inspected**. The cycle's obligation truth stands as recorded.
- `MISSED` occurrence — the cycle passed unmaterialized beyond the bounded
  catch-up window (worker downtime, never deliberate pause). Audit truth
  with zero fan-out; nothing was inspected.
- `SUPERSEDED`/`CANCELLED` — the obligation was explicitly reconstituted or
  withdrawn by a plan edit, with lineage rows linking replacements.

### Revision-aware scheduling, activation, and tick budgets (hardened)

- **Every historical cycle resolves against the immutable revision in force
  at that cycle's due instant** — never the latest schedule retrospectively.
  Revision effective boundaries partition time; revisions superseded before
  first activation never govern anything. A worker that is down across a
  schedule/weekday/timezone/selection/assignment edit backlogs under the
  OLD revision for pre-edit cycles and the NEW revision only forward.
- **Activation boundary**: obligations begin with cycles whose local date
  is on/after the first-activation local date (in the owning revision's
  timezone). A backdated `startDate` bounds future cycles only — it never
  manufactures pre-activation obligations. Same-activation-date cycles are
  owed even when their due time already passed; their lateness is overdue
  truth for the deadline machinery, not an erased obligation.
  Legacy-row initialization policy: plans whose lifecycle predates the
  `firstActivatedAt` column have no recorded activation instant. The
  boundary then derives per-scan from durable evidence — the earliest
  governing revision's `effectiveFrom` — because cycles before that
  instant could never have been obligations under any configuration. No
  timestamp is invented or written back; the derivation is deterministic
  and auditable from existing rows.
- **Per-tick work is genuinely bounded**: 25 plans/company/tick, 5 new live
  cycles/plan/tick, 10 missed-cycle records/plan/tick, 50 machines/fan-out
  transaction, at most 2 fan-out batches per occurrence per tick, 200
  machine units/plan/tick, 1000 machine units/company/tick, 5 incomplete
  occurrences resumed/plan/tick. A large fleet spreads across ticks in
  cursor order — small plans are never starved. Fan-out retries are bounded
  (25 consecutive batch failures suspend automatic retry — the obligation
  is preserved and surfaces as a persistent error in every tick, never
  deleted and never falsely completed).
- **Failure honesty**: batch failures are classified (expected concurrency
  / retryable infrastructure / persistent) and surface in the tick result
  and worker logs. A tick never reports successful materialization for a
  failed batch; the 60-second claim lease is a work-distribution hint only
  — correctness derives from row locking and conditional writes, so a
  worker outliving its lease can never commit stale lifecycle writes.

Worker operations note: the scheduler runs inside the app process under the
existing `machine-inspection-worker` plugin — no separate deployment unit.
Per-company processing is failure-isolated; crash recovery is structural
because progress is the durable task+exclusion rows themselves.

### Operational occurrence reads and fan-out recovery (B2-2)

```
GET  /api/v1/machinery/inspection/plans/:id/occurrences?status=&cursor=&limit=
POST /api/v1/machinery/inspection/plans/:id/occurrences/:occurrenceId/recover-fanout
```

The occurrences list is the operational diagnostic surface for scheduled
generation — status, occurrence date, frozen selection truth, fan-out
attempt counters, durable suspension state, and exclusion accounting per
cycle. It is a list/detail operational read, not a dashboard.

An occurrence whose fan-out suspends after 25 consecutive batch failures
stops automatic retry durably (`fanoutSuspendedAt` is set once, on the
occurrence row — suspension is durable truth independent of any service
instance's configured threshold, and every automatic processing path
respects it: pending-resume, phase-2 scan, and the in-transaction write
path itself). After the underlying problem is corrected, an authorized
operator recovers the occurrence:

```json
POST /machinery/inspection/plans/<planId>/occurrences/<occurrenceId>/recover-fanout
{}
```

Recovery requires the plan-management authority, locks the occurrence row
FOR UPDATE, refuses non-suspended and non-PENDING occurrences, resets the
failure truth conditionally (a concurrent recovery can never double-reset),
and audits `MACHINE_INSPECTION_OCCURRENCE_FANOUT_RECOVERED`. Recovery
preserves all existing progress — machines already fanned out keep their
tasks and exclusion rows untouched; the next tick resumes exactly the
missing work. Task uniqueness is structural throughout: recovery can never
duplicate a task or an event.

## PHASE 6D — Inspection reminders and escalation (B2-3)

Reminders are durable rows, never timers. Every row binds its task,
occurrence, and the policy snapshot of the revision that generated the
work; every fire is a durable state transition whose outbox event commits
in the SAME transaction as the SENT marker. Dispatch is not delivery:
email/websocket outcomes live in their own durable pipelines and never
mutate reminder or inspection state. SMTP failure can never affect
inspection state or durable inbox delivery.

### Configuration (on the plan's `reminderPolicy`)

```json
{
  "offsetsMinutes": [30, 60],
  "overdueReminders": { "enabled": true, "intervalMinutes": 1440, "maxCount": 3 },
  "escalation": {
    "enabled": true,
    "afterMinutesOverdue": 120,
    "recipientRule": "PI_PD_IN_SCOPE",
    "explicitPrincipalIds": []
  }
}
```

- `offsetsMinutes` — advance reminders before the due instant; each ≤ 10080
  (one week), at most 5 offsets, each firing exactly once.
- `overdueReminders` — after the completion deadline: one row per
  `intervalMinutes`, hard-capped at `maxCount`. **Reminder limits never
  complete, cancel, or delete the outstanding task** — the work remains
  genuinely outstanding.
- `escalation` — exactly one escalation per task ever, to live PI/PD
  oversight in scope (`PI_PD_IN_SCOPE`), the configuring plan-owner
  audience (`PLAN_OWNER` — resolved identically to live oversight), or an
  explicit principal list (`EXPLICIT_PRINCIPALS`) whose membership is
  revalidated for ACTIVE status at fire time.

### Behavioral contract

- Row creation commits in the same fan-out transaction as the task — a
  task never exists without its reminder truth.
- Recipients are NEVER stored on the row: they are re-resolved live at
  fire time against current assignment, department membership, operation
  eligibility, and scope. Reassigned tasks' reminders follow the new
  assignee with no rewrite. Overlapping roles dedupe to exactly one
  notification per principal.
- Department-pool tasks remind the currently eligible pool; individually
  assigned tasks remind the assignee(s).
- `ESCALATED_UNASSIGNED` tasks remain fully eligible for overdue reminders
  and escalation — escalation never ends the cadence.
- `RETURNED` tasks re-enter the active cadence automatically — the same
  rows resume firing; no new rows beyond maxCount are ever created.
  `AWAITING_REVIEW` pauses the cadence without consuming rows.
- Completion/cancellation supersede pending rows in the same terminal
  transaction; fire-time revalidation is the second line for rows claimed
  mid-flight. No event is ever emitted for completed/cancelled work.
- Exactly-once is structural: deterministic event keys
  (`evt:task:{taskId}:UPCOMING:{offset}` / `:DUE` / `:OVERDUE:{seq}` /
  `:ESCALATION`) plus guarded SENDING claims; retries, restarts, and
  concurrent workers can never double-fire.
- **No-burst after downtime**: at most one new overdue row per task per
  pass, scheduled no earlier than the pass instant — missed cadence
  positions are skipped, never backfilled into a notification avalanche.
  The bounded fire batch (100 rows/company/pass) trickles large fleets in
  scheduledFor order.
- Email intent exists for escalation and the FIRST overdue row only;
  advance reminders and overdue repetitions are inbox/socket only. Email
  uses the existing verified-address-only pipeline.
- Users receive only their own authorized inbox/socket notifications —
  delivery-time access revalidation drops revoked recipients entirely.

### Reads

```
GET /api/v1/machinery/inspection/tasks/:id/reminders
```

Same read authority as the task itself. Response:

```json
{
  "reminders": [
    {
      "id": "uuid",
      "kind": "UPCOMING | DUE | OVERDUE | ESCALATION",
      "sequence": 30,
      "scheduledForUtc": "2027-01-10T03:30:00.000Z",
      "status": "PENDING | SENDING | SENT | SUPERSEDED",
      "sentAt": null,
      "eventKey": "evt:task:<taskId>:UPCOMING:30"
    }
  ],
  "contract": "PENDING rows fire at scheduledForUtc; SENT rows carried their outbox event in the same commit; SUPERSEDED rows were terminated by completion/cancellation and never fired"
}
```

### Realtime/socket contract (existing system, documented)

Notification delivery uses the existing outbox → inbox → realtime-gateway
pipeline. Socket frames carry `eventType`, `aggregateType`, `aggregateId`,
`title`, `summary`, and `appPath`; the B2-3/B3 event types are
`MACHINE_INSPECTION_DUE_SOON`, `MACHINE_INSPECTION_OVERDUE`,
`MACHINE_INSPECTION_ESCALATED`, `MACHINE_EXTERNAL_EXAM_EXPIRING`,
`MACHINE_EXTERNAL_EXAM_EXPIRED`, `MACHINE_OPERATIONAL_DOCUMENT_EXPIRED`.
Clients receive frames only for their own principal and only while their
machine-read authority remains valid (delivery-time revalidation).

## PHASE 6E — External examinations, hold release, return to service (B3)

### The non-negotiable rules

- **Uploading is never verification.** Only VERIFIED, machine-matching,
  non-expired, non-superseded examinations count as clearance. Unverified,
  rejected, expired, superseded, or mismatched evidence never satisfies
  anything.
- **The verifier is always distinct from the submitter** — enforced hard.
- **No statutory intervals exist in the system.** Validity is what the
  examiner stated (`expiryAt`/`nextDueAt`), or an explicit company-policy
  default (`defaultValidityMonths` on the requirement, labeled company
  policy, never represented as law). When neither exists, the requirement
  is an explicit `EXAMINATION_VALIDITY_INDETERMINATE` configuration gap.
- **Repair completion and passing inspections are evidence inputs only.**
  Nothing ever releases a hold automatically. Closing a maintenance
  episode or garage placement never clears holds and never authorizes
  operation.
- **Every decision snapshots its exact inputs**; readiness is derived live,
  never stored — later evidence expiry or new holds degrade it honestly
  without mutating history.
- PI/PD scope never bypasses release authority or separation of duties;
  an inspection assignment grants no authority in this surface.

### Examination requirements — company examination policy

```
POST /api/v1/machinery/examination-requirements
GET  /api/v1/machinery/examination-requirements
POST /api/v1/machinery/examination-requirements/:requirementId/deactivate
```

Create body (strict — unknown/server-owned fields rejected):

```json
{
  "idempotencyKey": "examreq-lifting-2027-01",
  "examinationType": "THOROUGH_EXAMINATION",
  "categoryId": "uuid-or-omitted-for-all-categories",
  "blockingForReadiness": true,
  "defaultValidityMonths": 12
}
```

`examinationType` is a company-defined key (2-60 chars). `categoryId`
omitted means the requirement applies to every category.
`blockingForReadiness: false` makes the requirement advisory.
`defaultValidityMonths` (1-240) is explicit company policy applied only
when the examiner stated no validity. Deactivation is forward-looking:
history is never rewritten. API permission: `MACHINERY_MACHINE_MANAGE` at
company scope.

### Recording an examination

```
POST /api/v1/machines/:machineId/external-examinations
```

API permission `MACHINERY_MACHINE_MANAGE` + operation
`MACHINERY_EXTERNAL_EXAM_RECORD` at the machine's backing machinery
department. Body:

```json
{
  "idempotencyKey": "exam-2027-01-10-exc114",
  "examinationType": "THOROUGH_EXAMINATION",
  "agencyName": "National Lifting Inspectors Pvt Ltd",
  "examinerName": "R. Examiner",
  "examinerQualification": "Competent person — lifting equipment",
  "examinerAccreditation": "NABCB accredited",
  "qualificationDocumentIds": ["uuid"],
  "reportNumber": "NLI-2027-01142",
  "certificateNumber": "CERT-9918",
  "examinationAt": "2027-01-08T10:00:00.000Z",
  "nextDueAt": "2028-01-08T10:00:00.000Z",
  "expiryAt": "2028-01-08T10:00:00.000Z",
  "examinationScope": "Full thorough examination of lifting machinery",
  "referencedStandard": "company-specified standard reference",
  "result": "PASS",
  "limitations": "free text, optional",
  "defectsSummary": "free text, optional",
  "requiredFollowUp": "free text, optional",
  "documentIds": ["uuid", "uuid"],
  "attachmentDescription": "optional",
  "supersedesExaminationId": "uuid-of-replaced-exam-same-machine-only"
}
```

`result` enum: `PASS | PASS_WITH_CONDITIONS | FAIL | LIMITED`. Required:
`idempotencyKey` (8-80 chars), `examinationType`, `agencyName`,
`examinerName` (an internal signature is never an external examination),
`reportNumber`, `examinationAt`, `result`. Server-derived: verification
state, verifier identity, timestamps, machine/site/project binding.
Every evidence document (`documentIds`, `qualificationDocumentIds`) must
exist in-company in AVAILABLE state — quarantined or uploading scans are
never evidence. The replacement chain (`supersedesExaminationId`)
preserves full history: a superseded examination stops counting the moment
its replacement exists, even before the replacement is verified.

### Verification — independent, exact-version binding

```
POST /api/v1/machines/:machineId/external-examinations/:examinationId/verify
```

Operation `MACHINERY_EXTERNAL_EXAM_VERIFY`. Body:

```json
{ "decision": "VERIFIED | REJECTED", "notes": "at least 10 characters, mandatory" }
```

Hard rules: the verifier can never be the submitter
(`SELF_VERIFICATION_PROHIBITED`); the decision binds the exact submitted
evidence version by content hash (SHA-256 over the canonical evidence
fields — any later edit is detectable forever); evidence availability is
revalidated at decision time (a quarantined document blocks verification
with `EVIDENCE_UNAVAILABLE`); decisions are final — corrections use the
replacement chain, never edits. The review row is append-only and carries
the content hash, so the exact basis of every decision is auditable.

```
GET /api/v1/machines/:machineId/external-examinations?cursor=&limit=
```

Keyset-paginated list with full review history per examination.

### Maintenance episodes — repair lifecycle truth

```
POST /api/v1/machines/:machineId/maintenance-episodes
POST /api/v1/machines/:machineId/maintenance-episodes/:episodeId/repair-evidence
POST /api/v1/machines/:machineId/maintenance-episodes/:episodeId/close
GET  /api/v1/machines/:machineId/maintenance-episodes?cursor=&limit=
```

Open body: `idempotencyKey`, `reason` (≥10 chars), optional linkage
`damageReportId`/`safetyHoldId`/`placementId`. Repair evidence:
`expectedVersion` + ≥1 AVAILABLE document. Close: `expectedVersion` +
`closeNotes` (≥10 chars). **Closure is administrative truth only** — the
response and audit both carry the explicit non-effect: holds, placements,
and readiness are entirely unaffected.

### Hold release — request + independent countersign

```
POST /api/v1/machines/:machineId/holds/:holdId/release-requests
GET  /api/v1/machines/:machineId/holds/:holdId/release-requests
POST /api/v1/machines/:machineId/holds/:holdId/release-requests/:requestId/decide
```

Operation `MACHINERY_SAFETY_HOLD_RELEASE` for both endpoints. Request
body: `idempotencyKey`, `reason` (≥10 chars), optional
`evidenceDocumentIds`. Only one PENDING request per hold at a time.
Decision body: `decision` + `notes` (≥10 chars).

Enforced truth:

- `SELF_COUNTERSIGN_PROHIBITED` — the decider is always independent of the
  requester.
- The machine row is locked inside the decision transaction — a concurrent
  new hold serializes deterministically against the evaluation.
- **Critical-finding holds require an ACCEPTED follow-up inspection
  report created after the hold was applied.** A submitted-but-unreviewed
  report is never sufficient. Repair completion is evidence input only.
- Blocking examination/document requirements are re-evaluated live inside
  the decision transaction.
- Evidence documents are revalidated AVAILABLE at decision time — stale
  evidence invalidates the request basis.
- A gate refusal forces the decision to REJECTED with every failure
  recorded in the snapshot — a decider can never override the gate.
- Each hold releases independently: releasing one never touches another.

The decision snapshot (`decisionSnapshotJson`) preserves gate inputs,
failures, hold version, and evaluation instant forever.

### Return to service — request + authorized decision

```
POST /api/v1/machines/:machineId/return-to-service/requests
GET  /api/v1/machines/:machineId/return-to-service/requests?cursor=&limit=
POST /api/v1/machines/:machineId/return-to-service/requests/:requestId/decide
```

Request: operation `MACHINERY_INSPECTION_ASSIGN`. Decide: operation
`MACHINERY_RETURN_TO_SERVICE_AUTHORIZE` — the separation is deliberate.
The full gate evaluates atomically inside the machine-locked transaction:
register state, every active hold, open placements, initial inspection
acceptance, overdue inspection work, open critical damage, examination
currency, document currency, and configuration gaps. Every input is
snapshotted onto the decision row (`gateSnapshotJson`).

**An ACCEPTED decision is a durable record of authorization at that
instant** — readiness remains derived live, so evidence expiring the next
day or a hold applied the next hour degrade operational state honestly.
No booking or machine-start enforcement exists anywhere in the system;
this decision is the contractual input such future APIs would consume.

### Derived readiness

```
GET /api/v1/machines/:machineId/readiness
```

Response shape:

```json
{
  "machineId": "uuid",
  "state": "READY | READY_WITH_ADVISORY | NOT_READY | UNKNOWN_CONFIGURATION_GAP",
  "blockers": [{ "code": "SAFETY_HOLD_ACTIVE", "detail": "..." }],
  "advisories": [{ "code": "MAINTENANCE_EPISODE_OPEN", "detail": "..." }],
  "configurationGaps": [{ "code": "EXAMINATION_POLICY_MISSING", "detail": "..." }],
  "activeHoldCount": 1,
  "openCriticalDefects": 0,
  "evaluatedAt": "2027-01-10T04:00:00.000Z",
  "caveat": "Derived-live evaluation, never a stored status…"
}
```

Blocker codes: `REGISTER_RETIRED`, `REGISTER_DEACTIVATED`,
`REGISTER_CANCELLED`, `SAFETY_HOLD_ACTIVE`, `IN_GARAGE_OR_WORKSHOP`,
`INITIAL_INSPECTION_MISSING`, `INSPECTION_OVERDUE`, `CRITICAL_DEFECT_OPEN`,
`EXTERNAL_EXAMINATION_MISSING`, `EXTERNAL_EXAMINATION_EXPIRED`,
`REQUIRED_DOCUMENT_MISSING`, `REQUIRED_DOCUMENT_EXPIRED`. Gap codes:
`EXAMINATION_POLICY_MISSING` (lifting-capable category with no configured
requirement), `EXAMINATION_VALIDITY_INDETERMINATE` (verified exam with no
stated validity and no company-policy default). Advisory codes:
`MAINTENANCE_EPISODE_OPEN`, non-blocking examination deficiencies.
`UNKNOWN_CONFIGURATION_GAP` means the evaluation cannot honestly resolve —
never a silent pass.

### Expiry monitor

The same worker tick runs a bounded per-company expiry pass (200 rows per
class per tick): verified examinations past/near their stated validity and
verified machine documents past issuer-stated expiry emit deduplicated
notifications (one per examination/document per validity date — structural
eventKey uniqueness across retries, restarts, and concurrent workers) plus
audit rows. The expired-examination class carries email intent to in-scope
PI/PD. **The monitor never releases a hold, never mutates a decision, and
never rewrites readiness** — readiness degrades because it is derived
live. `expiringLeadDays` defaults to 30.

### Machine health history

```
GET /api/v1/machines/:machineId/health-history?cursor=&limit=&kinds=
```

Paginated operational history — inspections, damage, examinations, holds,
placements, episodes, and return-to-service decisions merged in
reverse-chronological order. `kinds` filters to a subset
(`INSPECTION,DAMAGE,EXAMINATION,HOLD,PLACEMENT,EPISODE,RETURN_TO_SERVICE`).
Scope-checked identically to machine reads. This is operational history,
not a dashboard: no aggregation, no charts, no analytics.

### Error codes (B3 surface)

`SELF_VERIFICATION_PROHIBITED`, `SELF_COUNTERSIGN_PROHIBITED`,
`EVIDENCE_UNAVAILABLE`, `OPERATION_DENIED`, `UNKNOWN_FIELD`, plus the
standard validation (`MACHINERY_VALIDATION` with field), conflict
(version/state), and not-found envelopes. Gate refusals are NOT errors —
they are REJECTED decisions with machine-readable `gateFailures`.

## PHASE 6F — Operational task workflow and checklist integration guide

This section documents the exact endpoints an inspector-facing client
consumes. Every example matches the implementation — no invented fields.
Authentication is the standard bearer token plus tenant company context;
every mutation body is strict (unknown fields are rejected with
`UNKNOWN_FIELD`), and `expectedVersion` guards optimistic concurrency.

### The work surface

```
GET /api/v1/machinery/inspection/my-tasks?view=active|history&status=&cursor=&limit=
GET /api/v1/machinery/inspection/department-inbox?cursor=&limit=
GET /api/v1/machinery/inspection/tasks?status=&machineId=&siteId=&purpose=&assignedDepartmentId=&overdueOnly=true&cursor=&limit=
GET /api/v1/machinery/inspection/tasks/:id
GET /api/v1/machinery/inspection/tasks/:id/history
GET /api/v1/machinery/inspection/tasks/:id/reminders
```

- **`my-tasks?view=active`** — the caller's ASSIGNED / IN_PROGRESS /
  RETURNED work. `view=history` returns the caller's submitted/completed
  record (AWAITING_REVIEW / COMPLETED). An INACTIVE employee receives
  nothing from either view — current operational access never derives from
  a stale member row.
- **`department-inbox`** — claimable OPEN / ESCALATED_UNASSIGNED tasks
  assigned to departments where the caller has a CURRENT effective
  membership (`startedAt <= now`, `endedAt` null or future, not suspended,
  ACTIVE department) AND effective `MACHINERY_INSPECTION_CONDUCT` at the
  task's backing machinery department. Eligibility is evaluated BEFORE the
  page is cut — an ineligible leading run never hides later tasks; the
  cursor marks the last examined row.
- **`tasks`** — scoped oversight list. An explicit `siteId` outside the
  caller's readable scope fails CLOSED (empty result), never widened
  silently. `status` and `overdueOnly` compose — `overdueOnly` always adds
  `deadlineAt < now`; without an explicit status it restricts to the
  active-work set.

List items are explicit projections (not raw rows):

```json
{
  "id": "<task-uuid>",
  "version": 3,
  "status": "OPEN",
  "purpose": "PERIODIC",
  "origin": "SCHEDULED",
  "assignmentMode": "DEPARTMENT",
  "machine": {
    "id": "<machine-uuid>",
    "code": "EXC-0042",
    "name": "Excavator 42",
    "categoryName": "Earthmoving",
    "primaryPhotoDocumentId": "<photo-doc-uuid-or-null>"
  },
  "site": { "id": "<site-uuid>", "name": "Site A1" },
  "storageLocation": "Bay 3, north yard",
  "backingDepartment": { "id": "<dept-uuid>", "name": "Machinery" },
  "assignedDepartment": { "id": "<dept-uuid>", "name": "Safety" },
  "lead": { "employeeId": "<emp-uuid>", "displayName": "A. Inspector" },
  "contributors": [{ "employeeId": "<emp-uuid>", "displayName": "B. Helper" }],
  "callerRole": "LEAD",
  "dueAt": "2027-03-10T09:30:00.000Z",
  "deadlineAt": "2027-03-10T17:30:00.000Z",
  "overdue": false,
  "report": { "id": "<report-uuid>", "code": "MIR-00007", "status": "IN_PROGRESS" },
  "configurationGap": null,
  "activeHoldCount": 1,
  "allowedActions": ["SAVE_DRAFT", "SUBMIT"]
}
```

`allowedActions` is guidance derived from the same policy helpers the
mutations use — every write revalidates authority live; the flag is never
a grant. Photo references are document IDs only — the document download
endpoint governs access; no storage paths are exposed.

### Journey A — Safety department pool → claim → inspect → submit

```json
// 1. The Safety crew member opens the department inbox.
GET /api/v1/machinery/inspection/department-inbox?limit=25
→ { "tasks": [ { "id": "<task-uuid>", "allowedActions": ["CLAIM"], ... } ], "nextCursor": null }

// 2. Claim — exactly one winner; losers get 409 TASK_ALREADY_CLAIMED.
POST /api/v1/machinery/inspection/tasks/<task-uuid>/claim
{ "expectedVersion": 0 }
→ task { "status": "ASSIGNED", "version": 1, ... } — the caller is LEAD.

// 3. Start — pins the resolved checklist (COMMON + applicable CATEGORY +
//    MODEL + approved SITE/MACHINE overrides) to the report exactly once.
//    If nothing resolves: 409 CHECKLIST_CONFIGURATION_GAP.
POST /api/v1/machinery/inspection/tasks/<task-uuid>/start
{ "expectedVersion": 1 }
→ { "task": { "status": "IN_PROGRESS", "reportId": "<report-uuid>" },
    "report": { "id": "<report-uuid>", "status": "IN_PROGRESS",
                "resolutionJson": { "items": [ ...pinned items... ] },
                "templatePinsJson": [ { "templateId": ..., "revision": 1,
                                       "scopeLevel": "CATEGORY" } ] } }
```

The pinned checklist is the report's `resolutionJson.items` — later
template edits never rewrite it. An inspector re-opens it at any time via
`GET /machinery/inspection/reports/:id` (same task-read authority).

```json
// 4. Photographs are uploaded as documents FIRST, then referenced by id.
//    (Document upload is the existing documents API — company/site-scoped,
//    then link ids into answers/observations.)
PUT /api/v1/machinery/inspection/reports/<report-uuid>/draft
{
  "expectedVersion": 0,
  "answers": [
    { "itemKey": "engine_oil_level", "answer": "PASS" },
    { "itemKey": "safety_travel_alarm", "answer": "FAIL",
      "remarks": "alarm dead — machine unsafe to move",
      "photoDocumentIds": ["<doc-1>", "<doc-2>"] },
    { "itemKey": "hydraulic_pressure", "answer": "PASS",
      "measurementValue": "110", "measurementUnit": "bar" },
    { "itemKey": "paint_condition", "answer": "NOT_APPLICABLE",
      "naExplanation": "panels removed for workshop retrofit" }
  ],
  "damageObservations": [
    { "itemKey": "safety_travel_alarm", "severity": "CRITICAL",
      "description": "Alarm housing cracked, no sound on test",
      "photoDocumentIds": ["<doc-1>", "<doc-2>"] }
  ]
}
→ { "report": { "version": 1, ... }, "protectionsApplied": ["safety_travel_alarm"] }

// Draft saves are resumable — a second PUT merges by item key with
// per-item authorship. A critical FAIL persists defect + provisional hold
// ATOMICALLY at the first durable save (idempotent per finding).

// 5. Submit — the LEAD signs. Server validates every required item,
//    N/A explanations, measurement units, mandatory FAIL evidence, and
//    re-checks that every referenced document is still usable.
POST /api/v1/machinery/inspection/reports/<report-uuid>/submit
{ "expectedVersion": 1,
  "declarationText": "I inspected this machine thoroughly and truthfully" }
→ report status SUBMITTED, revision 1 recorded with content hash.
```

### Journey B — Individually assigned inspector → draft → submit → returned → corrected resubmission

An EMPLOYEE-mode task skips claim entirely — the lead is assigned at
creation. The journey is identical from `my-tasks?view=active`, with one
addition:

```json
// Reviewer returns revision 1 (MACHINERY_INSPECTION_REVIEW at the
// machine's backing department + site review permission):
POST /api/v1/machinery/inspection/reports/<report-uuid>/review
{ "revision": 1, "decision": "RETURNED",
  "notes": "pressure reading looks stale — re-measure the hydraulic circuit" }
→ report.status RETURNED — the inspector is notified through the existing
  outbox → inbox/socket pipeline (aggregateId = report id, summary carries
  reportCode + machineId for navigation).

// The report re-enters the inspector's active work; corrections are draft
// saves on the SAME report, then resubmission creates revision 2.
// reviewer sees revisions 1 AND 2 — append-only, never rewritten.
```

### Journey C — PI/PD oversight → authorized review → separate B3 clearance

PI/PD oversight uses the scoped `GET /tasks` list (readable-sites scope +
`MACHINERY_INSPECTION_VIEW` at the backing department). Reports awaiting
review are `status=SUBMITTED` reports — the same list filtered
`status=AWAITING_REVIEW` on the task side. Review requires the site
review permission PLUS `MACHINERY_INSPECTION_REVIEW` (RETURNED /
REINSPECTION_REQUIRED) or `MACHINERY_INSPECTION_APPROVE` (ACCEPTED) —
assignment or PI/PD scope alone grants neither. Clearance (hold release,
return to service, external-examination verification) is the separate B3
authority surface in PHASE 6E — inspection completion never implies hold
release.

### Notifications and realtime

Task assignment, report submitted/returned/accepted, escalation, and
reminder events travel the EXISTING outbox → notification inbox → socket
pipeline (`/api/v1/notifications/*`). Every payload carries
`aggregateType` + `aggregateId` (task id or report id) plus a `summary`
with `taskId`/`machineId`/`reportCode` — enough to open the resource, at
which point access is rechecked live. Reconnect recovery reads the durable
inbox — no second notification store exists. Email intent is emitted ONLY
for escalations, the first overdue reminder per task, and expired
examinations — advance reminders and repeated overdue notices are
inbox/realtime only; email failure never affects inspection state or
durable inbox delivery.
