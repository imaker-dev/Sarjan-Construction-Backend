# Self-Approval Policy API — Company-Controlled Self-Decision Authority

How a company deliberately permits authorized Project Incharges, Project
Directors, and company administrators to **create or submit an item and approve
their own item** — per action category, per actor type, versioned, audited, and
defaulted OFF everywhere.

> **The one rule for open items:** the policy is evaluated **live at decision
> time**, never pinned at creation. Enabling or disabling a grant takes effect
> immediately for every open item — including items created or submitted before
> the change. Decisions already made keep their recorded policy version in
> audit; history is never rewritten.

---

## 1. What self-approval means here

Several approval surfaces enforce separation of duties: the person who created,
submitted, proposed, or answered an item may not decide it. This policy lets the
company relax **exactly that one check** for explicitly chosen action categories
and actor types. Everything else still applies, unchanged:

- the decider must hold the **existing approval API permission** at the item's
  scope;
- the decider must hold the **effective operation** at the backing or routed
  department, where the domain uses the operation system;
- **PI/PD authority is scope-checked live** — a PI may self-approve only items
  inside their own active site/project assignment; a PD only inside their
  project; an Admin (COMPANY_OWNER / HO_ADMIN) at company scope;
- the actor's role is **resolved live** from active, temporally valid,
  unrevoked system role assignments — never inferred from a stored role name or
  the role held when the item was submitted;
- all other checks still pass: document validity, machine competency, safety
  readiness, version and state machines, booking conflicts, evidence policy.
  **Enabling self-approval never bypasses evidence or safety checks.**

When self-approval is used, the decision's audit/event record carries:

```json
{
  "selfApproved": true,
  "selfApproval": {
    "policyVersion": 7,
    "actorType": "PI",
    "actorRoleKey": "PROJECT_INCHARGE",
    "actorScope": { "scopeType": "SITE", "headOfficeId": null, "projectId": "…", "siteId": "…" },
    "creatorPrincipalId": "…"
  }
}
```

The original creator identity is never hidden or rewritten — the submitter /
requester / proposer fields on the item itself stay exactly as recorded.

---

## 2. Endpoints

All three are tenant-scoped company endpoints (JWT + `x-company-id`).

| Method | Path                                            | Who                                                        |
| ------ | ----------------------------------------------- | ---------------------------------------------------------- |
| GET    | `/api/v1/company/self-approval-policy`          | Any authenticated tenant member — reads the matrix + catalogue |
| PUT    | `/api/v1/company/self-approval-policy`          | **COMPANY_OWNER or HO_ADMIN only** (live role check)       |
| GET    | `/api/v1/company/self-approval-policy/versions` | Any authenticated tenant member — version ledger           |

### 2.1 Read the policy

```http
GET /api/v1/company/self-approval-policy
```

Response (abridged — one entry per catalogue action):

```json
{
  "version": 3,
  "updatedAt": "2027-03-01T09:15:00.000Z",
  "updatedByPrincipalId": "…",
  "openTasksRule": "The policy is evaluated live at decision time, never pinned at creation. Enabling or disabling takes effect immediately for every open item, including items created before the change. Decisions already made keep their recorded policy version — history is never rewritten.",
  "actions": [
    {
      "action": "LEAVE_APPROVAL",
      "label": "Personal leave approval",
      "description": "Approving, rejecting, or returning a leave request the decider themselves submitted. Separate named choice — enabling machinery or workflow self-approval never affects leave.",
      "creatorIdentity": "the leave requester (employee linked to the requesting principal)",
      "requiredAuthority": {
        "apiPermissions": ["LEAVE_APPROVE"],
        "operations": [],
        "scopeRule": "LEAVE_APPROVE at the scope target of the request; scoped-approver escalation may additionally require company-scope authority",
        "preservedChecks": [
          "scoped-approver management-layer escalation (company-scope approver required when the requester is themselves a scoped approver)",
          "tier/peer-approver hierarchy guard",
          "leave policy validation and balance rules"
        ]
      },
      "grants": { "PI": true, "PD": false, "ADMIN": false }
    }
  ]
}
```

`requiredAuthority` is the honest answer to **"which approval authority would
still be missing even after self-approval is enabled"** — the grant never
substitutes for any of it. A caller who lacks the permission or operation gets
the normal authority error, never a misleading self-approval error: every wired
decision path evaluates API permission and operation authority **before** the
self-approval check.

### 2.2 Update the policy

```http
PUT /api/v1/company/self-approval-policy
Content-Type: application/json

{
  "expectedVersion": 3,
  "changes": [
    { "action": "LEAVE_APPROVAL", "actorType": "PI", "enabled": true },
    { "action": "WORKFLOW_APPROVAL", "actorType": "PD", "enabled": true },
    { "action": "FINANCIAL_APPROVAL", "actorType": "PI", "enabled": false }
  ],
  "note": "enable PI self-leave for the pilot project"
}
```

- `expectedVersion` — optimistic concurrency on the policy itself. Must equal
  the current `version` from the read. A stale value (or a lost concurrent
  race) returns `409 POLICY_VERSION_CONFLICT`.
- `changes` — 1–60 delta rows. Every row names an `action` from the **closed
  catalogue**, an `actorType` of `PI` / `PD` / `ADMIN`, and the target state.
  Unknown actions are rejected with `422 POLICY_ACTION_UNKNOWN` — a new
  approval action becomes self-approvable only by deliberately extending the
  catalogue in code, never automatically. Unknown actor types: `422
  POLICY_ACTOR_TYPE_UNKNOWN`. Empty changes: `422 POLICY_CHANGES_REQUIRED`.
- Only a live, active, unrevoked **COMPANY_OWNER** or **HO_ADMIN** may write —
  otherwise `403 COMPANY_ADMIN_REQUIRED`, even for a PI/PD whose own authority
  would be widened.

Response:

```json
{ "version": 4, "changedAt": "2027-03-01T09:20:00.000Z", "applied": 3 }
```

Every write is triple-recorded: the per-(action, actorType) state rows, an
append-only **version ledger row** with the change list and the full post-change
matrix snapshot, and a canonical `SELF_APPROVAL_POLICY_UPDATED` audit-log entry.

### 2.3 Version history

```http
GET /api/v1/company/self-approval-policy/versions?limit=25
```

```json
{
  "items": [
    {
      "version": 4,
      "changedByPrincipalId": "…",
      "changes": [{ "action": "LEAVE_APPROVAL", "actorType": "PI", "enabled": true }],
      "note": "enable PI self-leave for the pilot project",
      "createdAt": "2027-03-01T09:20:00.000Z"
    }
  ]
}
```

---

## 3. The action catalogue (closed)

| Action                    | Governs                                                                                                                                                                                                                                                                      | Creator identity |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| `WORKFLOW_APPROVAL`       | General approval-workflow tasks (non-financial) where the decider is the instance initiator and the pinned step is `selfApprove: false` (the default). Steps pinned `selfApprove: true` already permit everyone and are unaffected.                                            | workflow initiator |
| `MACHINERY_REGISTRATION`  | Review/accept/return of a machine registration the decider submitted.                                                                                                                                                                                                        | registration submitter |
| `MACHINERY_INSPECTION`    | Inspection-report review where the decider submitted the revision, lead-inspected it, or authored contributing answers. Also covers external-examination verification by its submitter.                                                                                      | submitter / lead / answer authors |
| `MACHINERY_COMPETENCY`    | Competency-applicability review of the decider's own proposal. Company-scoped object — **only company-scope actor types (ADMIN) can ever satisfy the scope rule here.** The *subject*-employee prohibition is beneficiary independence, not self-approval, and is never relaxed. | proposal submitter |
| `MACHINERY_BOOKING`       | Machinery-side booking decisions (review/accept/reject/hold/resume/clarify/alternative), allocation cancel/release/reschedule/return-confirm, extension decisions, adjustment decisions, meter-reset exception decisions — where the decider is the requester or proposer.     | requester / return submitter / proposer |
| `MACHINERY_WORK_REPORT`   | Completion-review decisions on reports the decider submitted or contributed to; checklist weakening reviews the decider edited; health override reviews the decider proposed. Dispute-resolver independence from the dispute **opener** is NOT governed and never relaxed.      | submitter / contributor / editor / proposer |
| `LEAVE_APPROVAL`          | Approving/rejecting/returning one's own leave request. Separate named choice.                                                                                                                                                                                                | leave requester |
| `FINANCIAL_APPROVAL`      | Budget-revision decisions by their submitter; wallet-funding workflow decisions by the funding initiator (`SITE-WALLET-FUNDING` workflow tasks evaluate this category, never the generic one).                                                                                 | revision submitter / funding initiator |
| `SAFETY_SIGNOFF`          | Safety-record verify/accept by the submitter; hazard-resolution verification by the resolution submitter; machine safety-hold release countersigns and return-to-service countersigns by their requester. Separate named choice.                                               | record/hazard submitter, release requester |
| `ATTENDANCE_REGULARIZATION` | Regularizing one's own attendance session.                                                                                                                                                                                                                                   | session owner |

**Deliberately outside the policy (never self-approvable):**

- beneficiary independence that is not creator self-approval — e.g. the
  competency **subject** employee, the completion-review dispute **opener**;
- tier/peer-approver hierarchy guards (leave and attendance) — they constrain
  *which peer layer* may decide, not self versus other;
- scoped-approver management-layer escalation on leave — company-scope
  authority is still required when the requester is themselves a scoped
  approver;
- workflow steps pinned `selfApprove: true` — they already permit everyone and
  need no policy.
- `SELF_DELEGATION_DENIED` — a completion-review delegate grant cannot target
  its own creator. Delegation-to-self is not an approval decision and is never
  relaxable.
- `SELF_OPERATION_MUTATION` — nobody, including company owners, may mutate
  their own operation-assignment rows. This guards the authorization system
  itself and stays absolute regardless of any policy.

---

## 4. Effective scope — who can self-approve what, once enabled

| Actor type | Live role keys                        | Coverage rule                                                                                          |
| ---------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `PI`       | PROJECT_INCHARGE                      | Item's site must be inside an active PI assignment — own site yes, **sibling site no**.                |
| `PD`       | PROJECT_DIRECTOR                      | Item's project must match an active PD assignment (any site of the project); other projects no.        |
| `ADMIN`    | COMPANY_OWNER, HO_ADMIN               | Company scope — covers every item of the company.                                                      |

Resolution details that matter operationally:

- Role assignments are read **live** with temporal validity (`effectiveFrom` /
  `effectiveTo`) and revocation (`revokedAt`) — a revoked or expired grant
  closes self-approval immediately, even while the policy stays ON.
- An actor holding several covering roles is recorded under the most senior
  precedence: ADMIN > PD > PI.
- Grant **revocation of the policy itself** is equally live: flipping a grant
  OFF closes access for all open items at once; nothing is pinned.
- Items with no project/site binding (company-scoped configuration objects such
  as competency applicability) can only ever be covered by company-scope
  (ADMIN) actor types.

## 5. Decision-time behavior contract

Every wired decision path evaluates in this order:

1. **API permission** at the item scope — failure is the normal authority
   error, never a self-approval error;
2. **effective operation** at the backing/routed department (where the domain
   uses operations);
3. the domain's other gates (state machine, version, revision-hash binding,
   evidence completeness, conflicts, readiness, competency);
4. **the self-approval check** — reached only when the actor *is* the creator
   and everything above has passed. Policy OFF (or no covering enabled actor
   type) → the original separation-of-duties error (`SELF_APPROVAL_FORBIDDEN`,
   `SELF_DECISION_DENIED`, `SELF_REVIEW_PROHIBITED`,
   `SELF_APPROVAL_NOT_ALLOWED`, `SEPARATION_OF_DUTIES`, …) exactly as before.

Because the wiring replaces nothing else, **enabling self-approval never
bypasses evidence or safety checks** — the machinery acceptance pipeline,
competency-dependent inspection acceptance, revision-hash binding, booking
conflict exclusion, and safety gates all run exactly as before.

## 6. Examples

PI with an active SITE assignment at Site A, `LEAVE_APPROVAL:PI` enabled:

- Approving their own leave request scoped to Site A → allowed, audit carries
  `selfApproved: true` with `actorType: PI`, the policy version, and the site
  scope actually used.
- Approving their own leave request scoped to sibling Site B → still
  `SELF_APPROVAL_NOT_ALLOWED` — the PI grant does not cover Site B.
- Same request after the PI's role assignment is revoked → denied again,
  instantly.

Admin (`COMPANY_OWNER`), `FINANCIAL_APPROVAL:ADMIN` enabled:

- Submitting a budget revision and approving it themselves → allowed; the
  `FINANCE_BUDGET_REVISION_DECIDED` audit row carries the grant metadata and
  `creatorPrincipalId` equal to the submitter — history is never rewritten.
- The same decision with the grant OFF → `403 SELF_APPROVAL_FORBIDDEN`, even
  for the company owner (fail-closed when the policy is absent).

## 7. Errors

| Code                          | Meaning                                                                   |
| ----------------------------- | ------------------------------------------------------------------------- |
| `COMPANY_ADMIN_REQUIRED`      | Policy write attempted without an active owner/HO-admin role.             |
| `POLICY_CHANGES_REQUIRED`     | Empty change list.                                                        |
| `POLICY_ACTION_UNKNOWN`       | Action not in the closed catalogue.                                       |
| `POLICY_ACTOR_TYPE_UNKNOWN`   | Actor type other than PI/PD/ADMIN.                                        |
| `POLICY_VERSION_CONFLICT`     | Stale `expectedVersion`, or the loser of a concurrent update race.        |
| domain separation errors      | Unchanged original errors when the policy does not authorize the actor.   |
