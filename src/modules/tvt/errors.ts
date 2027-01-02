import {
  ConflictError,
  DetailedValidationError,
  DomainValidationError,
  ForbiddenError,
  NotFoundError,
} from '../../common/errors/app-error.js';

export class TvtEntityNotFoundError extends NotFoundError {
  constructor(entity: string) {
    super(`${entity} not found`);
  }
}

export class TvtValidationError extends DomainValidationError {
  constructor(field: string, reason: string) {
    super('TVT_VALIDATION_ERROR', `${field}: ${reason}`);
  }
}

export class TvtConflictError extends ConflictError {
  constructor(message = 'TVT session was modified concurrently') {
    super('TVT_CONFLICT', message);
  }
}

export class TvtTransitionError extends ConflictError {
  constructor(from: string, to: string) {
    super('TVT_INVALID_TRANSITION', `Cannot transition TVT session from ${from} to ${to}`);
  }
}

/** Attendance write attempted outside an open session window. */
export class TvtSessionNotOpenError extends ConflictError {
  constructor(status: string) {
    super('TVT_SESSION_NOT_OPEN', `TVT session is ${status} — attendance is closed`);
  }
}

/** Attendance write attempted after the configured session end — rejects on
 *  server time even if the auto-close worker has not run yet. */
export class TvtAttendanceDeadlineError extends ConflictError {
  constructor() {
    super(
      'TVT_ATTENDANCE_DEADLINE_PASSED',
      'The configured session end has passed — attendance is closed',
    );
  }
}

/** Chosen responsible employee fails the server-side eligibility rules.
 *  `reasons` is the actionable detail list for the UI. */
export class TvtAssigneeIneligibleError extends DetailedValidationError {
  constructor(reasons: string[]) {
    super(
      'TVT_ASSIGNEE_INELIGIBLE',
      'The selected employee cannot be assigned responsibility for this session',
      { reasons },
    );
  }
}

/** Actor is not the session's currently assigned responsible employee. */
export class TvtNotAssigneeError extends ForbiddenError {
  constructor() {
    super(
      'TVT_NOT_ASSIGNEE',
      'This session is assigned to a different responsible employee',
    );
  }
}
