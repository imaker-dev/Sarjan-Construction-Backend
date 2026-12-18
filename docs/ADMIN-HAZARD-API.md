# Admin Panel (Web) — Safety Hazard Management API Guide

> **Scope:** Admin Panel roles (`COMPANY_OWNER`, `HO_ADMIN`, `PROJECT_DIRECTOR`, `PROJECT_INCHARGE`).  
> Field execution (`accept`, `progress`, `resolution`) happens on the **Mobile App** (`SAFETY`, `SITE_ENGINEER`); the Admin Panel monitors hazards, assigns responders, verifies/returns/reopens resolutions, and manages linked CAPA actions.  
> **Base URL:** `/api/v1`  
> **Required Headers (all endpoints):**
> - `Authorization: Bearer <accessToken>`
> - `x-company-id: <company-uuid>`

---

## 1. Admin Hazard Endpoints Overview

| # | Method & Path | Admin Purpose | Required Permission / Operation |
|---|---|---|---|
| 1 | `GET /safety/hazards` | List hazards across authorized sites/projects | `SAFETY_HAZARD_READ` |
| 2 | `GET /safety/hazards/:id` | View full hazard detail & resolution evidence | `SAFETY_HAZARD_READ` |
| 3 | `GET /safety/hazards/:id/events` | View immutable audit/event timeline | `SAFETY_HAZARD_READ` |
| 4 | `GET /safety/hazards/:id/documents/:documentId` | Fetch/preview hazard or resolution photo/doc | `SAFETY_HAZARD_READ` |
| 5 | `POST /safety/hazards/:id/assign` | Assign or reassign a site responder | `SAFETY_HAZARD_MANAGE` |
| 6 | `PATCH /safety/hazards/:id` | Edit metadata/audience while `OPEN` | `SAFETY_HAZARD_CREATE` |
| 7 | `POST /safety/hazards/:id/verify` | Approve & `CLOSE` or `RETURN` submitted resolution | `SAFETY_HAZARD_REVIEW` (+ `SAFETY_HAZARD_CLOSE` for `CLOSE`) |
| 8 | `POST /safety/hazards/:id/reopen` | Reopen a `CLOSED` hazard | `SAFETY_HAZARD_REVIEW` |
| 9 | `POST /safety/hazards/:id/review` | Legacy review (`UNDER_REVIEW` / `MITIGATED`) | `SAFETY_HAZARD_REVIEW` |
| 10 | `POST /safety/hazards/:id/close` | Legacy direct close | `SAFETY_HAZARD_CLOSE` |
| 11 | `POST /safety/actions` | Create a CAPA action linked to `hazardId` | `SAFETY_ACTION_CREATE` |
| 12 | `GET /safety/actions` | List CAPA actions (filter by `siteId`, `status`, `assignedToEmployeeId`) | `SAFETY_REPORT_VIEW` / `PROJECT_SAFETY_REPORT_VIEW` |
| 13 | `POST /safety/actions/:id/escalate` | Escalate an overdue/blocked CAPA | `SAFETY_ACTION_ESCALATE` |

*(Optional: Admin users with `SAFETY_HAZARD_CREATE` at a site can also create a hazard via `POST /api/v1/safety/hazards`.)*

---

## 2. Detailed Endpoints

### 1) List Hazards — `GET /api/v1/safety/hazards`
- **Query Params (all optional):**
  - `projectId` (UUID) — filter by project
  - `siteId` (UUID) — filter by site
  - `status`: `"OPEN" | "ACCEPTED" | "IN_PROGRESS" | "RESOLUTION_SUBMITTED" | "RETURNED" | "CLOSED" | "UNDER_REVIEW" | "MITIGATED"`
  - `severity`: `"LOW" | "MEDIUM" | "HIGH" | "CRITICAL"`
  - `assignedToEmployeeId` (UUID)
  - `cursor` (UUID), `limit` (`1..100`, default `50`)
- **Response (`200 OK`):**
  ```json
  {
    "items": [
      {
        "id": "77777777-7777-4777-8777-777777777777",
        "companyId": "07860b78-720e-4f4c-bc1b-ceeeb9d64844",
        "projectId": "4254e5d8-d0d2-420c-adc9-e8227d411deb",
        "siteId": "e9842d9f-54f4-4191-9bf2-6f3f8faa8c4e",
        "code": "HAZ-2026-00001",
        "title": "Uncovered excavation pit near Gate 2",
        "description": "Deep trench has no barricade or warning tape.",
        "location": "North Gate 2",
        "floor": "Ground",
        "zone": "Zone B",
        "category": "EXCAVATION",
        "severity": "HIGH",
        "status": "RESOLUTION_SUBMITTED",
        "audienceMode": "SITE",
        "audienceDepartmentId": null,
        "reportingDepartmentId": "66020ef8-1590-4fd1-92fe-9ac0740b5f7c",
        "assignedToEmployeeId": "5a5da03f-de48-41f5-99b8-5f4f73bda9ad",
        "documentIds": ["00000000-0000-4000-8000-0000000000a1"],
        "resolutionNotes": "Installed steel barricades.",
        "resolutionDocumentIds": ["00000000-0000-4000-8000-0000000000b2"],
        "returnCount": 0,
        "version": 3,
        "createdAt": "2026-12-14T07:35:00.000Z",
        "updatedAt": "2026-12-14T08:15:00.000Z"
      }
    ],
    "nextCursor": null
  }
  ```

---

### 2) Get Hazard Detail — `GET /api/v1/safety/hazards/:id`
- Returns the full hazard object (`200 OK`). Use `version` as `expectedVersion` for all mutation calls.

---

### 3) Hazard Timeline — `GET /api/v1/safety/hazards/:id/events`
- **Response (`200 OK`):** Array of immutable `SafetyHazardEvent` objects ordered chronologically (`REPORTED`, `UPDATED`, `ACCEPTED`, `ASSIGNED`, `IN_PROGRESS`, `RESOLUTION_SUBMITTED`, `VERIFIED_CLOSED`, `RETURNED`, `REOPENED`, `REVIEWED`, `CLOSED`), each with `type`, `actorPrincipalId`, `payload`, and `createdAt`.

---

### 4) Preview / Download Evidence Photo — `GET /api/v1/safety/hazards/:id/documents/:documentId`
- Streams the binary file with `Content-Type` and `Content-Disposition`.
- **Admin Web Tip:** Because this endpoint requires `Authorization: Bearer` + `x-company-id` headers, fetch it via `fetch()` / `axios` with `responseType: 'blob'` and render with `URL.createObjectURL(blob)` (do not put it directly in `<img src="...">`).
- Works for both initial `documentIds` and `resolutionDocumentIds`.
- *(If uploading new photos from Admin Web, use `POST /api/v1/media/upload` with `file` + optional `siteId` to get both a direct `url` for `<img src>` and `documentId`.)*

---

### 5) Assign Responder — `POST /api/v1/safety/hazards/:id/assign`
- Assigns (or reassigns) an active site-bound employee who holds `SAFETY_HAZARD_RESPOND` and is eligible for the hazard's audience (`SITE` / `DEPARTMENT` / `EMPLOYEES`).
- **Body:**
  ```json
  {
    "employeeId": "5a5da03f-de48-41f5-99b8-5f4f73bda9ad",
    "expectedVersion": 0
  }
  ```

---

### 6) Edit `OPEN` Hazard — `PATCH /api/v1/safety/hazards/:id`
- Allowed while `status === "OPEN"`.
- **Body:** Any editable fields (`title`, `description`, `severity`, `category`, `location`, `floor`, `zone`, `audience`, `documentIds`, etc.) + required `expectedVersion`.

---

### 7) Verify Resolution (`CLOSE` or `RETURN`) — `POST /api/v1/safety/hazards/:id/verify`
- Used when `status === "RESOLUTION_SUBMITTED"`.
- **Rule:** The user who submitted the resolution cannot verify their own submission.
- **Approve & Close (`decision: "CLOSE"`):**
  ```json
  {
    "decision": "CLOSE",
    "notes": "Verified barricading and signage.",
    "expectedVersion": 3
  }
  ```
- **Return for Rework (`decision: "RETURN"` — `reason` required):**
  ```json
  {
    "decision": "RETURN",
    "reason": "Missing warning light on east corner.",
    "expectedVersion": 3
  }
  ```

---

### 8) Reopen Closed Hazard — `POST /api/v1/safety/hazards/:id/reopen`
- Reopens a `CLOSED` hazard (`reason` required), clears `assignedToEmployeeId`, and records a `REOPENED` event.
- **Body:**
  ```json
  {
    "reason": "Barricade collapsed after heavy rain",
    "expectedVersion": 4
  }
  ```

---

### 9) Create Linked CAPA — `POST /api/v1/safety/actions`
- Admin/PI/PD can escalate a hazard into a tracked Corrective & Preventive Action:
  ```json
  {
    "siteId": "e9842d9f-54f4-4191-9bf2-6f3f8faa8c4e",
    "hazardId": "77777777-7777-4777-8777-777777777777",
    "title": "Install permanent guardrails around all Phase-2 pits",
    "description": "Prevent recurring excavation edge hazards.",
    "priority": "HIGH",
    "dueDate": "2026-12-20",
    "assignedToEmployeeId": "5a5da03f-de48-41f5-99b8-5f4f73bda9ad",
    "idempotencyKey": "capa-admin-uuid-001"
  }
  ```

---

## 3. Common Error Codes for Admin UI

| Status | `error.code` | Cause & UI Action |
|---|---|---|
| `403` | `ACCESS_DENIED` / `OPERATION_NOT_ASSIGNED` | Caller lacks `SAFETY_HAZARD_*` operation or site/project scope |
| `409` | `CONFLICT` | Stale `expectedVersion` (hazard updated concurrently) — refresh detail and retry |
| `422` | `VALIDATION_ERROR` / `INVALID_TRANSITION` | Invalid status transition or missing `reason` on `RETURN` / `reopen` |
