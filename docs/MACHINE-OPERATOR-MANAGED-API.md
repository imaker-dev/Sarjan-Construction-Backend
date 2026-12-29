# Managed Machinery Operators — Account-less Worker API

Operators are **managed workers**, not user accounts. A managed operator is an
`Employee` with `workerClass = MANAGED_WORKER` and `principalId = NULL` — the
database `CHECK` makes the NULL permanent, and invite/claim/provisioning paths
refuse these employees in application code. Machinery staff (or covering
PI/PD) register them, record their work and evidence on their behalf, and
review their work history. No self-login, self-service attendance, or leave
application exists for them — and none is created.

Sourcing (who engaged/supplied the operator) is deliberately separate from
qualification (verified competency evaluations) and from account status.

All routes sit under `/api/v1` with `Authorization: Bearer …` and
`x-company-id: <uuid>`.

---

## 1. Register a managed operator

```
POST /api/v1/machinery-operators/managed
```

**Authority:** `MACHINERY_REQUEST_PORTAL` scope + operation
`MACHINERY_OPERATOR_REGISTER` effective at a department **covering `siteId`**
— machinery or PI/PD. A machinery grant at an unrelated site does not
qualify. `managingDepartmentId` must be an ACTIVE `MACHINERY` department
whose own scope covers `siteId`.

One atomic transaction creates: the worker identity (sequence-generated
`employeeCode`, `principalId` NULL), the managing-department membership, the
`MachineOperatorProfile`, the first `OPEN` `MachineOperatorEngagement`
(sourcing record), document links, an audit entry, and a notification to the
managing department's active staff.

### Payload

| field                                            | req         | rule                                                                                                                                                                                                                                                                         |
| ------------------------------------------------ | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `displayName`                                    | ✔           | 1–200 chars                                                                                                                                                                                                                                                                  |
| `employeeCode`                                   | –           | manual code when the EMPLOYEE sequence allows it; otherwise server-generated                                                                                                                                                                                                 |
| `engagementType`                                 | ✔           | `DIRECT_EMPLOYEE` `CONTRACTOR_WORKER` `DAILY_WAGE` `APPRENTICE` `CONSULTANT` `OTHER`                                                                                                                                                                                         |
| `designation` / `tradeCategory`                  | –           | free-text ≤100 chars                                                                                                                                                                                                                                                         |
| `joiningDate`                                    | –           | `YYYY-MM-DD`                                                                                                                                                                                                                                                                 |
| `contactPhone` / `contactEmail`                  | –           | contact info only — never a login                                                                                                                                                                                                                                            |
| `emergencyContactName` + `emergencyContactPhone` | –           | **pair rule**: both or neither → `422`                                                                                                                                                                                                                                       |
| `dateOfBirth`                                    | –           | `YYYY-MM-DD`, not future                                                                                                                                                                                                                                                     |
| `currentAddress` / `permanentAddress`            | –           | ≤500 chars                                                                                                                                                                                                                                                                   |
| `experienceStartDate`                            | –           | `YYYY-MM-DD`; derived experience is computed from it                                                                                                                                                                                                                         |
| `profilePhotoDocumentId`                         | –           | must ALSO appear in `documents[]` (ownership is created in the same call)                                                                                                                                                                                                    |
| `notes`                                          | –           | ≤1000 chars                                                                                                                                                                                                                                                                  |
| `managingDepartmentId`                           | ✔           | ACTIVE MACHINERY department covering `siteId` → `422`                                                                                                                                                                                                                        |
| `siteId`                                         | ✔           | the authorized site                                                                                                                                                                                                                                                          |
| `sourceKind`                                     | ✔           | `COMPANY_EMPLOYED` `INDEPENDENT_HIRE` `MACHINE_SUPPLIED` `CONTRACTOR_SUPPLIED`                                                                                                                                                                                               |
| `contractorId`                                   | conditional | required for `CONTRACTOR_SUPPLIED`; forbidden otherwise except `MACHINE_SUPPLIED` (must match the machine's `providingContractorId` when the machine records one); must be an ACTIVE same-company contractor (a subcontractor row is a contractor with `parentContractorId`) |
| `providerId`                                     | conditional | allowed for `CONTRACTOR_SUPPLIED`/`MACHINE_SUPPLIED`; must match the machine's supplier/rental/providing vendor when the machine records providers; ACTIVE same-company `MachineryProvider`                                                                                  |
| `machineId`                                      | conditional | required for `MACHINE_SUPPLIED`, optional for `CONTRACTOR_SUPPLIED`, forbidden otherwise; same-company machine                                                                                                                                                               |
| `engagementStartDate` / `engagementEndDate`      | –           | end ≥ start                                                                                                                                                                                                                                                                  |
| `remarks`                                        | –           | ≤1000 chars, stored on the engagement                                                                                                                                                                                                                                        |
| `documents[]`                                    | –           | up to 20 `{documentId, documentType, title, documentNumber?, issuingAuthority?, issueDate?, expiryDate?}` — same contract as employee onboarding; every `documentId` must be an `AVAILABLE` company document                                                                 |
| `idempotencyKey`                                 | ✔           | 8–80 chars, durable — same key + same payload replays the original response                                                                                                                                                                                                  |

For `MACHINE_SUPPLIED`, when the caller omits `contractorId`/`providerId`
they are **derived from the machine's own supply chain**
(`providingContractorId`, `providingVendorId`/`rentalVendorId`/`supplierId`)
so the engagement always carries explicit provenance.

### Minimum payload

```json
{
  "displayName": "Ramesh Kumar",
  "engagementType": "DAILY_WAGE",
  "managingDepartmentId": "<dept-uuid>",
  "siteId": "<site-uuid>",
  "sourceKind": "INDEPENDENT_HIRE",
  "idempotencyKey": "reg-ramesh-0001"
}
```

### Full contractor-supplied payload

```json
{
  "displayName": "Ramesh Kumar",
  "engagementType": "CONTRACTOR_WORKER",
  "contactPhone": "+91-9800000001",
  "dateOfBirth": "1989-05-14",
  "currentAddress": "Site A labour colony",
  "permanentAddress": "Village Rampur, Dist. Pune",
  "emergencyContactName": "Sita Kumar",
  "emergencyContactPhone": "+91-9800000002",
  "experienceStartDate": "2015-01-01",
  "joiningDate": "2026-01-05",
  "managingDepartmentId": "<machinery-dept-uuid>",
  "siteId": "<site-uuid>",
  "sourceKind": "MACHINE_SUPPLIED",
  "machineId": "<machine-uuid>",
  "engagementStartDate": "2026-01-05",
  "engagementEndDate": "2026-06-30",
  "remarks": "Operator arrives with the rented excavator",
  "documents": [
    {
      "documentId": "<doc-uuid>",
      "documentType": "OPERATOR_LICENSE",
      "title": "Heavy Equipment Operator License",
      "documentNumber": "LIC-88123",
      "issuingAuthority": "RTO Pune",
      "expiryDate": "2029-12-31"
    },
    {
      "documentId": "<photo-doc-uuid>",
      "documentType": "PHOTO",
      "title": "Profile photo"
    }
  ],
  "profilePhotoDocumentId": "<photo-doc-uuid>",
  "idempotencyKey": "reg-ramesh-0001"
}
```

### Response `201` (first registration)

```json
{
  "employee": {
    "id": "…",
    "employeeCode": "EMP-0007",
    "displayName": "Ramesh Kumar",
    "engagementType": "CONTRACTOR_WORKER",
    "status": "ACTIVE",
    "principalId": null,
    "workerClass": "MANAGED_WORKER",
    "loginCapable": false
  },
  "profile": { "employeeId": "…", "tier": "RESTRICTED", "eligibility": "ACTIVE", "…": "…" },
  "engagement": {
    "id": "…",
    "sourceKind": "MACHINE_SUPPLIED",
    "status": "OPEN",
    "machineId": "…",
    "machineCode": "EXC-014",
    "contractorId": "…",
    "contractorCode": "CTR-003",
    "providerId": "…",
    "providerCode": "PRV-002",
    "managingDepartmentId": "…",
    "siteId": "…",
    "projectId": "…",
    "engagementStartDate": "2026-01-05",
    "engagementEndDate": "2026-06-30"
  },
  "created": true,
  "replayed": false
}
```

`200` + `replayed: true` on idempotent retry — the same employee identity,
never a duplicate.

### Errors

| status | code                             | when                                                                            |
| ------ | -------------------------------- | ------------------------------------------------------------------------------- |
| 403    | `OPERATION_NOT_ASSIGNED`         | op not effective at any department covering `siteId`                            |
| 404    | `MACHINERY_ENTITY_NOT_FOUND`     | site not found                                                                  |
| 409    | `MACHINERY_IDEMPOTENCY_CONFLICT` | key reused with a different payload                                             |
| 409    | `DUPLICATE_CODE`                 | manual `employeeCode` already taken                                             |
| 422    | `MACHINERY_VALIDATION`           | per-field `field` + `message` — pair rule, source refs, dept/scope, dates, docs |

---

## 2. Existing-worker registration (unchanged contract)

`POST /api/v1/machinery-operators` with `{employeeId, …}` behaves exactly as
before — it creates/refreshes the operator profile on an **existing**
employee and does not set `workerClass`. Use it for employees who were
created through normal onboarding (with or without login).

---

## 3. Sourcing / engagement history

Engagements are **append-only**: a new engagement supersedes the open one by
closing it in the same transaction; rows are never rewritten. Historical
allocation attribution is unaffected (it lives in allocation events).

### List

```
GET /api/v1/machinery-operators/:employeeId/engagements?cursor=&limit=
```

Authority: `MACHINERY_OPERATOR_HISTORY_VIEW` effective at a department
covering the operator's **open-engagement site** (falls back to any machinery
department when no engagement is open). Returns OPEN + CLOSED rows, newest
first, cursor-paginated.

### Record a new engagement (supersede)

```
POST /api/v1/machinery-operators/:employeeId/engagements
```

```json
{
  "sourceKind": "CONTRACTOR_SUPPLIED",
  "contractorId": "<contractor-uuid>",
  "managingDepartmentId": "<machinery-dept-uuid>",
  "siteId": "<site-uuid>",
  "engagementStartDate": "2026-02-01",
  "supersedeReason": "moved to contractor supply",
  "remarks": "…"
}
```

Authority: `MACHINERY_OPERATOR_UPDATE` covering **both** the new site and —
when it differs — the superseded engagement's site, so a manager cannot
detach an operator from a site they do not cover. Same conditional-ref
validation as registration. `201 → { engagement, supersededEngagementId }`.

### Close without replacement

```
POST /api/v1/machinery-operators/:employeeId/engagements/:engagementId/close
{ "closeReason": "engagement ended on schedule" }
```

`200 → { engagementId, status: "CLOSED", closedAt }`. `409
ENGAGEMENT_ALREADY_CLOSED` on a second close.

---

## 4. Scoped list / detail / update

`GET /machinery-operators` gains filters `workerClass=STANDARD|MANAGED_WORKER`,
`sourceKind=…`, `siteId=<uuid>` (site filters on the open engagement). Items
are PUBLIC tier and now carry `workerClass`, `managedWorker`, `loginCapable`,
`sourceKind`, and a `currentEngagement` summary — organizational facts only.

`GET /machinery-operators/:employeeId` — detail tiers are unchanged for
ordinary operators; for a **managed** operator the RESTRICTED tier
additionally requires `MACHINERY_OPERATOR_SENSITIVE_DOCUMENT_VIEW` effective
at a department covering the engagement site. Government identifiers never
appear in any tier — they stay inside `EmployeeDocument`.

`PATCH /machinery-operators/:employeeId` and `POST …/eligibility` — for
managed workers the update op must be effective at a covering department of
the engagement site (sibling-site machinery grants are rejected
`403 OPERATION_NOT_ASSIGNED`). Suspension/reinstatement endpoints are
unchanged — already site-scoped.

---

## 5. No-login enforcement

| path                                | managed worker result                                  |
| ----------------------------------- | ------------------------------------------------------ |
| `POST /employees/:id/invite`        | `409 EMPLOYEE_MANAGED_NO_LOGIN`                        |
| `POST /employees/:id/invite/resend` | `409 EMPLOYEE_MANAGED_NO_LOGIN`                        |
| `POST /employees/:id/assignments`   | `404` (no Principal exists to grant)                   |
| DB write `principalId = …`          | `CHECK Employee_managed_worker_no_principal` violation |

No Principal, claim token, credential, or role assignment is ever created at
registration. Contact phone/email stay contact information. **Conversion**:
a future explicit admin flow may flip `workerClass` + link a Principal
atomically; no automatic conversion exists, and none is implemented here.

---

## 6. Work-derived hours

Derived from **actual machine work ∩ operator-assignment intervals** —
recomputed live on every read, so corrected reports/assignments are reflected
immediately and reads are idempotent. Never booking duration, never custody
duration, never engine hours.

Assignment intervals are rebuilt from `OPERATOR_ASSIGNED` /
`OPERATOR_REASSIGNED` / `OPERATOR_UNASSIGNED` events (`effectiveAt` wins over
`createdAt`). The current `operatorEmployeeId` anchors the open end.
**Incomplete evidence** (legacy rows where the operator was set before
operator events existed) is attributed from allocation creation and flagged
`evidenceIncomplete` — never silently proven.

### Allocation-level detail

```
GET /api/v1/machinery-operators/:employeeId/work-history?from=&to=&cursor=&limit=
```

Each item: allocation/machine/site refs, `assignmentIntervals[]`,
`workSegments[]` (with `provisional` + `evidenceIncomplete` + `minutes`),
`recordedMinutes`, `provisionalMinutes`, `plannedMinutes` (booking window —
deliberately separate), `engineHourMeter {preWork, completion, engineHours}`
from the latest submitted PRE_WORK/COMPLETION revision meter readings, and
`conflicts[]`.

### Daily / period summary

```
GET /api/v1/machinery-operators/:employeeId/work-summary?from=YYYY-MM-DD&to=YYYY-MM-DD
```

Range ≤ 93 days. Emits one row per **site per calendar day in range**
(days are site-local — `site.timezone ?? project.timezone ?? Asia/Kolkata`;
overnight work splits across both dates it touches):

```json
{
  "items": [
    {
      "date": "2026-01-06",
      "siteId": "…",
      "siteCode": "SA",
      "timezone": "Asia/Kolkata",
      "recordedMinutes": 90,
      "provisionalMinutes": 0,
      "allocationIds": ["…"],
      "evidenceIncomplete": false,
      "status": "WORKED"
    }
  ],
  "totals": {
    "recordedMinutes": 90,
    "provisionalMinutes": 0,
    "daysWorked": 1,
    "daysNoRecordedWork": 3,
    "allocationCount": 1,
    "evidenceIncompleteAllocations": []
  },
  "conflicts": [],
  "basis": "Recorded minutes = operator-assignment interval ∩ actual machine work [workStartedAt, workFinishedAt). …",
  "notAttendanceNote": "Work-derived activity only — …",
  "generatedAt": "…"
}
```

`status`: `WORKED` (recorded>0) · `ONGOING` (provisional>0 — job still
running, duration to read time) · `NO_RECORDED_WORK` (no machine work — does
**not** prove absence).

**Overlap rule:** per-day `recordedMinutes` keep each allocation's own
contribution; `totals.recordedMinutes` merge overlapping intervals so
wall-clock never double-counts, and every overlap is surfaced in
`conflicts[]` (`OVERLAPPING_ASSIGNMENTS` with allocation ids + window).

This surface creates **no** attendance sessions, payroll rows, paid days, or
overtime — employee attendance and payroll are untouched.

---

## 7. Walkthrough

```bash
# 1. Machinery staff registers a contractor-supplied operator (no login created)
POST /machinery-operators/managed
{ "displayName":"Ramesh Kumar","engagementType":"CONTRACTOR_WORKER",
  "managingDepartmentId":"<mch-dept>","siteId":"<site-a>",
  "sourceKind":"CONTRACTOR_SUPPLIED","contractorId":"<ctr>",
  "engagementStartDate":"2026-01-05","idempotencyKey":"reg-ramesh-1" }
# → 201: employee EMP-0007 principalId=null, profile ACTIVE, OPEN engagement

# 2. Licence photo/doc via the ordinary employee-document pipeline
POST /employees/<empId>/documents/upload  (multipart)

# 3. Qualification submitted + verified (existing competency flow — unchanged)
POST /machinery/operators/<empId>/qualifications …
POST /machinery/operator-qualifications/<id>/verify …

# 4. Operator assigned to an allocation (employeeId — no JWT needed by them)
POST /machinery-allocations/<allocId>/operator
{ "action":"ASSIGN","operatorEmployeeId":"<empId>","expectedVersion":N,
  "idempotencyKey":"assign-1" }

# 5. Machinery staff record work on their behalf (existing lifecycle)
PUT  /machinery-allocations/<id>/pre-work-report      # evidence
POST /machinery-allocations/<id>/pre-work-report/submit
POST /machinery-allocations/<id>/start
POST /machinery-allocations/<id>/work-finish
POST /machinery-allocations/<id>/completion-report/submit

# 6. PI views the operator's ACTUAL recorded hours
GET  /machinery-operators/<empId>/work-summary?from=2026-01-05&to=2026-01-11
GET  /machinery-operators/<empId>/work-history
GET  /machinery-operators/<empId>/engagements          # sourcing history
```

Requester completion-acceptance, physical-return rules, and fuel witnessed
receipt are unchanged — the operator needs no account at any step.
