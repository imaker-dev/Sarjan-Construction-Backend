export interface DefaultSafetyRecordTypeTemplate {
  key: string;
  name: string;
  description: string;
  requireSafetyVerification: boolean;
  descriptor: {
    fields: readonly {
      key: string;
      type:
        | 'TEXT'
        | 'NUMBER'
        | 'DECIMAL'
        | 'DATE'
        | 'TIME'
        | 'SELECT'
        | 'MULTI_SELECT'
        | 'BOOLEAN';
      label: string;
      required?: boolean;
      constraints?: Record<string, unknown>;
    }[];
  };
}

/**
 * Default daily safety record types provisioned as ACTIVE (revision 1) for
 * every customer company at creation (and idempotently backfilled via
 * `npm run db:reconcile`). Keys follow KEY_RE (lowercase letters, digits,
 * hyphens) and descriptors conform strictly to `assertValidFormSchema`.
 */
export const DEFAULT_SAFETY_RECORD_TYPES: readonly DefaultSafetyRecordTypeTemplate[] = [
  {
    key: 'daily-safety-checklist',
    name: 'Daily Safety Checklist',
    description:
      'Routine daily site safety check covering PPE, housekeeping, barricading, and safe access.',
    requireSafetyVerification: false,
    descriptor: {
      fields: [
        {
          key: 'ppe_compliant',
          type: 'BOOLEAN',
          label: 'All workers wearing required PPE',
          required: true,
        },
        {
          key: 'housekeeping_ok',
          type: 'BOOLEAN',
          label: 'Site housekeeping and safe access maintained',
          required: true,
        },
        {
          key: 'barricading_ok',
          type: 'BOOLEAN',
          label: 'Edges, openings, and hazard zones barricaded',
          required: true,
        },
        {
          key: 'observations',
          type: 'TEXT',
          label: 'Observations / Remarks',
          required: false,
          constraints: { maxLength: 2000 },
        },
      ],
    },
  },
  {
    key: 'toolbox-talk-record',
    name: 'Toolbox Talk Record',
    description:
      'Daily pre-work safety briefing record and key hazard reminders communicated to site teams.',
    requireSafetyVerification: false,
    descriptor: {
      fields: [
        {
          key: 'topic',
          type: 'TEXT',
          label: 'Briefing Topic',
          required: true,
          constraints: { maxLength: 200 },
        },
        {
          key: 'attendee_count',
          type: 'NUMBER',
          label: 'Workers Attended',
          required: true,
          constraints: { min: 0, integerOnly: true },
        },
        {
          key: 'key_points',
          type: 'TEXT',
          label: 'Key Safety Points Discussed',
          required: false,
          constraints: { maxLength: 2000 },
        },
      ],
    },
  },
  {
    key: 'work-at-height-check',
    name: 'Work at Height & Scaffolding Check',
    description:
      'Verification of harnesses, lifelines, guardrails, toe boards, and scaffold stability before elevated work.',
    requireSafetyVerification: true,
    descriptor: {
      fields: [
        {
          key: 'harness_verified',
          type: 'BOOLEAN',
          label: 'Safety harnesses and lifelines verified',
          required: true,
        },
        {
          key: 'scaffold_tagged',
          type: 'BOOLEAN',
          label: 'Scaffold inspected and tagged safe',
          required: true,
        },
        {
          key: 'guardrails_ok',
          type: 'BOOLEAN',
          label: 'Guardrails and toe boards intact',
          required: true,
        },
        {
          key: 'remarks',
          type: 'TEXT',
          label: 'Remarks',
          required: false,
          constraints: { maxLength: 2000 },
        },
      ],
    },
  },
  {
    key: 'electrical-safety-check',
    name: 'Electrical & LOTO Safety Check',
    description:
      'Inspection of distribution boards, earthing, ELCB/RCCB protection, cables, and lockout/tagout compliance.',
    requireSafetyVerification: true,
    descriptor: {
      fields: [
        {
          key: 'elcb_tested',
          type: 'BOOLEAN',
          label: 'ELCB/RCCB protection tested and working',
          required: true,
        },
        {
          key: 'cables_safe',
          type: 'BOOLEAN',
          label: 'Cables insulated, elevated, and undamaged',
          required: true,
        },
        {
          key: 'earthing_ok',
          type: 'BOOLEAN',
          label: 'Distribution boards properly earthed',
          required: true,
        },
        {
          key: 'remarks',
          type: 'TEXT',
          label: 'Remarks',
          required: false,
          constraints: { maxLength: 2000 },
        },
      ],
    },
  },
  {
    key: 'excavation-safety-check',
    name: 'Excavation & Trench Safety Check',
    description:
      'Daily check of shoring, benching, edge barricading, dewatering, and safe entry/exit ramps.',
    requireSafetyVerification: false,
    descriptor: {
      fields: [
        {
          key: 'shoring_ok',
          type: 'BOOLEAN',
          label: 'Shoring / benching in place and stable',
          required: true,
        },
        {
          key: 'barricading_ok',
          type: 'BOOLEAN',
          label: 'Edge barricading and signage installed',
          required: true,
        },
        {
          key: 'access_safe',
          type: 'BOOLEAN',
          label: 'Safe entry/exit ladder or ramp available',
          required: true,
        },
        {
          key: 'remarks',
          type: 'TEXT',
          label: 'Remarks',
          required: false,
          constraints: { maxLength: 2000 },
        },
      ],
    },
  },
];
