# Machine Onboarding API — Milestone 1

Registration of company-owned, rented, and policy-enabled client/subcontractor-provided
equipment: category/provider setup → draft registration → evidence upload → submission →
authorized review → registered-machine retrieval and QR identification.

**Scope boundary.** Registration is *master-data onboarding only*. It does **not** imply
operational clearance, availability, or allocation. Booking, operator allocation, running
sessions, fuel, repairs, transfers, and rental settlement are later milestones. The
registration lifecycle (`DRAFT → SUBMITTED → UNDER_REVIEW → RETURNED → REGISTERED`, plus
`CANCELLED`) is deliberately separate from the register entry state
(`ACTIVE_ENTRY` / `DEACTIVATED_ENTRY`), and both are separate from any future operational
status.

All endpoints are under `/api/v1`, require authentication and the `x-company-id` header,
and are tenant-isolated. List endpoints use keyset pagination (`cursor` + `limit`).

**Currency & decimals.** Monetary amounts and precision-sensitive readings are decimal
**strings** in both requests and responses — never floats (`"8500000.00"`, `"1250.5"`).
**This milestone is INR-only.** `purchaseCurrency` and `rateCurrency` must be `"INR"`;
any other currency code is rejected at validation. Multi-currency is deliberately not
opened until a reviewed FX/conversion policy exists — amounts are never converted or
reinterpreted. Deposit, mobilization, and demobilization charges have no separate
currency field: they are denominated in the rental rate currency (INR). Trailing-zero
formatting of decimal strings is not guaranteed; clients must parse numerically.

---

## 1. Authorization model

Two layers, both enforced on every machine command:

1. **API permissions** (scope-based, e.g. `MACHINERY_MACHINE_READ` at the machine's site).
2. **Operations** at the machine's **backing department** (the MACHINERY-category
   department the machine belongs to). Operations become effective through active
   department membership; sensitive operations are excluded from leadership inheritance
   but not from membership. **An employee-level disable at the backing department is
   respected even if another department grants the same key**, and even for members.

### API permissions

| Key | Purpose |
|---|---|
| `MACHINERY_MACHINE_CREATE` | Create drafts |
| `MACHINERY_MACHINE_READ` | Read machines, scan QR, print, history |
| `MACHINERY_MACHINE_MANAGE` | Edit drafts, photos, documents, QR, register state |
| `MACHINERY_MACHINE_REVIEW` | Review-start / return / accept submissions |
| `MACHINERY_PROVIDER_READ` | Read providers incl. contact/financial identifiers |
| `MACHINERY_PROVIDER_MANAGE` | Create/update/status providers |
| `MACHINERY_CATEGORY_CONFIGURE` | Create/edit/publish/archive categories & document types |
| `MACHINERY_CATEGORY_READ` | Read categories, versions, document types |

Provider **financial identifiers** (`gstNumber`, `panNumber`) and contact details are
redacted unless the caller holds `MACHINERY_PROVIDER_READ`; machine readers see provider
identity (`id`, `code`, `name`, `roles`) only.

### Machinery-staff role lifecycle (exact)

`MACHINERY_STAFF` is **placement-gated**: the role is auto-provisioned when an
employee gains an active membership in a MACHINERY-category department and
end-dated when their last machinery placement ends. API permission keys alone
are never sufficient — every operation is re-evaluated **at use time** against
current placement reality:

- **Future-dated memberships** (startedAt in the future) contribute nothing
  until they commence; **ended memberships** contribute nothing after end.
- **Suspended or exited employees** lose effectiveness because suspension/exit
  end-dates all active memberships in the same transaction.
- **Inactive machinery departments** fail closed — effectiveness evaluation
  returns empty for any department whose status is not ACTIVE, regardless of
  membership or grants.
- **Deactivated employees/principals** cannot authenticate or act at all.
- Multiple machinery departments at different sites are independent: authority
  at site A's department never extends to site B's machines.
- When the final machinery membership ends, the auto-provisioned role is
  end-dated and the API permissions drop with it.
- **Rejoining never restores intentionally disabled operations** — scoped
  operation disables are durable employee-level rows, independent of the
  membership lifecycle; a fresh membership re-enables only operations that
  were never explicitly disabled.

The initial administrator (COMPANY_OWNER) can configure providers, categories,
and document types out of the box: the owner role template carries the full
machinery administration surface, and the additive reconcile grants the same
keys to existing tenants' owner roles — no undocumented inserts required.

### Sensitive-access policy (exact)

Sensitive financial evidence — ownership terms, purchase amounts, rental rates,
deposits/charges, and documents of sensitive types — is visible only when:

1. the caller **effectively holds the matching sensitive operation at the machine's
   backing department** (`MACHINERY_OWNERSHIP_VIEW` / `MACHINERY_PURCHASE_DETAILS_VIEW` /
   `MACHINERY_RENTAL_COST_VIEW`, or the document type's `sensitiveOperationKey`), or
2. the caller holds an **active privileged-admin role assignment** — `COMPANY_OWNER` or
   `HO_ADMIN` system roles — in the machine's company. This is the narrow privileged-admin
   policy; it is an explicit role check, never inferred from any permission.

**Company-wide `MACHINERY_MACHINE_READ` by itself does NOT clear sensitive evidence.**
This policy is applied identically on machine detail/list fields, machine-document
metadata, submission revision snapshots, machine-specific downloads, and the generic
Document download routes. For documents linked to multiple records, every sensitive
link is enforced independently — a permissive link never rescues a restrictive one.

### Operations used by this milestone

| Operation | Endpoint area |
|---|---|
| `MACHINERY_ASSET_VIEW` | machine detail/list/history |
| `MACHINERY_ASSET_REGISTER` | draft creation |
| `MACHINERY_ASSET_UPDATE` | draft edits |
| `MACHINERY_ASSET_ACTIVATE` / `MACHINERY_ASSET_DEACTIVATE` | register entry state |
| `MACHINERY_ASSET_PHOTO_MANAGE` | photo attach/remove/primary |
| `MACHINERY_ASSET_HISTORY_VIEW` | submissions/events |
| `MACHINERY_OWNERSHIP_VIEW` / `MACHINERY_OWNERSHIP_UPDATE` | ownership terms visibility/edit |
| `MACHINERY_PURCHASE_DETAILS_VIEW` | purchase amount/currency visibility + sensitive evidence download |
| `MACHINERY_RENTAL_VIEW` / `MACHINERY_RENTAL_AGREEMENT_CREATE` / `MACHINERY_RENTAL_COST_VIEW` | rental terms |
| `MACHINERY_DOCUMENT_VIEW` / `UPLOAD` / `SUBMIT` / `VERIFY` / `REJECT` | machine documents |
| `MACHINERY_CATEGORY_CONFIGURE` / `MACHINERY_TECHNICAL_FIELDS_CONFIGURE` | category setup |
| `MACHINERY_REGISTRATION_REVIEW` / `MACHINERY_REGISTRATION_RETURN` / `MACHINERY_REGISTRATION_ACCEPT` | review actions (V2 additions) |
| `MACHINERY_QR_GENERATE` / `PRINT` / `SCAN` / `REISSUE` / `REVOKE` | QR lifecycle |

### V2 operation bundle

`MACHINERY_OPERATION_BUNDLE_V1` (280 keys) is immutable. V2 = V1 + exactly three keys:
`MACHINERY_REGISTRATION_REVIEW`, `MACHINERY_REGISTRATION_RETURN` (leadership-inheritable),
`MACHINERY_REGISTRATION_ACCEPT` (not leadership-inheritable).
`MACHINERY_OPERATION_BUNDLE_CURRENT` = V2 (283 keys). Department seeding and reconcile
use CURRENT; reconcile is additive and never reactivates deliberate disables.

### Role provisioning

`MACHINERY_STAFF` is a placement-gated system role: it is auto-provisioned when an
employee is placed into a MACHINERY-category department and end-dated when the last
machinery placement ends. Its effective authority therefore depends on active placement
by construction (same pattern as the safety reviewer role). PI/PD review actions work
inside their project/site boundary through leadership-inheritable operations;
`MACHINERY_REGISTRATION_ACCEPT` is deliberately **not** leadership-inheritable —
acceptance requires membership or direct grant. Self-approval is hard-denied: the
submitter of a revision can never review-start, return, or accept it, regardless of
authority. Company administrators are subject to the same restriction.

---

## 2. Setup: categories, document types, providers

### 2.1 Create a category

```
POST /api/v1/machinery-categories
MACHINERY_CATEGORY_CONFIGURE (company scope) + MACHINERY_CATEGORY_CONFIGURE operation
```

```json
{
  "key": "excavator-crawler",
  "name": "Crawler Excavator",
  "description": "Tracked hydraulic excavators",
  "descriptor": {
    "sections": [
      {
        "key": "technical",
        "title": "Technical specifications",
        "fields": [
          { "key": "operatingWeight", "label": "Operating weight", "type": "decimal", "unit": "kg", "required": true },
          { "key": "bucketCapacity", "label": "Bucket capacity", "type": "decimal", "unit": "cum", "required": false }
        ]
      }
    ],
    "applicability": { "hourMeter": true, "odometer": false, "tank": true },
    "requiredEvidence": {
      "photos": { "min": 2 },
      "documents": [{ "documentTypeKey": "purchase-invoice", "min": 1, "ownershipTypes": ["COMPANY_OWNED"] }]
    },
    "units": { "capacity": ["cum", "kg"], "power": ["kW", "HP"] }
  },
  "reviewPolicy": { "singleReviewer": true }
}
```

- `descriptor` reuses the validated form-schema infrastructure; unknown keys are
  rejected, `applicability`/`units`/`requiredEvidence` are whitelisted extensions.
- `applicability` declares whether the category has an hour meter / odometer / tank —
  a machine without a tank or odometer simply belongs to a category declaring them
  inapplicable (see §5.5).
- No universal legal requirements are hard-coded or seeded; everything is configured
  per company.

Categories start `DRAFT`. Edit with `PATCH /machinery-categories/:id`, then:

```
POST /api/v1/machinery-categories/:id/publish      { "expectedVersion": 0 }
POST /api/v1/machinery-categories/:id/archive      { "expectedVersion": 1 }
GET  /api/v1/machinery-categories/:id/versions
```

**Published versions are immutable.** Republishing creates a new numbered version;
machines pin the version first validated against (see §4).

### 2.2 Document types

```
POST /api/v1/machinery-document-types
{
  "key": "purchase-invoice",
  "name": "Purchase Invoice",
  "requiresExpiry": false,
  "requiresVerification": true,
  "sensitive": true,
  "sensitiveOperationKey": "MACHINERY_PURCHASE_DETAILS_VIEW"
}
```

Fully configurable master data — not an enum. `sensitive` types gate both metadata
visibility and download (see §7). `sensitiveOperationKey` defaults to
`MACHINERY_PURCHASE_DETAILS_VIEW` when null.

### 2.3 Providers

The equipment-party model is a lean `MachineProvider` — one party can serve multiple
roles (`SUPPLIER`, `RENTAL_VENDOR`, `CLIENT`, `OTHER_PROVIDER`). Subcontractor-provided
machines do **not** require a labour-contractor record; where the party genuinely is the
same organization, `contractorId` links it explicitly.

```
POST /api/v1/machinery-providers
{
  "code": "ABC-EQUIP",
  "name": "ABC Equipment Rentals Pvt Ltd",
  "roles": ["SUPPLIER", "RENTAL_VENDOR"],
  "contactName": "Ramesh Kumar",
  "contactPhone": "+919812345678",
  "gstNumber": "27AABCA1234F1Z5",
  "panNumber": "AABCA1234F"
}
```

```
GET   /machinery-providers?role=RENTAL_VENDOR&status=ACTIVE&limit=50&cursor=...
GET   /machinery-providers/:id
PATCH /machinery-providers/:id        { ..., "expectedVersion": 1 }
POST  /machinery-providers/:id/status { "status": "INACTIVE", "expectedVersion": 2 }
```

The first authorized company administrator (holding `MACHINERY_PROVIDER_MANAGE` /
`MACHINERY_CATEGORY_CONFIGURE`) can perform all setup through the API alone — no
database inserts needed.

---

## 3. Draft registration

```
POST /api/v1/machines
MACHINERY_MACHINE_CREATE (site scope) + MACHINERY_ASSET_REGISTER at backing department
```

Draft creation requires only the minimum valid identity: ownership type, category,
backing department, site, and a name. Everything else is optional at draft time;
supplied values are validated immediately, but full requiredness is enforced at
submission.

### 3.1 Company-owned draft

```json
{
  "idempotencyKey": "web-2027-02-09-000481",
  "departmentId": "<machinery-dept-uuid>",
  "siteId": "<site-uuid>",
  "categoryId": "<category-uuid>",
  "ownershipType": "COMPANY_OWNED",
  "name": "CAT 320 Excavator",
  "manufacturer": "Caterpillar",
  "model": "320D",
  "manufacturingYear": 2019,
  "serialNumber": "CAT0320DKXH12345",
  "engineNumber": "ENG-77889",
  "energyType": "DIESEL",
  "hasHourMeter": true,
  "initialHourMeterReading": "1250.5",
  "readingAt": "2027-01-30T06:30:00.000Z",
  "tankCapacityLitres": "410",
  "receivedAt": "2027-01-28",
  "receiptSource": "PURCHASE",
  "initialCondition": "GOOD",
  "owned": {
    "purchaseDate": "2027-01-20",
    "supplierId": "<provider-uuid>",
    "invoiceNumber": "INV-2027-001",
    "purchaseAmount": "8500000.00",
    "purchaseCurrency": "INR"
  }
}
```

**201 Created** — the permanent machine code is allocated **transactionally at draft
creation** from the company `MACHINE` sequence (`MCH-00001`, non-gapless: cancelled
drafts burn numbers harmlessly; the identity survives cancellation, reactivation, and
future redeployment):

```json
{
  "machine": {
    "id": "…", "code": "MCH-00001", "status": "DRAFT", "version": 0,
    "ownershipType": "COMPANY_OWNED", "categoryVersionPinned": 1, "…": "…"
  }
}
```

Validation rules of note:

- `receivedAt` is an **actual** receipt date and must not be in the future;
  `plannedArrivalAt` is the separate planning field for expected equipment.
- `manufacturingYear` bounds (1900–2200) are input-sanity guards, not policy.
- Exactly one ownership group (`owned`/`rented`/`provided`) may be populated, and it
  must match `ownershipType` — contradictory groups are rejected.
- All monetary/reading values are decimal strings; currency required alongside amounts.

### 3.2 Rented draft

```json
{
  "idempotencyKey": "web-2027-02-09-000482",
  "departmentId": "…", "siteId": "…", "categoryId": "…",
  "ownershipType": "RENTED",
  "name": "Rented Vibratory Roller",
  "receiptSource": "RENTAL_START",
  "rented": {
    "rentalVendorId": "<provider-uuid>",
    "agreementReference": "RA-2027-114",
    "agreementStart": "2027-02-01",
    "agreementEnd": "2027-07-31",
    "rateAmount": "85000.00",
    "rateCurrency": "INR",
    "billingBasis": "MONTHLY",
    "mobilizationCharge": "12000.00",
    "depositAmount": "50000.00",
    "fuelResponsibility": "OWNER",
    "operatorResponsibility": "VENDOR",
    "maintenanceResponsibility": "VENDOR"
  }
}
```

At submission, rented machines require vendor + agreement reference + rate per the
category's configured requirements.

### 3.3 Client/subcontractor-provided draft

```json
{
  "ownershipType": "SUBCONTRACTOR_PROVIDED",
  "provided": {
    "providingVendorId": "<provider-uuid>",
    "authorizationReference": "WO-2027-0451",
    "availabilityStart": "2027-02-05",
    "fuelResponsibility": "VENDOR",
    "operatorResponsibility": "VENDOR"
  }
}
```

or `"ownershipType": "CLIENT_PROVIDED"` with `providingContractorId`/vendor as
applicable. `receiptSource` is typically `CLIENT_HANDOVER`.

### 3.4 Legacy assets

Legitimate pre-existing assets often lack purchase evidence. Use
`receiptSource: "EXISTING_ASSET"`, omit unavailable financial data, and supply
`provenanceExplanation` — required by validation when purchase data is absent for a
company-owned machine. Financial data is never invented.

```json
{
  "ownershipType": "COMPANY_OWNED",
  "receiptSource": "EXISTING_ASSET",
  "provenanceExplanation": "Acquired before digital records; original purchase invoice and supplier unavailable.",
  "owned": {}
}
```

### 3.5 Machines without a tank or odometer

Meter/tank applicability comes from the category descriptor. For a category with
`applicability: { "hourMeter": true, "odometer": false, "tank": false }`, simply omit
`initialOdometerReading`/`tankCapacityLitres`; supplying tank data for a tank-less
category is rejected as contradictory.

### 3.6 Duplicate handling and idempotency

- **Idempotency**: `idempotencyKey` + normalized payload fingerprint. A replay with the
  same key and identical payload returns the original machine (200-class response, same
  id); the same key with a divergent payload is `409 IDEMPOTENCY_CONFLICT`. Concurrent
  creation with the same key yields exactly one machine.
- **Identity collisions**: normalized `(manufacturer, serialNumber)` is unique per
  category. **Exact normalization rule** (deliberate, review-bearing): uppercase, then
  strip every character outside `A-Z0-9` — case, spaces, dashes and punctuation never
  distinguish serials. Rationale: transcription variance in those characters is the
  dominant real-world duplicate vector for heavy-equipment serials, and the blast
  radius of a false positive is bounded — the rule applies within one category of one
  company, so two genuinely distinct serials would have to differ *only* in punctuation
  within the same category. If that pathological case ever occurs, the resolution is a
  category split, never silent acceptance. A confirmed collision is rejected on create,
  edit, and category change: *"a machine with this manufacturer, serial number, and
  category already exists"*. Possible-match review beyond the confirmed rule belongs to
  the lookup flow.
- **Lookup** — scoped, paginated, privacy-aware; never leaks financials or out-of-scope
  machines:

```
GET /api/v1/machines/lookup?serial=CAT0320&manufacturer=Caterpillar&limit=20
```

### 3.7 Editing drafts

```
PATCH /api/v1/machines/:id        { ..., "expectedVersion": 3 }
GET   /api/v1/machines/:id
GET   /api/v1/machines?siteId=…&status=DRAFT&cursor=…&limit=50
```

Edits are optimistic-concurrency guarded (`expectedVersion`). Lists are keyset-paginated
on the immutable machine id — stable under concurrent inserts, unlike `updatedAt`
ordering. Sensitive tiers (`ownership`, `purchase`, `rentalCost`) are stripped per the
caller's effective operations at each machine's backing department.

**Frozen after registration.** Once `REGISTERED`, identity/ownership/financial/
safety-relevant fields are frozen in this milestone — no unrestricted PATCH exists, and
**no corrective path currently exists**: corrections to protected fields are explicitly
unavailable until the reviewed master-revision flow lands in a later milestone. The
machine's identity is permanent — its id, code, evidence, and submission history are
never discarded, and deactivation is a register-entry state change only: it implies
neither deletion nor permission to re-create the same physical asset as a "new"
machine. Cancellation is **not** a workaround — it is rejected for registered machines
and exists solely for abandoning pre-registration drafts (DRAFT/RETURNED).

---

## 4. Category pinning & re-pinning

Every draft validates against the pinned category version — the latest published version
at draft creation, re-pinned implicitly on edit while in `DRAFT`. `SUBMITTED` or later,
the pin is frozen into the submission snapshot. A category republication therefore never
weakens an existing submission. An explicit re-pin exists for drafts only:

```
POST /api/v1/machines/:id/repin-category   { "expectedVersion": 2 }
```

It is operation-gated (`MACHINERY_ASSET_UPDATE`), audited, revalidates the draft against
the new descriptor, and is rejected for non-draft machines — it cannot bypass review.

---

## 5. Photos and documents

Documents are uploaded through the shared Document service first (see
DOCUMENT-UPLOAD-API.md — presigned upload → `AVAILABLE` after antivirus/verification),
then attached to the machine with typed links.

### 5.1 Photos

```
POST   /api/v1/machines/:id/photos                      { "documentId": "…", "caption": "Left side", "sortOrder": 0 }
DELETE /api/v1/machines/:id/photos/:photoId
POST   /api/v1/machines/:id/photos/:photoId/primary
```

- Server-side content-type enforcement: only image documents accepted (server-verified
  type, not client-declared).
- Total attachment limits enforced per machine.
- Primary photo is deterministic: explicit primary, else lowest `sortOrder`, else
  earliest attached.

### 5.2 Documents

```
POST /api/v1/machines/:id/documents
{
  "documentId": "…",
  "documentTypeId": "<purchase-invoice-type-uuid>",
  "documentNumber": "INV-2027-001",
  "issueDate": "2027-01-20",
  "remarks": "Original tax invoice"
}
POST /api/v1/machines/:id/documents/:docId/verify    { "expectedVersion": 1 }
POST /api/v1/machines/:id/documents/:docId/reject    { "expectedVersion": 1, "rejectionReason": "illegible scan" }
```

The document must be `AVAILABLE` (never quarantined), same-company, and its scope must
be valid for the target machine/site. Expiry is enforced when the type requires it.

### 5.3 Complete upload → attach → submit walkthrough

1. `POST /api/v1/documents/upload-intent` (shared service) → upload bytes to the
   presigned target → `POST /api/v1/documents/:id/confirm` → document becomes
   `AVAILABLE` after scanning.
2. Attach as photo (image evidence) or typed document (invoice/RC/insurance…).
3. Repeat for all required evidence from the category descriptor.
4. Submit (below) — completeness is evaluated against the pinned descriptor:
   missing required photos/documents reject submission with an itemized list.

---

## 6. Submission and review

State machine: `DRAFT → SUBMITTED → UNDER_REVIEW → REGISTERED`, with
`UNDER_REVIEW/SUBMITTED → RETURNED → (edited) → SUBMITTED` cycles, and `CANCELLED`
reachable from non-registered states.

```
POST /api/v1/machines/:id/submit         { "expectedVersion": 4 }
POST /api/v1/machines/:id/review-start   { "expectedVersion": 5 }     (reviewer)
POST /api/v1/machines/:id/return         { "expectedVersion": 5, "returnReason": "Invoice copy illegible — re-attach a clear scan" }
POST /api/v1/machines/:id/resubmit       { "expectedVersion": 6 }     (after corrections)
POST /api/v1/machines/:id/accept         { "expectedVersion": 7, "reviewNotes": "verified against physical unit" }
```

**What submission freezes** — an immutable revision snapshot per submission:

- machine values and ownership terms at submission time;
- the pinned category descriptor and review policy, verbatim;
- photo and document references (immutable rows, not live links);
- document metadata relevant to the decision (type, number, dates, verification state);
- submission actor, timestamp, and revision number.

Returned edits create new revisions — earlier submitted content is never altered.
History is fully inspectable:

```
GET /api/v1/machines/:id/submissions
GET /api/v1/machines/:id/events
```

Review-authorization rules:

- review-start/return/accept require `MACHINERY_MACHINE_REVIEW` (scope) plus the
  matching registration operation at the backing department;
- **self-approval denied** — the revision's submitter can never act on it ("its own
  submitter"), even with full authority or company-admin exemption;
- acceptance transitions the machine to `REGISTERED` with register state
  `ACTIVE_ENTRY` and emits reviewer/submitter notifications through the per-user
  delivery infrastructure with minimal payloads.

Notifications re-validate access at delivery time: a recipient who lost machine access
between the event and delivery receives nothing.

```
POST /api/v1/machines/:id/cancel           { "expectedVersion": 2, "reason": "duplicate entry" }
POST /api/v1/machines/:id/register-state   { "expectedVersion": 8, "registerState": "DEACTIVATED_ENTRY", "reason": "off-hired" }
```

Cancellation rules: only non-registered machines can be cancelled; the machine code is
preserved permanently. Register deactivation/reactivation applies to registered machines
(`MACHINERY_ASSET_DEACTIVATE`/`ACTIVATE`) — it is a register-entry concern, never an
operational-availability signal.

---

## 7. Sensitive-evidence protection (all download paths)

Invoice/purchase/rental/deposit evidence of sensitive document types is protected on
**every** path:

1. machine detail/list serialization — tiered stripping (`ownership`, `purchase`,
   `rentalCost`);
2. submission history — same stripping applied to frozen snapshots;
3. machine-document metadata — sensitive types hidden without the operation;
4. preview/download endpoints — operation enforced;
5. **generic Document routes** — a download guard injected into the shared Document
   service detects machine-document links and requires the sensitive operation at the
   machine's backing department (or company-wide `MACHINERY_MACHINE_READ`).
   Document-scope access alone never suffices.

Example denial: a caller with `DOCUMENT_READ` at the machine's site but without
`MACHINERY_PURCHASE_DETAILS_VIEW` at the backing department receives
`403 sensitive machine evidence — operation MACHINERY_PURCHASE_DETAILS_VIEW at the
machine's backing department is required`.

---

## 8. QR identification

Opaque QR values (`mq_…`, 24 random bytes, base64url) — possession grants **no** access
or operational authorization; scan is an authenticated, authorized lookup.

```
POST /api/v1/machines/:id/qr              {}                              (issue — REGISTERED machines)
POST /api/v1/machines/scan                { "qrValue": "mq_…" }
GET  /api/v1/machines/:id/qr/print
POST /api/v1/machines/:id/qr/reissue      { "reason": "card damaged" }
POST /api/v1/machines/:id/qr/revoke       { "reason": "machine sold" }
```

- The scan value travels in the **request body**, never the URL path (URLs enter request
  logs); the Fastify logger redaction list includes the QR body paths.
- Exactly one ACTIVE card per machine (partial unique index); reissue revokes the old
  card first, then links `replacedByCardId`.
- Scan of a revoked value is rejected. Scan returns the serialized machine with the
  same sensitive-stripping rules — never more than the caller could see via detail.
- Scan/print on deactivated registered machines still resolves (identification is the
  point); cancelled machines reject issuance and scan.

Print payload — **client-renderable data, not a printable label file**: the API returns
the raw fields and the client (web or mobile) renders the label/QR image. No server-side
PDF or image is produced in this milestone.

Print payload:

```json
{ "machineId": "…", "code": "MCH-00001", "name": "CAT 320 Excavator", "qrValue": "mq_…", "issuedAt": "…" }
```

---

## 9. PI/PD review example

A PI whose project covers the machine's site holds leadership-inheritable operations
inside their boundary: `MACHINERY_ASSET_VIEW`, `MACHINERY_REGISTRATION_REVIEW`,
`MACHINERY_REGISTRATION_RETURN` — they can inspect, start review, and return for
correction. Acceptance (`MACHINERY_REGISTRATION_ACCEPT`, deliberately not leadership-inheritable)
reaches a PI/PD only through an **explicit scoped operation grant** — never automatically:

```
PATCH /api/v1/employees/:employeeId/operations/MACHINERY_REGISTRATION_ACCEPT
{ "status": "ACTIVE", "departmentId": "<machinery-dept-uuid>" }
```

The grant must be written by an administrator holding `OPERATION_EMPLOYEE_ASSIGN` at
company scope, or — with the company's `operationManage` delegation switch enabled — by
an in-boundary scoped holder. The target employee must be covered for that department
(membership or leadership coverage of its project); the write is fully audited. The
grant is effective at exactly that department: a PI granted acceptance at site A's
machinery department cannot accept site B machines. Disabling the operation
(`INACTIVE` scoped or global) blocks acceptance immediately, and self-acceptance is
always prohibited — the revision's submitter can never accept it, whatever their
authority. Grants persist until explicitly revoked; they do not derive from ongoing
placement. Review-start and return remain available through leadership inheritance
(`MACHINERY_REGISTRATION_REVIEW`/`RETURN` are inheritable), so the ordinary PI/PD
correction loop needs no grants — only acceptance does. Sensitive financial fields stay
stripped for leadership readers unless separately granted. A PI outside the machine's
project/site boundary cannot see the machine at all.

---

## 10. Errors

Domain errors use the shared envelope. Notable machine-onboarding cases:

| Status | When |
|---|---|
| 400 validation | contradictory ownership groups, future `receivedAt`, tank data on tank-less category, non-decimal money strings |
| 403 | missing API permission/operation, self-approval, sensitive-evidence denial, disabled operation at backing department |
| 404 | cross-tenant or out-of-scope ids (indistinguishable from absent) |
| 409 | version conflicts (`expectedVersion`), idempotency-key payload divergence, identity collision, invalid status transition, frozen registered machine |

Concurrency: all mutations run in transactions with optimistic version guards; domain
events, audit rows, and notification outbox entries are written atomically with the
state change. Duplicate registration and contradictory review outcomes are structurally
prevented (status transition guards + unique indexes).
