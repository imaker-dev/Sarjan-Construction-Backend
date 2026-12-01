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

`getEffectiveOperations(companyId, employeeId)` returns the union of:

1. **DEPARTMENT** — `ACTIVE` ops on `ACTIVE` departments where the employee
   holds an open membership (`endedAt IS NULL`), minus `INACTIVE`/`REVOKED`
   employee overrides.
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
| `POST/DELETE/PATCH /employees/:id/operations*`   | Company-wide `OPERATION_EMPLOYEE_ASSIGN`, **or** `operationManage` ON **plus** an in-boundary backing rule: the operation must be `ACTIVE`-enabled on an `ACTIVE` member department **and every such backing department must sit inside the caller's boundary**. An employee whose coverage comes (even partly) from an out-of-boundary department cannot have that op toggled by a scoped caller — fail closed. |

`PROJECT_INCHARGE` / `PROJECT_DIRECTOR` templates carry `OPERATION_CONFIGURE`,
`OPERATION_EMPLOYEE_ASSIGN`, and `EMPLOYEE_INVITE` — the keys alone grant
nothing; every scoped path still requires the matching company delegation
switch. `HO_ADMIN` and all other scoped templates carry none of them.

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
  (`SAFETY` domain + `PROJECT_SAFETY_REPORT_VIEW`); other categories keep the
  full non-sensitive inheritable set for their scope.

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
