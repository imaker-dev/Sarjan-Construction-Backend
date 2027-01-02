import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import type {
  EmployeeDocumentType,
  DocumentVerificationStatus,
  Prisma,
  PrismaClient,
} from '@prisma/client';
import type { ActorContext } from '../organization/types.js';
import { OrgEntityNotFoundError, OrgValidationError } from '../organization/errors.js';
import type { ScopeTarget } from '../access-control/service.js';
import type { DocumentService } from '../document/service.js';
import type {
  EmployeeDocumentRepository,
  EmployeeDocumentWithDetails,
  ListEmployeeDocumentsFilter,
} from './document-repository.js';

export const EMPLOYEE_READ = 'EMPLOYEE_READ';
export const EMPLOYEE_MANAGE = 'EMPLOYEE_MANAGE';

export interface Authorizer {
  assertPermission(principalId: string, permissionKey: string, target: ScopeTarget): Promise<void>;
}

export interface EmployeeDocumentServiceDeps {
  repo: EmployeeDocumentRepository;
  documentService: DocumentService;
  prisma: PrismaClient;
  authorizer: Authorizer;
  signMediaUrl?: (companyId: string, documentId: string) => string;
}

export interface CreateEmployeeDocumentInput {
  documentType: EmployeeDocumentType;
  title: string;
  documentNumber?: string | undefined;
  issuingAuthority?: string | undefined;
  issueDate?: string | undefined;
  expiryDate?: string | undefined;
  metadata?: Prisma.InputJsonValue | undefined;
}

export interface AttachEmployeeDocumentInput extends CreateEmployeeDocumentInput {
  documentId: string;
}

export interface UpdateEmployeeDocumentInput {
  title?: string | undefined;
  documentNumber?: string | null | undefined;
  issuingAuthority?: string | null | undefined;
  issueDate?: string | null | undefined;
  expiryDate?: string | null | undefined;
  metadata?: Prisma.InputJsonValue | undefined;
  expectedVersion?: number | undefined;
}

export interface VerifyEmployeeDocumentInput {
  status: DocumentVerificationStatus;
  rejectionReason?: string | null | undefined;
  expectedVersion?: number | undefined;
}

const auditEntry = (
  actor: ActorContext,
  base: {
    action: string;
    entityType: string;
    entityId: string;
    companyId: string;
    statusBefore?: string | null | undefined;
    statusAfter?: string | null | undefined;
    metadata?: Prisma.InputJsonValue | undefined;
  },
): Prisma.AuditLogUncheckedCreateInput => ({
  eventKey: randomUUID(),
  actorId: actor.actorId,
  actorType: actor.actorType,
  companyId: base.companyId,
  action: base.action,
  entityType: base.entityType,
  entityId: base.entityId,
  statusBefore: base.statusBefore ?? null,
  statusAfter: base.statusAfter ?? null,
  ...(actor.correlationId ? { correlationId: actor.correlationId } : {}),
  ...(base.metadata !== undefined ? { metadata: base.metadata } : {}),
});

const companyTarget = (companyId: string): ScopeTarget => ({
  companyId,
  scopeType: 'COMPANY',
  scopeId: companyId,
});

export class EmployeeDocumentService {
  constructor(private readonly deps: EmployeeDocumentServiceDeps) {}

  private async assertEmployeeExists(companyId: string, employeeId: string) {
    const employee = await this.deps.prisma.employee.findFirst({
      where: { id: employeeId, companyId },
    });
    if (!employee) throw new OrgEntityNotFoundError('EMPLOYEE');
    return employee;
  }

  private async isSelf(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
  ): Promise<boolean> {
    if (actor.actorType !== 'USER') return false;
    const callerEmp = await this.deps.prisma.employee.findFirst({
      where: { companyId, principalId: actor.actorId },
    });
    return callerEmp?.id === employeeId;
  }

  private async assertCompanyOrEmployeeScopePermission(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    permissionKey: string,
  ): Promise<void> {
    try {
      await this.deps.authorizer.assertPermission(
        actor.actorId,
        permissionKey,
        companyTarget(companyId),
      );
      return;
    } catch (companyErr) {
      const memberships = await this.deps.prisma.departmentMembership.findMany({
        where: { companyId, employeeId, endedAt: null },
        select: {
          department: {
            select: {
              scopeType: true,
              projectId: true,
              siteId: true,
              baseHeadOfficeId: true,
            },
          },
        },
      });
      const seen = new Set<string>();
      const targets: ScopeTarget[] = [];
      const addTarget = (scopeType: ScopeTarget['scopeType'], scopeId: string | null) => {
        if (!scopeId) return;
        const key = `${scopeType}:${scopeId}`;
        if (seen.has(key)) return;
        seen.add(key);
        targets.push({ companyId, scopeType, scopeId });
      };
      for (const m of memberships) {
        const d = m.department;
        if (!d) continue;
        if (d.scopeType === 'SITE') addTarget('SITE', d.siteId);
        if (d.projectId) addTarget('PROJECT', d.projectId);
        if (d.scopeType === 'HEAD_OFFICE') addTarget('HEAD_OFFICE', d.baseHeadOfficeId);
      }
      for (const target of targets) {
        try {
          await this.deps.authorizer.assertPermission(actor.actorId, permissionKey, target);
          return;
        } catch {
          // Try next active scope of the employee.
        }
      }
      throw companyErr;
    }
  }

  private async checkReadAccess(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
  ): Promise<void> {
    const self = await this.isSelf(actor, companyId, employeeId);
    if (!self) {
      await this.assertCompanyOrEmployeeScopePermission(
        actor,
        companyId,
        employeeId,
        EMPLOYEE_READ,
      );
    }
  }

  private async checkManageOrSelfAccess(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
  ): Promise<void> {
    const self = await this.isSelf(actor, companyId, employeeId);
    if (!self) {
      await this.assertCompanyOrEmployeeScopePermission(
        actor,
        companyId,
        employeeId,
        EMPLOYEE_MANAGE,
      );
    }
  }

  async getCallerEmployee(companyId: string, principalId: string) {
    return this.deps.prisma.employee.findFirst({
      where: { companyId, principalId },
    });
  }

  async uploadAndAttach(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    file: { body: Buffer; fileName: string; declaredContentType?: string },
    input: CreateEmployeeDocumentInput,
  ): Promise<EmployeeDocumentWithDetails> {
    await this.assertEmployeeExists(companyId, employeeId);
    await this.checkManageOrSelfAccess(actor, companyId, employeeId);

    if (!input.title || input.title.trim().length === 0) {
      throw new OrgValidationError('title', 'title is required');
    }

    // 1. Upload to Document engine (enforces size, sniffing, SHA256, storage write).
    // Access is already verified by checkManageOrSelfAccess above (self, company
    // EMPLOYEE_MANAGE, or active covered SITE/PROJECT/HEAD_OFFICE scope).
    const uploaded = await this.deps.documentService.uploadPreAuthorized(actor, companyId, {
      body: file.body,
      fileName: file.fileName,
      declaredContentType: file.declaredContentType,
      scope: { scopeType: 'COMPANY' },
      autoApprove: true,
    });

    // 2. Attach metadata to EmployeeDocument.
    // Profile pictures (PHOTO) require no manual approval — auto-verify on upload.
    const isPhoto = input.documentType === 'PHOTO';
    const doc = await this.deps.repo.create(companyId, {
      employeeId,
      documentId: uploaded.id,
      documentType: input.documentType,
      title: input.title.trim(),
      documentNumber: input.documentNumber?.trim() ?? null,
      issuingAuthority: input.issuingAuthority?.trim() ?? null,
      issueDate: input.issueDate ? new Date(input.issueDate) : null,
      expiryDate: input.expiryDate ? new Date(input.expiryDate) : null,
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
      ...(isPhoto
        ? {
            verificationStatus: 'VERIFIED' as const,
            verifiedByPrincipalId: actor.actorId,
            verifiedAt: new Date(),
          }
        : {}),
    });

    // 3. Audit trail
    await this.deps.prisma.auditLog.create({
      data: auditEntry(actor, {
        action: 'EMPLOYEE_DOCUMENT_UPLOADED',
        entityType: 'EMPLOYEE_DOCUMENT',
        entityId: doc.id,
        companyId,
        statusAfter: doc.verificationStatus,
      }),
    });

    return doc;
  }

  async attachExisting(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    input: AttachEmployeeDocumentInput,
  ): Promise<EmployeeDocumentWithDetails> {
    await this.assertEmployeeExists(companyId, employeeId);
    await this.checkManageOrSelfAccess(actor, companyId, employeeId);

    if (!input.title || input.title.trim().length === 0) {
      throw new OrgValidationError('title', 'title is required');
    }

    const availableDoc = await this.deps.prisma.document.findFirst({
      where: { id: input.documentId, companyId, status: 'AVAILABLE' },
    });
    if (!availableDoc) {
      throw new OrgValidationError('documentId', 'not an available company document');
    }

    // Prevent cross-user IDOR: callers may only attach documents they uploaded
    // themselves unless they hold company-level EMPLOYEE_MANAGE authority.
    if (availableDoc.uploadedByPrincipalId !== actor.actorId) {
      await this.deps.authorizer.assertPermission(
        actor.actorId,
        EMPLOYEE_MANAGE,
        companyTarget(companyId),
      );
    }

    // Profile pictures (PHOTO) require no manual approval — auto-verify on attach.
    const isPhoto = input.documentType === 'PHOTO';
    const doc = await this.deps.repo.create(companyId, {
      employeeId,
      documentId: input.documentId,
      documentType: input.documentType,
      title: input.title.trim(),
      documentNumber: input.documentNumber?.trim() ?? null,
      issuingAuthority: input.issuingAuthority?.trim() ?? null,
      issueDate: input.issueDate ? new Date(input.issueDate) : null,
      expiryDate: input.expiryDate ? new Date(input.expiryDate) : null,
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
      ...(isPhoto
        ? {
            verificationStatus: 'VERIFIED' as const,
            verifiedByPrincipalId: actor.actorId,
            verifiedAt: new Date(),
          }
        : {}),
    });

    await this.deps.prisma.auditLog.create({
      data: auditEntry(actor, {
        action: 'EMPLOYEE_DOCUMENT_ATTACHED',
        entityType: 'EMPLOYEE_DOCUMENT',
        entityId: doc.id,
        companyId,
        statusAfter: doc.verificationStatus,
      }),
    });

    return doc;
  }

  /**
   * Batched lookup returning the latest non-rejected PHOTO document signed URL
   * for each employeeId. One query per list call — never N+1.
   */
  async resolveLatestPhotoUrls(
    companyId: string,
    employeeIds: readonly string[],
  ): Promise<Map<string, { photoDocumentId: string; photoUrl: string }>> {
    const result = new Map<string, { photoDocumentId: string; photoUrl: string }>();
    if (!this.deps.signMediaUrl || employeeIds.length === 0) return result;
    const uniqueIds = [...new Set(employeeIds.filter(Boolean))];
    if (uniqueIds.length === 0) return result;
    const rows = await this.deps.prisma.employeeDocument.findMany({
      where: {
        companyId,
        employeeId: { in: uniqueIds },
        documentType: 'PHOTO',
        verificationStatus: { not: 'REJECTED' },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { employeeId: true, documentId: true },
    });
    for (const row of rows) {
      if (result.has(row.employeeId)) continue;
      result.set(row.employeeId, {
        photoDocumentId: row.documentId,
        photoUrl: this.deps.signMediaUrl(companyId, row.documentId),
      });
    }
    return result;
  }

  async listDocuments(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    filter?: Omit<ListEmployeeDocumentsFilter, 'employeeId'>,
  ): Promise<EmployeeDocumentWithDetails[]> {
    await this.assertEmployeeExists(companyId, employeeId);
    await this.checkReadAccess(actor, companyId, employeeId);

    return this.deps.repo.list(companyId, {
      employeeId,
      ...(filter?.documentType !== undefined ? { documentType: filter.documentType } : {}),
      ...(filter?.verificationStatus !== undefined
        ? { verificationStatus: filter.verificationStatus }
        : {}),
    });
  }

  async getDocument(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    documentId: string,
  ): Promise<EmployeeDocumentWithDetails> {
    await this.assertEmployeeExists(companyId, employeeId);
    await this.checkReadAccess(actor, companyId, employeeId);

    const doc = await this.deps.repo.findByEmployeeAndId(companyId, employeeId, documentId);
    if (!doc) throw new OrgEntityNotFoundError('EMPLOYEE_DOCUMENT');
    return doc;
  }

  async downloadDocument(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    documentId: string,
  ): Promise<{ stream: Readable; contentType: string; fileName: string }> {
    await this.assertEmployeeExists(companyId, employeeId);
    await this.checkReadAccess(actor, companyId, employeeId);

    const empDoc = await this.deps.repo.findByEmployeeAndId(companyId, employeeId, documentId);
    if (!empDoc) throw new OrgEntityNotFoundError('EMPLOYEE_DOCUMENT');

    const download = await this.deps.documentService.getRawStream(companyId, empDoc.documentId);
    return {
      stream: download.stream,
      contentType: download.contentType,
      fileName: download.fileName,
    };
  }

  async updateDocument(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    documentId: string,
    input: UpdateEmployeeDocumentInput,
  ): Promise<EmployeeDocumentWithDetails> {
    await this.assertEmployeeExists(companyId, employeeId);
    await this.deps.authorizer.assertPermission(
      actor.actorId,
      EMPLOYEE_MANAGE,
      companyTarget(companyId),
    );

    const existing = await this.deps.repo.findByEmployeeAndId(companyId, employeeId, documentId);
    if (!existing) throw new OrgEntityNotFoundError('EMPLOYEE_DOCUMENT');

    const updated = await this.deps.repo.update(companyId, documentId, {
      ...(input.title !== undefined ? { title: input.title.trim() } : {}),
      ...(input.documentNumber !== undefined
        ? { documentNumber: input.documentNumber?.trim() ?? null }
        : {}),
      ...(input.issuingAuthority !== undefined
        ? { issuingAuthority: input.issuingAuthority?.trim() ?? null }
        : {}),
      ...(input.issueDate !== undefined
        ? { issueDate: input.issueDate ? new Date(input.issueDate) : null }
        : {}),
      ...(input.expiryDate !== undefined
        ? { expiryDate: input.expiryDate ? new Date(input.expiryDate) : null }
        : {}),
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
      ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}),
    });

    await this.deps.prisma.auditLog.create({
      data: auditEntry(actor, {
        action: 'EMPLOYEE_DOCUMENT_UPDATED',
        entityType: 'EMPLOYEE_DOCUMENT',
        entityId: documentId,
        companyId,
        statusBefore: existing.verificationStatus,
        statusAfter: updated.verificationStatus,
      }),
    });

    return updated;
  }

  async verifyDocument(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    documentId: string,
    input: VerifyEmployeeDocumentInput,
  ): Promise<EmployeeDocumentWithDetails> {
    await this.assertEmployeeExists(companyId, employeeId);
    await this.deps.authorizer.assertPermission(
      actor.actorId,
      EMPLOYEE_MANAGE,
      companyTarget(companyId),
    );

    const existing = await this.deps.repo.findByEmployeeAndId(companyId, employeeId, documentId);
    if (!existing) throw new OrgEntityNotFoundError('EMPLOYEE_DOCUMENT');

    if (
      input.status === 'REJECTED' &&
      (!input.rejectionReason || input.rejectionReason.trim().length === 0)
    ) {
      throw new OrgValidationError(
        'rejectionReason',
        'reason is required when rejecting a document',
      );
    }

    const verified = await this.deps.repo.verify(companyId, documentId, {
      status: input.status,
      verifiedByPrincipalId: actor.actorId,
      rejectionReason: input.rejectionReason?.trim() ?? null,
      ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}),
    });

    await this.deps.prisma.auditLog.create({
      data: auditEntry(actor, {
        action:
          input.status === 'VERIFIED' ? 'EMPLOYEE_DOCUMENT_VERIFIED' : 'EMPLOYEE_DOCUMENT_REJECTED',
        entityType: 'EMPLOYEE_DOCUMENT',
        entityId: documentId,
        companyId,
        statusBefore: existing.verificationStatus,
        statusAfter: input.status,
      }),
    });

    return verified;
  }

  async deleteDocument(
    actor: ActorContext,
    companyId: string,
    employeeId: string,
    documentId: string,
  ): Promise<void> {
    await this.assertEmployeeExists(companyId, employeeId);
    await this.deps.authorizer.assertPermission(
      actor.actorId,
      EMPLOYEE_MANAGE,
      companyTarget(companyId),
    );

    const existing = await this.deps.repo.findByEmployeeAndId(companyId, employeeId, documentId);
    if (!existing) throw new OrgEntityNotFoundError('EMPLOYEE_DOCUMENT');

    await this.deps.repo.delete(companyId, documentId);

    await this.deps.prisma.auditLog.create({
      data: auditEntry(actor, {
        action: 'EMPLOYEE_DOCUMENT_DELETED',
        entityType: 'EMPLOYEE_DOCUMENT',
        entityId: documentId,
        companyId,
        statusBefore: existing.verificationStatus,
      }),
    });
  }

  async listExpiringDocuments(
    actor: ActorContext,
    companyId: string,
    withinDays = 30,
  ): Promise<EmployeeDocumentWithDetails[]> {
    await this.deps.authorizer.assertPermission(
      actor.actorId,
      EMPLOYEE_READ,
      companyTarget(companyId),
    );
    const thresholdDate = new Date();
    thresholdDate.setDate(thresholdDate.getDate() + withinDays);
    return this.deps.repo.findExpiring(companyId, thresholdDate);
  }
}
