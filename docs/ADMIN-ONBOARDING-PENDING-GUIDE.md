# Admin Panel Guide: Pending Onboarding Tracking & Site Engineer Reminders

> **Base URL:** `http://localhost:3000/api/v1` (or your staging/production URL)  
> **Target Roles:** `COMPANY_OWNER`, `HO_ADMIN`, `FINANCE_MANAGER`, `PROJECT_DIRECTOR`, `PROJECT_INCHARGE`  
> **Source:** `src/modules/labour/routes.ts`, `src/modules/labour/service.ts`, `src/modules/labour/onboarding-checklist.ts`

---

## Common Headers
```http
Authorization: Bearer <accessToken>
x-company-id: <company-uuid>
Content-Type: application/json
```

---

## 1. List Screens (Count Badge + Filter)

Both list endpoints already return **`onboardingPendingCount`** on every row and accept **`?onlyIncomplete=true`**:

| Screen | Endpoint | Extra Filter | Field on Each Item |
| :--- | :--- | :--- | :--- |
| **Labour List** | `GET /api/v1/labours?onlyIncomplete=true&limit=20` | `onlyIncomplete=true` | `item.onboardingPendingCount` (`0..5`) |
| **Contractor List** | `GET /api/v1/labour-contractors?onlyIncomplete=true&limit=20` | `onlyIncomplete=true` | `item.onboardingPendingCount` (`0..9`) |

### UI Recommendation
* Add a **"Pending Only"** toggle switch that passes `onlyIncomplete=true`.
* Add a **"Pending"** column:
  * If `onboardingPendingCount === 0` -> green badge: `"Complete"`
  * If `onboardingPendingCount > 0` -> amber/red badge: `"${onboardingPendingCount} pending"`

---

## 2. Detail Screens (Exact Missing Items)

Both detail endpoints return **`onboardingPendingCount`** and **`onboardingMissing[]`**:

* **Labour Detail:** `GET /api/v1/labours/:id`
* **Contractor Detail:** `GET /api/v1/labour-contractors/:id`

### Example `onboardingMissing` Payload
```json
{
  "onboardingPendingCount": 3,
  "onboardingMissing": [
    { "key": "PHOTO", "label": "Profile Photo", "category": "DOCUMENT" },
    { "key": "ID_PROOF", "label": "ID Proof (Aadhaar / PAN / Voter ID)", "category": "DOCUMENT" },
    { "key": "LABOUR_LICENCE", "label": "Labour Licence & Validity", "category": "COMPLIANCE" }
  ]
}
```

### UI Recommendation
* Show a **"Pending Onboarding Checklist"** card (when `onboardingPendingCount > 0`) listing each item's `label` + `category` chip, plus a **"Send Reminder to Site Engineer"** button.

---

## 3. Send Reminder to Site Engineer

### A. Remind for a Labour Worker
```http
POST /api/v1/labours/{employeeId}/onboarding-reminder
```
**Body (optional):**
```json
{
  "note": "Please collect Aadhaar and profile photo before tomorrow's shift."
}
```

### B. Remind for a Contractor
```http
POST /api/v1/labour-contractors/{contractorId}/onboarding-reminder
```
**Body (optional):**
```json
{
  "siteId": "33333333-3333-4333-8333-333333333333",
  "note": "Please upload CLRA licence and WC policy."
}
```
*(If `siteId` is omitted, reminders go to active `SITE_ENGINEER`s across all sites in `contractor.siteIds`.)*

### Response (`200 OK`)
```json
{
  "sent": true,
  "recipientCount": 2,
  "onboardingPendingCount": 3,
  "onboardingMissing": [
    { "key": "PHOTO", "label": "Profile Photo", "category": "DOCUMENT" }
  ]
}
```
* Show a toast: `"Reminder sent to ${recipientCount} Site Engineer(s)"` (or `"No active Site Engineer assigned to this site"` if `recipientCount === 0`).
* Site Engineers also receive an **automatic daily digest at 09:00 AM IST** via notifications & WebSocket (`GET /notifications/stream`).
