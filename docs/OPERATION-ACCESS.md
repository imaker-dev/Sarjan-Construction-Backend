# Operation Access — Catalogue Metadata, Inheritance & Inspection

How business-operation authorization works after the access-hardening change:
what the catalogue metadata means, the exact effective-operation rules, and the
project/site inspection endpoints.

## Catalogue metadata (`OperationCatalogueEntry`)

| Field                   | Meaning                                                                                                                                                                                                                                                                                               |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sensitive`             | Never inheritable by roles; requires dept enablement + direct grant.                                                                                                                                                                                                                                  |
| `appliesTo`             | Department scopes the operation may be enabled on (`COMPANY`, `HEAD_OFFICE`, `PROJECT`, `SITE`). Enabling an op on a dept whose `scopeType` is not listed is rejected with a validation error.                                                                                                        |
| `leadershipInheritable` | Whether PROJECT-scoped `PROJECT_DIRECTOR` / `PROJECT_INCHARGE` assignments inherit the op from departments under their projects/sites. **Defaults `false`** — only explicitly reviewed, project-relevant ops are `true`. Approval, payment, payroll, and other high-impact ops are never inheritable. |

New catalogue rows default to `appliesTo=[COMPANY]`, `leadershipInheritable=false`.
Eligibility is never inferred from key prefixes, domain names, or
`sensitive=false`. Migration `20261130000000_operation_scope_metadata` holds the
explicit reviewed backfill.

Platform admin create:

```http
POST /api/v1/platform/operations
{
  "key": "SITE_RISK_REGISTER",
  "domain": "SAFETY",
  "name": "Site risk register",
  "appliesTo": ["COMPANY", "HEAD_OFFICE", "PROJECT", "SITE"],
  "leadershipInheritable": true
}
```

`leadershipInheritable: true` combined with `sensitive: true` is rejected.

## Effective-operation rules

`getEffectiveOperations(companyId, employeeId)` returns the union of the
per-department evaluations (see "Scoped employee-operation rows" below —
overrides may be global or department-scoped, and the union can overstate
site-level access, so authorization always evaluates the target department
via `getEffectiveOperationsAtDepartment`):

1. **DEPARTMENT** — `ACTIVE` ops on `ACTIVE` departments where the employee
   holds an open membership (`endedAt IS NULL`), minus applicable
   `INACTIVE`/`REVOKED` employee overrides (global rows apply everywhere,
   scoped rows only at their own department).
2. **DIRECT** — `ACTIVE` `EmployeeOperation` rows **only while dept-backed**:
   the op must still be enabled on an ACTIVE department the employee belongs
   to. A direct row alone grants nothing — ending the membership, disabling
   the dept op, or deactivating the dept removes access on the next check.
3. **ROLE** — live-resolved coverage, minus overrides:
   - _PD/PI_: ops that are `ACTIVE`-enabled on ACTIVE departments scoped to
     the assigned project(s) or their child sites, **and** marked
     `leadershipInheritable`, non-sensitive, and valid for that dept's scope.
     A project assignment covers child sites, never another project. A PD may
     hold assignments on multiple projects. Revocation takes effect on the
     next check.
   - _Finance roles_: unchanged — non-sensitive ops in
     `FINANCE_OPERATION_DOMAINS` + `PROJECT_DASHBOARD_VIEW`.

**Direct-grant admission** (`POST /employees/:id/operations` and toggling a
grant `ACTIVE`): requires an active same-company employee with an open
membership in an ACTIVE department that has the op `ACTIVE`-enabled **and**
valid for that dept's `scopeType`. There is no override bypass — leadership
coverage is the separate approved path for PD/PI.

## Authorization of configuration routes

Operation routes are authenticated + tenant-guarded; the service resolves the
real scope target from the path resource and re-asserts authorization there —
a client-supplied scope is never trusted.

| Route family                                     | Authorization                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /operations` (catalogue)                    | `OPERATION_READ` at `COMPANY` scope, else at **any** scope (read-only global metadata needed for dept-op screens).                                                                                                                                                                                                                                                                                               |
| `GET /departments/:id/operations`                | `DEPARTMENT_READ` at the department's **own** scope target — a project/site-scoped grant reads its own departments; company grants cover via the scope chain.                                                                                                                                                                                                                                                    |
| `POST/DELETE/PATCH /departments/:id/operations*` | Company-wide `OPERATION_CONFIGURE`, **or** the company `operationManage` delegation switch ON **plus** `OPERATION_CONFIGURE` at the department's own scope. Delegation applies only to `PROJECT`/`SITE` departments — company/head-office departments are never delegated (`403 DELEGATION_NEVER`; flag off → `403 DELEGATION_DISABLED`).                                                                        |
| `GET /employees/:id/operations`                  | Company-wide `EMPLOYEE_READ`, or `EMPLOYEE_READ` at the scope of at least one department where the employee holds an open membership.                                                                                                                                                                                                                                                                            |
| `POST/DELETE/PATCH /employees/:id/operations*`   | Company-wide `OPERATION_EMPLOYEE_ASSIGN`, **or** `operationManage` ON **plus** an in-boundary backing rule: the operation must be `ACTIVE`-enabled on an `ACTIVE` member department, and the write applies **per in-boundary backing department** (see scoped writes below). An explicit `departmentId` is validated as a backing department inside the caller's boundary. Nobody — including company admins — may mutate their own operation rows (`403 SELF_OPERATION_MUTATION`). |
| `POST /employees/:id/operations/bulk-status`     | Same authorization evaluated **per key** before any write; the whole valid request applies in one transaction — any invalid or unauthorized item rejects the request with `422 BULK_OPERATION_VALIDATION` (`details.errors` per key) and zero partial changes. Rows are upserted by natural key, so retries converge — re-sending is always safe. |
| `GET /employees/:id/operations/audit`            | Same read gate as `GET /employees/:id/operations`, plus per-event scope filtering: events carrying a `departmentId` attribution are visible only when the caller is authorized at that department's scope; unattributed legacy events are visible to company-wide readers only. Keyset pagination on `(occurredAt, id)`, `limit` 1–200. |

`PROJECT_INCHARGE` / `PROJECT_DIRECTOR` templates carry `OPERATION_CONFIGURE`,
`OPERATION_EMPLOYEE_ASSIGN`, and `EMPLOYEE_INVITE` — the keys alone grant
nothing; every scoped path still requires the matching company delegation
switch. `HO_ADMIN` and all other scoped templates carry none of them.

## Scoped employee-operation rows (departmentId)

`EmployeeOperation` rows come in two shapes:

- **Global** (`departmentId NULL`) — the pre-Machinery semantics. Every row
  written before the Machinery milestone is global. A global
  `INACTIVE`/`REVOKED` row suppresses the key everywhere; a global `ACTIVE`
  row is a direct grant (still dept-backed per the admission rule).
- **Scoped** (`departmentId` set) — suppresses or grants the key **only at
  that department**. Membership inheritance and PD/PI leadership coverage are
  both evaluated per department, so a scoped `INACTIVE` row at site A never
  bleeds into site B. An `ACTIVE` scoped row is never a deny.

Uniqueness is enforced by partial unique indexes — one global row per
`(company, employee, key)` and one scoped row per `(company, employee, key,
department)` — and writes use scope-aware `ON CONFLICT … WHERE` upserts, so
concurrent writes neither duplicate rows nor abort each other's transactions.

**Scoped writes.** A company-wide caller omitting `departmentId` writes a
single global row (backward compatible). A scoped caller omitting it writes
one scoped row **per backing department inside their boundary** — backing
departments outside the boundary do not fail the request but are not written;
the response `targets`/`scopes` arrays show exactly what changed. An explicit
`departmentId` is validated: it must be a backing department and inside the
caller's boundary (`404 EMPLOYEE_OPERATION` when not backed, `403` when out
of boundary).

**Resolution consequences.** The union view (`getEffectiveOperations`) shows
a key while *any* department covers it — authorization must therefore always
evaluate the actual target department (`getEffectiveOperationsAtDepartment`),
never the union. A disable persists across resend, reconciliation, suspension,
and reinstatement: scoped rows survive membership end and rejoin. Transfer to
another department follows fresh-assignment policy — full coverage at the new
department because the old disable is scoped to the department left behind.

## Disable / re-enable semantics

- A department operation set `INACTIVE` stops being effective **immediately** —
  effective ops are resolved live, never cached.
- Re-enabling restores inherited coverage for all members **except** those with
  a persisting `INACTIVE`/`REVOKED` employee override. An explicit per-employee
  suppress is an auditable decision and is never silently undone by a
  department-level re-enable.
- Employees placed in a department receive all currently enabled,
  scope-applicable operations **by derivation** (rule 1) — no assignment rows
  are materialized on placement.
- `SAFETY`-category departments seed only the safety operation set at creation
  (`SAFETY` domain + `PROJECT_SAFETY_REPORT_VIEW`); `MACHINERY`-category
  departments seed the exact versioned 280-key Machinery bundle
  (`MACHINERY_OPERATION_BUNDLE_V1`, including the reviewed sensitive keys —
  they reach members through inheritance only, never role coverage); other
  categories keep the full non-sensitive inheritable set for their scope.

## Inspection endpoints

```
GET /api/v1/org/projects/{id}/effective-operations?cursor=&limit=
GET /api/v1/org/sites/{id}/effective-operations?cursor=&limit=
```

- `ORG_PROJECT_READ` / `ORG_SITE_READ` at the requested scope; same-company
  parent check (unknown/cross-company scope → 404).
- Project view: departments scoped to the project **or its sites** + PD/PI
  leadership coverage on that project.
- Site view: departments scoped to the site + PD/PI coverage inherited from
  the parent project.
- Keyset pagination on `(employeeId, operationKey)`; `limit` 1–200
  (default 50). Pass `nextCursor` back as `cursor`.

Item shape:

```json
{
  "employeeId": "…",
  "employeeCode": "EMP-1",
  "displayName": "…",
  "operationKey": "DAILY_SITE_REPORT_SUBMIT",
  "name": "Daily Site Report",
  "domain": "PROJECT_REPORTS",
  "sensitive": false,
  "leadershipInheritable": true,
  "source": "ROLE",
  "inherited": true,
  "department": { "id": "…", "code": "S1", "name": "Site 1 Dept", "scopeType": "SITE" },
  "roleAssignment": {
    "id": "…",
    "roleKey": "PROJECT_DIRECTOR",
    "scopeType": "PROJECT",
    "projectId": "…"
  }
}
```

`source` is `DEPARTMENT` (inherited via membership), `DIRECT` (explicit
dept-backed grant), or `ROLE` (PD/PI coverage). Only safe identity fields are
returned; no contact details, no cross-project rows.

---

## Scoped machinery collaboration — eligibility basis (Machine Health Phase A)

Scoped (`departmentId` non-null) machinery-domain operation grants written
after Phase A carry a recorded **eligibility basis** and optional `expiresAt`:

| Basis | Meaning |
|---|---|
| `MEMBER_TARGET_DEPT` | active membership at the target department |
| `LEADERSHIP_COVERAGE` | PI/PD leadership currently covers the target department (site-scoped departments resolve through their site's project) |
| `CROSS_DEPT_SITE_MEMBERSHIP` | active membership at another ACTIVE department of the same site — the sanctioned Safety-collaborator path; fake Machinery membership is never required |

**Write-time rules** (all enforced, nothing silently rewritten for other
domains — non-machinery writes keep the legacy write gate byte-for-byte):

1. ACTIVE same-company employee target; self-mutation prohibited.
2. The operation must be enabled (ACTIVE) at the target department — writes
   to departments where the key is disabled are rejected.
3. The writer's scope/delegation authority is evaluated exactly as before
   (company-wide `OPERATION_EMPLOYEE_ASSIGN` or delegated in-boundary).
4. A valid basis must exist at write time and is stamped on the row.
5. `expiresAt` may only tighten a grant — it never substitutes for live
   eligibility.

**Use-time re-verification**: every evaluation of a stamped scoped row
re-checks the basis against live organizational state. Membership end or
transfer, department deactivation, leadership loss, or explicit disable remove
the authority **immediately** — no revoke write needed. Explicit disables
(INACTIVE/REVOKED rows) dominate everything, unchanged.

**Existing-row compatibility**: rows written before Phase A have
`eligibilityBasis = NULL` and keep legacy self-backing semantics exactly —
they are never silently re-based, and no data migration rewrites them. The
schema change is additive-only (`eligibilityBasis` varchar(40) nullable,
`expiresAt` timestamptz nullable); no backfill is required or performed. An
ACTIVE re-grant through the write path recomputes and stamps the basis going
forward; INACTIVE/REVOKED rows are never re-stamped.

**Company-level administration** is unchanged: company-wide writers produce
global (`departmentId` NULL) rows through the existing authorized path —
global rows carry no basis and behave exactly as before.

---

## Self-approval policy — a separate, orthogonal axis

Operation authority decides **who may act**; the company self-approval policy
decides whether the actor may be **the same person who created the item**.
The two never substitute for each other:

- Enabling a self-approval grant never confers any operation, permission, or
  scope. Every wired decision path evaluates API permission first, then the
  effective operation at the backing/routed department (with the live
  eligibility re-verification described above), then all domain gates — and
  only then the separation-of-duties check the policy can relax.
- A missing operation surfaces as the normal authority error, never as a
  self-approval error. The policy read endpoint's `requiredAuthority` field
  documents, per action, exactly which approval authority would still be
  missing after the grant is enabled.
- PI/PD self-approval coverage resolves through **live role assignments**
  (active, temporally valid, unrevoked) scoped to the item's actual
  project/site — the same live-evaluation discipline as operation authority.
  Grant revocation, membership end, or role expiry close access immediately
  for all open items; nothing is pinned at submission time.

The full contract — closed action catalogue, actor types, versioned/audited
writes, exact payloads, effective-scope table, and examples — lives in
`docs/SELF-APPROVAL-POLICY-API.md`.
