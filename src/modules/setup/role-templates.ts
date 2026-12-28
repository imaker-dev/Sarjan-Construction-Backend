// Approved assignable tenant role templates — whitelist for grant/revoke.
export const HO_ADMIN_ROLE_KEY = 'HO_ADMIN';
// NOTE: OPERATION_CONFIGURE / OPERATION_EMPLOYEE_ASSIGN are intentionally
// absent — operation management is delegated only to project/site-scoped
// callers behind the "operationManage" company switch, and head-office
// operation administration is never delegated. HO_ADMIN keeps catalog and
// department read keys but never configures operations. OPERATION_READ stays:
// it is also enforced at department scope for operation-definition reads,
// which an HO-scoped grant does cover.
export const HO_ADMIN_PERMISSIONS: readonly string[] = [
  'ORG_HEAD_OFFICE_READ',
  'ORG_HEAD_OFFICE_UPDATE',
  'ORG_PROJECT_READ',
  'ORG_SITE_READ',
  'DEPARTMENT_READ',
  'DEPARTMENT_CONFIGURE',
  'OPERATION_READ',
  'EMPLOYEE_READ',
  'COMPLIANCE_READ',
  'ATTENDANCE_RECORD',
  'ATTENDANCE_READ',
  'ATTENDANCE_MANAGE',
  'TVT_SESSION_READ',
  'SAFETY_HAZARD_CREATE',
  'SAFETY_HAZARD_READ',
  'SAFETY_HAZARD_RESPOND',
  'SAFETY_HAZARD_MANAGE',
  'SAFETY_HAZARD_REVIEW',
  'SAFETY_RECORD_CREATE',
  'SAFETY_RECORD_READ',
  'SAFETY_RECORD_REVIEW',
  'SAFETY_RECORD_CONFIGURE',
  'TVT_SESSION_MANAGE',
  'TVT_SESSION_CONDUCT',
  'TVT_ATTENDANCE_RECORD',
  'TVT_ATTENDANCE_CORRECT',
  'WORK_SCHEDULE_READ',
  'WORK_SCHEDULE_MANAGE',
  'LEAVE_APPLY',
  'LEAVE_READ',
  'LEAVE_APPROVE',
  'LEAVE_MANAGE',
  'AUDIT_LOG_VIEW',
  'MACHINERY_FUEL_READ',
];
export const PROJECT_DIRECTOR_ROLE_KEY = 'PROJECT_DIRECTOR';
export const PROJECT_INCHARGE_ROLE_KEY = 'PROJECT_INCHARGE';

/** Project leadership roles — unique per project, PROJECT scope only. */
export const PROJECT_LEADERSHIP_KEYS: ReadonlySet<string> = new Set([
  PROJECT_DIRECTOR_ROLE_KEY,
  PROJECT_INCHARGE_ROLE_KEY,
]);

/**
 * Finance API permission keys (tenant scope). These gate REST routes only —
 * they are deliberately separate from the FINANCE and payroll operation keys
 * in the operation catalogue, which gate employee command eligibility.
 */
/**
 * Roles whose assignment requires an active membership in an ACTIVE
 * FINANCE-category department. COMPANY_OWNER is deliberately absent —
 * the tenant admin keeps Finance access without department placement.
 */
export const FINANCE_ROLE_KEYS: ReadonlySet<string> = new Set(['FINANCE_MANAGER', 'FINANCE_STAFF']);

/**
 * Roles whose assignment requires an active membership in an ACTIVE
 * SAFETY-category department. The only safety-placement role —
 * SAFETY_REVIEWER is how a Safety Department employee is designated as a
 * hazard reviewer (verify/return, plus SAFETY_HAZARD_CLOSE operation for
 * close authority). Review stays distinct from report/respond authority.
 */
export const SAFETY_REVIEWER_ROLE_KEY = 'SAFETY_REVIEWER';
export const SAFETY_ROLE_KEYS: ReadonlySet<string> = new Set([SAFETY_REVIEWER_ROLE_KEY]);

/**
 * MACHINERY_STAFF — auto-provisioned on placement into a MACHINERY-category
 * department (mirrors SAFETY_REVIEWER). Carries the machine-onboarding REST
 * permissions; command eligibility is still gated per-operation at the
 * backing machinery department, and review/accept authority is NOT included
 * (PI/PD + company administration only).
 */
export const MACHINERY_STAFF_ROLE_KEY = 'MACHINERY_STAFF';
export const MACHINERY_ROLE_KEYS: ReadonlySet<string> = new Set([MACHINERY_STAFF_ROLE_KEY]);

/**
 * Least-privilege machinery request portal — REST key for availability reads
 * and the future request surface only. Deliberately narrower than
 * MACHINERY_MACHINE_READ (which also opens submissions/events/QR/provider
 * registry). The department-operation gate remains authoritative — this
 * permission never satisfies an operation check.
 */
export const MACHINERY_REQUESTER_ROLE_KEY = 'MACHINERY_REQUESTER';
export const MACHINERY_REQUESTER_API_PERMISSIONS: readonly string[] = [
  'MACHINERY_REQUEST_PORTAL',
  'NOTIFICATION_READ',
];
// Requester revocation is scoped+provenance-aware (department-operation
// gated, per-scope), NOT the category-gated cascade — MACHINERY_REQUESTER is
// deliberately absent from PLACEMENT_ROLE_CATEGORY.

/**
 * Placement-gated roles → required ACTIVE department category. A permission
 * granted only through these roles applies while the principal holds a live
 * membership in a matching ACTIVE department; ending the membership cuts
 * the grant (and the membership-end cascade revokes the assignment).
 * Any role key absent from this map is ungated — never treat a missing key
 * as "finance", or a new gated role would silently become unrestricted.
 */
export const PLACEMENT_ROLE_CATEGORY: Readonly<Record<string, 'FINANCE' | 'SAFETY' | 'MACHINERY'>> = {
  FINANCE_MANAGER: 'FINANCE',
  FINANCE_STAFF: 'FINANCE',
  SAFETY_REVIEWER: 'SAFETY',
  MACHINERY_STAFF: 'MACHINERY',
};

/**
 * Catalogue domains covered by Finance role assignments (COMPANY scope):
 * ops enabled on any ACTIVE department in these domains flow to FINANCE_*
 * role holders automatically — sensitive ops still require explicit grants.
 * PROJECT_DASHBOARD_VIEW is covered additionally in assignment.ts because it
 * lives in the PROJECT_REPORTS domain alongside non-finance ops.
 */
export const FINANCE_OPERATION_DOMAINS: ReadonlySet<string> = new Set([
  'PROJECT_FINANCE',
  'BUDGET',
  'WALLET',
  'PAYROLL',
  'BILLING',
  'QUOTATION',
  'ACCOUNTING',
  'REPORT',
]);

export const FINANCE_API_PERMISSIONS: readonly string[] = [
  'FINANCE_DASHBOARD_READ',
  'FINANCE_PORTFOLIO_READ',
  'FINANCE_EMPLOYEE_READ',
  'FINANCE_EMPLOYEE_SENSITIVE_READ',
  'FINANCE_BUDGET_READ',
  'FINANCE_BUDGET_MANAGE',
  'FINANCE_WALLET_READ',
  'FINANCE_WALLET_MANAGE',
  'FINANCE_QUOTATION_READ',
  'FINANCE_QUOTATION_MANAGE',
  'FINANCE_BILLING_READ',
  'FINANCE_BILLING_MANAGE',
  'FINANCE_PAYROLL_READ',
  'FINANCE_PAYROLL_MANAGE',
  'FINANCE_REPORT_READ',
  'FINANCE_REPORT_EXPORT',
  'MACHINERY_FUEL_READ',
];

/** Shared non-finance baseline every Finance staffer needs to work at all. */
const FINANCE_STAFF_BASE_PERMISSIONS: readonly string[] = [
  'ORG_COMPANY_READ',
  'ORG_HEAD_OFFICE_READ',
  'ORG_PROJECT_READ',
  'ORG_SITE_READ',
  'DEPARTMENT_READ',
  'EMPLOYEE_READ',
  'OPERATION_READ',
  'FORM_READ',
  'FORM_SUBMISSION_READ',
  'FORM_SUBMISSION_WRITE',
  'WORKFLOW_INSTANCE_READ',
  'WORKFLOW_APPROVAL_READ',
  'WORKFLOW_APPROVAL_DECIDE',
  'DOCUMENT_UPLOAD',
  'DOCUMENT_READ',
  'DOCUMENT_LINK',
  'NOTIFICATION_READ',
  'ATTENDANCE_RECORD',
  'ATTENDANCE_READ',
  'WORK_SCHEDULE_READ',
  'LEAVE_APPLY',
  'LEAVE_READ',
];

/**
 * Least-privilege Finance staffer: day-to-day billing/wallet/quotation work,
 * budget read, and report read. Explicitly NO payroll, sensitive-employee,
 * budget-manage, or report-export keys — those stay FINANCE_MANAGER/owner.
 */
export const FINANCE_STAFF_API_PERMISSIONS: readonly string[] = [
  'FINANCE_DASHBOARD_READ',
  'FINANCE_PORTFOLIO_READ',
  'FINANCE_EMPLOYEE_READ',
  'FINANCE_BUDGET_READ',
  'FINANCE_WALLET_READ',
  'FINANCE_WALLET_MANAGE',
  'FINANCE_QUOTATION_READ',
  'FINANCE_QUOTATION_MANAGE',
  'FINANCE_BILLING_READ',
  'FINANCE_BILLING_MANAGE',
  'FINANCE_REPORT_READ',
];

/**
 * Machinery machine-onboarding REST keys for placement-gated staff: create,
 * read, and day-to-day draft/photo/document management. Review/accept are
 * deliberately absent — review authority belongs to PI/PD and company
 * administration; sensitive-evidence visibility is enforced per-operation.
 */
export const MACHINERY_STAFF_API_PERMISSIONS: readonly string[] = [
  'MACHINERY_MACHINE_CREATE',
  'MACHINERY_MACHINE_READ',
  'MACHINERY_MACHINE_MANAGE',
  'MACHINERY_PROVIDER_READ',
  // Portal browse is part of the staff surface — requesters hold ONLY this
  // portal key; staff hold it alongside the wider onboarding keys.
  'MACHINERY_REQUEST_PORTAL',
  'MACHINERY_FUEL_READ',
  'MACHINERY_FUEL_MANAGE',
];

/**
 * Complete machinery machine-onboarding REST surface — the canonical list
 * reconcile grants to existing tenants' owner roles and the onboarding
 * template grants fresh owners, so the first company administrator can
 * configure providers/categories and administer machines without a catch-up
 * run or undocumented inserts.
 */
export const MACHINERY_API_PERMISSIONS: readonly string[] = [
  'MACHINERY_PROVIDER_READ',
  'MACHINERY_PROVIDER_MANAGE',
  'MACHINERY_CATEGORY_CONFIGURE',
  'MACHINERY_MACHINE_CREATE',
  'MACHINERY_MACHINE_READ',
  'MACHINERY_MACHINE_MANAGE',
  'MACHINERY_MACHINE_REVIEW',
  'MACHINERY_REQUEST_PORTAL',
  'MACHINERY_FUEL_READ',
  'MACHINERY_FUEL_MANAGE',
];

export const PROJECT_DIRECTOR_PERMISSIONS: readonly string[] = [
  'ORG_PROJECT_READ',
  'ORG_SITE_READ',
  // Site wallet — PD gets oversight reads only by default: balance, ledger,
  // requests, transfers, vouchers. No confirm/debit/reversal keys.
  'SITE_WALLET_VIEW',
  'NOTIFICATION_READ',
  'DEPARTMENT_READ',
  // Scoped project/site-department administration behind the deptManage
  // delegation switch — company/HO departments stay company-admin territory.
  // Required for PI/PD parity on Machinery department creation/activation.
  'DEPARTMENT_CONFIGURE',
  'EMPLOYEE_READ',
  // Scoped membership administration — effective only when the company
  // enables the "placement" delegation switch. Never company-wide access.
  'EMPLOYEE_MEMBER_MANAGE',
  // Scoped workforce onboarding (profile only, no login) — effective only
  // when the company enables the "employeeOnboard" delegation switch.
  'EMPLOYEE_ONBOARD',
  // Scoped read of member contact fields via the member-detail endpoint.
  'EMPLOYEE_CONTACT_READ',
  'OPERATION_READ',
  // Scoped department/employee operation management — effective only when
  // the company enables the "operationManage" delegation switch; enforced at
  // the department's own project/site scope. Company/HO depts stay admin-only.
  'OPERATION_CONFIGURE',
  'OPERATION_EMPLOYEE_ASSIGN',
  // Scoped employee invite — effective only when the company enables the
  // "employeeInvite" delegation switch; in-boundary SAFETY/MACHINERY dept members only.
  'EMPLOYEE_INVITE',
  'FORM_READ',
  'COMPLIANCE_READ',
  'DOCUMENT_UPLOAD',
  'DOCUMENT_READ',
  'DOCUMENT_LINK',
  'DOCUMENT_REVIEW',
  'ATTENDANCE_READ',
  // Personal punching — the self-service key itself (PI parity). The
  // template invariant requires ATTENDANCE_MANAGE holders to also hold it.
  'ATTENDANCE_RECORD',
  // Scoped workforce attendance management (corrections, regularize review,
  // kiosk) — enforced at project/site scope like PI.
  'ATTENDANCE_MANAGE',
  'TVT_SESSION_READ',
  'SAFETY_HAZARD_CREATE',
  'SAFETY_HAZARD_READ',
  'SAFETY_HAZARD_MANAGE',
  'SAFETY_HAZARD_REVIEW',
  'SAFETY_RECORD_CREATE',
  'SAFETY_RECORD_READ',
  'SAFETY_RECORD_REVIEW',
  'WORK_SCHEDULE_READ',
  'LEAVE_READ',
  'LEAVE_APPROVE',
  'MACHINERY_PROVIDER_MANAGE',
  'MACHINERY_CATEGORY_CONFIGURE',
  'MACHINERY_MACHINE_CREATE',
  'MACHINERY_MACHINE_READ',
  'MACHINERY_MACHINE_MANAGE',
  'MACHINERY_MACHINE_REVIEW',
  'MACHINERY_PROVIDER_READ',
  'MACHINERY_REQUEST_PORTAL',
  'MACHINERY_FUEL_READ',
  'MACHINERY_FUEL_MANAGE',
];
export const PROJECT_INCHARGE_PERMISSIONS: readonly string[] = [
  'ORG_PROJECT_READ',
  'ORG_SITE_READ',
  // Delegated site administration — effective only when the company enables
  // the matching delegation switch (CompanyDelegationPolicy, all off by
  // default). Scoped at project; never sibling or company-wide access.
  'ORG_SITE_CREATE',
  'ORG_SITE_UPDATE',
  'DEPARTMENT_READ',
  // Scoped project/site-department administration behind the deptManage
  // delegation switch — company/HO departments stay company-admin territory.
  'DEPARTMENT_CONFIGURE',
  'EMPLOYEE_READ',
  // Scoped membership administration behind the "placement" delegation
  // switch — project + child-site departments only.
  'EMPLOYEE_MEMBER_MANAGE',
  // Scoped workforce onboarding (profile only, no login) behind the
  // "employeeOnboard" delegation switch — project + child-site depts only.
  'EMPLOYEE_ONBOARD',
  // Scoped read of member contact fields via the member-detail endpoint.
  'EMPLOYEE_CONTACT_READ',
  'OPERATION_READ',
  // Scoped department/employee operation management — effective only when
  // the company enables the "operationManage" delegation switch; enforced at
  // the department's own project/site scope.
  'OPERATION_CONFIGURE',
  'OPERATION_EMPLOYEE_ASSIGN',
  // Scoped employee invite — effective only when the company enables the
  // "employeeInvite" delegation switch; in-boundary SAFETY/MACHINERY dept members only.
  'EMPLOYEE_INVITE',
  'FORM_READ',
  'DOCUMENT_UPLOAD',
  'DOCUMENT_READ',
  'DOCUMENT_LINK',
  'DOCUMENT_REVIEW',
  'ATTENDANCE_RECORD',
  'ATTENDANCE_READ',
  'ATTENDANCE_MANAGE',
  'TVT_SESSION_READ',
  'SAFETY_HAZARD_CREATE',
  'SAFETY_HAZARD_READ',
  'SAFETY_HAZARD_MANAGE',
  'SAFETY_HAZARD_REVIEW',
  'SAFETY_RECORD_CREATE',
  'SAFETY_RECORD_READ',
  'SAFETY_RECORD_REVIEW',
  'TVT_SESSION_MANAGE',
  'TVT_SESSION_CONDUCT',
  'TVT_ATTENDANCE_RECORD',
  'WORK_SCHEDULE_READ',
  // Scoped schedule editing additionally requires the company delegation
  // flag `scheduleManage` (default OFF) — the permission alone grants nothing.
  'WORK_SCHEDULE_MANAGE',
  'LEAVE_APPLY',
  'LEAVE_READ',
  'LEAVE_APPROVE',
  // Scoped site-department leave-policy authoring additionally requires the
  // company delegation flag `leavePolicyManage` (default OFF) — the
  // permission alone grants nothing; COMPANY-scope policies, leave types,
  // and allocations stay Finance/Admin only.
  'LEAVE_MANAGE',
  // Site wallet — PI creates/submits funding requests, confirms receipts,
  // posts expenses/vouchers, attaches evidence, requests reversals. Scoped
  // to assigned sites; the operation grant supplies the second gate.
  'SITE_WALLET_VIEW',
  'SITE_WALLET_MANAGE',
  // Funding submission pins a workflow instance — the wallet service performs
  // its own authorization first, then starts the instance on the PI's behalf.
  'WORKFLOW_INSTANCE_START',
  'NOTIFICATION_READ',
  'MACHINERY_PROVIDER_MANAGE',
  'MACHINERY_CATEGORY_CONFIGURE',
  'MACHINERY_MACHINE_CREATE',
  'MACHINERY_MACHINE_READ',
  'MACHINERY_MACHINE_MANAGE',
  'MACHINERY_MACHINE_REVIEW',
  'MACHINERY_PROVIDER_READ',
  'MACHINERY_REQUEST_PORTAL',
  'MACHINERY_FUEL_READ',
  'MACHINERY_FUEL_MANAGE',
];

export interface TenantRoleTemplate {
  key: string;
  name: string;
  scopeShape: 'COMPANY' | 'HEAD_OFFICE' | 'PROJECT' | 'SITE';
  permissions: readonly string[];
}
export const TENANT_ROLE_TEMPLATES: readonly TenantRoleTemplate[] = [
  { key: 'COMPANY_OWNER', name: 'Company Owner', scopeShape: 'COMPANY', permissions: [] },
  {
    key: HO_ADMIN_ROLE_KEY,
    name: 'HO Admin',
    scopeShape: 'HEAD_OFFICE',
    permissions: HO_ADMIN_PERMISSIONS,
  },
  {
    key: 'PROJECT_MANAGER',
    name: 'Project Manager',
    scopeShape: 'PROJECT',
    permissions: [
      'ORG_PROJECT_READ',
      'ORG_SITE_READ',
      'ORG_SITE_CREATE',
      'ORG_SITE_UPDATE',
      'DEPARTMENT_READ',
      'DEPARTMENT_CONFIGURE',
      'EMPLOYEE_READ',
      'EMPLOYEE_MANAGE',
      'OPERATION_READ',
      'FORM_READ',
      'COMPLIANCE_READ',
      'ATTENDANCE_RECORD',
      'ATTENDANCE_READ',
      'ATTENDANCE_MANAGE',
      'TVT_SESSION_READ',
      'SAFETY_HAZARD_CREATE',
      'SAFETY_HAZARD_READ',
      'SAFETY_HAZARD_RESPOND',
      'SAFETY_HAZARD_MANAGE',
      'SAFETY_RECORD_CREATE',
      'SAFETY_RECORD_READ',
      'SAFETY_RECORD_REVIEW',
      'TVT_SESSION_MANAGE',
      'TVT_SESSION_CONDUCT',
      'TVT_ATTENDANCE_RECORD',
      'WORK_SCHEDULE_READ',
      'WORK_SCHEDULE_MANAGE',
      'LEAVE_APPLY',
      'LEAVE_READ',
      'LEAVE_APPROVE',
      'LEAVE_MANAGE',
    ],
  },
  {
    key: 'SITE_ENGINEER',
    name: 'Site Engineer',
    scopeShape: 'SITE',
    permissions: [
      'ORG_SITE_READ',
      'DEPARTMENT_READ',
      'EMPLOYEE_READ',
      'DOCUMENT_READ',
      'DOCUMENT_UPLOAD',
      'OPERATION_READ',
      'FORM_READ',
      'ATTENDANCE_RECORD',
      'ATTENDANCE_READ',
      'ATTENDANCE_MANAGE',
      'TVT_SESSION_READ',
      'SAFETY_HAZARD_CREATE',
      'SAFETY_HAZARD_READ',
      'SAFETY_HAZARD_RESPOND',
      'SAFETY_HAZARD_MANAGE',
      'SAFETY_RECORD_CREATE',
      'SAFETY_RECORD_READ',
      'TVT_SESSION_MANAGE',
      'TVT_SESSION_CONDUCT',
      'TVT_ATTENDANCE_RECORD',
      'WORK_SCHEDULE_READ',
      'LEAVE_APPLY',
      'LEAVE_READ',
      'LEAVE_APPROVE',
    ],
  },
  {
    key: PROJECT_DIRECTOR_ROLE_KEY,
    name: 'Project Director',
    scopeShape: 'PROJECT',
    permissions: PROJECT_DIRECTOR_PERMISSIONS,
  },
  {
    key: PROJECT_INCHARGE_ROLE_KEY,
    name: 'Project Incharge',
    scopeShape: 'PROJECT',
    permissions: PROJECT_INCHARGE_PERMISSIONS,
  },
  {
    key: 'FINANCE_MANAGER',
    name: 'Finance Manager',
    scopeShape: 'COMPANY',
    permissions: [
      'ORG_COMPANY_READ',
      'ORG_HEAD_OFFICE_READ',
      'ORG_PROJECT_READ',
      'ORG_SITE_READ',
      'DEPARTMENT_READ',
      'EMPLOYEE_READ',
      'EMPLOYEE_MANAGE',
      'EMPLOYEE_INVITE',
      'ROLE_ASSIGNMENT_READ',
      'OPERATION_READ',
      'FORM_READ',
      'FORM_SUBMISSION_READ',
      'FORM_SUBMISSION_WRITE',
      'WORKFLOW_INSTANCE_READ',
      'WORKFLOW_APPROVAL_READ',
      'WORKFLOW_APPROVAL_DECIDE',
      'DOCUMENT_UPLOAD',
      'DOCUMENT_READ',
      'DOCUMENT_LINK',
      'DOCUMENT_REVIEW',
      'NOTIFICATION_READ',
      'COMPLIANCE_READ',
      'COMPLIANCE_MANAGE',
      'ATTENDANCE_RECORD',
      'ATTENDANCE_READ',
      'ATTENDANCE_MANAGE',
      'WORK_SCHEDULE_READ',
      'WORK_SCHEDULE_MANAGE',
      'LEAVE_APPLY',
      'LEAVE_READ',
      'LEAVE_APPROVE',
      'LEAVE_MANAGE',
      'SAFETY_HAZARD_READ',
      ...FINANCE_API_PERMISSIONS,
    ],
  },
  {
    key: 'FINANCE_STAFF',
    name: 'Finance Staff',
    scopeShape: 'COMPANY',
    permissions: [...FINANCE_STAFF_BASE_PERMISSIONS, ...FINANCE_STAFF_API_PERMISSIONS],
  },
  {
    key: 'DEPT_HEAD',
    name: 'Department Head',
    scopeShape: 'COMPANY',
    permissions: [
      'DEPARTMENT_READ',
      'EMPLOYEE_READ',
      'OPERATION_READ',
      'OPERATION_EMPLOYEE_ASSIGN',
      'FORM_READ',
      'FORM_CONFIGURE',
      'WORK_SCHEDULE_READ',
      'LEAVE_APPLY',
      'LEAVE_READ',
      'LEAVE_APPROVE',
      'SAFETY_HAZARD_READ',
      'SAFETY_HAZARD_RESPOND',
      'SAFETY_RECORD_READ',
    ],
  },
  {
    key: 'EMPLOYEE',
    name: 'Employee',
    scopeShape: 'COMPANY',
    permissions: [
      'ORG_COMPANY_READ',
      'ORG_HEAD_OFFICE_READ',
      'ORG_PROJECT_READ',
      'ORG_SITE_READ',
      'DEPARTMENT_READ',
      'OPERATION_READ',
      'FORM_READ',
      'ATTENDANCE_RECORD',
      'ATTENDANCE_READ',
      'WORK_SCHEDULE_READ',
      'LEAVE_APPLY',
      'LEAVE_READ',
      'SAFETY_HAZARD_CREATE',
      'SAFETY_HAZARD_READ',
      'SAFETY_HAZARD_RESPOND',
      'SAFETY_RECORD_READ',
    ],
  },
  {
    // Least-privilege hazard reviewer: SITE-scoped, placement-gated to an
    // ACTIVE SAFETY department. CREATE+READ+RESPOND+REVIEW let the reviewer
    // report, open, respond (when in audience), and verify/return at their site.
    // No MANAGE (assignment stays with PI/PD/Safety management). Close/reopen
    // additionally need the SAFETY_HAZARD_CLOSE / SAFETY_HAZARD_REOPEN
    // operation — non-inheritable, per-employee grants.
    // Daily records: the safety officer is the primary submitter persona,
    // so RECORD_CREATE is present; per-record separation of duties still
    // blocks accepting/verifying a record the same principal submitted.
    key: SAFETY_REVIEWER_ROLE_KEY,
    name: 'Safety Reviewer',
    scopeShape: 'SITE',
    permissions: [
      'ORG_SITE_READ',
      'DEPARTMENT_READ',
      'EMPLOYEE_READ',
      'DOCUMENT_READ',
      'DOCUMENT_UPLOAD',
      'OPERATION_READ',
      'FORM_READ',
      'TVT_SESSION_READ',
      'TVT_SESSION_MANAGE',
      'TVT_SESSION_CONDUCT',
      'TVT_ATTENDANCE_RECORD',
      'SAFETY_HAZARD_CREATE',
      'SAFETY_HAZARD_READ',
      'SAFETY_HAZARD_RESPOND',
      'SAFETY_HAZARD_REVIEW',
      'SAFETY_RECORD_CREATE',
      'SAFETY_RECORD_READ',
      'SAFETY_RECORD_REVIEW',
      'MACHINERY_MACHINE_READ',
      'MACHINERY_PROVIDER_READ',
      'MACHINERY_MACHINE_MANAGE',
      'MACHINERY_MACHINE_REVIEW',
      'DOCUMENT_LINK',
      'NOTIFICATION_READ',
    ],
  },
  {
    // Placement-gated machinery staff — auto-provisioned on MACHINERY
    // department membership. Machine REST keys plus the document keys needed
    // to attach onboarding evidence; review/accept authority deliberately
    // absent. scopeShape SITE matches the dominant machinery placement.
    key: MACHINERY_STAFF_ROLE_KEY,
    name: 'Machinery Staff',
    scopeShape: 'SITE',
    permissions: [
      ...MACHINERY_STAFF_API_PERMISSIONS,
      'DOCUMENT_UPLOAD',
      'DOCUMENT_READ',
      'DOCUMENT_LINK',
      'NOTIFICATION_READ',
    ],
  },
  {
    // Department-operation-gated requester: availability browse + future
    // request surface. No document-linking, provider-registry, review, or
    // machine-management keys. scopeShape SITE matches the dominant
    // requesting-department placement; provisioning derives the assignment
    // scope from the member department's own scope.
    key: MACHINERY_REQUESTER_ROLE_KEY,
    name: 'Machinery Requester',
    scopeShape: 'SITE',
    permissions: MACHINERY_REQUESTER_API_PERMISSIONS,
  },
];
const ROLE_KEY_ALIASES: Record<string, string> = {
  'HEAD OFFICE ADMIN': 'HO_ADMIN',
  HEAD_OFFICE_ADMIN: 'HO_ADMIN',
  'HO ADMIN': 'HO_ADMIN',
  HO_ADMIN: 'HO_ADMIN',
  'COMPANY OWNER': 'COMPANY_OWNER',
  COMPANY_OWNER: 'COMPANY_OWNER',
  'PROJECT MANAGER': 'PROJECT_MANAGER',
  PROJECT_MANAGER: 'PROJECT_MANAGER',
  'SITE ENGINEER': 'SITE_ENGINEER',
  SITE_ENGINEER: 'SITE_ENGINEER',
  'DEPARTMENT HEAD': 'DEPT_HEAD',
  'DEPT HEAD': 'DEPT_HEAD',
  DEPT_HEAD: 'DEPT_HEAD',
  'FINANCE MANAGER': 'FINANCE_MANAGER',
  FINANCE_MANAGER: 'FINANCE_MANAGER',
  'FINANCE STAFF': 'FINANCE_STAFF',
  FINANCE_STAFF: 'FINANCE_STAFF',
  'SAFETY REVIEWER': 'SAFETY_REVIEWER',
  SAFETY_REVIEWER: 'SAFETY_REVIEWER',
  EMPLOYEE: 'EMPLOYEE',
};

export function findRoleTemplate(key: string): TenantRoleTemplate | undefined {
  const normalized = key.trim().toUpperCase().replace(/\s+/g, ' ');
  const resolvedKey =
    ROLE_KEY_ALIASES[normalized] ?? ROLE_KEY_ALIASES[normalized.replace(/\s+/g, '_')] ?? key.trim();
  return (
    TENANT_ROLE_TEMPLATES.find((t) => t.key === resolvedKey) ??
    TENANT_ROLE_TEMPLATES.find(
      (t) => t.key === key || t.name.toLowerCase() === key.trim().toLowerCase(),
    )
  );
}

interface TemplateTx {
  role: {
    findFirst(args: unknown): Promise<{ id: string } | null>;
    create(args: { data: unknown }): Promise<{ id: string }>;
    update(args: { where: { id: string }; data: unknown }): Promise<unknown>;
  };
  permission: {
    findMany(args: unknown): Promise<{ id: string; key: string }[]>;
    create(args: { data: unknown }): Promise<unknown>;
  };
  rolePermission: {
    findMany(args: unknown): Promise<{ permissionId: string }[]>;
    createMany(args: { data: unknown[]; skipDuplicates?: boolean }): Promise<unknown>;
  };
  auditLog: { create(args: { data: unknown }): Promise<unknown> };
}

/**
 * Provision the approved system role templates for a company. Idempotent:
 * creates missing roles/permissions/grants and audits every real change.
 * Permissions catalogue rows are global. COMPANY_OWNER is provisioned by the
 * platform onboarding path (it carries the tenant-owner keyset), so it is
 * skipped here.
 */
export async function provisionTenantRoles(
  tx: TemplateTx,
  companyId: string,
  actorId: string,
): Promise<void> {
  for (const tpl of TENANT_ROLE_TEMPLATES) {
    if (tpl.key === 'COMPANY_OWNER') continue;
    const perms = await tx.permission.findMany({ where: { key: { in: [...tpl.permissions] } } });
    const permIdByKey = new Map(perms.map((p) => [p.key, p.id]));
    for (const key of tpl.permissions) {
      if (!permIdByKey.has(key)) {
        const created = await tx.permission.create({
          data: { key, description: `${key} permission` },
        });
        permIdByKey.set(key, (created as { id: string }).id);
      }
    }
    const expectedIds = tpl.permissions.flatMap((k) => {
      const id = permIdByKey.get(k);
      return id === undefined ? [] : [id];
    });
    const role =
      (await tx.role.findFirst({ where: { companyId, key: tpl.key } })) ??
      (await tx.role.create({
        data: { companyId, key: tpl.key, name: tpl.name, isSystem: true },
      }));
    const existing = await tx.rolePermission.findMany({ where: { roleId: role.id } });
    const existingIds = new Set(existing.map((g) => g.permissionId));
    const toAdd = expectedIds
      .filter((id) => !existingIds.has(id))
      .map((permissionId) => ({ roleId: role.id, permissionId }));
    if (toAdd.length > 0) await tx.rolePermission.createMany({ data: toAdd, skipDuplicates: true });
    await tx.auditLog.create({
      data: {
        action: toAdd.length > 0 ? 'ROLE_TEMPLATE_RECONCILED' : 'ROLE_TEMPLATE_VERIFIED',
        entityType: 'ROLE',
        entityId: role.id,
        companyId,
        actorId,
        changedFields: {
          roleKey: { before: null, after: tpl.key },
          grants: { before: existingIds.size, after: expectedIds.length },
        },
      },
    });
  }
}
