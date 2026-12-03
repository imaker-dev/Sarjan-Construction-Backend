# Safety Module — Complete API, Process & Frontend Integration Guide

> **Base URL:** `http://localhost:3000/api/v1`  
> **Source:** `src/modules/safety/routes.ts`, `src/modules/safety/service.ts`, `src/modules/safety/types.ts`, `docs/SAFETY-API.md`  
> **Related:** [Safety Phase 1 Admin Guide](./SAFETY-API.md) · [Flutter Operation Access Guide](./FLUTTER-OPERATION-ACCESS-GUIDE.md)

---

## 1. End-to-End Safety Process (Admin → PI → Safety Officer)

```mermaid
flowchart LR
    A["1. Company Owner\nEnable Delegations"] --> B["2. PI / Admin\nCreate & Activate SAFETY Dept"]
    B --> C["3. PI / Admin\nOnboard Safety Officer\ninto SAFETY Dept"]
    C --> D["4. PI / Admin\nInvite Safety Officer\n(auto-grants EMPLOYEE role)"]
    D --> E["5. Safety Officer\nAccept Invite & Login\n(/auth/claim -> /auth/login)"]
    E --> F["6. Field Safety Execution\nHazards, Incidents,\nInspections & CAPA"]
```

### Step 0 — Company Setup (Company Owner, One-Time)

Enable delegated switches on `PATCH /api/v1/org/company/delegations`:

```json
{
  "expectedVersion": 0,
  "deptManage": true,
  "placement": true,
  "employeeOnboard": true,
  "operationManage": true,
  "employeeInvite": true
}
```

### Step 1 — Create & Activate `SAFETY` Department (PI or Admin)

1. `POST /api/v1/departments`:
   ```json
   {
     "scopeType": "SITE",
     "scopeId": "<site-uuid>",
     "code": "SAF",
     "name": "Site Safety Department",
     "category": "SAFETY"
   }
   ```
   > Auto-seeds all non-sensitive, `leadershipInheritable` `SAFETY` operations + `PROJECT_SAFETY_REPORT_VIEW` for `SITE`/`PROJECT` scope.
2. `POST /api/v1/departments/:id/status`:
   ```json
   { "to": "ACTIVE", "expectedVersion": 1 }
   ```

### Step 2 — Onboard / Place Safety Officer (PI or Admin)

- **New employee:** `POST /api/v1/departments/:deptId/onboard` (creates profile + `ACTIVE` primary membership in `SAFETY` dept).
- **Existing employee:** `POST /api/v1/departments/:deptId/members` with `{ "employeeId": "<uuid>" }`.
- _(Important)_ Do **not** use `POST /api/v1/employees` for PI — that is company-wide (`EMPLOYEE_MANAGE`) only.

### Step 3 — Invite & Activate Safety Officer Account

1. **Invite:** `POST /api/v1/employees/:id/invite` with `{ "loginId": "officer@example.com", "loginIdType": "EMAIL" }`.
   - Requires the employee to have an active membership in an `ACTIVE` `SAFETY` department inside the PI's boundary.
   - Automatically grants the `EMPLOYEE` role at `COMPANY` scope.
2. **Claim & Login:** Employee calls `POST /api/v1/auth/claim`, then `POST /api/v1/auth/login`, then `GET /api/v1/auth/me`.
   - `/auth/me` returns `"functionalCategory": "SAFETY"`, `"functionalRoleKey": "SAFETY"`, `"roleName": "Safety Engineer"` (or their designation), and their live `operations` array.

---

## 2. Common API Rules for Frontend (Web & Flutter)

### Required Headers

```http
Authorization: Bearer <accessToken>
x-company-id: <company-uuid>
Content-Type: application/json
```

### Authorization & Scope Isolation

- Every Safety endpoint checks:
  1. **Operation key** (`403 OPERATION_NOT_ASSIGNED` if missing; `COMPANY_OWNER` bypasses).
  2. **Site/Project boundary** (`403 ACCESS_DENIED` if the target `siteId` / record is outside the user's active department memberships or `PROJECT_DIRECTOR`/`PROJECT_INCHARGE` assignments).
- **Review / Investigate / Close** operations have `leadershipInheritable = false`, meaning PI/PD do not auto-inherit them unless explicitly granted.

### Idempotency & Optimistic Concurrency

- **All `POST` create endpoints** require `idempotencyKey` (string, `1..80` chars — generate a UUID per form submit attempt and reuse on network retry).
- **All state transitions / updates** require `expectedVersion` (integer `>= 0`). If another user updated the record first, the backend returns **`409 SAFETY_CONFLICT`** — prompt the user to refresh.
- Invalid state transitions return **`409 INVALID_SAFETY_TRANSITION`**.

### Pagination

All list endpoints (`GET`) use **keyset cursor pagination**:

- Query params: `siteId`, `projectId`, `status`, `severity` (`LOW | MEDIUM | HIGH | CRITICAL`), `cursor` (last item's `id`), `limit` (`1..100`, default `50`).
- Response: `{ "items": [...], "nextCursor": "<uuid | null>" }`.

---

## 3. Hazards API

### State Machine

```mermaid
stateDiagram-v2
    [*] --> OPEN : POST /safety/hazards
    OPEN --> UNDER_REVIEW : POST /review
    OPEN --> MITIGATED : POST /review
    UNDER_REVIEW --> MITIGATED : POST /review
    OPEN --> CLOSED : POST /close
    UNDER_REVIEW --> CLOSED : POST /close
    MITIGATED --> CLOSED : POST /close
```

| Method & Endpoint                        | Required Operation                                                                                       | Body / Query                                                                                    |
| :--------------------------------------- | :------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------- |
| `POST /api/v1/safety/hazards`            | `SAFETY_HAZARD_REPORT`                                                                                   | `{ siteId, title, description, location?, category?, severity?, documentIds?, idempotencyKey }` |
| `GET /api/v1/safety/hazards`             | `SAFETY_HAZARD_REPORT` \| `SAFETY_HAZARD_REVIEW` \| `SAFETY_REPORT_VIEW` \| `PROJECT_SAFETY_REPORT_VIEW` | `?siteId=&projectId=&status=&severity=&cursor=&limit=`                                          |
| `GET /api/v1/safety/hazards/:id`         | Same as list                                                                                             | —                                                                                               |
| `POST /api/v1/safety/hazards/:id/review` | `SAFETY_HAZARD_REVIEW`                                                                                   | `{ status: "UNDER_REVIEW" \| "MITIGATED", notes?, expectedVersion }`                            |
| `POST /api/v1/safety/hazards/:id/close`  | `SAFETY_HAZARD_REVIEW`                                                                                   | `{ closureNotes?, expectedVersion }`                                                            |

**Example Create (`201 Created`):**

```json
{
  "siteId": "7c0e8400-e29b-41d4-a716-446655440101",
  "title": "Uncovered excavation pit",
  "description": "Missing safety barricade near Gate 2",
  "location": "Gate 2 East",
  "category": "EXCAVATION",
  "severity": "HIGH",
  "documentIds": [],
  "idempotencyKey": "haz-20261202-001"
}
```

---

## 4. Incidents & Near-Miss API

### State Machine

```mermaid
stateDiagram-v2
    [*] --> REPORTED : POST /safety/incidents
    REPORTED --> INVESTIGATING : POST /investigate
    REPORTED --> UNDER_REVIEW : POST /review
    INVESTIGATING --> UNDER_REVIEW : POST /review
    UNDER_REVIEW --> CLOSED : POST /close
```

| Method & Endpoint                               | Required Operation                                                                                                                                                                                    | Body / Query                                                                                                                                                                        |
| :---------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/v1/safety/incidents`                 | `SAFETY_INCIDENT_REPORT` (or `SAFETY_NEAR_MISS_REPORT` when `type: "NEAR_MISS"`)                                                                                                                      | `{ siteId, type?: "INCIDENT" \| "NEAR_MISS", title, description, location?, occurredAt (ISO date-time), severity?, injuredCount?, immediateAction?, documentIds?, idempotencyKey }` |
| `GET /api/v1/safety/incidents`                  | `SAFETY_INCIDENT_REPORT` \| `SAFETY_NEAR_MISS_REPORT` \| `SAFETY_INCIDENT_INVESTIGATE` \| `SAFETY_INCIDENT_REVIEW` \| `SAFETY_INCIDENT_CLOSE` \| `SAFETY_REPORT_VIEW` \| `PROJECT_SAFETY_REPORT_VIEW` | `?siteId=&projectId=&type=&status=&severity=&cursor=&limit=`                                                                                                                        |
| `GET /api/v1/safety/incidents/:id`              | Same as list                                                                                                                                                                                          | —                                                                                                                                                                                   |
| `POST /api/v1/safety/incidents/:id/investigate` | `SAFETY_INCIDENT_INVESTIGATE`                                                                                                                                                                         | `{ rootCause, immediateAction?, expectedVersion }`                                                                                                                                  |
| `POST /api/v1/safety/incidents/:id/review`      | `SAFETY_INCIDENT_REVIEW`                                                                                                                                                                              | `{ reviewNotes?, expectedVersion }`                                                                                                                                                 |
| `POST /api/v1/safety/incidents/:id/close`       | `SAFETY_INCIDENT_CLOSE`                                                                                                                                                                               | `{ closureNotes?, expectedVersion }`                                                                                                                                                |

---

## 5. Safety Inspections API

### State Machine

```mermaid
stateDiagram-v2
    [*] --> DRAFT : POST /safety/inspections
    DRAFT --> IN_PROGRESS : PATCH /conduct
    IN_PROGRESS --> IN_PROGRESS : PATCH /conduct
    DRAFT --> SUBMITTED : POST /submit
    IN_PROGRESS --> SUBMITTED : POST /submit
    SUBMITTED --> REVIEWED : POST /review
    REVIEWED --> CLOSED : POST /close
```

| Method & Endpoint                              | Required Operation                                                                                                                           | Body / Query                                                                                                                  |
| :--------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/v1/safety/inspections`              | `SAFETY_INSPECTION_CREATE`                                                                                                                   | `{ siteId, title, inspectionType, scheduledDate? (YYYY-MM-DD), items: [{ title, category? }], documentIds?, idempotencyKey }` |
| `GET /api/v1/safety/inspections`               | `SAFETY_INSPECTION_VIEW` \| `CREATE` \| `CONDUCT` \| `SUBMIT` \| `REVIEW` \| `CLOSE` \| `SAFETY_REPORT_VIEW` \| `PROJECT_SAFETY_REPORT_VIEW` | `?siteId=&projectId=&status=&cursor=&limit=`                                                                                  |
| `GET /api/v1/safety/inspections/:id`           | Same as list                                                                                                                                 | Returns header + `items` ordered by `lineNo`                                                                                  |
| `PATCH /api/v1/safety/inspections/:id/conduct` | `SAFETY_INSPECTION_CONDUCT`                                                                                                                  | `{ items: [{ lineNo, result: "PASS" \| "FAIL" \| "NA", remarks?, documentId? }], summary?, expectedVersion }`                 |
| `POST /api/v1/safety/inspections/:id/submit`   | `SAFETY_INSPECTION_SUBMIT`                                                                                                                   | `{ summary?, expectedVersion }`                                                                                               |
| `POST /api/v1/safety/inspections/:id/review`   | `SAFETY_INSPECTION_REVIEW`                                                                                                                   | `{ reviewNotes?, expectedVersion }`                                                                                           |
| `POST /api/v1/safety/inspections/:id/close`    | `SAFETY_INSPECTION_CLOSE`                                                                                                                    | `{ expectedVersion }`                                                                                                         |

> **Auto-scoring:** `PATCH /conduct` automatically computes `overallScore` (`0–100`) from `PASS / (PASS + FAIL) * 100` (excluding `NA` items).

---

## 6. Corrective & Preventive Actions (CAPA) API

### State Machine

```mermaid
stateDiagram-v2
    [*] --> OPEN : POST /safety/actions
    OPEN --> ASSIGNED : POST /assign
    OPEN --> IN_PROGRESS : PATCH /actions/:id
    ASSIGNED --> IN_PROGRESS : PATCH /actions/:id
    IN_PROGRESS --> PENDING_VERIFICATION : PATCH /actions/:id
    PENDING_VERIFICATION --> VERIFIED : POST /verify
    VERIFIED --> CLOSED : POST /close
    OPEN --> ESCALATED : POST /escalate
    ASSIGNED --> ESCALATED : POST /escalate
    IN_PROGRESS --> ESCALATED : POST /escalate
    PENDING_VERIFICATION --> ESCALATED : POST /escalate
    ESCALATED --> ASSIGNED : POST /assign
    ESCALATED --> IN_PROGRESS : PATCH /actions/:id
```

| Method & Endpoint                          | Required Operation                                                  | Body / Query                                                                                                                                                   |
| :----------------------------------------- | :------------------------------------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/v1/safety/actions`              | `SAFETY_ACTION_CREATE`                                              | `{ siteId, hazardId?, incidentId?, inspectionId?, title, description, priority?, dueDate? (YYYY-MM-DD), assignedToEmployeeId?, documentIds?, idempotencyKey }` |
| `GET /api/v1/safety/actions`               | Any CAPA op \| `SAFETY_REPORT_VIEW` \| `PROJECT_SAFETY_REPORT_VIEW` | `?siteId=&projectId=&status=&severity=&assignedToEmployeeId=&cursor=&limit=`                                                                                   |
| `POST /api/v1/safety/actions/:id/assign`   | `SAFETY_ACTION_ASSIGN`                                              | `{ assignedToEmployeeId, dueDate?, expectedVersion }`                                                                                                          |
| `PATCH /api/v1/safety/actions/:id`         | `SAFETY_ACTION_UPDATE`                                              | `{ status: "IN_PROGRESS" \| "PENDING_VERIFICATION", actionTaken, documentIds?, expectedVersion }`                                                              |
| `POST /api/v1/safety/actions/:id/verify`   | `SAFETY_ACTION_VERIFY`                                              | `{ verificationNotes?, expectedVersion }`                                                                                                                      |
| `POST /api/v1/safety/actions/:id/close`    | `SAFETY_ACTION_CLOSE`                                               | `{ expectedVersion }`                                                                                                                                          |
| `POST /api/v1/safety/actions/:id/escalate` | `SAFETY_ACTION_ESCALATE`                                            | `{ reason, expectedVersion }`                                                                                                                                  |

---

## 7. Frontend Implementation Guide (Web & Flutter)

### 7.1 UI Button & Screen Gating Matrix

Always gate Safety UI controls using `operations` from `GET /api/v1/auth/me` (with `COMPANY_OWNER` full-access fallback):

| UI Feature / Action                 | Operation Key to Check                                         |
| :---------------------------------- | :------------------------------------------------------------- |
| Show Safety Module in Nav           | Any `SAFETY_*` or `PROJECT_SAFETY_REPORT_VIEW` in `operations` |
| "Report Hazard" button              | `SAFETY_HAZARD_REPORT`                                         |
| "Review / Close Hazard" actions     | `SAFETY_HAZARD_REVIEW`                                         |
| "Report Incident" button            | `SAFETY_INCIDENT_REPORT`                                       |
| "Report Near Miss" button           | `SAFETY_NEAR_MISS_REPORT` (or `SAFETY_INCIDENT_REPORT`)        |
| "Investigate Incident" button       | `SAFETY_INCIDENT_INVESTIGATE`                                  |
| "Review / Close Incident" buttons   | `SAFETY_INCIDENT_REVIEW` / `SAFETY_INCIDENT_CLOSE`             |
| "Create Inspection" button          | `SAFETY_INSPECTION_CREATE`                                     |
| "Conduct Inspection" checklist      | `SAFETY_INSPECTION_CONDUCT`                                    |
| "Submit Inspection" button          | `SAFETY_INSPECTION_SUBMIT`                                     |
| "Review / Close Inspection" buttons | `SAFETY_INSPECTION_REVIEW` / `SAFETY_INSPECTION_CLOSE`         |
| "Create CAPA" button                | `SAFETY_ACTION_CREATE`                                         |
| "Assign / Update / Escalate CAPA"   | `SAFETY_ACTION_ASSIGN` / `_UPDATE` / `_ESCALATE`               |
| "Verify / Close CAPA"               | `SAFETY_ACTION_VERIFY` / `_CLOSE`                              |

### 7.2 Photo / Evidence Attachment Flow

1. Upload photos/PDFs via the existing Document upload endpoint (`POST /api/v1/documents`) to receive `document.id` UUIDs.
2. Pass those UUIDs in `documentIds: [...]` (up to `20` items) when creating hazards, incidents, inspections, or updating CAPA progress.

### 7.3 Error Handling Checklist

- **`403 OPERATION_NOT_ASSIGNED`:** Refresh `/auth/me` and hide the action; notify user `"This safety operation is not enabled for your account."`
- **`403 ACCESS_DENIED`:** User selected a site outside their assigned project/site boundary.
- **`409 SAFETY_CONFLICT`:** Re-fetch the record (`GET /safety/.../:id`) to get the latest `version` and status before retrying.
- **`409 INVALID_SAFETY_TRANSITION`:** Disable action buttons that don't match the record's current `status` using the state-machine tables above.
