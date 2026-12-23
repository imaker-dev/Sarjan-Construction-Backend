# Machinery Setup & Onboarding — API Implementation Guide

This guide covers the complete end-to-end **Machinery Setup (Admin / PI / PD)** and **Machine Onboarding (Mobile / Field / Staff)** flow.

> **Required Headers on All Requests:**  
> `Authorization: Bearer <accessToken>`  
> `x-company-id: <companyUuid>`

---

## 1. Setup Flow (Admin Panel / PI / PD)

Before onboarding a machine on site, ensure you have:
1. A **`MACHINERY` department** at the site (`POST /api/v1/departments`, `category: "MACHINERY"`).
2. **Providers** (Suppliers / Rental Vendors / Client providers) — `POST /api/v1/machinery-providers`.
3. **Equipment Categories** (Published) — `POST /api/v1/machinery-categories` → `POST /api/v1/machinery-categories/:id/publish`.
4. *(Optional)* **Document Types** — `POST /api/v1/machinery-document-types`.

---

### 1.1 Create & Publish Equipment Category
**Endpoints:**
- `POST /api/v1/machinery-categories` *(creates `DRAFT`)*
- `POST /api/v1/machinery-categories/:id/publish` *(makes it selectable for onboarding)*
- `GET /api/v1/machinery-categories?status=PUBLISHED&limit=50`
- `PATCH /api/v1/machinery-categories/:id`
- `POST /api/v1/machinery-categories/:id/archive`

**Permission:** `MACHINERY_CATEGORY_CONFIGURE` (`COMPANY_OWNER`, `HO_ADMIN`, `PROJECT_INCHARGE`, `PROJECT_DIRECTOR`)

#### Validation Rules (Important)
- **`key`:** Lowercase letters, digits, hyphens only (`^[a-z][a-z0-9-]{1,79}$`), e.g. `"excavator"`.
- **`descriptor`:** Only top-level keys `fields`, `sections`, `applicability`, `units`, `evidence` are allowed.
  - Whenever `sections` is provided, `fields` **must** be an array (e.g. `[]`).
  - Each field in `fields` only allows: `key` (`^[a-z][a-z0-9_]{0,63}$`), `type`, `label`, `required`, `constraints`, `when`. **Do not put `sectionKey` on fields**; instead list field keys inside `sections[].fields`.
  - Allowed `type` values (UPPERCASE): `TEXT`, `NUMBER`, `DECIMAL`, `DATE`, `TIME`, `SELECT`, `MULTI_SELECT`, `BOOLEAN`, `EMPLOYEE`, `DEPARTMENT`, `PROJECT`, `SITE`, `LABOUR`, `MATERIAL`, `MACHINE`, `VENDOR`, `FILE`, `IMAGE`, `SIGNATURE`, `QR`, `GPS`.
- **`reviewPolicy`:** Only these keys are allowed:
  - `requireReview` (`boolean`)
  - `manufacturingYearMin` (`1900..2200`)
  - `manufacturingYearMax` (`1900..2200`)
  - `allowProvenanceExplanation` (`boolean`)
  - `maxPhotos` (`1..100`)
  - `maxDocuments` (`1..200`)

#### Request (`POST /api/v1/machinery-categories`)
```json
{
  "key": "excavator",
  "name": "Excavator",
  "description": "Hydraulic excavators used for earthmoving, digging, trenching, demolition and material handling at construction sites.",
  "descriptor": {
    "sections": [
      {
        "key": "technical",
        "title": "Technical specifications",
        "fields": ["operating_weight", "bucket_capacity"]
      }
    ],
    "fields": [
      {
        "key": "operating_weight",
        "type": "DECIMAL",
        "label": "Operating Weight (Tonnes)",
        "required": true,
        "constraints": { "min": 0 }
      },
      {
        "key": "bucket_capacity",
        "type": "DECIMAL",
        "label": "Bucket Capacity (m3)",
        "required": false,
        "constraints": { "min": 0 }
      }
    ],
    "applicability": {
      "hasEngine": true,
      "hasChassis": true,
      "hasRegistrationPlate": false,
      "hasHourMeter": true,
      "hasOdometer": false,
      "hasFuelTank": true
    },
    "units": {
      "capacityUnits": ["m3", "T"],
      "powerUnits": ["HP", "kW"]
    },
    "evidence": {
      "minPhotos": 2,
      "requirePrimaryPhoto": true
    }
  },
  "reviewPolicy": {
    "requireReview": true,
    "allowProvenanceExplanation": true
  }
}
```

#### Publish (`POST /api/v1/machinery-categories/:id/publish`)
```json
{
  "expectedVersion": 0
}
```

---

### 1.2 Create & List Machinery Providers (Suppliers / Rental Vendors)
**Endpoints:**
- `POST /api/v1/machinery-providers`
- `GET /api/v1/machinery-providers?status=ACTIVE&limit=50` *(optional `role` filter: `SUPPLIER` | `RENTAL_VENDOR` | `CLIENT` | `OTHER_PROVIDER`)*
- `PATCH /api/v1/machinery-providers/:id`
- `POST /api/v1/machinery-providers/:id/status`

**Permission:** `MACHINERY_PROVIDER_MANAGE` (`COMPANY_OWNER`, `HO_ADMIN`, `PROJECT_INCHARGE`, `PROJECT_DIRECTOR`)

#### Request (`POST /api/v1/machinery-providers`)
```json
{
  "code": "PROV-001",
  "name": "Apex Earthmovers Pvt Ltd",
  "roles": ["SUPPLIER", "RENTAL_VENDOR"],
  "contactName": "Rajesh Patel",
  "contactPhone": "9876543210",
  "city": "Ahmedabad",
  "state": "Gujarat"
}
```

---

## 2. Mobile / Field Machine Onboarding Flow

### Step 1 — Load Dropdown Data
1. **Departments (`category: "MACHINERY"`):** `GET /api/v1/departments?siteId=<siteUuid>&status=ACTIVE`
2. **Categories:** `GET /api/v1/machinery-categories?status=PUBLISHED&limit=50`
3. **Providers (for Supplier / Rental Vendor):** `GET /api/v1/machinery-providers?status=ACTIVE&limit=50`
4. **Contractors (for `SUBCONTRACTOR_PROVIDED`):** `GET /api/v1/labour-contractors?status=ACTIVE&limit=50`
5. **Manufacturer Autocomplete / Duplicate Check:** `GET /api/v1/machines/lookup?q=<term>&serial=<serial>` *(Manufacturer is free-text, max 150 chars)*

### Step 2 — Upload Photos / Documents (Optional before or after draft)
Use the common media upload endpoint or register upload:
- `POST /api/v1/media/upload` (`multipart/form-data`: `file`, `siteId`) → keep `documentId`.

### Step 3 — Create Machine Draft
**Endpoint:** `POST /api/v1/machines`  
**Permission:** `MACHINERY_MACHINE_CREATE`

#### Request (`RENTED` Example)
```json
{
  "idempotencyKey": "mch-mobile-uuid-001",
  "departmentId": "<machinery-dept-uuid>",
  "siteId": "<site-uuid>",
  "categoryId": "<published-category-uuid>",
  "ownershipType": "RENTED",
  "name": "CAT 320D Hydraulic Excavator",
  "manufacturer": "Caterpillar",
  "model": "320D",
  "manufacturingYear": 2022,
  "serialNumber": "CAT320D99881",
  "energyType": "DIESEL",
  "capacityValue": "1.2",
  "capacityUnit": "m3",
  "ratedPowerValue": "148",
  "ratedPowerUnit": "HP",
  "hasHourMeter": true,
  "initialHourMeterReading": "1240.5",
  "receivedAt": "2026-12-22",
  "receiptSource": "RENTAL_START",
  "initialCondition": "GOOD",
  "specifications": {
    "operating_weight": 21.5,
    "bucket_capacity": 1.2
  },
  "rented": {
    "rentalVendorId": "<provider-uuid>",
    "agreementReference": "RNT-2026-09",
    "agreementStart": "2026-12-22",
    "rateAmount": "180000.00",
    "rateCurrency": "INR",
    "billingBasis": "MONTHLY",
    "fuelResponsibility": "OWNER",
    "operatorResponsibility": "VENDOR",
    "maintenanceResponsibility": "VENDOR",
    "transportResponsibility": "VENDOR"
  }
}
```

### Step 4 — Attach Photos & Documents to Draft
- **Attach Photos:** `POST /api/v1/machines/:id/photos`
  ```json
  {
    "documentIds": ["<doc-uuid-1>", "<doc-uuid-2>"],
    "primaryDocumentId": "<doc-uuid-1>",
    "expectedVersion": 0
  }
  ```
- **Attach Document:** `POST /api/v1/machines/:id/documents`
  ```json
  {
    "documentId": "<doc-uuid-3>",
    "documentTypeId": "<machinery-doc-type-uuid>",
    "title": "RC / Insurance Copy",
    "expectedVersion": 1
  }
  ```

### Step 5 — Submit & Review Lifecycle
```
DRAFT ──(POST /submit)──▶ SUBMITTED ──(POST /start-review)──▶ UNDER_REVIEW ──(POST /accept)──▶ REGISTERED
                                                                    │
                                                              (POST /return)
                                                                    ▼
                                                                RETURNED ──(PATCH + POST /resubmit)──▶ SUBMITTED
```

| Action | Endpoint | Body |
| :--- | :--- | :--- |
| **Update Draft / Returned** | `PATCH /api/v1/machines/:id` | `{ ...fields, "expectedVersion": 1 }` |
| **Submit** | `POST /api/v1/machines/:id/submit` | `{ "expectedVersion": 1 }` |
| **Start Review** | `POST /api/v1/machines/:id/start-review` | `{ "expectedVersion": 2 }` |
| **Return for Correction** | `POST /api/v1/machines/:id/return` | `{ "expectedVersion": 3, "returnReason": "Upload clear serial plate photo" }` |
| **Resubmit** | `POST /api/v1/machines/:id/resubmit` | `{ "expectedVersion": 4 }` |
| **Accept & Register** | `POST /api/v1/machines/:id/accept` | `{ "expectedVersion": 3, "reviewNotes": "Verified on site" }` |
| **List Machines** | `GET /api/v1/machines?siteId=<uuid>&status=REGISTERED` | — |
| **Machine Detail** | `GET /api/v1/machines/:id` | — |
| **QR Scan** | `POST /api/v1/machines/scan` | `{ "qrToken": "<scanned-token>" }` |
