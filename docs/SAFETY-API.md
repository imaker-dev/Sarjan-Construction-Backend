# Safety Module — Phase 1 API Guide

Phase 1 covers **Safety Department administration only**: a PI creates and
manages a site-scoped `SAFETY` department, onboards safety employees, invites
them to activate accounts, and manages which safety operations the department
and each employee are assigned. Safety employees then use the **existing**
attendance and leave self-service — there is no safety-specific attendance or
leave system.

Not in Phase 1 (see "Later phases" below): labour management, incidents,
inspections, PPE, inductions/training, permits, corrective actions,
emergency/SOS, audits, meetings, contractor safety, equipment calibration,
safety dashboards/reports/notifications, and configurable safety settings.
**Hazards are partially live** — reporting, audience-scoped reads, and
pre-review edits exist (see §9); the claim/resolution lifecycle and
notifications are not implemented yet. The remaining catalogue entries are
metadata only — no business endpoints exist for them.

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

## 9. Hazard reporting (Slice 1)

Site-scoped hazard reports with an explicit audience. Routes:

| Route                                                  | API permission (scope)                  | Operation              |
| ------------------------------------------------------ | --------------------------------------- | ---------------------- |
| `POST /api/v1/safety/hazards`                          | `SAFETY_HAZARD_CREATE` (site from body) | `SAFETY_HAZARD_REPORT` |
| `GET /api/v1/safety/hazards`                           | `SAFETY_HAZARD_READ` (COMPANY)          | any read op¹           |
| `GET /api/v1/safety/hazards/:id`                       | `SAFETY_HAZARD_READ` (hazard's site)    | any read op¹           |
| `PATCH /api/v1/safety/hazards/:id`                     | `SAFETY_HAZARD_CREATE` (hazard's site)  | `SAFETY_HAZARD_REPORT` |
| `GET /api/v1/safety/hazards/:id/events`                | `SAFETY_HAZARD_READ` (hazard's site)    | any read op¹           |
| `GET /api/v1/safety/hazards/:id/documents/:documentId` | `SAFETY_HAZARD_READ` (hazard's site)    | any read op¹           |
| `POST /api/v1/safety/hazards/:id/review` (legacy)      | — (tenant guard only)                   | `SAFETY_HAZARD_REVIEW` |
| `POST /api/v1/safety/hazards/:id/close` (legacy)       | — (tenant guard only)                   | `SAFETY_HAZARD_REVIEW` |

¹ Read paths require **no operation** — the `SAFETY_HAZARD_READ` API
permission is the capability, and the boundary + audience predicate is the
row-level authorization. This is what lets an ordinary `EMPLOYEE`-template
recipient (a SITE/DEPARTMENT/EMPLOYEES audience member holding no Safety
operations) open a hazard they were selected into. Privileged reads still
derive from `SAFETY_HAZARD_VIEW | SAFETY_HAZARD_REVIEW | SAFETY_REPORT_VIEW | PROJECT_SAFETY_REPORT_VIEW`
or PI/PD leadership. Recipient read never implies report, respond, review,
close, reopen, or sensitive-data authority.

The API permission and (for action routes) the operation are both required —
the permission is the route boundary, the operation is the domain grant.
They are deliberately distinct: `SAFETY_HAZARD_READ` never implies review,
close, or sensitive-data authority; review/close stay on
`SAFETY_HAZARD_REVIEW` (operation-only, unchanged legacy routes).

### Audience semantics

Every hazard has one `audienceMode`:

- **`SITE`** (default) — every principal whose _current_ authorized boundary
  covers the hazard's site sees it. Joining the site grants access; leaving
  revokes it.
- **`DEPARTMENT`** — requires `audience.departmentId` (an ACTIVE department
  at the hazard's site). Visibility follows **live membership**: ending the
  member's `DepartmentMembership` (transfer/exit) revokes access; joining
  the department grants it. The audience department is distinct from
  `reportingDepartmentId` (the department the reporter files under).
- **`EMPLOYEES`** — requires `audience.employeeIds` (1–50, deduped). The
  selected IDs are validated same-company, ACTIVE, and site-bound, then
  **pinned** to the report as `SafetyHazardAudienceTarget` rows. The pin
  alone is never sufficient: the actor must _still_ satisfy the current
  tenant/site boundary check, so a transferred or deactivated target loses
  access even though the row remains for audit.

Regardless of mode, the reporter always sees their own report. Safety
readers holding `SAFETY_HAZARD_VIEW`/`SAFETY_HAZARD_REVIEW`/`*_REPORT_VIEW`
operations and PI/PD leadership bypass the audience clause **but never the
boundary check** — out-of-scope hazards are a uniform `404`, identical to a
nonexistent id, and restricted rows are filtered in SQL so they cannot leak
through list items, totals, events, or evidence URLs.

### Edit + evidence rules

- `PATCH` is allowed only while `status = 'OPEN'` (the pre-acceptance,
  pre-review state — `accept`/`assign` move it to `ACCEPTED`, legacy
  `reviewHazard` to `UNDER_REVIEW`/`MITIGATED`, `closeHazard` to `CLOSED`,
  `reopen` returns it to `OPEN`). The reporter may edit their own report;
  reviewers may edit within scope. `expectedVersion` is required; a stale
  version → `409`.
- `documentIds` (max 20) must be `AVAILABLE` documents covering the site
  scope. Evidence is served only via
  `GET /:id/documents/:documentId`, which re-checks hazard visibility and
  audits `DOCUMENT_DOWNLOADED`; storage keys/URLs are never exposed.
- GPS `gpsLat`/`gpsLng` must be provided together and in range;
  `observedAt` (reporter-declared) is stored separately from server
  `createdAt`.
- `idempotencyKey` is required; a replayed create returns the original row.
- Linked references (`linkedEmployeeId`, `linkedLabourId`,
  `linkedContractorId`, `incidentId`) are validated same-company and in
  scope; `incidentId` is an explicit link only — never an auto-conversion.

## 10. Hazard lifecycle (Slice 2)

Server-controlled claim → work → resolution → Safety verification flow.
Every transition is `expectedVersion`-checked, atomic with its domain event

- audit entry, and client-supplied `status` is never accepted (unknown fields
  are stripped by body schemas; `status` is not in any lifecycle body).

State machine (new states added additively; legacy rows keep their routes):

```
OPEN ──accept──▶ ACCEPTED ──progress──▶ IN_PROGRESS ──resolution──▶ RESOLUTION_SUBMITTED
  ▲                  │                     ▲                            │
  │                  └──assign─────────────┤                    verify CLOSE│RETURN
  │                                      │                            ▼
  │                            RETURNED ◀──────────return──────────────┤
  │                              │ (same assignee; progress resumes)   │
  │                              └──progress──▶ IN_PROGRESS ──resubmit─┤
  │                                                                  ▼
  └───reopen (reason required; assignee cleared) ◀─────────────── CLOSED
```

Legacy statuses `OPEN | UNDER_REVIEW | MITIGATED` remain the only states the
legacy `/review` + `/close` routes accept — a new-lifecycle hazard returns
`409 INVALID_SAFETY_TRANSITION` on those routes, so claim/resolution can
never be bypassed. `CLOSED → OPEN` via `reopen` records a `REOPENED` event,
clears `assignedTo*` (re-claim required), and preserves prior
assignment/resolution history in the row + timeline.

Routes:

| Route                                        | API permission (scope)         | Operation(s)                                               |
| -------------------------------------------- | ------------------------------ | ---------------------------------------------------------- |
| `POST /api/v1/safety/hazards/:id/accept`     | `SAFETY_HAZARD_RESPOND` (site) | `SAFETY_HAZARD_RESPOND`                                    |
| `POST /api/v1/safety/hazards/:id/assign`     | `SAFETY_HAZARD_MANAGE` (site)  | `SAFETY_HAZARD_REVIEW` or PI/PD in scope                   |
| `POST /api/v1/safety/hazards/:id/progress`   | `SAFETY_HAZARD_RESPOND` (site) | `SAFETY_HAZARD_RESPOND` (assignee only)                    |
| `POST /api/v1/safety/hazards/:id/resolution` | `SAFETY_HAZARD_RESPOND` (site) | `SAFETY_HAZARD_RESPOND` (assignee only)                    |
| `POST /api/v1/safety/hazards/:id/verify`     | `SAFETY_HAZARD_REVIEW` (site)  | `SAFETY_HAZARD_REVIEW` + `SAFETY_HAZARD_CLOSE` for `CLOSE` |
| `POST /api/v1/safety/hazards/:id/reopen`     | `SAFETY_HAZARD_REVIEW` (site)  | `SAFETY_HAZARD_REOPEN`                                     |

Bodies:

```jsonc
// POST /:id/accept
{ "expectedVersion": 0 }

// POST /:id/assign  — PI/PD or reviewer; assignee = ACTIVE site-bound employee
//                   holding SAFETY_HAZARD_RESPOND and audience-eligible
//                   (EMPLOYEES mode → pinned target; DEPARTMENT → member).
{ "employeeId": "uuid", "expectedVersion": 0 }

// POST /:id/progress
{ "note": "Barricade posts installed", "expectedVersion": 1 }

// POST /:id/resolution — notes required; documentIds revalidated same rules
{ "notes": "Guardrail reinstalled", "documentIds": ["uuid"], "expectedVersion": 2 }

// POST /:id/verify — decision CLOSE | RETURN; reason required for RETURN
{ "decision": "RETURN", "reason": "Photo shows gap remains", "expectedVersion": 3 }

// POST /:id/reopen — reason required
{ "reason": "Same defect re-observed", "expectedVersion": 4 }
```

Rules:

- **Claim is atomic**: the guarded update requires
  `status='OPEN' AND assignedToEmployeeId IS NULL` — concurrent claims resolve
  to exactly one `200`; losers get `409`.
- **Responder eligibility** is re-checked live on every responder action:
  current `SAFETY_HAZARD_RESPOND` op + current site binding (project-level
  scope alone never qualifies) + audience eligibility for claims. A stored
  `assignedToEmployeeId` grants nothing after a site transfer.
- **Separation of duties**: the `resolutionSubmittedByPrincipalId` can never
  verify their own submission; unrestricted roles (owner) are the only
  override.
- **Verification authority**: `RETURN` needs `SAFETY_HAZARD_REVIEW`;
  `CLOSE` additionally needs the non-inheritable `SAFETY_HAZARD_CLOSE`;
  `reopen` needs the non-inheritable `SAFETY_HAZARD_REOPEN`. Read/report/
  respond/review/close/reopen stay distinct grants.
- `RETURNED` keeps the assignee — they resume via `progress` then resubmit;
  `returnCount` increments and `returnReason` is overwritten per return.
- **Assignee visibility**: the active assignee always reads their hazard
  (`assignedToEmployeeId` is part of the audience predicate) — but the
  tenant/site boundary check runs first, so transfers still revoke.

### Event + notification contract (delivery in Slice 3)

Every transition writes its state change, an immutable `SafetyHazardEvent`,
and an audit entry in one transaction. Event payloads are the notification
contract the outbox fanout will consume next slice:

| `type`                 | payload (safe ids/enums only)       |
| ---------------------- | ----------------------------------- |
| `ACCEPTED`             | `{assigneeEmployeeId, via:'CLAIM'}` |
| `ASSIGNED`             | `{assigneeEmployeeId}`              |
| `PROGRESS`             | `{note?}`                           |
| `RESOLUTION_SUBMITTED` | `{documentIds[]}`                   |
| `RETURNED`             | `{reason}`                          |
| `CLOSED`               | `{via:'VERIFICATION'}`              |
| `REOPENED`             | `{reason, priorAssigneeEmployeeId}` |

Slice 3 (§11) resolves recipients (reporter, assignee principal, audience, Safety
reviewers, PI/PD) and emits `OutboxEvent` rows from these in the same transaction.

## 11. Safety reviewers + hazard notifications (Slice 3)

### Designating a Safety reviewer

`SAFETY_REVIEWER` is an explicit role template (`scopeShape: 'SITE'`,
permissions `SAFETY_HAZARD_READ` + `SAFETY_HAZARD_RESPOND` +
`SAFETY_HAZARD_REVIEW`) with the same placement gate as `FINANCE_*` roles:

- The grant is only valid while the principal holds an **active membership in
  an ACTIVE Safety-category department**. Every permission path
  (`hasPermission`, `hasAnyScopePermission`, `resolveReadableScopes`) treats a
  `SAFETY_REVIEWER` assignment as ineffective once that placement ends, and
  the placement-cascade revokes the assignment row when the last Safety-dept
  membership ends — exactly like `FINANCE_ROLE_KEYS`.
- The grant is `SITE`-scoped: a reviewer sees/verifies hazards at their
  assigned site(s) only. A sibling-site Safety employee gets nothing; moving
  sites requires a new SITE-scoped assignment.
- Grant path: any authorized role-assignment flow (owner bootstrap /
  HO_ADMIN / PI/PD manage) targeting a SITE, provided the target principal is
  a current Safety-department member — assignment is rejected otherwise
  (fail-closed).
- Ordinary `EMPLOYEE`/`DEPT_HEAD` keep read/respond only. Review authority
  still needs the `SAFETY_HAZARD_REVIEW` operation at the hazard's site
  scope; `CLOSE` additionally needs the non-inheritable `SAFETY_HAZARD_CLOSE`
  op assigned to that reviewer. SoD is unchanged — the resolution submitter
  can never verify their own submission; owner override is audited
  (`SAFETY_SOD_OVERRIDE` audit metadata).

### Notification fanout

Every transition records an `OutboxEvent` **inside the same transaction** as
the hazard state change, the `SafetyHazardEvent`, and the audit entry. The
existing relay then creates per-user inbox rows (deduped on
`companyId + eventKey` + recipient `eventKey`), publishes the minimal
WebSocket frame, and creates `NotificationEmailDelivery` intents for
verified-email principals. Failures in the relay/email worker never roll
back the hazard transition; retries dedupe on the deterministic event key
`hzd:{hazardId}:{EVENT}:v{postVersion}` and per-recipient inbox keys.

Recipients are re-resolved live at emit time — current site bindings, live
department membership, live scoped role assignments — so anyone who lost the
tenant/site boundary never appears. Employees without a linked principal
(account-less labourers) are excluded by the queries themselves.

Event → recipient matrix (`—` = none; email intents in **bold**):

| Event                                 | Audience (SITE / dept members / pinned employees) | Safety reviewers (site) | PI/PD (site+project scope) | Reporter        | Current assignee           |
| ------------------------------------- | ------------------------------------------------- | ----------------------- | -------------------------- | --------------- | -------------------------- |
| `SAFETY_HAZARD_SUBMITTED` (create)    | yes                                               | **yes + email**         | yes                        | —               | —                          |
| `SAFETY_HAZARD_ACCEPTED` (claim)      | —                                                 | yes                     | yes                        | yes             | —                          |
| `SAFETY_HAZARD_ASSIGNED`              | —                                                 | yes                     | yes                        | yes             | **yes + email**            |
| `SAFETY_HAZARD_PROGRESS` (start only) | —                                                 | yes                     | —                          | yes             | —                          |
| `SAFETY_HAZARD_RESOLUTION_SUBMITTED`  | —                                                 | **yes + email**         | yes                        | yes             | —                          |
| `SAFETY_HAZARD_RETURNED`              | —                                                 | yes                     | —                          | yes             | **yes + email**            |
| `SAFETY_HAZARD_CLOSED`                | yes                                               | yes                     | yes                        | yes             | **yes + email**            |
| `SAFETY_HAZARD_REOPENED`              | yes                                               | yes                     | yes                        | **yes + email** | **prior assignee + email** |

The acting principal is always removed from the recipient set (never
notified of their own action). `PROGRESS` emits only on the first
`ACCEPTED→IN_PROGRESS` start and on `RETURNED→IN_PROGRESS` restarts, not on
repeat notes.

### Payload privacy + delivery rules

- Inbox/WS payloads carry only `eventType`, hazard id, `title`, and the
  post-transition `status`. No descriptions, GPS, notes, images, or
  linked-person details. The notification is a refresh signal — the client
  re-fetches via `GET /api/v1/safety/hazards/:id` and must pass current
  authorization at fetch time, so revoked recipients get `404`/`403` and
  learn nothing.
- Emails go only to `EMAIL`-type verified login addresses through the
  durable `NotificationEmailDelivery` intent + 5-attempt backoff path;
  `SKIP_NO_VERIFIED_ADDRESS` dead-letters the rest.
- Account-less labourers may be hazard subjects but receive no inbox/WS/
  email delivery — they have no principal.
- Overdue/escalation: no company/site-configurable hazard SLA exists in the
  schema. Escalation sweeps are intentionally deferred to a later
  configuration-backed slice.

## 12. Daily site safety records

Company-configured daily record types (descriptor-driven), submission/review
workflow, immutable submission revisions, effective-dated requirement windows,
and the missing-record report. Base path `/api/v1`.

### 12.1 Lifecycle

```
DRAFT --submit--> SUBMITTED --acknowledge--> UNDER_REVIEW --accept--> ACCEPTED (terminal/closed)
                     |  ^                        |
                     |  |                        +--return--> RETURNED --resubmit--+
                     +-----------return----------+            (resubmit re-enters SUBMITTED)
```

`ACCEPTED` is the terminal "closed" state — the API uses one name everywhere.
Actions:

| Action          | From                   | Actor requirement                                                                                 | Notes                                                                         |
| --------------- | ---------------------- | ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| create/edit     | — (DRAFT), RETURNED    | `SAFETY_RECORD_CREATE` perm + `SAFETY_RECORD_SUBMIT` op, site-bound                               | Idempotency-keyed create; values optional until submit                        |
| submit/resubmit | DRAFT, RETURNED        | the submitter                                                                                     | Validates descriptor values; cuts an immutable submission revision            |
| acknowledge     | SUBMITTED              | `SAFETY_RECORD_REVIEW` op or PI/PD leadership in boundary                                         | Operational receipt only — **never** counts as formal verification            |
| assign-action   | SUBMITTED/UNDER_REVIEW | same review seat                                                                                  | Assignee must be ACTIVE and bound to the record site; assignment ≠ completion |
| return          | SUBMITTED/UNDER_REVIEW | same review seat                                                                                  | Mandatory reason; record re-enters edit                                       |
| accept          | SUBMITTED/UNDER_REVIEW | `SAFETY_RECORD_REVIEW`, plus `SAFETY_RECORD_VERIFY` when the **pinned** type revision requires it | SoD: the submitter can never accept their own record                          |

All transitions require `expectedVersion` (optimistic concurrency) and write
state + immutable `SafetyRecordEvent` + audit + outbox in one transaction.

### 12.2 Submission revisions (immutable)

Every submit/resubmit inserts a `SafetyRecordSubmission` row — a frozen copy
of the submitted values, evidence document ids, audience, relevant metadata,
the pinned `(recordTypeId, recordTypeRevision)` and its pinned
`requireSafetyVerification`, plus submitter + timestamp. Edits after a return
never rewrite earlier revisions; resubmission creates the next revision.
Review decision events (`ACKNOWLEDGED`, `ACTION_ASSIGNED`, `RETURNED`,
`ACCEPTED`) carry the `submissionRevision` they acted on. The optimistic
`version` counter is unrelated to revision numbers.

```
GET /safety/records/{id}/submissions            → revision list (values + metadata)
GET /safety/records/{id}/submissions/{revision} → one revision + its review decisions
```

Both are visibility-gated exactly like the record detail. Historical evidence
stays downloadable while it is linked to the record **or** frozen into any
submission revision; the Document service still enforces AVAILABLE/quarantine
at stream time for everyone, and every download is audited.

### 12.3 Pinned review contract

A record pins `(recordTypeId, recordTypeRevision)` at creation. Publish copies
the descriptor **and** `requireSafetyVerification` into the immutable
`SafetyRecordTypeVersion`; accept/verify reads the pinned row, never the
mutable type. Editing, re-publishing, or retiring a type therefore cannot
weaken the review requirements of an existing submission. ACTIVE types may be
edited: the edit becomes the next revision on publish; existing pins are
untouched.

### 12.4 Audience and read isolation

API permission keys (`SAFETY_RECORD_READ` etc.) only open the API surface —
they never bypass row visibility. Row access, applied uniformly to detail,
list (before pagination), events, submissions, evidence downloads and the
missing report:

1. **Boundary first**: the record's site or project must be inside the
   caller's current boundary (site bindings, department scopes, PI/PD project
   assignments incl. child sites). Sibling projects, unrelated sites and other
   companies are uniform 404s.
2. **Audience second** — unless the reader is privileged. Non-privileged
   readers see a row only when: audience is SITE (default); they are the
   submitter; they are the corrective-action assignee; they are a member of
   the DEPARTMENT audience; or they are a pinned EMPLOYEES target.
3. **Privileged readers** (within boundary only): PI/PD leadership, or holders
   of `SAFETY_RECORD_VIEW` / `SAFETY_RECORD_REVIEW` / `SAFETY_RECORD_VERIFY`
   operations. Quarantine and AVAILABLE checks apply to everyone including
   leadership. **Personnel documents are structurally excluded** (see §12.8):
   a document linked to the employee- or contractor-document surface can
   never become record evidence, so record visibility can never bypass the
   personnel authorization surface for identity/medical/verification files.

**Transfer/deactivation policy (explicit)**: access follows the _current_
organizational binding. After a site transfer the boundary no longer covers
the record — even the submitter and the corrective-action assignee lose read
access on the next request. Deactivation empties the boundary entirely. PI/PD
access ends when the project assignment ends. This mirrors the reviewed
hazard contract.

Notification recipients are re-resolved live at emit time from the same
scope sources. In addition, access is **revalidated at delivery time**: when
the relay delivers a pending outbox event, any recipient who has since lost
boundary/audience/leadership access receives nothing — no inbox row, no
realtime frame, no email intent (fail-closed on lookup errors). Detail and
evidence APIs independently revalidate live on every request. Payloads carry
only ids/status/type-key, so even a delivered notification is a refresh
signal — the client must re-fetch and pass current authorization.

**Retention policy (explicit):** a notification row already written before
revocation is _not_ recalled — historical inbox rows remain visible in the
recipient's inbox as a record that the event once concerned them, but the
linked record itself returns 404/403 on access. Email already sent cannot be
recalled by design; this is why payloads are kept minimal.

### 12.5 Operation provisioning

Catalogue entries (seeded by the migration): `SAFETY_RECORD_SUBMIT`
(inheritable field op — auto-seeds into new SAFETY-category departments,
mirroring `SAFETY_HAZARD_REPORT`), `SAFETY_RECORD_VIEW` and
`SAFETY_RECORD_REVIEW` (non-inheritable/semi-inheritable seats enabled
explicitly per department), `SAFETY_RECORD_VERIFY` (sensitive — requires
explicit dept enablement + direct grant, never inherited),
`SAFETY_RECORD_CONFIGURE` (company-scope administration). Enabling/granting
uses the existing department-operation and employee-operation routes of §3/§4
— there is no separate provisioning path.

**Deployment provisioning for existing installations.** New PROJECT/SITE
departments seed `SAFETY_RECORD_SUBMIT`/`SAFETY_RECORD_REVIEW` automatically
at creation. Departments that existed before this milestone do not — after
`npm run db:migrate:deploy`, run `npm run db:reconcile` (idempotent,
additive-only): it provisions the `SAFETY_RECORD_*` API permission keys onto
owner/admin role templates and backfills the two non-sensitive inheritable
field ops onto existing ACTIVE SAFETY-category departments (TVT-backfill
precedent). `SAFETY_RECORD_VIEW`/`VERIFY` are never backfilled — they remain
explicit per-department/per-employee grants by design.

### 12.6 Requirement windows + the missing-record report

An ACTIVE record type is **never** automatically required anywhere. The
authoritative expectation source is `SafetyRecordRequirement` — an
effective-dated, site/type-specific window:

```
POST   /safety/record-requirements              {siteId, recordTypeId, effectiveFrom, effectiveTo?}   (CONFIGURE)
GET    /safety/record-requirements?siteId=      list windows                                          (READ)
PATCH  /safety/record-requirements/{id}/close   {effectiveTo} — once only                             (CONFIGURE)
```

Windows are append-only and non-overlapping per (site, type); `effectiveFrom`
is never editable and `close` may happen exactly once, so configuration
changes cannot rewrite historical expectations. Dates are local site dates
(`yyyy-mm-dd`). **Bounds are inclusive-inclusive** `[effectiveFrom, effectiveTo]`:
a window covers a date when `effectiveFrom <= date` and (open or `effectiveTo >= date`).
The non-overlap guarantee is enforced at the database level (exclusion
constraint on the date range), so even concurrent creates cannot establish
overlapping windows — the loser receives 409. Closing an already-closed
window is a consistent conflict, never a silent rewrite. **Closing is
non-retroactive**: `effectiveTo` must be the current site-local date or
later — a past date is rejected (422), so dates that were already expected
can never become unconfigured in hindsight. Every close is audit-logged.

```
GET /safety/records/missing?siteId=&date=
→ { configured: false, expectations: [] }                       when no window covers the date
→ { configured: true, expectations: [ { recordTypeId, key, name, state, recordId? } ] }
```

Per expected type, exactly one state: `SUBMITTED` (in review or accepted —
multiple submissions collapse to the earliest), `RETURNED_PENDING` (submitted
but returned, awaiting correction — deliberately distinct from never
submitted), or `MISSING`. Drafts never satisfy an expectation. The report is
a management surface: it requires the boundary plus a privileged/review seat.

### 12.7 Idempotency

Create is keyed on `(companyId, idempotencyKey)` with a semantic payload
fingerprint (canonical JSON, SHA-256). Same key + same payload replays the
original record with no duplicated side effects; same key + different payload
is `409 IDEMPOTENCY_CONFLICT`. The database unique constraint is the final
concurrency guard — two racing creates yield exactly one row, one CREATED
event, one audit entry.

### 12.8 Evidence rules

- Evidence is always an existing platform `Document` — upload once via the
  document API, then attach by id. Maximum 20 distinct files per record in
  total (not per request); re-attaching an already-linked id is a no-op.
- Attachment is possible only in DRAFT/RETURNED, same-company, AVAILABLE,
  and in the record's site/project scope. Post-submission edits can never
  alter an already-reviewed revision — the revision froze its own copy.
- **Personnel documents are structurally excluded**: a document linked to
  the employee-document or contractor-document surface (identity, medical,
  bank, verification categories) can never be attached as record evidence —
  the exclusion keys on the database linkage, not filenames or labels.
  Evidence must be uploaded as a site/project-scoped document in its own
  right. The rejection surfaces as the same uniform validation error, so
  probing reveals nothing about which sensitive documents exist.
- `relatedHazardIds` / `relatedInspectionIds` are validated server-side:
  same-company and belonging to the record's site.

### 12.9 End-to-end example — upload → draft → attach → submit → review → return → resubmit → accept

```bash
# 1. Safety user uploads a photo at site scope — multipart, auto-approved
#    (AVAILABLE immediately). NOTE: there is no standalone /api/v1/documents
#    endpoint; uploads go through the site/project register surface. Full
#    upload reference incl. PI/PD flows: docs/DOCUMENT-UPLOAD-API.md
curl -X POST /api/v1/org/sites/$SITE/documents/upload \
  -F file=@photo.jpg -F documentType=SITE_PHOTO -F title="Walkthrough photo"
#    → 201 — capture the "documentId" field as DOC

# 2. Create the draft (values optional here)
curl -X POST /api/v1/safety/records -d '{
  "siteId": "'$SITE'", "recordTypeKey": "daily-walk", "workDate": "2026-12-20",
  "shiftKey": "general", "zone": "Tower B",
  "idempotencyKey": "client-uuid-7"
}'                                   → { "id": "REC", "version": 0, "status": "DRAFT" }

# 3. Attach evidence (≤20 total; re-attach is a no-op)
curl -X POST /api/v1/safety/records/REC/documents -d '{"documentIds":["DOC"],"expectedVersion":0}'

# 4. Fill answers + submit — revision 1 is cut immutably
curl -X PATCH /api/v1/safety/records/REC -d '{"values":{"housekeeping_ok":true},"expectedVersion":1}'
curl -X POST /api/v1/safety/records/REC/submit -d '{"expectedVersion":2}'

# 5. PI/PD acknowledges (operational) then returns with a mandatory reason
curl -X POST /api/v1/safety/records/REC/acknowledge -d '{"expectedVersion":3}'
curl -X POST /api/v1/safety/records/REC/return -d '{"reason":"photo unclear","expectedVersion":4}'

# 6. Submitter corrects + resubmits — revision 2; revision 1 is never rewritten
curl -X PATCH /api/v1/safety/records/REC -d '{"values":{"housekeeping_ok":true,"observations":"fixed"},"expectedVersion":5}'
curl -X POST /api/v1/safety/records/REC/resubmit -d '{"expectedVersion":6}'

# 7. Designated Safety reviewer accepts (VERIFY op when the pinned revision requires it)
curl -X POST /api/v1/safety/records/REC/accept -d '{"expectedVersion":7}'   → status ACCEPTED (terminal)

# Inspect the immutable history at any time:
curl /api/v1/safety/records/REC/submissions        # both revisions
curl /api/v1/safety/records/REC/submissions/1      # revision 1 + its RETURNED decision
curl /api/v1/safety/records/REC/events             # full timeline
```
