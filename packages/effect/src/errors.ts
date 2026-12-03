import { Cause, Data, Effect } from "effect";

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

/** What a request answers when its work was interrupted and nothing failed: nginx's 499. Not a server fault, so it is not logged as one or counted as a 5xx. */
const CLIENT_CLOSED_REQUEST = {
  code: "CLIENT_CLOSED_REQUEST",
  status: 499,
  message: "Client Closed Request",
} as const;

/** A declared failure of an action: a `code`, an HTTP `status`, and optional `details`. */
export class BrickError extends Data.TaggedError("BrickError")<{
  readonly code: string;
  readonly message: string;
  readonly status: number;
  readonly details?: unknown;
  /** The error this one stands for, kept for the log: core's error with its own `cause`. */
  readonly cause?: unknown;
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
  /** The error this one stands for, kept for the log. */
  readonly cause?: unknown;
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

/**
 * Whether `value` is an error of core's class `name`, or of a subclass: core's
 * `instanceof`, without importing core (a second copy of core has its own
 * classes). Core sets `name` in its constructors, which a minifier cannot
 * rename, so that settles it for an `Error`. A class name does not survive
 * minification, so the prototype chain is only the fallback for a subclass that
 * sets its own `name`.
 */
const inheritsFrom = (value: object, name: string): boolean => {
  if (value instanceof Error && value.name === name) return true;
  for (
    let at = Object.getPrototypeOf(value);
    at;
    at = Object.getPrototypeOf(at)
  )
    if (Object.hasOwn(at, "constructor") && at.constructor?.name === name)
      return true;
  return false;
};

const isHttpStatus = (status: unknown): status is number =>
  Number.isInteger(status) &&
  (status as number) >= 400 &&
  (status as number) < 600;

const isIssue = (item: unknown): item is ValidationIssue & { type?: number } =>
  item !== null &&
  typeof item === "object" &&
  typeof (item as ValidationIssue).path === "string" &&
  typeof (item as ValidationIssue).message === "string";

/** The `name` of the core error a failure stands for, as core answers the error's `name`. */
const names = new WeakMap<Failure, string>();

function named<F extends Failure>(failure: F, core: object): F {
  const { name } = core as { name?: unknown };
  if (typeof name === "string") names.set(failure, name);
  return failure;
}

/**
 * The failure `value` stands for, or `undefined`. Besides this package's own
 * errors it takes an error of `@brickkit/core`, which core answers with its code,
 * status and details wherever it came from: an `ActionExecutionError` (or a
 * subclass of it) with a string `code` and `message` and a 4xx or 5xx `status`,
 * and a `ValidationError` with its `errors`. Core checks the class and nothing
 * else, so any other value that carries a `status` (an Elysia or third-party
 * error, a plain `Error`) is not one.
 */
export function asFailure(value: unknown): Failure | undefined {
  if (value instanceof BrickError || value instanceof ValidationError)
    return value;
  if (value === null || typeof value !== "object") return undefined;
  const { code, message, status, details, errors } = value as Record<
    string,
    unknown
  >;
  if (typeof message !== "string" || !isHttpStatus(status)) return undefined;
  if (inheritsFrom(value, "ActionExecutionError") && typeof code === "string")
    return named(
      new BrickError({ code, message, status, details, cause: value }),
      value,
    );
  if (
    inheritsFrom(value, "ValidationError") &&
    code === "VALIDATION_FAILED" &&
    Array.isArray(errors) &&
    errors.every(isIssue)
  )
    return named(
      new ValidationError({
        cause: value,
        message,
        status,
        errors: errors.map(({ path, message, type }) => ({
          path,
          message,
          ...(typeof type === "number" && { type }),
        })),
      }),
      value,
    );
  return undefined;
}

/** The first failure in `cause`, typed or a defect, that `asFailure` recognises. */
export function failureOfCause(
  cause: Cause.Cause<unknown>,
): Failure | undefined {
  for (const reason of cause.reasons) {
    const failure = asFailure(
      Cause.isFailReason(reason)
        ? reason.error
        : Cause.isDieReason(reason)
          ? reason.defect
          : undefined,
    );
    if (failure) return failure;
  }
  return undefined;
}

/** The 500s `toFailure` built: named `InternalServerError`, as core names its own. */
const built = new WeakSet<Failure>();

/** The 5xx failures already logged, so they are logged once. */
const logged = new WeakSet<Failure>();

/**
 * A copy of `failure` with other `message` and `details`, which is the same
 * failure as far as its name and its logging go. The copy leaves out the
 * `cause`: it was logged with `failure`, and holds what the caller redacted.
 */
export function redactedCopy<F extends BrickError | ValidationError>(
  failure: F,
  { message, details }: { message: string; details: unknown },
): F {
  // As core does, a validation failure's message is redacted and its issues are kept; the cause is left out, since it holds the secret.
  const copy = (
    failure instanceof ValidationError
      ? new ValidationError({
          message,
          status: failure.status,
          errors: failure.errors,
        })
      : new BrickError({
          code: (failure as BrickError).code,
          status: failure.status,
          message,
          details,
        })
  ) as F;
  const name = names.get(failure);
  if (name !== undefined) names.set(copy, name);
  if (built.has(failure)) built.add(copy);
  if (logged.has(failure)) logged.add(copy);
  return copy;
}

/**
 * `prefixed` stands for `failure` with a longer message. Core logs the error a nested action passes through
 * once, when it is answered, and the one it built after an unexpected throw twice, so only the first
 * carries its log over.
 */
export function prefixedFailure(
  failure: BrickError,
  prefixed: BrickError,
): BrickError {
  if (logged.has(failure) && !built.has(failure)) logged.add(prefixed);
  return prefixed;
}

/** Logs a recognised failure with status 500 or more, as core does, once. */
function logServerFailure(
  failure: Failure,
  cause: Cause.Cause<unknown>,
  { logger, requestId }: FailureContext,
): void {
  if (failure.status < 500 || logged.has(failure)) return;
  logged.add(failure);
  logger.error("Server action error", { requestId }, Cause.pretty(cause));
}

/** A failure as JSON. A failed output check (status 500) leaves out its `errors`, which describe internals. */
export function toWireError(error: Failure): WireError {
  if (error instanceof ValidationError)
    return {
      name: names.get(error) ?? "ValidationError",
      code: error.code,
      message: error.message,
      status: error.status,
      ...(error.status < 500 && { errors: [...error.errors] }),
    };
  return {
    name:
      names.get(error) ??
      (built.has(error) ? "InternalServerError" : "ActionExecutionError"),
    code: error.code,
    message: error.message,
    status: error.status,
    details: error.details,
  };
}

/**
 * The failure a cause stands for: a declared one, or a core error (see
 * `asFailure`), is kept; anything else (an unknown failure or a defect) is logged and becomes `INTERNAL_SERVER_ERROR`
 * (500), with the cause kept out of the result.
 */
export function toFailure(
  cause: Cause.Cause<unknown>,
  { logger, requestId }: FailureContext,
): Failure {
  const known = failureOfCause(cause);
  if (known) {
    // Logged here, with the caller's logger, which may redact; `toErrorResponse` has none.
    logServerFailure(known, cause, { logger, requestId });
    return known;
  }
  logger.error("Unexpected action error", { requestId }, Cause.pretty(cause));
  const failure = new BrickError({
    ...STANDARD_ERRORS.INTERNAL_SERVER_ERROR,
    code: "INTERNAL_SERVER_ERROR",
    // For `brick({ onError })`; the answer never carries it.
    cause: Cause.squash(cause),
  });
  built.add(failure);
  logged.add(failure);
  return failure;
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
 * keep their code, status and details; a cause of interrupts alone is answered
 * as `CLIENT_CLOSED_REQUEST` (499) and not logged; anything else is logged and
 * answered as a generic `INTERNAL_SERVER_ERROR` (500), so internals are never exposed.
 */
export function toErrorResponse(
  cause: Cause.Cause<unknown>,
  context: FailureContext,
): ErrorEnvelope {
  const known = failureOfCause(cause);
  if (known) logServerFailure(known, cause, context);
  // A cause of interrupts alone: the client left, or a shared run it waited on was interrupted. Nobody is left to read the answer.
  const failure =
    known ??
    (Cause.hasInterruptsOnly(cause)
      ? new BrickError(CLIENT_CLOSED_REQUEST)
      : toFailure(cause, context));
  return { ...toWireError(failure), requestId: context.requestId ?? "" };
}
