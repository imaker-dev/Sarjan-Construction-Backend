# Mobile App (Flutter) — Auto-Generated Codes & Sequence Guide

> **Scope:** For `SAFETY`, `SITE_ENGINEER`, and field roles using the Flutter Mobile App.  
> Sequence configuration (`/api/v1/sequences`) is **Admin Panel only** (`COMPANY_OWNER` / `HO_ADMIN`) and must **not** be called from the Mobile App.

---

## 1. Summary for Mobile Developers

When creating records from the Mobile App, the backend **Sequence Manager** automatically generates formatted, collision-free codes using the company's configured pattern (e.g. `CON-0001`, `LAB-00001`, `HAZ-2026-00001`, `INC-2026-00001`).

| Mobile Feature | Endpoint | Send `code` in Request? | Generated Field in Response |
|---|---|---|---|
| **Create Contractor / Subcontractor** | `POST /api/v1/labour-contractors` | **Optional** — omit `code` to auto-generate | `code` (e.g. `CON-0001`, `SUB-0001`) |
| **Register Labour & Issue Card** | `POST /api/v1/labours` | **No** (always server-generated) | `employee.employeeCode` & `card.cardSerialNo` (e.g. `LAB-00001`) |
| **Report Safety Hazard** | `POST /api/v1/safety/hazards` | **No** (always server-generated) | `code` (e.g. `HAZ-2026-00001`) |
| **Report Incident / Near-Miss** | `POST /api/v1/safety/incidents` | **No** (always server-generated) | `code` (e.g. `INC-2026-00001`) |
| **Onboard Scoped Member** *(if delegated)* | `POST /api/v1/departments/:id/onboard` | **Optional** — omit `employeeCode` to auto-generate | `employee.employeeCode` (e.g. `EMP-0001`) |

---

## 2. Mobile Form & Payload Behaviour

### A. Contractor Creation (`POST /api/v1/labour-contractors`)
- **UI Recommendation:** Make the **Contractor Code** field optional (or omit it completely with helper text *"Auto-generated if left blank"*).
- **Auto-generated request (omit `code`):**
  ```json
  {
    "name": "Apex Civil Works",
    "type": "CONTRACTOR",
    "contactPhone": "9876543210"
  }
  ```
- **Response (`201 Created`):**
  ```json
  {
    "id": "55257f19-bf6f-426d-9360-72402d75d743",
    "code": "CON-0001",
    "name": "Apex Civil Works",
    "type": "CONTRACTOR"
  }
  ```
- **Note:** If the user enters a manual `code` when the Admin has set `allowManualOverride = false` for `CONTRACTOR` or `SUBCONTRACTOR`, the backend returns **`422`** (`MANUAL_CODE_DISABLED`).

---

### B. Labour Registration (`POST /api/v1/labours`)
- Always auto-generated from the company's `LABOUR` sequence (default `LAB-00001`).
- No `code` field in request body; display `employee.employeeCode` and `card.cardSerialNo` from the `201` response.

---

### C. Safety Hazard & Incident Reporting
- **`POST /api/v1/safety/hazards`** -> response now includes `"code": "HAZ-2026-00001"` (or `null` only on legacy rows created before the migration).
- **`POST /api/v1/safety/incidents`** -> response now includes `"code": "INC-2026-00001"`.
- **UI Recommendation:** Display `hazard.code` / `incident.code` as a badge/header on list cards and detail screens when non-null.

---

## 3. Error Handling

| HTTP Status | `error.code` | Meaning | Mobile Action |
|---|---|---|---|
| `422` | `MANUAL_CODE_DISABLED` | Admin disabled manual code entry for this entity | Prompt user to leave code blank / retry without `code` |
| `409` | `DUPLICATE_CODE` | Manual code already exists in the company | Ask user to change code or leave blank for auto-generation |
