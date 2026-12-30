import type {
  EffectDrizzleError,
  EffectDrizzleQueryError,
  EffectTransactionRollbackError,
  MigratorInitError,
} from "drizzle-orm/effect-core";
import { Cause, Data, Effect, ErrorReporter, Schema } from "effect";
import { asTold, isStored, isTold, noteTold, toldInCall } from "./told";
import type { SqlError } from "effect/sql/SqlError";
import type { StorageError, StorageUnavailableError } from "./storage-errors";
import { prettyCause, readable, reporterMarks } from "./validation-issues";

declare module "effect/Schema" {
  namespace Annotations {
    interface Augment {
      /** The HTTP status an error class answers with. */
      readonly httpApiStatus?: number | undefined;
      /** The `code` on the wire, when it is not the tag in SCREAMING_SNAKE_CASE. */
      readonly brickCode?: string | undefined;
    }
  }
}

/** Any error class made with `Schema.TaggedError`: what an action's `errors` lists. */
export type ErrorClass = abstract new (...args: any) => {
  readonly _tag: string;
};

/** The `errors` of an action: the classes it may fail with besides the standard ones. */
export type ErrorClasses = readonly ErrorClass[];

const messageField = (text: string) =>
  Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed(text)));
const standardFields = (text: string) => ({
  message: messageField(text),
  details: Schema.optional(Schema.Unknown),
});

/** The request is not one the server can act on (400, `BAD_REQUEST`). */
export class BadRequest extends Schema.TaggedError<BadRequest>()(
  "BadRequest",
  standardFields("Bad Request"),
  { httpApiStatus: 400 },
) {}
/** The caller is not signed in (401, `UNAUTHORIZED`). */
export class Unauthorized extends Schema.TaggedError<Unauthorized>()(
  "Unauthorized",
  standardFields("Unauthorized"),
  { httpApiStatus: 401 },
) {}
/** The caller may not do this (403, `FORBIDDEN`). */
export class Forbidden extends Schema.TaggedError<Forbidden>()(
  "Forbidden",
  standardFields("Forbidden"),
  { httpApiStatus: 403 },
) {}
/** There is no such thing (404, `NOT_FOUND`). */
export class NotFound extends Schema.TaggedError<NotFound>()(
  "NotFound",
  standardFields("Not Found"),
  { httpApiStatus: 404 },
) {}
/** The call clashes with the current state (409, `CONFLICT`). */
export class Conflict extends Schema.TaggedError<Conflict>()(
  "Conflict",
  standardFields("Conflict"),
  { httpApiStatus: 409 },
) {}
/** Too many calls (429, `RATE_LIMITED`). `details.retryAfterSeconds` says when to retry. */
export class RateLimited extends Schema.TaggedError<RateLimited>()(
  "RateLimited",
  standardFields("Too Many Requests"),
  { httpApiStatus: 429 },
) {}
/** Something broke on the server (500, `INTERNAL_SERVER_ERROR`). A failure an action did not declare becomes one, with its cause kept out of the answer. */
export class InternalServerError extends Schema.TaggedError<InternalServerError>()(
  "InternalServerError",
  standardFields("Internal Server Error"),
  { httpApiStatus: 500 },
) {}

/** One reason an input or output failed its schema: a JSON pointer to the field, and a message that says what was expected. */
export interface ValidationIssue {
  readonly path: string;
  readonly message: string;
}

/** The input (400) or output (500) of an action did not match its schema. */
export class ValidationError extends Schema.TaggedError<ValidationError>()(
  "ValidationError",
  {
    message: Schema.String,
    status: Schema.Number.pipe(
      Schema.withConstructorDefault(Effect.succeed(400)),
    ),
    errors: Schema.Array(
      Schema.Struct({
        path: Schema.String,
        message: Schema.String,
        type: Schema.optional(Schema.Number),
      }),
    ),
  },
  { httpApiStatus: 400, brickCode: "VALIDATION_FAILED" },
) {}

/** The errors every action may fail with, declared or not. */
export type StandardError =
  | BadRequest
  | Unauthorized
  | Forbidden
  | NotFound
  | Conflict
  | RateLimited
  | InternalServerError
  | ValidationError;

const STANDARD_CLASSES: ErrorClasses = [
  BadRequest,
  Unauthorized,
  Forbidden,
  NotFound,
  Conflict,
  RateLimited,
  InternalServerError,
];

/** Whether `failure` is a standard error (validation apart) or an instance of one of the `declared` classes. */
export const isDeclaredOrStandard = (
  failure: unknown,
  declared: ErrorClasses = [],
): failure is Failure =>
  [...STANDARD_CLASSES, ...declared].some((cls) => failure instanceof cls);

/**
 * What Brick's own infrastructure fails with: drizzle's Effect drivers, the SQL
 * client, and the storages behind files, rate limits and the outbox. An action
 * need not declare them. They are not part of the wire: each answers as a 500
 * with the generic message, and is logged.
 */
export type InfrastructureError =
  | EffectDrizzleError
  | EffectDrizzleQueryError
  | EffectTransactionRollbackError
  | MigratorInitError
  | SqlError
  | StorageError
  | StorageUnavailableError;

/** What an action may fail with: the errors it declares, the standard ones, and the infrastructure's. */
export type Allowed<TErrors extends ErrorClasses> =
  | StandardError
  | InfrastructureError
  | InstanceType<TErrors[number]>;

/** The sentence a rejected handler shows: the key of an object type the handler lacks. */
type Why<U> = unknown extends U
  ? "this handler can fail with an untyped error (E is unknown or any): handle it, or use Effect.orDie"
  : U extends { readonly _tag: infer T extends string }
    ? `${T} is not declared: add its class to errors: [...]`
    : "this handler can fail with a value that is not a Schema.TaggedError instance";

/**
 * What a handler's type is intersected with, so an undeclared error fails the
 * call with a sentence that says what to do. A plain constraint on the error
 * would blame the wrong type.
 */
export type ErrorCheck<E, TErrors extends ErrorClasses> = [
  Exclude<E, Allowed<TErrors>>,
] extends [never]
  ? unknown
  : { readonly [K in Why<Exclude<E, Allowed<TErrors>>>]: true };

/** What a request answers when its work was interrupted and nothing failed: nginx's 499. Not a server fault, so it is not logged as one or counted as a 5xx. */
const CLIENT_CLOSED_REQUEST = {
  code: "CLIENT_CLOSED_REQUEST",
  status: 499,
  message: "Client Closed Request",
} as const;

// One for all copies of this package: a 503 or a 413 of one copy is answered as such by the server of another.
const BRICK_ERROR = Symbol.for("brickkit.core.brick-error");

/**
 * A failure with no class of its own: a body over its limit (413), a store that
 * is down (503). It carries a free `code`, an
 * HTTP `status` and optional `details`. An action does not fail with it.
 */
export class BrickError extends Data.TaggedError("BrickError")<{
  readonly code: string;
  readonly message: string;
  readonly status: number;
  readonly details?: unknown;
  /** The error this one stands for, kept for the log, as a prefixed CRUD failure keeps the one it prefixes. */
  readonly cause?: unknown;
}> {
  get [BRICK_ERROR]() {
    return true;
  }
  static [Symbol.hasInstance](value: unknown): boolean {
    return this === BrickError
      ? (value as { [BRICK_ERROR]?: true } | null | undefined)?.[
          BRICK_ERROR
        ] === true
      : Function.prototype[Symbol.hasInstance].call(this, value);
  }
}

/** An instance of a class made with `Schema.TaggedError` and an `httpApiStatus`: a failure an action declares. */
export type TaggedFailure = Error & { readonly _tag: string };

/** Two declarations claim one name or URL segment. */
export class DuplicateNameError extends Error {
  override readonly name = "DuplicateNameError";
}

/** An error as JSON: the body of a failed HTTP call, as the typed client decodes it. */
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

/** Where unexpected failures are logged and reported, and the id of the request they are logged for. */
export interface FailureContext {
  readonly logger: {
    error: (...args: any[]) => void;
    /** For the reporters of the app. A context of your own needs none. */
    report?: (cause: Cause.Cause<unknown>) => void;
  };
  readonly requestId?: string | undefined;
  /** The `ctx` of the call that failed, to know what the actions it ran told of. */
  readonly call?: object | undefined;
  /** Mark the failure itself as told of, for a server that has no call. In the process, the mark would show in `Exit` equality. */
  readonly marked?: boolean;
}

/** What `toWireError` and the pipeline treat as a known failure. */
export type Failure = BrickError | TaggedFailure;

interface ClassAnnotations {
  readonly httpApiStatus?: number;
  readonly brickCode?: string;
  readonly description?: string;
}

const annotationsOf = (target: unknown): ClassAnnotations | undefined =>
  (target as { ast?: { annotations?: ClassAnnotations } } | undefined)?.ast
    ?.annotations;

const isHttpStatus = (status: unknown): status is number =>
  Number.isInteger(status) &&
  (status as number) >= 400 &&
  (status as number) < 600;

/** The HTTP status of an error class, or `undefined` when it carries none. */
export const classStatus = (cls: ErrorClass): number | undefined =>
  annotationsOf(cls)?.httpApiStatus;

export const classTag = (cls: ErrorClass): string =>
  String(
    (cls as { fields?: { _tag?: { ast?: { literal?: unknown } } } }).fields
      ?._tag?.ast?.literal,
  );

/** What OpenAPI says of an error class: its `description` annotation, else its tag. */
export const classDescription = (cls: ErrorClass): string =>
  annotationsOf(cls)?.description ?? classTag(cls);

/** `AlreadyShipped` is `ALREADY_SHIPPED`. */
const screaming = (tag: string) =>
  tag
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .toUpperCase();

/** The `code` an error class answers with: its `brickCode`, else its tag in SCREAMING_SNAKE_CASE. */
export const classCode = (cls: ErrorClass): string =>
  annotationsOf(cls)?.brickCode ?? screaming(classTag(cls));

/**
 * Throws when a declared error class would answer nothing sensible: it has no
 * `httpApiStatus` of 400 to 599, or two classes share a tag.
 */
export function checkErrorClasses(
  where: string,
  errors: ErrorClasses | undefined,
): void {
  const tags = new Set<string>();
  for (const cls of errors ?? []) {
    const status = typeof cls === "function" ? classStatus(cls) : undefined;
    const tag = typeof cls === "function" ? classTag(cls) : String(cls);
    if (!isHttpStatus(status))
      throw new Error(
        `${where}: error '${tag}' needs an httpApiStatus from 400 to 599: Schema.TaggedError<${tag}>()("${tag}", fields, { httpApiStatus: 409 })`,
      );
    if (tags.has(tag))
      throw new Error(`${where}: error '${tag}' is declared twice`);
    tags.add(tag);
  }
}

/** Whether `value` is an instance of an error class with an `httpApiStatus`. */
const isTagged = (value: unknown): value is TaggedFailure =>
  value instanceof Error &&
  typeof (value as { _tag?: unknown })._tag === "string" &&
  typeof classStatus(value.constructor as ErrorClass) === "number";

export const statusOf = (failure: Failure): number =>
  failure instanceof ValidationError || failure instanceof BrickError
    ? failure.status
    : classStatus(failure.constructor as ErrorClass)!;

/** Whether `error` refuses the caller: a failure that answers 401 or 403, `Unauthorized` and `Forbidden` or an error class a middleware declared with that status. */
export const isRefusal = (error: unknown): error is Failure => {
  if (!(error instanceof BrickError || isTagged(error))) return false;
  const status = statusOf(error);
  return status === 401 || status === 403;
};

/** The `code` of a failure on the wire. */
export const codeOf = (failure: Failure): string =>
  failure instanceof BrickError
    ? failure.code
    : classCode(failure.constructor as ErrorClass);

/** The `details` of a failure: its `details` field, else its other fields. */
export function detailsOf(failure: Failure): unknown {
  if (failure instanceof BrickError) return failure.details;
  if (failure instanceof ValidationError) return undefined;
  const { _tag, details, ...rest } = failure as unknown as Record<
    string,
    unknown
  >;
  if (details !== undefined) return details;
  return Object.keys(rest).length ? rest : undefined;
}

/** The error a failure stands for, kept for the log: what a `cause` field or property holds. */
export const causeOf = (failure: unknown): unknown =>
  failure instanceof Error ? failure.cause : undefined;

/** The failure `value` stands for: a `BrickError` or an instance of a declared error class, else `undefined`. */
export const asFailure = (value: unknown): Failure | undefined =>
  value instanceof BrickError || isTagged(value) ? value : undefined;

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

/** The 500s `toFailure` built: named `InternalServerError`, as 0.16 named its own. */
const built = new WeakSet<object>();

/** The 5xx failures that Brick made and logged, so they are logged once. One that the app made may be a constant that it fails with again: `asTold` marks those. */
const logged = new WeakSet<object>();

/** The failures that stand for one which was reported, with a longer message that is logged again. */
const reported = new WeakSet<object>();

/** The failures that stand for an outage the app was warned of once: answered, but neither logged nor handed to `onError`. */
const quiet = new WeakSet<object>();

/** What the log line of a failure says after its message. The failure itself does not hold it, so no response does. */
const logNotes = new WeakMap<object, string>();

/** Adds `note` to the log line of `failure`. Write no value in it: the line is printed as it is. */
export function withLogNote<F extends Failure>(failure: F, note: string): F {
  logNotes.set(failure, note);
  return failure;
}

/** Marks `failure` as one the app was already told of: it is answered, but not logged and not given to `onError`. */
export function quietFailure<F extends Failure>(failure: F): F {
  quiet.add(failure);
  logged.add(failure);
  return failure;
}

/** What in `cause` nobody was told of yet, without the interrupts. */
export const untold = (
  cause: Cause.Cause<unknown>,
  call?: object,
): readonly Cause.Reason<unknown>[] =>
  cause.reasons.filter((reason) => {
    if (Cause.isInterruptReason(reason) || isTold(reason)) return false;
    const failure = asFailure(
      Cause.isFailReason(reason) ? reason.error : reason.defect,
    );
    return (
      !failure ||
      !(
        logged.has(failure) ||
        reported.has(failure) ||
        toldInCall(failure, call)
      )
    );
  });

/** `failure` as the end of an action that told of it. */
const failTold = (
  failure: Failure,
  marked: boolean,
): Effect.Effect<never, Failure> => {
  // One below 500 was only answered: a listener that it ends tells of it.
  if (statusOf(failure) < 500) return Effect.fail(failure);
  noteTold(failure);
  return marked
    ? Effect.failCause(asTold(Cause.fail(failure)))
    : Effect.fail(failure);
};

/** Whether `error` is a failure marked with `quietFailure`. */
export const isQuiet = (error: unknown): boolean =>
  typeof error === "object" && error !== null && quiet.has(error);

/**
 * A copy of `failure` with other `message` and `details`, which is the same
 * failure as far as its name and its logging go. The copy leaves out the
 * `cause`: it was logged with `failure`, and holds what the caller redacted.
 */
export function redactedCopy<F extends Failure>(
  failure: F,
  { message, details }: { message: string; details: unknown },
): F {
  let copy: Failure;
  if (failure instanceof BrickError)
    copy = new BrickError({
      code: failure.code,
      status: failure.status,
      message,
      details,
    });
  else if (failure instanceof ValidationError)
    // As in 0.16, a validation failure's message is redacted and its issues are kept; the cause is left out, since it holds the secret.
    copy = new ValidationError({
      message,
      status: failure.status,
      errors: failure.errors,
    });
  else {
    const {
      _tag,
      details: own,
      ...rest
    } = failure as unknown as Record<string, unknown>;
    copy = new (failure.constructor as new (fields: object) => TaggedFailure)({
      ...(own === undefined && details !== null && typeof details === "object"
        ? details
        : rest),
      message,
      ...(own !== undefined && { details }),
    });
  }
  const { [ErrorReporter.ignore]: ignored } = reporterMarks(failure);
  if (ignored)
    Object.defineProperty(copy, ErrorReporter.ignore, { value: true });
  if (built.has(failure)) built.add(copy);
  // The call that makes the copy told of the failure first.
  if (statusOf(failure) >= 500) logged.add(copy);
  const note = logNotes.get(failure);
  if (note !== undefined) logNotes.set(copy, note);
  if (quiet.has(failure)) quiet.add(copy);
  return copy as F;
}

/**
 * `prefixed` stands for `failure` with a longer message. As in 0.16, the log holds the error a nested action passes through
 * once, when it is answered, and the one it built after an unexpected throw twice, so only the first
 * carries its log over.
 */
export function prefixedFailure<F extends Failure>(
  failure: Failure,
  prefixed: F,
  /** Whether an action told of `failure` already. */
  wasTold: boolean,
): F {
  if (wasTold) (built.has(failure) ? reported : logged).add(prefixed);
  if (quiet.has(failure)) quiet.add(prefixed);
  return prefixed;
}

/** Logs and reports a recognised failure with status 500 or more, once. */
function logServerFailure(
  failure: Failure,
  cause: Cause.Cause<unknown>,
  context: FailureContext,
): void {
  // Most failures: an expected one, and nothing beside it.
  if (statusOf(failure) < 500 && cause.reasons.length === 1) return;
  const { logger, requestId } = context;
  const all = untold(cause, context.call);
  // What crashed beside it, such as a cleanup. The answer does not show it.
  const beside = all.filter((reason) => {
    const other = asFailure(
      Cause.isFailReason(reason) ? reason.error : (reason as Cause.Die).defect,
    );
    return !other || (other !== failure && statusOf(other) >= 500);
  });
  if (beside.length) {
    const crash = Cause.fromReasons(beside);
    logger.error("Unexpected action error", { requestId }, prettyCause(crash));
    logger.report?.(crash);
  }
  if (statusOf(failure) < 500 || logged.has(failure)) return;
  // One below 500 beside it is expected, and not reported.
  const fresh = all.filter(
    (reason) =>
      failure ===
      (Cause.isFailReason(reason)
        ? reason.error
        : (reason as Cause.Die).defect),
  );
  if (!fresh.length && !reported.has(failure)) return;
  // Only `prefixedFailure` fills `reported`, with errors that Brick made for this failure.
  if (reported.has(failure)) logged.add(failure);
  if (fresh.length) logger.report?.(Cause.fromReasons(fresh));
  // A declared error the action failed with is an expected outcome: one line, and the `cause` it carries, if any.
  const declared =
    isTagged(failure) &&
    cause.reasons.some(
      (reason) => Cause.isFailReason(reason) && reason.error === failure,
    );
  if (!declared)
    return logger.error(
      "Server action error",
      { requestId },
      prettyCause(beside.length ? Cause.fail(failure) : cause),
    );
  const trail = causeOf(failure);
  const note = logNotes.get(failure);
  logger.error(
    "Server action error",
    { requestId },
    `${codeOf(failure)} (${statusOf(failure)}): ${failure.message}${note === undefined ? "" : `. ${note}`}`,
    ...(trail === undefined ? [] : [readable(trail)]),
  );
}

/** A failure as JSON. A failed output check (status 500) leaves out its `errors`, which describe internals. */
export function toWireError(error: Failure): WireError {
  if (error instanceof ValidationError)
    return {
      name: "ValidationError",
      code: codeOf(error),
      message: error.message,
      status: error.status,
      ...(error.status < 500 && {
        errors: error.errors.map((issue) => ({ ...issue })),
      }),
    };
  return {
    name: built.has(error) ? "InternalServerError" : "ActionExecutionError",
    code: codeOf(error),
    message: error.message,
    status: statusOf(error),
    details: detailsOf(error),
  };
}

/**
 * The failure a cause stands for: a declared one (see `asFailure`) is kept;
 * anything else (an unknown failure or a defect) is logged and becomes
 * `INTERNAL_SERVER_ERROR` (500), with the cause kept out of the result.
 */
export function toFailure(
  cause: Cause.Cause<unknown>,
  context: FailureContext,
): Failure {
  const known = failureOfCause(cause);
  if (known) {
    // Logged here, with the caller's logger, which may redact; `toErrorResponse` has none.
    logServerFailure(known, cause, context);
    return known;
  }
  const { logger, requestId } = context;
  const fresh = untold(cause, context.call);
  if (fresh.length) {
    const news = Cause.fromReasons(fresh);
    logger.error("Unexpected action error", { requestId }, prettyCause(news));
    logger.report?.(news);
  } else
    logger.error(
      "Unexpected action error",
      { requestId },
      isStored(cause)
        ? prettyCause(cause)
        : "Its cause is logged where it failed",
    );
  // For `Brick.App({ onError })`; not enumerable, so the answer never carries the cause.
  const failure = Object.defineProperty(new InternalServerError(), "cause", {
    value: Cause.squash(cause),
  });
  built.add(failure);
  logged.add(failure);
  return failure;
}

/** Turns whatever fails in `self` into a known failure, except interruption. */
export const normalizeFailures =
  (context: () => FailureContext) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, Failure, R> =>
    Effect.catchCause(self, (cause) => {
      if (Cause.hasInterruptsOnly(cause))
        return Effect.failCause(cause as Cause.Cause<never>);
      const given = context();
      return failTold(toFailure(cause, given), given.marked === true);
    });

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
  // A cause of interrupts alone: the client left, or a shared run it waited on was interrupted. Nobody is left to read the answer.
  const failure = Cause.hasInterruptsOnly(cause)
    ? new BrickError(CLIENT_CLOSED_REQUEST)
    : toFailure(cause, context);
  return { ...toWireError(failure), requestId: context.requestId ?? "" };
}
