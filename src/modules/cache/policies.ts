// Route cache policy table — the complete GET inventory classification.
//
// Every registered GET route resolves through `classifyGetRoute` to either a
// namespace policy (cacheable / conditionally cacheable) or an exclusion with
// a reason. Matching is longest-prefix-first against the registered route
// pattern ("/api/v1/..."), with suffix/infix exclusion predicates evaluated
// before any prefix grant. The integration suite asserts coverage: a new GET
// route that matches no rule fails loudly instead of silently running
// uncached-or-unsafely-cached.
//
// TTL philosophy: masters/config long (300s), operational reads short (60s),
// time-boundary surfaces (availability, live sessions, schedule grids)
// shortest (30s). TTL is only the fallback — domain generations invalidate
// on committed mutations, so a 60s TTL means "at most 60s of drift for
// time-based transitions that no row write can signal".

import type { RouteCacheClass } from './types.js';

interface PrefixRule {
  prefix: string;
  ns: string;
  ttlSec: number;
  domains: string[];
}

const P = '/api/v1';

// ---------------------------------------------------------------------------
// Exclusions — evaluated BEFORE prefix rules. Each returns its reason when it
// matches; the first matching rule wins.
// ---------------------------------------------------------------------------
const EXCLUSIONS: { test: (p: string) => boolean; reason: string }[] = [
  {
    test: (p) =>
      p === `${P}/health` ||
      p === `${P}/ready` ||
      p === '/docs' ||
      p.startsWith('/docs/') ||
      p.startsWith('/documentation'),
    reason: 'liveness/docs — unauthenticated infrastructure, not data',
  },
  {
    test: (p) => p.startsWith(`${P}/auth/`),
    reason: 'authentication/session surface — never response-cached (auth/me has its dedicated profile cache)',
  },
  {
    test: (p) => p === `${P}/notifications/stream`,
    reason: 'WebSocket upgrade — not a JSON response',
  },
  {
    test: (p) => p === `${P}/notifications` || p === `${P}/notifications/unread-count`,
    reason: 'realtime notification feed — freshness expectation exceeds cache value',
  },
  {
    test: (p) => p.startsWith(`${P}/platform/`),
    reason: 'platform-operator scope has no tenant partition — excluded pending a dedicated isolation review',
  },
  {
    test: (p) => p === `${P}/media/:id`,
    reason: 'private file stream — bytes, not JSON',
  },
  {
    test: (p) => p.endsWith('/download') || p.endsWith('.pdf') || p.endsWith('/pdf') || p.endsWith('/photo') || p.endsWith('/print') || p.endsWith('/export') || p.endsWith('/logo') || p.endsWith('/card') || p.endsWith('/card.pdf'),
    reason: 'file/stream/export/PDF payload — non-JSON response or signed-URL body',
  },
  {
    test: (p) => p.endsWith('/signed-document') || p.includes('/documents/:documentId') || p.includes('/documents/:docId') || p.includes('/docId/download'),
    reason: 'signed-URL or document-bytes payload — short-lived signatures must not be replayed from cache',
  },
  {
    test: (p) => p.includes('/preview') || p === `${P}/schedules/preview`,
    reason: 'preview/simulation compute — evaluated live, not a stored projection',
  },
  {
    test: (p) => p === `${P}/labours/lookup` || p === `${P}/machines/lookup` || p === `${P}/machines/resolve`,
    reason: 'identity/QR lookup — lookup inputs act as bearer material; never keyed or replayed',
  },
  {
    test: (p) => p === `${P}/attendance/tvt-reminders`,
    reason: 'reminder queue state — realtime worker-facing data',
  },
];

// ---------------------------------------------------------------------------
// Cacheable prefix rules — longest prefix wins.
// ---------------------------------------------------------------------------
const RULES: PrefixRule[] = [
  // -- Fuel (pickers depend on org/employee; ledger reads change via dom:fuel)
  { prefix: `${P}/machinery/fuel/sites`, ns: 'fuel-sites', ttlSec: 60, domains: ['org'] },
  {
    prefix: `${P}/machinery/fuel/recipients`,
    ns: 'fuel-recipients',
    ttlSec: 60,
    domains: ['employee', 'org', 'machinery'],
  },
  { prefix: `${P}/machinery/fuel/settings`, ns: 'fuel-config', ttlSec: 300, domains: ['fuel'] },
  { prefix: `${P}/machinery/fuel/`, ns: 'fuel', ttlSec: 60, domains: ['fuel'] },

  // -- Dashboards -----------------------------------------------------------
  {
    prefix: `${P}/safety/dashboard/`,
    ns: 'safety-dashboard',
    ttlSec: 60,
    domains: ['safety', 'machinery', 'labour', 'attendance', 'tvt', 'document', 'org'],
  },
  {
    prefix: `${P}/machinery/dashboard/`,
    ns: 'machinery-dashboard',
    ttlSec: 60,
    domains: ['machinery', 'fuel'],
  },
  {
    prefix: `${P}/dashboard/`,
    ns: 'dashboard',
    ttlSec: 60,
    domains: ['finance', 'attendance', 'leave', 'org'],
  },

  // -- Safety domain ---------------------------------------------------------
  { prefix: `${P}/safety/record-types`, ns: 'master', ttlSec: 300, domains: ['safety'] },
  { prefix: `${P}/safety/`, ns: 'safety', ttlSec: 60, domains: ['safety'] },

  // -- Machinery --------------------------------------------------------------
  // Time-boundary surfaces — short TTL bounds drift where no write signals
  // (slot becomes current, booking goes overdue, hold expires).
  { prefix: `${P}/machines/availability`, ns: 'availability', ttlSec: 30, domains: ['machinery'] },
  { prefix: `${P}/machines/:id/availability`, ns: 'availability', ttlSec: 30, domains: ['machinery'] },
  { prefix: `${P}/machines/:id/schedule`, ns: 'availability', ttlSec: 30, domains: ['machinery'] },
  { prefix: `${P}/machines/:id/readiness`, ns: 'availability', ttlSec: 30, domains: ['machinery'] },
  { prefix: `${P}/machinery/schedule/`, ns: 'availability', ttlSec: 30, domains: ['machinery'] },
  { prefix: `${P}/machinery-categories/:id/availability`, ns: 'availability', ttlSec: 30, domains: ['machinery'] },
  { prefix: `${P}/machinery-categories/:id/effective-availability`, ns: 'availability', ttlSec: 30, domains: ['machinery'] },
  { prefix: `${P}/machinery/booking-settings`, ns: 'master', ttlSec: 300, domains: ['machinery'] },
  { prefix: `${P}/machinery-document-types`, ns: 'master', ttlSec: 300, domains: ['machinery'] },
  { prefix: `${P}/machinery/health/library`, ns: 'master', ttlSec: 300, domains: ['machinery'] },
  { prefix: `${P}/machinery/health/checklist-templates`, ns: 'master', ttlSec: 300, domains: ['machinery'] },
  { prefix: `${P}/machinery/health/`, ns: 'machinery', ttlSec: 120, domains: ['machinery'] },
  { prefix: `${P}/machinery/competency-applicabilities`, ns: 'machinery', ttlSec: 120, domains: ['machinery'] },
  { prefix: `${P}/machinery/examination-requirements`, ns: 'machinery', ttlSec: 120, domains: ['machinery'] },
  { prefix: `${P}/machinery/inspection/`, ns: 'machinery', ttlSec: 60, domains: ['machinery'] },
  { prefix: `${P}/machinery/monitoring/`, ns: 'machinery', ttlSec: 60, domains: ['machinery'] },
  { prefix: `${P}/machinery/oversight/`, ns: 'machinery', ttlSec: 60, domains: ['machinery'] },
  { prefix: `${P}/machinery-allocations`, ns: 'machinery', ttlSec: 60, domains: ['machinery'] },
  { prefix: `${P}/machinery-categories`, ns: 'machinery', ttlSec: 120, domains: ['machinery'] },
  { prefix: `${P}/machinery-operators`, ns: 'machinery', ttlSec: 60, domains: ['machinery'] },
  { prefix: `${P}/machinery-providers`, ns: 'machinery', ttlSec: 120, domains: ['machinery'] },
  { prefix: `${P}/machinery-requests`, ns: 'machinery', ttlSec: 60, domains: ['machinery'] },
  { prefix: `${P}/machinery-completion-reviews`, ns: 'machinery', ttlSec: 120, domains: ['machinery'] },
  { prefix: `${P}/machines`, ns: 'machinery', ttlSec: 60, domains: ['machinery'] },

  // -- TVT ---------------------------------------------------------------------
  { prefix: `${P}/tvt/`, ns: 'tvt', ttlSec: 60, domains: ['tvt'] },

  // -- Attendance ----------------------------------------------------------------
  { prefix: `${P}/attendance/policies`, ns: 'master', ttlSec: 300, domains: ['attendance'] },
  { prefix: `${P}/attendance/sessions/active`, ns: 'attendance', ttlSec: 30, domains: ['attendance'] },
  { prefix: `${P}/attendance/daily-summary`, ns: 'attendance', ttlSec: 30, domains: ['attendance'] },
  { prefix: `${P}/attendance/site-register`, ns: 'attendance', ttlSec: 30, domains: ['attendance'] },
  { prefix: `${P}/attendance/`, ns: 'attendance', ttlSec: 60, domains: ['attendance'] },

  // -- Leave -----------------------------------------------------------------------
  { prefix: `${P}/leave/policies`, ns: 'master', ttlSec: 300, domains: ['leave'] },
  { prefix: `${P}/leave/types`, ns: 'master', ttlSec: 300, domains: ['leave'] },
  { prefix: `${P}/leave/`, ns: 'leave', ttlSec: 60, domains: ['leave'] },

  // -- Labour -----------------------------------------------------------------------
  // 'document': contractor/labour document-register routes embed document rows
  // — dom:document writes must invalidate them.
  { prefix: `${P}/labour-contractors`, ns: 'labour', ttlSec: 120, domains: ['labour', 'document'] },
  { prefix: `${P}/labours`, ns: 'labour', ttlSec: 120, domains: ['labour', 'document'] },

  // -- Org / workforce structure ------------------------------------------------------
  { prefix: `${P}/org/sites/effective-operations`, ns: 'org', ttlSec: 60, domains: ['org'] },
  { prefix: `${P}/org/projects/:id/effective-operations`, ns: 'org', ttlSec: 60, domains: ['org'] },
  // 'document': /org/sites|projects/:id/documents list the register — dom:document
  // bumps must invalidate them.
  { prefix: `${P}/org/`, ns: 'org', ttlSec: 120, domains: ['org', 'document'] },
  // 'document': /employees/:id/documents + /employees/documents/expiring embed
  // employeeDocument rows — dom:document bumps must invalidate them.
  { prefix: `${P}/employees`, ns: 'org', ttlSec: 120, domains: ['org', 'document'] },
  { prefix: `${P}/departments`, ns: 'org', ttlSec: 120, domains: ['org'] },
  { prefix: `${P}/roles`, ns: 'master', ttlSec: 300, domains: ['org'] },
  { prefix: `${P}/operations`, ns: 'master', ttlSec: 300, domains: ['org'] },
  { prefix: `${P}/profile`, ns: 'org', ttlSec: 120, domains: ['org'] },
  { prefix: `${P}/me/`, ns: 'org', ttlSec: 120, domains: ['org', 'document'] },
  { prefix: `${P}/company/`, ns: 'org', ttlSec: 120, domains: ['org'] },
  { prefix: `${P}/sequences`, ns: 'master', ttlSec: 300, domains: ['org'] },
  { prefix: `${P}/forms`, ns: 'master', ttlSec: 300, domains: ['org'] },
  { prefix: `${P}/holiday-calendars`, ns: 'master', ttlSec: 300, domains: ['org'] },
  { prefix: `${P}/holiday-categories`, ns: 'master', ttlSec: 300, domains: ['org'] },
  { prefix: `${P}/mail/config`, ns: 'master', ttlSec: 300, domains: ['org'] },

  // -- Finance / wallet ------------------------------------------------------------------
  { prefix: `${P}/finance/`, ns: 'finance', ttlSec: 60, domains: ['finance', 'approval'] },
  { prefix: `${P}/sites/:siteId/wallet`, ns: 'wallet', ttlSec: 60, domains: ['wallet', 'finance'] },
  { prefix: `${P}/approval-tasks`, ns: 'approval', ttlSec: 60, domains: ['approval'] },

  // -- Schedules / audit / compliance -------------------------------------------------------
  { prefix: `${P}/schedules`, ns: 'schedule', ttlSec: 120, domains: ['schedule'] },
  { prefix: `${P}/audit-logs`, ns: 'audit', ttlSec: 60, domains: ['audit'] },
  { prefix: `${P}/compliance-records`, ns: 'compliance', ttlSec: 60, domains: ['compliance'] },
];

const SORTED = [...RULES].sort((a, b) => b.prefix.length - a.prefix.length);

/** Classify one registered GET route path ("/api/v1/..."). Returns null when
 *  no rule matches — callers must treat null as a coverage failure, not a
 *  silent default. */
export function classifyGetRoute(path: string): RouteCacheClass | null {
  for (const ex of EXCLUSIONS) {
    if (ex.test(path)) return { kind: 'excluded', reason: ex.reason };
  }
  const hit = SORTED.find((r) => path === r.prefix || path.startsWith(r.prefix));
  if (hit === undefined) return null;
  return { kind: 'cached', ns: hit.ns, ttlSec: hit.ttlSec, domains: hit.domains };
}

/** Every namespace used by the table — drives config override validation. */
export const CACHE_NAMESPACES: readonly string[] = [
  ...new Set(RULES.map((r) => r.ns)),
];
