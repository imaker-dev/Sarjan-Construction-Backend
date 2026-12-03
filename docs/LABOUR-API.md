# Labour Module — Phase 1 API Guide

Phase 1 covers the **Safety Department labour flow**: register a worker as an
individual/direct hire or linked to a contractor/subcontractor, create or
reuse the company-wide `Employee` identity, record a site engagement and the
required department membership, mint a stable Labour ID, print a PDF labour
card with a QR code, and scan that QR inside an authorized site/project
boundary for safe worker details.

Attendance itself stays in the **existing** attendance endpoints — the labour
module only hands off `MARK_ATTENDANCE` as an allowed action; it never
creates punch records. Medical records, bank details and government-ID
verification are out of scope for Phase 1.

All examples use placeholder UUIDs and fake worker details — never real PII.
Every request is `Authorization: Bearer <token>` + `x-company-id: <uuid>`.

## 0. Authorization model (three separate layers)

1. **API permission** — the route requires an authenticated tenant caller.
2. **Operation assignment** — the actor's `Employee` must hold the matching
   `LABOUR_*` / `EMPLOYEE_*` operation, granted by an authorized caller via
   the existing operation-assignment API. Company owners bypass operation
   checks (existing behavior).
3. **Record boundary** — non-owner actors only see/mutate workers whose
   engagement site is inside their PI/PD project assignment **or** their own
   department scopes. A company-scoped grant of `LABOUR_SENSITIVE_VIEW`
   widens _which fields_ are visible, never _which workers_.

| Operation                  | Gates                                           | Scope targets                       |
| -------------------------- | ----------------------------------------------- | ----------------------------------- |
| `LABOUR_RECORD_CREATE`     | `POST /labours`, lookup                         | COMPANY, HEAD_OFFICE, PROJECT, SITE |
| `LABOUR_CONTRACTOR_LINK`   | contractor/subcontractor sources                | same                                |
| `LABOUR_PROJECT_ASSIGN`    | new engagement, site exit                       | same                                |
| `LABOUR_CONTRACTOR_MANAGE` | contractor registry writes                      | COMPANY, HEAD_OFFICE only           |
| `LABOUR_CARD_ISSUE`        | card issue/reissue/revoke                       | COMPANY..SITE                       |
| `LABOUR_QR_SCAN`           | `POST /labour/scan`                             | COMPANY..SITE                       |
| `LABOUR_SENSITIVE_VIEW`    | restricted profile fields, card print flags     | COMPANY..SITE                       |
| `LABOUR_ATTENDANCE_MARK`   | adds `MARK_ATTENDANCE` to scan `allowedActions` | COMPANY..SITE                       |
| `EMPLOYEE_DIRECTORY_VIEW`  | list/detail/card state                          | existing key                        |
| `EMPLOYEE_PROFILE_UPDATE`  | `PATCH /labours/{id}`                           | existing key                        |

## 1. Contractor registry (company-administered)

`Contractor` rows are company-scoped. `SUBCONTRACTOR` rows must reference a
same-company `CONTRACTOR` parent. Workers can only be linked to `ACTIVE`
rows.

```bash
POST /api/v1/labour-contractors            # op: LABOUR_CONTRACTOR_MANAGE
{ "code": "ctr-01", "name": "Doe Civil Works Ltd.",
  "type": "CONTRACTOR", "workOrderRef": "WO-2026-114" }
→ 201 { "id": "a1…", "status": "ACTIVE", "version": 0, … }

POST /api/v1/labour-contractors
{ "code": "sub-07", "name": "Rebar Team 7",
  "type": "SUBCONTRACTOR", "parentContractorId": "a1…" }
→ 422 { "error": { "code": "LABOUR_VALIDATION_ERROR", … } }   # parent missing/INACTIVE/wrong type

GET  /api/v1/labour-contractors?type=CONTRACTOR&status=ACTIVE&limit=20
GET  /api/v1/labour-contractors/a1…
PATCH /api/v1/labour-contractors/a1…       # optimistic: { "expectedVersion": 0, "status": "INACTIVE" }
```

## 2. Returning-worker lookup (never auto-merges)

```bash
GET /api/v1/labours/lookup?displayName=Rami
→ [ { "employeeId": "e7…", "labourId": "LAB-00012",
      "displayName": "Rami Doe", "maskedPhone": "••••4821",
      "employeeStatus": "ACTIVE", "currentSiteIds": ["s1…"],
      "activeEngagementCount": 1 } ]
```

Masked candidates only — a human decides reuse. Pass `employeeId` in the
registration body to re-onboard that identity; omit it to create a new one.
Two workers with the same name stay separate records — nothing merges
silently.

## 3. Registration — `POST /api/v1/labours`

One atomic transaction: employee create/reuse → department membership →
engagement → card. `idempotencyKey` is required; a retry with the same key
returns the stored engagement instead of duplicating it.

```bash
# INDIVIDUAL — contractorId must be absent
POST /api/v1/labours
{ "siteId": "s1…", "departmentId": "d9…", "source": "INDIVIDUAL",
  "displayName": "Rami Doe", "skillCategory": "SKILLED", "skillLevel": "L2",
  "tradeCategory": "Masonry", "jobRole": "Mason",
  "joiningDate": "2026-12-15", "contactPhone": "+972500000000",
  "idempotencyKey": "reg-2026-12-15-001" }

# CONTRACTOR — active CONTRACTOR row required (+ LABOUR_CONTRACTOR_LINK)
{ …, "source": "CONTRACTOR", "contractorId": "a1…" }

# SUBCONTRACTOR — active SUBCONTRACTOR whose parent CONTRACTOR is ACTIVE
{ …, "source": "SUBCONTRACTOR", "contractorId": "sub-07…" }

# Returning worker — reuse identity, keep Labour ID and card
{ …, "source": "INDIVIDUAL", "employeeId": "e7…" }
```

```json
→ 201 {
  "employee": { "id": "e7…", "employeeCode": "LAB-00012", "displayName": "Rami Doe" },
  "engagement": { "id": "g3…", "siteId": "s1…", "status": "ACTIVE",
                  "responsiblePiEmployeeId": "p2…", … },
  "card": { "id": "c4…", "cardSerialNo": "LAB-00012", "status": "ACTIVE" },
  "membershipCreated": true, "reusedEmployee": false }
```

Validation and privacy rules:

- `siteId` must be an ACTIVE site **inside the caller boundary**; company and
  project are derived server-side — never trusted from the body.
- `departmentId` must be an ACTIVE `SITE`-scoped department of that site in
  a labour category (`OPERATIONS`, `CUSTOM`, `SITE_ENGINEERING`,
  `MACHINERY`).
- `responsiblePiEmployeeId` is derived from the site's `PROJECT_INCHARGE`
  role assignment; it is never client-supplied.
- `profile` (`dateOfBirth`, `gender`, `bloodGroup`, `currentAddress`,
  `permanentAddress`) and `emergencyContact*` are **restricted fields** —
  submitting any of them requires `LABOUR_SENSITIVE_VIEW`.
- A duplicate ACTIVE engagement for the same worker+site → `409
LABOUR_DUPLICATE_ENGAGEMENT`.
- A permanent-exit marker covering the site → `409 LABOUR_CONFLICT`.

## 4. Directory, detail, profile patch

```bash
GET   /api/v1/labours?siteId=s1…&status=ACTIVE&limit=20      # safe fields, boundary-filtered
GET   /api/v1/labours/e7…                                    # detail
PATCH /api/v1/labours/e7…                                    # EMPLOYEE_PROFILE_UPDATE
      { "expectedVersion": 3, "displayName": "Rami Doe Sr." }
```

`GET /labours/{id}` returns safe fields always; without
`LABOUR_SENSITIVE_VIEW` the phone is masked (`••••4821`), `contactEmail` is
null, and the `sensitive` block is omitted entirely. With it, the block adds
`emergencyContact*`, `contactEmail`, and the `LabourProfile` row. Restricted
fields never appear in lists, scans, audit text, or card output.

## 5. Engagement lifecycle

```bash
GET  /api/v1/labours/e7…/engagements                          # history, paginated
POST /api/v1/labours/e7…/engagements                          # op: LABOUR_PROJECT_ASSIGN
     { "siteId": "s2…", "departmentId": "d4…", "source": "CONTRACTOR",
       "contractorId": "a2…", "joiningDate": "2026-12-20",
       "endCurrentEngagementId": "g3…", "endReason": "TRANSFER",
       "idempotencyKey": "mov-001" }
```

- `endCurrentEngagementId` closes the old engagement **in the same
  transaction** — `TRANSFER` (different site, old site membership ended) or
  `CONTRACTOR_CHANGE` (same site). History rows are never overwritten.
- Re-onboarding after exit: same call without `endCurrentEngagementId` —
  a new card is issued reusing the **previous Labour ID serial**.
- `POST /labours/{id}/engagements/{eid}/end` — site exit. Ends the site's
  memberships; the card is revoked **only** when it was the worker's last
  ACTIVE engagement. Employee identity and `Employee.status` stay untouched.

## 6. Labour ID and card lifecycle

- Labour ID = `cardSerialNo` (`LAB-00012`), allocated from a per-company
  transactional counter with a DB unique guard — stable across transfers,
  contractor changes, exits and re-onboarding.
- `qrValue` is a random opaque identifier, **not a credential** — it grants
  nothing without an authenticated, authorized scan. It is returned once at
  issuance for the operator, then never again (not in card state, detail,
  audit, or logs).
- `POST /labours/{id}/card` — issue or **reissue**: same serial, **rotated**
  QR, old card → `REPLACED` (linked via `replacedByCardId`). Reprinting uses
  the PDF route — it re-renders the current QR without rotating.
- `POST /labours/{id}/card/revoke` — `REVOKED`; scans fail afterwards.
- `GET /labours/{id}/card` — state only (serial, status, issuedAt, version).
- `GET /labours/{id}/card.pdf` — A5 printable card via PDFKit + QR.
  `?includeContact=true&includeAddress=true` are honoured **only** for
  `LABOUR_SENSITIVE_VIEW` holders; without the grant the flags are ignored
  and the card prints the safe allowlist (name, Labour ID, skill/trade/role,
  site, contractor, issue date, QR). Government ID, bank, medical and raw
  QR text are never printed. At most one ACTIVE card per employee — enforced
  by a partial unique index.

## 7. QR scan — `POST /api/v1/labour/scan`

```bash
POST /api/v1/labour/scan                     # op: LABOUR_QR_SCAN
                                             # rate-limited: 30/min per actor+IP → 429
{ "qrValue": "…opaque card identifier…" }
→ 200 { "labourId": "LAB-00012", "employeeId": "e7…",
        "displayName": "Rami Doe", "employeeStatus": "ACTIVE",
        "engagementStatus": "ACTIVE", "skillCategory": "SKILLED",
        "skillLevel": "L2", "tradeCategory": "Masonry", "jobRole": "Mason",
        "fitnessStatus": "FIT", "fitnessUntil": "2027-06-01",
        "site": { "id": "s1…", "code": "S-1", "name": "North Site" },
        "projectId": "p1…",
        "contractor": null, "photoDocumentId": "doc5…",
        "allowedActions": ["VIEW", "MARK_ATTENDANCE"] }
```

- Unknown, revoked/replaced, cross-tenant, no-engagement and out-of-scope
  all fail as the same `404` — the scan never reveals whether a card exists
  elsewhere. Every outcome is audited (`LABOUR_SCAN` / `LABOUR_SCAN_DENIED`);
  the raw QR value is **never** stored in audit metadata or logged.
- `MARK_ATTENDANCE` appears only with `LABOUR_ATTENDANCE_MARK` — it tells the
  client to use the existing attendance endpoints; scanning never punches.
- `fitnessStatus`/`fitnessUntil` is a minimal eligibility indicator set by a
  reviewer — no medical detail is collected or returned.
- `photoDocumentId` is a reference only — the image itself goes through the
  existing tenant/scope-checked document endpoints.

## 8. Error catalogue

`400` malformed body/params · `401` missing/invalid token · `403` missing
operation or out-of-boundary record · `404` entity not found in company
scope (also the opaque scan denial) · `409` `LABOUR_CONFLICT` (stale
version), `LABOUR_DUPLICATE_ENGAGEMENT`, `INVALID_LABOUR_TRANSITION`,
exit-marker block · `422` `LABOUR_VALIDATION_ERROR` (bad source/contractor/
department/site) · `429` scan rate-limit.
