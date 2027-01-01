import { describe, it, expect, beforeEach } from 'vitest';
import { OrganizationService } from '../../../src/modules/organization/service.js';
import { AccessDeniedError } from '../../../src/modules/access-control/errors.js';
import type { ActorContext } from '../../../src/modules/organization/types.js';
import { emptyStore, FakeUnitOfWork, type Store } from './fakes.js';

const adminActor: ActorContext = { actorId: 'admin-1', actorType: 'USER', correlationId: 'c1' };
const siteUserActor: ActorContext = { actorId: 'user-2', actorType: 'USER', correlationId: 'c2' };

describe('site archive visibility and admin-only guard', () => {
  let store: Store;
  let companyId: string;
  let projectId: string;
  let activeSiteId: string;
  let archivedSiteId: string;

  const makeService = (companyWideForStatus: boolean) =>
    new OrganizationService(new FakeUnitOfWork(store), {
      resolveReadableScopes: async (_principalId, permissionKey) => {
        if (permissionKey === 'ORG_SITE_STATUS') {
          return {
            companyWide: companyWideForStatus,
            headOfficeIds: [],
            projectIds: companyWideForStatus ? [] : [projectId],
            siteIds: [],
          };
        }
        return { companyWide: true, headOfficeIds: [], projectIds: [], siteIds: [] };
      },
    });

  beforeEach(async () => {
    store = emptyStore();
    const bootstrapSvc = makeService(true);
    const company = await bootstrapSvc.createCompany(adminActor, {
      code: 'SAR',
      name: 'Sarjan',
    });
    companyId = company.id;
    await bootstrapSvc.createHeadOffice(adminActor, companyId, {
      code: 'HQ',
      name: 'Head Office',
      timezone: 'Asia/Kolkata',
      isPrimary: true,
    });
    store.departments.push(
      {
        id: 'd-fin',
        companyId,
        code: 'FIN',
        name: 'Finance',
        category: 'FINANCE',
        status: 'ACTIVE',
        version: 0,
        scopeType: 'COMPANY',
        projectId: null,
        siteId: null,
      } as never,
      {
        id: 'd-adm',
        companyId,
        code: 'ADM',
        name: 'Administration',
        category: 'ADMINISTRATION',
        status: 'ACTIVE',
        version: 0,
        scopeType: 'COMPANY',
        projectId: null,
        siteId: null,
      } as never,
    );
    const project = await bootstrapSvc.createProject(adminActor, companyId, {
      code: 'PRJ1',
      name: 'Project 1',
      timezone: 'Asia/Kolkata',
    });
    projectId = project.id;

    const s1 = await bootstrapSvc.createSite(adminActor, companyId, projectId, {
      code: 'S-ACT',
      name: 'Active Site',
      timezone: 'Asia/Kolkata',
    });
    activeSiteId = s1.id;

    const s2 = await bootstrapSvc.createSite(adminActor, companyId, projectId, {
      code: 'S-ARC',
      name: 'Archived Site',
      timezone: 'Asia/Kolkata',
    });
    archivedSiteId = s2.id;
    await bootstrapSvc.transitionSiteStatus(adminActor, companyId, archivedSiteId, 'ARCHIVED');
  });

  it('excludes ARCHIVED sites from listSites by default', async () => {
    const svc = makeService(true);
    const rows = await svc.listSites(adminActor, companyId);
    expect(rows.map((r) => r.id)).toEqual([activeSiteId]);
  });

  it('includes ARCHIVED sites when includeArchived is true', async () => {
    const svc = makeService(true);
    const rows = await svc.listSites(adminActor, companyId, { includeArchived: true });
    expect(rows.map((r) => r.id).sort()).toEqual([activeSiteId, archivedSiteId].sort());
  });

  it('returns only ARCHIVED sites when status=ARCHIVED is explicitly requested', async () => {
    const svc = makeService(true);
    const rows = await svc.listSites(adminActor, companyId, { status: 'ARCHIVED' });
    expect(rows.map((r) => r.id)).toEqual([archivedSiteId]);
  });

  it('blocks non-company-wide callers from archiving a site', async () => {
    const svc = makeService(false);
    await expect(
      svc.transitionSiteStatus(siteUserActor, companyId, activeSiteId, 'ARCHIVED'),
    ).rejects.toThrow(AccessDeniedError);
  });

  it('allows company-wide admin callers to archive a site', async () => {
    const svc = makeService(true);
    const archived = await svc.transitionSiteStatus(
      adminActor,
      companyId,
      activeSiteId,
      'ARCHIVED',
    );
    expect(archived.status).toBe('ARCHIVED');
  });
});
