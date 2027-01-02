// Machine fuel consumption (F3) — observations, external fills, consumption
// cycles with supersession provenance, reviews, and aggregation.
//
// Isolation note: this module intentionally carries its own copies of the
// small infrastructure helpers (idempotent replay, outbox, document scope
// validation, litre decimal discipline) instead of reaching into the F1/F2
// posting service. The helpers are stable, pure infrastructure; duplicating
// them keeps the F1/F2 posting core byte-stable while consumption logic
// evolves independently. The ledger/stock posting core itself is NOT
// duplicated — external fills never touch stock by construction.

import { PrismaClient, Prisma } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import { AppError, ForbiddenError } from '../../../common/errors/app-error.js';
import { auditEntry } from '../../organization/service.js';
import { SYSTEM_PRINCIPAL_ID } from '../../setup/bootstrap.js';
import type { ActorContext } from '../../organization/types.js';
import { enqueueFuelRecompute } from './recompute-worker.js';
import { runFuelTx } from './tx-retry.js';
import {
  DIESEL_COMPATIBLE_ENERGY_TYPES,
  ERR2,
  EVT_FUEL_CONSUMPTION_COMPUTED,
  EVT_FUEL_CONSUMPTION_VARIANCE_FLAGGED,
  EVT_FUEL_EXTERNAL_FILL_RECORDED,
  FILL_LEVEL_METHODS,
  OP_FUEL_CONSUMPTION_RECORD,
  OP_FUEL_CONSUMPTION_REVIEW,
  OP_FUEL_ISSUE_RECORD,
  OP_FUEL_LEDGER_VIEW,
  OP_FUEL_CONSUMPTION_REPORT_VIEW,
  OP_FUEL_LEVEL_RECORD,
  PERM_FUEL_MANAGE,
  PERM_FUEL_READ,
} from './types.js';

type Decimal = Prisma.Decimal;
const Decimal = Prisma.Decimal;
type Tx = Prisma.TransactionClient;
interface OpsService {
  assertOperationAtDepartment: (
    actor: ActorContext,
    companyId: string,
    departmentId: string,
    opKey: string,
  ) => Promise<void>;
  resolveReadableScopes: (
    principalId: string,
    permissionKey: string,
    companyId: string,
  ) => Promise<{
    companyWide: boolean;
    headOfficeIds: string[];
    projectIds: string[];
    siteIds: string[];
  } | null>;
}

function dec(v: number | string | Decimal): Decimal {
  return v instanceof Decimal ? v : new Decimal(v);
}

/** Exact litre validation shared with the posting core: >3 fractional digits
 *  rejected, never rounded. */
function litre(value: unknown, field: string, opts: { allowZero?: boolean } = {}): Decimal {
  if (typeof value !== 'number' && typeof value !== 'string') {
    throw new AppError(
      422,
      'MACHINE_FUEL_PRECISION_UNSUPPORTED',
      `${field}: litres must be a number or decimal string`,
    );
  }
  const d = new Decimal(value);
  if (!d.isFinite() || d.decimalPlaces() > 3) {
    throw new AppError(
      422,
      'MACHINE_FUEL_PRECISION_UNSUPPORTED',
      `${field}: at most 3 decimal places are supported`,
    );
  }
  if (d.isNegative() || (!opts.allowZero && d.isZero())) {
    throw new AppError(
      422,
      'MACHINE_FUEL_QUANTITY_INVALID',
      `${field}: must be ${opts.allowZero ? 'zero or positive' : 'positive'}`,
    );
  }
  return d;
}

function stableStringify(v: unknown): string {
  if (v === undefined) return 'null';
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  const keys = Object.keys(v).sort();
  return (
    '{' +
    keys
      .map((k) => JSON.stringify(k) + ':' + stableStringify((v as Record<string, unknown>)[k]))
      .join(',') +
    '}'
  );
}

const TX_OPTS = {
  isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
  maxWait: 10_000,
  timeout: 20_000,
};

interface MachineRow {
  id: string;
  code: string;
  departmentId: string;
  siteId: string;
  projectId: string;
  energyType: string | null;
  tankCapacityLitres: Decimal | null;
  hasHourMeter: boolean;
}

export class MachineFuelConsumptionService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly ops: OpsService,
  ) {}

  // ------------------------------------------------------------------
  // Infrastructure (see isolation note above)
  // ------------------------------------------------------------------

  private async requireEmployee(actor: ActorContext, companyId: string) {
    const emp = await this.prisma.employee.findFirst({
      where: { companyId, principalId: actor.actorId, status: 'ACTIVE' },
      select: { id: true },
    });
    if (emp === null) {
      throw new ForbiddenError(
        'MACHINE_FUEL_EMPLOYEE_INVALID',
        'an active employee record is required for fuel operations',
      );
    }
    return emp;
  }

  private async headOfficeOf(companyId: string, projectId: string): Promise<string | null> {
    const p = await this.prisma.project.findFirst({
      where: { id: projectId, companyId },
      select: { headOfficeId: true },
    });
    return p?.headOfficeId ?? null;
  }

  private async assertApiSiteScope(
    actor: ActorContext,
    companyId: string,
    chain: { id: string; projectId: string; headOfficeId: string | null },
    permissionKey: string,
  ): Promise<void> {
    const scopes = await this.ops.resolveReadableScopes(actor.actorId, permissionKey, companyId);
    const covers =
      scopes !== null &&
      (scopes.companyWide ||
        scopes.siteIds.includes(chain.id) ||
        scopes.projectIds.includes(chain.projectId) ||
        (chain.headOfficeId !== null && scopes.headOfficeIds.includes(chain.headOfficeId)));
    if (!covers) {
      throw new ForbiddenError(
        'MACHINE_FUEL_SCOPE_DENIED',
        'the caller’s fuel permission scope does not cover this site',
      );
    }
  }

  /** Machine-scoped composite authority: active employment + API scope
   *  covering the machine's site + the operation effective at the machine's
   *  responsible machinery department. */
  private async assertMachineAuthority(
    actor: ActorContext,
    companyId: string,
    machine: MachineRow,
    opKey: string,
    permissionKey: string,
  ): Promise<void> {
    await this.requireEmployee(actor, companyId);
    await this.assertApiSiteScope(
      actor,
      companyId,
      {
        id: machine.siteId,
        projectId: machine.projectId,
        headOfficeId: await this.headOfficeOf(companyId, machine.projectId),
      },
      permissionKey,
    );
    await this.ops.assertOperationAtDepartment(actor, companyId, machine.departmentId, opKey);
  }

  private async loadMachine(companyId: string, machineId: string): Promise<MachineRow> {
    const m = await this.prisma.machine.findFirst({
      where: { id: machineId, companyId },
      select: {
        id: true,
        code: true,
        departmentId: true,
        siteId: true,
        projectId: true,
        energyType: true,
        tankCapacityLitres: true,
        hasHourMeter: true,
      },
    });
    if (m === null)
      throw new AppError(404, ERR2.MACHINE_NOT_FOUND, 'machine not found in this company');
    return m as MachineRow;
  }

  private assertDieselCompatible(machine: MachineRow): void {
    if (
      machine.energyType === null ||
      !(DIESEL_COMPATIBLE_ENERGY_TYPES as readonly string[]).includes(machine.energyType)
    ) {
      throw new AppError(
        422,
        ERR2.MACHINE_INCOMPATIBLE,
        `machine ${machine.code} is not diesel-compatible (energyType ${machine.energyType ?? 'unset'})`,
      );
    }
  }

  private async validateDocuments(
    tx: Tx,
    companyId: string,
    chain: { id: string; projectId: string; headOfficeId: string | null },
    documentIds: string[],
  ): Promise<void> {
    if (documentIds.length === 0) return;
    const unique = [...new Set(documentIds)];
    const docs = await tx.document.findMany({
      where: { companyId, id: { in: unique } },
      select: {
        id: true,
        status: true,
        scopeType: true,
        headOfficeId: true,
        projectId: true,
        siteId: true,
      },
    });
    const byId = new Map(docs.map((d) => [d.id, d]));
    const problems: string[] = [];
    for (const id of unique) {
      const d = byId.get(id);
      if (d === undefined) {
        problems.push(`${id}: unknown document`);
        continue;
      }
      if (d.status !== 'AVAILABLE') {
        problems.push(`${id}: not available for linking (${d.status})`);
        continue;
      }
      const covers =
        d.scopeType === 'COMPANY' ||
        (d.scopeType === 'SITE' && d.siteId === chain.id) ||
        (d.scopeType === 'PROJECT' && d.projectId === chain.projectId) ||
        (d.scopeType === 'HEAD_OFFICE' && d.headOfficeId === chain.headOfficeId);
      if (!covers) problems.push(`${id}: document scope does not cover the machine site`);
    }
    if (problems.length > 0) {
      throw new AppError(
        422,
        'MACHINE_FUEL_DOCUMENT_INVALID',
        `evidence validation failed: ${problems.join('; ')}`,
      );
    }
  }

  private async emitOutbox(
    tx: Tx,
    args: {
      companyId: string;
      eventType: string;
      aggregateType: string;
      aggregateId: string;
      eventKey: string;
      payload: Record<string, unknown>;
    },
  ): Promise<void> {
    await tx.outboxEvent.createMany({
      data: [
        {
          companyId: args.companyId,
          eventType: args.eventType,
          aggregateType: args.aggregateType,
          aggregateId: args.aggregateId,
          eventKey: args.eventKey,
          payload: args.payload as never,
        },
      ],
      skipDuplicates: true,
    });
  }

  private fingerprintPayload(op: string, input: Record<string, unknown>): string {
    const clone: Record<string, unknown> = { ...input };
    delete clone.expectedVersion;
    delete clone.idempotencyKey;
    return createHash('sha256')
      .update(`${op}:${stableStringify(clone)}`)
      .digest('hex');
  }

  private async checkReplay(
    tx: Tx,
    companyId: string,
    op: string,
    key: string | undefined,
    fingerprint: string,
  ): Promise<{ entityId: string } | null> {
    if (key === undefined) return null;
    const rec = await tx.machineFuelIdempotencyRecord.findUnique({
      where: { companyId_action_idempotencyKey: { companyId, action: op, idempotencyKey: key } },
    });
    if (rec === null) return null;
    if (rec.fingerprint !== fingerprint) {
      throw new AppError(
        409,
        'MACHINE_FUEL_IDEMPOTENCY_CONFLICT',
        'this idempotency key was already used with a different payload',
      );
    }
    return { entityId: rec.entityId };
  }

  private async recordReceipt(
    tx: Tx,
    companyId: string,
    op: string,
    key: string | undefined,
    fingerprint: string,
    entityType: string,
    entityId: string,
    actorId: string,
  ): Promise<void> {
    if (key === undefined) return;
    await tx.machineFuelIdempotencyRecord.createMany({
      data: [
        {
          companyId,
          action: op,
          idempotencyKey: key,
          fingerprint,
          entityType,
          entityId,
          actorPrincipalId: actorId,
        },
      ],
      skipDuplicates: true,
    });
  }

  // ==================================================================
  // LEVEL OBSERVATIONS — independent measured records.
  // ==================================================================

  async recordObservation(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    input: {
      method: string;
      quantityLitres?: number;
      percentVisual?: number;
      observedAt: string;
      hourMeterReading?: number;
      photoDocumentId?: string;
      evidenceDocumentIds?: string[];
      notes?: string;
      authorEmployeeId?: string;
      idempotencyKey?: string;
    },
  ) {
    const machine = await this.loadMachine(companyId, machineId);
    this.assertDieselCompatible(machine);
    await this.assertMachineAuthority(
      actor,
      companyId,
      machine,
      OP_FUEL_LEVEL_RECORD,
      PERM_FUEL_MANAGE,
    );
    if (!(FILL_LEVEL_METHODS as readonly string[]).includes(input.method)) {
      throw new AppError(
        422,
        ERR2.LEVEL_INVALID,
        `method must be one of ${FILL_LEVEL_METHODS.join('|')}`,
      );
    }
    const isLitre = input.method === 'MEASURED_LITRES' || input.method === 'GAUGE_LITRES';
    if (isLitre && input.quantityLitres === undefined) {
      throw new AppError(422, ERR2.LEVEL_INVALID, `${input.method} requires quantityLitres`);
    }
    if (input.method === 'VISUAL_PERCENT' && input.percentVisual === undefined) {
      throw new AppError(422, ERR2.LEVEL_INVALID, 'VISUAL_PERCENT requires percentVisual');
    }
    const qty =
      input.quantityLitres !== undefined
        ? litre(input.quantityLitres, 'quantityLitres', { allowZero: true })
        : null;
    if (
      qty !== null &&
      machine.tankCapacityLitres !== null &&
      qty.gt(dec(machine.tankCapacityLitres))
    ) {
      throw new AppError(
        422,
        ERR2.TANK_CAPACITY_EXCEEDED,
        `observed ${qty.toFixed(3)} L exceeds the machine's tank capacity ${dec(machine.tankCapacityLitres).toFixed(3)} L`,
      );
    }
    const fp = this.fingerprintPayload('observation.record', { machineId, ...input });
    return runFuelTx(
      this.prisma,
      async (tx) => {
        const replay = await this.checkReplay(
          tx,
          companyId,
          'observation.record',
          input.idempotencyKey,
          fp,
        );
        if (replay !== null) {
          return {
            observation: await tx.machineFuelLevelObservation.findFirst({
              where: { id: replay.entityId, companyId },
            }),
            replayed: true,
          };
        }
        const chain = {
          id: machine.siteId,
          projectId: machine.projectId,
          headOfficeId: await this.headOfficeOf(companyId, machine.projectId),
        };
        const docIds = [
          ...(input.photoDocumentId !== undefined ? [input.photoDocumentId] : []),
          ...(input.evidenceDocumentIds ?? []),
        ];
        await this.validateDocuments(tx, companyId, chain, docIds);
        const emp = await this.requireEmployee(actor, companyId);
        const observation = await tx.machineFuelLevelObservation.create({
          data: {
            companyId,
            machineId,
            projectId: machine.projectId,
            siteId: machine.siteId,
            observedAt: new Date(input.observedAt),
            method: input.method,
            quantityLitres: qty as never,
            percentVisual:
              input.percentVisual !== undefined
                ? (new Decimal(input.percentVisual) as never)
                : null,
            hourMeterReading:
              input.hourMeterReading !== undefined
                ? (new Decimal(input.hourMeterReading) as never)
                : null,
            photoDocumentId: input.photoDocumentId ?? null,
            evidenceDocumentIds: input.evidenceDocumentIds ?? [],
            sourceKind: 'INDEPENDENT',
            notes: input.notes ?? null,
            recordedByPrincipalId: actor.actorId,
            authorEmployeeId: input.authorEmployeeId ?? emp.id,
          },
        });
        await tx.auditLog.create({
          data: auditEntry(actor, {
            companyId,
            action: 'MACHINE_FUEL_LEVEL_OBSERVED',
            entityType: 'MACHINE_FUEL_LEVEL_OBSERVATION',
            entityId: observation.id,
            metadata: {
              machineCode: machine.code,
              method: input.method,
              quantityLitres: qty?.toFixed(3) ?? null,
            },
          }) as never,
        });
        await this.recordReceipt(
          tx,
          companyId,
          'observation.record',
          input.idempotencyKey,
          fp,
          'LEVEL_OBSERVATION',
          observation.id,
          actor.actorId,
        );
        // Durable recalculation intent — same transaction as the evidence.
        await enqueueFuelRecompute(tx, companyId, machineId, new Date(input.observedAt));
        return { observation, replayed: false };
      },
      TX_OPTS,
    );
  }

  async listObservations(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    filter: {
      from?: string | undefined;
      to?: string | undefined;
      cursor?: string | undefined;
      limit?: number | undefined;
    },
  ) {
    const machine = await this.loadMachine(companyId, machineId);
    await this.assertMachineAuthority(
      actor,
      companyId,
      machine,
      OP_FUEL_LEDGER_VIEW,
      PERM_FUEL_READ,
    );
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    const where: Record<string, unknown> = { companyId, machineId };
    if (filter.from !== undefined)
      where.observedAt = { ...(where.observedAt as object), gte: new Date(filter.from) };
    if (filter.to !== undefined)
      where.observedAt = { ...(where.observedAt as object), lte: new Date(filter.to) };
    const rows = await this.prisma.machineFuelLevelObservation.findMany({
      where: where as never,
      orderBy: [{ observedAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(filter.cursor !== undefined ? { cursor: { id: filter.cursor }, skip: 1 } : {}),
    });
    const page = rows.slice(0, limit);
    return {
      items: page,
      nextCursor: rows.length > limit ? (page[page.length - 1]?.id ?? null) : null,
    };
  }

  // ==================================================================
  // EXTERNAL FILLS — vendor/supplier refuelling. Never any stock movement:
  // there is deliberately no path from this module to the ledger.
  // ==================================================================

  async recordExternalFill(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    input: {
      sourceType: 'EXTERNAL_VENDOR' | 'SUPPLIER';
      quantityLitres: number;
      dispensedAt: string;
      externalVendorText?: string;
      externalReferenceText?: string;
      recipientEmployeeId?: string;
      recipientNameText?: string;
      operatorEmployeeId?: string;
      hourMeterReading?: number;
      hourMeterPhotoDocumentId?: string;
      preFillLevel?: Record<string, unknown>;
      postFillLevel?: Record<string, unknown>;
      fullTankIndicator?: boolean;
      fullTankEvidenceDocumentId?: string;
      photoDocumentIds?: string[];
      workLocationText?: string;
      remarks?: string;
      idempotencyKey?: string;
    },
  ) {
    const machine = await this.loadMachine(companyId, machineId);
    this.assertDieselCompatible(machine);
    await this.assertMachineAuthority(
      actor,
      companyId,
      machine,
      OP_FUEL_ISSUE_RECORD,
      PERM_FUEL_MANAGE,
    );
    const qty = litre(input.quantityLitres, 'quantityLitres');
    if (
      input.sourceType === 'EXTERNAL_VENDOR' &&
      (input.externalVendorText === undefined || input.externalVendorText.trim().length < 2)
    ) {
      throw new AppError(
        422,
        ERR2.EXTERNAL_FILL_INVALID,
        'an external-vendor fill requires externalVendorText naming the supplier',
      );
    }
    if (input.fullTankIndicator === true && input.fullTankEvidenceDocumentId === undefined) {
      throw new AppError(
        422,
        ERR2.LEVEL_INVALID,
        'a full-tank claim requires evidence (fullTankEvidenceDocumentId)',
      );
    }
    for (const [field, level] of [
      ['preFillLevel', input.preFillLevel],
      ['postFillLevel', input.postFillLevel],
    ] as const) {
      if (level !== undefined) this.validateLevelLitres(level, field, machine);
    }
    const fp = this.fingerprintPayload('externalfill.record', { machineId, ...input });
    const result = await runFuelTx(
      this.prisma,
      async (tx) => {
        const replay = await this.checkReplay(
          tx,
          companyId,
          'externalfill.record',
          input.idempotencyKey,
          fp,
        );
        if (replay !== null) {
          return {
            fill: await tx.machineFuelFill.findFirst({ where: { id: replay.entityId, companyId } }),
            replayed: true,
          };
        }
        const chain = {
          id: machine.siteId,
          projectId: machine.projectId,
          headOfficeId: await this.headOfficeOf(companyId, machine.projectId),
        };
        const docIds = [
          ...(input.hourMeterPhotoDocumentId !== undefined ? [input.hourMeterPhotoDocumentId] : []),
          ...(input.fullTankEvidenceDocumentId !== undefined
            ? [input.fullTankEvidenceDocumentId]
            : []),
          ...(input.photoDocumentIds ?? []),
        ];
        await this.validateDocuments(tx, companyId, chain, docIds);
        const contentHash = createHash('sha256')
          .update(
            JSON.stringify({
              machineId,
              qty: qty.toFixed(3),
              dispensedAt: input.dispensedAt,
              sourceType: input.sourceType,
            }),
          )
          .digest('hex');
        const fill = await tx.machineFuelFill.create({
          data: {
            companyId,
            machineId,
            issueId: null,
            storageId: null,
            projectId: machine.projectId,
            siteId: machine.siteId,
            sourceType: input.sourceType,
            externalVendorText: input.externalVendorText ?? null,
            externalReferenceText: input.externalReferenceText ?? null,
            quantityLitres: qty as never,
            dispensedAt: new Date(input.dispensedAt),
            recipientEmployeeId: input.recipientEmployeeId ?? null,
            recipientNameText: input.recipientNameText ?? null,
            operatorEmployeeId: input.operatorEmployeeId ?? null,
            hourMeterReading:
              input.hourMeterReading !== undefined
                ? (new Decimal(input.hourMeterReading) as never)
                : null,
            hourMeterPhotoDocumentId: input.hourMeterPhotoDocumentId ?? null,
            preFillLevelJson: (input.preFillLevel ?? null) as never,
            postFillLevelJson: (input.postFillLevel ?? null) as never,
            fullTankIndicator: input.fullTankIndicator ?? false,
            fullTankEvidenceDocumentId: input.fullTankEvidenceDocumentId ?? null,
            photoDocumentIds: input.photoDocumentIds ?? [],
            workLocationText: input.workLocationText ?? null,
            remarks: input.remarks ?? null,
            contentHash,
          },
        });
        // Litre-method levels become observation endpoints automatically.
        for (const [kind, level] of [
          ['FILL_PRE', input.preFillLevel],
          ['FILL_POST', input.postFillLevel],
        ] as const) {
          if (level !== undefined) {
            await this.createFillObservation(
              tx,
              companyId,
              machine,
              fill.id,
              kind,
              level,
              new Date(input.dispensedAt),
              actor.actorId,
              input.hourMeterReading,
            );
          }
        }
        await tx.auditLog.create({
          data: auditEntry(actor, {
            companyId,
            action: 'MACHINE_FUEL_EXTERNAL_FILL_RECORDED',
            entityType: 'MACHINE_FUEL_FILL',
            entityId: fill.id,
            metadata: {
              machineCode: machine.code,
              sourceType: input.sourceType,
              quantityLitres: qty.toFixed(3),
              vendor: input.externalVendorText ?? null,
            },
          }) as never,
        });
        const recipients = await this.machineDeptRecipients(
          tx,
          companyId,
          machine.departmentId,
          actor.actorId,
        );
        await this.emitOutbox(tx, {
          companyId,
          eventType: EVT_FUEL_EXTERNAL_FILL_RECORDED,
          aggregateType: 'MACHINE_FUEL_FILL',
          aggregateId: fill.id,
          eventKey: `fuel-external-fill:${fill.id}:recorded`,
          payload: {
            recipientPrincipalIds: recipients,
            summary: {
              machineCode: machine.code,
              sourceType: input.sourceType,
              quantityLitres: qty.toFixed(3),
            },
          },
        });
        await this.recordReceipt(
          tx,
          companyId,
          'externalfill.record',
          input.idempotencyKey,
          fp,
          'FILL',
          fill.id,
          actor.actorId,
        );
        // Durable recalculation intent — same transaction as the evidence.
        await enqueueFuelRecompute(tx, companyId, machineId, new Date(input.dispensedAt));
        return { fill, replayed: false };
      },
      TX_OPTS,
    );
    return result;
  }

  private validateLevelLitres(
    level: Record<string, unknown>,
    field: string,
    machine: MachineRow,
  ): void {
    const method = level.method;
    if (typeof method !== 'string' || !(FILL_LEVEL_METHODS as readonly string[]).includes(method)) {
      throw new AppError(
        422,
        ERR2.LEVEL_INVALID,
        `${field}.method must be one of ${FILL_LEVEL_METHODS.join('|')}`,
      );
    }
    if (
      (method === 'MEASURED_LITRES' || method === 'GAUGE_LITRES') &&
      level.quantityLitres !== undefined
    ) {
      const q = litre(level.quantityLitres, `${field}.quantityLitres`, { allowZero: true });
      if (machine.tankCapacityLitres !== null && q.gt(dec(machine.tankCapacityLitres))) {
        throw new AppError(
          422,
          ERR2.TANK_CAPACITY_EXCEEDED,
          `${field}: ${q.toFixed(3)} L exceeds tank capacity`,
        );
      }
    }
  }

  private async createFillObservation(
    tx: Tx,
    companyId: string,
    machine: MachineRow,
    fillId: string,
    sourceKind: string,
    level: Record<string, unknown>,
    observedAt: Date,
    principalId: string,
    hourMeterReading: number | undefined,
  ): Promise<void> {
    const method = level.method as string;
    if (method !== 'MEASURED_LITRES' && method !== 'GAUGE_LITRES') return;
    await tx.machineFuelLevelObservation.create({
      data: {
        companyId,
        machineId: machine.id,
        projectId: machine.projectId,
        siteId: machine.siteId,
        observedAt,
        method,
        quantityLitres: new Decimal(level.quantityLitres as never) as never,
        hourMeterReading:
          hourMeterReading !== undefined ? (new Decimal(hourMeterReading) as never) : null,
        photoDocumentId: (level.photoDocumentId as string | undefined) ?? null,
        sourceKind,
        fillId,
        recordedByPrincipalId: principalId,
      },
    });
  }

  private async machineDeptRecipients(
    tx: Tx,
    companyId: string,
    departmentId: string,
    excludePrincipalId: string,
  ): Promise<string[]> {
    const now = new Date();
    const members = await tx.departmentMembership.findMany({
      where: {
        companyId,
        departmentId,
        startedAt: { lte: now },
        OR: [{ endedAt: null }, { endedAt: { gt: now } }],
        employee: {
          status: 'ACTIVE',
          ...(excludePrincipalId !== '' ? { principalId: { not: excludePrincipalId } } : {}),
        },
      },
      select: { employee: { select: { principalId: true } } },
      take: 50,
    });
    return members.map((m) => m.employee.principalId).filter((x): x is string => x !== null);
  }

  // ==================================================================
  // CONSUMPTION CYCLES — the computation engine.
  //
  //   MEASURED_BALANCE: consumption = O + Added(W) − C − RemovedMeasured(W)
  //   FULL_TO_FULL:     consumption = Σ Added((f1, f2]) − Σ RemovedMeasured(W)
  //   ESTIMATED_OBSERVATION: same maths as measured balance but the row is
  //     always labelled with the caller's uncertaintyLabel; non-litre
  //     endpoints yield no litre consumption at all.
  //
  // Rows are immutable. Recomputation (late evidence inside a window) writes
  // a new revision in the same chain and supersedes the old row — never edits.
  // ==================================================================

  /** Deterministic chain key: same machine + method + endpoints always land
   *  in one revision chain, so recomputation and user re-computation unify. */
  private chainKeyOf(
    machineId: string,
    method: string,
    openingKey: string,
    closingKey: string,
  ): string {
    const hex = createHash('sha256')
      .update(`${machineId}:${method}:${openingKey}:${closingKey}`)
      .digest('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  }

  async computeCycle(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    input: {
      method: 'MEASURED_BALANCE' | 'FULL_TO_FULL' | 'ESTIMATED_OBSERVATION';
      openingObservationId?: string;
      closingObservationId?: string;
      openingFillId?: string;
      closingFillId?: string;
      uncertaintyLabel?: string;
      idempotencyKey?: string;
    },
  ) {
    const machine = await this.loadMachine(companyId, machineId);
    this.assertDieselCompatible(machine);
    await this.assertMachineAuthority(
      actor,
      companyId,
      machine,
      OP_FUEL_CONSUMPTION_RECORD,
      PERM_FUEL_MANAGE,
    );
    const fp = this.fingerprintPayload('cycle.compute', { machineId, ...input });
    return runFuelTx(
      this.prisma,
      async (tx) => {
        const replay = await this.checkReplay(
          tx,
          companyId,
          'cycle.compute',
          input.idempotencyKey,
          fp,
        );
        if (replay !== null) {
          return {
            cycle: await tx.machineFuelConsumptionCycle.findFirst({
              where: { id: replay.entityId, companyId },
            }),
            replayed: true,
          };
        }
        const cycle = await this.computeCycleInTx(tx, companyId, machine, input, actor.actorId);
        await this.recordReceipt(
          tx,
          companyId,
          'cycle.compute',
          input.idempotencyKey,
          fp,
          'CONSUMPTION_CYCLE',
          cycle.id,
          actor.actorId,
        );
        return { cycle, replayed: false };
      },
      TX_OPTS,
    );
  }

  /** The shared computation core — used by the manual endpoint AND the
   *  system recomputation hook. Always writes a new revision in the chain. */
  private async computeCycleInTx(
    tx: Tx,
    companyId: string,
    machine: MachineRow,
    input: {
      method: 'MEASURED_BALANCE' | 'FULL_TO_FULL' | 'ESTIMATED_OBSERVATION';
      openingObservationId?: string;
      closingObservationId?: string;
      openingFillId?: string;
      closingFillId?: string;
      uncertaintyLabel?: string;
    },
    computedByPrincipalId: string | null,
    opts?: { skipIfUnchanged?: boolean },
  ) {
    // ---- endpoint resolution + validation ----------------------------
    let startAt: Date;
    let endAt: Date;
    let openingLitres: Decimal | null = null;
    let closingLitres: Decimal | null = null;
    let openingKey: string;
    let closingKey: string;
    let endpointsLitre = true;
    if (input.method === 'FULL_TO_FULL') {
      if (input.openingFillId === undefined || input.closingFillId === undefined) {
        throw new AppError(
          422,
          ERR2.CYCLE_INPUT_INVALID,
          'FULL_TO_FULL requires openingFillId and closingFillId — consecutive confirmed full-tank fills',
        );
      }
      const fills = await tx.machineFuelFill.findMany({
        where: {
          companyId,
          machineId: machine.id,
          id: { in: [input.openingFillId, input.closingFillId] },
        },
      });
      const opening = fills.find((f) => f.id === input.openingFillId) ?? null;
      const closing = fills.find((f) => f.id === input.closingFillId) ?? null;
      if (opening === null || closing === null) {
        throw new AppError(
          422,
          ERR2.CYCLE_INPUT_INVALID,
          'endpoint fills not found for this machine',
        );
      }
      for (const [label, f] of [
        ['opening', opening],
        ['closing', closing],
      ] as const) {
        if (!f.fullTankIndicator || f.fullTankEvidenceDocumentId === null) {
          throw new AppError(
            422,
            ERR2.CYCLE_INPUT_INVALID,
            `the ${label} endpoint is not an evidenced full-tank fill — partial fills cannot anchor a full-to-full cycle`,
          );
        }
      }
      if (closing.dispensedAt <= opening.dispensedAt) {
        throw new AppError(
          422,
          ERR2.CYCLE_INPUT_INVALID,
          'the closing fill must be later than the opening fill',
        );
      }
      // A reversed issue means the fill never physically happened.
      const endpointIssueIds = [opening.issueId, closing.issueId].filter(
        (x): x is string => x !== null,
      );
      if (endpointIssueIds.length > 0) {
        const reversedCount = await tx.machineFuelIssue.count({
          where: { companyId, id: { in: endpointIssueIds }, status: 'REVERSED' },
        });
        if (reversedCount > 0) {
          throw new AppError(
            422,
            ERR2.CYCLE_INPUT_INVALID,
            'an endpoint fill belongs to a reversed issue — it never physically happened',
          );
        }
      }
      startAt = opening.dispensedAt;
      endAt = closing.dispensedAt;
      openingKey = `fill:${opening.id}`;
      closingKey = `fill:${closing.id}`;
    } else {
      if (input.openingObservationId === undefined || input.closingObservationId === undefined) {
        throw new AppError(
          422,
          ERR2.CYCLE_INPUT_INVALID,
          `${input.method} requires openingObservationId and closingObservationId`,
        );
      }
      const obs = await tx.machineFuelLevelObservation.findMany({
        where: {
          companyId,
          machineId: machine.id,
          id: { in: [input.openingObservationId, input.closingObservationId] },
        },
      });
      const opening = obs.find((o) => o.id === input.openingObservationId) ?? null;
      const closing = obs.find((o) => o.id === input.closingObservationId) ?? null;
      if (opening === null || closing === null) {
        throw new AppError(
          422,
          ERR2.CYCLE_INPUT_INVALID,
          'endpoint observations not found for this machine',
        );
      }
      if (closing.observedAt <= opening.observedAt) {
        throw new AppError(
          422,
          ERR2.CYCLE_INPUT_INVALID,
          'the closing observation must be later than the opening observation',
        );
      }
      startAt = opening.observedAt;
      endAt = closing.observedAt;
      openingLitres = opening.quantityLitres;
      closingLitres = closing.quantityLitres;
      openingKey = `obs:${opening.id}`;
      closingKey = `obs:${closing.id}`;
      endpointsLitre =
        (opening.method === 'MEASURED_LITRES' || opening.method === 'GAUGE_LITRES') &&
        (closing.method === 'MEASURED_LITRES' || closing.method === 'GAUGE_LITRES') &&
        openingLitres !== null &&
        closingLitres !== null;
      if (
        input.method === 'ESTIMATED_OBSERVATION' &&
        (input.uncertaintyLabel === undefined || input.uncertaintyLabel.trim().length < 3)
      ) {
        throw new AppError(
          422,
          ERR2.CYCLE_INPUT_INVALID,
          'ESTIMATED_OBSERVATION requires an explicit uncertaintyLabel',
        );
      }
    }

    // ---- window inputs -------------------------------------------------
    // Additions: every fill into the machine in (start, end], excluding
    // reversed issues and OPENING-source rows (never double-counted).
    const windowFills = await tx.machineFuelFill.findMany({
      where: {
        companyId,
        machineId: machine.id,
        dispensedAt: { gt: startAt, lte: endAt },
        sourceType: { not: 'OPENING' },
      },
      select: {
        id: true,
        issueId: true,
        quantityLitres: true,
        sourceType: true,
        dispensedAt: true,
      },
    });
    const issueIds = [
      ...new Set(windowFills.map((f) => f.issueId).filter((x): x is string => x !== null)),
    ];
    const reversedIssues =
      issueIds.length === 0
        ? new Set<string>()
        : new Set(
            (
              await tx.machineFuelIssue.findMany({
                where: { companyId, id: { in: issueIds }, status: 'REVERSED' },
                select: { id: true },
              })
            ).map((i) => i.id),
          );
    const countedFills = windowFills.filter(
      (f) => f.issueId === null || !reversedIssues.has(f.issueId),
    );
    const added = countedFills.reduce((acc, f) => acc.plus(dec(f.quantityLitres)), new Decimal(0));

    // Measured non-engine removals: machine returns in the window. Never
    // classified as engine consumption.
    const windowReturns = await tx.machineFuelReturn.findMany({
      where: {
        companyId,
        machineId: machine.id,
        kind: 'MACHINE_RETURN',
        status: 'POSTED',
        measuredAt: { gt: startAt, lte: endAt },
      },
      select: { id: true, quantityLitres: true, measuredAt: true },
    });
    const removed = windowReturns.reduce(
      (acc, r) => acc.plus(dec(r.quantityLitres)),
      new Decimal(0),
    );

    // ---- consumption ---------------------------------------------------
    let consumption: Decimal | null = null;
    let unavailableReason: string | null = null;
    if (input.method === 'FULL_TO_FULL') {
      consumption = added.minus(removed);
    } else if (!endpointsLitre || openingLitres === null || closingLitres === null) {
      unavailableReason = 'NO_MEASURED_ENDPOINTS';
    } else {
      consumption = openingLitres.plus(added).minus(closingLitres).minus(removed);
    }
    if (consumption?.isNegative() === true) {
      // Physically impossible — the evidence contradicts itself. Report the
      // impossibility honestly instead of a negative burn rate.
      consumption = null;
      unavailableReason = 'IMPOSSIBLE_MEASUREMENT';
    }

    // ---- engine hours --------------------------------------------------
    const hoursResult = await this.computeEngineHours(tx, companyId, machine, startAt, endAt);
    const engineHours = hoursResult.hours;
    const engineHoursSource = hoursResult.source;
    if (unavailableReason === null && engineHours === null && consumption !== null) {
      unavailableReason = hoursResult.reason ?? 'NO_HOUR_METER_ENDPOINTS';
    }
    let litresPerHour: Decimal | null = null;
    if (consumption !== null && engineHours !== null) {
      if (engineHours.isZero()) {
        if (unavailableReason === null && consumption.gt(0))
          unavailableReason = 'DIVISION_BY_ZERO_HOURS';
      } else {
        litresPerHour = consumption.div(engineHours).toDecimalPlaces(3);
      }
    }

    // ---- provenance + immutable write ----------------------------------
    const inputsJson = {
      method: input.method,
      window: { startAt: startAt.toISOString(), endAt: endAt.toISOString() },
      endpoints: { openingKey, closingKey },
      fills: countedFills.map((f) => ({
        id: f.id,
        qty: dec(f.quantityLitres).toFixed(3),
        sourceType: f.sourceType,
        at: f.dispensedAt.toISOString(),
      })),
      excludedReversedFillIds: windowFills
        .filter((f) => !countedFills.includes(f))
        .map((f) => f.id),
      returns: windowReturns.map((r) => ({
        id: r.id,
        qty: dec(r.quantityLitres).toFixed(3),
        at: r.measuredAt.toISOString(),
      })),
      openingLitres: openingLitres?.toFixed(3) ?? null,
      closingLitres: closingLitres?.toFixed(3) ?? null,
      meterReadings: hoursResult.readings,
      stalls: hoursResult.stallCount,
      fallbackIntervals: hoursResult.fallbackIntervals ?? null,
    };
    const inputsHash = createHash('sha256').update(JSON.stringify(inputsJson)).digest('hex');
    const chainKey = this.chainKeyOf(machine.id, input.method, openingKey, closingKey);

    // Serialize revisions inside the chain: lock the current tip. The lock +
    // the (chainKey, revision) unique index are the version coordination —
    // a calculation on an older snapshot can never become the tip after a
    // newer one commits.
    const tips = await tx.$queryRaw<{ id: string; revision: number; inputsHash: string }[]>`
      SELECT "id", "revision", "inputsHash" FROM "MachineFuelConsumptionCycle"
      WHERE "chainKey" = ${chainKey}::uuid AND "companyId" = ${companyId}::uuid AND "supersededById" IS NULL
      ORDER BY "revision" DESC LIMIT 1 FOR UPDATE`;
    const tip = tips[0] ?? null;
    // System recompute only: when the recomputed inputs are identical to the
    // tip's, the evidence is already fully reflected — writing a revision
    // would be pure noise (and re-running a durable job must be a no-op).
    if (opts?.skipIfUnchanged === true && tip !== null && tip.inputsHash === inputsHash) {
      const existing = await tx.machineFuelConsumptionCycle.findFirst({
        where: { id: tip.id, companyId },
      });
      if (existing !== null) return existing;
    }
    const revision = tip === null ? 1 : tip.revision + 1;
    const id = randomUUID();
    const varianceFlag = hoursResult.stallCount >= 3;
    await tx.machineFuelConsumptionCycle.create({
      data: {
        id,
        companyId,
        machineId: machine.id,
        projectId: machine.projectId,
        siteId: machine.siteId,
        chainKey,
        revision,
        method: input.method,
        cycleStartAt: startAt,
        cycleEndAt: endAt,
        openingObservationId: input.openingObservationId ?? null,
        closingObservationId: input.closingObservationId ?? null,
        openingFillId: input.openingFillId ?? null,
        closingFillId: input.closingFillId ?? null,
        openingLitres: openingLitres as never,
        closingLitres: closingLitres as never,
        fuelAddedLitres: added as never,
        fuelRemovedMeasuredLitres: removed as never,
        consumptionLitres: consumption as never,
        engineHours: engineHours as never,
        engineHoursSource,
        litresPerHour: litresPerHour as never,
        unavailableReason,
        uncertaintyLabel: input.uncertaintyLabel ?? null,
        meterStallCount: hoursResult.stallCount,
        inputsHash,
        inputsJson: inputsJson as never,
        computedByPrincipalId,
        computedAt: new Date(),
        reviewStatus: varianceFlag ? 'VARIANCE_FLAGGED' : 'UNREVIEWED',
      },
    });
    if (tip !== null) {
      await tx.machineFuelConsumptionCycle.updateMany({
        where: { id: tip.id, companyId },
        data: { supersededById: id },
      });
    }
    const cycleRow = await tx.machineFuelConsumptionCycle.findFirst({ where: { id, companyId } });
    if (cycleRow === null)
      throw new AppError(
        500,
        'MACHINE_FUEL_INTERNAL',
        'consumption cycle write verification failed',
      );
    const cycle = cycleRow;
    await tx.auditLog.create({
      data: auditEntry(
        computedByPrincipalId === null
          ? { actorId: SYSTEM_PRINCIPAL_ID, actorType: 'SYSTEM' as const }
          : { actorId: computedByPrincipalId, actorType: 'USER' as const },
        {
          companyId,
          action: 'MACHINE_FUEL_CONSUMPTION_COMPUTED',
          entityType: 'MACHINE_FUEL_CONSUMPTION_CYCLE',
          entityId: id,
          metadata: {
            machineCode: machine.code,
            method: input.method,
            chainKey,
            revision,
            consumptionLitres: consumption?.toFixed(3) ?? null,
            litresPerHour: litresPerHour?.toFixed(3) ?? null,
            unavailableReason,
            inputsHash,
          },
        },
      ) as never,
    });
    const recipients = await this.machineDeptRecipients(
      tx,
      companyId,
      machine.departmentId,
      computedByPrincipalId ?? '',
    );
    await this.emitOutbox(tx, {
      companyId,
      eventType: varianceFlag
        ? EVT_FUEL_CONSUMPTION_VARIANCE_FLAGGED
        : EVT_FUEL_CONSUMPTION_COMPUTED,
      aggregateType: 'MACHINE_FUEL_CONSUMPTION_CYCLE',
      aggregateId: id,
      eventKey: `fuel-cycle:${id}:computed`,
      payload: {
        recipientPrincipalIds: recipients,
        summary: {
          machineCode: machine.code,
          method: input.method,
          consumptionLitres: consumption?.toFixed(3) ?? null,
          litresPerHour: litresPerHour?.toFixed(3) ?? null,
          unavailableReason: unavailableReason ?? '',
          varianceNote: varianceFlag
            ? 'repeated identical meter readings (stalls) — review requested, not an accusation'
            : '',
        },
      },
    });
    return cycle;
  }

  /** Engine hours over [startAt, endAt]: prefer the actual hour-meter
   *  difference; fall back to merged recorded work intervals only when the
   *  company enabled it. Never interpolates, never fabricates. */
  private async computeEngineHours(
    tx: Tx,
    companyId: string,
    machine: MachineRow,
    startAt: Date,
    endAt: Date,
  ): Promise<{
    hours: Decimal | null;
    source: string | null;
    reason: string | null;
    stallCount: number;
    readings: { at: string; value: string; source: string }[];
    fallbackIntervals?: { start: string; end: string }[];
  }> {
    // An approved meter reset inside the window splits time itself — hours
    // are never computed across it. The caller must use separate cycles.
    const resets = await tx.machineMeterResetException.findMany({
      where: {
        companyId,
        machineId: machine.id,
        meterType: 'HOUR_METER',
        status: 'APPROVED',
        decidedAt: { gt: startAt, lt: endAt },
      },
      select: { id: true },
      take: 1,
    });
    const readings: { at: Date; value: Decimal; source: string }[] = [];
    if (resets.length === 0) {
      const fillRows = await tx.machineFuelFill.findMany({
        where: {
          companyId,
          machineId: machine.id,
          dispensedAt: { gte: startAt, lte: endAt },
          hourMeterReading: { not: null },
        },
        select: { dispensedAt: true, hourMeterReading: true },
      });
      for (const r of fillRows) {
        if (r.hourMeterReading !== null)
          readings.push({ at: r.dispensedAt, value: dec(r.hourMeterReading), source: 'FILL' });
      }
      const obsRows = await tx.machineFuelLevelObservation.findMany({
        where: {
          companyId,
          machineId: machine.id,
          observedAt: { gte: startAt, lte: endAt },
          hourMeterReading: { not: null },
        },
        select: { observedAt: true, hourMeterReading: true },
      });
      for (const r of obsRows) {
        if (r.hourMeterReading !== null)
          readings.push({
            at: r.observedAt,
            value: dec(r.hourMeterReading),
            source: 'OBSERVATION',
          });
      }
      const reportRows = await tx.machineAllocationWorkReportRevision.findMany({
        where: {
          companyId,
          report: { machineId: machine.id },
          hourMeterReading: { not: null },
          observedAt: { gte: startAt, lte: endAt },
        },
        select: { observedAt: true, hourMeterReading: true },
      });
      for (const r of reportRows) {
        if (r.observedAt !== null && r.hourMeterReading !== null) {
          readings.push({
            at: r.observedAt,
            value: dec(r.hourMeterReading),
            source: 'WORK_REPORT',
          });
        }
      }
    }
    readings.sort((a, b) => a.at.getTime() - b.at.getTime());
    const readingsJson = readings.map((r) => ({
      at: r.at.toISOString(),
      value: r.value.toFixed(2),
      source: r.source,
    }));
    if (resets.length > 0) {
      return {
        hours: null,
        source: null,
        reason: 'METER_RESET_IN_WINDOW',
        stallCount: 0,
        readings: readingsJson,
      };
    }
    if (readings.length >= 2) {
      const [first, ...rest] = readings as [
        { at: Date; value: Decimal; source: string },
        ...{ at: Date; value: Decimal; source: string }[],
      ];
      let stallCount = 0;
      let regressed = false;
      let prev = first;
      for (const cur of rest) {
        const diff = cur.value.minus(prev.value);
        if (diff.isNegative()) regressed = true;
        if (diff.isZero()) stallCount += 1;
        prev = cur;
      }
      if (regressed) {
        return {
          hours: null,
          source: null,
          reason: 'METER_REGRESSION_UNEXPLAINED',
          stallCount,
          readings: readingsJson,
        };
      }
      const hours = prev.value.minus(first.value);
      return { hours, source: 'HOUR_METER', reason: null, stallCount, readings: readingsJson };
    }
    // Work-time fallback — only when the company enabled it, always labelled
    // as an estimate of elapsed work time, never proven engine hours.
    const settings = await tx.companyFuelSettings.findUnique({ where: { companyId } });
    if (settings?.consumptionHourFallbackEnabled !== true) {
      return {
        hours: null,
        source: null,
        reason: 'NO_HOUR_METER_ENDPOINTS',
        stallCount: 0,
        readings: readingsJson,
      };
    }
    const allocations = await tx.machineAllocation.findMany({
      where: {
        companyId,
        machineId: machine.id,
        workStartedAt: { not: null, lt: endAt },
        workFinishedAt: { not: null, gt: startAt },
        status: { notIn: ['CANCELLED', 'NO_SHOW'] },
      },
      select: { workStartedAt: true, workFinishedAt: true },
    });
    // Merge overlapping intervals — duplicate elapsed time is never
    // double-counted across overlapping allocations.
    const intervals = allocations
      .filter(
        (a): a is typeof a & { workStartedAt: Date; workFinishedAt: Date } =>
          a.workStartedAt !== null && a.workFinishedAt !== null,
      )
      .map((a) => ({
        start: a.workStartedAt < startAt ? startAt : a.workStartedAt,
        end: a.workFinishedAt > endAt ? endAt : a.workFinishedAt,
      }))
      .filter((i) => i.end > i.start)
      .sort((a, b) => a.start.getTime() - b.start.getTime());
    const merged: { start: Date; end: Date }[] = [];
    for (const iv of intervals) {
      const last = merged[merged.length - 1];
      if (last !== undefined && iv.start <= last.end) {
        if (iv.end > last.end) last.end = iv.end;
      } else {
        merged.push({ ...iv });
      }
    }
    const ms = merged.reduce((acc, iv) => acc + (iv.end.getTime() - iv.start.getTime()), 0);
    if (ms === 0) {
      return {
        hours: null,
        source: null,
        reason: 'NO_HOUR_METER_ENDPOINTS',
        stallCount: 0,
        readings: readingsJson,
        fallbackIntervals: [],
      };
    }
    return {
      hours: new Decimal(ms).div(3_600_000).toDecimalPlaces(2),
      source: 'WORK_TIME_FALLBACK',
      reason: null,
      stallCount: 0,
      readings: readingsJson,
      fallbackIntervals: merged.map((iv) => ({
        start: iv.start.toISOString(),
        end: iv.end.toISOString(),
      })),
    };
  }

  /** Worker entry — processes one durable recompute job. Throws when any
   *  affected cycle fails so the job backs off and retries; converges either
   *  to a fresh revision set or to a visible DEAD job. */
  async recomputeForJob(companyId: string, machineId: string, evidenceAt: Date): Promise<void> {
    await this.recomputeAffected(companyId, machineId, evidenceAt);
  }

  private async recomputeAffected(
    companyId: string,
    machineId: string,
    evidenceAt: Date,
  ): Promise<void> {
    // Cursor-paginated sweep through every current cycle whose window
    // strictly contains the evidence — bounded pages, complete coverage.
    // Each cycle is recomputed in its own serializable transaction; identical
    // inputs are skipped, so a re-run after a crash is cheap and the job's
    // durable retry/lease-reclaim is the continuation mechanism.
    const PAGE = 5;
    let cursor: { cycleStartAt: Date; id: string } | null = null;
    let machine: MachineRow | null = null;
    for (;;) {
      const affected: {
        id: string;
        cycleStartAt: Date;
        method: string;
        openingObservationId: string | null;
        closingObservationId: string | null;
        openingFillId: string | null;
        closingFillId: string | null;
        uncertaintyLabel: string | null;
      }[] = await this.prisma.machineFuelConsumptionCycle.findMany({
        where: {
          companyId,
          machineId,
          supersededById: null,
          cycleStartAt: { lt: evidenceAt },
          cycleEndAt: { gt: evidenceAt },
          ...(cursor !== null
            ? {
                OR: [
                  { cycleStartAt: { gt: cursor.cycleStartAt } },
                  { cycleStartAt: cursor.cycleStartAt, id: { gt: cursor.id } },
                ],
              }
            : {}),
        },
        select: {
          id: true,
          cycleStartAt: true,
          method: true,
          openingObservationId: true,
          closingObservationId: true,
          openingFillId: true,
          closingFillId: true,
          uncertaintyLabel: true,
        },
        orderBy: [{ cycleStartAt: 'asc' }, { id: 'asc' }],
        take: PAGE,
      });
      if (affected.length === 0) return;
      const m = machine ?? (machine = await this.loadMachine(companyId, machineId));
      for (const cycle of affected) {
        try {
          await runFuelTx(
            this.prisma,
            async (tx) => {
              const input: {
                method: 'MEASURED_BALANCE' | 'FULL_TO_FULL' | 'ESTIMATED_OBSERVATION';
                openingObservationId?: string;
                closingObservationId?: string;
                openingFillId?: string;
                closingFillId?: string;
                uncertaintyLabel?: string;
              } = { method: cycle.method as never };
              if (cycle.openingObservationId !== null)
                input.openingObservationId = cycle.openingObservationId;
              if (cycle.closingObservationId !== null)
                input.closingObservationId = cycle.closingObservationId;
              if (cycle.openingFillId !== null) input.openingFillId = cycle.openingFillId;
              if (cycle.closingFillId !== null) input.closingFillId = cycle.closingFillId;
              if (cycle.uncertaintyLabel !== null) input.uncertaintyLabel = cycle.uncertaintyLabel;
              await this.computeCycleInTx(tx, companyId, m, input, null, {
                skipIfUnchanged: true,
              });
            },
            TX_OPTS,
          );
        } catch (e) {
          // A failed revision must not be silently dropped — the durable job
          // retries with backoff and dead-letters visibly if it never heals.
          throw new AppError(
            500,
            'MACHINE_FUEL_INTERNAL',
            'consumption recompute failed for cycle ' + cycle.id + ': ' + (e as Error).message,
          );
        }
      }
      const last: (typeof affected)[number] | undefined = affected[affected.length - 1];
      if (last === undefined) return;
      cursor = { cycleStartAt: last.cycleStartAt, id: last.id };
    }
  }

  // ==================================================================
  // CYCLE READS + REVIEW + AGGREGATE
  // ==================================================================

  async getCycle(actor: ActorContext, companyId: string, cycleId: string) {
    const cycle = await this.prisma.machineFuelConsumptionCycle.findFirst({
      where: { id: cycleId, companyId },
    });
    if (cycle === null)
      throw new AppError(404, ERR2.CYCLE_NOT_FOUND, 'consumption cycle not found');
    const machine = await this.loadMachine(companyId, cycle.machineId);
    await this.assertMachineAuthority(
      actor,
      companyId,
      machine,
      OP_FUEL_LEDGER_VIEW,
      PERM_FUEL_READ,
    );
    const chainRows = await this.prisma.machineFuelConsumptionCycle.findMany({
      where: { companyId, chainKey: cycle.chainKey },
      orderBy: { revision: 'asc' },
      select: {
        id: true,
        revision: true,
        supersededById: true,
        computedAt: true,
        inputsHash: true,
        computedByPrincipalId: true,
      },
    });
    return { cycle, revisionChain: chainRows };
  }

  async listCycles(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    filter: {
      method?: string | undefined;
      currentOnly?: boolean | undefined;
      cursor?: string | undefined;
      limit?: number | undefined;
    },
  ) {
    const machine = await this.loadMachine(companyId, machineId);
    await this.assertMachineAuthority(
      actor,
      companyId,
      machine,
      OP_FUEL_LEDGER_VIEW,
      PERM_FUEL_READ,
    );
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    const rows = await this.prisma.machineFuelConsumptionCycle.findMany({
      where: {
        companyId,
        machineId,
        ...(filter.method !== undefined ? { method: filter.method } : {}),
        ...(filter.currentOnly === true ? { supersededById: null } : {}),
      },
      orderBy: [{ cycleStartAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(filter.cursor !== undefined ? { cursor: { id: filter.cursor }, skip: 1 } : {}),
    });
    const page = rows.slice(0, limit);
    return {
      items: page,
      nextCursor: rows.length > limit ? (page[page.length - 1]?.id ?? null) : null,
    };
  }

  async reviewCycle(
    actor: ActorContext,
    companyId: string,
    cycleId: string,
    input: {
      outcome: 'REVIEWED' | 'VARIANCE_FLAGGED';
      reviewNote: string;
      idempotencyKey?: string;
    },
  ) {
    const cycle = await this.prisma.machineFuelConsumptionCycle.findFirst({
      where: { id: cycleId, companyId },
    });
    if (cycle === null)
      throw new AppError(404, ERR2.CYCLE_NOT_FOUND, 'consumption cycle not found');
    const machine = await this.loadMachine(companyId, cycle.machineId);
    await this.assertMachineAuthority(
      actor,
      companyId,
      machine,
      OP_FUEL_CONSUMPTION_REVIEW,
      PERM_FUEL_MANAGE,
    );
    if (input.reviewNote.trim().length < 10) {
      throw new AppError(
        422,
        ERR2.CYCLE_INPUT_INVALID,
        'a review requires a substantive note (min 10 chars)',
      );
    }
    if (cycle.supersededById !== null) {
      throw new AppError(
        409,
        ERR2.CYCLE_INPUT_INVALID,
        'this revision is superseded — review the current revision of the chain',
      );
    }
    if (cycle.computedByPrincipalId !== null && cycle.computedByPrincipalId === actor.actorId) {
      throw new ForbiddenError(
        ERR2.SELF_DECISION_DENIED,
        'the computing principal cannot review their own computation',
      );
    }
    const fp = this.fingerprintPayload('cycle.review', { cycleId, ...input });
    return runFuelTx(
      this.prisma,
      async (tx) => {
        const replay = await this.checkReplay(
          tx,
          companyId,
          'cycle.review',
          input.idempotencyKey,
          fp,
        );
        if (replay !== null) {
          return {
            cycle: await tx.machineFuelConsumptionCycle.findFirst({
              where: { id: cycleId, companyId },
            }),
            replayed: true,
          };
        }
        await tx.machineFuelConsumptionCycle.updateMany({
          where: { id: cycleId, companyId, supersededById: null },
          data: {
            reviewStatus: input.outcome,
            reviewedByPrincipalId: actor.actorId,
            reviewedAt: new Date(),
            reviewNote: input.reviewNote,
          },
        });
        await tx.auditLog.create({
          data: auditEntry(actor, {
            companyId,
            action:
              input.outcome === 'VARIANCE_FLAGGED'
                ? 'MACHINE_FUEL_CONSUMPTION_VARIANCE_FLAGGED'
                : 'MACHINE_FUEL_CONSUMPTION_REVIEWED',
            entityType: 'MACHINE_FUEL_CONSUMPTION_CYCLE',
            entityId: cycleId,
            metadata: { machineCode: machine.code, outcome: input.outcome },
          }) as never,
        });
        if (input.outcome === 'VARIANCE_FLAGGED') {
          const recipients = await this.machineDeptRecipients(
            tx,
            companyId,
            machine.departmentId,
            actor.actorId,
          );
          await this.emitOutbox(tx, {
            companyId,
            eventType: EVT_FUEL_CONSUMPTION_VARIANCE_FLAGGED,
            aggregateType: 'MACHINE_FUEL_CONSUMPTION_CYCLE',
            aggregateId: cycleId,
            eventKey: `fuel-cycle:${cycleId}:variance-flagged`,
            payload: {
              recipientPrincipalIds: recipients,
              summary: {
                machineCode: machine.code,
                note: 'variance review requested — an investigation trigger, never an accusation',
              },
            },
          });
        }
        await this.recordReceipt(
          tx,
          companyId,
          'cycle.review',
          input.idempotencyKey,
          fp,
          'CONSUMPTION_CYCLE',
          cycleId,
          actor.actorId,
        );
        return {
          cycle: await tx.machineFuelConsumptionCycle.findFirst({
            where: { id: cycleId, companyId },
          }),
          replayed: false,
        };
      },
      TX_OPTS,
    );
  }

  /** Aggregate consumption over compatible, current, non-overlapping cycles:
   *  total litres ÷ total qualifying hours — never a mean of rates. */
  async getConsumptionSummary(
    actor: ActorContext,
    companyId: string,
    machineId: string,
    filter: { from?: string | undefined; to?: string | undefined; method?: string | undefined },
  ) {
    const machine = await this.loadMachine(companyId, machineId);
    await this.assertMachineAuthority(
      actor,
      companyId,
      machine,
      OP_FUEL_CONSUMPTION_REPORT_VIEW,
      PERM_FUEL_READ,
    );
    const rows = await this.prisma.machineFuelConsumptionCycle.findMany({
      where: {
        companyId,
        machineId,
        supersededById: null,
        consumptionLitres: { not: null },
        ...(filter.method !== undefined ? { method: filter.method } : {}),
        ...(filter.from !== undefined ? { cycleEndAt: { gte: new Date(filter.from) } } : {}),
        ...(filter.to !== undefined ? { cycleStartAt: { lte: new Date(filter.to) } } : {}),
      },
      orderBy: { cycleStartAt: 'asc' },
      take: 500, // bounded — beyond this the aggregate itself needs review
    });
    // Deterministic non-overlap: accept cycles in start order, skipping any
    // whose window overlaps an already-accepted one.
    const accepted: typeof rows = [];
    let coveredUntil: Date | null = null;
    const skippedOverlap: string[] = [];
    for (const c of rows) {
      if (coveredUntil !== null && c.cycleStartAt < coveredUntil) {
        skippedOverlap.push(c.id);
        continue;
      }
      accepted.push(c);
      coveredUntil = c.cycleEndAt;
    }
    const aggregateOf = (cycles: typeof accepted) => {
      const litres = cycles.reduce(
        (acc, c) => acc.plus(dec(c.consumptionLitres ?? 0)),
        new Decimal(0),
      );
      const hours = cycles.reduce(
        (acc, c) =>
          c.engineHours !== null && dec(c.engineHours).gt(0) ? acc.plus(dec(c.engineHours)) : acc,
        new Decimal(0),
      );
      return {
        cycleCount: cycles.length,
        totalConsumptionLitres: litres.toFixed(3),
        totalEngineHours: hours.toFixed(2),
        aggregateLitresPerHour: hours.gt(0)
          ? litres.div(hours).toDecimalPlaces(3).toFixed(3)
          : null,
      };
    };
    // Compatible-only aggregation: a summary never blends methods. Top-level
    // totals are populated when the accepted cycles share one method (or a
    // method filter was given); mixed sets report per-method aggregates.
    const byMethod: Record<string, ReturnType<typeof aggregateOf>> = {};
    for (const cyc of accepted) {
      byMethod[cyc.method] = aggregateOf(accepted.filter((x) => x.method === cyc.method));
    }
    const methodsUsed = Object.keys(byMethod);
    const singleMethod = methodsUsed.length === 1;
    const totalConsumption = singleMethod
      ? accepted.reduce((acc, c) => acc.plus(dec(c.consumptionLitres ?? 0)), new Decimal(0))
      : null;
    const qualifyingHours = singleMethod
      ? accepted.reduce(
          (acc, c) =>
            c.engineHours !== null && dec(c.engineHours).gt(0) ? acc.plus(dec(c.engineHours)) : acc,
          new Decimal(0),
        )
      : null;
    const hoursUsedCycles = accepted.filter(
      (c) => c.engineHours !== null && dec(c.engineHours).gt(0),
    ).length;
    // Recalculation freshness — durable jobs pending/in-flight/dead-lettered
    // for this machine make the staleness visible instead of implied.
    const recomputeJobs = await this.prisma.machineFuelRecomputeJob.groupBy({
      by: ['status'],
      where: { companyId, machineId },
      _count: { _all: true },
    });
    const statusOf = (s: string) => recomputeJobs.find((r) => r.status === s)?._count._all ?? 0;
    const lastFailure = await this.prisma.machineFuelRecomputeJob.findFirst({
      where: { companyId, machineId, status: 'DEAD' },
      orderBy: { updatedAt: 'desc' },
      select: { lastError: true, updatedAt: true },
    });
    return {
      machineId,
      cycleCount: accepted.length,
      methodsUsed,
      skippedOverlappingCycleIds: skippedOverlap,
      totalConsumptionLitres: totalConsumption?.toFixed(3) ?? null,
      totalEngineHours: qualifyingHours?.toFixed(2) ?? null,
      aggregateLitresPerHour:
        totalConsumption !== null && qualifyingHours?.gt(0) === true
          ? totalConsumption.div(qualifyingHours).toDecimalPlaces(3).toFixed(3)
          : null,
      byMethod,
      mixedMethodNote:
        methodsUsed.length > 1
          ? 'cycles of incompatible methods are never blended — see byMethod for per-method aggregates'
          : null,
      recompute: {
        pendingJobs: statusOf('PENDING') + statusOf('PROCESSING'),
        deadJobs: statusOf('DEAD'),
        lastDeadError: lastFailure?.lastError ?? null,
        lastDeadAt: lastFailure?.updatedAt ?? null,
        freshnessNote:
          statusOf('PENDING') + statusOf('PROCESSING') > 0
            ? 'recalculation is queued — figures may not yet reflect the latest evidence'
            : statusOf('DEAD') > 0
              ? 'a recalculation job dead-lettered — figures may be stale until it is investigated'
              : null,
      },
      aggregateNote:
        hoursUsedCycles < accepted.length
          ? 'some cycles contribute litres but no qualifying hours — the ratio divides total litres by qualifying hours only; per-cycle rows carry the detail'
          : null,
      unavailableNote: accepted.length === 0 ? 'NO_MEASURED_ENDPOINTS' : null,
      cycles: accepted.map((c) => ({
        id: c.id,
        method: c.method,
        cycleStartAt: c.cycleStartAt,
        cycleEndAt: c.cycleEndAt,
        consumptionLitres: c.consumptionLitres,
        engineHours: c.engineHours,
        engineHoursSource: c.engineHoursSource,
        litresPerHour: c.litresPerHour,
        reviewStatus: c.reviewStatus,
      })),
    };
  }
}
