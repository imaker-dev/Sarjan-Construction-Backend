import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type } from '@sinclair/typebox';
import type { ActorContext } from '../../organization/types.js';
import type { MachineHealthService } from './service.js';
import type { MachineHealthResolution } from './resolution.js';
import { coverageMatrix } from './library.js';
import type { HealthPurpose } from './types.js';

const actorOf = (request: FastifyRequest): ActorContext => ({
  actorId: (request.principal as { actorId: string }).actorId,
  actorType: 'USER',
});
const companyIdOf = (request: FastifyRequest): string => {
  const companyId = request.headers['x-company-id'];
  if (typeof companyId !== 'string' || companyId.length === 0) {
    throw new Error('COMPANY_REQUIRED');
  }
  return companyId;
};

const Uuid = Type.String({ format: 'uuid' });

/**
 * Explicit forbidden-field rejection. The app's ajv strips unknown keys
 * instead of rejecting them (verified behavior of the Fastify validator
 * chain), so additionalProperties:false alone is not enforcement — unknown
 * keys are rejected here in preValidation, which sees the RAW body before
 * ajv coercion/stripping. The check recurses through nested objects and
 * arrays so item-level and band-level forbidden fields are rejected too.
 */
interface JsonSchemaNode {
  type?: string;
  properties?: Record<string, JsonSchemaNode>;
  items?: JsonSchemaNode;
  anyOf?: JsonSchemaNode[];
  additionalProperties?: boolean;
}

function collectUnknownKeys(
  schema: JsonSchemaNode,
  value: unknown,
  path: string,
  out: string[],
): void {
  if (value === null || typeof value !== 'object') return;
  if (schema.anyOf) {
    // unions: validate against the object-shaped branch when the value is an
    // object (null/array values return before this point or below).
    const branch = schema.anyOf.find((b) => b.type === 'object' || b.properties) ?? schema.anyOf[0];
    if (branch) collectUnknownKeys(branch, value, path, out);
    return;
  }
  if (Array.isArray(value)) {
    const itemSchema = schema.items;
    if (itemSchema) {
      value.forEach((entry, i) => {
        collectUnknownKeys(itemSchema, entry, `${path}[${i}]`, out);
      });
    }
    return;
  }
  const properties = schema.properties;
  if (!properties) return; // schemaless/unknown nodes are not deep-enforced here
  for (const key of Object.keys(value)) {
    const childSchema = properties[key];
    // unknown key — or a schema slot with no shape — is forbidden either way
    if (childSchema === undefined) {
      out.push(`${path}.${key}`);
      continue;
    }
    collectUnknownKeys(childSchema, (value as Record<string, unknown>)[key], `${path}.${key}`, out);
  }
}

const strictBody = (schema: JsonSchemaNode) => {
  return async (req: FastifyRequest): Promise<void> => {
    if (req.body == null || typeof req.body !== 'object') return;
    const unknown: string[] = [];
    collectUnknownKeys(schema, req.body, 'body', unknown);
    if (unknown.length > 0) {
      const err = new Error(
        `unknown or server-owned fields are rejected: ${unknown.slice(0, 10).join(', ')}`,
      ) as Error & { code?: string; statusCode?: number };
      err.code = 'UNKNOWN_FIELD';
      err.statusCode = 400;
      throw err;
    }
  };
};

/** Bounded recurrence schema — replaces the former Type.Unknown passthrough.
 *  Semantic validation (contradictory combinations, band ordering) is
 *  enforced service-side by validateRecurrence; this schema bounds shape,
 *  units, and sizes at the transport edge. */
const TriggerLiteral = Type.Union([
  Type.Literal('ENGINE_HOURS'),
  Type.Literal('CALENDAR'),
  Type.Literal('KILOMETERS'),
  Type.Literal('COMMISSIONING'),
  Type.Literal('REPAIR_COMPLETED'),
  Type.Literal('RELOCATION'),
]);
const RecurrenceSchema = Type.Object(
  {
    intervalDays: Type.Optional(Type.Integer({ minimum: 1, maximum: 100000 })),
    intervalHours: Type.Optional(Type.Integer({ minimum: 1, maximum: 100000 })),
    triggers: Type.Optional(Type.Array(TriggerLiteral, { minItems: 1, maxItems: 6 })),
    ageBands: Type.Optional(
      Type.Array(
        Type.Object(
          {
            upToHours: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000000 })),
            upToDays: Type.Optional(Type.Integer({ minimum: 1, maximum: 100000 })),
            intervalDays: Type.Optional(Type.Integer({ minimum: 1, maximum: 100000 })),
            intervalHours: Type.Optional(Type.Integer({ minimum: 1, maximum: 100000 })),
          },
          { additionalProperties: false },
        ),
        { minItems: 1, maxItems: 8 },
      ),
    ),
  },
  { additionalProperties: false },
);

const UuidParams = Type.Object({ id: Uuid });
const RevisionParams = Type.Object({
  id: Uuid,
  revision: Type.String({ pattern: '^[0-9]{1,6}$' }),
});
const MachineParams = Type.Object({ machineId: Uuid });
const PaginationQuery = {
  cursor: Type.Optional(Type.String({ maxLength: 200 })),
  limit: Type.Optional(Type.String({ pattern: '^[0-9]{1,3}$' })),
};

const ChecklistItemSchema = Type.Object(
  {
    key: Type.String({ minLength: 1, maxLength: 120 }),
    section: Type.String({ minLength: 1, maxLength: 80 }),
    check: Type.String({ minLength: 1, maxLength: 1000 }),
    responseType: Type.Union([
      Type.Literal('PASS_FAIL'),
      Type.Literal('PASS_FAIL_ATTENTION'),
      Type.Literal('MEASUREMENT'),
      Type.Literal('TEXT'),
      Type.Literal('CHOICE'),
    ]),
    unit: Type.Optional(Type.String({ maxLength: 20 })),
    required: Type.Boolean(),
    naAllowed: Type.Boolean(),
    severity: Type.Union([
      Type.Literal('CRITICAL'),
      Type.Literal('MAJOR'),
      Type.Literal('MINOR'),
      Type.Literal('ADVISORY'),
    ]),
    holdEffect: Type.Union([
      Type.Literal('ON_FAIL'),
      Type.Literal('ON_ATTENTION'),
      Type.Literal('NONE'),
    ]),
    failRequires: Type.Optional(
      Type.Object({
        remarks: Type.Optional(Type.Boolean()),
        photos: Type.Optional(Type.Integer({ minimum: 0, maximum: 10 })),
      }),
    ),
    competency: Type.Union([
      Type.Literal('OPERATOR'),
      Type.Literal('TRAINED_INSPECTOR'),
      Type.Literal('COMPETENT_PERSON'),
      Type.Literal('MANUFACTURER_TECHNICIAN'),
    ]),
    sourceRef: Type.Optional(Type.Union([Type.String({ maxLength: 80 }), Type.Null()])),
    status: Type.Optional(
      Type.Union([Type.Literal('REVIEWED_REQUIREMENT'), Type.Literal('SUGGESTED_DRAFT')]),
    ),
    legalStanding: Type.Optional(Type.String({ maxLength: 40 })),
    applicability: Type.Optional(
      Type.Object({
        machineTypes: Type.Optional(Type.Array(Type.String({ maxLength: 80 }), { maxItems: 40 })),
        equipmentKinds: Type.Optional(Type.Array(Type.String({ maxLength: 40 }), { maxItems: 10 })),
        engineRequired: Type.Optional(Type.Boolean()),
        meterRequired: Type.Optional(Type.Boolean()),
      }),
    ),
    choices: Type.Optional(Type.Array(Type.String({ maxLength: 100 }), { maxItems: 20 })),
    note: Type.Optional(Type.String({ maxLength: 500 })),
  },
  { additionalProperties: false },
);

const TemplateWrite = Type.Object(
  {
    key: Type.String({ minLength: 1, maxLength: 120 }),
    name: Type.String({ minLength: 1, maxLength: 200 }),
    purpose: Type.Union([
      Type.Literal('INITIAL_RECEIPT'),
      Type.Literal('PRE_USE'),
      Type.Literal('PERIODIC'),
      Type.Literal('POST_REPAIR'),
      Type.Literal('RELOCATION_REASSEMBLY'),
    ]),
    scopeLevel: Type.Union([
      Type.Literal('COMMON'),
      Type.Literal('CATEGORY'),
      Type.Literal('MODEL'),
      Type.Literal('SITE'),
      Type.Literal('MACHINE'),
    ]),
    categoryId: Type.Optional(Type.Union([Uuid, Type.Null()])),
    machineTypeKey: Type.Optional(Type.Union([Type.String({ maxLength: 80 }), Type.Null()])),
    manufacturerKey: Type.Optional(Type.Union([Type.String({ maxLength: 150 }), Type.Null()])),
    modelKey: Type.Optional(Type.Union([Type.String({ maxLength: 150 }), Type.Null()])),
    siteId: Type.Optional(Type.Union([Uuid, Type.Null()])),
    machineId: Type.Optional(Type.Union([Uuid, Type.Null()])),
    priority: Type.Optional(Type.Integer({ minimum: 0, maximum: 1000 })),
    recurrenceJson: Type.Optional(Type.Union([RecurrenceSchema, Type.Null()])),
    effectiveFrom: Type.Optional(Type.Union([Type.String({ format: 'date-time' }), Type.Null()])),
    effectiveTo: Type.Optional(Type.Union([Type.String({ format: 'date-time' }), Type.Null()])),
    inspectorCompetency: Type.Optional(Type.Union([Type.String({ maxLength: 40 }), Type.Null()])),
    includeSections: Type.Optional(Type.Array(Type.String({ maxLength: 80 }), { maxItems: 20 })),
    items: Type.Array(ChecklistItemSchema, { minItems: 1, maxItems: 500 }),
    // forbidden server-generated fields are absent from the schema and rejected
    // by additionalProperties:false — status, versions, library provenance and
    // review metadata are never client-writable.
  },
  { additionalProperties: false },
);

const TemplatePatch = Type.Object(
  {
    expectedVersion: Type.Integer({ minimum: 1 }),
    name: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    priority: Type.Optional(Type.Integer({ minimum: 0, maximum: 1000 })),
    recurrenceJson: Type.Optional(Type.Union([RecurrenceSchema, Type.Null()])),
    effectiveFrom: Type.Optional(Type.Union([Type.String({ format: 'date-time' }), Type.Null()])),
    effectiveTo: Type.Optional(Type.Union([Type.String({ format: 'date-time' }), Type.Null()])),
    inspectorCompetency: Type.Optional(Type.Union([Type.String({ maxLength: 40 }), Type.Null()])),
    includeSections: Type.Optional(Type.Array(Type.String({ maxLength: 80 }), { maxItems: 20 })),
    items: Type.Optional(Type.Array(ChecklistItemSchema, { minItems: 1, maxItems: 500 })),
  },
  { additionalProperties: false },
);

export function machineHealthRoutes(
  service: MachineHealthService,
  resolution: MachineHealthResolution,
) {
  return async function routes(app: FastifyInstance): Promise<void> {
    const guard = [app.authenticate, app.tenantCompanyGuard];

    // ----- library -----
    app.get('/machinery/health/library', { preHandler: guard }, async (request) => {
      return service.libraryRead(actorOf(request), companyIdOf(request));
    });
    app.get('/machinery/health/library/coverage-matrix', { preHandler: guard }, async (request) => {
      await service.assertLibraryReadAccess(actorOf(request), companyIdOf(request));
      return {
        legend:
          'supported = starter draft exists; missing = genuine gap never filled with unrelated content; not_applicable = purpose does not apply',
        matrix: coverageMatrix(),
        statutoryPosture: resolution.libraryCoverage().statutoryPosture,
      };
    });
    app.post(
      '/machinery/health/library/import',
      {
        preHandler: guard,
        preValidation: [
          strictBody(
            Type.Object(
              {
                categoryKeys: Type.Optional(
                  Type.Array(Type.String({ maxLength: 60 }), { maxItems: 30 }),
                ),
                idempotencyKey: Type.Optional(Type.String({ minLength: 8, maxLength: 120 })),
              },
              { additionalProperties: false },
            ) as unknown as JsonSchemaNode,
          ),
        ],
        schema: {
          body: Type.Object(
            {
              categoryKeys: Type.Optional(
                Type.Array(Type.String({ maxLength: 60 }), { maxItems: 30 }),
              ),
              idempotencyKey: Type.Optional(Type.String({ minLength: 8, maxLength: 120 })),
            },
            { additionalProperties: false },
          ),
        },
      },
      async (request, reply) => {
        const body = request.body as { categoryKeys?: string[]; idempotencyKey?: string };
        const result = await service.importLibrary(actorOf(request), companyIdOf(request), body);
        return reply.code(201).send(result);
      },
    );
    app.get('/machinery/health/library/upgrades', { preHandler: guard }, async (request) => {
      return service.libraryUpgrades(actorOf(request), companyIdOf(request));
    });

    // ----- templates -----
    app.get(
      '/machinery/health/checklist-templates',
      {
        preHandler: guard,
        schema: {
          querystring: Type.Object(
            {
              purpose: Type.Optional(
                Type.Union([
                  Type.Literal('INITIAL_RECEIPT'),
                  Type.Literal('PRE_USE'),
                  Type.Literal('PERIODIC'),
                  Type.Literal('POST_REPAIR'),
                  Type.Literal('RELOCATION_REASSEMBLY'),
                ]),
              ),
              scopeLevel: Type.Optional(
                Type.Union([
                  Type.Literal('COMMON'),
                  Type.Literal('CATEGORY'),
                  Type.Literal('MODEL'),
                  Type.Literal('SITE'),
                  Type.Literal('MACHINE'),
                ]),
              ),
              status: Type.Optional(
                Type.Union([
                  Type.Literal('DRAFT'),
                  Type.Literal('PUBLISHED'),
                  Type.Literal('RETIRED'),
                ]),
              ),
              categoryId: Type.Optional(Uuid),
              siteId: Type.Optional(Uuid),
              machineId: Type.Optional(Uuid),
              ...PaginationQuery,
            },
            { additionalProperties: false },
          ),
        },
      },
      async (request) => {
        const q = request.query as Record<string, string | undefined>;
        return service.listTemplates(actorOf(request), companyIdOf(request), {
          purpose: q.purpose,
          scopeLevel: q.scopeLevel,
          status: q.status,
          categoryId: q.categoryId,
          siteId: q.siteId,
          machineId: q.machineId,
          cursor: q.cursor,
          limit: q.limit ? Number(q.limit) : undefined,
        });
      },
    );
    app.post(
      '/machinery/health/checklist-templates',
      {
        preHandler: guard,
        preValidation: [strictBody(TemplateWrite as unknown as JsonSchemaNode)],
        schema: { body: TemplateWrite },
      },
      async (request, reply) => {
        const result = await service.createTemplate(
          actorOf(request),
          companyIdOf(request),
          request.body as never,
        );
        return reply.code(201).send(result);
      },
    );
    app.get(
      '/machinery/health/checklist-templates/:id',
      { preHandler: guard, schema: { params: UuidParams } },
      async (request) => {
        const { id } = request.params as { id: string };
        return service.getTemplate(actorOf(request), companyIdOf(request), id);
      },
    );
    app.patch(
      '/machinery/health/checklist-templates/:id',
      {
        preHandler: guard,
        preValidation: [strictBody(TemplatePatch as unknown as JsonSchemaNode)],
        schema: { params: UuidParams, body: TemplatePatch },
      },
      async (request) => {
        const { id } = request.params as { id: string };
        return service.updateTemplate(
          actorOf(request),
          companyIdOf(request),
          id,
          request.body as never,
        );
      },
    );
    app.post(
      '/machinery/health/checklist-templates/:id/revisions',
      {
        preHandler: guard,
        preValidation: [
          strictBody(
            Type.Object(
              { expectedVersion: Type.Integer({ minimum: 1 }) },
              { additionalProperties: false },
            ) as unknown as JsonSchemaNode,
          ),
        ],
        schema: {
          params: UuidParams,
          body: Type.Object(
            { expectedVersion: Type.Integer({ minimum: 1 }) },
            { additionalProperties: false },
          ),
        },
      },
      async (request, reply) => {
        const { id } = request.params as { id: string };
        const result = await service.createRevision(
          actorOf(request),
          companyIdOf(request),
          id,
          request.body as { expectedVersion: number },
        );
        return reply.code(201).send(result);
      },
    );
    app.post(
      '/machinery/health/checklist-templates/:id/publish',
      {
        preHandler: guard,
        preValidation: [
          strictBody(
            Type.Object(
              { expectedVersion: Type.Integer({ minimum: 1 }) },
              { additionalProperties: false },
            ) as unknown as JsonSchemaNode,
          ),
        ],
        schema: {
          params: UuidParams,
          body: Type.Object(
            { expectedVersion: Type.Integer({ minimum: 1 }) },
            { additionalProperties: false },
          ),
        },
      },
      async (request) => {
        const { id } = request.params as { id: string };
        return service.publishTemplate(
          actorOf(request),
          companyIdOf(request),
          id,
          request.body as { expectedVersion: number },
        );
      },
    );
    app.post(
      '/machinery/health/checklist-templates/:id/retire',
      {
        preHandler: guard,
        preValidation: [
          strictBody(
            Type.Object(
              {
                expectedVersion: Type.Integer({ minimum: 1 }),
                reason: Type.String({ minLength: 5, maxLength: 500 }),
              },
              { additionalProperties: false },
            ) as unknown as JsonSchemaNode,
          ),
        ],
        schema: {
          params: UuidParams,
          body: Type.Object(
            {
              expectedVersion: Type.Integer({ minimum: 1 }),
              reason: Type.String({ minLength: 5, maxLength: 500 }),
            },
            { additionalProperties: false },
          ),
        },
      },
      async (request) => {
        const { id } = request.params as { id: string };
        return service.retireTemplate(
          actorOf(request),
          companyIdOf(request),
          id,
          request.body as { expectedVersion: number; reason: string },
        );
      },
    );
    app.get(
      '/machinery/health/checklist-templates/:id/versions/:revision',
      { preHandler: guard, schema: { params: RevisionParams } },
      async (request) => {
        const { id, revision } = request.params as { id: string; revision: string };
        return service.getTemplateVersion(
          actorOf(request),
          companyIdOf(request),
          id,
          Number(revision),
        );
      },
    );
    app.post(
      '/machinery/health/checklist-templates/:id/weakening-reviews',
      {
        preHandler: guard,
        preValidation: [
          strictBody(
            Type.Object(
              {
                revision: Type.Integer({ minimum: 0 }),
                notes: Type.String({ minLength: 10, maxLength: 1000 }),
              },
              { additionalProperties: false },
            ) as unknown as JsonSchemaNode,
          ),
        ],
        schema: {
          params: UuidParams,
          body: Type.Object(
            {
              revision: Type.Integer({ minimum: 0 }),
              notes: Type.String({ minLength: 10, maxLength: 1000 }),
            },
            { additionalProperties: false },
          ),
        },
      },
      async (request, reply) => {
        const { id } = request.params as { id: string };
        const result = await service.recordWeakeningReview(
          actorOf(request),
          companyIdOf(request),
          id,
          request.body as { revision: number; notes: string },
        );
        return reply.code(201).send(result);
      },
    );

    // ----- overrides -----
    app.get(
      '/machinery/health/overrides',
      {
        preHandler: guard,
        schema: {
          querystring: Type.Object(
            {
              machineId: Type.Optional(Uuid),
              siteId: Type.Optional(Uuid),
              status: Type.Optional(
                Type.Union([
                  Type.Literal('DRAFT'),
                  Type.Literal('PENDING_REVIEW'),
                  Type.Literal('APPROVED'),
                  Type.Literal('REJECTED'),
                  Type.Literal('WITHDRAWN'),
                  Type.Literal('STALE'),
                  Type.Literal('SUPERSEDED'),
                ]),
              ),
              ...PaginationQuery,
            },
            { additionalProperties: false },
          ),
        },
      },
      async (request) => {
        const q = request.query as Record<string, string | undefined>;
        return service.listOverrides(actorOf(request), companyIdOf(request), {
          machineId: q.machineId,
          siteId: q.siteId,
          status: q.status,
          cursor: q.cursor,
          limit: q.limit ? Number(q.limit) : undefined,
        });
      },
    );
    const OverrideProposeBody = Type.Object(
      {
        machineId: Type.Optional(Uuid),
        siteId: Type.Optional(Uuid),
        action: Type.Union([Type.Literal('ADD'), Type.Literal('REMOVE'), Type.Literal('MODIFY')]),
        itemKey: Type.String({ minLength: 1, maxLength: 120 }),
        item: Type.Optional(ChecklistItemSchema),
        reason: Type.String({ minLength: 10, maxLength: 1000 }),
      },
      { additionalProperties: false },
    );
    const ExpectedVersionBody = Type.Object(
      { expectedVersion: Type.Integer({ minimum: 1 }) },
      { additionalProperties: false },
    );
    const OverrideReviewBody = Type.Object(
      {
        decision: Type.Union([Type.Literal('APPROVED'), Type.Literal('REJECTED')]),
        notes: Type.Optional(Type.String({ maxLength: 1000 })),
        expectedVersion: Type.Integer({ minimum: 1 }),
      },
      { additionalProperties: false },
    );
    app.post(
      '/machinery/health/overrides',
      {
        preHandler: guard,
        preValidation: [strictBody(OverrideProposeBody as unknown as JsonSchemaNode)],
        schema: { body: OverrideProposeBody },
      },
      async (request, reply) => {
        const result = await service.proposeOverride(
          actorOf(request),
          companyIdOf(request),
          request.body as never,
        );
        return reply.code(201).send(result);
      },
    );
    app.get(
      '/machinery/health/overrides/:id',
      { preHandler: guard, schema: { params: UuidParams } },
      async (request) => {
        const { id } = request.params as { id: string };
        return service.getOverride(actorOf(request), companyIdOf(request), id);
      },
    );
    app.post(
      '/machinery/health/overrides/:id/submit',
      {
        preHandler: guard,
        preValidation: [strictBody(ExpectedVersionBody as unknown as JsonSchemaNode)],
        schema: { params: UuidParams, body: ExpectedVersionBody },
      },
      async (request) => {
        const { id } = request.params as { id: string };
        return service.submitOverride(
          actorOf(request),
          companyIdOf(request),
          id,
          request.body as { expectedVersion: number },
        );
      },
    );
    app.post(
      '/machinery/health/overrides/:id/review',
      {
        preHandler: guard,
        preValidation: [strictBody(OverrideReviewBody as unknown as JsonSchemaNode)],
        schema: { params: UuidParams, body: OverrideReviewBody },
      },
      async (request) => {
        const { id } = request.params as { id: string };
        return service.reviewOverride(
          actorOf(request),
          companyIdOf(request),
          id,
          request.body as never,
        );
      },
    );

    // ----- document requirements -----
    app.get(
      '/machinery/health/document-requirements',
      {
        preHandler: guard,
        schema: {
          querystring: Type.Object(
            {
              categoryId: Type.Optional(Uuid),
              siteId: Type.Optional(Uuid),
              status: Type.Optional(
                Type.Union([
                  Type.Literal('DRAFT'),
                  Type.Literal('ACTIVE'),
                  Type.Literal('RETIRED'),
                ]),
              ),
              ...PaginationQuery,
            },
            { additionalProperties: false },
          ),
        },
      },
      async (request) => {
        const q = request.query as Record<string, string | undefined>;
        return service.listDocumentRequirements(actorOf(request), companyIdOf(request), {
          categoryId: q.categoryId,
          siteId: q.siteId,
          status: q.status,
          cursor: q.cursor,
          limit: q.limit ? Number(q.limit) : undefined,
        });
      },
    );
    app.post(
      '/machinery/health/document-requirements',
      {
        preHandler: guard,
        preValidation: [
          strictBody(
            Type.Object(
              {
                documentTypeId: Uuid,
                categoryId: Type.Optional(Type.Union([Uuid, Type.Null()])),
                machineTypeKey: Type.Optional(
                  Type.Union([Type.String({ maxLength: 80 }), Type.Null()]),
                ),
                ownershipKind: Type.Optional(
                  Type.Union([
                    Type.Literal('OWNED'),
                    Type.Literal('RENTED'),
                    Type.Literal('PROVIDED'),
                    Type.Null(),
                  ]),
                ),
                siteId: Type.Optional(Type.Union([Uuid, Type.Null()])),
                appliesTo: Type.Optional(
                  Type.Array(Type.String({ maxLength: 40 }), { maxItems: 10 }),
                ),
                requiredAtStage: Type.Union([
                  Type.Literal('REGISTRATION'),
                  Type.Literal('OPERATIONAL'),
                ]),
                verificationRequired: Type.Optional(Type.Boolean()),
                blocking: Type.Optional(Type.Boolean()),
                validityWindowDays: Type.Optional(
                  Type.Union([Type.Integer({ minimum: 1, maximum: 3650 }), Type.Null()]),
                ),
                reminderLeadDays: Type.Optional(
                  Type.Union([Type.Integer({ minimum: 1, maximum: 365 }), Type.Null()]),
                ),
              },
              { additionalProperties: false },
            ) as unknown as JsonSchemaNode,
          ),
        ],
        schema: {
          body: Type.Object(
            {
              documentTypeId: Uuid,
              categoryId: Type.Optional(Type.Union([Uuid, Type.Null()])),
              machineTypeKey: Type.Optional(
                Type.Union([Type.String({ maxLength: 80 }), Type.Null()]),
              ),
              ownershipKind: Type.Optional(
                Type.Union([
                  Type.Literal('OWNED'),
                  Type.Literal('RENTED'),
                  Type.Literal('PROVIDED'),
                  Type.Null(),
                ]),
              ),
              siteId: Type.Optional(Type.Union([Uuid, Type.Null()])),
              appliesTo: Type.Optional(
                Type.Array(Type.String({ maxLength: 40 }), { maxItems: 10 }),
              ),
              requiredAtStage: Type.Union([
                Type.Literal('REGISTRATION'),
                Type.Literal('OPERATIONAL'),
              ]),
              verificationRequired: Type.Optional(Type.Boolean()),
              blocking: Type.Optional(Type.Boolean()),
              validityWindowDays: Type.Optional(
                Type.Union([Type.Integer({ minimum: 1, maximum: 3650 }), Type.Null()]),
              ),
              reminderLeadDays: Type.Optional(
                Type.Union([Type.Integer({ minimum: 1, maximum: 365 }), Type.Null()]),
              ),
            },
            { additionalProperties: false },
          ),
        },
      },
      async (request, reply) => {
        const result = await service.createDocumentRequirement(
          actorOf(request),
          companyIdOf(request),
          request.body as never,
        );
        return reply.code(201).send(result);
      },
    );
    app.patch(
      '/machinery/health/document-requirements/:id',
      {
        preHandler: guard,
        preValidation: [
          strictBody(
            Type.Object(
              {
                expectedVersion: Type.Integer({ minimum: 1 }),
                ownershipKind: Type.Optional(
                  Type.Union([
                    Type.Literal('OWNED'),
                    Type.Literal('RENTED'),
                    Type.Literal('PROVIDED'),
                    Type.Null(),
                  ]),
                ),
                appliesTo: Type.Optional(
                  Type.Array(Type.String({ maxLength: 40 }), { maxItems: 10 }),
                ),
                requiredAtStage: Type.Optional(
                  Type.Union([Type.Literal('REGISTRATION'), Type.Literal('OPERATIONAL')]),
                ),
                verificationRequired: Type.Optional(Type.Boolean()),
                blocking: Type.Optional(Type.Boolean()),
                validityWindowDays: Type.Optional(
                  Type.Union([Type.Integer({ minimum: 1, maximum: 3650 }), Type.Null()]),
                ),
                reminderLeadDays: Type.Optional(
                  Type.Union([Type.Integer({ minimum: 1, maximum: 365 }), Type.Null()]),
                ),
                status: Type.Optional(
                  Type.Union([
                    Type.Literal('DRAFT'),
                    Type.Literal('ACTIVE'),
                    Type.Literal('RETIRED'),
                  ]),
                ),
              },
              { additionalProperties: false },
            ) as unknown as JsonSchemaNode,
          ),
        ],
        schema: {
          params: UuidParams,
          body: Type.Object(
            {
              expectedVersion: Type.Integer({ minimum: 1 }),
              ownershipKind: Type.Optional(
                Type.Union([
                  Type.Literal('OWNED'),
                  Type.Literal('RENTED'),
                  Type.Literal('PROVIDED'),
                  Type.Null(),
                ]),
              ),
              appliesTo: Type.Optional(
                Type.Array(Type.String({ maxLength: 40 }), { maxItems: 10 }),
              ),
              requiredAtStage: Type.Optional(
                Type.Union([Type.Literal('REGISTRATION'), Type.Literal('OPERATIONAL')]),
              ),
              verificationRequired: Type.Optional(Type.Boolean()),
              blocking: Type.Optional(Type.Boolean()),
              validityWindowDays: Type.Optional(
                Type.Union([Type.Integer({ minimum: 1, maximum: 3650 }), Type.Null()]),
              ),
              reminderLeadDays: Type.Optional(
                Type.Union([Type.Integer({ minimum: 1, maximum: 365 }), Type.Null()]),
              ),
              status: Type.Optional(
                Type.Union([
                  Type.Literal('DRAFT'),
                  Type.Literal('ACTIVE'),
                  Type.Literal('RETIRED'),
                ]),
              ),
            },
            { additionalProperties: false },
          ),
        },
      },
      async (request) => {
        const { id } = request.params as { id: string };
        return service.updateDocumentRequirement(
          actorOf(request),
          companyIdOf(request),
          id,
          request.body as never,
        );
      },
    );

    // ----- previews -----
    app.get(
      '/machinery/health/machines/:machineId/checklist-preview',
      {
        preHandler: guard,
        schema: {
          params: MachineParams,
          querystring: Type.Object(
            {
              purpose: Type.Optional(
                Type.Union([
                  Type.Literal('INITIAL_RECEIPT'),
                  Type.Literal('PRE_USE'),
                  Type.Literal('PERIODIC'),
                  Type.Literal('POST_REPAIR'),
                  Type.Literal('RELOCATION_REASSEMBLY'),
                ]),
              ),
            },
            { additionalProperties: false },
          ),
        },
      },
      async (request) => {
        const { machineId } = request.params as { machineId: string };
        const q = request.query as { purpose?: string };
        const purpose = (q.purpose ?? 'PRE_USE') as HealthPurpose;
        await service.assertMachineReadAccess(actorOf(request), companyIdOf(request), machineId);
        return resolution.resolveChecklist(companyIdOf(request), machineId, purpose);
      },
    );
    app.get(
      '/machinery/health/machines/:machineId/document-compliance-preview',
      { preHandler: guard, schema: { params: MachineParams } },
      async (request) => {
        const { machineId } = request.params as { machineId: string };
        await service.assertMachineReadAccess(actorOf(request), companyIdOf(request), machineId);
        return resolution.documentCompliancePreview(
          actorOf(request),
          companyIdOf(request),
          machineId,
        );
      },
    );
  };
}
