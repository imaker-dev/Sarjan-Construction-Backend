import type {
  Department,
  DepartmentStatus,
  Employee,
  HeadOffice,
  PrismaClient,
  ScopeType,
} from '@prisma/client';
import { Prisma, type DepartmentCategory } from '@prisma/client';
import { signalRawWrite } from '../cache/prisma-extension.js';
import { mapOrgWriteError } from '../organization/errors.js';
import { resolveSequenceCode } from '../sequence/service.js';
import {
  MACHINERY_OPERATION_BUNDLE_CURRENT,
  MACHINERY_REQUESTER_SEEDED_KEYS,
} from '../setup/machinery-bundle.js';
import {
  makeOrgRepos,
  scopedUpdate,
  type AuditRepository,
  type CompanyRepository,
  type OrgRepos,
  type ProjectRepository,
  type SiteRepository,
} from '../organization/repository.js';

type Tx = Prisma.TransactionClient;

/** Department row + embedded base head office for detail reads. */
export interface DepartmentDetail extends Department {
  baseHeadOffice: { id: string; code: string; name: string; isPrimary: boolean } | null;
}

export interface DepartmentScopeFilter {
  projectIds: string[];
  headOfficeIds: string[];
  siteIds: string[];
}

export interface DepartmentRepository {
  findById(companyId: string, id: string): Promise<Department | null>;
  /** Detail read: the row plus a slim baseHeadOffice embed. */
  findDetail(companyId: string, id: string): Promise<DepartmentDetail | null>;
  list(
    companyId: string,
    filter?: {
      status?: DepartmentStatus;
      projectId?: string;
      siteId?: string;
      scopeFilter?: DepartmentScopeFilter;
    },
  ): Promise<DepartmentDetail[]>;
  create(
    companyId: string,
    data: {
      scopeType: ScopeType;
      projectId?: string;
      siteId?: string;
      code: string;
      name: string;
      category?: DepartmentCategory;
      categoryLabel?: string;
      capabilityKey?: string;
      headEmployeeId?: string;
      baseHeadOfficeId?: string;
    },
  ): Promise<Department>;
  update(
    companyId: string,
    id: string,
    data: Record<string, unknown>,
    expectedVersion?: number,
  ): Promise<Department>;
  /** Enable the reviewed leadership-inheritable operation set on a new
   *  PROJECT/SITE department — PI/PD role coverage and member inheritance
   *  both derive from these rows. Called inside the create transaction.
   *  SAFETY-category departments seed only the safety operation set
   *  (SAFETY domain + PROJECT_SAFETY_REPORT_VIEW); other categories keep
   *  the full inheritable set. */
  seedDefaultOperations(
    companyId: string,
    departmentId: string,
    scopeType: ScopeType,
    category: DepartmentCategory,
  ): Promise<number>;
  /** Clear headEmployeeId only when the given employee currently holds it —
   *  used when their membership in this department ends/transfers. */
  clearHeadIf(companyId: string, id: string, employeeId: string): Promise<{ count: number }>;
}

export interface EmployeeRepository {
  findById(companyId: string, id: string): Promise<Employee | null>;
}

// Department repos reuse the organization's scope-first repos (parent lookups,
// audit) inside the same transaction client.
export interface DepartmentRepos {
  departments: DepartmentRepository;
  employees: EmployeeRepository;
  /** Minimal membership probe for head-eligibility checks — scoped to one
   *  department, never a general roster. */
  memberships: {
    hasActive(
      companyId: string,
      departmentId: string,
      employeeId: string,
      at: Date,
    ): Promise<boolean>;
  };
  companies: CompanyRepository;
  projects: ProjectRepository;
  sites: SiteRepository;
  headOffices: { findById(companyId: string, id: string): Promise<HeadOffice | null> };
  audit: AuditRepository;
  sequences?: {
    resolveCode(companyId: string, entityKey: 'DEPARTMENT', providedCode?: string): Promise<string>;
  };
}

export interface DepartmentUnitOfWork {
  run<T>(fn: (repos: DepartmentRepos) => Promise<T>): Promise<T>;
}

export function makeDepartmentRepos(tx: Tx): DepartmentRepos {
  const org: OrgRepos = makeOrgRepos(tx);
  return {
    companies: org.companies,
    projects: org.projects,
    sites: org.sites,
    headOffices: org.headOffices,
    audit: org.audit,
    departments: {
      findById: (companyId, id) => tx.department.findFirst({ where: { id, companyId } }),
      findDetail: (companyId, id) =>
        tx.department.findFirst({
          where: { id, companyId },
          include: {
            baseHeadOffice: { select: { id: true, code: true, name: true, isPrimary: true } },
          },
        }),
      list: (companyId, filter) => {
        const sf = filter?.scopeFilter;
        const scopeOr = sf
          ? [
              ...(sf.siteIds.length > 0 ? [{ siteId: { in: sf.siteIds } }] : []),
              ...(sf.projectIds.length > 0
                ? [
                    { projectId: { in: sf.projectIds } },
                    { site: { projectId: { in: sf.projectIds } } },
                  ]
                : []),
              ...(sf.headOfficeIds.length > 0
                ? [{ baseHeadOfficeId: { in: sf.headOfficeIds } }]
                : []),
            ]
          : null;
        return tx.department.findMany({
          where: {
            companyId,
            status: filter?.status ?? { not: 'ARCHIVED' },
            // A project filter covers the project's own departments plus
            // departments scoped to its child sites.
            ...(filter?.projectId
              ? { OR: [{ projectId: filter.projectId }, { site: { projectId: filter.projectId } }] }
              : {}),
            ...(filter?.siteId ? { siteId: filter.siteId } : {}),
            ...(scopeOr !== null ? { OR: scopeOr } : {}),
          },
          include: {
            baseHeadOffice: { select: { id: true, code: true, name: true, isPrimary: true } },
          },
          orderBy: [{ name: 'asc' }, { id: 'asc' }],
        });
      },
      create: async (companyId, data) => {
        try {
          return await tx.department.create({ data: { ...data, companyId } });
        } catch (error) {
          mapOrgWriteError(error, 'DEPARTMENT');
        }
      },
      update: (companyId, id, data, expectedVersion) =>
        scopedUpdate(
          'DEPARTMENT',
          { id, companyId },
          data,
          expectedVersion,
          (args) => tx.department.updateMany(args),
          () => tx.department.findFirst({ where: { id, companyId } }),
        ),
      clearHeadIf: (companyId, id, employeeId) =>
        tx.department.updateMany({
          where: { id, companyId, headEmployeeId: employeeId },
          data: { headEmployeeId: null, version: { increment: 1 } },
        }),
      seedDefaultOperations: async (companyId, departmentId, scopeType, category) => {
        // MACHINERY-category departments seed exactly the reviewed, versioned
        // Machinery bundle — parameterized from the single-source constant,
        // never the generic leadership-inheritable set. Sensitive bundle keys
        // are included deliberately: they reach members through department
        // inheritance only (never role coverage) per the catalogue metadata.
        if (category === 'MACHINERY') {
          const result = await tx.departmentOperation.createMany({
            data: MACHINERY_OPERATION_BUNDLE_CURRENT.map((operationKey) => ({
              companyId,
              departmentId,
              operationKey,
            })),
            skipDuplicates: true,
          });
          return result.count;
        }
        return tx.$executeRaw`
          INSERT INTO "DepartmentOperation" ("id", "companyId", "departmentId", "operationKey")
          SELECT gen_random_uuid(), ${companyId}::uuid, ${departmentId}::uuid, "key"
          FROM "OperationCatalogueEntry"
          WHERE ("sensitive" = FALSE OR (${category}::"DepartmentCategory" = 'SAFETY' AND "key" = 'LABOUR_SENSITIVE_VIEW'))
            AND ${scopeType}::"ScopeType" = ANY("appliesTo")
            -- Machinery-domain reviewer/decision keys stay off non-Machinery
            -- departments by default: only the requester surface is seeded.
            -- Reviewer ops remain reachable through explicit grants and never
            -- anchor anywhere but the backing machinery department.
            AND ("domain" <> 'MACHINERY' OR "key" IN (${Prisma.join([...MACHINERY_REQUESTER_SEEDED_KEYS])}))
            AND (
              -- The requester surface is seeded exactly as defined — several
              -- of its keys (M6 completion review) are deliberately
              -- non-leadership-inheritable in the catalogue, but they are
              -- still part of the default seed for every eligible department.
              "key" IN (${Prisma.join([...MACHINERY_REQUESTER_SEEDED_KEYS])})
              OR (
                "leadershipInheritable" = TRUE
                AND (
                  ${category}::"DepartmentCategory" <> 'SAFETY'
                  OR "domain" = 'SAFETY'
                  OR "key" = 'PROJECT_SAFETY_REPORT_VIEW'
                )
              )
              OR (
                ${category}::"DepartmentCategory" = 'SAFETY'
                AND "key" IN (
                  'LABOUR_RECORD_CREATE',
                  'LABOUR_PROJECT_ASSIGN',
                  'LABOUR_CONTRACTOR_LINK',
                  'LABOUR_CONTRACTOR_MANAGE',
                  'LABOUR_CARD_ISSUE',
                  'LABOUR_QR_SCAN',
                  'LABOUR_SENSITIVE_VIEW',
                  'EMPLOYEE_DIRECTORY_VIEW',
                  'EMPLOYEE_PROFILE_UPDATE',
                  'SAFETY_HAZARD_VIEW',
                  'SAFETY_HAZARD_REVIEW',
                  'SAFETY_HAZARD_CLOSE',
                  'SAFETY_HAZARD_REOPEN',
                  'MACHINERY_INSPECTION_VIEW',
                  'MACHINERY_INSPECTION_CONDUCT',
                  'MACHINERY_INSPECTION_SUBMIT',
                  'MACHINERY_INSPECTION_REVIEW',
                  'MACHINERY_INSPECTION_APPROVE',
                  'MACHINERY_INSPECTION_REJECT',
                  'MACHINERY_INSPECTION_REPORT_VIEW',
                  'MACHINERY_DEFECT_REPORT',
                  'MACHINERY_SAFETY_HOLD_APPLY',
                  'MACHINERY_SAFETY_HOLD_RELEASE'
                )
              )
              OR (
                ${category}::"DepartmentCategory" = 'SITE_ENGINEERING'
                AND "key" IN (
                  'LABOUR_RECORD_CREATE',
                  'EMPLOYEE_DIRECTORY_VIEW',
                  'EMPLOYEE_PROFILE_UPDATE'
                )
              )
            )
          ON CONFLICT ("companyId", "departmentId", "operationKey") DO NOTHING`;
        await signalRawWrite(tx, companyId, [`authz:${companyId}`]);
      },
    },
    memberships: {
      hasActive: async (companyId, departmentId, employeeId, at) =>
        (await tx.departmentMembership.count({
          where: {
            companyId,
            departmentId,
            employeeId,
            startedAt: { lte: at },
            OR: [{ endedAt: null }, { endedAt: { gt: at } }],
          },
        })) > 0,
    },
    employees: {
      findById: (companyId, id) => tx.employee.findFirst({ where: { id, companyId } }),
    },
    sequences: {
      resolveCode: async (companyId, entityKey, providedCode) =>
        (await resolveSequenceCode(tx, companyId, entityKey, providedCode)).code,
    },
  };
}

export class PrismaDepartmentUnitOfWork implements DepartmentUnitOfWork {
  constructor(private readonly prisma: PrismaClient) {}

  run<T>(fn: (repos: DepartmentRepos) => Promise<T>): Promise<T> {
    return this.prisma.$transaction((tx) => fn(makeDepartmentRepos(tx)));
  }
}
