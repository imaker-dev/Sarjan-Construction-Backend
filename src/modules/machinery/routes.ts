import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type } from '@sinclair/typebox';
import type { ScopeTarget } from '../access-control/service.js';
import { UnauthorizedError } from '../../common/errors/app-error.js';
import type { ActorContext } from '../organization/types.js';
import type { MachinerySetupService } from './setup-service.js';
import type { MachineryScopedCategoryService } from './scoped-category-service.js';
import { strictBody } from '../../common/http/strict-body.js';
import type { JsonSchemaNode } from '../../common/http/strict-body.js';
import type { MachineService } from './machine-service.js';

function companyIdOf(request: FastifyRequest): string {
  const companyId = request.headers['x-company-id'];
  if (typeof companyId !== 'string' || companyId.length === 0) {
    throw new UnauthorizedError('COMPANY_REQUIRED', 'x-company-id header required');
  }
  return companyId;
}
const actorOf = (request: FastifyRequest): ActorContext => ({
  actorId: (request.principal as { actorId: string }).actorId,
  actorType: 'USER',
});
const atCompany = (request: FastifyRequest): ScopeTarget => {
  const companyId = companyIdOf(request);
  return { companyId, scopeType: 'COMPANY', scopeId: companyId };
};

// ---------------------------------------------------------------------------
// TypeBox schemas
// ---------------------------------------------------------------------------
const Uuid = Type.String({ format: 'uuid' });
const DecimalString = Type.String({
  pattern: '^[+-]?\\d+(\\.\\d+)?$',
  description: 'Decimal as a string — never a float',
});
const MoneyString = Type.String({
  pattern: '^\\d+(\\.\\d{1,2})?$',
  description:
    'Decimal amount with ≤2 fractional digits as a string; the currency field is mandatory alongside. Sarjan operates in INR — the actual transaction currency is recorded verbatim, never converted.',
});
const CurrencyCode = Type.String({
  pattern: '^INR$',
  description:
    'INR only in this milestone — multi-currency awaits a reviewed conversion policy. Deposit/mobilization/demobilization charges share the rental rate currency',
});
const DateOnly = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' });

const ProviderRoles = Type.Array(
  Type.Union([
    Type.Literal('SUPPLIER'),
    Type.Literal('RENTAL_VENDOR'),
    Type.Literal('CLIENT'),
    Type.Literal('OTHER_PROVIDER'),
  ]),
  { minItems: 1 },
);

const CreateProvider = Type.Object({
  code: Type.String({ minLength: 1, maxLength: 40 }),
  name: Type.String({ minLength: 1, maxLength: 200 }),
  roles: ProviderRoles,
  contractorId: Type.Optional(Type.Union([Uuid, Type.Null()])),
  contactName: Type.Optional(Type.Union([Type.String({ maxLength: 150 }), Type.Null()])),
  contactPhone: Type.Optional(Type.Union([Type.String({ maxLength: 20 }), Type.Null()])),
  contactEmail: Type.Optional(Type.Union([Type.String({ maxLength: 200 }), Type.Null()])),
  address: Type.Optional(Type.Union([Type.String({ maxLength: 500 }), Type.Null()])),
  city: Type.Optional(Type.Union([Type.String({ maxLength: 100 }), Type.Null()])),
  state: Type.Optional(Type.Union([Type.String({ maxLength: 100 }), Type.Null()])),
  pincode: Type.Optional(Type.Union([Type.String({ maxLength: 12 }), Type.Null()])),
  gstNumber: Type.Optional(Type.Union([Type.String({ maxLength: 20 }), Type.Null()])),
  panNumber: Type.Optional(Type.Union([Type.String({ maxLength: 20 }), Type.Null()])),
});

const UpdateProvider = Type.Object({
  code: Type.Optional(Type.String({ minLength: 1, maxLength: 40 })),
  name: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
  roles: Type.Optional(ProviderRoles),
  contractorId: Type.Optional(Type.Union([Uuid, Type.Null()])),
  contactName: Type.Optional(Type.Union([Type.String({ maxLength: 150 }), Type.Null()])),
  contactPhone: Type.Optional(Type.Union([Type.String({ maxLength: 20 }), Type.Null()])),
  contactEmail: Type.Optional(Type.Union([Type.String({ maxLength: 200 }), Type.Null()])),
  address: Type.Optional(Type.Union([Type.String({ maxLength: 500 }), Type.Null()])),
  city: Type.Optional(Type.Union([Type.String({ maxLength: 100 }), Type.Null()])),
  state: Type.Optional(Type.Union([Type.String({ maxLength: 100 }), Type.Null()])),
  pincode: Type.Optional(Type.Union([Type.String({ maxLength: 12 }), Type.Null()])),
  gstNumber: Type.Optional(Type.Union([Type.String({ maxLength: 20 }), Type.Null()])),
  panNumber: Type.Optional(Type.Union([Type.String({ maxLength: 20 }), Type.Null()])),
  expectedVersion: Type.Integer({ minimum: 0 }),
});

const ProviderStatusBody = Type.Object({
  status: Type.Union([Type.Literal('ACTIVE'), Type.Literal('INACTIVE'), Type.Literal('ARCHIVED')]),
  expectedVersion: Type.Integer({ minimum: 0 }),
});

const ListProviderQuery = Type.Object({
  status: Type.Optional(Type.String()),
  role: Type.Optional(Type.String()),
  q: Type.Optional(Type.String({ maxLength: 100 })),
  cursor: Type.Optional(Type.String()),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
});

const CreateCategory = Type.Object({
  key: Type.String({ minLength: 2, maxLength: 80 }),
  name: Type.String({ minLength: 1, maxLength: 200 }),
  description: Type.Optional(Type.String({ maxLength: 1000 })),
  descriptor: Type.Any({
    description:
      'Validated category descriptor — fields/sections reuse the shared form-schema shape; applicability/units/evidence are whitelisted keys',
  }),
  reviewPolicy: Type.Optional(Type.Any()),
});

const UpdateCategory = Type.Object({
  name: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
  description: Type.Optional(Type.Union([Type.String({ maxLength: 1000 }), Type.Null()])),
  descriptor: Type.Optional(Type.Any()),
  reviewPolicy: Type.Optional(Type.Any()),
  expectedVersion: Type.Integer({ minimum: 0 }),
});

const VersionBody = Type.Object({ expectedVersion: Type.Integer({ minimum: 0 }) });

const ScopedAvailabilityBody = Type.Object(
  {
    scopeType: Type.Union([Type.Literal('PROJECT'), Type.Literal('SITE')]),
    projectId: Type.Optional(Type.String({ format: 'uuid' })),
    siteId: Type.Optional(Type.String({ format: 'uuid' })),
    state: Type.Union([Type.Literal('ENABLED'), Type.Literal('DISABLED')]),
    reason: Type.String({ minLength: 10, maxLength: 500 }),
    expectedVersion: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  { additionalProperties: false },
);

const CreateLocalCategory = Type.Object(
  {
    key: Type.String({ minLength: 2, maxLength: 80 }),
    name: Type.String({ minLength: 1, maxLength: 200 }),
    description: Type.Optional(Type.String({ maxLength: 1000 })),
    descriptor: Type.Any({ description: 'Same validated descriptor shape as company categories' }),
    reviewPolicy: Type.Optional(Type.Any()),
    scopeType: Type.Union([Type.Literal('PROJECT'), Type.Literal('SITE')]),
    projectId: Type.Optional(Type.String({ format: 'uuid' })),
    siteId: Type.Optional(Type.String({ format: 'uuid' })),
  },
  { additionalProperties: false },
);

const ScopedArchiveBody = Type.Object(
  {
    expectedVersion: Type.Integer({ minimum: 0 }),
    reason: Type.String({ minLength: 10, maxLength: 500 }),
  },
  { additionalProperties: false },
);

const UpdateLocalCategoryBody = Type.Object(
  {
    name: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    description: Type.Optional(Type.Union([Type.String({ maxLength: 1000 }), Type.Null()])),
    descriptor: Type.Optional(
      Type.Any({ description: 'Same validated descriptor shape as company categories' }),
    ),
    reviewPolicy: Type.Optional(Type.Any()),
    expectedVersion: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

const PublishLocalCategoryBody = Type.Object(
  {
    expectedVersion: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

const ListCategoryQuery = Type.Object({
  status: Type.Optional(Type.String()),
  q: Type.Optional(Type.String({ maxLength: 100 })),
  cursor: Type.Optional(Type.String()),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
});

const CreateDocumentType = Type.Object({
  key: Type.String({ minLength: 2, maxLength: 80 }),
  name: Type.String({ minLength: 1, maxLength: 200 }),
  description: Type.Optional(Type.String({ maxLength: 1000 })),
  requiresExpiry: Type.Optional(Type.Boolean()),
  requiresVerification: Type.Optional(Type.Boolean()),
  sensitive: Type.Optional(Type.Boolean()),
  sensitiveOperationKey: Type.Optional(Type.Union([Type.String({ maxLength: 120 }), Type.Null()])),
});

const UpdateDocumentType = Type.Object({
  name: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
  description: Type.Optional(Type.Union([Type.String({ maxLength: 1000 }), Type.Null()])),
  requiresExpiry: Type.Optional(Type.Boolean()),
  requiresVerification: Type.Optional(Type.Boolean()),
  sensitive: Type.Optional(Type.Boolean()),
  sensitiveOperationKey: Type.Optional(Type.Union([Type.String({ maxLength: 120 }), Type.Null()])),
  status: Type.Optional(
    Type.Union([Type.Literal('ACTIVE'), Type.Literal('INACTIVE'), Type.Literal('ARCHIVED')]),
  ),
  expectedVersion: Type.Integer({ minimum: 0 }),
});

const OwnershipTypeSchema = Type.Union([
  Type.Literal('COMPANY_OWNED'),
  Type.Literal('RENTED'),
  Type.Literal('CLIENT_PROVIDED'),
  Type.Literal('SUBCONTRACTOR_PROVIDED'),
]);

const EnergyTypeSchema = Type.Union([
  Type.Literal('DIESEL'),
  Type.Literal('PETROL'),
  Type.Literal('ELECTRIC'),
  Type.Literal('HYBRID'),
  Type.Literal('CNG'),
  Type.Literal('MANUAL'),
  Type.Literal('OTHER'),
  Type.Literal('NONE'),
]);

const ConditionSchema = Type.Union([
  Type.Literal('NEW'),
  Type.Literal('GOOD'),
  Type.Literal('FAIR'),
  Type.Literal('POOR'),
  Type.Literal('DAMAGED'),
]);

const ReceiptSourceSchema = Type.Union([
  Type.Literal('PURCHASE'),
  Type.Literal('RENTAL_START'),
  Type.Literal('CLIENT_HANDOVER'),
  Type.Literal('TRANSFER_IN'),
  Type.Literal('EXISTING_ASSET'),
  Type.Literal('OTHER'),
]);

const BillingBasisSchema = Type.Union([
  Type.Literal('HOURLY'),
  Type.Literal('DAILY'),
  Type.Literal('WEEKLY'),
  Type.Literal('MONTHLY'),
  Type.Literal('PER_KM'),
  Type.Literal('PER_TRIP'),
  Type.Literal('LUMPSUM'),
]);

const ResponsibilitySchema = Type.Union([
  Type.Literal('OWNER'),
  Type.Literal('VENDOR'),
  Type.Literal('SHARED'),
  Type.Literal('NA'),
]);

const OwnedGroup = Type.Object({
  purchaseDate: Type.Optional(DateOnly),
  supplierId: Type.Optional(Uuid),
  invoiceNumber: Type.Optional(Type.String({ maxLength: 80 })),
  purchaseAmount: Type.Optional(MoneyString),
  purchaseCurrency: Type.Optional(CurrencyCode),
  assetAccountingRef: Type.Optional(Type.String({ maxLength: 120 })),
  warrantyStart: Type.Optional(DateOnly),
  warrantyEnd: Type.Optional(DateOnly),
  serviceContact: Type.Optional(Type.String({ maxLength: 200 })),
});

const RentedGroup = Type.Object({
  rentalVendorId: Type.Optional(Uuid),
  agreementReference: Type.Optional(Type.String({ maxLength: 120 })),
  agreementStart: Type.Optional(DateOnly),
  agreementEnd: Type.Optional(DateOnly),
  rateAmount: Type.Optional(MoneyString),
  rateCurrency: Type.Optional(CurrencyCode),
  billingBasis: Type.Optional(BillingBasisSchema),
  minimumBillingQuantity: Type.Optional(DecimalString),
  minimumBillingUnit: Type.Optional(Type.String({ maxLength: 40 })),
  overtimeTerms: Type.Optional(Type.String({ maxLength: 500 })),
  mobilizationCharge: Type.Optional(MoneyString),
  demobilizationCharge: Type.Optional(MoneyString),
  depositAmount: Type.Optional(MoneyString),
  fuelResponsibility: Type.Optional(ResponsibilitySchema),
  operatorResponsibility: Type.Optional(ResponsibilitySchema),
  maintenanceResponsibility: Type.Optional(ResponsibilitySchema),
  transportResponsibility: Type.Optional(ResponsibilitySchema),
  includedOperatingLimits: Type.Optional(Type.String({ maxLength: 1000 })),
});

const ProvidedGroup = Type.Object({
  providingVendorId: Type.Optional(Uuid),
  providingContractorId: Type.Optional(Uuid),
  authorizationReference: Type.Optional(Type.String({ maxLength: 120 })),
  availabilityStart: Type.Optional(DateOnly),
  availabilityEnd: Type.Optional(DateOnly),
  fuelResponsibility: Type.Optional(ResponsibilitySchema),
  operatorResponsibility: Type.Optional(ResponsibilitySchema),
  maintenanceResponsibility: Type.Optional(ResponsibilitySchema),
  transportResponsibility: Type.Optional(ResponsibilitySchema),
});

const MachineDraftFields = {
  subcategory: Type.Optional(Type.String({ maxLength: 120 })),
  description: Type.Optional(Type.String({ maxLength: 1000 })),
  manufacturer: Type.Optional(Type.String({ maxLength: 150 })),
  model: Type.Optional(Type.String({ maxLength: 150 })),
  manufacturingYear: Type.Optional(Type.Integer({ minimum: 1900, maximum: 2200 })),
  serialNumber: Type.Optional(Type.String({ maxLength: 120 })),
  registrationNumber: Type.Optional(Type.String({ maxLength: 60 })),
  engineNumber: Type.Optional(Type.String({ maxLength: 120 })),
  chassisNumber: Type.Optional(Type.String({ maxLength: 120 })),
  vendorEquipmentRef: Type.Optional(Type.String({ maxLength: 120 })),
  specifications: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  capacityValue: Type.Optional(DecimalString),
  capacityUnit: Type.Optional(Type.String({ maxLength: 20 })),
  ratedPowerValue: Type.Optional(DecimalString),
  ratedPowerUnit: Type.Optional(Type.String({ maxLength: 20 })),
  energyType: Type.Optional(EnergyTypeSchema),
  tankCapacityLitres: Type.Optional(DecimalString),
  hasHourMeter: Type.Optional(Type.Boolean()),
  hasOdometer: Type.Optional(Type.Boolean()),
  initialHourMeterReading: Type.Optional(DecimalString),
  initialOdometerReading: Type.Optional(DecimalString),
  readingAt: Type.Optional(Type.String({ format: 'date-time' })),
  workArea: Type.Optional(Type.String({ maxLength: 120 })),
  zone: Type.Optional(Type.String({ maxLength: 120 })),
  storageLocation: Type.Optional(Type.String({ maxLength: 120 })),
  plannedArrivalAt: Type.Optional(DateOnly),
  receivedAt: Type.Optional(DateOnly),
  receiptSource: Type.Optional(ReceiptSourceSchema),
  receiptReference: Type.Optional(Type.String({ maxLength: 120 })),
  initialCondition: Type.Optional(ConditionSchema),
  observedDamage: Type.Optional(Type.String({ maxLength: 1000 })),
  conditionRemarks: Type.Optional(Type.String({ maxLength: 1000 })),
  receivedByEmployeeId: Type.Optional(Uuid),
  provenanceExplanation: Type.Optional(Type.String({ maxLength: 1000 })),
  owned: Type.Optional(OwnedGroup),
  rented: Type.Optional(RentedGroup),
  provided: Type.Optional(ProvidedGroup),
} as const;

const CreateMachine = Type.Object({
  idempotencyKey: Type.String({ minLength: 8, maxLength: 80 }),
  departmentId: Uuid,
  siteId: Uuid,
  categoryId: Uuid,
  ownershipType: OwnershipTypeSchema,
  name: Type.String({ minLength: 1, maxLength: 200 }),
  ...MachineDraftFields,
});

const UpdateMachine = Type.Object({
  ownershipType: Type.Optional(OwnershipTypeSchema),
  name: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
  ...MachineDraftFields,
  expectedVersion: Type.Integer({ minimum: 0 }),
});

const ListMachineQuery = Type.Object({
  siteId: Type.Optional(Uuid),
  projectId: Type.Optional(Uuid),
  departmentId: Type.Optional(Uuid),
  categoryId: Type.Optional(Uuid),
  ownershipType: Type.Optional(Type.String()),
  status: Type.Optional(Type.String()),
  q: Type.Optional(Type.String({ maxLength: 100 })),
  cursor: Type.Optional(Type.String()),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
});

const LookupQuery = Type.Object({
  serial: Type.Optional(Type.String({ maxLength: 120 })),
  manufacturer: Type.Optional(Type.String({ maxLength: 150 })),
  model: Type.Optional(Type.String({ maxLength: 150 })),
  q: Type.Optional(Type.String({ maxLength: 100 })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
});

const ReturnBody = Type.Object({
  expectedVersion: Type.Integer({ minimum: 0 }),
  returnReason: Type.String({ minLength: 5, maxLength: 1000 }),
  reviewNotes: Type.Optional(Type.String({ maxLength: 1000 })),
});

const AcceptBody = Type.Object({
  expectedVersion: Type.Integer({ minimum: 0 }),
  reviewNotes: Type.Optional(Type.String({ maxLength: 1000 })),
});

const CancelBody = Type.Object({
  expectedVersion: Type.Integer({ minimum: 0 }),
  reason: Type.Optional(Type.String({ maxLength: 500 })),
});

const RegisterStateBody = Type.Object({
  expectedVersion: Type.Integer({ minimum: 0 }),
  registerState: Type.Union([Type.Literal('ACTIVE_ENTRY'), Type.Literal('DEACTIVATED_ENTRY')]),
  reason: Type.Optional(Type.String({ maxLength: 500 })),
});

const AttachPhotoBody = Type.Object({
  documentId: Uuid,
  caption: Type.Optional(Type.String({ maxLength: 300 })),
  sortOrder: Type.Optional(Type.Integer({ minimum: 0, maximum: 999 })),
});

const AttachDocumentBody = Type.Object({
  documentId: Uuid,
  documentTypeId: Uuid,
  documentNumber: Type.Optional(Type.String({ maxLength: 120 })),
  issuingAuthority: Type.Optional(Type.String({ maxLength: 200 })),
  issueDate: Type.Optional(DateOnly),
  expiryDate: Type.Optional(DateOnly),
  remarks: Type.Optional(Type.String({ maxLength: 1000 })),
});

const VerifyDocumentBody = Type.Object({
  expectedVersion: Type.Integer({ minimum: 0 }),
  remarks: Type.Optional(Type.String({ maxLength: 1000 })),
});

const RejectDocumentBody = Type.Object({
  expectedVersion: Type.Integer({ minimum: 0 }),
  rejectionReason: Type.String({ minLength: 3, maxLength: 500 }),
});

const ReissueQrBody = Type.Object({ reason: Type.Optional(Type.String({ maxLength: 255 })) });
const RevokeQrBody = Type.Object({ reason: Type.String({ minLength: 3, maxLength: 255 }) });

const ScanBody = Type.Object({
  qrValue: Type.String({
    minLength: 10,
    maxLength: 80,
    description:
      'Opaque scan value — transported in the request body so it never enters URL request logs',
  }),
});

const EventsQuery = Type.Object({
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
});

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------
export function machineryRoutes(
  setupService: MachinerySetupService,
  machineService: MachineService,
  scopedCategoryService?: MachineryScopedCategoryService,
) {
  return async function routes(app: FastifyInstance) {
    /** Coarse route gate — the service enforces the precise site/project scope
     *  and per-department operation after loading the target. */
    const anyScope = (key: string) => ({
      preHandler: [
        app.authenticate,
        app.tenantCompanyGuard,
        app.requireAnyScopePermission(key, companyIdOf),
      ],
    });
    const companyScope = (key: string) => ({
      preHandler: [app.authenticate, app.tenantCompanyGuard, app.requirePermission(key, atCompany)],
    });

    // ---------------- Providers ----------------
    app.post(
      '/machinery-providers',
      { schema: { body: CreateProvider }, ...companyScope('MACHINERY_PROVIDER_MANAGE') },
      async (req, reply) => {
        const out = await setupService.createProvider(
          actorOf(req),
          companyIdOf(req),
          req.body as never,
        );
        return reply.code(201).send(out);
      },
    );
    app.get(
      '/machinery-providers',
      { schema: { querystring: ListProviderQuery }, ...anyScope('MACHINERY_MACHINE_READ') },
      async (req) => {
        const q = req.query as {
          status?: string;
          role?: string;
          q?: string;
          cursor?: string;
          limit?: number;
        };
        return setupService.listProviders(actorOf(req), companyIdOf(req), {
          ...q,
          limit: q.limit ?? 50,
        });
      },
    );
    app.get('/machinery-providers/:id', { ...anyScope('MACHINERY_MACHINE_READ') }, async (req) =>
      setupService.getProvider(actorOf(req), companyIdOf(req), (req.params as { id: string }).id),
    );
    app.patch(
      '/machinery-providers/:id',
      { schema: { body: UpdateProvider }, ...companyScope('MACHINERY_PROVIDER_MANAGE') },
      async (req) =>
        setupService.updateProvider(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as never,
        ),
    );
    app.post(
      '/machinery-providers/:id/status',
      { schema: { body: ProviderStatusBody }, ...companyScope('MACHINERY_PROVIDER_MANAGE') },
      async (req) =>
        setupService.setProviderStatus(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as never,
        ),
    );

    // ---------------- Categories ----------------
    app.post(
      '/machinery-categories',
      { schema: { body: CreateCategory }, ...companyScope('MACHINERY_CATEGORY_CONFIGURE') },
      async (req, reply) => {
        const out = await setupService.createCategory(
          actorOf(req),
          companyIdOf(req),
          req.body as never,
        );
        return reply.code(201).send(out);
      },
    );
    app.get(
      '/machinery-categories',
      { schema: { querystring: ListCategoryQuery }, ...anyScope('MACHINERY_MACHINE_READ') },
      async (req) => {
        const q = req.query as { status?: string; q?: string; cursor?: string; limit?: number };
        return setupService.listCategories(actorOf(req), companyIdOf(req), {
          ...q,
          limit: q.limit ?? 50,
        });
      },
    );
    app.get('/machinery-categories/:id', { ...anyScope('MACHINERY_MACHINE_READ') }, async (req) =>
      setupService.getCategory(actorOf(req), companyIdOf(req), (req.params as { id: string }).id),
    );
    app.patch(
      '/machinery-categories/:id',
      { schema: { body: UpdateCategory }, ...companyScope('MACHINERY_CATEGORY_CONFIGURE') },
      async (req) =>
        setupService.updateCategory(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as never,
        ),
    );
    app.post(
      '/machinery-categories/:id/publish',
      { schema: { body: VersionBody }, ...companyScope('MACHINERY_CATEGORY_CONFIGURE') },
      async (req) =>
        setupService.publishCategory(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as never,
        ),
    );
    app.post(
      '/machinery-categories/:id/archive',
      { schema: { body: VersionBody }, ...companyScope('MACHINERY_CATEGORY_CONFIGURE') },
      async (req) =>
        setupService.archiveCategory(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as never,
        ),
    );
    // ---------------- Scoped PI/PD category management ----------------
    // Coarse gate: any-scope machine read; the service enforces the precise
    // company-wide OR delegated-at-scope authority plus scope-chain validity.
    if (scopedCategoryService !== undefined) {
      const scoped = scopedCategoryService;
      app.post(
        '/machinery-categories/local',
        {
          schema: { body: CreateLocalCategory },
          preValidation: [strictBody(CreateLocalCategory as unknown as JsonSchemaNode)],
          ...anyScope('MACHINERY_CATEGORY_CONFIGURE'),
        },
        async (req, reply) => {
          const out = await scoped.createLocalCategory(
            actorOf(req),
            companyIdOf(req),
            req.body as never,
          );
          return reply.code(201).send(out);
        },
      );
      app.put(
        '/machinery-categories/:id/availability',
        {
          schema: { body: ScopedAvailabilityBody },
          preValidation: [strictBody(ScopedAvailabilityBody as unknown as JsonSchemaNode)],
          ...anyScope('MACHINERY_CATEGORY_CONFIGURE'),
        },
        async (req) =>
          scoped.setCategoryAvailability(
            actorOf(req),
            companyIdOf(req),
            (req.params as { id: string }).id,
            req.body as never,
          ),
      );
      app.get(
        '/machinery-categories/:id/availability',
        { ...anyScope('MACHINERY_MACHINE_READ') },
        async (req) =>
          scoped.listAvailability(
            actorOf(req),
            companyIdOf(req),
            (req.params as { id: string }).id,
          ),
      );
      app.get(
        '/machinery-categories/:id/effective-availability',
        {
          schema: {
            querystring: Type.Object({
              projectId: Type.String({ format: 'uuid' }),
              siteId: Type.String({ format: 'uuid' }),
            }),
          },
          ...anyScope('MACHINERY_MACHINE_READ'),
        },
        async (req) => {
          const q = req.query as { projectId: string; siteId: string };
          return scoped.resolveEffectiveAvailability(
            companyIdOf(req),
            (req.params as { id: string }).id,
            { projectId: q.projectId, siteId: q.siteId },
          );
        },
      );
      app.post(
        '/machinery-categories/:id/archive-scoped',
        {
          schema: { body: ScopedArchiveBody },
          preValidation: [strictBody(ScopedArchiveBody as unknown as JsonSchemaNode)],
          ...anyScope('MACHINERY_CATEGORY_CONFIGURE'),
        },
        async (req) =>
          scoped.archiveCategoryScoped(
            actorOf(req),
            companyIdOf(req),
            (req.params as { id: string }).id,
            req.body as never,
          ),
      );
      // Scoped editing of genuinely local categories — descriptors and
      // machine-type configuration with revision/publication rules intact.
      app.put(
        '/machinery-categories/local/:id',
        {
          schema: { body: UpdateLocalCategoryBody },
          preValidation: [strictBody(UpdateLocalCategoryBody as unknown as JsonSchemaNode)],
          ...anyScope('MACHINERY_CATEGORY_CONFIGURE'),
        },
        async (req) =>
          scoped.updateLocalCategory(
            actorOf(req),
            companyIdOf(req),
            (req.params as { id: string }).id,
            req.body as never,
          ),
      );
      app.post(
        '/machinery-categories/local/:id/publish',
        {
          schema: { body: PublishLocalCategoryBody },
          preValidation: [strictBody(PublishLocalCategoryBody as unknown as JsonSchemaNode)],
          ...anyScope('MACHINERY_CATEGORY_CONFIGURE'),
        },
        async (req) =>
          scoped.publishLocalCategoryScoped(
            actorOf(req),
            companyIdOf(req),
            (req.params as { id: string }).id,
            req.body as never,
          ),
      );
      // Origin/publication state plus the actions available to THIS actor —
      // the frontend never guesses whether publication needs company review.
      app.get(
        '/machinery-categories/:id/scoped-detail',
        { ...anyScope('MACHINERY_MACHINE_READ') },
        async (req) =>
          scoped.readCategoryWithActions(
            actorOf(req),
            companyIdOf(req),
            (req.params as { id: string }).id,
          ),
      );
    }

    app.get(
      '/machinery-categories/:id/versions',
      { ...anyScope('MACHINERY_MACHINE_READ') },
      async (req) =>
        setupService.listCategoryVersions(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
        ),
    );

    // ---------------- Document types ----------------
    app.post(
      '/machinery-document-types',
      { schema: { body: CreateDocumentType }, ...companyScope('MACHINERY_CATEGORY_CONFIGURE') },
      async (req, reply) => {
        const out = await setupService.createDocumentType(
          actorOf(req),
          companyIdOf(req),
          req.body as never,
        );
        return reply.code(201).send(out);
      },
    );
    app.get('/machinery-document-types', { ...anyScope('MACHINERY_MACHINE_READ') }, async (req) => {
      const q = req.query as { includeInactive?: string };
      return setupService.listDocumentTypes(
        actorOf(req),
        companyIdOf(req),
        q.includeInactive === 'true',
      );
    });
    app.patch(
      '/machinery-document-types/:id',
      { schema: { body: UpdateDocumentType }, ...companyScope('MACHINERY_CATEGORY_CONFIGURE') },
      async (req) =>
        setupService.updateDocumentType(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as never,
        ),
    );

    // ---------------- Machine lookup (before /:id captures) ----------------
    app.get(
      '/machines/lookup',
      { schema: { querystring: LookupQuery }, ...anyScope('MACHINERY_MACHINE_READ') },
      async (req) => {
        const q = req.query as {
          serial?: string;
          manufacturer?: string;
          model?: string;
          q?: string;
          limit?: number;
        };
        const matches = await machineService.lookup(actorOf(req), companyIdOf(req), q);
        return {
          items: matches.map((m) => ({
            matchKind: m.matchKind,
            id: m.machine.id,
            code: m.machine.code,
            name: m.machine.name,
            manufacturer: m.machine.manufacturer,
            model: m.machine.model,
            serialNumber: m.machine.serialNumber,
            status: m.machine.status,
            ownershipType: m.machine.ownershipType,
            siteId: m.machine.siteId,
            categoryId: m.machine.categoryId,
          })),
        };
      },
    );

    // QR scan — POST so the opaque value travels in the body, never a URL path.
    app.post(
      '/machines/scan',
      { schema: { body: ScanBody }, ...anyScope('MACHINERY_MACHINE_READ') },
      async (req) => machineService.scanQr(actorOf(req), companyIdOf(req), req.body as never),
    );

    // ---------------- Machines ----------------
    app.post(
      '/machines',
      { schema: { body: CreateMachine }, ...anyScope('MACHINERY_MACHINE_CREATE') },
      async (req, reply) => {
        const out = await machineService.createDraft(
          actorOf(req),
          companyIdOf(req),
          req.body as never,
        );
        return reply.code(201).send(out);
      },
    );
    app.get(
      '/machines',
      { schema: { querystring: ListMachineQuery }, ...anyScope('MACHINERY_MACHINE_READ') },
      async (req) => {
        const q = req.query as never;
        return machineService.list(actorOf(req), companyIdOf(req), {
          ...(q as object),
          limit: (q as { limit?: number }).limit ?? 50,
        });
      },
    );
    app.get('/machines/:id', { ...anyScope('MACHINERY_MACHINE_READ') }, async (req) =>
      machineService.getDetail(actorOf(req), companyIdOf(req), (req.params as { id: string }).id),
    );
    app.patch(
      '/machines/:id',
      { schema: { body: UpdateMachine }, ...anyScope('MACHINERY_MACHINE_MANAGE') },
      async (req) =>
        machineService.updateDraft(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as never,
        ),
    );
    app.post(
      '/machines/:id/repin-category',
      { schema: { body: VersionBody }, ...anyScope('MACHINERY_MACHINE_MANAGE') },
      async (req) =>
        machineService.repinCategory(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as never,
        ),
    );

    // ---------------- Submission / review ----------------
    app.post(
      '/machines/:id/submit',
      { schema: { body: VersionBody }, ...anyScope('MACHINERY_MACHINE_MANAGE') },
      async (req) =>
        machineService.submit(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as never,
        ),
    );
    app.post(
      '/machines/:id/resubmit',
      { schema: { body: VersionBody }, ...anyScope('MACHINERY_MACHINE_MANAGE') },
      async (req) =>
        machineService.resubmit(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as never,
        ),
    );
    app.post(
      '/machines/:id/review-start',
      { schema: { body: VersionBody }, ...anyScope('MACHINERY_MACHINE_REVIEW') },
      async (req) =>
        machineService.startReview(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as never,
        ),
    );
    app.post(
      '/machines/:id/return',
      { schema: { body: ReturnBody }, ...anyScope('MACHINERY_MACHINE_REVIEW') },
      async (req) =>
        machineService.returnMachine(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as never,
        ),
    );
    app.post(
      '/machines/:id/accept',
      { schema: { body: AcceptBody }, ...anyScope('MACHINERY_MACHINE_REVIEW') },
      async (req) =>
        machineService.acceptMachine(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as never,
        ),
    );
    app.post(
      '/machines/:id/cancel',
      { schema: { body: CancelBody }, ...anyScope('MACHINERY_MACHINE_MANAGE') },
      async (req) =>
        machineService.cancelMachine(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as never,
        ),
    );
    app.post(
      '/machines/:id/register-state',
      { schema: { body: RegisterStateBody }, ...anyScope('MACHINERY_MACHINE_MANAGE') },
      async (req) =>
        machineService.setRegisterState(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as never,
        ),
    );

    // ---------------- Photos / documents ----------------
    app.post(
      '/machines/:id/photos',
      { schema: { body: AttachPhotoBody }, ...anyScope('MACHINERY_MACHINE_MANAGE') },
      async (req, reply) => {
        const out = await machineService.attachPhoto(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as never,
        );
        return reply.code(201).send(out);
      },
    );
    app.delete(
      '/machines/:id/photos/:photoId',
      { ...anyScope('MACHINERY_MACHINE_MANAGE') },
      async (req) => {
        const p = req.params as { id: string; photoId: string };
        await machineService.removePhoto(actorOf(req), companyIdOf(req), p.id, p.photoId);
        return { removed: true };
      },
    );
    app.post(
      '/machines/:id/photos/:photoId/primary',
      { ...anyScope('MACHINERY_MACHINE_MANAGE') },
      async (req) => {
        const p = req.params as { id: string; photoId: string };
        await machineService.setPrimaryPhoto(actorOf(req), companyIdOf(req), p.id, p.photoId);
        return { primary: p.photoId };
      },
    );
    app.post(
      '/machines/:id/documents',
      { schema: { body: AttachDocumentBody }, ...anyScope('MACHINERY_MACHINE_MANAGE') },
      async (req, reply) => {
        const out = await machineService.attachDocument(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as never,
        );
        return reply.code(201).send(out);
      },
    );
    app.post(
      '/machines/:id/documents/:docId/verify',
      { schema: { body: VerifyDocumentBody }, ...anyScope('MACHINERY_MACHINE_REVIEW') },
      async (req) => {
        const p = req.params as { id: string; docId: string };
        await machineService.verifyDocument(
          actorOf(req),
          companyIdOf(req),
          p.id,
          p.docId,
          req.body as never,
        );
        return { verificationStatus: 'VERIFIED' };
      },
    );
    app.post(
      '/machines/:id/documents/:docId/reject',
      { schema: { body: RejectDocumentBody }, ...anyScope('MACHINERY_MACHINE_REVIEW') },
      async (req) => {
        const p = req.params as { id: string; docId: string };
        await machineService.rejectDocument(
          actorOf(req),
          companyIdOf(req),
          p.id,
          p.docId,
          req.body as never,
        );
        return { verificationStatus: 'REJECTED' };
      },
    );

    // ---------------- History ----------------
    app.get('/machines/:id/submissions', { ...anyScope('MACHINERY_MACHINE_READ') }, async (req) =>
      machineService.listSubmissions(
        actorOf(req),
        companyIdOf(req),
        (req.params as { id: string }).id,
      ),
    );
    app.get(
      '/machines/:id/events',
      { schema: { querystring: EventsQuery }, ...anyScope('MACHINERY_MACHINE_READ') },
      async (req) => {
        const q = req.query as { limit?: number };
        return machineService.listEvents(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          q.limit ?? 100,
        );
      },
    );

    // ---------------- QR ----------------
    app.post('/machines/:id/qr', { ...anyScope('MACHINERY_MACHINE_MANAGE') }, async (req) =>
      machineService.issueQr(actorOf(req), companyIdOf(req), (req.params as { id: string }).id),
    );
    app.post(
      '/machines/:id/qr/reissue',
      { schema: { body: ReissueQrBody }, ...anyScope('MACHINERY_MACHINE_MANAGE') },
      async (req) =>
        machineService.reissueQr(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as never,
        ),
    );
    app.post(
      '/machines/:id/qr/revoke',
      { schema: { body: RevokeQrBody }, ...anyScope('MACHINERY_MACHINE_MANAGE') },
      async (req) =>
        machineService.revokeQr(
          actorOf(req),
          companyIdOf(req),
          (req.params as { id: string }).id,
          req.body as never,
        ),
    );
    app.get('/machines/:id/qr/print', { ...anyScope('MACHINERY_MACHINE_READ') }, async (req) =>
      machineService.getPrintData(
        actorOf(req),
        companyIdOf(req),
        (req.params as { id: string }).id,
      ),
    );
  };
}
