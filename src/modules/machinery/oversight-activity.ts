/**
 * Machine Booking M7 — machine activity/history composition.
 *
 * Composes machine-level events, allocation events, request events, safety
 * holds, placements, maintenance episodes, and damage reports into one
 * descending timeline for one machine. Per-source fetches are bounded to
 * `limit + 1` rows inside the window so the merged top-`limit` page is exact;
 * every source query is index-backed ((companyId, machineId, createdAt) or
 * the allocation-side equivalent).
 *
 * Privacy: actors resolve to employeeCode + displayName only. Damage-report
 * free text and photo document ids are never inlined — they open through the
 * typed damage-report read and the document guard respectively. Allocation
 * and request event payloads pass through exactly as the M4 allocation
 * history exposes them to authorized readers (operational facts — never
 * report text, contact details, or storage paths).
 */

import type { PrismaClient } from '@prisma/client';
import type { ActorContext } from '../organization/types.js';
import { MachineryEntityNotFoundError, MachineryValidationError } from './errors.js';

function fail(field: string, message: string): never {
  throw new MachineryValidationError(field, message);
}

export interface ActivityFilter {
  kinds?: string[] | undefined;
  allocationId?: string | undefined;
  from?: Date | undefined;
  to?: Date | undefined;
  cursor?: string | undefined;
  limit: number;
}

export interface ActivityItem {
  id: string;
  at: string;
  kind: string;
  action: string;
  actor: { employeeCode: string; displayName: string } | null;
  allocationId: string | null;
  allocationCode: string | null;
  requestId: string | null;
  summary: string;
  refs: Record<string, unknown>;
  payload: unknown;
}

/** Action → kind classification. Report drafts are deliberately absent —
 *  only immutable submissions are history; mutable staging is not. */
const ACTION_KIND: Record<string, string> = {
  CREATED: 'registration',
  UPDATED: 'registration',
  CATEGORY_REPINED: 'registration',
  PHOTOS_CHANGED: 'registration',
  DOCUMENT_ATTACHED: 'document',
  DOCUMENT_UPDATED: 'document',
  DOCUMENT_VERIFIED: 'document',
  DOCUMENT_REJECTED: 'document',
  SUBMITTED: 'registration',
  REVIEW_STARTED: 'registration',
  RETURNED: 'registration',
  RESUBMITTED: 'registration',
  REGISTERED: 'registration',
  REGISTER_STATE_CHANGED: 'registration',
  QR_ISSUED: 'registration',
  QR_REISSUED: 'registration',
  QR_REVOKED: 'registration',
  MACHINE_REQUEST_CREATED: 'booking',
  MACHINE_REQUEST_SUBMITTED: 'booking',
  MACHINE_REQUEST_UPDATED: 'booking',
  MACHINE_REQUEST_ACCEPTED: 'booking',
  MACHINE_REQUEST_CANCELLED: 'booking',
  MACHINE_REQUEST_EXPIRED: 'booking',
  ACCEPTED: 'booking',
  REJECTED: 'booking',
  ON_HOLD: 'booking',
  RESUMED: 'booking',
  EXPIRED: 'booking',
  RESERVED: 'booking',
  MACHINE_ALLOCATION_RESERVED: 'booking',
  MACHINE_ALLOCATION_CANCELLED: 'booking',
  CANCELLED: 'booking',
  NO_SHOW: 'booking',
  RELEASED: 'booking',
  RESCHEDULED: 'booking',
  EXTENSION_REQUESTED: 'booking',
  EXTENSION_DECIDED: 'booking',
  HANDOVER: 'custody',
  WORK_STARTED: 'custody',
  WORK_FINISHED: 'custody',
  RETURN_SUBMITTED: 'custody',
  RETURN_CONFIRMED: 'custody',
  LATE_RETURN_FLAGGED: 'custody',
  OPERATOR_ASSIGNED: 'operator',
  OPERATOR_REASSIGNED: 'operator',
  OPERATOR_ASSIGNMENT_ENDED: 'operator',
  PRE_WORK_REPORT_SUBMITTED: 'report',
  COMPLETION_REPORT_SUBMITTED: 'report',
  MACHINE_METER_RESET_PROPOSED: 'report',
  MACHINE_METER_RESET_DECIDED: 'report',
  COMPLETION_REVIEW_DECIDED: 'review',
  COMPLETION_DISPUTE_RESOLVED: 'review',
  MACHINE_COMPLETION_DELEGATE_APPOINTED: 'review',
  MACHINE_COMPLETION_DELEGATE_REVOKED: 'review',
  MACHINE_COMPLETION_REPLACEMENT_APPOINTED: 'review',
  ADJUSTMENT_PROPOSED: 'adjustment',
  ADJUSTMENT_CONSENTED: 'adjustment',
  ADJUSTMENT_DECIDED: 'adjustment',
  MACHINE_DAMAGE_REPORTED: 'damage',
  DAMAGE_REPORTED: 'damage',
  MACHINE_SAFETY_HOLD_APPLIED: 'hold',
};

function encodeActivityCursor(at: Date, id: string): string {
  return Buffer.from(JSON.stringify({ t: at.toISOString(), id }), 'utf8').toString('base64url');
}
function decodeActivityCursor(cursor: string): { at: Date; id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      t?: unknown;
      id?: unknown;
    };
    if (typeof parsed.t !== 'string' || typeof parsed.id !== 'string') throw new Error('bad');
    const at = new Date(parsed.t);
    if (Number.isNaN(at.getTime())) throw new Error('bad');
    return { at, id: parsed.id };
  } catch {
    throw new MachineryValidationError('cursor', 'is not a valid activity cursor');
  }
}

export interface ActivityCapable {
  prisma: PrismaClient;
  canOversee(actor: ActorContext, companyId: string, siteId: string): Promise<boolean>;
}

export async function machineActivity(
  self: ActivityCapable,
  actor: ActorContext,
  companyId: string,
  machineId: string,
  filter: ActivityFilter,
): Promise<{
  items: ActivityItem[];
  nextCursor: string | null;
  machine: { id: string; code: string; name: string };
}> {
  const machine = await self.prisma.machine.findFirst({
    where: { id: machineId, companyId },
    select: { id: true, code: true, name: true, siteId: true },
  });
  if (machine === null) throw new MachineryEntityNotFoundError('MACHINE');
  if (!(await self.canOversee(actor, companyId, machine.siteId))) {
    throw new MachineryEntityNotFoundError('MACHINE');
  }
  if (filter.from !== undefined && filter.to !== undefined && filter.to <= filter.from) {
    fail('to', 'must be after from');
  }
  // An empty selection is an empty match set — never a widened unfiltered
  // timeline. `undefined` alone means "no kind filter".
  const kinds = filter.kinds !== undefined ? new Set(filter.kinds) : null;
  const kindAllowed = (action: string): boolean => {
    if (kinds === null) return true;
    return kinds.has(ACTION_KIND[action] ?? 'other');
  };
  // Kind filtering must be pushed INTO the per-source queries — filtering
  // post-merge would let a page under-fill (or end early) when a source's
  // bounded fetch is dominated by excluded kinds, silently truncating the
  // matching history. Actions whose kind is not selected are excluded by the
  // database, so every fetched row is a candidate and the merged top-`limit`
  // page is exact.
  const allowedActions =
    kinds === null ? null : Object.keys(ACTION_KIND).filter((a) => kinds.has(ACTION_KIND[a] ?? 'other'));
  // MachineEventType values share the taxonomy; 'CANCELLED' on machine events
  // means registration cancellation, not booking — remap for that source.
  const machineTypeAllowed = (type: string): boolean => {
    if (kinds === null) return true;
    const kind = type === 'CANCELLED' ? 'registration' : (ACTION_KIND[type] ?? 'registration');
    return kinds.has(kind);
  };
  const machineTypes =
    kinds === null
      ? null
      : ['CREATED','UPDATED','CATEGORY_REPINED','PHOTOS_CHANGED','DOCUMENT_ATTACHED','DOCUMENT_UPDATED','DOCUMENT_VERIFIED','DOCUMENT_REJECTED','SUBMITTED','REVIEW_STARTED','RETURNED','RESUBMITTED','REGISTERED','CANCELLED','REGISTER_STATE_CHANGED','QR_ISSUED','QR_REISSUED','QR_REVOKED'].filter(machineTypeAllowed);
  const wholeSourceIncluded = (kind: string): boolean => kinds === null || kinds.has(kind);
  const cursor = filter.cursor !== undefined ? decodeActivityCursor(filter.cursor) : undefined;
  const upper: Date | undefined = cursor?.at ?? filter.to;
  const lower = filter.from;
  const timeBound = (field: string) => (upper !== undefined ? { [field]: { lt: upper } } : {});
  const lowerBound = (field: string) => (lower !== undefined ? { [field]: { gte: lower } } : {});
  const take = filter.limit + 1;

  const allocations = await self.prisma.machineAllocation.findMany({
    where: {
      companyId,
      machineId,
      ...(filter.allocationId !== undefined ? { id: filter.allocationId } : {}),
    },
    select: { id: true, code: true, requestId: true },
  });
  const allocationIds = allocations.map((a) => a.id);
  const allocBy = new Map(allocations.map((a) => [a.id, a]));
  const requestIds = [
    ...new Set(allocations.flatMap((a) => (a.requestId === null ? [] : [a.requestId]))),
  ];

  const [machineEvents, allocationEvents, requestEvents, holds, placements, episodes, damageReports] =
    await Promise.all([
      filter.allocationId !== undefined || (machineTypes !== null && machineTypes.length === 0)
        ? Promise.resolve([])
        : self.prisma.machineEvent.findMany({
            where: { companyId, machineId, ...(machineTypes !== null ? { type: { in: machineTypes as never } } : {}), ...timeBound('createdAt'), ...lowerBound('createdAt') },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take,
          }),
      allocationIds.length === 0 || (allowedActions !== null && allowedActions.length === 0)
        ? Promise.resolve([])
        : self.prisma.machineAllocationEvent.findMany({
            where: {
              companyId,
              allocationId: { in: allocationIds },
              ...(allowedActions !== null ? { action: { in: allowedActions } } : {}),
              ...timeBound('createdAt'),
              ...lowerBound('createdAt'),
            },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take,
          }),
      filter.allocationId !== undefined || requestIds.length === 0 || (allowedActions !== null && allowedActions.length === 0)
        ? Promise.resolve([])
        : self.prisma.machineRequestEvent.findMany({
            where: {
              companyId,
              requestId: { in: requestIds },
              ...(allowedActions !== null ? { action: { in: allowedActions } } : {}),
              ...timeBound('createdAt'),
              ...lowerBound('createdAt'),
            },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take,
          }),
      !wholeSourceIncluded('hold')
        ? Promise.resolve([])
        : self.prisma.machineSafetyHold.findMany({
        where: { companyId, machineId, ...timeBound('appliedAt'), ...lowerBound('appliedAt') },
        orderBy: [{ appliedAt: 'desc' }, { id: 'desc' }],
        take,
      }),
      !(wholeSourceIncluded('maintenance') || wholeSourceIncluded('hold'))
        ? Promise.resolve([])
        : self.prisma.machinePlacement.findMany({
        where: { companyId, machineId, ...timeBound('placedAt'), ...lowerBound('placedAt') },
        orderBy: [{ placedAt: 'desc' }, { id: 'desc' }],
        take,
      }),
      !wholeSourceIncluded('maintenance')
        ? Promise.resolve([])
        : self.prisma.machineMaintenanceEpisode.findMany({
        where: { companyId, machineId, ...timeBound('createdAt'), ...lowerBound('createdAt') },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take,
      }),
      !wholeSourceIncluded('damage')
        ? Promise.resolve([])
        : self.prisma.machineDamageReport.findMany({
        where: {
          companyId,
          machineId,
          ...timeBound('serverRecordedAt'),
          ...lowerBound('serverRecordedAt'),
        },
        orderBy: [{ serverRecordedAt: 'desc' }, { id: 'desc' }],
        take,
      }),
    ]);

  // Actor resolution — employeeCode + displayName only, batched.
  const principalIds = new Set<string>();
  for (const e of machineEvents) if (e.actorPrincipalId !== null) principalIds.add(e.actorPrincipalId);
  for (const e of allocationEvents)
    if (e.actorPrincipalId !== null) principalIds.add(e.actorPrincipalId);
  for (const e of requestEvents) if (e.actorPrincipalId !== null) principalIds.add(e.actorPrincipalId);
  for (const h of holds) if (h.appliedByPrincipalId !== null) principalIds.add(h.appliedByPrincipalId);
  for (const p of placements) principalIds.add(p.placedByPrincipalId);
  const actors =
    principalIds.size === 0
      ? []
      : await self.prisma.employee.findMany({
          where: { companyId, principalId: { in: [...principalIds] } },
          select: { principalId: true, employeeCode: true, displayName: true },
        });
  const actorBy = new Map(actors.map((x) => [x.principalId, x]));
  const person = (pid: string | null) => {
    if (pid === null) return null;
    const e = actorBy.get(pid);
    return e === undefined ? null : { employeeCode: e.employeeCode, displayName: e.displayName };
  };

  const items: ActivityItem[] = [];
  for (const e of machineEvents) {
    if (!machineTypeAllowed(e.type)) continue;
    items.push({
      id: `me:${e.id}`,
      at: e.createdAt.toISOString(),
      kind: e.type === 'CANCELLED' ? 'registration' : (ACTION_KIND[e.type] ?? 'registration'),
      action: e.type,
      actor: person(e.actorPrincipalId),
      allocationId: null,
      allocationCode: null,
      requestId: null,
      summary: `machine ${e.type.toLowerCase().replace(/_/g, ' ')}`,
      refs: {},
      payload: e.payload,
    });
  }
  for (const e of allocationEvents) {
    if (!kindAllowed(e.action)) continue;
    const alloc = allocBy.get(e.allocationId);
    items.push({
      id: `ae:${e.id}`,
      at: e.createdAt.toISOString(),
      kind: ACTION_KIND[e.action] ?? 'other',
      action: e.action,
      actor: person(e.actorPrincipalId),
      allocationId: e.allocationId,
      allocationCode: alloc?.code ?? null,
      requestId: alloc?.requestId ?? null,
      summary: `${e.action.toLowerCase().replace(/_/g, ' ')} on ${alloc?.code ?? 'allocation'}`,
      refs: { fromStatus: e.fromStatus, toStatus: e.toStatus },
      payload: e.payloadJson,
    });
  }
  for (const e of requestEvents) {
    if (!kindAllowed(e.action)) continue;
    items.push({
      id: `re:${e.id}`,
      at: e.createdAt.toISOString(),
      kind: ACTION_KIND[e.action] ?? 'booking',
      action: e.action,
      actor: person(e.actorPrincipalId),
      allocationId: null,
      allocationCode: null,
      requestId: e.requestId,
      summary: `request ${e.action.toLowerCase().replace(/_/g, ' ')}`,
      refs: { fromStatus: e.fromStatus, toStatus: e.toStatus },
      payload: e.payloadJson,
    });
  }
  for (const h of holds) {
    if (!kindAllowed('MACHINE_SAFETY_HOLD_APPLIED')) continue;
    items.push({
      id: `hold:${h.id}`,
      at: h.appliedAt.toISOString(),
      kind: 'hold',
      action: 'SAFETY_HOLD',
      actor: person(h.appliedByPrincipalId),
      allocationId: null,
      allocationCode: null,
      requestId: null,
      summary: `safety hold (${h.source.toLowerCase().replace(/_/g, ' ')}) — ${h.status.toLowerCase()}`,
      refs: { holdId: h.id, source: h.source, provisional: h.provisional, status: h.status },
      payload: { reason: h.reason },
    });
  }
  for (const p of placements) {
    if (kinds !== null && !kinds.has('maintenance') && !kinds.has('hold')) continue;
    items.push({
      id: `pl:${p.id}`,
      at: p.placedAt.toISOString(),
      kind: 'maintenance',
      action: `PLACEMENT_${p.kind}`,
      actor: person(p.placedByPrincipalId),
      allocationId: null,
      allocationCode: null,
      requestId: null,
      summary: `placed in ${p.kind.toLowerCase()} — ${p.status.toLowerCase()}`,
      refs: {
        placementId: p.id,
        kind: p.kind,
        status: p.status,
        expectedReturnAt: p.expectedReturnAt?.toISOString() ?? null,
      },
      payload: { reason: p.reason },
    });
  }
  for (const ep of episodes) {
    if (kinds !== null && !kinds.has('maintenance')) continue;
    items.push({
      id: `ep:${ep.id}`,
      at: ep.createdAt.toISOString(),
      kind: 'maintenance',
      action: 'MAINTENANCE_EPISODE',
      actor: null,
      allocationId: null,
      allocationCode: null,
      requestId: null,
      summary: `maintenance episode — ${ep.status.toLowerCase().replace(/_/g, ' ')}`,
      refs: { episodeId: ep.id, status: ep.status },
      payload: null,
    });
  }
  for (const d of damageReports) {
    if (!kindAllowed('MACHINE_DAMAGE_REPORTED')) continue;
    items.push({
      id: `dmg:${d.id}`,
      at: d.serverRecordedAt.toISOString(),
      kind: 'damage',
      action: 'DAMAGE_REPORTED',
      actor: null,
      allocationId: null,
      allocationCode: null,
      requestId: null,
      summary: `damage reported — ${d.severity.toLowerCase()}`,
      refs: {
        damageReportId: d.id,
        severity: d.severity,
        observedAt: d.observedAt?.toISOString() ?? null,
      },
      // Never the free-text description or photo ids on the timeline — the
      // description opens through the typed damage-report read with its own
      // authority, and photos are document-guarded individually.
      payload: null,
    });
  }

  items.sort((x, y) => (x.at === y.at ? (x.id < y.id ? 1 : -1) : x.at < y.at ? 1 : -1));
  const page = items.slice(0, filter.limit);
  const lastOfPage = page[page.length - 1];
  const hasMore = items.length > filter.limit;
  return {
    items: page,
    nextCursor:
      hasMore && lastOfPage !== undefined
        ? encodeActivityCursor(new Date(lastOfPage.at), lastOfPage.id)
        : null,
    machine: { id: machine.id, code: machine.code, name: machine.name },
  };
}
