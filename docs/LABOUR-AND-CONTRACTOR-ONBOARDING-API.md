# Labour & Contractor Onboarding — Complete API Reference

> **Total APIs:** **27** (**8** Contractor APIs + **19** Labour APIs)  
> **Base URL:** `http://localhost:3050/api/v1` (or your staging/production URL)  
> **Source:** `src/modules/labour/routes.ts`, `src/modules/labour/service.ts`, `src/modules/labour/onboarding-checklist.ts`

---

## Common Headers
Unless noted otherwise (signed `GET /labours/:id/photo`), every endpoint requires:
```http
Authorization: Bearer <accessToken>
x-company-id: <company-uuid>
Content-Type: application/json
```

---

## Master API Index (27 APIs)

### Part A — Contractor APIs (8 APIs)
| # | Method & Path | Purpose | Surface |
| :-: | :--- | :--- | :--- |
| 1 | `POST /labour-contractors` | Onboard contractor / subcontractor | Mobile (`LABOUR_CONTRACTOR_MANAGE`) |
| 2 | `GET /labour-contractors` | List contractors (`onboardingPendingCount`, `?siteId=`, `?onlyIncomplete=`) | Admin (Read) & Mobile |
| 3 | `GET /labour-contractors/:id` | Contractor detail (`onboardingPendingCount`, `onboardingMissing[]`) | Admin (Read) & Mobile |
| 4 | `PATCH /labour-contractors/:id` | Update contractor fields / status (`expectedVersion`) | Mobile (`LABOUR_CONTRACTOR_MANAGE`) |
| 5 | `POST /labour-contractors/:id/onboarding-reminder` | Send missing-data reminder to Site Engineers | Admin / PI / PD / Mobile |
| 6 | `POST /labour-contractors/:id/documents` | Upload contractor document (`multipart/form-data`) | Mobile (`SITE_ENGINEER` / `SAFETY`) |
| 7 | `GET /labour-contractors/:id/documents` | List contractor documents + signed `downloadUrl` | Admin (Read) & Mobile |
| 8 | `GET /labour-contractors/:id/documents/:docId` | Stream/download contractor document | Admin & Mobile |

### Part B — Labour APIs (19 APIs)
| # | Method & Path | Purpose | Surface |
| :-: | :--- | :--- | :--- |
| 9 | `GET /labours/lookup` | Returning-worker duplicate lookup | Mobile |
| 10 | `POST /labours` | Register new/returning labour + engagement + card | Mobile |
| 11 | `GET /labours` | List labour engagements (`photoUrl`, `onboardingPendingCount`, `?onlyIncomplete=`) | Admin (Read) & Mobile |
| 12 | `GET /labours/:id` | Labour detail (`photoUrl`, `onboardingPendingCount`, `onboardingMissing[]`) | Admin (Read) & Mobile |
| 13 | `PATCH /labours/:id` | Update labour profile (`expectedVersion`) | Mobile |
| 14 | `POST /labours/:id/photo` | Upload / update worker photo (`multipart/form-data`) | Mobile |
| 15 | `GET /labours/:id/photo` | Stream worker photo (signed URL or Bearer headers) | Admin & Mobile |
| 16 | `POST /labours/:id/documents` | Upload labour document (`AADHAAR`, `FITNESS_CERTIFICATE`, etc.) | Mobile (`SITE_ENGINEER` / `SAFETY`) |
| 17 | `GET /labours/:id/documents` | List labour documents + signed `downloadUrl` | Admin (Read) & Mobile |
| 18 | `GET /labours/:id/documents/:docId` | Stream/download labour document | Admin & Mobile |
| 19 | `POST /labours/:id/onboarding-reminder` | Send missing-data reminder to Site Engineers | Admin / PI / PD / Mobile |
| 20 | `GET /labours/:id/engagements` | List worker engagement history | Admin (Read) & Mobile |
| 21 | `POST /labours/:id/engagements` | Assign/transfer worker to a site | Mobile |
| 22 | `POST /labours/:id/engagements/:eid/end` | End active site engagement | Mobile |
| 23 | `POST /labours/:id/card` | Issue / reissue QR card | Mobile |
| 24 | `GET /labours/:id/card` | Get active card state + `photoUrl` | Admin (Read) & Mobile |
| 25 | `POST /labours/:id/card/revoke` | Revoke active QR card | Mobile |
| 26 | `GET /labours/:id/card.pdf` | Download printable QR card PDF | Admin & Mobile |
| 27 | `POST /labour/scan` | Gate QR scan (`30/min`) + `photoUrl` + `allowedActions` | Mobile |

---

# Part A — Contractor APIs (5)

## 1. Onboard Contractor — `POST /api/v1/labour-contractors`
* **Access:** `LABOUR_CONTRACTOR_MANAGE` (or `COMPANY_OWNER`, `HO_ADMIN`, `FINANCE_MANAGER`).

### Request Payload
Only `code`, `name`, `type` (and `parentContractorId` when `type === "SUBCONTRACTOR"`) are required; all other fields are optional.
```json
{
  "code": "CON-01",
  "name": "Apex Civil Works",
  "type": "CONTRACTOR",
  "workOrderRef": "WO-2026-01",
  "contactName": "Ramesh Patel",
  "contactPhone": "9876543210",
  "contactEmail": "apex@example.com",
  "address": "Plot 12, GIDC",
  "city": "Gandhinagar",
  "state": "Gujarat",
  "pincode": "382010",
  "gstNumber": "24AABCA1234A1Z5",
  "panNumber": "AABCA1234A",
  "tradeCategories": ["CIVIL", "MASONRY"],
  "projectId": "22222222-2222-4222-8222-222222222222",
  "siteIds": ["33333333-3333-4333-8333-333333333333"],
  "contractStartDate": "2026-01-01",
  "contractEndDate": "2026-12-31",
  "contractValue": "1500000.00",
  "approvedHeadcount": 50,
  "labourLicenceNo": "CLRA-GJ-99",
  "labourLicenceValidUntil": "2027-01-01",
  "pfCode": "PF-123",
  "esicCode": "ESIC-456",
  "wcPolicyNo": "WC-789",
  "wcPolicyValidUntil": "2027-01-01",
  "bankAccountName": "Apex Civil Works",
  "bankAccountNo": "123456789012",
  "bankIfscCode": "HDFC0001234",
  "bankName": "HDFC Bank",
  "paymentTermsDays": 30
}
```
*(For `"type": "SUBCONTRACTOR"`, include `"parentContractorId": "<contractor-uuid>"`.)*

### Response Variations
* **`201 Created`:** Returns the full created contractor object (`contractValue` serialized as string, `status: "ACTIVE"`, `version: 0`).
* **`400 LABOUR_VALIDATION_ERROR`:** Missing `parentContractorId` for `SUBCONTRACTOR`, `contractEndDate < contractStartDate`, `approvedHeadcount < 1`, or `paymentTermsDays < 0`.
* **`404 NOT_FOUND`:** Referenced `projectId` or any `siteIds[]` not found in company.

---

## 2. List Contractors — `GET /api/v1/labour-contractors`
* **Query Params:** `?status=ACTIVE|INACTIVE&type=CONTRACTOR|SUBCONTRACTOR&siteId=<uuid>&projectId=<uuid>&tradeCategory=CIVIL&city=Gandhinagar&state=Gujarat&q=apex&onlyIncomplete=true&page=1&limit=50&cursor=<uuid>`

### Response Variations (`200 OK`)
* **Admin / Finance / PI / PD / `LABOUR_CONTRACTOR_MANAGE`:** Full fields + `onboardingPendingCount` (`0..9`).
* **Field-only viewers (`EMPLOYEE_DIRECTORY_VIEW` / `LABOUR_CONTRACTOR_LINK`):** Sensitive fields (`panNumber`, `contractValue`, `bankAccountName`, `bankAccountNo`, `bankIfscCode`, `bankName`, `paymentTermsDays`) are returned as `null`, while `onboardingPendingCount` still reflects the true count.
* **Includes `pagination`, `appliedFilters`, `filterKeys`, and `filters`:**
```json
{
  "items": [
    {
      "id": "77777777-7777-4777-8777-777777777777",
      "code": "CON-01",
      "name": "Apex Civil Works",
      "type": "CONTRACTOR",
      "gstNumber": "24AABCA1234A1Z5",
      "panNumber": "AABCA1234A",
      "siteIds": ["33333333-3333-4333-8333-333333333333"],
      "contractValue": "1500000.00",
      "bankAccountNo": "123456789012",
      "status": "ACTIVE",
      "version": 0,
      "onboardingPendingCount": 0
    }
  ],
  "nextCursor": null,
  "pagination": {
    "page": 1,
    "limit": 50,
    "total": 1,
    "totalPages": 1,
    "hasNextPage": false,
    "hasPrevPage": false,
    "nextCursor": null
  },
  "appliedFilters": {
    "status": null,
    "type": null,
    "siteId": null,
    "projectId": null,
    "tradeCategory": null,
    "city": null,
    "state": null,
    "q": null,
    "onlyIncomplete": false
  },
  "filterKeys": [
    "status", "type", "siteId", "projectId", "tradeCategory",
    "city", "state", "q", "onlyIncomplete", "page", "limit", "cursor"
  ],
  "filters": {
    "statuses": ["ACTIVE", "INACTIVE"],
    "types": ["CONTRACTOR", "SUBCONTRACTOR"]
  }
}
```

---

## 3. Get Contractor Detail — `GET /api/v1/labour-contractors/:id`

### Response Variations (`200 OK`)
* Same sensitivity projection as List (Admin/Privileged vs Field-only `null`s), **plus** `onboardingPendingCount` and `onboardingMissing[]`:
```json
{
  "id": "77777777-7777-4777-8777-777777777777",
  "code": "CON-01",
  "name": "Apex Civil Works",
  "type": "CONTRACTOR",
  "status": "ACTIVE",
  "version": 0,
  "onboardingPendingCount": 2,
  "onboardingMissing": [
    { "key": "LABOUR_LICENCE", "label": "Labour Licence & Validity", "category": "COMPLIANCE" },
    { "key": "WC_POLICY", "label": "WC Insurance Policy & Validity", "category": "COMPLIANCE" }
  ]
}
```
* **`404 NOT_FOUND`:** `Contractor not found`.

---

## 4. Update Contractor — `PATCH /api/v1/labour-contractors/:id`
* **Payload:** Any subset of contractor fields (pass `null` to clear nullable fields) + `status?: "ACTIVE" | "INACTIVE"` + **`expectedVersion`** (required integer).
```json
{
  "labourLicenceNo": "CLRA-GJ-99",
  "labourLicenceValidUntil": "2027-01-01",
  "expectedVersion": 0
}
```
* **Responses:** `200 OK` (updated contractor with `version + 1`), `409 LABOUR_CONFLICT` (stale `expectedVersion`), `404 NOT_FOUND`.

---

## 5. Send Contractor Onboarding Reminder — `POST /api/v1/labour-contractors/:id/onboarding-reminder`
* **Access:** `COMPANY_OWNER`, `HO_ADMIN`, `FINANCE_MANAGER`, `FINANCE_STAFF`, `PROJECT_DIRECTOR`, `PROJECT_INCHARGE`, or any `DIRECTORY_OPS` / `LABOUR_CONTRACTOR_MANAGE` holder.

### Payload
```json
{
  "siteId": "33333333-3333-4333-8333-333333333333",
  "note": "Please upload CLRA licence and WC policy."
}
```
*(Both `siteId` and `note` are optional.)*

### Response Variations (`200 OK`)
* **Sent to Site Engineers:** `{ "sent": true, "recipientCount": 2, "onboardingPendingCount": 2, "onboardingMissing": [...] }`
* **Already complete (`onboardingPendingCount === 0`):** `{ "sent": false, "recipientCount": 0, "onboardingPendingCount": 0, "onboardingMissing": [] }`
* **No active `SITE_ENGINEER` on target site(s):** `{ "sent": false, "recipientCount": 0, "onboardingPendingCount": 2, "onboardingMissing": [...] }`

---

## 6. Contractor Documents — `POST / GET /api/v1/labour-contractors/:id/documents` & `GET .../documents/:docId`
* **Access:** `SITE_ENGINEER`, `LABOUR_CONTRACTOR_MANAGE`, `LABOUR_CONTRACTOR_LINK`, `LABOUR_RECORD_CREATE` (or Admin/Owner).
* **Upload (`POST`, `multipart/form-data`):**
  * `file` (required): JPEG, PNG, or PDF (`<= 10 MB`)
  * `documentType` (required): `LABOUR_LICENCE | WC_POLICY | GST_CERTIFICATE | PAN_CARD | WORK_ORDER | BANK_PROOF | PF_REGISTRATION | ESIC_REGISTRATION | OTHER`
  * `title`, `documentNumber`, `expiryDate` (`YYYY-MM-DD`) — optional
* **Upload Response (`201 Created`):** `{ "id": "...", "contractorId": "...", "documentId": "...", "documentType": "LABOUR_LICENCE", "title": "LABOUR_LICENCE", "documentNumber": "CLRA-001", "expiryDate": "2027-03-31T00:00:00.000Z", "fileName": "licence.pdf", "contentType": "application/pdf", "sizeBytes": 124500, "downloadUrl": "http://localhost:3050/api/v1/labour-contractors/.../documents/...?companyId=...&doc=...&exp=...&sig=..." }`
* **List (`GET /labour-contractors/:id/documents`):** `{ "items": [ /* latest active 1 per documentType (isLatest: true) */ ], "history": [ /* older uploads (isLatest: false) */ ] }`
* **Stream (`GET /labour-contractors/:id/documents/:docId`):** Binary stream (supports signed `downloadUrl` without headers or `Bearer` + `x-company-id`).

---

# Part B — Labour APIs (16)

## 6. Returning-Worker Lookup — `GET /api/v1/labours/lookup`
* **Query Params:** `?displayName=Ramesh&contactPhone=98765` (at least one required).
* **Response (`200 OK`):** `{ "items": [{ "employeeId": "...", "labourId": "LAB-00001", "displayName": "Ramesh", "maskedPhone": "••••3210", "employeeStatus": "ACTIVE", "currentSiteIds": ["..."], "activeEngagementCount": 1 }] }`

---

## 7. Register Labour — `POST /api/v1/labours`
* **Payload:**
```json
{
  "siteId": "7e3657f5-1eb1-4d30-a1b7-7ada4330b80b",
  "departmentId": "c11fdc7d-80d3-4e5f-9562-67c13696aff3",
  "source": "INDIVIDUAL",
  "displayName": "Ramesh Kumar",
  "designation": "Mason",
  "skillCategory": "SKILLED",
  "skillLevel": "Grade A",
  "tradeCategory": "Masonry",
  "joiningDate": "2026-12-08",
  "contactPhone": "9876543210",
  "emergencyContactName": "Suresh Kumar",
  "emergencyContactPhone": "9876500000",
  "profile": {
    "dateOfBirth": "1995-05-10",
    "gender": "MALE",
    "bloodGroup": "O+",
    "currentAddress": "Site Camp 1"
  },
  "idempotencyKey": "3401cc6d-31fd-4c47-a869-ee9cf1673ace"
}
```
*(For `"source": "CONTRACTOR"` or `"SUBCONTRACTOR"`, include `"contractorId": "<uuid>"`. For returning workers, pass `"employeeId": "<uuid>"` instead of `displayName`.)*

### Response Variations (`201 Created`)
* **Fresh registration:**
  ```json
  {
    "employee": { "id": "...", "employeeCode": "LAB-00006", "displayName": "Ramesh Kumar" },
    "engagement": { "id": "...", "status": "ACTIVE", "siteId": "...", "projectId": "..." },
    "card": { "id": "...", "cardSerialNo": "LAB-00007", "status": "ACTIVE", "qrValue": "opaque-qr" },
    "membershipCreated": true,
    "reusedEmployee": false
  }
  ```
* **Idempotent replay (same `idempotencyKey`):** includes `"replayed": true`, `card` omits `qrValue`, `membershipCreated: false`.
* **`409 LABOUR_DUPLICATE_ENGAGEMENT`:** Worker already has an `ACTIVE` engagement at this site.

---

## 8. List Labours — `GET /api/v1/labours`
* **Query Params:** `?siteId=&projectId=&departmentId=&status=ACTIVE|ENDED&source=INDIVIDUAL|CONTRACTOR|SUBCONTRACTOR&skillCategory=SKILLED|UNSKILLED|ALL_ROUNDER&tradeCategory=&contractorId=uuid1,uuid2&contractorIds=uuid1,uuid2&q=&onlyIncomplete=true&page=1&limit=50&cursor=`

### Response Variations (`200 OK`)
* `contactPhone` is full for `LABOUR_SENSITIVE_VIEW` / Admin, masked (`••••3210`) otherwise; `photoUrl` is signed (15-min TTL) or `null`.
* `q` searches across `displayName`, `employeeCode`, and `contactPhone`.
* Includes `pagination`, `appliedFilters`, `filterKeys`, and `filters`:
```json
{
  "items": [
    {
      "id": "41091480-...",
      "employeeId": "91698718-...",
      "employeeCode": "LAB-00006",
      "displayName": "Ramesh Kumar",
      "contactPhone": "••••3210",
      "employeeStatus": "ACTIVE",
      "designation": "Mason",
      "status": "ACTIVE",
      "site": { "id": "...", "code": "S-01", "name": "Skyline Site" },
      "contractor": null,
      "photoDocumentId": "5dc31c21-...",
      "photoUrl": "http://localhost:3050/api/v1/labours/91698718-.../photo?companyId=...&doc=...&exp=...&sig=...",
      "onboardingPendingCount": 2
    }
  ],
  "nextCursor": null,
  "pagination": {
    "page": 1,
    "limit": 50,
    "total": 1,
    "totalPages": 1,
    "hasNextPage": false,
    "hasPrevPage": false,
    "nextCursor": null
  },
  "appliedFilters": {
    "siteId": null,
    "projectId": null,
    "departmentId": null,
    "status": null,
    "source": null,
    "skillCategory": null,
    "tradeCategory": null,
    "contractorId": null,
    "contractorIds": [],
    "q": null,
    "onlyIncomplete": false
  },
  "filterKeys": [
    "siteId", "projectId", "departmentId", "status", "source",
    "skillCategory", "tradeCategory", "contractorId", "contractorIds", "q",
    "onlyIncomplete", "page", "limit", "cursor"
  ],
  "filters": {
    "statuses": ["ACTIVE", "ENDED"],
    "sources": ["INDIVIDUAL", "CONTRACTOR", "SUBCONTRACTOR"],
    "skillCategories": ["SKILLED", "UNSKILLED", "ALL_ROUNDER"]
  }
}
```

---

## 9. Get Labour Detail — `GET /api/v1/labours/:id`

### Response Variations (`200 OK`)
* **With `LABOUR_SENSITIVE_VIEW` / Admin:** Full `contactPhone`, `contactEmail`, plus `sensitive: { emergencyContactName, emergencyContactPhone, profile }`.
* **Without `LABOUR_SENSITIVE_VIEW`:** `contactPhone` masked (`••••3210`), `contactEmail: null`, `sensitive` omitted.
* **Always included:** Top-level summary (`id`, `employeeId`, `employeeCode`, `displayName`, `site`, `contractor`, `photoDocumentId`, `photoUrl`), `onboardingPendingCount`, `onboardingMissing[]`, `employee`, `engagements[]`, and `card` (`{ id, cardSerialNo, status, issuedAt, version, photoDocumentId, photoUrl }` or `null`).

---

## 10. Update Labour Profile — `PATCH /api/v1/labours/:id`
* **Payload:** Any subset of `displayName`, `designation`, `tradeCategory`, `contactPhone`, `contactEmail`, `emergencyContactName`, `emergencyContactPhone`, `profile: { dateOfBirth, gender, bloodGroup, currentAddress, permanentAddress }`, plus **`expectedVersion`** (required).
* **Response:** `200 OK` (updated `employee` + `profile`), `403` (editing `profile` / `emergencyContact*` without `LABOUR_SENSITIVE_VIEW`), `409 LABOUR_CONFLICT` (version mismatch).

---

## 11. Upload / Update Worker Photo — `POST /api/v1/labours/:id/photo`
* **Access:** `LABOUR_RECORD_CREATE`, `EMPLOYEE_PROFILE_UPDATE`, or `SITE_ENGINEER` role within site scope.
* **Payload (`multipart/form-data`):** `file` (JPEG/PNG/WebP `<= 5 MB`), `title` (optional, defaults to `"Worker Photo"`).
* **Response (`201 Created`):** `{ "employeeId": "...", "employeeDocumentId": "...", "documentId": "...", "fileName": "worker.jpg", "contentType": "image/jpeg", "sizeBytes": 148290 }`

---

## 12. Stream Worker Photo — `GET /api/v1/labours/:id/photo`
* **Signed mode (`?companyId=...&doc=...&exp=...&sig=...`):** No auth headers required; returns `200 OK` binary image stream (`401` if invalid/expired).
* **Authenticated mode (no query params):** Requires `Authorization` + `x-company-id`; returns `200 OK` binary image stream (`404` if no photo uploaded).

---

## 13b. Labour Documents — `POST / GET /api/v1/labours/:id/documents` & `GET .../documents/:docId`
* **Access:** `SITE_ENGINEER`, `LABOUR_RECORD_CREATE`, `EMPLOYEE_PROFILE_UPDATE` (upload), or `DIRECTORY_OPS` / `LABOUR_CARD_ISSUE` (list/stream) within worker's site scope.
* **Upload (`POST`, `multipart/form-data`):**
  * `file` (required): JPEG, PNG, or PDF (`<= 10 MB`)
  * `documentType` (required): `AADHAAR | PAN | VOTER_ID | PASSPORT | DRIVING_LICENSE | OPERATOR_LICENSE | TRADE_CERTIFICATE | ACADEMIC_CERTIFICATE | FITNESS_CERTIFICATE | POLICE_VERIFICATION | EMPLOYMENT_CONTRACT | BANK_DETAILS | PHOTO`
  * `title`, `documentNumber`, `expiryDate` (`YYYY-MM-DD`) — optional
* **Upload Response (`201 Created`):** `{ "id": "...", "employeeId": "...", "documentId": "...", "documentType": "AADHAAR", "title": "Aadhaar Card", "documentNumber": "1234-5678-9012", "expiryDate": null, "fileName": "aadhaar.pdf", "contentType": "application/pdf", "sizeBytes": 98210, "downloadUrl": "http://localhost:3050/api/v1/labours/.../documents/...?companyId=...&doc=...&exp=...&sig=..." }`
* **List (`GET /labours/:id/documents`):** `{ "items": [ /* latest active 1 per documentType (isLatest: true) */ ], "history": [ /* older uploads (isLatest: false) */ ] }`
* **Stream (`GET /labours/:id/documents/:docId`):** Binary stream (supports signed `downloadUrl` without headers or `Bearer` + `x-company-id`).

---

## 13. Send Labour Onboarding Reminder — `POST /api/v1/labours/:id/onboarding-reminder`
* **Payload:** `{ "note": "Please collect Aadhaar today." }` (optional `{}` also valid).
* **Responses (`200 OK`):** Same variations as Contractor reminder (`sent: true` with `recipientCount`, or `sent: false` if `onboardingPendingCount === 0` or no active `SITE_ENGINEER` on that site).

---

## 14. List Worker Engagements — `GET /api/v1/labours/:id/engagements`
* **Query Params:** `?cursor=<uuid>&limit=50`
* **Response (`200 OK`):** `{ "items": [LabourEngagement...], "nextCursor": null }`

---

## 15. Create / Transfer Engagement — `POST /api/v1/labours/:id/engagements`
* **Payload:** `{ "siteId": "...", "departmentId": "...", "source": "INDIVIDUAL"|"CONTRACTOR"|"SUBCONTRACTOR", "contractorId"?: "...", "endCurrentEngagementId"?: "...", "endReason"?: "TRANSFER"|"CONTRACTOR_CHANGE", "joiningDate": "2026-12-09", "idempotencyKey": "..." }`
* **Responses (`201 Created`):** `{ "engagement": {...}, "endedEngagement": {...}|null, "membershipCreated": true|false, "replayed"?: true }`

---

## 16. End Engagement — `POST /api/v1/labours/:id/engagements/:eid/end`
* **Payload:** `{ "note": "Work completed", "expectedVersion": 0 }`
* **Response (`200 OK`):** Updated engagement with `status: "ENDED"`.

---

## 17. Issue / Reissue QR Card — `POST /api/v1/labours/:id/card`
* **Payload:** `{ "reason": "Damaged card" }` (`reason` optional).
* **Response (`201 Created`):** `{ "card": { "id": "...", "cardSerialNo": "LAB-00007", "qrValue": "...", "photoDocumentId": "...", "photoUrl": "..." }, "replacedCardId": "<old-card-id>" | null }`

---

## 18. Get Card State — `GET /api/v1/labours/:id/card`
* **Response (`200 OK`):** `{ "id": "...", "cardSerialNo": "LAB-00007", "status": "ACTIVE", "issuedAt": "...", "version": 0, "photoDocumentId": "...", "photoUrl": "..." }` (`404` if no active card).

---

## 19. Revoke QR Card — `POST /api/v1/labours/:id/card/revoke`
* **Payload:** `{ "reason": "Lost card", "expectedVersion": 0 }`
* **Response (`200 OK`):** `{ "id": "...", "cardSerialNo": "LAB-00007", "status": "REVOKED", "version": 1 }`

---

## 20. Download Card PDF — `GET /api/v1/labours/:id/card.pdf`
* **Query Params:** `?includeContact=true&includeAddress=true` (honoured only with `LABOUR_SENSITIVE_VIEW` / Admin).
* **Response (`200 OK`):** `application/pdf` binary stream (`Content-Disposition: inline; filename="labour-card-LAB-00007.pdf"`).

---

## 21. Gate QR Scan — `POST /api/v1/labour/scan`
* **Access:** `LABOUR_QR_SCAN` (rate-limited `30/min`).
* **Payload:** `{ "qrValue": "<scanned-qr-string>" }`
* **Response Variations:**
  * **`200 OK` (with `LABOUR_ATTENDANCE_MARK`):** `{ "labourId": "LAB-00007", "employeeId": "...", "displayName": "...", "employeeStatus": "ACTIVE", "engagementStatus": "ACTIVE", "site": {...}, "contractor": {...}|null, "photoDocumentId": "...", "photoUrl": "...", "allowedActions": ["VIEW", "MARK_ATTENDANCE"] }`
  * **`200 OK` (view-only scanner):** `"allowedActions": ["VIEW"]`
  * **`404 NOT_FOUND`:** Card revoked, expired, unknown QR, or out of caller's site scope.
