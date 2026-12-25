# Machinery Availability, Requests, Booking & Allocation — Implementation Plan

**Status:** plan only — no code, migration, seed, reconcile, deploy, or commit.
**All APIs are PROPOSED.** Verified against `rule.md`, `AGENTS.md`,
`prisma/schema.prisma`, `src/modules/setup/machinery-bundle.ts`,
`src/modules/setup/reconcile.ts`, `src/modules/department/repository.ts`,
`src/modules/employee/{repository,service}.ts`,
`src/modules/machinery/{competency-service,clearance-service,inspection/*}.ts`,
`src/modules/operation/assignment.ts`, `src/modules/notification/*`, and
`prisma/migrations/20270207000000_machinery_phase1_catalogue` +
`20261118140000_leave_request_no_overlap_exclusion`.

User flow preserved: departments browse machine status → submit work
requests → Machinery accepts/rejects/holds → accepted slots are reserved →
handover/use → completion/return releases the allocation.

Out of scope: dashboards, charts, fuel accounting, rental accounting,
frontend, full machine-operation records (Group 9 beyond the three reused
keys), cross-site transfer workflows.

---

## 1. Verified existing vs missing

### 1.1 Catalogue keys (verified from the migration + bundle)

Groups 6–8 of `machinery-bundle.ts` already catalogue the request surface —
`BUSINESS_PENDING` (catalogue + provisioning exist, no routes/services).

| Requirement                  | Key(s)                                                                                                                              | `leadershipInheritable` (verified)                       |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Browse availability/schedule | `MACHINERY_AVAILABILITY_VIEW`, `MACHINERY_SCHEDULE_VIEW`                                                                            | TRUE                                                     |
| Request CRUD                 | `MACHINERY_REQUEST_VIEW/CREATE/UPDATE/SUBMIT/CANCEL`                                                                                | TRUE                                                     |
| Reviewer actions             | `MACHINERY_REQUEST_REVIEW`, `MACHINERY_REQUEST_CLARIFICATION_REQUEST`, `MACHINERY_REQUEST_ALTERNATIVE_PROPOSE`                      | TRUE                                                     |
| **Accept**                   | `MACHINERY_REQUEST_ACCEPT`, `MACHINERY_REQUEST_PARTIALLY_ACCEPT`                                                                    | **TRUE — PI/PD leadership inherits**                     |
| Reject                       | `MACHINERY_REQUEST_REJECT`                                                                                                          | **FALSE**                                                |
| Requester responses          | `MACHINERY_REQUEST_CLARIFICATION_RESPOND`, `MACHINERY_REQUEST_ALTERNATIVE_ACCEPT`                                                   | TRUE                                                     |
| Booking admin                | `MACHINERY_BOOKING_QUEUE_VIEW`, `MACHINERY_BOOKING_CONFLICT_VIEW`, `MACHINERY_BOOKING_PRIORITY_CHANGE`, `MACHINERY_SCHEDULE_ADJUST` | TRUE; `MACHINERY_BOOKING_QUEUE_OVERRIDE` FALSE           |
| Reservation                  | `MACHINERY_RESERVATION_CREATE`, `MACHINERY_RESERVATION_CANCEL`                                                                      | TRUE                                                     |
| Allocation                   | `MACHINERY_ALLOCATION_VIEW/CREATE/CANCEL` TRUE; `ALLOCATION_APPROVE/REJECT` FALSE; `ALLOCATION_VOUCHER_*`                           | mixed                                                    |
| Operator + arrival           | `MACHINERY_OPERATOR_ASSIGN/REASSIGN/ASSIGNMENT_END`, `MACHINERY_ARRIVAL_CONFIRM`, `MACHINERY_ARRIVAL_ISSUE_REPORT`                  | TRUE                                                     |
| Minimal usage events         | `MACHINERY_OPERATION_VIEW/START/CLOSE`, `MACHINERY_OPERATION_EXTENSION_REQUEST`                                                     | TRUE; `EXTENSION_APPROVE` TRUE, `EXTENSION_REJECT` FALSE |
| Config                       | `MACHINERY_BOOKING_RULES_CONFIGURE`, `MACHINERY_PRIORITY_RULES_CONFIGURE`, `MACHINERY_ALLOCATION_RULES_CONFIGURE`                   | per catalogue                                            |

### 1.2 Genuine gaps → bundle V6 (additive only; V1–V5 never mutate)

| New key                    | Why                                                    |
| -------------------------- | ------------------------------------------------------ |
| `MACHINERY_REQUEST_HOLD`   | ON_HOLD is a distinct reviewer decision; no key exists |
| `MACHINERY_REQUEST_RESUME` | resume-review counterpart                              |

Both proposed `leadershipInheritable=FALSE` (a hold blocks someone's work;
inheriting that silently to leadership is wrong — REJECT precedent).
`MACHINERY_ALLOCATION_NO_SHOW` is **not** added: `ALLOCATION_CANCEL` with
`reason=NO_SHOW` covers it. Extension reuse `MACHINERY_OPERATION_EXTENSION_*`
— no new keys.

### 1.3 Existing infrastructure reused verbatim

- `evaluateReadiness(companyId, machineId, now, tx?)` →
  `{state: READY|READY_WITH_ADVISORY|UNKNOWN_CONFIGURATION_GAP|NOT_READY,
blockers[], advisories[], configurationGaps[]}` — callable in-tx.
- `MachineCompetencyApplicability` + `MachineCompetencyService.evaluate /
evaluateMany(companyId, employeeId(s), machine)` — real qualification
  model: `competency='OPERATOR'`, `status=APPROVED`, scope dims
  (`categoryId/machineTypeKey/manufacturerKey/modelKey`, null=any) must
  match the machine, backing `EmployeeDocument` must be VERIFIED +
  unexpired **re-evaluated at use time**, `validFrom/validUntil`.
- Membership window: `startedAt<=now && (endedAt IS NULL OR endedAt>now)`
  - `suspendUntil` + ACTIVE dept/employee.
- `getEffectiveOperationsAtDepartment` + `assertMachineryOperationAtDepartment`;
  `EmployeeOperation` grant bases incl. `CROSS_DEPT_SITE_MEMBERSHIP`.
- Membership lifecycle: `ensurePlacementRoleAssignment` (grant on join),
  `revokeRoleAssignmentsForKeys` + `activeCategoryCount` cascade on
  membership end (`employee/service.ts` ~2505), `endActiveMemberships`
  on deactivation.
- Placement-gated role map `repository.ts:30` (`MACHINERY→MACHINERY_STAFF`,
  `SAFETY→SAFETY_REVIEWER`).
- Outbox (`tx.outboxEvent.create`, unique `eventKey`, `recipientPrincipalIds`,
  code-only `summary`), durable inbox, WS gateway,
  `registerAccessRevalidator`, verified-email pipeline.
- `piPdRecipients(companyId, projectId, siteId)`, `memberPrincipals`,
  `auditEntry`, `resolveSequenceCode`.
- `btree_gist` + `EXCLUDE USING gist` precedent (leave_request migration).
- `MachineInspectionSettings` singleton-per-company precedent.
- Composite-FK pattern: `@@unique([id, companyId])` + relation
  `fields:[x,companyId] references:[id,companyId]` (used by
  `MachineCompetencyApplicability`).

### 1.4 Missing entirely (this milestone builds)

`MachineRequest`, `MachineRequestAlternative`, `MachineRequestEvent`,
`MachineAllocation`, `MachineAllocationEvent`, `MachineBookingSettings`;
requester REST permission + role template + provisioning wiring;
availability projection service; booking worker; notification titles;
`RoleAssignment.grantedVia` column.

---

## 2. Separate state facets — never conflated

| Facet                  | Truth                                      | Requestable?                        |
| ---------------------- | ------------------------------------------ | ----------------------------------- |
| Registration           | `Machine.status` + `registerState`         | `REGISTERED` + `ACTIVE_ENTRY` only  |
| Condition              | `initialCondition` + `MachineDamageReport` | informational; CRITICAL/hold blocks |
| Health readiness       | `evaluateReadiness()` live                 | `READY`/`READY_WITH_ADVISORY` only  |
| Placement              | `MachinePlacement` OPEN                    | blocks                              |
| Maintenance            | `MachineMaintenanceEpisode`                | **consistently blocking** — see §8  |
| Request lifecycle      | `MachineRequest.status`                    | —                                   |
| Reservation/allocation | `MachineAllocation.status`                 | reserves interval                   |
| Actual usage/custody   | `MachineAllocation` handover/use fields    | never inferred                      |

### Derived display status (computed per evaluation, never stored)

```
registerState=RETIRED                    → RETIRED (visible, not requestable)
registerState=DEACTIVATED_ENTRY          → DEACTIVATED
machine.status≠REGISTERED                → NOT_REQUESTABLE
active safety hold / open critical defect→ BLOCKED_SAFETY
OPEN placement                           → AT_LOCATION (kind: GARAGE|WORKSHOP|OFFSITE)
open maintenance episode                 → UNDER_MAINTENANCE
readiness NOT_READY / CONFIGURATION_GAP  → NOT_READY / READINESS_UNKNOWN
open custody (HANDED_OVER|IN_USE) AND
  now > reservedEndAt                    → LATE_RETURN   // distinct, never hidden under ENGAGED
open custody AND now <= reservedEndAt    → ENGAGED (expectedRelease)
RESERVED overlapping now (pre-handover)  → RESERVED_NOW
next RESERVED in future                  → RESERVED_UPCOMING
otherwise                                → AVAILABLE
```

Response exposes `displayStatus` **plus** facets and `blockers[]`.
Crucially: `availabilityNow` and `requestedSlot` are **separate fields** —
a machine can be `AVAILABLE` now while `requestedSlot.available=false`
(future reservation), and `RESERVED_UPCOMING` tomorrow while `AVAILABLE`
today. Unknown actual usage stays `null` — acceptance time and scheduled
start are never presented as running time.

---

## 3. Requester provisioning — executable lifecycle

### 3.1 Least-privilege REST permission (justified)

`MACHINERY_MACHINE_READ` currently gates machines list/detail **plus**
`/submissions`, `/events`, `/qr/print`, `/scan`, `/lookup`,
`/machinery-providers`, `/machinery-categories`, `/machinery-document-types`.
That is broader than the request portal needs (review internals, QR
reissue surface, provider registry).

**Proposed:** new permission code `MACHINERY_REQUEST_PORTAL` — coarse gate
for availability reads + request endpoints + requester-visible allocation
summaries only. The separate **operation gate remains authoritative** —
the REST permission never replaces it (rule.md layering preserved).

| Route group                                         | REST permission                                                     | Operation gate                                    |
| --------------------------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------- |
| `/machines/availability*`, `/machines/:id/schedule` | `MACHINERY_REQUEST_PORTAL` OR `MACHINERY_MACHINE_READ`              | `AVAILABILITY_VIEW`/`SCHEDULE_VIEW` @ member dept |
| `/machinery-requests*` (requester side)             | `MACHINERY_REQUEST_PORTAL`                                          | `MACHINERY_REQUEST_*` @ requesting dept           |
| `/machinery-requests/inbox`, decisions              | `MACHINERY_MACHINE_READ`                                            | reviewer ops @ backing machinery dept             |
| `/machinery-allocations*`                           | `MACHINERY_REQUEST_PORTAL` (safe summaries) / `MACHINE_READ` (full) | `ALLOCATION_VIEW`                                 |

`MACHINERY_REQUEST_PORTAL` is added to `MACHINERY_STAFF_API_PERMISSIONS`
and the PI/PD/admin templates alongside (they need portal reads too);
it does **not** include `DOCUMENT_UPLOAD`/`DOCUMENT_LINK` — requester
attachments reference already-uploaded document IDs, and upload authority
stays wherever each principal already holds it.

### 3.2 Role template

New system template `MACHINERY_REQUESTER` (scopeShape SITE):
`['MACHINERY_REQUEST_PORTAL', 'NOTIFICATION_READ']` — nothing else.

### 3.3 Provisioning paths (all reusing existing mechanisms)

`RoleAssignment` gains an additive column `grantedVia VARCHAR(20) NOT NULL
DEFAULT 'ADMIN'` — `'PLACEMENT'` marks rows the auto-grant paths created.
This is required for correct scoping of the cascade (see 3.4) — without it
the existing cascade already sweeps **manual** FINANCE/SAFETY/MACHINERY
grants today; the column fixes that latent bug for all gated roles.
Backfill: existing rows → `'ADMIN'` (conservative: never auto-revoked).

| Lifecycle event                                                | Mechanism                                                                                                                                                                                                                                                                                                                                                                                                                               |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **New department created** (non-Machinery)                     | `seedDefaultOperations` already emits requester keys (they are `leadershipInheritable=TRUE`, `appliesTo` covers SITE/PROJECT) — with the §10 surgical exclusion applied, the seeded set is exactly the requester allowlist                                                                                                                                                                                                              |
| **Existing departments** (pre-Phase-1)                         | **Verified gap:** the catalogue migration inserts `OperationCatalogueEntry` rows only — it never wrote `DepartmentOperation` for non-Machinery depts, and `reconcileMachineryDepartmentOps` filters `category='MACHINERY'`. New additive `reconcileRequesterDepartmentOps` backfills the nine requester keys onto all existing ACTIVE non-Machinery depts (`ON CONFLICT DO NOTHING` — preserves intentional disables and custom states) |
| **Membership created / transferred in**                        | `ensureRequesterRoleAssignment(tx, …)` — same tx as membership create: if the dept has ACTIVE `DepartmentOperation(MACHINERY_REQUEST_CREATE)` → create `RoleAssignment(MACHINERY_REQUESTER, site scope, grantedVia='PLACEMENT')`, audited. Mirrors `ensurePlacementRoleAssignment`                                                                                                                                                      |
| **Membership ended / transferred out**                         | Extend the existing cascade (`employee/service.ts:2505`): `activeRequesterMembershipCount` = current memberships in ACTIVE depts holding ACTIVE `MACHINERY_REQUEST_CREATE`; when it reaches 0 → `revokeRoleAssignmentsForKeys([MACHINERY_REQUESTER])` **restricted to `grantedVia='PLACEMENT'`** — manually granted requester roles survive                                                                                             |
| **Employee suspended/deactivated**                             | existing `revokeAssignmentsForPrincipal` on deactivation; suspension fails the live membership-window check immediately regardless of role                                                                                                                                                                                                                                                                                              |
| **DepartmentOperation disabled** (`toggleDeptOperationStatus`) | member grant stops **immediately** — effective ops recompute live (`status='ACTIVE'` required); role row may persist but is inert. Re-enable restores member grants automatically                                                                                                                                                                                                                                                       |
| **Department deactivated**                                     | existing cascade ends memberships → requester-count cascade revokes placement roles                                                                                                                                                                                                                                                                                                                                                     |
| **Multiple memberships**                                       | one eligible membership sustains the role (count>0) — same `remaining>0 → continue` precedent                                                                                                                                                                                                                                                                                                                                           |
| **Independent manual grants**                                  | admin role assignment writes `grantedVia='ADMIN'` → never swept by the placement cascade                                                                                                                                                                                                                                                                                                                                                |

### 3.4 What this does NOT do

- No fake Machinery membership — requester ops anchor at the requester's
  own member dept.
- No document-linking/review authority in the requester role.
- The lingering-role window after dept-op disable is documented as inert
  (operation gate fails closed); a follow-up may cascade-revoke on dept-op
  disable — not required for correctness.

---

## 4. Reviewer authority & self-approval — documented policy

**Actual catalogue behavior (verified):** `MACHINERY_REQUEST_ACCEPT`,
`REVIEW`, `CLARIFICATION_REQUEST`, `ALTERNATIVE_PROPOSE`,
`RESERVATION_*`, `ALLOCATION_VIEW/CREATE/CANCEL`, `OPERATOR_*`,
`ARRIVAL_*`, `OPERATION_*`, `EXTENSION_APPROVE` are all
`leadershipInheritable=TRUE` → a principal with project/site leadership
coverage over the backing machinery department (PI/PD) gets them
effectively. `REJECT`, `ALLOCATION_APPROVE/REJECT`, `EXTENSION_REJECT`,
`QUEUE_OVERRIDE` are FALSE.

**Policy (single, explicit):**

1. **Decision authority = member grant at the backing machinery
   department.** Machinery dept employees review and decide through their
   own `memberGrant`.
2. **PI/PD may ACCEPT and conduct all review-adjacent actions
   (clarify/alternative/hold-_no_-… see below) via leadership coverage** —
   this matches the catalogue's reviewed inheritance intent ("PI/PD
   review in-boundary"). It is not a loophole; it is the designed path.
3. **REJECT, ALLOCATION_APPROVE/REJECT, EXTENSION_REJECT, QUEUE_OVERRIDE
   always require machinery-dept member grant or an explicit
   EmployeeOperation grant** — leadership never satisfies them.
4. **Self-approval is impossible:** every decision path enforces
   `decisionByPrincipalId != requesterPrincipalId` server-side →
   `403 SELF_DECISION_DENIED`, regardless of authority source. A requester
   who is also a machinery member or PI/PD cannot decide their own
   request.
5. **Explicit cross-dept grants** (`EmployeeOperation`, basis
   `CROSS_DEPT_SITE_MEMBERSHIP`, eligibility re-verified at use) remain
   the authorized path for e.g. an HO machinery coordinator.

**Proposed provisioning change (targeted, documented):** the generic
non-Machinery `seedDefaultOperations` currently emits every non-sensitive
inheritable key — which lands reviewer-side machinery keys
(`REQUEST_REVIEW/ACCEPT/CLARIFICATION_REQUEST/ALTERNATIVE_PROPOSE`,
`RESERVATION_*`, `ALLOCATION_*`, `OPERATOR_*`, `ARRIVAL_*`,
`OPERATION_*`, `BOOKING_*`) on every new Engineering/Stores dept. They
are inert (anchors below) but they inflate the grant surface and would
empower any future leadership coverage accidentally.

Change: in the non-Machinery seed path, apply a machinery-domain
allowlist — `domain='MACHINERY'` keys are seeded **only if** in
`MACHINERY_REQUESTER_SEEDED_KEYS` =
`{REQUEST_VIEW, REQUEST_CREATE, REQUEST_UPDATE, REQUEST_SUBMIT,
REQUEST_CANCEL, CLARIFICATION_RESPOND, ALTERNATIVE_ACCEPT,
AVAILABILITY_VIEW, SCHEDULE_VIEW}`. Other domains untouched; existing
depts untouched (reconcile/backfill never removes rows; `ON CONFLICT`
preserves disables). Effect on existing users: none — previously-seeded
rows stay as-is and remain inert under the anchor rule; a reviewed
cleanup of stale non-machinery reviewer rows is a separate decision.

This is **not** described as harmless-by-default: §12 includes dedicated
tests (membership, direct grant, leadership inheritance, scoped disable)
for every authority path.

---

## 5. Enforcement anchors

| Action                                               | REST                                                             | Operation evaluated at                                                                                                     |
| ---------------------------------------------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Availability/schedule                                | `MACHINERY_REQUEST_PORTAL` or `MACHINE_READ`                     | `AVAILABILITY_VIEW`/`SCHEDULE_VIEW` @ **caller's member dept** covering the site                                           |
| Request create/edit/submit/cancel/respond/alt-decide | `MACHINERY_REQUEST_PORTAL`                                       | `MACHINERY_REQUEST_*` @ **`requestingDepartmentId`** (must be caller's current membership)                                 |
| Machinery inbox + all decisions                      | `MACHINERY_MACHINE_READ`                                         | reviewer ops @ **backing machinery dept**                                                                                  |
| Allocation/operator/handover/usage/extension         | `MACHINERY_MACHINE_READ` (reviewer) / `PORTAL` (requester views) | matching op @ backing machinery dept; requester-side views need `ALLOCATION_VIEW` @ requesting dept or requester-of-record |

Every department = departments within the caller's authorized boundary —
scope predicates (site/project) enforced as today; never company-wide.

---

## 6. Category-request routing — deterministic

`selectionMode=MACHINE`: anchor dept = `machine.departmentId` — must be an
ACTIVE `MACHINERY`-category department else `409 MACHINE_BACKING_DEPT_INVALID`.

`selectionMode=CATEGORY` (no machine yet) — server computes candidates:

```
candidates = ACTIVE departments WHERE category='MACHINERY' AND (
  (scopeType='SITE'    AND siteId   = request.siteId)
  OR (scopeType='PROJECT' AND projectId = site.projectId)
  OR (scopeType='COMPANY')
)
precedence: SITE > PROJECT > COMPANY
```

- Exactly 1 candidate → routed, `machineryDepartmentId` recorded.
- > 1 → `400 MACHINERY_DEPT_AMBIGUOUS` + safe candidate list
  > `{id, name, scopeType}`; client resubmits with an explicit
  > `machineryDepartmentId` **validated against the candidate set** — a
  > client value is never trusted blindly.
- 0 → `409 MACHINERY_DEPT_NOT_CONFIGURED` (actionable config error —
  tells the admin to create a covering machinery dept or set
  `requestRoutingDepartmentId` in booking settings).
- Optional `MachineBookingSettings.requestRoutingDepartmentId` acts as a
  configured default, validated the same way.
- At acceptance the selected machine is re-validated: `machine.siteId =
request.siteId` AND `machine.departmentId` is covered by the resolved
  routing (`machine.departmentId = machineryDepartmentId` for v1).

---

## 7. Same-site only (v1)

- `request.siteId === machine.siteId` enforced at create (MACHINE mode)
  and re-validated at accept/handover.
- Requesting department must cover the site (`dept.siteId=site` or
  project-scope covering `site.projectId`).
- Allocation destination site = machine site = request site.
- Any cross-site attempt → `409 CROSS_SITE_NOT_SUPPORTED`. Real
  cross-site dispatch (movement workflow, arrival confirmation at
  destination) is deferred — **no machine site is ever moved by approving
  a booking**.

---

## 8. Readiness & maintenance policy (consistent)

**Acceptance gate — ALL must pass in one transaction:**

1. `machine.status='REGISTERED'` AND `registerState='ACTIVE_ENTRY'`.
2. `evaluateReadiness(companyId, machineId, now, tx)` ∈
   `{READY, READY_WITH_ADVISORY}` — `NOT_READY`/`UNKNOWN_CONFIGURATION_GAP`
   → `409` with blocker codes. Missing configuration is never approval.
3. **Forward validity check** (deterministic, not a future-dated
   readiness claim): every _mandatory_ artifact whose validity ends
   before `approvedEndAt` blocks unconditional acceptance —
   `409 EVIDENCE_EXPIRES_IN_WINDOW` listing codes: required document
   requirements, examination validity, `MachineCompetencyApplicability`
   `validUntil`, backing `EmployeeDocument` expiry, rental document
   validity where required. Advisory (non-mandatory) expiries are
   recorded on the decision, never silently.
4. **Maintenance rule — one consistent rule:** an OPEN
   `MachineMaintenanceEpisode` (`OPEN|REPAIR_IN_PROGRESS|
REPAIR_EVIDENCE_SUBMITTED`) makes the machine non-requestable,
   blocks acceptance, and blocks handover/start. `CLOSED` clears it.
   No "advisory" mode.
5. Open `MachinePlacement` → blocked. Active safety hold / open critical
   defect → covered by readiness (blockers) and by the custody lock
   (§9).

**Revalidation:** live readiness is re-evaluated at handover **and** at
`start`. A hold/critical defect created after acceptance blocks
handover/start and flags affected bookings (§11 worker) — history is
never deleted and hold release never auto-starts work.

---

## 9. Concurrency & physical-custody guarantees

### 9.1 Planned-range exclusion (unchanged approach, now with limits stated)

```sql
-- btree_gist already enabled
ALTER TABLE "MachineAllocation" ADD CONSTRAINT "machine_alloc_no_overlap"
EXCLUDE USING gist (
  "companyId" WITH =, "machineId" WITH =,
  tstzrange("effectiveStartAt","effectiveEndAt",'[)') WITH &&)
WHERE ("status" IN ('RESERVED','HANDED_OVER','IN_USE'));

ALTER TABLE "MachineAllocation" ADD CONSTRAINT "machine_alloc_operator_no_overlap"
EXCLUDE USING gist (
  "companyId" WITH =, "operatorEmployeeId" WITH =,
  tstzrange("effectiveStartAt","effectiveEndAt",'[)') WITH &&)
WHERE ("status" IN ('RESERVED','HANDED_OVER','IN_USE')
       AND "operatorEmployeeId" IS NOT NULL);
```

**Limits, and the custody layer that closes them** — an overdue active
machine sits outside its reserved range; planned-range exclusion cannot
see it. Add:

```sql
CREATE UNIQUE INDEX "machine_one_open_custody" ON "MachineAllocation"
  ("companyId","machineId") WHERE "status" IN ('HANDED_OVER','IN_USE');
CREATE UNIQUE INDEX "operator_one_open_custody" ON "MachineAllocation"
  ("companyId","operatorEmployeeId")
  WHERE "status" IN ('HANDED_OVER','IN_USE')
        AND "operatorEmployeeId" IS NOT NULL;
```

Two simultaneous actual custodians/uses are impossible **independent of
times**. `LATE_RETURN` keeps custody until `returnedAt` is recorded —
`reservedEndAt` passing never frees the machine, and the next handover
fails `409 PREVIOUS_ALLOCATION_IN_CUSTODY`.

### 9.2 Serialization

All of: accept, extension decide, reschedule, handover, start, complete,
release, cancel — plus **safety-hold apply** and **critical-defect
auto-hold creation** (new hook in the existing hold/damage paths) — take

```sql
SELECT pg_advisory_xact_lock(hashtext(${companyId} || ':' || ${machineId}))
```

at transaction top. This closes the hold-vs-handover race: a handover
that passed readiness cannot slip past a hold being committed
concurrently (and vice versa).

### 9.3 Failure semantics

- `23P01` (exclusion) → `409 MACHINE_SLOT_CONFLICT` /
  `OPERATOR_SLOT_CONFLICT`; `23505` (custody) →
  `409 MACHINE_IN_CUSTODY` / `OPERATOR_IN_CUSTODY` /
  `PREVIOUS_ALLOCATION_IN_CUSTODY`.
- The whole transaction rolls back before mapping — no half-written
  decision/audit/outbox rows ever survive.
- **Error privacy:** conflict payloads return only
  `{conflictingAllocationCode, from, to}` — never work title, purpose,
  requester, or department details beyond what the caller's
  `SCHEDULE_VIEW` scope already exposes.

---

## 10. Request & allocation state machines (precise)

### 10.1 `MachineRequestStatus`

`DRAFT, SUBMITTED, UNDER_REVIEW, ON_HOLD, CLARIFICATION_REQUIRED,
ALTERNATIVE_PROPOSED, ACCEPTED, REJECTED, CANCELLED, EXPIRED`

Transitions (actor — op — predicate — effect):

| From                            | To                     | Actor / op @ anchor                                             | Predicate                                                                 | Notes                                                                        |
| ------------------------------- | ---------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| DRAFT                           | SUBMITTED              | requester / `REQUEST_SUBMIT`                                    | `expectedVersion`, required fields valid                                  | emits `submitted:{version}`                                                  |
| DRAFT                           | CANCELLED              | requester / `REQUEST_CANCEL`                                    | owner, `expectedVersion`                                                  | reason optional                                                              |
| SUBMITTED                       | UNDER_REVIEW           | reviewer / `REQUEST_REVIEW`                                     | `expectedVersion`                                                         | optional `review-start`                                                      |
| SUBMITTED                       | ON_HOLD                | reviewer / **`REQUEST_HOLD` (new)**                             | `expectedVersion`, `reason≥10`, `reviewAt`                                | reserves nothing                                                             |
| ON_HOLD                         | UNDER_REVIEW           | reviewer / **`REQUEST_RESUME` (new)**                           | `expectedVersion`                                                         | **must resume before accept**                                                |
| SUBMITTED/UNDER_REVIEW          | CLARIFICATION_REQUIRED | reviewer / `CLARIFICATION_REQUEST`                              | `expectedVersion`, `question≥10`                                          | request stays editable in this state only                                    |
| CLARIFICATION_REQUIRED          | UNDER_REVIEW           | requester / `CLARIFICATION_RESPOND`                             | `expectedVersion`, `answer≥1`                                             | **must respond before accept**                                               |
| SUBMITTED/UNDER_REVIEW          | ALTERNATIVE_PROPOSED   | reviewer / `ALTERNATIVE_PROPOSED`                               | `expectedVersion` + alternative payload                                   | creates immutable `MachineRequestAlternative` row (supersedes prior PENDING) |
| ALTERNATIVE_PROPOSED            | ACCEPTED               | requester / `ALTERNATIVE_ACCEPT`                                | `{alternativeId, expectedVersion}` — consent binds that exact row version | runs the **full** acceptance pipeline §12.3; conflict → 409, no allocation   |
| ALTERNATIVE_PROPOSED            | UNDER_REVIEW           | requester / `ALTERNATIVE_ACCEPT` with `decision=DECLINED`       | `expectedVersion`, optional note                                          | earlier consent void on any new alternative                                  |
| SUBMITTED/UNDER_REVIEW          | ACCEPTED               | reviewer (or PI/PD via leadership) / `REQUEST_ACCEPT`           | `expectedVersion`, full gate §8, `decisionBy≠requester`                   | creates allocation atomically                                                |
| any pre-ACCEPTED                | REJECTED               | machinery member / `REQUEST_REJECT` (non-inheritable)           | `expectedVersion`, `reason≥10`                                            |                                                                              |
| any pre-handover                | CANCELLED              | requester / `REQUEST_CANCEL` or machinery / `ALLOCATION_CANCEL` | `expectedVersion`, `reason≥10` after SUBMITTED                            | ACCEPTED → also releases allocation in same tx                               |
| SUBMITTED (+configured timeout) | EXPIRED                | worker **or** authorized manual action                          | `autoExpireEnabled` (default OFF)                                         | no auto-accept ever                                                          |

Material change rules: a reviewer changing machine or interval MUST go
through the alternative flow (never edits the request directly);
requester edits to DRAFT fields resubmit under `expectedVersion`; any
material change creates a new alternative/supersedes prior consent.

### 10.2 `MachineAllocationStatus`

`RESERVED → HANDED_OVER → IN_USE → COMPLETED`, plus `CANCELLED`,
`NO_SHOW`, `RELEASED`.

| From         | To           | Actor / op                                                                           | Notes                                                                                                                                 |
| ------------ | ------------ | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| RESERVED     | HANDED_OVER  | `ARRIVAL_CONFIRM` @ machinery dept                                                   | re-validates readiness live; `operatorRequired` must be satisfied (§11.3); custody index enforced                                     |
| HANDED_OVER  | IN_USE       | `OPERATION_START`                                                                    | first durable "running" truth; `workStartedAt` recorded                                                                               |
| HANDED_OVER  | COMPLETED    | `OPERATION_CLOSE`                                                                    | **return without starting work allowed** — `returnedAt` frees custody                                                                 |
| IN_USE       | COMPLETED    | `OPERATION_CLOSE`                                                                    | `workFinishedAt` optional; only `returnedAt`/`returnConfirmedAt` releases custody                                                     |
| RESERVED     | CANCELLED    | requester pre-handover (`REQUEST_CANCEL`) or machinery (`ALLOCATION_CANCEL`, reason) | frees range                                                                                                                           |
| RESERVED     | NO_SHOW      | machinery manual (`ALLOCATION_CANCEL`, `reason=NO_SHOW`) — automation OFF by default |                                                                                                                                       |
| RESERVED     | RELEASED     | machinery `ALLOCATION_CANCEL`-level authority, reason                                | early release before custody                                                                                                          |
| any active   | (extended)   | `OPERATION_EXTENSION_REQUEST` → `…_APPROVE/REJECT`                                   | new range re-checked by EXCLUDE; overdue IN_USE may extend — conflict vs next booking → 409, next booking protected by custody anyway |
| any RESERVED | (reschedule) | `SCHEDULE_ADJUST`                                                                    | same row, range updated under lock                                                                                                    |

Separate fields: `workStartedAt`, `workFinishedAt`, `returnedAt`,
`returnConfirmedAt`, `actualReleaseAt`. Only the applicable release event
frees custody. Handover-then-return without use is first-class.

---

## 11. Operator requirements — real model, separated roles

### 11.1 Four distinct roles (never merged)

| Role                            | Who                                                                                                                                                                                  | Enforced by                                                                                                                    |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| Requesting/responsible employee | any authorized dept member                                                                                                                                                           | membership + `REQUEST_CREATE`                                                                                                  |
| Machinery reviewer              | machinery dept member / PI/PD per §4                                                                                                                                                 | op @ machinery dept + `≠requester`                                                                                             |
| Qualified operator              | employee with `MachineCompetencyApplicability(competency='OPERATOR', status=APPROVED)` whose scope dims match the machine and whose backing `EmployeeDocument` is VERIFIED+unexpired | `competency-service.evaluate(companyId, employeeId, machine)` — live, at assign AND handover AND start                         |
| Handover recipient              | recorded principal/employee receiving custody                                                                                                                                        | `handoverToEmployeeId` on the handover payload — independent of operator (a supervisor may receive while operator is assigned) |

`MACHINERY_OPERATOR_*` keys gate the assign/reassign/end **actions** —
they are not qualification proof. Generic employee existence is never
qualification proof.

### 11.2 Assignment & conflicts

- `operatorEmployeeId` on allocation; assigning runs `evaluate()` →
  unqualified → `409 OPERATOR_NOT_QUALIFIED` (with evaluation outcome
  reason). Qualification with `validUntil`/document expiry inside the
  approved interval → `409 EVIDENCE_EXPIRES_IN_WINDOW` (consistent §8).
- Planned conflicts: operator EXCLUDE constraint.
- Actual conflicts: `operator_one_open_custody` index.
- **Cross-machine/cross-site:** same employee can't hold overlapping
  effective ranges or two open custodies — company-wide, not per-site.
- **Expiry/revocation:** applicability REVOKED or doc expiry → next
  evaluation fails → handover/start blocked; history unaffected.
- **Reassignment:** `OPERATOR_REASSIGN` re-evaluates the new operator
  fully; event row records previous operator + reason.
- **Historical attribution:** `MachineAllocationEvent` rows
  (`OPERATOR_ASSIGNED/REASSIGNed/END`) + `assignedAt/assignedBy`; the
  allocation row keeps only current truth.

### 11.3 `operatorRequired` policy

`MachineRequest.operatorRequired` → allocation `operatorState`:
`NONE_REQUIRED | REQUIRED_UNASSIGNED | ASSIGNED`. `REQUIRED_UNASSIGNED`
does **not** imply staffed availability — display shows
`operatorPending:true` and handover/start return
`409 OPERATOR_REQUIRED_UNASSIGNED` until a qualified, conflict-free
operator is assigned.

---

## 12. Schema design (one migration)

### 12.1 Models (sketch — composite FKs throughout)

```prisma
enum MachineRequestStatus { DRAFT SUBMITTED UNDER_REVIEW ON_HOLD
  CLARIFICATION_REQUIRED ALTERNATIVE_PROPOSED ACCEPTED REJECTED
  CANCELLED EXPIRED }
enum MachineRequestSelectionMode { MACHINE CATEGORY }
enum MachineRequestPriority { LOW NORMAL HIGH URGENT }
enum MachineRequestPurpose { FOUNDATION_WORK EARTHWORK MATERIAL_HANDLING
  LIFTING TRANSPORT CONCRETE_WORK MAINTENANCE_SUPPORT OTHER }
enum MachineAllocationStatus { RESERVED HANDED_OVER IN_USE COMPLETED
  CANCELLED NO_SHOW RELEASED }
enum MachineAllocationOperatorState { NONE_REQUIRED REQUIRED_UNASSIGNED ASSIGNED }

model MachineRequest {
  id companyId code                    // MR-xxxxx
  siteId projectId
  requestingDepartmentId machineryDepartmentId
  requesterEmployeeId requesterPrincipalId
  responsibleEmployeeId? supervisorEmployeeId?
  selectionMode machineId? categoryId?
  workTitle workDescription purpose purposeDetails?   // OTHER → details required (CHECK)
  requestedStartAt requestedEndAt
  estimatedProductiveMinutes?                          // CHECK >0 AND <= (requestedEnd-requestedStart)
  workZone? workBlock? workFloor? workLandmark?
  gpsLat? gpsLng? gpsAccuracyM?                        // paired-or-null CHECK
  workQuantity? workQuantityUnit?                      // paired CHECK
  capacityRequirementJson? attachmentRequirementJson?
  operatorRequired Boolean operatorState on allocation
  priority justification?                              // HIGH/URGENT → justification required (CHECK)
  attachmentDocumentIds String[]
  remarks?
  status submittedAt? version idempotencyKey idempotencyFingerprint
  decisionIdempotencyKey?               // replay safety for decisions
  createdAt updatedAt
  // composite FKs to Machine(companyId,id), Site, Department,
  // MachineryCategory, Employee ×3; @@unique([id,companyId])
}

model MachineRequestAlternative {   // immutable, versioned proposal
  id companyId requestId machineId?   // machine OR slot change (or both)
  proposedStartAt proposedEndAt
  requirementDeltaJson?               // capacity/operator changes
  note proposedByPrincipalId
  status                              // PENDING|ACCEPTED|DECLINED|SUPERSEDED
  version                             // consent binds this
  createdAt
}

model MachineRequestEvent { id companyId requestId actorPrincipalId
  action fromStatus? toStatus? payloadJson createdAt }  // append-only

model MachineAllocation {
  id companyId code                    // AL-xxxxx
  requestId machineId siteId projectId
  requestingDepartmentId machineryDepartmentId
  alternativeId?                       // when accepted via alternative
  reservedStartAt reservedEndAt
  bufferBeforeMinutes bufferAfterMinutes
  effectiveStartAt effectiveEndAt      // reserved ± buffers (constrained)
  operatorEmployeeId? operatorState
  approvedByPrincipalId approvedAt
  handoverAt? handoverByPrincipalId? handoverToEmployeeId? handoverNotes?
  workStartedAt? workFinishedAt?
  returnedAt? returnedByPrincipalId? returnConfirmedAt? actualReleaseAt?
  extensionOfAllocationId? requestedEndAtExtension?
  noShowAt? lateReturnFlaggedAt?
  status version idempotencyKey decisionIdempotencyKey?
  createdAt updatedAt
}
model MachineAllocationEvent { …append-only… }

model MachineBookingSettings {        // singleton per company — booking, NOT inspection settings
  id companyId                        // @@unique([companyId])
  bufferBeforeMinutes Int @default(15)
  bufferAfterMinutes  Int @default(15)
  handoverGraceMinutes Int?
  requestRoutingDepartmentId String? @db.Uuid
  autoNoShowEnabled   Boolean @default(false)   // OFF default
  noShowGraceMinutes  Int?
  autoExpireEnabled   Boolean @default(false)   // OFF default
  requestExpireAfterHours Int?
  maxRequestHorizonDays Int?
  version updatedAt …
}
```

Indexes: request `(companyId,machineryDepartmentId,status,submittedAt)`
(FCFS inbox), `(companyId,requestingDepartmentId,status)`,
`(companyId,requesterEmployeeId,status)`, unique
`(companyId,idempotencyKey)`; allocation
`(companyId,machineId,status,reservedStartAt)`, `(companyId,siteId,status,
reservedStartAt)`, `(companyId,requestingDepartmentId,status)`, unique
`(companyId,idempotencyKey)`; alternatives `(requestId,status)`.

CHECKs: `requestedEndAt>requestedStartAt`; `estimatedProductiveMinutes>0
AND <= interval`; gps lat/lng paired; quantity/unit paired;
`purpose='OTHER' → purposeDetails NOT NULL`; `priority IN (HIGH,URGENT)
→ justification NOT NULL`.

Sequences: add `MACHINE_REQUEST`, `MACHINE_ALLOCATION` to
`SEQUENCE_ENTITY_KEYS`/`PREDEFINED_SEQUENCES` (`MR-`/`AL-` prefixes).

`RoleAssignment.grantedVia VARCHAR(20) NOT NULL DEFAULT 'ADMIN'` +
index on `(companyId, principalId, roleId, revokedAt)`.

### 12.2 Constraints recap

EXCLUDE ×2 (§9.1) + custody unique indexes ×2 (§9.1) + CHECKs above +
composite FKs (tenant-safe, `onDelete: Restrict` per precedent).

### 12.3 Acceptance transaction (atomic)

```
tx:
  advisory_xact_lock(machineId)
  request = updateMany({id, status IN (SUBMITTED,UNDER_REVIEW,
                        ALTERNATIVE_PROPOSED), version}) → ACCEPTED
    count=0 → 409 VERSION_CONFLICT
  guard: decisionBy != requesterPrincipalId → 403 SELF_DECISION_DENIED
  revalidate: requesting dept ACTIVE + requester membership window open;
              machine REGISTERED+ACTIVE_ENTRY+site match+backing dept match
  evaluateReadiness(now, tx) ∈ {READY, READY_WITH_ADVISORY}
  forward validity check (§8.3) → block or attach advisories
  open episode / open placement → 409
  operator supplied → evaluate() + insert relies on operator EXCLUDE
  insert MachineAllocation(status=RESERVED, effective range incl. buffers)
    23P01 → rollback → 409 MACHINE_SLOT_CONFLICT {code,from,to}
    23505 → rollback → 409 *_IN_CUSTODY
  MachineRequestEvent + MachineAllocationEvent + auditEntry
  outbox MACHINE_REQUEST_ACCEPTED (recipients §13)
  // decisionIdempotencyKey stored — replay returns current state
```

Draft/ON_HOLD/CLARIFICATION never create allocations — no capacity held.

### 12.4 Decision idempotency & retry

- Every decision endpoint takes `expectedVersion` + `idempotencyKey`.
  On success the key is stored on the row (`decisionIdempotencyKey`).
- **Retry after lost response with the same key** → `200` +
  `{replayed:true, <current request/allocation>}` — never a phantom
  second decision.
- Retry with a different key → `409 VERSION_CONFLICT` + current
  `version/status` (safe read-back).
- Create endpoints: `idempotencyKey` unique + `idempotencyFingerprint`
  (payload hash) — same key + different payload →
  `409 IDEMPOTENCY_MISMATCH` (existing convention).
- Versioned event keys: `mreq:{id}:submitted:{version}` — a resubmission
  (version bumped) emits a fresh outbox row, never deduped away.

---

## 13. APIs — PROPOSED

All `/api/v1`, `authenticate + tenantCompanyGuard`, strict TypeBox,
keyset cursors, `{items,nextCursor}` lists.

### 13.1 Availability

```
GET /machines/availability
  ?siteId&projectId&categoryId&machineId&ownershipType&condition
  &availability&from&to&availableOnly&cursor&limit
GET /machines/:id/availability?from&to
GET /machines/:id/schedule?from&to
```

List item (safe projection — no prices, bank, private docs, contact PII,
sensitive remarks):

```json
{ "machine": {"id","code","name","categoryId","categoryName",
              "primaryPhotoDocumentId","siteId","storageLocation",
              "ownershipType","condition","departmentLabel"},
  "availabilityNow": {"displayStatus":"AVAILABLE","requestable":true,
    "readiness":{"state":"READY","blockers":[],"advisories":[]},
    "currentOccupancy":null,"evaluatedAt":"…","machineVersion":7},
  "requestedSlot": {"from":"…","to":"…","available":false,
    "conflicts":[{"code":"AL-0012","from":"…","to":"…"}],
    "blockers":["ACTIVE_SAFETY_HOLD"]},
  "nextReservedAt":"…","nextAvailableAt":"…","nextAvailableIsEstimate":true }
```

`availableOnly` defaults `false` — unavailable machines stay visible with
reasons. `LATE_RETURN` is its own `displayStatus`, never folded into
`ENGAGED`.

### 13.2 Requests — requester side

```
POST   /machinery-requests                         PORTAL + REQUEST_CREATE@dept
GET    /machinery-requests/my?status&cursor&limit  PORTAL + REQUEST_VIEW (own)
GET    /machinery-requests/department?…            PORTAL + REQUEST_VIEW@dept
GET    /machinery-requests/:id                     requester/responsible/supervisor/reviewer/PI-PD
PATCH  /machinery-requests/:id                     DRAFT | CLARIFICATION_REQUIRED only
POST   /machinery-requests/:id/submit              {expectedVersion}
POST   /machinery-requests/:id/cancel              {expectedVersion, reason?}
POST   /machinery-requests/:id/clarification-respond {expectedVersion, answer, attachmentDocumentIds[]}
POST   /machinery-requests/:id/alternative/decide  {alternativeId, expectedVersion,
                                                    decision: ACCEPTED|DECLINED, note?}
```

Create payload: `idempotencyKey, siteId, requestingDepartmentId,
selectionMode, machineId|categoryId, workTitle, workDescription, purpose,
purposeDetails?, requestedStartAt, requestedEndAt,
estimatedProductiveMinutes?, workLocation{zone,block,floor,landmark,
gpsLat,gpsLng,gpsAccuracyM}, workQuantity(+unit)?, capacityRequirement?,
attachmentRequirement?, operatorRequired, responsibleEmployeeId?,
supervisorEmployeeId?, priority, justification?, attachmentDocumentIds[],
remarks?, machineryDepartmentId? (validated — §6)`.

`requestingDepartmentId` must be a current membership of the caller —
`403 REQUESTING_DEPT_NOT_MEMBER`. Multiple memberships → explicit field
mandatory. `projectId` derived from site server-side; company/requester/
code/timestamps/status all server-derived.

### 13.3 Machinery inbox + decisions

```
GET  /machinery-requests/inbox?status&priority&cursor&limit   FCFS submittedAt asc
POST /machinery-requests/:id/review-start         {expectedVersion}        (optional)
POST /machinery-requests/:id/accept               {expectedVersion, machineId?,
                                                   approvedStartAt, approvedEndAt,
                                                   operatorEmployeeId?,
                                                   bufferBeforeMinutes?,
                                                   bufferAfterMinutes?, note?,
                                                   idempotencyKey}
POST /machinery-requests/:id/reject               {expectedVersion, reason≥10, idempotencyKey}
POST /machinery-requests/:id/hold                 {expectedVersion, reason≥10, reviewAt, idempotencyKey}
POST /machinery-requests/:id/resume               {expectedVersion, idempotencyKey}
POST /machinery-requests/:id/clarification        {expectedVersion, question≥10, idempotencyKey}
POST /machinery-requests/:id/alternative          {expectedVersion, machineId?,
                                                   proposedStartAt, proposedEndAt,
                                                   requirementDelta?, note≥10, idempotencyKey}
POST /machinery-requests/:id/priority             {expectedVersion, priority, reason≥10}
                                                   BOOKING_PRIORITY_CHANGE — never skips safety/conflict checks;
                                                   audited + event; FCFS default preserved
```

### 13.4 Allocations

```
GET  /machinery-allocations?machineId&siteId&departmentId&status&from&to&cursor&limit
GET  /machinery-allocations/:id         + GET …/history (event rows)
POST /machinery-allocations/:id/cancel  {expectedVersion, reason} (pre-handover)
POST /machinery-allocations/:id/handover {expectedVersion, handoverToEmployeeId?,
                                         notes?, photoDocumentIds[]}
POST /machinery-allocations/:id/start    {expectedVersion, startedAt?}
POST /machinery-allocations/:id/complete {expectedVersion, workFinishedAt?,
                                         returnedAt, returnCondition?,
                                         notes?, photoDocumentIds[]}
POST /machinery-allocations/:id/release  {expectedVersion, reason}  (authorized early release)
POST /machinery-allocations/:id/extension-request  {expectedVersion, requestedEndAt, reason}
POST /machinery-allocations/:id/extension-decide   {expectedVersion, decision,
                                                    approvedEndAt?, reason}
POST /machinery-allocations/:id/reschedule {expectedVersion, newStart,newEnd, reason≥10}
POST /machinery-allocations/:id/operator   {expectedVersion, operatorEmployeeId,
                                            action: ASSIGN|REASSIGN|END, reason?}
POST /machinery-allocations/:id/no-show    {expectedVersion, reason}   (manual; worker only when enabled)
```

Cancel on an ACCEPTED request → same tx: allocation `RESERVED→CANCELLED`
(frees EXCLUDE range) + request→CANCELLED. Post-handover cancel →
`409 ALLOCATION_IN_CUSTODY` → must use `release`/`complete` early-return.

**Safe shared booking summary** (schedule/occupancy surfaces): machine
code+name, requesting dept display name, responsible display name,
operator display name, from/to, state, expectedRelease — **never**
workTitle/description/purpose/quantity/justification/remarks/attachments.
Full request detail only for requester/responsible/supervisor/reviewers/
PI-PD.

---

## 14. Notifications — real delivery paths

New `TITLES` entries; `aggregateType` `MACHINE_REQUEST` /
`MACHINE_ALLOCATION`; `registerAccessRevalidator` per aggregate
(delivery-time re-check of requester/reviewer read). Dispatch: tx
`outboxEvent` → outbox worker → durable `Notification` rows (deduped
per principal) → WS gateway live push + verified-email pipeline where
flagged. Disconnected clients recover via inbox + list/detail APIs —
the DB stays authoritative.

| Event key                                                                                                    | Recipients                                                                                           | Email                       |
| ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- | --------------------------- |
| `mreq:{id}:submitted:{version}`                                                                              | machinery reviewers (`REQUEST_REVIEW` effective @ backing dept)                                      | no                          |
| `mreq:{id}:accepted:{version}`                                                                               | requester+responsible+supervisor+operator+PI/PD                                                      | **yes**                     |
| `mreq:{id}:rejected:{version}`                                                                               | requester+responsible                                                                                | yes                         |
| `mreq:{id}:on_hold:{version}` / `:clarification:{version}` / `:alternative:{version}` / `:resumed:{version}` | requester (+reviewer for answered/decided)                                                           | no                          |
| `mreq:{id}:cancelled:{version}` / `expired`                                                                  | counterparties                                                                                       | no                          |
| `malloc:{id}:handover_due:{date}`                                                                            | requester+operator                                                                                   | no (T-30m configurable)     |
| `malloc:{id}:late_return:{date}`                                                                             | requester + machinery reviewers + **next affected booking's requester**                              | first flag only             |
| `malloc:{id}:safety_blocked`                                                                                 | affected booking holders + PI/PD                                                                     | **yes** (safety disruption) |
| `malloc:{id}:completed` / `:cancelled` / `:no_show` / `:extension_decided`                                   | counterparties                                                                                       | no                          |
| `mavail:{machineId}:changed`                                                                                 | **hint only** — prompts authorized `SCHEDULE_VIEW` holders to refresh via API; no details in payload | no                          |

No company-wide broadcast of request details — recipient sets are the
five roles in §11.1 + scoped PI/PD.

---

## 15. Booking worker (`machine-booking-worker.ts`, mirrors inspection worker)

Bounded BullMQ ticks, every sweep transactional + idempotent:

- **Automation OFF by default** (`autoNoShowEnabled`,
  `autoExpireEnabled` from `MachineBookingSettings`): sweeps only run
  when explicitly enabled; manual `no-show`/`cancel` paths always exist.
  Any state change re-checks predicates inside the tx (race-safe vs
  concurrent handover/cancel).
- Handover-due reminders (settings-configurable lead time).
- Late-return detection: open custody past `reservedEndAt` → flag once
  (eventKey-deduped), notify, `lateReturnFlaggedAt`.
- Safety-disruption flagging: hold/defect emission points enqueue a job
  marking overlapping active allocations `safetyBlocked=true` +
  `SAFETY_BLOCKED` event — flag only; never cancels, never deletes.
- Nothing auto-approves, auto-releases, or auto-starts work.

---

## 16. Test matrix (real DB, fresh `erp_test` per suite)

New `test/integration/machine-booking*.test.ts` + worker suite:

1. Engineering/Stores members create+submit **without** machinery
   membership; `requestingDepartmentId` must be caller's membership.
2. Existing-tenant backfill: `reconcileRequesterDepartmentOps` fills old
   depts; `reconcileRequesterRoleAssignments` grants placements;
   disabled dept-ops/custom grants preserved (`ON CONFLICT` semantics).
3. Provisioning lifecycle: join→role granted; transfer keeps it while
   any eligible membership remains; last eligible end→only `PLACEMENT`
   rows revoked; manual `ADMIN` grant survives; suspension/deactivation/
   dept-op disable paths each verified.
4. **Authority matrix:** member grant review works; leadership-inherited
   `ACCEPT` works for PI/PD; inherited `REJECT` denied;
   `SELF_DECISION_DENIED` for requester-as-machinery-member and
   requester-as-PI/PD; scoped `EmployeeOperation` grant path; dept-op
   disable kills member grant instantly.
5. Category routing: single-dept resolve, multi-dept ambiguity +
   validated explicit choice, zero-dept `409`, client-supplied dept
   rejected when outside candidate set, machine backing-dept mismatch.
6. Same-site: machine site ≠ request site → `409 CROSS_SITE_NOT_SUPPORTED`
   at create and at accept.
7. Two concurrent accepts same slot → exactly one wins (`23P01`→409);
   adjacent `[)` slots + buffers; operator double-booking blocked
   (planned EXCLUDE + custody index).
8. Custody: handover→start→late→next handover `409`; return without
   start allowed; `LATE_RETURN` distinct in availability.
9. Transitions: accept from ON_HOLD/CLARIFICATION_REQUIRED rejected
   (must resume/respond); alternative flow — versioned consent,
   supersede, declined→UNDER_REVIEW, alternative-accept conflict → 409
   no allocation; material change voids consent.
10. Accepted-request cancel releases allocation atomically;
    post-handover cancel → 409 → early-return path.
11. Readiness: NOT_READY/GAP at accept → blocked; expiry-inside-window
    → `409 EVIDENCE_EXPIRES_IN_WINDOW`; hold created post-accept →
    handover 409 + flag event + history intact; open episode blocks
    consistently.
12. Idempotency: same decision key replay → `replayed:true`;
    different key → 409; resubmission emits new versioned eventKey.
13. Notifications: recipient isolation, delivery-time revocation,
    dedupe, email only for flagged events.
14. Rollback: forced allocation failure → zero decision/audit/outbox.
15. Worker: automation-OFF = no auto transitions; enabled expiry/no-show
    race-safe; late-return flag once.
16. Perf: 500 machines × 3 bookings availability list batched/paged.

Regression: B1–B3 machinery suites + workflow + openapi parity +
lint/typecheck green.

---

## 17. Roadmap & first milestone

| #              | Milestone                   | Contents                                                                                                                                                                                                                                                                                                                                | Honestly usable?                                                                                                              |
| -------------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| **M1 (first)** | **Foundation + browse**     | Schema migration (all models, constraints, `grantedVia`, sequences, settings), catalogue V6 (HOLD/RESUME), `MACHINERY_REQUEST_PORTAL` + requester role + grant/cascade wiring + both reconciles + non-machinery seed allowlist, `MachineBookingSettings` defaults, availability projector + `/machines/availability*` + `/:id/schedule` | **Yes:** authorized employees can browse live availability/schedules site-scoped. Requests NOT yet creatable — stated as such |
| M2             | Request surface             | create/edit/submit/cancel/my/dept lists + routing §6 + request notifications                                                                                                                                                                                                                                                            |
| M3             | Review & accept             | machinery inbox, all decisions, alternative flow, atomic accept→allocation                                                                                                                                                                                                                                                              |
| M4             | Allocation lifecycle        | cancel/handover/start/complete/release/no-show/extension/reschedule/operator                                                                                                                                                                                                                                                            |
| M5             | Worker + full notifications | sweeps, flagging, TITLES, revalidators                                                                                                                                                                                                                                                                                                  |
| M6             | Verification & docs         | full matrix, openapi parity, API guides                                                                                                                                                                                                                                                                                                 |

### M1 acceptance criteria (exact)

1. Migration applies cleanly on a copy of production-schema dev DB —
   all constraints present (`EXCLUDE`×2, custody uniques ×2, CHECKs,
   composite FKs, `grantedVia` backfilled `'ADMIN'`).
2. `GET /machines/availability` returns `availabilityNow` +
   `requestedSlot` separately; `LATE_RETURN`, `RESERVED_UPCOMING`,
   `UNDER_MAINTENANCE`, `BLOCKED_SAFETY`, `RETIRED` all reachable;
   `availableOnly=false` default verified.
3. Engineering member with requester access browses own-site machines;
   sibling-site/company rows never leak; redaction verified (no
   rates/docs/contacts).
4. Provisioning tests in §16.1–16.3 pass — including manual-grant
   survival and disable semantics.
5. Non-machinery seed allowlist: new dept rows contain exactly
   `MACHINERY_REQUESTER_SEEDED_KEYS` machinery-domain keys.
6. No request creation endpoint exists yet — docs + UI-facing contract
   state that plainly.
7. Regression: all existing machinery suites + openapi parity green;
   `MACHINERY_STAFF`/PI/PD templates gained only `MACHINERY_REQUEST_PORTAL`.

### Resolved product defaults (§9 defaults adopted)

- `purpose`: small literal set + `OTHER`→`purposeDetails` (no existing
  suitable master found — verified).
- Duration: reserved duration derived from start/end;
  `estimatedProductiveMinutes` optional, must be `>0` and `≤` interval —
  mismatched values rejected, never normalized silently.
- No-show/expiry: automation OFF by default; manual authorized actions;
  enabling requires `MachineBookingSettings` + race-safe checks.
- Multi-day: one continuous interval in v1; daily split deferred.
- Seeding: targeted machinery-domain allowlist for new non-machinery
  depts; existing rows, disables, and custom grants preserved.
