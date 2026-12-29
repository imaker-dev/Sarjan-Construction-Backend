# Diesel/Fuel — PI/PD and Machinery API Responsibilities

## 1. Who does what?

**Machinery staff perform daily diesel operations. PI/PD organize site stock, monitor usage, and review authorized exceptions.** The same APIs serve both groups; permissions decide which actions a person can perform.

This guide separates **recommended responsibility** from **current access**. A task assigned to Machinery in the daily workflow is not necessarily blocked for PI/PD.

| Person | Main responsibility |
|---|---|
| PI / PD | Storage setup, supplier receipts, stock oversight, low-stock thresholds, independent reviews, and exception handling within assigned scope. |
| Machinery recorder | Requests, dispensing, readings/photos, vouchers, physical counts, returns, transfers, and consumption evidence. |
| Machinery reviewer | Fuel decisions, reversal decisions, and other reviews for which the person holds the required operation. Must be different from the requester/proposer where self-decision is prohibited. |
| Operator / recipient | Confirm fuel physically received or report a discrepancy. |
| Company fuel-settings authority | Configure company-wide fuel policies. Machinery membership or PI/PD title alone is insufficient. |

### How to read the access tables

- **Allowed** means supported by the documented role/operation design, subject to current grants, membership/leadership, site/project scope, record state, and operation disables.
- **Explicit authority** means PI/PD leadership alone does not grant that action.
- **Independent reviewer** means the person must not be the creator/counter/computer for the protected decision.
- An employee cannot obtain access merely by being named as responsible in a record.

## 2. API conventions

Every route below is relative to:

```text
/api/v1/machinery/fuel
```

Example: `POST /storages` means `POST /api/v1/machinery/fuel/storages`.

Authenticated requests use a bearer token and `x-company-id`. Read/write API permissions and department operations are checked separately. Most stock operations are anchored at the storage's responsible Machinery department; machine-only operations use their documented machine scope. Transfers validate the relevant source and destination authority.

This is an ownership/workflow guide, not a replacement for the exact request schemas. Use the linked API guides for payloads, version fields, and idempotency keys.

## 3. Setup and supplier stock — normally PI/PD or the designated receiver

| Work | API | Normal owner | Machinery staff | PI/PD |
|---|---|---|---|---|
| Create storage | `POST /storages` | PI/PD | Allowed with storage operation | Allowed |
| Edit name, capacity, location, low-stock threshold/reminders | `PATCH /storages/:storageId` | PI/PD | Allowed with storage operation | Allowed |
| Deactivate / reactivate storage | `POST /storages/:storageId/deactivate`; `POST /storages/:storageId/reactivate` | PI/PD | Allowed with storage operation | Allowed, subject to lifecycle rules |
| Record measured opening stock | `POST /storages/:storageId/opening-balance` | PI/PD / designated receiver | Allowed | Allowed |
| Create supplier receipt draft | `POST /storages/:storageId/receipts` | PI/PD / designated receiver | Allowed | Allowed |
| Edit receipt draft | `PATCH /receipts/:receiptId` | Authorized receiver | Allowed | Allowed |
| Post receipt into stock | `POST /receipts/:receiptId/post` | Authorized receiver | Allowed | Allowed |
| Discard receipt draft | `POST /receipts/:receiptId/discard` | Authorized receiver | Allowed | Allowed |

**Stock effect:** creating storage does not add diesel. Opening initialization records measured existing stock once. A receipt draft does not add diesel; posting it adds only the actual received quantity.

Example: supplier states 500 L, but measured delivery is 480 L. Posting increases stock by **480 L**, not 500 L.

**Threshold versus policy:** PI can change a storage's 500 L alert threshold through `PATCH /storages/:storageId`. This is separate from company-wide settings in section 9.

## 4. Request → approve → fill → confirm — normally Machinery staff

| Work | API | Normal owner | PI/PD position |
|---|---|---|---|
| Create a machine fuel request | `POST /requests` | Machinery requester | Can also request |
| Edit own draft | `PATCH /requests/:requestId` | Requester | Can edit an authorized own draft |
| Submit draft | `POST /requests/:requestId/submit` | Requester | Can submit own request |
| Track own requests | `GET /requests?mine=true` | Requester | Can track own requests |
| Open reviewer inbox | `GET /requests?inbox=true` | Machinery reviewer with REQUEST_REVIEW | Requires the applicable review authority |
| Read request and issue totals | `GET /requests/:requestId` | Authorized requester / reviewer | Scope and read authority apply |
| Approve / partially approve / reject | `POST /requests/:requestId/decide` | Another authorized Machinery reviewer | **Explicit decision authority required; leadership alone is insufficient** |
| Cancel an eligible request | `POST /requests/:requestId/cancel` | Authorized requester | Can cancel eligible own request |
| Close unissued remainder | `POST /requests/:requestId/close-remainder` | Authorized requester | Can act under endpoint ownership/state rules |
| Record actual dispensing | `POST /issues` | Machinery dispenser | Also allowed with effective ISSUE_RECORD authority |
| Read issue | `GET /issues/:issueId` | Authorized staff / PI | Allowed within read scope |
| Obtain printable voucher data | `GET /issues/:issueId/voucher` | Machinery dispenser | Allowed with VOUCHER_PRINT |
| Confirm / dispute receipt | `POST /issues/:issueId/acknowledge` | Named recipient/operator, or authorized witness | Use the same recipient/witness rules; leadership is not proof of receipt |

### Actual daily steps

1. Machinery employee A requests diesel for a specific machine and purpose.
2. Authorized Machinery reviewer B approves the full quantity, approves a smaller quantity, or rejects.
3. The dispenser physically fills the machine.
4. The dispenser records litres, time, recipient, meter reading/photos, and fuel-level evidence where available.
5. `POST /issues` deducts stock and creates the issue, machine fill, ledger, and audit records together.
6. The recipient confirms receipt or raises a dispute. A properly authorized witness records receipt for an operator without an account.
7. The voucher can be displayed/printed. Printing and confirmation do **not** deduct stock again.

**Direct dispensing:** omitting the request is permitted only when company policy enables direct issues and the required reason/authority is supplied. It is off by default.

**Partial fulfilment:** approving 80 L and issuing 60 L leaves 20 L issuable. A first issue of the entire approved quantity fulfils the request immediately. Closing the unissued remainder does not undo diesel already issued.

## 5. Physical counts, adjustments, disputes, and reversals

| Work | API | Recommended owner | PI/PD access |
|---|---|---|---|
| Record measured storage count | `POST /storages/:storageId/counts` | Machinery recorder | Allowed |
| Review count | `POST /counts/:countId/review` | PI/PD or independent authorized reviewer | Allowed; not own count |
| Propose gain/loss adjustment | `POST /storages/:storageId/adjustments` | Machinery recorder | Allowed |
| Approve/reject adjustment | `POST /adjustments/:adjustmentId/decide` | PI/PD or independent authorized reviewer | Allowed through VARIANCE_REVIEW; not own proposal |
| View disputes | `GET /disputes`; `GET /disputes/:disputeId` | PI/PD / authorized Machinery staff | Allowed within scope |
| Resolve dispute | `POST /disputes/:disputeId/resolve` | Authorized variance reviewer | Allowed through VARIANCE_REVIEW |
| Request correction reversal | `POST /storages/:storageId/reversals` | Person identifying the erroneous entry | Allowed |
| Approve/reject reversal | `POST /reversals/:reversalId/decide` | Independent Machinery reversal approver | **Explicit authority required; leadership alone is insufficient** |
| Record machine-to-storage or supplier return | `POST /returns` | Machinery recorder | Allowed with RETURN_RECORD |

### Example: system stock and physical stock differ

1. System shows 1,000 L; Machinery measures 975 L.
2. Machinery records the count. This observation does not move stock.
3. Machinery proposes a 25 L LOSS adjustment with a factual explanation/evidence.
4. PI or another authorized independent reviewer examines it.
5. Approval posts one stock adjustment, subject to reconciliation of intervening movements. Rejection posts nothing.

Do not assume that a discrepancy is theft, evaporation, or consumption without evidence.

**Return is different from reversal:** a return records diesel physically moving back. A reversal corrects an erroneous entry. Pending acknowledgement does not prove diesel was never dispensed.

## 6. Transfers — source and destination have separate responsibilities

| Step | API | Responsible person |
|---|---|---|
| Create transfer | `POST /transfers` | Authorized source Machinery staff or PI/PD |
| Dispatch | `POST /transfers/:transferId/dispatch` | Authorized source actor; source stock decreases |
| Receive | `POST /transfers/:transferId/receive` | Authorized destination receiver; destination increases by actual received litres |
| Return undelivered diesel to source | `POST /transfers/:transferId/return-to-source` | Authorized actor recording actual return |
| Close reconciled transfer | `POST /transfers/:transferId/close` | Authorized actor after all quantities are explained |
| Cancel eligible draft | `POST /transfers/:transferId/cancel` | Authorized source actor |
| Track transfer | `GET /transfers`; `GET /transfers/:transferId` | Authorized source/destination staff and scoped PI/PD |

PI/PD can perform these operations only within the applicable boundaries. Transfer authority at one site is not unrestricted access to another site. Shortage/loss must be explicitly reconciled before closure.

## 7. Machine consumption — Machinery records, PI/PD reviews

| Work | API | Recommended owner | PI/PD access |
|---|---|---|---|
| Record fuel-level and meter observation | `POST /machines/:machineId/level-observations` | Machinery recorder | Allowed |
| Read observations | `GET /machines/:machineId/level-observations` | Machinery staff / PI | Allowed within read scope |
| Record outside vendor/supplier fill | `POST /machines/:machineId/external-fills` | Machinery recorder | Allowed |
| Create consumption cycle | `POST /machines/:machineId/consumption-cycles` | Machinery recorder | Allowed |
| Read cycles | `GET /machines/:machineId/consumption-cycles`; `GET /consumption-cycles/:cycleId` | Machinery staff / PI | Allowed within read scope |
| Review / flag cycle | `POST /consumption-cycles/:cycleId/review` | Independent PI/PD or authorized reviewer | Allowed; cannot review own computed cycle |
| Read consumption summary | `GET /machines/:machineId/consumption-summary` | PI/PD and authorized Machinery staff | Allowed with report authority |

External fills contribute to machine fuel evidence but do not debit site storage.

Example: opening 100 L, closing 60 L, no intervening additions or measured removals, and 4 engine hours means **40 L consumed and 10 L/hour**. Issuing 100 L alone does not establish consumption.

Create the initial cycle using supported evidence endpoints. Later evidence updates enqueue recalculation of affected existing cycles. Check `recompute.pendingJobs` and `deadJobs` before treating a displayed result as current. Missing evidence produces an unavailable result or an explicitly labelled estimate, never a fabricated measurement.

## 8. Offline reconciliation — Machinery records the case, independent reviewer resolves

| Work | API | Recommended owner |
|---|---|---|
| Record unresolved offline dispensing | `POST /reconciliation-cases` | Machinery recorder who has the physical facts/evidence |
| List/detail | `GET /reconciliation-cases`; `GET /reconciliation-cases/:caseId` | Authorized Machinery staff / PI/PD |
| Retry genuine issue posting | `POST /reconciliation-cases/:caseId/retry` | Authorized operational actor |
| Resolve case | `POST /reconciliation-cases/:caseId/resolve` | PI/PD or other authorized independent variance reviewer |

The case creator cannot resolve their own case. A retry must pass stock and authorization checks. Do not invent stock to make it succeed. Linked adjustments must satisfy the documented quantity, direction, storage, and non-reuse checks. Stock reconciliation alone must not be presented as measured machine-consumption evidence.

## 9. Company-wide settings — restricted configuration

| API | Purpose | Who can change it? |
|---|---|---|
| `GET /settings` | Read company fuel settings under the endpoint's authorization rules | Authorized reader |
| `PUT /settings` | Direct-issue policy, totalizer tolerance, acknowledgement-waiver policy, consumption fallback, email settings, and other supported company policies | Holder of the required company-scoped API permission and RULES_CONFIGURE operation |

**PI/PD leadership alone does not grant RULES_CONFIGURE.** A Machinery employee also needs the appropriate company-level authority; ordinary site membership is not enough.

## 10. Shared read APIs — daily oversight

| API | Shows |
|---|---|
| `GET /storages`; `GET /storages/:storageId` | Storage register and details |
| `GET /storages/:storageId/position` | Current/historical stock position |
| `GET /storages/:storageId/ledger` | Posted stock movements |
| `GET /ledger-entries/:entryId` | One ledger entry |
| `GET /storages/:storageId/summary` | Opening, movements, and closing totals |
| `GET /storages/:storageId/receipts`; `GET /receipts/:receiptId` | Supplier receipt history/detail |
| `GET /storages/:storageId/counts`; `GET /counts/:countId` | Physical count history/detail |
| `GET /storages/:storageId/adjustments`; `GET /adjustments/:adjustmentId` | Adjustment history/detail |
| `GET /storages/:storageId/reversals`; `GET /reversals/:reversalId` | Reversal history/detail |
| `GET /storages/:storageId/issues` | Storage dispensing history |
| `GET /machines/:machineId/fills` | Machine fill history |
| `GET /storages/:storageId/returns`; `GET /returns/:returnId` | Physical return history/detail |
| `GET /alerts` | Low-stock alert episodes |
| `POST /alerts/:episodeId/acknowledge` | Record that an authorized person has seen an alert |

Both PI/PD and Machinery readers remain scope/operation restricted. Acknowledging an alert does not replenish stock or resolve the shortage. Notifications use the existing inbox/realtime pipeline; email depends on the configured policy.

## 11. Recommended full daily workflow

| Order | Person | Action | API |
|---|---|---|---|
| 1 | PI | Check available diesel | `GET /storages/:storageId/position` |
| 2 | Designated receiver | Record supplier receipt | `POST /storages/:storageId/receipts` |
| 3 | Authorized receiver | Post actual received litres | `POST /receipts/:receiptId/post` |
| 4 | Machinery employee A | Request machine fuel | `POST /requests` |
| 5 | Machinery reviewer B | Approve/partially approve/reject | `POST /requests/:requestId/decide` |
| 6 | Machinery dispenser | Fill machine and submit readings/photos | `POST /issues` |
| 7 | Operator / authorized witness | Confirm receipt or dispute | `POST /issues/:issueId/acknowledge` |
| 8 | Machinery recorder | Record later fuel level/meter evidence | `POST /machines/:machineId/level-observations` |
| 9 | Machinery recorder | Create consumption cycle | `POST /machines/:machineId/consumption-cycles` |
| 10 | PI / independent reviewer | Review consumption and exceptions | `POST /consumption-cycles/:cycleId/review` |
| 11 | Machinery recorder | Perform physical stock count | `POST /storages/:storageId/counts` |
| 12 | PI / independent reviewer | Review count and any proposed adjustment | `POST /counts/:countId/review`; `POST /adjustments/:adjustmentId/decide` |

## 12. Approval rules to remember

- Fuel requester cannot decide their own request.
- Adjustment proposer cannot decide their own adjustment.
- Counter cannot review their own count.
- Reversal proposer cannot approve their own reversal.
- Consumption-cycle computer cannot review their own cycle.
- Reconciliation-case creator cannot resolve their own case.
- Recipient self-confirmation is a physical acknowledgement, not self-approval.
- Do not assume the separate self-approval policy overrides these fuel restrictions.

## 13. Payload references

- [Existing actor flows and examples](MACHINE-FUEL-ACTOR-FLOWS.md)
- [F1: Storage, receipts, ledger, transfers and adjustments](MACHINE-FUEL-F1-API.md)
- [F2: Requests, dispensing, vouchers, acknowledgements and returns](MACHINE-FUEL-F2-API.md)
- [F3/F4: Observations, consumption and offline reconciliation](MACHINE-FUEL-F3-API.md)

Prepared from the actor-flow guide and checked against the registered fuel route paths. This document explains current responsibilities; it does not change roles, grants, policies, or runtime behavior.
