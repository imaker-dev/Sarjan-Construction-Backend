# Machinery Module — PI / PD Admin Panel API Reference

> **Target Roles (Admin Panel):** `PROJECT_INCHARGE` (PI), `PROJECT_DIRECTOR` (PD), `COMPANY_OWNER`, `HO_ADMIN`  
> **Required Headers on All Requests:**  
> `Authorization: Bearer <accessToken>`  
> `x-company-id: <companyUuid>`

---

## 0. What Was Updated in Recent Commits (`15cc750` → `eec48dd` → `9fca85d`)

1. **Machine Health B1–B3 (`eec48dd`):**
   - **Inspection Tasks & Reports:** Create, list, claim, start, submit, and review machine inspections (`/machinery/inspection/tasks`, `/reports/:id/submit`, `/reports/:id/review`), plus reminders, history, reassign, and cancel.
   - **Inspection Plans & Scheduling (`plan-routes.ts`):** Create, edit, activate, pause, resume, and retire recurring inspection plans (`/machinery/inspection/plans`), preview due machines, inspect occurrences, and recover failed fanouts.
   - **Damage Reports, Holds, Placements & Readiness:** Record damage reports, place/release holds, track site placements, and inspect machine readiness (`/readiness-preview`, `/readiness`, `/health-history`).
   - **Clearance, External Exams & Maintenance Episodes (`clearance-routes.ts`):** Configure statutory examination requirements, record & verify external examinations, log & close maintenance episodes with repair evidence, and decide hold-release & return-to-service requests.
   - **Competency Applicabilities (`competency-routes.ts`):** Create, review, revoke, and evaluate operator/inspector competency rules.
   - **Local / Scoped Categories & Library Reconcile (`routes.ts`, `health/routes.ts`):** Scoped local categories (`/machinery-categories/local`), category availability checks, and library provisioning status/reconcile.
2. **Signed Media URLs & Expanded PI/PD Permissions (`15cc750`):**
   - `GET /api/v1/machines` and `GET /api/v1/machines/:id` now return direct 7-day HMAC-signed URLs: `primaryPhotoUrl`, `photoUrls[]`, `photos[].url`, and `documents[].url`.
   - `PROJECT_INCHARGE` and `PROJECT_DIRECTOR` now hold `MACHINERY_MACHINE_CREATE`, `MACHINERY_MACHINE_MANAGE`, `MACHINERY_PROVIDER_MANAGE`, and `MACHINERY_CATEGORY_CONFIGURE`.
   - `GET /api/v1/machinery/health/library/upgrades` now supports project-scoped PI/PD callers.

---

## 1. Providers, Categories & Document Types (Setup)

| Endpoint | Method | Purpose |
| :--- | :---: | :--- |
| `/api/v1/machinery-providers` | `POST` | Create supplier / rental vendor / client provider |
| `/api/v1/machinery-providers` | `GET` | List providers (`status`, `role`, `q`, `cursor`, `limit`) |
| `/api/v1/machinery-providers/:id` | `GET` / `PATCH` | Get or update provider (`expectedVersion`) |
| `/api/v1/machinery-providers/:id/status` | `POST` | Change status (`ACTIVE` \| `INACTIVE` \| `ARCHIVED`) |
| `/api/v1/machinery-categories` | `POST` | Create global category (`DRAFT`) |
| `/api/v1/machinery-categories` | `GET` | List categories (`status=PUBLISHED` for onboarding) |
| `/api/v1/machinery-categories/:id` | `GET` / `PATCH` | Get or update category (`expectedVersion`) |
| `/api/v1/machinery-categories/:id/publish` | `POST` | Publish category (`{ expectedVersion }`) |
| `/api/v1/machinery-categories/:id/archive` | `POST` | Archive category (`{ expectedVersion }`) |
| `/api/v1/machinery-categories/local` | `POST` | Create project/site-scoped local category |
| `/api/v1/machinery-categories/local/:id/publish` | `POST` | Publish local category |
| `/api/v1/machinery-categories/:id/availability` | `GET` | Check category availability at scope |
| `/api/v1/machinery-categories/:id/effective-availability` | `GET` | Effective availability across scopes |
| `/api/v1/machinery-categories/:id/archive-scoped` | `POST` | Archive a scoped category |
| `/api/v1/machinery-categories/:id/scoped-detail` | `GET` | Scoped category detail |
| `/api/v1/machinery-categories/:id/versions` | `GET` | List category revisions |
| `/api/v1/machinery-document-types` | `POST` / `GET` | Create or list machine document types (`includeInactive=true`) |
| `/api/v1/machinery-document-types/:id` | `PATCH` | Update document type (`expectedVersion`) |

---

## 2. Machine Onboarding, Review & QR Register

> **Note:** Create/Review endpoints use **`/review-start`** (not `/start-review`), and responses include signed **`primaryPhotoUrl`**, **`photoUrls[]`**, **`photos[].url`**, and **`documents[].url`**.

| Endpoint | Method | Purpose |
| :--- | :---: | :--- |
| `/api/v1/machines/lookup` | `GET` | Search/dedupe by `serial`, `manufacturer`, `model`, `q` |
| `/api/v1/machines/scan` | `POST` | Resolve machine by scanned QR token (`{ qrToken }`) |
| `/api/v1/machines` | `POST` | Create machine draft (requires `MACHINERY`-category `departmentId`) |
| `/api/v1/machines` | `GET` | List machines (`siteId`, `projectId`, `departmentId`, `categoryId`, `ownershipType`, `status`, `q`, `cursor`, `limit`) |
| `/api/v1/machines/:id` | `GET` | Full machine detail + `photos[]` + `documents[]` (with signed `url`) |
| `/api/v1/machines/:id` | `PATCH` | Update `DRAFT` or `RETURNED` machine (`expectedVersion`) |
| `/api/v1/machines/:id/repin-category` | `POST` | Repin category revision on draft |
| `/api/v1/machines/:id/submit` | `POST` | Submit draft for review (`DRAFT → SUBMITTED`) |
| `/api/v1/machines/:id/review-start` | `POST` | Start review (`SUBMITTED → UNDER_REVIEW`) |
| `/api/v1/machines/:id/return` | `POST` | Return to submitter (`{ expectedVersion, returnReason, reviewNotes }`) |
| `/api/v1/machines/:id/resubmit` | `POST` | Resubmit after correction (`RETURNED → SUBMITTED`) |
| `/api/v1/machines/:id/accept` | `POST` | Accept & register (`UNDER_REVIEW → REGISTERED`) |
| `/api/v1/machines/:id/cancel` | `POST` | Cancel draft/submitted machine (`{ expectedVersion, reason }`) |
| `/api/v1/machines/:id/register-state` | `POST` | Toggle `ACTIVE_ENTRY` / `DEACTIVATED_ENTRY` |
| `/api/v1/machines/:id/photos` | `POST` | Attach photo (`documentId`, `caption`, `sortOrder`) |
| `/api/v1/machines/:id/photos/:photoId` | `DELETE` | Remove photo |
| `/api/v1/machines/:id/photos/:photoId/primary` | `POST` | Set primary photo |
| `/api/v1/machines/:id/documents` | `POST` | Attach compliance document (`documentId`, `documentTypeId`, `title`, …) |
| `/api/v1/machines/:id/documents/:docId/verify` | `POST` | Verify attached document |
| `/api/v1/machines/:id/documents/:docId/reject` | `POST` | Reject attached document |
| `/api/v1/machines/:id/submissions` | `GET` | List submission revisions |
| `/api/v1/machines/:id/events` | `GET` | Machine audit/lifecycle timeline (`limit`) |
| `/api/v1/machines/:id/qr` | `POST` | Issue QR code |
| `/api/v1/machines/:id/qr/reissue` | `POST` | Reissue QR code |
| `/api/v1/machines/:id/qr/revoke` | `POST` | Revoke QR code |
| `/api/v1/machines/:id/qr/print` | `GET` | Get printable QR label data |

---

## 3. Machine Health Library, Checklists, Overrides & Doc Requirements

| Endpoint | Method | Purpose |
| :--- | :---: | :--- |
| `/api/v1/machinery/health/library` | `GET` | Read built-in starter checklist & requirement library |
| `/api/v1/machinery/health/library/coverage-matrix` | `GET` | View category × purpose coverage matrix |
| `/api/v1/machinery/health/library/import` | `POST` | Import starter templates (`{ categoryKeys, idempotencyKey }`) |
| `/api/v1/machinery/health/library/upgrades` | `GET` | Check library template upgrade diffs (now enabled for PI/PD) |
| `/api/v1/machinery/health/library/provisioning-status` | `GET` | Check library provisioning status |
| `/api/v1/machinery/health/library/reconcile` | `POST` | Reconcile missing library provisions |
| `/api/v1/machinery/health/checklist-templates` | `GET` / `POST` | List or create checklist templates |
| `/api/v1/machinery/health/checklist-templates/:id` | `GET` / `PATCH` | View or edit template |
| `/api/v1/machinery/health/checklist-templates/:id/revisions` | `POST` | Create new draft revision |
| `/api/v1/machinery/health/checklist-templates/:id/publish` | `POST` | Publish template |
| `/api/v1/machinery/health/checklist-templates/:id/retire` | `POST` | Retire template |
| `/api/v1/machinery/health/checklist-templates/:id/versions/:revision` | `GET` | Read specific template revision |
| `/api/v1/machinery/health/checklist-templates/:id/weakening-reviews` | `POST` | Approve/reject weakening review |
| `/api/v1/machinery/health/overrides` | `GET` / `POST` | List or propose site/machine checklist overrides |
| `/api/v1/machinery/health/overrides/:id` | `GET` | Override detail |
| `/api/v1/machinery/health/overrides/:id/submit` | `POST` | Submit override for approval |
| `/api/v1/machinery/health/overrides/:id/review` | `POST` | Approve/reject override |
| `/api/v1/machinery/health/document-requirements` | `GET` / `POST` | List or create document requirements |
| `/api/v1/machinery/health/document-requirements/:id` | `PATCH` | Update document requirement |
| `/api/v1/machinery/health/machines/:machineId/checklist-preview` | `GET` | Preview effective checklist for a machine |
| `/api/v1/machinery/health/machines/:machineId/document-compliance-preview` | `GET` | Preview document compliance status for a machine |

---

## 4. Competency Rules (`/machinery/competency-applicabilities`)

| Endpoint | Method | Purpose |
| :--- | :---: | :--- |
| `/api/v1/machinery/competency-applicabilities` | `POST` | Create operator/inspector competency applicability |
| `/api/v1/machinery/competency-applicabilities` | `GET` | List competency applicabilities |
| `/api/v1/machinery/competency-applicabilities/:id/review` | `POST` | Approve/reject competency applicability |
| `/api/v1/machinery/competency-applicabilities/:id/revoke` | `POST` | Revoke competency applicability |
| `/api/v1/machinery/competency-applicabilities/evaluate` | `GET` | Evaluate whether an employee meets competency |

---

## 5. Inspection Plans, Tasks, Reports, Holds & Placements

### 5.1 Inspection Plans & Occurrences
| Endpoint | Method | Purpose |
| :--- | :---: | :--- |
| `/api/v1/machinery/inspection/plans` | `POST` / `GET` | Create or list recurring inspection plans |
| `/api/v1/machinery/inspection/plans/:id` | `GET` / `PATCH` | View or edit plan |
| `/api/v1/machinery/inspection/plans/:id/revisions` | `GET` | List plan revisions |
| `/api/v1/machinery/inspection/plans/:id/preview` | `GET` | Preview matching machines for plan |
| `/api/v1/machinery/inspection/plans/:id/activate` | `POST` | Activate plan (`{ expectedVersion }`) |
| `/api/v1/machinery/inspection/plans/:id/pause` | `POST` | Pause plan (`{ expectedVersion }`) |
| `/api/v1/machinery/inspection/plans/:id/resume` | `POST` | Resume paused plan (`{ expectedVersion }`) |
| `/api/v1/machinery/inspection/plans/:id/retire` | `POST` | Retire plan (`{ expectedVersion }`) |
| `/api/v1/machinery/inspection/plans/:id/occurrences` | `GET` | List generated schedule occurrences & exclusions |
| `/api/v1/machinery/inspection/plans/:id/occurrences/:occurrenceId/recover-fanout` | `POST` | Recover failed occurrence task fanout |

### 5.2 Inspection Tasks, Reports, Damage, Holds & Placements
| Endpoint | Method | Purpose |
| :--- | :---: | :--- |
| `/api/v1/machinery/inspection/settings` | `GET` | Read inspection scheduler settings |
| `/api/v1/machinery/inspection/tasks` | `POST` / `GET` | Create ad-hoc inspection task or list tasks |
| `/api/v1/machinery/inspection/tasks/:id` | `GET` | Task detail |
| `/api/v1/machinery/inspection/tasks/:id/reminders` | `GET` | List task reminder dispatches |
| `/api/v1/machinery/inspection/tasks/:id/history` | `GET` | Task audit/history events |
| `/api/v1/machinery/inspection/tasks/:id/reassign` | `POST` | Reassign inspection task |
| `/api/v1/machinery/inspection/tasks/:id/cancel` | `POST` | Cancel inspection task |
| `/api/v1/machinery/inspection/my-tasks` | `GET` | Caller's assigned tasks |
| `/api/v1/machinery/inspection/department-inbox` | `GET` | Unclaimed department inspection tasks |
| `/api/v1/machinery/inspection/tasks/:id/claim` | `POST` | Claim task |
| `/api/v1/machinery/inspection/tasks/:id/start` | `POST` | Start task (creates inspection report) |
| `/api/v1/machinery/inspection/reports/:id/submit` | `POST` | Submit completed checklist answers |
| `/api/v1/machinery/inspection/reports/:id/review` | `POST` | PI/PD/Reviewer verifies submitted report |
| `/api/v1/machinery/inspection/reports/:id` | `GET` | View inspection report |
| `/api/v1/machinery/inspection/machines/:machineId/damage-reports` | `POST` / `GET` | Report or list machine damage |
| `/api/v1/machinery/inspection/machines/:machineId/holds` | `POST` / `GET` | Place safety/maintenance hold or list holds |
| `/api/v1/machinery/inspection/machines/:machineId/placements` | `POST` / `GET` | Record or list site placements |
| `/api/v1/machinery/inspection/placements/:id/close` | `POST` | Close placement |
| `/api/v1/machinery/inspection/machines/:machineId/readiness-preview` | `GET` | Preview readiness calculation |
| `/api/v1/machinery/inspection/machines/:machineId/health-reports` | `GET` | List health reports for machine |
| `/api/v1/machinery/inspection/machines/:machineId/health-history` | `GET` | Full machine health timeline |

---

## 6. Clearance, External Examinations, Maintenance & Return-to-Service

| Endpoint | Method | Purpose |
| :--- | :---: | :--- |
| `/api/v1/machinery/examination-requirements` | `POST` / `GET` | Create or list statutory examination requirements |
| `/api/v1/machinery/examination-requirements/:requirementId/deactivate` | `POST` | Deactivate requirement |
| `/api/v1/machines/:machineId/external-examinations` | `POST` / `GET` | Record or list third-party/statutory examinations |
| `/api/v1/machines/:machineId/external-examinations/:examinationId/verify` | `POST` | Verify external examination |
| `/api/v1/machines/:machineId/maintenance-episodes` | `POST` / `GET` | Open or list maintenance/repair episodes |
| `/api/v1/machines/:machineId/maintenance-episodes/:episodeId/repair-evidence` | `POST` | Attach repair evidence |
| `/api/v1/machines/:machineId/maintenance-episodes/:episodeId/close` | `POST` | Close maintenance episode |
| `/api/v1/machines/:machineId/holds/:holdId/release-requests` | `POST` / `GET` | Request or list hold release requests |
| `/api/v1/machines/:machineId/holds/:holdId/release-requests/:requestId/decide` | `POST` | Approve/reject hold release |
| `/api/v1/machines/:machineId/return-to-service/requests` | `POST` / `GET` | Request or list return-to-service requests |
| `/api/v1/machines/:machineId/return-to-service/requests/:requestId/decide` | `POST` | Approve/reject return-to-service |
| `/api/v1/machines/:machineId/readiness` | `GET` | Effective machine operational readiness status |
| `/api/v1/machines/:machineId/health-history` | `GET` | Combined clearance & health history |
