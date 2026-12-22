import { AppError } from '../../common/errors/app-error.js';

/** Domain validation failure (422) — field-scoped, mirrors OrgValidationError semantics. */
export class MachineryValidationError extends AppError {
  readonly field: string;
  constructor(field: string, message: string) {
    super(422, 'MACHINERY_VALIDATION', `${field}: ${message}`);
    this.field = field;
  }
}

export class MachineryEntityNotFoundError extends AppError {
  constructor(entity: string) {
    super(404, 'MACHINERY_NOT_FOUND', `${entity} not found`);
  }
}

export class MachineryConflictError extends AppError {
  constructor(message: string) {
    super(409, 'MACHINERY_CONFLICT', message);
  }
}

/** Checklist weakening requires independent review before it may proceed. */
export class MachineryWeakeningReviewRequiredError extends AppError {
  readonly findings: string;
  constructor(detail: string) {
    super(409, 'WEAKENING_REVIEW_REQUIRED', detail);
    this.findings = detail;
  }
}

/** Optimistic-concurrency mismatch on expectedVersion. */
export class MachineryVersionConflictError extends AppError {
  constructor() {
    super(409, 'MACHINERY_VERSION_CONFLICT', 'the record changed — reload and retry');
  }
}

/** Idempotency-key replay carrying a different payload fingerprint. */
export class MachineryIdempotencyConflictError extends AppError {
  constructor() {
    super(
      409,
      'MACHINERY_IDEMPOTENCY_CONFLICT',
      'idempotency key was already used with a different payload',
    );
  }
}

/** Illegal lifecycle transition. */
export class MachineryTransitionError extends AppError {
  constructor(message: string) {
    super(409, 'MACHINERY_TRANSITION', message);
  }
}

/** Confirmed identity collision — same normalized manufacturer+serial+category already registered. */
export class MachineryIdentityCollisionError extends AppError {
  constructor() {
    super(
      409,
      'MACHINERY_IDENTITY_COLLISION',
      'a machine with this manufacturer, serial number, and category already exists',
    );
  }
}

/** Submission completeness failure — lists every missing/invalid required item. */
export class MachinerySubmissionIncompleteError extends AppError {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(422, 'MACHINERY_SUBMISSION_INCOMPLETE', `submission incomplete: ${problems.join('; ')}`);
    this.problems = problems;
  }
}

/** Self-approval is prohibited even when every operation is held. */
export class MachinerySelfApprovalError extends AppError {
  constructor() {
    super(403, 'MACHINERY_SELF_APPROVAL', 'a submission cannot be reviewed by its own submitter');
  }
}
