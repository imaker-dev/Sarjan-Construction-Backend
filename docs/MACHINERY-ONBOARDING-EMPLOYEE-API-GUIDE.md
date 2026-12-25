# Machinery Onboarding — Employee API Guide (full lifecycle)

**Audience:** Machinery department employees (`MACHINERY_STAFF` role —
auto-granted when placed in a MACHINERY-category department at site scope).

You can: create machine drafts, edit them, attach photos/documents,
submit for review, correct returned registrations, and manage the
registered record (register-state, QR). You **cannot** review/accept —
`MACHINERY_MACHINE_REVIEW` belongs to PI/PD/admin; submitter and approver
are always different authorities.

All schemas verified against `src/modules/machinery/routes.ts` +
`machine-service.ts`.

## 0. Conventions

```
Authorization: Bearer <access-token>
x-company-id: <company-uuid>
```

- Strict bodies — unknown keys → `400 UNKNOWN_FIELD`.
- `idempotencyKey` (8–80 chars) on creates — safe retry returns the same
  record with `idempotent: true`.
- `expectedVersion` on every state change — optimistic concurrency; on
  conflict refetch and retry.
- Decimal/money values are **strings** (`"410"`, `"8500000"`); currency is
  INR (`CurrencyCode`).
- Dates: `DateOnly` = `YYYY-MM-DD`; timestamps = ISO 8601.

### Lifecycle

```
DRAFT ──submit──▶ SUBMITTED ──review-start──▶ UNDER_REVIEW ──accept──▶ REGISTERED
  ▲                   │                            │
  │                   └──────return────────────────┘
  └──resubmit◀── RETURNED ◀──────────────────────────┘

DRAFT/RETURNED ──cancel──▶ CANCELLED        REGISTERED: registerState ACTIVE_ENTRY ⇄ DEACTIVATED_ENTRY
```

Editable while `DRAFT`/`RETURNED`; photos/docs attachable while
`DRAFT`/`RETURNED`/`REGISTERED` (≤25 photos, ≤50 documents).

---

## Step 1 — Pick the anchors (department, site, category, vendor)

```
GET /api/v1/machines?limit=1                     — sanity check your read scope
GET /api/v1/machinery-categories?status=&cursor=&limit=
    → { "items": [ { "id", "key", "name", "status", "categoryRevision", ... } ], "nextCursor" }
GET /api/v1/machinery-providers?cursor=&limit=
    → { "items": [ { "id", "name", ... } ], "nextCursor" }     — needed for rented/provided vendor ids
```

Only **published** categories can back a registration — if the category
you need is missing/draft, that's admin work (library import + publish),
not employee work.

## Step 2 — Create the draft

```
POST /api/v1/machines
```

**Required:** `idempotencyKey`, `departmentId` (backing machinery dept),
`siteId`, `categoryId`, `ownershipType`, `name`.

```json
{
  "idempotencyKey": "onboard-exc42-2027-03",
  "departmentId": "machinery-dept-uuid",
  "siteId": "site-uuid",
  "categoryId": "earthmoving-category-uuid",
  "ownershipType": "RENTED",
  "name": "Excavator CAT 320D — Unit 42",

  "subcategory": "crawler_excavator",
  "description": "Long-boom excavator for foundation works",
  "manufacturer": "Caterpillar",
  "model": "320D",
  "manufacturingYear": 2021,
  "serialNumber": "CAT0320D-XYZ123",
  "registrationNumber": "MH-12-AB-4532",
  "engineNumber": "ENG-7788",
  "chassisNumber": "CHS-9901",
  "vendorEquipmentRef": "VND-FLEET-221",
  "specifications": { "bucketCapacityM3": "1.19", "operatingWeightKg": "20000" },
  "capacityValue": "20",
  "capacityUnit": "ton",
  "ratedPowerValue": "103",
  "ratedPowerUnit": "kW",
  "energyType": "DIESEL",
  "tankCapacityLitres": "410",
  "hasHourMeter": true,
  "hasOdometer": false,
  "initialHourMeterReading": "4312.5",
  "initialOdometerReading": null,
  "readingAt": "2027-03-05T09:00:00.000Z",
  "workArea": "Foundation pit A",
  "zone": "North",
  "storageLocation": "Bay 3, north yard",
  "plannedArrivalAt": "2027-03-04",
  "receivedAt": "2027-03-05",
  "receiptSource": "RENTAL_START",
  "receiptReference": "PO-7781",
  "initialCondition": "GOOD",
  "observedDamage": "Minor paint scuffs on counterweight",
  "conditionRemarks": "Tracks 80% good",
  "receivedByEmployeeId": "employee-uuid",
  "provenanceExplanation": null,

  "rented": {
    "rentalVendorId": "provider-uuid",
    "agreementReference": "AGR-2027-019",
    "agreementStart": "2027-03-01",
    "agreementEnd": "2027-12-31",
    "rateAmount": "185000",
    "rateCurrency": "INR",
    "billingBasis": "MONTHLY",
    "minimumBillingQuantity": "200",
    "minimumBillingUnit": "hours",
    "overtimeTerms": "120% of hourly rate beyond minimum",
    "mobilizationCharge": "15000",
    "demobilizationCharge": "15000",
    "depositAmount": "100000",
    "fuelResponsibility": "OWNER",
    "operatorResponsibility": "VENDOR",
    "maintenanceResponsibility": "VENDOR",
    "transportResponsibility": "VENDOR",
    "includedOperatingLimits": "Single shift, site boundary only"
  }
}
```

**Ownership rule:** `ownershipType` picks the group — fill `owned` for
`COMPANY_OWNED`, `rented` for `RENTED`, `provided` for
`CLIENT_PROVIDED`/`SUBCONTRACTOR_PROVIDED`. Enum values:

- `ownershipType`: `COMPANY_OWNED | RENTED | CLIENT_PROVIDED | SUBCONTRACTOR_PROVIDED`
- `energyType`: `DIESEL | PETROL | ELECTRIC | HYBRID | CNG | MANUAL | OTHER | NONE`
- `receiptSource`: `PURCHASE | RENTAL_START | CLIENT_HANDOVER | TRANSFER_IN | EXISTING_ASSET | OTHER`
- `initialCondition`: `NEW | GOOD | FAIR | POOR | DAMAGED`
- `billingBasis`: `HOURLY | DAILY | WEEKLY | MONTHLY | PER_KM | PER_TRIP | LUMPSUM`
- responsibilities: `OWNER | VENDOR | SHARED | NA`

`owned` group fields: `purchaseDate`, `supplierId`, `invoiceNumber`,
`purchaseAmount`, `purchaseCurrency`, `assetAccountingRef`,
`warrantyStart`, `warrantyEnd`, `serviceContact`.
`provided` group fields: `providingVendorId`, `providingContractorId`,
`authorizationReference`, `availabilityStart`, `availabilityEnd`,
fuel/operator/maintenance/transport responsibilities.

**Response `201`** — the serialized machine:

```json
{
  "id": "machine-uuid",
  "code": "MCH-00042",
  "departmentId": "...",
  "siteId": "...",
  "projectId": "...",
  "categoryId": "...",
  "categoryRevision": 3,
  "ownershipType": "RENTED",
  "name": "Excavator CAT 320D — Unit 42",
  "status": "DRAFT",
  "registerState": "ACTIVE_ENTRY",
  "version": 0,
  "returnReason": null,
  "returnCount": 0,
  "latestSubmissionRevision": null,
  "...": "all other fields you sent",
  "createdAt": "...",
  "updatedAt": "..."
}
```

`code` is server-assigned — the machine's permanent human code. Financial
fields you submit are stored but only re-serialized to callers with the
sensitive-access tier (not plain machine-read).

## Step 3 — Edit the draft

```
PATCH /api/v1/machines/:id
{ "expectedVersion": 0, ...any MachineDraftFields + "ownershipType"?, "name"? }
```

Same field set as create (minus the immutable anchors `departmentId`/
`siteId`/`categoryId`/`idempotencyKey`). Works while `DRAFT` or
`RETURNED` only.

### Repin to a different category

```
POST /api/v1/machines/:id/repin-category
{ "expectedVersion": n }
```

Re-resolves the machine against the latest published revision of its
category — use after a category template update requires a re-pin.

## Step 4 — Attach photos & documents

### 4a. Upload the file first

```
POST /api/v1/media/upload?siteId=<uuid>          (multipart/form-data, field "file")
→ 201 { "documentId": "doc-uuid", "url": "signed-url", "fileName", "contentType", "sizeBytes", "status" }
```

Images only (JPEG/PNG/WEBP/GIF). Scope the upload to the machine's site.
The `documentId` is what you attach — keep it.

### 4b. Attach to the machine

```
POST /api/v1/machines/:id/photos
{ "documentId": "doc-uuid", "caption": "Left side — full view", "sortOrder": 0 }
→ 201 { photo record }

POST /api/v1/machines/:id/photos/:photoId/primary   — mark the card/listing photo → { "primary": "photoId" }
DELETE /api/v1/machines/:id/photos/:photoId          → { "removed": true }
```

### 4c. Attach registration documents

```
POST /api/v1/machines/:id/documents
{
  "documentId": "doc-uuid",
  "documentTypeId": "doc-type-uuid",
  "documentNumber": "RC-1234",
  "issuingAuthority": "RTO Pune",
  "issueDate": "2024-06-01",
  "expiryDate": "2030-05-31",
  "remarks": "Original verified on receipt"
}
→ 201 { machine-document record }
```

Get `documentTypeId` from `GET /api/v1/machinery-document-types`. Attach
what the machine's **document requirements** demand (invoice/rental
agreement/authorization/operator manual/service history per the category
library) — a reviewer will check these; missing required docs is a return
reason. Document verification itself (`/verify`, `/reject`) is REVIEW
authority, not yours.

## Step 5 — Submit for review

```
POST /api/v1/machines/:id/submit
{ "expectedVersion": n }
```

`DRAFT → SUBMITTED`. Reviewers get notified (`MACHINE_SUBMITTED`). Nothing
else to send — the whole draft + attachments is the submission package.

## Step 6 — While it's under review

Reviewer side (PI/PD/admin — **not** your calls): `review-start` →
`accept` or `return`. You watch:

```
GET /api/v1/machines/:id              → { "machine": { "status": "UNDER_REVIEW", ... }, "photos": [...], "documents": [...] }
GET /api/v1/machines/:id/submissions  → submission/return history incl. returnReason
GET /api/v1/machines/:id/events?limit=100  → lifecycle event feed
GET /api/v1/notifications?unreadOnly=true   → MACHINE_RETURNED / MACHINE_REGISTERED
```

## Step 7 — Returned: fix and resubmit

`RETURNED` means the reviewer sent it back with `returnReason` (visible
on the machine + submissions history + `MACHINE_RETURNED` notification).

1. Read `returnReason` via `GET /machines/:id` / `/submissions`.
2. Fix: `PATCH` (it's editable again), add/replace photos & documents.
3. Resubmit:

```
POST /api/v1/machines/:id/resubmit
{ "expectedVersion": n }
```

`RETURNED → SUBMITTED` again — `returnCount` increments, a new
`latestSubmissionRevision` is recorded. Repeat until accepted.

## Step 8 — After acceptance (REGISTERED)

`accept` is the reviewer's call — on acceptance two things happen
automatically:

- Machine becomes `REGISTERED`.
- **An initial-receipt inspection task is generated** (atomically, in the
  same commit) — routed to the department configured in inspection
  settings or the machine's backing department. That task enters the
  inspecting department's inbox (see `MACHINERY-ASSIGNED-DEPT-API-GUIDE.md`).

Your remaining operational calls:

```
POST /api/v1/machines/:id/register-state
{ "expectedVersion": n, "registerState": "DEACTIVATED_ENTRY", "reason": "off-hired / long idle" }
    — ACTIVE_ENTRY ⇄ DEACTIVATED_ENTRY (a DEACTIVATED machine fails readiness gates)

POST /api/v1/machines/:id/qr                    → issue the QR card
GET  /api/v1/machines/:id/qr/print              → printable card payload
POST /api/v1/machines/:id/qr/reissue            { "reason": "..." }
POST /api/v1/machines/:id/qr/revoke             { "reason": "≥3 chars" }
```

## Step 9 — Find machines later

```
GET /api/v1/machines?siteId=&projectId=&departmentId=&categoryId=&ownershipType=&status=&q=&cursor=&limit=
    → { "items": [ serializedMachine ], "nextCursor" }
GET /api/v1/machines/lookup?serial=&manufacturer=&model=&q=&limit=
    → { "items": [ { "matchKind","id","code","name","manufacturer","model","serialNumber","status","ownershipType","siteId","categoryId" } ] }
POST /api/v1/machines/scan    { "qrValue": "opaque-from-qr" }
    → serialized machine + "qrCardId", "qrIssuedAt"   (identity only — no financials)
```

## Errors you'll actually hit

| Status / code          | Cause                                      | Fix                               |
| ---------------------- | ------------------------------------------ | --------------------------------- |
| `400 UNKNOWN_FIELD`    | extra key in body                          | strict schemas — drop it          |
| `400 validation`       | bad enum/length/money format               | match the enum tables             |
| `401/403`              | missing scope permission                   | machinery-staff role at that site |
| `404 MACHINE`          | wrong id / out of scope                    | —                                 |
| `409` version conflict | stale `expectedVersion`                    | `GET /machines/:id`, retry        |
| `409` invalid status   | editing a `SUBMITTED`/`REGISTERED` machine | only `DRAFT`/`RETURNED` editable  |
| `201 → 200 idempotent` | replayed `idempotencyKey`                  | same record — safe                |

## The loop in one line

`categories → POST /machines (draft) → PATCH + photos + documents →
submit → (reviewer: accept | return → fix → resubmit) → REGISTERED →
register-state + QR`; acceptance auto-creates the initial-receipt
inspection task for the responsible department.
