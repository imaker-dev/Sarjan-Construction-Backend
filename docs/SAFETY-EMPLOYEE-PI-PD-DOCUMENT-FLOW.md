# Safety document API — Employee upload + PI/PD check

## 1. Purpose

The complete document path: a Safety department employee uploads evidence
files, sees their own uploads, and PI/PD sees and checks those documents.
Record-level review contracts are covered in
`docs/PI-PD-SAFETY-DOCUMENT-REVIEW-API.md`.

**Documentation deliverable, not an implementation.** Contracts verified
against `src/modules/organization/routes.ts`,
`src/modules/document/media-routes.ts`, `src/modules/document/sniff.ts`,
`src/modules/employee/routes.ts`. Replace every example UUID/date with real
values.

## 2. Endpoint map

| Actor | Method and path under `/api/v1` | Purpose |
|---|---|---|
| Employee | `POST /org/sites/{siteId}/documents/upload` | Upload file + named site-register entry |
| Employee | `POST /media/upload?siteId={siteId}` | Upload file only, get `documentId` + signed URL |
| Employee | `POST /me/documents/upload` | Upload own employee document (own-only store) |
| Employee | `GET /me/documents` | **Own-only** list of own employee documents |
| Employee | `GET /me/documents/{docId}/download` | Download own employee document |
| Employee / PI/PD | `GET /org/sites/{siteId}/documents` | Site register list (all site uploads, not own-only) |
| Employee / PI/PD | `GET /org/sites/{siteId}/documents/{linkId}/download` | Download a register file |
| PI/PD | `GET /safety/records?status=SUBMITTED` | Review queue — see what was submitted |
| PI/PD | `GET /safety/records/{recordId}` | Record detail + `documentIds` |
| PI/PD | `GET /safety/records/{recordId}/documents/{documentId}` | Open the uploaded evidence file |
| PI/PD | `POST /safety/records/{recordId}/acknowledge` | Mark UNDER_REVIEW |
| PI/PD | `POST /safety/records/{recordId}/return` | Send back for correction (reason required) |
| PI/PD | `POST /safety/records/{recordId}/accept` | Accept the submission |
| PI/PD | `POST /safety/records/{recordId}/assign-action` | Assign corrective action owner |

## 3. Auth, scope and file limits

```http
Authorization: Bearer <actor-token>
x-company-id: <company-uuid>
Content-Type: multipart/form-data   (uploads — let the client generate the boundary)
Content-Type: application/json      (review actions)
```

- Upload permission: `DOCUMENT_UPLOAD` on the site scope; register/media read:
  `DOCUMENT_READ` on the site scope. `/me/documents` needs **no extra
  permission** — it is strictly own-only (self-check in the service).
- Allowed content (verified by **magic bytes**, not the declared MIME):
  `image/png`, `image/jpeg`, `image/webp`, `image/gif`, `application/pdf`.
- Max file size: **10 MB**. Uploads auto-approve (`status: AVAILABLE`).

Example IDs:

- companyId: `00000001-2222-4222-8222-222222222222`
- siteId: `00000002-2222-4222-8222-222222222222`
- recordId: `00000008-2222-4222-8222-222222222222`
- documentId: `00000011-2222-4222-8222-222222222222`
- linkId (register row id): `00000030-2222-4222-8222-222222222222`

---

# PART A — Employee side

## 4. Upload options

### Option A — site-document upload (named register entry)

```http
POST /api/v1/org/sites/00000002-2222-4222-8222-222222222222/documents/upload
```

| Field | Required | Example |
|---|---|---|
| file | Yes | binary image/PDF |
| title | No — falls back to original filename | `Block A housekeeping — before review` |
| documentType | No, defaults `OTHER` | `OTHER` |
| documentNumber | No | `SITE-HK-001` |
| discipline | No | `SAFETY` |
| revision | No | `1` |
| issueDate | No | `2026-12-30` |
| linkStatus | No | `ISSUED` |

HTTP 201:

```json
{
  "id": "00000030-2222-4222-8222-222222222222",
  "companyId": "00000001-2222-4222-8222-222222222222",
  "siteId": "00000002-2222-4222-8222-222222222222",
  "documentId": "00000011-2222-4222-8222-222222222222",
  "documentType": "OTHER",
  "title": "Block A housekeeping — before review",
  "documentNumber": null,
  "discipline": null,
  "revision": null,
  "issueDate": null,
  "linkStatus": "ISSUED",
  "attachedByPrincipalId": "00000006-2222-4222-8222-222222222222",
  "metadata": null,
  "version": 0,
  "createdAt": "2026-12-30T03:50:00.000Z",
  "updatedAt": "2026-12-30T03:50:00.000Z",
  "fileName": "housekeeping-block-a.jpg",
  "contentType": "image/jpeg",
  "sizeBytes": 246810
}
```

Keep **`documentId`** for record attachment — the top-level `id` is the
register-link row (`linkId` for downloads). `fileName` always stays the
original filename even when `title` is set.

### Option B — media upload (file only + signed URL)

```http
POST /api/v1/media/upload?siteId=00000002-2222-4222-8222-222222222222
```

Multipart: `file` only. `siteId` may also arrive as a multipart field;
`projectId` may be sent instead (site wins if both). With neither, the
document is company-scoped. Still requires `DOCUMENT_UPLOAD` on that scope.

HTTP 201:

```json
{
  "documentId": "00000012-2222-4222-8222-222222222222",
  "url": "<server-returned-signed-media-url>",
  "fileName": "housekeeping-block-a-2.jpg",
  "contentType": "image/jpeg",
  "sizeBytes": 125000,
  "status": "AVAILABLE"
}
```

- `url` is a **signed link valid 7 days** — render it immediately or refetch.
- No register entry, no `title` — the file is identified by `documentId`.
- Re-download later via `GET /api/v1/media/{documentId}` (Bearer + company
  header, or the signed URL).

## 5. GET — see your own uploaded documents

### 5a. Own-only list (employee documents)

```http
GET /api/v1/me/documents
```

Optional query filters: `documentType` (`AADHAAR`…`OTHER`),
`verificationStatus` (`PENDING`/`VERIFIED`/`REJECTED`).

HTTP 200 — array of your own document links (shape follows the employee
document register):

```json
[
  {
    "id": "00000040-2222-4222-8222-222222222222",
    "employeeId": "00000005-2222-4222-8222-222222222222",
    "documentId": "00000013-2222-4222-8222-222222222222",
    "documentType": "PHOTO",
    "title": "My site induction photo",
    "verificationStatus": "VERIFIED",
    "fileName": "induction.jpg",
    "contentType": "image/jpeg",
    "sizeBytes": 90123,
    "createdAt": "2026-12-30T02:00:00.000Z"
  }
]
```

This is the only **strictly own-only** list — the service checks
`principalId → employee` self-access; another employee cannot read it and a
privileged reader needs `EMPLOYEE_READ`. Own upload + own download:

```http
POST /api/v1/me/documents/upload          (multipart: file, documentType, title, …)
GET  /api/v1/me/documents/{docId}/download
```

> Scope note: `/me/documents` lists the **employee-document** domain (IDs,
> certificates, photos attached to your employee record). It does not list
> files uploaded via Option A/B — see below.

### 5b. Site-register uploads — no own-only list

```http
GET /api/v1/org/sites/00000002-2222-4222-8222-222222222222/documents
```

Returns every register entry for the site (all uploaders) to any authorized
site reader — each entry carries `attachedByPrincipalId`, which the client can
highlight as "mine", but the server does not filter by it. An own-only view
of register uploads is a pending backend requirement, not a frontend filter.

### 5c. Media uploads — no list at all

Files from Option B are reachable individually via `GET /api/v1/media/{documentId}`
or their signed URL. There is no media list endpoint — keep the returned
`documentId`/`url` when uploading.

**Bottom line:** for guaranteed own-only listing today, use
`/me/documents` (Option C domain). Register uploads are shared site records;
media uploads are addressable but unlisted.

---

# PART B — PI/PD side (step by step)

PI/PD sees uploaded documents through two doors: the **site document
register** (everything uploaded to their site) and the **Safety review
queue** (records submitted for review with attached evidence). All PI/PD
access is boundary-scoped — they only see their authorized projects/sites.

## 6. PI/PD step 1 — list the site's uploaded documents

```http
GET /api/v1/org/sites/00000002-2222-4222-8222-222222222222/documents
```

No body. HTTP 200 — array of register entries (same shape as the §4 Option A
response): `id` (linkId), `documentId`, `title`, `documentType`,
`attachedByPrincipalId` (who uploaded), `fileName`, `contentType`,
`sizeBytes`, `createdAt`.

## 7. PI/PD step 2 — open / download a document

```http
GET /api/v1/org/sites/00000002-2222-4222-8222-222222222222/documents/00000030-2222-4222-8222-222222222222/download
```

Use the **linkId** (top-level `id`), not `documentId`. Optional query:
`disposition=inline` (view in browser) or `attachment` (default, download).

HTTP 200 — binary stream:

```http
Content-Type: image/jpeg
Content-Disposition: inline; filename="housekeeping-block-a.jpg"
```

## 8. PI/PD step 3 — review queue (submitted records)

```http
GET /api/v1/safety/records?siteId=00000002-2222-4222-8222-222222222222&status=SUBMITTED&limit=50
```

HTTP 200: `{ "items": [ {record…} ], "nextCursor": null }` — each item shows
`status`, `workDate`, `submittedByEmployeeId`, `latestSubmissionRevision`,
`version`. Use `status=UNDER_REVIEW` for acknowledged ones. Other filters:
`workDate`, `workDateFrom/To`, `recordTypeId`, `reportingDepartmentId`,
`actionAssigneeEmployeeId`, `cursor`, `limit` (1–100).

## 9. PI/PD step 4 — open record detail + evidence

```http
GET /api/v1/safety/records/00000008-2222-4222-8222-222222222222
```

HTTP 200 — the record row plus:

```json
{
  "status": "SUBMITTED",
  "version": 1,
  "latestSubmissionRevision": 1,
  "documentIds": [
    "00000011-2222-4222-8222-222222222222",
    "00000012-2222-4222-8222-222222222222"
  ]
}
```

Then open each uploaded file through the record-scoped route (audit-logged):

```http
GET /api/v1/safety/records/00000008-2222-4222-8222-222222222222/documents/00000011-2222-4222-8222-222222222222
```

HTTP 200 — binary (`Content-Type` follows the file; `Content-Disposition:
attachment`). Out-of-scope access returns a uniform `404` — existence does
not leak.

## 10. PI/PD step 5 — review actions (exact payloads)

All actions are version-checked: send the record's current `version` as
`expectedVersion`. A stale version returns `409` — re-GET the record first.

### 10a. Acknowledge — SUBMITTED → UNDER_REVIEW

```http
POST /api/v1/safety/records/00000008-2222-4222-8222-222222222222/acknowledge
```

```json
{
  "notes": "Checking the photographs against the site observations.",
  "expectedVersion": 1
}
```

`notes` optional, max 1000. Response: the record with
`status: "UNDER_REVIEW"`, `acknowledgedByPrincipalId`/`acknowledgedAt` set,
`version` incremented.

### 10b. Return for correction — → RETURNED

```http
POST /api/v1/safety/records/00000008-2222-4222-8222-222222222222/return
```

```json
{
  "reason": "Please replace the unclear Block A photograph.",
  "expectedVersion": 2
}
```

`reason` required, 1–1000 chars. Response: `status: "RETURNED"`,
`returnReason` set, `returnCount` incremented. The employee edits and
resubmits; the prior submission revision stays immutable.

### 10c. Assign corrective action (optional, pre-acceptance)

```http
POST /api/v1/safety/records/00000008-2222-4222-8222-222222222222/assign-action
```

```json
{
  "assigneeEmployeeId": "00000005-2222-4222-8222-222222222222",
  "note": "Correct the evidence for Block A.",
  "expectedVersion": 2
}
```

`assigneeEmployeeId` required (must be ACTIVE + site-bound); `note` optional,
max 1000. Sets `actionAssigneeEmployeeId`/`actionAssignedAt` — does not
itself close or accept.

### 10d. Accept — → ACCEPTED (terminal)

```http
POST /api/v1/safety/records/00000008-2222-4222-8222-222222222222/accept
```

```json
{
  "notes": "Evidence checked; report accepted.",
  "expectedVersion": 5
}
```

`notes` optional, max 1000. Response: `status: "ACCEPTED"`,
`acceptedByPrincipalId`/`acceptedAt` set. Works from SUBMITTED or
UNDER_REVIEW — acknowledge is not mandatory first.

**Verification gate:** if the record type's published revision has
`requireSafetyVerification: true`, acceptance requires the
`SAFETY_RECORD_VERIFY` op — PI/PD leadership alone does not bypass it (they
can still acknowledge/return). Self-acceptance is blocked by separation of
duties.

## 11. Errors

| Condition | Handling |
|---|---|
| Missing Bearer / `x-company-id` | 401 — authenticate with tenant context |
| Missing upload/read permission on the scope | 403 `FORBIDDEN` — get scoped authority |
| Not multipart / no file | `MULTIPART_REQUIRED` / `FILE_REQUIRED` |
| Unsupported or sniffed-mismatch type | `INVALID_MEDIA_TYPE` |
| File over 10 MB | payload-too-large error |
| Out-of-scope record/document | uniform `404` — no existence leak |
| Stale `expectedVersion` | 409 — re-GET, then retry |
| Accept on `requireSafetyVerification` type without the op | 403 — needs `SAFETY_RECORD_VERIFY` |

Error envelope:

```json
{
  "error": {
    "code": "<actual-backend-error-code>",
    "message": "<actual-backend-message>",
    "requestId": "<server-request-id>"
  }
}
```

## 12. Privacy note and pending strict rule

- `/me/documents` is strictly own-only today.
- The site register and record evidence are scope-filtered, not own-only:
  register lists show every site upload; record visibility uses audience +
  leadership-boundary rules. The pending strict-ownership change (employee
  sees only own evidence; PI/PD only inside their boundary) is documented in
  the review guide — do not simulate it with client-side filtering.
- Downloads through `…/documents/{documentId}` are audit-logged; quarantined
  files take precedence over record visibility.

## 13. Source references

- `src/modules/organization/routes.ts` — `uploadRoute('SITE')`, register list/download
- `src/modules/document/media-routes.ts` — `/media/upload`, `/media/:id`
- `src/modules/document/sniff.ts` — magic-byte type allowlist
- `src/plugins/multipart.ts` — 10 MB limit
- `src/modules/employee/routes.ts` — `/me/documents` own-only surface
- `src/modules/safety/records/routes.ts` — review queue + actions
- `docs/PI-PD-SAFETY-DOCUMENT-REVIEW-API.md` — full review-side contract
