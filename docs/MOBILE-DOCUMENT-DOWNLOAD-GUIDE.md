# Mobile App (Flutter) — Document Download & Preview Guide

This guide covers how to **view, preview, and download** files (photos, PDFs, drawings, compliance docs) across all modules in the mobile app.

---

## Quick Rule: Signed URLs vs. Bearer-Authenticated Routes

| Flow | How Mobile Fetches the File | Auth Header Needed? |
| :--- | :--- | :---: |
| **1. Signed Media URLs** (`url`, `primaryPhotoUrl`, `photoUrls[]`, `documentUrls[]`, `resolutionDocumentUrls[]`) | Use the returned URL directly (e.g. `Image.network(url)` or `GET url`) | **No** *(HMAC-signed, 7-day TTL)* |
| **2. Protected Download Endpoints** (Site Register, Daily Records, Employees, Labours) | `GET <endpoint>` with Bearer token + `x-company-id` | **Yes** |

---

## 1. Machinery Photos & Documents

### Where URLs Appear
1. **Machine List (`GET /api/v1/machines?siteId=<uuid>`):**
   - `items[].primaryPhotoUrl` (`string | null`)
   - `items[].photoUrls` (`string[]`)
   - `items[].primaryPhotoDocumentId` / `items[].photoDocumentIds`
2. **Machine Detail (`GET /api/v1/machines/:id`):**
   - `machine.primaryPhotoUrl` / `machine.photoUrls`
   - `photos[].url` (`string | null`)
   - `documents[].url` (`string | null` — **`null` if `accessCleared === false`**, meaning sensitive document access is restricted for this user)

### How to Render / Download in Flutter
- Pass `url` directly to `Image.network(url)` or your PDF/file downloader.
- Do **not** attach `Authorization` header to signed `/api/v1/media/...` URLs (they already carry `?companyId=...&doc=...&exp=...&sig=...`).
- If `url` expires (7 days) and returns `401`/`403`, re-fetch `GET /api/v1/machines/:id` to get a fresh signed URL.

---

## 2. Site Register Documents (Drawings, BOQs, Site Photos, Daily Uploads)

### Step 1 — List Site Documents
```http
GET /api/v1/org/sites/{siteId}/documents
Authorization: Bearer <accessToken>
x-company-id: <companyUuid>
```
Each item includes:
- `id` (**use this as `linkId`**, **not** `documentId`)
- `title`, `documentType`, `revision`, `linkStatus`
- `fileName`, `contentType`, `sizeBytes`

### Step 2 — Preview or Download
```http
GET /api/v1/org/sites/{siteId}/documents/{linkId}/download?disposition=inline
Authorization: Bearer <accessToken>
x-company-id: <companyUuid>
```
- **Query Param `disposition`:**
  - `inline` — for in-app PDF / image preview
  - `attachment` (default) — for saving/downloading to device storage
- **Response (`200 OK`):** Raw binary stream with original `Content-Type` (`application/pdf`, `image/jpeg`, `image/png`) and `Content-Disposition`.
- **Note for Mobile:** Always use `/org/sites/{siteId}/...` (not `/org/projects/{projectId}/...`, which returns `403` for `SITE_ENGINEER` / `SAFETY_REVIEWER`).

---

## 3. Safety Hazards

### Option A — Signed URLs (Recommended for Mobile)
From `GET /api/v1/safety/hazards` or `GET /api/v1/safety/hazards/:id`:
- `documentUrls[]` — reported hazard photos/files
- `resolutionDocumentUrls[]` — resolution evidence photos/files

Use directly in `Image.network(url)` or file viewer (no Bearer header required).

### Option B — Authenticated Stream
```http
GET /api/v1/safety/hazards/{hazardId}/documents/{documentId}
Authorization: Bearer <accessToken>
x-company-id: <companyUuid>
```
Returns the raw binary stream (`Content-Disposition: attachment`).

---

## 4. Safety Daily Records

```http
GET /api/v1/safety/records/{recordId}/documents/{documentId}
Authorization: Bearer <accessToken>
x-company-id: <companyUuid>
```
- Get `documentId` from `GET /api/v1/safety/records/{recordId}` (`documentIds[]`).
- Streams the raw binary with original `Content-Type`.

---

## 5. Labours & Contractors

- **Labour Profile Photo:** Use `photoUrl` from `GET /api/v1/labours` or `GET /api/v1/labours/:id` directly (signed URL).
- **Labour Documents:**
  - `GET /api/v1/labours/:id/documents` → use `documentUrl` (if present) or:
  - `GET /api/v1/labours/:id/documents/:docId` *(pass `docId` = `item.id`, with Bearer + `x-company-id`)*
- **Contractor Documents:**
  - `GET /api/v1/labour-contractors/:id/documents/:docId` *(with Bearer + `x-company-id`)*

---

## 6. Employee / My Documents

- **Self-service:** `GET /api/v1/me/documents/:docId/download`
- **Other Employee (if authorized):** `GET /api/v1/employees/:id/documents/:docId/download`
- **Headers:** `Authorization: Bearer <accessToken>`, `x-company-id: <companyUuid>`

---

## Common Error Codes

| Status | Code | Meaning |
| :-: | :--- | :--- |
| `401` | `UNAUTHORIZED` | Missing/expired Bearer token or expired signed URL (`exp`) |
| `403` | `ACCESS_DENIED` | Missing `DOCUMENT_READ` / `SAFETY_*_READ` or wrong scope (e.g. calling `/projects/` with a `SITE` role) |
| `404` | `NOT_FOUND` | Document/link does not exist or is outside the caller's site/audience scope |
| `422` | `DOCUMENT_NOT_AVAILABLE` | File is `QUARANTINED`, `UPLOADING`, or `REJECTED` (cannot be downloaded) |
