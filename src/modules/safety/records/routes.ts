import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type } from '@sinclair/typebox';
import { UnauthorizedError } from '../../../common/errors/app-error.js';
import type { ScopeTarget } from '../../access-control/service.js';
import type { ActorContext } from '../../organization/types.js';
import type { SafetyRecordService } from './service.js';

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
const DateOnly = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' });
const IdParams = Type.Object({ id: Uuid });
const ExpectedVersion = Type.Integer({ minimum: 0 });

const AudienceSchema = Type.Object(
  {
    mode: Type.Union([Type.Literal('SITE'), Type.Literal('DEPARTMENT'), Type.Literal('EMPLOYEES')]),
    departmentId: Type.Optional(Uuid),
    employeeIds: Type.Optional(Type.Array(Uuid, { minItems: 1, maxItems: 50 })),
  },
  { additionalProperties: false },
);

// Descriptor JSON is validated server-side by assertValidFormSchema — the
// TypeBox schema only bounds the transport shape (object, size via bodyLimit).
const DescriptorSchema = Type.Record(Type.String(), Type.Unknown());

const CreateRecordTypeBody = Type.Object(
  {
    key: Type.String({ minLength: 2, maxLength: 80 }),
    name: Type.String({ minLength: 1, maxLength: 200 }),
    description: Type.Optional(Type.String({ maxLength: 1000 })),
    descriptor: DescriptorSchema,
    requireSafetyVerification: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

const PatchRecordTypeBody = Type.Object(
  {
    name: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    description: Type.Optional(Type.String({ maxLength: 1000 })),
    descriptor: Type.Optional(DescriptorSchema),
    requireSafetyVerification: Type.Optional(Type.Boolean()),
    expectedVersion: ExpectedVersion,
  },
  { additionalProperties: false },
);

const VersionOnlyBody = Type.Object(
  { expectedVersion: ExpectedVersion },
  { additionalProperties: false },
);

const RecordTypeListQuery = Type.Object({
  status: Type.Optional(
    Type.Union([Type.Literal('DRAFT'), Type.Literal('ACTIVE'), Type.Literal('RETIRED')]),
  ),
  cursor: Type.Optional(Uuid),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
});

const SubmittableQuery = Type.Object({ siteId: Uuid }, { additionalProperties: false });

const RecordEditableFields = {
  workDate: Type.Optional(DateOnly),
  shiftKey: Type.Optional(Type.String({ maxLength: 40 })),
  reportingDepartmentId: Type.Optional(Uuid),
  contractorId: Type.Optional(Uuid),
  zone: Type.Optional(Type.String({ maxLength: 120 })),
  floor: Type.Optional(Type.String({ maxLength: 60 })),
  workActivity: Type.Optional(Type.String({ maxLength: 200 })),
  audience: Type.Optional(AudienceSchema),
  values: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  documentIds: Type.Optional(Type.Array(Uuid, { maxItems: 20 })),
  relatedHazardIds: Type.Optional(Type.Array(Uuid, { maxItems: 20 })),
  relatedInspectionIds: Type.Optional(Type.Array(Uuid, { maxItems: 20 })),
};

const CreateRecordBody = Type.Object(
  {
    siteId: Uuid,
    recordTypeKey: Type.Optional(Type.String({ minLength: 2, maxLength: 80 })),
    recordTypeId: Type.Optional(Uuid),
    ...RecordEditableFields,
    workDate: DateOnly, // required at creation — the record's local site date
    idempotencyKey: IdemKey,
  },
  { additionalProperties: false },
);

const PatchRecordBody = Type.Object(
  {
    ...RecordEditableFields,
    expectedVersion: ExpectedVersion,
  },
  { additionalProperties: false },
);

const AttachDocumentsBody = Type.Object(
  {
    documentIds: Type.Array(Uuid, { minItems: 1, maxItems: 20 }),
    expectedVersion: ExpectedVersion,
  },
  { additionalProperties: false },
);

const AcknowledgeBody = Type.Object(
  {
    notes: Type.Optional(Type.String({ maxLength: 1000 })),
    expectedVersion: ExpectedVersion,
  },
  { additionalProperties: false },
);

const AssignActionBody = Type.Object(
  {
    assigneeEmployeeId: Uuid,
    note: Type.Optional(Type.String({ maxLength: 1000 })),
    expectedVersion: ExpectedVersion,
  },
  { additionalProperties: false },
);

const ReturnBody = Type.Object(
  {
    reason: Type.String({ minLength: 1, maxLength: 1000 }),
    expectedVersion: ExpectedVersion,
  },
  { additionalProperties: false },
);

const RecordListQuery = Type.Object({
  siteId: Type.Optional(Uuid),
  projectId: Type.Optional(Uuid),
  recordTypeId: Type.Optional(Uuid),
  workDate: Type.Optional(DateOnly),
  workDateFrom: Type.Optional(DateOnly),
  workDateTo: Type.Optional(DateOnly),
  status: Type.Optional(
    Type.Union([
      Type.Literal('DRAFT'),
      Type.Literal('SUBMITTED'),
      Type.Literal('UNDER_REVIEW'),
      Type.Literal('RETURNED'),
      Type.Literal('ACCEPTED'),
    ]),
  ),
  reportingDepartmentId: Type.Optional(Uuid),
  contractorId: Type.Optional(Uuid),
  actionAssigneeEmployeeId: Type.Optional(Uuid),
  cursor: Type.Optional(Uuid),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
});

const MissingQuery = Type.Object({ siteId: Uuid, date: DateOnly }, { additionalProperties: false });

const CalendarQuery = Type.Object(
  {
    siteId: Uuid,
    month: Type.String({ pattern: '^\\d{4}-(0[1-9]|1[0-2])$' }),
    recordTypeId: Type.Optional(Uuid),
    employeeId: Type.Optional(Uuid),
    search: Type.Optional(Type.String({ maxLength: 100 })),
    cursor: Type.Optional(Uuid),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  },
  { additionalProperties: false },
);

const RecordDocParams = Type.Object({ id: Uuid, documentId: Uuid });

const SubmissionParams = Type.Object({
  id: Uuid,
  revision: Type.String({ pattern: '^[0-9]+$' }),
});

const CreateRequirementBody = Type.Object(
  {
    siteId: Uuid,
    recordTypeId: Uuid,
    effectiveFrom: DateOnly,
    effectiveTo: Type.Optional(DateOnly),
  },
  { additionalProperties: false },
);

const CloseRequirementBody = Type.Object(
  { effectiveTo: DateOnly },
  { additionalProperties: false },
);

const RequirementsQuery = Type.Object(
  { siteId: Uuid, recordTypeId: Type.Optional(Uuid) },
  { additionalProperties: false },
);

export function safetyRecordRoutes(service: SafetyRecordService) {
  return async function routes(app: FastifyInstance) {
    const perm = (
      key: string,
      resolveScope: (r: FastifyRequest) => ScopeTarget | Promise<ScopeTarget>,
    ) => ({
      preHandler: [
        app.authenticate,
        app.tenantCompanyGuard,
        app.requirePermission(key, resolveScope),
      ],
    });
    const companyScope = (r: FastifyRequest): ScopeTarget => ({
      companyId: companyIdOf(r),
      scopeType: 'COMPANY',
      scopeId: companyIdOf(r),
    });
    const bodySiteScope = (r: FastifyRequest): Promise<ScopeTarget> => {
      const b = r.body as { siteId?: string };
      if (b.siteId === undefined) throw new UnauthorizedError('SITE_REQUIRED', 'siteId required');
      return service.resolveScope(companyIdOf(r), 'site', b.siteId);
    };
    const querySiteScope = (r: FastifyRequest): Promise<ScopeTarget> => {
      const q = r.query as { siteId?: string };
      if (q.siteId === undefined) throw new UnauthorizedError('SITE_REQUIRED', 'siteId required');
      return service.resolveScope(companyIdOf(r), 'site', q.siteId);
    };
    const atRecord = (r: FastifyRequest): Promise<ScopeTarget> =>
      service.resolveScope(companyIdOf(r), 'record', (r.params as { id: string }).id);

    // ----------------------------------------------------- Record type admin
    app.post(
      '/safety/record-types',
      {
        schema: {
          tags: ['Safety Records'],
          description:
            'Create a configurable daily-record type (DRAFT). `descriptor` uses the shared ' +
            'form-descriptor format (FIELD_TYPES + WHEN_OPS subset) and is validated ' +
            'server-side; nothing is submittable until publish. requireSafetyVerification ' +
            'marks types whose accept/close is reserved for the designated Safety reviewer ' +
            '(PI/PD acknowledgement never counts as verification for those).',
          body: CreateRecordTypeBody,
        },
        ...perm('SAFETY_RECORD_CONFIGURE', companyScope),
      },
      async (req, reply) => {
        const res = await service.createRecordType(
          actorOf(req),
          companyIdOf(req),
          req.body as Parameters<SafetyRecordService['createRecordType']>[2],
        );
        return reply.code(201).send(res);
      },
    );

    app.get(
      '/safety/record-types',
      {
        schema: { tags: ['Safety Records'], querystring: RecordTypeListQuery },
        ...perm('SAFETY_RECORD_CONFIGURE', companyScope),
      },
      async (req) => {
        const q = req.query as Record<string, unknown>;
        return service.listRecordTypes(actorOf(req), companyIdOf(req), {
          ...(q.status !== undefined ? { status: q.status as string } : {}),
          ...(q.cursor !== undefined ? { cursor: q.cursor as string } : {}),
          limit: typeof q.limit === 'number' ? q.limit : 50,
        });
      },
    );

    // Static route — registered before /:id so it can never be shadowed.
    app.get(
      '/safety/record-types/submittable',
      {
        schema: {
          tags: ['Safety Records'],
          description:
            'ACTIVE record types the caller may submit at the given site — requires ' +
            'SAFETY_RECORD_SUBMIT authority and site boundary.',
          querystring: SubmittableQuery,
        },
        ...perm('SAFETY_RECORD_CREATE', querySiteScope),
      },
      async (req) =>
        service.listSubmittableTypes(
          actorOf(req),
          companyIdOf(req),
          (req.query as { siteId: string }).siteId,
        ),
    );

    app.get(
      '/safety/record-types/:id',
      {
        schema: { tags: ['Safety Records'], params: IdParams },
        ...perm('SAFETY_RECORD_CONFIGURE', companyScope),
      },
      async (req) =>
        service.getRecordType(actorOf(req), companyIdOf(req), (req.params as { id: string }).id),
    );

    app.patch(
      '/safety/record-types/:id',
      {
        schema: {
          tags: ['Safety Records'],
          description: 'Edit a DRAFT record type (descriptor re-validated). Version-checked.',
          params: IdParams,
          body: PatchRecordTypeBody,
        },
        ...perm('SAFETY_RECORD_CONFIGURE', companyScope),
      },
      async (req) =>
        service.patchRecordType(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as Parameters<SafetyRecordService['patchRecordType']>[3],
        ),
    );

    app.post(
      '/safety/record-types/:id/publish',
      {
        schema: {
          tags: ['Safety Records'],
          description:
            'Freeze the current draft descriptor into an immutable pinned revision and ' +
            'activate the type. Re-publishing cuts a new revision; existing records keep ' +
            'their pinned revision forever.',
          params: IdParams,
          body: VersionOnlyBody,
        },
        ...perm('SAFETY_RECORD_CONFIGURE', companyScope),
      },
      async (req) =>
        service.publishRecordType(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as { expectedVersion: number },
        ),
    );

    app.post(
      '/safety/record-types/:id/retire',
      {
        schema: {
          tags: ['Safety Records'],
          description: 'Retire an ACTIVE type — existing records are unaffected.',
          params: IdParams,
          body: VersionOnlyBody,
        },
        ...perm('SAFETY_RECORD_CONFIGURE', companyScope),
      },
      async (req) =>
        service.retireRecordType(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as { expectedVersion: number },
        ),
    );

    // ------------------------------------------------------------- Records
    app.post(
      '/safety/records',
      {
        schema: {
          tags: ['Safety Records'],
          description:
            "Create a daily safety record as DRAFT. The record pins the type's current " +
            'published revision. workDate is the local site date (yyyy-mm-dd, not future); ' +
            'the timezone is derived server-side from the site/project. values are ' +
            'descriptor-validated when supplied but may be partial in DRAFT — full ' +
            'validation is enforced at submit. documentIds must be AVAILABLE documents ' +
            'covering the site scope. Idempotent on (companyId, idempotencyKey).',
          body: CreateRecordBody,
        },
        ...perm('SAFETY_RECORD_CREATE', bodySiteScope),
      },
      async (req, reply) => {
        const res = await service.createRecord(
          actorOf(req),
          companyIdOf(req),
          req.body as Parameters<SafetyRecordService['createRecord']>[2],
        );
        return reply.code(201).send(res);
      },
    );

    app.get(
      '/safety/records',
      {
        schema: {
          tags: ['Safety Records'],
          description:
            'List records visible to the caller — boundary-scoped and audience-filtered ' +
            'in SQL before pagination. Filters: site/project/type/workDate(exact or ' +
            'range)/status/department/contractor/assignee; keyset cursor pagination.',
          querystring: RecordListQuery,
        },
        preHandler: [
          app.authenticate,
          app.tenantCompanyGuard,
          app.requireAnyScopePermission('SAFETY_RECORD_READ', companyIdOf),
        ],
      },
      async (req) => {
        const q = req.query as Record<string, unknown>;
        return service.listRecords(actorOf(req), companyIdOf(req), {
          ...(q.siteId !== undefined ? { siteId: q.siteId as string } : {}),
          ...(q.projectId !== undefined ? { projectId: q.projectId as string } : {}),
          ...(q.recordTypeId !== undefined ? { recordTypeId: q.recordTypeId as string } : {}),
          ...(q.workDate !== undefined ? { workDate: q.workDate as string } : {}),
          ...(q.workDateFrom !== undefined ? { workDateFrom: q.workDateFrom as string } : {}),
          ...(q.workDateTo !== undefined ? { workDateTo: q.workDateTo as string } : {}),
          ...(q.status !== undefined ? { status: q.status as string } : {}),
          ...(q.reportingDepartmentId !== undefined
            ? { reportingDepartmentId: q.reportingDepartmentId as string }
            : {}),
          ...(q.contractorId !== undefined ? { contractorId: q.contractorId as string } : {}),
          ...(q.actionAssigneeEmployeeId !== undefined
            ? { actionAssigneeEmployeeId: q.actionAssigneeEmployeeId as string }
            : {}),
          ...(q.cursor !== undefined ? { cursor: q.cursor as string } : {}),
          limit: typeof q.limit === 'number' ? q.limit : 50,
        });
      },
    );

    // Static route — registered before /:id so it can never be shadowed.
    app.get(
      '/safety/records/missing',
      {
        schema: {
          tags: ['Safety Records'],
          description:
            'Missing-submission report driven by effective-dated requirement windows ' +
            '(see /safety/record-requirements). `configured:false` means no window covers ' +
            'the date — an ACTIVE type is never automatically expected. Per type: ' +
            'SUBMITTED (in review or accepted), RETURNED_PENDING (submitted but awaiting ' +
            'correction), or MISSING. Requires a review/safety-reader seat.',
          querystring: MissingQuery,
        },
        ...perm('SAFETY_RECORD_READ', querySiteScope),
      },
      async (req) =>
        service.missingReport(
          actorOf(req),
          companyIdOf(req),
          req.query as { siteId: string; date: string },
        ),
    );

    app.get(
      '/safety/records/calendar',
      {
        schema: {
          tags: ['Safety Records'],
          description:
            'Monthly per-user Daily Report Upload Calendar at a site. Returns each active ' +
            'non-labour site employee and their per-day upload status (ACCEPTED, UNDER_REVIEW, ' +
            'SUBMITTED, RETURNED, DRAFT, MISSING, or null for future/pre-joining dates) plus ' +
            'record and document counts.',
          querystring: CalendarQuery,
        },
        ...perm('SAFETY_RECORD_READ', querySiteScope),
      },
      async (req) =>
        service.recordCalendar(
          actorOf(req),
          companyIdOf(req),
          req.query as {
            siteId: string;
            month: string;
            recordTypeId?: string;
            employeeId?: string;
            search?: string;
            cursor?: string;
            limit?: number;
          },
        ),
    );

    app.get(
      '/safety/records/:id',
      {
        schema: {
          tags: ['Safety Records'],
          description:
            'Record detail incl. evidence document ids and EMPLOYEES-audience targets. ' +
            'Storage keys/paths are never exposed.',
          params: IdParams,
        },
        ...perm('SAFETY_RECORD_READ', atRecord),
      },
      async (req) =>
        service.getRecordDetail(actorOf(req), companyIdOf(req), (req.params as { id: string }).id),
    );

    app.patch(
      '/safety/records/:id',
      {
        schema: {
          tags: ['Safety Records'],
          description:
            'Edit a DRAFT or RETURNED record (submitter only). documentIds replaces the ' +
            'evidence set; values are validated against the pinned descriptor revision.',
          params: IdParams,
          body: PatchRecordBody,
        },
        ...perm('SAFETY_RECORD_CREATE', atRecord),
      },
      async (req) =>
        service.patchRecord(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as Parameters<SafetyRecordService['patchRecord']>[3],
        ),
    );

    app.post(
      '/safety/records/:id/documents',
      {
        schema: {
          tags: ['Safety Records'],
          description:
            'Attach additional AVAILABLE in-scope documents to a DRAFT/RETURNED record ' +
            '(additive; duplicates are ignored).',
          params: IdParams,
          body: AttachDocumentsBody,
        },
        ...perm('SAFETY_RECORD_CREATE', atRecord),
      },
      async (req) =>
        service.attachDocuments(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as { documentIds: string[]; expectedVersion: number },
        ),
    );

    app.post(
      '/safety/records/:id/submit',
      {
        schema: {
          tags: ['Safety Records'],
          description:
            'Submit a DRAFT for review — full descriptor validation is enforced here. ' +
            'DRAFT → SUBMITTED.',
          params: IdParams,
          body: VersionOnlyBody,
        },
        ...perm('SAFETY_RECORD_CREATE', atRecord),
      },
      async (req) =>
        service.submitRecord(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as { expectedVersion: number },
        ),
    );

    app.post(
      '/safety/records/:id/resubmit',
      {
        schema: {
          tags: ['Safety Records'],
          description: 'Resubmit a RETURNED record after correction — RETURNED → SUBMITTED.',
          params: IdParams,
          body: VersionOnlyBody,
        },
        ...perm('SAFETY_RECORD_CREATE', atRecord),
      },
      async (req) =>
        service.resubmitRecord(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as { expectedVersion: number },
        ),
    );

    app.post(
      '/safety/records/:id/acknowledge',
      {
        schema: {
          tags: ['Safety Records'],
          description:
            'PI/PD operational acknowledgement — SUBMITTED → UNDER_REVIEW. This is NOT ' +
            'formal Safety verification.',
          params: IdParams,
          body: AcknowledgeBody,
        },
        ...perm('SAFETY_RECORD_REVIEW', atRecord),
      },
      async (req) =>
        service.acknowledgeRecord(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as { notes?: string; expectedVersion: number },
        ),
    );

    app.post(
      '/safety/records/:id/assign-action',
      {
        schema: {
          tags: ['Safety Records'],
          description:
            'Assign a corrective-action owner (ACTIVE employee bound to the record site). ' +
            'Operational action, no status change.',
          params: IdParams,
          body: AssignActionBody,
        },
        ...perm('SAFETY_RECORD_REVIEW', atRecord),
      },
      async (req) =>
        service.assignAction(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as { assigneeEmployeeId: string; note?: string; expectedVersion: number },
        ),
    );

    app.post(
      '/safety/records/:id/return',
      {
        schema: {
          tags: ['Safety Records'],
          description: 'Return for correction — a reason is mandatory. → RETURNED.',
          params: IdParams,
          body: ReturnBody,
        },
        ...perm('SAFETY_RECORD_REVIEW', atRecord),
      },
      async (req) =>
        service.returnRecord(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as { reason: string; expectedVersion: number },
        ),
    );

    app.post(
      '/safety/records/:id/accept',
      {
        schema: {
          tags: ['Safety Records'],
          description:
            'Accept/close — the terminal positive review outcome. When the record type ' +
            'requires Safety verification only SAFETY_RECORD_VERIFY holders may accept ' +
            '(PI/PD leadership does not bypass); the submitter can never accept their ' +
            'own record (separation of duties).',
          params: IdParams,
          body: AcknowledgeBody,
        },
        ...perm('SAFETY_RECORD_REVIEW', atRecord),
      },
      async (req) =>
        service.acceptRecord(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as { notes?: string; expectedVersion: number },
        ),
    );

    app.get(
      '/safety/records/:id/events',
      {
        schema: {
          tags: ['Safety Records'],
          description: 'Immutable domain timeline for the record (visibility-gated).',
          params: IdParams,
        },
        ...perm('SAFETY_RECORD_READ', atRecord),
      },
      async (req) =>
        service.getRecordEvents(actorOf(req), companyIdOf(req), (req.params as { id: string }).id),
    );

    // ------------------------------------------- Submission revision reads
    app.get(
      '/safety/records/:id/submissions',
      {
        schema: {
          tags: ['Safety Records'],
          description:
            'Immutable submission revisions — one per submit/resubmit, newest last. ' +
            'Each pins the exact reviewed values, evidence references, audience, ' +
            'metadata, type revision AND review-policy flag. Optimistic-concurrency ' +
            '`version` on the record is deliberately separate from submission revision ' +
            'numbers. Same visibility as the record itself.',
          params: IdParams,
        },
        ...perm('SAFETY_RECORD_READ', atRecord),
      },
      async (req) =>
        service.listSubmissions(actorOf(req), companyIdOf(req), (req.params as { id: string }).id),
    );

    app.get(
      '/safety/records/:id/submissions/:revision',
      {
        schema: {
          tags: ['Safety Records'],
          description:
            'One submission revision with the review decisions (acknowledge/assign/' +
            'return/accept events) that reference it — the complete reconstructable ' +
            'picture of what was reviewed. Historical evidence ids remain subject to ' +
            'current Document availability rules at download time.',
          params: SubmissionParams,
        },
        ...perm('SAFETY_RECORD_READ', atRecord),
      },
      async (req) => {
        const params = req.params as { id: string; revision: string };
        return service.getSubmission(
          actorOf(req),
          companyIdOf(req),
          params.id,
          Number(params.revision),
        );
      },
    );

    // ------------------------------------------- Requirement windows (admin)
    app.post(
      '/safety/record-requirements',
      {
        schema: {
          tags: ['Safety Records'],
          description:
            'Open an effective-dated expectation window: submissions of this type are ' +
            'expected at this site on/after effectiveFrom (local site dates). Windows ' +
            'are append-only and non-overlapping per (site, type); effectiveFrom is ' +
            'never editable, so historical expectations cannot be rewritten.',
          body: CreateRequirementBody,
        },
        ...perm('SAFETY_RECORD_CONFIGURE', companyScope),
      },
      async (req, reply) => {
        const res = await service.createRequirement(
          actorOf(req),
          companyIdOf(req),
          req.body as never,
        );
        return reply.code(201).send(res);
      },
    );

    app.get(
      '/safety/record-requirements',
      {
        schema: {
          tags: ['Safety Records'],
          description: 'List expectation windows for a site, optionally per record type.',
          querystring: RequirementsQuery,
        },
        ...perm('SAFETY_RECORD_READ', querySiteScope),
      },
      async (req) =>
        service.listRequirements(
          actorOf(req),
          companyIdOf(req),
          req.query as { siteId: string; recordTypeId?: string },
        ),
    );

    app.patch(
      '/safety/record-requirements/:id/close',
      {
        schema: {
          tags: ['Safety Records'],
          description:
            'Close an open window exactly once by setting effectiveTo. Coverage before ' +
            'effectiveTo is untouched — closing never rewrites past expectations.',
          params: IdParams,
          body: CloseRequirementBody,
        },
        ...perm('SAFETY_RECORD_CONFIGURE', companyScope),
      },
      async (req) =>
        service.closeRequirement(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as { effectiveTo: string },
        ),
    );

    app.get(
      '/safety/records/:id/documents/:documentId',
      {
        schema: {
          tags: ['Safety Records'],
          description:
            'Stream an evidence document — gated by record visibility, never exposes ' +
            'storage paths or signed URLs.',
          params: RecordDocParams,
        },
        ...perm('SAFETY_RECORD_READ', atRecord),
      },
      async (req, reply) => {
        const { documentId } = req.params as { id: string; documentId: string };
        const res = await service.getRecordDocument(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          documentId,
        );
        return reply
          .header('content-type', res.contentType)
          .header('content-disposition', `attachment; filename="${res.fileName}"`)
          .send(res.stream);
      },
    );
  };
}
