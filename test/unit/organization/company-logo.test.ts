import { describe, expect, it } from 'vitest';
import { OrganizationService } from '../../../src/modules/organization/service.js';
import type { OrgRepos, OrgUnitOfWork } from '../../../src/modules/organization/repository.js';

const COMPANY_ID = '11111111-1111-4111-8111-111111111111';
const DOC_ID = '66666666-6666-4666-8666-666666666666';
const ACTOR = { actorId: '55555555-5555-4555-8555-555555555555', actorType: 'USER' as const };

describe('OrganizationService company logo', () => {
  it('sets, returns signed logoUrl in getCompany, and clears company logo', async () => {
    const companyRow: Record<string, unknown> = {
      id: COMPANY_ID,
      code: 'BBINFRA',
      name: 'BLUEBYTES INFRA',
      logoDocumentId: null,
      status: 'ACTIVE',
      version: 0,
    };
    const repos = {
      companies: {
        findById: async () => ({ ...companyRow }),
        update: async (_c: string, _id: string, data: Record<string, unknown>) => {
          Object.assign(companyRow, data, { version: (companyRow.version as number) + 1 });
          return { ...companyRow };
        },
      },
      audit: { record: async () => undefined },
    } as unknown as OrgRepos;
    const uow: OrgUnitOfWork = { run: (fn) => fn(repos) };

    const svc = new OrganizationService(uow, {
      signCompanyLogoUrl: (cid, docId) =>
        `http://localhost:3050/api/v1/org/company/logo?companyId=${cid}&doc=${docId}&sig=ok`,
    });

    const initial = await svc.getCompany(COMPANY_ID, COMPANY_ID);
    expect(initial?.logoDocumentId).toBeNull();
    expect(initial?.logoUrl).toBeNull();

    const setRes = await svc.setCompanyLogo(ACTOR, COMPANY_ID, DOC_ID);
    expect(setRes.logoDocumentId).toBe(DOC_ID);
    expect(setRes.logoUrl).toContain(`/api/v1/org/company/logo?companyId=${COMPANY_ID}&doc=${DOC_ID}`);

    const afterGet = await svc.getCompany(COMPANY_ID, COMPANY_ID);
    expect(afterGet?.logoDocumentId).toBe(DOC_ID);
    expect(afterGet?.logoUrl).toContain(`doc=${DOC_ID}`);

    const cleared = await svc.clearCompanyLogo(ACTOR, COMPANY_ID);
    expect(cleared.logoDocumentId).toBeNull();
    expect(cleared.logoUrl).toBeNull();
  });
});
