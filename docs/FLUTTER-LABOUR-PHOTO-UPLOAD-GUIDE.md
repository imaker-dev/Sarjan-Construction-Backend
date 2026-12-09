# Flutter Guide: Uploading & Updating Worker Photo (`POST /labours/:id/photo`)

> **Base URL:** `http://localhost:3000/api/v1`  
> **Source:** `src/modules/labour/routes.ts`, `src/modules/labour/service.ts`, `src/modules/labour/repository.ts`

---

## 1. Overview (2-Step Flow)

`POST /api/v1/labours` accepts **JSON only** (`additionalProperties: false`).  
To upload or update a worker's profile photo (during onboarding or later), call **`POST /api/v1/labours/:id/photo`**.

- **Who can call it:** Mobile `SAFETY` / `SITE_ENGINEER` (anyone with `LABOUR_RECORD_CREATE` or `EMPLOYEE_PROFILE_UPDATE` inside the worker's site/project boundary), as well as `COMPANY_OWNER`, `HO_ADMIN`, and `FINANCE_MANAGER`.
- **Allowed images:** `image/jpeg`, `image/png`, `image/webp` (`<= 5 MB`).
- **History & Automatic Resolution:** Prior `PHOTO` records are preserved in history, and the newest upload automatically becomes `photoDocumentId` and `photoUrl` (`/api/v1/labours/:id/photo`) in:
  - `GET /api/v1/labours` (each item in `items[]`)
  - `GET /api/v1/labours/:id` (`employee` and `card` objects)
  - `GET /api/v1/labours/:id/card` & `POST /api/v1/labours/:id/card`
  - `POST /api/v1/labour/scan`
  - `GET /api/v1/labours/:id/card.pdf`

---

## 1.5 Fetch / Render Worker Photo (`GET /labours/:id/photo`)

`GET /api/v1/labours`, `GET /api/v1/labours/:id`, `GET/POST /api/v1/labours/:id/card`, and `POST /api/v1/labour/scan` return a **ready-to-use signed `photoUrl`** (valid for 15 minutes, built from `APP_BASE_URL`):

```text
http://localhost:3050/api/v1/labours/{employeeId}/photo?companyId=...&doc=...&exp=...&sig=...
```

* **No auth headers needed** when using the signed `photoUrl` — pass it straight to `Image.network(photoUrl)` or `CachedNetworkImage(imageUrl: photoUrl, cacheKey: photoDocumentId)`.
* Calling `/api/v1/labours/{employeeId}/photo` **without** signature query params still works when `Authorization: Bearer <accessToken>` and `x-company-id` headers are sent.
* Returns `200 OK` with binary image stream (`Content-Type: image/jpeg | image/png | image/webp`, `Cache-Control: private, max-age=300`), `401 Unauthorized` if the signature is invalid/expired, or `404 Not Found` if no photo has been uploaded.

---

## 2. API Contract

### Step 1: Register the Labour Worker (if new)
`POST /api/v1/labours` -> read `employeeId` from the `201 Created` response.

### Step 2: Upload / Update Worker Photo
`POST /api/v1/labours/{employeeId}/photo`

**Headers:**
```http
Authorization: Bearer <accessToken>
x-company-id: <company-uuid>
Content-Type: multipart/form-data
```

**Form Data Fields (`multipart/form-data`):**
| Field | Type | Required | Notes |
| :--- | :--- | :---: | :--- |
| `file` | File | Yes | `image/jpeg`, `image/png`, or `image/webp` (`<= 5 MB`) |
| `title` | String | Optional | Defaults to `"Worker Photo"` |

**Success Response (`201 Created`):**
```json
{
  "employeeId": "127a9edf-6352-4c25-9bf9-89e4ba61f796",
  "employeeDocumentId": "a1b2c3d4-...",
  "documentId": "d9e8f7a6-...",
  "fileName": "worker_photo.jpg",
  "contentType": "image/jpeg",
  "sizeBytes": 148290
}
```

---

## 3. Flutter (Dio) Example

```dart
import 'package:dio/dio.dart';

Future<Map<String, dynamic>> uploadLabourPhoto({
  required Dio dio,
  required String employeeId,
  required String photoFilePath,
}) async {
  final formData = FormData.fromMap({
    'title': 'Worker Profile Photo',
    'file': await MultipartFile.fromFile(
      photoFilePath,
      filename: 'worker_photo.jpg',
    ),
  });

  final res = await dio.post(
    '/labours/$employeeId/photo',
    data: formData,
    options: Options(contentType: 'multipart/form-data'),
  );
  return Map<String, dynamic>.from(res.data);
}
```
