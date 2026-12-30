import { describe, expect, it, vi } from 'vitest';
import { WalletService } from '../../../src/modules/wallet/service.js';
import { OrgValidationError } from '../../../src/modules/organization/errors.js';

function makeMockService(existingWallet: Record<string, unknown> | null = null) {
  const walletCreate = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
    id: 'wallet-1',
    status: 'ACTIVE',
    version: 0,
    ...data,
  }));
  const ledgerCreate = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
    id: 'ledger-1',
    seq: 1n,
    ...data,
  }));
  const auditRecord = vi.fn(async () => undefined);
  const outboxRecord = vi.fn(async () => undefined);

  const repos = {
    tx: {
      siteWallet: {
        findFirst: vi.fn(async () => existingWallet),
        create: walletCreate,
      },
      walletLedgerEntry: {
        create: ledgerCreate,
      },
    },
    audit: { record: auditRecord },
    outbox: { record: outboxRecord },
  };

  const uow = {
    run: async <T>(fn: (r: typeof repos) => Promise<T>) => fn(repos),
  };

  const service = new WalletService(uow as never, {} as never, {} as never, {} as never);
  const spyable = service as unknown as Record<
    'assertFinance' | 'siteChain' | 'siteRecipients',
    (...args: never[]) => Promise<unknown>
  >;
  vi.spyOn(spyable, 'assertFinance').mockResolvedValue(undefined);
  vi.spyOn(spyable, 'siteChain').mockResolvedValue({
    siteId: 'site-1',
    projectId: 'proj-1',
  });
  vi.spyOn(spyable, 'siteRecipients').mockResolvedValue(['p-1']);

  return { service, walletCreate, ledgerCreate, auditRecord, outboxRecord };
}

const actor = { actorId: 'principal-fin-1', ip: '127.0.0.1', userAgent: 'vitest' };

describe('WalletService.createSiteWallet (opening cash balance)', () => {
  it('creates a ₹0 wallet without a ledger entry when initialAmount is omitted', async () => {
    const { service, walletCreate, ledgerCreate } = makeMockService();
    const res = await service.createSiteWallet(actor as never, 'comp-1', 'site-1');

    expect(res.replayed).toBe(false);
    expect(res.openingEntry).toBeNull();
    expect(walletCreate).toHaveBeenCalledTimes(1);
    expect(String(walletCreate.mock.calls[0]?.[0].data.balance)).toBe('0');
    expect(ledgerCreate).not.toHaveBeenCalled();
  });

  it('atomically credits initial CASH opening balance to WalletLedgerEntry', async () => {
    const { service, walletCreate, ledgerCreate, auditRecord, outboxRecord } = makeMockService();
    const res = await service.createSiteWallet(actor as never, 'comp-1', 'site-1', {
      initialAmount: '25000.50',
      referenceNo: 'CV-001',
      remarks: 'Initial site float',
      idempotencyKey: 'open-idem-1',
    });

    expect(res.replayed).toBe(false);
    expect(String(walletCreate.mock.calls[0]?.[0].data.balance)).toBe('25000.5');
    expect(ledgerCreate).toHaveBeenCalledTimes(1);
    const ledgerData = ledgerCreate.mock.calls[0]?.[0].data;
    if (ledgerData === undefined) throw new Error('expected one ledger entry create call');
    expect(ledgerData.type).toBe('CREDIT_FUNDING');
    expect(String(ledgerData.amount)).toBe('25000.5');
    expect(String(ledgerData.balanceAfter)).toBe('25000.5');
    expect(ledgerData.reason).toBe('Opening balance (CASH) — Ref: CV-001 — Initial site float');
    expect(ledgerData.idempotencyKey).toBe('open-idem-1');
    expect(auditRecord).toHaveBeenCalledTimes(1);
    expect(outboxRecord).toHaveBeenCalledTimes(1);
  });

  it('does NOT double-credit when replayed on an existing wallet', async () => {
    const { service, walletCreate, ledgerCreate } = makeMockService({
      id: 'wallet-existing',
      balance: '1000.00',
      status: 'ACTIVE',
    });
    const res = await service.createSiteWallet(actor as never, 'comp-1', 'site-1', {
      initialAmount: '5000.00',
    });

    expect(res.replayed).toBe(true);
    expect(res.openingEntry).toBeNull();
    expect(walletCreate).not.toHaveBeenCalled();
    expect(ledgerCreate).not.toHaveBeenCalled();
  });

  it('rejects negative or invalid initialAmount', async () => {
    const { service } = makeMockService();
    await expect(
      service.createSiteWallet(actor as never, 'comp-1', 'site-1', { initialAmount: '-100' }),
    ).rejects.toBeInstanceOf(OrgValidationError);
  });
});
