import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type } from '@sinclair/typebox';
import { UnauthorizedError } from '../../common/errors/app-error.js';
import type { ActorContext } from '../organization/types.js';
import type { LabourService } from './service.js';
import type { CreateEngagementInput, RegisterLabourInput } from './service.js';
import { renderLabourCardPdf } from './card-pdf.js';
import type { LabourEngagementSource } from './types.js';
import { LabourValidationError } from './errors.js';

const actorOf = (r: FastifyRequest): ActorContext => ({
  actorId: (r.principal as { actorId: string }).actorId,
  actorType: 'USER',
});

const companyIdOf = (r: FastifyRequest): string => {
  const c = r.headers['x-company-id'];
  if (typeof c !== 'string' || c.length === 0) {
    throw new UnauthorizedError('COMPANY_REQUIRED', 'x-company-id header required');
  }
  return c;
};

const Uuid = Type.String({ format: 'uuid' });
const IdemKey = Type.String({ minLength: 1, maxLength: 80 });
const DateOnly = Type.String({ format: 'date' });
const IdParams = Type.Object({ id: Uuid });
const DocParams = Type.Object({ id: Uuid, docId: Uuid });
const EngagementParams = Type.Object({ id: Uuid, eid: Uuid });

const SourceSchema = Type.Union([
  Type.Literal('INDIVIDUAL'),
  Type.Literal('CONTRACTOR'),
  Type.Literal('SUBCONTRACTOR'),
]);
const SkillCategorySchema = Type.Union([
  Type.Literal('SKILLED'),
  Type.Literal('UNSKILLED'),
  Type.Literal('ALL_ROUNDER'),
]);
const ContractorTypeSchema = Type.Union([
  Type.Literal('CONTRACTOR'),
  Type.Literal('SUBCONTRACTOR'),
]);
const EngagementTypeSchema = Type.Union([
  Type.Literal('DIRECT_EMPLOYEE'),
  Type.Literal('CONTRACTOR_WORKER'),
  Type.Literal('DAILY_WAGE'),
  Type.Literal('APPRENTICE'),
  Type.Literal('CONSULTANT'),
  Type.Literal('OTHER'),
]);
const GenderSchema = Type.Union([
  Type.Literal('MALE'),
  Type.Literal('FEMALE'),
  Type.Literal('OTHER'),
  Type.Literal('PREFER_NOT_SAY'),
]);

const LabourProfileBody = Type.Object(
  {
    dateOfBirth: Type.Optional(DateOnly),
    gender: Type.Optional(GenderSchema),
    bloodGroup: Type.Optional(Type.String({ maxLength: 5 })),
    currentAddress: Type.Optional(Type.String({ maxLength: 500 })),
    permanentAddress: Type.Optional(Type.String({ maxLength: 500 })),
  },
  { additionalProperties: false },
);

// --------------------------------------------------------------- Contractors
const ContractorOptionalCreateFields = {
  workOrderRef: Type.Optional(Type.String({ maxLength: 120 })),
  contactName: Type.Optional(Type.String({ maxLength: 150 })),
  contactPhone: Type.Optional(Type.String({ maxLength: 20 })),
  contactEmail: Type.Optional(Type.String({ maxLength: 200 })),
  address: Type.Optional(Type.String({ maxLength: 500 })),
  city: Type.Optional(Type.String({ maxLength: 100 })),
  state: Type.Optional(Type.String({ maxLength: 100 })),
  pincode: Type.Optional(Type.String({ maxLength: 12 })),
  gstNumber: Type.Optional(Type.String({ maxLength: 20 })),
  panNumber: Type.Optional(Type.String({ maxLength: 20 })),
  tradeCategories: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 60 }), { maxItems: 30 })),
  projectId: Type.Optional(Uuid),
  siteIds: Type.Optional(Type.Array(Uuid, { maxItems: 100 })),
  contractStartDate: Type.Optional(DateOnly),
  contractEndDate: Type.Optional(DateOnly),
  contractValue: Type.Optional(Type.Union([Type.String({ maxLength: 24 }), Type.Number({ minimum: 0 })])),
  approvedHeadcount: Type.Optional(Type.Integer({ minimum: 1 })),
  labourLicenceNo: Type.Optional(Type.String({ maxLength: 80 })),
  labourLicenceValidUntil: Type.Optional(DateOnly),
  pfCode: Type.Optional(Type.String({ maxLength: 80 })),
  esicCode: Type.Optional(Type.String({ maxLength: 80 })),
  wcPolicyNo: Type.Optional(Type.String({ maxLength: 80 })),
  wcPolicyValidUntil: Type.Optional(DateOnly),
  bankAccountName: Type.Optional(Type.String({ maxLength: 150 })),
  bankAccountNo: Type.Optional(Type.String({ maxLength: 40 })),
  bankIfscCode: Type.Optional(Type.String({ maxLength: 20 })),
  bankName: Type.Optional(Type.String({ maxLength: 120 })),
  paymentTermsDays: Type.Optional(Type.Integer({ minimum: 0 })),
};

const VerifyContractorDocBody = Type.Object(
  {
    status: Type.Union([Type.Literal('VERIFIED'), Type.Literal('REJECTED')]),
    rejectionReason: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
    expectedVersion: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  { additionalProperties: false },
);

const CreateContractorBody = Type.Object(
  {
    code: Type.Optional(Type.String({ minLength: 1, maxLength: 40 })),
    name: Type.String({ minLength: 1, maxLength: 200 }),
    type: ContractorTypeSchema,
    parentContractorId: Type.Optional(Uuid),
    ...ContractorOptionalCreateFields,
  },
  { additionalProperties: false },
);

const UpdateContractorBody = Type.Object(
  {
    name: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    workOrderRef: Type.Optional(Type.Union([Type.String({ maxLength: 120 }), Type.Null()])),
    contactName: Type.Optional(Type.Union([Type.String({ maxLength: 150 }), Type.Null()])),
    contactPhone: Type.Optional(Type.Union([Type.String({ maxLength: 20 }), Type.Null()])),
    contactEmail: Type.Optional(Type.Union([Type.String({ maxLength: 200 }), Type.Null()])),
    address: Type.Optional(Type.Union([Type.String({ maxLength: 500 }), Type.Null()])),
    city: Type.Optional(Type.Union([Type.String({ maxLength: 100 }), Type.Null()])),
    state: Type.Optional(Type.Union([Type.String({ maxLength: 100 }), Type.Null()])),
    pincode: Type.Optional(Type.Union([Type.String({ maxLength: 12 }), Type.Null()])),
    gstNumber: Type.Optional(Type.Union([Type.String({ maxLength: 20 }), Type.Null()])),
    panNumber: Type.Optional(Type.Union([Type.String({ maxLength: 20 }), Type.Null()])),
    tradeCategories: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 60 }), { maxItems: 30 })),
    projectId: Type.Optional(Type.Union([Uuid, Type.Null()])),
    siteIds: Type.Optional(Type.Array(Uuid, { maxItems: 100 })),
    contractStartDate: Type.Optional(Type.Union([DateOnly, Type.Null()])),
    contractEndDate: Type.Optional(Type.Union([DateOnly, Type.Null()])),
    contractValue: Type.Optional(
      Type.Union([Type.String({ maxLength: 24 }), Type.Number({ minimum: 0 }), Type.Null()]),
    ),
    approvedHeadcount: Type.Optional(Type.Union([Type.Integer({ minimum: 1 }), Type.Null()])),
    labourLicenceNo: Type.Optional(Type.Union([Type.String({ maxLength: 80 }), Type.Null()])),
    labourLicenceValidUntil: Type.Optional(Type.Union([DateOnly, Type.Null()])),
    pfCode: Type.Optional(Type.Union([Type.String({ maxLength: 80 }), Type.Null()])),
    esicCode: Type.Optional(Type.Union([Type.String({ maxLength: 80 }), Type.Null()])),
    wcPolicyNo: Type.Optional(Type.Union([Type.String({ maxLength: 80 }), Type.Null()])),
    wcPolicyValidUntil: Type.Optional(Type.Union([DateOnly, Type.Null()])),
    bankAccountName: Type.Optional(Type.Union([Type.String({ maxLength: 150 }), Type.Null()])),
    bankAccountNo: Type.Optional(Type.Union([Type.String({ maxLength: 40 }), Type.Null()])),
    bankIfscCode: Type.Optional(Type.Union([Type.String({ maxLength: 20 }), Type.Null()])),
    bankName: Type.Optional(Type.Union([Type.String({ maxLength: 120 }), Type.Null()])),
    paymentTermsDays: Type.Optional(Type.Union([Type.Integer({ minimum: 0 }), Type.Null()])),
    status: Type.Optional(Type.Union([Type.Literal('ACTIVE'), Type.Literal('INACTIVE')])),
    expectedVersion: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

const ContractorListQuery = Type.Object({
  status: Type.Optional(Type.Union([Type.Literal('ACTIVE'), Type.Literal('INACTIVE')])),
  type: Type.Optional(ContractorTypeSchema),
  siteId: Type.Optional(Uuid),
  projectId: Type.Optional(Uuid),
  tradeCategory: Type.Optional(Type.String({ maxLength: 60 })),
  city: Type.Optional(Type.String({ maxLength: 100 })),
  state: Type.Optional(Type.String({ maxLength: 100 })),
  q: Type.Optional(Type.String({ maxLength: 120 })),
  onlyIncomplete: Type.Optional(Type.Boolean()),
  page: Type.Optional(Type.Integer({ minimum: 1 })),
  cursor: Type.Optional(Uuid),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
});

const LabourOnboardingReminderBody = Type.Object(
  { note: Type.Optional(Type.String({ maxLength: 500 })) },
  { additionalProperties: false },
);

const ContractorOnboardingReminderBody = Type.Object(
  {
    siteId: Type.Optional(Uuid),
    note: Type.Optional(Type.String({ maxLength: 500 })),
  },
  { additionalProperties: false },
);

// -------------------------------------------------------------------- Labour
const RegisterLabourBody = Type.Object(
  {
    siteId: Uuid,
    departmentId: Uuid,
    source: SourceSchema,
    contractorId: Type.Optional(Uuid),
    employeeId: Type.Optional(Uuid),
    displayName: Type.Optional(Type.String({ minLength: 1, maxLength: 150 })),
    engagementType: Type.Optional(EngagementTypeSchema),
    designation: Type.Optional(Type.String({ maxLength: 150 })),
    skillCategory: Type.Optional(SkillCategorySchema),
    skillLevel: Type.Optional(Type.String({ maxLength: 50 })),
    tradeCategory: Type.Optional(Type.String({ maxLength: 100 })),
    jobRole: Type.Optional(Type.String({ maxLength: 150 })),
    joiningDate: DateOnly,
    supervisorEmployeeId: Type.Optional(Uuid),
    workAssignmentNote: Type.Optional(Type.String({ maxLength: 500 })),
    contactPhone: Type.Optional(Type.String({ maxLength: 20 })),
    contactEmail: Type.Optional(Type.String({ format: 'email', maxLength: 200 })),
    emergencyContactName: Type.Optional(Type.String({ maxLength: 150 })),
    emergencyContactPhone: Type.Optional(Type.String({ maxLength: 20 })),
    profile: Type.Optional(LabourProfileBody),
    idempotencyKey: IdemKey,
  },
  { additionalProperties: false },
);

const LabourListQuery = Type.Object({
  siteId: Type.Optional(Uuid),
  projectId: Type.Optional(Uuid),
  departmentId: Type.Optional(Uuid),
  status: Type.Optional(Type.Union([Type.Literal('ACTIVE'), Type.Literal('ENDED')])),
  source: Type.Optional(SourceSchema),
  skillCategory: Type.Optional(SkillCategorySchema),
  tradeCategory: Type.Optional(Type.String({ maxLength: 100 })),
  contractorId: Type.Optional(
    Type.Union([Type.Array(Type.String({ maxLength: 2000 }), { maxItems: 50 }), Type.String({ maxLength: 2000 })]),
  ),
  contractorIds: Type.Optional(
    Type.Union([Type.Array(Uuid, { maxItems: 50 }), Type.String({ maxLength: 2000 })]),
  ),
  q: Type.Optional(Type.String({ maxLength: 120 })),
  onlyIncomplete: Type.Optional(Type.Boolean()),
  page: Type.Optional(Type.Integer({ minimum: 1 })),
  cursor: Type.Optional(Uuid),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
});

const LookupQuery = Type.Object(
  {
    displayName: Type.Optional(Type.String({ maxLength: 150 })),
    contactPhone: Type.Optional(Type.String({ maxLength: 20 })),
  },
  { additionalProperties: false },
);

const PatchLabourBody = Type.Object(
  {
    displayName: Type.Optional(Type.String({ minLength: 1, maxLength: 150 })),
    designation: Type.Optional(Type.Union([Type.String({ maxLength: 150 }), Type.Null()])),
    tradeCategory: Type.Optional(Type.Union([Type.String({ maxLength: 100 }), Type.Null()])),
    contactPhone: Type.Optional(Type.Union([Type.String({ maxLength: 20 }), Type.Null()])),
    contactEmail: Type.Optional(
      Type.Union([Type.String({ format: 'email', maxLength: 200 }), Type.Null()]),
    ),
    emergencyContactName: Type.Optional(Type.Union([Type.String({ maxLength: 150 }), Type.Null()])),
    emergencyContactPhone: Type.Optional(Type.Union([Type.String({ maxLength: 20 }), Type.Null()])),
    profile: Type.Optional(
      Type.Object(
        {
          dateOfBirth: Type.Optional(Type.Union([DateOnly, Type.Null()])),
          gender: Type.Optional(Type.Union([GenderSchema, Type.Null()])),
          bloodGroup: Type.Optional(Type.Union([Type.String({ maxLength: 5 }), Type.Null()])),
          currentAddress: Type.Optional(Type.Union([Type.String({ maxLength: 500 }), Type.Null()])),
          permanentAddress: Type.Optional(
            Type.Union([Type.String({ maxLength: 500 }), Type.Null()]),
          ),
        },
        { additionalProperties: false },
      ),
    ),
    expectedVersion: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

const CreateEngagementBody = Type.Object(
  {
    siteId: Uuid,
    departmentId: Uuid,
    source: SourceSchema,
    contractorId: Type.Optional(Uuid),
    endCurrentEngagementId: Type.Optional(Uuid),
    endReason: Type.Optional(
      Type.Union([Type.Literal('TRANSFER'), Type.Literal('CONTRACTOR_CHANGE')]),
    ),
    skillCategory: Type.Optional(SkillCategorySchema),
    skillLevel: Type.Optional(Type.String({ maxLength: 50 })),
    tradeCategory: Type.Optional(Type.String({ maxLength: 100 })),
    jobRole: Type.Optional(Type.String({ maxLength: 150 })),
    joiningDate: DateOnly,
    supervisorEmployeeId: Type.Optional(Uuid),
    workAssignmentNote: Type.Optional(Type.String({ maxLength: 500 })),
    idempotencyKey: IdemKey,
  },
  { additionalProperties: false },
);

const EndEngagementBody = Type.Object(
  {
    note: Type.Optional(Type.String({ maxLength: 500 })),
    expectedVersion: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

const EngagementComplianceBody = Type.Object(
  {
    fitnessStatus: Type.Optional(
      Type.Union([Type.Literal('FIT'), Type.Literal('UNFIT'), Type.Null()]),
    ),
    fitnessUntil: Type.Optional(Type.Union([DateOnly, Type.Null()])),
    safetyInductionAt: Type.Optional(Type.Union([DateOnly, Type.Null()])),
    ppeIssuedAt: Type.Optional(Type.Union([DateOnly, Type.Null()])),
    expectedVersion: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

const IssueCardBody = Type.Object(
  { reason: Type.Optional(Type.String({ maxLength: 255 })) },
  { additionalProperties: false },
);

const RevokeCardBody = Type.Object(
  {
    reason: Type.String({ minLength: 1, maxLength: 255 }),
    expectedVersion: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

const CardPdfQuery = Type.Object(
  {
    includeContact: Type.Optional(Type.Boolean()),
    includeAddress: Type.Optional(Type.Boolean()),
    includeBloodGroup: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

const ScanBody = Type.Object(
  { qrValue: Type.String({ minLength: 1, maxLength: 120 }) },
  { additionalProperties: false },
);

const PhotoQuery = Type.Object(
  {
    companyId: Type.Optional(Uuid),
    doc: Type.Optional(Uuid),
    exp: Type.Optional(Type.String()),
    sig: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

const EngagementListQuery = Type.Object({
  cursor: Type.Optional(Uuid),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseContractorIdsQuery(contractorId: unknown, contractorIds: unknown): string[] {
  const raw: string[] = [];
  const collect = (val: unknown) => {
    if (typeof val === 'string') {
      for (const part of val.split(',')) {
        const trimmed = part.trim();
        if (trimmed.length > 0) raw.push(trimmed);
      }
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'string') collect(item);
      }
    }
  };
  collect(contractorId);
  collect(contractorIds);
  const unique = [...new Set(raw)];
  for (const id of unique) {
    if (!UUID_RE.test(id)) {
      throw new LabourValidationError('contractorIds', `invalid UUID: ${id}`);
    }
  }
  return unique;
}

export function labourRoutes(service: LabourService) {
  return async function routes(app: FastifyInstance) {
    const guarded = { preHandler: [app.authenticate, app.tenantCompanyGuard] };
    const signedOrGuarded = {
      preHandler: async (req: FastifyRequest) => {
        const q = req.query as { sig?: string } | undefined;
        if (typeof q?.sig === 'string' && q.sig.length > 0) return;
        await app.authenticate(req);
        await app.tenantCompanyGuard(req);
      },
    };
    const parseMultipartDoc = async (req: FastifyRequest) => {
      if (!req.isMultipart()) {
        throw new LabourValidationError('file', 'multipart/form-data required for document upload');
      }
      let fileBuffer: Buffer | null = null;
      let fileName = '';
      let declaredContentType: string | undefined;
      const fields: Record<string, string> = {};
      for await (const part of req.parts()) {
        if (part.type === 'file') {
          if (fileBuffer === null) {
            fileBuffer = await part.toBuffer();
            fileName = part.filename;
            declaredContentType = part.mimetype;
          } else {
            // Drain extra file parts so the stream finishes cleanly.
            await part.toBuffer();
          }
        } else {
          fields[part.fieldname] =
            typeof part.value === 'string' ? part.value : String(part.value ?? '');
        }
      }
      if (fileBuffer === null) {
        throw new LabourValidationError('file', 'file is required');
      }
      const documentType = (fields.documentType ?? '').trim();
      if (documentType.length === 0) {
        throw new LabourValidationError('documentType', 'documentType is required');
      }
      const title = fields.title;
      const documentNumber = fields.documentNumber;
      const expiryDate = fields.expiryDate;
      return {
        body: fileBuffer,
        fileName,
        ...(declaredContentType !== undefined ? { declaredContentType } : {}),
        documentType,
        ...(title !== undefined ? { title } : {}),
        ...(documentNumber !== undefined ? { documentNumber } : {}),
        ...(expiryDate !== undefined ? { expiryDate } : {}),
      };
    };

    // --------------------------------------------------------- Contractors
    app.post(
      '/labour-contractors',
      { schema: { tags: ['Labour'], body: CreateContractorBody }, ...guarded },
      async (req, reply) => {
        const res = await service.createContractor(
          actorOf(req),
          companyIdOf(req),
          req.body as Parameters<LabourService['createContractor']>[2],
        );
        return reply.code(201).send(res);
      },
    );

    app.get(
      '/labour-contractors',
      { schema: { tags: ['Labour'], querystring: ContractorListQuery }, ...guarded },
      async (req) => {
        const q = req.query as Record<string, unknown>;
        return service.listContractors(actorOf(req), companyIdOf(req), {
          ...(q.status !== undefined ? { status: q.status as string } : {}),
          ...(q.type !== undefined ? { type: q.type as 'CONTRACTOR' | 'SUBCONTRACTOR' } : {}),
          ...(q.siteId !== undefined ? { siteId: q.siteId as string } : {}),
          ...(q.projectId !== undefined ? { projectId: q.projectId as string } : {}),
          ...(q.tradeCategory !== undefined ? { tradeCategory: q.tradeCategory as string } : {}),
          ...(q.city !== undefined ? { city: q.city as string } : {}),
          ...(q.state !== undefined ? { state: q.state as string } : {}),
          ...(q.q !== undefined ? { q: q.q as string } : {}),
          ...(q.onlyIncomplete !== undefined ? { onlyIncomplete: q.onlyIncomplete as boolean } : {}),
          ...(typeof q.page === 'number' ? { page: q.page } : {}),
          ...(q.cursor !== undefined ? { cursor: q.cursor as string } : {}),
          limit: typeof q.limit === 'number' ? q.limit : 50,
        });
      },
    );

    app.get(
      '/labour-contractors/:id',
      { schema: { tags: ['Labour'], params: IdParams }, ...guarded },
      async (req) =>
        service.getContractor(actorOf(req), companyIdOf(req), (req.params as { id: string }).id),
    );

    app.patch(
      '/labour-contractors/:id',
      { schema: { tags: ['Labour'], params: IdParams, body: UpdateContractorBody }, ...guarded },
      async (req) =>
        service.updateContractor(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as Parameters<LabourService['updateContractor']>[3],
        ),
    );

    app.post(
      '/labour-contractors/:id/onboarding-reminder',
      {
        schema: { tags: ['Labour'], params: IdParams, body: ContractorOnboardingReminderBody },
        ...guarded,
      },
      async (req) =>
        service.sendContractorOnboardingReminder(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          (req.body as { siteId?: string; note?: string }) ?? {},
        ),
    );

    app.post(
      '/labour-contractors/:id/documents',
      { schema: { tags: ['Labour'], params: IdParams }, ...guarded },
      async (req, reply) => {
        const doc = await parseMultipartDoc(req);
        const res = await service.uploadContractorDocument(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          doc,
        );
        return reply.code(201).send(res);
      },
    );

    app.get(
      '/labour-contractors/:id/documents',
      { schema: { tags: ['Labour'], params: IdParams }, ...guarded },
      async (req) =>
        service.listContractorDocuments(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
        ),
    );

    app.get(
      '/labour-contractors/:id/documents/:docId',
      {
        schema: { tags: ['Labour'], params: DocParams, querystring: PhotoQuery },
        ...signedOrGuarded,
      },
      async (req, reply) => {
        const q = req.query as { companyId?: string; doc?: string; exp?: string; sig?: string };
        const { id, docId } = req.params as { id: string; docId: string };
        const file =
          typeof q.sig === 'string' && q.sig.length > 0
            ? await service.getSignedLabourPhoto({
                companyId: q.companyId ?? '',
                employeeId: id,
                documentId: q.doc ?? '',
                exp: Number(q.exp ?? ''),
                sig: q.sig,
                resource: 'CONTRACTOR_DOCUMENT',
              })
            : await service.getContractorDocumentStream(actorOf(req), companyIdOf(req), id, docId);
        return reply
          .header('content-type', file.contentType)
          .header('content-disposition', `inline; filename="${file.fileName}"`)
          .header('cache-control', 'private, max-age=300')
          .send(file.stream);
      },
    );

    app.post(
      '/labour-contractors/:id/documents/:docId/verify',
      {
        schema: { tags: ['Labour'], params: DocParams, body: VerifyContractorDocBody },
        ...guarded,
      },
      async (req) => {
        const { id, docId } = req.params as { id: string; docId: string };
        return service.verifyContractorDocument(
          actorOf(req),
          companyIdOf(req),
          id,
          docId,
          req.body as {
            status: 'VERIFIED' | 'REJECTED';
            rejectionReason?: string;
            expectedVersion?: number;
          },
        );
      },
    );

    // ------------------------------------------------------------- Labour
    app.get(
      '/labours/lookup',
      { schema: { tags: ['Labour'], querystring: LookupQuery }, ...guarded },
      async (req) => {
        const q = req.query as Record<string, unknown>;
        return service.lookupWorkers(actorOf(req), companyIdOf(req), {
          ...(q.displayName !== undefined ? { displayName: q.displayName as string } : {}),
          ...(q.contactPhone !== undefined ? { contactPhone: q.contactPhone as string } : {}),
        });
      },
    );

    app.post(
      '/labours',
      { schema: { tags: ['Labour'], body: RegisterLabourBody }, ...guarded },
      async (req, reply) => {
        const res = await service.registerLabour(
          actorOf(req),
          companyIdOf(req),
          req.body as RegisterLabourInput,
        );
        return reply.code(201).send(res);
      },
    );

    app.get(
      '/labours',
      { schema: { tags: ['Labour'], querystring: LabourListQuery }, ...guarded },
      async (req) => {
        const q = req.query as Record<string, unknown>;
        return service.listLabours(actorOf(req), companyIdOf(req), {
          ...(q.siteId !== undefined ? { siteId: q.siteId as string } : {}),
          ...(q.projectId !== undefined ? { projectId: q.projectId as string } : {}),
          ...(q.departmentId !== undefined ? { departmentId: q.departmentId as string } : {}),
          ...(q.status !== undefined ? { status: q.status as 'ACTIVE' | 'ENDED' } : {}),
          ...(q.source !== undefined
            ? { source: q.source as 'INDIVIDUAL' | 'CONTRACTOR' | 'SUBCONTRACTOR' }
            : {}),
          ...(q.skillCategory !== undefined
            ? { skillCategory: q.skillCategory as 'SKILLED' | 'UNSKILLED' | 'ALL_ROUNDER' }
            : {}),
          ...(q.tradeCategory !== undefined ? { tradeCategory: q.tradeCategory as string } : {}),
          ...(() => {
            const cIds = parseContractorIdsQuery(q.contractorId, q.contractorIds);
            if (cIds.length === 0) return {};
            return cIds.length === 1
              ? { contractorId: cIds[0]!, contractorIds: cIds }
              : { contractorIds: cIds };
          })(),
          ...(q.q !== undefined ? { q: q.q as string } : {}),
          ...(q.onlyIncomplete !== undefined ? { onlyIncomplete: q.onlyIncomplete as boolean } : {}),
          ...(typeof q.page === 'number' ? { page: q.page } : {}),
          ...(q.cursor !== undefined ? { cursor: q.cursor as string } : {}),
          limit: typeof q.limit === 'number' ? q.limit : 50,
        });
      },
    );

    app.get(
      '/labours/:id',
      { schema: { tags: ['Labour'], params: IdParams }, ...guarded },
      async (req) =>
        service.getLabour(actorOf(req), companyIdOf(req), (req.params as { id: string }).id),
    );

    app.patch(
      '/labours/:id',
      { schema: { tags: ['Labour'], params: IdParams, body: PatchLabourBody }, ...guarded },
      async (req) =>
        service.patchLabour(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as Parameters<LabourService['patchLabour']>[3],
        ),
    );

    app.post(
      '/labours/:id/photo',
      { schema: { tags: ['Labour'], params: IdParams }, ...guarded },
      async (req, reply) => {
        if (!req.isMultipart()) {
          throw new LabourValidationError('file', 'multipart/form-data required for photo upload');
        }
        const part = await req.file();
        if (!part) {
          throw new LabourValidationError('file', 'file is required');
        }
        const buffer = await part.toBuffer();
        const fields = part.fields as Record<string, { value?: string } | undefined>;
        const title = fields.title?.value;
        const res = await service.uploadLabourPhoto(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          {
            body: buffer,
            fileName: part.filename,
            declaredContentType: part.mimetype,
            ...(title !== undefined ? { title } : {}),
          },
        );
        return reply.code(201).send(res);
      },
    );

    app.post(
      '/labours/:id/onboarding-reminder',
      {
        schema: { tags: ['Labour'], params: IdParams, body: LabourOnboardingReminderBody },
        ...guarded,
      },
      async (req) =>
        service.sendLabourOnboardingReminder(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          (req.body as { note?: string }) ?? {},
        ),
    );

    app.get(
      '/labours/:id/photo',
      {
        schema: { tags: ['Labour'], params: IdParams, querystring: PhotoQuery },
        preHandler: async (req) => {
          const q = req.query as { sig?: string } | undefined;
          if (typeof q?.sig === 'string' && q.sig.length > 0) return;
          await app.authenticate(req);
          await app.tenantCompanyGuard(req);
        },
      },
      async (req, reply) => {
        const q = req.query as { companyId?: string; doc?: string; exp?: string; sig?: string };
        const id = (req.params as { id: string }).id;
        const photo =
          typeof q.sig === 'string' && q.sig.length > 0
            ? await service.getSignedLabourPhoto({
                companyId: q.companyId ?? '',
                employeeId: id,
                documentId: q.doc ?? '',
                exp: Number(q.exp ?? ''),
                sig: q.sig,
                resource: 'LABOUR_PHOTO',
              })
            : await service.getLabourPhoto(actorOf(req), companyIdOf(req), id);
        return reply
          .header('content-type', photo.contentType)
          .header('content-disposition', `inline; filename="${photo.fileName}"`)
          .header('cache-control', 'private, max-age=300')
          .send(photo.stream);
      },
    );

    app.post(
      '/labours/:id/documents',
      { schema: { tags: ['Labour'], params: IdParams }, ...guarded },
      async (req, reply) => {
        const doc = await parseMultipartDoc(req);
        const res = await service.uploadLabourDocument(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          doc,
        );
        return reply.code(201).send(res);
      },
    );

    app.get(
      '/labours/:id/documents',
      { schema: { tags: ['Labour'], params: IdParams }, ...guarded },
      async (req) =>
        service.listLabourDocuments(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
        ),
    );

    app.get(
      '/labours/:id/documents/:docId',
      {
        schema: { tags: ['Labour'], params: DocParams, querystring: PhotoQuery },
        ...signedOrGuarded,
      },
      async (req, reply) => {
        const q = req.query as { companyId?: string; doc?: string; exp?: string; sig?: string };
        const { id, docId } = req.params as { id: string; docId: string };
        const file =
          typeof q.sig === 'string' && q.sig.length > 0
            ? await service.getSignedLabourPhoto({
                companyId: q.companyId ?? '',
                employeeId: id,
                documentId: q.doc ?? '',
                exp: Number(q.exp ?? ''),
                sig: q.sig,
                resource: 'LABOUR_DOCUMENT',
              })
            : await service.getLabourDocumentStream(actorOf(req), companyIdOf(req), id, docId);
        return reply
          .header('content-type', file.contentType)
          .header('content-disposition', `inline; filename="${file.fileName}"`)
          .header('cache-control', 'private, max-age=300')
          .send(file.stream);
      },
    );

    // --------------------------------------------------------- Engagements
    app.get(
      '/labours/:id/engagements',
      {
        schema: { tags: ['Labour'], params: IdParams, querystring: EngagementListQuery },
        ...guarded,
      },
      async (req) => {
        const q = req.query as Record<string, unknown>;
        return service.listEngagements(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          {
            ...(q.cursor !== undefined ? { cursor: q.cursor as string } : {}),
            limit: typeof q.limit === 'number' ? q.limit : 50,
          },
        );
      },
    );

    app.post(
      '/labours/:id/engagements',
      {
        schema: { tags: ['Labour'], params: IdParams, body: CreateEngagementBody },
        ...guarded,
      },
      async (req, reply) => {
        const res = await service.createEngagement(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as CreateEngagementInput & { source: LabourEngagementSource },
        );
        return reply.code(201).send(res);
      },
    );

    app.patch(
      '/labours/:id/engagements/:eid/compliance',
      {
        schema: {
          tags: ['Labour'],
          description:
            'Set/clear the site-access compliance markers on an engagement: medical ' +
            'fitness (fitnessStatus FIT|UNFIT + fitnessUntil), safety induction ' +
            '(safetyInductionAt) and PPE issuance (ppeIssuedAt). Only the provided ' +
            'fields change; null clears a marker back to pending. UNFIT clears ' +
            'fitnessUntil; FIT requires fitnessUntil. Version-checked.',
          params: EngagementParams,
          body: EngagementComplianceBody,
        },
        ...guarded,
      },
      async (req) => {
        const p = req.params as { id: string; eid: string };
        return service.patchEngagementCompliance(
          actorOf(req),
          companyIdOf(req),
          p.id,
          p.eid,
          req.body as {
            fitnessStatus?: 'FIT' | 'UNFIT' | null;
            fitnessUntil?: string | null;
            safetyInductionAt?: string | null;
            ppeIssuedAt?: string | null;
            expectedVersion: number;
          },
        );
      },
    );

    app.post(
      '/labours/:id/engagements/:eid/end',
      {
        schema: { tags: ['Labour'], params: EngagementParams, body: EndEngagementBody },
        ...guarded,
      },
      async (req) => {
        const p = req.params as { id: string; eid: string };
        return service.endEngagement(
          actorOf(req),
          companyIdOf(req),
          p.id,
          p.eid,
          req.body as { note?: string; expectedVersion: number },
        );
      },
    );

    // ---------------------------------------------------------------- Cards
    app.post(
      '/labours/:id/card',
      { schema: { tags: ['Labour'], params: IdParams, body: IssueCardBody }, ...guarded },
      async (req, reply) => {
        const res = await service.issueCard(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as { reason?: string },
        );
        return reply.code(201).send(res);
      },
    );

    app.get(
      '/labours/:id/card',
      { schema: { tags: ['Labour'], params: IdParams }, ...guarded },
      async (req) =>
        service.getCardState(actorOf(req), companyIdOf(req), (req.params as { id: string }).id),
    );

    app.post(
      '/labours/:id/card/revoke',
      { schema: { tags: ['Labour'], params: IdParams, body: RevokeCardBody }, ...guarded },
      async (req) =>
        service.revokeCard(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as { reason: string; expectedVersion: number },
        ),
    );

    app.get(
      '/labours/:id/card.pdf',
      { schema: { tags: ['Labour'], params: IdParams, querystring: CardPdfQuery }, ...guarded },
      async (req, reply) => {
        const q = req.query as Record<string, unknown>;
        const data = await service.getCardPdfData(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          {
            ...(q.includeContact !== undefined
              ? { includeContact: q.includeContact as boolean }
              : {}),
            ...(q.includeAddress !== undefined
              ? { includeAddress: q.includeAddress as boolean }
              : {}),
            ...(q.includeBloodGroup !== undefined
              ? { includeBloodGroup: q.includeBloodGroup as boolean }
              : {}),
          },
        );
        const pdf = await renderLabourCardPdf(data);
        return reply
          .header('content-type', 'application/pdf')
          .header('content-disposition', `inline; filename="labour-card-${data.labourId}.pdf"`)
          .send(pdf);
      },
    );

    // ----------------------------------------------------------------- Scan
    app.post(
      '/labour/scan',
      {
        schema: { tags: ['Labour'], body: ScanBody },
        config: {
          rateLimit: {
            max: 30,
            timeWindow: '1 minute',
            keyGenerator: (req: FastifyRequest) =>
              `${(req.principal as { actorId?: string } | undefined)?.actorId ?? 'anon'}:${req.ip}`,
          },
        },
        ...guarded,
      },
      async (req) =>
        service.scanQr(actorOf(req), companyIdOf(req), req.body as { qrValue: string }),
    );
  };
}
