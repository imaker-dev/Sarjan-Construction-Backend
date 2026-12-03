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
PROJECT_SAFETY_REPORT_VIEW  SAFETY_ALERT_VIEW
SAFETY_DASHBOARD_VIEW       SAFETY_KPI_VIEW               SAFETY_REPORT_VIEW
SAFETY_HAZARD_REPORT        SAFETY_INCIDENT_REPORT        SAFETY_NEAR_MISS_REPORT
SAFETY_INSPECTION_CREATE    SAFETY_INSPECTION_CONDUCT     SAFETY_INSPECTION_SUBMIT
SAFETY_INSPECTION_VIEW      SAFETY_ACTION_CREATE          SAFETY_ACTION_ASSIGN
SAFETY_ACTION_UPDATE        SAFETY_ACTION_VERIFY          SAFETY_ACTION_CLOSE
SAFETY_ACTION_ESCALATE      SAFETY_PERMIT_CREATE          SAFETY_PERMIT_CLOSE
SAFETY_INDUCTION_CREATE     SAFETY_INDUCTION_DELIVER      SAFETY_TRAINING_SESSION_MANAGE
SAFETY_TRAINING_ATTENDANCE_RECORD  SAFETY_TRAINING_RECORD_VIEW
SAFETY_PPE_ISSUE              SAFETY_PPE_RETURN
SAFETY_PPE_INSPECT          SAFETY_PPE_COMPLIANCE_VIEW    SAFETY_DOCUMENT_VIEW
SAFETY_DOCUMENT_MANAGE      SAFETY_EMERGENCY_DECLARE      SAFETY_EMERGENCY_ALERT
SAFETY_EMERGENCY_RESPOND    SAFETY_EMERGENCY_CONTACT_MANAGE
SAFETY_AUDIT_SCHEDULE       SAFETY_AUDIT_CONDUCT          SAFETY_MEETING_MANAGE
SAFETY_MEETING_ATTENDANCE_RECORD   SAFETY_EQUIPMENT_REGISTER
SAFETY_EQUIPMENT_INSPECT    SAFETY_EQUIPMENT_CALIBRATION_TRACK
SAFETY_LABOUR_DIRECTORY_VIEW SAFETY_LABOUR_REGISTER       SAFETY_LABOUR_PROFILE_UPDATE
SAFETY_LABOUR_ONBOARD       SAFETY_LABOUR_CARD_ISSUE      SAFETY_LABOUR_CARD_VERIFY
SAFETY_LABOUR_EXIT
```

Most of the later-phase keys are catalogue-only — they seed so assignments
are ready, but no endpoints exist for them yet.

Other department categories keep the full reviewed inheritable set.
`SAFETY_REPORT_EXPORT` exists in the catalogue but is `sensitive` and
`leadershipInheritable=false` — it is never auto-seeded or role-inherited;
it requires an explicit per-employee grant by an authorized caller. The same
rule keeps every review/verify/approve/close gate, every `*_CONFIGURE` key,
and the identity-document operations (`SAFETY_LABOUR_VERIFY`,
`SAFETY_LABOUR_DOCUMENT_REVIEW`, `SAFETY_CONTRACTOR_DOCUMENT_VERIFY`) out of
the auto-seed — they always require an explicit grant.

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
Authorization: Bearer $PI         x-company-id: $CO
Content-Type: application/json

{ "loginId": "asha.verma@example.test", "loginIdType": "EMAIL" }
```

```json
→ 200
{ "claimCode": "<one-time code — shown once, never logged or stored raw>",
  "claimUrl": "https://app.example.test/claim?token=…",
  "expiresAt": "2026-01-06T10:24:00.000Z",
  "delivery": "EMAIL_SENT" }
```

`loginIdType` is `EMAIL` or `PHONE`; the loginId must be unique across the
company — a duplicate → `409`. `delivery` is honest: `EMAIL_SENT`,
`EMAIL_FAILED`, or `NOT_ATTEMPTED` (no mail service / no reachable address)
— a failed email never rolls back the invite; resend instead.

```bash
# Resend — same gate, same response shape, never re-grants the role:
POST /api/v1/employees/emp-uuid-…/invite/resend
→ 200 { "claimCode": "<new one-time code>", "claimUrl": "…",
        "expiresAt": "…", "delivery": "EMAIL_SENT" }
```

One transaction: SUSPENDED principal + employee link + bound one-time
`EMPLOYEE_INVITE` claim token + **`EMPLOYEE` role at COMPANY scope** +
`EMPLOYEE_INVITED`/`ROLE_ASSIGNMENT_GRANTED` audit. The role is inert while
suspended and live once the claim completes — the employee can self-serve
immediately and holds no other role. The PI cannot choose a role; a missing
`EMPLOYEE` role template fails the whole invite (`409 ROLE_NOT_PROVISIONED`,
nothing persisted).

Invite errors: `403 DELEGATION_DISABLED` (switch off) · `403 ACCESS_DENIED`
(employee's SAFETY membership outside the caller's boundary — sibling site,
another project, company/HO department) · `404` unknown employee ·
`409` employee not ACTIVE / already has a principal / duplicate loginId.

Employee claims (unauthenticated, rate-limited, replay-safe):

```bash
POST /api/v1/auth/claim
Content-Type: application/json      # no Authorization, no x-company-id

{ "token": "<one-time claim code>", "password": "<chosen password>" }
```

```json
→ 200 { "status": "CLAIMED" }
```

The token's purpose, expiry (24h), and its exact company + employee +
principal binding are verified before consumption — a binding mismatch does
**not** burn a still-valid token. Expired, replayed, or wrong-purpose codes
all return the opaque `401 CLAIM_INVALID`; a stale principal state does too.
The `EMPLOYEE` role granted at invite becomes usable the moment this call
succeeds — no second step.

## 6. Employee self-service — attendance & leave (existing APIs)

With `EMPLOYEE`@COMPANY the employee signs in and uses the standard routes —
membership in the site-scoped SAFETY department already satisfies the
site-membership requirement for site punches. No safety-specific endpoints;
`ATTENDANCE_RECORD`/`ATTENDANCE_READ`/`LEAVE_APPLY`/`LEAVE_READ` on the
`EMPLOYEE` role authorize everything below.

### 6.1 — Sign in

```bash
POST /api/v1/auth/login                # no x-company-id — the login resolves it
Content-Type: application/json

{ "loginId": "asha.verma@example.test", "password": "<chosen password>" }
```

```json
→ 200
{ "accessToken": "eyJhbGciOi…",
  "refreshToken": "eyJhbGciOi…",
  "tokenType": "Bearer",
  "expiresIn": 900,
  "roles": ["EMPLOYEE"],
  "user": { "id": "principal-uuid-…", "loginId": "asha.verma@example.test",
            "displayName": "Asha Verma", "employeeCode": "SAF-001",
            "companyId": "…", "companyCode": "…", "companyName": "…",
            "isPlatform": false, "role": "EMPLOYEE",
            "roles": ["EMPLOYEE"], "operations": [ … ] } }
```

Use `accessToken` as `Authorization: Bearer …` + `x-company-id: <companyId>`
on every call below. `401` on bad credentials (rate-limited per login+IP).

### 6.2 — Punch in (site anchor — SAFETY dept membership satisfies it)

`ATTENDANCE_RECORD` at any scope. Exactly one location anchor: `siteId` for
site staff (or `headOfficeId` for head-office staff) — never both. The
server resolves the employee from the caller's principal; `employeeId` in
the body is only for a supervisor punching on behalf (`ATTENDANCE_MANAGE`).

```bash
POST /api/v1/attendance/punch-in
Authorization: Bearer $EMP          x-company-id: $CO

{ "siteId": "7c0e8400-e29b-41d4-a716-446655440101",
  "latitude": 28.6139, "longitude": 77.2090,
  "source": "MOBILE_SELF" }              // optional — default MOBILE_SELF;
                                         // KIOSK/BIOMETRIC need ATTENDANCE_MANAGE
```

```json
→ 201
{ "id": "sess-uuid-…", "companyId": "…", "employeeId": "emp-uuid-…",
  "siteId": "7c0e8400-…", "headOfficeId": null, "policyId": "pol-…",
  "businessDate": "2026-01-06",
  "status": "IN_PROGRESS", "source": "MOBILE_SELF",
  "punchInAt": "2026-01-06T04:02:11.000Z",
  "punchInLat": "28.6139000", "punchInLng": "77.2090000",
  "punchInDistanceM": 42, "punchInWithinGeofence": true,
  "punchOutAt": null,
  "grossDurationMins": 0, "breakDurationMins": 0, "netDurationMins": 0,
  "presentUnits": "0", "overtimePUnits": "0", "totalPUnits": "0",
  "isFlagged": false, "flagReason": null,
  "version": 0, "createdAt": "…", "updatedAt": "…" }
```

Punch errors: `400 ATTENDANCE_VALIDATION_ERROR` (both/neither anchor) ·
`403 PUNCH_NOT_ALLOWED` (no active membership in a dept at this site or its
parent project — the SAFETY membership passes this) · `409 ACTIVE_SESSION_EXISTS`
(already punched in) · `422 GEOFENCE_BREACH` (outside site radius, when the
site enforces geofence) · `422 TVT_SAFETY_BRIEFING_REQUIRED` (site's
`tvtGateAction` is `BLOCK` and today's toolbox talk wasn't attended).

### 6.3 — Punch out

```bash
POST /api/v1/attendance/punch-out
Authorization: Bearer $EMP          x-company-id: $CO

{ "latitude": 28.6140, "longitude": 77.2095 }
```

```json
→ 200
{ "id": "sess-uuid-…", "status": "COMPLETED",
  "punchOutAt": "2026-01-06T13:31:40.000Z",
  "punchOutLat": "28.6140000", "punchOutLng": "77.2095000",
  "punchOutWithinGeofence": true,
  "grossDurationMins": 569, "breakDurationMins": 30, "netDurationMins": 539,
  "presentUnits": "1.0", "overtimePUnits": "0", "totalPUnits": "1.0",
  "overtimeHours": "0", "version": 1, … }
```

The open session is found automatically — `sessionId`/`siteId` are optional.
`404 NO_ACTIVE_SESSION` when nothing is open. A late punch-out after the
worker auto-closed the session is recorded as an audited correction, not
rejected.

### 6.4 — Read own sessions

```bash
GET /api/v1/attendance/sessions?employeeId=emp-uuid-…&businessDate=2026-01-06&limit=50
Authorization: Bearer $EMP          x-company-id: $CO
```

```json
→ 200
[ { "id": "sess-uuid-…", "businessDate": "2026-01-06", "status": "COMPLETED",
    "source": "MOBILE_SELF", "siteId": "7c0e8400-…",
    "punchInAt": "2026-01-06T04:02:11.000Z", "punchOutAt": "2026-01-06T13:31:40.000Z",
    "netDurationMins": 539, "presentUnits": "1.0", "totalPUnits": "1.0",
    "employee": { "id": "emp-uuid-…", "employeeCode": "SAF-001",
                  "displayName": "Asha Verma", "tradeCategory": "SAFETY" },
    "site": { "id": "7c0e8400-…", "code": "S-01", "name": "Tower A Site" },
    "headOffice": null,
    "policy": { "id": "pol-…", "name": "Company Default Policy", … },
    "breaks": [] } ]
```

Plain array, newest first; keyset `cursor` = last `id` for the next page.
Filters: `siteId`, `employeeId`, `businessDate`, `status`
(`IN_PROGRESS|COMPLETED|AUTO_CLOSED|REJECTED`), `limit` ≤100 (default 50).
Unfiltered = own sessions; reading others needs `ATTENDANCE_READ` at that
employee's scope. `GET /attendance/sessions/:id` returns one session with
breaks; `GET /attendance/sessions/active` answers "am I punched in now".

### 6.5 — Apply for leave (own)

`LEAVE_APPLY` at any scope — omit `employeeId` to file for yourself
(on-behalf filing needs `LEAVE_MANAGE` at the target's scope).

```bash
POST /api/v1/leave/requests
Authorization: Bearer $EMP          x-company-id: $CO

{ "leaveType": "CASUAL",               // CASUAL|SICK|PRIVILEGE|COMP_OFF|
                                       // LOSS_OF_PAY|SPECIAL
  "startDate": "2026-01-12", "endDate": "2026-01-13",
  "reason": "Family function" }
```

```json
→ 201
{ "id": "lr-uuid-…", "companyId": "…", "employeeId": "emp-uuid-…",
  "leaveType": "CASUAL",
  "startDate": "2026-01-12T00:00:00.000Z", "endDate": "2026-01-13T00:00:00.000Z",
  "isHalfDay": false, "halfDayPortion": null,
  "totalDays": "2", "reason": "Family function",
  "documentId": null, "status": "PENDING",
  "reviewedBy": null, "reviewedAt": null, "reviewRemarks": null,
  "version": 0, "createdAt": "…", "updatedAt": "…",
  "employee": { "id": "emp-uuid-…", "employeeCode": "SAF-001",
                "displayName": "Asha Verma", "designation": "Safety Officer",
                "principalId": "…" } }
```

`isHalfDay: true` + `halfDayPortion: "FIRST_HALF"|"SECOND_HALF"` for half
days; `documentId` links an existing `AVAILABLE` company document.
Errors: `422 INSUFFICIENT_LEAVE_BALANCE` (available vs. requested is in the
message) · `422 LEAVE_NOTICE_INSUFFICIENT` (policy minimum advance notice) ·
`409 LEAVE_DATE_CONFLICT` (overlaps an existing request — exclusion
constraint, concurrency-safe) · `422` bad dates/shape.

The request routes to the approvers resolved at the requester's department
scope — for a safety employee that's their SAFETY department's site/project
chain, where a PI/PD holding `LEAVE_APPROVE` reviews it.

### 6.6 — Own leave requests

```bash
GET /api/v1/leave/requests?status=PENDING&limit=50
Authorization: Bearer $EMP          x-company-id: $CO
```

```json
→ 200
[ { "id": "lr-uuid-…", "leaveType": "CASUAL", "status": "PENDING",
    "startDate": "2026-01-12T00:00:00.000Z", "endDate": "2026-01-13T00:00:00.000Z",
    "totalDays": "2", "reason": "Family function", "version": 0, … } ]
```

Unfiltered = own requests only. Filters `employeeId`, `siteId`, `projectId`,
`departmentId` require approver authority at that resolved scope — a safety
employee gets `403` using them on anyone else. `from`/`to` bound the dates;
`paginated=true` wraps as `{ "items": […], "pagination": { "total", "limit",
"offset" } }`. `GET /leave/requests/:id` returns one (owner, or approver at
the requester's dept scope at `startDate`).

### 6.7 — Own leave balances

```bash
GET /api/v1/leave/balances?year=2026
Authorization: Bearer $EMP          x-company-id: $CO
```

```json
→ 200
[ { "id": "bal-…", "employeeId": "emp-uuid-…", "leaveType": "CASUAL",
    "year": 2026,
    "allocatedDays": "12", "usedDays": "3", "pendingDays": "2",
    "carriedOverDays": "0", "version": 0, … },
  { "leaveType": "SICK", "allocatedDays": "10", "usedDays": "0",
    "pendingDays": "0", … } ]
```

`pendingDays` is reserved by the `PENDING` request above — on approve it
moves to `usedDays`; on reject/return/cancel it releases. Available =
`allocated + carriedOver − used − pending`. `employeeId`/`leaveType`/`year`
filters; scope filters again need approver authority.
`GET /leave/balances/:employeeId?leaveType=CASUAL&year=2026` reads one
(own, or approver at the employee's resolved scope).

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
`SAFETY_INCIDENT_REPORT`, `SAFETY_INDUCTION_CREATE`,
`SAFETY_INSPECTION_SUBMIT`, `SAFETY_PERMIT_CREATE`, `SAFETY_PERMIT_CLOSE`,
`SAFETY_ACTION_ASSIGN`, `SAFETY_ACTION_VERIFY`,
`PROJECT_SAFETY_REPORT_VIEW`.

**Canonical catalogue (migration `20261226000000_safety_canonical_operations`).**
The full safety operation set is now seeded — key normalization renamed
`SAFETY_CORRECTIVE_ACTION_*` → `SAFETY_ACTION_*`,
`SAFETY_PERMIT_REQUEST` → `SAFETY_PERMIT_CREATE`, and
`SAFETY_INDUCTION_RECORD` → `SAFETY_INDUCTION_CREATE` (assignments followed
via `ON UPDATE CASCADE`); the never-implemented `SAFETY_OBSERVATION_*` keys
were removed. Catalogue-only keys — no endpoints yet — cover labour
companions (`SAFETY_LABOUR_*` alongside the implemented `LABOUR_*` domain
keys), induction & training (`SAFETY_INDUCTION_DELIVER`/`VERIFY`,
`SAFETY_TRAINING_*`), PPE (`SAFETY_PPE_*`), permits & documents
(`SAFETY_PERMIT_REVIEW`/`APPROVE`/`SUSPEND`, `SAFETY_DOCUMENT_*`,
`SAFETY_RISK_ASSESSMENT_REVIEW`), emergency/SOS (`SAFETY_EMERGENCY_*`),
audits, meetings, contractors, equipment (`SAFETY_AUDIT_*`,
`SAFETY_MEETING_*`, `SAFETY_CONTRACTOR_*`, `SAFETY_EQUIPMENT_*`), and
notification/escalation/configuration (`SAFETY_NOTIFICATION_MANAGE`,
`SAFETY_ESCALATION_MANAGE`, `SAFETY_*_CONFIGURE`).
Review/verify/approve/close gates and configuration keys seed
`leadershipInheritable=false`; identity/compliance document operations
(`SAFETY_LABOUR_VERIFY`, `SAFETY_LABOUR_DOCUMENT_REVIEW`,
`SAFETY_CONTRACTOR_DOCUMENT_VERIFY`) and exports seed `sensitive=true` —
neither is auto-seeded into departments nor inherited by leadership.
No attendance/leave operation keys will ever be added —
employee self-service is authorized by `ATTENDANCE_RECORD`/`ATTENDANCE_READ`,
`LEAVE_APPLY`/`LEAVE_READ` on the `EMPLOYEE` role, not by operation grants.
