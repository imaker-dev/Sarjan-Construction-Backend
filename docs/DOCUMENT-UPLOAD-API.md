# Document Upload API — step-by-step reference (PI / PD / Safety)

How files move through the platform: upload → scope → register link or
safety evidence → streaming. Audience: **PI/PD** (admin panel) and **Safety**
(mobile/field app). Every endpoint requires:

```http
Authorization: Bearer <accessToken>
x-company-id: <companyUuid>
```

`401` — missing/expired token or missing `x-company-id`.
`403` — permission/operation/scope/boundary failure.
`404` — unknown **or** invisible to the caller (uniform — nothing leaks).
`409` — stale `expectedVersion` / illegal transition.
`422` — validation failure. Error envelope: `{ "error": { "code", "message", "requestId" } }`.

---

## 1. The two-level model — read this first

The platform separates the **file** from every **use** of the file:

| Level                                                 | What it is                                                  | Key fields                                                  |
| ----------------------------------------------------- | ----------------------------------------------------------- | ----------------------------------------------------------- |
| `Document`                                            | The uploaded binary + integrity metadata. One row per file. | `status`, `scopeType`, `contentType`, `sha256`, `sizeBytes` |
| Register link (`ProjectDocument` / `SiteDocument`)    | An official register entry pointing at a Document           | `documentType`, `title`, `revision`, `linkStatus`           |
| Evidence link                                         | A safety record/hazard referencing a Document as evidence   | `documentIds` arrays on the record/hazard                   |
| Personnel link (`EmployeeDocument` / contractor docs) | Identity/medical/verification paperwork for a person        | `documentType`, `verificationStatus`                        |

**Rules that apply everywhere:**

1. **File constraints** — PNG, JPEG, or PDF only. The server _sniffs the
   actual bytes_; the declared MIME type and file extension are never
   trusted. Maximum size **10 MB**. Anything else is rejected at upload.
2. **Scope** — every Document is scoped `COMPANY`, `HEAD_OFFICE`, `PROJECT`,
   or `SITE` (exactly one leaf id). A file can only be linked/attached inside
   its scope: a SITE file at the same site, a PROJECT file anywhere in that
   project (incl. its sites), a COMPANY file anywhere in the company.
3. **Status lifecycle** — `UPLOADING → AVAILABLE` (register uploads are
   auto-approved) or `QUARANTINED` when review is required. **Only
   `AVAILABLE` documents can be linked, attached as evidence, or streamed —
   for everyone, including leadership.**
4. **Streaming is never direct** — there are no signed URLs and no storage
   paths in any response. Bytes flow only through the gated endpoints listed
   below, and every download is audit-logged.
5. **Personnel documents can never be safety evidence.** A file linked to
   the employee/contractor document surface (Aadhaar, medical, bank,
   certificates) is structurally excluded from hazard/record evidence —
   enforced by database linkage, not filenames. Upload evidence as a
   site/project document in its own right.
6. All mutating endpoints are audited; optimistic concurrency uses
   `expectedVersion` where shown.

---

## 2. Role × capability matrix

| Capability                               | PI / PD                     | Safety (field)                               | Notes                                         |
| ---------------------------------------- | --------------------------- | -------------------------------------------- | --------------------------------------------- |
| Upload to project/site register          | ✓ `DOCUMENT_UPLOAD`         | ✓ if granted `DOCUMENT_UPLOAD` at site scope | role templates for PI/PD include it           |
| List register entries                    | ✓ `DOCUMENT_READ`           | ✓ same                                       |                                               |
| Edit register metadata                   | ✓ `DOCUMENT_LINK`           | — typically PI/PD only                       |                                               |
| Link existing document into register     | ✓ `DOCUMENT_LINK`           | —                                            |                                               |
| Attach evidence to daily record / hazard | ✓ (reviewer seat)           | ✓ `SAFETY_RECORD_SUBMIT` / hazard ops        | the _submitter_ attaches while DRAFT/RETURNED |
| Stream evidence                          | ✓ in scope                  | ✓ audience-gated                             | both via record/hazard visibility             |
| Stream personnel documents               | per personnel authorization | self only (`/me/...`)                        | never usable as evidence                      |

Role templates for **PROJECT_DIRECTOR** and **PROJECT_INCHARGE** already
include `DOCUMENT_UPLOAD`, `DOCUMENT_READ`, `DOCUMENT_LINK`,
`DOCUMENT_REVIEW` — no extra setup is needed for the flows below.

---

## 3. PI/PD flow — official project/site document register

Use this for drawings, BOQs, contracts, work orders, land records, approval
letters — the controlled register, not safety evidence.

### 3.1 Upload a file straight into the register (multipart, one call)

```
POST /api/v1/org/projects/{projectId}/documents/upload
POST /api/v1/org/sites/{siteId}/documents/upload
```

`Content-Type: multipart/form-data`. Fields:

| Field            | Required             | Meaning                                                                                                                                                                                                |
| ---------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `file`           | ✓                    | the binary (PNG/JPEG/PDF, ≤10 MB)                                                                                                                                                                      |
| `title`          | defaults to filename | register display title, 1–200 chars                                                                                                                                                                    |
| `documentType`   | defaults to `OTHER`  | one of `MASTER_PLAN`, `LAYOUT_PLAN`, `DRAWING`, `BOQ`, `CONTRACT`, `WORK_ORDER`, `LAND_RECORD`, `SURVEY`, `GEOTECH_REPORT`, `APPROVAL_LETTER`, `HANDOVER_RECORD`, `SITE_PHOTO`, `SAFETY_PLAN`, `OTHER` |
| `documentNumber` | —                    | external reference number, ≤80 chars                                                                                                                                                                   |
| `discipline`     | —                    | `ARCHITECTURAL`, `STRUCTURAL`, `CIVIL`, `MEP`, `ELECTRICAL`, `PLUMBING`, `HVAC`, `FIRE_SAFETY`, `SURVEY`, `GEOTECHNICAL`, `OTHER`                                                                      |
| `revision`       | —                    | e.g. `R2`, ≤20 chars                                                                                                                                                                                   |
| `issueDate`      | —                    | `yyyy-mm-dd`                                                                                                                                                                                           |
| `linkStatus`     | —                    | `DRAFT`, `ISSUED` (default), `FOR_CONSTRUCTION`, `SUPERSEDED`, `VOID`                                                                                                                                  |

```bash
curl -X POST "$BASE/api/v1/org/sites/$SITE/documents/upload" \
  -H "Authorization: Bearer $TOKEN" -H "x-company-id: $COMPANY" \
  -F "file=@drawing-B-201.pdf" \
  -F "documentType=DRAWING" \
  -F "title=Tower B — second floor framing" \
  -F "discipline=STRUCTURAL" \
  -F "revision=R2" \
  -F "issueDate=2026-12-18" \
  -F "linkStatus=FOR_CONSTRUCTION"
```

The upload is **auto-approved** (`AVAILABLE` immediately) **and** linked into
the register in one call. `201` response — the register link row:

```jsonc
{
  "id": "7f3c…-link-uuid", // link id — use this for PATCH, NOT the document id
  "companyId": "…",
  "siteId": "…",
  "documentId": "a91b…-doc-uuid", // the underlying file's id
  "documentType": "DRAWING",
  "title": "Tower B — second floor framing",
  "documentNumber": null,
  "discipline": "STRUCTURAL",
  "revision": "R2",
  "issueDate": "2026-12-18T00:00:00.000Z",
  "linkStatus": "FOR_CONSTRUCTION",
  "version": 0,
  "createdAt": "2026-12-18T09:30:00.000Z",
}
```

Failures: `422` unsupported/oversized/corrupt file (the file never becomes
visible), `403` missing `DOCUMENT_UPLOAD` at that scope, `404` out-of-scope
project/site.

### 3.2 Link a document that already exists

```
POST /api/v1/org/projects/{projectId}/documents
POST /api/v1/org/sites/{siteId}/documents
```

```jsonc
// Request body
{
  "documentId": "a91b…-doc-uuid", // must be AVAILABLE + scope must contain the target
  "documentType": "BOQ",
  "title": "BOQ — Tower B electrical",
  "documentNumber": "BOQ/2026/114", // optional
  "discipline": "ELECTRICAL", // optional
  "revision": "R1", // optional
  "issueDate": "2026-12-10", // optional
  "linkStatus": "ISSUED", // optional
}
```

`201` → same link shape as above. Scope containment rules: a **project**
register accepts COMPANY-scope files and files of that project; a **site**
register accepts COMPANY-scope files, files of the parent project, and files
of that site. Anything else: `422 document scope does not contain the link target`.

### 3.3 List the register

```
GET /api/v1/org/projects/{projectId}/documents
GET /api/v1/org/sites/{siteId}/documents
```

`200` → array of link rows (same shape as 3.1, plus `fileName`, `contentType`, and `sizeBytes` from the underlying `Document`), ordered by id. Requires `DOCUMENT_READ` at the scope.

### 3.4 Correct register metadata

```
PATCH /api/v1/org/projects/{projectId}/documents/{linkId}
PATCH /api/v1/org/sites/{siteId}/documents/{linkId}
```

```jsonc
// Request body — all fields optional; null clears nullable fields
{
  "title": "Tower B — second floor framing (revised)",
  "revision": "R3",
  "linkStatus": "SUPERSEDED",
  "discipline": null,
  "expectedVersion": 0, // optimistic concurrency — 409 if stale
}
```

`200` → the updated link row. Note: this edits the **register entry only** —
the underlying file bytes are immutable; a new revision is a new upload.

### 3.5 Download / stream register documents

```
GET /api/v1/org/projects/{projectId}/documents/{linkId}/download
GET /api/v1/org/sites/{siteId}/documents/{linkId}/download
```

- **Query params:** `disposition` (`attachment` | `inline`, default `attachment`).
- **Headers & Permission:** `Authorization: Bearer <token>`, `x-company-id: <companyUuid>`. Requires `DOCUMENT_READ` at the target `PROJECT` or `SITE` scope.
- **Response (`200`):** Streams the raw binary directly through the API with the original `Content-Type` and `Content-Disposition: <disposition>; filename="<originalFileName>"`, and records a `DOCUMENT_DOWNLOADED` audit log entry.
- **Guards:** Returns `404` for missing or out-of-scope project/site/link, and `422 DOCUMENT_NOT_AVAILABLE` if the underlying `Document` is not `AVAILABLE` (e.g., `QUARANTINED` or `UPLOADING`).

---

## 4. Safety flow — evidence for daily records and hazards

Evidence is always an **existing platform Document** — upload once, attach
by id. Evidence files must be uploaded at **site or project scope** through
the register upload endpoint in §3.1; they then exist in the site register
(typically `documentType: SITE_PHOTO` or `OTHER`), which is normal and expected.

### 4.1 Upload the evidence file (Safety mobile)

Option A — **Common media upload** (recommended for hazard/mobile photos):

```bash
curl -X POST "$BASE/api/v1/media/upload" \
  -H "Authorization: Bearer $TOKEN" -H "x-company-id: $COMPANY" \
  -F "file=@housekeeping.jpg" \
  -F "siteId=$SITE"
```

`201` → returns `{ "id": "…", "documentId": "…", "url": "https://…/api/v1/media/…", … }`. Use **`documentId`** in `documentIds` when reporting or resolving a hazard.

Option B — **Site register upload** (adds the file to the site register too):

```bash
curl -X POST "$BASE/api/v1/org/sites/$SITE/documents/upload" \
  -H "Authorization: Bearer $TOKEN" -H "x-company-id: $COMPANY" \
  -F "file=@housekeeping.jpg" \
  -F "documentType=SITE_PHOTO" \
  -F "title=Housekeeping — Tower B staircase"
```

`201` → keep the **`documentId`** field from the response (not the link id).
The file is `AVAILABLE` immediately and evidence-eligible.

### 4.2 Attach evidence to a daily record

```
POST /api/v1/safety/records/{recordId}/documents
```

```jsonc
// Request body
{
  "documentIds": ["a91b…-doc-uuid"], // 1–20 per request; re-attaching is a no-op
  "expectedVersion": 0,
}
```

`200` →

```jsonc
{ "recordId": "…", "documentIds": ["a91b…-doc-uuid"] }
```

Rules enforced server-side (all `422`/`403`/`409` otherwise):

- Only while the record is **DRAFT or RETURNED** — post-submission evidence
  is frozen into the immutable submission revision.
- **20 files total per record** across all requests, not per request.
- Each document must be `AVAILABLE`, same-company, and scope-covering the
  record's site — and must **not** be a personnel document (§1 rule 5).

### 4.3 Attach evidence to a hazard report

Hazards take evidence ids **inline** — at report time or in progress updates:

```bash
# at creation (reporter)
curl -X POST "$BASE/api/v1/safety/hazards" \
  -H "Authorization: Bearer $TOKEN" -H "x-company-id: $COMPANY" \
  -H "Content-Type: application/json" \
  -d '{
    "siteId": "'$SITE'",
    "title": "Exposed rebar at stairwell",
    "description": "…",
    "documentIds": ["a91b…-doc-uuid"],
    "idempotencyKey": "client-uuid-9"
  }'

# or with the resolution notes (assignee — the only post-creation
# hazard surface that accepts new evidence ids)
curl -X POST "$BASE/api/v1/safety/hazards/$HAZARD/resolution" \
  -H "Authorization: Bearer $TOKEN" -H "x-company-id: $COMPANY" \
  -H "Content-Type: application/json" \
  -d '{ "notes": "rebar capped and area barricaded", "documentIds": ["…"], "expectedVersion": 2 }'
```

Same evidence rules as records: `AVAILABLE`, same site, never personnel.

### 4.4 Download / view evidence

```
GET /api/v1/safety/records/{recordId}/documents/{documentId}
GET /api/v1/safety/hazards/{hazardId}/documents/{documentId}
```

`200` → binary stream with the original `content-type` and
`content-disposition: attachment; filename="…"`.

Authorization is the **parent object's visibility**, revalidated live on
every request: boundary first (site/project inside the caller's current
organizational binding), then audience — PI/PD leadership and holders of the
review/verify/view operations bypass audience **within boundary only**;
submitters, assignees, and audience members read what their audience allows.
Everyone else gets a uniform `404`. Evidence attached to a revision you can
no longer see is unreachable — access follows the _current_ organizational
binding, and every stream is audit-logged (`DOCUMENT_DOWNLOADED`).

### 4.5 Where evidence ids & signed URLs surface

- `GET /api/v1/safety/records/{id}` → detail incl. `documentIds` (bytes require §4.4)
- `GET /api/v1/safety/records/{id}/submissions` and `…/submissions/{n}` →
  the immutable evidence list frozen into each submission revision
- `GET /api/v1/safety/hazards` & `GET /api/v1/safety/hazards/{id}` (plus all hazard `POST`/`PATCH` responses) →
  - `documentIds` & `documentUrls` (direct HMAC-signed `/api/v1/media/{id}?…` URLs, 7-day TTL)
  - `resolutionDocumentIds` & `resolutionDocumentUrls` (direct HMAC-signed URLs for resolution evidence)
  - Enriched context: `audienceEmployeeIds`, `audienceEmployees`, `site`, `project`, `reportedByEmployee`, `assignedToEmployee`, `reportingDepartment`, and `audienceDepartment`

Note: `GET /api/v1/safety/hazards/{hazardId}/documents/{documentId}` (§4.4) remains available if the client prefers bearer-authenticated streaming instead of `documentUrls` / `resolutionDocumentUrls`.

---

## 5. Complete end-to-end sequence — Safety files a record with evidence

```bash
# ── 1. upload the photo at site scope (AVAILABLE immediately)
curl -X POST "$BASE/api/v1/org/sites/$SITE/documents/upload" \
  -H "Authorization: Bearer $TOKEN" -H "x-company-id: $COMPANY" \
  -F "file=@photo.jpg" -F "documentType=SITE_PHOTO" -F "title=Walkthrough photo"
#    → 201, capture  documentId = DOC

# ── 2. create the daily record draft
curl -X POST "$BASE/api/v1/safety/records" \
  -H "Authorization: Bearer $TOKEN" -H "x-company-id: $COMPANY" \
  -H "Content-Type: application/json" \
  -d '{
    "siteId": "'$SITE'", "recordTypeKey": "daily-walk", "workDate": "2026-12-18",
    "shiftKey": "general", "zone": "Tower B",
    "idempotencyKey": "client-uuid-7"
  }'
#    → 201 { "id": "REC", "version": 0, "status": "DRAFT" }

# ── 3. attach the evidence
curl -X POST "$BASE/api/v1/safety/records/REC/documents" \
  -H "Authorization: Bearer $TOKEN" -H "x-company-id: $COMPANY" \
  -H "Content-Type: application/json" \
  -d '{ "documentIds": ["DOC"], "expectedVersion": 0 }'

# ── 4. fill answers and submit — revision 1 freezes values + evidence copy
curl -X PATCH "$BASE/api/v1/safety/records/REC" \
  -d '{ "values": { "housekeeping_ok": true }, "expectedVersion": 1 }'
curl -X POST "$BASE/api/v1/safety/records/REC/submit" \
  -d '{ "expectedVersion": 2 }'
#    → status SUBMITTED — evidence now immutable in revision 1

# ── 5. PI/PD reviews — acknowledges, then downloads the evidence inline
curl -X POST "$BASE/api/v1/safety/records/REC/acknowledge" \
  -H "Authorization: Bearer $PI_TOKEN" -H "x-company-id: $COMPANY" \
  -H "Content-Type: application/json" \
  -d '{ "expectedVersion": 3 }'
curl "$BASE/api/v1/safety/records/REC/documents/DOC" \
  -H "Authorization: Bearer $PI_TOKEN" -H "x-company-id: $COMPANY" --output photo.jpg
```

Continue the review lifecycle (return / resubmit / accept) exactly as in
`docs/SAFETY-API.md` §12.9 — evidence handling never changes after
submission; corrections re-attach **new** uploads on the next revision.

---

## 6. Things integrators get wrong — checklist

1. **Use the link id for register PATCH, the document id for evidence.**
   Upload responses contain both; they are different rows.
2. **No standalone `/api/v1/documents` upload endpoint exists.** Uploads go
   through scope-owning surfaces only (project/site register, employee,
   labour, wallet). Older drafts referencing `POST /api/v1/documents` or
   `POST /api/v1/documents/{id}/approve` describe endpoints that do not
   exist — register uploads are auto-approved instead.
3. **MIME type lies don't work.** Content is sniffed; a `.jpg` that isn't a
   JPEG is rejected even if the browser says `image/jpeg`.
4. **Personnel files are never evidence** — not even for leadership, not
   even with VERIFY. Upload a copy as a site/project document instead.
5. **Quarantine is not a workaround target** — only `AVAILABLE` streams or
   attaches, for every role without exception.
6. **Pagination/versioning** — always send the current `expectedVersion`
   from the last read; a 409 means re-read, not retry blind.
