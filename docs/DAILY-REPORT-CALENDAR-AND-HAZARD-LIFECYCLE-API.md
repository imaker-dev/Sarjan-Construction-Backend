# Daily Report Calendar & Hazard Lifecycle — API Integration Guide

This document covers the newly added APIs for **Mobile App (Flutter)** and **Admin Panel (Web)**.

> **Required Headers on All Requests:**  
> `Authorization: Bearer <accessToken>`  
> `x-company-id: <companyUuid>`

---

## 1. Daily Report Upload Calendar

**Endpoint:** `GET /api/v1/safety/records/calendar`  
**Permission:** `SAFETY_RECORD_READ` evaluated at `siteId`

### Who Uses This
- **Admin Panel (Web):** Shows a monthly matrix of **all active site employees** (`COMPANY_OWNER`, `HO_ADMIN`, `FINANCE_MANAGER`, `PROJECT_INCHARGE`, `PROJECT_DIRECTOR`).
- **Mobile App (Flutter):** Shows the **site safety/engineering team** or a **single user's own calendar** by passing `employeeId=<myEmployeeId>` (`SITE_ENGINEER`, `SAFETY_REVIEWER`).

### Query Parameters
| Param | Required | Type | Description |
| :--- | :---: | :--- | :--- |
| `siteId` | **Yes** | UUID | Target site ID |
| `month` | **Yes** | `YYYY-MM` | Calendar month (e.g. `2026-12`) |
| `recordTypeId` | No | UUID | Filter by a specific daily record type |
| `employeeId` | No | UUID | Filter to a single employee (recommended for mobile self-calendar) |
| `search` | No | string | Search by employee name or `employeeCode` |
| `cursor` | No | UUID | Pagination cursor (`nextCursor` from previous page) |
| `limit` | No | integer | `1..100` (default `50`) |

### Example Request
```http
GET /api/v1/safety/records/calendar?siteId=e9842d9f-54f4-4191-9bf2-6f3f8faa8c4e&month=2026-12&limit=50
```

### Response (`200 OK`)
```json
{
  "siteId": "e9842d9f-54f4-4191-9bf2-6f3f8faa8c4e",
  "month": "2026-12",
  "daysInMonth": 31,
  "timezone": "Asia/Kolkata",
  "items": [
    {
      "employeeId": "b8dcd1a7-844b-40ab-848b-e12205533663",
      "employeeCode": "EMP-0002",
      "displayName": "Ajay Sharma",
      "designation": "Sr. Site Engineer",
      "days": {
        "01": {
          "status": "ACCEPTED",
          "recordCount": 1,
          "documentCount": 3,
          "siteDocumentCount": 0,
          "latestRecordId": "15151515-1515-4515-8515-000000000001",
          "latestSiteDocumentLinkId": null
        },
        "02": {
          "status": "SUBMITTED",
          "recordCount": 0,
          "documentCount": 2,
          "siteDocumentCount": 2,
          "latestRecordId": null,
          "latestSiteDocumentLinkId": "dc73d833-0e63-4646-aa71-62dafe674781"
        },
        "03": {
          "status": "MISSING",
          "recordCount": 0,
          "documentCount": 0,
          "siteDocumentCount": 0,
          "latestRecordId": null,
          "latestSiteDocumentLinkId": null
        },
        "25": null
      },
      "totals": {
        "submitted": 1,
        "accepted": 1,
        "underReview": 0,
        "returned": 0,
        "draft": 0,
        "missing": 1,
        "documents": 5
      }
    }
  ],
  "nextCursor": null
}
```

### Day Cell Status Rules
- `null`: Future date (`> today` in site `timezone`) or before the employee's `joiningDate` (display as `—`).
- `ACCEPTED`: At least one record on that date was accepted.
- `UNDER_REVIEW`: Acknowledged/under review by PI/PD/Safety Reviewer.
- `SUBMITTED`: Submitted and awaiting review.
- `RETURNED`: Returned by reviewer for correction.
- `DRAFT`: Saved as draft, not yet submitted.
- `MISSING`: Past working day with no `SafetyRecord` created by that employee.
- When multiple records exist on the same day, the highest-priority status is shown (`ACCEPTED > UNDER_REVIEW > SUBMITTED > RETURNED > DRAFT`), and `recordCount` / `documentCount` sum across all records for that day.

### Error Responses
- `400 VALIDATION_ERROR`: Invalid `month` (must be `YYYY-MM`) or invalid UUID.
- `403 ACCESS_DENIED`: Missing `SAFETY_RECORD_READ` or `siteId` outside caller's scope.
- `404`: Site not found in company.

---

## 2. Hazard Lifecycle APIs

### 2.1 Fetch All Hazard Lifecycle Events (Feed)
**Endpoint:** `GET /api/v1/safety/hazards/lifecycle`  
**Permission:** `SAFETY_HAZARD_READ` (automatically scoped to the caller's sites/projects and hazard audience)

- **Admin Panel:** Shows company-wide or site/project-filtered hazard activity timeline across all hazards.
- **Mobile App:** Shows lifecycle activity only for hazards visible to the logged-in user.

#### Query Parameters
| Param | Required | Type | Description |
| :--- | :---: | :--- | :--- |
| `siteId` | No | UUID | Filter by site |
| `projectId` | No | UUID | Filter by project |
| `hazardId` | No | UUID | Filter to one hazard |
| `eventType` | No | enum | `REPORTED` \| `UPDATED` \| `ACCEPTED` \| `ASSIGNED` \| `PROGRESS` \| `RESOLUTION_SUBMITTED` \| `RETURNED` \| `CLOSED` \| `REOPENED` \| `REVIEWED` |
| `from` | No | ISO `date-time` | Start timestamp filter |
| `to` | No | ISO `date-time` | End timestamp filter |
| `cursor` | No | UUID | Pagination cursor |
| `limit` | No | integer | `1..100` (default `50`) |

#### Response (`200 OK`)
```json
{
  "items": [
    {
      "id": "evt-uuid",
      "companyId": "ba942d7c-3ab6-4e6e-afd5-8f63a825466b",
      "hazardId": "ae2468ec-a638-43fb-a3bf-989fdd182719",
      "type": "ASSIGNED",
      "actorPrincipalId": "c41548a3-ceb9-4700-b261-9caefe68205b",
      "actor": {
        "principalId": "c41548a3-ceb9-4700-b261-9caefe68205b",
        "employeeId": "ce2aa781-e1b0-4cfa-8327-42b3b3434e40",
        "employeeCode": "EMP-003",
        "displayName": "Ajay Vaghela"
      },
      "assignee": {
        "employeeId": "b8dcd1a7-844b-40ab-848b-e12205533663",
        "employeeCode": "EMP-0002",
        "displayName": "Ajay Sharma"
      },
      "hazard": {
        "id": "ae2468ec-a638-43fb-a3bf-989fdd182719",
        "code": "HAZ-2026-00002",
        "title": "Loose scaffolding guardrail",
        "status": "ACCEPTED",
        "severity": "HIGH",
        "siteId": "e9842d9f-54f4-4191-9bf2-6f3f8faa8c4e",
        "projectId": "4254e5d8-d0d2-420c-adc9-e8227d411deb"
      },
      "payload": {
        "assigneeEmployeeId": "b8dcd1a7-844b-40ab-848b-e12205533663"
      },
      "createdAt": "2026-12-21T10:15:00.000Z"
    }
  ],
  "nextCursor": null
}
```

---

### 2.2 Fetch Single Hazard Full Lifecycle + Allowed Actions
**Endpoint:** `GET /api/v1/safety/hazards/:id/lifecycle`  
**Permission:** `SAFETY_HAZARD_READ` at hazard's `SITE` scope

Use this on the **Hazard Detail** screen in both **Mobile** and **Admin** to get:
1. Full enriched `hazard` (including `documentUrls`, `resolutionDocumentUrls`, `audienceEmployeeIds`, `site`, `project`, `reportedByEmployee`, `assignedToEmployee`, `reportingDepartment`, `audienceDepartment`)
2. `allowedActions`: exact buttons/actions the current logged-in user is permitted to perform right now
3. `events`: chronological lifecycle timeline with `actor` and `assignee` names

#### Response (`200 OK`)
```json
{
  "hazard": {
    "id": "ae2468ec-a638-43fb-a3bf-989fdd182719",
    "code": "HAZ-2026-00002",
    "status": "IN_PROGRESS",
    "version": 3,
    "documentUrls": ["https://.../api/v1/media/..."],
    "resolutionDocumentUrls": []
  },
  "allowedActions": ["ASSIGN", "PROGRESS", "SUBMIT_RESOLUTION"],
  "events": [
    {
      "id": "evt-1",
      "type": "REPORTED",
      "actor": {
        "principalId": "...",
        "employeeId": "...",
        "employeeCode": "EMP-004",
        "displayName": "Sara Ali Khan"
      },
      "assignee": null,
      "payload": { "audienceMode": "SITE", "severity": "HIGH" },
      "createdAt": "2026-12-14T12:28:23.672Z"
    }
  ]
}
```

#### Possible Values in `allowedActions`
| Action | Endpoint to Call |
| :--- | :--- |
| `EDIT` | `PATCH /api/v1/safety/hazards/:id` |
| `ACCEPT` | `POST /api/v1/safety/hazards/:id/accept` |
| `ASSIGN` | `POST /api/v1/safety/hazards/:id/assign` |
| `PROGRESS` | `POST /api/v1/safety/hazards/:id/progress` |
| `SUBMIT_RESOLUTION` | `POST /api/v1/safety/hazards/:id/resolution` |
| `VERIFY_RETURN` | `POST /api/v1/safety/hazards/:id/verify` (`decision: "RETURN"`) |
| `VERIFY_CLOSE` | `POST /api/v1/safety/hazards/:id/verify` (`decision: "CLOSE"`) |
| `REOPEN` | `POST /api/v1/safety/hazards/:id/reopen` |
