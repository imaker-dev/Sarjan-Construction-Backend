# Machine Health — Phase A API Guide

Phase A delivers **configuration and preview only**: versioned machine-category
checklist templates, starter-library adoption, site/machine customization
proposals with independent review, document-requirement configuration, and
deterministic resolution previews — plus the corrected scoped-collaboration
authorization that lets Safety employees and PI/PD participate **without fake
Machinery membership**.

**Not in Phase A:** inspection execution, recurring inspection workers,
operational-readiness enforcement, bookings, fuel, maintenance workflows.
Importing library content creates **DRAFT** templates only — nothing becomes a
compliance restriction until a company actor publishes it, and machine
acceptance behavior is unchanged.

All examples use placeholder UUIDs. Every request is
`Authorization: Bearer <token>` + `x-company-id: <uuid>`.
Base path: `/api/v1`. All bodies are validated with explicit unknown-key
rejection (`additionalProperties: false` alone does not suffice — the
installed Fastify/ajv strips unknown keys rather than rejecting them, so this
module enforces recursive rejection in a pre-validation hook). Unknown or
server-generated fields (`status`, `version`, `currentVersionId`,
`libraryKey`, `publishedByPrincipalId`, review metadata) are **rejected with
400 at any nesting depth**, never silently stripped. Path parameters are
validated as UUIDs / positive integers; malformed values produce 400, not
500. Null vs omitted: optional fields treat them identically unless
documented otherwise; server-owned fields are never accepted either way.

---

## 1. Authorization model

Two distinct layers, as everywhere in the platform:

| Layer | Examples | Where enforced |
|---|---|---|
| API permissions | `MACHINERY_CATEGORY_CONFIGURE`, `MACHINERY_MACHINE_READ` | role assignments, scope-bound |
| Operation keys | `MACHINERY_CHECKLIST_CONFIGURE`, `MACHINERY_LIBRARY_VIEW`, `MACHINERY_CHECKLIST_OVERRIDE_PROPOSE`, `MACHINERY_CHECKLIST_CRITICAL_OVERRIDE_REVIEW` | per-department enablement + employee grants, re-verified at use time |

The three genuinely-new operation keys (catalogue rows added by the Phase A
migration, bundle V3 = immutable V2 + these additions):

| Key | Inheritable | Purpose |
|---|---|---|
| `MACHINERY_LIBRARY_VIEW` | yes | read starter library, templates, versions, document-requirement config |
| `MACHINERY_CHECKLIST_OVERRIDE_PROPOSE` | yes | propose site/machine checklist additions/removals/modifications |
| `MACHINERY_CHECKLIST_CRITICAL_OVERRIDE_REVIEW` | no | independently review weakening of critical/verified-mandatory content |

### 1.1 Scoped collaboration eligibility (corrected model)

Scoped machinery operation grants now carry a recorded **eligibility basis**,
validated at write time and **re-verified at every use**:

| Basis | Meaning |
|---|---|
| `MEMBER_TARGET_DEPT` | active membership at the target department |
| `LEADERSHIP_COVERAGE` | PI/PD leadership currently covers the target department |
| `CROSS_DEPT_SITE_MEMBERSHIP` | active membership at another ACTIVE department of the same site — the sanctioned Safety-collaborator path |

Write requirements (all enforced in `OperationAssignmentService`):

1. Target employee is an ACTIVE same-company employee; never self-mutation.
2. The operation is enabled (ACTIVE) at the target department.
3. The writer holds existing scope/delegation authority over the target —
   unchanged from before Phase A.
4. A valid eligibility basis exists and is stamped on the row; `expiresAt`
   may be supplied and only ever **tightens** the grant.
5. Rows written before Phase A have `eligibilityBasis = NULL` and keep legacy
   self-backing semantics — they are never silently re-based.

Use-time consequences: membership end/transfer, department deactivation,
leadership loss, or an explicit disable remove the authority **immediately** —
no revoke write required. Grant/revoke audit rows record the basis.

Grant example (unchanged endpoint, new optional field):

```bash
POST /api/v1/employees/{employeeId}/operations
{ "operationKey": "MACHINERY_LIBRARY_VIEW",
  "departmentId": "dept-machinery-site-a-uuid",
  "expiresAt": null }
```

Response rows for scoped machinery grants include `eligibilityBasis` in the
audit trail; effective-access explanations surface basis failure as the reason
an operation is no longer effective.

---

## 2. Starter library

### `GET /machinery/health/library`
Permission: `MACHINERY_MACHINE_READ` (any scope) or effective `MACHINERY_LIBRARY_VIEW`.

Returns the versioned starter catalogue: `sources` (with `verificationStatus`:
`VERIFIED` / `SUPERSEDED` / `UNVERIFIED`), `categories` with `purposeCoverage`,
and template counts. Statutory posture is honest — superseded BOCW citations
are labeled `SUPERSEDED`, unverified material is never presented as a verified
legal requirement.

### `GET /machinery/health/library/coverage-matrix`
Category × purpose matrix for `INITIAL_RECEIPT`, `PRE_USE`, `PERIODIC`,
`POST_REPAIR`, `RELOCATION_REASSEMBLY`. Legend: `supported` = starter draft
exists; `missing` = genuine gap (never filled with unrelated content);
`not_applicable` = purpose does not apply to the category.

### `POST /machinery/health/library/import`
Permission: `MACHINERY_CATEGORY_CONFIGURE`@COMPANY.

```json
{ "categoryKeys": ["EARTHMOVING", "MOBILE_LIFTING"], "idempotencyKey": "import-2026-0001" }
```

- `categoryKeys` optional — omit to import all.
- Creates **DRAFT** templates only, tagged with `libraryKey` provenance.
- Idempotent: same `idempotencyKey` replays the original result; already-imported
  keys report `outcome: "ALREADY_PRESENT"` and `importedCount: 0` on retry.
- Never overwrites local customization: templates with `locallyModified: true`
  are skipped by upgrades.

**201 response** (shape): `{ importedCount, results: [{ templateKey, outcome, templateId? }] }`

### `GET /machinery/health/library/upgrades`
Compares imported `libraryKey` rows against the current bundled library version
and reports `UPGRADABLE` / `LOCALLY_MODIFIED` / `CURRENT` per template. Never
mutates anything.

### `GET /machinery/health/library/provisioning-status`
Permission: `MACHINERY_MACHINE_READ` (any scope) or effective `MACHINERY_LIBRARY_VIEW`.

Returns the tenant's automatic-provisioning state row:

```json
{
  "status": "COMPLETED",
  "libraryVersion": "1.1.0",
  "lastError": null,
  "runCount": 1,
  "lastRunAt": "2026-02-15T10:00:00.000Z"
}
```

- `status` is `COMPLETED` / `FAILED` / `RUNNING`; `lastError` carries the actionable
  failure detail when `FAILED`. A tenant whose onboarding provisioning partially
  failed is never reported complete before the data exists — rerun the reconcile
  endpoint below to retry (the flow is idempotent).
- Automatic provisioning runs **transactionally inside tenant onboarding**: the
  categories and checklist drafts commit atomically with the company itself.
  The platform company never receives library content.

### `POST /machinery/health/library/reconcile`
Permission: `MACHINERY_CATEGORY_CONFIGURE`@COMPANY.

Bounded, authorized repair path for existing tenants. Body (all optional):

```json
{ "categoryKeys": ["EARTHMOVING"] }
```

- Resolve-or-creates every missing library category, then creates/links the
  checklist templates — the identical flow used by automatic onboarding and
  manual import.
- Repairs orphaned legacy CATEGORY imports **only through recorded library
  provenance** (`libraryTemplateKey` + `libraryKey`) — never by matching display
  names.
- Never restores user-disabled categories, never overwrites local edits
  (`locallyModified` rows are skipped), never republishes retired templates,
  never touches roles, operations, or inspection results.
- **200 response**: `{ status, libraryVersion, categoriesCreated, templatesCreated, relinkedOrphans }`.

**Automatic provisioning posture.** When a tenant company is created, the full
starter catalogue (categories + checklist templates) is provisioned as
**DRAFT** — nothing is published, nothing implies that any machine passed
inspection, and starter content is not represented as a legally verified
requirement. An authorized reviewer must review and publish suitable defaults
through the normal template review flow before any machine pins them.

---

## 3. Checklist templates

### `POST /machinery/health/checklist-templates`
Company-scope kinds (`COMMON`/`CATEGORY`/`MODEL`): `MACHINERY_CATEGORY_CONFIGURE`@COMPANY.
Site/machine kinds: `MACHINERY_CATEGORY_CONFIGURE` at the site **and** effective
`MACHINERY_CHECKLIST_CONFIGURE` at a backing machinery department.

```json
{
  "key": "earthmoving_pre_use_acme",
  "name": "Earthmoving pre-use (Acme)",
  "purpose": "PRE_USE",
  "scopeLevel": "CATEGORY",
  "categoryId": "cat-uuid",
  "machineTypeKey": null,
  "manufacturerKey": null,
  "modelKey": null,
  "priority": 0,
  "recurrenceJson": null,
  "effectiveFrom": null,
  "effectiveTo": null,
  "inspectorCompetency": "TRAINED_INSPECTOR",
  "items": [
    {
      "key": "travel_alarm",
      "section": "safety_systems",
      "check": "Travel alarm sounds in both directions",
      "responseType": "PASS_FAIL",
      "required": true,
      "naAllowed": false,
      "severity": "CRITICAL",
      "holdEffect": "ON_FAIL",
      "failRequires": { "remarks": true, "photos": 2 },
      "competency": "TRAINED_INSPECTOR",
      "sourceRef": "CAT-WALKAROUND-GENERIC",
      "status": "SUGGESTED_DRAFT"
    }
  ]
}
```

Enums: `purpose` ∈ `INITIAL_RECEIPT | PRE_USE | PERIODIC | POST_REPAIR |
RELOCATION_REASSEMBLY`; `scopeLevel` ∈ `COMMON | CATEGORY | MODEL | SITE |
MACHINE`; `responseType` ∈ `PASS_FAIL | PASS_FAIL_ATTENTION | MEASUREMENT |
TEXT | CHOICE`; `severity` ∈ `CRITICAL | MAJOR | MINOR | ADVISORY`;
`holdEffect` ∈ `ON_FAIL | ON_ATTENTION | NONE`; `competency` ∈ `OPERATOR |
TRAINED_INSPECTOR | COMPETENT_PERSON | MANUFACTURER_TECHNICIAN`.

Applicability scoping rules: `CATEGORY` requires `categoryId`; `MODEL` requires
`manufacturerKey`+`modelKey` (optionally `categoryId`); `SITE` requires `siteId`;
`MACHINE` requires `machineId`. `priority` (0–1000, default 0) breaks composition
ties deliberately — equal-priority collisions are **refused as ambiguous**, never
resolved silently.

### `GET /machinery/health/checklist-templates?purpose=&scopeLevel=&categoryId=&status=&cursor=&limit=`
Paginated (cursor, default limit 25, max 100), tenant-scoped. Response:
`{ items: [...], nextCursor: null }`.

**Resource-specific read boundaries** (enforced in the database query before
pagination — client filters only ever narrow, never grant):

| Row kind | Who may read |
|---|---|
| `COMMON`/`CATEGORY`/`MODEL` **published** reference templates | any legitimate machine-health reader in the company |
| `COMMON`/`CATEGORY`/`MODEL` **drafts** | company-wide authority only — company-private material |
| `SITE` rows | readers whose authority covers that site |
| `MACHINE` rows | readers whose authority covers the machine's site |

Authority resolution: direct site assignments cover their site; **project
authority covers its authorized child sites**; head-office authority descends
through projects to their sites. Explicitly authorized company-wide access is
preserved. Detail and version reads authorize their owning resource the same
way — a scoped reader probing another site's private configuration receives
404 (no existence leak), never the resource. Browsing the shared starter
library (`MACHINERY_LIBRARY_VIEW` at any machinery department) is a separate
authority from reading tenant site/machine configuration; an operation grant
alone never substitutes for the API permission check — both layers are
verified independently.

### `GET /machinery/health/checklist-templates/:id`
Template detail incl. current revision metadata, `latestRevision`, `version`
(optimistic-concurrency counter), library provenance.

### `PATCH /machinery/health/checklist-templates/:id`
`expectedVersion` required. Metadata edits anytime; **`items` edits only while
DRAFT or while a revision draft is open** — published content is immutable.
Editing items of a library-imported template sets `locallyModified: true`.
Editing `recurrenceJson` on a published template in a way that extends a
mandatory interval is weakening and requires the review trail (§4).

**`recurrenceJson` bounded schema** (validated on write — free-form input is
rejected):

```json
{ "intervalDays": 30,
  "triggers": ["CALENDAR", "ENGINE_HOURS"],
  "ageBands": [
    { "upToHours": 1000, "intervalHours": 250 },
    { "upToHours": 5000, "intervalHours": 500 }
  ] }
```

- Only `intervalDays`, `intervalHours`, `triggers`, `ageBands` are accepted;
  any other field → 400.
- Intervals are positive integers ≤ 100000. `intervalDays` and
  `intervalHours` are contradictory as primaries — use one.
- `triggers` ∈ `ENGINE_HOURS | CALENDAR | KILOMETERS | COMMISSIONING |
  REPAIR_COMPLETED | RELOCATION`, non-empty, unique, at most 6.
- `ageBands` 1–8 bands, strictly ordered non-overlapping bounds, one
  consistent bound unit (`upToHours` or `upToDays`), each band carrying
  exactly one interval kind.
- A recurrence with neither interval nor age bands is rejected as
  meaningless. `null` means non-recurring.
- Recurrence is versioned with the checklist: draft edits never mutate the
  effective published recurrence; weakening analysis compares the published
  baseline against the proposed draft at publish time (interval extension,
  removal, clearing, trigger removal, age-band gaps, effective-window
  narrowing) — never a self-comparison.

### `POST /machinery/health/checklist-templates/:id/revisions`  → 201
Opens a revision draft on a **PUBLISHED** template: copies current published
items into an unpublished working row at `latestRevision + 1`.
`{ "expectedVersion": 2 }` → `{ "revision": 2, "draft": true, "version": 3 }`.
The returned `version` is the template's optimistic-concurrency counter after
the draft opens — chain it as `expectedVersion` on subsequent edits.
409 if a draft is already open.

### `POST /machinery/health/checklist-templates/:id/publish`
`{ "expectedVersion": 3 }` → `{ "published": true, "revision": 2, "weakeningDetected": false }`.

- Optimistic concurrency: stale `expectedVersion` → 409 `MACHINERY_VERSION_CONFLICT`;
  exactly one concurrent publication wins.
- Weakening analysis runs against the current published revision (§4); unreviewed
  weakening → 409 `MACHINERY_WEAKENING_REVIEW_REQUIRED` with the finding list.
- Published revisions are immutable forever; historical reads stay available.

### `POST /machinery/health/checklist-templates/:id/retire`
`{ "expectedVersion": 4, "reason": "superseded by revised template" }` —
archival never destroys machines, versions, or evidence. Retired templates no
longer resolve.

### `GET /machinery/health/checklist-templates/:id/versions/:revision`
Pinned historical read of any revision, incl. weakening review metadata.

---

## 4. Weakening protection

Applies to **every** configuration path: item removal, item modification,
overlay replacement, binding changes, new template revisions, recurrence
extension, and overrides. Weakening kinds: severity lowered, hold effect
removed, required→optional, N/A newly allowed, evidence/competency weakened,
mandatory interval extended, critical item overridden by a more specific
template.

### `POST /machinery/health/checklist-templates/:id/weakening-reviews`  → 201
```json
{ "revision": 2, "notes": "independent review of severity reduction" }
```

`notes` minimum 10 characters. Review binding is exact and single-use:

- The review binds to the **exact draft revision and its content hash**.
  Any subsequent content edit — items, recurrence, applicability, effective
  window — invalidates the approval; publication then requires a fresh review.
  A review is never reusable for a different change or a later recurrence
  amendment.
- Only the currently-open unpublished draft revision is reviewable. Reviews
  against published revisions, retired templates, or non-existent drafts are
  rejected — the endpoint never rewrites published versions or historical
  decisions.
- Reviewer must hold `MACHINERY_CHECKLIST_CRITICAL_OVERRIDE_REVIEW` authority
  for the template scope and **must differ from every editor/proposer of the
  reviewed change** — separation of duties is enforced against the people who
  made the change, not the eventual publisher. Self-review is rejected with
  `SELF_REVIEW_PROHIBITED`.
- Publication atomically verifies `expectedVersion`, the reviewed draft
  revision, and the current content hash in one transaction; concurrent
  edit/review/publish races resolve deterministically — exactly one publisher
  wins, losers receive 409.
- Publication consults the recorded review; internal approval is never
  represented as permission to waive an applicable legal requirement.

---

## 5. Site/machine overrides

### `POST /machinery/health/overrides`  → 201
Requires effective `MACHINERY_CHECKLIST_OVERRIDE_PROPOSE` at the backing
machinery department (+ site-scoped `MACHINERY_CATEGORY_CONFIGURE`).

```json
{ "machineId": "machine-uuid",
  "action": "REMOVE",
  "itemKey": "travel_alarm",
  "reason": "machine-specific removal for documented cause" }
```

- `action` ∈ `ADD | REMOVE | MODIFY`; `ADD`/`MODIFY` carry `item` (full item schema).
- Exactly one of `machineId`/`siteId`. Site authority can never modify
  company-wide templates — overrides layer on top, scoped.
- Response includes `criticalityClass`: `STANDARD` or `CRITICAL_REVIEW`
  (weakening of a critical/verified-mandatory item).

### `POST /machinery/health/overrides/:id/submit` — `{ "expectedVersion": 1 }`
Moves DRAFT → SUBMITTED. An override whose baseline template revision has
since changed is `STALE` and cannot be submitted as-is — it must be
re-proposed against the current baseline, so review decisions always bind to
the content they were computed from.

### `POST /machinery/health/overrides/:id/review`
```json
{ "decision": "APPROVED", "notes": "reviewed", "expectedVersion": 2 }
```
Reviewer must differ from the proposer (`SELF_REVIEW_PROHIBITED`) and hold
review authority; `CRITICAL_REVIEW` class additionally requires
`MACHINERY_CHECKLIST_CRITICAL_OVERRIDE_REVIEW`. Approved overrides apply in
resolution immediately; rejection preserves the prior state. When a newer
override for the same scope+item is approved, the prior one becomes
`SUPERSEDED` — replacement history is preserved, never deleted.

**Baseline classification**: weakening is classified against the union of the
applicable published templates for the override's purpose (site overrides
compare against what resolution would actually produce for machines at that
site — the earlier "no machineId ⇒ STANDARD" gap is closed). REMOVE/MODIFY
against a key absent from the union fails closed with a clear error; `ADD`
reusing an existing key is treated as a replacement and compared like MODIFY.
Ambiguity in the applicable baseline never classifies as harmless.

### `GET /machinery/health/overrides?machineId=&siteId=&status=&cursor=&limit=` / `GET /machinery/health/overrides/:id`
List/detail with proposer, reviewer, decision, and audit metadata.

---

## 6. Document requirements

### `POST /machinery/health/document-requirements`  → 201
`MACHINERY_CATEGORY_CONFIGURE`@COMPANY.

```json
{ "documentTypeId": "doctype-uuid",
  "categoryId": "cat-uuid",
  "machineTypeKey": null,
  "ownershipKind": null,
  "siteId": null,
  "requiredAtStage": "REGISTRATION",
  "verificationRequired": true,
  "blocking": false,
  "validityWindowDays": null,
  "reminderLeadDays": 30 }
```

- Reuses `MachineryDocumentType` — never a parallel register. Created as DRAFT;
  activate via PATCH `status: "ACTIVE"`.
- `ownershipKind` ∈ `OWNED | RENTED | PROVIDED | null` (null = all).
- `requiredAtStage` ∈ `REGISTRATION | OPERATIONAL`; `blocking` decides whether
  absence blocks the stage. **Imported/Draft requirements change nothing**
  about existing acceptance behavior.
- `validityWindowDays` is a company review-due policy, distinct from issuer
  expiry — no certificate validity is invented when the issuer supplied none.

### `PATCH /machinery/health/document-requirements/:id` / `GET /machinery/health/document-requirements?...`
Optimistic concurrency via `expectedVersion`; lifecycle `DRAFT → ACTIVE → RETIRED`.

---

## 7. Resolution previews (read-only, deterministic)

### `GET /machinery/health/machines/:machineId/checklist-preview?purpose=PRE_USE`
`MACHINERY_MACHINE_READ` at the machine's scope.

```json
{ "status": "RESOLVED",
  "items": [
    { "item": { "key": "travel_alarm", "...": "..." },
      "origin": { "templateId": "...", "revision": 1, "scopeLevel": "CATEGORY" },
      "applicabilityState": "APPLIES" }
  ],
  "compositionExplanation": ["category template 'earthmoving_pre_use_acme' r1 contributed 12 items", "approved machine override removed item 'x'"],
  "ambiguity": [] }
```

- `status` ∈ `RESOLVED | CONFIGURATION_GAP | AMBIGUOUS_CONFIGURATION`.
  No applicable published template → explicit gap, **never** a fabricated pass.
  Equal-priority collisions → ambiguity with the conflicting template ids.
- `applicabilityState` ∈ `APPLIES | NOT_APPLICABLE | UNRESOLVED` — missing
  machine attributes (e.g. null energy type for an engine-required item)
  surface as `UNRESOLVED`, never silent omission.
- Deterministic precedence: `MACHINE > SITE > MODEL > CATEGORY > COMMON`;
  duplicate item keys resolve to the most specific origin; approved overrides
  apply last and are explained.

### `GET /machinery/health/machines/:machineId/document-compliance-preview`

```json
{ "requirements": [
    { "documentTypeKey": "registration_certificate",
      "state": "VALID",
      "accessRestricted": true,
      "machineDocumentId": null,
      "issuerExpiryAt": null,
      "reviewDueAt": "2026-09-01T00:00:00.000Z" } ],
  "summary": { "MISSING": 1, "VALID": 2, "EXPIRED": 0 } }
```

- `state` ∈ `MISSING | AWAITING_VERIFICATION | VALID | EXPIRED | REJECTED |
  NOT_APPLICABLE | UNRESOLVED_APPLICABILITY`.
- **Sensitive-evidence protection**: readers without the document type's
  sensitive-operation authority receive `accessRestricted: true` and
  `machineDocumentId: null` — no document ids, financial values, storage
  paths, or download URLs ever leak through previews. State evaluation itself
  is access-blind (existence/validity is not sensitive; identity is).

---

## 8. Errors and concurrency

| Code | When |
|---|---|
| `MACHINERY_VALIDATION` | field-level validation failures (`field` in message prefix) |
| `MACHINERY_CONFLICT` | duplicate key, revision draft already open |
| `MACHINERY_VERSION_CONFLICT` | stale `expectedVersion` |
| `MACHINERY_WEAKENING_REVIEW_REQUIRED` | unreviewed weakening at publish |
| `SELF_REVIEW_PROHIBITED` | editor reviewing own weakening / proposer reviewing own override |
| `OPERATION_NOT_ASSIGNED` | operation not effective at any backing department |
| `MACHINERY_ENTITY_NOT_FOUND` | tenant-scoped miss (never cross-tenant disclosure) |

All list endpoints are cursor-paginated and bounded; writes are transactional
with audit rows in the same transaction.
