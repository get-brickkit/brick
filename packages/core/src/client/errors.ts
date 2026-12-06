// The errors a Brick server sends and the typed client rebuilds. Browser-safe.

/** What an action or socket declares for one error code. */
export interface ErrorDefinition {
  status?: number;
  message: string;
}

export interface ValidationErrorItem {
  path: string;
  message: string;
  type?: number;
}

function withoutRejectedValue({
  path,
  message,
  type,
}: ValidationErrorItem): ValidationErrorItem {
  return { path, message, type };
}

export class ValidationError extends Error {
  readonly code = "VALIDATION_FAILED";
  readonly status: number;
  readonly errors: ValidationErrorItem[];

  constructor(
    message: string,
    errors: ValidationErrorItem[] = [],
    status = 400,
  ) {
    super(message);
    this.name = "ValidationError";
    this.status = status;
    this.errors = errors.map(withoutRejectedValue);
  }

  toJSON() {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      status: this.status,
      errors: this.errors,
    };
  }
}

export class ActionExecutionError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: unknown;

  constructor(
    code: string,
    message: string,
    status = 400,
    details?: unknown,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ActionExecutionError";
    this.code = code;
    this.status = status;
    this.details = details;
  }

  toJSON() {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      status: this.status,
      details: this.details,
    };
  }
}
