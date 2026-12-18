# Sarjan Construction ERP — Master PPT Prompt & Complete Software Flow

> Copy everything inside the **"Master PPT Prompt"** section below and paste it directly into **Gamma**, **ChatGPT**, **Claude**, **Canva Magic Design**, or **Microsoft PowerPoint Copilot** to generate a complete 15-slide presentation.

---

## Master PPT Prompt (Copy & Paste)

```text
Create a professional, visually structured 15-slide presentation for **"Sarjan Construction ERP"** — an enterprise multi-tenant construction site operations, workforce, safety, attendance, and site-finance management platform.

**Tone & Design Style:**
- Audience: Construction company leadership, project directors, clients, and technical stakeholders.
- Visual Style: Clean modern construction-tech theme — Charcoal (#1E293B), Construction Orange (#EA580C), Slate (#475569), and Crisp White (#FFFFFF) cards.
- Use flowcharts, role-split matrices, status pipelines, and architecture diagrams instead of dense walls of text. Keep every slide crisp (3–5 short bullets or a clean visual table/diagram).

---

### Slide 1: Title Slide
- **Title:** Sarjan Construction ERP
- **Subtitle:** End-to-End Multi-Site Construction Operations, Workforce, Safety & Finance Platform
- **Footer:** Multi-Tenant · Mobile + Admin Web · Real-Time Site Control

### Slide 2: The Construction Operations Challenge
- **Key Pain Points Solved:**
  1. Scattered site attendance & paper muster rolls across parallel sites.
  2. Unverified contractor/subcontractor labour & missing statutory compliance docs (CLRA, PF, ESIC, IDs).
  3. Safety Toolbox Talks (TVT) not enforced before workers enter the site.
  4. Site cash/fund leakage between Head Office and multiple active sites.
  5. Delayed End-of-Day visibility for Project Directors, PI, and Finance.

### Slide 3: Platform Architecture & Two-Surface Experience
- **3-Tier Tenant Hierarchy (Diagram):**
  - `Company (Head Office)` -> `Project` -> `Site` (each with independent timezone & GPS geofence).
  - Multi-project & multi-site concurrency: every record is structurally isolated by `companyId`, `projectId`, and `siteId`.
- **Two Dedicated Client Surfaces:**
  - **Admin Panel (Web):** Company Owner, HO Admin, Finance Manager, Project Director (PD), Project Incharge (PI).
  - **Mobile App (Flutter):** Safety Officers, Site Engineers, and field/employee staff.
- **Tech Stack:** Node.js · Fastify 5 · TypeScript · PostgreSQL + Prisma · Redis + BullMQ · WebSocket Realtime.

### Slide 4: Security, RBAC & Granular Operation Control
- **3-Layer Access Control:**
  1. **Tenant Isolation:** JWT + `x-company-id` header + Platform Operator separation.
  2. **Role & Scope Assignments:** Company / Head Office / Project / Site boundaries + Employee–Site lock (relieve before reassigning).
  3. **Department & Operation Catalogue:** Granular operations (e.g., `LABOUR_RECORD_CREATE`, `LABOUR_SENSITIVE_VIEW`, `SAFETY_TVT_*`, `ATTENDANCE_READ`) with PII masking for unauthorized viewers.

### Slide 5: Tenant Onboarding & Company Setup Flow
- **Flowchart:**
  1. Platform Admin provisions Company & invites Company Owner via Claim Token.
  2. Owner/HO Admin uploads dynamic **Company Logo**, creates Head Offices, Projects, and Sites (with GPS coordinates, radius, timezone).
  3. Creates Departments (`SITE_ENGINEERING`, `SAFETY`, `FINANCE`, `OPERATIONS`) — auto-seeded with domain-appropriate operations.
  4. Onboards Staff (`EMPLOYEE`) and assigns Project/Site roles & delegations.

### Slide 6: Contractor & Subcontractor Management
- **Contractors & Subcontractors Registry:**
  - Supports `CONTRACTOR` and `SUBCONTRACTOR` (linked to parent contractor).
  - Captures Work Order Ref, Trade Categories, Site/Project assignment, Approved Headcount, GST/PAN, CLRA Labour Licence, PF/ESIC/WC Policy, and Bank Details (sensitive-gated).
  - Document upload & verification tracking + **Onboarding Completeness Checklist** (`onboardingPendingCount` & missing items).
  - Live `todayAttendance` headcount summary (`activeWorkersCount`, `presentTodayCount`, `absentTodayCount`).

### Slide 7: Mobile-First Labour Onboarding & Branded QR ID Cards
- **Workforce Categories:** Category A (Company Staff), Category B (Direct Site Labour), Category C (Subcontractor Labour — zero tolerance under-18 policy).
- **Mobile Onboarding Flow:**
  1. Site Engineer / Safety Officer registers worker on Mobile App + uploads photo & ID/fitness documents.
  2. System generates unique `LAB-XXXXX` ID + QR code.
  3. **Branded A5 Landscape Labour ID Card PDF:** Includes dynamic Company Logo, worker photo, QR code, Site, Blood Group, Contractor, Mobile, Joining Date (PII-gated).
  4. **Admin Oversight:** Missing-document badges + one-click **Onboarding Reminder** sent to site Safety / Site Engineering team via push/WebSocket.

### Slide 8: Morning Safety Toolbox Talk (TVT) Workflow
- **End-to-End TVT Flow:**
  1. **Schedule:** PI/Safety sets one-off or **Recurring Daily TVT Schedules** (`SCHEDULED` -> `OPEN` -> `CLOSED`).
  2. **15-Minute Pre-Session Reminder:** Background worker notifies Safety & Site Engineers 15 minutes before start.
  3. **Frozen Roster & Walk-ins:** Expected workers loaded from site/department/contractor; walk-ins supported.
  4. **QR & Manual Marking:** Safety marks `PRESENT` via QR scan or manual check.
  5. **Audit & Export:** Post-close corrections (`SAFETY_TVT_ATTENDANCE_CORRECT`) + **CSV & PDF Export** with full roster, corrections, and reminder logs.

### Slide 9: Seamless TVT-to-Work Attendance Sync
- **Smart Dual-Track Attendance:**
  - **Labours (Automatic):** Marking a `LABOUR` worker `PRESENT` in TVT unlocks the TVT gate **and** automatically creates their daily `IN_PROGRESS` work session (`SUPERVISOR_KIOSK`, zero duplicate punch-ins needed by Site Engineer).
  - **Employees / Site Engineers (Geofenced):** Staff self-punch in/out via Mobile App with **GPS geofence validation** and dynamic break tracking.
  - **Shift Auto-Close:** Background worker auto-closes stale/end-of-shift sessions based on `WorkSchedule` and `AttendancePolicy`.

### Slide 10: Site Register, Muster Roll & Daily Site Report (DSR)
- **Live Site Visibility:**
  - **Monthly Site Attendance Register (`P/A/L/H/W` Matrix):** Per-worker daily grid (`Present`, `Absent`, `Leave`, `Holiday`, `Week-Off`, `—` for future/pre-joining) for `EMPLOYEE` or `LABOUR`, with `excludeSelf` and totals.
  - **Range Muster Roll & Daily Summary:** Period settlement views & department headcounts.
  - **Daily Site Report (DSR) Lifecycle:** `CALCULATE` -> `SUBMIT` -> `APPROVE` / `REJECT` -> `LOCK` (immutable payroll & billing certification with full audit trail).

### Slide 11: Work Schedules & Leave Management
- **Flexible Scheduling Engine:**
  - Multi-scope `WorkSchedule` (`COMPANY` -> `PROJECT` -> `SITE` -> `DEPARTMENT` -> `EMPLOYEE`) with versioned revisions, working weekdays, Nth-weekday offs (e.g., 2nd/4th Saturday), rotating shift cycles, `HolidayCalendar`, and date overrides.
- **Leave Workflow:**
  - Configurable `LeavePolicy`, leave balances, half-day/full-day `LeaveRequest`s, and manager approval routing — automatically reflected as `"L"` in the Monthly Site Register.

### Slide 12: Site Safety, Hazards, Inspections & CAPA
- **Comprehensive HSE Suite:**
  - **Hazard Reporting:** Audience-targeted (`SITE`, `DEPARTMENT`, `EMPLOYEES`) with GPS, floor/zone, photo evidence, immediate action, and full event timeline (`REPORTED` -> `UPDATED` -> `REVIEWED` -> `CLOSED`).
  - **Incidents & Near-Misses:** Structured recording and investigation.
  - **Safety Inspections & Work Permits:** Checklist-driven inspections and controlled-work permit open/close lifecycle.
  - **Safety Inductions & CAPA:** Create -> Assign -> Update -> Verify -> Close / Escalate corrective actions.

### Slide 13: Site Fund Isolation, Finance & Approval Workflows
- **4 Core Financial Invariants:**
  - **Closed Site Wallets:** Funds move strictly `Head Office -> Site` (allocation) and `Site -> Head Office` (return/reconciliation). **Zero site-to-site fund transfers.**
  - **Dynamic Forms & Approvals:** Configurable `Workflow` engine + `Form` builder + `Rule` evaluator for expenses, petty cash, budgets, billing, and payroll inputs.

### Slide 14: Real-Time Notifications & Immutable Audit Trail
- **Event-Driven Reliability:**
  - Transactional **Outbox Pattern** (`OutboxEvent`) -> **BullMQ Workers** -> **WebSocket Live Stream** (`/notifications/stream`) + Email (`mail`) + Unread Badge Inbox.
  - Covers TVT 15-min reminders, missing onboarding doc reminders, leave/workflow approvals, and safety alerts.
  - Immutable `AuditLog` capturing every state transition, approval, and sensitive PII read.

### Slide 15: Summary & Business Impact
- **One Unified Platform from Site Gate to Head Office:**
  - 100% TVT-verified, compliant workforce with instant QR ID cards.
  - Zero double-entry attendance (TVT auto-punches labours; geofence secures staff).
  - Real-time `P/A/L/H/W` Site Register, locked DSRs, isolated Site Wallets, and full auditability across every project and site.
```

---

## Complete End-to-End Flow Diagram (For Visual Slides)

```mermaid
flowchart LR
    A["Platform & Tenant Setup<br/>(Company, HO, Project, Site, Depts)"] --> B["Onboarding<br/>(Staff, Contractors, Labours + QR Card)"]
    B --> C["Morning TVT<br/>(15m Reminder -> QR/Manual Mark)"]
    C -->|"Auto Punch-In (LABOUR)"| D["Daily Attendance<br/>(Staff Geofenced Punch + Shift Tracking)"]
    D --> E["Monthly Site Register & DSR<br/>(P/A/L/H/W Matrix -> Lock for Payroll)"]
    B --> F["Site Safety & Compliance<br/>(Hazards, Permits, Inspections, CAPA)"]
    A --> G["Site Wallets & Finance<br/>(HO <-> Site Funds, Approvals, Billing)"]
```
