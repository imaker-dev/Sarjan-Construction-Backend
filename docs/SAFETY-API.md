# Safety Module — Phase 1 API Guide

Phase 1 covers **Safety Department administration only**: a PI creates and
manages a site-scoped `SAFETY` department, onboards safety employees, invites
them to activate accounts, and manages which safety operations the department
and each employee are assigned. Safety employees then use the **existing**
attendance and leave self-service — there is no safety-specific attendance or
leave system.

Not in Phase 1 (see "Later phases" below): labour management, hazards,
incidents, inspections, PPE, inductions/training, permits, corrective actions,
emergency/SOS, audits, meetings, contractor safety, equipment calibration,
safety dashboards/reports/notifications, and configurable safety settings.
The catalogue entries for those are metadata only — no business endpoints
exist for them.

All examples use placeholder UUIDs — never credentials or real claim codes.
Every request is `Authorization: Bearer <token>` + `x-company-id: <uuid>`.

## 0. One-time company setup (admin)

The PI's delegated capabilities are opt-in switches on the company delegation
policy — all default OFF and fail closed.

```bash
PATCH /api/v1/org/company/delegations            # ORG_COMPANY_UPDATE@COMPANY
{ "expectedVersion": 3,
  "deptManage": true,        # PI creates/manages site departments
  "placement": true,         # PI places members in in-boundary departments
  "employeeOnboard": true,   # PI onboards employee profiles in-boundary
  "operationManage": true,   # PI manages dept + employee operations in-boundary
  "employeeInvite": true }   # PI invites in-boundary safety members
```

Existing tenant roles created before this release need `db:reconcile` once —
the reconcile adds `OPERATION_CONFIGURE`, `OPERATION_EMPLOYEE_ASSIGN`, and
`EMPLOYEE_INVITE` to the `PROJECT_INCHARGE`/`PROJECT_DIRECTOR` role templates
idempotently. The keys alone grant nothing; the switches above decide.

## 1. PI creates the Safety Department

`POST /api/v1/departments` — `DEPARTMENT_CONFIGURE` at the declared scope;
for a scoped PI the `deptManage` switch must be ON.

```bash
POST /api/v1/departments
{ "scopeType": "SITE",
  "scopeId": "7c0e8400-e29b-41d4-a716-446655440101",
  "code": "SAF",
  "name": "Safety",
  "category": "SAFETY" }
→ 201 { "id": "9f1ce2b0-3a5d-4c7e-9f2b-9a0a00000010", "scopeType": "SITE",
        "siteId": "7c0e8400-…", "category": "SAFETY", "status": "DRAFT",
        "version": 1, … }

POST /api/v1/departments/9f1ce2b0-…/status
{ "to": "ACTIVE", "expectedVersion": 1 }
```

**Operation seeding.** Creation auto-enables the department operation set:
a `SAFETY`-category department seeds **only** `SAFETY`-domain operations plus
`PROJECT_SAFETY_REPORT_VIEW` that are non-sensitive, `leadershipInheritable`,
and valid for `SITE` scope — currently:

```
SAFETY_HAZARD_REPORT            SAFETY_INCIDENT_REPORT
SAFETY_INDUCTION_RECORD         SAFETY_INSPECTION_SUBMIT
SAFETY_PERMIT_REQUEST           SAFETY_PERMIT_CLOSE
SAFETY_CORRECTIVE_ACTION_ASSIGN SAFETY_CORRECTIVE_ACTION_VERIFY
SAFETY_DASHBOARD_VIEW           SAFETY_KPI_VIEW
SAFETY_ALERT_VIEW               SAFETY_REPORT_VIEW
PROJECT_SAFETY_REPORT_VIEW
```

Other department categories keep the full reviewed inheritable set.
`SAFETY_REPORT_EXPORT` exists in the catalogue but is `sensitive` and
`leadershipInheritable=false` — it is never auto-seeded or role-inherited;
it requires an explicit per-employee grant by an authorized caller.

## 2. PI onboards safety employees

`POST /api/v1/departments/:id/onboard` — `EMPLOYEE_ONBOARD` at the dept scope +
`employeeOnboard` switch. Creates the employee profile and an ACTIVE primary
membership in one transaction; no login, no role, no principal is created.
Accepted profile payload (verified contract — nothing else is accepted):

```bash
POST /api/v1/departments/9f1ce2b0-…/onboard
{ "employeeCode": "SAF-001",
  "displayName": "Asha Verma",
  "engagementType": "DIRECT_EMPLOYEE",   // DIRECT_EMPLOYEE | CONTRACTOR_WORKER |
                                       // DAILY_WAGE | APPRENTICE | CONSULTANT | OTHER
  "designation": "Safety Officer",
  "tradeCategory": "SAFETY",
  "joiningDate": "2026-01-05",
  "contactPhone": "+91…",
  "contactEmail": "asha@example.test",
  "emergencyContactName": "R Verma",
  "emergencyContactPhone": "+91…" }
→ 201 { "employee": { "id": "emp-uuid-…", … }, "membership": { … } }
```

Emergency-contact name/phone are a pair — both or neither. An optional
`documents` array (up to 20) links existing `AVAILABLE` company documents in
the same transaction. `principalId`, credentials, `companyId`, scope ids,
membership dates, `isPrimary`, and `version` are server-controlled —
`additionalProperties: false` rejects them.

To place an **existing** employee instead:

```bash
POST /api/v1/departments/9f1ce2b0-…/members   # EMPLOYEE_MEMBER_MANAGE + placement
{ "employeeId": "3d5f8a1c-0000-4000-8000-0000000000e1" }
```

On placement the member immediately **inherits** every operation ACTIVE on
the department — effective operations are derived from live rows, so there
are no assignment rows to create and no extra step needed to "give them the
safety ops".

## 3. PI manages the operation sets

Requires `operationManage` ON + the permission at the department's own scope.
Company-wide admins keep their existing path unchanged.

```bash
# catalogue (OPERATION_READ at COMPANY or any scope)
GET /api/v1/operations

# what this department enables (DEPARTMENT_READ at dept scope)
GET /api/v1/departments/9f1ce2b0-…/operations
→ 200 { "items": [ { "operationKey": "SAFETY_HAZARD_REPORT", "status": "ACTIVE",
                     "operation": { "domain": "SAFETY", … } }, … ] }

# enable / disable one operation for the whole department
POST   /api/v1/departments/9f1ce2b0-…/operations          { "operationKey": "SAFETY_REPORT_VIEW" }
DELETE /api/v1/departments/9f1ce2b0-…/operations/SAFETY_ALERT_VIEW
# or explicit status
POST   /api/v1/departments/9f1ce2b0-…/operations/SAFETY_KPI_VIEW/status
       { "status": "INACTIVE" }
```

A department-disabled operation stops being effective for every member
**immediately** (resolution is live). Re-enabling restores inherited coverage
for all members **except** those with an explicit `INACTIVE`/`REVOKED`
employee override — a per-employee suppress is an auditable decision that is
never silently undone by a department toggle.

## 4. PI manages an individual employee's subset

`OPERATION_EMPLOYEE_ASSIGN` at dept scope + `operationManage`. The assigned
operations are always a subset of what ACTIVE member departments enable, and
for a scoped caller **every** department backing that op for that employee
must sit inside the caller's boundary (an employee covered partly by a
sibling-site or company department cannot have that op toggled by a scoped
PI — `403 ACCESS_DENIED`).

```bash
# effective ops incl. source (DEPARTMENT | DIRECT | ROLE)
GET /api/v1/employees/emp-uuid-…/operations    # EMPLOYEE_READ @ member-dept scope

# suppress one op for this employee only (creates an INACTIVE override)
POST /api/v1/employees/emp-uuid-…/operations/SAFETY_INCIDENT_REPORT/status
     { "status": "INACTIVE" }
DELETE /api/v1/employees/emp-uuid-…/operations/SAFETY_INCIDENT_REPORT   # same effect

# restore it (explicit re-activation)
POST /api/v1/employees/emp-uuid-…/operations   { "operationKey": "SAFETY_INCIDENT_REPORT" }
```

The roster stays privacy-safe: `GET /departments/:id/members` returns
code/name/engagement/designation/trade/status — contact fields require
`EMPLOYEE_CONTACT_READ` on the member-detail route.

## 5. PI invites the employee to activate their account

`POST /api/v1/employees/:id/invite` — `EMPLOYEE_INVITE`; for a scoped caller
the `employeeInvite` switch must be ON **and** the employee must hold an open
membership in an ACTIVE `SAFETY`-category department inside the PI's
boundary. Company-wide inviters keep the original behaviour (no auto role
grant — they assign roles explicitly).

```bash
POST /api/v1/employees/emp-uuid-…/invite
{ "loginId": "asha.verma@example.test", "loginIdType": "EMAIL" }
→ 200 { "claimCode": "<one-time code>", "claimUrl": "https://app…/claim?…",
        "expiresAt": "2026-01-06T…", "delivery": "EMAIL_SENT" }
```

One transaction: SUSPENDED principal + employee link + bound one-time
`EMPLOYEE_INVITE` claim token + **`EMPLOYEE` role at COMPANY scope** +
`EMPLOYEE_INVITED`/`ROLE_ASSIGNMENT_GRANTED` audit. The role is inert while
suspended and live once the claim completes — the employee can self-serve
immediately and holds no other role. The PI cannot choose a role; a missing
`EMPLOYEE` role template fails the whole invite (`409 ROLE_NOT_PROVISIONED`,
nothing persisted). `POST /employees/:id/invite/resend` uses the same gate
and never re-grants.

Employee claims (unauthenticated, rate-limited, replay-safe):

```bash
POST /api/v1/auth/claim
{ "token": "<one-time claim code>", "password": "<chosen password>" }
→ 200 { "status": "CLAIMED" }
```

## 6. Employee self-service — attendance & leave (existing APIs)

With `EMPLOYEE`@COMPANY the employee signs in and uses the standard routes —
membership in the site-scoped SAFETY department already satisfies the
site-membership requirement for site punches.

```bash
POST /api/v1/auth/login                    { "loginId": "…", "password": "…" }
POST /api/v1/attendance/punch-in           { "siteId": "7c0e8400-…" }   // ATTENDANCE_RECORD
POST /api/v1/attendance/punch-out          {}                         // ATTENDANCE_RECORD
GET  /api/v1/attendance/sessions?…                                   // ATTENDANCE_READ (own)

POST /api/v1/leave/requests                { "leaveType": "CL", … }   // LEAVE_APPLY (own)
GET  /api/v1/leave/requests                                           // LEAVE_READ (own list)
GET  /api/v1/leave/balances                                           // own balances
```

PI/PD see and act on the safety workforce's requests **only** where existing
project/site authorization allows (`LEAVE_APPROVE` review at the requester's
dept scope, attendance corrections at assigned sites). A PI/PD's **own**
leave request still routes to company-level approvers — unchanged, and
self-approval is still impossible.

## 7. Authorization quick reference

| Call                                  | Permission (scope)                                                | Switch                        |
| ------------------------------------- | ----------------------------------------------------------------- | ----------------------------- |
| `POST /departments` (SITE, SAFETY)    | `DEPARTMENT_CONFIGURE` (SITE)                                     | `deptManage`                  |
| `POST /departments/:id/onboard`       | `EMPLOYEE_ONBOARD` (dept scope)                                   | `employeeOnboard`             |
| `POST /departments/:id/members`       | `EMPLOYEE_MEMBER_MANAGE` (dept scope)                             | `placement`                   |
| `GET/POST/DELETE/PATCH dept ops`      | `DEPARTMENT_READ` / `OPERATION_CONFIGURE` (dept scope)            | `operationManage` (mutations) |
| `GET/POST/DELETE/PATCH employee ops`  | `EMPLOYEE_READ` / `OPERATION_EMPLOYEE_ASSIGN` (member-dept scope) | `operationManage` (mutations) |
| `POST /employees/:id/invite[/resend]` | `EMPLOYEE_INVITE` (member SAFETY-dept scope)                      | `employeeInvite`              |
| Employee attendance/leave             | `EMPLOYEE`@COMPANY role keys                                      | —                             |

Error shapes: `403 ACCESS_DENIED` (wrong scope/boundary),
`403 DELEGATION_DISABLED` (switch off), `403 DELEGATION_NEVER`
(company/HO dept), `409` state conflicts, `422` validation,
`404` unknown ids — same-company checks are enforced before scope checks.

## 8. Operation catalogue — later-phase candidates

Seeded in Phase 1 (all `domain: SAFETY`, `appliesTo` = all four scopes):

| Key                     | sensitive | inheritable | Purpose                                     |
| ----------------------- | --------- | ----------- | ------------------------------------------- |
| `SAFETY_DASHBOARD_VIEW` | no        | yes         | View site safety dashboard tiles            |
| `SAFETY_KPI_VIEW`       | no        | yes         | View safety KPIs/trends                     |
| `SAFETY_ALERT_VIEW`     | no        | yes         | View open safety alerts                     |
| `SAFETY_REPORT_VIEW`    | no        | yes         | View generated safety reports               |
| `SAFETY_REPORT_EXPORT`  | yes       | no          | Export safety reports (explicit grant only) |

Pre-existing safety keys reused unchanged: `SAFETY_HAZARD_REPORT`,
`SAFETY_INCIDENT_REPORT`, `SAFETY_INDUCTION_RECORD`,
`SAFETY_INSPECTION_SUBMIT`, `SAFETY_PERMIT_REQUEST`, `SAFETY_PERMIT_CLOSE`,
`SAFETY_CORRECTIVE_ACTION_ASSIGN`, `SAFETY_CORRECTIVE_ACTION_VERIFY`,
`PROJECT_SAFETY_REPORT_VIEW`.

**Later-phase candidates (P1 — documented, not implemented):**
labour management (reuse the existing `LABOUR_*` domain —
`LABOUR_RECORD_CREATE`, `LABOUR_PROJECT_ASSIGN`, `LABOUR_ATTENDANCE_*`,
`LABOUR_SHIFT_ASSIGN`, `LABOUR_DAILY_REPORT_SUBMIT`; do **not** create
`SAFETY_LABOUR_*` duplicates); induction & training
(`SAFETY_INDUCTION_CREATE`/`DELIVER`/`VERIFY`, `SAFETY_TRAINING_*`); PPE
(`SAFETY_PPE_*`); hazards/incidents/inspections (`SAFETY_HAZARD_REVIEW`,
`SAFETY_NEAR_MISS_REPORT`, `SAFETY_INCIDENT_INVESTIGATE`/`REVIEW`/`CLOSE`,
`SAFETY_INSPECTION_CREATE`/`CONDUCT`/`REVIEW`/`CLOSE`); corrective actions
(`SAFETY_ACTION_*` — normalize to `SAFETY_CORRECTIVE_ACTION_*`); permits &
documents (`SAFETY_PERMIT_CREATE`/`REVIEW`/`APPROVE`/`SUSPEND`,
`SAFETY_DOCUMENT_*`, `SAFETY_RISK_ASSESSMENT_REVIEW`); emergency/SOS
(`SAFETY_EMERGENCY_*`); audits, meetings, contractors, equipment
(`SAFETY_AUDIT_*`, `SAFETY_MEETING_*` — note the existing TVT toolbox-talk
sessions already record safety-meeting attendance inside attendance;
`SAFETY_CONTRACTOR_*`, `SAFETY_EQUIPMENT_*`); notifications/escalations and
configuration keys (`SAFETY_NOTIFICATION_MANAGE`,
`SAFETY_ESCALATION_MANAGE`, `SAFETY_*_CONFIGURE`) — approval/verify/close
operations must seed `leadershipInheritable=false`, and export operations
`sensitive=true`. No attendance/leave operation keys will ever be added —
employee self-service is authorized by `ATTENDANCE_RECORD`/`ATTENDANCE_READ`,
`LEAVE_APPLY`/`LEAVE_READ` on the `EMPLOYEE` role, not by operation grants.
