import { Cause, Data, Effect, Result } from "effect";

/** The codes every action can raise, with their status and default message. The same as `@brickkit/core`. */
export const STANDARD_ERRORS = {
  BAD_REQUEST: { status: 400, message: "Bad Request" },
  UNAUTHORIZED: { status: 401, message: "Unauthorized" },
  FORBIDDEN: { status: 403, message: "Forbidden" },
  NOT_FOUND: { status: 404, message: "Not Found" },
  CONFLICT: { status: 409, message: "Conflict" },
  RATE_LIMITED: { status: 429, message: "Too Many Requests" },
  INTERNAL_SERVER_ERROR: { status: 500, message: "Internal Server Error" },
} as const;

export type StandardErrorCode = keyof typeof STANDARD_ERRORS;

/** A declared failure of an action: a `code`, an HTTP `status`, and optional `details`. */
export class BrickError extends Data.TaggedError("BrickError")<{
  readonly code: string;
  readonly message: string;
  readonly status: number;
  readonly details?: unknown;
}> {}

/** One reason an input or output failed its schema: a JSON pointer to the field, and a message that never carries the rejected value. */
export interface ValidationIssue {
  readonly path: string;
  readonly message: string;
}

/** The input (400) or output (500) of an action did not match its schema. */
export class ValidationError extends Data.TaggedError("ValidationError")<{
  readonly message: string;
  readonly status: number;
  readonly errors: ReadonlyArray<ValidationIssue>;
}> {
  readonly code = "VALIDATION_FAILED";
}

/** Two declarations claim one name or URL segment. */
export class DuplicateNameError extends Error {
  override readonly name = "DuplicateNameError";
}

/** An error as JSON: the body of a failed HTTP call, as `@brickkit/core`'s client decodes it. */
export interface WireError {
  name: string;
  code: string;
  message: string;
  status: number;
  details?: unknown;
  errors?: ValidationIssue[];
}

/** `WireError` plus the id of the request, the body of every failed HTTP call. */
export interface ErrorEnvelope extends WireError {
  requestId: string;
}

/** Where unexpected failures are logged, and the id of the request they are logged for. */
export interface FailureContext {
  readonly logger: { error: (...args: any[]) => void };
  readonly requestId?: string | undefined;
}

type Failure = BrickError | ValidationError;

const isFailure = (value: unknown): value is Failure =>
  value instanceof BrickError || value instanceof ValidationError;

/** A failure as JSON. A failed output check (status 500) leaves out its `errors`, which describe internals. */
export function toWireError(error: Failure): WireError {
  if (error instanceof ValidationError)
    return {
      name: "ValidationError",
      code: error.code,
      message: error.message,
      status: error.status,
      ...(error.status < 500 && { errors: [...error.errors] }),
    };
  return {
    name:
      error.code === "INTERNAL_SERVER_ERROR"
        ? "InternalServerError"
        : "ActionExecutionError",
    code: error.code,
    message: error.message,
    status: error.status,
    details: error.details,
  };
}

/**
 * The failure a cause stands for: a declared one is kept; anything else (an
 * unknown failure or a defect) is logged and becomes `INTERNAL_SERVER_ERROR`
 * (500), with the cause kept out of the result.
 */
export function toFailure(
  cause: Cause.Cause<unknown>,
  { logger, requestId }: FailureContext,
): Failure {
  const found = Cause.findError(cause);
  if (Result.isSuccess(found) && isFailure(found.success)) return found.success;
  logger.error("Unexpected action error", { requestId }, Cause.pretty(cause));
  return new BrickError({
    ...STANDARD_ERRORS.INTERNAL_SERVER_ERROR,
    code: "INTERNAL_SERVER_ERROR",
  });
}

/** Turns whatever fails in `self` into a declared failure, except interruption. */
export const normalizeFailures =
  (context: FailureContext) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, Failure, R> =>
    Effect.catchCause(self, (cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause as Cause.Cause<never>)
        : Effect.fail(toFailure(cause, context)),
    );

/**
 * The JSON body of a failed HTTP call. Declared failures and validation errors
 * keep their code, status and details; anything else is logged and answered as a
 * generic `INTERNAL_SERVER_ERROR` (500), so internals are never exposed.
 */
export function toErrorResponse(
  cause: Cause.Cause<unknown>,
  context: FailureContext,
): ErrorEnvelope {
  const failure = toFailure(cause, context);
  if (failure.status >= 500 && failure.code !== "INTERNAL_SERVER_ERROR")
    context.logger.error(
      "Server action error",
      { requestId: context.requestId },
      Cause.pretty(cause),
    );
  return { ...toWireError(failure), requestId: context.requestId ?? "" };
}
