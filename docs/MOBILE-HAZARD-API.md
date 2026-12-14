# Mobile App (Flutter) — Safety Hazard API Guide

> **Scope:** Field & Safety roles (`SAFETY`, `SITE_ENGINEER`, and site employees).  
> **Base URL:** `/api/v1`  
> **Required Headers (all endpoints):**
> - `Authorization: Bearer <accessToken>`
> - `x-company-id: <company-uuid>`

---

## 1. Hazard Lifecycle & Status Flow

```text
OPEN ──(accept / assign)──► ACCEPTED ──(progress)──► IN_PROGRESS ──(resolution)──► RESOLUTION_SUBMITTED
  │                                                      ▲                                  │
  │                                                      └────(verify: decision=RETURN)─────┤
  │                                                                                         ▼
  └──(legacy: review / close)───────────────────────────────────────────────────────────► CLOSED
                                                                                            │
                                                                          (reopen) ─────────┘
```

- **Optimistic Concurrency:** All state transitions and `PATCH` calls require `expectedVersion` (integer matching the hazard's current `version`). Stale versions return `409`.
- **Auto-Generated Code:** `POST /api/v1/safety/hazards` automatically assigns `code` (e.g. `HAZ-2026-00001`) via the company's Sequence Manager.

---

## 2. Endpoint Summary (14 Hazard Endpoints)

| # | Method & Path | Purpose | Required Permission / Operation |
|---|---|---|---|
| 1 | `POST /safety/hazards` | Report a new hazard | `SAFETY_HAZARD_CREATE` (at `siteId`) |
| 2 | `GET /safety/hazards` | List hazards (cursor-paginated, audience-filtered) | `SAFETY_HAZARD_READ` |
| 3 | `GET /safety/hazards/:id` | Get hazard details | `SAFETY_HAZARD_READ` |
| 4 | `PATCH /safety/hazards/:id` | Edit an `OPEN` hazard (reporter or reviewer) | `SAFETY_HAZARD_CREATE` |
| 5 | `GET /safety/hazards/:id/events` | Get immutable event timeline | `SAFETY_HAZARD_READ` |
| 6 | `GET /safety/hazards/:id/documents/:documentId` | Stream/download a hazard evidence photo/doc | `SAFETY_HAZARD_READ` |
| 7 | `POST /safety/hazards/:id/accept` | Claim an `OPEN` hazard (first responder wins) | `SAFETY_HAZARD_RESPOND` |
| 8 | `POST /safety/hazards/:id/assign` | Assign responder *(Safety reviewer / PI / PD)* | `SAFETY_HAZARD_MANAGE` |
| 9 | `POST /safety/hazards/:id/progress` | Move `ACCEPTED` / `RETURNED` -> `IN_PROGRESS` (assignee) | `SAFETY_HAZARD_RESPOND` |
| 10 | `POST /safety/hazards/:id/resolution` | Submit resolution notes + photos (assignee) | `SAFETY_HAZARD_RESPOND` |
| 11 | `POST /safety/hazards/:id/verify` | Verify resolution (`CLOSE` or `RETURN`) *(Reviewer)* | `SAFETY_HAZARD_REVIEW` (+ `SAFETY_HAZARD_CLOSE` for `CLOSE`) |
| 12 | `POST /safety/hazards/:id/reopen` | Reopen a `CLOSED` hazard *(Reviewer)* | `SAFETY_HAZARD_REVIEW` |
| 13 | `POST /safety/hazards/:id/review` | Legacy review (`UNDER_REVIEW` / `MITIGATED`) | `SAFETY_HAZARD_REVIEW` |
| 14 | `POST /safety/hazards/:id/close` | Legacy direct close | `SAFETY_HAZARD_CLOSE` |

---

## 3. Attaching Photos / Evidence (`documentIds`)
1. Upload each photo first via the common image upload endpoint:
   - **`POST /api/v1/media/upload`** (`multipart/form-data` with `file` and optional `siteId` field/query param)
   - Returns `{ "documentId": "<uuid>", "url": "https://.../api/v1/media/<uuid>?...", "status": "AVAILABLE" }`.
   - You can use `url` directly in Flutter `Image.network(url)` **and** pass `documentId` in `documentIds` (max 20) when calling `POST /safety/hazards`, `PATCH /safety/hazards/:id`, or `POST /safety/hazards/:id/resolution`.
2. To download/stream an evidence file via the hazard endpoint (without using the signed `url`), call `GET /api/v1/safety/hazards/:id/documents/:documentId` with the Bearer token & `x-company-id` header.

---

## 4. Detailed Endpoints

### 1) Report Hazard — `POST /api/v1/safety/hazards`
- **Response:** `201 Created` (idempotent on `(companyId, reportedByPrincipalId, idempotencyKey)`).
- **Body:**
  ```json
  {
    "siteId": "e9842d9f-54f4-4191-9bf2-6f3f8faa8c4e",
    "title": "Uncovered excavation pit near Gate 2",
    "description": "Deep trench has no barricade or warning tape.",
    "severity": "HIGH",
    "category": "EXCAVATION",
    "location": "North Gate 2",
    "floor": "Ground",
    "zone": "Zone B",
    "gpsLat": 23.022505,
    "gpsLng": 72.571362,
    "observedAt": "2026-12-14T07:30:00.000Z",
    "observedTimezone": "Asia/Kolkata",
    "immediateAction": "Placed temporary cones",
    "reportingDepartmentId": "66020ef8-1590-4fd1-92fe-9ac0740b5f7c",
    "audience": {
      "mode": "SITE"
    },
    "linkedEmployeeId": null,
    "linkedLabourId": null,
    "linkedContractorId": null,
    "linkedEquipment": "Excavator #3",
    "workActivity": "Foundation Trenching",
    "incidentId": null,
    "documentIds": ["00000000-0000-4000-8000-0000000000a1"],
    "idempotencyKey": "haz-mobile-uuid-123"
  }
  ```
- **Notes:**
  - `severity`: `"LOW" | "MEDIUM" | "HIGH" | "CRITICAL"` (default `"MEDIUM"`).
  - `audience.mode`:
    - `"SITE"` *(default)* — visible to all authorized users at the site.
    - `"DEPARTMENT"` — requires `audience.departmentId` (the target department).
    - `"EMPLOYEES"` — requires `audience.employeeIds` (1–50 UUIDs).
  - `gpsLat` and `gpsLng` must be provided **together** (or both omitted).
  - Omit `null` optional fields (schema uses `additionalProperties: false` and `Type.Optional`, not `null`).

---

### 2) List Hazards — `GET /api/v1/safety/hazards`
- **Query Params (all optional):**
  - `siteId` (UUID), `projectId` (UUID)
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
        "code": "HAZ-2026-00001",
        "siteId": "e9842d9f-54f4-4191-9bf2-6f3f8faa8c4e",
        "projectId": "4254e5d8-d0d2-420c-adc9-e8227d411deb",
        "title": "Uncovered excavation pit near Gate 2",
        "severity": "HIGH",
        "status": "OPEN",
        "audienceMode": "SITE",
        "assignedToEmployeeId": null,
        "documentIds": ["00000000-0000-4000-8000-0000000000a1"],
        "version": 0,
        "createdAt": "2026-12-14T07:35:00.000Z"
      }
    ],
    "nextCursor": null
  }
  ```

---

### 3) Get Hazard Detail — `GET /api/v1/safety/hazards/:id`
- Returns the full hazard object (`200 OK`), gated by site scope and `audienceMode`.

---

### 4) Edit `OPEN` Hazard — `PATCH /api/v1/safety/hazards/:id`
- Allowed while status is `OPEN` (by the reporter or a Safety reviewer).
- **Body:** Any editable fields from `POST /safety/hazards` + required `expectedVersion`.

---

### 5) Hazard Event Timeline — `GET /api/v1/safety/hazards/:id/events`
- Returns ordered immutable timeline events (`REPORTED`, `UPDATED`, `ACCEPTED`, `ASSIGNED`, `IN_PROGRESS`, `RESOLUTION_SUBMITTED`, `VERIFIED_CLOSED`, `RETURNED`, `REOPENED`, `REVIEWED`, `CLOSED`).

---

### 6) Claim Hazard — `POST /api/v1/safety/hazards/:id/accept`
- Claims an `OPEN` hazard for the caller (must hold `SAFETY_HAZARD_RESPOND`, be bound to the site, and be audience-eligible).
- **Body:** `{ "expectedVersion": 0 }`
- **Conflict:** Returns `409` if another responder already claimed it.

---

### 7) Assign Responder — `POST /api/v1/safety/hazards/:id/assign`
- Requires `SAFETY_HAZARD_MANAGE` (Safety reviewer / PI / PD). Assignee must be active at the site, hold `SAFETY_HAZARD_RESPOND`, and be audience-eligible.
- **Body:** `{ "employeeId": "<uuid>", "expectedVersion": 0 }`

---

### 8) Start / Record Progress — `POST /api/v1/safety/hazards/:id/progress`
- **Active assignee only.** Transitions `ACCEPTED` or `RETURNED` -> `IN_PROGRESS`.
- **Body:** `{ "note": "Barricade material delivered", "expectedVersion": 1 }` (`note` optional).

---

### 9) Submit Resolution — `POST /api/v1/safety/hazards/:id/resolution`
- **Active assignee only** (from `IN_PROGRESS`). Moves hazard to `RESOLUTION_SUBMITTED`.
- **Body:**
  ```json
  {
    "notes": "Installed rigid steel barricades and caution tape around entire pit.",
    "documentIds": ["00000000-0000-4000-8000-0000000000b2"],
    "expectedVersion": 2
  }
  ```

---

### 10) Verify Resolution — `POST /api/v1/safety/hazards/:id/verify`
- Requires `SAFETY_HAZARD_REVIEW` (and `SAFETY_HAZARD_CLOSE` when `decision = "CLOSE"`). **The resolution submitter cannot verify their own submission.**
- **Body (`CLOSE`):**
  ```json
  {
    "decision": "CLOSE",
    "notes": "Verified on site inspection.",
    "expectedVersion": 3
  }
  ```
- **Body (`RETURN`):**
  ```json
  {
    "decision": "RETURN",
    "reason": "Night warning light is missing on east corner.",
    "expectedVersion": 3
  }
  ```

---

### 11) Reopen Closed Hazard — `POST /api/v1/safety/hazards/:id/reopen`
- Requires `SAFETY_HAZARD_REVIEW`. Reopens a `CLOSED` hazard, clears the active assignee, and keeps full history.
- **Body:** `{ "reason": "Barricade damaged again after rain", "expectedVersion": 4 }`

---

### 12) Legacy Review & Close *(Prefer `verify` above for new flows)*
- `POST /api/v1/safety/hazards/:id/review`: `{ "status": "UNDER_REVIEW" | "MITIGATED", "notes": "...", "expectedVersion": 0 }`
- `POST /api/v1/safety/hazards/:id/close`: `{ "closureNotes": "...", "expectedVersion": 1 }`
