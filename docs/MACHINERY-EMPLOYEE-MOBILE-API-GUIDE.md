# Machinery Employee Mobile API — Step-by-Step Guide (Field App)

Complete sequential walkthrough of every API a **machinery-department
employee** uses from the mobile/field app: **claim account → login → profile
→ punch in/out → breaks → leave → machine onboarding (register, photos,
documents, submit) → QR scan → notifications.**

Audience: **mobile app (Flutter)** roles — machinery operators, mechanics,
site engineers, and other field staff holding a membership in a
MACHINERY-category department. Administration flows (department creation,
membership assignment, operation control, review decisions) are in
`docs/MACHINERY-ADMIN-API-GUIDE.md`.

There is **no machinery-specific login, attendance, or leave system** —
machinery employees use the same shared platform APIs as every other
employee. What makes them "machinery" is their department membership and the
operations it derives.

```
Base URL : http://localhost:3000/api/v1
Auth     : Authorization: Bearer <accessToken>
Tenant   : x-company-id: <company-uuid>     ← required on EVERY tenant call
```

Error envelope everywhere: `{ "error": { "code", "message", "requestId" } }`.
`401` missing/expired token · `403` permission/scope failure · `404` unknown
**or** invisible to you · `409` stale `expectedVersion` / illegal transition
· `422` validation failure.

---

## PHASE 1 — Account activation & login

### 1.1 — Verify the claim token (first time only)

The admin invites you (`POST /employees/:id/invite`); the claim link arrives
by email. Before setting a password, the app can validate the token:

```bash
GET /api/v1/auth/claim/verify?token=<claim-token>
```

```json
→ 200 { "valid": true, "companyName": "Acme Constructions", "loginId": "ramesh@example.com" }
```

Unauthenticated, rate-limited. No `x-company-id` needed for claim endpoints.

### 1.2 — Set your password (consume the claim)

```bash
POST /api/v1/auth/claim

{ "token": "<claim-token>", "password": "MyNewPass@123" }
```

```json
→ 200 { "status": "CLAIMED" }
```

The claim token is one-time. The base employee self-service role is assigned
by this shared path automatically.

### 1.3 — Login

```bash
POST /api/v1/auth/login
Content-Type: application/json

{ "loginId": "ramesh@example.com", "password": "MyNewPass@123" }
```

```json
→ 200
{
  "accessToken": "eyJhbGciOi…",
  "refreshToken": "eyJhbGciOi…",
  "tokenType": "Bearer",
  "expiresIn": 900,
  "user": { "id": "…", "loginId": "ramesh@example.com",
            "displayName": "Ramesh Kumar", "employeeCode": "MCH-001",
            "companyId": "…", "roles": ["EMPLOYEE"] }
}
```

If the account has MFA enabled the response is instead
`{ "mfaRequired": true, "mfaToken": "…" }` — complete it with
`POST /auth/mfa/verify` `{ "mfaToken": "…", "code": "123456" }`.

### 1.4 — Refresh, session, logout

```bash
POST /api/v1/auth/refresh       { "refreshToken": "eyJhbGciOi…" }
→ 200 { "accessToken": "…", "refreshToken": "…", "expiresIn": 900 }

POST /api/v1/auth/logout         # bearer — invalidates the current session
→ 200 { "status": "LOGGED_OUT" }

POST /api/v1/auth/change-password
{ "currentPassword": "MyNewPass@123", "newPassword": "NextPass@456" }
```

### 1.5 — Who am I / profile

```bash
GET /api/v1/auth/me
→ 200 { "id": "…", "displayName": "Ramesh Kumar", "roles": ["EMPLOYEE"],
        "permissions": [ …scope-bound keys… ], "operations": [ … ] }

GET /api/v1/profile
→ 200 { aggregated profile: identity + employee record + attendance/leave summary }
```

Use `/auth/me` after login to drive role-based UI — never hardcode
capabilities client-side.

---

## PHASE 2 — Attendance (punch in / breaks / punch out)

Prerequisite: the company has attendance policies configured and the site has
geofence coordinates. Your permission: `ATTENDANCE_RECORD` — every employee
role carries it; no manager authority is involved in self-punching.

### 2.1 — Punch in (morning)

```bash
POST /api/v1/attendance/punch-in

{ "siteId": "7c0e8400-…",
  "latitude": 25.5941,
  "longitude": 85.1376,
  "source": "MOBILE_SELF",
  "remarks": "Gate A entry" }
```

```json
→ 201
{
  "id": "sess-…",
  "employeeId": "b3d9f000-…",
  "siteId": "7c0e8400-…",
  "policyId": "pol-…",
  "businessDate": "2027-02-10",
  "status": "IN_PROGRESS",
  "source": "MOBILE_SELF",
  "punchInAt": "2027-02-10T08:05:12.340Z",
  "punchInLat": "25.5941000",
  "punchInLng": "85.1376000",
  "punchInDistanceM": 42,
  "punchInWithinGeofence": true,
  "punchOutAt": null,
  "isFlagged": false,
  "breaks": [],
  "version": 0
}
```

Rules the app must know:

- Exactly one of `siteId`/`headOfficeId` — field staff use `siteId`.
- `latitude`/`longitude` are **required**; outside the geofence the punch is
  rejected or flagged per policy — never silently accepted.
- `employeeId` omitted means yourself. Passing anyone else's id requires
  `ATTENDANCE_MANAGE` — the app should never send it for self-punch.
- One `IN_PROGRESS` session per employee — a second punch-in while already
  punched in is rejected.
- If the policy gates on the safety Toolbox Talk (`requireTvtGate`), punch-in
  may be blocked or flagged until the day's TVT attendance is recorded.

### 2.2 — Am I punched in right now?

```bash
GET /api/v1/attendance/sessions/active?employeeId=b3d9f000-…
```

```json
→ 200
{ "id": "sess-…", "status": "IN_PROGRESS", "punchInAt": "2027-02-10T08:05:12.340Z",
  "businessDate": "2027-02-10", … }
```

`200` with the session, or empty/null when not punched in — use this to drive
the punch button state. The response is enriched with delay clock-in timing
and the expected clock-out time for proper working hours.

### 2.3 — Breaks (only when the policy uses dynamic breaks)

```bash
POST /api/v1/attendance/breaks/start
{ "sessionId": "sess-…", "breakType": "LUNCH", "latitude": 25.5941, "longitude": 85.1376 }
→ 201 { "id": "brk-…", "startedAt": "2027-02-10T13:00:00.000Z" }

POST /api/v1/attendance/breaks/end
{ "breakId": "brk-…", "latitude": 25.5941, "longitude": 85.1376 }
→ 200 { "id": "brk-…", "endedAt": "2027-02-10T13:45:00.000Z", "durationMins": 45 }
```

### 2.4 — Punch out (evening)

```bash
POST /api/v1/attendance/punch-out

{ "siteId": "7c0e8400-…",
  "latitude": 25.5945,
  "longitude": 85.138,
  "remarks": "End of shift" }
```

```json
→ 200
{
  "id": "sess-…",
  "status": "COMPLETED",
  "punchOutAt": "2027-02-10T17:35:20.000Z",
  "punchOutDistanceM": 55,
  "punchOutWithinGeofence": true,
  "grossDurationMins": 570,
  "breakDurationMins": 45,
  "netDurationMins": 525,
  "presentUnits": "1.0",
  "overtimePUnits": "0.0",
  "totalPUnits": "1.0",
  "overtimeHours": "0.50",
  "isFlagged": false,
  "version": 1
}
```

Any open break is auto-closed. A geofence breach at punch-out is **recorded
and flagged, never rejected** — the units are still computed. The session is
identified by your active session automatically; `sessionId` is optional for
self-punch.

### 2.5 — History & corrections

```bash
GET /api/v1/attendance/sessions?employeeId=b3d9f000-…&from=2027-02-01&to=2027-02-28&cursor=…
→ 200 { "items": [ …sessions… ], "nextCursor": "…" }

GET /api/v1/attendance/daily-summary?employeeId=b3d9f000-…&month=2027-02
```

There is **no employee self-service correction-request API** — a missed or
wrong punch is fixed by a manager (`regularize`). The app should surface the
"contact your supervisor" path, never a hidden edit.

---

## PHASE 3 — Leave

### 3.1 — Check balances

```bash
GET /api/v1/leave/balances?leaveType=CASUAL&year=2027      # no employeeId → your own rows
```

```json
→ 200 [ { "leaveType": "CASUAL", "allocatedDays": "12", "carriedOverDays": "0",
          "usedDays": "4", "pendingDays": "0" } ]
```

`available = allocated + carriedOver − used − pending`.

### 3.2 — Apply

```bash
POST /api/v1/leave/requests

{ "leaveType": "CASUAL",
  "startDate": "2027-02-14",
  "endDate": "2027-02-15",
  "reason": "Family function" }
```

```json
→ 201 { "id": "lr-…", "status": "PENDING", "totalDays": "2", "version": 0 }
```

`leaveType` ∈ `CASUAL | SICK | PRIVILEGE | COMP_OFF | LOSS_OF_PAY | SPECIAL`;
`reason` minimum 3 characters. Optional: `isHalfDay` + `halfDayPortion`
(`FIRST_HALF | SECOND_HALF`), `documentId` for medical evidence.
Submission validates the window against your resolved policy and reserves the
balance as `pending`. `409 LEAVE_PERIOD_BOUNDARY` means the request crosses a
policy boundary — split it.

### 3.3 — Track, cancel, resubmit

```bash
GET  /api/v1/leave/requests?employeeId=b3d9f000-…          # own requests
GET  /api/v1/leave/requests/lr-…

POST /api/v1/leave/requests/lr-…/cancel
{ "reason": "Plans changed", "expectedVersion": 0 }
→ 200 { "status": "CANCELLED" }        # pending released / approved refunded

# when the reviewer RETURNS the request for correction:
POST /api/v1/leave/requests/lr-…/resubmit
{ "startDate": "2027-02-15", "endDate": "2027-02-15", "expectedVersion": 1 }
→ 200 { "status": "PENDING" }
```

Lifecycle: `PENDING → APPROVED | REJECTED | RETURNED`; cancellation from
`PENDING`/`RETURNED`/`APPROVED`. Notification arrives on every decision —
bodies carry type and dates only, never your reason text.

---

## PHASE 4 — Machine onboarding (field registration)

The full contract is `docs/MACHINE-ONBOARDING-API.md`; this is the field
workflow. Your authority: `MACHINERY_MACHINE_CREATE` at the site scope **plus
the effective `MACHINERY_ASSET_REGISTER` operation** at the backing machinery
department — both layers enforced, always.

### 4.1 — Create the registration draft

Only the minimum identity is required up front — ownership type, backing
department, site, category, name. The permanent machine code is allocated
transactionally **at draft creation** (`MCH-00001` — non-gapless, survives
cancellation).

```bash
POST /api/v1/machines

{ "idempotencyKey": "mob-2027-02-10-000481",
  "departmentId": "9f1ce2b0-…",
  "siteId": "7c0e8400-…",
  "categoryId": "cat-…",
  "ownershipType": "COMPANY_OWNED",
  "name": "CAT 320 Excavator",
  "manufacturer": "Caterpillar",
  "model": "320D",
  "manufacturingYear": 2019,
  "serialNumber": "CAT0320DKXH12345",
  "energyType": "DIESEL",
  "hasHourMeter": true,
  "initialHourMeterReading": "1250.5",
  "readingAt": "2027-01-30T06:30:00.000Z",
  "tankCapacityLitres": "410",
  "receivedAt": "2027-01-28",
  "receiptSource": "PURCHASE",
  "initialCondition": "GOOD",
  "owned": { "purchaseDate": "2027-01-20", "supplierId": "prov-…",
             "invoiceNumber": "INV-2027-001",
             "purchaseAmount": "8500000.00", "purchaseCurrency": "INR" } }
```

```json
→ 201
{ "machine": { "id": "m-…", "code": "MCH-00001", "status": "DRAFT",
               "version": 0, "ownershipType": "COMPANY_OWNED",
               "categoryVersionPinned": 1 } }
```

Key validations: exactly one ownership group (`owned`/`rented`/`provided`)
matching `ownershipType` — rented machines use the `rented` block
(`providerId`, rental terms), client/subcontractor-provided use `provided`;
`receivedAt` must not be in the future; monetary/reading values are decimal
strings with currency alongside amounts; `idempotencyKey` makes retries safe
— a retried submission replays the original result, never a duplicate
machine.

Edit while still draft: `PATCH /api/v1/machines/m-…` with
`{ …fields, "expectedVersion": 0 }`.

### 4.2 — Upload evidence (photos & documents)

Files move through the shared document service first — see
`docs/DOCUMENT-UPLOAD-API.md` for the upload contract. Only `AVAILABLE`
documents can attach; the server sniffs actual bytes (PNG/JPEG/PDF, ≤10 MB).

```bash
# 1. attach photos — server enforces image content-type, not client claims
POST /api/v1/machines/m-…/photos
{ "documentId": "doc-photo-1", "caption": "Left side", "sortOrder": 0 }
→ 201

POST /api/v1/machines/m-…/photos/<photoId>/primary       # choose the primary

# 2. attach typed documents
POST /api/v1/machines/m-…/documents
{ "documentId": "doc-inv-1",
  "documentTypeId": "<purchase-invoice-type-uuid>",
  "documentNumber": "INV-2027-001",
  "issueDate": "2027-01-20",
  "remarks": "Original tax invoice" }
→ 201
```

### 4.3 — Submit for review

```bash
POST /api/v1/machines/m-…/submit
{ "expectedVersion": 4 }
```

```json
→ 200 { "id": "m-…", "status": "SUBMITTED", "version": 5 }
```

Submission **freezes an immutable revision snapshot** — machine values,
ownership terms, pinned category descriptor, photo/document references.
Completeness is evaluated against the pinned category descriptor: missing
required photos/documents reject with an itemized list.

### 4.4 — Handle a return

The reviewer may return the submission (`RETURNED`) with a reason. Fix the
evidence (re-attach documents, edit fields), then:

```bash
POST /api/v1/machines/m-…/resubmit
{ "expectedVersion": 6 }
→ 200 { "status": "SUBMITTED", "version": 7 }   # a NEW immutable revision — earlier content never altered
```

Track progress and history:

```bash
GET /api/v1/machines/m-…                 # current state
GET /api/v1/machines/m-…/submissions     # every frozen revision
GET /api/v1/machines/m-…/events          # lifecycle event trail
```

### 4.5 — Scan a machine QR

Every registered machine carries an opaque QR. Scanning identifies the
machine — **QR possession alone grants no authority**: the response content
still depends on your `MACHINERY_MACHINE_READ` at the machine's site plus the
`MACHINERY_QR_SCAN` operation.

```bash
POST /api/v1/machines/scan
{ "qrValue": "<opaque-value-from-the-qr>" }
```

```json
→ 200 { "machine": { "id": "m-…", "code": "MCH-00001", "name": "CAT 320 Excavator",
                     "status": "REGISTERED", "siteId": "7c0e8400-…", … } }
```

The opaque value travels in the **body**, never a URL — it is redacted from
request logs. `404` when the value is unknown or the machine is outside your
read scope (uniform — no existence leak).

### 4.6 — Browse machines at your site

```bash
GET /api/v1/machines?siteId=7c0e8400-…&status=REGISTERED&cursor=…&limit=50
→ 200 { "items": [ … ], "nextCursor": "…" }

GET /api/v1/machines/lookup?code=MCH-00001        # quick code → id resolution
```

---

## PHASE 5 — Documents, notifications, misc

### 5.1 — Your own personnel documents

```bash
POST /api/v1/me/documents/upload         # multipart — your ID/medical/certificates
GET  /api/v1/me/documents
GET  /api/v1/me/documents/:docId/download
```

Personnel documents can never be attached as machine or safety evidence —
structural separation.

### 5.2 — Notifications

```bash
GET  /api/v1/notifications?cursor=…&limit=50
→ 200 { "items": [ { "id": "…", "kind": "MACHINE_SUBMISSION_RETURNED",
                     "title": "…", "createdAt": "…", "readAt": null } ],
        "nextCursor": "…" }

POST /api/v1/notifications/<id>/read
```

Real-time delivery: `GET /api/v1/notifications/stream` upgrades to a
WebSocket — native clients send the bearer token directly; browsers first
mint a single-use ticket via `POST /api/v1/notifications/ticket` and pass it
in `Sec-WebSocket-Protocol`. Notifications re-validate access at delivery:
losing machine access between event and delivery means nothing is delivered.

### 5.3 — What you cannot do (by design)

- Punch for anyone else, correct punches, or review leave — manager authority
  (`ATTENDANCE_MANAGE`/`LEAVE_APPROVE`) is never part of the employee role.
- Review/accept machine submissions you filed — self-approval is denied
  absolutely, even if you hold review authority.
- Restore your own disabled operations (`403 SELF_OPERATION_MUTATION`).
- See machines or departments outside your authorized scopes — probing yields
  uniform `404`, never a hint.

---

## Error codes quick reference (mobile-relevant)

| Code | When |
| --- | --- |
| `401 UNAUTHORIZED` | missing/expired token — refresh or re-login |
| `403 ACCESS_DENIED` | the site/machine/department is outside your authority |
| `403 OPERATION_NOT_ASSIGNED` | the machinery operation (e.g. `MACHINERY_ASSET_REGISTER`) was disabled for you at that department — contact your PI |
| `404` | unknown **or** invisible — uniform, no existence leak |
| `409 VERSION_CONFLICT` | stale `expectedVersion` — re-read the entity and retry |
| `409 LEAVE_PERIOD_BOUNDARY` | leave crosses a policy boundary — split the request |
| `422` | validation failure — the message names the field |

## Related references

- `docs/MACHINERY-ADMIN-API-GUIDE.md` — the admin-panel counterpart
- `docs/MACHINE-ONBOARDING-API.md` — full machine register contract (all ownership kinds, legacy assets, duplicate handling, sensitive-evidence protection)
- `docs/ATTENDANCE-API.md` — policies, kiosk modes, TVT gating, site registers
- `docs/LEAVE-API.md` — policy resolution, accrual modes, allocation
- `docs/DOCUMENT-UPLOAD-API.md` — upload constraints, scopes, streaming rules
- `docs/NOTIFICATIONS-REALTIME.md` — WebSocket protocol details
