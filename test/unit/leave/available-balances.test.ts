import { describe, expect, it, vi } from 'vitest';
import { LeaveService } from '../../../src/modules/leave/service.js';

function balance(
  leaveType: string,
  allocatedDays: number,
  carriedOverDays: number,
  usedDays: number,
  pendingDays: number,
) {
  return {
    id: `bal-${leaveType}`,
    companyId: 'comp-1',
    employeeId: 'emp-1',
    leaveType,
    year: 2026,
    allocatedDays,
    carriedOverDays,
    usedDays,
    pendingDays,
    version: 1,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

function makeService(rows: ReturnType<typeof balance>[]) {
  const list = vi.fn().mockResolvedValue(rows);
  const find = vi.fn().mockResolvedValue(rows[0] ?? null);
  const repos = {
    employees: {
      findByPrincipal: vi.fn().mockResolvedValue({ id: 'emp-1', companyId: 'comp-1' }),
    },
    balances: {
      list,
      find,
    },
  };
  const uow = {
    run: vi.fn(async (fn: (r: typeof repos) => Promise<unknown>) => fn(repos)),
  };
  const access = {
    hasPermission: vi.fn().mockResolvedValue(false),
    assertPermission: vi.fn().mockRejectedValue(new Error('Forbidden')),
  };
  const service = new LeaveService(uow as never, access as never);
  return { service, list, find };
}

describe('LeaveService available leave balances for an employee', () => {
  const actor = { actorId: 'actor-1', actorType: 'USER' as const };

  it('listBalances returns only leave types with remaining > 0 when caller reads own balances', async () => {
    const { service } = makeService([
      balance('CASUAL', 12, 0, 2, 1), // remaining 9 -> KEEP
      balance('SICK', 6, 0, 6, 0), // remaining 0 -> DROP
      balance('PRIVILEGE', 5, 2, 4, 3), // remaining 0 -> DROP
      balance('COMP_OFF', 0, 2, 0, 1), // remaining 1 -> KEEP
      balance('LOSS_OF_PAY', 0, 0, 1, 0), // remaining -1 -> DROP
    ]);

    const result = await service.listBalances(actor, 'comp-1', { year: 2026 });

    expect(result.map((b) => b.leaveType)).toEqual(['CASUAL', 'COMP_OFF']);
  });

  it('listBalances returns only remaining > 0 when employeeId is specified', async () => {
    const { service } = makeService([
      balance('CASUAL', 4, 0, 1, 0), // remaining 3 -> KEEP
      balance('SICK', 2, 0, 2, 0), // remaining 0 -> DROP
      balance('LOSS_OF_PAY', 1, 0, 0, 0), // remaining 1 (explicitly allocated) -> KEEP
    ]);

    const result = await service.listBalances(actor, 'comp-1', {
      employeeId: 'emp-1',
      year: 2026,
    });

    expect(result.map((b) => b.leaveType)).toEqual(['CASUAL', 'LOSS_OF_PAY']);
  });

  it('listEmployeeAvailableBalances returns only leave types with remaining > 0 for employee/year', async () => {
    const { service, list } = makeService([
      balance('CASUAL', 10, 0, 10, 0), // 0 -> DROP
      balance('SICK', 6, 1, 2, 1), // 4 -> KEEP
      balance('SPECIAL', 2, 0, 0, 2), // 0 -> DROP
    ]);

    const result = await service.listEmployeeAvailableBalances(actor, 'comp-1', 'emp-1', 2026);

    expect(list).toHaveBeenCalledWith('comp-1', { employeeId: 'emp-1', year: 2026 });
    expect(result.map((b) => b.leaveType)).toEqual(['SICK']);
  });
});
