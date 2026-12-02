# Safety Field Work APIs (Direct Work Only)

> **Base URL:** `http://localhost:3000/api/v1`  
> **Source:** `src/modules/safety/routes.ts`, `src/modules/safety/service.ts`

---

## 1. Common Request & Response Rules

### Headers (Required on every request)
```http
Authorization: Bearer <accessToken>
x-company-id: <company-uuid>
Content-Type: application/json
```

### Key Rules
1. **Operation & Scope Check:** Every endpoint checks the required `operation` key from `GET /api/v1/auth/me` (`operations[]`) and verifies the `siteId` / record belongs to the user's active site/project boundary (`403 OPERATION_NOT_ASSIGNED` or `403 ACCESS_DENIED`).
2. **Idempotency (`POST` creates):** Every create endpoint requires `idempotencyKey` (`1..80` chars). Generate a UUID per submit attempt and reuse it on retry.
3. **Optimistic Concurrency (`expectedVersion`):** Every state transition / update requires `expectedVersion` (integer `>= 0` from the current record's `version`). Stale writes return `409 SAFETY_CONFLICT`.
4. **Invalid Transitions:** Calling an action in the wrong status returns `409 INVALID_SAFETY_TRANSITION`.
5. **Cursor Pagination (`GET` lists):**
   * Query params: `cursor` (last item's `id`), `limit` (`1..100`, default `50`), plus filters (`siteId`, `projectId`, `status`, `severity`).
   * Response: `{ "items": [...], "nextCursor": "<uuid | null>" }`.
6. **Evidence Attachments:** Upload files via `POST /api/v1/documents` first, then pass the returned UUIDs in `documentIds: [...]` (max `20`).

---

## 2. Hazards API

**Statuses:** `OPEN` → `UNDER_REVIEW` / `MITIGATED` → `CLOSED`  
**Severity:** `LOW | MEDIUM | HIGH | CRITICAL`

### 2.1 Report Hazard
`POST /api/v1/safety/hazards`  
**Operation:** `SAFETY_HAZARD_REPORT`

```json
{
  "siteId": "7c0e8400-e29b-41d4-a716-446655440101",
  "title": "Uncovered excavation pit",
  "description": "Missing safety barricade near Gate 2",
  "location": "Gate 2 East",
  "category": "EXCAVATION",
  "severity": "HIGH",
  "documentIds": [],
  "idempotencyKey": "haz-001"
}
```
* **Response:** `201 Created` (hazard object with `status: "OPEN"`, `version: 0`)

### 2.2 List Hazards
`GET /api/v1/safety/hazards?siteId=&projectId=&status=&severity=&cursor=&limit=50`  
**Operations (any):** `SAFETY_HAZARD_REPORT` | `SAFETY_HAZARD_REVIEW` | `SAFETY_REPORT_VIEW` | `PROJECT_SAFETY_REPORT_VIEW`

### 2.3 Get Hazard Detail
`GET /api/v1/safety/hazards/:id`  
**Operations (any):** Same as list

### 2.4 Review / Mitigate Hazard
`POST /api/v1/safety/hazards/:id/review`  
**Operation:** `SAFETY_HAZARD_REVIEW`

```json
{
  "status": "MITIGATED",
  "notes": "Barricade and warning tape installed",
  "expectedVersion": 0
}
```
* `status`: `"UNDER_REVIEW" | "MITIGATED"`

### 2.5 Close Hazard
`POST /api/v1/safety/hazards/:id/close`  
**Operation:** `SAFETY_HAZARD_REVIEW`

```json
{
  "closureNotes": "Verified safe on site",
  "expectedVersion": 1
}
```

---

## 3. Incidents & Near-Miss API

**Types:** `INCIDENT | NEAR_MISS`  
**Statuses:** `REPORTED` → `INVESTIGATING` → `UNDER_REVIEW` → `CLOSED`

### 3.1 Report Incident / Near-Miss
`POST /api/v1/safety/incidents`  
**Operation:** `SAFETY_INCIDENT_REPORT` (or `SAFETY_NEAR_MISS_REPORT` when `type: "NEAR_MISS"`)

```json
{
  "siteId": "7c0e8400-e29b-41d4-a716-446655440101",
  "type": "INCIDENT",
  "title": "Scaffold plank slip",
  "description": "Worker slipped on wet scaffold plank on Level 3",
  "location": "Tower B - Level 3",
  "occurredAt": "2026-12-02T08:30:00.000Z",
  "severity": "HIGH",
  "injuredCount": 1,
  "immediateAction": "First aid provided; area cordoned off",
  "documentIds": [],
  "idempotencyKey": "inc-001"
}
```
* **Response:** `201 Created` (`status: "REPORTED"`, `version: 0`)

### 3.2 List Incidents
`GET /api/v1/safety/incidents?siteId=&projectId=&type=&status=&severity=&cursor=&limit=50`  
**Operations (any):** `SAFETY_INCIDENT_REPORT` | `SAFETY_NEAR_MISS_REPORT` | `SAFETY_INCIDENT_INVESTIGATE` | `SAFETY_INCIDENT_REVIEW` | `SAFETY_INCIDENT_CLOSE` | `SAFETY_REPORT_VIEW` | `PROJECT_SAFETY_REPORT_VIEW`

### 3.3 Get Incident Detail
`GET /api/v1/safety/incidents/:id`  
**Operations (any):** Same as list

### 3.4 Investigate Incident
`POST /api/v1/safety/incidents/:id/investigate`  
**Operation:** `SAFETY_INCIDENT_INVESTIGATE`  
**Allowed from:** `REPORTED`, `INVESTIGATING`

```json
{
  "rootCause": "Unsecured plank and missing anti-slip mat",
  "immediateAction": "Replaced plank and inspected full level",
  "expectedVersion": 0
}
```

### 3.5 Review Incident
`POST /api/v1/safety/incidents/:id/review`  
**Operation:** `SAFETY_INCIDENT_REVIEW`  
**Allowed from:** `REPORTED`, `INVESTIGATING`

```json
{
  "reviewNotes": "Root cause verified; CAPA raised",
  "expectedVersion": 1
}
```

### 3.6 Close Incident
`POST /api/v1/safety/incidents/:id/close`  
**Operation:** `SAFETY_INCIDENT_CLOSE`  
**Allowed from:** `UNDER_REVIEW`

```json
{
  "closureNotes": "All corrective actions completed",
  "expectedVersion": 2
}
```

---

## 4. Safety Inspections API

**Statuses:** `DRAFT` → `IN_PROGRESS` → `SUBMITTED` → `REVIEWED` → `CLOSED`  
**Item Results:** `PASS | FAIL | NA`

### 4.1 Create Inspection Checklist
`POST /api/v1/safety/inspections`  
**Operation:** `SAFETY_INSPECTION_CREATE`

```json
{
  "siteId": "7c0e8400-e29b-41d4-a716-446655440101",
  "title": "Daily PPE & Height Check",
  "inspectionType": "DAILY_PPE",
  "scheduledDate": "2026-12-02",
  "items": [
    { "title": "All workers wearing safety helmets", "category": "PPE" },
    { "title": "Full-body harnesses clipped at height", "category": "HEIGHT" }
  ],
  "documentIds": [],
  "idempotencyKey": "insp-001"
}
```
* **Response:** `201 Created` (`status: "DRAFT"`, `items` numbered `lineNo: 1..N`)

### 4.2 List Inspections
`GET /api/v1/safety/inspections?siteId=&projectId=&status=&cursor=&limit=50`  
**Operations (any):** `SAFETY_INSPECTION_VIEW` | `CREATE` | `CONDUCT` | `SUBMIT` | `REVIEW` | `CLOSE` | `SAFETY_REPORT_VIEW` | `PROJECT_SAFETY_REPORT_VIEW`

### 4.3 Get Inspection Detail (with Checklist Items)
`GET /api/v1/safety/inspections/:id`  
**Operations (any):** Same as list

### 4.4 Conduct Inspection (Score Checklist Items)
`PATCH /api/v1/safety/inspections/:id/conduct`  
**Operation:** `SAFETY_INSPECTION_CONDUCT`  
**Allowed from:** `DRAFT`, `IN_PROGRESS`

```json
{
  "items": [
    { "lineNo": 1, "result": "PASS", "remarks": null, "documentId": null },
    { "lineNo": 2, "result": "FAIL", "remarks": "2 workers without lanyard", "documentId": null }
  ],
  "summary": "2 height violations found at Tower A",
  "expectedVersion": 0
}
```
* Auto-calculates `overallScore` (`0–100`) from `PASS / (PASS + FAIL) * 100` (excluding `NA`).

### 4.5 Submit Inspection
`POST /api/v1/safety/inspections/:id/submit`  
**Operation:** `SAFETY_INSPECTION_SUBMIT`  
**Allowed from:** `DRAFT`, `IN_PROGRESS`

```json
{
  "summary": "Inspection completed for morning shift",
  "expectedVersion": 1
}
```

### 4.6 Review Inspection
`POST /api/v1/safety/inspections/:id/review`  
**Operation:** `SAFETY_INSPECTION_REVIEW`  
**Allowed from:** `SUBMITTED`

```json
{
  "reviewNotes": "Reviewed; follow up on Tower A harnesses",
  "expectedVersion": 2
}
```

### 4.7 Close Inspection
`POST /api/v1/safety/inspections/:id/close`  
**Operation:** `SAFETY_INSPECTION_CLOSE`  
**Allowed from:** `REVIEWED`

```json
{
  "expectedVersion": 3
}
```

---

## 5. Corrective & Preventive Actions (CAPA) API

**Statuses:** `OPEN` | `ASSIGNED` | `IN_PROGRESS` | `PENDING_VERIFICATION` | `VERIFIED` | `CLOSED` | `ESCALATED`

### 5.1 Create CAPA
`POST /api/v1/safety/actions`  
**Operation:** `SAFETY_CORRECTIVE_ACTION_CREATE`

```json
{
  "siteId": "7c0e8400-e29b-41d4-a716-446655440101",
  "hazardId": "optional-hazard-uuid",
  "incidentId": "optional-incident-uuid",
  "inspectionId": "optional-inspection-uuid",
  "title": "Install rigid guardrail at Tower A",
  "description": "Install double-rail steel guardrail along Level 3 edge",
  "priority": "HIGH",
  "dueDate": "2026-12-05",
  "assignedToEmployeeId": "optional-employee-uuid",
  "documentIds": [],
  "idempotencyKey": "capa-001"
}
```

### 5.2 List CAPAs
`GET /api/v1/safety/actions?siteId=&projectId=&status=&severity=&assignedToEmployeeId=&cursor=&limit=50`  
**Operations (any):** Any `SAFETY_CORRECTIVE_ACTION_*` | `SAFETY_REPORT_VIEW` | `PROJECT_SAFETY_REPORT_VIEW`

### 5.3 Assign CAPA
`POST /api/v1/safety/actions/:id/assign`  
**Operation:** `SAFETY_CORRECTIVE_ACTION_ASSIGN`  
**Allowed from:** Any status except `VERIFIED`, `CLOSED`

```json
{
  "assignedToEmployeeId": "emp-uuid",
  "dueDate": "2026-12-05",
  "expectedVersion": 0
}
```

### 5.4 Update CAPA Progress
`PATCH /api/v1/safety/actions/:id`  
**Operation:** `SAFETY_CORRECTIVE_ACTION_UPDATE`  
**Allowed from:** Any status except `VERIFIED`, `CLOSED`

```json
{
  "status": "PENDING_VERIFICATION",
  "actionTaken": "Guardrail fabricated and bolted along entire Level 3 perimeter",
  "documentIds": ["photo-doc-uuid"],
  "expectedVersion": 1
}
```
* `status`: `"IN_PROGRESS" | "PENDING_VERIFICATION"`

### 5.5 Verify CAPA
`POST /api/v1/safety/actions/:id/verify`  
**Operation:** `SAFETY_CORRECTIVE_ACTION_VERIFY`  
**Allowed from:** `PENDING_VERIFICATION`

```json
{
  "verificationNotes": "Inspected bolts and height — compliant",
  "expectedVersion": 2
}
```

### 5.6 Close CAPA
`POST /api/v1/safety/actions/:id/close`  
**Operation:** `SAFETY_CORRECTIVE_ACTION_CLOSE`  
**Allowed from:** `VERIFIED`

```json
{
  "expectedVersion": 3
}
```

### 5.7 Escalate CAPA
`POST /api/v1/safety/actions/:id/escalate`  
**Operation:** `SAFETY_CORRECTIVE_ACTION_ESCALATE`  
**Allowed from:** Any status except `VERIFIED`, `CLOSED`

```json
{
  "reason": "Material delayed; requires urgent procurement intervention",
  "expectedVersion": 1
}
```
