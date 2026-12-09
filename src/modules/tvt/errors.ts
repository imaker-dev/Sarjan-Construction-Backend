import {
  ConflictError,
  DomainValidationError,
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
