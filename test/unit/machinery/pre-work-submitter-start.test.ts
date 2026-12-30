import { describe, expect, it, vi } from 'vitest';
import { ForbiddenError } from '../../../src/common/errors/app-error.js';
import { MachineAllocationService } from '../../../src/modules/machinery/allocation-service.js';

function makeAlloc(overrides: Record<string, unknown> = {}) {
  return {
    id: 'alloc-1',
    companyId: 'comp-1',
    code: 'AL-00001',
    machineId: 'mach-1',
    siteId: 'site-1',
    projectId: 'proj-1',
    requestingDepartmentId: 'dept-req',
    machineryDepartmentId: 'dept-mach',
    status: 'HANDED_OVER',
    version: 1,
    handoverAt: new Date('2026-12-30T05:00:00Z'),
    reservedStartAt: new Date('2026-12-30T05:00:00Z'),
    reservedEndAt: new Date('2026-12-30T09:00:00Z'),
    effectiveStartAt: new Date('2026-12-30T05:00:00Z'),
    effectiveEndAt: new Date('2026-12-30T09:00:00Z'),
    operatorEmployeeId: 'emp-op',
    operatorState: 'ASSIGNED',
    workReportRequired: true,
    safetyBlocked: false,
    ...overrides,
  };
}

function makeHarness({
  callerEmployeeId = 'emp-sub',
  hasStartOp = false,
  allocOverrides = {},
  preWorkRevision = {
    submittedByEmployeeId: 'emp-sub',
    contributorEmployeeIds: ['emp-contrib'],
  },
  usableError = null,
}: {
  callerEmployeeId?: string;
  hasStartOp?: boolean;
  allocOverrides?: Record<string, unknown>;
  preWorkRevision?: { submittedByEmployeeId: string; contributorEmployeeIds: string[] } | null;
  usableError?: Error | null;
} = {}) {
  const alloc = makeAlloc(allocOverrides);
  const eventCreate = vi.fn().mockResolvedValue({});
  const auditRecord = vi.fn().mockResolvedValue({});
  const workReportFindFirst = vi.fn().mockResolvedValue(
    preWorkRevision ? { id: 'rep-1', revisions: [preWorkRevision] } : null,
  );
  const updateMany = vi.fn().mockResolvedValue({ count: 1 });

  const tx = {
    $queryRaw: vi.fn().mockResolvedValue([]),
    machineAllocationWorkReport: { findFirst: workReportFindFirst },
    machineAllocation: {
      findFirst: vi.fn().mockResolvedValue(alloc),
      updateMany,
    },
    machineAllocationEvent: {
      findFirst: vi.fn().mockResolvedValue(null),
      create: eventCreate,
    },
  };

  const prisma = {
    employee: {
      findFirst: vi.fn().mockResolvedValue({ id: callerEmployeeId }),
    },
    machineAllocation: {
      findFirst: vi.fn().mockResolvedValue(alloc),
    },
    machineAllocationWorkReport: {
      findFirst: workReportFindFirst,
    },
    $transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
  };

  const ops = {
    departmentsWhereOperationEffective: vi.fn(async () =>
      new Set(hasStartOp ? ['dept-mach'] : []),
    ),
    requireOp: vi.fn(),
  };

  const service = new MachineAllocationService(prisma as never, ops as never, {} as never);
  vi.spyOn(service as never, 'requireGates').mockImplementation(() => {});
  vi.spyOn(service as never, 'assertSiteScope').mockResolvedValue(undefined);
  vi.spyOn(service as never, 'lockMachine').mockResolvedValue(undefined);
  vi.spyOn(service as never, 'loadSite').mockResolvedValue({ id: 'site-1' });
  vi.spyOn(service as never, 'loadMachine').mockResolvedValue({ id: 'mach-1' });
  vi.spyOn(service as never, 'assertOperatorEligible').mockResolvedValue(undefined);
  vi.spyOn(service as never, 'validateEvidenceDocs').mockResolvedValue(undefined);
  vi.spyOn(service as never, 'writeAudit').mockImplementation(auditRecord);
  vi.spyOn(service as never, 'notify').mockResolvedValue(undefined);
  vi.spyOn(service as never, 'reload').mockResolvedValue({ ...alloc, status: 'IN_USE', version: 2 });
  vi.spyOn(service as never, 'toSummary').mockImplementation((r) => r);
  if (usableError) {
    vi.spyOn(service as never, 'assertUsable').mockRejectedValue(usableError);
  } else {
    vi.spyOn(service as never, 'assertUsable').mockResolvedValue(undefined);
  }

  return { service, eventCreate, auditRecord, updateMany };
}

describe('MachineAllocationService.start — pre-work submitter fallback', () => {
  const actor = { actorId: 'principal-1', actorType: 'USER' as const };
  const input = { expectedVersion: 1, idempotencyKey: 'idem-start-1' };

  it('allows the primary PRE_WORK submitter to start a HANDED_OVER allocation', async () => {
    const { service, eventCreate, auditRecord } = makeHarness({
      callerEmployeeId: 'emp-sub',
      hasStartOp: false,
    });

    const res = await service.start(actor, 'comp-1', 'alloc-1', input);
    expect(res.replayed).toBe(false);
    expect(eventCreate).toHaveBeenCalledTimes(1);
    expect(eventCreate.mock.calls[0]?.[0].data.payloadJson.authorizedVia).toBe(
      'PRE_WORK_SUBMITTER',
    );
    expect(auditRecord).toHaveBeenCalledWith(
      expect.anything(),
      actor,
      'comp-1',
      'MACHINE_ALLOCATION_WORK_STARTED',
      'alloc-1',
      'HANDED_OVER',
      'IN_USE',
      expect.objectContaining({ authorizedVia: 'PRE_WORK_SUBMITTER' }),
    );
  });

  it('allows a co-contributor on the latest submitted PRE_WORK revision to start work', async () => {
    const { service, eventCreate } = makeHarness({
      callerEmployeeId: 'emp-contrib',
      hasStartOp: false,
    });

    const res = await service.start(actor, 'comp-1', 'alloc-1', input);
    expect(res.replayed).toBe(false);
    expect(eventCreate.mock.calls[0]?.[0].data.payloadJson.authorizedVia).toBe(
      'PRE_WORK_SUBMITTER',
    );
  });

  it('rejects an unrelated employee without OP_OPERATION_START', async () => {
    const { service } = makeHarness({
      callerEmployeeId: 'emp-stranger',
      hasStartOp: false,
    });

    await expect(service.start(actor, 'comp-1', 'alloc-1', input)).rejects.toBeInstanceOf(
      ForbiddenError,
    );
  });

  it('auto-records handover and starts work when PRE_WORK submitter starts a RESERVED allocation', async () => {
    const { service, eventCreate, updateMany, auditRecord } = makeHarness({
      callerEmployeeId: 'emp-sub',
      hasStartOp: false,
      allocOverrides: { status: 'RESERVED', handoverAt: null },
    });

    const res = await service.start(actor, 'comp-1', 'alloc-1', input);
    expect(res.replayed).toBe(false);
    const updateData = updateMany.mock.calls[0]?.[0].data;
    expect(updateData.status).toBe('IN_USE');
    expect(updateData.handoverAt).toBeInstanceOf(Date);
    expect(updateData.handoverByPrincipalId).toBe(actor.actorId);
    expect(updateData.handoverToEmployeeId).toBe('emp-sub');
    expect(eventCreate).toHaveBeenCalledTimes(2);
    expect(eventCreate.mock.calls[0]?.[0].data.action).toBe('HANDOVER');
    expect(eventCreate.mock.calls[0]?.[0].data.payloadJson.autoRecordedOnStart).toBe(true);
    expect(eventCreate.mock.calls[1]?.[0].data.action).toBe('WORK_STARTED');
    expect(eventCreate.mock.calls[1]?.[0].data.payloadJson.autoHandover).toBe(true);
    expect(auditRecord).toHaveBeenCalledTimes(2);
  });

  it('keeps HANDED_OVER requirement for non-submitter even with OP_OPERATION_START', async () => {
    const { service, updateMany } = makeHarness({
      callerEmployeeId: 'emp-other',
      hasStartOp: true,
      allocOverrides: { status: 'RESERVED', handoverAt: null },
    });
    updateMany.mockResolvedValue({ count: 0 });

    await expect(service.start(actor, 'comp-1', 'alloc-1', input)).rejects.toThrow(
      /HANDED_OVER/,
    );
  });

  it('keeps safety/usability gate enforced for the PRE_WORK submitter', async () => {
    const { service } = makeHarness({
      callerEmployeeId: 'emp-sub',
      hasStartOp: false,
      usableError: new Error('ACTIVE_SAFETY_HOLD'),
    });

    await expect(service.start(actor, 'comp-1', 'alloc-1', input)).rejects.toThrow(
      'ACTIVE_SAFETY_HOLD',
    );
  });
});
