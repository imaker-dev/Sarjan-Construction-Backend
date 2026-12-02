import {
  ConflictError,
  DomainValidationError,
  NotFoundError,
} from '../../common/errors/app-error.js';

export class SafetyEntityNotFoundError extends NotFoundError {
  constructor(entity: string) {
    super(`${entity} not found`);
  }
}

export class SafetyValidationError extends DomainValidationError {
  constructor(field: string, reason: string) {
    super('SAFETY_VALIDATION_ERROR', `${field}: ${reason}`);
  }
}

export class SafetyConflictError extends ConflictError {
  constructor(message = 'Safety record was modified concurrently') {
    super('SAFETY_CONFLICT', message);
  }
}

export class SafetyTransitionError extends ConflictError {
  constructor(entity: string, from: string, to: string) {
    super('INVALID_SAFETY_TRANSITION', `Cannot transition ${entity} from ${from} to ${to}`);
  }
}
