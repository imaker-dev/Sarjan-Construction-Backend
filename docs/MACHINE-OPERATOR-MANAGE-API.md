# Machine Operator Management APIs — Machinery Dept & PI/PD

Operators are **managed workers**, not login accounts. A managed operator is an
`Employee` with `workerClass = MANAGED_WORKER` and `principalId = NULL` —
enforced by a database `CHECK`, so no invite/claim/role path can ever give
them a login. Managers (Machinery staff, PI/PD) register them, manage their
sourcing engagements, suspend/reinstate per site, and review work history
derived from actual machine work.

Two registration contracts coexist:

- `POST /machinery-operators/managed` — **direct registration**: creates the
  worker identity + membership + operator profile + sourcing engagement in one
  atomic call. No separate employee-onboarding screen needed.
- `POST /machinery-operators` — **existing-worker registration** (unchanged):
  onboards an existing `employeeId` into the operator registry.

## Shared rules

- Base path `/api/v1`, headers: `Authorization: Bearer <jwt>` + `x-company-id: <uuid>`.
- Every route requires API permission `MACHINERY_REQUEST_PORTAL` in scope.
- Bodies are strict — send only documented fields; unknown fields → `400`.
- Mutations use `idempotencyKey` (8–80 chars) and/or `expectedVersion`
  (optimistic lock → `409` on stale).
- Dates `YYYY-MM-DD`; timestamps ISO-8601 UTC.
- List/detail are **tiered**: `PUBLIC` never exposes DOB/address/contacts;
  `RESTRICTED` adds them when the caller holds the sensitive-view operation.
  Government identifiers never appear in any tier.
- Errors: `403 OPERATION_NOT_ASSIGNED`, `404 MACHINERY_ENTITY_NOT_FOUND`,
  `409 MACHINERY_IDEMPOTENCY_CONFLICT` / `DUPLICATE_CODE` / version conflict,
  `422 MACHINERY_VALIDATION` (per-field `{field, message}` list).

---

# PART 1 — Managed by the Machinery Department

Machinery staff hold operations through their MACHINERY department
membership. Every endpoint below works for them; company-wide acts
(list/register/update for ordinary operators, eligibility, history) need the
operation effective at **any active machinery department**; managed-worker
acts additionally require coverage of the operator's **engagement site**.

## Step 1 — Register a managed operator (atomic)

```
POST /api/v1/machinery-operators/managed
Operation: MACHINERY_OPERATOR_REGISTER (effective at a dept covering siteId)
```

Creates in one transaction: Employee (`MANAGED_WORKER`, `principalId NULL`,
sequence `employeeCode`), primary membership in `managingDepartmentId`,
`MachineOperatorProfile`, first `OPEN` engagement, document links, audit +
notification to managing-dept staff.

**Minimum payload:**

```json
{
  "displayName": "Ramesh Kumar",
  "engagementType": "DAILY_WAGE",
  "managingDepartmentId": "<machinery-dept-uuid>",
  "siteId": "<site-uuid>",
  "sourceKind": "INDEPENDENT_HIRE",
  "idempotencyKey": "reg-ramesh-0001"
}
```

**Full payload (contractor-supplied, with documents):**

```json
{
  "displayName": "Ramesh Kumar Yadav",
  "employeeCode": "OP-RAMESH-01",
  "engagementType": "CONTRACTOR_WORKER",
  "designation": "Excavator Operator",
  "tradeCategory": "Heavy Equipment",
  "joiningDate": "2026-01-05",
  "contactPhone": "+919822011223",
  "contactEmail": "ramesh.y@example.com",
  "emergencyContactName": "Sunita Yadav",
  "emergencyContactPhone": "+919822044556",
  "dateOfBirth": "1988-03-12",
  "currentAddress": "Labour colony, Site A",
  "permanentAddress": "Village Rampur, Dist. Satna, MP",
  "experienceStartDate": "2012-06-01",
  "managingDepartmentId": "<machinery-dept-uuid>",
  "siteId": "<site-uuid>",
  "sourceKind": "CONTRACTOR_SUPPLIED",
  "contractorId": "<contractor-uuid>",
  "providerId": "<provider-uuid>",
  "machineId": "<machine-uuid>",
  "engagementStartDate": "2026-01-05",
  "engagementEndDate": "2026-06-30",
  "remarks": "Supplied by Shree Enterprises for phase 2",
  "documents": [
    {
      "documentId": "<doc-uuid>",
      "documentType": "OPERATOR_LICENSE",
      "title": "Heavy Equipment Operator License",
      "documentNumber": "LIC-88123",
      "issuingAuthority": "RTO Pune",
      "issueDate": "2024-01-15",
      "expiryDate": "2029-12-31"
    },
    {
      "documentId": "<photo-doc-uuid>",
      "documentType": "PHOTO",
      "title": "Profile photo"
    }
  ],
  "profilePhotoDocumentId": "<photo-doc-uuid>",
  "notes": "12 yrs excavator experience",
  "idempotencyKey": "reg-ramesh-0001"
}
```

**Field rules:**

| field                                                                                             | rule                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `displayName`, `engagementType`, `managingDepartmentId`, `siteId`, `sourceKind`, `idempotencyKey` | required                                                                                                                                                                                                                                  |
| `engagementType`                                                                                  | `DIRECT_EMPLOYEE` `CONTRACTOR_WORKER` `DAILY_WAGE` `APPRENTICE` `CONSULTANT` `OTHER`                                                                                                                                                      |
| `emergencyContactName` + `emergencyContactPhone`                                                  | pair rule — both or neither → `422`                                                                                                                                                                                                       |
| `sourceKind`                                                                                      | `COMPANY_EMPLOYED` / `INDEPENDENT_HIRE`: no contractor/provider/machine refs allowed. `CONTRACTOR_SUPPLIED`: `contractorId` required. `MACHINE_SUPPLIED`: `machineId` required; provider/contractor derived from the machine when omitted |
| `managingDepartmentId`                                                                            | must be an ACTIVE `MACHINERY` department covering `siteId`                                                                                                                                                                                |
| `profilePhotoDocumentId`                                                                          | must also appear inside `documents[]`                                                                                                                                                                                                     |
| `documents[]`                                                                                     | ≤20 rows; every `documentId` must be an `AVAILABLE` company document                                                                                                                                                                      |

**Response `201`:**

```json
{
  "employee": {
    "id": "b7f…",
    "employeeCode": "EMP-0042",
    "displayName": "Ramesh Kumar Yadav",
    "engagementType": "CONTRACTOR_WORKER",
    "designation": "Excavator Operator",
    "tradeCategory": "Heavy Equipment",
    "joiningDate": "2026-01-05",
    "contactPhone": "+919822011223",
    "contactEmail": "ramesh.y@example.com",
    "status": "ACTIVE",
    "principalId": null,
    "workerClass": "MANAGED_WORKER",
    "loginCapable": false
  },
  "profile": {
    "employeeId": "b7f…",
    "employeeCode": "EMP-0042",
    "tier": "RESTRICTED",
    "eligibility": "ACTIVE",
    "managedWorker": true,
    "loginCapable": false,
    "version": 0
  },
  "engagement": {
    "id": "e9a…",
    "sourceKind": "CONTRACTOR_SUPPLIED",
    "status": "OPEN",
    "contractorId": "…",
    "contractorCode": "CTR-003",
    "contractorName": "Shree Enterprises",
    "providerId": "…",
    "providerCode": "PRV-002",
    "machineId": "…",
    "machineCode": "EXC-014",
    "managingDepartmentId": "…",
    "siteId": "…",
    "engagementStartDate": "2026-01-05",
    "engagementEndDate": "2026-06-30"
  },
  "created": true,
  "replayed": false
}
```

Retry the same `idempotencyKey` + same payload → `200 { …, "replayed": true }`
(the same identity, never a duplicate). Same key + different payload →
`409 MACHINERY_IDEMPOTENCY_CONFLICT`.

## Step 2 — List operators (PUBLIC tier)

```
GET /api/v1/machinery-operators?q=&eligibility=ACTIVE&workerClass=MANAGED_WORKER&sourceKind=&siteId=&cursor=&limit=
Operation: MACHINERY_OPERATOR_VIEW at any machinery dept
```

```json
{
  "items": [
    {
      "employeeId": "b7f…",
      "employeeCode": "EMP-0042",
      "displayName": "Ramesh Kumar Yadav",
      "designation": "Excavator Operator",
      "employeeStatus": "ACTIVE",
      "workerClass": "MANAGED_WORKER",
      "managedWorker": true,
      "loginCapable": false,
      "sourceKind": "CONTRACTOR_SUPPLIED",
      "currentEngagement": {
        "id": "e9a…",
        "sourceKind": "CONTRACTOR_SUPPLIED",
        "contractorCode": "CTR-003",
        "siteCode": "ST-A01"
      },
      "eligibility": "ACTIVE",
      "suspendedSiteIds": [],
      "experienceStartDate": "2012-06-01"
    }
  ],
  "nextCursor": "eyJ…"
}
```

`workerClass=MANAGED_WORKER` lists only account-less operators;
`sourceKind`/`siteId` filter by open engagement; `q` matches name/code.

## Step 3 — Operator detail

```
GET /api/v1/machinery-operators/:employeeId
Operation: MACHINERY_OPERATOR_VIEW (any machinery dept)
          + MACHINERY_OPERATOR_SENSITIVE_DOCUMENT_VIEW → RESTRICTED tier
```

```json
{
  "employeeId": "b7f…",
  "tier": "RESTRICTED",
  "managedWorker": true,
  "eligibility": "ACTIVE",
  "suspendedSiteIds": [],
  "engagementType": "CONTRACTOR_WORKER",
  "contactPhone": "+919822011223",
  "contactEmail": "ramesh.y@example.com",
  "emergencyContactName": "Sunita Yadav",
  "emergencyContactPhone": "+919822044556",
  "joiningDate": "2026-01-05",
  "dateOfBirth": "1988-03-12",
  "currentAddress": "Labour colony, Site A",
  "permanentAddress": "…",
  "profilePhotoDocumentId": "<photo-doc-uuid>",
  "currentEngagement": {
    "sourceKind": "CONTRACTOR_SUPPLIED",
    "contractorCode": "CTR-003",
    "siteId": "…"
  },
  "version": 0,
  "createdAt": "…",
  "updatedAt": "…"
}
```

Without the sensitive op → same body minus the `RESTRICTED` extension fields,
`tier: "PUBLIC"`. For managed workers the sensitive op must be effective at a
department covering the engagement site.

## Step 4 — Update profile fields

```
PATCH /api/v1/machinery-operators/:employeeId
Operation: MACHINERY_OPERATOR_UPDATE (site-covering for managed workers)
```

```json
{
  "currentAddress": "New camp, Site A gate 2",
  "notes": "Certified on 20t excavator",
  "expectedVersion": 0
}
```

`null` clears a field. `200 → { "profile": { …, "version": 1 } }`.

## Step 5 — Company-wide eligibility

```
POST /api/v1/machinery-operators/:employeeId/eligibility
Operation: MACHINERY_OPERATOR_UPDATE (site-covering for managed workers)
```

```json
{ "eligibility": "INACTIVE", "reason": "Left site pending verification", "expectedVersion": 1 }
```

`200 → { profile }`. `INACTIVE` blocks assignment everywhere; does not touch
`Employee.status`.

## Step 6 — Suspend / reinstate at a site

```
POST /api/v1/machinery-operators/:employeeId/site-suspension     → 201
POST /api/v1/machinery-operators/:employeeId/site-reinstatement  → 200
Ops: MACHINERY_OPERATOR_SITE_SUSPEND / _REINSTATE at any covering dept
```

```json
{ "siteId": "<site-uuid>", "reason": "Incident under review at Site A" }
```

```json
{ "suspensionId": "s1…", "employeeId": "b7f…", "siteId": "…", "status": "OPEN", "suspendedAt": "…" }
```

Suspension blocks assignment **only at that site**; the operator stays usable
elsewhere. Reinstatement sets the row `LIFTED` with `liftReason`.

## Step 7 — Sourcing engagements (append-only)

```
GET  /api/v1/machinery-operators/:employeeId/engagements?cursor=&limit=
POST /api/v1/machinery-operators/:employeeId/engagements
POST /api/v1/machinery-operators/:employeeId/engagements/:engagementId/close
```

**Record a new engagement** (closes the open one in the same tx):

```json
{
  "sourceKind": "MACHINE_SUPPLIED",
  "machineId": "<machine-uuid>",
  "managingDepartmentId": "<machinery-dept-uuid>",
  "siteId": "<site-uuid>",
  "engagementStartDate": "2026-02-01",
  "supersedeReason": "moved to machine-supplied engagement",
  "remarks": "Arrived with CAT 320 rental"
}
```

`201 → { "engagement": {…OPEN…}, "supersededEngagementId": "e9a…" }`. The
update op must cover **both** the new site and the superseded site's.

**Close without replacement:**

```json
{ "closeReason": "engagement ended on schedule" }
```

`200 → { "engagementId": "…", "status": "CLOSED", "closedAt": "…" }`.

**List** — OPEN + CLOSED, newest first:

```json
{
  "items": [
    {
      "id": "…",
      "sourceKind": "MACHINE_SUPPLIED",
      "status": "OPEN",
      "machineCode": "EXC-021",
      "contractorCode": null,
      "providerCode": "PRV-002",
      "siteCode": "ST-A01",
      "engagementStartDate": "2026-02-01"
    },
    {
      "id": "e9a…",
      "sourceKind": "CONTRACTOR_SUPPLIED",
      "status": "CLOSED",
      "contractorCode": "CTR-003",
      "closedAt": "…",
      "closeReason": "moved to machine-supplied engagement"
    }
  ],
  "nextCursor": null
}
```

## Step 8 — Assignment history

```
GET /api/v1/machinery-operators/:employeeId/history?cursor=&limit=
Operation: MACHINERY_OPERATOR_HISTORY_VIEW at any machinery dept
```

Allocations where this operator is the **current** operator:

```json
{
  "items": [
    {
      "allocationId": "…",
      "allocationCode": "MO-A0007",
      "machineId": "…",
      "machineCode": "EXC-014",
      "machineName": "CAT 320",
      "siteId": "…",
      "status": "IN_USE",
      "reservedStartAt": "…",
      "reservedEndAt": "…",
      "workStartedAt": "…",
      "workFinishedAt": null,
      "returnedAt": null,
      "returnConfirmedAt": null
    }
  ],
  "nextCursor": null
}
```

## Step 9 — Work history (derived hours, per allocation)

```
GET /api/v1/machinery-operators/:employeeId/work-history?from=&to=&cursor=&limit=
Operation: MACHINERY_OPERATOR_HISTORY_VIEW at a dept covering the engagement site
```

Recorded work = `workStartedAt→workFinishedAt` ∩ operator-assignment
intervals. Never booking/reservation/custody windows.

```json
{
  "items": [
    {
      "allocationId": "…",
      "allocationCode": "MO-A0007",
      "allocationStatus": "IN_USE",
      "machineId": "…",
      "machineCode": "EXC-014",
      "machineName": "CAT 320",
      "siteId": "…",
      "siteCode": "ST-A01",
      "timezone": "Asia/Kolkata",
      "reservedStartAt": "2026-01-06T08:30:00Z",
      "reservedEndAt": "2026-01-06T16:30:00Z",
      "workStartedAt": "2026-01-06T14:00:00Z",
      "workFinishedAt": "2026-01-06T20:00:00Z",
      "assignmentIntervals": [
        {
          "start": "2026-01-06T14:00:00Z",
          "end": "2026-01-06T16:00:00Z",
          "evidenceIncomplete": false
        },
        {
          "start": "2026-01-06T18:00:00Z",
          "end": "2026-01-06T20:00:00Z",
          "evidenceIncomplete": false
        }
      ],
      "workSegments": [
        {
          "start": "2026-01-06T14:00:00Z",
          "end": "2026-01-06T16:00:00Z",
          "provisional": false,
          "evidenceIncomplete": false,
          "minutes": 120
        },
        {
          "start": "2026-01-06T18:00:00Z",
          "end": "2026-01-06T20:00:00Z",
          "provisional": false,
          "evidenceIncomplete": false,
          "minutes": 120
        }
      ],
      "recordedMinutes": 240,
      "provisionalMinutes": 0,
      "plannedMinutes": 480,
      "engineHourMeter": { "preWork": "1005.5", "completion": "1012.0", "engineHours": 6.5 },
      "conflicts": []
    }
  ],
  "nextCursor": null,
  "basis": "Recorded work = actual workStartedAt→workFinishedAt intersected with operator-assignment intervals."
}
```

## Step 10 — Daily/period work summary

```
GET /api/v1/machinery-operators/:employeeId/work-summary?from=YYYY-MM-DD&to=YYYY-MM-DD
Operation: MACHINERY_OPERATOR_HISTORY_VIEW (site-covering); range ≤ 93 days
```

Overlapping intervals are merged (no double-count), split at **site-local**
midnights:

```json
{
  "operatorEmployeeId": "b7f…",
  "from": "2026-01-06",
  "to": "2026-01-07",
  "items": [
    {
      "date": "2026-01-06",
      "siteId": "…",
      "siteCode": "ST-A01",
      "timezone": "Asia/Kolkata",
      "recordedMinutes": 150,
      "provisionalMinutes": 0,
      "allocationIds": ["…"],
      "evidenceIncomplete": false,
      "status": "WORKED"
    },
    {
      "date": "2026-01-07",
      "siteId": "…",
      "siteCode": "ST-A01",
      "timezone": "Asia/Kolkata",
      "recordedMinutes": 90,
      "provisionalMinutes": 0,
      "allocationIds": ["…"],
      "evidenceIncomplete": false,
      "status": "WORKED"
    }
  ],
  "totals": {
    "recordedMinutes": 240,
    "provisionalMinutes": 0,
    "daysWorked": 2,
    "daysNoRecordedWork": 0,
    "allocationCount": 1,
    "evidenceIncompleteAllocations": []
  },
  "conflicts": [],
  "basis": "…",
  "notAttendanceNote": "Work-derived activity only — NO_RECORDED_WORK does not prove absence.",
  "generatedAt": "2026-12-29T03:00:00Z"
}
```

`NO_RECORDED_WORK` ≠ absence; `ONGOING` = open/provisional job; conflicts
(`DUPLICATE_ASSIGNMENT`, `ORPHANED_ASSIGNMENT`, overlaps) are surfaced, never
silently double-counted.

## Step 11 — Assign & record work (existing APIs, unchanged)

```
POST /api/v1/machinery-allocations/:id/operator
{ "expectedVersion": 3, "action": "ASSIGN", "operatorEmployeeId": "b7f…",
  "effectiveAt": "2026-01-06T14:00:00Z", "idempotencyKey": "alloc42-assign-1" }
```

Then the normal lifecycle: `pre-work-report/submit` → `/start` → `/work-finish`
→ `completion-report/submit`. Eligibility/competency/suspension are re-checked
at every step — registration alone never qualifies an operator. The operator
needs no JWT at any point.

---

# PART 2 — Managed by PI / PD

PI/PD manage managed workers **within their project/site boundary** through
the `leadershipInheritable` operation coverage — no new operation grants are
created for them, and their authority is always resolved against departments
whose scope covers the target site (`COMPANY`/`HEAD_OFFICE`/`PROJECT`/`SITE`).

## What PI/PD can do (site-covering ops)

| action                    | endpoint                                        | op needed (effective at a covering dept)                                             |
| ------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------ |
| Register managed operator | `POST /machinery-operators/managed`             | `MACHINERY_OPERATOR_REGISTER` covering `siteId`                                      |
| List / detail             | `GET /machinery-operators[/:id]`                | `MACHINERY_OPERATOR_VIEW` at a machinery dept they lead                              |
| Restricted detail         | same                                            | `MACHINERY_OPERATOR_SENSITIVE_DOCUMENT_VIEW` covering the engagement site            |
| Update managed worker     | `PATCH /machinery-operators/:id`                | `MACHINERY_OPERATOR_UPDATE` covering engagement site                                 |
| Suspend / reinstate       | `POST …/site-suspension` `…/site-reinstatement` | `_SITE_SUSPEND` / `_SITE_REINSTATE` covering the site                                |
| Engagements               | `GET/POST …/engagements`, `…/close`             | `MACHINERY_OPERATOR_HISTORY_VIEW` / `MACHINERY_OPERATOR_UPDATE` covering the site(s) |
| Work history / summary    | `GET …/work-history` `…/work-summary`           | `MACHINERY_OPERATOR_HISTORY_VIEW` covering the site                                  |

## What PI/PD cannot do

- Any act at a site **outside their scope** — a machinery grant at an
  unrelated site never unlocks a managed worker's records (`403`).
- Company-wide acts on **non-managed** operators when their coverage doesn't
  reach any machinery department (list is `MACHINERY_OPERATOR_VIEW` at a
  machinery dept — PI/PD qualify only via leadership coverage of one).
- Anything the operator can't do either — PI/PD manage workers; they don't
  create accounts for them.

## Step 1 — Register at a covered site (identical contract)

```
POST /api/v1/machinery-operators/managed
```

```json
{
  "displayName": "Suresh Patil",
  "engagementType": "DAILY_WAGE",
  "contactPhone": "+919855001122",
  "emergencyContactName": "Meena Patil",
  "emergencyContactPhone": "+919855001133",
  "dateOfBirth": "1991-07-22",
  "currentAddress": "Site B labour camp",
  "experienceStartDate": "2016-04-01",
  "managingDepartmentId": "<machinery-dept-uuid>",
  "siteId": "<site-B-uuid>",
  "sourceKind": "COMPANY_EMPLOYED",
  "engagementStartDate": "2026-01-10",
  "idempotencyKey": "pi-reg-suresh-0001"
}
```

`201 →` same `{employee, profile, engagement}` envelope as Part 1. If the PI's
coverage doesn't reach `siteId` → `403 OPERATION_NOT_ASSIGNED`;
`managingDepartmentId` must still be an ACTIVE MACHINERY dept covering the site.

## Step 2 — Verify sourcing / engagement

```
POST /api/v1/machinery-operators/:employeeId/engagements
```

```json
{
  "sourceKind": "CONTRACTOR_SUPPLIED",
  "contractorId": "<contractor-uuid>",
  "managingDepartmentId": "<machinery-dept-uuid>",
  "siteId": "<site-B-uuid>",
  "engagementStartDate": "2026-02-01",
  "supersedeReason": "moved to contractor supply",
  "remarks": "Approved transfer"
}
```

The op must cover **both** the new site and the superseded engagement's site —
a PI can't detach an operator from a site they don't cover.

## Step 3 — Suspend / reinstate within their site

```json
POST /machinery-operators/:employeeId/site-suspension
{ "siteId": "<site-B-uuid>", "reason": "Safety violation under review" }
```

`201 → { suspensionId, status: "OPEN" }`. A PI's suspension at Site B never
affects the operator's usability at Site A.

## Step 4 — Review actual recorded hours

```
GET /api/v1/machinery-operators/:employeeId/work-summary?from=2026-02-01&to=2026-02-07
```

PI sees only what the site-covering `MACHINERY_OPERATOR_HISTORY_VIEW` unlocks —
the same derived-day rows (`WORKED`/`ONGOING`/`NO_RECORDED_WORK`), allocation
breakdowns, conflicts, and `evidenceIncomplete` flags described in Part 1
steps 9–10. These are **work-derived** numbers: assignment interval ∩ actual
work interval, site-timezone day splits, no payroll/attendance semantics.

## Step 5 — Detail reads stay tiered

`GET /machinery-operators/:employeeId` returns `PUBLIC` fields for PI/PD
unless `MACHINERY_OPERATOR_SENSITIVE_DOCUMENT_VIEW` is effective at a
department covering the engagement site — then contacts/DOB/address appear
(`RESTRICTED`). Ordinary list rows never leak personal data either way.

---

## Walkthrough end-to-end (machinery → PI view)

1. Machinery staff `POST /machinery-operators/managed` (company/contractor/
   machine-supplied) → `201`.
2. Qualification verified via the competency flow (separate op) — registration
   alone proves nothing.
3. Machinery `POST /machinery-allocations/:id/operator` `{action:"ASSIGN"}`.
4. Machinery records `pre-work-report/submit` → `/start` → `/work-finish` →
   `completion-report/submit`.
5. PI/PD `GET …/work-summary?from=…&to=…` → the operator's actual recorded
   hours inside their site boundary.
