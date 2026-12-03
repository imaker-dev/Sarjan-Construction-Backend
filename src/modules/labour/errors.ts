import {
  ConflictError,
  DomainValidationError,
  NotFoundError,
} from '../../common/errors/app-error.js';

export class LabourEntityNotFoundError extends NotFoundError {
  constructor(entity: string) {
    super(`${entity} not found`);
  }
}

export class LabourValidationError extends DomainValidationError {
  constructor(field: string, reason: string) {
    super('LABOUR_VALIDATION_ERROR', `${field}: ${reason}`);
  }
}

export class LabourConflictError extends ConflictError {
  constructor(message = 'Labour record was modified concurrently') {
    super('LABOUR_CONFLICT', message);
  }
}

export class LabourDuplicateEngagementError extends ConflictError {
  constructor() {
    super(
      'LABOUR_DUPLICATE_ENGAGEMENT',
      'an ACTIVE labour engagement already exists for this worker at this site',
    );
  }
}

export class LabourTransitionError extends ConflictError {
  constructor(entity: string, from: string, to: string) {
    super('INVALID_LABOUR_TRANSITION', `Cannot transition ${entity} from ${from} to ${to}`);
  }
}
