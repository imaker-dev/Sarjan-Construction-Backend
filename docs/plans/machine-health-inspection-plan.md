# Machine Health-Inspection & Configurable Category Library — Architecture and Implementation Plan

**Status: READ-ONLY PLAN.** No implementation, migration, seeding, deployment, or commit has been
performed. Implementation requires separate instructions. This plan covers configurable machine
categories, document requirements, and machine health-inspection checklists for the Sarjan
Construction ERP, building on Machine Onboarding Milestone 1.

---

## Part 1 — Verified repository findings and acceptance prerequisites

### 1.1 Reusable baseline (inspected, not inferred)

| Asset | Location | Reuse verdict |
|---|---|---|
| Category master + immutable versions | `MachineryCategory` / `MachineryCategoryVersion` (schema.prisma ~5112-5155) | Direct reuse pattern for checklist template versioning: DRAFT/PUBLISHED lifecycle, immutable revision snapshot, `latestRevision`/`currentVersionId` pointer, triple-FK publish pattern. Category archiving already non-destructive (`MachineryCategoryStatus`); machines pin `categoryRevision` at creation and never rewrite. |
| Document-type configuration register | `MachineryDocumentType` (schema.prisma ~5087) | The register to EXTEND — already has `requiresExpiry`, `requiresVerification`, `sensitive`, `sensitiveOperationKey`. No parallel register needed. |
| Document-requirement hook | `descriptor.evidence` on category: `minPhotos`, `requirePrimaryPhoto`, `requiredDocumentTypes` (`setup-service.ts:371`, `validation.ts:299,418`) | Existing coarse mechanism — validated at submission. The new requirement resolution generalizes this; migration path defined in §4. |
| Machine evidence links | `MachineDocument` (typed join with verification status, expiry, remarks), `MachinePhoto` (primary-photo invariant) | Reuse as-is; replacement history needs additive rows not mutation (see §4). |
| Immutable submission snapshots | `MachineSubmission` (+ `stripSensitiveFromSnapshot`) | Precedent for pinning the exact resolved checklist + answers on inspection reports. |
| Operation authorization | Per-department evaluator in `src/modules/operation/assignment.ts` — membership/leadership/scoped-grant/deny resolution, batch variant, temporal membership window | Reuse evaluation primitives unchanged. |
| Existing operation keys (V1 bundle, 280 keys) | `src/modules/setup/machinery-bundle.ts` | **Already present and semantically correct for this feature**: `MACHINERY_INSPECTION_VIEW/SCHEDULE/ASSIGN/CONDUCT/SUBMIT/REVIEW/APPROVE/REJECT`, `MACHINERY_REINSPECTION_REQUEST`, `MACHINERY_DEFECT_REPORT`, `MACHINERY_DEFECT_RECTIFICATION_SUBMIT`, `MACHINERY_SAFETY_HOLD_APPLY/RELEASE`, `MACHINERY_INSPECTION_CHECKLIST_CONFIGURE`, `MACHINERY_INSPECTION_SCHEDULE_CONFIGURE`, `MACHINERY_CATEGORY_CONFIGURE`, `MACHINERY_DOCUMENT_REQUIREMENTS_CONFIGURE`, `MACHINERY_DOCUMENT_*` family, `MACHINERY_RETURN_INSPECTION_RECORD`. Genuine gaps listed in §6. |
| Safety inspection structures | `SafetyInspection`/`SafetyInspectionItem`/`SafetyCorrectiveAction` (schema ~4176-4285) | Site-scoped general inspections, NOT machine-linked — do not stretch them. CAPA is the reuse target for defect corrective-action tracking. Item results are only PASS/FAIL/NA — insufficient (need ATTENTION/PENDING). |
| Record-type versioning precedent | `SafetyRecordType`/`SafetyRecordTypeVersion` (~4316-4368) | Second immutable-version precedent incl. pinned review contract. |
| Hazard/incident | `SafetyHazard` + events | Reuse for safety-escalation linkage from critical findings. |
| Audit | `AuditLog` + `auditEntry` helper | Reuse. |
| Notifications/outbox/realtime | `notification/service.ts` — MACHINE_SUBMITTED/RETURNED/REGISTERED types exist with delivery-time access revalidation; outbox/websocket/email pipeline | Extend with health-report types using identical pattern. |
| Sequence | `MACHINE` sequence exists; add `MACHINE_HEALTH_REPORT` sequence (e.g. `MHR-#####`) | New catalogue entry, never-reset. |

### 1.2 Acceptance-report discrepancy verification (item 1 of the brief)

| # | Claim under verification | Inspected finding | Classification |
|---|---|---|---|
| a | Persisted sensitive-operation keys and bundle count | V1 = exactly **280 keys** (counted); V2 = 283. The actual sensitive keys in code are `MACHINERY_PURCHASE_DETAILS_VIEW`, `MACHINERY_RENTAL_COST_VIEW`, `MACHINERY_OWNERSHIP_VIEW` (`types.ts:48-52`). The acceptance report's narrative cited `MACHINERY_OWNERSHIP_FINANCIALS_VIEW` / `MACHINERY_SENSITIVE_EVIDENCE_VIEW` — **neither key exists anywhere in the codebase or catalogue**. | **Report-text inaccuracy, implementation correct.** The enforcement code uses the real keys. Prerequisite fix: correct the report/documentation naming only; no code change needed. |
| b | Explicit acceptance grants valid only while membership/leadership exists | **They are not.** Use-time evaluation (`getEffectiveOperationsAtDepartment` / `departmentsWhereOperationEffective`, assignment.ts:1313-1318, 1438-1442) treats a scoped ACTIVE grant as **self-backing**: no membership or leadership check at use time. Write-time eligibility (`assertDirectGrantEligible`) requires coverage only at the moment of writing. A PI who loses project leadership **retains acceptance authority until manually revoked**. This matches the walkthrough text ("grants persist until explicitly revoked") — deliberate, but a genuine lifecycle risk. | **Confirmed design gap** (deliberate but risky). Prerequisite decision required before this feature ships — see §1.3 P-2. |
| c | Scope checks on privileged-admin access | Verified correct: `privileged-admin.ts` probes active, non-revoked, temporally-effective `COMPANY_OWNER`/`HO_ADMIN` **system** role assignments **scoped to the same company**. Explicit role check, never inferred from READ. | **Already correct.** |
| d | Consistent sensitive-document handling across generic/machine-specific/historical/multi-link downloads | Verified consistent: (i) machine detail/list/scan serializers strip per-caller in three tiers; (ii) submission snapshots strip via `stripSensitiveFromSnapshot`; document refs in snapshots strip via `stripDocumentRefs`; (iii) `serializeDocuments` nulls `documentId` itself when not cleared — an unauthorized reader cannot even obtain the id needed to attempt a download; (iv) generic download guard evaluates **every sensitive machine link independently** (most-restrictive-wins across multi-link); (v) event payloads contain only ids/keys, never financial values. One soft spot: privileged-admin short-circuits all per-link checks — deliberate, but note it bypasses scoped operation *disables* as well as grants. | **Already correct**, with one documented-by-design caveat (owner bypasses disables for sensitive tiers — recommend confirming this is intended; flagged P-3). |

### 1.3 Prerequisite fixes/decisions before implementing this feature

- **P-1 (documentation only):** correct sensitive-operation key names in acceptance documentation — no code impact.
- **P-2 (decision + small fix, recommended):** acceptance/inspection-grant lifecycle. Because cross-department collaboration (§6) *fundamentally requires* self-backing scoped grants (a Safety inspector has neither machinery membership nor project leadership), the fix cannot be "require backing at use time." Recommended instead: **grant expiry + review** — add optional `expiresAt` to `EmployeeOperation` scoped grants, surface expiring grants in a review report, and auto-lapse them. This is a small schema + evaluation-window change, additive and backward compatible. Alternative accepted risk: document manual revocation duty. **Decision required before Phase B.**
- **P-3 (confirm intent):** privileged admin currently bypasses even administrator operation *disables* on sensitive tiers. If unintended, the probe result should clear only the grant side while still honoring explicit INACTIVE rows. Recommend keeping as-is (owner is the ultimate authority) but recording the decision.
- **P-4 (blocking for cross-department authorization):** the write-gate `assertDirectGrantEligible` requires the *target employee* to already have membership/leadership coverage at a department where the key is active. Machinery keys are never active on SAFETY departments, so **a Safety employee cannot be granted machinery inspection operations without fake Machinery membership**. A scoped-grant eligibility extension is required — designed in §6.3, small and surgical.

---

## Part 2 — Researched starter equipment library

### 2.1 Source register (all URLs verified during research)

**Indian statutory / standards (legally binding in India where applicable):**

| ID | Source | Relevance |
|---|---|---|
| IN-BOCW-56 | BOCW (RE&CS) Central Rules 1998, rules 55-56 — https://labour.tripura.gov.in/sites/default/files/2024-11/BOCW%20(RE%26CS)%20Central%20Rules%2C%201998.pdf | Lifting appliances: test+examination by competent person before first use, after strength/stability-affecting alteration or repair, after erection on site, and at least every 5 years; thorough examination at least every 12 months. Competent person = approved testing-establishment person. |
| IN-BOCW-62/70/74 | Same, rules 62 (wire ropes), 70-72 (loose gear), 73-74 (certificates, register Form XXVI, 5-year retention, production on demand) | Register + certificate forms; wire-rope examination; loose-gear heat treatment/annealing. |
| IN-FA-28/29 | Factories Act 1948 ss.28-29 — https://dgfasli.gov.in/en/public/Admin/Cms/AllPdf/65005a0c1ebde0.67745153.pdf | Hoists/lifts thorough examination 6-monthly; lifting machines, chains, ropes, lifting tackle thorough examination 12-monthly; SWL plainly marked. Applies to factory premises (e.g. batching plants/workshops), not construction sites — construction is BOCW territory. |
| IN-OSH-2020 | OSH Code 2020 + central rules G.S.R. 345(E) | India is transitioning from BOCW central rules to the OSH Code framework; exact notified rule applicability varies by state — **companies must confirm with their state authority / competent person**. This library maps both. |
| IN-IS-14473 | IS 14473-1 (cranes — inspection) | Annual inspection by experienced technician/expert engineer — referenced industry standard. |
| IN-IS-15951 | IS 15951:2011 — temporary access equipment (suspended scaffolds, MCWP) | Thorough examination at least every 6 months by competent person and after substantial alteration/major repair; work stops above manufacturer wind limit or 12.5 m/s default. |
| IN-MV-CMVR | Motor Vehicles Act 1988 / CMVR 1989 — https://www.indiacode.nic.in/ViewFileUploaded?file=Cmvr1989.pdf | Road-going vehicles: registration certificate, certificate of fitness (transport vehicles: 2 yr new, then 1-yr renewal), insurance, PUC (validity 6 months, mandatory after first year), permit where applicable. |
| IN-CPCB-GS | CPCB/MoEFCC G.S.R. 804(E) 03-11-2022 + noise rules — https://cpcb.nic.in/genset-notifications/ | Genset emission standards ("CPCB IV+"), type approval + COP for new gensets, noise limits for DG sets up to 1000 kVA (acoustic enclosure). |

**Manufacturer manuals / authoritative practice (NOT Indian law):**

| ID | Source | Relevance |
|---|---|---|
| MF-CAT-OMM | Caterpillar O&M Manual (example: 330D, SEBU8046) + Cat safety/maintenance inspection forms — https://www.petersoncat.com/sites/default/files/HC_HEX_Safety%20%26%20Maint.%20Inspection.pdf | Pre-shift walkaround structure for hydraulic excavators; maintenance-interval-schedule pattern; "severe applications need more frequent service". |
| MF-IPAF-PREUSE | IPAF MEWP Pre-Use Inspection Checklist TE-1049-EN V4.0 (Feb 2025) — https://www.ipaf.org/sites/default/files/2025-02/MEWP%20Pre-Use%20Inspection%20Check%20List%20TE-1049-EN--V4.0-20250206.pdf | MEWP daily/pre-use structure: documentation, wheels/tyres, power source, hydraulics, hoses/cables, platform, controls, safety devices. |
| MF-OSHA-1910 | OSHA 29 CFR 1910.178(q)(7) + sample checklists — https://www.osha.gov/etools/powered-industrial-trucks/operating-forklift/pre-operation | Forklifts examined daily/per-shift before service; visual key-off then operational check; defective truck removed from service immediately. (US regulation — practice reference for India.) |
| MF-HSA-PUMP | HSA (Ireland) Guidance on Safety in Concrete Pumping, Annex 2 — https://www.hsa.ie/media/5yljqguq/guidance-on-safety-in-concrete-pumping.pdf | Concrete pump boom periodic inspection item list: slew backlash/wear, pin/bush wear, pipe brackets, coupling security pins, tip safety chain, lock valves, hopper interlocks, pipeline thickness. |
| MF-PUTZ-RECUR | Putzmeister operating instructions §12 (recurring inspections) — https://www.putzmeister.com/documents/d/global/bp1742-24_en ; corroborated by Schwing US boom-inspection program | Age-dependent intervals: ≤5y every 1000h or 1y; 5-10y every 500h or 1y; >10y every 250h or 1y — machine-age-keyed scheduling precedent. |
| MF-CPA-MC | CPA (UK) Mobile Crane Operator Daily/Weekly Checks template v4 — https://cpa.uk.net/wp-content/uploads/2025/04/CPA-Mobile-Cranes-Wheeled-Daily-Checks-Template.pdf | Detailed daily pre-use item list for wheeled mobile cranes (fluids, ropes, AML/LMI, outriggers, hook over-hoist, anemometer). Overseas practice — label as such. |
| MF-CPA-TC | CPA Tower Crane Interest Group TCIG 0801 — Maintenance, Inspection and Thorough Examination of Tower Cranes — https://cpa.uk.net/wp-content/uploads/2025/04/CPA-TCIG-0801-Maintenance-Inspection-and-Thorough-Examination-of-Tower-Cranes.pdf | Four-tier inspection model (daily pre-use / weekly / in-service maintenance / intermediate); competency requirements per tier. |
| MF-WOLFF-DAILY | Wolffkran tower crane daily/weekly operator check sheets — https://www.lifting-lounge.com/fileadmin/user_upload/wolffkran/tips/Tower_Crane_Daily_Inspection_Check_Sheet.pdf | Concrete daily items incl. deadman, SWL warning systems, anti-collision test, hookblock check by slinger, brake checks with first load. |
| MF-TADANO-OM | Tadano operator manuals (e.g. CTI-500XL) — pre-operational inspection, AML use, outrigger setup checks | Manufacturer-specific precedence example. |
| MF-CPA-CONPUMP | CPA/BCPG Safe Use of Concrete Pumps v3 (Jul 2025) — https://cpa.uk.net/wp-content/uploads/2025/08/CPA-BCPG-Safe-Use-of-Concrete-Pumps-V3-July-2025.pdf | Pipeline thickness checking programme, inspection certificates content, SWL marking for boom-suspended hose. |
| MF-ASME-SUSP | ANSI/SAIA suspended-scaffold standard preview (D2 daily on-site inspections) + Indian practice guides (MKG, boltrack) | Suspended platform daily items: suspension rig tamper, directional/emergency/limit switches, overspeed governor, slack-rope device, load-limiting device; load test 1.25× rated (commissioning). |

### 2.2 Refined taxonomy

The suggested 20-family coverage is retained with three refinements:

1. **Powered machine vs attachment vs lifting accessory are distinct entity facets**, not categories. The schema must carry `equipmentKind` ∈ {`POWERED_MACHINE`, `ATTACHMENT`, `LIFTING_ACCESSORY`, `TEMPORARY_EQUIPMENT`} on the category. A bucket or breaker attachment is inspected against the host machine's checklist plus attachment-specific items; a chain sling or shackle is lifting tackle under IN-BOCW-70/IN-FA-29 with its own examination regime — it has no engine, no meter, and frequently no serial (identification by unique company asset ID + colour code).
2. Family 20 of the brief ("lifting accessories and temporary equipment") splits into `LIFTING_ACCESSORY` (slings, shackles, hooks, spreader beams) and `TEMPORARY_ACCESS` (suspended platforms, mast climbers already covered in family 6 but distinct in kind).
3. Categories are **company-configurable reference data**: the library below is starter content — identifiable, adoptable, customizable — never a claim of universal exhaustiveness. Custom categories/types are first-class.

Final category set (key — name — kind — example members):

```
EARTHMOVING            powered  excavator, backhoe loader, wheel loader, skid-steer, dozer
GRADING_COMPACTION     powered  motor grader, soil/tandem roller, plate compactor, rammer
MOBILE_LIFTING         powered  mobile/crawler/pick-and-carry/truck-mounted crane
TOWER_CRANE            powered  hammerhead/luffing/flat-top tower crane
MATERIAL_HANDLING      powered  forklift, telehandler, pallet truck, material hoist
PERSONNEL_ACCESS       powered  boom/scissor lift, personnel hoist, suspended platform, MCWP
TRANSPORT_HAULAGE      powered  truck, tipper, dumper, tractor + trailer
TANKER_SERVICE         powered  water/fuel tanker, service/lube truck
CONCRETE_PRODUCTION    powered  batching plant, stationary mixer, transit mixer
CONCRETE_PUMPING       powered  stationary pump, boom pump/placer, placing boom
CONCRETE_FINISHING     powered  vibrator, screed, power trowel, floor grinder
REBAR_FABRICATION      powered  bending/cutting/threading/shearing machine
WELDING_CUTTING        powered  welding generator/rectifier, cutting set
POWER_GENERATION       powered  diesel/gas generator, lighting tower, distribution equipment
COMPRESSOR_PNEUMATIC   powered  air compressor, water/dewatering pump, pneumatic breaker system
PILING_DRILLING        powered  piling rig, rotary/CFA rig, diaphragm-wall equipment
ROADWORK               powered  paver, milling machine, asphalt sprayer, kerb layer
CRUSHING_SCREENING     powered  crusher, screen, conveyor stacker
SMALL_POWER_TOOLS      powered  handheld powered tools (breakers, saws, drills)
LIFTING_ACCESSORY      tackle   slings, shackles, hooks, spreader/lifting beams, chain blocks
```

Each category carries machine *types* (subdivision) and may carry model-specific overlays.
Manufacturer/model-specific instructions always take precedence over generic items (§5 precedence).

### 2.3 Document-requirement research matrix

Per ownership type and equipment class, sourced (statutory anchors marked IN-*):

| Requirement | Applies to | Legal driver (India) | Required at | Validity/expiry | Blocks |
|---|---|---|---|---|---|
| Ownership invoice / purchase evidence | owned (sensitive) | company policy | onboarding acceptance | none | acceptance |
| Rental agreement + vendor authorization | rented | company policy | onboarding acceptance | agreement end date | acceptance |
| Client/subcontractor authorization letter | client/subcontractor-provided | company policy | onboarding acceptance | authorization validity | acceptance |
| Operator manual / technical specification | all powered | manufacturer instruction (IPAF item 2 pattern) | onboarding acceptance | none | configurable |
| Registration certificate (RC, Form 23) | road-going transport | IN-MV-CMVR | onboarding acceptance | per RC | acceptance + readiness |
| Certificate of fitness | transport vehicles | IN-MV-CMVR (2yr new/1yr renewal) | before road use | expiry-driven | readiness |
| Insurance certificate | road-going; often all plant | IN-MV-CMVR (road); contract (plant) | onboarding acceptance | expiry-driven | acceptance (road) / configurable (plant) |
| PUC certificate | road-going ICE vehicles | IN-MV-CMVR (6-month validity) | before road use | expiry-driven | readiness |
| Permit (national/state/goods) | transport vehicles as applicable | IN-MV-CMVR | before road use | expiry-driven | readiness |
| Lifting-appliance test & examination certificate (Forms IV/VI family) | cranes, hoists, lifting appliances | IN-BOCW-56/74: before first use, after erection, after strength-affecting repair, ≤5-yr test, 12-month thorough exam | before first lifting use on site | 12-month cycle + event-driven | readiness + acceptance for lifting kinds |
| Wire-rope examination record | rope-bearing lifting equipment | IN-BOCW-62 | periodic | per competent person | readiness |
| Loose-gear/tackle certificates | lifting accessories | IN-BOCW-70/72, IN-FA-29 (factory) | before first use + annual thorough exam | 12-month | readiness |
| Competent-person thorough-examination report | all lifting kinds | IN-BOCW-56(b), IN-IS-15951 (access, 6-monthly) | recurring | 6/12-month per equipment kind | readiness |
| Genset type-approval/COP evidence + acoustic enclosure compliance | diesel generators | IN-CPCB-GS | onboarding acceptance | per certification | configurable |
| Installation/erection inspection certificate | tower cranes, hoists, suspended platforms, batching plants | IN-BOCW-56(a) erection; IN-IS-15951 | before first use after each erection/relocation | per erection event | readiness |
| Service/repair history + outstanding-defect declaration | all (esp. rented) | company policy / manufacturer | onboarding receipt | none | configurable |
| Employee licences/medicals | operators | existing employee/operator domain | — | — | **never duplicated** — linked by reference only (§4.5) |

Overseas guidance (UK LOLER/PUWER, OSHA, CPA, HSA) informed item-level content only and is
never presented as Indian legal requirement anywhere in the library.

---

## Part 3 — Starter checklist design

### 3.1 Item schema (the machine-readable contract)

Every checklist item in every template conforms to:

```
key               stable snake_case item key, unique within the template, NEVER reused
                  for a different meaning across revisions
section           logical group (documentation / fluids / structure / safety_devices / ...)
description       what the inspector checks, in plain imperative language
applicability     optional { equipmentKinds?, engineRequired?, meterRequired?, ownershipTypes?,
                  machineTypes?, conditionExpr } — evaluated at resolution time
responseType      PASS_FAIL | PASS_FAIL_ATTENTION | MEASUREMENT | TEXT | COUNT
unit              optional unit string for MEASUREMENT (hours, mm, bar, m/s, ...)
limits            optional { min?, max?, source } — ONLY where a source backs the number;
                  otherwise the item references the approved manufacturer procedure instead
required          boolean — unanswered required items never count as passed
naAllowed         boolean — whether NOT_APPLICABLE is a permitted answer
severity          INFO | LOW | MEDIUM | HIGH | CRITICAL (severity of a FAIL answer)
holdEffect        NONE | ADVISORY | SAFETY_HOLD — automatic effect of a FAIL on submission
failRequires      { remarks?: boolean, photos?: boolean, minPhotos?: number }
competency        OPERATOR | MACHINE_SUPERVISOR | SAFETY_OFFICER | COMPETENT_PERSON_EXTERNAL |
                  MANUFACTURER_TECHNICIAN — minimum inspector authorization for the item
sourceRef         catalogue id from the source register (Part 2.1) or null for company-added
status            REVIEWED_REQUIREMENT | SUGGESTED_DRAFT — provenance honesty per item
```

Response semantics (stored per answer): `PASS | FAIL | ATTENTION | NOT_APPLICABLE | PENDING`.
Rules: required items left `PENDING`/unanswered block submission (never count as passed);
`NOT_APPLICABLE` requires remarks when `naAllowed`; `ATTENTION` never creates a hold but
always creates an advisory defect; a `FAIL` with `holdEffect: SAFETY_HOLD` creates the hold
automatically at submission time (§7).

### 3.2 Inspection-purpose separation

Five distinct template purposes, each a separately versioned template family:

| Purpose | Cadence/trigger | Typical inspector |
|---|---|---|
| INITIAL_RECEIPT | once at onboarding/before first use at a site | machinery supervisor/competent person |
| PRE_USE | every shift/day before operation | operator (competency OPERATOR) |
| PERIODIC | configurable calendar/hour-meter recurrence, source-backed | supervisor/competent person per item |
| POST_REPAIR | after any repair affecting strength/stability/safety function | competent person |
| RELOCATION_REASSEMBLY | after erection/relocation/reassembly (tower cranes, hoists, platforms, batching) | competent person — statutory for lifting appliances (IN-BOCW-56) |

Recurrence configuration (per template binding): `{ frequencyType: CALENDAR|METER|EVENT|HYBRID,
intervalDays?, intervalHours?, onEvents?, severeServiceFactor? }` — manufacturer intervals
expressed in machine-hours must be meter-driven, with calendar fallback only as a documented
company choice. Age-keyed schedules (concrete pumps per MF-PUTZ-RECUR) are first-class:
`ageBands: [{ upToYears: 5, intervalHours: 1000, intervalDays: 365 }, ...]`.

### 3.3 Common equipment section (composed into all powered machines)

The COMMON powered-machine section (~18 items) is defined once and composed into every powered
category — walkaround structure following MF-CAT-OMM: fluid levels and leaks, structural
walkaround, guards, steps/handholds, lights/mirrors/beacons/horn, fire extinguisher, operator
manual present, ROPS/FOPS where fitted, seat belt, warning decals legible, hour meter
functional, housekeeping. Full content in the machine-readable catalogue.

### 3.4 Per-category starter checklists

The machine-readable catalogue (`docs/plans/machine-health-starter-library.json`) contains the
full structured content. Depth honesty: deeply sourced families are EARTHMOVING, MOBILE_LIFTING,
TOWER_CRANE, PERSONNEL_ACCESS, MATERIAL_HANDLING, CONCRETE_PUMPING, TRANSPORT_HAULAGE,
POWER_GENERATION, LIFTING_ACCESSORY (items traceable to Part-2.1 sources, item status
REVIEWED_REQUIREMENT where statutory, SUGGESTED_DRAFT where practice-derived). Remaining
families carry structurally complete but practice-level SUGGESTED_DRAFT content that companies
MUST validate against the manufacturer manual of their actual models before relying on it —
the library import marks them as drafts requiring review, exactly as the brief requires.

Representative extraction (full data in the JSON):

**MOBILE_LIFTING — PRE_USE (operator daily), selected items:**
- `fluids_engine_oil` — engine oil level within marks (MF-CPA-MC item 1) — PASS_FAIL, required, severity MEDIUM, hold NONE
- `safety_lmi_aml_function` — load moment indicator/AML powers up, no fault, not overridden (MF-TADANO-OM, MF-CPA-MC) — PASS_FAIL, required, severity CRITICAL, hold SAFETY_HOLD, fail photos+remarks, competency OPERATOR
- `ropes_condition` — wire ropes correctly reeved on drums/sheaves, no visible broken wires/distortion/corrosion (MF-CPA-MC item 19) — PASS_FAIL_ATTENTION, CRITICAL, SAFETY_HOLD
- `hook_overhoist` — hook over-hoist/anti-two-block function test (MF-CPA-MC item 22) — CRITICAL, SAFETY_HOLD
- `outrigger_setup` — outriggers fully deployed per load chart, mats/bogging correct, machine level (MF-TADANO-OM) — CRITICAL, SAFETY_HOLD
- `anemometer_function` — anemometer operational (MF-CPA-MC) — HIGH, ADVISORY
- `telematics statutory_cert_in_date` — thorough examination certificate in date (IN-BOCW-56) — REVIEWED_REQUIREMENT, CRITICAL, SAFETY_HOLD

**TOWER_CRANE — PRE_USE adds:** deadman control cut-out, hoist/luffing/trolley limit function
tests, slew brake, SWL warning audible+visual, anti-collision/zoning test where fitted, hook
swivel+catch by slinger-signaler, brake check with first load (MF-WOLFF-DAILY).
**TOWER_CRANE — RELOCATION_REASSEMBLY:** erection crew competence, foundation/anchors per
manufacturer, torque of structural bolts per approved procedure, mast plumb within
manufacturer tolerance (NO invented number — references the approved procedure), test erection
certificate by competent person (IN-BOCW-56 — REVIEWED_REQUIREMENT).

**PERSONNEL_ACCESS (MEWP) — PRE_USE:** statutory exam in date, operator manual with machine,
rescue plan + nominated ground rescue person, tyres/wheels, fluid leaks, hydraulic hoses,
platform gate interlock, guardrails/toe boards, emergency lowering/auxiliary power, ground +
platform emergency stops, tilt alarm, descent alarm, pothole protection (scissors), harness
anchor points (MF-IPAF-PREUSE verbatim structure). Wind item: MEASUREMENT or pass/fail against
manufacturer limit — never an invented number.

**CONCRETE_PUMPING — PERIODIC:** boom structure/welds visual + NDT when competent person deems
necessary, slewing backlash/rack/thrust-pad/ring-bolt measurements, boom pin/bush wear and pin
security, pipe bracket condition, coupling security pins present, boom tip safety chain +
anchorage, lock valves on rams, hopper grille/interlock, pipeline wall-thickness programme with
records (MF-HSA-PUMP, MF-CPA-CONPUMP) — measurements recorded in mm against the approved
procedure, not invented thresholds. Scheduling age-keyed per MF-PUTZ-RECUR.

**POWER_GENERATION — PRE_USE/PERIODIC:** oil/coolant/fuel levels, leaks, battery, belts,
acoustic enclosure doors/panels intact (noise compliance — IN-CPCB-GS), earthing continuity
(earth electrode connection visually intact), output voltage/frequency stability under test
load per approved procedure, emergency stop, fuel containment/bunding, exhaust routing,
fire extinguisher. Emission compliance is a DOCUMENT requirement (type approval), not an
inspector measurement — correctly modeled in Part 4, not as a checklist measurement.

**TRANSPORT_HAULAGE — PRE_USE:** statutory documents in cab/in date (RC/fitness/insurance/PUC
as applicable — cross-check items referencing the document domain), tyres incl. pressure/tread
visually, wheel nuts, brakes service+parking, steering, lights/indicators/beacons, reverse
alarm, mirrors/cameras, load body/tailgate securing, tipping body props per approved manual
procedure (never an invented procedure), fifth-wheel/kingpin security for tractors/trailers.

**LIFTING_ACCESSORY:** distinct inspection model — no engine/meter sections; identification
(ID mark/colour code legible), SWL marked and legible (IN-BOCW/IN-FA-29 pattern), physical
condition per type (chain: stretched/worn/gouged links; wire-rope sling: broken wires/ferrule
condition; shackle: pin/thread/body distortion; web sling: cuts/abrasion/label legibility),
rejection is FAIL with SAFETY_HOLD and remove-from-service semantics; thorough-examination
certificate in date (12-month cycle) is REVIEWED_REQUIREMENT. These items are pass/fail only —
no measurement items without a manufacturer procedure.

**SMALL_POWER_TOOLS:** guards in place, cable/plug condition or battery integrity, deadman/
trigger function, correct accessory/disc fitted and rated, casing/vibration/damage check —
all SUGGESTED_DRAFT pending company policy and manufacturer references.

### 3.5 Machine without engine or meter (explicit example)

A suspended platform or manual pallet truck resolution composes: no fluids/engine sections
(applicability `engineRequired: true` drops them), no hour-meter capture (the report omits
meter readings when resolution marks `meterCapture: NONE`), and mechanical/structural/
safety-device items only. The catalogue includes both examples in full
(`PERSONNEL_ACCESS` suspended-platform type; `TRANSPORT_HAULAGE` manual-pallet-truck type).

---

## Part 4 — Configurable document requirements

### 4.1 Model — extend, never parallel

`MachineryDocumentType` stays the single register. Additive extension (new nullable columns only):

```
MachineryDocumentType  += {
  validityDefaultDays: Int?           // default validity when issuer prints no expiry
  reminderLeadDays:    Int?           // renewal-reminder lead time
  blocksAcceptanceDefault: Boolean    // default onboarding-acceptance blocking
  blocksReadinessDefault:  Boolean    // default operational-readiness blocking
}
```

New requirement-resolution table (the configurable ruleset):

```
MachineDocumentRequirement {
  id, companyId,
  documentTypeId            -> MachineryDocumentType
  categoryId?               -> MachineryCategory      (null = all categories)
  machineTypeKey?           String                    (null = all types in category)
  equipmentKind?            POWERED_MACHINE|ATTACHMENT|LIFTING_ACCESSORY|TEMPORARY_EQUIPMENT
  ownershipTypes:           MachineOwnershipType[]    (empty = all)
  siteScopeType?            COMPANY|PROJECT|SITE + scopeId?   — site-level additions
  requiredAtStage           ONBOARDING_ACCEPTANCE | BEFORE_FIRST_USE | OPERATIONAL_READINESS
  verificationRequired      Boolean (default from type)
  validityRule              { mode: DOCUMENTED_EXPIRY | FIXED_DAYS | NONE, fixedDays? }
  reminderPolicy            { enabled, leadDays, escalateAfterDays?, recipientsRule }
  absenceBlocks             NONE | ACCEPTANCE | READINESS | BOTH
  expiryBlocks              NONE | READINESS
  multipleFilesAllowed      Boolean (default true)
  status                    DRAFT|ACTIVE|ARCHIVED + version/audit columns
}
```

Resolution (deterministic): collect ACTIVE requirements matching the machine's category
lineage, type, equipmentKind, ownershipType, and site scope → specificity-ordered dedupe
(machine-type > category > kind > global; site-scope augments, never removes company rules)
→ frozen into the machine's requirement snapshot at acceptance and re-resolved on demand
thereafter. A document type archived later never deletes history — archived types remain
satisfied by existing accepted evidence but cannot be attached anew.

### 4.2 Requirement satisfaction semantics

- Satisfaction = at least one `MachineDocument` of the type in VERIFIED state (or UPLOADED
  when `verificationRequired=false`), non-expired per validityRule, backed by an AVAILABLE
  document in the Document service (quarantined files never satisfy).
- Replacement history: `MachineDocument` gains `replacesMachineDocumentId` (self-FK) +
  `supersededAt` — replacement is additive; prior rows never mutate or delete.
- Expiry monitoring: a scheduled outbox-driven pass emits `MACHINE_DOCUMENT_EXPIRING` /
  `MACHINE_DOCUMENT_EXPIRED` notifications per reminderPolicy; expiry transitions feed the
  readiness view (Part 7) — a document expiring mid-deployment degrades readiness, never
  silently.
- Absence blocking evaluates at stage gates: acceptance review surfaces missing
  acceptance-blocking requirements as hard validation; readiness re-checks continuously.

### 4.3 Employee qualifications stay in the operator domain

Operator licences and medical records are NEVER machine documents. The UI links into the
`MACHINERY_OPERATOR_QUALIFICATION_*` domain by reference only; qualification expiry affects
operator-assignment eligibility, not machine document compliance. No sensitive employee files
are duplicated into the machinery evidence store.

---

## Part 5 — Template composition and versioning

### 5.1 Model

```
MachineChecklistTemplate {
  id, companyId, key, name,
  purpose          INITIAL_RECEIPT | PRE_USE | PERIODIC | POST_REPAIR | RELOCATION_REASSEMBLY
  scope            LIBRARY | CATEGORY | SITE | MACHINE
  categoryId? / machineTypeKey? / siteId? / machineId?      (per scope)
  libraryKey? / libraryVersion? / locallyModified           (starter-library provenance)
  status           DRAFT | PUBLISHED | RETIRED
  latestRevision, currentVersionId, version, audit columns
}
MachineChecklistTemplateVersion {          — append-only, immutable, never updated
  id, companyId, templateId, revision,
  itemsJson        — full ordered item array per §3.1
  publishedAt, publishedByPrincipalId, createdAt
}
MachineChecklistBinding {                  — where a template applies + recurrence
  id, companyId, templateId, categoryId?, machineTypeKey?, siteId?, machineId?,
  priority Int, recurrenceJson (§3.2), status ACTIVE|DISABLED, effectiveFrom?, effectiveTo?
}
MachineChecklistOverride {                 — authorized site/machine customizations
  id, companyId, machineId? / siteId?,
  baseTemplateVersionId, action ADD|REMOVE|MODIFY, itemKey, itemJson?,
  reason String (mandatory, immutable after approval),
  status DRAFT | PENDING_REVIEW | APPROVED | REJECTED,
  reviewedByPrincipalId?, reviewedAt?, reviewNotes?, version, audit columns
}
```

### 5.2 Deterministic resolution (machine + purpose at time T)

```
1. COMMON powered-machine section              (equipmentKind == POWERED_MACHINE only)
2. + CATEGORY template for machine.category/type (highest-priority ACTIVE binding)
3. + MODEL overlay items where a manual-derived overlay exists for machine.model
4. + APPROVED SITE-scope additions for machine.siteId
5. + APPROVED MACHINE-scope additions
6. − APPROVED REMOVE overrides (most specific scope wins; see §5.3 guardrails)
7. duplicate stable keys across layers → more specific layer's definition wins IN FULL
   (no field-level merge); every collision is recorded in the resolution audit payload
8. items failing applicability evaluation drop out WITH per-item recorded reasons
```

The resolution output — the full item array with the origin layer of every item — is pinned
**verbatim** onto each health report at creation (`checklistSnapshot` + `resolutionAuditJson`).
Publishing or editing templates afterward never touches completed or in-flight reports.

### 5.3 Removal/erasure guardrails

- REMOVE/MODIFY of a CRITICAL-severity or REVIEWED_REQUIREMENT item requires
  `MACHINERY_INSPECTION_CHECKLIST_CONFIGURE` **plus** an independent review approval
  (new operation `MACHINERY_CHECKLIST_CRITICAL_OVERRIDE_REVIEW` — genuine gap, Part 6).
- Overrides carry a mandatory immutable reason; approved overrides cannot be edited, only
  superseded by a new reviewed override.
- Reports pin items, answers, evidence references, actor, timestamps, and review decisions
  immutably. Template edits cannot rewrite a completed report, cannot erase a failed
  inspection, and cannot release a safety hold — holds are independent entities released
  only through the Part-7 authority path.

### 5.4 Library import/upgrade discipline

Starter templates are identifiable reference content (`libraryKey`/`libraryVersion`). Import
copies them into company scope as DRAFT; the company publishes explicitly. Re-import or
library upgrade NEVER overwrites company rows: it produces new library revisions plus a diff
report (added/changed/removed item keys per template); adoption is an explicit reviewed
action. Items the company edited carry `locallyModified` and are excluded from auto-adoption.

### 5.5 Configuration-gap rule

If resolution finds no applicable PUBLISHED template for a machine+purpose, the outcome is an
explicit `CHECKLIST_CONFIGURATION_GAP`: machine detail and inspection creation surface the
gap as a configuration error (with the exact missing layer — e.g. "no PUBLISHED PERIODIC
template bound to category TOWER_CRANE"), inspection creation is blocked, and no report can
be fabricated. A missing checklist never resolves to a passing result.

---

## Part 6 — Authorization design: Machinery, PI/PD, Safety participation

### 6.1 Operation matrix (reused keys unless marked NEW)

| Capability | Operation key | Notes |
|---|---|---|
| View categories/checklists/templates | `MACHINERY_CATEGORY_CONFIGURE`? NO — use `MACHINERY_INSPECTION_VIEW` (reports) and a NEW lightweight `MACHINERY_LIBRARY_VIEW` | gap G-1: no read-only library key exists today |
| Create/edit draft categories | `MACHINERY_CATEGORY_CONFIGURE` | reuse |
| Publish/retire category versions | `MACHINERY_CATEGORY_CONFIGURE` (publish is same-domain, already the pattern in onboarding) | reuse |
| Create/edit draft checklist templates (company/category scope) | `MACHINERY_INSPECTION_CHECKLIST_CONFIGURE` | reuse |
| Publish/retire checklist template versions | `MACHINERY_INSPECTION_CHECKLIST_CONFIGURE` — distinct from conduct authority by design | reuse |
| Configure document requirements | `MACHINERY_DOCUMENT_REQUIREMENTS_CONFIGURE` | reuse |
| Configure recurrence/schedules | `MACHINERY_INSPECTION_SCHEDULE_CONFIGURE` + `MACHINERY_INSPECTION_SCHEDULE` | reuse |
| Propose site/machine-specific checks (draft overrides) | NEW `MACHINERY_CHECKLIST_OVERRIDE_PROPOSE` | gap G-2 |
| Review/approve critical overrides | NEW `MACHINERY_CHECKLIST_CRITICAL_OVERRIDE_REVIEW` | gap G-3 — independent of proposer |
| Conduct inspections | `MACHINERY_INSPECTION_CONDUCT` | reuse — competency checked per item (§6.4) |
| Submit inspection reports | `MACHINERY_INSPECTION_SUBMIT` | reuse |
| Review/approve/return reports | `MACHINERY_INSPECTION_REVIEW` / `APPROVE` / `REJECT` | reuse |
| Request reinspection | `MACHINERY_REINSPECTION_REQUEST` | reuse |
| Report defects / submit rectification | `MACHINERY_DEFECT_REPORT` / `MACHINERY_DEFECT_RECTIFICATION_SUBMIT` | reuse |
| Apply safety hold | `MACHINERY_SAFETY_HOLD_APPLY` (+ automatic on critical FAIL) | reuse |
| Release safety hold | `MACHINERY_SAFETY_HOLD_RELEASE` — distinct, never implied | reuse |
| Record return/off-hire inspection | `MACHINERY_RETURN_INSPECTION_RECORD` | reuse |

Leadership-inheritability follows the existing catalogue pattern: view/review keys inheritable
in-boundary for PI/PD; conduct/publish/hold-release NOT inheritable (membership or explicit
scoped grant). Sensitive financial evidence rules are untouched — inspection artifacts contain
no financial data by design (validated: answer payloads reject cost fields).

### 6.2 PI/PD boundary discipline

PI/PD act only inside their authorized project/site boundary — enforced by the existing
per-department evaluator + site-scoped permission targets, no new machinery needed. A
site-level override proposal affects only that site (or machine): `MachineChecklistOverride`
rows are physically scoped by `siteId`/`machineId` and composition never propagates them to
the company template. Publishing company-wide templates requires the operation effective at
the **company-scope machinery department** — a site-scoped holder cannot satisfy that.

### 6.3 Safety employees — cross-department authorization WITHOUT fake membership (fixes P-4)

Inspected problem: `assertDirectGrantEligible` (assignment.ts) requires the *target employee*
to already have membership/leadership coverage at a department where the operation key is
ACTIVE. Machinery keys are ACTIVE only on machinery departments, so a Safety-department
employee can never receive `MACHINERY_INSPECTION_CONDUCT` scoped to the machinery department —
the eligibility probe finds no backing in the safety employee's own coverage. Fake Machinery
membership is the only current workaround — explicitly disallowed by the brief.

**Proposed surgical extension** (no evaluator semantics change, no bypass of disables or
tenant boundaries):

```
assertDirectGrantEligible — add a third eligibility path:
  if the write is SCOPED (departmentId present) AND
     the operation key is ACTIVE at THAT target department AND
     the writer holds OPERATION_EMPLOYEE_ASSIGN authority covering the target department
     (company scope, or in-boundary scoped with operationManage delegation)
  → eligible. The target employee needs no prior coverage.
```

Use-time evaluation is unchanged: the scoped ACTIVE grant is self-backing at exactly that
department (already the verified model) — meaning the Safety inspector holds
`MACHINERY_INSPECTION_CONDUCT` **only at the granted machinery department**, still subject to
scoped/global disables (INACTIVE rows always win), tenant isolation (companyId everywhere),
and audit on every grant/revoke. No fake membership, no inheritance widening, no disable
bypass. The same path serves PI/PD acceptance grants and any future cross-department
collaboration (e.g. Finance verifying machinery rental bills).

Competency refinement: checklist items carry their own `competency` requirement (§3.1);
conduct authority alone does not certify competency — item answers from an inspector whose
recorded competency/qualification (operator domain reference) doesn't meet the item level are
flagged `competencyGap: true` in the report for reviewer attention rather than hard-blocked
(hard-blocking is a company policy toggle in the template's `reviewPolicy`).

### 6.4 Role matrix summary

| Actor | Typical path |
|---|---|
| Machinery staff | membership → conduct/submit/defect keys inherently; configure keys by grant |
| Machinery lead/HO | company-scope machinery dept membership/grants → publish, configure, release holds |
| PI/PD in-boundary | leadership inheritance for view/review/return; explicit scoped grants for acceptance/override-review; propose site overrides for own sites |
| Safety officer | explicit scoped grants at machinery departments (§6.3) for conduct/review; safety-hazard linkage via existing SAFETY domain authority |
| External competent person | NOT a system user — recorded as `competentPersonName/CertificateRef` + document evidence on statutory items; company inspector countersigns |

---

## Part 7 — Machine health report and defect flow

### 7.1 Report model

```
MachineHealthReport {
  id, companyId, machineId, departmentId, siteId, projectId,
  purpose,                                — §3.2 enum
  templateVersionId, checklistSnapshot Json, resolutionAuditJson,   — pinned verbatim
  status       DRAFT | IN_PROGRESS | SUBMITTED | UNDER_REVIEW | RETURNED |
               REINSPECTION_REQUIRED | COMPLETED | VOID
  inspectionAt DateTime, localWorkDate String(10),      — site-local work date pattern
  inspectorEmployeeId, inspectorCompetencySnapshot Json,
  reviewerPrincipalId?, reviewedAt?, reviewNotes?,
  meterReadingHours Decimal?, meterReadingKm?,          — omitted when meterCapture NONE
  meterEvidenceDocumentId?,
  overallResult  PASS | PASS_WITH_ATTENTION | FAIL | INCOMPLETE   — computed, never free-form
  safetyHoldCreatedId?, submissionHistory Json (append-only),
  idempotencyKey unique per inspector, version, audit columns
}
MachineHealthReportItem {
  id, companyId, reportId, itemKey, section, lineNo,
  answer PASS|FAIL|ATTENTION|NOT_APPLICABLE|PENDING (default PENDING),
  measurementValue Decimal?, measurementUnit?,
  remarks?, photoDocumentIds uuid[] — replaced by typed join rows (see note),
  competencyGap Boolean, createdAt/updatedAt
}
MachineHealthDefect {
  id, companyId, machineId, reportId?, itemKey?,
  severity, description, status OPEN|RECTIFICATION_SUBMITTED|VERIFIED_CLOSED|ESCALATED,
  correctiveActionId? → SafetyCorrectiveAction (reuse, optional link),
  dueDate?, rectificationNotes?, verifiedByPrincipalId?, verifiedAt?,
  raisedByEmployeeId, audit…
}
MachineSafetyHold {
  id, companyId, machineId,
  source AUTOMATIC_CRITICAL_FAIL | MANUAL | STATUTORY_EXPIRY,
  reportId?, defectId?, reason, appliedByPrincipalId?, appliedAt,
  status ACTIVE | RELEASED,
  releasedByPrincipalId?, releasedAt?, releaseReason?, releaseEvidenceDocumentId?,
  releaseReviewedByPrincipalId?,             — release requires review countersign
  version, audit — full apply/release event history immutable
}
```

Photo evidence uses typed join rows (`MachineHealthReportItemPhoto`) rather than id arrays —
consistent with the MachineDocument lesson in onboarding. Item photos reuse the Document
service pipeline (quarantine/AVAILABLE; sensitive machinery download guard extended to cover
health-evidence links — though health evidence is non-financial, machine-evidence access rules
still apply per Part 6).

### 7.2 Lifecycle

```
DRAFT → IN_PROGRESS → SUBMITTED → UNDER_REVIEW → COMPLETED
                     ↑              ↓ (returned for correction)
                     └── RETURNED → (corrected, resubmitted — immutable revision chain)
        reviewer may also → REINSPECTION_REQUIRED → new linked report supersedes
```

- Self-review hard-denied (same rule as registration acceptance).
- Unanswered required items block submission server-side (PENDING never passes).
- Overall result computed: any FAIL → FAIL; else any ATTENTION → PASS_WITH_ATTENTION; else PASS.
- On submission with a critical-FAIL (`holdEffect: SAFETY_HOLD`): transactionally creates the
  `MachineSafetyHold` (AUTOMATIC_CRITICAL_FAIL) + defect rows + outbox notifications.
- **Hold release is never automatic**: completing a repair, closing a defect, or a later
  passing inspection does NOT release an outstanding hold. Release requires
  `MACHINERY_SAFETY_HOLD_RELEASE` + countersign review + reason (+ optional evidence doc).
  A later passing inspection is *evidence input* to the release decision only.
- Registration state, checklist completion, and operational clearance stay distinct:
  registration says what the machine IS; reports say what condition it was in; readiness
  says whether it may be used — no hierarchy collapse.

### 7.3 Readiness contract (for future booking/operation APIs — contract only, NOT implemented)

```
machineOperationalReadiness(machine, atTime) → {
  state: READY | READY_WITH_ADVISORY | NOT_READY | UNKNOWN_CONFIGURATION_GAP,
  blockers: [ { code: SAFETY_HOLD_ACTIVE | DOCUMENT_EXPIRED | DOCUMENT_MISSING |
                    INITIAL_INSPECTION_MISSING | PERIODIC_INSPECTION_OVERDUE |
                    REGISTER_DEACTIVATED | CANCELLED,
                detail } ],
  advisories: [ OPEN_ATTENTION_DEFECT | DOCUMENT_EXPIRING | INSPECTION_DUE_SOON ],
  evaluatedAt, inputsSnapshot
}
```

Inputs: registration/register-state, active holds, document requirement satisfaction +
validity, initial-inspection completion (where policy requires), periodic-inspection
currency per recurrence bindings. **Explicit non-claims:** no booking/allocation/start
endpoints exist yet; nothing blocks machine start today because no start API exists; this
contract is the interface those future APIs MUST consume, and this milestone does not
implement or enforce it. `UNKNOWN_CONFIGURATION_GAP` is a first-class state — missing
checklist configuration degrades readiness to UNKNOWN, never silently READY.

---

## Part 8 — APIs, realtime behavior, and tests

### 8.1 Route matrix (all under /api/v1, x-company-id, TypeBox-validated)

Category/library & templates:

| Method + route | Permission / operation | Notes |
|---|---|---|
| GET /machinery/library/catalogue | authed + `MACHINERY_LIBRARY_VIEW` (NEW) at company | browsable starter library before import |
| POST /machinery/library/import | `MACHINERY_CATEGORY_CONFIGURE` company-scope | copies library revision as DRAFTs; idempotent per libraryVersion |
| GET/POST /machinery/checklist-templates | view / `MACHINERY_INSPECTION_CHECKLIST_CONFIGURE` | keyset pagination; filter scope/purpose/status |
| GET /machinery/checklist-templates/:id | view | includes versions list |
| PATCH /machinery/checklist-templates/:id | configure op, DRAFT only, expectedVersion | optimistic concurrency |
| POST /machinery/checklist-templates/:id/publish | configure op | immutable version; expectedVersion |
| POST /machinery/checklist-templates/:id/retire | configure op | never deletes; machines/reports unaffected |
| GET /machinery/checklist-templates/:id/versions/:rev | view | immutable snapshot |
| POST /machinery/checklist-overrides | `MACHINERY_CHECKLIST_OVERRIDE_PROPOSE` (NEW) | site/machine scoped |
| POST /machinery/checklist-overrides/:id/review | configure op or CRITICAL_OVERRIDE_REVIEW for critical | approve/reject + notes |
| GET /machines/:id/applicable-checklists?purpose= | machine read + inspection view | resolution preview incl. gaps |
| GET /machines/:id/document-requirements | machine read | resolved requirements + satisfaction state |

Document requirements:

| Method + route | Operation |
|---|---|
| GET/POST /machinery/document-requirements | view / `MACHINERY_DOCUMENT_REQUIREMENTS_CONFIGURE` |
| PATCH /machinery/document-requirements/:id | configure, expectedVersion |
| POST /machinery/document-requirements/:id/archive | configure |
| GET /machines/:id/document-compliance | machine read — per-requirement satisfaction/evidence/expiry |

Inspections/health:

| Method + route | Operation |
|---|---|
| POST /machines/:id/health-reports | `MACHINERY_INSPECTION_CONDUCT` at backing dept (+ assignment rules) |
| GET /machines/:id/health-reports / :id/health-summary | `MACHINERY_INSPECTION_VIEW` |
| GET /health-reports/:id | view op at backing dept |
| PATCH /health-reports/:id/items/:itemKey | conduct — answers/measurements/remarks, expectedVersion |
| POST /health-reports/:id/photos | conduct — typed evidence rows via Document pipeline |
| POST /health-reports/:id/submit | `MACHINERY_INSPECTION_SUBMIT`; validates required items answered |
| POST /health-reports/:id/review-start | `MACHINERY_INSPECTION_REVIEW` — self-review denied |
| POST /health-reports/:id/approve \| /return \| /reject | REVIEW/APPROVE/REJECT — decisions immutable |
| POST /health-reports/:id/reinspection-request | `MACHINERY_REINSPECTION_REQUEST` |
| POST /machines/:id/holds | `MACHINERY_SAFETY_HOLD_APPLY` — manual hold |
| POST /machine-holds/:id/release | `MACHINERY_SAFETY_HOLD_RELEASE` + countersign principal |
| GET /machines/:id/holds / /machines/:id/defects | view ops |
| POST /defects/:id/rectification | `MACHINERY_DEFECT_RECTIFICATION_SUBMIT` |

Conventions inherited verbatim from onboarding: idempotency keys on all creation/transition
endpoints; `expectedVersion` optimistic concurrency; decimal-string measurements; keyset
pagination; 201 on creation; INR n/a here but no numeric-unit floats anywhere.

### 8.2 Worked examples (Swagger-shape)

**Crane (mobile) — PRE_USE report item patch:**

```json
PATCH /api/v1/health-reports/hr_01J…/items/safety_lmi_aml_function
{ "expectedVersion": 3,
  "answer": "FAIL",
  "remarks": "AML powers up but shows error code E-42; override key missing seal",
  "photoDocumentIds": ["doc_01J…"] }
→ 200 { "itemKey": "safety_lmi_aml_function", "answer": "FAIL",
        "competencyGap": false, "reportVersion": 4 }
```

Submission then yields `overallResult: FAIL` and transactionally creates hold
`MH-01J…` (AUTOMATIC_CRITICAL_FAIL) + defect + notifications to machinery lead, site PI,
safety officer.

**Truck — periodic compliance evaluation excerpt:**

```json
GET /api/v1/machines/m_01J…/document-compliance → 200
{ "requirements": [
    { "documentTypeKey": "fitness_certificate", "requiredAtStage": "OPERATIONAL_READINESS",
      "state": "EXPIRED", "expiryDate": "2027-01-15", "blocksReadiness": true },
    { "documentTypeKey": "puc_certificate", "state": "VALID", "expiryDate": "2027-09-01" } ],
  "readiness": { "state": "NOT_READY",
    "blockers": [ { "code": "DOCUMENT_EXPIRED", "detail": "fitness_certificate expired 2027-01-15" } ] } }
```

**Generator — periodic item measurement:**

```json
{ "itemKey": "output_voltage_stability", "answer": "PASS",
  "measurementValue": "415.0", "measurementUnit": "V",
  "remarks": "Stable under 60% test load per approved procedure TP-ELE-02" }
```

**Machine without engine/meter (suspended platform) — report creation:**

```json
POST /api/v1/machines/m_platform/health-reports
{ "purpose": "PRE_USE", "idempotencyKey": "…", "inspectionAt": "2027-02-10T07:30:00+05:30" }
→ 201 { "id": "hr_…", "meterCapture": "NONE",
        "checklistSnapshot": { "items": [ /* no fluid/engine items */ ] } }
```

### 8.3 Realtime & notifications (existing pipeline, no new infrastructure)

New outbox event types + notification templates (delivery-time access revalidation exactly as
onboarding): `MACHINE_INSPECTION_ASSIGNED` (assigned inspector), `MACHINE_HEALTH_REPORT_SUBMITTED`
(reviewers), `MACHINE_HEALTH_REPORT_RETURNED` (inspector), `MACHINE_INSPECTION_OVERDUE`
(supervisor/lead — scheduler-driven), `MACHINE_SAFETY_HOLD_APPLIED` (machinery lead + site PI +
safety officer + operator supervisors), `MACHINE_SAFETY_HOLD_RELEASED` (same audience),
`MACHINE_DOCUMENT_EXPIRING/EXPIRED` (per reminderPolicy recipientsRule). WebSocket channel
scoping reuses existing company/site channels; sensitive-evidence restrictions unaffected
(health payloads carry no financial fields; download guard extended to health evidence links).

### 8.4 Test plan (guarded disposable DB, same harness as onboarding)

1. Template versioning: publish immutability; edit-after-publish isolation; completed reports
   never change when templates evolve; resolution pinning audit.
2. Composition precedence: common+category+model+site+machine layering; duplicate-key
   resolution; applicability drops; zero-template → CHECKLIST_CONFIGURATION_GAP.
3. Cross-department authorization: safety employee conducts with scoped grant (no membership);
   grant denied at wrong department; scoped disable blocks even grantee; tenant isolation.
4. Grant write-gate extension: ineligible targets rejected; eligible safety grant succeeds;
   audit rows correct.
5. Critical failure path: FAIL on hold-effect item → submission creates hold + defect + outbox
   events atomically; unanswered required items block submission; PENDING never passes.
6. Hold lifecycle: repair completion does not release; later passing report does not release;
   release requires operation + countersign + reason; release audit immutable; re-inspection
   supersedes without mutating original.
7. Document requirements: resolution specificity ordering; site augments never removes;
   absence/expiry blocking at acceptance and readiness; replacement chains; quarantined files
   never satisfy; reminder scheduling rows.
8. Concurrency: two reviewers racing approve/return — exactly one wins (optimistic version);
   concurrent report creation same idempotency key — exactly one.
9. Sensitive restrictions: health evidence non-financial but machine-scope rules enforced;
   multi-link guard extended paths.
10. Same-company foreign keys: cross-company machine/report/document references rejected.
11. Meter-less machine: no meter fields; engine items absent; submission valid.
12. PI/PD boundary: site-B PI cannot review/override site-A; site override never leaks to
    company template.

### 8.5 Implementation sequence (separate authorization required per phase)

- **Phase A — library & configuration foundation**: schema (templates/versions/bindings/
  overrides/requirements/extensions), starter-library content + import, category checklist
  config APIs, document-requirement resolution, grant write-gate extension (P-4), grant-expiry
  decision (P-2). Unit + integration tests. No inspection execution yet.
- **Phase B — onboarding resolution & initial health reports**: resolution engine, report
  lifecycle, evidence, review flow, initial-receipt workflow wired into acceptance,
  configuration-gap surfacing, notifications.
- **Phase C — recurring operation**: scheduler/recurrences, expiry monitoring, readiness
  evaluation + published contract, holds UI/API surface completeness, dashboards/reporting
  keys wiring.

---

## Appendix — machine-readable catalogue

`docs/plans/machine-health-starter-library.json` — full structured starter content: source
register, categories, document-requirement templates, common sections, per-category checklist
templates with per-item attribution (REVIEWED_REQUIREMENT vs SUGGESTED_DRAFT), all external
guidance labeled by jurisdiction. Companies adopt, review, and customize; nothing in the
library is claimed as exhaustive or universally applicable, and manufacturer/model-specific
instructions always take precedence.
