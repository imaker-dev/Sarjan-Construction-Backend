# Labour Registration — Step-by-Step API Guide

End-to-end walkthrough for registering a construction worker (direct/individual
or contractor/subcontractor labour), issuing the Labour ID card, and verifying
it by QR scan. For the full field-level reference see `LABOUR-API.md`.

All examples use placeholder UUIDs and fake worker details — never real PII.

**Every request** carries both headers:

```
Authorization: Bearer <access-token>
x-company-id: 11111111-1111-4111-8111-111111111111
Content-Type: application/json
```

Base path: `/api/v1`. IDs used throughout the examples:

| Placeholder         | Meaning                                  |
| ------------------- | ---------------------------------------- |
| `cmp-…`             | company id (goes in `x-company-id`)      |
| `ste-A…` / `ste-B…` | site A / site B ids                      |
| `dpt-A1…`           | site-A department id (scope type `SITE`) |
| `ctr-01…`           | contractor row id                        |
| `sub-07…`           | subcontractor row id                     |
| `emp-42…`           | worker's `Employee` id                   |
| `eng-77…`           | engagement id                            |

---

## Step 0 — Prerequisites (once, admin side)

The actor performing registration must hold these **operations** (granted via
the existing operation-assignment API; company owners bypass operation checks):

| Operation                  | Needed for                                                  |
| -------------------------- | ----------------------------------------------------------- |
| `LABOUR_RECORD_CREATE`     | registration + returning-worker lookup                      |
| `LABOUR_CONTRACTOR_LINK`   | CONTRACTOR / SUBCONTRACTOR sources                          |
| `LABOUR_CONTRACTOR_MANAGE` | contractor registry writes (company/head-office scope only) |
| `LABOUR_CARD_ISSUE`        | card issue/reissue/revoke                                   |
| `LABOUR_QR_SCAN`           | scanning                                                    |
| `LABOUR_PROJECT_ASSIGN`    | transfers and site exits                                    |

The site must have an **ACTIVE site-scoped department** in one of the labour
categories (`OPERATIONS`, `CUSTOM`, `SITE_ENGINEERING`, `MACHINERY`) — the
PI/PD can create one through the safety-department APIs when `deptManage`
delegation is on, otherwise the company admin does it.

---

## Step 1 — (Contractor path only) Register the contractor

Skip this step for `INDIVIDUAL` (direct-hire) workers.

```bash
POST /api/v1/labour-contractors
```

```json
{
  "code": "CTR-01",
  "name": "Doe Civil Works Ltd.",
  "type": "CONTRACTOR",
  "workOrderRef": "WO-2026-114",
  "contactName": "Suresh Doe",
  "contactPhone": "+91 98000 11111"
}
```

`→ 201`

```json
{
  "id": "ctr-01ab-…",
  "companyId": "cmp-…",
  "code": "CTR-01",
  "name": "Doe Civil Works Ltd.",
  "type": "CONTRACTOR",
  "status": "ACTIVE",
  "parentContractorId": null,
  "workOrderRef": "WO-2026-114",
  "version": 0
}
```

For a subcontractor team, reference the ACTIVE parent contractor:

```json
{
  "code": "SUB-07",
  "name": "Rebar Team 7",
  "type": "SUBCONTRACTOR",
  "parentContractorId": "ctr-01ab-…"
}
```

Errors: `422 LABOUR_VALIDATION_ERROR` when the parent is missing, INACTIVE, or
not a `CONTRACTOR`; `409 LABOUR_DUPLICATE_ERROR` on duplicate `code`.

---

## Step 2 — Check whether the worker already exists (returning-worker lookup)

Privacy-preserving **exact match** on display name and/or phone — substring
search is intentionally unsupported here, and nothing is auto-merged.

```bash
GET /api/v1/labours/lookup?displayName=Ramesh%20Kumar&contactPhone=%2B919000012345
```

`→ 200` — a JSON array of up to 20 candidates:

```json
[
  {
    "employeeId": "emp-42cd-…",
    "labourId": "LAB-00037",
    "displayName": "Ramesh Kumar",
    "maskedPhone": "+91 9••••12345",
    "employeeStatus": "ACTIVE",
    "currentSiteIds": ["ste-A9f0-…"],
    "activeEngagementCount": 1
  }
]
```

Decide:

- **No match** → register fresh in step 3 (no `employeeId`).
- **Match, same person** → reuse the identity: pass `employeeId` in step 3.
  The worker keeps their Labour ID and the card survives re-onboarding.
- **Uncertain** → treat as a different person. Never merge.

---

## Step 3 — Register the labour

```bash
POST /api/v1/labours
```

`idempotencyKey` is **required** — generate one UUID per registration attempt
and reuse it across retries; a replay returns the stored outcome with no
duplicate side-effects.

### 3a. Fresh direct-hire (INDIVIDUAL)

```json
{
  "siteId": "ste-A9f0-…",
  "departmentId": "dpt-A1bc-…",
  "source": "INDIVIDUAL",
  "displayName": "Ramesh Kumar",
  "engagementType": "DIRECT_EMPLOYEE",
  "skillCategory": "SKILLED",
  "skillLevel": "Sr",
  "tradeCategory": "Masonry",
  "jobRole": "Senior Mason",
  "joiningDate": "2026-12-03",
  "contactPhone": "+91 90000 12345",
  "emergencyContactName": "Sita Kumar",
  "emergencyContactPhone": "+91 90000 54321",
  "profile": {
    "dateOfBirth": "1989-04-17",
    "gender": "MALE",
    "bloodGroup": "B+",
    "currentAddress": "Camp 2, Site A"
  },
  "idempotencyKey": "9f1c2a-…-client-uuid"
}
```

`contractorId` **must be absent** for `INDIVIDUAL`.

### 3b. Fresh contractor worker

Same payload plus `"source": "CONTRACTOR"` and
`"contractorId": "ctr-01ab-…"` (actor needs `LABOUR_CONTRACTOR_LINK`; the
contractor must be ACTIVE). For subcontractor labour use
`"source": "SUBCONTRACTOR"` with the subcontractor row id whose parent
contractor is also ACTIVE.

### 3c. Returning worker (reuse identity)

```json
{
  "siteId": "ste-B7d2-…",
  "departmentId": "dpt-B1ef-…",
  "source": "CONTRACTOR",
  "contractorId": "ctr-01ab-…",
  "employeeId": "emp-42cd-…",
  "joiningDate": "2026-12-03",
  "idempotencyKey": "aa77bb-…-client-uuid"
}
```

Optional contact fields patch the reused employee record (optimistic
concurrency applies). The previous engagement must already be ended — use the
transfer flow (step 7) to move an active worker.

### Response `→ 201` (all variants)

```json
{
  "employee": {
    "id": "emp-42cd-…",
    "employeeCode": "LAB-00037",
    "displayName": "Ramesh Kumar"
  },
  "engagement": {
    "id": "eng-77ab-…",
    "status": "ACTIVE",
    "siteId": "ste-A9f0-…",
    "projectId": "prj-01-…",
    "departmentId": "dpt-A1bc-…",
    "source": "INDIVIDUAL",
    "skillCategory": "SKILLED",
    "joiningDate": "2026-12-03T00:00:00.000Z",
    "version": 0
  },
  "card": { "id": "crd-55xy-…", "cardSerialNo": "LAB-00037", "status": "ACTIVE" },
  "membershipCreated": true,
  "reusedEmployee": false
}
```

What the server did atomically in one transaction: created (or reused) the
company-wide `Employee`, allocated the Labour ID serial, created the ACTIVE
engagement, created the primary department membership, upserted the safety
profile, and **auto-issued the ACTIVE labour card** with an opaque QR value.

Common errors:

| Status / code                     | Cause                                                                                                 |
| --------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `403 OPERATION_NOT_ASSIGNED`      | missing `LABOUR_RECORD_CREATE` / `LABOUR_CONTRACTOR_LINK`                                             |
| `403 ACCESS_DENIED`               | target site outside the actor's project/site boundary                                                 |
| `404 LabourEntityNotFound`        | site, department, contractor or `employeeId` not found in this company                                |
| `409 LABOUR_DUPLICATE_ENGAGEMENT` | worker already ACTIVE at this site                                                                    |
| `409 LabourConflict`              | version conflict when patching a reused employee                                                      |
| `422 LABOUR_VALIDATION_ERROR`     | invalid source/contractor combination, exited-worker re-registration, wrong department category, etc. |

---

## Step 4 — Verify the card state

```bash
GET /api/v1/labours/emp-42cd-…/card
```

`→ 200`

```json
{
  "id": "crd-55xy-…",
  "cardSerialNo": "LAB-00037",
  "status": "ACTIVE",
  "issuedAt": "2026-12-03T07:41:12.000Z",
  "version": 0
}
```

`cardSerialNo` is the stable, human-readable **Labour ID** printed on the card.

---

## Step 5 — Print the PDF card

```bash
GET /api/v1/labours/emp-42cd-…/card.pdf
GET /api/v1/labours/emp-42cd-…/card.pdf?includeContact=true&includeAddress=true
```

`→ 200` `application/pdf` — an A5 card with the worker's name, Labour ID, site,
skill, QR code and photo (when one is on file). The `includeContact` /
`includeAddress` flags are honoured **only** for actors holding
`LABOUR_SENSITIVE_VIEW`; a default print never leaks phone or address. The QR
payload is an opaque random value — it is not a credential and raw QR text is
never printed or audited.

---

## Step 6 — Verify with a QR scan (gate flow)

```bash
POST /api/v1/labour/scan
```

```json
{ "qrValue": "opaque-value-decoded-from-the-qr" }
```

`→ 200`

```json
{
  "denied": false,
  "labourId": "LAB-00037",
  "employeeId": "emp-42cd-…",
  "displayName": "Ramesh Kumar",
  "employeeStatus": "ACTIVE",
  "engagementStatus": "ACTIVE",
  "skillCategory": "SKILLED",
  "skillLevel": "Sr",
  "tradeCategory": "Masonry",
  "jobRole": "Senior Mason",
  "fitnessStatus": null,
  "fitnessUntil": null,
  "site": { "id": "ste-A9f0-…", "code": "SITE-A", "name": "Site A" },
  "projectId": "prj-01-…",
  "contractor": null,
  "photoDocumentId": "doc-91zx-…",
  "allowedActions": ["VIEW", "MARK_ATTENDANCE"]
}
```

Unknown, revoked, cross-company or out-of-scope values all return the same
opaque `404` — the scan never reveals another tenant's records. Rate limit:
30 scans/minute per actor. `MARK_ATTENDANCE` in `allowedActions` is a hand-off
hint only — punches still go through the existing attendance endpoints.

---

## Step 7 — Transfer the worker to another site

Ends the current engagement and creates the new one atomically (the old
department membership is closed, the new one opened, history preserved).

```bash
POST /api/v1/labours/emp-42cd-…/engagements
```

```json
{
  "siteId": "ste-B7d2-…",
  "departmentId": "dpt-B1ef-…",
  "source": "INDIVIDUAL",
  "joiningDate": "2026-12-10",
  "endCurrentEngagementId": "eng-77ab-…",
  "endReason": "TRANSFER",
  "idempotencyKey": "cc99dd-…-client-uuid"
}
```

`TRANSFER` requires a **different** site; a same-site contractor swap uses
`CONTRACTOR_CHANGE` instead (with the new `contractorId`). `→ 201` returns
`{ "engagement": {…new ACTIVE row…}, "endedEngagement": {…old ENDED row…}, "membershipCreated": true }`.

---

## Step 8 — End an engagement (site exit)

```bash
POST /api/v1/labours/emp-42cd-…/engagements/eng-77ab-…/end
```

```json
{ "note": "Work complete at Site B", "expectedVersion": 1 }
```

`→ 200` — the engagement becomes `ENDED`, site department memberships are
closed, the card is auto-revoked (it can be reissued on re-onboarding), and a
permanent exit marker is written for the site. A later re-registration attempt
at the **same** site is rejected (`422`) — exits are deliberate.

---

## Step 9 — Re-onboard after an exit

Same as step 3c: `POST /api/v1/labours` with the existing `employeeId` (at a
different site, or after the exit is reviewed). The Labour ID
(`LAB-00037`) is reused — the worker keeps one stable identity across
engagements — and a fresh ACTIVE card is minted with a new opaque QR value.

---

## Step 10 — Correct profile details

```bash
PATCH /api/v1/labours/emp-42cd-…
```

```json
{
  "contactPhone": "+91 90000 99999",
  "profile": { "currentAddress": "Camp 4, Site B" },
  "expectedVersion": 2
}
```

Restricted fields (`profile`, emergency contacts) additionally require
`LABOUR_SENSITIVE_VIEW`. Version conflict → `409 LabourConflict` — re-read and
retry.

## Step 11 — Card reissue / revoke

```bash
POST /api/v1/labours/emp-42cd-…/card            # reissue — same Labour ID, new QR
{ "reason": "card damaged" }

POST /api/v1/labours/emp-42cd-…/card/revoke     # revoke — ONLINE-ONLY, safety-critical
{ "reason": "card lost", "expectedVersion": 1 }
```

Revocation takes effect on the very next scan — it is never cached or queued.

---

## Quick reference — the minimal happy path

```
1. POST /labour-contractors                      (contractor path only)
2. GET  /labours/lookup?displayName=…            (avoid duplicates)
3. POST /labours            + idempotencyKey     (creates employee + engagement + card)
4. GET  /labours/{id}/card.pdf                   (print)
5. POST /labour/scan        { qrValue }          (verify at the gate)
```
