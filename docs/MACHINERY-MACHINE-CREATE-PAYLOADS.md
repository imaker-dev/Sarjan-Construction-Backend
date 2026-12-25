# POST /api/v1/machines — Complete Payload Reference (every enum scenario)

Creates a machine registration **draft** (`status: DRAFT`). Verified against
`src/modules/machinery/routes.ts` (`CreateMachine`), `validation.ts`
(`assertValidDraftValues`), and `machine-service.ts` (`createDraft`).

```
POST /api/v1/machines
Authorization: Bearer <access-token>
x-company-id: <company-uuid>
Content-Type: application/json
```

**Authority:** `MACHINERY_MACHINE_CREATE` at the site + effective
`MACHINERY_ASSET_REGISTER` operation at the backing machinery department.
Machinery Staff role (auto-granted on MACHINERY dept placement) carries both.

## Field reference

### Required (every payload)

| Field            | Type         | Notes                                                                                       |
| ---------------- | ------------ | ------------------------------------------------------------------------------------------- |
| `idempotencyKey` | string 8–80  | client-generated; replay → same record                                                      |
| `departmentId`   | uuid         | backing dept — must be **MACHINERY** category + `ACTIVE`, and its scope must cover `siteId` |
| `siteId`         | uuid         | must be `ACTIVE`                                                                            |
| `categoryId`     | uuid         | must be `PUBLISHED` + enabled at this location                                              |
| `ownershipType`  | enum         | see §Enums — picks which ownership group you may send                                       |
| `name`           | string 1–200 | display name                                                                                |

### Optional draft fields

| Field                                                | Type                 | Rule                                                                                                                 |
| ---------------------------------------------------- | -------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `subcategory`                                        | string ≤120          |                                                                                                                      |
| `description`                                        | string ≤1000         |                                                                                                                      |
| `manufacturer`                                       | string ≤150          | required at **submit** time                                                                                          |
| `model`                                              | string ≤150          |                                                                                                                      |
| `manufacturingYear`                                  | int 1900–2200        | plausible year (`≤ currentYear+1`); category policy may tighten                                                      |
| `serialNumber`                                       | string ≤120          | with `manufacturer`: same-category duplicate → `409` identity collision                                              |
| `registrationNumber`                                 | string ≤60           | submit-required if category `hasRegistrationPlate`                                                                   |
| `engineNumber`                                       | string ≤120          | submit-required if category `hasEngine`                                                                              |
| `chassisNumber`                                      | string ≤120          | submit-required if category `hasChassis`                                                                             |
| `vendorEquipmentRef`                                 | string ≤120          |                                                                                                                      |
| `specifications`                                     | JSON object ≤16KB    | values type-checked against the pinned category descriptor                                                           |
| `capacityValue` / `capacityUnit`                     | decimal-string / ≤20 | **pair required together** — units never implicit                                                                    |
| `ratedPowerValue` / `ratedPowerUnit`                 | decimal-string / ≤20 | **pair required together**                                                                                           |
| `energyType`                                         | enum                 | see §Enums                                                                                                           |
| `tankCapacityLitres`                                 | decimal-string       | forbidden when `energyType` = `NONE`/`MANUAL`; submit-required if category `hasFuelTank` (and energy type uses fuel) |
| `hasHourMeter` / `hasOdometer`                       | boolean              |                                                                                                                      |
| `initialHourMeterReading` / `initialOdometerReading` | decimal-string       | either present → **`readingAt` required**; submit-required if category declares the meter                            |
| `readingAt`                                          | ISO date-time        | required whenever an initial meter reading is sent                                                                   |
| `workArea` / `zone` / `storageLocation`              | string ≤120          |                                                                                                                      |
| `plannedArrivalAt`                                   | `YYYY-MM-DD`         | expected arrival — future dates allowed                                                                              |
| `receivedAt`                                         | `YYYY-MM-DD`         | **cannot be in the future**; submit-required                                                                         |
| `receiptSource`                                      | enum                 | submit-required                                                                                                      |
| `receiptReference`                                   | string ≤120          | PO/agreement/handover ref                                                                                            |
| `initialCondition`                                   | enum                 | submit-required                                                                                                      |
| `observedDamage`                                     | string ≤1000         | **required when `initialCondition` = `POOR`/`DAMAGED`**                                                              |
| `conditionRemarks`                                   | string ≤1000         |                                                                                                                      |
| `receivedByEmployeeId`                               | uuid                 | must be an existing employee                                                                                         |
| `provenanceExplanation`                              | string ≤1000         |                                                                                                                      |

### Enums

| Field                   | Values                                                                             |
| ----------------------- | ---------------------------------------------------------------------------------- |
| `ownershipType`         | `COMPANY_OWNED` `RENTED` `CLIENT_PROVIDED` `SUBCONTRACTOR_PROVIDED`                |
| `energyType`            | `DIESEL` `PETROL` `ELECTRIC` `HYBRID` `CNG` `MANUAL` `OTHER` `NONE`                |
| `receiptSource`         | `PURCHASE` `RENTAL_START` `CLIENT_HANDOVER` `TRANSFER_IN` `EXISTING_ASSET` `OTHER` |
| `initialCondition`      | `NEW` `GOOD` `FAIR` `POOR` `DAMAGED`                                               |
| `billingBasis` (rented) | `HOURLY` `DAILY` `WEEKLY` `MONTHLY` `PER_KM` `PER_TRIP` `LUMPSUM`                  |
| `*Responsibility`       | `OWNER` `VENDOR` `SHARED` `NA`                                                     |

### Ownership groups — **mutually exclusive, must match `ownershipType`**

Exactly **one** of `owned` / `rented` / `provided` may be present. Sending a
group that contradicts `ownershipType`, or two groups, → `400`.

- `owned` ⇐ `COMPANY_OWNED` only
- `rented` ⇐ `RENTED` only
- `provided` ⇐ `CLIENT_PROVIDED` or `SUBCONTRACTOR_PROVIDED`

Vendor references are role-checked: `owned.supplierId` → ACTIVE provider
with `SUPPLIER` role; `rented.rentalVendorId` → `RENTAL_VENDOR` role;
`provided.providingVendorId` → `CLIENT` or `OTHER_PROVIDER` role;
`provided.providingContractorId` → existing contractor. Provider registry:
`GET/POST /api/v1/machinery-providers`.

Money fields are decimal strings, ≤2 fraction digits; currency must be
`INR` in this milestone.

---

## Payload 1 — `COMPANY_OWNED` (full)

```json
{
  "idempotencyKey": "onboard-exc42-owned-2027-03",
  "departmentId": "machinery-dept-uuid",
  "siteId": "site-uuid",
  "categoryId": "earthmoving-category-uuid",
  "ownershipType": "COMPANY_OWNED",
  "name": "Excavator CAT 320D — Unit 42",
  "subcategory": "crawler_excavator",
  "description": "Long-boom excavator for foundation works",
  "manufacturer": "Caterpillar",
  "model": "320D",
  "manufacturingYear": 2021,
  "serialNumber": "CAT0320DXYZ123",
  "registrationNumber": "MH-12-AB-4532",
  "engineNumber": "ENG-7788",
  "chassisNumber": "CHS-9901",
  "vendorEquipmentRef": "FLEET-OWN-042",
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
  "readingAt": "2027-03-05T09:00:00.000Z",
  "workArea": "Foundation pit A",
  "zone": "North",
  "storageLocation": "Bay 3, north yard",
  "plannedArrivalAt": "2027-03-01",
  "receivedAt": "2027-03-05",
  "receiptSource": "PURCHASE",
  "receiptReference": "PO-7781",
  "initialCondition": "GOOD",
  "receivedByEmployeeId": "employee-uuid",
  "owned": {
    "purchaseDate": "2027-02-15",
    "supplierId": "provider-with-SUPPLIER-role-uuid",
    "invoiceNumber": "INV-2027-0041",
    "purchaseAmount": "8500000.00",
    "purchaseCurrency": "INR",
    "assetAccountingRef": "FA-2027-0118",
    "warrantyStart": "2027-02-15",
    "warrantyEnd": "2029-02-14",
    "serviceContact": "Cat dealer service — 98xxxxxx01"
  }
}
```

Rules: `purchaseAmount` ⇒ `purchaseCurrency` required;
`warrantyEnd` ≥ `warrantyStart`; `supplierId` must be an ACTIVE provider
serving `SUPPLIER`.

## Payload 2 — `RENTED` (full)

```json
{
  "idempotencyKey": "onboard-exc43-rented-2027-03",
  "departmentId": "machinery-dept-uuid",
  "siteId": "site-uuid",
  "categoryId": "earthmoving-category-uuid",
  "ownershipType": "RENTED",
  "name": "Excavator — Vendor Unit 17",
  "manufacturer": "Komatsu",
  "model": "PC210",
  "manufacturingYear": 2019,
  "serialNumber": "KMTPC210-55117",
  "vendorEquipmentRef": "SRE-EQ-221",
  "energyType": "DIESEL",
  "tankCapacityLitres": "400",
  "hasHourMeter": true,
  "initialHourMeterReading": "9201.0",
  "readingAt": "2027-03-06T08:30:00.000Z",
  "receivedAt": "2027-03-06",
  "receiptSource": "RENTAL_START",
  "receiptReference": "WO-2245",
  "initialCondition": "FAIR",
  "conditionRemarks": "Tracks 70%, minor cab wear",
  "receivedByEmployeeId": "employee-uuid",
  "rented": {
    "rentalVendorId": "provider-with-RENTAL_VENDOR-role-uuid",
    "agreementReference": "AGR-2027-019",
    "agreementStart": "2027-03-01",
    "agreementEnd": "2027-12-31",
    "rateAmount": "185000.00",
    "rateCurrency": "INR",
    "billingBasis": "MONTHLY",
    "minimumBillingQuantity": "200",
    "minimumBillingUnit": "hours",
    "overtimeTerms": "120% of hourly rate beyond minimum billing",
    "mobilizationCharge": "15000.00",
    "demobilizationCharge": "15000.00",
    "depositAmount": "100000.00",
    "fuelResponsibility": "OWNER",
    "operatorResponsibility": "VENDOR",
    "maintenanceResponsibility": "VENDOR",
    "transportResponsibility": "VENDOR",
    "includedOperatingLimits": "Single shift, within site boundary only"
  }
}
```

Rules: `agreementEnd` > `agreementStart`; `rateAmount` ⇒ `rateCurrency`
(INR); `minimumBillingQuantity` ⇒ `minimumBillingUnit`;
`billingBasis`/`*Responsibility` enum-checked.

## Payload 3 — `CLIENT_PROVIDED` (vendor-provided variant)

```json
{
  "idempotencyKey": "onboard-crane12-client-2027-03",
  "departmentId": "machinery-dept-uuid",
  "siteId": "site-uuid",
  "categoryId": "mobile-lifting-category-uuid",
  "ownershipType": "CLIENT_PROVIDED",
  "name": "Mobile Crane — Client Unit 12",
  "manufacturer": "Liebherr",
  "model": "LTM 1050",
  "manufacturingYear": 2018,
  "serialNumber": "LBM1050-88231",
  "energyType": "DIESEL",
  "tankCapacityLitres": "300",
  "hasHourMeter": true,
  "hasOdometer": true,
  "initialHourMeterReading": "15200.0",
  "initialOdometerReading": "88150.0",
  "readingAt": "2027-03-07T07:00:00.000Z",
  "receivedAt": "2027-03-07",
  "receiptSource": "CLIENT_HANDOVER",
  "receiptReference": "CLIENT-HO-2027-14",
  "initialCondition": "GOOD",
  "receivedByEmployeeId": "employee-uuid",
  "provided": {
    "providingVendorId": "provider-with-CLIENT-or-OTHER_PROVIDER-role-uuid",
    "authorizationReference": "CLIENT-AUTH-2027-55",
    "availabilityStart": "2027-03-01",
    "availabilityEnd": "2027-09-30",
    "fuelResponsibility": "OWNER",
    "operatorResponsibility": "VENDOR",
    "maintenanceResponsibility": "SHARED",
    "transportResponsibility": "NA"
  }
}
```

## Payload 4 — `SUBCONTRACTOR_PROVIDED` (contractor-provided variant)

```json
{
  "idempotencyKey": "onboard-mixer7-subcon-2027-03",
  "departmentId": "machinery-dept-uuid",
  "siteId": "site-uuid",
  "categoryId": "concrete-production-category-uuid",
  "ownershipType": "SUBCONTRACTOR_PROVIDED",
  "name": "Transit Mixer — Subcon Unit 7",
  "manufacturer": "Schwing Stetter",
  "model": "AM 8 C",
  "manufacturingYear": 2020,
  "serialNumber": "SWSAM8C-33107",
  "registrationNumber": "GJ-05-CD-7701",
  "energyType": "DIESEL",
  "tankCapacityLitres": "350",
  "hasOdometer": true,
  "initialOdometerReading": "45210.0",
  "readingAt": "2027-03-08T06:30:00.000Z",
  "receivedAt": "2027-03-08",
  "receiptSource": "CLIENT_HANDOVER",
  "initialCondition": "GOOD",
  "receivedByEmployeeId": "employee-uuid",
  "provided": {
    "providingContractorId": "contractor-uuid",
    "authorizationReference": "SC-MOB-2027-08",
    "availabilityStart": "2027-03-01",
    "availabilityEnd": "2027-08-31",
    "fuelResponsibility": "VENDOR",
    "operatorResponsibility": "VENDOR",
    "maintenanceResponsibility": "VENDOR",
    "transportResponsibility": "VENDOR"
  }
}
```

`provided` rule: `providingVendorId` **XOR** `providingContractorId` —
exactly one providing party, never both; `availabilityEnd` ≥ `availabilityStart`.

## Payload 5 — minimum viable draft

```json
{
  "idempotencyKey": "draft-quick-0001",
  "departmentId": "machinery-dept-uuid",
  "siteId": "site-uuid",
  "categoryId": "category-uuid",
  "ownershipType": "COMPANY_OWNED",
  "name": "Plate compactor — yard unit"
}
```

Legal at create — a draft can be nearly empty. Submission later enforces
the domain minimums (`manufacturer`, `receivedAt`, `receiptSource`,
`initialCondition`) + the pinned category's applicability (registration/
engine/chassis/meter/tank) + evidence (≥1 photo, primary designated).

## Enum-driven variant scenarios

### `energyType`

| Scenario                                        | Payload shape                                                                                                 |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Fuel machine (`DIESEL`/`PETROL`/`CNG`/`HYBRID`) | `"energyType": "DIESEL", "tankCapacityLitres": "410"` — allowed; required at submit if category `hasFuelTank` |
| `ELECTRIC` / `OTHER`                            | `tankCapacityLitres` optional — not forbidden                                                                 |
| `NONE` / `MANUAL` (hand tools, manual hoists)   | **omit** `tankCapacityLitres` — supplying it → `400`                                                          |

### `initialCondition`

| Value               | Extra requirement                         |
| ------------------- | ----------------------------------------- |
| `NEW` `GOOD` `FAIR` | `observedDamage` optional                 |
| `POOR` `DAMAGED`    | **`observedDamage` required** (non-empty) |

### `receiptSource` — typical pairing (not enforced, use sensibly)

| `ownershipType`                              | Sensible `receiptSource`                    |
| -------------------------------------------- | ------------------------------------------- |
| `COMPANY_OWNED`                              | `PURCHASE`, `TRANSFER_IN`, `EXISTING_ASSET` |
| `RENTED`                                     | `RENTAL_START`                              |
| `CLIENT_PROVIDED` / `SUBCONTRACTOR_PROVIDED` | `CLIENT_HANDOVER`                           |
| any                                          | `OTHER` (+`receiptReference`)               |

### `billingBasis` (rented only)

`HOURLY`/`DAILY`/`WEEKLY`/`MONTHLY`/`PER_KM`/`PER_TRIP`/`LUMPSUM` — with
`minimumBillingQuantity` you must send `minimumBillingUnit`
(e.g. `"200"` + `"hours"`).

## Response — `201 Created` (or `200` + `idempotent: true` on replay)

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
  "name": "Excavator — Vendor Unit 17",
  "status": "DRAFT",
  "registerState": "ACTIVE_ENTRY",
  "returnReason": null,
  "returnCount": 0,
  "latestSubmissionRevision": null,
  "version": 0,
  "createdAt": "2027-03-08T06:31:12.000Z",
  "updatedAt": "2027-03-08T06:31:12.000Z"
}
```

All submitted fields echo back; financial/ownership terms appear only for
callers with the sensitive-access tier — plain machine-read never sees
rates or purchase amounts. `code` is allocated at create, permanent, and
non-gapless (a cancelled draft burns its number).

## Errors

| Status / code                                                                             | Trigger                                                                                              |
| ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `400 validation`                                                                          | enum outside set, bad decimal/date format, cross-field rule (pairs, dates, tank, XOR, contradiction) |
| `400 UNKNOWN_FIELD`                                                                       | any key not in the schema                                                                            |
| `400 idempotency`                                                                         | same `idempotencyKey` with a **different** payload                                                   |
| `403`                                                                                     | missing `MACHINERY_MACHINE_CREATE` at site or `MACHINERY_ASSET_REGISTER` at backing dept             |
| `404 DEPARTMENT / SITE / MACHINERY_CATEGORY / MACHINERY_PROVIDER / CONTRACTOR / EMPLOYEE` | referenced row missing or inactive                                                                   |
| `409 identity collision`                                                                  | `serialNumber`+`manufacturer` already registered under the same category                             |
