import { Type, type Static } from '@sinclair/typebox';

export const SEQUENCE_ENTITY_KEYS = [
  'HEAD_OFFICE',
  'PROJECT',
  'SITE',
  'DEPARTMENT',
  'EMPLOYEE',
  'CONTRACTOR',
  'SUBCONTRACTOR',
  'LABOUR',
  'CASH_VOUCHER',
  'PROJECT_BUDGET',
  'LEAVE_TYPE',
  'HOLIDAY_CALENDAR',
  'SAFETY_HAZARD',
  'SAFETY_INCIDENT',
  'MACHINE',
  'MACHINE_HEALTH_REPORT',
  'MACHINE_REQUEST',
  'MACHINE_ALLOCATION',
  'MACHINE_FUEL_REQUEST',
  'MACHINE_FUEL_ISSUE',
] as const;

export type SequenceEntityKey = (typeof SEQUENCE_ENTITY_KEYS)[number];

export const SEQUENCE_RESET_POLICIES = ['NEVER', 'YEARLY', 'MONTHLY'] as const;
export type SequenceResetPolicy = (typeof SEQUENCE_RESET_POLICIES)[number];

export interface SequenceDefaults {
  entityKey: SequenceEntityKey;
  label: string;
  domain: string;
  prefix: string;
  separator: string;
  tokenPattern: string | null;
  padding: number;
  resetPolicy: SequenceResetPolicy;
  allowManualOverride: boolean;
}

export const PREDEFINED_SEQUENCES: readonly SequenceDefaults[] = [
  {
    entityKey: 'HEAD_OFFICE',
    label: 'Head Office',
    domain: 'ORG',
    prefix: 'HO',
    separator: '-',
    tokenPattern: null,
    padding: 3,
    resetPolicy: 'NEVER',
    allowManualOverride: true,
  },
  {
    entityKey: 'PROJECT',
    label: 'Project',
    domain: 'ORG',
    prefix: 'PRJ',
    separator: '-',
    tokenPattern: null,
    padding: 4,
    resetPolicy: 'NEVER',
    allowManualOverride: true,
  },
  {
    entityKey: 'SITE',
    label: 'Site',
    domain: 'ORG',
    prefix: 'SITE',
    separator: '-',
    tokenPattern: '{PROJ}',
    padding: 3,
    resetPolicy: 'NEVER',
    allowManualOverride: true,
  },
  {
    entityKey: 'DEPARTMENT',
    label: 'Department',
    domain: 'ORG',
    prefix: 'DEPT',
    separator: '-',
    tokenPattern: null,
    padding: 3,
    resetPolicy: 'NEVER',
    allowManualOverride: true,
  },
  {
    entityKey: 'EMPLOYEE',
    label: 'Employee (Staff)',
    domain: 'WORKFORCE',
    prefix: 'EMP',
    separator: '-',
    tokenPattern: null,
    padding: 4,
    resetPolicy: 'NEVER',
    allowManualOverride: true,
  },
  {
    entityKey: 'CONTRACTOR',
    label: 'Contractor',
    domain: 'LABOUR',
    prefix: 'CON',
    separator: '-',
    tokenPattern: null,
    padding: 4,
    resetPolicy: 'NEVER',
    allowManualOverride: true,
  },
  {
    entityKey: 'SUBCONTRACTOR',
    label: 'Subcontractor',
    domain: 'LABOUR',
    prefix: 'SUB',
    separator: '-',
    tokenPattern: null,
    padding: 4,
    resetPolicy: 'NEVER',
    allowManualOverride: true,
  },
  {
    entityKey: 'LABOUR',
    label: 'Labour Worker & Card',
    domain: 'LABOUR',
    prefix: 'LAB',
    separator: '-',
    tokenPattern: null,
    padding: 5,
    resetPolicy: 'NEVER',
    allowManualOverride: false,
  },
  {
    entityKey: 'CASH_VOUCHER',
    label: 'Cash Voucher',
    domain: 'FINANCE',
    prefix: 'CV',
    separator: '-',
    tokenPattern: null,
    padding: 6,
    resetPolicy: 'NEVER',
    allowManualOverride: false,
  },
  {
    entityKey: 'PROJECT_BUDGET',
    label: 'Project Budget',
    domain: 'FINANCE',
    prefix: 'BUD',
    separator: '-',
    tokenPattern: '{YYYY}',
    padding: 4,
    resetPolicy: 'YEARLY',
    allowManualOverride: true,
  },
  {
    entityKey: 'LEAVE_TYPE',
    label: 'Leave Type',
    domain: 'LEAVE',
    prefix: 'LV',
    separator: '-',
    tokenPattern: null,
    padding: 3,
    resetPolicy: 'NEVER',
    allowManualOverride: true,
  },
  {
    entityKey: 'HOLIDAY_CALENDAR',
    label: 'Holiday Calendar',
    domain: 'SCHEDULE',
    prefix: 'HC',
    separator: '-',
    tokenPattern: null,
    padding: 3,
    resetPolicy: 'NEVER',
    allowManualOverride: true,
  },
  {
    entityKey: 'SAFETY_HAZARD',
    label: 'Safety Hazard',
    domain: 'SAFETY',
    prefix: 'HAZ',
    separator: '-',
    tokenPattern: '{YYYY}',
    padding: 5,
    resetPolicy: 'YEARLY',
    allowManualOverride: false,
  },
  {
    entityKey: 'SAFETY_INCIDENT',
    label: 'Safety Incident / Near-Miss',
    domain: 'SAFETY',
    prefix: 'INC',
    separator: '-',
    tokenPattern: '{YYYY}',
    padding: 5,
    resetPolicy: 'YEARLY',
    allowManualOverride: false,
  },
  {
    entityKey: 'MACHINE',
    label: 'Machine',
    domain: 'MACHINERY',
    prefix: 'MCH',
    separator: '-',
    tokenPattern: null,
    padding: 5,
    resetPolicy: 'NEVER',
    // Machine codes are permanent identity anchors allocated at draft
    // creation — never year-reset, never manually invented. Non-gapless by
    // design: cancelled drafts burn numbers harmlessly.
    allowManualOverride: false,
  },
  {
    entityKey: 'MACHINE_HEALTH_REPORT',
    label: 'Machine Health Report',
    domain: 'MACHINERY',
    prefix: 'MIR',
    separator: '-',
    tokenPattern: null,
    padding: 5,
    resetPolicy: 'NEVER',
    allowManualOverride: false,
  },
  {
    entityKey: 'MACHINE_REQUEST',
    label: 'Machine Request',
    domain: 'MACHINERY',
    prefix: 'MR',
    separator: '-',
    tokenPattern: null,
    padding: 5,
    resetPolicy: 'NEVER',
    allowManualOverride: false,
  },
  {
    entityKey: 'MACHINE_ALLOCATION',
    label: 'Machine Allocation',
    domain: 'MACHINERY',
    prefix: 'AL',
    separator: '-',
    tokenPattern: null,
    padding: 5,
    resetPolicy: 'NEVER',
    allowManualOverride: false,
  },
  {
    entityKey: 'MACHINE_FUEL_REQUEST',
    label: 'Machine Fuel Request',
    domain: 'MACHINERY',
    prefix: 'FR',
    separator: '-',
    tokenPattern: null,
    padding: 5,
    resetPolicy: 'NEVER',
    allowManualOverride: false,
  },
  {
    entityKey: 'MACHINE_FUEL_ISSUE',
    label: 'Machine Fuel Issue',
    domain: 'MACHINERY',
    prefix: 'FI',
    separator: '-',
    tokenPattern: null,
    padding: 5,
    resetPolicy: 'NEVER',
    allowManualOverride: false,
  },
];

export const SequenceEntityKeyEnum = Type.Union(SEQUENCE_ENTITY_KEYS.map((k) => Type.Literal(k)));

export const SequenceResetPolicyEnum = Type.Union(
  SEQUENCE_RESET_POLICIES.map((p) => Type.Literal(p)),
);

export const SequenceParams = Type.Object({
  entityKey: SequenceEntityKeyEnum,
});

export const UpdateSequenceBody = Type.Object(
  {
    prefix: Type.Optional(Type.String({ minLength: 1, maxLength: 16 })),
    separator: Type.Optional(Type.String({ minLength: 0, maxLength: 4 })),
    tokenPattern: Type.Optional(Type.Union([Type.String({ maxLength: 60 }), Type.Null()])),
    padding: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
    nextNumber: Type.Optional(Type.Integer({ minimum: 1 })),
    resetPolicy: Type.Optional(SequenceResetPolicyEnum),
    allowManualOverride: Type.Optional(Type.Boolean()),
    isActive: Type.Optional(Type.Boolean()),
    expectedVersion: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

export const PreviewSequenceBody = Type.Object(
  {
    prefix: Type.Optional(Type.String({ minLength: 1, maxLength: 16 })),
    separator: Type.Optional(Type.String({ minLength: 0, maxLength: 4 })),
    tokenPattern: Type.Optional(Type.Union([Type.String({ maxLength: 60 }), Type.Null()])),
    padding: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
    nextNumber: Type.Optional(Type.Integer({ minimum: 1 })),
    companyCode: Type.Optional(Type.String({ maxLength: 20 })),
    projectCode: Type.Optional(Type.String({ maxLength: 30 })),
    siteCode: Type.Optional(Type.String({ maxLength: 30 })),
  },
  { additionalProperties: false },
);

export type UpdateSequenceInput = Static<typeof UpdateSequenceBody>;
export type PreviewSequenceInput = Static<typeof PreviewSequenceBody>;

export interface CodeSequenceRecord {
  id: string;
  companyId: string;
  entityKey: SequenceEntityKey;
  prefix: string;
  separator: string;
  tokenPattern: string | null;
  padding: number;
  nextNumber: bigint;
  resetPolicy: SequenceResetPolicy;
  lastResetPeriod: string | null;
  allowManualOverride: boolean;
  isActive: boolean;
  updatedByPrincipalId: string | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface SequenceContext {
  companyCode?: string | null;
  projectCode?: string | null;
  siteCode?: string | null;
  now?: Date;
}

export function currentResetPeriod(policy: SequenceResetPolicy, now: Date): string | null {
  if (policy === 'NEVER') return null;
  const year = String(now.getUTCFullYear());
  if (policy === 'YEARLY') return year;
  const month = String(now.getUTCMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

export function formatSequenceCode(
  cfg: {
    prefix: string;
    separator: string;
    tokenPattern: string | null;
    padding: number;
  },
  serial: bigint | number,
  ctx: SequenceContext = {},
): string {
  const now = ctx.now ?? new Date();
  const yyyy = String(now.getUTCFullYear());
  const yy = yyyy.slice(-2);
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');

  const parts: string[] = [];
  const prefix = cfg.prefix.trim().toUpperCase();
  if (prefix.length > 0) parts.push(prefix);

  if (cfg.tokenPattern !== null && cfg.tokenPattern.trim().length > 0) {
    const resolved = cfg.tokenPattern
      .replace(/\{COMP\}/gi, (ctx.companyCode ?? 'COMP').trim().toUpperCase())
      .replace(/\{PROJ\}/gi, (ctx.projectCode ?? 'PRJ').trim().toUpperCase())
      .replace(/\{SITE\}/gi, (ctx.siteCode ?? 'SITE').trim().toUpperCase())
      .replace(/\{YYYY\}/gi, yyyy)
      .replace(/\{YY\}/gi, yy)
      .replace(/\{MM\}/gi, mm)
      .replace(/^[-/_.\s]+|[-/_.\s]+$/g, '');
    if (resolved.length > 0) parts.push(resolved);
  }

  parts.push(serial.toString().padStart(cfg.padding, '0'));
  return parts.join(cfg.separator);
}
